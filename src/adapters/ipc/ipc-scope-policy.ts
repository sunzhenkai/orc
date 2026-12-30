import type { OrcApp } from '../../app/orc-app.js';
import type { SqliteStore } from '../storage/sqlite-store.js';
import { getRunnableSessionTasks, isSessionTaskBlockedByFailure } from '../../domain/dag.js';
import {
  inferDefaultSpecialistRole,
  isReadOnlyRole,
  parseRoleAssignReference,
  resolveEffectiveRolePermission,
} from '../../domain/roles.js';
import {
  isWorkSessionWorkspaceWriteGated,
  normalizeSpecialistRoleId,
  type PermissionMode,
  type SessionTask,
  type WorkSession,
} from '../../domain/types.js';
import type { IpcContextScope, IpcGreyZoneDangerAssessor } from './orc-ipc-server.js';

export function isWorkSessionWriteGatedForStore(
  store: SqliteStore,
  workSessionId: string | undefined,
): boolean {
  if (!workSessionId) return false;
  const liveSession = store.getWorkSessionById(workSessionId);
  if (!liveSession) return false;
  const plan = store.getSessionPlan(
    liveSession.id,
    liveSession.activePlanVersion ?? undefined,
  );
  const isShapeFirstTurn =
    liveSession.policy.preset === 'shape' &&
    liveSession.status !== 'done' &&
    liveSession.status !== 'cancelled' &&
    !store
      .listMessages(liveSession.transcriptSessionId)
      .some((m) => m.role === 'assistant' && m.content.trim().length > 0);

  return isWorkSessionWorkspaceWriteGated(liveSession, {
    hasApprovedPlan: plan?.status === 'approved',
    isShapeFirstTurn,
  });
}

/**
 * Checks whether a WorkSession is currently under a workspace write gate
 * (`plan_approval` before plan approval, `readonly_only`, or `$shape` Turn 1 alignment).
 */
export function isWorkSessionWriteGated(
  app: OrcApp,
  workSessionId: string | undefined,
): boolean {
  return isWorkSessionWriteGatedForStore(app.store, workSessionId);
}

export function findScopedTask(
  store: SqliteStore,
  workSessionId: string,
  scope?: IpcContextScope,
  getActiveTaskIdForWorkerSession?: (workerSessionId: string) => string | undefined,
): SessionTask | undefined {
  if (scope?.sessionId && getActiveTaskIdForWorkerSession) {
    const activeTaskId = getActiveTaskIdForWorkerSession(scope.sessionId);
    if (activeTaskId) {
      const activeTask = store.getSessionTaskById(activeTaskId);
      if (
        activeTask &&
        activeTask.scopeType === 'work_session' &&
        activeTask.scopeId === workSessionId
      ) {
        return activeTask;
      }
    }
  }
  if (scope?.taskKey) {
    const byKey = store.getSessionTaskByKey('work_session', workSessionId, scope.taskKey);
    if (byKey) return byKey;
    const byId = store.getSessionTaskById(scope.taskKey);
    if (byId && byId.scopeType === 'work_session' && byId.scopeId === workSessionId) {
      return byId;
    }
  }
  if (scope?.sessionId) {
    const sess = store.getSession(scope.sessionId);
    if (sess?.sessionTaskId) {
      const bySessTask = store.getSessionTaskById(sess.sessionTaskId);
      if (
        bySessTask &&
        bySessTask.scopeType === 'work_session' &&
        bySessTask.scopeId === workSessionId
      ) {
        return bySessTask;
      }
    }
  }
  return undefined;
}

/**
 * Computes the effective IPC permission mode for a scoped WorkSession or TaskWorker.
 * Monotonically tightens read-only specialist role workers (`@explorer`/`@oracle`/`@reviewer`)
 * to `'readonly'` even when the parent WorkSession runs in `'auto'` or `'ask'`.
 */
export function resolveScopedWorkSessionPermissionMode(
  app: OrcApp,
  scopedWs: WorkSession,
  scope: IpcContextScope | undefined,
  fallbackPermissionMode: PermissionMode,
  explicitOverride?: PermissionMode,
): PermissionMode {
  const baseMode: PermissionMode =
    explicitOverride ?? scopedWs.permissionMode ?? fallbackPermissionMode;
  const hasActiveTaskLookup =
    typeof app.sessionTasks?.getActiveTaskIdForWorkerSession === 'function';
  const activeTaskId =
    scope?.sessionId && hasActiveTaskLookup
      ? app.sessionTasks.getActiveTaskIdForWorkerSession(scope.sessionId)
      : undefined;
  if (!scope?.taskKey && !activeTaskId) {
    const sess = scope?.sessionId ? app.store.getSession(scope.sessionId) : undefined;
    if (sess?.kind !== 'task_worker') {
      return baseMode;
    }
  }
  const task = findScopedTask(
    app.store,
    scopedWs.id,
    scope,
    hasActiveTaskLookup
      ? (sid) =>
          sid === scope?.sessionId
            ? activeTaskId
            : app.sessionTasks.getActiveTaskIdForWorkerSession(sid)
      : undefined,
  );
  if (!task) return baseMode;
  const effectiveRoleId =
    task.roleId ??
    (!task.binding
      ? inferDefaultSpecialistRole({
          title: task.title,
          objective: task.objective,
          ...(task.taskKind ? { taskKind: task.taskKind } : {}),
          ...(task.stepId ? { stepId: task.stepId } : {}),
        })
      : undefined);
  if (effectiveRoleId) {
    return resolveEffectiveRolePermission(
      effectiveRoleId,
      baseMode,
      task.binding?.permissionMode,
    );
  }
  if (baseMode === 'readonly' || task.binding?.permissionMode === 'readonly') {
    return 'readonly';
  }
  return task.binding?.permissionMode ?? baseMode;
}

export function isReadOnlySessionTask(task: SessionTask): boolean {
  const effectiveRoleId =
    task.roleId ??
    (!task.binding
      ? inferDefaultSpecialistRole({
          title: task.title,
          objective: task.objective,
          ...(task.taskKind ? { taskKind: task.taskKind } : {}),
          ...(task.stepId ? { stepId: task.stepId } : {}),
        })
      : undefined);
  if (effectiveRoleId) {
    return isReadOnlyRole(effectiveRoleId);
  }
  return task.binding?.permissionMode === 'readonly';
}

export function selectTaskRunTargets(
  allExecutable: readonly SessionTask[],
  args?: Record<string, unknown>,
): SessionTask[] {
  const taskRef =
    typeof args?.['taskRef'] === 'string' && args['taskRef'].trim()
      ? args['taskRef'].trim()
      : undefined;
  const taskKeys = Array.isArray(args?.['taskKeys'])
    ? args['taskKeys'].filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    : undefined;
  const rawMode =
    typeof args?.['mode'] === 'string' ? args['mode'].trim().toLowerCase() : undefined;

  if (rawMode === 'continuous') {
    // Fail closed if taskRef is mixed in, taskKeys is empty, or any requested key is unknown/unadopted.
    if (taskRef || !taskKeys || taskKeys.length === 0) return [];
    const resolved: SessionTask[] = [];
    const seen = new Set<string>();
    for (const rawKey of taskKeys) {
      const lower = rawKey.trim().toLowerCase();
      const found = allExecutable.find(
        (t) => t.id.toLowerCase() === lower || (t.key && t.key.toLowerCase() === lower),
      );
      if (!found) return [];
      if (!seen.has(found.id)) {
        seen.add(found.id);
        resolved.push(found);
      }
    }
    return resolved;
  }
  if (rawMode === 'all') {
    return allExecutable.filter((t) => t.status !== 'done' && t.status !== 'skipped');
  }
  if (taskRef || rawMode === 'single') {
    if (!taskRef) return [];
    const found = allExecutable.find(
      (t) => t.id === taskRef || t.key?.toLowerCase() === taskRef.toLowerCase(),
    );
    return found ? [found] : [];
  }
  if (rawMode === 'batch' || (taskKeys && taskKeys.length > 0)) {
    if (!taskKeys || taskKeys.length === 0) return [];
    const resolved: SessionTask[] = [];
    const seen = new Set<string>();
    for (const rawKey of taskKeys) {
      const lower = rawKey.trim().toLowerCase();
      const found = allExecutable.find(
        (t) => t.id.toLowerCase() === lower || (t.key && t.key.toLowerCase() === lower),
      );
      if (!found) return [];
      if (!seen.has(found.id)) {
        seen.add(found.id);
        resolved.push(found);
      }
    }
    return resolved;
  }
  if (rawMode !== undefined && rawMode !== '' && rawMode !== 'next_wave') {
    return [];
  }
  return getRunnableSessionTasks(allExecutable).filter(
    (t) => !isSessionTaskBlockedByFailure(t, allExecutable),
  );
}

const GRAPH_MUTATION_AUTH_TOOLS = new Set([
  'task_set_tree',
  'task_upsert',
  'task_remove',
  'task_replan',
  'task_insert',
  'task_split',
  'task_skip',
  'task_assign_worker',
  'task_adopt_proposal',
]);

interface CandidateReadOnlySpec {
  readonly key: string;
  readonly title: string;
  readonly objective: string;
  readonly roleId?: ReturnType<typeof normalizeSpecialistRoleId>;
  readonly bindingPermissionMode?: string;
  readonly taskKind?: string;
  readonly stepId?: string;
  readonly status?: string;
  readonly blocked?: boolean;
}

function isCandidateSpecStrictlyReadOnly(spec: CandidateReadOnlySpec): boolean {
  if (spec.blocked) return false;
  if (spec.taskKind === 'proposal') return false;
  if (spec.status === 'skipped' || spec.status === 'cancelled') return false;
  if (spec.bindingPermissionMode !== undefined) {
    return spec.bindingPermissionMode === 'readonly';
  }
  const effectiveRoleId =
    spec.roleId ??
    inferDefaultSpecialistRole({
      title: spec.title,
      objective: spec.objective,
      ...(spec.taskKind ? { taskKind: spec.taskKind } : {}),
      ...(spec.stepId ? { stepId: spec.stepId } : {}),
    });
  return effectiveRoleId ? isReadOnlyRole(effectiveRoleId) : false;
}

function isReadOnlyGraphMutationAuthorization(
  store: SqliteStore,
  workSessionId: string,
  baseToolName: string,
  args?: Record<string, unknown>,
): boolean {
  const rawRunId =
    typeof args?.['authorizeForRunId'] === 'string' ? args['authorizeForRunId'].trim() : '';
  const rawApproveKeys = Array.isArray(args?.['approveKeys'])
    ? args['approveKeys'].filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    : [];
  // Fail closed unless both authorizeForRunId and explicit non-empty approveKeys are provided.
  if (!rawRunId || rawApproveKeys.length === 0) return false;

  const allTasks = store.listSessionTasks('work_session', workSessionId);
  const specByUpperKey = new Map<string, CandidateReadOnlySpec>();
  const keyById = new Map<string, string>();
  for (const t of allTasks) {
    if (t.key && t.taskKind !== 'proposal') {
      const upper = t.key.trim().toUpperCase();
      keyById.set(t.id, upper);
      specByUpperKey.set(upper, {
        key: upper,
        title: t.title,
        objective: t.objective,
        ...(t.roleId ? { roleId: t.roleId } : {}),
        ...(t.binding ? { bindingPermissionMode: t.binding.permissionMode ?? 'non_readonly' } : {}),
        ...(t.taskKind ? { taskKind: t.taskKind } : {}),
        ...(t.stepId ? { stepId: t.stepId } : {}),
        status: t.status,
      });
    }
  }

  const resolveExistingUpperKey = (ref: string | undefined): string | undefined => {
    if (!ref || !ref.trim()) return undefined;
    const trimmed = ref.trim();
    const byId = keyById.get(trimmed) ?? keyById.get(`${workSessionId}:${trimmed}`);
    if (byId) return byId;
    const upper = trimmed.toUpperCase();
    return specByUpperKey.has(upper) ? upper : undefined;
  };

  const applyTreeEntry = (rec: Record<string, unknown>): boolean => {
    const rawKey = typeof rec['key'] === 'string' ? rec['key'].trim().toUpperCase() : '';
    const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
    if (!rawKey) return false;
    if (rec['roleId'] !== undefined && rec['roleId'] !== null && !normalizeSpecialistRoleId(rec['roleId'])) {
      return false;
    }
    const roleId = rec['roleId'] === null ? undefined : normalizeSpecialistRoleId(rec['roleId']);
    const hasRawBinding =
      typeof rec['bindingSpec'] === 'string' && rec['bindingSpec'].trim().length > 0;
    const objective = typeof rec['objective'] === 'string' ? rec['objective'].trim() : '';
    const taskKind = typeof rec['taskKind'] === 'string' ? rec['taskKind'].trim() : 'task';
    const stepId = typeof rec['stepId'] === 'string' ? rec['stepId'].trim() : undefined;
    specByUpperKey.set(rawKey, {
      key: rawKey,
      title,
      objective,
      ...(roleId ? { roleId } : {}),
      ...(hasRawBinding ? { bindingPermissionMode: 'non_readonly' } : {}),
      taskKind,
      ...(stepId ? { stepId } : {}),
      status: 'pending',
    });
    if (Array.isArray(rec['children'])) {
      for (const child of rec['children']) {
        if (child && typeof child === 'object') {
          if (!applyTreeEntry(child as Record<string, unknown>)) return false;
        }
      }
    }
    return true;
  };

  if (baseToolName === 'task_insert') {
    const rawKey = typeof args?.['key'] === 'string' ? args['key'].trim().toUpperCase() : '';
    if (args?.['roleId'] !== undefined && !normalizeSpecialistRoleId(args['roleId'])) return false;
    const roleId = normalizeSpecialistRoleId(args?.['roleId']);
    const title = typeof args?.['title'] === 'string' ? args['title'].trim() : '';
    const objective = typeof args?.['objective'] === 'string' ? args['objective'].trim() : '';
    const taskKind = typeof args?.['taskKind'] === 'string' ? args['taskKind'].trim() : 'task';
    const stepId = typeof args?.['stepId'] === 'string' ? args['stepId'].trim() : undefined;
    if (rawKey) {
      specByUpperKey.set(rawKey, {
        key: rawKey,
        title,
        objective,
        ...(roleId ? { roleId } : {}),
        taskKind,
        ...(stepId ? { stepId } : {}),
        status: 'pending',
      });
    } else {
      // Auto-allocated key cannot be statically matched to an explicit approveKeys entry -> fail closed if any unknown key is requested
    }
  } else if (baseToolName === 'task_upsert') {
    if (
      args?.['roleId'] !== undefined &&
      args['roleId'] !== null &&
      !normalizeSpecialistRoleId(args['roleId'])
    ) {
      return false;
    }
    const existingUpper =
      resolveExistingUpperKey(typeof args?.['id'] === 'string' ? args['id'] : undefined) ??
      resolveExistingUpperKey(typeof args?.['key'] === 'string' ? args['key'] : undefined);
    const nextUpper =
      typeof args?.['key'] === 'string' && args['key'].trim()
        ? args['key'].trim().toUpperCase()
        : existingUpper;
    if (!nextUpper) return false;
    const prev = existingUpper ? specByUpperKey.get(existingUpper) : undefined;
    const roleId =
      args?.['roleId'] === null
        ? undefined
        : args?.['roleId'] !== undefined
          ? normalizeSpecialistRoleId(args['roleId'])
          : prev?.roleId;
    const hasExplicitNewRole =
      typeof args?.['roleId'] === 'string' && Boolean(normalizeSpecialistRoleId(args['roleId']));
    const hasRawBinding =
      typeof args?.['bindingSpec'] === 'string' && args['bindingSpec'].trim().length > 0;
    const nextTaskKind =
      typeof args?.['taskKind'] === 'string' ? args['taskKind'].trim() : prev?.taskKind ?? 'task';
    const nextStatus =
      typeof args?.['status'] === 'string' ? args['status'].trim().toLowerCase() : prev?.status;
    specByUpperKey.set(nextUpper, {
      key: nextUpper,
      title: typeof args?.['title'] === 'string' ? args['title'].trim() : prev?.title ?? '',
      objective:
        typeof args?.['objective'] === 'string' ? args['objective'].trim() : prev?.objective ?? '',
      ...(roleId ? { roleId } : {}),
      ...(hasRawBinding
        ? { bindingPermissionMode: 'non_readonly' }
        : hasExplicitNewRole
          ? {}
          : prev?.bindingPermissionMode !== undefined
            ? { bindingPermissionMode: prev.bindingPermissionMode }
            : {}),
      taskKind: nextTaskKind,
      ...(typeof args?.['stepId'] === 'string'
        ? { stepId: args['stepId'].trim() }
        : prev?.stepId
          ? { stepId: prev.stepId }
          : {}),
      ...(nextStatus ? { status: nextStatus } : {}),
    });
  } else if (baseToolName === 'task_assign_worker') {
    const targetUpper = resolveExistingUpperKey(
      typeof args?.['taskRef'] === 'string' ? args['taskRef'] : undefined,
    );
    if (!targetUpper) return false;
    const prev = specByUpperKey.get(targetUpper)!;
    let roleId = prev.roleId;
    if (args?.['roleId'] !== undefined) {
      const parsed = normalizeSpecialistRoleId(args['roleId']);
      if (!parsed) return false;
      roleId = parsed;
    }
    if (typeof args?.['spec'] === 'string' && args['spec'].trim()) {
      const parsed = parseRoleAssignReference(args['spec'].trim());
      if (!parsed) return false;
      roleId = parsed;
    }
    if (typeof args?.['bindingSpec'] === 'string' && args['bindingSpec'].trim()) {
      const parsed = parseRoleAssignReference(args['bindingSpec'].trim());
      if (!parsed) return false;
      roleId = parsed;
    }
    const { bindingPermissionMode: _clearedBinding, ...prevWithoutBinding } = prev;
    specByUpperKey.set(targetUpper, {
      ...prevWithoutBinding,
      ...(roleId ? { roleId } : {}),
    });
  } else if (baseToolName === 'task_split') {
    const origUpper = resolveExistingUpperKey(
      typeof args?.['taskRef'] === 'string' ? args['taskRef'] : undefined,
    );
    if (!origUpper) return false;
    const prev = specByUpperKey.get(origUpper)!;
    specByUpperKey.set(origUpper, { ...prev, status: 'skipped', blocked: true });
    const subTasks = Array.isArray(args?.['subTasks'])
      ? args['subTasks']
      : Array.isArray(args?.['subtasks'])
        ? args['subtasks']
        : [];
    for (const entry of subTasks) {
      if (!entry || typeof entry !== 'object') return false;
      const rec = entry as Record<string, unknown>;
      const rawKey = typeof rec['key'] === 'string' ? rec['key'].trim().toUpperCase() : '';
      if (!rawKey) continue;
      const hasExplicitSubRole = rec['roleId'] !== undefined;
      if (hasExplicitSubRole && !normalizeSpecialistRoleId(rec['roleId'])) return false;
      const subRoleId = hasExplicitSubRole
        ? normalizeSpecialistRoleId(rec['roleId'])
        : prev.roleId;
      const subStepId =
        typeof rec['stepId'] === 'string' && rec['stepId'].trim()
          ? rec['stepId'].trim()
          : prev.stepId;
      specByUpperKey.set(rawKey, {
        key: rawKey,
        title: typeof rec['title'] === 'string' ? rec['title'].trim() : '',
        objective: typeof rec['objective'] === 'string' ? rec['objective'].trim() : '',
        ...(subRoleId ? { roleId: subRoleId } : {}),
        ...(!hasExplicitSubRole && prev.bindingPermissionMode !== undefined
          ? { bindingPermissionMode: prev.bindingPermissionMode }
          : {}),
        ...(subStepId ? { stepId: subStepId } : {}),
        taskKind: 'subtask',
        status: 'pending',
      });
    }
  } else if (baseToolName === 'task_replan' || baseToolName === 'task_set_tree') {
    const tasks = Array.isArray(args?.['tasks']) ? args['tasks'] : [];
    for (const entry of tasks) {
      if (!entry || typeof entry !== 'object') return false;
      if (!applyTreeEntry(entry as Record<string, unknown>)) return false;
    }
  } else if (baseToolName === 'task_adopt_proposal') {
    if (args?.['action'] === 'reject') return false;
    const propRef = typeof args?.['proposalRef'] === 'string' ? args['proposalRef'].trim() : '';
    const proposal = allTasks.find((t) => t.id === propRef || t.key?.toLowerCase() === propRef.toLowerCase());
    if (!proposal) return false;
    const adoptedKey =
      typeof args?.['key'] === 'string' && args['key'].trim()
        ? args['key'].trim().toUpperCase()
        : proposal.key?.trim().toUpperCase();
    if (!adoptedKey) return false;
    if (args?.['roleId'] !== undefined && !normalizeSpecialistRoleId(args['roleId'])) return false;
    const roleId = normalizeSpecialistRoleId(args?.['roleId']) ?? proposal.roleId;
    specByUpperKey.set(adoptedKey, {
      key: adoptedKey,
      title: proposal.title,
      objective: proposal.objective,
      ...(roleId ? { roleId } : {}),
      taskKind: 'task',
      ...(proposal.stepId ? { stepId: proposal.stepId } : {}),
      status: 'pending',
    });
  } else if (baseToolName === 'task_remove' || baseToolName === 'task_skip') {
    const targetUpper = resolveExistingUpperKey(
      typeof args?.['taskRef'] === 'string' ? args['taskRef'] : undefined,
    );
    if (targetUpper) {
      const prev = specByUpperKey.get(targetUpper)!;
      specByUpperKey.set(targetUpper, { ...prev, status: 'skipped', blocked: true });
    }
  } else {
    return false;
  }

  for (const rawKey of rawApproveKeys) {
    const upper = rawKey.trim().toUpperCase();
    const spec = specByUpperKey.get(upper);
    if (!spec || !isCandidateSpecStrictlyReadOnly(spec)) {
      return false;
    }
  }
  return true;
}

/**
 * Resolves the tasks targeted by a `task_run`, `task_dispatch`, `task_retry`, or a
 * `task_*` graph-mutation call carrying `authorizeForRunId`/`approveKeys`, and returns `true`
 * ONLY when there is at least one target task and EVERY target task is strictly read-only
 * (`explorer`/`oracle`/`reviewer`/`council` or explicit `readonly` binding),
 * accounting for `roleId` / `spec` / `objective` overrides and post-mutation nodes.
 */
export function isReadOnlyTaskRunForStore(
  store: SqliteStore,
  workSessionId: string | undefined,
  toolName: string,
  args?: Record<string, unknown>,
): boolean {
  const lower = toolName.trim().toLowerCase();
  const baseToolName = lower.replace(/^.*__/u, '').replace(/^orc_/u, '');
  const isTaskRetry = lower.endsWith('task_retry');
  const isGraphMutationAuth =
    GRAPH_MUTATION_AUTH_TOOLS.has(baseToolName) &&
    (args?.['authorizeForRunId'] !== undefined || args?.['approveKeys'] !== undefined);
  if (
    !lower.endsWith('task_run') &&
    !lower.endsWith('task_dispatch') &&
    !isTaskRetry &&
    !isGraphMutationAuth
  ) {
    return false;
  }

  const sessionRef =
    typeof args?.['sessionRef'] === 'string' && args['sessionRef'].trim()
      ? args['sessionRef'].trim()
      : undefined;
  const resolvedWs = sessionRef
    ? store.getWorkSessionByRef(sessionRef)
    : workSessionId
      ? store.getWorkSessionById(workSessionId)
      : undefined;
  if (!resolvedWs) return false;

  if (isGraphMutationAuth) {
    return isReadOnlyGraphMutationAuthorization(store, resolvedWs.id, baseToolName, args);
  }

  if (isTaskRetry) {
    const taskRef =
      typeof args?.['taskRef'] === 'string' && args['taskRef'].trim()
        ? args['taskRef'].trim()
        : undefined;
    if (!taskRef) return false;

    const nonProposals = store
      .listSessionTasks('work_session', resolvedWs.id)
      .filter((t) => t.taskKind !== 'proposal');
    const lowerRef = taskRef.toLowerCase();
    const target = nonProposals.find(
      (t) =>
        t.id === taskRef ||
        t.key?.toLowerCase() === lowerRef ||
        t.id === `${resolvedWs.id}:${taskRef}`,
    );
    if (!target) return false;

    let overrideRoleId: ReturnType<typeof normalizeSpecialistRoleId>;
    if (args?.['roleId'] !== undefined) {
      const parsedRole = normalizeSpecialistRoleId(args['roleId']);
      if (!parsedRole) return false;
      overrideRoleId = parsedRole;
    }
    if (typeof args?.['spec'] === 'string' && args['spec'].trim()) {
      const parsedSpecRole = parseRoleAssignReference(args['spec'].trim());
      if (!parsedSpecRole) return false;
      overrideRoleId = parsedSpecRole;
    }

    const effectiveBinding = overrideRoleId ? undefined : target.binding;
    const effectiveObjective =
      typeof args?.['objective'] === 'string' && args['objective'].trim()
        ? args['objective'].trim()
        : target.objective;
    const effectiveRoleId =
      overrideRoleId ??
      target.roleId ??
      (!effectiveBinding
        ? inferDefaultSpecialistRole({
            title: target.title,
            objective: effectiveObjective,
            ...(target.taskKind ? { taskKind: target.taskKind } : {}),
            ...(target.stepId ? { stepId: target.stepId } : {}),
          })
        : undefined);
    if (effectiveRoleId) {
      return isReadOnlyRole(effectiveRoleId);
    }
    return effectiveBinding?.permissionMode === 'readonly';
  }

  const allExecutable = store
    .listSessionTasks('work_session', resolvedWs.id)
    .filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');
  if (allExecutable.length === 0) return false;

  const rawMode =
    typeof args?.['mode'] === 'string' ? args['mode'].trim().toLowerCase() : undefined;
  if (lower.endsWith('task_run') && rawMode === 'continuous') {
    return false;
  }

  const targets = selectTaskRunTargets(allExecutable, args);
  return targets.length > 0 && targets.every((t) => isReadOnlySessionTask(t));
}

export function isReadOnlyTaskRunInvocation(
  app: OrcApp,
  workSessionId: string | undefined,
  toolName: string,
  args?: Record<string, unknown>,
): boolean {
  return isReadOnlyTaskRunForStore(app.store, workSessionId, toolName, args);
}

/**
 * Wires `DecisionService.decideDangerGuard` as a tighten-only grey-zone safety auditor
 * for `OrcIpcServer` calls, resolving scoped domain/workSession/session context cleanly.
 */
export function createIpcGreyZoneDangerAssessor(
  app: OrcApp,
  getFallbackContext: () => { readonly domainId: string; readonly cwd: string },
): IpcGreyZoneDangerAssessor {
  return async (permReq, scope, permSignal) => {
    const scopedWs = scope?.workSessionId
      ? app.store.getWorkSessionById(scope.workSessionId)
      : scope?.sessionCode
        ? app.store.getWorkSessionByRef(scope.sessionCode)
        : undefined;
    const scopedSession = scope?.sessionId
      ? app.store.getSession(scope.sessionId)
      : scopedWs
        ? app.store.getSession(scopedWs.transcriptSessionId)
        : undefined;
    const fallback = getFallbackContext();
    const domainId = scopedWs?.domainId ?? scopedSession?.domainId ?? fallback.domainId;
    const cwd = scopedWs?.cwd ?? scopedSession?.cwd ?? fallback.cwd;
    const outcome = await app.decisions.decideDangerGuard(
      { request: permReq },
      {
        domainId,
        ...(scopedWs ? { workSessionId: scopedWs.id } : {}),
        ...(scopedSession ? { sessionId: scopedSession.id } : {}),
        cwd,
        ...(scopedSession?.binding ? { sessionBinding: scopedSession.binding } : {}),
        signal: permSignal,
      },
    );
    if (outcome.result.dangerous && outcome.result.category) {
      return {
        category: outcome.result.category,
        reasonKey: 'danger.reason.decisionGreyZone',
        matched: outcome.result.reason,
      };
    }
    return undefined;
  };
}

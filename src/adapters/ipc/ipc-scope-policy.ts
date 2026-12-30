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
    const wanted = new Set((taskKeys ?? []).map((k) => k.trim().toLowerCase()));
    return allExecutable.filter(
      (t) => wanted.has(t.id.toLowerCase()) || (t.key && wanted.has(t.key.toLowerCase())),
    );
  }
  return getRunnableSessionTasks(allExecutable).filter(
    (t) => !isSessionTaskBlockedByFailure(t, allExecutable),
  );
}

/**
 * Resolves the tasks targeted by a `task_run`, `task_dispatch`, or `task_retry` invocation
 * and returns `true` ONLY when there is at least one target task and EVERY target task is
 * strictly read-only (`explorer`/`oracle`/`reviewer`/`council` or explicit `readonly` binding),
 * accounting for `roleId` / `spec` / `objective` overrides on `task_retry`.
 */
export function isReadOnlyTaskRunForStore(
  store: SqliteStore,
  workSessionId: string | undefined,
  toolName: string,
  args?: Record<string, unknown>,
): boolean {
  const lower = toolName.trim().toLowerCase();
  const isTaskRetry = lower.endsWith('task_retry');
  if (!lower.endsWith('task_run') && !lower.endsWith('task_dispatch') && !isTaskRetry) {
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

import crypto from 'node:crypto';
import { validateAcceptanceSpec } from '../domain/acceptance-spec.js';
import { DynamicDagError, isSessionTaskBlockedByFailure } from '../domain/dag.js';
import { isPendingWorkerProposal } from '../domain/session-task-tree.js';
import {
  normalizeSessionTaskKind,
  normalizeSessionTaskOrigin,
  normalizeSessionTaskStatus,
  normalizeSpecialistRoleId,
  parseRoleAssignReference,
  resolveEffectiveComplexity,
  type SessionTask,
  type SessionTaskScopeType,
  type SessionTaskTreeInput,
  type SpecialistRoleId,
  type TaskAcceptanceSpec,
} from '../domain/types.js';
import {
  ContinuousDispatchError,
  formatSessionTaskTreeLines,
  MAX_TASK_ATTEMPTS,
  MAX_TASK_RETRIES,
  TaskRetryConflictError,
  TaskRetryExhaustedError,
  type ExecutableSessionTaskInput,
  type SessionTaskService,
  type SplitDynamicSubTaskInput,
  type TaskRunCallbacks,
} from '../app/session-task-service.js';
import type { WorkSessionService } from '../app/work-session-service.js';
import { slimToolSchema, type SlimToolSchemaOverride } from './registry.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

const QUICK_PRESET_ALLOWED_TASK_TOOLS = new Set<string>([
  'task_list',
  'task_upsert',
  'task_complete',
  'task_remove',
]);

const CONTINUOUS_AUTHORIZE_RUN_ID_DESC =
  'Continuous dispatch ONLY: active mode="continuous" runId to authorize keys for upon graph commit. MUST be provided together with approveKeys; omit both for normal next_wave/single/batch tasks.';
const CONTINUOUS_APPROVE_KEYS_DESC =
  'Continuous dispatch ONLY: explicit post-mutation task keys to authorize for an already-active mode="continuous" run. MUST be provided together with authorizeForRunId; do NOT pass approveKeys alone for normal next_wave/single/batch tasks.';
const SLIM_AUTHORIZE_RUN_ID_DESC =
  'Active mode="continuous" runId only; MUST pair with approveKeys (omit for normal waves)';
const SLIM_APPROVE_KEYS_DESC =
  'Continuous run only; MUST pair with authorizeForRunId (never pass alone)';

const SESSION_TASKS_SLIM_SCHEMAS: Readonly<Record<string, SlimToolSchemaOverride>> = {
  task_list: {
    description: 'List task tree & worker status (prefer view="summary"; taskRef for single-task detail).',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      view: '"summary" (compact) or "full" (default)',
      taskRef: 'Single task key/id for full detail',
      cursor: 'Pagination cursor',
      limit: 'Page size (1-200)',
    },
  },
  task_get_output: {
    description: 'Read paged full worker output for a completed/failed task.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      taskRef: 'Task key/id',
      offset: 'Char offset',
      maxChars: 'Max chars',
      tail: 'Read from tail',
    },
  },
  task_set_tree: {
    description: 'Replace/initialize hierarchical keyed Task DAG for this session.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      expectedGraphVersion: null,
      authorizeForRunId: SLIM_AUTHORIZE_RUN_ID_DESC,
      approveKeys: SLIM_APPROVE_KEYS_DESC,
      tasks: 'Task nodes [{ key, title, objective, acceptance?, dependsOn?, roleId?, reuseWorkerFromTaskKey? }]',
      replace: null,
      compact: 'Compact JSON',
    },
  },
  task_upsert: {
    description: 'Create or update a single task (objective/role/deps/status/reuseWorkerFromTaskKey).',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      expectedGraphVersion: null,
      authorizeForRunId: SLIM_AUTHORIZE_RUN_ID_DESC,
      approveKeys: SLIM_APPROVE_KEYS_DESC,
      id: null,
      key: null,
      parentId: null,
      parentKey: null,
      title: null,
      objective: null,
      acceptance: null,
      acceptanceSpec: 'Structured acceptance constraints (cwd/checks/designReviewKey/findingIds)',
      dependsOn: null,
      roleId: null,
      bindingSpec: null,
      stepId: null,
      priority: null,
      taskKind: null,
      status: null,
      note: null,
      reuseWorkerFromTaskKey: 'Prior same-worktree task key to reuse',
      compact: 'Compact JSON',
    },
  },
  task_remove: {
    description: 'Remove a pending/unneeded task.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      expectedGraphVersion: null,
      authorizeForRunId: SLIM_AUTHORIZE_RUN_ID_DESC,
      approveKeys: SLIM_APPROVE_KEYS_DESC,
      taskRef: 'Task key/id',
      compact: 'Compact JSON',
    },
  },
  task_assign_worker: {
    description: 'Assign a specialist roleId to a task (strictly uses role configured model).',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      expectedGraphVersion: null,
      authorizeForRunId: SLIM_AUTHORIZE_RUN_ID_DESC,
      approveKeys: SLIM_APPROVE_KEYS_DESC,
      taskRef: 'Task key/id',
      roleId: null,
      bindingSpec: null,
      compact: 'Compact JSON',
    },
  },
  task_complete: {
    description: 'Mark a checklist/task done with summary.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      taskRef: 'Task key/id',
      summary: null,
      artifacts: null,
      compact: 'Compact JSON',
    },
  },
  task_replan: {
    description: 'Rebuild remaining unfinished tasks while preserving completed tasks.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      expectedGraphVersion: null,
      authorizeForRunId: SLIM_AUTHORIZE_RUN_ID_DESC,
      approveKeys: SLIM_APPROVE_KEYS_DESC,
      tasks: 'Replacement unfinished tasks',
      reason: null,
      compact: 'Compact JSON',
    },
  },
  task_insert: {
    description: 'Splice a new or remediation task into the DAG.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      expectedGraphVersion: null,
      authorizeForRunId: SLIM_AUTHORIZE_RUN_ID_DESC,
      approveKeys: SLIM_APPROVE_KEYS_DESC,
      key: null,
      title: null,
      objective: null,
      acceptance: null,
      acceptanceSpec: 'Structured acceptance constraints',
      afterTaskKeys: null,
      beforeTaskKeys: null,
      replacesFailedTaskKeys: null,
      roleId: null,
      taskKind: null,
      stepId: null,
      priority: null,
      note: null,
      reuseWorkerFromTaskKey:
        'Prior task key to reuse (defaults to recent same-role completed task; "" to opt out)',
      compact: 'Compact JSON',
    },
  },
  task_split: {
    description: 'Split a pending task into multiple subtasks.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      expectedGraphVersion: null,
      authorizeForRunId: SLIM_AUTHORIZE_RUN_ID_DESC,
      approveKeys: SLIM_APPROVE_KEYS_DESC,
      taskRef: 'Task key/id',
      subtasks: 'Replacement subtasks',
      compact: 'Compact JSON',
    },
  },
  task_skip: {
    description: 'Mark an unneeded task skipped.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      expectedGraphVersion: null,
      authorizeForRunId: SLIM_AUTHORIZE_RUN_ID_DESC,
      approveKeys: SLIM_APPROVE_KEYS_DESC,
      taskRef: 'Task key/id',
      reason: null,
      compact: 'Compact JSON',
    },
  },
  task_adopt_proposal: {
    description: 'Adopt or reject a worker-proposed follow-up task.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      expectedGraphVersion: null,
      authorizeForRunId: SLIM_AUTHORIZE_RUN_ID_DESC,
      approveKeys: SLIM_APPROVE_KEYS_DESC,
      proposalId: null,
      decision: null,
      key: null,
      roleId: null,
      acceptanceSpec: 'Structured acceptance constraints',
      afterTaskKeys: null,
      beforeTaskKeys: null,
      reason: null,
      compact: 'Compact JSON',
    },
  },
  task_message: {
    description: 'Send follow-up guidance to an existing task worker.',
    paramDescriptions: { sessionRef: 'Session code/id', taskRef: 'Task key/id', message: null },
  },
  task_run: {
    description: 'Synchronously execute a task wave (prefer async task_dispatch + task_wait).',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      mode: null,
      taskRef: 'Task key/id (for single)',
      taskKeys: 'Task keys (for batch)',
      concurrency: null,
      stickyWorker: null,
      dynamicBackfill: null,
      maxWaitMs: null,
    },
  },
  task_dispatch: {
    description: 'Dispatch async task wave or continuous run; wait with task_wait(runId).',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      mode: null,
      runId: null,
      expectedGraphVersion: null,
      taskRef: 'Task key/id',
      taskKeys: 'Task keys',
      concurrency: null,
      stickyWorker: null,
      dynamicBackfill: null,
      compact: null,
    },
  },
  task_wait: {
    description: 'Wait for dispatched tasks and return progress/stopReason.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      runId: 'Dispatch runId',
      maxWaitMs: 'Timeout ms',
      waitFor: '"all"|"any"',
      yieldToRunner: 'Yield turn until settled',
      compact: null,
    },
  },
  task_retry: {
    description: 'Retry a failed task within 2-retry budget (prefer async: true + task_wait).',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      taskRef: 'Task key/id',
      async: 'Non-blocking retry (returns runId)',
      requestId: 'Idempotency key for async retry',
      roleId: null,
      objective: null,
      acceptance: null,
      note: null,
      checksOnly: 'Run only missing acceptanceSpec.checks without re-running worker edits',
      reuseWorkerFromTaskKey:
        'Prior task key to reuse (defaults to recent same-role completed task when unset; "" to opt out)',
      compact: 'Compact JSON',
    },
  },
  task_propose: {
    description: 'Propose an out-of-scope follow-up task for Layer 2 Sage review.',
    paramDescriptions: {
      sessionRef: 'Session code/id',
      title: null,
      objective: null,
      reason: null,
      roleId: null,
      priority: null,
    },
  },
};

export const DEFAULT_TASK_RUN_MAX_WAIT_MS = 120_000;
const TASK_LIST_SUMMARY_DEFAULT_LIMIT = 50;
const TASK_LIST_MAX_LIMIT = 200;
const TASK_LIST_SUMMARY_ERROR_MAX_CHARS = 160;

function formatGraphToolError(err: unknown): string {
  if (err instanceof DynamicDagError) {
    return JSON.stringify({
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.currentGraphVersion !== undefined
        ? { currentGraphVersion: err.currentGraphVersion }
        : {}),
      ...(err.expectedGraphVersion !== undefined
        ? { expectedGraphVersion: err.expectedGraphVersion }
        : {}),
      ...(err.conflictKeys && err.conflictKeys.length > 0
        ? { conflictKeys: err.conflictKeys }
        : {}),
    });
  }
  if (err instanceof ContinuousDispatchError) {
    return JSON.stringify({
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.activeRunId !== undefined ? { activeRunId: err.activeRunId } : {}),
      ...(err.runId !== undefined ? { runId: err.runId } : {}),
      ...(err.currentGraphVersion !== undefined
        ? { currentGraphVersion: err.currentGraphVersion }
        : {}),
    });
  }
  return err instanceof Error ? err.message : String(err);
}

function parseExpectedGraphVersion(args: Record<string, unknown>): string | undefined {
  return typeof args['expectedGraphVersion'] === 'string'
    ? args['expectedGraphVersion']
    : undefined;
}

function parseAuthorizationArgs(
  args: Record<string, unknown>,
  ctx: AgentPluginContext,
  scope: { readonly scopeType: SessionTaskScopeType; readonly scopeId: string },
): {
  readonly authorizeForRunId?: string;
  readonly approveKeys?: readonly string[];
} {
  const hasRunId = args['authorizeForRunId'] !== undefined;
  const hasApproveKeys = args['approveKeys'] !== undefined;
  if (!hasRunId && !hasApproveKeys) return {};

  const callerWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
  if (ctx.mode !== 'work_session') {
    throw new ContinuousDispatchError(
      'CROSS_SESSION_RUN',
      `CROSS_SESSION_RUN: Only the active WorkSession orchestrator may authorize continuous runs (mode=${ctx.mode}).`,
    );
  }
  if (callerWsId && scope.scopeId !== callerWsId) {
    throw new ContinuousDispatchError(
      'CROSS_SESSION_RUN',
      `CROSS_SESSION_RUN: Cross-session continuous authorization is disallowed (target='${scope.scopeId}', caller='${callerWsId}').`,
    );
  }

  const authorizeForRunId =
    typeof args['authorizeForRunId'] === 'string' ? args['authorizeForRunId'] : undefined;
  const approveKeys = Array.isArray(args['approveKeys'])
    ? args['approveKeys'].filter((k): k is string => typeof k === 'string')
    : undefined;
  return {
    ...(hasRunId ? { authorizeForRunId: authorizeForRunId ?? '' } : {}),
    ...(hasApproveKeys ? { approveKeys: approveKeys ?? [] } : {}),
  };
}

function computeTaskListVersion(tasks: readonly SessionTask[]): string {
  const hash = crypto.createHash('sha256');
  for (const t of tasks) {
    hash.update(
      `${t.id}\0${t.key ?? ''}\0${t.parentId ?? ''}\0${t.position}\0${t.status}\0${t.attempts}\0${t.taskKind ?? ''}\0${t.roleId ?? ''}\0${t.dependsOn.join(',')}\0${t.updatedAt}\0${t.error ?? ''}\n`,
    );
  }
  return hash.digest('hex').slice(0, 12);
}

function encodeTaskListCursor(listVersion: string, offset: number): string {
  return Buffer.from(JSON.stringify({ v: listVersion, o: offset }), 'utf8').toString('base64url');
}

function decodeTaskListCursor(
  raw: string,
): { readonly valid: true; readonly version: string; readonly offset: number } | { readonly valid: false } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (
      typeof parsed['v'] === 'string' &&
      parsed['v'].length > 0 &&
      typeof parsed['o'] === 'number' &&
      Number.isInteger(parsed['o']) &&
      parsed['o'] >= 0
    ) {
      return { valid: true, version: parsed['v'], offset: parsed['o'] };
    }
    return { valid: false };
  } catch {
    return { valid: false };
  }
}

function clampTaskListLimit(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) {
    return fallback;
  }
  return Math.min(TASK_LIST_MAX_LIMIT, Math.max(1, Math.trunc(raw)));
}

function formatSummaryTaskItem(
  t: SessionTask,
  nonProposalKeyed: readonly SessionTask[],
): Record<string, unknown> {
  const blockedByFailure =
    t.status === 'pending' &&
    Boolean(t.key) &&
    t.taskKind !== 'proposal' &&
    isSessionTaskBlockedByFailure(t, nonProposalKeyed);
  let errorFields: Record<string, unknown> = {};
  if (t.error) {
    if (t.error.length > TASK_LIST_SUMMARY_ERROR_MAX_CHARS) {
      errorFields = {
        error: `${t.error.slice(0, TASK_LIST_SUMMARY_ERROR_MAX_CHARS - 3).trimEnd()}...`,
        hasFullError: true,
        detailHint: `Call task_list({ taskRef: "${t.key ?? t.id}" }) for full error.`,
      };
    } else {
      errorFields = { error: t.error };
    }
  }
  return {
    id: t.id,
    ...(t.key ? { key: t.key } : {}),
    title: t.title,
    status: t.status,
    ...(t.parentId ? { parentId: t.parentId } : {}),
    ...(t.roleId ? { roleId: t.roleId } : {}),
    ...(t.dependsOn.length > 0 ? { dependsOn: t.dependsOn } : {}),
    attempts: t.attempts,
    ...(t.taskKind ? { taskKind: t.taskKind } : {}),
    ...(t.acceptanceSpec
      ? {
          acceptanceSpec: {
            kind: t.acceptanceSpec.kind,
            ...(t.acceptanceSpec.cwd ? { cwd: t.acceptanceSpec.cwd } : {}),
            ...(t.acceptanceSpec.designReviewKey
              ? { designReviewKey: t.acceptanceSpec.designReviewKey }
              : {}),
            ...(t.acceptanceSpec.checks && t.acceptanceSpec.checks.length > 0
              ? { checkIds: t.acceptanceSpec.checks.map((c) => c.id) }
              : {}),
            ...(t.acceptanceSpec.remediationForFindingIds?.length
              ? { remediationForFindingIds: t.acceptanceSpec.remediationForFindingIds }
              : {}),
            ...(t.acceptanceSpec.verifiesFindingIds?.length
              ? { verifiesFindingIds: t.acceptanceSpec.verifiesFindingIds }
              : {}),
            ...(t.acceptanceSpec.enforced ? { enforced: true } : {}),
          },
        }
      : {}),
    ...(blockedByFailure ? { blockedByFailure: true } : {}),
    ...(t.permissionDenials && t.permissionDenials.length > 0
      ? { permissionDenials: t.permissionDenials }
      : {}),
    ...errorFields,
  };
}

function resolveScope(
  ctx: AgentPluginContext,
  workSessions: WorkSessionService,
  args?: Record<string, unknown>,
): { readonly scopeType: SessionTaskScopeType; readonly scopeId: string } {
  const explicitRef =
    typeof args?.['sessionRef'] === 'string' && args['sessionRef'].trim()
      ? args['sessionRef'].trim()
      : undefined;
  if (explicitRef) {
    const ws = workSessions.getWorkSession(explicitRef);
    return { scopeType: 'work_session', scopeId: ws.id };
  }
  const activeWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
  if (activeWsId) {
    return { scopeType: 'work_session', scopeId: activeWsId };
  }
  return { scopeType: 'main', scopeId: ctx.sessionId };
}

function parseAcceptanceSpecArg(raw: unknown): TaskAcceptanceSpec | undefined {
  if (raw === undefined) return undefined;
  const res = validateAcceptanceSpec(raw);
  if (!res.ok) {
    throw new DynamicDagError('INVALID_DAG', `${res.code}: ${res.reason}`);
  }
  return res.spec;
}

function parseAcceptanceSpecNullableArg(raw: unknown): TaskAcceptanceSpec | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return parseAcceptanceSpecArg(raw);
}

function parseTreeNodes(raw: unknown): SessionTaskTreeInput[] {
  if (!Array.isArray(raw)) {
    throw new Error('Argument "tasks" must be an array of task nodes.');
  }
  return raw.map((entry) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Each task node must be an object.');
    }
    const rec = entry as Record<string, unknown>;
    const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
    if (!title) throw new Error('Each task node requires a non-empty "title".');
    const roleId: SpecialistRoleId | undefined = normalizeSpecialistRoleId(rec['roleId']);
    const origin = normalizeSessionTaskOrigin(rec['origin']);
    const taskKind = normalizeSessionTaskKind(rec['taskKind']);
    const acceptanceSpec = parseAcceptanceSpecArg(rec['acceptanceSpec']);
    return {
      ...(typeof rec['id'] === 'string' && rec['id'].trim() ? { id: rec['id'].trim() } : {}),
      ...(typeof rec['key'] === 'string' && rec['key'].trim() ? { key: rec['key'].trim() } : {}),
      ...(typeof rec['stepId'] === 'string' && rec['stepId'].trim()
        ? { stepId: rec['stepId'].trim() }
        : {}),
      ...(origin ? { origin } : {}),
      ...(taskKind ? { taskKind } : {}),
      ...(typeof rec['priority'] === 'number' && Number.isFinite(rec['priority'])
        ? { priority: Math.floor(rec['priority']) }
        : {}),
      title,
      ...(typeof rec['objective'] === 'string' && rec['objective'].trim()
        ? { objective: rec['objective'].trim() }
        : {}),
      ...(typeof rec['acceptance'] === 'string' && rec['acceptance'].trim()
        ? { acceptance: rec['acceptance'].trim() }
        : {}),
      ...(acceptanceSpec ? { acceptanceSpec } : {}),
      ...(Array.isArray(rec['dependsOn'])
        ? {
            dependsOn: rec['dependsOn'].filter(
              (d): d is string => typeof d === 'string' && d.trim().length > 0,
            ),
          }
        : {}),
      ...(roleId ? { roleId } : {}),
      ...(typeof rec['reuseWorkerFromTaskKey'] === 'string' &&
      rec['reuseWorkerFromTaskKey'].trim()
        ? { reuseWorkerFromTaskKey: rec['reuseWorkerFromTaskKey'].trim() }
        : {}),
      ...(typeof rec['status'] === 'string' && rec['status'].trim()
        ? { status: normalizeSessionTaskStatus(rec['status']) }
        : {}),
      ...(typeof rec['note'] === 'string' && rec['note'].trim() ? { note: rec['note'].trim() } : {}),
      ...(Array.isArray(rec['children']) ? { children: parseTreeNodes(rec['children']) } : {}),
    };
  });
}

function buildTaskRunCallbacks(
  scope: { readonly scopeType: SessionTaskScopeType; readonly scopeId: string },
  ctx: AgentPluginContext,
  notify: (scopeType: SessionTaskScopeType, scopeId: string) => void,
): TaskRunCallbacks {
  return {
    onTaskStart(task, agentRef, model) {
      ctx.processControl?.onTaskStart?.(task, agentRef, model);
      notify(scope.scopeType, scope.scopeId);
    },
    onTaskEvent(task, event) {
      ctx.processControl?.onTaskEvent?.(task, event);
    },
    onTaskFinish(task, warnings) {
      ctx.processControl?.onTaskFinish?.(task, warnings);
      notify(scope.scopeType, scope.scopeId);
    },
    onTaskError(task, error) {
      ctx.processControl?.onTaskError?.(task, error);
      notify(scope.scopeType, scope.scopeId);
    },
    ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
  };
}

/**
 * Built-in Layer 3 (`SessionTask`) plugin (`session-tasks`):
 * unifies hierarchical lightweight progress checklists and on-demand DAG executable workers.
 */
export function createSessionTasksPlugin(
  sessionTasks: SessionTaskService,
  workSessions: WorkSessionService,
): AgentPlugin {
  return {
    id: 'session-tasks',
    name: 'Session Tasks & Workers',
    description:
      'Manage hierarchical in-session tasks (lightweight checklists or DAG-scheduled worker agents)',
    modes: ['main', 'work_session', 'task_worker'],

    buildSystemPrompt(ctx) {
      if (ctx.mode === 'main') {
        return [
          '## Session Tasks (Lightweight Checklist)',
          '- Use `task_list`, `task_upsert`, `task_set_tree`, `task_complete`, `task_remove` to view or record lightweight progress items. Worker execution (`task_run`) runs inside a WorkSession, never inside Main.',
        ].join('\n');
      }
      if (ctx.mode === 'task_worker') {
        const scopedReadLine = sessionTasks.getEfficiencyFlags().contextScopedReadHint
          ? '- **Scoped Range Reading (Opt-In)**: On known paths, locate target symbols/lines first and read bounded ranges (suggested initial read <= 8 KiB or 160 lines); expand freely for full-file verification, independent review, unknown scope, or changed files.'
          : undefined;
        const taskListLine = sessionTasks.isCompactToolsEnabled()
          ? '- Use `task_list({ view: "summary" })` to inspect sibling context (drill down with `task_list({ taskRef })` only when full details are needed). Do NOT rewrite the session DAG or expand scope silently.'
          : '- Use `task_list` to inspect sibling context. Do NOT rewrite the session DAG or expand scope silently.';
        return [
          '## Layer 3 Task Worker Protocol',
          '- You are an isolated **Task Worker** executing one scoped task under a Layer 2 WorkSession Sage.',
          taskListLine,
          '- If you uncover out-of-scope defects, missing prerequisites, or extra work needed, call `task_propose` so the parent WorkSession Sage can review and decide whether to adopt it into the DAG.',
          ...(scopedReadLine ? [scopedReadLine] : []),
        ].join('\n');
      }
      const activeWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
      const ws = activeWsId ? workSessions.getWorkSessionOptional(activeWsId) : undefined;
      if (ws?.policy.preset === 'quick') {
        return [
          '## Session Tasks ($quick Lightweight Mode)',
          '- `$quick` is a single-layer direct-execution session: no mandatory Layer 3 Task decomposition (`task_set_tree` / `task_run`). You may optionally use `task_list` / `task_upsert` to keep a lightweight checklist.',
        ].join('\n');
      }
      const effectiveComplexity = resolveEffectiveComplexity(ws?.policy);
      const directAnswerLine =
        '- **Direct Answer for Simple Q&A / Lightweight Read-Only Lookup**: If the user request is a pure question, concept explanation, config/status query, or single-point/lightweight read-only or diagnostic lookup (no workspace file changes, no build/test/mutating commands, and no cross-module deep research), complete it directly in this WorkSession main process using read-only tools (`read_file`, internal read-only `orc_*`/`orch_*`/`kb_*` tools) or lightweight read-only/diagnostic shell scripts governed by `dangerGuard` & `permissionMode`, and deliver via `session_complete` — do NOT call `task_set_tree` or `task_run` to dispatch Layer 3 Workers.';
      const mediumComplexLine =
        '- **Preset Workflow & Task Orchestration**: Follow the preset workflow steps strictly (`session_advance_step` as required) and decompose work into Layer 3 tasks (`task_set_tree` + async `task_dispatch({ mode: "next_wave" })` + `task_wait({ maxWaitMs: 120000 })`) as needed; do not skip required workflow steps to deliver via `session_complete`.';
      const efficiencyFlags = sessionTasks.getEfficiencyFlags();
      const waitYieldHintLine = efficiencyFlags.waitYield
        ? '- **Event-Driven Wait Yield**: For short tasks, call `task_wait({ runId, maxWaitMs: 120000 })` normally. For long single-batch `waitFor="all"` runs with an explicit `runId`, you may pass `yieldToRunner: true` immediately, or let the first no-change timeout auto-yield. ONLY when `{ "yieldAccepted": true }` is returned, end your turn immediately without polling; the runner will automatically resume once the batch settles.'
        : undefined;
      const waitCompactHintLine = efficiencyFlags.waitCompactResult
        ? '- **Compact Wait Payloads**: No-change `task_wait` timeouts return compact status (`runId`, running/failed/blocked/approval/nextAction) while preserving approvals, errors, and proposals; pass `detail: "full"` or call `task_get_output({ taskRef })` whenever full details are needed.'
        : undefined;
      const scopedReadHintLine = efficiencyFlags.contextScopedReadHint
        ? '- **Scoped Range Reading (Opt-In)**: For known paths, locate symbols first and read bounded slices (suggested initial read <= 8 KiB or 160 lines), expanding as needed for full-file verification, independent review, unknown scope, or changed files.'
        : undefined;
      const asyncRetryHintLine = sessionTasks.isAsyncRetryEnabled()
        ? '- **Async Retry**: For potentially long retries, prefer `task_retry({ taskRef, async: true, requestId })` followed by `task_wait({ runId, maxWaitMs: 120000 })` so transport timeouts cannot cancel running workers.'
        : undefined;
      const compactToolsHintLine = sessionTasks.isCompactToolsEnabled()
        ? '- **Compact Write-Backs & On-Demand Queries**: Prefer `compact: true` on `task_insert`, `task_replan`, `task_adopt_proposal`, `task_upsert`, `task_skip`, and `task_set_tree`. Skip redundant `task_list` calls when `task_dispatch` / `task_wait` already returned complete conclusions; when details are missing, query `task_list({ taskRef })` or `task_list({ view: "summary" })` first and use `task_get_output({ taskRef })` for complete worker evidence.'
        : undefined;
      const standardCheckHintLine = sessionTasks.isStandardCheckEnabled()
        ? '- **Controlled Standard Checks**: For mechanical read-only checks (`tsc_noemit`, `vitest_run`, `git_readonly_inspect`, `node_check_syntax`, `secret_scan`, `git_delivery_audit`, `build_check`), prefer explicit `standard_check: <templateId> [args]` objectives so `StandardCheckExecutor` runs them directly without spawning an LLM worker (never auto-executes push/deploy/write commands; rejected/failed checks stop without model fallback).'
        : undefined;
      if (sessionTasks.isPromptSlimEnabled()) {
        return [
          '## Session Tasks & DAG Execution (Layer 2 → Layer 3)',
          ...(effectiveComplexity === 'simple'
            ? ['- **Direct Answer for Simple Q&A**: Answer pure read-only lookups directly without creating tasks/workers.']
            : []),
          '- **Orchestration-only rule & Async Waves**: Prefer `task_dispatch` + `task_wait({ runId, maxWaitMs: 120000 })` over blocking `task_run`; inspect `summary`/`outputExcerpt`/`artifacts`/`error`/`attempts`/`remainingRetries`/`pendingProposals` and adapt remaining tasks via `task_replan`, `task_insert`, `task_split`, `task_upsert`, `task_skip`/`task_remove`, `task_retry`, `task_message`, `task_adopt_proposal`, or `task_get_output`.',
          '- **High-Frequency Task Tool Signatures**: `task_set_tree({ tasks })` · `task_dispatch({ mode?, taskKeys?, concurrency? })` · `task_wait({ runId?, maxWaitMs?, yieldToRunner?, detail? })` · `task_insert({ title, afterTaskKeys?, roleId? })`.',
          ...(asyncRetryHintLine ? [asyncRetryHintLine] : []),
          ...(compactToolsHintLine ? [compactToolsHintLine] : []),
          ...(standardCheckHintLine ? [standardCheckHintLine] : []),
          ...(waitCompactHintLine ? [waitCompactHintLine] : []),
          ...(waitYieldHintLine ? [waitYieldHintLine] : []),
          ...(scopedReadHintLine ? [scopedReadHintLine] : []),
        ].join('\n');
      }
      const fullWaitLoopNote = efficiencyFlags.waitYield
        ? '(short batches finish within one wait; long batches yield to WorkSessionRunner when `{ "yieldAccepted": true }` is returned instead of polling in a loop)'
        : '(repeating `task_wait` while tasks remain running)';
      return [
        '## Session Tasks & Dynamic Role Orchestration (Layer 2 Orchestrator → Layer 3 Role Workers)',
        ...(effectiveComplexity === 'simple' ? [directAnswerLine] : [mediumComplexLine]),
        '- **Orchestration-only rule (Workspace Changes / Execution / Deep Research)**: Layer 2 mechanically blocks direct workspace file-write tools (`edit`/`write`/`delete`), while shell commands are governed by `dangerGuard` and `permissionMode` (lightweight read-only/diagnostic scripts may run directly, whereas code edits, build/test runs, mutating commands, multi-step implementation, and cross-module deep research should be delegated to Layer 3 Role Workers). Decompose delegated work into keyed Layer 3 tasks with an explicit specialist `roleId` (`explorer` strictly read-only codebase scout, `oracle` strictly read-only architecture/root-cause, `reviewer` strictly read-only independent review/verification, `designer` read-write UI/UX implementation, `fixer` read-write feature/bug/test/delivery implementation, `helper` read-write mechanical CLI/Git/API/test/build/incremental-scan/MR create-or-update chores & script/command execution) via `task_set_tree` or `task_upsert`, and dispatch wave by wave using async `task_dispatch({ mode: "next_wave" })` + `task_wait({ maxWaitMs: 120000 })`. When a follow-up task operates in the same worktree and benefits from prior context, set `reuseWorkerFromTaskKey` to reuse that earlier task’s warm worker session. Note: `explorer`/`oracle`/`reviewer` are strictly read-only roles constrained by the read-only shell whitelist and cannot run `python3`/`sqlite3`/skill scripts or other non-whitelisted commands — assign such script/command tasks to `helper` or `fixer`.',
        '- **High-Frequency Task Tool Signatures**: `task_set_tree({ tasks: [{ key, title, objective, acceptance?, dependsOn?, roleId, taskKind?, reuseWorkerFromTaskKey? }] })` · `task_dispatch({ mode?: "next_wave"|"single"|"batch", taskRef?, taskKeys?, concurrency?, stickyWorker? })` · `task_wait({ runId?, maxWaitMs?: 120000, waitFor?: "all"|"any", yieldToRunner?: boolean, detail?: "compact"|"full" })` · `task_get_output({ taskRef, offset?, maxChars?, tail? })` · `task_insert({ title, key?, objective?, acceptance?, afterTaskKeys?, beforeTaskKeys?, replacesFailedTaskKeys?, roleId?, taskKind?, reuseWorkerFromTaskKey? })`. For post-verify Git commit/merge/push/cleanup tasks, set `taskKind: "delivery"`.',
        '- **Strict Role Model Binding & Ordered Fallbacks (NO unauthorized provider probing)**: Every task MUST execute strictly with its specialist role’s user-configured primary/fallback candidate list. When the user configured ordered fallbacks for a role, `orc` automatically fails over to the next configured candidate on quota/unrecoverable errors or after retry exhaustion and sticks to it within this WorkSession (without mutating global role settings). NEVER pass arbitrary `harness:provider@model` specs to `task_assign_worker` or `task_retry`, NEVER mutate global model/provider/role settings from a WorkSession, and NEVER switch to an unrelated role merely to bypass a failing model/quota.',
        `- **Async Wave-by-wave execution & 2-Retry Pause Policy**: Prefer async \`task_dispatch\` (defaults to \`mode: "next_wave"\`) followed by \`task_wait({ runId, maxWaitMs: 120000 })\` ${fullWaitLoopNote} instead of blocking \`task_run\`, so long worker runs do not hit the 180s MCP tool-call timeout; reuse warm same-worktree worker context via \`reuseWorkerFromTaskKey\` where appropriate, and inspect structured reports (\`summary\`, \`outputExcerpt\`, \`artifacts\`, \`error\`, \`attempts\`, \`remainingRetries\`, \`failedKeys\`, \`blockedKeys\`, \`sessionPaused\`, \`pauseReason\`, \`pendingProposals\`, \`remainingTasks\`). Each failing task has at most **2 retries** per candidate (3 attempts per candidate, carried over across remediation/replan replacements; if ordered fallbacks are configured for the role, \`orc\` automatically switches candidates before pausing). Once all configured candidates and retries are exhausted, \`orc\` automatically pauses the WorkSession — STOP retrying immediately and report the failed task, role, attempted model(s), and exact failure reason to the user so they can resolve it and resume (\`$resume\`).`,
        ...(asyncRetryHintLine ? [asyncRetryHintLine] : []),
        ...(compactToolsHintLine ? [compactToolsHintLine] : []),
        ...(standardCheckHintLine ? [standardCheckHintLine] : []),
        ...(waitCompactHintLine ? [waitCompactHintLine] : []),
        ...(waitYieldHintLine ? [waitYieldHintLine] : []),
        ...(scopedReadHintLine ? [scopedReadHintLine] : []),
        '- **Dynamic task adaptation after every wave**: Adjust the remaining task list based on real task outcomes — use `task_replan` to rebuild remaining unfinished tasks while preserving completed tasks, `task_insert` (with `afterTaskKeys`/`beforeTaskKeys` or `replacesFailedTaskKeys`) to splice new/remediation tasks, `task_split` to break down a complex pending task, `task_upsert` to revise a pending task’s objective/role/dependencies/`reuseWorkerFromTaskKey`, `task_skip`/`task_remove` to prune unneeded tasks, `task_retry` (with optional revised `roleId`/`objective`/`note`, within the 2-retry limit) to retry a failed task, `task_message` to guide a worker, and `task_adopt_proposal` to accept/reject worker discoveries.',
      ].join('\n');
    },

    createTools(ctx): readonly RegisteredPluginTool[] {
      const notify = (scopeType: SessionTaskScopeType, scopeId: string): void => {
        ctx.onTasksChanged?.(scopeType, scopeId);
        ctx.processControl?.onTasksChanged?.(scopeType, scopeId);
        ctx.onStateChanged?.();
        ctx.processControl?.onStateChanged?.();
      };

      const tools: RegisteredPluginTool[] = [
        {
          pluginId: 'session-tasks',
          tier: 'readonly',
          name: 'task_list',
          description:
            'List the hierarchical task tree and worker status for the current (or specified) WorkSession. Prefer view="summary" for compact status/blocker projection and taskRef for single-task full detail drilldown; defaults to view="full" for backward compatibility.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string', description: 'Optional WorkSession code/id' },
              view: {
                type: 'string',
                enum: ['summary', 'full'],
                description:
                  'Projection view: "summary" returns compact task headers + pagination/version; "full" (default) returns legacy full objects, token stats, and formatted tree.',
              },
              taskRef: {
                type: 'string',
                description:
                  'Optional single task id or key to retrieve full details (objective, acceptance, full error, summary, artifacts, blocker/proposal state) on demand.',
              },
              cursor: {
                type: 'string',
                description:
                  'Optional pagination cursor from a previous task_list call (bound to listVersion; mutations flag staleCursor).',
              },
              limit: {
                type: 'number',
                description: 'Optional page size for paginated listing (1–200; default 50 in summary view).',
              },
            },
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              const tree = sessionTasks.getTree(scope.scopeType, scope.scopeId);
              const compactEnabled = sessionTasks.isCompactToolsEnabled();
              const rawTaskRef =
                typeof args['taskRef'] === 'string' && args['taskRef'].trim()
                  ? args['taskRef'].trim()
                  : undefined;
              const rawView =
                typeof args['view'] === 'string' ? args['view'].trim().toLowerCase() : undefined;
              if (rawView !== undefined && rawView !== 'summary' && rawView !== 'full') {
                return {
                  content: `Invalid view '${String(args['view'])}'. Expected "summary" or "full".`,
                  isError: true,
                };
              }
              const view: 'summary' | 'full' = rawView === 'summary' ? 'summary' : 'full';
              const rawCursor =
                typeof args['cursor'] === 'string' && args['cursor'].trim()
                  ? args['cursor'].trim()
                  : undefined;
              const hasExplicitLimit =
                typeof args['limit'] === 'number' && Number.isFinite(args['limit']);

              if (compactEnabled && rawTaskRef) {
                const lowerRef = rawTaskRef.toLowerCase();
                const found = tree.flat.find(
                  (t) =>
                    t.id === rawTaskRef ||
                    t.key?.toLowerCase() === lowerRef ||
                    t.id === `${scope.scopeId}:${rawTaskRef}`,
                );
                if (!found) {
                  return {
                    content: `Task '${rawTaskRef}' not found in scope '${scope.scopeId}'.`,
                    isError: true,
                  };
                }
                const listVersion = computeTaskListVersion(tree.flat);
                const pendingProposalsCount = tree.flat.filter((t) =>
                  isPendingWorkerProposal(t),
                ).length;
                const nonProposalKeyed = tree.flat.filter(
                  (t) => Boolean(t.key) && t.taskKind !== 'proposal',
                );
                const blockedByFailure =
                  found.status === 'pending' &&
                  Boolean(found.key) &&
                  found.taskKind !== 'proposal' &&
                  isSessionTaskBlockedByFailure(found, nonProposalKeyed);
                const taskUsage =
                  scope.scopeType === 'work_session' && found.workerSessionId
                    ? sessionTasks.getTaskTokenUsage(found.id)
                    : undefined;
                return {
                  content: JSON.stringify({
                    view: 'detail',
                    scopeType: tree.scopeType,
                    scopeId: tree.scopeId,
                    listVersion,
                    graphVersion: tree.graphVersion,
                    pendingProposalsCount,
                    task: {
                      ...found,
                      blockedByFailure,
                      isPendingProposal: isPendingWorkerProposal(found),
                      ...(taskUsage && taskUsage.totalTokens > 0 ? { tokenUsage: taskUsage } : {}),
                    },
                  }),
                  isError: false,
                };
              }

              if (compactEnabled && view === 'summary') {
                const listVersion = computeTaskListVersion(tree.flat);
                const pendingProposalsCount = tree.flat.filter((t) =>
                  isPendingWorkerProposal(t),
                ).length;
                const nonProposalKeyed = tree.flat.filter(
                  (t) => Boolean(t.key) && t.taskKind !== 'proposal',
                );
                const pageLimit = clampTaskListLimit(args['limit'], TASK_LIST_SUMMARY_DEFAULT_LIMIT);
                let offset = 0;
                if (rawCursor) {
                  const decoded = decodeTaskListCursor(rawCursor);
                  if (!decoded.valid) {
                    return {
                      content: JSON.stringify({
                        view: 'summary',
                        scopeId: tree.scopeId,
                        summary: tree.summary,
                        listVersion,
                        graphVersion: tree.graphVersion,
                        staleCursor: true,
                        refreshHint:
                          'Invalid pagination cursor. Re-query task_list({ view: "summary" }) without cursor to refresh.',
                        pendingProposalsCount,
                        hasMore: tree.flat.length > 0,
                        tasks: [],
                      }),
                      isError: false,
                    };
                  }
                  if (decoded.version !== listVersion) {
                    return {
                      content: JSON.stringify({
                        view: 'summary',
                        scopeId: tree.scopeId,
                        summary: tree.summary,
                        listVersion,
                        graphVersion: tree.graphVersion,
                        staleCursor: true,
                        expectedListVersion: decoded.version,
                        refreshHint:
                          'Task list changed since cursor was issued. Re-query task_list({ view: "summary" }) without cursor to refresh.',
                        pendingProposalsCount,
                        hasMore: tree.flat.length > 0,
                        tasks: [],
                      }),
                      isError: false,
                    };
                  }
                  offset = decoded.offset;
                }
                const pageSlice = tree.flat.slice(offset, offset + pageLimit);
                const nextOffset = offset + pageSlice.length;
                const hasMore = nextOffset < tree.flat.length;
                const nextCursor = hasMore
                  ? encodeTaskListCursor(listVersion, nextOffset)
                  : undefined;
                return {
                  content: JSON.stringify({
                    view: 'summary',
                    scopeId: tree.scopeId,
                    summary: tree.summary,
                    listVersion,
                    graphVersion: tree.graphVersion,
                    pendingProposalsCount,
                    hasMore,
                    ...(nextCursor ? { nextCursor } : {}),
                    tasks: pageSlice.map((t) => formatSummaryTaskItem(t, nonProposalKeyed)),
                  }),
                  isError: false,
                };
              }

              const sessionTokenUsage =
                scope.scopeType === 'work_session'
                  ? workSessions.getWorkSessionTokenUsage(scope.scopeId)
                  : undefined;
              const tasksWithUsage = tree.flat.map((t) => {
                const taskUsage =
                  scope.scopeType === 'work_session'
                    ? (sessionTokenUsage?.byTaskId[t.id] ??
                        (t.workerSessionId ? sessionTasks.getTaskTokenUsage(t.id) : undefined))
                    : undefined;
                return taskUsage && taskUsage.totalTokens > 0 ? { ...t, tokenUsage: taskUsage } : t;
              });

              if (compactEnabled && (rawCursor || hasExplicitLimit)) {
                const listVersion = computeTaskListVersion(tree.flat);
                const pageLimit = clampTaskListLimit(args['limit'], TASK_LIST_SUMMARY_DEFAULT_LIMIT);
                let offset = 0;
                if (rawCursor) {
                  const decoded = decodeTaskListCursor(rawCursor);
                  if (!decoded.valid || decoded.version !== listVersion) {
                    return {
                      content: JSON.stringify(
                        {
                          scopeType: tree.scopeType,
                          scopeId: tree.scopeId,
                          summary: tree.summary,
                          listVersion,
                          graphVersion: tree.graphVersion,
                          staleCursor: true,
                          ...(decoded.valid ? { expectedListVersion: decoded.version } : {}),
                          refreshHint:
                            'Task list changed since cursor was issued. Re-query task_list without cursor to refresh.',
                          hasMore: tasksWithUsage.length > 0,
                          tasks: [],
                        },
                        null,
                        2,
                      ),
                      isError: false,
                    };
                  }
                  offset = decoded.offset;
                }
                const pageSlice = tasksWithUsage.slice(offset, offset + pageLimit);
                const nextOffset = offset + pageSlice.length;
                const hasMore = nextOffset < tasksWithUsage.length;
                const nextCursor = hasMore
                  ? encodeTaskListCursor(listVersion, nextOffset)
                  : undefined;
                return {
                  content: JSON.stringify(
                    {
                      scopeType: tree.scopeType,
                      scopeId: tree.scopeId,
                      summary: tree.summary,
                      ...(sessionTokenUsage ? { sessionTokenUsage } : {}),
                      listVersion,
                      graphVersion: tree.graphVersion,
                      hasMore,
                      ...(nextCursor ? { nextCursor } : {}),
                      formatted: formatSessionTaskTreeLines(tree.roots, { showIds: true }),
                      tasks: pageSlice,
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }

              return {
                content: JSON.stringify(
                  {
                    scopeType: tree.scopeType,
                    scopeId: tree.scopeId,
                    summary: tree.summary,
                    graphVersion: tree.graphVersion,
                    ...(sessionTokenUsage ? { sessionTokenUsage } : {}),
                    formatted: formatSessionTaskTreeLines(tree.roots, { showIds: true }),
                    tasks: tasksWithUsage,
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
      ];

      if (ctx.mode !== 'task_worker') {
        tools.push(
          {
            pluginId: 'session-tasks',
            tier: 'readonly',
            name: 'task_get_output',
            description:
              'Read the full (or paginated / tail-sliced) untruncated assistant output for a specific Layer 3 task worker, safely isolated even when stickyWorker reuses a worker session. Use this whenever task_wait / session_get_result summary or outputExcerpt is truncated.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string', description: 'Optional WorkSession code/id' },
                taskRef: { type: 'string', description: 'Task key (e.g. T1) or task id' },
                offset: {
                  type: 'number',
                  description:
                    'Character offset to start reading from (default 0; ignored when tail=true)',
                },
                maxChars: {
                  type: 'number',
                  description: 'Maximum characters to return (default 12000, max 64000)',
                },
                tail: {
                  type: 'boolean',
                  description:
                    'When true, return the trailing maxChars of the output (useful for reading the final conclusion)',
                },
              },
              required: ['taskRef'],
            },
            execute(args) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return {
                    content: 'task_get_output requires a WorkSession scope (pass sessionRef).',
                    isError: true,
                  };
                }
                const taskRef = String(args['taskRef'] ?? '').trim();
                if (!taskRef) {
                  return { content: 'Missing required argument "taskRef".', isError: true };
                }
                const offset =
                  typeof args['offset'] === 'number' && Number.isFinite(args['offset'])
                    ? args['offset']
                    : undefined;
                const maxChars =
                  typeof args['maxChars'] === 'number' && Number.isFinite(args['maxChars'])
                    ? args['maxChars']
                    : undefined;
                const tail = args['tail'] === true ? true : undefined;
                const res = sessionTasks.getTaskOutput(scope.scopeId, taskRef, {
                  ...(offset !== undefined ? { offset } : {}),
                  ...(maxChars !== undefined ? { maxChars } : {}),
                  ...(tail !== undefined ? { tail } : {}),
                });
                return { content: JSON.stringify(res, null, 2), isError: false };
              } catch (err) {
                return { content: err instanceof Error ? err.message : String(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'tracking',
            name: 'task_set_tree',
          description:
            'Initialize or replace the hierarchical task tree (up to 8 levels deep) for the current or specified WorkSession. Assign a specialist roleId ("explorer"|"oracle"|"reviewer"|"designer"|"fixer"|"helper") to each executable task. To dynamically adjust remaining tasks after some tasks are already done, prefer `task_replan` / `task_insert` / `task_split` / `task_upsert` / `task_skip`.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string', description: 'Optional WorkSession code/id' },
                expectedGraphVersion: {
                  type: 'string',
                  description:
                    'Optional optimistic-concurrency graphVersion from task_list; rejects with GRAPH_STALE if graph changed.',
                },
                authorizeForRunId: {
                  type: 'string',
                  description: CONTINUOUS_AUTHORIZE_RUN_ID_DESC,
                },
                approveKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: CONTINUOUS_APPROVE_KEYS_DESC,
                },
                replaceCompleted: {
                  type: 'boolean',
                  description:
                    'Set true only if you intentionally want to overwrite already-completed tasks (default false; use task_replan instead to preserve completed work)',
                },
                compact: {
                  type: 'boolean',
                  description:
                    'When true, return compact changed fields, validation result, and next step instead of verbose formatted tree.',
                },
                tasks: {
                  type: 'array',
                  description:
                    'Hierarchical array of { id?, key?, title, objective?, acceptance?, dependsOn?, roleId? ("explorer"|"oracle"|"reviewer"|"designer"|"fixer"|"helper"), taskKind? ("task"|"subtask"|"remediation"|"verification"|"delivery"), reuseWorkerFromTaskKey?, status?, note?, children? }',
                },
              },
              required: ['tasks'],
            },
            execute(args) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                const expectedGraphVersion = parseExpectedGraphVersion(args);
                const replaceCompleted = args['replaceCompleted'] === true;
                if (scope.scopeType === 'work_session' && !replaceCompleted) {
                  const existing = sessionTasks.getTree(scope.scopeType, scope.scopeId).flat;
                  const doneTasks = existing.filter((t) => t.status === 'done');
                  if (doneTasks.length > 0) {
                    const doneKeys = doneTasks.map((t) => t.key ?? t.id).join(', ');
                    return {
                      content: `Session already has ${doneTasks.length} completed task(s) (${doneKeys}). Use task_replan to rebuild remaining tasks while preserving completed work, or task_insert / task_split / task_upsert / task_skip for targeted adjustments (pass replaceCompleted: true only to overwrite the entire tree).`,
                      isError: true,
                    };
                  }
                }
                const nodes = parseTreeNodes(args['tasks']);
                const auth = parseAuthorizationArgs(args, ctx, scope);
                const tree = sessionTasks.setTree(scope.scopeType, scope.scopeId, nodes, {
                  ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                  ...(replaceCompleted ? { forceReset: true } : {}),
                  forbidStatusForgery: true,
                  ...auth,
                });
                notify(scope.scopeType, scope.scopeId);
                if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                  return {
                    content: JSON.stringify({
                      ok: true,
                      changed: ['tasks'],
                      taskCount: tree.flat.length,
                      keys: tree.flat.map((t) => t.key ?? t.id),
                      summary: tree.summary,
                      listVersion: computeTaskListVersion(tree.flat),
                      graphVersion: tree.graphVersion,
                      validation: { valid: true },
                      nextStep: 'Dispatch ready tasks with task_dispatch({ mode: "next_wave" }).',
                    }),
                    isError: false,
                  };
                }
                return {
                  content: JSON.stringify(
                    {
                      summary: tree.summary,
                      graphVersion: tree.graphVersion,
                      formatted: formatSessionTaskTreeLines(tree.roots, { showIds: true }),
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              } catch (err) {
                return { content: formatGraphToolError(err), isError: true };
              }
            },
        },
        {
          pluginId: 'session-tasks',
          tier: 'tracking',
          name: 'task_upsert',
          description:
            'Create or update a single task (lightweight checklist step or keyed executable worker task) in the current or specified WorkSession.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              expectedGraphVersion: {
                type: 'string',
                description:
                  'Optional optimistic-concurrency graphVersion from task_list; rejects with GRAPH_STALE if graph changed.',
              },
              authorizeForRunId: {
                type: 'string',
                description: CONTINUOUS_AUTHORIZE_RUN_ID_DESC,
              },
              approveKeys: {
                type: 'array',
                items: { type: 'string' },
                description: CONTINUOUS_APPROVE_KEYS_DESC,
              },
              id: { type: 'string' },
              key: { type: 'string', description: 'Optional short DAG key like T1, T2' },
              parentId: { type: ['string', 'null'] },
              position: { type: 'number' },
              stepId: { type: ['string', 'null'], description: 'Optional preset workflow step ID' },
              origin: {
                type: 'string',
                enum: ['preset', 'planned', 'dynamic', 'worker_proposed'],
              },
              taskKind: {
                type: 'string',
                enum: ['task', 'subtask', 'remediation', 'verification', 'delivery', 'proposal'],
              },
              priority: { type: 'number', description: 'Higher priority runs first in a wave' },
              title: { type: 'string' },
              objective: { type: 'string' },
              acceptance: { type: 'string' },
              acceptanceSpec: {
                type: ['object', 'null'],
                description:
                  'Optional structured TaskAcceptanceSpec (version:1, kind, cwd?, designReviewKey?, caseIds?, checks?, remediationForFindingIds?, verifiesFindingIds?, enforced?)',
              },
              dependsOn: { type: 'array', items: { type: 'string' } },
              roleId: {
                type: ['string', 'null'],
                description:
                  'Optional specialist roleId ("explorer"|"oracle"|"reviewer"|"designer"|"fixer"|"helper") or null to clear',
              },
              reuseWorkerFromTaskKey: {
                type: ['string', 'null'],
                description:
                  'Optional prior task key whose worker session/context should be reused in the same worktree (null to clear)',
              },
              status: {
                type: 'string',
                enum: [
                  'pending',
                  'in_progress',
                  'waiting_approval',
                  'done',
                  'failed',
                  'blocked',
                  'cancelled',
                  'skipped',
                ],
              },
              note: { type: ['string', 'null'] },
              compact: {
                type: 'boolean',
                description:
                  'When true, return compact changed fields, remaining retries, validation result, and next step.',
              },
            },
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              const nextStatus =
                typeof args['status'] === 'string'
                  ? normalizeSessionTaskStatus(args['status'])
                  : undefined;
              if (scope.scopeType === 'work_session' && nextStatus === 'pending') {
                const ws = workSessions.getWorkSession(scope.scopeId);
                const lookupRef =
                  (typeof args['id'] === 'string' && args['id'].trim()) ||
                  (typeof args['key'] === 'string' && args['key'].trim()) ||
                  undefined;
                if (lookupRef) {
                  const existing = sessionTasks
                    .listTasks(scope.scopeId)
                    .find(
                      (t) =>
                        t.id === lookupRef ||
                        t.key?.toLowerCase() === lookupRef.toLowerCase(),
                    );
                  const existingBudget = existing
                    ? sessionTasks.getTaskRetryBudget(scope.scopeId, existing)
                    : undefined;
                  if (
                    existing &&
                    (existingBudget?.exhausted ||
                      (existing.status === 'failed' && ws.status === 'paused'))
                  ) {
                    const maxAttempts = existingBudget?.maxAttempts ?? MAX_TASK_ATTEMPTS;
                    return {
                      content: JSON.stringify(
                        {
                          ok: false,
                          retryBudgetExhausted: true,
                          sessionPaused: ws.status === 'paused',
                          taskKey: existing.key ?? existing.id,
                          attempts: existing.attempts,
                          maxAttempts,
                          error: `Task '${existing.key ?? existing.id}' already exhausted its ${MAX_TASK_RETRIES} retries (attempts=${existing.attempts}/${maxAttempts}). Do not reset it to pending; report the failure reason to the user and wait for $resume.`,
                        },
                        null,
                        2,
                      ),
                      isError: true,
                    };
                  }
                }
              }
              const roleId =
                args['roleId'] === null
                  ? null
                  : normalizeSpecialistRoleId(args['roleId']);
              const origin = normalizeSessionTaskOrigin(args['origin']);
              const taskKind = normalizeSessionTaskKind(args['taskKind']);
              const expectedGraphVersion = parseExpectedGraphVersion(args);
              const auth = parseAuthorizationArgs(args, ctx, scope);
              const acceptanceSpec = parseAcceptanceSpecNullableArg(args['acceptanceSpec']);
              const item = sessionTasks.upsertTask(scope.scopeType, scope.scopeId, {
                ...(typeof args['id'] === 'string' ? { id: args['id'] } : {}),
                ...(typeof args['key'] === 'string' ? { key: args['key'] } : {}),
                ...(args['parentId'] === null || typeof args['parentId'] === 'string'
                  ? { parentId: args['parentId'] as string | null }
                  : {}),
                ...(typeof args['position'] === 'number' ? { position: args['position'] } : {}),
                ...(args['stepId'] === null || typeof args['stepId'] === 'string'
                  ? { stepId: args['stepId'] as string | null }
                  : {}),
                ...(origin ? { origin } : {}),
                ...(taskKind ? { taskKind } : {}),
                ...(typeof args['priority'] === 'number' && Number.isFinite(args['priority'])
                  ? { priority: Math.floor(args['priority']) }
                  : {}),
                ...(typeof args['title'] === 'string' ? { title: args['title'] } : {}),
                ...(typeof args['objective'] === 'string' ? { objective: args['objective'] } : {}),
                ...(typeof args['acceptance'] === 'string'
                  ? { acceptance: args['acceptance'] }
                  : {}),
                ...(acceptanceSpec !== undefined ? { acceptanceSpec } : {}),
                ...(Array.isArray(args['dependsOn'])
                  ? {
                      dependsOn: args['dependsOn'].filter(
                        (d): d is string => typeof d === 'string',
                      ),
                    }
                  : {}),
                ...(roleId !== undefined ? { roleId } : {}),
                ...(args['reuseWorkerFromTaskKey'] === null ||
                typeof args['reuseWorkerFromTaskKey'] === 'string'
                  ? {
                      reuseWorkerFromTaskKey:
                        typeof args['reuseWorkerFromTaskKey'] === 'string'
                          ? args['reuseWorkerFromTaskKey'].trim() || null
                          : null,
                    }
                  : {}),
                ...(nextStatus !== undefined ? { status: nextStatus } : {}),
                ...(args['note'] === null || typeof args['note'] === 'string'
                  ? { note: args['note'] as string | null }
                  : {}),
                ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                ...auth,
                forbidStatusForgery: true,
              });
              const graphVersion = sessionTasks.getGraphVersion(scope.scopeType, scope.scopeId);
              notify(scope.scopeType, scope.scopeId);
              if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                const changedFields = [
                  'title',
                  'objective',
                  'acceptance',
                  'dependsOn',
                  'roleId',
                  'reuseWorkerFromTaskKey',
                  'status',
                  'note',
                  'priority',
                  'stepId',
                  'parentId',
                ].filter((k) => args[k] !== undefined);
                const remainingRetries =
                  scope.scopeType === 'work_session'
                    ? sessionTasks.getTaskRetryBudget(scope.scopeId, item).remainingRetries
                    : Math.max(0, MAX_TASK_ATTEMPTS - item.attempts);
                return {
                  content: JSON.stringify({
                    ok: true,
                    id: item.id,
                    ...(item.key ? { key: item.key } : {}),
                    status: item.status,
                    ...(item.roleId ? { roleId: item.roleId } : {}),
                    attempts: item.attempts,
                    remainingRetries,
                    graphVersion,
                    affectedKeys: [item.key ?? item.id],
                    changed: changedFields,
                    validation: { valid: true },
                    nextStep:
                      item.status === 'pending'
                        ? 'Dispatch with task_dispatch or inspect with task_list({ view: "summary" }).'
                        : `Task ${item.key ?? item.id} updated (${item.status}).`,
                  }),
                  isError: false,
                };
              }
              return {
                content: JSON.stringify({ ...item, graphVersion }, null, 2),
                isError: false,
              };
            } catch (err) {
              return { content: formatGraphToolError(err), isError: true };
            }
          },
        },
        {
          pluginId: 'session-tasks',
          tier: 'tracking',
          name: 'task_remove',
          description: 'Remove a task (and any child tasks or attached worker session) by id or key.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              expectedGraphVersion: {
                type: 'string',
                description:
                  'Optional optimistic-concurrency graphVersion from task_list; rejects with GRAPH_STALE if graph changed.',
              },
              authorizeForRunId: {
                type: 'string',
                description: CONTINUOUS_AUTHORIZE_RUN_ID_DESC,
              },
              approveKeys: {
                type: 'array',
                items: { type: 'string' },
                description: CONTINUOUS_APPROVE_KEYS_DESC,
              },
              taskRef: { type: 'string', description: 'Task id or key (e.g. T1)' },
              compact: { type: 'boolean', description: 'Return compact confirmation payload.' },
            },
            required: ['taskRef'],
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              const expectedGraphVersion = parseExpectedGraphVersion(args);
              const taskRef = String(args['taskRef'] ?? '').trim();
              if (!taskRef) return { content: 'Missing taskRef.', isError: true };
              if (scope.scopeType === 'work_session') {
                const ws = workSessions.getWorkSession(scope.scopeId);
                const existing = sessionTasks
                  .listTasks(scope.scopeId)
                  .find(
                    (t) =>
                      t.id === taskRef ||
                      t.key?.toLowerCase() === taskRef.toLowerCase(),
                  );
                const existingBudget = existing
                  ? sessionTasks.getTaskRetryBudget(scope.scopeId, existing)
                  : undefined;
                if (
                  existing &&
                  existing.status === 'failed' &&
                  (existingBudget?.exhausted || ws.status === 'paused')
                ) {
                  const maxAttempts = existingBudget?.maxAttempts ?? MAX_TASK_ATTEMPTS;
                  return {
                    content: `Cannot remove failed task '${existing.key ?? existing.id}' after retry budget exhaustion (${existing.attempts}/${maxAttempts} attempts). Leave the paused task intact so the user can inspect the failure and resume with $resume.`,
                    isError: true,
                  };
                }
              }
              const auth = parseAuthorizationArgs(args, ctx, scope);
              const removed = sessionTasks.removeTask(scope.scopeType, scope.scopeId, taskRef, {
                ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                ...auth,
              });
              const graphVersion = sessionTasks.getGraphVersion(scope.scopeType, scope.scopeId);
              if (removed) notify(scope.scopeType, scope.scopeId);
              if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    removed,
                    taskRef,
                    graphVersion,
                    affectedKeys: removed ? [taskRef] : [],
                    changed: removed ? ['removed'] : [],
                    validation: { valid: true },
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify({ removed, taskRef, graphVersion }), isError: false };
            } catch (err) {
              return { content: formatGraphToolError(err), isError: true };
            }
          },
        },
        {
          pluginId: 'session-tasks',
          tier: 'orchestrator_plan',
          name: 'task_assign_worker',
          description:
            'Assign a specialist role (@explorer/@oracle/@reviewer/@designer/@fixer/@helper) to a WorkSession task so it executes strictly with that role’s user-configured model. Arbitrary provider/model binding specs are disallowed.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              expectedGraphVersion: {
                type: 'string',
                description:
                  'Optional optimistic-concurrency graphVersion from task_list; rejects with GRAPH_STALE if graph changed.',
              },
              authorizeForRunId: {
                type: 'string',
                description: CONTINUOUS_AUTHORIZE_RUN_ID_DESC,
              },
              approveKeys: {
                type: 'array',
                items: { type: 'string' },
                description: CONTINUOUS_APPROVE_KEYS_DESC,
              },
              taskRef: { type: 'string', description: 'Task key or id' },
              spec: {
                type: 'string',
                description:
                  'Specialist role reference ("@explorer", "@oracle", "@reviewer", "@designer", "@fixer", "@helper", or "role:<id>") or "default" to clear explicit override. Raw provider/model specs (e.g. "native:...", "pi:...", "acp:...") are prohibited.',
              },
              compact: { type: 'boolean', description: 'Return compact confirmation payload.' },
            },
            required: ['taskRef', 'spec'],
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              if (scope.scopeType !== 'work_session') {
                return {
                  content: 'task_assign_worker requires a WorkSession scope (pass sessionRef).',
                  isError: true,
                };
              }
              const expectedGraphVersion = parseExpectedGraphVersion(args);
              const taskRef = String(args['taskRef'] ?? '').trim();
              const spec = String(args['spec'] ?? '').trim();
              if (!taskRef || !spec) {
                return { content: 'taskRef and spec are required.', isError: true };
              }
              const roleRef = parseRoleAssignReference(spec);
              const auth = parseAuthorizationArgs(args, ctx, scope);
              const lowerSpec = spec.toLowerCase();
              let updated;
              if (roleRef !== undefined) {
                updated = sessionTasks.assignTaskRole(scope.scopeId, taskRef, roleRef, {
                  clearBinding: true,
                  ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                  ...auth,
                });
              } else if (lowerSpec === 'default' || lowerSpec === 'none') {
                updated = sessionTasks.assignTaskWorker(scope.scopeId, taskRef, null, {
                  roleId: null,
                  ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                  ...auth,
                });
              } else {
                return {
                  content: `Direct provider/model override ('${spec}') is prohibited for agent orchestration to prevent unauthorized billing. Assign a specialist role (@explorer, @oracle, @reviewer, @designer, @fixer, @helper) or 'default' so execution strictly follows the user-configured role model.`,
                  isError: true,
                };
              }
              const graphVersion = sessionTasks.getGraphVersion(scope.scopeType, scope.scopeId);
              notify(scope.scopeType, scope.scopeId);
              if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    id: updated.id,
                    ...(updated.key ? { key: updated.key } : {}),
                    roleId: updated.roleId ?? null,
                    graphVersion,
                    affectedKeys: [updated.key ?? updated.id],
                    changed: ['roleId', 'binding'],
                    validation: { valid: true },
                  }),
                  isError: false,
                };
              }
              return {
                content: JSON.stringify({ ...updated, graphVersion }, null, 2),
                isError: false,
              };
            } catch (err) {
              return { content: formatGraphToolError(err), isError: true };
            }
          },
        },
        {
          pluginId: 'session-tasks',
          tier: 'tracking',
          name: 'task_complete',
          description: 'Mark a task as done with an optional completion summary.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              taskRef: { type: 'string' },
              summary: { type: 'string' },
              compact: { type: 'boolean', description: 'Return compact confirmation payload.' },
            },
            required: ['taskRef'],
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              const taskRef = String(args['taskRef'] ?? '').trim();
              if (!taskRef) return { content: 'Missing taskRef.', isError: true };
              const updated =
                scope.scopeType === 'work_session'
                  ? sessionTasks.completeTask(
                      scope.scopeId,
                      taskRef,
                      typeof args['summary'] === 'string' ? args['summary'] : undefined,
                    )
                  : sessionTasks.upsertTask(scope.scopeType, scope.scopeId, {
                      id: taskRef,
                      status: 'done',
                      ...(typeof args['summary'] === 'string' ? { note: args['summary'] } : {}),
                    });
              notify(scope.scopeType, scope.scopeId);
              if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    id: updated.id,
                    ...(updated.key ? { key: updated.key } : {}),
                    status: updated.status,
                    changed: [
                      'status',
                      ...(typeof args['summary'] === 'string' ? ['summary'] : []),
                    ],
                    validation: { valid: true },
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(updated, null, 2), isError: false };
            } catch (err) {
              return { content: formatGraphToolError(err), isError: true };
            }
          },
        },
        );
      }

      if (ctx.mode === 'task_worker') {
        tools.push({
          pluginId: 'session-tasks',
          tier: 'tracking',
          name: 'task_propose',
          description:
            'Propose a dynamic follow-up, prerequisite, or remediation task to the parent WorkSession Sage for review and DAG adoption.',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short imperative title for the proposed task' },
              objective: { type: 'string', description: 'Concrete execution objective' },
              acceptance: { type: 'string', description: 'Checkable acceptance criteria' },
              rationale: {
                type: 'string',
                description: 'Why this newly discovered work is needed',
              },
              roleId: {
                type: 'string',
                enum: ['explorer', 'oracle', 'reviewer', 'designer', 'fixer', 'helper'],
              },
              priority: { type: 'number' },
              compact: { type: 'boolean', description: 'Return compact confirmation payload.' },
            },
            required: ['title'],
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              if (scope.scopeType !== 'work_session') {
                return { content: 'task_propose requires a WorkSession scope.', isError: true };
              }
              const roleId: SpecialistRoleId | undefined = normalizeSpecialistRoleId(args['roleId']);
              const proposal = sessionTasks.proposeDynamicTask(scope.scopeId, {
                title: String(args['title'] ?? ''),
                ...(typeof args['objective'] === 'string' ? { objective: args['objective'] } : {}),
                ...(typeof args['acceptance'] === 'string'
                  ? { acceptance: args['acceptance'] }
                  : {}),
                ...(typeof args['rationale'] === 'string' ? { rationale: args['rationale'] } : {}),
                ...(roleId ? { roleId } : {}),
                ...(typeof args['priority'] === 'number' && Number.isFinite(args['priority'])
                  ? { priority: Math.floor(args['priority']) }
                  : {}),
                ...(ctx.taskKey ? { proposedByTaskRef: ctx.taskKey } : {}),
              });
              notify(scope.scopeType, scope.scopeId);
              if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                return {
                  content: JSON.stringify({
                    ok: true,
                    id: proposal.id,
                    status: proposal.status,
                    taskKind: proposal.taskKind ?? 'proposal',
                    pendingApproval: true,
                    changed: ['proposal_created'],
                    validation: { valid: true },
                    nextStep: 'Awaiting WorkSession Sage review via task_adopt_proposal.',
                  }),
                  isError: false,
                };
              }
              return { content: JSON.stringify(proposal, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        });
      }

      if (ctx.mode === 'work_session') {
        tools.push(
          {
            pluginId: 'session-tasks',
            tier: 'tracking',
            name: 'task_replan',
            description:
              'Dynamically replan the remaining unfinished tasks in this WorkSession based on completed/failed task results while preserving all completed (done), running (in_progress), and pending-approval tasks.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                expectedGraphVersion: {
                  type: 'string',
                  description:
                    'Optional optimistic-concurrency graphVersion from task_list; rejects with GRAPH_STALE if graph changed.',
                },
                authorizeForRunId: {
                  type: 'string',
                  description: CONTINUOUS_AUTHORIZE_RUN_ID_DESC,
                },
                approveKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: CONTINUOUS_APPROVE_KEYS_DESC,
                },
                keepFailed: {
                  type: 'boolean',
                  description: 'Preserve failed tasks instead of replacing them (default false)',
                },
                compact: {
                  type: 'boolean',
                  description: 'Return compact changed keys, summary, and next step without formatted tree.',
                },
                tasks: {
                  type: 'array',
                  description:
                    'Replacement list of remaining executable tasks: { key?, title, objective?, acceptance?, dependsOn?, roleId? ("explorer"|"oracle"|"reviewer"|"designer"|"fixer"|"helper"), reuseWorkerFromTaskKey?, priority?, stepId?, taskKind?, note? }. Dependencies may reference preserved completed task keys.',
                },
              },
              required: ['tasks'],
            },
            execute(args) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_replan requires a WorkSession scope.', isError: true };
                }
                if (!Array.isArray(args['tasks'])) {
                  return { content: 'Argument "tasks" must be an array of tasks.', isError: true };
                }
                const expectedGraphVersion = parseExpectedGraphVersion(args);
                const auth = parseAuthorizationArgs(args, ctx, scope);
                const nextTasks: ExecutableSessionTaskInput[] = args['tasks'].map((entry) => {
                  if (!entry || typeof entry !== 'object') {
                    throw new Error('Each replanned task must be an object.');
                  }
                  const rec = entry as Record<string, unknown>;
                  const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
                  if (!title) throw new Error('Each replanned task requires a non-empty "title".');
                  const roleId = normalizeSpecialistRoleId(rec['roleId']);
                  const taskKind = normalizeSessionTaskKind(rec['taskKind']);
                  const acceptanceSpec = parseAcceptanceSpecArg(rec['acceptanceSpec']);
                  return {
                    ...(typeof rec['key'] === 'string' && rec['key'].trim()
                      ? { key: rec['key'].trim() }
                      : {}),
                    ...(typeof rec['stepId'] === 'string' && rec['stepId'].trim()
                      ? { stepId: rec['stepId'].trim() }
                      : {}),
                    origin: 'dynamic',
                    ...(taskKind && taskKind !== 'proposal' ? { taskKind } : {}),
                    ...(typeof rec['priority'] === 'number' && Number.isFinite(rec['priority'])
                      ? { priority: Math.floor(rec['priority']) }
                      : {}),
                    title,
                    ...(typeof rec['objective'] === 'string' && rec['objective'].trim()
                      ? { objective: rec['objective'].trim() }
                      : {}),
                    ...(typeof rec['acceptance'] === 'string' && rec['acceptance'].trim()
                      ? { acceptance: rec['acceptance'].trim() }
                      : {}),
                    ...(acceptanceSpec ? { acceptanceSpec } : {}),
                    ...(Array.isArray(rec['dependsOn'])
                      ? {
                          dependsOn: rec['dependsOn'].filter(
                            (d): d is string => typeof d === 'string' && d.trim().length > 0,
                          ),
                        }
                      : {}),
                    ...(roleId ? { roleId } : {}),
                    ...(typeof rec['reuseWorkerFromTaskKey'] === 'string' &&
                    rec['reuseWorkerFromTaskKey'].trim()
                      ? { reuseWorkerFromTaskKey: rec['reuseWorkerFromTaskKey'].trim() }
                      : {}),
                    ...(typeof rec['note'] === 'string' && rec['note'].trim()
                      ? { note: rec['note'].trim() }
                      : {}),
                  };
                });
                const res = sessionTasks.replanRemainingTasks(scope.scopeId, nextTasks, {
                  ...(typeof args['keepFailed'] === 'boolean'
                    ? { keepFailed: args['keepFailed'] }
                    : {}),
                  ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                  ...(auth ?? {}),
                });
                notify(scope.scopeType, scope.scopeId);
                if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                  return {
                    content: JSON.stringify({
                      ok: true,
                      keptKeys: res.keptKeys,
                      removedKeys: res.removedKeys,
                      createdKeys: res.createdTasks.map((t) => t.key ?? t.id),
                      affectedKeys: res.affectedKeys,
                      summary: res.tree.summary,
                      listVersion: computeTaskListVersion(res.tree.flat),
                      graphVersion: res.graphVersion,
                      changed: ['replanned'],
                      validation: { valid: true },
                      nextStep: 'Dispatch ready tasks with task_dispatch({ mode: "next_wave" }).',
                    }),
                    isError: false,
                  };
                }
                return {
                  content: JSON.stringify(
                    {
                      keptKeys: res.keptKeys,
                      removedKeys: res.removedKeys,
                      createdKeys: res.createdTasks.map((t) => t.key ?? t.id),
                      affectedKeys: res.affectedKeys,
                      graphVersion: res.graphVersion,
                      summary: res.tree.summary,
                      formatted: formatSessionTaskTreeLines(res.tree.roots, { showIds: true }),
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              } catch (err) {
                return { content: formatGraphToolError(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'tracking',
            name: 'task_insert',
            description:
              'Dynamically insert a new task into the WorkSession DAG, automatically rewiring dependencies between afterTaskKeys and beforeTaskKeys (or superseding failed tasks via replacesFailedTaskKeys) without disturbing completed tasks.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                expectedGraphVersion: {
                  type: 'string',
                  description:
                    'Optional optimistic-concurrency graphVersion from task_list; rejects with GRAPH_STALE if graph changed.',
                },
                key: { type: 'string', description: 'Optional explicit DAG key (auto-allocated if omitted)' },
                title: { type: 'string' },
                objective: { type: 'string' },
                acceptance: { type: 'string' },
                acceptanceSpec: {
                  type: 'object',
                  description:
                    'Optional structured TaskAcceptanceSpec (checks, designReviewKey, remediationForFindingIds, verifiesFindingIds, enforced)',
                },
                afterTaskKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Upstream task keys this new task depends on',
                },
                beforeTaskKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Downstream task keys that should now wait on this new task',
                },
                replacesFailedTaskKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    'Optional failed task keys to supersede (marked skipped; their upstream deps and downstream dependents rewire cleanly to this new task)',
                },
                stepId: { type: 'string' },
                taskKind: {
                  type: 'string',
                  enum: ['task', 'subtask', 'remediation', 'verification', 'delivery'],
                },
                priority: { type: 'number' },
                roleId: {
                  type: 'string',
                  enum: ['explorer', 'oracle', 'reviewer', 'designer', 'fixer', 'helper'],
                },
                reuseWorkerFromTaskKey: {
                  type: 'string',
                  description:
                    'Optional prior task key whose worker session/context should be reused in the same worktree. Defaults to the most recent compatible completed task of the same roleId; pass "" to opt out.',
                },
                note: { type: 'string' },
                authorizeForRunId: {
                  type: 'string',
                  description: CONTINUOUS_AUTHORIZE_RUN_ID_DESC,
                },
                approveKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: CONTINUOUS_APPROVE_KEYS_DESC,
                },
                compact: { type: 'boolean', description: 'Return compact changed fields and validation result.' },
              },
              required: ['title'],
            },
            execute(args) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_insert requires a WorkSession scope.', isError: true };
                }
                const expectedGraphVersion = parseExpectedGraphVersion(args);
                const auth = parseAuthorizationArgs(args, ctx, scope);
                const roleId: SpecialistRoleId | undefined = normalizeSpecialistRoleId(
                  args['roleId'],
                );
                const taskKind = normalizeSessionTaskKind(args['taskKind']);
                const acceptanceSpec = parseAcceptanceSpecArg(args['acceptanceSpec']);
                const res = sessionTasks.insertDynamicTask(scope.scopeId, {
                  ...(typeof args['key'] === 'string' ? { key: args['key'] } : {}),
                  title: String(args['title'] ?? ''),
                  ...(typeof args['objective'] === 'string'
                    ? { objective: args['objective'] }
                    : {}),
                  ...(typeof args['acceptance'] === 'string'
                    ? { acceptance: args['acceptance'] }
                    : {}),
                  ...(acceptanceSpec ? { acceptanceSpec } : {}),
                  ...(Array.isArray(args['afterTaskKeys'])
                    ? {
                        afterTaskKeys: args['afterTaskKeys'].filter(
                          (k): k is string => typeof k === 'string',
                        ),
                      }
                    : {}),
                  ...(Array.isArray(args['beforeTaskKeys'])
                    ? {
                        beforeTaskKeys: args['beforeTaskKeys'].filter(
                          (k): k is string => typeof k === 'string',
                        ),
                      }
                    : {}),
                  ...(Array.isArray(args['replacesFailedTaskKeys'])
                    ? {
                        replacesFailedTaskKeys: args['replacesFailedTaskKeys'].filter(
                          (k): k is string => typeof k === 'string',
                        ),
                      }
                    : {}),
                  ...(typeof args['stepId'] === 'string' ? { stepId: args['stepId'] } : {}),
                  ...(taskKind && taskKind !== 'proposal' ? { taskKind } : {}),
                  ...(typeof args['priority'] === 'number' && Number.isFinite(args['priority'])
                    ? { priority: Math.floor(args['priority']) }
                    : {}),
                  ...(roleId ? { roleId } : {}),
                  ...(args['reuseWorkerFromTaskKey'] === null
                    ? { reuseWorkerFromTaskKey: null }
                    : typeof args['reuseWorkerFromTaskKey'] === 'string'
                      ? { reuseWorkerFromTaskKey: args['reuseWorkerFromTaskKey'].trim() }
                      : {}),
                  ...(typeof args['note'] === 'string' ? { note: args['note'] } : {}),
                  ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                  ...(auth ?? {}),
                });
                notify(scope.scopeType, scope.scopeId);
                if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                  return {
                    content: JSON.stringify({
                      ok: true,
                      id: res.task.id,
                      ...(res.task.key ? { key: res.task.key } : {}),
                      status: res.task.status,
                      ...(res.task.roleId ? { roleId: res.task.roleId } : {}),
                      attempts: res.task.attempts,
                      remainingRetries: sessionTasks.getTaskRetryBudget(scope.scopeId, res.task)
                        .remainingRetries,
                      rewiredKeys: res.rewiredTasks.map((t) => t.key ?? t.id),
                      affectedKeys: res.affectedKeys,
                      graphVersion: res.graphVersion,
                      changed: ['inserted'],
                      validation: { valid: true },
                      nextStep: 'Dispatch ready tasks with task_dispatch({ mode: "next_wave" }).',
                    }),
                    isError: false,
                  };
                }
                return { content: JSON.stringify(res, null, 2), isError: false };
              } catch (err) {
                return { content: formatGraphToolError(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'tracking',
            name: 'task_split',
            description:
              'Dynamically split one unfinished keyed task into 2+ sub-tasks (chained or parallel), automatically rewiring downstream dependencies while preserving all completed tasks.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                expectedGraphVersion: {
                  type: 'string',
                  description:
                    'Optional optimistic-concurrency graphVersion from task_list; rejects with GRAPH_STALE if graph changed.',
                },
                taskRef: { type: 'string', description: 'Target unfinished task key or id to split' },
                chain: {
                  type: 'boolean',
                  description: 'Chain sub-tasks sequentially by default (false for parallel)',
                },
                authorizeForRunId: {
                  type: 'string',
                  description: CONTINUOUS_AUTHORIZE_RUN_ID_DESC,
                },
                approveKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: CONTINUOUS_APPROVE_KEYS_DESC,
                },
                compact: { type: 'boolean', description: 'Return compact changed keys and validation result.' },
                subTasks: {
                  type: 'array',
                  description:
                    'Array of 2+ { key?, title, objective?, acceptance?, dependsOn?, roleId? ("explorer"|"oracle"|"reviewer"|"designer"|"fixer"|"helper"), reuseWorkerFromTaskKey?, priority?, note? }',
                },
              },
              required: ['taskRef', 'subTasks'],
            },
            execute(args) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_split requires a WorkSession scope.', isError: true };
                }
                const expectedGraphVersion = parseExpectedGraphVersion(args);
                const auth = parseAuthorizationArgs(args, ctx, scope);
                const taskRef = String(args['taskRef'] ?? '').trim();
                if (!taskRef) return { content: 'Missing taskRef.', isError: true };
                if (!Array.isArray(args['subTasks'])) {
                  return { content: 'subTasks must be an array of at least 2 tasks.', isError: true };
                }
                const subTasks: SplitDynamicSubTaskInput[] = args['subTasks'].map((entry) => {
                  const rec = (entry ?? {}) as Record<string, unknown>;
                  const roleId = normalizeSpecialistRoleId(rec['roleId']);
                  const acceptanceSpec = parseAcceptanceSpecArg(rec['acceptanceSpec']);
                  return {
                    ...(typeof rec['key'] === 'string' ? { key: rec['key'] } : {}),
                    title: String(rec['title'] ?? ''),
                    ...(typeof rec['objective'] === 'string' ? { objective: rec['objective'] } : {}),
                    ...(typeof rec['acceptance'] === 'string'
                      ? { acceptance: rec['acceptance'] }
                      : {}),
                    ...(acceptanceSpec ? { acceptanceSpec } : {}),
                    ...(Array.isArray(rec['dependsOn'])
                      ? {
                          dependsOn: rec['dependsOn'].filter(
                            (d): d is string => typeof d === 'string',
                          ),
                        }
                      : {}),
                    ...(roleId ? { roleId } : {}),
                    ...(typeof rec['reuseWorkerFromTaskKey'] === 'string' &&
                    rec['reuseWorkerFromTaskKey'].trim()
                      ? { reuseWorkerFromTaskKey: rec['reuseWorkerFromTaskKey'].trim() }
                      : {}),
                    ...(typeof rec['priority'] === 'number' && Number.isFinite(rec['priority'])
                      ? { priority: Math.floor(rec['priority']) }
                      : {}),
                    ...(typeof rec['note'] === 'string' ? { note: rec['note'] } : {}),
                  };
                });
                const res = sessionTasks.splitDynamicTask(scope.scopeId, taskRef, subTasks, {
                  ...(typeof args['chain'] === 'boolean' ? { chain: args['chain'] } : {}),
                  ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                  ...(auth ?? {}),
                });
                notify(scope.scopeType, scope.scopeId);
                if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                  return {
                    content: JSON.stringify({
                      ok: true,
                      originalKey: res.originalTask.key ?? res.originalTask.id,
                      originalStatus: res.originalTask.status,
                      subTaskKeys: res.subTasks.map((t) => t.key ?? t.id),
                      rewiredKeys: res.rewiredTasks.map((t) => t.key ?? t.id),
                      affectedKeys: res.affectedKeys,
                      graphVersion: res.graphVersion,
                      changed: ['split'],
                      validation: { valid: true },
                      nextStep: 'Dispatch split subtasks with task_dispatch({ mode: "next_wave" }).',
                    }),
                    isError: false,
                  };
                }
                return { content: JSON.stringify(res, null, 2), isError: false };
              } catch (err) {
                return { content: formatGraphToolError(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'tracking',
            name: 'task_skip',
            description:
              'Dynamically skip an unneeded task (unblocking downstream dependents by default, or cascading skip when cascade=true).',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                expectedGraphVersion: {
                  type: 'string',
                  description:
                    'Optional optimistic-concurrency graphVersion from task_list; rejects with GRAPH_STALE if graph changed.',
                },
                taskRef: { type: 'string' },
                reason: { type: 'string' },
                cascade: { type: 'boolean' },
                authorizeForRunId: {
                  type: 'string',
                  description: CONTINUOUS_AUTHORIZE_RUN_ID_DESC,
                },
                approveKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: CONTINUOUS_APPROVE_KEYS_DESC,
                },
                compact: { type: 'boolean', description: 'Return compact confirmation payload.' },
              },
              required: ['taskRef'],
            },
            execute(args) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_skip requires a WorkSession scope.', isError: true };
                }
                const expectedGraphVersion = parseExpectedGraphVersion(args);
                const auth = parseAuthorizationArgs(args, ctx, scope);
                const taskRef = String(args['taskRef'] ?? '').trim();
                if (!taskRef) return { content: 'Missing taskRef.', isError: true };
                const res = sessionTasks.skipTask(
                  scope.scopeId,
                  taskRef,
                  typeof args['reason'] === 'string' ? args['reason'] : undefined,
                  {
                    ...(typeof args['cascade'] === 'boolean' ? { cascade: args['cascade'] } : {}),
                    ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                    ...(auth ?? {}),
                  },
                );
                notify(scope.scopeType, scope.scopeId);
                if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                  return {
                    content: JSON.stringify({
                      ok: true,
                      key: res.task.key ?? res.task.id,
                      status: res.task.status,
                      cascadedKeys: res.cascadedKeys,
                      affectedKeys: res.affectedKeys,
                      graphVersion: res.graphVersion,
                      changed: ['status'],
                      validation: { valid: true },
                      ...(res.waivedVerification ? { waivedVerification: true } : {}),
                    }),
                    isError: false,
                  };
                }
                return { content: JSON.stringify(res, null, 2), isError: false };
              } catch (err) {
                return { content: formatGraphToolError(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'orchestrator_plan',
            name: 'task_adopt_proposal',
            description:
              'Review a task worker’s proposed task (task_propose): adopt it into the active DAG (with optional key/dependencies/role) or reject it.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                expectedGraphVersion: {
                  type: 'string',
                  description:
                    'Optional optimistic-concurrency graphVersion from task_list; rejects with GRAPH_STALE if graph changed.',
                },
                proposalRef: { type: 'string', description: 'Proposal task id' },
                action: { type: 'string', enum: ['adopt', 'reject'] },
                key: { type: 'string' },
                afterTaskKeys: { type: 'array', items: { type: 'string' } },
                beforeTaskKeys: { type: 'array', items: { type: 'string' } },
                roleId: {
                  type: 'string',
                  enum: ['explorer', 'oracle', 'reviewer', 'designer', 'fixer', 'helper'],
                },
                priority: { type: 'number' },
                note: { type: 'string' },
                acceptanceSpec: {
                  type: 'object',
                  description: 'Optional structured TaskAcceptanceSpec for adopted task',
                },
                authorizeForRunId: {
                  type: 'string',
                  description: CONTINUOUS_AUTHORIZE_RUN_ID_DESC,
                },
                approveKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: CONTINUOUS_APPROVE_KEYS_DESC,
                },
                compact: { type: 'boolean', description: 'Return compact confirmation and pending approvals count.' },
              },
              required: ['proposalRef', 'action'],
            },
            execute(args) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return {
                    content: 'task_adopt_proposal requires a WorkSession scope.',
                    isError: true,
                  };
                }
                const expectedGraphVersion = parseExpectedGraphVersion(args);
                const auth = parseAuthorizationArgs(args, ctx, scope);
                const proposalRef = String(args['proposalRef'] ?? '').trim();
                const action = args['action'] === 'reject' ? 'reject' : 'adopt';
                if (!proposalRef) return { content: 'Missing proposalRef.', isError: true };
                const roleId = normalizeSpecialistRoleId(args['roleId']);
                const acceptanceSpec = parseAcceptanceSpecArg(args['acceptanceSpec']);
                const res = sessionTasks.adoptTaskProposal(scope.scopeId, proposalRef, {
                  action,
                  ...(typeof args['key'] === 'string' ? { key: args['key'] } : {}),
                  ...(Array.isArray(args['afterTaskKeys'])
                    ? {
                        afterTaskKeys: args['afterTaskKeys'].filter(
                          (k): k is string => typeof k === 'string',
                        ),
                      }
                    : {}),
                  ...(Array.isArray(args['beforeTaskKeys'])
                    ? {
                        beforeTaskKeys: args['beforeTaskKeys'].filter(
                          (k): k is string => typeof k === 'string',
                        ),
                      }
                    : {}),
                  ...(roleId ? { roleId } : {}),
                  ...(typeof args['priority'] === 'number' && Number.isFinite(args['priority'])
                    ? { priority: Math.floor(args['priority']) }
                    : {}),
                  ...(typeof args['note'] === 'string' ? { note: args['note'] } : {}),
                  ...(acceptanceSpec ? { acceptanceSpec } : {}),
                  ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                  ...(auth ?? {}),
                });
                notify(scope.scopeType, scope.scopeId);
                if (args['compact'] === true && sessionTasks.isCompactToolsEnabled()) {
                  const pendingProposalsCount = sessionTasks
                    .listTasks(scope.scopeId)
                    .filter((t) => isPendingWorkerProposal(t)).length;
                  return {
                    content: JSON.stringify({
                      ok: true,
                      action,
                      id: res.task.id,
                      ...(res.task.key ? { key: res.task.key } : {}),
                      status: res.task.status,
                      rewiredKeys: res.rewiredTasks.map((t) => t.key ?? t.id),
                      affectedKeys: res.affectedKeys,
                      graphVersion: res.graphVersion,
                      pendingProposalsCount,
                      changed: [`proposal_${action}`],
                      validation: { valid: true },
                      nextStep:
                        pendingProposalsCount > 0
                          ? `${pendingProposalsCount} proposal(s) still await review.`
                          : action === 'adopt'
                            ? 'Dispatch adopted task via task_dispatch.'
                            : 'Proposal rejected.',
                    }),
                    isError: false,
                  };
                }
                return { content: JSON.stringify(res, null, 2), isError: false };
              } catch (err) {
                return { content: formatGraphToolError(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'side_effect',
            name: 'task_message',
            description:
              'Send a focused follow-up instruction or correction directly to a specific task worker session without resetting or re-running the whole DAG.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                taskRef: { type: 'string', description: 'Task key or id' },
                message: { type: 'string', description: 'Guidance or correction for the worker' },
              },
              required: ['taskRef', 'message'],
            },
            async execute(args, execCtx) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_message requires a WorkSession scope.', isError: true };
                }
                const taskRef = String(args['taskRef'] ?? '').trim();
                const message = String(args['message'] ?? '').trim();
                if (!taskRef || !message) {
                  return { content: 'taskRef and message are required.', isError: true };
                }
                const res = await sessionTasks.chatWithTaskWorker(scope.scopeId, taskRef, message, {
                  permissionMode: ctx.permissionMode,
                  signal: execCtx.signal,
                  ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
                });
                notify(scope.scopeType, scope.scopeId);
                return {
                  content: JSON.stringify(
                    {
                      taskKey: res.task.key ?? res.task.id,
                      status: res.task.status,
                      reply: res.reply.content,
                      warnings: res.warnings,
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              } catch (err) {
                return { content: err instanceof Error ? err.message : String(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'side_effect',
            name: 'task_run',
            description:
              'Execute Layer 3 role task worker(s). Defaults to mode="next_wave" and maxWaitMs=120000 (soft-detach via async dispatch + wait so long runs never hit the 180s MCP tool-call timeout; on timeout returns a running snapshot + runId so you can continue with task_wait without cancelling background workers).',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                mode: {
                  type: 'string',
                  enum: ['next_wave', 'single', 'batch', 'all'],
                  description:
                    'Default "next_wave": runs one ready wave and returns full results for dynamic task adaptation; "single" runs taskRef; "batch" runs taskKeys; "all" runs full DAG without pausing between waves',
                },
                taskRef: { type: 'string', description: 'Optional single task key/id to run' },
                taskKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Optional list of task keys/ids to run in parallel (mode="batch")',
                },
                concurrency: { type: 'number', description: 'Parallel worker concurrency (default 2)' },
                maxWaitMs: {
                  type: 'number',
                  description:
                    'Optional positive timeout in ms (default 120000). Dispatches in background and waits up to maxWaitMs before returning a safe detach snapshot + runId without cancelling workers.',
                },
                stickyWorker: {
                  type: 'boolean',
                  description:
                    'Optional flag to prefer reusing a warm worker session on the same worktree/role when eligible.',
                },
              },
            },
            async execute(args, execCtx) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_run requires a WorkSession scope.', isError: true };
                }
                const currentWs = workSessions.getWorkSession(scope.scopeId);
                if (currentWs.status === 'paused') {
                  const pauseReason =
                    sessionTasks.getLatestPauseReason(scope.scopeId) ||
                    `会话 ${currentWs.code} 已暂停，等待用户处理问题并执行 $resume 后继续。`;
                  return {
                    content: JSON.stringify(
                      {
                        ok: false,
                        sessionPaused: true,
                        pauseReason,
                        error: `WorkSession ${currentWs.code} is paused and cannot execute further tasks until the user resumes ($resume).`,
                        guidance:
                          'Stop dispatching tasks immediately. Report the pause reason clearly to the user and let them resolve the issue before resuming.',
                      },
                      null,
                      2,
                    ),
                    isError: true,
                  };
                }
                const taskRef =
                  typeof args['taskRef'] === 'string' && args['taskRef'].trim()
                    ? args['taskRef'].trim()
                    : undefined;
                const taskKeys = Array.isArray(args['taskKeys'])
                  ? args['taskKeys'].filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
                  : undefined;
                const rawMode =
                  typeof args['mode'] === 'string' ? args['mode'].trim().toLowerCase() : undefined;
                if (rawMode === 'continuous') {
                  return {
                    content: formatGraphToolError(
                      new ContinuousDispatchError(
                        'INVALID_CONTINUOUS_ARGS',
                        'INVALID_CONTINUOUS_ARGS: mode="continuous" is only supported on task_dispatch (pair with task_wait).',
                      ),
                    ),
                    isError: true,
                  };
                }
                const concurrency =
                  typeof args['concurrency'] === 'number' ? args['concurrency'] : 2;
                const effectiveMaxWaitMs =
                  typeof args['maxWaitMs'] === 'number' &&
                  Number.isFinite(args['maxWaitMs']) &&
                  args['maxWaitMs'] > 0
                    ? args['maxWaitMs']
                    : DEFAULT_TASK_RUN_MAX_WAIT_MS;
                const stickyWorker =
                  typeof args['stickyWorker'] === 'boolean' ? args['stickyWorker'] : undefined;
                const callbacks = buildTaskRunCallbacks(scope, ctx, notify);

                const buildIdleDiagnostics = (
                  dispatchMode: 'next_wave' | 'single' | 'batch' | 'all',
                  dispatched: Awaited<ReturnType<typeof sessionTasks.dispatchWave>>,
                ): Record<string, unknown> => {
                  const latestAll = sessionTasks.listTasks(scope.scopeId);
                  const latestKeyed = latestAll.filter(
                    (t) => Boolean(t.key) && t.taskKind !== 'proposal',
                  );
                  const failedKeys = latestKeyed
                    .filter((t) => t.status === 'failed')
                    .map((t) => t.key!);
                  const blockedKeys = latestKeyed
                    .filter(
                      (t) => t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed),
                    )
                    .map((t) => t.key!);
                  const remainingTasks = latestKeyed
                    .filter(
                      (t) =>
                        t.status !== 'done' &&
                        t.status !== 'skipped' &&
                        t.status !== 'cancelled',
                    )
                    .map((t) => ({
                      id: t.id,
                      key: t.key!,
                      title: t.title,
                      status: t.status,
                      ...(t.roleId ? { roleId: t.roleId } : {}),
                      dependsOn: t.dependsOn,
                      blockedByFailure:
                        t.status === 'pending' && isSessionTaskBlockedByFailure(t, latestKeyed),
                    }));
                  const pendingProposals = latestAll
                    .filter((t) => isPendingWorkerProposal(t))
                    .map((p) => ({
                      id: p.id,
                      title: p.title,
                      objective: p.objective,
                      ...(p.stepId ? { stepId: p.stepId } : {}),
                      ...(p.proposedByTaskId ? { proposedByTaskId: p.proposedByTaskId } : {}),
                      ...(p.note ? { note: p.note } : {}),
                    }));
                  const allDone =
                    latestKeyed.length > 0 &&
                    remainingTasks.length === 0 &&
                    pendingProposals.length === 0;
                  const guidanceParts: string[] = [];
                  if (failedKeys.length > 0) {
                    guidanceParts.push(
                      `Failed task(s): ${failedKeys.join(', ')}.${blockedKeys.length > 0 ? ` Blocked downstream: ${blockedKeys.join(', ')}.` : ''} Diagnose the failure and use task_retry (within the ${MAX_TASK_RETRIES}-retry limit), task_insert(taskKind="remediation"), task_replan, or task_skip before dispatching the next wave.`,
                    );
                  } else if (blockedKeys.length > 0) {
                    guidanceParts.push(
                      `No runnable tasks right now; blocked task(s): ${blockedKeys.join(', ')}. Inspect dependencies with task_list and adjust via task_replan / task_upsert / task_skip.`,
                    );
                  }
                  if (pendingProposals.length > 0) {
                    guidanceParts.push(
                      `${pendingProposals.length} worker proposal(s) await review: call task_adopt_proposal (adopt/reject) before continuing.`,
                    );
                  }
                  if (allDone) {
                    guidanceParts.push(
                      'All scheduled tasks are complete. Verify acceptance criteria and proceed to wrap-up.',
                    );
                  } else if (guidanceParts.length === 0 && dispatched.alreadyRunningKeys.length > 0) {
                    guidanceParts.push(
                      `Task(s) already running in background (${dispatched.alreadyRunningKeys.join(', ')}); call task_wait({ runId: "${dispatched.runId}" }) to collect results.`,
                    );
                  } else if (guidanceParts.length === 0 && remainingTasks.length > 0) {
                    guidanceParts.push(
                      'No runnable tasks are currently ready; inspect task statuses with task_list.',
                    );
                  }
                  return {
                    ...dispatched,
                    mode: dispatchMode,
                    timedOut: false,
                    executed: [],
                    failedKeys,
                    blockedKeys,
                    pendingProposals,
                    remainingTasks,
                    remainingCount: remainingTasks.length,
                    allDone,
                    adaptationGuidance: guidanceParts.join(' '),
                    ...(dispatchMode === 'all'
                      ? { sessionStatus: workSessions.getWorkSession(scope.scopeId).status }
                      : {}),
                  };
                };

                const existingKeyed = sessionTasks
                  .listTasks(scope.scopeId)
                  .filter((t) => Boolean(t.key) && t.taskKind !== 'proposal');

                // Direct single-shot execution only when mode="all" on a WorkSession with zero keyed DAG tasks.
                if (rawMode === 'all' && existingKeyed.length === 0) {
                  const timeoutAc = new AbortController();
                  const onCallerAbort = (): void => {
                    timeoutAc.abort(execCtx.signal?.reason ?? new Error('Caller aborted'));
                  };
                  if (execCtx.signal?.aborted) {
                    onCallerAbort();
                  } else {
                    execCtx.signal?.addEventListener('abort', onCallerAbort, { once: true });
                  }
                  let timedOut = false;
                  const timer = setTimeout(() => {
                    timedOut = true;
                    timeoutAc.abort(new Error(`task_run(mode="all") direct run timed out after ${effectiveMaxWaitMs}ms`));
                  }, effectiveMaxWaitMs);
                  timer.unref?.();
                  try {
                    const res = await sessionTasks.runSessionTasks(scope.scopeId, {
                      concurrency,
                      maxTaskRetries: MAX_TASK_RETRIES,
                      permissionMode: ctx.permissionMode,
                      enterWaiting: true,
                      signal: timeoutAc.signal,
                      ...callbacks,
                    });
                    notify(scope.scopeType, scope.scopeId);
                    return {
                      content: JSON.stringify(
                        {
                          sessionStatus: res.session.status,
                          failedKeys: res.failedKeys,
                          ...(res.pausedByRetryExhaustion
                            ? { sessionPaused: true, pauseReason: res.pauseReason }
                            : {}),
                          taskCount: res.tasks.length,
                          ...(res.directReply ? { directReply: res.directReply } : {}),
                          ...(res.directSummary ? { directSummary: res.directSummary } : {}),
                          ...(res.directArtifacts ? { directArtifacts: res.directArtifacts } : {}),
                        },
                        null,
                        2,
                      ),
                      isError: res.failedKeys.length > 0,
                    };
                  } catch (err) {
                    if (timedOut) {
                      return {
                        content: JSON.stringify(
                          {
                            mode: 'all',
                            status: 'cancelled_on_timeout',
                            timedOut: true,
                            maxWaitMs: effectiveMaxWaitMs,
                            hint: 'Direct session run exceeded maxWaitMs and was aborted cleanly to avoid the 180s MCP timeout. Decompose work into keyed tasks with task_set_tree + task_dispatch + task_wait for long-running execution.',
                          },
                          null,
                          2,
                        ),
                        isError: false,
                      };
                    }
                    throw err;
                  } finally {
                    clearTimeout(timer);
                    execCtx.signal?.removeEventListener('abort', onCallerAbort);
                  }
                }

                let dispatchMode: 'next_wave' | 'single' | 'batch' | 'all';
                if (rawMode === 'all') {
                  dispatchMode = 'all';
                } else if (taskRef || rawMode === 'single') {
                  if (!taskRef) {
                    return { content: 'mode="single" requires taskRef.', isError: true };
                  }
                  dispatchMode = 'single';
                } else if (rawMode === 'batch' || (taskKeys && taskKeys.length > 0)) {
                  dispatchMode = 'batch';
                } else {
                  dispatchMode = 'next_wave';
                  if (existingKeyed.length === 0) {
                    return {
                      content:
                        'No executable keyed tasks exist in this WorkSession yet. First decompose the goal into role-assigned tasks with task_set_tree / task_upsert / task_insert, then call task_dispatch({ mode: "next_wave" }).',
                      isError: true,
                    };
                  }
                }

                const deadlineMs = Date.now() + effectiveMaxWaitMs;
                const accumulatedExecuted: NonNullable<
                  NonNullable<
                    Awaited<ReturnType<typeof sessionTasks.waitForDispatch>>['waveResult']
                  >['executed']
                >[number][] = [];
                const accumulatedDispatchedKeys: string[] = [];

                let lastDispatched = await sessionTasks.dispatchWave(scope.scopeId, {
                  mode: dispatchMode,
                  ...(taskRef ? { taskRef } : {}),
                  ...(taskKeys ? { taskKeys } : {}),
                  concurrency: dispatchMode === 'single' ? 1 : concurrency,
                  permissionMode: ctx.permissionMode,
                  ...(stickyWorker !== undefined ? { stickyWorker } : {}),
                  callbacks,
                });
                if (lastDispatched.status !== 'running') {
                  notify(scope.scopeType, scope.scopeId);
                  return {
                    content: JSON.stringify(buildIdleDiagnostics(dispatchMode, lastDispatched), null, 2),
                    isError: false,
                  };
                }

                accumulatedDispatchedKeys.push(...lastDispatched.dispatchedKeys);
                let waited = await sessionTasks.waitForDispatch(scope.scopeId, {
                  runId: lastDispatched.runId,
                  maxWaitMs: effectiveMaxWaitMs,
                  waitFor: 'all',
                  ...(execCtx?.signal ? { signal: execCtx.signal } : {}),
                });
                if (waited.waveResult?.executed) {
                  accumulatedExecuted.push(...waited.waveResult.executed);
                }

                // For mode="all", keep draining subsequent ready waves while within the maxWaitMs budget.
                while (
                  dispatchMode === 'all' &&
                  !waited.timedOut &&
                  !waited.cancelledWait &&
                  waited.failedKeys.length === 0 &&
                  waited.nextRunnableKeys.length > 0
                ) {
                  const remainingWaitMs = deadlineMs - Date.now();
                  if (remainingWaitMs < 50) break;
                  const nextDispatched = await sessionTasks.dispatchWave(scope.scopeId, {
                    mode: 'all',
                    concurrency,
                    permissionMode: ctx.permissionMode,
                    ...(stickyWorker !== undefined ? { stickyWorker } : {}),
                    callbacks,
                  });
                  if (nextDispatched.status !== 'running') {
                    break;
                  }
                  lastDispatched = nextDispatched;
                  accumulatedDispatchedKeys.push(...nextDispatched.dispatchedKeys);
                  waited = await sessionTasks.waitForDispatch(scope.scopeId, {
                    runId: nextDispatched.runId,
                    maxWaitMs: remainingWaitMs,
                    waitFor: 'all',
                    ...(execCtx?.signal ? { signal: execCtx.signal } : {}),
                  });
                  if (waited.waveResult?.executed) {
                    accumulatedExecuted.push(...waited.waveResult.executed);
                  }
                }

                if (
                  dispatchMode === 'all' &&
                  !waited.timedOut &&
                  !waited.cancelledWait &&
                  waited.failedKeys.length === 0 &&
                  waited.waveResult?.allDone
                ) {
                  const wsAfter = workSessions.getWorkSession(scope.scopeId);
                  if (wsAfter.status === 'active') {
                    workSessions.transitionWorkSession(scope.scopeId, 'waiting', {
                      reason: 'All scheduled tasks completed',
                      actor: 'system',
                    });
                  }
                }

                notify(scope.scopeType, scope.scopeId);
                const latestSessionStatus =
                  dispatchMode === 'all'
                    ? workSessions.getWorkSession(scope.scopeId).status
                    : undefined;
                const payload = waited.waveResult
                  ? {
                      ...waited.waveResult,
                      mode: dispatchMode,
                      ...waited,
                      ...(accumulatedExecuted.length > 0 ? { executed: accumulatedExecuted } : {}),
                      dispatchedKeys:
                        accumulatedDispatchedKeys.length > 0
                          ? accumulatedDispatchedKeys
                          : lastDispatched.dispatchedKeys,
                      alreadyRunningKeys: lastDispatched.alreadyRunningKeys,
                      ...(latestSessionStatus
                        ? {
                            sessionStatus: latestSessionStatus,
                            taskCount: sessionTasks.listTasks(scope.scopeId).length,
                          }
                        : {}),
                    }
                  : {
                      ...waited,
                      mode: dispatchMode,
                      dispatchedKeys:
                        accumulatedDispatchedKeys.length > 0
                          ? accumulatedDispatchedKeys
                          : lastDispatched.dispatchedKeys,
                      alreadyRunningKeys: lastDispatched.alreadyRunningKeys,
                      ...(latestSessionStatus ? { sessionStatus: latestSessionStatus } : {}),
                    };
                return {
                  content: JSON.stringify(payload, null, 2),
                  isError:
                    !waited.timedOut && !waited.cancelledWait && waited.failedKeys.length > 0,
                };
              } catch (err) {
                return { content: formatGraphToolError(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'side_effect',
            name: 'task_dispatch',
            description:
              'Asynchronously dispatch Layer 3 role task worker(s) in background and return immediately with runId and dispatchedKeys. Pair with task_wait to collect results without risking MCP call timeouts. Supports explicit mode="continuous" (with taskKeys, optional runId expansion, and expectedGraphVersion) for event-driven DAG scheduling.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                mode: {
                  type: 'string',
                  enum: ['next_wave', 'single', 'batch', 'all', 'continuous'],
                  description:
                    'Default "next_wave": dispatches up to concurrency ready tasks; "single" dispatches taskRef; "batch" dispatches taskKeys; "all" dispatches all currently runnable tasks; "continuous" starts or expands an event-driven continuous run covering explicitly authorized taskKeys',
                },
                runId: {
                  type: 'string',
                  description:
                    'Optional active continuous runId (mode="continuous" only) to expand authorized taskKeys on the existing run without starting a new run.',
                },
                expectedGraphVersion: {
                  type: 'string',
                  description:
                    'Optional optimistic-concurrency graphVersion from task_list (mode="continuous"); rejects with GRAPH_STALE if graph changed.',
                },
                taskRef: { type: 'string', description: 'Optional single task key/id to dispatch' },
                taskKeys: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Optional list of task keys/ids to dispatch (mode="batch" or required for mode="continuous")',
                },
                concurrency: { type: 'number', description: 'Parallel worker concurrency (default 2; continuous 1..8)' },
                stickyWorker: {
                  type: 'boolean',
                  description:
                    'Optional flag to prefer reusing a warm worker session on the same worktree/role when eligible.',
                },
                compact: {
                  type: 'boolean',
                  description: 'Optional compact JSON response flag.',
                },
              },
            },
            async execute(args) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_dispatch requires a WorkSession scope.', isError: true };
                }
                const currentWs = workSessions.getWorkSession(scope.scopeId);
                if (currentWs.status === 'paused') {
                  const pauseReason =
                    sessionTasks.getLatestPauseReason(scope.scopeId) ||
                    `会话 ${currentWs.code} 已暂停，等待用户处理问题并执行 $resume 后继续。`;
                  return {
                    content: JSON.stringify(
                      {
                        ok: false,
                        sessionPaused: true,
                        pauseReason,
                        error: `WorkSession ${currentWs.code} is paused and cannot execute further tasks until the user resumes ($resume).`,
                        guidance:
                          'Stop dispatching tasks immediately. Report the pause reason clearly to the user and let them resolve the issue before resuming.',
                      },
                      null,
                      2,
                    ),
                    isError: true,
                  };
                }
                const taskRef =
                  typeof args['taskRef'] === 'string' && args['taskRef'].trim()
                    ? args['taskRef'].trim()
                    : undefined;
                const taskKeys = Array.isArray(args['taskKeys'])
                  ? args['taskKeys'].filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
                  : undefined;
                const rawMode =
                  typeof args['mode'] === 'string' ? args['mode'].trim().toLowerCase() : undefined;
                const hasExplicitConcurrency =
                  typeof args['concurrency'] === 'number' && Number.isFinite(args['concurrency']);
                const explicitConcurrency = hasExplicitConcurrency
                  ? (args['concurrency'] as number)
                  : undefined;
                const stickyWorker =
                  typeof args['stickyWorker'] === 'boolean' ? args['stickyWorker'] : undefined;
                const expectedGraphVersion = parseExpectedGraphVersion(args);
                const runId =
                  typeof args['runId'] === 'string' && args['runId'].trim()
                    ? args['runId'].trim()
                    : undefined;
                const callbacks = buildTaskRunCallbacks(scope, ctx, notify);

                let effectiveMode: 'next_wave' | 'single' | 'batch' | 'all' | 'continuous';
                if (rawMode === 'continuous') {
                  if (ctx.mode !== 'work_session') {
                    throw new ContinuousDispatchError(
                      'INVALID_CONTINUOUS_ARGS',
                      'INVALID_CONTINUOUS_ARGS: mode="continuous" is only allowed for a WorkSession orchestrator.',
                    );
                  }
                  const callerWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
                  if (callerWsId && callerWsId !== scope.scopeId) {
                    throw new ContinuousDispatchError(
                      'CROSS_SESSION_RUN',
                      `CROSS_SESSION_RUN: Cannot start or expand a continuous run for WorkSession '${scope.scopeId}' from '${callerWsId}'.`,
                      ...(runId ? [{ runId }] : []),
                    );
                  }
                  effectiveMode = 'continuous';
                } else if (rawMode === 'all') {
                  effectiveMode = 'all';
                } else if (taskRef || rawMode === 'single') {
                  if (!taskRef) {
                    return { content: 'mode="single" requires taskRef.', isError: true };
                  }
                  effectiveMode = 'single';
                } else if (rawMode === 'batch' || (taskKeys && taskKeys.length > 0)) {
                  effectiveMode = 'batch';
                } else {
                  effectiveMode = 'next_wave';
                }

                const res = await sessionTasks.dispatchWave(scope.scopeId, {
                  mode: effectiveMode,
                  ...(taskRef ? { taskRef } : {}),
                  ...(taskKeys ? { taskKeys } : {}),
                  ...(runId ? { runId } : {}),
                  ...(expectedGraphVersion !== undefined ? { expectedGraphVersion } : {}),
                  ...(effectiveMode === 'single'
                    ? { concurrency: 1 }
                    : effectiveMode === 'continuous'
                      ? explicitConcurrency !== undefined
                        ? { concurrency: explicitConcurrency }
                        : {}
                      : { concurrency: explicitConcurrency ?? 2 }),
                  permissionMode: ctx.permissionMode,
                  ...(stickyWorker !== undefined ? { stickyWorker } : {}),
                  callbacks,
                });
                notify(scope.scopeType, scope.scopeId);
                return {
                  content: args['compact'] === true ? JSON.stringify(res) : JSON.stringify(res, null, 2),
                  isError: false,
                };
              } catch (err) {
                return { content: formatGraphToolError(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'readonly',
            name: 'task_wait',
            description:
              'Wait for background task worker(s) started by task_dispatch to finish or settle. Returns a progress snapshot on maxWaitMs timeout or caller disconnect without cancelling running background workers; includes redacted pendingApproval details for waiting_approval tasks. Use task_get_output({ taskRef }) to inspect full untruncated worker output when summaries or excerpts are clipped.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                runId: {
                  type: 'string',
                  description:
                    'Optional runId returned by task_dispatch; defaults to the latest dispatch in this WorkSession',
                },
                maxWaitMs: {
                  type: 'number',
                  description:
                    'Maximum milliseconds to wait before returning a snapshot (default 120000; workers continue in background)',
                },
                waitFor: {
                  type: 'string',
                  enum: ['all', 'any'],
                  description:
                    'Default "all": wait until all targets finish; "any": return as soon as any target settles',
                },
                yieldToRunner: {
                  type: 'boolean',
                  description:
                    'Optional flag (active when waitYield is ON for current WorkSession, explicit runId, waitFor="all", single active batch): set true to hand waiting off to WorkSessionRunner immediately (returns yieldAccepted: true), or set false to explicitly disable auto-yield on first no-change timeout.',
                },
                detail: {
                  type: 'string',
                  enum: ['compact', 'full'],
                  description:
                    'Optional response detail when waitCompactResult is ON: defaults to "compact" for managed WorkSession orchestrator; pass "full" to explicitly retrieve the full legacy payload.',
                },
                compact: {
                  type: 'boolean',
                  description:
                    'Return compact delta payload including graphVersion, approvedKeys, awaitingAuthorizationKeys, stopReason, and blockedReasons.',
                },
              },
            },
            async execute(args, execCtx) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_wait requires a WorkSession scope.', isError: true };
                }
                const runId =
                  typeof args['runId'] === 'string' && args['runId'].trim()
                    ? args['runId'].trim()
                    : undefined;
                const maxWaitMs =
                  typeof args['maxWaitMs'] === 'number' &&
                  Number.isFinite(args['maxWaitMs']) &&
                  args['maxWaitMs'] > 0
                    ? args['maxWaitMs']
                    : undefined;
                const rawWaitFor =
                  typeof args['waitFor'] === 'string'
                    ? args['waitFor'].trim().toLowerCase()
                    : undefined;
                const waitFor: 'all' | 'any' | undefined =
                  rawWaitFor === 'any' ? 'any' : rawWaitFor === 'all' ? 'all' : undefined;
                const rawDetail =
                  typeof args['detail'] === 'string'
                    ? args['detail'].trim().toLowerCase()
                    : undefined;
                const detail: 'compact' | 'full' | undefined =
                  rawDetail === 'full' ? 'full' : rawDetail === 'compact' ? 'compact' : undefined;
                const explicitYield = args['yieldToRunner'] === true;
                const explicitDisableYield = args['yieldToRunner'] === false;
                const flags = sessionTasks.getEfficiencyFlags();
                const isManagedOrchestrator = ctx.mode === 'work_session';
                const callerWorkSessionId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
                const useCompact =
                  args['compact'] === true ||
                  detail === 'compact' ||
                  (detail !== 'full' && flags.waitCompactResult && isManagedOrchestrator);

                const fetchLiveImmediateSnapshot = async (targetRunId: string) => {
                  const rawSnap = await sessionTasks.waitForDispatch(scope.scopeId, {
                    runId: targetRunId,
                    maxWaitMs: 50,
                    signal: AbortSignal.abort(),
                  });
                  if (!rawSnap.cancelledWait) return rawSnap;
                  const { cancelledWait: _ignored, ...rest } = rawSnap;
                  return rest;
                };

                if (explicitYield && flags.waitYield) {
                  if (!callerWorkSessionId || scope.scopeId !== callerWorkSessionId) {
                    return {
                      content: `Cross-session yieldToRunner is not allowed (target '${scope.scopeId}' does not match caller WorkSession '${callerWorkSessionId ?? 'none'}').`,
                      isError: true,
                    };
                  }
                  if (isManagedOrchestrator && runId && (waitFor ?? 'all') === 'all') {
                    const preYieldSnap = await fetchLiveImmediateSnapshot(runId);
                    const preYieldCompact = sessionTasks.formatCompactWaitResult(
                      scope.scopeId,
                      preYieldSnap,
                      { markDeltaReported: false },
                    );
                    const hasActionableStateBeforeYield =
                      preYieldSnap.status !== 'running' ||
                      (preYieldCompact.waitingApprovalTasks?.length ?? 0) > 0 ||
                      preYieldCompact.completed.length > 0 ||
                      Boolean(preYieldCompact.hasPermissionDenial) ||
                      Boolean(preYieldCompact.sessionPaused);

                    if (hasActionableStateBeforeYield) {
                      notify(scope.scopeType, scope.scopeId);
                      if (useCompact) {
                        const liveCompact = sessionTasks.formatCompactWaitResult(
                          scope.scopeId,
                          preYieldSnap,
                          { markDeltaReported: true },
                        );
                        return {
                          content: JSON.stringify(liveCompact),
                          isError: false,
                        };
                      }
                      return {
                        content: JSON.stringify(preYieldSnap, null, 2),
                        isError: false,
                      };
                    }

                    const regRes = sessionTasks.registerYieldWait(scope.scopeId, {
                      runId,
                      waitFor: 'all',
                    });
                    if (regRes.accepted) {
                      notify(scope.scopeType, scope.scopeId);
                      return {
                        content: JSON.stringify({
                          yieldAccepted: true,
                          runId: regRes.entry.runId,
                          status: 'running',
                          runningKeys: regRes.runningKeys,
                          ...(preYieldCompact.failedKeys.length > 0
                            ? { failedKeys: preYieldCompact.failedKeys }
                            : {}),
                          ...(preYieldCompact.blockedKeys.length > 0
                            ? { blockedKeys: preYieldCompact.blockedKeys }
                            : {}),
                          ...(preYieldCompact.pendingProposals &&
                          preYieldCompact.pendingProposals.length > 0
                            ? { pendingProposals: preYieldCompact.pendingProposals }
                            : {}),
                          nextAction: 'end_turn_wait_for_runner_resume',
                          hint: 'Yield accepted by runner. End this turn now; runner will automatically resume once this batch settles.',
                        }),
                        isError: false,
                      };
                    }
                    if (
                      regRes.reason === 'already_completed' ||
                      regRes.reason === 'waiting_approval' ||
                      regRes.reason === 'session_not_active'
                    ) {
                      const refreshedSnap = await fetchLiveImmediateSnapshot(runId);
                      notify(scope.scopeType, scope.scopeId);
                      if (useCompact) {
                        return {
                          content: JSON.stringify(
                            sessionTasks.formatCompactWaitResult(scope.scopeId, refreshedSnap, {
                              markDeltaReported: true,
                            }),
                          ),
                          isError: false,
                        };
                      }
                      return {
                        content: JSON.stringify(refreshedSnap, null, 2),
                        isError: false,
                      };
                    }
                  }
                }

                let res = await sessionTasks.waitForDispatch(scope.scopeId, {
                  ...(runId ? { runId } : {}),
                  ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
                  ...(waitFor ? { waitFor } : {}),
                  ...(execCtx?.signal ? { signal: execCtx.signal } : {}),
                });
                notify(scope.scopeType, scope.scopeId);
                const compactPreview =
                  useCompact ||
                  (flags.waitYield &&
                    !explicitDisableYield &&
                    isManagedOrchestrator &&
                    res.timedOut &&
                    res.status === 'running')
                    ? sessionTasks.formatCompactWaitResult(scope.scopeId, res, {
                        markDeltaReported: useCompact,
                      })
                    : undefined;

                // Phase 5 W1: Auto-attempt runner yield on first no-change timeout for eligible single-batch
                // managed orchestrator waits when ORC_EXP_WAIT_YIELD is ON and not explicitly disabled.
                const canAutoYieldOnTimeout =
                  flags.waitYield &&
                  !explicitDisableYield &&
                  isManagedOrchestrator &&
                  Boolean(callerWorkSessionId && scope.scopeId === callerWorkSessionId) &&
                  Boolean(runId) &&
                  (waitFor ?? 'all') === 'all' &&
                  res.timedOut &&
                  res.status === 'running' &&
                  !res.cancelledWait &&
                  (compactPreview?.completed.length ?? 0) === 0 &&
                  (compactPreview?.waitingApprovalTasks?.length ?? 0) === 0 &&
                  !compactPreview?.hasPermissionDenial &&
                  !compactPreview?.sessionPaused;

                if (canAutoYieldOnTimeout && runId) {
                  let autoReg: ReturnType<typeof sessionTasks.registerYieldWait> | undefined;
                  try {
                    autoReg = sessionTasks.registerYieldWait(scope.scopeId, {
                      runId,
                      waitFor: 'all',
                    });
                  } catch {
                    autoReg = undefined;
                  }
                  if (autoReg?.accepted) {
                    notify(scope.scopeType, scope.scopeId);
                    return {
                      content: JSON.stringify({
                        yieldAccepted: true,
                        autoYieldedOnTimeout: true,
                        runId: autoReg.entry.runId,
                        status: 'running',
                        timedOut: true,
                        runningKeys: autoReg.runningKeys,
                        failedKeys: compactPreview?.failedKeys ?? [],
                        blockedKeys: compactPreview?.blockedKeys ?? [],
                        completed: [],
                        ...(compactPreview?.pendingProposals &&
                        compactPreview.pendingProposals.length > 0
                          ? { pendingProposals: compactPreview.pendingProposals }
                          : {}),
                        nextAction: 'end_turn_wait_for_runner_resume',
                        hint: 'No-change timeout auto-yielded to runner. End this turn now; runner will automatically resume once this batch settles.',
                      }),
                      isError: false,
                    };
                  }
                  if (
                    autoReg &&
                    !autoReg.accepted &&
                    (autoReg.reason === 'already_completed' ||
                      autoReg.reason === 'waiting_approval' ||
                      autoReg.reason === 'session_not_active')
                  ) {
                    // Settled or transitioned to approval/paused right as timeout fired: return live state immediately
                    res = await fetchLiveImmediateSnapshot(runId);
                    notify(scope.scopeType, scope.scopeId);
                    if (useCompact) {
                      const settledCompact = sessionTasks.formatCompactWaitResult(
                        scope.scopeId,
                        res,
                      );
                      return {
                        content: JSON.stringify(settledCompact),
                        isError: false,
                      };
                    }
                    return {
                      content: JSON.stringify(res, null, 2),
                      isError: false,
                    };
                  }
                }

                if (useCompact && compactPreview) {
                  return {
                    content: JSON.stringify(compactPreview),
                    isError: false,
                  };
                }
                return {
                  content: JSON.stringify(res, null, 2),
                  isError: false,
                };
              } catch (err) {
                return { content: formatGraphToolError(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'side_effect',
            name: 'task_retry',
            description:
              'Retry a failed or pending task worker using its role’s user-configured primary/fallback candidates (at most 2 retries / 3 attempts per candidate; ordered fallbacks switch automatically and stick per session; exhausting all candidates automatically pauses the WorkSession). Pass async=true (with optional requestId for idempotent replay) to dispatch in background and collect results via task_wait without risking 180s MCP timeouts. Arbitrary provider/model overrides are disallowed.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                taskRef: { type: 'string' },
                roleId: {
                  type: 'string',
                  enum: ['explorer', 'oracle', 'reviewer', 'designer', 'fixer', 'helper'],
                  description: 'Optional specialist role for the retry (only change role if the task domain genuinely matches that role)',
                },
                spec: {
                  type: 'string',
                  description: 'Optional @role reference (e.g. "@designer"). Raw provider/model binding specs are prohibited.',
                },
                reuseWorkerFromTaskKey: {
                  type: 'string',
                  description:
                    'Optional prior task key whose worker session/context should be reused. Defaults to the most recent compatible completed task of the same roleId when unset; pass "" to opt out.',
                },
                objective: { type: 'string', description: 'Optional revised task objective' },
                acceptance: { type: 'string', description: 'Optional revised acceptance criteria' },
                note: {
                  type: 'string',
                  description: 'Optional guidance note passed to the worker as Orchestrator Guidance',
                },
                checksOnly: {
                  type: 'boolean',
                  description:
                    'When true, run only missing acceptanceSpec.checks via StandardCheckExecutor without re-running worker edits.',
                },
                async: {
                  type: 'boolean',
                  description:
                    'When true, pre-validate and dispatch the retry asynchronously in background, returning { runId, status, dispatchedKeys } immediately for collection via task_wait (default false preserves legacy synchronous return).',
                },
                requestId: {
                  type: 'string',
                  description:
                    'Optional idempotency key for async=true retries. Replaying the same (session, task, requestId) with identical parameters returns the existing run without decrementing retry budget again; conflicting parameters return an error.',
                },
              },
              required: ['taskRef'],
            },
            async execute(args, execCtx) {
              let scope:
                | { readonly scopeType: SessionTaskScopeType; readonly scopeId: string }
                | undefined;
              const taskRef = String(args['taskRef'] ?? '').trim();
              const useAsync = args['async'] === true && sessionTasks.isAsyncRetryEnabled();
              try {
                scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_retry requires a WorkSession scope.', isError: true };
                }
                if (!taskRef) return { content: 'Missing taskRef.', isError: true };
                const callbacks = buildTaskRunCallbacks(scope, ctx, notify);
                let roleId = normalizeSpecialistRoleId(args['roleId']);
                if (args['roleId'] !== undefined && !roleId) {
                  return {
                    content: `Invalid roleId '${String(args['roleId'])}'. Expected one of: explorer, oracle, reviewer, designer, fixer, helper.`,
                    isError: true,
                  };
                }
                if (typeof args['spec'] === 'string' && args['spec'].trim()) {
                  const specStr = args['spec'].trim();
                  const parsedRole = parseRoleAssignReference(specStr);
                  if (!parsedRole) {
                    return {
                      content: `Direct provider/model override ('${specStr}') is prohibited for task_retry to prevent unauthorized billing. Strictly execute with the role's configured model (or pass a specialist role like "@fixer").`,
                      isError: true,
                    };
                  }
                  roleId = parsedRole;
                }

                if (useAsync) {
                  let requestId: string | undefined;
                  if (args['requestId'] !== undefined) {
                    if (typeof args['requestId'] !== 'string' || !args['requestId'].trim()) {
                      return {
                        content: 'Invalid requestId: must be a non-empty string.',
                        isError: true,
                      };
                    }
                    requestId = args['requestId'].trim();
                  }
                  const dispatched = sessionTasks.dispatchRetryTask(scope.scopeId, taskRef, {
                    ...(requestId ? { requestId } : {}),
                    ...(roleId ? { roleId, newBinding: null } : {}),
                    ...(args['reuseWorkerFromTaskKey'] === null
                      ? { reuseWorkerFromTaskKey: null }
                      : typeof args['reuseWorkerFromTaskKey'] === 'string'
                        ? { reuseWorkerFromTaskKey: args['reuseWorkerFromTaskKey'].trim() }
                        : {}),
                    ...(typeof args['objective'] === 'string'
                      ? { objective: args['objective'] }
                      : {}),
                    ...(typeof args['acceptance'] === 'string'
                      ? { acceptance: args['acceptance'] }
                      : {}),
                    ...(typeof args['note'] === 'string' ? { note: args['note'] } : {}),
                    permissionMode: ctx.permissionMode,
                    enforceRetryLimit: true,
                    callbacks,
                  });
                  notify(scope.scopeType, scope.scopeId);
                  return { content: JSON.stringify(dispatched, null, 2), isError: false };
                }

                const res = await sessionTasks.retryTask(scope.scopeId, taskRef, {
                  ...(roleId ? { roleId, newBinding: null } : {}),
                  ...(args['reuseWorkerFromTaskKey'] === null
                    ? { reuseWorkerFromTaskKey: null }
                    : typeof args['reuseWorkerFromTaskKey'] === 'string'
                      ? { reuseWorkerFromTaskKey: args['reuseWorkerFromTaskKey'].trim() }
                      : {}),
                  ...(typeof args['objective'] === 'string'
                    ? { objective: args['objective'] }
                    : {}),
                  ...(typeof args['acceptance'] === 'string'
                    ? { acceptance: args['acceptance'] }
                    : {}),
                  ...(typeof args['note'] === 'string' ? { note: args['note'] } : {}),
                  ...(args['checksOnly'] === true ? { checksOnly: true } : {}),
                  permissionMode: ctx.permissionMode,
                  enforceRetryLimit: true,
                  signal: execCtx.signal,
                  callbacks,
                });
                notify(scope.scopeType, scope.scopeId);
                return { content: JSON.stringify(res.task, null, 2), isError: false };
              } catch (err) {
                if (err instanceof TaskRetryExhaustedError) {
                  if (scope) notify(scope.scopeType, scope.scopeId);
                  return {
                    content: JSON.stringify(
                      {
                        ok: false,
                        taskKey: err.taskKey ?? taskRef,
                        ...(err.roleId ? { roleId: err.roleId } : {}),
                        ...(err.bindingLabel ? { bindingLabel: err.bindingLabel } : {}),
                        ...(err.attemptedBindings && err.attemptedBindings.length > 0
                          ? { attemptedBindings: err.attemptedBindings }
                          : {}),
                        attempts: err.attempts,
                        maxAttempts: err.maxAttempts,
                        remainingRetries: 0,
                        retryBudgetExhausted: true,
                        sessionPaused: err.sessionPaused,
                        pauseReason: err.pauseReason,
                        error: err.lastError ?? err.message,
                        guidance:
                          'All configured role candidate(s) and retry budget (2 retries per candidate) are exhausted and the WorkSession has been automatically PAUSED. Stop retrying immediately, do NOT probe unconfigured models/providers or switch to unrelated roles, and report the failed role, attempted agent+model list, and exact failure reason to the user so they can resolve it and resume ($resume).',
                      },
                      null,
                      2,
                    ),
                    isError: true,
                  };
                }
                if (err instanceof TaskRetryConflictError) {
                  return {
                    content: JSON.stringify(
                      {
                        ok: false,
                        code: err.code,
                        taskKey: err.taskKey ?? taskRef,
                        ...(err.requestId ? { requestId: err.requestId } : {}),
                        ...(err.activeRunId ? { activeRunId: err.activeRunId } : {}),
                        error: err.message,
                      },
                      null,
                      2,
                    ),
                    isError: true,
                  };
                }
                if (!useAsync && scope && scope.scopeType === 'work_session' && taskRef) {
                  const fresh = sessionTasks
                    .listTasks(scope.scopeId)
                    .find(
                      (t) =>
                        t.id === taskRef ||
                        t.key?.toLowerCase() === taskRef.toLowerCase(),
                    );
                  if (fresh) {
                    const budget = sessionTasks.getTaskRetryBudget(scope.scopeId, fresh);
                    return {
                      content: JSON.stringify(
                        {
                          ok: false,
                          taskKey: fresh.key ?? fresh.id,
                          ...(fresh.roleId ? { roleId: fresh.roleId } : {}),
                          attempts: fresh.attempts,
                          maxAttempts: budget.maxAttempts,
                          remainingRetries: budget.remainingRetries,
                          retryBudgetExhausted: budget.exhausted,
                          sessionPaused: false,
                          error: err instanceof Error ? err.message : String(err),
                          guidance: `Task failed (${budget.remainingRetries}/${MAX_TASK_RETRIES} retries left on active role candidate). Strictly keep the role's user-configured primary/fallback candidates — do NOT override with arbitrary providers/models or switch to unrelated roles.`,
                        },
                        null,
                        2,
                      ),
                      isError: true,
                    };
                  }
                }
                return { content: formatGraphToolError(err), isError: true };
              }
            },
          },
        );
      }

      if (!sessionTasks.isToolSchemaSlimEnabled()) {
        return tools;
      }
      const activeWsId = ctx.getActiveWorkSessionId?.() ?? ctx.workSessionId;
      const wsForFilter =
        ctx.mode === 'work_session' && activeWsId
          ? workSessions.getWorkSessionOptional(activeWsId)
          : undefined;
      const isQuickPreset = wsForFilter?.policy.preset === 'quick';
      return tools
        .filter((tool) => !isQuickPreset || QUICK_PRESET_ALLOWED_TASK_TOOLS.has(tool.name))
        .map((tool) => slimToolSchema(tool, SESSION_TASKS_SLIM_SCHEMAS[tool.name]));
    },
  };
}

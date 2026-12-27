import {
  isSpecialistRoleId,
  normalizeSessionTaskStatus,
  parseBindingSpec,
  parseRoleAssignReference,
  type SessionTaskScopeType,
  type SessionTaskTreeInput,
  type SpecialistRoleId,
} from '../domain/types.js';
import {
  formatSessionTaskTreeLines,
  type SessionTaskService,
} from '../app/session-task-service.js';
import type { WorkSessionService } from '../app/work-session-service.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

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
    const roleRaw = typeof rec['roleId'] === 'string' ? rec['roleId'].trim().toLowerCase() : '';
    const roleId: SpecialistRoleId | undefined = isSpecialistRoleId(roleRaw) ? roleRaw : undefined;
    return {
      ...(typeof rec['id'] === 'string' && rec['id'].trim() ? { id: rec['id'].trim() } : {}),
      ...(typeof rec['key'] === 'string' && rec['key'].trim() ? { key: rec['key'].trim() } : {}),
      title,
      ...(typeof rec['objective'] === 'string' && rec['objective'].trim()
        ? { objective: rec['objective'].trim() }
        : {}),
      ...(typeof rec['acceptance'] === 'string' && rec['acceptance'].trim()
        ? { acceptance: rec['acceptance'].trim() }
        : {}),
      ...(Array.isArray(rec['dependsOn'])
        ? {
            dependsOn: rec['dependsOn'].filter(
              (d): d is string => typeof d === 'string' && d.trim().length > 0,
            ),
          }
        : {}),
      ...(roleId ? { roleId } : {}),
      ...(typeof rec['status'] === 'string' && rec['status'].trim()
        ? { status: normalizeSessionTaskStatus(rec['status']) }
        : {}),
      ...(typeof rec['note'] === 'string' && rec['note'].trim() ? { note: rec['note'].trim() } : {}),
      ...(Array.isArray(rec['children']) ? { children: parseTreeNodes(rec['children']) } : {}),
    };
  });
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
      return [
        '## Session Tasks & Progressive Worker Delegation',
        '- Start lightweight: use `task_set_tree` / `task_upsert` / `task_complete` to keep multi-step progress visible in the UI.',
        '- Upgrade on demand: assign a specialist role or model via `task_assign_worker` (or supply `key`/`objective`/`dependsOn`), then run parallel/DAG workers via `task_run` or recover failures via `task_retry`.',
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
            'List the hierarchical task tree and worker status for the current (or specified) WorkSession.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string', description: 'Optional WorkSession code/id' },
            },
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              const tree = sessionTasks.getTree(scope.scopeType, scope.scopeId);
              return {
                content: JSON.stringify(
                  {
                    scopeType: tree.scopeType,
                    scopeId: tree.scopeId,
                    summary: tree.summary,
                    formatted: formatSessionTaskTreeLines(tree.roots, { showIds: true }),
                    tasks: tree.flat,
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
          tier: 'tracking',
          name: 'task_set_tree',
          description:
            'Replace the hierarchical task tree (up to 8 levels deep) for the current or specified WorkSession.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string', description: 'Optional WorkSession code/id' },
              tasks: {
                type: 'array',
                description:
                  'Hierarchical array of { id?, key?, title, objective?, acceptance?, dependsOn?, roleId?, status?, note?, children? }',
              },
            },
            required: ['tasks'],
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              const nodes = parseTreeNodes(args['tasks']);
              const tree = sessionTasks.setTree(scope.scopeType, scope.scopeId, nodes);
              notify(scope.scopeType, scope.scopeId);
              return {
                content: JSON.stringify(
                  {
                    summary: tree.summary,
                    formatted: formatSessionTaskTreeLines(tree.roots, { showIds: true }),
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
          tier: 'tracking',
          name: 'task_upsert',
          description:
            'Create or update a single task (lightweight checklist step or keyed executable worker task) in the current or specified WorkSession.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              id: { type: 'string' },
              key: { type: 'string', description: 'Optional short DAG key like T1, T2' },
              parentId: { type: ['string', 'null'] },
              position: { type: 'number' },
              title: { type: 'string' },
              objective: { type: 'string' },
              acceptance: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              roleId: { type: ['string', 'null'] },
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
            },
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              const roleRaw =
                args['roleId'] === null
                  ? null
                  : typeof args['roleId'] === 'string' && args['roleId'].trim()
                    ? args['roleId'].trim().toLowerCase()
                    : undefined;
              const roleId =
                roleRaw === null
                  ? null
                  : roleRaw && isSpecialistRoleId(roleRaw)
                    ? roleRaw
                    : undefined;
              const item = sessionTasks.upsertTask(scope.scopeType, scope.scopeId, {
                ...(typeof args['id'] === 'string' ? { id: args['id'] } : {}),
                ...(typeof args['key'] === 'string' ? { key: args['key'] } : {}),
                ...(args['parentId'] === null || typeof args['parentId'] === 'string'
                  ? { parentId: args['parentId'] as string | null }
                  : {}),
                ...(typeof args['position'] === 'number' ? { position: args['position'] } : {}),
                ...(typeof args['title'] === 'string' ? { title: args['title'] } : {}),
                ...(typeof args['objective'] === 'string' ? { objective: args['objective'] } : {}),
                ...(typeof args['acceptance'] === 'string'
                  ? { acceptance: args['acceptance'] }
                  : {}),
                ...(Array.isArray(args['dependsOn'])
                  ? {
                      dependsOn: args['dependsOn'].filter(
                        (d): d is string => typeof d === 'string',
                      ),
                    }
                  : {}),
                ...(roleId !== undefined ? { roleId } : {}),
                ...(typeof args['status'] === 'string'
                  ? { status: normalizeSessionTaskStatus(args['status']) }
                  : {}),
                ...(args['note'] === null || typeof args['note'] === 'string'
                  ? { note: args['note'] as string | null }
                  : {}),
              });
              notify(scope.scopeType, scope.scopeId);
              return { content: JSON.stringify(item, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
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
              taskRef: { type: 'string', description: 'Task id or key (e.g. T1)' },
            },
            required: ['taskRef'],
          },
          execute(args) {
            try {
              const scope = resolveScope(ctx, workSessions, args);
              const taskRef = String(args['taskRef'] ?? '').trim();
              if (!taskRef) return { content: 'Missing taskRef.', isError: true };
              const removed = sessionTasks.removeTask(scope.scopeType, scope.scopeId, taskRef);
              if (removed) notify(scope.scopeType, scope.scopeId);
              return { content: JSON.stringify({ removed, taskRef }), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
        {
          pluginId: 'session-tasks',
          tier: 'orchestrator_plan',
          name: 'task_assign_worker',
          description:
            'Assign a specialist role (@explorer/@oracle/@reviewer/@designer/@fixer) or model/agent spec to a WorkSession task so it can execute as an isolated worker.',
          parameters: {
            type: 'object',
            properties: {
              sessionRef: { type: 'string' },
              taskRef: { type: 'string', description: 'Task key or id' },
              spec: {
                type: 'string',
                description:
                  'Role reference (e.g. "@fixer") or binding spec (e.g. "acp:codex", "native:openai:gpt-5", "default")',
              },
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
              const taskRef = String(args['taskRef'] ?? '').trim();
              const spec = String(args['spec'] ?? '').trim();
              if (!taskRef || !spec) {
                return { content: 'taskRef and spec are required.', isError: true };
              }
              const roleRef = parseRoleAssignReference(spec);
              const updated =
                roleRef !== undefined
                  ? sessionTasks.assignTaskRole(scope.scopeId, taskRef, roleRef)
                  : spec.toLowerCase() === 'default' || spec.toLowerCase() === 'none'
                    ? sessionTasks.assignTaskWorker(scope.scopeId, taskRef, null, { roleId: null })
                    : sessionTasks.assignTaskWorker(
                        scope.scopeId,
                        taskRef,
                        parseBindingSpec(spec),
                      );
              notify(scope.scopeType, scope.scopeId);
              return { content: JSON.stringify(updated, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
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
              return { content: JSON.stringify(updated, null, 2), isError: false };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        },
      ];

      if (ctx.mode === 'work_session') {
        tools.push(
          {
            pluginId: 'session-tasks',
            tier: 'side_effect',
            name: 'task_run',
            description:
              'Execute a specific task worker (by taskRef) or run all executable tasks in DAG order for this WorkSession.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                taskRef: { type: 'string', description: 'Optional single task key/id to run' },
                concurrency: { type: 'number', description: 'Parallel worker concurrency (default 2)' },
              },
            },
            async execute(args, execCtx) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_run requires a WorkSession scope.', isError: true };
                }
                const taskRef =
                  typeof args['taskRef'] === 'string' && args['taskRef'].trim()
                    ? args['taskRef'].trim()
                    : undefined;
                if (taskRef) {
                  const res = await sessionTasks.runTask(scope.scopeId, taskRef, {
                    permissionMode: ctx.permissionMode,
                    signal: execCtx.signal,
                    ...(ctx.onAskPermission
                      ? { callbacks: { onAskPermission: ctx.onAskPermission } }
                      : {}),
                  });
                  notify(scope.scopeType, scope.scopeId);
                  return { content: JSON.stringify(res.task, null, 2), isError: false };
                }
                const res = await sessionTasks.runSessionTasks(scope.scopeId, {
                  concurrency:
                    typeof args['concurrency'] === 'number' ? args['concurrency'] : 2,
                  permissionMode: ctx.permissionMode,
                  enterWaiting: true,
                  ...(ctx.leaseToken ? { leaseToken: ctx.leaseToken } : {}),
                  signal: execCtx.signal,
                  ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
                });
                notify(scope.scopeType, scope.scopeId);
                return {
                  content: JSON.stringify(
                    {
                      sessionStatus: res.session.status,
                      failedKeys: res.failedKeys,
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
                return { content: err instanceof Error ? err.message : String(err), isError: true };
              }
            },
          },
          {
            pluginId: 'session-tasks',
            tier: 'side_effect',
            name: 'task_retry',
            description: 'Reset and re-run a failed or pending task worker in this WorkSession.',
            parameters: {
              type: 'object',
              properties: {
                sessionRef: { type: 'string' },
                taskRef: { type: 'string' },
              },
              required: ['taskRef'],
            },
            async execute(args, execCtx) {
              try {
                const scope = resolveScope(ctx, workSessions, args);
                if (scope.scopeType !== 'work_session') {
                  return { content: 'task_retry requires a WorkSession scope.', isError: true };
                }
                const taskRef = String(args['taskRef'] ?? '').trim();
                if (!taskRef) return { content: 'Missing taskRef.', isError: true };
                const res = await sessionTasks.retryTask(scope.scopeId, taskRef, {
                  permissionMode: ctx.permissionMode,
                  signal: execCtx.signal,
                  ...(ctx.onAskPermission
                    ? { callbacks: { onAskPermission: ctx.onAskPermission } }
                    : {}),
                });
                notify(scope.scopeType, scope.scopeId);
                return { content: JSON.stringify(res.task, null, 2), isError: false };
              } catch (err) {
                return { content: err instanceof Error ? err.message : String(err), isError: true };
              }
            },
          },
        );
      }

      return tools;
    },
  };
}

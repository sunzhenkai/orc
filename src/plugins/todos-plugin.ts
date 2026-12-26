import type { PlannerService } from '../app/planner-service.js';
import { formatTodoTreeLines, type TodoService } from '../app/todo-service.js';
import type { TodoScopeType, TodoStatus, TodoTreeInput } from '../domain/types.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

function resolveTodoScope(
  ctx: AgentPluginContext,
  planner: PlannerService,
  explicitTaskRef?: unknown,
): { readonly scopeType: TodoScopeType; readonly scopeId: string; readonly label: string } {
  if (typeof explicitTaskRef === 'string' && explicitTaskRef.trim()) {
    const task = planner.getTask(explicitTaskRef.trim());
    return { scopeType: 'task', scopeId: task.id, label: `task ${task.code}` };
  }
  const activeTaskId = ctx.getActiveTaskId?.() ?? ctx.taskId;
  const activeTaskCode = ctx.getActiveTaskCode?.() ?? ctx.taskCode;
  if (activeTaskId) {
    return {
      scopeType: 'task',
      scopeId: activeTaskId,
      label: activeTaskCode ? `task ${activeTaskCode}` : `task ${activeTaskId}`,
    };
  }
  return {
    scopeType: 'session',
    scopeId: ctx.sessionId,
    label: `session ${ctx.sessionId}`,
  };
}

function parseTreeInputs(raw: unknown): TodoTreeInput[] {
  if (!Array.isArray(raw)) {
    throw new Error("Expected 'nodes' to be an array of todo step objects.");
  }
  const mapNode = (item: unknown): TodoTreeInput => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each todo node must be an object with at least a title.');
    }
    const obj = item as Record<string, unknown>;
    const title = typeof obj['title'] === 'string' ? obj['title'] : '';
    const id = typeof obj['id'] === 'string' ? obj['id'] : undefined;
    const status = typeof obj['status'] === 'string' ? (obj['status'] as TodoStatus) : undefined;
    const note = typeof obj['note'] === 'string' ? obj['note'] : undefined;
    const ownerSubtaskKey =
      typeof obj['ownerSubtaskKey'] === 'string' ? obj['ownerSubtaskKey'] : undefined;
    const children = Array.isArray(obj['children']) ? obj['children'].map(mapNode) : undefined;
    return {
      ...(id ? { id } : {}),
      title,
      ...(status ? { status } : {}),
      ...(note ? { note } : {}),
      ...(ownerSubtaskKey ? { ownerSubtaskKey } : {}),
      ...(children ? { children } : {}),
    };
  };
  return raw.map(mapNode);
}

/**
 * Built-in multi-level Todos Agent Plugin:
 * lets any agent display and maintain a hierarchical step tree for completing the current task.
 */
export function createTodosPlugin(todos: TodoService, planner: PlannerService): AgentPlugin {
  return {
    id: 'todos',
    name: 'Multi-level Task Todos',
    description: 'Hierarchical step checklist showing progress toward completing the current task',
    modes: ['chat', 'orchestrator', 'sage', 'subtask'],

    buildSystemPrompt(ctx) {
      const scope = resolveTodoScope(ctx, planner);
      const snap = todos.getTree(scope.scopeType, scope.scopeId);
      const lines = [
        '## Todos Plugin (Multi-level Task Steps)',
        'You have the `todos` plugin (`todo_list`, `todo_set_tree`, `todo_upsert`, `todo_remove`) to display your hierarchical execution steps for completing the current task.',
        '- For multi-step work, maintain a clear nested step tree (parent steps + `children` sub-steps), keep active steps `in_progress`, and mark finished steps `completed` promptly.',
        '- Skip trivial 1-step questions; do not create fake or inflated steps.',
      ];
      if (snap.flat.length > 0) {
        lines.push(
          `Current steps (${snap.summary.completed}/${snap.summary.total} done):`,
          ...formatTodoTreeLines(snap.roots, { maxLines: 12, showIds: true }),
        );
      }
      return lines.join('\n');
    },

    createTools(ctx): readonly RegisteredPluginTool[] {
      const todoListTool: RegisteredPluginTool = {
        pluginId: 'todos',
        tier: 'readonly',
        name: 'todo_list',
        description:
          'List the current multi-level todo step tree for the active task (or session) with completion summary.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: {
              type: 'string',
              description: 'Optional task code/id override (defaults to active task or current session)',
            },
          },
        },
        execute(args) {
          try {
            const scope = resolveTodoScope(ctx, planner, args['taskRef']);
            const snap = todos.getTree(scope.scopeType, scope.scopeId);
            const treeText =
              snap.roots.length > 0
                ? formatTodoTreeLines(snap.roots, { showIds: true }).join('\n')
                : '(no todo steps yet)';
            return {
              content: JSON.stringify(
                {
                  scope: scope.label,
                  summary: snap.summary,
                  treeText,
                  roots: snap.roots,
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
      };

      const todoSetTreeTool: RegisteredPluginTool = {
        pluginId: 'todos',
        tier: 'tracking',
        name: 'todo_set_tree',
        description:
          'Initialize or replace the multi-level step tree for the current task/session. Supports arbitrary nested `children`.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: {
              type: 'string',
              description: 'Optional task code/id override (defaults to active task or current session)',
            },
            nodes: {
              type: 'array',
              description:
                'Root todo step nodes. Each item: { id?, title, status?: pending|in_progress|completed|blocked|cancelled, note?, ownerSubtaskKey?, children?: [...] }',
              items: { type: 'object' },
            },
          },
          required: ['nodes'],
        },
        execute(args) {
          try {
            const scope = resolveTodoScope(ctx, planner, args['taskRef']);
            const nodes = parseTreeInputs(args['nodes']);
            const snap = todos.setTree(scope.scopeType, scope.scopeId, nodes);
            ctx.onTrackerSignal?.({
              kind: 'todo_updated',
              scopeType: scope.scopeType,
              scopeId: scope.scopeId,
              totalCount: snap.summary.total,
            });
            ctx.processControl?.onTodosChanged?.(scope.scopeType, scope.scopeId);
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  scope: scope.label,
                  summary: snap.summary,
                  treeText: formatTodoTreeLines(snap.roots, { showIds: true }).join('\n'),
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
      };

      const todoUpsertTool: RegisteredPluginTool = {
        pluginId: 'todos',
        tier: 'tracking',
        name: 'todo_upsert',
        description:
          'Add a new step (optionally nested under `parentId`) or update an existing step by `id` (status, title, note, parentId, ownerSubtaskKey).',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Optional task code/id override' },
            id: { type: 'string', description: 'Existing step id to update, or custom id for a new step' },
            parentId: {
              type: ['string', 'null'],
              description: 'Parent step id for multi-level nesting (or null to move to root)',
            },
            title: { type: 'string', description: 'Step title (required when creating a new step)' },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed', 'blocked', 'cancelled'],
            },
            note: { type: ['string', 'null'], description: 'Short status/blocker note' },
            ownerSubtaskKey: {
              type: ['string', 'null'],
              description: 'Optional linked subtask key (e.g. S1)',
            },
            position: { type: 'number', description: 'Optional sibling ordering index' },
          },
        },
        execute(args) {
          try {
            const scope = resolveTodoScope(ctx, planner, args['taskRef']);
            const item = todos.upsertNode(scope.scopeType, scope.scopeId, {
              ...(typeof args['id'] === 'string' ? { id: args['id'] } : {}),
              ...(args['parentId'] === null || typeof args['parentId'] === 'string'
                ? { parentId: args['parentId'] as string | null }
                : {}),
              ...(typeof args['title'] === 'string' ? { title: args['title'] } : {}),
              ...(typeof args['status'] === 'string' ? { status: args['status'] as TodoStatus } : {}),
              ...(args['note'] === null || typeof args['note'] === 'string'
                ? { note: args['note'] as string | null }
                : {}),
              ...(args['ownerSubtaskKey'] === null || typeof args['ownerSubtaskKey'] === 'string'
                ? { ownerSubtaskKey: args['ownerSubtaskKey'] as string | null }
                : {}),
              ...(typeof args['position'] === 'number' ? { position: args['position'] } : {}),
            });
            const snap = todos.getTree(scope.scopeType, scope.scopeId);
            ctx.onTrackerSignal?.({
              kind: 'todo_updated',
              scopeType: scope.scopeType,
              scopeId: scope.scopeId,
              totalCount: snap.summary.total,
            });
            ctx.processControl?.onTodosChanged?.(scope.scopeType, scope.scopeId);
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  item,
                  summary: snap.summary,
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
      };

      const todoRemoveTool: RegisteredPluginTool = {
        pluginId: 'todos',
        tier: 'tracking',
        name: 'todo_remove',
        description: 'Remove a todo step and all of its nested child steps by id.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Optional task code/id override' },
            id: { type: 'string', description: 'Todo step id to remove' },
          },
          required: ['id'],
        },
        execute(args) {
          try {
            const id = typeof args['id'] === 'string' ? args['id'].trim() : '';
            if (!id) return { content: 'Missing required argument: id', isError: true };
            const scope = resolveTodoScope(ctx, planner, args['taskRef']);
            const removed = todos.removeNode(scope.scopeType, scope.scopeId, id);
            if (removed) {
              ctx.processControl?.onTodosChanged?.(scope.scopeType, scope.scopeId);
            }
            return {
              content: JSON.stringify({ ok: removed, id, scope: scope.label }),
              isError: !removed,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      return [todoListTool, todoSetTreeTool, todoUpsertTool, todoRemoveTool];
    },
  };
}

import type { OrcApp } from '../app/orc-app.js';
import type { ManualSubtaskInput } from '../app/orchestrator.js';
import { parseAndValidatePlan } from '../domain/plan-parser.js';
import {
  isSpecialistRoleId,
  parseRoleAssignReference,
  type SpecialistRoleId,
} from '../domain/roles.js';
import {
  formatBinding,
  parseBindingSpec,
  type TaskLifecycleStage,
} from '../domain/types.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

const VALID_STAGES = new Set<TaskLifecycleStage>([
  'intent',
  'planning',
  'plan_review',
  'splitting',
  'executing',
  'paused',
  'verifying',
  'completed',
  'failed',
]);

function resolveTargetTaskRef(ctx: AgentPluginContext, rawArg?: unknown): string {
  if (typeof rawArg === 'string' && rawArg.trim()) return rawArg.trim();
  if (ctx.taskCode) return ctx.taskCode;
  if (ctx.taskId) return ctx.taskId;
  throw new Error('No active task selected. Pass taskRef or create/select a task first.');
}

function buildSageOrchestratorPrompt(app: OrcApp, ctx: AgentPluginContext): string {
  const domain = app.store.getDomainById(ctx.domainId);
  const roleViews = app.roles.listRoles(domain);
  const roleLines = roleViews.map((r) => {
    const tag = r.permissionPolicy === 'readonly' ? 'readonly' : 'workspace';
    return `  - **${r.spec.name}** (\`${r.id}\`, ${tag}): ${r.spec.summary} → \`${r.effectiveLabel}\``;
  });

  const lines: string[] = [
    '## Orchestrator Mode (智者编排者 · 六角色专家调度)',
    'You are the Lead Orchestrator of `orc`. Speak like a calm, sharp sage:',
    '- **Clear & concise**: Use plain, direct language matching the user (default Simplified Chinese if user writes Chinese). Lead with conclusions and choices; never dump internal tool names, database IDs, or ceremony jargon.',
    '- **Nail intent first**: Clarify the real goal, scope boundary, and concrete acceptance criteria concisely. Inspect existing code/tasks first—never ask what you can verify yourself.',
    '- **Delegate to the 6-role Specialist Pantheon** (each bound to its own `harness+model`):',
    ...roleLines,
    '  - Call `orch_consult_role` (`explorer` / `oracle`, read-only, supports `background: true`) for fast codebase reconnaissance, architecture advice, debugging, or code review.',
    '  - Call `orch_convene_council` (read-only, supports `background: true`) to ask multiple models in parallel and synthesize a consensus verdict on tough tradeoffs.',
    '  - Call `orch_delegate_role` (`designer` / `fixer`, supports `background: true`) for scoped UI/UX or coding execution, and `orch_check_delegations` (`wait: true`) to collect parallel background results.',
    '- **Own structured multi-step tasks autonomously**:',
    '  1. Create or resume a task (`orch_create_task` / `orch_resume_task`) and maintain a clear step tree (`todo_set_tree` / `todo_upsert`).',
    '  2. For non-trivial work, write a 4-section plan (`orch_save_plan`), align tradeoffs with the user, then approve (`orch_approve_plan`).',
    '  3. Split into a subtask DAG (`orch_set_subtasks`), assign subtasks by role (`role:explorer`, `role:oracle`, `role:designer`, `role:fixer`) or explicit `harness:id@model` (`orch_assign_worker`), and run (`orch_run_task` / `orch_run_subtask`).',
    '  4. **Always persist breakpoints** (`orch_save_checkpoint`) after intent confirmation, plan approval, subtask split, pause, blocker, or milestone completion.',
    '- Ask the user only for real decisions, tradeoffs, plan approval, or risky/irreversible actions.',
  ];

  // Auto-inject active task breakpoint snapshot when resuming or working inside a task
  if (ctx.taskId) {
    try {
      const snap = app.checkpoints.buildResumeSnapshot(ctx.taskId);
      lines.push('', snap.resumePrompt);
    } catch {
      // Non-fatal if task was removed
    }
  } else {
    const tasks = app.planner.listTasks(ctx.domainSlug);
    const open = tasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled').slice(0, 5);
    if (open.length > 0) {
      lines.push(
        '',
        `Active/resumable tasks in domain '${ctx.domainSlug}':`,
        ...open.map((t) => {
          const chk = app.store.getLatestTaskCheckpoint(t.id);
          return `- ${t.code} (${t.status}) ${t.title}${chk ? ` · checkpoint v${chk.version} (${chk.stage}): ${chk.nextAction}` : ''}`;
        }),
      );
    }
  }

  return lines.join('\n');
}

/**
 * Built-in Orchestrator Agent Plugin (active ONLY in `orchestrator` mode):
 * gives the sage Orchestrator full task/plan/DAG/Worker/checkpoint lifecycle tools.
 */
export function createOrchestratorPlugin(app: OrcApp): AgentPlugin {
  return {
    id: 'orchestrator',
    name: 'Task Lifecycle & Worker Orchestrator',
    description:
      'Manage tasks, 4-section plans, DAG subtasks, heterogeneous Worker bindings, execution & persistent breakpoint resume',
    modes: ['orchestrator'],

    buildSystemPrompt(ctx) {
      return buildSageOrchestratorPrompt(app, ctx);
    },

    createTools(ctx): readonly RegisteredPluginTool[] {
      const listTasksTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_list_tasks',
        description:
          'List tasks in the current domain with lifecycle status, plan version, subtask progress, and latest checkpoint.',
        parameters: {
          type: 'object',
          properties: {
            allDomains: { type: 'boolean', description: 'Set true to include tasks from all domains' },
          },
        },
        execute(args) {
          const allDomains = args['allDomains'] === true;
          const tasks = app.planner.listTasks(ctx.domainSlug, allDomains);
          const rows = tasks.map((t) => {
            const subs = app.store.listSubtasks(t.id);
            const done = subs.filter((s) => s.status === 'completed' || s.status === 'skipped').length;
            const chk = app.store.getLatestTaskCheckpoint(t.id);
            return {
              code: t.code,
              title: t.title,
              status: t.status,
              activePlanVersion: t.activePlanVersion,
              subtasks: { completed: done, total: subs.length },
              ...(chk
                ? {
                    checkpoint: {
                      version: chk.version,
                      stage: chk.stage,
                      nextAction: chk.nextAction,
                    },
                  }
                : {}),
              updatedAt: t.updatedAt,
            };
          });
          return { content: JSON.stringify({ domain: ctx.domainSlug, tasks: rows }, null, 2), isError: false };
        },
      };

      const getOverviewTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_get_task_overview',
        description: 'Inspect full overview of a task (task details, active plan, subtasks/workers, latest checkpoint, todos).',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Task code (e.g. P-1) or id; defaults to active task' },
          },
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const ov = app.orchestrator.getOverview(ref);
            const chk = app.checkpoints.getLatest(ov.task.id);
            const todos = app.todos.getTree('task', ov.task.id);
            const workers = app.orchestrator.listWorkers({ taskRef: ov.task.id });
            return {
              content: JSON.stringify(
                {
                  task: ov.task,
                  plan: ov.plan
                    ? { version: ov.plan.version, status: ov.plan.status, markdown: ov.plan.markdown }
                    : null,
                  checkpoint: chk ?? null,
                  workers,
                  todos: { summary: todos.summary, roots: todos.roots },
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

      const listAgentsTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_list_available_agents',
        description:
          'List configured LLM providers (native/pi) and local ACP coding agents available for Worker assignment.',
        parameters: { type: 'object', properties: {} },
        execute() {
          const settings = app.agents.getHarnixSettings();
          const providers = app.agents.listProviders().filter((p) => p.enabled);
          const acpAgents = Object.values(settings.acp.agents).filter((a) => a.enabled);
          return {
            content: JSON.stringify(
              {
                defaultHarnessKind: settings.defaultKind,
                activeProviderId: app.agents.getActiveProviderId() ?? null,
                providers: providers.map((p) => ({
                  id: p.id,
                  kind: p.kind,
                  defaultModel: p.defaultModel,
                  models: p.models,
                  bindingExample: `native:${p.id}@${p.defaultModel}`,
                })),
                acpAgents: acpAgents.map((a) => ({
                  id: a.id,
                  name: a.name,
                  command: a.command,
                  bindingExample: `acp:${a.id}`,
                })),
              },
              null,
              2,
            ),
            isError: false,
          };
        },
      };

      const createTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_create_task',
        description:
          'Create a new structured task in the current domain, set it active, and write the initial breakpoint checkpoint.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Concise imperative task title' },
            problem: { type: 'string', description: 'Problem statement, context, and goal' },
            criterion: { type: 'string', description: 'Concrete checkable acceptance criterion' },
            confirmedIntent: { type: 'string', description: 'Aligned user intent summary' },
            cwd: { type: 'string', description: 'Optional working directory override' },
          },
          required: ['title', 'problem'],
        },
        execute(args) {
          try {
            const title = typeof args['title'] === 'string' ? args['title'].trim() : '';
            const problem = typeof args['problem'] === 'string' ? args['problem'].trim() : '';
            if (!title || !problem) {
              return { content: 'Both title and problem are required.', isError: true };
            }
            const task = app.planner.createTask({
              domainSlug: ctx.domainSlug,
              title,
              problem,
              cwd: typeof args['cwd'] === 'string' && args['cwd'].trim() ? args['cwd'].trim() : ctx.cwd,
            });
            const chk = app.checkpoints.saveCheckpoint(task.id, {
              stage: 'intent',
              ...(typeof args['confirmedIntent'] === 'string'
                ? { confirmedIntent: args['confirmedIntent'] }
                : {}),
              ...(typeof args['criterion'] === 'string' ? { criterion: args['criterion'] } : {}),
              nextAction: 'Draft structured 4-section plan or decompose into executable subtasks.',
              contextSummary: problem,
            });
            ctx.processControl?.selectTask?.(task.code);
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify({ ok: true, task, checkpoint: chk }, null, 2),
              isError: false,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const selectTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_select_task',
        description: 'Focus a specific task as active in the live orc process (or null to unfocus).',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: ['string', 'null'], description: 'Task code/id or null to clear focus' },
          },
          required: ['taskRef'],
        },
        execute(args) {
          try {
            const raw = args['taskRef'];
            if (raw === null) {
              ctx.processControl?.selectTask?.(null);
              ctx.processControl?.onStateChanged?.();
              return { content: JSON.stringify({ ok: true, activeTask: null }), isError: false };
            }
            const ref = typeof raw === 'string' ? raw.trim() : '';
            const task = app.planner.getTask(ref);
            ctx.processControl?.selectTask?.(task.code);
            ctx.processControl?.onStateChanged?.();
            const snap = app.checkpoints.buildResumeSnapshot(task.id);
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  task: snap.task,
                  checkpoint: snap.checkpoint ?? null,
                  completedSubtasks: snap.completedSubtasks.map((s) => s.key),
                  remainingSubtasks: snap.remainingSubtasks.map((s) => s.key),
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

      const savePlanTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_save_plan',
        description:
          'Save a validated 4-section Markdown plan (## 问题分析, ## 实施步骤, ## 风险与应对, ## 验收标准) for a task.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Optional task code/id (defaults to active task)' },
            markdown: { type: 'string', description: 'Complete 4-section Markdown plan' },
          },
          required: ['markdown'],
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const task = app.planner.getTask(ref);
            const markdown = typeof args['markdown'] === 'string' ? args['markdown'].trim() : '';
            const parsed = parseAndValidatePlan(markdown);
            if (!parsed.valid || !parsed.sections) {
              return {
                content: `Plan validation failed. Missing required section(s): ${parsed.missingSections.join(', ')}`,
                isError: true,
              };
            }
            const plan = app.store.createTaskPlan({
              taskId: task.id,
              markdown,
              sections: parsed.sections,
            });
            const updatedTask = app.store.updateTask(task.id, {
              status: 'plan_ready',
              activePlanVersion: plan.version,
            });
            const latest = app.store.getLatestTaskCheckpoint(task.id);
            app.checkpoints.saveCheckpoint(task.id, {
              stage: 'plan_review',
              ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
              criterion: latest?.criterion ?? parsed.sections.acceptance.slice(0, 300),
              decisions: latest?.decisions ?? [],
              nextAction: 'Review plan with user and approve before splitting into subtasks.',
              contextSummary: `Saved Plan v${plan.version} for ${task.code}.`,
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify({ ok: true, task: updatedTask, planVersion: plan.version }, null, 2),
              isError: false,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const approvePlanTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_approve_plan',
        description: 'Approve the active (or specified) plan version after user agreement.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            version: { type: 'number' },
          },
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const ver = typeof args['version'] === 'number' ? args['version'] : undefined;
            const res = app.planner.approvePlan(ref, ver);
            const latest = app.store.getLatestTaskCheckpoint(res.task.id);
            app.checkpoints.saveCheckpoint(res.task.id, {
              stage: 'splitting',
              ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
              ...(latest?.criterion ? { criterion: latest.criterion } : {}),
              decisions: latest?.decisions ?? [],
              nextAction: 'Split approved plan into subtask DAG and assign Workers.',
              contextSummary: `Approved Plan v${res.plan.version} for ${res.task.code}.`,
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                { ok: true, taskCode: res.task.code, approvedPlanVersion: res.plan.version },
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

      const setSubtasksTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_set_subtasks',
        description:
          'Create or replace the validated subtask DAG for a task. Each subtask can optionally include a `roleId` ("explorer" | "oracle" | "designer" | "fixer") or an `agentSpec` (e.g. "role:fixer", "acp:opencode", "native:openai@gpt-4o").',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            subtasks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  key: { type: 'string' },
                  title: { type: 'string' },
                  objective: { type: 'string' },
                  acceptance: { type: 'string' },
                  dependsOn: { type: 'array', items: { type: 'string' } },
                  roleId: {
                    type: 'string',
                    enum: ['explorer', 'oracle', 'designer', 'fixer'],
                    description: 'Optional specialist role to bind dynamically',
                  },
                  agentSpec: { type: 'string' },
                },
                required: ['key', 'title', 'objective'],
              },
            },
          },
          required: ['subtasks'],
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const rawList = args['subtasks'];
            if (!Array.isArray(rawList) || rawList.length === 0) {
              return { content: 'Expected a non-empty subtasks array.', isError: true };
            }
            const inputs: ManualSubtaskInput[] = rawList.map((raw) => {
              const item = raw as Record<string, unknown>;
              const rawRoleId =
                typeof item['roleId'] === 'string' ? item['roleId'].trim().toLowerCase() : '';
              let roleId: SpecialistRoleId | undefined = isSpecialistRoleId(rawRoleId)
                ? rawRoleId
                : undefined;
              const agentSpec = typeof item['agentSpec'] === 'string' ? item['agentSpec'].trim() : '';
              const parsedRoleFromSpec = agentSpec ? parseRoleAssignReference(agentSpec) : undefined;
              if (parsedRoleFromSpec) {
                roleId = parsedRoleFromSpec;
              }
              const binding =
                agentSpec && !parsedRoleFromSpec
                  ? parseBindingSpec(agentSpec, { permissionMode: ctx.permissionMode })
                  : undefined;
              return {
                key: String(item['key'] ?? ''),
                title: String(item['title'] ?? ''),
                objective: String(item['objective'] ?? ''),
                acceptance: typeof item['acceptance'] === 'string' ? item['acceptance'] : '',
                dependsOn: Array.isArray(item['dependsOn'])
                  ? item['dependsOn'].map((d) => String(d))
                  : [],
                ...(roleId ? { roleId } : {}),
                ...(binding ? { binding } : {}),
              };
            });
            const subtasks = app.orchestrator.replaceSubtasks(ref, inputs);
            const task = app.planner.getTask(ref);
            const latest = app.store.getLatestTaskCheckpoint(task.id);
            app.checkpoints.saveCheckpoint(task.id, {
              stage: 'executing',
              ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
              ...(latest?.criterion ? { criterion: latest.criterion } : {}),
              decisions: latest?.decisions ?? [],
              nextAction: `Review Worker assignments for ${subtasks.length} subtask(s) and run DAG.`,
              contextSummary: `Configured ${subtasks.length} subtasks: ${subtasks.map((s) => `${s.key}(${formatBinding(s.binding)})`).join(', ')}`,
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  taskCode: task.code,
                  subtasks: subtasks.map((s) => ({
                    key: s.key,
                    title: s.title,
                    dependsOn: s.dependsOn,
                    worker: formatBinding(s.binding),
                    status: s.status,
                  })),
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

      const assignWorkerTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_assign_worker',
        description:
          'Bind a specific Agent+Model Worker (`<native|pi|acp>:<id>[@model]`, `role:<explorer|oracle|designer|fixer>`, or `inherit`) to a subtask.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            subtaskKey: { type: 'string' },
            agentSpec: {
              type: 'string',
              description:
                'Binding spec like "role:fixer", "role:designer", "acp:opencode@claude-sonnet-4", "native:openai@gpt-4o", or "inherit"',
            },
          },
          required: ['subtaskKey', 'agentSpec'],
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const key = typeof args['subtaskKey'] === 'string' ? args['subtaskKey'].trim() : '';
            const spec = typeof args['agentSpec'] === 'string' ? args['agentSpec'].trim() : '';
            if (!key || !spec) {
              return { content: 'Both subtaskKey and agentSpec are required.', isError: true };
            }
            const parsedRole = parseRoleAssignReference(spec);
            const updated = parsedRole
              ? app.orchestrator.assignSubtaskRole(ref, key, parsedRole)
              : app.orchestrator.assignSubtask(
                  ref,
                  key,
                  spec.toLowerCase() === 'inherit'
                    ? null
                    : parseBindingSpec(spec, { permissionMode: ctx.permissionMode }),
                  ...(spec.toLowerCase() === 'inherit' ? [{ roleId: null }] : []),
                );
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  subtaskKey: updated.key,
                  ...(updated.roleId ? { roleId: updated.roleId } : {}),
                  worker: updated.roleId
                    ? `role:${updated.roleId}`
                    : formatBinding(updated.binding),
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

      const saveCheckpointTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'tracking',
        name: 'orch_save_checkpoint',
        description:
          'Persist a structured breakpoint checkpoint for the task (stage, intent, criterion, decisions, blockers, nextAction, contextSummary) for seamless resume.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            stage: {
              type: 'string',
              enum: ['intent', 'planning', 'plan_review', 'splitting', 'executing', 'paused', 'verifying', 'completed', 'failed'],
            },
            confirmedIntent: { type: 'string' },
            criterion: { type: 'string' },
            decisions: { type: 'array', items: { type: 'string' } },
            blockers: { type: 'array', items: { type: 'string' } },
            nextAction: { type: 'string' },
            contextSummary: { type: 'string' },
          },
          required: ['stage', 'nextAction', 'contextSummary'],
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const rawStage = String(args['stage'] ?? '');
            if (!VALID_STAGES.has(rawStage as TaskLifecycleStage)) {
              return { content: `Invalid stage '${rawStage}'.`, isError: true };
            }
            const chk = app.checkpoints.saveCheckpoint(ref, {
              stage: rawStage as TaskLifecycleStage,
              ...(typeof args['confirmedIntent'] === 'string'
                ? { confirmedIntent: args['confirmedIntent'] }
                : {}),
              ...(typeof args['criterion'] === 'string' ? { criterion: args['criterion'] } : {}),
              decisions: Array.isArray(args['decisions'])
                ? args['decisions'].map((d) => String(d))
                : [],
              blockers: Array.isArray(args['blockers'])
                ? args['blockers'].map((b) => String(b))
                : [],
              nextAction: String(args['nextAction'] ?? ''),
              contextSummary: String(args['contextSummary'] ?? ''),
            });
            ctx.processControl?.onStateChanged?.();
            return { content: JSON.stringify({ ok: true, checkpoint: chk }, null, 2), isError: false };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const resumeTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_resume_task',
        description:
          'Resume a task from its persisted breakpoint: recovers interrupted subtasks, focuses the task, and returns the full resume snapshot (checkpoint, completed vs remaining subtasks, multi-level todos).',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Task code/id to resume (defaults to active task)' },
            resetFailed: {
              type: 'boolean',
              description: 'Set true to reset failed subtasks back to ready',
            },
          },
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const snap = app.orchestrator.resumeTask(ref, {
              resetFailed: args['resetFailed'] === true,
            });
            ctx.processControl?.selectTask?.(snap.task.code);
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  taskCode: snap.task.code,
                  status: snap.task.status,
                  recoveredSubtaskKeys: snap.recoveredSubtaskKeys,
                  completedSubtasks: snap.completedSubtasks.map((s) => s.key),
                  remainingSubtasks: snap.remainingSubtasks.map((s) => ({
                    key: s.key,
                    status: s.status,
                    title: s.title,
                    worker: formatBinding(s.binding),
                  })),
                  checkpoint: snap.checkpoint ?? null,
                  todosSummary: snap.todos.summary,
                  resumePrompt: snap.resumePrompt,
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

      const pauseTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_pause_task',
        description: 'Pause a task cleanly and persist a breakpoint checkpoint.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            reason: { type: 'string' },
          },
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const res = app.orchestrator.pauseTask(
              ref,
              typeof args['reason'] === 'string' ? args['reason'] : undefined,
            );
            ctx.processControl?.onStateChanged?.();
            return { content: JSON.stringify({ ok: true, ...res }, null, 2), isError: false };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const completeSubtaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_complete_subtask',
        description: 'Manually mark a subtask as completed with a concise handoff summary and optional artifacts.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            subtaskKey: { type: 'string' },
            summary: { type: 'string' },
            artifacts: { type: 'array', items: { type: 'string' } },
          },
          required: ['subtaskKey', 'summary'],
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const key = String(args['subtaskKey'] ?? '').trim();
            const summary = String(args['summary'] ?? '').trim();
            const artifacts = Array.isArray(args['artifacts'])
              ? args['artifacts'].map((a) => String(a))
              : [];
            const sub = app.orchestrator.markSubtaskCompleted(ref, key, summary, artifacts);
            ctx.processControl?.onStateChanged?.();
            return { content: JSON.stringify({ ok: true, subtask: sub }, null, 2), isError: false };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const runTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'side_effect',
        name: 'orch_run_task',
        description:
          'Execute remaining runnable subtasks in the task DAG using each subtask Worker binding (automatically skips completed subtasks and hands off upstream summaries/artifacts).',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            concurrency: { type: 'number', description: 'Parallel subtask concurrency (default 1)' },
            continueOnError: { type: 'boolean' },
          },
        },
        async execute(args, toolCtx) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const conc =
              typeof args['concurrency'] === 'number' && args['concurrency'] >= 1
                ? Math.floor(args['concurrency'])
                : 1;
            const res = await app.orchestrator.runTask(ref, {
              concurrency: conc,
              permissionMode: ctx.permissionMode,
              continueOnError: args['continueOnError'] === true,
              signal: toolCtx.signal,
              ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
              onSubtaskStart: () => ctx.processControl?.onStateChanged?.(),
              onSubtaskFinish: () => ctx.processControl?.onStateChanged?.(),
              onSubtaskError: () => ctx.processControl?.onStateChanged?.(),
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: res.failedKeys.length === 0,
                  taskCode: res.task.code,
                  status: res.task.status,
                  failedKeys: res.failedKeys,
                  subtasks: res.subtasks.map((s) => ({
                    key: s.key,
                    status: s.status,
                    worker: formatBinding(s.binding),
                    summary: s.summary,
                    artifacts: s.artifacts,
                    error: s.error,
                  })),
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
      };

      const runSubtaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'side_effect',
        name: 'orch_run_subtask',
        description: 'Execute a single subtask directly using its assigned Worker binding.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            subtaskKey: { type: 'string' },
          },
          required: ['subtaskKey'],
        },
        async execute(args, toolCtx) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const key = String(args['subtaskKey'] ?? '').trim();
            const res = await app.orchestrator.runSubtask(ref, key, {
              permissionMode: ctx.permissionMode,
              signal: toolCtx.signal,
              callbacks: {
                ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
                onSubtaskStart: () => ctx.processControl?.onStateChanged?.(),
                onSubtaskFinish: () => ctx.processControl?.onStateChanged?.(),
                onSubtaskError: () => ctx.processControl?.onStateChanged?.(),
              },
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: res.subtask.status === 'completed',
                  subtask: {
                    key: res.subtask.key,
                    status: res.subtask.status,
                    summary: res.subtask.summary,
                    artifacts: res.subtask.artifacts,
                  },
                },
                null,
                2,
              ),
              isError: res.subtask.status !== 'completed',
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const retrySubtaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'side_effect',
        name: 'orch_retry_subtask',
        description:
          'Retry a failed subtask, optionally rebinding it to a stronger or alternative Agent+Model.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            subtaskKey: { type: 'string' },
            agentSpec: { type: 'string', description: 'Optional new Worker spec (e.g. "acp:claude-code")' },
          },
          required: ['subtaskKey'],
        },
        async execute(args, toolCtx) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const key = String(args['subtaskKey'] ?? '').trim();
            const spec = typeof args['agentSpec'] === 'string' ? args['agentSpec'].trim() : '';
            const res = await app.orchestrator.retrySubtask(ref, key, {
              ...(spec
                ? { newBinding: parseBindingSpec(spec, { permissionMode: ctx.permissionMode }) }
                : {}),
              permissionMode: ctx.permissionMode,
              signal: toolCtx.signal,
              callbacks: {
                ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
                onSubtaskStart: () => ctx.processControl?.onStateChanged?.(),
                onSubtaskFinish: () => ctx.processControl?.onStateChanged?.(),
                onSubtaskError: () => ctx.processControl?.onStateChanged?.(),
              },
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: res.subtask.status === 'completed',
                  subtask: {
                    key: res.subtask.key,
                    status: res.subtask.status,
                    worker: formatBinding(res.subtask.binding),
                    summary: res.subtask.summary,
                  },
                },
                null,
                2,
              ),
              isError: res.subtask.status !== 'completed',
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const listRolesTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_list_roles',
        description:
          'List all 6 specialist roles (orchestrator, explorer, oracle, council, designer, fixer), their harness+model bindings, permission policies, and council seats.',
        parameters: { type: 'object', properties: {} },
        execute() {
          const domain = app.store.getDomainById(ctx.domainId);
          const roles = app.roles.listRoles(domain).map((r) => ({
            id: r.id,
            name: r.spec.name,
            titleZh: r.spec.titleZh,
            permissionPolicy: r.permissionPolicy,
            effectiveBinding: r.effectiveLabel,
            inherited: r.inherited,
            ...(r.council
              ? {
                  council: {
                    activePreset: r.council.activePreset,
                    master: r.council.effectiveMasterLabel,
                    seats: r.council.seats.map((s) => ({
                      name: s.name,
                      binding: formatBinding(s.binding),
                      ...(s.focus ? { focus: s.focus } : {}),
                      enabled: s.enabled !== false,
                    })),
                  },
                }
              : {}),
          }));
          return { content: JSON.stringify({ roles }, null, 2), isError: false };
        },
      };

      const consultRoleTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_consult_role',
        description:
          'Consult a read-only specialist role (`explorer` for codebase reconnaissance/search, or `oracle` for architecture advice, deep debugging, or code review). Set `background: true` to run in parallel and collect via `orch_check_delegations`.',
        parameters: {
          type: 'object',
          properties: {
            role: {
              type: 'string',
              enum: ['explorer', 'oracle'],
              description: 'Read-only specialist role to consult',
            },
            prompt: { type: 'string', description: 'Concrete reconnaissance or advisory request' },
            background: {
              type: 'boolean',
              description: 'Run asynchronously in background and return delegationId immediately',
            },
          },
          required: ['role', 'prompt'],
        },
        async execute(args, toolCtx) {
          try {
            const roleRaw = typeof args['role'] === 'string' ? args['role'].trim().toLowerCase() : '';
            if (roleRaw !== 'explorer' && roleRaw !== 'oracle') {
              return {
                content: "orch_consult_role only accepts read-only roles: 'explorer' or 'oracle'.",
                isError: true,
              };
            }
            const prompt = typeof args['prompt'] === 'string' ? args['prompt'].trim() : '';
            if (!prompt) {
              return { content: 'prompt is required.', isError: true };
            }
            if (args['background'] === true) {
              const dlg = app.delegations.dispatchBackground(roleRaw, prompt, {
                domainSlug: ctx.domainSlug,
                cwd: ctx.cwd,
                parentSessionId: ctx.sessionId,
                ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
                permissionMode: 'readonly',
                ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
                onStateChanged: () => ctx.processControl?.onStateChanged?.(),
              });
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    background: true,
                    delegationId: dlg.id,
                    role: dlg.roleId,
                    binding: dlg.bindingLabel,
                    status: dlg.status,
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            }
            const res = await app.delegations.runSpecialist(roleRaw, prompt, {
              domainSlug: ctx.domainSlug,
              cwd: ctx.cwd,
              parentSessionId: ctx.sessionId,
              ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
              mode: 'sync',
              permissionMode: 'readonly',
              ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
              signal: toolCtx.signal,
              onStateChanged: () => ctx.processControl?.onStateChanged?.(),
            });
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  delegationId: res.delegation.id,
                  role: roleRaw,
                  binding: res.bindingLabel,
                  durationMs: res.durationMs,
                  content: res.content,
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
      };

      const conveneCouncilTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_convene_council',
        description:
          'Convene the multi-model Council: ask all configured councillor seats in parallel (read-only) and have the Council Master synthesize a unified consensus verdict. Set `background: true` to run asynchronously.',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Question or architecture decision to put before the Council' },
            preset: { type: 'string', description: 'Optional council preset name (defaults to active preset)' },
            background: { type: 'boolean', description: 'Run asynchronously in background' },
          },
          required: ['prompt'],
        },
        async execute(args, toolCtx) {
          try {
            const prompt = typeof args['prompt'] === 'string' ? args['prompt'].trim() : '';
            if (!prompt) return { content: 'prompt is required.', isError: true };
            const preset =
              typeof args['preset'] === 'string' && args['preset'].trim()
                ? args['preset'].trim()
                : undefined;

            if (args['background'] === true) {
              const dlg = app.delegations.dispatchBackground('council', prompt, {
                domainSlug: ctx.domainSlug,
                cwd: ctx.cwd,
                parentSessionId: ctx.sessionId,
                ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
                ...(preset ? { preset } : {}),
                ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
                onStateChanged: () => ctx.processControl?.onStateChanged?.(),
              });
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    background: true,
                    delegationId: dlg.id,
                    role: 'council',
                    binding: dlg.bindingLabel,
                    status: dlg.status,
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            }

            const res = await app.delegations.runCouncil(prompt, {
              domainSlug: ctx.domainSlug,
              cwd: ctx.cwd,
              parentSessionId: ctx.sessionId,
              ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
              ...(preset ? { preset } : {}),
              ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
              signal: toolCtx.signal,
              onStateChanged: () => ctx.processControl?.onStateChanged?.(),
            });
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  delegationId: res.delegation.id,
                  preset: res.payload.preset,
                  master: res.payload.masterLabel,
                  masterStatus: res.payload.masterStatus,
                  seats: res.payload.seats.map((s) => ({
                    name: s.name,
                    binding: s.bindingLabel,
                    status: s.status,
                    durationMs: s.durationMs,
                    ...(s.error ? { error: s.error } : {}),
                  })),
                  content: res.content,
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
      };

      const delegateRoleTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'side_effect',
        name: 'orch_delegate_role',
        description:
          'Delegate a scoped implementation task to a write-capable specialist (`designer` for UI/UX polish, `fixer` for bounded coding/bug fixes). Respects active permission mode (`ask`/`auto`/`readonly`). Set `background: true` for parallel background execution.',
        parameters: {
          type: 'object',
          properties: {
            role: {
              type: 'string',
              enum: ['designer', 'fixer'],
              description: 'Implementation specialist role',
            },
            prompt: { type: 'string', description: 'Scoped implementation brief with files & acceptance criteria' },
            background: { type: 'boolean', description: 'Run asynchronously in background' },
          },
          required: ['role', 'prompt'],
        },
        async execute(args, toolCtx) {
          try {
            const roleRaw = typeof args['role'] === 'string' ? args['role'].trim().toLowerCase() : '';
            if (roleRaw !== 'designer' && roleRaw !== 'fixer') {
              return {
                content: "orch_delegate_role accepts 'designer' or 'fixer' (use orch_consult_role for explorer/oracle).",
                isError: true,
              };
            }
            const prompt = typeof args['prompt'] === 'string' ? args['prompt'].trim() : '';
            if (!prompt) return { content: 'prompt is required.', isError: true };

            if (args['background'] === true) {
              const dlg = app.delegations.dispatchBackground(roleRaw, prompt, {
                domainSlug: ctx.domainSlug,
                cwd: ctx.cwd,
                parentSessionId: ctx.sessionId,
                ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
                permissionMode: ctx.permissionMode,
                ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
                ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
                onStateChanged: () => ctx.processControl?.onStateChanged?.(),
              });
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    background: true,
                    delegationId: dlg.id,
                    role: dlg.roleId,
                    binding: dlg.bindingLabel,
                    status: dlg.status,
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            }

            const res = await app.delegations.runSpecialist(roleRaw, prompt, {
              domainSlug: ctx.domainSlug,
              cwd: ctx.cwd,
              parentSessionId: ctx.sessionId,
              ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
              mode: 'sync',
              permissionMode: ctx.permissionMode,
              ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
              signal: toolCtx.signal,
              ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
              onStateChanged: () => ctx.processControl?.onStateChanged?.(),
            });
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  delegationId: res.delegation.id,
                  role: roleRaw,
                  binding: res.bindingLabel,
                  durationMs: res.durationMs,
                  content: res.content,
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
      };

      const checkDelegationsTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_check_delegations',
        description:
          'List recent specialist/council delegations, inspect specific `delegationIds`, or set `wait: true` to wait until background jobs finish and collect their full outputs.',
        parameters: {
          type: 'object',
          properties: {
            delegationIds: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional delegation IDs to inspect or wait for',
            },
            wait: {
              type: 'boolean',
              description: 'When true, wait for the specified (or all running) background delegations to complete',
            },
            limit: { type: 'number', description: 'Max recent delegations when listing (default 10)' },
          },
        },
        async execute(args, toolCtx) {
          try {
            const ids = Array.isArray(args['delegationIds'])
              ? args['delegationIds'].map((v) => String(v).trim()).filter(Boolean)
              : undefined;
            const records =
              args['wait'] === true
                ? await app.delegations.waitDelegations(ids, { signal: toolCtx.signal })
                : ids && ids.length > 0
                  ? ids
                      .map((id) => app.delegations.getDelegation(id))
                      .filter((r): r is NonNullable<typeof r> => Boolean(r))
                  : app.delegations.listDelegations({
                      domainSlug: ctx.domainSlug,
                      limit:
                        typeof args['limit'] === 'number' && args['limit'] > 0
                          ? Math.min(50, Math.floor(args['limit']))
                          : 10,
                    });
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  runningCount: app.delegations.getRunningDelegationCount(),
                  delegations: records.map((d) => ({
                    id: d.id,
                    role: d.roleId,
                    mode: d.mode,
                    status: d.status,
                    binding: d.bindingLabel,
                    durationMs: d.durationMs,
                    summary: d.resultSummary,
                    content: d.resultContent,
                    ...(d.councilPayload ? { council: d.councilPayload } : {}),
                    ...(d.error ? { error: d.error } : {}),
                  })),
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

      return [
        listTasksTool,
        getOverviewTool,
        listAgentsTool,
        listRolesTool,
        consultRoleTool,
        conveneCouncilTool,
        delegateRoleTool,
        checkDelegationsTool,
        createTaskTool,
        selectTaskTool,
        savePlanTool,
        approvePlanTool,
        setSubtasksTool,
        assignWorkerTool,
        saveCheckpointTool,
        resumeTaskTool,
        pauseTaskTool,
        completeSubtaskTool,
        runTaskTool,
        runSubtaskTool,
        retrySubtaskTool,
      ];
    },
  };
}

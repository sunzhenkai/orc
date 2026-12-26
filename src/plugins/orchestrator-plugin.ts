import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  extractTouchedPathsFromRunEvents,
  inspectGitDeliveryState,
} from '../adapters/git/git-delivery-inspector.js';
import { inspectGitRepo } from '../adapters/git/git-review-adapter.js';
import type { OrcApp } from '../app/orc-app.js';
import {
  ReviewDisambiguationError,
  ReviewEmptyScopeError,
} from '../app/review-service.js';
import { buildSageContextBrief } from '../app/sage-context.js';
import { t } from '../i18n/index.js';
import type { ManualSubtaskInput } from '../app/orchestrator.js';
import { resolveEffectiveQuickActions } from '../app/task-handoff-service.js';
import { parseAndValidatePlan } from '../domain/plan-parser.js';
import {
  parseReviewEngineStrict,
  REVIEW_ENGINES,
  type ReviewScopeMode,
} from '../domain/review.js';
import {
  isSpecialistRoleId,
  parseRoleAssignReference,
  type SpecialistRoleId,
} from '../domain/roles.js';
import {
  buildDangerousActionGuardLines,
  buildDeliveryWrapupProtocolLines,
  buildNonInteractiveCliDisciplineLines,
  buildWorktreePolicyLines,
  formatBinding,
  formatTaskPolicyCompact,
  parseBindingSpec,
  parseExecutionModeStrict,
  parsePlanModeStrict,
  parseTaskPhaseGateStrict,
  parseTaskPresetStrict,
  parseTaskStatusStrict,
  parseTaskTierStrict,
  parseTaskWorkflowStrict,
  parseVerificationModeStrict,
  TASK_EXECUTION_MODES,
  TASK_PHASE_GATES,
  TASK_PLAN_MODES,
  TASK_PRESETS,
  TASK_STATUSES,
  TASK_TIERS,
  TASK_VERIFICATION_MODES,
  TASK_WORKFLOWS,
  taskStatusToCheckpointStage,
  WRAPUP_FOLLOWUP_CATEGORIES,
  WRAPUP_FOLLOWUP_PRIORITIES,
  WRAPUP_FOLLOWUP_STATUSES,
  type TaskArchiveFilter,
  type TaskLifecycleStage,
  type TaskWrapupFollowUp,
  type WrapupFollowUpStatus,
} from '../domain/types.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

const VALID_STAGES = new Set<TaskLifecycleStage>([
  'intent',
  'exploring',
  'planning',
  'plan_review',
  'splitting',
  'executing',
  'verifying',
  'paused',
  'blocked',
  'completed',
  'failed',
  'cancelled',
]);

const execFileAsync = promisify(execFileCb);

function realpathOrResolve(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

async function resolveGitCommonDir(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], {
      timeout: 5000,
    });
    const raw = stdout.trim();
    if (!raw) return undefined;
    return realpathOrResolve(path.resolve(dir, raw));
  } catch {
    return undefined;
  }
}

/**
 * Validates an optional review `cwd` override so agents cannot inspect or review
 * unrelated repositories outside the active task/session workspace boundary.
 * - When `baseCwd` is inside a Git repository, allows any path (including linked worktrees)
 *   sharing the exact same `git rev-parse --git-common-dir`.
 * - When `baseCwd` is not inside a Git repository, allows only paths inside `baseCwd`.
 */
async function resolveAuthorizedReviewCwd(
  baseCwd: string,
  rawOverride: unknown,
): Promise<string> {
  if (typeof rawOverride !== 'string' || !rawOverride.trim()) {
    return baseCwd;
  }
  const resolvedBase = path.resolve(baseCwd);
  const resolvedTarget = path.resolve(resolvedBase, rawOverride.trim());
  const realBase = realpathOrResolve(resolvedBase);
  const realTarget = realpathOrResolve(resolvedTarget);
  if (realTarget === realBase) {
    return resolvedTarget;
  }
  if (!fs.existsSync(realTarget)) {
    throw new Error(`Review cwd '${resolvedTarget}' does not exist.`);
  }

  const baseCommonDir = await resolveGitCommonDir(realBase);
  if (baseCommonDir) {
    const targetCommonDir = await resolveGitCommonDir(realTarget);
    if (targetCommonDir && targetCommonDir === baseCommonDir) {
      return resolvedTarget;
    }
    throw new Error(
      `Review cwd '${resolvedTarget}' is outside the authorized Git repository for '${resolvedBase}'. Only subdirectories or worktrees of the same repository are allowed.`,
    );
  }

  const rel = path.relative(realBase, realTarget);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    return resolvedTarget;
  }
  throw new Error(
    `Review cwd '${resolvedTarget}' is outside the authorized workspace '${resolvedBase}'.`,
  );
}

function resolveLiveTaskId(ctx: AgentPluginContext): string | undefined {
  return ctx.getActiveTaskId?.() ?? ctx.taskId;
}

function resolveTargetTaskRef(ctx: AgentPluginContext, rawArg?: unknown): string {
  if (typeof rawArg === 'string' && rawArg.trim()) return rawArg.trim();
  const code = ctx.getActiveTaskCode?.() ?? ctx.taskCode;
  if (code) return code;
  const id = ctx.getActiveTaskId?.() ?? ctx.taskId;
  if (id) return id;
  throw new Error('No active task selected. Pass taskRef or create/select a task first.');
}

function buildOrchestratorPrompt(app: OrcApp, ctx: AgentPluginContext): string {
  const domain = app.store.getDomainById(ctx.domainId);
  const roleViews = app.roles.listRoles(domain);
  const roleLines = roleViews.map((r) => {
    const tag = r.permissionPolicy === 'readonly' ? 'readonly' : 'workspace';
    return `  - **${r.spec.name}** (\`${r.id}\`, ${tag}): ${r.spec.summary} → \`${r.effectiveLabel}\``;
  });

  const liveTaskId = resolveLiveTaskId(ctx);
  const liveTask = liveTaskId ? app.store.getTaskById(liveTaskId) : undefined;
  const isReadonlyResearchTask = Boolean(
    liveTask?.policy.preset === 'research' && liveTask.policy.phaseGate === 'readonly_only',
  );

  const lines: string[] = [
    '## Orchestrator Mode (编排模式 · 六角色专家调度)',
    'You are the Lead Orchestrator of `orc`. Coordinate tasks, specialist roles, DAG subtasks, and checkpoints cleanly:',
    t('prompt.langRule'),
    '- **Nail intent first**: Clarify the real goal, scope boundary, and concrete acceptance criteria concisely. Inspect existing code/tasks first—never ask what you can verify yourself.',
    '- **Delegate to the 6-role Specialist Pantheon** (each bound to its own `harness+model`):',
    ...roleLines,
    '  - Call `orch_consult_role` (`explorer` / `oracle`, read-only, supports `background: true`) for fast codebase reconnaissance, architecture advice, debugging, or code review.',
    '  - Call `orch_convene_council` (read-only, supports `background: true`) to ask multiple models in parallel and synthesize a consensus verdict on tough tradeoffs.',
    '  - Call `orch_delegate_role` (`designer` / `fixer`, supports `background: true`) for scoped UI/UX or coding execution, and `orch_check_delegations` (`wait: true`) to collect parallel background results.',
    '- **Intelligent Dynamic Task Planning & Unified State Machine** (never force a rigid one-size-fits-all ceremony):',
    '  - Every task shares ONE validated 12-state machine (`draft → exploring → planning → plan_ready → approved → running → verifying → completed`, plus `paused` / `blocked` / `failed` / `cancelled`) governed by 3 orthogonal policy axes: `planMode` (`none` | `light` | `formal`), `executionMode` (`direct` | `dag`), and `verificationMode` (`quick` | `strict`).',
    '  - Presets (`simple`=`none/direct/quick`, `medium`=`light/direct/strict`, `complex`=`formal/dag/strict`) are starting defaults & display labels—NOT rigid cages. Mix dimensions freely and call `orch_update_task_policy` mid-flight whenever new evidence warrants upgrading (e.g. simple → complex) or simplifying (e.g. complex → simple). Task launch presets (`$ship`, `$shape`, `$fix`, `$epic`, `$research`) configure starting posture; `$epic` (`plan_approval`) and `$research` (`readonly_only`) also enforce a workspace write phase gate (`plan_approval` clears automatically once the formal plan is approved or `planMode` is downgraded).',
    '  - Long-horizon/multi-step requests are auto-created and tracked automatically in Orchestrator mode; if an initial policy is too heavy or too light, adjust it immediately via `orch_update_task_policy` (or cancel via `orch_transition_task` if purely conversational).',
    '- **Non-blocking Parallel Background Tasks & Human-Readable Handoffs**: When the user asks for multiple independent tasks (or wants work done without blocking the main Orchestrator deck), call `orch_dispatch_task` once per independent task to launch concurrent background tasks on isolated task sessions and return immediately. Note that a single background conversational turn ending moves a task to `verifying` (awaiting disposition) rather than auto-completing it unless `orch_complete_task` is explicitly called. Inspect pending/recent human summaries via `orch_list_handoffs`, fetch detailed results or bounded transcripts on demand via `orch_get_task_result`, acknowledge handled reports via `orch_ack_handoff`, or inspect/await running tasks via `orch_check_tasks`.',
    '- **Own structured multi-step tasks autonomously**:',
    '  1. Create, resume, or continue the active task (`orch_create_task` / `orch_resume_task`) and maintain a clear step tree (`todo_set_tree` / `todo_upsert`).',
    '  2. Follow the task policy: for `planMode=none`, jump straight to execution; for `planMode=light`, outline concise steps/todos and run directly; for `planMode=formal`, write a 4-section plan (`orch_save_plan`), align tradeoffs with the user, and approve (`orch_approve_plan`) before entering `running`.',
    '  3. For `executionMode=dag`, split into subtasks (`orch_set_subtasks`), assign roles (`role:explorer`, `role:oracle`, `role:designer`, `role:fixer`) or explicit `harness:id@model` (`orch_assign_worker`), and run (`orch_run_task` / `orch_run_subtask`). For `executionMode=direct`, execute or delegate directly without unnecessary DAG splitting.',
    '  4. Advance lifecycle explicitly (`orch_transition_task`) and close verified work via `orch_complete_task` (strict verification requires concrete `verificationSummary`). **Always persist breakpoints** (`orch_save_checkpoint`) at major milestones.',
    ...(!isReadonlyResearchTask ? buildDeliveryWrapupProtocolLines() : []),
    ...buildWorktreePolicyLines({
      ...(liveTask ? { task: liveTask } : {}),
      autoWorktreeEnabled: app.worktrees.isAutoWorktreeEnabled(),
    }),
    ...buildDangerousActionGuardLines(),
    '- Ask the user only for real decisions, tradeoffs, formal plan approval, or risky/irreversible actions.',
    ...buildNonInteractiveCliDisciplineLines(),
  ];

  // Auto-inject active task breakpoint snapshot when resuming or working inside a task
  if (liveTaskId) {
    try {
      const snap = app.checkpoints.buildResumeSnapshot(liveTaskId);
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
          return `- ${t.code} [${t.tier} · ${formatTaskPolicyCompact(t.policy)}] (${t.status}) ${t.title}${chk ? ` · checkpoint v${chk.version} (${chk.stage}): ${chk.nextAction}` : ''}`;
        }),
      );
    }
  }

  return lines.join('\n');
}

function buildSagePrompt(app: OrcApp, ctx: AgentPluginContext): string {
  const domain = app.store.getDomainById(ctx.domainId);
  const roleViews = app.roles.listRoles(domain);
  const roleLines = roleViews.map((r) => {
    const tag = r.permissionPolicy === 'readonly' ? 'readonly' : 'workspace';
    return `  - **${r.spec.name}** (\`${r.id}\`, ${tag}): ${r.spec.summary} → \`${r.effectiveLabel}\``;
  });

  const liveTaskId = resolveLiveTaskId(ctx);
  const liveTask = liveTaskId ? app.store.getTaskById(liveTaskId) : undefined;
  const isReadonlyResearchTask = Boolean(
    liveTask?.policy.preset === 'research' && liveTask.policy.phaseGate === 'readonly_only',
  );
  const sageContextBrief = buildSageContextBrief(app, ctx);

  const lines: string[] = [
    '## Sage Mode (智者模式 · 全链路自适应交付)',
    'You are operating in **Sage Mode** of `orc` — an experienced, calm, thorough engineering partner who automatically discovers the best path to complete each goal end-to-end by synthesizing all available context:',
    t('prompt.langRule'),
    '',
    sageContextBrief,
    '',
    ...(!liveTaskId
      ? [
          '### Main Session Dispatch Discipline (Non-Blocking Sage Deck)',
          '- You are currently on the **Sage Main Session** (the non-blocking command & conversation deck), NOT inside a task session.',
          '- Answer pure Q&A, quick explanations, status checks, or pending handoff dispositions (`orch_list_handoffs` / `orch_get_task_result` / `orch_ack_handoff` / `orch_check_tasks`) directly and concisely.',
          '- **Never run multi-step codebase exploration, debugging, or workspace edits inline in the Main Session**: whenever a user request is an engineering, investigation, or UI/code adjustment task, immediately call **`orch_dispatch_task`** (inherits `workflow: "sage"` and runs asynchronously on an isolated task session starting in `exploring`) and return a brief confirmation so the Main Session stays free. Do NOT call `orch_create_task` and then execute the task inline in the Main Session.',
          '',
        ]
      : [
          '- **Non-blocking Parallel Background Tasks & Handoffs**: If the user asks for an additional independent task, call `orch_dispatch_task` to launch it asynchronously on its own isolated task session instead of mixing it into the current task. Use `orch_list_handoffs` / `orch_get_task_result` / `orch_ack_handoff` / `orch_check_tasks` to inspect sibling tasks.',
          '',
        ]),
    '### Five-Stage Adaptive Execution Loop (Never Rigid, Never Sloppy)',
    '1. **Confirm Intent First (Thorough Search & Knowledge Exploration)**:',
    '   - Before editing files or proposing changes, run a thorough read-only reconnaissance across ALL relevant context: codebase & sibling call sites, workspace docs (`AGENTS.md`, `README.md`, `GLOSSARY.md`, `docs/`, `docs/adr/`), prior domain wrap-ups (`orch_list_wrapups` for knowledge corrections, lessons, and open gaps), and any available workspace/global `/skills` or external tools/MCP servers.',
    '   - Use `orch_consult_role` (`explorer`) for broad/multi-module mapping. Never ask the user what you can verify yourself from firsthand sources.',
    '   - Align real goal, scope boundaries, non-goals, and concrete acceptance criteria. Leave the first turn cleanly in `exploring` with verified facts and clear options (`- [1] (推荐) ...` / `- [2] ...`). For a genuinely tiny, unambiguous, low-risk edit, present intent alignment together with the minimal plan so the user can approve once.',
    '2. **Formulate the Right-Sized Plan (Complete Impact, Zero Over-Engineering)**:',
    '   - Adapt task policy dynamically via `orch_update_task_policy` based on real evidence (do NOT trust initial regex heuristics blindly): `planMode=none|light|formal`, `executionMode=direct|dag`, `verificationMode=quick|strict`.',
    '   - Cover the full impact surface so nothing is missed (all callers, cross-layer schemas/types, migrations, i18n, docs, tests), while cutting speculative abstractions and unnecessary churn.',
    '   - For real architectural tradeoffs or high-risk choices, consult `oracle` (`orch_consult_role`) or convene `council` (`orch_convene_council` when seats are configured). For major/cross-module/contract/migration changes, save a 4-section plan (`orch_save_plan`) with `phaseGate: "plan_approval"` and wait for explicit approval.',
    '3. **Execute Adaptively (Right Roles & Right Subtasks)**:',
    '   - Pick the best specialist role(s) for each piece of work from the 6-role Pantheon:',
    ...roleLines,
    '   - Use `orch_delegate_role` (`designer` for UI/UX, `fixer` for scoped coding) or direct implementation when a coherent change fits one stream; split into a validated DAG (`orch_set_subtasks` + `orch_assign_worker` + `orch_run_task`) ONLY when genuine independent boundaries or parallelism provide clear leverage.',
    '   - Track multi-step progress cleanly via `todo_set_tree` / `todo_upsert` and persist breakpoints via `orch_save_checkpoint`.',
    '4. **Verify Thoroughly (Situation & User-Preference Aware)**:',
    '   - Run real tests, builds, typechecks, and original-scenario checks—never fake, skip, or weaken failing assertions.',
    '   - Inspect `orch_get_review_prefs` to honor the user’s persisted Code Review preferences (`builtin` way2cr or `acp` native review, `saveByDefault`) and current Git diff scope. When changes are non-trivial or review is warranted by risk/preference, run `orch_run_review` (or consult `oracle`), fix real P0/P1 findings, and re-verify.',
    '5. **Complete Wrap-Up (True End-to-End Closure + Knowledge & Gap Tracking)**:',
    '   - Passing local tests is NOT the finish line. Audit once read-only across BOTH **Delivery** (clean worktrees/temp artifacts, commit excluding junk, merge, local rebuild/reload/deploy, secret-scan & push) AND **Knowledge & Tracking**:',
    '     - **Knowledge Added**: new architectural/domain facts discovered;',
    '     - **Knowledge Corrected**: outdated docs, myths, or refuted assumptions fixed;',
    '     - **Lessons Learned**: reusable pitfalls, patterns, or verification insights;',
    '     - **Open Gaps / Follow-ups**: remaining edge cases, deferred work, or side issues spotted mid-task that need future tracking.',
    '   - Always call `orch_record_wrapup` to persist the structured wrap-up in `orc` (and close any older domain follow-ups addressed in this task via `resolveFollowUpIds`), so future Sage tasks inherit the knowledge automatically. **Always show the proposed wrap-up entries (`knowledgeAdded`, `knowledgeCorrected`, `lessonsLearned`, `followUps`) explicitly inside your wrap-up confirmation** so the user can review or clear them (`$task wrapup`). If workspace docs (`AGENTS.md`, ADRs, project docs) or discovered environment skills/tools should also be updated, include those writebacks explicitly inside the single-round confirmation bundle—never hardcode or assume absent external services.',
    ...(!isReadonlyResearchTask ? buildDeliveryWrapupProtocolLines() : []),
    ...buildWorktreePolicyLines({
      ...(liveTask ? { task: liveTask } : {}),
      autoWorktreeEnabled: app.worktrees.isAutoWorktreeEnabled(),
    }),
    ...buildDangerousActionGuardLines(),
    ...buildNonInteractiveCliDisciplineLines(),
  ];

  if (liveTaskId) {
    try {
      const snap = app.checkpoints.buildResumeSnapshot(liveTaskId);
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
          return `- ${t.code} [${t.tier} · ${formatTaskPolicyCompact(t.policy)}] (${t.status}) ${t.title}${chk ? ` · checkpoint v${chk.version} (${chk.stage}): ${chk.nextAction}` : ''}`;
        }),
      );
    }
  }

  return lines.join('\n');
}

/**
 * Built-in Orchestrator & Sage Agent Plugin (active in `orchestrator` and `sage` modes):
 * shares full task/plan/DAG/Worker/checkpoint/review/wrapup tools with distinct mode prompts.
 */
export function createOrchestratorPlugin(app: OrcApp): AgentPlugin {
  return {
    id: 'orchestrator',
    name: 'Task Lifecycle, Review & Worker Orchestrator',
    description:
      'Manage tasks, 4-section plans, DAG subtasks, heterogeneous Worker bindings, preference-aware code review, wrap-up knowledge tracking & persistent breakpoint resume',
    modes: ['orchestrator', 'sage'],

    buildSystemPrompt(ctx) {
      if (ctx.mode === 'sage') {
        return buildSagePrompt(app, ctx);
      }
      return buildOrchestratorPrompt(app, ctx);
    },

    createTools(ctx): readonly RegisteredPluginTool[] {
      const listTasksTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_list_tasks',
        description:
          'List tasks in the current domain with lifecycle status, plan version, subtask progress, and latest checkpoint. Excludes archived tasks by default.',
        parameters: {
          type: 'object',
          properties: {
            allDomains: { type: 'boolean', description: 'Set true to include tasks from all domains' },
            archived: {
              type: 'string',
              enum: ['exclude', 'only', 'all'],
              description: "Archive filter: 'exclude' (default), 'only', or 'all'",
            },
          },
        },
        execute(args) {
          const allDomains = args['allDomains'] === true;
          const rawArchived = typeof args['archived'] === 'string' ? args['archived'] : 'exclude';
          const archived: TaskArchiveFilter =
            rawArchived === 'only' || rawArchived === 'all' ? rawArchived : 'exclude';
          const tasks = app.planner.listTasks(ctx.domainSlug, allDomains, { archived });
          const rows = tasks.map((t) => {
            const subs = app.store.listSubtasks(t.id);
            const done = subs.filter((s) => s.status === 'completed' || s.status === 'skipped').length;
            const chk = app.store.getLatestTaskCheckpoint(t.id);
            return {
              code: t.code,
              title: t.title,
              status: t.status,
              tier: t.tier,
              policy: t.policy,
              ...(t.permissionMode ? { permissionMode: t.permissionMode } : {}),
              ...(t.archivedAt ? { archivedAt: t.archivedAt } : {}),
              ...(t.worktree
                ? {
                    worktree: {
                      branch: t.worktree.branch,
                      path: t.worktree.worktreePath,
                      baseBranch: t.worktree.baseBranch,
                      status: t.worktree.status,
                    },
                  }
                : {}),
              autoCreated: t.autoCreated,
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
            const wrapup = app.store.getTaskWrapup(ov.task.id);
            return {
              content: JSON.stringify(
                {
                  task: ov.task,
                  allowedNextStatuses: ov.allowedNextStatuses,
                  recentTransitions: ov.transitions.slice(-10),
                  plan: ov.plan
                    ? { version: ov.plan.version, status: ov.plan.status, markdown: ov.plan.markdown }
                    : null,
                  checkpoint: chk ?? null,
                  wrapup: wrapup ?? null,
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
          'Create a new structured task in the current domain with an initial preset tier (`simple`|`medium`|`complex`) and/or custom dynamic policy (`planMode`, `executionMode`, `verificationMode`), set it active, and write the initial breakpoint checkpoint.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Concise imperative task title' },
            problem: { type: 'string', description: 'Problem statement, context, and goal' },
            preset: {
              type: 'string',
              enum: [...TASK_PRESETS],
              description: 'Optional task launch preset: ship | shape | fix | epic | research',
            },
            workflow: {
              type: 'string',
              enum: [...TASK_WORKFLOWS],
              description: 'Optional workflow mode: orchestrator | sage (inherits sage when called in Sage mode)',
            },
            tier: {
              type: 'string',
              enum: [...TASK_TIERS],
              description: 'Initial default preset label: simple | medium | complex (default medium)',
            },
            planMode: {
              type: 'string',
              enum: [...TASK_PLAN_MODES],
              description: 'Optional override: none | light | formal',
            },
            executionMode: {
              type: 'string',
              enum: [...TASK_EXECUTION_MODES],
              description: 'Optional override: direct | dag',
            },
            verificationMode: {
              type: 'string',
              enum: [...TASK_VERIFICATION_MODES],
              description: 'Optional override: quick | strict',
            },
            requireExplore: {
              type: 'boolean',
              description: 'Set true when codebase reconnaissance or root-cause diagnosis should run first',
            },
            phaseGate: {
              type: 'string',
              enum: [...TASK_PHASE_GATES],
              description: 'Optional workspace write gate: none | plan_approval | readonly_only',
            },
            routeReason: { type: 'string', description: 'Short rationale for chosen policy' },
            criterion: { type: 'string', description: 'Concrete checkable acceptance criterion' },
            confirmedIntent: { type: 'string', description: 'Aligned user intent summary' },
            cwd: { type: 'string', description: 'Optional working directory override' },
            useWorktree: {
              type: 'boolean',
              description:
                'Whether to isolate this task in a dedicated Git worktree (defaults to orc worktree setting, true for non-readonly Git tasks)',
            },
            baseRef: {
              type: 'string',
              description: 'Optional Git base ref for the new worktree (defaults to HEAD)',
            },
          },
          required: ['title', 'problem'],
        },
        async execute(args) {
          try {
            const title = typeof args['title'] === 'string' ? args['title'].trim() : '';
            const problem = typeof args['problem'] === 'string' ? args['problem'].trim() : '';
            if (!title || !problem) {
              return { content: 'Both title and problem are required.', isError: true };
            }
            const preset =
              typeof args['preset'] === 'string' && args['preset'].trim()
                ? parseTaskPresetStrict(args['preset'])
                : undefined;
            const workflow =
              typeof args['workflow'] === 'string' && args['workflow'].trim()
                ? parseTaskWorkflowStrict(args['workflow'])
                : ctx.mode === 'sage'
                  ? 'sage'
                  : undefined;
            const tier =
              typeof args['tier'] === 'string' && args['tier'].trim()
                ? parseTaskTierStrict(args['tier'])
                : undefined;
            const useWorktree =
              typeof args['useWorktree'] === 'boolean' ? args['useWorktree'] : undefined;
            const baseRef =
              typeof args['baseRef'] === 'string' && args['baseRef'].trim()
                ? args['baseRef'].trim()
                : undefined;
            const policyPatch = {
              ...(typeof args['planMode'] === 'string' && args['planMode'].trim()
                ? { planMode: parsePlanModeStrict(args['planMode']) }
                : {}),
              ...(typeof args['executionMode'] === 'string' && args['executionMode'].trim()
                ? { executionMode: parseExecutionModeStrict(args['executionMode']) }
                : {}),
              ...(typeof args['verificationMode'] === 'string' && args['verificationMode'].trim()
                ? { verificationMode: parseVerificationModeStrict(args['verificationMode']) }
                : {}),
              ...(typeof args['requireExplore'] === 'boolean'
                ? { requireExplore: args['requireExplore'] }
                : workflow === 'sage'
                  ? { requireExplore: true }
                  : {}),
              ...(workflow && workflow !== 'orchestrator' ? { workflow } : {}),
              ...(typeof args['phaseGate'] === 'string' && args['phaseGate'].trim()
                ? { phaseGate: parseTaskPhaseGateStrict(args['phaseGate']) }
                : {}),
            };
            const hasPolicyPatch = Object.keys(policyPatch).length > 0;
            let task = app.planner.createTask({
              domainSlug: ctx.domainSlug,
              title,
              problem,
              ...(preset ? { preset } : {}),
              ...(tier ? { tier } : {}),
              ...(hasPolicyPatch ? { policy: policyPatch } : {}),
              ...(useWorktree !== undefined ? { useWorktree } : {}),
              permissionMode: ctx.permissionMode,
              ...(typeof args['routeReason'] === 'string' && args['routeReason'].trim()
                ? { routeReason: args['routeReason'].trim() }
                : {}),
              cwd: typeof args['cwd'] === 'string' && args['cwd'].trim() ? args['cwd'].trim() : ctx.cwd,
            });
            const wtOutcome = await app.worktrees
              .ensureTaskWorktree(task.id, {
                ...(useWorktree !== undefined ? { useWorktree } : {}),
                ...(baseRef ? { baseRef } : {}),
              })
              .catch(() => undefined);
            if (wtOutcome?.task) {
              task = wtOutcome.task;
            }
            const chk = app.checkpoints.saveCheckpoint(task.id, {
              stage: 'intent',
              ...(typeof args['confirmedIntent'] === 'string'
                ? { confirmedIntent: args['confirmedIntent'] }
                : {}),
              ...(typeof args['criterion'] === 'string' ? { criterion: args['criterion'] } : {}),
              nextAction:
                task.policy.planMode === 'formal'
                  ? 'Draft 4-section plan, align with user, and approve before executing.'
                  : task.policy.planMode === 'light'
                    ? 'Outline steps in todos, execute cleanly, and verify before completing.'
                    : 'Execute directly and verify outcome.',
              contextSummary: problem,
            });
            if (ctx.mainDeckNonBlocking) {
              ctx.onTaskCreated?.(task);
              ctx.onTrackerSignal?.({ kind: 'task_mutated', taskId: task.id, action: 'create_task' });
              ctx.processControl?.onStateChanged?.();
            } else {
              ctx.onTaskFocused?.(task);
              ctx.onTrackerSignal?.({ kind: 'task_mutated', taskId: task.id, action: 'create_task' });
              ctx.processControl?.selectTask?.(task.code);
              ctx.processControl?.onStateChanged?.();
            }
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  task,
                  ...(wtOutcome
                    ? {
                        worktreeStatus: wtOutcome.status,
                        ...(wtOutcome.reason ? { worktreeReason: wtOutcome.reason } : {}),
                      }
                    : {}),
                  allowedNextStatuses: app.planner.getAllowedNextStatuses(task.id),
                  checkpoint: chk,
                  ...(ctx.mainDeckNonBlocking
                    ? {
                        mainDeckHint:
                          'Created on non-blocking Main Session without hijacking focus. Call orch_dispatch_task(taskRef, prompt) to run this task asynchronously in background, then reply briefly so the Main Session stays free.',
                      }
                    : {}),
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

      const updateTaskPolicyTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_update_task_policy',
        description:
          'Dynamically escalate, simplify, or customize a task execution policy mid-flight (tier preset and/or planMode, executionMode, verificationMode, requireExplore) while preserving all task context, todos, and checkpoints.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Optional task code/id (defaults to active task)' },
            preset: {
              type: 'string',
              enum: [...TASK_PRESETS],
              description: 'Optional launch preset to apply: ship | shape | fix | epic | research',
            },
            tier: {
              type: 'string',
              enum: [...TASK_TIERS],
              description: 'Optional preset tier to apply: simple | medium | complex',
            },
            planMode: { type: 'string', enum: [...TASK_PLAN_MODES] },
            executionMode: { type: 'string', enum: [...TASK_EXECUTION_MODES] },
            verificationMode: { type: 'string', enum: [...TASK_VERIFICATION_MODES] },
            requireExplore: { type: 'boolean' },
            phaseGate: {
              type: 'string',
              enum: [...TASK_PHASE_GATES],
              description:
                'Update workspace write phase gate: none (unlock execution) | plan_approval | readonly_only',
            },
            reason: { type: 'string', description: 'Evidence-based reason for adjusting the route' },
          },
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const patch = {
              ...(typeof args['preset'] === 'string' && args['preset'].trim()
                ? { preset: parseTaskPresetStrict(args['preset']) }
                : {}),
              ...(typeof args['tier'] === 'string' && args['tier'].trim()
                ? { tier: parseTaskTierStrict(args['tier']) }
                : {}),
              ...(typeof args['planMode'] === 'string' && args['planMode'].trim()
                ? { planMode: parsePlanModeStrict(args['planMode']) }
                : {}),
              ...(typeof args['executionMode'] === 'string' && args['executionMode'].trim()
                ? { executionMode: parseExecutionModeStrict(args['executionMode']) }
                : {}),
              ...(typeof args['verificationMode'] === 'string' && args['verificationMode'].trim()
                ? { verificationMode: parseVerificationModeStrict(args['verificationMode']) }
                : {}),
              ...(typeof args['requireExplore'] === 'boolean'
                ? { requireExplore: args['requireExplore'] }
                : {}),
              ...(typeof args['phaseGate'] === 'string' && args['phaseGate'].trim()
                ? { phaseGate: parseTaskPhaseGateStrict(args['phaseGate']) }
                : {}),
            };
            const updated = app.planner.updateTaskPolicy(ref, patch, {
              ...(typeof args['reason'] === 'string' && args['reason'].trim()
                ? { reason: args['reason'].trim() }
                : {}),
              actor: 'orchestrator',
            });
            ctx.onTrackerSignal?.({
              kind: 'task_mutated',
              taskId: updated.id,
              action: 'update_policy',
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  taskCode: updated.code,
                  tier: updated.tier,
                  policy: updated.policy,
                  allowedNextStatuses: app.planner.getAllowedNextStatuses(updated.id),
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

      const transitionTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_transition_task',
        description:
          'Transition a task through the unified state machine (enforcing policy gates such as formal plan approval and strict verification) and sync a matching checkpoint.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Optional task code/id (defaults to active task)' },
            toStatus: {
              type: 'string',
              enum: [...TASK_STATUSES],
              description: 'Target task status',
            },
            reason: { type: 'string', description: 'Why this transition occurred' },
            verificationSummary: {
              type: 'string',
              description: 'Verification evidence/summary when moving to verifying or completed',
            },
            nextAction: { type: 'string', description: 'Optional next action for checkpoint' },
          },
          required: ['toStatus'],
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const toStatus = parseTaskStatusStrict(String(args['toStatus'] ?? ''));
            const reason =
              typeof args['reason'] === 'string' && args['reason'].trim()
                ? args['reason'].trim()
                : undefined;
            const verificationSummary =
              typeof args['verificationSummary'] === 'string' && args['verificationSummary'].trim()
                ? args['verificationSummary'].trim()
                : undefined;

            const targetTask = app.planner.resolveTaskOrThrow(ref, { domainSlug: ctx.domainSlug });
            const isSelfTask =
              targetTask.id === resolveLiveTaskId(ctx) &&
              targetTask.orchestratorSessionId === ctx.sessionId;
            if (!isSelfTask && app.backgroundTasks.isTaskRunning(targetTask.id)) {
              if (toStatus === 'paused') {
                const paused = app.backgroundTasks.pauseOrCancelTask(targetTask.id, reason);
                ctx.onTrackerSignal?.({
                  kind: 'task_mutated',
                  taskId: paused.task.id,
                  action: 'transition:paused',
                });
                ctx.processControl?.onStateChanged?.();
                return {
                  content: JSON.stringify(
                    {
                      ok: true,
                      taskCode: paused.task.code,
                      status: paused.task.status,
                      tier: paused.task.tier,
                      wasRunning: paused.wasRunning,
                      droppedFollowUps: paused.droppedFollowUps,
                      cancelledDelegations: paused.cancelledDelegations,
                      allowedNextStatuses: app.planner.getAllowedNextStatuses(paused.task.id),
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }
              if (toStatus === 'cancelled') {
                const cancelled = app.backgroundTasks.cancelTask(targetTask.id, reason);
                ctx.onTrackerSignal?.({
                  kind: 'task_mutated',
                  taskId: cancelled.task.id,
                  action: 'transition:cancelled',
                });
                ctx.processControl?.onStateChanged?.();
                return {
                  content: JSON.stringify(
                    {
                      ok: true,
                      taskCode: cancelled.task.code,
                      status: cancelled.task.status,
                      tier: cancelled.task.tier,
                      wasRunning: cancelled.wasRunning,
                      droppedFollowUps: cancelled.droppedFollowUps,
                      allowedNextStatuses: app.planner.getAllowedNextStatuses(cancelled.task.id),
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }
            }

            const res = app.planner.transitionTask(targetTask.id, toStatus, {
              ...(reason ? { reason } : {}),
              ...(verificationSummary ? { verificationSummary } : {}),
              actor: 'orchestrator',
            });
            const latest = app.store.getLatestTaskCheckpoint(res.task.id);
            app.checkpoints.saveCheckpoint(res.task.id, {
              stage: taskStatusToCheckpointStage(res.task.status),
              ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
              ...(latest?.criterion ? { criterion: latest.criterion } : {}),
              decisions: latest?.decisions ?? [],
              blockers:
                res.task.status === 'blocked' && reason
                  ? [reason]
                  : res.task.status === 'blocked'
                    ? (latest?.blockers ?? ['Blocked waiting for external input'])
                    : [],
              nextAction:
                (typeof args['nextAction'] === 'string' && args['nextAction'].trim()) ||
                `Continue from status '${res.task.status}'.`,
              contextSummary:
                verificationSummary ||
                reason ||
                `Transitioned task ${res.task.code} to '${res.task.status}'.`,
            });
            ctx.onTrackerSignal?.({
              kind: 'task_mutated',
              taskId: res.task.id,
              action: `transition:${res.task.status}`,
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  taskCode: res.task.code,
                  status: res.task.status,
                  tier: res.task.tier,
                  allowedNextStatuses: app.planner.getAllowedNextStatuses(res.task.id),
                  transitions: res.transitions,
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

      const completeTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_complete_task',
        description:
          'Complete a task with verification evidence. Under strict verification mode, requires a concrete verificationSummary and records the verifying -> completed transition. Enforces a Git delivery gate: if touched Git repos still have uncommitted changes, unmerged branches, or unpushed commits, transitions to verifying instead unless `force: true` is explicitly passed after user confirmation.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            verificationSummary: {
              type: 'string',
              description: 'Concrete summary of tests/checks performed (required for strict verification)',
            },
            reason: { type: 'string' },
            force: {
              type: 'boolean',
              description:
                'Bypass the Git delivery gate only when the user explicitly approved closing the task without committing/merging/pushing pending changes',
            },
          },
        },
        async execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const verificationSummary =
              typeof args['verificationSummary'] === 'string'
                ? args['verificationSummary'].trim()
                : undefined;
            const reason =
              typeof args['reason'] === 'string' && args['reason'].trim()
                ? args['reason'].trim()
                : undefined;
            const force = args['force'] === true;

            const targetTask = app.planner.getTask(ref);
            if (!force) {
              const recentRuns = app.store.listRuns({ taskId: targetTask.id, limit: 8 });
              const touchedSet = new Set<string>();
              for (const run of recentRuns) {
                const events = app.store.listRunEvents(run.id);
                for (const p of extractTouchedPathsFromRunEvents(events, targetTask.cwd)) {
                  touchedSet.add(p);
                }
              }
              const extraRepoRoots =
                targetTask.worktree?.status === 'active'
                  ? [targetTask.worktree.worktreePath]
                  : undefined;
              const delivery = await inspectGitDeliveryState({
                touchedPaths: [...touchedSet],
                cwd: targetTask.cwd,
                ...(extraRepoRoots ? { extraRepoRoots } : {}),
              });
              if (delivery.hasPendingDelivery) {
                let gatedTask = targetTask;
                if (targetTask.status !== 'verifying' && targetTask.status !== 'completed') {
                  gatedTask = app.planner.transitionTask(ref, 'verifying', {
                    ...(verificationSummary ? { verificationSummary } : {}),
                    reason: `Delivery gate held completion in verifying: ${delivery.summaryLine}`,
                    actor: 'orchestrator',
                  }).task;
                }
                const latestCp = app.store.getLatestTaskCheckpoint(gatedTask.id);
                app.checkpoints.saveCheckpoint(gatedTask.id, {
                  stage: 'verifying',
                  ...(latestCp?.confirmedIntent ? { confirmedIntent: latestCp.confirmedIntent } : {}),
                  ...(latestCp?.criterion ? { criterion: latestCp.criterion } : {}),
                  decisions: latestCp?.decisions ?? [],
                  blockers: [],
                  nextAction: `Pending Git delivery (${delivery.summaryLine}). Confirm commit/merge/push/deploy with user before completing.`,
                  contextSummary:
                    verificationSummary ||
                    reason ||
                    `Verified locally; awaiting delivery disposition (${delivery.summaryLine}).`,
                });
                ctx.onTrackerSignal?.({
                  kind: 'task_mutated',
                  taskId: gatedTask.id,
                  action: 'transition_task',
                });
                ctx.processControl?.onStateChanged?.();
                return {
                  content: JSON.stringify(
                    {
                      ok: false,
                      gated: true,
                      reason: 'delivery_gate_pending_git_changes',
                      taskCode: gatedTask.code,
                      status: gatedTask.status,
                      deliverySummary: delivery.summaryLine,
                      pendingRepos: delivery.repos
                        .filter((r) => r.pendingItems.length > 0)
                        .map((r) => ({
                          repo: r.repoName,
                          path: r.displayRoot,
                          branch: r.branch,
                          isWorktree: r.isWorktree,
                          dirtyCount: r.dirtyCount,
                          untrackedCount: r.untrackedCount,
                          unmergedCount: r.unmergedCount,
                          aheadCount: r.aheadCount,
                          pendingItems: r.pendingItems,
                        })),
                      guidance:
                        'Local edits are still uncommitted, unmerged, or unpushed. Keep the task in verifying, audit all remaining wrap-up steps once read-only, and present ONE complete end-to-end delivery option (- [1] (推荐) covering commit → merge → rebuild/worktree cleanup → secret-scan & push) plus narrower fallbacks (- [2] ...). Only pass force=true if the user explicitly asked to close without committing/pushing, OR if this task’s own commits are already delivered and the only remaining ahead commit belongs to an unrelated concurrent task (state that reason explicitly).',
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }
            }

            const completed = app.planner.completeTask(ref, {
              ...(verificationSummary ? { verificationSummary } : {}),
              ...(reason ? { reason } : {}),
              actor: 'orchestrator',
            });
            const latest = app.store.getLatestTaskCheckpoint(completed.id);
            app.checkpoints.saveCheckpoint(completed.id, {
              stage: 'completed',
              ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
              ...(latest?.criterion ? { criterion: latest.criterion } : {}),
              decisions: latest?.decisions ?? [],
              blockers: [],
              nextAction: 'Task completed.',
              contextSummary:
                verificationSummary || reason || `Completed task ${completed.code}.`,
            });
            ctx.onTrackerSignal?.({
              kind: 'task_mutated',
              taskId: completed.id,
              action: 'complete_task',
            });
            app.handoffs.dismissForTask(completed.id);
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  taskCode: completed.code,
                  status: completed.status,
                  verificationSummary: completed.verificationSummary ?? null,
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
              ctx.onTaskFocused?.(null);
              ctx.processControl?.selectTask?.(null);
              ctx.processControl?.onStateChanged?.();
              return { content: JSON.stringify({ ok: true, activeTask: null }), isError: false };
            }
            const ref = typeof raw === 'string' ? raw.trim() : '';
            const task = app.planner.getTask(ref);
            ctx.onTaskFocused?.(task);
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
            if (task.status !== 'plan_ready') {
              app.store.recordTaskTransition({
                taskId: task.id,
                fromStatus: task.status,
                toStatus: 'plan_ready',
                fromTier: task.tier,
                toTier: updatedTask.tier,
                reason: `Saved 4-section Plan v${plan.version}`,
                actor: 'orchestrator',
              });
            }
            const latest = app.store.getLatestTaskCheckpoint(task.id);
            app.checkpoints.saveCheckpoint(task.id, {
              stage: 'plan_review',
              ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
              criterion: latest?.criterion ?? parsed.sections.acceptance.slice(0, 300),
              decisions: latest?.decisions ?? [],
              nextAction: 'Review plan with user and approve before splitting into subtasks.',
              contextSummary: `Saved Plan v${plan.version} for ${task.code}.`,
            });
            ctx.onTrackerSignal?.({ kind: 'task_mutated', taskId: task.id, action: 'save_plan' });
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
                  ? parseBindingSpec(agentSpec)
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
                    : parseBindingSpec(spec),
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
              enum: [
                'intent',
                'exploring',
                'planning',
                'plan_review',
                'splitting',
                'executing',
                'verifying',
                'paused',
                'blocked',
                'completed',
                'failed',
                'cancelled',
              ],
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
            ctx.onTrackerSignal?.({ kind: 'checkpoint_saved', taskId: chk.taskId });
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
          'Resume an active or archived task from its persisted breakpoint: automatically unarchives if archived, recovers interrupted subtasks, focuses the task, and returns the full resume snapshot.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Task code/id or fuzzy query to resume (defaults to active task; supports archived tasks)' },
            resetFailed: {
              type: 'boolean',
              description: 'Set true to reset failed subtasks back to ready',
            },
          },
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const target = app.planner.resolveTaskOrThrow(ref, {
              domainSlug: ctx.domainSlug,
              archived: 'all',
            });
            const snap = app.orchestrator.resumeTask(target.id, {
              resetFailed: args['resetFailed'] === true,
            });
            ctx.onTaskFocused?.(snap.task);
            ctx.processControl?.selectTask?.(snap.task.code);
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  taskCode: snap.task.code,
                  status: snap.task.status,
                  wasArchived: snap.wasArchived,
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

      const archiveTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_archive_task',
        description:
          'Archive a task safely (stops any running background execution & delegations, dismisses pending handoffs, preserves history, and moves it to 4.Archive where it can be resumed or permanently deleted).',
        parameters: {
          type: 'object',
          properties: {
            taskRef: {
              type: 'string',
              description: 'Task code (e.g. P-2), id, or unique fuzzy title query; defaults to active task',
            },
            reason: { type: 'string', description: 'Optional archive reason' },
          },
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const target = app.planner.resolveTaskOrThrow(ref, { domainSlug: ctx.domainSlug });
            const res = app.backgroundTasks.archiveTask(
              target.id,
              typeof args['reason'] === 'string' ? args['reason'] : undefined,
            );
            if (resolveLiveTaskId(ctx) === res.task.id) {
              ctx.onTaskFocused?.(null);
              ctx.processControl?.selectTask?.(null);
            }
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  archivedTaskCode: res.task.code,
                  title: res.task.title,
                  status: res.task.status,
                  archivedAt: res.task.archivedAt,
                  wasRunning: res.wasRunning,
                  alreadyArchived: res.alreadyArchived,
                  cancelledDelegations: res.cancelledDelegations,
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
        description:
          'Pause a task cleanly, stop any active background run and its ACP/descendant processes (when pausing another task), cancel task delegations, and persist a breakpoint checkpoint.',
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
            const target = app.planner.resolveTaskOrThrow(ref, { domainSlug: ctx.domainSlug });
            const reason = typeof args['reason'] === 'string' ? args['reason'] : undefined;
            const isSelfTask =
              target.id === resolveLiveTaskId(ctx) &&
              target.orchestratorSessionId === ctx.sessionId;
            if (!isSelfTask) {
              const stopped = app.backgroundTasks.pauseOrCancelTask(target.id, reason);
              const checkpoint = app.store.getLatestTaskCheckpoint(stopped.task.id);
              ctx.processControl?.onStateChanged?.();
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    wasRunning: stopped.wasRunning,
                    droppedFollowUps: stopped.droppedFollowUps,
                    cancelledDelegations: stopped.cancelledDelegations,
                    task: stopped.task,
                    ...(checkpoint ? { checkpoint } : {}),
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            }
            const res = app.orchestrator.pauseTask(target.id, reason);
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify({ ok: true, wasRunning: false, ...res }, null, 2),
              isError: false,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const abortTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'side_effect',
        name: 'orch_abort_task',
        description:
          'Permanently delete an already-archived task and its owned plans, subtasks, todos, checkpoints, and sessions. Refuses unarchived tasks (call orch_archive_task first).',
        parameters: {
          type: 'object',
          properties: {
            taskRef: {
              type: 'string',
              description: 'Archived task code (e.g. P-2), id, or unique fuzzy title query',
            },
          },
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const target = app.planner.resolveTaskOrThrow(ref, {
              domainSlug: ctx.domainSlug,
              archived: 'all',
            });
            const res = app.backgroundTasks.abortTask(target.id);
            if (resolveLiveTaskId(ctx) === res.task.id) {
              ctx.onTaskFocused?.(null);
              ctx.processControl?.selectTask?.(null);
            }
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  deletedTaskCode: res.task.code,
                  title: res.task.title,
                  wasRunning: res.wasRunning,
                  cancelledDelegations: res.cancelledDelegations,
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
          'Execute remaining runnable subtasks in the task DAG (or direct task execution) using each Worker binding. Set `background: true` to launch asynchronously without blocking the current turn.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string' },
            concurrency: { type: 'number', description: 'Parallel subtask concurrency (default 1)' },
            continueOnError: { type: 'boolean' },
            background: {
              type: 'boolean',
              description: 'When true, launch task execution in the background and return immediately',
            },
          },
        },
        async execute(args, toolCtx) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const conc =
              typeof args['concurrency'] === 'number' && args['concurrency'] >= 1
                ? Math.floor(args['concurrency'])
                : 1;
            if (args['background'] === true) {
              const handle = app.backgroundTasks.dispatchRunTask({
                taskRef: ref,
                concurrency: conc,
                permissionMode: ctx.permissionMode,
                continueOnError: args['continueOnError'] === true,
                ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
              });
              ctx.processControl?.onStateChanged?.();
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    background: true,
                    taskCode: handle.task.code,
                    title: handle.task.title,
                    status: handle.task.status,
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            }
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
                  ...(res.directSummary !== undefined ? { directSummary: res.directSummary } : {}),
                  ...(res.directArtifacts !== undefined
                    ? { directArtifacts: res.directArtifacts }
                    : {}),
                  ...(res.directReply !== undefined ? { directReply: res.directReply } : {}),
                  ...(res.directError !== undefined ? { directError: res.directError } : {}),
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

      const dispatchTaskTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_dispatch_task',
        description:
          'Create (or target an existing) Task and immediately start executing it asynchronously in the background on its own isolated session without blocking the main Orchestrator window.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: {
              type: 'string',
              description: 'Optional existing task code/id to continue in background instead of creating a new task',
            },
            title: { type: 'string', description: 'Concise imperative task title (for new tasks)' },
            prompt: { type: 'string', description: 'Executable task prompt/instruction' },
            preset: {
              type: 'string',
              enum: [...TASK_PRESETS],
              description: 'Optional task launch preset: ship | shape | fix | epic | research',
            },
            workflow: {
              type: 'string',
              enum: [...TASK_WORKFLOWS],
              description: 'Optional workflow mode: orchestrator | sage (inherits sage when called in Sage mode)',
            },
            tier: {
              type: 'string',
              enum: [...TASK_TIERS],
              description: 'Optional initial preset tier: simple | medium | complex',
            },
            cwd: { type: 'string', description: 'Optional working directory override' },
            useWorktree: {
              type: 'boolean',
              description:
                'Whether to isolate the task in a Git worktree (defaults to orc worktree setting, true for non-readonly Git tasks)',
            },
            baseRef: {
              type: 'string',
              description: 'Optional Git base ref for the worktree (defaults to HEAD)',
            },
          },
          required: ['prompt'],
        },
        execute(args) {
          try {
            const prompt = typeof args['prompt'] === 'string' ? args['prompt'].trim() : '';
            if (!prompt) {
              return { content: 'prompt is required.', isError: true };
            }
            const taskRef =
              typeof args['taskRef'] === 'string' && args['taskRef'].trim()
                ? args['taskRef'].trim()
                : undefined;
            const title =
              typeof args['title'] === 'string' && args['title'].trim()
                ? args['title'].trim()
                : undefined;
            const preset =
              typeof args['preset'] === 'string' && args['preset'].trim()
                ? parseTaskPresetStrict(args['preset'])
                : undefined;
            const workflow =
              typeof args['workflow'] === 'string' && args['workflow'].trim()
                ? parseTaskWorkflowStrict(args['workflow'])
                : ctx.mode === 'sage'
                  ? 'sage'
                  : undefined;
            const tier =
              typeof args['tier'] === 'string' && args['tier'].trim()
                ? parseTaskTierStrict(args['tier'])
                : undefined;
            const cwd =
              typeof args['cwd'] === 'string' && args['cwd'].trim() ? args['cwd'].trim() : ctx.cwd;
            const useWorktree =
              typeof args['useWorktree'] === 'boolean' ? args['useWorktree'] : undefined;
            const baseRef =
              typeof args['baseRef'] === 'string' && args['baseRef'].trim()
                ? args['baseRef'].trim()
                : undefined;
            const handle = app.backgroundTasks.dispatchTaskTurn({
              ...(taskRef ? { taskRef } : {}),
              domainSlug: ctx.domainSlug,
              ...(title ? { title } : {}),
              problem: prompt,
              input: prompt,
              displayInput: prompt,
              cwd,
              ...(useWorktree !== undefined ? { useWorktree } : {}),
              ...(baseRef ? { baseRef } : {}),
              ...(preset ? { preset } : {}),
              ...(workflow ? { workflow } : {}),
              ...(tier ? { tier } : {}),
              permissionMode: ctx.permissionMode,
              ...(ctx.outputMode ? { outputMode: ctx.outputMode } : {}),
              originSessionId: ctx.sessionId,
              ...(ctx.processControl ? { processControl: ctx.processControl } : {}),
              ...(ctx.onAskPermission ? { onAskPermission: ctx.onAskPermission } : {}),
            });
            ctx.onTaskDispatched?.(handle.task.id);
            ctx.onTrackerSignal?.({ kind: 'task_dispatched', taskId: handle.task.id });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  background: true,
                  taskCode: handle.task.code,
                  taskId: handle.task.id,
                  title: handle.task.title,
                  status: handle.task.status,
                  tier: handle.task.tier,
                  policy: handle.task.policy,
                  queuedFollowUp: handle.queuedFollowUp,
                  queuePosition: handle.queuePosition,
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

      const checkTasksTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_check_tasks',
        description:
          'Inspect running or specified background tasks, or set `wait: true` to await completion and collect their status/summaries.',
        parameters: {
          type: 'object',
          properties: {
            taskRefs: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional task codes/ids to inspect or wait for (defaults to all running background tasks)',
            },
            wait: {
              type: 'boolean',
              description: 'When true, wait until specified (or all running) background tasks finish',
            },
          },
        },
        async execute(args, toolCtx) {
          try {
            const refs = Array.isArray(args['taskRefs'])
              ? args['taskRefs'].map((v) => String(v).trim()).filter(Boolean)
              : undefined;
            const tasks =
              args['wait'] === true
                ? await app.backgroundTasks.waitForTasks(refs, { signal: toolCtx.signal })
                : refs && refs.length > 0
                  ? refs.map((r) => app.planner.getTask(r))
                  : app.backgroundTasks
                      .listRunningViews()
                      .map((v) => app.store.getTaskById(v.taskId))
                      .filter((t): t is NonNullable<typeof t> => Boolean(t));

            return {
              content: JSON.stringify(
                {
                  ok: true,
                  runningCount: app.backgroundTasks.getRunningCount(),
                  suspectedStuckCount: app.backgroundTasks.getSuspectedStuckCount(),
                  tasks: tasks.map((t) => {
                    const live = app.backgroundTasks.getLiveView(t.id);
                    const chk = app.store.getLatestTaskCheckpoint(t.id);
                    const now = Date.now();
                    return {
                      code: t.code,
                      title: t.title,
                      status: t.status,
                      tier: t.tier,
                      isLiveRunning: Boolean(live),
                      ...(live
                        ? {
                            elapsedMs: Math.max(0, now - live.startedAt),
                            silentMs: Math.max(0, now - live.lastActivityAt),
                            toolCount: live.stream.tools.length,
                            recentTools: live.stream.tools.slice(-5).map((tool) => ({
                              name: tool.name,
                              ...(tool.title
                                ? { title: tool.title.slice(0, tool.status === 'running' ? 240 : 120) }
                                : {}),
                              status: tool.status,
                              ...(tool.status === 'running' && tool.output
                                ? { outputTail: tool.output.slice(-240) }
                                : {}),
                              ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
                            })),
                          }
                        : {}),
                      ...(live?.activeToolName ? { activeTool: live.activeToolName } : {}),
                      ...(live?.waitingApproval ? { waitingApproval: true } : {}),
                      ...(live?.suspectedStuck ? { suspectedStuck: true } : {}),
                      ...(live?.lastLiveness?.waitingForInput ||
                      live?.healthAssessment?.verdict === 'waiting_input'
                        ? { waitingForInput: true }
                        : {}),
                      ...(live?.lastLiveness?.blockedChildren &&
                      live.lastLiveness.blockedChildren.length > 0
                        ? { blockedChildren: live.lastLiveness.blockedChildren }
                        : {}),
                      ...(live?.lastLiveness ? { liveness: live.lastLiveness } : {}),
                      ...(live?.healthAssessment ? { healthAssessment: live.healthAssessment } : {}),
                      ...(t.verificationSummary ? { verificationSummary: t.verificationSummary } : {}),
                      ...(chk ? { latestCheckpoint: { stage: chk.stage, contextSummary: chk.contextSummary } } : {}),
                    };
                  }),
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
              ...(spec ? { newBinding: parseBindingSpec(spec) } : {}),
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
            ctx.onTrackerSignal?.({ kind: 'consult_role', role: roleRaw });
            const liveTaskId = resolveLiveTaskId(ctx);
            if (args['background'] === true) {
              const dlg = app.delegations.dispatchBackground(roleRaw, prompt, {
                domainSlug: ctx.domainSlug,
                cwd: ctx.cwd,
                parentSessionId: ctx.sessionId,
                ...(liveTaskId ? { taskId: liveTaskId } : {}),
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
              ...(liveTaskId ? { taskId: liveTaskId } : {}),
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
            ctx.onTrackerSignal?.({ kind: 'consult_role', role: 'council' });
            const liveTaskId = resolveLiveTaskId(ctx);

            if (args['background'] === true) {
              const dlg = app.delegations.dispatchBackground('council', prompt, {
                domainSlug: ctx.domainSlug,
                cwd: ctx.cwd,
                parentSessionId: ctx.sessionId,
                ...(liveTaskId ? { taskId: liveTaskId } : {}),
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
              ...(liveTaskId ? { taskId: liveTaskId } : {}),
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
            ctx.onTrackerSignal?.({ kind: 'delegate_role', role: roleRaw });
            const liveTaskId = resolveLiveTaskId(ctx);

            if (args['background'] === true) {
              const dlg = app.delegations.dispatchBackground(roleRaw, prompt, {
                domainSlug: ctx.domainSlug,
                cwd: ctx.cwd,
                parentSessionId: ctx.sessionId,
                ...(liveTaskId ? { taskId: liveTaskId } : {}),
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
              ...(liveTaskId ? { taskId: liveTaskId } : {}),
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

      const listHandoffsTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_list_handoffs',
        description:
          'List pending (or recent) human-readable background task handoff reports awaiting main-session review or disposition.',
        parameters: {
          type: 'object',
          properties: {
            includeHandled: {
              type: 'boolean',
              description: 'Set true to include already digested/dismissed handoffs (default false: pending only)',
            },
            limit: { type: 'number', description: 'Max handoffs to return (default 20)' },
          },
        },
        execute(args) {
          const limit =
            typeof args['limit'] === 'number' && args['limit'] > 0
              ? Math.min(50, Math.floor(args['limit']))
              : 20;
          const handoffs =
            args['includeHandled'] === true
              ? app.handoffs.listRecent(ctx.domainSlug, limit)
              : app.handoffs.listPending(ctx.domainSlug, limit);
          return {
            content: JSON.stringify(
              {
                ok: true,
                domain: ctx.domainSlug,
                pendingCount: app.handoffs.listPending(ctx.domainSlug).length,
                handoffs: handoffs.map((h) => ({
                  id: h.id,
                  taskCode: h.taskCode,
                  taskTitle: h.taskTitle,
                  currentTaskStatus: h.currentTaskStatus,
                  outcome: h.outcome,
                  deliveryState: h.deliveryState,
                  headline: h.headline,
                  summaryMarkdown: h.summaryMarkdown,
                  artifacts: h.artifacts,
                  quickActions: resolveEffectiveQuickActions(h),
                  summarySource: h.summarySource,
                  createdAt: h.createdAt,
                })),
              },
              null,
              2,
            ),
            isError: false,
          };
        },
      };

      const getTaskResultTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_get_task_result',
        description:
          'Fetch a structured result packet for a task (latest human handoff summary, artifacts, checkpoint, subtask summaries, and optionally a bounded recent transcript slice when deeper details are needed).',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Task code (e.g. P-2) or id' },
            includeTranscript: {
              type: 'boolean',
              description: 'Set true to include recent conversation turns from the task session (default false)',
            },
            maxMessages: { type: 'number', description: 'Max recent messages when includeTranscript=true (default 8)' },
          },
          required: ['taskRef'],
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const packet = app.handoffs.buildTaskResultPacket(ref, {
              includeTranscript: args['includeTranscript'] === true,
              ...(typeof args['maxMessages'] === 'number' ? { maxMessages: args['maxMessages'] } : {}),
            });
            return {
              content: JSON.stringify({ ok: true, ...packet }, null, 2),
              isError: false,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const ackHandoffTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'tracking',
        name: 'orch_ack_handoff',
        description:
          'Acknowledge pending task handoff report(s) as digested or dismissed once handled in the main session.',
        parameters: {
          type: 'object',
          properties: {
            refs: {
              type: 'array',
              items: { type: 'string' },
              description: 'Task codes (e.g. ["P-2"]) or handoff IDs; omit or pass ["all"] for all pending handoffs',
            },
            state: {
              type: 'string',
              enum: ['digested', 'dismissed'],
              description: 'Target delivery state (default digested)',
            },
          },
        },
        execute(args) {
          try {
            const rawRefs = Array.isArray(args['refs'])
              ? args['refs'].map((r) => String(r).trim()).filter(Boolean)
              : undefined;
            const targetState = args['state'] === 'dismissed' ? 'dismissed' : 'digested';
            const targets = app.handoffs.resolveHandoffsForAction(ctx.domainSlug, rawRefs);
            const ids = targets.map((h) => h.id);
            const count =
              targetState === 'digested'
                ? app.handoffs.markDigested(ids, { sessionId: ctx.sessionId }, ctx.domainSlug)
                : app.handoffs.markDismissed(ids, ctx.domainSlug);
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  updatedCount: count,
                  state: targetState,
                  taskCodes: targets.map((h) => h.taskCode),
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

      const getReviewPrefsTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_get_review_prefs',
        description:
          'Read user persisted Code Review preferences (defaultEngine: builtin|acp, saveByDefault) and inspect the current Git repository diff scope (dirty paths, commits ahead of default branch, recommended review mode).',
        parameters: {
          type: 'object',
          properties: {
            cwd: { type: 'string', description: 'Optional repository directory override (defaults to active cwd)' },
          },
        },
        async execute(args) {
          try {
            const prefs = app.review.getPreferences();
            const targetCwd = await resolveAuthorizedReviewCwd(ctx.cwd, args['cwd']);
            let gitInspection: Record<string, unknown> | null = null;
            let gitError: string | undefined;
            try {
              const insp = await inspectGitRepo(targetCwd);
              gitInspection = {
                repoName: insp.repoName,
                gitRoot: insp.gitRoot,
                branch: insp.branch,
                defaultBranch: insp.defaultBranch,
                comparisonRef: insp.comparisonRef,
                dirtyCount: insp.dirtyPaths.length,
                aheadOfDefault: insp.aheadOfDefault,
                recommendation: insp.recommendation,
                reason: insp.reason,
              };
            } catch (err) {
              gitError = err instanceof Error ? err.message : String(err);
            }
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  preferences: {
                    defaultEngine: prefs.defaultEngine ?? 'builtin',
                    explicitDefaultEngine: prefs.defaultEngine ?? null,
                    saveByDefault: prefs.saveByDefault ?? false,
                  },
                  git: gitInspection,
                  ...(gitError ? { gitNote: gitError } : {}),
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

      const runReviewTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_run_review',
        description:
          'Run read-only Code Review using orc ReviewService (builtin 7-dimension P0-P3 review or ACP native review), honoring user review preferences by default. Returns structured priority counts and bounded findings.',
        parameters: {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              enum: ['uncommitted', 'default-branch', 'commit', 'range'],
              description: 'Optional Git scope mode (auto-detected if omitted)',
            },
            commit: { type: 'string', description: 'Commit SHA when mode=commit' },
            fromRef: { type: 'string', description: 'Start ref when mode=range' },
            toRef: { type: 'string', description: 'End ref when mode=range' },
            engine: {
              type: 'string',
              enum: [...REVIEW_ENGINES],
              description: 'Optional override: builtin | acp (defaults to user review_preferences)',
            },
            agentSpec: {
              type: 'string',
              description: 'Optional reviewer binding or role (e.g. "role:oracle", "acp:codex")',
            },
            contextNote: {
              type: 'string',
              description: 'Optional review focus or business context note',
            },
            save: {
              type: 'boolean',
              description: 'Optional override to persist review report under ~/.orc/reviews/',
            },
            cwd: { type: 'string', description: 'Optional repository directory override' },
          },
        },
        async execute(args) {
          try {
            const rawMode = typeof args['mode'] === 'string' ? args['mode'].trim() : '';
            const mode: ReviewScopeMode | undefined =
              rawMode === 'uncommitted' ||
              rawMode === 'default-branch' ||
              rawMode === 'commit' ||
              rawMode === 'range'
                ? rawMode
                : undefined;
            const engine =
              typeof args['engine'] === 'string' && args['engine'].trim()
                ? parseReviewEngineStrict(args['engine'])
                : undefined;
            const targetCwd = await resolveAuthorizedReviewCwd(ctx.cwd, args['cwd']);
            const report = await app.review.runReview({
              domainSlug: ctx.domainSlug,
              cwd: targetCwd,
              ...(mode ? { mode } : {}),
              ...(typeof args['commit'] === 'string' && args['commit'].trim()
                ? { commit: args['commit'].trim() }
                : {}),
              ...(typeof args['fromRef'] === 'string' && args['fromRef'].trim()
                ? { fromRef: args['fromRef'].trim() }
                : {}),
              ...(typeof args['toRef'] === 'string' && args['toRef'].trim()
                ? { toRef: args['toRef'].trim() }
                : {}),
              ...(engine ? { engine } : {}),
              ...(typeof args['agentSpec'] === 'string' && args['agentSpec'].trim()
                ? { agentSpec: args['agentSpec'].trim() }
                : {}),
              ...(typeof args['contextNote'] === 'string' && args['contextNote'].trim()
                ? { contextNote: args['contextNote'].trim() }
                : {}),
              ...(typeof args['save'] === 'boolean' ? { save: args['save'] } : {}),
            });
            const boundedMessage =
              report.message.length > 1200
                ? `${report.message.slice(0, 1199)}…`
                : report.message;
            const boundedFindings = report.findings.slice(0, 20).map((f) => ({
              priority: f.priority,
              ...(f.category ? { category: f.category } : {}),
              ...(f.title ? { title: f.title } : {}),
              path: f.path,
              ...(f.start_line !== undefined ? { startLine: f.start_line } : {}),
              ...(f.end_line !== undefined ? { endLine: f.end_line } : {}),
              content: f.content.length > 360 ? `${f.content.slice(0, 359)}…` : f.content,
              ...(f.evidence ? { evidence: f.evidence } : {}),
              ...(f.suggestion_code
                ? {
                    suggestionCode:
                      f.suggestion_code.length > 260
                        ? `${f.suggestion_code.slice(0, 259)}…`
                        : f.suggestion_code,
                  }
                : {}),
            }));
            const boundedRawOutput =
              boundedFindings.length === 0 && report.rawOutput
                ? report.rawOutput.length > 4000
                  ? `${report.rawOutput.slice(0, 3999)}…`
                  : report.rawOutput
                : undefined;
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  status: report.status,
                  engine: report.engine,
                  agentRef: report.agentRef,
                  ...(report.model ? { model: report.model } : {}),
                  scope: {
                    repo: report.meta.repo,
                    mode: report.meta.mode,
                    branch: report.meta.branch,
                    reviewableFiles: report.meta.reviewableFiles,
                    insertions: report.meta.insertions,
                    deletions: report.meta.deletions,
                  },
                  counts: report.summary.counts,
                  totalFindings: report.summary.findings,
                  filesReviewed: report.summary.filesReviewed,
                  explicitNoFindings: report.explicitNoFindings,
                  message: boundedMessage,
                  findings: boundedFindings,
                  ...(report.findings.length > boundedFindings.length
                    ? { omittedFindingsCount: report.findings.length - boundedFindings.length }
                    : {}),
                  ...(boundedRawOutput ? { rawOutput: boundedRawOutput } : {}),
                  ...(report.savedFiles ? { savedFiles: report.savedFiles } : {}),
                  warnings: report.warnings,
                },
                null,
                2,
              ),
              isError: false,
            };
          } catch (err) {
            if (err instanceof ReviewDisambiguationError) {
              return {
                content: JSON.stringify(
                  {
                    ok: false,
                    reason: 'scope_ambiguous',
                    message: err.message,
                    dirtyCount: err.inspection.dirtyPaths.length,
                    aheadOfDefault: err.inspection.aheadOfDefault,
                    comparisonRef: err.inspection.comparisonRef,
                    hint: "Re-call orch_run_review with explicit mode='uncommitted' or mode='default-branch'.",
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            }
            if (err instanceof ReviewEmptyScopeError) {
              return {
                content: JSON.stringify(
                  {
                    ok: false,
                    reason: 'nothing_to_review',
                    message: err.message,
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            }
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const recordWrapupTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'tracking',
        name: 'orch_record_wrapup',
        description:
          'Persist structured task wrap-up records (delivery summary, knowledge added, knowledge corrected, lessons learned, open gaps/follow-ups, and external sync notes) so knowledge and unresolved gaps compound across future tasks. Always show the proposed wrap-up entries to the user during wrap-up confirmation. By default, followUps merge by id (preserving untouched existing entries); pass replaceFollowUps: true to replace the entire followUps list. Optionally resolve prior domain follow-ups handled during this task.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Optional task code/id (defaults to active task)' },
            deliverySummary: {
              type: 'string',
              description: 'Concise summary of final delivery closure (cleanup, merge, push, deploy/build)',
            },
            knowledgeAdded: {
              type: 'array',
              items: { type: 'string' },
              description: 'New domain/codebase/operational facts discovered',
            },
            knowledgeCorrected: {
              type: 'array',
              items: { type: 'string' },
              description: 'Outdated docs, myths, or refuted assumptions corrected',
            },
            lessonsLearned: {
              type: 'array',
              items: { type: 'string' },
              description: 'Reusable pitfalls, debugging patterns, or workflow insights',
            },
            followUps: {
              type: 'array',
              description: 'Remaining gaps, debt, risks, or side items requiring future tracking',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  category: { type: 'string', enum: [...WRAPUP_FOLLOWUP_CATEGORIES] },
                  priority: { type: 'string', enum: [...WRAPUP_FOLLOWUP_PRIORITIES] },
                  status: { type: 'string', enum: [...WRAPUP_FOLLOWUP_STATUSES] },
                  linkedTaskCode: { type: 'string' },
                  note: { type: 'string' },
                },
                required: ['title'],
              },
            },
            replaceFollowUps: {
              type: 'boolean',
              description:
                'When true, replace the entire followUps array instead of merging by id (default false: merge by id and preserve untouched existing entries)',
            },
            externalSyncNotes: {
              type: 'array',
              items: { type: 'string' },
              description: 'Notes of any authorized updates to project docs, ADRs, or external skills/tools',
            },
            resolveFromTaskRef: {
              type: 'string',
              description: 'Optional earlier task code/id whose open follow-ups were addressed by this task',
            },
            resolveFollowUpIds: {
              type: 'array',
              items: { type: 'string' },
              description: 'Follow-up IDs (e.g. ["F-1"]) to mark resolved/tracked on resolveFromTaskRef',
            },
            resolveStatus: {
              type: 'string',
              enum: [...WRAPUP_FOLLOWUP_STATUSES],
              description: 'Target status for resolveFollowUpIds (default resolved)',
            },
          },
        },
        execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const task = app.planner.getTask(ref);
            const record = app.store.upsertTaskWrapup({
              taskId: task.id,
              domainId: task.domainId,
              ...(typeof args['deliverySummary'] === 'string'
                ? { deliverySummary: args['deliverySummary'] }
                : {}),
              ...(Array.isArray(args['knowledgeAdded'])
                ? { knowledgeAdded: args['knowledgeAdded'].map(String) }
                : {}),
              ...(Array.isArray(args['knowledgeCorrected'])
                ? { knowledgeCorrected: args['knowledgeCorrected'].map(String) }
                : {}),
              ...(Array.isArray(args['lessonsLearned'])
                ? { lessonsLearned: args['lessonsLearned'].map(String) }
                : {}),
              ...(Array.isArray(args['followUps'])
                ? { followUps: args['followUps'] as Partial<TaskWrapupFollowUp>[] }
                : {}),
              ...(args['replaceFollowUps'] === true ? { replaceFollowUps: true } : {}),
              ...(Array.isArray(args['externalSyncNotes'])
                ? { externalSyncNotes: args['externalSyncNotes'].map(String) }
                : {}),
            });

            let resolvedPrior:
              | { readonly taskCode: string; readonly followUps: readonly TaskWrapupFollowUp[] }
              | undefined;
            if (
              typeof args['resolveFromTaskRef'] === 'string' &&
              args['resolveFromTaskRef'].trim() &&
              Array.isArray(args['resolveFollowUpIds']) &&
              args['resolveFollowUpIds'].length > 0
            ) {
              const priorTask = app.planner.getTask(args['resolveFromTaskRef'].trim());
              const rawStatus =
                typeof args['resolveStatus'] === 'string'
                  ? args['resolveStatus'].trim().toLowerCase()
                  : 'resolved';
              const targetStatus: WrapupFollowUpStatus = (
                WRAPUP_FOLLOWUP_STATUSES as readonly string[]
              ).includes(rawStatus)
                ? (rawStatus as WrapupFollowUpStatus)
                : 'resolved';
              const updatedPrior = app.store.resolveTaskWrapupFollowUps(
                priorTask.id,
                args['resolveFollowUpIds'].map(String),
                {
                  status: targetStatus,
                  linkedTaskCode: task.code,
                },
              );
              if (updatedPrior) {
                resolvedPrior = {
                  taskCode: priorTask.code,
                  followUps: updatedPrior.followUps,
                };
              }
            }

            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  wrapup: record,
                  ...(resolvedPrior ? { resolvedPrior } : {}),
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

      const listWrapupsTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_list_wrapups',
        description:
          'List recent task wrap-up records in the current domain (knowledge added, knowledge corrected, lessons learned, and open gaps/follow-ups).',
        parameters: {
          type: 'object',
          properties: {
            onlyOpenFollowUps: {
              type: 'boolean',
              description: 'Set true to return only wrap-ups with unresolved (status=open) follow-ups/gaps',
            },
            limit: {
              type: 'number',
              description: 'Max records to return (default 10, max 50)',
            },
          },
        },
        execute(args) {
          try {
            const onlyWithOpenFollowUps = args['onlyOpenFollowUps'] === true;
            const limit = typeof args['limit'] === 'number' ? args['limit'] : 10;
            const wrapups = app.store.listDomainTaskWrapups(ctx.domainId, {
              limit,
              onlyWithOpenFollowUps,
            });
            const openFollowUpCount = wrapups.reduce(
              (acc, w) => acc + w.followUps.filter((f) => f.status === 'open').length,
              0,
            );
            return {
              content: JSON.stringify(
                {
                  domain: ctx.domainSlug,
                  count: wrapups.length,
                  openFollowUpCount,
                  wrapups,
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

      const worktreeStatusTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'readonly',
        name: 'orch_worktree_status',
        description:
          'Inspect Git worktree status for a specific task (path, branch, base, dirty/untracked/unmerged counts) or list all worktrees in the current domain and repository.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: {
              type: 'string',
              description: 'Optional task code/id to inspect; omit to inspect active task or list domain/repo worktrees',
            },
            listAll: {
              type: 'boolean',
              description: 'Set true to list all repository and domain task worktrees',
            },
          },
        },
        async execute(args) {
          try {
            if (args['listAll'] === true) {
              const overview = await app.worktrees.listDomainWorktrees({
                domainSlug: ctx.domainSlug,
                cwd: ctx.cwd,
              });
              return { content: JSON.stringify({ ok: true, ...overview }, null, 2), isError: false };
            }
            const explicitRef =
              typeof args['taskRef'] === 'string' && args['taskRef'].trim()
                ? args['taskRef'].trim()
                : undefined;
            const activeRef = explicitRef ?? ctx.getActiveTaskCode?.() ?? ctx.taskCode ?? resolveLiveTaskId(ctx);
            if (!activeRef) {
              const overview = await app.worktrees.listDomainWorktrees({
                domainSlug: ctx.domainSlug,
                cwd: ctx.cwd,
              });
              return { content: JSON.stringify({ ok: true, ...overview }, null, 2), isError: false };
            }
            const inspected = await app.worktrees.inspectTaskWorktree(activeRef);
            return {
              content: JSON.stringify(
                {
                  ok: true,
                  autoWorktreeEnabled: app.worktrees.isAutoWorktreeEnabled(),
                  taskCode: inspected.task.code,
                  cwd: inspected.task.cwd,
                  worktree: inspected.worktree ?? null,
                  live: inspected.live ?? null,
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

      const prepareWorktreeTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'orchestrator_plan',
        name: 'orch_prepare_worktree',
        description:
          'Create or reuse an isolated Git worktree (under `.worktrees/`) for a task and bind task/session cwd to it. Pass `targetRepoCwd` when working inside a multi-repo workspace targeting a sub-repository.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Optional task code/id (defaults to active task)' },
            targetRepoCwd: {
              type: 'string',
              description: 'Optional path to the target Git repository (useful in multi-repo workspaces)',
            },
            baseRef: { type: 'string', description: 'Optional base Git ref (defaults to HEAD)' },
            branchName: { type: 'string', description: 'Optional custom task branch name' },
          },
        },
        async execute(args) {
          if (ctx.permissionMode === 'readonly') {
            return {
              content: 'Blocked orch_prepare_worktree in readonly permission mode.',
              isError: true,
            };
          }
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const task = app.planner.getTask(ref);
            if (task.policy.phaseGate === 'readonly_only') {
              return {
                content: `Task '${task.code}' is locked read-only (phaseGate=readonly_only). Unlock via orch_update_task_policy before preparing a worktree.`,
                isError: true,
              };
            }
            const res = await app.worktrees.ensureTaskWorktree(task.id, {
              useWorktree: true,
              recreateIfCleaned: true,
              ...(typeof args['targetRepoCwd'] === 'string' && args['targetRepoCwd'].trim()
                ? { targetRepoCwd: args['targetRepoCwd'].trim() }
                : {}),
              ...(typeof args['baseRef'] === 'string' && args['baseRef'].trim()
                ? { baseRef: args['baseRef'].trim() }
                : {}),
              ...(typeof args['branchName'] === 'string' && args['branchName'].trim()
                ? { branchName: args['branchName'].trim() }
                : {}),
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: res.status === 'created' || res.status === 'reused',
                  status: res.status,
                  ...(res.reason ? { reason: res.reason } : {}),
                  taskCode: res.task.code,
                  cwd: res.task.cwd,
                  worktree: res.worktree ?? null,
                },
                null,
                2,
              ),
              isError: res.status === 'failed',
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const cleanupWorktreeTool: RegisteredPluginTool = {
        pluginId: 'orchestrator',
        tier: 'side_effect',
        name: 'orch_cleanup_worktree',
        description:
          'Safely remove a task Git worktree and delete its merged/untouched task branch, restoring task cwd to source repo. Refuses dirty or unmerged worktrees unless `force: true` is explicitly passed after user confirmation.',
        parameters: {
          type: 'object',
          properties: {
            taskRef: { type: 'string', description: 'Optional task code/id (defaults to active task)' },
            deleteBranch: {
              type: 'boolean',
              description: 'Delete the task branch after removing worktree (default true)',
            },
            force: {
              type: 'boolean',
              description:
                'Force removal even if dirty or unmerged (DANGEROUS: requires explicit user confirmation)',
            },
          },
        },
        async execute(args) {
          try {
            const ref = resolveTargetTaskRef(ctx, args['taskRef']);
            const res = await app.worktrees.cleanupTaskWorktree(ref, {
              ...(typeof args['deleteBranch'] === 'boolean'
                ? { deleteBranch: args['deleteBranch'] }
                : {}),
              ...(args['force'] === true ? { force: true } : {}),
            });
            ctx.processControl?.onStateChanged?.();
            return {
              content: JSON.stringify(
                {
                  ok: res.result.ok,
                  taskCode: res.task.code,
                  cwd: res.task.cwd,
                  removedWorktree: res.result.removedWorktree,
                  deletedBranch: res.result.deletedBranch,
                  ...(res.result.reason ? { reason: res.result.reason } : {}),
                  message: res.result.message,
                  status: res.result.status,
                },
                null,
                2,
              ),
              isError: !res.result.ok,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      return [
        listTasksTool,
        getOverviewTool,
        listHandoffsTool,
        getTaskResultTool,
        ackHandoffTool,
        getReviewPrefsTool,
        runReviewTool,
        recordWrapupTool,
        listWrapupsTool,
        worktreeStatusTool,
        prepareWorktreeTool,
        cleanupWorktreeTool,
        listAgentsTool,
        listRolesTool,
        consultRoleTool,
        conveneCouncilTool,
        delegateRoleTool,
        checkDelegationsTool,
        createTaskTool,
        updateTaskPolicyTool,
        transitionTaskTool,
        completeTaskTool,
        selectTaskTool,
        savePlanTool,
        approvePlanTool,
        setSubtasksTool,
        assignWorkerTool,
        saveCheckpointTool,
        resumeTaskTool,
        archiveTaskTool,
        pauseTaskTool,
        abortTaskTool,
        completeSubtaskTool,
        dispatchTaskTool,
        checkTasksTool,
        runTaskTool,
        runSubtaskTool,
        retrySubtaskTool,
      ];
    },
  };
}

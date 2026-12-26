import type { HarnessEvent } from 'harnix';
import type {
  AgentExecutionPort,
  InteractivePermissionPrompt,
} from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { parseAndValidatePlan } from '../domain/plan-parser.js';
import { isAbortError } from '../domain/task-state-machine.js';
import {
  assessOrchestratorInput,
  canTransitionTask,
  DEFAULT_UI_PREFERENCES,
  evaluateTaskTransition,
  formatTaskPolicyCompact,
  getAllowedNextStatuses,
  getTaskLaunchPreset,
  inferTierFromPolicy,
  normalizePermissionMode,
  resolvePresetLaunchConfig,
  resolveTaskPolicy,
  resolveTaskQueryFromList,
  searchTaskCandidates,
  TASK_TIER_PRESETS,
  type AgentBinding,
  type PermissionMode,
  type ReasoningEffort,
  type Task,
  type TaskArchiveFilter,
  type TaskExecutionPolicy,
  type TaskExecutionPolicyPatch,
  type TaskPlan,
  type TaskPreset,
  type TaskQueryResolution,
  type TaskSearchMatch,
  type TaskStatus,
  type TaskTier,
  type TaskTransitionActor,
  type TaskTransitionContext,
  type TaskTransitionRecord,
  type UiPreferences,
} from '../domain/types.js';
import type { ChatService } from './chat-service.js';
import type { DomainService } from './domain-service.js';

const UI_PREFERENCES_KEY = 'ui_preferences';

const PLAN_SYSTEM_PROMPT = `You are the Lead Solution Architect inside orc (an open-source multi-agent task orchestration workbench).
Your job is to analyze a concrete engineering or workflow problem and produce an actionable, structured Markdown plan.

STRICT OUTPUT REQUIREMENT:
Your Markdown plan MUST contain these exact 4 level-2 headings, each with substantive, concrete content:
## 问题分析
(Root cause, context, constraints, and key assumptions)

## 实施步骤
(Numbered, concrete, actionable steps that can be split into independent subtasks)

## 风险与应对
(Key technical or execution risks with concrete mitigations and rollback approach)

## 验收标准
(Concrete, checkable criteria and commands/outputs to verify completion)

Do not skip any of the 4 sections. Keep the plan crisp, concrete, and ready for execution by coding agents.`;

export interface CreateTaskOptions {
  readonly domainSlug?: string;
  readonly title: string;
  readonly problem: string;
  readonly cwd?: string;
  readonly useWorktree?: boolean;
  readonly preset?: TaskPreset;
  readonly tier?: TaskTier;
  readonly policy?: Partial<TaskExecutionPolicy>;
  readonly permissionMode?: PermissionMode;
  readonly autoCreated?: boolean;
  readonly routeReason?: string;
  readonly originSessionId?: string;
  readonly binding?: AgentBinding;
}

export interface TransitionTaskOptions {
  readonly reason?: string;
  readonly actor?: TaskTransitionActor;
  readonly verificationSummary?: string;
  readonly allowAutoVerifyStep?: boolean;
}

export interface UpdateTaskPolicyOptions {
  readonly reason?: string;
  readonly actor?: TaskTransitionActor;
}

export interface CompleteTaskOptions {
  readonly verificationSummary?: string;
  readonly reason?: string;
  readonly actor?: TaskTransitionActor;
}

export interface GeneratePlanOptions {
  readonly overrideBinding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export class PlannerService {
  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly chat: ChatService,
    _bridge: AgentExecutionPort,
  ) {}

  private resolveDefaultPermissionMode(): PermissionMode {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return normalizePermissionMode(raw?.permissionMode) ?? DEFAULT_UI_PREFERENCES.permissionMode;
  }

  resolveTaskPermissionMode(taskRef: string, override?: PermissionMode): PermissionMode {
    if (override) return override;
    const task = this.getTask(taskRef);
    return task.permissionMode ?? this.resolveDefaultPermissionMode();
  }

  setTaskPermissionMode(taskRef: string, permissionMode: PermissionMode): Task {
    const task = this.getTask(taskRef);
    if (task.permissionMode === permissionMode) return task;
    return this.store.updateTask(task.id, { permissionMode });
  }

  createTask(options: CreateTaskOptions): Task {
    const domain = this.domains.resolve(options.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options.cwd);
    const resolvedPreset = options.preset
      ? resolvePresetLaunchConfig(options.preset, {
          ...(options.tier ? { tier: options.tier } : {}),
          ...(options.policy ? { policy: options.policy } : {}),
          ...(options.routeReason ? { routeReason: options.routeReason } : {}),
        })
      : undefined;
    const tier =
      resolvedPreset?.tier ??
      options.tier ??
      (options.policy
        ? inferTierFromPolicy(resolveTaskPolicy('medium', options.policy))
        : 'medium');
    const effectivePolicy: Partial<TaskExecutionPolicy> | undefined =
      options.useWorktree === false
        ? { ...(resolvedPreset?.policy ?? options.policy ?? {}), noWorktree: true }
        : (resolvedPreset?.policy ?? options.policy);
    const effectiveRouteReason = resolvedPreset?.routeReason ?? options.routeReason;
    const permissionMode =
      options.permissionMode ?? options.binding?.permissionMode ?? this.resolveDefaultPermissionMode();
    return this.store.createTask({
      domainId: domain.id,
      domainSlug: domain.slug,
      title: options.title.replace(/\s+/gu, ' ').trim(),
      problem: options.problem.trim(),
      cwd,
      tier,
      ...(effectivePolicy ? { policy: effectivePolicy } : {}),
      permissionMode,
      ...(options.autoCreated !== undefined ? { autoCreated: options.autoCreated } : {}),
      ...(effectiveRouteReason ? { routeReason: effectiveRouteReason } : {}),
      ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
      ...(options.binding ? { orchestratorBinding: options.binding } : {}),
    });
  }

  promoteSessionToTask(
    sessionId: string,
    options?: {
      readonly title?: string;
      readonly problem?: string;
      readonly cwd?: string;
      readonly tier?: TaskTier;
      readonly policy?: Partial<TaskExecutionPolicy>;
      readonly permissionMode?: PermissionMode;
      readonly routeReason?: string;
      readonly binding?: AgentBinding;
    },
  ): Task {
    const session = this.chat.getSession(sessionId);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    const transcript = this.chat.buildPromotionProblemSummary(session.id);
    const problem = options?.problem?.trim() || transcript || session.title;
    const title = options?.title?.trim() || session.title || 'Promoted Task';

    let tier = options?.tier;
    let policy = options?.policy;
    let routeReason = options?.routeReason;
    if (!tier && !policy) {
      const assessed = assessOrchestratorInput(problem);
      if (assessed.classification !== 'conversation') {
        tier = assessed.recommendedTier;
        policy = assessed.recommendedPolicy;
        routeReason = routeReason ?? assessed.routeReason;
      }
    }

    const permissionMode =
      options?.permissionMode ??
      options?.binding?.permissionMode ??
      session.binding?.permissionMode ??
      this.resolveDefaultPermissionMode();

    return this.store.createTask({
      domainId: domain.id,
      domainSlug: domain.slug,
      title,
      problem,
      cwd: options?.cwd ?? session.cwd,
      ...(tier ? { tier } : {}),
      ...(policy ? { policy } : {}),
      permissionMode,
      ...(routeReason ? { routeReason } : {}),
      originSessionId: session.id,
      ...(options?.binding
        ? { orchestratorBinding: options.binding }
        : session.binding
          ? { orchestratorBinding: session.binding }
          : {}),
    });
  }

  buildTransitionContext(
    taskId: string,
    extra?: Partial<TaskTransitionContext>,
  ): TaskTransitionContext {
    const plan = this.store.getTaskPlan(taskId);
    const subtasks = this.store.listSubtasks(taskId);
    return {
      hasApprovedPlan: plan?.status === 'approved',
      hasPendingDraftPlan: plan?.status === 'draft',
      subtaskCount: subtasks.length,
      ...(extra ?? {}),
    };
  }

  getAllowedNextStatuses(taskRef: string): readonly TaskStatus[] {
    const task = this.getTask(taskRef);
    return getAllowedNextStatuses(task, this.buildTransitionContext(task.id));
  }

  listTaskTransitions(taskRef: string, limit = 50): TaskTransitionRecord[] {
    const task = this.getTask(taskRef);
    return this.store.listTaskTransitions(task.id, limit);
  }

  transitionTask(
    taskRef: string,
    toStatus: TaskStatus,
    options: TransitionTaskOptions = {},
  ): { readonly task: Task; readonly transitions: readonly TaskTransitionRecord[] } {
    const task = this.getTask(taskRef);
    const verificationSummary = options.verificationSummary?.trim();
    const ctx = this.buildTransitionContext(task.id, {
      hasVerificationEvidence: Boolean(verificationSummary || task.verificationSummary?.trim()),
      ...(options.allowAutoVerifyStep !== undefined
        ? { allowAutoVerifyStep: options.allowAutoVerifyStep }
        : {}),
    });

    const evalRes = evaluateTaskTransition(task, toStatus, ctx);
    if (!evalRes.allowed) {
      throw new Error(
        `Cannot transition task '${task.code}' from '${task.status}' to '${toStatus}': ${evalRes.reason}${evalRes.suggestion ? ` ${evalRes.suggestion}` : ''}`,
      );
    }

    const recorded: TaskTransitionRecord[] = [];
    if (task.status === toStatus) {
      const updated =
        verificationSummary && verificationSummary !== task.verificationSummary
          ? this.store.updateTask(task.id, { verificationSummary })
          : task;
      return { task: updated, transitions: recorded };
    }

    const actor = options.actor ?? 'system';
    let currentStatus = task.status;

    if (evalRes.impliedIntermediateStatus) {
      const mid = evalRes.impliedIntermediateStatus;
      this.store.updateTask(task.id, {
        status: mid,
        ...(verificationSummary ? { verificationSummary } : {}),
      });
      recorded.push(
        this.store.recordTaskTransition({
          taskId: task.id,
          fromStatus: currentStatus,
          toStatus: mid,
          fromTier: task.tier,
          toTier: task.tier,
          reason: options.reason ? `${options.reason} (auto-verify step)` : 'Auto-entered verifying stage',
          actor,
        }),
      );
      currentStatus = mid;
    }

    const updated = this.store.updateTask(task.id, {
      status: toStatus,
      ...(verificationSummary ? { verificationSummary } : {}),
    });
    recorded.push(
      this.store.recordTaskTransition({
        taskId: task.id,
        fromStatus: currentStatus,
        toStatus,
        fromTier: task.tier,
        toTier: updated.tier,
        ...(options.reason ? { reason: options.reason } : {}),
        actor,
      }),
    );

    return { task: updated, transitions: recorded };
  }

  /**
   * Dynamically upgrades, downgrades, or customizes a task's Execution Policy & tier label
   * mid-flight without losing task context, plans, todos, or checkpoints.
   */
  updateTaskPolicy(
    taskRef: string,
    patch: TaskExecutionPolicyPatch,
    options: UpdateTaskPolicyOptions = {},
  ): Task {
    const task = this.getTask(taskRef);
    const hasDimensionPatch =
      patch.planMode !== undefined ||
      patch.executionMode !== undefined ||
      patch.verificationMode !== undefined ||
      patch.requireExplore !== undefined ||
      patch.preset !== undefined ||
      patch.workflow !== undefined ||
      patch.phaseGate !== undefined ||
      patch.noWorktree !== undefined;

    const presetSpec = patch.preset ? getTaskLaunchPreset(patch.preset) : undefined;
    const basePolicy = patch.tier
      ? TASK_TIER_PRESETS[patch.tier]
      : presetSpec
        ? presetSpec.policy
        : task.policy;
    const nextPlanMode = patch.planMode ?? basePolicy.planMode;
    const nextExecutionMode = patch.executionMode ?? basePolicy.executionMode;
    const nextVerificationMode = patch.verificationMode ?? basePolicy.verificationMode;
    const nextRequireExplore =
      patch.requireExplore !== undefined ? patch.requireExplore : basePolicy.requireExplore;
    const nextPreset =
      patch.preset === null ? undefined : (patch.preset ?? task.policy.preset);
    const nextWorkflow =
      patch.workflow === null ? undefined : (patch.workflow ?? task.policy.workflow);

    const rawNextPhaseGate =
      patch.phaseGate !== undefined
        ? patch.phaseGate
        : presetSpec
          ? presetSpec.policy.phaseGate
          : task.policy.phaseGate === 'plan_approval' && nextPlanMode !== 'formal'
            ? 'none'
            : task.policy.phaseGate;

    const nextNoWorktree =
      patch.noWorktree !== undefined ? patch.noWorktree : task.policy.noWorktree;

    const nextPolicy: TaskExecutionPolicy = {
      planMode: nextPlanMode,
      executionMode: nextExecutionMode,
      verificationMode: nextVerificationMode,
      ...(nextRequireExplore ? { requireExplore: true } : {}),
      ...(nextPreset ? { preset: nextPreset } : {}),
      ...(nextWorkflow && nextWorkflow !== 'orchestrator' ? { workflow: nextWorkflow } : {}),
      ...(rawNextPhaseGate && rawNextPhaseGate !== 'none' ? { phaseGate: rawNextPhaseGate } : {}),
      ...(nextNoWorktree ? { noWorktree: true } : {}),
    };
    const nextTier: TaskTier =
      patch.tier ??
      (presetSpec &&
      patch.planMode === undefined &&
      patch.executionMode === undefined &&
      patch.verificationMode === undefined
        ? presetSpec.tier
        : hasDimensionPatch
          ? inferTierFromPolicy(nextPolicy)
          : task.tier);

    const updated = this.store.updateTask(task.id, {
      tier: nextTier,
      policy: nextPolicy,
      ...(options.reason?.trim() ? { routeReason: options.reason.trim() } : {}),
    });

    this.store.recordTaskTransition({
      taskId: task.id,
      fromStatus: task.status,
      toStatus: updated.status,
      fromTier: task.tier,
      toTier: updated.tier,
      reason:
        options.reason?.trim() ||
        `Policy updated: ${task.tier} -> ${updated.tier} (${formatTaskPolicyCompact(nextPolicy)})`,
      actor: options.actor ?? 'system',
    });

    return updated;
  }

  completeTask(taskRef: string, options: CompleteTaskOptions = {}): Task {
    const res = this.transitionTask(taskRef, 'completed', {
      ...(options.verificationSummary ? { verificationSummary: options.verificationSummary } : {}),
      reason: options.reason ?? 'Task verified and completed',
      actor: options.actor ?? 'system',
      allowAutoVerifyStep: true,
    });
    return res.task;
  }

  getTask(ref: string): Task {
    const task = this.store.getTaskByRef(ref);
    if (!task) throw new Error(`Task '${ref}' not found`);
    return task;
  }

  listTasks(
    domainSlug?: string,
    allDomains = false,
    options?: { readonly archived?: TaskArchiveFilter },
  ): Task[] {
    const filterOpts = options?.archived ? { archived: options.archived } : undefined;
    if (allDomains) return this.store.listTasks(undefined, filterOpts);
    const domain = this.domains.resolve(domainSlug);
    return this.store.listTasks(domain.id, filterOpts);
  }

  listArchivedTasks(domainSlug?: string, allDomains = false): Task[] {
    return this.listTasks(domainSlug, allDomains, { archived: 'only' });
  }

  searchTasks(
    query: string,
    options?: {
      readonly domainSlug?: string;
      readonly allDomains?: boolean;
      readonly archived?: TaskArchiveFilter;
    },
  ): TaskSearchMatch<Task>[] {
    const tasks = this.listTasks(
      options?.domainSlug,
      Boolean(options?.allDomains),
      options?.archived ? { archived: options.archived } : undefined,
    );
    return searchTaskCandidates(tasks, query);
  }

  resolveTaskQuery(
    query: string,
    options?: {
      readonly domainSlug?: string;
      readonly allDomains?: boolean;
      readonly archived?: TaskArchiveFilter;
    },
  ): TaskQueryResolution {
    const trimmed = query.trim();
    if (!trimmed) {
      return { kind: 'none', query: trimmed };
    }
    const archived = options?.archived ?? 'exclude';
    const exact = this.store.getTaskByRef(trimmed);
    if (exact) {
      const exactAllowed =
        archived === 'all' ||
        (archived === 'only' ? Boolean(exact.archivedAt) : !exact.archivedAt);
      if (exactAllowed) {
        return { kind: 'exact', task: exact };
      }
    }
    const tasks = this.listTasks(options?.domainSlug, Boolean(options?.allDomains), { archived });
    return resolveTaskQueryFromList(tasks, trimmed);
  }

  resolveTaskOrThrow(
    query: string,
    options?: {
      readonly domainSlug?: string;
      readonly allDomains?: boolean;
      readonly archived?: TaskArchiveFilter;
    },
  ): Task {
    const resolved = this.resolveTaskQuery(query, options);
    if (resolved.kind === 'exact' || resolved.kind === 'unique') {
      return resolved.task;
    }
    if (resolved.kind === 'ambiguous') {
      const preview = resolved.matches
        .slice(0, 6)
        .map((m) => `${m.item.code} (${m.item.title})`)
        .join(', ');
      throw new Error(
        `Multiple tasks match '${resolved.query}': ${preview}. Specify a task code or a more specific query.`,
      );
    }
    throw new Error(`Task '${query}' not found`);
  }

  archiveTask(
    taskRef: string,
    options?: { readonly reason?: string; readonly actor?: TaskTransitionActor },
  ): Task {
    const task = this.getTask(taskRef);
    if (task.archivedAt) {
      return task;
    }
    const archivedAt = new Date().toISOString();
    const updated = this.store.updateTask(task.id, { archivedAt });
    this.store.recordTaskTransition({
      taskId: task.id,
      fromStatus: task.status,
      toStatus: updated.status,
      fromTier: task.tier,
      toTier: updated.tier,
      reason: options?.reason?.trim() ? `Archived: ${options.reason.trim()}` : 'Archived task',
      actor: options?.actor ?? 'user',
    });
    return updated;
  }

  unarchiveTask(
    taskRef: string,
    options?: { readonly reason?: string; readonly actor?: TaskTransitionActor },
  ): Task {
    const task = this.getTask(taskRef);
    if (!task.archivedAt) {
      return task;
    }
    const updated = this.store.updateTask(task.id, { archivedAt: null });
    this.store.recordTaskTransition({
      taskId: task.id,
      fromStatus: task.status,
      toStatus: updated.status,
      fromTier: task.tier,
      toTier: updated.tier,
      reason: options?.reason?.trim() || 'Unarchived task',
      actor: options?.actor ?? 'user',
    });
    return updated;
  }

  renameTask(taskRef: string, newTitle: string): Task {
    const clean = newTitle.trim();
    if (!clean) {
      throw new Error('New task title cannot be empty.');
    }
    const task = this.getTask(taskRef);
    const updated = this.store.updateTask(task.id, { title: clean });
    if (this.store.getSession(task.orchestratorSessionId)) {
      this.store.updateSession(task.orchestratorSessionId, {
        title: `[${updated.code}] ${clean}`,
      });
    }
    return updated;
  }

  cancelTask(
    taskRef: string,
    options?: { readonly reason?: string; readonly actor?: TaskTransitionActor },
  ): Task {
    const task = this.getTask(taskRef);
    if (task.status === 'cancelled') {
      return task;
    }
    if (task.status === 'completed') {
      throw new Error(
        `Task '${task.code}' is already completed. Archive it instead via '$task archive ${task.code}'.`,
      );
    }
    return this.transitionTask(task.id, 'cancelled', {
      reason: options?.reason?.trim() || 'Cancelled by user',
      actor: options?.actor ?? 'user',
    }).task;
  }

  deleteTask(taskRef: string): {
    readonly task: Task;
    readonly ownedSessionIds: readonly string[];
  } {
    const task = this.getTask(taskRef);
    if (!task.archivedAt) {
      throw new Error(
        `Cannot delete unarchived task '${task.code}'. Archive it first (e.g. '$task archive ${task.code}' or 'orc task archive ${task.code}'), then delete it from the Task Archive page.`,
      );
    }
    const res = this.store.deleteTask(task.id);
    if (!res.deleted) {
      throw new Error(`Task '${taskRef}' not found`);
    }
    return {
      task,
      ownedSessionIds: res.ownedSessionIds,
    };
  }

  pruneClosedTasks(options?: {
    readonly domainSlug?: string;
    readonly includeFailed?: boolean;
    readonly skipTaskIds?: ReadonlySet<string>;
  }): readonly { readonly task: Task; readonly ownedSessionIds: readonly string[] }[] {
    const tasks = this.listTasks(options?.domainSlug, false, { archived: 'only' });
    const targets = tasks.filter((t) => {
      if (options?.skipTaskIds?.has(t.id)) return false;
      if (t.status === 'completed' || t.status === 'cancelled') return true;
      return Boolean(options?.includeFailed && t.status === 'failed');
    });
    const removed: Array<{ readonly task: Task; readonly ownedSessionIds: readonly string[] }> = [];
    for (const task of targets) {
      const res = this.store.deleteTask(task.id);
      if (res.deleted) {
        removed.push({ task, ownedSessionIds: res.ownedSessionIds });
      }
    }
    return removed;
  }

  getActivePlan(taskRef: string): TaskPlan | undefined {
    const task = this.getTask(taskRef);
    return this.store.getTaskPlan(task.id, task.activePlanVersion ?? undefined);
  }

  listPlans(taskRef: string): TaskPlan[] {
    const task = this.getTask(taskRef);
    return this.store.listTaskPlans(task.id);
  }

  async generatePlan(
    taskRef: string,
    options: GeneratePlanOptions = {},
  ): Promise<{ readonly task: Task; readonly plan: TaskPlan; readonly warnings: readonly string[] }> {
    const task = this.getTask(taskRef);
    if (!canTransitionTask(task.status, 'planning')) {
      throw new Error(`Cannot plan task '${task.code}' from status '${task.status}'.`);
    }
    this.transitionTask(task.id, 'planning', {
      reason: 'Generating structured 4-section plan',
      actor: 'orchestrator',
    });

    const prompt = [
      `Task: ${task.code} — ${task.title}`,
      `Working Directory: ${task.cwd}`,
      '',
      'Problem Statement:',
      task.problem,
      '',
      'Please produce the structured 4-section Markdown implementation plan now.',
    ].join('\n');

    return this.runPlanningTurn(task, prompt, options);
  }

  async revisePlan(
    taskRef: string,
    feedback: string,
    options: GeneratePlanOptions = {},
  ): Promise<{ readonly task: Task; readonly plan: TaskPlan; readonly warnings: readonly string[] }> {
    const task = this.getTask(taskRef);
    const currentPlan = this.store.getTaskPlan(task.id, task.activePlanVersion ?? undefined);
    if (!currentPlan) {
      throw new Error(`Task '${task.code}' has no existing plan to revise. Run plan generation first.`);
    }

    this.transitionTask(task.id, 'planning', {
      reason: `Revising Plan v${currentPlan.version}`,
      actor: 'orchestrator',
    });
    const prompt = [
      `Please revise Plan v${currentPlan.version} for task ${task.code} based on this feedback:`,
      feedback.trim(),
      '',
      'Output the complete updated Markdown plan containing all 4 required sections (## 问题分析, ## 实施步骤, ## 风险与应对, ## 验收标准).',
    ].join('\n');

    return this.runPlanningTurn(task, prompt, options);
  }

  private async runPlanningTurn(
    task: Task,
    prompt: string,
    options: GeneratePlanOptions,
  ): Promise<{ readonly task: Task; readonly plan: TaskPlan; readonly warnings: readonly string[] }> {
    const warnings: string[] = [];
    const permissionMode: PermissionMode = options.permissionMode ?? 'readonly';

    try {
      const first = await this.chat.sendMessage({
        sessionId: task.orchestratorSessionId,
        input: prompt,
        ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
        permissionMode,
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        systemPromptOverride: PLAN_SYSTEM_PROMPT,
        disableOutputMode: true,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      });
      warnings.push(...first.warnings);

      let markdown = first.reply.content;
      let parsed = parseAndValidatePlan(markdown);

      if (!parsed.valid && !options.signal?.aborted) {
        const repairPrompt = [
          `Your previous plan is missing required section(s): ${parsed.missingSections.join(', ')}.`,
          'Please output the complete revised Markdown plan with all 4 exact level-2 headings:',
          '## 问题分析',
          '## 实施步骤',
          '## 风险与应对',
          '## 验收标准',
        ].join('\n');

        const retry = await this.chat.sendMessage({
          sessionId: task.orchestratorSessionId,
          input: repairPrompt,
          ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
          permissionMode,
          ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          systemPromptOverride: PLAN_SYSTEM_PROMPT,
          disableOutputMode: true,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onEvent ? { onEvent: options.onEvent } : {}),
          ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
        });
        warnings.push(...retry.warnings);
        markdown = retry.reply.content;
        parsed = parseAndValidatePlan(markdown);
      }

      if (options.signal?.aborted) {
        const latest = this.store.getTaskById(task.id);
        if (latest && latest.status === 'planning') {
          this.transitionTask(task.id, 'paused', {
            reason: 'Plan generation aborted by caller',
            actor: 'system',
          });
        }
        throw new Error('Plan generation aborted by caller');
      }

      if (!parsed.valid || !parsed.sections) {
        this.transitionTask(task.id, 'failed', {
          reason: `Plan validation failed (missing: ${parsed.missingSections.join(', ')})`,
          actor: 'system',
        });
        throw new Error(
          `Generated plan failed validation. Missing required section(s): ${parsed.missingSections.join(', ')}`,
        );
      }

      const plan = this.store.createTaskPlan({
        taskId: task.id,
        markdown,
        sections: parsed.sections,
      });
      this.store.updateTask(task.id, { activePlanVersion: plan.version });
      const updatedTask = this.transitionTask(task.id, 'plan_ready', {
        reason: `Plan v${plan.version} ready for review`,
        actor: 'orchestrator',
      }).task;
      return { task: updatedTask, plan, warnings };
    } catch (err) {
      const latest = this.store.getTaskById(task.id);
      if (latest && latest.status === 'planning') {
        const targetStatus = isAbortError(err, options.signal) ? 'paused' : 'failed';
        this.transitionTask(task.id, targetStatus, {
          reason:
            targetStatus === 'paused'
              ? 'Plan generation cancelled by caller'
              : err instanceof Error
                ? err.message
                : String(err),
          actor: 'system',
        });
      }
      throw err;
    }
  }

  approvePlan(taskRef: string, version?: number): { readonly task: Task; readonly plan: TaskPlan } {
    const task = this.getTask(taskRef);
    const targetVersion = version ?? task.activePlanVersion;
    if (targetVersion === null) {
      throw new Error(`Task '${task.code}' has no plan yet. Generate a plan before approving.`);
    }
    if (task.status !== 'draft' && task.status !== 'exploring') {
      const gate = evaluateTaskTransition(task, 'approved', this.buildTransitionContext(task.id));
      if (!gate.allowed) {
        throw new Error(
          `Cannot approve plan for task '${task.code}' from status '${task.status}': ${gate.reason}${gate.suggestion ? ` ${gate.suggestion}` : ''}`,
        );
      }
    }
    const prevStatus = task.status;
    const plan = this.store.approveTaskPlan(task.id, targetVersion);
    const updated = this.getTask(task.id);
    if (prevStatus !== 'approved') {
      this.store.recordTaskTransition({
        taskId: task.id,
        fromStatus: prevStatus,
        toStatus: 'approved',
        fromTier: task.tier,
        toTier: updated.tier,
        reason: `Approved Plan v${plan.version}`,
        actor: 'user',
      });
    }
    return { task: updated, plan };
  }
}

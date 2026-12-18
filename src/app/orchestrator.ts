import type { HarnessEvent } from 'harnix';
import { z } from 'zod';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  getRunnableSubtasks,
  isSubtaskBlockedByFailure,
  validateSubtaskDag,
} from '../domain/dag.js';
import {
  isSpecialistRoleId,
  parseRoleAssignReference,
  type SpecialistRoleId,
} from '../domain/roles.js';
import {
  formatBinding,
  parseBindingSpec,
  type AgentBinding,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type RunEventRecord,
  type RunRecord,
  type Subtask,
  type Task,
  type TaskCheckpoint,
  type TaskPlan,
  type WorkerEntry,
} from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { ChatService, SendMessageResult } from './chat-service.js';
import type { CheckpointService, TaskResumeSnapshot } from './checkpoint-service.js';
import type { DelegationService } from './delegation-service.js';
import type { PlannerService } from './planner-service.js';
import type { RoleService } from './role-service.js';

const SplitSubtaskSchema = z.object({
  key: z.string().min(1).max(24),
  title: z.string().min(1),
  objective: z.string().min(1),
  acceptance: z.string().default(''),
  dependsOn: z.array(z.string()).default([]),
  recommendedRole: z.string().optional(),
  recommendedAgent: z.string().optional(),
});

const SplitPayloadSchema = z.array(SplitSubtaskSchema).min(1);

export interface ManualSubtaskInput {
  readonly key: string;
  readonly title: string;
  readonly objective: string;
  readonly acceptance?: string;
  readonly dependsOn?: readonly string[];
  readonly roleId?: SpecialistRoleId;
  readonly binding?: AgentBinding;
}

export interface SubtaskRunCallbacks {
  readonly onSubtaskStart?: (subtask: Subtask, agentRef: string, model?: string) => void;
  readonly onSubtaskEvent?: (subtask: Subtask, event: HarnessEvent) => void | Promise<void>;
  readonly onSubtaskFinish?: (subtask: Subtask, warnings: readonly string[]) => void;
  readonly onSubtaskError?: (subtask: Subtask, error: string) => void;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export interface RunTaskOptions extends SubtaskRunCallbacks {
  readonly concurrency?: number;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly continueOnError?: boolean;
  readonly signal?: AbortSignal;
}

export interface TaskOverview {
  readonly task: Task;
  readonly plan?: TaskPlan;
  readonly subtasks: readonly Subtask[];
  readonly recentRuns: readonly RunRecord[];
}

function extractJsonArrayFromText(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  const candidate = fenced?.[1]?.trim() ?? text.trim();
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start < 0 || end <= start) {
    throw new Error('Could not locate a JSON array of subtasks in agent response.');
  }
  return JSON.parse(candidate.slice(start, end + 1)) as unknown;
}

function extractArtifactsFromOutput(text: string): string[] {
  const artifacts = new Set<string>();
  const lines = text.split(/\r?\n/u);
  for (const line of lines) {
    const m = /^\s*(?:[-*]\s*)?(?:ARTIFACTS?|FILES?|OUTPUTS?)\s*[:：]\s*(.+)$/iu.exec(line);
    if (m?.[1]) {
      for (const piece of m[1].split(/[,;]/u)) {
        const cleaned = piece.replace(/[`'"]/gu, '').trim();
        if (cleaned) artifacts.add(cleaned);
      }
    }
  }
  return [...artifacts];
}

function extractSummaryFromOutput(text: string): string {
  const m = /(?:^|\n)##?\s*(?:总结|摘要|Summary|Result)\s*\n+([\s\S]{10,800}?)(?:\n##?\s|$)/iu.exec(
    text,
  );
  if (m?.[1]) return m[1].trim();
  const trimmed = text.trim();
  return trimmed.length <= 600 ? trimmed : `${trimmed.slice(0, 597)}...`;
}

export class Orchestrator {
  constructor(
    private readonly store: SqliteStore,
    private readonly agents: AgentService,
    private readonly chat: ChatService,
    private readonly planner: PlannerService,
    private readonly checkpoints?: CheckpointService,
    private readonly roles?: RoleService,
    private readonly delegations?: DelegationService,
  ) {}

  getOverview(taskRef: string): TaskOverview {
    const task = this.planner.getTask(taskRef);
    const plan = this.store.getTaskPlan(task.id, task.activePlanVersion ?? undefined);
    const subtasks = this.store.listSubtasks(task.id);
    const recentRuns = this.store.listRuns({ taskId: task.id, limit: 20 });
    return {
      task,
      ...(plan ? { plan } : {}),
      subtasks,
      recentRuns,
    };
  }

  getLogs(
    taskRef: string,
    subtaskKey?: string,
  ): Array<{ readonly run: RunRecord; readonly events: readonly RunEventRecord[] }> {
    const task = this.planner.getTask(taskRef);
    const subtask = subtaskKey ? this.store.getSubtaskByKey(task.id, subtaskKey) : undefined;
    if (subtaskKey && !subtask) {
      throw new Error(`Subtask '${subtaskKey}' not found in task '${task.code}'.`);
    }
    const runs = this.store.listRuns({
      taskId: task.id,
      ...(subtask ? { subtaskId: subtask.id } : {}),
      limit: 20,
    });
    return runs.map((run) => ({
      run,
      events: this.store.listRunEvents(run.id),
    }));
  }

  listSubtasks(taskRef: string): Subtask[] {
    const task = this.planner.getTask(taskRef);
    return this.store.listSubtasks(task.id);
  }

  addSubtask(taskRef: string, input: ManualSubtaskInput): Subtask {
    const task = this.planner.getTask(taskRef);
    const existing = this.store.listSubtasks(task.id);
    const key = input.key.trim().toUpperCase();
    const deps = (input.dependsOn ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean);

    const candidateDag = [
      ...existing.map((s) => ({ key: s.key, dependsOn: s.dependsOn })),
      { key, dependsOn: deps },
    ];
    const check = validateSubtaskDag(candidateDag);
    if (!check.valid) {
      throw new Error(`Invalid subtask DAG: ${check.errors.join('; ')}`);
    }

    return this.store.createSubtask({
      taskId: task.id,
      domainId: task.domainId,
      taskCode: task.code,
      key,
      title: input.title.trim(),
      objective: input.objective.trim(),
      acceptance: input.acceptance?.trim() ?? '',
      dependsOn: deps,
      ...(input.roleId ? { roleId: input.roleId } : {}),
      ...(input.binding ? { binding: input.binding } : {}),
      cwd: task.cwd,
    });
  }

  replaceSubtasks(taskRef: string, inputs: readonly ManualSubtaskInput[]): Subtask[] {
    const task = this.planner.getTask(taskRef);
    const normalized = inputs.map((item) => ({
      ...item,
      key: item.key.trim().toUpperCase(),
      dependsOn: (item.dependsOn ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean),
    }));

    const check = validateSubtaskDag(
      normalized.map((n) => ({ key: n.key, dependsOn: n.dependsOn })),
    );
    if (!check.valid) {
      throw new Error(`Invalid subtask DAG: ${check.errors.join('; ')}`);
    }

    this.store.deleteSubtasksForTask(task.id);
    return normalized.map((item) =>
      this.store.createSubtask({
        taskId: task.id,
        domainId: task.domainId,
        taskCode: task.code,
        key: item.key,
        title: item.title.trim(),
        objective: item.objective.trim(),
        acceptance: item.acceptance?.trim() ?? '',
        dependsOn: item.dependsOn,
        ...(item.roleId ? { roleId: item.roleId } : {}),
        ...(item.binding ? { binding: item.binding } : {}),
        cwd: task.cwd,
      }),
    );
  }

  /**
   * Uses the task's orchestrator agent (powered by harnix) to decompose the active/approved plan
   * into a validated DAG of subtasks.
   */
  async splitTaskWithAgent(
    taskRef: string,
    options?: {
      readonly overrideBinding?: AgentBinding;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
    },
  ): Promise<{ readonly subtasks: readonly Subtask[]; readonly warnings: readonly string[] }> {
    const task = this.planner.getTask(taskRef);
    const plan = this.store.getTaskPlan(task.id, task.activePlanVersion ?? undefined);
    if (!plan) {
      throw new Error(`Task '${task.code}' has no plan yet. Generate and approve a plan first.`);
    }

    const prompt = [
      `Decompose Plan v${plan.version} for task ${task.code} into 2 to 6 concrete, executable subtasks forming a DAG.`,
      'Return ONLY a valid JSON array inside a ```json code block, where each item has:',
      '- "key": short unique id like "S1", "S2", "S3"',
      '- "title": short imperative title',
      '- "objective": detailed executable instruction for the assigned agent',
      '- "acceptance": concrete checkable completion criteria',
      '- "dependsOn": array of upstream subtask keys (e.g. [] or ["S1"])',
      '',
      'Plan:',
      plan.markdown,
    ].join('\n');

    const res = await this.chat.sendMessage({
      sessionId: task.orchestratorSessionId,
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

    const inputs: ManualSubtaskInput[] = parsed.map((item) => {
      let roleId: SpecialistRoleId | undefined;
      if (item.recommendedRole) {
        const cleanRole = item.recommendedRole.trim().toLowerCase().replace(/^@/u, '');
        if (isSpecialistRoleId(cleanRole)) {
          roleId = cleanRole;
        }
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

    const subtasks = this.replaceSubtasks(task.id, inputs);
    return { subtasks, warnings: res.warnings };
  }

  assignSubtask(
    taskRef: string,
    subtaskKey: string,
    binding: AgentBinding | null,
    options?: { readonly roleId?: SpecialistRoleId | null },
  ): Subtask {
    const task = this.planner.getTask(taskRef);
    const subtask = this.store.getSubtaskByKey(task.id, subtaskKey);
    if (!subtask) {
      throw new Error(`Subtask '${subtaskKey}' not found in task '${task.code}'.`);
    }
    const domain = this.store.getDomainById(task.domainId);
    if (!domain) throw new Error(`Domain '${task.domainId}' not found`);

    if (binding) {
      // Validate binding against domain policy and configured providers/agents early
      this.agents.resolveBinding({
        domain,
        subtaskBinding: binding,
      });
    }

    return this.store.updateSubtask(subtask.id, {
      binding,
      ...(options?.roleId !== undefined ? { roleId: options.roleId } : {}),
    });
  }

  assignSubtaskRole(
    taskRef: string,
    subtaskKey: string,
    roleId: SpecialistRoleId | null,
  ): Subtask {
    const task = this.planner.getTask(taskRef);
    const subtask = this.store.getSubtaskByKey(task.id, subtaskKey);
    if (!subtask) {
      throw new Error(`Subtask '${subtaskKey}' not found in task '${task.code}'.`);
    }
    const domain = this.store.getDomainById(task.domainId);
    if (!domain) throw new Error(`Domain '${task.domainId}' not found`);

    if (roleId && this.roles) {
      this.roles.resolveRoleExecution(roleId, {
        domain,
        callerPermissionMode: 'ask',
      });
    }

    return this.store.updateSubtask(subtask.id, {
      roleId,
      binding: null,
    });
  }

  private buildHandoffBrief(
    task: Task,
    plan: TaskPlan | undefined,
    subtask: Subtask,
    allSubtasks: readonly Subtask[],
  ): string {
    const byKey = new Map(allSubtasks.map((s) => [s.key, s]));
    const upstreamBlocks = subtask.dependsOn
      .map((depKey) => byKey.get(depKey))
      .filter((s): s is Subtask => Boolean(s))
      .map((dep) => {
        const artifactLine =
          dep.artifacts.length > 0 ? `\n  Artifacts: ${dep.artifacts.join(', ')}` : '';
        return `- [${dep.key}] ${dep.title} (${dep.status}): ${dep.summary ?? '(no summary)'}${artifactLine}`;
      });

    const lines = [
      `# Subtask Execution Brief: ${task.code} / ${subtask.key}`,
      `Working Directory: ${task.cwd}`,
      `Assigned Agent: ${formatBinding(subtask.binding)}`,
      '',
      '## Parent Problem',
      task.problem,
    ];

    if (plan) {
      lines.push(
        '',
        `## Approved Plan (v${plan.version})`,
        `### Implementation Steps`,
        plan.sections.steps,
        `### Acceptance Criteria`,
        plan.sections.acceptance,
      );
    }

    if (upstreamBlocks.length > 0) {
      lines.push('', '## Upstream Completed Subtasks (Handoff)', ...upstreamBlocks);
    }

    lines.push(
      '',
      `## Your Subtask (${subtask.key}: ${subtask.title})`,
      subtask.objective,
    );

    if (subtask.acceptance) {
      lines.push('', '## Subtask Acceptance Criteria', subtask.acceptance);
    }

    lines.push(
      '',
      '## Reporting Requirement',
      'When finished, include a concise `## Summary` section describing what you changed/verified, and list modified or created files on a line starting with `ARTIFACTS: path1, path2`.',
    );

    return lines.join('\n');
  }

  async runSubtask(
    taskRef: string,
    subtaskKey: string,
    options: {
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal?: AbortSignal;
      readonly callbacks?: SubtaskRunCallbacks;
    } = {},
  ): Promise<{ readonly subtask: Subtask; readonly warnings: readonly string[] }> {
    const task = this.planner.getTask(taskRef);
    const domain = this.store.getDomainById(task.domainId);
    if (!domain) throw new Error(`Domain '${task.domainId}' not found`);

    const subtask = this.store.getSubtaskByKey(task.id, subtaskKey);
    if (!subtask) {
      throw new Error(`Subtask '${subtaskKey}' not found in task '${task.code}'.`);
    }

    const allSubtasks = this.store.listSubtasks(task.id);
    const plan = this.store.getTaskPlan(task.id, task.activePlanVersion ?? undefined);

    const roleResolution =
      subtask.roleId && this.roles
        ? this.roles.resolveRoleExecution(subtask.roleId, {
            domain,
            callerPermissionMode: options.permissionMode ?? 'ask',
            ...(options.reasoningEffort ? { callerReasoningEffort: options.reasoningEffort } : {}),
            ...(subtask.binding ? { overrideBinding: subtask.binding } : {}),
          })
        : undefined;

    const resolved =
      roleResolution ??
      this.agents.resolveBinding({
        domain,
        ...(subtask.binding ? { subtaskBinding: subtask.binding } : {}),
        ...(options.permissionMode ? { permissionModeOverride: options.permissionMode } : {}),
      });

    const started = this.store.updateSubtask(subtask.id, {
      status: 'running',
      attempts: subtask.attempts + 1,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    });

    options.callbacks?.onSubtaskStart?.(started, resolved.agentRef, resolved.binding.model);

    const brief = this.buildHandoffBrief(task, plan, started, allSubtasks);

    try {
      const result = await this.chat.sendMessage({
        sessionId: started.sessionId,
        input: brief,
        overrideBinding: resolved.binding,
        disableOutputMode: true,
        ...(resolved.binding.permissionMode ? { permissionMode: resolved.binding.permissionMode } : {}),
        ...(roleResolution
          ? {
              reasoningEffort: roleResolution.effectiveReasoningEffort,
              systemPromptOverride: roleResolution.roleSystemPrompt,
            }
          : options.reasoningEffort
            ? { reasoningEffort: options.reasoningEffort }
            : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.callbacks?.onSubtaskEvent
          ? {
              onEvent: async (ev) => {
                await options.callbacks?.onSubtaskEvent?.(started, ev);
              },
            }
          : {}),
        ...(options.callbacks?.onAskPermission
          ? { onAskPermission: options.callbacks.onAskPermission }
          : {}),
      });

      const summary = extractSummaryFromOutput(result.reply.content);
      const artifacts = extractArtifactsFromOutput(result.reply.content);
      const completed = this.store.updateSubtask(started.id, {
        status: 'completed',
        summary,
        artifacts,
        finishedAt: new Date().toISOString(),
      });
      options.callbacks?.onSubtaskFinish?.(completed, result.warnings);
      return { subtask: completed, warnings: result.warnings };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failed = this.store.updateSubtask(started.id, {
        status: 'failed',
        error: message,
        finishedAt: new Date().toISOString(),
      });
      options.callbacks?.onSubtaskError?.(failed, message);
      throw err;
    }
  }

  async runTask(
    taskRef: string,
    options: RunTaskOptions = {},
  ): Promise<{
    readonly task: Task;
    readonly subtasks: readonly Subtask[];
    readonly failedKeys: readonly string[];
  }> {
    const task = this.planner.getTask(taskRef);
    const initialSubtasks = this.store.listSubtasks(task.id);
    if (initialSubtasks.length === 0) {
      throw new Error(
        `Task '${task.code}' has no subtasks. Run 'orc task split ${task.code}' or 'orc subtask add' first.`,
      );
    }

    const dagCheck = validateSubtaskDag(
      initialSubtasks.map((s) => ({ key: s.key, dependsOn: s.dependsOn })),
    );
    if (!dagCheck.valid) {
      throw new Error(`Invalid subtask DAG: ${dagCheck.errors.join('; ')}`);
    }

    const concurrency = Math.max(1, options.concurrency ?? 1);
    const continueOnError = options.continueOnError ?? false;
    this.store.updateTask(task.id, { status: 'running' });

    const failedKeys: string[] = [];

    while (true) {
      if (options.signal?.aborted) {
        this.store.updateTask(task.id, { status: 'paused' });
        break;
      }

      const current = this.store.listSubtasks(task.id);
      const runnable = getRunnableSubtasks(current).filter(
        (s) => !isSubtaskBlockedByFailure(s, current),
      );

      if (runnable.length === 0) {
        break;
      }

      // Mark runnable batch as ready, then execute up to `concurrency`
      const batch = runnable.slice(0, concurrency);
      for (const s of batch) {
        if (s.status === 'pending') {
          this.store.updateSubtask(s.id, { status: 'ready' });
        }
      }

      const results = await Promise.allSettled(
        batch.map((sub) =>
          this.runSubtask(task.id, sub.key, {
            ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
            ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            callbacks: options,
          }),
        ),
      );

      let batchHadFailure = false;
      results.forEach((res, idx) => {
        if (res.status === 'rejected') {
          batchHadFailure = true;
          failedKeys.push(batch[idx]!.key);
        }
      });

      if (batchHadFailure && !continueOnError) {
        break;
      }
    }

    const finalSubtasks = this.store.listSubtasks(task.id);
    const allDone = finalSubtasks.every(
      (s) => s.status === 'completed' || s.status === 'skipped',
    );
    const anyFailed = finalSubtasks.some((s) => s.status === 'failed');

    const finalTaskStatus = options.signal?.aborted
      ? 'paused'
      : allDone
        ? 'completed'
        : anyFailed
          ? 'failed'
          : 'paused';

    const updatedTask = this.store.updateTask(task.id, { status: finalTaskStatus });
    if (this.checkpoints) {
      const doneCount = finalSubtasks.filter(
        (s) => s.status === 'completed' || s.status === 'skipped',
      ).length;
      const latest = this.store.getLatestTaskCheckpoint(task.id);
      const nextAction =
        finalTaskStatus === 'completed'
          ? 'All subtasks completed; verify acceptance criteria and summarize.'
          : finalTaskStatus === 'failed'
            ? `Inspect failed subtask(s): ${failedKeys.join(', ')} and retry or reassign worker.`
            : 'Resume remaining subtasks from breakpoint.';
      this.checkpoints.saveCheckpoint(task.id, {
        stage:
          finalTaskStatus === 'completed'
            ? 'completed'
            : finalTaskStatus === 'failed'
              ? 'failed'
              : 'paused',
        ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
        ...(latest?.criterion ? { criterion: latest.criterion } : {}),
        decisions: latest?.decisions ?? [],
        blockers:
          failedKeys.length > 0
            ? failedKeys.map((k) => {
                const sub = finalSubtasks.find((s) => s.key === k);
                return `[${k}] ${sub?.error ?? 'failed'}`;
              })
            : [],
        nextAction,
        contextSummary: `DAG run finished (${finalTaskStatus}): ${doneCount}/${finalSubtasks.length} subtask(s) completed.`,
      });
    }
    return {
      task: updatedTask,
      subtasks: finalSubtasks,
      failedKeys,
    };
  }

  /**
   * Pauses a task cleanly and records a persistent breakpoint checkpoint.
   */
  pauseTask(
    taskRef: string,
    reason?: string,
  ): { readonly task: Task; readonly checkpoint?: TaskCheckpoint } {
    const task = this.planner.getTask(taskRef);
    const subtasks = this.store.listSubtasks(task.id);
    for (const sub of subtasks) {
      if (sub.status === 'running' || sub.status === 'waiting_approval') {
        this.store.updateSubtask(sub.id, { status: 'ready' });
      }
    }
    const updated = this.store.updateTask(task.id, { status: 'paused' });
    const latest = this.store.getLatestTaskCheckpoint(task.id);
    const checkpoint = this.checkpoints?.saveCheckpoint(task.id, {
      stage: 'paused',
      ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
      ...(latest?.criterion ? { criterion: latest.criterion } : {}),
      decisions: latest?.decisions ?? [],
      blockers: reason?.trim() ? [reason.trim()] : latest?.blockers ?? [],
      nextAction: latest?.nextAction || 'Resume task from paused breakpoint.',
      contextSummary: reason?.trim()
        ? `Task paused: ${reason.trim()}`
        : latest?.contextSummary || `Paused task ${task.code}.`,
    });
    return {
      task: updated,
      ...(checkpoint ? { checkpoint } : {}),
    };
  }

  /**
   * Recovers any stale running/waiting_approval subtasks left after interruption/restart
   * and returns the complete breakpoint resume snapshot.
   */
  resumeTask(
    taskRef: string,
    options?: { readonly resetFailed?: boolean },
  ): TaskResumeSnapshot & { readonly recoveredSubtaskKeys: readonly string[] } {
    const task = this.planner.getTask(taskRef);
    const subtasks = this.store.listSubtasks(task.id);
    const recoveredSubtaskKeys: string[] = [];

    for (const sub of subtasks) {
      if (
        sub.status === 'running' ||
        sub.status === 'waiting_approval' ||
        (options?.resetFailed && sub.status === 'failed')
      ) {
        this.store.updateSubtask(sub.id, { status: 'ready', error: null });
        recoveredSubtaskKeys.push(sub.key);
      }
    }

    if (task.status === 'running' && recoveredSubtaskKeys.length > 0) {
      this.store.updateTask(task.id, { status: 'paused' });
    }

    if (!this.checkpoints) {
      throw new Error('CheckpointService is not initialized on Orchestrator.');
    }
    const snapshot = this.checkpoints.buildResumeSnapshot(task.id);
    return {
      ...snapshot,
      recoveredSubtaskKeys,
    };
  }

  async retrySubtask(
    taskRef: string,
    subtaskKey: string,
    options?: {
      readonly newBinding?: AgentBinding;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly signal?: AbortSignal;
      readonly callbacks?: SubtaskRunCallbacks;
    },
  ): Promise<{ readonly subtask: Subtask; readonly warnings: readonly string[] }> {
    const task = this.planner.getTask(taskRef);
    const subtask = this.store.getSubtaskByKey(task.id, subtaskKey);
    if (!subtask) {
      throw new Error(`Subtask '${subtaskKey}' not found in task '${task.code}'.`);
    }
    if (options?.newBinding) {
      this.assignSubtask(task.id, subtask.key, options.newBinding);
    }
    this.store.updateSubtask(subtask.id, { status: 'ready', error: null });
    return this.runSubtask(task.id, subtask.key, {
      ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.callbacks ? { callbacks: options.callbacks } : {}),
    });
  }

  /**
   * Interactive takeover: converse directly with a subtask's dedicated agent session.
   */
  async chatWithSubtask(
    taskRef: string,
    subtaskKey: string,
    message: string,
    options?: {
      readonly displayInput?: string;
      readonly overrideBinding?: AgentBinding;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly outputMode?: OutputMode;
      readonly injectWorkspaceContext?: boolean;
      readonly systemPromptOverride?: string;
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
      readonly onAskPermission?: InteractivePermissionPrompt;
    },
  ): Promise<SendMessageResult> {
    const task = this.planner.getTask(taskRef);
    const subtask = this.store.getSubtaskByKey(task.id, subtaskKey);
    if (!subtask) {
      throw new Error(`Subtask '${subtaskKey}' not found in task '${task.code}'.`);
    }
    const effectiveBinding = options?.overrideBinding ?? subtask.binding;
    return this.chat.sendMessage({
      sessionId: subtask.sessionId,
      input: message,
      ...(options?.displayInput !== undefined ? { displayInput: options.displayInput } : {}),
      ...(effectiveBinding ? { overrideBinding: effectiveBinding } : {}),
      ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options?.outputMode ? { outputMode: options.outputMode } : {}),
      ...(options?.injectWorkspaceContext !== undefined
        ? { injectWorkspaceContext: options.injectWorkspaceContext }
        : {}),
      ...(options?.systemPromptOverride ? { systemPromptOverride: options.systemPromptOverride } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options?.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
    });
  }

  markSubtaskCompleted(
    taskRef: string,
    subtaskKey: string,
    summary: string,
    artifacts: readonly string[] = [],
  ): Subtask {
    const task = this.planner.getTask(taskRef);
    const subtask = this.store.getSubtaskByKey(task.id, subtaskKey);
    if (!subtask) {
      throw new Error(`Subtask '${subtaskKey}' not found in task '${task.code}'.`);
    }
    const updated = this.store.updateSubtask(subtask.id, {
      status: 'completed',
      summary: summary.trim(),
      artifacts,
      error: null,
      finishedAt: new Date().toISOString(),
    });
    const allSubs = this.store.listSubtasks(task.id);
    if (
      allSubs.length > 0 &&
      allSubs.every((s) => s.status === 'completed' || s.status === 'skipped')
    ) {
      this.store.updateTask(task.id, { status: 'completed' });
    }
    return updated;
  }

  /**
   * Lists Worker bindings (Task / Subtask ↔ Agent + Model) and latest run state
   * for the Workers board and Orchestrator inspection.
   */
  listWorkers(options?: { readonly domainSlug?: string; readonly taskRef?: string }): WorkerEntry[] {
    const tasks = options?.taskRef
      ? [this.planner.getTask(options.taskRef)]
      : this.planner.listTasks(options?.domainSlug);

    const entries: WorkerEntry[] = [];
    for (const task of tasks) {
      const domain = this.store.getDomainById(task.domainId);
      const subtasks = this.store.listSubtasks(task.id);
      const resolveLabel = (binding?: AgentBinding, roleId?: SpecialistRoleId): string => {
        if (roleId && this.roles && domain) {
          try {
            const rr = this.roles.resolveRoleExecution(roleId, {
              domain,
              callerPermissionMode: 'ask',
              ...(binding ? { overrideBinding: binding } : {}),
            });
            return `[${roleId}] ${formatBinding(rr.binding)}`;
          } catch {
            return `[${roleId}] ${formatBinding(binding)}`;
          }
        }
        if (binding) return formatBinding(binding);
        if (!domain) return '(inherited)';
        try {
          const r = this.agents.resolveBinding({ domain });
          return `${formatBinding(r.binding)} (inherited)`;
        } catch {
          return '(unconfigured)';
        }
      };

      if (subtasks.length === 0) {
        const orchSession = this.store.getSession(task.orchestratorSessionId);
        const orchBinding = orchSession?.binding ?? this.roles?.getRoleBinding('orchestrator');
        const lastRun = this.store.listRuns({ taskId: task.id, limit: 1 })[0];
        entries.push({
          id: `${task.code}/orchestrator`,
          role: 'orchestrator',
          specialistRole: 'orchestrator',
          domainId: task.domainId,
          taskId: task.id,
          taskCode: task.code,
          taskTitle: task.title,
          taskStatus: task.status,
          status: task.status,
          dependsOn: [],
          ...(orchBinding ? { binding: orchBinding } : {}),
          effectiveAgentLabel: resolveLabel(orchBinding),
          attempts: lastRun ? 1 : 0,
          ...(lastRun ? { lastRun } : {}),
        });
        continue;
      }

      for (const sub of subtasks) {
        const lastRun = this.store.listRuns({ subtaskId: sub.id, limit: 1 })[0];
        entries.push({
          id: `${task.code}/${sub.key}`,
          role: 'subtask',
          ...(sub.roleId ? { specialistRole: sub.roleId } : {}),
          domainId: task.domainId,
          taskId: task.id,
          taskCode: task.code,
          taskTitle: task.title,
          taskStatus: task.status,
          subtaskId: sub.id,
          subtaskKey: sub.key,
          subtaskTitle: sub.title,
          status: sub.status,
          dependsOn: sub.dependsOn,
          ...(sub.binding ? { binding: sub.binding } : {}),
          effectiveAgentLabel: resolveLabel(sub.binding, sub.roleId),
          attempts: sub.attempts,
          ...(sub.error ? { error: sub.error } : {}),
          ...(sub.summary ? { summary: sub.summary } : {}),
          ...(lastRun ? { lastRun } : {}),
          ...(sub.startedAt ? { startedAt: sub.startedAt } : {}),
          ...(sub.finishedAt ? { finishedAt: sub.finishedAt } : {}),
        });
      }
    }

    // Merge recent & active specialist / council delegations into Workers view
    if (this.delegations) {
      const targetTaskId = options?.taskRef ? tasks[0]?.id : undefined;
      const dlgs = this.delegations.listDelegations({
        ...(options?.domainSlug && !targetTaskId ? { domainSlug: options.domainSlug } : {}),
        ...(targetTaskId ? { taskId: targetTaskId } : {}),
        limit: 12,
      });
      const taskById = new Map(tasks.map((t) => [t.id, t]));
      for (const dlg of dlgs) {
        const linkedTask = dlg.taskId ? taskById.get(dlg.taskId) : undefined;
        entries.push({
          id: dlg.id,
          role: 'delegation',
          specialistRole: dlg.roleId,
          delegationId: dlg.id,
          delegationMode: dlg.mode,
          domainId: dlg.domainId,
          taskId: dlg.taskId ?? '',
          taskCode: linkedTask?.code ?? `@${dlg.roleId}`,
          taskTitle: dlg.prompt.replace(/\s+/gu, ' ').trim().slice(0, 60),
          taskStatus: linkedTask?.status ?? 'running',
          subtaskKey: `@${dlg.roleId}`,
          subtaskTitle: dlg.prompt.replace(/\s+/gu, ' ').trim().slice(0, 60),
          status: dlg.status,
          dependsOn: [],
          effectiveAgentLabel: dlg.bindingLabel,
          attempts: 1,
          ...(dlg.error ? { error: dlg.error } : {}),
          ...(dlg.resultSummary ? { summary: dlg.resultSummary } : {}),
          startedAt: dlg.startedAt,
          ...(dlg.finishedAt ? { finishedAt: dlg.finishedAt } : {}),
        });
      }
    }

    return entries;
  }
}

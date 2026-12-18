import type { HarnessEvent } from 'harnix';
import type {
  AgentExecutionPort,
  InteractivePermissionPrompt,
} from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { parseAndValidatePlan } from '../domain/plan-parser.js';
import {
  canTransitionTask,
  type AgentBinding,
  type PermissionMode,
  type ReasoningEffort,
  type Task,
  type TaskPlan,
} from '../domain/types.js';
import type { ChatService } from './chat-service.js';
import type { DomainService } from './domain-service.js';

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
  readonly originSessionId?: string;
  readonly binding?: AgentBinding;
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

  createTask(options: CreateTaskOptions): Task {
    const domain = this.domains.resolve(options.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options.cwd);
    return this.store.createTask({
      domainId: domain.id,
      domainSlug: domain.slug,
      title: options.title.trim(),
      problem: options.problem.trim(),
      cwd,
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
      readonly binding?: AgentBinding;
    },
  ): Task {
    const session = this.chat.getSession(sessionId);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    const transcript = this.chat.buildPromotionProblemSummary(session.id);
    const problem = options?.problem?.trim() || transcript || session.title;
    const title = options?.title?.trim() || session.title || 'Promoted Task';

    return this.store.createTask({
      domainId: domain.id,
      domainSlug: domain.slug,
      title,
      problem,
      cwd: options?.cwd ?? session.cwd,
      originSessionId: session.id,
      ...(options?.binding
        ? { orchestratorBinding: options.binding }
        : session.binding
          ? { orchestratorBinding: session.binding }
          : {}),
    });
  }

  getTask(ref: string): Task {
    const task = this.store.getTaskByRef(ref);
    if (!task) throw new Error(`Task '${ref}' not found`);
    return task;
  }

  listTasks(domainSlug?: string, allDomains = false): Task[] {
    if (allDomains) return this.store.listTasks();
    const domain = this.domains.resolve(domainSlug);
    return this.store.listTasks(domain.id);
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
    this.store.updateTask(task.id, { status: 'planning' });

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

    this.store.updateTask(task.id, { status: 'planning' });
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

      if (!parsed.valid) {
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

      if (!parsed.valid || !parsed.sections) {
        this.store.updateTask(task.id, { status: 'failed' });
        throw new Error(
          `Generated plan failed validation. Missing required section(s): ${parsed.missingSections.join(', ')}`,
        );
      }

      const plan = this.store.createTaskPlan({
        taskId: task.id,
        markdown,
        sections: parsed.sections,
      });
      const updatedTask = this.store.updateTask(task.id, {
        status: 'plan_ready',
        activePlanVersion: plan.version,
      });
      return { task: updatedTask, plan, warnings };
    } catch (err) {
      const latest = this.store.getTaskById(task.id);
      if (latest && latest.status === 'planning') {
        this.store.updateTask(task.id, { status: 'failed' });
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
    const plan = this.store.approveTaskPlan(task.id, targetVersion);
    return { task: this.getTask(task.id), plan };
  }
}

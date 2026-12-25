import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  buildTaskPresetSystemDirective,
  formatBinding,
  formatTaskPolicyCompact,
  resolveEffectivePhaseGate,
  type Subtask,
  type Task,
  type TaskCheckpoint,
  type TaskLifecycleStage,
  type TaskPlan,
} from '../domain/types.js';
import type { PlannerService } from './planner-service.js';
import { formatTodoTreeLines, type TodoService, type TodoTreeSnapshot } from './todo-service.js';

export interface SaveCheckpointInput {
  readonly stage: TaskLifecycleStage;
  readonly confirmedIntent?: string;
  readonly criterion?: string;
  readonly decisions?: readonly string[];
  readonly blockers?: readonly string[];
  readonly nextAction: string;
  readonly contextSummary: string;
  readonly activeSubtaskKeys?: readonly string[];
}

export interface TaskResumeSnapshot {
  readonly task: Task;
  readonly plan?: TaskPlan;
  readonly checkpoint?: TaskCheckpoint;
  readonly subtasks: readonly Subtask[];
  readonly completedSubtasks: readonly Subtask[];
  readonly remainingSubtasks: readonly Subtask[];
  readonly todos: TodoTreeSnapshot;
  readonly resumePrompt: string;
}

/**
 * Persistent task checkpoint & breakpoint-resume packet builder.
 */
export class CheckpointService {
  constructor(
    private readonly store: SqliteStore,
    private readonly planner: PlannerService,
    private readonly todos: TodoService,
  ) {}

  saveCheckpoint(taskRef: string, input: SaveCheckpointInput): TaskCheckpoint {
    const task = this.planner.getTask(taskRef);
    const subtasks = this.store.listSubtasks(task.id);
    const activeKeys =
      input.activeSubtaskKeys ??
      subtasks
        .filter((s) => s.status === 'running' || s.status === 'ready' || s.status === 'failed')
        .map((s) => s.key);

    return this.store.createTaskCheckpoint({
      taskId: task.id,
      stage: input.stage,
      ...(input.confirmedIntent?.trim() ? { confirmedIntent: input.confirmedIntent.trim() } : {}),
      ...(input.criterion?.trim() ? { criterion: input.criterion.trim() } : {}),
      decisions: (input.decisions ?? []).map((d) => d.trim()).filter(Boolean),
      blockers: (input.blockers ?? []).map((b) => b.trim()).filter(Boolean),
      nextAction: input.nextAction.trim(),
      contextSummary: input.contextSummary.trim(),
      activeSubtaskKeys: activeKeys,
    });
  }

  getLatest(taskRef: string): TaskCheckpoint | undefined {
    const task = this.planner.getTask(taskRef);
    return this.store.getLatestTaskCheckpoint(task.id);
  }

  list(taskRef: string, limit = 20): TaskCheckpoint[] {
    const task = this.planner.getTask(taskRef);
    return this.store.listTaskCheckpoints(task.id, limit);
  }

  buildResumeSnapshot(taskRef: string): TaskResumeSnapshot {
    const task = this.planner.getTask(taskRef);
    const plan = this.store.getTaskPlan(task.id, task.activePlanVersion ?? undefined);
    const checkpoint = this.store.getLatestTaskCheckpoint(task.id);
    const subtasks = this.store.listSubtasks(task.id);
    const completedSubtasks = subtasks.filter(
      (s) => s.status === 'completed' || s.status === 'skipped',
    );
    const remainingSubtasks = subtasks.filter(
      (s) => s.status !== 'completed' && s.status !== 'skipped',
    );
    const todos = this.todos.getTree('task', task.id);

    const allowedNext = this.planner.getAllowedNextStatuses(task.id);
    const hasApprovedPlan = plan?.status === 'approved';
    const effectiveGate = resolveEffectivePhaseGate(task, { hasApprovedPlan });
    const presetTag = task.policy.preset ? ` | Preset: $${task.policy.preset}` : '';
    const gateTag = effectiveGate !== 'none' ? ` | Phase Gate: ${effectiveGate} (workspace read-only)` : '';
    const lines: string[] = [
      `# Breakpoint Resume Snapshot: ${task.code} — ${task.title}`,
      `Status: ${task.status} | Tier: ${task.tier}${presetTag}${gateTag} | Policy: ${formatTaskPolicyCompact(task.policy)}${task.autoCreated ? ' | Auto-tracked' : ''} | CWD: ${task.cwd}`,
      `Allowed Next Statuses: ${allowedNext.join(', ') || '(terminal)'}`,
    ];
    const presetDirective = buildTaskPresetSystemDirective(task, { hasApprovedPlan });
    if (presetDirective) {
      lines.push('', presetDirective);
    }
    if (task.routeReason) {
      lines.push(`Route Rationale: ${task.routeReason}`);
    }
    if (task.verificationSummary) {
      lines.push(`Verification Summary: ${task.verificationSummary}`);
    }

    if (checkpoint) {
      lines.push(`Checkpoint: v${checkpoint.version} (stage=${checkpoint.stage}, at ${checkpoint.createdAt})`);
      if (checkpoint.confirmedIntent) {
        lines.push(`Confirmed Intent: ${checkpoint.confirmedIntent}`);
      }
      if (checkpoint.criterion) {
        lines.push(`Acceptance Criterion: ${checkpoint.criterion}`);
      }
      if (checkpoint.contextSummary) {
        lines.push('', '## Context Summary', checkpoint.contextSummary);
      }
      if (checkpoint.decisions.length > 0) {
        lines.push('', '## Key Decisions', ...checkpoint.decisions.map((d) => `- ${d}`));
      }
      if (checkpoint.blockers.length > 0) {
        lines.push('', '## Blockers / Pending Input', ...checkpoint.blockers.map((b) => `- ${b}`));
      }
      if (checkpoint.nextAction) {
        lines.push('', '## Next Action', checkpoint.nextAction);
      }
    } else {
      lines.push('', '## Problem', task.problem);
    }

    if (plan) {
      lines.push('', `## Active Plan: v${plan.version} (${plan.status})`);
    }

    if (subtasks.length > 0) {
      lines.push(
        '',
        `## Subtasks (${completedSubtasks.length}/${subtasks.length} done — DO NOT re-run completed subtasks)`,
      );
      for (const s of subtasks) {
        const deps = s.dependsOn.length > 0 ? ` ←${s.dependsOn.join(',')}` : '';
        const summary = s.summary ? ` | summary: ${s.summary.slice(0, 140)}` : '';
        const err = s.error ? ` | error: ${s.error.slice(0, 140)}` : '';
        const artifacts = s.artifacts.length > 0 ? ` | artifacts: ${s.artifacts.join(', ')}` : '';
        lines.push(
          `- [${s.key}] (${s.status}) ${s.title}${deps} · worker=${formatBinding(s.binding)}${summary}${artifacts}${err}`,
        );
      }
    }

    if (todos.flat.length > 0) {
      lines.push(
        '',
        `## Current Task Steps (Todos ${todos.summary.completed}/${todos.summary.total})`,
        ...formatTodoTreeLines(todos.roots, { showIds: true }),
      );
    }

    return {
      task,
      ...(plan ? { plan } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      subtasks,
      completedSubtasks,
      remainingSubtasks,
      todos,
      resumePrompt: lines.join('\n'),
    };
  }
}

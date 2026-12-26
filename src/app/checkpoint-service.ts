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
    const workflowTag = task.policy.workflow === 'sage' ? ' | Workflow: Sage (智者)' : '';
    const gateTag = effectiveGate !== 'none' ? ` | Phase Gate: ${effectiveGate} (workspace read-only)` : '';
    const lines: string[] = [
      `# Breakpoint Resume Snapshot: ${task.code} — ${task.title}`,
      `Status: ${task.status} | Tier: ${task.tier}${workflowTag}${presetTag}${gateTag} | Policy: ${formatTaskPolicyCompact(task.policy)}${task.autoCreated ? ' | Auto-tracked' : ''} | CWD: ${task.cwd}`,
      ...(task.worktree
        ? [
            `Worktree: ${task.worktree.branch} (${task.worktree.worktreePath}, base=${task.worktree.baseBranch}${task.worktree.baseCommit ? `@${task.worktree.baseCommit.slice(0, 7)}` : ''}, main=${task.worktree.repoRoot}, status=${task.worktree.status})`,
          ]
        : []),
      `Allowed Next Statuses: ${allowedNext.join(', ') || '(terminal)'}`,
    ];
    const presetDirective = buildTaskPresetSystemDirective(task, { hasApprovedPlan });
    if (presetDirective) {
      lines.push('', presetDirective);
    } else if (task.policy.workflow === 'sage') {
      if (task.status === 'exploring' || task.status === 'draft') {
        lines.push(
          '',
          `## Sage Workflow Phase: Intent & Context Reconnaissance (${task.code})`,
          '- Conduct thorough read-only search & knowledge exploration first (codebase, workspace docs/ADRs, prior domain wrap-ups via `orch_list_wrapups`, available skills/tools, and `@explorer` if broad). Do **NOT** edit repository files before aligning intent.',
          '- Present verified firsthand facts, boundaries, and recommended path (`- [1] (推荐) ...` / `- [2] ...`). When this task runs in an isolated worktree (or default worktree mode), keep the recommendation in the isolated worktree/branch — NEVER propose editing directly on the main `main`/`master` checkout unless the user explicitly opts out. For a truly tiny, low-risk, unambiguous edit, combine intent confirmation with the minimal plan in one turn so the user can approve once; for complex/architectural/ambiguous tasks, align intent/tradeoffs first and escalate to `planMode=formal` + `phaseGate=plan_approval` if formal plan review is warranted.',
          '- **When the user confirms direction in a follow-up**: transition the task via `orch_transition_task` → `running` (or `planning` if formal 4-section plan approval is needed) before making workspace edits; if the user is only adding context or still deciding, stay in `exploring` and refine options without writing.',
        );
      } else {
        lines.push(
          '',
          `## Sage Workflow Phase: Adaptive Delivery & Complete Wrap-up (${task.code})`,
          '- Follow the confirmed intent & right-sized plan (cover all sibling call sites/docs/tests without over-engineering). Choose optimal roles (`explorer`/`oracle`/`designer`/`fixer`/`council`) and only split DAG subtasks when genuine parallelism or independent boundaries exist.',
          '- Before wrap-up, inspect `orch_get_review_prefs`, run `orch_run_review` (or `@oracle`) when warranted by risk & user preferences, run real tests/checks, persist structured wrap-up via `orch_record_wrapup` (knowledge added, knowledge corrected, lessons learned, open gaps/follow-ups), and finish with the single-round delivery & knowledge wrap-up bundle before `orch_complete_task`.',
        );
      }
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

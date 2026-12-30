import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { flattenActionableSessionTasks } from '../domain/session-task-tree.js';
import {
  buildWorkflowStepsPromptLines,
  buildWorkSessionPresetSystemDirective,
  formatBinding,
  formatWorkSessionPolicyCompact,
  resolveEffectiveComplexity,
  resolveEffectivePhaseGate,
  type SessionCheckpoint,
  type SessionPlan,
  type SessionTask,
  type WorkSession,
  type WorkSessionStatus,
} from '../domain/types.js';
import {
  formatSessionTaskTreeLines,
  type SessionTaskService,
  type SessionTaskTreeSnapshot,
} from './session-task-service.js';
import type { WorkSessionService } from './work-session-service.js';

export interface SaveCheckpointInput {
  readonly stage: WorkSessionStatus;
  readonly confirmedIntent?: string;
  readonly criterion?: string;
  readonly decisions?: readonly string[];
  readonly blockers?: readonly string[];
  readonly nextAction: string;
  readonly contextSummary: string;
  readonly activeTaskKeys?: readonly string[];
}

export interface SessionResumeSnapshot {
  readonly session: WorkSession;
  readonly plan?: SessionPlan;
  readonly checkpoint?: SessionCheckpoint;
  readonly tasks: readonly SessionTask[];
  readonly completedTasks: readonly SessionTask[];
  readonly remainingTasks: readonly SessionTask[];
  readonly tree: SessionTaskTreeSnapshot;
  readonly resumePrompt: string;
}

/**
 * Persistent WorkSession checkpoint & breakpoint-resume packet builder.
 */
export class CheckpointService {
  constructor(
    private readonly store: SqliteStore,
    private readonly workSessions: WorkSessionService,
    private readonly sessionTasks: SessionTaskService,
  ) {}

  saveCheckpoint(sessionRef: string, input: SaveCheckpointInput): SessionCheckpoint {
    const ws = this.workSessions.getWorkSession(sessionRef);
    const tasks = this.store.listSessionTasks('work_session', ws.id);
    const activeKeys =
      input.activeTaskKeys ??
      tasks
        .filter(
          (t) =>
            Boolean(t.key) &&
            (t.status === 'in_progress' || t.status === 'pending' || t.status === 'failed'),
        )
        .map((t) => t.key!);

    return this.store.createSessionCheckpoint({
      workSessionId: ws.id,
      stage: input.stage,
      ...(input.confirmedIntent?.trim() ? { confirmedIntent: input.confirmedIntent.trim() } : {}),
      ...(input.criterion?.trim() ? { criterion: input.criterion.trim() } : {}),
      decisions: (input.decisions ?? []).map((d) => d.trim()).filter(Boolean),
      blockers: (input.blockers ?? []).map((b) => b.trim()).filter(Boolean),
      nextAction: input.nextAction.trim(),
      contextSummary: input.contextSummary.trim(),
      activeTaskKeys: activeKeys,
    });
  }

  getLatest(sessionRef: string): SessionCheckpoint | undefined {
    const ws = this.workSessions.getWorkSession(sessionRef);
    return this.store.getLatestSessionCheckpoint(ws.id);
  }

  list(sessionRef: string, limit = 20): SessionCheckpoint[] {
    const ws = this.workSessions.getWorkSession(sessionRef);
    return this.store.listSessionCheckpoints(ws.id, limit);
  }

  buildResumeSnapshot(sessionRef: string): SessionResumeSnapshot {
    const session = this.workSessions.getWorkSession(sessionRef);
    const plan = this.store.getSessionPlan(session.id, session.activePlanVersion ?? undefined);
    const checkpoint = this.store.getLatestSessionCheckpoint(session.id);
    const tree = this.sessionTasks.getTree('work_session', session.id);
    const tasks = tree.flat;
    const actionableTasks = flattenActionableSessionTasks(tree.roots);
    const completedTasks = actionableTasks.filter((t) => t.status === 'done');
    const remainingTasks = actionableTasks.filter(
      (t) => t.status !== 'done' && t.status !== 'skipped' && t.status !== 'cancelled',
    );

    const allowedNext = this.workSessions.getAllowedNextStatuses(session.id);
    const hasApprovedPlan = plan?.status === 'approved';
    const effectiveGate = resolveEffectivePhaseGate(session, { hasApprovedPlan });
    const presetTag = session.policy.preset ? ` | Preset: $${session.policy.preset}` : '';
    const complexityTag = ` | Complexity: ${resolveEffectiveComplexity(session.policy)}`;
    const styleTag = ` | Style: ${session.policy.style}`;
    const gateTag =
      effectiveGate !== 'none' ? ` | Phase Gate: ${effectiveGate} (workspace read-only)` : '';

    const lines: string[] = [
      `# Breakpoint Resume Snapshot: ${session.code} — ${session.title}`,
      `Status: ${session.status}${styleTag}${presetTag}${complexityTag}${gateTag} | Policy: ${formatWorkSessionPolicyCompact(session.policy)}${session.autoCreated ? ' | Auto-offloaded' : ''} | CWD: ${session.cwd}`,
      ...(session.worktree
        ? [
            `Worktree: ${session.worktree.branch} (${session.worktree.worktreePath}, base=${session.worktree.baseBranch}${session.worktree.baseCommit ? `@${session.worktree.baseCommit.slice(0, 7)}` : ''}, main=${session.worktree.repoRoot}, status=${session.worktree.status})`,
          ]
        : []),
      `Allowed Next Statuses: ${allowedNext.join(', ') || '(terminal)'}`,
    ];

    const slimPrompt = this.sessionTasks.isPromptSlimEnabled();
    const presetDirective = buildWorkSessionPresetSystemDirective(session, {
      hasApprovedPlan,
      slim: slimPrompt,
    });
    if (presetDirective) {
      lines.push('', presetDirective);
    }
    const stepLines = buildWorkflowStepsPromptLines(session, { slim: slimPrompt });
    if (stepLines.length > 0) {
      lines.push('', ...stepLines);
    }
    if (session.policy.style === 'sage') {
      lines.push(
        '',
        `## Sage Work Session Discipline (${session.code})`,
        '- Act strictly as the **Layer 2 Orchestrator / Task Sage**: never edit repository files directly; decompose remaining work into role-assigned tasks (`task_set_tree` / `task_upsert` / `task_insert` / `task_split` / `task_replan`), execute wave-by-wave via `task_run({ mode: "next_wave" })`, and dynamically adapt remaining tasks after each wave result.',
        '- Before finishing: advance all required workflow steps, verify via specialist roles (consider `orch_run_review` / `@reviewer`), record structured learnings via `session_record_wrapup`, and complete cleanly via `session_complete` (or `session_transition` → `waiting` when user sign-off is needed).',
      );
    }

    if (session.routeReason) {
      lines.push(`Route Rationale: ${session.routeReason}`);
    }
    if (session.verificationSummary) {
      lines.push(`Verification Summary: ${session.verificationSummary}`);
    }

    if (checkpoint) {
      lines.push(
        `Checkpoint: v${checkpoint.version} (stage=${checkpoint.stage}, at ${checkpoint.createdAt})`,
      );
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
      lines.push('', '## Goal', session.goal);
    }

    if (plan) {
      lines.push('', `## Active Plan: v${plan.version} (${plan.status})`);
    }

    const progressSummary = `${tree.summary.done}/${tree.summary.total} done${tree.summary.skipped > 0 ? ` · ${tree.summary.skipped} skipped` : ''}`;
    const keyedTasks = actionableTasks.filter((t) => Boolean(t.key));
    if (keyedTasks.length > 0) {
      lines.push(
        '',
        `## Executable Tasks (${progressSummary} — DO NOT re-run completed tasks)`,
      );
      for (const t of keyedTasks) {
        const deps = t.dependsOn.length > 0 ? ` ←${t.dependsOn.join(',')}` : '';
        const summary = t.summary ? ` | summary: ${t.summary.slice(0, 140)}` : '';
        const err = t.error ? ` | error: ${t.error.slice(0, 140)}` : '';
        const artifacts = t.artifacts.length > 0 ? ` | artifacts: ${t.artifacts.join(', ')}` : '';
        lines.push(
          `- [${t.key}] (${t.status}) ${t.title}${deps} · worker=${formatBinding(t.binding)}${summary}${artifacts}${err}`,
        );
      }
    }

    if (tree.flat.length > 0) {
      lines.push(
        '',
        `## Session Task Tree (${progressSummary})`,
        ...formatSessionTaskTreeLines(tree.roots, { showIds: true }),
      );
    }

    return {
      session,
      ...(plan ? { plan } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      tasks,
      completedTasks,
      remainingTasks,
      tree,
      resumePrompt: lines.join('\n'),
    };
  }
}

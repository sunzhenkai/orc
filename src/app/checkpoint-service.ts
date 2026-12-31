import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  buildMilestoneRecoveryPacket,
  sanitizeMilestoneSummaryItems,
  stripDangerGrantsFromSummary,
  type MilestoneArtifactRef,
  type MilestoneGitBaseline,
  type MilestoneRecoveryVerification,
} from '../domain/history-compactor.js';
import {
  flattenActionableSessionTasks,
  isPendingWorkerProposal,
} from '../domain/session-task-tree.js';
import { inspectWorkspaceFileVersion } from '../domain/symbol-reader.js';
import {
  findUnresolvedReviewerFailures,
  type VerificationGateTaskOutcomeHint,
} from '../domain/verification-gate.js';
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

    const cleanIntent = input.confirmedIntent
      ? stripDangerGrantsFromSummary(input.confirmedIntent)
      : undefined;
    const cleanCriterion = input.criterion
      ? stripDangerGrantsFromSummary(input.criterion)
      : undefined;
    const cleanNextAction = stripDangerGrantsFromSummary(input.nextAction);
    const cleanContextSummary = stripDangerGrantsFromSummary(input.contextSummary);

    return this.store.createSessionCheckpoint({
      workSessionId: ws.id,
      stage: input.stage,
      ...(cleanIntent ? { confirmedIntent: cleanIntent } : {}),
      ...(cleanCriterion ? { criterion: cleanCriterion } : {}),
      decisions: sanitizeMilestoneSummaryItems(input.decisions ?? []),
      blockers: sanitizeMilestoneSummaryItems(input.blockers ?? []),
      nextAction: cleanNextAction,
      contextSummary: cleanContextSummary,
      activeTaskKeys: activeKeys,
    });
  }

  inspectMilestoneGitBaseline(
    workspaceRoot: string,
    options?: { readonly sinceCommit?: string },
  ): MilestoneGitBaseline {
    const resolvedRoot = path.resolve(workspaceRoot);
    if (!fs.existsSync(path.join(resolvedRoot, '.git'))) {
      return {
        isGitRepo: false,
        dirtyFiles: [],
        untrackedFiles: [],
        parallelCommitsSinceCheckpoint: [],
      };
    }

    const runGit = (args: readonly string[]): string =>
      execFileSync('git', ['--no-optional-locks', ...args], {
        cwd: resolvedRoot,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();

    try {
      const headSha = runGit(['rev-parse', 'HEAD']);
      let branch: string | undefined;
      try {
        branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
      } catch {
        branch = undefined;
      }

      const rawStatus = execFileSync(
        'git',
        ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall'],
        {
          cwd: resolvedRoot,
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const dirtyFiles: string[] = [];
      const untrackedFiles: string[] = [];
      const tokens = rawStatus.split('\0');
      for (let i = 0; i < tokens.length; i += 1) {
        const entry = tokens[i];
        if (!entry || entry.length < 4) continue;
        const xy = entry.slice(0, 2);
        const filePath = entry.slice(3).replace(/\\/gu, '/');
        if (xy === '??') {
          untrackedFiles.push(filePath);
        } else {
          dirtyFiles.push(filePath);
        }
        if (xy.includes('R') || xy.includes('C')) {
          i += 1;
        }
      }

      const parallelCommits: string[] = [];
      const since = options?.sinceCommit?.trim();
      if (since && /^[0-9a-f]{7,40}$/iu.test(since) && since !== headSha) {
        try {
          const logOut = runGit(['log', '--oneline', `${since}..HEAD`, '-n', '20']);
          if (logOut) {
            for (const line of logOut.split(/\r?\n/u)) {
              const trimmed = line.trim();
              if (trimmed) parallelCommits.push(trimmed);
            }
          }
        } catch {
          // sinceCommit may not exist in shallow/rebased history; HEAD itself is still authoritative
        }
      }

      return {
        isGitRepo: true,
        ...(branch ? { branch } : {}),
        headSha,
        dirtyFiles,
        untrackedFiles,
        parallelCommitsSinceCheckpoint: parallelCommits,
      };
    } catch (err) {
      return {
        isGitRepo: true,
        dirtyFiles: [],
        untrackedFiles: [],
        parallelCommitsSinceCheckpoint: [],
        unreadableReason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Phase 5 C2 (G7): Verifies milestone recovery preconditions (checkpoint completeness,
   * latest user goal/constraints, live Git baseline & parallel commits, zero active tasks,
   * zero pending human approvals, readable original transcript & artifact evidence) and
   * constructs a danger-grant-free recovery packet.
   */
  prepareMilestoneRecovery(
    sessionRef: string,
    options: {
      readonly milestoneId: string;
      readonly newGoal: string;
      readonly newConstraints?: readonly string[];
      readonly sinceCommit?: string;
      readonly gitBaselineOverride?: MilestoneGitBaseline;
    },
  ): MilestoneRecoveryVerification {
    const session = this.workSessions.getWorkSession(sessionRef);
    const checkpoint = this.store.getLatestSessionCheckpoint(session.id);
    const allTasks = this.store.listSessionTasks('work_session', session.id);
    const transcriptSession = this.store.getSession(session.transcriptSessionId);
    const originalMessages = transcriptSession
      ? this.store.listMessages(session.transcriptSessionId)
      : [];

    const effectiveWorkspaceRoot =
      session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;

    const activeTaskKeys: string[] = [];
    const waitingApprovalKeys: string[] = [];
    const openItems: string[] = [];
    const completedTaskKeys: string[] = [];
    const artifactRefs: MilestoneArtifactRef[] = [];
    const seenArtifacts = new Set<string>();
    const taskOutcomes = new Map<string, VerificationGateTaskOutcomeHint>();

    const normalizeWorkspaceArtifactPath = (rawArtifact: string): string | undefined => {
      let cleaned = rawArtifact.trim().replace(/^[-*•]\s*/u, '').trim();
      if (!cleaned) return undefined;
      if (/^(?:无|none|n\/a|\(none\)|-)$/iu.test(cleaned)) return undefined;

      // Unwrap Markdown links like `[replay.md](file:///abs/path#L1-L2)` or `[a.ts](src/a.ts)`
      const mdLink = /^\[[^\]]*\]\(([^)]+)\)/u.exec(cleaned);
      if (mdLink?.[1]) {
        cleaned = mdLink[1].trim();
      }
      cleaned = cleaned.replace(/^`+|`+$/gu, '').trim();
      if (!cleaned) return undefined;

      // Strip line-range anchors (`#L10-L20`, `:10-20`, `:L10`)
      cleaned = cleaned.replace(/(?:(?:#|:)L?\d+(?:-L?\d+)?)$/u, '').trim();
      if (!cleaned) return undefined;

      // Ignore non-local URLs (http/https/conversation/notes/senv/etc.)
      if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(cleaned)) {
        if (!/^file:\/\//iu.test(cleaned)) return undefined;
        try {
          cleaned = fileURLToPath(cleaned);
        } catch {
          return undefined;
        }
      }

      // If an absolute local path points outside the active workspace root, treat it as an
      // external read-only evidence pointer rather than an unreadable workspace artifact.
      if (path.isAbsolute(cleaned)) {
        const resolvedRoot = path.resolve(effectiveWorkspaceRoot);
        const resolvedTarget = path.resolve(cleaned);
        const rel = path.relative(resolvedRoot, resolvedTarget);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          return undefined;
        }
        return rel || undefined;
      }

      return cleaned;
    };

    for (const t of allTasks) {
      const label = t.key ?? t.id;
      if (isPendingWorkerProposal(t)) {
        openItems.push(`Pending proposal [${label}]: ${t.title}`);
        continue;
      }
      if (t.status === 'waiting_approval') {
        waitingApprovalKeys.push(label);
        openItems.push(`Waiting approval [${label}]: ${t.title}`);
        continue;
      }
      if (t.status === 'in_progress' || this.sessionTasks.isTaskRunning(t.id)) {
        activeTaskKeys.push(label);
        openItems.push(`Active task [${label}]: ${t.title}`);
        continue;
      }
      if (t.status === 'done') {
        completedTaskKeys.push(label);
        const outcome = this.sessionTasks.getTaskOutcomeDecision(t.id);
        if (outcome) {
          taskOutcomes.set(t.id, {
            ...(outcome.reviewVerdict ? { reviewVerdict: outcome.reviewVerdict } : {}),
            ...(outcome.blockingFindings ? { blockingFindings: outcome.blockingFindings } : {}),
            ...(outcome.errorCategory ? { errorCategory: outcome.errorCategory } : {}),
          });
        } else if (t.roleId === 'reviewer' || t.stepId?.trim().toLowerCase() === 'review') {
          const rawOutput = this.sessionTasks.getTaskAssistantOutputForVerification(session, t);
          if (rawOutput) {
            taskOutcomes.set(t.id, { rawOutput });
          }
        }
        for (const rawArt of t.artifacts) {
          const cleaned = normalizeWorkspaceArtifactPath(rawArt);
          if (!cleaned || seenArtifacts.has(cleaned)) continue;
          seenArtifacts.add(cleaned);
          const info = inspectWorkspaceFileVersion(effectiveWorkspaceRoot, cleaned);
          artifactRefs.push({
            path: info.relativePath ?? cleaned,
            taskKey: label,
            ...(info.contentVersion ? { version: info.contentVersion } : {}),
            readable: info.exists && info.reason !== 'path_escape' && info.reason !== 'invalid_path',
            ...(info.reason ? { reason: info.reason } : {}),
          });
        }
      } else if (t.status === 'failed' || t.status === 'blocked' || t.status === 'pending') {
        openItems.push(
          `Task [${label}] (${t.status}): ${t.title}${t.error ? ` — ${t.error.slice(0, 120)}` : ''}`,
        );
      }
    }

    // Phase 5 C2 x Q2 (P2-1): only carry over genuinely unresolved Review FAILs (exclude
    // historical FAILs already cleared by a lineage-linked passing re-review).
    const unresolvedReviewFailures = findUnresolvedReviewerFailures({
      allTasks,
      scopedTasks: allTasks,
      taskOutcomes,
    });
    for (const rev of unresolvedReviewFailures) {
      const label = rev.task.key ?? rev.task.id;
      openItems.push(
        `Review FAIL [${label}]: ${rev.blockingFindings.slice(0, 2).join('; ') || rev.task.title}`,
      );
    }

    const effectiveSinceCommit = options.sinceCommit ?? session.worktree?.baseCommit;
    const gitBaseline =
      options.gitBaselineOverride ??
      this.inspectMilestoneGitBaseline(
        effectiveWorkspaceRoot,
        effectiveSinceCommit ? { sinceCommit: effectiveSinceCommit } : undefined,
      );

    // Phase 5 C2 (P1-2): extract non-system-synthesized user messages created after checkpoint.createdAt
    const checkpointCreatedMs = checkpoint ? Date.parse(checkpoint.createdAt) : Number.NaN;
    const isSystemSynthesizedUserMsg = (text: string): boolean => {
      const trimmed = text.trim();
      return (
        trimmed.startsWith('[Background dispatch') ||
        trimmed.startsWith('[Milestone ') ||
        trimmed.startsWith('# Milestone Recovery Packet:') ||
        trimmed.startsWith('[中断前进度') ||
        trimmed.startsWith(`Resume ${session.code}`)
      );
    };
    const postCheckpointUserRequests: string[] = [];
    if (checkpoint) {
      for (const msg of originalMessages) {
        if (msg.role !== 'user') continue;
        const msgMs = Date.parse(msg.createdAt);
        const isAfter =
          Number.isFinite(checkpointCreatedMs) && Number.isFinite(msgMs)
            ? msgMs > checkpointCreatedMs
            : msg.createdAt > checkpoint.createdAt;
        if (!isAfter) continue;
        const trimmed = msg.content.trim();
        if (!trimmed || isSystemSynthesizedUserMsg(trimmed)) continue;
        const sanitized = stripDangerGrantsFromSummary(trimmed);
        if (sanitized) postCheckpointUserRequests.push(sanitized);
      }
    }

    return buildMilestoneRecoveryPacket({
      sessionCode: session.code,
      sessionTitle: session.title,
      milestoneId: options.milestoneId,
      newGoal: options.newGoal,
      previousGoal: session.goal,
      ...(postCheckpointUserRequests.length > 0 ? { postCheckpointUserRequests } : {}),
      ...(options.newConstraints ? { newConstraints: options.newConstraints } : {}),
      ...(checkpoint
        ? {
            checkpoint: {
              version: checkpoint.version,
              stage: checkpoint.stage,
              ...(checkpoint.confirmedIntent ? { confirmedIntent: checkpoint.confirmedIntent } : {}),
              ...(checkpoint.criterion ? { criterion: checkpoint.criterion } : {}),
              decisions: checkpoint.decisions,
              blockers: checkpoint.blockers,
              nextAction: checkpoint.nextAction,
              contextSummary: checkpoint.contextSummary,
              createdAt: checkpoint.createdAt,
            },
          }
        : {}),
      openItems,
      activeTaskKeys,
      waitingApprovalKeys,
      artifactRefs,
      gitBaseline,
      previousSessionId: session.transcriptSessionId,
      ...(transcriptSession?.acpSessionId
        ? { previousAcpSessionId: transcriptSession.acpSessionId }
        : {}),
      originalHistoryMessageCount: originalMessages.length,
      completedTaskKeys,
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
        '- When pausing for user decision with explicit Choices, append a hidden `<!-- orc-quick-actions: [{"label":"...","prompt":"...","recommended":true}] -->` JSON array matching those choices so Inbox buttons stay deterministic.',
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

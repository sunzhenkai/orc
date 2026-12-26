import type { HarnessEvent } from 'harnix';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  assessInTurnEscalation,
  assessOrchestratorInput,
  evaluateTaskTransition,
  extractShellCommandFromRequest,
  extractSuggestedTaskTitle,
  isSafeReadOnlyShellCommand,
  taskStatusToCheckpointStage,
  type PermissionMode,
  type Task,
  type TaskWorkflow,
} from '../domain/types.js';
import { normalizePluginToolName } from '../plugins/registry.js';
import type { OrcProcessControlPort, TrackerToolSignal } from '../plugins/types.js';
import type { CheckpointService } from './checkpoint-service.js';
import type { PlannerService } from './planner-service.js';
import type { TodoService } from './todo-service.js';

const DIRECT_MUTATING_WORKSPACE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'remove_file',
  'apply_patch',
  'patch_file',
]);

const SHELL_EXECUTION_TOOL_NAMES = new Set([
  'run_command',
  'run_shell',
  'bash',
  'shell',
  'exec',
  'execute_command',
]);

const READONLY_WORKSPACE_TOOL_NAMES = new Set([
  'read_file',
  'list_dir',
  'list_files',
  'find_files',
  'find_by_name',
  'glob',
  'grep',
  'grep_search',
  'search_files',
  'view_file',
]);

function isReadOnlyShellToolEvent(
  event: Extract<HarnessEvent, { readonly type: 'tool.started' }>,
): boolean {
  const rawCmd =
    extractShellCommandFromRequest({ input: event.input }) ??
    (typeof event.title === 'string' && event.title.trim() ? event.title.trim() : undefined);
  if (!rawCmd) return false;
  return isSafeReadOnlyShellCommand(rawCmd);
}

export interface BeginOrchestratorTurnInput {
  readonly domainSlug: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly userInput: string;
  readonly initialTaskId?: string;
  readonly workflow?: TaskWorkflow;
  readonly permissionMode: PermissionMode;
  readonly autoTrackEnabled: boolean;
  /**
   * When true (TUI Main Deck turns with no active task), newly auto-tracked or agent-created
   * tasks never hijack the main session's `taskId` or UI focus; escalation hands off cleanly
   * to BackgroundTaskService via `onEscalateToBackground`.
   */
  readonly mainDeckNonBlocking?: boolean;
  readonly onEscalateToBackground?: (task: Task) => void;
  readonly processControl?: OrcProcessControlPort;
}

export interface FinishOrchestratorTurnOutcome {
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly replyText?: string;
  readonly partialText?: string;
  readonly progressSummary?: string;
  readonly error?: string;
  readonly deniedPermissions?: readonly {
    readonly requestId: string;
    readonly toolName?: string;
    readonly toolTitle?: string;
    readonly reason?: string;
  }[];
}

export interface FinishOrchestratorTurnResult {
  readonly activeTask?: Task;
  readonly autoCreatedTask?: Task;
  readonly escalatedToBackgroundTask?: Task;
}

export interface OrchestratorTurnTracker {
  attachRun(runId: string): void;
  getActiveTask(): Task | undefined;
  getActiveTaskId(): string | undefined;
  getActiveTaskCode(): string | undefined;
  getAutoCreatedTask(): Task | undefined;
  getEscalatedToBackgroundTask(): Task | undefined;
  onTaskCreatedInMainDeck(task: Task): void;
  onTaskDispatchedInMainDeck(taskId: string): void;
  onTaskFocused(task: Task | null): void;
  onTrackerSignal(signal: TrackerToolSignal): void;
  onHarnessEvent(event: HarnessEvent): void;
  finishTurn(outcome: FinishOrchestratorTurnOutcome): FinishOrchestratorTurnResult;
}

function isOpenTask(task: Task | undefined): task is Task {
  return Boolean(task && task.status !== 'completed' && task.status !== 'cancelled');
}

function compactSummary(text: string, maxLen = 220): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

/**
 * Orchestrator-mode automatic long-horizon task detection, creation, binding,
 * state progression, and post-turn checkpoint synchronization.
 *
 * Strictly scoped to Orchestrator mode (never invoked in Chat or Subtask mode).
 */
export class TaskTrackerService {
  constructor(
    private readonly store: SqliteStore,
    private readonly planner: PlannerService,
    private readonly todos: TodoService,
    private readonly checkpoints: CheckpointService,
  ) {}

  beginTurn(input: BeginOrchestratorTurnInput): OrchestratorTurnTracker {
    const turnStartedIso = new Date().toISOString();
    const canAutoCreate = input.autoTrackEnabled && input.permissionMode !== 'readonly';
    const initialTask = input.initialTaskId
      ? this.store.getTaskById(input.initialTaskId)
      : undefined;
    const nonBlockingMainDeck = Boolean(input.mainDeckNonBlocking && !isOpenTask(initialTask));

    let activeTask: Task | undefined = isOpenTask(initialTask) ? initialTask : undefined;
    let autoCreatedTask: Task | undefined;
    let escalatedToBackgroundTask: Task | undefined;
    let pendingMainDeckCreatedTask: Task | undefined;
    let postCreateReadOnlyToolCount = 0;
    let runId: string | undefined;

    let todoCount = 0;
    let writeDelegationCount = 0;
    let mutatingToolCallCount = 0;
    let consultRoleCount = 0;
    let explicitCheckpointSaved = false;
    let hadMeaningfulProgress = false;
    const mutatingToolCallIds = new Set<string>();
    const deniedPermissionRequestIds = new Set<string>();

    const bindActiveTask = (task: Task): void => {
      activeTask = task;
      this.store.updateSession(input.sessionId, { taskId: task.id });
      if (runId) {
        this.store.linkRunToTask(runId, task.id);
      }
      this.store.linkSessionDelegationsToTask(input.sessionId, task.id, turnStartedIso);
      input.processControl?.selectTask?.(task.code);
      input.processControl?.onStateChanged?.();
    };

    const handoffTaskToBackground = (task: Task): void => {
      if (escalatedToBackgroundTask) return;
      escalatedToBackgroundTask = task;
      pendingMainDeckCreatedTask = undefined;
      if (runId) {
        this.store.linkRunToTask(runId, task.id);
      }
      this.store.linkSessionDelegationsToTask(input.sessionId, task.id, turnStartedIso);
      const movedTodos = this.todos.rebindScope('session', input.sessionId, 'task', task.id);
      if (movedTodos > 0) {
        input.processControl?.onTodosChanged?.('task', task.id);
      }
      input.processControl?.onStateChanged?.();
      input.onEscalateToBackground?.(task);
    };

    const tryAutoAdvance = (targetStatus: 'exploring' | 'running', reason: string): void => {
      if (!activeTask) return;
      const fresh = this.store.getTaskById(activeTask.id);
      if (!fresh) return;
      activeTask = fresh;
      if (fresh.status === targetStatus) return;

      if (targetStatus === 'exploring' && fresh.status !== 'draft') {
        return;
      }
      if (
        targetStatus === 'running' &&
        fresh.status !== 'draft' &&
        fresh.status !== 'exploring' &&
        fresh.status !== 'planning' &&
        fresh.status !== 'approved'
      ) {
        return;
      }

      const evalRes = evaluateTaskTransition(
        fresh,
        targetStatus,
        this.planner.buildTransitionContext(fresh.id),
      );
      if (!evalRes.allowed) return;

      const moved = this.planner.transitionTask(fresh.id, targetStatus, {
        reason,
        actor: 'auto_tracker',
      });
      activeTask = moved.task;
      hadMeaningfulProgress = true;
      input.processControl?.onStateChanged?.();
    };

    const tryEscalateInTurn = (): void => {
      if (escalatedToBackgroundTask) return;
      if (nonBlockingMainDeck && pendingMainDeckCreatedTask) {
        if (todoCount >= 2 || writeDelegationCount >= 1 || mutatingToolCallCount >= 1) {
          handoffTaskToBackground(pendingMainDeckCreatedTask);
        }
        return;
      }
      if (activeTask || !canAutoCreate) return;
      const esc = assessInTurnEscalation({
        userInput: input.userInput,
        todoCount,
        writeDelegationCount,
        mutatingToolCallCount,
        consultRoleCount,
      });
      if (!esc.shouldEscalate) return;

      const created = this.planner.createTask({
        domainSlug: input.domainSlug,
        title: extractSuggestedTaskTitle(input.userInput),
        problem: input.userInput.trim() || 'Orchestrated task',
        cwd: input.cwd,
        tier: esc.tier,
        policy:
          input.workflow === 'sage'
            ? { ...esc.policy, workflow: 'sage', requireExplore: true }
            : esc.policy,
        permissionMode: input.permissionMode,
        autoCreated: true,
        routeReason: esc.routeReason,
        originSessionId: input.sessionId,
      });

      // Migrate any session-scoped todos created earlier in this same turn into the new task
      const movedTodos = this.todos.rebindScope('session', input.sessionId, 'task', created.id);
      if (movedTodos > 0) {
        input.processControl?.onTodosChanged?.('task', created.id);
      }

      autoCreatedTask = created;
      hadMeaningfulProgress = true;

      this.checkpoints.saveCheckpoint(created.id, {
        stage: 'intent',
        nextAction:
          created.policy.workflow === 'sage'
            ? 'Thorough read-only search & knowledge exploration: confirm real intent, boundaries, and best execution path before editing.'
            : 'Continue tracking active execution steps and verify before completion.',
        contextSummary: esc.routeReason,
      });

      if (nonBlockingMainDeck) {
        handoffTaskToBackground(created);
        return;
      }

      bindActiveTask(created);

      if (writeDelegationCount > 0 || mutatingToolCallCount > 0) {
        tryAutoAdvance('running', 'In-turn execution activity started');
      } else if (consultRoleCount > 0 || created.policy.requireExplore) {
        tryAutoAdvance('exploring', 'In-turn reconnaissance started');
      }
    };

    // Channel 1: Pre-turn zero-latency detection for clear long-horizon / multi-step tasks
    if (!activeTask && canAutoCreate) {
      const assessment = assessOrchestratorInput(input.userInput);
      if (assessment.shouldAutoCreate) {
        const created = this.planner.createTask({
          domainSlug: input.domainSlug,
          title: assessment.suggestedTitle,
          problem: input.userInput.trim(),
          cwd: input.cwd,
          tier: assessment.recommendedTier,
          policy:
            input.workflow === 'sage'
              ? { ...assessment.recommendedPolicy, workflow: 'sage', requireExplore: true }
              : assessment.recommendedPolicy,
          permissionMode: input.permissionMode,
          autoCreated: true,
          routeReason: assessment.routeReason,
          originSessionId: input.sessionId,
        });
        autoCreatedTask = created;
        hadMeaningfulProgress = true;

        const initialNextAction =
          created.policy.workflow === 'sage'
            ? 'Thorough read-only search & knowledge exploration: confirm real intent, boundaries, and best execution path before editing.'
            : created.policy.planMode === 'formal'
              ? 'Explore context if needed, draft 4-section plan, align with user and approve before execution.'
              : created.policy.planMode === 'light'
                ? 'Outline concrete steps (todos), execute cleanly, and verify before completion.'
                : 'Execute directly and confirm result.';
        this.checkpoints.saveCheckpoint(created.id, {
          stage: 'intent',
          nextAction: initialNextAction,
          contextSummary: assessment.routeReason,
        });

        if (nonBlockingMainDeck) {
          handoffTaskToBackground(created);
        } else {
          bindActiveTask(created);
        }
      }
    }

    return {
      attachRun: (attachedRunId: string) => {
        runId = attachedRunId;
        const targetId = activeTask?.id ?? escalatedToBackgroundTask?.id;
        if (targetId) {
          this.store.linkRunToTask(attachedRunId, targetId);
        }
      },

      getActiveTask: () => {
        if (!activeTask) return undefined;
        activeTask = this.store.getTaskById(activeTask.id);
        return activeTask;
      },

      getActiveTaskId: () => activeTask?.id,

      getActiveTaskCode: () => activeTask?.code,

      getAutoCreatedTask: () => autoCreatedTask,

      getEscalatedToBackgroundTask: () => escalatedToBackgroundTask,

      onTaskCreatedInMainDeck: (task: Task) => {
        hadMeaningfulProgress = true;
        if (todoCount > 0 && !activeTask) {
          const moved = this.todos.rebindScope('session', input.sessionId, 'task', task.id);
          if (moved > 0) {
            input.processControl?.onTodosChanged?.('task', task.id);
          }
        }
        if (nonBlockingMainDeck) {
          pendingMainDeckCreatedTask = task;
          postCreateReadOnlyToolCount = 0;
          input.processControl?.onStateChanged?.();
          return;
        }
        bindActiveTask(task);
      },

      onTaskDispatchedInMainDeck: (taskId: string) => {
        if (pendingMainDeckCreatedTask?.id === taskId) {
          pendingMainDeckCreatedTask = undefined;
          postCreateReadOnlyToolCount = 0;
        }
      },

      onTaskFocused: (task: Task | null) => {
        if (!task) {
          activeTask = undefined;
          this.store.updateSession(input.sessionId, { taskId: null });
          input.processControl?.onStateChanged?.();
          return;
        }
        hadMeaningfulProgress = true;
        // Move any session-scoped todos if user/agent just created a fresh task in this turn
        if (todoCount > 0 && !activeTask) {
          const moved = this.todos.rebindScope('session', input.sessionId, 'task', task.id);
          if (moved > 0) {
            input.processControl?.onTodosChanged?.('task', task.id);
          }
        }
        bindActiveTask(task);
      },

      onTrackerSignal: (signal: TrackerToolSignal) => {
        if (signal.kind === 'task_dispatched') {
          if (pendingMainDeckCreatedTask?.id === signal.taskId) {
            pendingMainDeckCreatedTask = undefined;
            postCreateReadOnlyToolCount = 0;
          }
          hadMeaningfulProgress = true;
          return;
        }
        if (signal.kind === 'todo_updated') {
          todoCount = Math.max(todoCount, signal.totalCount);
          hadMeaningfulProgress = true;
          tryEscalateInTurn();
          return;
        }
        if (signal.kind === 'consult_role') {
          consultRoleCount += 1;
          hadMeaningfulProgress = true;
          if (nonBlockingMainDeck && pendingMainDeckCreatedTask && !escalatedToBackgroundTask) {
            handoffTaskToBackground(pendingMainDeckCreatedTask);
            return;
          }
          tryAutoAdvance('exploring', `Consulted @${signal.role}`);
          return;
        }
        if (signal.kind === 'delegate_role') {
          writeDelegationCount += 1;
          hadMeaningfulProgress = true;
          tryEscalateInTurn();
          if (!escalatedToBackgroundTask) {
            tryAutoAdvance('running', `Delegated implementation to @${signal.role}`);
          }
          return;
        }
        if (signal.kind === 'checkpoint_saved') {
          explicitCheckpointSaved = true;
          hadMeaningfulProgress = true;
          return;
        }
        if (signal.kind === 'task_mutated') {
          hadMeaningfulProgress = true;
        }
      },

      onHarnessEvent: (event: HarnessEvent) => {
        if (event.type === 'permission.resolved') {
          if (event.decision.outcome === 'deny') {
            deniedPermissionRequestIds.add(event.requestId);
          }
          return;
        }
        if (event.type !== 'tool.started') return;
        const normalized = normalizePluginToolName(event.toolName);
        const isShell = SHELL_EXECUTION_TOOL_NAMES.has(normalized);
        const isReadOnlyShell = isShell && isReadOnlyShellToolEvent(event);
        const isMutating =
          DIRECT_MUTATING_WORKSPACE_TOOL_NAMES.has(normalized) || (isShell && !isReadOnlyShell);

        if (isMutating) {
          mutatingToolCallCount += 1;
          mutatingToolCallIds.add(event.toolCallId);
          tryEscalateInTurn();
          if (!escalatedToBackgroundTask) {
            tryAutoAdvance('running', `Workspace tool '${normalized}' invoked`);
          }
          return;
        }

        if (isReadOnlyShell || READONLY_WORKSPACE_TOOL_NAMES.has(normalized)) {
          if (nonBlockingMainDeck && pendingMainDeckCreatedTask && !escalatedToBackgroundTask) {
            postCreateReadOnlyToolCount += 1;
            if (postCreateReadOnlyToolCount >= 2) {
              handoffTaskToBackground(pendingMainDeckCreatedTask);
            }
            return;
          }
          if (activeTask && activeTask.status === 'draft' && activeTask.policy.requireExplore) {
            tryAutoAdvance('exploring', `Read-only tool '${normalized}' invoked`);
          }
        }
      },

      finishTurn: (outcome: FinishOrchestratorTurnOutcome): FinishOrchestratorTurnResult => {
        if (escalatedToBackgroundTask) {
          const fresh =
            this.store.getTaskById(escalatedToBackgroundTask.id) ?? escalatedToBackgroundTask;
          return {
            ...(autoCreatedTask ? { autoCreatedTask: fresh } : {}),
            escalatedToBackgroundTask: fresh,
          };
        }
        if (!activeTask) {
          return { ...(autoCreatedTask ? { autoCreatedTask } : {}) };
        }
        let current = this.store.getTaskById(activeTask.id);
        if (!current) {
          return { ...(autoCreatedTask ? { autoCreatedTask } : {}) };
        }

        // If the turn auto-created a task while running inside a different session (e.g. main orchestratorSession),
        // mirror this initial exchange into the task's dedicated orchestratorSessionId so switching to the task
        // displays the full transcript instead of an empty history.
        if (
          autoCreatedTask &&
          input.sessionId !== autoCreatedTask.orchestratorSessionId &&
          this.store.listMessages(autoCreatedTask.orchestratorSessionId).length === 0
        ) {
          const cleanUser = input.userInput.trim();
          if (cleanUser) {
            this.store.appendMessage({
              sessionId: autoCreatedTask.orchestratorSessionId,
              role: 'user',
              content: cleanUser,
            });
          }
          if (outcome.replyText && outcome.replyText.trim()) {
            this.store.appendMessage({
              sessionId: autoCreatedTask.orchestratorSessionId,
              role: 'assistant',
              content: outcome.replyText,
            });
          }
        }

        if (outcome.status === 'cancelled') {
          if (current.status === 'running') {
            current = this.planner.transitionTask(current.id, 'paused', {
              reason: 'Orchestrator turn cancelled by user',
              actor: 'auto_tracker',
            }).task;
          }
          const latest = this.store.getLatestTaskCheckpoint(current.id);
          const preservedFollowUps = (latest?.blockers ?? []).filter((b) =>
            b.startsWith('Queued follow-up'),
          );
          const progressBits = [
            outcome.progressSummary,
            outcome.partialText ? `部分输出：${compactSummary(outcome.partialText, 160)}` : undefined,
          ].filter((x): x is string => Boolean(x));
          this.checkpoints.saveCheckpoint(current.id, {
            stage: taskStatusToCheckpointStage(current.status),
            ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
            ...(latest?.criterion ? { criterion: latest.criterion } : {}),
            decisions: latest?.decisions ?? [],
            blockers: [...preservedFollowUps, 'Turn cancelled by user'],
            nextAction:
              preservedFollowUps.length > 0 && latest?.nextAction
                ? latest.nextAction
                : 'Resume task from interrupted breakpoint.',
            contextSummary:
              progressBits.length > 0
                ? `Paused at status '${current.status}' after cancellation. ${progressBits.join('；')}`
                : `Paused at status '${current.status}' after cancellation.`,
          });
          input.processControl?.onStateChanged?.();
          return {
            activeTask: current,
            ...(autoCreatedTask ? { autoCreatedTask } : {}),
          };
        }

        if (outcome.status === 'failed') {
          const errText = outcome.error?.trim() || 'Unknown orchestrator error';
          const latest = this.store.getLatestTaskCheckpoint(current.id);
          const progressBits = [
            outcome.progressSummary,
            outcome.partialText ? `部分输出：${compactSummary(outcome.partialText, 160)}` : undefined,
          ].filter((x): x is string => Boolean(x));
          this.checkpoints.saveCheckpoint(current.id, {
            stage: current.status === 'running' ? 'failed' : taskStatusToCheckpointStage(current.status),
            ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
            ...(latest?.criterion ? { criterion: latest.criterion } : {}),
            decisions: latest?.decisions ?? [],
            blockers: [errText],
            nextAction: 'Inspect failure and resume or adjust task policy.',
            contextSummary:
              progressBits.length > 0
                ? `Turn failed at status '${current.status}': ${compactSummary(errText, 140)} | ${progressBits.join('；')}`
                : `Turn failed at status '${current.status}': ${compactSummary(errText, 180)}`,
          });
          input.processControl?.onStateChanged?.();
          return {
            activeTask: current,
            ...(autoCreatedTask ? { autoCreatedTask } : {}),
          };
        }

        // Completed turn: auto-sync progress checkpoint only when genuine progress happened
        // (do NOT treat denied workspace tool calls as progress, and never overwrite an existing
        // checkpoint with a synthetic empty-reply placeholder like "Orchestrator turn synced").
        const executedMutatingCount = [...mutatingToolCallIds].filter(
          (id) => !deniedPermissionRequestIds.has(id),
        ).length;
        const effectiveProgress = hadMeaningfulProgress || executedMutatingCount > 0;
        const replyExcerpt = outcome.replyText ? compactSummary(outcome.replyText, 180) : '';
        const deniedList = outcome.deniedPermissions ?? [];

        if (
          (effectiveProgress || Boolean(autoCreatedTask)) &&
          !explicitCheckpointSaved &&
          current.status !== 'completed' &&
          current.status !== 'cancelled'
        ) {
          const todoSnap = this.todos.getTree('task', current.id);
          const subtasks = this.store.listSubtasks(current.id);
          const doneSubs = subtasks.filter(
            (s) => s.status === 'completed' || s.status === 'skipped',
          ).length;
          const hasStructuredProgress = todoSnap.summary.total > 0 || subtasks.length > 0;

          if (!replyExcerpt && (deniedList.length > 0 || !hasStructuredProgress)) {
            // Skip synthetic empty-turn checkpoint overwrite; let background recovery or blocker
            // handling record an explicit diagnostic checkpoint if the turn remains empty.
            const refreshed = this.store.getTaskById(current.id);
            input.processControl?.onStateChanged?.();
            return {
              ...(refreshed ? { activeTask: refreshed } : {}),
              ...(autoCreatedTask ? { autoCreatedTask } : {}),
            };
          }

          const progressBits: string[] = [`status=${current.status}`];
          if (todoSnap.summary.total > 0) {
            progressBits.push(`todos=${todoSnap.summary.completed}/${todoSnap.summary.total}`);
          }
          if (subtasks.length > 0) {
            progressBits.push(`subtasks=${doneSubs}/${subtasks.length}`);
          }
          const contextSummary = replyExcerpt
            ? `[${progressBits.join(' · ')}] ${replyExcerpt}`
            : `已更新任务进度（${progressBits.join(' · ')}）。`;

          const latest = this.store.getLatestTaskCheckpoint(current.id);
          const stage = taskStatusToCheckpointStage(current.status);
          const defaultNextAction =
            current.status === 'plan_ready'
              ? 'Review and approve the plan before execution.'
              : current.status === 'verifying'
                ? 'Verify acceptance criteria and complete the task.'
                : current.status === 'exploring'
                  ? 'Continue exploring context and confirm scope before executing.'
                  : current.status === 'planning'
                    ? 'Draft and validate the 4-section plan before execution.'
                    : current.status === 'blocked'
                      ? 'Resolve blockers before resuming execution.'
                      : 'Continue advancing active task steps.';
          const staleLatestAction =
            !latest?.nextAction ||
            latest.stage !== stage ||
            /resume task from (interrupted|paused) breakpoint/iu.test(latest.nextAction) ||
            /explore context, draft/iu.test(latest.nextAction);
          const nextAction = staleLatestAction ? defaultNextAction : latest.nextAction;

          const isDuplicate =
            latest &&
            latest.stage === stage &&
            latest.contextSummary === contextSummary &&
            latest.nextAction === nextAction;

          if (!isDuplicate) {
            this.checkpoints.saveCheckpoint(current.id, {
              stage,
              ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
              ...(latest?.criterion ? { criterion: latest.criterion } : {}),
              decisions: latest?.decisions ?? [],
              blockers: latest?.blockers ?? [],
              nextAction,
              contextSummary,
            });
          }
        }

        const refreshed = this.store.getTaskById(current.id);
        input.processControl?.onStateChanged?.();
        return {
          ...(refreshed ? { activeTask: refreshed } : {}),
          ...(autoCreatedTask ? { autoCreatedTask } : {}),
        };
      },
    };
  }
}

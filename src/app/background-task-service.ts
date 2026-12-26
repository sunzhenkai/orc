import crypto from 'node:crypto';
import type { HarnessEvent, HarnessLivenessInfo, HarnessPlanEntry } from 'harnix';
import {
  extractTouchedPathsFromRunEvents,
  extractTouchedPathsFromTools,
  inspectGitDeliveryState,
  type GitDeliverySnapshot,
} from '../adapters/git/git-delivery-inspector.js';
import type {
  AgentExecutionPort,
  InteractivePermissionPrompt,
} from '../adapters/harnix/bridge.js';
import {
  LEASE_HEARTBEAT_INTERVAL_MS,
  LEASE_STALE_TTL_MS,
  TaskLeaseConflictError,
  type SqliteStore,
} from '../adapters/storage/sqlite-store.js';
import { ConcurrencySemaphore } from '../domain/concurrency.js';
import {
  assessOrchestratorInput,
  canTransitionTask,
  evaluateTaskTransition,
  extractSuggestedTaskTitle,
  resolvePresetLaunchConfig,
  taskStatusToCheckpointStage,
  type AgentBinding,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type Task,
  type TaskExecutionPolicy,
  type TaskHandoffView,
  type TaskPreset,
  type TaskTier,
  type TaskWorkflow,
} from '../domain/types.js';
import type { OrcProcessControlPort } from '../plugins/types.js';
import type { AgentService } from './agent-service.js';
import {
  EMPTY_REPLY_AFTER_PERMISSION_DENIAL_PREFIX,
  type ChatService,
  type DeniedPermissionRecord,
} from './chat-service.js';
import type { CheckpointService, TaskResumeSnapshot } from './checkpoint-service.js';
import type { DelegationService } from './delegation-service.js';
import type { DomainService } from './domain-service.js';
import type { Orchestrator, SubtaskRunCallbacks } from './orchestrator.js';
import type { PlannerService } from './planner-service.js';
import type { TaskHandoffService } from './task-handoff-service.js';
import {
  assessTaskHealthHeuristic,
  type TaskHealthObserver,
  type TaskHealthSnapshot,
  type TaskHealthToolSnapshot,
  type TaskStuckAssessment,
} from './task-health-observer.js';
import type { WorktreeService } from './worktree-service.js';

const DEFAULT_HEALTH_INSPECT_COOLDOWN_MS = 180_000;
const MAX_PERMISSION_DENIAL_AUTO_RECOVERIES = 1;

function isEmptyReplyAfterDenialWarning(warning: string): boolean {
  return warning.startsWith(EMPTY_REPLY_AFTER_PERMISSION_DENIAL_PREFIX);
}

function appendUniqueWarnings(target: string[], incoming: readonly string[]): void {
  for (const warning of incoming) {
    if (!target.includes(warning)) {
      target.push(warning);
    }
  }
}

function formatDeniedPermissionsSummary(denied: readonly DeniedPermissionRecord[]): string {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const d of denied) {
    const tool = d.toolName?.trim() || 'tool';
    const title = d.toolTitle?.replace(/\s+/gu, ' ').trim();
    const clippedTitle =
      title && title.length > 56 ? `${title.slice(0, 55)}…` : title;
    const reason = d.reason?.trim();
    const entry = `${tool}${clippedTitle ? `(${clippedTitle})` : ''}${reason ? ` [${reason}]` : ''}`;
    if (seen.has(entry)) continue;
    seen.add(entry);
    items.push(entry);
    if (items.length >= 4) break;
  }
  return items.join('；');
}

function buildPermissionDenialRecoveryPrompt(
  task: Task,
  denied: readonly DeniedPermissionRecord[],
): string {
  const deniedList = formatDeniedPermissionsSummary(denied);
  const planHint =
    task.policy.phaseGate === 'plan_approval'
      ? '当前为正式方案审批前阶段，探查完成后请直接调用 `orch_save_plan` 保存完整 4 段方案（## 问题分析 / ## 实施步骤 / ## 风险与应对 / ## 验收标准），并向用户汇总关键取舍。'
      : '请直接复用已查证信息完成当前只读阶段目标并给出完整回复。';
  return [
    '[自动续跑提示 · 阶段权限门禁拦截恢复]',
    `上一轮因工作区只读阶段门禁拦截了以下工具调用，导致回合提前空回复结束：${deniedList}`,
    '请勿再调用被拦截的写操作或复杂 shell 命令（避免 `$()`、反引号、变量展开、重定向与脚本执行）。',
    `请直接复用上一轮已经读取到的上下文，仅使用只读文件/搜索工具、简单只读查询命令与 \`orch_*\` 编排工具继续。${planHint}`,
  ].join('\n');
}

export interface BackgroundTaskServiceOptions {
  readonly healthInspectCooldownMs?: number;
  readonly instanceToken?: string;
  readonly staleLeaseTtlMs?: number;
  readonly worktrees?: WorktreeService;
}

export interface BackgroundTaskLiveTool {
  readonly id: string;
  readonly name: string;
  title?: string;
  input?: unknown;
  status: 'running' | 'ok' | 'error';
  output?: string;
  deniedReason?: string;
  startedAt: number;
  durationMs?: number;
}

export interface BackgroundTaskStreamNote {
  /** Number of tool calls present when the transition occurred so the note renders in-place. */
  readonly afterToolCount: number;
  readonly message: string;
}

export interface BackgroundTaskLiveStream {
  agentLabel: string;
  thinking: string;
  text: string;
  tools: BackgroundTaskLiveTool[];
  transitionNotes?: BackgroundTaskStreamNote[];
  planEntries: readonly HarnessPlanEntry[];
  warnings: string[];
  livenessNote?: string | undefined;
  suspectedStuck?: boolean | undefined;
  tokens?: number;
  durationMs?: number;
  status: 'streaming' | 'done' | 'cancelled' | 'error';
  errorMessage?: string;
}

export interface BackgroundTaskLiveView {
  readonly taskId: string;
  readonly taskCode: string;
  readonly taskTitle: string;
  readonly sessionId: string;
  readonly mode: 'turn' | 'run_task';
  readonly userInput: string;
  readonly activatedSkills?: readonly string[];
  readonly attachedFiles?: readonly string[];
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly activeToolName?: string;
  readonly waitingApproval: boolean;
  readonly waitingSlot: boolean;
  readonly suspectedStuck: boolean;
  readonly lastLiveness?: HarnessLivenessInfo;
  readonly healthAssessment?: TaskStuckAssessment;
  readonly queuedFollowUps: readonly string[];
  readonly stream: BackgroundTaskLiveStream;
}

export interface BackgroundTaskFinishedEvent {
  readonly task: Task;
  readonly outcome: 'completed' | 'cancelled' | 'failed';
  readonly summary?: string;
  readonly handoff?: TaskHandoffView;
  readonly error?: string;
  readonly droppedFollowUps?: readonly string[];
  readonly durationMs: number;
}

export type BackgroundTaskEvent =
  | { readonly kind: 'started'; readonly task: Task; readonly view: BackgroundTaskLiveView }
  | { readonly kind: 'updated'; readonly taskId: string; readonly taskCode: string; readonly view: BackgroundTaskLiveView }
  | { readonly kind: 'cancelled'; readonly taskId: string; readonly taskCode: string }
  | { readonly kind: 'finished'; readonly event: BackgroundTaskFinishedEvent };

export interface TaskMcpBridgePayload {
  readonly mcpServers?: readonly unknown[];
  readonly extraEnvOverrides?: Readonly<Record<string, string>>;
}

export interface DispatchBackgroundTaskTurnOptions {
  /** Existing task code or id. When omitted, a new Task is created synchronously. */
  readonly taskRef?: string;
  readonly domainSlug?: string;
  readonly title?: string;
  readonly problem?: string;
  readonly cwd?: string;
  readonly useWorktree?: boolean;
  readonly baseRef?: string;
  readonly preset?: TaskPreset;
  readonly workflow?: TaskWorkflow;
  readonly tier?: TaskTier;
  readonly policy?: Partial<TaskExecutionPolicy>;
  readonly autoCreated?: boolean;
  readonly routeReason?: string;
  readonly originSessionId?: string;
  /** Prompt sent to the task's dedicated orchestrator session. */
  readonly input: string;
  readonly displayInput?: string;
  readonly attachedFiles?: readonly string[];
  readonly activatedSkills?: readonly string[];
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly injectWorkspaceContext?: boolean;
  readonly processControl?: OrcProcessControlPort;
  readonly mcpProvider?: (task: Task) => Promise<TaskMcpBridgePayload | undefined>;
  readonly onEvent?: (event: HarnessEvent) => void;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export interface DispatchBackgroundRunTaskOptions {
  readonly taskRef: string;
  readonly concurrency?: number;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly continueOnError?: boolean;
  readonly enterVerifying?: boolean;
  readonly agentLabel?: string;
  readonly onDirectEvent?: (event: HarnessEvent) => void;
  readonly onSubtaskStart?: SubtaskRunCallbacks['onSubtaskStart'];
  readonly onSubtaskEvent?: SubtaskRunCallbacks['onSubtaskEvent'];
  readonly onSubtaskFinish?: SubtaskRunCallbacks['onSubtaskFinish'];
  readonly onSubtaskError?: SubtaskRunCallbacks['onSubtaskError'];
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export interface DispatchBackgroundResumeTaskOptions {
  readonly taskRef: string;
  /** Optional guidance for breakpoint resume (forces an orchestrator turn instead of direct DAG run). */
  readonly prompt?: string;
  /** Reset failed subtasks back to ready before resuming. Defaults to true when task status is 'failed'. */
  readonly resetFailed?: boolean;
  readonly concurrency?: number;
  readonly continueOnError?: boolean;
  readonly enterVerifying?: boolean;
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly injectWorkspaceContext?: boolean;
  readonly processControl?: OrcProcessControlPort;
  readonly mcpProvider?: (task: Task) => Promise<TaskMcpBridgePayload | undefined>;
  readonly onEvent?: (event: HarnessEvent) => void;
  readonly onDirectEvent?: (event: HarnessEvent) => void;
  readonly onSubtaskStart?: SubtaskRunCallbacks['onSubtaskStart'];
  readonly onSubtaskEvent?: SubtaskRunCallbacks['onSubtaskEvent'];
  readonly onSubtaskFinish?: SubtaskRunCallbacks['onSubtaskFinish'];
  readonly onSubtaskError?: SubtaskRunCallbacks['onSubtaskError'];
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export interface BackgroundTaskResumeResult {
  readonly task: Task;
  readonly mode: 'already_running' | 'dag_run' | 'turn';
  readonly snapshot?: TaskResumeSnapshot & {
    readonly recoveredSubtaskKeys: readonly string[];
    readonly wasArchived?: boolean;
  };
  readonly handle: BackgroundTaskHandle;
}

export interface BackgroundTaskHandle {
  readonly task: Task;
  readonly queuedFollowUp: boolean;
  readonly queuePosition: number;
  readonly promise: Promise<Task>;
}

interface QueuedFollowUpTurn {
  readonly input: string;
  readonly displayInput: string;
  readonly attachedFiles?: readonly string[];
  readonly activatedSkills?: readonly string[];
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly injectWorkspaceContext?: boolean;
  readonly processControl?: OrcProcessControlPort;
  readonly mcpProvider?: (task: Task) => Promise<TaskMcpBridgePayload | undefined>;
  readonly onEvent?: (event: HarnessEvent) => void;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

interface ActiveBackgroundTaskJob {
  readonly taskId: string;
  readonly taskCode: string;
  readonly sessionId: string;
  readonly mode: 'turn' | 'run_task';
  readonly controller: AbortController;
  readonly leaseToken: string;
  leaseHeartbeatTimer?: ReturnType<typeof setInterval> | undefined;
  readonly startedAt: number;
  lastActivityAt: number;
  userInput: string;
  activatedSkills?: readonly string[] | undefined;
  attachedFiles?: readonly string[] | undefined;
  activeToolName?: string | undefined;
  waitingApproval: boolean;
  waitingSlot: boolean;
  suspectedStuck: boolean;
  lastLiveness?: HarnessLivenessInfo | undefined;
  healthAssessment?: TaskStuckAssessment | undefined;
  lastHealthInspectAt: number;
  healthInspectInFlight: boolean;
  idleThresholdMs: number;
  deleted?: boolean;
  archived?: boolean;
  paused?: boolean;
  cancelled?: boolean;
  readonly followUpQueue: QueuedFollowUpTurn[];
  stream: BackgroundTaskLiveStream;
  promise: Promise<Task>;
}

function compactSummary(text: string | undefined, maxLen = 220): string {
  if (!text) return '';
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

export function makeFreshLiveStream(agentLabel: string): BackgroundTaskLiveStream {
  return {
    agentLabel,
    thinking: '',
    text: '',
    tools: [],
    transitionNotes: [],
    planEntries: [],
    warnings: [],
    status: 'streaming',
  };
}

function makeFreshStream(agentLabel: string): BackgroundTaskLiveStream {
  return makeFreshLiveStream(agentLabel);
}

function wrapBackgroundProcessControl(
  upstream: OrcProcessControlPort | undefined,
  onMutated: () => void,
): OrcProcessControlPort | undefined {
  if (!upstream) return undefined;
  return {
    getState: () => upstream.getState(),
    ...(upstream.isReadOnlyCommand
      ? { isReadOnlyCommand: (cmd: string) => upstream.isReadOnlyCommand!(cmd) }
      : {}),
    executeCommand: (cmd: string) => upstream.executeCommand(cmd),
    // Background tasks must NEVER hijack foreground TUI focus or switch work mode
    selectTask: () => {
      onMutated();
      upstream.onStateChanged?.();
    },
    switchMode: () => {
      onMutated();
      upstream.onStateChanged?.();
    },
    onTodosChanged: (scopeType, scopeId) => {
      onMutated();
      upstream.onTodosChanged?.(scopeType, scopeId);
    },
    onStateChanged: () => {
      onMutated();
      upstream.onStateChanged?.();
    },
  };
}

function summarizeLiveToolsProgress(tools: readonly BackgroundTaskLiveTool[]): string | undefined {
  if (tools.length === 0) return undefined;
  const completed = tools.filter((t) => t.status === 'ok' || t.status === 'error').length;
  const running = tools.filter((t) => t.status === 'running').slice(-2);
  const recent = tools.slice(-3);
  const fmt = (t: BackgroundTaskLiveTool): string => {
    const title = t.title?.replace(/\s+/gu, ' ').trim();
    if (!title) return t.name;
    return `${t.name}(${title.length > 56 ? `${title.slice(0, 55)}…` : title})`;
  };
  if (running.length > 0) {
    return `已执行 ${tools.length} 次工具（完成 ${completed} 次，中断时运行中：${running.map(fmt).join(' / ')}）`;
  }
  return `已执行 ${tools.length} 次工具（完成 ${completed} 次，最近：${recent.map(fmt).join(' → ')}）`;
}

function clearJobStuckState(job: ActiveBackgroundTaskJob): void {
  job.lastActivityAt = Date.now();
  job.suspectedStuck = false;
  job.lastLiveness = undefined;
  job.healthAssessment = undefined;
  job.lastHealthInspectAt = 0;
  job.stream.livenessNote = undefined;
  job.stream.suspectedStuck = false;
}

function applyHarnessEventToStream(
  job: ActiveBackgroundTaskJob,
  event: HarnessEvent,
): void {
  const s = job.stream;
  switch (event.type) {
    case 'thought.delta':
      clearJobStuckState(job);
      s.thinking += event.text;
      break;
    case 'text.delta':
      clearJobStuckState(job);
      s.text += event.text;
      break;
    case 'tool.started': {
      clearJobStuckState(job);
      job.activeToolName = event.toolName;
      s.tools.push({
        id: event.toolCallId,
        name: event.toolName,
        ...(event.title ? { title: event.title } : {}),
        ...(event.input !== undefined ? { input: event.input } : {}),
        status: 'running',
        startedAt: Date.now(),
      });
      break;
    }
    case 'tool.updated': {
      clearJobStuckState(job);
      const existing = s.tools.find((t) => t.id === event.toolCallId);
      if (existing) {
        if (event.title) existing.title = event.title;
        if (event.output !== undefined) {
          existing.output =
            typeof event.output === 'string'
              ? event.output
              : JSON.stringify(event.output, null, 2);
        }
      }
      break;
    }
    case 'tool.completed': {
      clearJobStuckState(job);
      const existing = s.tools.find((t) => t.id === event.toolCallId);
      if (existing) {
        existing.status = event.isError ? 'error' : 'ok';
        existing.output = event.content;
        existing.durationMs = Date.now() - existing.startedAt;
      }
      const nextRunning = [...s.tools].reverse().find((t) => t.status === 'running');
      job.activeToolName = nextRunning?.name;
      break;
    }
    case 'permission.resolved': {
      if (event.decision.outcome === 'deny') {
        const matched =
          s.tools.find((t) => t.id === event.requestId) ??
          [...s.tools].reverse().find((t) => t.status === 'running');
        if (matched) {
          matched.deniedReason = event.decision.reason ?? 'permission denied';
        }
      }
      break;
    }
    case 'plan.updated':
      clearJobStuckState(job);
      s.planEntries = event.entries;
      break;
    case 'agent.liveness':
      if (event.liveness.status === 'active') {
        clearJobStuckState(job);
      } else {
        job.lastLiveness = event.liveness;
        const hasWaitingInputSignal = Boolean(
          event.liveness.waitingForInput ||
            event.liveness.blockedChildren?.some((c) => c.waitingForInput),
        );
        if (event.liveness.status === 'suspected_stuck' || hasWaitingInputSignal) {
          if (hasWaitingInputSignal && job.healthAssessment?.verdict === 'working') {
            job.healthAssessment = undefined;
          }
          job.suspectedStuck = true;
          s.suspectedStuck = true;
          s.livenessNote =
            job.healthAssessment && job.healthAssessment.verdict !== 'working'
              ? `${job.healthAssessment.reason}（${job.healthAssessment.suggestion}）`
              : (event.liveness.message ?? '疑似卡死，等待人工确认');
        } else if (job.healthAssessment && job.healthAssessment.verdict !== 'working') {
          // Preserve prior waiting_input / stuck diagnosis across periodic waiting_tool heartbeats
          // until real stream activity resumes or a fresh observation concludes 'working'.
          job.suspectedStuck = true;
          s.suspectedStuck = true;
          s.livenessNote = `${job.healthAssessment.reason}（${job.healthAssessment.suggestion}）`;
        } else {
          s.livenessNote =
            job.healthAssessment && job.healthAssessment.verdict === 'working'
              ? `观察正常：${job.healthAssessment.reason}`
              : (event.liveness.message ?? 'ACP agent active');
        }
      }
      break;
    case 'usage.updated': {
      const tot =
        event.usage.totalTokens ??
        ((event.usage.inputTokens ?? 0) + (event.usage.outputTokens ?? 0));
      if (tot > 0) s.tokens = tot;
      break;
    }
    case 'run.completed':
      s.livenessNote = undefined;
      s.suspectedStuck = false;
      job.suspectedStuck = false;
      break;
    case 'run.failed':
      s.livenessNote = undefined;
      s.suspectedStuck = false;
      job.suspectedStuck = false;
      s.status = 'error';
      s.errorMessage = event.error.message;
      break;
    default:
      break;
  }
}

/**
 * First-class non-blocking Background Task execution runtime for Orchestrator mode.
 *
 * Manages concurrent task executions on each Task's isolated `orchestratorSessionId`,
 * tracks live streaming progress for instant TUI inspection, supports per-task
 * follow-up queues and targeted cancellation, enforces ACP concurrency queueing,
 * and reconciles lifecycle state & checkpoints cleanly on completion.
 */
export class BackgroundTaskService {
  private readonly activeJobs = new Map<string, ActiveBackgroundTaskJob>();
  private readonly listeners = new Set<(event: BackgroundTaskEvent) => void>();
  private readonly acpSemaphores = new Map<string, { limit: number; sem: ConcurrencySemaphore }>();
  private readonly healthInspectCooldownMs: number;
  private readonly instanceToken: string;
  private readonly staleLeaseTtlMs: number;
  private readonly worktrees?: WorktreeService;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    private readonly chat: ChatService,
    private readonly planner: PlannerService,
    private readonly checkpoints: CheckpointService,
    private readonly orchestrator: Orchestrator,
    private readonly delegations?: DelegationService,
    private readonly handoffs?: TaskHandoffService,
    private readonly healthObserver?: TaskHealthObserver,
    options: BackgroundTaskServiceOptions = {},
  ) {
    this.healthInspectCooldownMs =
      options.healthInspectCooldownMs ?? DEFAULT_HEALTH_INSPECT_COOLDOWN_MS;
    this.instanceToken =
      options.instanceToken ?? `bginst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.staleLeaseTtlMs = options.staleLeaseTtlMs ?? LEASE_STALE_TTL_MS;
    if (options.worktrees) this.worktrees = options.worktrees;
  }

  getActiveTaskIds(): ReadonlySet<string> {
    return new Set(this.activeJobs.keys());
  }

  private acquireJobLease(task: Task): {
    readonly leaseToken: string;
    readonly heartbeatTimer: ReturnType<typeof setInterval>;
  } {
    const leaseToken = `${this.instanceToken}:bg:${crypto.randomUUID().slice(0, 8)}`;
    const res = this.store.acquireTaskLease(
      task.id,
      process.pid,
      leaseToken,
      this.staleLeaseTtlMs,
    );
    if (!res.acquired) {
      throw new TaskLeaseConflictError({
        taskId: task.id,
        taskCode: task.code,
        ...(res.holderPid !== undefined ? { holderPid: res.holderPid } : {}),
        ...(res.holderToken ? { holderToken: res.holderToken } : {}),
        ...(res.heartbeatAt ? { heartbeatAt: res.heartbeatAt } : {}),
      });
    }
    const heartbeatTimer = setInterval(() => {
      try {
        this.store.heartbeatTaskLease(task.id, leaseToken);
      } catch {
        // Ignore if store closed during shutdown
      }
    }, LEASE_HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();
    return { leaseToken, heartbeatTimer };
  }

  private releaseJobLease(job: ActiveBackgroundTaskJob): void {
    if (job.leaseHeartbeatTimer) {
      clearInterval(job.leaseHeartbeatTimer);
      job.leaseHeartbeatTimer = undefined;
    }
    try {
      this.store.releaseTaskLease(job.taskId, job.leaseToken);
    } catch {
      // Ignore if store closed during shutdown
    }
  }

  private maybeTriggerHealthInspection(
    job: ActiveBackgroundTaskJob,
    liveness: HarnessLivenessInfo,
  ): void {
    if (!this.healthObserver || job.deleted || job.paused || job.cancelled || job.controller.signal.aborted) {
      return;
    }

    const hasWaitingInputSignal = Boolean(
      liveness.waitingForInput || liveness.blockedChildren?.some((c) => c.waitingForInput),
    );
    const childIdle =
      liveness.childCpuActive !== undefined ? !liveness.childCpuActive : !liveness.cpuActive;

    const toToolSnap = (t: BackgroundTaskLiveTool): TaskHealthToolSnapshot => {
      let inputPreview: string | undefined;
      if (t.input !== undefined) {
        try {
          inputPreview =
            typeof t.input === 'string' ? t.input.slice(0, 180) : JSON.stringify(t.input).slice(0, 180);
        } catch {
          inputPreview = undefined;
        }
      }
      return {
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        ...(inputPreview ? { inputPreview } : {}),
        ...(t.output ? { outputTail: t.output.slice(-400) } : {}),
        status: t.status,
        ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
      };
    };

    const task = this.store.getTaskById(job.taskId);
    if (!task) return;
    const now = Date.now();
    const runningTool = [...job.stream.tools].reverse().find((t) => t.status === 'running');
    const snapshot: TaskHealthSnapshot = {
      taskId: task.id,
      taskCode: task.code,
      taskTitle: task.title,
      cwd: task.cwd,
      domainId: task.domainId,
      startedAt: job.startedAt,
      elapsedMs: Math.max(0, now - job.startedAt),
      liveness,
      ...(runningTool ? { activeTool: toToolSnap(runningTool) } : {}),
      recentTools: job.stream.tools.slice(-8).map(toToolSnap),
      ...(job.stream.text.trim() ? { partialTextTail: job.stream.text.slice(-500) } : {}),
      ...(job.stream.thinking.trim() ? { partialThinkingTail: job.stream.thinking.slice(-500) } : {}),
    };

    // Immediately surface high-confidence deterministic waiting_input diagnosis without waiting for LLM latency
    if (
      hasWaitingInputSignal &&
      childIdle &&
      !liveness.stderrActive &&
      job.healthAssessment?.verdict !== 'waiting_input'
    ) {
      const immediate = assessTaskHealthHeuristic(snapshot);
      if (immediate.verdict === 'waiting_input') {
        job.healthAssessment = immediate;
        job.suspectedStuck = true;
        job.stream.suspectedStuck = true;
        job.stream.livenessNote = `${immediate.reason}（${immediate.suggestion}）`;
      }
    }

    if (job.healthInspectInFlight) return;
    const withinCooldown =
      job.lastHealthInspectAt > 0 && now - job.lastHealthInspectAt < this.healthInspectCooldownMs;
    const bypassCooldownForNewWaitingInput =
      hasWaitingInputSignal &&
      childIdle &&
      !liveness.stderrActive &&
      job.healthAssessment?.source !== 'llm';
    if (withinCooldown && !bypassCooldownForNewWaitingInput) {
      return;
    }

    const shouldInspect =
      liveness.status === 'suspected_stuck' ||
      (hasWaitingInputSignal && childIdle && !liveness.stderrActive) ||
      (liveness.status === 'waiting_tool' &&
        childIdle &&
        !liveness.stderrActive &&
        liveness.silentMs >= Math.max(100, job.idleThresholdMs * 2)) ||
      (liveness.status === 'process_active' &&
        childIdle &&
        !liveness.cpuActive &&
        !liveness.stderrActive &&
        liveness.silentMs >= Math.max(100, job.idleThresholdMs * 2));
    if (!shouldInspect) return;

    const inspectActivityAnchor = job.lastActivityAt;
    job.healthInspectInFlight = true;
    job.lastHealthInspectAt = now;

    void this.healthObserver
      .inspect(snapshot, job.controller.signal)
      .then((assessment) => {
        if (
          job.deleted ||
          job.paused ||
          job.cancelled ||
          job.controller.signal.aborted ||
          this.activeJobs.get(job.taskId) !== job ||
          job.lastActivityAt !== inspectActivityAnchor
        ) {
          return;
        }
        job.healthAssessment = assessment;
        if (assessment.verdict === 'working') {
          job.suspectedStuck = false;
          job.stream.suspectedStuck = false;
          job.stream.livenessNote = `观察正常：${assessment.reason}`;
        } else {
          job.suspectedStuck = true;
          job.stream.suspectedStuck = true;
          job.stream.livenessNote = `${assessment.reason}（${assessment.suggestion}）`;
        }
        this.emit({
          kind: 'updated',
          taskId: job.taskId,
          taskCode: job.taskCode,
          view: this.buildLiveView(job),
        });
      })
      .catch(() => {
        // Observer failures are strictly non-fatal and must never disrupt execution
      })
      .finally(() => {
        job.healthInspectInFlight = false;
      });
  }

  subscribe(listener: (event: BackgroundTaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: BackgroundTaskEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener failures must never disrupt background task execution
      }
    }
  }

  private getAcpSemaphore(acpAgentId: string, maxConcurrentSessions: number): ConcurrencySemaphore {
    const limit = Math.max(1, maxConcurrentSessions);
    const existing = this.acpSemaphores.get(acpAgentId);
    if (existing && existing.limit === limit) {
      return existing.sem;
    }
    const sem = new ConcurrencySemaphore(limit);
    this.acpSemaphores.set(acpAgentId, { limit, sem });
    return sem;
  }

  private buildLiveView(job: ActiveBackgroundTaskJob): BackgroundTaskLiveView {
    const task = this.store.getTaskById(job.taskId);
    return {
      taskId: job.taskId,
      taskCode: job.taskCode,
      taskTitle: task?.title ?? job.taskCode,
      sessionId: job.sessionId,
      mode: job.mode,
      userInput: job.userInput,
      ...(job.activatedSkills ? { activatedSkills: job.activatedSkills } : {}),
      ...(job.attachedFiles ? { attachedFiles: job.attachedFiles } : {}),
      startedAt: job.startedAt,
      lastActivityAt: job.lastActivityAt,
      ...(job.activeToolName ? { activeToolName: job.activeToolName } : {}),
      waitingApproval: job.waitingApproval,
      waitingSlot: job.waitingSlot,
      suspectedStuck: job.suspectedStuck,
      ...(job.lastLiveness ? { lastLiveness: job.lastLiveness } : {}),
      ...(job.healthAssessment ? { healthAssessment: job.healthAssessment } : {}),
      queuedFollowUps: job.followUpQueue.map((q) => q.displayInput),
      stream: job.stream,
    };
  }

  getSuspectedStuckCount(): number {
    let count = 0;
    for (const job of this.activeJobs.values()) {
      if (job.suspectedStuck) count += 1;
    }
    return count;
  }

  isTaskRunning(taskId: string): boolean {
    return this.activeJobs.has(taskId);
  }

  getRunningCount(): number {
    return this.activeJobs.size;
  }

  getLiveView(taskId: string): BackgroundTaskLiveView | undefined {
    const job = this.activeJobs.get(taskId);
    return job ? this.buildLiveView(job) : undefined;
  }

  listRunningViews(): BackgroundTaskLiveView[] {
    return [...this.activeJobs.values()].map((job) => this.buildLiveView(job));
  }

  setWaitingApproval(taskId: string, waiting: boolean): void {
    const job = this.activeJobs.get(taskId);
    if (!job || job.waitingApproval === waiting) return;
    job.waitingApproval = waiting;
    this.emit({
      kind: 'updated',
      taskId: job.taskId,
      taskCode: job.taskCode,
      view: this.buildLiveView(job),
    });
  }

  private enterInitialRunningState(task: Task): Task {
    const fresh = this.store.getTaskById(task.id) ?? task;
    if (fresh.status === 'running' || fresh.status === 'exploring') return fresh;

    const transitionCtx = this.planner.buildTransitionContext(fresh.id);
    if (fresh.status === 'draft' && fresh.policy.requireExplore) {
      const exploreEval = evaluateTaskTransition(fresh, 'exploring', transitionCtx);
      if (exploreEval.allowed) {
        return this.planner.transitionTask(fresh.id, 'exploring', {
          reason: 'Background task exploration started',
          actor: 'orchestrator',
        }).task;
      }
    }

    const runEval = evaluateTaskTransition(fresh, 'running', transitionCtx);
    if (runEval.allowed) {
      return this.planner.transitionTask(fresh.id, 'running', {
        reason: 'Background task started',
        actor: 'orchestrator',
      }).task;
    }

    const exploreEval = evaluateTaskTransition(fresh, 'exploring', transitionCtx);
    if (exploreEval.allowed) {
      return this.planner.transitionTask(fresh.id, 'exploring', {
        reason: 'Background task exploration/planning started',
        actor: 'orchestrator',
      }).task;
    }

    return fresh;
  }

  private reconcileTurnCompletion(
    taskId: string,
    outcome: 'completed' | 'cancelled' | 'failed',
    replyText?: string,
    errorMessage?: string,
  ): Task {
    let current = this.store.getTaskById(taskId);
    if (!current) {
      throw new Error(`Task '${taskId}' not found`);
    }

    if (outcome === 'cancelled') {
      if (
        current.status === 'running' ||
        current.status === 'exploring' ||
        current.status === 'planning'
      ) {
        current = this.planner.transitionTask(current.id, 'paused', {
          reason: 'Background task paused/cancelled by user',
          actor: 'user',
        }).task;
      }
      const latest = this.store.getLatestTaskCheckpoint(current.id);
      const targetStage = taskStatusToCheckpointStage(current.status);
      if (!latest || latest.stage !== targetStage) {
        this.checkpoints.saveCheckpoint(current.id, {
          stage: targetStage,
          ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
          ...(latest?.criterion ? { criterion: latest.criterion } : {}),
          decisions: latest?.decisions ?? [],
          blockers: ['Background task cancelled by user'],
          nextAction: 'Resume task from interrupted breakpoint.',
          contextSummary: `Paused at status '${current.status}' after cancellation.`,
        });
      }
      return this.store.getTaskById(current.id) ?? current;
    }

    if (outcome === 'failed') {
      if (
        current.status === 'running' ||
        current.status === 'exploring' ||
        current.status === 'planning'
      ) {
        current = this.planner.transitionTask(current.id, 'failed', {
          reason: errorMessage ? `Background task failed: ${compactSummary(errorMessage, 160)}` : 'Background task failed',
          actor: 'system',
        }).task;
      }
      return this.store.getTaskById(current.id) ?? current;
    }

    // Completed turn cleanly: never leave a finished worker dangling in 'running',
    // AND never auto-complete a task solely because a single conversational turn finished
    // (explicit `orch_complete_task` inside the turn already moves status to 'completed').
    if (current.status === 'running') {
      const subtasks = this.store.listSubtasks(current.id);
      const hasOpenSubtasks = subtasks.some(
        (s) => s.status !== 'completed' && s.status !== 'skipped',
      );
      const summary = compactSummary(replyText, 240);

      if (!hasOpenSubtasks) {
        current = this.planner.transitionTask(current.id, 'verifying', {
          reason: 'Background turn finished; awaiting user review, follow-up, or completion',
          actor: 'auto_tracker',
        }).task;
        const latest = this.store.getLatestTaskCheckpoint(current.id);
        this.checkpoints.saveCheckpoint(current.id, {
          stage: 'verifying',
          ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
          ...(latest?.criterion ? { criterion: latest.criterion } : {}),
          decisions: latest?.decisions ?? [],
          blockers: [],
          nextAction: 'Review turn result: complete task, send follow-up, or digest in main session.',
          contextSummary: summary || `Background turn finished for ${current.code}; awaiting disposition.`,
        });
      } else {
        current = this.planner.transitionTask(current.id, 'paused', {
          reason: 'Background turn paused with remaining subtasks',
          actor: 'auto_tracker',
        }).task;
      }
    } else if (current.status === 'exploring' && current.policy.phaseGate === 'readonly_only') {
      const summary = compactSummary(replyText, 240);
      current = this.planner.transitionTask(current.id, 'verifying', {
        reason: 'Read-only research turn finished; awaiting user review or completion',
        actor: 'auto_tracker',
      }).task;
      const latest = this.store.getLatestTaskCheckpoint(current.id);
      this.checkpoints.saveCheckpoint(current.id, {
        stage: 'verifying',
        ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
        ...(latest?.criterion ? { criterion: latest.criterion } : {}),
        decisions: latest?.decisions ?? [],
        blockers: [],
        nextAction: 'Review research findings: complete task, follow up, or unlock execution.',
        contextSummary: summary || `Research turn finished for ${current.code}; awaiting review.`,
      });
    }

    return this.store.getTaskById(current.id) ?? current;
  }

  /**
   * Synchronously creates (or resolves) a Task and starts executing the prompt on its
   * isolated `task.orchestratorSessionId` asynchronously in the background.
   * If that specific task is already running, enqueues the prompt on its per-task follow-up queue.
   */
  dispatchTaskTurn(options: DispatchBackgroundTaskTurnOptions): BackgroundTaskHandle {
    const cleanInput = options.input.trim();
    if (!cleanInput) {
      throw new Error('Background task input cannot be empty.');
    }
    const displayInput = options.displayInput?.trim() || cleanInput;

    let task: Task;
    if (options.taskRef) {
      task = this.planner.getTask(options.taskRef);
      // Acting on an existing task (sending a follow-up / reply) resolves its prior pending handoff
      this.handoffs?.dismissForTask(task.id);
    } else {
      const assessed = assessOrchestratorInput(displayInput);
      const presetConfig = options.preset
        ? resolvePresetLaunchConfig(options.preset, {
            ...(options.tier ? { tier: options.tier } : {}),
            ...(options.policy ? { policy: options.policy } : {}),
            ...(options.routeReason ? { routeReason: options.routeReason } : {}),
          })
        : undefined;
      const title = options.title?.trim() || assessed.suggestedTitle || extractSuggestedTaskTitle(displayInput);
      const problem = options.problem?.trim() || displayInput;
      const explicitTier = presetConfig?.tier ?? options.tier;
      const basePolicy =
        presetConfig?.policy ??
        options.policy ??
        (explicitTier ? undefined : assessed.recommendedPolicy);
      const effectivePolicy: Partial<TaskExecutionPolicy> | undefined =
        options.workflow === 'sage'
          ? {
              ...(basePolicy ?? {}),
              workflow: 'sage',
              requireExplore: true,
            }
          : basePolicy;
      const effectiveRouteReason =
        presetConfig?.routeReason ??
        (options.workflow === 'sage'
          ? options.routeReason ??
            '智者模式（Sage）：先只读详尽搜索与知识探索并确认意图，再自适应选路完成方案、实施、验证与完整收尾。'
          : options.routeReason ?? assessed.routeReason);
      task = this.planner.createTask({
        ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
        title,
        problem,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.useWorktree !== undefined ? { useWorktree: options.useWorktree } : {}),
        ...(options.preset ? { preset: options.preset } : {}),
        tier: explicitTier ?? assessed.recommendedTier,
        ...(effectivePolicy ? { policy: effectivePolicy } : {}),
        ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
        autoCreated: options.autoCreated ?? false,
        routeReason: effectiveRouteReason,
        ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
        ...(options.overrideBinding ? { binding: options.overrideBinding } : {}),
      });
      this.checkpoints.saveCheckpoint(task.id, {
        stage: 'intent',
        nextAction:
          presetConfig?.spec.initialNextAction ??
          (task.policy.workflow === 'sage'
            ? 'Thorough read-only search & knowledge exploration: confirm real intent, boundaries, and best execution path before editing.'
            : task.policy.planMode === 'formal'
              ? 'Explore context, draft 4-section plan, align tradeoffs, and approve before executing.'
              : task.policy.planMode === 'light'
                ? 'Outline steps, execute cleanly, and verify before completing.'
                : 'Execute directly in background and summarize result.'),
        contextSummary: task.routeReason ?? problem,
      });
    }

    // If this specific task already has an active (non-stopping) background job, append to its dedicated follow-up queue
    const existingJob = this.activeJobs.get(task.id);
    if (
      existingJob &&
      !existingJob.paused &&
      !existingJob.cancelled &&
      !existingJob.deleted &&
      !existingJob.archived
    ) {
      existingJob.followUpQueue.push({
        input: cleanInput,
        displayInput,
        ...(options.attachedFiles ? { attachedFiles: options.attachedFiles } : {}),
        ...(options.activatedSkills ? { activatedSkills: options.activatedSkills } : {}),
        ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
        ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
        ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.outputMode ? { outputMode: options.outputMode } : {}),
        ...(options.injectWorkspaceContext !== undefined
          ? { injectWorkspaceContext: options.injectWorkspaceContext }
          : {}),
        ...(options.processControl ? { processControl: options.processControl } : {}),
        ...(options.mcpProvider ? { mcpProvider: options.mcpProvider } : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      });
      this.emit({
        kind: 'updated',
        taskId: existingJob.taskId,
        taskCode: existingJob.taskCode,
        view: this.buildLiveView(existingJob),
      });
      return {
        task: this.store.getTaskById(task.id) ?? task,
        queuedFollowUp: true,
        queuePosition: existingJob.followUpQueue.length,
        promise: existingJob.promise,
      };
    }

    const acquiredLease = this.acquireJobLease(task);
    try {
      task = this.enterInitialRunningState(task);
    } catch (err) {
      clearInterval(acquiredLease.heartbeatTimer);
      this.store.releaseTaskLease(task.id, acquiredLease.leaseToken);
      throw err;
    }
    const controller = new AbortController();
    const initialTurn: QueuedFollowUpTurn = {
      input: cleanInput,
      displayInput,
      ...(options.attachedFiles ? { attachedFiles: options.attachedFiles } : {}),
      ...(options.activatedSkills ? { activatedSkills: options.activatedSkills } : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.outputMode ? { outputMode: options.outputMode } : {}),
      ...(options.injectWorkspaceContext !== undefined
        ? { injectWorkspaceContext: options.injectWorkspaceContext }
        : {}),
      ...(options.processControl ? { processControl: options.processControl } : {}),
      ...(options.mcpProvider ? { mcpProvider: options.mcpProvider } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
    };

    const now = Date.now();
    const job: ActiveBackgroundTaskJob = {
      taskId: task.id,
      taskCode: task.code,
      sessionId: task.orchestratorSessionId,
      mode: 'turn',
      controller,
      leaseToken: acquiredLease.leaseToken,
      leaseHeartbeatTimer: acquiredLease.heartbeatTimer,
      startedAt: now,
      lastActivityAt: now,
      userInput: displayInput,
      ...(options.activatedSkills ? { activatedSkills: options.activatedSkills } : {}),
      ...(options.attachedFiles ? { attachedFiles: options.attachedFiles } : {}),
      waitingApproval: false,
      waitingSlot: false,
      suspectedStuck: false,
      lastHealthInspectAt: 0,
      healthInspectInFlight: false,
      idleThresholdMs: 120_000,
      followUpQueue: [],
      stream: makeFreshStream(options.agentLabel ?? 'orchestrator'),
      promise: Promise.resolve(task),
    };

    const executeLoop = async (): Promise<Task> => {
      let currentTurn: QueuedFollowUpTurn | undefined = initialTurn;
      let finalTask = task;
      let finalOutcome: 'completed' | 'cancelled' | 'failed' = 'completed';
      let finalSummary: string | undefined;
      let finalReplyText: string | undefined;
      let finalError: string | undefined;
      let finalInterruptedReason: string | undefined;
      let finalDeniedPermissions: readonly DeniedPermissionRecord[] | undefined;
      let finalHandoff: TaskHandoffView | undefined;
      let usedAcp = false;

      try {
        // Provision isolated Git worktree BEFORE the very first turn so task.cwd,
        // task.orchestratorSessionId, ACP session cwd, and IPC scope are bound cleanly.
        if (this.worktrees && (!options.taskRef || options.useWorktree === true)) {
          const wtRes = await this.worktrees
            .ensureTaskWorktree(finalTask.id, {
              ...(options.useWorktree !== undefined ? { useWorktree: options.useWorktree } : {}),
              ...(options.baseRef ? { baseRef: options.baseRef } : {}),
            })
            .catch(() => undefined);
          if (wtRes?.task) {
            finalTask = wtRes.task;
            if (wtRes.status === 'created') {
              this.emit({
                kind: 'updated',
                taskId: job.taskId,
                taskCode: job.taskCode,
                view: this.buildLiveView(job),
              });
            }
          }
        }

        while (currentTurn) {
          if (controller.signal.aborted) {
            finalOutcome = 'cancelled';
            break;
          }

          const latestTask = this.store.getTaskById(task.id) ?? finalTask;
          finalTask = this.enterInitialRunningState(latestTask);
          const planBeforeTurn = this.store.getTaskPlan(
            finalTask.id,
            finalTask.activePlanVersion ?? undefined,
          );
          finalInterruptedReason = undefined;
          finalDeniedPermissions = undefined;
          job.userInput = currentTurn.displayInput;
          job.activatedSkills = currentTurn.activatedSkills;
          job.attachedFiles = currentTurn.attachedFiles;
          job.activeToolName = undefined;
          job.stream = makeFreshStream(currentTurn.agentLabel ?? job.stream.agentLabel);
          this.emit({
            kind: 'updated',
            taskId: job.taskId,
            taskCode: job.taskCode,
            view: this.buildLiveView(job),
          });

          const effectivePermissionMode = this.planner.resolveTaskPermissionMode(
            finalTask.id,
            currentTurn.permissionMode,
          );
          const domain = this.store.getDomainById(finalTask.domainId) ?? this.domains.resolve();
          const session = this.store.getSession(finalTask.orchestratorSessionId);
          const resolvedBinding = this.agents.resolveBinding({
            domain,
            ...(session?.binding ? { sessionBinding: session.binding } : {}),
            ...(currentTurn.overrideBinding ? { overrideBinding: currentTurn.overrideBinding } : {}),
            permissionModeOverride: effectivePermissionMode,
          });
          job.stream.agentLabel = `${resolvedBinding.agentRef}${resolvedBinding.binding.model ? `@${resolvedBinding.binding.model}` : ''}`;
          const configuredAcpIdleMs =
            resolvedBinding.binding.harnessKind === 'acp' && resolvedBinding.binding.acpAgentId
              ? resolvedBinding.settings.acp.agents[resolvedBinding.binding.acpAgentId]?.idleTimeoutMs
              : undefined;
          if (configuredAcpIdleMs && configuredAcpIdleMs > 0) {
            job.idleThresholdMs = configuredAcpIdleMs;
          }

          const mcpPayload =
            resolvedBinding.binding.harnessKind === 'acp' && currentTurn.mcpProvider
              ? await currentTurn.mcpProvider(finalTask).catch(() => undefined)
              : undefined;

          const wrappedAsk: InteractivePermissionPrompt | undefined = currentTurn.onAskPermission
            ? async (req, kind) => {
                if (controller.signal.aborted) return 'deny';
                this.setWaitingApproval(job.taskId, true);
                try {
                  return await new Promise<'allow_once' | 'allow_kind' | 'deny'>((resolve) => {
                    const onAbort = () => resolve('deny');
                    controller.signal.addEventListener('abort', onAbort, { once: true });
                    void currentTurn!.onAskPermission!(req, kind).then(
                      (outcome) => {
                        controller.signal.removeEventListener('abort', onAbort);
                        resolve(outcome);
                      },
                      () => {
                        controller.signal.removeEventListener('abort', onAbort);
                        resolve('deny');
                      },
                    );
                  });
                } finally {
                  this.setWaitingApproval(job.taskId, false);
                }
              }
            : undefined;

          const bgProcessControl = wrapBackgroundProcessControl(currentTurn.processControl, () => {
            this.emit({
              kind: 'updated',
              taskId: job.taskId,
              taskCode: job.taskCode,
              view: this.buildLiveView(job),
            });
          });

          const turnStartedAt = Date.now();
          const runTurnWith = async (opts: {
            readonly input: string;
            readonly displayInput: string;
            readonly skipUserMessagePersist?: boolean;
            readonly skipEmptyAssistantMessagePersist?: boolean;
          }) =>
            this.chat.sendMessage({
              sessionId: finalTask.orchestratorSessionId,
              input: opts.input,
              displayInput: opts.displayInput,
              agentMode: finalTask.policy.workflow === 'sage' ? 'sage' : 'orchestrator',
              activeTaskId: finalTask.id,
              activeTaskCode: finalTask.code,
              ...(bgProcessControl ? { processControl: bgProcessControl } : {}),
              ...(mcpPayload?.mcpServers ? { mcpServers: mcpPayload.mcpServers } : {}),
              ...(mcpPayload?.extraEnvOverrides
                ? { extraEnvOverrides: mcpPayload.extraEnvOverrides }
                : {}),
              ...(currentTurn!.overrideBinding
                ? { overrideBinding: currentTurn!.overrideBinding }
                : {}),
              permissionMode: effectivePermissionMode,
              ...(currentTurn!.reasoningEffort
                ? { reasoningEffort: currentTurn!.reasoningEffort }
                : {}),
              ...(currentTurn!.outputMode ? { outputMode: currentTurn!.outputMode } : {}),
              ...(currentTurn!.injectWorkspaceContext !== undefined
                ? { injectWorkspaceContext: currentTurn!.injectWorkspaceContext }
                : {}),
              ...(opts.skipUserMessagePersist ? { skipUserMessagePersist: true } : {}),
              ...(opts.skipEmptyAssistantMessagePersist
                ? { skipEmptyAssistantMessagePersist: true }
                : {}),
              signal: controller.signal,
              onEvent: (ev) => {
                if (job.deleted) return;
                applyHarnessEventToStream(job, ev);
                if (ev.type === 'agent.liveness') {
                  this.maybeTriggerHealthInspection(job, ev.liveness);
                }
                currentTurn?.onEvent?.(ev);
                this.emit({
                  kind: 'updated',
                  taskId: job.taskId,
                  taskCode: job.taskCode,
                  view: this.buildLiveView(job),
                });
              },
              ...(wrappedAsk ? { onAskPermission: wrappedAsk } : {}),
            });

          const isAcp =
            resolvedBinding.binding.harnessKind === 'acp' &&
            Boolean(resolvedBinding.binding.acpAgentId);
          if (isAcp) usedAcp = true;

          const executeAttempt = async (opts: {
            readonly input: string;
            readonly displayInput: string;
            readonly skipUserMessagePersist?: boolean;
            readonly skipEmptyAssistantMessagePersist?: boolean;
          }) => {
            if (!isAcp) {
              return runTurnWith(opts);
            }
            const maxConcurrent = Math.max(1, resolvedBinding.settings.acp.maxConcurrentSessions);
            const sem = this.getAcpSemaphore(resolvedBinding.binding.acpAgentId!, maxConcurrent);
            if (sem.activeCount >= maxConcurrent) {
              job.waitingSlot = true;
              this.emit({
                kind: 'updated',
                taskId: job.taskId,
                taskCode: job.taskCode,
                view: this.buildLiveView(job),
              });
            }
            try {
              return await sem.run(async () => {
                if (job.waitingSlot) {
                  job.waitingSlot = false;
                  this.emit({
                    kind: 'updated',
                    taskId: job.taskId,
                    taskCode: job.taskCode,
                    view: this.buildLiveView(job),
                  });
                }
                return runTurnWith(opts);
              }, controller.signal);
            } finally {
              job.waitingSlot = false;
            }
          };

          let res = await executeAttempt({
            input: currentTurn.input,
            displayInput: currentTurn.displayInput,
            skipEmptyAssistantMessagePersist: true,
          });

          const allDeniedPermissions: DeniedPermissionRecord[] = [
            ...(res.deniedPermissions ?? []),
          ];
          let accumulatedToolCalls = res.toolCallCount ?? 0;
          let accumulatedTokens =
            res.usage.totalTokens ??
            ((res.usage.inputTokens ?? 0) + (res.usage.outputTokens ?? 0));
          let recoveryCount = 0;
          const suppressedEmptyDenialWarnings: string[] = [];

          const didAdvanceTaskWithoutReply = (candidateTask: Task): boolean => {
            const planAfter = this.store.getTaskPlan(
              candidateTask.id,
              candidateTask.activePlanVersion ?? undefined,
            );
            return (
              candidateTask.status === 'plan_ready' ||
              candidateTask.status === 'verifying' ||
              candidateTask.status === 'completed' ||
              Boolean(planAfter && planAfter.version !== planBeforeTurn?.version)
            );
          };

          // Bounded same-session auto-recovery when a permission denial (e.g. workspace phaseGate
          // on ACP agents like Antigravity) causes an immediate empty end_turn.
          while (
            recoveryCount < MAX_PERMISSION_DENIAL_AUTO_RECOVERIES &&
            !res.reply.content.trim() &&
            (res.deniedPermissions?.length ?? 0) > 0 &&
            !controller.signal.aborted &&
            !job.deleted &&
            !job.archived
          ) {
            const liveTaskNow = this.store.getTaskById(finalTask.id);
            if (!liveTaskNow || didAdvanceTaskWithoutReply(liveTaskNow)) {
              break;
            }
            recoveryCount += 1;
            const nonEmptyDenialWarnings: string[] = [];
            for (const warning of res.warnings) {
              if (isEmptyReplyAfterDenialWarning(warning)) {
                if (!suppressedEmptyDenialWarnings.includes(warning)) {
                  suppressedEmptyDenialWarnings.push(warning);
                }
              } else {
                nonEmptyDenialWarnings.push(warning);
              }
            }
            appendUniqueWarnings(job.stream.warnings, nonEmptyDenialWarnings);

            const deniedTools = [
              ...new Set(res.deniedPermissions!.map((d) => d.toolName?.trim() || 'tool')),
            ]
              .slice(0, 3)
              .join(', ');
            if (!job.stream.transitionNotes) {
              job.stream.transitionNotes = [];
            }
            job.stream.transitionNotes.push({
              afterToolCount: job.stream.tools.length,
              message: `工具被门禁拦截（${deniedTools}），已自动只读续跑`,
            });
            if (job.stream.thinking.trim().length > 0 && !job.stream.thinking.endsWith('\n')) {
              job.stream.thinking += '\n\n';
            }
            job.stream.livenessNote = '工具被门禁拦截，自动只读续跑中…';
            this.emit({
              kind: 'updated',
              taskId: job.taskId,
              taskCode: job.taskCode,
              view: this.buildLiveView(job),
            });

            const recoveryPrompt = buildPermissionDenialRecoveryPrompt(
              liveTaskNow,
              res.deniedPermissions!,
            );
            res = await executeAttempt({
              input: recoveryPrompt,
              displayInput: `[自动只读续跑] ${liveTaskNow.code}`,
              skipUserMessagePersist: true,
              skipEmptyAssistantMessagePersist: false,
            });
            if (res.deniedPermissions?.length) {
              allDeniedPermissions.push(...res.deniedPermissions);
            }
            accumulatedToolCalls += res.toolCallCount ?? 0;
            accumulatedTokens +=
              res.usage.totalTokens ??
              ((res.usage.inputTokens ?? 0) + (res.usage.outputTokens ?? 0));
            job.stream.livenessNote = undefined;
          }

          const postTurnTaskAfterAttempts = this.store.getTaskById(finalTask.id) ?? finalTask;
          const stillEmptyAfterRecovery =
            recoveryCount > 0 &&
            !controller.signal.aborted &&
            !job.deleted &&
            !job.archived &&
            !res.reply.content.trim() &&
            !didAdvanceTaskWithoutReply(postTurnTaskAfterAttempts);

          job.stream.agentLabel = `${res.agentRef}${res.model ? `@${res.model}` : ''}`;
          if (!job.stream.text && res.reply.content) job.stream.text = res.reply.content;
          if (!job.stream.thinking && res.reply.thinking) job.stream.thinking = res.reply.thinking;
          if (accumulatedTokens > 0) job.stream.tokens = accumulatedTokens;
          job.stream.durationMs = Date.now() - turnStartedAt;
          appendUniqueWarnings(job.stream.warnings, res.warnings);
          if (
            stillEmptyAfterRecovery &&
            !job.stream.warnings.some(isEmptyReplyAfterDenialWarning)
          ) {
            appendUniqueWarnings(job.stream.warnings, suppressedEmptyDenialWarnings);
          }
          job.stream.status = controller.signal.aborted ? 'cancelled' : 'done';
          job.activeToolName = undefined;

          finalReplyText = res.reply.content;
          finalSummary = compactSummary(res.reply.content, 200);

          if (
            job.deleted ||
            job.archived ||
            job.paused ||
            job.cancelled ||
            !this.store.getTaskById(finalTask.id)
          ) {
            finalOutcome = 'cancelled';
            finalTask = this.store.getTaskById(finalTask.id) ?? finalTask;
            break;
          }

          if (controller.signal.aborted) {
            finalOutcome = 'cancelled';
            finalTask = this.reconcileTurnCompletion(finalTask.id, 'cancelled');
            break;
          }

          const latestStatusCheck = this.store.getTaskById(finalTask.id);
          if (
            latestStatusCheck &&
            (latestStatusCheck.status === 'paused' || latestStatusCheck.status === 'cancelled')
          ) {
            finalOutcome = 'cancelled';
            finalTask = latestStatusCheck;
            break;
          }

          // If another follow-up turn is already queued for this task, run it before finalizing
          const nextQueued = job.followUpQueue.shift();
          if (nextQueued) {
            currentTurn = nextQueued;
            continue;
          }

          const postTurnTask = latestStatusCheck ?? finalTask;
          const emptyWithoutProgress =
            !res.reply.content.trim() && !didAdvanceTaskWithoutReply(postTurnTask);

          if (emptyWithoutProgress) {
            const interruptedReason =
              allDeniedPermissions.length > 0
                ? `后台回合因阶段权限门禁拦截提前空回复中断（被拒：${formatDeniedPermissionsSummary(allDeniedPermissions)}）${recoveryCount > 0 ? '，自动只读续跑 1 次后仍未产生回复' : ''}。`
                : `后台回合提前结束且未产生正文输出（当前停留在 ${postTurnTask.status}${accumulatedToolCalls > 0 ? `，已调用 ${accumulatedToolCalls} 次工具` : ''}）。`;
            finalInterruptedReason = interruptedReason;
            finalDeniedPermissions =
              allDeniedPermissions.length > 0 ? allDeniedPermissions : undefined;
            finalSummary = interruptedReason;

            if (canTransitionTask(postTurnTask.status, 'blocked') && postTurnTask.status !== 'blocked') {
              finalTask = this.planner.transitionTask(postTurnTask.id, 'blocked', {
                reason: compactSummary(interruptedReason, 180),
                actor: 'auto_tracker',
              }).task;
            } else {
              finalTask = postTurnTask;
            }
            const latestCp = this.store.getLatestTaskCheckpoint(finalTask.id);
            const nextHint =
              allDeniedPermissions.length > 0
                ? finalTask.policy.phaseGate === 'plan_approval'
                  ? '可按 r 重试续跑，或在 Ctrl+N 指示避开被拒命令；方案就绪后请 Ctrl+P / $approve 审批，或执行 $policy plan=light 降级直接实施。'
                  : finalTask.policy.phaseGate === 'readonly_only'
                    ? '可按 r 重试续跑，或在 Ctrl+N 指示避开被拒命令；若确需从只读调研转为实施，可进任务执行 $policy gate=none。'
                    : '可按 r 重试续跑，或在 Ctrl+N 指示避开被拒命令。'
                : '可按 r 重试续跑，或按 v 进任务查看运行记录后继续。';
            this.checkpoints.saveCheckpoint(finalTask.id, {
              stage: taskStatusToCheckpointStage(finalTask.status),
              ...(latestCp?.confirmedIntent ? { confirmedIntent: latestCp.confirmedIntent } : {}),
              ...(latestCp?.criterion ? { criterion: latestCp.criterion } : {}),
              decisions: latestCp?.decisions ?? [],
              blockers: [interruptedReason],
              nextAction: nextHint,
              contextSummary: interruptedReason,
            });
            finalOutcome = 'completed';
            currentTurn = undefined;
            continue;
          }

          finalOutcome = 'completed';
          finalTask = this.reconcileTurnCompletion(finalTask.id, 'completed', res.reply.content);
          currentTurn = undefined;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const aborted =
          controller.signal.aborted ||
          Boolean(job.deleted) ||
          Boolean(job.archived) ||
          Boolean(job.paused) ||
          Boolean(job.cancelled);
        finalOutcome = aborted ? 'cancelled' : 'failed';
        finalError = aborted ? undefined : message;
        job.stream.status = aborted ? 'cancelled' : 'error';
        if (!aborted) job.stream.errorMessage = message;
        job.stream.durationMs = Date.now() - job.startedAt;
        job.activeToolName = undefined;
        if (
          !job.deleted &&
          !job.archived &&
          !job.paused &&
          !job.cancelled &&
          this.store.getTaskById(task.id)
        ) {
          finalTask = this.reconcileTurnCompletion(
            task.id,
            finalOutcome,
            undefined,
            finalError,
          );
        } else {
          finalTask = this.store.getTaskById(task.id) ?? finalTask;
        }
      } finally {
        const replacedByNewerJob =
          this.activeJobs.has(task.id) && this.activeJobs.get(task.id) !== job;
        if (usedAcp && !replacedByNewerJob) {
          await this.bridge.closeSession(task.orchestratorSessionId).catch(() => {});
        }
        const latestForHandoff = this.store.getTaskById(finalTask.id);
        const externallyStopped =
          Boolean(job.paused) ||
          Boolean(job.cancelled) ||
          latestForHandoff?.status === 'paused' ||
          latestForHandoff?.status === 'cancelled';
        if (
          !job.deleted &&
          !job.archived &&
          !externallyStopped &&
          finalOutcome !== 'cancelled' &&
          this.handoffs &&
          latestForHandoff &&
          !latestForHandoff.archivedAt
        ) {
          const failureProgress =
            finalOutcome === 'failed' ? summarizeLiveToolsProgress(job.stream.tools) : undefined;
          const failurePartialText =
            finalOutcome === 'failed' && job.stream.text.trim() ? job.stream.text : undefined;
          const gitDelivery = await this.collectTaskGitDelivery(
            latestForHandoff,
            job.stream.tools,
          ).catch(() => undefined);
          const mergedArtifacts =
            gitDelivery && gitDelivery.touchedDisplayPaths.length > 0
              ? gitDelivery.touchedDisplayPaths
              : undefined;
          finalHandoff = await this.handoffs
            .recordFromBackgroundFinish({
              taskId: finalTask.id,
              turnOutcome: finalOutcome,
              ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
              ...(finalReplyText ? { replyText: finalReplyText } : {}),
              ...(mergedArtifacts ? { directArtifacts: mergedArtifacts } : {}),
              ...(gitDelivery ? { gitDelivery } : {}),
              ...(failurePartialText ? { partialReplyText: failurePartialText } : {}),
              ...(failureProgress ? { progressSummary: failureProgress } : {}),
              ...(finalError ? { error: finalError } : {}),
              ...(finalInterruptedReason ? { interruptedReason: finalInterruptedReason } : {}),
              ...(finalDeniedPermissions && finalDeniedPermissions.length > 0
                ? { deniedPermissions: finalDeniedPermissions }
                : {}),
              durationMs: Date.now() - job.startedAt,
              onDistillingStart: () => {
                job.stream.livenessNote = '整理人话汇报中…';
                this.emit({
                  kind: 'updated',
                  taskId: job.taskId,
                  taskCode: job.taskCode,
                  view: this.buildLiveView(job),
                });
              },
            })
            .catch(() => undefined);
          if (finalHandoff) {
            finalSummary = finalHandoff.headline;
          }
          job.stream.livenessNote = undefined;
        }
        if (this.activeJobs.get(task.id) === job) {
          this.activeJobs.delete(task.id);
        }
        this.releaseJobLease(job);
        const pendingFollowUps = job.followUpQueue.splice(0);
        let droppedFollowUps: readonly string[] | undefined;
        if (
          pendingFollowUps.length > 0 &&
          finalOutcome === 'completed' &&
          !job.deleted &&
          !job.archived &&
          !externallyStopped &&
          !replacedByNewerJob &&
          this.store.getTaskById(task.id)
        ) {
          this.launchQueuedFollowUps(task.id, pendingFollowUps, options.originSessionId);
        } else if (pendingFollowUps.length > 0) {
          droppedFollowUps = pendingFollowUps.map((q) => q.displayInput);
        }
        if (!job.deleted && !job.archived) {
          this.emit({
            kind: 'finished',
            event: {
              task: finalTask,
              outcome: finalOutcome,
              ...(finalSummary ? { summary: finalSummary } : {}),
              ...(finalHandoff ? { handoff: finalHandoff } : {}),
              ...(finalError ? { error: finalError } : {}),
              ...(droppedFollowUps && droppedFollowUps.length > 0 ? { droppedFollowUps } : {}),
              durationMs: Date.now() - job.startedAt,
            },
          });
        }
      }

      return finalTask;
    };

    this.activeJobs.set(task.id, job);
    this.emit({
      kind: 'started',
      task,
      view: this.buildLiveView(job),
    });

    job.promise = executeLoop();
    return {
      task,
      queuedFollowUp: false,
      queuePosition: 0,
      promise: job.promise,
    };
  }

  private launchQueuedFollowUps(
    taskId: string,
    pendingFollowUps: readonly QueuedFollowUpTurn[],
    originSessionId?: string,
  ): void {
    const [first, ...rest] = pendingFollowUps;
    if (!first) return;
    try {
      this.dispatchTaskTurn({
        taskRef: taskId,
        ...(originSessionId ? { originSessionId } : {}),
        input: first.input,
        displayInput: first.displayInput,
        ...(first.attachedFiles ? { attachedFiles: first.attachedFiles } : {}),
        ...(first.activatedSkills ? { activatedSkills: first.activatedSkills } : {}),
        ...(first.overrideBinding ? { overrideBinding: first.overrideBinding } : {}),
        ...(first.agentLabel ? { agentLabel: first.agentLabel } : {}),
        ...(first.permissionMode ? { permissionMode: first.permissionMode } : {}),
        ...(first.reasoningEffort ? { reasoningEffort: first.reasoningEffort } : {}),
        ...(first.outputMode ? { outputMode: first.outputMode } : {}),
        ...(first.injectWorkspaceContext !== undefined
          ? { injectWorkspaceContext: first.injectWorkspaceContext }
          : {}),
        ...(first.processControl ? { processControl: first.processControl } : {}),
        ...(first.mcpProvider ? { mcpProvider: first.mcpProvider } : {}),
        ...(first.onEvent ? { onEvent: first.onEvent } : {}),
        ...(first.onAskPermission ? { onAskPermission: first.onAskPermission } : {}),
      });
      const nextJob = this.activeJobs.get(taskId);
      if (nextJob && rest.length > 0) {
        nextJob.followUpQueue.push(...rest);
        this.emit({
          kind: 'updated',
          taskId: nextJob.taskId,
          taskCode: nextJob.taskCode,
          view: this.buildLiveView(nextJob),
        });
      }
    } catch {
      // If task became unavailable before continuation could start, skip silently.
    }
  }

  /**
   * Runs an existing task via `Orchestrator.runTask()` (direct or DAG) asynchronously
   * in the background without blocking the foreground TUI/Orchestrator loop.
   */
  dispatchRunTask(options: DispatchBackgroundRunTaskOptions): BackgroundTaskHandle {
    const task = this.planner.getTask(options.taskRef);
    const existing = this.activeJobs.get(task.id);
    if (
      existing &&
      !existing.paused &&
      !existing.cancelled &&
      !existing.deleted &&
      !existing.archived
    ) {
      return {
        task: this.store.getTaskById(task.id) ?? task,
        queuedFollowUp: false,
        queuePosition: 0,
        promise: existing.promise,
      };
    }

    // Validate transition gate synchronously so invalid runs fail fast to caller
    const gate = evaluateTaskTransition(
      task,
      'running',
      this.planner.buildTransitionContext(task.id),
    );
    if (!gate.allowed) {
      throw new Error(
        `Cannot run task '${task.code}' from status '${task.status}': ${gate.reason}${gate.suggestion ? ` ${gate.suggestion}` : ''}`,
      );
    }

    this.handoffs?.dismissForTask(task.id);

    const acquiredLease = this.acquireJobLease(task);
    const controller = new AbortController();
    const runNow = Date.now();
    const job: ActiveBackgroundTaskJob = {
      taskId: task.id,
      taskCode: task.code,
      sessionId: task.orchestratorSessionId,
      mode: 'run_task',
      controller,
      leaseToken: acquiredLease.leaseToken,
      leaseHeartbeatTimer: acquiredLease.heartbeatTimer,
      startedAt: runNow,
      lastActivityAt: runNow,
      userInput: `$run ${task.code}`,
      waitingApproval: false,
      waitingSlot: false,
      suspectedStuck: false,
      lastHealthInspectAt: 0,
      healthInspectInFlight: false,
      idleThresholdMs: 120_000,
      followUpQueue: [],
      stream: makeFreshStream(options.agentLabel ?? `run:${task.code}`),
      promise: Promise.resolve(task),
    };

    const wrappedAsk: InteractivePermissionPrompt | undefined = options.onAskPermission
      ? async (req, kind) => {
          if (controller.signal.aborted) return 'deny';
          this.setWaitingApproval(job.taskId, true);
          try {
            return await new Promise<'allow_once' | 'allow_kind' | 'deny'>((resolve) => {
              const onAbort = () => resolve('deny');
              controller.signal.addEventListener('abort', onAbort, { once: true });
              void options.onAskPermission!(req, kind).then(
                (outcome) => {
                  controller.signal.removeEventListener('abort', onAbort);
                  resolve(outcome);
                },
                () => {
                  controller.signal.removeEventListener('abort', onAbort);
                  resolve('deny');
                },
              );
            });
          } finally {
            this.setWaitingApproval(job.taskId, false);
          }
        }
      : undefined;

    const executeRun = async (): Promise<Task> => {
      let finalTask = task;
      let finalOutcome: 'completed' | 'cancelled' | 'failed' = 'completed';
      let finalReplyText: string | undefined;
      let finalSummary: string | undefined;
      let finalArtifacts: readonly string[] | undefined;
      let finalError: string | undefined;
      let finalHandoff: TaskHandoffView | undefined;

      try {
        const res = await this.orchestrator.runTask(task.id, {
          ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
          ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
          ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          ...(options.continueOnError !== undefined
            ? { continueOnError: options.continueOnError }
            : {}),
          ...(options.enterVerifying !== undefined
            ? { enterVerifying: options.enterVerifying }
            : {}),
          signal: controller.signal,
          leaseToken: job.leaseToken,
          ...(wrappedAsk ? { onAskPermission: wrappedAsk } : {}),
          onDirectEvent: (ev) => {
            if (job.deleted) return;
            applyHarnessEventToStream(job, ev);
            if (ev.type === 'agent.liveness') {
              this.maybeTriggerHealthInspection(job, ev.liveness);
            }
            options.onDirectEvent?.(ev);
            this.emit({
              kind: 'updated',
              taskId: job.taskId,
              taskCode: job.taskCode,
              view: this.buildLiveView(job),
            });
          },
          onSubtaskStart: (sub, agentRef, model) => {
            if (job.deleted) return;
            job.activeToolName = `${sub.key}:${agentRef}${model ? `@${model}` : ''}`;
            options.onSubtaskStart?.(sub, agentRef, model);
            this.emit({
              kind: 'updated',
              taskId: job.taskId,
              taskCode: job.taskCode,
              view: this.buildLiveView(job),
            });
          },
          onSubtaskEvent: (sub, ev) => {
            if (job.deleted) return;
            applyHarnessEventToStream(job, ev);
            if (ev.type === 'agent.liveness') {
              this.maybeTriggerHealthInspection(job, ev.liveness);
            }
            options.onSubtaskEvent?.(sub, ev);
            this.emit({
              kind: 'updated',
              taskId: job.taskId,
              taskCode: job.taskCode,
              view: this.buildLiveView(job),
            });
          },
          onSubtaskFinish: (sub, warnings) => {
            if (job.deleted) return;
            job.activeToolName = undefined;
            options.onSubtaskFinish?.(sub, warnings);
            this.emit({
              kind: 'updated',
              taskId: job.taskId,
              taskCode: job.taskCode,
              view: this.buildLiveView(job),
            });
          },
          onSubtaskError: (sub, err) => {
            if (job.deleted) return;
            job.activeToolName = undefined;
            job.stream.warnings.push(err);
            options.onSubtaskError?.(sub, err);
            this.emit({
              kind: 'updated',
              taskId: job.taskId,
              taskCode: job.taskCode,
              view: this.buildLiveView(job),
            });
          },
        });
        finalTask = res.task;
        finalReplyText = res.directReply;
        finalSummary = res.directSummary;
        finalArtifacts = res.directArtifacts;
        if (res.directAgentRef) {
          job.stream.agentLabel = `${res.directAgentRef}${res.directModel ? `@${res.directModel}` : ''}`;
        }
        if (!job.stream.text && res.directReply) {
          job.stream.text = res.directReply;
        }
        if (!job.stream.thinking && res.directThinking) {
          job.stream.thinking = res.directThinking;
        }
        if (res.directUsage) {
          const totalTok =
            res.directUsage.totalTokens ??
            ((res.directUsage.inputTokens ?? 0) + (res.directUsage.outputTokens ?? 0));
          if (totalTok > 0) job.stream.tokens = totalTok;
        }
        if (res.directWarnings && res.directWarnings.length > 0) {
          job.stream.warnings.push(...res.directWarnings);
        }
        if (
          controller.signal.aborted ||
          job.deleted ||
          job.archived ||
          job.paused ||
          job.cancelled
        ) {
          finalOutcome = 'cancelled';
          job.stream.status = 'cancelled';
        } else if (res.failedKeys.length > 0) {
          finalOutcome = 'failed';
          finalError = res.directError ?? `Failed: ${res.failedKeys.join(', ')}`;
          job.stream.status = 'error';
          job.stream.errorMessage = finalError;
        } else {
          finalOutcome = 'completed';
          job.stream.status = 'done';
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const aborted =
          controller.signal.aborted ||
          Boolean(job.deleted) ||
          Boolean(job.archived) ||
          Boolean(job.paused) ||
          Boolean(job.cancelled);
        finalOutcome = aborted ? 'cancelled' : 'failed';
        finalError = aborted ? undefined : message;
        job.stream.status = aborted ? 'cancelled' : 'error';
        if (!aborted) job.stream.errorMessage = message;
        finalTask = this.store.getTaskById(task.id) ?? task;
      } finally {
        job.stream.durationMs = Date.now() - job.startedAt;
        job.activeToolName = undefined;
        const replacedByNewerJob =
          this.activeJobs.has(task.id) && this.activeJobs.get(task.id) !== job;
        if (!replacedByNewerJob) {
          await this.bridge.closeSession(task.orchestratorSessionId).catch(() => {});
        }
        const latestForRunHandoff = this.store.getTaskById(finalTask.id);
        const externallyStopped =
          Boolean(job.paused) ||
          Boolean(job.cancelled) ||
          latestForRunHandoff?.status === 'paused' ||
          latestForRunHandoff?.status === 'cancelled';
        if (
          !job.deleted &&
          !job.archived &&
          !externallyStopped &&
          finalOutcome !== 'cancelled' &&
          this.handoffs &&
          latestForRunHandoff &&
          !latestForRunHandoff.archivedAt
        ) {
          const gitDelivery = await this.collectTaskGitDelivery(
            latestForRunHandoff,
            job.stream.tools,
            finalArtifacts,
          ).catch(() => undefined);
          const mergedRunArtifacts = [
            ...(finalArtifacts ?? []),
            ...(gitDelivery?.touchedDisplayPaths ?? []),
          ];
          const uniqueRunArtifacts =
            mergedRunArtifacts.length > 0 ? [...new Set(mergedRunArtifacts)] : undefined;
          finalHandoff = await this.handoffs
            .recordFromBackgroundFinish({
              taskId: finalTask.id,
              turnOutcome: finalOutcome,
              ...(finalReplyText ? { replyText: finalReplyText } : {}),
              ...(finalSummary ? { directSummary: finalSummary } : {}),
              ...(uniqueRunArtifacts ? { directArtifacts: uniqueRunArtifacts } : {}),
              ...(gitDelivery ? { gitDelivery } : {}),
              ...(finalError ? { error: finalError } : {}),
              durationMs: Date.now() - job.startedAt,
              onDistillingStart: () => {
                job.stream.livenessNote = '整理人话汇报中…';
                this.emit({
                  kind: 'updated',
                  taskId: job.taskId,
                  taskCode: job.taskCode,
                  view: this.buildLiveView(job),
                });
              },
            })
            .catch(() => undefined);
          if (finalHandoff) {
            finalSummary = finalHandoff.headline;
          }
          job.stream.livenessNote = undefined;
        }
        if (this.activeJobs.get(task.id) === job) {
          this.activeJobs.delete(task.id);
        }
        this.releaseJobLease(job);
        const pendingFollowUps = job.followUpQueue.splice(0);
        let droppedFollowUps: readonly string[] | undefined;
        if (
          pendingFollowUps.length > 0 &&
          finalOutcome === 'completed' &&
          !job.deleted &&
          !job.archived &&
          !externallyStopped &&
          !replacedByNewerJob &&
          this.store.getTaskById(task.id)
        ) {
          this.launchQueuedFollowUps(task.id, pendingFollowUps);
        } else if (pendingFollowUps.length > 0) {
          droppedFollowUps = pendingFollowUps.map((q) => q.displayInput);
        }
        if (!job.deleted && !job.archived) {
          this.emit({
            kind: 'finished',
            event: {
              task: finalTask,
              outcome: finalOutcome,
              ...(finalSummary ? { summary: finalSummary } : {}),
              ...(finalHandoff ? { handoff: finalHandoff } : {}),
              ...(finalError ? { error: finalError } : {}),
              ...(droppedFollowUps && droppedFollowUps.length > 0 ? { droppedFollowUps } : {}),
              durationMs: Date.now() - job.startedAt,
            },
          });
        }
      }

      return finalTask;
    };

    this.activeJobs.set(task.id, job);
    this.emit({
      kind: 'started',
      task,
      view: this.buildLiveView(job),
    });
    job.promise = executeRun();
    return {
      task,
      queuedFollowUp: false,
      queuePosition: 0,
      promise: job.promise,
    };
  }

  /**
   * Recovers a task from its persisted breakpoint and automatically resumes execution
   * in the background:
   * - If already running in background: returns the live handle idempotently (or queues optional prompt).
   * - If unfinished DAG subtasks exist (no custom prompt & transition to 'running' allowed):
   *   resumes remaining DAG subtasks via `dispatchRunTask()`.
   * - Otherwise: dispatches a breakpoint-continuation turn on the task's isolated orchestrator
   *   session via `dispatchTaskTurn()` (system prompt automatically injects `resumePrompt`).
   */
  dispatchResumeTask(options: DispatchBackgroundResumeTaskOptions): BackgroundTaskResumeResult {
    const task = this.planner.getTask(options.taskRef);
    const customPrompt = options.prompt?.trim();
    const existing = this.activeJobs.get(task.id);
    if (
      existing &&
      !existing.paused &&
      !existing.cancelled &&
      !existing.deleted &&
      !existing.archived
    ) {
      if (customPrompt) {
        const handle = this.dispatchTaskTurn({
          taskRef: task.id,
          input: customPrompt,
          displayInput: customPrompt,
          ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
          ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
          ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
          ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          ...(options.outputMode ? { outputMode: options.outputMode } : {}),
          ...(options.injectWorkspaceContext !== undefined
            ? { injectWorkspaceContext: options.injectWorkspaceContext }
            : {}),
          ...(options.processControl ? { processControl: options.processControl } : {}),
          ...(options.mcpProvider ? { mcpProvider: options.mcpProvider } : {}),
          ...(options.onEvent ? { onEvent: options.onEvent } : {}),
          ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
        });
        return {
          task: handle.task,
          mode: 'already_running',
          handle,
        };
      }
      const freshTask = this.store.getTaskById(task.id) ?? task;
      return {
        task: freshTask,
        mode: 'already_running',
        handle: {
          task: freshTask,
          queuedFollowUp: false,
          queuePosition: 0,
          promise: existing.promise,
        },
      };
    }

    const resetFailed = options.resetFailed ?? task.status === 'failed';
    const snapshot = this.orchestrator.resumeTask(task.id, { resetFailed });

    const canRunDag =
      !customPrompt &&
      snapshot.remainingSubtasks.length > 0 &&
      evaluateTaskTransition(
        snapshot.task,
        'running',
        this.planner.buildTransitionContext(snapshot.task.id),
      ).allowed;

    if (canRunDag) {
      const handle = this.dispatchRunTask({
        taskRef: snapshot.task.id,
        ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
        ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.continueOnError !== undefined
          ? { continueOnError: options.continueOnError }
          : {}),
        ...(options.enterVerifying !== undefined
          ? { enterVerifying: options.enterVerifying }
          : {}),
        ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
        ...(options.onDirectEvent ? { onDirectEvent: options.onDirectEvent } : {}),
        ...(options.onSubtaskStart ? { onSubtaskStart: options.onSubtaskStart } : {}),
        ...(options.onSubtaskEvent ? { onSubtaskEvent: options.onSubtaskEvent } : {}),
        ...(options.onSubtaskFinish ? { onSubtaskFinish: options.onSubtaskFinish } : {}),
        ...(options.onSubtaskError ? { onSubtaskError: options.onSubtaskError } : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      });
      return {
        task: handle.task,
        mode: 'dag_run',
        snapshot,
        handle,
      };
    }

    const nextAction = snapshot.checkpoint?.nextAction?.trim();
    const displayInput = customPrompt
      ? `Resume ${snapshot.task.code}: ${customPrompt}`
      : nextAction
        ? `Resume ${snapshot.task.code} — ${nextAction}`
        : `Resume ${snapshot.task.code}`;
    const input = customPrompt
      ? `Resume task ${snapshot.task.code} from the persisted breakpoint.\n\nUser instruction: ${customPrompt}`
      : `Resume task ${snapshot.task.code} from the persisted breakpoint and continue execution according to the Breakpoint Resume Snapshot in the system prompt.${nextAction ? ` Next action: ${nextAction}` : ''} Do not redo completed work.`;

    const handle = this.dispatchTaskTurn({
      taskRef: snapshot.task.id,
      input,
      displayInput,
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.outputMode ? { outputMode: options.outputMode } : {}),
      ...(options.injectWorkspaceContext !== undefined
        ? { injectWorkspaceContext: options.injectWorkspaceContext }
        : {}),
      ...(options.processControl ? { processControl: options.processControl } : {}),
      ...(options.mcpProvider ? { mcpProvider: options.mcpProvider } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
    });

    return {
      task: handle.task,
      mode: 'turn',
      snapshot,
      handle,
    };
  }

  /**
   * Archives a task safely: stops any active background run & delegations (saving a paused
   * breakpoint checkpoint when running), dismisses pending handoffs, sets `archivedAt`, and
   * closes idle session handles while preserving full history for later resume or review.
   */
  archiveTask(
    taskRef: string,
    reason?: string,
  ): {
    readonly task: Task;
    readonly wasRunning: boolean;
    readonly alreadyArchived: boolean;
    readonly droppedFollowUps: readonly string[];
    readonly cancelledDelegations: number;
  } {
    const task = this.planner.getTask(taskRef);
    const alreadyArchived = Boolean(task.archivedAt);
    const job = this.activeJobs.get(task.id);
    const wasRunning = Boolean(job);
    let droppedFollowUps: readonly string[] = [];

    if (job) {
      job.archived = true;
      droppedFollowUps = job.followUpQueue.splice(0).map((q) => q.displayInput);
      this.activeJobs.delete(task.id);
      this.releaseJobLease(job);
      job.controller.abort();
      this.emit({ kind: 'cancelled', taskId: job.taskId, taskCode: job.taskCode });
    }

    const cancelledDelegations = this.delegations?.cancelDelegationsForTask(task.id) ?? 0;

    if (
      wasRunning &&
      (task.status === 'running' || task.status === 'exploring' || task.status === 'planning')
    ) {
      this.orchestrator.pauseTask(task.id, reason?.trim() || 'Paused before archiving');
    }

    this.handoffs?.dismissForTask(task.id);
    const archived = this.planner.archiveTask(task.id, {
      ...(reason ? { reason } : {}),
      actor: 'user',
    });
    void this.bridge.closeSession(archived.orchestratorSessionId).catch(() => {});

    return {
      task: archived,
      wasRunning,
      alreadyArchived,
      droppedFollowUps,
      cancelledDelegations,
    };
  }

  /**
   * Restores an archived task back to active lists without starting execution.
   */
  unarchiveTask(taskRef: string, reason?: string): Task {
    return this.planner.unarchiveTask(taskRef, {
      ...(reason ? { reason } : {}),
      actor: 'user',
    });
  }

  /**
   * Permanently deletes an already-archived task along with its plans, subtasks, todos,
   * checkpoints, transitions, and owned sessions. Refuses unarchived tasks to prevent misdeletion.
   */
  abortTask(taskRef: string): {
    readonly task: Task;
    readonly wasRunning: boolean;
    readonly droppedFollowUps: readonly string[];
    readonly cancelledDelegations: number;
  } {
    const task = this.planner.getTask(taskRef);
    if (!task.archivedAt) {
      throw new Error(
        `Cannot delete unarchived task '${task.code}'. Archive it first (e.g. '$task archive ${task.code}' or 'orc task archive ${task.code}'), then delete it from the Task Archive page.`,
      );
    }
    const job = this.activeJobs.get(task.id);
    const wasRunning = Boolean(job);
    let droppedFollowUps: readonly string[] = [];

    if (job) {
      job.deleted = true;
      droppedFollowUps = job.followUpQueue.splice(0).map((q) => q.displayInput);
      this.activeJobs.delete(task.id);
      this.releaseJobLease(job);
      job.controller.abort();
      this.emit({ kind: 'cancelled', taskId: job.taskId, taskCode: job.taskCode });
    }

    const cancelledDelegations = this.delegations?.cancelDelegationsForTask(task.id) ?? 0;
    const savedWorktree = task.worktree;
    const deleted = this.planner.deleteTask(task.id);

    for (const sid of deleted.ownedSessionIds) {
      void this.bridge.closeSession(sid).catch(() => {});
    }
    if (savedWorktree?.status === 'active' && this.worktrees) {
      void this.worktrees.autoCleanUntouchedWorktreeInfo(savedWorktree).catch(() => {});
    }

    return {
      task: deleted.task,
      wasRunning,
      droppedFollowUps,
      cancelledDelegations,
    };
  }

  /**
   * Cancels a task (stopping background execution if active) and marks status `'cancelled'`
   * while keeping its history intact.
   */
  cancelTask(
    taskRef: string,
    reason?: string,
  ): {
    readonly task: Task;
    readonly wasRunning: boolean;
    readonly droppedFollowUps: readonly string[];
  } {
    const task = this.planner.getTask(taskRef);
    const job = this.activeJobs.get(task.id);
    const wasRunning = Boolean(job);
    let droppedFollowUps: readonly string[] = [];

    if (job) {
      job.cancelled = true;
      job.suspectedStuck = false;
      job.stream.suspectedStuck = false;
      droppedFollowUps = job.followUpQueue.splice(0).map((q) => q.displayInput);
      this.releaseJobLease(job);
      job.controller.abort();
      this.emit({ kind: 'cancelled', taskId: job.taskId, taskCode: job.taskCode });
    }

    this.delegations?.cancelDelegationsForTask(task.id);
    this.handoffs?.dismissForTask(task.id);
    void this.bridge.closeSession(task.orchestratorSessionId).catch(() => {});
    const cancelled = this.planner.cancelTask(task.id, {
      ...(reason ? { reason } : {}),
      actor: 'user',
    });
    const latest = this.store.getLatestTaskCheckpoint(cancelled.id);
    this.checkpoints.saveCheckpoint(cancelled.id, {
      stage: 'cancelled',
      ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
      ...(latest?.criterion ? { criterion: latest.criterion } : {}),
      decisions: latest?.decisions ?? [],
      blockers: reason?.trim() ? [reason.trim()] : [],
      nextAction: 'Task cancelled.',
      contextSummary: reason?.trim()
        ? `Cancelled: ${reason.trim()}`
        : `Cancelled task ${cancelled.code}.`,
    });
    if (cancelled.worktree?.status === 'active' && this.worktrees) {
      void this.worktrees.autoCleanUntouchedWorktree(cancelled.id).catch(() => {});
    }

    return {
      task: cancelled,
      wasRunning,
      droppedFollowUps,
    };
  }

  /**
   * Permanently deletes all closed (completed & cancelled, optionally failed) tasks
   * in the target domain that are not actively running.
   */
  pruneClosedTasks(options?: {
    readonly domainSlug?: string;
    readonly includeFailed?: boolean;
  }): readonly Task[] {
    const skipTaskIds = new Set(this.activeJobs.keys());
    const removed = this.planner.pruneClosedTasks({
      ...(options?.domainSlug ? { domainSlug: options.domainSlug } : {}),
      ...(options?.includeFailed ? { includeFailed: true } : {}),
      skipTaskIds,
    });
    for (const entry of removed) {
      for (const sid of entry.ownedSessionIds) {
        void this.bridge.closeSession(sid).catch(() => {});
      }
    }
    return removed.map((r) => r.task);
  }

  /**
   * Cancels and pauses a single running background task without disturbing other tasks.
   * Aborts the live job, terminates any bound ACP session & descendant processes, cancels
   * task delegations, and persists a paused breakpoint checkpoint.
   */
  pauseOrCancelTask(
    taskRef: string,
    reason?: string,
  ): {
    readonly wasRunning: boolean;
    readonly task: Task;
    readonly droppedFollowUps: readonly string[];
    readonly cancelledDelegations: number;
  } {
    const task = this.planner.getTask(taskRef);
    const job = this.activeJobs.get(task.id);
    const cancelledDelegations = this.delegations?.cancelDelegationsForTask(task.id) ?? 0;
    if (!job) {
      const paused = this.orchestrator.pauseTask(task.id, reason);
      return {
        wasRunning: false,
        task: paused.task,
        droppedFollowUps: [],
        cancelledDelegations,
      };
    }

    job.paused = true;
    job.suspectedStuck = false;
    job.stream.suspectedStuck = false;
    const droppedFollowUps = job.followUpQueue.splice(0).map((q) => q.displayInput);
    this.releaseJobLease(job);
    job.controller.abort();
    void this.bridge.closeSession(task.orchestratorSessionId).catch(() => {});
    this.emit({ kind: 'cancelled', taskId: job.taskId, taskCode: job.taskCode });
    const paused = this.orchestrator.pauseTask(task.id, reason ?? 'Paused by user');
    return {
      wasRunning: true,
      task: paused.task,
      droppedFollowUps,
      cancelledDelegations,
    };
  }

  async waitForTasks(
    taskRefs?: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<Task[]> {
    const targetIds =
      taskRefs && taskRefs.length > 0
        ? taskRefs.map((ref) => this.planner.getTask(ref).id)
        : [...this.activeJobs.keys()];

    const pending = targetIds
      .map((id) => this.activeJobs.get(id)?.promise)
      .filter((p): p is Promise<Task> => Boolean(p));

    if (pending.length > 0) {
      if (options?.signal) {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            if (options.signal!.aborted) {
              resolve();
              return;
            }
            options.signal!.addEventListener('abort', () => resolve(), { once: true });
          }),
        ]);
      } else {
        await Promise.allSettled(pending);
      }
    }

    return targetIds
      .map((id) => this.store.getTaskById(id))
      .filter((t): t is Task => Boolean(t));
  }

  private async collectTaskGitDelivery(
    task: Task,
    liveTools?: readonly BackgroundTaskLiveTool[],
    directArtifacts?: readonly string[],
  ): Promise<GitDeliverySnapshot | undefined> {
    const touchedSet = new Set<string>();
    if (liveTools && liveTools.length > 0) {
      for (const p of extractTouchedPathsFromTools(liveTools, task.cwd)) {
        touchedSet.add(p);
      }
    }
    const recentRuns = this.store.listRuns({ taskId: task.id, limit: 8 });
    for (const run of recentRuns) {
      const events = this.store.listRunEvents(run.id);
      for (const p of extractTouchedPathsFromRunEvents(events, task.cwd)) {
        touchedSet.add(p);
      }
    }
    if (directArtifacts && directArtifacts.length > 0) {
      for (const item of directArtifacts) {
        if (item.trim()) touchedSet.add(item.trim());
      }
    }
    const extraRepoRoots =
      task.worktree?.status === 'active' ? [task.worktree.worktreePath] : undefined;
    if (touchedSet.size === 0 && !extraRepoRoots) return undefined;
    const snapshot = await inspectGitDeliveryState({
      touchedPaths: [...touchedSet],
      cwd: task.cwd,
      ...(extraRepoRoots ? { extraRepoRoots } : {}),
    });
    return snapshot.touchedPaths.length > 0 || snapshot.repos.length > 0 ? snapshot : undefined;
  }

  async cancelAll(): Promise<void> {
    const jobs = [...this.activeJobs.values()];
    for (const job of jobs) {
      job.followUpQueue.length = 0;
      job.controller.abort();
    }
    if (jobs.length > 0) {
      await Promise.allSettled(jobs.map((j) => j.promise));
    }
  }
}

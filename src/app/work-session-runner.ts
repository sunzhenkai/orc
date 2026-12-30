import {
  DEFAULT_EFFICIENCY_FLAGS,
  resolveShortTaskFastPathEnabled,
  resolveStablePromptPrefixEnabled,
  type EfficiencyFlags,
} from '../domain/efficiency-flags.js';
import { sanitizeArtifacts } from '../domain/handoff-content.js';
import { selectAuthorizedGitPushScopes } from '../domain/git-delivery-scope.js';
import { formatToolCompletedOutput } from '../domain/tool-error-summary.js';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  inferToolKind,
  type HarnessEvent,
  type HarnessLivenessInfo,
  type HarnessPlanEntry,
  type HarnessSlashCommand,
  type HarnessUsage,
} from 'harnix';
import {
  extractTouchedPathsFromRunEvents,
  extractTouchedPathsFromTools,
  inspectGitDeliveryState,
  verifyGitPushPostReadback,
  verifyGitPushPreExecution,
  type GitDeliverySnapshot,
  type GitPushScopeBinding,
} from '../adapters/git/git-delivery-inspector.js';
import type { DeliveryActionRegistry } from './delivery-action-registry.js';
import type {
  AgentExecutionPort,
  InteractivePermissionPrompt,
} from '../adapters/harnix/bridge.js';
import {
  LEASE_HEARTBEAT_INTERVAL_MS,
  LEASE_STALE_TTL_MS,
  WorkSessionLeaseConflictError,
  type SqliteStore,
} from '../adapters/storage/sqlite-store.js';
import {
  canTransitionWorkSession,
  detectEmptyOrInterruptedTurn,
  extractSuggestedSessionTitle,
  formatBinding,
  formatKnowledgeRetrievalTransitionNote,
  inferTurnDangerGrantsFromUserConfirmation,
  isAbortError,
  mergeLiveHarnessUsage,
  TurnDangerGrantStore,
  type AgentBinding,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type SessionHandoffView,
  type SessionPlan,
  type SessionStyle,
  type SessionTask,
  type StoredMessage,
  type TaskComplexity,
  type WorkSession,
  type WorkSessionPolicyPatch,
  type WorkSessionPreset,
} from '../domain/types.js';
import {
  stripDangerGrantsFromSummary,
  type MilestoneGitBaseline,
  type MilestoneRecoveryVerification,
} from '../domain/history-compactor.js';
import type { OrcProcessControlPort } from '../plugins/types.js';
import type { AgentService } from './agent-service.js';
import {
  EMPTY_REPLY_AFTER_PERMISSION_DENIAL_PREFIX,
  isReadOnlyGateDenialReason,
  type ChatService,
  type DeniedPermissionRecord,
} from './chat-service.js';
import type { CheckpointService, SessionResumeSnapshot } from './checkpoint-service.js';
import { classifyRoleFailoverError } from './decision-service.js';
import type { DelegationService } from './delegation-service.js';
import type { DomainService } from './domain-service.js';
import type { IssueLogService } from './issue-log-service.js';
import type { KnowledgeRetrievalService } from './knowledge-retrieval-service.js';
import type { RoleService } from './role-service.js';
import type { SessionHandoffService } from './session-handoff-service.js';
import type { SessionTaskService, TaskRunCallbacks } from './session-task-service.js';
import {
  assessTaskHealthHeuristic,
  type TaskHealthObserver,
  type TaskHealthSnapshot,
  type TaskHealthToolSnapshot,
  type TaskStuckAssessment,
} from './task-health-observer.js';
import type { WorkSessionService } from './work-session-service.js';
import type { WorktreeService } from './worktree-service.js';

const execFileAsync = promisify(execFile);

const DEFAULT_HEALTH_INSPECT_COOLDOWN_MS = 180_000;
const MAX_PERMISSION_DENIAL_AUTO_RECOVERIES = 1;

function isEmptyReplyAfterDenialWarning(warning: string): boolean {
  return warning.startsWith(EMPTY_REPLY_AFTER_PERMISSION_DENIAL_PREFIX);
}

function appendUniqueWarnings(target: string[], incoming: readonly string[]): void {
  for (const w of incoming) {
    if (!target.includes(w)) target.push(w);
  }
}

function formatDeniedSummary(denied: readonly DeniedPermissionRecord[]): string {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const d of denied) {
    const tool = d.toolName?.trim() || 'tool';
    const title = d.toolTitle?.replace(/\s+/gu, ' ').trim();
    const clipped = title && title.length > 56 ? `${title.slice(0, 55)}…` : title;
    const reason = d.reason?.trim();
    const detail = d.denyDetail?.replace(/\s+/gu, ' ').trim();
    const entry = `${tool}${clipped ? `(${clipped})` : ''}${reason ? ` [${reason}]` : ''}${detail ? `（${detail}）` : ''}`;
    if (seen.has(entry)) continue;
    seen.add(entry);
    items.push(entry);
    if (items.length >= 4) break;
  }
  return items.join('；');
}

function buildPermissionDenialTransitionNote(
  denied: readonly DeniedPermissionRecord[],
): string {
  if (denied.some((d) => d.reason === 'work_session_orchestration_only')) {
    return '检测到任务会话纯编排门禁拦截导致空回复，正在自动续跑…';
  }
  if (denied.some((d) => Boolean(d.reason?.trim()) && isReadOnlyGateDenialReason(d.reason))) {
    return '检测到只读门禁拦截导致空回复，正在自动续跑…';
  }
  return '检测到权限门禁拦截导致空回复，正在自动续跑…';
}

function buildPermissionDenialRecoveryPrompt(
  session: WorkSession,
  denied: readonly DeniedPermissionRecord[],
): string {
  const deniedList = formatDeniedSummary(denied);
  const orchestrationOnlyBlocked = denied.some(
    (d) => d.reason === 'work_session_orchestration_only',
  );
  if (orchestrationOnlyBlocked) {
    const orchestrationDenied = denied.filter(
      (d) => d.reason === 'work_session_orchestration_only',
    );
    const allExecute =
      orchestrationDenied.length > 0 &&
      orchestrationDenied.every((d) => inferToolKind(d.toolName ?? '') === 'execute');
    if (allExecute) {
      return [
        '[自动续跑提示 · 任务会话纯编排门禁拦截恢复]',
        `上一轮在任务会话中调用的 shell 命令未通过只读白名单校验，被纯编排门禁拦截，导致回合提前空回复结束：${deniedList}`,
        '1) 若仅为纯提问、概念解释或轻量只读查证（例如使用了含 `$()`/反引号/重定向或不在白名单内的探测命令），**不要**拆 Task 或调用 `task_run`，请改用 `read_file`、内部只读 `orc_*`/`orch_*`/`kb_*` 工具，或不含 `$()`/反引号/重定向的简单只读命令（如 `rg`/`ls`/`cat`/`find`/`git status/log/diff/show`）在主进程完成并调用 `session_complete` 交付；',
        '2) 若需修改工作区文件、跑构建/测试、执行写命令或运行非白名单脚本/命令，请改用编排工具（`task_set_tree`/`task_insert`/`task_upsert`/`task_replan`）+ `task_run({ mode: "next_wave" })` 交给具备读写与命令执行能力的 Role Worker（`@helper`/`@fixer`/`@designer`）执行（注意：`@explorer`/`@oracle`/`@reviewer` 为严格只读角色，同样受只读 shell 白名单约束，无法执行 `python3`/`sqlite3`/skill 脚本等非白名单命令）。',
      ].join('\n');
    }
    return [
      '[自动续跑提示 · 任务会话纯编排门禁拦截恢复]',
      `上一轮在任务会话中直接调用了被拦截的工作区写操作，导致回合提前空回复结束：${deniedList}`,
      '任务会话（Layer 2）机械拦截直接编辑/写入/删除工作区文件，只负责编排拆解与轻量只读/诊断查证。',
      '请立即改用编排工具：将需要修改工作区文件、跑构建/测试或执行变更类命令的工作拆分为带有明确读写 `roleId`（`fixer` / `designer` / `helper`）的任务（`task_set_tree` / `task_insert` / `task_upsert` / `task_replan`），并通过 `task_run({ mode: "next_wave" })` 交给对应 Role Worker（`@fixer`/`@designer`/`@helper`）执行，随后根据返回结果动态调整后续任务（注意：`@explorer`/`@oracle`/`@reviewer` 仅限严格只读调研/架构分析/评审，同样受只读 shell 白名单约束，不可用于写文件或运行非白名单脚本/命令）。若实为纯只读提问则勿写文件直接回复交付。',
    ].join('\n');
  }
  const readOnlyGateBlocked = denied.some(
    (d) => Boolean(d.reason?.trim()) && isReadOnlyGateDenialReason(d.reason),
  );
  if (!readOnlyGateBlocked) {
    return [
      '[自动续跑提示 · 权限门禁拦截恢复]',
      `上一轮有工具调用被权限门禁拦截，导致回合提前空回复结束：${deniedList}`,
      '严禁绕过权限门禁或重试被拒操作。请直接基于已有上下文向用户汇报拦截原因、受影响操作及可供确认的后续选项，给出完整回复。',
    ].join('\n');
  }
  const planHint =
    session.policy.phaseGate === 'plan_approval'
      ? '当前处于方案审批前只读阶段，探查完成后请直接调用 `session_save_plan` 保存完整 4 段方案（## 问题分析 / ## 实施步骤 / ## 风险与应对 / ## 验收标准），并向用户汇总取舍。'
      : session.policy.preset === 'shape'
        ? '当前处于 $shape 首轮意图与方案对齐只读护栏（禁写工作区），请勿修改文件，直接基于已读上下文输出结构化对齐简报（意图理解 + 方案要点 + 编号选项 - [1] (推荐) ... / - [2] ...）并结束本轮等待用户确认。'
        : '请直接复用已查证信息完成当前只读阶段目标并给出完整回复。';
  return [
    '[自动续跑提示 · 阶段权限门禁拦截恢复]',
    `上一轮因工作区只读阶段门禁拦截了以下工具调用，导致回合提前空回复结束：${deniedList}`,
    '请勿再调用被拦截的写操作或非只读 shell 命令。请直接复用已读上下文与只读/编排工具继续。',
    planHint,
  ].join('\n');
}

export const DEFAULT_SHORT_TASK_PREFLIGHT_TIMEOUT_MS = 1200;

export interface MilestoneSwitchRecord {
  readonly milestoneId: string;
  readonly switchedAt: string;
  readonly previousSessionId: string;
  readonly previousAcpSessionId?: string;
  readonly newAcpSessionId?: string;
  readonly verified: boolean;
}

export interface MilestoneTransitionOptions {
  readonly sessionRef: string;
  readonly milestoneId: string;
  readonly newGoal: string;
  readonly newConstraints?: readonly string[];
  readonly sinceCommit?: string;
  readonly gitBaselineOverride?: MilestoneGitBaseline;
  readonly overrideBinding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly adapterSupportsSwitch?: boolean;
  readonly buildMcpBridge?: (
    session: WorkSession,
  ) => SessionMcpBridgePayload | undefined | Promise<SessionMcpBridgePayload | undefined>;
  readonly processControl?: OrcProcessControlPort;
  readonly onAskPermission?: InteractivePermissionPrompt;
  readonly signal?: AbortSignal;
}

export interface MilestoneTransitionResult {
  readonly switched: boolean;
  readonly status: 'switched' | 'recoverable_preserved' | 'checkpoint_only_unverified_switch' | 'preserved_original';
  readonly autoSwitchVerified: boolean;
  readonly milestoneId: string;
  readonly verification: MilestoneRecoveryVerification;
  readonly preservedSessionId: string;
  readonly previousAcpSessionId?: string;
  readonly newAcpSessionId?: string;
  readonly runId?: string;
  readonly reply?: StoredMessage;
  readonly reason: string;
  readonly error?: string;
}

export interface WorkSessionRunnerOptions {
  readonly healthInspectCooldownMs?: number;
  readonly instanceToken?: string;
  readonly staleLeaseTtlMs?: number;
  readonly worktrees?: WorktreeService;
  readonly issueLog?: IssueLogService;
  readonly roles?: RoleService;
  readonly turnDangerGrants?: TurnDangerGrantStore;
  readonly deliveryActions?: DeliveryActionRegistry;
  readonly knowledgeRetrieval?: KnowledgeRetrievalService;
  readonly efficiencyFlags?: EfficiencyFlags;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Optional tight timeout budget (ms) for non-blocking Turn 1 preflight lookups under D7. */
  readonly preflightTimeoutMs?: number;
}

export interface ExplicitConfirmationMeta {
  readonly selectedActionLabel?: string;
  readonly selectedActionPrompt?: string;
  /** Server-issued opaque ID of a frozen verified Git delivery action (never inferred from text). */
  readonly deliveryActionId?: string;
  /** True when user selected multiple combined quick actions (cannot infer a single push scope). */
  readonly isMultiActionSelection?: boolean;
  readonly autoWrapAfterComplete?: boolean;
}

const AUTO_WRAP_NEGATION_RE =
  /(?:不收尾|暂不收尾|跳过收尾|无需收尾|不用收尾|\bno\s+wrap\b|\bskip\s+wrap\b|\bwithout\s+wrap\b)/iu;

const AUTO_WRAP_POSITIVE_RE =
  /(?:(?:自动|顺带|一并|并)(?:启动|执行|跑|做)?统一收尾|交付并(?:自动)?(?:启动|执行)?(?:统一)?收尾|\bauto[\s_-]*wrap\b)/iu;

function inferAutoWrapAfterComplete(
  meta?: ExplicitConfirmationMeta,
  userMessage?: string,
): boolean {
  if (meta?.autoWrapAfterComplete === true) return true;
  if (meta?.autoWrapAfterComplete === false) return false;
  const texts = [meta?.selectedActionLabel, meta?.selectedActionPrompt, userMessage]
    .map((s) => s?.trim() ?? '')
    .filter(Boolean);
  if (texts.length === 0) return false;
  if (texts.some((t) => AUTO_WRAP_NEGATION_RE.test(t))) return false;
  return texts.some((t) => AUTO_WRAP_POSITIVE_RE.test(t));
}

export interface WorkSessionLiveTool {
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

export interface WorkSessionStreamNote {
  readonly afterToolCount: number;
  readonly message: string;
}

export interface WorkSessionLiveStream {
  agentLabel: string;
  thinking: string;
  text: string;
  tools: WorkSessionLiveTool[];
  transitionNotes?: WorkSessionStreamNote[];
  planEntries: readonly HarnessPlanEntry[];
  warnings: string[];
  livenessNote?: string | undefined;
  suspectedStuck?: boolean | undefined;
  tokens?: number;
  contextTokens?: number;
  contextWindow?: number;
  usage?: HarnessUsage;
  durationMs?: number;
  status: 'streaming' | 'done' | 'cancelled' | 'error';
  errorMessage?: string;
}

export function applyUsageToLiveStream(
  stream: WorkSessionLiveStream,
  usage: HarnessUsage | undefined,
): void {
  if (!usage) return;
  const mergedUsage = mergeLiveHarnessUsage(stream.usage, usage);
  if (mergedUsage) {
    stream.usage = mergedUsage;
  }
  const inTok = usage.inputTokens ?? 0;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const outTok = usage.outputTokens ?? 0;
  const sumTok = inTok + cacheRead + cacheWrite + outTok;
  const ctxTok =
    usage.contextTokens ??
    (usage.totalTokens && usage.totalTokens > 0
      ? usage.totalTokens
      : sumTok > 0
        ? sumTok
        : undefined);
  if (
    ctxTok !== undefined &&
    (ctxTok > 0 || (usage.contextTokens === 0 && (stream.contextTokens ?? 0) <= 0))
  ) {
    stream.contextTokens = ctxTok;
  }
  if (usage.contextWindow && usage.contextWindow > 0) {
    stream.contextWindow = usage.contextWindow;
  }
  const tot =
    usage.totalTokens && usage.totalTokens > 0
      ? usage.totalTokens
      : sumTok > 0
        ? sumTok
        : usage.contextTokens && usage.contextTokens > 0
          ? usage.contextTokens
          : 0;
  if (tot > 0) {
    stream.tokens = tot;
  }
}

export interface WorkSessionLiveView {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly transcriptSessionId: string;
  readonly mode: 'turn' | 'run_tasks';
  readonly userInput: string;
  readonly activatedSkills?: readonly string[];
  readonly attachedFiles?: readonly string[];
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly activeToolName?: string;
  readonly waitingApproval: boolean;
  readonly distilling: boolean;
  readonly suspectedStuck: boolean;
  readonly lastLiveness?: HarnessLivenessInfo;
  readonly healthAssessment?: TaskStuckAssessment;
  readonly queuedFollowUps: readonly string[];
  readonly stream: WorkSessionLiveStream;
}

export interface WorkSessionFinishedEvent {
  readonly session: WorkSession;
  readonly outcome: 'completed' | 'cancelled' | 'failed';
  readonly summary?: string;
  readonly handoff?: SessionHandoffView;
  readonly error?: string;
  readonly droppedFollowUps?: readonly string[];
  readonly autoWrapRequested?: boolean;
  readonly durationMs: number;
}

export interface SingleTaskFinishedEvent {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly task: SessionTask;
  readonly outcome: 'completed' | 'cancelled' | 'failed';
  readonly warnings: readonly string[];
  readonly error?: string;
  readonly durationMs: number;
}

export type WorkSessionRunnerEvent =
  | { readonly kind: 'started'; readonly session: WorkSession; readonly view: WorkSessionLiveView }
  | {
      readonly kind: 'stream_delta';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly view: WorkSessionLiveView;
    }
  | {
      readonly kind: 'updated';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly view: WorkSessionLiveView;
    }
  | {
      readonly kind: 'tasks_updated';
      readonly workSessionId: string;
      readonly sessionCode: string;
    }
  | { readonly kind: 'task_finished'; readonly event: SingleTaskFinishedEvent }
  | { readonly kind: 'waiting'; readonly session: WorkSession; readonly reason?: string }
  | { readonly kind: 'cancelled'; readonly workSessionId: string; readonly sessionCode: string }
  | {
      readonly kind: 'commands_updated';
      readonly workSessionId: string;
      readonly commands: readonly HarnessSlashCommand[];
    }
  | {
      readonly kind: 'permission_resolved';
      readonly workSessionId: string;
      readonly sessionCode: string;
      readonly requestId: string;
      readonly outcome: 'allow' | 'deny';
      readonly reason?: string;
    }
  | { readonly kind: 'finished'; readonly event: WorkSessionFinishedEvent };

export interface SessionMcpBridgePayload {
  readonly mcpServers?: readonly unknown[];
  readonly extraEnvOverrides?: Readonly<Record<string, string>>;
}

export interface DispatchWorkSessionTurnOptions {
  readonly sessionRef?: string;
  readonly domainSlug?: string;
  readonly title?: string;
  readonly autoTitle?: boolean;
  readonly goal?: string;
  readonly cwd?: string;
  readonly useWorktree?: boolean;
  /** Forces on-demand worktree creation (e.g. Main pre-write auto-offload). */
  readonly requireWorktree?: boolean;
  readonly baseRef?: string;
  readonly preset?: WorkSessionPreset;
  readonly complexity?: TaskComplexity;
  readonly style?: SessionStyle;
  readonly policy?: WorkSessionPolicyPatch;
  readonly autoCreated?: boolean;
  readonly routeReason?: string;
  readonly originSessionId?: string;
  readonly input: string;
  readonly displayInput?: string;
  readonly attachedFiles?: readonly string[];
  readonly activatedSkills?: readonly string[];
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  /** Marks reasoningEffort as an explicit focused-session override (e.g. `$think` inside a WorkSession). */
  readonly explicitReasoningEffort?: boolean;
  readonly outputMode?: OutputMode;
  readonly injectWorkspaceContext?: boolean;
  readonly systemPromptOverride?: string;
  readonly processControl?: OrcProcessControlPort;
  readonly buildMcpBridge?: (
    session: WorkSession,
  ) => SessionMcpBridgePayload | undefined | Promise<SessionMcpBridgePayload | undefined>;
  readonly onAskPermission?: (session: WorkSession) => InteractivePermissionPrompt | undefined;
  readonly emitHandoff?: boolean;
  readonly skipUserMessagePersist?: boolean;
  readonly explicitConfirmationMeta?: ExplicitConfirmationMeta;
}

export interface DispatchWorkSessionRunTasksOptions {
  readonly sessionRef: string;
  readonly concurrency?: number;
  readonly continueOnError?: boolean;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly explicitReasoningEffort?: boolean;
  readonly enterWaiting?: boolean;
  readonly agentLabel?: string;
  readonly originSessionId?: string;
  readonly onAskPermission?: (session: WorkSession) => InteractivePermissionPrompt | undefined;
  readonly emitHandoff?: boolean;
}

export interface DispatchSingleTaskOptions {
  readonly sessionRef: string;
  readonly taskRef: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly onAskPermission?: (session: WorkSession) => InteractivePermissionPrompt | undefined;
  readonly callbacks?: TaskRunCallbacks;
}

export interface SingleTaskHandle {
  readonly session: WorkSession;
  readonly task: SessionTask;
  readonly alreadyRunning: boolean;
  readonly promise: Promise<SingleTaskFinishedEvent>;
}

export interface DispatchWorkSessionResumeOptions {
  readonly sessionRef: string;
  readonly userNote?: string;
  readonly resetFailed?: boolean;
  readonly concurrency?: number;
  readonly originSessionId?: string;
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly explicitReasoningEffort?: boolean;
  readonly outputMode?: OutputMode;
  readonly processControl?: OrcProcessControlPort;
  readonly buildMcpBridge?: (
    session: WorkSession,
  ) => SessionMcpBridgePayload | undefined | Promise<SessionMcpBridgePayload | undefined>;
  readonly onAskPermission?: (session: WorkSession) => InteractivePermissionPrompt | undefined;
  readonly emitHandoff?: boolean;
}

export interface ApprovePlanAndContinueOptions {
  readonly sessionRef: string;
  readonly version?: number;
  readonly userNote?: string;
  readonly originSessionId?: string;
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly explicitReasoningEffort?: boolean;
  readonly outputMode?: OutputMode;
  readonly processControl?: OrcProcessControlPort;
  readonly buildMcpBridge?: (
    session: WorkSession,
  ) => SessionMcpBridgePayload | undefined | Promise<SessionMcpBridgePayload | undefined>;
  readonly onAskPermission?: (session: WorkSession) => InteractivePermissionPrompt | undefined;
  readonly emitHandoff?: boolean;
}

export interface WorkSessionHandle {
  readonly session: WorkSession;
  readonly queued: boolean;
  readonly promise: Promise<WorkSessionFinishedEvent>;
}

interface QueuedFollowUp {
  readonly input: string;
  readonly displayInput?: string;
  readonly options: DispatchWorkSessionTurnOptions;
}

interface ActiveRun {
  readonly workSessionId: string;
  readonly leaseToken: string;
  readonly heartbeatTimer: ReturnType<typeof setInterval>;
  readonly controller: AbortController;
  readonly followUpQueue: QueuedFollowUp[];
  readonly view: WorkSessionLiveView;
  readonly toolById: Map<string, WorkSessionLiveTool>;
  readonly promise: Promise<WorkSessionFinishedEvent>;
  lastHealthInspectAt: number;
  healthInspecting: boolean;
  suppressedByAbort: boolean;
  suppressedByCancel: boolean;
  suppressedByPause: boolean;
  turnSeq: number;
  notifyFollowUp: (() => void) | undefined;
}

/**
 * Unified concurrent background execution pool for Layer 2 (`WorkSession`).
 * Replaces both legacy `BackgroundTaskService` and `SessionRunnerService`.
 * Concurrency limiting for ACP agents is delegated exclusively to `HarnixBridge`.
 */
interface ActiveSingleTaskRun {
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly taskId: string;
  readonly controller: AbortController;
  readonly promise: Promise<SingleTaskFinishedEvent>;
}

export class WorkSessionRunner {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly activeSingleTasks = new Map<string, ActiveSingleTaskRun>();
  private readonly settlingPromises = new Set<Promise<unknown>>();
  private readonly listeners = new Set<(event: WorkSessionRunnerEvent) => void>();
  private workSessionServiceUnsubscribe: (() => void) | undefined;
  private defaultMcpBridgeProvider:
    | ((
        session: WorkSession,
      ) => SessionMcpBridgePayload | undefined | Promise<SessionMcpBridgePayload | undefined>)
    | undefined;
  private defaultAskPermissionProvider:
    | ((session: WorkSession) => InteractivePermissionPrompt | undefined)
    | undefined;
  private closed = false;
  private readonly healthInspectCooldownMs: number;
  private readonly instanceToken: string;
  private readonly staleLeaseTtlMs: number;
  private readonly worktrees: WorktreeService | undefined;
  private readonly issueLog: IssueLogService | undefined;
  private readonly roles: RoleService | undefined;
  private readonly turnDangerGrants: TurnDangerGrantStore;
  private readonly deliveryActions: DeliveryActionRegistry | undefined;
  private readonly milestoneSwitchStateBySession = new Map<
    string,
    Map<string, MilestoneSwitchRecord>
  >();
  private readonly pendingAutoWrapSessionIds = new Set<string>();
  private readonly rememberedRepoRootsBySession = new Map<string, Set<string>>();
  private readonly knowledgeRetrieval: KnowledgeRetrievalService | undefined;
  private readonly efficiencyFlags: EfficiencyFlags;
  private readonly envOverride: Readonly<Record<string, string | undefined>> | undefined;
  private readonly preflightTimeoutMs: number;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    private readonly chat: ChatService,
    private readonly workSessions: WorkSessionService,
    private readonly checkpoints: CheckpointService,
    private readonly sessionTasks: SessionTaskService,
    private readonly delegations: DelegationService,
    private readonly handoffs: SessionHandoffService,
    private readonly healthObserver?: TaskHealthObserver,
    options: WorkSessionRunnerOptions = {},
  ) {
    this.healthInspectCooldownMs =
      options.healthInspectCooldownMs ?? DEFAULT_HEALTH_INSPECT_COOLDOWN_MS;
    this.instanceToken =
      options.instanceToken ?? `inst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.staleLeaseTtlMs = options.staleLeaseTtlMs ?? LEASE_STALE_TTL_MS;
    this.worktrees = options.worktrees;
    this.issueLog = options.issueLog;
    this.roles = options.roles;
    this.turnDangerGrants = options.turnDangerGrants ?? new TurnDangerGrantStore();
    this.deliveryActions = options.deliveryActions;
    this.knowledgeRetrieval = options.knowledgeRetrieval;
    this.efficiencyFlags = options.efficiencyFlags ?? DEFAULT_EFFICIENCY_FLAGS;
    this.envOverride = options.env;
    this.preflightTimeoutMs =
      options.preflightTimeoutMs !== undefined
        ? Math.max(10, Math.trunc(options.preflightTimeoutMs))
        : DEFAULT_SHORT_TASK_PREFLIGHT_TIMEOUT_MS;
    this.workSessionServiceUnsubscribe = this.workSessions.subscribe((ev) => {
      if (this.closed || ev.kind !== 'title_updated') return;
      const run = this.activeRuns.get(ev.session.id);
      if (!run) return;
      (run.view as { sessionTitle: string }).sessionTitle = ev.session.title;
      this.emit({
        kind: 'updated',
        workSessionId: ev.session.id,
        sessionCode: ev.session.code,
        view: this.snapshotView(run),
      });
    });
  }

  isStablePromptPrefixEnabled(): boolean {
    return resolveStablePromptPrefixEnabled(
      this.envOverride ? { env: this.envOverride } : undefined,
    );
  }

  isShortTaskFastPathEnabled(): boolean {
    return resolveShortTaskFastPathEnabled(
      this.envOverride ? { env: this.envOverride } : undefined,
    );
  }

  subscribe(listener: (event: WorkSessionRunnerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getTurnDangerGrants(): TurnDangerGrantStore {
    return this.turnDangerGrants;
  }

  hasPendingAutoWrap(workSessionId: string): boolean {
    return this.pendingAutoWrapSessionIds.has(workSessionId);
  }

  markPendingAutoWrap(workSessionId: string): void {
    this.pendingAutoWrapSessionIds.add(workSessionId);
  }

  consumePendingAutoWrap(workSessionId: string): boolean {
    return this.pendingAutoWrapSessionIds.delete(workSessionId);
  }

  clearPendingAutoWrap(workSessionId: string): void {
    this.pendingAutoWrapSessionIds.delete(workSessionId);
  }

  /**
   * Registers process-level fallback MCP bridge & permission prompt providers (set by TUI/REPL
   * once OrcIpcServer starts) so sessions dispatched via MCP tools like `session_dispatch`
   * automatically inherit scoped MCP access and interactive approvals.
   */
  setDefaultRuntimeProviders(providers: {
    readonly buildMcpBridge?: (
    session: WorkSession,
  ) => SessionMcpBridgePayload | undefined | Promise<SessionMcpBridgePayload | undefined>;
    readonly onAskPermission?: (session: WorkSession) => InteractivePermissionPrompt | undefined;
  }): void {
    this.defaultMcpBridgeProvider = providers.buildMcpBridge;
    this.defaultAskPermissionProvider = providers.onAskPermission;
  }

  private emit(event: WorkSessionRunnerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener failures must never disrupt background execution
      }
    }
  }

  private snapshotView(run: ActiveRun): WorkSessionLiveView {
    return {
      ...run.view,
      queuedFollowUps: run.followUpQueue.map((q) => q.displayInput ?? q.input),
      // Preserve live stream object identity for MessageFeedComponent reference binding
      stream: run.view.stream,
    };
  }

  getActiveSessionIds(): string[] {
    return [...this.activeRuns.keys()];
  }

  isRunning(workSessionId: string): boolean {
    return this.activeRuns.has(workSessionId);
  }

  getRunningCount(): number {
    return this.activeRuns.size;
  }

  getRunningSingleTaskCount(): number {
    return this.activeSingleTasks.size;
  }

  isSingleTaskRunning(taskId: string): boolean {
    return this.activeSingleTasks.has(taskId);
  }

  hasRunningSingleTaskForWorkSession(workSessionId: string): boolean {
    for (const run of this.activeSingleTasks.values()) {
      if (run.workSessionId === workSessionId) return true;
    }
    return false;
  }

  cancelSingleTasksForWorkSession(workSessionId: string, reason = 'Work session interrupted'): number {
    let cancelled = 0;
    for (const [taskId, run] of [...this.activeSingleTasks.entries()]) {
      if (run.workSessionId !== workSessionId) continue;
      this.activeSingleTasks.delete(taskId);
      run.controller.abort(new Error(reason));
      cancelled += 1;
    }
    return cancelled;
  }

  getLiveView(workSessionId: string): WorkSessionLiveView | undefined {
    const run = this.activeRuns.get(workSessionId);
    return run ? this.snapshotView(run) : undefined;
  }

  listRunningViews(): WorkSessionLiveView[] {
    return [...this.activeRuns.values()].map((r) => this.snapshotView(r));
  }

  /**
   * Pops the most recently queued follow-up message (LIFO) for a running work session
   * without interrupting or pausing the active run.
   */
  popQueuedFollowUp(workSessionId: string): string | undefined {
    const run = this.activeRuns.get(workSessionId);
    if (!run || run.followUpQueue.length === 0) return undefined;
    const item = run.followUpQueue.pop()!;
    this.emit({
      kind: 'updated',
      workSessionId: run.workSessionId,
      sessionCode: run.view.sessionCode,
      view: this.snapshotView(run),
    });
    return item.displayInput ?? item.input;
  }

  setWaitingApproval(workSessionId: string, waiting: boolean): void {
    const run = this.activeRuns.get(workSessionId);
    if (!run || run.view.waitingApproval === waiting) return;
    (run.view as { waitingApproval: boolean }).waitingApproval = waiting;
    this.emit({
      kind: 'updated',
      workSessionId: run.workSessionId,
      sessionCode: run.view.sessionCode,
      view: this.snapshotView(run),
    });
  }

  private acquireLease(session: WorkSession): {
    readonly token: string;
    readonly timer: ReturnType<typeof setInterval>;
  } {
    const token = `${this.instanceToken}:${crypto.randomUUID().slice(0, 8)}`;
    const res = this.store.acquireWorkSessionLease(
      session.id,
      process.pid,
      token,
      this.staleLeaseTtlMs,
    );
    if (!res.acquired) {
      throw new WorkSessionLeaseConflictError({
        workSessionId: session.id,
        sessionCode: session.code,
        ...(res.holderPid !== undefined ? { holderPid: res.holderPid } : {}),
        ...(res.holderToken ? { holderToken: res.holderToken } : {}),
        ...(res.heartbeatAt ? { heartbeatAt: res.heartbeatAt } : {}),
      });
    }
    const timer = setInterval(() => {
      try {
        this.store.heartbeatWorkSessionLease(session.id, token);
      } catch {
        // Ignore shutdown errors
      }
    }, LEASE_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    return { token, timer };
  }

  private closeWorkSessionAcpConnections(session: WorkSession): void {
    if (typeof this.bridge?.closeSession !== 'function') return;
    const ids = new Set<string>([session.transcriptSessionId]);
    for (const task of this.store.listSessionTasks('work_session', session.id)) {
      if (task.workerSessionId) {
        ids.add(task.workerSessionId);
      }
    }
    for (const id of ids) {
      try {
        void Promise.resolve(this.bridge.closeSession(id)).catch(() => {});
      } catch {
        // Ignore bridge close errors during terminal cleanup
      }
    }
  }

  private releaseLease(run: ActiveRun): void {
    clearInterval(run.heartbeatTimer);
    try {
      this.store.releaseWorkSessionLease(run.workSessionId, run.leaseToken);
    } catch {
      // Ignore shutdown release errors
    }
  }

  private applyHarnessEvent(
    run: ActiveRun,
    event: HarnessEvent,
    options?: { readonly isChildTask?: boolean },
  ): Promise<void> | void {
    const view = run.view as {
      lastActivityAt: number;
      activeToolName?: string;
      suspectedStuck: boolean;
      lastLiveness?: HarnessLivenessInfo;
      healthAssessment?: TaskStuckAssessment;
    };
    const stream = run.view.stream;
    view.lastActivityAt = Date.now();

    if (event.type === 'text.delta') {
      stream.text += event.text;
      view.suspectedStuck = false;
      stream.suspectedStuck = false;
      stream.livenessNote = undefined;
      delete view.healthAssessment;
      run.lastHealthInspectAt = 0;
      this.emit({
        kind: 'stream_delta',
        workSessionId: run.workSessionId,
        sessionCode: run.view.sessionCode,
        view: this.snapshotView(run),
      });
      return;
    }

    if (event.type === 'thought.delta') {
      stream.thinking += event.text;
      view.suspectedStuck = false;
      stream.suspectedStuck = false;
      stream.livenessNote = undefined;
      delete view.healthAssessment;
      run.lastHealthInspectAt = 0;
      this.emit({
        kind: 'stream_delta',
        workSessionId: run.workSessionId,
        sessionCode: run.view.sessionCode,
        view: this.snapshotView(run),
      });
      return;
    }

    if (event.type === 'tool.started') {
      const tool: WorkSessionLiveTool = {
        id: event.toolCallId,
        name: event.toolName,
        ...(event.title ? { title: event.title } : {}),
        ...(event.input !== undefined ? { input: event.input } : {}),
        status: 'running',
        startedAt: Date.now(),
      };
      run.toolById.set(event.toolCallId, tool);
      stream.tools.push(tool);
      view.activeToolName = event.title ? `${event.toolName}(${event.title})` : event.toolName;
      view.suspectedStuck = false;
      stream.suspectedStuck = false;
      stream.livenessNote = undefined;
      delete view.healthAssessment;
      run.lastHealthInspectAt = 0;
    } else if (event.type === 'tool.updated') {
      const tool = run.toolById.get(event.toolCallId);
      if (tool) {
        if (event.title) tool.title = event.title;
        if (event.output !== undefined) {
          const outText =
            typeof event.output === 'string' ? event.output : JSON.stringify(event.output);
          if (outText) {
            tool.output = `${tool.output ?? ''}${outText}`.slice(-1200);
          }
        }
      }
    } else if (event.type === 'permission.resolved') {
      if (event.decision.outcome === 'deny') {
        const matched =
          run.toolById.get(event.requestId) ??
          [...run.toolById.values()].reverse().find((t) => t.status === 'running' || !t.deniedReason);
        if (matched) {
          matched.deniedReason = event.decision.reason ?? 'denied';
          matched.status = 'error';
        }
      }
      this.emit({
        kind: 'permission_resolved',
        workSessionId: run.workSessionId,
        sessionCode: run.view.sessionCode,
        requestId: event.requestId,
        outcome: event.decision.outcome === 'deny' ? 'deny' : 'allow',
        ...(event.decision.reason ? { reason: event.decision.reason } : {}),
      });
    } else if (event.type === 'tool.completed') {
      const tool = run.toolById.get(event.toolCallId);
      if (tool) {
        tool.status = event.isError ? 'error' : 'ok';
        tool.durationMs = Date.now() - tool.startedAt;
        if (event.content) {
          tool.output = formatToolCompletedOutput(event.content, {
            isError: event.isError,
            toolName: tool.name,
          });
        }
      }
      const stillRunning = [...run.toolById.values()].filter((t) => t.status === 'running');
      const tail = stillRunning[stillRunning.length - 1];
      if (tail) {
        view.activeToolName = tail.title ? `${tail.name}(${tail.title})` : tail.name;
      } else {
        delete view.activeToolName;
      }
    } else if (event.type === 'usage.updated') {
      if (options?.isChildTask) {
        return;
      }
      applyUsageToLiveStream(stream, event.usage);
    } else if (event.type === 'plan.updated') {
      stream.planEntries = event.entries;
    } else if (event.type === 'agent.commands_updated') {
      this.emit({
        kind: 'commands_updated',
        workSessionId: run.workSessionId,
        commands: event.commands,
      });
      return;
    } else if (event.type === 'agent.liveness') {
      view.lastLiveness = event.liveness;
      const suspicious =
        event.liveness.status === 'suspected_stuck' ||
        Boolean(event.liveness.waitingForInput) ||
        (!event.liveness.processAlive && event.liveness.silentMs > 15_000);
      if (suspicious) {
        this.emit({
          kind: 'updated',
          workSessionId: run.workSessionId,
          sessionCode: run.view.sessionCode,
          view: this.snapshotView(run),
        });
        return this.maybeInspectHealth(run, event.liveness);
      } else if (view.healthAssessment?.verdict !== 'waiting_input') {
        view.suspectedStuck = false;
        stream.suspectedStuck = false;
        stream.livenessNote = undefined;
      }
    }

    this.emit({
      kind: 'updated',
      workSessionId: run.workSessionId,
      sessionCode: run.view.sessionCode,
      view: this.snapshotView(run),
    });
  }

  private async maybeInspectHealth(
    run: ActiveRun,
    liveness: HarnessLivenessInfo,
  ): Promise<void> {
    const now = Date.now();
    if (run.healthInspecting || now - run.lastHealthInspectAt < this.healthInspectCooldownMs) {
      return;
    }
    const ws = this.store.getWorkSessionById(run.workSessionId);
    if (!ws) return;

    run.healthInspecting = true;
    run.lastHealthInspectAt = now;
    try {
      const runningTool = [...run.toolById.values()].find((t) => t.status === 'running');
      const toToolSnap = (t: WorkSessionLiveTool): TaskHealthToolSnapshot => ({
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        ...(t.output ? { outputTail: t.output.slice(-300) } : {}),
        status: t.status,
        ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
      });
      const snapshot: TaskHealthSnapshot = {
        workSessionId: ws.id,
        sessionCode: ws.code,
        sessionTitle: ws.title,
        cwd: ws.cwd,
        domainId: ws.domainId,
        startedAt: run.view.startedAt,
        elapsedMs: now - run.view.startedAt,
        liveness,
        ...(runningTool ? { activeTool: toToolSnap(runningTool) } : {}),
        recentTools: run.view.stream.tools.slice(-8).map(toToolSnap),
        ...(run.view.stream.text ? { partialTextTail: run.view.stream.text.slice(-400) } : {}),
        ...(run.view.stream.thinking
          ? { partialThinkingTail: run.view.stream.thinking.slice(-400) }
          : {}),
      };
      const verdict = this.healthObserver
        ? await this.healthObserver.inspect(snapshot, run.controller.signal)
        : assessTaskHealthHeuristic(snapshot);
      if (this.activeRuns.get(run.workSessionId) !== run) return;
      (run.view as { healthAssessment?: TaskStuckAssessment }).healthAssessment = verdict;
      const stuck = verdict.verdict !== 'working';
      (run.view as { suspectedStuck: boolean }).suspectedStuck = stuck;
      run.view.stream.suspectedStuck = stuck;
      run.view.stream.livenessNote = stuck
        ? `${verdict.reason}（${verdict.suggestion}）`
        : `观察正常：${verdict.reason}`;
      this.emit({
        kind: 'updated',
        workSessionId: run.workSessionId,
        sessionCode: run.view.sessionCode,
        view: this.snapshotView(run),
      });
    } catch {
      // Health inspection is purely advisory
    } finally {
      run.healthInspecting = false;
    }
  }

  private async collectGitDelivery(
    session: WorkSession,
    runId: string | undefined,
    tools: readonly WorkSessionLiveTool[],
  ): Promise<{
    readonly gitDelivery?: GitDeliverySnapshot;
    readonly touchedPaths: readonly string[];
  }> {
    try {
      const toolPaths = extractTouchedPathsFromTools(tools, session.cwd);
      const eventPaths = runId
        ? extractTouchedPathsFromRunEvents(this.store.listRunEvents(runId), session.cwd)
        : [];
      const taskArtifacts = sanitizeArtifacts(
        this.store
          .listSessionTasks('work_session', session.id)
          .flatMap((t) => t.artifacts),
      );
      const merged = sanitizeArtifacts([...toolPaths, ...eventPaths, ...taskArtifacts], {
        maxItemLength: 512,
      });
      const remembered = [...(this.rememberedRepoRootsBySession.get(session.id) ?? [])];
      const extraRepoRoots = [
        ...(session.worktree?.status === 'active' ? [session.worktree.worktreePath] : []),
        ...remembered,
      ];
      if (merged.length === 0 && extraRepoRoots.length === 0) {
        return { touchedPaths: merged };
      }
      const gitDelivery = await inspectGitDeliveryState({
        cwd: session.cwd,
        touchedPaths: merged,
        ...(extraRepoRoots.length > 0 ? { extraRepoRoots } : {}),
      });
      // Preserve common repository roots of active linked worktrees before later cleanup removes them
      if (gitDelivery.repos.length > 0) {
        let bucket = this.rememberedRepoRootsBySession.get(session.id);
        if (!bucket) {
          bucket = new Set<string>();
          this.rememberedRepoRootsBySession.set(session.id, bucket);
        }
        for (const repo of gitDelivery.repos) {
          if (repo.commonRepoRoot) {
            bucket.add(repo.commonRepoRoot);
          } else if (repo.touchedInRepo.length > 0) {
            bucket.add(repo.repoRoot);
          }
        }
      }
      return { gitDelivery, touchedPaths: merged };
    } catch {
      return { touchedPaths: [] };
    }
  }

  dispatchTurn(options: DispatchWorkSessionTurnOptions): WorkSessionHandle {
    let session: WorkSession;
    if (options.sessionRef) {
      session = this.workSessions.getWorkSession(options.sessionRef);
      if (session.archivedAt) {
        session = this.workSessions.unarchiveWorkSession(session.id, {
          reason: 'Auto-unarchived on follow-up turn',
          actor: 'system',
        });
      }
      const turnDetail = (options.displayInput ?? options.input).trim();
      this.handoffs.dismissForSession(session.id, {
        kind: 'reply',
        label: '回复续跑',
        ...(turnDetail ? { detail: turnDetail } : {}),
      });
    } else {
      const explicitTitle = options.title?.trim();
      session = this.workSessions.createWorkSession({
        ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
        ...(explicitTitle ? { title: explicitTitle } : {}),
        ...(options.autoTitle !== undefined ? { autoTitle: options.autoTitle } : {}),
        goal: options.goal?.trim() || options.input.trim(),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.useWorktree !== undefined ? { useWorktree: options.useWorktree } : {}),
        ...(options.preset ? { preset: options.preset } : {}),
        ...(options.complexity ? { complexity: options.complexity } : {}),
        ...(options.style ? { style: options.style } : {}),
        ...(options.policy ? { policy: options.policy } : {}),
        ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
        ...(options.autoCreated !== undefined ? { autoCreated: options.autoCreated } : {}),
        ...(options.routeReason ? { routeReason: options.routeReason } : {}),
        ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
        ...(options.overrideBinding ? { binding: options.overrideBinding } : {}),
      });
    }

    const existing = this.activeRuns.get(session.id);
    if (existing) {
      existing.followUpQueue.push({
        input: options.input,
        ...(options.displayInput ? { displayInput: options.displayInput } : {}),
        options,
      });
      existing.notifyFollowUp?.();
      this.emit({
        kind: 'updated',
        workSessionId: session.id,
        sessionCode: session.code,
        view: this.snapshotView(existing),
      });
      return { session, queued: true, promise: existing.promise };
    }

    const lease = this.acquireLease(session);
    const controller = new AbortController();
    const now = Date.now();
    const turnDomainForLabel = this.store.getDomainById(session.domainId)!;
    const layer2RoleIdForLabel = session.policy.preset === 'quick' ? 'helper' : 'orchestrator';
    const layer2StickyOrConfiguredBinding = !options.overrideBinding
      ? (session.roleFailoverState?.[layer2RoleIdForLabel]?.activeBinding ??
          this.roles?.getRoleBinding(layer2RoleIdForLabel))
      : undefined;
    let agentLabel = options.agentLabel;
    if (!agentLabel) {
      try {
        agentLabel = this.agents.resolveBinding({
          domain: turnDomainForLabel,
          ...(layer2StickyOrConfiguredBinding
            ? { sessionBinding: layer2StickyOrConfiguredBinding }
            : {}),
          ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
        }).agentRef;
      } catch {
        agentLabel = layer2StickyOrConfiguredBinding
          ? formatBinding(layer2StickyOrConfiguredBinding)
          : layer2RoleIdForLabel;
      }
    }

    const liveView: WorkSessionLiveView = {
      workSessionId: session.id,
      sessionCode: session.code,
      sessionTitle: session.title,
      transcriptSessionId: session.transcriptSessionId,
      mode: 'turn',
      userInput: options.displayInput ?? options.input,
      ...(options.activatedSkills ? { activatedSkills: options.activatedSkills } : {}),
      ...(options.attachedFiles ? { attachedFiles: options.attachedFiles } : {}),
      startedAt: now,
      lastActivityAt: now,
      waitingApproval: false,
      distilling: false,
      suspectedStuck: false,
      queuedFollowUps: [],
      stream: {
        agentLabel,
        thinking: '',
        text: '',
        tools: [],
        planEntries: [],
        warnings: [],
        status: 'streaming',
      },
    };

    let resolvePromise!: (ev: WorkSessionFinishedEvent) => void;
    const promise = new Promise<WorkSessionFinishedEvent>((resolve) => {
      resolvePromise = resolve;
    });

    const run: ActiveRun = {
      workSessionId: session.id,
      leaseToken: lease.token,
      heartbeatTimer: lease.timer,
      controller,
      followUpQueue: [],
      view: liveView,
      toolById: new Map(),
      promise,
      lastHealthInspectAt: 0,
      healthInspecting: false,
      suppressedByAbort: false,
      suppressedByCancel: false,
      suppressedByPause: false,
      turnSeq: 0,
      notifyFollowUp: undefined,
    };

    this.activeRuns.set(session.id, run);
    this.trackSettlingPromise(promise);
    this.emit({ kind: 'started', session, view: this.snapshotView(run) });

    void this.executeTurnLoop(run, session, options).then((finished) => {
      resolvePromise(finished);
    });

    return { session, queued: false, promise };
  }

  private trackSettlingPromise(promise: Promise<unknown>): void {
    this.settlingPromises.add(promise);
    void promise.finally(() => {
      this.settlingPromises.delete(promise);
    });
  }

  private resolveWorkSessionCallerReasoningEffort(
    session: WorkSession,
    options: {
      readonly overrideBinding?: AgentBinding;
      readonly reasoningEffort?: ReasoningEffort;
      readonly explicitReasoningEffort?: boolean;
    },
  ): {
    readonly reasoningEffort?: ReasoningEffort;
    readonly explicitReasoningEffort?: boolean;
  } {
    if (options.overrideBinding?.reasoningEffort) {
      return {
        reasoningEffort: options.overrideBinding.reasoningEffort,
        explicitReasoningEffort: true,
      };
    }
    if (options.explicitReasoningEffort && options.reasoningEffort) {
      return {
        reasoningEffort: options.reasoningEffort,
        explicitReasoningEffort: true,
      };
    }
    if (session.policy.preset === 'quick' && !options.overrideBinding) {
      return {};
    }
    const transcriptBindingEffort = this.store.getSession(
      session.transcriptSessionId,
    )?.binding?.reasoningEffort;
    if (transcriptBindingEffort) {
      return {};
    }
    const roleId = session.policy.preset === 'quick' ? 'helper' : 'orchestrator';
    const activeLayer2Binding =
      session.roleFailoverState?.[roleId]?.activeBinding ?? this.roles?.getRoleBinding(roleId);
    if (activeLayer2Binding?.reasoningEffort) {
      return {};
    }
    return options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {};
  }

  private resolveTaskCallerReasoningEffort(
    task: SessionTask,
    reasoningEffort?: ReasoningEffort,
  ): ReasoningEffort | undefined {
    if (!reasoningEffort) return undefined;
    if (task.binding?.reasoningEffort) return undefined;
    if (task.roleId && this.roles?.getRoleBinding(task.roleId)?.reasoningEffort) {
      return undefined;
    }
    return reasoningEffort;
  }

  private async executeTurnLoop(
    run: ActiveRun,
    initialSession: WorkSession,
    initialOptions: DispatchWorkSessionTurnOptions,
  ): Promise<WorkSessionFinishedEvent> {
    let currentSession = initialSession;
    let currentOptions = initialOptions;
    let turnStartedAt = run.view.startedAt;
    let lastOutcome: 'completed' | 'cancelled' | 'failed' = 'completed';
    let lastReplyText = '';
    let lastError: string | undefined;
    let lastErrorObj: unknown;
    let lastRunId: string | undefined;
    let lastDenied: readonly DeniedPermissionRecord[] | undefined;

    try {
      // Turn 1 preflight: on-demand worktree provisioning + optional knowledge retrieval.
      // Under D7 (ORC_EXP_SHORT_TASK_FASTPATH), run independent read-only KB retrieval in parallel
      // with worktree setup under a tight timeout budget so slow optional lookups never stall Turn 1.
      const sessionDomainSlug = this.store
        .getDomainById(currentSession.domainId)
        ?.slug?.trim()
        .toLowerCase();
      const existingSnap = currentSession.knowledgeRetrieval;
      const existingSnapDomainSlug = existingSnap?.domainSlug?.trim().toLowerCase();
      const hasTrustedExistingSnapshot = Boolean(
        existingSnap && (!existingSnapDomainSlug || existingSnapDomainSlug === sessionDomainSlug),
      );
      const shouldRunWorktreePreflight = Boolean(this.worktrees && !currentSession.worktree);
      const shouldRunKnowledgePreflight = Boolean(
        this.knowledgeRetrieval &&
          !hasTrustedExistingSnapshot &&
          !run.controller.signal.aborted &&
          !this.store
            .listMessages(currentSession.transcriptSessionId)
            .some((m) => m.role === 'assistant' && m.content.trim().length > 0),
      );
      const preflightDomainSlug = shouldRunKnowledgePreflight
        ? (this.store.getDomainById(currentSession.domainId)?.slug ?? this.domains.getActive().slug)
        : undefined;
      const normalizedTargetDomainSlug =
        sessionDomainSlug ?? preflightDomainSlug?.trim().toLowerCase();

      const runWorktreePreflight = async () => {
        if (!shouldRunWorktreePreflight || !this.worktrees) return undefined;
        return this.worktrees
          .ensureSessionWorktree(currentSession.id, {
            ...(currentOptions.useWorktree !== undefined
              ? { useWorktree: currentOptions.useWorktree }
              : {}),
            ...(currentOptions.requireWorktree !== undefined
              ? { requireWorktree: currentOptions.requireWorktree }
              : {}),
            ...(currentOptions.baseRef ? { baseRef: currentOptions.baseRef } : {}),
          })
          .catch(() => undefined);
      };

      const runKnowledgePreflight = async (
        targetSession: WorkSession,
        timeoutBudgetMs?: number,
      ) => {
        if (!shouldRunKnowledgePreflight || !this.knowledgeRetrieval) return undefined;
        if (timeoutBudgetMs === undefined) {
          return this.knowledgeRetrieval
            .retrieveForWorkSession(targetSession, {
              ...(preflightDomainSlug ? { domainSlug: preflightDomainSlug } : {}),
              cwd: targetSession.cwd,
              input: currentOptions.input,
              signal: run.controller.signal,
            })
            .catch(() => undefined);
        }

        const kbController = new AbortController();
        const onParentAbort = () => kbController.abort(run.controller.signal.reason);
        if (run.controller.signal.aborted) {
          kbController.abort(run.controller.signal.reason);
          return undefined;
        }
        run.controller.signal.addEventListener('abort', onParentAbort, { once: true });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const kbPromise = this.knowledgeRetrieval
            .retrieveForWorkSession(targetSession, {
              ...(preflightDomainSlug ? { domainSlug: preflightDomainSlug } : {}),
              cwd: targetSession.cwd,
              input: currentOptions.input,
              signal: kbController.signal,
            })
            .catch(() => undefined);
          return await Promise.race([
            kbPromise,
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => {
                kbController.abort(new Error('D7 short-task preflight knowledge timeout'));
                resolve(undefined);
              }, timeoutBudgetMs);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          run.controller.signal.removeEventListener('abort', onParentAbort);
        }
      };

      let snapshot: Awaited<ReturnType<typeof runKnowledgePreflight>>;
      if (this.isShortTaskFastPathEnabled()) {
        const [wtRes, kbSnap] = await Promise.all([
          runWorktreePreflight(),
          runKnowledgePreflight(currentSession, this.preflightTimeoutMs),
        ]);
        if (wtRes?.session) currentSession = wtRes.session;
        snapshot = kbSnap;
      } else {
        const wtRes = await runWorktreePreflight();
        if (wtRes?.session) currentSession = wtRes.session;
        snapshot = await runKnowledgePreflight(currentSession);
      }

      if (shouldRunKnowledgePreflight) {
        const refreshedAfterRetrieval = this.store.getWorkSessionById(currentSession.id);
        if (refreshedAfterRetrieval) currentSession = refreshedAfterRetrieval;
        const snapshotDomainSlug = snapshot?.domainSlug?.trim().toLowerCase();
        if (
          snapshot &&
          (!snapshotDomainSlug || snapshotDomainSlug === normalizedTargetDomainSlug) &&
          (snapshot.wrapupHits.length > 0 ||
            snapshot.kbHits.length > 0 ||
            snapshot.warnings.length > 0)
        ) {
          const notes = run.view.stream.transitionNotes ?? [];
          notes.push({
            afterToolCount: run.view.stream.tools.length,
            message: formatKnowledgeRetrievalTransitionNote(snapshot),
          });
          run.view.stream.transitionNotes = notes;
          this.emit({
            kind: 'updated',
            workSessionId: run.workSessionId,
            sessionCode: run.view.sessionCode,
            view: this.snapshotView(run),
          });
        }
      }

      let isInternalYieldResume = false;
      while (true) {
        if (run.controller.signal.aborted) {
          lastOutcome = 'cancelled';
          break;
        }

        const fresh = this.store.getWorkSessionById(currentSession.id);
        if (!fresh) {
          lastOutcome = 'cancelled';
          break;
        }
        currentSession = fresh;
        const statusBeforeTurn = currentSession.status;
        run.turnSeq += 1;
        this.sessionTasks.setActiveRunnerTurn(currentSession.id, run.turnSeq);

        // Register single-turn temporary remote_publish grants strictly from server-frozen deliveryActionId
        // (never rebuilding scope from current HEAD on confirmation and never falling back to unscoped git_push!).
        this.turnDangerGrants.clearWorkSessionGrants(currentSession.id);
        let boundTurnGitPushScopes: GitPushScopeBinding[] = [];
        if (!isInternalYieldResume) {
          const confirmMeta = currentOptions.explicitConfirmationMeta;
          const confirmUserMessage = currentOptions.displayInput ?? currentOptions.input;
          const inferredGrants = inferTurnDangerGrantsFromUserConfirmation({
            ...(confirmMeta?.selectedActionLabel
              ? { selectedActionLabel: confirmMeta.selectedActionLabel }
              : {}),
            ...(confirmMeta?.selectedActionPrompt
              ? { selectedActionPrompt: confirmMeta.selectedActionPrompt }
              : {}),
            userMessage: confirmUserMessage,
            sessionStatus: statusBeforeTurn,
          });

          const hasExplicitQuickActionWithoutDeliveryId =
            !confirmMeta?.deliveryActionId?.trim() &&
            !confirmMeta?.isMultiActionSelection &&
            Boolean(
              confirmMeta?.selectedActionLabel?.trim() || confirmMeta?.selectedActionPrompt?.trim(),
            );
          const nonGitPushGrants = inferredGrants
            .map((g) => {
              if (!g.allowedMatchers.includes('git_push')) return g;
              if (!hasExplicitQuickActionWithoutDeliveryId) return undefined;
              const nonGitMatchers = g.allowedMatchers.filter((m) => m !== 'git_push');
              return nonGitMatchers.length > 0 ? { ...g, allowedMatchers: nonGitMatchers } : undefined;
            })
            .filter((g): g is NonNullable<typeof g> => g !== undefined);
          const requestedGitPush =
            Boolean(confirmMeta?.deliveryActionId?.trim()) ||
            inferredGrants.some((g) => g.allowedMatchers.includes('git_push'));

          const approvedGitPushGrants: Array<{
            readonly category: 'remote_publish';
            readonly allowedMatchers: readonly ('git_push')[];
            readonly maxUses: 1;
            readonly reason: string;
            readonly gitPushScope: GitPushScopeBinding;
          }> = [];

          if (requestedGitPush) {
            const actionId = confirmMeta?.deliveryActionId?.trim();
            if (confirmMeta?.isMultiActionSelection) {
              const reason =
                'Combined multi-action selection cannot authorize a scoped git push; select a single verified repository push action.';
              this.turnDangerGrants.blockRemotePublishForTurn(currentSession.id, {
                code: 'delivery_action_ref_required',
                reason,
              });
              this.turnDangerGrants.setGitPushScopeError(currentSession.id, reason);
              appendUniqueWarnings(run.view.stream.warnings, [reason]);
            } else if (!actionId || !this.deliveryActions) {
              const reason =
                'Managed git push confirmation requires a valid server-issued deliveryActionId from a fresh verified preview; refusing to fall back to unscoped git_push.';
              this.turnDangerGrants.blockRemotePublishForTurn(currentSession.id, {
                code: 'delivery_action_ref_required',
                reason,
              });
              this.turnDangerGrants.setGitPushScopeError(currentSession.id, reason);
              appendUniqueWarnings(run.view.stream.warnings, [reason]);
            } else {
              const consumed = this.deliveryActions.consumeAndValidate(actionId, {
                workSessionId: currentSession.id,
                processInstanceToken: this.instanceToken,
              });
              if (!consumed.ok) {
                this.turnDangerGrants.blockRemotePublishForTurn(currentSession.id, {
                  code: `delivery_action_${consumed.code}`,
                  reason: consumed.reason,
                });
                this.turnDangerGrants.setGitPushScopeError(currentSession.id, consumed.reason);
                appendUniqueWarnings(run.view.stream.warnings, [consumed.reason]);
              } else {
                const frozenScope = consumed.record.scope;
                const liveDriftError = await this.verifyFrozenDeliveryScopeBeforeGrant(
                  currentSession,
                  frozenScope,
                  consumed.record.verificationRecord,
                );
                if (liveDriftError) {
                  this.deliveryActions.recordExecutionOutcome(
                    consumed.executionId,
                    'aborted',
                    liveDriftError.reason,
                  );
                  this.turnDangerGrants.blockRemotePublishForTurn(currentSession.id, {
                    code: liveDriftError.code,
                    reason: liveDriftError.reason,
                  });
                  this.turnDangerGrants.setGitPushScopeError(
                    currentSession.id,
                    liveDriftError.reason,
                  );
                  appendUniqueWarnings(run.view.stream.warnings, [liveDriftError.reason]);
                } else {
                  const hintSelection = selectAuthorizedGitPushScopes({
                    candidates: [
                      {
                        scope: frozenScope,
                        aheadCount: Math.max(1, frozenScope.pendingCommitShas.length),
                      },
                    ],
                    confirmationTexts: [
                      confirmMeta?.selectedActionLabel,
                      confirmMeta?.selectedActionPrompt,
                      confirmUserMessage,
                    ],
                  });
                  if (!hintSelection.ok) {
                    this.deliveryActions.recordExecutionOutcome(
                      consumed.executionId,
                      'aborted',
                      hintSelection.reason,
                    );
                    this.turnDangerGrants.blockRemotePublishForTurn(currentSession.id, {
                      code: `push_scope_${hintSelection.code}`,
                      reason: hintSelection.reason,
                    });
                    this.turnDangerGrants.setGitPushScopeError(
                      currentSession.id,
                      hintSelection.reason,
                    );
                    appendUniqueWarnings(run.view.stream.warnings, [hintSelection.reason]);
                  } else {
                    const boundScope: GitPushScopeBinding = {
                      ...frozenScope,
                      deliveryActionId: consumed.record.actionId,
                      executionId: consumed.executionId,
                    };
                    boundTurnGitPushScopes = [boundScope];
                    approvedGitPushGrants.push({
                      category: 'remote_publish',
                      allowedMatchers: ['git_push'],
                      maxUses: 1,
                      reason: `frozen_delivery_action:${consumed.record.actionId}`,
                      gitPushScope: boundScope,
                    });
                  }
                }
              }
            }
          }

          const finalTurnGrants = [...approvedGitPushGrants, ...nonGitPushGrants];
          if (finalTurnGrants.length > 0) {
            this.turnDangerGrants.grantForTurn(currentSession.id, finalTurnGrants);
          }
          if (confirmMeta?.autoWrapAfterComplete === false) {
            this.pendingAutoWrapSessionIds.delete(currentSession.id);
          } else if (
            confirmMeta?.autoWrapAfterComplete === true ||
            ((statusBeforeTurn === 'waiting' ||
              Boolean(confirmMeta?.selectedActionLabel || confirmMeta?.selectedActionPrompt)) &&
              inferAutoWrapAfterComplete(confirmMeta, confirmUserMessage))
          ) {
            this.pendingAutoWrapSessionIds.add(currentSession.id);
          }
        }

        // Auto-complete $shape's 'align' preset step when Turn 2+ begins after user confirmation
        if (currentSession.policy.preset === 'shape') {
          const priorAssistant = this.store
            .listMessages(currentSession.transcriptSessionId)
            .some((m) => m.role === 'assistant' && m.content.trim().length > 0);
          if (priorAssistant) {
            currentSession =
              this.workSessions.syncWorkflowStepsOnShapeAligned(currentSession.id) ??
              currentSession;
          }
        }

        if (
          !isInternalYieldResume &&
          (currentSession.status === 'paused' ||
            currentSession.status === 'failed' ||
            currentSession.status === 'blocked')
        ) {
          this.sessionTasks.resetTasksForUserResume(currentSession.id, { resetFailed: true });
        }

        if (currentSession.status !== 'active' && canTransitionWorkSession(currentSession.status, 'active')) {
          currentSession = this.workSessions.transitionWorkSession(currentSession.id, 'active', {
            reason: 'Work session turn started',
            actor: 'agent',
          }).session;
        }

        const mcp =
          (await currentOptions.buildMcpBridge?.(currentSession)) ??
          (await this.defaultMcpBridgeProvider?.(currentSession));
        const onAskBase =
          currentOptions.onAskPermission?.(currentSession) ??
          this.defaultAskPermissionProvider?.(currentSession);
        const onAskPermission: InteractivePermissionPrompt | undefined = onAskBase
          ? (req, kind, meta) => {
              this.setWaitingApproval(currentSession.id, true);
              const pending = onAskBase(req, kind, meta);
              void pending.finally(() => {
                this.setWaitingApproval(currentSession.id, false);
              });
              return pending;
            }
          : undefined;

        let turnInput = currentOptions.input;
        let skipUserPersist = Boolean(currentOptions.skipUserMessagePersist);
        let recoveries = 0;
        let emptyBlockedReason: string | undefined;
        let emptyBlockedBlockers: string[] = [];
        let deferredEmptyDenialWarnings: string[] = [];

        const effectiveTurnEffort = this.resolveWorkSessionCallerReasoningEffort(
          currentSession,
          currentOptions,
        );
        const turnDomain = this.store.getDomainById(currentSession.domainId);
        const effectiveDomainPolicy = turnDomain
          ? this.domains.resolveEffectivePolicy(turnDomain)
          : undefined;

        try {
          while (true) {
            const layer2RoleId = currentSession.policy.preset === 'quick' ? 'helper' : 'orchestrator';
            const msgCountBeforeTurn = this.store.listMessages(
              currentSession.transcriptSessionId,
            ).length;
            let res: Awaited<ReturnType<ChatService['sendMessage']>>;
            try {
              res = await this.chat.sendMessage({
                sessionId: currentSession.transcriptSessionId,
                workSessionId: currentSession.id,
                sessionCode: currentSession.code,
                leaseToken: run.leaseToken,
                agentMode: 'work_session',
                turnDangerGrants: this.turnDangerGrants,
                resolveVerifiedCandidateSha: () =>
                  this.resolveSessionVerifiedCandidateSha(currentSession.id),
                input: turnInput,
                ...(currentOptions.displayInput && recoveries === 0
                  ? { displayInput: currentOptions.displayInput }
                  : {}),
                ...(currentOptions.overrideBinding
                  ? { overrideBinding: currentOptions.overrideBinding }
                  : {}),
                permissionMode: this.workSessions.resolvePermissionMode(
                  currentSession.id,
                  currentOptions.permissionMode,
                ),
                ...(effectiveDomainPolicy
                  ? { dangerGuard: effectiveDomainPolicy.safety.dangerGuard }
                  : {}),
                ...(effectiveTurnEffort.reasoningEffort
                  ? { reasoningEffort: effectiveTurnEffort.reasoningEffort }
                  : {}),
                ...(effectiveTurnEffort.explicitReasoningEffort
                  ? { explicitReasoningEffort: true }
                  : {}),
                ...(currentOptions.outputMode ? { outputMode: currentOptions.outputMode } : {}),
                ...(currentOptions.injectWorkspaceContext !== undefined
                  ? { injectWorkspaceContext: currentOptions.injectWorkspaceContext }
                  : {}),
                ...(currentOptions.systemPromptOverride
                  ? { systemPromptOverride: currentOptions.systemPromptOverride }
                  : {}),
                ...(currentOptions.processControl
                  ? { processControl: currentOptions.processControl }
                  : {}),
                ...(mcp?.mcpServers ? { mcpServers: mcp.mcpServers } : {}),
                ...(mcp?.extraEnvOverrides ? { extraEnvOverrides: mcp.extraEnvOverrides } : {}),
                skipUserMessagePersist: skipUserPersist,
                skipEmptyAssistantMessagePersist: true,
                signal: run.controller.signal,
                onEvent: (ev) => this.applyHarnessEvent(run, ev),
                ...(onAskPermission ? { onAskPermission } : {}),
              });
            } catch (turnErr) {
              const transcriptSession = this.store.getSession(currentSession.transcriptSessionId);
              const failoverReason =
                !currentOptions.overrideBinding &&
                !transcriptSession?.binding &&
                !run.controller.signal.aborted &&
                this.roles &&
                turnDomain
                  ? classifyRoleFailoverError(turnErr)
                  : undefined;
              if (failoverReason && this.roles && turnDomain) {
                const liveWs = this.store.getWorkSessionById(currentSession.id) ?? currentSession;
                const candidates = this.roles.getRoleCandidateBindings(layer2RoleId, turnDomain);
                const existingState = liveWs.roleFailoverState?.[layer2RoleId];
                const currentIdx = existingState
                  ? (() => {
                      const stickyId = this.roles.getCanonicalRoleBindingIdentity(
                        existingState.activeBinding,
                        turnDomain,
                      );
                      const matched = candidates.findIndex(
                        (c) =>
                          this.roles!.getCanonicalRoleBindingIdentity(c, turnDomain) === stickyId,
                      );
                      return matched >= 0 ? matched : 0;
                    })()
                  : 0;
                if (candidates.length > 1 && currentIdx + 1 < candidates.length) {
                  const errMsg = turnErr instanceof Error ? turnErr.message : String(turnErr);
                  const switched = this.workSessions.advanceRoleFailoverState(
                    liveWs.id,
                    layer2RoleId,
                    currentIdx,
                    candidates,
                    failoverReason,
                    errMsg,
                    {
                      getIdentity: (b) =>
                        this.roles!.getCanonicalRoleBindingIdentity(b, turnDomain),
                    },
                  );
                  currentSession = this.store.getWorkSessionById(liveWs.id) ?? liveWs;
                  run.view.stream.agentLabel = formatBinding(switched.toBinding);
                  skipUserPersist =
                    skipUserPersist ||
                    this.store.listMessages(currentSession.transcriptSessionId).length >
                      msgCountBeforeTurn;
                  this.issueLog?.recordRuntimeError({
                    level: 'warn',
                    source: 'chat',
                    code: 'ROLE_FAILOVER_SWITCHED',
                    message: `Layer 2 role @${layer2RoleId} failed over (${failoverReason}): ${formatBinding(switched.fromBinding)} -> ${formatBinding(switched.toBinding)}`,
                    domainSlug: turnDomain.slug,
                    workSessionId: currentSession.id,
                    workSessionCode: currentSession.code,
                    agentRef: formatBinding(switched.toBinding),
                    metadata: {
                      roleId: layer2RoleId,
                      reason: failoverReason,
                      fromBinding: formatBinding(switched.fromBinding),
                      toBinding: formatBinding(switched.toBinding),
                      error: errMsg,
                      switchedNow: switched.switchedNow,
                    },
                  });
                  this.emit({
                    kind: 'updated',
                    workSessionId: run.workSessionId,
                    sessionCode: run.view.sessionCode,
                    view: this.snapshotView(run),
                  });
                  continue;
                }
              }
              throw turnErr;
            }

            lastRunId = res.runId;
            lastReplyText = res.reply.content;
            if (!run.view.stream.text && res.reply.content) {
              run.view.stream.text = res.reply.content;
            }
            if (!run.view.stream.thinking && res.reply.thinking) {
              run.view.stream.thinking = res.reply.thinking;
            }
            if (res.deniedPermissions && res.deniedPermissions.length > 0) {
              lastDenied = res.deniedPermissions;
            }
            const emptyDenialWarnings = res.warnings.filter((w) => isEmptyReplyAfterDenialWarning(w));
            if (emptyDenialWarnings.length > 0) {
              deferredEmptyDenialWarnings = emptyDenialWarnings;
            }
            appendUniqueWarnings(
              run.view.stream.warnings,
              res.warnings.filter((w) => !isEmptyReplyAfterDenialWarning(w)),
            );
            applyUsageToLiveStream(run.view.stream, res.usage);

            const emptyAfterDenial =
              res.reply.content.trim().length === 0 &&
              (res.deniedPermissions?.length ?? 0) > 0 &&
              recoveries < MAX_PERMISSION_DENIAL_AUTO_RECOVERIES &&
              !run.controller.signal.aborted;

            if (emptyAfterDenial) {
              recoveries += 1;
              turnInput = buildPermissionDenialRecoveryPrompt(currentSession, res.deniedPermissions!);
              skipUserPersist = true;
              delete run.view.stream.usage;
              const notes = run.view.stream.transitionNotes ?? [];
              notes.push({
                afterToolCount: run.view.stream.tools.length,
                message: buildPermissionDenialTransitionNote(res.deniedPermissions!),
              });
              run.view.stream.transitionNotes = notes;
              this.emit({
                kind: 'updated',
                workSessionId: run.workSessionId,
                sessionCode: run.view.sessionCode,
                view: this.snapshotView(run),
              });
              continue;
            }

            const hasTrustedYield =
              this.efficiencyFlags.waitYield &&
              !run.controller.signal.aborted &&
              res.stopReason !== 'error' &&
              res.stopReason !== 'cancelled' &&
              (res.deniedPermissions?.length ?? 0) === 0 &&
              Boolean(this.sessionTasks.getPendingYieldWait(currentSession.id, run.turnSeq));

            const emptyCheck = hasTrustedYield
              ? null
              : detectEmptyOrInterruptedTurn({
                  ...(res.stopReason ? { stopReason: res.stopReason } : {}),
                  replyContent: res.reply.content,
                  ...(res.deniedPermissions ? { deniedPermissions: res.deniedPermissions } : {}),
                });
            if (emptyCheck) {
              const finalEmptyWarnings =
                emptyDenialWarnings.length > 0
                  ? emptyDenialWarnings
                  : deferredEmptyDenialWarnings;
              if (finalEmptyWarnings.length > 0) {
                appendUniqueWarnings(run.view.stream.warnings, finalEmptyWarnings);
              } else if ((res.deniedPermissions?.length ?? 0) > 0) {
                appendUniqueWarnings(run.view.stream.warnings, [
                  `Empty reply after permission denial: ${emptyCheck.reason}`,
                ]);
              }
              const effectiveDenied =
                res.deniedPermissions && res.deniedPermissions.length > 0
                  ? res.deniedPermissions
                  : lastDenied;
              const deniedSummary =
                effectiveDenied && effectiveDenied.length > 0
                  ? formatDeniedSummary(effectiveDenied)
                  : undefined;
              emptyBlockedReason =
                recoveries > 0
                  ? `自动只读续跑 1 次后仍未产生回复（${deniedSummary ?? emptyCheck.reason}）`
                  : emptyCheck.reason;
              emptyBlockedBlockers = [
                emptyBlockedReason,
                ...(effectiveDenied
                  ?.map((d) => d.reason)
                  .filter((r): r is string => Boolean(r)) ?? []),
              ];
              lastOutcome = 'failed';
              lastError = emptyBlockedReason;
            } else {
              lastOutcome = 'completed';
            }
            break;
          }
        } finally {
          const consumedRecords = this.turnDangerGrants.getConsumedGitPushExecutions(
            currentSession.id,
          );
          const consumedPushScopes: GitPushScopeBinding[] =
            consumedRecords.length > 0
              ? consumedRecords.map((r) => r.scope)
              : boundTurnGitPushScopes.filter((scope) => {
                  const activeGrantsBeforeClear = this.turnDangerGrants.getActiveGrants(
                    currentSession.id,
                  );
                  const matching = activeGrantsBeforeClear.find(
                    (g) =>
                      g.gitPushScope?.repoRoot === scope.repoRoot &&
                      g.gitPushScope?.candidateSha === scope.candidateSha,
                  );
                  return !matching || matching.usedCount > 0;
                });
          this.sessionTasks.clearActiveRunnerTurn(currentSession.id, run.turnSeq);
          this.turnDangerGrants.clearWorkSessionGrants(currentSession.id);
          if (consumedPushScopes.length > 0 && lastOutcome === 'completed') {
            for (const scope of consumedPushScopes) {
              const readback = await verifyGitPushPostReadback(scope).catch(() => undefined);
              if (!readback || !readback.ok) {
                const reason =
                  readback?.reason ??
                  `Post-push readback failed unexpectedly for ${scope.candidateSha.slice(0, 12)}; preserving workspace.`;
                if (scope.executionId) {
                  this.deliveryActions?.recordExecutionOutcome(
                    scope.executionId,
                    'readback_failed',
                    reason,
                  );
                }
                emptyBlockedReason = emptyBlockedReason ?? reason;
                emptyBlockedBlockers.push(reason);
                appendUniqueWarnings(run.view.stream.warnings, [reason]);
              } else if (scope.executionId) {
                this.deliveryActions?.recordExecutionOutcome(
                  scope.executionId,
                  'completed_verified',
                  `Verified remote ${scope.remoteName} ${scope.targetFullRef} at ${readback.verifiedRemoteSha}`,
                );
              }
            }
          } else if (boundTurnGitPushScopes.length > 0 && consumedPushScopes.length === 0) {
            for (const scope of boundTurnGitPushScopes) {
              if (scope.executionId) {
                this.deliveryActions?.recordExecutionOutcome(
                  scope.executionId,
                  'aborted',
                  `Turn finished (${lastOutcome}) without executing authorized push.`,
                );
              }
            }
          }
        }

        if (emptyBlockedReason && this.store.getWorkSessionById(run.workSessionId)) {
          const curWs = this.store.getWorkSessionById(run.workSessionId)!;
          if (curWs.status === 'active' || curWs.status === 'waiting') {
            currentSession = this.workSessions.transitionWorkSession(curWs.id, 'blocked', {
              reason: emptyBlockedReason,
              actor: 'system',
            }).session;
          }
          this.checkpoints.saveCheckpoint(curWs.id, {
            stage: 'blocked',
            nextAction: '检查被拒权限或直接补充指令后续跑 ($session resume)',
            contextSummary: emptyBlockedReason,
            blockers: emptyBlockedBlockers,
          });
        }

        let nextFollowUpItem: QueuedFollowUp | undefined;
        let nextYieldResumeInput: string | undefined;

        const hasTurnPermissionDenial = (lastDenied?.length ?? 0) > 0;
        if (hasTurnPermissionDenial) {
          this.sessionTasks.clearYieldWait(currentSession.id);
        }

        const pendingYield =
          lastOutcome === 'completed' &&
          !hasTurnPermissionDenial &&
          this.efficiencyFlags.waitYield &&
          !run.controller.signal.aborted &&
          !this.closed
            ? this.sessionTasks.getPendingYieldWait(currentSession.id, run.turnSeq)
            : undefined;

        if (pendingYield) {
          const liveAfterTurn = this.store.getWorkSessionById(currentSession.id);
          if (!liveAfterTurn || liveAfterTurn.status !== 'active') {
            this.sessionTasks.clearYieldWait(currentSession.id);
          } else {
            // Wait outside the model turn (turnDangerGrants already cleared, session stays active)
            let wakeReason: 'settled' | 'followup' | 'aborted' = 'settled';
            if (run.followUpQueue.length > 0) {
              wakeReason = 'followup';
            } else if (pendingYield.isSettled()) {
              wakeReason = 'settled';
            } else {
              (run.view as { lastActivityAt: number; activeToolName?: string }).lastActivityAt =
                Date.now();
              (run.view as { activeToolName?: string }).activeToolName = 'task_wait (yielded)';
              run.view.stream.livenessNote = '等待后台子任务完成后自动续跑…';
              this.emit({
                kind: 'updated',
                workSessionId: run.workSessionId,
                sessionCode: run.view.sessionCode,
                view: this.snapshotView(run),
              });

              wakeReason = await new Promise<'settled' | 'followup' | 'aborted'>((resolve) => {
                let done = false;
                const finish = (reason: 'settled' | 'followup' | 'aborted'): void => {
                  if (done) return;
                  done = true;
                  run.notifyFollowUp = undefined;
                  run.controller.signal.removeEventListener('abort', onAbort);
                  resolve(reason);
                };
                const onAbort = (): void => finish('aborted');
                run.notifyFollowUp = () => finish('followup');
                run.controller.signal.addEventListener('abort', onAbort, { once: true });

                if (run.controller.signal.aborted || this.closed) {
                  finish('aborted');
                  return;
                }
                if (run.followUpQueue.length > 0) {
                  finish('followup');
                  return;
                }
                if (pendingYield.isSettled()) {
                  finish('settled');
                  return;
                }
                void pendingYield.settledPromise.then(() => finish('settled'));
              });
            }

            // Atomically consume registration per (sessionId, runId, turnSeq) so duplicate/late events can NEVER trigger >1 resume
            const consumed = this.sessionTasks.consumeYieldWait(
              currentSession.id,
              run.turnSeq,
              pendingYield.runId,
            );
            if (wakeReason === 'aborted' || run.controller.signal.aborted || this.closed) {
              lastOutcome = 'cancelled';
              break;
            }
            if (!consumed) {
              // Already consumed/cleared concurrently (e.g. auto-pause or external pause); do not double-resume
              if (run.followUpQueue.length === 0) break;
            } else if (run.followUpQueue.length > 0) {
              // User follow-up takes priority and merges settled/authoritative dispatch status
              const userItem = run.followUpQueue.shift()!;
              const snap = await this.sessionTasks.getAuthoritativeYieldResumeSnapshot(
                currentSession.id,
                consumed.runId,
              );
              const statusTag = snap.snapshotMissing
                ? 'recovery (snapshot unavailable)'
                : snap.status === 'completed'
                  ? 'settled'
                  : 'status';
              const mergedInput = [
                userItem.input,
                '',
                `[Background dispatch ${statusTag}: ${consumed.runId}]`,
                JSON.stringify(snap),
              ].join('\n');
              nextFollowUpItem = {
                input: mergedInput,
                displayInput: userItem.displayInput ?? userItem.input,
                options: {
                  ...userItem.options,
                  input: mergedInput,
                  displayInput: userItem.displayInput ?? userItem.input,
                },
              };
            } else {
              const liveAfterYield = this.store.getWorkSessionById(currentSession.id);
              if (
                !liveAfterYield ||
                liveAfterYield.status === 'paused' ||
                liveAfterYield.status === 'cancelled' ||
                liveAfterYield.status === 'done'
              ) {
                break;
              }
              const snap = await this.sessionTasks.getAuthoritativeYieldResumeSnapshot(
                currentSession.id,
                consumed.runId,
              );
              if (snap.sessionPaused) {
                break;
              }
              const header = snap.snapshotMissing
                ? `[Background dispatch recovery (snapshot unavailable): ${consumed.runId}]`
                : `[Background dispatch settled: ${consumed.runId}]`;
              const guidance = snap.staleInProgressKeys && snap.staleInProgressKeys.length > 0
                ? 'No active worker was found for persisted in_progress task(s) (e.g. after process restart). Inspect task_list({ view: "summary" }) and task_get_output before deciding next steps; do NOT blindly re-dispatch.'
                : snap.hasPermissionDenial
                  ? 'A permission denial occurred in the background batch. Do NOT auto-replay rejected actions or continue unverified writes; inspect the denied task and report/escalate to the user.'
                  : snap.snapshotMissing
                    ? 'Dispatch snapshot was unavailable; review the authoritative store/manager status above (and call task_list({ view: "summary" }) if needed) before continuing.'
                    : 'Continue orchestrating the WorkSession based on these settled results.';
              nextYieldResumeInput = [header, JSON.stringify(snap), '', guidance].join('\n');
            }
          }
        }

        if (!nextFollowUpItem && !nextYieldResumeInput) {
          if (lastOutcome !== 'completed' || run.followUpQueue.length === 0) {
            break;
          }
          nextFollowUpItem = run.followUpQueue.shift()!;
        }

        const turnDoneAt = Date.now();
        // Finalize the completed turn's stream in-place so feed items bound to it stay intact
        const prevStream = run.view.stream;
        prevStream.durationMs = turnDoneAt - turnStartedAt;
        prevStream.status = 'done';
        prevStream.livenessNote = undefined;
        prevStream.suspectedStuck = false;

        if (nextYieldResumeInput) {
          isInternalYieldResume = true;
          const {
            displayInput: _ignoredDisplay,
            explicitConfirmationMeta: _ignoredConfirm,
            ...baseResumeOpts
          } = currentOptions;
          currentOptions = {
            ...baseResumeOpts,
            input: nextYieldResumeInput,
            skipUserMessagePersist: true,
          };
        } else {
          isInternalYieldResume = false;
          currentOptions = nextFollowUpItem!.options;
        }
        turnStartedAt = turnDoneAt;
        lastDenied = undefined;
        run.toolById.clear();
        run.lastHealthInspectAt = 0;

        const mutableView = run.view as {
          userInput: string;
          activatedSkills?: readonly string[];
          attachedFiles?: readonly string[];
          lastActivityAt: number;
          activeToolName?: string;
          suspectedStuck: boolean;
          lastLiveness?: HarnessLivenessInfo;
          healthAssessment?: TaskStuckAssessment;
          stream: WorkSessionLiveStream;
        };
        if (nextYieldResumeInput) {
          mutableView.userInput = '[后台任务完成后自动续跑]';
          delete mutableView.activatedSkills;
          delete mutableView.attachedFiles;
        } else {
          mutableView.userInput = nextFollowUpItem!.displayInput ?? nextFollowUpItem!.input;
          if (nextFollowUpItem!.options.activatedSkills) {
            mutableView.activatedSkills = nextFollowUpItem!.options.activatedSkills;
          } else {
            delete mutableView.activatedSkills;
          }
          if (nextFollowUpItem!.options.attachedFiles) {
            mutableView.attachedFiles = nextFollowUpItem!.options.attachedFiles;
          } else {
            delete mutableView.attachedFiles;
          }
        }
        mutableView.lastActivityAt = turnDoneAt;
        delete mutableView.activeToolName;
        mutableView.suspectedStuck = false;
        delete mutableView.lastLiveness;
        delete mutableView.healthAssessment;

        const nextAgentLabel = nextYieldResumeInput
          ? prevStream.agentLabel
          : (nextFollowUpItem!.options.agentLabel ?? prevStream.agentLabel);
        mutableView.stream = {
          agentLabel: nextAgentLabel,
          thinking: '',
          text: '',
          tools: [],
          planEntries: [],
          warnings: [],
          ...(prevStream.contextTokens !== undefined
            ? { contextTokens: prevStream.contextTokens }
            : {}),
          ...(prevStream.contextWindow !== undefined
            ? { contextWindow: prevStream.contextWindow }
            : {}),
          status: 'streaming',
        };
        this.emit({
          kind: 'updated',
          workSessionId: run.workSessionId,
          sessionCode: run.view.sessionCode,
          view: this.snapshotView(run),
        });
      }
    } catch (err) {
      if (isAbortError(err, run.controller.signal) || run.suppressedByAbort || run.suppressedByCancel) {
        lastOutcome = 'cancelled';
      } else {
        lastOutcome = 'failed';
        lastError = err instanceof Error ? err.message : String(err);
        lastErrorObj = err;
      }
    } finally {
      run.notifyFollowUp = undefined;
      this.sessionTasks.clearYieldWait(run.workSessionId);
      this.sessionTasks.clearActiveRunnerTurn(run.workSessionId, run.turnSeq);
      this.turnDangerGrants.clearWorkSessionGrants(run.workSessionId);
    }

    const finishedAt = Date.now();
    const durationMs = finishedAt - run.view.startedAt;
    const turnDurationMs = finishedAt - turnStartedAt;
    const droppedFollowUps = run.followUpQueue.map((q) => q.displayInput ?? q.input);
    run.followUpQueue.length = 0;

    run.view.stream.durationMs = turnDurationMs;
    run.view.stream.status =
      lastOutcome === 'completed'
        ? 'done'
        : lastOutcome === 'cancelled'
          ? 'cancelled'
          : 'error';
    run.view.stream.livenessNote = undefined;
    run.view.stream.suspectedStuck = false;
    if (lastError) run.view.stream.errorMessage = lastError;
    if (lastOutcome === 'failed') {
      this.issueLog?.recordRuntimeError({
        source: 'work_session',
        ...(lastErrorObj !== undefined ? { error: lastErrorObj } : {}),
        message: lastError || 'Work session turn failed',
        workSessionId: run.workSessionId,
        workSessionCode: run.view.sessionCode,
        sessionId: currentSession.transcriptSessionId,
        ...(run.view.stream.agentLabel ? { agentRef: run.view.stream.agentLabel } : {}),
        metadata: { durationMs },
      });
    }

    if (this.closed) {
      this.releaseLease(run);
      if (this.activeRuns.get(run.workSessionId) === run) {
        this.activeRuns.delete(run.workSessionId);
      }
      return {
        session: currentSession,
        outcome: lastOutcome,
        ...(lastError ? { error: lastError } : {}),
        durationMs,
      };
    }

    // Transition session state cleanly if still present
    let finalSession = this.store.getWorkSessionById(run.workSessionId) ?? currentSession;
    if (this.store.getWorkSessionById(run.workSessionId) && !run.suppressedByPause) {
      if (lastOutcome === 'failed' && finalSession.status === 'active') {
        finalSession = this.workSessions.transitionWorkSession(finalSession.id, 'failed', {
          reason: lastError || 'Work session turn failed',
          actor: 'system',
        }).session;
        if (run.view.stream.tools.length > 0 || run.view.stream.text.trim().length > 0) {
          const startedTools = run.view.stream.tools.length;
          const completedTools = run.view.stream.tools.filter((t) => t.status !== 'running').length;
          const toolLabels = run.view.stream.tools
            .slice(-6)
            .map((t) => `${t.name}${t.title ? `(${t.title})` : ''}[${t.status}]`)
            .join(', ');
          const textTail = run.view.stream.text.trim().slice(-300);
          const summaryParts = [
            lastError ? `Error: ${lastError}` : undefined,
            startedTools > 0
              ? `已执行 ${startedTools} 次工具（完成 ${completedTools} 次${toolLabels ? `，最近：${toolLabels}` : ''}）`
              : undefined,
            textTail ? `Partial output: ${textTail}` : undefined,
          ].filter(Boolean);
          this.checkpoints.saveCheckpoint(finalSession.id, {
            stage: 'failed',
            nextAction: '检查报错并执行 $session resume 续跑',
            contextSummary: summaryParts.join('\n'),
            ...(lastError ? { blockers: [lastError] } : {}),
          });
        }
      } else if (
        lastOutcome === 'completed' &&
        finalSession.status === 'active'
      ) {
        const waitingReason = 'Turn completed; awaiting user review or follow-up';
        finalSession = this.workSessions.transitionWorkSession(finalSession.id, 'waiting', {
          reason: waitingReason,
          actor: 'agent',
        }).session;
        this.emit({
          kind: 'waiting',
          session: finalSession,
          reason: waitingReason,
        });
      } else if (
        lastOutcome === 'cancelled' &&
        !run.suppressedByAbort &&
        !run.suppressedByCancel &&
        finalSession.status === 'active'
      ) {
        finalSession = this.workSessions.transitionWorkSession(finalSession.id, 'paused', {
          reason: 'Turn cancelled',
          actor: 'user',
        }).session;
      }
    }

    // Emit persistent SessionHandoff (unless aborted/cancelled/paused/deleted/explicitly disabled)
    let handoff: SessionHandoffView | undefined;
    if (
      initialOptions.emitHandoff !== false &&
      !run.suppressedByAbort &&
      !run.suppressedByCancel &&
      !run.suppressedByPause &&
      lastOutcome !== 'cancelled' &&
      this.store.getWorkSessionById(run.workSessionId)
    ) {
      const deliveryInfo = await this.collectGitDelivery(
        finalSession,
        lastRunId,
        run.view.stream.tools,
      );
      const pauseReasonForHandoff =
        finalSession.status === 'paused'
          ? this.sessionTasks.getLatestPauseReason(finalSession.id)
          : undefined;
      handoff = await this.handoffs
        .recordFromBackgroundFinish({
          workSessionId: finalSession.id,
          turnOutcome:
            finalSession.status === 'blocked' || finalSession.status === 'paused'
              ? 'completed'
              : lastOutcome === 'failed'
                ? 'failed'
                : 'completed',
          ...(initialOptions.originSessionId
            ? { originSessionId: initialOptions.originSessionId }
            : {}),
          ...(lastReplyText ? { replyText: lastReplyText } : {}),
          ...(run.view.stream.text ? { partialReplyText: run.view.stream.text } : {}),
          ...(deliveryInfo.touchedPaths.length > 0
            ? { directArtifacts: deliveryInfo.touchedPaths }
            : {}),
          ...(deliveryInfo.gitDelivery ? { gitDelivery: deliveryInfo.gitDelivery } : {}),
          ...(lastError ? { error: lastError } : {}),
          ...(finalSession.status === 'blocked' && lastError
            ? { interruptedReason: lastError }
            : finalSession.status === 'paused' && pauseReasonForHandoff
              ? { interruptedReason: pauseReasonForHandoff }
              : {}),
          ...(lastDenied && lastDenied.length > 0 ? { deniedPermissions: lastDenied } : {}),
          toolCallCount: run.view.stream.tools.length,
          durationMs,
          onDistillingStart: () => {
            (run.view as { distilling: boolean }).distilling = true;
            run.view.stream.livenessNote = '整理人话汇报中…';
            this.emit({
              kind: 'updated',
              workSessionId: run.workSessionId,
              sessionCode: run.view.sessionCode,
              view: this.snapshotView(run),
            });
          },
        })
        .catch(() => undefined);
    }

    this.releaseLease(run);
    if (this.activeRuns.get(run.workSessionId) === run) {
      this.activeRuns.delete(run.workSessionId);
    }

    const settledSession = this.store.getWorkSessionById(run.workSessionId) ?? finalSession;
    if (
      settledSession.status === 'done' ||
      settledSession.status === 'failed' ||
      settledSession.status === 'cancelled'
    ) {
      this.closeWorkSessionAcpConnections(settledSession);
    }
    if (settledSession.status === 'failed' || settledSession.status === 'cancelled') {
      this.pendingAutoWrapSessionIds.delete(settledSession.id);
    }

    const autoWrapRequested =
      settledSession.status === 'done' && this.pendingAutoWrapSessionIds.has(settledSession.id);

    const finished: WorkSessionFinishedEvent = {
      session: settledSession,
      outcome: lastOutcome,
      ...(lastReplyText ? { summary: lastReplyText.slice(0, 300) } : {}),
      ...(handoff ? { handoff } : {}),
      ...(lastError ? { error: lastError } : {}),
      ...(droppedFollowUps.length > 0 ? { droppedFollowUps } : {}),
      ...(autoWrapRequested ? { autoWrapRequested: true } : {}),
      durationMs,
    };
    this.emit({ kind: 'finished', event: finished });
    return finished;
  }

  dispatchRunTasks(options: DispatchWorkSessionRunTasksOptions): WorkSessionHandle {
    const session = this.workSessions.getWorkSession(options.sessionRef);
    this.handoffs.dismissForSession(session.id, {
      kind: 'resume',
      label: '执行任务',
    });
    const existing = this.activeRuns.get(session.id);
    if (existing) {
      return { session, queued: false, promise: existing.promise };
    }

    const lease = this.acquireLease(session);
    const controller = new AbortController();
    const now = Date.now();
    const liveView: WorkSessionLiveView = {
      workSessionId: session.id,
      sessionCode: session.code,
      sessionTitle: session.title,
      transcriptSessionId: session.transcriptSessionId,
      mode: 'run_tasks',
      userInput: `Run tasks for ${session.code}`,
      startedAt: now,
      lastActivityAt: now,
      waitingApproval: false,
      distilling: false,
      suspectedStuck: false,
      queuedFollowUps: [],
      stream: {
        agentLabel: options.agentLabel ?? 'workers',
        thinking: '',
        text: '',
        tools: [],
        planEntries: [],
        warnings: [],
        status: 'streaming',
      },
    };

    let resolvePromise!: (ev: WorkSessionFinishedEvent) => void;
    const promise = new Promise<WorkSessionFinishedEvent>((resolve) => {
      resolvePromise = resolve;
    });

    const run: ActiveRun = {
      workSessionId: session.id,
      leaseToken: lease.token,
      heartbeatTimer: lease.timer,
      controller,
      followUpQueue: [],
      view: liveView,
      toolById: new Map(),
      promise,
      lastHealthInspectAt: 0,
      healthInspecting: false,
      suppressedByAbort: false,
      suppressedByCancel: false,
      suppressedByPause: false,
      turnSeq: 0,
      notifyFollowUp: undefined,
    };

    this.activeRuns.set(session.id, run);
    this.emit({ kind: 'started', session, view: this.snapshotView(run) });

    void (async () => {
      let outcome: 'completed' | 'cancelled' | 'failed' = 'completed';
      let error: string | undefined;
      let errorObj: unknown;
      let directReply: string | undefined;
      let pausedByRetryExhaustion = false;
      let pauseReason: string | undefined;
      try {
        const onAskBase =
          options.onAskPermission?.(session) ?? this.defaultAskPermissionProvider?.(session);
        const callbacks: TaskRunCallbacks = {
          onDirectEvent: (_s, ev) => this.applyHarnessEvent(run, ev),
          onTaskStart: () => {
            this.emit({
              kind: 'tasks_updated',
              workSessionId: session.id,
              sessionCode: session.code,
            });
          },
          onTaskEvent: (_t, ev) => this.applyHarnessEvent(run, ev, { isChildTask: true }),
          onTaskFinish: () => {
            this.emit({
              kind: 'tasks_updated',
              workSessionId: session.id,
              sessionCode: session.code,
            });
          },
          onTaskError: () => {
            this.emit({
              kind: 'tasks_updated',
              workSessionId: session.id,
              sessionCode: session.code,
            });
          },
          ...(onAskBase
            ? {
                onAskPermission: async (req, kind, meta) => {
                  this.setWaitingApproval(session.id, true);
                  try {
                    return await onAskBase(req, kind, meta);
                  } finally {
                    this.setWaitingApproval(session.id, false);
                  }
                },
              }
            : {}),
        };
        const hasExecutableTasks = this.store
          .listSessionTasks('work_session', session.id)
          .some(
            (t) =>
              t.taskKind !== 'proposal' &&
              Boolean(t.key || t.objective.trim() || t.roleId || t.binding),
          );
        const effectiveRunTasksEffort = hasExecutableTasks
          ? {
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            }
          : this.resolveWorkSessionCallerReasoningEffort(session, {
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
              ...(options.explicitReasoningEffort ? { explicitReasoningEffort: true } : {}),
            });
        const res = await this.sessionTasks.runSessionTasks(session.id, {
          ...callbacks,
          ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
          ...(options.continueOnError !== undefined
            ? { continueOnError: options.continueOnError }
            : {}),
          ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
          ...(effectiveRunTasksEffort.reasoningEffort
            ? { reasoningEffort: effectiveRunTasksEffort.reasoningEffort }
            : {}),
          ...(options.enterWaiting !== undefined ? { enterWaiting: options.enterWaiting } : {}),
          leaseToken: lease.token,
          signal: controller.signal,
        });
        directReply = res.directReply;
        if (!run.view.stream.text && res.directReply) {
          run.view.stream.text = res.directReply;
        }
        if (!run.view.stream.thinking && res.directThinking) {
          run.view.stream.thinking = res.directThinking;
        }
        if (res.directUsage) {
          applyUsageToLiveStream(run.view.stream, res.directUsage);
        }
        if (res.directWarnings && res.directWarnings.length > 0) {
          appendUniqueWarnings(run.view.stream.warnings, res.directWarnings);
        }
        if (res.pausedByRetryExhaustion) {
          pausedByRetryExhaustion = true;
          pauseReason = res.pauseReason;
          error = res.pauseReason ?? `Paused after retrying failed task(s): ${res.failedKeys.join(', ')}`;
        } else if (res.directError || res.failedKeys.length > 0) {
          outcome = 'failed';
          error = res.directError ?? `Failed task(s): ${res.failedKeys.join(', ')}`;
        }
      } catch (err) {
        if (isAbortError(err, controller.signal) || run.suppressedByAbort || run.suppressedByCancel) {
          outcome = 'cancelled';
        } else {
          outcome = 'failed';
          error = err instanceof Error ? err.message : String(err);
          errorObj = err;
        }
      }

      const durationMs = Date.now() - run.view.startedAt;
      const queuedAfterTasks = run.followUpQueue.splice(0);
      const droppedFollowUps =
        outcome === 'completed' && !pausedByRetryExhaustion
          ? []
          : queuedAfterTasks.map((q) => q.displayInput ?? q.input);
      run.view.stream.durationMs = durationMs;
      run.view.stream.status =
        outcome === 'completed' ? 'done' : outcome === 'cancelled' ? 'cancelled' : 'error';
      if (outcome === 'failed' && !pausedByRetryExhaustion) {
        this.issueLog?.recordRuntimeError({
          source: 'session_task',
          ...(errorObj !== undefined ? { error: errorObj } : {}),
          message: error || 'Work session task execution failed',
          workSessionId: session.id,
          workSessionCode: session.code,
          sessionId: session.transcriptSessionId,
          ...(run.view.stream.agentLabel ? { agentRef: run.view.stream.agentLabel } : {}),
          metadata: { durationMs },
        });
      }

      if (this.closed) {
        this.releaseLease(run);
        if (this.activeRuns.get(session.id) === run) {
          this.activeRuns.delete(session.id);
        }
        resolvePromise({
          session,
          outcome,
          ...(error ? { error } : {}),
          durationMs,
        });
        return;
      }

      const fresh = this.store.getWorkSessionById(session.id) ?? session;
      let handoff: SessionHandoffView | undefined;
      if (
        options.emitHandoff !== false &&
        !run.suppressedByAbort &&
        !run.suppressedByCancel &&
        !run.suppressedByPause &&
        outcome !== 'cancelled' &&
        this.store.getWorkSessionById(session.id)
      ) {
        const deliveryInfo = await this.collectGitDelivery(fresh, undefined, run.view.stream.tools);
        handoff = await this.handoffs
          .recordFromBackgroundFinish({
            workSessionId: fresh.id,
            turnOutcome:
              pausedByRetryExhaustion || fresh.status === 'paused'
                ? 'completed'
                : outcome === 'failed'
                  ? 'failed'
                  : 'completed',
            ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
            ...(directReply ? { replyText: directReply, directSummary: directReply } : {}),
            ...(deliveryInfo.touchedPaths.length > 0
              ? { directArtifacts: deliveryInfo.touchedPaths }
              : {}),
            ...(deliveryInfo.gitDelivery ? { gitDelivery: deliveryInfo.gitDelivery } : {}),
            ...(pauseReason ? { interruptedReason: pauseReason } : {}),
            ...(error ? { error } : {}),
            toolCallCount: run.view.stream.tools.length,
            durationMs,
          })
          .catch(() => undefined);
      }

      this.releaseLease(run);
      if (this.activeRuns.get(session.id) === run) {
        this.activeRuns.delete(session.id);
      }

      const settledSession = this.store.getWorkSessionById(session.id) ?? fresh;
      const hasFollowUpsToDispatch =
        outcome === 'completed' &&
        !pausedByRetryExhaustion &&
        queuedAfterTasks.length > 0 &&
        Boolean(this.store.getWorkSessionById(session.id));
      if (
        !hasFollowUpsToDispatch &&
        (settledSession.status === 'done' ||
          settledSession.status === 'failed' ||
          settledSession.status === 'cancelled')
      ) {
        this.closeWorkSessionAcpConnections(settledSession);
      }

      const finished: WorkSessionFinishedEvent = {
        session: settledSession,
        outcome,
        ...(directReply ? { summary: directReply.slice(0, 300) } : {}),
        ...(handoff ? { handoff } : {}),
        ...(error ? { error } : {}),
        ...(droppedFollowUps.length > 0 ? { droppedFollowUps } : {}),
        durationMs,
      };
      this.emit({ kind: 'finished', event: finished });
      resolvePromise(finished);

      if (
        outcome === 'completed' &&
        !pausedByRetryExhaustion &&
        queuedAfterTasks.length > 0 &&
        this.store.getWorkSessionById(session.id)
      ) {
        for (const item of queuedAfterTasks) {
          this.dispatchTurn(item.options);
        }
      }
    })();

    this.trackSettlingPromise(promise);
    return { session, queued: false, promise };
  }

  /**
   * Executes a single Layer 3 SessionTask in the background without taking the parent
   * WorkSession's exclusive lease or auto-completing the parent WorkSession.
   */
  dispatchRunSingleTask(options: DispatchSingleTaskOptions): SingleTaskHandle {
    const session = this.workSessions.getWorkSession(options.sessionRef);
    const task = this.sessionTasks
      .listTasks(session.id)
      .find(
        (t) =>
          t.id === options.taskRef ||
          t.key?.toLowerCase() === options.taskRef.trim().toLowerCase(),
      );
    if (!task) {
      throw new Error(`Task '${options.taskRef}' not found in session '${session.code}'.`);
    }

    const existing = this.activeSingleTasks.get(task.id);
    if (existing) {
      return { session, task, alreadyRunning: true, promise: existing.promise };
    }

    const controller = new AbortController();
    const startedAt = Date.now();
    let resolvePromise!: (ev: SingleTaskFinishedEvent) => void;
    const promise = new Promise<SingleTaskFinishedEvent>((resolve) => {
      resolvePromise = resolve;
    });

    const entry: ActiveSingleTaskRun = {
      workSessionId: session.id,
      sessionCode: session.code,
      taskId: task.id,
      controller,
      promise,
    };
    this.activeSingleTasks.set(task.id, entry);

    void (async () => {
      let outcome: 'completed' | 'cancelled' | 'failed' = 'completed';
      let warnings: readonly string[] = [];
      let error: string | undefined;
      let latestTask: SessionTask = task;

      try {
        const onAskPermission =
          options.onAskPermission?.(session) ?? this.defaultAskPermissionProvider?.(session);
        const effectiveSingleTaskEffort = this.resolveTaskCallerReasoningEffort(
          task,
          options.reasoningEffort,
        );
        const res = await this.sessionTasks.runTask(session.id, task.id, {
          ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
          ...(effectiveSingleTaskEffort ? { reasoningEffort: effectiveSingleTaskEffort } : {}),
          signal: controller.signal,
          callbacks: {
            onTaskStart: (startedTask, agentRef, model) => {
              latestTask = startedTask;
              options.callbacks?.onTaskStart?.(startedTask, agentRef, model);
              this.emit({
                kind: 'tasks_updated',
                workSessionId: session.id,
                sessionCode: session.code,
              });
            },
            ...(options.callbacks?.onTaskEvent
              ? { onTaskEvent: options.callbacks.onTaskEvent }
              : {}),
            onTaskFinish: (doneTask, taskWarnings) => {
              latestTask = doneTask;
              options.callbacks?.onTaskFinish?.(doneTask, taskWarnings);
              this.emit({
                kind: 'tasks_updated',
                workSessionId: session.id,
                sessionCode: session.code,
              });
            },
            onTaskError: (failedTask, errMsg) => {
              latestTask = failedTask;
              options.callbacks?.onTaskError?.(failedTask, errMsg);
              this.emit({
                kind: 'tasks_updated',
                workSessionId: session.id,
                sessionCode: session.code,
              });
            },
            ...(onAskPermission
              ? {
                  onAskPermission: async (req, kind, meta) => {
                    this.emit({
                      kind: 'tasks_updated',
                      workSessionId: session.id,
                      sessionCode: session.code,
                    });
                    try {
                      return await onAskPermission(req, kind, meta);
                    } finally {
                      this.emit({
                        kind: 'tasks_updated',
                        workSessionId: session.id,
                        sessionCode: session.code,
                      });
                    }
                  },
                }
              : {}),
          },
        });
        latestTask = res.task;
        warnings = res.warnings;
      } catch (err) {
        if (isAbortError(err, controller.signal)) {
          outcome = 'cancelled';
        } else {
          outcome = 'failed';
          error = err instanceof Error ? err.message : String(err);
          this.issueLog?.recordRuntimeError({
            source: 'session_task',
            error: err,
            message: error || `Task '${task.key ?? task.id}' failed`,
            workSessionId: session.id,
            workSessionCode: session.code,
            ...(task.key ? { taskKey: task.key } : {}),
            sessionId: task.workerSessionId ?? session.transcriptSessionId,
          });
        }
        latestTask = this.store.getSessionTaskById(task.id) ?? latestTask;
      } finally {
        if (this.activeSingleTasks.get(task.id) === entry) {
          this.activeSingleTasks.delete(task.id);
        }
      }

      const event: SingleTaskFinishedEvent = {
        workSessionId: session.id,
        sessionCode: session.code,
        task: latestTask,
        outcome,
        warnings,
        ...(error ? { error } : {}),
        durationMs: Date.now() - startedAt,
      };
      this.emit({
        kind: 'tasks_updated',
        workSessionId: session.id,
        sessionCode: session.code,
      });
      this.emit({ kind: 'task_finished', event });
      resolvePromise(event);
    })();

    this.trackSettlingPromise(promise);
    return { session, task, alreadyRunning: false, promise };
  }

  dispatchResume(options: DispatchWorkSessionResumeOptions): {
    readonly snapshot: SessionResumeSnapshot;
    readonly handle: WorkSessionHandle;
  } {
    let ws = this.workSessions.getWorkSession(options.sessionRef);
    if (ws.archivedAt) {
      ws = this.workSessions.unarchiveWorkSession(ws.id, {
        reason: 'Auto-unarchived on resume',
        actor: 'user',
      });
    }

    const existing = this.activeRuns.get(ws.id);
    if (existing && !options.userNote?.trim()) {
      const snapshot = this.checkpoints.buildResumeSnapshot(ws.id);
      return {
        snapshot,
        handle: { session: ws, queued: false, promise: existing.promise },
      };
    }

    const resumeNote = options.userNote?.trim();
    this.handoffs.dismissForSession(ws.id, {
      kind: 'resume',
      label: '恢复执行',
      ...(resumeNote ? { detail: resumeNote } : {}),
    });

    const shouldResetFailed =
      options.resetFailed ??
      (ws.status === 'failed' || ws.status === 'paused' || ws.status === 'blocked');
    this.sessionTasks.resetTasksForUserResume(ws.id, { resetFailed: shouldResetFailed });

    const refreshedTasks = this.store.listSessionTasks('work_session', ws.id);
    const executableRemaining = refreshedTasks.filter(
      (t) =>
        Boolean(t.key || t.objective.trim() || t.roleId || t.binding) &&
        t.status !== 'done' &&
        t.status !== 'skipped',
    );
    const snapshot = this.checkpoints.buildResumeSnapshot(ws.id);

    const skipReasoningEffortForQuick =
      ws.policy.preset === 'quick' && !options.overrideBinding;

    if (executableRemaining.length > 0 && !options.userNote?.trim()) {
      const handle = this.dispatchRunTasks({
        sessionRef: ws.id,
        ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
        ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
        ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
        ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
        ...((!skipReasoningEffortForQuick || options.explicitReasoningEffort) &&
        options.reasoningEffort
          ? { reasoningEffort: options.reasoningEffort }
          : {}),
        ...(options.explicitReasoningEffort ? { explicitReasoningEffort: true } : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
        ...(options.emitHandoff !== undefined ? { emitHandoff: options.emitHandoff } : {}),
      });
      return { snapshot, handle };
    }

    const effectiveResumeEffort = this.resolveWorkSessionCallerReasoningEffort(ws, options);
    const nextActionText = snapshot.checkpoint?.nextAction?.trim();
    const input = options.userNote?.trim()
      ? `Resume ${snapshot.session.code} from breakpoint: ${options.userNote.trim()}`
      : nextActionText
        ? `Resume ${snapshot.session.code} from breakpoint. Next action: ${nextActionText}`
        : `Resume ${snapshot.session.code} from breakpoint and continue execution.`;
    const handle = this.dispatchTurn({
      sessionRef: snapshot.session.id,
      input,
      systemPromptOverride: snapshot.resumePrompt,
      displayInput: options.userNote?.trim()
        ? `Resume ${snapshot.session.code}: ${options.userNote.trim()}`
        : `Resume ${snapshot.session.code}`,
      ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(effectiveResumeEffort.reasoningEffort
        ? { reasoningEffort: effectiveResumeEffort.reasoningEffort }
        : {}),
      ...(effectiveResumeEffort.explicitReasoningEffort
        ? { explicitReasoningEffort: true }
        : {}),
      ...(options.outputMode ? { outputMode: options.outputMode } : {}),
      ...(options.processControl ? { processControl: options.processControl } : {}),
      ...(options.buildMcpBridge ? { buildMcpBridge: options.buildMcpBridge } : {}),
      ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      ...(options.emitHandoff !== undefined ? { emitHandoff: options.emitHandoff } : {}),
    });
    return { snapshot, handle };
  }

  pauseOrCancelSession(
    sessionRef: string,
    mode: 'pause' | 'cancel' = 'pause',
    reason?: string,
  ): { readonly session: WorkSession; readonly hadRunningJob: boolean } {
    const ws = this.workSessions.getWorkSession(sessionRef);
    const run = this.activeRuns.get(ws.id);
    const cancelledSingleTasks = this.cancelSingleTasksForWorkSession(
      ws.id,
      `Work session ${mode}d by user`,
    );
    const hadRunningJob = Boolean(run) || cancelledSingleTasks > 0;
    if (run) {
      if (mode === 'cancel') {
        run.suppressedByCancel = true;
      } else {
        run.suppressedByPause = true;
        this.activeRuns.delete(ws.id);
        this.releaseLease(run);
      }
      run.controller.abort(new Error(`Work session ${mode}d by user`));
      this.emit({ kind: 'cancelled', workSessionId: ws.id, sessionCode: ws.code });
    }
    void this.bridge.closeSession(ws.transcriptSessionId).catch(() => {});
    this.handoffs.invalidateSessionHandoffVersion(ws.id);
    this.sessionTasks.cancelActiveDispatches(ws.id);
    this.sessionTasks.clearYieldWait(ws.id);
    this.delegations.cancelDelegationsForWorkSession(ws.id);

    const updated =
      mode === 'cancel'
        ? this.workSessions.cancelWorkSession(ws.id, {
            reason: reason ?? 'Cancelled by user',
            actor: 'user',
          })
        : this.sessionTasks.pauseSession(ws.id, reason ?? 'Paused by user');
    this.turnDangerGrants.clearWorkSessionGrants(ws.id);
    if (mode === 'cancel') {
      this.pendingAutoWrapSessionIds.delete(ws.id);
      const cancelDetail = reason?.trim();
      this.handoffs.dismissForSession(ws.id, {
        kind: 'cancel',
        label: '取消会话',
        ...(cancelDetail ? { detail: cancelDetail } : {}),
      });
      if (this.worktrees && updated.worktree?.status === 'active') {
        void this.worktrees.autoCleanUntouchedWorktree(updated.id).catch(() => {});
      }
    }
    return { session: updated, hadRunningJob };
  }

  abortSession(sessionRef: string): {
    readonly session: WorkSession;
    readonly hadRunningJob: boolean;
  } {
    const ws = this.workSessions.getWorkSession(sessionRef);
    if (!ws.archivedAt) {
      throw new Error(
        `Cannot permanently delete active session '${ws.code}'. Archive it first before deleting.`,
      );
    }
    const run = this.activeRuns.get(ws.id);
    const cancelledSingleTasks = this.cancelSingleTasksForWorkSession(
      ws.id,
      'Work session aborted by user',
    );
    const hadRunningJob = Boolean(run) || cancelledSingleTasks > 0;
    if (run) {
      run.suppressedByAbort = true;
      this.activeRuns.delete(ws.id);
      this.releaseLease(run);
      run.controller.abort(new Error('Aborted by user'));
    }
    const tasks = this.store.listSessionTasks('work_session', ws.id);
    void this.bridge.closeSession(ws.transcriptSessionId).catch(() => {});
    for (const task of tasks) {
      if (task.workerSessionId) {
        void this.bridge.closeSession(task.workerSessionId).catch(() => {});
      }
    }
    this.handoffs.invalidateSessionHandoffVersion(ws.id);
    this.sessionTasks.cancelActiveDispatches(ws.id);
    this.sessionTasks.clearYieldWait(ws.id);
    this.delegations.cancelDelegationsForWorkSession(ws.id);
    this.turnDangerGrants.clearWorkSessionGrants(ws.id);
    this.pendingAutoWrapSessionIds.delete(ws.id);
    const wt = ws.worktree;
    this.store.deleteWorkSession(ws.id);
    if (wt && this.worktrees) {
      void this.worktrees.autoCleanUntouchedWorktreeInfo(wt).catch(() => {});
    }
    return { session: ws, hadRunningJob };
  }

  /**
   * Approves the active (or specified) plan on a WorkSession, clears its pending handoff,
   * unlocks the `plan_approval` write gate, and immediately dispatches a background turn
   * so implementation starts automatically without a manual second step.
   */
  approvePlanAndContinue(options: ApprovePlanAndContinueOptions): {
    readonly session: WorkSession;
    readonly plan: SessionPlan;
    readonly handle: WorkSessionHandle;
  } {
    const approved = this.workSessions.approvePlan(options.sessionRef, options.version);
    const note = options.userNote?.trim();
    this.handoffs.dismissForSession(approved.session.id, {
      kind: 'approve_plan',
      label: `批准方案 v${approved.plan.version}`,
      ...(note ? { detail: note } : {}),
    });

    const displayInput = note
      ? `批准方案 v${approved.plan.version} 并继续实施：${note}`
      : `批准方案 v${approved.plan.version} 并继续实施`;
    const promptLines: string[] = [
      `用户已批准方案 v${approved.plan.version}（plan_approval 写门禁已解锁）。`,
      '请按已批准方案拆解任务并分配对应 specialist role（`task_set_tree` / `task_insert` / `task_assign_worker`），通过异步 `task_dispatch({ mode: "next_wave" })` + `task_wait({ maxWaitMs: 120000 })` 逐波次委派对应 role 执行并根据每波结果动态调整后续任务，完成后按交付收尾流程汇报。',
    ];
    if (note) {
      promptLines.push('', `补充约束/说明：${note}`);
    }

    const effectiveApproveEffort = this.resolveWorkSessionCallerReasoningEffort(
      approved.session,
      options,
    );
    const handle = this.dispatchTurn({
      sessionRef: approved.session.id,
      input: promptLines.join('\n'),
      displayInput,
      ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(effectiveApproveEffort.reasoningEffort
        ? { reasoningEffort: effectiveApproveEffort.reasoningEffort }
        : {}),
      ...(effectiveApproveEffort.explicitReasoningEffort
        ? { explicitReasoningEffort: true }
        : {}),
      ...(options.outputMode ? { outputMode: options.outputMode } : {}),
      ...(options.processControl ? { processControl: options.processControl } : {}),
      ...(options.buildMcpBridge ? { buildMcpBridge: options.buildMcpBridge } : {}),
      ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      ...(options.emitHandoff !== undefined ? { emitHandoff: options.emitHandoff } : {}),
    });

    return {
      session: handle.session,
      plan: approved.plan,
      handle,
    };
  }

  cancelSession(sessionRef: string, reason?: string): WorkSession {
    return this.pauseOrCancelSession(sessionRef, 'cancel', reason).session;
  }

  archiveSession(
    sessionRef: string,
    options?: { readonly reason?: string },
  ): WorkSession {
    const ws = this.workSessions.getWorkSession(sessionRef);
    if (this.activeRuns.has(ws.id) || this.hasRunningSingleTaskForWorkSession(ws.id)) {
      this.pauseOrCancelSession(ws.id, 'pause', 'Paused before archiving');
    } else {
      void this.bridge.closeSession(ws.transcriptSessionId).catch(() => {});
    }
    const archiveDetail = options?.reason?.trim();
    this.handoffs.dismissForSession(ws.id, {
      kind: 'archive',
      label: '归档会话',
      ...(archiveDetail ? { detail: archiveDetail } : {}),
    });
    const archived = this.workSessions.archiveWorkSession(ws.id, {
      ...(options?.reason ? { reason: options.reason } : {}),
      actor: 'user',
    });
    if (this.worktrees && archived.worktree?.status === 'active') {
      void this.worktrees.autoCleanUntouchedWorktree(archived.id).catch(() => {});
    }
    return archived;
  }

  unarchiveSession(sessionRef: string, reason?: string): WorkSession {
    return this.workSessions.unarchiveWorkSession(sessionRef, {
      ...(reason ? { reason } : {}),
      actor: 'user',
    });
  }

  pruneClosedSessions(options?: {
    readonly domainSlug?: string;
    readonly includeFailed?: boolean;
  }): readonly WorkSession[] {
    const activeIds = new Set(this.activeRuns.keys());
    const removed = this.workSessions.pruneClosedWorkSessions({
      ...(options?.domainSlug ? { domainSlug: options.domainSlug } : {}),
      ...(options?.includeFailed !== undefined ? { includeFailed: options.includeFailed } : {}),
      skipSessionIds: activeIds,
    });
    for (const item of removed) {
      for (const sid of item.ownedSessionIds) {
        void this.bridge.closeSession(sid).catch(() => {});
      }
      if (item.session.worktree && this.worktrees) {
        void this.worktrees.autoCleanUntouchedWorktreeInfo(item.session.worktree).catch(() => {});
      }
    }
    return removed.map((r) => r.session);
  }

  getMilestoneSwitchRecord(
    workSessionId: string,
    milestoneId: string,
  ): MilestoneSwitchRecord | undefined {
    const key = milestoneId.trim().toLowerCase();
    return this.milestoneSwitchStateBySession.get(workSessionId)?.get(key);
  }

  /**
   * Phase 5 C2 (G7): Controlled main-orchestrator milestone checkpoint recovery and
   * at-most-once ACP session switch.
   *
   * Guarantees:
   * - Always clears any lingering `turnDangerGrants` (0 old danger grants inherited or written to summary).
   * - Verifies checkpoint completeness, latest user requirements, live Git baseline,
   *   zero active tasks / pending human approvals, and readable original history & artifacts.
   * - Enforces at most 1 ACP session switch per `(workSessionId, milestoneId)`.
   * - Preserves original SQLite transcript history intact and queryable.
   * - On missing items, disconnect, error, or unsupported adapter: preserves original session
   *   atomically in a recoverable state and NEVER auto-replays prior tool calls.
   */
  async transitionMilestoneWithCheckpoint(
    options: MilestoneTransitionOptions,
  ): Promise<MilestoneTransitionResult> {
    const ws = this.workSessions.getWorkSession(options.sessionRef);
    const milestoneId = options.milestoneId.trim();
    const milestoneKey = milestoneId.toLowerCase();

    // Always clear temporary danger grants before verifying/switching across a milestone boundary
    this.turnDangerGrants.clearWorkSessionGrants(ws.id);

    const transcriptSession = this.store.getSession(ws.transcriptSessionId);
    const priorAcpSessionId = transcriptSession?.acpSessionId;

    const verification = this.checkpoints.prepareMilestoneRecovery(ws.id, {
      milestoneId,
      newGoal: options.newGoal,
      ...(options.newConstraints ? { newConstraints: options.newConstraints } : {}),
      ...(options.sinceCommit ? { sinceCommit: options.sinceCommit } : {}),
      ...(options.gitBaselineOverride ? { gitBaselineOverride: options.gitBaselineOverride } : {}),
    });

    if (this.activeRuns.has(ws.id)) {
      return {
        switched: false,
        status: 'preserved_original',
        autoSwitchVerified: false,
        milestoneId,
        verification,
        preservedSessionId: ws.transcriptSessionId,
        ...(priorAcpSessionId ? { previousAcpSessionId: priorAcpSessionId } : {}),
        reason: 'active_runner_turn: cannot switch milestone while an orchestrator turn is running.',
      };
    }

    if (milestoneKey && this.milestoneSwitchStateBySession.get(ws.id)?.has(milestoneKey)) {
      return {
        switched: false,
        status: 'preserved_original',
        autoSwitchVerified: false,
        milestoneId,
        verification,
        preservedSessionId: ws.transcriptSessionId,
        ...(priorAcpSessionId ? { previousAcpSessionId: priorAcpSessionId } : {}),
        reason: `milestone_already_switched: milestone '${milestoneId}' already switched once (at-most-once policy).`,
      };
    }

    if (!verification.ok) {
      return {
        switched: false,
        status: 'recoverable_preserved',
        autoSwitchVerified: false,
        milestoneId,
        verification,
        preservedSessionId: ws.transcriptSessionId,
        ...(priorAcpSessionId ? { previousAcpSessionId: priorAcpSessionId } : {}),
        reason: `Milestone verification failed (${verification.missingItems.join(', ')}); original session preserved in recoverable state.`,
      };
    }

    const switchCapability =
      options.adapterSupportsSwitch === false
        ? {
            eligible: false,
            isAcp: true,
            reason: 'Adapter reported unsafe/unsupported ACP session switch.',
          }
        : this.chat.canAttemptSafeAcpSwitch(ws.transcriptSessionId, options.overrideBinding);

    // Phase 5 C2 (P1-2): defer saving the new milestone checkpoint until either explicit
    // checkpoint-only degradation OR confirmed ACP switch success (never overwrite on disconnect!).
    // Also preserve prior criterion & core contextSummary without nested prefixes.
    const persistMilestoneCheckpoint = (): void => {
      const priorSummary = verification.checkpointContextSummary
        ? verification.checkpointContextSummary
            .split(/\r?\n/u)
            .filter(
              (line) =>
                !line.startsWith('Milestone boundary:') &&
                !line.startsWith('Git baseline:') &&
                !line.startsWith('Artifacts verified:') &&
                !line.startsWith('Original transcript preserved:'),
            )
            .join('\n')
            .trim()
        : '';
      const cleanDecisions = verification.constraints.filter(
        (c) => !/^Confirmed Intent:\s*/iu.test(c) && !/^Acceptance Criterion:\s*/iu.test(c),
      );
      const summaryLines = [
        ...(priorSummary ? [priorSummary] : []),
        `Milestone boundary: ${milestoneId}`,
        verification.gitBaseline.headSha
          ? `Git baseline: ${verification.gitBaseline.branch ?? 'HEAD'}@${verification.gitBaseline.headSha}`
          : 'Workspace: non-git',
        `Artifacts verified: ${verification.artifactRefs.length}`,
        `Original transcript preserved: ${ws.transcriptSessionId} (${verification.originalHistoryMessageCount} messages)`,
      ];
      this.checkpoints.saveCheckpoint(ws.id, {
        stage: ws.status,
        confirmedIntent: verification.goal,
        ...(verification.checkpointCriterion ? { criterion: verification.checkpointCriterion } : {}),
        decisions: cleanDecisions,
        blockers: verification.openItems,
        nextAction: `Continue milestone '${milestoneId}': ${verification.goal}`,
        contextSummary: stripDangerGrantsFromSummary(summaryLines.join('\n')),
      });
    };

    if (!switchCapability.eligible) {
      persistMilestoneCheckpoint();
      return {
        switched: false,
        status: 'checkpoint_only_unverified_switch',
        autoSwitchVerified: false,
        milestoneId,
        verification,
        preservedSessionId: ws.transcriptSessionId,
        ...(priorAcpSessionId ? { previousAcpSessionId: priorAcpSessionId } : {}),
        reason:
          switchCapability.reason ??
          'Adapter cannot safely verify ACP session switch; preserved original session and explicit checkpoint.',
      };
    }

    const mcp =
      (await options.buildMcpBridge?.(ws)) ?? (await this.defaultMcpBridgeProvider?.(ws));
    const turnDomain = this.store.getDomainById(ws.domainId);
    const effectiveDomainPolicy = turnDomain
      ? this.domains.resolveEffectivePolicy(turnDomain)
      : undefined;

    try {
      const res = await this.chat.sendMessage({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        agentMode: 'work_session',
        input: verification.recoveryPrompt,
        displayInput: `[Milestone ${milestoneId}] ${verification.goal}`,
        startFreshAcpSession: true,
        omitPriorHistoryForMilestoneSwitch: true,
        turnDangerGrants: this.turnDangerGrants,
        resolveVerifiedCandidateSha: () => this.resolveSessionVerifiedCandidateSha(ws.id),
        permissionMode: this.workSessions.resolvePermissionMode(ws.id, options.permissionMode),
        ...(effectiveDomainPolicy
          ? { dangerGuard: effectiveDomainPolicy.safety.dangerGuard }
          : {}),
        ...(mcp?.mcpServers ? { mcpServers: mcp.mcpServers } : {}),
        ...(mcp?.extraEnvOverrides ? { extraEnvOverrides: mcp.extraEnvOverrides } : {}),
        ...(options.processControl ? { processControl: options.processControl } : {}),
        ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });

      // Ensure zero danger grants remain after the milestone bootstrap turn
      this.turnDangerGrants.clearWorkSessionGrants(ws.id);

      const newAcpSessionId = res.newAcpSessionId ?? res.session.acpSessionId;
      const gotDistinctNewSession =
        res.stopReason !== 'error' &&
        Boolean(newAcpSessionId) &&
        (!priorAcpSessionId || newAcpSessionId !== priorAcpSessionId);

      if (!gotDistinctNewSession) {
        // Restore prior ACP session id atomically and report unverified switch
        if (priorAcpSessionId !== undefined && this.store.getSession(ws.transcriptSessionId)) {
          this.store.updateSession(ws.transcriptSessionId, { acpSessionId: priorAcpSessionId });
        }
        persistMilestoneCheckpoint();
        return {
          switched: false,
          status: 'checkpoint_only_unverified_switch',
          autoSwitchVerified: false,
          milestoneId,
          verification,
          preservedSessionId: ws.transcriptSessionId,
          ...(priorAcpSessionId ? { previousAcpSessionId: priorAcpSessionId } : {}),
          runId: res.runId,
          reply: res.reply,
          reason:
            res.stopReason === 'error'
              ? 'New ACP milestone turn returned stopReason=error; original ACP session preserved.'
              : 'Adapter did not allocate a distinct new ACP session; preserved original session and reported unverified switch.',
        };
      }

      if (res.userMessageId) {
        this.chat.setMilestoneHistoryBoundary(ws.transcriptSessionId, res.userMessageId);
      }
      persistMilestoneCheckpoint();

      const byMilestone =
        this.milestoneSwitchStateBySession.get(ws.id) ?? new Map<string, MilestoneSwitchRecord>();
      byMilestone.set(milestoneKey, {
        milestoneId,
        switchedAt: new Date().toISOString(),
        previousSessionId: ws.transcriptSessionId,
        ...(priorAcpSessionId ? { previousAcpSessionId: priorAcpSessionId } : {}),
        ...(newAcpSessionId ? { newAcpSessionId } : {}),
        verified: true,
      });
      this.milestoneSwitchStateBySession.set(ws.id, byMilestone);

      return {
        switched: true,
        status: 'switched',
        autoSwitchVerified: true,
        milestoneId,
        verification,
        preservedSessionId: ws.transcriptSessionId,
        ...(priorAcpSessionId ? { previousAcpSessionId: priorAcpSessionId } : {}),
        ...(newAcpSessionId ? { newAcpSessionId } : {}),
        runId: res.runId,
        reply: res.reply,
        reason: `Switched main orchestrator ACP session for milestone '${milestoneId}' (${priorAcpSessionId ?? 'none'} -> ${newAcpSessionId}); original history preserved.`,
      };
    } catch (err) {
      this.turnDangerGrants.clearWorkSessionGrants(ws.id);
      if (priorAcpSessionId !== undefined && this.store.getSession(ws.transcriptSessionId)) {
        this.store.updateSession(ws.transcriptSessionId, { acpSessionId: priorAcpSessionId });
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        switched: false,
        status: 'recoverable_preserved',
        autoSwitchVerified: false,
        milestoneId,
        verification,
        preservedSessionId: ws.transcriptSessionId,
        ...(priorAcpSessionId ? { previousAcpSessionId: priorAcpSessionId } : {}),
        reason: `ACP milestone switch failed (${errMsg}); preserved original ACP session in recoverable state without replaying tools.`,
        error: errMsg,
      };
    }
  }

  async waitForSessions(
    sessionRefs?: readonly string[],
    options?: { readonly timeoutMs?: number },
  ): Promise<readonly WorkSessionFinishedEvent[]> {
    const targets: ActiveRun[] = [];
    if (!sessionRefs || sessionRefs.length === 0) {
      targets.push(...this.activeRuns.values());
    } else {
      for (const ref of sessionRefs) {
        const ws = this.store.getWorkSessionByRef(ref);
        if (!ws) continue;
        const run = this.activeRuns.get(ws.id);
        if (run) targets.push(run);
      }
    }
    if (targets.length === 0) return [];
    const promises = targets.map((r) => r.promise);
    if (!options?.timeoutMs) {
      return Promise.all(promises);
    }
    return Promise.race([
      Promise.all(promises),
      new Promise<WorkSessionFinishedEvent[]>((resolve) => {
        const t = setTimeout(() => resolve([]), options.timeoutMs);
        t.unref?.();
      }),
    ]);
  }

  /**
   * Re-verifies a server-frozen `GitPushScopeBinding` against live repo HEAD, tree,
   * session verification record, and `verifyGitPushPreExecution` right before issuing
   * a single-use `TurnDangerGrant`. Any drift rejects BOTH old B and new C.
   */
  private resolveSessionVerifiedCandidateSha(workSessionId: string): string | undefined {
    try {
      const ws = this.workSessions.getWorkSession(workSessionId);
      const verifySteps = (ws.workflowSteps ?? []).filter(
        (s) => (s.id === 'verify' || s.id === 'test' || s.id === 'review') && s.status === 'done',
      );
      const latestVerify = verifySteps[verifySteps.length - 1];
      return latestVerify?.verifiedGitHeadSha?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private async verifyFrozenDeliveryScopeBeforeGrant(
    session: WorkSession,
    frozenScope: GitPushScopeBinding,
    verificationRecord: {
      readonly verifiedGitHeadSha?: string;
      readonly verifiedScopeFingerprint?: string;
    },
  ): Promise<{ readonly code: string; readonly reason: string } | undefined> {
    // 1) Confirm live HEAD in the authorized repo still equals the frozen candidateSha (detects B -> C drift)
    let liveHeadSha = '';
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['--no-optional-locks', 'rev-parse', '--verify', 'HEAD'],
        { cwd: frozenScope.repoRoot, timeout: 2000, maxBuffer: 64 * 1024 },
      );
      liveHeadSha = stdout.trim();
    } catch {
      return {
        code: 'delivery_action_invalid_or_drifted',
        reason: `Unable to read live HEAD for '${frozenScope.repoRoot}'; refusing push confirmation.`,
      };
    }

    if (liveHeadSha !== frozenScope.candidateSha) {
      return {
        code: 'delivery_action_drifted',
        reason: `Repository HEAD drifted after delivery action was displayed (approved=${frozenScope.candidateSha.slice(0, 12)}, current=${liveHeadSha.slice(0, 12)}); refusing both old and new commits. Re-verify and confirm a fresh delivery action.`,
      };
    }

    // 2) Confirm verification step/receipt still matches frozen candidate (never allow stale verification)
    if (verificationRecord.verifiedGitHeadSha || verificationRecord.verifiedScopeFingerprint) {
      const verifySteps = (session.workflowSteps ?? []).filter(
        (s) => (s.id === 'verify' || s.id === 'test' || s.id === 'review') && s.status === 'done',
      );
      const latestVerify = verifySteps[verifySteps.length - 1];
      if (!latestVerify) {
        return {
          code: 'delivery_action_verification_stale',
          reason: `Verification record no longer exists for approved candidate ${frozenScope.candidateSha.slice(0, 12)}; re-verify before pushing.`,
        };
      }
      if (
        verificationRecord.verifiedGitHeadSha &&
        latestVerify.verifiedGitHeadSha !== frozenScope.candidateSha
      ) {
        return {
          code: 'delivery_action_verification_stale',
          reason: `Verification record no longer matches approved candidate ${frozenScope.candidateSha.slice(0, 12)}; re-verify before pushing.`,
        };
      }
      if (
        verificationRecord.verifiedScopeFingerprint &&
        latestVerify.verifiedScopeFingerprint &&
        latestVerify.verifiedScopeFingerprint !== verificationRecord.verifiedScopeFingerprint
      ) {
        return {
          code: 'delivery_action_verification_stale',
          reason: `Verification scope fingerprint changed since delivery preview; re-verify before pushing.`,
        };
      }
    }

    // 3) Run live pre-execution verification against frozen scope (clean worktree, remote tip, single push URL, fast-forward, exact commit set)
    const preCheck = await verifyGitPushPreExecution(frozenScope);
    if (!preCheck.ok) {
      return {
        code: preCheck.code,
        reason: preCheck.reason,
      };
    }

    return undefined;
  }

  async cancelAll(): Promise<void> {
    this.closed = true;
    this.workSessionServiceUnsubscribe?.();
    this.workSessionServiceUnsubscribe = undefined;
    const runs = [...this.activeRuns.values()];
    this.activeRuns.clear();
    for (const run of runs) {
      run.suppressedByCancel = true;
      run.notifyFollowUp = undefined;
      this.sessionTasks.clearYieldWait(run.workSessionId);
      run.controller.abort(new Error('Process shutting down'));
      this.releaseLease(run);
    }
    const singleRuns = [...this.activeSingleTasks.values()];
    this.activeSingleTasks.clear();
    for (const sr of singleRuns) {
      sr.controller.abort(new Error('Process shutting down'));
    }
    const pending = [
      ...new Set<Promise<unknown>>([
        ...runs.map((r) => r.promise),
        ...singleRuns.map((r) => r.promise),
        ...this.settlingPromises,
      ]),
    ];
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 150);
        timer.unref?.();
      }),
    ]);
  }
}

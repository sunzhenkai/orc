import type { HarnessEvent, HarnessLivenessInfo } from 'harnix';
import { formatAgentErrorMessage } from '../adapters/acp/acp-compat.js';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import type {
  AgentBinding,
  OutputMode,
  PermissionMode,
  ReasoningEffort,
  Session,
  SessionKind,
} from '../domain/types.js';
import type { AgentMode, OrcProcessControlPort } from '../plugins/types.js';
import {
  makeFreshLiveStream,
  type BackgroundTaskLiveStream,
  type TaskMcpBridgePayload,
} from './background-task-service.js';
import type { ChatService, SendMessageResult } from './chat-service.js';

export interface SessionTurnMetadata {
  readonly digestHandoffIds?: readonly string[];
  readonly autoSummary?: boolean;
  readonly taskRefs?: readonly { readonly code: string; readonly title?: string }[];
  readonly ambientHandoffIds?: readonly string[];
}

export interface PreparedSessionTurnOverride {
  readonly input?: string;
  readonly displayInput?: string;
  readonly attachedFiles?: readonly string[];
  readonly activatedSkills?: readonly string[];
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly overrideBinding?: AgentBinding;
  readonly injectWorkspaceContext?: boolean;
  readonly systemPromptOverride?: string;
  /** When true, skip calling ChatService for this queued item (e.g. queued `!!` shell passthrough). */
  readonly skip?: boolean;
}

export interface DispatchSessionTurnOptions {
  readonly sessionId: string;
  readonly input: string;
  readonly displayInput?: string;
  readonly attachedFiles?: readonly string[];
  readonly activatedSkills?: readonly string[];
  readonly agentMode?: AgentMode;
  readonly activeTaskId?: string;
  readonly activeTaskCode?: string;
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly injectWorkspaceContext?: boolean;
  readonly systemPromptOverride?: string;
  readonly disableAutoTaskCreate?: boolean;
  readonly processControl?: OrcProcessControlPort;
  /** Returns true if this session is currently focused in the UI (guards focus-changing processControl calls). */
  readonly isFocusedSession?: () => boolean;
  readonly mcpProvider?: (session: Session) => Promise<TaskMcpBridgePayload | undefined>;
  /** Optional late-binding hook invoked right before this turn starts (used for queued follow-ups & `!!` shell). */
  readonly prepareTurn?: () => Promise<PreparedSessionTurnOverride | void>;
  readonly onEvent?: (event: HarnessEvent) => void;
  readonly onAskPermission?: InteractivePermissionPrompt;
  readonly meta?: SessionTurnMetadata;
}

export interface SessionLiveView {
  readonly sessionId: string;
  readonly domainId: string;
  readonly sessionKind: SessionKind;
  readonly sessionTitle: string;
  readonly userInput: string;
  readonly attachedFiles?: readonly string[];
  readonly activatedSkills?: readonly string[];
  readonly taskRefs?: readonly { readonly code: string; readonly title?: string }[];
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly activeToolName?: string;
  readonly waitingApproval: boolean;
  readonly waitingSlot: boolean;
  readonly suspectedStuck: boolean;
  readonly lastLiveness?: HarnessLivenessInfo;
  readonly queuedFollowUps: readonly string[];
  readonly stream: BackgroundTaskLiveStream;
}

export interface SessionTurnFinishedEvent {
  readonly session: Session;
  readonly outcome: 'completed' | 'cancelled' | 'failed';
  readonly replyText?: string;
  readonly replyId?: string;
  readonly error?: string;
  readonly durationMs: number;
  readonly droppedFollowUps?: readonly string[];
  readonly result?: SendMessageResult;
  readonly meta?: SessionTurnMetadata;
}

export type SessionRunnerEvent =
  | { readonly kind: 'started'; readonly session: Session; readonly view: SessionLiveView }
  | { readonly kind: 'updated'; readonly sessionId: string; readonly view: SessionLiveView }
  | { readonly kind: 'cancelled'; readonly sessionId: string }
  | { readonly kind: 'finished'; readonly event: SessionTurnFinishedEvent };

export interface SessionTurnHandle {
  readonly session: Session;
  readonly queuedFollowUp: boolean;
  readonly queuePosition: number;
  readonly promise: Promise<SessionTurnFinishedEvent>;
}

interface QueuedSessionTurn {
  readonly input: string;
  readonly displayInput: string;
  readonly attachedFiles?: readonly string[];
  readonly activatedSkills?: readonly string[];
  readonly agentMode?: AgentMode;
  readonly activeTaskId?: string;
  readonly activeTaskCode?: string;
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly injectWorkspaceContext?: boolean;
  readonly systemPromptOverride?: string;
  readonly disableAutoTaskCreate?: boolean;
  readonly processControl?: OrcProcessControlPort;
  readonly isFocusedSession?: () => boolean;
  readonly mcpProvider?: (session: Session) => Promise<TaskMcpBridgePayload | undefined>;
  readonly prepareTurn?: () => Promise<PreparedSessionTurnOverride | void>;
  readonly onEvent?: (event: HarnessEvent) => void;
  readonly onAskPermission?: InteractivePermissionPrompt;
  readonly meta?: SessionTurnMetadata;
  readonly resolveTurn: (event: SessionTurnFinishedEvent) => void;
}

interface ActiveSessionJob {
  readonly sessionId: string;
  readonly domainId: string;
  readonly sessionKind: SessionKind;
  readonly controller: AbortController;
  readonly startedAt: number;
  lastActivityAt: number;
  userInput: string;
  attachedFiles?: readonly string[] | undefined;
  activatedSkills?: readonly string[] | undefined;
  taskRefs?: readonly { readonly code: string; readonly title?: string }[] | undefined;
  activeToolName?: string | undefined;
  waitingApproval: boolean;
  waitingSlot: boolean;
  suspectedStuck: boolean;
  lastLiveness?: HarnessLivenessInfo | undefined;
  cancelled?: boolean;
  readonly followUpQueue: QueuedSessionTurn[];
  stream: BackgroundTaskLiveStream;
  promise: Promise<SessionTurnFinishedEvent>;
}

function wrapSessionProcessControl(
  upstream: OrcProcessControlPort | undefined,
  isFocusedSession: (() => boolean) | undefined,
  onMutated: () => void,
): OrcProcessControlPort | undefined {
  if (!upstream) return undefined;
  return {
    getState: () => upstream.getState(),
    ...(upstream.isReadOnlyCommand
      ? { isReadOnlyCommand: (cmd: string) => upstream.isReadOnlyCommand!(cmd) }
      : {}),
    executeCommand: (cmd: string) => upstream.executeCommand(cmd),
    // Background (non-focused) sessions must never hijack foreground TUI focus or switch work mode
    selectTask: (taskRef) => {
      if (isFocusedSession?.()) {
        upstream.selectTask?.(taskRef);
      } else {
        onMutated();
        upstream.onStateChanged?.();
      }
    },
    switchMode: (mode, boardTab) => {
      if (isFocusedSession?.()) {
        upstream.switchMode?.(mode, boardTab);
      } else {
        onMutated();
        upstream.onStateChanged?.();
      }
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

function clearSessionStuckState(job: ActiveSessionJob): void {
  job.lastActivityAt = Date.now();
  job.suspectedStuck = false;
  job.lastLiveness = undefined;
  job.stream.livenessNote = undefined;
  job.stream.suspectedStuck = false;
}

function applyHarnessEventToSessionStream(job: ActiveSessionJob, event: HarnessEvent): void {
  const s = job.stream;
  switch (event.type) {
    case 'thought.delta':
      clearSessionStuckState(job);
      s.thinking += event.text;
      break;
    case 'text.delta':
      clearSessionStuckState(job);
      s.text += event.text;
      break;
    case 'tool.started':
      clearSessionStuckState(job);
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
    case 'tool.updated': {
      clearSessionStuckState(job);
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
      clearSessionStuckState(job);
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
      clearSessionStuckState(job);
      s.planEntries = event.entries;
      break;
    case 'agent.liveness':
      if (event.liveness.status === 'active') {
        clearSessionStuckState(job);
      } else {
        job.lastLiveness = event.liveness;
        const waitingInput = Boolean(
          event.liveness.waitingForInput ||
            event.liveness.blockedChildren?.some((c) => c.waitingForInput),
        );
        if (event.liveness.status === 'suspected_stuck' || waitingInput) {
          job.suspectedStuck = true;
          s.suspectedStuck = true;
          s.livenessNote = event.liveness.message ?? '疑似卡死，等待人工确认';
        } else {
          s.livenessNote = event.liveness.message ?? 'ACP agent active';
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
 * Per-session non-blocking concurrent execution pool for Chat, Orchestrator, and Sage sessions.
 *
 * Replaces single global TUI `busy` locking: each session runs with its own AbortController,
 * live streaming buffer, per-session follow-up queue, and isolated approval/IPC scope, so
 * users can run multiple Sage/Orchestrator/Chat sessions simultaneously and switch freely.
 */
export class SessionRunnerService {
  private readonly activeJobs = new Map<string, ActiveSessionJob>();
  private readonly listeners = new Set<(event: SessionRunnerEvent) => void>();

  constructor(
    private readonly store: SqliteStore,
    private readonly chat: ChatService,
  ) {}

  subscribe(listener: (event: SessionRunnerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: SessionRunnerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener failures must never disrupt session execution
      }
    }
  }

  private buildLiveView(job: ActiveSessionJob): SessionLiveView {
    const fresh = this.store.getSession(job.sessionId);
    return {
      sessionId: job.sessionId,
      domainId: job.domainId,
      sessionKind: job.sessionKind,
      sessionTitle: fresh?.title ?? job.sessionId,
      userInput: job.userInput,
      ...(job.attachedFiles ? { attachedFiles: job.attachedFiles } : {}),
      ...(job.activatedSkills ? { activatedSkills: job.activatedSkills } : {}),
      ...(job.taskRefs ? { taskRefs: job.taskRefs } : {}),
      startedAt: job.startedAt,
      lastActivityAt: job.lastActivityAt,
      ...(job.activeToolName ? { activeToolName: job.activeToolName } : {}),
      waitingApproval: job.waitingApproval,
      waitingSlot: job.waitingSlot,
      suspectedStuck: job.suspectedStuck,
      ...(job.lastLiveness ? { lastLiveness: job.lastLiveness } : {}),
      queuedFollowUps: job.followUpQueue.map((q) => q.displayInput),
      stream: job.stream,
    };
  }

  getRunningCount(): number {
    return this.activeJobs.size;
  }

  isSessionRunning(sessionId: string): boolean {
    return this.activeJobs.has(sessionId);
  }

  getLiveView(sessionId: string): SessionLiveView | undefined {
    const job = this.activeJobs.get(sessionId);
    return job ? this.buildLiveView(job) : undefined;
  }

  listRunningViews(domainId?: string): SessionLiveView[] {
    const views: SessionLiveView[] = [];
    for (const job of this.activeJobs.values()) {
      if (domainId && job.domainId !== domainId) continue;
      views.push(this.buildLiveView(job));
    }
    return views;
  }

  getSuspectedStuckCount(domainId?: string): number {
    let count = 0;
    for (const job of this.activeJobs.values()) {
      if (domainId && job.domainId !== domainId) continue;
      if (job.suspectedStuck) count += 1;
    }
    return count;
  }

  setWaitingApproval(sessionId: string, waiting: boolean): void {
    const job = this.activeJobs.get(sessionId);
    if (!job || job.waitingApproval === waiting) return;
    job.waitingApproval = waiting;
    this.emit({
      kind: 'updated',
      sessionId: job.sessionId,
      view: this.buildLiveView(job),
    });
  }

  dispatchTurn(options: DispatchSessionTurnOptions): SessionTurnHandle {
    const cleanInput = options.input.trim();
    if (!cleanInput) {
      throw new Error('Session turn input cannot be empty.');
    }
    const session = this.chat.getSession(options.sessionId);
    const displayInput = options.displayInput?.trim() || cleanInput;

    let resolveTurn!: (event: SessionTurnFinishedEvent) => void;
    const turnPromise = new Promise<SessionTurnFinishedEvent>((resolve) => {
      resolveTurn = resolve;
    });

    const turn: QueuedSessionTurn = {
      input: cleanInput,
      displayInput,
      ...(options.attachedFiles ? { attachedFiles: options.attachedFiles } : {}),
      ...(options.activatedSkills ? { activatedSkills: options.activatedSkills } : {}),
      ...(options.agentMode ? { agentMode: options.agentMode } : {}),
      ...(options.activeTaskId ? { activeTaskId: options.activeTaskId } : {}),
      ...(options.activeTaskCode ? { activeTaskCode: options.activeTaskCode } : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.outputMode ? { outputMode: options.outputMode } : {}),
      ...(options.injectWorkspaceContext !== undefined
        ? { injectWorkspaceContext: options.injectWorkspaceContext }
        : {}),
      ...(options.systemPromptOverride ? { systemPromptOverride: options.systemPromptOverride } : {}),
      ...(options.disableAutoTaskCreate !== undefined
        ? { disableAutoTaskCreate: options.disableAutoTaskCreate }
        : {}),
      ...(options.processControl ? { processControl: options.processControl } : {}),
      ...(options.isFocusedSession ? { isFocusedSession: options.isFocusedSession } : {}),
      ...(options.mcpProvider ? { mcpProvider: options.mcpProvider } : {}),
      ...(options.prepareTurn ? { prepareTurn: options.prepareTurn } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      ...(options.meta ? { meta: options.meta } : {}),
      resolveTurn,
    };

    const existing = this.activeJobs.get(session.id);
    if (existing && !existing.cancelled) {
      existing.followUpQueue.push(turn);
      this.emit({
        kind: 'updated',
        sessionId: existing.sessionId,
        view: this.buildLiveView(existing),
      });
      return {
        session,
        queuedFollowUp: true,
        queuePosition: existing.followUpQueue.length,
        promise: turnPromise,
      };
    }

    const controller = new AbortController();
    const now = Date.now();
    const job: ActiveSessionJob = {
      sessionId: session.id,
      domainId: session.domainId,
      sessionKind: session.kind,
      controller,
      startedAt: now,
      lastActivityAt: now,
      userInput: displayInput,
      ...(options.attachedFiles ? { attachedFiles: options.attachedFiles } : {}),
      ...(options.activatedSkills ? { activatedSkills: options.activatedSkills } : {}),
      ...(options.meta?.taskRefs ? { taskRefs: options.meta.taskRefs } : {}),
      waitingApproval: false,
      waitingSlot: false,
      suspectedStuck: false,
      followUpQueue: [],
      stream: makeFreshLiveStream(options.agentLabel ?? session.kind),
      promise: Promise.resolve({
        session,
        outcome: 'completed',
        durationMs: 0,
      }),
    };

    const executeLoop = async (): Promise<SessionTurnFinishedEvent> => {
      let currentTurn: QueuedSessionTurn | undefined = turn;
      let turnIndex = 0;
      let latestSession = session;
      let lastOutcome: 'completed' | 'cancelled' | 'failed' = 'completed';
      let lastResult: SendMessageResult | undefined;
      let lastError: string | undefined;
      let lastMeta: SessionTurnMetadata | undefined = turn.meta;
      let droppedFollowUps: readonly string[] | undefined;

      try {
        while (currentTurn) {
          if (controller.signal.aborted || job.cancelled) {
            lastOutcome = 'cancelled';
            break;
          }

          latestSession = this.store.getSession(job.sessionId) ?? latestSession;
          const prepared = currentTurn.prepareTurn ? await currentTurn.prepareTurn() : undefined;
          if (controller.signal.aborted || job.cancelled) {
            lastOutcome = 'cancelled';
            break;
          }
          if (prepared?.skip) {
            currentTurn.resolveTurn({
              session: latestSession,
              outcome: 'completed',
              durationMs: 0,
            });
            const nextQueued = job.followUpQueue.shift();
            currentTurn = nextQueued;
            continue;
          }

          const effectiveTurn: QueuedSessionTurn = prepared
            ? {
                ...currentTurn,
                ...(prepared.input !== undefined ? { input: prepared.input } : {}),
                ...(prepared.displayInput !== undefined ? { displayInput: prepared.displayInput } : {}),
                ...(prepared.attachedFiles !== undefined ? { attachedFiles: prepared.attachedFiles } : {}),
                ...(prepared.activatedSkills !== undefined ? { activatedSkills: prepared.activatedSkills } : {}),
                ...(prepared.permissionMode !== undefined ? { permissionMode: prepared.permissionMode } : {}),
                ...(prepared.reasoningEffort !== undefined ? { reasoningEffort: prepared.reasoningEffort } : {}),
                ...(prepared.outputMode !== undefined ? { outputMode: prepared.outputMode } : {}),
                ...(prepared.overrideBinding !== undefined ? { overrideBinding: prepared.overrideBinding } : {}),
                ...(prepared.injectWorkspaceContext !== undefined
                  ? { injectWorkspaceContext: prepared.injectWorkspaceContext }
                  : {}),
                ...(prepared.systemPromptOverride !== undefined
                  ? { systemPromptOverride: prepared.systemPromptOverride }
                  : {}),
              }
            : currentTurn;

          const turnStartedAt = Date.now();
          lastMeta = effectiveTurn.meta;
          job.userInput = effectiveTurn.displayInput;
          job.attachedFiles = effectiveTurn.attachedFiles;
          job.activatedSkills = effectiveTurn.activatedSkills;
          job.taskRefs = effectiveTurn.meta?.taskRefs;
          job.activeToolName = undefined;
          if (turnIndex > 0) {
            job.stream = makeFreshLiveStream(effectiveTurn.agentLabel ?? job.stream.agentLabel);
            this.emit({
              kind: 'updated',
              sessionId: job.sessionId,
              view: this.buildLiveView(job),
            });
          }
          turnIndex += 1;

          const mcpPayload = effectiveTurn.mcpProvider
            ? await effectiveTurn.mcpProvider(latestSession).catch(() => undefined)
            : undefined;

          const activeTurn = effectiveTurn;
          const wrappedAsk: InteractivePermissionPrompt | undefined = activeTurn.onAskPermission
            ? (req, kind) => {
                if (controller.signal.aborted) return Promise.resolve('deny');
                this.setWaitingApproval(job.sessionId, true);
                const p = activeTurn.onAskPermission!(req, kind);
                void p.then(
                  () => this.setWaitingApproval(job.sessionId, false),
                  () => this.setWaitingApproval(job.sessionId, false),
                );
                return p;
              }
            : undefined;

          const scopedProcessControl = wrapSessionProcessControl(
            activeTurn.processControl,
            activeTurn.isFocusedSession,
            () => {
              this.emit({
                kind: 'updated',
                sessionId: job.sessionId,
                view: this.buildLiveView(job),
              });
            },
          );

          const sendPromise = this.chat.sendMessage({
            sessionId: job.sessionId,
            input: activeTurn.input,
            displayInput: activeTurn.displayInput,
            ...(activeTurn.agentMode ? { agentMode: activeTurn.agentMode } : {}),
            ...(activeTurn.activeTaskId ? { activeTaskId: activeTurn.activeTaskId } : {}),
            ...(activeTurn.activeTaskCode ? { activeTaskCode: activeTurn.activeTaskCode } : {}),
            ...(activeTurn.overrideBinding ? { overrideBinding: activeTurn.overrideBinding } : {}),
            ...(activeTurn.permissionMode ? { permissionMode: activeTurn.permissionMode } : {}),
            ...(activeTurn.reasoningEffort ? { reasoningEffort: activeTurn.reasoningEffort } : {}),
            ...(activeTurn.outputMode ? { outputMode: activeTurn.outputMode } : {}),
            ...(activeTurn.injectWorkspaceContext !== undefined
              ? { injectWorkspaceContext: activeTurn.injectWorkspaceContext }
              : {}),
            ...(activeTurn.systemPromptOverride
              ? { systemPromptOverride: activeTurn.systemPromptOverride }
              : {}),
            ...(activeTurn.disableAutoTaskCreate !== undefined
              ? { disableAutoTaskCreate: activeTurn.disableAutoTaskCreate }
              : {}),
            ...(scopedProcessControl ? { processControl: scopedProcessControl } : {}),
            ...(mcpPayload?.mcpServers ? { mcpServers: mcpPayload.mcpServers } : {}),
            ...(mcpPayload?.extraEnvOverrides
              ? { extraEnvOverrides: mcpPayload.extraEnvOverrides }
              : {}),
            signal: controller.signal,
            onEvent: (ev) => {
              if (controller.signal.aborted || job.cancelled) return;
              applyHarnessEventToSessionStream(job, ev);
              activeTurn.onEvent?.(ev);
              this.emit({
                kind: 'updated',
                sessionId: job.sessionId,
                view: this.buildLiveView(job),
              });
            },
            ...(wrappedAsk ? { onAskPermission: wrappedAsk } : {}),
          });
          // Prevent unhandled rejection if abort wins the race while the underlying harness winds down
          sendPromise.catch(() => {});

          const res = await new Promise<SendMessageResult | undefined>((resolve, reject) => {
            if (controller.signal.aborted || job.cancelled) {
              resolve(undefined);
              return;
            }
            const onAbort = () => resolve(undefined);
            controller.signal.addEventListener('abort', onAbort, { once: true });
            sendPromise.then(
              (val) => {
                controller.signal.removeEventListener('abort', onAbort);
                resolve(val);
              },
              (err) => {
                controller.signal.removeEventListener('abort', onAbort);
                if (controller.signal.aborted || job.cancelled) {
                  resolve(undefined);
                } else {
                  reject(err);
                }
              },
            );
          });

          if (!res || controller.signal.aborted || job.cancelled) {
            job.stream.status = 'cancelled';
            lastOutcome = 'cancelled';
            break;
          }

          latestSession = res.session;
          lastResult = res;
          job.stream.agentLabel = `${res.agentRef}${res.model ? `@${res.model}` : ''}`;
          if (!job.stream.text && res.reply.content) job.stream.text = res.reply.content;
          if (!job.stream.thinking && res.reply.thinking) job.stream.thinking = res.reply.thinking;
          const tot =
            res.usage.totalTokens ??
            ((res.usage.inputTokens ?? 0) + (res.usage.outputTokens ?? 0));
          if (tot > 0) job.stream.tokens = tot;
          job.stream.durationMs = Date.now() - turnStartedAt;
          for (const w of res.warnings) {
            if (!job.stream.warnings.includes(w)) job.stream.warnings.push(w);
          }
          job.activeToolName = undefined;

          if (controller.signal.aborted || job.cancelled || res.stopReason === 'cancelled') {
            job.stream.status = 'cancelled';
            lastOutcome = 'cancelled';
            break;
          }
          if (res.stopReason === 'error') {
            job.stream.status = 'error';
            lastOutcome = 'failed';
            lastError = 'Agent turn stopped with error.';
            break;
          }

          job.stream.status = 'done';
          lastOutcome = 'completed';

          const completedTurn = currentTurn;
          const turnDurationMs = Date.now() - turnStartedAt;
          const nextQueued = job.followUpQueue.shift();
          if (nextQueued) {
            completedTurn.resolveTurn({
              session: latestSession,
              outcome: 'completed',
              ...(res.reply.content ? { replyText: res.reply.content } : {}),
              ...(res.reply.id ? { replyId: res.reply.id } : {}),
              durationMs: turnDurationMs,
              result: res,
              ...(lastMeta ? { meta: lastMeta } : {}),
            });
            currentTurn = nextQueued;
            continue;
          }
          currentTurn = undefined;
          completedTurn.resolveTurn({
            session: latestSession,
            outcome: 'completed',
            ...(res.reply.content ? { replyText: res.reply.content } : {}),
            ...(res.reply.id ? { replyId: res.reply.id } : {}),
            durationMs: turnDurationMs,
            result: res,
            ...(lastMeta ? { meta: lastMeta } : {}),
          });
        }
      } catch (err) {
        const aborted = Boolean(controller.signal.aborted || job.cancelled);
        const msg = formatAgentErrorMessage(err instanceof Error ? err.message : String(err));
        lastOutcome = aborted ? 'cancelled' : 'failed';
        lastError = aborted ? undefined : msg;
        job.stream.status = aborted ? 'cancelled' : 'error';
        if (!aborted) job.stream.errorMessage = msg;
        job.stream.durationMs = Date.now() - job.startedAt;
        job.activeToolName = undefined;
      } finally {
        if (this.activeJobs.get(job.sessionId) === job) {
          this.activeJobs.delete(job.sessionId);
        }
        const remaining = job.followUpQueue.splice(0);
        if (remaining.length > 0 && lastOutcome !== 'completed') {
          droppedFollowUps = remaining.map((q) => q.displayInput);
        }
        const freshForDropped = this.store.getSession(job.sessionId) ?? latestSession;
        for (const dropped of remaining) {
          dropped.resolveTurn({
            session: freshForDropped,
            outcome: 'cancelled',
            durationMs: 0,
          });
        }
      }

      const freshSession = this.store.getSession(job.sessionId) ?? latestSession;
      const finishedEvent: SessionTurnFinishedEvent = {
        session: freshSession,
        outcome: lastOutcome,
        ...(lastResult?.reply.content ? { replyText: lastResult.reply.content } : {}),
        ...(lastResult?.reply.id ? { replyId: lastResult.reply.id } : {}),
        ...(lastError ? { error: lastError } : {}),
        durationMs: Date.now() - job.startedAt,
        ...(droppedFollowUps && droppedFollowUps.length > 0 ? { droppedFollowUps } : {}),
        ...(lastResult ? { result: lastResult } : {}),
        ...(lastMeta ? { meta: lastMeta } : {}),
      };

      if (currentTurn) {
        currentTurn.resolveTurn(finishedEvent);
      }

      this.emit({
        kind: 'finished',
        event: finishedEvent,
      });

      return finishedEvent;
    };

    this.activeJobs.set(session.id, job);
    this.emit({
      kind: 'started',
      session,
      view: this.buildLiveView(job),
    });

    job.promise = executeLoop();

    return {
      session,
      queuedFollowUp: false,
      queuePosition: 0,
      promise: turnPromise,
    };
  }

  cancelSession(sessionId: string): {
    readonly cancelled: boolean;
    readonly droppedFollowUps: readonly string[];
  } {
    const job = this.activeJobs.get(sessionId);
    if (!job) {
      return { cancelled: false, droppedFollowUps: [] };
    }
    job.cancelled = true;
    const droppedTurns = job.followUpQueue.splice(0);
    const droppedFollowUps = droppedTurns.map((q) => q.displayInput);
    const freshSession = this.store.getSession(job.sessionId);
    if (freshSession) {
      for (const dt of droppedTurns) {
        dt.resolveTurn({ session: freshSession, outcome: 'cancelled', durationMs: 0 });
      }
    }
    job.stream.status = 'cancelled';
    job.activeToolName = undefined;
    job.controller.abort();
    this.emit({ kind: 'cancelled', sessionId: job.sessionId });
    return { cancelled: true, droppedFollowUps };
  }

  async cancelAll(): Promise<void> {
    const jobs = [...this.activeJobs.values()];
    for (const job of jobs) {
      job.cancelled = true;
      const dropped = job.followUpQueue.splice(0);
      const freshSession = this.store.getSession(job.sessionId);
      if (freshSession) {
        for (const dt of dropped) {
          dt.resolveTurn({ session: freshSession, outcome: 'cancelled', durationMs: 0 });
        }
      }
      job.controller.abort();
    }
    await Promise.allSettled(jobs.map((j) => j.promise));
    this.activeJobs.clear();
  }
}

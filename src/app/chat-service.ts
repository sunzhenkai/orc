import path from 'node:path';
import type { HarnessEvent, HarnessMessage, HarnessUsage } from 'harnix';
import type {
  AgentExecutionPort,
  InteractivePermissionPrompt,
} from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  applyAcpTurnOutputModeDirective,
  buildOutputModeSystemPrompt,
  normalizeOutputMode,
  type OutputMode,
} from '../domain/output-mode.js';
import {
  buildAcpTurnPhaseGateDirective,
  DEFAULT_UI_PREFERENCES,
  isTaskWorkspaceWriteGated,
  normalizePermissionMode,
  resolveEffectivePhaseGate,
  type AgentBinding,
  type Domain,
  type PermissionMode,
  type ReasoningEffort,
  type Session,
  type StoredMessage,
  type Task,
  type TaskPhaseGate,
  type UiPreferences,
} from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { DomainService } from './domain-service.js';
import type { RoleService } from './role-service.js';
import type { OrchestratorTurnTracker, TaskTrackerService } from './task-tracker-service.js';
import type { WorkspaceService } from './workspace-service.js';
import type { WorktreeService } from './worktree-service.js';
import {
  resolveToolTierFromMap,
  type AgentPluginRegistry,
} from '../plugins/registry.js';
import type { AgentMode, OrcProcessControlPort } from '../plugins/types.js';

export const EMPTY_REPLY_AFTER_PERMISSION_DENIAL_PREFIX =
  'Empty reply after permission denial:';

const UI_PREFERENCES_KEY = 'ui_preferences';

export interface MainDeckTurnHooks {
  onTaskCreated?: (task: Task) => void;
  onTaskDispatched?: (taskId: string) => void;
}

export interface SendMessageOptions {
  readonly sessionId: string;
  readonly input: string;
  readonly displayInput?: string;
  readonly overrideBinding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly dangerGuard?: boolean;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly disableOutputMode?: boolean;
  readonly disableAutoTaskCreate?: boolean;
  readonly mainDeckNonBlocking?: boolean;
  readonly mainDeckHooks?: MainDeckTurnHooks;
  readonly injectWorkspaceContext?: boolean;
  readonly systemPromptOverride?: string;
  readonly agentMode?: AgentMode;
  readonly activeTaskId?: string;
  readonly activeTaskCode?: string;
  readonly subtaskKey?: string;
  readonly processControl?: OrcProcessControlPort;
  readonly mcpServers?: readonly unknown[];
  readonly extraEnvOverrides?: Readonly<Record<string, string>>;
  readonly disablePlugins?: boolean;
  readonly skipUserMessagePersist?: boolean;
  readonly skipEmptyAssistantMessagePersist?: boolean;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export interface DeniedPermissionRecord {
  readonly requestId: string;
  readonly toolName?: string;
  readonly toolTitle?: string;
  readonly reason?: string;
}

export interface SessionUsageSummary {
  readonly messageCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly turns: number;
  readonly toolCalls: number;
}

export interface SendMessageResult {
  readonly session: Session;
  readonly reply: StoredMessage;
  readonly runId: string;
  readonly agentRef: string;
  readonly model?: string;
  readonly usage: HarnessUsage;
  readonly warnings: readonly string[];
  readonly activatedSkills: readonly string[];
  readonly deniedPermissions?: readonly DeniedPermissionRecord[];
  readonly toolCallCount?: number;
  readonly stopReason?: string;
  readonly activeTask?: Task;
  readonly autoCreatedTask?: Task;
  readonly escalatedToBackgroundTask?: Task;
}

export function storedMessagesToHistory(messages: readonly StoredMessage[]): HarnessMessage[] {
  const history: HarnessMessage[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      history.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      history.push({
        role: 'assistant',
        content: m.content,
        ...(m.thinking ? { thinking: m.thinking } : {}),
      });
    } else if (m.role === 'system') {
      history.push({ role: 'system', content: m.content });
    }
  }
  return history;
}

export class ChatService {
  private readonly lastAppliedOutputModeBySession = new Map<string, OutputMode>();
  private readonly lastAppliedPhaseGateBySession = new Map<string, TaskPhaseGate>();
  private taskTracker: TaskTrackerService | undefined;
  private worktrees: WorktreeService | undefined;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    private readonly workspace?: WorkspaceService,
    private readonly plugins?: AgentPluginRegistry,
    private readonly roles?: RoleService,
  ) {}

  setTaskTracker(tracker: TaskTrackerService): void {
    this.taskTracker = tracker;
  }

  setWorktrees(worktrees: WorktreeService): void {
    this.worktrees = worktrees;
  }

  createChatSession(options?: {
    readonly domainSlug?: string;
    readonly title?: string;
    readonly binding?: AgentBinding;
    readonly cwd?: string;
  }): Session {
    const domain = this.domains.resolve(options?.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options?.cwd);
    return this.store.createSession({
      domainId: domain.id,
      kind: 'chat',
      title: options?.title?.trim() || 'New Chat',
      ...(options?.binding ? { binding: options.binding } : {}),
      cwd,
    });
  }

  getOrCreateLatestChatSession(domain: Domain, cwd?: string): Session {
    const targetCwd = this.domains.resolveCwd(domain, cwd);
    const existing = this.store
      .listSessions(domain.id, 'chat')
      .find((session) => path.resolve(session.cwd) === targetCwd);
    if (existing) return existing;
    return this.createChatSession({
      domainSlug: domain.slug,
      cwd: targetCwd,
    });
  }

  listChatSessions(domainSlug?: string): Session[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listSessions(domain.id, 'chat');
  }

  createOrchestratorSession(options?: {
    readonly domainSlug?: string;
    readonly title?: string;
    readonly taskId?: string;
    readonly binding?: AgentBinding;
    readonly cwd?: string;
  }): Session {
    const domain = this.domains.resolve(options?.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options?.cwd);
    return this.store.createSession({
      domainId: domain.id,
      kind: 'orchestrator',
      ...(options?.taskId ? { taskId: options.taskId } : {}),
      title: options?.title?.trim() || 'Orchestrator',
      ...(options?.binding ? { binding: options.binding } : {}),
      cwd,
    });
  }

  getOrCreateOrchestratorSession(domain: Domain, cwd?: string): Session {
    const targetCwd = this.domains.resolveCwd(domain, cwd);
    const existing = this.store
      .listSessions(domain.id, 'orchestrator')
      .find((session) => path.resolve(session.cwd) === targetCwd);
    if (existing) return existing;
    return this.createOrchestratorSession({
      domainSlug: domain.slug,
      cwd: targetCwd,
    });
  }

  listOrchestratorSessions(domainSlug?: string): Session[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listSessions(domain.id, 'orchestrator');
  }

  createSageSession(options?: {
    readonly domainSlug?: string;
    readonly title?: string;
    readonly taskId?: string;
    readonly binding?: AgentBinding;
    readonly cwd?: string;
  }): Session {
    const domain = this.domains.resolve(options?.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options?.cwd);
    return this.store.createSession({
      domainId: domain.id,
      kind: 'sage',
      ...(options?.taskId ? { taskId: options.taskId } : {}),
      title: options?.title?.trim() || 'Sage',
      ...(options?.binding ? { binding: options.binding } : {}),
      cwd,
    });
  }

  getOrCreateSageSession(domain: Domain, cwd?: string): Session {
    const targetCwd = this.domains.resolveCwd(domain, cwd);
    const existing = this.store
      .listSessions(domain.id, 'sage')
      .find((session) => path.resolve(session.cwd) === targetCwd);
    if (existing) return existing;
    return this.createSageSession({
      domainSlug: domain.slug,
      cwd: targetCwd,
    });
  }

  listSageSessions(domainSlug?: string): Session[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listSessions(domain.id, 'sage');
  }

  bindSessionTask(sessionId: string, taskId: string | null): Session {
    return this.store.updateSession(sessionId, { taskId });
  }

  getSession(sessionId: string): Session {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session '${sessionId}' not found`);
    return session;
  }

  listMessages(sessionId: string): StoredMessage[] {
    return this.store.listMessages(sessionId);
  }

  getSessionUsageSummary(sessionId: string): SessionUsageSummary {
    const messages = this.store.listMessages(sessionId);
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let turns = 0;
    let toolCalls = 0;
    for (const msg of messages) {
      if (!msg.usage) continue;
      inputTokens += msg.usage.inputTokens ?? 0;
      outputTokens += msg.usage.outputTokens ?? 0;
      totalTokens +=
        msg.usage.totalTokens ?? (msg.usage.inputTokens ?? 0) + (msg.usage.outputTokens ?? 0);
      turns += msg.usage.turns ?? 0;
      toolCalls += msg.usage.toolCalls ?? 0;
    }
    return {
      messageCount: messages.length,
      inputTokens,
      outputTokens,
      totalTokens,
      turns,
      toolCalls,
    };
  }

  private resolveDefaultContextInjection(): boolean {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return raw?.injectWorkspaceContext ?? DEFAULT_UI_PREFERENCES.injectWorkspaceContext;
  }

  private resolveDefaultOutputMode(): OutputMode {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return normalizeOutputMode(raw?.outputMode);
  }

  private resolveAutoTrackOrchestratorTasks(): boolean {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return raw?.autoTrackOrchestratorTasks ?? DEFAULT_UI_PREFERENCES.autoTrackOrchestratorTasks;
  }

  private resolveFallbackPermissionMode(taskId?: string): PermissionMode {
    if (taskId) {
      const task = this.store.getTaskById(taskId);
      if (task?.permissionMode) return task.permissionMode;
    }
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return normalizePermissionMode(raw?.permissionMode) ?? DEFAULT_UI_PREFERENCES.permissionMode;
  }

  private resolveDangerGuard(): boolean {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return typeof raw?.dangerGuard === 'boolean'
      ? raw.dangerGuard
      : DEFAULT_UI_PREFERENCES.dangerGuard;
  }

  async sendMessage(options: SendMessageOptions): Promise<SendMessageResult> {
    const session = this.getSession(options.sessionId);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    const initialBoundTaskId = options.activeTaskId ?? session.taskId;
    const initialBoundTask = initialBoundTaskId
      ? this.store.getTaskById(initialBoundTaskId)
      : undefined;

    const effectiveAgentMode: AgentMode =
      options.agentMode ??
      (session.kind === 'subtask'
        ? 'subtask'
        : session.kind === 'sage' ||
            (session.kind === 'task_orchestrator' && initialBoundTask?.policy.workflow === 'sage')
          ? 'sage'
          : session.kind === 'orchestrator' || session.kind === 'task_orchestrator'
            ? 'orchestrator'
            : 'chat');

    const isTaskDrivingMode = effectiveAgentMode === 'orchestrator' || effectiveAgentMode === 'sage';

    const orchestratorRoleBinding =
      isTaskDrivingMode && !options.overrideBinding && !session.binding
        ? this.roles?.getRoleBinding('orchestrator')
        : undefined;

    const inheritedPermissionMode =
      options.permissionMode ??
      options.overrideBinding?.permissionMode ??
      session.binding?.permissionMode ??
      this.resolveFallbackPermissionMode(initialBoundTaskId);

    const resolved = this.agents.resolveBinding({
      domain,
      ...(session.binding
        ? { sessionBinding: session.binding }
        : orchestratorRoleBinding
          ? { sessionBinding: orchestratorRoleBinding }
          : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      permissionModeOverride: inheritedPermissionMode,
    });

    const priorMessages = this.store.listMessages(session.id);
    const history = storedMessagesToHistory(priorMessages);

    const persistedUserText = options.displayInput ?? options.input;
    const injectWorkspaceContext =
      options.injectWorkspaceContext ?? this.resolveDefaultContextInjection();

    let workspaceSystemPrompt: string | undefined;
    let readonlyAllowedRoots: readonly string[] = [];
    let modelInput = options.input;
    let activatedSkills: readonly string[] = [];
    const preWarnings: string[] = [];

    if (this.workspace) {
      const runtimeCtx = await this.workspace.buildRuntimeContext(session.cwd, {
        harnessKind: resolved.binding.harnessKind,
        injectWorkspaceContext,
      });
      workspaceSystemPrompt = runtimeCtx.systemPrompt;
      readonlyAllowedRoots = runtimeCtx.readonlyAllowedRoots;

      const skillRes = await this.workspace.resolveSkillReferences(
        session.cwd,
        options.input,
        runtimeCtx.skills,
      );
      modelInput = skillRes.augmentedInput;
      activatedSkills = skillRes.references.map((r) => r.skill.name);
      preWarnings.push(...skillRes.warnings);
    }

    // Auto-title fresh interactive sessions from the first real user prompt
    // (skip internal digest/auto-summary synthetic prompts; keep clean title without expanded skill bodies)
    const isDefaultSessionTitle =
      (session.kind === 'chat' && session.title === 'New Chat') ||
      (session.kind === 'orchestrator' && session.title === 'Orchestrator') ||
      (session.kind === 'sage' && session.title === 'Sage');
    if (
      priorMessages.length === 0 &&
      isDefaultSessionTitle &&
      !/^(?:自动总结|自动合并总结|消化后台任务|合并消化)/u.test(persistedUserText.trim())
    ) {
      const compact = persistedUserText.replace(/\s+/gu, ' ').trim().slice(0, 60);
      if (compact) {
        this.store.updateSession(session.id, { title: compact });
      }
    }

    // Persist clean user input so expanded skill bodies do not bloat future history replays
    if (!options.skipUserMessagePersist) {
      this.store.appendMessage({
        sessionId: session.id,
        role: 'user',
        content: persistedUserText,
      });
    }

    const effectivePermissionMode: PermissionMode =
      resolved.binding.permissionMode ?? options.permissionMode ?? 'ask';

    const isMainDeckNonBlocking = Boolean(
      options.mainDeckNonBlocking && isTaskDrivingMode && !initialBoundTaskId,
    );
    let escalatedToBackgroundTask: Task | undefined;
    const combinedController = isMainDeckNonBlocking ? new AbortController() : undefined;
    const forwardUserAbort = (): void => {
      combinedController?.abort(options.signal?.reason);
    };
    if (combinedController && options.signal) {
      if (options.signal.aborted) {
        combinedController.abort(options.signal.reason);
      } else {
        options.signal.addEventListener('abort', forwardUserAbort, { once: true });
      }
    }
    const triggerHandoffAbort = (task: Task): void => {
      if (escalatedToBackgroundTask) return;
      escalatedToBackgroundTask = task;
      combinedController?.abort(new Error(`HANDOFF_TO_BACKGROUND:${task.code}`));
    };

    try {
      // Orchestrator / Sage automatic long-horizon task detection & continuous tracking (never in Chat or Subtask mode)
      const turnTracker: OrchestratorTurnTracker | undefined =
        isTaskDrivingMode && !options.disablePlugins && this.taskTracker
          ? this.taskTracker.beginTurn({
              domainSlug: domain.slug,
              sessionId: session.id,
              cwd: session.cwd,
              userInput: persistedUserText,
              ...(initialBoundTaskId ? { initialTaskId: initialBoundTaskId } : {}),
              ...(effectiveAgentMode === 'sage' ? { workflow: 'sage' } : {}),
              permissionMode: effectivePermissionMode,
              autoTrackEnabled:
                options.disableAutoTaskCreate || effectiveAgentMode === 'sage'
                  ? false
                  : this.resolveAutoTrackOrchestratorTasks(),
              ...(isMainDeckNonBlocking
                ? {
                    mainDeckNonBlocking: true,
                    onEscalateToBackground: triggerHandoffAbort,
                  }
                : {}),
              ...(options.processControl ? { processControl: options.processControl } : {}),
            })
          : undefined;

      if (options.mainDeckHooks && turnTracker) {
        options.mainDeckHooks.onTaskCreated = (task) => turnTracker.onTaskCreatedInMainDeck(task);
        options.mainDeckHooks.onTaskDispatched = (taskId) =>
          turnTracker.onTaskDispatchedInMainDeck(taskId);
      }

      const trackedTaskId =
        turnTracker?.getActiveTaskId() ??
        turnTracker?.getEscalatedToBackgroundTask()?.id ??
        initialBoundTaskId;

      const run = this.store.createRun({
        sessionId: session.id,
        ...(trackedTaskId ? { taskId: trackedTaskId } : {}),
        ...(session.subtaskId ? { subtaskId: session.subtaskId } : {}),
        harnessKind: resolved.binding.harnessKind,
        agentRef: resolved.agentRef,
        ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
      });
      turnTracker?.attachRun(run.id);

      let toolStartedCount = 0;

      const finalizeMainDeckHandoff = (
        handedTask: Task,
        usage: HarnessUsage = {},
      ): SendMessageResult => {
        const freshTask = this.store.getTaskById(handedTask.id) ?? handedTask;
        const handoffText = `已将任务转入后台独立执行：${freshTask.code}（${freshTask.title}），主会话保持空闲。`;
        const reply = this.store.appendMessage({
          sessionId: session.id,
          role: 'assistant',
          content: handoffText,
          usage,
        });
        this.store.finishRun(run.id, { status: 'completed', usage });
        const trackedOutcome = turnTracker?.finishTurn({
          status: 'completed',
          replyText: handoffText,
        });
        const effectiveModel = resolved.binding.model;
        return {
          session: this.getSession(session.id),
          reply,
          runId: run.id,
          agentRef: resolved.agentRef,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          usage,
          warnings: preWarnings,
          activatedSkills,
          toolCallCount: toolStartedCount,
          stopReason: 'end_turn',
          ...(trackedOutcome?.autoCreatedTask
            ? { autoCreatedTask: trackedOutcome.autoCreatedTask }
            : {}),
          escalatedToBackgroundTask: freshTask,
        };
      };

      const preTurnEscalated =
        escalatedToBackgroundTask ?? turnTracker?.getEscalatedToBackgroundTask();
      if (preTurnEscalated) {
        return finalizeMainDeckHandoff(preTurnEscalated);
      }

      // If foreground Orchestrator/Sage just auto-created a task (without escalating to background),
      // provision its isolated worktree BEFORE building plugin context or launching the agent turn.
      const autoCreatedTask = turnTracker?.getAutoCreatedTask();
      if (autoCreatedTask && this.worktrees) {
        await this.worktrees.ensureTaskWorktree(autoCreatedTask.id).catch(() => undefined);
      }

      const refreshedSession = this.store.getSession(session.id) ?? session;
      const effectiveOutputMode: OutputMode = options.disableOutputMode
        ? 'standard'
        : (options.outputMode ?? this.resolveDefaultOutputMode());
      const resolvedTaskId = turnTracker?.getActiveTaskId() ?? initialBoundTaskId;
      const latestTrackedTask = resolvedTaskId ? this.store.getTaskById(resolvedTaskId) : undefined;
      const effectiveCwd =
        latestTrackedTask?.worktree?.status === 'active'
          ? latestTrackedTask.cwd
          : refreshedSession.cwd;
      const cwdDiffersFromSession = path.resolve(effectiveCwd) !== path.resolve(session.cwd);

      if (cwdDiffersFromSession && this.workspace) {
        const wtRuntimeCtx = await this.workspace.buildRuntimeContext(effectiveCwd, {
          harnessKind: resolved.binding.harnessKind,
          injectWorkspaceContext,
        });
        workspaceSystemPrompt = wtRuntimeCtx.systemPrompt;
        readonlyAllowedRoots = wtRuntimeCtx.readonlyAllowedRoots;
      }

      const resolvedTaskCode =
        turnTracker?.getActiveTaskCode() ??
        options.activeTaskCode ??
        (resolvedTaskId ? this.store.getTaskById(resolvedTaskId)?.code : undefined);
      const pluginBundle =
        !options.disablePlugins && this.plugins
          ? this.plugins.resolve({
              mode: effectiveAgentMode,
              domainId: domain.id,
              domainSlug: domain.slug,
              sessionId: session.id,
              ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
              ...(resolvedTaskCode ? { taskCode: resolvedTaskCode } : {}),
              ...(options.subtaskKey ? { subtaskKey: options.subtaskKey } : {}),
              cwd: effectiveCwd,
              permissionMode: effectivePermissionMode,
              outputMode: effectiveOutputMode,
              ...(isMainDeckNonBlocking ? { mainDeckNonBlocking: true } : {}),
              ...(options.processControl ? { processControl: options.processControl } : {}),
              ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
              ...(turnTracker
                ? {
                    getActiveTaskId: () => turnTracker.getActiveTaskId(),
                    getActiveTaskCode: () => turnTracker.getActiveTaskCode(),
                    onTaskCreated: (task) => turnTracker.onTaskCreatedInMainDeck(task),
                    onTaskDispatched: (taskId) => turnTracker.onTaskDispatchedInMainDeck(taskId),
                    onTaskFocused: (task) => turnTracker.onTaskFocused(task),
                    onTrackerSignal: (signal) => turnTracker.onTrackerSignal(signal),
                  }
                : {}),
            })
          : undefined;

      const outputModeSystemPrompt = buildOutputModeSystemPrompt(effectiveOutputMode);

      const pluginsReachable =
        resolved.binding.harnessKind !== 'acp' ||
        Boolean(options.mcpServers && options.mcpServers.length > 0);
      const systemPromptParts = [
        domain.systemPrompt,
        workspaceSystemPrompt,
        pluginsReachable ? pluginBundle?.systemPrompt : undefined,
        options.systemPromptOverride,
        outputModeSystemPrompt,
      ].filter((s): s is string => Boolean(s && s.trim()));
      const systemPrompt =
        systemPromptParts.length > 0 ? systemPromptParts.join('\n\n') : undefined;

      const isContinuingAcpSession =
        resolved.binding.harnessKind === 'acp' &&
        (priorMessages.length > 0 || Boolean(session.acpSessionId));
      const previousAcpOutputMode = this.lastAppliedOutputModeBySession.get(session.id);

      const resolveLiveTaskPhaseGate = (): TaskPhaseGate => {
        const liveId = turnTracker?.getActiveTaskId() ?? resolvedTaskId;
        if (!liveId) return 'none';
        const liveTask = this.store.getTaskById(liveId);
        if (!liveTask) return 'none';
        const plan = this.store.getTaskPlan(liveTask.id, liveTask.activePlanVersion ?? undefined);
        return resolveEffectivePhaseGate(liveTask, { hasApprovedPlan: plan?.status === 'approved' });
      };

      const isWorkspaceReadOnly = isTaskDrivingMode
        ? () => {
            const liveId = turnTracker?.getActiveTaskId() ?? resolvedTaskId;
            if (!liveId) return false;
            const liveTask = this.store.getTaskById(liveId);
            if (!liveTask) return false;
            const plan = this.store.getTaskPlan(
              liveTask.id,
              liveTask.activePlanVersion ?? undefined,
            );
            return isTaskWorkspaceWriteGated(liveTask, {
              hasApprovedPlan: plan?.status === 'approved',
            });
          }
        : undefined;

      // Sage mode is Agent-driven: do NOT inject a mechanical `requireWriteApproval` modal
      // during `exploring`/`draft` under `auto` mode. Dangerous/irreversible actions remain
      // enforced at runtime by `DangerGuard`, and explicit `$epic`/`$research` hard phase gates
      // remain enforced by `isWorkspaceReadOnly`.
      const requireWriteApproval = undefined;

      const effectiveDangerGuard = options.dangerGuard ?? this.resolveDangerGuard();

      const currentPhaseGate = resolveLiveTaskPhaseGate();
      const previousAcpPhaseGate = this.lastAppliedPhaseGateBySession.get(session.id);
      const acpPhaseGateDirective = isContinuingAcpSession
        ? buildAcpTurnPhaseGateDirective(currentPhaseGate, previousAcpPhaseGate)
        : undefined;

      let effectiveModelInput = isContinuingAcpSession
        ? applyAcpTurnOutputModeDirective(modelInput, effectiveOutputMode, previousAcpOutputMode)
        : modelInput;
      if (acpPhaseGateDirective) {
        effectiveModelInput = `${acpPhaseGateDirective}\n\n${effectiveModelInput}`;
      }

      const effectiveAcpSessionId = cwdDiffersFromSession
        ? undefined
        : refreshedSession.acpSessionId;
      let liveAcpSessionId: string | undefined = effectiveAcpSessionId;
      let streamedText = '';
      let streamedThinking = '';
      let toolCompletedCount = 0;
      const activeTools = new Map<string, string>();
      const toolMetaById = new Map<string, { readonly toolName: string; readonly title?: string }>();
      const deniedPermissions: DeniedPermissionRecord[] = [];
      const recentToolLabels: string[] = [];

      const formatToolLabel = (name: string, title?: string): string => {
        const cleanTitle = title?.replace(/\s+/gu, ' ').trim();
        if (!cleanTitle) return name;
        return `${name}(${cleanTitle.length > 64 ? `${cleanTitle.slice(0, 63)}…` : cleanTitle})`;
      };

      const effectiveSignal = combinedController ? combinedController.signal : options.signal;

      try {
        const response = await this.bridge.execute({
          sessionId: session.id,
          ...(effectiveAcpSessionId ? { acpSessionId: effectiveAcpSessionId } : {}),
          cwd: effectiveCwd,
          input: effectiveModelInput,
          ...(systemPrompt ? { systemPrompt } : {}),
          history,
          binding: resolved.binding,
          settings: resolved.settings,
          ...(resolved.provider ? { provider: resolved.provider } : {}),
          ...(pluginBundle && pluginBundle.tools.length > 0
            ? {
                extraTools: pluginBundle.tools,
                toolTierResolver: (toolName: string) =>
                  resolveToolTierFromMap(toolName, pluginBundle.toolTierByName),
              }
            : {}),
          ...(isWorkspaceReadOnly ? { isWorkspaceReadOnly } : {}),
          dangerGuard: effectiveDangerGuard,
          ...(requireWriteApproval ? { requireWriteApproval } : {}),
          ...(options.mcpServers && options.mcpServers.length > 0
            ? { mcpServers: options.mcpServers }
            : {}),
          ...(options.extraEnvOverrides ? { extraEnvOverrides: options.extraEnvOverrides } : {}),
          ...(readonlyAllowedRoots.length > 0 ? { readonlyAllowedRoots } : {}),
          ...(options.reasoningEffort ?? resolved.binding.reasoningEffort
            ? { reasoningEffort: options.reasoningEffort ?? resolved.binding.reasoningEffort }
            : {}),
          ...(domain.envPassthrough ? { extraEnvPassthrough: domain.envPassthrough } : {}),
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
          onEvent: async (event) => {
            if (event.type === 'agent.session_bound' && event.remoteSessionId) {
              if (event.remoteSessionId !== liveAcpSessionId && this.store.getSession(session.id)) {
                liveAcpSessionId = event.remoteSessionId;
                this.store.updateSession(session.id, { acpSessionId: event.remoteSessionId });
              }
            } else if (event.type === 'text.delta') {
              streamedText += event.text;
            } else if (event.type === 'thought.delta') {
              streamedThinking += event.text;
            } else if (event.type === 'tool.started') {
              toolStartedCount += 1;
              const label = formatToolLabel(event.toolName, event.title);
              activeTools.set(event.toolCallId, label);
              toolMetaById.set(event.toolCallId, {
                toolName: event.toolName,
                ...(event.title ? { title: event.title } : {}),
              });
              recentToolLabels.push(label);
              if (recentToolLabels.length > 6) recentToolLabels.shift();
            } else if (event.type === 'tool.completed') {
              toolCompletedCount += 1;
              activeTools.delete(event.toolCallId);
            } else if (event.type === 'permission.requested') {
              toolMetaById.set(event.request.requestId, {
                toolName: event.request.toolName,
                ...(event.request.title ? { title: event.request.title } : {}),
              });
            } else if (event.type === 'permission.resolved' && event.decision.outcome === 'deny') {
              const meta = toolMetaById.get(event.requestId);
              deniedPermissions.push({
                requestId: event.requestId,
                ...(meta?.toolName ? { toolName: meta.toolName } : {}),
                ...(meta?.title ? { toolTitle: meta.title } : {}),
                ...(event.decision.reason ? { reason: event.decision.reason } : {}),
              });
            }

            if (
              event.type === 'tool.started' ||
              event.type === 'tool.completed' ||
              event.type === 'permission.resolved' ||
              event.type === 'run.failed'
            ) {
              if (this.store.getSession(session.id)) {
                this.store.appendRunEvent(run.id, event.type, event as unknown as Record<string, unknown>);
              }
            }
            turnTracker?.onHarnessEvent(event);
            if (options.onEvent) {
              await options.onEvent(event);
            }
          },
          ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
        });

        if (!this.store.getSession(session.id)) {
          throw new Error(`Session '${session.id}' was deleted while running.`);
        }

        if (resolved.binding.harnessKind === 'acp') {
          this.lastAppliedOutputModeBySession.set(session.id, effectiveOutputMode);
          this.lastAppliedPhaseGateBySession.set(session.id, resolveLiveTaskPhaseGate());
          if (resolved.binding.acpAgentId && response.acpModels) {
            this.agents.recordLiveAcpModels(resolved.binding.acpAgentId, response.acpModels);
          }
        }

        if (response.remoteAcpSessionId && response.remoteAcpSessionId !== liveAcpSessionId) {
          liveAcpSessionId = response.remoteAcpSessionId;
          this.store.updateSession(session.id, { acpSessionId: response.remoteAcpSessionId });
        }

        const midTurnEscalated =
          escalatedToBackgroundTask ?? turnTracker?.getEscalatedToBackgroundTask();
        if (midTurnEscalated && !options.signal?.aborted) {
          return finalizeMainDeckHandoff(midTurnEscalated, response.result.usage);
        }

        const trimmedReplyText = response.result.text.trim();
        const suppressEmptyReplyPersist =
          Boolean(options.skipEmptyAssistantMessagePersist) &&
          trimmedReplyText.length === 0 &&
          deniedPermissions.length > 0;

        const reply: StoredMessage = suppressEmptyReplyPersist
          ? {
              id: `ephemeral_${run.id}`,
              sessionId: session.id,
              role: 'assistant',
              content: '',
              ...(response.result.thinking ? { thinking: response.result.thinking } : {}),
              usage: response.result.usage,
              createdAt: new Date().toISOString(),
            }
          : this.store.appendMessage({
              sessionId: session.id,
              role: 'assistant',
              content: response.result.text,
              ...(response.result.thinking ? { thinking: response.result.thinking } : {}),
              usage: response.result.usage,
            });

        const finalStatus =
          response.result.stopReason === 'cancelled'
            ? 'cancelled'
            : response.result.stopReason === 'error'
              ? 'failed'
              : 'completed';
        this.store.finishRun(run.id, {
          status: finalStatus,
          usage: response.result.usage,
        });

        const postWarnings = [...preWarnings, ...response.warnings];
        if (trimmedReplyText.length === 0 && deniedPermissions.length > 0) {
          const deniedDesc = deniedPermissions
            .map((d) => `${d.toolName ?? 'tool'}${d.reason ? ` (${d.reason})` : ''}`)
            .slice(0, 3)
            .join(', ');
          postWarnings.push(`${EMPTY_REPLY_AFTER_PERMISSION_DENIAL_PREFIX} ${deniedDesc}`);
        }

        const trackedOutcome = turnTracker?.finishTurn({
          status: finalStatus,
          replyText: response.result.text,
          ...(deniedPermissions.length > 0 ? { deniedPermissions } : {}),
        });

        const effectiveModel = resolved.binding.model ?? response.acpModels?.currentModelId;

        return {
          session: this.getSession(session.id),
          reply,
          runId: run.id,
          agentRef: resolved.agentRef,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          usage: response.result.usage,
          warnings: postWarnings,
          activatedSkills,
          ...(deniedPermissions.length > 0 ? { deniedPermissions } : {}),
          toolCallCount: toolStartedCount,
          stopReason: response.result.stopReason,
          ...(trackedOutcome?.activeTask ? { activeTask: trackedOutcome.activeTask } : {}),
          ...(trackedOutcome?.autoCreatedTask
            ? { autoCreatedTask: trackedOutcome.autoCreatedTask }
            : {}),
        };
      } catch (err) {
        const handoffTarget =
          escalatedToBackgroundTask ?? turnTracker?.getEscalatedToBackgroundTask();
        if (handoffTarget && !options.signal?.aborted && this.store.getSession(session.id)) {
          return finalizeMainDeckHandoff(handoffTarget);
        }

        const message = err instanceof Error ? err.message : String(err);
        const isAborted = Boolean(options.signal?.aborted);
        if (this.store.getSession(session.id)) {
          const errAcpSessionId =
            err &&
            typeof err === 'object' &&
            'details' in err &&
            err.details &&
            typeof err.details === 'object' &&
            typeof (err.details as Record<string, unknown>)['acpSessionId'] === 'string'
              ? String((err.details as Record<string, unknown>)['acpSessionId']).trim()
              : undefined;
          if (errAcpSessionId && errAcpSessionId !== liveAcpSessionId) {
            liveAcpSessionId = errAcpSessionId;
            this.store.updateSession(session.id, { acpSessionId: errAcpSessionId });
          }

          const progressBits: string[] = [];
          if (toolStartedCount > 0) {
            const runningTail = [...activeTools.values()].slice(-2);
            const recentTail = recentToolLabels.slice(-3);
            progressBits.push(
              `已执行 ${toolStartedCount} 次工具（完成 ${toolCompletedCount} 次${runningTail.length > 0 ? `，中断时运行中：${runningTail.join(' / ')}` : recentTail.length > 0 ? `，最近：${recentTail.join(' → ')}` : ''}）`,
            );
          }
          const trimmedPartial = streamedText.trim();
          const progressSummary = progressBits.length > 0 ? progressBits.join('；') : undefined;

          if (toolStartedCount > 0 || trimmedPartial.length > 0) {
            const header = isAborted
              ? `[中断前进度 · 本轮已取消]`
              : `[中断前进度 · 本轮异常中止：${message}]`;
            const noteParts = [
              header,
              ...(progressSummary ? [progressSummary] : []),
              ...(trimmedPartial
                ? [trimmedPartial.length > 1500 ? `${trimmedPartial.slice(0, 1500)}…` : trimmedPartial]
                : []),
            ];
            this.store.appendMessage({
              sessionId: session.id,
              role: 'assistant',
              content: noteParts.join('\n\n'),
              ...(streamedThinking.trim()
                ? { thinking: streamedThinking.trim().slice(-2000) }
                : {}),
            });
          }

          this.store.finishRun(run.id, {
            status: isAborted ? 'cancelled' : 'failed',
            error: message,
          });
          this.store.appendRunEvent(run.id, 'run.error', { message });
          turnTracker?.finishTurn({
            status: isAborted ? 'cancelled' : 'failed',
            error: message,
            ...(trimmedPartial ? { partialText: trimmedPartial } : {}),
            ...(progressSummary ? { progressSummary } : {}),
          });
        }
        throw err;
      }
    } finally {
      if (combinedController && options.signal) {
        options.signal.removeEventListener('abort', forwardUserAbort);
      }
      if (options.mainDeckHooks) {
        delete options.mainDeckHooks.onTaskCreated;
        delete options.mainDeckHooks.onTaskDispatched;
      }
    }
  }

  /**
   * Builds a compact transcript summary from a chat session for $promote into a structured task.
   */
  buildPromotionProblemSummary(sessionId: string): string {
    const messages = this.store.listMessages(sessionId);
    if (messages.length === 0) return '';
    return messages
      .slice(-10)
      .map((m) => `[${m.role}] ${m.content.trim()}`)
      .join('\n\n');
  }
}

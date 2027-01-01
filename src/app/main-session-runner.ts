import { formatToolCompletedOutput } from '../domain/tool-error-summary.js';
import type { HarnessEvent, HarnessPlanEntry, HarnessSlashCommand } from 'harnix';
import type {
  InteractivePermissionPrompt,
  MainReadonlyGuard,
} from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { extractRawOrcPrompt } from '../domain/orc-command.js';
import { normalizeOutputMode } from '../domain/output-mode.js';
import { isReadOnlyRole } from '../domain/roles.js';
import {
  clampMainOffloadElapsedMs,
  clampMainOffloadSteps,
  DEFAULT_UI_PREFERENCES,
  extractSuggestedSessionTitle,
  isAbortError,
  isMainReasoningEffort,
  type AgentBinding,
  type Domain,
  type MainReasoningEffort,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type Session,
  type StoredMessage,
  type UiPreferences,
  type WorkSession,
} from '../domain/types.js';
import { normalizePluginToolName } from '../plugins/registry.js';
import type { OrcProcessControlPort } from '../plugins/types.js';
import type { ActiveTurnHooks } from './active-turn-hooks.js';
import type { AgentService } from './agent-service.js';
import type { ChatService } from './chat-service.js';
import type { DecisionService } from './decision-service.js';
import type { DomainService } from './domain-service.js';
import type { IssueLogService } from './issue-log-service.js';
import type { RoleService } from './role-service.js';
import {
  applyUsageToLiveStream,
  type SessionMcpBridgePayload,
  type WorkSessionLiveStream,
  type WorkSessionLiveTool,
  type WorkSessionRunner,
} from './work-session-runner.js';

const UI_PREFERENCES_KEY = 'ui_preferences';
const STREAMING_TEXT_SAFE_THRESHOLD_CHARS = 80;

export type MainOffloadReason =
  | 'workspace_write_attempt'
  | 'readonly_step_budget'
  | 'readonly_time_budget'
  | 'manual_offload'
  | 'decision_routed';

export interface MainLiveView {
  readonly domainId: string;
  readonly sessionId: string;
  readonly userInput: string;
  readonly activatedSkills?: readonly string[];
  readonly attachedFiles?: readonly string[];
  readonly taskRefs?: readonly { readonly code: string; readonly title?: string }[];
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly readonlyToolCount: number;
  readonly maxReadonlySteps: number;
  readonly maxElapsedMs: number;
  readonly activeToolName?: string;
  readonly waitingApproval: boolean;
  readonly queuedInputs: readonly string[];
  readonly stream: WorkSessionLiveStream;
}

export interface MainTurnFinishedEvent {
  readonly domainId: string;
  readonly sessionId: string;
  readonly outcome: 'completed' | 'offloaded' | 'cancelled' | 'failed';
  readonly reply?: StoredMessage;
  readonly offloadedWorkSession?: WorkSession;
  readonly offloadReason?: MainOffloadReason;
  readonly error?: string;
  readonly droppedInputs?: readonly string[];
  readonly durationMs: number;
}

export type MainRunnerEvent =
  | { readonly kind: 'started'; readonly view: MainLiveView }
  | { readonly kind: 'stream_delta'; readonly domainId: string; readonly view: MainLiveView }
  | { readonly kind: 'updated'; readonly domainId: string; readonly view: MainLiveView }
  | {
      readonly kind: 'offloaded';
      readonly domainId: string;
      readonly sessionId: string;
      readonly workSession: WorkSession;
      readonly reason: MainOffloadReason;
      readonly receiptMessage: StoredMessage;
    }
  | {
      readonly kind: 'commands_updated';
      readonly domainId: string;
      readonly commands: readonly HarnessSlashCommand[];
    }
  | { readonly kind: 'finished'; readonly event: MainTurnFinishedEvent };

export interface DispatchMainTurnOptions {
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly input: string;
  readonly displayInput?: string;
  readonly activatedSkills?: readonly string[];
  readonly attachedFiles?: readonly string[];
  readonly taskRefs?: readonly { readonly code: string; readonly title?: string }[];
  readonly overrideBinding?: AgentBinding;
  /** Optional lazy resolver invoked right when a queued turn starts, so mid-turn config updates apply. */
  readonly resolveLiveTurnOptions?: () => Partial<
    Pick<
      DispatchMainTurnOptions,
      | 'overrideBinding'
      | 'permissionMode'
      | 'reasoningEffort'
      | 'explicitReasoningEffort'
      | 'outputMode'
      | 'injectWorkspaceContext'
    >
  >;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly explicitReasoningEffort?: boolean;
  readonly outputMode?: OutputMode;
  readonly injectWorkspaceContext?: boolean;
  readonly systemPromptOverride?: string;
  readonly processControl?: OrcProcessControlPort;
  readonly buildMainMcpBridge?: (session: Session) => SessionMcpBridgePayload | undefined;
  readonly buildWorkSessionMcpBridge?: (session: WorkSession) => SessionMcpBridgePayload | undefined;
  readonly onAskPermission?: InteractivePermissionPrompt;
  readonly onWorkSessionAskPermission?: (
    session: WorkSession,
  ) => InteractivePermissionPrompt | undefined;
  /** Disables automatic step/time/write offload (e.g. for explicit `$orc` config management). */
  readonly disableAutoOffload?: boolean;
  /** Optional per-turn elapsed offload threshold override in ms. */
  readonly offloadElapsedMsOverride?: number;
  readonly skipUserMessagePersist?: boolean;
}

export interface MainTurnHandle {
  readonly session: Session;
  readonly queued: boolean;
  readonly promise: Promise<MainTurnFinishedEvent>;
}

interface QueuedMainTurn {
  readonly options: DispatchMainTurnOptions;
  readonly resolve: (ev: MainTurnFinishedEvent) => void;
}

interface ActiveMainRun {
  readonly domainId: string;
  readonly session: Session;
  readonly options: DispatchMainTurnOptions;
  readonly controller: AbortController;
  readonly view: MainLiveView;
  readonly toolById: Map<string, WorkSessionLiveTool>;
  readonly toolNotes: string[];
  readonly startedAt: number;
  toolLoopStartedAt?: number;
  readonly maxSteps: number;
  readonly maxElapsedMs: number;
  readonly timeBudgetTimer?: ReturnType<typeof setTimeout>;
  readonly triggerOffload: (
    reason: MainOffloadReason,
    extra?: { readonly requireWorktree?: boolean; readonly detail?: string },
  ) => Promise<WorkSession | undefined>;
  readonly awaitOffload: () => Promise<WorkSession | undefined>;
  routeDecisionLogId?: string;
  routeDecisionAction?: 'direct' | 'dispatch_new' | 'dispatch_existing';
  streamedTextChars: number;
  readonlyToolCount: number;
  totalToolCallsStarted: number;
  cooperativeDispatchedWorkSessionId?: string;
  offloadTriggered: boolean;
  offloadedWorkSession?: WorkSession;
  offloadReason?: MainOffloadReason;
  offloadReceipt?: StoredMessage;
}

function isInternalControlTool(toolName: string): boolean {
  const norm = normalizePluginToolName(toolName);
  return (
    norm.startsWith('orc_') ||
    norm.startsWith('session_') ||
    norm.startsWith('task_')
  );
}

function formatOffloadReasonLabel(reason: MainOffloadReason): string {
  switch (reason) {
    case 'workspace_write_attempt':
      return '检测到工作区写操作';
    case 'readonly_step_budget':
      return '只读排查超过步数预算';
    case 'readonly_time_budget':
      return '只读排查超过时间预算';
    case 'manual_offload':
      return '手动脱手到后台';
    case 'decision_routed':
      return '智能路由至后台工作会话';
  }
}

function buildOffloadContextBrief(args: {
  readonly originalInput: string;
  readonly reason: MainOffloadReason;
  readonly detail?: string;
  readonly toolNotes: readonly string[];
  readonly partialText: string;
}): string {
  const lines: string[] = [
    args.originalInput.trim(),
    '',
    '---',
    `[Auto-Offload Context from Main · reason=${args.reason}]`,
  ];
  if (args.detail) {
    lines.push(`- Intercepted intent: ${args.detail}`);
  }
  if (args.toolNotes.length > 0) {
    lines.push('- Prior readonly checks in Main:', ...args.toolNotes.slice(-8).map((n) => `  - ${n}`));
  }
  const cleanPartial = args.partialText.trim();
  if (cleanPartial) {
    lines.push(
      '- Partial findings before handoff:',
      cleanPartial.length > 1000 ? `${cleanPartial.slice(0, 1000)}…` : cleanPartial,
    );
  }
  lines.push(
    '- Continue directly from these findings in this isolated WorkSession without redoing completed checks.',
  );
  return lines.join('\n');
}

/**
 * Layer 1 (`Main`) single-active-per-domain command-deck runner.
 * Enforces the 4-layer anti-blocking guard:
 *   1. Pre-execution workspace write intercept -> worktree-backed background WorkSession
 *   2. Readonly step budget (> mainOffloadMaxReadonlySteps, default 5) -> background WorkSession
 *   3. Readonly elapsed budget (>= mainOffloadMaxElapsedMs, default 25s, ONLY when tools started
 *      and streamedText < 80 chars so streaming answers are never cut off) -> background WorkSession
 *   4. Manual offload via `Ctrl+J` -> background WorkSession
 * Plus atomic idempotent latch guaranteeing at most 1 WorkSession per turn even under races.
 */
export class MainSessionRunner {
  private readonly activeByDomain = new Map<string, ActiveMainRun>();
  private readonly queueByDomain = new Map<string, QueuedMainTurn[]>();
  private readonly listeners = new Set<(event: MainRunnerEvent) => void>();

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly chat: ChatService,
    private readonly workSessionRunner: WorkSessionRunner,
    private readonly decisions?: DecisionService,
    private readonly issueLog?: IssueLogService,
    private readonly roles?: RoleService,
  ) {}

  subscribe(listener: (event: MainRunnerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: MainRunnerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never disrupt Main runner on listener errors
      }
    }
  }

  private readMainPrefs(domain?: Domain): {
    readonly mainReasoningEffort: MainReasoningEffort;
    readonly mainBinding?: AgentBinding;
    readonly fullReasoningEffort: ReasoningEffort;
    readonly maxReadonlySteps: number;
    readonly maxElapsedMs: number;
    readonly outputMode: OutputMode;
    readonly injectWorkspaceContext: boolean;
  } {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    const sessionPolicy = domain?.policy?.session;
    let mainBinding = sessionPolicy?.mainBinding ?? raw?.mainBinding;
    if (this.roles) {
      try {
        const scenarioView = this.roles.getScenarioView('main_chat', domain);
        const isDirect =
          (scenarioView.targetKind === 'preset' && !scenarioView.presetMissing) ||
          scenarioView.targetKind === 'binding';
        if (isDirect) {
          const targetDomain =
            domain ?? this.store.getActiveDomain() ?? this.store.listDomains()[0];
          if (targetDomain) {
            const scenarioExec = this.roles.resolveScenarioExecution('main_chat', {
              domain: targetDomain,
            });
            const { permissionMode: _ignoredPerm, ...rest } = scenarioExec.binding;
            mainBinding = rest;
          } else if (scenarioView.directBinding) {
            mainBinding = scenarioView.directBinding;
          }
        } else {
          const roleId = scenarioView.effectiveRole;
          const roleBinding =
            roleId !== 'council' ? this.roles.getRoleBinding(roleId, domain) : undefined;
          if (roleBinding) {
            mainBinding = roleBinding;
          }
        }
      } catch {
        // Preserve legacy ui_preferences.mainBinding fallback on unexpected errors.
      }
    }
    const rawMainEffort = sessionPolicy?.mainReasoningEffort ?? raw?.mainReasoningEffort;
    return {
      mainReasoningEffort: isMainReasoningEffort(rawMainEffort)
        ? rawMainEffort
        : DEFAULT_UI_PREFERENCES.mainReasoningEffort,
      ...(mainBinding ? { mainBinding } : {}),
      fullReasoningEffort:
        sessionPolicy?.reasoningEffort ??
        raw?.reasoningEffort ??
        DEFAULT_UI_PREFERENCES.reasoningEffort,
      maxReadonlySteps: clampMainOffloadSteps(
        sessionPolicy?.mainOffloadMaxReadonlySteps ?? raw?.mainOffloadMaxReadonlySteps,
        DEFAULT_UI_PREFERENCES.mainOffloadMaxReadonlySteps,
      ),
      maxElapsedMs: clampMainOffloadElapsedMs(
        sessionPolicy?.mainOffloadMaxElapsedMs ?? raw?.mainOffloadMaxElapsedMs,
        DEFAULT_UI_PREFERENCES.mainOffloadMaxElapsedMs,
      ),
      outputMode: normalizeOutputMode(sessionPolicy?.outputMode ?? raw?.outputMode),
      injectWorkspaceContext:
        sessionPolicy?.injectWorkspaceContext ??
        raw?.injectWorkspaceContext ??
        DEFAULT_UI_PREFERENCES.injectWorkspaceContext,
    };
  }

  private snapshotView(run: ActiveMainRun): MainLiveView {
    const queued = this.queueByDomain.get(run.domainId) ?? [];
    return {
      ...run.view,
      readonlyToolCount: run.readonlyToolCount,
      queuedInputs: queued.map((q) => q.options.displayInput ?? q.options.input),
      // Keep live object identity so MessageFeedComponent.hasAttachedLiveStream and
      // incremental stream rendering observe text/thought/tool/status updates in place.
      stream: run.view.stream,
    };
  }

  isRunning(domainId: string): boolean {
    return this.activeByDomain.has(domainId);
  }

  getLiveView(domainId: string): MainLiveView | undefined {
    const run = this.activeByDomain.get(domainId);
    return run ? this.snapshotView(run) : undefined;
  }

  getQueuedCount(domainId: string): number {
    return this.queueByDomain.get(domainId)?.length ?? 0;
  }

  /**
   * Pops the most recently queued Main-session input (LIFO) without cancelling the active turn.
   */
  popQueuedInput(domainId: string): string | undefined {
    const queue = this.queueByDomain.get(domainId);
    if (!queue || queue.length === 0) return undefined;
    const item = queue.pop()!;
    if (queue.length === 0) {
      this.queueByDomain.delete(domainId);
    }
    item.resolve({
      domainId,
      sessionId: item.options.sessionId ?? '',
      outcome: 'cancelled',
      durationMs: 0,
    });
    const active = this.activeByDomain.get(domainId);
    if (active) {
      this.emit({
        kind: 'updated',
        domainId,
        view: this.snapshotView(active),
      });
    }
    return item.options.displayInput ?? item.options.input;
  }

  setWaitingApproval(domainId: string, waiting: boolean): void {
    const run = this.activeByDomain.get(domainId);
    if (!run || run.view.waitingApproval === waiting) return;
    (run.view as { waitingApproval: boolean }).waitingApproval = waiting;
    this.emit({
      kind: 'updated',
      domainId,
      view: this.snapshotView(run),
    });
  }

  /**
   * Manually offloads the currently running Main turn into a background WorkSession (`Ctrl+J`).
   */
  async offloadActiveMainTurn(
    domainId: string,
    reason: MainOffloadReason = 'manual_offload',
  ): Promise<WorkSession | undefined> {
    const run = this.activeByDomain.get(domainId);
    if (!run) return undefined;
    return run.triggerOffload(reason, { requireWorktree: false });
  }

  dispatchTurn(options: DispatchMainTurnOptions): MainTurnHandle {
    const domain = this.domains.resolve(options.domainSlug);
    const session = options.sessionId
      ? this.chat.getSession(options.sessionId)
      : this.chat.getOrCreateMainSession(domain, options.cwd);

    if (this.activeByDomain.has(domain.id)) {
      const queue = this.queueByDomain.get(domain.id) ?? [];
      let resolveQueued!: (ev: MainTurnFinishedEvent) => void;
      const promise = new Promise<MainTurnFinishedEvent>((resolve) => {
        resolveQueued = resolve;
      });
      queue.push({ options: { ...options, sessionId: session.id }, resolve: resolveQueued });
      this.queueByDomain.set(domain.id, queue);
      const active = this.activeByDomain.get(domain.id)!;
      this.emit({
        kind: 'updated',
        domainId: domain.id,
        view: this.snapshotView(active),
      });
      return { session, queued: true, promise };
    }

    const promise = this.startRun(domain.id, domain.slug, session, options);
    return { session, queued: false, promise };
  }

  private startRun(
    domainId: string,
    domainSlug: string,
    session: Session,
    options: DispatchMainTurnOptions,
  ): Promise<MainTurnFinishedEvent> {
    const domain = this.store.getDomainById(domainId)!;
    const prefs = this.readMainPrefs(domain);
    let effectiveBinding: AgentBinding | undefined = options.overrideBinding;
    let effectiveReasoningEffort: ReasoningEffort | undefined = options.reasoningEffort;
    let forceReadonly = options.overrideBinding?.permissionMode === 'readonly';
    let resolved: ReturnType<AgentService['resolveBinding']>;

    if (this.roles) {
      let roleWarning: string | undefined;
      const scenarioExec = this.roles.resolveScenarioExecution('main_chat', {
        domain,
        ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
        ...(session.binding ? { sessionBinding: session.binding } : {}),
        callerReasoningEffort:
          prefs.mainReasoningEffort === 'inherit'
            ? prefs.fullReasoningEffort
            : prefs.mainReasoningEffort,
        onWarning: (msg) => {
          roleWarning = msg;
        },
      });
      if (roleWarning) {
        this.issueLog?.recordRuntimeError({
          level: 'warn',
          source: 'other',
          code: 'MAIN_INVALID_SCENARIO_ROLE',
          message: roleWarning,
          domainSlug,
          sessionId: session.id,
        });
      }
      forceReadonly =
        forceReadonly ||
        isReadOnlyRole(scenarioExec.roleId) ||
        (scenarioExec.targetOverride?.kind === 'binding' &&
          scenarioExec.targetOverride.binding.permissionMode === 'readonly');
      if (!effectiveBinding && !scenarioExec.inherited) {
        const {
          reasoningEffort: _ignoredEffort,
          permissionMode: _ignoredPerm,
          ...rest
        } = scenarioExec.binding;
        effectiveBinding = forceReadonly
          ? { ...rest, permissionMode: 'readonly' }
          : rest;
      }
      const hasDirectScenarioEffort =
        !options.overrideBinding &&
        ((scenarioExec.targetKind === 'preset' && !scenarioExec.presetMissing) ||
          (scenarioExec.targetKind === 'binding' &&
            scenarioExec.targetOverride?.kind === 'binding' &&
            Boolean(scenarioExec.targetOverride.binding.reasoningEffort)));
      if (hasDirectScenarioEffort && !options.explicitReasoningEffort) {
        effectiveReasoningEffort = scenarioExec.effectiveReasoningEffort;
      } else if (effectiveReasoningEffort === undefined) {
        effectiveReasoningEffort = !scenarioExec.inherited
          ? scenarioExec.effectiveReasoningEffort
          : prefs.mainReasoningEffort === 'inherit'
            ? undefined
            : prefs.mainReasoningEffort;
      }
      resolved = scenarioExec;
    } else {
      effectiveBinding = options.overrideBinding ?? prefs.mainBinding;
      effectiveReasoningEffort =
        options.reasoningEffort ??
        (prefs.mainReasoningEffort === 'inherit' ? undefined : prefs.mainReasoningEffort);
      resolved = this.agents.resolveBinding({
        domain,
        ...(session.binding ? { sessionBinding: session.binding } : {}),
        ...(effectiveBinding ? { overrideBinding: effectiveBinding } : {}),
      });
    }

    const controller = new AbortController();
    const now = Date.now();
    const liveView: MainLiveView = {
      domainId,
      sessionId: session.id,
      userInput: options.displayInput ?? options.input,
      ...(options.activatedSkills && options.activatedSkills.length > 0
        ? { activatedSkills: options.activatedSkills }
        : {}),
      ...(options.attachedFiles && options.attachedFiles.length > 0
        ? { attachedFiles: options.attachedFiles }
        : {}),
      ...(options.taskRefs && options.taskRefs.length > 0 ? { taskRefs: options.taskRefs } : {}),
      startedAt: now,
      lastActivityAt: now,
      readonlyToolCount: 0,
      maxReadonlySteps: prefs.maxReadonlySteps,
      maxElapsedMs: options.offloadElapsedMsOverride ?? prefs.maxElapsedMs,
      waitingApproval: false,
      queuedInputs: [],
      stream: {
        agentLabel: resolved.agentRef,
        thinking: '',
        text: '',
        tools: [],
        planEntries: [],
        warnings: [],
        status: 'streaming',
      },
    };

    let offloadLatch: Promise<WorkSession | undefined> | undefined;

    const run: ActiveMainRun = {
      domainId,
      session,
      options,
      controller,
      view: liveView,
      toolById: new Map(),
      toolNotes: [],
      startedAt: now,
      maxSteps: prefs.maxReadonlySteps,
      maxElapsedMs: options.offloadElapsedMsOverride ?? prefs.maxElapsedMs,
      streamedTextChars: 0,
      readonlyToolCount: 0,
      totalToolCallsStarted: 0,
      offloadTriggered: false,
      triggerOffload: (reason, extra) => {
        // Atomic idempotent latch: at most 1 WorkSession spawned per Main turn
        if (offloadLatch) return offloadLatch;
        if (run.cooperativeDispatchedWorkSessionId && reason !== 'manual_offload') {
          const existing = this.store.getWorkSessionById(run.cooperativeDispatchedWorkSessionId);
          offloadLatch = Promise.resolve(existing);
          return offloadLatch;
        }
        run.offloadTriggered = true;
        run.offloadReason = reason;

        // Implicit accuracy feedback: main_route chose 'direct' yet turn needed offload
        if (
          this.decisions &&
          run.routeDecisionLogId &&
          run.routeDecisionAction === 'direct' &&
          (reason === 'workspace_write_attempt' || reason === 'readonly_step_budget')
        ) {
          this.decisions.recordFeedback(
            run.routeDecisionLogId,
            'false_negative',
            `offloaded_via:${reason}`,
          );
        }

        // Abort Main turn synchronously BEFORE awaiting classification so zero race occurs
        controller.abort(new Error(`MAIN_OFFLOADED:${reason}`));

        offloadLatch = (async () => {
          let chosenPreset = undefined as WorkSession['policy']['preset'] | undefined;
          let chosenComplexity = undefined as WorkSession['policy']['complexity'] | undefined;
          let chosenRequireWorktree = Boolean(extra?.requireWorktree);
          let chosenTitle: string | undefined;
          let llmGeneratedTitle = false;

          const rawOriginalInput = extractRawOrcPrompt(options.input);
          const rawDisplayInput = (options.displayInput ?? rawOriginalInput).replace(
            /^\$orc\s+/iu,
            '',
          ).trim() || rawOriginalInput;

          if (this.decisions && reason !== 'decision_routed') {
            const offloadOutcome = await this.decisions
              .decideMainOffload(
                {
                  originalInput: rawDisplayInput,
                  reason,
                  ...(extra?.detail ? { detail: extra.detail } : {}),
                  toolNotes: run.toolNotes,
                  ...(run.view.stream.text ? { partialText: run.view.stream.text } : {}),
                },
                {
                  domainId,
                  sessionId: session.id,
                  cwd: session.cwd,
                  ...(effectiveBinding ? { sessionBinding: effectiveBinding } : {}),
                  timeoutMsOverride: 2500,
                },
              )
              .catch(() => undefined);

            if (offloadOutcome) {
              if (offloadOutcome.result.preset) {
                chosenPreset = offloadOutcome.result.preset;
              }
              if (offloadOutcome.result.complexity) {
                chosenComplexity = offloadOutcome.result.complexity;
              }
              if (offloadOutcome.result.requireWorktree) {
                chosenRequireWorktree = true;
              }
              if (
                (offloadOutcome.source === 'decision_llm' ||
                  offloadOutcome.source === 'inherited_agent') &&
                offloadOutcome.result.suggestedTitle?.trim()
              ) {
                chosenTitle = offloadOutcome.result.suggestedTitle.trim();
                llmGeneratedTitle = true;
              }
            }
          }

          const brief = buildOffloadContextBrief({
            originalInput: rawOriginalInput,
            reason,
            ...(extra?.detail ? { detail: extra.detail } : {}),
            toolNotes: run.toolNotes,
            partialText: run.view.stream.text,
          });
          const handle = this.workSessionRunner.dispatchTurn({
            domainSlug,
            ...(chosenTitle ? { title: chosenTitle } : {}),
            autoTitle: !llmGeneratedTitle,
            goal: rawDisplayInput,
            cwd: session.cwd,
            input: brief,
            displayInput: rawDisplayInput,
            originSessionId: session.id,
            autoCreated: true,
            routeReason: `main:${reason}`,
            ...(chosenPreset ? { preset: chosenPreset } : {}),
            ...(chosenComplexity ? { policy: { complexity: chosenComplexity } } : {}),
            ...(chosenRequireWorktree ? { requireWorktree: true } : {}),
            ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
            reasoningEffort: prefs.fullReasoningEffort,
            outputMode: options.outputMode ?? prefs.outputMode,
            ...(options.processControl ? { processControl: options.processControl } : {}),
            ...(options.buildWorkSessionMcpBridge
              ? { buildMcpBridge: options.buildWorkSessionMcpBridge }
              : {}),
            ...(options.onWorkSessionAskPermission
              ? { onAskPermission: options.onWorkSessionAskPermission }
              : {}),
          });

          const ws = handle.session;
          run.offloadedWorkSession = ws;
          const reasonLabel = formatOffloadReasonLabel(reason);
          const presetNote = ws.policy.preset ? ` · $${ws.policy.preset}` : '';
          const wtNote =
            ws.worktree?.status === 'active' ? ` · worktree \`${ws.worktree.branch}\`` : '';
          const receiptText = `已转入后台工作会话 **${ws.code}**（${ws.title}）· ${reasonLabel}${presetNote}${wtNote}，主会话保持空闲。`;
          const receipt = this.store.appendMessage({
            sessionId: session.id,
            role: 'assistant',
            content: receiptText,
          });
          run.offloadReceipt = receipt;

          this.emit({
            kind: 'offloaded',
            domainId,
            sessionId: session.id,
            workSession: ws,
            reason,
            receiptMessage: receipt,
          });

          return ws;
        })();

        return offloadLatch;
      },
      awaitOffload: () => offloadLatch ?? Promise.resolve(run.offloadedWorkSession),
    };

    this.activeByDomain.set(domainId, run);
    this.emit({ kind: 'started', view: this.snapshotView(run) });

    return this.executeMainRun(
      run,
      domainSlug,
      effectiveBinding,
      effectiveReasoningEffort,
      forceReadonly,
    );
  }

  private async executeMainRun(
    run: ActiveMainRun,
    domainSlug: string,
    effectiveBinding: AgentBinding | undefined,
    effectiveReasoningEffort: ReasoningEffort | undefined,
    forceReadonly = false,
  ): Promise<MainTurnFinishedEvent> {
    const { options, session, domainId } = run;
    const mcp = options.buildMainMcpBridge?.(session);

    const mainReadonlyGuard: MainReadonlyGuard | undefined = options.disableAutoOffload
      ? undefined
      : {
          onWriteAttempt: (req, reason) => {
            void run.triggerOffload('workspace_write_attempt', {
              requireWorktree: true,
              detail: `${req.toolName} (${reason})`,
            });
          },
        };

    const turnHooks: ActiveTurnHooks = {
      ...(mainReadonlyGuard ? { mainReadonlyGuard } : {}),
      onWorkSessionDispatched: (workSessionId) => {
        if (!run.cooperativeDispatchedWorkSessionId) {
          run.cooperativeDispatchedWorkSessionId = workSessionId;
        }
      },
    };

    const onAskPermission: InteractivePermissionPrompt | undefined = options.onAskPermission
      ? (req, kind, meta) => {
          this.setWaitingApproval(domainId, true);
          const pending = options.onAskPermission!(req, kind, meta);
          void pending.finally(() => {
            this.setWaitingApproval(domainId, false);
          });
          return pending;
        }
      : undefined;

    let outcome: MainTurnFinishedEvent['outcome'] = 'completed';
    let reply: StoredMessage | undefined;
    let error: string | undefined;
    let errorObj: unknown;

    try {
      // Layer 0: Pre-turn Decision routing (direct vs immediate background WorkSession dispatch)
      if (this.decisions && !options.disableAutoOffload) {
        const activeSessions = this.store
          .listWorkSessions(domainId, { archived: 'exclude' })
          .slice(0, 8)
          .map((s) => ({
            code: s.code,
            title: s.title,
            status: s.status,
            ...(s.policy.preset ? { preset: s.policy.preset } : {}),
          }));
        const pendingHandoffs = this.store
          .listSessionHandoffs({ domainId, deliveryState: 'pending', limit: 5 })
          .map((h) => ({
            sessionCode: h.sessionCode,
            sessionTitle: h.sessionTitle,
            outcome: h.outcome,
            headline: h.headline,
          }));
        const routeOutcome = await this.decisions.decideMainRoute(
          {
            userInput: options.displayInput ?? options.input,
            activeSessions,
            pendingHandoffs,
            cwd: session.cwd,
          },
          {
            domainId,
            sessionId: session.id,
            cwd: session.cwd,
            ...(effectiveBinding ? { sessionBinding: effectiveBinding } : {}),
            signal: run.controller.signal,
          },
        );
        if (routeOutcome.logId) {
          run.routeDecisionLogId = routeOutcome.logId;
        }
        run.routeDecisionAction = routeOutcome.result.action;

        if (
          !run.controller.signal.aborted &&
          (routeOutcome.result.action === 'dispatch_new' ||
            (routeOutcome.result.action === 'dispatch_existing' &&
              routeOutcome.result.targetSessionCode))
        ) {
          const prefs = this.readMainPrefs(this.store.getDomainById(domainId));
          if (!options.skipUserMessagePersist) {
            this.store.appendMessage({
              sessionId: session.id,
              role: 'user',
              content: options.displayInput ?? options.input,
            });
          }

          const isExisting =
            routeOutcome.result.action === 'dispatch_existing' &&
            Boolean(routeOutcome.result.targetSessionCode);
          const llmRouteTitle =
            (routeOutcome.source === 'decision_llm' ||
              routeOutcome.source === 'inherited_agent') &&
            routeOutcome.result.suggestedTitle?.trim()
              ? routeOutcome.result.suggestedTitle.trim()
              : undefined;
          const handle = this.workSessionRunner.dispatchTurn({
            ...(isExisting
              ? { sessionRef: routeOutcome.result.targetSessionCode! }
              : {
                  domainSlug,
                  ...(llmRouteTitle ? { title: llmRouteTitle } : {}),
                  autoTitle: !llmRouteTitle,
                  goal: options.displayInput ?? options.input,
                  cwd: session.cwd,
                  autoCreated: true,
                  routeReason: `decision:main_route (${routeOutcome.result.rationale})`,
                  ...(routeOutcome.result.preset ? { preset: routeOutcome.result.preset } : {}),
                  ...(routeOutcome.result.complexity
                    ? { policy: { complexity: routeOutcome.result.complexity } }
                    : {}),
                  ...(routeOutcome.result.requireWorktree ? { requireWorktree: true } : {}),
                }),
            input: options.input,
            displayInput: options.displayInput ?? options.input,
            originSessionId: session.id,
            ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
            reasoningEffort: prefs.fullReasoningEffort,
            outputMode: options.outputMode ?? prefs.outputMode,
            ...(options.processControl ? { processControl: options.processControl } : {}),
            ...(options.buildWorkSessionMcpBridge
              ? { buildMcpBridge: options.buildWorkSessionMcpBridge }
              : {}),
            ...(options.onWorkSessionAskPermission
              ? { onAskPermission: options.onWorkSessionAskPermission }
              : {}),
          });

          const ws = handle.session;
          run.offloadTriggered = true;
          run.offloadReason = 'decision_routed';
          run.offloadedWorkSession = ws;
          const presetNote = ws.policy.preset ? ` · $${ws.policy.preset}` : '';
          const wtNote =
            ws.worktree?.status === 'active' ? ` · worktree \`${ws.worktree.branch}\`` : '';
          const receiptText = isExisting
            ? `已智能路由追问至已有工作会话 **${ws.code}**（${ws.title}），主会话保持空闲。`
            : `已智能路由至后台工作会话 **${ws.code}**（${ws.title}）${presetNote}${wtNote} · ${routeOutcome.result.rationale}，主会话保持空闲。`;
          const receipt = this.store.appendMessage({
            sessionId: session.id,
            role: 'assistant',
            content: receiptText,
          });
          run.offloadReceipt = receipt;
          this.emit({
            kind: 'offloaded',
            domainId,
            sessionId: session.id,
            workSession: ws,
            reason: 'decision_routed',
            receiptMessage: receipt,
          });

          outcome = 'offloaded';
          reply = receipt;
        }
      }

      if (!run.offloadTriggered) {
        const mainPrefs = this.readMainPrefs(this.store.getDomainById(domainId));
        const effectivePermissionMode: PermissionMode | undefined = forceReadonly
          ? 'readonly'
          : options.permissionMode;
        const res = await this.chat.sendMessage({
          sessionId: session.id,
          agentMode: 'main',
          input: options.input,
          ...(options.displayInput ? { displayInput: options.displayInput } : {}),
          ...(effectiveBinding ? { overrideBinding: effectiveBinding } : {}),
          ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
          ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
          ...(options.explicitReasoningEffort ? { explicitReasoningEffort: true } : {}),
          outputMode: options.outputMode ?? mainPrefs.outputMode,
          injectWorkspaceContext:
            options.injectWorkspaceContext ?? mainPrefs.injectWorkspaceContext,
          ...(options.systemPromptOverride
            ? { systemPromptOverride: options.systemPromptOverride }
            : {}),
          ...(mainReadonlyGuard ? { mainReadonlyGuard } : {}),
          turnHooks,
          ...(options.processControl ? { processControl: options.processControl } : {}),
          ...(mcp?.mcpServers ? { mcpServers: mcp.mcpServers } : {}),
          ...(mcp?.extraEnvOverrides ? { extraEnvOverrides: mcp.extraEnvOverrides } : {}),
          ...(options.skipUserMessagePersist !== undefined
            ? { skipUserMessagePersist: options.skipUserMessagePersist }
            : {}),
          suppressAbortPartialPersist: true,
          signal: run.controller.signal,
          onEvent: (ev) => this.handleMainEvent(run, ev),
          ...(onAskPermission ? { onAskPermission } : {}),
        });

        if (run.offloadTriggered) {
          await run.awaitOffload();
          outcome = 'offloaded';
          reply = run.offloadReceipt;
        } else {
          outcome = 'completed';
          reply = res.reply;
          applyUsageToLiveStream(run.view.stream, res.usage ?? res.reply.usage);
        }
      }
    } catch (err) {
      if (run.offloadTriggered) {
        await run.awaitOffload();
        outcome = 'offloaded';
        reply = run.offloadReceipt;
      } else if (isAbortError(err, run.controller.signal)) {
        outcome = 'cancelled';
      } else {
        outcome = 'failed';
        error = err instanceof Error ? err.message : String(err);
        errorObj = err;
      }
    } finally {
      if (run.timeBudgetTimer) clearTimeout(run.timeBudgetTimer);
      if (this.activeByDomain.get(domainId) === run) {
        this.activeByDomain.delete(domainId);
      }
    }

    const durationMs = Date.now() - run.startedAt;
    run.view.stream.durationMs = durationMs;
    run.view.stream.status =
      outcome === 'completed' || outcome === 'offloaded'
        ? 'done'
        : outcome === 'cancelled'
          ? 'cancelled'
          : 'error';
    if (error) run.view.stream.errorMessage = error;
    if (outcome === 'failed') {
      const domainSlug =
        options.domainSlug ?? this.store.listDomains().find((d) => d.id === domainId)?.slug;
      this.issueLog?.recordRuntimeError({
        source: 'main_runner',
        ...(errorObj !== undefined ? { error: errorObj } : {}),
        message: error || 'Main session turn failed',
        ...(domainSlug ? { domainSlug } : {}),
        sessionId: session.id,
        metadata: { durationMs },
      });
    }

    let droppedInputs: string[] | undefined;
    if (outcome === 'failed' || outcome === 'cancelled') {
      const queued = this.queueByDomain.get(domainId);
      if (queued && queued.length > 0) {
        this.queueByDomain.delete(domainId);
        droppedInputs = queued.map((q) => q.options.displayInput ?? q.options.input);
        for (const item of queued) {
          item.resolve({
            domainId,
            sessionId: item.options.sessionId ?? session.id,
            outcome: 'cancelled',
            durationMs: 0,
          });
        }
      }
    }

    const finished: MainTurnFinishedEvent = {
      domainId,
      sessionId: session.id,
      outcome,
      ...(reply ? { reply } : {}),
      ...(run.offloadedWorkSession ? { offloadedWorkSession: run.offloadedWorkSession } : {}),
      ...(run.offloadReason ? { offloadReason: run.offloadReason } : {}),
      ...(error ? { error } : {}),
      ...(droppedInputs && droppedInputs.length > 0 ? { droppedInputs } : {}),
      durationMs,
    };

    this.emit({ kind: 'finished', event: finished });
    if (outcome === 'completed' || outcome === 'offloaded') {
      this.drainQueue(domainId, domainSlug);
    }
    return finished;
  }

  private handleMainEvent(run: ActiveMainRun, event: HarnessEvent): void {
    const view = run.view as { lastActivityAt: number; activeToolName?: string };
    const stream = run.view.stream;
    view.lastActivityAt = Date.now();

    if (event.type === 'text.delta') {
      stream.text += event.text;
      run.streamedTextChars += event.text.length;
      this.emit({
        kind: 'stream_delta',
        domainId: run.domainId,
        view: this.snapshotView(run),
      });
      return;
    }

    if (event.type === 'thought.delta') {
      stream.thinking += event.text;
      this.emit({
        kind: 'stream_delta',
        domainId: run.domainId,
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
      const label = event.title ? `${event.toolName}(${event.title})` : event.toolName;
      view.activeToolName = label;

      if (!isInternalControlTool(event.toolName)) {
        run.totalToolCallsStarted += 1;
        run.readonlyToolCount += 1;
        if (run.toolLoopStartedAt === undefined) {
          run.toolLoopStartedAt = Date.now();
        }
        run.toolNotes.push(label);
        if (run.toolNotes.length > 10) run.toolNotes.shift();

        if (
          !run.options.disableAutoOffload &&
          !run.offloadTriggered &&
          !run.cooperativeDispatchedWorkSessionId
        ) {
          if (run.readonlyToolCount > run.maxSteps) {
            void run.triggerOffload('readonly_step_budget', {
              requireWorktree: false,
              detail: `${run.readonlyToolCount}/${run.maxSteps} steps`,
            });
          } else if (
            Date.now() - run.toolLoopStartedAt >= run.maxElapsedMs &&
            run.streamedTextChars < STREAMING_TEXT_SAFE_THRESHOLD_CHARS
          ) {
            void run.triggerOffload('readonly_time_budget', { requireWorktree: false });
          } else if (!run.timeBudgetTimer) {
            const remainingMs = Math.max(
              10,
              run.maxElapsedMs - (Date.now() - run.toolLoopStartedAt),
            );
            const followTimer = setTimeout(() => {
              delete (run as { timeBudgetTimer?: ReturnType<typeof setTimeout> }).timeBudgetTimer;
              if (this.activeByDomain.get(run.domainId) !== run) return;
              if (run.offloadTriggered || run.cooperativeDispatchedWorkSessionId) return;
              if (
                run.totalToolCallsStarted > 0 &&
                run.streamedTextChars < STREAMING_TEXT_SAFE_THRESHOLD_CHARS
              ) {
                void run.triggerOffload('readonly_time_budget', { requireWorktree: false });
              }
            }, remainingMs);
            followTimer.unref?.();
            (run as { timeBudgetTimer?: ReturnType<typeof setTimeout> }).timeBudgetTimer =
              followTimer;
          }
        }
      }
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
      applyUsageToLiveStream(stream, event.usage);
    } else if (event.type === 'plan.updated') {
      stream.planEntries = event.entries;
    } else if (event.type === 'agent.commands_updated') {
      this.emit({
        kind: 'commands_updated',
        domainId: run.domainId,
        commands: event.commands,
      });
      return;
    }

    this.emit({
      kind: 'updated',
      domainId: run.domainId,
      view: this.snapshotView(run),
    });
  }

  private drainQueue(domainId: string, domainSlug: string): void {
    const queue = this.queueByDomain.get(domainId);
    if (!queue || queue.length === 0) return;
    if (this.activeByDomain.has(domainId)) return;
    const next = queue.shift()!;
    if (queue.length === 0) this.queueByDomain.delete(domainId);
    const domain = this.store.getDomainById(domainId);
    if (!domain) return;
    const liveOverrides = next.options.resolveLiveTurnOptions?.();
    const mergedOptions: DispatchMainTurnOptions = liveOverrides
      ? { ...next.options, ...liveOverrides }
      : next.options;
    const session = mergedOptions.sessionId
      ? this.chat.getSession(mergedOptions.sessionId)
      : this.chat.getOrCreateMainSession(domain, mergedOptions.cwd);
    void this.startRun(domainId, domainSlug, session, mergedOptions).then(next.resolve);
  }

  cancelDomain(domainId: string): { readonly cancelled: boolean; readonly droppedInputs: readonly string[] } {
    const run = this.activeByDomain.get(domainId);
    const queue = this.queueByDomain.get(domainId);
    const droppedInputs: string[] = [];
    if (queue) {
      this.queueByDomain.delete(domainId);
      for (const item of queue) {
        droppedInputs.push(item.options.displayInput ?? item.options.input);
        item.resolve({
          domainId,
          sessionId: item.options.sessionId ?? '',
          outcome: 'cancelled',
          durationMs: 0,
        });
      }
    }
    if (!run) return { cancelled: false, droppedInputs };
    run.controller.abort(new Error('Main turn cancelled by user'));
    return { cancelled: true, droppedInputs };
  }

  async cancelAll(): Promise<void> {
    for (const domainId of [...this.activeByDomain.keys()]) {
      this.cancelDomain(domainId);
    }
    this.queueByDomain.clear();
  }
}

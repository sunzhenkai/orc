import type { HarnessEvent, HarnessTool } from 'harnix';
import type {
  InteractivePermissionPrompt,
  MainReadonlyGuard,
} from '../adapters/harnix/bridge.js';
import type {
  BoardTab,
  LanguagePreference,
  Locale,
  MainReasoningEffort,
  OutputMode,
  PermissionMode,
  PluginToolTier,
  ReasoningEffort,
  SessionStyle,
  SessionTask,
  SessionTaskScopeType,
  WorkSession,
  WorkSessionPolicy,
  WorkSessionStatus,
} from '../domain/types.js';

export type { PluginToolTier } from '../domain/types.js';

export type AgentMode = 'main' | 'work_session' | 'task_worker';

export interface LiveOrcStateSnapshot {
  readonly activeView: 'main' | 'work_session' | 'board';
  readonly defaultSessionStyle: SessionStyle;
  readonly boardTab?: BoardTab;
  readonly domain: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly cwd: string;
  };
  readonly domains: readonly { readonly slug: string; readonly name: string; readonly isActive: boolean }[];
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly activeWorkSession?: {
    readonly id: string;
    readonly code: string;
    readonly title: string;
    readonly status: WorkSessionStatus;
    readonly policy: WorkSessionPolicy;
    readonly permissionMode?: PermissionMode;
    readonly autoCreated: boolean;
    readonly allowedNextStatuses: readonly WorkSessionStatus[];
    readonly activePlanVersion: number | null;
    readonly taskCount: number;
    readonly completedTaskCount: number;
    readonly latestCheckpointVersion?: number;
    readonly latestCheckpointStage?: string;
    readonly nextAction?: string;
  };
  readonly attachedTaskKey?: string;
  readonly activeAgentLabel: string;
  readonly permissionMode: PermissionMode;
  readonly reasoningEffort: ReasoningEffort;
  readonly mainReasoningEffort: MainReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly language?: LanguagePreference;
  readonly effectiveLocale?: Locale;
  readonly tasksSummary: {
    readonly scopeType: SessionTaskScopeType;
    readonly scopeId: string;
    readonly total: number;
    readonly completed: number;
    readonly inProgress: number;
  };
}

export interface OrcCommandExecutionResult {
  readonly ok: boolean;
  readonly output: string;
  readonly stateChanged?: boolean;
  readonly data?: unknown;
}

export interface OrcProcessControlPort {
  getState(): LiveOrcStateSnapshot;
  executeCommand(command: string): Promise<OrcCommandExecutionResult>;
  isReadOnlyCommand?(command: string): boolean;
  selectWorkSession?(sessionRef: string | null): void;
  openBoard?(boardTab?: BoardTab): void;
  onTasksChanged?(scopeType: SessionTaskScopeType, scopeId: string): void;
  onStateChanged?(): void;
  onTaskStart?(task: SessionTask, agentRef: string, model?: string): void;
  onTaskEvent?(task: SessionTask, event: HarnessEvent): void;
  onTaskFinish?(task: SessionTask, warnings: readonly string[]): void;
  onTaskError?(task: SessionTask, error: string): void;
  onDelegationStateChanged?(): void;
}

export interface AgentPluginContext {
  readonly mode: AgentMode;
  readonly domainId: string;
  readonly domainSlug: string;
  readonly sessionId: string;
  readonly workSessionId?: string;
  readonly sessionCode?: string;
  readonly taskKey?: string;
  readonly leaseToken?: string;
  readonly cwd: string;
  readonly permissionMode: PermissionMode;
  readonly outputMode?: OutputMode;
  readonly activeMcpProfiles?: readonly string[];
  /**
   * Internal hint set by AgentPluginRegistry.resolve when stable prompt prefix
   * mode is enabled and the plugin implements `buildDynamicSystemPrompt`:
   * signals `buildSystemPrompt` to emit only invariant static rules.
   */
  readonly splitDynamicSystemPrompt?: boolean;
  /**
   * When true, includes deferred administrative/diagnostic tools in `wireTools` even
   * when `ORC_EXP_TIERED_TOOLS` is enabled.
   */
  readonly includeDeferredTools?: boolean;
  readonly processControl?: OrcProcessControlPort;
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  readonly onAskPermission?: InteractivePermissionPrompt;
  readonly getActiveWorkSessionId?: () => string | undefined;
  readonly getActiveSessionCode?: () => string | undefined;
  readonly onWorkSessionCreated?: (session: WorkSession) => void;
  readonly onWorkSessionDispatched?: (workSessionId: string) => void;
  readonly onWorkSessionFocused?: (session: WorkSession | null) => void;
  readonly onTasksChanged?: (scopeType: SessionTaskScopeType, scopeId: string) => void;
  readonly onStateChanged?: () => void;
}

export interface RegisteredPluginToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export type PluginToolExposureTier = 'core' | 'deferred';

export interface RegisteredPluginTool extends HarnessTool {
  readonly pluginId: string;
  readonly tier: PluginToolTier;
  /** Exposure tier for D5 tiered tool schema filtering (`core` always exposed; `deferred` omitted from routine work_session/task_worker wire schemas). */
  readonly exposureTier?: PluginToolExposureTier;
  /** External MCP server identifier when proxied via `external-mcp` plugin. */
  readonly externalServerId?: string;
  /** Original upstream tool name on the external MCP server (before `ext_<server>__` namespacing). */
  readonly externalToolName?: string;
  /** Server-isolated SessionApprovalStore key (e.g. `mcp:<serverId>:<tier>`). */
  readonly approvalKind?: string;
  /** True when destructiveHint or local policy forces per-call dangerGuard confirmation. */
  readonly destructive?: boolean;
  readonly annotations?: RegisteredPluginToolAnnotations;
}

export interface AgentPlugin {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly modes: readonly AgentMode[];
  buildSystemPrompt?(ctx: AgentPluginContext): string | undefined;
  /** Optional volatile per-turn prompt tail placed after static prompt prefix when D3 is enabled. */
  buildDynamicSystemPrompt?(ctx: AgentPluginContext): string | undefined;
  createTools(ctx: AgentPluginContext): readonly RegisteredPluginTool[];
}

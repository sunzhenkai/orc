import type { HarnessTool } from 'harnix';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import type {
  BoardTab,
  ConversationMode,
  LanguagePreference,
  Locale,
  OutputMode,
  PermissionMode,
  ReasoningEffort,
  Task,
  TaskExecutionPolicy,
  TaskStatus,
  TaskTier,
  TodoScopeType,
  WorkMode,
} from '../domain/types.js';

export type AgentMode = 'chat' | 'orchestrator' | 'sage' | 'subtask';

export type TrackerToolSignal =
  | { readonly kind: 'todo_updated'; readonly scopeType: TodoScopeType; readonly scopeId: string; readonly totalCount: number }
  | { readonly kind: 'consult_role'; readonly role: string }
  | { readonly kind: 'delegate_role'; readonly role: string }
  | { readonly kind: 'checkpoint_saved'; readonly taskId: string }
  | { readonly kind: 'task_mutated'; readonly taskId: string; readonly action: string }
  | { readonly kind: 'task_dispatched'; readonly taskId: string };

/**
 * Permission tier for plugin tools (encodes D-5 / Q2 policy):
 * - readonly: always allowed (even in readonly mode), never prompts
 * - tracking: internal orc progress tracking (todos, checkpoints), allowed without popup
 * - orchestrator_plan: task/plan/subtask/worker state planning, allowed in ask & auto without popup, denied in readonly
 * - side_effect: mutates live environment or triggers execution (run), prompts in ask, allowed in auto, denied in readonly
 */
export type PluginToolTier = 'readonly' | 'tracking' | 'orchestrator_plan' | 'side_effect';

export interface LiveOrcStateSnapshot {
  readonly workMode: WorkMode;
  readonly conversationMode: ConversationMode;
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
  readonly activeTask?: {
    readonly id: string;
    readonly code: string;
    readonly title: string;
    readonly status: string;
    readonly tier: TaskTier;
    readonly policy: TaskExecutionPolicy;
    readonly permissionMode?: PermissionMode;
    readonly autoCreated: boolean;
    readonly allowedNextStatuses: readonly TaskStatus[];
    readonly activePlanVersion: number | null;
    readonly subtaskCount: number;
    readonly completedSubtaskCount: number;
    readonly latestCheckpointVersion?: number;
    readonly latestCheckpointStage?: string;
    readonly nextAction?: string;
  };
  readonly attachedSubtaskKey?: string;
  readonly activeAgentLabel: string;
  readonly permissionMode: PermissionMode;
  readonly reasoningEffort: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly language?: LanguagePreference;
  readonly effectiveLocale?: Locale;
  readonly todosSummary: {
    readonly scopeType: TodoScopeType;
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
  selectTask?(taskRef: string | null): void;
  switchMode?(mode: WorkMode, boardTab?: BoardTab): void;
  onTodosChanged?(scopeType: TodoScopeType, scopeId: string): void;
  onStateChanged?(): void;
}

export interface AgentPluginContext {
  readonly mode: AgentMode;
  readonly domainId: string;
  readonly domainSlug: string;
  readonly sessionId: string;
  readonly taskId?: string;
  readonly taskCode?: string;
  readonly subtaskKey?: string;
  readonly cwd: string;
  readonly permissionMode: PermissionMode;
  readonly outputMode?: OutputMode;
  readonly processControl?: OrcProcessControlPort;
  readonly onAskPermission?: InteractivePermissionPrompt;
  readonly getActiveTaskId?: () => string | undefined;
  readonly getActiveTaskCode?: () => string | undefined;
  readonly mainDeckNonBlocking?: boolean;
  readonly onTaskCreated?: (task: Task) => void;
  readonly onTaskDispatched?: (taskId: string) => void;
  readonly onTaskFocused?: (task: Task | null) => void;
  readonly onTrackerSignal?: (signal: TrackerToolSignal) => void;
}

export interface RegisteredPluginTool extends HarnessTool {
  readonly pluginId: string;
  readonly tier: PluginToolTier;
}

export interface AgentPlugin {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly modes: readonly AgentMode[];
  buildSystemPrompt?(ctx: AgentPluginContext): string | undefined;
  createTools(ctx: AgentPluginContext): readonly RegisteredPluginTool[];
}

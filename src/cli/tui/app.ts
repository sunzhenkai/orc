import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ProcessTerminal,
  Spacer,
  TUI,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  type OverlayHandle,
  type Terminal,
} from '@mariozechner/pi-tui';
import type {
  DiscoveredLocalAgent,
  HarnessEvent,
  HarnessKind,
  HarnessSlashCommand,
  PermissionRequest,
} from 'harnix';
import { formatAgentErrorMessage } from '../../adapters/acp/acp-compat.js';
import type { ResolvedAcpModelsState } from '../../adapters/acp/local-acp-models.js';
import type { InteractivePermissionPrompt } from '../../adapters/harnix/bridge.js';
import {
  createHerdrAgentReporter,
  createNoopHerdrAgentReporter,
  type HerdrAgentReporter,
} from '../../adapters/herdr/herdr-reporter.js';
import { OrcIpcServer, type IpcContextScope } from '../../adapters/ipc/orc-ipc-server.js';
import {
  SKILL_INVOKE_PREFIX,
  extractSkillMentionNames,
  type WorkspaceSnapshot,
} from '../../adapters/workspace/workspace-inspector.js';
import type {
  BackgroundTaskEvent,
  TaskMcpBridgePayload,
} from '../../app/background-task-service.js';
import type { DiagnosticsReport } from '../../app/diagnostics-service.js';
import {
  extractSessionIdFromHandoff,
  formatSessionKindTag,
  isSessionNoticeHandoff,
} from '../../app/notification-service.js';
import type { OrcApp } from '../../app/orc-app.js';
import {
  ReviewDisambiguationError,
  ReviewEmptyScopeError,
} from '../../app/review-service.js';
import type { SessionRunnerEvent } from '../../app/session-runner-service.js';
import {
  formatDomainWorktreesReport,
  formatTaskWorktreeLine,
  formatWorktreeInspectionReport,
  parseWorktreeSlashArgs,
} from '../../app/worktree-service.js';
import {
  composeQuickReplySubmission,
  formatOutcomeLabelZh,
  formatQuickActionsCompact,
  parseQuickActionSelectionSpec,
  resolveEffectiveQuickActions,
} from '../../app/task-handoff-service.js';
import {
  formatDomainWrapupsList,
  formatTaskWrapupDetail,
} from '../../app/sage-context.js';
import {
  formatOutputModeDescription,
  parseOutputMode,
  toggleOutputMode,
} from '../../domain/output-mode.js';
import {
  getActiveLocale,
  parseLanguagePreference,
  setActiveLocale,
  toggleLocale,
  type LanguagePreference,
} from '../../domain/i18n.js';
import { formatLanguageStatus, formatLocaleName, t } from '../../i18n/index.js';
import {
  parseReviewCommandArgs,
  renderReviewFullMarkdown,
  renderReviewSummaryMarkdown,
  type GitReviewInspection,
  type ParsedReviewCommand,
  type ReviewEngine,
  type ReviewScopeMode,
} from '../../domain/review.js';
import { parseRoleInvocation } from '../../domain/role-mentions.js';
import {
  BUILT_IN_ROLE_SPECS,
  isSingleBindingRoleId,
  parseRoleAssignReference,
  type RoleId,
  type SingleBindingRoleId,
} from '../../domain/roles.js';
import { extractSuggestedTaskTitle, findReferencedTaskCodes } from '../../domain/task-intake.js';
import {
  DEFAULT_UI_PREFERENCES,
  REASONING_EFFORT_OPTIONS,
  assessDangerousAction,
  assessOrchestratorInput,
  doesBindingMatchPreset,
  findMatchingAgentPreset,
  formatAgentPresetSpec,
  formatBinding,
  formatTaskPolicyCompact,
  formatTaskPresetBadge,
  getTaskLaunchPreset,
  isTaskWorkspaceWriteGated,
  normalizeConversationMode,
  parseBindingSpec,
  parseDangerousCategoryFromKind,
  parsePresetLaunchArgs,
  parsePresetReference,
  parseReasoningEffortStrict,
  parseTaskPresetStrict,
  parseTaskStatusStrict,
  parseTaskTierStrict,
  parseTaskWorkflowStrict,
  searchTaskCandidates,
  stripBindingPermission,
  toAgentPresetBinding,
  type AgentBinding,
  type AgentPreset,
  type BoardTab,
  type ConversationMode,
  type Domain,
  type LlmHarnessKind,
  type TaskIntakeAssessment,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type Session,
  type SessionKind,
  type StoredMessage,
  type Subtask,
  type Task,
  type TaskArchiveFilter,
  type TaskHandoffView,
  type TaskPreset,
  type TaskQuickAction,
  type TaskWorkflow,
  type TodoScopeType,
  type WorkMode,
} from '../../domain/types.js';
import {
  formatWorkspaceInitGitignorePrompt,
  formatWorkspaceInitReport,
  parseOrcCommandArgs,
  wrapOrcPromptForTurn,
} from '../../domain/orc-command.js';
import {
  formatOrcConfigSummary,
  isReadOnlyOrcSlashCommand,
  normalizeOrcCommand,
} from '../../plugins/orc-control-plugin.js';
import type {
  AgentMode,
  LiveOrcStateSnapshot,
  OrcCommandExecutionResult,
  OrcProcessControlPort,
} from '../../plugins/types.js';
import {
  COMMAND_INVOKE_PREFIX,
  OrcAutocompleteProvider,
  ORC_SLASH_COMMANDS,
  TASK_CONTEXT_SHORTHAND_COMMANDS,
  filterNonSkillAcpCommands,
  isTaskContextShorthandCommand,
  localizeCommandGroup,
  localizeOrcCommandDescription,
  localizeTaskShorthandDescription,
  parseTaskContextResumeArgs,
  parseTaskPolicyArguments,
  stripOptionalLeadingSeparator,
  type ActiveTaskCompletionContext,
  type PendingQuickDispositionSource,
  type TaskContextShorthandName,
} from './commands.js';
import { ApprovalCardComponent, type ApprovalOutcome } from './components/approval-card.js';
import {
  BoardOverlayComponent,
  type BoardAction,
  type BoardData,
  type BoardTaskRow,
  type BoardTodoScopeItem,
} from './components/board-overlay.js';
import { ComposerDockComponent, type ComposerInboxItem } from './components/composer-dock.js';
import { LaunchDeckComponent } from './components/launch-deck.js';
import {
  MessageFeedComponent,
  type AssistantFeedItem,
  type FeedItem,
  type FeedTaskRef,
  type NoticeFeedItem,
} from './components/message-feed.js';
import { MissionStripComponent } from './components/mission-strip.js';
import { FuzzyPickerModal, type PickerItem } from './components/pickers.js';
import { PlanViewerComponent } from './components/plan-viewer.js';
import {
  MIN_SPLIT_WIDTH,
  SplitWorkspaceComponent,
  computeSplitWidths,
} from './components/split-workspace.js';
import { StatusLineComponent, type StatusLineState } from './components/status-line.js';
import {
  TaskInboxOverlayComponent,
  type TaskInboxAction,
  type TaskInboxData,
} from './components/task-inbox-overlay.js';
import {
  TaskSidebarComponent,
  type SidebarSessionRow,
  type TaskSidebarAction,
  type TaskSidebarLiveMeta,
  type TaskSidebarState,
} from './components/task-sidebar.js';
import { copyTextToClipboard, type ClipboardCopyResult } from './clipboard.js';
import { installTuiLayoutGuards, type HeightAwareOverlay } from './layout-safety.js';
import {
  DISABLE_MOUSE_TRACKING_SEQ,
  ENABLE_MOUSE_TRACKING_SEQ,
  ENTER_ALT_SCREEN_SEQ,
  EXIT_ALT_SCREEN_SEQ,
  isLeftMouseDrag,
  isLeftMousePress,
  isLeftMouseRelease,
  MOUSE_WHEEL_SCROLL_LINES,
  parseMouseInput,
} from './mouse.js';
import { ScreenSelectionManager } from './selection.js';
import { TASK_SPINNER_FRAMES } from './task-status-icons.js';
import { formatRelativeTime, formatTokenCount, palette, sanitizeInlineText, type TrackMode } from './theme.js';

export function resolveOrcBinPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../bin.js'),
    path.resolve(here, '../../../dist/cli/bin.js'),
  ];
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

export interface TuiOptions {
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly taskRef?: string;
  readonly subtaskKey?: string;
  readonly binding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly outputMode?: OutputMode;
  readonly language?: LanguagePreference;
  readonly cwd?: string;
  readonly showThinking?: boolean;
  readonly terminal?: Terminal;
  readonly herdrReporter?: HerdrAgentReporter;
  /** Optional custom clipboard writer (tests can inject this to capture copied text). */
  readonly clipboardWriter?: (text: string) => ClipboardCopyResult;
  /** Automatically trigger a Main Orchestrator summary when background tasks finish while Main is idle (default: true). */
  readonly autoSummaryOnFinish?: boolean;
  /** Debounce window in milliseconds to coalesce concurrent background task completions into one Main summary (default: 150). */
  readonly autoSummaryDebounceMs?: number;
}

const EFFORT_CYCLE: readonly ReasoningEffort[] = ['off', 'low', 'medium', 'high'];
const PERM_CYCLE: readonly PermissionMode[] = ['readonly', 'ask', 'auto'];

export type BusyOutcome = 'completed' | 'cancelled' | 'error';

export interface BusySubmissionContext {
  readonly acpCommandNames?: ReadonlySet<string>;
  readonly skillNames?: ReadonlySet<string>;
  readonly configuredAcpIds?: ReadonlySet<string>;
  readonly presetIds?: ReadonlySet<string>;
  readonly hasActiveTask?: boolean;
  readonly activeTaskCode?: string;
}

function splitQuotedArgs(raw: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === quote) {
        cur += quote;
        i += 1;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (cur.length > 0) {
        args.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) {
    args.push(cur);
  }
  return args;
}

export type BusySubmissionDecision =
  | { readonly kind: 'immediate'; readonly affectsNextTurn: boolean }
  | { readonly kind: 'queue' }
  | { readonly kind: 'unknown'; readonly command: string }
  | { readonly kind: 'blocked'; readonly command: string; readonly reason: string };

/**
 * Classifies a submitted TUI input while a turn is already running (`busy === true`):
 * - `immediate`: safe non-blocking config mutation (takes effect next turn) or read-only / exit command
 * - `queue`: message / turn / shell input queued FIFO and sent automatically once the active turn finishes
 * - `unknown`: unrecognized `$command` (reported immediately without disrupting the active turn)
 * - `blocked`: session/mode/task mutation, modal picker, or busy-scanning command not safe mid-turn
 */
export function classifyBusySubmission(
  trimmed: string,
  ctx: BusySubmissionContext = {},
): BusySubmissionDecision {
  if (trimmed.startsWith('!')) {
    const command = (trimmed.startsWith('!!') ? trimmed.slice(2) : trimmed.slice(1)).trim();
    return command.length > 0
      ? { kind: 'queue' }
      : { kind: 'immediate', affectsNextTurn: false };
  }

  if (!trimmed.startsWith(COMMAND_INVOKE_PREFIX)) {
    const roleInvocation = parseRoleInvocation(trimmed);
    if (roleInvocation && !roleInvocation.prompt) {
      if (roleInvocation.roleId === 'orchestrator') {
        return {
          kind: 'blocked',
          command: '@orchestrator',
          reason: 'Switching work mode is unavailable while a turn is running; include a prompt to queue it.',
        };
      }
      return {
        kind: 'blocked',
        command: `@${roleInvocation.roleId}`,
        reason: 'Include a prompt after the role mention to queue a turn.',
      };
    }
    return { kind: 'queue' };
  }

  const spaceIdx = trimmed.indexOf(' ');
  const cmdName = (spaceIdx >= 0 ? trimmed.slice(1, spaceIdx) : trimmed.slice(1)).toLowerCase();
  const rest = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';

  if (cmdName.startsWith('tpl:')) {
    return { kind: 'queue' };
  }

  switch (cmdName) {
    case 'exit':
    case 'quit':
    case 'help':
    case 'expand':
    case 'sidebar':
    case 'inbox':
    case 'do':
    case 'agents':
    case 'subtasks':
    case 'logs':
    case 'ship':
    case 'shape':
    case 'fix':
    case 'epic':
    case 'research':
      return { kind: 'immediate', affectsNextTurn: false };

    case 'digest':
      return { kind: 'queue' };

    case 'permission':
    case 'perm':
    case 'think':
    case 'output':
    case 'lang':
    case 'engine':
      return { kind: 'immediate', affectsNextTurn: true };

    case 'context':
      return {
        kind: 'immediate',
        affectsNextTurn: rest === 'on' || rest === 'off',
      };

    case 'model': {
      const lower = rest.toLowerCase();
      if (!rest || lower === 'all' || lower === 'refresh') {
        return {
          kind: 'blocked',
          command: '$model',
          reason: 'Interactive model picker/probe is unavailable while busy; pass a model ID directly (e.g. $model <id>).',
        };
      }
      return { kind: 'immediate', affectsNextTurn: true };
    }

    case 'agent': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$agent',
          reason: 'Interactive agent picker is unavailable while busy; pass an agent spec directly (e.g. $agent acp:<id>).',
        };
      }
      const sub = rest.split(/\s+/u)[0]!.toLowerCase();
      if (sub === 'list') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (sub === 'discover' || sub === 'probe') {
        return {
          kind: 'blocked',
          command: `$agent ${sub}`,
          reason: 'Scanning or probing agents is unavailable while a turn is running.',
        };
      }
      const lower = rest.toLowerCase();
      if (
        lower === 'native' ||
        lower === 'pi' ||
        rest.includes(':') ||
        ctx.configuredAcpIds?.has(rest) ||
        ctx.presetIds?.has(lower)
      ) {
        return { kind: 'immediate', affectsNextTurn: true };
      }
      return {
        kind: 'blocked',
        command: `$agent ${rest}`,
        reason: 'Unregistered agent lookup requires scanning and is unavailable while busy; use kind:id format or wait until idle.',
      };
    }

    case 'preset':
    case 'presets': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$preset',
          reason: 'Interactive preset picker is unavailable while busy; use $preset list | use <id> | save <id> | next.',
        };
      }
      const sub = rest.split(/\s+/u)[0]!.toLowerCase();
      if (sub === 'list' || sub === 'ls') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      return { kind: 'immediate', affectsNextTurn: true };
    }

    case 'provider': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$provider',
          reason: 'Interactive provider hub is unavailable while busy; use $provider use|enable|disable|remove <id>.',
        };
      }
      const parts = rest.split(/\s+/u);
      const sub = parts[0]!.toLowerCase();
      if (sub === 'list') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (sub === 'use' || sub === 'enable' || sub === 'disable' || sub === 'remove') {
        return { kind: 'immediate', affectsNextTurn: Boolean(parts[1]) };
      }
      if (sub === 'catalog' || sub === 'add' || sub === 'refresh' || sub === 'senv') {
        return {
          kind: 'blocked',
          command: `$provider ${sub}`,
          reason: 'Provider catalog, refresh, and senv import commands are unavailable while busy.',
        };
      }
      return { kind: 'immediate', affectsNextTurn: false };
    }

    case 'role':
    case 'roles': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$role',
          reason: 'Interactive role studio is unavailable while busy; pass a subcommand (e.g. $role set ...).',
        };
      }
      const tokens = rest.split(/\s+/u).filter(Boolean);
      const sub = (tokens[0] ?? '').toLowerCase();
      if (sub === 'list' || sub === 'ls' || sub === 'show') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (sub === 'set' || sub === 'reset') {
        return { kind: 'immediate', affectsNextTurn: true };
      }
      if (sub === 'council') {
        const action = (tokens[1] ?? '').toLowerCase();
        if (
          action === 'preset' ||
          action === 'master' ||
          action === 'add' ||
          action === 'add-seat' ||
          action === 'remove' ||
          action === 'rm' ||
          action === 'remove-seat' ||
          action === 'clear'
        ) {
          return { kind: 'immediate', affectsNextTurn: true };
        }
        return { kind: 'immediate', affectsNextTurn: false };
      }
      return { kind: 'immediate', affectsNextTurn: false };
    }

    case 'assign': {
      const parts = rest ? rest.split(/\s+/u) : [];
      if (parts.length >= 2) {
        return { kind: 'immediate', affectsNextTurn: true };
      }
      return {
        kind: 'blocked',
        command: '$assign',
        reason: 'Interactive subtask/agent picker is unavailable while busy; pass $assign <key> <spec>.',
      };
    }

    case 'worktree': {
      return { kind: 'immediate', affectsNextTurn: true };
    }

    case 'orc': {
      const parsedOrc = parseOrcCommandArgs(rest);
      if (parsedOrc.kind === 'menu') {
        return {
          kind: 'blocked',
          command: '$orc',
          reason:
            'Interactive $orc menu is unavailable while busy; pass $orc init --gitignore, $orc config, or $orc <prompt>.',
        };
      }
      if (parsedOrc.kind === 'config') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (parsedOrc.kind === 'init') {
        if (parsedOrc.dryRun || parsedOrc.addToGitignore !== undefined) {
          return { kind: 'immediate', affectsNextTurn: false };
        }
        return {
          kind: 'blocked',
          command: '$orc init',
          reason:
            'Interactive .gitignore confirmation is unavailable while busy; pass $orc init --gitignore or $orc init --no-gitignore.',
        };
      }
      return { kind: 'queue' };
    }

    case 'council':
      return rest ? { kind: 'queue' } : { kind: 'immediate', affectsNextTurn: false };

    case 'review': {
      if (!rest) {
        return {
          kind: 'blocked',
          command: '$review',
          reason:
            'Interactive review picker is unavailable while busy; pass an explicit scope (e.g. $review uncommitted) to queue it.',
        };
      }
      const sub = rest.split(/\s+/u)[0]!.toLowerCase();
      if (sub === 'inspect' || sub === 'status' || sub === 'preview' || sub === 'prefs' || sub === 'pref') {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (sub === 'probe') {
        return {
          kind: 'blocked',
          command: '$review probe',
          reason: 'Probing ACP review capabilities is unavailable while a turn is running.',
        };
      }
      return { kind: 'queue' };
    }

    case 'prompt':
      return rest
        ? { kind: 'queue' }
        : {
            kind: 'blocked',
            command: '$prompt',
            reason: 'Interactive prompt picker is unavailable while busy; pass $prompt <template> [args].',
          };

    case 'domain':
      return rest.toLowerCase() === 'list'
        ? { kind: 'immediate', affectsNextTurn: false }
        : {
            kind: 'blocked',
            command: '$domain',
            reason: 'Switching or creating domains is unavailable while a turn is running.',
          };

    case 'session':
      return rest.toLowerCase() === 'list'
        ? { kind: 'immediate', affectsNextTurn: false }
        : {
            kind: 'blocked',
            command: '$session',
            reason: 'Switching or creating sessions is unavailable while a turn is running.',
          };

    case 'task': {
      if (
        rest === 'list' ||
        rest.startsWith('list ') ||
        rest === 'show' ||
        rest.startsWith('show ') ||
        rest === 'wrapup' ||
        (rest.startsWith('wrapup ') && !/(?:^|\s)clear$/iu.test(rest.slice(6).trim())) ||
        rest === 'inbox' ||
        rest === 'ack' ||
        rest.startsWith('ack ') ||
        rest === 'bg' ||
        rest.startsWith('bg ')
      ) {
        return { kind: 'immediate', affectsNextTurn: false };
      }
      if (rest === 'digest' || rest.startsWith('digest ')) {
        return { kind: 'queue' };
      }
      if (rest === 'auto' || rest.startsWith('auto ')) {
        return { kind: 'immediate', affectsNextTurn: rest.startsWith('auto ') };
      }
      const sp = rest.indexOf(' ');
      const taskSub = (sp >= 0 ? rest.slice(0, sp) : rest).toLowerCase();
      const taskSubRest = sp >= 0 ? rest.slice(sp + 1).trim() : '';
      if (
        (taskSub === 'pause' ||
          taskSub === 'cancel' ||
          taskSub === 'archive' ||
          taskSub === 'resume' ||
          taskSub === 'reply') &&
        taskSubRest.length > 0
      ) {
        const firstTarget = taskSubRest.split(/\s+/u)[0] ?? '';
        const targetsActive =
          Boolean(ctx.activeTaskCode) &&
          firstTarget.toLowerCase() === ctx.activeTaskCode!.toLowerCase();
        if (!targetsActive) {
          return { kind: 'immediate', affectsNextTurn: false };
        }
      }
      return {
        kind: 'blocked',
        command: '$task',
        reason: 'Switching or mutating the active task is unavailable while a turn is running.',
      };
    }

    case 'clear':
      return {
        kind: 'blocked',
        command: '$clear',
        reason: 'Clearing the feed is unavailable while a turn is streaming.',
      };

    case 'switch':
    case 'board':
    case 'new':
    case 'sessions':
    case 'use':
    case 'promote':
    case 'back':
    case 'attach':
    case 'done':
    case 'plan':
    case 'revise':
    case 'approve':
    case 'split':
    case 'run':
    case 'retry':
    case 'discover':
    case 'probe':
    case 'senv':
    case 'doctor':
      return {
        kind: 'blocked',
        command: `$${cmdName}`,
        reason: 'Unavailable while a turn is running; wait for completion or press Esc to cancel.',
      };

    default: {
      if (isTaskContextShorthandCommand(cmdName)) {
        if (ctx.hasActiveTask) {
          if (cmdName === 'show' || cmdName === 'ack') {
            return { kind: 'immediate', affectsNextTurn: false };
          }
          return {
            kind: 'blocked',
            command: `$${cmdName}`,
            reason: 'Mutating the active task is unavailable while a turn is running; wait for completion or press Esc to cancel.',
          };
        }
        if (ctx.acpCommandNames?.has(cmdName)) {
          return { kind: 'queue' };
        }
        return {
          kind: 'blocked',
          command: `$${cmdName}`,
          reason: `'$${cmdName}' requires an active task context. Enter a task first ($task use) or use '$task ${cmdName}'.`,
        };
      }
      if (ctx.acpCommandNames?.has(cmdName)) {
        return { kind: 'queue' };
      }
      return { kind: 'unknown', command: cmdName };
    }
  }
}

interface PendingApprovalEntry {
  readonly id: string;
  readonly taskId?: string;
  readonly taskCode?: string;
  readonly taskTitle?: string;
  readonly sessionId?: string;
  readonly sessionKind?: SessionKind;
  readonly sessionTitle?: string;
  readonly request: PermissionRequest;
  readonly inferredKind: string;
  readonly resolve: (outcome: ApprovalOutcome) => void;
}

export interface ApprovalSourceMeta {
  readonly taskId?: string;
  readonly taskCode?: string;
  readonly taskTitle?: string;
  readonly sessionId?: string;
  readonly sessionKind?: SessionKind;
  readonly sessionTitle?: string;
}

export class OrcTuiController {
  readonly tui: TUI;
  readonly launchDeck: LaunchDeckComponent;
  readonly feed: MessageFeedComponent;
  readonly missionStrip: MissionStripComponent;
  readonly composer: ComposerDockComponent;
  readonly taskSidebar: TaskSidebarComponent;
  readonly statusLine: StatusLineComponent;
  readonly workspaceLayout: SplitWorkspaceComponent;
  readonly selection = new ScreenSelectionManager();

  private readonly app: OrcApp;
  private readonly options: TuiOptions;
  private readonly autocomplete: OrcAutocompleteProvider;
  private readonly inboxAutocomplete: OrcAutocompleteProvider;
  private readonly inboxReplyHistory: string[] = [];

  private domain: Domain;
  private conversationMode: ConversationMode;
  private lastBoardTab: BoardTab;
  private showTaskSidebar: boolean;
  private sidebarFocused = false;
  private activeTask: Task | undefined;
  private attachedSubtask: Subtask | undefined;
  private chatSession: Session;
  private orchestratorSession: Session;
  private sageSession: Session;
  private activeFeedSessionId: string;
  private readonly feedCacheBySessionId = new Map<
    string,
    {
      readonly items: readonly FeedItem[];
      readonly syncedDbMessageCount: number;
      readonly lastSyncedMessageId?: string;
    }
  >();
  private taskReturnMode: ConversationMode | undefined;
  private bindingOverride: AgentBinding | undefined;
  private activePresetId: string | undefined;
  private permissionMode: PermissionMode;
  private reasoningEffort: ReasoningEffort;
  private outputMode: OutputMode;
  private llmHarnessKind: LlmHarnessKind;
  private injectWorkspaceContext: boolean;
  private expandDetails: boolean;
  private ipcServer: OrcIpcServer | undefined;
  private ipcServerStartPromise: Promise<OrcIpcServer> | undefined;
  private ipcClosePromise: Promise<void> | undefined;
  private activeBoardOverlay: BoardOverlayComponent | undefined;
  private activeInboxOverlay: TaskInboxOverlayComponent | undefined;

  private workspaceSnapshot: WorkspaceSnapshot | undefined;
  private diagnosticsReport: DiagnosticsReport | undefined;
  private discoveredAcpAgents: readonly DiscoveredLocalAgent[] = [];
  private readonly acpModelsCache = new Map<string, ResolvedAcpModelsState>();
  private readonly acpModelWarmAttempted = new Set<string>();
  private acpModelWarmAbort: AbortController | undefined;
  private acpCommands: readonly HarnessSlashCommand[] = [];
  private pendingShellContext: string | undefined;

  private activeAbort: AbortController | undefined;
  private busy = false;
  private busyLabel = '';
  private busyStartedAt: number | undefined;
  private lastDurationMs: number | undefined;
  private spinnerTick = 0;
  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  private lastCtrlCAt = 0;
  private pendingExitConfirmAt = 0;
  private readonly queuedInputs: string[] = [];
  private queueDrainScheduled = false;
  private autoSummaryTimer: ReturnType<typeof setTimeout> | undefined;
  private autoSummaryRunning = false;
  private readonly autoSummaryAttemptedIds = new Set<string>();
  private readonly notifiedStuckAlertKeyByTaskId = new Map<string, string>();

  private readonly runningSinceBySubtaskKey = new Map<string, number>();
  private readonly activeToolBySubtaskKey = new Map<string, string>();
  private readonly approvalQueue: PendingApprovalEntry[] = [];
  private activeApprovalEntry: PendingApprovalEntry | undefined;
  private activeApprovalReleaseBlocked: (() => void) | undefined;
  private approvalSeq = 0;
  private backgroundUnsubscribe: (() => void) | undefined;
  private sessionRunnerUnsubscribe: (() => void) | undefined;
  private handoffUnsubscribe: (() => void) | undefined;
  private notificationUnsubscribe: (() => void) | undefined;
  private activeOverlay: OverlayHandle | undefined;
  private mouseTrackingEnabled = false;
  private altScreenEnabled = false;
  private copyNoticeText: string | undefined;
  private copyNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingFallbackSidebarPress: { readonly col: number; readonly row: number } | undefined;
  private exitResolve: (() => void) | undefined;
  private closed = false;
  private readonly herdr: HerdrAgentReporter;
  private herdrReleasePromise: Promise<void> | undefined;
  private signalCleanup: (() => void) | undefined;

  constructor(app: OrcApp, options: TuiOptions = {}) {
    this.app = app;
    this.options = options;

    const prefs = app.getUiPreferences();
    const harnixSettings = app.agents.getHarnixSettings();
    this.permissionMode = options.permissionMode ?? prefs.permissionMode;
    this.reasoningEffort = options.binding?.reasoningEffort ?? prefs.reasoningEffort;
    this.outputMode = options.outputMode ?? prefs.outputMode;
    this.app.syncActiveLocale(options.language);
    this.llmHarnessKind =
      prefs.llmHarnessKind ?? (harnixSettings.defaultKind === 'pi' ? 'pi' : 'native');
    this.injectWorkspaceContext = prefs.injectWorkspaceContext;
    this.expandDetails = options.showThinking ? true : prefs.expandDetails;
    this.lastBoardTab = prefs.lastBoardTab ?? 'tasks';
    this.showTaskSidebar = prefs.showTaskSidebar;

    this.domain = app.domains.resolve(options.domainSlug);
    this.activeTask = options.taskRef ? app.planner.getTask(options.taskRef) : undefined;
    if (this.activeTask) {
      const taskDomain = app.store.getDomainById(this.activeTask.domainId);
      if (taskDomain) this.domain = taskDomain;
    }

    this.conversationMode = this.activeTask
      ? this.modeForTask(this.activeTask)
      : (prefs.workMode ?? DEFAULT_UI_PREFERENCES.workMode);
    this.orchestratorSession = app.chat.getOrCreateOrchestratorSession(this.domain, options.cwd);
    this.sageSession = app.chat.getOrCreateSageSession(this.domain, options.cwd);
    if (this.conversationMode === 'orchestrator' && !this.activeTask && this.orchestratorSession.taskId) {
      const boundTask = app.store.getTaskById(this.orchestratorSession.taskId);
      if (boundTask && boundTask.status !== 'completed' && boundTask.status !== 'cancelled') {
        this.activeTask = boundTask;
      }
    } else if (this.conversationMode === 'sage' && !this.activeTask && this.sageSession.taskId) {
      const boundTask = app.store.getTaskById(this.sageSession.taskId);
      if (boundTask && boundTask.status !== 'completed' && boundTask.status !== 'cancelled') {
        this.activeTask = boundTask;
      }
    }

    this.attachedSubtask =
      this.activeTask && options.subtaskKey
        ? app.store.getSubtaskByKey(this.activeTask.id, options.subtaskKey)
        : undefined;

    this.chatSession = options.sessionId
      ? app.chat.getSession(options.sessionId)
      : app.chat.getOrCreateLatestChatSession(this.domain, options.cwd);
    if (options.sessionId) {
      if (this.chatSession.kind === 'orchestrator') {
        this.conversationMode = 'orchestrator';
        this.orchestratorSession = this.chatSession;
      } else if (this.chatSession.kind === 'sage') {
        this.conversationMode = 'sage';
        this.sageSession = this.chatSession;
      } else if (this.chatSession.kind === 'chat' && !this.activeTask) {
        this.conversationMode = 'chat';
      }
    }
    this.bindingOverride = options.binding;
    if (!options.binding) {
      const savedPreset = app.agents.getEffectiveActivePreset(harnixSettings);
      if (savedPreset && savedPreset.reasoningEffort === this.reasoningEffort) {
        try {
          app.agents.validatePresetUsable(savedPreset, this.domain);
          this.bindingOverride = toAgentPresetBinding(savedPreset, {
            permissionMode: this.permissionMode,
          });
          this.activePresetId = savedPreset.id;
        } catch {
          // Preset is no longer usable; clear stale activePresetId and fall back cleanly
          app.agents.setActiveAgentPresetId(null);
        }
      }
    }
    this.herdr =
      options.herdrReporter ??
      (options.terminal ? createNoopHerdrAgentReporter() : createHerdrAgentReporter());

    const terminal = options.terminal ?? new ProcessTerminal();
    this.tui = new TUI(terminal, true);
    installTuiLayoutGuards(this.tui, {
      onFrameCaptured: (frame) => {
        const split = computeSplitWidths(frame.termWidth, this.showTaskSidebar);
        this.selection.captureFrame(frame, split, 1);
      },
      applySelectionHighlight: (lines, viewportStart, termWidth) =>
        this.selection.applyHighlight(lines, viewportStart, termWidth),
    });
    const origTuiStart = this.tui.start.bind(this.tui);
    this.tui.start = () => {
      this.enterAltScreen();
      this.setMouseTrackingEnabled(true);
      origTuiStart();
    };

    const initialTaskRows = this.buildTaskRows();
    const initialLiveByTaskId = this.buildLiveTaskMetaMap(initialTaskRows);
    this.launchDeck = new LaunchDeckComponent(this.buildLaunchDeckData(initialLiveByTaskId));
    this.feed = new MessageFeedComponent();
    this.feed.setExpandDetails(this.expandDetails);
    this.feed.setHideToolLogs(this.shouldHideFeedToolLogs());
    this.missionStrip = new MissionStripComponent(this.buildMissionStripState(initialLiveByTaskId));
    this.composer = new ComposerDockComponent(this.tui, this.buildComposerStatus(initialLiveByTaskId));
    this.taskSidebar = new TaskSidebarComponent(
      this.buildTaskSidebarState(initialTaskRows, initialLiveByTaskId),
      (action) => this.handleTaskSidebarAction(action),
      () => this.tui.requestRender(),
    );
    this.statusLine = new StatusLineComponent(this.buildStatusLineState(initialTaskRows));
    this.workspaceLayout = new SplitWorkspaceComponent(
      [this.launchDeck, new Spacer(1), this.feed],
      [this.missionStrip, this.composer],
      this.taskSidebar,
      this.statusLine,
      () => this.tui.terminal.rows || 24,
      this.showTaskSidebar,
    );

    this.autocomplete = new OrcAutocompleteProvider(this.buildCompletionSources());
    this.composer.setAutocompleteProvider(this.autocomplete);
    this.inboxAutocomplete = new OrcAutocompleteProvider(this.buildInboxCompletionSources());

    this.tui.addChild(this.workspaceLayout);

    this.composer.editor.onSubmit = (text) => {
      void this.handleSubmit(text);
    };

    this.installGlobalKeybindings();
    this.backgroundUnsubscribe = this.app.backgroundTasks.subscribe((ev) => {
      this.handleBackgroundTaskEvent(ev);
    });
    this.sessionRunnerUnsubscribe = this.app.sessionRunner.subscribe((ev) => {
      this.handleSessionRunnerEvent(ev);
    });
    this.handoffUnsubscribe = this.app.handoffs.subscribe(() => {
      if (!this.closed) {
        this.refreshUi();
      }
    });
    this.notificationUnsubscribe = this.app.notifications.subscribe(() => {
      if (!this.closed) {
        this.refreshUi();
      }
    });
    this.activeFeedSessionId = this.currentSessionId();
    this.loadActiveSessionHistory();
  }

  getRunningBackgroundTaskCount(): number {
    return this.app.backgroundTasks.getRunningCount();
  }

  getRunningSessionCount(): number {
    return this.app.sessionRunner.getRunningCount();
  }

  getTotalRunningCount(): number {
    return this.app.backgroundTasks.getRunningCount() + this.app.sessionRunner.getRunningCount();
  }

  getPendingHandoffCount(): number {
    return this.app.notifications.getPendingCount(this.domain.slug);
  }

  isInboxOverlayOpen(): boolean {
    return Boolean(this.activeInboxOverlay);
  }

  getInboxOverlay(): TaskInboxOverlayComponent | undefined {
    return this.activeInboxOverlay;
  }

  getPendingApprovalCount(): number {
    return this.approvalQueue.length + (this.activeApprovalEntry ? 1 : 0);
  }

  isBusy(): boolean {
    return this.busy || this.isCurrentSessionRunning();
  }

  isClosed(): boolean {
    return this.closed;
  }

  getConversationMode(): ConversationMode {
    return this.conversationMode;
  }

  getActiveBoardTab(): BoardTab {
    return this.lastBoardTab;
  }

  getOutputMode(): OutputMode {
    return this.outputMode;
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  getActiveTask(): Task | undefined {
    return this.activeTask;
  }

  isTaskSidebarVisible(): boolean {
    return this.showTaskSidebar;
  }

  isTaskSidebarFocused(): boolean {
    return this.sidebarFocused;
  }

  getQueuedInputs(): readonly string[] {
    if (this.queuedInputs.length > 0) {
      return [...this.queuedInputs];
    }
    if (!this.activeTask && !this.attachedSubtask) {
      const live = this.app.sessionRunner.getLiveView(this.currentSessionId());
      if (live && live.queuedFollowUps.length > 0) {
        return [...live.queuedFollowUps];
      }
    }
    return [];
  }

  private isTaskDeckMode(mode: ConversationMode = this.conversationMode): boolean {
    return mode === 'orchestrator' || mode === 'sage';
  }

  private modeForTask(task: Pick<Task, 'policy'>): ConversationMode {
    return task.policy.workflow === 'sage' ? 'sage' : 'orchestrator';
  }

  private bindDeckSessionTask(mode: ConversationMode, taskId: string | null): void {
    if (mode === 'sage') {
      this.sageSession = this.app.chat.bindSessionTask(this.sageSession.id, taskId);
    } else if (mode === 'orchestrator') {
      this.orchestratorSession = this.app.chat.bindSessionTask(this.orchestratorSession.id, taskId);
    }
  }

  private currentCwd(): string {
    return (
      this.activeTask?.cwd ??
      (this.conversationMode === 'sage'
        ? this.sageSession.cwd
        : this.conversationMode === 'orchestrator'
          ? this.orchestratorSession.cwd
          : this.chatSession.cwd)
    );
  }

  private currentAgentMode(): AgentMode {
    if (this.attachedSubtask && this.activeTask) return 'subtask';
    if (this.activeTask) return this.modeForTask(this.activeTask);
    if (this.conversationMode === 'sage') return 'sage';
    if (this.conversationMode === 'orchestrator') return 'orchestrator';
    return 'chat';
  }

  private currentTrackMode(): TrackMode {
    if (this.attachedSubtask && this.activeTask) return 'subtask';
    if (this.activeTask) return this.activeTask.policy.workflow === 'sage' ? 'sage' : 'task';
    if (this.conversationMode === 'sage') return 'sage';
    if (this.conversationMode === 'orchestrator') return 'task';
    return 'chat';
  }

  private shouldHideFeedToolLogs(): boolean {
    return this.conversationMode === 'sage' && !this.activeTask && !this.attachedSubtask;
  }

  private isCurrentSessionRunning(): boolean {
    if (this.attachedSubtask) return this.busy;
    if (this.activeTask) return this.app.backgroundTasks.isTaskRunning(this.activeTask.id);
    return this.app.sessionRunner.isSessionRunning(this.currentSessionId());
  }

  private currentSession(): Session {
    if (this.conversationMode === 'sage') return this.sageSession;
    if (this.conversationMode === 'orchestrator') return this.orchestratorSession;
    return this.chatSession;
  }

  private currentSessionId(): string {
    if (this.attachedSubtask) return this.attachedSubtask.sessionId;
    if (this.activeTask) return this.activeTask.orchestratorSessionId;
    return this.currentSession().id;
  }

  private currentTodoScope(): {
    readonly scopeType: TodoScopeType;
    readonly scopeId: string;
    readonly label: string;
  } {
    if (this.activeTask) {
      return {
        scopeType: 'task',
        scopeId: this.activeTask.id,
        label: `${this.activeTask.code} ${this.activeTask.title}`,
      };
    }
    return {
      scopeType: 'session',
      scopeId: this.currentSessionId(),
      label:
        this.conversationMode === 'sage'
          ? 'Sage'
          : this.conversationMode === 'orchestrator'
            ? 'Orchestrator'
            : this.chatSession.title,
    };
  }

  private resolveActiveBindingInfo(): {
    readonly label: string;
    readonly harnessKind?: HarnessKind;
    readonly providerId?: string;
    readonly acpAgentId?: string;
    readonly model?: string;
    readonly effectiveModel?: string;
  } {
    try {
      const activeSession = this.currentSession();
      const orchestratorRoleBinding =
        !this.attachedSubtask && this.isTaskDeckMode() && !activeSession.binding
          ? this.app.roles.getRoleBinding('orchestrator')
          : undefined;
      const r = this.app.agents.resolveBinding({
        domain: this.domain,
        ...(this.attachedSubtask?.binding
          ? { subtaskBinding: this.attachedSubtask.binding }
          : activeSession.binding
            ? { sessionBinding: activeSession.binding }
            : orchestratorRoleBinding
              ? { sessionBinding: orchestratorRoleBinding }
              : {}),
        ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
        permissionModeOverride: this.permissionMode,
      });
      const target =
        r.binding.harnessKind === 'acp'
          ? r.binding.acpAgentId ?? 'default'
          : r.binding.providerId ?? 'default';
      const explicitModel = r.binding.model;
      const effectiveModel =
        explicitModel ??
        (r.binding.harnessKind === 'acp' && r.binding.acpAgentId
          ? this.app.agents.getCachedAcpModelId(r.binding.acpAgentId, this.currentSessionId()) ??
            this.acpModelsCache.get(r.binding.acpAgentId)?.currentModelId
          : undefined);
      return {
        label: `${r.binding.harnessKind}:${target}${effectiveModel ? `@${effectiveModel}` : ''}`,
        harnessKind: r.binding.harnessKind,
        ...(r.binding.providerId ? { providerId: r.binding.providerId } : {}),
        ...(r.binding.acpAgentId ? { acpAgentId: r.binding.acpAgentId } : {}),
        ...(explicitModel ? { model: explicitModel } : {}),
        ...(effectiveModel ? { effectiveModel } : {}),
      };
    } catch {
      return { label: 'unconfigured ($agent or $provider)' };
    }
  }

  private resolveActiveAgentLabel(): string {
    return this.resolveActiveBindingInfo().label;
  }

  private buildLaunchDeckData(
    liveByTaskId: ReadonlyMap<string, TaskSidebarLiveMeta> = this.buildLiveTaskMetaMap(),
  ) {
    return {
      version: '0.1.0',
      conversationMode: this.conversationMode,
      activeDomain: this.domain,
      domains: this.app.domains.list(),
      activeAgentLabel: this.resolveActiveAgentLabel(),
      tasks: this.app.planner.listTasks(this.domain.slug),
      recentSessions: this.app.chat.listChatSessions(this.domain.slug),
      liveByTaskId,
      spinnerTick: this.spinnerTick,
      ...(this.workspaceSnapshot ? { workspace: this.workspaceSnapshot } : {}),
      ...(this.diagnosticsReport ? { diagnostics: this.diagnosticsReport } : {}),
    };
  }

  private buildMissionStripState(
    liveByTaskId: ReadonlyMap<string, TaskSidebarLiveMeta> = this.buildLiveTaskMetaMap(),
  ) {
    const scope = this.currentTodoScope();
    const todoSnapshot = this.app.todos.getTree(scope.scopeType, scope.scopeId);

    if (!this.activeTask) {
      return {
        subtasks: [] as readonly Subtask[],
        runningSinceBySubtaskKey: this.runningSinceBySubtaskKey,
        activeToolBySubtaskKey: this.activeToolBySubtaskKey,
        todoSnapshot,
        todoScopeLabel: scope.label,
        expandDetails: this.expandDetails,
        spinnerTick: this.spinnerTick,
      };
    }
    const ov = this.app.orchestrator.getOverview(this.activeTask.id);
    this.activeTask = ov.task;
    const latestCheckpoint = this.app.checkpoints.getLatest(ov.task.id);
    const liveMeta = liveByTaskId.get(ov.task.id);
    return {
      task: ov.task,
      ...(ov.plan ? { plan: ov.plan } : {}),
      ...(latestCheckpoint ? { latestCheckpoint } : {}),
      subtasks: ov.subtasks,
      ...(this.attachedSubtask ? { attachedSubtaskKey: this.attachedSubtask.key } : {}),
      runningSinceBySubtaskKey: this.runningSinceBySubtaskKey,
      activeToolBySubtaskKey: this.activeToolBySubtaskKey,
      todoSnapshot,
      todoScopeLabel: scope.label,
      expandDetails: this.expandDetails,
      ...(liveMeta ? { liveMeta } : {}),
      spinnerTick: this.spinnerTick,
    };
  }

  private buildComposerStatus(
    liveByTaskId: ReadonlyMap<string, TaskSidebarLiveMeta> = this.buildLiveTaskMetaMap(),
  ) {
    const mode = this.currentTrackMode();
    const contextLabel =
      mode === 'subtask' && this.activeTask && this.attachedSubtask
        ? `${this.activeTask.code}/${this.attachedSubtask.key} [attach]`
        : this.conversationMode === 'sage'
          ? this.activeTask
            ? `Sage · ${this.activeTask.code} · ${this.activeTask.status}`
            : 'Sage'
          : this.conversationMode === 'orchestrator'
            ? this.activeTask
              ? `Orchestrator · ${this.activeTask.code} · ${this.activeTask.status}`
              : 'Orchestrator'
            : this.activeTask
              ? `${this.activeTask.code} · ${this.activeTask.status}`
              : 'Chat';

    const usage = this.app.chat.getSessionUsageSummary(this.currentSessionId());
    const activeInfo = this.resolveActiveBindingInfo();
    const modelMeta = activeInfo.model
      ? this.app.agents.getModelMetadata(activeInfo.providerId, activeInfo.model)
      : undefined;
    const git = this.workspaceSnapshot?.git;
    const gitBadge = git
      ? `${palette.subtle('(')}${palette.info(git.branch)}${
          git.dirtyCount > 0 ? palette.warn(` *${git.dirtyCount}`) : ''
        }${git.untrackedCount > 0 ? palette.subtle(` ?${git.untrackedCount}`) : ''}${palette.subtle(')')}`
      : undefined;

    const activeLive =
      this.activeTask && !this.attachedSubtask
        ? this.app.backgroundTasks.getLiveView(this.activeTask.id)
        : undefined;
    const activeSessionLive =
      !this.activeTask && !this.attachedSubtask
        ? this.app.sessionRunner.getLiveView(this.currentSessionId())
        : undefined;
    const activeLiveMeta = this.activeTask ? liveByTaskId.get(this.activeTask.id) : undefined;
    const activeTaskWaitingApproval = Boolean(
      activeLive?.waitingApproval ||
        activeLiveMeta?.waitingApproval ||
        activeSessionLive?.waitingApproval,
    );
    const activeTaskWaitingSlot = Boolean(
      activeLive?.waitingSlot || activeLiveMeta?.waitingSlot || activeSessionLive?.waitingSlot,
    );
    const activeTaskSuspectedStuck = Boolean(
      activeLive?.suspectedStuck ||
        activeLiveMeta?.suspectedStuck ||
        activeSessionLive?.suspectedStuck,
    );
    const busyWaitingApproval = Boolean(
      this.busy &&
        (this.activeApprovalEntry !== undefined &&
          (!this.activeApprovalEntry.taskId ||
            this.activeApprovalEntry.taskId === this.activeTask?.id)),
    );
    const fgSuspectedStuck =
      this.busy &&
      this.feed
        .getItems()
        .some(
          (item) =>
            item.kind === 'assistant' &&
            !item.liveSource &&
            item.status === 'streaming' &&
            Boolean(item.suspectedStuck),
        );
    const bgCount = this.getTotalRunningCount();
    const pendingApprovalCount = this.getPendingApprovalCount();
    const suspectedStuckCount =
      this.app.backgroundTasks.getSuspectedStuckCount() +
      this.app.sessionRunner.getSuspectedStuckCount(this.domain.id) +
      (fgSuspectedStuck ? 1 : 0);
    // Global, mode-agnostic & session-agnostic notifications: NEVER hide pending items
    // regardless of active mode, active session, or active task.
    const pendingAll = this.app.notifications.listAllPendingAsHandoffViews({
      domainSlug: this.domain.slug,
    });
    const pendingInboxItems: ComposerInboxItem[] = pendingAll.map((h) => ({
      taskCode: h.taskCode,
      outcome: h.outcome,
      headline: h.headline,
      kind: isSessionNoticeHandoff(h) ? 'session' : 'task',
    }));
    const visibleQueued =
      activeLive && activeLive.queuedFollowUps.length > 0
        ? [...activeLive.queuedFollowUps]
        : activeSessionLive && activeSessionLive.queuedFollowUps.length > 0
          ? [...activeSessionLive.queuedFollowUps]
          : [...this.queuedInputs];

    const activePreset = this.resolveActivePreset();
    const activeSessionTag = activeSessionLive
      ? formatSessionKindTag(activeSessionLive.sessionKind)
      : undefined;
    return {
      mode,
      hasActiveTask: Boolean(this.activeTask),
      domainSlug: this.domain.slug,
      contextLabel,
      ...(activePreset ? { activePresetLabel: activePreset.id } : {}),
      agentLabel: activeInfo.label,
      reasoningEffort: this.reasoningEffort,
      permissionMode: this.permissionMode,
      outputMode: this.outputMode,
      displayCwd: this.workspaceSnapshot?.displayCwd ?? this.currentCwd(),
      ...(gitBadge ? { gitBadge } : {}),
      sessionTokens: usage.totalTokens,
      ...(modelMeta?.contextWindow ? { contextWindow: modelMeta.contextWindow } : {}),
      ...(this.lastDurationMs !== undefined ? { lastDurationMs: this.lastDurationMs } : {}),
      contextInjected: this.injectWorkspaceContext,
      expandDetails: this.expandDetails,
      busy: this.busy,
      ...(this.busyLabel ? { busyLabel: this.busyLabel } : {}),
      ...(this.busyStartedAt !== undefined ? { busyStartedAt: this.busyStartedAt } : {}),
      ...(busyWaitingApproval ? { busyWaitingApproval: true } : {}),
      ...(fgSuspectedStuck ? { busySuspectedStuck: true } : {}),
      queuedMessages: visibleQueued,
      ...(pendingInboxItems.length > 0 ? { pendingInboxItems } : {}),
      backgroundRunningCount: bgCount,
      pendingApprovalCount,
      suspectedStuckCount,
      ...(activeLive
        ? {
            activeTaskBackgroundStartedAt: activeLive.startedAt,
            activeTaskWaitingApproval,
            activeTaskWaitingSlot,
            activeTaskSuspectedStuck,
            activeTaskBackgroundLabel: activeTaskWaitingApproval
              ? `${activeLive.taskCode} waiting approval`
              : activeTaskSuspectedStuck
                ? `⚠ ${activeLive.taskCode} stuck?`
                : activeTaskWaitingSlot
                  ? `${activeLive.taskCode} queued`
                  : activeLive.activeToolName
                    ? `${activeLive.taskCode} · ${activeLive.activeToolName}`
                    : `${activeLive.taskCode} bg`,
          }
        : activeSessionLive
          ? {
              activeSessionRunning: true,
              activeTaskBackgroundStartedAt: activeSessionLive.startedAt,
              activeTaskWaitingApproval,
              activeTaskWaitingSlot,
              activeTaskSuspectedStuck,
              activeTaskBackgroundLabel: activeTaskWaitingApproval
                ? `${activeSessionTag} waiting approval`
                : activeTaskSuspectedStuck
                  ? `⚠ ${activeSessionTag} stuck?`
                  : activeTaskWaitingSlot
                    ? `${activeSessionTag} queued`
                    : activeSessionLive.activeToolName && !this.shouldHideFeedToolLogs()
                      ? `${activeSessionTag} · ${activeSessionLive.activeToolName}`
                      : `${activeSessionTag} running`,
            }
          : {}),
    };
  }

  private buildPendingQuickDispositions(): PendingQuickDispositionSource[] {
    return this.app.notifications
      .listAllPendingAsHandoffViews({ domainSlug: this.domain.slug })
      .map((h) => ({
        handoffId: h.id,
        taskCode: h.taskCode,
        taskTitle: h.taskTitle,
        actions: resolveEffectiveQuickActions(h),
      }));
  }

  private buildActiveTaskCompletionContext(
    task: Task | undefined,
  ): ActiveTaskCompletionContext | undefined {
    if (!task) return undefined;
    let allowedNextStatuses: readonly string[] | undefined;
    try {
      allowedNextStatuses = this.app.planner.getAllowedNextStatuses(task.id);
    } catch {
      allowedNextStatuses = undefined;
    }
    return {
      code: task.code,
      title: task.title,
      status: task.status,
      ...(allowedNextStatuses ? { allowedNextStatuses } : {}),
    };
  }

  private getNonSkillAcpCommands(): readonly HarnessSlashCommand[] {
    return filterNonSkillAcpCommands(this.acpCommands, this.workspaceSnapshot?.skills);
  }

  private buildCompletionSources(options?: {
    readonly scope?: 'main' | 'inbox';
    readonly cwd?: string;
    readonly activeTask?: Task;
    readonly inboxSelectedHandoff?: PendingQuickDispositionSource;
  }) {
    const tasks = this.app.planner.listTasks(this.domain.slug);
    const archivedTasks = this.app.planner.listArchivedTasks(this.domain.slug);
    const runningTaskIds = new Set(
      this.app.backgroundTasks.listRunningViews().map((v) => v.taskId),
    );
    const subtasks = this.activeTask ? this.app.orchestrator.listSubtasks(this.activeTask.id) : [];
    const sessions =
      this.conversationMode === 'sage'
        ? this.app.chat.listSageSessions(this.domain.slug)
        : this.conversationMode === 'orchestrator'
          ? this.app.chat.listOrchestratorSessions(this.domain.slug)
          : this.app.chat.listChatSessions(this.domain.slug);
    const pendingQuickDispositions = this.buildPendingQuickDispositions();
    const scopedTask = options?.scope === 'inbox' ? options.activeTask : this.activeTask;
    const activeTaskContext = this.buildActiveTaskCompletionContext(scopedTask);
    return {
      cwd: options?.cwd ?? this.currentCwd(),
      ...(options?.scope ? { scope: options.scope } : {}),
      activeMode: this.currentAgentMode(),
      ...(activeTaskContext ? { activeTask: activeTaskContext } : {}),
      promptTemplates: this.workspaceSnapshot?.promptTemplates ?? [],
      acpCommands: this.getNonSkillAcpCommands(),
      skills: this.workspaceSnapshot?.skills ?? [],
      roleCompletions: this.app.roles.listRoles(this.domain).map((r) => ({
        id: r.id,
        bindingSummary: r.effectiveLabel,
      })),
      agentPresets: (() => {
        const activePreset = this.resolveActivePreset();
        return this.app.agents.listAgentPresets().map((p) => ({
          id: p.id,
          summary: formatAgentPresetSpec(p),
          ...(activePreset?.id === p.id ? { active: true } : {}),
        }));
      })(),
      domainSlugs: this.app.domains.list().map((d) => d.slug),
      taskCodes: tasks.map((t) => t.code),
      tasks: tasks.map((t) => ({
        id: t.id,
        code: t.code,
        title: t.title,
        problem: t.problem,
        status: t.status,
        tier: t.tier,
        isActive: this.activeTask?.id === t.id,
        isRunningBg: runningTaskIds.has(t.id),
      })),
      archivedTasks: archivedTasks.map((t) => ({
        id: t.id,
        code: t.code,
        title: t.title,
        problem: t.problem,
        status: t.status,
        tier: t.tier,
        isArchived: true,
      })),
      pendingQuickDispositions,
      ...(options?.inboxSelectedHandoff
        ? { inboxSelectedHandoff: options.inboxSelectedHandoff }
        : {}),
      subtaskKeys: subtasks.map((s) => s.key),
      providerIds: this.app.agents.listProviders().map((p) => p.id),
      sessionIds: sessions.map((s) => s.id),
    };
  }

  private buildInboxCompletionSources(selectedHandoff?: TaskHandoffView) {
    const targetTask = selectedHandoff
      ? this.app.store.getTaskById(selectedHandoff.taskId)
      : undefined;
    const inboxSelectedHandoff: PendingQuickDispositionSource | undefined = selectedHandoff
      ? {
          handoffId: selectedHandoff.id,
          taskCode: selectedHandoff.taskCode,
          taskTitle: selectedHandoff.taskTitle,
          actions: resolveEffectiveQuickActions(selectedHandoff),
        }
      : undefined;
    return this.buildCompletionSources({
      scope: 'inbox',
      cwd: targetTask?.cwd ?? this.currentCwd(),
      ...(targetTask ? { activeTask: targetTask } : {}),
      ...(inboxSelectedHandoff ? { inboxSelectedHandoff } : {}),
    });
  }

  private currentApprovalSourceMeta(): ApprovalSourceMeta | undefined {
    if (this.activeTask) {
      return {
        taskId: this.activeTask.id,
        taskCode: this.activeTask.code,
        taskTitle: this.activeTask.title,
      };
    }
    const ses = this.currentSession();
    return {
      sessionId: ses.id,
      sessionKind: ses.kind,
      sessionTitle: ses.title,
    };
  }

  private mapTasksToBoardRows(tasks: readonly Task[]): BoardTaskRow[] {
    return tasks.map((task) => {
      const subs = this.app.orchestrator.listSubtasks(task.id);
      const completedSubtasks = subs.filter(
        (s) => s.status === 'completed' || s.status === 'skipped',
      ).length;
      const hasWaitingApprovalSubtask = subs.some((s) => s.status === 'waiting_approval');
      const latestCheckpoint = this.app.checkpoints.getLatest(task.id);
      return {
        task,
        completedSubtasks,
        totalSubtasks: subs.length,
        ...(latestCheckpoint ? { latestCheckpoint } : {}),
        ...(hasWaitingApprovalSubtask ? { hasWaitingApprovalSubtask: true } : {}),
        isActive: this.activeTask?.id === task.id,
      };
    });
  }

  private buildTaskRows(): BoardTaskRow[] {
    return this.mapTasksToBoardRows(this.app.planner.listTasks(this.domain.slug));
  }

  private buildArchivedTaskRows(): BoardTaskRow[] {
    return this.mapTasksToBoardRows(this.app.planner.listArchivedTasks(this.domain.slug));
  }

  private buildLiveTaskMetaMap(
    taskRows?: readonly BoardTaskRow[],
  ): ReadonlyMap<string, TaskSidebarLiveMeta> {
    const pendingApprovalTaskIds = new Set<string>();
    if (this.activeApprovalEntry?.taskId) {
      pendingApprovalTaskIds.add(this.activeApprovalEntry.taskId);
    }
    for (const entry of this.approvalQueue) {
      if (entry.taskId) pendingApprovalTaskIds.add(entry.taskId);
    }

    const subtaskApprovalTaskIds = new Set<string>();
    if (taskRows) {
      for (const row of taskRows) {
        if (row.hasWaitingApprovalSubtask) {
          subtaskApprovalTaskIds.add(row.task.id);
        }
      }
    }

    const liveByTaskId = new Map<string, TaskSidebarLiveMeta>();
    for (const view of this.app.backgroundTasks.listRunningViews()) {
      const stuckReason = view.suspectedStuck
        ? (view.healthAssessment?.reason ?? view.lastLiveness?.message ?? view.stream.livenessNote)
        : undefined;
      liveByTaskId.set(view.taskId, {
        startedAt: view.startedAt,
        ...(view.activeToolName ? { activeToolName: view.activeToolName } : {}),
        waitingApproval:
          view.waitingApproval ||
          pendingApprovalTaskIds.has(view.taskId) ||
          subtaskApprovalTaskIds.has(view.taskId),
        ...(view.waitingSlot ? { waitingSlot: true } : {}),
        ...(view.suspectedStuck ? { suspectedStuck: true } : {}),
        ...(stuckReason ? { stuckReason } : {}),
        ...(view.stream.livenessNote ? { livenessNote: view.stream.livenessNote } : {}),
        queuedCount: view.queuedFollowUps.length,
        source: 'background',
      });
    }

    if (this.busy && this.activeTask && !liveByTaskId.has(this.activeTask.id)) {
      const fgWaitingApproval =
        pendingApprovalTaskIds.has(this.activeTask.id) ||
        (this.activeApprovalEntry !== undefined && !this.activeApprovalEntry.taskId) ||
        subtaskApprovalTaskIds.has(this.activeTask.id);
      const fgStreamingItem = [...this.feed.getItems()]
        .reverse()
        .find(
          (item): item is AssistantFeedItem =>
            item.kind === 'assistant' && !item.liveSource && item.status === 'streaming',
        );
      liveByTaskId.set(this.activeTask.id, {
        startedAt: this.busyStartedAt ?? Date.now(),
        ...(this.busyLabel ? { activeToolName: this.busyLabel } : {}),
        waitingApproval: fgWaitingApproval,
        ...(fgStreamingItem?.suspectedStuck ? { suspectedStuck: true } : {}),
        ...(fgStreamingItem?.suspectedStuck && fgStreamingItem.livenessNote
          ? { stuckReason: fgStreamingItem.livenessNote }
          : {}),
        ...(fgStreamingItem?.livenessNote ? { livenessNote: fgStreamingItem.livenessNote } : {}),
        queuedCount: this.queuedInputs.length,
        source: 'foreground',
      });
    }

    for (const taskId of pendingApprovalTaskIds) {
      if (!liveByTaskId.has(taskId)) {
        liveByTaskId.set(taskId, {
          startedAt: Date.now(),
          waitingApproval: true,
          queuedCount: 0,
          source: 'foreground',
        });
      }
    }

    return liveByTaskId;
  }

  private buildSidebarSessionRows(): SidebarSessionRow[] {
    const runningViews = this.app.sessionRunner.listRunningViews(this.domain.id);
    const runningById = new Map(runningViews.map((v) => [v.sessionId, v]));
    const unreadNotices = this.app.notifications.listSessionNotices(this.domain.slug);
    const unreadIds = new Set(unreadNotices.map((n) => n.sessionId));

    const allSessions = [
      ...this.app.chat.listSageSessions(this.domain.slug),
      ...this.app.chat.listOrchestratorSessions(this.domain.slug),
      ...this.app.chat.listChatSessions(this.domain.slug),
    ];
    const byId = new Map<string, Session>();
    for (const s of allSessions) {
      byId.set(s.id, s);
    }

    const countByKind = new Map<SessionKind, number>();
    let sessionsWithHistory = 0;
    const hasHistoryById = new Map<string, boolean>();
    for (const s of byId.values()) {
      countByKind.set(s.kind, (countByKind.get(s.kind) ?? 0) + 1);
      const hasMsgs = this.app.store.listMessages(s.id).length > 0;
      hasHistoryById.set(s.id, hasMsgs);
      if (hasMsgs) sessionsWithHistory += 1;
    }

    const hasMultiSameKind = [...countByKind.values()].some((c) => c >= 2);
    const shouldSurface =
      runningById.size > 0 || unreadIds.size > 0 || sessionsWithHistory >= 2 || hasMultiSameKind;
    if (!shouldSurface) return [];

    const activeNonTaskSessionId =
      !this.activeTask && !this.attachedSubtask ? this.currentSessionId() : undefined;

    const candidates = [...byId.values()].filter(
      (s) =>
        runningById.has(s.id) ||
        unreadIds.has(s.id) ||
        s.id === activeNonTaskSessionId ||
        hasHistoryById.get(s.id) ||
        (countByKind.get(s.kind) ?? 0) >= 2,
    );

    const rows: SidebarSessionRow[] = candidates.map((s) => {
      const live = runningById.get(s.id);
      return {
        sessionId: s.id,
        kind: s.kind,
        title: s.title,
        isActive: s.id === activeNonTaskSessionId,
        isRunning: Boolean(live),
        ...(live ? { startedAt: live.startedAt } : {}),
        ...(live?.waitingApproval ? { waitingApproval: true } : {}),
        ...(live?.suspectedStuck ? { suspectedStuck: true } : {}),
        ...(unreadIds.has(s.id) ? { hasUnreadNotice: true } : {}),
        ...(live && live.queuedFollowUps.length > 0
          ? { queuedCount: live.queuedFollowUps.length }
          : {}),
        ...(live?.activeToolName ? { activeToolName: live.activeToolName } : {}),
      };
    });

    rows.sort((a, b) => {
      const rank = (r: SidebarSessionRow): number => {
        if (r.waitingApproval || r.suspectedStuck) return 0;
        if (r.isRunning) return 1;
        if (r.hasUnreadNotice) return 2;
        if (r.isActive) return 3;
        return 4;
      };
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      const sa = byId.get(a.sessionId);
      const sb = byId.get(b.sessionId);
      return Date.parse(sb?.updatedAt ?? '') - Date.parse(sa?.updatedAt ?? '');
    });

    return rows.slice(0, 12);
  }

  private buildTaskSidebarState(
    taskRows: readonly BoardTaskRow[] = this.buildTaskRows(),
    liveByTaskId: ReadonlyMap<string, TaskSidebarLiveMeta> = this.buildLiveTaskMetaMap(taskRows),
  ): TaskSidebarState {
    const pendingHandoffs = this.app.handoffs.listPending(this.domain.slug);
    const pendingHandoffByTaskId = new Map<string, TaskHandoffView>(
      pendingHandoffs.map((h) => [h.taskId, h]),
    );
    const sessions = this.buildSidebarSessionRows();
    const activeSessionId =
      !this.activeTask && !this.attachedSubtask ? this.currentSessionId() : undefined;
    return {
      domainSlug: this.domain.slug,
      tasks: taskRows,
      ...(this.activeTask ? { activeTaskId: this.activeTask.id } : {}),
      ...(sessions.length > 0 ? { sessions } : {}),
      ...(activeSessionId ? { activeSessionId } : {}),
      totalPendingNoticeCount: this.app.notifications.getPendingCount(this.domain.slug),
      currentPermissionMode: this.permissionMode,
      busy: this.busy,
      liveByTaskId,
      pendingHandoffByTaskId,
      spinnerTick: this.spinnerTick,
    };
  }

  private buildStatusLineState(taskRows: readonly BoardTaskRow[] = this.buildTaskRows()): StatusLineState {
    const openTaskCount = taskRows.filter(
      (r) => r.task.status !== 'completed' && r.task.status !== 'cancelled',
    ).length;
    const pendingAll = this.app.notifications.listAllPending({ domainSlug: this.domain.slug });
    const fgSuspectedStuck =
      this.busy &&
      this.feed
        .getItems()
        .some(
          (item) =>
            item.kind === 'assistant' &&
            !item.liveSource &&
            item.status === 'streaming' &&
            Boolean(item.suspectedStuck),
        );
    return {
      sidebarEnabled: this.showTaskSidebar,
      sidebarFocused: this.sidebarFocused,
      hasActiveTask: Boolean(this.activeTask),
      openTaskCount,
      totalTaskCount: taskRows.length,
      busy: this.busy,
      backgroundRunningCount: this.getTotalRunningCount(),
      pendingApprovalCount: this.getPendingApprovalCount(),
      suspectedStuckCount:
        this.app.backgroundTasks.getSuspectedStuckCount() +
        this.app.sessionRunner.getSuspectedStuckCount(this.domain.id) +
        (fgSuspectedStuck ? 1 : 0),
      pendingHandoffCount: pendingAll.length,
      pendingHandoffHasAlert: pendingAll.some((item) => item.hasAlert),
      ...(this.copyNoticeText ? { copyNotice: this.copyNoticeText } : {}),
    };
  }

  private buildInboxData(): TaskInboxData {
    const handoffs = this.app.notifications.listAllPendingAsHandoffViews({
      domainSlug: this.domain.slug,
    });
    const fullReplyByTaskId = new Map<string, string>();
    const contextMarkdownByTaskId = new Map<string, string>();
    for (const h of handoffs) {
      if (fullReplyByTaskId.has(h.taskId)) continue;
      if (isSessionNoticeHandoff(h)) {
        const sessionId = extractSessionIdFromHandoff(h);
        if (!sessionId) continue;
        const session = this.app.store.getSession(sessionId);
        const messages = this.app.store.listMessages(sessionId);
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i]!;
          if (m.role === 'assistant' && m.content.trim()) {
            fullReplyByTaskId.set(h.taskId, m.content.trim());
            break;
          }
        }
        const ctxParts: string[] = [
          `## 会话概览 (${h.taskCode})`,
          `- 模式：${session ? formatSessionKindTag(session.kind) : h.taskCode}`,
          `- 标题：${session?.title ?? h.taskTitle}`,
          `- 目录：${session?.cwd ?? this.currentCwd()}`,
        ];
        const nonEmpty = messages.filter((m) => m.content.trim().length > 0);
        if (nonEmpty.length > 0) {
          const recent = nonEmpty.slice(-10);
          ctxParts.push('', `### 最近对话（${recent.length}/${nonEmpty.length}）`);
          for (const m of recent) {
            const speaker = m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : '系统';
            const body = m.content.trim();
            ctxParts.push('', `${speaker}:`, '', body.length > 1600 ? `${body.slice(0, 1599)}…` : body);
          }
        }
        contextMarkdownByTaskId.set(h.taskId, ctxParts.join('\n'));
        continue;
      }
      const task = this.app.store.getTaskById(h.taskId);
      if (!task) continue;
      const messages = this.app.store.listMessages(task.orchestratorSessionId);
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i]!;
        if (m.role === 'assistant' && m.content.trim()) {
          fullReplyByTaskId.set(h.taskId, m.content.trim());
          break;
        }
      }

      // Build rich task context view: task metadata + checkpoint + subtasks + recent turns
      const checkpoint = this.app.store.getLatestTaskCheckpoint(task.id);
      const subtasks = this.app.store.listSubtasks(task.id);
      const ctxParts: string[] = [
        t('tui.app.ctxHeadingOverview'),
        t('tui.app.ctxCodeStatus', {
          code: task.code,
          status: task.status,
          tier: task.tier,
          policy: formatTaskPolicyCompact(task.policy),
        }),
        t('tui.app.ctxDir', { cwd: task.cwd }),
        t('tui.app.ctxGoal', { goal: task.problem.replace(/\s+/gu, ' ').trim().slice(0, 320) }),
      ];
      if (checkpoint) {
        ctxParts.push(
          t('tui.app.ctxCheckpoint', {
            version: checkpoint.version,
            stage: checkpoint.stage,
            nextAction: checkpoint.nextAction,
          }),
        );
        if (checkpoint.blockers.length > 0) {
          ctxParts.push(t('tui.app.ctxBlockers', { blockers: checkpoint.blockers.join('; ') }));
        }
      }
      if (h.artifacts.length > 0) {
        ctxParts.push(
          t('tui.app.ctxArtifacts', {
            artifacts: h.artifacts.slice(0, 10).map((a) => `\`${a}\``).join(', '),
          }),
        );
      }
      if (subtasks.length > 0) {
        ctxParts.push(
          '',
          t('tui.app.ctxSubtasks', { count: subtasks.length }),
          ...subtasks.slice(0, 8).map((s) => {
            const detail = s.error
              ? t('tui.app.ctxSubtaskFailed', { error: s.error.slice(0, 120) })
              : s.summary
                ? s.summary.replace(/\s+/gu, ' ').trim().slice(0, 140)
                : s.status;
            return `- **${s.key}** [${s.status}] ${s.title} — ${detail}`;
          }),
        );
      }

      const nonEmpty = messages.filter((m) => m.content.trim().length > 0);
      if (nonEmpty.length > 0) {
        const recent = nonEmpty.slice(-12);
        const turnHeader =
          nonEmpty.length > recent.length
            ? t('tui.app.ctxRecentTurns', { shown: recent.length, total: nonEmpty.length })
            : t('tui.app.ctxAllTurns', { total: nonEmpty.length });
        ctxParts.push('', turnHeader);
        for (const m of recent) {
          const speaker =
            m.role === 'user'
              ? t('tui.app.ctxRoleUser')
              : m.role === 'assistant'
                ? t('tui.app.ctxRoleAssistant')
                : t('tui.app.ctxRoleSystem');
          const body = m.content.trim();
          const clipped = body.length > 1600 ? `${body.slice(0, 1599)}…` : body;
          ctxParts.push('', `${speaker}:`, '', clipped);
        }
      }
      contextMarkdownByTaskId.set(h.taskId, ctxParts.join('\n'));
    }
    return {
      domainSlug: this.domain.slug,
      handoffs,
      busy: this.busy,
      fullReplyByTaskId,
      contextMarkdownByTaskId,
      hasPendingShellContext: Boolean(this.pendingShellContext),
    };
  }

  refreshUi(): void {
    if (this.closed || this.app.isClosed()) return;
    this.feed.setHideToolLogs(this.shouldHideFeedToolLogs());
    const taskRows = this.buildTaskRows();
    const liveByTaskId = this.buildLiveTaskMetaMap(taskRows);
    const skillNames = (this.workspaceSnapshot?.skills ?? []).map((s) => s.name);
    // Freeze LaunchDeck once it has scrolled above the visible viewport so routine UI refreshes
    // never mutate rows 0..7 and trigger pi-tui fullRender(true) (\x1b[2J\x1b[H\x1b[3J).
    if (!this.workspaceLayout.hasScrolledAboveTop()) {
      this.launchDeck.update(this.buildLaunchDeckData(liveByTaskId));
    }
    this.missionStrip.update(this.buildMissionStripState(liveByTaskId));
    this.composer.setStatus(this.buildComposerStatus(liveByTaskId));
    this.composer.setSkillNames(skillNames);
    this.taskSidebar.update(this.buildTaskSidebarState(taskRows, liveByTaskId));
    this.statusLine.update(this.buildStatusLineState(taskRows));
    this.autocomplete.update(this.buildCompletionSources());
    if (this.activeBoardOverlay) {
      this.activeBoardOverlay.updateData(this.buildBoardData(taskRows, liveByTaskId));
    }
    if (this.activeInboxOverlay) {
      this.activeInboxOverlay.setSkillNames(skillNames);
      this.activeInboxOverlay.updateData(this.buildInboxData());
      this.inboxAutocomplete.update(
        this.buildInboxCompletionSources(this.activeInboxOverlay.getSelectedHandoff()),
      );
    }
    this.syncHerdrSession();
    this.tui.requestRender();
  }

  private syncHerdrSession(): void {
    this.herdr.updateSession({
      sessionId: this.currentSessionId(),
      domainSlug: this.domain.slug,
    });
  }

  private formatApprovalBlockedMessage(request: PermissionRequest, inferredKind: string): string {
    const danger = assessDangerousAction(request);
    const dangerCat = danger?.category ?? parseDangerousCategoryFromKind(inferredKind);
    const riskPrefix = dangerCat ? `[HIGH RISK: ${dangerCat}] ` : '';
    return request.title
      ? `${riskPrefix}${request.toolName} (${inferredKind}): ${request.title}`
      : `${riskPrefix}Approve ${request.toolName} (${inferredKind})`;
  }

  async refreshWorkspaceAndDiagnostics(): Promise<void> {
    try {
      const [workspace, discovered] = await Promise.all([
        this.app.workspace.inspect(this.currentCwd()),
        this.app.agents
          .discoverLocalAgents({ sync: false })
          .then((r) => r.discovered)
          .catch(() => this.discoveredAcpAgents),
      ]);
      if (this.closed || this.app.isClosed()) return;
      this.workspaceSnapshot = workspace;
      this.discoveredAcpAgents = discovered;
      this.diagnosticsReport = this.app.diagnostics.inspect({
        domain: this.domain,
        ...(this.chatSession.binding ? { sessionBinding: this.chatSession.binding } : {}),
        ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
        workspace: this.workspaceSnapshot,
      });
      this.refreshUi();
      this.scheduleActiveAcpModelWarmup();
    } catch (err) {
      if (this.closed || this.app.isClosed()) return;
      this.diagnosticsReport = {
        items: [
          {
            severity: 'error',
            category: 'workspace',
            title: 'Workspace or diagnostics inspection failed',
            detail: err instanceof Error ? err.message : String(err),
          },
        ],
        readyAcpCount: 0,
        readyProviderCount: 0,
      };
      this.refreshUi();
    }
  }

  private scheduleActiveAcpModelWarmup(): void {
    if (this.closed) return;
    const activeInfo = this.resolveActiveBindingInfo();
    if (
      activeInfo.harnessKind !== 'acp' ||
      !activeInfo.acpAgentId ||
      activeInfo.effectiveModel ||
      this.acpModelWarmAttempted.has(activeInfo.acpAgentId)
    ) {
      return;
    }
    const acpId = activeInfo.acpAgentId;
    this.acpModelWarmAttempted.add(acpId);
    const ac = new AbortController();
    this.acpModelWarmAbort?.abort();
    this.acpModelWarmAbort = ac;
    void this.app.agents
      .listAcpModels(acpId, this.currentCwd(), { signal: ac.signal })
      .then((state) => {
        if (this.closed || ac.signal.aborted) return;
        this.acpModelsCache.set(acpId, state);
        if (state.currentModelId) {
          this.refreshUi();
        }
      })
      .catch(() => {
        // Non-fatal background warmup
      })
      .finally(() => {
        if (this.acpModelWarmAbort === ac) {
          this.acpModelWarmAbort = undefined;
        }
      });
  }

  private resolveReferencedTaskRefs(
    text: string,
    options?: {
      readonly preloadedTasks?: readonly Task[];
      readonly excludeCode?: string;
    },
  ): readonly FeedTaskRef[] | undefined {
    if (!/[A-Za-z0-9]+-\d+/u.test(text)) return undefined;
    const tasks =
      options?.preloadedTasks ??
      this.app.planner.listTasks(this.domain.slug, false, { archived: 'all' });
    if (tasks.length === 0) return undefined;
    const excludeLower = options?.excludeCode?.toLowerCase();
    const byCode = new Map<string, Task>();
    const candidateCodes: string[] = [];
    for (const t of tasks) {
      const lower = t.code.toLowerCase();
      if (excludeLower && lower === excludeLower) continue;
      byCode.set(lower, t);
      candidateCodes.push(t.code);
    }
    if (candidateCodes.length === 0) return undefined;
    const matchedCodes = findReferencedTaskCodes(text, candidateCodes);
    if (matchedCodes.length === 0) return undefined;
    const refs: FeedTaskRef[] = [];
    for (const code of matchedCodes) {
      const task = byCode.get(code.toLowerCase());
      if (task) {
        refs.push({ code: task.code, title: task.title });
      }
    }
    return refs.length > 0 ? refs : undefined;
  }

  private saveCurrentFeedSnapshot(sessionId = this.activeFeedSessionId): void {
    if (!sessionId) return;
    const items = this.feed.snapshot({ pruneTransient: true });
    const dbMessages = this.app.chat.listMessages(sessionId);
    const lastMsg = dbMessages[dbMessages.length - 1];
    this.feedCacheBySessionId.set(sessionId, {
      items,
      syncedDbMessageCount: dbMessages.length,
      ...(lastMsg ? { lastSyncedMessageId: lastMsg.id } : {}),
    });
  }

  private rememberTaskReturnModeIfEntering(): void {
    if (!this.activeTask) {
      this.taskReturnMode = this.conversationMode;
    }
  }

  private mainSessionId(): string {
    const mode = this.activeTask ? (this.taskReturnMode ?? this.conversationMode) : this.conversationMode;
    if (mode === 'chat') return this.chatSession.id;
    if (mode === 'sage') return this.sageSession.id;
    return this.orchestratorSession.id;
  }

  private buildResolveUserTasks(
    excludeTaskCode?: string,
  ): (msg: StoredMessage) => readonly FeedTaskRef[] | undefined {
    let domainTasksCache: readonly Task[] | undefined;
    return (msg: StoredMessage) => {
      if (!domainTasksCache) {
        domainTasksCache = this.app.planner.listTasks(this.domain.slug, false, { archived: 'all' });
      }
      return this.resolveReferencedTaskRefs(msg.content, {
        preloadedTasks: domainTasksCache,
        ...(excludeTaskCode ? { excludeCode: excludeTaskCode } : {}),
      });
    };
  }

  private appendToSessionFeed(
    sessionId: string,
    append: (feed: MessageFeedComponent, trackMode: TrackMode) => void,
    options?: {
      readonly trackMode?: TrackMode;
      readonly historyLabel?: string;
      readonly excludeTaskCode?: string;
      readonly scrollActiveToBottom?: boolean;
    },
  ): void {
    const trackMode =
      options?.trackMode ??
      (sessionId === this.chatSession.id
        ? 'chat'
        : sessionId === this.sageSession.id
          ? 'sage'
          : 'task');

    if (sessionId === this.activeFeedSessionId) {
      append(this.feed, this.currentTrackMode());
      if (options?.scrollActiveToBottom !== false) {
        this.workspaceLayout.scrollToBottom();
      }
      return;
    }

    const scratch = new MessageFeedComponent();
    const messages = this.app.chat.listMessages(sessionId);
    const resolveUserTasks = this.buildResolveUserTasks(options?.excludeTaskCode);
    const cached = this.feedCacheBySessionId.get(sessionId);

    if (cached) {
      scratch.restore(cached.items);
      let delta: readonly StoredMessage[];
      if (cached.lastSyncedMessageId) {
        const idx = messages.findIndex((m) => m.id === cached.lastSyncedMessageId);
        delta = idx >= 0 ? messages.slice(idx + 1) : messages.slice(cached.syncedDbMessageCount);
      } else {
        delta = messages.slice(cached.syncedDbMessageCount);
      }
      if (delta.length > 0) {
        scratch.appendHistoryMessages(delta, trackMode, { resolveUserTasks });
      }
    } else if (messages.length > 0) {
      const label =
        options?.historyLabel ??
        (sessionId === this.chatSession.id
          ? this.chatSession.title
          : sessionId === this.sageSession.id
            ? this.sageSession.title
            : sessionId === this.orchestratorSession.id
              ? this.orchestratorSession.title
              : sessionId);
      scratch.loadHistory(messages, trackMode, label, { resolveUserTasks });
    }

    append(scratch, trackMode);
    const lastMsg = messages[messages.length - 1];
    this.feedCacheBySessionId.set(sessionId, {
      items: scratch.snapshot({ pruneTransient: true }),
      syncedDbMessageCount: messages.length,
      ...(lastMsg ? { lastSyncedMessageId: lastMsg.id } : {}),
    });
  }

  private recordTaskDispositionNotice(
    task: Pick<Task, 'id' | 'code' | 'title' | 'orchestratorSessionId'>,
    tone: NoticeFeedItem['tone'],
    title: string,
    body?: string,
    options?: { readonly taskWindowBody?: string },
  ): void {
    const mainId = this.mainSessionId();
    const targetIds = new Set<string>([
      this.activeFeedSessionId,
      mainId,
      task.orchestratorSessionId,
    ]);
    for (const sid of targetIds) {
      if (!sid) continue;
      const isTaskWindow = sid === task.orchestratorSessionId;
      const effectiveBody =
        isTaskWindow && options?.taskWindowBody !== undefined ? options.taskWindowBody : body;
      this.appendToSessionFeed(
        sid,
        (feed) => {
          feed.addNotice(tone, title, effectiveBody);
        },
        isTaskWindow
          ? { trackMode: 'task', historyLabel: task.code, excludeTaskCode: task.code }
          : {
              trackMode:
                sid === this.chatSession.id
                  ? 'chat'
                  : sid === this.sageSession.id
                    ? 'sage'
                    : 'task',
              historyLabel:
                sid === this.chatSession.id
                  ? this.chatSession.title
                  : sid === this.sageSession.id
                    ? this.sageSession.title
                    : this.orchestratorSession.title,
            },
      );
    }
  }

  private dismissHandoffsInUi(handoffs: readonly TaskHandoffView[]): void {
    if (handoffs.length === 0) return;
    this.app.handoffs.markDismissed(
      handoffs.map((h) => h.id),
      this.domain.slug,
    );
    for (const h of handoffs) {
      const task = this.app.store.getTaskById(h.taskId);
      const title = `Marked ${h.taskCode} handoff as read: ${h.taskTitle}`;
      const body = t('tui.app.dismissedBody');
      if (task) {
        this.recordTaskDispositionNotice(task, 'ok', title, body);
      } else {
        this.feed.addNotice('ok', title, body);
        this.workspaceLayout.scrollToBottom();
      }
    }
    this.refreshUi();
  }

  private loadActiveSessionHistory(options?: {
    readonly deferLiveAttach?: boolean;
    readonly skipSavePrevious?: boolean;
  }): void {
    const targetSessionId = this.currentSessionId();
    const switchedSession =
      Boolean(this.activeFeedSessionId) && this.activeFeedSessionId !== targetSessionId;
    if (switchedSession && !options?.skipSavePrevious) {
      this.saveCurrentFeedSnapshot(this.activeFeedSessionId);
    }
    this.activeFeedSessionId = targetSessionId;

    const messages = this.app.chat.listMessages(targetSessionId);
    const trackMode = this.currentTrackMode();
    this.feed.setHideToolLogs(this.shouldHideFeedToolLogs());
    const cached = this.feedCacheBySessionId.get(targetSessionId);
    const excludeCode = this.activeTask?.code;
    let domainTasksCache: readonly Task[] | undefined;
    const resolveUserTasks = (msg: StoredMessage): readonly FeedTaskRef[] | undefined => {
      if (!domainTasksCache) {
        domainTasksCache = this.app.planner.listTasks(this.domain.slug, false, { archived: 'all' });
      }
      return this.resolveReferencedTaskRefs(msg.content, {
        preloadedTasks: domainTasksCache,
        ...(excludeCode ? { excludeCode } : {}),
      });
    };

    if (switchedSession && cached) {
      this.feed.restore(cached.items);
      let delta: readonly StoredMessage[];
      if (cached.lastSyncedMessageId) {
        const idx = messages.findIndex((m) => m.id === cached.lastSyncedMessageId);
        delta = idx >= 0 ? messages.slice(idx + 1) : messages.slice(cached.syncedDbMessageCount);
      } else {
        delta = messages.slice(cached.syncedDbMessageCount);
      }
      if (delta.length > 0) {
        this.feed.appendHistoryMessages(delta, trackMode, { resolveUserTasks });
      }
      const lastMsg = messages[messages.length - 1];
      this.feedCacheBySessionId.set(targetSessionId, {
        items: this.feed.snapshot({ pruneTransient: true }),
        syncedDbMessageCount: messages.length,
        ...(lastMsg ? { lastSyncedMessageId: lastMsg.id } : {}),
      });
    } else if (!switchedSession && this.feed.getItems().length > 0) {
      // Same session already mounted: keep in-memory feed intact (e.g. live stream attach).
    } else if (messages.length > 0) {
      const label =
        this.attachedSubtask && this.activeTask
          ? `${this.activeTask.code}/${this.attachedSubtask.key}`
          : this.activeTask
            ? this.activeTask.code
            : this.conversationMode === 'sage'
              ? this.sageSession.title
              : this.conversationMode === 'orchestrator'
                ? this.orchestratorSession.title
                : this.chatSession.title;
      this.feed.loadHistory(messages, trackMode, label, { resolveUserTasks });
    } else {
      this.feed.clear();
    }

    if (!options?.deferLiveAttach) {
      if (this.activeTask && !this.attachedSubtask) {
        const liveView = this.app.backgroundTasks.getLiveView(this.activeTask.id);
        if (liveView) {
          this.feed.attachBackgroundLiveView(liveView, trackMode);
        }
      } else if (!this.activeTask && !this.attachedSubtask) {
        this.app.notifications.dismissForSession(targetSessionId);
        const sessionLive = this.app.sessionRunner.getLiveView(targetSessionId);
        if (sessionLive) {
          this.feed.attachBackgroundLiveView(sessionLive, trackMode);
        }
      }
    }

    if (switchedSession) {
      this.workspaceLayout.resetScrollFloor();
      this.tui.requestRender(true);
    }
  }

  private installGlobalKeybindings(): void {
    this.tui.addInputListener((data) => {
      // TUI.handleInput runs inputListeners before filtering Kitty keyboard protocol
      // key-release events (flag 2: CSI ...:3u). Ignore releases here so global shortcuts
      // never fire a second time on key-up (e.g. Ctrl+T showing then hiding the sidebar).
      if (isKeyRelease(data)) {
        return undefined;
      }

      // Route mouse wheel, Task Sidebar double-click, and split-pane/overlay drag selection.
      const mouse = parseMouseInput(data);
      if (mouse) {
        const overlayOpen = this.tui.hasOverlay();
        if (mouse.kind === 'wheel_up' || mouse.kind === 'wheel_down') {
          this.clearSelection(true);
          if (overlayOpen) {
            this.taskSidebar.clearClickState();
            if (this.activeInboxOverlay) {
              return undefined;
            }
            return { consume: true };
          }
          const termWidth = this.tui.terminal.columns || 80;
          const geom = computeSplitWidths(termWidth, this.showTaskSidebar);
          const overSidebar = geom.splitActive && mouse.col > geom.mainWidth + geom.gapWidth;
          if (overSidebar) {
            const moved = this.taskSidebar.scrollBy(mouse.kind === 'wheel_up' ? -1 : 1);
            if (moved) {
              this.tui.requestRender();
            }
          } else {
            const moved =
              mouse.kind === 'wheel_up'
                ? this.workspaceLayout.scrollUp(MOUSE_WHEEL_SCROLL_LINES)
                : this.workspaceLayout.scrollDown(MOUSE_WHEEL_SCROLL_LINES);
            if (moved) {
              this.tui.requestRender();
            }
          }
          return { consume: true };
        }

        const frameMatchesMode = this.selection.hasOverlayFrame() === overlayOpen;

        if (isLeftMousePress(mouse)) {
          this.pendingFallbackSidebarPress = undefined;
          if (overlayOpen) {
            this.taskSidebar.clearClickState();
            if (frameMatchesMode && this.selection.getPanes().length > 0) {
              const res = this.selection.handleLeftPress(mouse.col, mouse.row);
              if (res.changed) this.tui.requestRender();
            } else {
              this.clearSelection(true);
            }
            return { consume: true };
          }

          if (frameMatchesMode && this.selection.getPanes().length > 0) {
            const res = this.selection.handleLeftPress(mouse.col, mouse.row);
            if (res.paneId !== 'sidebar') {
              this.taskSidebar.clearClickState();
            }
            if (res.changed) this.tui.requestRender();
          } else {
            this.clearSelection(true);
            const termWidth = this.tui.terminal.columns || 80;
            const geom = computeSplitWidths(termWidth, this.showTaskSidebar);
            const overSidebar = geom.splitActive && mouse.col > geom.mainWidth + geom.gapWidth;
            if (overSidebar) {
              this.pendingFallbackSidebarPress = { col: mouse.col, row: mouse.row };
            } else {
              this.taskSidebar.clearClickState();
            }
          }
          return { consume: true };
        }

        if (isLeftMouseDrag(mouse)) {
          if (this.pendingFallbackSidebarPress) {
            if (
              mouse.col !== this.pendingFallbackSidebarPress.col ||
              mouse.row !== this.pendingFallbackSidebarPress.row
            ) {
              this.pendingFallbackSidebarPress = undefined;
              this.taskSidebar.clearClickState();
            }
            return { consume: true };
          }
          if (frameMatchesMode) {
            const res = this.selection.handleLeftDrag(mouse.col, mouse.row);
            if (res.startedDragging) {
              this.taskSidebar.clearClickState();
            }
            if (res.changed) this.tui.requestRender();
          }
          return { consume: true };
        }

        if (isLeftMouseRelease(mouse)) {
          if (this.pendingFallbackSidebarPress) {
            const press = this.pendingFallbackSidebarPress;
            this.pendingFallbackSidebarPress = undefined;
            if (!overlayOpen && press.col === mouse.col && press.row === mouse.row) {
              this.taskSidebar.handleRowClick(mouse.row);
            } else {
              this.taskSidebar.clearClickState();
            }
            return { consume: true };
          }
          if (frameMatchesMode) {
            const res = this.selection.handleLeftRelease(mouse.col, mouse.row);
            if (res.kind === 'selection' && res.text) {
              this.taskSidebar.clearClickState();
              this.copySelectedText(res.text);
              this.tui.requestRender();
            } else if (res.kind === 'click' && !overlayOpen && res.paneId === 'sidebar') {
              this.taskSidebar.handleRowClick(mouse.row);
            } else if (!overlayOpen && res.paneId !== 'sidebar') {
              this.taskSidebar.clearClickState();
            }
            if (res.changed) this.tui.requestRender();
          }
          return { consume: true };
        }

        if (!mouse.release) {
          this.taskSidebar.clearClickState();
          this.clearSelection(true);
        }
        return { consume: true };
      }

      this.taskSidebar.clearClickState();

      // Re-copy & clear committed text selection on Ctrl+C so muscle memory never cancels/quits.
      if (matchesKey(data, 'ctrl+c') && this.selection.hasCommittedSelection()) {
        if (!isKeyRepeat(data)) {
          const selectedText = this.selection.getCommittedText();
          if (selectedText) {
            this.copySelectedText(selectedText);
          }
          this.clearSelection(true);
        }
        return { consume: true };
      }

      if (this.selection.hasSelection()) {
        this.clearSelection(true);
      }

      // Let active modal overlays handle all input themselves
      if (this.tui.hasOverlay()) {
        return undefined;
      }

      // Keyboard scrolling for the main conversation pane (keeps right Task Sidebar pinned)
      if (!this.sidebarFocused) {
        const pageStep = Math.max(4, this.workspaceLayout.getFeedViewportRows() - 2);
        const acOpen = this.composer.editor.isShowingAutocomplete();
        if (matchesKey(data, 'shift+up')) {
          if (this.workspaceLayout.scrollUp(2)) this.tui.requestRender();
          return { consume: true };
        }
        if (matchesKey(data, 'shift+down')) {
          if (this.workspaceLayout.scrollDown(2)) this.tui.requestRender();
          return { consume: true };
        }
        if (matchesKey(data, 'shift+pageUp') || (!acOpen && matchesKey(data, 'pageUp'))) {
          if (this.workspaceLayout.scrollUp(pageStep)) this.tui.requestRender();
          return { consume: true };
        }
        if (matchesKey(data, 'shift+pageDown') || (!acOpen && matchesKey(data, 'pageDown'))) {
          if (this.workspaceLayout.scrollDown(pageStep)) this.tui.requestRender();
          return { consume: true };
        }
        if (
          this.workspaceLayout.isScrolledUp() &&
          (matchesKey(data, 'shift+end') ||
            (matchesKey(data, 'end') && this.composer.editor.getText().length === 0))
        ) {
          if (this.workspaceLayout.scrollToBottom()) this.tui.requestRender();
          return { consume: true };
        }
      }

      const repeated = isKeyRepeat(data);

      if (matchesKey(data, 'ctrl+c')) {
        if (repeated) return { consume: true };
        if (this.busy && this.activeAbort) {
          this.cancelActiveRun();
          return { consume: true };
        }
        if (!this.activeTask && !this.attachedSubtask && this.app.sessionRunner.isSessionRunning(this.currentSessionId())) {
          this.cancelSessionInUi(this.currentSessionId());
          return { consume: true };
        }
        if (this.sidebarFocused) {
          this.setSidebarFocused(false);
          return { consume: true };
        }
        if (this.composer.editor.getText().trim().length > 0) {
          this.composer.editor.setText('');
          this.tui.requestRender();
          return { consume: true };
        }
        const now = Date.now();
        if (now - this.lastCtrlCAt < 1500) {
          this.requestGracefulExit('ctrl-c');
          return { consume: true };
        }
        this.lastCtrlCAt = now;
        this.feed.addNotice('info', t('tui.app.pressCtrlCAgain'), undefined, {
          dedupKey: 'hint:ctrl-c',
          transient: true,
        });
        this.tui.requestRender();
        return { consume: true };
      }

      if (matchesKey(data, 'escape')) {
        if (this.sidebarFocused) {
          if (!repeated) {
            this.setSidebarFocused(false);
          }
          return { consume: true };
        }
        if (this.composer.editor.isShowingAutocomplete()) {
          return undefined; // Let Editor dismiss autocomplete
        }
        if (this.busy && this.activeAbort) {
          if (!repeated) {
            this.cancelActiveRun();
          }
          return { consume: true };
        }
        if (this.activeTask && this.app.backgroundTasks.isTaskRunning(this.activeTask.id)) {
          if (!repeated) {
            this.pauseTaskInUi(this.activeTask.code, 'Cancelled via Esc');
          }
          return { consume: true };
        }
        if (!this.activeTask && !this.attachedSubtask && this.app.sessionRunner.isSessionRunning(this.currentSessionId())) {
          if (!repeated) {
            this.cancelSessionInUi(this.currentSessionId());
          }
          return { consume: true };
        }
        return undefined;
      }

      if (matchesKey(data, 'ctrl+t')) {
        if (!repeated) this.toggleTaskSidebar();
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+r')) {
        if (!repeated) this.setSidebarFocused(!this.sidebarFocused);
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+n')) {
        if (!repeated) this.openTaskInboxOverlay();
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+x')) {
        if (this.attachedSubtask || this.activeTask) {
          if (!repeated) {
            if (this.busy) {
              this.feed.addNotice(
                'warn',
                'Cannot return to main session while a turn is running',
                'Wait for completion or press Esc to cancel.',
                { dedupKey: 'hint:busy-blocked', transient: true },
              );
              this.refreshUi();
            } else {
              this.returnToMainSession();
            }
          }
          return { consume: true };
        }
        return undefined;
      }

      if (matchesKey(data, 'shift+tab')) {
        if (!repeated) this.cycleAgentPreset();
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+o')) {
        if (!repeated) this.toggleExpandDetails();
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+k')) {
        if (!repeated) {
          if (this.busy) {
            this.notifyBusyShortcutBlocked('Ctrl+K (mode switcher)');
          } else {
            this.openModeSwitcher();
          }
        }
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+b')) {
        if (!repeated) {
          if (this.busy) {
            this.notifyBusyShortcutBlocked('Ctrl+B (Mission Board)');
          } else {
            this.openBoardOverlay();
          }
        }
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+g')) {
        if (!repeated) {
          if (this.busy) {
            this.notifyBusyShortcutBlocked('Ctrl+G (agent picker)');
          } else {
            void this.openAgentPicker();
          }
        }
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+l')) {
        if (!repeated) {
          if (this.busy) {
            this.notifyBusyShortcutBlocked('Ctrl+L (model picker)');
          } else {
            void this.openModelPicker();
          }
        }
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+p')) {
        if (!repeated) {
          if (this.busy) {
            this.notifyBusyShortcutBlocked('Ctrl+P (plan reviewer)');
          } else {
            this.openPlanViewer();
          }
        }
        return { consume: true };
      }

      return undefined;
    });
  }

  private syncSpinnerTimer(): void {
    const shouldTick =
      !this.closed &&
      (this.busy ||
        this.getTotalRunningCount() > 0 ||
        this.runningSinceBySubtaskKey.size > 0);
    if (shouldTick) {
      if (!this.spinnerTimer) {
        this.spinnerTimer = setInterval(() => {
          this.spinnerTick = (this.spinnerTick + 1) % TASK_SPINNER_FRAMES.length;
          this.composer.tickSpinner();
          const taskRows = this.buildTaskRows();
          const liveByTaskId = this.buildLiveTaskMetaMap(taskRows);
          if (this.activeTask) {
            this.missionStrip.update(this.buildMissionStripState(liveByTaskId));
          }
          this.composer.setStatus(this.buildComposerStatus(liveByTaskId));
          this.taskSidebar.update(this.buildTaskSidebarState(taskRows, liveByTaskId));
          this.statusLine.update(this.buildStatusLineState(taskRows));
          if (this.activeBoardOverlay) {
            this.activeBoardOverlay.updateData(this.buildBoardData(taskRows, liveByTaskId));
          }
          this.tui.requestRender();
        }, 120);
        this.spinnerTimer.unref();
      }
      return;
    }
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
  }

  private syncWorkingIndicators(): void {
    const working = this.busy || this.getTotalRunningCount() > 0;
    this.herdr.setWorking(working);
    this.tui.terminal.setProgress(working);
    this.syncSpinnerTimer();
  }

  private setBusy(busy: boolean, label = '', outcome: BusyOutcome = 'completed'): void {
    this.busy = busy;
    this.busyLabel = label;
    if (busy) {
      this.clearAutoSummaryTimer();
      this.busyStartedAt = Date.now();
      this.syncWorkingIndicators();
      this.refreshUi();
      return;
    }

    if (this.busyStartedAt !== undefined) {
      this.lastDurationMs = Date.now() - this.busyStartedAt;
    }
    this.busyStartedAt = undefined;
    this.activeAbort = undefined;
    this.syncWorkingIndicators();

    if (outcome !== 'completed' && !this.closed && this.queuedInputs.length > 0) {
      this.handleInterruptedQueue(outcome);
    }

    this.refreshUi();

    if (outcome === 'completed' && !this.closed && !this.tui.hasOverlay()) {
      if (this.queuedInputs.length > 0) {
        this.scheduleQueueDrain();
      } else {
        this.scheduleAutoSummary();
      }
    }
  }

  private handleInterruptedQueue(outcome: Exclude<BusyOutcome, 'completed'>): void {
    const dropped = this.queuedInputs.splice(0);
    if (dropped.length === 0) return;
    const reason = outcome === 'cancelled' ? 'cancellation' : 'error';
    if (this.composer.editor.getText().trim().length === 0) {
      this.composer.editor.setText(dropped.join('\n'));
      this.feed.addNotice(
        'warn',
        `Stopped auto-sending ${dropped.length} queued message(s) after ${reason}; restored to editor.`,
      );
    } else {
      this.feed.addNotice(
        'warn',
        `Cleared ${dropped.length} queued message(s) after ${reason} (kept current draft in editor).`,
      );
    }
  }

  private scheduleQueueDrain(): void {
    if (
      this.queueDrainScheduled ||
      this.busy ||
      this.closed ||
      this.tui.hasOverlay() ||
      this.queuedInputs.length === 0
    ) {
      return;
    }
    this.queueDrainScheduled = true;
    queueMicrotask(() => {
      this.queueDrainScheduled = false;
      void this.drainNextQueuedInput();
    });
  }

  private async drainNextQueuedInput(): Promise<void> {
    if (this.busy || this.closed || this.tui.hasOverlay() || this.queuedInputs.length === 0) {
      return;
    }
    const next = this.queuedInputs.shift()!;
    this.refreshUi();
    await this.handleSubmit(next, { fromQueue: true });
  }

  private cancelActiveRun(): void {
    if (!this.activeAbort) return;
    this.activeAbort.abort();
    this.feed.addNotice('warn', t('tui.app.cancelRequested'), undefined, {
      dedupKey: 'hint:cancel',
      transient: true,
    });
    this.tui.requestRender();
  }

  private resolveActivePreset(): AgentPreset | undefined {
    const presets = this.app.agents.listAgentPresets();
    if (presets.length === 0) return undefined;
    const activeInfo = this.resolveActiveBindingInfo();
    return findMatchingAgentPreset(
      presets,
      {
        ...(activeInfo.harnessKind ? { harnessKind: activeInfo.harnessKind } : {}),
        ...(activeInfo.providerId ? { providerId: activeInfo.providerId } : {}),
        ...(activeInfo.acpAgentId ? { acpAgentId: activeInfo.acpAgentId } : {}),
        ...(activeInfo.model ? { model: activeInfo.model } : {}),
        ...(activeInfo.effectiveModel ? { effectiveModel: activeInfo.effectiveModel } : {}),
        reasoningEffort: this.reasoningEffort,
      },
      this.activePresetId,
    );
  }

  private syncActivePresetState(): void {
    const matched = this.resolveActivePreset();
    this.activePresetId = matched?.id;
    const storedId = this.app.agents.getActiveAgentPresetId();
    if ((matched?.id ?? undefined) !== storedId) {
      try {
        this.app.agents.setActiveAgentPresetId(matched?.id ?? null);
      } catch {
        // Non-fatal
      }
    }
  }

  private applyAgentPreset(
    preset: AgentPreset,
    options?: { readonly silent?: boolean },
  ): void {
    const { binding } = this.app.agents.activateAgentPreset(preset.id, {
      domain: this.domain,
      permissionMode: this.permissionMode,
    });
    this.bindingOverride = binding;
    this.reasoningEffort = preset.reasoningEffort;
    this.activePresetId = preset.id;
    if (preset.binding.harnessKind === 'native' || preset.binding.harnessKind === 'pi') {
      this.llmHarnessKind = preset.binding.harnessKind;
      this.app.updateUiPreferences({
        reasoningEffort: preset.reasoningEffort,
        llmHarnessKind: preset.binding.harnessKind,
      });
    } else {
      this.app.updateUiPreferences({ reasoningEffort: preset.reasoningEffort });
    }
    if (!options?.silent) {
      this.feed.addNotice(
        'ok',
        `Active preset → ${preset.id} (${formatAgentPresetSpec(preset)})`,
        undefined,
        { dedupKey: 'pref:preset' },
      );
    }
    void this.refreshWorkspaceAndDiagnostics();
    this.refreshUi();
  }

  private cycleAgentPreset(): void {
    const presets = this.app.agents.listAgentPresets();
    if (presets.length === 0) {
      this.feed.addNotice(
        'info',
        'No agent+model+effort presets configured yet.',
        'Save current config with $preset save <name>, or add one via $preset add <name> <harness:id[@model]> --effort <off|low|medium|high>.',
        { dedupKey: 'hint:preset-cycle', transient: true },
      );
      this.refreshUi();
      return;
    }

    const currentPreset = this.resolveActivePreset();
    const currentIdx = currentPreset ? presets.findIndex((p) => p.id === currentPreset.id) : -1;

    if (presets.length === 1 && currentIdx === 0) {
      const only = presets[0]!;
      try {
        this.app.agents.validatePresetUsable(only, this.domain);
        this.feed.addNotice(
          'info',
          `Preset '${only.id}' is the only configured preset (${formatAgentPresetSpec(only)}).`,
          'Add another preset via $preset save <name> or $preset add <name> ... to cycle with Shift+Tab.',
          { dedupKey: 'hint:preset-cycle', transient: true },
        );
      } catch (err) {
        this.feed.addNotice(
          'warn',
          `Preset '${only.id}' is currently unavailable: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          { dedupKey: 'hint:preset-cycle', transient: true },
        );
      }
      this.refreshUi();
      return;
    }

    const skipped: string[] = [];
    for (let offset = 1; offset <= presets.length; offset += 1) {
      const candidate = presets[(currentIdx + offset + presets.length) % presets.length]!;
      try {
        this.applyAgentPreset(candidate, { silent: true });
        if (skipped.length > 0) {
          this.feed.addNotice(
            'warn',
            `Switched to preset '${candidate.id}' (skipped unavailable: ${skipped.join('; ')})`,
            undefined,
            { dedupKey: 'hint:preset-cycle', transient: true },
          );
          this.refreshUi();
        }
        return;
      } catch (err) {
        skipped.push(`${candidate.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    this.feed.addNotice(
      'warn',
      'No configured presets are currently available.',
      skipped.join('\n'),
      { dedupKey: 'hint:preset-cycle', transient: true },
    );
    this.refreshUi();
  }

  private cycleReasoningEffort(): void {
    const idx = EFFORT_CYCLE.indexOf(this.reasoningEffort);
    this.reasoningEffort = EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length]!;
    if (this.bindingOverride) {
      this.bindingOverride = {
        ...this.bindingOverride,
        reasoningEffort: this.reasoningEffort,
      };
    }
    this.app.updateUiPreferences({ reasoningEffort: this.reasoningEffort });
    this.syncActivePresetState();
    this.refreshUi();
  }

  private toggleExpandDetails(): void {
    this.expandDetails = !this.expandDetails;
    this.feed.setExpandDetails(this.expandDetails);
    this.app.updateUiPreferences({ expandDetails: this.expandDetails });
    this.workspaceLayout.resetScrollFloor();
    this.refreshUi();
  }

  private setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
    this.ipcServer?.clearSessionAllowedTiers();
    this.app.updateUiPreferences({ permissionMode: mode });
    if (this.bindingOverride) {
      this.bindingOverride = {
        ...this.bindingOverride,
        permissionMode: mode,
      };
    }
    if (this.activeTask) {
      this.activeTask = this.app.planner.setTaskPermissionMode(this.activeTask.id, mode);
    }
  }

  toggleTaskSidebar(explicit?: boolean): void {
    const next = explicit !== undefined ? explicit : !this.showTaskSidebar;
    if (next === this.showTaskSidebar) return;
    this.showTaskSidebar = next;
    this.workspaceLayout.setSidebarEnabled(next);
    this.app.updateUiPreferences({ showTaskSidebar: next });
    if (!next && this.sidebarFocused) {
      this.sidebarFocused = false;
      this.tui.setFocus(this.composer);
    }
    this.refreshUi();
    this.tui.requestRender(true);
  }

  setSidebarFocused(focused: boolean): void {
    if (!focused) {
      if (!this.sidebarFocused) return;
      this.sidebarFocused = false;
      this.tui.setFocus(this.composer);
      this.refreshUi();
      return;
    }

    const termWidth = this.tui.terminal.columns || 120;
    if (!this.showTaskSidebar && termWidth >= MIN_SPLIT_WIDTH) {
      this.toggleTaskSidebar(true);
    }

    // On narrow viewports (< MIN_SPLIT_WIDTH), fall back cleanly to the quick task picker modal
    if (!this.workspaceLayout.isSplitActiveForWidth(termWidth)) {
      if (this.busy) {
        this.feed.addNotice(
          'warn',
          'Cannot switch task while a turn is running',
          'Wait for completion or press Esc to cancel.',
          { dedupKey: 'hint:busy-blocked', transient: true },
        );
        this.refreshUi();
        return;
      }
      this.openTaskQuickPicker();
      return;
    }

    this.sidebarFocused = true;
    this.tui.setFocus(this.taskSidebar);
    this.refreshUi();
  }

  private openTaskQuickPicker(options?: {
    readonly title?: string;
    readonly subtitle?: string;
    readonly initialQuery?: string;
    readonly tasks?: readonly Task[];
    readonly onSelect?: (taskCode: string) => void;
  }): void {
    const rawTasks = options?.tasks ?? this.app.planner.listTasks(this.domain.slug);
    if (rawTasks.length === 0) {
      this.feed.addNotice(
        'info',
        'No tasks in this domain yet.',
        'Switch to Orchestrator mode (Ctrl+K), use $promote, or run $task new <title> :: <problem>.',
      );
      this.refreshUi();
      return;
    }
    // Order open tasks ahead of completed/cancelled (matching sidebar order)
    const tasks = [
      ...rawTasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled'),
      ...rawTasks.filter((t) => t.status === 'completed' || t.status === 'cancelled'),
    ];
    const taskByCode = new Map(tasks.map((t) => [t.code, t]));
    const runningTaskIds = new Set(
      this.app.backgroundTasks.listRunningViews().map((v) => v.taskId),
    );
    const modal = new FuzzyPickerModal(
      options?.title ?? `Tasks (${this.domain.slug})`,
      tasks.map((t) => {
        const isBg = runningTaskIds.has(t.id);
        const badge = isBg
          ? 'bg'
          : this.activeTask?.id === t.id
            ? 'active'
            : undefined;
        return {
          id: t.code,
          group: t.status.toUpperCase(),
          label: `${t.code} ${t.title}`,
          description: `${t.tier} · ${t.permissionMode ?? this.permissionMode}${t.activePlanVersion ? ` · Plan v${t.activePlanVersion}` : ''}`,
          ...(badge ? { badge } : {}),
          searchText: `${t.code.replace(/-/gu, '')} ${t.problem}`,
          value: t.code,
        };
      }),
      (picked) => {
        this.closeOverlay();
        if (options?.onSelect) {
          options.onSelect(picked.value);
        } else {
          this.switchToTaskFromSidebar(picked.value);
        }
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      options?.subtitle,
      options?.initialQuery,
      (items, query) => {
        const itemByCode = new Map(items.map((it) => [it.value, it]));
        const candidates = items
          .map((it) => taskByCode.get(it.value))
          .filter((t): t is Task => Boolean(t));
        return searchTaskCandidates(candidates, query)
          .map((m) => itemByCode.get(m.item.code))
          .filter((it): it is (typeof items)[number] => Boolean(it));
      },
    );
    this.openOverlay(modal, '80%');
  }

  private resolveTaskForTuiAction(
    query: string,
    options: {
      readonly pickerTitle: string;
      readonly pickerSubtitle?: string;
      readonly archived?: TaskArchiveFilter;
      readonly onResolved: (task: Task) => void;
    },
  ): void {
    const resolved = this.app.planner.resolveTaskQuery(query, {
      domainSlug: this.domain.slug,
      ...(options.archived ? { archived: options.archived } : {}),
    });
    if (resolved.kind === 'exact' || resolved.kind === 'unique') {
      options.onResolved(resolved.task);
      return;
    }
    if (resolved.kind === 'ambiguous') {
      this.openTaskQuickPicker({
        title: options.pickerTitle,
        subtitle: options.pickerSubtitle ?? `${resolved.matches.length} matches`,
        initialQuery: resolved.query,
        ...(options.archived
          ? {
              tasks: this.app.planner.listTasks(this.domain.slug, false, {
                archived: options.archived,
              }),
            }
          : {}),
        onSelect: (code) => {
          const picked = this.app.planner.getTask(code);
          options.onResolved(picked);
        },
      });
      return;
    }
    this.feed.addNotice(
      'warn',
      `No task matching '${query}' in domain '${this.domain.slug}'.`,
      'Use $task list or $task archives to browse tasks.',
    );
    this.refreshUi();
  }

  private switchToTaskFromSidebar(taskCode: string): void {
    if (this.busy) {
      this.feed.addNotice(
        'warn',
        'Cannot switch task while a turn is running',
        'Wait for completion or press Esc to cancel.',
        { dedupKey: 'hint:busy-blocked', transient: true },
      );
      this.refreshUi();
      return;
    }
    try {
      const target = this.app.planner.getTask(taskCode);
      this.selectEntity({ kind: 'task', id: target.code });
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private cancelSessionInUi(sessionId: string): void {
    const res = this.app.sessionRunner.cancelSession(sessionId);
    this.cancelPendingApprovalsForSession(sessionId);
    if (res.cancelled) {
      const ses = this.app.store.getSession(sessionId);
      const label = ses ? `${formatSessionKindTag(ses.kind)} · ${ses.title}` : sessionId;
      this.feed.addNotice('warn', `已取消会话执行：${label}`, undefined, {
        dedupKey: `cancel-session:${sessionId}`,
        transient: true,
      });
      if (
        res.droppedFollowUps.length > 0 &&
        !this.activeTask &&
        !this.attachedSubtask &&
        this.currentSessionId() === sessionId &&
        !this.composer.editor.getText().trim()
      ) {
        this.composer.editor.setText(res.droppedFollowUps.join('\n'));
      }
      this.syncWorkingIndicators();
      this.refreshUi();
    }
  }

  private handleTaskSidebarAction(action: TaskSidebarAction): void {
    switch (action.type) {
      case 'unfocus':
        this.setSidebarFocused(false);
        return;
      case 'hide':
        this.toggleTaskSidebar(false);
        return;
      case 'select_session':
        this.setSidebarFocused(false);
        this.selectEntity({ kind: 'session', id: action.sessionId });
        return;
      case 'cancel_session':
        this.cancelSessionInUi(action.sessionId);
        return;
      case 'select_task':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot switch task while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.setSidebarFocused(false);
        this.switchToTaskFromSidebar(action.taskCode);
        return;
      case 'resume_task':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot resume task while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.setSidebarFocused(false);
        this.resumeTaskInUi(action.taskCode);
        return;
      case 'pause_task':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot pause task while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.pauseTaskInUi(action.taskCode);
        return;
      case 'archive_task':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot archive task while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.archiveTaskInUi(action.taskCode);
        return;
      case 'digest_task':
        this.setSidebarFocused(false);
        void this.digestHandoffsInMainSession([action.taskCode]);
        return;
      case 'complete_task':
        this.completeTaskInUi(action.taskCode, undefined, { keepFocus: true });
        return;
      case 'view_plan':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot open plan viewer while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.setSidebarFocused(false);
        this.selectEntity({ kind: 'task', id: action.taskCode });
        this.openPlanViewer();
        return;
      case 'clear_focus':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot clear task focus while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.setSidebarFocused(false);
        this.returnToMainSession();
        return;
    }
  }

  private resolveOverlayMaxHeight(maxHeightPct = 82): number {
    const rows = Math.max(10, this.tui.terminal.rows || 24);
    const availHeight = Math.max(1, rows - 2); // matches margin: 1 (top + bottom)
    const ratio = Math.max(0.4, Math.min(0.95, maxHeightPct / 100));
    return Math.max(6, Math.min(Math.floor(rows * ratio), availHeight));
  }

  private openOverlay(
    component: Parameters<TUI['showOverlay']>[0],
    width: `${number}%` = '84%',
    options?: { readonly maxHeightPct?: number; readonly minWidth?: number },
  ): void {
    this.clearAutoSummaryTimer();
    this.clearSelection();
    this.closeOverlay();
    if (this.sidebarFocused) {
      this.sidebarFocused = false;
      this.statusLine.update(this.buildStatusLineState());
    }
    const maxHeightPct = options?.maxHeightPct ?? 82;
    const heightAware = component as HeightAwareOverlay;
    if (typeof heightAware.setMaxHeightProvider === 'function') {
      heightAware.setMaxHeightProvider(() => this.resolveOverlayMaxHeight(maxHeightPct));
    }
    this.activeOverlay = this.tui.showOverlay(component, {
      anchor: 'center',
      width,
      minWidth: options?.minWidth ?? 54,
      maxHeight: `${maxHeightPct}%`,
      margin: 1,
    });
    this.tui.requestRender();
  }

  private enterAltScreen(): void {
    if (this.altScreenEnabled) return;
    this.altScreenEnabled = true;
    this.tui.terminal.write(ENTER_ALT_SCREEN_SEQ);
  }

  private exitAltScreen(): void {
    if (!this.altScreenEnabled) return;
    this.altScreenEnabled = false;
    this.tui.terminal.write(EXIT_ALT_SCREEN_SEQ);
  }

  private setMouseTrackingEnabled(enabled: boolean): void {
    if (this.mouseTrackingEnabled === enabled) return;
    this.mouseTrackingEnabled = enabled;
    this.tui.terminal.write(enabled ? ENABLE_MOUSE_TRACKING_SEQ : DISABLE_MOUSE_TRACKING_SEQ);
  }

  private clearSelection(requestRender = false): boolean {
    this.pendingFallbackSidebarPress = undefined;
    const hadVisual = this.selection.clear();
    if (hadVisual && requestRender) {
      this.tui.requestRender();
    }
    return hadVisual;
  }

  private clearCopyNoticeTimer(): void {
    if (this.copyNoticeTimer) {
      clearTimeout(this.copyNoticeTimer);
      this.copyNoticeTimer = undefined;
    }
  }

  private showCopyNotice(charCount: number, lineCount: number): void {
    this.clearCopyNoticeTimer();
    this.copyNoticeText =
      lineCount > 1
        ? t('tui.app.copiedLines', { lines: lineCount, chars: charCount })
        : t('tui.app.copiedChars', { chars: charCount });
    this.statusLine.update(this.buildStatusLineState());
    this.tui.requestRender();
    this.copyNoticeTimer = setTimeout(() => {
      this.copyNoticeTimer = undefined;
      if (this.closed) return;
      this.copyNoticeText = undefined;
      this.statusLine.update(this.buildStatusLineState());
      this.tui.requestRender();
    }, 2500);
    this.copyNoticeTimer.unref?.();
  }

  private copySelectedText(text: string): ClipboardCopyResult {
    const result = this.options.clipboardWriter
      ? this.options.clipboardWriter(text)
      : copyTextToClipboard(text, {
          writeTerminal: (seq) => this.tui.terminal.write(seq),
          enableNativeFallback: !this.options.terminal,
        });
    this.showCopyNotice(result.charCount, result.lineCount);
    return result;
  }

  private closeOverlay(): void {
    this.clearSelection();
    this.activeBoardOverlay = undefined;
    this.activeInboxOverlay = undefined;
    if (this.activeOverlay) {
      this.activeOverlay.hide();
      this.activeOverlay = undefined;
      this.sidebarFocused = false;
      this.tui.setFocus(this.composer);
      this.tui.requestRender();
      if (!this.closed && !this.activeApprovalEntry && this.approvalQueue.length > 0) {
        this.pumpApprovalQueue();
        return;
      }
      if (!this.busy && !this.closed && !this.tui.hasOverlay()) {
        if (this.queuedInputs.length > 0) {
          this.scheduleQueueDrain();
        } else {
          this.scheduleAutoSummary();
        }
      }
    }
  }

  private pumpApprovalQueue(): void {
    if (this.closed || this.activeApprovalEntry || this.approvalQueue.length === 0) return;
    if (this.tui.hasOverlay()) {
      this.refreshUi();
      return;
    }
    const entry = this.approvalQueue.shift()!;
    this.activeApprovalEntry = entry;
    const sessionTag = entry.sessionKind ? formatSessionKindTag(entry.sessionKind) : undefined;
    const prefix = entry.taskCode
      ? `[${entry.taskCode}] `
      : sessionTag
        ? `[${sessionTag}${entry.sessionTitle ? ` · ${entry.sessionTitle.slice(0, 20)}` : ''}] `
        : '';
    const releaseBlocked = this.herdr.enterBlocked(
      `${prefix}${this.formatApprovalBlockedMessage(entry.request, entry.inferredKind)}`,
    );
    this.activeApprovalReleaseBlocked = releaseBlocked;

    const needsSessionDisambiguation =
      Boolean(sessionTag) &&
      (this.getTotalRunningCount() > 1 ||
        entry.sessionId !== this.currentSessionId() ||
        this.activeTask !== undefined);
    const sourceLabel = entry.taskCode
      ? entry.taskTitle
        ? `[${entry.taskCode}] ${entry.taskTitle.slice(0, 32)}`
        : `[${entry.taskCode}]`
      : needsSessionDisambiguation && sessionTag
        ? entry.sessionTitle
          ? `[${sessionTag}] ${entry.sessionTitle.slice(0, 32)}`
          : `[${sessionTag}]`
        : undefined;

    const card = new ApprovalCardComponent(
      entry.request,
      entry.inferredKind,
      (outcome) => {
        if (this.activeApprovalEntry !== entry) return;
        this.activeApprovalEntry = undefined;
        const release = this.activeApprovalReleaseBlocked;
        this.activeApprovalReleaseBlocked = undefined;
        release?.();
        if (entry.taskId && !this.approvalQueue.some((e) => e.taskId === entry.taskId)) {
          this.app.backgroundTasks.setWaitingApproval(entry.taskId, false);
        }
        if (entry.sessionId && !this.approvalQueue.some((e) => e.sessionId === entry.sessionId)) {
          this.app.sessionRunner.setWaitingApproval(entry.sessionId, false);
        }
        this.closeOverlay();
        entry.resolve(outcome);
        this.refreshUi();
        this.pumpApprovalQueue();
      },
      {
        maxHeight: () => this.resolveOverlayMaxHeight(),
        onChange: () => this.tui.requestRender(),
        ...(sourceLabel ? { sourceLabel } : {}),
        queueStatus: () => {
          const totalPending = this.approvalQueue.length + (this.activeApprovalEntry ? 1 : 0);
          return totalPending > 1 ? `1/${totalPending} pending` : undefined;
        },
      },
    );
    this.openOverlay(card, '76%');
    this.refreshUi();
  }

  private cancelPendingApprovalsForTask(taskId: string): void {
    for (let i = this.approvalQueue.length - 1; i >= 0; i -= 1) {
      if (this.approvalQueue[i]!.taskId === taskId) {
        const [removed] = this.approvalQueue.splice(i, 1);
        removed?.resolve('deny');
      }
    }
    if (this.activeApprovalEntry?.taskId === taskId) {
      const entry = this.activeApprovalEntry;
      this.activeApprovalEntry = undefined;
      const release = this.activeApprovalReleaseBlocked;
      this.activeApprovalReleaseBlocked = undefined;
      release?.();
      this.closeOverlay();
      entry.resolve('deny');
      this.refreshUi();
      this.pumpApprovalQueue();
    }
  }

  private cancelPendingApprovalsForSession(sessionId: string): void {
    for (let i = this.approvalQueue.length - 1; i >= 0; i -= 1) {
      if (this.approvalQueue[i]!.sessionId === sessionId) {
        const [removed] = this.approvalQueue.splice(i, 1);
        removed?.resolve('deny');
      }
    }
    if (this.activeApprovalEntry?.sessionId === sessionId) {
      const entry = this.activeApprovalEntry;
      this.activeApprovalEntry = undefined;
      const release = this.activeApprovalReleaseBlocked;
      this.activeApprovalReleaseBlocked = undefined;
      release?.();
      this.closeOverlay();
      entry.resolve('deny');
      this.refreshUi();
      this.pumpApprovalQueue();
    }
  }

  private cancelAllPendingApprovals(): void {
    const queued = this.approvalQueue.splice(0);
    for (const entry of queued) {
      entry.resolve('deny');
    }
    if (this.activeApprovalEntry) {
      const entry = this.activeApprovalEntry;
      this.activeApprovalEntry = undefined;
      const release = this.activeApprovalReleaseBlocked;
      this.activeApprovalReleaseBlocked = undefined;
      release?.();
      entry.resolve('deny');
    }
  }

  private createPermissionPrompt(source?: ApprovalSourceMeta): InteractivePermissionPrompt {
    return (request: PermissionRequest, inferredKind: string) =>
      new Promise((resolve) => {
        if (this.closed) {
          resolve('deny');
          return;
        }
        this.approvalSeq += 1;
        this.approvalQueue.push({
          id: `apr_${this.approvalSeq}`,
          ...(source?.taskId ? { taskId: source.taskId } : {}),
          ...(source?.taskCode ? { taskCode: source.taskCode } : {}),
          ...(source?.taskTitle ? { taskTitle: source.taskTitle } : {}),
          ...(source?.sessionId ? { sessionId: source.sessionId } : {}),
          ...(source?.sessionKind ? { sessionKind: source.sessionKind } : {}),
          ...(source?.sessionTitle ? { sessionTitle: source.sessionTitle } : {}),
          request,
          inferredKind,
          resolve,
        });
        this.pumpApprovalQueue();
        this.refreshUi();
      });
  }

  private buildSessionMcpProvider(): (session: Session) => Promise<TaskMcpBridgePayload | undefined> {
    return async (session: Session) => {
      try {
        const ipc = await this.ensureIpcServer();
        const scope: IpcContextScope = {
          sessionId: session.id,
        };
        return {
          mcpServers: [ipc.buildMcpServerConfig(resolveOrcBinPath(), scope)],
          extraEnvOverrides: ipc.buildEnvOverrides(scope),
        };
      } catch {
        return undefined;
      }
    };
  }

  private buildTaskMcpProvider(): (task: Task) => Promise<TaskMcpBridgePayload | undefined> {
    return async (task: Task) => {
      try {
        const ipc = await this.ensureIpcServer();
        const scope: IpcContextScope = {
          sessionId: task.orchestratorSessionId,
          taskId: task.id,
          taskCode: task.code,
        };
        return {
          mcpServers: [ipc.buildMcpServerConfig(resolveOrcBinPath(), scope)],
          extraEnvOverrides: ipc.buildEnvOverrides(scope),
        };
      } catch {
        return undefined;
      }
    };
  }

  private handleBackgroundTaskEvent(ev: BackgroundTaskEvent): void {
    if (this.closed) return;
    if (ev.kind === 'started') {
      this.syncWorkingIndicators();
      this.refreshUi();
      return;
    }
    if (ev.kind === 'cancelled') {
      this.notifiedStuckAlertKeyByTaskId.delete(ev.taskId);
      this.cancelPendingApprovalsForTask(ev.taskId);
      this.syncWorkingIndicators();
      this.refreshUi();
      return;
    }
    if (ev.kind === 'updated') {
      if (ev.view.suspectedStuck) {
        const verdict = ev.view.healthAssessment?.verdict ?? (ev.view.lastLiveness?.waitingForInput ? 'waiting_input' : 'stuck');
        const blockedChild =
          ev.view.lastLiveness?.blockedChildren?.find((c) => c.waitingForInput) ??
          ev.view.lastLiveness?.blockedChildren?.[0];
        const alertKey = `${verdict}:${blockedChild?.pid ?? 'none'}`;
        if (this.notifiedStuckAlertKeyByTaskId.get(ev.taskId) !== alertKey) {
          this.notifiedStuckAlertKeyByTaskId.set(ev.taskId, alertKey);
          // Emit a single deduped, non-intrusive warning in Main Session when the user is not
          // already watching this task so interactive-prompt hangs do not go unnoticed silently.
          if (
            this.isTaskDeckMode() &&
            !this.activeTask &&
            !this.attachedSubtask
          ) {
            const isWaitingInput =
              verdict === 'waiting_input' || Boolean(ev.view.lastLiveness?.waitingForInput);
            const reason =
              ev.view.healthAssessment?.reason ??
              ev.view.lastLiveness?.message ??
              ev.view.stream.livenessNote ??
              '任务静默无进展';
            const childHint =
              blockedChild && !reason.includes(String(blockedChild.pid))
                ? ` [${blockedChild.command} · PID ${blockedChild.pid}]`
                : '';
            this.feed.addNotice(
              'warn',
              t('tui.app.stuckTitle', {
                code: ev.taskCode,
                kind: isWaitingInput ? t('tui.app.stuckWaitingInput') : t('tui.app.stuckDefault'),
              }),
              t('tui.app.stuckBody', {
                reason: sanitizeInlineText(reason),
                childHint,
                code: ev.taskCode,
              }),
              { dedupKey: `stuck-alert:${ev.taskId}` },
            );
          }
        }
      } else {
        this.notifiedStuckAlertKeyByTaskId.delete(ev.taskId);
      }
      if (this.activeTask?.id === ev.taskId) {
        this.activeTask = this.app.store.getTaskById(ev.taskId) ?? this.activeTask;
        if (!this.attachedSubtask && !this.feed.hasAttachedLiveStream(ev.view.stream)) {
          this.loadActiveSessionHistory();
        }
      }
      this.refreshUi();
      return;
    }
    // finished — NEVER inject notices into unrelated task or Chat feeds or interrupt ongoing turns.
    // Human-readable handoff reports are persisted in `task_handoffs` and surfaced non-intrusively
    // via StatusLine (`✦ N ready`), Sidebar (`✦`), and the Composer Inbox strip (`Ctrl+N` / `$digest`).
    // When the Main Orchestrator view is idle with no open overlay, auto-summarize finished reports
    // in Main Session (debounced) while keeping them pending in `Ctrl+N` until explicitly disposed.
    const finished = ev.event;
    this.notifiedStuckAlertKeyByTaskId.delete(finished.task.id);
    this.cancelPendingApprovalsForTask(finished.task.id);
    if (this.activeTask?.id === finished.task.id) {
      this.activeTask = finished.task;
    }
    if (finished.droppedFollowUps && finished.droppedFollowUps.length > 0) {
      const preview = finished.droppedFollowUps.map((q) => `• ${q}`).join('\n');
      this.feed.addNotice(
        'warn',
        `任务 ${finished.task.code} ${finished.outcome === 'failed' ? '执行失败' : '已中止'}，${finished.droppedFollowUps.length} 条排队追加指令未执行`,
        preview,
      );
      if (
        this.activeTask?.id === finished.task.id &&
        !this.composer.editor.getText().trim()
      ) {
        this.composer.editor.setText(finished.droppedFollowUps[0]!);
      }
    }
    this.syncWorkingIndicators();
    if (finished.outcome !== 'cancelled' && finished.handoff) {
      this.scheduleAutoSummary();
    }
    this.refreshUi();
  }

  private handleSessionRunnerEvent(ev: SessionRunnerEvent): void {
    if (this.closed) return;
    if (ev.kind === 'started') {
      this.syncWorkingIndicators();
      this.refreshUi();
      return;
    }
    if (ev.kind === 'cancelled') {
      this.cancelPendingApprovalsForSession(ev.sessionId);
      this.syncWorkingIndicators();
      this.refreshUi();
      return;
    }
    if (ev.kind === 'updated') {
      if (
        !this.attachedSubtask &&
        this.activeFeedSessionId === ev.sessionId &&
        !this.feed.hasAttachedLiveStream(ev.view.stream)
      ) {
        this.feed.attachBackgroundLiveView(ev.view, this.currentTrackMode(), {
          forceUserMessage: true,
        });
      }
      this.refreshUi();
      return;
    }

    // finished
    const finished = ev.event;
    const sid = finished.session.id;
    this.cancelPendingApprovalsForSession(sid);

    // Keep local session pointers synchronized with updated titles / acpSessionId
    if (this.chatSession.id === sid) this.chatSession = finished.session;
    if (this.orchestratorSession.id === sid) this.orchestratorSession = finished.session;
    if (this.sageSession.id === sid) this.sageSession = finished.session;

    // Mark any explicitly digested or ambiently injected handoffs
    if (finished.outcome !== 'cancelled' && finished.meta) {
      const explicitDigestIds = finished.meta.digestHandoffIds ?? [];
      const consumedIds =
        explicitDigestIds.length > 0
          ? explicitDigestIds
          : (finished.meta.ambientHandoffIds ?? []);
      if (consumedIds.length > 0) {
        if (finished.meta.autoSummary) {
          this.app.handoffs.markAutoSummarized(
            consumedIds,
            {
              sessionId: sid,
              ...(finished.replyId ? { messageId: finished.replyId } : {}),
            },
            this.domain.slug,
          );
        } else {
          this.app.handoffs.markDigested(
            consumedIds,
            {
              sessionId: sid,
              ...(finished.replyId ? { messageId: finished.replyId } : {}),
            },
            this.domain.slug,
          );
        }
      }
    }

    const viewingSession =
      !this.attachedSubtask && this.activeFeedSessionId === sid;

    if (viewingSession) {
      this.lastDurationMs = finished.durationMs;
      this.app.notifications.dismissForSession(sid);
      if (finished.droppedFollowUps && finished.droppedFollowUps.length > 0) {
        const preview = finished.droppedFollowUps.map((q) => `• ${q}`).join('\n');
        const restored = !this.composer.editor.getText().trim();
        if (restored) {
          this.composer.editor.setText(finished.droppedFollowUps.join('\n'));
        }
        this.feed.addNotice(
          'warn',
          finished.outcome === 'failed'
            ? `Queued message(s) restored to composer after error (${finished.droppedFollowUps.length})`
            : `Queued message(s) restored to composer after cancel (${finished.droppedFollowUps.length})`,
          preview,
        );
      }
    } else if (finished.outcome !== 'cancelled') {
      // Non-focused session completed or failed: publish to the global cross-session/cross-mode
      // NotificationService (surfaces in Composer Action Strip, StatusLine, Sidebar & Ctrl+N Inbox
      // without polluting the currently viewed session/task feed).
      this.app.notifications.recordSessionNotice({
        domainId: finished.session.domainId,
        sessionId: sid,
        sessionKind: finished.session.kind,
        sessionTitle: finished.session.title,
        outcome: finished.outcome === 'failed' ? 'failed' : 'ready',
        ...(finished.replyText ? { replyText: finished.replyText } : {}),
        ...(finished.error ? { error: finished.error } : {}),
        durationMs: finished.durationMs,
      });
    }

    // If chat auto-created a task (when `$task auto on` in Orchestrator), surface cleanly
    const autoCreated = finished.result?.autoCreatedTask;
    if (autoCreated && viewingSession) {
      const tracked = finished.result?.activeTask ?? autoCreated;
      this.feed.addNotice(
        'info',
        `Auto-tracked task ${tracked.code} [${tracked.tier} · ${formatTaskPolicyCompact(tracked.policy)}]: ${tracked.title}`,
        tracked.routeReason,
      );
    }

    this.syncWorkingIndicators();
    this.refreshUi();
  }

  private clearAutoSummaryTimer(): void {
    if (this.autoSummaryTimer) {
      clearTimeout(this.autoSummaryTimer);
      this.autoSummaryTimer = undefined;
    }
  }

  private isEligibleForAutoSummary(): boolean {
    if (this.options.autoSummaryOnFinish !== true) return false;
    if (this.closed || this.busy || this.autoSummaryRunning || this.isCurrentSessionRunning()) {
      return false;
    }
    if (this.tui.hasOverlay()) return false;
    if (this.queuedInputs.length > 0) return false;
    return this.isTaskDeckMode() && !this.activeTask && !this.attachedSubtask;
  }

  private scheduleAutoSummary(): void {
    if (!this.isEligibleForAutoSummary()) return;
    const candidates = this.app.handoffs
      .listUnsummarizedPending(this.domain.slug)
      .filter((h) => !this.autoSummaryAttemptedIds.has(h.id));
    if (candidates.length === 0) return;

    this.clearAutoSummaryTimer();
    const delayMs = Math.max(0, this.options.autoSummaryDebounceMs ?? 150);
    this.autoSummaryTimer = setTimeout(() => {
      this.autoSummaryTimer = undefined;
      if (this.closed) return;
      void this.runAutoSummaryIfEligible().catch(() => {});
    }, delayMs);
    this.autoSummaryTimer.unref?.();
  }

  private async runAutoSummaryIfEligible(): Promise<void> {
    if (!this.isEligibleForAutoSummary()) return;
    const candidates = this.app.handoffs
      .listUnsummarizedPending(this.domain.slug)
      .filter((h) => !this.autoSummaryAttemptedIds.has(h.id));
    if (candidates.length === 0) return;

    const ids = candidates.map((h) => h.id);
    for (const id of ids) {
      this.autoSummaryAttemptedIds.add(id);
    }

    this.autoSummaryRunning = true;
    try {
      await this.digestHandoffsInMainSession(ids, { autoSummary: true });
    } finally {
      this.autoSummaryRunning = false;
    }
  }

  private returnToMainSession(options?: {
    readonly silent?: boolean;
    readonly forceMode?: ConversationMode;
  }): void {
    const targetMode: ConversationMode =
      options?.forceMode ?? this.taskReturnMode ?? this.conversationMode ?? 'orchestrator';
    const alreadyOnTargetMain =
      !this.activeTask && !this.attachedSubtask && this.conversationMode === targetMode;
    this.taskReturnMode = undefined;
    this.activeTask = undefined;
    this.attachedSubtask = undefined;
    this.conversationMode = targetMode;
    this.app.updateUiPreferences({ workMode: targetMode });
    this.orchestratorSession = this.app.chat.bindSessionTask(this.orchestratorSession.id, null);
    this.sageSession = this.app.chat.bindSessionTask(this.sageSession.id, null);
    this.loadActiveSessionHistory();
    if (!options?.silent && !alreadyOnTargetMain) {
      if (targetMode === 'chat') {
        this.feed.addNotice('ok', 'Returned to Chat main session (Ctrl+X).', undefined, {
          dedupKey: 'nav:return-main',
          transient: true,
        });
      } else {
        const pendingCount = this.app.handoffs.listPending(this.domain.slug).length;
        const deckLabel = targetMode === 'sage' ? 'Sage' : 'Orchestrator';
        this.feed.addNotice(
          'ok',
          `Returned to ${deckLabel} main session (Ctrl+X).`,
          pendingCount > 0
            ? `${pendingCount} pending task report(s) in Inbox — press Ctrl+N to review/dispose or run $digest.`
            : undefined,
          { dedupKey: 'nav:return-main', transient: true },
        );
      }
    }
    this.refreshUi();
    if (!options?.silent && this.isTaskDeckMode(targetMode)) {
      this.scheduleAutoSummary();
    }
  }

  private openTaskInboxOverlay(): void {
    const initialData = this.buildInboxData();
    const skillNames = (this.workspaceSnapshot?.skills ?? []).map((s) => s.name);
    this.inboxAutocomplete.update(this.buildInboxCompletionSources(initialData.handoffs[0]));
    const overlay = new TaskInboxOverlayComponent(
      initialData,
      (action) => this.handleInboxAction(action),
      () => this.tui.requestRender(),
      {
        tui: this.tui,
        autocompleteProvider: this.inboxAutocomplete,
        skillNames,
        initialHistory: this.inboxReplyHistory,
        onSelectionChanged: (handoff) => {
          this.inboxAutocomplete.update(this.buildInboxCompletionSources(handoff));
        },
      },
    );
    this.openOverlay(overlay, '92%', { maxHeightPct: 88, minWidth: 64 });
    this.activeInboxOverlay = overlay;
    this.setMouseTrackingEnabled(true);
  }

  private recordInboxHistory(entry: string): void {
    const clean = entry.trim();
    if (!clean) return;
    if (this.inboxReplyHistory[this.inboxReplyHistory.length - 1] === clean) return;
    this.inboxReplyHistory.push(clean);
    if (this.inboxReplyHistory.length > 50) {
      this.inboxReplyHistory.splice(0, this.inboxReplyHistory.length - 50);
    }
  }

  private refreshOrCloseInboxOverlay(): void {
    if (!this.activeInboxOverlay) return;
    const remainingCount = this.app.notifications.getPendingCount(this.domain.slug);
    if (remainingCount === 0) {
      this.closeOverlay();
    } else {
      this.activeInboxOverlay.updateData(this.buildInboxData());
      this.inboxAutocomplete.update(
        this.buildInboxCompletionSources(this.activeInboxOverlay.getSelectedHandoff()),
      );
    }
  }

  private async handleInboxInlineCommand(
    taskCode: string,
    rawInput: string,
  ): Promise<void> {
    const trimmed = rawInput.trim();
    const overlay = this.activeInboxOverlay;
    if (!trimmed) return;
    this.recordInboxHistory(trimmed);

    if (trimmed.startsWith('!')) {
      const inject = trimmed.startsWith('!!');
      const command = (inject ? trimmed.slice(2) : trimmed.slice(1)).trim();
      if (!command) {
        overlay?.setFeedback({
          level: 'warn',
          message: '用法：!<命令>（运行本地命令）或 !!<命令>（运行并附带输出到下条回复）',
        });
        return;
      }
      if (this.permissionMode === 'readonly') {
        overlay?.setFeedback({
          level: 'warn',
          message: '当前为只读权限（permission:readonly），无法在弹窗内执行本地 shell 命令。',
        });
        return;
      }
      const targetTask = this.app.store.getTaskByRef(taskCode);
      const cwd = targetTask?.cwd ?? this.currentCwd();
      overlay?.setFeedback({ level: 'info', message: `正在运行：${command.slice(0, 60)}…` });
      try {
        const res = await this.app.workspace.runLocalShell(cwd, command);
        if (inject) {
          const snippet = res.output.slice(0, 12_000);
          this.pendingShellContext = `<local_shell_output command="${res.command}" exit_code="${res.exitCode}">\n${snippet}\n</local_shell_output>`;
        }
        const firstLine =
          res.output
            .replace(/\r\n/gu, '\n')
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.length > 0) ?? '(no output)';
        if (this.activeInboxOverlay === overlay) {
          overlay?.updateData(this.buildInboxData());
          overlay?.setFeedback({
            level: res.exitCode === 0 ? 'ok' : 'err',
            message: `${inject ? '📎已附带输出 · ' : ''}exit ${res.exitCode}: ${firstLine.slice(0, 90)}`,
          });
        }
      } catch (err) {
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'err',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    if (trimmed.startsWith(COMMAND_INVOKE_PREFIX)) {
      const spaceIdx = trimmed.indexOf(' ');
      const cmdName = (spaceIdx >= 0 ? trimmed.slice(1, spaceIdx) : trimmed.slice(1)).toLowerCase();
      const rest = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';

      if (cmdName.startsWith('tpl:')) {
        const tplName = cmdName.slice(4);
        const targetTask = this.app.store.getTaskByRef(taskCode);
        try {
          const expanded = await this.app.workspace.expandPromptTemplate(
            targetTask?.cwd ?? this.currentCwd(),
            tplName,
            rest,
          );
          await this.replyToTaskInBackground(taskCode, expanded.prompt);
          this.refreshOrCloseInboxOverlay();
        } catch (err) {
          overlay?.setFeedback({
            level: 'err',
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (cmdName === 'prompt') {
        const pSpace = rest.indexOf(' ');
        const tplName = pSpace >= 0 ? rest.slice(0, pSpace).trim() : rest;
        const tplArgs = pSpace >= 0 ? rest.slice(pSpace + 1).trim() : '';
        if (!tplName) {
          overlay?.setFeedback({ level: 'warn', message: '用法：$prompt <template> [args] 或 $tpl:<name>' });
          return;
        }
        const targetTask = this.app.store.getTaskByRef(taskCode);
        try {
          const expanded = await this.app.workspace.expandPromptTemplate(
            targetTask?.cwd ?? this.currentCwd(),
            tplName,
            tplArgs,
          );
          await this.replyToTaskInBackground(taskCode, expanded.prompt);
          this.refreshOrCloseInboxOverlay();
        } catch (err) {
          overlay?.setFeedback({
            level: 'err',
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      // Interactive pickers (`$model`, `$agent` with no args) need overlay slot
      if ((cmdName === 'model' && !rest) || (cmdName === 'agent' && !rest)) {
        if (this.busy) {
          overlay?.setFeedback({
            level: 'warn',
            message: `主会话正忙，请直接传参数（如 $${cmdName} <id>）`,
          });
          return;
        }
        this.closeOverlay();
        await this.handleSlashCommand(trimmed);
        return;
      }

      if (cmdName === 'task') {
        await this.handleInboxTaskCommand(taskCode, rest, overlay);
        return;
      }

      if (isTaskContextShorthandCommand(cmdName)) {
        this.handleInboxCurrentTaskShorthand(taskCode, cmdName, rest, overlay);
        return;
      }

      if (cmdName === 'board') {
        if (this.busy) {
          overlay?.setFeedback({
            level: 'warn',
            message: '主会话正忙，暂不能切换至 Mission Board 看板。',
          });
          return;
        }
        const lower = rest.toLowerCase();
        if (!lower) {
          this.closeOverlay();
          this.openBoardOverlay();
          return;
        }
        if (
          lower === 'tasks' ||
          lower === 'todos' ||
          lower === 'workers' ||
          lower === 'archive'
        ) {
          this.closeOverlay();
          this.openBoardOverlay(lower);
          return;
        }
        overlay?.setFeedback({
          level: 'warn',
          message: '用法：$board [tasks | todos | workers | archive]',
        });
        return;
      }

      if (
        cmdName === 'permission' ||
        cmdName === 'perm' ||
        cmdName === 'think' ||
        cmdName === 'output' ||
        cmdName === 'context' ||
        cmdName === 'model' ||
        cmdName === 'agent' ||
        cmdName === 'sidebar' ||
        cmdName === 'help'
      ) {
        const beforeCount = this.feed.getItems().length;
        await this.handleSlashCommand(trimmed);
        const added = this.feed.getItems().slice(beforeCount);
        const lastNotice = [...added].reverse().find((it) => it.kind === 'notice');
        if (this.activeInboxOverlay === overlay) {
          const tone =
            lastNotice && lastNotice.kind === 'notice' && lastNotice.tone !== 'divider'
              ? lastNotice.tone
              : 'ok';
          overlay?.setFeedback({
            level: tone,
            message:
              lastNotice && lastNotice.kind === 'notice'
                ? lastNotice.title
                : `已执行 ${trimmed}`,
          });
        }
        return;
      }

      overlay?.setFeedback({
        level: 'warn',
        message: `弹窗内暂不支持命令 $${cmdName}，敲 $ 查看当前任务的快捷处置与可用命令。`,
      });
    }
  }

  private handleInboxCurrentTaskShorthand(
    selectedTaskCode: string,
    cmdName: TaskContextShorthandName,
    rest: string,
    overlay: TaskInboxOverlayComponent | undefined,
  ): void {
    const target = this.app.store.getTaskByRef(selectedTaskCode);
    if (!target) {
      overlay?.setFeedback({ level: 'warn', message: t('tui.app.taskNotFoundCode', { code: selectedTaskCode }) });
      return;
    }

    try {
      switch (cmdName) {
        case 'archive': {
          const archived = this.archiveTaskInUi(target.code, rest || undefined);
          this.refreshOrCloseInboxOverlay();
          if (archived && this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.archivedTask', { code: archived.code, title: archived.title }),
            });
          }
          return;
        }

        case 'pause': {
          this.pauseTaskInUi(target.code, rest || undefined);
          if (this.activeInboxOverlay === overlay) {
            overlay?.updateData(this.buildInboxData());
            overlay?.setFeedback({ level: 'ok', message: t('tui.app.pausedTask', { code: target.code }) });
          }
          return;
        }

        case 'resume': {
          const parsed = parseTaskContextResumeArgs(rest);
          this.resumeTaskInUi(target.code, {
            ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
            ...(parsed.resetFailed ? { resetFailed: true } : {}),
            keepFocus: true,
          });
          this.refreshOrCloseInboxOverlay();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({ level: 'ok', message: t('tui.app.resumedTaskBg', { code: target.code }) });
          }
          return;
        }

        case 'complete': {
          const summary = stripOptionalLeadingSeparator(rest);
          const res = this.completeTaskInUi(target.code, summary, { keepFocus: true });
          this.refreshOrCloseInboxOverlay();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback(
              res.ok
                ? { level: 'ok', message: t('tui.app.completedTask', { code: res.task.code }) }
                : { level: 'err', message: res.error },
            );
          }
          return;
        }

        case 'cancel': {
          this.cancelTaskInUi(target.code, rest || 'Cancelled from Task Inbox');
          this.refreshOrCloseInboxOverlay();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({ level: 'ok', message: t('tui.app.cancelledTask', { code: target.code }) });
          }
          return;
        }

        case 'rename': {
          if (!rest) {
            overlay?.setFeedback({ level: 'warn', message: t('tui.app.renameUsage') });
            return;
          }
          const renamed = this.app.planner.renameTask(target.id, rest);
          if (this.activeTask?.id === renamed.id) {
            this.activeTask = renamed;
          }
          this.refreshUi();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.renamedTask', { code: renamed.code, title: renamed.title }),
            });
          }
          return;
        }

        case 'show': {
          this.showTaskOverviewInUi(target.id);
          this.refreshUi();
          if (this.activeInboxOverlay === overlay) {
            const archivedTag = target.archivedAt ? t('tui.app.archivedTag') : '';
            overlay?.setFeedback({
              level: 'info',
              message: t('tui.app.showTaskHint', {
                code: target.code,
                status: target.status,
                archivedTag,
                title: target.title,
              }),
            });
          }
          return;
        }

        case 'policy': {
          if (!rest) {
            overlay?.setFeedback({
              level: 'warn',
              message: t('tui.app.policyUsage'),
            });
            return;
          }
          const { patch, reason } = parseTaskPolicyArguments(rest);
          const updated = this.app.planner.updateTaskPolicy(target.id, patch, {
            ...(reason ? { reason } : {}),
            actor: 'user',
          });
          if (this.activeTask?.id === updated.id) this.activeTask = updated;
          this.refreshUi();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.policyUpdated', {
                code: updated.code,
                tier: updated.tier,
                policy: formatTaskPolicyCompact(updated.policy),
              }),
            });
          }
          return;
        }

        case 'status': {
          if (!rest) {
            overlay?.setFeedback({ level: 'warn', message: t('tui.app.statusUsage') });
            return;
          }
          const argSp = rest.indexOf(' ');
          const targetRaw = argSp >= 0 ? rest.slice(0, argSp) : rest;
          const reason = argSp >= 0 ? rest.slice(argSp + 1).trim() : undefined;
          const res = this.app.planner.transitionTask(
            target.id,
            parseTaskStatusStrict(targetRaw),
            { ...(reason ? { reason } : {}), actor: 'user' },
          );
          if (this.activeTask?.id === res.task.id) this.activeTask = res.task;
          this.refreshUi();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.statusUpdated', { code: res.task.code, status: res.task.status }),
            });
          }
          return;
        }

        case 'ack': {
          const targets = this.app.handoffs.resolveHandoffsForAction(this.domain.slug, [target.code]);
          if (targets.length === 0) {
            overlay?.setFeedback({ level: 'info', message: t('tui.app.noPendingHandoff', { code: target.code }) });
          } else {
            this.dismissHandoffsInUi(targets);
            this.refreshOrCloseInboxOverlay();
            if (this.activeInboxOverlay === overlay) {
              overlay?.setFeedback({ level: 'ok', message: t('tui.app.markedRead', { code: target.code }) });
            }
          }
          return;
        }
      }
    } catch (err) {
      overlay?.setFeedback({
        level: 'err',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleInboxTaskCommand(
    selectedTaskCode: string,
    rest: string,
    overlay: TaskInboxOverlayComponent | undefined,
  ): Promise<void> {
    if (!rest) {
      overlay?.setFeedback({
        level: 'info',
        message: t('tui.app.inboxTaskUsage', { code: selectedTaskCode }),
      });
      return;
    }

    const sp = rest.indexOf(' ');
    const sub = (sp >= 0 ? rest.slice(0, sp) : rest).toLowerCase();
    const arg = sp >= 0 ? rest.slice(sp + 1).trim() : '';

    const resolveTarget = (
      rawQuery: string,
      archived: TaskArchiveFilter = 'exclude',
    ): Task | undefined => {
      const q = rawQuery.trim();
      if (!q) return this.app.store.getTaskByRef(selectedTaskCode);
      const resolved = this.app.planner.resolveTaskQuery(q, {
        domainSlug: this.domain.slug,
        archived,
      });
      if (resolved.kind === 'exact' || resolved.kind === 'unique') return resolved.task;
      if (resolved.kind === 'ambiguous') {
        overlay?.setFeedback({
          level: 'warn',
          message: t('tui.app.ambiguousTasks', {
            codes: resolved.matches.slice(0, 4).map((m) => m.item.code).join(', '),
          }),
        });
        return undefined;
      }
      overlay?.setFeedback({
        level: 'warn',
        message: t('tui.app.taskNotFoundQuery', { query: q }),
      });
      return undefined;
    };

    try {
      if (sub === 'archive') {
        let target: Task | undefined;
        let reason: string | undefined;
        if (!arg) {
          target = this.app.store.getTaskByRef(selectedTaskCode);
        } else {
          const argSp = arg.indexOf(' ');
          const firstTok = argSp >= 0 ? arg.slice(0, argSp) : arg;
          const tail = argSp >= 0 ? arg.slice(argSp + 1).trim() : undefined;
          const exact = this.app.store.getTaskByRef(firstTok);
          if (exact) {
            target = exact;
            reason = tail || undefined;
          } else {
            target = resolveTarget(arg, 'exclude');
          }
        }
        if (!target) return;
        const archived = this.archiveTaskInUi(target.code, reason);
        this.refreshOrCloseInboxOverlay();
        if (archived && this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: t('tui.app.archivedTask', { code: archived.code, title: archived.title }),
          });
        }
        return;
      }

      if (sub === 'unarchive') {
        const target = resolveTarget(arg, 'only');
        if (!target) return;
        const restored = this.unarchiveTaskInUi(target.code);
        if (restored && this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: t('tui.app.unarchivedTask', { code: restored.code, title: restored.title }),
          });
        }
        return;
      }

      if (sub === 'archives' || sub === 'archived') {
        if (this.busy) {
          overlay?.setFeedback({
            level: 'warn',
            message: t('tui.app.busyArchiveBlocked'),
          });
          return;
        }
        this.closeOverlay();
        this.openBoardOverlay('archive');
        return;
      }

      if (
        sub === 'rm' ||
        sub === 'delete' ||
        sub === 'del' ||
        sub === 'abort' ||
        sub === 'prune' ||
        sub === 'clean'
      ) {
        overlay?.setFeedback({
          level: 'warn',
          message: t('tui.app.deleteArchiveOnly'),
        });
        return;
      }

      if (sub === 'complete') {
        if (!arg) {
          this.completeTaskInUi(selectedTaskCode, undefined, { keepFocus: true });
          this.refreshOrCloseInboxOverlay();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({ level: 'ok', message: t('tui.app.completedTask', { code: selectedTaskCode }) });
          }
          return;
        }
        const sepIdx = arg.indexOf('::');
        const head = (sepIdx >= 0 ? arg.slice(0, sepIdx) : arg).trim();
        const sepSummary = sepIdx >= 0 ? arg.slice(sepIdx + 2).trim() || undefined : undefined;
        const firstSp = head.indexOf(' ');
        const firstTok = firstSp >= 0 ? head.slice(0, firstSp) : head;
        const restAfterFirst = firstSp >= 0 ? head.slice(firstSp + 1).trim() || undefined : undefined;
        const exact = this.app.store.getTaskByRef(firstTok);
        const targetCode = exact ? exact.code : selectedTaskCode;
        const summary = exact ? (sepSummary ?? restAfterFirst) : (sepSummary ?? arg);
        this.completeTaskInUi(targetCode, summary, { keepFocus: true });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({ level: 'ok', message: t('tui.app.completedTask', { code: targetCode }) });
        }
        return;
      }

      if (sub === 'resume') {
        const sepIdx = arg.indexOf('::');
        let head = (sepIdx >= 0 ? arg.slice(0, sepIdx) : arg).trim();
        const resumePrompt = sepIdx >= 0 ? arg.slice(sepIdx + 2).trim() || undefined : undefined;
        const retryFailed = /(?:^|\s)--retry-failed(?:\s|$)/u.test(head);
        if (retryFailed) {
          head = head.replace(/(?:^|\s)--retry-failed(?:\s|$)/gu, ' ').trim();
        }
        const target = head ? resolveTarget(head, 'all') : this.app.store.getTaskByRef(selectedTaskCode);
        if (!target) return;
        this.resumeTaskInUi(target.code, {
          ...(resumePrompt ? { prompt: resumePrompt } : {}),
          ...(retryFailed ? { resetFailed: true } : {}),
          keepFocus: true,
        });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({ level: 'ok', message: t('tui.app.resumedTaskBg', { code: target.code }) });
        }
        return;
      }

      if (sub === 'pause') {
        let targetCode = selectedTaskCode;
        let reason: string | undefined;
        if (arg) {
          const argSp = arg.indexOf(' ');
          const firstTok = argSp >= 0 ? arg.slice(0, argSp) : arg;
          const tail = argSp >= 0 ? arg.slice(argSp + 1).trim() : undefined;
          const exact = this.app.store.getTaskByRef(firstTok);
          if (exact) {
            targetCode = exact.code;
            reason = tail || undefined;
          } else {
            reason = arg;
          }
        }
        this.pauseTaskInUi(targetCode, reason);
        if (this.activeInboxOverlay === overlay) {
          overlay?.updateData(this.buildInboxData());
          overlay?.setFeedback({ level: 'ok', message: t('tui.app.pausedTask', { code: targetCode }) });
        }
        return;
      }

      if (sub === 'cancel') {
        let target: Task | undefined = this.app.store.getTaskByRef(selectedTaskCode);
        let reason: string | undefined;
        if (arg) {
          const argSp = arg.indexOf(' ');
          const firstTok = argSp >= 0 ? arg.slice(0, argSp) : arg;
          const tail = argSp >= 0 ? arg.slice(argSp + 1).trim() : undefined;
          const exact = this.app.store.getTaskByRef(firstTok);
          if (exact) {
            target = exact;
            reason = tail || undefined;
          } else {
            reason = arg;
          }
        }
        if (!target) return;
        this.cancelTaskInUi(target.code, reason ?? 'Cancelled from Task Inbox');
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({ level: 'ok', message: `已取消任务 ${target.code}` });
        }
        return;
      }

      if (sub === 'rename') {
        if (!arg) {
          overlay?.setFeedback({ level: 'warn', message: '用法：$task rename [code] <新标题>' });
          return;
        }
        const argSp = arg.indexOf(' ');
        const firstTok = argSp >= 0 ? arg.slice(0, argSp) : arg;
        const restTitle = argSp >= 0 ? arg.slice(argSp + 1).trim() : '';
        const exact = restTitle ? this.app.store.getTaskByRef(firstTok) : undefined;
        const targetCode = exact ? exact.code : selectedTaskCode;
        const nextTitle = exact ? restTitle : arg;
        const renamed = this.app.planner.renameTask(targetCode, nextTitle);
        if (this.activeTask?.id === renamed.id) {
          this.activeTask = renamed;
        }
        this.refreshUi();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: `已重命名 ${renamed.code} → ${renamed.title}`,
          });
        }
        return;
      }

      if (sub === 'reply') {
        if (!arg) {
          overlay?.setFeedback({ level: 'warn', message: '用法：$task reply [code] <回复内容>' });
          return;
        }
        const sepIdx = arg.indexOf('::');
        let targetCode = selectedTaskCode;
        let prompt = arg;
        if (sepIdx >= 0) {
          const head = arg.slice(0, sepIdx).trim();
          const tail = arg.slice(sepIdx + 2).trim();
          if (head) {
            const resolved = resolveTarget(head, 'all');
            if (!resolved) return;
            targetCode = resolved.code;
          }
          prompt = tail;
        } else {
          const argSp = arg.indexOf(' ');
          const firstTok = argSp >= 0 ? arg.slice(0, argSp) : arg;
          const tail = argSp >= 0 ? arg.slice(argSp + 1).trim() : '';
          const exact = tail ? this.app.store.getTaskByRef(firstTok) : undefined;
          if (exact) {
            targetCode = exact.code;
            prompt = tail;
          }
        }
        if (!prompt) {
          overlay?.setFeedback({ level: 'warn', message: '用法：$task reply [code] <回复内容>' });
          return;
        }
        await this.replyToTaskInBackground(targetCode, prompt);
        this.refreshOrCloseInboxOverlay();
        return;
      }

      if (sub === 'show') {
        const target = arg ? resolveTarget(arg, 'all') : this.app.store.getTaskByRef(selectedTaskCode);
        if (!target) return;
        this.showTaskOverviewInUi(target.id);
        this.refreshUi();
        if (this.activeInboxOverlay === overlay) {
          const archivedTag = target.archivedAt ? ' · 已归档' : '';
          overlay?.setFeedback({
            level: 'info',
            message: `${target.code} [${target.status}${archivedTag}] ${target.title}（按 Ctrl+O 查看完整上下文）`,
          });
        }
        return;
      }

      if (sub === 'policy') {
        const target = this.app.store.getTaskByRef(selectedTaskCode);
        if (!target || !arg) {
          overlay?.setFeedback({
            level: 'warn',
            message: '用法：$task policy <simple|medium|complex|plan=...|exec=...|verify=...>',
          });
          return;
        }
        const { patch, reason } = parseTaskPolicyArguments(arg);
        const updated = this.app.planner.updateTaskPolicy(target.id, patch, {
          ...(reason ? { reason } : {}),
          actor: 'user',
        });
        if (this.activeTask?.id === updated.id) this.activeTask = updated;
        this.refreshUi();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: `已更新 ${updated.code} 策略 → ${updated.tier} (${formatTaskPolicyCompact(updated.policy)})`,
          });
        }
        return;
      }

      if (sub === 'status' || sub === 'transition') {
        const target = this.app.store.getTaskByRef(selectedTaskCode);
        if (!target || !arg) {
          overlay?.setFeedback({ level: 'warn', message: '用法：$task status <nextStatus> [reason]' });
          return;
        }
        const argSp = arg.indexOf(' ');
        const targetRaw = argSp >= 0 ? arg.slice(0, argSp) : arg;
        const reason = argSp >= 0 ? arg.slice(argSp + 1).trim() : undefined;
        const res = this.app.planner.transitionTask(
          target.id,
          parseTaskStatusStrict(targetRaw),
          { ...(reason ? { reason } : {}), actor: 'user' },
        );
        if (this.activeTask?.id === res.task.id) this.activeTask = res.task;
        this.refreshUi();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: `${res.task.code} 状态 → ${res.task.status}`,
          });
        }
        return;
      }

      if (sub === 'ack') {
        const refs = arg ? arg.split(/[\s,]+/u).filter(Boolean) : [selectedTaskCode];
        const targets = this.app.handoffs.resolveHandoffsForAction(
          this.domain.slug,
          refs.some((r) => r.toLowerCase() === 'all') ? undefined : refs,
        );
        if (targets.length === 0) {
          overlay?.setFeedback({ level: 'info', message: '没有可标记已读的待处置汇报。' });
        } else {
          this.dismissHandoffsInUi(targets);
          this.refreshOrCloseInboxOverlay();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: `已标记已读：${targets.map((h) => h.taskCode).join(', ')}`,
            });
          }
        }
        return;
      }

      if (sub === 'use' || sub === 'open') {
        if (this.busy) {
          overlay?.setFeedback({
            level: 'warn',
            message: '主会话正忙，暂不能切离当前视图；可先按 Ctrl+O 在弹窗内查看完整任务上下文。',
          });
          return;
        }
        const target = arg ? resolveTarget(arg, 'exclude') : this.app.store.getTaskByRef(selectedTaskCode);
        if (!target) return;
        this.closeOverlay();
        this.selectEntity({ kind: 'task', id: target.code });
        return;
      }

      if (sub === 'digest') {
        this.closeOverlay();
        await this.handleSlashCommand(arg ? `$digest ${arg}` : `$digest ${selectedTaskCode}`);
        return;
      }

      if (sub === 'list' || sub === 'auto') {
        const beforeCount = this.feed.getItems().length;
        await this.handleSlashCommand(`$task ${rest}`);
        const added = this.feed.getItems().slice(beforeCount);
        const lastNotice = [...added].reverse().find((it) => it.kind === 'notice');
        if (this.activeInboxOverlay === overlay) {
          const tone =
            lastNotice && lastNotice.kind === 'notice' && lastNotice.tone !== 'divider'
              ? lastNotice.tone
              : 'ok';
          overlay?.setFeedback({
            level: tone,
            message:
              lastNotice && lastNotice.kind === 'notice'
                ? lastNotice.title
                : `已执行 $task ${rest}`,
          });
        }
        return;
      }

      overlay?.setFeedback({
        level: 'warn',
        message: `处置页暂不支持 $task ${sub}；可用：archive / rename / complete / resume / pause / cancel / show / policy / status / ack / use / archives`,
      });
    } catch (err) {
      if (this.activeInboxOverlay === overlay) {
        overlay?.setFeedback({
          level: 'err',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private resolveSessionIdFromInboxRef(handoffId: string, taskCode: string): string | undefined {
    const all = this.app.notifications.listAllPendingAsHandoffViews({
      domainSlug: this.domain.slug,
    });
    const matched =
      all.find((h) => h.id === handoffId) ??
      all.find((h) => h.taskCode.toLowerCase() === taskCode.toLowerCase());
    if (!matched || !isSessionNoticeHandoff(matched)) return undefined;
    return extractSessionIdFromHandoff(matched);
  }

  private async replyToSessionInBackground(sessionId: string, prompt: string): Promise<void> {
    const clean = prompt.trim();
    if (!clean) return;
    const target = this.app.store.getSession(sessionId);
    if (!target) {
      this.feed.addNotice('err', `Session '${sessionId}' not found.`);
      this.refreshUi();
      return;
    }
    this.app.notifications.dismissForSession(target.id);
    const agentMode: AgentMode =
      target.kind === 'sage' ? 'sage' : target.kind === 'orchestrator' ? 'orchestrator' : 'chat';
    const activeInfo = this.resolveActiveBindingInfo();
    const handle = this.app.sessionRunner.dispatchTurn({
      sessionId: target.id,
      input: clean,
      displayInput: clean,
      agentMode,
      ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
      agentLabel: activeInfo.label,
      permissionMode: this.permissionMode,
      reasoningEffort: this.reasoningEffort,
      outputMode: this.outputMode,
      injectWorkspaceContext: this.injectWorkspaceContext,
      processControl: this.buildProcessControlPort(),
      isFocusedSession: () =>
        !this.activeTask && !this.attachedSubtask && this.activeFeedSessionId === target.id,
      ...(activeInfo.harnessKind === 'acp' ? { mcpProvider: this.buildSessionMcpProvider() } : {}),
      onAskPermission: this.createPermissionPrompt({
        sessionId: target.id,
        sessionKind: target.kind,
        sessionTitle: target.title,
      }),
    });
    const tag = formatSessionKindTag(target.kind);
    if (!this.activeTask && !this.attachedSubtask && this.activeFeedSessionId === target.id) {
      const liveView = this.app.sessionRunner.getLiveView(target.id);
      if (liveView && !handle.queuedFollowUp) {
        this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode(), {
          forceUserMessage: true,
        });
      }
    } else {
      this.feed.addNotice(
        'ok',
        `已向 [${tag}] ${sanitizeInlineText(target.title)} 发送回复`,
        handle.queuedFollowUp
          ? `已排入该会话队列 #${handle.queuePosition}。`
          : '正在后台运行，完成后将通过全局通知提醒（可随时在右侧栏或 Ctrl+N 查看）。',
        { transient: true },
      );
    }
    this.syncWorkingIndicators();
    this.refreshUi();
  }

  private handleInboxAction(action: TaskInboxAction): void {
    switch (action.type) {
      case 'close':
        this.closeOverlay();
        return;

      case 'digest_one':
        this.closeOverlay();
        void this.digestHandoffsInMainSession([action.handoffId]);
        return;

      case 'digest_all':
        this.closeOverlay();
        void this.digestHandoffsInMainSession('all');
        return;

      case 'complete_task': {
        const overlay = this.activeInboxOverlay;
        const res = this.completeTaskInUi(action.taskCode, action.summary, { keepFocus: true });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback(
            res.ok
              ? { level: 'ok', message: `已完成任务 ${res.task.code}` }
              : { level: 'err', message: res.error },
          );
        }
        return;
      }

      case 'archive_task': {
        const overlay = this.activeInboxOverlay;
        const archived = this.archiveTaskInUi(action.taskCode, action.reason);
        this.refreshOrCloseInboxOverlay();
        if (archived && this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: `已归档 ${archived.code}: ${archived.title}`,
          });
        }
        return;
      }

      case 'reply_task': {
        const overlay = this.activeInboxOverlay;
        this.recordInboxHistory(action.prompt);
        const targetSessionId = this.resolveSessionIdFromInboxRef(action.handoffId, action.taskCode);
        if (targetSessionId) {
          void this.replyToSessionInBackground(targetSessionId, action.prompt);
        } else {
          void this.replyToTaskInBackground(action.taskCode, action.prompt, {
            ...(action.actionId ? { actionId: action.actionId } : {}),
            ...(action.actionLabel ? { actionLabel: action.actionLabel } : {}),
            source: 'inbox',
          });
        }
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          const choiceLabel =
            action.actionId && action.actionLabel
              ? `[${action.actionId}] ${action.actionLabel}`
              : action.actionLabel;
          overlay?.setFeedback({
            level: 'ok',
            message: choiceLabel
              ? `已选择处置 ${choiceLabel} → ${action.taskCode}`
              : `已发送回复 → ${action.taskCode}`,
          });
        }
        return;
      }

      case 'resume_task': {
        const overlay = this.activeInboxOverlay;
        this.resumeTaskInUi(action.taskCode, {
          ...(action.prompt ? { prompt: action.prompt } : {}),
          ...(action.resetFailed ? { resetFailed: true } : {}),
          keepFocus: true,
        });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({ level: 'ok', message: `已在后台继续 ${action.taskCode}` });
        }
        return;
      }

      case 'inspect_task': {
        const targetSessionId = this.resolveSessionIdFromInboxRef(action.handoffId, action.taskCode);
        if (this.busy) {
          this.activeInboxOverlay?.setFeedback({
            level: 'warn',
            message: '当前同步操作执行中，暂不能切换视图；可先按 Ctrl+O 在弹窗内查看上下文。',
          });
          return;
        }
        this.closeOverlay();
        if (targetSessionId) {
          this.selectEntity({ kind: 'session', id: targetSessionId });
        } else {
          this.selectEntity({ kind: 'task', id: action.taskCode });
        }
        return;
      }

      case 'dismiss_one': {
        const overlay = this.activeInboxOverlay;
        const targetSessionId = this.resolveSessionIdFromInboxRef(action.handoffId, action.taskCode);
        if (targetSessionId) {
          this.app.notifications.dismissForSession(targetSessionId);
          this.refreshUi();
        } else {
          const matched =
            this.app.handoffs
              .listPending(this.domain.slug)
              .find((h) => h.id === action.handoffId) ??
            this.app.handoffs.resolveHandoffsForAction(this.domain.slug, [action.taskCode])[0];
          if (matched) {
            this.dismissHandoffsInUi([matched]);
          } else {
            this.app.handoffs.markDismissed([action.handoffId], this.domain.slug);
            this.refreshUi();
          }
        }
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({ level: 'ok', message: `已标记已读：${action.taskCode}` });
        }
        return;
      }

      case 'cancel_task': {
        const overlay = this.activeInboxOverlay;
        this.cancelTaskInUi(action.taskCode, action.reason ?? 'Cancelled from Task Inbox');
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({ level: 'ok', message: `已取消任务 ${action.taskCode}` });
        }
        return;
      }

      case 'run_command': {
        void this.handleInboxInlineCommand(action.taskCode, action.rawInput);
        return;
      }
    }
  }

  private executeMultiReplyQuickActionsInUi(
    handoff: TaskHandoffView,
    actions: readonly TaskQuickAction[],
    extraNote?: string,
  ): void {
    const composed = composeQuickReplySubmission(actions, extraNote);
    if (!composed) return;
    const sessionId = extractSessionIdFromHandoff(handoff);
    if (sessionId) {
      void this.replyToSessionInBackground(sessionId, composed.prompt);
      return;
    }
    void this.replyToTaskInBackground(handoff.taskCode, composed.prompt, {
      actionId: composed.actionId,
      actionLabel: composed.actionLabel,
      source: 'do',
    });
  }

  private executeQuickActionInUi(
    handoff: TaskHandoffView,
    action: TaskQuickAction,
    options?: { readonly summaryOverride?: string },
  ): void {
    const sessionId = extractSessionIdFromHandoff(handoff);
    switch (action.kind) {
      case 'reply': {
        const composed = composeQuickReplySubmission([action], options?.summaryOverride);
        if (!composed) return;
        if (sessionId) {
          void this.replyToSessionInBackground(sessionId, composed.prompt);
          return;
        }
        void this.replyToTaskInBackground(handoff.taskCode, composed.prompt, {
          actionId: composed.actionId,
          actionLabel: composed.actionLabel,
          source: 'do',
        });
        return;
      }
      case 'complete':
        this.completeTaskInUi(handoff.taskCode, options?.summaryOverride, { keepFocus: true });
        return;
      case 'archive':
        this.archiveTaskInUi(handoff.taskCode, options?.summaryOverride);
        return;
      case 'resume':
        this.resumeTaskInUi(handoff.taskCode, { keepFocus: true });
        return;
      case 'inspect':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            `Cannot enter ${handoff.taskCode} while current synchronous command is running`,
            'Press Ctrl+N then Ctrl+O to inspect full context inline.',
          );
          this.refreshUi();
          return;
        }
        if (sessionId) {
          this.selectEntity({ kind: 'session', id: sessionId });
        } else {
          this.selectEntity({ kind: 'task', id: handoff.taskCode });
        }
        return;
      case 'dismiss':
        if (sessionId) {
          this.app.notifications.dismissForSession(sessionId);
          this.feed.addNotice('ok', `已标记会话通知为已读：${handoff.taskCode} (${handoff.taskTitle})`, undefined, {
            transient: true,
          });
          this.refreshUi();
        } else {
          this.dismissHandoffsInUi([handoff]);
        }
        return;
      case 'cancel':
        this.cancelTaskInUi(handoff.taskCode, 'Cancelled via $do');
        return;
    }
  }

  private openQuickDispositionPicker(handoffs: readonly TaskHandoffView[]): void {
    const items: PickerItem<{
      readonly handoff: TaskHandoffView;
      readonly action: TaskQuickAction;
    }>[] = [];
    for (const h of handoffs) {
      const actions = resolveEffectiveQuickActions(h);
      for (const action of actions) {
        items.push({
          id: `${h.id}:${action.id}`,
          group: h.taskCode,
          label: `${action.id}  ${action.label}`,
          description: action.description
            ? `${action.description} · ${h.taskTitle}`
            : h.taskTitle,
          ...(action.recommended ? { badge: '推荐' } : {}),
          value: { handoff: h, action },
        });
      }
    }
    const modal = new FuzzyPickerModal(
      'Quick Dispose Pending Tasks ($do)',
      items,
      (picked) => {
        this.closeOverlay();
        this.executeQuickActionInUi(picked.value.handoff, picked.value.action);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      `${handoffs.length} pending task(s) · Tab/Space 多选 · Enter 执行`,
      undefined,
      undefined,
      undefined,
      {
        canToggle: (item) => item.value.action.kind === 'reply',
        getIncompatibleReason: (candidate, selected) => {
          const first = selected[0];
          if (first && first.value.handoff.id !== candidate.value.handoff.id) {
            return `多选仅支持同一任务（当前已选 ${first.value.handoff.taskCode}），请先提交或按 Backspace 清空。`;
          }
          return undefined;
        },
        onSubmitMultiple: (pickedItems) => {
          this.closeOverlay();
          const first = pickedItems[0];
          if (!first) return;
          this.executeMultiReplyQuickActionsInUi(
            first.value.handoff,
            pickedItems.map((p) => p.value.action),
          );
        },
      },
    );
    this.openOverlay(modal, '84%');
  }

  private async handleQuickDoCommand(rest: string): Promise<void> {
    const pending = this.app.notifications.listAllPendingAsHandoffViews({
      domainSlug: this.domain.slug,
    });
    if (pending.length === 0) {
      this.feed.addNotice(
        'info',
        '当前没有待处置的通知或任务汇报。',
        '后台任务或其他运行中会话结束后会汇入全局通知，届时可直接使用 $do 或按 Ctrl+N 处理。',
      );
      this.refreshUi();
      return;
    }

    if (!rest) {
      this.openQuickDispositionPicker(pending);
      return;
    }

    const spaceIdx = rest.indexOf(' ');
    const first = (spaceIdx >= 0 ? rest.slice(0, spaceIdx) : rest).trim();
    const tail = spaceIdx >= 0 ? rest.slice(spaceIdx + 1).trim() : '';

    // Check if first token matches a pending task code (e.g. `$do P-2 1` / `$do P-2 1,2` / `$do P-2 done`)
    const matchedHandoff = pending.find(
      (h) => h.taskCode.toLowerCase() === first.toLowerCase(),
    );

    if (matchedHandoff) {
      const actions = resolveEffectiveQuickActions(matchedHandoff);
      if (!tail) {
        this.openQuickDispositionPicker([matchedHandoff]);
        return;
      }
      const parsed = parseQuickActionSelectionSpec(actions, tail);
      if (parsed.kind === 'multi_reply') {
        this.executeMultiReplyQuickActionsInUi(matchedHandoff, parsed.actions, parsed.extraNote);
        return;
      }
      if (parsed.kind === 'single') {
        this.executeQuickActionInUi(matchedHandoff, parsed.action, {
          ...(parsed.rest ? { summaryOverride: parsed.rest } : {}),
        });
        return;
      }
      if (parsed.kind === 'error') {
        this.feed.addNotice(
          'warn',
          parsed.message,
          `可用：${formatQuickActionsCompact(actions)}；或使用 $do ${matchedHandoff.taskCode} <回复内容>`,
        );
        this.refreshUi();
        return;
      }
      // Freeform text after task/session code (e.g. `$do P-2 先不推，改下文案`) -> direct background reply
      const sessionId = extractSessionIdFromHandoff(matchedHandoff);
      if (sessionId) {
        await this.replyToSessionInBackground(sessionId, tail);
      } else {
        await this.replyToTaskInBackground(matchedHandoff.taskCode, tail, { source: 'do' });
      }
      return;
    }

    // Shorthand without task code when exactly 1 pending task exists (e.g. `$do 1`, `$do 1,2`, `$do done`)
    if (pending.length === 1) {
      const only = pending[0]!;
      const actions = resolveEffectiveQuickActions(only);
      const parsed = parseQuickActionSelectionSpec(actions, rest);
      if (parsed.kind === 'multi_reply') {
        this.executeMultiReplyQuickActionsInUi(only, parsed.actions, parsed.extraNote);
        return;
      }
      if (parsed.kind === 'single') {
        this.executeQuickActionInUi(only, parsed.action, {
          ...(parsed.rest ? { summaryOverride: parsed.rest } : {}),
        });
        return;
      }
      if (parsed.kind === 'error') {
        this.feed.addNotice(
          'warn',
          parsed.message,
          `可用：${formatQuickActionsCompact(actions)}；或使用 $do ${only.taskCode} <回复内容>`,
        );
        this.refreshUi();
        return;
      }
      // Keep explicit safety: warn with available actions
      this.feed.addNotice(
        'warn',
        `未识别的快捷处置 '${first}'（当前待处置：${only.taskCode}）`,
        `可用：${formatQuickActionsCompact(actions)}；或使用 $do ${only.taskCode} <回复内容>`,
      );
      this.refreshUi();
      return;
    }

    const codes = pending.map((h) => h.taskCode).join(', ');
    this.feed.addNotice(
      'warn',
      `当前有 ${pending.length} 条待处置任务（${codes}），请指定任务编号`,
      `示例：$do ${pending[0]!.taskCode} ${resolveEffectiveQuickActions(pending[0]!)[0]?.id ?? 'done'}，或直接输入 $do 打开快捷选择器。`,
    );
    this.refreshUi();
  }

  private completeTaskInUi(
    taskRef: string,
    verificationSummary?: string,
    options?: { readonly keepFocus?: boolean },
  ): { readonly ok: true; readonly task: Task } | { readonly ok: false; readonly error: string } {
    try {
      const completed = this.app.handoffs.completeTaskFromMain(taskRef, {
        ...(verificationSummary ? { verificationSummary } : {}),
        actor: 'user',
      });
      if (this.activeTask?.id === completed.id) {
        this.activeTask = completed;
      }
      const inCompletedTask = !options?.keepFocus && this.activeTask?.id === completed.id;
      const baseBody = completed.verificationSummary?.trim() || '已选择处置：验收完成';
      const taskBody = inCompletedTask
        ? [baseBody, 'Press Ctrl+X to return to Main Session.'].join('\n')
        : baseBody;
      this.recordTaskDispositionNotice(
        completed,
        'ok',
        `Completed task ${completed.code}: ${completed.title}`,
        baseBody,
        { taskWindowBody: taskBody },
      );
      this.refreshUi();
      return { ok: true, task: completed };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.feed.addNotice('err', message);
      this.refreshUi();
      return { ok: false, error: message };
    }
  }

  private async replyToTaskInBackground(
    taskRef: string,
    prompt: string,
    disposition?: {
      readonly actionId?: string;
      readonly actionLabel?: string;
      readonly source?: 'inbox' | 'do' | 'reply';
    },
  ): Promise<void> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      this.feed.addNotice('warn', 'Usage: $task reply <code|query> <follow-up prompt>');
      this.refreshUi();
      return;
    }
    try {
      const target = this.app.planner.getTask(taskRef);
      this.app.handoffs.dismissForTask(target.id);
      await this.dispatchTaskInBackground(cleanPrompt, {
        taskRef: target.id,
        cwd: target.cwd,
        autoCreated: false,
        disposition: disposition ?? { source: 'reply' },
      });
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  async digestHandoffsInMainSession(
    target: 'all' | readonly string[],
    options?: { readonly userNote?: string; readonly autoSummary?: boolean },
  ): Promise<void> {
    if (this.busy) {
      if (options?.autoSummary) {
        // Deferred automatically once current busy turn completes via `setBusy(false)`.
        return;
      }
      const targetSpec = target === 'all' ? 'all' : target.join(' ');
      const cmd = options?.userNote?.trim()
        ? `$digest ${targetSpec} :: ${options.userNote.trim()}`
        : `$digest ${targetSpec}`;
      this.queuedInputs.push(cmd);
      this.feed.addNotice(
        'info',
        'Main session is busy — queued digest to run automatically after current turn.',
      );
      this.refreshUi();
      return;
    }

    let handoffs: TaskHandoffView[];
    try {
      handoffs = this.app.handoffs.resolveHandoffsForAction(
        this.domain.slug,
        target === 'all' ? undefined : target,
        { includeNonPendingForExplicitRef: target !== 'all' },
      );
    } catch (err) {
      if (!options?.autoSummary) {
        this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        this.refreshUi();
      }
      return;
    }

    if (handoffs.length === 0) {
      if (!options?.autoSummary) {
        this.feed.addNotice(
          'info',
          '当前没有待消化的后台任务汇报。',
          '后台任务单轮或全任务结束后，人话简报会自动汇入收件箱（Ctrl+N）。',
        );
        this.refreshUi();
      }
      return;
    }

    if (this.activeTask || this.attachedSubtask || !this.isTaskDeckMode()) {
      if (options?.autoSummary) return;
      const targetDeck: ConversationMode =
        this.taskReturnMode === 'sage' || this.conversationMode === 'sage' ? 'sage' : 'orchestrator';
      this.returnToMainSession({ silent: true, forceMode: targetDeck });
    }

    const packet = this.app.handoffs.buildMainSessionDigestPrompt(handoffs, options);
    await this.sendChatTurn(packet.input, {
      displayInput: packet.displayInput,
      digestHandoffIds: handoffs.map((h) => h.id),
      taskRefs: handoffs.map((h) => ({ code: h.taskCode, title: h.taskTitle })),
      ...(options?.userNote?.trim()
        ? { skillScanText: options.userNote.trim() }
        : { skipSkillDetection: true }),
      ...(options?.autoSummary ? { autoSummary: true } : {}),
      disableAutoTaskCreate: true,
    });
  }

  // ---- Mode Switcher, Board Overlay & Live Process Control ----

  private isTaskWriteGatedById(taskId: string | undefined): boolean {
    if (!taskId) return false;
    const liveTask = this.app.store.getTaskById(taskId);
    if (!liveTask) return false;
    const plan = this.app.store.getTaskPlan(liveTask.id, liveTask.activePlanVersion ?? undefined);
    return isTaskWorkspaceWriteGated(liveTask, {
      hasApprovedPlan: plan?.status === 'approved',
    });
  }

  private async ensureIpcServer(): Promise<OrcIpcServer> {
    if (this.ipcServer?.url) return this.ipcServer;
    if (this.ipcServerStartPromise) return this.ipcServerStartPromise;

    const startPromise = (async (): Promise<OrcIpcServer> => {
      if (!this.ipcServer) {
        const resolveScopedPrompt = (scope?: IpcContextScope): InteractivePermissionPrompt => {
          if (scope?.taskId || scope?.taskCode) {
            const scopedTask = scope.taskId
              ? this.app.store.getTaskById(scope.taskId)
              : this.app.store.getTaskByRef(scope.taskCode!);
            if (scopedTask) {
              return this.createPermissionPrompt({
                taskId: scopedTask.id,
                taskCode: scopedTask.code,
                taskTitle: scopedTask.title,
              });
            }
          }
          if (scope?.sessionId) {
            const scopedSession = this.app.store.getSession(scope.sessionId);
            if (scopedSession) {
              return this.createPermissionPrompt({
                sessionId: scopedSession.id,
                sessionKind: scopedSession.kind,
                sessionTitle: scopedSession.title,
              });
            }
          }
          return this.createPermissionPrompt(this.currentApprovalSourceMeta());
        };

        this.ipcServer = new OrcIpcServer({
          registry: this.app.plugins,
          getContext: (scope?: IpcContextScope) => {
            if (scope?.taskId || scope?.taskCode) {
              const scopedTask = scope.taskId
                ? this.app.store.getTaskById(scope.taskId)
                : this.app.store.getTaskByRef(scope.taskCode!);
              if (scopedTask) {
                const scopedDomain =
                  this.app.store.getDomainById(scopedTask.domainId) ?? this.domain;
                const baseCtrl = this.buildProcessControlPort();
                const bgProcessControl: OrcProcessControlPort = {
                  ...baseCtrl,
                  selectTask: () => this.refreshUi(),
                  switchMode: () => this.refreshUi(),
                };
                return {
                  mode: scopedTask.policy.workflow === 'sage' ? 'sage' : 'orchestrator',
                  domainId: scopedDomain.id,
                  domainSlug: scopedDomain.slug,
                  sessionId: scope.sessionId ?? scopedTask.orchestratorSessionId,
                  taskId: scopedTask.id,
                  taskCode: scopedTask.code,
                  cwd: scopedTask.cwd,
                  permissionMode: scopedTask.permissionMode ?? this.permissionMode,
                  outputMode: this.outputMode,
                  processControl: bgProcessControl,
                  onAskPermission: resolveScopedPrompt(scope),
                };
              }
            }
            // Per-session isolation for concurrent Chat / Orchestrator / Sage sessions:
            // resolve true domain, mode, and cwd from the stored session so switching views
            // in the foreground never contaminates a background session's MCP calls.
            if (scope?.sessionId) {
              const scopedSession = this.app.store.getSession(scope.sessionId);
              if (scopedSession) {
                const scopedDomain =
                  this.app.store.getDomainById(scopedSession.domainId) ?? this.domain;
                const scopedMode: AgentMode =
                  scopedSession.kind === 'sage'
                    ? 'sage'
                    : scopedSession.kind === 'orchestrator' ||
                        scopedSession.kind === 'task_orchestrator'
                      ? 'orchestrator'
                      : scopedSession.kind === 'subtask'
                        ? 'subtask'
                        : 'chat';
                const isFocused =
                  !this.activeTask &&
                  !this.attachedSubtask &&
                  this.activeFeedSessionId === scopedSession.id;
                const baseCtrl = this.buildProcessControlPort();
                const sessionCtrl: OrcProcessControlPort = isFocused
                  ? baseCtrl
                  : {
                      ...baseCtrl,
                      selectTask: () => this.refreshUi(),
                      switchMode: () => this.refreshUi(),
                    };
                return {
                  mode: scopedMode,
                  domainId: scopedDomain.id,
                  domainSlug: scopedDomain.slug,
                  sessionId: scopedSession.id,
                  cwd: scopedSession.cwd,
                  permissionMode: scopedSession.binding?.permissionMode ?? this.permissionMode,
                  outputMode: this.outputMode,
                  ...(scopedMode === 'orchestrator' || scopedMode === 'sage'
                    ? { mainDeckNonBlocking: true }
                    : {}),
                  processControl: sessionCtrl,
                  onAskPermission: resolveScopedPrompt(scope),
                };
              }
            }
            return {
              mode: this.currentAgentMode(),
              domainId: this.domain.id,
              domainSlug: this.domain.slug,
              sessionId: scope?.sessionId ?? this.currentSessionId(),
              ...(this.activeTask
                ? { taskId: this.activeTask.id, taskCode: this.activeTask.code }
                : this.isTaskDeckMode() && !this.attachedSubtask
                  ? { mainDeckNonBlocking: true }
                  : {}),
              ...(this.attachedSubtask ? { subtaskKey: this.attachedSubtask.key } : {}),
              cwd: this.currentCwd(),
              permissionMode: this.permissionMode,
              outputMode: this.outputMode,
              processControl: this.buildProcessControlPort(),
              onAskPermission: resolveScopedPrompt(scope),
            };
          },
          onAskPermission: (scope?: IpcContextScope) => resolveScopedPrompt(scope),
          isWorkspaceReadOnly: (scope?: IpcContextScope) => {
            const targetId =
              scope?.taskId ??
              (scope?.taskCode ? this.app.store.getTaskByRef(scope.taskCode)?.id : undefined) ??
              this.activeTask?.id;
            return this.isTaskWriteGatedById(targetId);
          },
          getDangerGuard: () => this.app.getUiPreferences().dangerGuard,
        });
      }
      const server = this.ipcServer;
      if (!server.url) {
        await server.start();
      }
      if (this.closed) {
        this.ipcClosePromise = server.close().catch(() => {});
        if (this.ipcServer === server) this.ipcServer = undefined;
      }
      return server;
    })();

    this.ipcServerStartPromise = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.ipcServerStartPromise === startPromise) {
        this.ipcServerStartPromise = undefined;
      }
    }
  }

  private buildProcessControlPort(): OrcProcessControlPort {
    return {
      getState: (): LiveOrcStateSnapshot => {
        const todoScope = this.currentTodoScope();
        const todoSnap = this.app.todos.getTree(todoScope.scopeType, todoScope.scopeId);
        const activeTaskSubs = this.activeTask
          ? this.app.orchestrator.listSubtasks(this.activeTask.id)
          : [];
        const latestChk = this.activeTask
          ? this.app.checkpoints.getLatest(this.activeTask.id)
          : undefined;
        return {
          workMode: this.activeBoardOverlay ? 'board' : this.conversationMode,
          conversationMode: this.conversationMode,
          ...(this.activeBoardOverlay ? { boardTab: this.activeBoardOverlay.getActiveTab() } : {}),
          domain: {
            id: this.domain.id,
            slug: this.domain.slug,
            name: this.domain.name,
            cwd: this.currentCwd(),
          },
          domains: this.app.domains.list().map((d) => ({
            slug: d.slug,
            name: d.name,
            isActive: d.slug === this.domain.slug,
          })),
          sessionId: this.currentSessionId(),
          sessionTitle: this.currentSession().title,
          ...(this.activeTask
            ? {
                activeTask: {
                  id: this.activeTask.id,
                  code: this.activeTask.code,
                  title: this.activeTask.title,
                  status: this.activeTask.status,
                  tier: this.activeTask.tier,
                  policy: this.activeTask.policy,
                  ...(this.activeTask.permissionMode
                    ? { permissionMode: this.activeTask.permissionMode }
                    : {}),
                  autoCreated: this.activeTask.autoCreated,
                  allowedNextStatuses: this.app.planner.getAllowedNextStatuses(this.activeTask.id),
                  activePlanVersion: this.activeTask.activePlanVersion,
                  subtaskCount: activeTaskSubs.length,
                  completedSubtaskCount: activeTaskSubs.filter(
                    (s) => s.status === 'completed' || s.status === 'skipped',
                  ).length,
                  ...(latestChk
                    ? {
                        latestCheckpointVersion: latestChk.version,
                        latestCheckpointStage: latestChk.stage,
                        nextAction: latestChk.nextAction,
                      }
                    : {}),
                },
              }
            : {}),
          ...(this.attachedSubtask ? { attachedSubtaskKey: this.attachedSubtask.key } : {}),
          activeAgentLabel: this.resolveActiveAgentLabel(),
          permissionMode: this.permissionMode,
          reasoningEffort: this.reasoningEffort,
          outputMode: this.outputMode,
          language: this.app.getUiPreferences().language,
          effectiveLocale: getActiveLocale(),
          todosSummary: {
            scopeType: todoScope.scopeType,
            scopeId: todoScope.scopeId,
            total: todoSnap.summary.total,
            completed: todoSnap.summary.completed,
            inProgress: todoSnap.summary.inProgress,
          },
        };
      },
      isReadOnlyCommand: (cmd: string) => isReadOnlyOrcSlashCommand(cmd),
      executeCommand: async (command: string): Promise<OrcCommandExecutionResult> => {
        const beforeCount = this.feed.getItems().length;
        const normalized = normalizeOrcCommand(command);
        await this.handleSlashCommand(normalized);
        const items = this.feed.getItems().slice(beforeCount);
        const noticeTexts = items
          .filter((i): i is Extract<typeof i, { kind: 'notice' }> => i.kind === 'notice')
          .map((n) => (n.body ? `${n.title}\n${n.body}` : n.title));
        const hasErr = items.some((i) => i.kind === 'notice' && i.tone === 'err');
        return {
          ok: !hasErr,
          output: noticeTexts.join('\n') || `Executed ${command}`,
          stateChanged: true,
        };
      },
      selectTask: (taskRef: string | null) => {
        if (taskRef === null) {
          this.activeTask = undefined;
          this.attachedSubtask = undefined;
          this.orchestratorSession = this.app.chat.bindSessionTask(this.orchestratorSession.id, null);
          this.sageSession = this.app.chat.bindSessionTask(this.sageSession.id, null);
        } else {
          const task = this.app.planner.getTask(taskRef);
          this.rememberTaskReturnModeIfEntering();
          this.activeTask = task;
          this.attachedSubtask = undefined;
        }
        this.refreshUi();
      },
      switchMode: (mode: WorkMode, boardTab?: BoardTab) => {
        this.switchWorkMode(mode, boardTab);
      },
      onTodosChanged: () => {
        this.refreshUi();
      },
      onStateChanged: () => {
        this.syncRuntimeStateFromApp();
      },
    };
  }

  private syncRuntimeStateFromApp(): void {
    const prefs = this.app.getUiPreferences();
    this.permissionMode = prefs.permissionMode;
    this.reasoningEffort = prefs.reasoningEffort;
    this.outputMode = prefs.outputMode;
    this.injectWorkspaceContext = prefs.injectWorkspaceContext;
    this.expandDetails = prefs.expandDetails;
    this.feed.setExpandDetails(this.expandDetails);
    this.showTaskSidebar = prefs.showTaskSidebar;
    const latestActiveDomain = this.app.domains.getActive();
    if (latestActiveDomain.id !== this.domain.id) {
      this.domain = latestActiveDomain;
    }
    this.refreshUi();
    void this.refreshWorkspaceAndDiagnostics();
  }

  private openModeSwitcher(): void {
    const items: PickerItem<ConversationMode>[] = [
      {
        id: 'mode:chat',
        group: 'MODE',
        label: 'Chat',
        description: t('tui.switch.chatDesc'),
        ...(this.conversationMode === 'chat' && !this.activeBoardOverlay ? { badge: 'active' } : {}),
        value: 'chat',
      },
      {
        id: 'mode:orchestrator',
        group: 'MODE',
        label: 'Orchestrator',
        description: t('tui.switch.orchestratorDesc'),
        ...(this.conversationMode === 'orchestrator' && !this.activeBoardOverlay
          ? { badge: 'active' }
          : {}),
        value: 'orchestrator',
      },
      {
        id: 'mode:sage',
        group: 'MODE',
        label: t('tui.switch.sageLabel'),
        description: t('tui.switch.sageDesc'),
        ...(this.conversationMode === 'sage' && !this.activeBoardOverlay ? { badge: 'active' } : {}),
        value: 'sage',
      },
    ];

    const currentLabel =
      this.conversationMode === 'sage'
        ? t('tui.switch.sageLabel')
        : this.conversationMode === 'orchestrator'
          ? 'Orchestrator'
          : 'Chat';
    const modal = new FuzzyPickerModal<ConversationMode>(
      'Switch Mode',
      items,
      (picked) => {
        this.closeOverlay();
        this.switchWorkMode(picked.value);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      `Current: ${currentLabel}`,
    );
    this.openOverlay(modal, '78%');
  }

  switchWorkMode(target: WorkMode, boardTab?: BoardTab): void {
    if (target === 'board') {
      this.openBoardOverlay(boardTab);
      return;
    }

    this.closeOverlay();
    this.attachedSubtask = undefined;
    this.taskReturnMode = undefined;

    if (target === 'chat') {
      this.conversationMode = 'chat';
      this.activeTask = undefined;
      this.app.updateUiPreferences({ workMode: 'chat' });
      this.loadActiveSessionHistory();
      this.feed.addNotice(
        'ok',
        'Switched mode → Chat',
        t('tui.switch.chatNotice'),
        { dedupKey: 'nav:switch-mode', transient: true },
      );
      this.refreshUi();
      return;
    }

    const currentTaskMode = this.activeTask
      ? this.activeTask.policy.workflow === 'sage'
        ? 'sage'
        : 'orchestrator'
      : undefined;

    if (target === 'sage') {
      this.conversationMode = 'sage';
      this.app.updateUiPreferences({ workMode: 'sage' });
      this.sageSession = this.app.chat.getOrCreateSageSession(this.domain, this.options.cwd);
      if (currentTaskMode !== 'sage') {
        this.activeTask = undefined;
      }
      this.loadActiveSessionHistory();
      const taskNote = this.activeTask
        ? `Active task: ${this.activeTask.code} (${this.activeTask.status}). Say "继续" or press Ctrl+B for Board.`
        : t('tui.switch.sageNotice');
      this.feed.addNotice('ok', 'Switched mode → Sage', taskNote, {
        dedupKey: 'nav:switch-mode',
        transient: true,
      });
      this.refreshUi();
      if (!this.activeTask) {
        this.scheduleAutoSummary();
      }
      return;
    }

    // Orchestrator mode
    this.conversationMode = 'orchestrator';
    this.app.updateUiPreferences({ workMode: 'orchestrator' });
    this.orchestratorSession = this.app.chat.getOrCreateOrchestratorSession(
      this.domain,
      this.options.cwd,
    );
    if (currentTaskMode !== 'orchestrator') {
      this.activeTask = undefined;
    }
    this.loadActiveSessionHistory();
    const taskNote = this.activeTask
      ? `Active task: ${this.activeTask.code} (${this.activeTask.status}). Say "继续" or press Ctrl+B for Board.`
      : t('tui.switch.orchestratorNotice');
    this.feed.addNotice('ok', 'Switched mode → Orchestrator', taskNote, {
      dedupKey: 'nav:switch-mode',
      transient: true,
    });
    this.refreshUi();
    if (!this.activeTask) {
      this.scheduleAutoSummary();
    }
  }

  private buildBoardData(
    taskRows: readonly BoardTaskRow[] = this.buildTaskRows(),
    liveByTaskId: ReadonlyMap<string, TaskSidebarLiveMeta> = this.buildLiveTaskMetaMap(taskRows),
  ): BoardData {
    const todoScopes: BoardTodoScopeItem[] = [];
    const seenScopeIds = new Set<string>();
    const addScope = (scopeType: TodoScopeType, scopeId: string, label: string) => {
      const key = `${scopeType}:${scopeId}`;
      if (seenScopeIds.has(key)) return;
      seenScopeIds.add(key);
      todoScopes.push({
        id: key,
        label,
        snapshot: this.app.todos.getTree(scopeType, scopeId),
      });
    };

    const curScope = this.currentTodoScope();
    addScope(curScope.scopeType, curScope.scopeId, curScope.label);
    for (const row of taskRows) {
      addScope('task', row.task.id, `${row.task.code} · ${row.task.title}`);
    }
    addScope('session', this.chatSession.id, `Chat · ${this.chatSession.title}`);

    const workers = this.app.orchestrator.listWorkers({ domainSlug: this.domain.slug });

    return {
      domainSlug: this.domain.slug,
      tasks: taskRows,
      archivedTasks: this.buildArchivedTaskRows(),
      todoScopes,
      workers,
      runningSinceBySubtaskKey: this.runningSinceBySubtaskKey,
      activeToolBySubtaskKey: this.activeToolBySubtaskKey,
      liveByTaskId,
      spinnerTick: this.spinnerTick,
    };
  }

  private openBoardOverlay(initialTab?: BoardTab): void {
    const tab = initialTab ?? this.lastBoardTab;
    this.lastBoardTab = tab;
    this.app.updateUiPreferences({ lastBoardTab: tab });
    const board = new BoardOverlayComponent(
      tab,
      this.buildBoardData(),
      (action) => this.handleBoardAction(action),
      () => this.tui.requestRender(),
    );
    this.openOverlay(board, '90%');
    this.activeBoardOverlay = board;
  }

  private handleBoardAction(action: BoardAction): void {
    switch (action.type) {
      case 'close':
        this.closeOverlay();
        return;
      case 'tab_changed':
        this.lastBoardTab = action.tab;
        this.app.updateUiPreferences({ lastBoardTab: action.tab });
        return;
      case 'select_task':
        this.closeOverlay();
        this.selectEntity({ kind: 'task', id: action.taskCode });
        return;
      case 'resume_task':
        this.closeOverlay();
        this.resumeTaskInUi(action.taskCode);
        return;
      case 'pause_task': {
        this.pauseTaskInUi(action.taskCode);
        this.activeBoardOverlay?.updateData(this.buildBoardData());
        this.tui.requestRender();
        return;
      }
      case 'archive_task': {
        this.archiveTaskInUi(action.taskCode);
        this.activeBoardOverlay?.updateData(this.buildBoardData());
        this.tui.requestRender();
        return;
      }
      case 'unarchive_task': {
        this.unarchiveTaskInUi(action.taskCode);
        this.activeBoardOverlay?.updateData(this.buildBoardData());
        this.tui.requestRender();
        return;
      }
      case 'delete_archived_task': {
        this.deleteArchivedTaskInUi(action.taskCode);
        this.activeBoardOverlay?.updateData(this.buildBoardData());
        this.tui.requestRender();
        return;
      }
      case 'inspect_archived_task': {
        this.closeOverlay();
        this.showTaskOverviewInUi(action.taskCode);
        this.refreshUi();
        return;
      }
      case 'view_plan': {
        this.closeOverlay();
        this.selectEntity({ kind: 'task', id: action.taskCode });
        this.openPlanViewer();
        return;
      }
      case 'reassign_worker': {
        this.closeOverlay();
        this.selectEntity({ kind: 'task', id: action.taskCode });
        void this.openAgentPicker(action.subtaskKey);
        return;
      }
      case 'attach_worker': {
        this.closeOverlay();
        this.selectEntity({ kind: 'task', id: action.taskCode });
        this.selectEntity({ kind: 'subtask', id: action.subtaskKey });
        return;
      }
      case 'retry_worker': {
        this.closeOverlay();
        this.selectEntity({ kind: 'task', id: action.taskCode });
        void this.handleSlashCommand(`$retry ${action.subtaskKey}`);
        return;
      }
      case 'inspect_delegation': {
        this.closeOverlay();
        const dlg = this.app.delegations.getDelegation(action.delegationId);
        if (!dlg) {
          this.feed.addNotice('warn', `Delegation '${action.delegationId}' not found.`);
        } else {
          const lines = [
            `ID: ${dlg.id} · Role: @${dlg.roleId} (${dlg.mode}) · Status: ${dlg.status}`,
            `Binding: ${dlg.bindingLabel}${dlg.durationMs !== undefined ? ` · ${dlg.durationMs}ms` : ''}`,
            `Prompt: ${dlg.prompt}`,
            ...(dlg.error ? ['', `Error: ${dlg.error}`] : []),
            ...(dlg.resultContent ? ['', dlg.resultContent] : []),
          ];
          this.feed.addNotice(
            dlg.status === 'failed' ? 'err' : 'info',
            `Delegation @${dlg.roleId} (${dlg.status})`,
            lines.join('\n'),
          );
        }
        this.refreshUi();
        return;
      }
      case 'cancel_delegation': {
        const cancelled = this.app.delegations.cancelDelegation(action.delegationId);
        this.feed.addNotice(
          cancelled ? 'warn' : 'info',
          cancelled
            ? `Cancellation requested for background delegation ${action.delegationId}.`
            : `Delegation ${action.delegationId} is no longer running.`,
        );
        this.activeBoardOverlay?.updateData(this.buildBoardData());
        this.tui.requestRender();
        return;
      }
    }
  }

  private resumeTaskInUi(
    taskRef: string,
    options?: {
      readonly prompt?: string;
      readonly resetFailed?: boolean;
      readonly keepFocus?: boolean;
    },
  ): void {
    try {
      const target = this.app.planner.getTask(taskRef);
      this.app.handoffs.dismissForTask(target.id);
      const res = this.app.backgroundTasks.dispatchResumeTask({
        taskRef: target.id,
        ...(options?.prompt ? { prompt: options.prompt } : {}),
        ...(options?.resetFailed !== undefined ? { resetFailed: options.resetFailed } : {}),
        ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
        agentLabel: this.resolveActiveAgentLabel(),
        permissionMode: this.permissionMode,
        reasoningEffort: this.reasoningEffort,
        outputMode: this.outputMode,
        injectWorkspaceContext: this.injectWorkspaceContext,
        processControl: this.buildProcessControlPort(),
        mcpProvider: this.buildTaskMcpProvider(),
        onAskPermission: this.createPermissionPrompt({
          taskId: target.id,
          taskCode: target.code,
          taskTitle: target.title,
        }),
      });
      if (options?.keepFocus) {
        const bodyParts = [
          ...(options.prompt?.trim() ? [`指示：${options.prompt.trim()}`] : []),
          'Running in background — staying on Main Session (press Ctrl+R to inspect live stream).',
        ];
        this.recordTaskDispositionNotice(
          res.task,
          'ok',
          `Resumed ${res.task.code} in background: ${res.task.title}`,
          bodyParts.join('\n'),
        );
        if (this.activeTask?.id === res.task.id && !this.attachedSubtask) {
          const liveView = this.app.backgroundTasks.getLiveView(res.task.id);
          if (liveView) {
            this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
          }
        }
        this.syncWorkingIndicators();
        this.refreshUi();
        return;
      }
      this.rememberTaskReturnModeIfEntering();
      this.activeTask = res.task;
      this.attachedSubtask = undefined;
      const liveView = this.app.backgroundTasks.getLiveView(res.task.id);
      this.loadActiveSessionHistory({ deferLiveAttach: Boolean(liveView) });

      const snap = res.snapshot;
      const detailsLines: string[] = [];
      if (res.mode === 'already_running') {
        detailsLines.push(
          res.handle.queuedFollowUp
            ? `Task is already running in background; queued follow-up #${res.handle.queuePosition}.`
            : 'Task is already running in background; live stream attached below (Esc pauses, Ctrl+X returns to main).',
        );
      } else {
        if (snap?.checkpoint) {
          detailsLines.push(
            `Checkpoint v${snap.checkpoint.version} (${snap.checkpoint.stage}) → ${snap.checkpoint.nextAction}`,
          );
        } else {
          detailsLines.push(`Status: ${res.task.status}`);
        }
        if (snap && snap.subtasks.length > 0) {
          detailsLines.push(
            `Subtasks: ${snap.completedSubtasks.length}/${snap.subtasks.length} completed (${snap.remainingSubtasks.length} remaining)`,
          );
        }
        if (snap && snap.recoveredSubtaskKeys.length > 0) {
          detailsLines.push(
            `Recovered interrupted subtask(s): ${snap.recoveredSubtaskKeys.join(', ')}`,
          );
        }
        if (snap && snap.todos.flat.length > 0) {
          detailsLines.push(
            `Todos: ${snap.todos.summary.completed}/${snap.todos.summary.total} steps done`,
          );
        }
        detailsLines.push(
          res.mode === 'dag_run'
            ? 'Continuing remaining DAG subtasks in background (Esc pauses, u returns to main deck).'
            : 'Continuing from breakpoint in background (Esc pauses, u returns to main deck).',
        );
      }

      const isAttachOnly = res.mode === 'already_running' && !res.handle.queuedFollowUp;
      const isLiveStreaming = Boolean(liveView && liveView.stream.status === 'streaming');
      const headline =
        res.mode === 'already_running'
          ? `Attached to running ${res.task.code}: ${res.task.title}`
          : snap?.wasArchived
            ? `Unarchived & resumed ${res.task.code}: ${res.task.title}`
            : `Resumed ${res.task.code}: ${res.task.title}`;
      if (isAttachOnly && liveView && !isLiveStreaming) {
        this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
      }
      if (isAttachOnly && isLiveStreaming && liveView) {
        this.feed.addNoticeBeforeLiveStream(
          liveView.stream,
          'ok',
          headline,
          detailsLines.join('\n'),
          { dedupKey: 'nav:enter-task', transient: true },
        );
      } else {
        this.feed.addNotice(
          'ok',
          headline,
          isAttachOnly && liveView && !isLiveStreaming
            ? liveView.stream.livenessNote
              ? `${liveView.stream.livenessNote} · Ctrl+X returns to main session.`
              : 'Press Ctrl+X anytime to return to Main Session.'
            : detailsLines.join('\n'),
          isAttachOnly ? { dedupKey: 'nav:enter-task', transient: true } : undefined,
        );
      }
      const mainId = this.mainSessionId();
      if (!isAttachOnly && mainId !== this.activeFeedSessionId) {
        this.appendToSessionFeed(mainId, (feed) => {
          feed.addNotice('ok', headline, options?.prompt?.trim() ? `指示：${options.prompt.trim()}` : undefined);
        });
      }
      if (liveView && (!isAttachOnly || isLiveStreaming)) {
        this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
      }
      this.syncWorkingIndicators();
      void this.refreshWorkspaceAndDiagnostics();
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private async runTaskInUi(
    target: Task,
    options: { readonly bg: boolean; readonly concurrency: number },
  ): Promise<void> {
    if (this.activeTask?.id !== target.id) {
      this.rememberTaskReturnModeIfEntering();
      this.activeTask = target;
      this.attachedSubtask = undefined;
      this.loadActiveSessionHistory({ deferLiveAttach: options.bg });
    }

    if (options.bg) {
      try {
        const handle = this.app.backgroundTasks.dispatchRunTask({
          taskRef: target.id,
          concurrency: options.concurrency,
          permissionMode: this.permissionMode,
          reasoningEffort: this.reasoningEffort,
          agentLabel: this.resolveActiveAgentLabel(),
          onAskPermission: this.createPermissionPrompt({
            taskId: target.id,
            taskCode: target.code,
            taskTitle: target.title,
          }),
        });
        this.activeTask = handle.task;
        this.feed.addNotice(
          'ok',
          `Started ${target.code} in background (c=${options.concurrency})`,
          'Main window remains unblocked; press Ctrl+R to inspect or u to return to Orchestrator deck.',
        );
        const liveView = this.app.backgroundTasks.getLiveView(target.id);
        if (liveView) {
          this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
        }
        this.syncWorkingIndicators();
        this.refreshUi();
      } catch (err) {
        this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        this.refreshUi();
      }
      return;
    }

    const ac = new AbortController();
    this.activeAbort = ac;
    let busyOutcome: BusyOutcome = 'completed';
    this.setBusy(true, `Running ${target.code} (c=${options.concurrency})`);
    const feedBySubtask = new Map<string, AssistantFeedItem>();
    let directFeedItem: AssistantFeedItem | undefined;
    let directStartedAt = Date.now();
    const ensureDirectFeedItem = (): AssistantFeedItem => {
      if (!directFeedItem) {
        directStartedAt = Date.now();
        directFeedItem = this.feed.startAssistantMessage(this.resolveActiveAgentLabel());
        this.missionStrip.update(this.buildMissionStripState());
        this.tui.requestRender();
      }
      return directFeedItem;
    };

    try {
      const res = await this.app.orchestrator.runTask(target.id, {
        concurrency: options.concurrency,
        permissionMode: this.permissionMode,
        reasoningEffort: this.reasoningEffort,
        signal: ac.signal,
        onAskPermission: this.createPermissionPrompt(this.currentApprovalSourceMeta()),
        onDirectStart: () => {
          ensureDirectFeedItem();
        },
        onDirectEvent: (ev) => {
          const item = ensureDirectFeedItem();
          this.attachStreamToFeedItem(item)(ev);
        },
        onSubtaskStart: (sub, agentRef, model) => {
          this.runningSinceBySubtaskKey.set(sub.key, Date.now());
          const label = `[${sub.key}] ${agentRef}${model ? `@${model}` : ''}`;
          this.feed.addNotice('divider', `Subtask ${sub.key}: ${sub.title}`);
          const item = this.feed.startAssistantMessage(label);
          feedBySubtask.set(sub.key, item);
          this.missionStrip.update(this.buildMissionStripState());
          this.tui.requestRender();
        },
        onSubtaskEvent: (sub, ev) => {
          const item = feedBySubtask.get(sub.key);
          if (item) {
            this.attachStreamToFeedItem(item, sub.key)(ev);
          }
        },
        onSubtaskFinish: (sub, warnings) => {
          const started = this.runningSinceBySubtaskKey.get(sub.key);
          this.runningSinceBySubtaskKey.delete(sub.key);
          this.activeToolBySubtaskKey.delete(sub.key);
          const item = feedBySubtask.get(sub.key);
          if (item) {
            item.status = 'done';
            if (started) item.durationMs = Date.now() - started;
            item.warnings.push(...warnings);
          }
          this.feed.addNotice('ok', `[${sub.key}] completed`);
          this.missionStrip.update(this.buildMissionStripState());
          this.tui.requestRender();
        },
        onSubtaskError: (sub, err) => {
          this.runningSinceBySubtaskKey.delete(sub.key);
          this.activeToolBySubtaskKey.delete(sub.key);
          const item = feedBySubtask.get(sub.key);
          if (item) {
            item.status = 'error';
            item.errorMessage = err;
          }
          this.feed.addNotice('err', `[${sub.key}] failed: ${err}`);
          this.missionStrip.update(this.buildMissionStripState());
          this.tui.requestRender();
        },
      });
      this.activeTask = res.task;
      const isDirectRun = Boolean(
        directFeedItem || res.directReply !== undefined || res.failedKeys.includes('DIRECT'),
      );
      if (isDirectRun) {
        const item = ensureDirectFeedItem();
        if (res.directAgentRef) {
          item.agentLabel = `${res.directAgentRef}${res.directModel ? `@${res.directModel}` : ''}`;
        }
        if (!item.text && res.directReply) {
          item.text = res.directReply;
        }
        if (!item.thinking && res.directThinking) {
          item.thinking = res.directThinking;
        }
        if (res.directUsage) {
          const totalTok =
            res.directUsage.totalTokens ??
            ((res.directUsage.inputTokens ?? 0) + (res.directUsage.outputTokens ?? 0));
          if (totalTok > 0) item.tokens = totalTok;
        }
        item.durationMs = Date.now() - directStartedAt;
        if (res.directWarnings && res.directWarnings.length > 0) {
          item.warnings.push(...res.directWarnings);
        }
        if (ac.signal.aborted) {
          item.status = 'cancelled';
        } else if (res.failedKeys.length > 0) {
          item.status = 'error';
          if (res.directError && !item.errorMessage) {
            item.errorMessage = res.directError;
          }
        } else {
          item.status = 'done';
        }
      }
      if (ac.signal.aborted) {
        busyOutcome = 'cancelled';
      } else if (res.failedKeys.length > 0) {
        busyOutcome = 'error';
      }
      const noticeParts: string[] = [];
      if (res.directArtifacts && res.directArtifacts.length > 0) {
        noticeParts.push(`Artifacts: ${res.directArtifacts.join(', ')}`);
      }
      if (!directFeedItem?.text.trim() && res.directSummary) {
        noticeParts.push(res.directSummary);
      }
      this.feed.addNotice(
        res.failedKeys.length === 0 ? 'ok' : 'warn',
        `Task ${this.activeTask.code} finished → ${this.activeTask.status}`,
        noticeParts.length > 0 ? noticeParts.join('\n') : undefined,
      );
    } catch (err) {
      busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
      const msg = err instanceof Error ? err.message : String(err);
      if (directFeedItem && directFeedItem.status === 'streaming') {
        directFeedItem.status = ac.signal.aborted ? 'cancelled' : 'error';
        if (!ac.signal.aborted && !directFeedItem.errorMessage) {
          directFeedItem.errorMessage = msg;
        }
        directFeedItem.durationMs = Date.now() - directStartedAt;
      }
      this.feed.addNotice('err', msg);
    } finally {
      this.runningSinceBySubtaskKey.clear();
      this.activeToolBySubtaskKey.clear();
      this.setBusy(false, '', busyOutcome);
    }
  }

  private pauseTaskInUi(taskRef: string, reason?: string): void {
    try {
      const res = this.app.backgroundTasks.pauseOrCancelTask(taskRef, reason);
      this.cancelPendingApprovalsForTask(res.task.id);
      if (this.activeTask?.id === res.task.id) {
        this.activeTask = res.task;
        if (
          res.droppedFollowUps.length > 0 &&
          this.composer.editor.getText().trim().length === 0
        ) {
          this.composer.editor.setText(res.droppedFollowUps.join('\n'));
        }
      }
      const chk = this.app.checkpoints.getLatest(res.task.id);
      this.recordTaskDispositionNotice(
        res.task,
        'ok',
        `Paused ${res.task.code}${res.wasRunning ? ' (background run stopped)' : ''} (checkpoint v${chk?.version ?? 1} saved)`,
        reason ? `Reason: ${reason}` : 'Resume anytime via $task resume or Ctrl+B Board.',
      );
      this.syncWorkingIndicators();
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private archiveTaskInUi(taskRef: string, reason?: string): Task | undefined {
    try {
      const res = this.app.backgroundTasks.archiveTask(taskRef, reason);
      this.cancelPendingApprovalsForTask(res.task.id);
      const wasActive = this.activeTask?.id === res.task.id;
      if (wasActive && !this.busy) {
        this.returnToMainSession({ silent: true });
      }
      const extras: string[] = [];
      if (res.wasRunning) extras.push('background run paused & checkpoint saved');
      if (res.cancelledDelegations > 0) {
        extras.push(`${res.cancelledDelegations} delegation(s) cancelled`);
      }
      if (wasActive && !this.busy) extras.push('focus cleared');
      if (reason?.trim()) extras.push(`Reason: ${reason.trim()}`);
      extras.push('View, resume, or delete in 4.Archive ($board archive)');
      this.recordTaskDispositionNotice(
        res.task,
        'ok',
        res.alreadyArchived
          ? `Task ${res.task.code} is already archived: ${res.task.title}`
          : `Archived ${res.task.code}: ${res.task.title}`,
        extras.join(' · '),
      );
      this.syncWorkingIndicators();
      this.refreshUi();
      return res.task;
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
      return undefined;
    }
  }

  private unarchiveTaskInUi(taskRef: string): Task | undefined {
    try {
      const restored = this.app.backgroundTasks.unarchiveTask(taskRef);
      this.recordTaskDispositionNotice(
        restored,
        'ok',
        `Unarchived ${restored.code}: ${restored.title}`,
        'Restored to active task list (press Ctrl+R or Ctrl+B → 1.Tasks).',
      );
      this.refreshUi();
      return restored;
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
      return undefined;
    }
  }

  private deleteArchivedTaskInUi(taskRef: string): Task | undefined {
    try {
      const res = this.app.backgroundTasks.abortTask(taskRef);
      this.cancelPendingApprovalsForTask(res.task.id);
      const wasActive = this.activeTask?.id === res.task.id;
      this.feedCacheBySessionId.delete(res.task.orchestratorSessionId);
      if (wasActive) {
        const targetMode: ConversationMode = this.taskReturnMode ?? 'orchestrator';
        this.taskReturnMode = undefined;
        this.activeTask = undefined;
        this.attachedSubtask = undefined;
        this.conversationMode = targetMode;
        this.app.updateUiPreferences({ workMode: targetMode });
        const freshOrch = this.app.store.getSession(this.orchestratorSession.id);
        if (freshOrch) {
          this.orchestratorSession = freshOrch;
        }
        const freshSage = this.app.store.getSession(this.sageSession.id);
        if (freshSage) {
          this.sageSession = freshSage;
        }
        this.loadActiveSessionHistory({ skipSavePrevious: true });
      }
      const extras: string[] = [];
      if (res.wasRunning) extras.push('background run stopped');
      if (res.cancelledDelegations > 0) {
        extras.push(`${res.cancelledDelegations} delegation(s) cancelled`);
      }
      if (wasActive) extras.push('focus cleared');
      this.feed.addNotice(
        'ok',
        `Deleted ${res.task.code}: ${res.task.title}`,
        extras.length > 0 ? extras.join(' · ') : undefined,
      );
      this.syncWorkingIndicators();
      this.refreshUi();
      return res.task;
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
      return undefined;
    }
  }

  private cancelTaskInUi(taskRef: string, reason?: string): void {
    try {
      const res = this.app.backgroundTasks.cancelTask(taskRef, reason);
      this.cancelPendingApprovalsForTask(res.task.id);
      if (this.activeTask?.id === res.task.id) {
        this.activeTask = res.task;
      }
      this.recordTaskDispositionNotice(
        res.task,
        'ok',
        `Cancelled ${res.task.code}${res.wasRunning ? ' (background run stopped)' : ''}: ${res.task.title}`,
        reason
          ? `Reason: ${reason}`
          : 'History preserved. Use $task archive to move to 4.Archive.',
      );
      this.syncWorkingIndicators();
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private showTaskOverviewInUi(taskRef: string): void {
    const ov = this.app.orchestrator.getOverview(taskRef);
    const chk = this.app.checkpoints.getLatest(ov.task.id);
    const wrapup = this.app.store.getTaskWrapup(ov.task.id);
    if (this.activeTask?.id === ov.task.id) {
      this.activeTask = ov.task;
    }
    const openFollowUps = wrapup ? wrapup.followUps.filter((f) => f.status === 'open') : [];
    const wtLine = formatTaskWorktreeLine(ov.task.worktree);
    const lines = [
      `Tier: ${ov.task.tier}  |  Policy: ${formatTaskPolicyCompact(ov.task.policy)}${ov.task.policy.workflow === 'sage' ? '  |  Workflow: sage' : ''}  |  Permission: ${ov.task.permissionMode ?? `${this.permissionMode} (inherited)`}${ov.task.autoCreated ? '  |  Auto-tracked' : ''}`,
      `Status: ${ov.task.status}${ov.task.archivedAt ? ` (archived ${ov.task.archivedAt})` : ''}  |  Next: ${ov.allowedNextStatuses.join(', ') || '(none)'}`,
      `CWD: ${ov.task.cwd}`,
      ...(wtLine ? [`Worktree: ${wtLine}`] : []),
      `Problem: ${ov.task.problem}`,
      ...(ov.task.routeReason ? [`Route: ${ov.task.routeReason}`] : []),
      ...(ov.task.verificationSummary ? [`Verification: ${ov.task.verificationSummary}`] : []),
      ov.plan ? `Plan: v${ov.plan.version} (${ov.plan.status}) — press Ctrl+P to inspect` : 'Plan: none',
      `Subtasks: ${ov.subtasks.length}  |  Transitions: ${ov.transitions.length}`,
      ...(chk ? [`Checkpoint: v${chk.version} (${chk.stage}) → ${chk.nextAction}`] : []),
      ...(wrapup
        ? [
            `Wrap-up: +${wrapup.knowledgeAdded.length} knowledge · ~${wrapup.knowledgeCorrected.length} corrections · ${wrapup.lessonsLearned.length} lessons · ${openFollowUps.length}/${wrapup.followUps.length} open follow-up(s)`,
            ...(wrapup.deliverySummary ? [`Delivery: ${wrapup.deliverySummary}`] : []),
            ...openFollowUps
              .slice(0, 3)
              .map((f) => `  • [${f.id} · ${f.category}] ${f.title}`),
          ]
        : []),
    ];
    this.feed.addNotice('info', `${ov.task.code}: ${ov.task.title}`, lines.join('\n'));
  }

  private selectEntity(target: { kind: 'domain' | 'task' | 'session' | 'subtask'; id: string }): void {
    try {
      if (target.kind === 'domain') {
        const prevDomainSlug = this.domain.slug;
        const hadTaskContext = Boolean(this.activeTask || this.attachedSubtask);
        this.taskReturnMode = undefined;
        this.domain = this.app.domains.use(target.id);
        this.activeTask = undefined;
        this.attachedSubtask = undefined;
        this.chatSession = this.app.chat.getOrCreateLatestChatSession(this.domain, this.options.cwd);
        this.orchestratorSession = this.app.chat.getOrCreateOrchestratorSession(
          this.domain,
          this.options.cwd,
        );
        this.sageSession = this.app.chat.getOrCreateSageSession(this.domain, this.options.cwd);
        if (this.conversationMode === 'orchestrator' && this.orchestratorSession.taskId) {
          const boundTask = this.app.store.getTaskById(this.orchestratorSession.taskId);
          if (boundTask && boundTask.status !== 'completed' && boundTask.status !== 'cancelled') {
            this.activeTask = boundTask;
          }
        } else if (this.conversationMode === 'sage' && this.sageSession.taskId) {
          const boundTask = this.app.store.getTaskById(this.sageSession.taskId);
          if (boundTask && boundTask.status !== 'completed' && boundTask.status !== 'cancelled') {
            this.activeTask = boundTask;
          }
        }
        this.loadActiveSessionHistory();
        if (prevDomainSlug !== this.domain.slug || hadTaskContext) {
          this.feed.addNotice('ok', `Switched to domain '${this.domain.slug}'`, undefined, {
            dedupKey: 'nav:switch-domain',
            transient: true,
          });
        }
        void this.refreshWorkspaceAndDiagnostics();
      } else if (target.kind === 'task') {
        const nextTask = this.app.planner.getTask(target.id);
        const alreadyFocusedTask =
          this.activeTask?.id === nextTask.id && !this.attachedSubtask;
        // Preserve the user's global workMode so opening any Task from Sidebar/Board/Inbox
        // never silently flips between Sage / Orchestrator / Chat; Ctrl+X returns cleanly.
        this.rememberTaskReturnModeIfEntering();
        this.activeTask = nextTask;
        this.attachedSubtask = undefined;
        const liveView = this.app.backgroundTasks.getLiveView(this.activeTask.id);
        const isLiveStreaming = Boolean(liveView && liveView.stream.status === 'streaming');
        this.loadActiveSessionHistory({ deferLiveAttach: Boolean(liveView) });
        if (liveView && !isLiveStreaming) {
          this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
        }
        if (!alreadyFocusedTask) {
          let detail: string | undefined;
          if (isLiveStreaming) {
            detail = 'Live background stream attached below (Esc pauses · Ctrl+X returns to main session).';
          } else if (liveView?.stream.livenessNote) {
            detail = `${liveView.stream.livenessNote} · Ctrl+X returns to main session.`;
          } else if (
            this.activeTask.status === 'paused' ||
            this.activeTask.status === 'failed' ||
            this.activeTask.status === 'blocked'
          ) {
            const latestChk = this.app.checkpoints.getLatest(this.activeTask.id);
            const statusLead = latestChk
              ? `${this.activeTask.status} · Checkpoint v${latestChk.version} (${latestChk.stage}) → ${latestChk.nextAction}`
              : `Status: ${this.activeTask.status}`;
            detail = `${statusLead}\nRun $task resume (or press R in Sidebar/Board) to continue · Ctrl+X returns to main.`;
          } else {
            detail = 'Press Ctrl+X anytime to return to Main Session.';
          }
          const cleanTaskTitle = sanitizeInlineText(this.activeTask.title);
          const displayTaskTitle =
            cleanTaskTitle.length > 72
              ? `${cleanTaskTitle.slice(0, 71).trimEnd()}…`
              : cleanTaskTitle;
          const title = `Entered task ${this.activeTask.code}: ${displayTaskTitle}`;
          const noticeOpts = { dedupKey: 'nav:enter-task', transient: true } as const;
          if (isLiveStreaming && liveView) {
            this.feed.addNoticeBeforeLiveStream(liveView.stream, 'ok', title, detail, noticeOpts);
          } else {
            this.feed.addNotice('ok', title, detail, noticeOpts);
          }
        }
        if (isLiveStreaming && liveView) {
          this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
        }
        void this.refreshWorkspaceAndDiagnostics();
      } else if (target.kind === 'subtask' && this.activeTask) {
        const sub = this.app.store.getSubtaskByKey(this.activeTask.id, target.id);
        if (sub) {
          const alreadyAttached = this.attachedSubtask?.id === sub.id;
          this.attachedSubtask = sub;
          this.loadActiveSessionHistory();
          if (!alreadyAttached) {
            this.feed.addNotice(
              'ok',
              `Attached to ${this.activeTask.code}/${sub.key} (${sub.title})`,
              'Messages go directly to this subtask agent. Use $done [summary] or $back.',
              { dedupKey: 'nav:attach-subtask', transient: true },
            );
          }
        }
      } else if (target.kind === 'session') {
        const prevSessionId = this.activeFeedSessionId;
        const ses = this.app.chat.getSession(target.id);
        this.taskReturnMode = undefined;
        this.attachedSubtask = undefined;
        this.activeTask = undefined;
        if (ses.kind === 'orchestrator') {
          this.orchestratorSession = ses;
          this.conversationMode = 'orchestrator';
        } else if (ses.kind === 'sage') {
          this.sageSession = ses;
          this.conversationMode = 'sage';
        } else {
          this.chatSession = ses;
          this.conversationMode = 'chat';
        }
        this.app.updateUiPreferences({ workMode: this.conversationMode });
        this.app.notifications.dismissForSession(ses.id);
        this.loadActiveSessionHistory();
        if (prevSessionId !== this.activeFeedSessionId) {
          this.feed.addNotice('ok', `Switched to session ${ses.id} (${ses.title})`, undefined, {
            dedupKey: 'nav:resume-session',
            transient: true,
          });
        }
      }
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  /**
   * Dedicated Agent selector (Ctrl+G / $agent): cleanly separated from Model selection.
   * Lists built-in harnesses (native / pi) + configured & auto-discovered local ACP agents
   * with Hela-style one-click sync & connect.
   */
  private async openAgentPicker(targetSubtaskKey?: string): Promise<void> {
    if (this.discoveredAcpAgents.length === 0) {
      this.setBusy(true, 'Scanning local ACP agents');
      try {
        const res = await this.app.agents.discoverLocalAgents({ sync: false });
        this.discoveredAcpAgents = res.discovered;
      } catch {
        // Non-fatal; proceed with already configured agents
      } finally {
        this.setBusy(false);
      }
    }

    const settings = this.app.agents.getHarnixSettings();
    const activeProvider = this.app.agents.getActiveProvider();
    const activeInfo = this.resolveActiveBindingInfo();
    const activePreset = this.resolveActivePreset();
    const savedPresets = this.app.agents.listAgentPresets();
    const targetSubtask =
      targetSubtaskKey && this.activeTask
        ? this.app.store.getSubtaskByKey(this.activeTask.id, targetSubtaskKey)
        : undefined;
    const configuredAcp = settings.acp.agents;
    const discoveredById = new Map(this.discoveredAcpAgents.map((d) => [d.id, d]));

    const items: PickerItem<string>[] = [];

    // 0. Saved Agent + Model + Effort Presets (pinned at very top for one-click switching)
    for (const preset of savedPresets) {
      const isMatched = targetSubtaskKey
        ? Boolean(
            targetSubtask?.binding &&
              doesBindingMatchPreset(preset, {
                harnessKind: targetSubtask.binding.harnessKind,
                ...(targetSubtask.binding.providerId ? { providerId: targetSubtask.binding.providerId } : {}),
                ...(targetSubtask.binding.acpAgentId ? { acpAgentId: targetSubtask.binding.acpAgentId } : {}),
                ...(targetSubtask.binding.model ? { model: targetSubtask.binding.model } : {}),
                ...(targetSubtask.binding.reasoningEffort
                  ? { reasoningEffort: targetSubtask.binding.reasoningEffort }
                  : {}),
              }),
          )
        : activePreset?.id === preset.id;
      items.push({
        id: `preset:${preset.id}`,
        group: 'PRESET',
        label: preset.label ? `${preset.id} (${preset.label})` : preset.id,
        description: [formatAgentPresetSpec(preset), preset.description].filter(Boolean).join(' · '),
        ...(isMatched ? { badge: 'active' } : {}),
        value: `preset:${preset.id}`,
      });
    }

    if (targetSubtaskKey) {
      items.push({
        id: 'inherit',
        group: 'RESET',
        label: 'inherit',
        description: 'Reset subtask binding to inherit domain default',
        value: 'inherit',
      });
    }

    // 1. Built-in LLM Harnesses (native / pi)
    const providerHint = activeProvider
      ? `provider: ${activeProvider.id} (${activeProvider.defaultModel})`
      : 'no provider configured yet ($provider)';
    items.push({
      id: 'builtin:native',
      group: 'BUILTIN',
      label: 'native',
      description: `Built-in tool loop · ${providerHint}`,
      ...(activeInfo.harnessKind === 'native' ? { badge: 'active' } : {}),
      value: 'builtin:native',
    });
    items.push({
      id: 'builtin:pi',
      group: 'BUILTIN',
      label: 'pi',
      description: `Pi AI harness · ${providerHint}`,
      ...(activeInfo.harnessKind === 'pi' ? { badge: 'active' } : {}),
      value: 'builtin:pi',
    });

    // 2. Configured & Discovered Local ACP Agents (one-click connect!)
    const seenAcpIds = new Set<string>();
    for (const entry of Object.values(configuredAcp)) {
      if (!entry.enabled) continue;
      seenAcpIds.add(entry.id);
      const disc = discoveredById.get(entry.id);
      const statusTag = disc ? disc.status : 'configured';
      items.push({
        id: `acp:${entry.id}`,
        group: 'ACP',
        label: entry.id,
        description: `${entry.name} · ${statusTag} · ${entry.command}`,
        ...(activeInfo.harnessKind === 'acp' && activeInfo.acpAgentId === entry.id
          ? { badge: 'active' }
          : {}),
        value: `acp:${entry.id}`,
      });
    }

    // Auto-discovered usable local ACP agents not yet synced -> Enter syncs & connects immediately
    for (const disc of this.discoveredAcpAgents) {
      if (disc.status === 'not_found' || seenAcpIds.has(disc.id)) continue;
      seenAcpIds.add(disc.id);
      items.push({
        id: `connect:${disc.id}`,
        group: disc.status === 'ready' ? 'CONNECT' : 'BRIDGE',
        label: disc.id,
        description: `${disc.name} · ${disc.status} (click to auto-sync & connect via ACP)`,
        value: `connect:${disc.id}`,
      });
    }

    // 3. Quick preset save, permission & ACP sync controls
    if (!targetSubtaskKey) {
      items.push({
        id: '__save_preset__',
        group: 'PRESET',
        label: '+ Save current agent+model+effort as preset…',
        description: 'Pre-fill `$preset save <name>` to store current combo for Shift+Tab & quick switching',
        value: '__save_preset__',
      });
      items.push({
        id: '__cycle_perm_mode__',
        group: 'PERMISSION',
        label: `Permission mode: ${this.permissionMode.toUpperCase()}`,
        description:
          this.permissionMode === 'readonly'
            ? 'READONLY (all edits/exec blocked) — press Enter to switch to ASK'
            : this.permissionMode === 'ask'
              ? 'ASK (prompts for edits/exec across native, pi & ACP) — press Enter to switch to AUTO'
              : 'AUTO (edits/exec auto-approved) — press Enter to lock to READONLY',
        value: '__cycle_perm_mode__',
      });
      items.push({
        id: '__rescan_acp__',
        group: 'SYNC',
        label: '↻ Rescan & sync all local ACP agents',
        description: 'Detect all installed coding agents (opencode, claude-code, codex, kimi, cursor-agent, antigravity...)',
        value: '__rescan_acp__',
      });
    }

    const subtitle = targetSubtaskKey
      ? `Step 1/2 · Pick agent for ${targetSubtaskKey}`
      : `Active: ${activeInfo.label} · Ctrl+L for models`;

    const modal = new FuzzyPickerModal(
      targetSubtaskKey ? `Select Agent for ${targetSubtaskKey}` : 'Select Agent',
      items,
      (picked) => {
        this.closeOverlay();
        void this.applyAgentSelection(picked.value, discoveredById, targetSubtaskKey);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      subtitle,
    );
    this.openOverlay(modal, '84%');
  }

  private async applyAgentSelection(
    value: string,
    discoveredById: ReadonlyMap<string, DiscoveredLocalAgent>,
    targetSubtaskKey?: string,
  ): Promise<void> {
    if (value === '__save_preset__') {
      this.composer.editor.setText('$preset save ');
      this.tui.requestRender();
      return;
    }

    if (value === '__cycle_perm_mode__') {
      const nextIdx = (PERM_CYCLE.indexOf(this.permissionMode) + 1) % PERM_CYCLE.length;
      this.setPermissionMode(PERM_CYCLE[nextIdx]!);
      this.feed.addNotice('ok', `Permission mode → ${this.permissionMode}`, undefined, {
        dedupKey: 'pref:permission',
      });
      this.refreshUi();
      void this.openAgentPicker(targetSubtaskKey);
      return;
    }

    if (value === '__rescan_acp__') {
      await this.handleSlashCommand('$discover');
      void this.openAgentPicker(targetSubtaskKey);
      return;
    }

    try {
      if (value.startsWith('preset:')) {
        const presetId = value.slice(7);
        const preset = this.app.agents.getAgentPreset(presetId);
        if (!preset) {
          throw new Error(`Agent preset '${presetId}' not found.`);
        }
        if (targetSubtaskKey && this.activeTask) {
          const updated = this.app.orchestrator.assignSubtask(
            this.activeTask.id,
            targetSubtaskKey,
            toAgentPresetBinding(preset),
          );
          this.feed.addNotice(
            'ok',
            `Assigned ${updated.key} → preset:${preset.id} (${formatBinding(updated.binding)})`,
          );
          this.refreshUi();
          return;
        }
        this.applyAgentPreset(preset);
        return;
      }

      if (targetSubtaskKey && this.activeTask) {
        if (value === 'inherit') {
          const updated = this.app.orchestrator.assignSubtask(this.activeTask.id, targetSubtaskKey, null);
          this.feed.addNotice('ok', `Assigned ${updated.key} → ${formatBinding(updated.binding)}`);
          this.refreshUi();
          return;
        }
        let binding: AgentBinding;
        if (value === 'builtin:native' || value === 'builtin:pi') {
          const kind = value.slice(8) as LlmHarnessKind;
          const activeProv = this.app.agents.getActiveProvider();
          if (!activeProv) {
            throw new Error('No active LLM provider configured. Run $provider first.');
          }
          binding = {
            harnessKind: kind,
            providerId: activeProv.id,
            model: activeProv.defaultModel,
          };
        } else if (value.startsWith('connect:')) {
          const id = value.slice(8);
          const disc = discoveredById.get(id);
          if (!disc) throw new Error(`Discovered ACP agent '${id}' not found.`);
          this.app.agents.syncDiscoveredAcpAgent(disc, { setAsDefault: false });
          binding = { harnessKind: 'acp', acpAgentId: id };
        } else {
          const id = value.slice(4);
          binding = { harnessKind: 'acp', acpAgentId: id };
        }
        const updated = this.app.orchestrator.assignSubtask(this.activeTask.id, targetSubtaskKey, binding);
        this.feed.addNotice('ok', `Assigned ${updated.key} → ${formatBinding(updated.binding)}`);
        this.refreshUi();
        return;
      }

      // Main session agent switch
      if (value === 'builtin:native' || value === 'builtin:pi') {
        const kind = value.slice(8) as LlmHarnessKind;
        this.llmHarnessKind = kind;
        this.app.updateUiPreferences({ llmHarnessKind: kind });
        this.app.agents.setDefaultHarnessKind(kind);
        const activeProv = this.app.agents.getActiveProvider();
        if (activeProv) {
          this.bindingOverride = {
            harnessKind: kind,
            providerId: activeProv.id,
            model: activeProv.defaultModel,
            permissionMode: this.permissionMode,
          };
          this.feed.addNotice(
            'ok',
            `Switched agent → ${kind} (${activeProv.id}@${activeProv.defaultModel})`,
            'Press Ctrl+L to choose another model from this provider.',
            { dedupKey: 'pref:agent' },
          );
        } else {
          this.bindingOverride = undefined;
          this.feed.addNotice(
            'warn',
            `Switched default engine → ${kind}, but no LLM provider is configured yet.`,
            'Run $provider to add from models.dev or import from senv.',
            { dedupKey: 'pref:agent' },
          );
        }
      } else if (value.startsWith('connect:')) {
        const id = value.slice(8);
        const disc = discoveredById.get(id);
        if (!disc) throw new Error(`Discovered ACP agent '${id}' not found.`);
        this.app.agents.syncDiscoveredAcpAgent(disc, { setAsDefault: true });
        this.app.agents.setDefaultHarnessKind('acp');
        this.bindingOverride = {
          harnessKind: 'acp',
          acpAgentId: id,
          permissionMode: this.permissionMode,
        };
        this.feed.addNotice(
          'ok',
          `Synced & connected ACP agent → acp:${id} (${disc.name})`,
          `Press Ctrl+L to pick models supported by ${id} (permission: ${this.permissionMode}).`,
          { dedupKey: 'pref:agent' },
        );
      } else if (value.startsWith('acp:')) {
        const id = value.slice(4);
        this.app.agents.updateHarnixSettings({ defaultKind: 'acp', acp: { defaultAgentId: id } });
        this.bindingOverride = {
          harnessKind: 'acp',
          acpAgentId: id,
          permissionMode: this.permissionMode,
        };
        this.feed.addNotice(
          'ok',
          `Connected ACP agent → acp:${id}`,
          `Press Ctrl+L to pick models supported by ${id}.`,
          { dedupKey: 'pref:agent' },
        );
      }
      this.syncActivePresetState();
      void this.refreshWorkspaceAndDiagnostics();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
    }
    this.refreshUi();
  }

  private openEffortPicker(options: {
    readonly title: string;
    readonly subtitle: string;
    readonly currentEffort: ReasoningEffort;
    readonly onSelect: (effort: ReasoningEffort) => void;
    readonly onCancel: () => void;
  }): void {
    const items: PickerItem<ReasoningEffort>[] = REASONING_EFFORT_OPTIONS.map((opt) => ({
      id: opt.value,
      group: 'EFFORT',
      label: opt.label,
      description: opt.description,
      ...(opt.value === options.currentEffort ? { badge: 'active' } : {}),
      value: opt.value,
    }));

    const modal = new FuzzyPickerModal(
      options.title,
      items,
      (picked) => {
        this.closeOverlay();
        options.onSelect(picked.value);
      },
      () => {
        this.closeOverlay();
        options.onCancel();
      },
      () => this.tui.requestRender(),
      options.subtitle,
      undefined,
      undefined,
      options.currentEffort,
    );
    this.openOverlay(modal, '80%');
  }

  private openPresetPicker(): void {
    const presets = this.app.agents.listAgentPresets();
    const activePreset = this.resolveActivePreset();
    const items: PickerItem<string>[] = [
      ...presets.map((p, idx) => ({
        id: `preset:${p.id}`,
        group: `#${idx + 1}`,
        label: p.label ? `${p.id} (${p.label})` : p.id,
        description: [formatAgentPresetSpec(p), p.description].filter(Boolean).join(' · '),
        ...(activePreset?.id === p.id ? { badge: 'active' } : {}),
        value: `preset:${p.id}`,
      })),
      {
        id: '__save_preset__',
        group: 'ADD',
        label: '+ Save current agent+model+effort as preset…',
        description: 'Pre-fill `$preset save <name>` to store current combo for Shift+Tab',
        value: '__save_preset__',
      },
    ];

    const modal = new FuzzyPickerModal(
      'Agent + Model + Effort Presets (Shift+Tab)',
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value === '__save_preset__') {
          this.composer.editor.setText('$preset save ');
          this.tui.requestRender();
          return;
        }
        const presetId = picked.value.slice(7);
        const preset = this.app.agents.getAgentPreset(presetId);
        if (!preset) {
          this.feed.addNotice('err', `Agent preset '${presetId}' not found.`);
          this.refreshUi();
          return;
        }
        try {
          this.applyAgentPreset(preset);
        } catch (err) {
          this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
          this.refreshUi();
        }
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      presets.length > 0
        ? `${presets.length} preset(s) · Shift+Tab cycles in order`
        : 'No presets saved yet — save current combo below',
      undefined,
      undefined,
      activePreset ? `preset:${activePreset.id}` : undefined,
    );
    this.openOverlay(modal, '84%');
  }

  private handlePresetSlashCommand(rest: string): void {
    if (!rest) {
      this.openPresetPicker();
      return;
    }

    const tokens = splitQuotedArgs(rest);
    const sub = (tokens[0] ?? '').toLowerCase();

    if (sub === 'list' || sub === 'ls') {
      const presets = this.app.agents.listAgentPresets();
      const activePreset = this.resolveActivePreset();
      if (presets.length === 0) {
        this.feed.addNotice(
          'info',
          'Agent + Model + Effort Presets (0)',
          'No presets saved yet.\n  $preset save <name> [--label "..."]\n  $preset add <name> <native|pi|acp>:<id>[@model] --effort <off|low|medium|high>',
        );
      } else {
        const lines = presets.map((p, idx) => {
          const mark = activePreset?.id === p.id ? '★' : ' ';
          const labelPart = p.label ? ` (${p.label})` : '';
          const descPart = p.description ? ` — ${p.description}` : '';
          return `${mark} ${idx + 1}. ${p.id.padEnd(16)} ${formatAgentPresetSpec(p)}${labelPart}${descPart}`;
        });
        this.feed.addNotice(
          'info',
          `Agent + Model + Effort Presets (${presets.length} · Shift+Tab cycles)`,
          lines.join('\n'),
        );
      }
      this.refreshUi();
      return;
    }

    if (sub === 'next' || sub === 'cycle') {
      this.cycleAgentPreset();
      return;
    }

    if (sub === 'use') {
      const id = tokens[1];
      if (!id) {
        this.feed.addNotice('warn', 'Usage: $preset use <name>');
        this.refreshUi();
        return;
      }
      const preset = this.app.agents.getAgentPreset(id);
      if (!preset) {
        throw new Error(`Agent preset '${id}' not found. Run $preset list to inspect saved presets.`);
      }
      this.applyAgentPreset(preset);
      return;
    }

    if (sub === 'save') {
      const id = tokens[1];
      if (!id) {
        this.feed.addNotice('warn', 'Usage: $preset save <name> [--label "..."] [--desc "..."]');
        this.refreshUi();
        return;
      }
      let label: string | undefined;
      let description: string | undefined;
      for (let i = 2; i < tokens.length; i += 1) {
        if (tokens[i] === '--label' && tokens[i + 1]) {
          label = tokens[i + 1];
          i += 1;
        } else if ((tokens[i] === '--desc' || tokens[i] === '--description') && tokens[i + 1]) {
          description = tokens[i + 1];
          i += 1;
        }
      }
      const activeInfo = this.resolveActiveBindingInfo();
      if (!activeInfo.harnessKind) {
        throw new Error('No active agent or provider configured yet. Configure one with $agent or $provider first.');
      }
      const binding: AgentBinding =
        activeInfo.harnessKind === 'acp'
          ? {
              harnessKind: 'acp',
              ...(activeInfo.acpAgentId ? { acpAgentId: activeInfo.acpAgentId } : {}),
              ...(activeInfo.model ?? activeInfo.effectiveModel
                ? { model: activeInfo.model ?? activeInfo.effectiveModel }
                : {}),
            }
          : {
              harnessKind: activeInfo.harnessKind,
              ...(activeInfo.providerId ? { providerId: activeInfo.providerId } : {}),
              ...(activeInfo.model ? { model: activeInfo.model } : {}),
            };
      const saved = this.app.agents.saveAgentPreset({
        id,
        ...(label ? { label } : {}),
        binding,
        reasoningEffort: this.reasoningEffort,
        ...(description ? { description } : {}),
        domain: this.domain,
        activate: true,
      });
      this.bindingOverride = toAgentPresetBinding(saved, { permissionMode: this.permissionMode });
      this.activePresetId = saved.id;
      this.feed.addNotice(
        'ok',
        `Saved preset '${saved.id}' → ${formatAgentPresetSpec(saved)}`,
        'Use Shift+Tab to cycle presets, or pick it in Ctrl+G ($agent) and $role.',
      );
      this.refreshUi();
      return;
    }

    if (sub === 'add' || sub === 'set') {
      const id = tokens[1];
      const spec = tokens[2];
      if (!id || !spec) {
        this.feed.addNotice(
          'warn',
          'Usage: $preset add <name> <native|pi|acp>:<id>[@model] [--effort <off|low|medium|high>] [--label "..."] [--desc "..."]',
        );
        this.refreshUi();
        return;
      }
      let effort: ReasoningEffort = this.reasoningEffort;
      let modelOverride: string | undefined;
      let label: string | undefined;
      let description: string | undefined;
      for (let i = 3; i < tokens.length; i += 1) {
        if ((tokens[i] === '--effort' || tokens[i] === '-e') && tokens[i + 1]) {
          effort = parseReasoningEffortStrict(tokens[i + 1]!);
          i += 1;
        } else if ((tokens[i] === '--model' || tokens[i] === '-m') && tokens[i + 1]) {
          modelOverride = tokens[i + 1];
          i += 1;
        } else if (tokens[i] === '--label' && tokens[i + 1]) {
          label = tokens[i + 1];
          i += 1;
        } else if ((tokens[i] === '--desc' || tokens[i] === '--description') && tokens[i + 1]) {
          description = tokens[i + 1];
          i += 1;
        }
      }
      const parsed = parseBindingSpec(spec, { ...(modelOverride ? { model: modelOverride } : {}) });
      const saved = this.app.agents.saveAgentPreset({
        id,
        ...(label ? { label } : {}),
        binding: parsed,
        reasoningEffort: effort,
        ...(description ? { description } : {}),
        domain: this.domain,
      });
      this.syncActivePresetState();
      this.feed.addNotice('ok', `Saved preset '${saved.id}' → ${formatAgentPresetSpec(saved)}`);
      this.refreshUi();
      return;
    }

    if (sub === 'remove' || sub === 'rm' || sub === 'del' || sub === 'delete') {
      const id = tokens[1];
      if (!id) {
        this.feed.addNotice('warn', 'Usage: $preset remove <name>');
        this.refreshUi();
        return;
      }
      const res = this.app.agents.removeAgentPreset(id);
      this.syncActivePresetState();
      this.feed.addNotice(
        res.removed ? 'ok' : 'warn',
        res.removed ? `Removed preset '${id}'.` : `Preset '${id}' not found.`,
      );
      this.refreshUi();
      return;
    }

    if (sub === 'move' || sub === 'mv') {
      const id = tokens[1];
      const posRaw = tokens[2];
      if (!id || !posRaw) {
        this.feed.addNotice('warn', 'Usage: $preset move <name> <position>');
        this.refreshUi();
        return;
      }
      const pos = Number.parseInt(posRaw, 10);
      const updated = this.app.agents.moveAgentPreset(id, pos);
      const order = updated.presets.map((p, idx) => `${idx + 1}.${p.id}`).join('  ');
      this.feed.addNotice('ok', `Reordered presets → ${order}`);
      this.refreshUi();
      return;
    }

    // Bare shorthand: `$preset <id>` switches directly if `<id>` is a saved preset
    const directPreset = this.app.agents.getAgentPreset(sub);
    if (directPreset && tokens.length === 1) {
      this.applyAgentPreset(directPreset);
      return;
    }

    this.feed.addNotice(
      'warn',
      'Usage: $preset [list | use <name> | save <name> | add <name> <spec> [--effort <level>] | remove <name> | move <name> <pos> | next]',
    );
    this.refreshUi();
  }

  /**
   * Dedicated Model selector (Ctrl+L / $model): strictly lists models for the
   * currently active agent (either active Provider models for native/pi, or
   * probed models advertised by the active ACP agent).
   */
  private async openModelPicker(
    targetSubtaskKey?: string,
    pickerOpts?: { readonly allProviders?: boolean; readonly forceRefresh?: boolean },
  ): Promise<void> {
    const activeInfo = this.resolveActiveBindingInfo();

    // Branch A: Active agent is an ACP coding agent -> instant local config/cache first, live ACP probe on demand
    if (!targetSubtaskKey && activeInfo.harnessKind === 'acp' && activeInfo.acpAgentId) {
      const acpId = activeInfo.acpAgentId;
      let state = pickerOpts?.forceRefresh ? undefined : this.acpModelsCache.get(acpId);
      if (!state) {
        if (pickerOpts?.forceRefresh) {
          this.setBusy(true, `Probing live ACP models for ${acpId}`);
        }
        try {
          state = await this.app.agents.listAcpModels(acpId, this.currentCwd(), {
            forceLiveProbe: Boolean(pickerOpts?.forceRefresh),
          });
          this.acpModelsCache.set(acpId, state);
          this.refreshUi();
        } catch (err) {
          this.feed.addNotice(
            'warn',
            `Could not load models for acp:${acpId}`,
            `${err instanceof Error ? err.message : String(err)}\nYou can still specify a model directly via $model <modelId>, or switch agent with Ctrl+G.`,
          );
          this.refreshUi();
          return;
        } finally {
          if (pickerOpts?.forceRefresh) {
            this.setBusy(false);
          }
        }
      }

      const items: PickerItem<string>[] = [
        {
          id: '__acp_default__',
          group: 'DEFAULT',
          label: state.currentModelId ? `default (${state.currentModelId})` : 'default',
          description: `Let acp:${acpId} use its own default model`,
          ...(!activeInfo.model ? { badge: 'active' } : {}),
          value: '__acp_default__',
        },
        ...state.availableModels.map((m) => ({
          id: m.id,
          group: 'MODEL',
          label: m.id,
          description: [m.name !== m.id ? m.name : '', m.description].filter(Boolean).join(' · ') || `acp:${acpId}`,
          ...(activeInfo.model === m.id || (!activeInfo.model && state.currentModelId === m.id)
            ? { badge: 'active' }
            : {}),
          value: m.id,
        })),
        {
          id: '__refresh_acp_models__',
          group: 'SYNC',
          label: `↻ Probe live ACP process (${acpId})`,
          description: 'Spawn live ACP probe & merge with local config (slower)',
          value: '__refresh_acp_models__',
        },
      ];

      const sourceLabel = state.detail ?? state.source;
      const modal = new FuzzyPickerModal(
        `Select Model (acp:${acpId})`,
        items,
        (picked) => {
          this.closeOverlay();
          if (picked.value === '__refresh_acp_models__') {
            void this.openModelPicker(undefined, { forceRefresh: true });
            return;
          }
          const isDefault = picked.value === '__acp_default__';
          const selectedModel = isDefault ? undefined : picked.value;
          const nextBinding: AgentBinding = {
            harnessKind: 'acp',
            acpAgentId: acpId,
            ...(selectedModel ? { model: selectedModel } : {}),
            permissionMode: this.permissionMode,
          };
          const modelDisplay = selectedModel ? `acp:${acpId}@${selectedModel}` : `acp:${acpId} default`;
          const keptEffort = this.reasoningEffort;
          this.openEffortPicker({
            title: `Select Effort (${modelDisplay})`,
            subtitle: `Step 2/2 · Esc keeps think:${keptEffort}`,
            currentEffort: keptEffort,
            onSelect: (effort) => {
              this.reasoningEffort = effort;
              this.app.updateUiPreferences({ reasoningEffort: effort });
              this.bindingOverride = {
                ...nextBinding,
                reasoningEffort: effort,
              };
              this.syncActivePresetState();
              this.feed.addNotice(
                'ok',
                isDefault
                  ? `Model reset to acp:${acpId} default · think:${effort}`
                  : `Active model → acp:${acpId}@${selectedModel} · think:${effort}`,
                undefined,
                { dedupKey: 'pref:model' },
              );
              this.refreshUi();
            },
            onCancel: () => {
              this.bindingOverride = {
                ...nextBinding,
                reasoningEffort: keptEffort,
              };
              this.syncActivePresetState();
              this.feed.addNotice(
                'ok',
                isDefault
                  ? `Model reset to acp:${acpId} default (kept think:${keptEffort})`
                  : `Active model → acp:${acpId}@${selectedModel} (kept think:${keptEffort})`,
                undefined,
                { dedupKey: 'pref:model' },
              );
              this.refreshUi();
            },
          });
        },
        () => this.closeOverlay(),
        () => this.tui.requestRender(),
        state.availableModels.length > 0
          ? `Step 1/2 · ${state.availableModels.length} model(s) · ${sourceLabel}`
          : 'Step 1/2 · No local or advertised model list found',
      );
      this.openOverlay(modal, '82%');
      return;
    }

    // Branch B: Built-in LLM harness (native / pi) -> show active Provider models only
    const enabledProviders = this.app.agents.listProviders().filter((p) => p.enabled);
    const activeProvider = this.app.agents.getActiveProvider();
    const engine: LlmHarnessKind =
      activeInfo.harnessKind === 'pi' ? 'pi' : activeInfo.harnessKind === 'native' ? 'native' : this.llmHarnessKind;

    const providersToShow = pickerOpts?.allProviders
      ? enabledProviders
      : activeProvider
        ? [activeProvider]
        : enabledProviders.slice(0, 1);

    const items: PickerItem<string>[] = [];

    for (const p of providersToShow) {
      const models = p.models.length > 0 ? p.models : [p.defaultModel];
      for (const m of models) {
        const meta = this.app.agents.getModelMetadata(p.id, m);
        const metaTags: string[] = [];
        if (meta?.contextWindow) metaTags.push(`${formatTokenCount(meta.contextWindow)} ctx`);
        if (meta?.reasoning) metaTags.push('reasoning');
        const label = pickerOpts?.allProviders ? `${p.id} / ${m}` : m;
        const descParts = [
          p.id,
          ...metaTags,
          ...(m === p.defaultModel ? ['default'] : []),
        ];
        items.push({
          id: `${engine}:${p.id}@${m}`,
          group: 'MODEL',
          label,
          description: descParts.join(' · '),
          ...(activeInfo.providerId === p.id && activeInfo.model === m ? { badge: 'active' } : {}),
          value: `${engine}:${p.id}@${m}`,
        });
      }
    }

    if (!targetSubtaskKey && !pickerOpts?.allProviders && enabledProviders.length > 1) {
      items.push({
        id: '__show_all_providers__',
        group: 'MORE',
        label: `Show models from all ${enabledProviders.length} enabled providers…`,
        description: 'Expand beyond active provider',
        value: '__show_all_providers__',
      });
    }

    if (items.length === 0) {
      this.feed.addNotice(
        'warn',
        'No LLM providers configured for built-in harness.',
        'Run $provider to add from models.dev or senv, or press Ctrl+G to connect a local ACP agent.',
      );
      this.refreshUi();
      return;
    }

    const scopeSubtitle = pickerOpts?.allProviders
      ? `Step 1/2 · All ${enabledProviders.length} providers · ${engine}`
      : activeProvider
        ? `Step 1/2 · Provider: ${activeProvider.id} · ${engine}`
        : `Step 1/2 · Engine: ${engine}`;

    const modal = new FuzzyPickerModal(
      targetSubtaskKey ? `Select Model for ${targetSubtaskKey}` : 'Select Model',
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value === '__show_all_providers__') {
          void this.openModelPicker(targetSubtaskKey, { allProviders: true });
          return;
        }
        try {
          const parsed = parseBindingSpec(picked.value, { permissionMode: this.permissionMode });
          const targetSubtask =
            targetSubtaskKey && this.activeTask
              ? this.app.store.getSubtaskByKey(this.activeTask.id, targetSubtaskKey)
              : undefined;
          const keptEffort: ReasoningEffort =
            targetSubtaskKey && targetSubtask?.binding?.reasoningEffort
              ? targetSubtask.binding.reasoningEffort
              : this.reasoningEffort;

          const applyModelAndEffort = (chosenEffort: ReasoningEffort | undefined): void => {
            try {
              if (targetSubtaskKey && this.activeTask) {
                const subBinding: AgentBinding = {
                  ...stripBindingPermission(parsed),
                  ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
                };
                const updated = this.app.orchestrator.assignSubtask(
                  this.activeTask.id,
                  targetSubtaskKey,
                  subBinding,
                );
                this.feed.addNotice('ok', `Assigned ${updated.key} → ${formatBinding(updated.binding)}`);
              } else {
                const finalEffort = chosenEffort ?? keptEffort;
                if (chosenEffort) {
                  this.reasoningEffort = chosenEffort;
                  this.app.updateUiPreferences({ reasoningEffort: chosenEffort });
                }
                if (parsed.providerId) {
                  this.app.agents.useProvider(parsed.providerId);
                  if (parsed.model) {
                    this.app.agents.updateHarnixSettings(
                      parsed.harnessKind === 'pi'
                        ? { pi: { providerInstanceId: parsed.providerId, model: parsed.model } }
                        : { native: { providerInstanceId: parsed.providerId, model: parsed.model } },
                    );
                  }
                }
                this.bindingOverride = {
                  ...parsed,
                  reasoningEffort: finalEffort,
                };
                this.syncActivePresetState();
                this.feed.addNotice(
                  'ok',
                  chosenEffort
                    ? `Active model → ${formatBinding(this.bindingOverride)}`
                    : `Active model → ${formatBinding(parsed)} (kept think:${keptEffort})`,
                  undefined,
                  { dedupKey: 'pref:model' },
                );
              }
            } catch (err) {
              this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
            }
            this.refreshUi();
          };

          const label = `${parsed.providerId ?? parsed.harnessKind}@${parsed.model ?? 'default'}`;
          this.openEffortPicker({
            title: targetSubtaskKey
              ? `Select Effort for ${targetSubtaskKey} (${label})`
              : `Select Effort (${label})`,
            subtitle: `Step 2/2 · Esc keeps think:${keptEffort}`,
            currentEffort: keptEffort,
            onSelect: (effort) => applyModelAndEffort(effort),
            onCancel: () => applyModelAndEffort(undefined),
          });
        } catch (err) {
          this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
          this.refreshUi();
        }
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      scopeSubtitle,
    );
    this.openOverlay(modal, '82%');
  }

  private async openProviderHub(): Promise<void> {
    const providers = this.app.agents.listProviders();
    const activeId = this.app.agents.getActiveProviderId();
    const catStatus = this.app.agents.getCatalogStatus();

    const items: PickerItem<string>[] = [
      ...providers.map((p) => ({
        id: `use:${p.id}`,
        group: p.id === activeId ? 'ACTIVE' : p.enabled ? 'PROV' : 'OFF',
        label: p.id,
        description: `${p.defaultModel} (${p.models.length} models) · ${p.baseUrl}`,
        ...(p.id === activeId ? { badge: 'active' } : {}),
        value: `use:${p.id}`,
      })),
      {
        id: '__catalog__',
        group: 'ADD',
        label: '+ Add 3rd-party provider from models.dev catalog…',
        description: catStatus.cached
          ? `${catStatus.providerCount} providers / ${catStatus.modelCount} models cached`
          : 'Fetch latest provider & model catalog from models.dev',
        value: '__catalog__',
      },
      {
        id: '__senv__',
        group: 'SENV',
        label: '+ Import provider from senv…',
        description: 'Pick one or all providers from local `senv ai provider` (zero plaintext keys)',
        value: '__senv__',
      },
      {
        id: '__refresh_catalog__',
        group: 'SYNC',
        label: '↻ Refresh models.dev catalog cache',
        description: catStatus.fetchedAt
          ? `Last synced ${formatRelativeTime(catStatus.fetchedAt)}`
          : 'Download https://models.dev/api.json',
        value: '__refresh_catalog__',
      },
    ];

    const modal = new FuzzyPickerModal(
      'Providers',
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value === '__catalog__') {
          void this.openCatalogProviderPicker();
          return;
        }
        if (picked.value === '__senv__') {
          void this.openSenvImportPicker();
          return;
        }
        if (picked.value === '__refresh_catalog__') {
          void this.handleSlashCommand('$provider refresh');
          return;
        }
        if (picked.value.startsWith('use:')) {
          const targetId = picked.value.slice(4);
          this.activateProviderInUi(targetId);
        }
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      activeId ? `Active: ${activeId}` : 'Select or add a provider',
    );
    this.openOverlay(modal, '84%');
  }

  private activateProviderInUi(providerId: string): void {
    try {
      const prov = this.app.agents.useProvider(providerId);
      this.bindingOverride = {
        harnessKind: this.llmHarnessKind,
        providerId: prov.id,
        model: prov.defaultModel,
        permissionMode: this.permissionMode,
      };
      this.syncActivePresetState();
      this.feed.addNotice(
        'ok',
        `Active provider → ${prov.id} (${prov.defaultModel}, ${prov.models.length} models)`,
        'Press Ctrl+L to pick models from this provider.',
      );
      void this.refreshWorkspaceAndDiagnostics();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
    }
    this.refreshUi();
  }

  private async openCatalogProviderPicker(query?: string): Promise<void> {
    this.setBusy(true, 'Loading models.dev catalog');
    let status;
    try {
      status = await this.app.agents.ensureCatalogLoaded(true);
    } finally {
      this.setBusy(false);
    }

    const catalogProviders = this.app.agents.listCatalogProviders({
      ...(query ? { query } : {}),
      requireBaseUrl: true,
    });

    if (catalogProviders.length === 0) {
      this.feed.addNotice('warn', 'No matching providers found in models.dev catalog.');
      this.refreshUi();
      return;
    }

    const items: PickerItem<string>[] = catalogProviders.map((cp) => {
      const readyEnv = cp.env.find((e) => Boolean(process.env[e]?.trim()));
      const envTag = readyEnv
        ? `env:${readyEnv} ready`
        : cp.env[0]
          ? `needs ${cp.env[0]}`
          : 'custom key';
      return {
        id: cp.id,
        group: cp.kind === 'anthropic' ? 'ANTH' : 'OAI',
        label: `${cp.id} (${cp.name})`,
        description: `${cp.models.length} models · ${envTag} · ${cp.defaultBaseUrl}`,
        ...(readyEnv ? { badge: 'ready' } : {}),
        value: cp.id,
      };
    });

    const modal = new FuzzyPickerModal(
      'models.dev Provider Catalog',
      items,
      (picked) => {
        this.closeOverlay();
        try {
          const added = this.app.agents.addProviderFromCatalog(picked.value, { activate: true });
          this.bindingOverride = {
            harnessKind: this.llmHarnessKind,
            providerId: added.id,
            model: added.defaultModel,
            permissionMode: this.permissionMode,
          };
          const envNote = added.apiKeyEnv
            ? process.env[added.apiKeyEnv]?.trim()
              ? `Using env ${added.apiKeyEnv} (detected).`
              : `Export ${added.apiKeyEnv} in your shell (or run \`orc provider add ${added.id} --api-key ...\`).`
            : 'Configure API credentials before sending requests.';
          this.feed.addNotice(
            'ok',
            `Added & activated '${added.id}' (${added.models.length} models, default ${added.defaultModel})`,
            `${envNote}\nPress Ctrl+L to choose a model from ${added.id}.`,
          );
          void this.refreshWorkspaceAndDiagnostics();
        } catch (err) {
          this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        }
        this.refreshUi();
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      status.cached ? `${status.providerCount} providers cached` : 'offline fallback',
    );
    this.openOverlay(modal, '86%');
  }

  private async openSenvImportPicker(): Promise<void> {
    this.setBusy(true, 'Loading senv providers');
    let profiles;
    try {
      profiles = await this.app.agents.listSenvProviders();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
      return;
    } finally {
      this.setBusy(false);
    }

    if (profiles.length === 0) {
      this.feed.addNotice(
        'warn',
        'No LLM providers found in `senv ai provider`.',
        'Add one with `senv ai provider add <alias> ...` first.',
      );
      this.refreshUi();
      return;
    }

    const items: PickerItem<string>[] = [
      ...profiles.map((p) => ({
        id: p.alias,
        group: 'SENV',
        label: p.alias,
        description: `${p.defaultModel} (${p.models.length} models) · ${p.baseUrl}`,
        value: p.alias,
      })),
      {
        id: '__all__',
        group: 'ALL',
        label: `Import all ${profiles.length} senv providers`,
        description: 'Sync all profiles (active provider stays focused in Ctrl+L)',
        value: '__all__',
      },
    ];

    const modal = new FuzzyPickerModal(
      'Import Provider from senv',
      items,
      (picked) => {
        this.closeOverlay();
        const cmd = picked.value === '__all__' ? '$provider senv --all' : `$provider senv ${picked.value}`;
        void this.handleSlashCommand(cmd);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      'Select one to import & activate',
    );
    this.openOverlay(modal, '84%');
  }

  private buildCandidateBindingItems(options: {
    readonly includeInherit?: boolean;
    readonly currentBinding?: AgentBinding;
  } = {}): PickerItem<{ readonly kind: 'inherit' } | { readonly kind: 'binding'; readonly binding: AgentBinding }>[] {
    const items: PickerItem<
      { readonly kind: 'inherit' } | { readonly kind: 'binding'; readonly binding: AgentBinding }
    >[] = [];

    // Saved Agent + Model + Effort presets pinned at very top for one-click role/council binding
    const presets = this.app.agents.listAgentPresets();
    for (const preset of presets) {
      const binding = toAgentPresetBinding(preset);
      const isCurrent = Boolean(
        options.currentBinding &&
          doesBindingMatchPreset(preset, {
            harnessKind: options.currentBinding.harnessKind,
            ...(options.currentBinding.providerId ? { providerId: options.currentBinding.providerId } : {}),
            ...(options.currentBinding.acpAgentId ? { acpAgentId: options.currentBinding.acpAgentId } : {}),
            ...(options.currentBinding.model ? { model: options.currentBinding.model } : {}),
            ...(options.currentBinding.reasoningEffort
              ? { reasoningEffort: options.currentBinding.reasoningEffort }
              : {}),
          }),
      );
      items.push({
        id: `preset:${preset.id}`,
        group: 'PRESET',
        label: preset.label ? `${preset.id} (${preset.label})` : preset.id,
        description: [formatAgentPresetSpec(preset), preset.description].filter(Boolean).join(' · '),
        ...(isCurrent ? { badge: 'active' } : {}),
        value: { kind: 'binding', binding },
      });
    }

    if (options.includeInherit) {
      items.push({
        id: 'inherit',
        group: 'DEFAULT',
        label: 'inherit (domain/global default)',
        description: 'Reset binding to inherit active domain or global default',
        value: { kind: 'inherit' },
      });
    }

    const providers = this.app.agents.listProviders().filter((p) => p.enabled);
    for (const p of providers) {
      const models = p.models.length > 0 ? p.models : [p.defaultModel];
      for (const model of models.slice(0, 12)) {
        for (const kind of ['native', 'pi'] as const) {
          const binding: AgentBinding = { harnessKind: kind, providerId: p.id, model };
          items.push({
            id: `${kind}:${p.id}@${model}`,
            group: kind.toUpperCase(),
            label: `${kind}:${p.id}@${model}`,
            description: `${p.name} (${p.kind})`,
            ...(model === p.defaultModel && kind === 'native' ? { badge: 'default' } : {}),
            value: { kind: 'binding', binding },
          });
        }
      }
    }

    const settings = this.app.agents.getHarnixSettings();
    for (const acp of Object.values(settings.acp.agents).filter((a) => a.enabled)) {
      const binding: AgentBinding = { harnessKind: 'acp', acpAgentId: acp.id };
      items.push({
        id: `acp:${acp.id}`,
        group: 'ACP',
        label: `acp:${acp.id}`,
        description: `${acp.name} (${acp.command})`,
        value: { kind: 'binding', binding },
      });
    }
    return items;
  }

  private openRoleStudioPicker(): void {
    const roles = this.app.roles.listRoles(this.domain);
    const items: PickerItem<RoleId>[] = roles.map((r) => ({
      id: r.id,
      group: r.permissionPolicy === 'readonly' ? 'RO' : 'RW',
      label: `@${r.id} (${r.spec.name} · ${r.spec.titleZh})`,
      description: `${r.effectiveLabel} — ${r.spec.summary}`,
      badge: r.inherited ? 'inherit' : 'custom',
      value: r.id,
    }));

    const modal = new FuzzyPickerModal(
      'Specialist Roles & Council (harness+model)',
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value === 'council') {
          this.openCouncilManagerPicker();
        } else if (isSingleBindingRoleId(picked.value)) {
          this.openRoleBindingPicker(picked.value);
        }
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      'Select a role to bind harness+model or manage Council seats',
    );
    this.openOverlay(modal, '88%');
  }

  private openRoleBindingPicker(roleId: SingleBindingRoleId): void {
    const spec = BUILT_IN_ROLE_SPECS[roleId];
    const currentBinding = this.app.roles.getRoleBinding(roleId);
    const items = this.buildCandidateBindingItems({
      includeInherit: true,
      ...(currentBinding ? { currentBinding } : {}),
    });
    const modal = new FuzzyPickerModal(
      `Bind @${roleId} (${spec.name} · ${spec.titleZh})`,
      items,
      (picked) => {
        this.closeOverlay();
        try {
          if (picked.value.kind === 'inherit') {
            const view = this.app.roles.resetRole(roleId, this.domain);
            this.feed.addNotice('ok', `Reset @${roleId} → ${view.effectiveLabel}`);
          } else {
            const view = this.app.roles.setRoleBinding(roleId, picked.value.binding, {
              domain: this.domain,
            });
            this.feed.addNotice('ok', `Bound @${roleId} → ${view.effectiveLabel}`);
          }
        } catch (err) {
          this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        }
        this.refreshUi();
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      'Pick a saved preset or harness+model combination (or inherit)',
    );
    this.openOverlay(modal, '86%');
  }

  private openCouncilManagerPicker(): void {
    const view = this.app.roles.getRoleView('council', this.domain);
    const council = view.council!;
    type CouncilMenuChoice =
      | { readonly action: 'set_master' }
      | { readonly action: 'add_seat' }
      | { readonly action: 'remove_seat'; readonly name: string }
      | { readonly action: 'show' };

    const items: PickerItem<CouncilMenuChoice>[] = [
      {
        id: 'set_master',
        group: 'MASTER',
        label: `Set Council Master (current: ${council.effectiveMasterLabel})`,
        description: 'Choose synthesis chair harness+model',
        value: { action: 'set_master' },
      },
      {
        id: 'add_seat',
        group: 'SEATS',
        label: `Add Councillor Seat to preset '${council.activePreset}'`,
        description: 'Pick a harness+model seat to query in parallel on @council',
        value: { action: 'add_seat' },
      },
      ...council.seats.map((seat) => ({
        id: `rm:${seat.name}`,
        group: 'REMOVE',
        label: `Remove seat [${seat.name}] · ${formatBinding(seat.binding)}`,
        description: seat.focus ? `Focus: ${seat.focus}` : 'Click to remove seat from preset',
        value: { action: 'remove_seat' as const, name: seat.name },
      })),
      {
        id: 'show',
        group: 'INFO',
        label: 'Show full Council configuration summary',
        description: `Active preset: ${council.activePreset} (${council.enabledSeatCount} enabled seats)`,
        value: { action: 'show' },
      },
    ];

    const modal = new FuzzyPickerModal(
      `Council Manager (preset: ${council.activePreset})`,
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value.action === 'show') {
          this.renderRoleOverviewNotice('council');
          this.refreshUi();
          return;
        }
        if (picked.value.action === 'remove_seat') {
          this.app.roles.removeCouncilSeat(picked.value.name, { domain: this.domain });
          this.feed.addNotice('ok', `Removed Council seat '${picked.value.name}'.`);
          this.refreshUi();
          return;
        }
        if (picked.value.action === 'set_master') {
          const candidates = this.buildCandidateBindingItems({
            includeInherit: true,
            ...(council.masterBinding ? { currentBinding: council.masterBinding } : {}),
          });
          const subModal = new FuzzyPickerModal(
            'Select Council Master (harness+model)',
            candidates,
            (choice) => {
              this.closeOverlay();
              try {
                const updated = this.app.roles.setCouncilMaster(
                  choice.value.kind === 'inherit' ? null : choice.value.binding,
                  { domain: this.domain },
                );
                this.feed.addNotice(
                  'ok',
                  `Council master → ${updated.council?.effectiveMasterLabel ?? 'default'}`,
                );
              } catch (err) {
                this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
              }
              this.refreshUi();
            },
            () => this.closeOverlay(),
            () => this.tui.requestRender(),
          );
          this.openOverlay(subModal, '86%');
          return;
        }
        // add_seat
        const candidates = this.buildCandidateBindingItems({ includeInherit: false });
        const subModal = new FuzzyPickerModal(
          `Add Councillor Seat to '${council.activePreset}'`,
          candidates,
          (choice) => {
            this.closeOverlay();
            if (choice.value.kind !== 'binding') return;
            try {
              const existingNames = new Set(council.seats.map((s) => s.name.toLowerCase()));
              const defaults = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
              let seatName = defaults.find((n) => !existingNames.has(n));
              if (!seatName) {
                seatName = `seat${council.seats.length + 1}`;
              }
              this.app.roles.setCouncilSeat(seatName, choice.value.binding, {
                domain: this.domain,
              });
              this.feed.addNotice(
                'ok',
                `Added Council seat [${seatName}] → ${formatBinding(choice.value.binding)}`,
              );
            } catch (err) {
              this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
            }
            this.refreshUi();
          },
          () => this.closeOverlay(),
          () => this.tui.requestRender(),
        );
        this.openOverlay(subModal, '86%');
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
    );
    this.openOverlay(modal, '88%');
  }

  private renderRoleOverviewNotice(targetRoleId?: RoleId): void {
    const roles = targetRoleId
      ? [this.app.roles.getRoleView(targetRoleId, this.domain)]
      : this.app.roles.listRoles(this.domain);
    const lines: string[] = [];
    for (const r of roles) {
      const perm = r.permissionPolicy === 'readonly' ? 'readonly' : 'workspace';
      lines.push(
        `@${r.id.padEnd(12)} [${perm.padEnd(9)}]  ${r.effectiveLabel}`,
        `  ${r.spec.name} (${r.spec.titleZh}) — ${r.spec.summary}`,
      );
      if (r.council) {
        lines.push(
          `  Preset: ${r.council.activePreset} (all: ${r.council.presetNames.join(', ')}) · Master: ${r.council.effectiveMasterLabel}`,
        );
        if (r.council.seats.length === 0) {
          lines.push('  Seats: (none — add via $role council add <name> <harness:id[@model]>)');
        } else {
          for (const seat of r.council.seats) {
            lines.push(
              `    · [${seat.name}] ${formatBinding(seat.binding)}${seat.focus ? ` (${seat.focus})` : ''}${seat.enabled === false ? ' [disabled]' : ''}`,
            );
          }
        }
      }
    }
    this.feed.addNotice(
      'info',
      targetRoleId ? `Role @${targetRoleId}` : 'Specialist Roles & Council (6 Roles)',
      lines.join('\n'),
    );
  }

  private async handleRoleSlashCommand(rest: string): Promise<void> {
    if (!rest) {
      this.openRoleStudioPicker();
      return;
    }
    const tokens = rest.split(/\s+/u).filter(Boolean);
    const sub = (tokens[0] ?? '').toLowerCase();

    if (sub === 'list' || sub === 'ls') {
      this.renderRoleOverviewNotice();
      this.refreshUi();
      return;
    }

    if (sub === 'show') {
      const roleArg = tokens[1];
      if (!roleArg) {
        this.renderRoleOverviewNotice();
      } else {
        const roleId = this.app.roles.requireRoleId(roleArg);
        this.renderRoleOverviewNotice(roleId);
      }
      this.refreshUi();
      return;
    }

    if (sub === 'set') {
      const roleArg = tokens[1];
      const specArg = tokens[2];
      if (!roleArg || !specArg) {
        this.feed.addNotice(
          'warn',
          'Usage: $role set <orchestrator|explorer|oracle|designer|fixer> <preset|harness:id[@model]|inherit> [--effort <off|low|medium|high>]',
        );
        this.refreshUi();
        return;
      }
      const effortIdx = tokens.indexOf('--effort');
      const effort =
        effortIdx >= 0 && tokens[effortIdx + 1]
          ? parseReasoningEffortStrict(tokens[effortIdx + 1]!)
          : undefined;
      const binding =
        specArg.toLowerCase() === 'inherit'
          ? null
          : this.app.agents.resolveBindingOrPresetSpec(specArg, {
              ...(effort ? { reasoningEffort: effort } : {}),
            }).binding;
      const updated = this.app.roles.setRoleBinding(roleArg, binding, { domain: this.domain });
      this.feed.addNotice('ok', `Role @${updated.id} → ${updated.effectiveLabel}`);
      this.refreshUi();
      return;
    }

    if (sub === 'reset') {
      const target = (tokens[1] ?? '').toLowerCase();
      if (!target) {
        this.feed.addNotice('warn', 'Usage: $role reset <role|all>');
        this.refreshUi();
        return;
      }
      if (target === 'all') {
        this.app.roles.resetAllRoles(this.domain);
        this.feed.addNotice('ok', 'Reset all 6 specialist roles and Council seats to defaults.');
      } else {
        const updated = this.app.roles.resetRole(target, this.domain);
        this.feed.addNotice('ok', `Reset @${updated.id} → ${updated.effectiveLabel}`);
      }
      this.refreshUi();
      return;
    }

    if (sub === 'council') {
      const action = (tokens[1] ?? '').toLowerCase();
      if (!action || action === 'list' || action === 'show') {
        this.renderRoleOverviewNotice('council');
        this.refreshUi();
        return;
      }
      if (action === 'presets') {
        const presets = this.app.roles.listCouncilPresets();
        const body = presets
          .map(
            (p) =>
              `${p.isActive ? '*' : ' '} ${p.name} (${p.seats.length} seats): ${p.seats.map((s) => `${s.name}=${formatBinding(s.binding)}`).join(', ') || '(empty)'}`,
          )
          .join('\n');
        this.feed.addNotice('info', 'Council Presets', body);
        this.refreshUi();
        return;
      }
      if (action === 'preset' && tokens[2]) {
        const updated = this.app.roles.useCouncilPreset(tokens[2], this.domain);
        this.feed.addNotice('ok', `Council active preset → '${updated.council?.activePreset}'`);
        this.refreshUi();
        return;
      }
      if (action === 'master' && tokens[2]) {
        const spec = tokens[2];
        const binding =
          spec.toLowerCase() === 'inherit'
            ? null
            : this.app.agents.resolveBindingOrPresetSpec(spec).binding;
        const updated = this.app.roles.setCouncilMaster(binding, { domain: this.domain });
        this.feed.addNotice(
          'ok',
          `Council master → ${updated.council?.effectiveMasterLabel ?? 'default'}`,
        );
        this.refreshUi();
        return;
      }
      if ((action === 'add' || action === 'add-seat') && tokens[2] && tokens[3]) {
        const seatName = tokens[2];
        const spec = tokens[3];
        const presetIdx = tokens.indexOf('--preset');
        const preset = presetIdx >= 0 ? tokens[presetIdx + 1] : undefined;
        const effortIdx = tokens.indexOf('--effort');
        const effort =
          effortIdx >= 0 && tokens[effortIdx + 1]
            ? parseReasoningEffortStrict(tokens[effortIdx + 1]!)
            : undefined;
        const focusIdx = tokens.indexOf('--focus');
        const focus = focusIdx >= 0 ? tokens.slice(focusIdx + 1).join(' ').trim() : undefined;
        const binding: AgentBinding = this.app.agents.resolveBindingOrPresetSpec(spec, {
          ...(effort ? { reasoningEffort: effort } : {}),
        }).binding;
        this.app.roles.setCouncilSeat(seatName, binding, {
          domain: this.domain,
          ...(preset ? { preset } : {}),
          ...(focus ? { focus } : {}),
        });
        this.feed.addNotice(
          'ok',
          `Added Council seat [${seatName}] → ${formatBinding(binding)}${preset ? ` (preset: ${preset})` : ''}`,
        );
        this.refreshUi();
        return;
      }
      if ((action === 'remove' || action === 'rm' || action === 'remove-seat') && tokens[2]) {
        const presetIdx = tokens.indexOf('--preset');
        const preset = presetIdx >= 0 ? tokens[presetIdx + 1] : undefined;
        const res = this.app.roles.removeCouncilSeat(tokens[2], {
          domain: this.domain,
          ...(preset ? { preset } : {}),
        });
        this.feed.addNotice(
          res.removed ? 'ok' : 'warn',
          res.removed ? `Removed Council seat '${tokens[2]}'.` : `Seat '${tokens[2]}' not found.`,
        );
        this.refreshUi();
        return;
      }
      if (action === 'clear') {
        const presetIdx = tokens.indexOf('--preset');
        const preset = presetIdx >= 0 ? tokens[presetIdx + 1] : undefined;
        this.app.roles.clearCouncilSeats({
          domain: this.domain,
          ...(preset ? { preset } : {}),
        });
        this.feed.addNotice('ok', 'Cleared Council seats.');
        this.refreshUi();
        return;
      }
      this.feed.addNotice(
        'warn',
        'Usage: $role council [list | master <spec|inherit> | add <name> <spec> [--preset <p>] | remove <name> | preset <name> | presets | clear]',
      );
      this.refreshUi();
      return;
    }

    // Convenience: `$role <roleId>` shows that role's detail
    const directRole = this.app.roles.requireRoleId(sub);
    this.renderRoleOverviewNotice(directRole);
    this.refreshUi();
  }

  private openPlanViewer(): void {
    if (!this.activeTask) {
      this.feed.addNotice('warn', 'No active task selected. Use Ctrl+B Board or $task use <code>.');
      this.refreshUi();
      return;
    }
    const plan = this.app.planner.getActivePlan(this.activeTask.id);
    if (!plan) {
      this.feed.addNotice('warn', `Task ${this.activeTask.code} has no plan yet. Run $plan first.`);
      this.refreshUi();
      return;
    }

    const viewer = new PlanViewerComponent(
      this.activeTask,
      plan,
      (action) => {
        this.closeOverlay();
        if (action === 'approve' && this.activeTask) {
          try {
            const res = this.app.planner.approvePlan(this.activeTask.id);
            this.activeTask = res.task;
            this.feed.addNotice(
              'ok',
              `Approved Plan v${res.plan.version} for ${this.activeTask.code}`,
              'Next: run $split to decompose into heterogeneous subtasks.',
            );
          } catch (err) {
            this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
          }
          this.refreshUi();
        } else if (action === 'revise') {
          this.composer.editor.setText('$revise ');
          this.tui.requestRender();
        }
      },
      () => this.tui.requestRender(),
    );
    this.openOverlay(viewer, '90%');
  }

  private openSubtaskPicker(
    title: string,
    onPick: (subtaskKey: string) => void,
  ): void {
    if (!this.activeTask) {
      this.feed.addNotice('warn', 'Select a task first ($task or Ctrl+B Board).');
      this.refreshUi();
      return;
    }
    const subtasks = this.app.orchestrator.listSubtasks(this.activeTask.id);
    if (subtasks.length === 0) {
      this.feed.addNotice('warn', 'No subtasks yet — run $split after approving the plan.');
      this.refreshUi();
      return;
    }
    const items: PickerItem<string>[] = subtasks.map((s) => ({
      id: s.key,
      group: s.status.toUpperCase(),
      label: `${s.key} ${s.title}`,
      description: formatBinding(s.binding),
      ...(s.dependsOn.length > 0 ? { badge: `←${s.dependsOn.join(',')}` } : {}),
      value: s.key,
    }));
    const modal = new FuzzyPickerModal(
      title,
      items,
      (picked) => {
        this.closeOverlay();
        onPick(picked.value);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      this.activeTask.code,
    );
    this.openOverlay(modal, '80%');
  }

  // ---- Stream Event Binding ----

  private attachStreamToFeedItem(
    feedItem: AssistantFeedItem,
    subtaskKey?: string,
  ): (event: HarnessEvent) => void {
    return (event: HarnessEvent) => {
      switch (event.type) {
        case 'thought.delta':
          feedItem.livenessNote = undefined;
          feedItem.suspectedStuck = undefined;
          feedItem.thinking += event.text;
          break;
        case 'text.delta':
          feedItem.livenessNote = undefined;
          feedItem.suspectedStuck = undefined;
          feedItem.text += event.text;
          break;
        case 'tool.started': {
          feedItem.livenessNote = undefined;
          feedItem.suspectedStuck = undefined;
          const toolEntry = {
            id: event.toolCallId,
            name: event.toolName,
            ...(event.title ? { title: event.title } : {}),
            ...(event.input !== undefined ? { input: event.input } : {}),
            status: 'running' as const,
            startedAt: Date.now(),
          };
          feedItem.tools.push(toolEntry);
          if (subtaskKey) {
            this.activeToolBySubtaskKey.set(subtaskKey, event.toolName);
            this.missionStrip.update(this.buildMissionStripState());
          }
          break;
        }
        case 'tool.updated': {
          feedItem.livenessNote = undefined;
          feedItem.suspectedStuck = undefined;
          const existing = feedItem.tools.find((t) => t.id === event.toolCallId);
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
          feedItem.livenessNote = undefined;
          feedItem.suspectedStuck = undefined;
          const existing = feedItem.tools.find((t) => t.id === event.toolCallId);
          if (existing) {
            existing.status = event.isError ? 'error' : 'ok';
            existing.output = event.content;
            existing.durationMs = Date.now() - existing.startedAt;
          }
          if (subtaskKey) {
            this.activeToolBySubtaskKey.delete(subtaskKey);
            this.missionStrip.update(this.buildMissionStripState());
          }
          break;
        }
        case 'permission.resolved': {
          if (event.decision.outcome === 'deny') {
            const matched =
              feedItem.tools.find((t) => t.id === event.requestId) ??
              [...feedItem.tools].reverse().find((t) => t.status === 'running');
            const reason = event.decision.reason ?? 'permission denied';
            if (matched) {
              matched.deniedReason = reason;
            }
          }
          break;
        }
        case 'plan.updated':
          feedItem.planEntries = event.entries;
          break;
        case 'agent.commands_updated':
          this.acpCommands = event.commands;
          this.autocomplete.update(this.buildCompletionSources());
          break;
        case 'agent.liveness': {
          const prevStuck = Boolean(feedItem.suspectedStuck);
          const fgWaitingInput = Boolean(
            event.liveness.waitingForInput ||
              event.liveness.blockedChildren?.some((c) => c.waitingForInput),
          );
          feedItem.livenessNote =
            event.liveness.status === 'active'
              ? undefined
              : (event.liveness.message ?? 'ACP agent active');
          feedItem.suspectedStuck =
            event.liveness.status === 'suspected_stuck' || fgWaitingInput ? true : undefined;
          if (Boolean(feedItem.suspectedStuck) !== prevStuck) {
            this.refreshUi();
          }
          break;
        }
        case 'usage.updated': {
          const tot =
            event.usage.totalTokens ??
            ((event.usage.inputTokens ?? 0) + (event.usage.outputTokens ?? 0));
          if (tot > 0) feedItem.tokens = tot;
          break;
        }
        case 'run.completed':
          feedItem.livenessNote = undefined;
          feedItem.suspectedStuck = undefined;
          break;
        case 'run.failed':
          feedItem.livenessNote = undefined;
          feedItem.suspectedStuck = undefined;
          feedItem.status = 'error';
          feedItem.errorMessage = event.error.message;
          break;
        default:
          break;
      }
      this.tui.requestRender();
    };
  }

  // ---- Input & Command Dispatch ----

  async handleSubmit(rawText: string, options?: { readonly fromQueue?: boolean }): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    this.workspaceLayout.scrollToBottom();

    if (this.busy) {
      await this.handleBusySubmission(trimmed, options);
      return;
    }

    if (!options?.fromQueue) {
      this.composer.editor.addToHistory(trimmed);
    }

    // Local shell passthrough: `!! <cmd>` (inject into next turn) or `! <cmd>`
    if (trimmed.startsWith('!')) {
      const inject = trimmed.startsWith('!!');
      const command = (inject ? trimmed.slice(2) : trimmed.slice(1)).trim();
      if (!command) {
        this.feed.addNotice('warn', 'Usage: !<command> (run locally) or !!<command> (run & attach output to next turn)');
        this.refreshUi();
        return;
      }
      if (inject && !this.activeTask && !this.attachedSubtask && this.isCurrentSessionRunning()) {
        const targetSessionId = this.currentSessionId();
        this.app.sessionRunner.dispatchTurn({
          sessionId: targetSessionId,
          input: trimmed,
          displayInput: trimmed,
          prepareTurn: async () => {
            await this.runLocalShellCommand(command, true);
            return { skip: true };
          },
        });
        this.refreshUi();
        return;
      }
      await this.runLocalShellCommand(command, inject);
      return;
    }

    // Built-in commands (`$cmd ...`)
    if (trimmed.startsWith(COMMAND_INVOKE_PREFIX)) {
      const runningBefore = !this.activeTask && !this.attachedSubtask && this.isCurrentSessionRunning();
      const firstTok = trimmed.slice(1).split(/\s+/u)[0]?.toLowerCase() ?? '';
      const affectsNextTurn = new Set([
        'permission',
        'perm',
        'think',
        'output',
        'model',
        'agent',
        'preset',
        'context',
      ]).has(firstTok);
      const beforeNoticeCount = this.feed.getItems().length;
      await this.handleSlashCommand(trimmed);
      if (runningBefore && affectsNextTurn && !this.closed && this.isCurrentSessionRunning()) {
        this.feed.annotateOkNoticesFrom(beforeNoticeCount, ' (takes effect next turn)');
        this.refreshUi();
      }
      return;
    }

    // Direct specialist / Council invocations (`@council`, `@explorer`, `@oracle`, `@designer`, `@fixer`, `@orchestrator`)
    const roleInvocation = parseRoleInvocation(trimmed);
    if (roleInvocation) {
      if (roleInvocation.roleId === 'orchestrator') {
        this.switchWorkMode('orchestrator');
        if (roleInvocation.prompt) {
          await this.handleOrchestratorPrompt(roleInvocation.prompt);
        }
        return;
      }
      if (roleInvocation.roleId === 'council') {
        if (!roleInvocation.prompt) {
          this.feed.addNotice(
            'warn',
            'Usage: @council <question>  (or @council:<preset> <question>)',
            'Configure seats via $role council add <name> <harness:id[@model]>',
          );
          this.refreshUi();
          return;
        }
        await this.runCouncilTurn(roleInvocation.prompt, roleInvocation.preset, trimmed);
        return;
      }
      if (!roleInvocation.prompt) {
        const spec = BUILT_IN_ROLE_SPECS[roleInvocation.roleId];
        this.feed.addNotice(
          'warn',
          `Usage: @${roleInvocation.roleId} <prompt>`,
          `${spec.name} (${spec.titleZh}): ${spec.summary}`,
        );
        this.refreshUi();
        return;
      }
      await this.runSpecialistTurn(roleInvocation.roleId, roleInvocation.prompt, trimmed);
      return;
    }

    if (this.isTaskDeckMode() && !this.attachedSubtask) {
      await this.handleOrchestratorPrompt(trimmed);
      return;
    }

    await this.sendChatTurn(trimmed);
  }

  private async handleOrchestratorPrompt(userInput: string): Promise<void> {
    // When focused inside a specific Task, run follow-up turns asynchronously on that task's
    // isolated session so the user can watch live output OR switch to other tasks freely.
    if (this.activeTask) {
      await this.dispatchTaskInBackground(userInput, {
        taskRef: this.activeTask.id,
        autoCreated: false,
      });
      return;
    }

    // Sage mode is agent-driven directly inside concurrent Sage sessions — never hijack
    // prompts via regex into background Tasks.
    // Orchestrator mode only auto-dispatches via regex when explicitly opted in (`$task auto on`).
    if (this.conversationMode === 'orchestrator') {
      const autoTrackEnabled = this.app.getUiPreferences().autoTrackOrchestratorTasks;
      if (autoTrackEnabled && this.permissionMode !== 'readonly') {
        const pendingTaskCodes = this.app.handoffs
          .listPending(this.domain.slug)
          .map((h) => h.taskCode);
        const assessment = assessOrchestratorInput(userInput, { pendingTaskCodes });
        if (assessment.shouldDispatchBackground) {
          await this.dispatchTaskInBackground(userInput, {
            assessment,
            autoCreated: true,
          });
          return;
        }
      }
    }

    await this.sendChatTurn(userInput);
  }

  private async dispatchTaskInBackground(
    userInput: string,
    opts: {
      readonly taskRef?: string;
      readonly cwd?: string;
      readonly useWorktree?: boolean;
      readonly baseRef?: string;
      readonly title?: string;
      readonly problem?: string;
      readonly preset?: TaskPreset;
      readonly workflow?: TaskWorkflow;
      readonly tier?: ReturnType<typeof parseTaskTierStrict>;
      readonly assessment?: TaskIntakeAssessment;
      readonly autoCreated?: boolean;
      readonly skipMainUserMessage?: boolean;
      readonly commandText?: string;
      readonly disposition?: {
        readonly actionId?: string;
        readonly actionLabel?: string;
        readonly source?: 'inbox' | 'do' | 'reply';
      };
    } = {},
  ): Promise<void> {
    const deckWorkspaceCwd =
      this.conversationMode === 'sage'
        ? this.sageSession.cwd
        : this.conversationMode === 'orchestrator'
          ? this.orchestratorSession.cwd
          : this.chatSession.cwd;
    const effectiveCwd = opts.cwd ?? (opts.taskRef ? this.currentCwd() : deckWorkspaceCwd);
    const atRes = await this.app.workspace.resolveAtReferences(effectiveCwd, userInput);
    for (const w of atRes.warnings) {
      this.feed.addNotice('warn', w);
    }

    let finalInput = atRes.augmentedInput;
    if (this.pendingShellContext) {
      finalInput = `${finalInput}\n\n${this.pendingShellContext}`;
      this.pendingShellContext = undefined;
    }

    const knownSkills =
      this.workspaceSnapshot?.skills ??
      (userInput.includes(SKILL_INVOKE_PREFIX)
        ? await this.app.workspace.listSkills(effectiveCwd)
        : []);
    const mentionedSkills = extractSkillMentionNames(
      userInput,
      new Set(knownSkills.map((s) => s.name)),
    );
    const attachedFiles = atRes.references.map((r) => r.relPath);
    const agentLabel = this.resolveActiveAgentLabel();
    const processControl = this.buildProcessControlPort();

    const dispChoiceLabel =
      opts.disposition?.actionId && opts.disposition?.actionLabel
        ? `[${opts.disposition.actionId}] ${opts.disposition.actionLabel}`
        : opts.disposition?.actionLabel;

    // Record disposition notice in the target task window BEFORE dispatchTaskTurn runs so it
    // lands strictly ahead of the newly persisted follow-up user message in chronological order.
    const existingTarget = opts.taskRef ? this.app.store.getTaskByRef(opts.taskRef) : undefined;
    if (opts.disposition && existingTarget) {
      const taskDispTitle = dispChoiceLabel
        ? `已选择处置 ${dispChoiceLabel} → ${existingTarget.code}: ${existingTarget.title}`
        : `已发送处置回复 → ${existingTarget.code}: ${existingTarget.title}`;
      this.appendToSessionFeed(
        existingTarget.orchestratorSessionId,
        (feed) => {
          feed.addNotice('ok', taskDispTitle);
        },
        {
          trackMode: 'task',
          historyLabel: existingTarget.code,
          excludeTaskCode: existingTarget.code,
        },
      );
    }

    // Capture task identity lazily via closure once created so approval prompts carry [P-x]
    let resolvedTaskMeta: ApprovalSourceMeta = {};
    const onAskPermission: InteractivePermissionPrompt = (req, kind) =>
      this.createPermissionPrompt(resolvedTaskMeta)(req, kind);

    const effectiveWorkflow: TaskWorkflow | undefined =
      opts.workflow ??
      (!opts.taskRef && !opts.preset && this.conversationMode === 'sage' ? 'sage' : undefined);
    const originSessionId =
      this.conversationMode === 'sage' ? this.sageSession.id : this.orchestratorSession.id;

    const handle = this.app.backgroundTasks.dispatchTaskTurn({
      ...(opts.taskRef ? { taskRef: opts.taskRef } : {}),
      domainSlug: this.domain.slug,
      ...(opts.title ? { title: opts.title } : opts.assessment ? { title: opts.assessment.suggestedTitle } : {}),
      ...(opts.problem ? { problem: opts.problem } : { problem: userInput }),
      cwd: effectiveCwd,
      ...(opts.useWorktree !== undefined ? { useWorktree: opts.useWorktree } : {}),
      ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
      ...(opts.preset ? { preset: opts.preset } : {}),
      ...(effectiveWorkflow ? { workflow: effectiveWorkflow } : {}),
      ...(opts.tier
        ? { tier: opts.tier }
        : !opts.preset && opts.assessment
          ? { tier: opts.assessment.recommendedTier, policy: opts.assessment.recommendedPolicy }
          : {}),
      autoCreated: opts.autoCreated ?? false,
      ...(opts.assessment && !effectiveWorkflow ? { routeReason: opts.assessment.routeReason } : {}),
      originSessionId,
      input: finalInput,
      displayInput: userInput,
      attachedFiles,
      activatedSkills: mentionedSkills,
      ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
      agentLabel,
      permissionMode: this.permissionMode,
      reasoningEffort: this.reasoningEffort,
      outputMode: this.outputMode,
      injectWorkspaceContext: this.injectWorkspaceContext,
      processControl,
      mcpProvider: this.buildTaskMcpProvider(),
      onAskPermission,
    });

    resolvedTaskMeta = {
      taskId: handle.task.id,
      taskCode: handle.task.code,
      taskTitle: handle.task.title,
    };

    const mainId = this.mainSessionId();
    const viewingTargetTask = Boolean(this.activeTask && this.activeTask.id === handle.task.id);
    const cleanHandleTitle = sanitizeInlineText(handle.task.title);
    if (viewingTargetTask) {
      this.activeTask = handle.task;
      this.feed.pruneNoticesByDedupKey('nav:enter-task');
      if (handle.queuedFollowUp) {
        this.feed.addNotice(
          'info',
          `Queued follow-up #${handle.queuePosition} for ${handle.task.code}`,
          'Will run automatically once the current background turn finishes (Ctrl+R to switch tasks).',
        );
      } else {
        const liveView = this.app.backgroundTasks.getLiveView(handle.task.id);
        if (liveView) {
          this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode(), {
            forceUserMessage: true,
          });
        }
      }
      this.workspaceLayout.scrollToBottom();

      // Mirror disposition choice to Main Session so returning via Ctrl+X shows what was selected
      if (opts.disposition && mainId !== this.activeFeedSessionId) {
        const mainDispTitle = dispChoiceLabel
          ? `已选择处置 ${dispChoiceLabel} → ${handle.task.code}: ${cleanHandleTitle}`
          : `已发送处置回复 → ${handle.task.code}: ${cleanHandleTitle}`;
        this.appendToSessionFeed(mainId, (feed, trackMode) => {
          feed.addUserMessage(
            userInput,
            trackMode,
            attachedFiles,
            mentionedSkills,
            [{ code: handle.task.code, title: cleanHandleTitle }],
            { foreignTaskDispatch: true },
          );
          feed.addNotice(
            'ok',
            mainDispTitle,
            handle.queuedFollowUp
              ? `Queued follow-up #${handle.queuePosition} for ${handle.task.code}.`
              : 'Running in background — press Ctrl+R to view live output.',
          );
        });
      }
    } else {
      const viewingOtherTask = Boolean(this.activeTask);
      const presetBadge = formatTaskPresetBadge(handle.task.policy, handle.task.status);
      const badgeStr = presetBadge ? `${presetBadge} · ${handle.task.tier}` : handle.task.tier;
      const noticeTone: NoticeFeedItem['tone'] = opts.disposition ? 'ok' : 'info';
      const label = opts.disposition
        ? dispChoiceLabel
          ? `已选择处置 ${dispChoiceLabel} → ${handle.task.code}: ${cleanHandleTitle}`
          : `已发送处置回复 → ${handle.task.code}: ${cleanHandleTitle}`
        : handle.task.autoCreated
          ? `Auto-tracked task ${handle.task.code} [${badgeStr}] (${formatTaskPolicyCompact(handle.task.policy)} · background): ${cleanHandleTitle}`
          : opts.preset
            ? `Dispatched $${opts.preset} task ${handle.task.code} [${badgeStr}] (${formatTaskPolicyCompact(handle.task.policy)}): ${cleanHandleTitle}`
            : `Dispatched background task ${handle.task.code} [${badgeStr}] (${formatTaskPolicyCompact(handle.task.policy)}): ${cleanHandleTitle}`;
      const mainBodyParts = [
        ...(opts.disposition && this.isBusy() ? [`回复内容：${userInput}`] : []),
        ...(handle.task.routeReason && !opts.disposition ? [handle.task.routeReason] : []),
        ...(handle.queuedFollowUp
          ? [`Queued follow-up #${handle.queuePosition} for ${handle.task.code}.`]
          : ['Running in background — main window stays ready; press Ctrl+R to view live output.']),
      ];

      if (viewingOtherTask) {
        // Inside another task window (e.g. viewing P-28 while launching P-30 via $ship/$task bg):
        // keep the current task's transcript clean with a transient receipt notice only, and mirror
        // the persistent dispatch entry to Main Session.
        const rawCmd = opts.commandText ? sanitizeInlineText(opts.commandText) : undefined;
        const taskWindowBodyParts = [
          ...(opts.disposition
            ? [`回复内容：${userInput}`]
            : rawCmd
              ? [`Command: ${rawCmd.length > 100 ? `${rawCmd.slice(0, 99).trimEnd()}…` : rawCmd}`]
              : []),
          ...(handle.task.routeReason && !opts.disposition ? [handle.task.routeReason] : []),
          ...(handle.queuedFollowUp
            ? [`Queued follow-up #${handle.queuePosition} for ${handle.task.code}.`]
            : [
                `Running in background — staying in ${this.activeTask!.code}; press Ctrl+R to switch tasks.`,
              ]),
        ];
        this.feed.addNotice(noticeTone, label, taskWindowBodyParts.join('\n'), {
          transient: true,
        });
        this.workspaceLayout.scrollToBottom();

        if (mainId !== this.activeFeedSessionId) {
          this.appendToSessionFeed(mainId, (feed, trackMode) => {
            feed.addUserMessage(
              userInput,
              trackMode,
              attachedFiles,
              mentionedSkills,
              [{ code: handle.task.code, title: cleanHandleTitle }],
              { foreignTaskDispatch: true },
            );
            feed.addNotice(
              noticeTone,
              label,
              opts.disposition
                ? handle.queuedFollowUp
                  ? `Queued follow-up #${handle.queuePosition} for ${handle.task.code}.`
                  : 'Running in background — press Ctrl+R to view live output.'
                : mainBodyParts.join('\n'),
            );
          });
        }
      } else {
        if (!this.busy && !opts.skipMainUserMessage) {
          this.feed.addUserMessage(
            userInput,
            this.currentTrackMode(),
            attachedFiles,
            mentionedSkills,
            [{ code: handle.task.code, title: cleanHandleTitle }],
            { foreignTaskDispatch: true },
          );
        }
        this.feed.addNotice(noticeTone, label, mainBodyParts.join('\n'));
        this.workspaceLayout.scrollToBottom();
      }
    }

    this.syncWorkingIndicators();
    this.refreshUi();
  }

  private async handleBusySubmission(
    trimmed: string,
    options?: { readonly fromQueue?: boolean },
  ): Promise<void> {
    const acpCommandNames = new Set(
      this.getNonSkillAcpCommands().map((c) => c.name.replace(/^\/+/u, '').toLowerCase()),
    );
    const configuredAcpIds = new Set(Object.keys(this.app.agents.getHarnixSettings().acp.agents));
    const presetIds = new Set(this.app.agents.listAgentPresets().map((p) => p.id));
    const decision = classifyBusySubmission(trimmed, {
      acpCommandNames,
      configuredAcpIds,
      presetIds,
      hasActiveTask: Boolean(this.activeTask),
      ...(this.activeTask ? { activeTaskCode: this.activeTask.code } : {}),
    });

    if (!options?.fromQueue) {
      this.composer.editor.addToHistory(trimmed);
    }

    if (decision.kind === 'queue') {
      this.queuedInputs.push(trimmed);
      this.refreshUi();
      return;
    }

    if (decision.kind === 'unknown') {
      this.feed.addNotice(
        'warn',
        `Unknown command '${COMMAND_INVOKE_PREFIX}${decision.command}'`,
        'Type $ for commands, / for skills, or $help for full reference.',
      );
      this.refreshUi();
      return;
    }

    if (decision.kind === 'blocked') {
      this.feed.addNotice('warn', `Cannot run '${decision.command}' while busy`, decision.reason);
      this.refreshUi();
      return;
    }

    // Immediate non-blocking command
    if (trimmed.startsWith('!')) {
      this.feed.addNotice(
        'warn',
        'Usage: !<command> (run locally) or !!<command> (run & attach output to next turn)',
      );
      this.refreshUi();
      return;
    }

    const beforeNoticeCount = this.feed.getItems().length;
    await this.handleSlashCommand(trimmed);
    if (decision.affectsNextTurn && this.busy && !this.closed) {
      this.feed.annotateOkNoticesFrom(beforeNoticeCount, ' (takes effect next turn)');
      this.refreshUi();
    }
  }

  private async runSpecialistTurn(
    roleId: RoleId,
    prompt: string,
    displayInput: string,
  ): Promise<void> {
    const spec = BUILT_IN_ROLE_SPECS[roleId];
    const ac = new AbortController();
    this.activeAbort = ac;
    const startedAt = Date.now();
    this.setBusy(true, `${spec.name} (${spec.titleZh})`);
    let busyOutcome: BusyOutcome = 'completed';
    let feedItem: AssistantFeedItem | undefined;

    try {
      const atRes = await this.app.workspace.resolveAtReferences(this.currentCwd(), prompt);
      const knownSkills =
        this.workspaceSnapshot?.skills ??
        (prompt.includes(SKILL_INVOKE_PREFIX)
          ? await this.app.workspace.listSkills(this.currentCwd())
          : []);
      const mentionedSkills = extractSkillMentionNames(
        prompt,
        new Set(knownSkills.map((s) => s.name)),
      );

      const taskRefs = this.resolveReferencedTaskRefs(displayInput, {
        ...(this.activeTask ? { excludeCode: this.activeTask.code } : {}),
      });
      this.feed.addUserMessage(
        displayInput,
        this.currentTrackMode(),
        atRes.references.map((r) => r.relPath),
        mentionedSkills,
        taskRefs,
      );

      const roleView = this.app.roles.getRoleView(roleId, this.domain);
      feedItem = this.feed.startAssistantMessage(`@${roleId} · ${roleView.effectiveLabel}`);
      const onEvent = this.attachStreamToFeedItem(feedItem);
      const onAskPermission = this.createPermissionPrompt(this.currentApprovalSourceMeta());

      const activeTaskIdForSpecialist = this.activeTask?.id;
      const res = await this.app.delegations.runSpecialist(roleId, prompt, {
        domainSlug: this.domain.slug,
        cwd: this.currentCwd(),
        parentSessionId: this.currentSessionId(),
        persistToSessionId: this.currentSessionId(),
        displayInput,
        ...(activeTaskIdForSpecialist
          ? {
              taskId: activeTaskIdForSpecialist,
              isWorkspaceReadOnly: () => this.isTaskWriteGatedById(activeTaskIdForSpecialist),
            }
          : {}),
        mode: 'direct',
        permissionMode: this.permissionMode,
        reasoningEffort: this.reasoningEffort,
        outputMode: this.outputMode,
        injectWorkspaceContext: this.injectWorkspaceContext,
        signal: ac.signal,
        onEvent,
        onAskPermission,
        onStateChanged: () => this.refreshUi(),
      });
      feedItem.agentLabel = `@${roleId} · ${res.bindingLabel}`;
      if (!feedItem.text && res.content) feedItem.text = res.content;
      if (!feedItem.thinking && res.thinking) feedItem.thinking = res.thinking;
      const totalTok =
        res.usage.totalTokens ?? ((res.usage.inputTokens ?? 0) + (res.usage.outputTokens ?? 0));
      if (totalTok > 0) feedItem.tokens = totalTok;
      feedItem.durationMs = Date.now() - startedAt;
      feedItem.warnings.push(...res.warnings);
      feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
      if (ac.signal.aborted) busyOutcome = 'cancelled';
    } catch (err) {
      busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
      if (feedItem) {
        feedItem.durationMs = Date.now() - startedAt;
        if (ac.signal.aborted) {
          feedItem.status = 'cancelled';
        } else {
          feedItem.status = 'error';
          feedItem.errorMessage = formatAgentErrorMessage(
            err instanceof Error ? err.message : String(err),
          );
        }
      } else if (!ac.signal.aborted) {
        this.feed.addNotice('err', formatAgentErrorMessage(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      this.setBusy(false, '', busyOutcome);
    }
  }

  private async runCouncilTurn(
    prompt: string,
    preset: string | undefined,
    displayInput: string,
  ): Promise<void> {
    const councilView = this.app.roles.getRoleView('council', this.domain);
    const presetLabel = preset ?? councilView.council?.activePreset ?? 'default';

    const ac = new AbortController();
    this.activeAbort = ac;
    const startedAt = Date.now();
    let completedSeats = 0;
    let totalSeats = councilView.council?.enabledSeatCount ?? 0;
    this.setBusy(true, `Council:${presetLabel} querying seats…`);
    let busyOutcome: BusyOutcome = 'completed';
    let feedItem: AssistantFeedItem | undefined;

    try {
      const atRes = await this.app.workspace.resolveAtReferences(this.currentCwd(), prompt);
      const taskRefs = this.resolveReferencedTaskRefs(displayInput, {
        ...(this.activeTask ? { excludeCode: this.activeTask.code } : {}),
      });
      this.feed.addUserMessage(
        displayInput,
        this.currentTrackMode(),
        atRes.references.map((r) => r.relPath),
        undefined,
        taskRefs,
      );

      feedItem = this.feed.startAssistantMessage(`@council:${presetLabel}`);
      const onMasterEvent = this.attachStreamToFeedItem(feedItem);

      const res = await this.app.delegations.runCouncil(prompt, {
        domainSlug: this.domain.slug,
        cwd: this.currentCwd(),
        parentSessionId: this.currentSessionId(),
        persistToSessionId: this.currentSessionId(),
        displayInput,
        ...(this.activeTask ? { taskId: this.activeTask.id } : {}),
        ...(preset ? { preset } : {}),
        reasoningEffort: this.reasoningEffort,
        outputMode: this.outputMode,
        injectWorkspaceContext: this.injectWorkspaceContext,
        signal: ac.signal,
        onSeatStart: (seat, bindingLabel) => {
          totalSeats = Math.max(totalSeats, feedItem!.tools.length + 1);
          feedItem!.tools.push({
            id: `seat:${seat.name}`,
            name: `seat[${seat.name}]`,
            title: `${bindingLabel}${seat.focus ? ` (${seat.focus})` : ''}`,
            status: 'running',
            startedAt: Date.now(),
          });
          this.composer.updateStatus({
            busyLabel: `Council:${presetLabel} (${completedSeats}/${totalSeats} seats)`,
          });
          this.tui.requestRender();
        },
        onSeatFinish: (seatRes) => {
          completedSeats += 1;
          const card = feedItem!.tools.find((t) => t.id === `seat:${seatRes.name}`);
          if (card) {
            card.status = seatRes.status === 'completed' ? 'ok' : 'error';
            card.durationMs = seatRes.durationMs;
            card.output = seatRes.content ?? seatRes.error ?? seatRes.status;
          }
          this.composer.updateStatus({
            busyLabel: `Council:${presetLabel} (${completedSeats}/${Math.max(totalSeats, completedSeats)} seats)`,
          });
          this.tui.requestRender();
        },
        onMasterStart: (masterLabel, okCount, allCount) => {
          this.composer.updateStatus({
            busyLabel: `Council Master (${okCount}/${allCount}) · ${masterLabel}`,
          });
          this.tui.requestRender();
        },
        onMasterEvent,
        onStateChanged: () => this.refreshUi(),
      });

      const okSeats = res.payload.seats.filter((s) => s.status === 'completed').length;
      feedItem.agentLabel = `@council:${res.payload.preset} (${okSeats}/${res.payload.seats.length} seats -> ${res.payload.masterLabel})`;
      if (!feedItem.text && res.content) feedItem.text = res.content;
      if (!feedItem.thinking && res.thinking) feedItem.thinking = res.thinking;
      const totalTok =
        res.usage.totalTokens ?? ((res.usage.inputTokens ?? 0) + (res.usage.outputTokens ?? 0));
      if (totalTok > 0) feedItem.tokens = totalTok;
      feedItem.durationMs = Date.now() - startedAt;
      feedItem.warnings.push(...res.warnings);
      feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
      if (ac.signal.aborted) busyOutcome = 'cancelled';
    } catch (err) {
      busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
      if (feedItem) {
        feedItem.durationMs = Date.now() - startedAt;
        if (ac.signal.aborted) {
          feedItem.status = 'cancelled';
        } else {
          feedItem.status = 'error';
          feedItem.errorMessage = formatAgentErrorMessage(
            err instanceof Error ? err.message : String(err),
          );
        }
      } else if (!ac.signal.aborted) {
        this.feed.addNotice('err', formatAgentErrorMessage(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      this.setBusy(false, '', busyOutcome);
    }
  }

  private resolveCurrentReviewBinding(): AgentBinding | undefined {
    const info = this.resolveActiveBindingInfo();
    if (!info.harnessKind) return undefined;
    return info.harnessKind === 'acp'
      ? {
          harnessKind: 'acp',
          ...(info.acpAgentId ? { acpAgentId: info.acpAgentId } : {}),
          ...(info.model ?? info.effectiveModel
            ? { model: info.model ?? info.effectiveModel }
            : {}),
          permissionMode: 'readonly',
          reasoningEffort: this.reasoningEffort,
        }
      : {
          harnessKind: info.harnessKind,
          ...(info.providerId ? { providerId: info.providerId } : {}),
          ...(info.model ? { model: info.model } : {}),
          permissionMode: 'readonly',
          reasoningEffort: this.reasoningEffort,
        };
  }

  private async openReviewEnginePicker(
    scopeMode: ReviewScopeMode,
    inspection: GitReviewInspection,
    parsed: Extract<ParsedReviewCommand, { readonly action: 'run' }>,
  ): Promise<void> {
    const activeInfo = this.resolveActiveBindingInfo();
    const prefs = this.app.review.getPreferences();
    const caps = await this.app.review.probeAcpCapabilities({
      domainSlug: this.domain.slug,
      cwd: inspection.gitRoot,
      ...(activeInfo.harnessKind === 'acp' && activeInfo.acpAgentId
        ? { liveAcpAgentId: activeInfo.acpAgentId, liveAcpCommands: this.acpCommands }
        : {}),
      probe: false,
    });

    interface EngineChoice {
      readonly kind: 'run' | 'probe';
      readonly engine?: ReviewEngine;
      readonly agentSpec?: string;
    }

    const items: PickerItem<EngineChoice>[] = [
      {
        id: 'engine:builtin',
        group: 'BUILTIN',
        label: `Built-in way2cr review (${parsed.agentSpec ?? activeInfo.label})`,
        description:
          'Isolated readonly session · 7-dimension checklist · cross-file falsification · P0-P3 JSON report',
        ...(prefs.defaultEngine !== 'acp' ? { badge: 'recommended' } : {}),
        value: { kind: 'run', engine: 'builtin', ...(parsed.agentSpec ? { agentSpec: parsed.agentSpec } : {}) },
      },
    ];

    const supportedCaps = caps.filter((c) => c.enabled && c.supported);
    // Prioritize active ACP agent first if it supports native review
    supportedCaps.sort((a, b) => {
      const aActive = activeInfo.harnessKind === 'acp' && activeInfo.acpAgentId === a.acpAgentId ? -1 : 0;
      const bActive = activeInfo.harnessKind === 'acp' && activeInfo.acpAgentId === b.acpAgentId ? -1 : 0;
      if (aActive !== bActive) return aActive - bActive;
      return a.acpAgentId.localeCompare(b.acpAgentId);
    });

    for (const cap of supportedCaps) {
      const isCurrentAcp =
        activeInfo.harnessKind === 'acp' && activeInfo.acpAgentId === cap.acpAgentId;
      items.push({
        id: `engine:acp:${cap.acpAgentId}`,
        group: 'ACP NATIVE',
        label: `ACP native review · acp:${cap.acpAgentId} (${cap.supportedCommands.join(', ')})`,
        description: `${cap.note ?? 'Native ACP review slash command'} · source: ${cap.discoverySource}`,
        ...(isCurrentAcp ? { badge: 'active' } : prefs.defaultEngine === 'acp' ? { badge: 'default' } : {}),
        value: {
          kind: 'run',
          engine: 'acp',
          ...(!isCurrentAcp || parsed.agentSpec ? { agentSpec: `acp:${cap.acpAgentId}` } : {}),
        },
      });
    }

    if (caps.some((c) => c.enabled)) {
      items.push({
        id: 'engine:probe_acp',
        group: 'PROBE',
        label: 'Live-probe configured ACP agents for native /review commands…',
        description: 'Run $review probe to discover available_commands_update from installed ACP adapters',
        value: { kind: 'probe' },
      });
    }

    const modal = new FuzzyPickerModal<EngineChoice>(
      `Code Review Engine · ${inspection.repoName} (${scopeMode})`,
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value.kind === 'probe') {
          void this.handleReviewSlashCommand('probe');
          return;
        }
        const engine = picked.value.engine ?? 'builtin';
        const effectiveAgent = picked.value.agentSpec ?? parsed.agentSpec;
        const display = [
          '$review',
          scopeMode === 'default-branch' ? 'branch' : scopeMode,
          `--engine ${engine}`,
          effectiveAgent ? `--agent ${effectiveAgent}` : '',
          parsed.save ? '--save' : '',
        ]
          .filter(Boolean)
          .join(' ');
        void this.runReviewTurn(
          {
            ...parsed,
            mode: scopeMode,
            engine,
            ...(effectiveAgent ? { agentSpec: effectiveAgent } : {}),
          },
          display,
        );
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      `${inspection.branch} · ${inspection.guidelines.length > 0 ? `guidelines: ${inspection.guidelines.join(', ')}` : 'no root guidelines'} · Esc cancel`,
    );
    this.openOverlay(modal, '86%');
  }

  private openReviewScopePicker(
    inspection: GitReviewInspection,
    parsed: Extract<ParsedReviewCommand, { readonly action: 'run' }>,
  ): void {
    interface ScopeChoice {
      readonly kind: 'scope' | 'inspect' | 'probe' | 'prefill';
      readonly mode?: ReviewScopeMode;
      readonly text?: string;
    }

    const items: PickerItem<ScopeChoice>[] = [];
    if (inspection.dirty) {
      items.push({
        id: 'scope:uncommitted',
        group: 'SCOPE',
        label: `Uncommitted working tree changes (${inspection.dirtyPaths.length} item${inspection.dirtyPaths.length === 1 ? '' : 's'})`,
        description: 'Staged, unstaged & untracked files (read-only)',
        ...(inspection.recommendation === 'uncommitted' ? { badge: 'recommended' } : {}),
        value: { kind: 'scope', mode: 'uncommitted' },
      });
    }
    if (inspection.aheadOfDefault > 0) {
      items.push({
        id: 'scope:default-branch',
        group: 'SCOPE',
        label: `Branch commits (${inspection.comparisonRef}..HEAD, ${inspection.aheadOfDefault} commit${inspection.aheadOfDefault === 1 ? '' : 's'})`,
        description: `Compare '${inspection.branch}' against '${inspection.comparisonRef}' (read-only)`,
        ...(inspection.recommendation === 'default-branch' ? { badge: 'recommended' } : {}),
        value: { kind: 'scope', mode: 'default-branch' },
      });
    }
    items.push(
      {
        id: 'scope:commit',
        group: 'CUSTOM',
        label: 'Review a specific commit ($review commit <sha>)',
        description: 'Pre-fill composer to review a single commit hash',
        value: { kind: 'prefill', text: '$review commit ' },
      },
      {
        id: 'scope:range',
        group: 'CUSTOM',
        label: 'Review a custom ref range ($review range <from>..<to>)',
        description: 'Pre-fill composer to review an explicit git range',
        value: { kind: 'prefill', text: '$review range ' },
      },
      {
        id: 'scope:inspect',
        group: 'TOOLS',
        label: 'Inspect git scope & guidelines only',
        description: 'Run $review inspect without invoking a reviewer model',
        value: { kind: 'inspect' },
      },
      {
        id: 'scope:probe',
        group: 'TOOLS',
        label: 'Probe ACP native review commands',
        description: 'Check configured ACP agents for /review / /code-review support',
        value: { kind: 'probe' },
      },
    );

    const modal = new FuzzyPickerModal<ScopeChoice>(
      `Code Review Scope · ${inspection.repoName}`,
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value.kind === 'prefill' && picked.value.text) {
          this.composer.editor.setText(picked.value.text);
          this.tui.requestRender();
          return;
        }
        if (picked.value.kind === 'inspect') {
          void this.handleReviewSlashCommand('inspect');
          return;
        }
        if (picked.value.kind === 'probe') {
          void this.handleReviewSlashCommand('probe');
          return;
        }
        if (picked.value.kind === 'scope' && picked.value.mode) {
          if (parsed.engine) {
            const display = `$review ${picked.value.mode === 'default-branch' ? 'branch' : picked.value.mode} --engine ${parsed.engine}`;
            void this.runReviewTurn({ ...parsed, mode: picked.value.mode }, display);
          } else {
            void this.openReviewEnginePicker(picked.value.mode, inspection, parsed);
          }
        }
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      inspection.reason,
    );
    this.openOverlay(modal, '86%');
  }

  private async runReviewTurn(
    parsed: Extract<ParsedReviewCommand, { readonly action: 'run' }>,
    displayInput: string,
  ): Promise<void> {
    const ac = new AbortController();
    this.activeAbort = ac;
    const startedAt = Date.now();
    this.setBusy(true, 'Review: preparing…');
    let busyOutcome: BusyOutcome = 'completed';
    let feedItem: AssistantFeedItem | undefined;

    try {
      this.feed.addUserMessage(displayInput, this.currentTrackMode());
      const activeInfo = this.resolveActiveBindingInfo();
      const activeBinding = this.resolveCurrentReviewBinding();
      const engineHint = parsed.engine ?? this.app.review.getPreferences().defaultEngine ?? 'builtin';
      feedItem = this.feed.startAssistantMessage(
        `review[${engineHint} · ${parsed.agentSpec ?? activeInfo.label}]`,
      );
      const onEvent = this.attachStreamToFeedItem(feedItem);

      const report = await this.app.review.runReview({
        domainSlug: this.domain.slug,
        cwd: parsed.cwd ?? this.currentCwd(),
        ...(parsed.mode ? { mode: parsed.mode } : {}),
        ...(parsed.commit ? { commit: parsed.commit } : {}),
        ...(parsed.fromRef ? { fromRef: parsed.fromRef } : {}),
        ...(parsed.toRef ? { toRef: parsed.toRef } : {}),
        ...(parsed.exclude ? { exclude: parsed.exclude } : {}),
        ...(parsed.engine ? { engine: parsed.engine } : {}),
        ...(parsed.agentSpec ? { agentSpec: parsed.agentSpec } : {}),
        ...(parsed.model ? { model: parsed.model } : {}),
        reasoningEffort: parsed.effort ?? this.reasoningEffort,
        ...(activeBinding ? { activeBinding } : {}),
        ...(activeInfo.harnessKind === 'acp' && activeInfo.acpAgentId
          ? { liveAcpAgentId: activeInfo.acpAgentId, liveAcpCommands: this.acpCommands }
          : {}),
        ...(parsed.contextNote ? { contextNote: parsed.contextNote } : {}),
        ...(parsed.save !== undefined ? { save: parsed.save } : {}),
        ...(parsed.saveDir ? { saveDir: parsed.saveDir } : {}),
        signal: ac.signal,
        onEvent,
        onProgress: (stage) => {
          this.composer.updateStatus({ busyLabel: stage });
          this.tui.requestRender();
        },
      });

      const rendered = parsed.full
        ? renderReviewFullMarkdown(report)
        : renderReviewSummaryMarkdown(report);
      feedItem.agentLabel = `review[${report.engine}${report.acpCommand ? `:${report.acpCommand}` : ''} · ${report.agentRef}${report.model ? `@${report.model}` : ''}]`;
      feedItem.text = rendered.trimEnd();
      if (report.findings.length > 0) {
        feedItem.text += '\n\n> Tip: read-only review complete. Use `$fix ...` to hand findings to a fix task.';
      }
      feedItem.durationMs = Date.now() - startedAt;
      if (report.savedFiles) {
        feedItem.warnings.push(`Saved review artifacts -> ${report.savedFiles.outDir}`);
      }
      feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
      if (ac.signal.aborted) busyOutcome = 'cancelled';
    } catch (err) {
      busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
      if (feedItem) {
        feedItem.durationMs = Date.now() - startedAt;
        if (ac.signal.aborted) {
          feedItem.status = 'cancelled';
        } else {
          feedItem.status = 'error';
          feedItem.errorMessage = formatAgentErrorMessage(
            err instanceof Error ? err.message : String(err),
          );
        }
      } else if (!ac.signal.aborted) {
        this.feed.addNotice(
          'err',
          formatAgentErrorMessage(err instanceof Error ? err.message : String(err)),
        );
      }
    } finally {
      this.setBusy(false, '', busyOutcome);
    }
  }

  private async executeOrcWorkspaceInit(
    cwd: string,
    addToGitignore: boolean,
    dryRun: boolean,
  ): Promise<void> {
    try {
      const result = await this.app.workspace.initWorkspace(cwd, { addToGitignore, dryRun });
      const title = dryRun ? 'Workspace Init (Dry Run)' : 'Workspace Initialized';
      this.feed.addNotice('ok', title, formatWorkspaceInitReport(result));
      if (!dryRun) {
        await this.refreshWorkspaceAndDiagnostics();
      }
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private async runOrcWorkspaceInit(options: {
    readonly addToGitignore?: boolean;
    readonly dryRun?: boolean;
  }): Promise<void> {
    const cwd = this.currentCwd();
    const dryRun = Boolean(options.dryRun);
    if (dryRun || options.addToGitignore !== undefined) {
      await this.executeOrcWorkspaceInit(cwd, options.addToGitignore ?? true, dryRun);
      return;
    }

    const inspection = await this.app.workspace.inspectWorkspaceInit(cwd);
    if (!inspection.isGitRepo || inspection.missingGitignoreEntries.length === 0) {
      await this.executeOrcWorkspaceInit(cwd, true, false);
      return;
    }

    const entriesLabel = inspection.missingGitignoreEntries.join(', ');
    type GitignoreChoice = 'add' | 'skip';
    const items: PickerItem<GitignoreChoice>[] = [
      {
        id: 'gitignore:add',
        group: 'DEFAULT',
        label: `Yes — add ${entriesLabel} to .gitignore`,
        badge: 'default',
        description: `Append ${entriesLabel} to ${inspection.gitignorePath}`,
        value: 'add',
      },
      {
        id: 'gitignore:skip',
        group: 'SKIP',
        label: 'No — create .tmp/ & .worktrees/ only',
        description: 'Leave .gitignore unchanged',
        value: 'skip',
      },
    ];

    const modal = new FuzzyPickerModal<GitignoreChoice>(
      'Init Workspace · Add to .gitignore?',
      items,
      (picked) => {
        this.closeOverlay();
        void this.executeOrcWorkspaceInit(cwd, picked.value === 'add', false);
      },
      () => {
        this.closeOverlay();
        this.feed.addNotice('info', 'Workspace initialization cancelled.');
        this.refreshUi();
      },
      () => this.tui.requestRender(),
      formatWorkspaceInitGitignorePrompt(inspection),
      undefined,
      undefined,
      'gitignore:add',
    );
    this.openOverlay(modal, '82%');
  }

  private async handleOrcSlashCommand(rest: string): Promise<void> {
    const parsed = parseOrcCommandArgs(rest);
    if (parsed.kind === 'menu') {
      type OrcMenuAction = 'init' | 'config' | 'prompt';
      const items: PickerItem<OrcMenuAction>[] = [
        {
          id: 'orc:init',
          group: 'WORKSPACE',
          label: 'init  Initialize workspace (.tmp/ & .worktrees/)',
          description: 'Create temporary & worktree dirs; prompt for .gitignore in git repo',
          value: 'init',
        },
        {
          id: 'orc:config',
          group: 'CONFIG',
          label: 'config  Inspect current orc configuration',
          description: 'Show preferences, harness, providers, presets, roles, domains & workspace',
          value: 'config',
        },
        {
          id: 'orc:prompt',
          group: 'MCP',
          label: '$orc <prompt>  Manage orc via internal MCP assistant',
          description: 'Prefill "$orc " to configure orc or initialize workspace with natural language',
          value: 'prompt',
        },
      ];
      const modal = new FuzzyPickerModal<OrcMenuAction>(
        'orc Internal Control & Workspace',
        items,
        (picked) => {
          this.closeOverlay();
          if (picked.value === 'init') {
            void this.runOrcWorkspaceInit({});
          } else if (picked.value === 'config') {
            void this.handleOrcSlashCommand('config');
          } else if (picked.value === 'prompt') {
            this.composer.editor.setText('$orc ');
            this.tui.requestRender();
          }
        },
        () => this.closeOverlay(),
        () => this.tui.requestRender(),
        'Usage: $orc <prompt> | $orc init [--no-gitignore] | $orc config',
      );
      this.openOverlay(modal, '82%');
      return;
    }

    if (parsed.kind === 'config') {
      const summary = await formatOrcConfigSummary(this.app, this.currentCwd(), parsed.section);
      this.feed.addNotice(
        'info',
        parsed.section === 'all' ? 'orc Configuration Snapshot' : `orc Config · ${parsed.section}`,
        summary,
      );
      this.refreshUi();
      return;
    }

    if (parsed.kind === 'init') {
      await this.runOrcWorkspaceInit({
        ...(parsed.addToGitignore !== undefined ? { addToGitignore: parsed.addToGitignore } : {}),
        ...(parsed.dryRun ? { dryRun: true } : {}),
      });
      return;
    }

    const wrappedInput = wrapOrcPromptForTurn(parsed.prompt, {
      cwd: this.currentCwd(),
      domainSlug: this.domain.slug,
    });
    await this.sendChatTurn(wrappedInput, {
      displayInput: `$orc ${parsed.prompt}`,
      disableAutoTaskCreate: true,
    });
  }

  private async handleReviewSlashCommand(rest: string): Promise<void> {
    const parsed = parseReviewCommandArgs(rest);

    if (parsed.action === 'inspect') {
      const inspection = await this.app.review.inspect({
        domainSlug: this.domain.slug,
        cwd: parsed.cwd ?? this.currentCwd(),
      });
      const body = [
        `repo: ${inspection.repoName} (${inspection.gitRoot})`,
        `branch: ${inspection.branch} (default: ${inspection.defaultBranch}, compare: ${inspection.comparisonRef})`,
        `dirty: ${inspection.dirty ? `yes (${inspection.dirtyPaths.length} item(s))` : 'no'}`,
        `ahead: ${inspection.aheadOfDefault} commit(s)`,
        `guidelines: ${inspection.guidelines.length > 0 ? inspection.guidelines.join(', ') : '(none)'}`,
        `recommendation: ${inspection.recommendation} — ${inspection.reason}`,
      ].join('\n');
      this.feed.addNotice('info', `Review Inspect · ${inspection.repoName}`, body);
      this.refreshUi();
      return;
    }

    if (parsed.action === 'probe') {
      const activeInfo = this.resolveActiveBindingInfo();
      const rawAgent = parsed.agentSpec?.trim();
      const acpAgentId = rawAgent?.startsWith('acp:') ? rawAgent.slice(4) : rawAgent;
      this.setBusy(true, 'Probing ACP review capabilities…');
      try {
        const caps = await this.app.review.probeAcpCapabilities({
          domainSlug: this.domain.slug,
          cwd: parsed.cwd ?? this.currentCwd(),
          ...(acpAgentId ? { acpAgentId } : {}),
          ...(activeInfo.harnessKind === 'acp' && activeInfo.acpAgentId
            ? { liveAcpAgentId: activeInfo.acpAgentId, liveAcpCommands: this.acpCommands }
            : {}),
        });
        const body =
          caps.length === 0
            ? 'No ACP agents configured. Run `$agent discover` first.'
            : caps
                .map((c) => {
                  const status = c.supported
                    ? `supported (${c.supportedCommands.join(', ')})`
                    : 'unsupported';
                  const detail = c.error ?? c.note ?? '';
                  return `- acp:${c.acpAgentId} · ${status} [${c.discoverySource}]${detail ? ` — ${detail}` : ''}`;
                })
                .join('\n');
        this.feed.addNotice('info', 'ACP Native Review Capabilities', body);
      } finally {
        this.setBusy(false, '');
      }
      this.refreshUi();
      return;
    }

    if (parsed.action === 'prefs') {
      if (parsed.subAction === 'reset') {
        this.app.review.resetPreferences();
        this.feed.addNotice('ok', 'Review preferences reset to defaults (engine=builtin, save=off).');
        this.refreshUi();
        return;
      }
      if (parsed.subAction === 'set') {
        const updated = this.app.review.updatePreferences({
          ...(parsed.defaultEngine !== undefined ? { defaultEngine: parsed.defaultEngine } : {}),
          ...(parsed.saveByDefault !== undefined ? { saveByDefault: parsed.saveByDefault } : {}),
        });
        this.feed.addNotice(
          'ok',
          `Review prefs updated → engine=${updated.defaultEngine ?? 'builtin (default)'} · save=${updated.saveByDefault ? 'on' : 'off'}`,
        );
        this.refreshUi();
        return;
      }
      const prefs = this.app.review.getPreferences();
      this.feed.addNotice(
        'info',
        'Review Preferences',
        `defaultEngine: ${prefs.defaultEngine ?? 'builtin (default)'}\nsaveByDefault: ${prefs.saveByDefault ? 'on' : 'off'}`,
      );
      this.refreshUi();
      return;
    }

    // run action
    const inspection = await this.app.review.inspect({
      domainSlug: this.domain.slug,
      cwd: parsed.cwd ?? this.currentCwd(),
    });

    if (parsed.interactive) {
      if (inspection.recommendation === 'nothing') {
        this.feed.addNotice(
          'warn',
          `Nothing to review in ${inspection.repoName}`,
          `${inspection.reason}\nUse \`$review commit <sha>\` or \`$review range <from>..<to>\` to review historical changes.`,
        );
        this.refreshUi();
        return;
      }
      this.openReviewScopePicker(inspection, parsed);
      return;
    }

    if (!parsed.mode && !parsed.commit && !parsed.fromRef && !parsed.toRef) {
      if (inspection.recommendation === 'ask') {
        this.openReviewScopePicker(inspection, parsed);
        return;
      }
      if (inspection.recommendation === 'nothing') {
        this.feed.addNotice(
          'warn',
          `Nothing to review in ${inspection.repoName}`,
          `${inspection.reason}\nUse \`$review commit <sha>\` or \`$review range <from>..<to>\`.`,
        );
        this.refreshUi();
        return;
      }
    }

    try {
      await this.runReviewTurn(parsed, rest ? `$review ${rest}` : '$review');
    } catch (err) {
      if (err instanceof ReviewDisambiguationError) {
        this.openReviewScopePicker(err.inspection, parsed);
      } else if (err instanceof ReviewEmptyScopeError) {
        this.feed.addNotice('warn', err.message);
        this.refreshUi();
      } else {
        throw err;
      }
    }
  }

  private async runLocalShellCommand(command: string, inject: boolean): Promise<void> {
    const entry = this.feed.startShellEntry(command, inject);
    const ac = new AbortController();
    this.activeAbort = ac;
    this.setBusy(true, `$ ${command.slice(0, 30)}`);
    let busyOutcome: BusyOutcome = 'completed';

    try {
      const res = await this.app.workspace.runLocalShell(this.currentCwd(), command, {
        signal: ac.signal,
        onOutput: (chunk) => {
          entry.output += chunk;
          this.tui.requestRender();
        },
      });
      entry.output = res.output;
      entry.exitCode = res.exitCode;
      entry.durationMs = res.durationMs;
      entry.truncated = res.truncated;
      entry.running = false;
      if (ac.signal.aborted) busyOutcome = 'cancelled';

      if (inject) {
        const snippet = res.output.slice(0, 12_000);
        this.pendingShellContext = `<local_shell_output command="${res.command}" exit_code="${res.exitCode}">\n${snippet}\n</local_shell_output>`;
        this.feed.addNotice('info', 'Shell output queued for your next message.');
      }
    } catch (err) {
      busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
      entry.running = false;
      entry.exitCode = 1;
      entry.output = err instanceof Error ? err.message : String(err);
    } finally {
      this.setBusy(false, '', busyOutcome);
    }
  }

  private async sendChatTurn(
    userInput: string,
    turnOptions?: {
      readonly displayInput?: string;
      readonly digestHandoffIds?: readonly string[];
      readonly taskRefs?: readonly FeedTaskRef[];
      readonly skillScanText?: string;
      readonly skipSkillDetection?: boolean;
      readonly autoSummary?: boolean;
      readonly disableAutoTaskCreate?: boolean;
      readonly systemPromptOverride?: string;
    },
  ): Promise<void> {
    const shownInput = turnOptions?.displayInput ?? userInput;

    // Direct subtask takeover stays synchronous on the subtask session
    if (this.attachedSubtask && this.activeTask) {
      const ac = new AbortController();
      this.activeAbort = ac;
      const startedAt = Date.now();
      this.setBusy(true, `Thinking (${this.reasoningEffort})`);
      let busyOutcome: BusyOutcome = 'completed';
      let feedItem: AssistantFeedItem | undefined;
      try {
        const atRes = await this.app.workspace.resolveAtReferences(this.currentCwd(), userInput);
        for (const w of atRes.warnings) {
          this.feed.addNotice('warn', w);
        }
        let finalInput = atRes.augmentedInput;
        if (this.pendingShellContext) {
          finalInput = `${finalInput}\n\n${this.pendingShellContext}`;
          this.pendingShellContext = undefined;
        }
        const skillText = turnOptions?.skipSkillDetection
          ? ''
          : (turnOptions?.skillScanText ?? shownInput);
        const knownSkills =
          skillText.length === 0
            ? []
            : (this.workspaceSnapshot?.skills ??
              (skillText.includes(SKILL_INVOKE_PREFIX)
                ? await this.app.workspace.listSkills(this.currentCwd())
                : []));
        const mentionedSkills =
          skillText.length === 0
            ? []
            : extractSkillMentionNames(
                skillText,
                new Set(knownSkills.map((s) => s.name)),
              );
        const taskRefs =
          turnOptions?.taskRefs ??
          this.resolveReferencedTaskRefs(shownInput, { excludeCode: this.activeTask.code });

        this.feed.addUserMessage(
          shownInput,
          this.currentTrackMode(),
          atRes.references.map((r) => r.relPath),
          mentionedSkills,
          taskRefs,
        );
        feedItem = this.feed.startAssistantMessage(this.resolveActiveAgentLabel());
        const onEvent = this.attachStreamToFeedItem(feedItem, this.attachedSubtask.key);
        const onAskPermission = this.createPermissionPrompt(this.currentApprovalSourceMeta());

        const result = await this.app.orchestrator.chatWithSubtask(
          this.activeTask.id,
          this.attachedSubtask.key,
          finalInput,
          {
            displayInput: shownInput,
            ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
            permissionMode: this.permissionMode,
            reasoningEffort: this.reasoningEffort,
            outputMode: this.outputMode,
            injectWorkspaceContext: this.injectWorkspaceContext,
            signal: ac.signal,
            onEvent,
            onAskPermission,
          },
        );
        feedItem.agentLabel = `${result.agentRef}${result.model ? `@${result.model}` : ''}`;
        if (!feedItem.text && result.reply.content) feedItem.text = result.reply.content;
        if (!feedItem.thinking && result.reply.thinking) feedItem.thinking = result.reply.thinking;
        const totalTok =
          result.usage.totalTokens ??
          ((result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0));
        if (totalTok > 0) feedItem.tokens = totalTok;
        feedItem.durationMs = Date.now() - startedAt;
        feedItem.warnings.push(...result.warnings);
        feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
        if (ac.signal.aborted) busyOutcome = 'cancelled';
      } catch (err) {
        busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
        if (feedItem) {
          feedItem.durationMs = Date.now() - startedAt;
          if (ac.signal.aborted) {
            feedItem.status = 'cancelled';
          } else {
            feedItem.status = 'error';
            feedItem.errorMessage = formatAgentErrorMessage(
              err instanceof Error ? err.message : String(err),
            );
          }
        } else if (!ac.signal.aborted) {
          this.feed.addNotice(
            'err',
            formatAgentErrorMessage(err instanceof Error ? err.message : String(err)),
          );
        }
      } finally {
        this.setBusy(false, '', busyOutcome);
      }
      return;
    }

    // Non-blocking multi-session path: routes Chat / Orchestrator / Sage sessions through
    // SessionRunnerService so users can switch sessions/modes freely and run sessions concurrently.
    const targetSessionId = this.currentSessionId();
    const targetSession = this.app.store.getSession(targetSessionId) ?? this.currentSession();
    const targetCwd = this.currentCwd();
    const targetAgentMode = this.currentAgentMode();
    const targetTrackMode = this.currentTrackMode();
    const targetActiveTask = this.activeTask;

    const willQueue = this.app.sessionRunner.isSessionRunning(targetSessionId);
    const prepareInputBundle = async () => {
      const atRes = await this.app.workspace.resolveAtReferences(targetCwd, userInput);
      for (const w of atRes.warnings) {
        this.feed.addNotice('warn', w);
      }
      let finalInput = atRes.augmentedInput;
      if (this.pendingShellContext) {
        finalInput = `${finalInput}\n\n${this.pendingShellContext}`;
        this.pendingShellContext = undefined;
      }

      // Only Orchestrator main session auto-consumes unsummarized ambient handoffs on plain follow-ups;
      // concurrent Sage sessions must never silently swallow unrelated background Task notifications.
      const isOrchestratorMainTurn =
        this.conversationMode === 'orchestrator' && !targetActiveTask;
      const isMainDeckTurn = this.isTaskDeckMode() && !targetActiveTask;
      const explicitDigestIds = turnOptions?.digestHandoffIds ?? [];
      const ambientHandoffs =
        isOrchestratorMainTurn && explicitDigestIds.length === 0
          ? this.app.handoffs.listUnsummarizedPending(this.domain.slug)
          : [];
      const contextHandoffs: TaskHandoffView[] = [...ambientHandoffs];
      if (isMainDeckTurn && explicitDigestIds.length === 0) {
        const allPending = this.app.handoffs.listPending(this.domain.slug);
        const referencedCodes = new Set(
          findReferencedTaskCodes(
            userInput,
            allPending.map((h) => h.taskCode),
          ).map((c) => c.toLowerCase()),
        );
        if (referencedCodes.size > 0) {
          const seenIds = new Set(contextHandoffs.map((h) => h.id));
          for (const h of allPending) {
            if (referencedCodes.has(h.taskCode.toLowerCase()) && !seenIds.has(h.id)) {
              seenIds.add(h.id);
              contextHandoffs.push(h);
            }
          }
        }
      }
      const ambientContext = this.app.handoffs.buildAmbientPendingContext(contextHandoffs);

      const skillText = turnOptions?.skipSkillDetection
        ? ''
        : (turnOptions?.skillScanText ?? shownInput);
      const knownSkills =
        skillText.length === 0
          ? []
          : (this.workspaceSnapshot?.skills ??
            (skillText.includes(SKILL_INVOKE_PREFIX)
              ? await this.app.workspace.listSkills(targetCwd)
              : []));
      const mentionedSkills =
        skillText.length === 0
          ? []
          : extractSkillMentionNames(
              skillText,
              new Set(knownSkills.map((s) => s.name)),
            );
      const taskRefs =
        turnOptions?.taskRefs ??
        this.resolveReferencedTaskRefs(shownInput, {
          ...(targetActiveTask ? { excludeCode: targetActiveTask.code } : {}),
        });

      const activeInfo = this.resolveActiveBindingInfo();
      const effectiveInput =
        ambientContext && activeInfo.harnessKind === 'acp'
          ? `${ambientContext}\n\n${finalInput}`
          : finalInput;
      const mergedSystemPromptOverride =
        [
          ambientContext && activeInfo.harnessKind !== 'acp' ? ambientContext : undefined,
          turnOptions?.systemPromptOverride,
        ]
          .filter((s): s is string => Boolean(s && s.trim()))
          .join('\n\n') || undefined;

      return {
        atRes,
        explicitDigestIds,
        ambientHandoffs,
        mentionedSkills,
        taskRefs,
        activeInfo,
        effectiveInput,
        mergedSystemPromptOverride,
      };
    };

    const initialBundle = willQueue ? undefined : await prepareInputBundle();
    if (this.closed || this.app.isClosed()) return;

    const approvalSource: ApprovalSourceMeta = targetActiveTask
      ? {
          taskId: targetActiveTask.id,
          taskCode: targetActiveTask.code,
          taskTitle: targetActiveTask.title,
        }
      : {
          sessionId: targetSession.id,
          sessionKind: targetSession.kind,
          sessionTitle: targetSession.title,
        };

    const handle = this.app.sessionRunner.dispatchTurn({
      sessionId: targetSessionId,
      input: initialBundle ? initialBundle.effectiveInput : userInput,
      displayInput: shownInput,
      ...(initialBundle
        ? {
            attachedFiles: initialBundle.atRes.references.map((r) => r.relPath),
            activatedSkills: initialBundle.mentionedSkills,
          }
        : {}),
      agentMode: targetAgentMode,
      ...(targetActiveTask
        ? { activeTaskId: targetActiveTask.id, activeTaskCode: targetActiveTask.code }
        : {}),
      ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
      agentLabel: this.resolveActiveAgentLabel(),
      permissionMode: this.permissionMode,
      reasoningEffort: this.reasoningEffort,
      outputMode: this.outputMode,
      injectWorkspaceContext: this.injectWorkspaceContext,
      ...(initialBundle?.mergedSystemPromptOverride
        ? { systemPromptOverride: initialBundle.mergedSystemPromptOverride }
        : {}),
      ...(turnOptions?.disableAutoTaskCreate ? { disableAutoTaskCreate: true } : {}),
      processControl: this.buildProcessControlPort(),
      isFocusedSession: () => !this.attachedSubtask && this.activeFeedSessionId === targetSessionId,
      ...((initialBundle?.activeInfo ?? this.resolveActiveBindingInfo()).harnessKind === 'acp'
        ? { mcpProvider: this.buildSessionMcpProvider() }
        : {}),
      ...(willQueue
        ? {
            prepareTurn: async () => {
              const bundle = await prepareInputBundle();
              return {
                input: bundle.effectiveInput,
                displayInput: shownInput,
                attachedFiles: bundle.atRes.references.map((r) => r.relPath),
                activatedSkills: bundle.mentionedSkills,
                permissionMode: this.permissionMode,
                reasoningEffort: this.reasoningEffort,
                outputMode: this.outputMode,
                ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
                injectWorkspaceContext: this.injectWorkspaceContext,
                ...(bundle.mergedSystemPromptOverride
                  ? { systemPromptOverride: bundle.mergedSystemPromptOverride }
                  : {}),
              };
            },
          }
        : {}),
      onEvent: (ev) => {
        if (ev.type === 'agent.commands_updated') {
          this.acpCommands = ev.commands;
          this.autocomplete.update(this.buildCompletionSources());
        }
      },
      onAskPermission: this.createPermissionPrompt(approvalSource),
      meta: {
        ...(initialBundle && initialBundle.explicitDigestIds.length > 0
          ? { digestHandoffIds: initialBundle.explicitDigestIds }
          : turnOptions?.digestHandoffIds && turnOptions.digestHandoffIds.length > 0
            ? { digestHandoffIds: turnOptions.digestHandoffIds }
            : {}),
        ...(turnOptions?.autoSummary ? { autoSummary: true } : {}),
        ...(initialBundle?.taskRefs && initialBundle.taskRefs.length > 0
          ? { taskRefs: initialBundle.taskRefs }
          : {}),
        ...(initialBundle && initialBundle.ambientHandoffs.length > 0
          ? { ambientHandoffIds: initialBundle.ambientHandoffs.map((h) => h.id) }
          : {}),
      },
    });

    if (
      !handle.queuedFollowUp &&
      !this.attachedSubtask &&
      this.activeFeedSessionId === targetSessionId
    ) {
      const liveView = this.app.sessionRunner.getLiveView(targetSessionId);
      if (liveView) {
        this.feed.attachBackgroundLiveView(liveView, targetTrackMode, {
          forceUserMessage: true,
        });
      }
    }

    this.syncWorkingIndicators();
    this.refreshUi();

    if (handle.queuedFollowUp) {
      return;
    }

    await handle.promise;
  }

  private async handleSlashCommand(trimmed: string): Promise<void> {
    const spaceIdx = trimmed.indexOf(' ');
    const cmdName = (spaceIdx >= 0 ? trimmed.slice(1, spaceIdx) : trimmed.slice(1)).toLowerCase();
    const rest = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';

    // Prompt template shorthand: $tpl:<name> [args]
    if (cmdName.startsWith('tpl:')) {
      const tplName = cmdName.slice(4);
      try {
        const expanded = await this.app.workspace.expandPromptTemplate(
          this.currentCwd(),
          tplName,
          rest,
        );
        this.feed.addNotice('info', `Expanded prompt template '${expanded.template.name}'`);
        await this.sendChatTurn(expanded.prompt);
      } catch (err) {
        this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        this.refreshUi();
      }
      return;
    }

    try {
      switch (cmdName) {
        case 'exit':
        case 'quit':
          this.requestGracefulExit('exit', rest === '--force' || rest === '-f');
          return;

        case 'clear':
          this.feed.clear();
          this.saveCurrentFeedSnapshot();
          this.workspaceLayout.resetScrollFloor();
          this.tui.requestRender(true);
          this.refreshUi();
          return;

        case 'expand':
          this.toggleExpandDetails();
          this.feed.addNotice(
            'info',
            `Detail view: ${this.expandDetails ? 'expanded (thinking/tools/shell)' : 'compact'}`,
          );
          this.refreshUi();
          return;

        case 'switch': {
          if (!rest) {
            this.openModeSwitcher();
            return;
          }
          const lower = rest.toLowerCase();
          if (lower === 'board') {
            this.feed.addNotice(
              'warn',
              t('tui.switch.boardRemovedTitle'),
              t('tui.switch.boardRemovedBody'),
            );
            this.refreshUi();
            return;
          }
          const resolvedMode = normalizeConversationMode(rest);
          if (resolvedMode) {
            this.switchWorkMode(resolvedMode);
            return;
          }
          this.feed.addNotice('warn', 'Usage: $switch [chat | orchestrator | sage]');
          this.refreshUi();
          return;
        }

        case 'board': {
          const lower = rest.toLowerCase();
          if (!lower) {
            this.openBoardOverlay();
            return;
          }
          if (
            lower === 'tasks' ||
            lower === 'todos' ||
            lower === 'workers' ||
            lower === 'archive'
          ) {
            this.openBoardOverlay(lower);
            return;
          }
          this.feed.addNotice('warn', 'Usage: $board [tasks | todos | workers | archive]');
          this.refreshUi();
          return;
        }

        case 'sidebar': {
          const lower = rest.toLowerCase();
          if (!lower || lower === 'toggle') {
            this.toggleTaskSidebar();
            return;
          }
          if (lower === 'show' || lower === 'on') {
            this.toggleTaskSidebar(true);
            return;
          }
          if (lower === 'hide' || lower === 'off') {
            this.toggleTaskSidebar(false);
            return;
          }
          if (lower === 'focus') {
            this.setSidebarFocused(true);
            return;
          }
          this.feed.addNotice('warn', 'Usage: $sidebar [show | hide | toggle | focus]');
          this.refreshUi();
          return;
        }

        case 'ship':
        case 'shape':
        case 'fix':
        case 'epic':
        case 'research': {
          const preset = cmdName as TaskPreset;
          const spec = getTaskLaunchPreset(preset);
          const parsed = parsePresetLaunchArgs(rest);
          if (!parsed) {
            this.feed.addNotice('warn', spec.usage, spec.description);
            this.refreshUi();
            return;
          }
          await this.dispatchTaskInBackground(parsed.prompt, {
            preset,
            title: parsed.title,
            problem: parsed.problem,
            ...(parsed.useWorktree !== undefined ? { useWorktree: parsed.useWorktree } : {}),
            commandText: trimmed,
            autoCreated: false,
          });
          return;
        }

        case 'do': {
          await this.handleQuickDoCommand(rest);
          return;
        }

        case 'inbox': {
          this.openTaskInboxOverlay();
          return;
        }

        case 'digest': {
          const sepIdx = rest.indexOf('::');
          const head = (sepIdx >= 0 ? rest.slice(0, sepIdx) : rest).trim();
          const userNote = sepIdx >= 0 ? rest.slice(sepIdx + 2).trim() || undefined : undefined;
          const refs = head ? head.split(/[\s,]+/u).filter(Boolean) : [];
          const target: 'all' | readonly string[] =
            refs.length === 0 || refs.some((r) => r.toLowerCase() === 'all') ? 'all' : refs;
          await this.digestHandoffsInMainSession(target, {
            ...(userNote ? { userNote } : {}),
          });
          return;
        }

        case 'help': {
          const grouped = new Map<string, string[]>();
          for (const c of ORC_SLASH_COMMANDS) {
            const groupLabel = localizeCommandGroup(c.group);
            const list = grouped.get(groupLabel) ?? [];
            list.push(
              `${COMMAND_INVOKE_PREFIX}${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''}  —  ${localizeOrcCommandDescription(c)}`,
            );
            grouped.set(groupLabel, list);
          }
          const bodyLines: string[] = [
            'Shortcuts: Ctrl+N task inbox · Ctrl+X return main · Ctrl+T toggle task sidebar · Ctrl+R focus task sidebar · Ctrl+K switch mode · Ctrl+B board · Ctrl+G agent · Ctrl+L model · Ctrl+P plan · Ctrl+O expand · Shift+Tab preset · Esc cancel · $ cmd · / skill · @role/path · !cmd / !!cmd shell',
            '',
          ];
          for (const [group, entries] of grouped) {
            bodyLines.push(`[${group}]`);
            bodyLines.push(...entries.map((e) => `  ${e}`));
          }
          bodyLines.push('[Task Context (active task shorthands)]');
          for (const c of TASK_CONTEXT_SHORTHAND_COMMANDS) {
            bodyLines.push(
              `  ${COMMAND_INVOKE_PREFIX}${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''}  —  ${localizeTaskShorthandDescription(c)}`,
            );
          }
          this.feed.addNotice('info', t('tui.app.helpTitle'), bodyLines.join('\n'));
          this.refreshUi();
          return;
        }

        case 'worktree': {
          const parsedWt = parseWorktreeSlashArgs(rest);
          if (parsedWt.action === 'usage') {
            this.feed.addNotice(
              'warn',
              parsedWt.error ??
                'Usage: $worktree [status [task] | list | create [task] [--base <ref>] | clean [task] [--keep-branch] [--force] | prune | on | off]',
            );
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'mode') {
            this.app.worktrees.setPreferenceEnabled(parsedWt.enabled);
            const effective = this.app.worktrees.isAutoWorktreeEnabled();
            const envOv = this.app.worktrees.getEnvOverride();
            this.feed.addNotice(
              'ok',
              `Default auto-worktree: ${parsedWt.enabled ? 'on' : 'off'}${envOv !== undefined ? ` (effective: ${effective ? 'on' : 'off'} via ORC_WORKTREE)` : ''}`,
            );
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'list') {
            const overview = await this.app.worktrees.listDomainWorktrees({
              domainSlug: this.domain.slug,
              cwd: this.currentCwd(),
            });
            this.feed.addNotice('info', 'Worktrees', formatDomainWorktreesReport(overview));
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'prune') {
            const res = await this.app.worktrees.prune(this.currentCwd(), this.domain.slug);
            this.feed.addNotice(
              res.ok ? 'ok' : 'warn',
              `${res.message}${res.reconciledTaskCodes.length > 0 ? ` (reconciled: ${res.reconciledTaskCodes.join(', ')})` : ''}`,
            );
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'status') {
            const targetRef = parsedWt.taskRef ?? this.activeTask?.id;
            if (!targetRef) {
              const overview = await this.app.worktrees.listDomainWorktrees({
                domainSlug: this.domain.slug,
                cwd: this.currentCwd(),
              });
              this.feed.addNotice('info', 'Worktrees', formatDomainWorktreesReport(overview));
              this.refreshUi();
              return;
            }
            const target = this.app.planner.resolveTaskOrThrow(targetRef, {
              domainSlug: this.domain.slug,
              archived: 'all',
            });
            const inspected = await this.app.worktrees.inspectTaskWorktree(target.id);
            if (this.activeTask?.id === inspected.task.id) {
              this.activeTask = inspected.task;
            }
            this.feed.addNotice(
              'info',
              `Worktree · ${inspected.task.code}`,
              formatWorktreeInspectionReport(inspected),
            );
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'create') {
            const targetRef = parsedWt.taskRef ?? this.activeTask?.id;
            if (!targetRef) {
              this.feed.addNotice(
                'warn',
                'Select an active task or pass a task code: $worktree create <taskCode> [--base <ref>]',
              );
              this.refreshUi();
              return;
            }
            const target = this.app.planner.resolveTaskOrThrow(targetRef, {
              domainSlug: this.domain.slug,
            });
            const res = await this.app.worktrees.ensureTaskWorktree(target.id, {
              useWorktree: true,
              recreateIfCleaned: true,
              ...(parsedWt.baseRef ? { baseRef: parsedWt.baseRef } : {}),
              ...(parsedWt.targetRepoCwd ? { targetRepoCwd: parsedWt.targetRepoCwd } : {}),
              ...(parsedWt.branchName ? { branchName: parsedWt.branchName } : {}),
            });
            if (this.activeTask?.id === res.task.id) {
              this.activeTask = res.task;
            }
            if (res.worktree && (res.status === 'created' || res.status === 'reused')) {
              this.feed.addNotice(
                'ok',
                `${res.status === 'created' ? 'Created' : 'Reused'} worktree for ${res.task.code}`,
                formatTaskWorktreeLine(res.worktree),
              );
            } else {
              this.feed.addNotice(
                'warn',
                `Worktree ${res.status} for ${res.task.code}`,
                res.reason,
              );
            }
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'clean') {
            const targetRef = parsedWt.taskRef ?? this.activeTask?.id;
            if (!targetRef) {
              this.feed.addNotice(
                'warn',
                'Select an active task or pass a task code: $worktree clean <taskCode> [--keep-branch] [--force]',
              );
              this.refreshUi();
              return;
            }
            const target = this.app.planner.resolveTaskOrThrow(targetRef, {
              domainSlug: this.domain.slug,
              archived: 'all',
            });
            const res = await this.app.worktrees.cleanupTaskWorktree(target.id, {
              deleteBranch: parsedWt.deleteBranch,
              force: parsedWt.force,
            });
            if (this.activeTask?.id === res.task.id) {
              this.activeTask = res.task;
            }
            this.feed.addNotice(res.result.ok ? 'ok' : 'err', res.result.message);
            this.refreshUi();
            return;
          }
          return;
        }

        case 'orc': {
          await this.handleOrcSlashCommand(rest);
          return;
        }

        case 'role':
        case 'roles': {
          await this.handleRoleSlashCommand(rest);
          return;
        }

        case 'preset':
        case 'presets': {
          this.handlePresetSlashCommand(rest);
          return;
        }

        case 'council': {
          if (!rest) {
            this.feed.addNotice(
              'warn',
              'Usage: $council <question>  (or @council <question>)',
              'Configure Council seats via $role council add <name> <harness:id[@model]>',
            );
            this.refreshUi();
            return;
          }
          await this.runCouncilTurn(rest, undefined, `$council ${rest}`);
          return;
        }

        case 'review': {
          await this.handleReviewSlashCommand(rest);
          return;
        }

        case 'think': {
          if (!rest) {
            this.cycleReasoningEffort();
            this.feed.addNotice('ok', `Reasoning effort → ${this.reasoningEffort}`, undefined, {
              dedupKey: 'pref:effort',
            });
            this.refreshUi();
            return;
          }
          if (!EFFORT_CYCLE.includes(rest as ReasoningEffort)) {
            this.feed.addNotice('warn', 'Usage: $think [off | low | medium | high]');
            this.refreshUi();
            return;
          }
          this.reasoningEffort = rest as ReasoningEffort;
          if (this.bindingOverride) {
            this.bindingOverride = {
              ...this.bindingOverride,
              reasoningEffort: this.reasoningEffort,
            };
          }
          this.app.updateUiPreferences({ reasoningEffort: this.reasoningEffort });
          this.syncActivePresetState();
          this.feed.addNotice('ok', `Reasoning effort → ${this.reasoningEffort}`, undefined, {
            dedupKey: 'pref:effort',
          });
          this.refreshUi();
          return;
        }

        case 'permission':
        case 'perm': {
          const permTokens = rest ? rest.split(/\s+/u).filter(Boolean) : [];
          const permSub = (permTokens[0] ?? '').toLowerCase();
          if (permSub === 'guard') {
            const guardArg = (permTokens[1] ?? '').toLowerCase();
            const currentGuard = this.app.getUiPreferences().dangerGuard;
            if (guardArg === 'status' || guardArg === 'show') {
              this.feed.addNotice(
                'info',
                `Dangerous-action guard: ${currentGuard ? 'on' : 'off'}`,
                'Use $permission guard on|off to toggle per-call confirmation for high-risk commands.',
                { dedupKey: 'pref:danger-guard' },
              );
              this.refreshUi();
              return;
            }
            let nextGuard: boolean;
            if (!guardArg) {
              nextGuard = !currentGuard;
            } else if (guardArg === 'on' || guardArg === 'true' || guardArg === 'enable') {
              nextGuard = true;
            } else if (guardArg === 'off' || guardArg === 'false' || guardArg === 'disable') {
              nextGuard = false;
            } else {
              this.feed.addNotice('warn', 'Usage: $permission guard [on | off | status]');
              this.refreshUi();
              return;
            }
            this.app.updateUiPreferences({ dangerGuard: nextGuard });
            this.feed.addNotice(
              nextGuard ? 'ok' : 'warn',
              `Dangerous-action guard → ${nextGuard ? 'on' : 'off'}`,
              nextGuard
                ? 'High-risk commands require explicit per-call confirmation in ask & auto modes.'
                : 'High-risk confirmation guard disabled (normal permission mode rules still apply).',
              { dedupKey: 'pref:danger-guard' },
            );
            this.refreshUi();
            return;
          }

          let nextMode: PermissionMode;
          if (!rest) {
            const nextIdx = (PERM_CYCLE.indexOf(this.permissionMode) + 1) % PERM_CYCLE.length;
            nextMode = PERM_CYCLE[nextIdx]!;
          } else if (PERM_CYCLE.includes(permSub as PermissionMode) && permTokens.length === 1) {
            nextMode = permSub as PermissionMode;
          } else {
            this.feed.addNotice('warn', 'Usage: $permission [readonly | ask | auto | guard [on | off]]');
            this.refreshUi();
            return;
          }
          this.setPermissionMode(nextMode);
          this.feed.addNotice('ok', `Permission mode → ${this.permissionMode}`, undefined, {
            dedupKey: 'pref:permission',
          });
          this.refreshUi();
          return;
        }

        case 'output': {
          if (!rest) {
            this.outputMode = toggleOutputMode(this.outputMode);
          } else {
            const parsed = parseOutputMode(rest);
            if (!parsed) {
              this.feed.addNotice('warn', 'Usage: $output [standard | minimal]');
              this.refreshUi();
              return;
            }
            this.outputMode = parsed;
          }
          this.app.updateUiPreferences({ outputMode: this.outputMode });
          this.feed.addNotice(
            'ok',
            `Output mode → ${formatOutputModeDescription(this.outputMode)}`,
            undefined,
            { dedupKey: 'pref:output' },
          );
          this.refreshUi();
          return;
        }

        case 'lang': {
          const arg = rest.trim();
          const lower = arg.toLowerCase();
          if (!arg || lower === 'show') {
            const info = this.app.getLocaleInfo(this.options.language);
            this.feed.addNotice('info', formatLanguageStatus(info), undefined, {
              dedupKey: 'pref:lang',
            });
            this.refreshUi();
            return;
          }
          const nextPref: LanguagePreference | undefined =
            lower === 'toggle' ? toggleLocale(getActiveLocale()) : parseLanguagePreference(arg);
          if (!nextPref) {
            this.feed.addNotice('warn', t('lang.usage'));
            this.refreshUi();
            return;
          }
          this.app.updateUiPreferences({ language: nextPref });
          const effectiveLocale =
            nextPref === 'auto' ? this.app.getLocaleInfo().locale : nextPref;
          setActiveLocale(effectiveLocale);
          this.launchDeck.invalidate();
          this.missionStrip.invalidate();
          this.taskSidebar.invalidate();
          this.statusLine.invalidate();
          this.composer.invalidate();
          this.feed.invalidate();
          this.feed.addNotice(
            'ok',
            t('lang.updated', {
              localeName: formatLocaleName(effectiveLocale, effectiveLocale),
              pref: nextPref,
            }),
            undefined,
            { dedupKey: 'pref:lang' },
          );
          this.refreshUi();
          return;
        }

        case 'context': {
          if (rest === 'on') {
            this.injectWorkspaceContext = true;
            this.app.updateUiPreferences({ injectWorkspaceContext: true });
            this.feed.addNotice('ok', 'Workspace context file auto-injection enabled.', undefined, {
              dedupKey: 'pref:context',
            });
          } else if (rest === 'off') {
            this.injectWorkspaceContext = false;
            this.app.updateUiPreferences({ injectWorkspaceContext: false });
            this.feed.addNotice('ok', 'Workspace context file auto-injection disabled.', undefined, {
              dedupKey: 'pref:context',
            });
          } else {
            await this.refreshWorkspaceAndDiagnostics();
            const ws = this.workspaceSnapshot;
            const skills = ws?.skills ?? [];
            const shownSkills = skills.slice(0, 20);
            const lines = [
              `Auto-inject: ${this.injectWorkspaceContext ? 'ON' : 'OFF'}`,
              `Context files (${ws?.contextFiles.length ?? 0}, ~${ws?.estimatedContextTokens ?? 0} tok):`,
              ...(ws && ws.contextFiles.length > 0
                ? ws.contextFiles.map(
                    (f) => `  · [${f.scope}] ${f.displayPath} (~${f.estimatedTokens} tok)`,
                  )
                : ['  (none)']),
              `Skills (${skills.length}, collisions: ${ws?.skillCollisions.length ?? 0}, trigger with ${SKILL_INVOKE_PREFIX}):`,
              ...(shownSkills.length > 0
                ? [
                    ...shownSkills.map((s) => `  · [${s.scope}] ${SKILL_INVOKE_PREFIX}${s.name} (${s.source})`),
                    ...(skills.length > shownSkills.length
                      ? [`  · … +${skills.length - shownSkills.length} more`]
                      : []),
                  ]
                : ['  (none)']),
              `Prompt templates (${ws?.promptTemplates.length ?? 0}):`,
              ...(ws && ws.promptTemplates.length > 0
                ? ws.promptTemplates.map(
                    (t) => `  · $prompt ${t.name} (${t.scope}) — ${t.description}`,
                  )
                : ['  (none)']),
            ];
            this.feed.addNotice('info', 'Loaded Workspace Context & Assets', lines.join('\n'));
          }
          this.refreshUi();
          return;
        }

        case 'prompt': {
          if (!rest) {
            const templates = this.workspaceSnapshot?.promptTemplates ?? [];
            if (templates.length === 0) {
              this.feed.addNotice(
                'warn',
                'No prompt templates found.',
                'Create Markdown files under .orc/prompts/<name>.md or ~/.orc/prompts/<name>.md.',
              );
              this.refreshUi();
              return;
            }
            const modal = new FuzzyPickerModal(
              'Prompt Templates',
              templates.map((t) => ({
                id: t.name,
                group: t.scope.toUpperCase(),
                label: t.name,
                description: t.description,
                value: t.name,
              })),
              (picked) => {
                this.closeOverlay();
                this.composer.editor.setText(`$prompt ${picked.value} `);
                this.tui.requestRender();
              },
              () => this.closeOverlay(),
              () => this.tui.requestRender(),
            );
            this.openOverlay(modal, '78%');
            return;
          }
          const parts = rest.split(/\s+/u);
          const name = parts[0]!;
          const args = rest.slice(name.length).trim();
          const expanded = await this.app.workspace.expandPromptTemplate(
            this.currentCwd(),
            name,
            args,
          );
          this.feed.addNotice('info', `Expanded prompt template '${expanded.template.name}'`);
          await this.sendChatTurn(expanded.prompt);
          return;
        }

        case 'doctor': {
          await this.refreshWorkspaceAndDiagnostics();
          const rep = this.diagnosticsReport;
          if (!rep || rep.items.length === 0) {
            this.feed.addNotice(
              'ok',
              `All checks passed (ready ACP: ${rep?.readyAcpCount ?? 0}, providers: ${rep?.readyProviderCount ?? 0}).`,
            );
          } else {
            const hasErrors = rep.items.some((i) => i.severity === 'error');
            const body = rep.items
              .map(
                (i) =>
                  `[${i.severity.toUpperCase()}] ${i.title}\n  ${i.detail}${i.fixHint ? `\n  Fix: ${i.fixHint}` : ''}`,
              )
              .join('\n');
            this.feed.addNotice(
              hasErrors ? 'err' : 'warn',
              `Diagnostics found ${rep.items.length} item(s)`,
              body,
            );
          }
          this.refreshUi();
          return;
        }

        case 'discover': {
          // Compatibility alias for $agent discover
          await this.handleSlashCommand('$agent discover');
          return;
        }

        case 'provider': {
          const parts = rest ? rest.split(/\s+/u) : [];
          const sub = parts[0]?.toLowerCase();

          if (!sub) {
            await this.openProviderHub();
            return;
          }

          if (sub === 'list') {
            const providers = this.app.agents.listProviders();
            const activeId = this.app.agents.getActiveProviderId();
            const body =
              providers.length > 0
                ? providers
                    .map(
                      (p) =>
                        `${p.id === activeId ? '●' : p.enabled ? '○' : '×'} ${p.id.padEnd(18)} ${p.defaultModel.padEnd(24)} (${p.models.length} models)  ${p.secretRef ?? (p.apiKeyEnv ? `env:${p.apiKeyEnv}` : '-')}`,
                    )
                    .join('\n')
                : '(no providers configured — run $provider to add from models.dev or senv)';
            this.feed.addNotice('info', `Configured Providers (${providers.length})`, body);
            this.refreshUi();
            return;
          }

          if (sub === 'use' && parts[1]) {
            this.activateProviderInUi(parts[1]);
            return;
          }

          if (sub === 'enable' && parts[1]) {
            const updated = this.app.agents.setProviderEnabled(parts[1], true);
            this.feed.addNotice('ok', `Enabled provider '${updated.id}'`);
            this.refreshUi();
            return;
          }

          if (sub === 'disable' && parts[1]) {
            const updated = this.app.agents.setProviderEnabled(parts[1], false);
            this.feed.addNotice('ok', `Disabled provider '${updated.id}'`);
            this.refreshUi();
            return;
          }

          if (sub === 'remove' && parts[1]) {
            const removed = this.app.agents.removeProvider(parts[1]);
            this.feed.addNotice(
              removed ? 'ok' : 'warn',
              removed ? `Removed provider '${parts[1]}'` : `Provider '${parts[1]}' not found`,
            );
            this.refreshUi();
            return;
          }

          if (sub === 'refresh') {
            this.setBusy(true, 'Refreshing models.dev catalog');
            try {
              const status = await this.app.agents.refreshCatalog();
              this.feed.addNotice(
                'ok',
                `models.dev catalog cached: ${status.providerCount} providers, ${status.modelCount} models`,
                `Cache path: ${status.cachePath}`,
              );
            } finally {
              this.setBusy(false);
            }
            return;
          }

          if (sub === 'catalog') {
            const query = parts.slice(1).join(' ').trim() || undefined;
            await this.openCatalogProviderPicker(query);
            return;
          }

          if (sub === 'add' && parts[1]) {
            this.setBusy(true, `Loading ${parts[1]} from models.dev`);
            try {
              await this.app.agents.ensureCatalogLoaded(true);
              const added = this.app.agents.addProviderFromCatalog(parts[1], { activate: true });
              this.bindingOverride = {
                harnessKind: this.llmHarnessKind,
                providerId: added.id,
                model: added.defaultModel,
                permissionMode: this.permissionMode,
              };
              this.syncActivePresetState();
              this.feed.addNotice(
                'ok',
                `Added & activated '${added.id}' (${added.models.length} models, default ${added.defaultModel})`,
                added.apiKeyEnv ? `Key env: ${added.apiKeyEnv}. Press Ctrl+L to pick a model.` : undefined,
              );
            } finally {
              this.setBusy(false);
            }
            await this.refreshWorkspaceAndDiagnostics();
            return;
          }

          if (sub === 'senv') {
            const args = parts.slice(1);
            if (args.length === 0) {
              await this.openSenvImportPicker();
              return;
            }
            const syncAll = args.includes('--all') || args[0] === 'all';
            const aliases = syncAll ? undefined : args.filter((a) => a !== 'sync');
            this.setBusy(
              true,
              aliases && aliases.length > 0
                ? `Importing senv: ${aliases.join(', ')}`
                : 'Importing all senv providers',
            );
            try {
              const res = await this.app.agents.syncProvidersFromSenv({
                ...(aliases && aliases.length > 0 ? { aliases } : {}),
                activate: true,
              });
              const active = res.synced[0];
              if (active) {
                this.bindingOverride = {
                  harnessKind: this.llmHarnessKind,
                  providerId: active.id,
                  model: active.defaultModel,
                  permissionMode: this.permissionMode,
                };
                this.syncActivePresetState();
              }
              const body = res.synced
                .map((p) => `  ✓ ${p.id.padEnd(18)} ${p.defaultModel} (${p.models.length} models) [${p.secretRef ?? '-'}]`)
                .join('\n');
              this.feed.addNotice(
                'ok',
                `Imported ${res.synced.length} provider(s) from senv${active ? ` · active → ${active.id}` : ''}`,
                `${body}\n\nPress Ctrl+L to pick from ${active?.id ?? 'active provider'} (${active?.models.length ?? 0} models).`,
              );
            } finally {
              this.setBusy(false);
            }
            await this.refreshWorkspaceAndDiagnostics();
            return;
          }

          this.feed.addNotice(
            'warn',
            'Usage: $provider [list | use <id> | catalog [q] | add <catalogId> | senv [alias|--all] | refresh | enable|disable|remove <id>]',
          );
          this.refreshUi();
          return;
        }

        case 'senv': {
          // Compatibility redirect from removed $senv command to $provider senv
          await this.handleSlashCommand(rest ? `$provider senv ${rest}` : '$provider senv');
          return;
        }

        case 'engine': {
          if (!rest) {
            const next: LlmHarnessKind = this.llmHarnessKind === 'native' ? 'pi' : 'native';
            this.llmHarnessKind = next;
            this.app.updateUiPreferences({ llmHarnessKind: next });
            this.app.agents.setDefaultHarnessKind(next);
            if (this.bindingOverride && this.bindingOverride.harnessKind !== 'acp') {
              this.bindingOverride = { ...this.bindingOverride, harnessKind: next };
            }
            this.syncActivePresetState();
            this.feed.addNotice('ok', `LLM engine switched → ${next}`, undefined, {
              dedupKey: 'pref:engine',
            });
            this.refreshUi();
            return;
          }
          if (rest === 'native' || rest === 'pi') {
            this.llmHarnessKind = rest;
            this.app.updateUiPreferences({ llmHarnessKind: rest });
            this.app.agents.setDefaultHarnessKind(rest);
            if (this.bindingOverride && this.bindingOverride.harnessKind !== 'acp') {
              this.bindingOverride = { ...this.bindingOverride, harnessKind: rest };
            }
            this.syncActivePresetState();
            this.feed.addNotice('ok', `LLM engine → ${rest}`, undefined, {
              dedupKey: 'pref:engine',
            });
            this.refreshUi();
            return;
          }
          if (rest === 'acp') {
            this.app.agents.setDefaultHarnessKind('acp');
            this.bindingOverride = undefined;
            this.syncActivePresetState();
            this.feed.addNotice('ok', 'Default harness → acp', undefined, {
              dedupKey: 'pref:engine',
            });
            this.refreshUi();
            return;
          }
          this.feed.addNotice('warn', 'Usage: $engine [native | pi | acp]');
          this.refreshUi();
          return;
        }

        case 'model': {
          if (!rest) {
            await this.openModelPicker();
            return;
          }
          if (rest.toLowerCase() === 'all') {
            await this.openModelPicker(undefined, { allProviders: true });
            return;
          }
          if (rest.toLowerCase() === 'refresh') {
            await this.openModelPicker(undefined, { forceRefresh: true });
            return;
          }
          if (rest.includes(':')) {
            this.bindingOverride = parseBindingSpec(rest, { permissionMode: this.permissionMode });
            if (this.bindingOverride.providerId) {
              this.app.agents.useProvider(this.bindingOverride.providerId);
            }
          } else {
            // Bare model id: update model on the currently active agent
            const active = this.resolveActiveBindingInfo();
            if (active.harnessKind === 'acp' && active.acpAgentId) {
              this.bindingOverride = {
                harnessKind: 'acp',
                acpAgentId: active.acpAgentId,
                model: rest,
                permissionMode: this.permissionMode,
              };
            } else {
              const provId = active.providerId ?? this.app.agents.getActiveProviderId();
              if (!provId) {
                throw new Error('No active provider configured. Run $provider first.');
              }
              this.bindingOverride = {
                harnessKind: this.llmHarnessKind,
                providerId: provId,
                model: rest,
                permissionMode: this.permissionMode,
              };
            }
          }
          this.syncActivePresetState();
          this.feed.addNotice('ok', `Active model → ${formatBinding(this.bindingOverride)}`, undefined, {
            dedupKey: 'pref:model',
          });
          this.refreshUi();
          return;
        }

        case 'agent': {
          if (!rest) {
            await this.openAgentPicker();
            return;
          }
          const parts = rest.split(/\s+/u);
          const sub = parts[0]!.toLowerCase();
          if (sub === 'list') {
            const settings = this.app.agents.getHarnixSettings();
            const providers = this.app.agents.listProviders();
            const acpEntries = Object.values(settings.acp.agents);
            const presets = this.app.agents.listAgentPresets();
            const activePreset = this.resolveActivePreset();
            const lines = [
              `Default Harness: ${settings.defaultKind}`,
              `Presets: ${presets.map((p) => `${p.id}${p.id === activePreset?.id ? '*' : ''}(${formatAgentPresetSpec(p)})`).join(', ') || '(none — run $preset save <name>)'}`,
              `Providers: ${providers.map((p) => `${p.id}(${p.defaultModel})`).join(', ') || '(none)'}`,
              `ACP Agents: ${acpEntries.map((a) => `${a.id}${a.id === settings.acp.defaultAgentId ? '*' : ''}`).join(', ') || '(none — run $agent discover)'}`,
            ];
            this.feed.addNotice('info', 'Configured Harnesses & Agents', lines.join('\n'));
            this.refreshUi();
            return;
          }
          if (sub === 'discover') {
            this.setBusy(true, 'Scanning local ACP agents');
            try {
              const res = await this.app.agents.discoverLocalAgents({ sync: true });
              const lines = res.discovered.map(
                (d) =>
                  `  ${d.status === 'not_found' ? '·' : '✓'} ${d.id.padEnd(14)} ${d.status.padEnd(10)} ${d.suggestedEntry.command}`,
              );
              this.feed.addNotice(
                'ok',
                `Synced ${res.syncedIds.length} local ACP agent(s): ${res.syncedIds.join(', ') || '(none)'}`,
                lines.join('\n'),
              );
            } finally {
              this.setBusy(false);
            }
            await this.refreshWorkspaceAndDiagnostics();
            return;
          }
          if (sub === 'probe') {
            const kindArg = (parts[1] || undefined) as 'native' | 'pi' | 'acp' | undefined;
            this.setBusy(true, `Probing ${kindArg ?? 'default'} harness`);
            try {
              const res = await this.app.agents.probe({
                ...(kindArg ? { kind: kindArg } : {}),
                cwd: this.currentCwd(),
              });
              this.feed.addNotice(res.ok ? 'ok' : 'err', `[${res.kind}] ${res.message}`);
            } finally {
              this.setBusy(false);
            }
            return;
          }
          const lower = rest.toLowerCase();
          if (lower === 'native' || lower === 'pi') {
            await this.applyAgentSelection(`builtin:${lower}`, new Map());
            return;
          }
          const explicitPresetId = parsePresetReference(rest);
          if (explicitPresetId !== undefined) {
            const preset = this.app.agents.getAgentPreset(explicitPresetId);
            if (!preset) {
              throw new Error(`Agent preset '${explicitPresetId}' not found. Run $preset list to inspect saved presets.`);
            }
            this.applyAgentPreset(preset);
            return;
          }
          if (rest.includes(':')) {
            this.bindingOverride = parseBindingSpec(rest, { permissionMode: this.permissionMode });
            if (this.bindingOverride.providerId) {
              this.app.agents.useProvider(this.bindingOverride.providerId);
            }
            this.syncActivePresetState();
            this.feed.addNotice('ok', `Active agent → ${formatBinding(this.bindingOverride)}`, undefined, {
              dedupKey: 'pref:agent',
            });
            this.refreshUi();
            return;
          }
          const savedPreset = this.app.agents.getAgentPreset(rest);
          if (savedPreset) {
            this.applyAgentPreset(savedPreset);
            return;
          }
          // Convenience shorthand: `$agent opencode` -> connect local ACP agent directly
          const settings = this.app.agents.getHarnixSettings();
          if (!settings.acp.agents[rest] && this.discoveredAcpAgents.length === 0) {
            this.setBusy(true, 'Scanning local ACP agents');
            try {
              const res = await this.app.agents.discoverLocalAgents({ sync: false });
              this.discoveredAcpAgents = res.discovered;
            } catch {
              // Non-fatal; fall through to unknown agent error below
            } finally {
              this.setBusy(false);
            }
          }
          const discMap = new Map(this.discoveredAcpAgents.map((d) => [d.id, d]));
          if (settings.acp.agents[rest]) {
            await this.applyAgentSelection(`acp:${rest}`, discMap);
          } else if (discMap.has(rest) && discMap.get(rest)!.status !== 'not_found') {
            await this.applyAgentSelection(`connect:${rest}`, discMap);
          } else {
            throw new Error(
              `Unknown agent '${rest}'. Use $agent (Ctrl+G) to browse native, pi, and local ACP agents.`,
            );
          }
          return;
        }

        case 'agents': {
          // Compatibility alias for $agent list
          await this.handleSlashCommand('$agent list');
          return;
        }

        case 'probe': {
          // Compatibility alias for $agent probe
          await this.handleSlashCommand(rest ? `$agent probe ${rest}` : '$agent probe');
          return;
        }

        case 'domain': {
          if (!rest) {
            const domains = this.app.domains.list();
            const modal = new FuzzyPickerModal(
              'Switch Domain',
              domains.map((d) => ({
                id: d.slug,
                group: d.isActive ? 'ACTIVE' : 'DOMAIN',
                label: d.slug,
                description: `${d.name} · ${formatBinding(d.defaultBinding)}`,
                value: d.slug,
              })),
              (picked) => {
                this.closeOverlay();
                this.selectEntity({ kind: 'domain', id: picked.value });
              },
              () => this.closeOverlay(),
              () => this.tui.requestRender(),
            );
            this.openOverlay(modal, '76%');
            return;
          }
          const parts = rest.split(/\s+/u);
          const sub = parts[0];
          if (sub === 'list') {
            const lines = this.app.domains
              .list()
              .map(
                (d) =>
                  `${d.isActive ? '●' : '○'} ${d.slug.padEnd(12)} ${d.name.padEnd(14)} ${formatBinding(d.defaultBinding)}  ${d.defaultCwd ?? '-'}`,
              );
            this.feed.addNotice('info', 'Domains', lines.join('\n'));
          } else if (sub === 'use' && parts[1]) {
            this.selectEntity({ kind: 'domain', id: parts[1] });
            return;
          } else if (sub === 'new' && parts[1]) {
            const slug = parts[1];
            const name = parts.slice(2).join(' ') || slug;
            const created = this.app.domains.create({ slug, name });
            this.feed.addNotice('ok', `Created domain '${created.slug}' (${created.name})`);
          } else {
            this.feed.addNotice('warn', 'Usage: $domain [list | use <slug> | new <slug> <name>]');
          }
          this.refreshUi();
          return;
        }

        case 'new': {
          this.saveCurrentFeedSnapshot();
          this.taskReturnMode = undefined;
          this.attachedSubtask = undefined;
          if (this.conversationMode === 'sage') {
            this.activeTask = undefined;
            this.sageSession = this.app.chat.createSageSession({
              domainSlug: this.domain.slug,
              ...(rest ? { title: rest } : {}),
              ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
              ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
            });
            this.activeFeedSessionId = this.currentSessionId();
            this.feed.clear();
            this.feed.addNotice('ok', `Started new Sage session ${this.sageSession.id}`);
          } else if (this.conversationMode === 'orchestrator') {
            this.activeTask = undefined;
            this.orchestratorSession = this.app.chat.createOrchestratorSession({
              domainSlug: this.domain.slug,
              ...(rest ? { title: rest } : {}),
              ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
              ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
            });
            this.activeFeedSessionId = this.currentSessionId();
            this.feed.clear();
            this.feed.addNotice('ok', `Started new Orchestrator session ${this.orchestratorSession.id}`);
          } else {
            this.activeTask = undefined;
            this.chatSession = this.app.chat.createChatSession({
              domainSlug: this.domain.slug,
              ...(rest ? { title: rest } : {}),
              ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
              ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
            });
            this.activeFeedSessionId = this.currentSessionId();
            this.feed.clear();
            this.feed.addNotice('ok', `Started new chat session ${this.chatSession.id}`);
          }
          this.workspaceLayout.resetScrollFloor();
          this.tui.requestRender(true);
          this.refreshUi();
          return;
        }

        case 'session': {
          const parts = rest ? rest.split(/\s+/u) : [];
          const sub = parts[0]?.toLowerCase();
          const currentKind =
            this.conversationMode === 'sage'
              ? 'sage'
              : this.conversationMode === 'orchestrator'
                ? 'orchestrator'
                : 'chat';
          const loadAllSessions = (): Session[] =>
            [
              ...this.app.chat.listSageSessions(this.domain.slug),
              ...this.app.chat.listOrchestratorSessions(this.domain.slug),
              ...this.app.chat.listChatSessions(this.domain.slug),
            ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          const sessions =
            currentKind === 'sage'
              ? this.app.chat.listSageSessions(this.domain.slug)
              : currentKind === 'orchestrator'
                ? this.app.chat.listOrchestratorSessions(this.domain.slug)
                : this.app.chat.listChatSessions(this.domain.slug);
          const formatSessionBadges = (s: Session): string => {
            const tags: string[] = [];
            const live = this.app.sessionRunner.getLiveView(s.id);
            if (live) {
              tags.push(live.waitingApproval ? '▲ approval' : '▶ running');
            }
            if (this.app.notifications.getSessionNotice(s.id)) {
              tags.push('✦ unread');
            }
            return tags.length > 0 ? `[${tags.join(' · ')}] ` : '';
          };

          if (!sub || sub === 'all') {
            const showAll = sub === 'all';
            const pool = showAll ? loadAllSessions() : sessions;
            if (pool.length === 0) {
              this.feed.addNotice(
                'info',
                showAll ? `No sessions in '${this.domain.slug}' yet.` : `No ${currentKind} sessions yet.`,
              );
              this.refreshUi();
              return;
            }
            const activeId = this.currentSession().id;
            const kindTitle = showAll
              ? 'All'
              : currentKind === 'sage'
                ? 'Sage'
                : currentKind === 'orchestrator'
                  ? 'Orchestrator'
                  : 'Chat';
            const modal = new FuzzyPickerModal(
              `${kindTitle} Sessions (${this.domain.slug})`,
              pool.map((s) => {
                const live = this.app.sessionRunner.getLiveView(s.id);
                const unread = Boolean(this.app.notifications.getSessionNotice(s.id));
                const group = !this.activeTask && s.id === activeId
                  ? 'CURRENT'
                  : live
                    ? 'RUNNING'
                    : unread
                      ? 'UNREAD'
                      : s.kind.toUpperCase();
                return {
                  id: s.id,
                  group,
                  label: `${formatSessionBadges(s)}${showAll ? `[${formatSessionKindTag(s.kind)}] ` : ''}${s.title}`,
                  description: `${s.id} · ${formatRelativeTime(s.updatedAt)}`,
                  value: s.id,
                };
              }),
              (picked) => {
                this.closeOverlay();
                this.selectEntity({ kind: 'session', id: picked.value });
              },
              () => this.closeOverlay(),
              () => this.tui.requestRender(),
            );
            this.openOverlay(modal, '80%');
            return;
          }
          if (sub === 'list') {
            const showAll = parts[1]?.toLowerCase() === '--all' || parts[1]?.toLowerCase() === 'all';
            const pool = showAll ? loadAllSessions() : sessions;
            const activeId = this.currentSession().id;
            const body =
              pool.length > 0
                ? pool
                    .map((s) => {
                      const isRunning = this.app.sessionRunner.isSessionRunning(s.id);
                      const isUnread = Boolean(this.app.notifications.getSessionNotice(s.id));
                      const marker = !this.activeTask && s.id === activeId
                        ? '●'
                        : isRunning
                          ? '▶'
                          : isUnread
                            ? '✦'
                            : '○';
                      const modeTag = showAll ? `[${formatSessionKindTag(s.kind)}] `.padEnd(7) : '';
                      const badges = formatSessionBadges(s);
                      return `${marker} ${modeTag}${s.id.padEnd(18)} ${(badges + s.title).slice(0, 42).padEnd(42)} ${formatRelativeTime(s.updatedAt)}`;
                    })
                    .join('\n')
                : `(no ${showAll ? '' : `${currentKind} `}sessions)`;
            this.feed.addNotice(
              'info',
              `Sessions (${this.domain.slug} · ${showAll ? 'all' : currentKind})`,
              body,
            );
            this.refreshUi();
            return;
          }
          if (sub === 'use' && parts[1]) {
            this.selectEntity({ kind: 'session', id: parts[1] });
            return;
          }
          if (sub === 'new') {
            const title = parts.slice(1).join(' ').trim();
            await this.handleSlashCommand(title ? `$new ${title}` : '$new');
            return;
          }
          this.feed.addNotice('warn', 'Usage: $session [list [--all] | all | use <session-id> | new [title]]');
          this.refreshUi();
          return;
        }

        case 'sessions': {
          // Compatibility alias for $session
          await this.handleSlashCommand('$session');
          return;
        }

        case 'use': {
          // Compatibility alias for $session use <id>
          if (!rest) {
            this.feed.addNotice('warn', 'Usage: $session use <session-id> (or run $session)');
            this.refreshUi();
            return;
          }
          this.selectEntity({ kind: 'session', id: rest });
          return;
        }

        case 'promote': {
          this.saveCurrentFeedSnapshot();
          this.activeTask = this.app.planner.promoteSessionToTask(this.chatSession.id, {
            ...(rest ? { title: rest } : {}),
            permissionMode: this.permissionMode,
            ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
          });
          const wtRes = await this.app.worktrees
            .ensureTaskWorktree(this.activeTask.id)
            .catch(() => undefined);
          if (wtRes?.task) {
            this.activeTask = wtRes.task;
          }
          this.attachedSubtask = undefined;
          this.conversationMode = 'orchestrator';
          this.taskReturnMode = 'orchestrator';
          this.app.updateUiPreferences({ workMode: 'orchestrator' });
          this.orchestratorSession = this.app.chat.bindSessionTask(
            this.orchestratorSession.id,
            this.activeTask.id,
          );
          this.activeFeedSessionId = this.currentSessionId();
          const wtLine = formatTaskWorktreeLine(this.activeTask.worktree);
          this.feed.addNotice(
            'ok',
            `Promoted chat → Task ${this.activeTask.code}: ${this.activeTask.title}`,
            `${wtLine ? `Worktree: ${wtLine}\n` : ''}Switched to Orchestrator mode. Converse naturally or run $plan.`,
          );
          this.refreshUi();
          return;
        }

        case 'task': {
          if (!rest) {
            this.openTaskQuickPicker();
            return;
          }
          if (rest === 'list' || rest.startsWith('list ')) {
            const listFlags = rest.slice(4).trim().toLowerCase();
            const archivedFilter: TaskArchiveFilter = listFlags.includes('--archived')
              ? 'only'
              : listFlags.includes('--all') || listFlags.includes('--include-archived')
                ? 'all'
                : 'exclude';
            const tasks = this.app.planner.listTasks(this.domain.slug, false, {
              archived: archivedFilter,
            });
            const body =
              tasks.length > 0
                ? tasks
                    .map(
                      (t) =>
                        `${this.activeTask?.id === t.id ? '●' : t.archivedAt ? '📦' : '○'} ${(t.autoCreated ? `${t.code}*` : t.code).padEnd(7)} [${t.tier.slice(0, 1).toUpperCase()}] ${t.status.padEnd(11)} ${formatTaskPolicyCompact(t.policy).padEnd(20)} ${t.activePlanVersion ? `v${t.activePlanVersion}` : '-'.padEnd(2)}  ${t.title}${t.archivedAt ? `  (archived ${formatRelativeTime(t.archivedAt)})` : ''}`,
                    )
                    .join('\n')
                : archivedFilter === 'only'
                  ? '(no archived tasks in this domain)'
                  : '(no tasks in this domain)';
            const listHeading =
              archivedFilter === 'only'
                ? `Archived Tasks in '${this.domain.slug}'`
                : archivedFilter === 'all'
                  ? `All Tasks in '${this.domain.slug}'`
                  : `Tasks in '${this.domain.slug}'`;
            this.feed.addNotice('info', listHeading, body);
          } else if (rest === 'archives' || rest === 'archived') {
            this.openBoardOverlay('archive');
            return;
          } else if (rest === 'archive' || rest.startsWith('archive ')) {
            const arg = rest.slice(7).trim();
            if (!arg) {
              if (this.activeTask) {
                this.archiveTaskInUi(this.activeTask.code);
              } else {
                this.openTaskQuickPicker({
                  title: `Archive Task (${this.domain.slug})`,
                  onSelect: (code) => this.archiveTaskInUi(code),
                });
              }
              return;
            }
            if (arg.toLowerCase() === 'list' || arg.toLowerCase() === '--list') {
              this.openBoardOverlay('archive');
              return;
            }
            const sp = arg.indexOf(' ');
            const firstTok = sp >= 0 ? arg.slice(0, sp) : arg;
            const tail = sp >= 0 ? arg.slice(sp + 1).trim() : undefined;
            const exactTarget = this.app.store.getTaskByRef(firstTok);
            if (exactTarget) {
              this.archiveTaskInUi(exactTarget.code, tail || undefined);
              return;
            }
            this.resolveTaskForTuiAction(arg, {
              pickerTitle: `Archive Task (${this.domain.slug})`,
              onResolved: (t) => this.archiveTaskInUi(t.code),
            });
            return;
          } else if (rest === 'unarchive' || rest.startsWith('unarchive ')) {
            const targetQuery = rest.slice(9).trim();
            if (!targetQuery) {
              const archived = this.app.planner.listArchivedTasks(this.domain.slug);
              if (archived.length === 0) {
                this.feed.addNotice('info', `No archived tasks in '${this.domain.slug}'.`);
                this.refreshUi();
                return;
              }
              this.openTaskQuickPicker({
                title: `Unarchive Task (${this.domain.slug})`,
                tasks: archived,
                onSelect: (code) => this.unarchiveTaskInUi(code),
              });
              return;
            }
            this.resolveTaskForTuiAction(targetQuery, {
              pickerTitle: `Unarchive Task (${this.domain.slug})`,
              archived: 'only',
              onResolved: (t) => this.unarchiveTaskInUi(t.code),
            });
            return;
          } else if (rest === 'exit') {
            if (this.isTaskDeckMode() || this.activeTask) {
              this.returnToMainSession();
              return;
            }
            this.feed.addNotice('info', `Already in Chat (${this.chatSession.id})`);
          } else if (rest === 'inbox') {
            this.openTaskInboxOverlay();
            return;
          } else if (rest === 'digest' || rest.startsWith('digest ')) {
            const digestArg = rest.slice(6).trim();
            await this.handleSlashCommand(digestArg ? `$digest ${digestArg}` : '$digest');
            return;
          } else if (rest === 'ack' || rest.startsWith('ack ')) {
            const arg = rest.slice(3).trim();
            const refs = arg ? arg.split(/[\s,]+/u).filter(Boolean) : [];
            const targets = this.app.handoffs.resolveHandoffsForAction(
              this.domain.slug,
              refs.length === 0 || refs.some((r) => r.toLowerCase() === 'all') ? undefined : refs,
            );
            if (targets.length === 0) {
              this.feed.addNotice('info', 'No pending task handoffs to acknowledge.');
            } else {
              this.dismissHandoffsInUi(targets);
            }
          } else if (rest === 'reply' || rest.startsWith('reply ')) {
            const body = rest.slice(5).trim();
            if (!body) {
              this.feed.addNotice('warn', 'Usage: $task reply <code|query> [::] <follow-up prompt>');
              this.refreshUi();
              return;
            }
            const sepIdx = body.indexOf('::');
            let targetQuery: string;
            let followUpPrompt: string;
            if (sepIdx >= 0) {
              targetQuery = body.slice(0, sepIdx).trim();
              followUpPrompt = body.slice(sepIdx + 2).trim();
            } else {
              const sp = body.indexOf(' ');
              if (sp < 0) {
                this.feed.addNotice('warn', 'Usage: $task reply <code|query> <follow-up prompt>');
                this.refreshUi();
                return;
              }
              targetQuery = body.slice(0, sp).trim();
              followUpPrompt = body.slice(sp + 1).trim();
            }
            if (!targetQuery || !followUpPrompt) {
              this.feed.addNotice('warn', 'Usage: $task reply <code|query> [::] <follow-up prompt>');
              this.refreshUi();
              return;
            }
            this.resolveTaskForTuiAction(targetQuery, {
              pickerTitle: `Reply to Task (${this.domain.slug})`,
              onResolved: (t) => {
                void this.replyToTaskInBackground(t.code, followUpPrompt);
              },
            });
            return;
          } else if (rest === 'wrapup' || rest.startsWith('wrapup ')) {
            const wrapArg = rest.slice(6).trim();
            const showForTask = (target: Task) => {
              const record = this.app.store.getTaskWrapup(target.id);
              if (!record) {
                this.feed.addNotice('info', `No wrap-up recorded for ${target.code} (${target.title}).`);
              } else {
                this.feed.addNotice(
                  'info',
                  `Wrap-up · ${target.code}`,
                  formatTaskWrapupDetail(target, record),
                );
              }
              this.refreshUi();
            };
            const clearForTask = (target: Task) => {
              const deleted = this.app.store.deleteTaskWrapup(target.id);
              this.feed.addNotice(
                deleted ? 'ok' : 'info',
                deleted
                  ? `Cleared wrap-up record for ${target.code} (${target.title}).`
                  : `No wrap-up record to clear for ${target.code}.`,
              );
              this.refreshUi();
            };

            if (!wrapArg) {
              if (this.activeTask) {
                showForTask(this.activeTask);
              } else {
                const recent = this.app.store.listDomainTaskWrapups(this.domain.id, { limit: 15 });
                this.feed.addNotice(
                  'info',
                  `Task Wrap-ups in '${this.domain.slug}'`,
                  formatDomainWrapupsList(recent),
                );
                this.refreshUi();
              }
              return;
            }
            if (wrapArg.toLowerCase() === 'clear') {
              if (!this.activeTask) {
                this.feed.addNotice('warn', 'Usage: $task wrapup <code|query> clear (or select an active task first).');
                this.refreshUi();
                return;
              }
              clearForTask(this.activeTask);
              return;
            }
            const clearSuffixMatch = /^(.+?)\s+clear$/iu.exec(wrapArg);
            if (clearSuffixMatch?.[1]) {
              const targetQuery = clearSuffixMatch[1].trim();
              this.resolveTaskForTuiAction(targetQuery, {
                pickerTitle: `Clear Task Wrap-up (${this.domain.slug})`,
                archived: 'all',
                onResolved: (t) => clearForTask(t),
              });
              return;
            }
            this.resolveTaskForTuiAction(wrapArg, {
              pickerTitle: `Inspect Task Wrap-up (${this.domain.slug})`,
              archived: 'all',
              onResolved: (t) => showForTask(t),
            });
            return;
          } else if (rest === 'show' || rest.startsWith('show ')) {
            const targetQuery = rest.slice(4).trim();
            if (targetQuery) {
              this.resolveTaskForTuiAction(targetQuery, {
                pickerTitle: `Inspect Task (${this.domain.slug})`,
                archived: 'all',
                onResolved: (t) => {
                  this.showTaskOverviewInUi(t.id);
                  this.refreshUi();
                },
              });
              return;
            }
            if (!this.activeTask) {
              this.feed.addNotice('warn', 'No active task selected. Pass a task code/query or use $task use.');
            } else {
              this.showTaskOverviewInUi(this.activeTask.id);
            }
          } else if (rest === 'auto' || rest.startsWith('auto ')) {
            const arg = rest.slice(4).trim().toLowerCase();
            if (!arg) {
              const enabled = this.app.getUiPreferences().autoTrackOrchestratorTasks;
              this.feed.addNotice(
                'info',
                `Orchestrator auto task tracking: ${enabled ? 'on' : 'off'}`,
                'Use $task auto on|off to toggle automatic long-horizon task creation.',
              );
            } else if (arg === 'on' || arg === 'off') {
              const prefs = this.app.updateUiPreferences({
                autoTrackOrchestratorTasks: arg === 'on',
              });
              this.feed.addNotice(
                'ok',
                `Orchestrator auto task tracking: ${prefs.autoTrackOrchestratorTasks ? 'on' : 'off'}`,
              );
            } else {
              this.feed.addNotice('warn', 'Usage: $task auto [on|off]');
            }
          } else if (rest.startsWith('policy ')) {
            if (!this.activeTask) {
              this.feed.addNotice('warn', 'No active task selected.');
            } else {
              const { patch, reason } = parseTaskPolicyArguments(rest.slice(7));
              this.activeTask = this.app.planner.updateTaskPolicy(this.activeTask.id, patch, {
                ...(reason ? { reason } : {}),
                actor: 'user',
              });
              this.feed.addNotice(
                'ok',
                `Updated ${this.activeTask.code} policy → ${this.activeTask.tier} (${formatTaskPolicyCompact(this.activeTask.policy)})`,
              );
            }
          } else if (rest.startsWith('status ') || rest.startsWith('transition ')) {
            if (!this.activeTask) {
              this.feed.addNotice('warn', 'No active task selected.');
            } else {
              const body = rest.replace(/^(?:status|transition)\s+/u, '').trim();
              const sp = body.indexOf(' ');
              const targetRaw = sp >= 0 ? body.slice(0, sp) : body;
              const reason = sp >= 0 ? body.slice(sp + 1).trim() : undefined;
              const res = this.app.planner.transitionTask(
                this.activeTask.id,
                parseTaskStatusStrict(targetRaw),
                { ...(reason ? { reason } : {}), actor: 'user' },
              );
              this.activeTask = res.task;
              this.feed.addNotice('ok', `Task ${this.activeTask.code} → ${this.activeTask.status}`);
            }
          } else if (rest === 'complete' || rest.startsWith('complete ')) {
            const rawArg = rest.slice(8).trim();
            if (!rawArg) {
              if (!this.activeTask) {
                this.openTaskQuickPicker({
                  title: `Complete Task (${this.domain.slug})`,
                  onSelect: (code) => this.completeTaskInUi(code, undefined, { keepFocus: true }),
                });
                return;
              }
              this.completeTaskInUi(this.activeTask.code);
              return;
            }
            const sepIdx = rawArg.indexOf('::');
            const headPart = (sepIdx >= 0 ? rawArg.slice(0, sepIdx) : rawArg).trim();
            const sepSummary = sepIdx >= 0 ? rawArg.slice(sepIdx + 2).trim() || undefined : undefined;
            const firstSp = headPart.indexOf(' ');
            const firstTok = firstSp >= 0 ? headPart.slice(0, firstSp) : headPart;
            const restAfterFirst = firstSp >= 0 ? headPart.slice(firstSp + 1).trim() || undefined : undefined;
            const exactTarget = this.app.store.getTaskByRef(firstTok);
            if (exactTarget) {
              this.completeTaskInUi(exactTarget.code, sepSummary ?? restAfterFirst, {
                keepFocus: this.activeTask?.id !== exactTarget.id,
              });
              return;
            }
            if (sepIdx >= 0 && headPart) {
              this.resolveTaskForTuiAction(headPart, {
                pickerTitle: `Complete Task (${this.domain.slug})`,
                onResolved: (t) =>
                  this.completeTaskInUi(t.code, sepSummary, {
                    keepFocus: this.activeTask?.id !== t.id,
                  }),
              });
              return;
            }
            if (this.activeTask) {
              this.completeTaskInUi(this.activeTask.code, rawArg);
              return;
            }
            this.resolveTaskForTuiAction(rawArg, {
              pickerTitle: `Complete Task (${this.domain.slug})`,
              onResolved: (t) => this.completeTaskInUi(t.code, undefined, { keepFocus: true }),
            });
            return;
          } else if (rest === 'resume' || rest.startsWith('resume ')) {
            const rawArg = rest.slice(6).trim();
            const sepIdx = rawArg.indexOf('::');
            let head = (sepIdx >= 0 ? rawArg.slice(0, sepIdx) : rawArg).trim();
            const resumePrompt = sepIdx >= 0 ? rawArg.slice(sepIdx + 2).trim() || undefined : undefined;
            const retryFailed = /(?:^|\s)--retry-failed(?:\s|$)/u.test(head);
            if (retryFailed) {
              head = head.replace(/(?:^|\s)--retry-failed(?:\s|$)/gu, ' ').trim();
            }
            const resumeOpts = {
              ...(resumePrompt ? { prompt: resumePrompt } : {}),
              ...(retryFailed ? { resetFailed: true } : {}),
            };
            if (!head) {
              if (this.activeTask) {
                this.resumeTaskInUi(this.activeTask.code, resumeOpts);
              } else {
                this.openTaskQuickPicker({
                  title: `Resume Task (${this.domain.slug})`,
                  tasks: this.app.planner.listTasks(this.domain.slug, false, { archived: 'all' }),
                  onSelect: (code) => this.resumeTaskInUi(code, resumeOpts),
                });
              }
              return;
            }
            this.resolveTaskForTuiAction(head, {
              pickerTitle: `Resume Task (${this.domain.slug})`,
              archived: 'all',
              onResolved: (t) => this.resumeTaskInUi(t.code, resumeOpts),
            });
            return;
          } else if (rest === 'run' || rest.startsWith('run ')) {
            const rawArg = rest.slice(3).trim();
            const tokens = rawArg ? rawArg.split(/\s+/u).filter(Boolean) : [];
            let runInBg = false;
            let concurrency = 1;
            const queryTokens: string[] = [];
            for (let i = 0; i < tokens.length; i += 1) {
              const tok = tokens[i]!;
              if (tok === '--bg' || tok === '--background') {
                runInBg = true;
              } else if ((tok === '-c' || tok === '--concurrency') && tokens[i + 1]) {
                const parsed = Number.parseInt(tokens[i + 1]!, 10);
                if (!Number.isNaN(parsed) && parsed >= 1) concurrency = parsed;
                i += 1;
              } else if (
                queryTokens.length === 0 &&
                i === tokens.length - 1 &&
                /^\d+$/u.test(tok) &&
                this.activeTask
              ) {
                concurrency = Math.max(1, Number.parseInt(tok, 10));
              } else {
                queryTokens.push(tok);
              }
            }
            const targetQuery = queryTokens.join(' ').trim();
            if (!targetQuery) {
              if (this.activeTask) {
                await this.runTaskInUi(this.activeTask, { bg: runInBg, concurrency });
              } else {
                this.openTaskQuickPicker({
                  title: `Run Task (${this.domain.slug})`,
                  onSelect: (code) => {
                    const target = this.app.planner.getTask(code);
                    void this.runTaskInUi(target, { bg: runInBg, concurrency });
                  },
                });
              }
              return;
            }
            const resolved = this.app.planner.resolveTaskQuery(targetQuery, {
              domainSlug: this.domain.slug,
            });
            if (resolved.kind === 'exact' || resolved.kind === 'unique') {
              await this.runTaskInUi(resolved.task, { bg: runInBg, concurrency });
              return;
            }
            if (resolved.kind === 'ambiguous') {
              this.openTaskQuickPicker({
                title: `Run Task (${this.domain.slug})`,
                initialQuery: targetQuery,
                onSelect: (code) => {
                  const target = this.app.planner.getTask(code);
                  void this.runTaskInUi(target, { bg: runInBg, concurrency });
                },
              });
              return;
            }
            this.feed.addNotice(
              'warn',
              `No task matching '${targetQuery}' in domain '${this.domain.slug}'.`,
              'Use $task list or $task use to browse all tasks.',
            );
            this.refreshUi();
            return;
          } else if (rest === 'pause' || rest.startsWith('pause ')) {
            const arg = rest.slice(5).trim();
            if (!arg) {
              if (!this.activeTask) {
                this.openTaskQuickPicker({
                  title: `Pause Task (${this.domain.slug})`,
                  onSelect: (code) => this.pauseTaskInUi(code),
                });
                return;
              }
              this.pauseTaskInUi(this.activeTask.code);
              return;
            }
            const sp = arg.indexOf(' ');
            const firstTok = sp >= 0 ? arg.slice(0, sp) : arg;
            const tail = sp >= 0 ? arg.slice(sp + 1).trim() : undefined;
            const exactTarget = this.app.store.getTaskByRef(firstTok);
            if (exactTarget) {
              this.pauseTaskInUi(exactTarget.code, tail || undefined);
              return;
            }
            if (this.activeTask) {
              this.pauseTaskInUi(this.activeTask.code, arg);
              return;
            }
            this.resolveTaskForTuiAction(arg, {
              pickerTitle: `Pause Task (${this.domain.slug})`,
              onResolved: (t) => this.pauseTaskInUi(t.code),
            });
            return;
          } else if (/^(?:rm|delete|del|abort|prune|clean)(?:\s+.*)?$/iu.test(rest)) {
            this.feed.addNotice(
              'warn',
              '为防误删，仅支持在任务归档页面删除任务',
              '请先执行 $task archive [任务编号] 归档，再通过 $board archive 或 $task archives（Ctrl+B → 4.Archive）在归档页按 x 确认删除。',
            );
            this.refreshUi();
            return;
          } else if (rest === 'cancel' || rest.startsWith('cancel ')) {
            const arg = rest.slice(6).trim();
            if (!arg) {
              if (this.activeTask) {
                this.cancelTaskInUi(this.activeTask.code);
              } else {
                this.openTaskQuickPicker({
                  title: `Cancel Task (${this.domain.slug})`,
                  onSelect: (code) => this.cancelTaskInUi(code),
                });
              }
              return;
            }
            const sp = arg.indexOf(' ');
            const firstTok = sp >= 0 ? arg.slice(0, sp) : arg;
            const tail = sp >= 0 ? arg.slice(sp + 1).trim() : undefined;
            const exactTarget = this.app.store.getTaskByRef(firstTok);
            if (exactTarget) {
              this.cancelTaskInUi(exactTarget.code, tail || undefined);
              return;
            }
            this.resolveTaskForTuiAction(arg, {
              pickerTitle: `Cancel Task (${this.domain.slug})`,
              onResolved: (t) => this.cancelTaskInUi(t.code),
            });
            return;
          } else if (rest === 'rename' || rest.startsWith('rename ')) {
            const body = rest.slice(6).trim();
            if (!body) {
              this.feed.addNotice('warn', 'Usage: $task rename [code] <new title>');
            } else {
              const sp = body.indexOf(' ');
              const firstTok = sp >= 0 ? body.slice(0, sp) : body;
              const restTitle = sp >= 0 ? body.slice(sp + 1).trim() : '';
              const exactTarget = restTitle ? this.app.store.getTaskByRef(firstTok) : undefined;
              const targetTask = exactTarget ?? this.activeTask;
              const nextTitle = exactTarget ? restTitle : body;
              if (!targetTask) {
                this.feed.addNotice('warn', 'No active task selected. Usage: $task rename <code> <new title>');
              } else {
                const renamed = this.app.planner.renameTask(targetTask.id, nextTitle);
                if (this.activeTask?.id === renamed.id) {
                  this.activeTask = renamed;
                }
                this.feed.addNotice('ok', `Renamed ${renamed.code} → ${renamed.title}`);
              }
            }
          } else if (rest === 'use' || rest.startsWith('use ')) {
            const query = rest.slice(3).trim();
            if (!query) {
              this.openTaskQuickPicker();
              return;
            }
            this.resolveTaskForTuiAction(query, {
              pickerTitle: `Switch Task (${this.domain.slug})`,
              onResolved: (t) => this.switchToTaskFromSidebar(t.code),
            });
            return;
          } else if (rest.startsWith('bg ')) {
            let body = rest.slice(3).trim();
            let tier: ReturnType<typeof parseTaskTierStrict> | undefined;
            let preset: TaskPreset | undefined;
            let workflow: TaskWorkflow | undefined;
            let useWorktree: boolean | undefined;
            let baseRef: string | undefined;
            while (true) {
              const tierFlagMatch = /^--tier\s+(\S+)\s+/u.exec(body);
              if (tierFlagMatch?.[1]) {
                tier = parseTaskTierStrict(tierFlagMatch[1]);
                body = body.slice(tierFlagMatch[0].length).trim();
                continue;
              }
              const presetFlagMatch = /^--preset\s+(\S+)\s+/u.exec(body);
              if (presetFlagMatch?.[1]) {
                preset = parseTaskPresetStrict(presetFlagMatch[1]);
                body = body.slice(presetFlagMatch[0].length).trim();
                continue;
              }
              const workflowFlagMatch = /^--workflow\s+(\S+)\s+/u.exec(body);
              if (workflowFlagMatch?.[1]) {
                workflow = parseTaskWorkflowStrict(workflowFlagMatch[1]);
                body = body.slice(workflowFlagMatch[0].length).trim();
                continue;
              }
              const wtFlagMatch = /^(--no-worktree|--worktree)(?:\s+|$)/u.exec(body);
              if (wtFlagMatch?.[1]) {
                useWorktree = wtFlagMatch[1] === '--worktree';
                body = body.slice(wtFlagMatch[0].length).trim();
                continue;
              }
              const baseFlagMatch = /^--base\s+(\S+)\s+/u.exec(body);
              if (baseFlagMatch?.[1]) {
                baseRef = baseFlagMatch[1];
                body = body.slice(baseFlagMatch[0].length).trim();
                continue;
              }
              break;
            }
            if (!body) {
              this.feed.addNotice(
                'warn',
                'Usage: $task bg [--preset ship|shape|fix|epic|research] [--workflow orchestrator|sage] [--tier simple|medium|complex] [--no-worktree|--worktree] [--base <ref>] <title> [:: <problem>]',
              );
              this.refreshUi();
              return;
            }
            const sepIdx = body.indexOf('::');
            const rawTitle = (sepIdx >= 0 ? body.slice(0, sepIdx) : body).trim();
            const title =
              sepIdx >= 0
                ? sanitizeInlineText(rawTitle).slice(0, 80).trim() || extractSuggestedTaskTitle(body)
                : extractSuggestedTaskTitle(rawTitle);
            const problem = (sepIdx >= 0 ? body.slice(sepIdx + 2) : body).trim();
            await this.dispatchTaskInBackground(problem, {
              title,
              problem,
              commandText: trimmed,
              ...(preset ? { preset } : {}),
              ...(workflow ? { workflow } : {}),
              ...(tier ? { tier } : {}),
              ...(useWorktree !== undefined ? { useWorktree } : {}),
              ...(baseRef ? { baseRef } : {}),
              autoCreated: false,
            });
            return;
          } else if (rest.startsWith('new ')) {
            let body = rest.slice(4).trim();
            let tier: ReturnType<typeof parseTaskTierStrict> | undefined;
            let preset: TaskPreset | undefined;
            let workflow: TaskWorkflow | undefined;
            let useWorktree: boolean | undefined;
            let baseRef: string | undefined;
            while (true) {
              const tierFlagMatch = /^--tier\s+(\S+)\s+/u.exec(body);
              if (tierFlagMatch?.[1]) {
                tier = parseTaskTierStrict(tierFlagMatch[1]);
                body = body.slice(tierFlagMatch[0].length).trim();
                continue;
              }
              const presetFlagMatch = /^--preset\s+(\S+)\s+/u.exec(body);
              if (presetFlagMatch?.[1]) {
                preset = parseTaskPresetStrict(presetFlagMatch[1]);
                body = body.slice(presetFlagMatch[0].length).trim();
                continue;
              }
              const workflowFlagMatch = /^--workflow\s+(\S+)\s+/u.exec(body);
              if (workflowFlagMatch?.[1]) {
                workflow = parseTaskWorkflowStrict(workflowFlagMatch[1]);
                body = body.slice(workflowFlagMatch[0].length).trim();
                continue;
              }
              const wtFlagMatch = /^(--no-worktree|--worktree)(?:\s+|$)/u.exec(body);
              if (wtFlagMatch?.[1]) {
                useWorktree = wtFlagMatch[1] === '--worktree';
                body = body.slice(wtFlagMatch[0].length).trim();
                continue;
              }
              const baseFlagMatch = /^--base\s+(\S+)\s+/u.exec(body);
              if (baseFlagMatch?.[1]) {
                baseRef = baseFlagMatch[1];
                body = body.slice(baseFlagMatch[0].length).trim();
                continue;
              }
              break;
            }
            const sepIdx = body.indexOf('::');
            const rawTitle = (sepIdx >= 0 ? body.slice(0, sepIdx) : body).trim();
            const title =
              sepIdx >= 0
                ? sanitizeInlineText(rawTitle).slice(0, 80).trim() || extractSuggestedTaskTitle(body)
                : extractSuggestedTaskTitle(rawTitle);
            const problem = (sepIdx >= 0 ? body.slice(sepIdx + 2) : body).trim();
            const createInSage = workflow === 'sage' || (!workflow && this.conversationMode === 'sage' && !preset);
            this.rememberTaskReturnModeIfEntering();
            this.activeTask = this.app.planner.createTask({
              domainSlug: this.domain.slug,
              title,
              problem,
              ...(preset ? { preset } : {}),
              ...(tier ? { tier } : {}),
              ...(useWorktree !== undefined ? { useWorktree } : {}),
              ...(workflow
                ? {
                    policy: {
                      workflow,
                      ...(workflow === 'sage' ? { requireExplore: true } : {}),
                    },
                  }
                : createInSage
                  ? { policy: { workflow: 'sage', requireExplore: true } }
                  : {}),
              permissionMode: this.permissionMode,
              ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
              ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
            });
            const wtRes = await this.app.worktrees
              .ensureTaskWorktree(this.activeTask.id, {
                ...(useWorktree !== undefined ? { useWorktree } : {}),
                ...(baseRef ? { baseRef } : {}),
              })
              .catch(() => undefined);
            if (wtRes?.task) {
              this.activeTask = wtRes.task;
            }
            this.attachedSubtask = undefined;
            const createdMode: ConversationMode = this.modeForTask(this.activeTask);
            this.loadActiveSessionHistory();
            const wtLine = formatTaskWorktreeLine(this.activeTask.worktree);
            this.feed.addNotice(
              'ok',
              `Created task ${this.activeTask.code} [${this.activeTask.tier} · ${formatTaskPolicyCompact(this.activeTask.policy)}]: ${this.activeTask.title}`,
              `${wtLine ? `Worktree: ${wtLine}\n` : ''}${
                createdMode === 'sage'
                  ? 'Active in Sage workflow. Start conversing for reconnaissance, alignment & wrap-up (Ctrl+X returns to main session).'
                  : 'Converse naturally, run $plan, or adjust via $task policy (Ctrl+X returns to main session).'
              }`,
            );
          } else {
            this.feed.addNotice(
              'warn',
              'Usage: $task [list [--archived|--all] | show [query] | use [query] | exit | new [--tier ...] <title> [:: <problem>] | bg [--tier ...] <prompt> | run [query] [--bg] | pause [code|reason] | resume [query] [:: <note>] | reply <code|query> [::] <prompt> | complete [code|query] [summary] | ack [code|all] | inbox | digest [code|all] | archive [query] | unarchive [query] | archives | cancel [query] | rename [code] <title> | policy <...> | status <next> | auto [on|off]]',
            );
          }
          this.refreshUi();
          return;
        }

        case 'plan': {
          if (rest === 'show') {
            this.openPlanViewer();
            return;
          }
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select or create a task first ($task new or $promote).');
            this.refreshUi();
            return;
          }
          const feedItem = this.feed.startAssistantMessage(`planner · ${this.resolveActiveAgentLabel()}`);
          const ac = new AbortController();
          this.activeAbort = ac;
          const startedAt = Date.now();
          let busyOutcome: BusyOutcome = 'completed';
          this.setBusy(true, `Planning ${this.activeTask.code}`);
          try {
            const res = await this.app.planner.generatePlan(this.activeTask.id, {
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              onEvent: this.attachStreamToFeedItem(feedItem),
              onAskPermission: this.createPermissionPrompt(this.currentApprovalSourceMeta()),
            });
            this.activeTask = res.task;
            if (!feedItem.text && res.plan.markdown) {
              feedItem.text = res.plan.markdown;
            }
            feedItem.durationMs = Date.now() - startedAt;
            feedItem.warnings.push(...res.warnings);
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
            if (ac.signal.aborted) busyOutcome = 'cancelled';
            this.feed.addNotice(
              'ok',
              `Plan v${res.plan.version} ready for ${this.activeTask.code}`,
              'Press Ctrl+P to review sections, $revise <feedback> to iterate, or $approve.',
            );
          } catch (err) {
            busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'error';
            feedItem.errorMessage = err instanceof Error ? err.message : String(err);
          } finally {
            this.setBusy(false, '', busyOutcome);
          }
          return;
        }

        case 'revise': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          if (!rest) {
            this.feed.addNotice('warn', 'Usage: $revise <feedback>');
            this.refreshUi();
            return;
          }
          const feedItem = this.feed.startAssistantMessage(`planner · ${this.resolveActiveAgentLabel()}`);
          const ac = new AbortController();
          this.activeAbort = ac;
          const startedAt = Date.now();
          let busyOutcome: BusyOutcome = 'completed';
          this.setBusy(true, `Revising plan for ${this.activeTask.code}`);
          try {
            const res = await this.app.planner.revisePlan(this.activeTask.id, rest, {
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              onEvent: this.attachStreamToFeedItem(feedItem),
              onAskPermission: this.createPermissionPrompt(this.currentApprovalSourceMeta()),
            });
            this.activeTask = res.task;
            if (!feedItem.text && res.plan.markdown) {
              feedItem.text = res.plan.markdown;
            }
            feedItem.durationMs = Date.now() - startedAt;
            feedItem.warnings.push(...res.warnings);
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
            if (ac.signal.aborted) busyOutcome = 'cancelled';
            this.feed.addNotice(
              'ok',
              `Plan v${res.plan.version} revised for ${this.activeTask.code}`,
              'Press Ctrl+P to inspect or $approve when ready.',
            );
          } catch (err) {
            busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'error';
            feedItem.errorMessage = err instanceof Error ? err.message : String(err);
          } finally {
            this.setBusy(false, '', busyOutcome);
          }
          return;
        }

        case 'approve': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const res = this.app.planner.approvePlan(this.activeTask.id);
          this.activeTask = res.task;
          this.feed.addNotice(
            'ok',
            `Approved Plan v${res.plan.version} for ${this.activeTask.code}`,
            'Next: run $split to decompose into DAG subtasks.',
          );
          this.refreshUi();
          return;
        }

        case 'split': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const ac = new AbortController();
          this.activeAbort = ac;
          let busyOutcome: BusyOutcome = 'completed';
          this.setBusy(true, `Splitting ${this.activeTask.code} into DAG`);
          try {
            const res = await this.app.orchestrator.splitTaskWithAgent(this.activeTask.id, {
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
            });
            if (ac.signal.aborted) busyOutcome = 'cancelled';
            const summary = res.subtasks
              .map(
                (s) =>
                  `${s.key}  ${s.title}  ${s.dependsOn.length ? `←${s.dependsOn.join(',')}` : ''}  (${formatBinding(s.binding)})`,
              )
              .join('\n');
            this.feed.addNotice(
              'ok',
              `Split ${this.activeTask.code} into ${res.subtasks.length} subtask(s)`,
              `${summary}\n\nUse $assign to customize per-subtask agent+model, then $run.`,
            );
          } catch (err) {
            busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
            throw err;
          } finally {
            this.setBusy(false, '', busyOutcome);
          }
          return;
        }

        case 'subtasks': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const subs = this.app.orchestrator.listSubtasks(this.activeTask.id);
          const body =
            subs.length > 0
              ? subs
                  .map(
                    (s) =>
                      `${s.key.padEnd(4)} ${s.status.padEnd(10)} ${(s.dependsOn.join(',') || '-').padEnd(8)} ${formatBinding(s.binding).padEnd(26)} ${s.title}`,
                  )
                  .join('\n')
              : '(no subtasks yet — run $split)';
          this.feed.addNotice('info', `Subtasks for ${this.activeTask.code}`, body);
          this.refreshUi();
          return;
        }

        case 'assign': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          if (!rest) {
            this.openSubtaskPicker('Pick Subtask to Assign', (subKey) => {
              void this.openAgentPicker(subKey);
            });
            return;
          }
          const parts = rest.split(/\s+/u);
          const key = parts[0]!;
          const spec = parts[1];
          if (!spec) {
            await this.openAgentPicker(key);
            return;
          }
          const parsedRole = parseRoleAssignReference(spec);
          if (parsedRole) {
            const updated = this.app.orchestrator.assignSubtaskRole(
              this.activeTask.id,
              key,
              parsedRole,
            );
            const roleView = this.app.roles.getRoleView(parsedRole, this.domain);
            this.feed.addNotice(
              'ok',
              `Assigned ${updated.key} → role:${parsedRole} (${roleView.effectiveLabel})`,
            );
            this.refreshUi();
            return;
          }
          const nextBinding =
            spec.toLowerCase() === 'inherit'
              ? null
              : this.app.agents.resolveBindingOrPresetSpec(spec).binding;
          const updated = this.app.orchestrator.assignSubtask(
            this.activeTask.id,
            key,
            nextBinding,
            ...(spec.toLowerCase() === 'inherit' ? [{ roleId: null }] : []),
          );
          this.feed.addNotice('ok', `Assigned ${updated.key} → ${formatBinding(updated.binding)}`);
          this.refreshUi();
          return;
        }

        case 'run': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const runTokens = rest ? rest.split(/\s+/u).filter(Boolean) : [];
          const runInBg = runTokens.includes('--bg') || runTokens.includes('--background');
          const concToken = runTokens.find((t) => !t.startsWith('--'));
          const concArg = Number.parseInt(concToken || '1', 10);
          const concurrency = Number.isNaN(concArg) || concArg < 1 ? 1 : concArg;
          await this.runTaskInUi(this.activeTask, { bg: runInBg, concurrency });
          return;
        }

        case 'attach': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          if (!rest) {
            this.openSubtaskPicker('Attach to Subtask Session', (subKey) => {
              this.selectEntity({ kind: 'subtask', id: subKey });
            });
            return;
          }
          const sub = this.app.store.getSubtaskByKey(this.activeTask.id, rest);
          if (!sub) {
            this.feed.addNotice('err', `Subtask '${rest}' not found in ${this.activeTask.code}`);
            this.refreshUi();
            return;
          }
          this.selectEntity({ kind: 'subtask', id: sub.key });
          return;
        }

        case 'back': {
          if (this.attachedSubtask) {
            this.attachedSubtask = undefined;
            this.loadActiveSessionHistory();
            this.feed.addNotice('ok', `Returned to task ${this.activeTask?.code}`, undefined, {
              dedupKey: 'nav:return-task',
              transient: true,
            });
            this.refreshUi();
          } else if (this.activeTask) {
            this.returnToMainSession();
          } else {
            this.refreshUi();
          }
          return;
        }

        case 'done': {
          if (!this.activeTask || !this.attachedSubtask) {
            this.feed.addNotice('warn', 'Use $done while attached to a subtask ($attach <key>).');
            this.refreshUi();
            return;
          }
          const summary = rest || 'Completed interactively via $attach.';
          const completed = this.app.orchestrator.markSubtaskCompleted(
            this.activeTask.id,
            this.attachedSubtask.key,
            summary,
          );
          this.attachedSubtask = undefined;
          this.loadActiveSessionHistory();
          this.feed.addNotice('ok', `Marked ${completed.key} completed. Returned to ${this.activeTask.code}.`);
          this.refreshUi();
          return;
        }

        case 'retry': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const parts = rest.split(/\s+/u);
          const key = parts[0];
          const newSpec = parts[1];
          if (!key) {
            this.feed.addNotice('warn', 'Usage: $retry <subtask-key> [kind:id[@model]]');
            this.refreshUi();
            return;
          }
          const feedItem = this.feed.startAssistantMessage(`retry ${key}`);
          const ac = new AbortController();
          this.activeAbort = ac;
          const startedAt = Date.now();
          let busyOutcome: BusyOutcome = 'completed';
          this.setBusy(true, `Retrying ${key}`);
          try {
            const res = await this.app.orchestrator.retrySubtask(this.activeTask.id, key, {
              ...(newSpec ? { newBinding: parseBindingSpec(newSpec) } : {}),
              permissionMode: this.permissionMode,
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              callbacks: {
                onSubtaskEvent: (_s, ev) => this.attachStreamToFeedItem(feedItem, key)(ev),
                onAskPermission: this.createPermissionPrompt(this.currentApprovalSourceMeta()),
              },
            });
            feedItem.durationMs = Date.now() - startedAt;
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
            if (ac.signal.aborted) busyOutcome = 'cancelled';
            this.feed.addNotice('ok', `✓ [${res.subtask.key}] retry completed`);
          } catch (err) {
            busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'error';
            feedItem.errorMessage = err instanceof Error ? err.message : String(err);
          } finally {
            this.setBusy(false, '', busyOutcome);
          }
          return;
        }

        case 'logs': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const logs = this.app.orchestrator.getLogs(this.activeTask.id, rest || undefined);
          const body =
            logs.length > 0
              ? logs
                  .map(
                    (l) =>
                      `${l.run.id}  ${l.run.status.padEnd(10)} ${l.run.agentRef}${l.run.model ? `@${l.run.model}` : ''}  events=${l.events.length}  ${l.run.startedAt.slice(0, 19)}`,
                  )
                  .join('\n')
              : '(no runs recorded yet)';
          this.feed.addNotice('info', `Run Logs (${this.activeTask.code})`, body);
          this.refreshUi();
          return;
        }

        default: {
          const activeAcpCommands = this.getNonSkillAcpCommands();
          if (isTaskContextShorthandCommand(cmdName)) {
            if (this.activeTask) {
              this.handleCurrentTaskShorthand(cmdName, rest);
              return;
            }
            const matchedAcpOutsideTask = activeAcpCommands.find(
              (c) => c.name.replace(/^\/+/u, '').toLowerCase() === cmdName,
            );
            if (matchedAcpOutsideTask) {
              const acpName = matchedAcpOutsideTask.name.replace(/^\/+/u, '');
              const forwarded = rest ? `/${acpName} ${rest}` : `/${acpName}`;
              await this.sendChatTurn(forwarded);
              return;
            }
            this.feed.addNotice(
              'warn',
              `Command '${COMMAND_INVOKE_PREFIX}${cmdName}' requires an active task context`,
              `Enter a task first ($task use / Ctrl+R) or use '$task ${cmdName}' with a task code.`,
            );
            this.refreshUi();
            return;
          }
          // If the command matches an ACP agent advertised slash command, forward with native `/` prefix
          const matchedAcpCmd = activeAcpCommands.find(
            (c) => c.name.replace(/^\/+/u, '').toLowerCase() === cmdName,
          );
          if (matchedAcpCmd) {
            const acpName = matchedAcpCmd.name.replace(/^\/+/u, '');
            const forwarded = rest ? `/${acpName} ${rest}` : `/${acpName}`;
            await this.sendChatTurn(forwarded);
            return;
          }
          this.feed.addNotice(
            'warn',
            `Unknown command '${COMMAND_INVOKE_PREFIX}${cmdName}'`,
            'Type $ for commands, / for skills, or $help for full reference.',
          );
          this.refreshUi();
        }
      }
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private handleCurrentTaskShorthand(cmdName: TaskContextShorthandName, rest: string): void {
    const task = this.activeTask;
    if (!task) return;

    switch (cmdName) {
      case 'archive': {
        this.archiveTaskInUi(task.code, rest || undefined);
        return;
      }

      case 'pause': {
        this.pauseTaskInUi(task.code, rest || undefined);
        return;
      }

      case 'resume': {
        const parsed = parseTaskContextResumeArgs(rest);
        this.resumeTaskInUi(task.code, {
          ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
          ...(parsed.resetFailed ? { resetFailed: true } : {}),
        });
        return;
      }

      case 'complete': {
        const summary = stripOptionalLeadingSeparator(rest);
        this.completeTaskInUi(task.code, summary);
        return;
      }

      case 'cancel': {
        this.cancelTaskInUi(task.code, rest || undefined);
        return;
      }

      case 'rename': {
        if (!rest) {
          this.feed.addNotice('warn', 'Usage: $rename <new title>');
          this.refreshUi();
          return;
        }
        const renamed = this.app.planner.renameTask(task.id, rest);
        if (this.activeTask?.id === renamed.id) {
          this.activeTask = renamed;
        }
        this.feed.addNotice('ok', `Renamed ${renamed.code} → ${renamed.title}`);
        this.refreshUi();
        return;
      }

      case 'show': {
        this.showTaskOverviewInUi(task.id);
        this.refreshUi();
        return;
      }

      case 'policy': {
        if (!rest) {
          this.feed.addNotice(
            'warn',
            'Usage: $policy <simple|medium|complex|tier=...|plan=...|exec=...|verify=...> [reason]',
          );
          this.refreshUi();
          return;
        }
        const { patch, reason } = parseTaskPolicyArguments(rest);
        this.activeTask = this.app.planner.updateTaskPolicy(task.id, patch, {
          ...(reason ? { reason } : {}),
          actor: 'user',
        });
        this.feed.addNotice(
          'ok',
          `Updated ${this.activeTask.code} policy → ${this.activeTask.tier} (${formatTaskPolicyCompact(this.activeTask.policy)})`,
        );
        this.refreshUi();
        return;
      }

      case 'status': {
        if (!rest) {
          this.feed.addNotice('warn', 'Usage: $status <nextStatus> [reason]');
          this.refreshUi();
          return;
        }
        const sp = rest.indexOf(' ');
        const targetRaw = sp >= 0 ? rest.slice(0, sp) : rest;
        const reason = sp >= 0 ? rest.slice(sp + 1).trim() : undefined;
        const res = this.app.planner.transitionTask(task.id, parseTaskStatusStrict(targetRaw), {
          ...(reason ? { reason } : {}),
          actor: 'user',
        });
        this.activeTask = res.task;
        this.feed.addNotice('ok', `Task ${this.activeTask.code} → ${this.activeTask.status}`);
        this.refreshUi();
        return;
      }

      case 'ack': {
        const targets = this.app.handoffs.resolveHandoffsForAction(this.domain.slug, [task.code]);
        if (targets.length === 0) {
          this.feed.addNotice('info', `No pending task handoff for ${task.code}.`);
          this.refreshUi();
        } else {
          this.dismissHandoffsInUi(targets);
        }
        return;
      }
    }
  }

  async run(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.exitResolve = resolve;
      const onSignal = () => {
        this.stop();
      };
      const onExit = () => {
        try {
          this.setMouseTrackingEnabled(false);
          this.exitAltScreen();
        } catch {
          // Ignore stdout write errors during exit
        }
      };
      process.on('SIGTERM', onSignal);
      process.on('SIGHUP', onSignal);
      process.on('exit', onExit);
      this.signalCleanup = () => {
        process.off('SIGTERM', onSignal);
        process.off('SIGHUP', onSignal);
        process.off('exit', onExit);
      };
      this.herdr.start({
        sessionId: this.currentSessionId(),
        domainSlug: this.domain.slug,
        resumed: Boolean(this.options.sessionId),
      });
      this.tui.terminal.setTitle(`orc · ${this.domain.slug}`);
      this.tui.setFocus(this.composer);
      this.tui.start();
      void this.refreshWorkspaceAndDiagnostics();
    });
    await (this.herdrReleasePromise ?? this.herdr.release());
    if (this.ipcClosePromise) {
      await this.ipcClosePromise;
    }
  }

  private notifyBusyShortcutBlocked(label: string): void {
    this.feed.addNotice(
      'warn',
      `${label} is unavailable while a turn is running`,
      'Wait for completion or press Esc to cancel.',
      { dedupKey: 'hint:busy-blocked', transient: true },
    );
    this.refreshUi();
  }

  private requestGracefulExit(trigger: 'exit' | 'ctrl-c', force = false): void {
    const runningTaskViews = this.app.backgroundTasks.listRunningViews();
    const runningSessionViews = this.app.sessionRunner.listRunningViews();
    const queuedTaskFollowUps = runningTaskViews.reduce(
      (sum, v) => sum + v.queuedFollowUps.length,
      0,
    );
    const queuedSessionFollowUps = runningSessionViews.reduce(
      (sum, v) => sum + v.queuedFollowUps.length,
      0,
    );
    const totalQueuedFollowUps = queuedTaskFollowUps + queuedSessionFollowUps;
    if (
      runningTaskViews.length === 0 &&
      runningSessionViews.length === 0 &&
      totalQueuedFollowUps === 0
    ) {
      this.stop();
      return;
    }

    const now = Date.now();
    if (!force && now - this.pendingExitConfirmAt >= 10_000) {
      this.pendingExitConfirmAt = now;
      const parts: string[] = [];
      if (runningTaskViews.length > 0) {
        const codes = runningTaskViews.map((v) => v.taskCode).join(', ');
        parts.push(`${runningTaskViews.length} background task(s) (${codes})`);
      }
      if (runningSessionViews.length > 0) {
        const titles = runningSessionViews
          .map((v) => `[${formatSessionKindTag(v.sessionKind)}] ${sanitizeInlineText(v.sessionTitle).slice(0, 24)}`)
          .join(', ');
        parts.push(`${runningSessionViews.length} running session(s) (${titles})`);
      }
      const followUpDetail =
        totalQueuedFollowUps > 0
          ? ` with ${totalQueuedFollowUps} queued follow-up(s)`
          : '';
      this.feed.addNotice(
        'warn',
        `${parts.join(' & ')} still running${followUpDetail}`,
        trigger === 'ctrl-c'
          ? 'Press Ctrl+C twice again or run $exit within 10s to pause/cancel all and quit.'
          : 'Run $exit again within 10s (or $exit --force) to pause/cancel all and quit.',
        { dedupKey: 'hint:exit-confirm' },
      );
      this.refreshUi();
      return;
    }

    for (const view of runningTaskViews) {
      const queuedPrompts = [...view.queuedFollowUps];
      try {
        this.app.backgroundTasks.pauseOrCancelTask(view.taskId, 'Paused on orc exit');
        if (queuedPrompts.length > 0) {
          const latest = this.app.checkpoints.getLatest(view.taskId);
          this.app.checkpoints.saveCheckpoint(view.taskId, {
            stage: 'paused',
            ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
            ...(latest?.criterion ? { criterion: latest.criterion } : {}),
            decisions: latest?.decisions ?? [],
            blockers: [
              ...(latest?.blockers ?? []),
              ...queuedPrompts.map((p) => `Queued follow-up preserved on exit: ${p}`),
            ],
            nextAction: `Resume and process queued follow-up: ${queuedPrompts[0]!}`,
            contextSummary: `Paused on orc exit with ${queuedPrompts.length} queued follow-up(s) preserved.`,
          });
        }
      } catch {
        // Best-effort pause during shutdown
      }
    }
    for (const view of runningSessionViews) {
      try {
        this.app.sessionRunner.cancelSession(view.sessionId);
      } catch {
        // Best-effort cancel during shutdown
      }
    }
    this.stop();
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.signalCleanup?.();
    this.signalCleanup = undefined;
    this.backgroundUnsubscribe?.();
    this.backgroundUnsubscribe = undefined;
    this.sessionRunnerUnsubscribe?.();
    this.sessionRunnerUnsubscribe = undefined;
    this.handoffUnsubscribe?.();
    this.handoffUnsubscribe = undefined;
    this.notificationUnsubscribe?.();
    this.notificationUnsubscribe = undefined;
    this.cancelAllPendingApprovals();
    this.herdrReleasePromise = this.herdr.release();
    this.clearAutoSummaryTimer();
    this.clearCopyNoticeTimer();
    this.clearSelection();
    this.queuedInputs.length = 0;
    if (this.activeAbort) {
      this.activeAbort.abort();
    }
    if (this.acpModelWarmAbort) {
      this.acpModelWarmAbort.abort();
      this.acpModelWarmAbort = undefined;
    }
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
    if (this.ipcServer) {
      const srv = this.ipcServer;
      this.ipcServer = undefined;
      this.ipcServerStartPromise = undefined;
      this.ipcClosePromise = srv.close().catch(() => {});
    }
    this.setMouseTrackingEnabled(false);
    this.tui.terminal.setProgress(false);
    this.tui.stop();
    this.exitAltScreen();
    this.exitResolve?.();
  }
}

export async function startMissionDeckTui(app: OrcApp, options: TuiOptions = {}): Promise<void> {
  const controller = new OrcTuiController(app, options);
  await controller.run();
}

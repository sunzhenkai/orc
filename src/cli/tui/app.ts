import { sanitizeArtifacts } from '../../domain/handoff-content.js';
import { runWithConfigAuditContext } from '../../domain/config-audit.js';
import { isInternalOrcMcpServerName } from '../../domain/internal-mcp.js';
import { executeAuditDollarCommand } from '../audit-command.js';
import {
  isTaskActivelyExecuting,
  isTaskWaitingUserApproval,
} from '../../domain/session-task-tree.js';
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
  truncateToWidth,
  visibleWidth,
  type OverlayHandle,
  type Terminal,
} from '@mariozechner/pi-tui';
import type {
  DiscoveredLocalAgent,
  HarnessEvent,
  HarnessKind,
  HarnessSlashCommand,
  HarnessUsage,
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
import { resolveScopedActiveMcpProfiles } from '../../app/active-turn-hooks.js';
import {
  createIpcGreyZoneDangerAssessor,
  isReadOnlyTaskRunInvocation,
  resolveScopedWorkSessionPermissionMode,
} from '../../adapters/ipc/ipc-scope-policy.js';
import {
  SKILL_INVOKE_PREFIX,
  extractSkillMentionNames,
  type WorkspaceSnapshot,
} from '../../adapters/workspace/workspace-inspector.js';
import { formatOrcAboutText } from '../../app/about-service.js';
import { executeLocalDeliveryAction } from '../../app/local-delivery-executor.js';
import {
  formatEvolutionHistory,
  parseDoctorCommandArgs,
  type DiagnosticsReport,
} from '../../app/diagnostics-service.js';
import {
  executeKbSlashCommand,
  formatDonePostCompletionHint,
  formatPostCompletionConfigSummary,
  parsePostCompletionCommand,
  resolveParsedPostCompletionActions,
} from '../kb-wrap-commands.js';
import {
  executeHookSlashCommand,
  executeMcpSlashCommand,
  executeSkillSlashCommand,
} from '../extension-commands.js';
import {
  formatIssueList,
  formatIssuePathsReport,
  formatRuntimeErrorList,
  installProcessErrorHooks,
  parseIssueCommandArgs,
  redactSensitiveText,
} from '../../app/issue-log-service.js';
import type { MainRunnerEvent } from '../../app/main-session-runner.js';
import {
  formatMutationScopeTag,
  type MutationScopeOptions,
} from '../../app/mutation-scope.js';
import {
  formatWorkSessionRunningSummary,
  inspectWorkSessionRunningState,
  type WorkSessionRunningSnapshot,
} from '../../app/archive-guard.js';
import type { OrcApp } from '../../app/orc-app.js';
import type { QuickPromptService } from '../../app/quick-prompt-service.js';
import {
  ReviewDisambiguationError,
  ReviewEmptyScopeError,
} from '../../app/review-service.js';
import type { SessionTaskTreeSnapshot } from '../../app/session-task-service.js';
import type {
  SessionMcpBridgePayload,
  WorkSessionLiveView,
  WorkSessionRunnerEvent,
} from '../../app/work-session-runner.js';
import type { WorkSessionServiceEvent } from '../../app/work-session-service.js';
import { VerificationGateError } from '../../domain/verification-gate.js';
import {
  QUICK_PROMPT_PREFIX,
  parseQuickPromptCommandArgs,
  parseQuickPromptInput,
} from '../../domain/quick-prompts.js';
import {
  formatDomainDetailLines,
  parseDomainDeleteSlashArgs,
  parseDomainRenameSlashArgs,
} from '../../app/domain-service.js';
import { executeDomainConfigSlashCommand } from '../domain-config-command.js';
import {
  formatDomainWorktreesReport,
  formatSessionWorktreeLine,
  formatWorktreeInspectionReport,
  parseWorktreeSlashArgs,
} from '../../app/worktree-service.js';
import {
  composeQuickReplySubmission,
  formatQuickActionsCompact,
  isPostCompletionQuickAction,
  parseQuickActionSelectionSpec,
  resolveDefaultRecommendedSelection,
  resolveEffectiveQuickActions,
} from '../../app/session-handoff-service.js';
import {
  buildFallbackUserMessageSummary,
  shouldSummarizeMainUserMessage,
} from '../../app/user-message-summarizer.js';
import {
  formatDomainWrapupsList,
  formatSessionWrapupDetail,
} from '../../app/sage-context.js';
import {
  hasExecutableTaskCreateOptions,
  parseManualTaskCreateArgs,
  parseTaskRunArgs,
} from '../../domain/task-command.js';
import {
  formatOutputModeDescription,
  toggleOutputMode,
} from '../../domain/output-mode.js';
import {
  getActiveLocale,
  parseLanguagePreference,
  type LanguagePreference,
} from '../../domain/i18n.js';
import { formatLanguageStatus, formatLocaleName, t } from '../../i18n/index.js';
import {
  applyDeliverySettingCommand,
  applyLanguageSettingCommand,
  applyMainSettingCommand,
  applyOutputSettingCommand,
  executeScopedDecisionSlashCommand,
  extractMutationScopeFlags,
  extractMutationScopeFromTokens,
  parseScenarioSetArgs,
  resolveInteractiveMutationScope,
} from '../setting-command-helpers.js';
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
  type RoleDelegationRecord,
  type RoleId,
  type SingleBindingRoleId,
} from '../../domain/roles.js';
import {
  extractSuggestedSessionTitle,
  findReferencedSessionCodes,
  searchWorkSessionCandidates,
} from '../../domain/work-session-search.js';
import {
  computeWorkSessionTotalDurationMs,
  EMPTY_WORK_SESSION_DURATION_SUMMARY,
  type WorkSessionDurationSummary,
} from '../../domain/session-duration.js';
import {
  redactPermissionSummary,
  type InteractivePermissionPromptMeta,
} from '../../domain/permission-policy.js';
import {
  DEFAULT_UI_PREFERENCES,
  EMPTY_TOKEN_USAGE_STATS,
  EMPTY_WORK_SESSION_TOKEN_USAGE_SUMMARY,
  formatKnowledgeRetrievalTransitionNote,
  formatPostCompletionActionsCommand,
  formatPostCompletionActionsLabelZh,
  formatTokenUsageCompact,
  formatTokenUsageDetailed,
  formatWorkSessionUsageBreakdown,
  mergeLiveHarnessUsage,
  mergeTokenUsageStats,
  normalizePostCompletionActions,
  normalizeUsageRecord,
  POST_COMPLETION_ACTION_SPECS,
  REASONING_EFFORT_OPTIONS,
  REASONING_EFFORTS,
  type PostCompletionActionKind,
  assessDangerousAction,
  extractShellCommandFromRequest,
  buildDynamicEffortOptions,
  doesBindingMatchPreset,
  findMatchingAgentPreset,
  formatAgentPresetSpec,
  formatBinding,
  formatDomainPolicySummary,
  formatWorkSessionPolicyCompact,
  formatWorkSessionPresetBadge,
  getWorkSessionLaunchPreset,
  hasExplicitPresetLaunchTitle,
  isAgentPresetAllowedInDomain,
  isAutoWrapRequestedFromReply,
  isWorkSessionWorkspaceWriteGated,
  parseBindingSpec,
  parseDangerousCategoryFromKind,
  parsePostCompletionActions,
  BUILT_IN_SCENARIO_SPECS,
  parseLlmScenarioIdStrict,
  parsePresetLaunchArgs,
  parsePresetReference,
  parseReasoningEffortStrict,
  parseSessionStyleStrict,
  parseWorkSessionPresetStrict,
  parseWorkSessionStatusStrict,
  stripBindingPermission,
  toAgentPresetBinding,
  type AgentBinding,
  type AgentPreset,
  type BoardTab,
  type DecisionMode,
  type Domain,
  type LlmHarnessKind,
  type MainReasoningEffort,
  type ModelMetadataSummary,
  type OutputMode,
  type PermissionMode,
  type QuickActionTurnGrant,
  type ReasoningEffort,
  type Session,
  type SessionArchiveFilter,
  type SessionCheckpoint,
  type SessionHandoffDispositionInput,
  type SessionHandoffView,
  type SessionKind,
  type SessionPlan,
  type SessionQuickAction,
  type SessionStyle,
  type SessionTask,
  type SessionTaskScopeType,
  type SessionTaskTreeNode,
  type StoredMessage,
  type TaskComplexity,
  type TokenUsageStats,
  type WorkSession,
  type WorkSessionPreset,
  type WorkSessionTokenUsageSummary,
} from '../../domain/types.js';
import {
  formatWorkspaceInitGitignorePrompt,
  formatWorkspaceInitReport,
  isHelpFlagToken,
  isReadOnlyOrcSlashCommand,
  normalizeAutoRoutedSlashCommand,
  normalizeOrcCommand,
  parseOrcCommandArgs,
  wrapOrcPromptForTurn,
} from '../../domain/orc-command.js';
import { formatSettingUsage, resolveSettingCommand } from '../../domain/setting-command.js';
import { isAbortError } from '../../adapters/usage/usage-adapters.js';
import {
  parseUsageCommandArgs,
  type ParsedUsageCommand,
} from '../../domain/usage-command.js';
import { formatOrcConfigSummary } from '../../plugins/orc-control-plugin.js';
import { normalizePluginToolName } from '../../plugins/registry.js';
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
  SESSION_CONTEXT_SHORTHAND_COMMANDS,
  filterNonSkillAcpCommands,
  isSessionContextShorthandCommand,
  localizeCommandGroup,
  localizeOrcCommandDescription,
  localizeSessionShorthandDescription,
  parseSessionContextResumeArgs,
  parseWorkSessionPolicyArguments,
  stripOptionalLeadingSeparator,
  type ActiveWorkSessionCompletionContext,
  type PendingQuickDispositionSource,
  type SessionContextShorthandName,
} from './commands.js';
import { ApprovalCardComponent, type ApprovalOutcome } from './components/approval-card.js';
import { ConfirmDialogComponent } from './components/confirm-dialog.js';
import {
  BoardOverlayComponent,
  type BoardAction,
  type BoardData,
  type BoardSessionRow,
  type BoardTaskScopeItem,
} from './components/board-overlay.js';
import { ComposerDockComponent, type ComposerInboxItem } from './components/composer-dock.js';
import {
  HandoffHistoryOverlayComponent,
  type HandoffHistoryAction,
} from './components/handoff-history-overlay.js';
import { LaunchDeckComponent } from './components/launch-deck.js';
import {
  MessageFeedComponent,
  type AssistantFeedItem,
  type FeedItem,
  type FeedTaskRef,
  type NoticeFeedItem,
  type UserFeedItem,
} from './components/message-feed.js';
import {
  MissionStripComponent,
  type MissionActiveDelegation,
  type MissionReviewFindingsAlert,
  type MissionRoleCount,
} from './components/mission-strip.js';
import { FuzzyPickerModal, type PickerItem } from './components/pickers.js';
import { PlanViewerComponent } from './components/plan-viewer.js';
import {
  SettingsOverlayComponent,
  type SettingsItemId,
  type SettingsOverlayData,
  type SettingsTabId,
} from './components/settings-overlay.js';
import {
  MIN_SPLIT_WIDTH,
  SplitWorkspaceComponent,
  computeSplitWidths,
} from './components/split-workspace.js';
import { StatusLineComponent, type StatusLineState } from './components/status-line.js';
import {
  TaskInboxOverlayComponent,
  type InboxPendingApprovalInfo,
  type TaskInboxAction,
  type TaskInboxData,
} from './components/task-inbox-overlay.js';
import { UsageOverlayComponent } from './components/usage-overlay.js';
import {
  TaskSidebarComponent,
  type MainSidebarMeta,
  type SessionSidebarDurationMeta,
  type SessionSidebarLiveMeta,
  type SidebarActiveRoleEntry,
  type SidebarRunningTaskMeta,
  type TaskSidebarAction,
  type TaskSidebarState,
} from './components/task-sidebar.js';
import { copyTextToClipboard, type ClipboardCopyResult } from './clipboard.js';
import { openUrlInBrowser, type OpenUrlResult } from './external-open.js';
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
import {
  formatDurationMs,
  formatHumanToolAction,
  formatRelativeTime,
  formatTokenCount,
  palette,
  sanitizeInlineText,
  type TrackMode,
} from './theme.js';

const GENERIC_MCP_WRAPPER_TOOLS = new Set(['call_mcp_tool', 'mcp_call', 'use_mcp_tool']);

export function formatInboxTargetFeedbackPrefix(
  sessionCode: string,
  sessionTitle?: string,
  maxTitleWidth = 36,
): string {
  const cleanCode = sanitizeInlineText(sessionCode).trim();
  const cleanTitle = sessionTitle ? sanitizeInlineText(sessionTitle).trim() : '';
  if (!cleanTitle) return cleanCode;
  const clippedTitle =
    visibleWidth(cleanTitle) > maxTitleWidth
      ? sanitizeInlineText(truncateToWidth(cleanTitle, maxTitleWidth, '…', false))
          .trim()
          .replace(/\s+…$/u, '…')
      : cleanTitle;
  return `${cleanCode} ${clippedTitle}`;
}

function asPlainRecordOrJson(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function extractSidebarRoleFromToolCall(
  toolName: string,
  input: unknown,
): { readonly roleId: string; readonly label: string } | undefined {
  const rawName = toolName.trim();
  if (!rawName) return undefined;
  let effectiveName = rawName;
  let rec = asPlainRecordOrJson(input);

  if (GENERIC_MCP_WRAPPER_TOOLS.has(rawName.toLowerCase())) {
    if (!rec) return undefined;
    const serverRaw =
      rec['ServerName'] ?? rec['serverName'] ?? rec['server_name'] ?? rec['server'];
    if (
      typeof serverRaw === 'string' &&
      serverRaw.trim().length > 0 &&
      !isInternalOrcMcpServerName(serverRaw)
    ) {
      return undefined;
    }
    const innerRaw = rec['ToolName'] ?? rec['toolName'] ?? rec['tool_name'];
    if (typeof innerRaw !== 'string' || !innerRaw.trim()) return undefined;
    effectiveName = innerRaw.trim();
    rec =
      asPlainRecordOrJson(rec['Arguments']) ??
      asPlainRecordOrJson(rec['arguments']) ??
      asPlainRecordOrJson(rec['args']);
  }

  const normalized = normalizePluginToolName(effectiveName);
  if (normalized === 'orch_consult_role' || normalized === 'orch_delegate_role') {
    const raw = typeof rec?.['roleId'] === 'string' ? rec['roleId'].trim().toLowerCase() : '';
    if (raw) return { roleId: raw, label: `@${raw}` };
  } else if (normalized === 'orch_run_council') {
    const preset = typeof rec?.['preset'] === 'string' ? rec['preset'].trim() : '';
    return {
      roleId: 'council',
      label: preset && preset !== 'default' ? `@council:${preset}` : '@council',
    };
  } else if (normalized === 'orch_run_review') {
    const agentSpec = typeof rec?.['agentSpec'] === 'string' ? rec['agentSpec'] : '';
    const parsedRole = agentSpec ? parseRoleAssignReference(agentSpec) : undefined;
    const roleId = parsedRole ?? 'reviewer';
    return { roleId, label: `@${roleId}` };
  }
  return undefined;
}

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

export const DEFAULT_AUTO_SUMMARY_DEBOUNCE_MS = 2000;

export interface TuiOptions {
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly workSessionRef?: string;
  readonly taskKey?: string;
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
  /** Optional custom external URL opener (tests can inject this to avoid spawning OS browsers). */
  readonly urlOpener?: (url: string) => OpenUrlResult;
  /** Automatically trigger a Main summary when background work sessions finish while Main is idle (default: false). */
  readonly autoSummaryOnFinish?: boolean;
  /** Debounce window in milliseconds to coalesce concurrent background session completions into one Main summary (default: 2000). */
  readonly autoSummaryDebounceMs?: number;
}

const EFFORT_CYCLE: readonly ReasoningEffort[] = REASONING_EFFORTS;
const PERM_CYCLE: readonly PermissionMode[] = ['readonly', 'ask', 'auto'];
const STREAM_REDRAW_THROTTLE_MS = 50;
export const SPINNER_TICK_INTERVAL_MS = 80;

import {
  classifyBusySubmission,
  splitQuotedArgs,
  type BusyOutcome,
  type BusySubmissionContext,
  type BusySubmissionDecision,
} from './busy-submission.js';
export {
  classifyBusySubmission,
  type BusyOutcome,
  type BusySubmissionContext,
  type BusySubmissionDecision,
};

export const MAX_FEED_CACHE_SESSIONS = 12;

interface FeedCacheEntry {
  readonly items: readonly FeedItem[];
  readonly syncedDbMessageCount: number;
  readonly lastSyncedMessageId?: string;
}

interface CachedMissionStripSnapshot {
  readonly scopeKey: string;
  readonly taskTree: SessionTaskTreeSnapshot;
  readonly taskScopeLabel: string;
  readonly session?: WorkSession;
  readonly plan?: SessionPlan;
  readonly latestCheckpoint?: SessionCheckpoint;
  readonly isShapeFirstTurn?: boolean;
  readonly isShapeAwaitingConfirm?: boolean;
  readonly tasks: readonly SessionTask[];
  readonly activeDelegations?: readonly MissionActiveDelegation[];
  readonly roleSummary?: readonly MissionRoleCount[];
  readonly reviewFindingsAlert?: MissionReviewFindingsAlert;
}

interface CachedActiveBindingSnapshot {
  readonly info: {
    readonly label: string;
    readonly harnessKind?: HarnessKind;
    readonly providerId?: string;
    readonly acpAgentId?: string;
    readonly model?: string;
    readonly effectiveModel?: string;
  };
  readonly modelMeta?: ModelMetadataSummary;
  readonly activePreset?: AgentPreset;
}

interface PendingApprovalEntry {
  readonly id: string;
  readonly workSessionId?: string;
  readonly sessionCode?: string;
  readonly sessionTitle?: string;
  readonly sessionId?: string;
  readonly sessionKind?: SessionKind;
  readonly request: PermissionRequest;
  readonly inferredKind: string;
  readonly resolve: (outcome: ApprovalOutcome) => void;
  readonly expiresAtMs?: number;
  expired: boolean;
  settled: boolean;
  expireTimer?: ReturnType<typeof setTimeout> | undefined;
  cleanupAbort?: (() => void) | undefined;
  releaseBlocked?: (() => void) | undefined;
}

export interface ApprovalSourceMeta {
  readonly workSessionId?: string;
  readonly sessionCode?: string;
  readonly sessionTitle?: string;
  readonly sessionId?: string;
  readonly sessionKind?: SessionKind;
}

export function formatSessionScopedError(sessionCode: string | undefined, err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const code = sessionCode?.trim();
  if (!code) return raw;
  const escaped = code.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  if (new RegExp(`(?:^|[\\s\\[("'\`])${escaped}(?:$|[\\s\\]):："'.,\`])`, 'iu').test(raw)) {
    return raw;
  }
  return `[${code}] ${raw}`;
}

export type ResolveInboxReplyQuickPromptResult =
  | { readonly ok: true; readonly prompt: string; readonly actionPrompt?: string }
  | { readonly ok: false; readonly error: string };

export function resolveInboxReplyQuickPrompt(
  quickPrompts: Pick<QuickPromptService, 'get' | 'expand'>,
  input: {
    readonly prompt: string;
    readonly actionId?: string;
    readonly extraNote?: string;
    readonly actionPrompt?: string;
  },
): ResolveInboxReplyQuickPromptResult {
  if (!input.actionId) {
    const parsedQp = parseQuickPromptInput(input.prompt);
    if (!parsedQp) {
      return {
        ok: true,
        prompt: input.prompt,
        ...(input.actionPrompt ? { actionPrompt: input.actionPrompt } : {}),
      };
    }
    if (!quickPrompts.get(parsedQp.name)) {
      return {
        ok: false,
        error: `未知快捷提示词 '${QUICK_PROMPT_PREFIX}${parsedQp.name}'，输入 $qp list 查看可用项`,
      };
    }
    const expanded = quickPrompts.expand(parsedQp.name, parsedQp.rest).prompt;
    return {
      ok: true,
      prompt: expanded,
      ...(input.actionPrompt ? { actionPrompt: expanded } : {}),
    };
  }

  const trimmedNote = input.extraNote?.trim();
  if (!trimmedNote) {
    return {
      ok: true,
      prompt: input.prompt,
      ...(input.actionPrompt ? { actionPrompt: input.actionPrompt } : {}),
    };
  }
  const parsedQp = parseQuickPromptInput(trimmedNote);
  if (!parsedQp) {
    return {
      ok: true,
      prompt: input.prompt,
      ...(input.actionPrompt ? { actionPrompt: input.actionPrompt } : {}),
    };
  }
  if (!quickPrompts.get(parsedQp.name)) {
    return {
      ok: false,
      error: `未知快捷提示词 '${QUICK_PROMPT_PREFIX}${parsedQp.name}'，输入 $qp list 查看可用项`,
    };
  }
  const expanded = quickPrompts.expand(parsedQp.name, parsedQp.rest).prompt;
  const replaceTrailingNote = (text: string): string =>
    text.endsWith(trimmedNote)
      ? `${text.slice(0, text.length - trimmedNote.length)}${expanded}`
      : `${text}\n\n${expanded}`;
  const updatedPrompt = replaceTrailingNote(input.prompt);
  const updatedActionPrompt = input.actionPrompt
    ? replaceTrailingNote(input.actionPrompt)
    : undefined;
  return {
    ok: true,
    prompt: updatedPrompt,
    ...(updatedActionPrompt ? { actionPrompt: updatedActionPrompt } : {}),
  };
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
  private defaultSessionStyle: SessionStyle;
  private mainReasoningEffort: MainReasoningEffort;
  private lastBoardTab: BoardTab;
  private showTaskSidebar: boolean;
  private sidebarFocused = false;
  private mainSession: Session;
  private activeWorkSession: WorkSession | undefined;
  private attachedTask: SessionTask | undefined;
  private activeFeedSessionId: string;
  private activeFeedTaskId: string | undefined;
  private readonly feedCacheBySessionId = new Map<string, FeedCacheEntry>();
  private optimisticDispatchSeq = 0;
  private bindingOverride: AgentBinding | undefined;
  private bindingOverrideFromPreset = false;
  private readonly sessionReasoningEffortOverrides = new Map<string, ReasoningEffort>();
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
  private activeHistoryOverlay:
    | { readonly overlay: HandoffHistoryOverlayComponent; readonly workSessionId: string }
    | undefined;
  private activeArchiveConfirmDialog: ConfirmDialogComponent | undefined;
  private activeSettingsOverlay: SettingsOverlayComponent | undefined;
  private activeUsageOverlay: UsageOverlayComponent | undefined;

  // Dirty-flag snapshot caches: prevents SQLite storms on 80ms spinner ticks & streaming deltas
  private sessionsDirty = true;
  private inboxDirty = true;
  private completionsDirty = true;
  private delegationsDirty = true;
  private activeSessionHandoffCountDirty = true;
  private cachedSessionRows: BoardSessionRow[] = [];
  private cachedArchivedSessionRows: BoardSessionRow[] = [];
  private cachedMainTaskTree: readonly SessionTaskTreeNode[] = [];
  private cachedPendingHandoffs: SessionHandoffView[] = [];
  private cachedRunningDelegations: RoleDelegationRecord[] = [];
  private cachedRunningDelegationsDomainSlug = '';
  private cachedActiveSessionHandoffCount = 0;
  private cachedActiveSessionHandoffCountForId = '';
  private cachedMissionStripSnapshot: CachedMissionStripSnapshot | undefined;
  private cachedActiveBindingSnapshot: CachedActiveBindingSnapshot | undefined;
  private cachedSessionUsage: {
    readonly contextTokens: number;
    readonly contextWindow?: number;
  } = { contextTokens: 0 };
  private cachedSessionUsageForId = '';
  private fgLiveUsage:
    | {
        readonly sessionId: string;
        readonly workSessionId?: string;
        readonly taskId?: string;
        contextTokens?: number;
        contextWindow?: number;
        usage?: HarnessUsage;
      }
    | undefined;
  private readonly cachedSessionDurationById = new Map<string, WorkSessionDurationSummary>();
  private readonly dirtySessionDurationIds = new Set<string>();
  private readonly surfacedReviewFindingsBySessionId = new Map<
    string,
    {
      readonly sessionCode: string;
      readonly taskId: string;
      readonly taskLabel: string;
      readonly reviewVerdict?: string;
      readonly findingIds: readonly string[];
      readonly summaries: readonly string[];
      readonly reason: string;
    }
  >();
  private cachedWorkSessionTokenUsageForId = '';
  private workSessionTokenUsageDirty = true;
  private cachedWorkSessionTokenUsage: WorkSessionTokenUsageSummary =
    EMPTY_WORK_SESSION_TOKEN_USAGE_SUMMARY;
  private cachedMainSessionTokenUsageForId = '';
  private mainSessionTokenUsageDirty = true;
  private cachedMainSessionTokenUsage: TokenUsageStats = EMPTY_TOKEN_USAGE_STATS;
  private cachedTaskTokenUsageById = new Map<string, TokenUsageStats>();
  private delegationRefreshScheduled = false;
  private streamRedrawTimer: ReturnType<typeof setTimeout> | undefined;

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
  private spinnerIntervalMs = 0;
  private lastCtrlCAt = 0;
  private pendingExitConfirmAt = 0;
  private readonly queuedInputs: string[] = [];
  private queueDrainScheduled = false;
  private autoSummaryTimer: ReturnType<typeof setTimeout> | undefined;
  private autoSummaryRunning = false;
  private autoSummaryActiveHandoffIds: readonly string[] = [];
  private autoSummaryRunPromise: Promise<void> | undefined;
  private autoSummaryYielded = false;
  private autoSummaryYieldedCancelPending = false;
  private readonly autoSummaryAttemptedIds = new Set<string>();
  private readonly notifiedStuckAlertKeyBySessionId = new Map<string, string>();

  private readonly runningSinceByTaskKey = new Map<string, number>();
  private readonly activeToolByTaskKey = new Map<string, string>();
  private readonly runningTaskMetaById = new Map<string, SidebarRunningTaskMeta>();
  private cachedBoardTaskScopes: BoardTaskScopeItem[] = [];
  private cachedBoardWorkers: ReturnType<OrcApp['sessionTasks']['listWorkers']> = [];
  private readonly approvalQueue: PendingApprovalEntry[] = [];
  private activeApprovalEntry: PendingApprovalEntry | undefined;
  private readonly recentlyExpiredApprovals = new Map<
    string,
    { readonly reason: string; readonly target: string; readonly expiredAt: number }
  >();
  private approvalSeq = 0;
  private mainRunnerUnsubscribe: (() => void) | undefined;
  private workSessionRunnerUnsubscribe: (() => void) | undefined;
  private workSessionServiceUnsubscribe: (() => void) | undefined;
  private sessionTaskServiceUnsubscribe: (() => void) | undefined;
  private handoffUnsubscribe: (() => void) | undefined;
  private notificationUnsubscribe: (() => void) | undefined;
  private delegationUnsubscribe: (() => void) | undefined;
  private activeOverlay: OverlayHandle | undefined;
  private activeApprovalOverlay: OverlayHandle | undefined;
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
    this.domain = app.domains.resolve(options.domainSlug);
    const initialRef = options.workSessionRef ?? options.sessionId;
    if (initialRef) {
      const ws = app.workSessions.getWorkSessionOptional(initialRef);
      if (ws) {
        this.activeWorkSession = ws;
        const wsDomain = app.store.getDomainById(ws.domainId);
        if (wsDomain) this.domain = wsDomain;
      } else {
        const rawSession = app.store.getSession(initialRef);
        if (rawSession) {
          const sesDomain = app.store.getDomainById(rawSession.domainId);
          if (sesDomain) this.domain = sesDomain;
          if (rawSession.workSessionId) {
            const linked = app.store.getWorkSessionById(rawSession.workSessionId);
            if (linked) this.activeWorkSession = linked;
          }
        }
      }
    }

    const initialEffectivePolicy = app.domains.resolveEffectivePolicy(this.domain);
    this.permissionMode = options.permissionMode ?? initialEffectivePolicy.safety.permissionMode;
    this.reasoningEffort =
      options.binding?.reasoningEffort ?? initialEffectivePolicy.session.reasoningEffort;
    this.mainReasoningEffort = initialEffectivePolicy.session.mainReasoningEffort;
    this.defaultSessionStyle = initialEffectivePolicy.session.defaultSessionStyle;
    this.outputMode = options.outputMode ?? initialEffectivePolicy.session.outputMode;
    this.app.syncActiveLocale(options.language, this.domain);
    this.llmHarnessKind =
      prefs.llmHarnessKind ?? (harnixSettings.defaultKind === 'pi' ? 'pi' : 'native');
    this.injectWorkspaceContext = initialEffectivePolicy.session.injectWorkspaceContext;
    this.expandDetails = options.showThinking ? true : prefs.expandDetails;
    this.lastBoardTab = prefs.lastBoardTab ?? 'sessions';
    this.showTaskSidebar = prefs.showSessionSidebar;

    this.mainSession = app.chat.getOrCreateMainSession(this.domain, options.cwd);
    if (options.sessionId && !this.activeWorkSession) {
      const explicitMain = app.store.getSession(options.sessionId);
      if (explicitMain && explicitMain.kind === 'main') {
        this.mainSession = explicitMain;
      }
    }

    this.attachedTask =
      this.activeWorkSession && options.taskKey
        ? app.store.getSessionTaskByKey('work_session', this.activeWorkSession.id, options.taskKey)
        : undefined;

    this.bindingOverride = options.binding;
    this.bindingOverrideFromPreset = false;
    if (!options.binding) {
      const savedPreset = app.agents.getEffectiveActivePreset(harnixSettings);
      if (savedPreset && !isAgentPresetAllowedInDomain(savedPreset, this.domain.slug)) {
        app.agents.setActiveAgentPresetId(null);
      } else if (savedPreset && savedPreset.reasoningEffort === this.reasoningEffort) {
        try {
          app.agents.validatePresetUsable(savedPreset, this.domain);
          this.bindingOverride = toAgentPresetBinding(savedPreset, {
            permissionMode: this.permissionMode,
          });
          this.bindingOverrideFromPreset = true;
          this.activePresetId = savedPreset.id;
        } catch {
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

    const initialSessionRows = this.getSessionRows(true);
    const initialLiveBySessionId = this.buildLiveSessionMetaMap(initialSessionRows);
    this.launchDeck = new LaunchDeckComponent(this.buildLaunchDeckData(initialLiveBySessionId, initialSessionRows));
    this.feed = new MessageFeedComponent();
    this.feed.setExpandDetails(this.expandDetails);
    this.feed.setHideToolLogs(this.shouldHideFeedToolLogs());
    this.feed.setCompactLongUserMessages(this.shouldCompactLongUserMessages());
    this.missionStrip = new MissionStripComponent(this.buildMissionStripState(initialLiveBySessionId));
    this.composer = new ComposerDockComponent(this.tui, this.buildComposerStatus(initialLiveBySessionId));
    this.taskSidebar = new TaskSidebarComponent(
      this.buildTaskSidebarState(initialSessionRows, initialLiveBySessionId),
      (action) => this.handleTaskSidebarAction(action),
      () => this.tui.requestRender(),
    );
    this.statusLine = new StatusLineComponent(this.buildStatusLineState(initialSessionRows));
    this.workspaceLayout = new SplitWorkspaceComponent(
      [this.launchDeck, new Spacer(1), this.feed],
      [this.missionStrip, this.composer],
      this.taskSidebar,
      this.statusLine,
      () => this.tui.terminal.rows || 24,
      this.showTaskSidebar,
    );

    this.autocomplete = new OrcAutocompleteProvider(this.buildCompletionSources(undefined, initialSessionRows));
    this.completionsDirty = false;
    this.composer.setAutocompleteProvider(this.autocomplete);
    this.composer.setQuickPromptNames(this.autocomplete.getQuickPromptNames());
    this.inboxAutocomplete = new OrcAutocompleteProvider(this.buildInboxCompletionSources());

    this.tui.addChild(this.workspaceLayout);

    this.app.workSessionRunner.setDefaultRuntimeProviders({
      buildMcpBridge: this.buildWorkSessionMcpBridgeLazy(),
      onAskPermission: (ws) => this.createWorkSessionPermissionPrompt(ws),
    });
    this.app.sessionTasks.setDefaultTaskMcpBridgeProvider(this.buildTaskWorkerMcpBridgeLazy());
    this.app.sessionTasks.setDefaultWorkSessionMcpBridgeProvider(
      this.buildWorkSessionMcpBridgeLazy(),
    );
    this.app.sessionTasks.setDefaultTaskAskPermissionProvider((ws, task) =>
      this.createTaskWorkerPermissionPrompt(ws, task),
    );

    this.composer.editor.onChange = (text) => {
      if (text.trim().length > 0) {
        this.clearAutoSummaryTimer();
      } else {
        this.scheduleAutoSummary();
      }
    };

    this.composer.editor.onSubmit = (text) => {
      void this.handleSubmit(text);
    };

    this.installGlobalKeybindings();
    this.mainRunnerUnsubscribe = this.app.mainRunner.subscribe((ev) => {
      this.handleMainRunnerEvent(ev);
    });
    this.workSessionRunnerUnsubscribe = this.app.workSessionRunner.subscribe((ev) => {
      this.handleWorkSessionRunnerEvent(ev);
    });
    this.workSessionServiceUnsubscribe = this.app.workSessions.subscribe((ev) => {
      this.handleWorkSessionServiceEvent(ev);
    });
    this.sessionTaskServiceUnsubscribe = this.app.sessionTasks.subscribe((ev) => {
      if (this.closed) return;
      if (ev.kind === 'task_started') {
        this.runningSinceByTaskKey.set(ev.task.id, ev.startedAt);
        this.activeToolByTaskKey.delete(ev.task.id);
        const roleId = ev.effectiveRoleId ?? ev.task.roleId;
        const cleanAgent = ev.agentRef.replace(/^(?:acp|native|pi):/u, '').trim();
        this.runningTaskMetaById.set(ev.task.id, {
          ...(roleId ? { roleId, roleLabel: `@${roleId}` } : {}),
          ...(cleanAgent ? { agentLabel: cleanAgent } : {}),
          startedAt: ev.startedAt,
        });
        if (ev.task.workerSessionId) {
          this.feedCacheBySessionId.delete(ev.task.workerSessionId);
        }
        if (this.attachedTask?.id === ev.task.id) {
          this.attachedTask = ev.task;
          if (ev.task.workerSessionId && this.activeFeedSessionId !== ev.task.workerSessionId) {
            this.activeFeedSessionId = ev.task.workerSessionId;
          }
          if (!this.busy) {
            const taskLive = this.app.sessionTasks.getTaskLiveView(ev.task.id);
            if (taskLive && !this.feed.hasAttachedLiveStream(taskLive.stream)) {
              this.feed.attachBackgroundLiveView(taskLive, this.currentTrackMode());
              this.workspaceLayout.scrollToBottom();
            }
          }
        }
        this.syncWorkingIndicators();
        this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      } else if (ev.kind === 'task_event') {
        const key = ev.task.id;
        const isAttachedCurrentTask = this.attachedTask?.id === key;
        if (isAttachedCurrentTask && !this.busy) {
          const taskLive = this.app.sessionTasks.getTaskLiveView(key);
          if (taskLive && !this.feed.hasAttachedLiveStream(taskLive.stream)) {
            this.feed.attachBackgroundLiveView(taskLive, this.currentTrackMode());
            this.workspaceLayout.scrollToBottom();
          }
        }
        let liveRendered = false;
        if (ev.event.type === 'run.started') {
          const prev = this.runningTaskMetaById.get(key);
          if (prev?.usage !== undefined) {
            const { usage: _cleared, ...rest } = prev;
            this.runningTaskMetaById.set(key, rest);
          }
          this.invalidateTokenUsageCaches(ev.workSessionId);
          this.invalidateDurationCaches(ev.workSessionId);
        } else if (ev.event.type === 'tool.started') {
          this.activeToolByTaskKey.set(key, ev.event.toolName);
          const prev = this.runningTaskMetaById.get(key);
          if (prev) {
            this.runningTaskMetaById.set(key, { ...prev, activeTool: ev.event.toolName });
          }
          this.missionStrip.update(this.buildMissionStripState(undefined, { cachedOnly: true }));
          this.renderLiveTick();
          liveRendered = true;
        } else if (ev.event.type === 'tool.completed') {
          this.activeToolByTaskKey.delete(key);
          const prev = this.runningTaskMetaById.get(key);
          if (prev) {
            const { activeTool: _removed, ...rest } = prev;
            this.runningTaskMetaById.set(key, rest);
          }
          this.missionStrip.update(this.buildMissionStripState(undefined, { cachedOnly: true }));
          this.renderLiveTick();
          liveRendered = true;
        } else if (ev.event.type === 'permission.resolved') {
          if (ev.event.decision.outcome === 'deny') {
            this.handleExternalPermissionResolved(ev.event.requestId, ev.event.decision.reason);
          }
        } else if (ev.event.type === 'usage.updated') {
          const prev = this.runningTaskMetaById.get(key);
          if (prev) {
            const merged = mergeLiveHarnessUsage(prev.usage, ev.event.usage);
            if (merged) {
              this.runningTaskMetaById.set(key, { ...prev, usage: merged });
              this.scheduleStreamRedraw();
              liveRendered = true;
            }
          }
        }
        if (isAttachedCurrentTask && !this.busy && !liveRendered) {
          if (
            ev.event.type === 'text.delta' ||
            ev.event.type === 'thought.delta' ||
            ev.event.type === 'tool.updated' ||
            ev.event.type === 'usage.updated'
          ) {
            this.scheduleStreamRedraw();
          } else {
            this.renderLiveTick();
          }
        }
      } else if (ev.kind === 'task_approval_cancelled') {
        this.handleExternalPermissionResolved(ev.requestId, ev.reason);
      } else if (
        ev.kind === 'task_finished' ||
        ev.kind === 'task_failed' ||
        ev.kind === 'task_blocked' ||
        ev.kind === 'task_cancelled'
      ) {
        const isEarlyAbortSignal = ev.kind === 'task_cancelled' && ev.settled === false;
        if (ev.task.workerSessionId) {
          this.cancelPendingApprovalsForSession(ev.task.workerSessionId);
          this.clearPermissionApprovals(ev.task.workerSessionId);
        }
        if (isEarlyAbortSignal) {
          this.syncWorkingIndicators();
          this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        this.runningSinceByTaskKey.delete(ev.task.id);
        this.activeToolByTaskKey.delete(ev.task.id);
        this.runningTaskMetaById.delete(ev.task.id);
        if (ev.task.workerSessionId) {
          this.feedCacheBySessionId.delete(ev.task.workerSessionId);
        }
        this.invalidateTokenUsageCaches(ev.workSessionId);
        this.invalidateDurationCaches(ev.workSessionId);
        const isAttachedTask = this.attachedTask?.id === ev.task.id;
        const sharesAttachedWorkerSession = Boolean(
          !isAttachedTask &&
            this.attachedTask?.workerSessionId &&
            ev.task.workerSessionId &&
            this.attachedTask.workerSessionId === ev.task.workerSessionId,
        );
        if (isAttachedTask) {
          this.attachedTask = ev.task;
          if (!this.busy) {
            this.loadActiveSessionHistory({ forceReload: true, skipSavePrevious: true });
            if (ev.kind === 'task_failed' && ev.error) {
              this.feed.addNotice(
                'err',
                `✗ [${ev.task.key ?? ev.task.id}] ${ev.task.title} failed`,
                ev.error,
                { dedupKey: `task-terminal:${ev.task.id}` },
              );
            } else if (ev.kind === 'task_blocked') {
              this.feed.addNotice(
                'warn',
                `⏸ [${ev.task.key ?? ev.task.id}] ${ev.task.title} blocked`,
                ev.reason,
                { dedupKey: `task-terminal:${ev.task.id}` },
              );
            } else if (ev.kind === 'task_cancelled') {
              this.feed.addNotice(
                'warn',
                `⊘ [${ev.task.key ?? ev.task.id}] ${ev.task.title} cancelled`,
                ev.reason,
                { dedupKey: `task-terminal:${ev.task.id}` },
              );
            }
          }
        } else if (sharesAttachedWorkerSession && this.attachedTask) {
          const refreshed = this.app.store.getSessionTaskById(this.attachedTask.id);
          if (refreshed) this.attachedTask = refreshed;
          if (!this.busy) {
            this.loadActiveSessionHistory({ forceReload: true, skipSavePrevious: true });
          }
        }
        if (ev.kind === 'task_finished' && ev.reviewVerdict === 'PASS') {
          this.surfacedReviewFindingsBySessionId.delete(ev.workSessionId);
        }
        this.syncWorkingIndicators();
        this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      } else if (ev.kind === 'review_findings_surfaced') {
        const taskLabel = ev.task.key ?? ev.task.id;
        this.surfacedReviewFindingsBySessionId.set(ev.workSessionId, {
          sessionCode: ev.sessionCode,
          taskId: ev.task.id,
          taskLabel,
          ...(ev.reviewVerdict ? { reviewVerdict: ev.reviewVerdict } : {}),
          findingIds: ev.findingIds,
          summaries: ev.summaries,
          reason: ev.reason,
        });
        const { title, body } = this.formatReviewFindingsNotice({
          sessionCode: ev.sessionCode,
          taskLabel,
          ...(ev.reviewVerdict ? { reviewVerdict: ev.reviewVerdict } : {}),
          findingCount: ev.findingIds.length,
          summaries: ev.summaries,
          reason: ev.reason,
        });
        const ws = this.app.store.getWorkSessionById(ev.workSessionId);
        if (ws?.transcriptSessionId) {
          this.appendToSessionFeed(
            ws.transcriptSessionId,
            (feed) => {
              feed.addNotice('warn', title, body, {
                dedupKey: `review-findings:${ev.workSessionId}:${ev.task.id}`,
              });
            },
            {
              historyLabel: ws.code,
              excludeSessionCode: ws.code,
              scrollActiveToBottom: false,
            },
          );
        }
        this.refreshUi({ dirtySessions: true, dirtyInbox: true, dirtyCompletions: false });
      } else if (ev.kind === 'tasks_changed') {
        this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      }
    });
    this.handoffUnsubscribe = this.app.handoffs.subscribe((ev) => {
      if (!this.closed) {
        if (ev.kind === 'enriched') {
          // Silent in-place refresh of async summary enrichment: never trigger auto-summary,
          // duplicate finish notifications, or approval actions.
          this.inboxDirty = true;
          this.refreshUi({ dirtySessions: false, dirtyInbox: true, dirtyCompletions: false });
          return;
        }
        if (ev.kind === 'created') {
          this.invalidateDurationCaches(ev.handoff.workSessionId);
        }
        this.inboxDirty = true;
        this.completionsDirty = true;
        this.refreshUi({ dirtySessions: false, dirtyInbox: true, dirtyCompletions: true });
      }
    });
    this.notificationUnsubscribe = this.app.notifications.subscribe(() => {
      if (!this.closed) {
        this.inboxDirty = true;
        this.activeSessionHandoffCountDirty = true;
        this.refreshUi({ dirtySessions: false, dirtyInbox: true, dirtyCompletions: false });
      }
    });
    this.delegationUnsubscribe = this.app.delegations.subscribe(() => {
      if (this.closed) return;
      this.delegationsDirty = true;
      this.invalidateDurationCaches();
      if (!this.delegationRefreshScheduled) {
        this.delegationRefreshScheduled = true;
        queueMicrotask(() => {
          this.delegationRefreshScheduled = false;
          if (this.closed || this.app.isClosed() || !this.delegationsDirty) return;
          this.syncWorkingIndicators();
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        });
      }
    });
    this.activeFeedSessionId = this.currentSessionId();
    this.activeFeedTaskId = this.attachedTask?.id;
    this.loadActiveSessionHistory();
  }

  getRunningWorkSessionCount(): number {
    return this.app.workSessionRunner.getRunningCount();
  }

  isMainRunning(): boolean {
    return this.app.mainRunner.isRunning(this.domain.id);
  }

  getTotalRunningCount(): number {
    return (
      this.app.workSessionRunner.getRunningCount() +
      this.app.workSessionRunner.getRunningSingleTaskCount() +
      (this.app.mainRunner.isRunning(this.domain.id) ? 1 : 0)
    );
  }

  getPendingHandoffCount(): number {
    return this.getPendingHandoffs().length;
  }

  isInboxOverlayOpen(): boolean {
    return Boolean(this.activeInboxOverlay);
  }

  getInboxOverlay(): TaskInboxOverlayComponent | undefined {
    return this.activeInboxOverlay;
  }

  getHistoryOverlay(): HandoffHistoryOverlayComponent | undefined {
    return this.activeHistoryOverlay?.overlay;
  }

  getBoardOverlay(): BoardOverlayComponent | undefined {
    return this.activeBoardOverlay;
  }

  getSettingsOverlay(): SettingsOverlayComponent | undefined {
    return this.activeSettingsOverlay;
  }

  getUsageOverlay(): UsageOverlayComponent | undefined {
    return this.activeUsageOverlay;
  }

  isArchiveConfirmOpen(): boolean {
    return Boolean(this.activeArchiveConfirmDialog);
  }

  getArchiveConfirmDialog(): ConfirmDialogComponent | undefined {
    return this.activeArchiveConfirmDialog;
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

  getDefaultSessionStyle(): SessionStyle {
    return this.defaultSessionStyle;
  }

  getMainReasoningEffort(): MainReasoningEffort {
    return this.mainReasoningEffort;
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

  getActiveWorkSession(): WorkSession | undefined {
    return this.activeWorkSession;
  }

  getAttachedTask(): SessionTask | undefined {
    return this.attachedTask;
  }

  isTaskSidebarVisible(): boolean {
    return this.showTaskSidebar;
  }

  isTaskSidebarFocused(): boolean {
    return this.sidebarFocused;
  }

  private getVisibleQueuedMessages(): string[] {
    if (this.activeWorkSession && !this.attachedTask) {
      const live = this.app.workSessionRunner.getLiveView(this.activeWorkSession.id);
      const sessionQueued = live ? [...live.queuedFollowUps] : [];
      return this.busy && this.queuedInputs.length > 0
        ? [...sessionQueued, ...this.queuedInputs]
        : sessionQueued;
    }
    if (!this.activeWorkSession && !this.attachedTask) {
      const live = this.app.mainRunner.getLiveView(this.domain.id);
      const mainQueued = live ? [...live.queuedInputs] : [];
      return this.queuedInputs.length > 0 ? [...mainQueued, ...this.queuedInputs] : mainQueued;
    }
    return [...this.queuedInputs];
  }

  private popLatestVisibleQueuedInput(): string | undefined {
    if (this.activeWorkSession && !this.attachedTask) {
      if (this.busy && this.queuedInputs.length > 0) {
        return this.queuedInputs.pop();
      }
      return this.app.workSessionRunner.popQueuedFollowUp(this.activeWorkSession.id);
    }
    if (!this.activeWorkSession && !this.attachedTask) {
      if (this.queuedInputs.length > 0) {
        return this.queuedInputs.pop();
      }
      return this.app.mainRunner.popQueuedInput(this.domain.id);
    }
    return this.queuedInputs.pop();
  }

  private syncQueuedFollowUpNotice(
    sessionCode: string,
    queuedFollowUps: readonly string[],
  ): void {
    if (queuedFollowUps.length === 0) {
      this.feed.pruneNoticesByDedupKey('nav:queued-followup');
      return;
    }
    const previews = queuedFollowUps.map((msg, idx) => {
      const compact = sanitizeInlineText(msg).trim();
      const clipped = compact.length > 96 ? `${compact.slice(0, 95)}…` : compact;
      return queuedFollowUps.length > 1 ? `${idx + 1}. ${clipped}` : `↳ ${clipped}`;
    });
    const title =
      queuedFollowUps.length === 1
        ? `Queued follow-up for ${sessionCode}`
        : `Queued ${queuedFollowUps.length} follow-ups for ${sessionCode}`;
    const body = [
      ...previews,
      'Will run automatically once the current background turn finishes (↑ recalls to edit · Ctrl+R to switch sessions).',
    ].join('\n');
    this.feed.addNotice('info', title, body, {
      dedupKey: 'nav:queued-followup',
      transient: true,
    });
  }

  private recallLatestQueuedInput(): boolean {
    const recalled = this.popLatestVisibleQueuedInput();
    if (recalled === undefined) return false;
    if (this.activeWorkSession && !this.attachedTask) {
      const live = this.app.workSessionRunner.getLiveView(this.activeWorkSession.id);
      this.syncQueuedFollowUpNotice(this.activeWorkSession.code, live?.queuedFollowUps ?? []);
    }
    const { mergedWithDraft } = this.composer.restoreRecalledQueuedMessage(recalled);
    const remaining = this.getVisibleQueuedMessages().length;
    const noticeText = mergedWithDraft
      ? remaining > 0
        ? t('tui.app.queueRecalledMergedMore', { remaining })
        : t('tui.app.queueRecalledMerged')
      : remaining > 0
        ? t('tui.app.queueRecalledMore', { remaining })
        : t('tui.app.queueRecalled');
    this.feed.addNotice('info', noticeText, undefined, {
      dedupKey: 'hint:queue-recall',
      transient: true,
    });
    this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
    return true;
  }

  getQueuedInputs(): readonly string[] {
    return this.getVisibleQueuedMessages();
  }

  private currentCwd(): string {
    return this.activeWorkSession?.cwd ?? this.mainSession.cwd;
  }

  private currentAgentMode(): AgentMode {
    if (this.attachedTask && this.activeWorkSession) return 'task_worker';
    if (this.activeWorkSession) return 'work_session';
    return 'main';
  }

  private currentTrackMode(): TrackMode {
    if (this.attachedTask && this.activeWorkSession) return 'subtask';
    if (this.activeWorkSession) {
      return this.activeWorkSession.policy.style === 'sage' ? 'sage' : 'task';
    }
    return this.defaultSessionStyle === 'sage' ? 'sage' : 'chat';
  }

  private shouldHideFeedToolLogs(): boolean {
    return !this.attachedTask;
  }

  private shouldCompactLongUserMessages(): boolean {
    return !this.activeWorkSession && !this.attachedTask;
  }

  private scheduleMainUserMessageSummary(
    sessionId: string,
    item: UserFeedItem,
    options?: {
      readonly workSessionCode?: string;
      readonly domainId?: string;
      readonly cwd?: string;
    },
  ): void {
    if (!options?.domainId && sessionId !== this.mainSession.id) return;
    if (!shouldSummarizeMainUserMessage(item.text)) return;

    const cached = this.app.userMessageSummarizer.getCachedSummary(item.text);
    if (cached) {
      item.summary = cached;
      item.summarizing = false;
      return;
    }

    item.summarizing = true;
    const applyUpdate = (update: { readonly summary?: string; readonly summarizing: boolean }) => {
      if (this.closed || this.app.isClosed()) return;
      if (this.activeFeedSessionId === sessionId) {
        this.feed.updateUserMessageSummary(item.id, update);
      }
      const cachedFeed = this.getFeedCacheEntry(sessionId);
      if (cachedFeed) {
        const cachedItem = cachedFeed.items.find(
          (i): i is UserFeedItem => i.kind === 'user' && i.id === item.id,
        );
        if (cachedItem) {
          if (update.summary !== undefined) cachedItem.summary = update.summary;
          cachedItem.summarizing = update.summarizing;
        }
      }
      if (this.activeFeedSessionId === sessionId) {
        this.feed.invalidate();
        this.tui.requestRender();
      }
    };

    const fallbackBinding = this.bindingOverride ?? this.mainSession.binding;
    void this.app.userMessageSummarizer
      .summarize({
        text: item.text,
        domainId: options?.domainId ?? this.domain.id,
        cwd: options?.cwd ?? this.mainSession.cwd,
        ...(fallbackBinding ? { sessionBinding: fallbackBinding } : {}),
        ...(options?.workSessionCode ? { workSessionCode: options.workSessionCode } : {}),
      })
      .then((result) => {
        applyUpdate({
          ...(result.source !== 'heuristic' ? { summary: result.summary } : {}),
          summarizing: false,
        });
      })
      .catch(() => {
        applyUpdate({ summarizing: false });
      });
  }

  private isAttachedTaskRunning(): boolean {
    if (!this.attachedTask) return false;
    const task = this.attachedTask;
    if (
      this.app.sessionTasks.getTaskLiveView(task.id) ||
      this.app.sessionTasks.isTaskRunning(task.id)
    ) {
      return true;
    }
    if (task.workerSessionId) {
      return Boolean(this.app.sessionTasks.getActiveTaskIdForWorkerSession(task.workerSessionId));
    }
    return false;
  }

  private rejectIfAttachedTaskRunning(kind: 'message' | 'done' = 'message'): boolean {
    if (!this.attachedTask || !this.isAttachedTaskRunning()) return false;
    const task = this.attachedTask;
    const taskLabel = task.key ?? task.id;
    const activeOwnerId = task.workerSessionId
      ? this.app.sessionTasks.getActiveTaskIdForWorkerSession(task.workerSessionId)
      : undefined;
    const isSiblingBusy = Boolean(activeOwnerId && activeOwnerId !== task.id);
    const isZh = getActiveLocale() === 'zh-CN';
    const title =
      kind === 'done'
        ? isZh
          ? isSiblingBusy
            ? `任务 [${taskLabel}] 共享的 worker 会话正忙，暂不能执行 $done`
            : `任务 [${taskLabel}] 正在运行中，暂不能执行 $done`
          : isSiblingBusy
            ? `Shared worker session for [${taskLabel}] is currently busy; cannot run $done`
            : `Task [${taskLabel}] is currently running; cannot mark $done`
        : isZh
          ? isSiblingBusy
            ? `任务 [${taskLabel}] 共享的 worker 会话正忙，暂不能并发发送消息`
            : `任务 [${taskLabel}] 正在运行中，暂不能并发发送消息`
          : isSiblingBusy
            ? `Shared worker session for [${taskLabel}] is currently busy`
            : `Task [${taskLabel}] is currently running`;
    const body =
      kind === 'done'
        ? isZh
          ? '请等待当前后台任务完成或取消后再标记完成。'
          : 'Wait for the background task to finish or cancel it before running $done.'
        : isZh
          ? '请等待当前后台任务执行完成或取消后再交互（可用 $back 返回上级工作会话）。'
          : 'Wait for the background task to finish or cancel it before sending a direct message (use $back to return to the work session).';
    this.feed.addNotice('warn', title, body, {
      dedupKey: `hint:attached-task-running:${task.id}`,
      transient: true,
    });
    this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
    return true;
  }

  private isCurrentSessionRunning(): boolean {
    if (this.attachedTask) {
      return this.busy || this.isAttachedTaskRunning();
    }
    if (this.activeWorkSession) {
      return this.app.workSessionRunner.isRunning(this.activeWorkSession.id);
    }
    return this.app.mainRunner.isRunning(this.domain.id);
  }

  private currentSession(): Session {
    if (this.attachedTask?.workerSessionId) {
      return this.app.store.getSession(this.attachedTask.workerSessionId) ?? this.mainSession;
    }
    if (this.activeWorkSession) {
      return (
        this.app.store.getSession(this.activeWorkSession.transcriptSessionId) ?? this.mainSession
      );
    }
    return this.mainSession;
  }

  private currentSessionId(): string {
    if (this.attachedTask) {
      const workerSessionId =
        this.attachedTask.workerSessionId ??
        this.app.sessionTasks.getTaskLiveView(this.attachedTask.id)?.workerSessionId;
      if (workerSessionId) return workerSessionId;
      return `task:${this.attachedTask.id}`;
    }
    if (this.activeWorkSession) return this.activeWorkSession.transcriptSessionId;
    return this.mainSession.id;
  }

  private currentTaskScope(): {
    readonly scopeType: SessionTaskScopeType;
    readonly scopeId: string;
    readonly label: string;
  } {
    if (this.activeWorkSession) {
      return {
        scopeType: 'work_session',
        scopeId: this.activeWorkSession.id,
        label: `${this.activeWorkSession.code} ${this.activeWorkSession.title}`,
      };
    }
    return {
      scopeType: 'main',
      scopeId: this.mainSession.id,
      label: 'Main',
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
      const prefs = this.app.getUiPreferences();
      const activeSession = this.currentSession();
      let sessionDefaultBinding: AgentBinding | undefined;
      if (!this.attachedTask) {
        if (!this.activeWorkSession) {
          const mainScenarioView = this.app.roles.getScenarioView('main_chat', this.domain);
          if (mainScenarioView.targetKind === 'preset' && !mainScenarioView.presetMissing) {
            const preset = mainScenarioView.presetId
              ? this.app.agents.getAgentPreset(mainScenarioView.presetId)
              : undefined;
            sessionDefaultBinding = preset ? toAgentPresetBinding(preset) : prefs.mainBinding;
          } else if (mainScenarioView.targetKind === 'binding' && mainScenarioView.directBinding) {
            sessionDefaultBinding = mainScenarioView.directBinding;
          } else {
            const mainScenarioRole = mainScenarioView.effectiveRole;
            sessionDefaultBinding =
              (mainScenarioRole !== 'council'
                ? this.app.roles.getRoleBinding(mainScenarioRole, this.domain)
                : undefined) ??
              this.app.domains.resolveEffectivePolicy(this.domain).session.mainBinding ??
              prefs.mainBinding;
          }
        } else if (!activeSession.binding) {
          const isQuick = this.activeWorkSession.policy.preset === 'quick';
          const wsScenarioView = this.app.roles.getScenarioView(
            isQuick ? 'work_session_quick' : 'work_session',
            this.domain,
          );
          if (wsScenarioView.targetKind === 'preset' && !wsScenarioView.presetMissing) {
            const preset = wsScenarioView.presetId
              ? this.app.agents.getAgentPreset(wsScenarioView.presetId)
              : undefined;
            sessionDefaultBinding = preset ? toAgentPresetBinding(preset) : undefined;
          } else if (wsScenarioView.targetKind === 'binding' && wsScenarioView.directBinding) {
            sessionDefaultBinding = wsScenarioView.directBinding;
          } else if (wsScenarioView.effectiveRole !== 'council') {
            sessionDefaultBinding =
              this.activeWorkSession.roleFailoverState?.[wsScenarioView.effectiveRole]
                ?.activeBinding ??
              this.app.roles.getRoleBinding(wsScenarioView.effectiveRole, this.domain);
          }
        }
      }
      const r = this.app.agents.resolveBinding({
        domain: this.domain,
        ...(this.attachedTask?.binding
          ? { subtaskBinding: this.attachedTask.binding }
          : !this.activeWorkSession && sessionDefaultBinding
            ? { sessionBinding: sessionDefaultBinding }
            : activeSession.binding
              ? { sessionBinding: activeSession.binding }
              : sessionDefaultBinding
                ? { sessionBinding: sessionDefaultBinding }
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

  private getActiveBindingSnapshot(options?: {
    readonly cachedOnly?: boolean;
  }): CachedActiveBindingSnapshot {
    if (options?.cachedOnly) {
      return (
        this.cachedActiveBindingSnapshot ?? {
          info: { label: 'unconfigured ($agent or $provider)' },
        }
      );
    }
    const info = this.resolveActiveBindingInfo();
    const effectiveModel = info.effectiveModel ?? info.model;
    const modelMeta = effectiveModel
      ? this.app.agents.getModelMetadata(info.providerId, effectiveModel, info.acpAgentId)
      : undefined;
    const activePreset = this.resolveActivePreset(info);
    const snapshot: CachedActiveBindingSnapshot = {
      info,
      ...(modelMeta ? { modelMeta } : {}),
      ...(activePreset ? { activePreset } : {}),
    };
    this.cachedActiveBindingSnapshot = snapshot;
    return snapshot;
  }

  private getRunningDelegations(options?: {
    readonly forceRefresh?: boolean;
    readonly cachedOnly?: boolean;
  }): readonly RoleDelegationRecord[] {
    if (options?.cachedOnly) {
      return this.cachedRunningDelegationsDomainSlug === this.domain.slug
        ? this.cachedRunningDelegations
        : [];
    }
    if (
      options?.forceRefresh ||
      this.delegationsDirty ||
      this.cachedRunningDelegationsDomainSlug !== this.domain.slug
    ) {
      this.cachedRunningDelegations = this.app.delegations.listDelegations({
        domainSlug: this.domain.slug,
        status: 'running',
        limit: 80,
      });
      this.cachedRunningDelegationsDomainSlug = this.domain.slug;
      this.delegationsDirty = false;
    }
    return this.cachedRunningDelegations;
  }

  private getCachedActiveSessionHandoffCount(
    workSessionId: string,
    options?: { readonly forceRefresh?: boolean; readonly cachedOnly?: boolean },
  ): number {
    if (options?.cachedOnly) {
      return this.cachedActiveSessionHandoffCountForId === workSessionId
        ? this.cachedActiveSessionHandoffCount
        : 0;
    }
    if (
      options?.forceRefresh ||
      this.activeSessionHandoffCountDirty ||
      this.cachedActiveSessionHandoffCountForId !== workSessionId
    ) {
      this.cachedActiveSessionHandoffCount =
        this.app.handoffs.countForWorkSessionId(workSessionId);
      this.cachedActiveSessionHandoffCountForId = workSessionId;
      this.activeSessionHandoffCountDirty = false;
    }
    return this.cachedActiveSessionHandoffCount;
  }

  private getSessionRows(forceRefresh = false): BoardSessionRow[] {
    if (forceRefresh || this.sessionsDirty) {
      const active = this.app.workSessions.listWorkSessions(this.domain.slug);
      const archived = this.app.workSessions.listArchivedWorkSessions(this.domain.slug);
      const allIds = [...active, ...archived].map((s) => s.id);
      const sessionUsageMap = this.app.workSessions.getWorkSessionsTokenUsageMap(allIds);
      const rawTaskUsageMap = this.app.workSessions.getTaskTokenUsageMapByWorkSessions(allIds);
      const rawByTaskId: Record<string, TokenUsageStats> = {};
      for (const [taskId, stats] of rawTaskUsageMap.entries()) {
        rawByTaskId[taskId] = stats;
      }
      const freshTaskTokenMap = new Map<string, TokenUsageStats>();
      this.cachedSessionRows = this.mapWorkSessionsToBoardRows(
        active,
        sessionUsageMap,
        rawByTaskId,
        freshTaskTokenMap,
      );
      this.cachedArchivedSessionRows = this.mapWorkSessionsToBoardRows(
        archived,
        sessionUsageMap,
        rawByTaskId,
        freshTaskTokenMap,
      );
      this.cachedTaskTokenUsageById = freshTaskTokenMap;
      const validIdSet = new Set(allIds);
      for (const cachedId of this.cachedSessionDurationById.keys()) {
        if (!validIdSet.has(cachedId)) {
          this.cachedSessionDurationById.delete(cachedId);
          this.dirtySessionDurationIds.delete(cachedId);
        }
      }
      this.cachedMainTaskTree = this.app.sessionTasks.getTree('main', this.mainSession.id).roots;
      this.sessionsDirty = false;
    } else {
      // Update lightweight isActive marker in memory without querying SQLite
      const activeId = this.activeWorkSession?.id;
      this.cachedSessionRows = this.cachedSessionRows.map((row) =>
        row.isActive === (row.session.id === activeId)
          ? row
          : { ...row, isActive: row.session.id === activeId },
      );
    }
    return this.cachedSessionRows;
  }

  private getArchivedSessionRows(forceRefresh = false): BoardSessionRow[] {
    if (forceRefresh || this.sessionsDirty) {
      this.getSessionRows(true);
    }
    return this.cachedArchivedSessionRows;
  }

  private getPendingHandoffs(forceRefresh = false): SessionHandoffView[] {
    if (forceRefresh || this.inboxDirty) {
      this.cachedPendingHandoffs = this.app.notifications.listAllPending({
        domainSlug: this.domain.slug,
      });
      this.inboxDirty = false;
    }
    return this.cachedPendingHandoffs;
  }

  private getCachedSessionUsage(
    sessionId: string,
    forceRefresh = false,
    options?: { readonly cachedOnly?: boolean },
  ): {
    readonly contextTokens: number;
    readonly contextWindow?: number;
  } {
    if (options?.cachedOnly) {
      return this.cachedSessionUsageForId === sessionId
        ? this.cachedSessionUsage
        : { contextTokens: 0 };
    }
    if (forceRefresh || this.cachedSessionUsageForId !== sessionId) {
      const summary = this.app.chat.getSessionUsageSummary(sessionId);
      this.cachedSessionUsage = {
        contextTokens: summary.contextTokens,
        ...(summary.contextWindow ? { contextWindow: summary.contextWindow } : {}),
      };
      this.cachedSessionUsageForId = sessionId;
    }
    return this.cachedSessionUsage;
  }

  private invalidateDurationCaches(workSessionId?: string): void {
    if (workSessionId) {
      this.dirtySessionDurationIds.add(workSessionId);
    } else {
      for (const id of this.cachedSessionDurationById.keys()) {
        this.dirtySessionDurationIds.add(id);
      }
    }
  }

  private getCachedSessionDurationSummary(
    workSessionId: string,
    forceRefresh = false,
    options?: { readonly cachedOnly?: boolean },
  ): WorkSessionDurationSummary {
    const cached = this.cachedSessionDurationById.get(workSessionId);
    if (options?.cachedOnly) {
      return cached ?? EMPTY_WORK_SESSION_DURATION_SUMMARY;
    }
    if (forceRefresh || !cached || this.dirtySessionDurationIds.has(workSessionId)) {
      const summary = this.app.workSessions.getWorkSessionDurationSummary(workSessionId);
      this.cachedSessionDurationById.set(workSessionId, summary);
      this.dirtySessionDurationIds.delete(workSessionId);
      return summary;
    }
    return cached;
  }

  private warmSessionDurationCache(workSessionIds: readonly string[]): void {
    const idsToFetch: string[] = [];
    for (const id of workSessionIds) {
      if (!this.cachedSessionDurationById.has(id) || this.dirtySessionDurationIds.has(id)) {
        idsToFetch.push(id);
      }
    }
    if (idsToFetch.length === 0) return;
    if (idsToFetch.length === 1) {
      this.getCachedSessionDurationSummary(idsToFetch[0]!, true);
      return;
    }
    const fetched = this.app.workSessions.getWorkSessionsDurationSummaryMap(idsToFetch);
    for (const id of idsToFetch) {
      this.cachedSessionDurationById.set(
        id,
        fetched.get(id) ?? EMPTY_WORK_SESSION_DURATION_SUMMARY,
      );
      this.dirtySessionDurationIds.delete(id);
    }
  }

  private collectWorkSessionActiveStartTimes(
    workSessionId: string,
    liveMeta?: SessionSidebarLiveMeta,
  ): number[] {
    const startTimes: number[] = [];
    const pushIfValid = (value: number | undefined): void => {
      if (value !== undefined && Number.isFinite(value) && value > 0) {
        startTimes.push(value);
      }
    };
    pushIfValid(this.app.workSessionRunner.getLiveView(workSessionId)?.startedAt);
    if (
      this.busy &&
      this.activeWorkSession?.id === workSessionId &&
      this.busyStartedAt !== undefined
    ) {
      pushIfValid(this.busyStartedAt);
    }
    if (liveMeta?.activeRoles) {
      for (const role of liveMeta.activeRoles) {
        if (role.source === 'task') continue;
        pushIfValid(role.startedAt);
      }
    }
    if (liveMeta?.runningTasksById) {
      for (const taskId of liveMeta.runningTasksById.keys()) {
        pushIfValid(
          this.runningTaskMetaById.get(taskId)?.startedAt ??
            this.runningSinceByTaskKey.get(taskId),
        );
      }
    }
    return startTimes;
  }

  private resolveWorkSessionTotalDuration(
    workSessionId: string,
    liveMeta?: SessionSidebarLiveMeta,
    forceRefresh = false,
    options?: { readonly cachedOnly?: boolean; readonly nowMs?: number },
  ): { readonly totalDurationMs?: number; readonly isLive: boolean } {
    const { finishedIntervals, fallbackCompletedDurationMs } = this.getCachedSessionDurationSummary(
      workSessionId,
      forceRefresh,
      options,
    );
    const activeStartedAtMs = this.collectWorkSessionActiveStartTimes(workSessionId, liveMeta);
    const total = computeWorkSessionTotalDurationMs({
      finishedIntervals,
      activeStartedAtMs,
      fallbackCompletedDurationMs,
      ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    });
    return {
      ...(total > 0 ? { totalDurationMs: total } : {}),
      isLive: activeStartedAtMs.length > 0,
    };
  }

  private resolveWorkSessionTotalDurationMs(
    workSessionId: string,
    liveMeta?: SessionSidebarLiveMeta,
    forceRefresh = false,
    options?: { readonly cachedOnly?: boolean },
  ): number | undefined {
    return this.resolveWorkSessionTotalDuration(workSessionId, liveMeta, forceRefresh, options)
      .totalDurationMs;
  }

  private invalidateTokenUsageCaches(workSessionId?: string): void {
    if (!workSessionId || this.cachedWorkSessionTokenUsageForId === workSessionId) {
      this.workSessionTokenUsageDirty = true;
    }
    if (!workSessionId) {
      this.mainSessionTokenUsageDirty = true;
    }
  }

  private getCachedWorkSessionTokenUsage(
    workSessionId: string,
    forceRefresh = false,
    options?: { readonly cachedOnly?: boolean },
  ): WorkSessionTokenUsageSummary {
    if (options?.cachedOnly) {
      return this.cachedWorkSessionTokenUsageForId === workSessionId
        ? this.cachedWorkSessionTokenUsage
        : EMPTY_WORK_SESSION_TOKEN_USAGE_SUMMARY;
    }
    if (
      forceRefresh ||
      this.workSessionTokenUsageDirty ||
      this.cachedWorkSessionTokenUsageForId !== workSessionId
    ) {
      this.cachedWorkSessionTokenUsage =
        this.app.workSessions.getWorkSessionTokenUsage(workSessionId);
      this.cachedWorkSessionTokenUsageForId = workSessionId;
      this.workSessionTokenUsageDirty = false;
    }
    return this.cachedWorkSessionTokenUsage;
  }

  private rollUpTaskTokenUsage(
    roots: readonly SessionTaskTreeNode[],
    byTaskId: Readonly<Record<string, TokenUsageStats>>,
    target: Map<string, TokenUsageStats>,
  ): void {
    const visit = (node: SessionTaskTreeNode): TokenUsageStats => {
      let acc = byTaskId[node.id] ?? EMPTY_TOKEN_USAGE_STATS;
      for (const child of node.children) {
        acc = mergeTokenUsageStats(acc, visit(child));
      }
      if (acc.totalTokens > 0) {
        target.set(node.id, acc);
      }
      return acc;
    };
    for (const root of roots) {
      visit(root);
    }
    for (const [taskId, stats] of Object.entries(byTaskId)) {
      if (stats.totalTokens > 0 && !target.has(taskId)) {
        target.set(taskId, stats);
      }
    }
  }

  private resolveWorkSessionTokenUsage(
    workSessionId: string,
    liveMeta?: SessionSidebarLiveMeta,
    forceRefresh = false,
    taskRoots?: readonly SessionTaskTreeNode[],
    options?: { readonly cachedOnly?: boolean },
  ): {
    readonly summary: WorkSessionTokenUsageSummary;
    readonly taskTokenUsageById: ReadonlyMap<string, TokenUsageStats>;
  } {
    const persisted = this.getCachedWorkSessionTokenUsage(workSessionId, forceRefresh, options);
    let orchestrator = persisted.orchestrator;
    let tasks = persisted.tasks;
    const delegations = persisted.delegations;
    const byTaskId: Record<string, TokenUsageStats> = { ...persisted.byTaskId };

    // Merge active streaming WorkSession turn (only while still streaming to avoid double-counting)
    const liveView = this.app.workSessionRunner.getLiveView(workSessionId);
    if (liveView && liveView.stream.status === 'streaming' && liveView.stream.usage) {
      const liveNorm = normalizeUsageRecord(liveView.stream.usage);
      if (liveNorm.totalTokens > 0) {
        orchestrator = mergeTokenUsageStats(orchestrator, liveNorm);
      }
    }

    // Merge active running task workers' live usage
    const mergedTaskIds = new Set<string>();
    if (liveMeta?.runningTasksById) {
      for (const [taskId, meta] of liveMeta.runningTasksById.entries()) {
        const liveUsage = meta.usage ?? this.runningTaskMetaById.get(taskId)?.usage;
        if (!liveUsage) continue;
        const liveNorm = normalizeUsageRecord(liveUsage);
        if (liveNorm.totalTokens <= 0) continue;
        mergedTaskIds.add(taskId);
        tasks = mergeTokenUsageStats(tasks, liveNorm);
        byTaskId[taskId] = mergeTokenUsageStats(
          byTaskId[taskId] ?? EMPTY_TOKEN_USAGE_STATS,
          liveNorm,
        );
      }
    }

    // Merge active foreground turn (e.g. attached task direct chat or foreground WorkSession turn)
    if (this.fgLiveUsage?.usage && this.fgLiveUsage.workSessionId === workSessionId) {
      const fgNorm = normalizeUsageRecord(this.fgLiveUsage.usage);
      if (fgNorm.totalTokens > 0) {
        if (this.fgLiveUsage.taskId) {
          if (!mergedTaskIds.has(this.fgLiveUsage.taskId)) {
            tasks = mergeTokenUsageStats(tasks, fgNorm);
            byTaskId[this.fgLiveUsage.taskId] = mergeTokenUsageStats(
              byTaskId[this.fgLiveUsage.taskId] ?? EMPTY_TOKEN_USAGE_STATS,
              fgNorm,
            );
          }
        } else if (!liveView || liveView.stream.status !== 'streaming') {
          orchestrator = mergeTokenUsageStats(orchestrator, fgNorm);
        }
      }
    }

    const total = mergeTokenUsageStats(mergeTokenUsageStats(orchestrator, tasks), delegations);
    const summary: WorkSessionTokenUsageSummary = {
      total,
      orchestrator,
      tasks,
      delegations,
      byTaskId,
    };

    const taskTokenUsageById = new Map<string, TokenUsageStats>();
    const roots =
      taskRoots ??
      this.cachedSessionRows.find((r) => r.session.id === workSessionId)?.taskTree ??
      [];
    this.rollUpTaskTokenUsage(roots, byTaskId, taskTokenUsageById);
    return { summary, taskTokenUsageById };
  }

  private resolveMainSessionTokenUsage(
    mainSessionId: string,
    forceRefresh = false,
    options?: { readonly cachedOnly?: boolean },
  ): TokenUsageStats {
    let total: TokenUsageStats;
    if (options?.cachedOnly) {
      total =
        this.cachedMainSessionTokenUsageForId === mainSessionId
          ? this.cachedMainSessionTokenUsage
          : EMPTY_TOKEN_USAGE_STATS;
    } else {
      if (
        forceRefresh ||
        this.mainSessionTokenUsageDirty ||
        this.cachedMainSessionTokenUsageForId !== mainSessionId
      ) {
        this.cachedMainSessionTokenUsage =
          this.app.store.getMainSessionTokenUsage(mainSessionId);
        this.cachedMainSessionTokenUsageForId = mainSessionId;
        this.mainSessionTokenUsageDirty = false;
      }
      total = this.cachedMainSessionTokenUsage;
    }
    const mainLive = this.app.mainRunner.getLiveView(this.domain.id);
    if (
      mainLive &&
      mainLive.sessionId === mainSessionId &&
      mainLive.stream.status === 'streaming' &&
      mainLive.stream.usage
    ) {
      const liveNorm = normalizeUsageRecord(mainLive.stream.usage);
      if (liveNorm.totalTokens > 0) {
        total = mergeTokenUsageStats(total, liveNorm);
      }
    } else if (
      this.fgLiveUsage?.sessionId === mainSessionId &&
      this.fgLiveUsage.usage &&
      !this.fgLiveUsage.workSessionId
    ) {
      const fgNorm = normalizeUsageRecord(this.fgLiveUsage.usage);
      if (fgNorm.totalTokens > 0) {
        total = mergeTokenUsageStats(total, fgNorm);
      }
    }
    return total;
  }

  private withLiveSessionTokenUsage(
    sessionRows: readonly BoardSessionRow[],
    liveByWorkSessionId: ReadonlyMap<string, SessionSidebarLiveMeta>,
  ): readonly BoardSessionRow[] {
    let changed = false;
    const next = sessionRows.map((row) => {
      const wsId = row.session.id;
      const liveView = this.app.workSessionRunner.getLiveView(wsId);
      const liveMeta = liveByWorkSessionId.get(wsId);
      const hasLiveStream = Boolean(
        liveView && liveView.stream.status === 'streaming' && liveView.stream.usage,
      );
      const hasLiveTaskUsage = Boolean(
        liveMeta?.runningTasksById &&
          [...liveMeta.runningTasksById.entries()].some(
            ([tid, m]) => Boolean(m.usage ?? this.runningTaskMetaById.get(tid)?.usage),
          ),
      );
      const hasFgUsage = Boolean(
        this.fgLiveUsage?.usage && this.fgLiveUsage.workSessionId === wsId,
      );
      if (!hasLiveStream && !hasLiveTaskUsage && !hasFgUsage) {
        return row;
      }
      let acc = row.tokenUsage ?? EMPTY_TOKEN_USAGE_STATS;
      if (hasLiveStream && liveView?.stream.usage) {
        acc = mergeTokenUsageStats(acc, normalizeUsageRecord(liveView.stream.usage));
      }
      const seenTasks = new Set<string>();
      if (liveMeta?.runningTasksById) {
        for (const [tid, m] of liveMeta.runningTasksById.entries()) {
          const u = m.usage ?? this.runningTaskMetaById.get(tid)?.usage;
          if (!u) continue;
          seenTasks.add(tid);
          acc = mergeTokenUsageStats(acc, normalizeUsageRecord(u));
        }
      }
      if (hasFgUsage && this.fgLiveUsage?.usage) {
        if (!this.fgLiveUsage.taskId || !seenTasks.has(this.fgLiveUsage.taskId)) {
          if (this.fgLiveUsage.taskId || !hasLiveStream) {
            acc = mergeTokenUsageStats(acc, normalizeUsageRecord(this.fgLiveUsage.usage));
          }
        }
      }
      if (acc.totalTokens > 0 && acc !== row.tokenUsage) {
        changed = true;
        return { ...row, tokenUsage: acc };
      }
      return row;
    });
    return changed ? next : sessionRows;
  }

  private buildMergedTaskTokenUsageMap(
    sessionRows: readonly BoardSessionRow[],
    liveByWorkSessionId: ReadonlyMap<string, SessionSidebarLiveMeta>,
    options?: { readonly cachedOnly?: boolean },
  ): ReadonlyMap<string, TokenUsageStats> {
    const map = new Map<string, TokenUsageStats>(this.cachedTaskTokenUsageById);
    if (this.activeWorkSession) {
      const resolved = this.resolveWorkSessionTokenUsage(
        this.activeWorkSession.id,
        liveByWorkSessionId.get(this.activeWorkSession.id),
        false,
        undefined,
        options,
      );
      for (const [tid, stats] of resolved.taskTokenUsageById.entries()) {
        map.set(tid, stats);
      }
    }
    for (const row of sessionRows) {
      const liveMeta = liveByWorkSessionId.get(row.session.id);
      if (!liveMeta?.runningTasksById) continue;
      if (this.activeWorkSession?.id === row.session.id) continue;
      const byTaskId: Record<string, TokenUsageStats> = {};
      for (const [tid, stats] of map.entries()) {
        byTaskId[tid] = stats;
      }
      let touched = false;
      for (const [tid, meta] of liveMeta.runningTasksById.entries()) {
        const u = meta.usage ?? this.runningTaskMetaById.get(tid)?.usage;
        if (!u) continue;
        const norm = normalizeUsageRecord(u);
        if (norm.totalTokens <= 0) continue;
        touched = true;
        byTaskId[tid] = mergeTokenUsageStats(
          byTaskId[tid] ?? EMPTY_TOKEN_USAGE_STATS,
          norm,
        );
      }
      if (touched && row.taskTree && row.taskTree.length > 0) {
        this.rollUpTaskTokenUsage(row.taskTree, byTaskId, map);
      } else if (touched) {
        for (const [tid, stats] of Object.entries(byTaskId)) {
          if (stats.totalTokens > 0) map.set(tid, stats);
        }
      }
    }
    return map;
  }

  private buildLaunchDeckData(
    liveByWorkSessionId: ReadonlyMap<string, SessionSidebarLiveMeta> = this.buildLiveSessionMetaMap(),
    sessionRows: readonly BoardSessionRow[] = this.getSessionRows(),
  ) {
    return {
      version: '0.2.0',
      defaultSessionStyle: this.defaultSessionStyle,
      mainReasoningEffort: this.mainReasoningEffort,
      activeDomain: this.domain,
      domains: this.app.domains.list(),
      activeAgentLabel: this.resolveActiveAgentLabel(),
      sessions: sessionRows.map((r) => r.session),
      liveByWorkSessionId,
      spinnerTick: this.spinnerTick,
      ...(this.workspaceSnapshot ? { workspace: this.workspaceSnapshot } : {}),
      ...(this.diagnosticsReport ? { diagnostics: this.diagnosticsReport } : {}),
    };
  }

  private computeShapeAlignmentFlags(ws: WorkSession): {
    readonly isShapeFirstTurn: boolean;
    readonly isShapeAwaitingConfirm: boolean;
  } {
    if (ws.policy.preset !== 'shape' || ws.status === 'done' || ws.status === 'cancelled') {
      return { isShapeFirstTurn: false, isShapeAwaitingConfirm: false };
    }
    const msgs = this.app.store.listMessages(ws.transcriptSessionId);
    const assistantCount = msgs.filter(
      (m) => m.role === 'assistant' && m.content.trim().length > 0,
    ).length;
    if (assistantCount === 0) {
      return { isShapeFirstTurn: true, isShapeAwaitingConfirm: false };
    }
    const userCount = msgs.filter((m) => m.role === 'user').length;
    return {
      isShapeFirstTurn: false,
      isShapeAwaitingConfirm: ws.status === 'waiting' && userCount <= 1,
    };
  }

  private summarizeDelegations(delegations: readonly RoleDelegationRecord[]): {
    readonly activeDelegations: readonly MissionActiveDelegation[];
    readonly roleSummary: readonly MissionRoleCount[];
  } {
    const activeDelegations: MissionActiveDelegation[] = [];
    const counts = new Map<string, number>();
    for (const d of delegations) {
      counts.set(d.roleId, (counts.get(d.roleId) ?? 0) + 1);
      if (d.status === 'running') {
        const parsed = d.startedAt ? Date.parse(d.startedAt) : Number.NaN;
        activeDelegations.push({
          roleId: d.roleId,
          ...(d.bindingLabel ? { bindingLabel: d.bindingLabel } : {}),
          startedAt: Number.isFinite(parsed) ? parsed : Date.now(),
        });
      }
    }
    const roleSummary: MissionRoleCount[] = [...counts.entries()].map(([roleId, count]) => ({
      roleId,
      count,
    }));
    return { activeDelegations, roleSummary };
  }

  private formatReviewFindingsNotice(params: {
    readonly sessionCode: string;
    readonly taskLabel: string;
    readonly reviewVerdict?: string;
    readonly findingCount: number;
    readonly summaries: readonly string[];
    readonly reason: string;
  }): { readonly title: string; readonly body: string } {
    const verdict = params.reviewVerdict ?? 'FAIL';
    const countLabel =
      params.findingCount > 0
        ? `${params.findingCount} open P0/P1 finding(s)`
        : 'blocking review findings';
    const title = `▲ [${params.sessionCode}/${params.taskLabel}] Review ${verdict} · ${countLabel}`;
    if (params.summaries.length === 0) {
      return { title, body: params.reason };
    }
    const maxShown = 4;
    const lines = params.summaries.slice(0, maxShown).map((s) => `- ${s}`);
    if (params.summaries.length > maxShown) {
      lines.push(`- … (+${params.summaries.length - maxShown} more)`);
    }
    return { title, body: lines.join('\n') };
  }

  private resolveReviewFindingsAlert(
    session: WorkSession,
  ): MissionReviewFindingsAlert | undefined {
    if (session.status === 'done' || session.status === 'cancelled') {
      this.surfacedReviewFindingsBySessionId.delete(session.id);
      return undefined;
    }
    const surfaced = this.surfacedReviewFindingsBySessionId.get(session.id);
    const openBlocking = this.app.store
      .listReviewFindings(session.id)
      .filter(
        (f) =>
          (f.severity === 'P0' || f.severity === 'P1') &&
          f.status !== 'verified' &&
          f.status !== 'waived',
      );
    if (openBlocking.length > 0) {
      const summaries = openBlocking.map((f) => `[${f.severity}] ${f.localId}: ${f.summary}`);
      return {
        count: openBlocking.length,
        ...(surfaced?.taskLabel ? { taskLabel: surfaced.taskLabel } : {}),
        reviewVerdict: surfaced?.reviewVerdict ?? 'FAIL',
        summaries,
      };
    }
    if (surfaced && surfaced.findingIds.length === 0) {
      return {
        count: 0,
        taskLabel: surfaced.taskLabel,
        reviewVerdict: surfaced.reviewVerdict ?? 'FAIL',
        summaries: surfaced.summaries.length > 0 ? surfaced.summaries : [surfaced.reason],
      };
    }
    if (surfaced) {
      this.surfacedReviewFindingsBySessionId.delete(session.id);
    }
    return undefined;
  }

  private buildWorkSessionCollaborationSummary(workSessionId: string): string | undefined {
    const ov = this.app.sessionTasks.getOverview(workSessionId);
    const parts: string[] = [];
    if (ov.session.policy.preset) {
      parts.push(`规划: $${ov.session.policy.preset}`);
    } else if (ov.session.routeReason?.trim()) {
      parts.push(`规划: ${sanitizeInlineText(ov.session.routeReason.trim()).slice(0, 48)}`);
    }
    const { roleSummary } = this.summarizeDelegations(ov.delegations);
    if (roleSummary.length > 0) {
      parts.push(`角色: ${roleSummary.map((r) => `@${r.roleId}×${r.count}`).join(' ')}`);
    }
    if (ov.tree.summary.total > 0 || ov.tree.summary.skipped > 0) {
      parts.push(
        `Tasks: ${ov.tree.summary.done}/${ov.tree.summary.total}${ov.tree.summary.skipped > 0 ? ` (${ov.tree.summary.skipped} skipped)` : ''}`,
      );
    }
    if (
      roleSummary.length === 0 &&
      ov.tree.summary.total === 0 &&
      ov.tree.summary.skipped === 0 &&
      !ov.session.routeReason?.trim().startsWith('智能规划')
    ) {
      return undefined;
    }
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }

  private buildMissionStripState(
    liveByWorkSessionId?: ReadonlyMap<string, SessionSidebarLiveMeta>,
    options?: { readonly cachedOnly?: boolean; readonly cachedDurationOnly?: boolean },
  ) {
    const effectiveLiveByWorkSessionId =
      liveByWorkSessionId ?? this.buildLiveSessionMetaMap(undefined, options);
    const scope = this.currentTaskScope();
    const scopeKey = `${scope.scopeType}:${scope.scopeId}`;

    if (options?.cachedOnly) {
      const snap =
        this.cachedMissionStripSnapshot?.scopeKey === scopeKey
          ? this.cachedMissionStripSnapshot
          : undefined;
      const session = this.activeWorkSession ?? snap?.session;
      const liveMeta = session ? effectiveLiveByWorkSessionId.get(session.id) : undefined;
      const duration = session
        ? this.resolveWorkSessionTotalDuration(session.id, liveMeta, false, { cachedOnly: true })
        : undefined;
      const tokenResolved = session
        ? this.resolveWorkSessionTokenUsage(session.id, liveMeta, false, snap?.taskTree.roots, {
            cachedOnly: true,
          })
        : undefined;
      return {
        ...(session ? { session } : {}),
        ...(snap?.plan ? { plan: snap.plan } : {}),
        ...(snap?.latestCheckpoint ? { latestCheckpoint: snap.latestCheckpoint } : {}),
        ...(snap?.isShapeFirstTurn !== undefined
          ? { isShapeFirstTurn: snap.isShapeFirstTurn }
          : {}),
        ...(snap?.isShapeAwaitingConfirm !== undefined
          ? { isShapeAwaitingConfirm: snap.isShapeAwaitingConfirm }
          : {}),
        tasks: snap?.tasks ?? ([] as readonly SessionTask[]),
        ...(this.attachedTask?.key ? { attachedTaskKey: this.attachedTask.key } : {}),
        runningSinceByTaskKey: this.runningSinceByTaskKey,
        activeToolByTaskKey: this.activeToolByTaskKey,
        ...(snap?.activeDelegations && snap.activeDelegations.length > 0
          ? { activeDelegations: snap.activeDelegations }
          : {}),
        ...(snap?.roleSummary && snap.roleSummary.length > 0
          ? { roleSummary: snap.roleSummary }
          : {}),
        ...(snap?.reviewFindingsAlert ? { reviewFindingsAlert: snap.reviewFindingsAlert } : {}),
        ...(snap?.taskTree ? { taskTree: snap.taskTree } : {}),
        taskScopeLabel: snap?.taskScopeLabel ?? scope.label,
        expandDetails: this.expandDetails,
        ...(liveMeta ? { liveMeta } : {}),
        ...(duration?.totalDurationMs !== undefined
          ? { totalDurationMs: duration.totalDurationMs }
          : {}),
        ...(duration !== undefined ? { isTotalDurationLive: duration.isLive } : {}),
        ...(tokenResolved && tokenResolved.summary.total.totalTokens > 0
          ? { sessionTokenUsage: tokenResolved.summary.total }
          : {}),
        ...(tokenResolved && tokenResolved.taskTokenUsageById.size > 0
          ? { taskTokenUsageById: tokenResolved.taskTokenUsageById }
          : {}),
        spinnerTick: this.spinnerTick,
      };
    }

    const taskTree = this.app.sessionTasks.getTree(scope.scopeType, scope.scopeId);

    if (!this.activeWorkSession) {
      this.cachedMissionStripSnapshot = {
        scopeKey,
        taskTree,
        taskScopeLabel: scope.label,
        tasks: [],
      };
      return {
        tasks: [] as readonly SessionTask[],
        runningSinceByTaskKey: this.runningSinceByTaskKey,
        activeToolByTaskKey: this.activeToolByTaskKey,
        taskTree,
        taskScopeLabel: scope.label,
        expandDetails: this.expandDetails,
        spinnerTick: this.spinnerTick,
      };
    }
    const ov = this.app.sessionTasks.getOverview(this.activeWorkSession.id);
    this.activeWorkSession = ov.session;
    const latestCheckpoint = this.app.checkpoints.getLatest(ov.session.id);
    const liveMeta = effectiveLiveByWorkSessionId.get(ov.session.id);
    const shapeFlags = this.computeShapeAlignmentFlags(ov.session);
    const { activeDelegations, roleSummary } = this.summarizeDelegations(ov.delegations);
    const reviewFindingsAlert = this.resolveReviewFindingsAlert(ov.session);
    this.cachedMissionStripSnapshot = {
      scopeKey,
      taskTree,
      taskScopeLabel: scope.label,
      session: ov.session,
      ...(ov.activePlan ? { plan: ov.activePlan } : {}),
      ...(latestCheckpoint ? { latestCheckpoint } : {}),
      isShapeFirstTurn: shapeFlags.isShapeFirstTurn,
      isShapeAwaitingConfirm: shapeFlags.isShapeAwaitingConfirm,
      tasks: ov.tasks,
      ...(activeDelegations.length > 0 ? { activeDelegations } : {}),
      ...(roleSummary.length > 0 ? { roleSummary } : {}),
      ...(reviewFindingsAlert ? { reviewFindingsAlert } : {}),
    };
    const duration = this.resolveWorkSessionTotalDuration(
      ov.session.id,
      liveMeta,
      !options?.cachedDurationOnly,
    );
    const tokenResolved = this.resolveWorkSessionTokenUsage(
      ov.session.id,
      liveMeta,
      !options?.cachedDurationOnly,
      taskTree.roots,
    );
    return {
      session: ov.session,
      ...(ov.activePlan ? { plan: ov.activePlan } : {}),
      ...(latestCheckpoint ? { latestCheckpoint } : {}),
      isShapeFirstTurn: shapeFlags.isShapeFirstTurn,
      isShapeAwaitingConfirm: shapeFlags.isShapeAwaitingConfirm,
      tasks: ov.tasks,
      ...(this.attachedTask?.key ? { attachedTaskKey: this.attachedTask.key } : {}),
      runningSinceByTaskKey: this.runningSinceByTaskKey,
      activeToolByTaskKey: this.activeToolByTaskKey,
      ...(activeDelegations.length > 0 ? { activeDelegations } : {}),
      ...(roleSummary.length > 0 ? { roleSummary } : {}),
      ...(reviewFindingsAlert ? { reviewFindingsAlert } : {}),
      taskTree,
      taskScopeLabel: scope.label,
      expandDetails: this.expandDetails,
      ...(liveMeta ? { liveMeta } : {}),
      ...(duration.totalDurationMs !== undefined
        ? { totalDurationMs: duration.totalDurationMs }
        : {}),
      isTotalDurationLive: duration.isLive,
      ...(tokenResolved.summary.total.totalTokens > 0
        ? { sessionTokenUsage: tokenResolved.summary.total }
        : {}),
      ...(tokenResolved.taskTokenUsageById.size > 0
        ? { taskTokenUsageById: tokenResolved.taskTokenUsageById }
        : {}),
      spinnerTick: this.spinnerTick,
    };
  }

  private buildComposerStatus(
    liveByWorkSessionId?: ReadonlyMap<string, SessionSidebarLiveMeta>,
    options?: { readonly cachedOnly?: boolean; readonly cachedDurationOnly?: boolean },
  ) {
    const effectiveLiveByWorkSessionId =
      liveByWorkSessionId ?? this.buildLiveSessionMetaMap(undefined, options);
    const mode = this.currentTrackMode();
    const contextLabel =
      mode === 'subtask' && this.activeWorkSession && this.attachedTask
        ? `${this.activeWorkSession.code}/${this.attachedTask.key ?? this.attachedTask.id} [attach]`
        : this.activeWorkSession
          ? `${this.activeWorkSession.code} · ${this.activeWorkSession.status}`
          : `Main (${this.defaultSessionStyle})`;

    const isUnboundAttachedTask = Boolean(this.attachedTask && !this.attachedTask.workerSessionId);
    const currentSessionId = isUnboundAttachedTask ? undefined : this.currentSessionId();
    const cachedUsage: { readonly contextTokens: number; readonly contextWindow?: number } =
      currentSessionId
        ? this.getCachedSessionUsage(currentSessionId, !options?.cachedOnly, {
            ...(options?.cachedOnly ? { cachedOnly: true } : {}),
          })
        : { contextTokens: 0 };
    const {
      info: activeInfo,
      modelMeta,
      activePreset,
    } = this.getActiveBindingSnapshot({
      ...(options?.cachedOnly ? { cachedOnly: true } : {}),
    });
    const git = this.workspaceSnapshot?.git;
    const gitBadge = git
      ? `${palette.subtle('(')}${palette.info(git.branch)}${
          git.dirtyCount > 0 ? palette.warn(` *${git.dirtyCount}`) : ''
        }${git.untrackedCount > 0 ? palette.subtle(` ?${git.untrackedCount}`) : ''}${palette.subtle(')')}`
      : undefined;

    const taskLive = this.attachedTask
      ? this.app.sessionTasks.getTaskLiveView(this.attachedTask.id)
      : undefined;
    const activeLive =
      this.activeWorkSession && !this.attachedTask
        ? this.app.workSessionRunner.getLiveView(this.activeWorkSession.id)
        : undefined;
    const mainLive =
      !this.activeWorkSession && !this.attachedTask
        ? this.app.mainRunner.getLiveView(this.domain.id)
        : undefined;
    const liveContextTokens = taskLive
      ? taskLive.stream.contextTokens
      : activeLive
        ? activeLive.stream.contextTokens
        : mainLive
          ? mainLive.stream.contextTokens
          : currentSessionId && this.fgLiveUsage?.sessionId === currentSessionId
            ? this.fgLiveUsage.contextTokens
            : undefined;
    const liveContextWindow = taskLive
      ? taskLive.stream.contextWindow
      : activeLive
        ? activeLive.stream.contextWindow
        : mainLive
          ? mainLive.stream.contextWindow
          : currentSessionId && this.fgLiveUsage?.sessionId === currentSessionId
            ? this.fgLiveUsage.contextWindow
            : undefined;
    const sessionTokens =
      liveContextTokens !== undefined && liveContextTokens > 0
        ? liveContextTokens
        : cachedUsage.contextTokens;
    const contextWindow =
      liveContextWindow ?? cachedUsage.contextWindow ?? modelMeta?.contextWindow;
    const activeLiveMeta = this.activeWorkSession
      ? effectiveLiveByWorkSessionId.get(this.activeWorkSession.id)
      : undefined;
    const activeTaskWaitingApproval = Boolean(
      activeLive?.waitingApproval || activeLiveMeta?.waitingApproval || mainLive?.waitingApproval,
    );
    const activeTaskSuspectedStuck = Boolean(
      activeLive?.suspectedStuck || activeLiveMeta?.suspectedStuck,
    );
    const busyWaitingApproval = Boolean(
      this.busy &&
        this.activeApprovalEntry !== undefined &&
        (!this.activeApprovalEntry.workSessionId ||
          this.activeApprovalEntry.workSessionId === this.activeWorkSession?.id),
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
    const bgCount = this.app.workSessionRunner.getRunningCount();
    const pendingApprovalCount = this.getPendingApprovalCount();
    const suspectedStuckCount =
      this.app.workSessionRunner.listRunningViews().filter((v) => v.suspectedStuck).length +
      (fgSuspectedStuck ? 1 : 0);
    const pendingAll = options?.cachedOnly
      ? this.cachedPendingHandoffs
      : this.getPendingHandoffs(this.inboxDirty);
    const pendingInboxItems: ComposerInboxItem[] = pendingAll.map((h) => ({
      sessionCode: h.sessionCode,
      outcome: h.outcome,
      headline: h.headline,
    }));
    const visibleQueued = this.getVisibleQueuedMessages();

    const focusedSessionEffort =
      this.activeWorkSession && !this.attachedTask
        ? this.sessionReasoningEffortOverrides.get(this.activeWorkSession.id)
        : undefined;
    const effectiveEffort: ReasoningEffort =
      focusedSessionEffort ?? this.bindingOverride?.reasoningEffort ?? this.reasoningEffort;
    const sessionTotalDurationMs = this.activeWorkSession
      ? this.resolveWorkSessionTotalDurationMs(
          this.activeWorkSession.id,
          activeLiveMeta,
          !(options?.cachedOnly || options?.cachedDurationOnly),
          options?.cachedOnly ? { cachedOnly: true } : undefined,
        )
      : undefined;
    const refreshTokenCache = !(options?.cachedOnly || options?.cachedDurationOnly);
    const sessionTokenUsage: TokenUsageStats | undefined = this.activeWorkSession
      ? (() => {
          const resolved = this.resolveWorkSessionTokenUsage(
            this.activeWorkSession.id,
            activeLiveMeta,
            refreshTokenCache,
            undefined,
            options?.cachedOnly ? { cachedOnly: true } : undefined,
          );
          if (this.attachedTask) {
            const taskTok = resolved.taskTokenUsageById.get(this.attachedTask.id);
            return taskTok && taskTok.totalTokens > 0 ? taskTok : undefined;
          }
          return resolved.summary.total.totalTokens > 0 ? resolved.summary.total : undefined;
        })()
      : (() => {
          const mainTok = this.resolveMainSessionTokenUsage(
            this.mainSession.id,
            refreshTokenCache,
            options?.cachedOnly ? { cachedOnly: true } : undefined,
          );
          return mainTok.totalTokens > 0 ? mainTok : undefined;
        })();

    return {
      mode,
      hasActiveWorkSession: Boolean(this.activeWorkSession),
      mainRunning: Boolean(mainLive),
      domainSlug: this.domain.slug,
      contextLabel,
      ...(activePreset ? { activePresetLabel: activePreset.id } : {}),
      agentLabel: activeInfo.label,
      reasoningEffort: effectiveEffort,
      permissionMode: this.permissionMode,
      outputMode: this.outputMode,
      displayCwd: this.workspaceSnapshot?.displayCwd ?? this.currentCwd(),
      ...(gitBadge ? { gitBadge } : {}),
      sessionTokens,
      ...(contextWindow && contextWindow > 0 ? { contextWindow } : {}),
      ...(sessionTokenUsage ? { sessionTokenUsage } : {}),
      ...(this.activeWorkSession
        ? sessionTotalDurationMs !== undefined
          ? { sessionTotalDurationMs }
          : {}
        : this.lastDurationMs !== undefined
          ? { lastDurationMs: this.lastDurationMs }
          : {}),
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
            activeTaskSuspectedStuck,
            activeTaskBackgroundLabel: activeTaskWaitingApproval
              ? `${activeLive.sessionCode} waiting approval`
              : activeTaskSuspectedStuck
                ? `⚠ ${activeLive.sessionCode} stuck?`
                : activeLive.activeToolName && (!this.shouldHideFeedToolLogs() || this.expandDetails)
                  ? `${activeLive.sessionCode} · ${activeLive.activeToolName}`
                  : activeLive.activeToolName
                    ? `${activeLive.sessionCode} · ${formatHumanToolAction(activeLive.activeToolName)}`
                    : `${activeLive.sessionCode} bg`,
          }
        : mainLive
          ? {
              activeSessionRunning: true,
              activeTaskBackgroundStartedAt: mainLive.startedAt,
              activeTaskWaitingApproval,
              activeTaskBackgroundLabel: activeTaskWaitingApproval
                ? 'Main waiting approval'
                : mainLive.activeToolName && (!this.shouldHideFeedToolLogs() || this.expandDetails)
                  ? `Main · ${mainLive.activeToolName} (${mainLive.readonlyToolCount}/${mainLive.maxReadonlySteps})`
                  : mainLive.activeToolName
                    ? `Main · ${formatHumanToolAction(mainLive.activeToolName)}${mainLive.readonlyToolCount > 0 ? ` (${mainLive.readonlyToolCount}/${mainLive.maxReadonlySteps})` : ''}`
                    : `Main 处理中 (Ctrl+J 转后台)`,
            }
          : {}),
    };
  }

  private buildPendingQuickDispositions(): PendingQuickDispositionSource[] {
    return this.getPendingHandoffs().map((h) => ({
      handoffId: h.id,
      sessionCode: h.sessionCode,
      sessionTitle: h.sessionTitle,
      actions: resolveEffectiveQuickActions(h),
    }));
  }

  private buildActiveWorkSessionCompletionContext(
    session: WorkSession | undefined,
  ): ActiveWorkSessionCompletionContext | undefined {
    if (!session) return undefined;
    let allowedNextStatuses: readonly string[] | undefined;
    try {
      allowedNextStatuses = this.app.workSessions.getAllowedNextStatuses(session.id);
    } catch {
      allowedNextStatuses = undefined;
    }
    return {
      code: session.code,
      title: session.title,
      status: session.status,
      ...(allowedNextStatuses ? { allowedNextStatuses } : {}),
    };
  }

  private getNonSkillAcpCommands(): readonly HarnessSlashCommand[] {
    return filterNonSkillAcpCommands(this.acpCommands, this.workspaceSnapshot?.skills);
  }

  private buildCompletionSources(
    options?: {
      readonly scope?: 'main' | 'inbox';
      readonly cwd?: string;
      readonly activeWorkSession?: WorkSession;
      readonly inboxSelectedHandoff?: PendingQuickDispositionSource;
    },
    preloadedRows?: readonly BoardSessionRow[],
  ) {
    const sessionRows = preloadedRows ?? this.getSessionRows();
    const archivedRows = this.getArchivedSessionRows();
    const runningSessionIds = new Set(
      this.app.workSessionRunner.listRunningViews().map((v) => v.workSessionId),
    );
    const sessionTasks = this.activeWorkSession
      ? this.app.sessionTasks.listTasks(this.activeWorkSession.id)
      : [];
    const pendingQuickDispositions = this.buildPendingQuickDispositions();
    const scopedSession =
      options?.scope === 'inbox' ? options.activeWorkSession : this.activeWorkSession;
    const activeSessionContext = this.buildActiveWorkSessionCompletionContext(scopedSession);
    return {
      cwd: options?.cwd ?? this.currentCwd(),
      ...(options?.scope ? { scope: options.scope } : {}),
      activeMode: this.currentAgentMode(),
      ...(activeSessionContext ? { activeWorkSession: activeSessionContext } : {}),
      promptTemplates: this.workspaceSnapshot?.promptTemplates ?? [],
      quickPrompts: this.app.quickPrompts.list(),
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
          summary: p.label ? `${p.label} · ${formatAgentPresetSpec(p)}` : formatAgentPresetSpec(p),
          ...(activePreset?.id === p.id ? { active: true } : {}),
        }));
      })(),
      domainSlugs: this.app.domains.list().map((d) => d.slug),
      sessionCodes: sessionRows.map((r) => r.session.code),
      workSessions: sessionRows.map((r) => ({
        id: r.session.id,
        code: r.session.code,
        title: r.session.title,
        goal: r.session.goal,
        status: r.session.status,
        style: r.session.policy.style,
        isActive: this.activeWorkSession?.id === r.session.id,
        isRunningBg: runningSessionIds.has(r.session.id),
      })),
      archivedWorkSessions: archivedRows.map((r) => ({
        id: r.session.id,
        code: r.session.code,
        title: r.session.title,
        goal: r.session.goal,
        status: r.session.status,
        style: r.session.policy.style,
        isArchived: true,
      })),
      pendingQuickDispositions,
      ...(options?.inboxSelectedHandoff
        ? { inboxSelectedHandoff: options.inboxSelectedHandoff }
        : {}),
      taskKeys: sessionTasks.map((t) => t.key ?? t.id),
      providerIds: this.app.agents.listProviders().map((p) => p.id),
      acpAgentIds: Object.keys(this.app.agents.getHarnixSettings().acp.agents),
    };
  }

  private buildInboxCompletionSources(selectedHandoff?: SessionHandoffView) {
    const targetSession = selectedHandoff
      ? this.app.store.getWorkSessionById(selectedHandoff.workSessionId)
      : undefined;
    const inboxSelectedHandoff: PendingQuickDispositionSource | undefined = selectedHandoff
      ? {
          handoffId: selectedHandoff.id,
          sessionCode: selectedHandoff.sessionCode,
          sessionTitle: selectedHandoff.sessionTitle,
          actions: resolveEffectiveQuickActions(selectedHandoff, {
            includeDonePostCompletionActions:
              this.app.postCompletion.getConfig().showDoneQuickActions,
            hasPendingApproval: this.hasPendingApprovalOrWaitingTask(selectedHandoff.workSessionId),
          }),
        }
      : undefined;
    return this.buildCompletionSources({
      scope: 'inbox',
      cwd: targetSession?.cwd ?? this.currentCwd(),
      ...(targetSession ? { activeWorkSession: targetSession } : {}),
      ...(inboxSelectedHandoff ? { inboxSelectedHandoff } : {}),
    });
  }

  private currentApprovalSourceMeta(): ApprovalSourceMeta | undefined {
    if (this.activeWorkSession) {
      const workerSessionId = this.attachedTask?.workerSessionId;
      return {
        workSessionId: this.activeWorkSession.id,
        sessionCode: this.activeWorkSession.code,
        sessionTitle: this.activeWorkSession.title,
        sessionId: workerSessionId ?? this.activeWorkSession.transcriptSessionId,
        sessionKind: workerSessionId ? 'task_worker' : 'work',
      };
    }
    return {
      sessionId: this.mainSession.id,
      sessionKind: this.mainSession.kind,
      sessionTitle: this.mainSession.title,
    };
  }

  private mapWorkSessionsToBoardRows(
    sessions: readonly WorkSession[],
    preloadedSessionUsageMap?: ReadonlyMap<string, TokenUsageStats>,
    preloadedRawTaskUsageById?: Readonly<Record<string, TokenUsageStats>>,
    targetTaskTokenMap?: Map<string, TokenUsageStats>,
  ): BoardSessionRow[] {
    const tokenUsageMap =
      preloadedSessionUsageMap ??
      this.app.workSessions.getWorkSessionsTokenUsageMap(sessions.map((s) => s.id));
    const rawByTaskId: Readonly<Record<string, TokenUsageStats>> =
      preloadedRawTaskUsageById ??
      (() => {
        const fetched = this.app.workSessions.getTaskTokenUsageMapByWorkSessions(
          sessions.map((s) => s.id),
        );
        const rec: Record<string, TokenUsageStats> = {};
        for (const [taskId, stats] of fetched.entries()) {
          rec[taskId] = stats;
        }
        return rec;
      })();
    const taskTokenTarget = targetTaskTokenMap ?? new Map<string, TokenUsageStats>();
    const rows = sessions.map((session) => {
      const taskTree = this.app.sessionTasks.getTree('work_session', session.id);
      const hasWaitingApprovalTask = taskTree.flat.some((t) => isTaskWaitingUserApproval(t));
      const latestCheckpoint = this.app.checkpoints.getLatest(session.id);
      const plan =
        session.activePlanVersion !== null
          ? this.app.store.getSessionPlan(session.id, session.activePlanVersion)
          : undefined;
      const hasApprovedPlan = plan?.status === 'approved';
      const hasPendingDraftPlan = plan?.status === 'draft';
      const shapeFlags = this.computeShapeAlignmentFlags(session);
      const isShapeAlignmentPending =
        shapeFlags.isShapeFirstTurn || shapeFlags.isShapeAwaitingConfirm;
      const tokenUsage = tokenUsageMap.get(session.id);
      if (taskTree.flat.length > 0 && tokenUsage && tokenUsage.totalTokens > 0) {
        const scopedByTaskId: Record<string, TokenUsageStats> = {};
        for (const task of taskTree.flat) {
          const stats = rawByTaskId[task.id];
          if (stats && stats.totalTokens > 0) {
            scopedByTaskId[task.id] = stats;
          }
        }
        this.rollUpTaskTokenUsage(taskTree.roots, scopedByTaskId, taskTokenTarget);
      }
      return {
        session,
        completedTasks: taskTree.summary.done,
        totalTasks: taskTree.summary.total,
        ...(taskTree.summary.skipped > 0 ? { skippedTasks: taskTree.summary.skipped } : {}),
        ...(taskTree.roots.length > 0 ? { taskTree: taskTree.roots } : {}),
        ...(latestCheckpoint ? { latestCheckpoint } : {}),
        ...(hasWaitingApprovalTask ? { hasWaitingApprovalTask: true } : {}),
        ...(hasApprovedPlan ? { hasApprovedPlan: true } : {}),
        ...(hasPendingDraftPlan ? { hasPendingDraftPlan: true } : {}),
        ...(isShapeAlignmentPending ? { isShapeAlignmentPending: true } : {}),
        ...(tokenUsage && tokenUsage.totalTokens > 0 ? { tokenUsage } : {}),
        isActive: this.activeWorkSession?.id === session.id,
      };
    });
    if (!targetTaskTokenMap) {
      this.cachedTaskTokenUsageById = taskTokenTarget;
    }
    return rows;
  }

  private compactSidebarRoleDetail(
    roleId: string,
    bindingLabel?: string,
  ): { readonly label: string; readonly detail?: string } {
    if (roleId === 'council' && bindingLabel) {
      const presetMatch = /^council:([^\s(]+)/u.exec(bindingLabel);
      const seatsMatch = /\((\d+\s*seats?)/u.exec(bindingLabel);
      const preset = presetMatch?.[1]?.trim();
      const label = preset && preset !== 'default' ? `@council:${preset}` : '@council';
      return { label, ...(seatsMatch?.[1] ? { detail: seatsMatch[1] } : {}) };
    }
    const cleaned = bindingLabel
      ?.replace(/\s*\[[^\]]+\]\s*$/u, '')
      .replace(/\s*·\s*think:\S+/u, '')
      .replace(/^(?:acp|native|pi):/u, '')
      .trim();
    return {
      label: `@${roleId}`,
      ...(cleaned ? { detail: cleaned } : {}),
    };
  }

  private buildLiveSessionMetaMap(
    sessionRows?: readonly BoardSessionRow[],
    options?: { readonly cachedOnly?: boolean },
  ): ReadonlyMap<string, SessionSidebarLiveMeta> {
    const pendingApprovalSessionIds = new Set<string>();
    if (this.activeApprovalEntry?.workSessionId) {
      pendingApprovalSessionIds.add(this.activeApprovalEntry.workSessionId);
    }
    for (const entry of this.approvalQueue) {
      if (entry.workSessionId) pendingApprovalSessionIds.add(entry.workSessionId);
    }

    const taskApprovalSessionIds = new Set<string>();
    if (sessionRows) {
      for (const row of sessionRows) {
        if (row.hasWaitingApprovalTask) {
          taskApprovalSessionIds.add(row.session.id);
        }
      }
    }

    const liveBySessionId = new Map<string, SessionSidebarLiveMeta>();
    const runningViewByWsId = new Map<string, WorkSessionLiveView>();
    for (const view of this.app.workSessionRunner.listRunningViews()) {
      runningViewByWsId.set(view.workSessionId, view);
      const stuckReason = view.suspectedStuck
        ? (view.healthAssessment?.reason ?? view.lastLiveness?.message ?? view.stream.livenessNote)
        : undefined;
      liveBySessionId.set(view.workSessionId, {
        startedAt: view.startedAt,
        ...(view.activeToolName ? { activeToolName: view.activeToolName } : {}),
        waitingApproval:
          view.waitingApproval ||
          pendingApprovalSessionIds.has(view.workSessionId) ||
          taskApprovalSessionIds.has(view.workSessionId),
        ...(view.suspectedStuck ? { suspectedStuck: true } : {}),
        ...(stuckReason ? { stuckReason } : {}),
        ...(view.stream.livenessNote ? { livenessNote: view.stream.livenessNote } : {}),
        queuedCount: view.queuedFollowUps.length,
      });
    }

    let fgRunningWsId: string | undefined;
    if (this.busy && this.activeWorkSession && !liveBySessionId.has(this.activeWorkSession.id)) {
      fgRunningWsId = this.activeWorkSession.id;
      const fgWaitingApproval =
        pendingApprovalSessionIds.has(this.activeWorkSession.id) ||
        (this.activeApprovalEntry !== undefined && !this.activeApprovalEntry.workSessionId) ||
        taskApprovalSessionIds.has(this.activeWorkSession.id);
      const fgStreamingItem = [...this.feed.getItems()]
        .reverse()
        .find(
          (item): item is AssistantFeedItem =>
            item.kind === 'assistant' && !item.liveSource && item.status === 'streaming',
        );
      liveBySessionId.set(this.activeWorkSession.id, {
        startedAt: this.busyStartedAt ?? Date.now(),
        ...(this.busyLabel ? { activeToolName: this.busyLabel } : {}),
        waitingApproval: fgWaitingApproval,
        ...(fgStreamingItem?.suspectedStuck ? { suspectedStuck: true } : {}),
        ...(fgStreamingItem?.suspectedStuck && fgStreamingItem.livenessNote
          ? { stuckReason: fgStreamingItem.livenessNote }
          : {}),
        ...(fgStreamingItem?.livenessNote ? { livenessNote: fgStreamingItem.livenessNote } : {}),
        queuedCount: this.queuedInputs.length,
      });
    }

    for (const wsId of pendingApprovalSessionIds) {
      if (!liveBySessionId.has(wsId)) {
        liveBySessionId.set(wsId, {
          startedAt: Date.now(),
          waitingApproval: true,
          queuedCount: 0,
        });
      }
    }

    // Annotate sessions with ALL active working roles:
    // (1) running specialist/council delegations (SQL-filtered by status='running', zero N+1)
    // (2) active code reviews (in-memory ReviewService tracker)
    // (3) running/waiting Layer 3 SessionTask workers with roleId
    // (4) in-flight orch_* role tool calls in live stream (zero-latency fallback, incl. call_mcp_tool)
    // (5) Layer 2 primary WorkSession role (@sage / @orchestrator) when actively running without a sub-role
    const activeRolesByWs = new Map<string, SidebarActiveRoleEntry[]>();
    const appendRoleEntry = (wsId: string, entry: SidebarActiveRoleEntry): void => {
      const list = activeRolesByWs.get(wsId) ?? [];
      list.push(entry);
      activeRolesByWs.set(wsId, list);
    };

    for (const dlg of this.getRunningDelegations(
      options?.cachedOnly ? { cachedOnly: true } : undefined,
    )) {
      if (!dlg.workSessionId) continue;
      const parsed = dlg.startedAt ? Date.parse(dlg.startedAt) : Number.NaN;
      const { label, detail } = this.compactSidebarRoleDetail(dlg.roleId, dlg.bindingLabel);
      appendRoleEntry(dlg.workSessionId, {
        roleId: dlg.roleId,
        label,
        ...(detail ? { detail } : {}),
        startedAt: Number.isFinite(parsed) ? parsed : Date.now(),
        source: 'delegation',
      });
    }

    for (const rev of this.app.review.listActiveReviews({ domainId: this.domain.id })) {
      if (!rev.workSessionId) continue;
      const { label, detail } = this.compactSidebarRoleDetail(rev.roleId, rev.bindingLabel);
      appendRoleEntry(rev.workSessionId, {
        roleId: rev.roleId,
        label,
        ...(detail ? { detail } : {}),
        startedAt: rev.startedAt,
        source: 'review',
      });
    }

    const effectiveRows = sessionRows ?? this.cachedSessionRows;
    const runningTasksByWs = new Map<string, Map<string, SidebarRunningTaskMeta>>();
    for (const row of effectiveRows) {
      if (!row.taskTree || row.taskTree.length === 0) continue;
      const visitTasks = (nodes: readonly SessionTaskTreeNode[]): void => {
        for (const node of nodes) {
          if (isTaskActivelyExecuting(node)) {
            const liveTaskMeta = this.runningTaskMetaById.get(node.id);
            const trackedStart = liveTaskMeta?.startedAt ?? this.runningSinceByTaskKey.get(node.id);
            const parsedUpdated = Date.parse(node.updatedAt);
            const startedAt =
              trackedStart ?? (Number.isFinite(parsedUpdated) ? parsedUpdated : Date.now());
            const resolvedRoleId = liveTaskMeta?.roleId ?? node.roleId;
            const resolvedRoleLabel =
              liveTaskMeta?.roleLabel ?? (resolvedRoleId ? `@${resolvedRoleId}` : undefined);
            const wsTaskMap = runningTasksByWs.get(row.session.id) ?? new Map();
            wsTaskMap.set(node.id, {
              ...(resolvedRoleId ? { roleId: resolvedRoleId } : {}),
              ...(resolvedRoleLabel ? { roleLabel: resolvedRoleLabel } : {}),
              ...(liveTaskMeta?.agentLabel ? { agentLabel: liveTaskMeta.agentLabel } : {}),
              startedAt,
              ...(liveTaskMeta?.activeTool ? { activeTool: liveTaskMeta.activeTool } : {}),
            });
            runningTasksByWs.set(row.session.id, wsTaskMap);

            if (resolvedRoleId || resolvedRoleLabel) {
              const roleId = resolvedRoleId ?? resolvedRoleLabel!.replace(/^@/u, '');
              const label = resolvedRoleLabel ?? `@${roleId}`;
              const detail = node.key ? node.key : node.title.slice(0, 18);
              appendRoleEntry(row.session.id, {
                roleId,
                label,
                ...(detail ? { detail } : {}),
                startedAt,
                source: 'task',
              });
            }
          }
          if (node.children.length > 0) visitTasks(node.children);
        }
      };
      visitTasks(row.taskTree);
    }

    // Zero-latency fallback from live stream tool calls (covers brief window before DB/review entry)
    const appendToolFallbackRoles = (
      wsId: string,
      tools: readonly {
        readonly name: string;
        readonly input?: unknown;
        readonly status: string;
        readonly startedAt: number;
      }[],
    ): void => {
      for (const tool of tools) {
        if (tool.status !== 'running') continue;
        const inferred = extractSidebarRoleFromToolCall(tool.name, tool.input);
        if (!inferred) continue;
        const existingEntries = activeRolesByWs.get(wsId) ?? [];
        if (
          existingEntries.some(
            (e) =>
              e.roleId === inferred.roleId &&
              (e.source === 'delegation' || e.source === 'review' || e.source === 'tool'),
          )
        ) {
          continue;
        }
        appendRoleEntry(wsId, {
          roleId: inferred.roleId,
          label: inferred.label,
          startedAt: tool.startedAt,
          source: 'tool',
        });
      }
    };

    for (const view of runningViewByWsId.values()) {
      appendToolFallbackRoles(view.workSessionId, view.stream.tools);
    }
    if (this.busy && this.activeWorkSession) {
      const fgStreamingItem = [...this.feed.getItems()]
        .reverse()
        .find(
          (item): item is AssistantFeedItem =>
            item.kind === 'assistant' && !item.liveSource && item.status === 'streaming',
        );
      if (fgStreamingItem) {
        appendToolFallbackRoles(this.activeWorkSession.id, fgStreamingItem.tools);
      }
    }

    // Layer 2 primary WorkSession role fallback when actively running without an active Layer 3 sub-role
    const sessionById = new Map<string, WorkSession>();
    for (const row of effectiveRows) {
      sessionById.set(row.session.id, row.session);
    }
    if (this.activeWorkSession && !sessionById.has(this.activeWorkSession.id)) {
      sessionById.set(this.activeWorkSession.id, this.activeWorkSession);
    }
    const appendPrimarySessionRoleFallback = (wsId: string, rawAgentLabel?: string): void => {
      if ((activeRolesByWs.get(wsId)?.length ?? 0) > 0) return;
      const ws = sessionById.get(wsId);
      const roleId = ws?.policy.style === 'orchestrator' ? 'orchestrator' : 'sage';
      const usableAgentLabel =
        rawAgentLabel && rawAgentLabel.trim().length > 0 && rawAgentLabel.trim() !== 'workers'
          ? rawAgentLabel
          : undefined;
      const { label, detail: modelDetail } = this.compactSidebarRoleDetail(
        roleId,
        usableAgentLabel,
      );
      const activeStepId = ws?.workflowSteps
        ?.find((step) => step.status === 'in_progress')
        ?.id.trim();
      const detailParts = [activeStepId, modelDetail].filter(
        (part): part is string => Boolean(part && part.length > 0),
      );
      const detail = detailParts.length > 0 ? detailParts.join(' · ') : undefined;
      appendRoleEntry(wsId, {
        roleId,
        label,
        ...(detail ? { detail } : {}),
        source: 'session',
      });
    };
    for (const [wsId, view] of runningViewByWsId.entries()) {
      appendPrimarySessionRoleFallback(wsId, view.stream.agentLabel);
    }
    if (fgRunningWsId) {
      appendPrimarySessionRoleFallback(
        fgRunningWsId,
        options?.cachedOnly
          ? this.cachedActiveBindingSnapshot?.info.label
          : this.resolveActiveAgentLabel(),
      );
    }

    for (const [wsId, entries] of activeRolesByWs.entries()) {
      const primary = entries[0]!;
      const primaryLabel = primary.label ?? `@${primary.roleId}`;
      const roleLabel =
        entries.length > 1 ? `${primaryLabel}+${entries.length - 1}` : primaryLabel;
      const runningTasks = runningTasksByWs.get(wsId);
      const existing = liveBySessionId.get(wsId);
      if (existing) {
        liveBySessionId.set(wsId, {
          ...existing,
          activeRoleLabel: roleLabel,
          activeRoles: entries,
          ...(runningTasks && runningTasks.size > 0 ? { runningTasksById: runningTasks } : {}),
        });
      } else {
        liveBySessionId.set(wsId, {
          startedAt: primary.startedAt ?? Date.now(),
          activeRoleLabel: roleLabel,
          activeRoles: entries,
          ...(runningTasks && runningTasks.size > 0 ? { runningTasksById: runningTasks } : {}),
          waitingApproval: pendingApprovalSessionIds.has(wsId) || taskApprovalSessionIds.has(wsId),
          queuedCount: 0,
        });
      }
    }

    for (const [wsId, runningTasks] of runningTasksByWs.entries()) {
      if (runningTasks.size === 0) continue;
      const existing = liveBySessionId.get(wsId);
      if (existing) {
        if (!existing.runningTasksById) {
          liveBySessionId.set(wsId, { ...existing, runningTasksById: runningTasks });
        }
      } else {
        const firstTask = runningTasks.values().next().value;
        liveBySessionId.set(wsId, {
          startedAt: firstTask?.startedAt ?? Date.now(),
          runningTasksById: runningTasks,
          waitingApproval: pendingApprovalSessionIds.has(wsId) || taskApprovalSessionIds.has(wsId),
          queuedCount: 0,
        });
      }
    }

    return liveBySessionId;
  }

  private buildMainSidebarMeta(options?: { readonly cachedOnly?: boolean }): MainSidebarMeta {
    const live = this.app.mainRunner.getLiveView(this.domain.id);
    const mainQueuedCount =
      (live?.queuedInputs.length ?? 0) +
      (!this.activeWorkSession && !this.attachedTask ? this.queuedInputs.length : 0);
    const mainActiveRoles: SidebarActiveRoleEntry[] = [];
    for (const dlg of this.getRunningDelegations(
      options?.cachedOnly ? { cachedOnly: true } : undefined,
    )) {
      if (dlg.workSessionId) continue;
      if (dlg.parentSessionId && dlg.parentSessionId !== this.mainSession.id) continue;
      if (mainActiveRoles.length >= 20) break;
      const parsed = dlg.startedAt ? Date.parse(dlg.startedAt) : Number.NaN;
      const { label, detail } = this.compactSidebarRoleDetail(dlg.roleId, dlg.bindingLabel);
      mainActiveRoles.push({
        roleId: dlg.roleId,
        label,
        ...(detail ? { detail } : {}),
        startedAt: Number.isFinite(parsed) ? parsed : Date.now(),
        source: 'delegation',
      });
    }
    for (const rev of this.app.review.listActiveReviews({ domainId: this.domain.id })) {
      if (rev.workSessionId) continue;
      if (rev.parentSessionId && rev.parentSessionId !== this.mainSession.id) continue;
      const { label, detail } = this.compactSidebarRoleDetail(rev.roleId, rev.bindingLabel);
      mainActiveRoles.push({
        roleId: rev.roleId,
        label,
        ...(detail ? { detail } : {}),
        startedAt: rev.startedAt,
        source: 'review',
      });
    }
    if (live) {
      for (const tool of live.stream.tools) {
        if (tool.status !== 'running') continue;
        const inferred = extractSidebarRoleFromToolCall(tool.name, tool.input);
        if (!inferred) continue;
        if (
          mainActiveRoles.some(
            (e) =>
              e.roleId === inferred.roleId &&
              (e.source === 'delegation' || e.source === 'review' || e.source === 'tool'),
          )
        ) {
          continue;
        }
        mainActiveRoles.push({
          roleId: inferred.roleId,
          label: inferred.label,
          startedAt: tool.startedAt,
          source: 'tool',
        });
      }
    }
    const mainActiveRoleLabel =
      mainActiveRoles.length > 0
        ? mainActiveRoles.length > 1
          ? `${mainActiveRoles[0]!.label ?? `@${mainActiveRoles[0]!.roleId}`}+${mainActiveRoles.length - 1}`
          : (mainActiveRoles[0]!.label ?? `@${mainActiveRoles[0]!.roleId}`)
        : undefined;
    return {
      running: Boolean(live),
      ...(live ? { startedAt: live.startedAt } : {}),
      ...(live ? { readonlyToolCount: live.readonlyToolCount } : {}),
      ...(live ? { maxReadonlySteps: live.maxReadonlySteps } : {}),
      ...(mainQueuedCount > 0 ? { queuedCount: mainQueuedCount } : {}),
      ...(mainActiveRoleLabel ? { activeRoleLabel: mainActiveRoleLabel } : {}),
      ...(mainActiveRoles.length > 0 ? { activeRoles: mainActiveRoles } : {}),
      ...(this.cachedMainTaskTree.length > 0 ? { taskTree: this.cachedMainTaskTree } : {}),
      isActive: !this.activeWorkSession && !this.attachedTask,
    };
  }

  private buildTaskSidebarState(
    sessionRows: readonly BoardSessionRow[] = this.getSessionRows(),
    liveByWorkSessionId?: ReadonlyMap<string, SessionSidebarLiveMeta>,
    pendingHandoffs: readonly SessionHandoffView[] = this.getPendingHandoffs(),
    options?: { readonly cachedOnly?: boolean },
  ): TaskSidebarState {
    const effectiveLiveByWorkSessionId =
      liveByWorkSessionId ?? this.buildLiveSessionMetaMap(sessionRows, options);
    const pendingHandoffByWorkSessionId = new Map<string, SessionHandoffView>(
      pendingHandoffs.map((h) => [h.workSessionId, h]),
    );
    if (!options?.cachedOnly && sessionRows.length > 0) {
      this.warmSessionDurationCache(sessionRows.map((row) => row.session.id));
    }
    const nowMs = Date.now();
    const durationByWorkSessionId = new Map<string, SessionSidebarDurationMeta>();
    for (const row of sessionRows) {
      const wsId = row.session.id;
      const liveMeta = effectiveLiveByWorkSessionId.get(wsId);
      const resolved = this.resolveWorkSessionTotalDuration(wsId, liveMeta, false, {
        cachedOnly: true,
        nowMs,
      });
      if (resolved.totalDurationMs !== undefined || resolved.isLive || liveMeta !== undefined) {
        durationByWorkSessionId.set(wsId, {
          totalDurationMs: resolved.totalDurationMs ?? 0,
          isLive: resolved.isLive,
        });
      }
    }
    const liveSessions = this.withLiveSessionTokenUsage(sessionRows, effectiveLiveByWorkSessionId);
    const taskTokenUsageById = this.buildMergedTaskTokenUsageMap(
      liveSessions,
      effectiveLiveByWorkSessionId,
      options,
    );
    const mainTokenUsage = this.resolveMainSessionTokenUsage(
      this.mainSession.id,
      false,
      options,
    );
    return {
      domainSlug: this.domain.slug,
      main: this.buildMainSidebarMeta(options),
      sessions: liveSessions,
      ...(this.activeWorkSession ? { activeWorkSessionId: this.activeWorkSession.id } : {}),
      ...(this.attachedTask?.key ? { attachedTaskKey: this.attachedTask.key } : {}),
      totalPendingNoticeCount: pendingHandoffs.length,
      currentPermissionMode: this.permissionMode,
      busy: this.busy,
      liveByWorkSessionId: effectiveLiveByWorkSessionId,
      durationByWorkSessionId,
      pendingHandoffByWorkSessionId,
      ...(taskTokenUsageById.size > 0 ? { taskTokenUsageById } : {}),
      ...(mainTokenUsage.totalTokens > 0 ? { mainTokenUsage } : {}),
      spinnerTick: this.spinnerTick,
    };
  }

  private buildStatusLineState(
    sessionRows: readonly BoardSessionRow[] = this.getSessionRows(),
    pendingHandoffs: readonly SessionHandoffView[] = this.getPendingHandoffs(),
    options?: { readonly cachedOnly?: boolean },
  ): StatusLineState {
    const openSessionCount = sessionRows.filter(
      (r) => r.session.status !== 'done' && r.session.status !== 'cancelled',
    ).length;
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
      sidebarSearchActive: this.sidebarFocused && this.taskSidebar.isSearchActive(),
      sidebarFiltered: this.taskSidebar.hasSearchQuery(),
      hasActiveWorkSession: Boolean(this.activeWorkSession),
      openSessionCount,
      totalSessionCount: sessionRows.length,
      busy: this.busy,
      mainRunning: this.app.mainRunner.isRunning(this.domain.id),
      backgroundRunningCount: this.app.workSessionRunner.getRunningCount(),
      pendingApprovalCount: this.getPendingApprovalCount(),
      suspectedStuckCount:
        this.app.workSessionRunner.listRunningViews().filter((v) => v.suspectedStuck).length +
        (fgSuspectedStuck ? 1 : 0),
      pendingHandoffCount: pendingHandoffs.length,
      pendingHandoffHasAlert: pendingHandoffs.some(
        (h) => h.outcome === 'failed' || h.outcome === 'blocked',
      ),
      ...(this.activeWorkSession
        ? {
            activeSessionHandoffCount: this.getCachedActiveSessionHandoffCount(
              this.activeWorkSession.id,
              options?.cachedOnly ? { cachedOnly: true } : undefined,
            ),
          }
        : {}),
      ...(this.copyNoticeText ? { copyNotice: this.copyNoticeText } : {}),
    };
  }

  private findLiveApprovalEntryByWorkSessionId(
    workSessionId: string,
  ): PendingApprovalEntry | undefined {
    if (
      this.activeApprovalEntry &&
      !this.activeApprovalEntry.settled &&
      !this.activeApprovalEntry.expired &&
      this.activeApprovalEntry.workSessionId === workSessionId
    ) {
      return this.activeApprovalEntry;
    }
    return this.approvalQueue.find(
      (e) => !e.settled && !e.expired && e.workSessionId === workSessionId,
    );
  }

  private findLiveApprovalEntryByRequestId(requestId: string): PendingApprovalEntry | undefined {
    if (this.activeApprovalEntry?.request.requestId === requestId) {
      return this.activeApprovalEntry;
    }
    return this.approvalQueue.find((e) => e.request.requestId === requestId);
  }

  private hasPendingApprovalOrWaitingTask(workSessionId: string): boolean {
    if (this.findLiveApprovalEntryByWorkSessionId(workSessionId)) {
      return true;
    }
    const tasks = this.app.store.listSessionTasks('work_session', workSessionId);
    return tasks.some((task) => isTaskWaitingUserApproval(task));
  }

  private buildInboxPendingApprovalInfo(
    workSessionId: string,
    wsCwd?: string,
    tasks?: readonly SessionTask[],
  ): InboxPendingApprovalInfo | undefined {
    const liveEntry = this.findLiveApprovalEntryByWorkSessionId(workSessionId);
    if (liveEntry) {
      const danger = assessDangerousAction(
        liveEntry.request,
        wsCwd ? { cwd: wsCwd } : undefined,
      );
      const dangerCategory =
        danger?.category ?? parseDangerousCategoryFromKind(liveEntry.inferredKind);
      const dangerReason = danger?.reasonKey;
      const targetSummary = this.formatApprovalRedactedTarget(liveEntry.request);
      const matchedTask =
        tasks?.find(
          (task) =>
            isTaskWaitingUserApproval(task) &&
            (!liveEntry.sessionId || task.workerSessionId === liveEntry.sessionId),
        ) ?? tasks?.find((task) => isTaskWaitingUserApproval(task));
      const taskKey = matchedTask ? (matchedTask.key ?? matchedTask.id) : undefined;
      return {
        requestId: liveEntry.request.requestId,
        toolName: liveEntry.request.toolName,
        ...(dangerCategory ? { dangerCategory } : {}),
        ...(dangerReason ? { dangerReason } : {}),
        targetSummary,
        ...(taskKey ? { taskKey } : {}),
        ...(liveEntry.expiresAtMs !== undefined ? { expiresAtMs: liveEntry.expiresAtMs } : {}),
        isLive: true,
      };
    }

    const waitingTask = tasks?.find((task) => isTaskWaitingUserApproval(task));
    if (waitingTask) {
      const targetSummary =
        waitingTask.summary?.replace(/\s+/gu, ' ').trim().slice(0, 120) || waitingTask.title;
      return {
        requestId: waitingTask.id,
        toolName: 'worker_task',
        targetSummary,
        taskKey: waitingTask.key ?? waitingTask.id,
        isLive: false,
      };
    }

    return undefined;
  }

  private buildInboxData(): TaskInboxData {
    const handoffs = this.getPendingHandoffs(true);
    const liveBySessionId = this.buildLiveSessionMetaMap();
    const fullReplyByWorkSessionId = new Map<string, string>();
    const contextMarkdownByWorkSessionId = new Map<string, string>();
    const pendingApprovalByWorkSessionId = new Map<string, InboxPendingApprovalInfo>();
    for (const h of handoffs) {
      if (fullReplyByWorkSessionId.has(h.workSessionId)) continue;
      const ws = this.app.store.getWorkSessionById(h.workSessionId);
      if (!ws) {
        const liveOnlyApproval = this.buildInboxPendingApprovalInfo(h.workSessionId);
        if (liveOnlyApproval) {
          pendingApprovalByWorkSessionId.set(h.workSessionId, liveOnlyApproval);
        }
        continue;
      }
      const messages = this.app.store.listMessages(ws.transcriptSessionId);
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i]!;
        if (m.role === 'assistant' && m.content.trim()) {
          fullReplyByWorkSessionId.set(h.workSessionId, m.content.trim());
          break;
        }
      }

      const checkpoint = this.app.store.getLatestSessionCheckpoint(ws.id);
      const tasks = this.app.store.listSessionTasks('work_session', ws.id);
      const pendingApproval = this.buildInboxPendingApprovalInfo(ws.id, ws.cwd, tasks);
      if (pendingApproval) {
        pendingApprovalByWorkSessionId.set(ws.id, pendingApproval);
      }
      const totalDurationMs = this.app.workSessions.getWorkSessionTotalDurationMs(
        ws.id,
        this.collectWorkSessionActiveStartTimes(ws.id, liveBySessionId.get(ws.id)),
      );
      const tokenSummary = this.resolveWorkSessionTokenUsage(
        ws.id,
        liveBySessionId.get(ws.id),
        true,
      ).summary;
      const tokenBreakdown =
        tokenSummary.tasks.totalTokens > 0 || tokenSummary.delegations.totalTokens > 0
          ? formatWorkSessionUsageBreakdown(tokenSummary)
          : '';
      const ctxParts: string[] = [
        t('tui.app.ctxHeadingOverview'),
        t('tui.app.ctxCodeStatus', {
          code: ws.code,
          status: ws.status,
          tier: ws.policy.style,
          policy: formatWorkSessionPolicyCompact(ws.policy),
        }),
        ...(totalDurationMs > 0
          ? [t('tui.app.ctxDuration', { dur: formatDurationMs(totalDurationMs) })]
          : []),
        ...(tokenSummary.total.totalTokens > 0
          ? [
              t('tui.app.ctxTokens', {
                tokens: formatTokenUsageDetailed(tokenSummary.total),
              }),
            ]
          : []),
        ...(tokenBreakdown
          ? [t('tui.app.ctxTokenBreakdown', { breakdown: tokenBreakdown })]
          : []),
        t('tui.app.ctxDir', { cwd: ws.cwd }),
        t('tui.app.ctxGoal', { goal: ws.goal.replace(/\s+/gu, ' ').trim().slice(0, 320) }),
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
      const cleanHandoffArtifacts = sanitizeArtifacts(h.artifacts);
      if (cleanHandoffArtifacts.length > 0) {
        ctxParts.push(
          t('tui.app.ctxArtifacts', {
            artifacts: cleanHandoffArtifacts.slice(0, 10).map((a) => `\`${a}\``).join(', '),
          }),
        );
      }
      if (tasks.length > 0) {
        ctxParts.push(
          '',
          t('tui.app.ctxSubtasks', { count: tasks.length }),
          ...tasks.slice(0, 8).map((taskItem) => {
            const detail = taskItem.error
              ? t('tui.app.ctxSubtaskFailed', { error: taskItem.error.slice(0, 120) })
              : taskItem.summary
                ? taskItem.summary.replace(/\s+/gu, ' ').trim().slice(0, 140)
                : taskItem.status;
            return `- **${taskItem.key ?? taskItem.id}** [${taskItem.status}] ${taskItem.title} — ${detail}`;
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
      contextMarkdownByWorkSessionId.set(h.workSessionId, ctxParts.join('\n'));
    }
    return {
      domainSlug: this.domain.slug,
      handoffs,
      busy: this.busy,
      fullReplyByWorkSessionId,
      contextMarkdownByWorkSessionId,
      pendingApprovalByWorkSessionId,
      hasPendingShellContext: Boolean(this.pendingShellContext),
      showDonePostCompletionActions: this.app.postCompletion.getConfig().showDoneQuickActions,
    };
  }

  /**
   * Zero-SQLite fast UI redraw used by 50ms throttled streaming deltas and spinner ticks.
   * Reads strictly from cached session/inbox snapshots and in-memory live runner views,
   * preserving completed historical MessageFeed markdown & line render caches.
   */
  private renderLiveTick(): void {
    if (this.closed || this.app.isClosed()) return;
    const sessionRows = this.cachedSessionRows;
    const pendingHandoffs = this.cachedPendingHandoffs;
    const liveBySessionId = this.buildLiveSessionMetaMap(sessionRows, { cachedOnly: true });
    if (this.feed.hasActiveStreamingItem()) {
      this.feed.invalidateStreamingOnly();
    }
    this.missionStrip.update(
      this.buildMissionStripState(liveBySessionId, { cachedOnly: true }),
    );
    this.composer.setStatus(this.buildComposerStatus(liveBySessionId, { cachedOnly: true }));
    this.taskSidebar.update(
      this.buildTaskSidebarState(sessionRows, liveBySessionId, pendingHandoffs, {
        cachedOnly: true,
      }),
    );
    this.statusLine.update(
      this.buildStatusLineState(sessionRows, pendingHandoffs, { cachedOnly: true }),
    );
    if (this.activeBoardOverlay) {
      this.activeBoardOverlay.updateData(
        this.buildBoardData(sessionRows, liveBySessionId, { cachedOnly: true }),
      );
    }
    this.tui.requestRender();
  }

  private scheduleStreamRedraw(): void {
    if (this.closed || this.streamRedrawTimer) return;
    this.streamRedrawTimer = setTimeout(() => {
      this.streamRedrawTimer = undefined;
      this.renderLiveTick();
    }, STREAM_REDRAW_THROTTLE_MS);
    this.streamRedrawTimer.unref?.();
  }

  refreshUi(options?: {
    readonly dirtySessions?: boolean;
    readonly dirtyInbox?: boolean;
    readonly dirtyCompletions?: boolean;
  }): void {
    if (this.closed || this.app.isClosed()) return;
    if ((options?.dirtySessions ?? true) || this.sessionsDirty) {
      this.sessionsDirty = true;
      this.delegationsDirty = true;
    }
    if ((options?.dirtyInbox ?? true) || this.inboxDirty) {
      this.inboxDirty = true;
      this.activeSessionHandoffCountDirty = true;
    }
    if (options?.dirtyCompletions ?? true) this.completionsDirty = true;

    this.feed.setHideToolLogs(this.shouldHideFeedToolLogs());
    this.feed.setCompactLongUserMessages(this.shouldCompactLongUserMessages());
    const sessionRows = this.getSessionRows();
    const pendingHandoffs = this.getPendingHandoffs();
    const liveBySessionId = this.buildLiveSessionMetaMap(sessionRows);
    const skillNames = (this.workspaceSnapshot?.skills ?? []).map((s) => s.name);
    if (!this.workspaceLayout.hasScrolledAboveTop()) {
      this.launchDeck.update(this.buildLaunchDeckData(liveBySessionId, sessionRows));
    }
    this.missionStrip.update(this.buildMissionStripState(liveBySessionId));
    this.composer.setStatus(
      this.buildComposerStatus(liveBySessionId, { cachedDurationOnly: true }),
    );
    this.composer.setSkillNames(skillNames);
    this.composer.setQuickPromptNames(this.autocomplete.getQuickPromptNames());
    this.taskSidebar.update(
      this.buildTaskSidebarState(sessionRows, liveBySessionId, pendingHandoffs),
    );
    this.statusLine.update(this.buildStatusLineState(sessionRows, pendingHandoffs));
    if (this.completionsDirty) {
      this.autocomplete.update(this.buildCompletionSources(undefined, sessionRows));
      this.composer.setQuickPromptNames(this.autocomplete.getQuickPromptNames());
      this.completionsDirty = false;
    }
    if (this.activeBoardOverlay) {
      this.activeBoardOverlay.updateData(this.buildBoardData(sessionRows, liveBySessionId));
    }
    if (this.activeInboxOverlay) {
      this.activeInboxOverlay.setSkillNames(skillNames);
      this.activeInboxOverlay.updateData(this.buildInboxData());
      this.inboxAutocomplete.update(
        this.buildInboxCompletionSources(this.activeInboxOverlay.getSelectedHandoff()),
      );
      this.activeInboxOverlay.setQuickPromptNames(this.inboxAutocomplete.getQuickPromptNames());
    }
    if (this.activeHistoryOverlay) {
      const target = this.app.store.getWorkSessionById(this.activeHistoryOverlay.workSessionId);
      if (target) {
        this.activeHistoryOverlay.overlay.updateData({
          sessionCode: target.code,
          sessionTitle: target.title,
          sessionStatus: target.status,
          handoffs: this.app.handoffs.listForWorkSessionId(target.id, 100),
          totalCount: this.app.handoffs.countForWorkSessionId(target.id),
        });
      }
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
        ...(this.mainSession.binding ? { sessionBinding: this.mainSession.binding } : {}),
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

  private resolveReferencedSessionRefs(
    text: string,
    options?: {
      readonly preloadedSessions?: readonly WorkSession[];
      readonly excludeCode?: string;
    },
  ): readonly FeedTaskRef[] | undefined {
    if (!/[A-Za-z0-9]+-\d+/u.test(text)) return undefined;
    const sessions =
      options?.preloadedSessions ??
      this.app.workSessions.listWorkSessions(this.domain.slug, false, { archived: 'all' });
    if (sessions.length === 0) return undefined;
    const excludeLower = options?.excludeCode?.toLowerCase();
    const byCode = new Map<string, WorkSession>();
    const candidateCodes: string[] = [];
    for (const s of sessions) {
      const lower = s.code.toLowerCase();
      if (excludeLower && lower === excludeLower) continue;
      byCode.set(lower, s);
      candidateCodes.push(s.code);
    }
    if (candidateCodes.length === 0) return undefined;
    const matchedCodes = findReferencedSessionCodes(text, candidateCodes);
    if (matchedCodes.length === 0) return undefined;
    const refs: FeedTaskRef[] = [];
    for (const code of matchedCodes) {
      const ws = byCode.get(code.toLowerCase());
      if (ws) {
        refs.push({ code: ws.code, title: ws.title });
      }
    }
    return refs.length > 0 ? refs : undefined;
  }

  private getFeedCacheEntry(sessionId: string): FeedCacheEntry | undefined {
    const entry = this.feedCacheBySessionId.get(sessionId);
    if (!entry) return undefined;
    this.feedCacheBySessionId.delete(sessionId);
    this.feedCacheBySessionId.set(sessionId, entry);
    return entry;
  }

  private setFeedCacheEntry(sessionId: string, entry: FeedCacheEntry): void {
    this.feedCacheBySessionId.delete(sessionId);
    this.feedCacheBySessionId.set(sessionId, entry);
    this.evictFeedCacheIfNeeded();
  }

  private evictFeedCacheIfNeeded(): void {
    if (this.feedCacheBySessionId.size <= MAX_FEED_CACHE_SESSIONS) return;
    for (const key of this.feedCacheBySessionId.keys()) {
      if (this.feedCacheBySessionId.size <= MAX_FEED_CACHE_SESSIONS) break;
      if (key === this.activeFeedSessionId) continue;
      this.feedCacheBySessionId.delete(key);
    }
  }

  private saveCurrentFeedSnapshot(sessionId = this.activeFeedSessionId): void {
    if (!sessionId || sessionId.startsWith('task:')) return;
    const items = this.feed.snapshot({ pruneTransient: true });
    const dbMessages = this.app.chat.listMessages(sessionId);
    const lastMsg = dbMessages[dbMessages.length - 1];
    this.setFeedCacheEntry(sessionId, {
      items,
      syncedDbMessageCount: dbMessages.length,
      ...(lastMsg ? { lastSyncedMessageId: lastMsg.id } : {}),
    });
  }

  private mainSessionId(): string {
    return this.mainSession.id;
  }

  private buildResolveUserTasks(
    excludeSessionCode?: string,
  ): (msg: StoredMessage) => readonly FeedTaskRef[] | undefined {
    let domainSessionsCache: readonly WorkSession[] | undefined;
    return (msg: StoredMessage) => {
      if (!domainSessionsCache) {
        domainSessionsCache = this.app.workSessions.listWorkSessions(this.domain.slug, false, {
          archived: 'all',
        });
      }
      return this.resolveReferencedSessionRefs(msg.content, {
        preloadedSessions: domainSessionsCache,
        ...(excludeSessionCode ? { excludeCode: excludeSessionCode } : {}),
      });
    };
  }

  private pruneNoticeInSessionFeed(sessionId: string, dedupKey: string): boolean {
    if (sessionId === this.activeFeedSessionId) {
      return this.feed.pruneNoticesByDedupKey(dedupKey);
    }
    const cached = this.feedCacheBySessionId.get(sessionId);
    if (!cached) return false;
    const nextItems = cached.items.filter(
      (item) => !(item.kind === 'notice' && item.dedupKey === dedupKey),
    );
    if (nextItems.length === cached.items.length) return false;
    this.feedCacheBySessionId.set(sessionId, { ...cached, items: nextItems });
    return true;
  }

  private appendToSessionFeed(
    sessionId: string,
    append: (feed: MessageFeedComponent, trackMode: TrackMode) => void,
    options?: {
      readonly trackMode?: TrackMode;
      readonly historyLabel?: string;
      readonly excludeSessionCode?: string;
      readonly scrollActiveToBottom?: boolean;
      readonly compactLongUserMessages?: boolean;
    },
  ): void {
    const trackMode =
      options?.trackMode ??
      (sessionId === this.mainSession.id
        ? this.defaultSessionStyle === 'sage'
          ? 'sage'
          : 'chat'
        : 'task');

    if (sessionId === this.activeFeedSessionId) {
      append(this.feed, this.currentTrackMode());
      if (options?.scrollActiveToBottom !== false) {
        this.workspaceLayout.scrollToBottom();
      }
      return;
    }

    const scratch = new MessageFeedComponent();
    if (sessionId === this.mainSession.id || options?.compactLongUserMessages) {
      scratch.setCompactLongUserMessages(true);
    }
    const messages = this.app.chat.listMessages(sessionId);
    const resolveUserTasks = this.buildResolveUserTasks(options?.excludeSessionCode);
    const cached = this.getFeedCacheEntry(sessionId);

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
        (sessionId === this.mainSession.id ? this.mainSession.title : sessionId);
      scratch.loadHistory(messages, trackMode, label, { resolveUserTasks });
    }
    if (sessionId === this.mainSession.id || options?.compactLongUserMessages) {
      scratch.hydrateUserSummaries((text) => this.app.userMessageSummarizer.getCachedSummary(text));
    }

    append(scratch, trackMode);
    const lastMsg = messages[messages.length - 1];
    this.setFeedCacheEntry(sessionId, {
      items: scratch.snapshot({ pruneTransient: true }),
      syncedDbMessageCount: messages.length,
      ...(lastMsg ? { lastSyncedMessageId: lastMsg.id } : {}),
    });
  }

  private recordSessionDispositionNotice(
    ws: Pick<WorkSession, 'id' | 'code' | 'title' | 'transcriptSessionId'>,
    tone: NoticeFeedItem['tone'],
    title: string,
    body?: string,
    options?: { readonly sessionWindowBody?: string; readonly suppressTransientToast?: boolean },
  ): void {
    const mainId = this.mainSessionId();
    const targetIds = new Set<string>([mainId, ws.transcriptSessionId]);
    for (const sid of targetIds) {
      if (!sid) continue;
      const isSessionWindow = sid === ws.transcriptSessionId;
      const effectiveBody =
        isSessionWindow && options?.sessionWindowBody !== undefined
          ? options.sessionWindowBody
          : body;
      this.appendToSessionFeed(
        sid,
        (feed) => {
          feed.addNotice(tone, title, effectiveBody);
        },
        isSessionWindow
          ? { trackMode: 'task', historyLabel: ws.code, excludeSessionCode: ws.code }
          : {
              trackMode: this.defaultSessionStyle === 'sage' ? 'sage' : 'chat',
              historyLabel: this.mainSession.title,
            },
      );
    }
    if (!options?.suppressTransientToast && !targetIds.has(this.activeFeedSessionId)) {
      this.showTransientStatusNotice(sanitizeInlineText(title));
    }
  }

  private dismissHandoffsInUi(handoffs: readonly SessionHandoffView[]): void {
    if (handoffs.length === 0) return;
    this.app.handoffs.markDismissed(
      handoffs.map((h) => h.id),
      this.domain.slug,
      { kind: 'dismiss', label: '标记已读' },
    );
    const mainId = this.mainSessionId();
    const batchMode = handoffs.length > 1;
    let dismissedOutsideActiveFeed = false;
    for (const h of handoffs) {
      const ws = this.app.store.getWorkSessionById(h.workSessionId);
      const title = `Marked ${h.sessionCode} handoff as read: ${h.sessionTitle}`;
      const body = t('tui.app.dismissedBody');
      if (ws) {
        if (
          this.activeFeedSessionId !== mainId &&
          this.activeFeedSessionId !== ws.transcriptSessionId
        ) {
          dismissedOutsideActiveFeed = true;
        }
        this.recordSessionDispositionNotice(ws, 'ok', title, body, {
          suppressTransientToast: batchMode,
        });
      } else {
        this.appendToSessionFeed(
          mainId,
          (feed) => {
            feed.addNotice('ok', title, body);
          },
          {
            trackMode: this.defaultSessionStyle === 'sage' ? 'sage' : 'chat',
            historyLabel: this.mainSession.title,
          },
        );
        if (this.activeFeedSessionId !== mainId) {
          dismissedOutsideActiveFeed = true;
          if (!batchMode) {
            this.showTransientStatusNotice(sanitizeInlineText(title));
          }
        }
      }
    }
    if (batchMode && dismissedOutsideActiveFeed) {
      const codes = handoffs.map((h) => h.sessionCode).join(', ');
      this.showTransientStatusNotice(`Marked ${handoffs.length} handoffs as read (${codes})`);
    }
    this.refreshUi();
  }

  private loadActiveSessionHistory(options?: {
    readonly deferLiveAttach?: boolean;
    readonly skipSavePrevious?: boolean;
    readonly forceReload?: boolean;
  }): void {
    const targetSessionId = this.currentSessionId();
    const isVirtualTaskSession = targetSessionId.startsWith('task:');
    const switchedSession =
      Boolean(this.activeFeedSessionId) && this.activeFeedSessionId !== targetSessionId;
    const switchedTask = this.activeFeedTaskId !== this.attachedTask?.id;
    if (
      switchedSession &&
      !options?.skipSavePrevious &&
      !this.activeFeedSessionId.startsWith('task:')
    ) {
      // Promote target session before saving previous snapshot so switching back to LRU never evicts it
      if (!isVirtualTaskSession) {
        this.getFeedCacheEntry(targetSessionId);
      }
      this.saveCurrentFeedSnapshot(this.activeFeedSessionId);
    }
    if (switchedSession || switchedTask || options?.forceReload) {
      this.fgLiveUsage = undefined;
    }
    this.activeFeedSessionId = targetSessionId;
    this.activeFeedTaskId = this.attachedTask?.id;

    const targetTaskLive = this.attachedTask
      ? this.app.sessionTasks.getTaskLiveView(this.attachedTask.id)
      : undefined;
    const targetWorkSessionLive =
      !this.attachedTask && this.activeWorkSession
        ? this.app.workSessionRunner.getLiveView(this.activeWorkSession.id)
        : undefined;
    const targetMainLive =
      !this.attachedTask && !this.activeWorkSession
        ? this.app.mainRunner.getLiveView(this.domain.id)
        : undefined;
    const expectedLiveStream =
      targetTaskLive?.stream ?? targetWorkSessionLive?.stream ?? targetMainLive?.stream;

    const messages = isVirtualTaskSession ? [] : this.app.chat.listMessages(targetSessionId);
    const trackMode = this.currentTrackMode();
    this.feed.setHideToolLogs(this.shouldHideFeedToolLogs());
    this.feed.setCompactLongUserMessages(this.shouldCompactLongUserMessages());
    const rawCached =
      isVirtualTaskSession || options?.forceReload
        ? undefined
        : this.getFeedCacheEntry(targetSessionId);
    // For attached tasks (including sticky workers sharing a workerSessionId), reject cached
    // snapshots carrying a liveSource belonging to another task or a finished live stream.
    const cachedHasForeignLiveSource = Boolean(
      this.attachedTask &&
        rawCached?.items.some(
          (i) => i.kind === 'assistant' && i.liveSource && i.liveSource !== expectedLiveStream,
        ),
    );
    const cached = cachedHasForeignLiveSource ? undefined : rawCached;
    const excludeCode = this.activeWorkSession?.code;
    let domainSessionsCache: readonly WorkSession[] | undefined;
    const resolveUserTasks = (msg: StoredMessage): readonly FeedTaskRef[] | undefined => {
      if (!domainSessionsCache) {
        domainSessionsCache = this.app.workSessions.listWorkSessions(this.domain.slug, false, {
          archived: 'all',
        });
      }
      return this.resolveReferencedSessionRefs(msg.content, {
        preloadedSessions: domainSessionsCache,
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
      this.setFeedCacheEntry(targetSessionId, {
        items: this.feed.snapshot({ pruneTransient: true }),
        syncedDbMessageCount: messages.length,
        ...(lastMsg ? { lastSyncedMessageId: lastMsg.id } : {}),
      });
    } else if (
      !switchedSession &&
      !switchedTask &&
      !options?.forceReload &&
      this.feed.getItems().length > 0
    ) {
      // Same session and same task already mounted: keep in-memory feed intact
    } else if (messages.length > 0) {
      const label =
        this.attachedTask && this.activeWorkSession
          ? `${this.activeWorkSession.code}/${this.attachedTask.key ?? this.attachedTask.id}`
          : this.activeWorkSession
            ? this.activeWorkSession.code
            : this.mainSession.title;
      const collaborationSummary =
        this.activeWorkSession && !this.attachedTask
          ? this.buildWorkSessionCollaborationSummary(this.activeWorkSession.id)
          : undefined;
      this.feed.loadHistory(messages, trackMode, label, {
        resolveUserTasks,
        ...(collaborationSummary ? { collaborationSummary } : {}),
      });
    } else {
      this.feed.clear();
    }

    if (targetSessionId === this.mainSession.id) {
      this.feed.hydrateUserSummaries((text) =>
        this.app.userMessageSummarizer.getCachedSummary(text),
      );
    }

    // For attached tasks, ensure no stale liveSource from another sibling task or finished run remains mounted
    if (this.attachedTask) {
      this.feed.detachBackgroundLiveView(expectedLiveStream);
    }

    if (!options?.deferLiveAttach) {
      if (this.attachedTask) {
        if (targetTaskLive) {
          this.feed.attachBackgroundLiveView(targetTaskLive, trackMode);
        }
      } else if (this.activeWorkSession) {
        if (targetWorkSessionLive) {
          this.feed.attachBackgroundLiveView(targetWorkSessionLive, trackMode);
          if (targetWorkSessionLive.queuedFollowUps.length > 0) {
            this.syncQueuedFollowUpNotice(
              this.activeWorkSession.code,
              targetWorkSessionLive.queuedFollowUps,
            );
          }
        }
      } else if (targetMainLive) {
        this.feed.attachBackgroundLiveView(
          {
            userInput: targetMainLive.userInput,
            startedAt: targetMainLive.startedAt,
            stream: targetMainLive.stream,
          },
          trackMode,
          {
            compactUserMessage: true,
            onUserMessageAdded: (item) =>
              this.scheduleMainUserMessageSummary(this.mainSession.id, item),
          },
        );
      }
    }

    if (
      this.activeWorkSession &&
      !this.attachedTask &&
      this.activeWorkSession.status !== 'done' &&
      this.activeWorkSession.status !== 'cancelled'
    ) {
      const alert = this.resolveReviewFindingsAlert(this.activeWorkSession);
      if (alert) {
        const surfaced = this.surfacedReviewFindingsBySessionId.get(this.activeWorkSession.id);
        const { title, body } = this.formatReviewFindingsNotice({
          sessionCode: this.activeWorkSession.code,
          taskLabel: alert.taskLabel ?? 'review',
          ...(alert.reviewVerdict ? { reviewVerdict: alert.reviewVerdict } : {}),
          findingCount: alert.count,
          summaries: alert.summaries,
          reason:
            surfaced?.reason ??
            `Session '${this.activeWorkSession.code}' has ${alert.count} unresolved P0/P1 review finding(s). Remediate and re-verify before delivery or completion.`,
        });
        this.feed.addNotice('warn', title, body, {
          dedupKey: `review-findings:${this.activeWorkSession.id}:${surfaced?.taskId ?? 'open'}`,
        });
      }
    }

    if (switchedSession || switchedTask || options?.forceReload) {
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
            if (
              this.activeInboxOverlay ||
              this.activeHistoryOverlay ||
              this.activeBoardOverlay ||
              this.activeSettingsOverlay ||
              this.activeUsageOverlay
            ) {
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
            } else if (
              res.kind === 'click' &&
              overlayOpen &&
              res.paneId === 'overlay' &&
              this.activeInboxOverlay
            ) {
              const rect = this.selection.getOverlayRect();
              if (rect) {
                const localCol = mouse.col - 1 - rect.col;
                const localRow = mouse.row - 1 - rect.row;
                if (this.activeInboxOverlay.handleOverlayClick(localCol, localRow)) {
                  this.tui.requestRender();
                }
              }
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
          this.lastCtrlCAt = 0;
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

      if (
        !this.sidebarFocused &&
        !this.composer.editor.isShowingAutocomplete() &&
        matchesKey(data, 'up') &&
        this.getVisibleQueuedMessages().length > 0 &&
        this.composer.isCursorOnFirstVisualLine()
      ) {
        if (!repeated) {
          this.recallLatestQueuedInput();
        }
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+c')) {
        if (repeated) return { consume: true };
        if (this.sidebarFocused) {
          this.lastCtrlCAt = 0;
          if (this.taskSidebar.isSearchActive() && this.taskSidebar.hasSearchQuery()) {
            this.taskSidebar.clearSearchQuery();
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          } else if (this.taskSidebar.isSearchActive() || this.taskSidebar.hasSearchQuery()) {
            this.taskSidebar.clearSearch();
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          } else {
            this.setSidebarFocused(false);
          }
          return { consume: true };
        }
        if (this.composer.editor.getText().length > 0 || this.composer.editor.isShowingAutocomplete()) {
          this.lastCtrlCAt = 0;
          this.composer.editor.setText('');
          this.tui.requestRender();
          return { consume: true };
        }
        const now = Date.now();
        if (now - this.lastCtrlCAt < 1500) {
          this.lastCtrlCAt = 0;
          this.requestGracefulExit('ctrl-c');
          return { consume: true };
        }
        this.lastCtrlCAt = now;
        this.feed.addNotice('info', t('tui.app.pressCtrlCAgain'), this.resolveRunningEscHint(), {
          dedupKey: 'hint:ctrl-c',
          transient: true,
        });
        this.tui.requestRender();
        return { consume: true };
      }

      if (matchesKey(data, 'escape')) {
        if (this.sidebarFocused) {
          if (!repeated) {
            if (this.taskSidebar.isSearchActive() || this.taskSidebar.hasSearchQuery()) {
              this.taskSidebar.clearSearch();
              this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            } else {
              this.setSidebarFocused(false);
            }
          }
          return { consume: true };
        }
        if (this.composer.editor.isShowingAutocomplete()) {
          return undefined;
        }
        if (this.busy && this.activeAbort) {
          if (!repeated) {
            this.cancelActiveRun();
          }
          return { consume: true };
        }
        if (this.activeWorkSession && this.app.workSessionRunner.isRunning(this.activeWorkSession.id)) {
          if (!repeated) {
            this.pauseSessionInUi(this.activeWorkSession.code, 'Paused via Esc');
          }
          return { consume: true };
        }
        if (!this.activeWorkSession && !this.attachedTask && this.app.mainRunner.isRunning(this.domain.id)) {
          if (!repeated) {
            this.cancelMainTurnInUi();
          }
          return { consume: true };
        }
        return undefined;
      }

      if (matchesKey(data, 'ctrl+j')) {
        if (!repeated && !this.activeWorkSession && !this.attachedTask && this.app.mainRunner.isRunning(this.domain.id)) {
          void this.offloadActiveMainTurnInUi();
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
        if (this.attachedTask || this.activeWorkSession) {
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

      if (matchesKey(data, 'ctrl+y')) {
        if (!repeated) this.openHandoffHistoryOverlay();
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
        this.runningSinceByTaskKey.size > 0 ||
        this.app.delegations.getRunningDelegationCount() > 0 ||
        this.app.review.getActiveReviewCount() > 0);
    if (shouldTick) {
      const targetIntervalMs = SPINNER_TICK_INTERVAL_MS;
      if (!this.spinnerTimer || this.spinnerIntervalMs !== targetIntervalMs) {
        if (this.spinnerTimer) {
          clearInterval(this.spinnerTimer);
        }
        this.spinnerIntervalMs = targetIntervalMs;
        this.spinnerTimer = setInterval(() => {
          this.spinnerTick = (this.spinnerTick + 1) % TASK_SPINNER_FRAMES.length;
          this.composer.tickSpinner();
          this.renderLiveTick();
        }, targetIntervalMs);
        this.spinnerTimer.unref();
      }
      return;
    }
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
      this.spinnerIntervalMs = 0;
    }
  }

  private syncWorkingIndicators(): void {
    const working =
      this.busy ||
      this.getTotalRunningCount() > 0 ||
      this.app.delegations.getRunningDelegationCount() > 0 ||
      this.app.review.getActiveReviewCount() > 0;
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
    this.fgLiveUsage = undefined;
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

  private resolveActivePreset(
    activeInfoOverride?: ReturnType<OrcTuiController['resolveActiveBindingInfo']>,
  ): AgentPreset | undefined {
    const presets = this.app.agents.listAgentPresets({ domainSlug: this.domain.slug });
    if (presets.length === 0) return undefined;
    const activeInfo = activeInfoOverride ?? this.resolveActiveBindingInfo();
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
    options?: {
      readonly silent?: boolean;
      readonly scopeOpts?: MutationScopeOptions;
    },
  ): void {
    const resolvedScope = resolveInteractiveMutationScope(
      this.app,
      options?.scopeOpts,
      this.domain,
    );
    const { binding, scope } = this.app.agents.activateAgentPreset(preset.id, {
      ...resolvedScope.scopeOpts,
      permissionMode: this.permissionMode,
    });
    const isLocalScope = scope.kind === 'global' || scope.domain.id === this.domain.id;
    this.app.updateScopedPreferences(
      {
        reasoningEffort: preset.reasoningEffort,
        ...(scope.kind === 'global' &&
        (preset.binding.harnessKind === 'native' || preset.binding.harnessKind === 'pi')
          ? { llmHarnessKind: preset.binding.harnessKind }
          : {}),
      },
      resolvedScope.scopeOpts,
    );
    if (isLocalScope) {
      this.bindingOverride = binding;
      this.bindingOverrideFromPreset = true;
      this.reasoningEffort = preset.reasoningEffort;
      this.activePresetId = preset.id;
      if (preset.binding.harnessKind === 'native' || preset.binding.harnessKind === 'pi') {
        this.llmHarnessKind = preset.binding.harnessKind;
      }
      this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
    }
    if (!options?.silent) {
      this.feed.addNotice(
        'ok',
        `Active preset → ${preset.id} (${formatAgentPresetSpec(preset)}) ${formatMutationScopeTag(scope)}`,
        undefined,
        { dedupKey: 'pref:preset' },
      );
    }
    void this.refreshWorkspaceAndDiagnostics();
    this.refreshUi();
  }

  private cycleAgentPreset(): void {
    const allPresets = this.app.agents.listAgentPresets();
    const presets = this.app.agents.listAgentPresets({ domainSlug: this.domain.slug });
    if (presets.length === 0) {
      this.feed.addNotice(
        'info',
        allPresets.length === 0
          ? 'No agent+model+effort presets configured yet.'
          : `No agent+model+effort presets available for domain '${this.domain.slug}'.`,
        'Save current config with $preset save <name>, or add one via $preset add <name> <harness:id[@model]> --effort <off|minimal|low|medium|high|xhigh|max>.',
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

  private cycleReasoningEffort(scopeOpts?: MutationScopeOptions): string {
    const idx = EFFORT_CYCLE.indexOf(this.reasoningEffort);
    const nextEffort = EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length]!;
    const resolvedScope = resolveInteractiveMutationScope(this.app, scopeOpts, this.domain);
    const updated = this.app.updateScopedPreferences(
      { reasoningEffort: nextEffort },
      resolvedScope.scopeOpts,
    );
    if (updated.scope.kind === 'global' || updated.scope.domain.id === this.domain.id) {
      this.reasoningEffort = nextEffort;
      this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
      if (this.activeWorkSession && !this.attachedTask) {
        this.sessionReasoningEffortOverrides.set(this.activeWorkSession.id, this.reasoningEffort);
      }
      if (this.bindingOverride) {
        this.bindingOverride = {
          ...this.bindingOverride,
          reasoningEffort: this.reasoningEffort,
        };
      }
    }
    this.syncActivePresetState();
    this.refreshUi();
    return formatMutationScopeTag(updated.scope);
  }

  private buildWorkSessionOverrideBinding(isQuickTarget: boolean): AgentBinding | undefined {
    if (isQuickTarget || !this.bindingOverride) return undefined;
    if (this.bindingOverrideFromPreset) {
      const { reasoningEffort: _presetEffort, ...withoutPresetEffort } = this.bindingOverride;
      return withoutPresetEffort;
    }
    return this.bindingOverride;
  }

  private resolveWorkSessionDispatchEffort(
    targetSessionId: string | undefined,
    isQuickTarget: boolean,
  ): {
    readonly reasoningEffort?: ReasoningEffort;
    readonly explicitReasoningEffort?: boolean;
  } {
    const explicitSessionEffort = targetSessionId
      ? this.sessionReasoningEffortOverrides.get(targetSessionId)
      : undefined;
    if (explicitSessionEffort) {
      return {
        reasoningEffort: explicitSessionEffort,
        explicitReasoningEffort: true,
      };
    }
    if (isQuickTarget) {
      return {};
    }
    return { reasoningEffort: this.reasoningEffort };
  }

  private toggleExpandDetails(): void {
    this.expandDetails = !this.expandDetails;
    this.feed.setExpandDetails(this.expandDetails);
    this.app.updateUiPreferences({ expandDetails: this.expandDetails });
    this.workspaceLayout.resetScrollFloor();
    this.refreshUi();
  }

  private clearPermissionApprovals(idOrWorkSessionId?: string): void {
    this.app.permissionApprovals.clear(idOrWorkSessionId);
    this.ipcServer?.clearSessionAllowedTiers(idOrWorkSessionId);
  }

  private setPermissionMode(mode: PermissionMode, scopeOpts?: MutationScopeOptions): string {
    const resolvedScope = resolveInteractiveMutationScope(this.app, scopeOpts, this.domain);
    const updated = this.app.updateScopedPreferences(
      { permissionMode: mode },
      resolvedScope.scopeOpts,
    );
    if (updated.scope.kind === 'global' || updated.scope.domain.id === this.domain.id) {
      this.permissionMode = mode;
      this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
      this.clearPermissionApprovals();
      if (this.bindingOverride) {
        this.bindingOverride = {
          ...this.bindingOverride,
          permissionMode: mode,
        };
      }
      if (this.activeWorkSession) {
        this.activeWorkSession = this.app.workSessions.setPermissionMode(
          this.activeWorkSession.id,
          mode,
        );
      }
    }
    return formatMutationScopeTag(updated.scope);
  }

  toggleTaskSidebar(explicit?: boolean): void {
    const next = explicit !== undefined ? explicit : !this.showTaskSidebar;
    if (next === this.showTaskSidebar) return;
    this.showTaskSidebar = next;
    this.workspaceLayout.setSidebarEnabled(next);
    this.app.updateUiPreferences({ showSessionSidebar: next });
    if (!next && this.sidebarFocused) {
      this.sidebarFocused = false;
      this.taskSidebar.exitSearchMode();
      this.tui.setFocus(this.composer);
    }
    this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
    this.tui.requestRender(true);
  }

  setSidebarFocused(focused: boolean): void {
    if (!focused) {
      if (!this.sidebarFocused) return;
      this.sidebarFocused = false;
      this.taskSidebar.exitSearchMode();
      this.tui.setFocus(this.composer);
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    const termWidth = this.tui.terminal.columns || 120;
    if (!this.showTaskSidebar && termWidth >= MIN_SPLIT_WIDTH) {
      this.toggleTaskSidebar(true);
    }

    if (!this.workspaceLayout.isSplitActiveForWidth(termWidth)) {
      if (this.busy) {
        this.feed.addNotice(
          'warn',
          'Cannot switch session while a turn is running',
          'Wait for completion or press Esc to cancel.',
          { dedupKey: 'hint:busy-blocked', transient: true },
        );
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        return;
      }
      this.openWorkSessionQuickPicker();
      return;
    }

    this.sidebarFocused = true;
    this.tui.setFocus(this.taskSidebar);
    this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
  }

  private openWorkSessionQuickPicker(options?: {
    readonly title?: string;
    readonly subtitle?: string;
    readonly initialQuery?: string;
    readonly sessions?: readonly WorkSession[];
    readonly onSelect?: (sessionCode: string) => void;
  }): void {
    const rawSessions = options?.sessions ?? this.app.workSessions.listWorkSessions(this.domain.slug);
    if (rawSessions.length === 0) {
      this.feed.addNotice(
        'info',
        'No work sessions in this domain yet.',
        'Type any prompt in Main to launch a background session, or use $ship / $fix / $shape / $epic.',
      );
      this.refreshUi();
      return;
    }
    const sessions = [
      ...rawSessions.filter((s) => s.status !== 'done' && s.status !== 'cancelled'),
      ...rawSessions.filter((s) => s.status === 'done' || s.status === 'cancelled'),
    ];
    const sessionByCode = new Map(sessions.map((s) => [s.code, s]));
    const runningSessionIds = new Set(
      this.app.workSessionRunner.listRunningViews().map((v) => v.workSessionId),
    );
    const modal = new FuzzyPickerModal(
      options?.title ?? `Sessions (${this.domain.slug})`,
      sessions.map((s) => {
        const isBg = runningSessionIds.has(s.id);
        const badge = isBg
          ? 'bg'
          : this.activeWorkSession?.id === s.id
            ? 'active'
            : undefined;
        return {
          id: s.code,
          group: s.status.toUpperCase(),
          label: s.code,
          subtitle: s.title,
          ...(badge ? { badge } : {}),
          meta: `${s.policy.style} · ${s.permissionMode ?? this.permissionMode}${s.activePlanVersion ? ` · Plan v${s.activePlanVersion}` : ''}`,
          detail: `${s.code} ${s.title}${s.goal ? ` · ${s.goal}` : ''}`,
          searchText: `${s.code.replace(/-/gu, '')} ${s.goal}`,
          value: s.code,
        };
      }),
      (picked) => {
        this.closeOverlay();
        if (options?.onSelect) {
          options.onSelect(picked.value);
        } else {
          this.switchToSessionFromSidebar(picked.value);
        }
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      options?.subtitle,
      options?.initialQuery,
      (items, query) => {
        const itemByCode = new Map(items.map((it) => [it.value, it]));
        const candidates = items
          .map((it) => sessionByCode.get(it.value))
          .filter((s): s is WorkSession => Boolean(s));
        return searchWorkSessionCandidates(candidates, query)
          .map((m) => itemByCode.get(m.item.code))
          .filter((it): it is (typeof items)[number] => Boolean(it));
      },
    );
    this.openOverlay(modal, '80%');
  }

  private resolveWorkSessionForTuiAction(
    query: string,
    options: {
      readonly pickerTitle: string;
      readonly pickerSubtitle?: string;
      readonly archived?: SessionArchiveFilter;
      readonly onResolved: (session: WorkSession) => void;
    },
  ): void {
    const resolved = this.app.workSessions.resolveWorkSessionQuery(query, {
      domainSlug: this.domain.slug,
      ...(options.archived ? { archived: options.archived } : {}),
    });
    if (resolved.kind === 'exact' || resolved.kind === 'unique') {
      options.onResolved(resolved.session);
      return;
    }
    if (resolved.kind === 'ambiguous') {
      this.openWorkSessionQuickPicker({
        title: options.pickerTitle,
        subtitle: options.pickerSubtitle ?? `${resolved.matches.length} matches`,
        initialQuery: resolved.query,
        ...(options.archived
          ? {
              sessions: this.app.workSessions.listWorkSessions(this.domain.slug, false, {
                archived: options.archived,
              }),
            }
          : {}),
        onSelect: (code) => {
          const picked = this.app.workSessions.getWorkSession(code);
          options.onResolved(picked);
        },
      });
      return;
    }
    this.feed.addNotice(
      'warn',
      `No work session matching '${query}' in domain '${this.domain.slug}'.`,
      'Use $session list or $session archives to browse work sessions.',
    );
    this.refreshUi();
  }

  private switchToSessionFromSidebar(sessionCode: string): void {
    if (this.busy) {
      this.feed.addNotice(
        'warn',
        'Cannot switch session while a turn is running',
        'Wait for completion or press Esc to cancel.',
        { dedupKey: 'hint:busy-blocked', transient: true },
      );
      this.refreshUi();
      return;
    }
    try {
      const target = this.app.workSessions.getWorkSession(sessionCode);
      this.selectEntity({ kind: 'work_session', id: target.code });
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private cancelMainTurnInUi(): void {
    const { cancelled, droppedInputs } = this.app.mainRunner.cancelDomain(this.domain.id);
    this.cancelPendingApprovalsForSession(this.mainSession.id);
    if (droppedInputs.length > 0) {
      this.queuedInputs.push(...droppedInputs);
    }
    if (cancelled || this.queuedInputs.length > 0) {
      if (this.queuedInputs.length > 0) {
        this.handleInterruptedQueue('cancelled');
      }
      if (cancelled) {
        this.feed.addNotice('warn', '已取消主会话当前轮次。', undefined, {
          dedupKey: 'cancel-main',
          transient: true,
        });
      }
      this.syncWorkingIndicators();
      this.refreshUi();
    }
  }

  async offloadActiveMainTurnInUi(): Promise<WorkSession | undefined> {
    if (!this.app.mainRunner.isRunning(this.domain.id)) {
      this.feed.addNotice('info', '当前主会话没有运行中的轮次可转入后台。', undefined, {
        dedupKey: 'hint:offload-idle',
        transient: true,
      });
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return undefined;
    }
    const offloaded = await this.app.mainRunner.offloadActiveMainTurn(
      this.domain.id,
      'manual_offload',
    );
    if (offloaded) {
      this.syncWorkingIndicators();
      this.refreshUi();
    }
    return offloaded;
  }

  private handleTaskSidebarAction(action: TaskSidebarAction): void {
    switch (action.type) {
      case 'focus_search':
        if (!this.sidebarFocused) {
          this.setSidebarFocused(true);
        } else {
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        }
        return;
      case 'search_state_changed':
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        return;
      case 'unfocus':
        this.setSidebarFocused(false);
        return;
      case 'hide':
        this.toggleTaskSidebar(false);
        return;
      case 'select_main':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot return to main session while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.setSidebarFocused(false);
        this.returnToMainSession();
        return;
      case 'offload_main':
        this.setSidebarFocused(false);
        void this.offloadActiveMainTurnInUi();
        return;
      case 'select_session':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot switch session while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.setSidebarFocused(false);
        this.switchToSessionFromSidebar(action.sessionCode);
        return;
      case 'resume_session':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot resume session while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.setSidebarFocused(false);
        void this.resumeSessionInUi(action.sessionCode);
        return;
      case 'pause_session':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot pause session while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.pauseSessionInUi(action.sessionCode);
        return;
      case 'archive_session':
        this.requestArchiveSessionInUi(action.sessionCode, {
          restoreSidebarFocusOnCancel: true,
        });
        return;
      case 'digest_session':
        this.setSidebarFocused(false);
        void this.digestHandoffsInMainSession([action.sessionCode]);
        return;
      case 'complete_session':
        this.completeSessionInUi(action.sessionCode, undefined, { keepFocus: true });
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
        this.selectEntity({ kind: 'work_session', id: action.sessionCode });
        this.openPlanViewer();
        return;
      case 'view_task': {
        const task = this.app.store.getSessionTaskById(action.taskId);
        if (!task || task.scopeType !== 'work_session') {
          this.showTaskDetailInUi(action.taskId, action.sessionCode);
          return;
        }
        if (this.isContainerTaskNode(task)) {
          this.showTaskDetailInUi(action.taskId, action.sessionCode, {
            fallbackHint:
              getActiveLocale() === 'zh-CN'
                ? '容器任务节点无独立 worker 会话，已展示任务详情（可回车进入具体子任务）。'
                : 'Container task node has no worker session; showing task details (open a child task instead).',
          });
          return;
        }
        const liveView = this.app.sessionTasks.getTaskLiveView(task.id);
        if (!task.workerSessionId && !liveView) {
          this.showTaskDetailInUi(action.taskId, action.sessionCode, {
            fallbackHint:
              getActiveLocale() === 'zh-CN'
                ? '该任务尚未运行，暂无独立 worker 会话，已展示任务详情（可先运行任务或用 $attach 进入）。'
                : 'Task has not run yet (no worker session); showing task details (run it first or use $attach).',
          });
          return;
        }
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            'Cannot switch to task worker session while a turn is running',
            'Wait for completion or press Esc to cancel.',
            { dedupKey: 'hint:busy-blocked', transient: true },
          );
          this.refreshUi();
          return;
        }
        this.setSidebarFocused(false);
        if (!this.activeWorkSession || this.activeWorkSession.id !== task.scopeId) {
          this.selectEntity({ kind: 'work_session', id: action.sessionCode });
        }
        if (this.activeWorkSession?.id === task.scopeId) {
          this.selectEntity({ kind: 'task', id: task.key ?? task.id });
        }
        return;
      }
      case 'run_task': {
        const ws = this.app.store.getWorkSessionByRef(action.sessionCode);
        const task = this.app.store.getSessionTaskById(action.taskId);
        if (!ws || !task) {
          this.feed.addNotice('warn', `Task not found in ${action.sessionCode}`, action.taskId);
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        this.setSidebarFocused(false);
        void this.runSingleTaskInUi(ws, task, { bg: true });
        return;
      }
    }
  }

  private resolveOverlayMaxHeight(maxHeightPct = 86): number {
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
    this.closeOverlay({ replacingOverlay: true });
    if (this.sidebarFocused) {
      this.sidebarFocused = false;
      this.taskSidebar.exitSearchMode();
      this.statusLine.update(this.buildStatusLineState());
    }
    const maxHeightPct = options?.maxHeightPct ?? 86;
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

  private showTransientStatusNotice(text: string, durationMs = 4500): void {
    this.clearCopyNoticeTimer();
    this.copyNoticeText = text;
    this.statusLine.update(this.buildStatusLineState());
    this.tui.requestRender();
    this.copyNoticeTimer = setTimeout(() => {
      this.copyNoticeTimer = undefined;
      if (this.closed) return;
      this.copyNoticeText = undefined;
      this.statusLine.update(this.buildStatusLineState());
      this.tui.requestRender();
    }, durationMs);
    this.copyNoticeTimer.unref?.();
  }

  private showCopyNotice(charCount: number, lineCount: number): void {
    const notice =
      lineCount > 1
        ? t('tui.app.copiedLines', { lines: lineCount, chars: charCount })
        : t('tui.app.copiedChars', { chars: charCount });
    this.showTransientStatusNotice(notice, 2500);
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

  private closeOverlay(options?: { readonly replacingOverlay?: boolean }): void {
    this.clearSelection();
    this.activeBoardOverlay = undefined;
    this.activeInboxOverlay = undefined;
    this.activeHistoryOverlay = undefined;
    this.activeArchiveConfirmDialog = undefined;
    this.activeSettingsOverlay?.dispose();
    this.activeSettingsOverlay = undefined;
    this.activeUsageOverlay?.dispose();
    this.activeUsageOverlay = undefined;
    if (this.activeOverlay) {
      const closingOverlay = this.activeOverlay;
      closingOverlay.hide();
      this.activeOverlay = undefined;
      if (this.activeApprovalOverlay === closingOverlay) {
        this.activeApprovalOverlay = undefined;
      }
      this.sidebarFocused = false;
      this.taskSidebar.exitSearchMode();
      this.tui.setFocus(this.composer);
      this.tui.requestRender();
      if (!options?.replacingOverlay && !this.closed) {
        if (this.activeApprovalEntry) {
          this.restoreHiddenApprovalOverlayIfNeeded();
          return;
        }
        if (this.approvalQueue.length > 0) {
          this.pumpApprovalQueue();
          return;
        }
      }
      if (!options?.replacingOverlay && !this.busy && !this.closed && !this.tui.hasOverlay()) {
        if (this.queuedInputs.length > 0) {
          this.scheduleQueueDrain();
        } else {
          this.scheduleAutoSummary();
        }
      }
    }
  }

  private formatApprovalRedactedTarget(request: PermissionRequest): string {
    const raw = extractShellCommandFromRequest(request) || request.title || request.toolName;
    return redactPermissionSummary(raw, 80) || request.toolName;
  }

  private cleanupApprovalEntryTimers(entry: PendingApprovalEntry): void {
    if (entry.expireTimer) {
      clearTimeout(entry.expireTimer);
      entry.expireTimer = undefined;
    }
    if (entry.cleanupAbort) {
      const cleanup = entry.cleanupAbort;
      entry.cleanupAbort = undefined;
      cleanup();
    }
  }

  private releaseApprovalBlocked(entry: PendingApprovalEntry): void {
    const release = entry.releaseBlocked;
    entry.releaseBlocked = undefined;
    release?.();
  }

  private syncWaitingApprovalFlagsAfterRemoval(entry: PendingApprovalEntry): void {
    if (
      entry.workSessionId &&
      this.activeApprovalEntry?.workSessionId !== entry.workSessionId &&
      !this.approvalQueue.some((e) => e.workSessionId === entry.workSessionId)
    ) {
      this.app.workSessionRunner.setWaitingApproval(entry.workSessionId, false);
    }
    if (
      entry.sessionId === this.mainSession.id &&
      this.activeApprovalEntry?.sessionId !== this.mainSession.id &&
      !this.approvalQueue.some((e) => e.sessionId === this.mainSession.id)
    ) {
      this.app.mainRunner.setWaitingApproval(this.domain.id, false);
    }
  }

  private recordExpiredApproval(requestId: string, reason: string, target: string): void {
    this.recentlyExpiredApprovals.set(requestId, {
      reason,
      target,
      expiredAt: Date.now(),
    });
    if (this.recentlyExpiredApprovals.size > 64) {
      const oldestKey = this.recentlyExpiredApprovals.keys().next().value;
      if (oldestKey !== undefined) {
        this.recentlyExpiredApprovals.delete(oldestKey);
      }
    }
  }

  private expireOrInvalidateApproval(entry: PendingApprovalEntry, reason: string): void {
    if (entry.settled || entry.expired) return;
    this.cleanupApprovalEntryTimers(entry);
    entry.expired = true;
    entry.settled = true;

    const target = this.formatApprovalRedactedTarget(entry.request);
    this.recordExpiredApproval(entry.request.requestId, reason, target);

    const wasActive = this.activeApprovalEntry === entry;
    if (wasActive) {
      this.activeApprovalEntry = undefined;
    } else {
      const idx = this.approvalQueue.indexOf(entry);
      if (idx >= 0) {
        this.approvalQueue.splice(idx, 1);
      }
    }
    this.releaseApprovalBlocked(entry);

    this.syncWaitingApprovalFlagsAfterRemoval(entry);
    entry.resolve('deny');

    if (wasActive && this.activeOverlay && this.activeOverlay === this.activeApprovalOverlay) {
      this.closeOverlay();
    }

    if (!this.closed) {
      const prefix = entry.sessionCode ? `[${entry.sessionCode}] ` : '';
      const isTimeout =
        reason === 'approval_wait_timeout' || /timeout|timed\s*out/iu.test(reason);
      const noticeDetail = isTimeout
        ? t('tui.approval.expiredNotice', { target: `${prefix}${target}` })
        : t('tui.approval.cancelledNotice', { target: `${prefix}${target}` });
      this.feed.addNotice('warn', t('tui.approval.expiredTitle'), noticeDetail);
      this.showTransientStatusNotice(noticeDetail, 6000);
      this.refreshUi({
        dirtySessions: Boolean(entry.workSessionId),
        dirtyInbox: false,
        dirtyCompletions: false,
      });
      this.pumpApprovalQueue();
    }
  }

  handleExternalPermissionResolved(requestId: string, reason?: string): void {
    if (!requestId) return;
    if (this.activeApprovalEntry?.request.requestId === requestId) {
      this.expireOrInvalidateApproval(this.activeApprovalEntry, reason ?? 'permission_denied');
      return;
    }
    const queued = this.approvalQueue.find((e) => e.request.requestId === requestId);
    if (queued) {
      this.expireOrInvalidateApproval(queued, reason ?? 'permission_denied');
    }
  }

  private pumpApprovalQueue(): void {
    if (this.closed || this.activeApprovalEntry || this.approvalQueue.length === 0) return;
    if (this.tui.hasOverlay()) {
      this.refreshUi();
      return;
    }
    let entry: PendingApprovalEntry | undefined;
    while (this.approvalQueue.length > 0) {
      const candidate = this.approvalQueue.shift()!;
      if (candidate.settled || candidate.expired) {
        this.releaseApprovalBlocked(candidate);
        continue;
      }
      if (candidate.expiresAtMs !== undefined && Date.now() >= candidate.expiresAtMs) {
        this.expireOrInvalidateApproval(candidate, 'approval_wait_timeout');
        continue;
      }
      entry = candidate;
      break;
    }
    if (!entry) return;
    this.activeApprovalEntry = entry;

    const sourceLabel = entry.sessionCode
      ? entry.sessionTitle
        ? `[${entry.sessionCode}] ${entry.sessionTitle.slice(0, 32)}`
        : `[${entry.sessionCode}]`
      : entry.sessionKind === 'main'
        ? '[MAIN]'
        : undefined;

    const card = new ApprovalCardComponent(
      entry.request,
      entry.inferredKind,
      (outcome) => {
        const isExpiredByClock =
          entry.expiresAtMs !== undefined && Date.now() >= entry.expiresAtMs;
        if (
          entry.expired ||
          entry.settled ||
          isExpiredByClock ||
          this.activeApprovalEntry !== entry
        ) {
          const attemptedApprove =
            outcome === 'allow_once' || outcome === 'allow_kind' || outcome === 'allow_scope';
          if (!entry.settled) {
            this.expireOrInvalidateApproval(
              entry,
              isExpiredByClock ? 'approval_wait_timeout' : 'approval_invalidated',
            );
          } else if (this.activeOverlay && this.activeOverlay === this.activeApprovalOverlay) {
            this.closeOverlay();
          }
          if (attemptedApprove && !this.closed) {
            const target = this.formatApprovalRedactedTarget(entry.request);
            const blockedMsg = t('tui.approval.lateApproveBlocked', { target });
            this.feed.addNotice('warn', t('tui.approval.expiredTitle'), blockedMsg);
            this.showTransientStatusNotice(blockedMsg, 6000);
          }
          return;
        }
        this.cleanupApprovalEntryTimers(entry);
        entry.settled = true;
        this.activeApprovalEntry = undefined;
        this.releaseApprovalBlocked(entry);
        this.syncWaitingApprovalFlagsAfterRemoval(entry);
        entry.resolve(outcome);
        this.closeOverlay();
        this.refreshUi({
          dirtySessions: Boolean(entry.workSessionId),
          dirtyInbox: false,
          dirtyCompletions: false,
        });
        if (entry.workSessionId) {
          queueMicrotask(() => {
            if (!this.closed && !this.app.isClosed()) {
              this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
            }
          });
        }
        this.pumpApprovalQueue();
      },
      {
        maxHeight: () => this.resolveOverlayMaxHeight(),
        onChange: () => this.tui.requestRender(),
        ...(sourceLabel ? { sourceLabel } : {}),
        ...(entry.workSessionId
          ? (() => {
              const wsCwd = this.app.store.getWorkSessionById(entry.workSessionId)?.cwd;
              return wsCwd ? { cwd: wsCwd } : {};
            })()
          : this.domain.defaultCwd
            ? { cwd: this.domain.defaultCwd }
            : {}),
        queueStatus: () => {
          const totalPending = this.approvalQueue.length + (this.activeApprovalEntry ? 1 : 0);
          return totalPending > 1 ? `1/${totalPending} pending` : undefined;
        },
      },
    );
    this.openOverlay(card, '76%', { maxHeightPct: 84, minWidth: 54 });
    this.activeApprovalOverlay = this.activeOverlay;
    this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
  }

  private restoreHiddenApprovalOverlayIfNeeded(): void {
    if (!this.activeApprovalEntry || this.activeOverlay || this.closed || this.tui.hasOverlay()) {
      return;
    }
    const entry = this.activeApprovalEntry;
    this.activeApprovalEntry = undefined;
    if (entry.settled || entry.expired) {
      this.releaseApprovalBlocked(entry);
      this.pumpApprovalQueue();
      return;
    }
    if (entry.expiresAtMs !== undefined && Date.now() >= entry.expiresAtMs) {
      this.expireOrInvalidateApproval(entry, 'approval_wait_timeout');
      return;
    }
    this.approvalQueue.unshift(entry);
    this.pumpApprovalQueue();
  }

  private cancelPendingApprovalsForWorkSession(workSessionId: string): void {
    let removedQueued = false;
    for (let i = this.approvalQueue.length - 1; i >= 0; i -= 1) {
      if (this.approvalQueue[i]!.workSessionId === workSessionId) {
        const [removed] = this.approvalQueue.splice(i, 1);
        if (removed) {
          removedQueued = true;
          this.cleanupApprovalEntryTimers(removed);
          this.releaseApprovalBlocked(removed);
          if (!removed.settled) {
            removed.settled = true;
            removed.resolve('deny');
          }
        }
      }
    }
    this.app.workSessionRunner.setWaitingApproval(workSessionId, false);
    if (this.activeApprovalEntry?.workSessionId === workSessionId) {
      const entry = this.activeApprovalEntry;
      this.activeApprovalEntry = undefined;
      this.releaseApprovalBlocked(entry);
      this.cleanupApprovalEntryTimers(entry);
      if (this.activeOverlay && this.activeOverlay === this.activeApprovalOverlay) {
        this.closeOverlay();
      }
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve('deny');
      }
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      this.pumpApprovalQueue();
    } else if (removedQueued && this.activeInboxOverlay) {
      this.activeInboxOverlay.updateData(this.buildInboxData());
      this.tui.requestRender();
    }
  }

  private hasPendingApprovalForWorkSession(workSessionId: string): boolean {
    return (
      this.activeApprovalEntry?.workSessionId === workSessionId ||
      this.approvalQueue.some((e) => e.workSessionId === workSessionId)
    );
  }

  private cancelPendingApprovalsForSession(sessionId: string): void {
    const affectedWorkSessionIds = new Set<string>();
    for (let i = this.approvalQueue.length - 1; i >= 0; i -= 1) {
      if (this.approvalQueue[i]!.sessionId === sessionId) {
        const [removed] = this.approvalQueue.splice(i, 1);
        if (removed?.workSessionId) affectedWorkSessionIds.add(removed.workSessionId);
        if (removed) {
          this.cleanupApprovalEntryTimers(removed);
          this.releaseApprovalBlocked(removed);
          if (!removed.settled) {
            removed.settled = true;
            removed.resolve('deny');
          }
        }
      }
    }
    if (sessionId === this.mainSession.id) {
      this.app.mainRunner.setWaitingApproval(this.domain.id, false);
    }
    if (this.activeApprovalEntry?.sessionId === sessionId) {
      const entry = this.activeApprovalEntry;
      this.activeApprovalEntry = undefined;
      if (entry.workSessionId) affectedWorkSessionIds.add(entry.workSessionId);
      this.releaseApprovalBlocked(entry);
      this.cleanupApprovalEntryTimers(entry);
      if (this.activeOverlay && this.activeOverlay === this.activeApprovalOverlay) {
        this.closeOverlay();
      }
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve('deny');
      }
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      this.pumpApprovalQueue();
    }
    for (const workSessionId of affectedWorkSessionIds) {
      if (!this.hasPendingApprovalForWorkSession(workSessionId)) {
        this.app.workSessionRunner.setWaitingApproval(workSessionId, false);
      }
    }
    if (affectedWorkSessionIds.size > 0 && this.activeInboxOverlay) {
      this.activeInboxOverlay.updateData(this.buildInboxData());
      this.tui.requestRender();
    }
  }

  private cancelAllPendingApprovals(): void {
    const queued = this.approvalQueue.splice(0);
    for (const entry of queued) {
      this.cleanupApprovalEntryTimers(entry);
      this.releaseApprovalBlocked(entry);
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve('deny');
      }
    }
    if (this.activeApprovalEntry) {
      const entry = this.activeApprovalEntry;
      this.activeApprovalEntry = undefined;
      this.releaseApprovalBlocked(entry);
      this.cleanupApprovalEntryTimers(entry);
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve('deny');
      }
    }
  }

  private createWorkSessionPermissionPrompt(ws: WorkSession): InteractivePermissionPrompt {
    return this.createPermissionPrompt({
      workSessionId: ws.id,
      sessionCode: ws.code,
      sessionTitle: ws.title,
      sessionId: ws.transcriptSessionId,
      sessionKind: 'work',
    });
  }

  private createTaskWorkerPermissionPrompt(
    ws: WorkSession,
    task: SessionTask,
  ): InteractivePermissionPrompt {
    return this.createPermissionPrompt({
      workSessionId: ws.id,
      sessionCode: ws.code,
      sessionTitle: ws.title,
      ...(task.workerSessionId ? { sessionId: task.workerSessionId } : {}),
      sessionKind: 'task_worker',
    });
  }

  private createPermissionPrompt(source?: ApprovalSourceMeta): InteractivePermissionPrompt {
    return (
      request: PermissionRequest,
      inferredKind: string,
      meta?: InteractivePermissionPromptMeta,
    ) =>
      new Promise((resolve) => {
        if (this.closed || meta?.signal?.aborted) {
          resolve('deny');
          return;
        }
        const expiresAtMs =
          meta?.expiresAtMs ??
          (meta?.timeoutMs !== undefined && Number.isFinite(meta.timeoutMs) && meta.timeoutMs > 0
            ? Date.now() + meta.timeoutMs
            : undefined);
        if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
          resolve('deny');
          return;
        }
        this.clearAutoSummaryTimer();
        this.app.lifecycleHooks.notifyPermissionWaiting({
          requestId: request.requestId,
          toolName: request.toolName,
          inferredKind,
          ...(request.title ? { title: request.title } : {}),
          domainSlug: this.domain.slug,
          ...(source?.workSessionId ? { workSessionId: source.workSessionId } : {}),
          ...(source?.sessionCode ? { sessionCode: source.sessionCode } : {}),
          ...(source?.sessionId ? { sessionId: source.sessionId } : {}),
        });
        if (source?.workSessionId) {
          this.app.workSessionRunner.setWaitingApproval(source.workSessionId, true);
        } else if (source?.sessionId === this.mainSession.id) {
          this.app.mainRunner.setWaitingApproval(this.domain.id, true);
        }
        this.approvalSeq += 1;
        const prefix = source?.sessionCode
          ? `[${source.sessionCode}] `
          : source?.sessionKind === 'main'
            ? '[MAIN] '
            : '';
        const releaseBlocked = this.herdr.enterBlocked(
          `${prefix}${this.formatApprovalBlockedMessage(request, inferredKind)}`,
        );
        const entry: PendingApprovalEntry = {
          id: `apr_${this.approvalSeq}`,
          ...(source?.workSessionId ? { workSessionId: source.workSessionId } : {}),
          ...(source?.sessionCode ? { sessionCode: source.sessionCode } : {}),
          ...(source?.sessionTitle ? { sessionTitle: source.sessionTitle } : {}),
          ...(source?.sessionId ? { sessionId: source.sessionId } : {}),
          ...(source?.sessionKind ? { sessionKind: source.sessionKind } : {}),
          request,
          inferredKind,
          resolve,
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
          expired: false,
          settled: false,
          releaseBlocked,
        };
        if (meta?.signal) {
          const onAbort = () => {
            const abortReason =
              meta.signal?.reason instanceof Error
                ? meta.signal.reason.name === 'ApprovalWaitTimeoutError'
                  ? 'approval_wait_timeout'
                  : meta.signal.reason.message
                : typeof meta.signal?.reason === 'string'
                  ? meta.signal.reason
                  : 'approval_wait_timeout';
            this.expireOrInvalidateApproval(entry, abortReason);
          };
          meta.signal.addEventListener('abort', onAbort, { once: true });
          entry.cleanupAbort = () => {
            meta.signal?.removeEventListener('abort', onAbort);
          };
        }
        if (expiresAtMs !== undefined) {
          // When caller provides an authoritative AbortSignal (e.g. HarnixBridge timeout),
          // add a small grace buffer so the caller's timeout error & abort signal fire first,
          // while still guaranteeing cleanup if no abort arrives.
          const delayMs = Math.max(1, expiresAtMs - Date.now() + (meta?.signal ? 50 : 0));
          const timer = setTimeout(() => {
            entry.expireTimer = undefined;
            this.expireOrInvalidateApproval(entry, 'approval_wait_timeout');
          }, delayMs);
          timer.unref?.();
          entry.expireTimer = timer;
        }
        this.approvalQueue.push(entry);
        this.pumpApprovalQueue();
        const deferredBehindOverlay =
          !this.closed &&
          !entry.settled &&
          !entry.expired &&
          this.tui.hasOverlay() &&
          !(this.activeApprovalOverlay && this.activeOverlay === this.activeApprovalOverlay);
        if (deferredBehindOverlay) {
          const pendingCount = this.approvalQueue.length + (this.activeApprovalEntry ? 1 : 0);
          if (pendingCount > 0) {
            const target = this.formatApprovalRedactedTarget(entry.request);
            const notice = t('tui.approval.queuedBehindOverlay', {
              target: `${prefix}${target}`,
              count: pendingCount,
            });
            if (notice && this.copyNoticeText !== notice) {
              this.showTransientStatusNotice(notice, 6000);
            }
          }
        }
        this.refreshUi({
          dirtySessions: Boolean(source?.workSessionId),
          dirtyInbox: false,
          dirtyCompletions: false,
        });
      });
  }

  private buildMainMcpBridgeSync(ipc: OrcIpcServer | undefined): (session: Session) => SessionMcpBridgePayload | undefined {
    return (session: Session) => {
      const server = (ipc?.url && ipc?.configPath ? ipc : undefined) ?? this.ipcServer;
      if (!server?.url || !server?.configPath) return undefined;
      const scope: IpcContextScope = { sessionId: session.id };
      return {
        mcpServers: [server.buildMcpServerConfig(resolveOrcBinPath(), scope)],
        extraEnvOverrides: server.buildEnvOverrides(scope),
      };
    };
  }

  private buildTaskWorkerMcpBridgeSync(
    ipc: OrcIpcServer | undefined,
  ): (ws: WorkSession, task: SessionTask) => SessionMcpBridgePayload | undefined {
    return (ws: WorkSession, task: SessionTask) => {
      const server = (ipc?.url && ipc?.configPath ? ipc : undefined) ?? this.ipcServer;
      if (!server?.url || !server?.configPath) return undefined;
      const scope: IpcContextScope = {
        ...(task.workerSessionId ? { sessionId: task.workerSessionId } : {}),
        workSessionId: ws.id,
        sessionCode: ws.code,
        taskKey: task.key ?? task.id,
      };
      return {
        mcpServers: [server.buildMcpServerConfig(resolveOrcBinPath(), scope)],
        extraEnvOverrides: server.buildEnvOverrides(scope),
      };
    };
  }

  private buildWorkSessionMcpBridgeSync(ipc: OrcIpcServer | undefined): (ws: WorkSession) => SessionMcpBridgePayload | undefined {
    return (ws: WorkSession) => {
      const server = (ipc?.url && ipc?.configPath ? ipc : undefined) ?? this.ipcServer;
      if (!server?.url || !server?.configPath) return undefined;
      const scope: IpcContextScope = {
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
      };
      return {
        mcpServers: [server.buildMcpServerConfig(resolveOrcBinPath(), scope)],
        extraEnvOverrides: server.buildEnvOverrides(scope),
      };
    };
  }

  private buildWorkSessionMcpBridgeLazy(): (
    ws: WorkSession,
  ) => Promise<SessionMcpBridgePayload | undefined> {
    return async (ws: WorkSession) => {
      if (this.closed || this.app.isClosed()) return undefined;
      const ipc = await this.ensureIpcServer().catch(() => undefined);
      if (this.closed || this.app.isClosed()) return undefined;
      return this.buildWorkSessionMcpBridgeSync(ipc)(ws);
    };
  }

  private buildTaskWorkerMcpBridgeLazy(): (
    ws: WorkSession,
    task: SessionTask,
  ) => Promise<SessionMcpBridgePayload | undefined> {
    return async (ws: WorkSession, task: SessionTask) => {
      if (this.closed || this.app.isClosed()) return undefined;
      const ipc = await this.ensureIpcServer().catch(() => undefined);
      if (this.closed || this.app.isClosed()) return undefined;
      return this.buildTaskWorkerMcpBridgeSync(ipc)(ws, task);
    };
  }

  private handleMainRunnerEvent(ev: MainRunnerEvent): void {
    if (this.closed) return;
    if (ev.kind === 'commands_updated') {
      if (ev.domainId === this.domain.id) {
        this.acpCommands = ev.commands;
        this.completionsDirty = true;
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: true });
      }
      return;
    }
    if (ev.kind === 'stream_delta') {
      this.scheduleStreamRedraw();
      return;
    }
    if (ev.kind === 'started') {
      if (
        !this.activeWorkSession &&
        !this.attachedTask &&
        ev.view.domainId === this.domain.id &&
        !this.feed.hasAttachedLiveStream(ev.view.stream)
      ) {
        this.feed.attachBackgroundLiveView(
          {
            userInput: ev.view.userInput,
            ...(ev.view.activatedSkills ? { activatedSkills: ev.view.activatedSkills } : {}),
            ...(ev.view.attachedFiles ? { attachedFiles: ev.view.attachedFiles } : {}),
            ...(ev.view.taskRefs ? { taskRefs: ev.view.taskRefs } : {}),
            startedAt: ev.view.startedAt,
            stream: ev.view.stream,
          },
          this.currentTrackMode(),
          {
            forceUserMessage: true,
            compactUserMessage: true,
            onUserMessageAdded: (item) =>
              this.scheduleMainUserMessageSummary(this.mainSession.id, item),
          },
        );
      }
      this.syncWorkingIndicators();
      this.renderLiveTick();
      return;
    }
    if (ev.kind === 'updated') {
      if (
        !this.activeWorkSession &&
        !this.attachedTask &&
        ev.domainId === this.domain.id &&
        !this.feed.hasAttachedLiveStream(ev.view.stream)
      ) {
        this.feed.attachBackgroundLiveView(
          {
            userInput: ev.view.userInput,
            ...(ev.view.activatedSkills ? { activatedSkills: ev.view.activatedSkills } : {}),
            ...(ev.view.attachedFiles ? { attachedFiles: ev.view.attachedFiles } : {}),
            ...(ev.view.taskRefs ? { taskRefs: ev.view.taskRefs } : {}),
            startedAt: ev.view.startedAt,
            stream: ev.view.stream,
          },
          this.currentTrackMode(),
          {
            forceUserMessage: true,
            compactUserMessage: true,
            onUserMessageAdded: (item) =>
              this.scheduleMainUserMessageSummary(this.mainSession.id, item),
          },
        );
      }
      this.renderLiveTick();
      return;
    }
    if (ev.kind === 'offloaded') {
      this.invalidateTokenUsageCaches();
      this.invalidateDurationCaches(ev.workSession.id);
      this.sessionsDirty = true;
      this.completionsDirty = true;
      this.cancelPendingApprovalsForSession(ev.sessionId);
      const reasonLabel =
        ev.reason === 'workspace_write_attempt'
          ? '检测到写操作，已隔离至 worktree 后台工作会话'
          : ev.reason === 'readonly_step_budget'
            ? '只读步骤超出主会话预算，已自动转入后台工作会话'
            : ev.reason === 'readonly_time_budget'
              ? '只读耗时超出主会话预算，已自动转入后台工作会话'
              : '已手动转入后台工作会话';
      const title = `↳ 已转后台工作会话 ${ev.workSession.code}: ${sanitizeInlineText(ev.workSession.title)}`;
      const body = `${reasonLabel} · 按 Ctrl+R 查看或切换，主会话已释放可继续对话。`;
      if (!this.activeWorkSession && !this.attachedTask && ev.domainId === this.domain.id) {
        this.feed.addNotice('ok', title, body, { dedupKey: `offload:${ev.workSession.id}` });
        this.workspaceLayout.scrollToBottom();
      } else {
        this.appendToSessionFeed(ev.sessionId, (feed) => {
          feed.addNotice('ok', title, body);
        });
      }
      this.syncWorkingIndicators();
      this.refreshUi();
      return;
    }

    // finished
    const finished = ev.event;
    this.invalidateTokenUsageCaches();
    this.invalidateDurationCaches();
    this.cancelPendingApprovalsForSession(finished.sessionId);
    if (finished.domainId === this.domain.id) {
      const latestMain = this.app.store.getSession(finished.sessionId);
      if (latestMain) this.mainSession = latestMain;
      if (!this.activeWorkSession && !this.attachedTask) {
        this.lastDurationMs = finished.durationMs;
      }
    }
    this.sessionsDirty = true;
    this.inboxDirty = true;
    this.completionsDirty = true;
    this.syncWorkingIndicators();

    if (finished.droppedInputs && finished.droppedInputs.length > 0) {
      this.queuedInputs.push(...finished.droppedInputs);
    }
    const consumedAutoSummaryYieldCancel =
      finished.domainId === this.domain.id &&
      finished.outcome === 'cancelled' &&
      this.autoSummaryYieldedCancelPending;
    if (finished.domainId === this.domain.id && this.autoSummaryYieldedCancelPending) {
      this.autoSummaryYieldedCancelPending = false;
    }
    if (
      (finished.outcome === 'cancelled' || finished.outcome === 'failed') &&
      !consumedAutoSummaryYieldCancel &&
      !this.closed &&
      this.queuedInputs.length > 0
    ) {
      this.handleInterruptedQueue(finished.outcome === 'cancelled' ? 'cancelled' : 'error');
    }

    this.refreshUi();

    if (
      (finished.outcome === 'completed' ||
        finished.outcome === 'offloaded' ||
        consumedAutoSummaryYieldCancel) &&
      !this.closed &&
      !this.tui.hasOverlay()
    ) {
      if (this.queuedInputs.length > 0) {
        this.scheduleQueueDrain();
      } else {
        this.scheduleAutoSummary();
      }
    }
  }

  private handleWorkSessionServiceEvent(ev: WorkSessionServiceEvent): void {
    if (this.closed) return;
    if (ev.kind === 'title_updated') {
      if (this.activeWorkSession?.id === ev.session.id) {
        this.activeWorkSession = ev.session;
      }
      this.feed.updateWorkSessionTitle(ev.session.code, ev.previousTitle, ev.session.title);
      const codeKey = ev.session.code.trim().toLowerCase();
      const cleanPrev = sanitizeInlineText(ev.previousTitle).trim();
      const cleanNext = sanitizeInlineText(ev.session.title).trim();
      for (const [sid, cached] of this.feedCacheBySessionId.entries()) {
        let changed = false;
        const nextItems = cached.items.map((item) => {
          if (item.kind === 'user' && item.tasks && item.tasks.length > 0) {
            let tChanged = false;
            const nextTasks = item.tasks.map((ref) => {
              if (ref.code.trim().toLowerCase() === codeKey && ref.title !== cleanNext) {
                tChanged = true;
                return { ...ref, title: cleanNext };
              }
              return ref;
            });
            if (tChanged) {
              changed = true;
              return { ...item, tasks: nextTasks };
            }
          } else if (
            item.kind === 'notice' &&
            cleanPrev &&
            item.title.includes(ev.session.code) &&
            item.title.includes(cleanPrev)
          ) {
            changed = true;
            return { ...item, title: item.title.replace(cleanPrev, cleanNext) };
          }
          return item;
        });
        if (changed) {
          this.feedCacheBySessionId.set(sid, { ...cached, items: nextItems });
        }
      }
      this.sessionsDirty = true;
      this.inboxDirty = true;
      this.completionsDirty = true;
      this.refreshUi({ dirtySessions: true, dirtyInbox: true, dirtyCompletions: true });
    }
  }

  private handleWorkSessionRunnerEvent(ev: WorkSessionRunnerEvent): void {
    if (this.closed) return;
    if (ev.kind === 'commands_updated') {
      if (this.activeWorkSession?.id === ev.workSessionId) {
        this.acpCommands = ev.commands;
        this.completionsDirty = true;
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: true });
      }
      return;
    }
    if (ev.kind === 'stream_delta') {
      if (!ev.view.suspectedStuck) {
        this.notifiedStuckAlertKeyBySessionId.delete(ev.workSessionId);
      }
      this.scheduleStreamRedraw();
      return;
    }
    if (ev.kind === 'started') {
      if (
        this.activeWorkSession?.id === ev.session.id &&
        !this.attachedTask &&
        !this.feed.hasAttachedLiveStream(ev.view.stream)
      ) {
        this.feed.pruneNoticesByDedupKey('nav:enter-session');
        this.feed.pruneNoticesByDedupKey('nav:queued-followup');
        this.feed.attachBackgroundLiveView(
          ev.view,
          this.currentTrackMode(),
          ev.view.mode === 'turn' ? { forceUserMessage: true } : undefined,
        );
        if (ev.view.queuedFollowUps.length > 0) {
          this.syncQueuedFollowUpNotice(ev.session.code, ev.view.queuedFollowUps);
        }
        this.workspaceLayout.scrollToBottom();
      }
      this.invalidateDurationCaches(ev.session.id);
      this.sessionsDirty = true;
      this.completionsDirty = true;
      this.syncWorkingIndicators();
      this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: true });
      return;
    }
    if (ev.kind === 'permission_resolved') {
      if (ev.outcome === 'deny') {
        this.handleExternalPermissionResolved(ev.requestId, ev.reason);
      }
      return;
    }
    if (ev.kind === 'tasks_updated') {
      this.syncWorkingIndicators();
      this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      return;
    }
    if (ev.kind === 'task_finished') {
      const { task, outcome, error, warnings, sessionCode, workSessionId } = ev.event;
      this.invalidateTokenUsageCaches(workSessionId);
      this.invalidateDurationCaches(workSessionId);
      const key = task.key ?? task.id;
      this.runningSinceByTaskKey.delete(key);
      this.activeToolByTaskKey.delete(key);
      if (task.workerSessionId) {
        this.cancelPendingApprovalsForSession(task.workerSessionId);
        this.clearPermissionApprovals(task.workerSessionId);
      }
      const ws = this.app.store.getWorkSessionById(workSessionId);
      const title =
        outcome === 'completed'
          ? `✓ [${key}] ${task.title}`
          : outcome === 'cancelled'
            ? `⊘ [${key}] ${task.title} cancelled`
            : `✗ [${key}] ${task.title} failed`;
      const detailParts: string[] = [];
      if (task.summary) detailParts.push(task.summary);
      if (error && outcome === 'failed') detailParts.push(`Error: ${error}`);
      if (task.artifacts.length > 0) detailParts.push(`Artifacts: ${task.artifacts.join(', ')}`);
      if (warnings.length > 0) detailParts.push(`Warnings: ${warnings.join('; ')}`);
      const body = detailParts.length > 0 ? detailParts.join('\n') : undefined;
      const tone = outcome === 'completed' ? 'ok' : outcome === 'cancelled' ? 'warn' : 'err';
      if (ws) {
        this.appendToSessionFeed(ws.transcriptSessionId, (feed) => {
          feed.addNotice(tone, `${sessionCode} · ${title}`, body);
        });
      }
      this.syncWorkingIndicators();
      this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: true });
      return;
    }
    if (ev.kind === 'cancelled') {
      this.invalidateTokenUsageCaches(ev.workSessionId);
      this.invalidateDurationCaches(ev.workSessionId);
      this.notifiedStuckAlertKeyBySessionId.delete(ev.workSessionId);
      this.cancelPendingApprovalsForWorkSession(ev.workSessionId);
      this.clearPermissionApprovals(ev.workSessionId);
      if (this.activeWorkSession?.id === ev.workSessionId) {
        this.feed.pruneNoticesByDedupKey('nav:queued-followup');
      }
      this.sessionsDirty = true;
      this.syncWorkingIndicators();
      this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      return;
    }
    if (ev.kind === 'updated') {
      if (!ev.view.stream.usage && this.cachedWorkSessionTokenUsageForId === ev.workSessionId) {
        this.invalidateTokenUsageCaches(ev.workSessionId);
      }
      if (ev.view.suspectedStuck) {
        const verdict =
          ev.view.healthAssessment?.verdict ??
          (ev.view.lastLiveness?.waitingForInput ? 'waiting_input' : 'stuck');
        const blockedChild =
          ev.view.lastLiveness?.blockedChildren?.find((c) => c.waitingForInput) ??
          ev.view.lastLiveness?.blockedChildren?.[0];
        const alertKey = `${verdict}:${blockedChild?.pid ?? 'none'}`;
        if (this.notifiedStuckAlertKeyBySessionId.get(ev.workSessionId) !== alertKey) {
          this.notifiedStuckAlertKeyBySessionId.set(ev.workSessionId, alertKey);
          if (!this.activeWorkSession && !this.attachedTask) {
            const isWaitingInput =
              verdict === 'waiting_input' || Boolean(ev.view.lastLiveness?.waitingForInput);
            const reason =
              ev.view.healthAssessment?.reason ??
              ev.view.lastLiveness?.message ??
              ev.view.stream.livenessNote ??
              '工作会话静默无进展';
            const childHint =
              blockedChild && !reason.includes(String(blockedChild.pid))
                ? ` [${blockedChild.command} · PID ${blockedChild.pid}]`
                : '';
            this.feed.addNotice(
              'warn',
              t('tui.app.stuckTitle', {
                code: ev.sessionCode,
                kind: isWaitingInput ? t('tui.app.stuckWaitingInput') : t('tui.app.stuckDefault'),
              }),
              t('tui.app.stuckBody', {
                reason: sanitizeInlineText(reason),
                childHint,
                code: ev.sessionCode,
              }),
              { dedupKey: `stuck-alert:${ev.workSessionId}` },
            );
          }
        }
      } else {
        this.notifiedStuckAlertKeyBySessionId.delete(ev.workSessionId);
      }
      if (this.activeWorkSession?.id === ev.workSessionId && !this.attachedTask) {
        if (!this.feed.hasAttachedLiveStream(ev.view.stream)) {
          this.feed.pruneNoticesByDedupKey('nav:queued-followup');
          this.feed.attachBackgroundLiveView(ev.view, this.currentTrackMode());
          if (ev.view.queuedFollowUps.length > 0) {
            this.syncQueuedFollowUpNotice(ev.sessionCode, ev.view.queuedFollowUps);
          }
          this.workspaceLayout.scrollToBottom();
        } else {
          this.syncQueuedFollowUpNotice(ev.sessionCode, ev.view.queuedFollowUps);
        }
      }
      this.renderLiveTick();
      return;
    }

    if (ev.kind === 'waiting') {
      return;
    }

    // finished
    const finished = ev.event;
    this.invalidateTokenUsageCaches(finished.session.id);
    this.invalidateDurationCaches(finished.session.id);
    this.notifiedStuckAlertKeyBySessionId.delete(finished.session.id);
    const isTerminalOrAborted =
      finished.outcome === 'cancelled' ||
      finished.session.status === 'done' ||
      finished.session.status === 'cancelled' ||
      finished.session.status === 'failed' ||
      finished.session.status === 'paused';
    if (isTerminalOrAborted) {
      this.cancelPendingApprovalsForWorkSession(finished.session.id);
      this.clearPermissionApprovals(finished.session.id);
      this.clearPermissionApprovals(finished.session.transcriptSessionId);
    } else {
      this.cancelPendingApprovalsForSession(finished.session.transcriptSessionId);
      this.clearPermissionApprovals(finished.session.transcriptSessionId);
    }
    if (this.activeWorkSession?.id === finished.session.id) {
      this.activeWorkSession = finished.session;
      this.feed.pruneNoticesByDedupKey('nav:queued-followup');
    }
    if (finished.droppedFollowUps && finished.droppedFollowUps.length > 0) {
      const preview = finished.droppedFollowUps.map((q) => `• ${q}`).join('\n');
      this.feed.addNotice(
        'warn',
        `工作会话 ${finished.session.code} ${finished.outcome === 'failed' ? '执行失败' : '已中止'}，${finished.droppedFollowUps.length} 条排队追加指令未执行`,
        preview,
      );
      if (
        this.activeWorkSession?.id === finished.session.id &&
        !this.composer.editor.getText().trim()
      ) {
        this.composer.editor.setText(finished.droppedFollowUps.join('\n'));
      }
    }
    this.sessionsDirty = true;
    this.inboxDirty = true;
    this.completionsDirty = true;
    this.syncWorkingIndicators();
    if (finished.outcome !== 'cancelled' && finished.handoff) {
      this.scheduleAutoSummary();
    }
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
    if (this.activeApprovalEntry || this.approvalQueue.length > 0) return false;
    if (this.queuedInputs.length > 0) return false;
    if (this.composer.editor.getText().trim().length > 0) return false;
    return !this.activeWorkSession && !this.attachedTask;
  }

  private scheduleAutoSummary(): void {
    if (!this.isEligibleForAutoSummary()) return;
    const candidates = this.app.handoffs
      .listUnsummarizedPending(this.domain.slug)
      .filter((h) => !this.autoSummaryAttemptedIds.has(h.id));
    if (candidates.length === 0) return;

    this.clearAutoSummaryTimer();
    const delayMs = Math.max(
      0,
      this.options.autoSummaryDebounceMs ?? DEFAULT_AUTO_SUMMARY_DEBOUNCE_MS,
    );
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
    this.autoSummaryYielded = false;
    this.autoSummaryActiveHandoffIds = ids;
    let runPromise: Promise<void> | undefined;
    runPromise = (async () => {
      try {
        await this.digestHandoffsInMainSession(ids, { autoSummary: true });
      } finally {
        const wasYielded = this.autoSummaryYielded;
        this.autoSummaryRunning = false;
        this.autoSummaryActiveHandoffIds = [];
        if (this.autoSummaryRunPromise === runPromise) {
          this.autoSummaryRunPromise = undefined;
        }
        if (wasYielded && !this.closed) {
          this.scheduleAutoSummary();
        }
      }
    })();
    this.autoSummaryRunPromise = runPromise;
    await runPromise;
  }

  private async yieldAutoSummaryForUserInput(): Promise<boolean> {
    if (!this.autoSummaryRunning) return false;
    const mainLive = this.app.mainRunner.getLiveView(this.domain.id);
    if (mainLive && mainLive.stream.text.trim().length > 0) {
      return false;
    }
    const activeIds = [...this.autoSummaryActiveHandoffIds];
    this.autoSummaryYielded = true;
    for (const id of activeIds) {
      this.autoSummaryAttemptedIds.delete(id);
    }
    this.autoSummaryActiveHandoffIds = [];
    this.clearAutoSummaryTimer();
    if (mainLive || this.app.mainRunner.isRunning(this.domain.id)) {
      this.autoSummaryYieldedCancelPending = true;
      const cancelRes = this.app.mainRunner.cancelDomain(this.domain.id);
      if (!cancelRes.cancelled) {
        this.autoSummaryYieldedCancelPending = false;
      }
      this.cancelPendingApprovalsForSession(this.mainSession.id);
    }
    const pending = this.autoSummaryRunPromise;
    if (pending) {
      await Promise.race([
        pending.catch(() => {}),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 150);
          timer.unref?.();
        }),
      ]);
    }
    return true;
  }

  private returnToMainSession(options?: { readonly silent?: boolean }): void {
    this.activeWorkSession = undefined;
    this.attachedTask = undefined;
    this.loadActiveSessionHistory();
    this.refreshUi();
    if (!options?.silent) {
      this.scheduleAutoSummary();
    }
  }

  private openTaskInboxOverlay(options?: {
    readonly initialHandoffId?: string;
    readonly initialSessionCode?: string;
  }): void {
    const initialData = this.buildInboxData();
    const skillNames = (this.workspaceSnapshot?.skills ?? []).map((s) => s.name);
    const quickPromptNames = this.app.quickPrompts.list().map((q) => q.name);
    const overlay = new TaskInboxOverlayComponent(
      initialData,
      (action) => this.handleInboxAction(action),
      () => this.tui.requestRender(),
      {
        tui: this.tui,
        autocompleteProvider: this.inboxAutocomplete,
        skillNames,
        quickPromptNames,
        initialHistory: this.inboxReplyHistory,
        ...(options?.initialHandoffId ? { initialHandoffId: options.initialHandoffId } : {}),
        ...(options?.initialSessionCode ? { initialSessionCode: options.initialSessionCode } : {}),
        onSelectionChanged: (handoff) => {
          this.inboxAutocomplete.update(this.buildInboxCompletionSources(handoff));
        },
      },
    );
    this.inboxAutocomplete.update(
      this.buildInboxCompletionSources(overlay.getSelectedHandoff() ?? initialData.handoffs[0]),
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
    sessionCode: string,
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
      const targetSession = this.app.store.getWorkSessionByRef(sessionCode);
      const cwd = targetSession?.cwd ?? this.currentCwd();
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

      const replyWithPromptTemplate = async (tplName: string, tplArgs: string): Promise<void> => {
        const targetSession = this.app.store.getWorkSessionByRef(sessionCode);
        try {
          const expanded = await this.app.workspace.expandPromptTemplate(
            targetSession?.cwd ?? this.currentCwd(),
            tplName,
            tplArgs,
          );
          await this.replyToWorkSessionInBackground(sessionCode, expanded.prompt);
          this.refreshOrCloseInboxOverlay();
        } catch (err) {
          overlay?.setFeedback({
            level: 'err',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      };

      const runInboxSlashWithFeedback = async (): Promise<void> => {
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
      };

      if (cmdName.startsWith('tpl:')) {
        await replyWithPromptTemplate(cmdName.slice(4), rest);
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
        await replyWithPromptTemplate(tplName, tplArgs);
        return;
      }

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

      if (cmdName === 'session') {
        await this.handleInboxSessionCommand(sessionCode, rest, overlay);
        return;
      }

      if (isSessionContextShorthandCommand(cmdName)) {
        this.handleInboxCurrentSessionShorthand(sessionCode, cmdName, rest, overlay);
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
        if (lower === 'sessions' || lower === 'tasks' || lower === 'archive') {
          this.closeOverlay();
          this.openBoardOverlay(lower);
          return;
        }
        overlay?.setFeedback({
          level: 'warn',
          message: '用法：$board [sessions | tasks | archive]',
        });
        return;
      }

      if (cmdName === 'setting' || cmdName === 'settings') {
        const resolved = resolveSettingCommand(rest);
        const opensModal =
          resolved.kind === 'hub' ||
          (resolved.kind === 'delegate' &&
            (resolved.targetCommand === 'role' ||
              resolved.targetCommand === 'preset' ||
              resolved.targetCommand === 'provider') &&
            !resolved.targetRest);
        if (opensModal) {
          if (this.busy) {
            overlay?.setFeedback({
              level: 'warn',
              message: '主会话正忙，请直接传子命令参数（如 $setting show / $setting output minimal）',
            });
            return;
          }
          this.closeOverlay();
          await this.handleSlashCommand(trimmed);
          return;
        }
        await runInboxSlashWithFeedback();
        return;
      }

      if (cmdName === 'qp' || cmdName === 'quick-prompt') {
        await runInboxSlashWithFeedback();
        const parsedQp = parseQuickPromptCommandArgs(rest);
        if (this.activeInboxOverlay === overlay) {
          if (parsedQp.kind === 'list') {
            const names = this.app.quickPrompts.list().map((i) => `${QUICK_PROMPT_PREFIX}${i.name}`);
            overlay?.setFeedback({
              level: 'info',
              message: `快捷提示词 (${names.length}): ${names.join('  ')}`,
            });
          } else if (parsedQp.kind === 'show') {
            const item = this.app.quickPrompts.get(parsedQp.name);
            if (item) {
              const compact = item.content.replace(/\s+/gu, ' ').trim();
              overlay?.setFeedback({
                level: 'info',
                message: `${QUICK_PROMPT_PREFIX}${item.name}: ${compact}`,
              });
            }
          }
        }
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
        await runInboxSlashWithFeedback();
        return;
      }

      overlay?.setFeedback({
        level: 'warn',
        message: `弹窗内暂不支持命令 $${cmdName}，敲 $ 查看当前工作会话的快捷处置与可用命令。`,
      });
    }
  }

  private handleInboxCurrentSessionShorthand(
    selectedSessionCode: string,
    cmdName: SessionContextShorthandName,
    rest: string,
    overlay: TaskInboxOverlayComponent | undefined,
  ): void {
    const target = this.app.store.getWorkSessionByRef(selectedSessionCode);
    if (!target) {
      overlay?.setFeedback({
        level: 'warn',
        message: t('tui.app.taskNotFoundCode', { code: selectedSessionCode }),
      });
      return;
    }

    try {
      switch (cmdName) {
        case 'archive': {
          this.requestArchiveSessionInInbox(target, rest || undefined, overlay);
          return;
        }

        case 'pause': {
          this.pauseSessionInUi(target.code, rest || undefined);
          if (this.activeInboxOverlay === overlay) {
            overlay?.updateData(this.buildInboxData());
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.pausedTask', { code: target.code }),
            });
          }
          return;
        }

        case 'resume': {
          const parsed = parseSessionContextResumeArgs(rest);
          void this.resumeSessionInUi(target.code, {
            ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
            ...(parsed.resetFailed ? { resetFailed: true } : {}),
            keepFocus: true,
          });
          this.refreshOrCloseInboxOverlay();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.resumedTaskBg', { code: target.code }),
            });
          }
          return;
        }

        case 'complete': {
          const summary = stripOptionalLeadingSeparator(rest);
          const res = this.completeSessionInUi(target.code, summary, { keepFocus: true });
          this.refreshOrCloseInboxOverlay();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback(
              res.ok
                ? { level: 'ok', message: t('tui.app.completedTask', { code: res.session.code }) }
                : { level: 'err', message: res.error },
            );
          }
          return;
        }

        case 'cancel': {
          this.cancelSessionInUi(target.code, rest || 'Cancelled from Session Inbox');
          this.refreshOrCloseInboxOverlay();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.cancelledTask', { code: target.code }),
            });
          }
          return;
        }

        case 'rename': {
          if (!rest) {
            overlay?.setFeedback({ level: 'warn', message: t('tui.app.renameUsage') });
            return;
          }
          const renamed = this.app.workSessions.renameWorkSession(target.id, rest);
          if (this.activeWorkSession?.id === renamed.id) {
            this.activeWorkSession = renamed;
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
          this.showSessionOverviewInUi(target.id);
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
            overlay?.setFeedback({ level: 'warn', message: t('tui.app.policyUsage') });
            return;
          }
          const { patch, reason } = parseWorkSessionPolicyArguments(rest);
          const updated = this.app.workSessions.updateWorkSessionPolicy(target.id, patch, {
            ...(reason ? { reason } : {}),
            actor: 'user',
          });
          if (this.activeWorkSession?.id === updated.id) this.activeWorkSession = updated;
          this.refreshUi();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.policyUpdated', {
                code: updated.code,
                tier: updated.policy.style,
                policy: formatWorkSessionPolicyCompact(updated.policy),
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
          const res = this.app.workSessions.transitionWorkSession(
            target.id,
            parseWorkSessionStatusStrict(targetRaw),
            { ...(reason ? { reason } : {}), actor: 'user' },
          );
          if (this.activeWorkSession?.id === res.session.id) this.activeWorkSession = res.session;
          this.refreshUi();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.statusUpdated', {
                code: res.session.code,
                status: res.session.status,
              }),
            });
          }
          return;
        }

        case 'ack': {
          const targets = this.app.handoffs.resolveHandoffsForAction(this.domain.slug, [target.code]);
          if (targets.length === 0) {
            overlay?.setFeedback({
              level: 'info',
              message: t('tui.app.noPendingHandoff', { code: target.code }),
            });
          } else {
            this.dismissHandoffsInUi(targets);
            this.refreshOrCloseInboxOverlay();
            if (this.activeInboxOverlay === overlay) {
              overlay?.setFeedback({
                level: 'ok',
                message: t('tui.app.markedRead', { code: target.code }),
              });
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

  private async handleInboxSessionCommand(
    selectedSessionCode: string,
    rest: string,
    overlay: TaskInboxOverlayComponent | undefined,
  ): Promise<void> {
    if (!rest) {
      overlay?.setFeedback({
        level: 'info',
        message: t('tui.app.inboxTaskUsage', { code: selectedSessionCode }),
      });
      return;
    }

    const sp = rest.indexOf(' ');
    const sub = (sp >= 0 ? rest.slice(0, sp) : rest).toLowerCase();
    const arg = sp >= 0 ? rest.slice(sp + 1).trim() : '';

    const resolveTarget = (
      rawQuery: string,
      archived: SessionArchiveFilter = 'exclude',
    ): WorkSession | undefined => {
      const q = rawQuery.trim();
      if (!q) return this.app.store.getWorkSessionByRef(selectedSessionCode);
      const resolved = this.app.workSessions.resolveWorkSessionQuery(q, {
        domainSlug: this.domain.slug,
        archived,
      });
      if (resolved.kind === 'exact' || resolved.kind === 'unique') return resolved.session;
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

    const splitLeadingSessionRef = (
      raw: string,
    ): { exact: WorkSession | undefined; tail: string | undefined } => {
      const argSp = raw.indexOf(' ');
      const firstTok = argSp >= 0 ? raw.slice(0, argSp) : raw;
      const tail = argSp >= 0 ? raw.slice(argSp + 1).trim() || undefined : undefined;
      return { exact: this.app.store.getWorkSessionByRef(firstTok), tail };
    };

    try {
      if (sub === 'archive') {
        let target: WorkSession | undefined;
        let reason: string | undefined;
        if (!arg) {
          target = this.app.store.getWorkSessionByRef(selectedSessionCode);
        } else {
          const { exact, tail } = splitLeadingSessionRef(arg);
          if (exact) {
            target = exact;
            reason = tail;
          } else {
            target = resolveTarget(arg, 'exclude');
          }
        }
        if (!target) return;
        this.requestArchiveSessionInInbox(target, reason, overlay);
        return;
      }

      if (sub === 'unarchive') {
        const target = resolveTarget(arg, 'only');
        if (!target) return;
        const restored = this.unarchiveSessionInUi(target.code);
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
          overlay?.setFeedback({ level: 'warn', message: t('tui.app.busyArchiveBlocked') });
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
        overlay?.setFeedback({ level: 'warn', message: t('tui.app.deleteArchiveOnly') });
        return;
      }

      if (sub === 'complete') {
        if (!arg) {
          this.completeSessionInUi(selectedSessionCode, undefined, { keepFocus: true });
          this.refreshOrCloseInboxOverlay();
          if (this.activeInboxOverlay === overlay) {
            overlay?.setFeedback({
              level: 'ok',
              message: t('tui.app.completedTask', { code: selectedSessionCode }),
            });
          }
          return;
        }
        const sepIdx = arg.indexOf('::');
        const head = (sepIdx >= 0 ? arg.slice(0, sepIdx) : arg).trim();
        const sepSummary = sepIdx >= 0 ? arg.slice(sepIdx + 2).trim() || undefined : undefined;
        const { exact, tail: restAfterFirst } = splitLeadingSessionRef(head);
        const targetCode = exact ? exact.code : selectedSessionCode;
        const summary = exact ? (sepSummary ?? restAfterFirst) : (sepSummary ?? arg);
        this.completeSessionInUi(targetCode, summary, { keepFocus: true });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: t('tui.app.completedTask', { code: targetCode }),
          });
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
        const target = head
          ? resolveTarget(head, 'all')
          : this.app.store.getWorkSessionByRef(selectedSessionCode);
        if (!target) return;
        void this.resumeSessionInUi(target.code, {
          ...(resumePrompt ? { prompt: resumePrompt } : {}),
          ...(retryFailed ? { resetFailed: true } : {}),
          keepFocus: true,
        });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: t('tui.app.resumedTaskBg', { code: target.code }),
          });
        }
        return;
      }

      if (sub === 'pause') {
        let targetCode = selectedSessionCode;
        let reason: string | undefined;
        if (arg) {
          const { exact, tail } = splitLeadingSessionRef(arg);
          if (exact) {
            targetCode = exact.code;
            reason = tail;
          } else {
            reason = arg;
          }
        }
        this.pauseSessionInUi(targetCode, reason);
        if (this.activeInboxOverlay === overlay) {
          overlay?.updateData(this.buildInboxData());
          overlay?.setFeedback({
            level: 'ok',
            message: t('tui.app.pausedTask', { code: targetCode }),
          });
        }
        return;
      }

      if (sub === 'cancel') {
        let target: WorkSession | undefined = this.app.store.getWorkSessionByRef(selectedSessionCode);
        let reason: string | undefined;
        if (arg) {
          const { exact, tail } = splitLeadingSessionRef(arg);
          if (exact) {
            target = exact;
            reason = tail;
          } else {
            reason = arg;
          }
        }
        if (!target) return;
        this.cancelSessionInUi(target.code, reason ?? 'Cancelled from Session Inbox');
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: `${this.formatInboxTargetPrefix(target.code, target.title)} 已取消工作会话`,
          });
        }
        return;
      }

      if (sub === 'rename') {
        if (!arg) {
          overlay?.setFeedback({ level: 'warn', message: '用法：$session rename [code] <新标题>' });
          return;
        }
        const argSp = arg.indexOf(' ');
        const firstTok = argSp >= 0 ? arg.slice(0, argSp) : arg;
        const restTitle = argSp >= 0 ? arg.slice(argSp + 1).trim() : '';
        const exact = restTitle ? this.app.store.getWorkSessionByRef(firstTok) : undefined;
        const targetCode = exact ? exact.code : selectedSessionCode;
        const nextTitle = exact ? restTitle : arg;
        const renamed = this.app.workSessions.renameWorkSession(targetCode, nextTitle);
        if (this.activeWorkSession?.id === renamed.id) {
          this.activeWorkSession = renamed;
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
          overlay?.setFeedback({ level: 'warn', message: '用法：$session reply [code] <回复内容>' });
          return;
        }
        const sepIdx = arg.indexOf('::');
        let targetCode = selectedSessionCode;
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
          const exact = tail ? this.app.store.getWorkSessionByRef(firstTok) : undefined;
          if (exact) {
            targetCode = exact.code;
            prompt = tail;
          }
        }
        if (!prompt) {
          overlay?.setFeedback({ level: 'warn', message: '用法：$session reply [code] <回复内容>' });
          return;
        }
        await this.replyToWorkSessionInBackground(targetCode, prompt);
        this.refreshOrCloseInboxOverlay();
        return;
      }

      if (sub === 'show') {
        const target = arg
          ? resolveTarget(arg, 'all')
          : this.app.store.getWorkSessionByRef(selectedSessionCode);
        if (!target) return;
        this.showSessionOverviewInUi(target.id);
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
        const target = this.app.store.getWorkSessionByRef(selectedSessionCode);
        if (!target || !arg) {
          overlay?.setFeedback({
            level: 'warn',
            message: '用法：$session policy <style=...|preset=...|gate=...|verify=...|worktree=...>',
          });
          return;
        }
        const { patch, reason } = parseWorkSessionPolicyArguments(arg);
        const updated = this.app.workSessions.updateWorkSessionPolicy(target.id, patch, {
          ...(reason ? { reason } : {}),
          actor: 'user',
        });
        if (this.activeWorkSession?.id === updated.id) this.activeWorkSession = updated;
        this.refreshUi();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: `已更新 ${updated.code} 策略 → ${formatWorkSessionPolicyCompact(updated.policy)}`,
          });
        }
        return;
      }

      if (sub === 'status' || sub === 'transition') {
        const target = this.app.store.getWorkSessionByRef(selectedSessionCode);
        if (!target || !arg) {
          overlay?.setFeedback({ level: 'warn', message: '用法：$session status <nextStatus> [reason]' });
          return;
        }
        const argSp = arg.indexOf(' ');
        const targetRaw = argSp >= 0 ? arg.slice(0, argSp) : arg;
        const reason = argSp >= 0 ? arg.slice(argSp + 1).trim() : undefined;
        const res = this.app.workSessions.transitionWorkSession(
          target.id,
          parseWorkSessionStatusStrict(targetRaw),
          { ...(reason ? { reason } : {}), actor: 'user' },
        );
        if (this.activeWorkSession?.id === res.session.id) this.activeWorkSession = res.session;
        this.refreshUi();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: `${res.session.code} 状态 → ${res.session.status}`,
          });
        }
        return;
      }

      if (sub === 'ack') {
        const refs = arg ? arg.split(/[\s,]+/u).filter(Boolean) : [selectedSessionCode];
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
              message: `已标记已读：${targets.map((h) => h.sessionCode).join(', ')}`,
            });
          }
        }
        return;
      }

      if (sub === 'use' || sub === 'open') {
        if (this.busy) {
          overlay?.setFeedback({
            level: 'warn',
            message: '主会话正忙，暂不能切离当前视图；可先按 Ctrl+O 在弹窗内查看完整上下文。',
          });
          return;
        }
        const target = arg
          ? resolveTarget(arg, 'exclude')
          : this.app.store.getWorkSessionByRef(selectedSessionCode);
        if (!target) return;
        this.closeOverlay();
        this.selectEntity({ kind: 'work_session', id: target.code });
        return;
      }

      if (sub === 'digest') {
        this.closeOverlay();
        await this.handleSlashCommand(arg ? `$digest ${arg}` : `$digest ${selectedSessionCode}`);
        return;
      }

      if (sub === 'list') {
        const beforeCount = this.feed.getItems().length;
        await this.handleSlashCommand(`$session ${rest}`);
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
                : `已执行 $session ${rest}`,
          });
        }
        return;
      }

      overlay?.setFeedback({
        level: 'warn',
        message: `处置页暂不支持 $session ${sub}；可用：archive / rename / complete / resume / pause / cancel / show / policy / status / ack / use / archives`,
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

  private formatInboxTargetPrefix(sessionCode: string, knownTitle?: string): string {
    const title = knownTitle ?? this.app.store.getWorkSessionByRef(sessionCode)?.title;
    return formatInboxTargetFeedbackPrefix(sessionCode, title);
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

      case 'local_delivery': {
        const overlay = this.activeInboxOverlay;
        void this.executeLocalDeliveryInUi(action.sessionCode, action.action, {
          ...(action.note ? { note: action.note } : {}),
          source: 'inbox',
          ...(overlay ? { overlay } : {}),
        });
        return;
      }

      case 'approve_plan': {
        const overlay = this.activeInboxOverlay;
        const res = this.approvePlanAndContinueInUi(action.sessionCode, {
          ...(action.note ? { note: action.note } : {}),
          source: 'inbox',
        });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback(
            res.ok
              ? {
                  level: 'ok',
                  message: `${this.formatInboxTargetPrefix(res.session.code, res.session.title)} 已批准方案 v${res.plan.version} 并自动启动后台实施`,
                }
              : { level: 'err', message: res.error },
          );
        }
        return;
      }

      case 'complete_session': {
        const overlay = this.activeInboxOverlay;
        const allowIncompleteClosure =
          this.pendingForceCompleteSessionCode === action.sessionCode;
        this.pendingForceCompleteSessionCode = undefined;
        const res = this.completeSessionInUi(action.sessionCode, action.summary, {
          keepFocus: true,
          ...(allowIncompleteClosure ? { allowIncompleteClosure: true } : {}),
        });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          if (res.ok) {
            overlay?.setFeedback({
              level: 'ok',
              message: `${this.formatInboxTargetPrefix(res.session.code, res.session.title)} 已完成工作会话`,
            });
          } else if (res.gateBlocked && !allowIncompleteClosure) {
            this.pendingForceCompleteSessionCode = action.sessionCode;
            overlay?.setFeedback({
              level: 'warn',
              message: `${res.error} — 再次按 Enter / d 强制结束（标为未完成验收）`,
            });
          } else {
            overlay?.setFeedback({ level: 'err', message: res.error });
          }
        }
        return;
      }

      case 'archive_session': {
        const overlay = this.activeInboxOverlay;
        const target = this.app.store.getWorkSessionByRef(action.sessionCode);
        if (!target) {
          overlay?.setFeedback({
            level: 'warn',
            message: t('tui.app.taskNotFoundCode', { code: action.sessionCode }),
          });
          return;
        }
        this.requestArchiveSessionInInbox(target, action.reason, overlay);
        return;
      }

      case 'confirm_archive_session': {
        const overlay = this.activeInboxOverlay;
        const archived = this.archiveSessionInUi(action.sessionCode, action.reason);
        this.refreshOrCloseInboxOverlay();
        if (archived && this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: t('tui.app.archivedTask', { code: archived.code, title: archived.title }),
          });
        }
        return;
      }

      case 'reply_session': {
        const overlay = this.activeInboxOverlay;
        const targetPrefix = this.formatInboxTargetPrefix(action.sessionCode);
        const resolvedReply = resolveInboxReplyQuickPrompt(this.app.quickPrompts, {
          prompt: action.prompt,
          ...(action.actionId ? { actionId: action.actionId } : {}),
          ...(action.extraNote ? { extraNote: action.extraNote } : {}),
          ...(action.actionPrompt ? { actionPrompt: action.actionPrompt } : {}),
        });
        if (!resolvedReply.ok) {
          overlay?.setFeedback({
            level: 'err',
            message: resolvedReply.error,
          });
          return;
        }
        this.recordInboxHistory(action.extraNote ?? action.prompt);
        void this.replyToWorkSessionInBackground(action.sessionCode, resolvedReply.prompt, {
          ...(action.actionId ? { actionId: action.actionId } : {}),
          ...(action.actionLabel ? { actionLabel: action.actionLabel } : {}),
          ...(resolvedReply.actionPrompt ? { actionPrompt: resolvedReply.actionPrompt } : {}),
          ...(action.turnGrants !== undefined ? { turnGrants: action.turnGrants } : {}),
          ...(action.autoWrap !== undefined ? { autoWrap: action.autoWrap } : {}),
          source: 'inbox',
        });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          const choiceLabel =
            action.actionId && action.actionLabel
              ? `[${action.actionId}] ${action.actionLabel}`
              : action.actionLabel;
          overlay?.setFeedback({
            level: 'ok',
            message: choiceLabel
              ? `${targetPrefix} 已选择处置 ${choiceLabel}`
              : `${targetPrefix} 已发送回复`,
          });
        }
        return;
      }

      case 'resume_session': {
        const overlay = this.activeInboxOverlay;
        const targetPrefix = this.formatInboxTargetPrefix(action.sessionCode);
        void this.resumeSessionInUi(action.sessionCode, {
          ...(action.prompt ? { prompt: action.prompt } : {}),
          ...(action.resetFailed ? { resetFailed: true } : {}),
          keepFocus: true,
        });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({ level: 'ok', message: `${targetPrefix} 已在后台继续` });
        }
        return;
      }

      case 'inspect_session': {
        if (this.busy) {
          this.activeInboxOverlay?.setFeedback({
            level: 'warn',
            message: '当前同步操作执行中，暂不能切换视图；可先按 Ctrl+O 在弹窗内查看上下文。',
          });
          return;
        }
        this.closeOverlay();
        this.selectEntity({ kind: 'work_session', id: action.sessionCode });
        return;
      }

      case 'dismiss_one': {
        const overlay = this.activeInboxOverlay;
        const matched =
          this.app.handoffs
            .listPending(this.domain.slug)
            .find((h) => h.id === action.handoffId) ??
          this.app.handoffs.resolveHandoffsForAction(this.domain.slug, [action.sessionCode])[0];
        const targetPrefix = this.formatInboxTargetPrefix(
          action.sessionCode,
          matched?.sessionTitle,
        );
        if (matched) {
          this.dismissHandoffsInUi([matched]);
        } else {
          this.app.handoffs.markDismissed([action.handoffId], this.domain.slug, {
            kind: 'dismiss',
            label: '标记已读',
          });
          this.refreshUi();
        }
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({ level: 'ok', message: `${targetPrefix} 已标记已读` });
        }
        return;
      }

      case 'cancel_session': {
        const overlay = this.activeInboxOverlay;
        const targetPrefix = this.formatInboxTargetPrefix(action.sessionCode);
        this.cancelSessionInUi(action.sessionCode, action.reason ?? 'Cancelled from Session Inbox');
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({ level: 'ok', message: `${targetPrefix} 已取消工作会话` });
        }
        return;
      }

      case 'post_completion': {
        const overlay = this.activeInboxOverlay;
        const targetPrefix = this.formatInboxTargetPrefix(action.sessionCode);
        const actions = normalizePostCompletionActions(action.actions ?? action.action);
        const labelZh = formatPostCompletionActionsLabelZh(actions);
        const cmdText = formatPostCompletionActionsCommand(actions);
        void this.triggerPostCompletionInUi(action.sessionCode, actions, {
          ...(action.userNote ? { userNote: action.userNote } : {}),
          source: 'inbox',
        });
        this.refreshOrCloseInboxOverlay();
        if (this.activeInboxOverlay === overlay) {
          overlay?.setFeedback({
            level: 'ok',
            message: `${targetPrefix} 已触发 ${labelZh} ($${cmdText})`,
          });
        }
        return;
      }

      case 'open_url': {
        const overlay = this.activeInboxOverlay;
        const result = this.options.urlOpener
          ? this.options.urlOpener(action.url)
          : openUrlInBrowser(action.url);
        if (result.ok) {
          overlay?.setFeedback({
            level: 'ok',
            message: t('tui.inbox.urlOpened', { label: action.label || action.url }),
          });
        } else if (result.reason === 'headless') {
          const copyRes = this.options.clipboardWriter
            ? this.options.clipboardWriter(action.url)
            : copyTextToClipboard(action.url, {
                writeTerminal: (seq) => this.tui.terminal.write(seq),
                enableNativeFallback: !this.options.terminal,
              });
          overlay?.setFeedback({
            level: 'warn',
            message:
              copyRes.osc52Sent || copyRes.nativeAttempted
                ? t('tui.inbox.urlOpenHeadless', { url: action.url })
                : t('tui.inbox.urlOpenHeadlessNoClip', { url: action.url }),
          });
        } else {
          overlay?.setFeedback({
            level: 'warn',
            message: t('tui.inbox.urlOpenFailed', { reason: result.reason ?? 'unknown' }),
          });
        }
        return;
      }

      case 'copy_text': {
        const overlay = this.activeInboxOverlay;
        const copyRes = this.options.clipboardWriter
          ? this.options.clipboardWriter(action.text)
          : copyTextToClipboard(action.text, {
              writeTerminal: (seq) => this.tui.terminal.write(seq),
              enableNativeFallback: !this.options.terminal,
            });
        if (copyRes.osc52Sent || copyRes.nativeAttempted) {
          overlay?.setFeedback({
            level: 'ok',
            message: t('tui.inbox.copiedItem', {
              label: action.label,
              chars: copyRes.charCount,
            }),
          });
        } else {
          overlay?.setFeedback({
            level: 'warn',
            message: t('tui.inbox.copyUnavailable', {
              preview: sanitizeInlineText(action.text).slice(0, 80),
            }),
          });
        }
        return;
      }

      case 'run_command': {
        void this.handleInboxInlineCommand(action.sessionCode, action.rawInput);
        return;
      }

      case 'approve_pending':
      case 'deny_pending': {
        const overlay = this.activeInboxOverlay;
        const outcome: ApprovalOutcome =
          action.type === 'approve_pending' ? 'allow_once' : 'deny';
        const res = this.settlePendingApprovalFromInbox(
          action.requestId,
          action.workSessionId,
          outcome,
        );
        if (this.activeInboxOverlay === overlay) {
          if (res.ok) {
            const prefix = this.formatInboxTargetPrefix(res.sessionCode ?? action.sessionCode);
            overlay?.setFeedback({
              level: outcome === 'allow_once' ? 'ok' : 'info',
              message:
                outcome === 'allow_once'
                  ? `${prefix} ${t('tui.inbox.approvalApprovedFeedback', { target: res.target })}`
                  : `${prefix} ${t('tui.inbox.approvalDeniedFeedback', { target: res.target })}`,
            });
          } else {
            overlay?.updateData(this.buildInboxData());
            overlay?.setFeedback({
              level: 'warn',
              message:
                res.reason === 'expired'
                  ? t('tui.inbox.approvalExpiredFeedback')
                  : t('tui.inbox.approvalAlreadySettledFeedback'),
            });
          }
        }
        return;
      }

      case 'open_approval_card': {
        const overlay = this.activeInboxOverlay;
        const res = this.openApprovalCardFromInbox(action.requestId);
        if (!res.ok && this.activeInboxOverlay === overlay) {
          overlay?.updateData(this.buildInboxData());
          overlay?.setFeedback({
            level: 'warn',
            message:
              res.reason === 'expired'
                ? t('tui.inbox.approvalExpiredFeedback')
                : t('tui.inbox.approvalAlreadySettledFeedback'),
          });
        }
        return;
      }
    }
  }

  private settlePendingApprovalFromInbox(
    requestId: string,
    workSessionId: string,
    outcome: 'allow_once' | 'deny',
  ):
    | { readonly ok: true; readonly target: string; readonly sessionCode?: string }
    | { readonly ok: false; readonly reason: 'expired' | 'not_found'; readonly target?: string } {
    const entry = this.findLiveApprovalEntryByRequestId(requestId);
    if (!entry) {
      const expiredRec = this.recentlyExpiredApprovals.get(requestId);
      if (expiredRec) {
        return { ok: false, reason: 'expired', target: expiredRec.target };
      }
      return { ok: false, reason: 'not_found' };
    }

    const isExpiredByClock = entry.expiresAtMs !== undefined && Date.now() >= entry.expiresAtMs;
    if (entry.expired || entry.settled || isExpiredByClock) {
      const target = this.formatApprovalRedactedTarget(entry.request);
      if (!entry.settled) {
        this.expireOrInvalidateApproval(
          entry,
          isExpiredByClock ? 'approval_wait_timeout' : 'approval_invalidated',
        );
      }
      return { ok: false, reason: 'expired', target };
    }

    const target = this.formatApprovalRedactedTarget(entry.request);
    this.cleanupApprovalEntryTimers(entry);
    entry.settled = true;
    if (this.activeApprovalEntry === entry) {
      this.activeApprovalEntry = undefined;
    } else {
      const idx = this.approvalQueue.indexOf(entry);
      if (idx >= 0) {
        this.approvalQueue.splice(idx, 1);
      }
    }
    this.releaseApprovalBlocked(entry);
    this.syncWaitingApprovalFlagsAfterRemoval(entry);
    entry.resolve(outcome);

    const affectedWorkSessionId = entry.workSessionId ?? workSessionId;
    this.refreshUi({
      dirtySessions: Boolean(affectedWorkSessionId),
      dirtyInbox: false,
      dirtyCompletions: false,
    });
    if (affectedWorkSessionId) {
      queueMicrotask(() => {
        if (!this.closed && !this.app.isClosed()) {
          this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
        }
      });
    }
    return {
      ok: true,
      target,
      ...(entry.sessionCode ? { sessionCode: entry.sessionCode } : {}),
    };
  }

  private openApprovalCardFromInbox(
    requestId: string,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: 'expired' | 'not_found' } {
    const entry = this.findLiveApprovalEntryByRequestId(requestId);
    if (!entry) {
      return {
        ok: false,
        reason: this.recentlyExpiredApprovals.has(requestId) ? 'expired' : 'not_found',
      };
    }
    const isExpiredByClock = entry.expiresAtMs !== undefined && Date.now() >= entry.expiresAtMs;
    if (entry.expired || entry.settled || isExpiredByClock) {
      if (!entry.settled) {
        this.expireOrInvalidateApproval(
          entry,
          isExpiredByClock ? 'approval_wait_timeout' : 'approval_invalidated',
        );
      }
      return { ok: false, reason: 'expired' };
    }

    if (this.activeApprovalEntry === entry) {
      this.activeApprovalEntry = undefined;
      this.approvalQueue.unshift(entry);
    } else {
      if (this.activeApprovalEntry) {
        this.approvalQueue.unshift(this.activeApprovalEntry);
        this.activeApprovalEntry = undefined;
      }
      const idx = this.approvalQueue.indexOf(entry);
      if (idx >= 0) {
        this.approvalQueue.splice(idx, 1);
      }
      this.approvalQueue.unshift(entry);
    }

    this.closeOverlay({ replacingOverlay: true });
    this.pumpApprovalQueue();
    return { ok: true };
  }

  private executeMultiReplyQuickActionsInUi(
    handoff: SessionHandoffView,
    actions: readonly SessionQuickAction[],
    extraNote?: string,
  ): void {
    const composed = composeQuickReplySubmission(actions, extraNote);
    if (!composed) return;
    void this.replyToWorkSessionInBackground(handoff.sessionCode, composed.prompt, {
      actionId: composed.actionId,
      actionLabel: composed.actionLabel,
      actionPrompt: composed.prompt,
      ...(composed.turnGrants !== undefined ? { turnGrants: composed.turnGrants } : {}),
      ...(composed.autoWrap !== undefined ? { autoWrap: composed.autoWrap } : {}),
      source: 'do',
    });
  }

  private executeQuickActionInUi(
    handoff: SessionHandoffView,
    action: SessionQuickAction,
    options?: { readonly summaryOverride?: string },
  ): void {
    switch (action.kind) {
      case 'reply': {
        const composed = composeQuickReplySubmission([action], options?.summaryOverride);
        if (!composed) return;
        void this.replyToWorkSessionInBackground(handoff.sessionCode, composed.prompt, {
          actionId: composed.actionId,
          actionLabel: composed.actionLabel,
          actionPrompt: action.prompt ?? composed.prompt,
          ...(composed.turnGrants !== undefined ? { turnGrants: composed.turnGrants } : {}),
          ...(composed.autoWrap !== undefined ? { autoWrap: composed.autoWrap } : {}),
          source: 'do',
        });
        return;
      }
      case 'local_delivery':
        void this.executeLocalDeliveryInUi(handoff.sessionCode, action, {
          ...(options?.summaryOverride ? { note: options.summaryOverride } : {}),
          source: 'do',
        });
        return;
      case 'approve_plan':
        this.approvePlanAndContinueInUi(handoff.sessionCode, {
          ...(options?.summaryOverride ? { note: options.summaryOverride } : {}),
          source: 'do',
        });
        return;
      case 'complete':
        this.completeSessionInUi(handoff.sessionCode, options?.summaryOverride, { keepFocus: true });
        return;
      case 'archive':
        this.requestArchiveSessionInUi(handoff.sessionCode, {
          ...(options?.summaryOverride ? { reason: options.summaryOverride } : {}),
        });
        return;
      case 'resume':
        void this.resumeSessionInUi(handoff.sessionCode, { keepFocus: true });
        return;
      case 'inspect':
        if (this.busy) {
          this.feed.addNotice(
            'warn',
            `Cannot enter ${handoff.sessionCode} while current synchronous command is running`,
            'Press Ctrl+N then Ctrl+O to inspect full context inline.',
          );
          this.refreshUi();
          return;
        }
        this.selectEntity({ kind: 'work_session', id: handoff.sessionCode });
        return;
      case 'dismiss':
        this.dismissHandoffsInUi([handoff]);
        return;
      case 'cancel':
        this.cancelSessionInUi(handoff.sessionCode, 'Cancelled via $do');
        return;
      case 'wrap':
        void this.triggerPostCompletionInUi(handoff.sessionCode, 'unified', {
          ...(options?.summaryOverride ? { userNote: options.summaryOverride } : {}),
          source: 'do',
        });
        return;
      case 'memory':
      case 'better':
        void this.triggerPostCompletionInUi(handoff.sessionCode, action.kind, {
          ...(options?.summaryOverride ? { userNote: options.summaryOverride } : {}),
          source: 'do',
        });
        return;
    }
  }

  private openQuickDispositionPicker(handoffs: readonly SessionHandoffView[]): void {
    const items: PickerItem<{
      readonly handoff: SessionHandoffView;
      readonly action: SessionQuickAction;
    }>[] = [];
    const showPost = this.app.postCompletion.getConfig().showDoneQuickActions;
    let initialSelectedId: string | undefined;
    let initialSelectedIds: string[] | undefined;
    for (let hIdx = 0; hIdx < handoffs.length; hIdx += 1) {
      const h = handoffs[hIdx]!;
      const actions = resolveEffectiveQuickActions(h, {
        includeDonePostCompletionActions: showPost,
      });
      if (hIdx === 0) {
        const { focusIndex, checkedActionIds } = resolveDefaultRecommendedSelection(actions);
        const focusedAction = actions[focusIndex];
        if (focusedAction) {
          initialSelectedId = `${h.id}:${focusedAction.id}`;
        }
        if (checkedActionIds.length > 0) {
          initialSelectedIds = checkedActionIds.map((id) => `${h.id}:${id}`);
        }
      }
      let sawReplyAction = false;
      let addedSystemSeparator = false;
      for (let aIdx = 0; aIdx < actions.length; aIdx += 1) {
        const action = actions[aIdx]!;
        const isReplyLike =
          action.kind === 'reply' || isPostCompletionQuickAction(action);
        let separatorBefore = false;
        if (aIdx === 0 && hIdx > 0) {
          separatorBefore = true;
        }
        if (isReplyLike) {
          sawReplyAction = true;
        } else if (sawReplyAction && !addedSystemSeparator) {
          separatorBefore = true;
          addedSystemSeparator = true;
        }
        items.push({
          id: `${h.id}:${action.id}`,
          group: h.sessionCode,
          label: `${action.id}  ${action.label}`,
          ...(action.recommended ? { badge: '推荐' } : {}),
          meta: h.sessionTitle,
          detail: action.description
            ? `${h.sessionCode} (${h.sessionTitle}) · ${action.description}`
            : `${h.sessionCode} · ${h.sessionTitle}`,
          ...(separatorBefore ? { separatorBefore: true } : {}),
          value: { handoff: h, action },
        });
      }
    }
    const modal = new FuzzyPickerModal(
      'Quick Dispose Pending Sessions ($do)',
      items,
      (picked) => {
        this.closeOverlay();
        this.executeQuickActionInUi(picked.value.handoff, picked.value.action);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      `${handoffs.length} pending session(s) · Tab/Space 多选 · Enter 执行`,
      undefined,
      undefined,
      initialSelectedId,
      {
        ...(initialSelectedIds ? { initialSelectedIds } : {}),
        canToggle: (item) =>
          item.value.action.kind === 'reply' || isPostCompletionQuickAction(item.value.action),
        getIncompatibleReason: (candidate, selected) => {
          const first = selected[0];
          if (first && first.value.handoff.id !== candidate.value.handoff.id) {
            return `多选仅支持同一工作会话（当前已选 ${first.value.handoff.sessionCode}），请先提交或按 Backspace 清空。`;
          }
          if (first) {
            const firstIsPost = isPostCompletionQuickAction(first.value.action);
            const candidateIsPost = isPostCompletionQuickAction(candidate.value.action);
            if (firstIsPost !== candidateIsPost) {
              return '不可混选业务回复与收尾动作（w/s/b），请先提交或按 Backspace 清空。';
            }
          }
          return undefined;
        },
        onSubmitMultiple: (pickedItems) => {
          this.closeOverlay();
          const first = pickedItems[0];
          if (!first) return;
          const pickedActions = pickedItems.map((p) => p.value.action);
          if (pickedActions.every(isPostCompletionQuickAction)) {
            void this.triggerPostCompletionInUi(
              first.value.handoff.sessionCode,
              pickedActions.map((a) => a.kind),
              { source: 'do' },
            );
            return;
          }
          this.executeMultiReplyQuickActionsInUi(first.value.handoff, pickedActions);
        },
      },
    );
    this.openOverlay(modal, '84%');
  }

  private async handleQuickDoCommand(rest: string): Promise<void> {
    const pending = this.getPendingHandoffs(true);
    if (pending.length === 0) {
      this.feed.addNotice(
        'info',
        '当前没有待处置的工作会话汇报。',
        '后台工作会话结束后会汇入收件箱，届时可直接使用 $do 或按 Ctrl+N 处理。',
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

    const matchedHandoff = pending.find(
      (h) => h.sessionCode.toLowerCase() === first.toLowerCase(),
    );

    const tryParseDoPostCompletionFallback = (
      expr: string,
    ): { readonly actions: readonly PostCompletionActionKind[]; readonly note?: string } | undefined => {
      const trimmedExpr = expr.trim();
      if (!trimmedExpr) return undefined;
      const postMatch =
        /^([^\s,+、，&]+(?:\s*[,+、，&]\s*[^\s,+、，&]+)*)(?:\s+([\s\S]*))?$/u.exec(trimmedExpr);
      const parsedPostActions = postMatch?.[1]
        ? parsePostCompletionActions(postMatch[1])
        : undefined;
      if (!parsedPostActions || parsedPostActions.length === 0) return undefined;
      const note = (postMatch?.[2] ?? '').trim();
      return {
        actions: parsedPostActions,
        ...(note ? { note } : {}),
      };
    };

    if (matchedHandoff) {
      const actions = resolveEffectiveQuickActions(matchedHandoff, {
        includeDonePostCompletionActions: this.app.postCompletion.getConfig().showDoneQuickActions,
      });
      if (!tail) {
        this.openQuickDispositionPicker([matchedHandoff]);
        return;
      }
      const parsed = parseQuickActionSelectionSpec(actions, tail);
      if (parsed.kind === 'multi_reply') {
        this.executeMultiReplyQuickActionsInUi(matchedHandoff, parsed.actions, parsed.extraNote);
        return;
      }
      if (parsed.kind === 'multi_post_completion') {
        void this.triggerPostCompletionInUi(matchedHandoff.sessionCode, parsed.actions, {
          ...(parsed.extraNote ? { userNote: parsed.extraNote } : {}),
          source: 'do',
        });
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
          `可用：${formatQuickActionsCompact(actions)}；或使用 $do ${matchedHandoff.sessionCode} <回复内容>`,
        );
        this.refreshUi();
        return;
      }
      const postFallback = tryParseDoPostCompletionFallback(tail);
      if (postFallback) {
        void this.triggerPostCompletionInUi(matchedHandoff.sessionCode, postFallback.actions, {
          ...(postFallback.note ? { userNote: postFallback.note } : {}),
          source: 'do',
        });
        return;
      }
      await this.replyToWorkSessionInBackground(matchedHandoff.sessionCode, tail, { source: 'do' });
      return;
    }

    if (pending.length === 1) {
      const only = pending[0]!;
      const actions = resolveEffectiveQuickActions(only, {
        includeDonePostCompletionActions: this.app.postCompletion.getConfig().showDoneQuickActions,
      });
      const parsed = parseQuickActionSelectionSpec(actions, rest);
      if (parsed.kind === 'multi_reply') {
        this.executeMultiReplyQuickActionsInUi(only, parsed.actions, parsed.extraNote);
        return;
      }
      if (parsed.kind === 'multi_post_completion') {
        void this.triggerPostCompletionInUi(only.sessionCode, parsed.actions, {
          ...(parsed.extraNote ? { userNote: parsed.extraNote } : {}),
          source: 'do',
        });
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
          `可用：${formatQuickActionsCompact(actions)}；或使用 $do ${only.sessionCode} <回复内容>`,
        );
        this.refreshUi();
        return;
      }
      const postFallback = tryParseDoPostCompletionFallback(rest);
      if (postFallback) {
        void this.triggerPostCompletionInUi(only.sessionCode, postFallback.actions, {
          ...(postFallback.note ? { userNote: postFallback.note } : {}),
          source: 'do',
        });
        return;
      }
      this.feed.addNotice(
        'warn',
        `未识别的快捷处置 '${first}'（当前待处置：${only.sessionCode}）`,
        `可用：${formatQuickActionsCompact(actions)}；或使用 $do ${only.sessionCode} <回复内容>`,
      );
      this.refreshUi();
      return;
    }

    const codes = pending.map((h) => h.sessionCode).join(', ');
    this.feed.addNotice(
      'warn',
      `当前有 ${pending.length} 条待处置工作会话（${codes}），请指定编号`,
      `示例：$do ${pending[0]!.sessionCode} ${resolveEffectiveQuickActions(pending[0]!)[0]?.id ?? 'done'}，或直接输入 $do 打开快捷选择器。`,
    );
    this.refreshUi();
  }

  private approvePlanAndContinueInUi(
    sessionRef: string,
    options?: {
      readonly version?: number;
      readonly note?: string;
      readonly noRun?: boolean;
      readonly source?: 'inbox' | 'do' | 'reply';
    },
  ):
    | { readonly ok: true; readonly session: WorkSession; readonly plan: SessionPlan }
    | { readonly ok: false; readonly error: string } {
    try {
      const approved = this.app.workSessions.approvePlan(sessionRef, options?.version);
      const trimmedNote = options?.note?.trim();
      this.app.handoffs.dismissForSession(approved.session.id, {
        kind: 'approve_plan',
        label: `批准方案 v${approved.plan.version}`,
        ...(trimmedNote ? { detail: trimmedNote } : {}),
      });
      if (this.activeWorkSession?.id === approved.session.id) {
        this.activeWorkSession = approved.session;
      }

      if (options?.noRun) {
        this.recordSessionDispositionNotice(
          approved.session,
          'ok',
          `Approved Plan v${approved.plan.version} for ${approved.session.code}`,
          'plan_approval 门禁已解锁（--no-run：未自动续跑）。可手动执行 $split 或继续对话实施。',
        );
        this.refreshUi();
        return { ok: true, session: approved.session, plan: approved.plan };
      }

      const note = options?.note?.trim();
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

      void this.dispatchWorkSessionInBackground(promptLines.join('\n'), {
        sessionRef: approved.session.id,
        displayInput,
        autoCreated: false,
        disposition: {
          actionId: 'approve',
          actionLabel: `批准方案 v${approved.plan.version} 并执行`,
          source: options?.source ?? 'do',
        },
      });
      this.refreshUi();
      return { ok: true, session: approved.session, plan: approved.plan };
    } catch (err) {
      const message = this.formatSessionErrorNotice(sessionRef, err);
      this.feed.addNotice('err', message);
      this.refreshUi();
      return {
        ok: false,
        error: message,
        ...(err instanceof VerificationGateError ? { gateBlocked: true } : {}),
      };
    }
  }

  private formatSessionErrorNotice(sessionRef: string, err: unknown): string {
    const code =
      (err instanceof VerificationGateError ? err.sessionCode : undefined) ??
      this.app.workSessions.getWorkSessionOptional(sessionRef)?.code ??
      (/^S-\d+$/iu.test(sessionRef.trim()) ? sessionRef.trim().toUpperCase() : undefined);
    return formatSessionScopedError(code, err);
  }

  private async executeLocalDeliveryInUi(
    sessionRef: string,
    action: SessionQuickAction,
    options?: {
      readonly note?: string;
      readonly source?: 'inbox' | 'do';
      readonly overlay?: TaskInboxOverlayComponent;
    },
  ): Promise<void> {
    const overlay = options?.overlay;
    const targetPrefix = this.formatInboxTargetPrefix(sessionRef);
    if (overlay && this.activeInboxOverlay === overlay) {
      overlay.setFeedback({
        level: 'ok',
        message: `${targetPrefix} 正在本地直执「${action.label}」…`,
      });
    }
    const res = await executeLocalDeliveryAction({
      sessionRef,
      action,
      handoffs: this.app.handoffs,
      workSessions: this.app.workSessions,
      ...(options?.note ? { note: options.note } : {}),
      triggerAutoWrap: async (completed) => {
        await this.triggerPostCompletionInUi(completed.code, 'unified', {
          ...(options?.note ? { userNote: options.note } : {}),
          source: options?.source ?? 'do',
        });
      },
    });
    if (res.ok) {
      if (res.completedSession && this.activeWorkSession?.id === res.completedSession.id) {
        this.activeWorkSession = res.completedSession;
      }
      if (res.completedSession) {
        this.recordSessionDispositionNotice(
          res.completedSession,
          'ok',
          `Local delivery completed for ${res.completedSession.code}: ${res.completedSession.title}`,
          res.summary,
        );
      } else {
        this.feed.addNotice('ok', res.summary);
      }
      this.refreshOrCloseInboxOverlay();
      if (overlay && this.activeInboxOverlay === overlay) {
        overlay.setFeedback({ level: 'ok', message: `${targetPrefix} ${res.summary}` });
      }
      this.refreshUi();
      return;
    }

    const errMsg = res.error ?? res.summary;
    this.feed.addNotice('err', `${targetPrefix} ${errMsg}`);
    if (overlay && this.activeInboxOverlay === overlay) {
      overlay.setFeedback({ level: 'err', message: `${targetPrefix} ${errMsg}` });
    }
    this.refreshUi();
  }

  private pendingForceCompleteSessionCode: string | undefined;

  private completeSessionInUi(
    sessionRef: string,
    verificationSummary?: string,
    options?: {
      readonly keepFocus?: boolean;
      readonly allowIncompleteClosure?: boolean;
    },
  ):
    | { readonly ok: true; readonly session: WorkSession }
    | { readonly ok: false; readonly error: string; readonly gateBlocked?: boolean } {
    try {
      const completed = this.app.handoffs.completeSessionFromMain(sessionRef, {
        ...(verificationSummary ? { verificationSummary } : {}),
        actor: 'user',
        ...(options?.allowIncompleteClosure ? { allowIncompleteClosure: true } : {}),
      });
      if (this.activeWorkSession?.id === completed.id) {
        this.activeWorkSession = completed;
      }
      const inCompletedSession = !options?.keepFocus && this.activeWorkSession?.id === completed.id;
      const isUnverifiedEarlyClose = Boolean(
        completed.verificationSummary?.includes('[unverified_incomplete_closure]'),
      );
      const baseBody =
        completed.verificationSummary?.trim() ||
        (isUnverifiedEarlyClose ? '已选择处置：手动结束（未完成验收）' : '已选择处置：验收完成');
      const postHint =
        !isUnverifiedEarlyClose && this.app.postCompletion.getConfig().showDoneQuickActions
          ? formatDonePostCompletionHint(completed.code)
          : undefined;
      const mainBody = postHint ? [baseBody, postHint].join('\n') : baseBody;
      const sessionBody = inCompletedSession
        ? [baseBody, ...(postHint ? [postHint] : []), 'Press Ctrl+X to return to Main Session.'].join('\n')
        : mainBody;
      this.recordSessionDispositionNotice(
        completed,
        isUnverifiedEarlyClose ? 'warn' : 'ok',
        isUnverifiedEarlyClose
          ? `Closed incomplete work session ${completed.code} (unverified): ${completed.title}`
          : `Completed work session ${completed.code}: ${completed.title}`,
        mainBody,
        { sessionWindowBody: sessionBody },
      );
      this.refreshUi();
      return { ok: true, session: completed };
    } catch (err) {
      const message = this.formatSessionErrorNotice(sessionRef, err);
      this.feed.addNotice('err', message);
      this.refreshUi();
      return {
        ok: false,
        error: message,
        ...(err instanceof VerificationGateError ? { gateBlocked: true } : {}),
      };
    }
  }

  private async triggerPostCompletionInUi(
    sessionRef: string,
    actionOrActions: PostCompletionActionKind | readonly PostCompletionActionKind[],
    options?: {
      readonly userNote?: string;
      readonly source?: 'inbox' | 'do' | 'reply';
    },
  ): Promise<void> {
    try {
      const target = this.app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
        domainSlug: this.domain.slug,
        archived: 'all',
      });
      const built = this.app.postCompletion.buildPromptForSession(target, actionOrActions, {
        ...(options?.userNote ? { userNote: options.userNote } : {}),
      });
      if (built.effectiveCwd !== target.cwd) {
        this.app.store.updateWorkSession(target.id, { cwd: built.effectiveCwd });
      }
      const trimmedUserNote = options?.userNote?.trim();
      this.app.handoffs.dismissForSession(target.id, {
        kind: 'post_completion',
        label: built.labelZh,
        ...(trimmedUserNote ? { detail: trimmedUserNote } : {}),
      });
      this.app.workSessionRunner.clearPendingAutoWrap(target.id);
      await this.dispatchWorkSessionInBackground(built.prompt, {
        sessionRef: target.id,
        cwd: built.effectiveCwd,
        displayInput: built.displayInput,
        autoCreated: false,
        autoWrapAfterComplete: false,
        includeDeferredTools: true,
        disposition: {
          actionId: built.actionId,
          actionLabel: built.labelZh,
          source: options?.source ?? 'reply',
        },
      });
    } catch (err) {
      this.feed.addNotice('err', this.formatSessionErrorNotice(sessionRef, err));
      this.refreshUi();
    }
  }

  private async handleKbCommandInUi(rest: string): Promise<void> {
    try {
      const res = await executeKbSlashCommand(this.app, {
        domainSlug: this.domain.slug,
        cwd: this.currentCwd(),
        rest,
      });
      this.feed.addNotice(res.ok ? 'ok' : 'warn', res.title, res.body);
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private async handleMcpCommandInUi(rest: string): Promise<void> {
    try {
      const res = await executeMcpSlashCommand(this.app, {
        domainSlug: this.domain.slug,
        rest,
      });
      this.feed.addNotice(res.ok ? 'ok' : 'warn', res.title, res.body);
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private async handleHookCommandInUi(rest: string): Promise<void> {
    try {
      const res = await executeHookSlashCommand(this.app, { rest });
      this.feed.addNotice(res.ok ? 'ok' : 'warn', res.title, res.body);
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private handleSkillCommandInUi(rest: string): void {
    try {
      const res = executeSkillSlashCommand(this.app, { rest });
      this.feed.addNotice(res.ok ? 'ok' : 'warn', res.title, res.body);
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private async handlePostCompletionCommandInUi(rest: string): Promise<void> {
    try {
      const extracted = extractMutationScopeFlags(rest);
      const resolvedScope = resolveInteractiveMutationScope(
        this.app,
        extracted.scopeOpts,
        this.domain,
      );
      const parsed = parsePostCompletionCommand(extracted.rest);
      if (parsed.kind === 'help') {
        this.feed.addNotice(
          'info',
          'Usage: $wrap',
          '  $wrap [check|memory|better|mb|all] [sessionCode] [:: <note>]\n' +
            '  $wrap config | status\n' +
            '  $wrap quick <on|off> --global\n' +
            '  $wrap repo <owner/repo|show|none> --global\n' +
            '  $wrap hook <unified|wrap|memory|better|skill|orc> [--skill <name|none>] [--extra <text|none>] --global',
        );
        this.refreshUi();
        return;
      }
      if (parsed.kind === 'config_show') {
        this.feed.addNotice(
          'info',
          'Post-Completion Workflows ($wrap)',
          formatPostCompletionConfigSummary(this.app.postCompletion.getConfig()),
        );
        this.refreshUi();
        return;
      }
      if (
        parsed.kind === 'toggle_quick_actions' ||
        parsed.kind === 'set_issue_repo' ||
        parsed.kind === 'set_hook'
      ) {
        if (resolvedScope.scope.kind !== 'global') {
          this.feed.addNotice(
            'warn',
            'Post-completion config ($wrap quick/repo/hook) is global-only; pass --global to update global defaults.',
          );
          this.refreshUi();
          return;
        }
        if (parsed.kind === 'toggle_quick_actions') {
          const next = this.app.postCompletion.updateConfig({
            showDoneQuickActions: parsed.enabled,
          });
          this.feed.addNotice(
            'ok',
            `Done quick actions → ${next.showDoneQuickActions ? 'on' : 'off'} ${resolvedScope.scopeTag}`,
          );
          this.refreshUi();
          return;
        }
        if (parsed.kind === 'set_issue_repo') {
          const next = this.app.postCompletion.updateConfig({
            issueRepo: parsed.issueRepo,
          });
          this.feed.addNotice(
            'ok',
            `orc GitHub Issue repo → ${next.issueRepo ?? 'off (local only)'} ${resolvedScope.scopeTag}`,
          );
          this.refreshUi();
          return;
        }
        const next = this.app.postCompletion.updateConfig({
          hook: {
            action: parsed.action,
            ...(parsed.skillName !== undefined ? { skillName: parsed.skillName } : {}),
            ...(parsed.extraInstructions !== undefined
              ? { extraInstructions: parsed.extraInstructions }
              : {}),
          },
        });
        const spec = POST_COMPLETION_ACTION_SPECS[parsed.action];
        this.feed.addNotice(
          'ok',
          `Updated local hook for $${spec.command} ${resolvedScope.scopeTag}`,
          formatPostCompletionConfigSummary(next),
        );
        this.refreshUi();
        return;
      }

      const actions = resolveParsedPostCompletionActions(parsed);
      const cmdText = formatPostCompletionActionsCommand(actions);
      if (parsed.sessionQuery) {
        this.resolveWorkSessionForTuiAction(parsed.sessionQuery, {
          pickerTitle: `Select Session for $${cmdText} (${this.domain.slug})`,
          archived: 'all',
          onResolved: (s) => {
            void this.triggerPostCompletionInUi(s.code, actions, {
              ...(parsed.userNote ? { userNote: parsed.userNote } : {}),
            });
          },
        });
        return;
      }

      if (this.activeWorkSession) {
        await this.triggerPostCompletionInUi(this.activeWorkSession.code, actions, {
          ...(parsed.userNote ? { userNote: parsed.userNote } : {}),
        });
        return;
      }

      const sessions = this.app.workSessions.listWorkSessions(this.domain.slug, false, {
        archived: 'exclude',
      });
      const candidate =
        sessions.find((s) => s.status === 'done') ?? sessions[0];
      if (!candidate) {
        this.feed.addNotice(
          'warn',
          `当前域暂无可收尾的工作会话。用法：$${cmdText} <sessionCode> [:: <备注>]`,
        );
        this.refreshUi();
        return;
      }
      await this.triggerPostCompletionInUi(candidate.code, actions, {
        ...(parsed.userNote ? { userNote: parsed.userNote } : {}),
      });
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private async replyToWorkSessionInBackground(
    sessionRef: string,
    prompt: string,
    disposition?: {
      readonly actionId?: string;
      readonly actionLabel?: string;
      readonly actionPrompt?: string;
      readonly turnGrants?: readonly QuickActionTurnGrant[];
      readonly autoWrap?: boolean;
      readonly source?: 'inbox' | 'do' | 'reply';
    },
  ): Promise<void> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      this.feed.addNotice('warn', 'Usage: $session reply <code|query> <follow-up prompt>');
      this.refreshUi();
      return;
    }
    try {
      const target = this.app.workSessions.getWorkSession(sessionRef);
      const actionId = disposition?.actionId?.trim();
      const actionLabel = disposition?.actionLabel?.trim();
      const dispositionLabel =
        actionId && actionLabel
          ? actionLabel.startsWith(`[${actionId}]`)
            ? actionLabel
            : `[${actionId}] ${actionLabel}`
          : actionLabel
            ? actionLabel
            : actionId
              ? `[${actionId}] 回复续跑`
              : '回复续跑';
      this.app.handoffs.dismissForSession(target.id, {
        kind: 'reply',
        label: dispositionLabel,
        detail: cleanPrompt,
      });
      await this.dispatchWorkSessionInBackground(cleanPrompt, {
        sessionRef: target.id,
        cwd: target.cwd,
        autoCreated: false,
        disposition: disposition ?? { source: 'reply' },
      });
    } catch (err) {
      this.feed.addNotice('err', this.formatSessionErrorNotice(sessionRef, err));
      this.refreshUi();
    }
  }

  async digestHandoffsInMainSession(
    target: 'all' | readonly string[],
    options?: { readonly userNote?: string; readonly autoSummary?: boolean },
  ): Promise<void> {
    if (this.busy || this.app.mainRunner.isRunning(this.domain.id)) {
      if (options?.autoSummary) {
        return;
      }
      let targetSpec: string;
      if (target === 'all') {
        const pendingCodes = this.app.handoffs
          .listPending(this.domain.slug)
          .map((h) => h.sessionCode);
        targetSpec = pendingCodes.length > 0 ? pendingCodes.join(' ') : 'all';
      } else {
        targetSpec = target.join(' ');
      }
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

    let handoffs: SessionHandoffView[];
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
          '当前没有待消化的后台工作会话汇报。',
          '后台工作会话结束后，结构化简报会自动汇入收件箱（Ctrl+N）。',
        );
        this.refreshUi();
      }
      return;
    }

    if (this.activeWorkSession || this.attachedTask) {
      if (options?.autoSummary) return;
      this.returnToMainSession({ silent: true });
    }

    const packet = this.app.handoffs.buildMainSessionDigestPrompt(handoffs, options);
    const trimmedUserNote = options?.userNote?.trim();
    await this.sendMainTurn(packet.input, {
      displayInput: packet.displayInput,
      digestHandoffIds: handoffs.map((h) => h.id),
      digestDisposition: {
        kind: 'digest',
        label: '汇入主会话',
        ...(trimmedUserNote ? { detail: trimmedUserNote } : {}),
      },
      taskRefs: handoffs.map((h) => ({ code: h.sessionCode, title: h.sessionTitle })),
      ...(trimmedUserNote
        ? { skillScanText: trimmedUserNote }
        : { skipSkillDetection: true }),
      ...(options?.autoSummary ? { autoSummary: true } : {}),
    });
  }

  // ---- Style Switcher, Board Overlay & Live Process Control ----

  private isWorkSessionWriteGatedById(workSessionId: string | undefined): boolean {
    if (!workSessionId) return false;
    const liveSession = this.app.store.getWorkSessionById(workSessionId);
    if (!liveSession) return false;
    const plan = this.app.store.getSessionPlan(
      liveSession.id,
      liveSession.activePlanVersion ?? undefined,
    );
    const shapeFlags = this.computeShapeAlignmentFlags(liveSession);
    return isWorkSessionWorkspaceWriteGated(liveSession, {
      hasApprovedPlan: plan?.status === 'approved',
      isShapeFirstTurn: shapeFlags.isShapeFirstTurn,
    });
  }

  private async ensureIpcServer(): Promise<OrcIpcServer> {
    if (this.closed) throw new Error('OrcIpcServer is closed');
    if (this.ipcServerStartPromise) return this.ipcServerStartPromise;
    if (this.ipcServer?.url && this.ipcServer?.configPath) return this.ipcServer;

    const startPromise = (async (): Promise<OrcIpcServer> => {
      if (!this.ipcServer) {
        const resolveScopedPrompt = (scope?: IpcContextScope): InteractivePermissionPrompt => {
          if (scope?.workSessionId || scope?.sessionCode) {
            const scopedWs = scope.workSessionId
              ? this.app.store.getWorkSessionById(scope.workSessionId)
              : this.app.store.getWorkSessionByRef(scope.sessionCode!);
            if (scopedWs) {
              let resolvedSessionId = scope.sessionId;
              if (!resolvedSessionId && scope.taskKey) {
                const scopedTask =
                  this.app.store.getSessionTaskByKey('work_session', scopedWs.id, scope.taskKey) ??
                  this.app.store.getSessionTaskById(scope.taskKey);
                if (
                  scopedTask?.scopeType === 'work_session' &&
                  scopedTask.scopeId === scopedWs.id
                ) {
                  resolvedSessionId = scopedTask.workerSessionId;
                }
              }
              resolvedSessionId ??= scopedWs.transcriptSessionId;
              const scopedSession = this.app.store.getSession(resolvedSessionId);
              return this.createPermissionPrompt({
                workSessionId: scopedWs.id,
                sessionCode: scopedWs.code,
                sessionTitle: scopedWs.title,
                sessionId: resolvedSessionId,
                sessionKind:
                  scopedSession?.kind ?? (scope.taskKey ? 'task_worker' : 'work'),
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
            const resolvedSessionId = scope?.sessionId ?? this.currentSessionId();
            const liveHooks = this.app.turnHooks.get(resolvedSessionId);
            if (scope?.workSessionId || scope?.sessionCode) {
              const scopedWs = scope.workSessionId
                ? this.app.store.getWorkSessionById(scope.workSessionId)
                : this.app.store.getWorkSessionByRef(scope.sessionCode!);
              if (scopedWs) {
                const scopedDomain =
                  this.app.store.getDomainById(scopedWs.domainId) ?? this.domain;
                const baseCtrl = this.buildProcessControlPort();
                const bgProcessControl: OrcProcessControlPort = {
                  ...baseCtrl,
                  selectWorkSession: () => this.refreshUi(),
                  openBoard: () => this.refreshUi(),
                };
                const wsOwnHooks = this.app.turnHooks.get(
                  scope.sessionId ?? scopedWs.transcriptSessionId,
                );
                const wsHooks = wsOwnHooks ?? liveHooks;
                const {
                  activeMcpProfiles: _wsIgnoredProfiles,
                  includeDeferredTools: _wsIgnoredDeferred,
                  ...wsRestHooks
                } = wsHooks ?? {};
                const wsMode: AgentMode = scope.taskKey ? 'task_worker' : 'work_session';
                const wsActiveMcpProfiles = resolveScopedActiveMcpProfiles(
                  this.app.getSkillPoliciesConfig(),
                  { domainSlug: scopedDomain.slug, mode: wsMode },
                  wsHooks,
                );
                return {
                  mode: wsMode,
                  domainId: scopedDomain.id,
                  domainSlug: scopedDomain.slug,
                  sessionId: scope.sessionId ?? scopedWs.transcriptSessionId,
                  workSessionId: scopedWs.id,
                  sessionCode: scopedWs.code,
                  ...(scope.taskKey ? { taskKey: scope.taskKey } : {}),
                  cwd: scopedWs.cwd,
                  permissionMode: resolveScopedWorkSessionPermissionMode(
                    this.app,
                    scopedWs,
                    scope,
                    this.permissionMode,
                  ),
                  outputMode: this.outputMode,
                  processControl: bgProcessControl,
                  onAskPermission: resolveScopedPrompt(scope),
                  ...wsRestHooks,
                  ...(wsOwnHooks?.includeDeferredTools ? { includeDeferredTools: true } : {}),
                  ...(wsActiveMcpProfiles ? { activeMcpProfiles: wsActiveMcpProfiles } : {}),
                };
              }
            }
            const { activeMcpProfiles: _liveIgnoredProfiles, ...liveRestHooks } = liveHooks ?? {};
            if (scope?.sessionId) {
              const scopedSession = this.app.store.getSession(scope.sessionId);
              if (scopedSession) {
                const scopedDomain =
                  this.app.store.getDomainById(scopedSession.domainId) ?? this.domain;
                const scopedMode: AgentMode =
                  scopedSession.kind === 'main'
                    ? 'main'
                    : scopedSession.kind === 'task_worker'
                      ? 'task_worker'
                      : 'work_session';
                const linkedWs = scopedSession.workSessionId
                  ? this.app.store.getWorkSessionById(scopedSession.workSessionId)
                  : undefined;
                const sessionActiveMcpProfiles = resolveScopedActiveMcpProfiles(
                  this.app.getSkillPoliciesConfig(),
                  { domainSlug: scopedDomain.slug, mode: scopedMode },
                  liveHooks,
                );
                return {
                  mode: scopedMode,
                  domainId: scopedDomain.id,
                  domainSlug: scopedDomain.slug,
                  sessionId: scopedSession.id,
                  ...(linkedWs ? { workSessionId: linkedWs.id, sessionCode: linkedWs.code } : {}),
                  cwd: scopedSession.cwd,
                  permissionMode: linkedWs
                    ? resolveScopedWorkSessionPermissionMode(
                        this.app,
                        linkedWs,
                        scope,
                        scopedSession.binding?.permissionMode ?? this.permissionMode,
                      )
                    : scopedSession.binding?.permissionMode ?? this.permissionMode,
                  outputMode: this.outputMode,
                  processControl: this.buildProcessControlPort(),
                  onAskPermission: resolveScopedPrompt(scope),
                  ...liveRestHooks,
                  ...(sessionActiveMcpProfiles
                    ? { activeMcpProfiles: sessionActiveMcpProfiles }
                    : {}),
                };
              }
            }
            const currentMode = this.currentAgentMode();
            const currentActiveMcpProfiles = resolveScopedActiveMcpProfiles(
              this.app.getSkillPoliciesConfig(),
              { domainSlug: this.domain.slug, mode: currentMode },
              liveHooks,
            );
            return {
              mode: currentMode,
              domainId: this.domain.id,
              domainSlug: this.domain.slug,
              sessionId: resolvedSessionId,
              ...(this.activeWorkSession
                ? {
                    workSessionId: this.activeWorkSession.id,
                    sessionCode: this.activeWorkSession.code,
                  }
                : {}),
              ...(this.attachedTask?.key ? { taskKey: this.attachedTask.key } : {}),
              cwd: this.currentCwd(),
              permissionMode: this.permissionMode,
              outputMode: this.outputMode,
              processControl: this.buildProcessControlPort(),
              onAskPermission: resolveScopedPrompt(scope),
              ...liveRestHooks,
              ...(currentActiveMcpProfiles
                ? { activeMcpProfiles: currentActiveMcpProfiles }
                : {}),
            };
          },
          onAskPermission: (scope?: IpcContextScope) => resolveScopedPrompt(scope),
          isWorkspaceReadOnly: (scope?: IpcContextScope) => {
            if (scope?.sessionId) {
              const s = this.app.store.getSession(scope.sessionId);
              if (s?.kind === 'main') return true;
            }
            const targetId =
              scope?.workSessionId ??
              (scope?.sessionCode
                ? this.app.store.getWorkSessionByRef(scope.sessionCode)?.id
                : undefined);
            if (targetId) {
              return this.isWorkSessionWriteGatedById(targetId);
            }
            if (!this.activeWorkSession && !this.attachedTask) {
              return true;
            }
            return this.isWorkSessionWriteGatedById(this.activeWorkSession?.id);
          },
          isReadOnlyPluginInvocation: (toolName, args, scope) => {
            const targetId =
              scope?.workSessionId ??
              (scope?.sessionCode
                ? this.app.store.getWorkSessionByRef(scope.sessionCode)?.id
                : undefined) ??
              this.activeWorkSession?.id;
            return isReadOnlyTaskRunInvocation(this.app, targetId, toolName, args);
          },
          getDangerGuard: () => this.app.getEffectiveUiPreferences(this.domain).dangerGuard,
          assessGreyZoneDanger: createIpcGreyZoneDangerAssessor(this.app, () => ({
            domainId: this.domain.id,
            cwd: this.currentCwd(),
          })),
          approvalStore: this.app.permissionApprovals,
          turnDangerGrants: this.app.turnDangerGrants,
          issueLog: this.app.issueLog,
        });
      }
      const server = this.ipcServer;
      if (!server.url || !server.configPath) {
        try {
          await server.start();
        } catch (err) {
          await server.close().catch(() => {});
          if (this.ipcServer === server) this.ipcServer = undefined;
          if (!this.closed) {
            this.app.issueLog.recordRuntimeError({
              level: 'warn',
              source: 'ipc',
              code: 'IPC_SERVER_START_FAILED',
              error: err,
              message: `Failed to start orc IPC server: ${err instanceof Error ? err.message : String(err)}`,
              domainSlug: this.domain.slug,
            });
          }
          throw err;
        }
      }
      if (!this.closed) {
        this.app.workSessionRunner.setDefaultRuntimeProviders({
          buildMcpBridge: this.buildWorkSessionMcpBridgeSync(server),
          onAskPermission: (ws) => this.createWorkSessionPermissionPrompt(ws),
        });
        this.app.sessionTasks.setDefaultTaskMcpBridgeProvider(
          this.buildTaskWorkerMcpBridgeSync(server),
        );
        this.app.sessionTasks.setDefaultWorkSessionMcpBridgeProvider(
          this.buildWorkSessionMcpBridgeSync(server),
        );
        this.app.sessionTasks.setDefaultTaskAskPermissionProvider((ws, task) =>
          this.createTaskWorkerPermissionPrompt(ws, task),
        );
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
        const taskScope = this.currentTaskScope();
        const taskSnap = this.app.sessionTasks.getTree(taskScope.scopeType, taskScope.scopeId);
        const activeSessionTaskSummary = this.activeWorkSession
          ? taskScope.scopeType === 'work_session' &&
            taskScope.scopeId === this.activeWorkSession.id
            ? taskSnap.summary
            : this.app.sessionTasks.getTree('work_session', this.activeWorkSession.id).summary
          : undefined;
        const latestChk = this.activeWorkSession
          ? this.app.checkpoints.getLatest(this.activeWorkSession.id)
          : undefined;
        return {
          activeView: this.activeBoardOverlay
            ? 'board'
            : this.activeWorkSession
              ? 'work_session'
              : 'main',
          defaultSessionStyle: this.defaultSessionStyle,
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
          ...(this.activeWorkSession && activeSessionTaskSummary
            ? {
                activeWorkSession: {
                  id: this.activeWorkSession.id,
                  code: this.activeWorkSession.code,
                  title: this.activeWorkSession.title,
                  status: this.activeWorkSession.status,
                  policy: this.activeWorkSession.policy,
                  ...(this.activeWorkSession.permissionMode
                    ? { permissionMode: this.activeWorkSession.permissionMode }
                    : {}),
                  autoCreated: this.activeWorkSession.autoCreated,
                  allowedNextStatuses: this.app.workSessions.getAllowedNextStatuses(
                    this.activeWorkSession.id,
                  ),
                  activePlanVersion: this.activeWorkSession.activePlanVersion,
                  taskCount: activeSessionTaskSummary.total,
                  completedTaskCount: activeSessionTaskSummary.done,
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
          ...(this.attachedTask?.key ? { attachedTaskKey: this.attachedTask.key } : {}),
          activeAgentLabel: this.resolveActiveAgentLabel(),
          permissionMode: this.permissionMode,
          reasoningEffort: this.reasoningEffort,
          mainReasoningEffort: this.mainReasoningEffort,
          outputMode: this.outputMode,
          language: this.app.getEffectiveUiPreferences(this.domain).language,
          effectiveLocale: getActiveLocale(),
          tasksSummary: {
            scopeType: taskScope.scopeType,
            scopeId: taskScope.scopeId,
            total: taskSnap.summary.total,
            completed: taskSnap.summary.done,
            inProgress: taskSnap.summary.inProgress,
          },
        };
      },
      isReadOnlyCommand: (cmd: string) => isReadOnlyOrcSlashCommand(cmd),
      executeCommand: async (command: string): Promise<OrcCommandExecutionResult> => {
        const normalized = normalizeOrcCommand(command);
        const { notices } = await this.feed.captureNotices(() =>
          this.handleSlashCommand(normalized),
        );
        const noticeTexts = notices.map((n) => (n.body ? `${n.title}\n${n.body}` : n.title));
        const hasErr = notices.some((n) => n.tone === 'err');
        const isReadOnly = isReadOnlyOrcSlashCommand(normalized);
        return {
          ok: !hasErr,
          output: noticeTexts.join('\n') || `Executed ${command}`,
          stateChanged: !hasErr && !isReadOnly,
        };
      },
      selectWorkSession: (sessionRef: string | null) => {
        if (sessionRef === null) {
          this.activeWorkSession = undefined;
          this.attachedTask = undefined;
        } else {
          const ws = this.app.workSessions.getWorkSession(sessionRef);
          this.activeWorkSession = ws;
          this.attachedTask = undefined;
        }
        this.refreshUi();
      },
      openBoard: (boardTab?: BoardTab) => {
        this.openBoardOverlay(boardTab);
      },
      onTasksChanged: () => {
        this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      },
      onStateChanged: () => {
        this.syncRuntimeStateFromApp();
      },
      onTaskStart: (task) => {
        const key = task.id;
        this.runningSinceByTaskKey.set(key, Date.now());
        this.activeToolByTaskKey.delete(key);
        this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      },
      onTaskEvent: (task, event) => {
        const key = task.id;
        if (event.type === 'tool.started') {
          this.activeToolByTaskKey.set(key, event.toolName);
          this.missionStrip.update(this.buildMissionStripState(undefined, { cachedOnly: true }));
          this.renderLiveTick();
        } else if (event.type === 'tool.completed') {
          this.activeToolByTaskKey.delete(key);
          this.missionStrip.update(this.buildMissionStripState(undefined, { cachedOnly: true }));
          this.renderLiveTick();
        }
      },
      onTaskFinish: (task) => {
        const key = task.id;
        this.runningSinceByTaskKey.delete(key);
        this.activeToolByTaskKey.delete(key);
        this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      },
      onTaskError: (task) => {
        const key = task.id;
        this.runningSinceByTaskKey.delete(key);
        this.activeToolByTaskKey.delete(key);
        this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      },
      onDelegationStateChanged: () => {
        this.syncWorkingIndicators();
        this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
      },
    };
  }

  private applyEffectiveDomainPolicy(targetDomain: Domain = this.domain): void {
    const effectivePolicy = this.app.domains.resolveEffectivePolicy(targetDomain);
    if (effectivePolicy.safety.permissionMode !== this.permissionMode) {
      this.app.permissionApprovals.clear();
    }
    this.permissionMode = effectivePolicy.safety.permissionMode;
    this.reasoningEffort = effectivePolicy.session.reasoningEffort;
    this.mainReasoningEffort = effectivePolicy.session.mainReasoningEffort;
    this.defaultSessionStyle = effectivePolicy.session.defaultSessionStyle;
    this.outputMode = effectivePolicy.session.outputMode;
    this.injectWorkspaceContext = effectivePolicy.session.injectWorkspaceContext;
    if (this.bindingOverride) {
      this.bindingOverride = {
        ...this.bindingOverride,
        permissionMode: this.permissionMode,
      };
    }
    this.app.syncActiveLocale(this.options.language, targetDomain);
  }

  private clearIncompatiblePresetForDomain(targetDomain: Domain = this.domain): void {
    const activePreset = this.activePresetId
      ? this.app.agents.getAgentPreset(this.activePresetId)
      : undefined;
    if (
      this.bindingOverrideFromPreset &&
      (!activePreset || !isAgentPresetAllowedInDomain(activePreset, targetDomain.slug))
    ) {
      this.bindingOverride = undefined;
      this.bindingOverrideFromPreset = false;
      this.activePresetId = undefined;
    }
    const storedActiveId = this.app.agents.getActiveAgentPresetId();
    if (storedActiveId) {
      const storedPreset = this.app.agents.getAgentPreset(storedActiveId);
      if (!storedPreset || !isAgentPresetAllowedInDomain(storedPreset, targetDomain.slug)) {
        try {
          this.app.agents.setActiveAgentPresetId(null);
        } catch {
          // Non-fatal
        }
      }
    }
    this.syncActivePresetState();
  }

  private syncRuntimeStateFromApp(): void {
    const prefs = this.app.getUiPreferences();
    const latestActiveDomain = this.app.domains.getActive();
    const domainChanged = latestActiveDomain.id !== this.domain.id;
    if (domainChanged) {
      this.domain = latestActiveDomain;
      this.mainSession = this.app.chat.getOrCreateMainSession(this.domain, this.options.cwd);
      this.clearIncompatiblePresetForDomain(this.domain);
    }
    this.applyEffectiveDomainPolicy(this.domain);
    this.expandDetails = prefs.expandDetails;
    this.feed.setExpandDetails(this.expandDetails);
    this.showTaskSidebar = prefs.showSessionSidebar;
    if (!domainChanged) {
      this.syncActivePresetState();
    }
    this.refreshUi();
    void this.refreshWorkspaceAndDiagnostics();
  }

  private openStyleSwitcher(): void {
    const items: PickerItem<SessionStyle>[] = [
      {
        id: 'style:sage',
        group: 'STYLE',
        label: t('tui.switch.sageLabel'),
        description: t('tui.switch.sageDesc'),
        ...(this.defaultSessionStyle === 'sage' ? { badge: 'active' } : {}),
        value: 'sage',
      },
      {
        id: 'style:orchestrator',
        group: 'STYLE',
        label: 'Orchestrator',
        description: t('tui.switch.orchestratorDesc'),
        ...(this.defaultSessionStyle === 'orchestrator' ? { badge: 'active' } : {}),
        value: 'orchestrator',
      },
    ];

    const currentLabel =
      this.defaultSessionStyle === 'sage' ? t('tui.switch.sageLabel') : 'Orchestrator';
    const modal = new FuzzyPickerModal<SessionStyle>(
      'Switch Default Session Style',
      items,
      (picked) => {
        this.closeOverlay();
        this.setDefaultSessionStyle(picked.value);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      `Current: ${currentLabel}`,
    );
    this.openOverlay(modal, '78%');
  }

  setDefaultSessionStyle(style: SessionStyle, scopeOpts?: MutationScopeOptions): string {
    const resolvedScope = resolveInteractiveMutationScope(this.app, scopeOpts, this.domain);
    const updated = this.app.updateScopedPreferences(
      { defaultSessionStyle: style },
      resolvedScope.scopeOpts,
    );
    const scopeTag = formatMutationScopeTag(updated.scope);
    if (updated.scope.kind === 'global' || updated.scope.domain.id === this.domain.id) {
      this.defaultSessionStyle = style;
      this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
    }
    this.feed.addNotice(
      'ok',
      `Default WorkSession style → ${style === 'sage' ? 'Sage' : 'Orchestrator'} ${scopeTag}`,
      style === 'sage' ? t('tui.switch.sageNotice') : t('tui.switch.orchestratorNotice'),
      { dedupKey: 'pref:style', transient: true },
    );
    this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
    return scopeTag;
  }

  private buildBoardData(
    sessionRows: readonly BoardSessionRow[] = this.getSessionRows(),
    liveByWorkSessionId?: ReadonlyMap<string, SessionSidebarLiveMeta>,
    options?: { readonly cachedOnly?: boolean },
  ): BoardData {
    const effectiveLiveByWorkSessionId =
      liveByWorkSessionId ?? this.buildLiveSessionMetaMap(sessionRows, options);
    let taskScopes: BoardTaskScopeItem[];
    let workers: ReturnType<OrcApp['sessionTasks']['listWorkers']>;
    if (options?.cachedOnly) {
      taskScopes = this.cachedBoardTaskScopes;
      workers = this.cachedBoardWorkers;
    } else {
      taskScopes = [];
      const seenScopeIds = new Set<string>();
      const addScope = (
        scopeType: SessionTaskScopeType,
        scopeId: string,
        label: string,
        sessionCode?: string,
      ) => {
        const key = `${scopeType}:${scopeId}`;
        if (seenScopeIds.has(key)) return;
        seenScopeIds.add(key);
        taskScopes.push({
          id: key,
          ...(sessionCode ? { sessionCode } : {}),
          label,
          snapshot: this.app.sessionTasks.getTree(scopeType, scopeId),
        });
      };

      const curScope = this.currentTaskScope();
      addScope(
        curScope.scopeType,
        curScope.scopeId,
        curScope.label,
        this.activeWorkSession?.code,
      );
      for (const row of sessionRows) {
        addScope(
          'work_session',
          row.session.id,
          `${row.session.code} · ${row.session.title}`,
          row.session.code,
        );
      }
      addScope('main', this.mainSession.id, 'Main');
      workers = this.app.sessionTasks.listWorkers({ domainSlug: this.domain.slug });
      this.cachedBoardTaskScopes = taskScopes;
      this.cachedBoardWorkers = workers;
    }

    const liveSessions = this.withLiveSessionTokenUsage(
      sessionRows,
      effectiveLiveByWorkSessionId,
    );
    const taskTokenUsageById = this.buildMergedTaskTokenUsageMap(
      liveSessions,
      effectiveLiveByWorkSessionId,
      options,
    );
    return {
      domainSlug: this.domain.slug,
      sessions: liveSessions,
      archivedSessions: options?.cachedOnly
        ? this.cachedArchivedSessionRows
        : this.getArchivedSessionRows(this.sessionsDirty),
      taskScopes,
      workers,
      runningSinceByTaskKey: this.runningSinceByTaskKey,
      activeToolByTaskKey: this.activeToolByTaskKey,
      liveByWorkSessionId: effectiveLiveByWorkSessionId,
      ...(taskTokenUsageById.size > 0 ? { taskTokenUsageById } : {}),
      spinnerTick: this.spinnerTick,
    };
  }

  private openBoardOverlay(initialTab?: BoardTab): void {
    const tab = initialTab ?? this.lastBoardTab;
    this.lastBoardTab = tab;
    this.app.updateUiPreferences({ lastBoardTab: tab });
    const board = new BoardOverlayComponent(
      tab,
      this.buildBoardData(this.getSessionRows(true)),
      (action) => this.handleBoardAction(action),
      () => this.tui.requestRender(),
    );
    this.openOverlay(board, '92%', { maxHeightPct: 88, minWidth: 64 });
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
      case 'select_session':
        this.closeOverlay();
        this.selectEntity({ kind: 'work_session', id: action.sessionCode });
        return;
      case 'resume_session':
        this.closeOverlay();
        void this.resumeSessionInUi(action.sessionCode);
        return;
      case 'pause_session': {
        this.pauseSessionInUi(action.sessionCode);
        this.activeBoardOverlay?.updateData(this.buildBoardData(this.getSessionRows(true)));
        this.tui.requestRender();
        return;
      }
      case 'archive_session': {
        this.archiveSessionInUi(action.sessionCode);
        this.activeBoardOverlay?.updateData(this.buildBoardData(this.getSessionRows(true)));
        this.tui.requestRender();
        return;
      }
      case 'unarchive_session': {
        this.unarchiveSessionInUi(action.sessionCode);
        this.activeBoardOverlay?.updateData(this.buildBoardData(this.getSessionRows(true)));
        this.tui.requestRender();
        return;
      }
      case 'delete_archived_session': {
        this.deleteArchivedSessionInUi(action.sessionCode);
        this.activeBoardOverlay?.updateData(this.buildBoardData(this.getSessionRows(true)));
        this.tui.requestRender();
        return;
      }
      case 'inspect_archived_session': {
        this.closeOverlay();
        this.showSessionOverviewInUi(action.sessionCode);
        this.refreshUi();
        return;
      }
      case 'view_plan': {
        this.closeOverlay();
        this.selectEntity({ kind: 'work_session', id: action.sessionCode });
        this.openPlanViewer();
        return;
      }
      case 'reassign_worker': {
        this.closeOverlay();
        this.selectEntity({ kind: 'work_session', id: action.sessionCode });
        void this.openAgentPicker(action.taskKey);
        return;
      }
      case 'attach_worker': {
        this.closeOverlay();
        this.selectEntity({ kind: 'work_session', id: action.sessionCode });
        this.selectEntity({ kind: 'task', id: action.taskKey });
        return;
      }
      case 'retry_worker': {
        this.closeOverlay();
        this.selectEntity({ kind: 'work_session', id: action.sessionCode });
        void this.handleSlashCommand(`$retry ${action.taskKey}`);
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
        this.activeBoardOverlay?.updateData(this.buildBoardData(this.getSessionRows(true)));
        this.tui.requestRender();
        return;
      }
    }
  }

  private resumeSessionInUi(
    sessionRef: string,
    options?: {
      readonly prompt?: string;
      readonly resetFailed?: boolean;
      readonly keepFocus?: boolean;
    },
  ): void {
    try {
      const target = this.app.workSessions.getWorkSession(sessionRef);
      const wasAlreadyRunning = this.app.workSessionRunner.isRunning(target.id);
      if (target.archivedAt) {
        this.app.workSessions.unarchiveWorkSession(target.id, {
          reason: 'Unarchived on resume',
          actor: 'user',
        });
      }
      if (options?.resetFailed) {
        for (const t of this.app.sessionTasks.listTasks(target.id)) {
          if (t.status === 'failed') {
            this.app.store.updateSessionTask(t.id, { status: 'pending', error: null });
          }
        }
      }
      const trimmedPrompt = options?.prompt?.trim();
      this.app.handoffs.dismissForSession(target.id, {
        kind: 'resume',
        label: '恢复执行',
        ...(trimmedPrompt ? { detail: trimmedPrompt } : {}),
      });
      if (wasAlreadyRunning && !trimmedPrompt) {
        if (!options?.keepFocus) {
          this.activeWorkSession = target;
          this.attachedTask = undefined;
          const liveView = this.app.workSessionRunner.getLiveView(target.id);
          this.loadActiveSessionHistory({ deferLiveAttach: Boolean(liveView) });
          if (liveView) {
            this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
            if (liveView.queuedFollowUps.length > 0) {
              this.syncQueuedFollowUpNotice(target.code, liveView.queuedFollowUps);
            }
          }
        }
        this.syncWorkingIndicators();
        this.refreshUi();
        return;
      }
      const isQuickTarget = target.policy.preset === 'quick';
      const wsOverrideBinding = this.buildWorkSessionOverrideBinding(isQuickTarget);
      const wsDispatchEffort = this.resolveWorkSessionDispatchEffort(target.id, isQuickTarget);
      const res = this.app.workSessionRunner.dispatchResume({
        sessionRef: target.id,
        ...(options?.prompt ? { userNote: options.prompt } : {}),
        ...(options?.resetFailed ? { resetFailed: true } : {}),
        originSessionId: this.mainSession.id,
        ...(wsOverrideBinding ? { overrideBinding: wsOverrideBinding } : {}),
        agentLabel: this.resolveWorkSessionDispatchLabel(
          isQuickTarget,
          this.domain,
          wsOverrideBinding,
        ),
        permissionMode: this.permissionMode,
        ...(wsDispatchEffort.reasoningEffort
          ? { reasoningEffort: wsDispatchEffort.reasoningEffort }
          : {}),
        ...(wsDispatchEffort.explicitReasoningEffort ? { explicitReasoningEffort: true } : {}),
        outputMode: this.outputMode,
        processControl: this.buildProcessControlPort(),
        buildMcpBridge: this.buildWorkSessionMcpBridgeLazy(),
        onAskPermission: (ws) => this.createWorkSessionPermissionPrompt(ws),
      });
      const ws = res.handle.session;
      if (options?.keepFocus) {
        const bodyParts = [
          ...(options.prompt?.trim() ? [`指示：${options.prompt.trim()}`] : []),
          'Running in background — staying on Main Session (press Ctrl+R to inspect live stream).',
        ];
        this.recordSessionDispositionNotice(
          ws,
          'ok',
          `Resumed ${ws.code} in background: ${ws.title}`,
          bodyParts.join('\n'),
        );
        if (this.activeWorkSession?.id === ws.id && !this.attachedTask) {
          const liveView = this.app.workSessionRunner.getLiveView(ws.id);
          if (liveView) {
            this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
          }
        }
        this.syncWorkingIndicators();
        this.refreshUi();
        return;
      }

      this.activeWorkSession = ws;
      this.attachedTask = undefined;
      const liveView = this.app.workSessionRunner.getLiveView(ws.id);
      this.loadActiveSessionHistory({ deferLiveAttach: Boolean(liveView) });

      const snap = res.snapshot;
      const detailsLines: string[] = [];
      if (res.handle.queued) {
        detailsLines.push('Work session is already running in background; queued resume follow-up.');
      } else {
        if (snap.checkpoint) {
          detailsLines.push(
            `Checkpoint v${snap.checkpoint.version} (${snap.checkpoint.stage}) → ${snap.checkpoint.nextAction}`,
          );
        } else {
          detailsLines.push(`Status: ${ws.status}`);
        }
        if (snap.tree.summary.total > 0 || snap.tree.summary.skipped > 0) {
          detailsLines.push(
            `Tasks: ${snap.tree.summary.done}/${snap.tree.summary.total} done${snap.tree.summary.skipped > 0 ? ` · ${snap.tree.summary.skipped} skipped` : ''} (${snap.remainingTasks.length} remaining)`,
          );
        }
        detailsLines.push(
          'Continuing from breakpoint in background (Esc pauses, Ctrl+X returns to Main).',
        );
      }

      const headline = `Resumed ${ws.code}: ${ws.title}`;
      if (liveView) {
        this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
        this.feed.addNoticeBeforeLiveStream(
          liveView.stream,
          'ok',
          headline,
          detailsLines.join('\n'),
          { dedupKey: `nav:resume:${ws.id}`, transient: true },
        );
      } else {
        this.feed.addNotice('ok', headline, detailsLines.join('\n'), {
          dedupKey: `nav:resume:${ws.id}`,
          transient: true,
        });
      }
      const mainId = this.mainSessionId();
      if (mainId !== this.activeFeedSessionId) {
        this.appendToSessionFeed(mainId, (feed) => {
          feed.addNotice(
            'ok',
            headline,
            options?.prompt?.trim() ? `指示：${options.prompt.trim()}` : undefined,
          );
        });
      }
      if (liveView) {
        this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
        if (liveView.queuedFollowUps.length > 0) {
          this.syncQueuedFollowUpNotice(ws.code, liveView.queuedFollowUps);
        }
      }
      this.syncWorkingIndicators();
      void this.refreshWorkspaceAndDiagnostics();
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private async runSessionTasksInUi(
    target: WorkSession,
    options: { readonly bg: boolean; readonly concurrency: number },
  ): Promise<void> {
    if (this.activeWorkSession?.id !== target.id) {
      this.activeWorkSession = target;
      this.attachedTask = undefined;
      this.loadActiveSessionHistory({ deferLiveAttach: options.bg });
    }

    await this.ensureIpcServer().catch(() => undefined);
    if (this.closed || this.app.isClosed()) return;

    if (options.bg) {
      try {
        const wsDispatchEffort = this.resolveWorkSessionDispatchEffort(
          target.id,
          target.policy.preset === 'quick',
        );
        const handle = this.app.workSessionRunner.dispatchRunTasks({
          sessionRef: target.id,
          concurrency: options.concurrency,
          permissionMode: this.permissionMode,
          ...(wsDispatchEffort.reasoningEffort
            ? { reasoningEffort: wsDispatchEffort.reasoningEffort }
            : {}),
          ...(wsDispatchEffort.explicitReasoningEffort ? { explicitReasoningEffort: true } : {}),
          agentLabel: this.resolveActiveAgentLabel(),
          originSessionId: this.mainSession.id,
          onAskPermission: (ws) => this.createWorkSessionPermissionPrompt(ws),
        });
        this.activeWorkSession = handle.session;
        this.feed.addNotice(
          'ok',
          `Started ${target.code} tasks in background (c=${options.concurrency})`,
          'Main window remains unblocked; press Ctrl+R to inspect or Ctrl+X to return to Main.',
        );
        const liveView = this.app.workSessionRunner.getLiveView(target.id);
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
    const feedByTask = new Map<string, AssistantFeedItem>();
    let directFeedItem: AssistantFeedItem | undefined;
    let directStartedAt = Date.now();
    let directStreamHandler: ((ev: HarnessEvent) => void) | undefined;

    try {
      const res = await this.app.sessionTasks.runSessionTasks(target.id, {
        concurrency: options.concurrency,
        permissionMode: this.permissionMode,
        reasoningEffort: this.reasoningEffort,
        signal: ac.signal,
        onAskPermission: this.createPermissionPrompt(this.currentApprovalSourceMeta()),
        onDirectStart: (ws) => {
          directStartedAt = Date.now();
          directFeedItem = this.feed.startAssistantMessage(
            `${ws.code} · ${this.resolveActiveAgentLabel()}`,
          );
          directStreamHandler = this.attachStreamToFeedItem(directFeedItem, undefined, {
            contextSessionId: ws.transcriptSessionId,
          });
          this.tui.requestRender();
        },
        onDirectEvent: (_ws, ev) => {
          directStreamHandler?.(ev);
        },
        onTaskStart: (task, agentRef, model) => {
          const key = task.key ?? task.id;
          this.runningSinceByTaskKey.set(key, Date.now());
          const label = `[${key}] ${agentRef}${model ? `@${model}` : ''}`;
          this.feed.addNotice('divider', `Task ${key}: ${task.title}`);
          const item = this.feed.startAssistantMessage(label);
          feedByTask.set(key, item);
          this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
        },
        onTaskEvent: (task, ev) => {
          const key = task.key ?? task.id;
          const item = feedByTask.get(key);
          if (item) {
            this.attachStreamToFeedItem(item, key)(ev);
          }
        },
        onTaskFinish: (task, warnings) => {
          const key = task.key ?? task.id;
          const started = this.runningSinceByTaskKey.get(key);
          this.runningSinceByTaskKey.delete(key);
          this.activeToolByTaskKey.delete(key);
          const item = feedByTask.get(key);
          if (item) {
            item.status = 'done';
            if (started) item.durationMs = Date.now() - started;
            item.warnings.push(...warnings);
          }
          this.feed.addNotice('ok', `[${key}] done`);
          this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
        },
        onTaskError: (task, err) => {
          const key = task.key ?? task.id;
          this.runningSinceByTaskKey.delete(key);
          this.activeToolByTaskKey.delete(key);
          const item = feedByTask.get(key);
          if (item) {
            item.status = 'error';
            item.errorMessage = err;
          }
          this.feed.addNotice('err', `[${key}] failed: ${err}`);
          this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
        },
      });
      this.activeWorkSession = res.session;
      if (directFeedItem) {
        if (!directFeedItem.text && res.directReply) {
          directFeedItem.text = res.directReply;
        }
        if (!directFeedItem.thinking && res.directThinking) {
          directFeedItem.thinking = res.directThinking;
        }
        if (res.directAgentRef) {
          directFeedItem.agentLabel = `${res.directAgentRef}${res.directModel ? `@${res.directModel}` : ''}`;
        }
        if (res.directUsage?.totalTokens) {
          directFeedItem.tokens = res.directUsage.totalTokens;
        }
        if (res.directUsage) {
          directFeedItem.usage = res.directUsage;
        }
        this.invalidateTokenUsageCaches(res.session.id);
        this.invalidateDurationCaches(res.session.id);
        if (res.directWarnings && res.directWarnings.length > 0) {
          directFeedItem.warnings.push(...res.directWarnings);
        }
        directFeedItem.durationMs = Date.now() - directStartedAt;
        if (ac.signal.aborted) {
          directFeedItem.status = 'cancelled';
        } else if (res.directError) {
          directFeedItem.status = 'error';
          directFeedItem.errorMessage = res.directError;
        } else {
          directFeedItem.status = 'done';
        }
      }
      if (ac.signal.aborted) {
        busyOutcome = 'cancelled';
      } else if (res.failedKeys.length > 0 || res.directError) {
        busyOutcome = 'error';
      }
      const directArtifactsBody =
        res.directArtifacts && res.directArtifacts.length > 0
          ? `Artifacts: ${res.directArtifacts.join(', ')}`
          : undefined;
      this.feed.addNotice(
        res.failedKeys.length === 0 && !res.directError ? 'ok' : 'warn',
        `WorkSession ${this.activeWorkSession.code} tasks finished → ${this.activeWorkSession.status}`,
        directArtifactsBody,
      );
    } catch (err) {
      busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
      if (directFeedItem) {
        directFeedItem.durationMs = Date.now() - directStartedAt;
        directFeedItem.status = ac.signal.aborted ? 'cancelled' : 'error';
        if (!ac.signal.aborted) {
          directFeedItem.errorMessage = err instanceof Error ? err.message : String(err);
        }
      }
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
    } finally {
      this.runningSinceByTaskKey.clear();
      this.activeToolByTaskKey.clear();
      this.setBusy(false, '', busyOutcome);
    }
  }

  private async runSingleTaskInUi(
    target: WorkSession,
    task: SessionTask,
    options: { readonly bg: boolean },
  ): Promise<void> {
    const key = task.key ?? task.id;

    await this.ensureIpcServer().catch(() => undefined);
    if (this.closed || this.app.isClosed()) return;

    if (options.bg) {
      try {
        const handle = this.app.workSessionRunner.dispatchRunSingleTask({
          sessionRef: target.id,
          taskRef: task.id,
          permissionMode: this.permissionMode,
          reasoningEffort: this.reasoningEffort,
          onAskPermission: (ws) =>
            task.workerSessionId
              ? this.createTaskWorkerPermissionPrompt(ws, task)
              : this.createWorkSessionPermissionPrompt(ws),
          callbacks: {
            onTaskStart: (startedTask) => {
              const k = startedTask.key ?? startedTask.id;
              this.runningSinceByTaskKey.set(k, Date.now());
            },
            onTaskEvent: (startedTask, ev) => {
              const k = startedTask.key ?? startedTask.id;
              if (ev.type === 'tool.started') {
                this.activeToolByTaskKey.set(k, ev.toolName);
              } else if (ev.type === 'tool.completed') {
                this.activeToolByTaskKey.delete(k);
              }
            },
          },
        });
        if (handle.alreadyRunning) {
          this.feed.addNotice('info', `Subtask [${key}] is already running in background.`);
        } else {
          this.runningSinceByTaskKey.set(key, Date.now());
          this.feed.addNotice(
            'ok',
            `Started subtask [${key}] in background: ${task.title}`,
            `Non-blocking — track progress in sidebar or inspect with $task list / $attach ${key}.`,
          );
        }
        this.syncWorkingIndicators();
        this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: true });
      } catch (err) {
        this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        this.refreshUi();
      }
      return;
    }

    const ac = new AbortController();
    this.activeAbort = ac;
    const startedAt = Date.now();
    let busyOutcome: BusyOutcome = 'completed';
    this.setBusy(true, `Running subtask [${key}]`);
    this.runningSinceByTaskKey.set(key, startedAt);
    this.feed.addNotice('divider', `Subtask ${key}: ${task.title}`);
    let feedItem: AssistantFeedItem | undefined;

    try {
      const res = await this.app.sessionTasks.runTask(target.id, task.id, {
        permissionMode: this.permissionMode,
        reasoningEffort: this.reasoningEffort,
        signal: ac.signal,
        callbacks: {
          onTaskStart: (_t, agentRef, model) => {
            feedItem = this.feed.startAssistantMessage(
              `[${key}] ${agentRef}${model ? `@${model}` : ''}`,
            );
            this.refreshUi({ dirtySessions: true, dirtyInbox: false, dirtyCompletions: false });
          },
          onTaskEvent: (_t, ev) => {
            if (feedItem) {
              this.attachStreamToFeedItem(feedItem, key)(ev);
            }
          },
          onAskPermission: this.createPermissionPrompt(this.currentApprovalSourceMeta()),
        },
      });
      if (feedItem) {
        feedItem.durationMs = Date.now() - startedAt;
        feedItem.warnings.push(...res.warnings);
        feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
      }
      if (ac.signal.aborted) {
        busyOutcome = 'cancelled';
      }
      const detailParts: string[] = [];
      if (res.task.summary) detailParts.push(res.task.summary);
      if (res.task.artifacts.length > 0) {
        detailParts.push(`Artifacts: ${res.task.artifacts.join(', ')}`);
      }
      this.feed.addNotice(
        'ok',
        `✓ [${res.task.key ?? res.task.id}] ${res.task.title}`,
        detailParts.length > 0 ? detailParts.join('\n') : undefined,
      );
    } catch (err) {
      busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
      if (feedItem) {
        feedItem.durationMs = Date.now() - startedAt;
        feedItem.status = ac.signal.aborted ? 'cancelled' : 'error';
        if (!ac.signal.aborted) {
          feedItem.errorMessage = err instanceof Error ? err.message : String(err);
        }
      }
      if (!ac.signal.aborted) {
        this.feed.addNotice(
          'err',
          `✗ [${key}] failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      this.runningSinceByTaskKey.delete(key);
      this.activeToolByTaskKey.delete(key);
      this.setBusy(false, '', busyOutcome);
    }
  }

  private async handleManualSubtaskCreateInUi(
    rawArg: string,
    options?: { readonly defaultRun?: boolean; readonly commandLabel?: string },
  ): Promise<void> {
    const label = options?.commandLabel ?? '$task add';
    if (!rawArg.trim()) {
      this.feed.addNotice(
        'warn',
        `Usage: ${label} [--run|--bg|--no-run] [--role <r>|--agent <spec>] [--after <keys>] [--parent <key>] <title> [:: <objective>]`,
      );
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    const parsed = parseManualTaskCreateArgs(rawArg, {
      ...(options?.defaultRun !== undefined ? { defaultRun: options.defaultRun } : {}),
    });

    if (!this.activeWorkSession) {
      if (options?.defaultRun || hasExecutableTaskCreateOptions(parsed)) {
        this.feed.addNotice(
          'warn',
          '手动创建并运行可执行子任务仅支持在非主会话（WorkSession）中使用',
          '请先进入或创建一个工作会话（Ctrl+R / $session use / $session new），或在主会话中直接输入需求启动后台工作会话。',
        );
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        return;
      }
      const created = this.app.sessionTasks.upsertTask('main', this.mainSession.id, {
        title: parsed.title,
        status: 'pending',
      });
      this.feed.addNotice('ok', `Added task ${created.key ?? created.id}: ${created.title}`);
      this.refreshUi();
      return;
    }

    if (parsed.checklist) {
      const created = this.app.sessionTasks.upsertTask(
        'work_session',
        this.activeWorkSession.id,
        {
          title: parsed.title,
          status: 'pending',
        },
      );
      this.feed.addNotice('ok', `Added checklist item ${created.id}: ${created.title}`);
      this.refreshUi();
      return;
    }

    const binding = parsed.agentSpec
      ? this.app.agents.resolveBindingOrPresetSpec(parsed.agentSpec, { domain: this.domain })
          .binding
      : undefined;

    const created = this.app.sessionTasks.addExecutableTask(this.activeWorkSession.id, {
      title: parsed.title,
      objective: parsed.objective ?? parsed.title,
      ...(parsed.key ? { key: parsed.key } : {}),
      ...(parsed.parentRef ? { parentId: parsed.parentRef } : {}),
      ...(parsed.dependsOn.length > 0 ? { dependsOn: parsed.dependsOn } : {}),
      ...(parsed.roleId ? { roleId: parsed.roleId } : {}),
      ...(binding ? { binding } : {}),
      origin: 'dynamic',
    });

    const key = created.key ?? created.id;
    const metaTags = [
      ...(created.roleId ? [`@${created.roleId}`] : []),
      ...(created.binding ? [formatBinding(created.binding)] : []),
      ...(created.dependsOn.length > 0 ? [`←${created.dependsOn.join(',')}`] : []),
    ];
    const metaSuffix = metaTags.length > 0 ? ` (${metaTags.join(' · ')})` : '';

    if (parsed.run) {
      this.feed.addNotice('ok', `Created subtask [${key}]: ${created.title}${metaSuffix}`);
      await this.runSingleTaskInUi(this.activeWorkSession, created, { bg: parsed.bg });
      return;
    }

    this.feed.addNotice(
      'ok',
      `Created subtask [${key}]: ${created.title}${metaSuffix}`,
      `Run now: $task run ${key} (or $task run ${key} --bg) · Assign: $assign ${key} <spec>`,
    );
    this.refreshUi();
  }

  private pauseSessionInUi(sessionRef: string, reason?: string): void {
    try {
      const res = this.app.workSessionRunner.pauseOrCancelSession(sessionRef, 'pause', reason);
      this.cancelPendingApprovalsForWorkSession(res.session.id);
      if (this.activeWorkSession?.id === res.session.id) {
        this.activeWorkSession = res.session;
      }
      const chk = this.app.checkpoints.getLatest(res.session.id);
      this.recordSessionDispositionNotice(
        res.session,
        'ok',
        `Paused ${res.session.code}${res.hadRunningJob ? ' (background run stopped)' : ''} (checkpoint v${chk?.version ?? 1} saved)`,
        reason ? `Reason: ${reason}` : 'Resume anytime via $session resume or $board.',
      );
      this.syncWorkingIndicators();
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private inspectWorkSessionRunningInUi(ws: WorkSession): WorkSessionRunningSnapshot {
    const isForegroundBusy = Boolean(this.busy && this.activeWorkSession?.id === ws.id);
    const hasPendingApproval =
      this.activeApprovalEntry?.workSessionId === ws.id ||
      this.approvalQueue.some((e) => e.workSessionId === ws.id) ||
      (isForegroundBusy && this.activeApprovalEntry !== undefined && !this.activeApprovalEntry.workSessionId);
    return inspectWorkSessionRunningState(this.app, ws, {
      isForegroundBusy,
      waitingApproval: hasPendingApproval,
      ...(isForegroundBusy && this.busyLabel ? { activeToolName: this.busyLabel } : {}),
      ...(isForegroundBusy && this.busyStartedAt !== undefined ? { busyStartedAt: this.busyStartedAt } : {}),
      ...(isForegroundBusy ? { queuedInputsCount: this.queuedInputs.length } : {}),
    });
  }

  private requestArchiveSessionInInbox(
    target: WorkSession,
    reason: string | undefined,
    overlay: TaskInboxOverlayComponent | undefined,
  ): void {
    if (target.archivedAt) {
      const archived = this.archiveSessionInUi(target.code, reason);
      this.refreshOrCloseInboxOverlay();
      if (archived && this.activeInboxOverlay === overlay) {
        overlay?.setFeedback({
          level: 'ok',
          message: t('tui.app.archivedTask', { code: archived.code, title: archived.title }),
        });
      }
      return;
    }
    if (!overlay || this.activeInboxOverlay !== overlay) {
      this.requestArchiveSessionInUi(target.code, { ...(reason ? { reason } : {}) });
      return;
    }
    const running = this.inspectWorkSessionRunningInUi(target);
    const runningDetail = running.isRunning ? formatWorkSessionRunningSummary(running) : undefined;
    overlay.setPendingArchiveConfirm({
      sessionCode: target.code,
      sessionTitle: target.title,
      ...(reason ? { reason } : {}),
      isRunning: running.isRunning,
      ...(runningDetail ? { runningDetail } : {}),
    });
  }

  private requestArchiveSessionInUi(
    sessionRef: string,
    options?: { readonly reason?: string; readonly restoreSidebarFocusOnCancel?: boolean },
  ): void {
    let target: WorkSession;
    try {
      target = this.app.workSessions.getWorkSession(sessionRef);
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
      return;
    }

    if (target.archivedAt) {
      this.archiveSessionInUi(target.code, options?.reason);
      return;
    }

    const running = this.inspectWorkSessionRunningInUi(target);
    const runningDetail = running.isRunning ? formatWorkSessionRunningSummary(running) : undefined;
    const details: string[] = [
      t('tui.archiveConfirm.sessionLine', { code: target.code, title: target.title }),
      t('tui.archiveConfirm.statusLine', { status: target.status }),
    ];
    if (running.isRunning && runningDetail) {
      details.push(t('tui.archiveConfirm.runningDetailLine', { detail: runningDetail }));
    }
    if (options?.reason?.trim()) {
      details.push(t('tui.archiveConfirm.reasonLine', { reason: options.reason.trim() }));
    }

    const dialog = new ConfirmDialogComponent({
      title: running.isRunning
        ? t('tui.archiveConfirm.titleRunning')
        : t('tui.archiveConfirm.title'),
      subtitle: target.code,
      danger: running.isRunning,
      ...(running.isRunning
        ? { warningBanner: t('tui.archiveConfirm.runningBanner', { code: target.code }) }
        : {}),
      details,
      note: running.isRunning
        ? t('tui.archiveConfirm.noteRunning')
        : t('tui.archiveConfirm.noteIdle'),
      confirmLabel: running.isRunning
        ? t('tui.archiveConfirm.optConfirmRunning')
        : t('tui.archiveConfirm.optConfirm'),
      confirmDesc: running.isRunning
        ? t('tui.archiveConfirm.optConfirmRunningDesc')
        : t('tui.archiveConfirm.optConfirmDesc'),
      cancelLabel: t('tui.archiveConfirm.optCancel'),
      cancelDesc: running.isRunning
        ? t('tui.archiveConfirm.optCancelRunningDesc')
        : t('tui.archiveConfirm.optCancelDesc'),
      onConfirm: () => {
        this.archiveSessionInUi(target.code, options?.reason);
        this.closeOverlay();
      },
      onCancel: () => {
        this.closeOverlay();
        if (options?.restoreSidebarFocusOnCancel && this.showTaskSidebar && !this.tui.hasOverlay()) {
          this.setSidebarFocused(true);
        }
        const cancelMsg = t('tui.app.archiveCancelled', { code: target.code });
        const mainId = this.mainSessionId();
        if (
          this.activeFeedSessionId === mainId ||
          this.activeFeedSessionId === target.transcriptSessionId
        ) {
          this.feed.addNotice('info', cancelMsg, undefined, {
            dedupKey: `hint:archive-cancel:${target.code}`,
            transient: true,
          });
        } else {
          this.showTransientStatusNotice(sanitizeInlineText(cancelMsg));
        }
        this.refreshUi();
      },
      onChange: () => {
        this.tui.requestRender();
      },
    });

    this.openOverlay(dialog, '74%', { maxHeightPct: 60, minWidth: 50 });
    this.activeArchiveConfirmDialog = dialog;
  }

  private archiveSessionInUi(sessionRef: string, reason?: string): WorkSession | undefined {
    try {
      const before = this.app.workSessions.getWorkSession(sessionRef);
      const alreadyArchived = Boolean(before.archivedAt);
      const archived = this.app.workSessionRunner.archiveSession(
        sessionRef,
        reason ? { reason } : undefined,
      );
      this.cancelPendingApprovalsForWorkSession(archived.id);
      this.clearPermissionApprovals(archived.id);
      this.clearPermissionApprovals(archived.transcriptSessionId);
      const wasActive = this.activeWorkSession?.id === archived.id;
      if (wasActive && !this.busy) {
        this.returnToMainSession({ silent: true });
      }
      const extras: string[] = [];
      if (wasActive && !this.busy) extras.push('focus cleared');
      if (reason?.trim()) extras.push(`Reason: ${reason.trim()}`);
      extras.push('View, resume, or delete in 3.Archive ($board archive)');
      this.recordSessionDispositionNotice(
        archived,
        'ok',
        alreadyArchived
          ? `WorkSession ${archived.code} is already archived: ${archived.title}`
          : `Archived ${archived.code}: ${archived.title}`,
        extras.join(' · '),
      );
      this.syncWorkingIndicators();
      this.refreshUi();
      return archived;
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
      return undefined;
    }
  }

  private unarchiveSessionInUi(sessionRef: string): WorkSession | undefined {
    try {
      const restored = this.app.workSessionRunner.unarchiveSession(sessionRef);
      this.recordSessionDispositionNotice(
        restored,
        'ok',
        `Unarchived ${restored.code}: ${restored.title}`,
        'Restored to active sessions list (press Ctrl+R or $board → 1.Sessions).',
      );
      this.refreshUi();
      return restored;
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
      return undefined;
    }
  }

  private deleteArchivedSessionInUi(sessionRef: string): WorkSession | undefined {
    try {
      const res = this.app.workSessionRunner.abortSession(sessionRef);
      this.cancelPendingApprovalsForWorkSession(res.session.id);
      this.clearPermissionApprovals(res.session.id);
      this.clearPermissionApprovals(res.session.transcriptSessionId);
      const wasActive = this.activeWorkSession?.id === res.session.id;
      this.feedCacheBySessionId.delete(res.session.transcriptSessionId);
      if (wasActive) {
        this.activeWorkSession = undefined;
        this.attachedTask = undefined;
        this.loadActiveSessionHistory({ skipSavePrevious: true });
      }
      const extras: string[] = [];
      if (res.hadRunningJob) extras.push('background run stopped');
      if (wasActive) extras.push('focus cleared');
      const deleteTitle = `Deleted ${res.session.code}: ${res.session.title}`;
      const deleteBody = extras.length > 0 ? extras.join(' · ') : undefined;
      const mainId = this.mainSessionId();
      this.appendToSessionFeed(
        mainId,
        (feed) => {
          feed.addNotice('ok', deleteTitle, deleteBody);
        },
        {
          trackMode: this.defaultSessionStyle === 'sage' ? 'sage' : 'chat',
          historyLabel: this.mainSession.title,
        },
      );
      if (this.activeFeedSessionId !== mainId) {
        this.showTransientStatusNotice(sanitizeInlineText(deleteTitle));
      }
      this.syncWorkingIndicators();
      this.refreshUi();
      return res.session;
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
      return undefined;
    }
  }

  private cancelSessionInUi(sessionRef: string, reason?: string): void {
    try {
      const res = this.app.workSessionRunner.pauseOrCancelSession(sessionRef, 'cancel', reason);
      this.cancelPendingApprovalsForWorkSession(res.session.id);
      this.clearPermissionApprovals(res.session.id);
      this.clearPermissionApprovals(res.session.transcriptSessionId);
      if (this.activeWorkSession?.id === res.session.id) {
        this.activeWorkSession = res.session;
      }
      this.recordSessionDispositionNotice(
        res.session,
        'ok',
        `Cancelled ${res.session.code}${res.hadRunningJob ? ' (background run stopped)' : ''}: ${res.session.title}`,
        reason
          ? `Reason: ${reason}`
          : 'History preserved. Use $session archive to move to 3.Archive.',
      );
      this.syncWorkingIndicators();
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private showSessionOverviewInUi(sessionRef: string): void {
    const ov = this.app.sessionTasks.getOverview(sessionRef);
    const chk = this.app.checkpoints.getLatest(ov.session.id);
    const wrapup = this.app.store.getSessionWrapup(ov.session.id);
    if (this.activeWorkSession?.id === ov.session.id) {
      this.activeWorkSession = ov.session;
    }
    const openFollowUps = wrapup ? wrapup.followUps.filter((f) => f.status === 'open') : [];
    const wtLine = formatSessionWorktreeLine(ov.session.worktree);
    const allowedNext = this.app.workSessions.getAllowedNextStatuses(ov.session.id);
    const transitionCount = this.app.workSessions.listTransitions(ov.session.id).length;
    const liveMeta = this.buildLiveSessionMetaMap().get(ov.session.id);
    const totalDurationMs = this.app.workSessions.getWorkSessionTotalDurationMs(
      ov.session.id,
      this.collectWorkSessionActiveStartTimes(ov.session.id, liveMeta),
    );
    const tokenSummary = this.resolveWorkSessionTokenUsage(ov.session.id, liveMeta, true).summary;
    const tokenBreakdown =
      tokenSummary.tasks.totalTokens > 0 || tokenSummary.delegations.totalTokens > 0
        ? formatWorkSessionUsageBreakdown(tokenSummary)
        : '';
    const lines = [
      `Style: ${ov.session.policy.style}  |  Policy: ${formatWorkSessionPolicyCompact(ov.session.policy)}  |  Permission: ${ov.session.permissionMode ?? `${this.permissionMode} (inherited)`}${ov.session.autoCreated ? '  |  Auto-offloaded' : ''}`,
      `Status: ${ov.session.status}${ov.session.archivedAt ? ` (archived ${ov.session.archivedAt})` : ''}  |  Next: ${allowedNext.join(', ') || '(none)'}`,
      `CWD: ${ov.session.cwd}`,
      ...(wtLine ? [`Worktree: ${wtLine}`] : []),
      ...(tokenSummary.total.totalTokens > 0
        ? [`Tokens: ${formatTokenUsageDetailed(tokenSummary.total)}`]
        : []),
      ...(tokenBreakdown ? [`Breakdown: ${tokenBreakdown}`] : []),
      `Goal: ${ov.session.goal}`,
      ...(ov.session.routeReason ? [`Route: ${ov.session.routeReason}`] : []),
      ...(ov.session.knowledgeRetrieval
        ? [`Knowledge Retrieval: ${formatKnowledgeRetrievalTransitionNote(ov.session.knowledgeRetrieval)}`]
        : []),
      ...(ov.session.verificationSummary ? [`Verification: ${ov.session.verificationSummary}`] : []),
      ov.activePlan
        ? `Plan: v${ov.activePlan.version} (${ov.activePlan.status}) — press Ctrl+P to inspect`
        : 'Plan: none',
      `Tasks: ${ov.tasks.length}  |  Transitions: ${transitionCount}${totalDurationMs > 0 ? `  |  Total Duration: ${formatDurationMs(totalDurationMs)}` : ''}`,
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
    this.feed.addNotice('info', `${ov.session.code}: ${ov.session.title}`, lines.join('\n'));
  }

  private isContainerTaskNode(task: SessionTask): boolean {
    const tree = this.app.sessionTasks.getTree(task.scopeType, task.scopeId);
    const findNode = (nodes: readonly SessionTaskTreeNode[]): SessionTaskTreeNode | undefined => {
      for (const node of nodes) {
        if (node.id === task.id) return node;
        if (node.children.length > 0) {
          const found = findNode(node.children);
          if (found) return found;
        }
      }
      return undefined;
    };
    return Boolean(findNode(tree.roots)?.isContainer);
  }

  private showTaskDetailInUi(
    taskId: string,
    sessionCode: string,
    options?: { readonly fallbackHint?: string },
  ): void {
    const task = this.app.store.getSessionTaskById(taskId);
    if (!task) {
      this.feed.addNotice('warn', `Task not found in ${sessionCode}`, taskId);
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }
    const taskTok = this.app.sessionTasks.getTaskTokenUsage(task.id);
    const lines = [
      ...(options?.fallbackHint ? [`Hint: ${options.fallbackHint}`] : []),
      `Status: ${task.status}  |  Attempts: ${task.attempts}${task.roleId ? `  |  Role: @${task.roleId}` : ''}`,
      `Session: ${sessionCode}${task.workerSessionId ? `  |  Worker session: ${task.workerSessionId}` : ''}`,
      `Binding: ${formatBinding(task.binding)}`,
      ...(taskTok.totalTokens > 0 ? [`Tokens: ${formatTokenUsageDetailed(taskTok)}`] : []),
      ...(task.dependsOn.length > 0 ? [`Depends on: ${task.dependsOn.join(', ')}`] : []),
      `Objective: ${task.objective || '(none)'}`,
      ...(task.acceptance ? [`Acceptance: ${task.acceptance}`] : []),
      ...(task.summary ? [`Summary: ${task.summary}`] : []),
      ...(task.error ? [`Error: ${task.error}`] : []),
      ...(task.note ? [`Note: ${task.note}`] : []),
      ...(task.artifacts.length > 0 ? [`Artifacts: ${task.artifacts.join(', ')}`] : []),
      ...(task.key
        ? [`Actions: $task run ${task.key} [--bg]  ·  $attach ${task.key}  ·  $assign ${task.key} <spec>`]
        : []),
      `Updated: ${task.updatedAt}${task.startedAt ? `  |  Started: ${task.startedAt}` : ''}${task.finishedAt ? `  |  Finished: ${task.finishedAt}` : ''}`,
    ];
    this.feed.addNotice(
      'info',
      `${sessionCode} · ${task.key ?? task.id}: ${task.title}`,
      lines.join('\n'),
      { dedupKey: `task-detail:${task.id}` },
    );
    this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
  }

  private selectEntity(target: { kind: 'domain' | 'work_session' | 'task'; id: string }): void {
    try {
      this.invalidateTokenUsageCaches();
      if (target.kind === 'domain') {
        this.invalidateDurationCaches();
        this.domain = this.app.domains.use(target.id);
        this.activeWorkSession = undefined;
        this.attachedTask = undefined;
        this.mainSession = this.app.chat.getOrCreateMainSession(this.domain, this.options.cwd);
        this.clearIncompatiblePresetForDomain(this.domain);
        this.applyEffectiveDomainPolicy(this.domain);
        this.loadActiveSessionHistory();
        void this.refreshWorkspaceAndDiagnostics();
      } else if (target.kind === 'work_session') {
        const nextSession = this.app.workSessions.getWorkSession(target.id);
        this.activeWorkSession = nextSession;
        this.attachedTask = undefined;
        const liveView = this.app.workSessionRunner.getLiveView(this.activeWorkSession.id);
        this.loadActiveSessionHistory({ deferLiveAttach: Boolean(liveView) });
        if (liveView) {
          this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode());
          if (liveView.queuedFollowUps.length > 0) {
            this.syncQueuedFollowUpNotice(nextSession.code, liveView.queuedFollowUps);
          }
        }
        void this.refreshWorkspaceAndDiagnostics();
      } else if (target.kind === 'task' && this.activeWorkSession) {
        const byKey = this.app.store.getSessionTaskByKey(
          'work_session',
          this.activeWorkSession.id,
          target.id,
        );
        const byId = !byKey ? this.app.store.getSessionTaskById(target.id) : undefined;
        const task =
          byKey ??
          (byId &&
          byId.scopeType === 'work_session' &&
          byId.scopeId === this.activeWorkSession.id
            ? byId
            : undefined);
        if (task) {
          this.attachedTask = task;
          this.loadActiveSessionHistory();
        }
      }
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  /**
   * Dedicated Agent selector ($agent): cleanly separated from Model selection.
   * Lists built-in harnesses (native / pi) + configured & auto-discovered local ACP agents
   * with one-click sync and connect.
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
    const savedPresets = this.app.agents.listAgentPresetsForDomain(this.domain.slug);
    const targetTask =
      targetSubtaskKey && this.activeWorkSession
        ? this.app.store.getSessionTaskByKey('work_session', this.activeWorkSession.id, targetSubtaskKey)
        : undefined;
    const configuredAcp = settings.acp.agents;
    const discoveredById = new Map(this.discoveredAcpAgents.map((d) => [d.id, d]));

    const items: PickerItem<string>[] = [];

    // 0. Saved Agent + Model + Effort Presets (pinned at very top for one-click switching)
    for (const preset of savedPresets) {
      const isMatched = targetSubtaskKey
        ? Boolean(
            targetTask?.binding &&
              doesBindingMatchPreset(preset, {
                harnessKind: targetTask.binding.harnessKind,
                ...(targetTask.binding.providerId ? { providerId: targetTask.binding.providerId } : {}),
                ...(targetTask.binding.acpAgentId ? { acpAgentId: targetTask.binding.acpAgentId } : {}),
                ...(targetTask.binding.model ? { model: targetTask.binding.model } : {}),
                ...(targetTask.binding.reasoningEffort
                  ? { reasoningEffort: targetTask.binding.reasoningEffort }
                  : {}),
              }),
          )
        : activePreset?.id === preset.id;
      items.push({
        id: `preset:${preset.id}`,
        group: 'PRESET',
        label: preset.id,
        ...(preset.label && preset.label !== preset.id ? { subtitle: preset.label } : {}),
        ...(isMatched ? { badge: 'active' } : {}),
        meta: formatAgentPresetSpec(preset),
        detail: [preset.id, formatAgentPresetSpec(preset), preset.description].filter(Boolean).join(' · '),
        value: `preset:${preset.id}`,
      });
    }

    if (targetSubtaskKey) {
      items.push({
        id: 'inherit',
        group: 'RESET',
        label: 'inherit',
        detail: 'Reset subtask binding to inherit domain default',
        ...(items.length > 0 ? { separatorBefore: true } : {}),
        kind: 'action',
        value: 'inherit',
      });
    }

    // 1. Built-in LLM Harnesses (native / pi)
    const providerHint = activeProvider
      ? `provider: ${activeProvider.id} (${activeProvider.defaultModel})`
      : 'no provider configured yet ($provider)';
    const builtinMeta = activeProvider
      ? `${activeProvider.id}@${activeProvider.defaultModel}`
      : 'no provider';
    const hasPrecedingSection = items.length > 0;
    items.push({
      id: 'builtin:native',
      group: 'BUILTIN',
      label: 'native',
      subtitle: 'Built-in tool loop',
      ...(activeInfo.harnessKind === 'native' ? { badge: 'active' } : {}),
      meta: builtinMeta,
      detail: `Built-in tool loop · ${providerHint}`,
      ...(hasPrecedingSection ? { separatorBefore: true } : {}),
      value: 'builtin:native',
    });
    items.push({
      id: 'builtin:pi',
      group: 'BUILTIN',
      label: 'pi',
      subtitle: 'Pi AI harness',
      ...(activeInfo.harnessKind === 'pi' ? { badge: 'active' } : {}),
      meta: builtinMeta,
      detail: `Pi AI harness · ${providerHint}`,
      value: 'builtin:pi',
    });

    // 2. Configured & Discovered Local ACP Agents (one-click connect!)
    const seenAcpIds = new Set<string>();
    for (const entry of Object.values(configuredAcp)) {
      if (!entry.enabled) continue;
      seenAcpIds.add(entry.id);
      const disc = discoveredById.get(entry.id);
      const statusTag = disc ? disc.status : 'configured';
      const cached = this.acpModelsCache.get(entry.id);
      const modelHint =
        cached && cached.availableModels.length > 0
          ? `${cached.availableModels.length} models`
          : cached?.currentModelId
            ? `default: ${cached.currentModelId}`
            : undefined;
      items.push({
        id: `acp:${entry.id}`,
        group: 'ACP',
        label: entry.id,
        ...(entry.name && entry.name !== entry.id ? { subtitle: entry.name } : {}),
        ...(activeInfo.harnessKind === 'acp' && activeInfo.acpAgentId === entry.id
          ? { badge: 'active' }
          : {}),
        meta: [modelHint, statusTag].filter(Boolean).join(' · '),
        detail: [entry.name, modelHint, statusTag, entry.command].filter(Boolean).join(' · '),
        searchText: [disc?.acpCommand, disc?.resolvedCommand, entry.command].filter(Boolean).join(' '),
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
        ...(disc.name && disc.name !== disc.id ? { subtitle: disc.name } : {}),
        meta: `${disc.status} · auto-sync`,
        detail: `${disc.name} · ${disc.status} (auto-sync & pick model+effort)`,
        searchText: [disc.acpCommand, disc.resolvedCommand].filter(Boolean).join(' '),
        value: `connect:${disc.id}`,
      });
    }

    // 3. Quick preset save, permission & ACP sync controls
    if (!targetSubtaskKey) {
      items.push({
        id: '__save_preset__',
        group: 'PRESET',
        label: '+ Save current agent+model+effort as preset…',
        detail: 'Pre-fill `$preset save <name>` to store current combo for Shift+Tab & quick switching',
        separatorBefore: true,
        kind: 'action',
        value: '__save_preset__',
      });
      items.push({
        id: '__cycle_perm_mode__',
        group: 'PERMISSION',
        label: `Permission mode: ${this.permissionMode.toUpperCase()}`,
        detail:
          this.permissionMode === 'readonly'
            ? 'READONLY (all edits/exec blocked) — press Enter to switch to ASK'
            : this.permissionMode === 'ask'
              ? 'ASK (prompts for edits/exec across native, pi & ACP) — press Enter to switch to AUTO'
              : 'AUTO (edits/exec auto-approved) — press Enter to lock to READONLY',
        kind: 'action',
        value: '__cycle_perm_mode__',
      });
      items.push({
        id: '__rescan_acp__',
        group: 'SYNC',
        label: '↻ Rescan & sync all local ACP agents',
        detail: 'Detect all installed coding agents (opencode, claude-code, codex, kimi, cursor-agent, antigravity...)',
        kind: 'action',
        value: '__rescan_acp__',
      });
    }

    const subtitle = targetSubtaskKey
      ? `Step 1/3 · Pick agent for ${targetSubtaskKey}`
      : `Active: ${activeInfo.label} · Enter chains model & effort`;

    const modal = new FuzzyPickerModal(
      targetSubtaskKey ? `Select Agent for ${targetSubtaskKey}` : 'Select Agent',
      items,
      (picked) => {
        this.closeOverlay();
        void this.applyAgentSelection(picked.value, discoveredById, targetSubtaskKey, {
          chainModelEffort: true,
        });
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
    options?: { readonly chainModelEffort?: boolean; readonly global?: boolean },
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

    const chainModelEffort = Boolean(options?.chainModelEffort);

    try {
      if (value.startsWith('preset:')) {
        const presetId = value.slice(7);
        const preset = this.app.agents.getAgentPreset(presetId);
        if (!preset) {
          throw new Error(`Agent preset '${presetId}' not found.`);
        }
        if (targetSubtaskKey && this.activeWorkSession) {
          this.app.agents.validatePresetUsable(preset, this.domain);
          const updated = this.app.sessionTasks.assignTaskWorker(
            this.activeWorkSession.id,
            targetSubtaskKey,
            toAgentPresetBinding(preset),
          );
          this.feed.addNotice(
            'ok',
            `Assigned ${updated.key ?? updated.id} → preset:${preset.id} (${formatBinding(updated.binding)})`,
          );
          this.refreshUi();
          return;
        }
        this.applyAgentPreset(preset);
        return;
      }

      if (targetSubtaskKey && this.activeWorkSession) {
        if (value === 'inherit') {
          const updated = this.app.sessionTasks.assignTaskWorker(
            this.activeWorkSession.id,
            targetSubtaskKey,
            null,
          );
          this.feed.addNotice(
            'ok',
            `Assigned ${updated.key ?? updated.id} → ${formatBinding(updated.binding)}`,
          );
          this.refreshUi();
          return;
        }
        const existingTask = this.app.store.getSessionTaskByKey(
          'work_session',
          this.activeWorkSession.id,
          targetSubtaskKey,
        );
        const existingEffort = existingTask?.binding?.reasoningEffort;
        if (value === 'builtin:native' || value === 'builtin:pi') {
          const kind = value.slice(8) as LlmHarnessKind;
          const activeProv = this.app.agents.getActiveProvider();
          if (!activeProv) {
            throw new Error('No active LLM provider configured. Run $provider first.');
          }
          if (chainModelEffort) {
            this.openBuiltinModelAndEffortFlow({
              engine: kind,
              targetSubtaskKey,
              stepOffset: 1,
              onCancelModel: () => void this.openAgentPicker(targetSubtaskKey),
            });
            return;
          }
          const binding: AgentBinding = {
            harnessKind: kind,
            providerId: activeProv.id,
            model: activeProv.defaultModel,
          };
          const updated = this.app.sessionTasks.assignTaskWorker(
            this.activeWorkSession.id,
            targetSubtaskKey,
            binding,
          );
          this.feed.addNotice(
            'ok',
            `Assigned ${updated.key ?? updated.id} → ${formatBinding(updated.binding)}`,
          );
          this.refreshUi();
          return;
        }
        let acpId: string;
        if (value.startsWith('connect:')) {
          acpId = value.slice(8);
          const disc = discoveredById.get(acpId);
          if (!disc) throw new Error(`Discovered ACP agent '${acpId}' not found.`);
          this.app.agents.syncDiscoveredAcpAgent(disc, { setAsDefault: false });
        } else {
          acpId = value.slice(4);
        }
        if (chainModelEffort) {
          const currentModel =
            existingTask?.binding?.harnessKind === 'acp' &&
            existingTask.binding.acpAgentId === acpId
              ? existingTask.binding.model
              : undefined;
          await this.openAcpModelAndEffortFlow({
            acpId,
            modelTitle: `Select Model for ${targetSubtaskKey} (acp:${acpId})`,
            effortTitle: (modelDisplay) => `Select Effort for ${targetSubtaskKey} (${modelDisplay})`,
            stepOffset: 1,
            ...(currentModel ? { currentModel } : {}),
            currentEffort: existingEffort ?? this.reasoningEffort,
            ...(existingEffort ? { escEffort: existingEffort } : {}),
            effortEscHint: existingEffort
              ? `Esc keeps think:${existingEffort}`
              : 'Esc uses default effort',
            fallbackEffortOnLoadError: true,
            onComplete: ({ model, effort }) => {
              if (!this.activeWorkSession) return;
              const binding: AgentBinding = {
                harnessKind: 'acp',
                acpAgentId: acpId,
                ...(model ? { model } : {}),
                ...(effort ? { reasoningEffort: effort } : {}),
              };
              const updated = this.app.sessionTasks.assignTaskWorker(
                this.activeWorkSession.id,
                targetSubtaskKey,
                binding,
              );
              this.feed.addNotice(
                'ok',
                `Assigned ${updated.key ?? updated.id} → ${formatBinding(updated.binding)}`,
              );
              this.refreshUi();
            },
            onCancelModel: () => {
              void this.openAgentPicker(targetSubtaskKey);
            },
          });
          return;
        }
        const binding: AgentBinding = { harnessKind: 'acp', acpAgentId: acpId };
        const updated = this.app.sessionTasks.assignTaskWorker(
          this.activeWorkSession.id,
          targetSubtaskKey,
          binding,
        );
        this.feed.addNotice(
          'ok',
          `Assigned ${updated.key ?? updated.id} → ${formatBinding(updated.binding)}`,
        );
        this.refreshUi();
        return;
      }

      // Main session agent switch
      const isGlobalScope = options?.global === true;
      const scopeTag = isGlobalScope
        ? '[scope: global]'
        : formatMutationScopeTag({ kind: 'domain', domain: this.domain });
      if (value === 'builtin:native' || value === 'builtin:pi') {
        const kind = value.slice(8) as LlmHarnessKind;
        this.llmHarnessKind = kind;
        if (isGlobalScope) {
          this.app.updateUiPreferences({ llmHarnessKind: kind });
          this.app.agents.setDefaultHarnessKind(kind);
        }
        const activeProv = this.app.agents.getActiveProvider();
        if (activeProv) {
          const nextBinding: AgentBinding = {
            harnessKind: kind,
            providerId: activeProv.id,
            model: activeProv.defaultModel,
            permissionMode: this.permissionMode,
          };
          if (!isGlobalScope) {
            this.app.updateScopedPreferences(
              { mainBinding: nextBinding },
              { domain: this.domain },
            );
            this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          }
          this.bindingOverride = nextBinding;
          this.bindingOverrideFromPreset = false;
          this.syncActivePresetState();
          void this.refreshWorkspaceAndDiagnostics();
          if (chainModelEffort) {
            this.refreshUi();
            this.openBuiltinModelAndEffortFlow({
              engine: kind,
              stepOffset: 1,
              modelEscHint: `Esc keeps ${activeProv.defaultModel}`,
              onCancelModel: () => {
                this.feed.addNotice(
                  'ok',
                  `Switched agent → ${kind} (${activeProv.id}@${activeProv.defaultModel}) ${scopeTag}`,
                  'Run $model to choose another model from this provider.',
                  { dedupKey: 'pref:agent' },
                );
                this.refreshUi();
              },
            });
            return;
          }
          this.feed.addNotice(
            'ok',
            `Switched agent → ${kind} (${activeProv.id}@${activeProv.defaultModel}) ${scopeTag}`,
            'Run $model to choose another model from this provider.',
            { dedupKey: 'pref:agent' },
          );
        } else {
          this.bindingOverride = undefined;
          this.bindingOverrideFromPreset = false;
          this.feed.addNotice(
            'warn',
            `Switched ${isGlobalScope ? 'default ' : ''}engine → ${kind}, but no LLM provider is configured yet. ${scopeTag}`,
            'Run $provider to add from models.dev or import from senv.',
            { dedupKey: 'pref:agent' },
          );
        }
      } else if (value.startsWith('connect:') || value.startsWith('acp:')) {
        const isConnect = value.startsWith('connect:');
        const id = isConnect ? value.slice(8) : value.slice(4);
        let discName: string | undefined;
        if (isConnect) {
          const disc = discoveredById.get(id);
          if (!disc) throw new Error(`Discovered ACP agent '${id}' not found.`);
          discName = disc.name;
          this.app.agents.syncDiscoveredAcpAgent(disc, { setAsDefault: isGlobalScope });
          if (isGlobalScope) {
            this.app.agents.setDefaultHarnessKind('acp');
          }
        } else if (isGlobalScope) {
          this.app.agents.updateHarnixSettings({ defaultKind: 'acp', acp: { defaultAgentId: id } });
        }
        const prevModel =
          this.bindingOverride?.harnessKind === 'acp' && this.bindingOverride.acpAgentId === id
            ? this.bindingOverride.model
            : undefined;
        const nextBinding: AgentBinding = {
          harnessKind: 'acp',
          acpAgentId: id,
          ...(prevModel ? { model: prevModel } : {}),
          permissionMode: this.permissionMode,
        };
        if (!isGlobalScope) {
          this.app.updateScopedPreferences(
            { mainBinding: nextBinding },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        }
        this.bindingOverride = nextBinding;
        this.bindingOverrideFromPreset = false;
        this.syncActivePresetState();
        void this.refreshWorkspaceAndDiagnostics();

        if (chainModelEffort) {
          const keptEffort = this.reasoningEffort;
          this.refreshUi();
          await this.openAcpModelAndEffortFlow({
            acpId: id,
            modelTitle: `Select Model (acp:${id})`,
            effortTitle: (modelDisplay) => `Select Effort (${modelDisplay})`,
            stepOffset: 1,
            ...(prevModel ? { currentModel: prevModel } : {}),
            currentEffort: keptEffort,
            escEffort: keptEffort,
            modelEscHint: 'Esc keeps default',
            effortEscHint: `Esc keeps think:${keptEffort}`,
            fallbackEffortOnLoadError: true,
            onComplete: ({ model, effort, effortChosen }) => {
              const finalEffort = effort ?? keptEffort;
              const completeBinding: AgentBinding = {
                harnessKind: 'acp',
                acpAgentId: id,
                ...(model ? { model } : {}),
                reasoningEffort: finalEffort,
                permissionMode: this.permissionMode,
              };
              if (effortChosen && effort) {
                this.reasoningEffort = effort;
                if (this.activeWorkSession && !this.attachedTask) {
                  this.sessionReasoningEffortOverrides.set(this.activeWorkSession.id, effort);
                }
              }
              this.app.updateScopedPreferences(
                {
                  ...(effortChosen && effort ? { reasoningEffort: effort } : {}),
                  ...(!isGlobalScope ? { mainBinding: completeBinding } : {}),
                },
                { domain: this.domain },
              );
              this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
              this.bindingOverride = completeBinding;
              this.bindingOverrideFromPreset = false;
              this.syncActivePresetState();
              const prefix = isConnect ? `Synced & connected` : `Connected`;
              const target = model ? `acp:${id}@${model}` : `acp:${id} default`;
              const suffix = effortChosen
                ? `· think:${finalEffort}`
                : `(kept think:${keptEffort})`;
              this.feed.addNotice('ok', `${prefix} → ${target} ${suffix} ${scopeTag}`, undefined, {
                dedupKey: 'pref:agent',
              });
              this.refreshUi();
            },
            onCancelModel: () => {
              const verb = isConnect
                ? `Synced & connected ACP agent → acp:${id}${discName ? ` (${discName})` : ''}`
                : `Connected ACP agent → acp:${id}`;
              this.feed.addNotice(
                'ok',
                `${verb} (default model · kept think:${keptEffort}) ${scopeTag}`,
                `Run $model to pick models supported by ${id}.`,
                { dedupKey: 'pref:agent' },
              );
              this.refreshUi();
            },
          });
          return;
        }

        if (isConnect) {
          this.feed.addNotice(
            'ok',
            `Synced & connected ACP agent → acp:${id}${discName ? ` (${discName})` : ''}`,
            `Run $model to pick models supported by ${id} (permission: ${this.permissionMode}).`,
            { dedupKey: 'pref:agent' },
          );
        } else {
          this.feed.addNotice(
            'ok',
            `Connected ACP agent → acp:${id}`,
            `Run $model to pick models supported by ${id}.`,
            { dedupKey: 'pref:agent' },
          );
        }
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
    readonly availableEfforts?: readonly {
      readonly value: string;
      readonly name?: string;
      readonly description?: string;
    }[];
    readonly onSelect: (effort: ReasoningEffort) => void;
    readonly onCancel: () => void;
  }): void {
    const choices = buildDynamicEffortOptions(options.availableEfforts);
    const items: PickerItem<ReasoningEffort>[] = choices.map((opt) => ({
      id: opt.value,
      group: 'EFFORT',
      label: opt.label,
      description: opt.description,
      ...(opt.value === options.currentEffort ? { badge: 'active' } : {}),
      value: opt.value as ReasoningEffort,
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
    this.openOverlay(modal, '84%');
  }

  private openPresetPicker(options?: { readonly onReturn?: () => void }): void {
    const presets = this.app.agents.listAgentPresets({ domainSlug: this.domain.slug });
    const activePreset = this.resolveActivePreset();
    const items: PickerItem<string>[] = [
      ...presets.map((p, idx) => ({
        id: `preset:${p.id}`,
        group: `#${idx + 1}`,
        label: p.id,
        ...(p.label && p.label !== p.id ? { subtitle: p.label } : {}),
        ...(activePreset?.id === p.id ? { badge: 'active' } : {}),
        meta: formatAgentPresetSpec(p),
        detail: [
          p.id,
          formatAgentPresetSpec(p),
          p.domains && p.domains.length > 0 ? `[domains: ${p.domains.join(', ')}]` : undefined,
          p.description,
        ]
          .filter(Boolean)
          .join(' · '),
        value: `preset:${p.id}`,
      })),
      {
        id: '__save_preset__',
        group: 'ADD',
        label: '+ Save current agent+model+effort as preset…',
        detail: 'Pre-fill `$preset save <name>` to store current combo for Shift+Tab',
        ...(presets.length > 0 ? { separatorBefore: true } : {}),
        kind: 'action' as const,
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
        options?.onReturn?.();
      },
      () => {
        if (options?.onReturn) {
          options.onReturn();
        } else {
          this.closeOverlay();
        }
      },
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

    const rawTokens = splitQuotedArgs(rest);
    const extracted = extractMutationScopeFromTokens(rawTokens);
    const resolvedScope = resolveInteractiveMutationScope(
      this.app,
      extracted.scopeOpts,
      this.domain,
    );
    const targetDomain =
      resolvedScope.scope.kind === 'domain' ? resolvedScope.scope.domain : this.domain;
    const tokens = extracted.tokens;
    const sub = (tokens[0] ?? '').toLowerCase();

    if (isHelpFlagToken(sub)) {
      this.feed.addNotice(
        'info',
        'Usage: $preset',
        '  $preset list | ls [--all]\n' +
          '  $preset use <name> [--global | --domain <slug>]  (or $preset <name>)\n' +
          '  $preset save <name> [--label "..."] [--desc "..."] [--domains <csv>] [--global | --domain <slug>]\n' +
          '  $preset add <name> <native|pi|acp>:<id>[@model] [--effort <off|minimal|low|medium|high|xhigh|max>] [--label "..."] [--domains <csv>]\n' +
          '  $preset remove <name> | move <name> <position> | next',
      );
      this.refreshUi();
      return;
    }

    if (sub === 'list' || sub === 'ls') {
      const showAll = tokens.includes('--all') || tokens.includes('-a');
      const presets = showAll
        ? this.app.agents.listAgentPresets()
        : this.app.agents.listAgentPresets({ domainSlug: targetDomain.slug });
      const activePreset = this.resolveActivePreset();
      if (presets.length === 0) {
        this.feed.addNotice(
          'info',
          `Agent + Model + Effort Presets (0${showAll ? '' : ` · domain:${targetDomain.slug}`})`,
          showAll
            ? 'No presets saved yet.\n  $preset save <name> [--label "..."]\n  $preset add <name> <native|pi|acp>:<id>[@model] --effort <off|minimal|low|medium|high|xhigh|max>'
            : `No presets available for domain '${targetDomain.slug}'.\n  Run '$preset list --all' to view all domains or add one with '$preset add'.`,
        );
      } else {
        const lines = presets.map((p, idx) => {
          const mark = activePreset?.id === p.id ? '★' : ' ';
          const labelPart = p.label ? ` (${p.label})` : '';
          const domainPart =
            p.domains && p.domains.length > 0 ? ` [domains: ${p.domains.join(', ')}]` : '';
          const descPart = p.description ? ` — ${p.description}` : '';
          return `${mark} ${idx + 1}. ${p.id.padEnd(16)} ${formatAgentPresetSpec(p)}${domainPart}${labelPart}${descPart}`;
        });
        this.feed.addNotice(
          'info',
          `Agent + Model + Effort Presets (${presets.length} · ${showAll ? 'all domains' : `domain:${targetDomain.slug}`} · Shift+Tab cycles)`,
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
        this.feed.addNotice('warn', 'Usage: $preset use <name> [--global | --domain <slug>]');
        this.refreshUi();
        return;
      }
      const preset = this.app.agents.getAgentPreset(id);
      if (!preset) {
        throw new Error(`Agent preset '${id}' not found. Run $preset list to inspect saved presets.`);
      }
      this.applyAgentPreset(preset, { scopeOpts: resolvedScope.scopeOpts });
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
      let domainsOpt: readonly string[] | null | undefined;
      for (let i = 2; i < tokens.length; i += 1) {
        if (tokens[i] === '--label' && tokens[i + 1]) {
          label = tokens[i + 1];
          i += 1;
        } else if ((tokens[i] === '--desc' || tokens[i] === '--description') && tokens[i + 1]) {
          description = tokens[i + 1];
          i += 1;
        } else if (tokens[i] === '--domains' && tokens[i + 1] !== undefined) {
          const raw = tokens[i + 1]!.trim();
          domainsOpt =
            !raw || raw.toLowerCase() === 'all' || raw.toLowerCase() === 'clear'
              ? null
              : raw.split(',').map((d) => d.trim()).filter(Boolean);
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
      const effectiveDomains =
        domainsOpt === null
          ? undefined
          : domainsOpt !== undefined
            ? domainsOpt
            : this.app.agents.getAgentPreset(id)?.domains;
      const allowedInCurrentDomain =
        !effectiveDomains ||
        effectiveDomains.length === 0 ||
        effectiveDomains.some((d) => d.toLowerCase() === this.domain.slug.toLowerCase());
      const saved = this.app.agents.saveAgentPreset({
        id,
        ...(label ? { label } : {}),
        binding,
        reasoningEffort: this.reasoningEffort,
        ...(description ? { description } : {}),
        ...(domainsOpt !== undefined ? { domains: domainsOpt } : {}),
        ...(allowedInCurrentDomain ? { domain: targetDomain } : {}),
      });
      let activatedScopeTag = '';
      if (allowedInCurrentDomain) {
        const activated = this.app.agents.activateAgentPreset(saved.id, {
          ...resolvedScope.scopeOpts,
          permissionMode: this.permissionMode,
        });
        activatedScopeTag = ` ${formatMutationScopeTag(activated.scope)}`;
        if (activated.scope.kind === 'global' || activated.scope.domain.id === this.domain.id) {
          this.bindingOverride = toAgentPresetBinding(saved, { permissionMode: this.permissionMode });
          this.bindingOverrideFromPreset = true;
          this.activePresetId = saved.id;
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        }
      } else {
        this.syncActivePresetState();
      }
      const scopeTag =
        saved.domains && saved.domains.length > 0 ? ` [domains: ${saved.domains.join(', ')}]` : '';
      this.feed.addNotice(
        'ok',
        `Saved preset '${saved.id}' → ${formatAgentPresetSpec(saved)}${scopeTag}${activatedScopeTag}`,
        'Use Shift+Tab to cycle presets, or pick it in $agent and $role.',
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
          'Usage: $preset add <name> <native|pi|acp>:<id>[@model] [--effort <off|minimal|low|medium|high|xhigh|max>] [--label "..."] [--desc "..."] [--domains <csv>]',
        );
        this.refreshUi();
        return;
      }
      let effort: ReasoningEffort = this.reasoningEffort;
      let modelOverride: string | undefined;
      let label: string | undefined;
      let description: string | undefined;
      let domainsOpt: readonly string[] | null | undefined;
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
        } else if (tokens[i] === '--domains' && tokens[i + 1] !== undefined) {
          const raw = tokens[i + 1]!.trim();
          domainsOpt =
            !raw || raw.toLowerCase() === 'all' || raw.toLowerCase() === 'clear'
              ? null
              : raw.split(',').map((d) => d.trim()).filter(Boolean);
          i += 1;
        }
      }
      const parsed = parseBindingSpec(spec, { ...(modelOverride ? { model: modelOverride } : {}) });
      const effectiveDomains =
        domainsOpt === null
          ? undefined
          : domainsOpt !== undefined
            ? domainsOpt
            : this.app.agents.getAgentPreset(id)?.domains;
      const allowedInCurrentDomain =
        !effectiveDomains ||
        effectiveDomains.length === 0 ||
        effectiveDomains.some((d) => d.toLowerCase() === this.domain.slug.toLowerCase());
      const saved = this.app.agents.saveAgentPreset({
        id,
        ...(label ? { label } : {}),
        binding: parsed,
        reasoningEffort: effort,
        ...(description ? { description } : {}),
        ...(domainsOpt !== undefined ? { domains: domainsOpt } : {}),
        ...(allowedInCurrentDomain ? { domain: this.domain } : {}),
      });
      this.syncActivePresetState();
      const scopeTag =
        saved.domains && saved.domains.length > 0 ? ` [domains: ${saved.domains.join(', ')}]` : '';
      this.feed.addNotice(
        'ok',
        `Saved preset '${saved.id}' → ${formatAgentPresetSpec(saved)}${scopeTag}`,
      );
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
      this.applyAgentPreset(directPreset, { scopeOpts: resolvedScope.scopeOpts });
      return;
    }

    this.feed.addNotice(
      'warn',
      'Usage: $preset [list | use <name> | save <name> | add <name> <spec> [--effort <level>] | remove <name> | move <name> <pos> | next]',
    );
    this.refreshUi();
  }

  private resolveAcpAdvertisedEfforts(
    state: ResolvedAcpModelsState,
    selectedModel?: string,
  ):
    | readonly {
        readonly value: string;
        readonly name?: string;
        readonly description?: string;
      }[]
    | undefined {
    const effectiveModelKey = selectedModel ?? state.currentModelId;
    const perModelLevels = effectiveModelKey
      ? state.modelThoughtLevels?.[effectiveModelKey]
      : undefined;
    if (perModelLevels && perModelLevels.length > 0) {
      return perModelLevels.map((value) => {
        const matched = state.thoughtLevel?.availableValues.find(
          (o) => o.value.toLowerCase() === value.toLowerCase(),
        );
        return matched ?? { value };
      });
    }
    if (
      state.thoughtLevel?.availableValues &&
      (!selectedModel || selectedModel === state.currentModelId)
    ) {
      return state.thoughtLevel.availableValues;
    }
    return undefined;
  }

  private async openAcpModelAndEffortFlow(options: {
    readonly acpId: string;
    readonly modelTitle: string;
    readonly effortTitle: (modelDisplay: string) => string;
    readonly stepOffset: 0 | 1;
    readonly currentModel?: string;
    readonly currentEffort: ReasoningEffort;
    readonly escEffort?: ReasoningEffort;
    readonly modelEscHint?: string;
    readonly effortEscHint: string;
    readonly forceRefresh?: boolean;
    readonly fallbackEffortOnLoadError?: boolean;
    readonly onComplete: (result: {
      readonly model?: string;
      readonly effort?: ReasoningEffort;
      readonly effortChosen: boolean;
    }) => void;
    readonly onCancelModel: () => void;
  }): Promise<void> {
    const { acpId, stepOffset } = options;
    let state = options.forceRefresh ? undefined : this.acpModelsCache.get(acpId);
    if (!state) {
      if (options.forceRefresh) {
        this.setBusy(true, `Probing live ACP models for ${acpId}`);
      }
      try {
        state = await this.app.agents.listAcpModels(acpId, this.currentCwd(), {
          forceLiveProbe: Boolean(options.forceRefresh),
        });
        this.acpModelsCache.set(acpId, state);
        this.refreshUi();
      } catch (err) {
        this.feed.addNotice(
          'warn',
          `Could not load models for acp:${acpId}`,
          `${err instanceof Error ? err.message : String(err)}\nYou can still specify a model directly via $model <modelId>, or switch agent with $agent.`,
        );
        this.refreshUi();
        if (options.fallbackEffortOnLoadError) {
          this.openEffortPicker({
            title: options.effortTitle(`acp:${acpId} default`),
            subtitle: `Step ${2 + stepOffset}/${2 + stepOffset} · ${options.effortEscHint}`,
            currentEffort: options.currentEffort,
            onSelect: (effort) => {
              options.onComplete({ effort, effortChosen: true });
            },
            onCancel: () => {
              options.onComplete({
                ...(options.escEffort ? { effort: options.escEffort } : {}),
                effortChosen: false,
              });
            },
          });
        } else {
          options.onCancelModel();
        }
        return;
      } finally {
        if (options.forceRefresh) {
          this.setBusy(false);
        }
      }
    }

    const items: PickerItem<string>[] = [
      {
        id: '__acp_default__',
        group: 'DEFAULT',
        label: state.currentModelId ? `default (${state.currentModelId})` : 'default',
        ...(!options.currentModel ? { badge: 'active' } : {}),
        meta: `acp:${acpId}`,
        detail: `Let acp:${acpId} use its own default model${state.currentModelId ? ` (${state.currentModelId})` : ''}`,
        value: '__acp_default__',
      },
      ...state.availableModels.map((m) => ({
        id: m.id,
        group: 'MODEL',
        label: m.id,
        ...(m.name && m.name !== m.id ? { subtitle: m.name } : {}),
        ...(options.currentModel === m.id || (!options.currentModel && state.currentModelId === m.id)
          ? { badge: 'active' }
          : {}),
        meta: `acp:${acpId}`,
        detail: [m.id, m.name && m.name !== m.id ? m.name : '', m.description, `acp:${acpId}`]
          .filter(Boolean)
          .join(' · '),
        value: m.id,
      })),
      {
        id: '__refresh_acp_models__',
        group: 'SYNC',
        label: `↻ Probe live ACP process (${acpId})`,
        detail: 'Spawn live ACP probe & merge with local config (slower)',
        separatorBefore: true,
        kind: 'action' as const,
        value: '__refresh_acp_models__',
      },
    ];

    const sourceLabel = state.detail ?? state.source;
    const stepPrefix = `Step ${1 + stepOffset}/${2 + stepOffset}`;
    const baseSubtitle =
      state.availableModels.length > 0
        ? stepOffset === 0 && !options.modelEscHint
          ? `${stepPrefix} · ${state.availableModels.length} model(s) · ${sourceLabel}`
          : `${stepPrefix} · ${state.availableModels.length} model(s)`
        : `${stepPrefix} · No local or advertised model list found`;
    const subtitle = options.modelEscHint ? `${baseSubtitle} · ${options.modelEscHint}` : baseSubtitle;

    const modal = new FuzzyPickerModal(
      options.modelTitle,
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value === '__refresh_acp_models__') {
          void this.openAcpModelAndEffortFlow({ ...options, forceRefresh: true });
          return;
        }
        const isDefault = picked.value === '__acp_default__';
        const selectedModel = isDefault ? undefined : picked.value;
        const modelDisplay = selectedModel ? `acp:${acpId}@${selectedModel}` : `acp:${acpId} default`;
        const advertisedEfforts = this.resolveAcpAdvertisedEfforts(state, selectedModel);
        this.openEffortPicker({
          title: options.effortTitle(modelDisplay),
          subtitle: `Step ${2 + stepOffset}/${2 + stepOffset} · ${options.effortEscHint}`,
          currentEffort: options.currentEffort,
          ...(advertisedEfforts ? { availableEfforts: advertisedEfforts } : {}),
          onSelect: (effort) => {
            options.onComplete({
              ...(selectedModel ? { model: selectedModel } : {}),
              effort,
              effortChosen: true,
            });
          },
          onCancel: () => {
            options.onComplete({
              ...(selectedModel ? { model: selectedModel } : {}),
              ...(options.escEffort ? { effort: options.escEffort } : {}),
              effortChosen: false,
            });
          },
        });
      },
      () => {
        this.closeOverlay();
        options.onCancelModel();
      },
      () => this.tui.requestRender(),
      subtitle,
    );
    this.openOverlay(modal, '82%');
  }

  private openBuiltinModelAndEffortFlow(options: {
    readonly engine: LlmHarnessKind;
    readonly targetSubtaskKey?: string;
    readonly allProviders?: boolean;
    readonly stepOffset: 0 | 1;
    readonly modelEscHint?: string;
    readonly onCancelModel?: () => void;
  }): void {
    const activeInfo = this.resolveActiveBindingInfo();
    const enabledProviders = this.app.agents.listProviders().filter((p) => p.enabled);
    const activeProvider = this.app.agents.getActiveProvider();
    const { engine, targetSubtaskKey, stepOffset } = options;

    const providersToShow = options.allProviders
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
        const label = options.allProviders ? `${p.id} / ${m}` : m;
        const metaParts = [p.id, ...metaTags, ...(m === p.defaultModel ? ['default'] : [])];
        items.push({
          id: `${engine}:${p.id}@${m}`,
          group: 'MODEL',
          label,
          ...(activeInfo.providerId === p.id && activeInfo.model === m ? { badge: 'active' } : {}),
          meta: metaParts.join(' · '),
          detail: `${engine}:${p.id}@${m}${metaTags.length > 0 ? ` · ${metaTags.join(' · ')}` : ''}${m === p.defaultModel ? ' · default' : ''}`,
          value: `${engine}:${p.id}@${m}`,
        });
      }
    }

    if (!targetSubtaskKey && !options.allProviders && enabledProviders.length > 1) {
      items.push({
        id: '__show_all_providers__',
        group: 'MORE',
        label: `Show models from all ${enabledProviders.length} enabled providers…`,
        detail: 'Expand beyond active provider',
        separatorBefore: items.length > 0,
        kind: 'action',
        value: '__show_all_providers__',
      });
    }

    if (items.length === 0) {
      this.feed.addNotice(
        'warn',
        'No LLM providers configured for built-in harness.',
        'Run $provider to add from models.dev or senv, or run $agent to connect a local ACP agent.',
      );
      this.refreshUi();
      return;
    }

    const stepPrefix = `Step ${1 + stepOffset}/${2 + stepOffset}`;
    const baseSubtitle = options.allProviders
      ? `${stepPrefix} · All ${enabledProviders.length} providers · ${engine}`
      : activeProvider
        ? `${stepPrefix} · Provider: ${activeProvider.id} · ${engine}`
        : `${stepPrefix} · Engine: ${engine}`;
    const scopeSubtitle = options.modelEscHint
      ? `${baseSubtitle} · ${options.modelEscHint}`
      : baseSubtitle;

    const modal = new FuzzyPickerModal(
      targetSubtaskKey ? `Select Model for ${targetSubtaskKey}` : 'Select Model',
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value === '__show_all_providers__') {
          this.openBuiltinModelAndEffortFlow({ ...options, allProviders: true });
          return;
        }
        try {
          const parsed = parseBindingSpec(picked.value, { permissionMode: this.permissionMode });
          const targetTask =
            targetSubtaskKey && this.activeWorkSession
              ? this.app.store.getSessionTaskByKey(
                  'work_session',
                  this.activeWorkSession.id,
                  targetSubtaskKey,
                )
              : undefined;
          const keptEffort: ReasoningEffort =
            targetSubtaskKey && targetTask?.binding?.reasoningEffort
              ? targetTask.binding.reasoningEffort
              : this.reasoningEffort;

          const applyModelAndEffort = (chosenEffort: ReasoningEffort | undefined): void => {
            try {
              if (targetSubtaskKey && this.activeWorkSession) {
                const subBinding: AgentBinding = {
                  ...stripBindingPermission(parsed),
                  ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
                };
                const updated = this.app.sessionTasks.assignTaskWorker(
                  this.activeWorkSession.id,
                  targetSubtaskKey,
                  subBinding,
                );
                this.feed.addNotice(
                  'ok',
                  `Assigned ${updated.key ?? updated.id} → ${formatBinding(updated.binding)}`,
                );
              } else {
                const finalEffort = chosenEffort ?? keptEffort;
                const nextBinding: AgentBinding = {
                  ...parsed,
                  reasoningEffort: finalEffort,
                };
                if (chosenEffort) {
                  this.reasoningEffort = chosenEffort;
                }
                const updated = this.app.updateScopedPreferences(
                  {
                    mainBinding: nextBinding,
                    ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
                  },
                  { domain: this.domain },
                );
                this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
                this.bindingOverride = nextBinding;
                this.bindingOverrideFromPreset = false;
                if (chosenEffort && this.activeWorkSession && !this.attachedTask) {
                  this.sessionReasoningEffortOverrides.set(this.activeWorkSession.id, chosenEffort);
                }
                this.syncActivePresetState();
                const scopeTag = formatMutationScopeTag(updated.scope);
                this.feed.addNotice(
                  'ok',
                  chosenEffort
                    ? `Active model → ${formatBinding(this.bindingOverride)} ${scopeTag}`
                    : `Active model → ${formatBinding(parsed)} (kept think:${keptEffort}) ${scopeTag}`,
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
          const modelMeta =
            parsed.providerId && parsed.model
              ? this.app.agents.getModelMetadata(parsed.providerId, parsed.model)
              : undefined;
          const advertisedEfforts =
            modelMeta?.reasoningEfforts && modelMeta.reasoningEfforts.length > 0
              ? modelMeta.reasoningEfforts.map((value) => ({ value }))
              : undefined;
          this.openEffortPicker({
            title: targetSubtaskKey
              ? `Select Effort for ${targetSubtaskKey} (${label})`
              : `Select Effort (${label})`,
            subtitle: `Step ${2 + stepOffset}/${2 + stepOffset} · Esc keeps think:${keptEffort}`,
            currentEffort: keptEffort,
            ...(advertisedEfforts ? { availableEfforts: advertisedEfforts } : {}),
            onSelect: (effort) => applyModelAndEffort(effort),
            onCancel: () => applyModelAndEffort(undefined),
          });
        } catch (err) {
          this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
          this.refreshUi();
        }
      },
      () => {
        this.closeOverlay();
        options.onCancelModel?.();
      },
      () => this.tui.requestRender(),
      scopeSubtitle,
    );
    this.openOverlay(modal, '82%');
  }

  /**
   * Dedicated Model selector ($model): strictly lists models for the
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
      const keptEffort = this.reasoningEffort;
      await this.openAcpModelAndEffortFlow({
        acpId,
        modelTitle: `Select Model (acp:${acpId})`,
        effortTitle: (modelDisplay) => `Select Effort (${modelDisplay})`,
        stepOffset: 0,
        ...(activeInfo.model ? { currentModel: activeInfo.model } : {}),
        currentEffort: keptEffort,
        escEffort: keptEffort,
        effortEscHint: `Esc keeps think:${keptEffort}`,
        ...(pickerOpts?.forceRefresh ? { forceRefresh: true } : {}),
        onComplete: ({ model, effort, effortChosen }) => {
          const finalEffort = effort ?? keptEffort;
          const nextBinding: AgentBinding = {
            harnessKind: 'acp',
            acpAgentId: acpId,
            ...(model ? { model } : {}),
            reasoningEffort: finalEffort,
            permissionMode: this.permissionMode,
          };
          if (effortChosen && effort) {
            this.reasoningEffort = effort;
            if (this.activeWorkSession && !this.attachedTask) {
              this.sessionReasoningEffortOverrides.set(this.activeWorkSession.id, effort);
            }
          }
          const updated = this.app.updateScopedPreferences(
            {
              mainBinding: nextBinding,
              ...(effortChosen && effort ? { reasoningEffort: effort } : {}),
            },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          this.bindingOverride = nextBinding;
          this.bindingOverrideFromPreset = false;
          this.syncActivePresetState();
          const scopeTag = formatMutationScopeTag(updated.scope);
          this.feed.addNotice(
            'ok',
            effortChosen
              ? model
                ? `Active model → acp:${acpId}@${model} · think:${finalEffort} ${scopeTag}`
                : `Model reset to acp:${acpId} default · think:${finalEffort} ${scopeTag}`
              : model
                ? `Active model → acp:${acpId}@${model} (kept think:${keptEffort}) ${scopeTag}`
                : `Model reset to acp:${acpId} default (kept think:${keptEffort}) ${scopeTag}`,
            undefined,
            { dedupKey: 'pref:model' },
          );
          this.refreshUi();
        },
        onCancelModel: () => {},
      });
      return;
    }

    // Branch B: Built-in LLM harness (native / pi) -> show active Provider models only
    const engine: LlmHarnessKind =
      activeInfo.harnessKind === 'pi'
        ? 'pi'
        : activeInfo.harnessKind === 'native'
          ? 'native'
          : this.llmHarnessKind;
    this.openBuiltinModelAndEffortFlow({
      engine,
      ...(targetSubtaskKey ? { targetSubtaskKey } : {}),
      ...(pickerOpts?.allProviders ? { allProviders: true } : {}),
      stepOffset: 0,
    });
  }

  private async openProviderHub(options?: { readonly onReturn?: () => void }): Promise<void> {
    const providers = this.app.agents.listProviders();
    const activeId = this.app.agents.getActiveProviderId();
    const catStatus = this.app.agents.getCatalogStatus();

    const items: PickerItem<string>[] = [
      ...providers.map((p) => ({
        id: `use:${p.id}`,
        group: p.id === activeId ? 'ACTIVE' : p.enabled ? 'PROV' : 'OFF',
        label: p.id,
        ...(p.id === activeId ? { badge: 'active' } : {}),
        meta: `${p.defaultModel} · ${p.models.length} models`,
        detail: `${p.id} · ${p.defaultModel} (${p.models.length} models) · ${p.baseUrl}`,
        value: `use:${p.id}`,
      })),
      {
        id: '__catalog__',
        group: 'ADD',
        label: '+ Add 3rd-party provider from models.dev catalog…',
        meta: catStatus.cached
          ? `${catStatus.providerCount} providers · ${catStatus.modelCount} models`
          : 'models.dev',
        detail: catStatus.cached
          ? `${catStatus.providerCount} providers / ${catStatus.modelCount} models cached`
          : 'Fetch latest provider & model catalog from models.dev',
        ...(providers.length > 0 ? { separatorBefore: true } : {}),
        kind: 'action' as const,
        value: '__catalog__',
      },
      {
        id: '__senv__',
        group: 'SENV',
        label: '+ Import provider from senv…',
        detail: 'Pick one or all providers from local `senv ai provider` (zero plaintext keys)',
        kind: 'action' as const,
        value: '__senv__',
      },
      {
        id: '__refresh_catalog__',
        group: 'SYNC',
        label: '↻ Refresh models.dev catalog cache',
        ...(catStatus.fetchedAt ? { meta: formatRelativeTime(catStatus.fetchedAt) } : {}),
        detail: catStatus.fetchedAt
          ? `Last synced ${formatRelativeTime(catStatus.fetchedAt)}`
          : 'Download https://models.dev/api.json',
        kind: 'action' as const,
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
          const prov = this.app.agents.getProvider(targetId);
          if (prov) {
            const nextBinding: AgentBinding = {
              harnessKind: this.llmHarnessKind,
              providerId: prov.id,
              model: prov.defaultModel,
              permissionMode: this.permissionMode,
            };
            const updated = this.app.updateScopedPreferences(
              { mainBinding: nextBinding },
              { domain: this.domain },
            );
            this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
            this.bindingOverride = nextBinding;
            this.bindingOverrideFromPreset = false;
            this.syncActivePresetState();
            this.feed.addNotice(
              'ok',
              `Active model → ${formatBinding(nextBinding)} ${formatMutationScopeTag(updated.scope)}`,
              'To change the global default provider for all domains, run `$provider use <id> --global`.',
            );
            void this.refreshWorkspaceAndDiagnostics();
            this.refreshUi();
          } else {
            this.feed.addNotice('err', `Provider '${targetId}' not found.`);
            this.refreshUi();
          }
          options?.onReturn?.();
        }
      },
      () => {
        if (options?.onReturn) {
          options.onReturn();
        } else {
          this.closeOverlay();
        }
      },
      () => this.tui.requestRender(),
      activeId ? `Active: ${activeId}` : 'Select or add a provider',
    );
    this.openOverlay(modal, '84%');
  }

  private activateProviderInUi(
    providerId: string,
    options?: { readonly global?: boolean },
  ): void {
    try {
      if (options?.global !== true) {
        this.feed.addNotice(
          'err',
          "Refusing to switch the global default LLM provider without --global (this affects all domains inheriting the global default). Pass '$provider use <id> --global' to update the global default, or use '$model <id>' / '$role set main <spec>' for the active domain.",
        );
        this.refreshUi();
        return;
      }
      const prov = this.app.agents.useProvider(providerId);
      this.bindingOverride = {
        harnessKind: this.llmHarnessKind,
        providerId: prov.id,
        model: prov.defaultModel,
        permissionMode: this.permissionMode,
      };
      this.bindingOverrideFromPreset = false;
      this.syncActivePresetState();
      this.feed.addNotice(
        'ok',
        `Active provider → ${prov.id} (${prov.defaultModel}, ${prov.models.length} models) [scope: global]`,
        'Run $model to pick models from this provider.',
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
        label: cp.id,
        ...(cp.name && cp.name !== cp.id ? { subtitle: cp.name } : {}),
        ...(readyEnv ? { badge: 'ready' } : {}),
        meta: `${cp.models.length} models · ${envTag}`,
        detail: `${cp.id} (${cp.name}) · ${cp.models.length} models · ${envTag} · ${cp.defaultBaseUrl}`,
        value: cp.id,
      };
    });

    const modal = new FuzzyPickerModal(
      'models.dev Provider Catalog',
      items,
      (picked) => {
        this.closeOverlay();
        try {
          const added = this.app.agents.addProviderFromCatalog(picked.value, { activate: false });
          const envNote = added.apiKeyEnv
            ? process.env[added.apiKeyEnv]?.trim()
              ? `Using env ${added.apiKeyEnv} (detected).`
              : `Export ${added.apiKeyEnv} in your shell (or run \`orc provider add ${added.id} --api-key ...\`).`
            : 'Configure API credentials before sending requests.';
          this.feed.addNotice(
            'ok',
            `Added provider '${added.id}' (${added.models.length} models, default ${added.defaultModel})`,
            `${envNote}\nRun $model all to pick a model for this domain, or $provider use ${added.id} --global to set as global default.`,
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
        meta: `${p.defaultModel} · ${p.models.length} models`,
        detail: `${p.alias} · ${p.defaultModel} (${p.models.length} models) · ${p.baseUrl}`,
        value: p.alias,
      })),
      {
        id: '__all__',
        group: 'ALL',
        label: `Import all ${profiles.length} senv providers`,
        detail: 'Sync all profiles (active provider stays focused in $model)',
        separatorBefore: true,
        kind: 'action' as const,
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
    readonly includePresets?: boolean;
    readonly currentBinding?: AgentBinding;
  } = {}): PickerItem<
    | { readonly kind: 'inherit' }
    | { readonly kind: 'preset'; readonly binding: AgentBinding }
    | { readonly kind: 'binding'; readonly binding: AgentBinding }
    | {
        readonly kind: 'acp';
        readonly acpAgentId: string;
        readonly connectDiscovered?: DiscoveredLocalAgent;
      }
  >[] {
    const items: PickerItem<
      | { readonly kind: 'inherit' }
      | { readonly kind: 'preset'; readonly binding: AgentBinding }
      | { readonly kind: 'binding'; readonly binding: AgentBinding }
      | {
          readonly kind: 'acp';
          readonly acpAgentId: string;
          readonly connectDiscovered?: DiscoveredLocalAgent;
        }
    >[] = [];

    // Saved Agent + Model + Effort presets pinned at very top for one-click role/council binding
    const presets = options.includePresets === false ? [] : this.app.agents.listAgentPresets();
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
        label: preset.id,
        ...(preset.label && preset.label !== preset.id ? { subtitle: preset.label } : {}),
        ...(isCurrent ? { badge: 'active' } : {}),
        meta: formatAgentPresetSpec(preset),
        detail: [preset.id, formatAgentPresetSpec(preset), preset.description].filter(Boolean).join(' · '),
        value: { kind: 'preset', binding },
      });
    }

    if (options.includeInherit) {
      items.push({
        id: 'inherit',
        group: 'DEFAULT',
        label: 'inherit',
        subtitle: 'domain/global default',
        detail: 'Reset binding to inherit active domain or global default',
        ...(items.length > 0 ? { separatorBefore: true } : {}),
        kind: 'action',
        value: { kind: 'inherit' },
      });
    }

    const providers = this.app.agents.listProviders().filter((p) => p.enabled);
    let addedProviderSep = false;
    for (const p of providers) {
      const models = p.models.length > 0 ? p.models : [p.defaultModel];
      for (const model of models) {
        for (const kind of ['native', 'pi'] as const) {
          const binding: AgentBinding = { harnessKind: kind, providerId: p.id, model };
          const isCurrent = Boolean(
            options.currentBinding?.harnessKind === kind &&
              options.currentBinding.providerId === p.id &&
              options.currentBinding.model === model,
          );
          const badge = isCurrent
            ? 'active'
            : model === p.defaultModel && kind === 'native'
              ? 'default'
              : undefined;
          const needsSep = !addedProviderSep && items.length > 0;
          if (needsSep) addedProviderSep = true;
          items.push({
            id: `${kind}:${p.id}@${model}`,
            group: kind.toUpperCase(),
            label: `${kind}:${p.id}@${model}`,
            ...(badge ? { badge } : {}),
            meta: `${p.name} (${p.kind})`,
            detail: `${kind}:${p.id}@${model} · ${p.name} (${p.kind}) · pick effort`,
            ...(needsSep ? { separatorBefore: true } : {}),
            value: { kind: 'binding', binding },
          });
        }
      }
    }

    const settings = this.app.agents.getHarnixSettings();
    const discoveredById = new Map(this.discoveredAcpAgents.map((d) => [d.id, d]));
    const seenAcpIds = new Set<string>();
    let addedAcpSep = false;
    for (const acp of Object.values(settings.acp.agents).filter((a) => a.enabled)) {
      seenAcpIds.add(acp.id);
      const disc = discoveredById.get(acp.id);
      const cached = this.acpModelsCache.get(acp.id);
      const modelHint =
        cached && cached.availableModels.length > 0
          ? `${cached.availableModels.length} models`
          : cached?.currentModelId
            ? `default: ${cached.currentModelId}`
            : undefined;
      const isCurrent = Boolean(
        options.currentBinding?.harnessKind === 'acp' &&
          options.currentBinding.acpAgentId === acp.id,
      );
      const needsSep = !addedAcpSep && items.length > 0;
      if (needsSep) addedAcpSep = true;
      items.push({
        id: `acp:${acp.id}`,
        group: 'ACP',
        label: `acp:${acp.id}`,
        ...(acp.name && acp.name !== acp.id ? { subtitle: acp.name } : {}),
        ...(isCurrent ? { badge: 'active' } : {}),
        meta: [modelHint, 'pick model+effort'].filter(Boolean).join(' · '),
        detail: [acp.name, modelHint, acp.command, 'pick model+effort']
          .filter(Boolean)
          .join(' · '),
        searchText: [disc?.acpCommand, disc?.resolvedCommand, acp.command].filter(Boolean).join(' '),
        ...(needsSep ? { separatorBefore: true } : {}),
        value: { kind: 'acp', acpAgentId: acp.id },
      });
    }

    for (const disc of this.discoveredAcpAgents) {
      if (disc.status === 'not_found' || seenAcpIds.has(disc.id)) continue;
      seenAcpIds.add(disc.id);
      const needsSep = !addedAcpSep && items.length > 0;
      if (needsSep) addedAcpSep = true;
      items.push({
        id: `connect:${disc.id}`,
        group: disc.status === 'ready' ? 'CONNECT' : 'BRIDGE',
        label: `acp:${disc.id}`,
        ...(disc.name && disc.name !== disc.id ? { subtitle: disc.name } : {}),
        meta: `${disc.status} · auto-sync`,
        detail: `${disc.name} · ${disc.status} · auto-sync & pick model+effort`,
        searchText: [disc.acpCommand, disc.resolvedCommand].filter(Boolean).join(' '),
        ...(needsSep ? { separatorBefore: true } : {}),
        value: { kind: 'acp', acpAgentId: disc.id, connectDiscovered: disc },
      });
    }
    return items;
  }

  private resolveCandidateBindingSelection(
    choice:
      | { readonly kind: 'inherit' }
      | { readonly kind: 'preset'; readonly binding: AgentBinding }
      | { readonly kind: 'binding'; readonly binding: AgentBinding }
      | {
          readonly kind: 'acp';
          readonly acpAgentId: string;
          readonly connectDiscovered?: DiscoveredLocalAgent;
        },
    options: {
      readonly targetLabel: string;
      readonly currentBinding?: AgentBinding;
      readonly onResolve: (binding: AgentBinding | null) => void;
      readonly onBack: () => void;
    },
  ): void {
    if (choice.kind === 'inherit') {
      options.onResolve(null);
      return;
    }
    if (choice.kind === 'preset') {
      options.onResolve(choice.binding);
      return;
    }
    if (choice.kind === 'binding') {
      const existingEffort = options.currentBinding?.reasoningEffort;
      const currentEffort = existingEffort ?? this.reasoningEffort;
      const label = `${choice.binding.providerId ?? choice.binding.harnessKind}@${choice.binding.model ?? 'default'}`;
      const modelMeta =
        choice.binding.providerId && choice.binding.model
          ? this.app.agents.getModelMetadata(choice.binding.providerId, choice.binding.model)
          : undefined;
      const advertisedEfforts =
        modelMeta?.reasoningEfforts && modelMeta.reasoningEfforts.length > 0
          ? modelMeta.reasoningEfforts.map((value) => ({ value }))
          : undefined;
      this.openEffortPicker({
        title: `Select Effort for ${options.targetLabel} (${label})`,
        subtitle: existingEffort
          ? `Step 2/2 · Esc keeps think:${existingEffort}`
          : 'Step 2/2 · Esc uses default effort',
        currentEffort,
        ...(advertisedEfforts ? { availableEfforts: advertisedEfforts } : {}),
        onSelect: (effort) => {
          options.onResolve({ ...choice.binding, reasoningEffort: effort });
        },
        onCancel: () => {
          options.onResolve(
            existingEffort
              ? { ...choice.binding, reasoningEffort: existingEffort }
              : choice.binding,
          );
        },
      });
      return;
    }

    // ACP agent -> auto-sync if newly discovered, then chain Model -> Effort
    try {
      if (choice.connectDiscovered) {
        this.app.agents.syncDiscoveredAcpAgent(choice.connectDiscovered, { setAsDefault: false });
      }
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
      options.onBack();
      return;
    }

    const currentModel =
      options.currentBinding?.harnessKind === 'acp' &&
      options.currentBinding.acpAgentId === choice.acpAgentId
        ? options.currentBinding.model
        : undefined;
    const existingEffort = options.currentBinding?.reasoningEffort;
    const currentEffort = existingEffort ?? this.reasoningEffort;
    void this.openAcpModelAndEffortFlow({
      acpId: choice.acpAgentId,
      modelTitle: `Select Model for ${options.targetLabel} (acp:${choice.acpAgentId})`,
      effortTitle: (modelDisplay) => `Select Effort for ${options.targetLabel} (${modelDisplay})`,
      stepOffset: 1,
      ...(currentModel ? { currentModel } : {}),
      currentEffort,
      ...(existingEffort ? { escEffort: existingEffort } : {}),
      effortEscHint: existingEffort
        ? `Esc keeps think:${existingEffort}`
        : 'Esc uses default effort',
      fallbackEffortOnLoadError: true,
      onComplete: ({ model, effort }) => {
        options.onResolve({
          harnessKind: 'acp',
          acpAgentId: choice.acpAgentId,
          ...(model ? { model } : {}),
          ...(effort ? { reasoningEffort: effort } : {}),
        });
      },
      onCancelModel: () => {
        options.onBack();
      },
    });
  }

  private formatRoleCandidateChain(
    view: ReturnType<OrcApp['roles']['getRoleView']>,
  ): string {
    if (view.configuredFallbacks.length === 0) {
      return view.effectiveLabel;
    }
    return `${view.effectiveLabel} -> ${view.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')}`;
  }

  private openRoleStudioPicker(options?: { readonly onReturn?: () => void }): void {
    const roles = this.app.roles.listRoles(this.domain);
    const scenarios = this.app.roles.listScenarios(this.domain);
    const overrideCount = scenarios.filter((s) => s.overridden).length;
    const missingCount = scenarios.filter((s) => s.presetMissing).length;
    const items: PickerItem<RoleId | '__scenarios__'>[] = [
      ...roles.map((r): PickerItem<RoleId | '__scenarios__'> => {
        const chain = this.formatRoleCandidateChain(r);
        return {
          id: r.id,
          group: r.permissionPolicy === 'readonly' ? 'RO' : 'RW',
          label: `@${r.id}`,
          subtitle: r.spec.titleZh,
          badge:
            r.configuredFallbacks.length > 0
              ? `${r.inherited ? 'inherit' : 'custom'}+${r.configuredFallbacks.length}`
              : r.inherited
                ? 'inherit'
                : 'custom',
          meta: chain.replace(/ -> /gu, ' → '),
          detail: `@${r.id} (${r.spec.titleZh}) · ${r.spec.summary} · ${chain}`,
          searchText: `${r.spec.name} ${r.spec.titleZh} ${r.spec.summary}`,
          value: r.id,
        };
      }),
      {
        id: '__scenarios__',
        group: 'MAP',
        label: 'Scenario Target Mappings',
        subtitle: '场景目标映射表',
        badge:
          missingCount > 0
            ? `${scenarios.length} / ${overrideCount} ovr / ${missingCount}!`
            : `${scenarios.length} / ${overrideCount} ovr`,
        detail: 'Bind each LLM scenario to a Role, saved Preset, or direct Agent+Provider+Model (+ effort)',
        separatorBefore: true,
        kind: 'action',
        value: '__scenarios__',
      },
    ];

    const modal = new FuzzyPickerModal(
      'Roles, Council & Scenario Mappings (10 roles)',
      items,
      (picked) => {
        this.closeOverlay();
        const childReturn = {
          onReturn: () => this.openRoleStudioPicker(options),
        };
        if (picked.value === '__scenarios__') {
          this.openScenarioMappingsPicker(childReturn);
        } else if (picked.value === 'council') {
          this.openCouncilManagerPicker(childReturn);
        } else if (isSingleBindingRoleId(picked.value)) {
          this.openRoleCandidateManagerPicker(picked.value, childReturn);
        }
      },
      () => {
        if (options?.onReturn) {
          options.onReturn();
        } else {
          this.closeOverlay();
        }
      },
      () => this.tui.requestRender(),
      'Select a role to manage bindings/fallbacks, Council seats, or Scenario Mappings',
    );
    this.openOverlay(modal, '88%');
  }

  private formatScenarioSummaryNotice(
    updated: ReturnType<OrcApp['roles']['getScenarioView']>,
  ): string {
    if (updated.targetKind === 'preset') {
      return `Scenario '${updated.id}' → preset:${updated.presetId}${updated.presetMissing ? ' [MISSING]' : ''} (${updated.bindingLabel})`;
    }
    if (updated.targetKind === 'binding') {
      return `Scenario '${updated.id}' → binding ${updated.bindingLabel}`;
    }
    return `Scenario '${updated.id}' → @${updated.effectiveRole}${updated.overridden ? ` (default @${updated.defaultRole})` : ' (default)'}`;
  }

  private resolveMainChatScenarioExplicitEffort(): ReasoningEffort | undefined {
    try {
      const mainScenario = this.app.roles.getScenarioView('main_chat', this.domain);
      if (mainScenario.targetKind === 'preset' && !mainScenario.presetMissing && mainScenario.presetId) {
        return this.app.agents.getAgentPreset(mainScenario.presetId)?.reasoningEffort;
      }
      if (mainScenario.targetKind === 'binding') {
        return mainScenario.directBinding?.reasoningEffort;
      }
    } catch {
      // Ignore lookup errors and fall back to UI default effort.
    }
    return undefined;
  }

  private formatMainChatTargetLabel(
    mainScenario: ReturnType<OrcApp['roles']['getScenarioView']>,
    legacyMainBinding?: AgentBinding,
  ): string | undefined {
    if (mainScenario.targetKind === 'preset') {
      return `preset:${mainScenario.presetId}${mainScenario.presetMissing ? ' [MISSING]' : ''} (${mainScenario.bindingLabel})`;
    }
    if (mainScenario.targetKind === 'binding') {
      return `binding ${mainScenario.bindingLabel}`;
    }
    if (mainScenario.targetKind === 'role') {
      return `@${mainScenario.effectiveRole} (${mainScenario.bindingLabel})`;
    }
    const effective = this.app.roles.getRoleBinding('main', this.domain) ?? legacyMainBinding;
    return effective ? formatBinding(effective) : undefined;
  }

  private resolveWorkSessionDispatchLabel(
    isQuickTarget: boolean,
    targetDomain: Domain,
    overrideBinding?: AgentBinding,
    fallbackLabel?: string,
  ): string {
    if (overrideBinding) {
      return formatBinding(overrideBinding);
    }
    try {
      const scenarioView = this.app.roles.getScenarioView(
        isQuickTarget ? 'work_session_quick' : 'work_session',
        targetDomain,
      );
      if (scenarioView.targetKind === 'preset' && !scenarioView.presetMissing) {
        return `preset:${scenarioView.presetId} (${scenarioView.bindingLabel})`;
      }
      if (scenarioView.targetKind === 'binding') {
        return scenarioView.bindingLabel;
      }
      if (isQuickTarget || scenarioView.overridden) {
        return this.app.roles.getRoleView(scenarioView.effectiveRole, targetDomain).effectiveLabel;
      }
    } catch {
      // Fall back to existing label below.
    }
    return isQuickTarget
      ? this.app.roles.getRoleView('helper', targetDomain).effectiveLabel
      : (fallbackLabel ?? this.resolveActiveAgentLabel());
  }

  private openScenarioMappingsPicker(options?: { readonly onReturn?: () => void }): void {
    const scenarios = this.app.roles.listScenarios(this.domain);
    const items: PickerItem<string>[] = scenarios.map((s) => {
      const targetText =
        s.targetKind === 'preset'
          ? `preset:${s.presetId}${s.presetMissing ? ' [MISSING]' : ''}`
          : s.targetKind === 'binding'
            ? `binding:${s.bindingLabel}`
            : s.targetKind === 'role'
              ? `role:@${s.effectiveRole}`
              : `@${s.defaultRole}`;
      const badge = s.presetMissing
        ? 'missing'
        : s.warning
          ? 'invalid'
          : !s.allowOverride
            ? 'locked'
            : s.overridden
              ? s.targetKind
              : 'default';
      return {
        id: s.id,
        group: s.readonlyRequired ? 'RO' : 'RW',
        label: s.id,
        subtitle: s.spec.titleZh,
        badge,
        meta: `→ ${targetText}${s.warning ? ' [!]' : ''}`,
        detail: `${s.id} (${s.spec.titleZh}) · ${s.bindingLabel}${s.overridden ? ` (default @${s.defaultRole})` : ''}${s.warning ? ` · [!] ${s.warning}` : ''}`,
        searchText: `${s.spec.titleZh} ${targetText} ${s.bindingLabel}`,
        value: s.id,
      };
    });

    const modal = new FuzzyPickerModal(
      'Scenario Target Mappings (场景 → Role / Preset / Binding)',
      items,
      (picked) => {
        const scenarioView = scenarios.find((s) => s.id === picked.value);
        if (!scenarioView) return;
        if (!scenarioView.allowOverride) {
          this.feed.addNotice(
            'info',
            `Scenario '${scenarioView.id}' is locked to multi-seat @${scenarioView.defaultRole}. Configure it in Role Studio → @council or via '$role council'.`,
          );
          this.refreshUi();
          return;
        }
        this.closeOverlay();
        this.openScenarioTargetActionPicker(scenarioView.id, options);
      },
      () => {
        if (options?.onReturn) {
          options.onReturn();
        } else {
          this.closeOverlay();
        }
      },
      () => this.tui.requestRender(),
      'Select a scenario to bind to a Role, Preset, or direct Agent+Provider+Model',
    );
    this.openOverlay(modal, '88%');
  }

  private openScenarioTargetActionPicker(
    scenarioId: ReturnType<OrcApp['roles']['getScenarioView']>['id'],
    options?: { readonly onReturn?: () => void },
  ): void {
    const scenarioView = this.app.roles.getScenarioView(scenarioId, this.domain);
    const presets = this.app.agents.listAgentPresets();
    type ActionChoice = 'role' | 'preset' | 'binding' | 'reset';
    const currentLabel =
      scenarioView.targetKind === 'preset'
        ? `preset:${scenarioView.presetId}${scenarioView.presetMissing ? ' [MISSING]' : ''}`
        : scenarioView.targetKind === 'binding'
          ? `binding ${scenarioView.bindingLabel}`
          : scenarioView.targetKind === 'role'
            ? `role @${scenarioView.effectiveRole}`
            : `default (@${scenarioView.defaultRole})`;

    const items: PickerItem<ActionChoice>[] = [
      {
        id: 'role',
        group: 'TARGET',
        label: 'Bind to Role',
        badge: scenarioView.targetKind === 'role' ? `@${scenarioView.effectiveRole}` : 'role',
        meta: scenarioView.readonlyRequired ? 'readonly roles' : 'single-binding roles',
        detail: scenarioView.readonlyRequired
          ? `Choose a readonly single-binding role (e.g. decider, oracle, reviewer)`
          : 'Choose any single-binding role',
        value: 'role',
      },
      {
        id: 'preset',
        group: 'TARGET',
        label: `Bind to Preset (${presets.length} available)`,
        badge:
          scenarioView.targetKind === 'preset'
            ? scenarioView.presetMissing
              ? 'missing'
              : `${scenarioView.presetId}`
            : `${presets.length}`,
        meta: presets.length > 0 ? 'dynamic preset' : 'none saved',
        detail:
          presets.length > 0
            ? 'Dynamically follow a saved Agent+Model+Effort preset'
            : 'No saved presets yet — add one via $preset add or Settings → Presets',
        value: 'preset',
      },
      {
        id: 'binding',
        group: 'TARGET',
        label: 'Bind to Direct Agent + Provider + Model',
        badge: scenarioView.targetKind === 'binding' ? 'active' : 'direct',
        meta: 'harness + model + effort',
        detail: 'Pick harness, provider/ACP agent, model, and reasoning effort directly',
        value: 'binding',
      },
      ...(scenarioView.overridden || scenarioView.warning
        ? [
            {
              id: 'reset',
              group: 'RESET',
              label: `Reset to Default (@${scenarioView.defaultRole})`,
              badge: 'default',
              detail: `Clear custom override for '${scenarioView.id}'`,
              separatorBefore: true,
              kind: 'action' as const,
              value: 'reset' as const,
            },
          ]
        : []),
    ];

    const modal = new FuzzyPickerModal(
      `Configure '${scenarioView.id}' (${scenarioView.spec.titleZh}) — current: ${currentLabel}`,
      items,
      (picked) => {
        this.closeOverlay();
        if (picked.value === 'reset') {
          const updated = this.app.roles.resetScenarioTarget(scenarioView.id, this.domain);
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          this.feed.addNotice(
            'ok',
            `Reset scenario '${updated.id}' → @${updated.effectiveRole} (default) [scope: domain:${this.domain.slug}]`,
          );
          this.refreshUi();
          this.openScenarioMappingsPicker(options);
          return;
        }
        if (picked.value === 'role') {
          this.openScenarioRolePicker(scenarioView.id, options);
          return;
        }
        if (picked.value === 'preset') {
          this.openScenarioPresetPicker(scenarioView.id, options);
          return;
        }
        this.openScenarioDirectBindingPicker(scenarioView.id, options);
      },
      () => {
        this.openScenarioMappingsPicker(options);
      },
      () => this.tui.requestRender(),
      `${scenarioView.readonlyRequired ? 'Readonly enforced (RO)' : 'Workspace mode (RW)'} · Choose target kind`,
    );
    this.openOverlay(modal, '84%');
  }

  private openScenarioRolePicker(
    scenarioId: ReturnType<OrcApp['roles']['getScenarioView']>['id'],
    options?: { readonly onReturn?: () => void },
  ): void {
    const scenarioView = this.app.roles.getScenarioView(scenarioId, this.domain);
    const roleChoices = this.app.roles
      .listRoles(this.domain)
      .filter(
        (r) =>
          r.id !== 'council' &&
          (!scenarioView.readonlyRequired || r.permissionPolicy === 'readonly'),
      );
    const choiceItems: PickerItem<SingleBindingRoleId>[] = roleChoices.map((r) => {
      const chain = this.formatRoleCandidateChain(r);
      return {
        id: r.id,
        group: r.permissionPolicy === 'readonly' ? 'RO' : 'RW',
        label: `@${r.id}`,
        subtitle: r.spec.titleZh,
        badge:
          scenarioView.targetKind !== 'preset' &&
          scenarioView.targetKind !== 'binding' &&
          r.id === scenarioView.effectiveRole
            ? 'active'
            : r.id === scenarioView.defaultRole
              ? 'default'
              : 'select',
        meta: chain.replace(/ -> /gu, ' → '),
        detail: `@${r.id} (${r.spec.titleZh}) · ${r.spec.summary} · ${chain}${r.id === scenarioView.defaultRole ? ' [default]' : ''}`,
        searchText: `${r.spec.name} ${r.spec.titleZh} ${r.spec.summary}`,
        value: r.id as SingleBindingRoleId,
      };
    });
    const roleModal = new FuzzyPickerModal(
      `Map '${scenarioView.id}' to Role (${scenarioView.readonlyRequired ? 'readonly roles only' : 'single-binding roles'})`,
      choiceItems,
      (rolePick) => {
        this.closeOverlay();
        try {
          const updated = this.app.roles.setScenarioTarget(
            scenarioView.id,
            { kind: 'role', roleId: rolePick.value },
            this.domain,
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          this.feed.addNotice(
            'ok',
            `${this.formatScenarioSummaryNotice(updated)} [scope: domain:${this.domain.slug}]`,
          );
        } catch (err) {
          this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        }
        this.refreshUi();
        this.openScenarioMappingsPicker(options);
      },
      () => {
        this.openScenarioTargetActionPicker(scenarioId, options);
      },
      () => this.tui.requestRender(),
      `Choose target role for '${scenarioView.id}'`,
    );
    this.openOverlay(roleModal, '84%');
  }

  private openScenarioPresetPicker(
    scenarioId: ReturnType<OrcApp['roles']['getScenarioView']>['id'],
    options?: { readonly onReturn?: () => void },
  ): void {
    const scenarioView = this.app.roles.getScenarioView(scenarioId, this.domain);
    const presets = this.app.agents.listAgentPresets();
    if (presets.length === 0) {
      this.feed.addNotice(
        'info',
        'No saved agent presets found. Create one with `$preset add <id> <spec>` or Settings → Presets first.',
      );
      this.refreshUi();
      this.openScenarioTargetActionPicker(scenarioId, options);
      return;
    }
    const items: PickerItem<string>[] = presets.map((preset) => ({
      id: preset.id,
      group: 'PRESET',
      label: preset.id,
      ...(preset.label && preset.label !== preset.id ? { subtitle: preset.label } : {}),
      badge:
        scenarioView.targetKind === 'preset' && scenarioView.presetId === preset.id
          ? 'active'
          : 'select',
      meta: formatAgentPresetSpec(preset),
      detail: [preset.id, formatAgentPresetSpec(preset), preset.description].filter(Boolean).join(' · '),
      value: preset.id,
    }));
    const modal = new FuzzyPickerModal(
      `Map '${scenarioView.id}' to Preset`,
      items,
      (picked) => {
        this.closeOverlay();
        try {
          const updated = this.app.roles.setScenarioTarget(
            scenarioView.id,
            { kind: 'preset', presetId: picked.value },
            this.domain,
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          this.feed.addNotice(
            'ok',
            `${this.formatScenarioSummaryNotice(updated)} [scope: domain:${this.domain.slug}]`,
          );
        } catch (err) {
          this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        }
        this.refreshUi();
        this.openScenarioMappingsPicker(options);
      },
      () => {
        this.openScenarioTargetActionPicker(scenarioId, options);
      },
      () => this.tui.requestRender(),
      `Preset changes apply dynamically to '${scenarioView.id}'${scenarioView.readonlyRequired ? ' (readonly enforced)' : ''}`,
    );
    this.openOverlay(modal, '84%');
  }

  private openScenarioDirectBindingPicker(
    scenarioId: ReturnType<OrcApp['roles']['getScenarioView']>['id'],
    options?: { readonly onReturn?: () => void },
  ): void {
    const scenarioView = this.app.roles.getScenarioView(scenarioId, this.domain);
    const currentBinding = scenarioView.directBinding;
    const items = this.buildCandidateBindingItems({
      includeInherit: false,
      includePresets: false,
      ...(currentBinding ? { currentBinding } : {}),
    });
    const modal = new FuzzyPickerModal(
      `Bind '${scenarioView.id}' directly (Agent → Model + Effort)`,
      items,
      (picked) => {
        this.closeOverlay();
        this.resolveCandidateBindingSelection(picked.value, {
          targetLabel: `scenario '${scenarioView.id}'`,
          ...(currentBinding ? { currentBinding } : {}),
          onResolve: (resolvedBinding) => {
            if (!resolvedBinding) {
              this.openScenarioTargetActionPicker(scenarioId, options);
              return;
            }
            try {
              const updated = this.app.roles.setScenarioTarget(
                scenarioView.id,
                { kind: 'binding', binding: resolvedBinding },
                this.domain,
              );
              this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
              this.feed.addNotice(
                'ok',
                `${this.formatScenarioSummaryNotice(updated)} [scope: domain:${this.domain.slug}]`,
              );
              this.refreshUi();
              this.openScenarioMappingsPicker(options);
            } catch (err) {
              this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
              this.refreshUi();
              this.openScenarioDirectBindingPicker(scenarioId, options);
            }
          },
          onBack: () => {
            this.openScenarioDirectBindingPicker(scenarioId, options);
          },
        });
      },
      () => {
        this.openScenarioTargetActionPicker(scenarioId, options);
      },
      () => this.tui.requestRender(),
      `Direct binding for '${scenarioView.id}'${scenarioView.readonlyRequired ? ' (readonly enforced)' : ''}`,
    );
    this.openOverlay(modal, '86%');
  }

  private openRoleCandidateManagerPicker(
    roleId: SingleBindingRoleId,
    options?: { readonly onReturn?: () => void },
  ): void {
    const view = this.app.roles.getRoleView(roleId, this.domain);
    const spec = view.spec;
    const fallbacks = view.configuredFallbacks;
    type RoleManagerChoice =
      | { readonly action: 'set_primary' }
      | { readonly action: 'reset_inherit' }
      | { readonly action: 'add_fallback' }
      | { readonly action: 'move_up'; readonly index: number }
      | { readonly action: 'move_down'; readonly index: number }
      | { readonly action: 'remove_fallback'; readonly index: number }
      | { readonly action: 'clear_fallbacks' }
      | { readonly action: 'show' };

    const items: PickerItem<RoleManagerChoice>[] = [
      {
        id: 'set_primary',
        group: 'PRIMARY',
        label: 'Set Primary Binding',
        meta: view.effectiveLabel,
        detail: `Current primary: ${view.effectiveLabel} · Choose primary harness+model or saved preset (keeps existing fallbacks)`,
        kind: 'action',
        value: { action: 'set_primary' },
      },
      ...(!view.inherited || fallbacks.length > 0
        ? [
            {
              id: 'reset_inherit',
              group: 'PRIMARY',
              label: `Reset @${roleId} to inherit default`,
              detail: 'Clears primary binding and all configured fallbacks',
              kind: 'action' as const,
              value: { action: 'reset_inherit' as const },
            },
          ]
        : []),
      {
        id: 'add_fallback',
        group: 'FALLBACKS',
        label: `Add Ordered Fallback Candidate (${fallbacks.length} configured)`,
        detail: 'Append a backup harness+model used automatically on quota/error failover',
        separatorBefore: true,
        kind: 'action',
        value: { action: 'add_fallback' },
      },
      ...fallbacks.flatMap((fb, idx): PickerItem<RoleManagerChoice>[] => {
        const fbLabel = formatBinding(fb);
        const rowItems: PickerItem<RoleManagerChoice>[] = [];
        if (idx > 0) {
          rowItems.push({
            id: `up:${idx}`,
            group: `FALLBACK #${idx + 1}`,
            label: `↑ Move up: ${fbLabel}`,
            detail: `Promote fallback #${idx + 1} (${fbLabel}) to #${idx}`,
            separatorBefore: rowItems.length === 0,
            kind: 'action',
            value: { action: 'move_up', index: idx },
          });
        }
        if (idx < fallbacks.length - 1) {
          rowItems.push({
            id: `down:${idx}`,
            group: `FALLBACK #${idx + 1}`,
            label: `↓ Move down: ${fbLabel}`,
            detail: `Demote fallback #${idx + 1} (${fbLabel}) to #${idx + 2}`,
            separatorBefore: rowItems.length === 0,
            kind: 'action',
            value: { action: 'move_down', index: idx },
          });
        }
        rowItems.push({
          id: `rm:${idx}`,
          group: `FALLBACK #${idx + 1}`,
          label: `× Remove fallback #${idx + 1}: ${fbLabel}`,
          detail: `Remove backup candidate ${fbLabel} from @${roleId} failover chain`,
          separatorBefore: rowItems.length === 0,
          kind: 'action',
          value: { action: 'remove_fallback', index: idx },
        });
        return rowItems;
      }),
      ...(fallbacks.length > 0
        ? [
            {
              id: 'clear_fallbacks',
              group: 'FALLBACKS',
              label: `Clear all ${fallbacks.length} fallback(s)`,
              detail: 'Keep primary binding and remove all backup candidates',
              separatorBefore: true,
              kind: 'action' as const,
              value: { action: 'clear_fallbacks' as const },
            },
          ]
        : []),
      {
        id: 'show',
        group: 'INFO',
        label: `Show @${roleId} candidate chain summary`,
        meta: this.formatRoleCandidateChain(view).replace(/ -> /gu, ' → '),
        detail: `@${roleId} (${spec.titleZh}) · ${this.formatRoleCandidateChain(view)}`,
        separatorBefore: true,
        kind: 'action',
        value: { action: 'show' },
      },
    ];

    const modal = new FuzzyPickerModal(
      `@${roleId} (${spec.name} · ${spec.titleZh}) — Primary & Fallbacks`,
      items,
      (picked) => {
        this.closeOverlay();
        const reopenSelf = (): void => {
          this.openRoleCandidateManagerPicker(roleId, options);
        };
        if (picked.value.action === 'show') {
          this.renderRoleOverviewNotice(roleId);
          this.refreshUi();
          return;
        }
        if (picked.value.action === 'set_primary') {
          this.openRoleBindingPicker(roleId, { onReturn: reopenSelf });
          return;
        }
        if (picked.value.action === 'reset_inherit') {
          try {
            const updated = this.app.roles.setRoleBinding(roleId, null, { domain: this.domain });
            this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
            this.feed.addNotice(
              'ok',
              `Reset @${roleId} → ${updated.effectiveLabel} [scope: domain:${this.domain.slug}]`,
            );
          } catch (err) {
            this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
          }
          this.refreshUi();
          reopenSelf();
          return;
        }
        if (picked.value.action === 'add_fallback') {
          const candidates = this.buildCandidateBindingItems({ includeInherit: false });
          const subModal = new FuzzyPickerModal(
            `Add Fallback Candidate for @${roleId} [domain:${this.domain.slug}]`,
            candidates,
            (choice) => {
              this.closeOverlay();
              if (choice.value.kind === 'binding') {
                try {
                  const updated = this.app.roles.addRoleFallback(roleId, choice.value.binding, {
                    domain: this.domain,
                  });
                  this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
                  this.feed.addNotice(
                    'ok',
                    `Added fallback to @${roleId} → ${this.formatRoleCandidateChain(updated)} [scope: domain:${this.domain.slug}]`,
                  );
                } catch (err) {
                  this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
                }
                this.refreshUi();
              }
              reopenSelf();
            },
            reopenSelf,
            () => this.tui.requestRender(),
            'Pick a backup preset or harness+model candidate',
          );
          this.openOverlay(subModal, '86%');
          return;
        }
        if (picked.value.action === 'move_up' || picked.value.action === 'move_down') {
          const idx = picked.value.index;
          const targetIdx = picked.value.action === 'move_up' ? idx - 1 : idx + 1;
          if (idx >= 0 && targetIdx >= 0 && idx < fallbacks.length && targetIdx < fallbacks.length) {
            const reordered = [...fallbacks];
            const tmp = reordered[idx]!;
            reordered[idx] = reordered[targetIdx]!;
            reordered[targetIdx] = tmp;
            try {
              const updated = this.app.roles.setRoleFallbacks(roleId, reordered, {
                domain: this.domain,
              });
              this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
              this.feed.addNotice(
                'ok',
                `Reordered @${roleId} fallbacks → ${this.formatRoleCandidateChain(updated)} [scope: domain:${this.domain.slug}]`,
              );
            } catch (err) {
              this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
            }
          }
          this.refreshUi();
          reopenSelf();
          return;
        }
        if (picked.value.action === 'remove_fallback') {
          try {
            const res = this.app.roles.removeRoleFallback(roleId, picked.value.index, {
              domain: this.domain,
            });
            this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
            this.feed.addNotice(
              res.removed ? 'ok' : 'warn',
              res.removed
                ? `Removed fallback from @${roleId} → ${this.formatRoleCandidateChain(res.view)} [scope: domain:${this.domain.slug}]`
                : `Fallback #${picked.value.index + 1} not found.`,
            );
          } catch (err) {
            this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
          }
          this.refreshUi();
          reopenSelf();
          return;
        }
        if (picked.value.action === 'clear_fallbacks') {
          try {
            const updated = this.app.roles.clearRoleFallbacks(roleId, { domain: this.domain });
            this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
            this.feed.addNotice(
              'ok',
              `Cleared fallbacks on @${roleId} → ${updated.effectiveLabel} [scope: domain:${this.domain.slug}]`,
            );
          } catch (err) {
            this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
          }
          this.refreshUi();
          reopenSelf();
        }
      },
      () => {
        if (options?.onReturn) {
          options.onReturn();
        } else {
          this.closeOverlay();
        }
      },
      () => this.tui.requestRender(),
      'Configure primary binding, add/reorder/remove ordered fallbacks',
    );
    this.openOverlay(modal, '88%');
  }

  private openRoleBindingPicker(
    roleId: SingleBindingRoleId,
    options?: { readonly onReturn?: () => void },
  ): void {
    const spec = BUILT_IN_ROLE_SPECS[roleId];
    const currentBinding = this.app.roles.getRoleBinding(roleId, this.domain);
    const items = this.buildCandidateBindingItems({
      includeInherit: true,
      ...(currentBinding ? { currentBinding } : {}),
    });
    const subtitle = currentBinding
      ? `Scope: domain:${this.domain.slug} · Now: ${formatBinding(currentBinding)} · Agent → model+effort`
      : `Scope: domain:${this.domain.slug} · Preset = 1-click · Agent → model+effort`;
    const modal = new FuzzyPickerModal(
      `Bind @${roleId} (${spec.name} · ${spec.titleZh}) [domain:${this.domain.slug}]`,
      items,
      (picked) => {
        this.closeOverlay();
        this.resolveCandidateBindingSelection(picked.value, {
          targetLabel: `@${roleId}`,
          ...(currentBinding ? { currentBinding } : {}),
          onResolve: (resolvedBinding) => {
            try {
              if (resolvedBinding === null) {
                const view = this.app.roles.resetRole(roleId, this.domain);
                this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
                this.feed.addNotice(
                  'ok',
                  `Reset @${roleId} → ${view.effectiveLabel} [scope: domain:${this.domain.slug}]`,
                );
              } else {
                const view = this.app.roles.setRoleBinding(roleId, resolvedBinding, {
                  domain: this.domain,
                });
                this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
                this.feed.addNotice(
                  'ok',
                  `Bound @${roleId} → ${view.effectiveLabel} [scope: domain:${this.domain.slug}]`,
                );
              }
            } catch (err) {
              this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
            }
            this.refreshUi();
            options?.onReturn?.();
          },
          onBack: () => {
            this.openRoleBindingPicker(roleId, options);
          },
        });
      },
      () => {
        if (options?.onReturn) {
          options.onReturn();
        } else {
          this.closeOverlay();
        }
      },
      () => this.tui.requestRender(),
      subtitle,
    );
    this.openOverlay(modal, '86%');
  }

  private openCouncilManagerPicker(options?: { readonly onReturn?: () => void }): void {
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
        label: 'Set Council Master',
        meta: council.effectiveMasterLabel,
        detail: `Current synthesis chair: ${council.effectiveMasterLabel} · Choose synthesis chair harness+model`,
        kind: 'action',
        value: { action: 'set_master' },
      },
      {
        id: 'add_seat',
        group: 'SEATS',
        label: `Add Councillor Seat to preset '${council.activePreset}'`,
        detail: 'Pick a harness+model seat to query in parallel on @council',
        separatorBefore: true,
        kind: 'action',
        value: { action: 'add_seat' },
      },
      ...council.seats.map((seat, idx) => ({
        id: `rm:${seat.name}`,
        group: 'REMOVE',
        label: `Remove seat [${seat.name}]`,
        meta: formatBinding(seat.binding),
        detail: seat.focus
          ? `Seat [${seat.name}] · ${formatBinding(seat.binding)} · Focus: ${seat.focus}`
          : `Seat [${seat.name}] · ${formatBinding(seat.binding)} · Click to remove seat from preset '${council.activePreset}'`,
        ...(idx === 0 ? { separatorBefore: true } : {}),
        value: { action: 'remove_seat' as const, name: seat.name },
      })),
      {
        id: 'show',
        group: 'INFO',
        label: 'Show full Council configuration summary',
        meta: `${council.activePreset} · ${council.enabledSeatCount} enabled seats`,
        detail: `Active preset: ${council.activePreset} (${council.enabledSeatCount} enabled seats) · Master: ${council.effectiveMasterLabel}`,
        separatorBefore: true,
        kind: 'action',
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
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          this.feed.addNotice(
            'ok',
            `Removed Council seat '${picked.value.name}'. [scope: domain:${this.domain.slug}]`,
          );
          this.refreshUi();
          if (options?.onReturn) {
            this.openCouncilManagerPicker(options);
          }
          return;
        }
        if (picked.value.action === 'set_master') {
          const openSetMaster = (): void => {
            const candidates = this.buildCandidateBindingItems({
              includeInherit: true,
              ...(council.masterBinding ? { currentBinding: council.masterBinding } : {}),
            });
            const subModal = new FuzzyPickerModal(
              `Select Council Master (harness+model) [domain:${this.domain.slug}]`,
              candidates,
              (choice) => {
                this.closeOverlay();
                this.resolveCandidateBindingSelection(choice.value, {
                  targetLabel: 'Council Master',
                  ...(council.masterBinding ? { currentBinding: council.masterBinding } : {}),
                  onResolve: (resolvedBinding) => {
                    try {
                      const updated = this.app.roles.setCouncilMaster(resolvedBinding, {
                        domain: this.domain,
                      });
                      this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
                      this.feed.addNotice(
                        'ok',
                        `Council master → ${updated.council?.effectiveMasterLabel ?? 'default'} [scope: domain:${this.domain.slug}]`,
                      );
                    } catch (err) {
                      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
                    }
                    this.refreshUi();
                    if (options?.onReturn) {
                      this.openCouncilManagerPicker(options);
                    }
                  },
                  onBack: openSetMaster,
                });
              },
              () => {
                if (options?.onReturn) {
                  this.openCouncilManagerPicker(options);
                } else {
                  this.closeOverlay();
                }
              },
              () => this.tui.requestRender(),
              `Current: ${council.effectiveMasterLabel} · Preset = 1-click, Agent → model & effort`,
            );
            this.openOverlay(subModal, '86%');
          };
          openSetMaster();
          return;
        }
        // add_seat
        const openAddSeat = (): void => {
          const candidates = this.buildCandidateBindingItems({ includeInherit: false });
          const subModal = new FuzzyPickerModal(
            `Add Councillor Seat to '${council.activePreset}' [domain:${this.domain.slug}]`,
            candidates,
            (choice) => {
              this.closeOverlay();
              this.resolveCandidateBindingSelection(choice.value, {
                targetLabel: `Council Seat`,
                onResolve: (resolvedBinding) => {
                  if (!resolvedBinding) {
                    if (options?.onReturn) {
                      this.openCouncilManagerPicker(options);
                    }
                    return;
                  }
                  try {
                    const existingNames = new Set(council.seats.map((s) => s.name.toLowerCase()));
                    const defaults = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
                    let seatName = defaults.find((n) => !existingNames.has(n));
                    if (!seatName) {
                      seatName = `seat${council.seats.length + 1}`;
                    }
                    this.app.roles.setCouncilSeat(seatName, resolvedBinding, {
                      domain: this.domain,
                    });
                    this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
                    this.feed.addNotice(
                      'ok',
                      `Added Council seat [${seatName}] → ${formatBinding(resolvedBinding)} [scope: domain:${this.domain.slug}]`,
                    );
                  } catch (err) {
                    this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
                  }
                  this.refreshUi();
                  if (options?.onReturn) {
                    this.openCouncilManagerPicker(options);
                  }
                },
                onBack: openAddSeat,
              });
            },
            () => {
              if (options?.onReturn) {
                this.openCouncilManagerPicker(options);
              } else {
                this.closeOverlay();
              }
            },
            () => this.tui.requestRender(),
            'Preset = 1-click, Agent → model & effort',
          );
          this.openOverlay(subModal, '86%');
        };
        openAddSeat();
      },
      () => {
        if (options?.onReturn) {
          options.onReturn();
        } else {
          this.closeOverlay();
        }
      },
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
        `@${r.id.padEnd(12)} [${perm.padEnd(9)}]  ${this.formatRoleCandidateChain(r)}`,
        `  ${r.spec.name} (${r.spec.titleZh}) — ${r.spec.summary}`,
      );
      if (r.configuredFallbacks.length > 0) {
        lines.push(
          `  Fallbacks: ${r.configuredFallbacks.map((fb, idx) => `#${idx + 1} ${formatBinding(fb)}`).join(' -> ')}`,
        );
      }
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
    const rawTokens = rest.split(/\s+/u).filter(Boolean);
    const extracted = extractMutationScopeFromTokens(rawTokens);
    const resolvedScope = resolveInteractiveMutationScope(
      this.app,
      extracted.scopeOpts,
      this.domain,
    );
    const targetDomain =
      resolvedScope.scope.kind === 'domain' ? resolvedScope.scope.domain : this.domain;
    const tokens = extracted.tokens;
    const sub = (tokens[0] ?? '').toLowerCase();

    if (isHelpFlagToken(sub)) {
      this.feed.addNotice(
        'info',
        'Usage: $role',
        '  Roles: main, orchestrator, decider, explorer, oracle, reviewer, council, designer, fixer, helper\n' +
          '  $role list | show [role] | <role>\n' +
          '  $role set <role> <preset|harness:id[@model]|inherit> [--effort <off|minimal|low|medium|high|xhigh|max>] [--fallback <spec>...] [--global | --domain <slug>]\n' +
          '  $role fallback <role> <add <spec> [--effort <level>] | remove <index|spec> | clear | set <specs...>> [--global | --domain <slug>]\n' +
          '  $role scenarios | scenario <list | set <scenario> <role|preset:<id>|<native|pi|acp>:<target>[@model]> [--effort <level>] | reset <scenario|all>> [--global | --domain <slug>]\n' +
          '  $role reset <role|all> [--global | --domain <slug>]\n' +
          '  $role council [list | master <spec|inherit> | add <name> <spec> [--preset <p>] [--effort <level>] | remove <name> | preset <name> | presets | clear] [--global | --domain <slug>]',
      );
      this.refreshUi();
      return;
    }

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
          'Usage: $role set <orchestrator|explorer|oracle|reviewer|designer|fixer|helper> <preset|harness:id[@model]|inherit> [--effort <level>] [--fallback <spec>...] [--global | --domain <slug>]',
        );
        this.refreshUi();
        return;
      }
      let effort: ReasoningEffort | undefined;
      const fallbackSpecs: string[] = [];
      for (let i = 3; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        if (tok === '--effort' && tokens[i + 1]) {
          effort = parseReasoningEffortStrict(tokens[i + 1]!);
          i += 1;
        } else if ((tok === '--fallback' || tok === '-f') && tokens[i + 1]) {
          fallbackSpecs.push(tokens[i + 1]!);
          i += 1;
        }
      }
      const binding =
        specArg.toLowerCase() === 'inherit'
          ? null
          : this.app.agents.resolveBindingOrPresetSpec(specArg, {
              ...(effort ? { reasoningEffort: effort } : {}),
            }).binding;
      const fallbacks =
        fallbackSpecs.length > 0
          ? fallbackSpecs.map((s) => this.app.agents.resolveBindingOrPresetSpec(s).binding)
          : undefined;
      const updated = this.app.roles.setRoleBinding(roleArg, binding, {
        ...resolvedScope.scopeOpts,
        ...(fallbacks !== undefined ? { fallbacks } : {}),
      });
      this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
      this.feed.addNotice(
        'ok',
        `Role @${updated.id} → ${this.formatRoleCandidateChain(updated)} ${resolvedScope.scopeTag}`,
      );
      this.refreshUi();
      return;
    }

    if (sub === 'fallback' || sub === 'fallbacks') {
      const fbActions = new Set(['add', 'remove', 'rm', 'clear', 'set', 'list', 'show']);
      const tok1 = tokens[1] ?? '';
      const tok2 = tokens[2] ?? '';
      const actionFirst = fbActions.has(tok1.toLowerCase());
      const action = (actionFirst ? tok1 : tok2 || 'show').toLowerCase();
      const roleArg = actionFirst ? tok2 : tok1;
      const extraArgs = tokens.slice(3);

      if (!roleArg || isHelpFlagToken(tok1) || isHelpFlagToken(tok2)) {
        this.feed.addNotice(
          isHelpFlagToken(tok1) || isHelpFlagToken(tok2) ? 'info' : 'warn',
          'Usage: $role fallback <role> <add <spec> [--effort <level>] | remove <index|spec> | clear | set <specs...>> [--global | --domain <slug>]',
        );
        this.refreshUi();
        return;
      }
      if (action === 'add' && extraArgs[0]) {
        const effortIdx = extraArgs.indexOf('--effort');
        const effort =
          effortIdx >= 0 && extraArgs[effortIdx + 1]
            ? parseReasoningEffortStrict(extraArgs[effortIdx + 1]!)
            : undefined;
        const binding = this.app.agents.resolveBindingOrPresetSpec(extraArgs[0], {
          ...(effort ? { reasoningEffort: effort } : {}),
        }).binding;
        const updated = this.app.roles.addRoleFallback(roleArg, binding, resolvedScope.scopeOpts);
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Added fallback to @${updated.id} → ${this.formatRoleCandidateChain(updated)} ${resolvedScope.scopeTag}`,
        );
        this.refreshUi();
        return;
      }
      if ((action === 'remove' || action === 'rm') && extraArgs[0]) {
        const res = this.app.roles.removeRoleFallback(
          roleArg,
          extraArgs[0],
          resolvedScope.scopeOpts,
        );
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          res.removed ? 'ok' : 'warn',
          res.removed
            ? `Removed fallback from @${res.view.id} → ${this.formatRoleCandidateChain(res.view)} ${resolvedScope.scopeTag}`
            : `Fallback '${extraArgs[0]}' not found on @${res.view.id}.`,
        );
        this.refreshUi();
        return;
      }
      if (action === 'clear') {
        const updated = this.app.roles.clearRoleFallbacks(roleArg, resolvedScope.scopeOpts);
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Cleared fallbacks on @${updated.id} → ${this.formatRoleCandidateChain(updated)} ${resolvedScope.scopeTag}`,
        );
        this.refreshUi();
        return;
      }
      if (action === 'set' && extraArgs.length > 0) {
        let effort: ReasoningEffort | undefined;
        const specs: string[] = [];
        for (let i = 0; i < extraArgs.length; i += 1) {
          if (extraArgs[i] === '--effort' && extraArgs[i + 1]) {
            effort = parseReasoningEffortStrict(extraArgs[i + 1]!);
            i += 1;
          } else {
            specs.push(extraArgs[i]!);
          }
        }
        const bindings =
          specs.length === 1 &&
          (specs[0]!.toLowerCase() === 'none' || specs[0]!.toLowerCase() === 'clear')
            ? []
            : specs.map(
                (s) =>
                  this.app.agents.resolveBindingOrPresetSpec(s, {
                    ...(effort ? { reasoningEffort: effort } : {}),
                  }).binding,
              );
        const updated = this.app.roles.setRoleFallbacks(
          roleArg,
          bindings,
          resolvedScope.scopeOpts,
        );
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Updated fallbacks for @${updated.id} → ${this.formatRoleCandidateChain(updated)} ${resolvedScope.scopeTag}`,
        );
        this.refreshUi();
        return;
      }
      if (action === 'list' || action === 'show') {
        const roleId = this.app.roles.requireRoleId(roleArg);
        this.renderRoleOverviewNotice(roleId);
        this.refreshUi();
        return;
      }
      this.feed.addNotice(
        'warn',
        'Usage: $role fallback <role> <add <spec> [--effort <level>] | remove <index|spec> | clear | set <specs...>> [--global | --domain <slug>]',
      );
      this.refreshUi();
      return;
    }

    if (sub === 'scenarios' || sub === 'scenario') {
      const action = sub === 'scenarios' ? 'list' : (tokens[1] ?? 'list').toLowerCase();
      if (action === 'list' || action === 'ls' || action === 'show') {
        const scenarios = this.app.roles.listScenarios(
          resolvedScope.scope.kind === 'global' ? undefined : targetDomain,
        );
        const lines = scenarios.map((s) => {
          const target =
            s.targetKind === 'preset'
              ? `preset:${s.presetId}${s.presetMissing ? ' [MISSING]' : ''}`
              : s.targetKind === 'binding'
                ? `binding:${s.bindingLabel}`
                : `@${s.effectiveRole}`;
          const status = s.presetMissing
            ? 'missing→default'
            : s.warning
              ? 'invalid→default'
              : !s.allowOverride
                ? 'locked'
                : s.overridden
                  ? `${s.targetKind} (default @${s.defaultRole})`
                  : 'default';
          return `  ${s.id} → ${target} [${s.readonlyRequired ? 'RO' : 'RW'}, ${status}] · ${s.bindingLabel}`;
        });
        this.feed.addNotice(
          'info',
          `Scenario Target Mappings (${scenarios.length}) ${resolvedScope.scopeTag}`,
          lines.join('\n'),
        );
        this.refreshUi();
        return;
      }
      if (action === 'set' && tokens[2]) {
        try {
          const { rawSpec, effort } = parseScenarioSetArgs(tokens.slice(3));
          const scenarioId = parseLlmScenarioIdStrict(tokens[2]);
          const target = this.app.roles.parseScenarioTargetSpec(rawSpec, {
            scenarioId,
            ...(effort ? { reasoningEffort: effort } : {}),
          });
          if (effort && target.kind !== 'binding') {
            throw new Error(
              '--effort only applies to direct binding targets (<native|pi|acp>:<target>[@model]).',
            );
          }
          if (target.kind === 'binding') {
            this.app.agents.resolveBinding({
              domain: targetDomain,
              overrideBinding: target.binding,
              ...(BUILT_IN_SCENARIO_SPECS[scenarioId].readonlyRequired
                ? { permissionModeOverride: 'readonly' as const }
                : {}),
            });
          }
          const updated = this.app.roles.setScenarioTarget(
            scenarioId,
            target,
            resolvedScope.scopeOpts,
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          this.feed.addNotice(
            'ok',
            `${this.formatScenarioSummaryNotice(updated)} ${resolvedScope.scopeTag}`,
          );
        } catch (err) {
          this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        }
        this.refreshUi();
        return;
      }
      if (action === 'reset' && tokens[2]) {
        if (tokens[2].toLowerCase() === 'all') {
          this.app.roles.resetAllScenarioTargets(resolvedScope.scopeOpts);
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          this.feed.addNotice(
            'ok',
            `Reset all scenario target overrides to defaults. ${resolvedScope.scopeTag}`,
          );
        } else {
          const updated = this.app.roles.resetScenarioTarget(tokens[2], resolvedScope.scopeOpts);
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          this.feed.addNotice(
            'ok',
            `Reset scenario '${updated.id}' → @${updated.effectiveRole} (default) ${resolvedScope.scopeTag}`,
          );
        }
        this.refreshUi();
        return;
      }
      this.feed.addNotice(
        'warn',
        'Usage: $role scenario <list | set <scenario> <role|preset:<id>|<native|pi|acp>:<target>[@model]> [--effort <level>] | reset <scenario|all>> [--global | --domain <slug>]',
      );
      this.refreshUi();
      return;
    }

    if (sub === 'reset') {
      const target = (tokens[1] ?? '').toLowerCase();
      if (!target) {
        this.feed.addNotice('warn', 'Usage: $role reset <role|all> [--global | --domain <slug>]');
        this.refreshUi();
        return;
      }
      if (target === 'all') {
        this.app.roles.resetAllRoles(resolvedScope.scopeOpts);
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Reset all 10 built-in roles, scenario overrides, and Council seats to defaults. ${resolvedScope.scopeTag}`,
        );
      } else {
        const updated = this.app.roles.resetRole(target, resolvedScope.scopeOpts);
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Reset @${updated.id} → ${updated.effectiveLabel} ${resolvedScope.scopeTag}`,
        );
      }
      this.refreshUi();
      return;
    }

    if (sub === 'council') {
      const action = (tokens[1] ?? '').toLowerCase();
      if (isHelpFlagToken(action)) {
        this.feed.addNotice(
          'info',
          'Usage: $role council [list | master <spec|inherit> | add <name> <spec> [--preset <p>] [--effort <level>] | remove <name> | preset <name> | presets | clear] [--global | --domain <slug>]',
        );
        this.refreshUi();
        return;
      }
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
        const updated = this.app.roles.useCouncilPreset(tokens[2], resolvedScope.scopeOpts);
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Council active preset → '${updated.council?.activePreset}' ${resolvedScope.scopeTag}`,
        );
        this.refreshUi();
        return;
      }
      if (action === 'master' && tokens[2]) {
        const spec = tokens[2];
        const binding =
          spec.toLowerCase() === 'inherit'
            ? null
            : this.app.agents.resolveBindingOrPresetSpec(spec).binding;
        const updated = this.app.roles.setCouncilMaster(binding, resolvedScope.scopeOpts);
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Council master → ${updated.council?.effectiveMasterLabel ?? 'default'} ${resolvedScope.scopeTag}`,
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
          ...resolvedScope.scopeOpts,
          ...(preset ? { preset } : {}),
          ...(focus ? { focus } : {}),
        });
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Added Council seat [${seatName}] → ${formatBinding(binding)}${preset ? ` (preset: ${preset})` : ''} ${resolvedScope.scopeTag}`,
        );
        this.refreshUi();
        return;
      }
      if ((action === 'remove' || action === 'rm' || action === 'remove-seat') && tokens[2]) {
        const presetIdx = tokens.indexOf('--preset');
        const preset = presetIdx >= 0 ? tokens[presetIdx + 1] : undefined;
        const res = this.app.roles.removeCouncilSeat(tokens[2], {
          ...resolvedScope.scopeOpts,
          ...(preset ? { preset } : {}),
        });
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          res.removed ? 'ok' : 'warn',
          res.removed
            ? `Removed Council seat '${tokens[2]}'. ${resolvedScope.scopeTag}`
            : `Seat '${tokens[2]}' not found.`,
        );
        this.refreshUi();
        return;
      }
      if (action === 'clear') {
        const presetIdx = tokens.indexOf('--preset');
        const preset = presetIdx >= 0 ? tokens[presetIdx + 1] : undefined;
        this.app.roles.clearCouncilSeats({
          ...resolvedScope.scopeOpts,
          ...(preset ? { preset } : {}),
        });
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice('ok', `Cleared Council seats. ${resolvedScope.scopeTag}`);
        this.refreshUi();
        return;
      }
      this.feed.addNotice(
        'warn',
        'Usage: $role council [list | master <spec|inherit> | add <name> <spec> [--preset <p>] | remove <name> | preset <name> | presets | clear] [--global | --domain <slug>]',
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
    if (!this.activeWorkSession) {
      this.feed.addNotice(
        'warn',
        'No active work session selected. Use $board or $session use <code>.',
      );
      this.refreshUi();
      return;
    }
    const plan = this.app.workSessions.getActivePlan(this.activeWorkSession.id);
    if (!plan) {
      this.feed.addNotice(
        'warn',
        `Session ${this.activeWorkSession.code} has no plan yet. Run $plan first.`,
      );
      this.refreshUi();
      return;
    }

    const viewer = new PlanViewerComponent(
      this.activeWorkSession,
      plan,
      (action) => {
        this.closeOverlay();
        if (action === 'approve' && this.activeWorkSession) {
          this.approvePlanAndContinueInUi(this.activeWorkSession.id, { source: 'reply' });
        } else if (action === 'revise') {
          this.composer.editor.setText('$revise ');
          this.tui.requestRender();
        }
      },
      () => this.tui.requestRender(),
    );
    this.openOverlay(viewer, '92%', { maxHeightPct: 88, minWidth: 60 });
  }

  private openHandoffHistoryOverlay(sessionRef?: string): void {
    let target: WorkSession | undefined;
    if (sessionRef?.trim()) {
      try {
        target = this.app.workSessions.resolveWorkSessionOrThrow(sessionRef.trim(), {
          domainSlug: this.domain.slug,
          archived: 'all',
        });
      } catch (err) {
        this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        this.refreshUi();
        return;
      }
    } else if (this.activeWorkSession) {
      target =
        this.app.store.getWorkSessionById(this.activeWorkSession.id) ?? this.activeWorkSession;
    } else {
      this.feed.addNotice(
        'warn',
        '当前不在工作会话中，请先进入工作会话或运行 $session history <code>。',
      );
      this.refreshUi();
      return;
    }

    const handoffs = this.app.handoffs.listForWorkSessionId(target.id, 100);
    const totalCount = this.app.handoffs.countForWorkSessionId(target.id);
    const overlay = new HandoffHistoryOverlayComponent(
      {
        sessionCode: target.code,
        sessionTitle: target.title,
        sessionStatus: target.status,
        handoffs,
        totalCount,
      },
      (action: HandoffHistoryAction) => {
        if (action.type === 'close') {
          this.closeOverlay();
          return;
        }
        if (action.type === 'open_inbox') {
          this.closeOverlay();
          this.openTaskInboxOverlay({
            initialHandoffId: action.handoffId,
            initialSessionCode: action.sessionCode,
          });
        }
      },
      () => this.tui.requestRender(),
    );
    this.openOverlay(overlay, '92%', { maxHeightPct: 88, minWidth: 64 });
    this.activeHistoryOverlay = { overlay, workSessionId: target.id };
    this.setMouseTrackingEnabled(true);
  }

  private openSessionTaskPicker(
    title: string,
    onPick: (taskKey: string) => void,
  ): void {
    if (!this.activeWorkSession) {
      this.feed.addNotice('warn', 'Select a work session first ($session or $board).');
      this.refreshUi();
      return;
    }
    const tasks = this.app.sessionTasks.listTasks(this.activeWorkSession.id);
    if (tasks.length === 0) {
      this.feed.addNotice('warn', 'No tasks yet — run $task add <title> or $split.');
      this.refreshUi();
      return;
    }
    const items: PickerItem<string>[] = tasks.map((task) => {
      const key = task.key ?? task.id;
      const bindingLabel = formatBinding(task.binding);
      return {
        id: key,
        group: task.status.toUpperCase(),
        label: key,
        subtitle: task.title,
        ...(task.dependsOn.length > 0 ? { badge: `←${task.dependsOn.join(',')}` } : {}),
        meta: bindingLabel,
        detail: `${key} ${task.title} · ${bindingLabel}${task.dependsOn.length > 0 ? ` · depends on ${task.dependsOn.join(', ')}` : ''}`,
        value: key,
      };
    });
    const modal = new FuzzyPickerModal(
      title,
      items,
      (picked) => {
        this.closeOverlay();
        onPick(picked.value);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      this.activeWorkSession.code,
    );
    this.openOverlay(modal, '80%');
  }

  // ---- Stream Event Binding ----

  private attachStreamToFeedItem(
    feedItem: AssistantFeedItem,
    subtaskKey?: string,
    options?: {
      readonly contextSessionId?: string;
      readonly workSessionId?: string;
      readonly taskId?: string;
    },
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
            this.activeToolByTaskKey.set(subtaskKey, event.toolName);
            this.missionStrip.update(this.buildMissionStripState(undefined, { cachedOnly: true }));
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
            this.activeToolByTaskKey.delete(subtaskKey);
            this.missionStrip.update(this.buildMissionStripState(undefined, { cachedOnly: true }));
          }
          break;
        }
        case 'permission.resolved': {
          if (event.decision.outcome === 'deny') {
            this.handleExternalPermissionResolved(event.requestId, event.decision.reason);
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
          const mergedFeedUsage = mergeLiveHarnessUsage(feedItem.usage, event.usage);
          if (mergedFeedUsage) feedItem.usage = mergedFeedUsage;
          const inTok = event.usage.inputTokens ?? 0;
          const cacheRead = event.usage.cacheReadTokens ?? 0;
          const cacheWrite = event.usage.cacheWriteTokens ?? 0;
          const outTok = event.usage.outputTokens ?? 0;
          const sumTok = inTok + cacheRead + cacheWrite + outTok;
          const tot =
            event.usage.totalTokens && event.usage.totalTokens > 0
              ? event.usage.totalTokens
              : sumTok > 0
                ? sumTok
                : event.usage.contextTokens && event.usage.contextTokens > 0
                  ? event.usage.contextTokens
                  : 0;
          if (tot > 0) feedItem.tokens = tot;
          if (options?.contextSessionId || options?.taskId) {
            const ctxSessionId = options.contextSessionId ?? `task:${options.taskId}`;
            if (this.fgLiveUsage?.sessionId !== ctxSessionId) {
              this.fgLiveUsage = {
                sessionId: ctxSessionId,
                ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
                ...(options.taskId ? { taskId: options.taskId } : {}),
              };
            }
            const mergedFgUsage = mergeLiveHarnessUsage(this.fgLiveUsage.usage, event.usage);
            if (mergedFgUsage) {
              this.fgLiveUsage.usage = mergedFgUsage;
            }
            const ctxTok =
              event.usage.contextTokens ??
              (event.usage.totalTokens && event.usage.totalTokens > 0
                ? event.usage.totalTokens
                : sumTok > 0
                  ? sumTok
                  : undefined);
            if (
              ctxTok !== undefined &&
              (ctxTok > 0 ||
                (event.usage.contextTokens === 0 && (this.fgLiveUsage.contextTokens ?? 0) <= 0))
            ) {
              this.fgLiveUsage.contextTokens = ctxTok;
            }
            if (event.usage.contextWindow && event.usage.contextWindow > 0) {
              this.fgLiveUsage.contextWindow = event.usage.contextWindow;
            }
            this.composer.setStatus(this.buildComposerStatus(undefined, { cachedOnly: true }));
          }
          break;
        }
        case 'run.completed':
          feedItem.livenessNote = undefined;
          feedItem.suspectedStuck = undefined;
          if (
            (options?.contextSessionId && this.fgLiveUsage?.sessionId === options.contextSessionId) ||
            (options?.taskId && this.fgLiveUsage?.taskId === options.taskId)
          ) {
            this.fgLiveUsage = undefined;
          }
          break;
        case 'run.failed':
          feedItem.livenessNote = undefined;
          feedItem.suspectedStuck = undefined;
          feedItem.status = 'error';
          feedItem.errorMessage = event.error.message;
          if (
            (options?.contextSessionId && this.fgLiveUsage?.sessionId === options.contextSessionId) ||
            (options?.taskId && this.fgLiveUsage?.taskId === options.taskId)
          ) {
            this.fgLiveUsage = undefined;
          }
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
    this.clearAutoSummaryTimer();
    if (!options?.fromQueue && this.autoSummaryRunning) {
      await this.yieldAutoSummaryForUserInput();
    }
    try {
      await this.handleSubmitInner(trimmed, options);
    } finally {
      if (!this.closed) {
        this.scheduleAutoSummary();
      }
    }
  }

  private async handleSubmitInner(
    trimmed: string,
    options?: { readonly fromQueue?: boolean },
  ): Promise<void> {
    const routed = normalizeAutoRoutedSlashCommand(trimmed);
    this.workspaceLayout.scrollToBottom();

    if (
      this.busy ||
      (!this.activeWorkSession && !this.attachedTask && this.app.mainRunner.isRunning(this.domain.id))
    ) {
      await this.handleBusySubmission(trimmed, options);
      return;
    }

    if (!options?.fromQueue) {
      this.composer.editor.addToHistory(trimmed);
    }

    // Local shell passthrough: `!! <cmd>` (inject into next turn) or `! <cmd>`
    if (routed.startsWith('!')) {
      const inject = routed.startsWith('!!');
      const command = (inject ? routed.slice(2) : routed.slice(1)).trim();
      if (!command) {
        this.feed.addNotice('warn', 'Usage: !<command> (run locally) or !!<command> (run & attach output to next turn)');
        this.refreshUi();
        return;
      }
      if (inject && !this.activeWorkSession && !this.attachedTask && this.isCurrentSessionRunning()) {
        this.queuedInputs.push(trimmed);
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        return;
      }
      await this.runLocalShellCommand(command, inject);
      return;
    }

    // Built-in commands (`$cmd ...`)
    if (routed.startsWith(COMMAND_INVOKE_PREFIX)) {
      const runningBefore = !this.activeWorkSession && !this.attachedTask && this.isCurrentSessionRunning();
      const firstTok = routed.slice(1).split(/\s+/u)[0]?.toLowerCase() ?? '';
      const affectsNextTurn = new Set([
        'permission',
        'perm',
        'think',
        'output',
        'model',
        'agent',
        'preset',
        'context',
        'main',
      ]).has(firstTok);
      const beforeNoticeCount = this.feed.getItems().length;
      await this.handleSlashCommand(routed);
      if (runningBefore && affectsNextTurn && !this.closed && this.isCurrentSessionRunning()) {
        this.feed.annotateOkNoticesFrom(beforeNoticeCount, ' (takes effect next turn)');
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      }
      return;
    }

    // Quick prompts (`%<name> [args]`)
    const parsedQuickPrompt = parseQuickPromptInput(trimmed);
    if (parsedQuickPrompt) {
      const existing = this.app.quickPrompts.get(parsedQuickPrompt.name);
      if (!existing) {
        this.feed.addNotice(
          'warn',
          `未知快捷提示词 '${QUICK_PROMPT_PREFIX}${parsedQuickPrompt.name}'`,
          '输入 $qp list 查看可用项',
        );
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        return;
      }
      const { prompt: expanded } = this.app.quickPrompts.expand(
        parsedQuickPrompt.name,
        parsedQuickPrompt.rest,
      );
      if (this.attachedTask && this.activeWorkSession) {
        if (this.rejectIfAttachedTaskRunning('message')) {
          return;
        }
        await this.sendMainTurn(expanded);
        return;
      }
      if (this.activeWorkSession) {
        await this.dispatchWorkSessionInBackground(expanded, {
          sessionRef: this.activeWorkSession.id,
          autoCreated: false,
        });
        return;
      }
      await this.sendMainTurn(expanded, {
        displayInput: expanded,
        disableAutoOffload: true,
      });
      return;
    }

    // Direct specialist / Council invocations
    const roleInvocation = parseRoleInvocation(trimmed);
    if (roleInvocation) {
      if (roleInvocation.roleId === 'orchestrator') {
        if (!roleInvocation.prompt) {
          this.feed.addNotice(
            'warn',
            'Usage: @orchestrator <prompt>',
            'Dispatches a single WorkSession in orchestrator style. To change the global default style, use $main style orchestrator.',
          );
          this.refreshUi();
          return;
        }
        await this.dispatchWorkSessionInBackground(roleInvocation.prompt, {
          style: 'orchestrator',
        });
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

    if (this.attachedTask && this.activeWorkSession) {
      if (this.rejectIfAttachedTaskRunning('message')) {
        return;
      }
      await this.sendMainTurn(trimmed);
      return;
    }

    if (this.activeWorkSession) {
      await this.dispatchWorkSessionInBackground(trimmed, {
        sessionRef: this.activeWorkSession.id,
        autoCreated: false,
      });
      return;
    }

    // Snapshot submission context before async classification so domain switching mid-flight
    // never routes the request into a different workspace.
    const submittedDomain = this.domain;
    const submittedMainSession = this.mainSession;
    const submittedTrackMode = this.currentTrackMode();
    this.optimisticDispatchSeq += 1;
    const pendingNoticeDedupKey = `pending:main-dispatch:${this.optimisticDispatchSeq}`;
    let optimisticUserItem: UserFeedItem | undefined;

    // Optimistically render user message + transient planning notice before awaiting classification
    // so Main input feels instant even when launch classification takes network latency.
    this.appendToSessionFeed(
      submittedMainSession.id,
      (feed, trackMode) => {
        optimisticUserItem = feed.addUserMessage(
          trimmed,
          trackMode,
          undefined,
          undefined,
          undefined,
          {
            foreignTaskDispatch: true,
            compactInFeed: true,
          },
        );
        feed.addNotice('info', '正在智能规划并派发…', undefined, {
          dedupKey: pendingNoticeDedupKey,
          transient: true,
        });
      },
      {
        trackMode: submittedTrackMode,
        historyLabel: submittedMainSession.title,
        compactLongUserMessages: true,
        scrollActiveToBottom: true,
      },
    );
    this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });

    let pendingNoticeCleaned = false;
    const cleanupPendingNotice = (renderIfChanged: boolean): void => {
      if (pendingNoticeCleaned) return;
      pendingNoticeCleaned = true;
      const removed = this.pruneNoticeInSessionFeed(
        submittedMainSession.id,
        pendingNoticeDedupKey,
      );
      if (
        renderIfChanged &&
        removed &&
        !this.closed &&
        this.activeFeedSessionId === submittedMainSession.id
      ) {
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      }
    };

    try {
      // Default Main input dispatches directly to a non-blocking background WorkSession
      // with lightweight zero-blocking smart planning classification (fast-path + optional fast native LLM).
      const launchPlan = await this.app.decisions
        .classifyDefaultWorkSessionLaunch(
          {
            userInput: trimmed,
            cwd: submittedMainSession.cwd,
          },
          {
            domainId: submittedDomain.id,
            domainSlug: submittedDomain.slug,
            sessionId: submittedMainSession.id,
            cwd: submittedMainSession.cwd,
          },
        )
        .catch(() => undefined);
      if (this.closed || this.app.isClosed()) {
        return;
      }
      const plannedPreset = launchPlan?.result.preset;
      const plannedComplexity = launchPlan?.result.complexity;
      const plannedRouteReason = plannedPreset
        ? `智能规划($${plannedPreset}): ${launchPlan.result.rationale}`
        : undefined;

      await this.dispatchWorkSessionInBackground(trimmed, {
        domainSlug: submittedDomain.slug,
        cwd: submittedMainSession.cwd,
        originSessionId: submittedMainSession.id,
        autoTitle: true,
        goal: trimmed,
        autoCreated: false,
        ...(plannedPreset ? { preset: plannedPreset } : {}),
        ...(plannedComplexity ? { complexity: plannedComplexity } : {}),
        ...(plannedPreset && launchPlan?.result.requireWorktree ? { requireWorktree: true } : {}),
        ...(plannedRouteReason ? { routeReason: plannedRouteReason } : {}),
        ...(optimisticUserItem
          ? {
              optimisticMainFeed: {
                sessionId: submittedMainSession.id,
                domainId: submittedDomain.id,
                sessionTitle: submittedMainSession.title,
                trackMode: submittedTrackMode,
                userItemId: optimisticUserItem.id,
                pendingNoticeDedupKey,
                onPendingNoticeCleaned: () => {
                  pendingNoticeCleaned = true;
                },
              },
            }
          : {}),
      });
    } catch (err) {
      cleanupPendingNotice(false);
      if (!this.closed && !this.app.isClosed()) {
        const message = err instanceof Error ? err.message : String(err);
        this.appendToSessionFeed(
          submittedMainSession.id,
          (feed) => {
            feed.addNotice('err', '后台派发失败', message || undefined);
          },
          {
            trackMode: submittedTrackMode,
            historyLabel: submittedMainSession.title,
            compactLongUserMessages: true,
            scrollActiveToBottom: true,
          },
        );
        if (this.activeFeedSessionId === submittedMainSession.id) {
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        }
      }
      throw err;
    } finally {
      cleanupPendingNotice(true);
    }
  }

  private async dispatchWorkSessionInBackground(
    userInput: string,
    opts: {
      readonly sessionRef?: string;
      readonly domainSlug?: string;
      readonly originSessionId?: string;
      readonly cwd?: string;
      readonly useWorktree?: boolean;
      readonly requireWorktree?: boolean;
      readonly baseRef?: string;
      readonly title?: string;
      readonly autoTitle?: boolean;
      readonly goal?: string;
      readonly preset?: WorkSessionPreset;
      readonly complexity?: TaskComplexity;
      readonly routeReason?: string;
      readonly style?: SessionStyle;
      readonly autoCreated?: boolean;
      readonly skipMainUserMessage?: boolean;
      readonly commandText?: string;
      readonly displayInput?: string;
      readonly autoWrapAfterComplete?: boolean;
      readonly includeDeferredTools?: boolean;
      readonly optimisticMainFeed?: {
        readonly sessionId: string;
        readonly domainId: string;
        readonly sessionTitle: string;
        readonly trackMode: TrackMode;
        readonly userItemId: string;
        readonly pendingNoticeDedupKey: string;
        readonly onPendingNoticeCleaned?: () => void;
      };
      readonly disposition?: {
        readonly actionId?: string;
        readonly actionLabel?: string;
        readonly actionPrompt?: string;
        readonly turnGrants?: readonly QuickActionTurnGrant[];
        readonly autoWrap?: boolean;
        readonly source?: 'inbox' | 'do' | 'reply';
      };
    } = {},
  ): Promise<void> {
    const effectiveCwd = opts.cwd ?? (opts.sessionRef ? this.currentCwd() : this.mainSession.cwd);
    const atRes = await this.app.workspace.resolveAtReferences(effectiveCwd, userInput);
    if (atRes.warnings.length > 0) {
      if (opts.optimisticMainFeed) {
        const optMain = opts.optimisticMainFeed;
        this.appendToSessionFeed(
          optMain.sessionId,
          (feed) => {
            for (const w of atRes.warnings) {
              feed.addNotice('warn', w);
            }
          },
          {
            trackMode: optMain.trackMode,
            historyLabel: optMain.sessionTitle,
            compactLongUserMessages: true,
            scrollActiveToBottom: false,
          },
        );
      } else {
        for (const w of atRes.warnings) {
          this.feed.addNotice('warn', w);
        }
      }
    }

    let finalInput = atRes.augmentedInput;
    if (this.pendingShellContext) {
      finalInput = `${finalInput}\n\n${this.pendingShellContext}`;
      this.pendingShellContext = undefined;
    }

    const crossDomainDispatch = Boolean(opts.domainSlug && opts.domainSlug !== this.domain.slug);
    const knownSkills = crossDomainDispatch
      ? userInput.includes(SKILL_INVOKE_PREFIX)
        ? await this.app.workspace.listSkills(effectiveCwd)
        : []
      : (this.workspaceSnapshot?.skills ??
        (userInput.includes(SKILL_INVOKE_PREFIX)
          ? await this.app.workspace.listSkills(effectiveCwd)
          : []));
    const mentionedSkills = extractSkillMentionNames(
      userInput,
      new Set(knownSkills.map((s) => s.name)),
    );
    const attachedFiles = atRes.references.map((r) => r.relPath);
    const activeInfo = this.resolveActiveBindingInfo();
    if (this.closed || this.app.isClosed()) return;
    const processControl = this.buildProcessControlPort();
    const targetDomain = crossDomainDispatch ? this.app.domains.resolve(opts.domainSlug) : this.domain;

    const dispChoiceLabel =
      opts.disposition?.actionId && opts.disposition?.actionLabel
        ? `[${opts.disposition.actionId}] ${opts.disposition.actionLabel}`
        : opts.disposition?.actionLabel;

    const existingTarget = opts.sessionRef
      ? this.app.store.getWorkSessionByRef(opts.sessionRef)
      : undefined;
    if (opts.disposition && existingTarget) {
      const dispTitle = dispChoiceLabel
        ? `已选择处置 ${dispChoiceLabel} → ${existingTarget.code}: ${existingTarget.title}`
        : `已发送处置回复 → ${existingTarget.code}: ${existingTarget.title}`;
      this.appendToSessionFeed(
        existingTarget.transcriptSessionId,
        (feed) => {
          feed.addNotice('ok', dispTitle);
        },
        {
          trackMode: 'task',
          historyLabel: existingTarget.code,
          excludeSessionCode: existingTarget.code,
        },
      );
    }

    const isQuickTarget = opts.preset === 'quick' || existingTarget?.policy.preset === 'quick';
    const wsOverrideBinding = this.buildWorkSessionOverrideBinding(isQuickTarget);
    const wsDispatchEffort = this.resolveWorkSessionDispatchEffort(
      existingTarget?.id,
      isQuickTarget,
    );
    const confirmationTextForAutoWrap = [
      opts.disposition?.actionLabel,
      opts.disposition?.actionPrompt,
      opts.displayInput ?? userInput,
    ]
      .filter(Boolean)
      .join('\n');
    const autoWrapRequested =
      opts.autoWrapAfterComplete === false || opts.disposition?.autoWrap === false
        ? false
        : opts.autoWrapAfterComplete === true ||
          opts.disposition?.autoWrap === true ||
          (Boolean(opts.disposition) &&
            isAutoWrapRequestedFromReply(confirmationTextForAutoWrap));
    const explicitConfirmationMeta =
      opts.autoWrapAfterComplete === false ||
      opts.disposition?.autoWrap === false ||
      (opts.disposition &&
        (opts.disposition.turnGrants !== undefined ||
          opts.disposition.actionLabel ||
          opts.disposition.actionPrompt ||
          autoWrapRequested))
        ? {
            ...(opts.disposition?.turnGrants !== undefined
              ? { declaredTurnGrants: opts.disposition.turnGrants }
              : {}),
            ...(opts.disposition?.actionLabel
              ? { selectedActionLabel: opts.disposition.actionLabel }
              : {}),
            ...(opts.disposition?.actionPrompt
              ? { selectedActionPrompt: opts.disposition.actionPrompt }
              : {}),
            ...(opts.autoWrapAfterComplete === false || opts.disposition?.autoWrap === false
              ? { autoWrapAfterComplete: false }
              : autoWrapRequested
                ? { autoWrapAfterComplete: true }
                : {}),
          }
        : undefined;
    const handle = this.app.workSessionRunner.dispatchTurn({
      ...(opts.sessionRef ? { sessionRef: opts.sessionRef } : {}),
      domainSlug: opts.domainSlug ?? this.domain.slug,
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.autoTitle !== undefined ? { autoTitle: opts.autoTitle } : {}),
      ...(opts.goal ? { goal: opts.goal } : { goal: userInput }),
      cwd: effectiveCwd,
      ...(opts.useWorktree !== undefined ? { useWorktree: opts.useWorktree } : {}),
      ...(opts.requireWorktree !== undefined ? { requireWorktree: opts.requireWorktree } : {}),
      ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
      ...(opts.preset ? { preset: opts.preset } : {}),
      ...(opts.complexity ? { complexity: opts.complexity } : {}),
      ...(opts.routeReason ? { routeReason: opts.routeReason } : {}),
      style: opts.style ?? this.defaultSessionStyle,
      autoCreated: opts.autoCreated ?? false,
      ...(opts.includeDeferredTools ? { includeDeferredTools: true } : {}),
      originSessionId: opts.originSessionId ?? this.mainSession.id,
      input: finalInput,
      displayInput: opts.displayInput ?? userInput,
      attachedFiles,
      activatedSkills: mentionedSkills,
      ...(wsOverrideBinding ? { overrideBinding: wsOverrideBinding } : {}),
      agentLabel: this.resolveWorkSessionDispatchLabel(
        isQuickTarget,
        targetDomain,
        wsOverrideBinding,
        activeInfo.label,
      ),
      permissionMode: this.permissionMode,
      ...(wsDispatchEffort.reasoningEffort
        ? { reasoningEffort: wsDispatchEffort.reasoningEffort }
        : {}),
      ...(wsDispatchEffort.explicitReasoningEffort ? { explicitReasoningEffort: true } : {}),
      outputMode: this.outputMode,
      injectWorkspaceContext: this.injectWorkspaceContext,
      processControl,
      ...(explicitConfirmationMeta ? { explicitConfirmationMeta } : {}),
      buildMcpBridge: this.buildWorkSessionMcpBridgeLazy(),
      onAskPermission: (ws) => this.createWorkSessionPermissionPrompt(ws),
    });

    if (opts.optimisticMainFeed) {
      const optMain = opts.optimisticMainFeed;
      const cleanHandleTitle = sanitizeInlineText(handle.session.title);
      const presetBadge = formatWorkSessionPresetBadge(
        handle.session.policy,
        handle.session.status,
      );
      const badgeStr = presetBadge
        ? `${presetBadge} · ${handle.session.policy.style}`
        : handle.session.policy.style;
      const label = opts.preset
        ? `Dispatched $${opts.preset} session ${handle.session.code} [${badgeStr}] (${formatWorkSessionPolicyCompact(handle.session.policy)}): ${cleanHandleTitle}`
        : `Dispatched background session ${handle.session.code} [${badgeStr}] (${formatWorkSessionPolicyCompact(handle.session.policy)}): ${cleanHandleTitle}`;
      const mainBodyParts = [
        ...(handle.session.routeReason ? [handle.session.routeReason] : []),
        ...(handle.queued
          ? [`Queued follow-up for ${handle.session.code}.`]
          : ['Running in background — Main stays ready; press Ctrl+R to view live output.']),
      ];

      this.appendToSessionFeed(
        optMain.sessionId,
        (feed) => {
          feed.pruneNoticesByDedupKey(optMain.pendingNoticeDedupKey);
          optMain.onPendingNoticeCleaned?.();
          const updatedUserItem = feed.updateUserMessageMetadata(optMain.userItemId, {
            attachedFiles,
            activatedSkills: mentionedSkills,
            tasks: [{ code: handle.session.code, title: cleanHandleTitle }],
            foreignTaskDispatch: true,
            compactInFeed: true,
          });
          if (updatedUserItem) {
            this.scheduleMainUserMessageSummary(optMain.sessionId, updatedUserItem, {
              workSessionCode: handle.session.code,
              domainId: optMain.domainId,
              cwd: effectiveCwd,
            });
          }
          feed.addNotice('info', label, mainBodyParts.join('\n'));
        },
        {
          trackMode: optMain.trackMode,
          historyLabel: optMain.sessionTitle,
          compactLongUserMessages: true,
          scrollActiveToBottom: true,
        },
      );

      this.syncWorkingIndicators();
      this.refreshUi();
      return;
    }

    const mainId = this.mainSessionId();
    const viewingTargetSession = Boolean(
      this.activeWorkSession &&
        !this.attachedTask &&
        this.activeWorkSession.id === handle.session.id,
    );
    const cleanHandleTitle = sanitizeInlineText(handle.session.title);
    if (viewingTargetSession) {
      this.activeWorkSession = handle.session;
      this.feed.pruneNoticesByDedupKey('nav:enter-session');
      if (handle.queued) {
        const liveView = this.app.workSessionRunner.getLiveView(handle.session.id);
        const queuedPreviews =
          liveView && liveView.queuedFollowUps.length > 0
            ? liveView.queuedFollowUps
            : [opts.displayInput ?? userInput];
        this.syncQueuedFollowUpNotice(handle.session.code, queuedPreviews);
      } else {
        const liveView = this.app.workSessionRunner.getLiveView(handle.session.id);
        if (liveView) {
          this.feed.attachBackgroundLiveView(liveView, this.currentTrackMode(), {
            forceUserMessage: true,
          });
        }
      }
      this.workspaceLayout.scrollToBottom();

      if (opts.disposition && mainId !== this.activeFeedSessionId) {
        const mainDispTitle = dispChoiceLabel
          ? `已选择处置 ${dispChoiceLabel} → ${handle.session.code}: ${cleanHandleTitle}`
          : `已发送处置回复 → ${handle.session.code}: ${cleanHandleTitle}`;
        this.appendToSessionFeed(mainId, (feed, trackMode) => {
          const inlineDispSummary =
            dispChoiceLabel && userInput.length <= 400 ? dispChoiceLabel : undefined;
          const userItem = feed.addUserMessage(
            userInput,
            trackMode,
            attachedFiles,
            mentionedSkills,
            [{ code: handle.session.code, title: cleanHandleTitle }],
            {
              foreignTaskDispatch: true,
              compactInFeed: true,
              ...(inlineDispSummary ? { summary: inlineDispSummary } : {}),
            },
          );
          if (!inlineDispSummary) {
            this.scheduleMainUserMessageSummary(mainId, userItem, {
              workSessionCode: handle.session.code,
            });
          }
          feed.addNotice(
            'ok',
            mainDispTitle,
            handle.queued
              ? `Queued follow-up for ${handle.session.code}.`
              : 'Running in background — press Ctrl+R to view live output.',
          );
        });
      }
    } else {
      const viewingOtherSession = Boolean(this.activeWorkSession);
      const presetBadge = formatWorkSessionPresetBadge(
        handle.session.policy,
        handle.session.status,
      );
      const badgeStr = presetBadge
        ? `${presetBadge} · ${handle.session.policy.style}`
        : handle.session.policy.style;
      const noticeTone: NoticeFeedItem['tone'] = opts.disposition ? 'ok' : 'info';
      const label = opts.disposition
        ? dispChoiceLabel
          ? `已选择处置 ${dispChoiceLabel} → ${handle.session.code}: ${cleanHandleTitle}`
          : `已发送处置回复 → ${handle.session.code}: ${cleanHandleTitle}`
        : opts.preset
          ? `Dispatched $${opts.preset} session ${handle.session.code} [${badgeStr}] (${formatWorkSessionPolicyCompact(handle.session.policy)}): ${cleanHandleTitle}`
          : `Dispatched background session ${handle.session.code} [${badgeStr}] (${formatWorkSessionPolicyCompact(handle.session.policy)}): ${cleanHandleTitle}`;
      const compactReplyPreview = shouldSummarizeMainUserMessage(userInput)
        ? buildFallbackUserMessageSummary(userInput)
        : userInput;
      const mainBodyParts = [
        ...(opts.disposition && this.isBusy() ? [`回复内容：${compactReplyPreview}`] : []),
        ...(handle.session.routeReason && !opts.disposition ? [handle.session.routeReason] : []),
        ...(handle.queued
          ? [`Queued follow-up for ${handle.session.code}.`]
          : ['Running in background — Main stays ready; press Ctrl+R to view live output.']),
      ];

      if (viewingOtherSession) {
        if (opts.disposition) {
          this.showTransientStatusNotice(sanitizeInlineText(label));
        } else {
          const rawCmd = opts.commandText ? sanitizeInlineText(opts.commandText) : undefined;
          const sessionWindowBodyParts = [
            ...(rawCmd
              ? [`Command: ${rawCmd.length > 100 ? `${rawCmd.slice(0, 99).trimEnd()}…` : rawCmd}`]
              : []),
            ...(handle.session.routeReason ? [handle.session.routeReason] : []),
            ...(handle.queued
              ? [`Queued follow-up for ${handle.session.code}.`]
              : [
                  `Running in background — staying in ${this.activeWorkSession!.code}; press Ctrl+R to switch sessions.`,
                ]),
          ];
          this.feed.addNotice(noticeTone, label, sessionWindowBodyParts.join('\n'), {
            transient: true,
          });
          this.workspaceLayout.scrollToBottom();
        }

        if (mainId !== this.activeFeedSessionId) {
          this.appendToSessionFeed(mainId, (feed, trackMode) => {
            const inlineDispSummary =
              opts.disposition && dispChoiceLabel && userInput.length <= 400
                ? dispChoiceLabel
                : undefined;
            const userItem = feed.addUserMessage(
              userInput,
              trackMode,
              attachedFiles,
              mentionedSkills,
              [{ code: handle.session.code, title: cleanHandleTitle }],
              {
                foreignTaskDispatch: true,
                compactInFeed: true,
                ...(inlineDispSummary ? { summary: inlineDispSummary } : {}),
              },
            );
            if (!inlineDispSummary) {
              this.scheduleMainUserMessageSummary(mainId, userItem, {
                workSessionCode: handle.session.code,
              });
            }
            feed.addNotice(
              noticeTone,
              label,
              opts.disposition
                ? handle.queued
                  ? `Queued follow-up for ${handle.session.code}.`
                  : 'Running in background — press Ctrl+R to view live output.'
                : mainBodyParts.join('\n'),
            );
          });
        }
      } else {
        if (!this.busy && !opts.skipMainUserMessage) {
          const inlineDispSummary =
            opts.disposition && dispChoiceLabel && userInput.length <= 400
              ? dispChoiceLabel
              : undefined;
          const userItem = this.feed.addUserMessage(
            userInput,
            this.currentTrackMode(),
            attachedFiles,
            mentionedSkills,
            [{ code: handle.session.code, title: cleanHandleTitle }],
            {
              foreignTaskDispatch: true,
              compactInFeed: true,
              ...(inlineDispSummary ? { summary: inlineDispSummary } : {}),
            },
          );
          if (!inlineDispSummary) {
            this.scheduleMainUserMessageSummary(mainId, userItem, {
              workSessionCode: handle.session.code,
            });
          }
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
    const routed = normalizeAutoRoutedSlashCommand(trimmed);
    const acpCommandNames = new Set(
      this.getNonSkillAcpCommands().map((c) => c.name.replace(/^\/+/u, '').toLowerCase()),
    );
    const configuredAcpIds = new Set(Object.keys(this.app.agents.getHarnixSettings().acp.agents));
    const presetIds = new Set(this.app.agents.listAgentPresets().map((p) => p.id));
    const mainOnlyRunning =
      !this.busy &&
      !this.activeWorkSession &&
      !this.attachedTask &&
      this.app.mainRunner.isRunning(this.domain.id);
    const decision = classifyBusySubmission(routed, {
      acpCommandNames,
      configuredAcpIds,
      presetIds,
      hasActiveWorkSession: Boolean(this.activeWorkSession),
      ...(this.activeWorkSession ? { activeSessionCode: this.activeWorkSession.code } : {}),
      mainOnlyRunning,
    });

    if (!options?.fromQueue) {
      this.composer.editor.addToHistory(trimmed);
    }

    if (decision.kind === 'queue') {
      this.queuedInputs.push(trimmed);
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    if (decision.kind === 'unknown') {
      this.feed.addNotice(
        'warn',
        `Unknown command '${COMMAND_INVOKE_PREFIX}${decision.command}'`,
        'Type $ for commands, / for skills, or $help for full reference.',
      );
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    if (decision.kind === 'blocked') {
      this.feed.addNotice('warn', `Cannot run '${decision.command}' while busy`, decision.reason);
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    if (!routed.startsWith('!') && !routed.startsWith(COMMAND_INVOKE_PREFIX)) {
      await this.dispatchWorkSessionInBackground(trimmed, {
        autoTitle: true,
        goal: trimmed,
        autoCreated: false,
      });
      return;
    }

    if (routed.startsWith('!')) {
      const inject = routed.startsWith('!!');
      const command = (inject ? routed.slice(2) : routed.slice(1)).trim();
      if (!command) {
        this.feed.addNotice(
          'warn',
          'Usage: !<command> (run locally) or !!<command> (run & attach output to next turn)',
        );
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        return;
      }
      await this.runLocalShellCommand(command, inject);
      return;
    }

    const beforeNoticeCount = this.feed.getItems().length;
    await this.handleSlashCommand(routed);
    if (decision.affectsNextTurn && (this.busy || this.isMainRunning()) && !this.closed) {
      this.feed.annotateOkNoticesFrom(beforeNoticeCount, ' (takes effect next turn)');
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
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

      const taskRefs = this.resolveReferencedSessionRefs(displayInput, {
        ...(this.activeWorkSession ? { excludeCode: this.activeWorkSession.code } : {}),
      });
      const userItem = this.feed.addUserMessage(
        displayInput,
        this.currentTrackMode(),
        atRes.references.map((r) => r.relPath),
        mentionedSkills,
        taskRefs,
      );
      if (!this.activeWorkSession && !this.attachedTask) {
        this.scheduleMainUserMessageSummary(this.mainSession.id, userItem);
      }

      const roleView = this.app.roles.getRoleView(roleId, this.domain);
      feedItem = this.feed.startAssistantMessage(`@${roleId} · ${roleView.effectiveLabel}`);
      const onEvent = this.attachStreamToFeedItem(feedItem);
      const onAskPermission = this.createPermissionPrompt(this.currentApprovalSourceMeta());

      const activeWsIdForSpecialist = this.activeWorkSession?.id;
      const res = await this.app.delegations.runSpecialist(roleId, prompt, {
        domainSlug: this.domain.slug,
        cwd: this.currentCwd(),
        parentSessionId: this.currentSession().id,
        persistToSessionId: this.currentSession().id,
        displayInput,
        ...(activeWsIdForSpecialist
          ? {
              workSessionId: activeWsIdForSpecialist,
              isWorkspaceReadOnly: () => this.isWorkSessionWriteGatedById(activeWsIdForSpecialist),
            }
          : { isWorkspaceReadOnly: () => true }),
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
      feedItem.usage = res.usage;
      this.invalidateTokenUsageCaches(activeWsIdForSpecialist);
      this.invalidateDurationCaches(activeWsIdForSpecialist);
      feedItem.durationMs = Date.now() - startedAt;
      feedItem.warnings.push(...res.warnings);
      feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
      if (ac.signal.aborted) busyOutcome = 'cancelled';
    } catch (err) {
      busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
      if (!ac.signal.aborted) {
        this.app.issueLog.recordRuntimeError({
          level: 'error',
          source: 'tui',
          code: 'TUI_SPECIALIST_FAILED',
          error: err,
          domainSlug: this.domain.slug,
          sessionId: this.currentSessionId(),
          ...(this.activeWorkSession
            ? {
                workSessionId: this.activeWorkSession.id,
                workSessionCode: this.activeWorkSession.code,
              }
            : {}),
          ...(this.attachedTask?.key ? { taskKey: this.attachedTask.key } : {}),
          metadata: { roleId, durationMs: Date.now() - startedAt },
        });
      }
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
      const taskRefs = this.resolveReferencedSessionRefs(displayInput, {
        ...(this.activeWorkSession ? { excludeCode: this.activeWorkSession.code } : {}),
      });
      const userItem = this.feed.addUserMessage(
        displayInput,
        this.currentTrackMode(),
        atRes.references.map((r) => r.relPath),
        undefined,
        taskRefs,
      );
      if (!this.activeWorkSession && !this.attachedTask) {
        this.scheduleMainUserMessageSummary(this.mainSession.id, userItem);
      }

      feedItem = this.feed.startAssistantMessage(`@council:${presetLabel}`);
      const onMasterEvent = this.attachStreamToFeedItem(feedItem);

      const res = await this.app.delegations.runCouncil(prompt, {
        domainSlug: this.domain.slug,
        cwd: this.currentCwd(),
        parentSessionId: this.currentSession().id,
        persistToSessionId: this.currentSession().id,
        displayInput,
        ...(this.activeWorkSession ? { workSessionId: this.activeWorkSession.id } : {}),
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
      feedItem.usage = res.usage;
      this.invalidateTokenUsageCaches(this.activeWorkSession?.id);
      this.invalidateDurationCaches(this.activeWorkSession?.id);
      feedItem.durationMs = Date.now() - startedAt;
      feedItem.warnings.push(...res.warnings);
      feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
      if (ac.signal.aborted) busyOutcome = 'cancelled';
    } catch (err) {
      busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
      if (!ac.signal.aborted) {
        this.app.issueLog.recordRuntimeError({
          level: 'error',
          source: 'tui',
          code: 'TUI_COUNCIL_FAILED',
          error: err,
          domainSlug: this.domain.slug,
          sessionId: this.currentSessionId(),
          ...(this.activeWorkSession
            ? {
                workSessionId: this.activeWorkSession.id,
                workSessionCode: this.activeWorkSession.code,
              }
            : {}),
          ...(this.attachedTask?.key ? { taskKey: this.attachedTask.key } : {}),
          metadata: { preset: presetLabel, durationMs: Date.now() - startedAt },
        });
      }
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
        label: 'Built-in way2cr review',
        ...(prefs.defaultEngine !== 'acp' ? { badge: 'recommended' } : {}),
        meta: parsed.agentSpec ?? activeInfo.label,
        detail:
          'Isolated readonly session · 7-dimension checklist · cross-file falsification · P0-P3 JSON report',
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
        label: `acp:${cap.acpAgentId}`,
        subtitle: 'ACP native review',
        ...(isCurrentAcp ? { badge: 'active' } : prefs.defaultEngine === 'acp' ? { badge: 'default' } : {}),
        meta: cap.supportedCommands.join(', '),
        detail: `${cap.note ?? 'Native ACP review slash command'} · commands: ${cap.supportedCommands.join(', ')} · source: ${cap.discoverySource}`,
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
        detail: 'Run $review probe to discover available_commands_update from installed ACP adapters',
        separatorBefore: true,
        kind: 'action',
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
        label: 'Uncommitted working tree changes',
        ...(inspection.recommendation === 'uncommitted' ? { badge: 'recommended' } : {}),
        meta: `${inspection.dirtyPaths.length} item${inspection.dirtyPaths.length === 1 ? '' : 's'}`,
        detail: 'Staged, unstaged & untracked files (read-only)',
        value: { kind: 'scope', mode: 'uncommitted' },
      });
    }
    if (inspection.aheadOfDefault > 0) {
      items.push({
        id: 'scope:default-branch',
        group: 'SCOPE',
        label: 'Branch commits',
        ...(inspection.recommendation === 'default-branch' ? { badge: 'recommended' } : {}),
        meta: `${inspection.comparisonRef}..HEAD · ${inspection.aheadOfDefault} commit${inspection.aheadOfDefault === 1 ? '' : 's'}`,
        detail: `Compare '${inspection.branch}' against '${inspection.comparisonRef}' (read-only)`,
        value: { kind: 'scope', mode: 'default-branch' },
      });
    }
    const hasScopeItems = items.length > 0;
    items.push(
      {
        id: 'scope:commit',
        group: 'CUSTOM',
        label: 'Review a specific commit ($review commit <sha>)',
        detail: 'Pre-fill composer to review a single commit hash',
        ...(hasScopeItems ? { separatorBefore: true } : {}),
        kind: 'action',
        value: { kind: 'prefill', text: '$review commit ' },
      },
      {
        id: 'scope:range',
        group: 'CUSTOM',
        label: 'Review a custom ref range ($review range <from>..<to>)',
        detail: 'Pre-fill composer to review an explicit git range',
        kind: 'action',
        value: { kind: 'prefill', text: '$review range ' },
      },
      {
        id: 'scope:inspect',
        group: 'TOOLS',
        label: 'Inspect git scope & guidelines only',
        detail: 'Run $review inspect without invoking a reviewer model',
        separatorBefore: true,
        kind: 'action',
        value: { kind: 'inspect' },
      },
      {
        id: 'scope:probe',
        group: 'TOOLS',
        label: 'Probe ACP native review commands',
        detail: 'Check configured ACP agents for /review / /code-review support',
        kind: 'action',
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
      const userItem = this.feed.addUserMessage(displayInput, this.currentTrackMode());
      if (!this.activeWorkSession && !this.attachedTask) {
        this.scheduleMainUserMessageSummary(this.mainSession.id, userItem);
      }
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
        ...(this.activeWorkSession ? { workSessionId: this.activeWorkSession.id } : {}),
        parentSessionId: this.currentSession().id,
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
        onStateChanged: () => {
          this.syncWorkingIndicators();
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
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
      if (!ac.signal.aborted) {
        this.app.issueLog.recordRuntimeError({
          level: 'error',
          source: 'tui',
          code: 'TUI_REVIEW_FAILED',
          error: err,
          domainSlug: this.domain.slug,
          sessionId: this.currentSessionId(),
          ...(this.activeWorkSession
            ? {
                workSessionId: this.activeWorkSession.id,
                workSessionCode: this.activeWorkSession.code,
              }
            : {}),
          ...(this.attachedTask?.key ? { taskKey: this.attachedTask.key } : {}),
          metadata: {
            ...(parsed.engine ? { engine: parsed.engine } : {}),
            durationMs: Date.now() - startedAt,
          },
        });
      }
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
        detail: `Append ${entriesLabel} to ${inspection.gitignorePath}`,
        kind: 'action',
        value: 'add',
      },
      {
        id: 'gitignore:skip',
        group: 'SKIP',
        label: 'No — create .tmp/ & .worktrees/ only',
        detail: 'Leave .gitignore unchanged',
        kind: 'action',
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
          detail: 'Create temporary & worktree dirs; prompt for .gitignore in git repo',
          kind: 'action',
          value: 'init',
        },
        {
          id: 'orc:config',
          group: 'CONFIG',
          label: 'config  Inspect current orc configuration',
          detail: 'Show preferences, harness, providers, presets, roles, domains & workspace',
          kind: 'action',
          value: 'config',
        },
        {
          id: 'orc:prompt',
          group: 'MAIN',
          label: '$orc <prompt>  Chat directly in Main session (general chat & orc control)',
          detail: 'Prefill "$orc " to talk directly in Main without auto-offloading (Ctrl+J to offload)',
          kind: 'action',
          value: 'prompt',
        },
      ];
      const modal = new FuzzyPickerModal<OrcMenuAction>(
        'Main Direct Chat & orc Control',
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

    if (parsed.kind === 'help') {
      this.feed.addNotice(
        'info',
        'Usage: $orc',
        '  $orc <prompt>                                          Chat directly in Main session (general chat & orc MCP control)\n' +
          '  $orc init [--gitignore | --no-gitignore | --dry-run]   Initialize workspace (.tmp/ & .worktrees/)\n' +
          '  $orc config [section] | status                         Inspect current orc configuration',
      );
      this.refreshUi();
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

    if (this.activeWorkSession || this.attachedTask) {
      this.returnToMainSession({ silent: true });
    }

    const wrappedInput = wrapOrcPromptForTurn(parsed.prompt, {
      cwd: this.mainSession.cwd,
      domainSlug: this.domain.slug,
    });
    await this.sendMainTurn(wrappedInput, {
      displayInput: `$orc ${parsed.prompt}`,
      disableAutoOffload: true,
    });
  }

  private refreshQuickPromptCompletions(): void {
    const items = this.app.quickPrompts.list();
    const names = items.map((item) => item.name);
    this.autocomplete.setQuickPrompts(items);
    this.inboxAutocomplete.setQuickPrompts(items);
    this.composer.setQuickPromptNames(names);
    this.activeInboxOverlay?.setQuickPromptNames(names);
  }

  private handleQuickPromptSlashCommand(rest: string): void {
    const parsed = parseQuickPromptCommandArgs(rest);
    if (parsed.kind === 'help') {
      this.feed.addNotice(
        'info',
        'Usage: $qp (Quick Prompts)',
        '  $qp list                                           List built-in & custom quick prompts\n' +
          '  $qp show <name>                                    Show full content of a quick prompt\n' +
          '  $qp add|set <name> [--desc "..."] <content>        Add or update a quick prompt (can override built-in)\n' +
          '  $qp rm|del|delete|reset <name>                     Remove custom quick prompt or restore built-in default\n' +
          '  %<name> [args]                                     Trigger & expand quick prompt (e.g. %why)',
      );
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    if (parsed.kind === 'error') {
      this.feed.addNotice('warn', parsed.message);
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    if (parsed.kind === 'list') {
      const items = this.app.quickPrompts.list();
      const lines = items.map((item) => {
        const tag = item.overridesBuiltin
          ? '[custom*]'
          : item.source === 'custom'
            ? '[custom]'
            : '[builtin]';
        const desc = item.description ? ` — ${item.description}` : '';
        const preview = item.content.replace(/\s+/gu, ' ').trim();
        const shortPreview = preview.length > 72 ? `${preview.slice(0, 71)}…` : preview;
        return `  ${QUICK_PROMPT_PREFIX}${item.name} ${tag}${desc}\n    ${shortPreview}`;
      });
      this.feed.addNotice(
        'info',
        `Quick Prompts (${items.length}) — type %<name> [args] to trigger`,
        lines.join('\n'),
      );
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    if (parsed.kind === 'show') {
      const item = this.app.quickPrompts.get(parsed.name);
      if (!item) {
        this.feed.addNotice(
          'warn',
          `未知快捷提示词 '${QUICK_PROMPT_PREFIX}${parsed.name}'`,
          '输入 $qp list 查看可用项',
        );
        this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
        return;
      }
      const sourceLabel = item.overridesBuiltin ? 'custom (overrides builtin)' : item.source;
      const body = [
        `Source: ${sourceLabel}`,
        ...(item.description ? [`Description: ${item.description}`] : []),
        '',
        item.content,
      ].join('\n');
      this.feed.addNotice('info', `${QUICK_PROMPT_PREFIX}${item.name}`, body);
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    if (parsed.kind === 'set') {
      try {
        const saved = this.app.quickPrompts.upsert({
          name: parsed.name,
          content: parsed.content,
          ...(parsed.description ? { description: parsed.description } : {}),
        });
        this.refreshQuickPromptCompletions();
        const title = saved.overridesBuiltin
          ? `已覆盖内置快捷提示词 '${QUICK_PROMPT_PREFIX}${saved.name}'`
          : `已保存快捷提示词 '${QUICK_PROMPT_PREFIX}${saved.name}'`;
        this.feed.addNotice('ok', title, saved.content);
      } catch (err) {
        this.feed.addNotice('warn', err instanceof Error ? err.message : String(err));
      }
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }

    try {
      const res = this.app.quickPrompts.remove(parsed.name);
      this.refreshQuickPromptCompletions();
      if (res.restoredBuiltin) {
        this.feed.addNotice(
          'ok',
          `已恢复内置快捷提示词 '${QUICK_PROMPT_PREFIX}${res.name}' 默认内容`,
          res.restoredBuiltin.content,
        );
      } else {
        this.feed.addNotice('ok', `已删除自定义快捷提示词 '${QUICK_PROMPT_PREFIX}${res.name}'`);
      }
    } catch (err) {
      this.feed.addNotice('warn', err instanceof Error ? err.message : String(err));
    }
    this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
  }

  private async handleSettingSlashCommand(rest: string): Promise<void> {
    const resolved = resolveSettingCommand(rest);
    if (resolved.kind === 'hub') {
      this.openSettingsHubPicker();
      return;
    }
    if (resolved.kind === 'help') {
      this.feed.addNotice('info', 'Settings ($setting)', formatSettingUsage());
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }
    if (resolved.kind === 'about') {
      this.openSettingsHubPicker('about');
      return;
    }
    if (resolved.kind === 'snapshot') {
      const summary = await formatOrcConfigSummary(this.app, this.currentCwd(), resolved.section);
      this.feed.addNotice(
        'info',
        resolved.section === 'all' ? 'orc Configuration Snapshot' : `orc Config · ${resolved.section}`,
        summary,
      );
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }
    if (resolved.kind === 'unknown' || resolved.kind === 'invalid') {
      this.feed.addNotice('warn', resolved.message);
      this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
      return;
    }
    await this.handleSlashCommand(
      `$${resolved.targetCommand}${resolved.targetRest ? ` ${resolved.targetRest}` : ''}`,
    );
  }

  private buildSettingsOverlayData(
    overview?: {
      readonly text?: string;
      readonly loading?: boolean;
    },
    about?: {
      readonly text?: string;
      readonly loading?: boolean;
    },
  ): SettingsOverlayData {
    const effectivePolicy = this.app.domains.resolveEffectivePolicy(this.domain);
    const localeInfo = this.app.getLocaleInfo(this.options.language, this.domain);
    const cliLangPref =
      this.options.language !== undefined
        ? parseLanguagePreference(this.options.language)
        : undefined;
    const envLangRaw = process.env['ORC_LANG']?.trim();
    const envLangPref = envLangRaw ? parseLanguagePreference(envLangRaw) : undefined;
    const languageOverrideSource: 'cli' | 'env' | undefined =
      localeInfo.source === 'cli' || cliLangPref !== undefined
        ? 'cli'
        : localeInfo.source === 'env' || envLangPref !== undefined
          ? 'env'
          : undefined;
    const wtPrefEnabled = this.app.worktrees.getPreferenceEnabled();
    const wtEnvOverride = this.app.worktrees.getEnvOverride();
    const wtDomainOverride = this.domain.policy?.safety?.useWorktree;
    const roles = this.app.roles.listRoles(this.domain);
    const roleCustomCount = roles.filter((r) => !r.inherited).length;
    const roleFallbackCount = roles.reduce((sum, r) => sum + r.configuredFallbacks.length, 0);
    const scenarios = this.app.roles.listScenarios(this.domain);
    const scenarioOverrideCount = scenarios.filter((s) => s.overridden).length;
    const scenarioMissingCount = scenarios.filter((s) => s.presetMissing).length;
    const mainScenario = this.app.roles.getScenarioView('main_chat', this.domain);
    const mainBindingLabel = this.formatMainChatTargetLabel(
      mainScenario,
      effectivePolicy.session.mainBinding,
    );
    const presetCount = this.app.agents.listAgentPresets().length;
    const activePreset = this.resolveActivePreset();
    const activeProvider = this.app.agents.getActiveProvider()?.id;
    const providerCount = this.app.agents.listProviders().length;
    const reviewPrefs = this.app.review.getPreferences();
    const decisionCfg = this.app.decisions.getEffectiveStatus(this.domain.slug).config;
    const effectiveDeciderBinding =
      this.app.roles.getRoleBinding('decider', this.domain) ?? decisionCfg.binding;
    const wrapCfg = this.app.postCompletion.getConfig();
    const wrapHookCount = Object.keys(wrapCfg.hooks ?? {}).length;
    const kbCfg = this.app.knowledge.getRegistryConfig();
    const mcpCfg = this.app.getExternalMcpConfig();
    const hooks = this.app.lifecycleHooks.listHooks();
    const hookEnabledCount = hooks.filter((h) => h.enabled).length;
    const skillPolicyCount = this.app.listSkillPolicies().length;

    return {
      domainSlug: this.domain.slug,
      locale: localeInfo.locale,
      languagePreference: effectivePolicy.session.language,
      ...(languageOverrideSource ? { languageOverrideSource } : {}),
      outputMode: this.outputMode,
      permissionMode: this.permissionMode,
      dangerGuard: effectivePolicy.safety.dangerGuard,
      deliveryMode: effectivePolicy.delivery.mode,
      injectWorkspaceContext: this.injectWorkspaceContext,
      autoWorktree: wtPrefEnabled,
      ...(wtEnvOverride !== undefined ? { worktreeEnvOverride: wtEnvOverride } : {}),
      ...(wtDomainOverride !== undefined ? { worktreeDomainOverride: wtDomainOverride } : {}),
      ...(mainBindingLabel ? { mainBindingLabel } : {}),
      mainReasoningEffort: effectivePolicy.session.mainReasoningEffort,
      defaultSessionStyle: effectivePolicy.session.defaultSessionStyle,
      roleTotalCount: roles.length,
      roleCustomCount,
      roleFallbackCount,
      scenarioTotalCount: scenarios.length,
      scenarioOverrideCount,
      scenarioMissingCount,
      presetCount,
      ...(activePreset ? { activePresetId: activePreset.id } : {}),
      providerCount,
      ...(activeProvider ? { activeProviderId: activeProvider } : {}),
      ...(reviewPrefs.defaultEngine ? { reviewDefaultEngine: reviewPrefs.defaultEngine } : {}),
      reviewSaveByDefault: reviewPrefs.saveByDefault ?? false,
      decisionEnabled: decisionCfg.enabled,
      decisionMode: decisionCfg.mode,
      ...(effectiveDeciderBinding
        ? {
            decisionBindingLabel: formatBinding(effectiveDeciderBinding),
          }
        : {}),
      wrapShowDoneQuickActions: wrapCfg.showDoneQuickActions,
      wrapIssueRepo: wrapCfg.issueRepo ?? null,
      wrapHookCount,
      kbSourceCount: kbCfg.sources.length,
      ...(kbCfg.defaultSourceId ? { kbDefaultSourceId: kbCfg.defaultSourceId } : {}),
      mcpServerCount: mcpCfg.servers.length,
      mcpProfileCount: mcpCfg.profiles.length,
      hookTotalCount: hooks.length,
      hookEnabledCount,
      skillPolicyCount,
      ...(overview?.text !== undefined ? { overviewText: overview.text } : {}),
      ...(overview?.loading !== undefined ? { overviewLoading: overview.loading } : {}),
      ...(about?.text !== undefined ? { aboutText: about.text } : {}),
      ...(about?.loading !== undefined ? { aboutLoading: about.loading } : {}),
    };
  }

  private openSettingsHubPicker(
    initialTab: SettingsTabId = 'preferences',
    initialSelectedIndex?: number,
  ): void {
    let overviewText: string | undefined;
    let overviewLoading = false;
    let overviewGeneration = 0;
    let aboutText: string | undefined;
    let aboutLoading = false;
    let aboutGeneration = 0;

    const refreshModalData = (modal: SettingsOverlayComponent): void => {
      modal.updateData(
        this.buildSettingsOverlayData(
          {
            ...(overviewText !== undefined ? { text: overviewText } : {}),
            loading: overviewLoading,
          },
          {
            ...(aboutText !== undefined ? { text: aboutText } : {}),
            loading: aboutLoading,
          },
        ),
      );
    };

    const loadOverviewSnapshot = (modal: SettingsOverlayComponent): void => {
      const gen = ++overviewGeneration;
      overviewLoading = true;
      refreshModalData(modal);
      void formatOrcConfigSummary(this.app, this.currentCwd(), 'all')
        .then((summary) => {
          if (this.closed || gen !== overviewGeneration || this.activeSettingsOverlay !== modal) {
            return;
          }
          overviewText = summary;
          overviewLoading = false;
          refreshModalData(modal);
        })
        .catch(() => {
          if (this.closed || gen !== overviewGeneration || this.activeSettingsOverlay !== modal) {
            return;
          }
          overviewLoading = false;
          refreshModalData(modal);
        });
    };

    const loadAboutInfo = (modal: SettingsOverlayComponent): void => {
      const gen = ++aboutGeneration;
      aboutLoading = true;
      refreshModalData(modal);
      const locale = this.app.getLocaleInfo(this.options.language).locale;
      void formatOrcAboutText(locale)
        .then((text) => {
          if (this.closed || gen !== aboutGeneration || this.activeSettingsOverlay !== modal) {
            return;
          }
          aboutText = text;
          aboutLoading = false;
          refreshModalData(modal);
        })
        .catch(() => {
          if (this.closed || gen !== aboutGeneration || this.activeSettingsOverlay !== modal) {
            return;
          }
          aboutLoading = false;
          refreshModalData(modal);
        });
    };

    const formatOnOff = (enabled: boolean): string =>
      enabled ? t('tui.settings.on') : t('tui.settings.off');

    const handleActivateItem = (modal: SettingsOverlayComponent, itemId: SettingsItemId): void => {
      const invalidateOverview = (): void => {
        overviewText = undefined;
      };

      switch (itemId) {
        case 'lang': {
          const langOrder: readonly LanguagePreference[] = ['auto', 'zh-CN', 'en-US'];
          const curPref = this.app.getEffectiveUiPreferences(this.domain).language;
          const nextPref = langOrder[(langOrder.indexOf(curPref) + 1) % langOrder.length]!;
          const updated = this.app.updateScopedPreferences(
            { language: nextPref },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          this.app.syncActiveLocale(this.options.language, this.domain);
          this.launchDeck.invalidate();
          this.missionStrip.invalidate();
          this.taskSidebar.invalidate();
          this.statusLine.invalidate();
          this.composer.invalidate();
          this.feed.invalidate();
          modal.invalidate();
          invalidateOverview();
          aboutText = undefined;
          refreshModalData(modal);
          const nextLangDisplay = nextPref === 'auto' ? t('tui.settings.auto') : nextPref;
          modal.showSavedFeedback(
            `${t('tui.settings.item.lang.label')} → ${nextLangDisplay} ${formatMutationScopeTag(updated.scope)}`,
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        case 'output': {
          this.outputMode = toggleOutputMode(this.outputMode);
          const updated = this.app.updateScopedPreferences(
            { outputMode: this.outputMode },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.output.label')} → ${this.outputMode} ${formatMutationScopeTag(updated.scope)}`,
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        case 'permission': {
          const nextMode =
            PERM_CYCLE[(PERM_CYCLE.indexOf(this.permissionMode) + 1) % PERM_CYCLE.length]!;
          const scopeTag = this.setPermissionMode(nextMode);
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.permission.label')} → ${nextMode} ${scopeTag}`,
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        case 'dangerGuard': {
          const nextGuard = !this.app.getEffectiveUiPreferences(this.domain).dangerGuard;
          const updated = this.app.updateScopedPreferences(
            { dangerGuard: nextGuard },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.dangerGuard.label')} → ${formatOnOff(nextGuard)} ${formatMutationScopeTag(updated.scope)}`,
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        case 'delivery': {
          const curDelivery = this.app.getEffectiveUiPreferences(this.domain).deliveryMode;
          const nextDelivery =
            curDelivery === 'auto_local_confirm_remote'
              ? 'confirm_all'
              : 'auto_local_confirm_remote';
          const updated = this.app.updateScopedPreferences(
            { deliveryMode: nextDelivery },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.delivery.label')} → ${nextDelivery} ${formatMutationScopeTag(updated.scope)}`,
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        case 'context': {
          this.injectWorkspaceContext = !this.injectWorkspaceContext;
          const updated = this.app.updateScopedPreferences(
            { injectWorkspaceContext: this.injectWorkspaceContext },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.context.label')} → ${formatOnOff(this.injectWorkspaceContext)} ${formatMutationScopeTag(updated.scope)}`,
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        case 'worktree': {
          const nextWt = !this.app.getEffectiveUiPreferences(this.domain).useWorktree;
          this.app.worktrees.setPreferenceEnabled(nextWt, { domain: this.domain });
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.worktree.label')} → ${formatOnOff(nextWt)} [scope: domain:${this.domain.slug}]`,
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        case 'main_think': {
          const effortCycle: readonly MainReasoningEffort[] = [...EFFORT_CYCLE, 'inherit'];
          const curEffort = this.app.getEffectiveUiPreferences(this.domain).mainReasoningEffort;
          const nextEffort =
            effortCycle[(effortCycle.indexOf(curEffort) + 1) % effortCycle.length]!;
          this.mainReasoningEffort = nextEffort;
          const updated = this.app.updateScopedPreferences(
            { mainReasoningEffort: nextEffort },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          const nextEffortDisplay =
            nextEffort === 'inherit' ? t('tui.settings.inherit') : nextEffort;
          modal.showSavedFeedback(
            `${t('tui.settings.item.mainThink.label')} → ${nextEffortDisplay} ${formatMutationScopeTag(updated.scope)}`,
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }
        case 'main_style': {
          const curStyle = this.app.getEffectiveUiPreferences(this.domain).defaultSessionStyle;
          const nextStyle: SessionStyle = curStyle === 'sage' ? 'orchestrator' : 'sage';
          const scopeTag = this.setDefaultSessionStyle(nextStyle);
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.mainStyle.label')} → ${nextStyle} ${scopeTag}`,
          );
          return;
        }
        case 'main_binding': {
          this.closeOverlay();
          void this.handleSlashCommand('$main show');
          this.composer.editor.setText('$setting main agent ');
          this.tui.requestRender();
          return;
        }
        case 'role': {
          const returnIdx = modal.getSelectedIndex('agents');
          this.openRoleStudioPicker({
            onReturn: () => this.openSettingsHubPicker('agents', returnIdx),
          });
          return;
        }
        case 'scenarios': {
          const returnIdx = modal.getSelectedIndex('agents');
          this.openScenarioMappingsPicker({
            onReturn: () => this.openSettingsHubPicker('agents', returnIdx),
          });
          return;
        }
        case 'preset': {
          const returnIdx = modal.getSelectedIndex('agents');
          this.openPresetPicker({
            onReturn: () => this.openSettingsHubPicker('agents', returnIdx),
          });
          return;
        }
        case 'provider': {
          const returnIdx = modal.getSelectedIndex('agents');
          void this.openProviderHub({
            onReturn: () => this.openSettingsHubPicker('agents', returnIdx),
          });
          return;
        }
        case 'review_engine': {
          const curEngine = this.app.review.getEffectivePreferences(this.domain).defaultEngine;
          const nextEngine =
            curEngine === undefined ? 'builtin' : curEngine === 'builtin' ? 'acp' : null;
          const res = this.app.review.updateScopedPreferences(
            { defaultEngine: nextEngine },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.reviewEngine.label')} → ${nextEngine ?? t('tui.settings.auto')} ${formatMutationScopeTag(res.scope)}`,
          );
          return;
        }
        case 'review_save': {
          const nextSave = !(this.app.review.getEffectivePreferences(this.domain).saveByDefault ?? false);
          const res = this.app.review.updateScopedPreferences(
            { saveByDefault: nextSave },
            { domain: this.domain },
          );
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.reviewSave.label')} → ${formatOnOff(nextSave)} ${formatMutationScopeTag(res.scope)}`,
          );
          return;
        }
        case 'decision_enabled': {
          const curEnabled = this.app.decisions.getEffectiveStatus(this.domain.slug).config.enabled;
          this.app.decisions.updateConfig({ enabled: !curEnabled }, { domain: this.domain });
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.decisionEnabled.label')} → ${formatOnOff(!curEnabled)} [scope: domain:${this.domain.slug}]`,
          );
          return;
        }
        case 'decision_mode': {
          const decisionCfg = this.app.decisions.getEffectiveConfig(this.domain);
          const modes: readonly DecisionMode[] = decisionCfg.binding
            ? ['auto', 'inherit', 'dedicated']
            : ['auto', 'inherit'];
          const curIdx = modes.indexOf(decisionCfg.mode);
          const nextMode = modes[(curIdx + 1) % modes.length]!;
          this.app.decisions.updateConfig({ mode: nextMode }, { domain: this.domain });
          this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.decisionMode.label')} → ${nextMode} [scope: domain:${this.domain.slug}]`,
          );
          return;
        }
        case 'wrap_quick': {
          const curQuick = this.app.postCompletion.getConfig().showDoneQuickActions;
          this.app.postCompletion.updateConfig({ showDoneQuickActions: !curQuick });
          invalidateOverview();
          refreshModalData(modal);
          modal.showSavedFeedback(
            `${t('tui.settings.item.wrapQuick.label')} → ${formatOnOff(!curQuick)} [scope: global]`,
          );
          return;
        }
        case 'wrap_repo': {
          this.closeOverlay();
          void this.handleSlashCommand('$wrap config');
          this.composer.editor.setText('$setting wrap ');
          this.tui.requestRender();
          return;
        }
        case 'kb': {
          this.closeOverlay();
          void this.handleSlashCommand('$kb list');
          this.composer.editor.setText('$setting kb ');
          this.tui.requestRender();
          return;
        }
        case 'mcp': {
          this.closeOverlay();
          void this.handleSlashCommand('$mcp list');
          this.composer.editor.setText('$setting mcp ');
          this.tui.requestRender();
          return;
        }
        case 'hook': {
          this.closeOverlay();
          void this.handleSlashCommand('$hook list');
          this.composer.editor.setText('$setting hook ');
          this.tui.requestRender();
          return;
        }
        case 'skill': {
          this.closeOverlay();
          void this.handleSlashCommand('$skill policy list');
          this.composer.editor.setText('$setting skill ');
          this.tui.requestRender();
          return;
        }
      }
    };

    const modal = new SettingsOverlayComponent(
      this.buildSettingsOverlayData(
        { loading: initialTab === 'overview' },
        { loading: initialTab === 'about' },
      ),
      (action) => {
        if (action.type === 'close') {
          this.closeOverlay();
          return;
        }
        if (action.type === 'tab_changed') {
          if (action.tab === 'overview' && overviewText === undefined && !overviewLoading) {
            loadOverviewSnapshot(modal);
          } else if (action.tab === 'about' && aboutText === undefined && !aboutLoading) {
            loadAboutInfo(modal);
          }
          return;
        }
        if (action.type === 'refresh_overview') {
          loadOverviewSnapshot(modal);
          return;
        }
        if (action.type === 'refresh_about') {
          loadAboutInfo(modal);
          return;
        }
        if (action.type === 'activate_item') {
          handleActivateItem(modal, action.itemId);
        }
      },
      () => this.tui.requestRender(),
      initialTab,
      initialSelectedIndex,
    );

    this.openOverlay(modal, '92%', { maxHeightPct: 88, minWidth: 60 });
    this.activeSettingsOverlay = modal;
    if (initialTab === 'overview') {
      loadOverviewSnapshot(modal);
    } else if (initialTab === 'about') {
      loadAboutInfo(modal);
    }
  }

  private openUsageOverlay(parsed: ParsedUsageCommand): void {
    const activeDomainId = this.domain.id;
    let currentOpts = {
      includeAll: parsed.includeAll,
      onlyUsed: parsed.onlyUsed,
    };
    let remoteAbort: AbortController | undefined;
    let localAbort: AbortController | undefined;
    let remoteGen = 0;
    let localGen = 0;

    const abortAll = (): void => {
      remoteAbort?.abort();
      remoteAbort = undefined;
      localAbort?.abort();
      localAbort = undefined;
    };

    const runLocalQuery = (forceRefresh = false): void => {
      localAbort?.abort();
      const ac = new AbortController();
      localAbort = ac;
      const gen = ++localGen;

      void this.app.usage
        .queryUsage({
          scope: 'local',
          includeAll: currentOpts.includeAll,
          onlyUsed: currentOpts.onlyUsed,
          forceRefresh,
          ...(parsed.days !== undefined ? { days: parsed.days } : {}),
          ...(parsed.sessionRef !== undefined ? { sessionRef: parsed.sessionRef } : {}),
          ...(parsed.taskRef !== undefined ? { taskRef: parsed.taskRef } : {}),
          ...(parsed.since !== undefined ? { since: parsed.since } : {}),
          ...(parsed.until !== undefined ? { until: parsed.until } : {}),
          ...(parsed.window !== undefined ? { window: parsed.window } : {}),
          ...(parsed.budgetUsd !== undefined ? { budgetUsd: parsed.budgetUsd } : {}),
          domainId: activeDomainId,
          signal: ac.signal,
        })
        .then((report) => {
          if (
            this.closed ||
            ac.signal.aborted ||
            gen !== localGen ||
            this.activeUsageOverlay !== overlay
          ) {
            return;
          }
          if (localAbort === ac) localAbort = undefined;
          if (report.localUsage) {
            overlay.setLocalUsage(report.localUsage);
          } else {
            overlay.setLocalError('No local token usage data returned.');
          }
          this.tui.requestRender();
        })
        .catch((err: unknown) => {
          if (
            this.closed ||
            ac.signal.aborted ||
            gen !== localGen ||
            this.activeUsageOverlay !== overlay ||
            isAbortError(err)
          ) {
            return;
          }
          if (localAbort === ac) localAbort = undefined;
          const msg = err instanceof Error ? err.message : String(err);
          overlay.setLocalError(msg);
          this.tui.requestRender();
        });
    };

    const runRemoteQuery = (forceRefresh: boolean): void => {
      remoteAbort?.abort();
      const ac = new AbortController();
      remoteAbort = ac;
      const gen = ++remoteGen;

      const effectiveScope =
        parsed.scope === 'local'
          ? currentOpts.includeAll
            ? 'all'
            : 'default'
          : parsed.scope === 'default' && currentOpts.includeAll
            ? 'all'
            : parsed.scope === 'all' && !currentOpts.includeAll
              ? 'default'
              : parsed.scope;

      void this.app.usage
        .queryUsage({
          ...parsed,
          scope: effectiveScope,
          includeAll: currentOpts.includeAll,
          onlyUsed: currentOpts.onlyUsed,
          forceRefresh,
          domainId: activeDomainId,
          signal: ac.signal,
        })
        .then((report) => {
          if (
            this.closed ||
            ac.signal.aborted ||
            gen !== remoteGen ||
            this.activeUsageOverlay !== overlay
          ) {
            return;
          }
          if (remoteAbort === ac) remoteAbort = undefined;
          overlay.setReport(report);
          this.tui.requestRender();
        })
        .catch((err: unknown) => {
          if (
            this.closed ||
            ac.signal.aborted ||
            gen !== remoteGen ||
            this.activeUsageOverlay !== overlay ||
            isAbortError(err)
          ) {
            return;
          }
          if (remoteAbort === ac) remoteAbort = undefined;
          const msg = err instanceof Error ? err.message : String(err);
          overlay.setError(msg);
          this.tui.requestRender();
        });
    };

    const overlay = new UsageOverlayComponent({
      initialScope: parsed.scope,
      ...(parsed.targetId !== undefined ? { initialTargetId: parsed.targetId } : {}),
      includeAll: parsed.includeAll,
      onlyUsed: parsed.onlyUsed,
      loading: parsed.scope !== 'local',
      localLoading: parsed.scope === 'local',
      onClose: () => {
        this.closeOverlay();
      },
      onChange: () => {
        this.tui.requestRender();
      },
      onRefresh: () => {
        runRemoteQuery(true);
      },
      onOptionsChange: (opts) => {
        currentOpts = { includeAll: opts.includeAll, onlyUsed: opts.onlyUsed };
        if (overlay.getActiveTab().kind === 'local') {
          runLocalQuery(true);
        } else {
          runRemoteQuery(false);
        }
      },
      onLoadLocal: () => {
        runLocalQuery(true);
      },
      onDispose: () => {
        abortAll();
      },
    });

    this.openOverlay(overlay, '92%', { maxHeightPct: 88, minWidth: 60 });
    this.activeUsageOverlay = overlay;

    if (parsed.scope === 'local') {
      runLocalQuery(parsed.forceRefresh);
    } else {
      runRemoteQuery(parsed.forceRefresh);
    }
  }

  private async handleReviewSlashCommand(rest: string): Promise<void> {
    const extracted = extractMutationScopeFlags(rest);
    const resolvedScope = resolveInteractiveMutationScope(
      this.app,
      extracted.scopeOpts,
      this.domain,
    );
    const parsed = parseReviewCommandArgs(extracted.rest);

    if (parsed.action === 'help') {
      this.feed.addNotice(
        'info',
        'Usage: $review',
        '  $review [uncommitted | branch | commit <sha> | range <from>..<to>] [--engine builtin|acp] [--agent <spec>] [--save]\n' +
          '  $review inspect [--cwd <path>]\n' +
          '  $review probe [--agent <spec>]\n' +
          '  $review prefs [show | engine <builtin|acp|clear> | save <on|off> | reset]',
      );
      this.refreshUi();
      return;
    }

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
        const res = this.app.review.resetScopedPreferences(resolvedScope.scopeOpts);
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Review preferences reset to defaults (engine=builtin, save=off). ${formatMutationScopeTag(res.scope)}`,
        );
        this.refreshUi();
        return;
      }
      if (parsed.subAction === 'set') {
        const res = this.app.review.updateScopedPreferences(
          {
            ...(parsed.defaultEngine !== undefined ? { defaultEngine: parsed.defaultEngine } : {}),
            ...(parsed.saveByDefault !== undefined ? { saveByDefault: parsed.saveByDefault } : {}),
          },
          resolvedScope.scopeOpts,
        );
        this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
        this.feed.addNotice(
          'ok',
          `Review prefs updated → engine=${res.preferences.defaultEngine ?? 'builtin (default)'} · save=${res.preferences.saveByDefault ? 'on' : 'off'} ${formatMutationScopeTag(res.scope)}`,
        );
        this.refreshUi();
        return;
      }
      const prefs =
        resolvedScope.scope.kind === 'domain'
          ? this.app.review.getEffectivePreferences(resolvedScope.scope.domain)
          : this.app.review.getPreferences();
      this.feed.addNotice(
        'info',
        `Review Preferences ${resolvedScope.scopeTag}`,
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

  private async sendMainTurn(
    userInput: string,
    turnOptions?: {
      readonly displayInput?: string;
      readonly digestHandoffIds?: readonly string[];
      readonly digestDisposition?: SessionHandoffDispositionInput;
      readonly taskRefs?: readonly FeedTaskRef[];
      readonly skillScanText?: string;
      readonly skipSkillDetection?: boolean;
      readonly autoSummary?: boolean;
      readonly disableAutoOffload?: boolean;
      readonly systemPromptOverride?: string;
    },
  ): Promise<void> {
    const shownInput = turnOptions?.displayInput ?? userInput;

    // Direct task-worker takeover stays synchronous on the task worker session
    if (this.attachedTask && this.activeWorkSession) {
      if (this.rejectIfAttachedTaskRunning('message')) {
        return;
      }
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
            : extractSkillMentionNames(skillText, new Set(knownSkills.map((s) => s.name)));
        const taskRefs =
          turnOptions?.taskRefs ??
          this.resolveReferencedSessionRefs(shownInput, {
            excludeCode: this.activeWorkSession.code,
          });

        this.feed.addUserMessage(
          shownInput,
          this.currentTrackMode(),
          atRes.references.map((r) => r.relPath),
          mentionedSkills,
          taskRefs,
        );
        feedItem = this.feed.startAssistantMessage(this.resolveActiveAgentLabel());
        if (!this.attachedTask.workerSessionId) {
          const latestTask = this.app.store.getSessionTaskById(this.attachedTask.id);
          if (latestTask) this.attachedTask = latestTask;
        }
        const taskKey = this.attachedTask.key ?? this.attachedTask.id;
        const onEvent = this.attachStreamToFeedItem(
          feedItem,
          taskKey,
          this.attachedTask.workerSessionId
            ? {
                contextSessionId: this.attachedTask.workerSessionId,
                workSessionId: this.activeWorkSession.id,
                taskId: this.attachedTask.id,
              }
            : {
                workSessionId: this.activeWorkSession.id,
                taskId: this.attachedTask.id,
              },
        );
        const onAskPermission = this.createPermissionPrompt(this.currentApprovalSourceMeta());

        const result = await this.app.sessionTasks.chatWithTaskWorker(
          this.activeWorkSession.id,
          taskKey,
          finalInput,
          {
            permissionMode: this.permissionMode,
            reasoningEffort: this.reasoningEffort,
            signal: ac.signal,
            onEvent,
            onAskPermission,
          },
        );
        if (this.attachedTask?.id === result.task.id) {
          this.attachedTask = result.task;
          if (result.task.workerSessionId) {
            this.activeFeedSessionId = result.task.workerSessionId;
          }
        }
        this.cachedSessionUsageForId = '';
        this.invalidateTokenUsageCaches(this.activeWorkSession.id);
        this.invalidateDurationCaches(this.activeWorkSession.id);
        if (!feedItem.text && result.reply.content) feedItem.text = result.reply.content;
        if (!feedItem.thinking && result.reply.thinking) feedItem.thinking = result.reply.thinking;
        if (result.reply.usage) {
          feedItem.usage = result.reply.usage;
          const replyNorm = normalizeUsageRecord(result.reply.usage);
          if (replyNorm.totalTokens > 0) feedItem.tokens = replyNorm.totalTokens;
        }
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
        if (this.attachedTask && !this.attachedTask.workerSessionId) {
          const refreshed = this.app.store.getSessionTaskById(this.attachedTask.id);
          if (refreshed) this.attachedTask = refreshed;
        }
        this.cachedSessionUsageForId = '';
        this.invalidateTokenUsageCaches(this.activeWorkSession?.id);
        this.invalidateDurationCaches(this.activeWorkSession?.id);
        this.setBusy(false, '', busyOutcome);
      }
      return;
    }

    // Single-active Main path routed through MainSessionRunner (workspace readonly + 4-layer anti-blocking guard)
    const targetCwd = this.mainSession.cwd;
    const atRes = await this.app.workspace.resolveAtReferences(targetCwd, userInput);
    for (const w of atRes.warnings) {
      this.feed.addNotice('warn', w);
    }
    let finalInput = atRes.augmentedInput;
    if (this.pendingShellContext) {
      finalInput = `${finalInput}\n\n${this.pendingShellContext}`;
      this.pendingShellContext = undefined;
    }

    const explicitDigestIds = turnOptions?.digestHandoffIds ?? [];
    const contextHandoffs: SessionHandoffView[] = [];
    let ambientDigestIds: string[] = [];
    if (explicitDigestIds.length === 0) {
      const allPending = this.getPendingHandoffs();
      const referencedCodes = new Set(
        findReferencedSessionCodes(
          userInput,
          allPending.map((h) => h.sessionCode),
        ).map((c) => c.toLowerCase()),
      );
      if (referencedCodes.size > 0) {
        for (const h of allPending) {
          if (referencedCodes.has(h.sessionCode.toLowerCase())) {
            contextHandoffs.push(h);
          }
        }
      } else {
        const unsummarized = this.app.handoffs.listUnsummarizedPending(this.domain.slug, 6);
        contextHandoffs.push(...unsummarized);
        ambientDigestIds = unsummarized.map((h) => h.id);
      }
    }
    const ambientContext = this.app.handoffs.buildAmbientPendingContext(contextHandoffs);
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

    const ipc = await this.ensureIpcServer().catch(() => undefined);
    if (this.closed || this.app.isClosed()) return;

    const skillScanSource = turnOptions?.skipSkillDetection
      ? ''
      : (turnOptions?.skillScanText ?? userInput);
    const knownSkills =
      !skillScanSource
        ? []
        : (this.workspaceSnapshot?.skills ??
          (skillScanSource.includes(SKILL_INVOKE_PREFIX)
            ? await this.app.workspace.listSkills(targetCwd)
            : []));
    const mentionedSkills = skillScanSource
      ? extractSkillMentionNames(
          skillScanSource,
          new Set(knownSkills.map((s) => s.name)),
        )
      : [];
    const attachedFiles = atRes.references.map((r) => r.relPath);
    const taskRefs: FeedTaskRef[] =
      turnOptions?.taskRefs && turnOptions.taskRefs.length > 0
        ? [...turnOptions.taskRefs]
        : contextHandoffs.length > 0 && ambientDigestIds.length === 0
          ? contextHandoffs.map((h) => ({ code: h.sessionCode, title: h.sessionTitle }))
          : [];
    const scenarioExplicitEffort = !this.bindingOverride
      ? this.resolveMainChatScenarioExplicitEffort()
      : undefined;
    const effectiveMainEffort: ReasoningEffort =
      this.bindingOverride?.reasoningEffort ??
      scenarioExplicitEffort ??
      (this.mainReasoningEffort === 'inherit' ? this.reasoningEffort : this.mainReasoningEffort);

    if (turnOptions?.autoSummary && this.autoSummaryYielded) {
      return;
    }

    const handle = this.app.mainRunner.dispatchTurn({
      domainSlug: this.domain.slug,
      sessionId: this.mainSession.id,
      cwd: targetCwd,
      input: effectiveInput,
      displayInput: shownInput,
      ...(mentionedSkills.length > 0 ? { activatedSkills: mentionedSkills } : {}),
      ...(attachedFiles.length > 0 ? { attachedFiles } : {}),
      ...(taskRefs.length > 0 ? { taskRefs } : {}),
      ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
      permissionMode: this.permissionMode,
      reasoningEffort: effectiveMainEffort,
      outputMode: this.outputMode,
      injectWorkspaceContext: this.injectWorkspaceContext,
      resolveLiveTurnOptions: () => {
        const liveScenarioEffort = !this.bindingOverride
          ? this.resolveMainChatScenarioExplicitEffort()
          : undefined;
        return {
          ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
          permissionMode: this.permissionMode,
          reasoningEffort:
            this.bindingOverride?.reasoningEffort ??
            liveScenarioEffort ??
            (this.mainReasoningEffort === 'inherit'
              ? this.reasoningEffort
              : this.mainReasoningEffort),
          outputMode: this.outputMode,
          injectWorkspaceContext: this.injectWorkspaceContext,
        };
      },
      ...(mergedSystemPromptOverride ? { systemPromptOverride: mergedSystemPromptOverride } : {}),
      ...(turnOptions?.disableAutoOffload ? { disableAutoOffload: true } : {}),
      processControl: this.buildProcessControlPort(),
      buildMainMcpBridge: this.buildMainMcpBridgeSync(ipc),
      buildWorkSessionMcpBridge: this.buildWorkSessionMcpBridgeSync(ipc),
      onAskPermission: this.createPermissionPrompt({
        sessionId: this.mainSession.id,
        sessionKind: 'main',
        sessionTitle: this.mainSession.title,
      }),
      onWorkSessionAskPermission: (ws) => this.createWorkSessionPermissionPrompt(ws),
    });

    if (!handle.queued && !this.activeWorkSession && !this.attachedTask) {
      const liveView = this.app.mainRunner.getLiveView(this.domain.id);
      if (liveView && !this.feed.hasAttachedLiveStream(liveView.stream)) {
        this.feed.attachBackgroundLiveView(
          {
            userInput: liveView.userInput,
            ...(liveView.activatedSkills ? { activatedSkills: liveView.activatedSkills } : {}),
            ...(liveView.attachedFiles ? { attachedFiles: liveView.attachedFiles } : {}),
            ...(liveView.taskRefs ? { taskRefs: liveView.taskRefs } : {}),
            startedAt: liveView.startedAt,
            stream: liveView.stream,
          },
          this.currentTrackMode(),
          {
            forceUserMessage: true,
            compactUserMessage: true,
            onUserMessageAdded: (item) =>
              this.scheduleMainUserMessageSummary(this.mainSession.id, item),
          },
        );
      }
    }

    this.syncWorkingIndicators();
    this.renderLiveTick();

    const finalizeDigest = (finished: Awaited<typeof handle.promise>) => {
      if (finished.outcome !== 'completed') return;
      if (explicitDigestIds.length > 0) {
        if (turnOptions?.autoSummary) {
          this.app.handoffs.markAutoSummarized(
            explicitDigestIds,
            {
              sessionId: this.mainSession.id,
              ...(finished.reply?.id ? { messageId: finished.reply.id } : {}),
            },
            this.domain.slug,
          );
        } else {
          this.app.handoffs.markDigested(
            explicitDigestIds,
            {
              sessionId: this.mainSession.id,
              ...(finished.reply?.id ? { messageId: finished.reply.id } : {}),
            },
            this.domain.slug,
            turnOptions?.digestDisposition ?? {
              kind: 'digest',
              label: '汇入主会话',
            },
          );
        }
        this.inboxDirty = true;
        this.refreshUi({ dirtySessions: false, dirtyInbox: true, dirtyCompletions: false });
      } else if (ambientDigestIds.length > 0) {
        this.app.handoffs.markDigested(
          ambientDigestIds,
          {
            sessionId: this.mainSession.id,
            ...(finished.reply?.id ? { messageId: finished.reply.id } : {}),
          },
          this.domain.slug,
          {
            kind: 'digest',
            label: '汇入主会话',
          },
        );
        this.inboxDirty = true;
        this.refreshUi({ dirtySessions: false, dirtyInbox: true, dirtyCompletions: false });
      }
    };

    if (handle.queued) {
      void handle.promise.then(finalizeDigest);
      return;
    }

    const finished = await handle.promise;
    finalizeDigest(finished);
  }

  private handleSlashCommand(trimmed: string): Promise<void> {
    return runWithConfigAuditContext({ source: 'tui' }, () => this.handleSlashCommandInner(trimmed));
  }

  private async handleSlashCommandInner(trimmed: string): Promise<void> {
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
        if (this.activeWorkSession && !this.attachedTask) {
          await this.dispatchWorkSessionInBackground(expanded.prompt, {
            sessionRef: this.activeWorkSession.id,
            autoCreated: false,
          });
        } else if (this.attachedTask && this.activeWorkSession) {
          await this.sendMainTurn(expanded.prompt);
        } else {
          await this.dispatchWorkSessionInBackground(expanded.prompt, {
            autoTitle: true,
            goal: expanded.prompt,
            autoCreated: false,
          });
        }
      } catch (err) {
        const isAbort =
          err instanceof Error &&
          (err.name === 'AbortError' || /\b(?:abort(?:ed)?|cancelled)\b/iu.test(err.message));
        if (!isAbort) {
          this.app.issueLog.recordRuntimeError({
            level: 'error',
            source: 'tui',
            code: 'TUI_COMMAND_FAILED',
            error: err,
            domainSlug: this.domain.slug,
            sessionId: this.currentSessionId(),
            ...(this.activeWorkSession
              ? {
                  workSessionId: this.activeWorkSession.id,
                  workSessionCode: this.activeWorkSession.code,
                }
              : {}),
            ...(this.attachedTask?.key ? { taskKey: this.attachedTask.key } : {}),
            metadata: { command: cmdName, rawCommand: redactSensitiveText(trimmed).slice(0, 120) },
          });
        }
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

        case 'setting':
        case 'settings':
          await this.handleSettingSlashCommand(rest);
          return;

        case 'audit': {
          const res = executeAuditDollarCommand(this.app, rest);
          if (res.mutated) {
            this.syncRuntimeStateFromApp();
          }
          this.feed.addNotice(res.ok ? 'info' : 'warn', res.title, res.body);
          this.refreshUi();
          return;
        }

        case 'main': {
          const res = applyMainSettingCommand(this.app, rest, {
            allowEffortAlias: true,
            activeDomain: this.domain,
          });
          if (res.kind === 'empty' || res.kind === 'show') {
            const prefs = res.prefs;
            const mainScenario = this.app.roles.getScenarioView('main_chat', this.domain);
            const mainBindingLabel = this.formatMainChatTargetLabel(
              mainScenario,
              prefs.mainBinding,
            );
            const lines = [
              `Session: ${this.mainSession.id} (single-active Main · workspace readonly)`,
              `Reasoning effort: ${prefs.mainReasoningEffort}`,
              `Default WorkSession style: ${prefs.defaultSessionStyle}`,
              `Dedicated Main agent: ${mainBindingLabel ?? '(inherit domain default)'}`,
              `Auto-offload budget: ${prefs.mainOffloadMaxReadonlySteps} readonly steps / ${Math.round(prefs.mainOffloadMaxElapsedMs / 1000)}s`,
            ];
            this.feed.addNotice(
              'info',
              `Main Session Configuration ${res.scopeTag}`,
              lines.join('\n'),
            );
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            return;
          }
          if (res.kind === 'think') {
            if (res.scope.kind === 'global' || res.scope.domain.id === this.domain.id) {
              this.mainReasoningEffort = res.effort;
              this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
            }
            this.feed.addNotice(
              'ok',
              `Main reasoning effort → ${res.effort} ${res.scopeTag}`,
              undefined,
              { dedupKey: 'pref:main-think' },
            );
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            return;
          }
          if (res.kind === 'style') {
            this.setDefaultSessionStyle(res.style, res.scopeOpts);
            return;
          }
          if (res.kind === 'agent_inherit') {
            if (res.scope.kind === 'domain' && res.scope.domain.id === this.domain.id) {
              this.domain = res.scope.domain;
            }
            this.feed.addNotice('ok', `Main agent → inherited domain default ${res.scopeTag}`);
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            return;
          }
          if (res.kind === 'agent_binding') {
            if (res.scope.kind === 'domain' && res.scope.domain.id === this.domain.id) {
              this.domain = res.scope.domain;
            }
            this.feed.addNotice('ok', `Main agent → ${res.bindingLabel} ${res.scopeTag}`);
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            return;
          }
          const usageMsg =
            res.usage === 'think'
              ? 'Usage: $main think <off|minimal|low|medium|high|xhigh|max|inherit> [--global | --domain <slug>]'
              : res.usage === 'style'
                ? 'Usage: $main style <sage|orchestrator> [--global | --domain <slug>]'
                : res.usage === 'agent'
                  ? 'Usage: $main agent <preset|harness:id[@model]|inherit> [--global | --domain <slug>]'
                  : 'Usage: $main [show | think <off|minimal|low|medium|high|xhigh|max|inherit> | style <sage|orchestrator> | agent <spec|inherit>] [--global | --domain <slug>]';
          this.feed.addNotice('warn', usageMsg);
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }

        case 'decision': {
          const res = await executeScopedDecisionSlashCommand(this.app, rest, {
            domain: this.domain,
            cwd: this.activeWorkSession?.cwd ?? this.mainSession.cwd,
          });
          if (res.scope.kind === 'domain' && res.scope.domain.id === this.domain.id) {
            this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          }
          this.feed.addNotice(
            res.ok ? (res.mutated ? 'ok' : 'info') : 'warn',
            res.title,
            res.body,
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }

        case 'board': {
          const lower = rest.toLowerCase();
          if (!lower) {
            this.openBoardOverlay();
            return;
          }
          if (lower === 'sessions' || lower === 'tasks' || lower === 'archive') {
            this.openBoardOverlay(lower);
            return;
          }
          this.feed.addNotice('warn', 'Usage: $board [sessions | tasks | archive]');
          this.refreshUi();
          return;
        }

        case 'sidebar': {
          const trimmed = rest.trim();
          const lower = trimmed.toLowerCase();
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
          if (lower === 'clear') {
            this.taskSidebar.clearSearch();
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            return;
          }
          const searchMatch = /^(?:search|find)(?:\s+(.*))?$/iu.exec(trimmed);
          if (searchMatch) {
            const initialQuery = (searchMatch[1] ?? '').trim();
            const termWidth = this.tui.terminal.columns || 120;
            if (!this.showTaskSidebar && termWidth >= MIN_SPLIT_WIDTH) {
              this.toggleTaskSidebar(true);
            }
            if (!this.workspaceLayout.isSplitActiveForWidth(termWidth)) {
              if (this.busy) {
                this.feed.addNotice(
                  'warn',
                  'Cannot switch session while a turn is running',
                  'Wait for completion or press Esc to cancel.',
                  { dedupKey: 'hint:busy-blocked', transient: true },
                );
                this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
                return;
              }
              this.openWorkSessionQuickPicker({
                ...(initialQuery ? { initialQuery } : {}),
              });
              return;
            }
            this.setSidebarFocused(true);
            this.taskSidebar.startSearch(initialQuery);
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            return;
          }
          this.feed.addNotice(
            'warn',
            'Usage: $sidebar [show | hide | toggle | focus | search [query] | clear]',
          );
          this.refreshUi();
          return;
        }

        case 'ship':
        case 'shape':
        case 'fix':
        case 'epic':
        case 'research':
        case 'quick': {
          const preset = cmdName as WorkSessionPreset;
          const spec = getWorkSessionLaunchPreset(preset);
          const parsed = parsePresetLaunchArgs(rest);
          if (!parsed) {
            this.feed.addNotice('warn', spec.usage, spec.description);
            this.refreshUi();
            return;
          }
          const explicitPresetTitle = hasExplicitPresetLaunchTitle(rest);
          await this.dispatchWorkSessionInBackground(parsed.prompt, {
            preset,
            ...(explicitPresetTitle
              ? { title: parsed.title, autoTitle: false }
              : { autoTitle: true }),
            goal: parsed.goal,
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
            'Shortcuts: Ctrl+J offload Main to bg · Ctrl+N inbox · Ctrl+X return Main · Ctrl+T toggle sidebar · Ctrl+R focus sessions · Ctrl+P plan · Ctrl+Y history · Ctrl+O expand · Shift+Tab preset · Esc cancel · $ cmd · / skill · @role/path · !cmd / !!cmd shell',
            '',
          ];
          for (const [group, entries] of grouped) {
            bodyLines.push(`[${group}]`);
            bodyLines.push(...entries.map((e) => `  ${e}`));
          }
          bodyLines.push('[WorkSession Context (active session shorthands)]');
          for (const c of SESSION_CONTEXT_SHORTHAND_COMMANDS) {
            bodyLines.push(
              `  ${COMMAND_INVOKE_PREFIX}${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''}  —  ${localizeSessionShorthandDescription(c)}`,
            );
          }
          bodyLines.push('', t('cmd.help.settingCompatNote'));
          this.feed.addNotice('info', t('tui.app.helpTitle'), bodyLines.join('\n'));
          this.refreshUi();
          return;
        }

        case 'worktree': {
          const extractedWt = extractMutationScopeFlags(rest);
          const resolvedWtScope = resolveInteractiveMutationScope(
            this.app,
            extractedWt.scopeOpts,
            this.domain,
          );
          const parsedWt = parseWorktreeSlashArgs(extractedWt.rest);
          if (parsedWt.action === 'usage') {
            this.feed.addNotice(
              'warn',
              parsedWt.error ??
                'Usage: $worktree [status [session] | list | create [session] [--base <ref>] | clean [session] [--keep-branch] [--force] | prune | on | off] [--global | --domain <slug>]',
            );
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'mode') {
            this.app.worktrees.setPreferenceEnabled(parsedWt.enabled, resolvedWtScope.scopeOpts);
            this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
            const effective = this.app.worktrees.isAutoWorktreeEnabled(
              resolvedWtScope.scope.kind === 'domain' ? resolvedWtScope.scope.domain : undefined,
            );
            const envOv = this.app.worktrees.getEnvOverride();
            this.feed.addNotice(
              'ok',
              `Default auto-worktree: ${parsedWt.enabled ? 'on' : 'off'}${envOv !== undefined ? ` (effective: ${effective ? 'on' : 'off'} via ORC_WORKTREE)` : ''} ${resolvedWtScope.scopeTag}`,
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
              `${res.message}${res.reconciledSessionCodes.length > 0 ? ` (reconciled: ${res.reconciledSessionCodes.join(', ')})` : ''}`,
            );
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'status') {
            const targetRef = parsedWt.sessionRef ?? this.activeWorkSession?.id;
            if (!targetRef) {
              const overview = await this.app.worktrees.listDomainWorktrees({
                domainSlug: this.domain.slug,
                cwd: this.currentCwd(),
              });
              this.feed.addNotice('info', 'Worktrees', formatDomainWorktreesReport(overview));
              this.refreshUi();
              return;
            }
            const target = this.app.workSessions.resolveWorkSessionOrThrow(targetRef, {
              domainSlug: this.domain.slug,
              archived: 'all',
            });
            const inspected = await this.app.worktrees.inspectSessionWorktree(target.id);
            if (this.activeWorkSession?.id === inspected.session.id) {
              this.activeWorkSession = inspected.session;
            }
            this.feed.addNotice(
              'info',
              `Worktree · ${inspected.session.code}`,
              formatWorktreeInspectionReport(inspected),
            );
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'create') {
            const targetRef = parsedWt.sessionRef ?? this.activeWorkSession?.id;
            if (!targetRef) {
              this.feed.addNotice(
                'warn',
                'Select an active work session or pass a code: $worktree create <sessionCode> [--base <ref>]',
              );
              this.refreshUi();
              return;
            }
            const target = this.app.workSessions.resolveWorkSessionOrThrow(targetRef, {
              domainSlug: this.domain.slug,
            });
            const res = await this.app.worktrees.ensureSessionWorktree(target.id, {
              useWorktree: true,
              recreateIfCleaned: true,
              ...(parsedWt.baseRef ? { baseRef: parsedWt.baseRef } : {}),
              ...(parsedWt.targetRepoCwd ? { targetRepoCwd: parsedWt.targetRepoCwd } : {}),
              ...(parsedWt.branchName ? { branchName: parsedWt.branchName } : {}),
            });
            if (this.activeWorkSession?.id === res.session.id) {
              this.activeWorkSession = res.session;
            }
            if (res.worktree && (res.status === 'created' || res.status === 'reused')) {
              this.feed.addNotice(
                'ok',
                `${res.status === 'created' ? 'Created' : 'Reused'} worktree for ${res.session.code}`,
                formatSessionWorktreeLine(res.worktree),
              );
            } else {
              this.feed.addNotice(
                'warn',
                `Worktree ${res.status} for ${res.session.code}`,
                res.reason,
              );
            }
            this.refreshUi();
            return;
          }
          if (parsedWt.action === 'clean') {
            const targetRef = parsedWt.sessionRef ?? this.activeWorkSession?.id;
            if (!targetRef) {
              this.feed.addNotice(
                'warn',
                'Select an active work session or pass a code: $worktree clean <sessionCode> [--keep-branch] [--force]',
              );
              this.refreshUi();
              return;
            }
            const target = this.app.workSessions.resolveWorkSessionOrThrow(targetRef, {
              domainSlug: this.domain.slug,
              archived: 'all',
            });
            const res = await this.app.worktrees.cleanupSessionWorktree(target.id, {
              deleteBranch: parsedWt.deleteBranch,
              force: parsedWt.force,
            });
            if (this.activeWorkSession?.id === res.session.id) {
              this.activeWorkSession = res.session;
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

        case 'kb': {
          await this.handleKbCommandInUi(rest);
          return;
        }

        case 'mcp': {
          await this.handleMcpCommandInUi(rest);
          return;
        }

        case 'hook': {
          await this.handleHookCommandInUi(rest);
          return;
        }

        case 'skill': {
          this.handleSkillCommandInUi(rest);
          return;
        }

        case 'wrap': {
          await this.handlePostCompletionCommandInUi(rest);
          return;
        }

        case 'delivery': {
          const res = applyDeliverySettingCommand(this.app, rest, this.domain);
          if (res.kind === 'show') {
            this.feed.addNotice(
              'info',
              `${t('delivery.current', { mode: res.deliveryMode })} ${res.scopeTag}`,
              t('delivery.usage'),
              { dedupKey: 'pref:delivery' },
            );
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            return;
          }
          if (res.kind === 'invalid') {
            this.feed.addNotice('warn', t('delivery.invalid', { raw: res.raw }), t('delivery.usage'));
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            return;
          }
          if (res.scope.kind === 'domain' && res.scope.domain.id === this.domain.id) {
            this.domain = res.scope.domain;
          }
          this.feed.addNotice(
            'ok',
            `${t('delivery.updated', { mode: res.deliveryMode })} ${res.scopeTag}`,
            res.deliveryMode === 'auto_local_confirm_remote'
              ? t('cmd.arg.deliveryAutoLocal')
              : t('cmd.arg.deliveryConfirmAll'),
            { dedupKey: 'pref:delivery' },
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }

        case 'think': {
          const extracted = extractMutationScopeFlags(rest);
          const resolvedScope = resolveInteractiveMutationScope(
            this.app,
            extracted.scopeOpts,
            this.domain,
          );
          if (!extracted.rest) {
            const scopeTag = this.cycleReasoningEffort(resolvedScope.scopeOpts);
            this.feed.addNotice(
              'ok',
              `Reasoning effort → ${this.reasoningEffort} ${scopeTag}`,
              undefined,
              { dedupKey: 'pref:effort' },
            );
            this.refreshUi();
            return;
          }
          if (!EFFORT_CYCLE.includes(extracted.rest as ReasoningEffort)) {
            this.feed.addNotice(
              'warn',
              'Usage: $think [off | minimal | low | medium | high | xhigh | max] [--global | --domain <slug>]',
            );
            this.refreshUi();
            return;
          }
          const nextEffort = extracted.rest as ReasoningEffort;
          const updated = this.app.updateScopedPreferences(
            {
              reasoningEffort: nextEffort,
              ...(!this.activeWorkSession && !this.attachedTask
                ? { mainReasoningEffort: nextEffort }
                : {}),
            },
            resolvedScope.scopeOpts,
          );
          if (updated.scope.kind === 'global' || updated.scope.domain.id === this.domain.id) {
            this.reasoningEffort = nextEffort;
            this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
            if (!this.activeWorkSession && !this.attachedTask) {
              this.mainReasoningEffort = this.reasoningEffort;
            } else if (this.activeWorkSession && !this.attachedTask) {
              this.sessionReasoningEffortOverrides.set(
                this.activeWorkSession.id,
                this.reasoningEffort,
              );
            }
            if (this.bindingOverride) {
              this.bindingOverride = {
                ...this.bindingOverride,
                reasoningEffort: this.reasoningEffort,
              };
            }
          }
          this.syncActivePresetState();
          this.feed.addNotice(
            'ok',
            `Reasoning effort → ${nextEffort} ${formatMutationScopeTag(updated.scope)}`,
            undefined,
            { dedupKey: 'pref:effort' },
          );
          this.refreshUi();
          return;
        }

        case 'permission':
        case 'perm': {
          const extracted = extractMutationScopeFlags(rest);
          const resolvedScope = resolveInteractiveMutationScope(
            this.app,
            extracted.scopeOpts,
            this.domain,
          );
          const permTokens = extracted.tokens;
          const permSub = (permTokens[0] ?? '').toLowerCase();
          if (permSub === 'guard') {
            const guardArg = (permTokens[1] ?? '').toLowerCase();
            const currentGuard = (
              resolvedScope.scope.kind === 'domain'
                ? this.app.getEffectiveUiPreferences(resolvedScope.scope.domain)
                : this.app.getUiPreferences()
            ).dangerGuard;
            if (guardArg === 'status' || guardArg === 'show') {
              this.feed.addNotice(
                'info',
                `Dangerous-action guard: ${currentGuard ? 'on' : 'off'} ${resolvedScope.scopeTag}`,
                'Use $permission guard on|off [--global | --domain <slug>] to toggle per-call confirmation for high-risk commands.',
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
              this.feed.addNotice(
                'warn',
                'Usage: $permission guard [on | off | status] [--global | --domain <slug>]',
              );
              this.refreshUi();
              return;
            }
            const updated = this.app.updateScopedPreferences(
              { dangerGuard: nextGuard },
              resolvedScope.scopeOpts,
            );
            if (updated.scope.kind === 'domain' && updated.scope.domain.id === this.domain.id) {
              this.domain = updated.scope.domain;
            }
            this.feed.addNotice(
              nextGuard ? 'ok' : 'warn',
              `Dangerous-action guard → ${nextGuard ? 'on' : 'off'} ${formatMutationScopeTag(updated.scope)}`,
              nextGuard
                ? 'High-risk commands require explicit per-call confirmation in ask & auto modes.'
                : 'High-risk confirmation guard disabled (normal permission mode rules still apply).',
              { dedupKey: 'pref:danger-guard' },
            );
            this.refreshUi();
            return;
          }

          let nextMode: PermissionMode;
          if (!extracted.rest) {
            const nextIdx = (PERM_CYCLE.indexOf(this.permissionMode) + 1) % PERM_CYCLE.length;
            nextMode = PERM_CYCLE[nextIdx]!;
          } else if (PERM_CYCLE.includes(permSub as PermissionMode) && permTokens.length === 1) {
            nextMode = permSub as PermissionMode;
          } else {
            this.feed.addNotice(
              'warn',
              'Usage: $permission [readonly | ask | auto | guard [on | off]] [--global | --domain <slug>]',
            );
            this.refreshUi();
            return;
          }
          const scopeTag = this.setPermissionMode(nextMode, resolvedScope.scopeOpts);
          this.feed.addNotice('ok', `Permission mode → ${nextMode} ${scopeTag}`, undefined, {
            dedupKey: 'pref:permission',
          });
          this.refreshUi();
          return;
        }

        case 'output': {
          const res = applyOutputSettingCommand(this.app, this.outputMode, rest, this.domain);
          if (res.kind === 'invalid') {
            this.feed.addNotice('warn', 'Usage: $output [standard | minimal] [--global | --domain <slug>]');
            this.refreshUi();
            return;
          }
          if (res.scope.kind === 'global' || res.scope.domain.id === this.domain.id) {
            this.outputMode = res.outputMode;
            this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
          }
          this.feed.addNotice(
            'ok',
            `Output mode → ${formatOutputModeDescription(res.outputMode)} ${res.scopeTag}`,
            undefined,
            { dedupKey: 'pref:output' },
          );
          this.refreshUi();
          return;
        }

        case 'lang': {
          const res = applyLanguageSettingCommand(
            this.app,
            rest,
            this.options.language,
            this.domain,
          );
          if (res.kind === 'show') {
            this.feed.addNotice(
              'info',
              `${formatLanguageStatus(res.info)} ${res.scopeTag}`,
              undefined,
              { dedupKey: 'pref:lang' },
            );
            this.refreshUi();
            return;
          }
          if (res.kind === 'invalid') {
            this.feed.addNotice('warn', t('lang.usage'));
            this.refreshUi();
            return;
          }
          if (res.scope.kind === 'domain' && res.scope.domain.id === this.domain.id) {
            this.domain = res.scope.domain;
          }
          this.launchDeck.invalidate();
          this.missionStrip.invalidate();
          this.taskSidebar.invalidate();
          this.statusLine.invalidate();
          this.composer.invalidate();
          this.feed.invalidate();
          this.feed.addNotice(
            'ok',
            `${t('lang.updated', {
              localeName: formatLocaleName(res.effectiveLocale, res.effectiveLocale),
              pref: res.preference,
            })} ${res.scopeTag}`,
            undefined,
            { dedupKey: 'pref:lang' },
          );
          this.refreshUi();
          return;
        }

        case 'context': {
          const extracted = extractMutationScopeFlags(rest);
          const resolvedScope = resolveInteractiveMutationScope(
            this.app,
            extracted.scopeOpts,
            this.domain,
          );
          if (extracted.rest === 'on' || extracted.rest === 'off') {
            const nextVal = extracted.rest === 'on';
            const updated = this.app.updateScopedPreferences(
              { injectWorkspaceContext: nextVal },
              resolvedScope.scopeOpts,
            );
            if (updated.scope.kind === 'global' || updated.scope.domain.id === this.domain.id) {
              this.injectWorkspaceContext = nextVal;
              this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
            }
            this.feed.addNotice(
              'ok',
              `Workspace context file auto-injection ${nextVal ? 'enabled' : 'disabled'}. ${formatMutationScopeTag(updated.scope)}`,
              undefined,
              { dedupKey: 'pref:context' },
            );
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

        case 'qp':
        case 'quick-prompt': {
          this.handleQuickPromptSlashCommand(rest);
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
          if (parts.length === 1 && isHelpFlagToken(name)) {
            this.feed.addNotice(
              'info',
              'Usage: $prompt [templateName [args...]]',
              'Expand a Markdown prompt template from .orc/prompts/<name>.md or ~/.orc/prompts/<name>.md.',
            );
            this.refreshUi();
            return;
          }
          const args = rest.slice(name.length).trim();
          const expanded = await this.app.workspace.expandPromptTemplate(
            this.currentCwd(),
            name,
            args,
          );
          this.feed.addNotice('info', `Expanded prompt template '${expanded.template.name}'`);
          if (this.activeWorkSession && !this.attachedTask) {
            await this.dispatchWorkSessionInBackground(expanded.prompt, {
              sessionRef: this.activeWorkSession.id,
              autoCreated: false,
            });
          } else if (this.attachedTask && this.activeWorkSession) {
            await this.sendMainTurn(expanded.prompt);
          } else {
            await this.dispatchWorkSessionInBackground(expanded.prompt, {
              autoTitle: true,
              goal: expanded.prompt,
              autoCreated: false,
            });
          }
          return;
        }

        case 'usage': {
          const parsed = parseUsageCommandArgs(rest);
          this.openUsageOverlay(parsed);
          return;
        }

        case 'doctor': {
          const parsed = parseDoctorCommandArgs(rest);
          if (parsed.kind === 'help') {
            this.feed.addNotice(
              'info',
              'Usage: $doctor',
              '  $doctor                                         Run environment & harness diagnostics\n' +
                '  $doctor evolve [--offline|--llm] [--out <file>] [focus]\n' +
                '  $doctor history [limit] | show [1|id]',
            );
            this.refreshUi();
            return;
          }
          if (parsed.kind === 'history') {
            const entries = this.app.diagnostics.listEvolutionReports(parsed.limit ?? 20);
            this.feed.addNotice(
              'info',
              `Doctor Self-Evolution Reports (${entries.length})`,
              formatEvolutionHistory(entries),
            );
            this.refreshUi();
            return;
          }
          if (parsed.kind === 'show') {
            const found = this.app.diagnostics.getEvolutionReport(parsed.target);
            if (!found) {
              this.feed.addNotice(
                'warn',
                `Doctor evolution report '${parsed.target}' not found. Run $doctor history to list saved reports.`,
              );
            } else {
              this.feed.addNotice(
                'info',
                `Doctor Evolution Report ${found.entry.id} (${found.entry.reportPath})`,
                found.markdown ?? '(Report file is missing on disk)',
              );
            }
            this.refreshUi();
            return;
          }
          if (parsed.kind === 'evolve') {
            await this.refreshWorkspaceAndDiagnostics();
            this.feed.addNotice(
              'info',
              `Running orc self-evolution exploration (${parsed.mode})…`,
              parsed.focus ? `Focus: ${parsed.focus}` : undefined,
            );
            this.refreshUi();
            const evo = await this.app.diagnostics.exploreSelfEvolution({
              domain: this.domain,
              cwd: this.currentCwd(),
              mode: parsed.mode,
              ...(parsed.focus ? { focus: parsed.focus } : {}),
              ...(parsed.outPath ? { outPath: parsed.outPath } : {}),
              ...(this.mainSession.binding ? { sessionBinding: this.mainSession.binding } : {}),
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              ...(this.workspaceSnapshot ? { workspace: this.workspaceSnapshot } : {}),
            });
            const preview =
              evo.markdown.length > 2400
                ? `${evo.markdown.slice(0, 2400)}\n…\n(Full report saved to ${evo.reportPath})`
                : evo.markdown;
            this.feed.addNotice(
              'ok',
              `Doctor self-evolution report saved -> ${evo.reportPath} (${evo.summary})`,
              preview,
            );
            this.refreshUi();
            return;
          }

          await this.refreshWorkspaceAndDiagnostics();
          const rep = this.diagnosticsReport;
          const logHint = rep?.logSummary
            ? `Log telemetry: ${rep.logSummary.totalIssues} issue(s), ${rep.logSummary.totalRuntimeErrors} runtime error(s) — run $doctor evolve to analyze and write an evolution report.`
            : undefined;
          if (!rep || rep.items.length === 0) {
            this.feed.addNotice(
              'ok',
              `All checks passed (ready ACP: ${rep?.readyAcpCount ?? 0}, providers: ${rep?.readyProviderCount ?? 0}).`,
              logHint,
            );
          } else {
            const hasErrors = rep.items.some((i) => i.severity === 'error');
            const body = [
              ...rep.items.map(
                (i) =>
                  `[${i.severity.toUpperCase()}] ${i.title}\n  ${i.detail}${i.fixHint ? `\n  Fix: ${i.fixHint}` : ''}`,
              ),
              ...(logHint ? ['', logHint] : []),
            ].join('\n');
            this.feed.addNotice(
              hasErrors ? 'err' : 'warn',
              `Diagnostics found ${rep.items.length} item(s)`,
              body,
            );
          }
          this.refreshUi();
          return;
        }

        case 'bug':
        case 'issue': {
          const parsed = parseIssueCommandArgs(rest);
          if (parsed.kind === 'help') {
            this.feed.addNotice(
              'info',
              'Usage: $issue',
              '  $issue [--category bug|unexpected|ux|performance|improvement] [--severity low|medium|high|critical] <description>\n' +
                '  $issue list [n] | show [1|id] | errors [n] | path',
            );
            this.refreshUi();
            return;
          }
          if (parsed.kind === 'overview') {
            const stats = this.app.issueLog.summarizeLogStats();
            const recent = this.app.issueLog.listIssues({ limit: 5 });
            const paths = this.app.issueLog.getLogPaths();
            const body = [
              formatIssuePathsReport(paths, stats),
              '',
              'Recent issues:',
              formatIssueList(recent),
              '',
              'Usage: $issue [--category bug|unexpected|ux|performance|improvement] [--severity low|medium|high|critical] <description>',
              '       $issue list [n] | $issue show [1|id] | $issue errors [n] | $issue path',
            ].join('\n');
            this.feed.addNotice('info', 'Issue & Runtime Error Log', body);
            this.refreshUi();
            return;
          }
          if (parsed.kind === 'path') {
            const paths = this.app.issueLog.getLogPaths();
            const stats = this.app.issueLog.summarizeLogStats();
            this.feed.addNotice('info', 'Issue & Runtime Log Paths', formatIssuePathsReport(paths, stats));
            this.refreshUi();
            return;
          }
          if (parsed.kind === 'list') {
            const issues = this.app.issueLog.listIssues({ limit: parsed.limit ?? 15 });
            this.feed.addNotice('info', `Recorded Issues (${issues.length})`, formatIssueList(issues));
            this.refreshUi();
            return;
          }
          if (parsed.kind === 'errors') {
            const errs = this.app.issueLog.listRuntimeErrors({ limit: parsed.limit ?? 20 });
            this.feed.addNotice(
              'info',
              `Recent Runtime Errors (${errs.length})`,
              formatRuntimeErrorList(errs),
            );
            this.refreshUi();
            return;
          }
          if (parsed.kind === 'show') {
            const found = this.app.issueLog.getIssue(parsed.target);
            if (!found) {
              this.feed.addNotice(
                'warn',
                `Issue '${parsed.target}' not found. Run $issue list to view recorded issues.`,
              );
            } else {
              this.feed.addNotice(
                'info',
                `Issue ${found.record.id} (${found.record.markdownPath})`,
                found.markdown ?? JSON.stringify(found.record, null, 2),
              );
            }
            this.refreshUi();
            return;
          }

          const viewMode = this.attachedTask
            ? 'task_worker'
            : this.activeWorkSession
              ? 'work_session'
              : 'main';
          const effectiveBinding = this.bindingOverride ?? this.mainSession.binding;
          const record = this.app.issueLog.recordIssue({
            description: parsed.description,
            ...(parsed.category ? { category: parsed.category } : {}),
            ...(parsed.severity ? { severity: parsed.severity } : {}),
            ...(parsed.expected ? { expected: parsed.expected } : {}),
            ...(parsed.actual ? { actual: parsed.actual } : {}),
            tags: parsed.tags,
            source: 'user',
            domain: this.domain,
            cwd: this.currentCwd(),
            viewMode,
            permissionMode: this.permissionMode,
            reasoningEffort: this.reasoningEffort,
            outputMode: this.outputMode,
            sessionId: this.activeWorkSession?.transcriptSessionId ?? this.mainSession.id,
            ...(this.activeWorkSession ? { workSession: this.activeWorkSession } : {}),
            ...(this.attachedTask?.key ? { taskKey: this.attachedTask.key } : {}),
            ...(effectiveBinding ? { binding: effectiveBinding } : {}),
          });
          this.feed.addNotice(
            'ok',
            `Saved issue ${record.id} -> ${record.markdownPath}`,
            `Category: ${record.category} · Severity: ${record.severity} · Context: ${record.contextSummary}\nLinked recent runtime errors: ${record.relatedErrorIds.length} · Tip: run $doctor evolve to analyze logs & generate evolution proposals.`,
          );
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

          if (sub === 'use') {
            const extracted = extractMutationScopeFromTokens(parts.slice(1));
            const targetId = extracted.tokens[0]?.trim();
            if (!targetId) {
              this.feed.addNotice('warn', 'Usage: $provider use <id> --global');
              this.refreshUi();
              return;
            }
            if (extracted.scopeOpts.domain !== undefined) {
              this.feed.addNotice(
                'err',
                "$provider use updates the global default LLM provider and cannot be combined with --domain. Pass --global to update the global default, or use '$model <id>' / '$role set main <spec>' for the active domain.",
              );
              this.refreshUi();
              return;
            }
            this.activateProviderInUi(targetId, {
              ...(extracted.scopeOpts.global === true ? { global: true } : {}),
            });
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
            const extracted = extractMutationScopeFromTokens(parts.slice(1));
            const wantsActivate = extracted.tokens.includes('--activate');
            const cleanTokens = extracted.tokens.filter(
              (tok) => tok !== '--activate' && tok !== '--no-activate',
            );
            const catalogId = cleanTokens[0]?.trim();
            if (!catalogId) {
              this.feed.addNotice('warn', 'Usage: $provider add <catalogId> [--global]');
              this.refreshUi();
              return;
            }
            if (extracted.scopeOpts.domain !== undefined) {
              this.feed.addNotice(
                'err',
                'Cannot combine $provider add with --domain. Pass --global to also activate globally, or omit --global to register without activating.',
              );
              this.refreshUi();
              return;
            }
            if (wantsActivate && extracted.scopeOpts.global !== true) {
              this.feed.addNotice(
                'err',
                "Refusing to activate the global default LLM provider without --global. Pass '$provider add <catalogId> --global' to activate globally, or omit --activate to only register.",
              );
              this.refreshUi();
              return;
            }
            const shouldActivate = extracted.scopeOpts.global === true;
            this.setBusy(true, `Loading ${catalogId} from models.dev`);
            try {
              await this.app.agents.ensureCatalogLoaded(true);
              const added = this.app.agents.addProviderFromCatalog(catalogId, {
                activate: shouldActivate,
              });
              if (shouldActivate) {
                this.bindingOverride = {
                  harnessKind: this.llmHarnessKind,
                  providerId: added.id,
                  model: added.defaultModel,
                  permissionMode: this.permissionMode,
                };
                this.bindingOverrideFromPreset = false;
                this.syncActivePresetState();
              }
              this.feed.addNotice(
                'ok',
                shouldActivate
                  ? `Added & activated '${added.id}' (${added.models.length} models, default ${added.defaultModel}) [scope: global]`
                  : `Added provider '${added.id}' (${added.models.length} models, default ${added.defaultModel})`,
                added.apiKeyEnv ? `Key env: ${added.apiKeyEnv}. Run $model all to pick a model.` : undefined,
              );
            } finally {
              this.setBusy(false);
            }
            await this.refreshWorkspaceAndDiagnostics();
            return;
          }

          if (sub === 'senv') {
            const extracted = extractMutationScopeFromTokens(parts.slice(1));
            if (extracted.scopeOpts.domain !== undefined) {
              this.feed.addNotice(
                'err',
                'Cannot combine $provider senv with --domain. Omit --domain to import providers, or pass --global to also activate the first imported provider globally.',
              );
              this.refreshUi();
              return;
            }
            const args = [...extracted.tokens];
            if (args.length === 0) {
              await this.openSenvImportPicker();
              return;
            }
            const shouldActivate = extracted.scopeOpts.global === true;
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
                activate: shouldActivate,
              });
              const active = shouldActivate ? res.synced[0] : undefined;
              if (active) {
                this.bindingOverride = {
                  harnessKind: this.llmHarnessKind,
                  providerId: active.id,
                  model: active.defaultModel,
                  permissionMode: this.permissionMode,
                };
                this.bindingOverrideFromPreset = false;
                this.syncActivePresetState();
              }
              const body = res.synced
                .map((p) => `  ✓ ${p.id.padEnd(18)} ${p.defaultModel} (${p.models.length} models) [${p.secretRef ?? '-'}]`)
                .join('\n');
              this.feed.addNotice(
                'ok',
                `Imported ${res.synced.length} provider(s) from senv${active ? ` · active → ${active.id} [scope: global]` : ''}`,
                `${body}\n\nRun $model all to pick a model for this domain${active ? '' : ', or $provider use <id> --global to change the global default'}.`,
              );
            } finally {
              this.setBusy(false);
            }
            await this.refreshWorkspaceAndDiagnostics();
            return;
          }

          this.feed.addNotice(
            'warn',
            'Usage: $provider [list | use <id> --global | catalog [q] | add <catalogId> [--global] | senv [alias|--all] [--global] | refresh | enable|disable|remove <id>]',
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
          const extracted = extractMutationScopeFlags(rest);
          if (extracted.scopeOpts.domain !== undefined) {
            this.feed.addNotice(
              'err',
              "$engine updates the global default LLM engine and cannot be combined with --domain. Pass --global to update the global default, or use '$role set main <spec>' for the active domain.",
            );
            this.refreshUi();
            return;
          }
          if (extracted.scopeOpts.global !== true) {
            this.feed.addNotice(
              'err',
              "Refusing to switch the global default LLM engine without --global (this affects all domains inheriting the global default). Pass '$engine [native|pi|acp] --global' to update the global default, or use '$role set main <spec>' for the active domain.",
            );
            this.refreshUi();
            return;
          }
          const targetEngine = extracted.rest.toLowerCase();
          if (!targetEngine) {
            const next: LlmHarnessKind = this.llmHarnessKind === 'native' ? 'pi' : 'native';
            this.llmHarnessKind = next;
            this.app.updateUiPreferences({ llmHarnessKind: next });
            this.app.agents.setDefaultHarnessKind(next);
            if (this.bindingOverride && this.bindingOverride.harnessKind !== 'acp') {
              this.bindingOverride = { ...this.bindingOverride, harnessKind: next };
            }
            this.syncActivePresetState();
            this.feed.addNotice('ok', `LLM engine switched → ${next} [scope: global]`, undefined, {
              dedupKey: 'pref:engine',
            });
            this.refreshUi();
            return;
          }
          if (targetEngine === 'native' || targetEngine === 'pi') {
            this.llmHarnessKind = targetEngine;
            this.app.updateUiPreferences({ llmHarnessKind: targetEngine });
            this.app.agents.setDefaultHarnessKind(targetEngine);
            if (this.bindingOverride && this.bindingOverride.harnessKind !== 'acp') {
              this.bindingOverride = { ...this.bindingOverride, harnessKind: targetEngine };
            }
            this.syncActivePresetState();
            this.feed.addNotice('ok', `LLM engine → ${targetEngine} [scope: global]`, undefined, {
              dedupKey: 'pref:engine',
            });
            this.refreshUi();
            return;
          }
          if (targetEngine === 'acp') {
            this.app.agents.setDefaultHarnessKind('acp');
            this.bindingOverride = undefined;
            this.bindingOverrideFromPreset = false;
            this.syncActivePresetState();
            this.feed.addNotice('ok', 'Default harness → acp [scope: global]', undefined, {
              dedupKey: 'pref:engine',
            });
            this.refreshUi();
            return;
          }
          this.feed.addNotice('warn', 'Usage: $engine [native | pi | acp] --global');
          this.refreshUi();
          return;
        }

        case 'model': {
          const extracted = extractMutationScopeFlags(rest);
          const modelArg = extracted.rest;
          if (!modelArg) {
            await this.openModelPicker();
            return;
          }
          if (isHelpFlagToken(modelArg)) {
            this.feed.addNotice(
              'info',
              'Usage: $model [all | refresh | <modelId> | <harness:id[@model]>] [--global | --domain <slug>]',
              'Switch the active model for the current domain (default) or global default (--global), or open the model picker.',
            );
            this.refreshUi();
            return;
          }
          if (modelArg.toLowerCase() === 'all') {
            await this.openModelPicker(undefined, { allProviders: true });
            return;
          }
          if (modelArg.toLowerCase() === 'refresh') {
            await this.openModelPicker(undefined, { forceRefresh: true });
            return;
          }
          const resolvedScope = resolveInteractiveMutationScope(
            this.app,
            extracted.scopeOpts,
            this.domain,
          );
          let nextBinding: AgentBinding;
          if (modelArg.includes(':')) {
            nextBinding = parseBindingSpec(modelArg, { permissionMode: this.permissionMode });
          } else {
            // Bare model id: update model on the currently active agent
            const active = this.resolveActiveBindingInfo();
            if (active.harnessKind === 'acp' && active.acpAgentId) {
              nextBinding = {
                harnessKind: 'acp',
                acpAgentId: active.acpAgentId,
                model: modelArg,
                permissionMode: this.permissionMode,
              };
            } else {
              const provId = active.providerId ?? this.app.agents.getActiveProviderId();
              if (!provId) {
                throw new Error('No active provider configured. Run $provider first.');
              }
              nextBinding = {
                harnessKind: this.llmHarnessKind,
                providerId: provId,
                model: modelArg,
                permissionMode: this.permissionMode,
              };
            }
          }
          if (resolvedScope.scope.kind === 'global') {
            if (nextBinding.providerId) {
              this.app.agents.useProvider(nextBinding.providerId);
              if (nextBinding.model && (nextBinding.harnessKind === 'native' || nextBinding.harnessKind === 'pi')) {
                this.app.agents.updateHarnixSettings(
                  nextBinding.harnessKind === 'pi'
                    ? { pi: { providerInstanceId: nextBinding.providerId, model: nextBinding.model } }
                    : { native: { providerInstanceId: nextBinding.providerId, model: nextBinding.model } },
                );
              }
            }
            this.bindingOverride = nextBinding;
            this.bindingOverrideFromPreset = false;
            this.syncActivePresetState();
          } else {
            this.app.updateScopedPreferences(
              { mainBinding: nextBinding },
              resolvedScope.scopeOpts,
            );
            if (resolvedScope.scope.domain.id === this.domain.id) {
              this.domain = this.app.domains.getById(this.domain.id) ?? this.domain;
              this.bindingOverride = nextBinding;
              this.bindingOverrideFromPreset = false;
              this.syncActivePresetState();
            }
          }
          this.feed.addNotice(
            'ok',
            `Active model → ${formatBinding(nextBinding)} ${resolvedScope.scopeTag}`,
            undefined,
            { dedupKey: 'pref:model' },
          );
          this.refreshUi();
          return;
        }

        case 'agent': {
          if (!rest) {
            await this.openAgentPicker();
            return;
          }
          const extracted = extractMutationScopeFlags(rest);
          const parts = extracted.tokens;
          const sub = (parts[0] ?? '').toLowerCase();
          if (parts.length === 1 && isHelpFlagToken(sub)) {
            this.feed.addNotice(
              'info',
              'Usage: $agent',
              '  $agent                                     Open agent picker\n' +
                '  $agent list | discover | probe [native|pi|acp]\n' +
                '  $agent <preset:<id>> [--global | --domain <slug>]\n' +
                '  $agent <native|pi|<harness:id[@model]>|<acpAgentId>> --global',
            );
            this.refreshUi();
            return;
          }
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
          const targetArg = extracted.rest;
          const explicitPresetId = parsePresetReference(targetArg);
          if (explicitPresetId !== undefined) {
            const preset = this.app.agents.getAgentPreset(explicitPresetId);
            if (!preset) {
              throw new Error(`Agent preset '${explicitPresetId}' not found. Run $preset list to inspect saved presets.`);
            }
            this.applyAgentPreset(preset, { scopeOpts: extracted.scopeOpts });
            return;
          }
          const savedPreset = !targetArg.includes(':')
            ? this.app.agents.getAgentPreset(targetArg)
            : undefined;
          if (savedPreset) {
            this.applyAgentPreset(savedPreset, { scopeOpts: extracted.scopeOpts });
            return;
          }
          if (extracted.scopeOpts.domain !== undefined) {
            this.feed.addNotice(
              'err',
              "$agent updates the global default agent and cannot be combined with --domain. Pass --global to update the global default, or use '$role set main <spec>' / '$model <id>' for the active domain.",
            );
            this.refreshUi();
            return;
          }
          if (extracted.scopeOpts.global !== true) {
            this.feed.addNotice(
              'err',
              "Refusing to switch the global default agent without --global (this affects all domains inheriting the global default). Pass '$agent <target> --global' to update the global default, or use '$role set main <spec>' / '$model <id>' for the active domain.",
            );
            this.refreshUi();
            return;
          }
          const lower = targetArg.toLowerCase();
          if (lower === 'native' || lower === 'pi') {
            await this.applyAgentSelection(`builtin:${lower}`, new Map(), undefined, { global: true });
            return;
          }
          if (targetArg.includes(':')) {
            this.bindingOverride = parseBindingSpec(targetArg, { permissionMode: this.permissionMode });
            this.bindingOverrideFromPreset = false;
            if (this.bindingOverride.providerId) {
              this.app.agents.useProvider(this.bindingOverride.providerId);
              if (
                this.bindingOverride.model &&
                (this.bindingOverride.harnessKind === 'native' || this.bindingOverride.harnessKind === 'pi')
              ) {
                this.app.agents.updateHarnixSettings(
                  this.bindingOverride.harnessKind === 'pi'
                    ? { pi: { providerInstanceId: this.bindingOverride.providerId, model: this.bindingOverride.model } }
                    : { native: { providerInstanceId: this.bindingOverride.providerId, model: this.bindingOverride.model } },
                );
              }
            }
            this.syncActivePresetState();
            this.feed.addNotice('ok', `Active agent → ${formatBinding(this.bindingOverride)} [scope: global]`, undefined, {
              dedupKey: 'pref:agent',
            });
            this.refreshUi();
            return;
          }
          // Convenience shorthand: `$agent opencode --global` -> connect local ACP agent directly
          const settings = this.app.agents.getHarnixSettings();
          if (!settings.acp.agents[targetArg] && this.discoveredAcpAgents.length === 0) {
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
          if (settings.acp.agents[targetArg]) {
            await this.applyAgentSelection(`acp:${targetArg}`, discMap, undefined, { global: true });
          } else if (discMap.has(targetArg) && discMap.get(targetArg)!.status !== 'not_found') {
            await this.applyAgentSelection(`connect:${targetArg}`, discMap, undefined, { global: true });
          } else {
            throw new Error(
              `Unknown agent '${targetArg}'. Use $agent to browse native, pi, and local ACP agents.`,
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
              domains.map((d) => {
                const bindingLabel = formatBinding(d.defaultBinding);
                const policySummary = formatDomainPolicySummary(d.policy);
                return {
                  id: d.slug,
                  group: d.isActive ? 'ACTIVE' : 'DOMAIN',
                  label: d.slug,
                  ...(d.name && d.name !== d.slug ? { subtitle: d.name } : {}),
                  meta: bindingLabel,
                  detail: `${d.slug} (${d.name}) · ${bindingLabel} · ${policySummary}`,
                  value: d.slug,
                };
              }),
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
          const sub = (parts[0] ?? '').toLowerCase();
          if (sub === 'list') {
            const lines = this.app.domains
              .list()
              .map(
                (d) =>
                  `${d.isActive ? '●' : '○'} ${d.slug.padEnd(12)} ${d.name.padEnd(14)} ${formatBinding(d.defaultBinding)}  [${formatDomainPolicySummary(d.policy)}]  ${d.defaultCwd ?? '-'}`,
              );
            this.feed.addNotice('info', 'Domains', lines.join('\n'));
          } else if (sub === 'show') {
            const target = this.app.domains.resolve(parts[1] || this.domain.slug);
            const linkedCounts = this.app.domains.getLinkedCounts(target.slug);
            const effectivePolicy = this.app.domains.resolveEffectivePolicy(target);
            this.feed.addNotice(
              'info',
              `Domain · ${target.slug}`,
              formatDomainDetailLines(target, effectivePolicy, linkedCounts).join('\n'),
            );
          } else if (sub === 'use' && parts[1]) {
            this.selectEntity({ kind: 'domain', id: parts[1] });
            return;
          } else if (sub === 'new' && parts[1]) {
            const slug = parts[1];
            const name = parts.slice(2).join(' ') || slug;
            const created = this.app.domains.create({ slug, name });
            this.feed.addNotice('ok', `Created domain '${created.slug}' (${created.name})`);
          } else if (sub === 'rename' || sub === 'mv') {
            const parsed = parseDomainRenameSlashArgs(parts.slice(1));
            if (!parsed.oldSlug || !parsed.newSlug) {
              this.feed.addNotice('warn', t('cli.domain.usage'));
            } else {
              const res = this.app.domains.rename(parsed.oldSlug, parsed.newSlug, {
                ...(parsed.name ? { name: parsed.name } : {}),
              });
              if (res.domain.id === this.domain.id) {
                this.domain = res.domain;
                this.applyEffectiveDomainPolicy(this.domain);
                void this.refreshWorkspaceAndDiagnostics();
              }
              this.feed.addNotice(
                'ok',
                t('cli.domain.renamed', {
                  oldSlug: res.oldSlug,
                  newSlug: res.newSlug,
                  name: res.domain.name,
                }),
              );
            }
          } else if (sub === 'config' || sub === 'policy') {
            const subArgs = rest.slice(parts[0]!.length).trim();
            const res = executeDomainConfigSlashCommand(this.app, subArgs, this.domain.slug);
            if (res.kind === 'updated' && res.domain && res.domain.slug === this.domain.slug) {
              this.domain = res.domain;
              this.applyEffectiveDomainPolicy(this.domain);
              void this.refreshWorkspaceAndDiagnostics();
            }
            this.feed.addNotice(res.kind === 'updated' ? 'ok' : 'info', res.title, res.body);
          } else if (sub === 'delete' || sub === 'rm' || sub === 'remove') {
            const parsed = parseDomainDeleteSlashArgs(parts.slice(1));
            if (!parsed.slug) {
              this.feed.addNotice('warn', t('cli.domain.usage'));
            } else {
              const res = this.app.domains.delete(parsed.slug, {
                ...(parsed.reassignTo ? { reassignTo: parsed.reassignTo } : {}),
                ...(parsed.force ? { force: true } : {}),
              });
              const msg = res.reassignedToSlug
                ? t('cli.domain.deletedReassigned', {
                    slug: res.deletedSlug,
                    workSessions: res.reassignedWorkSessions,
                    sessions: res.reassignedSessions,
                    target: res.reassignedToSlug,
                  })
                : t('cli.domain.deleted', { slug: res.deletedSlug });
              this.feed.addNotice('ok', msg);
            }
          } else {
            this.feed.addNotice('warn', t('cli.domain.usage'));
          }
          this.refreshUi();
          return;
        }

        case 'new': {
          this.saveCurrentFeedSnapshot();
          this.activeWorkSession = undefined;
          this.attachedTask = undefined;
          this.mainSession = this.app.chat.createMainSession({
            domainSlug: this.domain.slug,
            ...(rest ? { title: rest } : {}),
            ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
            ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
          });
          this.activeFeedSessionId = this.currentSessionId();
          this.feed.clear();
          this.feed.addNotice('ok', `Started fresh Main session ${this.mainSession.id}`);
          this.workspaceLayout.resetScrollFloor();
          this.tui.requestRender(true);
          this.refreshUi();
          return;
        }

        case 'session': {
          if (!rest) {
            this.openWorkSessionQuickPicker();
            return;
          }
          if (rest === 'list' || rest.startsWith('list ')) {
            const listFlags = rest.slice(4).trim().toLowerCase();
            const archivedFilter: SessionArchiveFilter = listFlags.includes('--archived')
              ? 'only'
              : listFlags.includes('--all') || listFlags.includes('--include-archived')
                ? 'all'
                : 'exclude';
            const sessions = this.app.workSessions.listWorkSessions(this.domain.slug, false, {
              archived: archivedFilter,
            });
            const sessionTokMap = this.app.workSessions.getWorkSessionsTokenUsageMap(
              sessions.map((s) => s.id),
            );
            const body =
              sessions.length > 0
                ? sessions
                    .map((s) => {
                      const tok = sessionTokMap.get(s.id);
                      const tokStr =
                        tok && tok.totalTokens > 0
                          ? `  [${formatTokenUsageCompact(tok, { ultraCompact: true })}]`
                          : '';
                      return `${this.activeWorkSession?.id === s.id ? '●' : s.archivedAt ? '📦' : '○'} ${(s.autoCreated ? `${s.code}*` : s.code).padEnd(7)} [${s.policy.style === 'sage' ? 'SG' : 'OR'}] ${s.status.padEnd(10)} ${formatWorkSessionPolicyCompact(s.policy).padEnd(20)} ${s.activePlanVersion ? `v${s.activePlanVersion}` : '-'.padEnd(2)}  ${s.title}${tokStr}${s.archivedAt ? `  (archived ${formatRelativeTime(s.archivedAt)})` : ''}`;
                    })
                    .join('\n')
                : archivedFilter === 'only'
                  ? '(no archived work sessions in this domain)'
                  : '(no work sessions in this domain)';
            const listHeading =
              archivedFilter === 'only'
                ? `Archived WorkSessions in '${this.domain.slug}'`
                : archivedFilter === 'all'
                  ? `All WorkSessions in '${this.domain.slug}'`
                  : `WorkSessions in '${this.domain.slug}'`;
            this.feed.addNotice('info', listHeading, body);
          } else if (rest === 'archives' || rest === 'archived') {
            this.openBoardOverlay('archive');
            return;
          } else if (rest === 'archive' || rest.startsWith('archive ')) {
            const arg = rest.slice(7).trim();
            if (!arg) {
              if (this.activeWorkSession) {
                this.requestArchiveSessionInUi(this.activeWorkSession.code);
              } else {
                this.openWorkSessionQuickPicker({
                  title: `Archive WorkSession (${this.domain.slug})`,
                  onSelect: (code) => this.requestArchiveSessionInUi(code),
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
            const exactTarget = this.app.store.getWorkSessionByRef(firstTok);
            if (exactTarget) {
              this.requestArchiveSessionInUi(exactTarget.code, {
                ...(tail ? { reason: tail } : {}),
              });
              return;
            }
            this.resolveWorkSessionForTuiAction(arg, {
              pickerTitle: `Archive WorkSession (${this.domain.slug})`,
              onResolved: (s) => this.requestArchiveSessionInUi(s.code),
            });
            return;
          } else if (rest === 'unarchive' || rest.startsWith('unarchive ')) {
            const targetQuery = rest.slice(9).trim();
            if (!targetQuery) {
              const archived = this.app.workSessions.listArchivedWorkSessions(this.domain.slug);
              if (archived.length === 0) {
                this.feed.addNotice('info', `No archived work sessions in '${this.domain.slug}'.`);
                this.refreshUi();
                return;
              }
              this.openWorkSessionQuickPicker({
                title: `Unarchive WorkSession (${this.domain.slug})`,
                sessions: archived,
                onSelect: (code) => this.unarchiveSessionInUi(code),
              });
              return;
            }
            this.resolveWorkSessionForTuiAction(targetQuery, {
              pickerTitle: `Unarchive WorkSession (${this.domain.slug})`,
              archived: 'only',
              onResolved: (s) => this.unarchiveSessionInUi(s.code),
            });
            return;
          } else if (rest === 'exit') {
            this.returnToMainSession();
            return;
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
              this.feed.addNotice('info', 'No pending session handoffs to acknowledge.');
            } else {
              this.dismissHandoffsInUi(targets);
            }
          } else if (rest === 'reply' || rest.startsWith('reply ')) {
            const body = rest.slice(5).trim();
            if (!body) {
              this.feed.addNotice('warn', 'Usage: $session reply <code|query> [::] <follow-up prompt>');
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
                this.feed.addNotice('warn', 'Usage: $session reply <code|query> <follow-up prompt>');
                this.refreshUi();
                return;
              }
              targetQuery = body.slice(0, sp).trim();
              followUpPrompt = body.slice(sp + 1).trim();
            }
            if (!targetQuery || !followUpPrompt) {
              this.feed.addNotice('warn', 'Usage: $session reply <code|query> [::] <follow-up prompt>');
              this.refreshUi();
              return;
            }
            this.resolveWorkSessionForTuiAction(targetQuery, {
              pickerTitle: `Reply to WorkSession (${this.domain.slug})`,
              onResolved: (s) => {
                void this.replyToWorkSessionInBackground(s.code, followUpPrompt);
              },
            });
            return;
          } else if (rest === 'wrapup' || rest.startsWith('wrapup ')) {
            const wrapArg = rest.slice(6).trim();
            const showForSession = (target: WorkSession) => {
              const record = this.app.store.getSessionWrapup(target.id);
              if (!record) {
                this.feed.addNotice(
                  'info',
                  `No wrap-up recorded for ${target.code} (${target.title}).`,
                );
              } else {
                this.feed.addNotice(
                  'info',
                  `Wrap-up · ${target.code}`,
                  formatSessionWrapupDetail(target, record),
                );
              }
              this.refreshUi();
            };
            const clearForSession = (target: WorkSession) => {
              const deleted = this.app.store.deleteSessionWrapup(target.id);
              this.feed.addNotice(
                deleted ? 'ok' : 'info',
                deleted
                  ? `Cleared wrap-up record for ${target.code} (${target.title}).`
                  : `No wrap-up record to clear for ${target.code}.`,
              );
              this.refreshUi();
            };

            if (!wrapArg) {
              if (this.activeWorkSession) {
                showForSession(this.activeWorkSession);
              } else {
                const recent = this.app.store.listDomainSessionWrapups(this.domain.id, {
                  limit: 15,
                });
                this.feed.addNotice(
                  'info',
                  `Session Wrap-ups in '${this.domain.slug}'`,
                  formatDomainWrapupsList(recent),
                );
                this.refreshUi();
              }
              return;
            }
            if (wrapArg.toLowerCase() === 'clear') {
              if (!this.activeWorkSession) {
                this.feed.addNotice(
                  'warn',
                  'Usage: $session wrapup <code|query> clear (or select an active session first).',
                );
                this.refreshUi();
                return;
              }
              clearForSession(this.activeWorkSession);
              return;
            }
            const clearSuffixMatch = /^(.+?)\s+clear$/iu.exec(wrapArg);
            if (clearSuffixMatch?.[1]) {
              const targetQuery = clearSuffixMatch[1].trim();
              this.resolveWorkSessionForTuiAction(targetQuery, {
                pickerTitle: `Clear Wrap-up (${this.domain.slug})`,
                archived: 'all',
                onResolved: (s) => clearForSession(s),
              });
              return;
            }
            this.resolveWorkSessionForTuiAction(wrapArg, {
              pickerTitle: `Inspect Wrap-up (${this.domain.slug})`,
              archived: 'all',
              onResolved: (s) => showForSession(s),
            });
            return;
          } else if (rest === 'show' || rest.startsWith('show ')) {
            const targetQuery = rest.slice(4).trim();
            if (targetQuery) {
              this.resolveWorkSessionForTuiAction(targetQuery, {
                pickerTitle: `Inspect WorkSession (${this.domain.slug})`,
                archived: 'all',
                onResolved: (s) => {
                  this.showSessionOverviewInUi(s.id);
                  this.refreshUi();
                },
              });
              return;
            }
            if (!this.activeWorkSession) {
              this.feed.addNotice(
                'warn',
                'No active work session selected. Pass a code/query or use $session use.',
              );
            } else {
              this.showSessionOverviewInUi(this.activeWorkSession.id);
            }
          } else if (rest === 'history' || rest.startsWith('history ')) {
            const targetQuery = rest.slice(7).trim();
            if (targetQuery) {
              this.resolveWorkSessionForTuiAction(targetQuery, {
                pickerTitle: `Session History (${this.domain.slug})`,
                archived: 'all',
                onResolved: (s) => {
                  this.openHandoffHistoryOverlay(s.id);
                },
              });
              return;
            }
            this.openHandoffHistoryOverlay();
            return;
          } else if (rest.startsWith('policy ')) {
            if (!this.activeWorkSession) {
              this.feed.addNotice('warn', 'No active work session selected.');
            } else {
              const { patch, reason } = parseWorkSessionPolicyArguments(rest.slice(7));
              this.activeWorkSession = this.app.workSessions.updateWorkSessionPolicy(
                this.activeWorkSession.id,
                patch,
                { ...(reason ? { reason } : {}), actor: 'user' },
              );
              this.feed.addNotice(
                'ok',
                `Updated ${this.activeWorkSession.code} policy → ${formatWorkSessionPolicyCompact(this.activeWorkSession.policy)}`,
              );
            }
          } else if (rest.startsWith('status ') || rest.startsWith('transition ')) {
            if (!this.activeWorkSession) {
              this.feed.addNotice('warn', 'No active work session selected.');
            } else {
              const body = rest.replace(/^(?:status|transition)\s+/u, '').trim();
              const sp = body.indexOf(' ');
              const targetRaw = sp >= 0 ? body.slice(0, sp) : body;
              const reason = sp >= 0 ? body.slice(sp + 1).trim() : undefined;
              const res = this.app.workSessions.transitionWorkSession(
                this.activeWorkSession.id,
                parseWorkSessionStatusStrict(targetRaw),
                { ...(reason ? { reason } : {}), actor: 'user' },
              );
              this.activeWorkSession = res.session;
              this.feed.addNotice(
                'ok',
                `WorkSession ${this.activeWorkSession.code} → ${this.activeWorkSession.status}`,
              );
            }
          } else if (rest === 'complete' || rest.startsWith('complete ')) {
            const rawArg = rest.slice(8).trim();
            if (!rawArg) {
              if (!this.activeWorkSession) {
                this.openWorkSessionQuickPicker({
                  title: `Complete WorkSession (${this.domain.slug})`,
                  onSelect: (code) => this.completeSessionInUi(code, undefined, { keepFocus: true }),
                });
                return;
              }
              this.completeSessionInUi(this.activeWorkSession.code);
              return;
            }
            const sepIdx = rawArg.indexOf('::');
            const headPart = (sepIdx >= 0 ? rawArg.slice(0, sepIdx) : rawArg).trim();
            const sepSummary = sepIdx >= 0 ? rawArg.slice(sepIdx + 2).trim() || undefined : undefined;
            const firstSp = headPart.indexOf(' ');
            const firstTok = firstSp >= 0 ? headPart.slice(0, firstSp) : headPart;
            const restAfterFirst = firstSp >= 0 ? headPart.slice(firstSp + 1).trim() || undefined : undefined;
            const exactTarget = this.app.store.getWorkSessionByRef(firstTok);
            if (exactTarget) {
              this.completeSessionInUi(exactTarget.code, sepSummary ?? restAfterFirst, {
                keepFocus: this.activeWorkSession?.id !== exactTarget.id,
              });
              return;
            }
            if (sepIdx >= 0 && headPart) {
              this.resolveWorkSessionForTuiAction(headPart, {
                pickerTitle: `Complete WorkSession (${this.domain.slug})`,
                onResolved: (s) =>
                  this.completeSessionInUi(s.code, sepSummary, {
                    keepFocus: this.activeWorkSession?.id !== s.id,
                  }),
              });
              return;
            }
            if (this.activeWorkSession) {
              this.completeSessionInUi(this.activeWorkSession.code, rawArg);
              return;
            }
            this.resolveWorkSessionForTuiAction(rawArg, {
              pickerTitle: `Complete WorkSession (${this.domain.slug})`,
              onResolved: (s) => this.completeSessionInUi(s.code, undefined, { keepFocus: true }),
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
              if (this.activeWorkSession) {
                void this.resumeSessionInUi(this.activeWorkSession.code, resumeOpts);
              } else {
                this.openWorkSessionQuickPicker({
                  title: `Resume WorkSession (${this.domain.slug})`,
                  sessions: this.app.workSessions.listWorkSessions(this.domain.slug, false, {
                    archived: 'all',
                  }),
                  onSelect: (code) => void this.resumeSessionInUi(code, resumeOpts),
                });
              }
              return;
            }
            this.resolveWorkSessionForTuiAction(head, {
              pickerTitle: `Resume WorkSession (${this.domain.slug})`,
              archived: 'all',
              onResolved: (s) => void this.resumeSessionInUi(s.code, resumeOpts),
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
                this.activeWorkSession
              ) {
                concurrency = Math.max(1, Number.parseInt(tok, 10));
              } else {
                queryTokens.push(tok);
              }
            }
            const targetQuery = queryTokens.join(' ').trim();
            if (!targetQuery) {
              if (this.activeWorkSession) {
                await this.runSessionTasksInUi(this.activeWorkSession, {
                  bg: runInBg,
                  concurrency,
                });
              } else {
                this.openWorkSessionQuickPicker({
                  title: `Run WorkSession (${this.domain.slug})`,
                  onSelect: (code) => {
                    const target = this.app.workSessions.getWorkSession(code);
                    void this.runSessionTasksInUi(target, { bg: runInBg, concurrency });
                  },
                });
              }
              return;
            }
            const resolved = this.app.workSessions.resolveWorkSessionQuery(targetQuery, {
              domainSlug: this.domain.slug,
            });
            if (resolved.kind === 'exact' || resolved.kind === 'unique') {
              await this.runSessionTasksInUi(resolved.session, { bg: runInBg, concurrency });
              return;
            }
            if (resolved.kind === 'ambiguous') {
              this.openWorkSessionQuickPicker({
                title: `Run WorkSession (${this.domain.slug})`,
                initialQuery: targetQuery,
                onSelect: (code) => {
                  const target = this.app.workSessions.getWorkSession(code);
                  void this.runSessionTasksInUi(target, { bg: runInBg, concurrency });
                },
              });
              return;
            }
            this.feed.addNotice(
              'warn',
              `No work session matching '${targetQuery}' in domain '${this.domain.slug}'.`,
              'Use $session list or $session use to browse work sessions.',
            );
            this.refreshUi();
            return;
          } else if (rest === 'pause' || rest.startsWith('pause ')) {
            const arg = rest.slice(5).trim();
            if (!arg) {
              if (!this.activeWorkSession) {
                this.openWorkSessionQuickPicker({
                  title: `Pause WorkSession (${this.domain.slug})`,
                  onSelect: (code) => this.pauseSessionInUi(code),
                });
                return;
              }
              this.pauseSessionInUi(this.activeWorkSession.code);
              return;
            }
            const sp = arg.indexOf(' ');
            const firstTok = sp >= 0 ? arg.slice(0, sp) : arg;
            const tail = sp >= 0 ? arg.slice(sp + 1).trim() : undefined;
            const exactTarget = this.app.store.getWorkSessionByRef(firstTok);
            if (exactTarget) {
              this.pauseSessionInUi(exactTarget.code, tail || undefined);
              return;
            }
            if (this.activeWorkSession) {
              this.pauseSessionInUi(this.activeWorkSession.code, arg);
              return;
            }
            this.resolveWorkSessionForTuiAction(arg, {
              pickerTitle: `Pause WorkSession (${this.domain.slug})`,
              onResolved: (s) => this.pauseSessionInUi(s.code),
            });
            return;
          } else if (/^(?:rm|delete|del|abort|prune|clean)(?:\s+.*)?$/iu.test(rest)) {
            this.feed.addNotice(
              'warn',
              '为防误删，仅支持在归档页面删除工作会话',
              '请先执行 $session archive [编号] 归档，再通过 $board archive 或 $session archives 在归档页按 x 确认删除。',
            );
            this.refreshUi();
            return;
          } else if (rest === 'cancel' || rest.startsWith('cancel ')) {
            const arg = rest.slice(6).trim();
            if (!arg) {
              if (this.activeWorkSession) {
                this.cancelSessionInUi(this.activeWorkSession.code);
              } else {
                this.openWorkSessionQuickPicker({
                  title: `Cancel WorkSession (${this.domain.slug})`,
                  onSelect: (code) => this.cancelSessionInUi(code),
                });
              }
              return;
            }
            const sp = arg.indexOf(' ');
            const firstTok = sp >= 0 ? arg.slice(0, sp) : arg;
            const tail = sp >= 0 ? arg.slice(sp + 1).trim() : undefined;
            const exactTarget = this.app.store.getWorkSessionByRef(firstTok);
            if (exactTarget) {
              this.cancelSessionInUi(exactTarget.code, tail || undefined);
              return;
            }
            this.resolveWorkSessionForTuiAction(arg, {
              pickerTitle: `Cancel WorkSession (${this.domain.slug})`,
              onResolved: (s) => this.cancelSessionInUi(s.code),
            });
            return;
          } else if (rest === 'rename' || rest.startsWith('rename ')) {
            const body = rest.slice(6).trim();
            if (!body) {
              this.feed.addNotice('warn', 'Usage: $session rename [code] <new title>');
            } else {
              const sp = body.indexOf(' ');
              const firstTok = sp >= 0 ? body.slice(0, sp) : body;
              const restTitle = sp >= 0 ? body.slice(sp + 1).trim() : '';
              const exactTarget = restTitle ? this.app.store.getWorkSessionByRef(firstTok) : undefined;
              const targetSession = exactTarget ?? this.activeWorkSession;
              const nextTitle = exactTarget ? restTitle : body;
              if (!targetSession) {
                this.feed.addNotice(
                  'warn',
                  'No active work session selected. Usage: $session rename <code> <new title>',
                );
              } else {
                const renamed = this.app.workSessions.renameWorkSession(targetSession.id, nextTitle);
                if (this.activeWorkSession?.id === renamed.id) {
                  this.activeWorkSession = renamed;
                }
                this.feed.addNotice('ok', `Renamed ${renamed.code} → ${renamed.title}`);
              }
            }
          } else if (rest === 'use' || rest.startsWith('use ')) {
            const query = rest.slice(3).trim();
            if (!query) {
              this.openWorkSessionQuickPicker();
              return;
            }
            this.resolveWorkSessionForTuiAction(query, {
              pickerTitle: `Switch WorkSession (${this.domain.slug})`,
              onResolved: (s) => this.switchToSessionFromSidebar(s.code),
            });
            return;
          } else if (rest.startsWith('new ')) {
            let body = rest.slice(4).trim();
            let preset: WorkSessionPreset | undefined;
            let style: SessionStyle | undefined;
            let useWorktree: boolean | undefined;
            let baseRef: string | undefined;
            while (true) {
              const presetFlagMatch = /^--preset\s+(\S+)\s+/u.exec(body);
              if (presetFlagMatch?.[1]) {
                preset = parseWorkSessionPresetStrict(presetFlagMatch[1]);
                body = body.slice(presetFlagMatch[0].length).trim();
                continue;
              }
              const styleFlagMatch = /^--style\s+(\S+)\s+/u.exec(body);
              if (styleFlagMatch?.[1]) {
                style = parseSessionStyleStrict(styleFlagMatch[1]);
                body = body.slice(styleFlagMatch[0].length).trim();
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
            const explicitTitle =
              sepIdx >= 0 ? sanitizeInlineText(rawTitle).slice(0, 80).trim() : '';
            const goal = (sepIdx >= 0 ? body.slice(sepIdx + 2) : body).trim();
            this.activeWorkSession = this.app.workSessions.createWorkSession({
              domainSlug: this.domain.slug,
              ...(explicitTitle
                ? { title: explicitTitle, autoTitle: false }
                : { autoTitle: true }),
              goal,
              ...(preset ? { preset } : {}),
              style: style ?? this.defaultSessionStyle,
              ...(useWorktree !== undefined ? { useWorktree } : {}),
              permissionMode: this.permissionMode,
              ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
              ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
            });
            if (useWorktree === true) {
              const wtRes = await this.app.worktrees
                .ensureSessionWorktree(this.activeWorkSession.id, {
                  useWorktree: true,
                  ...(baseRef ? { baseRef } : {}),
                })
                .catch(() => undefined);
              if (wtRes?.session) {
                this.activeWorkSession = wtRes.session;
              }
            }
            this.attachedTask = undefined;
            this.loadActiveSessionHistory();
            const wtLine = formatSessionWorktreeLine(this.activeWorkSession.worktree);
            this.feed.addNotice(
              'ok',
              `Created work session ${this.activeWorkSession.code} [${formatWorkSessionPolicyCompact(this.activeWorkSession.policy)}]: ${this.activeWorkSession.title}`,
              `${wtLine ? `Worktree: ${wtLine}\n` : ''}Converse naturally, run $plan, or manage tasks via $task (Ctrl+X returns to Main).`,
            );
          } else {
            this.feed.addNotice(
              'warn',
              'Usage: $session [list [--archived|--all] | show [query] | use [query] | exit | new [--preset ...] <title> [:: <goal>] | run [query] [--bg] | pause [code|reason] | resume [query] [:: <note>] | reply <code|query> [::] <prompt> | complete [code|query] [summary] | ack [code|all] | inbox | digest [code|all] | archive [query] | unarchive [query] | archives | cancel [query] | rename [code] <title> | policy <...> | status <next>]',
            );
          }
          this.refreshUi();
          return;
        }

        case 'task': {
          const scope = this.currentTaskScope();
          const parts = rest ? rest.split(/\s+/u) : [];
          const sub = parts[0]?.toLowerCase() ?? 'list';
          const arg = parts.slice(1).join(' ').trim();

          if (sub === 'list' || sub === 'ls') {
            const snap = this.app.sessionTasks.getTree(scope.scopeType, scope.scopeId);
            const wsTokByTaskId =
              scope.scopeType === 'work_session'
                ? this.resolveWorkSessionTokenUsage(scope.scopeId, undefined, true, snap.roots)
                    .taskTokenUsageById
                : undefined;
            const lines: string[] = [];
            const walk = (nodes: readonly SessionTaskTreeNode[]) => {
              for (const n of nodes) {
                const indent = '  '.repeat(n.depth);
                const keyStr = n.key ? `[${n.key}] ` : '';
                const depStr = n.dependsOn.length > 0 ? ` ←${n.dependsOn.join(',')}` : '';
                const bindStr =
                  n.binding || n.workerSessionId || n.roleId
                    ? ` (${formatBinding(n.binding)})`
                    : '';
                const tok = wsTokByTaskId?.get(n.id);
                const tokStr =
                  tok && tok.totalTokens > 0 ? ` · ${formatTokenUsageCompact(tok)}` : '';
                lines.push(
                  `${indent}${n.status.padEnd(11)} ${keyStr}${n.title}${depStr}${bindStr}${tokStr}`,
                );
                walk(n.children);
              }
            };
            walk(snap.roots);
            const body =
              lines.length > 0
                ? lines.join('\n')
                : `(no tasks in ${scope.label} — use $task add <title> or $split)`;
            this.feed.addNotice('info', `Tasks (${scope.label})`, body);
            this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
            return;
          }

          if (sub === 'add' || sub === 'new') {
            await this.handleManualSubtaskCreateInUi(arg, {
              defaultRun: false,
              commandLabel: `$task ${sub}`,
            });
            return;
          }

          if (sub === 'start') {
            await this.handleManualSubtaskCreateInUi(arg, {
              defaultRun: true,
              commandLabel: '$task start',
            });
            return;
          }

          if (sub === 'done') {
            const key = parts[1];
            const summary = parts.slice(2).join(' ').trim() || undefined;
            if (!key) {
              this.feed.addNotice('warn', 'Usage: $task done <key> [summary]');
              this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
              return;
            }
            if (this.activeWorkSession) {
              const done = this.app.sessionTasks.completeTask(
                this.activeWorkSession.id,
                key,
                summary,
              );
              this.feed.addNotice('ok', `Marked task ${done.key ?? done.id} done.`);
            } else {
              const done = this.app.sessionTasks.upsertTask(scope.scopeType, scope.scopeId, {
                key,
                status: 'done',
                ...(summary ? { summary } : {}),
              });
              this.feed.addNotice('ok', `Marked task ${done.key ?? done.id} done.`);
            }
            this.refreshUi();
            return;
          }

          if (sub === 'rm' || sub === 'delete' || sub === 'remove') {
            const key = parts[1];
            if (!key) {
              this.feed.addNotice('warn', 'Usage: $task rm <key>');
              this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
              return;
            }
            const removed = this.app.sessionTasks.removeTask(scope.scopeType, scope.scopeId, key);
            this.feed.addNotice(
              removed ? 'ok' : 'warn',
              removed ? `Removed task ${key}` : `Task '${key}' not found in ${scope.label}`,
            );
            this.refreshUi();
            return;
          }

          if (sub === 'insert') {
            if (!this.activeWorkSession || !arg) {
              this.feed.addNotice(
                'warn',
                'Usage (inside WorkSession): $task insert [--after T1] [--before T2] <title>',
              );
              this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
              return;
            }
            const tokens = arg.split(/\s+/u);
            const afterKeys: string[] = [];
            const beforeKeys: string[] = [];
            const titleParts: string[] = [];
            for (let i = 0; i < tokens.length; i += 1) {
              const tok = tokens[i]!;
              if (tok === '--after' && tokens[i + 1]) {
                afterKeys.push(...tokens[++i]!.split(',').map((s) => s.trim()).filter(Boolean));
              } else if (tok === '--before' && tokens[i + 1]) {
                beforeKeys.push(...tokens[++i]!.split(',').map((s) => s.trim()).filter(Boolean));
              } else {
                titleParts.push(tok);
              }
            }
            const title = titleParts.join(' ').trim();
            if (!title) {
              this.feed.addNotice('warn', 'Missing task title for $task insert.');
              this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
              return;
            }
            const inserted = this.app.sessionTasks.insertDynamicTask(this.activeWorkSession.id, {
              title,
              ...(afterKeys.length > 0 ? { afterTaskKeys: afterKeys } : {}),
              ...(beforeKeys.length > 0 ? { beforeTaskKeys: beforeKeys } : {}),
            });
            this.feed.addNotice(
              'ok',
              `Inserted dynamic task [${inserted.task.key}]: ${inserted.task.title}${inserted.rewiredTasks.length > 0 ? ` (rewired: ${inserted.rewiredTasks.map((r) => r.key).join(', ')})` : ''}`,
            );
            this.refreshUi();
            return;
          }

          if (sub === 'skip') {
            const key = parts[1];
            const reason = parts.slice(2).join(' ').trim() || undefined;
            if (!this.activeWorkSession || !key) {
              this.feed.addNotice('warn', 'Usage (inside WorkSession): $task skip <key> [reason]');
              this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
              return;
            }
            const res = this.app.sessionTasks.skipTask(this.activeWorkSession.id, key, reason);
            this.feed.addNotice('ok', `Skipped task ${res.task.key ?? res.task.id}.`);
            this.refreshUi();
            return;
          }

          if (sub === 'wave') {
            if (!this.activeWorkSession) {
              this.feed.addNotice('warn', 'Enter a WorkSession first to run a task wave.');
              this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
              return;
            }
            const wave = await this.app.sessionTasks.runTaskWave(this.activeWorkSession.id, {
              mode: 'next_wave',
              permissionMode: this.permissionMode,
              reasoningEffort: this.reasoningEffort,
            });
            const lines =
              wave.executed.length > 0
                ? wave.executed.map(
                    (e) =>
                      `- [${e.key ?? e.id}] ${e.status}: ${e.summary ?? e.error ?? e.title}`,
                  )
                : ['(No runnable tasks in current wave)'];
            this.feed.addNotice(
              wave.failedKeys.length > 0 ? 'warn' : 'ok',
              `Wave finished (${wave.executed.length} run, ${wave.remainingCount} remaining)`,
              lines.join('\n'),
            );
            this.refreshUi();
            return;
          }

          if (sub === 'assign') {
            await this.handleSlashCommand(arg ? `$assign ${arg}` : '$assign');
            return;
          }

          if (sub === 'run') {
            if (!this.activeWorkSession) {
              this.feed.addNotice(
                'warn',
                '运行子任务仅支持在非主会话（WorkSession）中使用',
                '请先进入一个工作会话（$session use / Ctrl+R）。',
              );
              this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
              return;
            }
            const parsedRun = parseTaskRunArgs(arg);
            if (parsedRun.taskRef) {
              const found = this.app.sessionTasks
                .listTasks(this.activeWorkSession.id)
                .find(
                  (t) =>
                    t.id === parsedRun.taskRef ||
                    t.key?.toLowerCase() === parsedRun.taskRef!.toLowerCase(),
                );
              if (!found) {
                this.feed.addNotice(
                  'err',
                  `Task '${parsedRun.taskRef}' not found in ${this.activeWorkSession.code}`,
                );
                this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
                return;
              }
              await this.runSingleTaskInUi(this.activeWorkSession, found, { bg: parsedRun.bg });
              return;
            }
            await this.runSessionTasksInUi(this.activeWorkSession, {
              bg: parsedRun.bg,
              concurrency: parsedRun.concurrency,
            });
            return;
          }

          if (sub === 'retry') {
            await this.handleSlashCommand(arg ? `$retry ${arg}` : '$retry');
            return;
          }

          if (sub === 'attach') {
            await this.handleSlashCommand(arg ? `$attach ${arg}` : '$attach');
            return;
          }

          this.feed.addNotice(
            'warn',
            'Usage: $task [list | add [--run|--bg] [--role <r>] [--after <keys>] <title> [:: <objective>] | start [--bg] <title> | run [<key>] [--bg] [concurrency] | insert | skip | wave | done <key> [summary] | assign <key> <spec> | retry <key> | attach <key> | rm <key>]',
          );
          this.refreshUi({ dirtySessions: false, dirtyInbox: false, dirtyCompletions: false });
          return;
        }

        case 'subtask': {
          await this.handleManualSubtaskCreateInUi(rest, {
            defaultRun: true,
            commandLabel: '$subtask',
          });
          return;
        }

        case 'plan': {
          if (rest === 'show') {
            this.openPlanViewer();
            return;
          }
          if (!this.activeWorkSession) {
            this.feed.addNotice('warn', 'Select or create a work session first ($session new or $epic).');
            this.refreshUi();
            return;
          }
          const feedItem = this.feed.startAssistantMessage(`planner · ${this.resolveActiveAgentLabel()}`);
          const ac = new AbortController();
          this.activeAbort = ac;
          const startedAt = Date.now();
          let busyOutcome: BusyOutcome = 'completed';
          this.setBusy(true, `Planning ${this.activeWorkSession.code}`);
          try {
            const res = await this.app.workSessions.generatePlan(this.activeWorkSession.id, {
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              onEvent: this.attachStreamToFeedItem(feedItem, undefined, {
                contextSessionId: this.activeWorkSession.transcriptSessionId,
              }),
              onAskPermission: this.createPermissionPrompt(this.currentApprovalSourceMeta()),
            });
            this.activeWorkSession = res.session;
            if (!feedItem.text && res.plan.markdown) {
              feedItem.text = res.plan.markdown;
            }
            feedItem.durationMs = Date.now() - startedAt;
            feedItem.warnings.push(...res.warnings);
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
            if (ac.signal.aborted) busyOutcome = 'cancelled';
            this.feed.addNotice(
              'ok',
              `Plan v${res.plan.version} ready for ${this.activeWorkSession.code}`,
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
          if (!this.activeWorkSession) {
            this.feed.addNotice('warn', 'Select a work session first.');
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
          this.setBusy(true, `Revising plan for ${this.activeWorkSession.code}`);
          try {
            const res = await this.app.workSessions.revisePlan(this.activeWorkSession.id, rest, {
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              onEvent: this.attachStreamToFeedItem(feedItem, undefined, {
                contextSessionId: this.activeWorkSession.transcriptSessionId,
              }),
              onAskPermission: this.createPermissionPrompt(this.currentApprovalSourceMeta()),
            });
            this.activeWorkSession = res.session;
            if (!feedItem.text && res.plan.markdown) {
              feedItem.text = res.plan.markdown;
            }
            feedItem.durationMs = Date.now() - startedAt;
            feedItem.warnings.push(...res.warnings);
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
            if (ac.signal.aborted) busyOutcome = 'cancelled';
            this.feed.addNotice(
              'ok',
              `Plan v${res.plan.version} revised for ${this.activeWorkSession.code}`,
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
          if (!this.activeWorkSession) {
            this.feed.addNotice('warn', 'Select a work session first.');
            this.refreshUi();
            return;
          }
          const noRun = /(?:^|\s)--no-run(?:\s|$)/u.test(rest);
          const note = rest.replace(/(?:^|\s)--no-run(?=\s|$)/gu, ' ').trim();
          this.approvePlanAndContinueInUi(this.activeWorkSession.id, {
            ...(note ? { note } : {}),
            ...(noRun ? { noRun: true } : {}),
            source: 'reply',
          });
          return;
        }

        case 'split': {
          if (!this.activeWorkSession) {
            this.feed.addNotice('warn', 'Select a work session first.');
            this.refreshUi();
            return;
          }
          const ac = new AbortController();
          this.activeAbort = ac;
          let busyOutcome: BusyOutcome = 'completed';
          this.setBusy(true, `Splitting ${this.activeWorkSession.code} into DAG`);
          try {
            const res = await this.app.sessionTasks.splitSessionWithAgent(
              this.activeWorkSession.id,
              {
                ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
                reasoningEffort: this.reasoningEffort,
                signal: ac.signal,
              },
            );
            if (ac.signal.aborted) busyOutcome = 'cancelled';
            const summary = res.tasks
              .map(
                (t) =>
                  `${t.key ?? t.id}  ${t.title}  ${t.dependsOn.length ? `←${t.dependsOn.join(',')}` : ''}  (${formatBinding(t.binding)})`,
              )
              .join('\n');
            this.feed.addNotice(
              'ok',
              `Split ${this.activeWorkSession.code} into ${res.tasks.length} task(s)`,
              `${summary}\n\nUse $assign to customize per-task agent+model, then $run.`,
            );
          } catch (err) {
            busyOutcome = ac.signal.aborted ? 'cancelled' : 'error';
            throw err;
          } finally {
            this.setBusy(false, '', busyOutcome);
          }
          return;
        }

        case 'assign': {
          if (!this.activeWorkSession) {
            this.feed.addNotice('warn', 'Select a work session first.');
            this.refreshUi();
            return;
          }
          if (!rest) {
            this.openSessionTaskPicker('Pick Task to Assign Worker', (taskKey) => {
              void this.openAgentPicker(taskKey);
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
            const updated = this.app.sessionTasks.assignTaskRole(
              this.activeWorkSession.id,
              key,
              parsedRole,
            );
            const roleView = this.app.roles.getRoleView(parsedRole, this.domain);
            this.feed.addNotice(
              'ok',
              `Assigned ${updated.key ?? updated.id} → role:${parsedRole} (${roleView.effectiveLabel})`,
            );
            this.refreshUi();
            return;
          }
          const nextBinding =
            spec.toLowerCase() === 'inherit'
              ? null
              : this.app.agents.resolveBindingOrPresetSpec(spec, { domain: this.domain }).binding;
          const updated = this.app.sessionTasks.assignTaskWorker(
            this.activeWorkSession.id,
            key,
            nextBinding,
            ...(spec.toLowerCase() === 'inherit' ? [{ roleId: null }] : []),
          );
          this.feed.addNotice(
            'ok',
            `Assigned ${updated.key ?? updated.id} → ${formatBinding(updated.binding)}`,
          );
          this.refreshUi();
          return;
        }

        case 'run': {
          if (!this.activeWorkSession) {
            this.feed.addNotice('warn', 'Select a work session first.');
            this.refreshUi();
            return;
          }
          const parsedRun = parseTaskRunArgs(rest);
          if (parsedRun.taskRef) {
            const found = this.app.sessionTasks
              .listTasks(this.activeWorkSession.id)
              .find(
                (t) =>
                  t.id === parsedRun.taskRef ||
                  t.key?.toLowerCase() === parsedRun.taskRef!.toLowerCase(),
              );
            if (!found) {
              this.feed.addNotice(
                'err',
                `Task '${parsedRun.taskRef}' not found in ${this.activeWorkSession.code}`,
              );
              this.refreshUi();
              return;
            }
            await this.runSingleTaskInUi(this.activeWorkSession, found, { bg: parsedRun.bg });
            return;
          }
          await this.runSessionTasksInUi(this.activeWorkSession, {
            bg: parsedRun.bg,
            concurrency: parsedRun.concurrency,
          });
          return;
        }

        case 'attach': {
          if (!this.activeWorkSession) {
            this.feed.addNotice('warn', 'Select a work session first.');
            this.refreshUi();
            return;
          }
          if (!rest) {
            this.openSessionTaskPicker('Attach to Task Worker Session', (taskKey) => {
              this.selectEntity({ kind: 'task', id: taskKey });
            });
            return;
          }
          const task = this.app.store.getSessionTaskByKey(
            'work_session',
            this.activeWorkSession.id,
            rest,
          );
          if (!task) {
            this.feed.addNotice('err', `Task '${rest}' not found in ${this.activeWorkSession.code}`);
            this.refreshUi();
            return;
          }
          this.selectEntity({ kind: 'task', id: task.key ?? task.id });
          return;
        }

        case 'back': {
          if (this.attachedTask) {
            this.attachedTask = undefined;
            this.loadActiveSessionHistory();
            this.refreshUi();
          } else if (this.activeWorkSession) {
            this.returnToMainSession();
          } else {
            this.refreshUi();
          }
          return;
        }

        case 'done': {
          if (!this.activeWorkSession || !this.attachedTask) {
            this.feed.addNotice('warn', 'Use $done while attached to a task worker ($attach <key>).');
            this.refreshUi();
            return;
          }
          if (this.rejectIfAttachedTaskRunning('done')) {
            return;
          }
          const summary = rest || 'Completed interactively via $attach.';
          const completed = this.app.sessionTasks.completeTask(
            this.activeWorkSession.id,
            this.attachedTask.key ?? this.attachedTask.id,
            summary,
          );
          this.attachedTask = undefined;
          this.loadActiveSessionHistory();
          this.feed.addNotice(
            'ok',
            `Marked ${completed.key ?? completed.id} done. Returned to ${this.activeWorkSession.code}.`,
          );
          this.refreshUi();
          return;
        }

        case 'retry': {
          if (!this.activeWorkSession) {
            this.feed.addNotice('warn', 'Select a work session first.');
            this.refreshUi();
            return;
          }
          const parts = rest.split(/\s+/u);
          const key = parts[0];
          const newSpec = parts[1];
          if (!key) {
            this.feed.addNotice('warn', 'Usage: $retry <task-key> [kind:id[@model]]');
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
            const res = await this.app.sessionTasks.retryTask(this.activeWorkSession.id, key, {
              ...(newSpec ? { newBinding: parseBindingSpec(newSpec) } : {}),
              permissionMode: this.permissionMode,
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              callbacks: {
                onTaskEvent: (_t, ev) => this.attachStreamToFeedItem(feedItem, key)(ev),
                onAskPermission: this.createPermissionPrompt(this.currentApprovalSourceMeta()),
              },
            });
            feedItem.durationMs = Date.now() - startedAt;
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
            if (ac.signal.aborted) busyOutcome = 'cancelled';
            this.feed.addNotice('ok', `✓ [${res.task.key ?? res.task.id}] retry completed`);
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
          if (!this.activeWorkSession) {
            this.feed.addNotice('warn', 'Select a work session first.');
            this.refreshUi();
            return;
          }
          const logs = this.app.sessionTasks.getLogs(
            this.activeWorkSession.id,
            rest || undefined,
          );
          const body =
            logs.runs.length > 0
              ? logs.runs
                  .map(
                    (run) =>
                      `${run.id}  ${run.status.padEnd(10)} ${run.agentRef}${run.model ? `@${run.model}` : ''}  ${run.startedAt.slice(0, 19)}`,
                  )
                  .join('\n')
              : '(no runs recorded yet)';
          this.feed.addNotice('info', `Run Logs (${this.activeWorkSession.code})`, body);
          this.refreshUi();
          return;
        }

        default: {
          const activeAcpCommands = this.getNonSkillAcpCommands();
          if (isSessionContextShorthandCommand(cmdName)) {
            if (this.activeWorkSession) {
              this.handleCurrentSessionShorthand(cmdName, rest);
              return;
            }
            const matchedAcpOutside = activeAcpCommands.find(
              (c) => c.name.replace(/^\/+/u, '').toLowerCase() === cmdName,
            );
            if (matchedAcpOutside) {
              const acpName = matchedAcpOutside.name.replace(/^\/+/u, '');
              const forwarded = rest ? `/${acpName} ${rest}` : `/${acpName}`;
              await this.sendMainTurn(forwarded);
              return;
            }
            this.feed.addNotice(
              'warn',
              `Command '${COMMAND_INVOKE_PREFIX}${cmdName}' requires an active work session context`,
              `Enter a work session first ($session use / Ctrl+R) or use '$session ${cmdName}' with a code.`,
            );
            this.refreshUi();
            return;
          }
          const matchedAcpCmd = activeAcpCommands.find(
            (c) => c.name.replace(/^\/+/u, '').toLowerCase() === cmdName,
          );
          if (matchedAcpCmd) {
            const acpName = matchedAcpCmd.name.replace(/^\/+/u, '');
            const forwarded = rest ? `/${acpName} ${rest}` : `/${acpName}`;
            await this.sendMainTurn(forwarded);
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
      const isAbort =
        err instanceof Error &&
        (err.name === 'AbortError' || /\b(?:abort(?:ed)?|cancelled)\b/iu.test(err.message));
      if (!isAbort) {
        this.app.issueLog.recordRuntimeError({
          level: 'error',
          source: 'tui',
          code: 'TUI_COMMAND_FAILED',
          error: err,
          domainSlug: this.domain.slug,
          sessionId: this.currentSessionId(),
          ...(this.activeWorkSession
            ? {
                workSessionId: this.activeWorkSession.id,
                workSessionCode: this.activeWorkSession.code,
              }
            : {}),
          ...(this.attachedTask?.key ? { taskKey: this.attachedTask.key } : {}),
          metadata: { command: cmdName, rawCommand: redactSensitiveText(trimmed).slice(0, 120) },
        });
      }
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private handleCurrentSessionShorthand(cmdName: SessionContextShorthandName, rest: string): void {
    const ws = this.activeWorkSession;
    if (!ws) return;

    switch (cmdName) {
      case 'archive': {
        this.requestArchiveSessionInUi(ws.code, { ...(rest ? { reason: rest } : {}) });
        return;
      }

      case 'pause': {
        this.pauseSessionInUi(ws.code, rest || undefined);
        return;
      }

      case 'resume': {
        const parsed = parseSessionContextResumeArgs(rest);
        void this.resumeSessionInUi(ws.code, {
          ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
          ...(parsed.resetFailed ? { resetFailed: true } : {}),
        });
        return;
      }

      case 'complete': {
        const summary = stripOptionalLeadingSeparator(rest);
        this.completeSessionInUi(ws.code, summary);
        return;
      }

      case 'cancel': {
        this.cancelSessionInUi(ws.code, rest || undefined);
        return;
      }

      case 'rename': {
        if (!rest) {
          this.feed.addNotice('warn', 'Usage: $rename <new title>');
          this.refreshUi();
          return;
        }
        const renamed = this.app.workSessions.renameWorkSession(ws.id, rest);
        if (this.activeWorkSession?.id === renamed.id) {
          this.activeWorkSession = renamed;
        }
        this.feed.addNotice('ok', `Renamed ${renamed.code} → ${renamed.title}`);
        this.refreshUi();
        return;
      }

      case 'show': {
        this.showSessionOverviewInUi(ws.id);
        this.refreshUi();
        return;
      }

      case 'policy': {
        if (!rest) {
          this.feed.addNotice(
            'warn',
            'Usage: $policy <style=...|preset=...|gate=...|verify=...|worktree=...> [reason]',
          );
          this.refreshUi();
          return;
        }
        const { patch, reason } = parseWorkSessionPolicyArguments(rest);
        this.activeWorkSession = this.app.workSessions.updateWorkSessionPolicy(ws.id, patch, {
          ...(reason ? { reason } : {}),
          actor: 'user',
        });
        this.feed.addNotice(
          'ok',
          `Updated ${this.activeWorkSession.code} policy → ${formatWorkSessionPolicyCompact(this.activeWorkSession.policy)}`,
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
        const res = this.app.workSessions.transitionWorkSession(
          ws.id,
          parseWorkSessionStatusStrict(targetRaw),
          { ...(reason ? { reason } : {}), actor: 'user' },
        );
        this.activeWorkSession = res.session;
        this.feed.addNotice(
          'ok',
          `WorkSession ${this.activeWorkSession.code} → ${this.activeWorkSession.status}`,
        );
        this.refreshUi();
        return;
      }

      case 'ack': {
        const targets = this.app.handoffs.resolveHandoffsForAction(this.domain.slug, [ws.code]);
        if (targets.length === 0) {
          this.feed.addNotice('info', `No pending handoff for ${ws.code}.`);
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
      const disposeProcessErrorHooks = installProcessErrorHooks(this.app.issueLog);
      this.signalCleanup = () => {
        disposeProcessErrorHooks();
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
      void this.ensureIpcServer().catch(() => undefined);
      this.app.sync.startAutoSync();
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

  private resolveRunningEscHint(): string | undefined {
    if (
      (this.busy && this.activeAbort) ||
      (!this.activeWorkSession && !this.attachedTask && this.app.mainRunner.isRunning(this.domain.id))
    ) {
      return t('tui.app.ctrlCRunningCancelHint');
    }
    if (this.activeWorkSession && this.app.workSessionRunner.isRunning(this.activeWorkSession.id)) {
      return t('tui.app.ctrlCRunningPauseHint');
    }
    return undefined;
  }

  private requestGracefulExit(trigger: 'exit' | 'ctrl-c', force = false): void {
    const runningSessionViews = this.app.workSessionRunner.listRunningViews();
    const mainLive = this.app.mainRunner.getLiveView(this.domain.id);
    const hasActiveForegroundTurn = this.busy && Boolean(this.activeAbort);
    const queuedFollowUps =
      runningSessionViews.reduce((sum, v) => sum + v.queuedFollowUps.length, 0) +
      (mainLive?.queuedInputs.length ?? 0) +
      this.queuedInputs.length;
    if (
      runningSessionViews.length === 0 &&
      !mainLive &&
      !hasActiveForegroundTurn &&
      queuedFollowUps === 0
    ) {
      this.stop();
      return;
    }

    const now = Date.now();
    if (!force && now - this.pendingExitConfirmAt >= 10_000) {
      this.pendingExitConfirmAt = now;
      const parts: string[] = [];
      if (runningSessionViews.length > 0) {
        const codes = runningSessionViews.map((v) => v.sessionCode).join(', ');
        parts.push(`${runningSessionViews.length} background work session(s) (${codes})`);
      }
      if (mainLive) {
        parts.push('Main session');
      }
      if (hasActiveForegroundTurn) {
        parts.push(
          this.activeWorkSession
            ? `Active turn (${this.activeWorkSession.code})`
            : 'Active foreground turn',
        );
      }
      const followUpDetail =
        queuedFollowUps > 0 ? ` with ${queuedFollowUps} queued follow-up(s)` : '';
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

    for (const view of runningSessionViews) {
      const queuedPrompts = [...view.queuedFollowUps];
      try {
        this.app.workSessionRunner.pauseOrCancelSession(
          view.workSessionId,
          'pause',
          'Paused on orc exit',
        );
        if (queuedPrompts.length > 0) {
          const latest = this.app.checkpoints.getLatest(view.workSessionId);
          this.app.checkpoints.saveCheckpoint(view.workSessionId, {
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
    if (mainLive) {
      try {
        this.app.mainRunner.cancelDomain(this.domain.id);
      } catch {
        // Best-effort cancel
      }
    }
    if (this.activeAbort) {
      try {
        this.activeAbort.abort();
      } catch {
        // Best-effort abort
      }
    }
    this.stop();
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.signalCleanup?.();
    this.signalCleanup = undefined;
    this.mainRunnerUnsubscribe?.();
    this.mainRunnerUnsubscribe = undefined;
    this.workSessionRunnerUnsubscribe?.();
    this.workSessionRunnerUnsubscribe = undefined;
    this.workSessionServiceUnsubscribe?.();
    this.workSessionServiceUnsubscribe = undefined;
    this.sessionTaskServiceUnsubscribe?.();
    this.sessionTaskServiceUnsubscribe = undefined;
    this.handoffUnsubscribe?.();
    this.handoffUnsubscribe = undefined;
    this.notificationUnsubscribe?.();
    this.notificationUnsubscribe = undefined;
    this.delegationUnsubscribe?.();
    this.delegationUnsubscribe = undefined;
    this.cancelAllPendingApprovals();
    this.herdrReleasePromise = this.herdr.release();
    this.clearAutoSummaryTimer();
    this.clearCopyNoticeTimer();
    this.activeSettingsOverlay?.dispose();
    this.activeSettingsOverlay = undefined;
    this.activeUsageOverlay?.dispose();
    this.activeUsageOverlay = undefined;
    if (this.streamRedrawTimer) {
      clearTimeout(this.streamRedrawTimer);
      this.streamRedrawTimer = undefined;
    }
    this.clearSelection();
    this.queuedInputs.length = 0;
    this.surfacedReviewFindingsBySessionId.clear();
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
      this.spinnerIntervalMs = 0;
    }
    this.app.workSessionRunner.setDefaultRuntimeProviders({});
    this.app.sessionTasks.setDefaultTaskMcpBridgeProvider(undefined);
    this.app.sessionTasks.setDefaultWorkSessionMcpBridgeProvider(undefined);
    this.app.sessionTasks.setDefaultTaskAskPermissionProvider(undefined);
    this.ipcServerStartPromise = undefined;
    if (this.ipcServer) {
      const srv = this.ipcServer;
      this.ipcServer = undefined;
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

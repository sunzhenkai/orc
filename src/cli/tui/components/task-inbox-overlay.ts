import {
  CURSOR_MARKER,
  Editor,
  Markdown,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  visibleWidth,
  wrapTextWithAnsi,
  type AutocompleteProvider,
  type Component,
  type Focusable,
  type TUI,
} from '@mariozechner/pi-tui';
import {
  composeQuickReplySubmission,
  formatHandoffOutcomeLabel,
  getQuickActionMultiSelectGroup,
  isContextualQuickAction,
  isGenericFollowUpBoilerplate,
  isHandoffPlanApprovalPending,
  isHandoffShapeAwaitingConfirm,
  isPostCompletionQuickAction,
  parseQuickActionSelectionSpec,
  resolveDefaultRecommendedSelection,
  resolveEffectiveQuickActions,
} from '../../../app/session-handoff-service.js';
import {
  extractInboxActionableItems,
  normalizePostCompletionActions,
  parsePostCompletionActions,
  type InboxActionableItem,
  type PostCompletionActionKind,
  type QuickActionTurnGrant,
  type SessionHandoffView,
  type SessionQuickAction,
} from '../../../domain/types.js';
import {
  COMMAND_INVOKE_PREFIX,
  QUICK_PROMPT_PREFIX,
  parseSessionContextResumeArgs,
  stripOptionalLeadingSeparator,
} from '../commands.js';
import {
  parsePostCompletionCommand,
  resolveParsedPostCompletionActions,
} from '../../kb-wrap-commands.js';
import {
  buildInboxMarkdownTheme,
  renderInboxReplyLines,
  type InboxPendingApprovalInfo,
} from '../inbox-summary-formatter.js';

export type { InboxPendingApprovalInfo };
import { t } from '../../../i18n/index.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { normalizeMarkdownForTerminal } from '../markdown-utils.js';
import { MOUSE_WHEEL_SCROLL_LINES, parseMouseInput } from '../mouse.js';
import {
  buildEditorTheme,
  buildEmbeddedBorderLine,
  fitWidth,
  formatDurationMs,
  formatRelativeTime,
  palette,
  renderPanel,
  sanitizeInlineText,
} from '../theme.js';
import {
  EDITOR_BORDER_SENTINEL,
  handleOrcEditorInput,
  highlightSkillTokensInEditorLine,
  resolveProviderCommandNames,
  resolveProviderQuickPromptNames,
  splitEditorRenderLines,
} from './composer-dock.js';

export interface TaskInboxFeedback {
  readonly level: 'info' | 'ok' | 'warn' | 'err';
  readonly message: string;
}

export interface InboxPendingArchiveConfirm {
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly reason?: string;
  readonly isRunning: boolean;
  readonly runningDetail?: string;
}

export interface InboxPendingSubmitConfirm {
  readonly handoffId: string;
  readonly sessionCode: string;
  readonly label: string;
  readonly actionType: TaskInboxAction['type'];
  readonly detail?: string;
  readonly armedActionIds?: readonly string[];
  readonly armedCustomInput?: boolean;
  readonly armedComposerInput?: boolean;
  readonly inputText?: string;
}

interface PendingSubmitAction {
  readonly confirm: InboxPendingSubmitConfirm;
  readonly execute: () => void;
}

export type TaskInboxDetailView = 'full' | 'context';
export type TaskInboxFocusArea = 'composer' | 'actions';

export interface TaskInboxData {
  readonly domainSlug: string;
  readonly handoffs: readonly SessionHandoffView[];
  readonly busy: boolean;
  /** Optional map from workSessionId to the session's latest full assistant reply. */
  readonly fullReplyByWorkSessionId?: ReadonlyMap<string, string>;
  /** Optional map from workSessionId to rich session context markdown (meta + checkpoint + recent turns). */
  readonly contextMarkdownByWorkSessionId?: ReadonlyMap<string, string>;
  /** Optional map from workSessionId to active/queued or read-only pending approval info. */
  readonly pendingApprovalByWorkSessionId?: ReadonlyMap<string, InboxPendingApprovalInfo>;
  /** True when a `!!<cmd>` shell output is queued to attach to the next reply. */
  readonly hasPendingShellContext?: boolean;
  /** Whether done sessions should display optional wrap/memory/better quick actions (default true). */
  readonly showDonePostCompletionActions?: boolean;
}

export interface TaskInboxOverlayOptions {
  readonly tui?: TUI;
  readonly autocompleteProvider?: AutocompleteProvider;
  readonly skillNames?: Iterable<string>;
  readonly quickPromptNames?: Iterable<string>;
  readonly initialHistory?: readonly string[];
  readonly initialHandoffId?: string;
  readonly initialSessionCode?: string;
  readonly onSelectionChanged?: (handoff: SessionHandoffView | undefined) => void;
}

export type TaskInboxAction =
  | { readonly type: 'close' }
  | { readonly type: 'digest_one'; readonly handoffId: string; readonly sessionCode: string }
  | { readonly type: 'digest_all' }
  | {
      readonly type: 'local_delivery';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly action: SessionQuickAction;
      readonly note?: string;
    }
  | {
      readonly type: 'approve_plan';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly note?: string;
    }
  | {
      readonly type: 'complete_session';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly summary?: string;
    }
  | {
      readonly type: 'archive_session';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly reason?: string;
    }
  | {
      readonly type: 'confirm_archive_session';
      readonly sessionCode: string;
      readonly reason?: string;
    }
  | {
      readonly type: 'reply_session';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly prompt: string;
      readonly extraNote?: string;
      readonly actionId?: string;
      readonly actionLabel?: string;
      readonly actionPrompt?: string;
      readonly turnGrants?: readonly QuickActionTurnGrant[];
      readonly autoWrap?: boolean;
    }
  | {
      readonly type: 'resume_session';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly prompt?: string;
      readonly resetFailed?: boolean;
    }
  | { readonly type: 'inspect_session'; readonly handoffId: string; readonly sessionCode: string }
  | { readonly type: 'dismiss_one'; readonly handoffId: string; readonly sessionCode: string }
  | {
      readonly type: 'cancel_session';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly reason?: string;
    }
  | {
      readonly type: 'post_completion';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly action: PostCompletionActionKind;
      readonly actions?: readonly PostCompletionActionKind[];
      readonly userNote?: string;
    }
  | {
      readonly type: 'open_url';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly url: string;
      readonly label?: string;
    }
  | {
      readonly type: 'copy_text';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly text: string;
      readonly label: string;
      readonly kind: 'url' | 'command';
    }
  | {
      readonly type: 'run_command';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly rawInput: string;
    }
  | {
      readonly type: 'approve_pending';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly workSessionId: string;
      readonly requestId: string;
    }
  | {
      readonly type: 'deny_pending';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly workSessionId: string;
      readonly requestId: string;
    }
  | {
      readonly type: 'open_approval_card';
      readonly handoffId: string;
      readonly sessionCode: string;
      readonly workSessionId: string;
      readonly requestId: string;
    };

type InboxApprovalSystemActionKind = 'approve_pending' | 'deny_pending' | 'open_approval_card';

interface InboxApprovalSystemAction {
  readonly id: string;
  readonly label: string;
  readonly kind: InboxApprovalSystemActionKind;
  readonly description: string;
  readonly requestId: string;
  readonly recommended?: boolean;
}

type InboxBarAction = SessionQuickAction | InboxApprovalSystemAction;

function isApprovalSystemAction(action: InboxBarAction): action is InboxApprovalSystemAction {
  return (
    action.kind === 'approve_pending' ||
    action.kind === 'deny_pending' ||
    action.kind === 'open_approval_card'
  );
}

function buildLiveApprovalSystemActions(
  pendingApproval: InboxPendingApprovalInfo | undefined,
): readonly InboxApprovalSystemAction[] {
  if (!pendingApproval?.isLive) return [];
  return [
    {
      id: 'approve_pending',
      label: t('tui.inbox.approvalActionApprove'),
      kind: 'approve_pending',
      description: t('tui.inbox.approvalActionApproveDesc'),
      requestId: pendingApproval.requestId,
      recommended: true,
    },
    {
      id: 'deny_pending',
      label: t('tui.inbox.approvalActionDeny'),
      kind: 'deny_pending',
      description: t('tui.inbox.approvalActionDenyDesc'),
      requestId: pendingApproval.requestId,
    },
    {
      id: 'open_approval_card',
      label: t('tui.inbox.approvalActionCard'),
      kind: 'open_approval_card',
      description: t('tui.inbox.approvalActionCardDesc'),
      requestId: pendingApproval.requestId,
    },
  ];
}

const mdTheme = buildInboxMarkdownTheme();

function outcomeIcon(h: SessionHandoffView, hasPendingApproval = false): string {
  if (hasPendingApproval) {
    return palette.bold(palette.stuck('▲'));
  }
  switch (h.outcome) {
    case 'done':
      return palette.ok('✓');
    case 'failed':
      return palette.err('✗');
    case 'blocked':
      return palette.bold(palette.stuck('!'));
    default:
      if (isHandoffPlanApprovalPending(h)) return palette.warn('◆');
      if (isHandoffShapeAwaitingConfirm(h)) return palette.info('◇');
      return palette.chat('◎');
  }
}

function outcomeTag(h: SessionHandoffView, hasPendingApproval = false): string {
  if (hasPendingApproval) {
    return palette.bold(palette.stuck(t('tui.inbox.approvalBadge')));
  }
  const label = formatHandoffOutcomeLabel(h);
  switch (h.outcome) {
    case 'done':
      return palette.ok(label);
    case 'failed':
      return palette.err(label);
    case 'blocked':
      return palette.bold(palette.stuck(label));
    default:
      if (isHandoffPlanApprovalPending(h)) return palette.warn(label);
      if (isHandoffShapeAwaitingConfirm(h)) return palette.info(label);
      return palette.chat(label);
  }
}

function formatFeedbackLine(feedback: TaskInboxFeedback): string {
  const clean = sanitizeInlineText(feedback.message);
  switch (feedback.level) {
    case 'ok':
      return `${palette.ok('▌ ✓')} ${palette.ok(clean)}`;
    case 'warn':
      return `${palette.warn('▌ ▲')} ${palette.warn(clean)}`;
    case 'err':
      return `${palette.err('▌ ✗')} ${palette.err(clean)}`;
    default:
      return `${palette.info('▌ ℹ')} ${palette.info(clean)}`;
  }
}

function joinLeftRight(left: string, right: string, innerWidth: number): string {
  if (!right) return fitWidth(left, innerWidth);
  const rightVis = visibleWidth(right);
  if (rightVis + 4 >= innerWidth) {
    return fitWidth(left, innerWidth);
  }
  const leftBudget = innerWidth - rightVis - 2;
  const fittedLeft = fitWidth(left, leftBudget);
  const gap = Math.max(1, innerWidth - visibleWidth(fittedLeft) - rightVis);
  return fitWidth(`${fittedLeft}${' '.repeat(gap)}${right}`, innerWidth);
}

function clampEditorBodyWindow(
  bodyLines: readonly string[],
  maxRows: number,
): { readonly lines: string[]; readonly startIdx: number } {
  if (bodyLines.length <= maxRows) {
    return { lines: [...bodyLines], startIdx: 0 };
  }
  let cursorIdx = bodyLines.findIndex(
    (l) => l.includes(CURSOR_MARKER) || l.includes('\x1b[7m'),
  );
  if (cursorIdx === -1) cursorIdx = bodyLines.length - 1;
  const startIdx = Math.max(
    0,
    Math.min(cursorIdx - maxRows + 1, bodyLines.length - maxRows),
  );
  return {
    lines: bodyLines.slice(startIdx, startIdx + maxRows),
    startIdx,
  };
}

function actionIcon(action: InboxBarAction): string {
  switch (action.kind) {
    case 'approve_pending':
      return '⚡';
    case 'deny_pending':
      return '✕';
    case 'open_approval_card':
      return '▲';
    case 'reply':
      return '🤖';
    case 'local_delivery':
      return '⚡';
    case 'approve_plan':
      return '⚡';
    case 'complete':
      return action.contextual ? '⚡' : '✓';
    case 'archive':
      return '↓';
    case 'resume':
      return '↻';
    case 'inspect':
      return '↗';
    case 'dismiss':
      return '·';
    case 'cancel':
      return '✕';
    case 'wrap':
      return '✦';
    case 'memory':
      return '◈';
    case 'better':
      return '▲';
  }
}

function actionKeyHint(action: InboxBarAction): string {
  switch (action.kind) {
    case 'approve_pending':
      return 'y';
    case 'deny_pending':
      return 'n';
    case 'open_approval_card':
      return 'o';
    case 'reply':
    case 'local_delivery':
      return action.id;
    case 'approve_plan':
      return 'p';
    case 'complete':
      return action.contextual ? action.id : 'd';
    case 'archive':
      return 'a';
    case 'resume':
      return 'r';
    case 'inspect':
      return 'v';
    case 'dismiss':
      return 'm';
    case 'cancel':
      return 'x';
    case 'wrap':
      return 'w';
    case 'memory':
      return 's';
    case 'better':
      return 'b';
  }
}

function formatActionPreviewBadges(actions: readonly InboxBarAction[]): string {
  if (actions.length === 0) return '';
  const tags: string[] = [];
  const first = actions[0]!;
  if (isApprovalSystemAction(first)) {
    tags.push(`[${t('tui.inbox.badgeDirectExec')}]`);
    return tags.join(' ');
  }
  const isDirectExec =
    first.kind === 'local_delivery' ||
    first.kind === 'approve_plan' ||
    (first.kind === 'complete' && Boolean(first.contextual));
  if (isDirectExec) {
    tags.push(`[${t('tui.inbox.badgeDirectExec')}]`);
  } else if (first.kind === 'reply') {
    tags.push(`[${t('tui.inbox.badgeAgentReply')}]`);
  }
  const quickActions = actions.filter((a): a is SessionQuickAction => !isApprovalSystemAction(a));
  const hasGitPush = quickActions.some((a) => a.turnGrants?.includes('git_push'));
  const hasGithubIssue = quickActions.some((a) => a.turnGrants?.includes('github_issue'));
  const hasAutoWrap = quickActions.some((a) => Boolean(a.autoWrap || a.directDelivery?.autoWrap));
  if (hasGitPush) tags.push(`[${t('tui.inbox.badgeGrantGitPush')}]`);
  if (hasGithubIssue) tags.push(`[${t('tui.inbox.badgeGrantGithubIssue')}]`);
  if (hasAutoWrap) tags.push(`[${t('tui.inbox.badgeAutoWrap')}]`);
  return tags.join(' ');
}

function formatActionChip(
  action: InboxBarAction,
  selected: boolean,
  barFocused: boolean,
  checked = false,
  armed = false,
): string {
  const key = actionKeyHint(action);
  const icon = checked ? '☑' : actionIcon(action);
  const rawLabel = sanitizeInlineText(action.label);
  const compactLabel =
    !isApprovalSystemAction(action) && isContextualQuickAction(action) && visibleWidth(rawLabel) > 18
      ? fitWidth(rawLabel, 18).trimEnd()
      : rawLabel;
  const text = `${icon} ${key}:${compactLabel}`;
  if (armed) {
    return palette.confirmPill(` ${text} `);
  }
  if (barFocused && selected) {
    return palette.amberPill(` ${text} `);
  }
  if (checked) {
    return palette.subtle(`[`) + palette.bold(palette.ok(text)) + palette.subtle(`]`);
  }
  if (action.kind === 'approve_pending') {
    return palette.subtle(`[`) + palette.bold(palette.ok(text)) + palette.subtle(`]`);
  }
  if (action.kind === 'deny_pending') {
    return palette.subtle(`[`) + palette.err(text) + palette.subtle(`]`);
  }
  if (action.kind === 'open_approval_card') {
    return palette.subtle(`[`) + palette.bold(palette.stuck(text)) + palette.subtle(`]`);
  }
  if (action.kind === 'cancel') {
    return palette.subtle(`[`) + palette.err(text) + palette.subtle(`]`);
  }
  if (action.kind === 'approve_plan' || action.kind === 'local_delivery') {
    return palette.subtle(`[`) + palette.bold(palette.ok(text)) + palette.subtle(`]`);
  }
  if (action.kind === 'complete') {
    return palette.subtle(`[`) + palette.ok(text) + palette.subtle(`]`);
  }
  if (action.recommended) {
    return palette.subtle(`[`) + palette.bold(palette.task(text)) + palette.subtle(`]`);
  }
  if (action.kind === 'archive') {
    return palette.subtle(`[`) + palette.warn(text) + palette.subtle(`]`);
  }
  if (action.kind === 'inspect') {
    return palette.subtle(`[`) + palette.info(text) + palette.subtle(`]`);
  }
  return palette.subtle(`[`) + palette.ink(text) + palette.subtle(`]`);
}

function formatCustomInputChip(
  selected: boolean,
  barFocused: boolean,
  checked: boolean,
  armed = false,
): string {
  const icon = checked ? '☑' : '✎';
  const text = `${icon} c:${t('tui.inbox.customInputLabel')}`;
  if (armed) {
    return palette.confirmPill(` ${text} `);
  }
  if (barFocused && selected) {
    return palette.amberPill(` ${text} `);
  }
  if (checked) {
    return palette.subtle(`[`) + palette.bold(palette.ok(text)) + palette.subtle(`]`);
  }
  return palette.subtle(`[`) + palette.info(text) + palette.subtle(`]`);
}

function normalizeForSummaryComparison(text: string): string {
  return text.replace(/\r\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
}

/**
 * Determines whether the task's latest raw reply contains meaningful content beyond
 * what the summary view already displays. Heuristic summaries that merely wrap a short
 * reply in `**结论**：` (optionally followed by legacy boilerplate next-step text) are
 * treated as identical so the redundant `完整回复` tab is suppressed.
 */
export function isFullReplyDistinctFromSummary(
  fullReply: string | undefined,
  summaryMarkdown: string,
): boolean {
  const normFull = normalizeForSummaryComparison(fullReply ?? '');
  if (!normFull) return false;
  const normSummary = normalizeForSummaryComparison(summaryMarkdown);
  if (normSummary === normFull) return false;

  let stripped = normSummary;
  const trailingNext = /\n+\*\*(?:需关注与下一步|Next(?: Steps?)?|Pending Confirmation)\*\*\s*[:：]\s*([\s\S]+)$/iu.exec(
    stripped,
  );
  if (trailingNext?.[1] && isGenericFollowUpBoilerplate(trailingNext[1])) {
    stripped = stripped.slice(0, trailingNext.index).trim();
  }
  stripped = stripped.replace(/^\*\*(?:结论|Conclusion)\*\*\s*[:：]\s*/iu, '').trim();
  return stripped !== normFull;
}

function isPrintableChar(data: string): boolean {
  if (!data || data.startsWith('\x1b')) return false;
  const code = data.codePointAt(0) ?? 0;
  return code >= 0x20 && code !== 0x7f;
}

// eslint-disable-next-line no-control-regex
const OSC8_URL_RE = /\x1b\]8;[^;\x07\x1b]*;(https?:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/u;
const BARE_LINE_URL_RE = /https?:\/\/[^\s<>()[\]{}"'`\u3000\u3001\u3002\uff0c\uff1b\uff1a\uff08\uff09\u3010\u3011]+/u;

function extractUrlFromRenderedLine(line: string): string | undefined {
  const osc8 = OSC8_URL_RE.exec(line);
  if (osc8?.[1]) return osc8[1];
  // eslint-disable-next-line no-control-regex
  const plain = line.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
  const bare = BARE_LINE_URL_RE.exec(plain);
  if (!bare?.[0]) return undefined;
  return bare[0].replace(/[,.;:!?`'")\]}>，。；：！？）】」』]+$/u, '');
}

function formatActionableCategoryTag(category: InboxActionableItem['category']): string {
  switch (category) {
    case 'mr':
      return palette.bold(palette.task('[MR]'));
    case 'pr':
      return palette.bold(palette.task('[PR]'));
    case 'issue':
      return palette.bold(palette.warn('[ISSUE]'));
    case 'preview':
      return palette.bold(palette.ok('[PREVIEW]'));
    case 'doc':
      return palette.bold(palette.info('[DOC]'));
    case 'usage_cmd':
      return palette.bold(palette.ok('[CMD]'));
    default:
      return palette.info('[LINK]');
  }
}

interface TabHitZone {
  readonly mode: TaskInboxDetailView;
  readonly row: number;
  readonly minCol: number;
  readonly maxCol: number;
}

interface LinkHitZone {
  readonly url: string;
  readonly label: string;
  readonly row: number;
  readonly minCol: number;
  readonly maxCol: number;
}

interface LinksPanelHitZone {
  readonly itemIndex: number;
  readonly row: number;
  readonly minCol: number;
  readonly maxCol: number;
}

interface ComposerHitZone {
  readonly minRow: number;
  readonly maxRow: number;
  readonly minCol: number;
  readonly maxCol: number;
}

interface ListHitZone {
  readonly handoffIndex: number;
  readonly row: number;
  readonly minCol: number;
  readonly maxCol: number;
}

/**
 * Interactive Task Handoff Inbox overlay (`Ctrl+N` / `$inbox`):
 * - Always-visible full dialogue composer (`pi-tui` `Editor`) at the bottom, focused on open,
 *   supporting `/skills`, `$` commands (with pinned task quick dispositions), `@role`/`@file`,
 *   `!shell`, multiline `Shift+Enter`, paste, and input history.
 * - Adaptive Quick Action Bar directly above the composer driven by `TaskHandoff.quickActions`
 *   (reachable via `Shift+Tab` / empty-composer `Tab` or `$<id>` with zero typing conflict;
 *   `Tab` cycles forward through actions and exits to the composer after the last action, while
 *   `Shift+Tab` cycles backward and exits to the composer before the first action).
 * - Scrollable 3-view task context pane (`简报` / `完整回复` / `任务上下文`, cycled via `Ctrl+O`
 *   and scrolled via `PgUp`/`PgDn` or `Shift+↑/↓` without leaving the composer).
 */
export class TaskInboxOverlayComponent implements Component, Focusable, HeightAwareOverlay {
  private data: TaskInboxData;
  private selectedIdx = 0;
  private detailScrollOffset = 0;
  private readonly scrollOffsetByKey = new Map<string, number>();
  private lastDetailViewportHeight = 12;
  private lastMaxDetailScrollOffset: number | undefined;
  private viewMode: TaskInboxDetailView = 'full';
  private focusArea: TaskInboxFocusArea = 'composer';
  private selectedActionIdx = 0;
  private readonly actionTabVisited = new Set<number>();
  private readonly selectedReplyIds = new Set<string>();
  private customInputSelected = false;
  private readonly frozenSummaryByHandoffId = new Map<
    string,
    Pick<SessionHandoffView, 'headline' | 'summaryMarkdown' | 'followUpHint' | 'summarySource'>
  >();
  private readonly pendingEnrichedHandoffIds = new Set<string>();
  private secondaryCollapsed = false;
  private linksPanelOpen = false;
  private selectedLinkIdx = 0;
  private linksScrollOffset = 0;
  private tabHitZones: TabHitZone[] = [];
  private linkHitZones: LinkHitZone[] = [];
  private linksPanelHitZones: LinksPanelHitZone[] = [];
  private listHitZones: ListHitZone[] = [];
  private composerHitZone: ComposerHitZone | undefined;
  private secondaryToggleRow: number | undefined;
  private mdCache: { readonly key: string; readonly component: Markdown } | undefined;
  private summaryLinesCache: { readonly key: string; readonly lines: readonly string[] } | undefined;
  private maxHeightProvider: (() => number) | undefined;
  private _focused = false;
  private skillNames = new Set<string>();
  private commandNames?: Set<string>;
  private quickPromptNames?: Set<string>;
  private autocompleteProvider: AutocompleteProvider | undefined;
  private feedback: TaskInboxFeedback | undefined;
  private pendingArchiveConfirm: InboxPendingArchiveConfirm | undefined;
  private pendingSubmitAction: PendingSubmitAction | undefined;
  private readonly draftByWorkSessionId = new Map<string, string>();
  private readonly editor: Editor;
  private readonly onSelectionChanged:
    | ((handoff: SessionHandoffView | undefined) => void)
    | undefined;

  constructor(
    initial: TaskInboxData,
    private readonly onAction: (action: TaskInboxAction) => void,
    private readonly onChange: () => void,
    options?: TaskInboxOverlayOptions,
  ) {
    this.data = initial;
    this.onSelectionChanged = options?.onSelectionChanged;
    if (options?.skillNames) {
      this.skillNames = new Set(options.skillNames);
    }
    if (options?.quickPromptNames) {
      this.quickPromptNames = new Set(
        Array.from(options.quickPromptNames, (name) => name.toLowerCase()),
      );
    }

    const editorTui: TUI =
      options?.tui ??
      ({
        requestRender: () => this.onChange(),
        terminal: { rows: 24 },
      } as unknown as TUI);

    this.editor = new Editor(
      editorTui,
      buildEditorTheme((s) => `${EDITOR_BORDER_SENTINEL}${s}`),
      { paddingX: 0, autocompleteMaxVisible: 6 },
    );

    if (options?.autocompleteProvider) {
      this.autocompleteProvider = options.autocompleteProvider;
      this.editor.setAutocompleteProvider(options.autocompleteProvider);
    }
    if (options?.initialHistory) {
      for (const entry of options.initialHistory) {
        if (entry.trim()) {
          this.editor.addToHistory(entry);
        }
      }
    }

    this.editor.onChange = () => {
      const selected = this.getSelectedHandoff();
      if (selected) {
        const text = this.editor.getText();
        if (text) {
          this.draftByWorkSessionId.set(selected.workSessionId, text);
        } else {
          this.draftByWorkSessionId.delete(selected.workSessionId);
        }
      }
      this.onChange();
    };

    this.editor.onSubmit = (rawText) => {
      const selected = this.getSelectedHandoff();
      if (!selected) return;
      const trimmed = rawText.trim();
      if (!trimmed) return;
      this.submitComposerInput(selected, trimmed, {
        clearCustomInputOnCommit: this.customInputSelected,
        alreadyClearedByEditor: true,
      });
    };

    if (initial.handoffs.length > 0 && (options?.initialHandoffId || options?.initialSessionCode)) {
      let matchedIdx = -1;
      if (options.initialHandoffId) {
        matchedIdx = initial.handoffs.findIndex((h) => h.id === options.initialHandoffId);
      }
      if (matchedIdx < 0 && options.initialSessionCode) {
        const targetCode = options.initialSessionCode.trim().toLowerCase();
        if (targetCode) {
          matchedIdx = initial.handoffs.findIndex(
            (h) => h.sessionCode.toLowerCase() === targetCode,
          );
        }
      }
      if (matchedIdx >= 0) {
        this.selectedIdx = matchedIdx;
      }
    }

    this.applyDefaultRecommendedSelection();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.syncEditorFocus();
  }

  setMaxHeightProvider(provider: () => number): void {
    this.maxHeightProvider = provider;
  }

  setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.autocompleteProvider = provider;
    this.editor.setAutocompleteProvider(provider);
  }

  setSkillNames(names: Iterable<string>): void {
    this.skillNames = new Set(names);
  }

  setCommandNames(names: Iterable<string>): void {
    this.commandNames = new Set(Array.from(names, (name) => name.toLowerCase()));
  }

  setQuickPromptNames(names: Iterable<string>): void {
    this.quickPromptNames = new Set(Array.from(names, (name) => name.toLowerCase()));
  }

  setFeedback(feedback: TaskInboxFeedback | undefined): void {
    this.feedback = feedback;
    this.onChange();
  }

  getFeedback(): TaskInboxFeedback | undefined {
    return this.feedback;
  }

  setPendingArchiveConfirm(pending: InboxPendingArchiveConfirm | undefined): void {
    this.pendingArchiveConfirm = pending;
    if (pending) {
      this.pendingSubmitAction = undefined;
      this.feedback = undefined;
    }
    this.onChange();
  }

  getPendingArchiveConfirm(): InboxPendingArchiveConfirm | undefined {
    return this.pendingArchiveConfirm;
  }

  getPendingSubmitConfirm(): InboxPendingSubmitConfirm | undefined {
    return this.pendingSubmitAction?.confirm;
  }

  private clearPendingSubmitConfirm(): void {
    this.pendingSubmitAction = undefined;
  }

  private isSubmitEnterKey(data: string): boolean {
    if (data === '\n' || (data.charCodeAt(0) === 10 && data.length > 1)) {
      return false;
    }
    return matchesKey(data, 'enter');
  }

  private isConfirmableAction(action: TaskInboxAction): boolean {
    switch (action.type) {
      case 'close':
      case 'inspect_session':
      case 'archive_session':
      case 'confirm_archive_session':
      case 'open_url':
      case 'copy_text':
      case 'open_approval_card':
        return false;
      case 'run_command':
        return !/^\$session\s+archive(?:\s|$)/iu.test(action.rawInput.trim());
      default:
        return true;
    }
  }

  private truncateSubmitPreview(text: string, maxLen = 48): string {
    const clean = sanitizeInlineText(text);
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1)}…`;
  }

  private buildSubmitConfirm(
    selected: SessionHandoffView,
    action: TaskInboxAction,
    options?: {
      readonly label?: string;
      readonly armedActionIds?: readonly string[];
      readonly armedCustomInput?: boolean;
      readonly armedComposerInput?: boolean;
      readonly inputText?: string;
    },
  ): InboxPendingSubmitConfirm {
    const labelOverride = options?.label;
    const cleanInputText = options?.inputText ? sanitizeInlineText(options.inputText).trim() : '';
    let label = labelOverride ? this.truncateSubmitPreview(labelOverride) : '';
    let detail: string | undefined;

    switch (action.type) {
      case 'reply_session': {
        if (label) {
          if (cleanInputText) {
            detail = this.truncateSubmitPreview(cleanInputText, 48);
          } else {
            const cleanPrompt = sanitizeInlineText(action.prompt);
            if (cleanPrompt && cleanPrompt !== sanitizeInlineText(labelOverride ?? '')) {
              detail = this.truncateSubmitPreview(cleanPrompt, 40);
            }
          }
        } else if (action.actionLabel) {
          label = this.truncateSubmitPreview(action.actionLabel);
          if (cleanInputText) {
            detail = this.truncateSubmitPreview(cleanInputText, 48);
          }
        } else {
          label = this.truncateSubmitPreview(action.prompt);
        }
        break;
      }
      case 'post_completion': {
        const list =
          action.actions && action.actions.length > 0 ? action.actions : [action.action];
        if (!label) {
          label = list.join(' + ');
        }
        if (action.userNote) {
          detail = this.truncateSubmitPreview(action.userNote, 48);
        } else if (cleanInputText && cleanInputText !== sanitizeInlineText(label)) {
          detail = this.truncateSubmitPreview(cleanInputText, 48);
        }
        break;
      }
      case 'local_delivery':
        if (!label) label = this.truncateSubmitPreview(action.action.label);
        if (action.note) detail = this.truncateSubmitPreview(action.note, 48);
        break;
      case 'approve_plan':
        if (!label) label = t('tui.inbox.submitLabelApprovePlan');
        if (action.note) detail = this.truncateSubmitPreview(action.note, 48);
        break;
      case 'complete_session':
        if (!label) label = t('tui.inbox.submitLabelComplete');
        if (action.summary) detail = this.truncateSubmitPreview(action.summary, 48);
        break;
      case 'resume_session':
        if (!label) label = t('tui.inbox.submitLabelResume');
        if (action.prompt) detail = this.truncateSubmitPreview(action.prompt, 48);
        break;
      case 'dismiss_one':
        if (!label) label = t('tui.inbox.submitLabelDismiss');
        break;
      case 'cancel_session':
        if (!label) label = t('tui.inbox.submitLabelCancel');
        if (action.reason) detail = this.truncateSubmitPreview(action.reason, 48);
        break;
      case 'digest_one':
        if (!label) label = t('tui.inbox.submitLabelDigestOne');
        break;
      case 'digest_all':
        if (!label) label = t('tui.inbox.submitLabelDigestAll');
        break;
      case 'approve_pending':
        if (!label) label = t('tui.inbox.submitLabelApprovePending');
        break;
      case 'deny_pending':
        if (!label) label = t('tui.inbox.submitLabelDenyPending');
        break;
      case 'run_command':
        if (!label) label = this.truncateSubmitPreview(action.rawInput);
        break;
      default:
        if (!label) label = action.type;
        break;
    }

    const armedActionIds =
      options?.armedActionIds && options.armedActionIds.length > 0
        ? [...options.armedActionIds]
        : undefined;

    return {
      handoffId: selected.id,
      sessionCode: selected.sessionCode,
      label,
      actionType: action.type,
      ...(detail ? { detail } : {}),
      ...(armedActionIds ? { armedActionIds } : {}),
      ...(options?.armedCustomInput ? { armedCustomInput: true } : {}),
      ...(options?.armedComposerInput ? { armedComposerInput: true } : {}),
      ...(cleanInputText ? { inputText: cleanInputText } : {}),
    };
  }

  private emitOrConfirmAction(
    selected: SessionHandoffView,
    action: TaskInboxAction,
    options?: {
      readonly label?: string;
      readonly armedActionIds?: readonly string[];
      readonly armedCustomInput?: boolean;
      readonly armedComposerInput?: boolean;
      readonly inputText?: string;
      readonly onCommit?: () => void;
      readonly onCancelRestore?: () => void;
    },
  ): void {
    if (!this.isConfirmableAction(action)) {
      options?.onCommit?.();
      this.feedback = undefined;
      this.onAction(action);
      return;
    }
    options?.onCancelRestore?.();
    const confirm = this.buildSubmitConfirm(selected, action, options);
    this.feedback = undefined;
    this.pendingSubmitAction = {
      confirm,
      execute: () => {
        options?.onCommit?.();
        this.feedback = undefined;
        this.onAction(action);
      },
    };
    this.onChange();
  }

  private isBackslashNewlinePending(): boolean {
    const lines = this.editor.getLines();
    const cursor = this.editor.getCursor();
    const currentLine = lines[cursor.line] ?? '';
    return cursor.col > 0 && currentLine[cursor.col - 1] === '\\';
  }

  private commitComposerDraft(
    selected: SessionHandoffView,
    trimmed: string,
    clearCustomInput: boolean,
  ): void {
    this.editor.addToHistory(trimmed);
    this.draftByWorkSessionId.delete(selected.workSessionId);
    this.editor.setText('');
    this.feedback = undefined;
    if (clearCustomInput) {
      this.customInputSelected = false;
    }
  }

  private submitComposerInput(
    selected: SessionHandoffView,
    trimmed: string,
    options: {
      readonly clearCustomInputOnCommit: boolean;
      readonly alreadyClearedByEditor: boolean;
    },
  ): void {
    const commitDraft = (clearCustomInput: boolean) => {
      this.commitComposerDraft(selected, trimmed, clearCustomInput);
    };
    const restoreDraftIfCleared = () => {
      if (options.alreadyClearedByEditor) {
        this.editor.setText(trimmed);
        this.draftByWorkSessionId.set(selected.workSessionId, trimmed);
      }
    };

    if (this.customInputSelected) {
      if (this.isReadOnlyViewSwitchCommand(trimmed)) {
        commitDraft(false);
        this.dispatchComposerSubmission(selected, trimmed);
        return;
      }
      const actions = this.getSelectedQuickActions();
      this.pruneSelections(actions);
      const submitWithReplies =
        this.selectedReplyIds.size > 0 &&
        !trimmed.startsWith('!') &&
        !trimmed.startsWith(COMMAND_INVOKE_PREFIX);
      if (submitWithReplies) {
        this.submitSelectedReplies(selected, actions, trimmed, {
          onCommitExtra: () => commitDraft(true),
          onCancelRestore: restoreDraftIfCleared,
        });
        return;
      }
    }

    this.dispatchComposerSubmission(selected, trimmed, {
      onCommitDraft: () => commitDraft(options.clearCustomInputOnCommit),
      onCancelRestore: restoreDraftIfCleared,
    });
  }

  getComposerEditor(): Editor {
    return this.editor;
  }

  getFocusArea(): TaskInboxFocusArea {
    return this.focusArea;
  }

  getViewMode(): TaskInboxDetailView {
    return this.viewMode;
  }

  private resolveDisplayedHandoff(
    handoff: SessionHandoffView | undefined,
  ): SessionHandoffView | undefined {
    if (!handoff) return undefined;
    const frozen = this.frozenSummaryByHandoffId.get(handoff.id);
    if (!frozen) return handoff;
    const { followUpHint: _liveFollowUpHint, ...rest } = handoff;
    return {
      ...rest,
      headline: frozen.headline,
      summaryMarkdown: frozen.summaryMarkdown,
      ...(frozen.followUpHint !== undefined ? { followUpHint: frozen.followUpHint } : {}),
      summarySource: frozen.summarySource,
    };
  }

  getSelectedHandoff(): SessionHandoffView | undefined {
    return this.resolveDisplayedHandoff(this.data.handoffs[this.selectedIdx]);
  }

  hasPendingSummaryUpdate(): boolean {
    const raw = this.data.handoffs[this.selectedIdx];
    return Boolean(raw && this.pendingEnrichedHandoffIds.has(raw.id));
  }

  applyPendingSummaryUpdate(): boolean {
    const raw = this.data.handoffs[this.selectedIdx];
    if (!raw || !this.pendingEnrichedHandoffIds.has(raw.id)) {
      return false;
    }
    this.frozenSummaryByHandoffId.delete(raw.id);
    this.pendingEnrichedHandoffIds.delete(raw.id);
    this.detailScrollOffset = 0;
    this.saveScrollPosition(raw.id, 'full', 0);
    this.summaryLinesCache = undefined;
    this.mdCache = undefined;
    this.lastMaxDetailScrollOffset = undefined;
    this.feedback = undefined;
    this.onChange();
    return true;
  }

  private getPendingApproval(
    handoff: SessionHandoffView | undefined,
  ): InboxPendingApprovalInfo | undefined {
    if (!handoff) return undefined;
    return this.data.pendingApprovalByWorkSessionId?.get(handoff.workSessionId);
  }

  private getEffectiveQuickActions(selected: SessionHandoffView): readonly SessionQuickAction[] {
    const hasPendingApproval = Boolean(this.getPendingApproval(selected));
    return resolveEffectiveQuickActions(selected, {
      includeDonePostCompletionActions: this.data.showDonePostCompletionActions !== false,
      ...(hasPendingApproval ? { hasPendingApproval: true } : {}),
    });
  }

  getSelectedQuickActions(): readonly SessionQuickAction[] {
    const selected = this.getSelectedHandoff();
    if (!selected) return [];
    return this.getEffectiveQuickActions(selected);
  }

  getSelectedActionIndex(): number {
    return this.selectedActionIdx;
  }

  getFocusedQuickAction(): SessionQuickAction | undefined {
    const slot = this.resolveSlotAt(this.getSelectedQuickActions(), this.selectedActionIdx);
    if (!slot || slot.kind === 'custom_input') return undefined;
    if (isApprovalSystemAction(slot.action)) return undefined;
    return slot.action;
  }

  getFocusedSystemActionKind(): InboxBarAction['kind'] | undefined {
    const slot = this.resolveSlotAt(this.getSelectedQuickActions(), this.selectedActionIdx);
    if (!slot || slot.kind === 'custom_input') return undefined;
    return slot.action.kind;
  }

  getSelectedReplyIds(): readonly string[] {
    return [...this.selectedReplyIds];
  }

  isCustomInputSelected(): boolean {
    return this.customInputSelected;
  }

  getDetailScrollOffset(): number {
    return this.detailScrollOffset;
  }

  getTabScrollOffset(mode: TaskInboxDetailView): number {
    const selected = this.getSelectedHandoff();
    if (!selected) return 0;
    const resolved = this.resolveDetailMarkdown(selected);
    if (resolved.activeMode === mode) {
      return this.detailScrollOffset;
    }
    return this.scrollOffsetByKey.get(`${selected.id}:${mode}`) ?? 0;
  }

  isShowingFullReply(): boolean {
    return this.viewMode === 'full';
  }

  isSecondaryCollapsed(): boolean {
    return this.secondaryCollapsed;
  }

  isLinksPanelOpen(): boolean {
    return this.linksPanelOpen;
  }

  getSelectedLinkIndex(): number {
    return this.selectedLinkIdx;
  }

  getActionableItems(): readonly InboxActionableItem[] {
    const selected = this.getSelectedHandoff();
    if (!selected) return [];
    const fallbackReplyText = this.data.fullReplyByWorkSessionId?.get(selected.workSessionId);
    return extractInboxActionableItems({
      summaryMarkdown: selected.summaryMarkdown,
      ...(fallbackReplyText ? { fallbackReplyText } : {}),
      artifacts: selected.artifacts,
    });
  }

  invalidate(): void {
    this.mdCache?.component.invalidate();
    this.summaryLinesCache = undefined;
    this.lastMaxDetailScrollOffset = undefined;
    this.editor.invalidate();
  }

  private saveScrollPosition(handoffId: string, mode: TaskInboxDetailView, offset: number): void {
    const key = `${handoffId}:${mode}`;
    if (!this.scrollOffsetByKey.has(key) && this.scrollOffsetByKey.size >= 100) {
      const oldest = this.scrollOffsetByKey.keys().next().value;
      if (oldest !== undefined) this.scrollOffsetByKey.delete(oldest);
    }
    this.scrollOffsetByKey.set(key, Math.max(0, offset));
  }

  private saveCurrentScrollPosition(): void {
    const selected = this.getSelectedHandoff();
    if (!selected) return;
    const resolved = this.resolveDetailMarkdown(selected);
    this.saveScrollPosition(selected.id, resolved.activeMode, this.detailScrollOffset);
  }

  private restoreScrollPosition(handoffId: string, mode: TaskInboxDetailView): void {
    this.detailScrollOffset = this.scrollOffsetByKey.get(`${handoffId}:${mode}`) ?? 0;
    this.lastMaxDetailScrollOffset = undefined;
  }

  private syncEditorFocus(): void {
    this.editor.focused =
      this._focused &&
      this.focusArea === 'composer' &&
      !this.linksPanelOpen &&
      this.data.handoffs.length > 0;
  }

  private toggleLinksPanel(): void {
    const selected = this.getSelectedHandoff();
    if (!selected) return;
    if (this.linksPanelOpen) {
      this.linksPanelOpen = false;
      this.feedback = undefined;
      this.syncEditorFocus();
      this.onChange();
      return;
    }
    const items = this.getActionableItems();
    if (items.length === 0) {
      this.feedback = { level: 'info', message: t('tui.inbox.linksEmpty') };
      this.onChange();
      return;
    }
    if (this.editor.isShowingAutocomplete()) {
      const internal = this.editor as unknown as { cancelAutocomplete?: () => void };
      internal.cancelAutocomplete?.();
    }
    this.linksPanelOpen = true;
    this.selectedLinkIdx = 0;
    this.linksScrollOffset = 0;
    this.feedback = undefined;
    this.syncEditorFocus();
    this.onChange();
  }

  private toggleSecondaryCollapsed(): void {
    this.secondaryCollapsed = !this.secondaryCollapsed;
    this.summaryLinesCache = undefined;
    this.lastMaxDetailScrollOffset = undefined;
    this.feedback = undefined;
    this.onChange();
  }

  private triggerActionableItem(
    selected: SessionHandoffView,
    item: InboxActionableItem,
    forceCopy = false,
  ): void {
    if (!forceCopy && item.kind === 'url') {
      this.onAction({
        type: 'open_url',
        handoffId: selected.id,
        sessionCode: selected.sessionCode,
        url: item.value,
        label: item.label,
      });
      return;
    }
    this.onAction({
      type: 'copy_text',
      handoffId: selected.id,
      sessionCode: selected.sessionCode,
      text: item.value,
      label: item.label,
      kind: item.kind,
    });
  }

  /**
   * Handles a left mouse click routed from TUI App in overlay-local 0-based coordinates
   * (`localCol`, `localRow` relative to the rendered overlay frame).
   * Supports switching Summary / Full Reply / Task Context tabs, clicking URLs/links,
   * toggling secondary fold, and selecting/activating rows in the Ctrl+L Links panel.
   */
  handleOverlayClick(localCol: number, localRow: number): boolean {
    const selected = this.getSelectedHandoff();
    if (!selected || this.pendingArchiveConfirm || this.pendingSubmitAction) return false;

    if (this.linksPanelOpen) {
      const hit = this.linksPanelHitZones.find(
        (z) => localRow === z.row && localCol >= z.minCol && localCol <= z.maxCol,
      );
      if (!hit) return false;
      const items = this.getActionableItems();
      const item = items[hit.itemIndex];
      if (!item) return false;
      const alreadySelected = this.selectedLinkIdx === hit.itemIndex;
      this.selectedLinkIdx = hit.itemIndex;
      if (alreadySelected) {
        this.triggerActionableItem(selected, item, false);
      } else {
        this.onChange();
      }
      return true;
    }

    const tabHit = this.tabHitZones.find(
      (z) => localRow === z.row && localCol >= z.minCol && localCol <= z.maxCol,
    );
    if (tabHit) {
      this.setViewMode(tabHit.mode);
      return true;
    }

    if (this.secondaryToggleRow !== undefined && localRow === this.secondaryToggleRow) {
      this.toggleSecondaryCollapsed();
      return true;
    }

    const linkHit = this.linkHitZones.find(
      (z) => localRow === z.row && localCol >= z.minCol && localCol <= z.maxCol,
    );
    if (linkHit) {
      this.onAction({
        type: 'open_url',
        handoffId: selected.id,
        sessionCode: selected.sessionCode,
        url: linkHit.url,
        label: linkHit.label,
      });
      return true;
    }

    const listHit = this.listHitZones.find(
      (z) => localRow === z.row && localCol >= z.minCol && localCol <= z.maxCol,
    );
    if (listHit) {
      this.selectIndex(listHit.handoffIndex);
      return true;
    }

    const composerHit = this.composerHitZone;
    if (
      composerHit &&
      localRow >= composerHit.minRow &&
      localRow <= composerHit.maxRow &&
      localCol >= composerHit.minCol &&
      localCol <= composerHit.maxCol
    ) {
      this.setFocusArea('composer');
      return true;
    }

    return false;
  }

  private partitionQuickActions(
    actions: readonly SessionQuickAction[],
    pendingApproval?: InboxPendingApprovalInfo,
  ): {
    readonly suggestions: readonly SessionQuickAction[];
    readonly systemActions: readonly InboxBarAction[];
    readonly hasCustomInput: boolean;
    readonly customInputIdx: number;
    readonly systemOffset: number;
    readonly slotCount: number;
  } {
    const resolvedPending =
      pendingApproval !== undefined
        ? pendingApproval
        : this.getPendingApproval(this.getSelectedHandoff());
    const suggestions: SessionQuickAction[] = [];
    const baseSystemActions: SessionQuickAction[] = [];
    for (const action of actions) {
      if (getQuickActionMultiSelectGroup(action) !== undefined || isContextualQuickAction(action)) {
        suggestions.push(action);
      } else {
        baseSystemActions.push(action);
      }
    }
    const systemActions: InboxBarAction[] = [
      ...buildLiveApprovalSystemActions(resolvedPending),
      ...baseSystemActions,
    ];
    const hasCustomInput = suggestions.length > 0;
    const customInputIdx = hasCustomInput ? suggestions.length : -1;
    const systemOffset = hasCustomInput ? suggestions.length + 1 : 0;
    const slotCount = systemOffset + systemActions.length;
    return {
      suggestions,
      systemActions,
      hasCustomInput,
      customInputIdx,
      systemOffset,
      slotCount,
    };
  }

  private resolveSlotAt(
    actions: readonly SessionQuickAction[],
    index: number,
  ):
    | { readonly kind: 'suggestion'; readonly action: SessionQuickAction }
    | { readonly kind: 'custom_input' }
    | { readonly kind: 'system'; readonly action: InboxBarAction }
    | undefined {
    if (index < 0) return undefined;
    const parts = this.partitionQuickActions(actions);
    if (index < parts.suggestions.length) {
      return { kind: 'suggestion', action: parts.suggestions[index]! };
    }
    if (parts.hasCustomInput && index === parts.customInputIdx) {
      return { kind: 'custom_input' };
    }
    const sysIdx = index - parts.systemOffset;
    if (sysIdx >= 0 && sysIdx < parts.systemActions.length) {
      return { kind: 'system', action: parts.systemActions[sysIdx]! };
    }
    return undefined;
  }

  private hasCustomInputSlot(actions: readonly SessionQuickAction[]): boolean {
    return this.partitionQuickActions(actions).hasCustomInput;
  }

  private getQuickBarSlotCount(actions: readonly SessionQuickAction[]): number {
    return this.partitionQuickActions(actions).slotCount;
  }

  private isCustomInputSlotIndex(actions: readonly SessionQuickAction[], index: number): boolean {
    const parts = this.partitionQuickActions(actions);
    return parts.hasCustomInput && index === parts.customInputIdx;
  }

  private isReadOnlyViewSwitchCommand(trimmed: string): boolean {
    if (!trimmed.startsWith(COMMAND_INVOKE_PREFIX)) return false;
    const spaceIdx = trimmed.indexOf(' ');
    const cmd = (spaceIdx >= 0 ? trimmed.slice(1, spaceIdx) : trimmed.slice(1)).toLowerCase();
    const rest = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';
    if (
      cmd === 'view' ||
      cmd === 'summary' ||
      cmd === 'brief' ||
      cmd === '简报' ||
      cmd === 'full' ||
      cmd === 'reply' ||
      cmd === '完整回复' ||
      cmd === 'ctx' ||
      cmd === '任务上下文'
    ) {
      return true;
    }
    return cmd === 'context' && !rest;
  }

  private getExpandedEditorText(): string {
    return (
      (this.editor as { getExpandedText?: () => string }).getExpandedText?.() ??
      this.editor.getText()
    );
  }

  private clearAllSelections(): void {
    this.selectedReplyIds.clear();
    this.customInputSelected = false;
  }

  private hasAnySelection(): boolean {
    return this.selectedReplyIds.size > 0 || this.customInputSelected;
  }

  private setFocusArea(
    next: TaskInboxFocusArea,
    options?: { readonly initialActionIndex?: number },
  ): void {
    if (this.focusArea === next) return;
    if (next === 'actions' && this.editor.isShowingAutocomplete()) {
      const internal = this.editor as unknown as { cancelAutocomplete?: () => void };
      internal.cancelAutocomplete?.();
    }
    this.focusArea = next;
    if (next === 'actions') {
      const actions = this.getSelectedQuickActions();
      const slotCount = this.getQuickBarSlotCount(actions);
      if (options?.initialActionIndex !== undefined) {
        this.selectedActionIdx =
          slotCount > 0 ? Math.max(0, Math.min(options.initialActionIndex, slotCount - 1)) : 0;
      } else {
        this.resetSelectedActionToRecommended();
      }
      this.actionTabVisited.clear();
      if (slotCount > 0) {
        this.actionTabVisited.add(this.selectedActionIdx);
      }
    } else {
      this.actionTabVisited.clear();
    }
    this.syncEditorFocus();
    this.onChange();
  }

  private applyDefaultRecommendedSelection(): void {
    this.clearAllSelections();
    const actions = this.getSelectedQuickActions();
    const parts = this.partitionQuickActions(actions);
    const { checkedActionIds } = resolveDefaultRecommendedSelection(actions);
    if (checkedActionIds.length > 0) {
      for (const id of checkedActionIds) {
        this.selectedReplyIds.add(id);
      }
      const firstIdx = parts.suggestions.findIndex((a) => this.selectedReplyIds.has(a.id));
      this.selectedActionIdx = firstIdx >= 0 ? firstIdx : 0;
      return;
    }
    const recSysIdx = parts.systemActions.findIndex((a) => a.recommended);
    if (recSysIdx >= 0) {
      this.selectedActionIdx = parts.systemOffset + recSysIdx;
      return;
    }
    this.selectedActionIdx = 0;
  }

  private resetSelectedActionToRecommended(): void {
    const actions = this.getSelectedQuickActions();
    const parts = this.partitionQuickActions(actions);
    if (parts.slotCount === 0) {
      this.selectedActionIdx = 0;
      return;
    }
    if (this.selectedReplyIds.size > 0) {
      const checkedIdx = parts.suggestions.findIndex((a) => this.selectedReplyIds.has(a.id));
      if (checkedIdx >= 0) {
        this.selectedActionIdx = checkedIdx;
        return;
      }
    }
    if (this.customInputSelected && parts.hasCustomInput) {
      this.selectedActionIdx = parts.customInputIdx;
      return;
    }
    const recSugIdx = parts.suggestions.findIndex((a) => a.recommended);
    if (recSugIdx >= 0) {
      this.selectedActionIdx = recSugIdx;
      return;
    }
    const recSysIdx = parts.systemActions.findIndex((a) => a.recommended);
    if (recSysIdx >= 0) {
      this.selectedActionIdx = parts.systemOffset + recSysIdx;
      return;
    }
    this.selectedActionIdx = 0;
  }

  private pruneSelections(actions: readonly SessionQuickAction[]): boolean {
    let changed = false;
    const parts = this.partitionQuickActions(actions);
    if (this.selectedReplyIds.size > 0) {
      const validIds = new Set(parts.suggestions.map((a) => a.id));
      for (const id of [...this.selectedReplyIds]) {
        if (!validIds.has(id)) {
          this.selectedReplyIds.delete(id);
          changed = true;
        }
      }
    }
    if (this.customInputSelected && !parts.hasCustomInput) {
      this.customInputSelected = false;
      changed = true;
    }
    if (parts.slotCount === 0) {
      this.selectedActionIdx = 0;
      this.actionTabVisited.clear();
    } else {
      if (this.selectedActionIdx >= parts.slotCount) {
        this.selectedActionIdx = parts.slotCount - 1;
      }
      for (const idx of [...this.actionTabVisited]) {
        if (idx < 0 || idx >= parts.slotCount) {
          this.actionTabVisited.delete(idx);
        }
      }
      if (this.focusArea === 'actions') {
        this.actionTabVisited.add(this.selectedActionIdx);
      }
    }
    return changed;
  }

  private toggleCustomInputSelection(actions: readonly SessionQuickAction[]): void {
    const parts = this.partitionQuickActions(actions);
    if (!parts.hasCustomInput) return;
    this.selectedActionIdx = parts.customInputIdx;
    if (!this.customInputSelected) {
      this.customInputSelected = true;
      this.feedback = undefined;
      this.setFocusArea('composer');
    } else {
      this.customInputSelected = false;
      this.feedback = undefined;
      this.onChange();
    }
  }

  private toggleReplySelection(
    action: SessionQuickAction,
    actions?: readonly SessionQuickAction[],
  ): void {
    const group = getQuickActionMultiSelectGroup(action);
    if (!group) {
      this.feedback = {
        level: 'info',
        message: t('tui.inbox.directExecNoMultiSelect'),
      };
      this.onChange();
      return;
    }
    if (this.selectedReplyIds.size > 0 && !this.selectedReplyIds.has(action.id)) {
      const currentActions = actions ?? this.getSelectedQuickActions();
      const existingGroup = currentActions
        .filter((a) => this.selectedReplyIds.has(a.id))
        .map(getQuickActionMultiSelectGroup)
        .find((g) => g !== undefined);
      if (existingGroup && existingGroup !== group) {
        this.feedback = {
          level: 'info',
          message: '不可混选业务回复与收尾动作（w/s/b），请先按 Enter 提交或 Esc 清空当前选择。',
        };
        this.onChange();
        return;
      }
    }
    if (this.selectedReplyIds.has(action.id)) {
      this.selectedReplyIds.delete(action.id);
    } else {
      this.selectedReplyIds.add(action.id);
    }
    this.feedback = undefined;
    this.onChange();
  }

  private submitSelectedReplies(
    selected: SessionHandoffView,
    actions: readonly SessionQuickAction[],
    extraNote?: string,
    options?: {
      readonly onCommitExtra?: () => void;
      readonly onCancelRestore?: () => void;
    },
  ): boolean {
    const pickedReplies = actions.filter(
      (a) => a.kind === 'reply' && this.selectedReplyIds.has(a.id),
    );
    if (pickedReplies.length > 0) {
      const composed = composeQuickReplySubmission(pickedReplies, extraNote);
      if (!composed) return false;
      const note = extraNote?.trim();
      const label = pickedReplies.map((a) => a.label).join(' + ');
      this.emitOrConfirmAction(
        selected,
        {
          type: 'reply_session',
          handoffId: selected.id,
          sessionCode: selected.sessionCode,
          prompt: composed.prompt,
          ...(note ? { extraNote: note } : {}),
          actionId: composed.actionId,
          actionLabel: composed.actionLabel,
          actionPrompt: composed.prompt,
          ...(composed.turnGrants !== undefined ? { turnGrants: composed.turnGrants } : {}),
          ...(composed.autoWrap !== undefined ? { autoWrap: composed.autoWrap } : {}),
        },
        {
          label,
          armedActionIds: pickedReplies.map((a) => a.id),
          ...(this.customInputSelected ? { armedCustomInput: true } : {}),
          ...(note ? { armedComposerInput: true, inputText: note } : {}),
          onCommit: () => {
            if (options?.onCommitExtra) {
              options.onCommitExtra();
            } else {
              this.draftByWorkSessionId.delete(selected.workSessionId);
              this.editor.setText('');
            }
            this.clearAllSelections();
          },
          ...(options?.onCancelRestore ? { onCancelRestore: options.onCancelRestore } : {}),
        },
      );
      return true;
    }

    const pickedPost = actions.filter(
      (a): a is SessionQuickAction & { readonly kind: PostCompletionActionKind } =>
        isPostCompletionQuickAction(a) && this.selectedReplyIds.has(a.id),
    );
    if (pickedPost.length > 0) {
      const normalized = normalizePostCompletionActions(
        pickedPost.map((a) => (a.id === 'wrap' && pickedPost.length === 1 ? 'unified' : a.kind)),
      );
      const note = extraNote?.trim();
      const label = pickedPost.map((a) => a.label).join(' + ');
      this.emitOrConfirmAction(
        selected,
        {
          type: 'post_completion',
          handoffId: selected.id,
          sessionCode: selected.sessionCode,
          action: normalized[0]!,
          ...(normalized.length > 1 ? { actions: normalized } : {}),
          ...(note ? { userNote: note } : {}),
        },
        {
          label,
          armedActionIds: pickedPost.map((a) => a.id),
          ...(this.customInputSelected ? { armedCustomInput: true } : {}),
          ...(note ? { armedComposerInput: true, inputText: note } : {}),
          onCommit: () => {
            if (options?.onCommitExtra) {
              options.onCommitExtra();
            } else {
              this.draftByWorkSessionId.delete(selected.workSessionId);
              this.editor.setText('');
            }
            this.clearAllSelections();
          },
          ...(options?.onCancelRestore ? { onCancelRestore: options.onCancelRestore } : {}),
        },
      );
      return true;
    }
    return false;
  }

  updateData(next: TaskInboxData): void {
    const prevSelected = this.getSelectedHandoff();
    const prevSelectedId = prevSelected?.id;
    const prevWorkSessionId = prevSelected?.workSessionId;
    if (prevWorkSessionId) {
      const currentDraft = this.editor.getText();
      if (currentDraft) {
        this.draftByWorkSessionId.set(prevWorkSessionId, currentDraft);
      } else {
        this.draftByWorkSessionId.delete(prevWorkSessionId);
      }
    }

    // Freeze the currently displayed summary if an async LLM enrichment (`heuristic` -> `llm`)
    // arrives while the user is actively reading this handoff, so the text doesn't jump mid-read.
    const nextIds = new Set(next.handoffs.map((h) => h.id));
    for (const id of [...this.frozenSummaryByHandoffId.keys()]) {
      if (!nextIds.has(id)) {
        this.frozenSummaryByHandoffId.delete(id);
        this.pendingEnrichedHandoffIds.delete(id);
      }
    }
    if (prevSelected) {
      const nextSame = next.handoffs.find((h) => h.id === prevSelected.id);
      if (
        nextSame &&
        prevSelected.summarySource !== 'llm' &&
        nextSame.summarySource === 'llm' &&
        (prevSelected.summaryMarkdown !== nextSame.summaryMarkdown ||
          prevSelected.headline !== nextSame.headline ||
          prevSelected.followUpHint !== nextSame.followUpHint)
      ) {
        if (!this.frozenSummaryByHandoffId.has(prevSelected.id)) {
          this.frozenSummaryByHandoffId.set(prevSelected.id, {
            headline: prevSelected.headline,
            summaryMarkdown: prevSelected.summaryMarkdown,
            ...(prevSelected.followUpHint !== undefined
              ? { followUpHint: prevSelected.followUpHint }
              : {}),
            summarySource: prevSelected.summarySource,
          });
        }
        this.pendingEnrichedHandoffIds.add(prevSelected.id);
      }
    }

    this.data = next;
    this.lastMaxDetailScrollOffset = undefined;
    let selectionChanged = false;

    if (next.handoffs.length === 0) {
      this.selectedIdx = 0;
      this.detailScrollOffset = 0;
      this.scrollOffsetByKey.clear();
      this.viewMode = 'full';
      this.focusArea = 'composer';
      this.linksPanelOpen = false;
      this.clearPendingSubmitConfirm();
      this.clearAllSelections();
      this.editor.setText('');
      selectionChanged = prevSelectedId !== undefined;
    } else if (prevSelectedId) {
      const sameIdx = next.handoffs.findIndex((h) => h.id === prevSelectedId);
      if (sameIdx >= 0) {
        this.selectedIdx = sameIdx;
      } else {
        const sameSessionIdx = prevWorkSessionId
          ? next.handoffs.findIndex((h) => h.workSessionId === prevWorkSessionId)
          : -1;
        if (sameSessionIdx >= 0) {
          this.selectedIdx = sameSessionIdx;
        } else {
          if (this.selectedIdx >= next.handoffs.length) {
            this.selectedIdx = next.handoffs.length - 1;
          }
          this.detailScrollOffset = 0;
          this.viewMode = 'full';
          selectionChanged = true;
        }
      }
    } else if (this.selectedIdx >= next.handoffs.length) {
      this.selectedIdx = next.handoffs.length - 1;
      this.detailScrollOffset = 0;
      this.viewMode = 'full';
      selectionChanged = true;
    }

    const nextSelected = this.getSelectedHandoff();
    const handoffReplaced = Boolean(
      prevSelectedId && nextSelected && nextSelected.id !== prevSelectedId,
    );
    if (nextSelected && nextSelected.workSessionId !== prevWorkSessionId) {
      this.linksPanelOpen = false;
      this.clearPendingSubmitConfirm();
      const restoredDraft = this.draftByWorkSessionId.get(nextSelected.workSessionId) ?? '';
      this.editor.setText(restoredDraft);
      if (restoredDraft.length > 0) {
        this.clearAllSelections();
        this.resetSelectedActionToRecommended();
      } else {
        this.applyDefaultRecommendedSelection();
      }
      selectionChanged = true;
    } else if (nextSelected && nextSelected.workSessionId === prevWorkSessionId && handoffReplaced) {
      this.detailScrollOffset = 0;
      this.viewMode = 'full';
      this.linksPanelOpen = false;
      this.clearPendingSubmitConfirm();
      this.feedback = undefined;
      this.applyDefaultRecommendedSelection();
      selectionChanged = true;
    } else {
      const actions = this.getSelectedQuickActions();
      const selectionsPruned = this.pruneSelections(actions);
      const handoffStateChanged = Boolean(
        prevSelected &&
          nextSelected &&
          (prevSelected.outcome !== nextSelected.outcome ||
            prevSelected.currentSessionStatus !== nextSelected.currentSessionStatus ||
            JSON.stringify(prevSelected.quickActions) !==
              JSON.stringify(nextSelected.quickActions)),
      );
      if (selectionsPruned || handoffStateChanged) {
        this.clearPendingSubmitConfirm();
      }
    }

    this.syncEditorFocus();
    if (selectionChanged) {
      this.onSelectionChanged?.(nextSelected);
    }
    this.onChange();
  }

  private selectIndex(nextIdx: number): void {
    if (nextIdx === this.selectedIdx || nextIdx < 0 || nextIdx >= this.data.handoffs.length) {
      return;
    }
    this.saveCurrentScrollPosition();
    const prev = this.getSelectedHandoff();
    if (prev) {
      const draft = this.editor.getText();
      if (draft) {
        this.draftByWorkSessionId.set(prev.workSessionId, draft);
      } else {
        this.draftByWorkSessionId.delete(prev.workSessionId);
      }
      // Leaving this handoff releases any deferred summary freeze so returning shows the latest version.
      this.frozenSummaryByHandoffId.delete(prev.id);
      this.pendingEnrichedHandoffIds.delete(prev.id);
    }
    this.selectedIdx = nextIdx;
    this.viewMode = 'full';
    this.linksPanelOpen = false;
    this.clearPendingSubmitConfirm();
    this.feedback = undefined;
    const next = this.getSelectedHandoff();
    if (next) {
      this.restoreScrollPosition(next.id, 'full');
    } else {
      this.detailScrollOffset = 0;
      this.lastMaxDetailScrollOffset = undefined;
    }
    const restoredDraft = next ? (this.draftByWorkSessionId.get(next.workSessionId) ?? '') : '';
    this.editor.setText(restoredDraft);
    if (restoredDraft.length > 0) {
      this.clearAllSelections();
      this.resetSelectedActionToRecommended();
    } else {
      this.applyDefaultRecommendedSelection();
    }
    this.syncEditorFocus();
    this.onSelectionChanged?.(next);
    this.onChange();
  }

  private scrollDetail(delta: number): void {
    let next = Math.max(0, this.detailScrollOffset + delta);
    if (this.lastMaxDetailScrollOffset !== undefined) {
      next = Math.min(this.lastMaxDetailScrollOffset, next);
    }
    if (next !== this.detailScrollOffset) {
      this.detailScrollOffset = next;
      this.saveCurrentScrollPosition();
      this.onChange();
    }
  }

  private cycleViewMode(step: 1 | -1 = 1): void {
    const selected = this.getSelectedHandoff();
    if (!selected) return;
    const resolved = this.resolveDetailMarkdown(selected);
    const available: TaskInboxDetailView[] = ['full'];
    if (resolved.hasContext) available.push('context');
    if (available.length <= 1) return;
    this.saveScrollPosition(selected.id, resolved.activeMode, this.detailScrollOffset);
    const curIdx = available.indexOf(resolved.activeMode);
    const nextMode = available[(curIdx + step + available.length) % available.length]!;
    this.viewMode = nextMode;
    this.restoreScrollPosition(selected.id, nextMode);
    this.feedback = undefined;
    this.onChange();
  }

  private setViewMode(target: TaskInboxDetailView): void {
    const selected = this.getSelectedHandoff();
    if (!selected) return;
    const resolved = this.resolveDetailMarkdown(selected);
    if (target === 'context' && !resolved.hasContext) {
      this.feedback = {
        level: 'info',
        message: t('tui.inbox.noMoreContext'),
      };
      this.onChange();
      return;
    }
    if (resolved.activeMode === target) return;
    this.saveScrollPosition(selected.id, resolved.activeMode, this.detailScrollOffset);
    this.viewMode = target;
    this.restoreScrollPosition(selected.id, target);
    this.feedback = undefined;
    this.onChange();
  }

  private handleWrapComposerCommand(
    selected: SessionHandoffView,
    rawInput: string,
    rest: string,
    commitOptions?: {
      readonly onCommitDraft?: () => void;
      readonly onCancelRestore?: () => void;
    },
  ): void {
    let parsed: ReturnType<typeof parsePostCompletionCommand> | undefined;
    try {
      parsed = parsePostCompletionCommand(rest);
    } catch {
      parsed = undefined;
    }
    if (parsed && parsed.kind === 'dispatch') {
      const explicitOtherSession =
        parsed.sessionQuery &&
        /^[SP]-\d+$/iu.test(parsed.sessionQuery) &&
        parsed.sessionQuery.toLowerCase() !== selected.sessionCode.toLowerCase();
      if (!explicitOtherSession) {
        const actions = resolveParsedPostCompletionActions(parsed);
        const note =
          parsed.userNote ??
          (parsed.sessionQuery &&
          parsed.sessionQuery.toLowerCase() !== selected.sessionCode.toLowerCase()
            ? parsed.sessionQuery
            : undefined);
        const availableActions = this.getEffectiveQuickActions(selected);
        const armedWrapIds = availableActions
          .filter((a) => a.kind === 'wrap' || (isPostCompletionQuickAction(a) && actions.includes(a.kind)))
          .map((a) => a.id);
        this.emitOrConfirmAction(
          selected,
          {
            type: 'post_completion',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            action: actions[0]!,
            ...(actions.length > 1 ? { actions } : {}),
            ...(note ? { userNote: note } : {}),
          },
          {
            ...(armedWrapIds.length > 0 ? { armedActionIds: armedWrapIds } : {}),
            armedComposerInput: true,
            inputText: note || rawInput,
            onCommit: () => {
              commitOptions?.onCommitDraft?.();
              this.clearAllSelections();
            },
            ...(commitOptions?.onCancelRestore
              ? { onCancelRestore: commitOptions.onCancelRestore }
              : {}),
          },
        );
        return;
      }
    }
    this.emitOrConfirmAction(
      selected,
      {
        type: 'run_command',
        handoffId: selected.id,
        sessionCode: selected.sessionCode,
        rawInput,
      },
      {
        armedComposerInput: true,
        inputText: rawInput,
        ...(commitOptions?.onCommitDraft ? { onCommit: commitOptions.onCommitDraft } : {}),
        ...(commitOptions?.onCancelRestore
          ? { onCancelRestore: commitOptions.onCancelRestore }
          : {}),
      },
    );
  }

  private executeBarAction(
    selected: SessionHandoffView,
    action: InboxBarAction,
    extraNote?: string,
    commitOptions?: {
      readonly onCommitDraft?: () => void;
      readonly onCancelRestore?: () => void;
    },
  ): void {
    if (!isApprovalSystemAction(action)) {
      this.executeQuickAction(selected, action, extraNote, commitOptions);
      return;
    }
    const commitWithClear = () => {
      commitOptions?.onCommitDraft?.();
      this.clearAllSelections();
    };
    const restoreOpt = commitOptions?.onCancelRestore
      ? { onCancelRestore: commitOptions.onCancelRestore }
      : {};
    const baseArmed = {
      armedActionIds: [action.id],
      ...(commitOptions?.onCommitDraft ? { armedComposerInput: true } : {}),
    };
    if (action.kind === 'approve_pending') {
      this.emitOrConfirmAction(
        selected,
        {
          type: 'approve_pending',
          handoffId: selected.id,
          sessionCode: selected.sessionCode,
          workSessionId: selected.workSessionId,
          requestId: action.requestId,
        },
        { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
      );
      return;
    }
    if (action.kind === 'deny_pending') {
      this.emitOrConfirmAction(
        selected,
        {
          type: 'deny_pending',
          handoffId: selected.id,
          sessionCode: selected.sessionCode,
          workSessionId: selected.workSessionId,
          requestId: action.requestId,
        },
        { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
      );
      return;
    }
    this.emitOrConfirmAction(
      selected,
      {
        type: 'open_approval_card',
        handoffId: selected.id,
        sessionCode: selected.sessionCode,
        workSessionId: selected.workSessionId,
        requestId: action.requestId,
      },
      { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
    );
  }

  private executeQuickAction(
    selected: SessionHandoffView,
    action: SessionQuickAction,
    extraNote?: string,
    commitOptions?: {
      readonly onCommitDraft?: () => void;
      readonly onCancelRestore?: () => void;
    },
  ): void {
    const commitWithClear = () => {
      commitOptions?.onCommitDraft?.();
      this.clearAllSelections();
    };
    const restoreOpt = commitOptions?.onCancelRestore
      ? { onCancelRestore: commitOptions.onCancelRestore }
      : {};
    const trimmedNote = extraNote?.trim() || undefined;
    const baseArmed = {
      armedActionIds: [action.id],
      ...(trimmedNote && this.customInputSelected ? { armedCustomInput: true } : {}),
      ...(trimmedNote || commitOptions?.onCommitDraft ? { armedComposerInput: true } : {}),
      ...(trimmedNote ? { inputText: trimmedNote } : {}),
    };
    switch (action.kind) {
      case 'reply': {
        const composed = composeQuickReplySubmission([action], extraNote);
        if (!composed) return;
        const label = action.label;
        this.emitOrConfirmAction(
          selected,
          {
            type: 'reply_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            prompt: composed.prompt,
            actionId: composed.actionId,
            actionLabel: composed.actionLabel,
            actionPrompt: action.prompt ?? composed.prompt,
            ...(composed.turnGrants !== undefined ? { turnGrants: composed.turnGrants } : {}),
            ...(composed.autoWrap !== undefined ? { autoWrap: composed.autoWrap } : {}),
          },
          {
            label,
            ...baseArmed,
            onCommit: () => {
              if (commitOptions?.onCommitDraft) {
                commitOptions.onCommitDraft();
              } else {
                this.draftByWorkSessionId.delete(selected.workSessionId);
                this.editor.setText('');
              }
              this.clearAllSelections();
            },
            ...restoreOpt,
          },
        );
        return;
      }
      case 'local_delivery':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'local_delivery',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            action,
            ...(trimmedNote ? { note: trimmedNote } : {}),
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
      case 'approve_plan':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'approve_plan',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            ...(trimmedNote ? { note: trimmedNote } : {}),
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
      case 'complete':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'complete_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
      case 'archive':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'archive_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
      case 'resume':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'resume_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
      case 'inspect':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'inspect_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
      case 'dismiss':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'dismiss_one',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
      case 'cancel':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'cancel_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
      case 'wrap':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'post_completion',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            action: 'unified',
            ...(trimmedNote ? { userNote: trimmedNote } : {}),
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
      case 'memory':
      case 'better':
        this.emitOrConfirmAction(
          selected,
          {
            type: 'post_completion',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            action: action.kind,
            ...(trimmedNote ? { userNote: trimmedNote } : {}),
          },
          { label: action.label, ...baseArmed, onCommit: commitWithClear, ...restoreOpt },
        );
        return;
    }
  }

  private dispatchComposerSubmission(
    selected: SessionHandoffView,
    trimmed: string,
    commitOptions?: {
      readonly onCommitDraft?: () => void;
      readonly onCancelRestore?: () => void;
    },
  ): void {
    const commitOnly = commitOptions?.onCommitDraft
      ? { onCommit: commitOptions.onCommitDraft }
      : {};
    const commitWithClear = {
      onCommit: () => {
        commitOptions?.onCommitDraft?.();
        this.clearAllSelections();
      },
    };
    const restoreOpt = commitOptions?.onCancelRestore
      ? { onCancelRestore: commitOptions.onCancelRestore }
      : {};

    const composerArmedOpt = {
      ...(this.customInputSelected ? { armedCustomInput: true } : {}),
      armedComposerInput: true,
      inputText: trimmed,
    };

    if (trimmed.startsWith('!')) {
      this.emitOrConfirmAction(
        selected,
        {
          type: 'run_command',
          handoffId: selected.id,
          sessionCode: selected.sessionCode,
          rawInput: trimmed,
        },
        { ...composerArmedOpt, ...commitOnly, ...restoreOpt },
      );
      return;
    }

    if (trimmed.startsWith(COMMAND_INVOKE_PREFIX)) {
      const spaceIdx = trimmed.indexOf(' ');
      const cmd = (spaceIdx >= 0 ? trimmed.slice(1, spaceIdx) : trimmed.slice(1)).toLowerCase();
      const rest = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';

      if (cmd === 'wrap') {
        this.handleWrapComposerCommand(selected, trimmed, rest, commitOptions);
        return;
      }

      const liveApproval = this.getPendingApproval(selected);
      if (liveApproval?.isLive && !rest) {
        const liveActions = buildLiveApprovalSystemActions(liveApproval);
        const matchedLive = liveActions.find(
          (a) => actionKeyHint(a).toLowerCase() === cmd || a.label.toLowerCase() === cmd,
        );
        if (matchedLive) {
          this.executeBarAction(selected, matchedLive, undefined, commitOptions);
          return;
        }
      }

      const actions = this.getEffectiveQuickActions(selected);
      const parsedQuick = parseQuickActionSelectionSpec(actions, trimmed.slice(1), {
        allowAliases: false,
      });
      if (parsedQuick.kind === 'error') {
        commitOptions?.onCommitDraft?.();
        this.feedback = { level: 'warn', message: parsedQuick.message };
        this.onChange();
        return;
      }
      if (parsedQuick.kind === 'multi_reply') {
        const composed = composeQuickReplySubmission(parsedQuick.actions, parsedQuick.extraNote);
        if (composed) {
          const extraNote = parsedQuick.extraNote.trim();
          const label = parsedQuick.actions.map((a) => a.label).join(' + ');
          this.emitOrConfirmAction(
            selected,
            {
              type: 'reply_session',
              handoffId: selected.id,
              sessionCode: selected.sessionCode,
              prompt: composed.prompt,
              ...(extraNote ? { extraNote } : {}),
              actionId: composed.actionId,
              actionLabel: composed.actionLabel,
              actionPrompt: composed.prompt,
              ...(composed.turnGrants !== undefined ? { turnGrants: composed.turnGrants } : {}),
              ...(composed.autoWrap !== undefined ? { autoWrap: composed.autoWrap } : {}),
            },
            {
              label,
              armedActionIds: parsedQuick.actions.map((a) => a.id),
              armedComposerInput: true,
              ...(extraNote ? { inputText: extraNote } : {}),
              onCommit: () => {
                if (commitOptions?.onCommitDraft) {
                  commitOptions.onCommitDraft();
                } else {
                  this.draftByWorkSessionId.delete(selected.workSessionId);
                  this.editor.setText('');
                }
                this.clearAllSelections();
              },
              ...restoreOpt,
            },
          );
        }
        return;
      }
      if (parsedQuick.kind === 'multi_post_completion') {
        const note = parsedQuick.extraNote.trim();
        const matchedPostActions = actions.filter(
          (a) => isPostCompletionQuickAction(a) && parsedQuick.actions.includes(a.kind),
        );
        this.emitOrConfirmAction(
          selected,
          {
            type: 'post_completion',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            action: parsedQuick.actions[0]!,
            actions: parsedQuick.actions,
            ...(note ? { userNote: note } : {}),
          },
          {
            ...(matchedPostActions.length > 0
              ? {
                  label: matchedPostActions.map((a) => a.label).join(' + '),
                  armedActionIds: matchedPostActions.map((a) => a.id),
                }
              : {}),
            armedComposerInput: true,
            ...(note ? { inputText: note } : {}),
            onCommit: () => {
              if (commitOptions?.onCommitDraft) {
                commitOptions.onCommitDraft();
              } else {
                this.draftByWorkSessionId.delete(selected.workSessionId);
                this.editor.setText('');
              }
              this.clearAllSelections();
            },
            ...restoreOpt,
          },
        );
        return;
      }
      if (parsedQuick.kind === 'single') {
        const matchedQuick = parsedQuick.action;
        const quickRest = parsedQuick.rest;
        if (matchedQuick.kind === 'complete' && quickRest) {
          const summary = stripOptionalLeadingSeparator(quickRest);
          this.emitOrConfirmAction(
            selected,
            {
              type: 'complete_session',
              handoffId: selected.id,
              sessionCode: selected.sessionCode,
              ...(summary ? { summary } : {}),
            },
            {
              label: matchedQuick.label,
              armedActionIds: [matchedQuick.id],
              armedComposerInput: true,
              ...(summary ? { inputText: summary } : {}),
              ...commitWithClear,
              ...restoreOpt,
            },
          );
          return;
        }
        if (matchedQuick.kind === 'archive' && quickRest) {
          this.emitOrConfirmAction(
            selected,
            {
              type: 'archive_session',
              handoffId: selected.id,
              sessionCode: selected.sessionCode,
              reason: quickRest,
            },
            {
              label: matchedQuick.label,
              armedActionIds: [matchedQuick.id],
              armedComposerInput: true,
              inputText: quickRest,
              ...commitWithClear,
              ...restoreOpt,
            },
          );
          return;
        }
        if (matchedQuick.kind === 'cancel' && quickRest) {
          this.emitOrConfirmAction(
            selected,
            {
              type: 'cancel_session',
              handoffId: selected.id,
              sessionCode: selected.sessionCode,
              reason: quickRest,
            },
            {
              label: matchedQuick.label,
              armedActionIds: [matchedQuick.id],
              armedComposerInput: true,
              inputText: quickRest,
              ...commitWithClear,
              ...restoreOpt,
            },
          );
          return;
        }
        if (matchedQuick.kind === 'resume' && quickRest) {
          const parsed = parseSessionContextResumeArgs(quickRest);
          this.emitOrConfirmAction(
            selected,
            {
              type: 'resume_session',
              handoffId: selected.id,
              sessionCode: selected.sessionCode,
              ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
              ...(parsed.resetFailed ? { resetFailed: true } : {}),
            },
            {
              label: matchedQuick.label,
              armedActionIds: [matchedQuick.id],
              armedComposerInput: true,
              ...(parsed.prompt ? { inputText: parsed.prompt } : {}),
              ...commitWithClear,
              ...restoreOpt,
            },
          );
          return;
        }
        if (matchedQuick.kind === 'wrap' && quickRest) {
          this.handleWrapComposerCommand(selected, trimmed, quickRest, commitOptions);
          return;
        }
        this.executeQuickAction(selected, matchedQuick, quickRest || undefined, commitOptions);
        return;
      }

      if (cmd === 'approve' || cmd === '批准') {
        const note = stripOptionalLeadingSeparator(rest);
        this.emitOrConfirmAction(
          selected,
          {
            type: 'approve_plan',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            ...(note ? { note } : {}),
          },
          { ...composerArmedOpt, ...commitWithClear, ...restoreOpt },
        );
        return;
      }
      if (cmd === 'done' || cmd === 'complete' || cmd === '验收完成') {
        const summary = stripOptionalLeadingSeparator(rest);
        this.emitOrConfirmAction(
          selected,
          {
            type: 'complete_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            ...(summary ? { summary } : {}),
          },
          { ...composerArmedOpt, ...commitWithClear, ...restoreOpt },
        );
        return;
      }
      if (cmd === 'view') {
        commitOptions?.onCommitDraft?.();
        const arg = rest.toLowerCase();
        if (!arg || arg === 'next' || arg === 'cycle') {
          this.cycleViewMode(1);
        } else if (
          arg === 'full' ||
          arg === 'reply' ||
          arg === 'summary' ||
          arg === 'brief' ||
          arg === '回复' ||
          arg === '完整' ||
          arg === '完整回复' ||
          arg === '简报'
        ) {
          this.setViewMode('full');
        } else if (arg === 'context' || arg === 'ctx' || arg === '上下文' || arg === '任务上下文') {
          this.setViewMode('context');
        } else {
          this.feedback = {
            level: 'warn',
            message: t('tui.inbox.viewUsage'),
          };
          this.onChange();
        }
        return;
      }
      if (
        cmd === 'full' ||
        cmd === 'reply' ||
        cmd === '回复' ||
        cmd === '完整回复' ||
        cmd === 'summary' ||
        cmd === 'brief' ||
        cmd === '简报'
      ) {
        commitOptions?.onCommitDraft?.();
        this.setViewMode('full');
        return;
      }
      if (cmd === 'ctx' || cmd === '任务上下文' || (cmd === 'context' && !rest)) {
        commitOptions?.onCommitDraft?.();
        this.setViewMode('context');
        return;
      }
      if (cmd === 'links' || cmd === 'link' || cmd === 'urls' || cmd === 'url') {
        commitOptions?.onCommitDraft?.();
        this.toggleLinksPanel();
        return;
      }
      if (cmd === 'open' || cmd === 'inspect') {
        this.emitOrConfirmAction(
          selected,
          {
            type: 'inspect_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
          },
          { ...commitWithClear, ...restoreOpt },
        );
        return;
      }
      if (cmd === 'retry' || cmd === 'resume') {
        const parsed = parseSessionContextResumeArgs(rest);
        this.emitOrConfirmAction(
          selected,
          {
            type: 'resume_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
            ...(parsed.resetFailed ? { resetFailed: true } : {}),
          },
          { ...composerArmedOpt, ...commitWithClear, ...restoreOpt },
        );
        return;
      }
      if (cmd === 'ack' || cmd === 'read' || cmd === 'dismiss') {
        this.emitOrConfirmAction(
          selected,
          {
            type: 'dismiss_one',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
          },
          { ...composerArmedOpt, ...commitWithClear, ...restoreOpt },
        );
        return;
      }
      if (cmd === 'cancel') {
        this.emitOrConfirmAction(
          selected,
          {
            type: 'cancel_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            ...(rest ? { reason: rest } : {}),
          },
          { ...composerArmedOpt, ...commitWithClear, ...restoreOpt },
        );
        return;
      }
      if (cmd === 'archive') {
        this.emitOrConfirmAction(
          selected,
          {
            type: 'archive_session',
            handoffId: selected.id,
            sessionCode: selected.sessionCode,
            ...(rest ? { reason: rest } : {}),
          },
          { ...commitWithClear, ...restoreOpt },
        );
        return;
      }
      if (cmd === 'wrap') {
        this.handleWrapComposerCommand(selected, trimmed, rest, commitOptions);
        return;
      }
      if (
        (cmd === 'memory' ||
          cmd === 'better' ||
          cmd === 's' ||
          cmd === 'b' ||
          cmd === 'mb' ||
          cmd === 'check' ||
          cmd === 'skill' ||
          cmd === 'orc') &&
        (selected.outcome === 'done' || selected.currentSessionStatus === 'done')
      ) {
        const mappedActions = parsePostCompletionActions(cmd);
        if (mappedActions && mappedActions.length > 0) {
          const note = stripOptionalLeadingSeparator(rest);
          this.emitOrConfirmAction(
            selected,
            {
              type: 'post_completion',
              handoffId: selected.id,
              sessionCode: selected.sessionCode,
              action: mappedActions[0]!,
              ...(mappedActions.length > 1 ? { actions: mappedActions } : {}),
              ...(note ? { userNote: note } : {}),
            },
            { ...composerArmedOpt, ...commitWithClear, ...restoreOpt },
          );
          return;
        }
      }
      if (cmd === 'digest') {
        if (rest.toLowerCase() === 'all') {
          this.emitOrConfirmAction(
            selected,
            { type: 'digest_all' },
            { ...composerArmedOpt, ...commitWithClear, ...restoreOpt },
          );
        } else {
          this.emitOrConfirmAction(
            selected,
            {
              type: 'digest_one',
              handoffId: selected.id,
              sessionCode: selected.sessionCode,
            },
            { ...composerArmedOpt, ...commitWithClear, ...restoreOpt },
          );
        }
        return;
      }

      this.emitOrConfirmAction(
        selected,
        {
          type: 'run_command',
          handoffId: selected.id,
          sessionCode: selected.sessionCode,
          rawInput: trimmed,
        },
        { ...composerArmedOpt, ...commitOnly, ...restoreOpt },
      );
      return;
    }

    if (!this.customInputSelected && this.selectedReplyIds.size === 0) {
      const actions = this.getEffectiveQuickActions(selected);
      const { systemActions } = this.partitionQuickActions(actions, this.getPendingApproval(selected));
      const exactSystemMatch = systemActions.find((a) => a.label.trim() === trimmed);
      if (exactSystemMatch) {
        this.executeBarAction(selected, exactSystemMatch, undefined, commitOptions);
        return;
      }
    }

    this.emitOrConfirmAction(
      selected,
      {
        type: 'reply_session',
        handoffId: selected.id,
        sessionCode: selected.sessionCode,
        prompt: trimmed,
      },
      { ...composerArmedOpt, ...commitWithClear, ...restoreOpt },
    );
  }

  private getMarkdownComponent(cacheKey: string, markdown: string): Markdown {
    if (this.mdCache && this.mdCache.key === cacheKey) {
      return this.mdCache.component;
    }
    const normalized = normalizeMarkdownForTerminal(markdown);
    const component = new Markdown(normalized, 0, 0, mdTheme, { color: palette.ink });
    this.mdCache = { key: cacheKey, component };
    return component;
  }

  private resolveDetailMarkdown(selected: SessionHandoffView): {
    readonly markdown: string;
    readonly replyMarkdown: string;
    readonly hasContext: boolean;
    readonly activeMode: TaskInboxDetailView;
  } {
    const fullReply = this.data.fullReplyByWorkSessionId?.get(selected.workSessionId)?.trim();
    const replyMarkdown = fullReply || selected.summaryMarkdown;
    const contextMd = this.data.contextMarkdownByWorkSessionId?.get(selected.workSessionId)?.trim();
    const hasContext = Boolean(contextMd);

    let activeMode: TaskInboxDetailView = this.viewMode;
    if (activeMode === 'context' && !hasContext) {
      activeMode = 'full';
    }

    const markdown = activeMode === 'context' ? contextMd! : replyMarkdown;

    return { markdown, replyMarkdown, hasContext, activeMode };
  }

  private forwardComposerEditorInput(data: string): void {
    if (this.feedback && isPrintableChar(data)) {
      this.feedback = undefined;
    }

    const textBefore = this.editor.getText();
    handleOrcEditorInput(this.editor, data, {
      skillNames: this.skillNames,
      ...(this.autocompleteProvider ? { autocompleteProvider: this.autocompleteProvider } : {}),
    });
    const textAfter = this.editor.getText();
    if (
      !this.customInputSelected &&
      textAfter !== textBefore &&
      textAfter.length > 0 &&
      this.selectedReplyIds.size > 0
    ) {
      this.selectedReplyIds.clear();
    }
    this.onChange();
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    const mouse = parseMouseInput(data);
    if (mouse) {
      if (this.data.handoffs.length > 0) {
        if (this.linksPanelOpen) {
          const items = this.getActionableItems();
          if (items.length > 0) {
            if (mouse.kind === 'wheel_up') {
              this.selectedLinkIdx = Math.max(0, this.selectedLinkIdx - 1);
              this.onChange();
            } else if (mouse.kind === 'wheel_down') {
              this.selectedLinkIdx = Math.min(items.length - 1, this.selectedLinkIdx + 1);
              this.onChange();
            }
          }
          return;
        }
        if (mouse.kind === 'wheel_up') {
          this.scrollDetail(-MOUSE_WHEEL_SCROLL_LINES);
        } else if (mouse.kind === 'wheel_down') {
          this.scrollDetail(MOUSE_WHEEL_SCROLL_LINES);
        }
      }
      return;
    }

    if (this.pendingArchiveConfirm) {
      if (isKeyRepeat(data) || matchesKey(data, 'ctrl+c')) return;
      const pending = this.pendingArchiveConfirm;
      const confirmed = pending.isRunning
        ? data === 'y' || data === 'Y'
        : data === 'y' || data === 'Y' || matchesKey(data, 'enter');
      this.pendingArchiveConfirm = undefined;
      if (confirmed) {
        this.onAction({
          type: 'confirm_archive_session',
          sessionCode: pending.sessionCode,
          ...(pending.reason ? { reason: pending.reason } : {}),
        });
      } else {
        this.feedback = {
          level: 'info',
          message: t('tui.inbox.archiveCancelled', { code: pending.sessionCode }),
        };
      }
      this.onChange();
      return;
    }

    if (this.pendingSubmitAction) {
      if (isKeyRepeat(data)) return;
      if (matchesKey(data, 'ctrl+n')) {
        this.clearPendingSubmitConfirm();
        this.onAction({ type: 'close' });
        return;
      }
      const handoffCount = this.data.handoffs.length;
      if (handoffCount > 1 && matchesKey(data, 'ctrl+up')) {
        this.clearPendingSubmitConfirm();
        this.selectIndex((this.selectedIdx - 1 + handoffCount) % handoffCount);
        return;
      }
      if (handoffCount > 1 && matchesKey(data, 'ctrl+down')) {
        this.clearPendingSubmitConfirm();
        this.selectIndex((this.selectedIdx + 1) % handoffCount);
        return;
      }
      for (let n = 1; n <= 9; n += 1) {
        if (
          handoffCount > 1 &&
          matchesKey(data, `alt+${n}` as Parameters<typeof matchesKey>[1]) &&
          n - 1 < handoffCount &&
          n - 1 !== this.selectedIdx
        ) {
          this.clearPendingSubmitConfirm();
          this.selectIndex(n - 1);
          return;
        }
      }
      if (this.isSubmitEnterKey(data)) {
        const pending = this.pendingSubmitAction;
        this.pendingSubmitAction = undefined;
        pending.execute();
        return;
      }
      this.clearPendingSubmitConfirm();
      this.feedback = {
        level: 'info',
        message: t('tui.inbox.submitCancelled'),
      };
      this.onChange();
      return;
    }

    if (matchesKey(data, 'ctrl+n')) {
      if (isKeyRepeat(data)) return;
      this.onAction({ type: 'close' });
      return;
    }

    const count = this.data.handoffs.length;
    if (count === 0) {
      if (matchesKey(data, 'escape') || data === 'q' || data === 'Q') {
        if (isKeyRepeat(data)) return;
        this.onAction({ type: 'close' });
      }
      return;
    }

    const selected = this.getSelectedHandoff()!;

    // Always-on Links & Commands panel (`Ctrl+L`)
    if (matchesKey(data, 'ctrl+l')) {
      if (!isKeyRepeat(data)) {
        this.toggleLinksPanel();
      }
      return;
    }

    // Always-on focus composer (`Ctrl+G`): closes links panel if open and preserves selections.
    if (matchesKey(data, 'ctrl+g')) {
      if (!isKeyRepeat(data)) {
        if (this.linksPanelOpen) {
          this.linksPanelOpen = false;
          this.feedback = undefined;
          if (this.focusArea !== 'composer') {
            this.setFocusArea('composer');
          } else {
            this.syncEditorFocus();
            this.onChange();
          }
        } else if (this.focusArea !== 'composer') {
          this.setFocusArea('composer');
        }
      }
      return;
    }

    // ---- Ctrl+L Links & Commands modal focus mode ----
    if (this.linksPanelOpen) {
      const items = this.getActionableItems();
      if (items.length === 0) {
        this.linksPanelOpen = false;
        this.syncEditorFocus();
        this.onChange();
        return;
      }
      if (this.selectedLinkIdx >= items.length) {
        this.selectedLinkIdx = items.length - 1;
      }
      if (matchesKey(data, 'escape') || data === 'q' || data === 'Q') {
        if (!isKeyRepeat(data)) {
          this.linksPanelOpen = false;
          this.feedback = undefined;
          this.syncEditorFocus();
          this.onChange();
        }
        return;
      }
      if (matchesKey(data, 'ctrl+c')) return;
      if (matchesKey(data, 'up') || data === 'k' || matchesKey(data, 'shift+tab')) {
        this.selectedLinkIdx = (this.selectedLinkIdx - 1 + items.length) % items.length;
        this.onChange();
        return;
      }
      if (matchesKey(data, 'down') || data === 'j' || matchesKey(data, 'tab')) {
        this.selectedLinkIdx = (this.selectedLinkIdx + 1) % items.length;
        this.onChange();
        return;
      }
      if (matchesKey(data, 'enter')) {
        const picked = items[this.selectedLinkIdx];
        if (picked) {
          this.triggerActionableItem(selected, picked, false);
        }
        return;
      }
      if (data === 'c' || data === 'C') {
        const picked = items[this.selectedLinkIdx];
        if (picked) {
          this.triggerActionableItem(selected, picked, true);
        }
        return;
      }
      if (data === 'o' || data === 'O') {
        const picked = items[this.selectedLinkIdx];
        if (picked) {
          this.triggerActionableItem(selected, picked, false);
        }
        return;
      }
      if (data.length === 1 && data >= '1' && data <= '9') {
        const idx = Number.parseInt(data, 10) - 1;
        if (idx < items.length) {
          this.selectedLinkIdx = idx;
          this.onChange();
        }
      }
      return;
    }

    const acOpen = this.focusArea === 'composer' && this.editor.isShowingAutocomplete();
    const pageStep = Math.max(4, this.lastDetailViewportHeight - 2);

    // Always-on context cycling (`Ctrl+O`) and secondary section fold/unfold (`Ctrl+E`)
    if (matchesKey(data, 'ctrl+o')) {
      if (!isKeyRepeat(data)) {
        this.cycleViewMode();
      }
      return;
    }
    if (matchesKey(data, 'ctrl+e')) {
      if (!isKeyRepeat(data)) {
        this.toggleSecondaryCollapsed();
      }
      return;
    }
    if (matchesKey(data, 'ctrl+r')) {
      if (!isKeyRepeat(data)) {
        this.applyPendingSummaryUpdate();
      }
      return;
    }

    // Always-on detail scrolling (`Shift+↑/↓` anytime; `PgUp/PgDn` whenever autocomplete is closed)
    if (matchesKey(data, 'shift+down')) {
      this.scrollDetail(2);
      return;
    }
    if (matchesKey(data, 'shift+up')) {
      this.scrollDetail(-2);
      return;
    }
    if (!acOpen && matchesKey(data, 'pageDown')) {
      this.scrollDetail(pageStep);
      return;
    }
    if (!acOpen && matchesKey(data, 'pageUp')) {
      this.scrollDetail(-pageStep);
      return;
    }

    // Always-on pending task switching (`Ctrl+↑/↓` and `Alt+1..9`)
    if (matchesKey(data, 'ctrl+up')) {
      if (count > 1) {
        this.selectIndex((this.selectedIdx - 1 + count) % count);
      } else {
        this.scrollDetail(-1);
      }
      return;
    }
    if (matchesKey(data, 'ctrl+down')) {
      if (count > 1) {
        this.selectIndex((this.selectedIdx + 1) % count);
      } else {
        this.scrollDetail(1);
      }
      return;
    }
    for (let n = 1; n <= 9; n += 1) {
      if (matchesKey(data, `alt+${n}` as Parameters<typeof matchesKey>[1])) {
        if (n - 1 < count) {
          this.selectIndex(n - 1);
        }
        return;
      }
    }

    // ---- Quick Action Bar focus mode ----
    if (this.focusArea === 'actions') {
      if (matchesKey(data, 'escape')) {
        if (isKeyRepeat(data)) return;
        if (this.hasAnySelection()) {
          this.clearAllSelections();
          this.feedback = undefined;
          this.onChange();
          return;
        }
        if (this.editor.getText().length > 0) {
          this.setFocusArea('composer');
        } else {
          this.onAction({ type: 'close' });
        }
        return;
      }
      if (matchesKey(data, 'ctrl+c')) {
        return;
      }
      if (data === 'i' || data === 'I') {
        this.setFocusArea('composer');
        return;
      }
      if (
        data === '/' ||
        data === '$' ||
        data === '@' ||
        data === '!' ||
        data === QUICK_PROMPT_PREFIX
      ) {
        this.setFocusArea('composer');
        this.forwardComposerEditorInput(data);
        return;
      }

      const actions = this.getEffectiveQuickActions(selected);
      this.pruneSelections(actions);
      const slotCount = this.getQuickBarSlotCount(actions);
      if (matchesKey(data, 'tab')) {
        if (slotCount === 0 || this.actionTabVisited.size >= slotCount) {
          this.clearAllSelections();
          this.setFocusArea('composer');
        } else {
          this.selectedActionIdx = (this.selectedActionIdx + 1) % slotCount;
          this.actionTabVisited.add(this.selectedActionIdx);
          this.onChange();
        }
        return;
      }
      if (matchesKey(data, 'shift+tab')) {
        if (slotCount === 0 || this.actionTabVisited.size >= slotCount) {
          this.clearAllSelections();
          this.setFocusArea('composer');
        } else {
          this.selectedActionIdx = (this.selectedActionIdx - 1 + slotCount) % slotCount;
          this.actionTabVisited.add(this.selectedActionIdx);
          this.onChange();
        }
        return;
      }
      if (matchesKey(data, 'left') || data === 'h') {
        if (slotCount > 0) {
          this.selectedActionIdx = (this.selectedActionIdx - 1 + slotCount) % slotCount;
          this.actionTabVisited.add(this.selectedActionIdx);
          this.onChange();
        }
        return;
      }
      if (matchesKey(data, 'right') || data === 'l') {
        if (slotCount > 0) {
          this.selectedActionIdx = (this.selectedActionIdx + 1) % slotCount;
          this.actionTabVisited.add(this.selectedActionIdx);
          this.onChange();
        }
        return;
      }
      if (data === ' ') {
        const slot = this.resolveSlotAt(actions, this.selectedActionIdx);
        if (slot?.kind === 'custom_input') {
          this.toggleCustomInputSelection(actions);
          return;
        }
        if (slot?.kind === 'suggestion') {
          this.toggleReplySelection(slot.action, actions);
        }
        return;
      }
      if (matchesKey(data, 'enter')) {
        if (isKeyRepeat(data)) return;
        const focusedSlot = this.resolveSlotAt(actions, this.selectedActionIdx);
        if (focusedSlot?.kind === 'system') {
          this.executeBarAction(selected, focusedSlot.action);
          return;
        }
        if (this.customInputSelected) {
          const note = this.getExpandedEditorText().trim();
          if (!note) {
            this.feedback = {
              level: 'info',
              message: t('tui.inbox.customInputEmptyPrompt'),
            };
            this.setFocusArea('composer');
            return;
          }
          this.submitComposerInput(selected, note, {
            clearCustomInputOnCommit: true,
            alreadyClearedByEditor: false,
          });
          return;
        }
        if (this.selectedReplyIds.size > 0) {
          this.submitSelectedReplies(selected, actions);
          return;
        }
        if (focusedSlot?.kind === 'custom_input') {
          this.toggleCustomInputSelection(actions);
          return;
        }
        if (focusedSlot?.kind === 'suggestion') {
          this.executeQuickAction(selected, focusedSlot.action);
          return;
        }
        this.feedback = {
          level: 'warn',
          message: t('tui.inbox.noSelectionPaused'),
        };
        this.onChange();
        return;
      }
      if (matchesKey(data, 'up') || data === 'k') {
        this.scrollDetail(-1);
        return;
      }
      if (matchesKey(data, 'down') || data === 'j') {
        this.scrollDetail(1);
        return;
      }
      if (data === '[') {
        this.scrollDetail(-pageStep);
        return;
      }
      if (data === ']') {
        this.scrollDetail(pageStep);
        return;
      }
      if (data === 'e' || data === 'E') {
        this.cycleViewMode();
        return;
      }
      if (data.length === 1) {
        const lower = data.toLowerCase();
        const parts = this.partitionQuickActions(actions);
        if (lower === 'c' && parts.hasCustomInput) {
          this.toggleCustomInputSelection(actions);
          return;
        }
        const sugIdx = parts.suggestions.findIndex(
          (act) => actionKeyHint(act).toLowerCase() === lower,
        );
        if (sugIdx >= 0) {
          const sugAction = parts.suggestions[sugIdx]!;
          if (getQuickActionMultiSelectGroup(sugAction) !== undefined) {
            this.selectedActionIdx = sugIdx;
            this.actionTabVisited.add(this.selectedActionIdx);
            this.toggleReplySelection(sugAction, actions);
          } else {
            this.clearAllSelections();
            this.selectedActionIdx = sugIdx;
            this.actionTabVisited.add(this.selectedActionIdx);
            this.feedback = undefined;
            this.onChange();
          }
          return;
        }
        const sysIdx = parts.systemActions.findIndex(
          (act) => actionKeyHint(act).toLowerCase() === lower,
        );
        if (sysIdx >= 0) {
          this.clearAllSelections();
          this.selectedActionIdx = parts.systemOffset + sysIdx;
          this.actionTabVisited.add(this.selectedActionIdx);
          this.feedback = undefined;
          this.onChange();
        }
      }
      return;
    }

    // ---- Always-On Composer focus mode (default) ----
    if (matchesKey(data, 'escape')) {
      if (acOpen) {
        handleOrcEditorInput(this.editor, data, {
          skillNames: this.skillNames,
          ...(this.autocompleteProvider ? { autocompleteProvider: this.autocompleteProvider } : {}),
        });
        this.onChange();
        return;
      }
      if (isKeyRepeat(data)) return;
      if (this.customInputSelected) {
        this.customInputSelected = false;
        this.feedback = undefined;
        this.setFocusArea('actions');
        return;
      }
      this.onAction({ type: 'close' });
      return;
    }

    if (matchesKey(data, 'ctrl+c')) {
      if (isKeyRepeat(data)) return;
      if (this.editor.getText().length > 0 || acOpen) {
        this.editor.setText('');
        this.draftByWorkSessionId.delete(selected.workSessionId);
        this.onChange();
      }
      return;
    }

    if (matchesKey(data, 'shift+tab')) {
      if (!isKeyRepeat(data)) {
        const actions = this.getEffectiveQuickActions(selected);
        if (this.getQuickBarSlotCount(actions) > 0) {
          this.setFocusArea('actions');
        }
      }
      return;
    }

    const isEmpty = this.editor.getText().length === 0;
    if (!acOpen && isEmpty) {
      if (matchesKey(data, 'tab')) {
        const actions = this.getEffectiveQuickActions(selected);
        if (this.getQuickBarSlotCount(actions) > 0) {
          this.setFocusArea('actions');
        }
        return;
      }
      if (matchesKey(data, 'left')) {
        this.cycleViewMode(-1);
        return;
      }
      if (matchesKey(data, 'right')) {
        this.cycleViewMode(1);
        return;
      }
      if (matchesKey(data, 'up')) {
        if (count > 1) {
          this.selectIndex((this.selectedIdx - 1 + count) % count);
        } else {
          this.scrollDetail(-1);
        }
        return;
      }
      if (matchesKey(data, 'down')) {
        if (count > 1) {
          this.selectIndex((this.selectedIdx + 1) % count);
        } else {
          this.scrollDetail(1);
        }
        return;
      }
    }

    if (acOpen && this.isSubmitEnterKey(data) && isKeyRepeat(data)) {
      return;
    }

    if (!acOpen && this.isSubmitEnterKey(data) && !this.isBackslashNewlinePending()) {
      if (isKeyRepeat(data)) return;
      const trimmed = this.getExpandedEditorText().trim();
      if (!trimmed) return;
      this.submitComposerInput(selected, trimmed, {
        clearCustomInputOnCommit: this.customInputSelected,
        alreadyClearedByEditor: false,
      });
      return;
    }

    this.forwardComposerEditorInput(data);
  }

  private renderChipRow(
    prefix: string,
    chips: readonly string[],
    hintSuffix: string,
    innerWidth: number,
    focusChipIdx: number,
  ): string {
    const hintW = visibleWidth(hintSuffix);
    const prefixW = visibleWidth(prefix);
    const includeHint = innerWidth >= 56;
    const chipBudget = Math.max(12, innerWidth - prefixW - (includeHint ? hintW : 0));

    const renderedChips: string[] = [];
    let used = 0;
    let startIdx = 0;
    if (focusChipIdx > 0 && focusChipIdx < chips.length) {
      let windowWidth = visibleWidth(chips[focusChipIdx]!);
      startIdx = focusChipIdx;
      while (startIdx > 0) {
        const prevW = visibleWidth(chips[startIdx - 1]!) + 1;
        if (windowWidth + prevW > chipBudget) break;
        startIdx -= 1;
        windowWidth += prevW;
      }
    }

    for (let i = startIdx; i < chips.length; i += 1) {
      const chip = chips[i]!;
      const sep = renderedChips.length > 0 ? 1 : 0;
      const w = visibleWidth(chip);
      if (renderedChips.length > 0 && used + sep + w > chipBudget) {
        if (used + 2 <= chipBudget) {
          renderedChips.push(palette.subtle('…'));
        }
        break;
      }
      renderedChips.push(chip);
      used += sep + w;
    }

    const leftPart = `${prefix}${renderedChips.join(' ')}`;
    return includeHint
      ? joinLeftRight(leftPart, hintSuffix.trimStart(), innerWidth)
      : fitWidth(leftPart, innerWidth);
  }

  private renderQuickActionBarLines(
    selected: SessionHandoffView,
    innerWidth: number,
  ): string[] {
    const actions = this.getEffectiveQuickActions(selected);
    this.pruneSelections(actions);
    const parts = this.partitionQuickActions(actions, this.getPendingApproval(selected));
    const barFocused = this.focusArea === 'actions';
    const focusedSlot = barFocused ? this.resolveSlotAt(actions, this.selectedActionIdx) : undefined;
    const armedConfirm = this.pendingSubmitAction?.confirm;
    const armedActionIds = new Set(armedConfirm?.armedActionIds ?? []);
    const armedCustomInput = Boolean(armedConfirm?.armedCustomInput);
    const rows: string[] = [];

    // Row 1 (conditional): Inferred disposition / post-completion choices + Custom input
    if (parts.suggestions.length > 0) {
      const sugRowFocused =
        barFocused &&
        (focusedSlot?.kind === 'suggestion' || focusedSlot?.kind === 'custom_input');
      const checkedCount = this.selectedReplyIds.size + (this.customInputSelected ? 1 : 0);

      let prefix: string;
      let hintSuffix: string;
      if (this.customInputSelected && !barFocused) {
        if (this.selectedReplyIds.size > 0) {
          prefix = palette.bold(
            palette.ok(
              t('tui.inbox.quickBarCustomInputCombo', { count: this.selectedReplyIds.size }),
            ),
          );
          hintSuffix = palette.info(t('tui.inbox.quickBarHintCustomInput'));
        } else {
          prefix = palette.bold(palette.ok(t('tui.inbox.quickBarCustomInputOnly')));
          hintSuffix = palette.info(t('tui.inbox.quickBarHintCustomInputOnly'));
        }
      } else if (checkedCount > 0) {
        prefix = sugRowFocused
          ? palette.bold(palette.ok(t('tui.inbox.quickBarSelectedActive', { count: checkedCount })))
          : palette.ok(t('tui.inbox.quickBarSelectedIdle', { count: checkedCount }));
        hintSuffix = sugRowFocused
          ? palette.subtle(t('tui.inbox.quickBarHintSelected'))
          : palette.subtle(t('tui.inbox.quickBarHintSelectedIdle'));
      } else {
        prefix = sugRowFocused
          ? palette.bold(palette.task(t('tui.inbox.quickBarActive')))
          : palette.muted(t('tui.inbox.quickBarIdle'));
        hintSuffix = sugRowFocused
          ? palette.subtle(t('tui.inbox.quickBarHintMulti'))
          : palette.subtle('  (Shift+Tab)');
      }

      const sugChips = parts.suggestions.map((action, idx) =>
        formatActionChip(
          action,
          idx === this.selectedActionIdx,
          sugRowFocused,
          this.selectedReplyIds.has(action.id),
          armedActionIds.has(action.id),
        ),
      );
      if (parts.hasCustomInput) {
        sugChips.push(
          formatCustomInputChip(
            this.selectedActionIdx === parts.customInputIdx,
            sugRowFocused,
            this.customInputSelected,
            armedCustomInput,
          ),
        );
      }

      const firstArmedSugIdx = parts.suggestions.findIndex((a) => armedActionIds.has(a.id));
      const focusChipIdx = sugRowFocused
        ? this.selectedActionIdx
        : firstArmedSugIdx >= 0
          ? firstArmedSugIdx
          : armedCustomInput && parts.hasCustomInput
            ? parts.customInputIdx
            : this.customInputSelected && parts.hasCustomInput
              ? parts.customInputIdx
              : -1;
      rows.push(this.renderChipRow(prefix, sugChips, hintSuffix, innerWidth, focusChipIdx));
    }

    // Row 2 (always independent): System / Session Actions (never mixed with inferred dispositions)
    if (parts.systemActions.length > 0) {
      const sysRowFocused = barFocused && focusedSlot?.kind === 'system';
      const prefix = sysRowFocused
        ? palette.bold(palette.task(t('tui.inbox.systemBarActive')))
        : palette.muted(t('tui.inbox.systemBarIdle'));
      const hintSuffix = sysRowFocused
        ? palette.subtle(t('tui.inbox.systemBarHint'))
        : parts.suggestions.length === 0
          ? palette.subtle('  (Shift+Tab)')
          : '';
      const sysChips = parts.systemActions.map((action, idx) =>
        formatActionChip(
          action,
          parts.systemOffset + idx === this.selectedActionIdx,
          sysRowFocused,
          false,
          armedActionIds.has(action.id),
        ),
      );
      const firstArmedSysIdx = parts.systemActions.findIndex((a) => armedActionIds.has(a.id));
      const focusChipIdx = sysRowFocused
        ? this.selectedActionIdx - parts.systemOffset
        : firstArmedSysIdx;
      rows.push(this.renderChipRow(prefix, sysChips, hintSuffix, innerWidth, focusChipIdx));
    }

    return rows;
  }

  private renderQuickActionPreviewLine(
    selected: SessionHandoffView,
    innerWidth: number,
  ): string {
    const actions = this.getEffectiveQuickActions(selected);
    this.pruneSelections(actions);
    if (this.getQuickBarSlotCount(actions) === 0) return '';

    const focusedSlot = this.resolveSlotAt(actions, this.selectedActionIdx);
    if (focusedSlot?.kind === 'system') {
      const desc = sanitizeInlineText(focusedSlot.action.description ?? focusedSlot.action.label);
      const badges = formatActionPreviewBadges([focusedSlot.action]);
      const body = t('tui.inbox.actionPreviewRun', { label: focusedSlot.action.label, preview: desc });
      return fitWidth(
        palette.muted(badges ? `${badges} ${body}` : body),
        innerWidth,
      );
    }

    if (focusedSlot?.kind === 'custom_input') {
      const customNote = sanitizeInlineText(this.getExpandedEditorText().trim());
      const preview = customNote
        ? t('tui.inbox.actionPreviewSend', { preview: customNote })
        : t('tui.inbox.customInputEmptyPrompt');
      return fitWidth(palette.info(preview), innerWidth);
    }

    if (this.selectedReplyIds.size > 0) {
      const pickedReplies = actions.filter(
        (a) => a.kind === 'reply' && this.selectedReplyIds.has(a.id),
      );
      if (pickedReplies.length > 0) {
        const composed = composeQuickReplySubmission(
          pickedReplies,
          this.customInputSelected ? this.getExpandedEditorText().trim() || undefined : undefined,
        );
        const rawPreview = sanitizeInlineText(
          composed?.prompt ?? pickedReplies.map((a) => a.label).join(' + '),
        );
        const badges = formatActionPreviewBadges(pickedReplies);
        const label =
          pickedReplies.length === 1
            ? t('tui.inbox.actionPreviewSend', { preview: rawPreview })
            : t('tui.inbox.actionPreviewSendMulti', {
                count: pickedReplies.length,
                preview: rawPreview,
              });
        return fitWidth(palette.info(badges ? `${badges} ${label}` : label), innerWidth);
      }
      const pickedPost = actions.filter(
        (a) => isPostCompletionQuickAction(a) && this.selectedReplyIds.has(a.id),
      );
      if (pickedPost.length > 0) {
        const label = t('tui.inbox.actionPreviewSendMulti', {
          count: pickedPost.length,
          preview: pickedPost.map((a) => a.label).join(' + '),
        });
        return fitWidth(palette.info(label), innerWidth);
      }
    }

    if (focusedSlot?.kind === 'suggestion') {
      const action = focusedSlot.action;
      const badges = formatActionPreviewBadges([action]);
      if (action.kind === 'reply') {
        const preview = sanitizeInlineText(action.prompt ?? action.label);
        const body = t('tui.inbox.actionPreviewSend', { preview });
        return fitWidth(palette.info(badges ? `${badges} ${body}` : body), innerWidth);
      }
      const desc = sanitizeInlineText(action.description ?? action.label);
      const body = t('tui.inbox.actionPreviewRun', { label: action.label, preview: desc });
      const style =
        action.kind === 'local_delivery' || action.kind === 'complete'
          ? palette.ok
          : palette.info;
      return fitWidth(style(badges ? `${badges} ${body}` : body), innerWidth);
    }

    return fitWidth(palette.subtle(t('tui.inbox.actionPreviewSelectHint')), innerWidth);
  }

  private buildComposerSectionLines(
    selected: SessionHandoffView,
    innerWidth: number,
    maxComposerRows: number,
  ): string[] {
    const out: string[] = [];
    const safeInner = Math.max(16, innerWidth);
    const frameInner = Math.max(8, safeInner - 4); // '│ ' + content + ' │'
    const contentAvail = Math.max(6, frameInner - 2); // '› ' / '· '
    const rawEditorLines = this.editor.render(contentAvail);
    const { bodyLines: rawBodyLines, autocompleteLines: rawAcLines } = splitEditorRenderLines(
      rawEditorLines,
      EDITOR_BORDER_SENTINEL,
    );

    const hasAutocomplete = rawAcLines.length > 0;
    const isEmpty = this.editor.getText().length === 0;
    const isFocused = this.focusArea === 'composer';
    const composerArmed = Boolean(this.pendingSubmitAction?.confirm.armedComposerInput && !isEmpty);
    const borderFn = composerArmed ? palette.stuck : isFocused ? palette.taskBorder : palette.border;
    const shellTag = this.data.hasPendingShellContext
      ? ` ${palette.info('· 📎shell')}`
      : '';
    const leftTop = composerArmed
      ? `${palette.confirmPill(` ${t('tui.inbox.chatTitle', { code: selected.sessionCode })} `)}${shellTag}`
      : `${palette.bold(isFocused ? palette.task(t('tui.inbox.chatTitle', { code: selected.sessionCode })) : palette.muted(t('tui.inbox.chatTitleIdle', { code: selected.sessionCode })))}${shellTag}`;
    const rightTop = palette.subtle(t('tui.inbox.composerRightTop'));

    out.push(
      buildEmbeddedBorderLine({
        width: safeInner,
        leftCorner: '╭',
        rightCorner: '╮',
        leftLabel: leftTop,
        rightLabel: rightTop,
        borderFn,
      }),
    );

    // Reserve rows for autocomplete (when open) + bottom frame border (1)
    const minAcRows = hasAutocomplete ? Math.min(rawAcLines.length + 2, 5) : 0;
    const maxBodyBudget = Math.max(
      1,
      Math.min(3, maxComposerRows - 2 - (hasAutocomplete ? minAcRows : 0)),
    );
    const effectiveBody = rawBodyLines.length > 0 ? rawBodyLines : [''];
    const { lines: visibleBody, startIdx } = clampEditorBodyWindow(effectiveBody, maxBodyBudget);

    const activeCommandNames = resolveProviderCommandNames(
      this.autocompleteProvider,
      this.commandNames,
    );
    const activeQuickPromptNames = resolveProviderQuickPromptNames(
      this.autocompleteProvider,
      this.quickPromptNames,
    );
    for (let i = 0; i < visibleBody.length; i += 1) {
      const absIdx = startIdx + i;
      if (composerArmed) {
        const plainPrefix = absIdx === 0 ? '› ' : '· ';
        // eslint-disable-next-line no-control-regex
        const plainContent = visibleBody[i]!.replace(/\x1b\[[0-9;]*m/gu, '');
        const armedLine = palette.confirmPill(fitWidth(`${plainPrefix}${plainContent}`, frameInner));
        out.push(fitWidth(`${borderFn('│')} ${armedLine} ${borderFn('│')}`, safeInner));
        continue;
      }
      const prefix = absIdx === 0 ? (isFocused ? palette.task('› ') : palette.subtle('› ')) : palette.faint('· ');
      let content = visibleBody[i]!;
      if (isEmpty && absIdx === 0) {
        const placeholder = palette.faint(
          isFocused
            ? this.customInputSelected
              ? this.selectedReplyIds.size > 0
                ? t('tui.inbox.composerPlaceholderCustomInputCombo', {
                    count: this.selectedReplyIds.size,
                  })
                : t('tui.inbox.composerPlaceholderCustomInput')
              : t('tui.inbox.composerPlaceholderActive')
            : t('tui.inbox.composerPlaceholderIdle'),
        );
        content = fitWidth(`${content.trimEnd()} ${placeholder}`, contentAvail);
      } else {
        content = highlightSkillTokensInEditorLine(content, this.skillNames, {
          commandNames: activeCommandNames,
          quickPromptNames: activeQuickPromptNames,
          allowCommandAtLineStart: absIdx === 0,
        });
        content = fitWidth(content, contentAvail);
      }
      out.push(fitWidth(`${borderFn('│')} ${prefix}${content} ${borderFn('│')}`, safeInner));
    }

    const bottomLeft = palette.subtle(t('tui.inbox.composerBottomLeft'));
    const bottomRight = palette.subtle(t('tui.inbox.composerBottomRight'));
    out.push(
      buildEmbeddedBorderLine({
        width: safeInner,
        leftCorner: '╰',
        rightCorner: '╯',
        leftLabel: bottomLeft,
        rightLabel: bottomRight,
        borderFn,
      }),
    );

    const remainingRows = Math.max(0, maxComposerRows - out.length);
    if (hasAutocomplete && remainingRows >= 3) {
      const maxAcItems = Math.max(1, Math.min(rawAcLines.length, remainingRows - 2, 5));
      out.push(
        buildEmbeddedBorderLine({
          width: safeInner,
          leftCorner: '╭',
          rightCorner: '╮',
          leftLabel: palette.subtle(t('tui.inbox.completionsHeader')),
          borderFn: palette.border,
        }),
      );
      for (const acLine of rawAcLines.slice(0, maxAcItems)) {
        out.push(
          fitWidth(
            `${palette.border('│')} ${fitWidth(acLine, frameInner)} ${palette.border('│')}`,
            safeInner,
          ),
        );
      }
      out.push(
        buildEmbeddedBorderLine({
          width: safeInner,
          leftCorner: '╰',
          rightCorner: '╯',
          borderFn: palette.border,
        }),
      );
    }

    return out;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(46, width);
    const padX = safeWidth >= 60 ? 2 : 1;
    const innerWidth = Math.max(30, safeWidth - 2 - padX * 2);
    const maxHeight = Math.max(16, this.maxHeightProvider?.() ?? 32);
    const innerBudget = Math.max(12, maxHeight - 2);
    const lines: string[] = [];

    const count = this.data.handoffs.length;
    if (count === 0) {
      this.tabHitZones = [];
      this.linkHitZones = [];
      this.linksPanelHitZones = [];
      this.listHitZones = [];
      this.composerHitZone = undefined;
      this.secondaryToggleRow = undefined;
      lines.push('');
      lines.push(palette.ink(t('tui.inbox.emptyTitle')));
      lines.push(palette.muted(t('tui.inbox.emptyDesc')));
      if (this.feedback) {
        lines.push('');
        lines.push(fitWidth(formatFeedbackLine(this.feedback), innerWidth));
      }
      while (lines.length < innerBudget) {
        lines.push('');
      }
      return renderPanel({
        width: safeWidth,
        lines: lines.slice(0, innerBudget),
        leftTitle: `${palette.amberPill(' ✦ Session Inbox ')} ${palette.muted(`(${this.data.domainSlug})`)}`,
        rightTitle: palette.muted(t('tui.inbox.emptyRightTitle')),
        leftFooter: palette.subtle(t('tui.inbox.emptyFooter')),
        borderFn: palette.task,
        paddingX: padX,
        opaqueBg: true,
        bgCode: palette.backdropBgCode,
      });
    }

    const acOpen = this.focusArea === 'composer' && this.editor.isShowingAutocomplete();

    if (this.pendingArchiveConfirm) {
      const pending = this.pendingArchiveConfirm;
      const cleanTitle = sanitizeInlineText(pending.sessionTitle);
      if (pending.isRunning) {
        const detail = pending.runningDetail ? ` (${sanitizeInlineText(pending.runningDetail)})` : '';
        const warnText = t('tui.inbox.archiveConfirmRunning', {
          code: pending.sessionCode,
          title: cleanTitle,
          detail,
        });
        const keyHint = t('tui.inbox.archiveConfirmRunningKeys');
        for (const line of wrapTextWithAnsi(palette.bold(palette.err(warnText)), innerWidth)) {
          lines.push(fitWidth(line, innerWidth));
        }
        lines.push(fitWidth(palette.warn(keyHint), innerWidth));
      } else {
        const reasonTag = pending.reason ? ` · ${sanitizeInlineText(pending.reason)}` : '';
        const confirmText = t('tui.inbox.archiveConfirm', {
          code: pending.sessionCode,
          title: cleanTitle,
          reason: reasonTag,
        });
        for (const line of wrapTextWithAnsi(palette.bold(palette.warn(confirmText)), innerWidth)) {
          lines.push(fitWidth(line, innerWidth));
        }
      }
    } else if (this.pendingSubmitAction) {
      const pending = this.pendingSubmitAction.confirm;
      const cleanLabel = sanitizeInlineText(pending.label);
      const detailSuffix = pending.detail ? ` · ${sanitizeInlineText(pending.detail)}` : '';
      const confirmText = t('tui.inbox.submitConfirm', {
        label: cleanLabel,
        detail: detailSuffix,
      });
      const wrapWidth = Math.max(1, innerWidth - 2);
      for (const wrapped of wrapTextWithAnsi(confirmText, wrapWidth)) {
        lines.push(palette.confirmPill(fitWidth(` ${wrapped}`, innerWidth)));
      }
    } else if (this.feedback) {
      lines.push(fitWidth(formatFeedbackLine(this.feedback), innerWidth));
    } else if (this.hasPendingSummaryUpdate()) {
      lines.push(
        fitWidth(
          `${palette.info('✦')} ${palette.info(t('tui.inbox.enrichedReadyHint'))}`,
          innerWidth,
        ),
      );
    }
    if (lines.length > 0) {
      lines.push(palette.border('─'.repeat(innerWidth)));
    }

    const selected = this.getSelectedHandoff()!;
    const detail = this.resolveDetailMarkdown(selected);
    this.tabHitZones = [];
    this.linkHitZones = [];
    this.linksPanelHitZones = [];
    this.listHitZones = [];
    this.composerHitZone = undefined;
    this.secondaryToggleRow = undefined;

    // ---- Ctrl+L Links & Commands panel view ----
    if (this.linksPanelOpen) {
      const items = this.getActionableItems();
      if (items.length === 0) {
        this.linksPanelOpen = false;
      } else {
        if (this.selectedLinkIdx >= items.length) {
          this.selectedLinkIdx = items.length - 1;
        }
        const headerLine = joinLeftRight(
          `${palette.info('▌')} ${palette.bold(palette.info(t('tui.inbox.linksHeader', { count: items.length })))}`,
          palette.subtle(t('tui.inbox.linksHint')),
          innerWidth,
        );
        lines.push(headerLine);
        lines.push('');

        const availRows = Math.max(4, innerBudget - lines.length);
        const rowsPerItem = 2;
        const maxVisibleItems = Math.max(1, Math.floor(availRows / rowsPerItem));
        if (this.selectedLinkIdx < this.linksScrollOffset) {
          this.linksScrollOffset = this.selectedLinkIdx;
        } else if (this.selectedLinkIdx >= this.linksScrollOffset + maxVisibleItems) {
          this.linksScrollOffset = this.selectedLinkIdx - maxVisibleItems + 1;
        }
        const visibleSlice = items.slice(
          this.linksScrollOffset,
          this.linksScrollOffset + maxVisibleItems,
        );
        const contentLeftCol = 1 + padX;
        const contentRightCol = safeWidth - 2 - padX;

        for (let i = 0; i < visibleSlice.length; i += 1) {
          const item = visibleSlice[i]!;
          const absIdx = this.linksScrollOffset + i;
          const isSel = absIdx === this.selectedLinkIdx;
          const pointer = isSel ? palette.bold(palette.task('▸')) : ' ';
          const num = absIdx < 9 ? palette.muted(`${absIdx + 1}`) : ' ';
          const cat = formatActionableCategoryTag(item.category);
          const detailSuffix = item.detail ? ` ${palette.muted(`(${sanitizeInlineText(item.detail)})`)}` : '';
          const titleRow = `${pointer}${num} ${cat} ${isSel ? palette.bold(palette.brightInk(sanitizeInlineText(item.label))) : palette.ink(sanitizeInlineText(item.label))}${detailSuffix}`;
          const valueRow =
            item.kind === 'url'
              ? `     ${palette.info(sanitizeInlineText(item.value))}`
              : `     ${palette.code(sanitizeInlineText(item.value))}`;
          const row1PanelIdx = 1 + lines.length;
          const fittedTitle = fitWidth(titleRow, innerWidth);
          lines.push(isSel ? palette.selectedRow(fittedTitle) : fittedTitle);
          const row2PanelIdx = 1 + lines.length;
          const fittedValue = fitWidth(valueRow, innerWidth);
          lines.push(isSel ? palette.selectedRow(fittedValue) : fittedValue);
          this.linksPanelHitZones.push(
            { itemIndex: absIdx, row: row1PanelIdx, minCol: contentLeftCol, maxCol: contentRightCol },
            { itemIndex: absIdx, row: row2PanelIdx, minCol: contentLeftCol, maxCol: contentRightCol },
          );
        }

        const summarizedCount = this.data.handoffs.filter((h) => Boolean(h.digestedSessionId)).length;
        const sumHint =
          summarizedCount > 0
            ? t('tui.inbox.summarizedCount', { done: summarizedCount, total: count })
            : '';
        const busyHint = this.data.busy ? ` · ${palette.warn(t('tui.inbox.mainBusy'))}` : '';
        const leftTitle = `${palette.amberPill(' ✦ Session Inbox ')} ${palette.muted(t('tui.inbox.titleCount', { count, domain: this.data.domainSlug, sumHint }))}${busyHint}`;
        while (lines.length < innerBudget) {
          lines.push('');
        }
        return renderPanel({
          width: safeWidth,
          lines: lines.slice(0, innerBudget),
          leftTitle,
          rightTitle: palette.muted(`${selected.sessionCode} · Ctrl+L`),
          leftFooter: palette.info(t('tui.inbox.linksFooter')),
          borderFn: palette.info,
          paddingX: padX,
          opaqueBg: true,
          bgCode: palette.backdropBgCode,
        });
      }
    }

    // Build bottom chrome: [divider + multi-task list (when count > 1)] + [divider + Quick/System Action Bars + optional 1-line action preview + Always-On Composer]
    const minDetailRows = acOpen ? 2 : 4;
    let headerReserve = acOpen && innerBudget < 22 ? 1 : 2;
    const showActionPreview = this.focusArea === 'actions';
    const quickBarLines = this.renderQuickActionBarLines(selected, innerWidth);
    const actionBarRows = 1 + quickBarLines.length + (showActionPreview ? 1 : 0);

    // Multi-task compact selector list positioned below detail body and directly above quick actions + composer
    const multiTaskBlockLines: string[] = [];
    let multiTaskListStart = 0;
    let multiTaskVisibleCount = 0;
    if (count > 1) {
      const minRequiredWithoutList = lines.length + headerReserve + minDetailRows + actionBarRows + 3;
      const availForList = innerBudget - minRequiredWithoutList - 1;
      const maxListCap = acOpen ? 2 : 4;
      const maxListRows =
        availForList > 0
          ? Math.min(count, maxListCap, Math.max(1, Math.floor(innerBudget * 0.22)), availForList)
          : 0;
      if (maxListRows > 0) {
        const listStart = Math.max(
          0,
          Math.min(this.selectedIdx - Math.floor(maxListRows / 2), count - maxListRows),
        );
        const visibleList = this.data.handoffs.slice(listStart, listStart + maxListRows);
        multiTaskListStart = listStart;
        multiTaskVisibleCount = visibleList.length;
        multiTaskBlockLines.push(palette.border('─'.repeat(innerWidth)));
        for (let i = 0; i < visibleList.length; i += 1) {
          const h = visibleList[i]!;
          const absIdx = listStart + i;
          const isSel = absIdx === this.selectedIdx;
          const pointer = isSel ? palette.bold(palette.task('▸')) : ' ';
          const num = absIdx < 9 ? palette.muted(`${absIdx + 1}`) : ' ';
          const hasApproval = Boolean(this.getPendingApproval(h));
          const icon = outcomeIcon(h, hasApproval);
          const code = palette.bold(
            isSel ? palette.task(h.sessionCode) : palette.brightInk(h.sessionCode),
          );
          const tag = outcomeTag(h, hasApproval);
          const sumTag = h.digestedSessionId ? ` ${palette.ok(t('tui.inbox.summarizedTag'))}` : '';
          const age = (isSel ? palette.muted : palette.subtle)(formatRelativeTime(h.createdAt));
          const title = sanitizeInlineText(h.sessionTitle);
          const row = `${pointer}${num} ${icon} ${code} [${tag}]${sumTag} ${isSel ? palette.brightInk(title) : palette.ink(title)} ${palette.subtle('·')} ${age}`;
          const fitted = fitWidth(row, innerWidth);
          multiTaskBlockLines.push(isSel ? palette.selectedRow(fitted) : fitted);
        }
      }
    }

    const maxComposerRows = Math.max(
      3,
      innerBudget - lines.length - headerReserve - minDetailRows - multiTaskBlockLines.length - actionBarRows,
    );
    const actionPreviewLine = showActionPreview
      ? this.renderQuickActionPreviewLine(selected, innerWidth)
      : '';
    const composerLines = this.buildComposerSectionLines(selected, innerWidth, maxComposerRows);
    const bottomBlock = [
      ...multiTaskBlockLines,
      palette.border('─'.repeat(innerWidth)),
      ...quickBarLines,
      ...(actionPreviewLine ? [actionPreviewLine] : []),
      ...composerLines,
    ];
    if (innerBudget - lines.length - headerReserve - bottomBlock.length < 1 && headerReserve > 1) {
      headerReserve = 1;
    }

    // Render scrollable detail lines (direct raw reply + quick actions vs task context)
    const selectedPendingApproval = this.getPendingApproval(selected);
    let renderedDetailLines: string[];
    if (detail.activeMode === 'full') {
      const quickActions = this.getEffectiveQuickActions(selected);
      const replyKey = quickActions
        .filter((a) => a.kind === 'reply')
        .map((a) => `${a.id}:${a.label}:${a.description ?? ''}:${a.recommended ? '1' : '0'}`)
        .join('|');
      const noColorKey = Boolean(process.env['NO_COLOR']) || process.env['TERM'] === 'dumb' ? '1' : '0';
      const delivKey = (selected.structuredSummary?.deliverables ?? [])
        .map((d) => `${d.label}:${d.url}`)
        .join('|');
      const approvalKey = selectedPendingApproval
        ? `${selectedPendingApproval.requestId}:${selectedPendingApproval.toolName}:${selectedPendingApproval.dangerCategory ?? ''}:${selectedPendingApproval.dangerReason ?? ''}:${selectedPendingApproval.targetSummary}:${selectedPendingApproval.taskKey ?? ''}:${selectedPendingApproval.isLive ? '1' : '0'}`
        : '';
      const summaryCacheKey = `${selected.id}:${selected.outcome}:${selected.currentSessionStatus}:${innerWidth}:${noColorKey}:${delivKey}:${detail.replyMarkdown}:${selected.artifacts.join(',')}:${replyKey}:${approvalKey}`;
      if (this.summaryLinesCache && this.summaryLinesCache.key === summaryCacheKey) {
        renderedDetailLines = [...this.summaryLinesCache.lines];
      } else {
        renderedDetailLines = renderInboxReplyLines({
          replyMarkdown: detail.replyMarkdown,
          ...(selected.structuredSummary
            ? { structuredSummary: selected.structuredSummary }
            : {}),
          fallbackSummaryMarkdown: selected.summaryMarkdown,
          artifacts: selected.artifacts,
          quickActions,
          ...(selectedPendingApproval ? { pendingApproval: selectedPendingApproval } : {}),
          width: innerWidth,
          markdownTheme: mdTheme,
        });
        this.summaryLinesCache = { key: summaryCacheKey, lines: [...renderedDetailLines] };
      }
    } else {
      const cacheKey = `${selected.id}:${detail.activeMode}:${detail.markdown}`;
      const md = this.getMarkdownComponent(cacheKey, detail.markdown);
      renderedDetailLines = md.render(innerWidth);
    }
    while (
      renderedDetailLines.length > 1 &&
      visibleWidth(renderedDetailLines[renderedDetailLines.length - 1]!.trim()) === 0
    ) {
      renderedDetailLines.pop();
    }

    const maxDetailBudget = Math.max(
      0,
      innerBudget - lines.length - headerReserve - bottomBlock.length,
    );
    const detailViewportRows = maxDetailBudget;
    this.lastDetailViewportHeight = Math.max(1, detailViewportRows);

    const totalDetailLines = renderedDetailLines.length;
    const rowsWhenAtBottom =
      totalDetailLines > detailViewportRows && detailViewportRows >= 3
        ? detailViewportRows - 1
        : detailViewportRows;
    const maxScroll = Math.max(0, totalDetailLines - rowsWhenAtBottom);
    this.lastMaxDetailScrollOffset = maxScroll;
    if (this.detailScrollOffset > maxScroll) {
      this.detailScrollOffset = maxScroll;
    }

    let finalHasAbove = false;
    let finalHasBelow = false;
    let visibleContentRows = detailViewportRows;
    if (detailViewportRows > 0 && totalDetailLines > detailViewportRows) {
      finalHasAbove = this.detailScrollOffset > 0 && detailViewportRows >= 3;
      const afterAbove = detailViewportRows - (finalHasAbove ? 1 : 0);
      finalHasBelow = this.detailScrollOffset + afterAbove < totalDetailLines && afterAbove >= 2;
      visibleContentRows = Math.max(1, afterAbove - (finalHasBelow ? 1 : 0));
    }

    const slice =
      detailViewportRows > 0
        ? renderedDetailLines.slice(
            this.detailScrollOffset,
            this.detailScrollOffset + visibleContentRows,
          )
        : [];

    // Build detail header with 3-view tabs, explicit shortcut hint & scroll progress
    const durTag =
      selected.durationMs > 0
        ? ` ${palette.subtle(`· ${formatDurationMs(selected.durationMs)}`)}`
        : '';
    const hasSelectedPendingApproval = Boolean(selectedPendingApproval);
    const statusBadge = `[${outcomeTag(selected, hasSelectedPendingApproval)}]`;
    const summarizedBadge = selected.digestedSessionId
      ? ` ${palette.subtle(`· ${t('tui.inbox.summarizedPill').trim()}`)}`
      : '';
    const detailLeft = `${outcomeIcon(selected, hasSelectedPendingApproval)} ${palette.bold(palette.task(selected.sessionCode))} ${palette.bold(palette.brightInk(sanitizeInlineText(selected.sessionTitle)))} ${statusBadge}${summarizedBadge}${durTag}`;

    const tabFull = t('tui.inbox.tabFull');
    const tabContext = t('tui.inbox.tabContext');
    const tabEntries: Array<{ readonly mode: TaskInboxDetailView; readonly text: string }> = [
      {
        mode: 'full',
        text:
          detail.activeMode === 'full'
            ? palette.bold(palette.task(`[${tabFull}]`))
            : palette.subtle(tabFull),
      },
    ];
    if (detail.hasContext) {
      tabEntries.push({
        mode: 'context',
        text:
          detail.activeMode === 'context'
            ? palette.bold(palette.info(`[${tabContext}]`))
            : palette.subtle(tabContext),
      });
    }
    const tabParts = tabEntries.map((e) => e.text);
    const recordTabHitZonesAt = (panelRow: number, startCol: number): void => {
      let col = startCol;
      for (const entry of tabEntries) {
        const w = visibleWidth(entry.text);
        this.tabHitZones.push({
          mode: entry.mode,
          row: panelRow,
          minCol: col,
          maxCol: col + Math.max(0, w - 1),
        });
        col += w + 1;
      }
    };
    const contentLeftCol = 1 + padX;
    const contentRightCol = safeWidth - 2 - padX;
    const lineMeta =
      totalDetailLines > detailViewportRows
        ? palette.muted(
            t('tui.inbox.linesRange', {
              start: this.detailScrollOffset + 1,
              end: Math.min(totalDetailLines, this.detailScrollOffset + slice.length),
              total: totalDetailLines,
            }),
          )
        : '';
    const isEmptyComposer = this.focusArea === 'composer' && this.editor.getText().length === 0;
    const switchHintShort = isEmptyComposer ? 'Ctrl+O/←→' : 'Ctrl+O';
    const switchHintLong = t('tui.inbox.switchHint', { keys: switchHintShort });
    const tabsInline = tabParts.join(' ');
    const metaSuffix = lineMeta ? ` ${palette.subtle('·')} ${lineMeta}` : '';
    const detailRightFull =
      tabParts.length > 1
        ? `${tabsInline} ${palette.muted(`(${switchHintShort})`)}${metaSuffix}`
        : lineMeta;
    const detailRightCompact =
      tabParts.length > 1
        ? `${tabsInline} ${palette.muted('(Ctrl+O)')}${metaSuffix}`
        : lineMeta;

    if (tabParts.length <= 1) {
      lines.push(joinLeftRight(detailLeft, lineMeta, innerWidth));
      if (headerReserve >= 2) {
        lines.push('');
      }
    } else if (visibleWidth(detailRightFull) + 28 <= innerWidth) {
      const tabRow = 1 + lines.length;
      const rightStartCol = contentLeftCol + Math.max(0, innerWidth - visibleWidth(detailRightFull));
      recordTabHitZonesAt(tabRow, rightStartCol);
      lines.push(joinLeftRight(detailLeft, detailRightFull, innerWidth));
      if (headerReserve >= 2) {
        lines.push('');
      }
    } else if (headerReserve >= 2) {
      lines.push(fitWidth(detailLeft, innerWidth));
      const tabRow = 1 + lines.length;
      const viewPrefixStr = palette.subtle(t('tui.inbox.viewPrefix'));
      const tabStripWithHint = `${viewPrefixStr}${tabsInline} ${palette.muted(`(${switchHintLong})`)}`;
      const tabStripCompact = `${tabsInline} ${palette.muted('(Ctrl+O)')}`;
      const useWithHint = visibleWidth(tabStripWithHint) + visibleWidth(lineMeta) + 2 <= innerWidth;
      const stripLeft = useWithHint ? tabStripWithHint : tabStripCompact;
      recordTabHitZonesAt(tabRow, contentLeftCol + (useWithHint ? visibleWidth(viewPrefixStr) : 0));
      lines.push(joinLeftRight(stripLeft, lineMeta, innerWidth));
    } else {
      const tabRow = 1 + lines.length;
      const compactRight =
        visibleWidth(detailRightCompact) + 18 <= innerWidth
          ? detailRightCompact
          : `${tabsInline} ${palette.muted('(Ctrl+O)')}`;
      const rightStartCol = contentLeftCol + Math.max(0, innerWidth - visibleWidth(compactRight));
      recordTabHitZonesAt(tabRow, rightStartCol);
      lines.push(joinLeftRight(detailLeft, compactRight, innerWidth));
    }

    const renderedBodyBlock: string[] = [];
    const bodyStartPanelRow = 1 + lines.length;
    if (detailViewportRows > 0) {
      if (finalHasAbove) {
        renderedBodyBlock.push(
          fitWidth(
            palette.subtle(t('tui.inbox.moreAbove', { count: this.detailScrollOffset })),
            innerWidth,
          ),
        );
      }
      for (const l of slice) {
        const panelRow = bodyStartPanelRow + renderedBodyBlock.length;
        const fitted = fitWidth(l, innerWidth);
        renderedBodyBlock.push(fitted);
        const url = extractUrlFromRenderedLine(l);
        if (url) {
          this.linkHitZones.push({
            url,
            label: url,
            row: panelRow,
            minCol: contentLeftCol,
            maxCol: contentRightCol,
          });
        }
      }
      if (finalHasBelow) {
        const remBelow = Math.max(0, totalDetailLines - (this.detailScrollOffset + slice.length));
        renderedBodyBlock.push(
          fitWidth(
            palette.subtle(t('tui.inbox.moreBelow', { count: remBelow })),
            innerWidth,
          ),
        );
      }
      while (renderedBodyBlock.length < detailViewportRows) {
        renderedBodyBlock.push('');
      }
    }
    lines.push(...renderedBodyBlock);
    if (multiTaskVisibleCount > 0) {
      const listFirstItemRow = 1 + lines.length + 1; // +1 for top border, +1 for list divider
      for (let i = 0; i < multiTaskVisibleCount; i += 1) {
        const panelRow = listFirstItemRow + i;
        if (panelRow <= innerBudget) {
          this.listHitZones.push({
            handoffIndex: multiTaskListStart + i,
            row: panelRow,
            minCol: contentLeftCol,
            maxCol: contentRightCol,
          });
        }
      }
    }
    const composerStartRow =
      1 +
      lines.length +
      multiTaskBlockLines.length +
      1 +
      quickBarLines.length +
      (actionPreviewLine ? 1 : 0);
    if (composerLines.length > 0 && composerStartRow <= innerBudget) {
      this.composerHitZone = {
        minRow: composerStartRow,
        maxRow: Math.min(innerBudget, composerStartRow + composerLines.length - 1),
        minCol: contentLeftCol,
        maxCol: contentRightCol,
      };
    }
    lines.push(...bottomBlock);
    while (lines.length < innerBudget) {
      lines.push('');
    }

    const summarizedCount = this.data.handoffs.filter((h) => Boolean(h.digestedSessionId)).length;
    const sumHint =
      summarizedCount > 0
        ? t('tui.inbox.summarizedCount', { done: summarizedCount, total: count })
        : '';
    const busyHint = this.data.busy ? ` · ${palette.warn(t('tui.inbox.mainBusy'))}` : '';
    const leftTitle = `${palette.amberPill(' ✦ Session Inbox ')} ${palette.muted(t('tui.inbox.titleCount', { count, domain: this.data.domainSlug, sumHint }))}${busyHint}`;
    const rightTitle =
      safeWidth < 86
        ? palette.muted(t('tui.inbox.rightNarrow'))
        : count > 1
          ? palette.muted(t('tui.inbox.rightMulti'))
          : palette.muted(t('tui.inbox.rightSingle'));
    const selectedActions = this.getEffectiveQuickActions(selected);
    const hasMultiReplyChoices =
      selectedActions.filter((a) => a.kind === 'reply').length >= 2 ||
      selectedActions.filter(isPostCompletionQuickAction).length >= 2 ||
      this.hasCustomInputSlot(selectedActions);
    const totalMultiSelectedCount =
      this.selectedReplyIds.size + (this.customInputSelected ? 1 : 0);
    const leftFooter = this.pendingSubmitAction
      ? palette.confirmPill(` ${t('tui.inbox.footerSubmitConfirm', { code: selected.sessionCode })} `)
      : this.focusArea === 'actions'
        ? totalMultiSelectedCount > 0
          ? palette.ok(
              t('tui.inbox.footerActionsSelected', {
                count: totalMultiSelectedCount,
                code: selected.sessionCode,
              }),
            )
          : palette.task(
              hasMultiReplyChoices
                ? t('tui.inbox.footerActionsMulti', { code: selected.sessionCode })
                : t('tui.inbox.footerActions', { code: selected.sessionCode }),
            )
        : palette.subtle(
            hasMultiReplyChoices
              ? t('tui.inbox.footerComposerMulti', { code: selected.sessionCode })
              : t('tui.inbox.footerComposer', { code: selected.sessionCode }),
          );

    return renderPanel({
      width: safeWidth,
      lines: lines.slice(0, innerBudget),
      leftTitle,
      rightTitle,
      leftFooter,
      borderFn: palette.task,
      paddingX: padX,
      opaqueBg: true,
      bgCode: palette.backdropBgCode,
    });
  }
}

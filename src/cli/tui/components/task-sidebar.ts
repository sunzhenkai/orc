import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
} from '@mariozechner/pi-tui';
import type { HarnessUsage } from 'harnix';
import {
  isPendingWorkerProposal,
  isTaskWaitingUserApproval,
  resolveTaskNodeDisplayStatus,
} from '../../../domain/session-task-tree.js';
import {
  formatTokenUsageCompact,
  formatWorkSessionPresetBadge,
  scoreWorkSessionCandidate,
  searchWorkSessionCandidates,
  type PermissionMode,
  type SessionHandoffView,
  type SessionTaskKind,
  type SessionTaskStatus,
  type SessionTaskTreeNode,
  type TokenUsageStats,
  type WorkSession,
  type WorkSessionSearchCandidate,
} from '../../../domain/types.js';
import { t } from '../../../i18n/index.js';
import { MOUSE_DOUBLE_CLICK_MS } from '../mouse.js';
import {
  formatSessionTaskStatusIcon,
  formatWorkSessionStatusIcon,
  getSpinnerFrame,
  resolveWorkSessionVisualState,
  TASK_SPINNER_FRAMES,
} from '../task-status-icons.js';
import { fitWidth, formatDurationMs, palette, renderPanel, sanitizeInlineText } from '../theme.js';
import type { BoardSessionRow } from './board-overlay.js';
import { fitPrioritySegments, type StatusSegment } from './status-line.js';

export interface SidebarRunningTaskMeta {
  readonly roleId?: string;
  readonly roleLabel?: string;
  readonly agentLabel?: string;
  readonly startedAt?: number;
  readonly activeTool?: string;
  readonly usage?: HarnessUsage;
}

export interface SidebarActiveRoleEntry {
  readonly roleId: string;
  readonly label?: string;
  readonly detail?: string;
  readonly startedAt?: number;
  readonly source?: 'delegation' | 'review' | 'task' | 'tool' | 'session';
}

export interface SessionSidebarDurationMeta {
  readonly totalDurationMs: number;
  readonly isLive: boolean;
}

export interface SessionSidebarLiveMeta {
  readonly startedAt: number;
  readonly activeToolName?: string;
  readonly activeRoleLabel?: string;
  readonly activeRoles?: readonly SidebarActiveRoleEntry[];
  readonly runningTasksById?: ReadonlyMap<string, SidebarRunningTaskMeta>;
  readonly waitingApproval: boolean;
  readonly suspectedStuck?: boolean;
  readonly stuckReason?: string;
  readonly livenessNote?: string;
  readonly queuedCount: number;
}

export interface MainSidebarMeta {
  readonly running: boolean;
  readonly startedAt?: number;
  readonly readonlyToolCount?: number;
  readonly maxReadonlySteps?: number;
  readonly queuedCount?: number;
  readonly activeRoleLabel?: string;
  readonly activeRoles?: readonly SidebarActiveRoleEntry[];
  readonly taskTree?: readonly SessionTaskTreeNode[];
  readonly isActive: boolean;
}

export interface TaskSidebarState {
  readonly domainSlug: string;
  readonly main?: MainSidebarMeta;
  readonly sessions: readonly BoardSessionRow[];
  readonly activeWorkSessionId?: string;
  readonly attachedTaskKey?: string;
  readonly totalPendingNoticeCount?: number;
  readonly currentPermissionMode: PermissionMode;
  readonly busy: boolean;
  readonly liveByWorkSessionId?: ReadonlyMap<string, SessionSidebarLiveMeta>;
  readonly durationByWorkSessionId?: ReadonlyMap<string, SessionSidebarDurationMeta>;
  readonly pendingHandoffByWorkSessionId?: ReadonlyMap<string, SessionHandoffView>;
  readonly taskTokenUsageById?: ReadonlyMap<string, TokenUsageStats>;
  readonly mainTokenUsage?: TokenUsageStats;
  readonly spinnerTick?: number;
}

export type SessionSidebarRow = BoardSessionRow;
export type SessionSidebarState = TaskSidebarState;

export type TaskSidebarAction =
  | { readonly type: 'select_main' }
  | { readonly type: 'offload_main' }
  | { readonly type: 'select_session'; readonly sessionCode: string }
  | { readonly type: 'resume_session'; readonly sessionCode: string }
  | { readonly type: 'pause_session'; readonly sessionCode: string }
  | { readonly type: 'archive_session'; readonly sessionCode: string }
  | { readonly type: 'digest_session'; readonly sessionCode: string }
  | { readonly type: 'complete_session'; readonly sessionCode: string }
  | { readonly type: 'view_plan'; readonly sessionCode: string }
  | { readonly type: 'view_task'; readonly sessionCode: string; readonly taskId: string }
  | { readonly type: 'run_task'; readonly sessionCode: string; readonly taskId: string }
  | { readonly type: 'focus_search' }
  | { readonly type: 'search_state_changed' }
  | { readonly type: 'unfocus' }
  | { readonly type: 'hide' };

function isClosedSession(status: WorkSession['status']): boolean {
  return status === 'done' || status === 'cancelled';
}

export function orderSidebarSessions(rows: readonly BoardSessionRow[]): readonly BoardSessionRow[] {
  const open: BoardSessionRow[] = [];
  const closed: BoardSessionRow[] = [];
  for (const row of rows) {
    if (isClosedSession(row.session.status)) closed.push(row);
    else open.push(row);
  }
  return [...open, ...closed];
}

function compactPermissionLabel(mode: PermissionMode, short = false): string {
  switch (mode) {
    case 'auto':
      return palette.warn(short ? 'auto' : 'permission:auto');
    case 'readonly':
      return palette.info(short ? 'readonly' : 'permission:readonly');
    default:
      return palette.ok(short ? 'ask' : 'permission:ask');
  }
}

function compactStyleTag(style: WorkSession['policy']['style']): string {
  return style === 'sage' ? palette.sage('SG') : palette.task('OR');
}

function sliceTailToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (visibleWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return '…';
  const chars = [...text];
  let out = '';
  const budget = maxWidth - 1;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const candidate = chars[i]! + out;
    if (visibleWidth(candidate) > budget) break;
    out = candidate;
  }
  return `…${out}`;
}

function collectFlatTaskSearchText(roots: readonly SessionTaskTreeNode[] | undefined): string {
  if (!roots || roots.length === 0) return '';
  const parts: string[] = [];
  const visit = (nodes: readonly SessionTaskTreeNode[]): void => {
    for (const node of nodes) {
      if (node.key) parts.push(node.key);
      if (node.title) parts.push(node.title);
      if (node.children.length > 0) visit(node.children);
    }
  };
  visit(roots);
  return parts.join(' ');
}

export type SidebarTaskFoldMode = 'expanded' | 'compact' | 'collapsed';

export const SIDEBAR_COMPACT_TASK_RADIUS = 2;

export interface CompactTaskWindow {
  readonly anchorIndex: number;
  readonly start: number;
  readonly end: number;
  readonly hiddenAbove: number;
  readonly hiddenBelow: number;
}

function isTaskNodeActive(
  node: SessionTaskTreeNode,
  runningTasksById?: ReadonlyMap<string, SidebarRunningTaskMeta>,
): boolean {
  return (
    node.status === 'in_progress' ||
    isTaskWaitingUserApproval(node) ||
    Boolean(runningTasksById?.has(node.id))
  );
}

function hasActiveTaskDescendant(
  node: SessionTaskTreeNode,
  runningTasksById?: ReadonlyMap<string, SidebarRunningTaskMeta>,
): boolean {
  for (const child of node.children) {
    if (isTaskNodeActive(child, runningTasksById) || hasActiveTaskDescendant(child, runningTasksById)) {
      return true;
    }
  }
  return false;
}

export function resolveCurrentTaskAnchorIndex(
  items: readonly { readonly node: SessionTaskTreeNode }[],
  options?: {
    readonly attachedTaskKey?: string;
    readonly runningTasksById?: ReadonlyMap<string, SidebarRunningTaskMeta>;
  },
): number {
  if (items.length === 0) return -1;

  if (options?.attachedTaskKey) {
    const attachedIdx = items.findIndex((it) => it.node.key === options.attachedTaskKey);
    if (attachedIdx >= 0) return attachedIdx;
  }

  // Prefer the deepest active task (no active descendants) so an active parent does not hide its active child
  const leafActiveIdx = items.findIndex(
    (it) =>
      isTaskNodeActive(it.node, options?.runningTasksById) &&
      !hasActiveTaskDescendant(it.node, options?.runningTasksById),
  );
  if (leafActiveIdx >= 0) return leafActiveIdx;

  const activeIdx = items.findIndex((it) => isTaskNodeActive(it.node, options?.runningTasksById));
  if (activeIdx >= 0) return activeIdx;

  const attentionIdx = items.findIndex(
    (it) => it.node.status === 'blocked' || it.node.status === 'failed',
  );
  if (attentionIdx >= 0) return attentionIdx;

  const pendingIdx = items.findIndex(
    (it) => it.node.status === 'pending' || isPendingWorkerProposal(it.node),
  );
  if (pendingIdx >= 0) return pendingIdx;

  return items.length - 1;
}

export function computeCompactTaskWindow(
  total: number,
  anchorIndex: number,
  radius = SIDEBAR_COMPACT_TASK_RADIUS,
): CompactTaskWindow {
  if (total <= 0) {
    return { anchorIndex: -1, start: 0, end: -1, hiddenAbove: 0, hiddenBelow: 0 };
  }
  const safeRadius = Math.max(0, Math.floor(radius));
  const clampedAnchor = Math.max(0, Math.min(total - 1, anchorIndex));
  let start = Math.max(0, clampedAnchor - safeRadius);
  let end = Math.min(total - 1, clampedAnchor + safeRadius);
  // Avoid spending a whole ellipsis row to hide a single task
  if (start === 1) start = 0;
  if (end === total - 2) end = total - 1;
  return {
    anchorIndex: clampedAnchor,
    start,
    end,
    hiddenAbove: start,
    hiddenBelow: total - 1 - end,
  };
}

interface SidebarFlatTaskItem {
  readonly node: SessionTaskTreeNode;
  readonly prefix: string;
  readonly connector: string;
}

type SidebarDisplayRow =
  | {
      readonly kind: 'session';
      readonly sessionIndex: number;
      readonly row: BoardSessionRow;
      readonly hasTasks: boolean;
      readonly foldMode: SidebarTaskFoldMode;
      readonly isCollapsed: boolean;
    }
  | {
      readonly kind: 'active_role';
      readonly sessionIndex: number;
      readonly row: BoardSessionRow;
      readonly entry: SidebarActiveRoleEntry;
      readonly connector: string;
    }
  | {
      readonly kind: 'task_ellipsis';
      readonly sessionIndex: number;
      readonly row: BoardSessionRow;
      readonly direction: 'above' | 'below';
      readonly hiddenCount: number;
      readonly connector: string;
    }
  | {
      readonly kind: 'task';
      readonly sessionIndex: number;
      readonly row: BoardSessionRow;
      readonly item: SidebarFlatTaskItem;
    };

function resolveSidebarActiveRoles(source?: {
  readonly activeRoles?: readonly SidebarActiveRoleEntry[];
  readonly activeRoleLabel?: string;
  readonly startedAt?: number;
}): readonly SidebarActiveRoleEntry[] {
  if (!source) return [];
  if (source.activeRoles && source.activeRoles.length > 0) {
    return source.activeRoles;
  }
  const rawLabel = source.activeRoleLabel?.trim();
  if (!rawLabel) return [];
  const roleId = rawLabel.replace(/^@/u, '').split(/[:+\s]/u)[0] || rawLabel;
  return [
    {
      roleId,
      label: rawLabel.startsWith('@') ? rawLabel : `@${rawLabel}`,
      ...(source.startedAt !== undefined ? { startedAt: source.startedAt } : {}),
      source: 'delegation',
    },
  ];
}

function renderSidebarActiveRoleRow(
  entry: SidebarActiveRoleEntry,
  connector: string,
  innerWidth: number,
  spinnerTick: number,
  isStuck = false,
): string {
  const treeLead = palette.faint(`  ${connector}`);
  const spinner = (isStuck ? palette.stuck : palette.running)(getSpinnerFrame(spinnerTick));
  const rawRole = sanitizeInlineText(entry.label?.trim() || `@${entry.roleId}`);
  const roleLabel = rawRole.startsWith('@') ? rawRole : `@${rawRole}`;
  const roleStyled = isStuck ? palette.bold(palette.stuck(roleLabel)) : palette.roleToken(roleLabel);
  const durTail =
    entry.startedAt !== undefined
      ? ` ${(isStuck ? palette.stuck : palette.running)(formatDurationMs(Math.max(0, Date.now() - entry.startedAt)))}`
      : '';
  const core = `${treeLead}${spinner} ${roleStyled}`;
  const cleanDetail = entry.detail ? sanitizeInlineText(entry.detail).trim() : '';
  const durWidth = visibleWidth(durTail);
  const includeDur = Boolean(durTail) && visibleWidth(core) + durWidth <= innerWidth;
  const remainingForDetail = innerWidth - visibleWidth(core) - (includeDur ? durWidth : 0);
  let detailPart = '';
  if (cleanDetail && remainingForDetail >= 5) {
    const budget = remainingForDetail - 3; // ' · '
    const clippedDetail =
      visibleWidth(cleanDetail) > budget
        ? truncateToWidth(cleanDetail, budget, '…', false)
        : cleanDetail;
    detailPart = ` ${palette.subtle('·')} ${palette.muted(clippedDetail)}`;
  }
  return fitWidth(`${core}${detailPart}${includeDur ? durTail : ''}`, innerWidth);
}

function flattenSidebarTaskNodes(roots: readonly SessionTaskTreeNode[]): SidebarFlatTaskItem[] {
  const out: SidebarFlatTaskItem[] = [];
  const visit = (nodes: readonly SessionTaskTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const connector = isLast ? '└─ ' : '├─ ';
      out.push({ node, prefix, connector });
      if (node.children.length > 0) {
        const nextPrefix = `${prefix}${isLast ? '   ' : '│  '}`;
        visit(node.children, nextPrefix);
      }
    }
  };
  visit(roots, '  ');
  return out;
}

function formatCompactTaskStatusLabel(
  status: SessionTaskStatus,
  options?: { readonly taskKind?: SessionTaskKind | undefined },
): string {
  if (isPendingWorkerProposal({ status, taskKind: options?.taskKind })) {
    return palette.warn(t('tui.worker.proposed'));
  }
  switch (status) {
    case 'in_progress':
      return palette.running(t('tui.worker.run'));
    case 'waiting_approval':
      return palette.bold(palette.stuck(t('tui.worker.approval')));
    case 'blocked':
      return palette.bold(palette.stuck(t('tui.worker.blocked')));
    case 'done':
      return palette.ok(t('tui.worker.done'));
    case 'failed':
      return palette.err(t('tui.worker.fail'));
    case 'skipped':
      return palette.subtle(t('tui.worker.skip'));
    case 'cancelled':
      return palette.subtle(t('tui.worker.stop'));
    default:
      return palette.subtle(t('tui.sidebar.taskPending'));
  }
}

function styleSidebarTaskTitle(
  status: SessionTaskStatus,
  title: string,
  options?: { readonly taskKind?: SessionTaskKind | undefined },
): string {
  if (isPendingWorkerProposal({ status, taskKind: options?.taskKind })) {
    return palette.ink(title);
  }
  switch (status) {
    case 'done':
    case 'skipped':
    case 'cancelled':
      return palette.muted(title);
    case 'in_progress':
      return palette.bold(palette.ink(title));
    case 'waiting_approval':
    case 'blocked':
      return palette.stuck(title);
    case 'failed':
      return palette.err(title);
    default:
      return palette.ink(title);
  }
}

function resolveCompactTaskBindingLabel(node: SessionTaskTreeNode): string | undefined {
  if (!node.binding) return undefined;
  if (node.binding.acpAgentId) return node.binding.acpAgentId;
  if (node.binding.model) return node.binding.model;
  if (node.binding.providerId) return node.binding.providerId;
  return undefined;
}

function renderSidebarTaskRow(
  item: SidebarFlatTaskItem,
  innerWidth: number,
  spinnerTick: number,
  isAttached: boolean,
  isSelected = false,
  runningMeta?: SidebarRunningTaskMeta,
  tokenUsage?: TokenUsageStats,
): string {
  const { node, prefix, connector } = item;
  const displayStatus = resolveTaskNodeDisplayStatus(node);
  const isPendingProposal = isPendingWorkerProposal({
    status: displayStatus,
    taskKind: node.taskKind,
  });
  const cursorPrefix = isSelected ? `▸${prefix.slice(1)}` : prefix;
  const treeLead = isSelected
    ? palette.task(`${cursorPrefix}${connector}`)
    : palette.faint(`${cursorPrefix}${connector}`);
  const icon = formatSessionTaskStatusIcon(displayStatus, spinnerTick, {
    taskKind: node.taskKind,
  });
  const keyPart = node.key
    ? isAttached
      ? `${palette.emeraldPill(` ${node.key} `)} `
      : `${palette.subtask(node.key)} `
    : node.taskKind === 'proposal'
      ? `${palette.warn('?prop')} `
      : '';
  const dynBadge =
    node.taskKind !== 'proposal' && node.origin === 'dynamic' ? `${palette.subtle('+')} ` : '';
  const leftCore = `${treeLead}${icon} ${keyPart}${dynBadge}`;
  const isActiveTask =
    displayStatus === 'in_progress' ||
    (!isPendingProposal && displayStatus === 'waiting_approval');
  const isClosedTask =
    displayStatus === 'done' || displayStatus === 'skipped' || displayStatus === 'cancelled';

  const rawRoleText =
    (isActiveTask && runningMeta?.roleLabel) ||
    (isActiveTask && runningMeta?.roleId ? `@${runningMeta.roleId}` : undefined) ||
    (node.roleId ? `@${node.roleId}` : undefined) ||
    (isActiveTask && runningMeta?.agentLabel ? runningMeta.agentLabel : undefined) ||
    resolveCompactTaskBindingLabel(node);

  const roleTail = rawRoleText
    ? ` ${(isActiveTask
        ? palette.roleToken
        : isClosedTask
          ? palette.muted
          : palette.info)(sanitizeInlineText(rawRoleText))}`
    : '';
  const durTail =
    displayStatus === 'in_progress' && runningMeta?.startedAt !== undefined
      ? ` ${palette.running(formatDurationMs(Math.max(0, Date.now() - runningMeta.startedAt)))}`
      : '';
  const statusTail = ` ${formatCompactTaskStatusLabel(displayStatus, { taskKind: node.taskKind })}`;

  const leftWidth = visibleWidth(leftCore);
  const roleWidth = visibleWidth(roleTail);
  const durWidth = visibleWidth(durTail);
  const statusWidth = visibleWidth(statusTail);
  let includeRoleTail = false;
  let includeDurTail = false;
  let includeStatusTail = false;

  if (roleTail) {
    // Task rows with an assigned/running role ALWAYS prioritize showing @role over redundant status text
    // because the left icon (○/⠋/▲/✓/✗/↷/⊘) already conveys status.
    includeRoleTail = innerWidth - leftWidth - roleWidth >= 5;
    const afterRole = innerWidth - leftWidth - (includeRoleTail ? roleWidth : 0);
    if (displayStatus === 'in_progress' && durTail) {
      // Keep at least 14 columns for task title before appending elapsed duration alongside @role
      includeDurTail = afterRole - durWidth >= 14;
      // Spinner + @role already express running state; omit redundant 'run' text
      includeStatusTail = false;
    } else if (
      (!isPendingProposal && displayStatus === 'waiting_approval') ||
      displayStatus === 'failed' ||
      displayStatus === 'blocked'
    ) {
      includeStatusTail = afterRole - statusWidth >= 6;
    } else {
      includeStatusTail = afterRole - statusWidth >= 18;
    }
  } else {
    includeStatusTail = innerWidth - leftWidth - statusWidth >= 8;
  }

  const tokStr =
    tokenUsage && tokenUsage.totalTokens > 0
      ? formatTokenUsageCompact(tokenUsage, { ultraCompact: true, includeTotal: false })
      : '';
  const tokTail = tokStr ? ` ${palette.subtle(tokStr)}` : '';
  const tokWidth = visibleWidth(tokTail);
  const availBeforeTok =
    innerWidth -
    leftWidth -
    (includeRoleTail ? roleWidth : 0) -
    (includeDurTail ? durWidth : 0) -
    (includeStatusTail ? statusWidth : 0);
  const includeTokTail = Boolean(tokTail) && availBeforeTok - tokWidth >= 8;

  const titleBudget = Math.max(
    4,
    availBeforeTok - (includeTokTail ? tokWidth : 0),
  );
  const cleanTitle = sanitizeInlineText(node.title);
  const clippedTitle =
    visibleWidth(cleanTitle) > titleBudget
      ? truncateToWidth(cleanTitle, titleBudget, '…', false)
      : cleanTitle;
  const styledTitle = styleSidebarTaskTitle(displayStatus, clippedTitle, {
    taskKind: node.taskKind,
  });
  return fitWidth(
    `${leftCore}${styledTitle}${includeRoleTail ? roleTail : ''}${includeDurTail ? durTail : ''}${includeTokTail ? tokTail : ''}${includeStatusTail ? statusTail : ''}`,
    innerWidth,
  );
}

/**
 * Unified right-hand **Sessions** sidebar (Layer 1 Main pinned indicator + Layer 2 WorkSessions
 * with indented Layer 3 SessionTasks and live task status).
 * Eliminates the legacy split between non-task Sessions and Tasks.
 */
export class TaskSidebarComponent implements Component, Focusable {
  focused = false;
  private state: TaskSidebarState;
  private orderedSessions: readonly BoardSessionRow[] = [];
  private filteredSessions: readonly BoardSessionRow[] = [];
  private searchActive = false;
  private searchQuery = '';
  private readonly taskMatchedSessionIds = new Set<string>();
  /** -1 = pinned Main row, 0..N-1 = visible WorkSession index (or parent session when selectedTaskId is set) */
  private selectedIndex = -1;
  private selectedTaskId: string | undefined;
  private lastWindowStart = 0;
  private manualWindowStart: number | undefined;
  private lastViewportCapacity = 0;
  private lastDisplayRowCount = 0;
  private localSpinnerTick = 0;
  private readonly foldOverrides = new Map<string, SidebarTaskFoldMode>();
  private renderedRowTargets = new Map<
    number,
    | { readonly kind: 'search' }
    | { readonly kind: 'main' }
    | { readonly kind: 'session'; readonly index: number; readonly id: string }
    | {
        readonly kind: 'task';
        readonly sessionIndex: number;
        readonly id: string;
        readonly taskId: string;
      }
  >();
  private lastClick: { readonly key: string; readonly at: number } | undefined;
  private transientHint: string | undefined;

  constructor(
    initial: TaskSidebarState,
    private readonly onAction: (action: TaskSidebarAction) => void,
    private readonly onChange: () => void,
  ) {
    this.state = initial;
    this.orderedSessions = orderSidebarSessions(initial.sessions);
    this.filteredSessions = this.orderedSessions;
    this.syncInitialSelection();
  }

  private recomputeFilteredSessions(): void {
    const q = this.searchQuery.trim();
    this.taskMatchedSessionIds.clear();
    if (!q) {
      this.filteredSessions = this.orderedSessions;
      return;
    }

    interface SidebarSearchCandidate extends WorkSessionSearchCandidate {
      readonly row: BoardSessionRow;
      readonly baseCandidate: WorkSessionSearchCandidate;
      readonly hasTaskText: boolean;
    }

    const candidates: SidebarSearchCandidate[] = this.orderedSessions.map((row) => {
      const ws = row.session;
      const taskText = collectFlatTaskSearchText(row.taskTree);
      const baseCandidate: WorkSessionSearchCandidate = {
        id: ws.id,
        code: ws.code,
        title: ws.title,
        goal: ws.goal,
        status: ws.status,
        style: ws.policy.style,
      };
      return {
        ...baseCandidate,
        goal: taskText ? `${ws.goal} ${taskText}`.trim() : ws.goal,
        row,
        baseCandidate,
        hasTaskText: taskText.length > 0,
      };
    });

    const matches = searchWorkSessionCandidates(candidates, q);
    const out: BoardSessionRow[] = [];
    for (const m of matches) {
      out.push(m.item.row);
      if (m.item.hasTaskText && scoreWorkSessionCandidate(m.item.baseCandidate, q) === null) {
        this.taskMatchedSessionIds.add(m.item.row.session.id);
      }
    }
    this.filteredSessions = out;
  }

  private applySearchQueryChange(nextQuery: string): void {
    const prevSelectedId =
      this.selectedIndex >= 0 ? this.filteredSessions[this.selectedIndex]?.session.id : undefined;
    this.searchQuery = nextQuery;
    this.transientHint = undefined;
    this.manualWindowStart = undefined;
    this.selectedTaskId = undefined;
    this.recomputeFilteredSessions();

    if (this.searchQuery.trim().length > 0) {
      this.selectedIndex = this.filteredSessions.length > 0 ? 0 : -1;
    } else if (prevSelectedId) {
      const idx = this.filteredSessions.findIndex((r) => r.session.id === prevSelectedId);
      if (idx >= 0) this.selectedIndex = idx;
      else this.syncInitialSelection();
    } else {
      this.syncInitialSelection();
    }
    this.onChange();
  }

  isSearchActive(): boolean {
    return this.searchActive;
  }

  getSearchQuery(): string {
    return this.searchQuery;
  }

  hasSearchQuery(): boolean {
    return this.searchQuery.length > 0;
  }

  getFilteredSessions(): readonly BoardSessionRow[] {
    return this.filteredSessions;
  }

  startSearch(initialQuery?: string): void {
    this.searchActive = true;
    this.transientHint = undefined;
    if (initialQuery !== undefined) {
      this.applySearchQueryChange(initialQuery);
      return;
    }
    if (this.searchQuery.trim().length > 0 && this.selectedIndex < 0 && this.filteredSessions.length > 0) {
      this.selectedIndex = 0;
    }
    this.onChange();
  }

  exitSearchMode(): void {
    if (!this.searchActive) return;
    this.searchActive = false;
    this.onChange();
  }

  clearSearchQuery(): void {
    if (this.searchQuery.length === 0) return;
    this.applySearchQueryChange('');
  }

  clearSearch(): void {
    if (!this.searchActive && this.searchQuery.length === 0) return;
    const prevSelectedId =
      this.selectedIndex >= 0 ? this.filteredSessions[this.selectedIndex]?.session.id : undefined;
    this.searchActive = false;
    this.searchQuery = '';
    this.transientHint = undefined;
    this.manualWindowStart = undefined;
    this.selectedTaskId = undefined;
    this.recomputeFilteredSessions();
    if (prevSelectedId) {
      const idx = this.filteredSessions.findIndex((r) => r.session.id === prevSelectedId);
      if (idx >= 0) this.selectedIndex = idx;
      else this.syncInitialSelection();
    } else {
      this.syncInitialSelection();
    }
    this.onChange();
  }

  private syncInitialSelection(): void {
    this.selectedTaskId = undefined;
    if (this.state.activeWorkSessionId) {
      const idx = this.filteredSessions.findIndex(
        (r) => r.session.id === this.state.activeWorkSessionId,
      );
      if (idx >= 0) {
        this.selectedIndex = idx;
        return;
      }
    }
    this.selectedIndex = this.searchQuery.trim().length > 0 && this.filteredSessions.length > 0 ? 0 : -1;
  }

  private clampSelection(): void {
    if (this.selectedTaskId) {
      const match = this.buildDisplayRows().find(
        (drow) => drow.kind === 'task' && drow.item.node.id === this.selectedTaskId,
      );
      if (match) {
        this.selectedIndex = match.sessionIndex;
        return;
      }
      this.selectedTaskId = undefined;
    }
    if (this.filteredSessions.length === 0) {
      this.selectedIndex = -1;
      return;
    }
    if (this.selectedIndex >= this.filteredSessions.length) {
      this.selectedIndex = this.filteredSessions.length - 1;
    }
    if (this.selectedIndex < -1) {
      this.selectedIndex = -1;
    }
  }

  private resolveFoldMode(row: BoardSessionRow): SidebarTaskFoldMode {
    const explicit = this.foldOverrides.get(row.session.id);
    if (explicit !== undefined) return explicit;
    if (this.taskMatchedSessionIds.has(row.session.id)) return 'expanded';
    return isClosedSession(row.session.status) ? 'collapsed' : 'compact';
  }

  private computeRowCompactWindow(
    row: BoardSessionRow,
    flatTasks: readonly SidebarFlatTaskItem[],
  ): CompactTaskWindow {
    const live = this.state.liveByWorkSessionId?.get(row.session.id);
    const anchor = resolveCurrentTaskAnchorIndex(flatTasks, {
      ...(row.isActive && this.state.attachedTaskKey
        ? { attachedTaskKey: this.state.attachedTaskKey }
        : {}),
      ...(live?.runningTasksById ? { runningTasksById: live.runningTasksById } : {}),
    });
    return computeCompactTaskWindow(flatTasks.length, anchor);
  }

  private rowHasCompactTruncation(row: BoardSessionRow): boolean {
    const taskRoots = row.taskTree ?? [];
    if (taskRoots.length === 0) return false;
    const flatTasks = flattenSidebarTaskNodes(taskRoots);
    const win = this.computeRowCompactWindow(row, flatTasks);
    return win.hiddenAbove > 0 || win.hiddenBelow > 0;
  }

  private cycleFoldMode(row: BoardSessionRow): SidebarTaskFoldMode {
    const current = this.resolveFoldMode(row);
    const canCompact = this.rowHasCompactTruncation(row);
    if (!canCompact) {
      return current === 'collapsed' ? 'expanded' : 'collapsed';
    }
    switch (current) {
      case 'compact':
        return 'expanded';
      case 'expanded':
        return 'collapsed';
      case 'collapsed':
        return 'compact';
    }
  }

  private buildDisplayRows(): readonly SidebarDisplayRow[] {
    const out: SidebarDisplayRow[] = [];
    for (let idx = 0; idx < this.filteredSessions.length; idx += 1) {
      const row = this.filteredSessions[idx]!;
      const taskRoots = row.taskTree ?? [];
      const hasTasks = taskRoots.length > 0;
      const foldMode: SidebarTaskFoldMode = hasTasks ? this.resolveFoldMode(row) : 'collapsed';
      const isCollapsed = hasTasks && foldMode === 'collapsed';
      const showExpandedTasks = hasTasks && foldMode !== 'collapsed';
      const live = this.state.liveByWorkSessionId?.get(row.session.id);
      const allActiveRoles = resolveSidebarActiveRoles(live);
      // When tasks are visible, running task workers already display @role on their task row;
      // show non-task active roles (delegations/reviews/council/tools) always, and show task roles when collapsed.
      const visibleActiveRoles = showExpandedTasks
        ? allActiveRoles.filter((entry) => entry.source !== 'task')
        : allActiveRoles;
      out.push({
        kind: 'session',
        sessionIndex: idx,
        row,
        hasTasks,
        foldMode,
        isCollapsed,
      });
      for (let rIdx = 0; rIdx < visibleActiveRoles.length; rIdx += 1) {
        const entry = visibleActiveRoles[rIdx]!;
        const isLastChild = rIdx === visibleActiveRoles.length - 1 && !showExpandedTasks;
        out.push({
          kind: 'active_role',
          sessionIndex: idx,
          row,
          entry,
          connector: isLastChild ? '└─ ' : '├─ ',
        });
      }
      if (showExpandedTasks) {
        const flatTasks = flattenSidebarTaskNodes(taskRoots);
        if (foldMode === 'compact') {
          const win = this.computeRowCompactWindow(row, flatTasks);
          if (win.hiddenAbove > 0) {
            out.push({
              kind: 'task_ellipsis',
              sessionIndex: idx,
              row,
              direction: 'above',
              hiddenCount: win.hiddenAbove,
              connector: '├─ ',
            });
          }
          const visibleItems = flatTasks.slice(win.start, win.end + 1);
          for (let vIdx = 0; vIdx < visibleItems.length; vIdx += 1) {
            const rawItem = visibleItems[vIdx]!;
            const item =
              win.hiddenBelow > 0 &&
              vIdx === visibleItems.length - 1 &&
              rawItem.prefix === '  ' &&
              rawItem.connector === '└─ '
                ? { ...rawItem, connector: '├─ ' }
                : rawItem;
            out.push({
              kind: 'task',
              sessionIndex: idx,
              row,
              item,
            });
          }
          if (win.hiddenBelow > 0) {
            out.push({
              kind: 'task_ellipsis',
              sessionIndex: idx,
              row,
              direction: 'below',
              hiddenCount: win.hiddenBelow,
              connector: '└─ ',
            });
          }
        } else {
          for (const item of flatTasks) {
            out.push({
              kind: 'task',
              sessionIndex: idx,
              row,
              item,
            });
          }
        }
      }
    }
    return out;
  }

  private buildFocusableDisplayRows(): readonly Extract<
    SidebarDisplayRow,
    { readonly kind: 'session' | 'task' }
  >[] {
    return this.buildDisplayRows().filter(
      (drow): drow is Extract<SidebarDisplayRow, { readonly kind: 'session' | 'task' }> =>
        drow.kind === 'session' || drow.kind === 'task',
    );
  }

  getOrderedSessions(): readonly BoardSessionRow[] {
    return this.orderedSessions;
  }

  getSelectedSession(): BoardSessionRow | undefined {
    return this.selectedIndex >= 0 ? this.filteredSessions[this.selectedIndex] : undefined;
  }

  getSelectedTask(): SessionTaskTreeNode | undefined {
    if (!this.selectedTaskId) return undefined;
    for (const drow of this.buildDisplayRows()) {
      if (drow.kind === 'task' && drow.item.node.id === this.selectedTaskId) {
        return drow.item.node;
      }
    }
    return undefined;
  }

  /** Position 0 = pinned MAIN, 1..N = flattened focusable session/task display rows. */
  private currentFlatPosition(): number {
    if (this.selectedIndex === -1 && !this.selectedTaskId) return 0;
    const focusableRows = this.buildFocusableDisplayRows();
    const idx = focusableRows.findIndex((drow) => {
      if (this.selectedTaskId) {
        return drow.kind === 'task' && drow.item.node.id === this.selectedTaskId;
      }
      return drow.kind === 'session' && drow.sessionIndex === this.selectedIndex;
    });
    return idx >= 0 ? idx + 1 : 0;
  }

  private applyFlatPosition(pos: number): void {
    if (pos <= 0) {
      this.selectedIndex = -1;
      this.selectedTaskId = undefined;
      return;
    }
    const drow = this.buildFocusableDisplayRows()[pos - 1];
    if (!drow) {
      this.selectedIndex = -1;
      this.selectedTaskId = undefined;
      return;
    }
    this.selectedIndex = drow.sessionIndex;
    this.selectedTaskId = drow.kind === 'task' ? drow.item.node.id : undefined;
  }

  getWindowStart(): number {
    return this.lastWindowStart;
  }

  getSessionFoldMode(sessionId: string): SidebarTaskFoldMode {
    const row = this.orderedSessions.find((r) => r.session.id === sessionId);
    if (row) return this.resolveFoldMode(row);
    return this.foldOverrides.get(sessionId) ?? 'compact';
  }

  isSessionCollapsed(sessionId: string): boolean {
    return this.getSessionFoldMode(sessionId) === 'collapsed';
  }

  clearClickState(): void {
    this.lastClick = undefined;
  }

  handleRowClick(
    panelRow: number,
    now = Date.now(),
    doubleClickMs = MOUSE_DOUBLE_CLICK_MS,
  ): 'none' | 'selected' | 'activated' {
    const hit = this.renderedRowTargets.get(panelRow);
    if (!hit) return 'none';

    if (hit.kind === 'search') {
      this.lastClick = undefined;
      this.startSearch();
      this.onAction({ type: 'focus_search' });
      return 'selected';
    }

    const key =
      hit.kind === 'main' ? '__main__' : hit.kind === 'task' ? `task:${hit.taskId}` : hit.id;
    const prev = this.lastClick;
    const isDouble =
      prev !== undefined &&
      prev.key === key &&
      now - prev.at >= 0 &&
      now - prev.at <= doubleClickMs;

    const targetIndex =
      hit.kind === 'main' ? -1 : hit.kind === 'task' ? hit.sessionIndex : hit.index;
    const targetTaskId = hit.kind === 'task' ? hit.taskId : undefined;
    const changed = this.selectedIndex !== targetIndex || this.selectedTaskId !== targetTaskId;
    this.selectedIndex = targetIndex;
    this.selectedTaskId = targetTaskId;
    // Pin current scroll offset on click so the clicked row never shifts between click 1 and click 2
    this.manualWindowStart = this.lastWindowStart;

    if (isDouble) {
      this.lastClick = undefined;
      if (hit.kind === 'main') {
        if (this.searchActive) this.clearSearch();
        this.onAction({ type: 'select_main' });
      } else if (hit.kind === 'task') {
        const row = this.filteredSessions[hit.sessionIndex];
        if (row) {
          if (this.searchActive) this.clearSearch();
          this.onAction({ type: 'view_task', sessionCode: row.session.code, taskId: hit.taskId });
        }
      } else {
        const row = this.filteredSessions[hit.index];
        if (row) {
          if (this.searchActive) this.clearSearch();
          this.onAction({ type: 'select_session', sessionCode: row.session.code });
        }
      }
      this.onChange();
      return 'activated';
    }

    this.lastClick = { key, at: now };
    if (changed) this.onChange();
    return 'selected';
  }

  scrollBy(delta: number): boolean {
    const totalRows =
      this.lastDisplayRowCount > 0 ? this.lastDisplayRowCount : this.filteredSessions.length;
    if (totalRows === 0 || this.lastViewportCapacity <= 0) return false;
    const maxStart = Math.max(0, totalRows - this.lastViewportCapacity);
    const current = this.manualWindowStart ?? this.lastWindowStart;
    const next = Math.max(0, Math.min(maxStart, current + delta));
    if (next === current) return false;
    this.manualWindowStart = next;
    this.lastWindowStart = next;
    this.onChange();
    return true;
  }

  update(next: TaskSidebarState): void {
    const prevSelectedId =
      this.selectedIndex >= 0 ? this.filteredSessions[this.selectedIndex]?.session.id : undefined;
    const prevSelectedTaskId = this.selectedTaskId;
    const prevActiveId = this.state.activeWorkSessionId;
    this.state = next;
    this.orderedSessions = orderSidebarSessions(next.sessions);
    this.recomputeFilteredSessions();

    if (this.foldOverrides.size > 0) {
      const activeIds = new Set(this.orderedSessions.map((r) => r.session.id));
      for (const id of this.foldOverrides.keys()) {
        if (!activeIds.has(id)) this.foldOverrides.delete(id);
      }
    }

    if (next.activeWorkSessionId !== prevActiveId) {
      this.syncInitialSelection();
    } else if (prevSelectedTaskId) {
      this.selectedTaskId = prevSelectedTaskId;
      this.clampSelection();
    } else if (prevSelectedId) {
      const keptIdx = this.filteredSessions.findIndex((r) => r.session.id === prevSelectedId);
      if (keptIdx >= 0) this.selectedIndex = keptIdx;
      else this.clampSelection();
    } else {
      this.clampSelection();
    }
  }

  tickSpinner(): void {
    this.localSpinnerTick = (this.localSpinnerTick + 1) % TASK_SPINNER_FRAMES.length;
  }

  invalidate(): void {
    // Recomputed per render
  }

  handleInput(data: string): void {
    if (this.searchActive) {
      if (matchesKey(data, 'escape')) {
        this.clearSearch();
        this.onAction({ type: 'search_state_changed' });
        return;
      }
      if (matchesKey(data, 'ctrl+c')) {
        if (this.searchQuery.length > 0) {
          this.applySearchQueryChange('');
        } else {
          this.clearSearch();
        }
        this.onAction({ type: 'search_state_changed' });
        return;
      }
      if (matchesKey(data, 'ctrl+t')) {
        this.searchActive = false;
        this.onAction({ type: 'hide' });
        return;
      }
      if (matchesKey(data, 'tab')) {
        this.exitSearchMode();
        this.onAction({ type: 'search_state_changed' });
        return;
      }
      if (matchesKey(data, 'down')) {
        const maxPos = this.buildFocusableDisplayRows().length;
        const curPos = this.currentFlatPosition();
        const nextPos = Math.min(maxPos, curPos + 1);
        if (nextPos !== curPos) {
          this.applyFlatPosition(nextPos);
          this.manualWindowStart = undefined;
          this.onChange();
        }
        return;
      }
      if (matchesKey(data, 'up')) {
        const curPos = this.currentFlatPosition();
        const minPos = this.searchQuery.trim().length > 0 && this.filteredSessions.length > 0 ? 1 : 0;
        const nextPos = Math.max(minPos, curPos - 1);
        if (nextPos !== curPos) {
          this.applyFlatPosition(nextPos);
          this.manualWindowStart = undefined;
          this.onChange();
        }
        return;
      }
      if (matchesKey(data, 'enter')) {
        if (this.selectedTaskId) {
          const task = this.getSelectedTask();
          const row = this.getSelectedSession();
          if (task && row) {
            this.clearSearch();
            this.onAction({ type: 'search_state_changed' });
            this.onAction({
              type: 'view_task',
              sessionCode: row.session.code,
              taskId: task.id,
            });
          }
        } else if (this.selectedIndex >= 0) {
          const row = this.filteredSessions[this.selectedIndex];
          if (row) {
            this.clearSearch();
            this.onAction({ type: 'search_state_changed' });
            this.onAction({ type: 'select_session', sessionCode: row.session.code });
          }
        } else if (this.searchQuery.trim().length === 0) {
          this.clearSearch();
          this.onAction({ type: 'search_state_changed' });
          this.onAction({ type: 'select_main' });
        }
        return;
      }
      if (matchesKey(data, 'backspace')) {
        if (this.searchQuery.length > 0) {
          const chars = [...this.searchQuery];
          chars.pop();
          this.applySearchQueryChange(chars.join(''));
        }
        return;
      }
      if (matchesKey(data, 'ctrl+u')) {
        if (this.searchQuery.length > 0) {
          this.applySearchQueryChange('');
        }
        return;
      }
      if (matchesKey(data, 'ctrl+w')) {
        if (this.searchQuery.length > 0) {
          this.applySearchQueryChange(this.searchQuery.replace(/\s*\S+\s*$/u, ''));
        }
        return;
      }
      if (data.length > 0 && !data.startsWith('\x1b') && data.charCodeAt(0) >= 0x20) {
        const sanitized = data.replace(/[\r\n\t]+/gu, ' ');
        if (sanitized.length > 0) {
          this.applySearchQueryChange(`${this.searchQuery}${sanitized}`);
        }
      }
      return;
    }

    if (matchesKey(data, 'escape')) {
      if (this.searchQuery.length > 0) {
        this.clearSearch();
        this.onAction({ type: 'search_state_changed' });
      } else {
        this.onAction({ type: 'unfocus' });
      }
      return;
    }
    if (matchesKey(data, 'ctrl+t')) {
      this.onAction({ type: 'hide' });
      return;
    }
    if (data === '/' || data === 'f' || matchesKey(data, 'ctrl+f')) {
      this.startSearch();
      this.onAction({ type: 'search_state_changed' });
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      const maxPos = this.buildFocusableDisplayRows().length;
      const curPos = this.currentFlatPosition();
      const nextPos = Math.min(maxPos, curPos + 1);
      if (nextPos !== curPos) {
        this.applyFlatPosition(nextPos);
        this.manualWindowStart = undefined;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'up') || data === 'k') {
      const curPos = this.currentFlatPosition();
      const nextPos = Math.max(0, curPos - 1);
      if (nextPos !== curPos) {
        this.applyFlatPosition(nextPos);
        this.manualWindowStart = undefined;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'enter')) {
      if (this.selectedTaskId) {
        const task = this.getSelectedTask();
        const row = this.getSelectedSession();
        if (task && row) {
          this.onAction({
            type: 'view_task',
            sessionCode: row.session.code,
            taskId: task.id,
          });
        }
      } else if (this.selectedIndex === -1) {
        this.onAction({ type: 'select_main' });
      } else {
        const row = this.filteredSessions[this.selectedIndex];
        if (row) this.onAction({ type: 'select_session', sessionCode: row.session.code });
      }
      return;
    }
    if (data === 'u' || data === '0') {
      this.selectedIndex = -1;
      this.selectedTaskId = undefined;
      this.onAction({ type: 'select_main' });
      return;
    }
    if (data === 'Z') {
      const sessionsWithTasks = this.filteredSessions.filter(
        (r) => (r.taskTree?.length ?? 0) > 0,
      );
      if (sessionsWithTasks.length > 0) {
        const anyVisible = sessionsWithTasks.some((r) => this.resolveFoldMode(r) !== 'collapsed');
        const nextMode: SidebarTaskFoldMode = anyVisible ? 'collapsed' : 'compact';
        for (const r of sessionsWithTasks) {
          this.foldOverrides.set(r.session.id, nextMode);
        }
        this.clampSelection();
        this.manualWindowStart = undefined;
        this.onChange();
      }
      return;
    }

    const row = this.getSelectedSession();
    if (!row) {
      if (data === ' ' && this.selectedIndex === -1) {
        this.onAction({ type: 'select_main' });
      } else if (data === 'b' && this.state.main?.running) {
        this.onAction({ type: 'offload_main' });
      }
      return;
    }

    const hasTasks = (row.taskTree?.length ?? 0) > 0;
    if (hasTasks && (data === ' ' || data === 'z')) {
      this.foldOverrides.set(row.session.id, this.cycleFoldMode(row));
      this.clampSelection();
      this.manualWindowStart = undefined;
      this.onChange();
      return;
    }
    if (hasTasks && (matchesKey(data, 'left') || data === 'h')) {
      const current = this.resolveFoldMode(row);
      const canCompact = this.rowHasCompactTruncation(row);
      if (current === 'expanded') {
        this.foldOverrides.set(row.session.id, canCompact ? 'compact' : 'collapsed');
        this.clampSelection();
        this.manualWindowStart = undefined;
        this.onChange();
      } else if (current === 'compact') {
        this.foldOverrides.set(row.session.id, 'collapsed');
        this.clampSelection();
        this.manualWindowStart = undefined;
        this.onChange();
      }
      return;
    }
    if (hasTasks && (matchesKey(data, 'right') || data === 'l')) {
      const current = this.resolveFoldMode(row);
      const canCompact = this.rowHasCompactTruncation(row);
      if (current === 'collapsed') {
        this.foldOverrides.set(row.session.id, canCompact ? 'compact' : 'expanded');
        this.manualWindowStart = undefined;
        this.onChange();
      } else if (current === 'compact' && canCompact) {
        this.foldOverrides.set(row.session.id, 'expanded');
        this.manualWindowStart = undefined;
        this.onChange();
      }
      return;
    }

    const code = row.session.code;
    if (data === 'x' || data === 'X') {
      this.transientHint = t('tui.sidebar.deleteBlockedHint');
      this.onChange();
      return;
    }
    this.transientHint = undefined;
    if (data === 'r' || data === 'R') {
      if (this.selectedTaskId) {
        const selectedTask = this.getSelectedTask();
        if (selectedTask) {
          this.onAction({ type: 'run_task', sessionCode: code, taskId: selectedTask.id });
          return;
        }
      }
      this.onAction({ type: 'resume_session', sessionCode: code });
    } else if (data === 'p' || data === 'P') {
      this.onAction({ type: 'pause_session', sessionCode: code });
    } else if (data === 'a' || data === 'A') {
      this.onAction({ type: 'archive_session', sessionCode: code });
    } else if (data === 'c' || data === 'C') {
      this.onAction({ type: 'digest_session', sessionCode: code });
    } else if (data === 'd' || data === 'D') {
      this.onAction({ type: 'complete_session', sessionCode: code });
    } else if (data === 'v' || data === 'V') {
      this.onAction({ type: 'view_plan', sessionCode: code });
    }
  }

  render(width: number, maxHeight?: number): string[] {
    const safeWidth = Math.max(16, width);
    const padX = safeWidth >= 22 ? 1 : 0;
    const innerWidth = Math.max(8, safeWidth - 2 - padX * 2);
    const spinnerTick = this.state.spinnerTick ?? this.localSpinnerTick;

    this.renderedRowTargets.clear();
    const lines: string[] = [];

    const openCount = this.orderedSessions.filter((r) => !isClosedSession(r.session.status)).length;
    const totalCount = this.orderedSessions.length;
    const bgRunning = this.state.liveByWorkSessionId?.size ?? 0;
    const stuckEntries = [...(this.state.liveByWorkSessionId?.values() ?? [])].filter(
      (l) => l.suspectedStuck,
    );
    const stuckCount = stuckEntries.length;
    const pendingNotices =
      this.state.totalPendingNoticeCount ?? this.state.pendingHandoffByWorkSessionId?.size ?? 0;

    // Header meta row
    const metaSegments: StatusSegment[] = [
      { id: 'domain', priority: 0, full: palette.muted(this.state.domainSlug) },
      {
        id: 'perm',
        priority: 1,
        full: compactPermissionLabel(this.state.currentPermissionMode),
        compact: compactPermissionLabel(this.state.currentPermissionMode, true),
      },
      ...(stuckCount > 0
        ? [{ id: 'stuck', priority: 0, full: palette.bold(palette.stuck(`⚠${stuckCount}`)) }]
        : []),
      ...(bgRunning > 0
        ? [
            {
              id: 'bg',
              priority: 0,
              full: (stuckCount === bgRunning ? palette.stuck : palette.running)(`bg:${bgRunning}`),
            },
          ]
        : []),
      ...(pendingNotices > 0
        ? [{ id: 'inbox', priority: 0, full: palette.task(`✦${pendingNotices}`) }]
        : []),
    ];
    lines.push(
      fitWidth(
        fitPrioritySegments(metaSegments, innerWidth, palette.subtle(' · ')).text,
        innerWidth,
      ),
    );
    lines.push(palette.border('─'.repeat(innerWidth)));

    // Pinned Layer 1 Main row (plus active roles & indented Main tasks if any exist)
    const main = this.state.main;
    const mainActiveRoles = resolveSidebarActiveRoles(main);
    const mainEffectiveRunning = Boolean(main?.running || mainActiveRoles.length > 0);
    const mainEffectiveStartedAt =
      main?.startedAt ?? mainActiveRoles[0]?.startedAt;
    const mainFocusedRow = this.focused && this.selectedIndex === -1 && !this.selectedTaskId;
    const mainIcon = mainEffectiveRunning
      ? palette.running(getSpinnerFrame(spinnerTick))
      : main?.isActive
        ? palette.chat('●')
        : palette.subtle('○');
    const mainTag = palette.bold(palette.chat('MAIN'));
    const mainRight = mainEffectiveRunning
      ? palette.running(
          `${mainEffectiveStartedAt ? formatDurationMs(Math.max(0, Date.now() - mainEffectiveStartedAt)) : 'run'}${main?.readonlyToolCount ? ` · ${main.readonlyToolCount}/${main.maxReadonlySteps ?? 5}` : ''}`,
        )
      : main?.queuedCount
        ? palette.info(`q:${main.queuedCount}`)
        : palette.subtle('ready');
    const mainPrefix = mainFocusedRow ? palette.task('▸') : main?.isActive ? palette.chat('┃') : ' ';
    const mainBase = `${mainPrefix} ${mainIcon} ${mainTag} ${mainRight}`;
    const mainTokStr =
      this.state.mainTokenUsage && this.state.mainTokenUsage.totalTokens > 0
        ? formatTokenUsageCompact(this.state.mainTokenUsage, {
            ultraCompact: true,
            includeTotal: false,
          })
        : '';
    const mainTokSuffix =
      mainTokStr && visibleWidth(mainBase) + visibleWidth(` · ${mainTokStr}`) <= innerWidth
        ? ` ${palette.subtle('·')} ${palette.subtle(mainTokStr)}`
        : '';
    const mainLine = fitWidth(`${mainBase}${mainTokSuffix}`, innerWidth);
    const panelRowForMain = 2 + lines.length; // 1-indexed screen row (+1 top border +1 1-indexed)
    this.renderedRowTargets.set(panelRowForMain, { kind: 'main' });
    lines.push(mainFocusedRow ? palette.selectedRow(mainLine) : mainLine);

    const hasMainTasks = Boolean(main?.taskTree && main.taskTree.length > 0);
    const maxMainChildRows =
      maxHeight !== undefined ? Math.max(0, Math.min(4, maxHeight - 11)) : 6;
    let remainingMainChildRows = maxMainChildRows;
    if (mainActiveRoles.length > 0 && remainingMainChildRows > 0) {
      const visibleRoleCount = Math.min(mainActiveRoles.length, remainingMainChildRows);
      for (let i = 0; i < visibleRoleCount; i += 1) {
        const panelRowForMainRole = 2 + lines.length;
        this.renderedRowTargets.set(panelRowForMainRole, { kind: 'main' });
        const isLastMainChild =
          i === visibleRoleCount - 1 && (!hasMainTasks || remainingMainChildRows - visibleRoleCount <= 0);
        lines.push(
          renderSidebarActiveRoleRow(
            mainActiveRoles[i]!,
            isLastMainChild ? '└─ ' : '├─ ',
            innerWidth,
            spinnerTick,
            false,
          ),
        );
      }
      remainingMainChildRows -= visibleRoleCount;
    }

    if (main?.taskTree && main.taskTree.length > 0 && remainingMainChildRows > 0) {
      const flatMainTasks = flattenSidebarTaskNodes(main.taskTree);
      const overflow = flatMainTasks.length > remainingMainChildRows;
      const visibleCount = overflow ? Math.max(1, remainingMainChildRows - 1) : flatMainTasks.length;
      for (let i = 0; i < visibleCount; i += 1) {
        const panelRowForMainTask = 2 + lines.length;
        this.renderedRowTargets.set(panelRowForMainTask, { kind: 'main' });
        lines.push(renderSidebarTaskRow(flatMainTasks[i]!, innerWidth, spinnerTick, false));
      }
      if (overflow) {
        const panelRowForMore = 2 + lines.length;
        this.renderedRowTargets.set(panelRowForMore, { kind: 'main' });
        const remaining = flatMainTasks.length - visibleCount;
        lines.push(
          fitWidth(
            `  ${palette.faint('└─ ')}${palette.subtle(t('tui.sidebar.moreTasks', { count: remaining }))}`,
            innerWidth,
          ),
        );
      }
    }

    lines.push(palette.border('─'.repeat(innerWidth)));

    // Inline search bar (shown when typing search or filter query is active)
    const isFiltering = this.searchQuery.trim().length > 0;
    if (this.searchActive || this.searchQuery.length > 0) {
      const panelRowForSearch = 2 + lines.length;
      this.renderedRowTargets.set(panelRowForSearch, { kind: 'search' });
      const countText = isFiltering ? ` ${this.filteredSessions.length}/${totalCount}` : '';
      const countStyled = countText ? palette.subtle(countText) : '';
      const countWidth = visibleWidth(countText);
      const prefixPlain = '/ ';
      const cursorPlain = this.searchActive ? '_' : '';
      const queryBudget = Math.max(
        1,
        innerWidth - visibleWidth(prefixPlain) - visibleWidth(cursorPlain) - countWidth,
      );
      const cleanQuery = sanitizeInlineText(this.searchQuery);
      let leftText: string;
      if (cleanQuery.length > 0) {
        const fittedQuery = sliceTailToWidth(cleanQuery, queryBudget);
        leftText = `${palette.task(prefixPlain)}${palette.ink(fittedQuery)}${this.searchActive ? palette.task('_') : ''}`;
      } else {
        const placeholder = truncateToWidth(
          t('tui.sidebar.searchPlaceholder'),
          queryBudget,
          '…',
          false,
        );
        leftText = `${palette.task(prefixPlain)}${palette.faint(placeholder)}${this.searchActive ? palette.task('_') : ''}`;
      }
      const gapSpaces = Math.max(
        0,
        innerWidth - visibleWidth(leftText) - countWidth,
      );
      const searchLine = fitWidth(
        `${leftText}${' '.repeat(gapSpaces)}${countStyled}`,
        innerWidth,
      );
      lines.push(this.searchActive ? palette.selectedRow(searchLine) : searchLine);
    }

    // Layer 2 Unified WorkSessions list + indented Layer 3 SessionTasks
    const displayRows = this.buildDisplayRows();
    this.lastDisplayRowCount = displayRows.length;

    const extraNoticeRows = this.transientHint ? 1 : 0;
    const stuckDetailRows = stuckCount > 0 ? 1 : 0;
    const chromeHeight = 2 + lines.length + 1 + extraNoticeRows + stuckDetailRows;
    const listCapacity =
      maxHeight !== undefined
        ? Math.max(3, maxHeight - chromeHeight)
        : Math.max(4, Math.min(24, displayRows.length));
    this.lastViewportCapacity = listCapacity;

    if (this.filteredSessions.length === 0) {
      if (isFiltering) {
        lines.push(fitWidth(`  ${palette.subtle(t('tui.sidebar.noSearchMatches'))}`, innerWidth));
        lines.push(fitWidth(`  ${palette.faint(t('tui.sidebar.searchClearHint'))}`, innerWidth));
      } else {
        lines.push(fitWidth(palette.subtle('  (No work sessions yet)'), innerWidth));
        lines.push(fitWidth(palette.faint('  Type prompt or $ship / $fix'), innerWidth));
      }
    } else {
      const sessionStartLineByIndex = new Map<number, number>();
      const sessionEndLineByIndex = new Map<number, number>();
      for (let i = 0; i < displayRows.length; i += 1) {
        const drow = displayRows[i]!;
        if (!sessionStartLineByIndex.has(drow.sessionIndex)) {
          sessionStartLineByIndex.set(drow.sessionIndex, i);
        }
        sessionEndLineByIndex.set(drow.sessionIndex, i);
      }

      let start = this.manualWindowStart ?? this.lastWindowStart;
      if (this.manualWindowStart === undefined && this.selectedTaskId) {
        const taskRowIdx = displayRows.findIndex(
          (drow) => drow.kind === 'task' && drow.item.node.id === this.selectedTaskId,
        );
        if (taskRowIdx >= 0) {
          if (taskRowIdx < start) start = taskRowIdx;
          else if (taskRowIdx >= start + listCapacity) start = taskRowIdx - listCapacity + 1;
        }
      } else if (this.manualWindowStart === undefined && this.selectedIndex >= 0) {
        const selStart = sessionStartLineByIndex.get(this.selectedIndex);
        const selEnd = sessionEndLineByIndex.get(this.selectedIndex);
        if (selStart !== undefined) {
          if (selStart < start) {
            start = selStart;
          } else if (selEnd !== undefined && selEnd >= start + listCapacity) {
            start = Math.min(selStart, selEnd - listCapacity + 1);
          } else if (selStart >= start + listCapacity) {
            start = selStart - listCapacity + 1;
          }
        }
      }
      const maxStart = Math.max(0, displayRows.length - listCapacity);
      start = Math.max(0, Math.min(maxStart, start));
      this.lastWindowStart = start;

      const slice = displayRows.slice(start, start + listCapacity);
      for (const drow of slice) {
        if (drow.kind === 'session') {
          const idx = drow.sessionIndex;
          const row = drow.row;
          const ws = row.session;
          const live = this.state.liveByWorkSessionId?.get(ws.id);
          const handoff = this.state.pendingHandoffByWorkSessionId?.get(ws.id);
          const visual = resolveWorkSessionVisualState(
            ws.status,
            live,
            row.hasWaitingApprovalTask,
          );
          const isSelected = this.focused && this.selectedIndex === idx && !this.selectedTaskId;
          const isActive = row.isActive;
          const isStuck = visual === 'suspected_stuck';

          const cursor = isSelected ? palette.task('▸') : isActive ? palette.task('┃') : ' ';
          const icon = formatWorkSessionStatusIcon(visual, spinnerTick);
          const codeText = isStuck
            ? palette.bold(palette.stuck(ws.code))
            : isActive
              ? palette.bold(palette.task(ws.code))
              : palette.bold(palette.ink(ws.code));
          const styleTag = compactStyleTag(ws.policy.style);
          const unreadMark = handoff
            ? handoff.outcome === 'failed' || handoff.outcome === 'blocked'
              ? ` ${palette.bold(palette.stuck('✦'))}`
              : ` ${palette.bold(palette.task('✦'))}`
            : '';
          const presetLabel = formatWorkSessionPresetBadge(ws.policy, ws.status, {
            ...(row.hasApprovedPlan !== undefined ? { hasApprovedPlan: row.hasApprovedPlan } : {}),
            ...(row.hasPendingDraftPlan !== undefined
              ? { hasPendingDraftPlan: row.hasPendingDraftPlan }
              : {}),
            ...(row.isShapeAlignmentPending !== undefined
              ? { isShapeAlignmentPending: row.isShapeAlignmentPending }
              : {}),
          });
          const hasTaskProgress = row.totalTasks > 0 || (row.skippedTasks ?? 0) > 0;
          const taskProgressBadge = hasTaskProgress
            ? `${drow.isCollapsed ? '▸' : ''}${row.completedTasks}/${row.totalTasks}`
            : '';
          const taskProgressTail = hasTaskProgress ? ` ${palette.subtle(taskProgressBadge)}` : '';
          const durationEntry = this.state.durationByWorkSessionId?.get(ws.id);
          const resolvedDurationMs =
            durationEntry !== undefined
              ? durationEntry.totalDurationMs > 0 || durationEntry.isLive
                ? durationEntry.totalDurationMs
                : undefined
              : live
                ? Math.max(0, Date.now() - live.startedAt)
                : undefined;
          const isDurationLive = durationEntry !== undefined ? durationEntry.isLive : Boolean(live);
          const durationTail =
            resolvedDurationMs !== undefined
              ? ` ${(isStuck ? palette.stuck : isDurationLive ? palette.running : palette.subtle)(formatDurationMs(resolvedDurationMs))}`
              : '';
          const leftCore = `${cursor} ${icon} ${codeText} ${styleTag}${unreadMark} `;
          const hasPendingActionPresetBadge = Boolean(
            !isDurationLive &&
              !hasTaskProgress &&
              presetLabel &&
              !isClosedSession(ws.status) &&
              (row.isShapeAlignmentPending ||
                (row.hasPendingDraftPlan && !row.hasApprovedPlan) ||
                (ws.policy.phaseGate === 'plan_approval' && !row.hasApprovedPlan)),
          );
          const presetTail = presetLabel ? ` ${palette.subtle(presetLabel)}` : '';
          const includeTaskProgressWithDuration =
            Boolean(taskProgressTail) &&
            innerWidth -
              visibleWidth(leftCore) -
              visibleWidth(durationTail) -
              visibleWidth(taskProgressTail) >=
              3;
          const includeDurationWithPendingPreset =
            Boolean(durationTail) &&
            innerWidth -
              visibleWidth(leftCore) -
              visibleWidth(presetTail) -
              visibleWidth(durationTail) >=
              3;
          const baseMetaTail = hasPendingActionPresetBadge
            ? `${presetTail}${includeDurationWithPendingPreset ? durationTail : ''}`
            : durationTail
              ? `${includeTaskProgressWithDuration ? taskProgressTail : ''}${durationTail}`
              : hasTaskProgress
                ? taskProgressTail
                : presetTail;
          const rowTokStr =
            row.tokenUsage && row.tokenUsage.totalTokens > 0
              ? formatTokenUsageCompact(row.tokenUsage, {
                  ultraCompact: true,
                  includeTotal: false,
                })
              : '';
          const rowTokTail = rowTokStr ? ` ${palette.subtle(rowTokStr)}` : '';
          const includeRowTok =
            Boolean(rowTokTail) &&
            innerWidth -
              visibleWidth(leftCore) -
              visibleWidth(baseMetaTail) -
              visibleWidth(rowTokTail) >=
              6;
          const metaTail = `${baseMetaTail}${includeRowTok ? rowTokTail : ''}`;
          const titleBudget = Math.max(
            3,
            innerWidth - visibleWidth(leftCore) - visibleWidth(metaTail),
          );
          const cleanTitle = sanitizeInlineText(ws.title);
          const clippedTitle =
            visibleWidth(cleanTitle) > titleBudget
              ? truncateToWidth(cleanTitle, titleBudget, '…', false)
              : cleanTitle;
          const titleStyled = isStuck
            ? palette.stuck(clippedTitle)
            : isClosedSession(ws.status)
              ? palette.muted(clippedTitle)
              : palette.ink(clippedTitle);
          const rowText = fitWidth(`${leftCore}${titleStyled}${metaTail}`, innerWidth);
          const panelRow = 2 + lines.length;
          this.renderedRowTargets.set(panelRow, { kind: 'session', index: idx, id: ws.id });
          lines.push(isSelected ? palette.selectedRow(rowText) : rowText);
        } else if (drow.kind === 'active_role') {
          const live = this.state.liveByWorkSessionId?.get(drow.row.session.id);
          const isStuck = Boolean(live?.suspectedStuck);
          const roleRowText = renderSidebarActiveRoleRow(
            drow.entry,
            drow.connector,
            innerWidth,
            spinnerTick,
            isStuck,
          );
          const panelRow = 2 + lines.length;
          this.renderedRowTargets.set(panelRow, {
            kind: 'session',
            index: drow.sessionIndex,
            id: drow.row.session.id,
          });
          lines.push(roleRowText);
        } else if (drow.kind === 'task_ellipsis') {
          const label = t(
            drow.direction === 'above'
              ? 'tui.sidebar.hiddenTasksAbove'
              : 'tui.sidebar.hiddenTasksBelow',
            { count: drow.hiddenCount },
          );
          const ellipsisText = fitWidth(
            `  ${palette.faint(drow.connector)}${palette.subtle(label)}`,
            innerWidth,
          );
          const panelRow = 2 + lines.length;
          this.renderedRowTargets.set(panelRow, {
            kind: 'session',
            index: drow.sessionIndex,
            id: drow.row.session.id,
          });
          lines.push(ellipsisText);
        } else {
          const live = this.state.liveByWorkSessionId?.get(drow.row.session.id);
          const runningMeta = live?.runningTasksById?.get(drow.item.node.id);
          const isAttached = Boolean(
            drow.row.isActive &&
              this.state.attachedTaskKey &&
              drow.item.node.key &&
              drow.item.node.key === this.state.attachedTaskKey,
          );
          const isTaskSelected = this.selectedTaskId === drow.item.node.id;
          const taskTokenUsage = this.state.taskTokenUsageById?.get(drow.item.node.id);
          const taskText = renderSidebarTaskRow(
            drow.item,
            innerWidth,
            spinnerTick,
            isAttached,
            isTaskSelected,
            runningMeta,
            taskTokenUsage,
          );
          const panelRow = 2 + lines.length;
          this.renderedRowTargets.set(panelRow, {
            kind: 'task',
            sessionIndex: drow.sessionIndex,
            id: drow.row.session.id,
            taskId: drow.item.node.id,
          });
          lines.push(isTaskSelected ? palette.selectedRow(taskText) : taskText);
        }
      }
    }

    if (stuckCount > 0) {
      const stuckSample = stuckEntries[0]!;
      const reasonText = sanitizeInlineText(
        stuckSample.stuckReason ?? stuckSample.livenessNote ?? '',
      );
      const durText = stuckSample.startedAt ? formatDurationMs(Date.now() - stuckSample.startedAt) : '';
      const stuckLine = t('tui.sidebar.stuckDetail', {
        prefix: 'bg',
        dur: durText,
        reason: reasonText,
      });
      lines.push(fitWidth(palette.stuck(stuckLine), innerWidth));
    }
    if (this.transientHint) {
      lines.push(fitWidth(palette.warn(this.transientHint), innerWidth));
    }

    if (maxHeight !== undefined) {
      const targetBodyRows = Math.max(0, maxHeight - 2);
      while (lines.length < targetBodyRows) {
        lines.push('');
      }
    }

    const countHeader = isFiltering
      ? `${this.filteredSessions.length}/${totalCount}`
      : `${openCount}/${totalCount}`;
    const leftTitle = `${palette.bold(palette.task(t('tui.sidebar.title')))} ${palette.subtle(countHeader)}`;
    const rightTitle =
      this.focused && this.searchActive
        ? palette.amberPill(t('tui.sidebar.searchPill'))
        : this.focused
          ? palette.amberPill(t('tui.sidebar.focusPill'))
          : isFiltering
            ? palette.task(`/${this.filteredSessions.length}`)
            : safeWidth >= 28
              ? palette.subtle('Ctrl+R')
              : undefined;
    const selectedRow = this.getSelectedSession();
    const selectedHasTasks = Boolean(selectedRow && (selectedRow.taskTree?.length ?? 0) > 0);
    const leftFooter = this.focused
      ? this.searchActive
        ? `${palette.muted('↑↓')} ${palette.subtle(t('tui.picker.move'))} ${palette.muted('↵')} ${palette.subtle('open')} ${palette.muted('Tab')} ${palette.subtle(t('tui.sidebar.filterShort'))} ${palette.muted('Esc')} ${palette.subtle(t('tui.sidebar.clearShort'))}`
        : this.searchQuery.length > 0
          ? `${palette.muted('/')} ${palette.subtle(t('tui.sidebar.editShort'))} ${palette.muted('Esc')} ${palette.subtle(t('tui.sidebar.clearShort'))} ${palette.muted('↵')} ${palette.subtle('open')} ${palette.muted('r/p/a/d')}`
          : this.selectedTaskId
            ? `${palette.muted('/')} ${palette.subtle(t('tui.sidebar.searchShort'))} ${palette.muted('↵')} ${palette.subtle('view')} ${palette.muted('space')} ${palette.subtle(t('tui.sidebar.foldShort'))} ${palette.muted('u')} ${palette.subtle('Main')}`
            : selectedHasTasks
              ? `${palette.muted('/')} ${palette.subtle(t('tui.sidebar.searchShort'))} ${palette.muted('↵')} ${palette.subtle('open')} ${palette.muted('space')} ${palette.subtle(t('tui.sidebar.foldShort'))} ${palette.muted('r/p/a/d')}`
              : `${palette.muted('/')} ${palette.subtle(t('tui.sidebar.searchShort'))} ${palette.muted('↵')} ${palette.subtle('open')} ${palette.muted('r/p/a/d')} ${palette.muted('u')} ${palette.subtle('Main')}`
      : `${palette.muted('Ctrl+T')} ${palette.subtle(t('tui.status.hideCompact'))} · ${palette.muted('Ctrl+N')} ${palette.subtle('inbox')}`;

    const rendered = renderPanel({
      width: safeWidth,
      lines,
      leftTitle,
      ...(rightTitle ? { rightTitle } : {}),
      leftFooter,
      borderFn: this.focused ? palette.task : palette.border,
      paddingX: padX,
    });

    if (maxHeight !== undefined && rendered.length > maxHeight) {
      return rendered.slice(0, maxHeight);
    }
    return rendered;
  }
}

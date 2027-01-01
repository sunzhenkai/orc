import {
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from '@mariozechner/pi-tui';
import type { SessionTaskTreeSnapshot } from '../../../app/session-task-service.js';
import {
  isTaskActivelyExecuting,
  resolveTaskNodeDisplayStatus,
} from '../../../domain/session-task-tree.js';
import {
  formatTokenUsageCompact,
  type BoardTab,
  type SessionCheckpoint,
  type SessionTaskStatus,
  type SessionTaskTreeNode,
  type TokenUsageStats,
  type WorkerEntry,
  type WorkSession,
} from '../../../domain/types.js';
import { t, type MessageKey } from '../../../i18n/index.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { parseMouseInput } from '../mouse.js';
import {
  formatSessionTaskStatusIcon,
  formatWorkerStatusBadge,
  formatWorkSessionStatusBadge,
  resolveWorkSessionVisualState,
} from '../task-status-icons.js';
import {
  fitWidth,
  formatDurationMs,
  formatRelativeTime,
  palette,
  renderPanel,
  sanitizeInlineText,
} from '../theme.js';
import type { SessionSidebarLiveMeta } from './task-sidebar.js';

export interface BoardSessionRow {
  readonly session: WorkSession;
  readonly completedTasks: number;
  readonly totalTasks: number;
  readonly skippedTasks?: number;
  readonly taskTree?: readonly SessionTaskTreeNode[];
  readonly latestCheckpoint?: SessionCheckpoint;
  readonly hasWaitingApprovalTask?: boolean;
  readonly hasApprovedPlan?: boolean;
  readonly hasPendingDraftPlan?: boolean;
  readonly isShapeAlignmentPending?: boolean;
  readonly tokenUsage?: TokenUsageStats;
  readonly isActive: boolean;
}

export interface BoardTaskScopeItem {
  readonly id: string;
  readonly sessionCode?: string;
  readonly label: string;
  readonly snapshot: SessionTaskTreeSnapshot;
}

export interface BoardData {
  readonly domainSlug: string;
  readonly sessions: readonly BoardSessionRow[];
  readonly archivedSessions?: readonly BoardSessionRow[];
  readonly taskScopes: readonly BoardTaskScopeItem[];
  readonly workers: readonly WorkerEntry[];
  readonly runningSinceByTaskKey: ReadonlyMap<string, number>;
  readonly activeToolByTaskKey: ReadonlyMap<string, string>;
  readonly liveByWorkSessionId?: ReadonlyMap<string, SessionSidebarLiveMeta>;
  readonly taskTokenUsageById?: ReadonlyMap<string, TokenUsageStats>;
  readonly spinnerTick?: number;
}

export type BoardOverlayData = BoardData;

export type ArchiveSortOrder = 'desc' | 'asc';

export type BoardAction =
  | { readonly type: 'close' }
  | { readonly type: 'tab_changed'; readonly tab: BoardTab }
  | { readonly type: 'select_session'; readonly sessionCode: string }
  | { readonly type: 'resume_session'; readonly sessionCode: string }
  | { readonly type: 'pause_session'; readonly sessionCode: string }
  | { readonly type: 'archive_session'; readonly sessionCode: string }
  | { readonly type: 'unarchive_session'; readonly sessionCode: string }
  | { readonly type: 'delete_archived_session'; readonly sessionCode: string }
  | { readonly type: 'inspect_archived_session'; readonly sessionCode: string }
  | { readonly type: 'view_plan'; readonly sessionCode: string }
  | { readonly type: 'reassign_worker'; readonly sessionCode: string; readonly taskKey: string }
  | { readonly type: 'attach_worker'; readonly sessionCode: string; readonly taskKey: string }
  | { readonly type: 'retry_worker'; readonly sessionCode: string; readonly taskKey: string }
  | { readonly type: 'inspect_delegation'; readonly delegationId: string }
  | { readonly type: 'cancel_delegation'; readonly delegationId: string };

type CombinedTaskRow =
  | {
      readonly kind: 'tree_task';
      readonly scopeCode?: string;
      readonly node: SessionTaskTreeNode;
      readonly prefix: string;
      readonly connector: string;
      readonly isCollapsed: boolean;
    }
  | {
      readonly kind: 'worker';
      readonly worker: WorkerEntry;
    };

export type FlattenedArchiveRow =
  | {
      readonly kind: 'group';
      readonly dateKey: string;
      readonly label: string;
      readonly count: number;
      readonly isCollapsed: boolean;
    }
  | {
      readonly kind: 'session';
      readonly dateKey: string;
      readonly row: BoardSessionRow;
      readonly timeLabel: string;
      readonly isLastInGroup: boolean;
    };

export const BOARD_WHEEL_SCROLL_ROWS = 1;

const BOARD_TABS: readonly { readonly id: BoardTab; readonly key: string; readonly labelKey: MessageKey }[] = [
  { id: 'sessions', key: '1', labelKey: 'tui.board.tabSessions' },
  { id: 'tasks', key: '2', labelKey: 'tui.board.tabTasksWorkers' },
  { id: 'archive', key: '3', labelKey: 'tui.board.tabArchive' },
];

function formatLocalDateKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return t('tui.board.unknownDate');
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatLocalTimeHm(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatArchiveDateLabel(dateKey: string, now: Date = new Date()): string {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(dateKey)) return dateKey;
  const todayKey = formatLocalDateKey(now.toISOString());
  const yesterdayKey = formatLocalDateKey(new Date(now.getTime() - 86_400_000).toISOString());
  if (dateKey === todayKey) return t('tui.board.today', { date: dateKey });
  if (dateKey === yesterdayKey) return t('tui.board.yesterday', { date: dateKey });
  return dateKey;
}

export function buildFlattenedArchiveRows(
  archivedSessions: readonly BoardSessionRow[],
  sortOrder: ArchiveSortOrder,
  collapsedDates: ReadonlySet<string>,
  now: Date = new Date(),
): FlattenedArchiveRow[] {
  if (archivedSessions.length === 0) return [];
  const sorted = [...archivedSessions].sort((a, b) => {
    const aMs = Date.parse(a.session.archivedAt ?? a.session.updatedAt) || 0;
    const bMs = Date.parse(b.session.archivedAt ?? b.session.updatedAt) || 0;
    const cmp = sortOrder === 'desc' ? bMs - aMs : aMs - bMs;
    if (cmp !== 0) return cmp;
    return sortOrder === 'desc'
      ? b.session.code.localeCompare(a.session.code)
      : a.session.code.localeCompare(b.session.code);
  });

  const groups = new Map<string, BoardSessionRow[]>();
  for (const row of sorted) {
    const key = formatLocalDateKey(row.session.archivedAt ?? row.session.updatedAt);
    const bucket = groups.get(key);
    if (bucket) bucket.push(row);
    else groups.set(key, [row]);
  }

  const out: FlattenedArchiveRow[] = [];
  for (const [dateKey, items] of groups.entries()) {
    const isCollapsed = collapsedDates.has(dateKey);
    out.push({
      kind: 'group',
      dateKey,
      label: formatArchiveDateLabel(dateKey, now),
      count: items.length,
      isCollapsed,
    });
    if (!isCollapsed) {
      items.forEach((row, idx) => {
        out.push({
          kind: 'session',
          dateKey,
          row,
          timeLabel: formatLocalTimeHm(row.session.archivedAt ?? row.session.updatedAt),
          isLastInGroup: idx === items.length - 1,
        });
      });
    }
  }
  return out;
}

function flattenTaskTree(
  roots: readonly SessionTaskTreeNode[],
  scopeCode: string | undefined,
  collapsedIds: ReadonlySet<string>,
): CombinedTaskRow[] {
  const rows: CombinedTaskRow[] = [];
  const visit = (nodes: readonly SessionTaskTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const connector = node.depth === 0 ? '' : isLast ? '└─ ' : '├─ ';
      const isCollapsed = collapsedIds.has(node.id);
      rows.push({
        kind: 'tree_task',
        ...(scopeCode ? { scopeCode } : {}),
        node,
        prefix,
        connector,
        isCollapsed,
      });
      if (node.children.length > 0 && !isCollapsed) {
        const nextPrefix = node.depth === 0 ? '  ' : `${prefix}${isLast ? '   ' : '│  '}`;
        visit(node.children, nextPrefix);
      }
    }
  };
  visit(roots, '');
  return rows;
}

/**
 * Interactive 3-tab Mission Board overlay (`$board`):
 * - Tab 1: Sessions (active WorkSessions lifecycle, checkpoints, resume/pause/archive/plan)
 * - Tab 2: Tasks & Workers (unified SessionTasks hierarchy + active Worker/Delegation bindings)
 * - Tab 3: Archive (archived WorkSessions grouped by date with sole TUI delete confirmation gate)
 */
export class BoardOverlayComponent implements Component, HeightAwareOverlay {
  private activeTab: BoardTab;
  private selectedByTab: Record<BoardTab, number> = { sessions: 0, tasks: 0, archive: 0 };
  private windowStartByTab: Record<BoardTab, number> = { sessions: 0, tasks: 0, archive: 0 };
  private manualWindowStartByTab: Record<BoardTab, number | undefined> = {
    sessions: undefined,
    tasks: undefined,
    archive: undefined,
  };
  private lastViewportRowsByTab: Record<BoardTab, number> = { sessions: 0, tasks: 0, archive: 0 };
  private taskScopeIdx = 0;
  private readonly collapsedTaskIds = new Set<string>();
  private archiveSortOrder: ArchiveSortOrder = 'desc';
  private readonly collapsedArchiveDates = new Set<string>();
  private data: BoardData;
  private maxHeightProvider: (() => number) | undefined;
  private confirmArchiveCode: string | undefined;
  private confirmDeleteArchivedCode: string | undefined;
  private deleteBlockedHintText: string | undefined;

  constructor(
    initialTab: BoardTab,
    initialData: BoardData,
    private readonly onAction: (action: BoardAction) => void,
    private readonly onChange: () => void,
  ) {
    this.activeTab = initialTab;
    this.data = initialData;
  }

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  getActiveTab(): BoardTab {
    return this.activeTab;
  }

  getArchiveSortOrder(): ArchiveSortOrder {
    return this.archiveSortOrder;
  }

  getArchivedRows(): FlattenedArchiveRow[] {
    return this.activeArchiveRows();
  }

  getSelectedIndex(tab: BoardTab = this.activeTab): number {
    return this.selectedByTab[tab];
  }

  getScrollOffset(tab: BoardTab = this.activeTab): number {
    const totalRows = this.rowCountForTab(tab);
    if (totalRows === 0) return 0;
    const avail = this.resolveEstimatedViewportRows(tab);
    const maxStart = Math.max(0, totalRows - avail);
    if (this.manualWindowStartByTab[tab] !== undefined) {
      return Math.max(0, Math.min(maxStart, this.manualWindowStartByTab[tab]!));
    }
    return Math.max(0, Math.min(this.selectedByTab[tab] - Math.floor(avail / 2), maxStart));
  }

  scrollBy(delta: number): boolean {
    if (delta === 0) return false;
    const tab = this.activeTab;
    const totalRows = this.rowCountForTab(tab);
    if (totalRows === 0) return false;
    const avail = this.resolveEstimatedViewportRows(tab);
    const maxStart = Math.max(0, totalRows - avail);
    const current = this.getScrollOffset(tab);
    const next = Math.max(0, Math.min(maxStart, current + delta));
    if (next === current) return false;
    this.manualWindowStartByTab[tab] = next;
    this.windowStartByTab[tab] = next;
    this.onChange();
    return true;
  }

  updateData(next: BoardData): void {
    this.data = next;
    if (
      this.confirmArchiveCode &&
      !this.data.sessions.some((r) => r.session.code === this.confirmArchiveCode)
    ) {
      this.confirmArchiveCode = undefined;
    }
    const archivedList = this.data.archivedSessions ?? [];
    if (
      this.confirmDeleteArchivedCode &&
      !archivedList.some((r) => r.session.code === this.confirmDeleteArchivedCode)
    ) {
      this.confirmDeleteArchivedCode = undefined;
    }
    const prevScopeIdx = this.taskScopeIdx;
    if (this.taskScopeIdx >= this.data.taskScopes.length) {
      this.taskScopeIdx = Math.max(0, this.data.taskScopes.length - 1);
    }
    if (this.taskScopeIdx !== prevScopeIdx) {
      this.manualWindowStartByTab.tasks = undefined;
      this.windowStartByTab.tasks = 0;
    }
    this.clampSelection();
    this.clampScrollForTab(this.activeTab);
  }

  getConfirmArchiveCode(): string | undefined {
    return this.confirmArchiveCode;
  }

  private isSessionRowRunning(row: BoardSessionRow): boolean {
    const live = this.data.liveByWorkSessionId?.get(row.session.id);
    if (live || row.hasWaitingApprovalTask) return true;
    const hasRunningTask = (nodes: readonly SessionTaskTreeNode[] | undefined): boolean => {
      if (!nodes) return false;
      for (const n of nodes) {
        if (isTaskActivelyExecuting(n)) return true;
        if (n.children.length > 0 && hasRunningTask(n.children)) return true;
      }
      return false;
    };
    return hasRunningTask(row.taskTree);
  }

  private formatSessionRowRunningDetail(row: BoardSessionRow): string {
    const live = this.data.liveByWorkSessionId?.get(row.session.id);
    const parts: string[] = [];
    if (live) {
      if (live.startedAt) {
        parts.push(formatDurationMs(Math.max(0, Date.now() - live.startedAt)));
      }
      if (live.activeToolName) {
        parts.push(t('tui.archiveConfirm.detailTool', { tool: live.activeToolName }));
      }
      if (live.waitingApproval) {
        parts.push(t('tui.archiveConfirm.detailWaitingApproval'));
      }
      if (live.suspectedStuck) {
        parts.push(t('tui.archiveConfirm.detailSuspectedStuck'));
      }
      if (live.activeRoles && live.activeRoles.length > 0) {
        parts.push(
          live.activeRoles
            .slice(0, 2)
            .map((r) => r.label ?? `@${r.roleId}`)
            .join(', '),
        );
      }
    } else if (row.hasWaitingApprovalTask) {
      parts.push(t('tui.archiveConfirm.detailWaitingApproval'));
    }
    return parts.length > 0 ? ` (${parts.join(' · ')})` : '';
  }

  invalidate(): void {
    // Re-rendered dynamically
  }

  private activeTaskAndWorkerRows(): CombinedTaskRow[] {
    const scope = this.data.taskScopes[this.taskScopeIdx];
    const treeRows = scope
      ? flattenTaskTree(scope.snapshot.roots, scope.sessionCode, this.collapsedTaskIds)
      : [];
    const workerRows: CombinedTaskRow[] = this.data.workers.map((worker) => ({
      kind: 'worker',
      worker,
    }));
    return [...treeRows, ...workerRows];
  }

  private activeArchiveRows(): FlattenedArchiveRow[] {
    return buildFlattenedArchiveRows(
      this.data.archivedSessions ?? [],
      this.archiveSortOrder,
      this.collapsedArchiveDates,
    );
  }

  private rowCountForTab(tab: BoardTab): number {
    if (tab === 'sessions') return this.data.sessions.length;
    if (tab === 'tasks') return this.activeTaskAndWorkerRows().length;
    return this.activeArchiveRows().length;
  }

  private currentRowCount(): number {
    return this.rowCountForTab(this.activeTab);
  }

  private resolveEstimatedViewportRows(tab: BoardTab): number {
    const recorded = this.lastViewportRowsByTab[tab];
    if (recorded > 0) return recorded;
    const maxTotalHeight = this.maxHeightProvider
      ? Math.max(10, Math.floor(this.maxHeightProvider()))
      : 26;
    const bodyBudget = Math.max(4, maxTotalHeight - 6);
    let headerRows = 0;
    if (tab === 'sessions') {
      if (this.confirmArchiveCode || this.deleteBlockedHintText) headerRows = 1;
    } else if (tab === 'tasks') {
      if (this.data.taskScopes.length > 0) headerRows = 1;
    } else if (this.confirmDeleteArchivedCode) {
      headerRows = 1;
    }
    return Math.max(1, bodyBudget - headerRows);
  }

  private resolveWindowStart(tab: BoardTab, totalRows: number, avail: number): number {
    const maxStart = Math.max(0, totalRows - avail);
    const manual = this.manualWindowStartByTab[tab];
    let start: number;
    if (manual !== undefined) {
      start = Math.max(0, Math.min(maxStart, manual));
      this.manualWindowStartByTab[tab] = start;
    } else {
      const sel = this.selectedByTab[tab];
      start = Math.max(0, Math.min(sel - Math.floor(avail / 2), maxStart));
    }
    this.windowStartByTab[tab] = start;
    this.lastViewportRowsByTab[tab] = avail;
    return start;
  }

  private clampScrollForTab(tab: BoardTab): void {
    const totalRows = this.rowCountForTab(tab);
    if (totalRows === 0) {
      this.windowStartByTab[tab] = 0;
      this.manualWindowStartByTab[tab] = undefined;
      return;
    }
    const avail = this.resolveEstimatedViewportRows(tab);
    const maxStart = Math.max(0, totalRows - avail);
    if (this.windowStartByTab[tab] > maxStart) {
      this.windowStartByTab[tab] = maxStart;
    }
    if (
      this.manualWindowStartByTab[tab] !== undefined &&
      this.manualWindowStartByTab[tab]! > maxStart
    ) {
      this.manualWindowStartByTab[tab] = maxStart;
    }
  }

  private clampSelection(): void {
    const count = this.currentRowCount();
    if (count === 0) {
      this.selectedByTab[this.activeTab] = 0;
      return;
    }
    const cur = this.selectedByTab[this.activeTab];
    if (cur >= count) this.selectedByTab[this.activeTab] = count - 1;
    if (cur < 0) this.selectedByTab[this.activeTab] = 0;
  }

  private switchTab(tab: BoardTab): void {
    if (this.activeTab === tab) return;
    this.confirmArchiveCode = undefined;
    this.confirmDeleteArchivedCode = undefined;
    this.deleteBlockedHintText = undefined;
    this.activeTab = tab;
    this.clampSelection();
    this.clampScrollForTab(tab);
    this.onAction({ type: 'tab_changed', tab });
    this.onChange();
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    const mouse = parseMouseInput(data);
    if (mouse) {
      if (mouse.kind === 'wheel_up') {
        this.scrollBy(-BOARD_WHEEL_SCROLL_ROWS);
      } else if (mouse.kind === 'wheel_down') {
        this.scrollBy(BOARD_WHEEL_SCROLL_ROWS);
      }
      return;
    }

    if (this.activeTab === 'sessions' && this.confirmArchiveCode) {
      if (isKeyRepeat(data) || matchesKey(data, 'ctrl+c')) return;
      const code = this.confirmArchiveCode;
      const targetRow = this.data.sessions.find((r) => r.session.code === code);
      const isRunning = targetRow ? this.isSessionRowRunning(targetRow) : false;
      const confirmed = isRunning
        ? data === 'y' || data === 'Y'
        : data === 'y' || data === 'Y' || matchesKey(data, 'enter');
      this.confirmArchiveCode = undefined;
      if (confirmed) {
        this.onAction({ type: 'archive_session', sessionCode: code });
      }
      this.onChange();
      return;
    }

    if (this.activeTab === 'archive' && this.confirmDeleteArchivedCode) {
      if (data === 'y' || data === 'Y' || matchesKey(data, 'enter')) {
        const code = this.confirmDeleteArchivedCode;
        this.confirmDeleteArchivedCode = undefined;
        this.onAction({ type: 'delete_archived_session', sessionCode: code });
        this.onChange();
        return;
      }
      this.confirmDeleteArchivedCode = undefined;
      this.onChange();
      return;
    }

    if (matchesKey(data, 'escape') || data === 'q') {
      if (isKeyRepeat(data)) return;
      this.onAction({ type: 'close' });
      return;
    }
    if (data === '1') return this.switchTab('sessions');
    if (data === '2') return this.switchTab('tasks');
    if (data === '3') return this.switchTab('archive');
    if (matchesKey(data, 'tab') || matchesKey(data, 'right') || data === 'l') {
      const idx = BOARD_TABS.findIndex((tb) => tb.id === this.activeTab);
      return this.switchTab(BOARD_TABS[(idx + 1) % BOARD_TABS.length]!.id);
    }
    if (matchesKey(data, 'left') || data === 'h') {
      const idx = BOARD_TABS.findIndex((tb) => tb.id === this.activeTab);
      return this.switchTab(BOARD_TABS[(idx - 1 + BOARD_TABS.length) % BOARD_TABS.length]!.id);
    }

    if (matchesKey(data, 'down') || data === 'j') {
      const count = this.currentRowCount();
      if (count > 0) {
        this.manualWindowStartByTab[this.activeTab] = undefined;
        this.selectedByTab[this.activeTab] = (this.selectedByTab[this.activeTab] + 1) % count;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'up') || data === 'k') {
      const count = this.currentRowCount();
      if (count > 0) {
        this.manualWindowStartByTab[this.activeTab] = undefined;
        this.selectedByTab[this.activeTab] =
          (this.selectedByTab[this.activeTab] - 1 + count) % count;
        this.onChange();
      }
      return;
    }

    if (this.activeTab === 'sessions') {
      const row = this.data.sessions[this.selectedByTab.sessions];
      if (!row) return;
      const code = row.session.code;
      if (data === 'x' || data === 'X' || data === 'd' || data === 'D') {
        this.deleteBlockedHintText = t('tui.board.deleteBlockedHint');
        this.onChange();
        return;
      }
      this.deleteBlockedHintText = undefined;
      if (matchesKey(data, 'enter')) {
        this.onAction({ type: 'select_session', sessionCode: code });
      } else if (data === 'r' || data === 'R') {
        this.onAction({ type: 'resume_session', sessionCode: code });
      } else if (data === 'p' || data === 'P') {
        this.onAction({ type: 'pause_session', sessionCode: code });
      } else if (data === 'a' || data === 'A') {
        this.confirmArchiveCode = code;
        this.onChange();
      } else if (data === 'v' || data === 'V') {
        this.onAction({ type: 'view_plan', sessionCode: code });
      }
      return;
    }

    if (this.activeTab === 'tasks') {
      if (data === '[' || data === ']') {
        if (this.data.taskScopes.length > 1) {
          const dir = data === ']' ? 1 : -1;
          this.taskScopeIdx =
            (this.taskScopeIdx + dir + this.data.taskScopes.length) % this.data.taskScopes.length;
          this.selectedByTab.tasks = 0;
          this.manualWindowStartByTab.tasks = undefined;
          this.windowStartByTab.tasks = 0;
          this.onChange();
        }
        return;
      }
      const rows = this.activeTaskAndWorkerRows();
      const row = rows[this.selectedByTab.tasks];
      if (!row) return;
      if (row.kind === 'tree_task') {
        if (matchesKey(data, 'enter') || data === ' ') {
          if (row.node.children.length > 0) {
            if (this.collapsedTaskIds.has(row.node.id)) this.collapsedTaskIds.delete(row.node.id);
            else this.collapsedTaskIds.add(row.node.id);
            this.manualWindowStartByTab.tasks = undefined;
            this.clampSelection();
            this.onChange();
          } else if (row.scopeCode && row.node.key) {
            this.onAction({ type: 'attach_worker', sessionCode: row.scopeCode, taskKey: row.node.key });
          }
        } else if ((data === 'r' || data === 'R') && row.scopeCode && row.node.key) {
          this.onAction({ type: 'retry_worker', sessionCode: row.scopeCode, taskKey: row.node.key });
        } else if ((data === 'w' || data === 'W') && row.scopeCode && row.node.key) {
          this.onAction({
            type: 'reassign_worker',
            sessionCode: row.scopeCode,
            taskKey: row.node.key,
          });
        }
        return;
      }

      const w = row.worker;
      if (w.role === 'delegation' && w.delegationId) {
        if (matchesKey(data, 'enter') || data === 'v') {
          this.onAction({ type: 'inspect_delegation', delegationId: w.delegationId });
        } else if (data === 'x') {
          this.onAction({ type: 'cancel_delegation', delegationId: w.delegationId });
        }
      } else if (w.taskKey) {
        if (matchesKey(data, 'enter')) {
          this.onAction({ type: 'attach_worker', sessionCode: w.sessionCode, taskKey: w.taskKey });
        } else if (data === 'r' || data === 'R') {
          this.onAction({ type: 'retry_worker', sessionCode: w.sessionCode, taskKey: w.taskKey });
        } else if (data === 'w' || data === 'W') {
          this.onAction({
            type: 'reassign_worker',
            sessionCode: w.sessionCode,
            taskKey: w.taskKey,
          });
        }
      }
      return;
    }

    // Archive tab
    if (data === 's' || data === 'S') {
      this.archiveSortOrder = this.archiveSortOrder === 'desc' ? 'asc' : 'desc';
      this.manualWindowStartByTab.archive = undefined;
      this.clampSelection();
      this.onChange();
      return;
    }
    if (data === 'z' || data === 'Z') {
      const allDateKeys = [
        ...new Set(
          this.activeArchiveRows()
            .filter((r): r is Extract<FlattenedArchiveRow, { kind: 'group' }> => r.kind === 'group')
            .map((r) => r.dateKey),
        ),
      ];
      const allCollapsed =
        allDateKeys.length > 0 && allDateKeys.every((k) => this.collapsedArchiveDates.has(k));
      this.collapsedArchiveDates.clear();
      if (!allCollapsed) {
        for (const k of allDateKeys) this.collapsedArchiveDates.add(k);
      }
      this.manualWindowStartByTab.archive = undefined;
      this.clampSelection();
      this.onChange();
      return;
    }
    const archiveRows = this.activeArchiveRows();
    const row = archiveRows[this.selectedByTab.archive];
    if (!row) return;
    if (row.kind === 'group') {
      if (matchesKey(data, 'enter') || data === ' ') {
        if (this.collapsedArchiveDates.has(row.dateKey)) {
          this.collapsedArchiveDates.delete(row.dateKey);
        } else {
          this.collapsedArchiveDates.add(row.dateKey);
        }
        this.manualWindowStartByTab.archive = undefined;
        this.clampSelection();
        this.onChange();
      }
      return;
    }
    const code = row.row.session.code;
    if (matchesKey(data, 'enter')) {
      this.onAction({ type: 'inspect_archived_session', sessionCode: code });
    } else if (data === 'u' || data === 'U') {
      this.onAction({ type: 'unarchive_session', sessionCode: code });
    } else if (data === 'r' || data === 'R') {
      this.onAction({ type: 'resume_session', sessionCode: code });
    } else if (data === 'd' || data === 'D' || data === 'x' || data === 'X') {
      this.confirmDeleteArchivedCode = code;
      this.onChange();
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(24, width);
    const padX = safeWidth >= 28 ? 1 : 0;
    const innerWidth = Math.max(12, safeWidth - 2 - padX * 2);
    const maxTotalHeight = this.maxHeightProvider
      ? Math.max(10, Math.floor(this.maxHeightProvider()))
      : 26;
    const spinnerTick = this.data.spinnerTick ?? 0;

    const tabBar = BOARD_TABS.map((tb) => {
      const count =
        tb.id === 'sessions'
          ? this.data.sessions.length
          : tb.id === 'tasks'
            ? this.activeTaskAndWorkerRows().length
            : (this.data.archivedSessions?.length ?? 0);
      const label = `${t(tb.labelKey)} (${count})`;
      return tb.id === this.activeTab
        ? palette.amberPill(` ${label} `)
        : palette.subtle(` ${label} `);
    }).join(' ');

    const bodyBudget = Math.max(4, maxTotalHeight - 6);
    const bodyLines: string[] = [];
    const sel = this.selectedByTab[this.activeTab];
    let scrollRange: { readonly start: number; readonly end: number; readonly total: number } | undefined;

    if (this.activeTab === 'sessions') {
      if (this.confirmArchiveCode) {
        const targetRow = this.data.sessions.find(
          (r) => r.session.code === this.confirmArchiveCode,
        );
        if (targetRow) {
          const isRunning = this.isSessionRowRunning(targetRow);
          const cleanTitle = sanitizeInlineText(targetRow.session.title);
          const promptText = isRunning
            ? t('tui.board.archiveConfirmRunning', {
                code: targetRow.session.code,
                title: cleanTitle,
                detail: this.formatSessionRowRunningDetail(targetRow),
              })
            : t('tui.board.archiveConfirm', {
                code: targetRow.session.code,
                title: cleanTitle,
              });
          const styled = isRunning
            ? palette.bold(palette.err(promptText))
            : palette.bold(palette.warn(promptText));
          const maxBannerLines = Math.max(1, bodyBudget - 1);
          for (const line of wrapTextWithAnsi(styled, innerWidth).slice(0, maxBannerLines)) {
            bodyLines.push(fitWidth(line, innerWidth));
          }
        }
      } else if (this.deleteBlockedHintText) {
        bodyLines.push(fitWidth(palette.warn(this.deleteBlockedHintText), innerWidth));
      }
      if (this.data.sessions.length === 0) {
        this.windowStartByTab.sessions = 0;
        this.manualWindowStartByTab.sessions = undefined;
        bodyLines.push(palette.subtle('  (No active work sessions in this domain)'));
      } else {
        const avail = Math.max(1, bodyBudget - bodyLines.length);
        const start = this.resolveWindowStart('sessions', this.data.sessions.length, avail);
        const slice = this.data.sessions.slice(start, start + avail);
        if (this.data.sessions.length > avail) {
          scrollRange = {
            start: start + 1,
            end: Math.min(this.data.sessions.length, start + slice.length),
            total: this.data.sessions.length,
          };
        }
        slice.forEach((row, i) => {
          const idx = start + i;
          const ws = row.session;
          const live = this.data.liveByWorkSessionId?.get(ws.id);
          const visual = resolveWorkSessionVisualState(ws.status, live, row.hasWaitingApprovalTask);
          const badge = formatWorkSessionStatusBadge(visual, spinnerTick);
          const styleTag = ws.policy.style === 'sage' ? palette.sage('[SG]') : palette.task('[OR]');
          const taskProgress =
            row.totalTasks > 0 || (row.skippedTasks ?? 0) > 0
              ? palette.subtle(
                  ` tasks:${row.completedTasks}/${row.totalTasks}${row.skippedTasks ? ` · ${row.skippedTasks}↷` : ''}`,
                )
              : '';
          const wt = ws.worktree?.status === 'active' ? palette.subtle(` ⎇${ws.worktree.branch}`) : '';
          const tokStr =
            row.tokenUsage && row.tokenUsage.totalTokens > 0
              ? formatTokenUsageCompact(row.tokenUsage, { ultraCompact: true })
              : '';
          const tokTag = tokStr ? palette.muted(` ${tokStr}`) : '';
          const time = palette.subtle(` ${formatRelativeTime(ws.updatedAt)}`);
          const marker = idx === sel ? palette.task('▸') : row.isActive ? palette.chat('●') : ' ';
          const prefix = `${marker} ${palette.bold(palette.task(ws.code))} ${styleTag} ${badge} `;
          const cleanTitle = sanitizeInlineText(ws.title);
          const fullSuffix = `${taskProgress}${tokTag}${wt}${time}`;
          const compactSuffix = `${taskProgress}${tokTag}${time}`;
          const chosenSuffix =
            visibleWidth(prefix) + visibleWidth(fullSuffix) + 8 <= innerWidth
              ? fullSuffix
              : visibleWidth(prefix) + visibleWidth(compactSuffix) + 8 <= innerWidth
                ? compactSuffix
                : `${taskProgress}${time}`;
          const titleAvail = Math.max(4, innerWidth - visibleWidth(prefix) - visibleWidth(chosenSuffix));
          const clippedTitle =
            visibleWidth(cleanTitle) > titleAvail
              ? truncateToWidth(cleanTitle, titleAvail, '…', false)
              : cleanTitle;
          const line = fitWidth(
            `${prefix}${palette.ink(clippedTitle)}${chosenSuffix}`,
            innerWidth,
          );
          bodyLines.push(idx === sel ? palette.selectedRow(line) : line);
        });
      }
    } else if (this.activeTab === 'tasks') {
      if (this.data.taskScopes.length > 0) {
        const scope = this.data.taskScopes[this.taskScopeIdx]!;
        const scopeHint =
          this.data.taskScopes.length > 1
            ? ` [${this.taskScopeIdx + 1}/${this.data.taskScopes.length} · [/] switch]`
            : '';
        const skippedBadge =
          scope.snapshot.summary.skipped > 0
            ? palette.subtle(t('tui.mission.todosSkipped', { count: scope.snapshot.summary.skipped }))
            : '';
        bodyLines.push(
          fitWidth(
            `${palette.bold(palette.chat(scope.label))} ${palette.ok(`${scope.snapshot.summary.done}/${scope.snapshot.summary.total}`)}${skippedBadge}${palette.subtle(scopeHint)}`,
            innerWidth,
          ),
        );
      }
      const rows = this.activeTaskAndWorkerRows();
      if (rows.length === 0) {
        this.windowStartByTab.tasks = 0;
        this.manualWindowStartByTab.tasks = undefined;
        bodyLines.push(palette.subtle('  (No session tasks or workers yet)'));
      } else {
        const avail = Math.max(1, bodyBudget - bodyLines.length);
        const start = this.resolveWindowStart('tasks', rows.length, avail);
        const slice = rows.slice(start, start + avail);
        if (rows.length > avail) {
          scrollRange = {
            start: start + 1,
            end: Math.min(rows.length, start + slice.length),
            total: rows.length,
          };
        }
        slice.forEach((row, i) => {
          const idx = start + i;
          const marker = idx === sel ? palette.task('▸') : ' ';
          if (row.kind === 'tree_task') {
            const icon = formatSessionTaskStatusIcon(
              resolveTaskNodeDisplayStatus(row.node),
              spinnerTick,
              { taskKind: row.node.taskKind },
            );
            const fold =
              row.node.children.length > 0
                ? row.isCollapsed
                  ? `[+${row.node.children.length}] `
                  : ''
                : '';
            const keyTag = row.node.key
              ? `${palette.subtask(`[${row.node.key}]`)} `
              : row.node.taskKind === 'proposal'
                ? `${palette.warn('?prop')} `
                : '';
            const roleTag = row.node.roleId ? palette.info(` @${row.node.roleId}`) : '';
            const taskTok = this.data.taskTokenUsageById?.get(row.node.id);
            const fullTok =
              taskTok && taskTok.totalTokens > 0 ? formatTokenUsageCompact(taskTok) : '';
            const ultraTok =
              taskTok && taskTok.totalTokens > 0
                ? formatTokenUsageCompact(taskTok, { ultraCompact: true, includeTotal: false })
                : '';
            const prefix = `${marker} ${palette.faint(`${row.prefix}${row.connector}`)}${icon} ${fold}${keyTag}`;
            const fullSuffix = fullTok
              ? `${roleTag} ${palette.subtle('·')} ${palette.subtle(fullTok)}`
              : roleTag;
            const ultraSuffix = ultraTok
              ? `${roleTag} ${palette.subtle('·')} ${palette.subtle(ultraTok)}`
              : roleTag;
            const chosenSuffix =
              fullTok && visibleWidth(prefix) + visibleWidth(fullSuffix) + 8 <= innerWidth
                ? fullSuffix
                : ultraTok && visibleWidth(prefix) + visibleWidth(ultraSuffix) + 8 <= innerWidth
                  ? ultraSuffix
                  : roleTag;
            const titleAvail = Math.max(4, innerWidth - visibleWidth(prefix) - visibleWidth(chosenSuffix));
            const cleanNodeTitle = sanitizeInlineText(row.node.title);
            const clippedNodeTitle =
              visibleWidth(cleanNodeTitle) > titleAvail
                ? truncateToWidth(cleanNodeTitle, titleAvail, '…', false)
                : cleanNodeTitle;
            const line = fitWidth(
              `${prefix}${palette.ink(clippedNodeTitle)}${chosenSuffix}`,
              innerWidth,
            );
            bodyLines.push(idx === sel ? palette.selectedRow(line) : line);
          } else {
            const w = row.worker;
            const badge = formatWorkerStatusBadge(w.status, spinnerTick);
            const started =
              (w.taskId ? this.data.runningSinceByTaskKey.get(w.taskId) : undefined) ??
              (w.taskKey ? this.data.runningSinceByTaskKey.get(w.taskKey) : undefined);
            const dur = started ? palette.running(` ${formatDurationMs(Date.now() - started)}`) : '';
            const workerTok = w.taskId ? this.data.taskTokenUsageById?.get(w.taskId) : undefined;
            const fullTok =
              workerTok && workerTok.totalTokens > 0 ? formatTokenUsageCompact(workerTok) : '';
            const ultraTok =
              workerTok && workerTok.totalTokens > 0
                ? formatTokenUsageCompact(workerTok, { ultraCompact: true, includeTotal: false })
                : '';
            const key = w.taskKey ? `:${w.taskKey}` : w.specialistRole ? ` @${w.specialistRole}` : '';
            const prefix = `${marker} ${palette.bold(palette.info(`${w.sessionCode}${key}`))} ${badge} ${palette.muted(w.effectiveAgentLabel)} `;
            const fullSuffix = `${fullTok ? ` ${palette.subtle('·')} ${palette.subtle(fullTok)}` : ''}${dur}`;
            const ultraSuffix = `${ultraTok ? ` ${palette.subtle('·')} ${palette.subtle(ultraTok)}` : ''}${dur}`;
            const chosenSuffix =
              fullTok && visibleWidth(prefix) + visibleWidth(fullSuffix) + 8 <= innerWidth
                ? fullSuffix
                : ultraTok && visibleWidth(prefix) + visibleWidth(ultraSuffix) + 8 <= innerWidth
                  ? ultraSuffix
                  : dur;
            const titleAvail = Math.max(4, innerWidth - visibleWidth(prefix) - visibleWidth(chosenSuffix));
            const cleanWorkerTitle = sanitizeInlineText(w.taskTitle ?? w.sessionTitle);
            const clippedWorkerTitle =
              visibleWidth(cleanWorkerTitle) > titleAvail
                ? truncateToWidth(cleanWorkerTitle, titleAvail, '…', false)
                : cleanWorkerTitle;
            const line = fitWidth(
              `${prefix}${palette.ink(clippedWorkerTitle)}${chosenSuffix}`,
              innerWidth,
            );
            bodyLines.push(idx === sel ? palette.selectedRow(line) : line);
          }
        });
      }
    } else {
      const archiveRows = this.activeArchiveRows();
      if (this.confirmDeleteArchivedCode) {
        bodyLines.push(
          fitWidth(
            palette.bold(
              palette.err(
                `Permanently delete archived session ${this.confirmDeleteArchivedCode}? Press y/Enter to confirm, any other key to cancel.`,
              ),
            ),
            innerWidth,
          ),
        );
      }
      if (archiveRows.length === 0) {
        this.windowStartByTab.archive = 0;
        this.manualWindowStartByTab.archive = undefined;
        bodyLines.push(palette.subtle('  (No archived sessions)'));
      } else {
        const avail = Math.max(1, bodyBudget - bodyLines.length);
        const start = this.resolveWindowStart('archive', archiveRows.length, avail);
        const slice = archiveRows.slice(start, start + avail);
        if (archiveRows.length > avail) {
          scrollRange = {
            start: start + 1,
            end: Math.min(archiveRows.length, start + slice.length),
            total: archiveRows.length,
          };
        }
        slice.forEach((row, i) => {
          const idx = start + i;
          const marker = idx === sel ? palette.task('▸') : ' ';
          if (row.kind === 'group') {
            const fold = row.isCollapsed ? '▸' : '▾';
            const line = fitWidth(
              `${marker} ${palette.bold(palette.muted(`${fold} ${row.label}`))} ${palette.subtle(`(${row.count})`)}`,
              innerWidth,
            );
            bodyLines.push(idx === sel ? palette.selectedRow(line) : line);
          } else {
            const ws = row.row.session;
            const visual = resolveWorkSessionVisualState(ws.status);
            const badge = formatWorkSessionStatusBadge(visual, 0);
            const conn = row.isLastInGroup ? '└─' : '├─';
            const archTokStr =
              row.row.tokenUsage && row.row.tokenUsage.totalTokens > 0
                ? formatTokenUsageCompact(row.row.tokenUsage, { ultraCompact: true })
                : '';
            const archTokTag = archTokStr ? ` ${palette.muted(archTokStr)}` : '';
            const archPrefix = `${marker} ${palette.faint(conn)} ${palette.bold(palette.muted(ws.code))} ${badge} `;
            const archTimeSuffix = row.timeLabel ? ` ${palette.subtle(row.timeLabel)}` : '';
            const archFullSuffix = `${archTokTag}${archTimeSuffix}`;
            const chosenArchSuffix =
              archTokTag && visibleWidth(archPrefix) + visibleWidth(archFullSuffix) + 8 <= innerWidth
                ? archFullSuffix
                : archTimeSuffix;
            const cleanArchTitle = sanitizeInlineText(ws.title);
            const archTitleAvail = Math.max(
              4,
              innerWidth - visibleWidth(archPrefix) - visibleWidth(chosenArchSuffix),
            );
            const clippedArchTitle =
              visibleWidth(cleanArchTitle) > archTitleAvail
                ? truncateToWidth(cleanArchTitle, archTitleAvail, '…', false)
                : cleanArchTitle;
            const line = fitWidth(
              `${archPrefix}${palette.ink(clippedArchTitle)}${chosenArchSuffix}`,
              innerWidth,
            );
            bodyLines.push(idx === sel ? palette.selectedRow(line) : line);
          }
        });
      }
    }

    if (bodyLines.length > bodyBudget) {
      bodyLines.length = bodyBudget;
    }
    while (bodyLines.length < bodyBudget) {
      bodyLines.push('');
    }

    const panelLines: string[] = [
      fitWidth(tabBar, innerWidth),
      palette.border('─'.repeat(innerWidth)),
      ...bodyLines,
    ];

    const footer =
      this.activeTab === 'sessions'
        ? '1-3/Tab tab · ↑↓ move · Enter open · r resume · p pause · a archive · v plan · Esc close'
        : this.activeTab === 'tasks'
          ? '1-3/Tab tab · [/] scope · ↑↓ move · Enter attach/fold · w assign · r retry · Esc close'
          : `1-3/Tab tab · s sort(${this.archiveSortOrder}) · Enter inspect · u unarchive · r resume · d delete · Esc close`;

    const rightTitle = scrollRange
      ? palette.subtle(`${scrollRange.start}-${scrollRange.end}/${scrollRange.total} · $board`)
      : palette.subtle('$board');

    return renderPanel({
      width: safeWidth,
      lines: panelLines,
      leftTitle: `${palette.bold(palette.task('◆ Mission Board'))} ${palette.subtle(`[${this.data.domainSlug}]`)}`,
      rightTitle,
      leftFooter: palette.subtle(footer),
      borderFn: palette.task,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}

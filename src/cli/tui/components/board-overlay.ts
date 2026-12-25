import { isKeyRepeat, matchesKey, type Component } from '@mariozechner/pi-tui';
import type { TodoTreeSnapshot } from '../../../app/todo-service.js';
import type {
  BoardTab,
  Task,
  TaskCheckpoint,
  TaskTier,
  TodoStatus,
  TodoTreeNode,
  WorkerEntry,
} from '../../../domain/types.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { t, type MessageKey } from '../../../i18n/index.js';
import {
  formatTaskStatusBadge,
  formatWorkerStatusBadge,
  resolveTaskVisualState,
} from '../task-status-icons.js';
import {
  fitWidth,
  formatDurationMs,
  formatRelativeTime,
  palette,
  renderPanel,
  sanitizeInlineText,
} from '../theme.js';
import type { TaskSidebarLiveMeta } from './task-sidebar.js';

export interface BoardTaskRow {
  readonly task: Task;
  readonly completedSubtasks: number;
  readonly totalSubtasks: number;
  readonly latestCheckpoint?: TaskCheckpoint;
  readonly hasWaitingApprovalSubtask?: boolean;
  readonly isActive: boolean;
}

export interface BoardTodoScopeItem {
  readonly id: string;
  readonly label: string;
  readonly snapshot: TodoTreeSnapshot;
}

export interface BoardData {
  readonly domainSlug: string;
  readonly tasks: readonly BoardTaskRow[];
  readonly archivedTasks?: readonly BoardTaskRow[];
  readonly todoScopes: readonly BoardTodoScopeItem[];
  readonly workers: readonly WorkerEntry[];
  readonly runningSinceBySubtaskKey: ReadonlyMap<string, number>;
  readonly activeToolBySubtaskKey: ReadonlyMap<string, string>;
  readonly liveByTaskId?: ReadonlyMap<string, TaskSidebarLiveMeta>;
  readonly spinnerTick?: number;
}

export type ArchiveSortOrder = 'desc' | 'asc';

export type BoardAction =
  | { readonly type: 'close' }
  | { readonly type: 'tab_changed'; readonly tab: BoardTab }
  | { readonly type: 'select_task'; readonly taskCode: string }
  | { readonly type: 'resume_task'; readonly taskCode: string }
  | { readonly type: 'pause_task'; readonly taskCode: string }
  | { readonly type: 'archive_task'; readonly taskCode: string }
  | { readonly type: 'unarchive_task'; readonly taskCode: string }
  | { readonly type: 'delete_archived_task'; readonly taskCode: string }
  | { readonly type: 'inspect_archived_task'; readonly taskCode: string }
  | { readonly type: 'view_plan'; readonly taskCode: string }
  | { readonly type: 'reassign_worker'; readonly taskCode: string; readonly subtaskKey: string }
  | { readonly type: 'attach_worker'; readonly taskCode: string; readonly subtaskKey: string }
  | { readonly type: 'retry_worker'; readonly taskCode: string; readonly subtaskKey: string }
  | { readonly type: 'inspect_delegation'; readonly delegationId: string }
  | { readonly type: 'cancel_delegation'; readonly delegationId: string };

interface FlattenedTodoRow {
  readonly node: TodoTreeNode;
  readonly prefix: string;
  readonly connector: string;
  readonly isCollapsed: boolean;
}

export type FlattenedArchiveRow =
  | {
      readonly kind: 'group';
      readonly dateKey: string;
      readonly label: string;
      readonly count: number;
      readonly isCollapsed: boolean;
    }
  | {
      readonly kind: 'task';
      readonly dateKey: string;
      readonly row: BoardTaskRow;
      readonly timeLabel: string;
      readonly isLastInGroup: boolean;
    };

const BOARD_TABS: readonly { readonly id: BoardTab; readonly key: string; readonly labelKey: MessageKey }[] = [
  { id: 'tasks', key: '1', labelKey: 'tui.board.tabTasks' },
  { id: 'todos', key: '2', labelKey: 'tui.board.tabTodos' },
  { id: 'workers', key: '3', labelKey: 'tui.board.tabWorkers' },
  { id: 'archive', key: '4', labelKey: 'tui.board.tabArchive' },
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
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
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
  archivedTasks: readonly BoardTaskRow[],
  sortOrder: ArchiveSortOrder,
  collapsedDates: ReadonlySet<string>,
  now: Date = new Date(),
): FlattenedArchiveRow[] {
  if (archivedTasks.length === 0) return [];
  const sorted = [...archivedTasks].sort((a, b) => {
    const aIso = a.task.archivedAt ?? a.task.updatedAt;
    const bIso = b.task.archivedAt ?? b.task.updatedAt;
    const aMs = Date.parse(aIso) || 0;
    const bMs = Date.parse(bIso) || 0;
    const cmp = sortOrder === 'desc' ? bMs - aMs : aMs - bMs;
    if (cmp !== 0) return cmp;
    return sortOrder === 'desc'
      ? b.task.code.localeCompare(a.task.code)
      : a.task.code.localeCompare(b.task.code);
  });

  const groups = new Map<string, BoardTaskRow[]>();
  for (const row of sorted) {
    const key = formatLocalDateKey(row.task.archivedAt ?? row.task.updatedAt);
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
          kind: 'task',
          dateKey,
          row,
          timeLabel: formatLocalTimeHm(row.task.archivedAt ?? row.task.updatedAt),
          isLastInGroup: idx === items.length - 1,
        });
      });
    }
  }
  return out;
}

function taskTierBadge(tier?: TaskTier): string {
  switch (tier) {
    case 'simple':
      return palette.ok('[S]');
    case 'complex':
      return palette.task('[C]');
    case 'medium':
      return palette.info('[M]');
    default:
      return '';
  }
}

function todoIconStyled(status: TodoStatus): string {
  switch (status) {
    case 'completed':
      return palette.ok('✓');
    case 'in_progress':
      return palette.warn('▶');
    case 'blocked':
      return palette.err('✗');
    case 'cancelled':
      return palette.subtle('⊘');
    default:
      return palette.muted('○');
  }
}

function flattenTodoTree(
  roots: readonly TodoTreeNode[],
  collapsedIds: ReadonlySet<string>,
): FlattenedTodoRow[] {
  const rows: FlattenedTodoRow[] = [];
  const visit = (nodes: readonly TodoTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const connector = node.depth === 0 ? '' : isLast ? '└─ ' : '├─ ';
      const isCollapsed = collapsedIds.has(node.id);
      rows.push({ node, prefix, connector, isCollapsed });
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
 * Interactive 4-tab Mission Board overlay (`Ctrl+B` or `$switch` -> Board):
 * - Tab 1: Tasks (active tasks lifecycle, checkpoint next action, resume/pause/archive/plan)
 * - Tab 2: Todos (multi-level hierarchical step tree maintained by the `todos` Agent plugin)
 * - Tab 3: Workers (Task/Subtask ↔ Agent+Model binding & runtime status, reassign/attach/retry)
 * - Tab 4: Archive (archived tasks grouped & foldable by date, time-sorted, resume/unarchive & sole TUI delete gate)
 */
export class BoardOverlayComponent implements Component, HeightAwareOverlay {
  private activeTab: BoardTab;
  private selectedByTab: Record<BoardTab, number> = { tasks: 0, todos: 0, workers: 0, archive: 0 };
  private todoScopeIdx = 0;
  private readonly collapsedTodoIds = new Set<string>();
  private archiveSortOrder: ArchiveSortOrder = 'desc';
  private readonly collapsedArchiveDates = new Set<string>();
  private data: BoardData;
  private maxHeightProvider: (() => number) | undefined;
  private confirmDeleteArchivedCode: string | undefined;
  private tasksDeleteBlockedHint: string | undefined;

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

  updateData(next: BoardData): void {
    this.data = next;
    const archivedList = this.data.archivedTasks ?? [];
    if (
      this.confirmDeleteArchivedCode &&
      !archivedList.some((r) => r.task.code === this.confirmDeleteArchivedCode)
    ) {
      this.confirmDeleteArchivedCode = undefined;
    }
    if (this.collapsedArchiveDates.size > 0) {
      const validDates = new Set(
        archivedList.map((r) => formatLocalDateKey(r.task.archivedAt ?? r.task.updatedAt)),
      );
      for (const dateKey of [...this.collapsedArchiveDates]) {
        if (!validDates.has(dateKey)) {
          this.collapsedArchiveDates.delete(dateKey);
        }
      }
    }
    if (this.todoScopeIdx >= this.data.todoScopes.length) {
      this.todoScopeIdx = Math.max(0, this.data.todoScopes.length - 1);
    }
    this.clampSelection();
  }

  invalidate(): void {
    // Re-rendered dynamically
  }

  private activeTodoRows(): FlattenedTodoRow[] {
    const scope = this.data.todoScopes[this.todoScopeIdx];
    if (!scope) return [];
    return flattenTodoTree(scope.snapshot.roots, this.collapsedTodoIds);
  }

  private activeArchiveRows(): FlattenedArchiveRow[] {
    return buildFlattenedArchiveRows(
      this.data.archivedTasks ?? [],
      this.archiveSortOrder,
      this.collapsedArchiveDates,
    );
  }

  private currentRowCount(): number {
    if (this.activeTab === 'tasks') return this.data.tasks.length;
    if (this.activeTab === 'todos') return this.activeTodoRows().length;
    if (this.activeTab === 'archive') return this.activeArchiveRows().length;
    return this.data.workers.length;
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
    this.confirmDeleteArchivedCode = undefined;
    this.tasksDeleteBlockedHint = undefined;
    this.activeTab = tab;
    this.clampSelection();
    this.onAction({ type: 'tab_changed', tab });
    this.onChange();
  }

  handleInput(data: string): void {
    if (this.activeTab === 'archive' && this.confirmDeleteArchivedCode) {
      const pendingCode = this.confirmDeleteArchivedCode;
      if (
        data === 'y' ||
        data === 'Y' ||
        data === 'x' ||
        data === 'X' ||
        data === 'd' ||
        data === 'D' ||
        matchesKey(data, 'enter')
      ) {
        this.confirmDeleteArchivedCode = undefined;
        this.onAction({ type: 'delete_archived_task', taskCode: pendingCode });
        return;
      }
      if (matchesKey(data, 'escape') || data === 'n' || data === 'N') {
        this.confirmDeleteArchivedCode = undefined;
        this.onChange();
        return;
      }
      this.confirmDeleteArchivedCode = undefined;
    }

    if (this.tasksDeleteBlockedHint) {
      this.tasksDeleteBlockedHint = undefined;
    }

    if (matchesKey(data, 'escape') || data === 'q' || matchesKey(data, 'ctrl+b')) {
      if (isKeyRepeat(data)) return;
      this.onAction({ type: 'close' });
      return;
    }

    if (data === '1') {
      this.switchTab('tasks');
      return;
    }
    if (data === '2') {
      this.switchTab('todos');
      return;
    }
    if (data === '3') {
      this.switchTab('workers');
      return;
    }
    if (data === '4') {
      this.switchTab('archive');
      return;
    }
    if (matchesKey(data, 'left') || data === 'h') {
      const idx = BOARD_TABS.findIndex((t) => t.id === this.activeTab);
      const prev = BOARD_TABS[(idx - 1 + BOARD_TABS.length) % BOARD_TABS.length]!;
      this.switchTab(prev.id);
      return;
    }
    if (matchesKey(data, 'right') || data === 'l' || matchesKey(data, 'tab')) {
      const idx = BOARD_TABS.findIndex((t) => t.id === this.activeTab);
      const next = BOARD_TABS[(idx + 1) % BOARD_TABS.length]!;
      this.switchTab(next.id);
      return;
    }

    const count = this.currentRowCount();
    if (matchesKey(data, 'up') || data === 'k') {
      if (count > 0) {
        this.selectedByTab[this.activeTab] = (this.selectedByTab[this.activeTab] - 1 + count) % count;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (count > 0) {
        this.selectedByTab[this.activeTab] = (this.selectedByTab[this.activeTab] + 1) % count;
        this.onChange();
      }
      return;
    }

    // Tab-specific actions
    if (this.activeTab === 'tasks') {
      const row = this.data.tasks[this.selectedByTab.tasks];
      if (!row) return;
      if (matchesKey(data, 'enter')) {
        this.onAction({ type: 'select_task', taskCode: row.task.code });
        return;
      }
      if (data === 'r' || data === 'R') {
        this.onAction({ type: 'resume_task', taskCode: row.task.code });
        return;
      }
      if (data === 'p' || data === 'P') {
        this.onAction({ type: 'pause_task', taskCode: row.task.code });
        return;
      }
      if (data === 'a' || data === 'A') {
        this.onAction({ type: 'archive_task', taskCode: row.task.code });
        return;
      }
      if (
        data === 'x' ||
        data === 'X' ||
        data === 'd' ||
        data === 'D' ||
        data === '\x1b[3~' ||
        matchesKey(data, 'backspace')
      ) {
        this.tasksDeleteBlockedHint = t('tui.board.deleteBlockedHint');
        this.onChange();
        return;
      }
      if (data === 'v' || data === 'V') {
        this.onAction({ type: 'view_plan', taskCode: row.task.code });
        return;
      }
      return;
    }

    if (this.activeTab === 'archive') {
      const rows = this.activeArchiveRows();
      if (data === 's' || data === 'S') {
        this.archiveSortOrder = this.archiveSortOrder === 'desc' ? 'asc' : 'desc';
        this.clampSelection();
        this.onChange();
        return;
      }
      if (data === 'z' || data === 'Z') {
        const allDates = Array.from(
          new Set(
            (this.data.archivedTasks ?? []).map((r) =>
              formatLocalDateKey(r.task.archivedAt ?? r.task.updatedAt),
            ),
          ),
        );
        if (allDates.length > 0) {
          const anyExpanded = allDates.some((d) => !this.collapsedArchiveDates.has(d));
          if (anyExpanded) {
            for (const d of allDates) this.collapsedArchiveDates.add(d);
          } else {
            this.collapsedArchiveDates.clear();
          }
          this.clampSelection();
          this.onChange();
        }
        return;
      }

      const picked = rows[this.selectedByTab.archive];
      if (!picked) return;

      if (picked.kind === 'group') {
        if (matchesKey(data, 'enter') || data === ' ') {
          if (this.collapsedArchiveDates.has(picked.dateKey)) {
            this.collapsedArchiveDates.delete(picked.dateKey);
          } else {
            this.collapsedArchiveDates.add(picked.dateKey);
          }
          this.clampSelection();
          this.onChange();
        }
        return;
      }

      // Archive task row actions
      if (data === ' ') {
        const targetDate = picked.dateKey;
        this.collapsedArchiveDates.add(targetDate);
        const nextRows = this.activeArchiveRows();
        const headerIdx = nextRows.findIndex((r) => r.kind === 'group' && r.dateKey === targetDate);
        this.selectedByTab.archive = headerIdx >= 0 ? headerIdx : 0;
        this.clampSelection();
        this.onChange();
        return;
      }
      if (matchesKey(data, 'enter')) {
        this.onAction({ type: 'inspect_archived_task', taskCode: picked.row.task.code });
        return;
      }
      if (data === 'r' || data === 'R') {
        this.onAction({ type: 'resume_task', taskCode: picked.row.task.code });
        return;
      }
      if (data === 'u' || data === 'U') {
        this.onAction({ type: 'unarchive_task', taskCode: picked.row.task.code });
        return;
      }
      if (data === 'v' || data === 'V') {
        this.onAction({ type: 'view_plan', taskCode: picked.row.task.code });
        return;
      }
      if (
        data === 'x' ||
        data === 'X' ||
        data === 'd' ||
        data === 'D' ||
        data === '\x1b[3~' ||
        matchesKey(data, 'backspace')
      ) {
        this.confirmDeleteArchivedCode = picked.row.task.code;
        this.onChange();
        return;
      }
      return;
    }

    if (this.activeTab === 'todos') {
      if (data === '[' && this.data.todoScopes.length > 1) {
        this.todoScopeIdx =
          (this.todoScopeIdx - 1 + this.data.todoScopes.length) % this.data.todoScopes.length;
        this.selectedByTab.todos = 0;
        this.onChange();
        return;
      }
      if (data === ']' && this.data.todoScopes.length > 1) {
        this.todoScopeIdx = (this.todoScopeIdx + 1) % this.data.todoScopes.length;
        this.selectedByTab.todos = 0;
        this.onChange();
        return;
      }
      if (matchesKey(data, 'enter') || data === ' ') {
        const rows = this.activeTodoRows();
        const picked = rows[this.selectedByTab.todos];
        if (picked && picked.node.children.length > 0) {
          if (this.collapsedTodoIds.has(picked.node.id)) {
            this.collapsedTodoIds.delete(picked.node.id);
          } else {
            this.collapsedTodoIds.add(picked.node.id);
          }
          this.clampSelection();
          this.onChange();
        }
        return;
      }
      return;
    }

    if (this.activeTab === 'workers') {
      const worker = this.data.workers[this.selectedByTab.workers];
      if (!worker) return;
      if (worker.role === 'delegation' && worker.delegationId) {
        if (matchesKey(data, 'enter')) {
          this.onAction({ type: 'inspect_delegation', delegationId: worker.delegationId });
          return;
        }
        if ((data === 'c' || data === 'C') && worker.status === 'running') {
          this.onAction({ type: 'cancel_delegation', delegationId: worker.delegationId });
        }
        return;
      }
      if (worker.role !== 'subtask' || !worker.subtaskKey) return;
      if (matchesKey(data, 'enter')) {
        this.onAction({
          type: 'reassign_worker',
          taskCode: worker.taskCode,
          subtaskKey: worker.subtaskKey,
        });
        return;
      }
      if (data === 'a' || data === 'A') {
        this.onAction({
          type: 'attach_worker',
          taskCode: worker.taskCode,
          subtaskKey: worker.subtaskKey,
        });
        return;
      }
      if (data === 'r' || data === 'R') {
        this.onAction({
          type: 'retry_worker',
          taskCode: worker.taskCode,
          subtaskKey: worker.subtaskKey,
        });
      }
    }
  }

  private renderTabBody(
    innerWidth: number,
    maxBodyLines: number,
  ): { readonly lines: string[]; readonly footer: string } {
    const out: string[] = [];

    if (this.activeTab === 'tasks') {
      if (this.data.tasks.length === 0) {
        out.push(palette.subtle(t('tui.board.tasksEmpty1')));
        out.push(palette.muted(t('tui.board.tasksEmpty2')));
      } else {
        const needsCounter = this.data.tasks.length > maxBodyLines;
        const maxVisible = Math.max(1, needsCounter ? maxBodyLines - 1 : maxBodyLines);
        const sel = this.selectedByTab.tasks;
        const start = Math.max(
          0,
          Math.min(sel - Math.floor(maxVisible / 2), this.data.tasks.length - maxVisible),
        );
        const visible = this.data.tasks.slice(start, start + maxVisible);
        for (let i = 0; i < visible.length; i += 1) {
          const row = visible[i]!;
          const absIdx = start + i;
          const active = absIdx === sel;
          const pointer = active ? palette.task('▸ ') : '  ';
          const code = palette.bold(palette.task(row.task.code));
          const tierStr = taskTierBadge(row.task.tier);
          const tierTag = tierStr ? ` ${tierStr}` : '';
          const autoTag = row.task.autoCreated ? palette.subtle('*') : '';
          const activeTag = row.isActive ? ` ${palette.amberPill(t('tui.board.activePill'))}` : '';
          const planTag = row.task.activePlanVersion ? palette.subtle(` v${row.task.activePlanVersion}`) : '';
          const subTag =
            row.totalSubtasks > 0
              ? palette.info(` [${row.completedSubtasks}/${row.totalSubtasks}]`)
              : '';
          const chkTag = row.latestCheckpoint
            ? palette.subtle(` · chk:${sanitizeInlineText(row.latestCheckpoint.stage)}`)
            : '';
          const nextTag = row.latestCheckpoint?.nextAction
            ? palette.muted(` → ${sanitizeInlineText(row.latestCheckpoint.nextAction)}`)
            : '';
          const visual = resolveTaskVisualState(
            row.task.status,
            this.data.liveByTaskId?.get(row.task.id),
            Boolean(row.hasWaitingApprovalSubtask),
          );
          const line = `${pointer}${code}${autoTag}${tierTag} ${formatTaskStatusBadge(visual, this.data.spinnerTick ?? 0)}${activeTag}${planTag}${subTag} ${palette.ink(sanitizeInlineText(row.task.title))}${chkTag}${nextTag}`;
          out.push(active ? palette.selectedRow(fitWidth(line, innerWidth)) : fitWidth(line, innerWidth));
        }
        if (this.data.tasks.length > maxVisible) {
          out.push(fitWidth(palette.subtle(`  (${sel + 1}/${this.data.tasks.length})`), innerWidth));
        }
      }
      const tasksFooter = this.tasksDeleteBlockedHint
        ? palette.warn(this.tasksDeleteBlockedHint)
        : `${palette.muted('Enter')} ${palette.ok(t('tui.board.actUse'))}  ${palette.muted('R')} ${palette.ok(t('tui.board.actResume'))}  ${palette.muted('P')} ${palette.subtle(t('tui.board.actPause'))}  ${palette.muted('A')} ${palette.warn(t('tui.board.actArchive'))}  ${palette.muted('V')} ${palette.subtle(t('tui.board.actPlan'))}  ${palette.muted('1-4/←→')} ${palette.subtle(t('tui.board.actTab'))}  ${palette.muted('Esc')} ${palette.subtle(t('tui.board.actClose'))}`;
      return {
        lines: out,
        footer: tasksFooter,
      };
    }

    if (this.activeTab === 'archive') {
      const archivedList = this.data.archivedTasks ?? [];
      const sortLabel =
        this.archiveSortOrder === 'desc' ? palette.info(t('tui.board.sortDesc')) : palette.info(t('tui.board.sortAsc'));
      const rows = this.activeArchiveRows();
      const groupCount = rows.filter((r) => r.kind === 'group').length;
      out.push(
        fitWidth(
          `${palette.bold(palette.info(t('tui.board.archiveHeader')))} ${palette.ink(t('tui.board.archiveCount', { count: archivedList.length }))}${groupCount > 0 ? palette.subtle(t('tui.board.archiveDays', { days: groupCount })) : ''}  ${palette.subtle(t('tui.board.sortLabel'))} ${sortLabel} ${palette.subtle(t('tui.board.archiveSortHint'))}`,
          innerWidth,
        ),
      );
      out.push(palette.border('─'.repeat(innerWidth)));

      if (archivedList.length === 0) {
        out.push(palette.subtle(t('tui.board.archiveEmpty1')));
        out.push(palette.muted(t('tui.board.archiveEmpty2')));
      } else {
        const archiveBudget = Math.max(1, maxBodyLines - 2);
        const needsCounter = rows.length > archiveBudget;
        const maxVisible = Math.max(1, needsCounter ? archiveBudget - 1 : archiveBudget);
        const sel = this.selectedByTab.archive;
        const start = Math.max(
          0,
          Math.min(sel - Math.floor(maxVisible / 2), rows.length - maxVisible),
        );
        const visible = rows.slice(start, start + maxVisible);
        for (let i = 0; i < visible.length; i += 1) {
          const item = visible[i]!;
          const absIdx = start + i;
          const active = absIdx === sel;
          const pointer = active ? palette.info('▸ ') : '  ';
          if (item.kind === 'group') {
            const foldMark = item.isCollapsed
              ? palette.warn(`▸ [+${item.count}] `)
              : palette.subtle('▾ ');
            const countSuffix = item.isCollapsed ? '' : palette.subtle(` (${item.count})`);
            const line = `${pointer}${foldMark}${palette.bold(palette.info(item.label))}${countSuffix}`;
            out.push(active ? palette.selectedRow(fitWidth(line, innerWidth)) : fitWidth(line, innerWidth));
          } else {
            const connector = item.isLastInGroup ? '└─ ' : '├─ ';
            const task = item.row.task;
            const code = palette.bold(palette.task(task.code));
            const tierStr = taskTierBadge(task.tier);
            const tierTag = tierStr ? ` ${tierStr}` : '';
            const visual = resolveTaskVisualState(
              task.status,
              this.data.liveByTaskId?.get(task.id),
              Boolean(item.row.hasWaitingApprovalSubtask),
            );
            const badge = formatTaskStatusBadge(visual, this.data.spinnerTick ?? 0);
            const timePart = item.timeLabel ? palette.subtle(` ${item.timeLabel}`) : '';
            const cleanTitle = sanitizeInlineText(task.title);
            const titleStyled = active ? palette.bold(palette.brightInk(cleanTitle)) : palette.ink(cleanTitle);
            const line = `${pointer}${palette.faint(connector)}${code}${tierTag} ${badge}${timePart}  ${titleStyled}`;
            out.push(active ? palette.selectedRow(fitWidth(line, innerWidth)) : fitWidth(line, innerWidth));
          }
        }
        if (rows.length > maxVisible) {
          out.push(fitWidth(palette.subtle(`  (${sel + 1}/${rows.length})`), innerWidth));
        }
      }

      const pendingDelTask = this.confirmDeleteArchivedCode
        ? archivedList.find((r) => r.task.code === this.confirmDeleteArchivedCode)?.task
        : undefined;
      const deleteTitlePreview = pendingDelTask
        ? ` (${sanitizeInlineText(pendingDelTask.title).slice(0, 22)})`
        : '';
      const archiveFooter = this.confirmDeleteArchivedCode
        ? `${palette.err(t('tui.board.deleteConfirm', { code: this.confirmDeleteArchivedCode, title: deleteTitlePreview }))}  ${palette.bold(palette.err('Y/X/Enter'))} ${palette.ink(t('tui.board.confirm'))}  ${palette.muted('Esc/N')} ${palette.subtle(t('tui.board.cancel'))}`
        : `${palette.muted('R')} ${palette.ok(t('tui.board.actResume'))}  ${palette.muted('U')} ${palette.info(t('tui.board.actUnarchive'))}  ${palette.muted('X')} ${palette.err(t('tui.board.actDelete'))}  ${palette.muted('S')} ${palette.subtle(t('tui.board.actSort'))}  ${palette.muted('Space/↵')} ${palette.subtle(t('tui.board.actFoldView'))}  ${palette.muted('Z')} ${palette.subtle(t('tui.board.actFoldAll'))}  ${palette.muted('1-4')} ${palette.subtle(t('tui.board.actTab'))}`;
      return {
        lines: out,
        footer: archiveFooter,
      };
    }

    if (this.activeTab === 'todos') {
      const scope = this.data.todoScopes[this.todoScopeIdx];
      if (!scope) {
        out.push(palette.subtle(t('tui.board.todosEmptyScope')));
      } else {
        const { summary } = scope.snapshot;
        const scopeCounter =
          this.data.todoScopes.length > 1
            ? palette.subtle(t('tui.board.scopeSwitch', { idx: this.todoScopeIdx + 1, total: this.data.todoScopes.length }))
            : '';
        out.push(
          fitWidth(
            `${palette.bold(palette.chat(t('tui.board.scopeLabel')))} ${palette.ink(sanitizeInlineText(scope.label))}  ${palette.ok(t('tui.board.todosDone', { done: summary.completed, total: summary.total }))}${summary.inProgress > 0 ? palette.warn(t('tui.board.todosActive', { count: summary.inProgress })) : ''}${summary.blocked > 0 ? palette.err(t('tui.board.todosBlocked', { count: summary.blocked })) : ''}${scopeCounter}`,
            innerWidth,
          ),
        );
        out.push(palette.border('─'.repeat(innerWidth)));

        const rows = this.activeTodoRows();
        if (rows.length === 0) {
          out.push(palette.subtle(t('tui.board.todosEmpty1')));
          out.push(palette.muted(t('tui.board.todosEmpty2')));
        } else {
          const todoBudget = Math.max(1, maxBodyLines - 2);
          const needsCounter = rows.length > todoBudget;
          const maxVisible = Math.max(1, needsCounter ? todoBudget - 1 : todoBudget);
          const sel = this.selectedByTab.todos;
          const start = Math.max(
            0,
            Math.min(sel - Math.floor(maxVisible / 2), rows.length - maxVisible),
          );
          const visible = rows.slice(start, start + maxVisible);
          for (let i = 0; i < visible.length; i += 1) {
            const row = visible[i]!;
            const absIdx = start + i;
            const active = absIdx === sel;
            const pointer = active ? palette.chat('▸ ') : '  ';
            const foldMark =
              row.node.children.length > 0
                ? row.isCollapsed
                  ? palette.warn(`[+${row.node.children.length}] `)
                  : palette.subtle('▾ ')
                : '';
            const owner = row.node.ownerSubtaskKey
              ? ` ${palette.emeraldPill(` ${row.node.ownerSubtaskKey} `)}`
              : '';
            const note = row.node.note ? palette.subtle(` — ${sanitizeInlineText(row.node.note)}`) : '';
            const cleanTitle = sanitizeInlineText(row.node.title);
            const titleStyled =
              row.node.status === 'completed'
                ? palette.muted(cleanTitle)
                : active
                  ? palette.bold(palette.ink(cleanTitle))
                  : palette.ink(cleanTitle);
            const line = `${pointer}${palette.faint(`${row.prefix}${row.connector}`)}${todoIconStyled(row.node.status)} ${foldMark}${titleStyled}${owner}${note}`;
            out.push(active ? palette.selectedRow(fitWidth(line, innerWidth)) : fitWidth(line, innerWidth));
          }
          if (rows.length > maxVisible) {
            out.push(fitWidth(palette.subtle(`  (${sel + 1}/${rows.length})`), innerWidth));
          }
        }
      }
      return {
        lines: out,
        footer: `${palette.muted('Enter/Space')} ${palette.subtle(t('tui.board.actFoldUnfold'))}  ${palette.muted('[ ]')} ${palette.subtle(t('tui.board.actScope'))}  ${palette.muted('1-4/←→')} ${palette.subtle(t('tui.board.actTab'))}  ${palette.muted('Esc')} ${palette.subtle(t('tui.board.actClose'))}`,
      };
    }

    // Workers tab: Task/Subtask ↔ Agent+Model bindings & live state
    if (this.data.workers.length === 0) {
      out.push(palette.subtle(t('tui.board.workersEmpty1')));
      out.push(palette.muted(t('tui.board.workersEmpty2')));
    } else {
      const needsCounter = this.data.workers.length > maxBodyLines;
      const maxVisible = Math.max(1, needsCounter ? maxBodyLines - 1 : maxBodyLines);
      const sel = this.selectedByTab.workers;
      const start = Math.max(
        0,
        Math.min(sel - Math.floor(maxVisible / 2), this.data.workers.length - maxVisible),
      );
      const visible = this.data.workers.slice(start, start + maxVisible);
      for (let i = 0; i < visible.length; i += 1) {
        const w = visible[i]!;
        const absIdx = start + i;
        const active = absIdx === sel;
        const pointer = active ? palette.subtask('▸ ') : '  ';
        const idTag =
          w.role === 'delegation'
            ? palette.roleToken(`@${w.specialistRole ?? 'role'}`) +
              (w.delegationMode ? palette.subtle(`[${w.delegationMode === 'background' ? 'bg' : w.delegationMode}]`) : '')
            : w.role === 'subtask'
              ? palette.bold(palette.subtask(w.id))
              : palette.bold(palette.task(w.id));
        const agentTag = palette.info(sanitizeInlineText(w.effectiveAgentLabel));
        const depsTag = w.dependsOn.length > 0 ? palette.subtle(` ←${w.dependsOn.join(',')}`) : '';
        const startedMs = w.subtaskKey ? this.data.runningSinceBySubtaskKey.get(w.subtaskKey) : undefined;
        const liveTool = w.subtaskKey ? this.data.activeToolBySubtaskKey.get(w.subtaskKey) : undefined;
        const runtime =
          w.status === 'running' && startedMs
            ? palette.running(` · ${formatDurationMs(Date.now() - startedMs)}${liveTool ? ` · ${sanitizeInlineText(liveTool)}` : ''}`)
            : w.error
              ? palette.err(` · ${sanitizeInlineText(w.error).slice(0, 36)}`)
              : w.lastRun?.startedAt
                ? palette.subtle(` · ${formatRelativeTime(w.lastRun.startedAt)}`)
                : '';
        const label = sanitizeInlineText(w.subtaskTitle ?? w.taskTitle);
        const line = `${pointer}${idTag} ${formatWorkerStatusBadge(w.status, this.data.spinnerTick ?? 0)}  ${agentTag}${depsTag}  ${palette.ink(label)}${runtime}`;
        out.push(active ? palette.selectedRow(fitWidth(line, innerWidth)) : fitWidth(line, innerWidth));
      }
      if (this.data.workers.length > maxVisible) {
        out.push(fitWidth(palette.subtle(`  (${sel + 1}/${this.data.workers.length})`), innerWidth));
      }
    }

    return {
      lines: out,
      footer: `${palette.muted('Enter')} ${palette.info(t('tui.board.actReassign'))}  ${palette.muted('A')} ${palette.subtask(t('tui.board.actAttach'))}  ${palette.muted('R')} ${palette.warn(t('tui.board.actRetry'))}  ${palette.muted('C')} ${palette.err(t('tui.board.actCancelBg'))}  ${palette.muted('1-4/←→')} ${palette.subtle(t('tui.board.actTab'))}  ${palette.muted('Esc')} ${palette.subtle(t('tui.board.actClose'))}`,
    };
  }

  render(width: number): string[] {
    const safeWidth = Math.max(12, width);
    const padX = safeWidth >= 20 ? 1 : 0;
    const innerWidth = Math.max(4, safeWidth - 2 - padX * 2);
    const maxTotalHeight = this.maxHeightProvider ? Math.max(7, Math.floor(this.maxHeightProvider())) : 20;
    // Overhead: top/bottom border (2) + tabBar (1) + divider (1) = 4
    const maxBodyLines = Math.max(3, Math.min(15, maxTotalHeight - 4));

    const tabBar = BOARD_TABS.map((tab) => {
      const count =
        tab.id === 'tasks'
          ? this.data.tasks.length
          : tab.id === 'todos'
            ? (this.data.todoScopes[this.todoScopeIdx]?.snapshot.summary.total ?? 0)
            : tab.id === 'archive'
              ? (this.data.archivedTasks?.length ?? 0)
              : this.data.workers.length;
      const text = ` ${t(tab.labelKey)} (${count}) `;
      if (tab.id === this.activeTab) {
        return tab.id === 'tasks'
          ? palette.amberPill(text)
          : tab.id === 'todos'
            ? palette.activePill(text)
            : tab.id === 'archive'
              ? palette.rolePill(text)
              : palette.emeraldPill(text);
      }
      return palette.subtle(text);
    }).join(' ');

    const body = this.renderTabBody(innerWidth, maxBodyLines);
    const panelLines: string[] = [
      fitWidth(tabBar, innerWidth),
      palette.border('─'.repeat(innerWidth)),
      ...body.lines.slice(0, maxBodyLines),
    ];

    const borderFn =
      this.activeTab === 'tasks'
        ? palette.task
        : this.activeTab === 'todos'
          ? palette.chat
          : this.activeTab === 'archive'
            ? this.confirmDeleteArchivedCode
              ? palette.err
              : palette.info
            : palette.subtask;

    return renderPanel({
      width: safeWidth,
      lines: panelLines,
      leftTitle: `${palette.bold(borderFn(t('tui.board.title')))} ${palette.subtle(`· ${this.data.domainSlug}`)}`,
      rightTitle: palette.subtle('Ctrl+B'),
      leftFooter: body.footer,
      borderFn,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}

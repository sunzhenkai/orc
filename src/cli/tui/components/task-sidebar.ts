import { matchesKey, type Component, type Focusable } from '@mariozechner/pi-tui';
import type { PermissionMode, Task, TaskTier } from '../../../domain/types.js';
import { fitWidth, formatDurationMs, palette, renderPanel, sanitizeInlineText } from '../theme.js';
import type { BoardTaskRow } from './board-overlay.js';

export interface TaskSidebarLiveMeta {
  readonly startedAt: number;
  readonly activeToolName?: string;
  readonly waitingApproval: boolean;
  readonly queuedCount: number;
}

export interface TaskSidebarState {
  readonly domainSlug: string;
  readonly tasks: readonly BoardTaskRow[];
  readonly activeTaskId?: string;
  readonly currentPermissionMode: PermissionMode;
  readonly busy: boolean;
  readonly liveByTaskId?: ReadonlyMap<string, TaskSidebarLiveMeta>;
}

export type TaskSidebarAction =
  | { readonly type: 'select_task'; readonly taskCode: string }
  | { readonly type: 'pause_task'; readonly taskCode: string }
  | { readonly type: 'view_plan'; readonly taskCode: string }
  | { readonly type: 'clear_focus' }
  | { readonly type: 'unfocus' }
  | { readonly type: 'hide' };

function isClosedTask(status: Task['status']): boolean {
  return status === 'completed' || status === 'cancelled';
}

export function orderSidebarTasks(rows: readonly BoardTaskRow[]): readonly BoardTaskRow[] {
  const open: BoardTaskRow[] = [];
  const closed: BoardTaskRow[] = [];
  for (const row of rows) {
    if (isClosedTask(row.task.status)) closed.push(row);
    else open.push(row);
  }
  return [...open, ...closed];
}

function compactTierTag(tier?: TaskTier): string {
  switch (tier) {
    case 'simple':
      return palette.ok('S');
    case 'complex':
      return palette.task('C');
    default:
      return palette.info('M');
  }
}

function compactStatusDot(status: Task['status']): string {
  switch (status) {
    case 'running':
      return palette.warn('▶');
    case 'verifying':
      return palette.chat('◎');
    case 'exploring':
    case 'planning':
      return palette.info('◐');
    case 'plan_ready':
    case 'approved':
      return palette.task('◆');
    case 'paused':
      return palette.warn('⏸');
    case 'blocked':
    case 'failed':
      return palette.err('✗');
    case 'completed':
      return palette.ok('✓');
    case 'cancelled':
      return palette.subtle('⊘');
    default:
      return palette.muted('○');
  }
}

function compactPermLabel(mode: PermissionMode): string {
  switch (mode) {
    case 'auto':
      return palette.warn('perm:auto');
    case 'readonly':
      return palette.info('perm:ro');
    default:
      return palette.ok('perm:ask');
  }
}

/**
 * Viewport-pinned right Task Sidebar component.
 * Displays all tasks in the current domain (open tasks first, then closed),
 * highlights the active task, and supports keyboard navigation & instant task switching.
 */
export class TaskSidebarComponent implements Component, Focusable {
  focused = false;
  private state: TaskSidebarState;
  private orderedTasks: readonly BoardTaskRow[] = [];
  private selectedIndex = 0;
  private lastWindowStart = 0;
  private lastViewportCapacity = 0;

  constructor(
    initial: TaskSidebarState,
    private readonly onAction: (action: TaskSidebarAction) => void,
    private readonly onChange: () => void,
  ) {
    this.state = initial;
    this.orderedTasks = orderSidebarTasks(initial.tasks);
    this.syncInitialSelection();
  }

  private syncInitialSelection(): void {
    if (this.orderedTasks.length === 0) {
      this.selectedIndex = 0;
      return;
    }
    if (this.state.activeTaskId) {
      const idx = this.orderedTasks.findIndex((r) => r.task.id === this.state.activeTaskId);
      if (idx >= 0) {
        this.selectedIndex = idx;
        return;
      }
    }
    this.clampSelection();
  }

  private clampSelection(): void {
    if (this.orderedTasks.length === 0) {
      this.selectedIndex = 0;
      return;
    }
    if (this.selectedIndex >= this.orderedTasks.length) {
      this.selectedIndex = this.orderedTasks.length - 1;
    }
    if (this.selectedIndex < 0) {
      this.selectedIndex = 0;
    }
  }

  getOrderedTasks(): readonly BoardTaskRow[] {
    return this.orderedTasks;
  }

  getSelectedTask(): BoardTaskRow | undefined {
    return this.orderedTasks[this.selectedIndex];
  }

  update(next: TaskSidebarState): void {
    const prevSelectedId = this.orderedTasks[this.selectedIndex]?.task.id;
    const prevActiveId = this.state.activeTaskId;
    this.state = next;
    this.orderedTasks = orderSidebarTasks(next.tasks);
    if (this.lastWindowStart >= this.orderedTasks.length) {
      this.lastWindowStart = 0;
    }

    if (this.orderedTasks.length === 0) {
      this.selectedIndex = 0;
      return;
    }

    // When unfocused (or when activeTask changed externally), track the active task;
    // when focused, keep the user's cursor on the same task ID across live refreshes.
    if (!this.focused || next.activeTaskId !== prevActiveId) {
      if (next.activeTaskId) {
        const activeIdx = this.orderedTasks.findIndex((r) => r.task.id === next.activeTaskId);
        if (activeIdx >= 0) {
          this.selectedIndex = activeIdx;
          return;
        }
      }
    }

    if (prevSelectedId) {
      const sameIdx = this.orderedTasks.findIndex((r) => r.task.id === prevSelectedId);
      if (sameIdx >= 0) {
        this.selectedIndex = sameIdx;
        return;
      }
    }

    this.clampSelection();
  }

  invalidate(): void {
    // Recomputed on render
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'ctrl+t')) {
      this.onAction({ type: 'hide' });
      return;
    }
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+r') || matchesKey(data, 'tab')) {
      this.onAction({ type: 'unfocus' });
      return;
    }

    const count = this.orderedTasks.length;
    if (matchesKey(data, 'up') || data === 'k') {
      if (count > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + count) % count;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (count > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % count;
        this.onChange();
      }
      return;
    }

    // Quick numeric jump (1-9) among visible rows (or ordered list before first render frame)
    if (/^[1-9]$/u.test(data) && count > 0) {
      const offset = Number.parseInt(data, 10) - 1;
      const capacity = this.lastViewportCapacity > 0 ? this.lastViewportCapacity : 9;
      const windowStart = Math.max(0, Math.min(this.lastWindowStart, Math.max(0, count - capacity)));
      const visibleLimit = Math.min(9, capacity, count - windowStart);
      if (offset < visibleLimit) {
        const targetIdx = windowStart + offset;
        const target = this.orderedTasks[targetIdx];
        if (target) {
          this.selectedIndex = targetIdx;
          this.onAction({ type: 'select_task', taskCode: target.task.code });
          return;
        }
      }
    }

    if (data === 'u' || data === 'U') {
      this.onAction({ type: 'clear_focus' });
      return;
    }

    const selected = this.orderedTasks[this.selectedIndex];
    if (!selected) return;

    if (matchesKey(data, 'enter')) {
      this.onAction({ type: 'select_task', taskCode: selected.task.code });
      return;
    }
    if (data === 'p' || data === 'P') {
      this.onAction({ type: 'pause_task', taskCode: selected.task.code });
      return;
    }
    if (data === 'v' || data === 'V') {
      this.onAction({ type: 'view_plan', taskCode: selected.task.code });
    }
  }

  render(width: number, maxHeight = 18): string[] {
    const safeWidth = Math.max(16, width);
    const padX = safeWidth >= 22 ? 1 : 0;
    const innerWidth = Math.max(8, safeWidth - 2 - padX * 2);
    const totalHeight = Math.max(6, Math.floor(maxHeight));
    const innerHeight = Math.max(4, totalHeight - 2); // exclude top/bottom borders

    const openCount = this.orderedTasks.filter((r) => !isClosedTask(r.task.status)).length;
    const totalCount = this.orderedTasks.length;

    const lines: string[] = [];

    // Compact header line inside panel: domain + active permission inheritance + live bg counter
    const bgCount = this.state.liveByTaskId?.size ?? 0;
    const bgTag = bgCount > 0 ? ` ${palette.subtle('·')} ${palette.warn(`bg:${bgCount}`)}` : '';
    const headerLine = `${palette.subtle(sanitizeInlineText(this.state.domainSlug))} ${palette.subtle('·')} ${compactPermLabel(this.state.currentPermissionMode)}${bgTag}`;
    lines.push(fitWidth(headerLine, innerWidth));
    lines.push(palette.border('─'.repeat(innerWidth)));

    const listBudget = Math.max(1, innerHeight - lines.length);

    if (totalCount === 0) {
      this.lastWindowStart = 0;
      this.lastViewportCapacity = Math.max(1, listBudget);
      lines.push(fitWidth(palette.subtle('No tasks yet.'), innerWidth));
      if (listBudget >= 3) {
        lines.push(fitWidth(palette.muted('Ctrl+K → Orchestrator'), innerWidth));
        lines.push(fitWidth(palette.subtle('$task new or $promote'), innerWidth));
      }
    } else {
      const hasDetailRow = listBudget >= 3;
      // Reserve 1 line for selected task detail summary when space allows
      const detailReserve = hasDetailRow ? 1 : 0;
      const baseListRows = Math.max(1, listBudget - detailReserve);
      const needsCounter = totalCount > baseListRows;
      const maxVisible = Math.max(1, needsCounter ? baseListRows - 1 : baseListRows);

      const sel = Math.min(this.selectedIndex, totalCount - 1);
      const start = Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), totalCount - maxVisible));
      const visible = this.orderedTasks.slice(start, start + maxVisible);
      this.lastWindowStart = start;
      this.lastViewportCapacity = maxVisible;

      for (let i = 0; i < visible.length; i += 1) {
        const row = visible[i]!;
        const absIdx = start + i;
        const isSelected = absIdx === sel;
        const isActive = row.isActive;
        const pointer =
          isSelected && this.focused
            ? palette.task('▸')
            : isActive
              ? palette.task('●')
              : ' ';
        const numHint = this.focused && i < 9 ? palette.subtle(`${i + 1}`) : '';
        const live = this.state.liveByTaskId?.get(row.task.id);
        const dot = live
          ? live.waitingApproval
            ? palette.warn('▪')
            : palette.warn('▶')
          : compactStatusDot(row.task.status);
        const code = isActive
          ? palette.bold(palette.task(row.task.code))
          : palette.bold(palette.ink(row.task.code));
        const tier = compactTierTag(row.task.tier);
        const cleanTitle = sanitizeInlineText(row.task.title);
        const titleStyled = isClosedTask(row.task.status)
          ? palette.subtle(cleanTitle)
          : isActive || (isSelected && this.focused)
            ? palette.bold(palette.ink(cleanTitle))
            : palette.ink(cleanTitle);

        const prefix = numHint ? `${pointer}${numHint} ` : `${pointer} `;
        const rawRow = `${prefix}${dot} ${code} ${tier} ${titleStyled}`;
        const fittedRow = fitWidth(rawRow, innerWidth);
        lines.push(isSelected && this.focused ? palette.selectedRow(fittedRow) : fittedRow);
      }

      if (needsCounter) {
        lines.push(
          fitWidth(palette.subtle(`  (${sel + 1}/${totalCount} · ↑↓ scroll)`), innerWidth),
        );
      }

      // Pad remaining empty rows above detail strip so detail stays anchored cleanly at bottom
      const targetBeforeDetail = innerHeight - detailReserve;
      while (lines.length < targetBeforeDetail) {
        lines.push('');
      }

      if (hasDetailRow) {
        const focusedRow = this.orderedTasks[sel];
        if (focusedRow) {
          const t = focusedRow.task;
          const live = this.state.liveByTaskId?.get(t.id);
          const subPart =
            focusedRow.totalSubtasks > 0
              ? ` · sub ${focusedRow.completedSubtasks}/${focusedRow.totalSubtasks}`
              : '';
          const permPart = t.permissionMode ? ` · ${t.permissionMode}` : '';
          const stageLabel = focusedRow.latestCheckpoint
            ? sanitizeInlineText(focusedRow.latestCheckpoint.stage)
            : '';
          const chkPart = stageLabel && stageLabel !== t.status ? ` · ${stageLabel}` : '';
          const livePart = live
            ? live.waitingApproval
              ? `bg ${formatDurationMs(Date.now() - live.startedAt)} · approval`
              : `bg ${formatDurationMs(Date.now() - live.startedAt)}${live.activeToolName ? ` · ${sanitizeInlineText(live.activeToolName)}` : ''}${live.queuedCount > 0 ? ` · +${live.queuedCount}q` : ''}`
            : '';
          const detail = livePart || `${t.status}${subPart}${permPart}${chkPart}`;
          lines.push(fitWidth(livePart ? palette.warn(detail) : palette.subtle(detail), innerWidth));
        }
      }
    }

    while (lines.length < innerHeight) {
      lines.push('');
    }
    const clampedBody = lines.slice(0, innerHeight);

    const borderFn = this.focused ? palette.task : palette.border;
    const leftTitle = `${palette.bold(this.focused ? palette.task('◆ Tasks') : palette.ink('◆ Tasks'))} ${palette.subtle(`${openCount}/${totalCount}`)}`;
    const rightTitle = this.focused ? palette.amberPill(' FOCUS ') : palette.subtle('Ctrl+R');
    const leftFooter = this.focused
      ? palette.subtle('↵ switch · p pause · u clear')
      : palette.subtle('Ctrl+T hide');

    return renderPanel({
      width: safeWidth,
      lines: clampedBody,
      leftTitle,
      rightTitle,
      leftFooter,
      borderFn,
      paddingX: padX,
    });
  }
}

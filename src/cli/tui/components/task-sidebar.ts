import { matchesKey, type Component, type Focusable } from '@mariozechner/pi-tui';
import {
  formatTaskPresetBadge,
  type PermissionMode,
  type Task,
  type TaskHandoffView,
  type TaskTier,
} from '../../../domain/types.js';
import { MOUSE_DOUBLE_CLICK_MS } from '../mouse.js';
import { t } from '../../../i18n/index.js';
import {
  formatTaskStatusIcon,
  resolveTaskVisualState,
  TASK_SPINNER_FRAMES,
} from '../task-status-icons.js';
import { fitWidth, formatDurationMs, palette, renderPanel, sanitizeInlineText } from '../theme.js';
import type { BoardTaskRow } from './board-overlay.js';
import { fitPrioritySegments, type StatusSegment } from './status-line.js';

export interface TaskSidebarLiveMeta {
  readonly startedAt: number;
  readonly activeToolName?: string;
  readonly waitingApproval: boolean;
  readonly waitingSlot?: boolean;
  readonly suspectedStuck?: boolean;
  readonly stuckReason?: string;
  readonly livenessNote?: string;
  readonly queuedCount: number;
  readonly source?: 'background' | 'foreground';
}

export interface TaskSidebarState {
  readonly domainSlug: string;
  readonly tasks: readonly BoardTaskRow[];
  readonly activeTaskId?: string;
  readonly currentPermissionMode: PermissionMode;
  readonly busy: boolean;
  readonly liveByTaskId?: ReadonlyMap<string, TaskSidebarLiveMeta>;
  readonly pendingHandoffByTaskId?: ReadonlyMap<string, TaskHandoffView>;
  readonly spinnerTick?: number;
}

export type TaskSidebarAction =
  | { readonly type: 'select_task'; readonly taskCode: string }
  | { readonly type: 'resume_task'; readonly taskCode: string }
  | { readonly type: 'pause_task'; readonly taskCode: string }
  | { readonly type: 'archive_task'; readonly taskCode: string }
  | { readonly type: 'digest_task'; readonly taskCode: string }
  | { readonly type: 'complete_task'; readonly taskCode: string }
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
  private manualWindowStart: number | undefined;
  private lastViewportCapacity = 0;
  private localSpinnerTick = 0;
  private deleteBlockedHint: string | undefined;
  private renderedRowTaskIds = new Map<number, string>();
  private lastClick: { readonly taskId: string; readonly at: number } | undefined;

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

  getWindowStart(): number {
    return this.lastWindowStart;
  }

  getTaskAtRow(panelRow: number): { readonly row: BoardTaskRow; readonly index: number } | undefined {
    const taskId = this.renderedRowTaskIds.get(panelRow);
    if (!taskId) return undefined;
    const index = this.orderedTasks.findIndex((r) => r.task.id === taskId);
    if (index < 0) return undefined;
    return { row: this.orderedTasks[index]!, index };
  }

  clearClickState(): void {
    this.lastClick = undefined;
  }

  handleRowClick(
    panelRow: number,
    now = Date.now(),
    doubleClickMs = MOUSE_DOUBLE_CLICK_MS,
  ): 'none' | 'selected' | 'activated' {
    const hit = this.getTaskAtRow(panelRow);
    if (!hit) {
      this.lastClick = undefined;
      return 'none';
    }

    const prev = this.lastClick;
    const isDoubleClick =
      prev !== undefined &&
      prev.taskId === hit.row.task.id &&
      now - prev.at >= 0 &&
      now - prev.at <= doubleClickMs;

    const prevSelected = this.selectedIndex;
    this.selectedIndex = hit.index;
    if (this.deleteBlockedHint) {
      this.deleteBlockedHint = undefined;
    }

    if (isDoubleClick) {
      this.lastClick = undefined;
      this.manualWindowStart = undefined;
      this.onAction({ type: 'select_task', taskCode: hit.row.task.code });
      return 'activated';
    }

    // Anchor the current scroll window so the clicked row does not jump away before the second click.
    this.manualWindowStart = this.lastWindowStart;
    this.lastClick = { taskId: hit.row.task.id, at: now };
    if (prevSelected !== this.selectedIndex) {
      this.onChange();
    }
    return 'selected';
  }

  scrollBy(delta: number): boolean {
    this.lastClick = undefined;
    const count = this.orderedTasks.length;
    if (count === 0 || delta === 0) return false;
    if (this.focused) {
      const next = Math.max(0, Math.min(count - 1, this.selectedIndex + delta));
      this.manualWindowStart = undefined;
      if (next === this.selectedIndex) return false;
      this.selectedIndex = next;
      return true;
    }
    const capacity = Math.max(1, this.lastViewportCapacity || 1);
    const maxStart = Math.max(0, count - capacity);
    if (maxStart === 0) return false;
    const base = this.manualWindowStart ?? this.lastWindowStart;
    const next = Math.max(0, Math.min(maxStart, base + delta));
    this.manualWindowStart = next;
    return next !== base;
  }

  update(next: TaskSidebarState): void {
    const prevSelectedId = this.orderedTasks[this.selectedIndex]?.task.id;
    const prevActiveId = this.state.activeTaskId;
    this.state = next;
    this.orderedTasks = orderSidebarTasks(next.tasks);
    if (!this.focused) {
      this.deleteBlockedHint = undefined;
    }
    if (next.activeTaskId !== prevActiveId) {
      this.manualWindowStart = undefined;
    }
    if (this.lastWindowStart >= this.orderedTasks.length) {
      this.lastWindowStart = 0;
    }
    if (this.manualWindowStart !== undefined && this.manualWindowStart >= this.orderedTasks.length) {
      this.manualWindowStart = Math.max(0, this.orderedTasks.length - 1);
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

  tickSpinner(): void {
    this.localSpinnerTick = (this.localSpinnerTick + 1) % TASK_SPINNER_FRAMES.length;
  }

  invalidate(): void {
    // Recomputed on render
  }

  handleInput(data: string): void {
    this.lastClick = undefined;
    if (this.deleteBlockedHint) {
      this.deleteBlockedHint = undefined;
    }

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
        this.manualWindowStart = undefined;
        this.selectedIndex = (this.selectedIndex - 1 + count) % count;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (count > 0) {
        this.manualWindowStart = undefined;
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
    if (data === 'r' || data === 'R') {
      this.onAction({ type: 'resume_task', taskCode: selected.task.code });
      return;
    }
    if (data === 'p' || data === 'P') {
      this.onAction({ type: 'pause_task', taskCode: selected.task.code });
      return;
    }
    if (data === 'c' || data === 'C') {
      this.onAction({ type: 'digest_task', taskCode: selected.task.code });
      return;
    }
    if (data === 'y' || data === 'Y') {
      this.onAction({ type: 'complete_task', taskCode: selected.task.code });
      return;
    }
    if (data === 'a' || data === 'A') {
      this.onAction({ type: 'archive_task', taskCode: selected.task.code });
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
      this.deleteBlockedHint = t('tui.sidebar.deleteBlockedHint');
      this.onChange();
      return;
    }
    if (data === 'v' || data === 'V') {
      this.onAction({ type: 'view_plan', taskCode: selected.task.code });
    }
  }

  render(width: number, maxHeight = 18): string[] {
    this.renderedRowTaskIds.clear();
    const safeWidth = Math.max(16, width);
    const padX = safeWidth >= 22 ? 1 : 0;
    const innerWidth = Math.max(8, safeWidth - 2 - padX * 2);
    const totalHeight = Math.max(6, Math.floor(maxHeight));
    const innerHeight = Math.max(4, totalHeight - 2); // exclude top/bottom borders

    const openCount = this.orderedTasks.filter((r) => !isClosedTask(r.task.status)).length;
    const totalCount = this.orderedTasks.length;
    const spinnerTick = this.state.spinnerTick ?? this.localSpinnerTick;

    const lines: string[] = [];

    // Compact header line inside panel: domain + active permission inheritance + live bg / stuck counters
    let bgCount = 0;
    let runningBgCount = 0;
    if (this.state.liveByTaskId) {
      for (const meta of this.state.liveByTaskId.values()) {
        if (meta.source !== 'foreground') {
          bgCount += 1;
          if (!meta.waitingApproval && !meta.waitingSlot && !meta.suspectedStuck) {
            runningBgCount += 1;
          }
        }
      }
    }
    let approvalCount = 0;
    let stuckSuspectedCount = 0;
    let blockedCount = 0;
    for (const row of this.orderedTasks) {
      const visual = resolveTaskVisualState(
        row.task.status,
        this.state.liveByTaskId?.get(row.task.id),
        Boolean(row.hasWaitingApprovalSubtask),
      );
      if (visual === 'waiting_approval') approvalCount += 1;
      else if (visual === 'suspected_stuck') stuckSuspectedCount += 1;
      else if (visual === 'blocked') blockedCount += 1;
    }
    const pendingInboxCount = this.state.pendingHandoffByTaskId?.size ?? 0;
    const headerSegments: StatusSegment[] = [
      {
        id: 'domain',
        priority: 3,
        full: palette.subtle(sanitizeInlineText(this.state.domainSlug)),
      },
      {
        id: 'permission',
        priority: 2,
        full: compactPermissionLabel(this.state.currentPermissionMode, false),
        compact: compactPermissionLabel(this.state.currentPermissionMode, true),
      },
      ...(pendingInboxCount > 0
        ? [
            {
              id: 'inbox',
              priority: 1,
              full: palette.bold(palette.task(`✦${pendingInboxCount}`)),
            },
          ]
        : []),
      ...(bgCount > 0
        ? [
            {
              id: 'bg',
              priority: 1,
              full:
                runningBgCount > 0
                  ? palette.running(`bg:${bgCount}`)
                  : palette.stuck(`bg:${bgCount}`),
            },
          ]
        : []),
      ...(approvalCount > 0
        ? [
            {
              id: 'stuck',
              priority: 0,
              full: palette.bold(palette.stuck(`▲${approvalCount}`)),
            },
          ]
        : []),
      ...(stuckSuspectedCount > 0
        ? [
            {
              id: 'suspected_stuck',
              priority: 0,
              full: palette.bold(palette.stuck(`⚠${stuckSuspectedCount}`)),
            },
          ]
        : []),
      ...(approvalCount === 0 && stuckSuspectedCount === 0 && blockedCount > 0
        ? [
            {
              id: 'blocked',
              priority: 0,
              full: palette.bold(palette.stuck(`!${blockedCount}`)),
            },
          ]
        : []),
    ];
    const headerLine = fitPrioritySegments(headerSegments, innerWidth, ` ${palette.subtle('·')} `).text;
    lines.push(fitWidth(headerLine, innerWidth));
    lines.push(palette.border('─'.repeat(innerWidth)));

    const listBudget = Math.max(1, innerHeight - lines.length);

    if (totalCount === 0) {
      this.lastWindowStart = 0;
      this.lastViewportCapacity = Math.max(1, listBudget);
      lines.push(fitWidth(palette.subtle(t('tui.sidebar.noTasks')), innerWidth));
      if (listBudget >= 3) {
        lines.push(fitWidth(palette.muted(t('tui.sidebar.hintSwitchOrch')), innerWidth));
        lines.push(fitWidth(palette.subtle(t('tui.sidebar.hintCreateTask')), innerWidth));
      }
    } else {
      const hasDetailRow = listBudget >= 3;
      // Reserve 1 line for selected task detail summary when space allows
      const detailReserve = hasDetailRow ? 1 : 0;
      const baseListRows = Math.max(1, listBudget - detailReserve);
      const needsCounter = totalCount > baseListRows;
      const maxVisible = Math.max(1, needsCounter ? baseListRows - 1 : baseListRows);

      const sel = Math.min(this.selectedIndex, totalCount - 1);
      const maxStart = Math.max(0, totalCount - maxVisible);
      let start: number;
      if (this.manualWindowStart !== undefined) {
        const clamped = Math.max(0, Math.min(this.manualWindowStart, maxStart));
        if (!this.focused || (sel >= clamped && sel < clamped + maxVisible)) {
          start = clamped;
          this.manualWindowStart = clamped;
        } else {
          start = Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), maxStart));
          this.manualWindowStart = undefined;
        }
      } else {
        start = Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), maxStart));
      }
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
        const visualState = resolveTaskVisualState(
          row.task.status,
          live,
          Boolean(row.hasWaitingApprovalSubtask),
        );
        const dot = formatTaskStatusIcon(visualState, spinnerTick);
        const code =
          visualState === 'suspected_stuck'
            ? palette.bold(palette.stuck(row.task.code))
            : isActive
              ? palette.bold(palette.task(row.task.code))
              : palette.bold(palette.ink(row.task.code));
        const tier = compactTierTag(row.task.tier);
        const cleanTitle = sanitizeInlineText(row.task.title);
        const titleStyled = isClosedTask(row.task.status)
          ? palette.subtle(cleanTitle)
          : visualState === 'suspected_stuck'
            ? isActive || (isSelected && this.focused)
              ? palette.bold(palette.stuck(cleanTitle))
              : palette.stuck(cleanTitle)
            : isActive || (isSelected && this.focused)
              ? palette.bold(palette.ink(cleanTitle))
              : palette.ink(cleanTitle);

        const prefix = numHint ? `${pointer}${numHint} ` : `${pointer} `;
        const hasPendingHandoff = Boolean(this.state.pendingHandoffByTaskId?.has(row.task.id));
        const inboxMark = hasPendingHandoff ? `${palette.task('✦')} ` : '';
        const rawRow = `${prefix}${dot} ${inboxMark}${code} ${tier} ${titleStyled}`;
        const fittedRow = fitWidth(rawRow, innerWidth);
        // renderPanel() adds 1 top border row, so lines[k] maps to 1-based panel row (k + 2).
        this.renderedRowTaskIds.set(lines.length + 2, row.task.id);
        lines.push(isSelected && this.focused ? palette.selectedRow(fittedRow) : fittedRow);
      }

      if (needsCounter) {
        lines.push(
          fitWidth(palette.subtle(t('tui.sidebar.scrollCounter', { current: sel + 1, total: totalCount })), innerWidth),
        );
      }

      // Pad remaining empty rows above detail strip so detail stays anchored cleanly at bottom
      const targetBeforeDetail = innerHeight - detailReserve;
      while (lines.length < targetBeforeDetail) {
        lines.push('');
      }

      if (hasDetailRow) {
        if (this.deleteBlockedHint) {
          lines.push(fitWidth(palette.warn(this.deleteBlockedHint), innerWidth));
        } else {
          const focusedRow = this.orderedTasks[sel];
          if (focusedRow) {
            const task = focusedRow.task;
            const live = this.state.liveByTaskId?.get(task.id);
            const visualState = resolveTaskVisualState(
              task.status,
              live,
              Boolean(focusedRow.hasWaitingApprovalSubtask),
            );
            const subPart =
              focusedRow.totalSubtasks > 0
                ? ` · sub ${focusedRow.completedSubtasks}/${focusedRow.totalSubtasks}`
                : '';
            const permPart = task.permissionMode ? ` · ${task.permissionMode}` : '';
            const presetLabel = formatTaskPresetBadge(task.policy, task.status);
            const presetPart = presetLabel ? ` · ${presetLabel}` : '';
            const stageLabel = focusedRow.latestCheckpoint
              ? sanitizeInlineText(focusedRow.latestCheckpoint.stage)
              : '';
            const chkPart = stageLabel && stageLabel !== task.status ? ` · ${stageLabel}` : '';
            const livePrefix = live?.source === 'foreground' ? 'fg' : 'bg';
            const liveDur = live ? formatDurationMs(Date.now() - live.startedAt) : '';

            const pendingHandoff = this.state.pendingHandoffByTaskId?.get(task.id);
            let styledDetail: string;
            if (visualState === 'waiting_approval') {
              const detail = live
                ? t('tui.sidebar.waitingApprovalLive', { prefix: livePrefix, dur: liveDur })
                : t('tui.sidebar.waitingApprovalSub', { sub: subPart });
              styledDetail = palette.bold(palette.stuck(detail));
            } else if (visualState === 'suspected_stuck' && live) {
              const reasonText = live.stuckReason
                ? ` · ${sanitizeInlineText(live.stuckReason)}`
                : live.livenessNote
                  ? ` · ${sanitizeInlineText(live.livenessNote)}`
                  : '';
              styledDetail = palette.bold(
                palette.stuck(t('tui.sidebar.stuckDetail', { prefix: livePrefix, dur: liveDur, reason: reasonText })),
              );
            } else if (visualState === 'waiting_slot' && live) {
              styledDetail = palette.info(t('tui.sidebar.queuedSlot', { dur: liveDur }));
            } else if (visualState === 'live_running' && live) {
              const activity = live.activeToolName
                ? ` · ${sanitizeInlineText(live.activeToolName)}`
                : live.livenessNote
                  ? ` · ${sanitizeInlineText(live.livenessNote)}`
                  : '';
              const qPart = live.queuedCount > 0 ? ` · +${live.queuedCount}q` : '';
              styledDetail = palette.running(`${livePrefix} ${liveDur}${activity}${qPart}`);
            } else if (pendingHandoff) {
              const pendingText =
                task.status === 'exploring' &&
                (task.policy.preset === 'shape' || task.policy.workflow === 'sage')
                  ? t('tui.sidebar.pendingAlign', { label: presetLabel ?? t('tui.sidebar.pendingAlignDefault') })
                  : t('tui.sidebar.pendingDispose', { label: presetLabel ?? task.status });
              styledDetail = palette.bold(palette.task(pendingText));
            } else if (visualState === 'blocked') {
              const blocker = focusedRow.latestCheckpoint?.blockers[0]
                ? ` · ${sanitizeInlineText(focusedRow.latestCheckpoint.blockers[0])}`
                : '';
              styledDetail = palette.bold(palette.stuck(`! ${t('tui.badge.blocked')}${blocker}${subPart}`));
            } else if (visualState === 'failed') {
              styledDetail = palette.err(`✗ ${t('tui.badge.failed')}${presetPart}${subPart}${permPart}`);
            } else if (visualState === 'plan_ready') {
              styledDetail = palette.warn(`◆ ${t('tui.badge.plan_ready')}${presetPart} · Ctrl+P${permPart}`);
            } else if (visualState === 'verifying') {
              styledDetail = palette.chat(`◎ ${t('tui.badge.verifying')}${presetPart}${subPart}${permPart}`);
            } else {
              styledDetail = palette.subtle(`${task.status}${presetPart}${subPart}${permPart}${chkPart}`);
            }
            lines.push(fitWidth(styledDetail, innerWidth));
          }
        }
      }
    }

    while (lines.length < innerHeight) {
      lines.push('');
    }
    const clampedBody = lines.slice(0, innerHeight);

    const borderFn = this.focused ? palette.task : palette.border;
    const leftTitle = `${palette.bold(this.focused ? palette.task(t('tui.sidebar.title')) : palette.ink(t('tui.sidebar.title')))} ${palette.subtle(`${openCount}/${totalCount}`)}`;
    const rightTitle = this.focused ? palette.amberPill(t('tui.sidebar.focusPill')) : palette.subtle('Ctrl+R');
    const leftFooter = this.deleteBlockedHint
      ? palette.warn(t('tui.sidebar.deleteBlockedFooter'))
      : this.focused
        ? palette.subtle(t('tui.sidebar.footerFocused'))
        : palette.subtle(t('tui.sidebar.footerIdle'));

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

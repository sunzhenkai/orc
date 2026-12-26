import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
} from '@mariozechner/pi-tui';
import {
  formatTaskPresetBadge,
  type PermissionMode,
  type SessionKind,
  type Task,
  type TaskHandoffView,
  type TaskTier,
} from '../../../domain/types.js';
import { MOUSE_DOUBLE_CLICK_MS } from '../mouse.js';
import { t } from '../../../i18n/index.js';
import {
  formatTaskStatusIcon,
  getSpinnerFrame,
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

export interface SidebarSessionRow {
  readonly sessionId: string;
  readonly kind: SessionKind;
  readonly title: string;
  readonly isActive: boolean;
  readonly isRunning: boolean;
  readonly startedAt?: number;
  readonly waitingApproval?: boolean;
  readonly suspectedStuck?: boolean;
  readonly hasUnreadNotice?: boolean;
  readonly queuedCount?: number;
  readonly activeToolName?: string;
}

export interface TaskSidebarState {
  readonly domainSlug: string;
  readonly tasks: readonly BoardTaskRow[];
  readonly activeTaskId?: string;
  readonly sessions?: readonly SidebarSessionRow[];
  readonly activeSessionId?: string;
  readonly totalPendingNoticeCount?: number;
  readonly currentPermissionMode: PermissionMode;
  readonly busy: boolean;
  readonly liveByTaskId?: ReadonlyMap<string, TaskSidebarLiveMeta>;
  readonly pendingHandoffByTaskId?: ReadonlyMap<string, TaskHandoffView>;
  readonly spinnerTick?: number;
}

export type TaskSidebarAction =
  | { readonly type: 'select_session'; readonly sessionId: string }
  | { readonly type: 'cancel_session'; readonly sessionId: string }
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

function compactSessionKindBadge(kind: SessionKind): string {
  switch (kind) {
    case 'sage':
      return palette.sage('SG');
    case 'orchestrator':
      return palette.task('OR');
    case 'chat':
      return palette.chat('CH');
    default:
      return palette.subtle('SE');
  }
}

function sessionKindDisplayLabel(kind: SessionKind): string {
  switch (kind) {
    case 'sage':
      return 'Sage';
    case 'orchestrator':
      return 'Orch';
    case 'chat':
      return 'Chat';
    case 'task_orchestrator':
      return 'Task';
    case 'subtask':
      return 'Subtask';
  }
}

function shortSessionId(sessionId: string): string {
  return sessionId.replace(/^ses_/u, '').slice(-4) || sessionId.slice(-4);
}

function renderSectionDivider(
  label: string,
  width: number,
  accentFn: (s: string) => string = palette.muted,
): string {
  const cleanLabel = sanitizeInlineText(label);
  if (!cleanLabel) return palette.border('─'.repeat(width));
  const labelWidth = visibleWidth(cleanLabel);
  const styledLabel = accentFn(cleanLabel);
  // Format: ─ Label ──────────
  if (labelWidth + 4 > width) {
    return fitWidth(styledLabel, width);
  }
  const trailing = Math.max(1, width - 3 - labelWidth);
  return fitWidth(
    `${palette.border('─')} ${styledLabel} ${palette.border('─'.repeat(trailing))}`,
    width,
  );
}

/**
 * Viewport-pinned right Task & Session Sidebar component.
 * Displays active/running Sessions (when present) and all Tasks in the current domain,
 * highlights active items, and supports keyboard navigation & instant switching.
 */
export class TaskSidebarComponent implements Component, Focusable {
  focused = false;
  private state: TaskSidebarState;
  private orderedTasks: readonly BoardTaskRow[] = [];
  private sessions: readonly SidebarSessionRow[] = [];
  private selectedSection: 'sessions' | 'tasks' = 'tasks';
  private selectedSessionIndex = 0;
  private selectedIndex = 0;
  private lastWindowStart = 0;
  private manualWindowStart: number | undefined;
  private lastViewportCapacity = 0;
  private localSpinnerTick = 0;
  private deleteBlockedHint: string | undefined;
  private renderedRowTaskIds = new Map<number, string>();
  private renderedRowSessionIds = new Map<number, string>();
  private lastClick:
    | { readonly kind: 'task' | 'session'; readonly id: string; readonly at: number }
    | undefined;

  constructor(
    initial: TaskSidebarState,
    private readonly onAction: (action: TaskSidebarAction) => void,
    private readonly onChange: () => void,
  ) {
    this.state = initial;
    this.orderedTasks = orderSidebarTasks(initial.tasks);
    this.sessions = initial.sessions ?? [];
    this.syncInitialSelection();
  }

  private syncInitialSelection(): void {
    if (!this.state.activeTaskId && this.sessions.length > 0 && this.state.activeSessionId) {
      const sIdx = this.sessions.findIndex((s) => s.sessionId === this.state.activeSessionId);
      if (sIdx >= 0) {
        this.selectedSection = 'sessions';
        this.selectedSessionIndex = sIdx;
      }
    }
    if (this.orderedTasks.length === 0) {
      this.selectedIndex = 0;
      if (this.sessions.length > 0) {
        this.selectedSection = 'sessions';
        this.clampSessionSelection();
      }
      return;
    }
    if (this.state.activeTaskId) {
      const idx = this.orderedTasks.findIndex((r) => r.task.id === this.state.activeTaskId);
      if (idx >= 0) {
        this.selectedSection = 'tasks';
        this.selectedIndex = idx;
        return;
      }
    }
    this.clampSelection();
    this.clampSessionSelection();
  }

  private clampSessionSelection(): void {
    if (this.sessions.length === 0) {
      this.selectedSessionIndex = 0;
      this.selectedSection = 'tasks';
      return;
    }
    if (this.selectedSessionIndex >= this.sessions.length) {
      this.selectedSessionIndex = this.sessions.length - 1;
    }
    if (this.selectedSessionIndex < 0) {
      this.selectedSessionIndex = 0;
    }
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

  getSelectedSession(): SidebarSessionRow | undefined {
    return this.selectedSection === 'sessions' ? this.sessions[this.selectedSessionIndex] : undefined;
  }

  getSessionAtRow(
    panelRow: number,
  ): { readonly row: SidebarSessionRow; readonly index: number } | undefined {
    const sessionId = this.renderedRowSessionIds.get(panelRow);
    if (!sessionId) return undefined;
    const index = this.sessions.findIndex((s) => s.sessionId === sessionId);
    if (index < 0) return undefined;
    return { row: this.sessions[index]!, index };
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
    const sessionHit = this.getSessionAtRow(panelRow);
    if (sessionHit) {
      const prev = this.lastClick;
      const isDoubleClick =
        prev !== undefined &&
        prev.kind === 'session' &&
        prev.id === sessionHit.row.sessionId &&
        now - prev.at >= 0 &&
        now - prev.at <= doubleClickMs;

      const changed =
        this.selectedSection !== 'sessions' || this.selectedSessionIndex !== sessionHit.index;
      this.selectedSection = 'sessions';
      this.selectedSessionIndex = sessionHit.index;
      if (this.deleteBlockedHint) this.deleteBlockedHint = undefined;

      if (isDoubleClick) {
        this.lastClick = undefined;
        this.onAction({ type: 'select_session', sessionId: sessionHit.row.sessionId });
        return 'activated';
      }

      this.lastClick = { kind: 'session', id: sessionHit.row.sessionId, at: now };
      if (changed) this.onChange();
      return 'selected';
    }

    const hit = this.getTaskAtRow(panelRow);
    if (!hit) {
      this.lastClick = undefined;
      return 'none';
    }

    const prev = this.lastClick;
    const isDoubleClick =
      prev !== undefined &&
      prev.kind === 'task' &&
      prev.id === hit.row.task.id &&
      now - prev.at >= 0 &&
      now - prev.at <= doubleClickMs;

    const changed = this.selectedSection !== 'tasks' || this.selectedIndex !== hit.index;
    this.selectedSection = 'tasks';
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
    this.lastClick = { kind: 'task', id: hit.row.task.id, at: now };
    if (changed) {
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
    const prevSelectedSessionId = this.sessions[this.selectedSessionIndex]?.sessionId;
    const prevActiveId = this.state.activeTaskId;
    const prevActiveSessionId = this.state.activeSessionId;
    this.state = next;
    this.orderedTasks = orderSidebarTasks(next.tasks);
    this.sessions = next.sessions ?? [];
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

    if (this.sessions.length === 0) {
      this.selectedSection = 'tasks';
      this.selectedSessionIndex = 0;
    } else if (prevSelectedSessionId) {
      const sameSessIdx = this.sessions.findIndex((s) => s.sessionId === prevSelectedSessionId);
      if (sameSessIdx >= 0) this.selectedSessionIndex = sameSessIdx;
      else this.clampSessionSelection();
    } else {
      this.clampSessionSelection();
    }

    if (!this.focused || next.activeTaskId !== prevActiveId || next.activeSessionId !== prevActiveSessionId) {
      if (next.activeTaskId) {
        const activeIdx = this.orderedTasks.findIndex((r) => r.task.id === next.activeTaskId);
        if (activeIdx >= 0) {
          this.selectedSection = 'tasks';
          this.selectedIndex = activeIdx;
          return;
        }
      } else if (this.sessions.length > 0 && next.activeSessionId) {
        const activeSessIdx = this.sessions.findIndex((s) => s.sessionId === next.activeSessionId);
        if (activeSessIdx >= 0) {
          this.selectedSection = 'sessions';
          this.selectedSessionIndex = activeSessIdx;
        }
      }
    }

    if (this.orderedTasks.length === 0) {
      this.selectedIndex = 0;
      if (this.sessions.length > 0) {
        this.selectedSection = 'sessions';
      }
      return;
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
    const sessCount = this.sessions.length;
    if (matchesKey(data, 'up') || data === 'k') {
      if (sessCount > 0 && this.selectedSection === 'sessions') {
        if (this.selectedSessionIndex > 0) {
          this.selectedSessionIndex -= 1;
        } else if (count > 0) {
          this.selectedSection = 'tasks';
          this.manualWindowStart = undefined;
          this.selectedIndex = count - 1;
        } else {
          this.selectedSessionIndex = sessCount - 1;
        }
        this.onChange();
        return;
      }
      if (count > 0) {
        this.manualWindowStart = undefined;
        if (this.selectedIndex === 0 && sessCount > 0) {
          this.selectedSection = 'sessions';
          this.selectedSessionIndex = sessCount - 1;
        } else {
          this.selectedIndex = (this.selectedIndex - 1 + count) % count;
        }
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (sessCount > 0 && this.selectedSection === 'sessions') {
        if (this.selectedSessionIndex < sessCount - 1) {
          this.selectedSessionIndex += 1;
        } else if (count > 0) {
          this.selectedSection = 'tasks';
          this.manualWindowStart = undefined;
          this.selectedIndex = 0;
        } else {
          this.selectedSessionIndex = 0;
        }
        this.onChange();
        return;
      }
      if (count > 0) {
        this.manualWindowStart = undefined;
        if (this.selectedIndex === count - 1 && sessCount > 0) {
          this.selectedSection = 'sessions';
          this.selectedSessionIndex = 0;
        } else {
          this.selectedIndex = (this.selectedIndex + 1) % count;
        }
        this.onChange();
      }
      return;
    }

    // Quick numeric jump (1-9) among visible task rows (or ordered list before first render frame)
    if (/^[1-9]$/u.test(data) && count > 0) {
      const offset = Number.parseInt(data, 10) - 1;
      const capacity = this.lastViewportCapacity > 0 ? this.lastViewportCapacity : 9;
      const windowStart = Math.max(0, Math.min(this.lastWindowStart, Math.max(0, count - capacity)));
      const visibleLimit = Math.min(9, capacity, count - windowStart);
      if (offset < visibleLimit) {
        const targetIdx = windowStart + offset;
        const target = this.orderedTasks[targetIdx];
        if (target) {
          this.selectedSection = 'tasks';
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

    if (this.selectedSection === 'sessions' && sessCount > 0) {
      const selectedSession = this.sessions[this.selectedSessionIndex];
      if (!selectedSession) return;
      if (matchesKey(data, 'enter')) {
        this.onAction({ type: 'select_session', sessionId: selectedSession.sessionId });
        return;
      }
      if ((data === 'p' || data === 'P') && selectedSession.isRunning) {
        this.onAction({ type: 'cancel_session', sessionId: selectedSession.sessionId });
        return;
      }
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
    this.renderedRowSessionIds.clear();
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
    const pendingInboxCount =
      this.state.totalPendingNoticeCount ?? this.state.pendingHandoffByTaskId?.size ?? 0;
    const runningSessionsCount = this.sessions.filter((s) => s.isRunning).length;
    const totalRunningBg = bgCount + runningSessionsCount;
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
      ...(totalRunningBg > 0
        ? [
            {
              id: 'bg',
              priority: 1,
              full:
                runningBgCount + runningSessionsCount > 0
                  ? palette.running(`bg:${totalRunningBg}`)
                  : palette.stuck(`bg:${totalRunningBg}`),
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

    // Compact active/running Sessions section at the top when multi-session data is provided
    const showSessionsSection = this.sessions.length > 0 && innerHeight - (lines.length + 1) >= 4;
    if (showSessionsSection) {
      const maxSessionRows = Math.min(
        this.sessions.length,
        Math.max(1, Math.min(4, Math.floor((innerHeight - (lines.length + 1) - 2) / 2))),
      );
      const sessStart =
        this.selectedSection === 'sessions'
          ? Math.max(
              0,
              Math.min(
                this.selectedSessionIndex - Math.floor(maxSessionRows / 2),
                Math.max(0, this.sessions.length - maxSessionRows),
              ),
            )
          : 0;
      const visibleSessions = this.sessions.slice(sessStart, sessStart + maxSessionRows);

      const sessionsCountText =
        visibleSessions.length < this.sessions.length
          ? `${visibleSessions.length}/${this.sessions.length}`
          : `${this.sessions.length}`;
      const sessionsSectionLabel = `${t('tui.sidebar.sessionsSection')} ${sessionsCountText}`;
      const sessionsAccent =
        this.focused && this.selectedSection === 'sessions'
          ? (s: string) => palette.bold(palette.chat(s))
          : palette.muted;
      lines.push(renderSectionDivider(sessionsSectionLabel, innerWidth, sessionsAccent));

      const sessionTitleCounts = new Map<string, number>();
      for (const s of this.sessions) {
        const key = `${s.kind}::${sanitizeInlineText(s.title)}`;
        sessionTitleCounts.set(key, (sessionTitleCounts.get(key) ?? 0) + 1);
      }

      const spin = getSpinnerFrame(spinnerTick);
      for (let i = 0; i < visibleSessions.length; i += 1) {
        const sess = visibleSessions[i]!;
        const absIdx = sessStart + i;
        const isSel = this.selectedSection === 'sessions' && absIdx === this.selectedSessionIndex;
        const ptr =
          isSel && this.focused ? palette.task('▸') : sess.isActive ? palette.chat('●') : ' ';
        const stateIcon = sess.waitingApproval
          ? palette.bold(palette.stuck('▲'))
          : sess.suspectedStuck
            ? palette.bold(palette.stuck('⚠'))
            : sess.isRunning
              ? palette.running(spin)
              : sess.hasUnreadNotice
                ? palette.bold(palette.task('✦'))
                : palette.subtle('○');
        const kindTag = compactSessionKindBadge(sess.kind);
        const durPart =
          sess.isRunning && sess.startedAt
            ? ` ${palette.subtle(formatDurationMs(Date.now() - sess.startedAt))}`
            : '';
        const cleanTitle = sanitizeInlineText(sess.title);
        const isDuplicateTitle =
          (sessionTitleCounts.get(`${sess.kind}::${cleanTitle}`) ?? 0) >= 2;
        const idPart = isDuplicateTitle
          ? ` ${palette.subtle(`#${shortSessionId(sess.sessionId)}`)}`
          : '';
        const prefixPart = `${ptr} ${stateIcon} ${kindTag} `;
        const suffixPart = `${idPart}${durPart}`;
        const titleBudget = Math.max(
          1,
          innerWidth - visibleWidth(prefixPart) - visibleWidth(suffixPart),
        );
        const clippedTitle = truncateToWidth(cleanTitle, titleBudget, '…');
        const titleStyled =
          sess.isActive || (isSel && this.focused)
            ? palette.bold(palette.ink(clippedTitle))
            : sess.isRunning
              ? palette.ink(clippedTitle)
              : palette.muted(clippedTitle);
        const rawRow = `${prefixPart}${titleStyled}${suffixPart}`;
        const fittedRow = fitWidth(rawRow, innerWidth);
        this.renderedRowSessionIds.set(lines.length + 2, sess.sessionId);
        lines.push(isSel && this.focused ? palette.selectedRow(fittedRow) : fittedRow);
      }

      const tasksSectionLabel = `${t('tui.sidebar.tasksSection')} ${openCount}/${totalCount}`;
      const tasksAccent =
        this.focused && this.selectedSection === 'tasks'
          ? (s: string) => palette.bold(palette.task(s))
          : palette.muted;
      lines.push(renderSectionDivider(tasksSectionLabel, innerWidth, tasksAccent));
    } else {
      lines.push(palette.border('─'.repeat(innerWidth)));
    }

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
        const isSelected = this.selectedSection === 'tasks' && absIdx === sel;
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
        const focusedSession =
          showSessionsSection && this.selectedSection === 'sessions'
            ? this.sessions[this.selectedSessionIndex]
            : undefined;
        if (this.deleteBlockedHint) {
          lines.push(fitWidth(palette.warn(this.deleteBlockedHint), innerWidth));
        } else if (focusedSession) {
          const kindLabel = sessionKindDisplayLabel(focusedSession.kind);
          const sid = shortSessionId(focusedSession.sessionId);
          let styledDetail: string;
          if (focusedSession.waitingApproval) {
            styledDetail = palette.bold(
              palette.stuck(
                t('tui.sidebar.sessionDetailWaitingApproval', { kind: kindLabel, id: sid }),
              ),
            );
          } else if (focusedSession.suspectedStuck) {
            styledDetail = palette.bold(
              palette.stuck(t('tui.sidebar.sessionDetailStuck', { kind: kindLabel, id: sid })),
            );
          } else if (focusedSession.isRunning) {
            const dur = focusedSession.startedAt
              ? formatDurationMs(Date.now() - focusedSession.startedAt)
              : '0s';
            const toolPart = focusedSession.activeToolName
              ? ` · ${sanitizeInlineText(focusedSession.activeToolName)}`
              : '';
            const qPart =
              focusedSession.queuedCount && focusedSession.queuedCount > 0
                ? ` · +${focusedSession.queuedCount}q`
                : '';
            styledDetail = palette.running(
              t('tui.sidebar.sessionDetailRunning', {
                kind: kindLabel,
                id: sid,
                dur,
                detail: `${toolPart}${qPart}`,
              }),
            );
          } else if (focusedSession.hasUnreadNotice) {
            styledDetail = palette.bold(
              palette.task(t('tui.sidebar.sessionDetailUnread', { kind: kindLabel, id: sid })),
            );
          } else {
            styledDetail = palette.subtle(
              t('tui.sidebar.sessionDetailIdle', { kind: kindLabel, id: sid }),
            );
          }
          lines.push(fitWidth(styledDetail, innerWidth));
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
    const focusedSessionForFooter =
      showSessionsSection && this.selectedSection === 'sessions'
        ? this.sessions[this.selectedSessionIndex]
        : undefined;
    const leftFooter = this.deleteBlockedHint
      ? palette.warn(t('tui.sidebar.deleteBlockedFooter'))
      : this.focused
        ? focusedSessionForFooter
          ? palette.subtle(
              focusedSessionForFooter.isRunning
                ? t('tui.sidebar.footerFocusedSessionRunning')
                : t('tui.sidebar.footerFocusedSession'),
            )
          : palette.subtle(t('tui.sidebar.footerFocused'))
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

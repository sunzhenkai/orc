import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
} from '@mariozechner/pi-tui';
import {
  formatWorkSessionPresetBadge,
  type PermissionMode,
  type SessionHandoffView,
  type WorkSession,
} from '../../../domain/types.js';
import { t } from '../../../i18n/index.js';
import { MOUSE_DOUBLE_CLICK_MS } from '../mouse.js';
import {
  formatWorkSessionStatusIcon,
  getSpinnerFrame,
  resolveWorkSessionVisualState,
  TASK_SPINNER_FRAMES,
} from '../task-status-icons.js';
import { fitWidth, formatDurationMs, palette, renderPanel, sanitizeInlineText } from '../theme.js';
import type { BoardSessionRow } from './board-overlay.js';
import { fitPrioritySegments, type StatusSegment } from './status-line.js';

export interface SessionSidebarLiveMeta {
  readonly startedAt: number;
  readonly activeToolName?: string;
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
  readonly isActive: boolean;
}

export interface TaskSidebarState {
  readonly domainSlug: string;
  readonly main?: MainSidebarMeta;
  readonly sessions: readonly BoardSessionRow[];
  readonly activeWorkSessionId?: string;
  readonly totalPendingNoticeCount?: number;
  readonly currentPermissionMode: PermissionMode;
  readonly busy: boolean;
  readonly liveByWorkSessionId?: ReadonlyMap<string, SessionSidebarLiveMeta>;
  readonly pendingHandoffByWorkSessionId?: ReadonlyMap<string, SessionHandoffView>;
  readonly spinnerTick?: number;
}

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

/**
 * Unified right-hand **Sessions** sidebar (Layer 1 Main pinned indicator + Layer 2 WorkSessions).
 * Eliminates the legacy split between non-task Sessions and Tasks.
 */
export class TaskSidebarComponent implements Component, Focusable {
  focused = false;
  private state: TaskSidebarState;
  private orderedSessions: readonly BoardSessionRow[] = [];
  /** -1 = pinned Main row, 0..N-1 = WorkSession index */
  private selectedIndex = -1;
  private lastWindowStart = 0;
  private manualWindowStart: number | undefined;
  private lastViewportCapacity = 0;
  private localSpinnerTick = 0;
  private renderedRowTargets = new Map<number, { readonly kind: 'main' } | { readonly kind: 'session'; readonly index: number; readonly id: string }>();
  private lastClick: { readonly key: string; readonly at: number } | undefined;
  private transientHint: string | undefined;

  constructor(
    initial: TaskSidebarState,
    private readonly onAction: (action: TaskSidebarAction) => void,
    private readonly onChange: () => void,
  ) {
    this.state = initial;
    this.orderedSessions = orderSidebarSessions(initial.sessions);
    this.syncInitialSelection();
  }

  private syncInitialSelection(): void {
    if (this.state.activeWorkSessionId) {
      const idx = this.orderedSessions.findIndex(
        (r) => r.session.id === this.state.activeWorkSessionId,
      );
      if (idx >= 0) {
        this.selectedIndex = idx;
        return;
      }
    }
    this.selectedIndex = -1;
  }

  private clampSelection(): void {
    if (this.orderedSessions.length === 0) {
      this.selectedIndex = -1;
      return;
    }
    if (this.selectedIndex >= this.orderedSessions.length) {
      this.selectedIndex = this.orderedSessions.length - 1;
    }
    if (this.selectedIndex < -1) {
      this.selectedIndex = -1;
    }
  }

  getOrderedSessions(): readonly BoardSessionRow[] {
    return this.orderedSessions;
  }

  getSelectedSession(): BoardSessionRow | undefined {
    return this.selectedIndex >= 0 ? this.orderedSessions[this.selectedIndex] : undefined;
  }

  getWindowStart(): number {
    return this.lastWindowStart;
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

    const key = hit.kind === 'main' ? '__main__' : hit.id;
    const prev = this.lastClick;
    const isDouble =
      prev !== undefined &&
      prev.key === key &&
      now - prev.at >= 0 &&
      now - prev.at <= doubleClickMs;

    const targetIndex = hit.kind === 'main' ? -1 : hit.index;
    const changed = this.selectedIndex !== targetIndex;
    this.selectedIndex = targetIndex;
    this.manualWindowStart = undefined;

    if (isDouble) {
      this.lastClick = undefined;
      if (hit.kind === 'main') {
        this.onAction({ type: 'select_main' });
      } else {
        const row = this.orderedSessions[hit.index];
        if (row) this.onAction({ type: 'select_session', sessionCode: row.session.code });
      }
      this.onChange();
      return 'activated';
    }

    this.lastClick = { key, at: now };
    if (changed) this.onChange();
    return 'selected';
  }

  scrollBy(delta: number): boolean {
    if (this.orderedSessions.length === 0 || this.lastViewportCapacity <= 0) return false;
    const maxStart = Math.max(0, this.orderedSessions.length - this.lastViewportCapacity);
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
      this.selectedIndex >= 0 ? this.orderedSessions[this.selectedIndex]?.session.id : undefined;
    const prevActiveId = this.state.activeWorkSessionId;
    this.state = next;
    this.orderedSessions = orderSidebarSessions(next.sessions);

    if (next.activeWorkSessionId !== prevActiveId) {
      this.syncInitialSelection();
    } else if (prevSelectedId) {
      const keptIdx = this.orderedSessions.findIndex((r) => r.session.id === prevSelectedId);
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
    if (matchesKey(data, 'escape')) {
      this.onAction({ type: 'unfocus' });
      return;
    }
    if (matchesKey(data, 'ctrl+t')) {
      this.onAction({ type: 'hide' });
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (this.selectedIndex < this.orderedSessions.length - 1) {
        this.selectedIndex += 1;
        this.manualWindowStart = undefined;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'up') || data === 'k') {
      if (this.selectedIndex > -1) {
        this.selectedIndex -= 1;
        this.manualWindowStart = undefined;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'enter') || data === ' ') {
      if (this.selectedIndex === -1) {
        this.onAction({ type: 'select_main' });
      } else {
        const row = this.orderedSessions[this.selectedIndex];
        if (row) this.onAction({ type: 'select_session', sessionCode: row.session.code });
      }
      return;
    }
    if (data === 'u' || data === '0') {
      this.selectedIndex = -1;
      this.onAction({ type: 'select_main' });
      return;
    }

    const row = this.getSelectedSession();
    if (!row) {
      if (data === 'b' && this.state.main?.running) {
        this.onAction({ type: 'offload_main' });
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

    // Pinned Layer 1 Main row
    const main = this.state.main;
    const mainFocusedRow = this.focused && this.selectedIndex === -1;
    const mainIcon = main?.running
      ? palette.running(getSpinnerFrame(spinnerTick))
      : main?.isActive
        ? palette.chat('●')
        : palette.subtle('○');
    const mainTag = palette.bold(palette.chat('MAIN'));
    const mainRight = main?.running
      ? palette.running(
          `${main.startedAt ? formatDurationMs(Date.now() - main.startedAt) : 'run'}${main.readonlyToolCount ? ` · ${main.readonlyToolCount}/${main.maxReadonlySteps ?? 5}` : ''}`,
        )
      : main?.queuedCount
        ? palette.info(`q:${main.queuedCount}`)
        : palette.subtle('ready');
    const mainPrefix = mainFocusedRow ? palette.task('▸') : main?.isActive ? palette.chat('┃') : ' ';
    const mainLine = fitWidth(`${mainPrefix} ${mainIcon} ${mainTag} ${mainRight}`, innerWidth);
    const panelRowForMain = 2 + lines.length; // 1-indexed screen row (+1 top border +1 1-indexed)
    this.renderedRowTargets.set(panelRowForMain, { kind: 'main' });
    lines.push(mainFocusedRow ? palette.selectedRow(mainLine) : mainLine);
    lines.push(palette.border('─'.repeat(innerWidth)));

    // Layer 2 Unified WorkSessions list
    const extraNoticeRows = this.transientHint ? 1 : 0;
    const stuckDetailRows = stuckCount > 0 ? 1 : 0;
    const chromeHeight = 2 + lines.length + 1 + extraNoticeRows + stuckDetailRows;
    const listCapacity =
      maxHeight !== undefined
        ? Math.max(3, maxHeight - chromeHeight)
        : Math.max(4, Math.min(20, this.orderedSessions.length));
    this.lastViewportCapacity = listCapacity;

    if (this.orderedSessions.length === 0) {
      lines.push(fitWidth(palette.subtle('  (No work sessions yet)'), innerWidth));
      lines.push(fitWidth(palette.faint('  $ship / $fix / $bg to start'), innerWidth));
    } else {
      let start = this.manualWindowStart ?? this.lastWindowStart;
      if (this.manualWindowStart === undefined && this.selectedIndex >= 0) {
        if (this.selectedIndex < start) start = this.selectedIndex;
        else if (this.selectedIndex >= start + listCapacity) {
          start = this.selectedIndex - listCapacity + 1;
        }
      }
      const maxStart = Math.max(0, this.orderedSessions.length - listCapacity);
      start = Math.max(0, Math.min(maxStart, start));
      this.lastWindowStart = start;

      const slice = this.orderedSessions.slice(start, start + listCapacity);
      for (let i = 0; i < slice.length; i += 1) {
        const idx = start + i;
        const row = slice[i]!;
        const ws = row.session;
        const live = this.state.liveByWorkSessionId?.get(ws.id);
        const handoff = this.state.pendingHandoffByWorkSessionId?.get(ws.id);
        const visual = resolveWorkSessionVisualState(
          ws.status,
          live,
          row.hasWaitingApprovalTask,
        );
        const isSelected = this.focused && this.selectedIndex === idx;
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
        const presetLabel = formatWorkSessionPresetBadge(ws.policy, ws.status);
        const metaTail = live
          ? ` ${(isStuck ? palette.stuck : palette.running)(formatDurationMs(Date.now() - live.startedAt))}`
          : row.totalTasks > 0
            ? ` ${palette.subtle(`${row.completedTasks}/${row.totalTasks}`)}`
            : presetLabel
              ? ` ${palette.subtle(presetLabel)}`
              : '';
        const leftCore = `${cursor} ${icon} ${codeText} ${styleTag}${unreadMark} `;
        const titleBudget = Math.max(6, innerWidth - visibleWidth(leftCore) - visibleWidth(metaTail));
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

    const leftTitle = `${palette.bold(palette.task(t('tui.sidebar.title')))} ${palette.subtle(`${openCount}/${totalCount}`)}`;
    const rightTitle = this.focused
      ? palette.amberPill(' FOCUS ')
      : safeWidth >= 28
        ? palette.subtle('Ctrl+R')
        : undefined;
    const leftFooter = this.focused
      ? `${palette.muted('↵')} ${palette.subtle('open')} ${palette.muted('r/p/a/d')} ${palette.subtle('act')} ${palette.muted('u')} ${palette.subtle('Main')}`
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

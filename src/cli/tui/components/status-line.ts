import { truncateToWidth, visibleWidth, type Component } from '@mariozechner/pi-tui';
import { t } from '../../../i18n/index.js';
import { palette, sanitizeTerminalLine } from '../theme.js';

export interface StatusSegment {
  readonly id: string;
  readonly priority: number; // lower number = higher priority (kept first)
  readonly full: string;
  readonly compact?: string;
}

export interface StatusLineState {
  readonly sidebarEnabled: boolean;
  readonly sidebarFocused: boolean;
  readonly sidebarSearchActive?: boolean;
  readonly sidebarFiltered?: boolean;
  readonly hasActiveWorkSession: boolean;
  readonly openSessionCount: number;
  readonly totalSessionCount: number;
  readonly busy: boolean;
  readonly mainRunning?: boolean;
  readonly backgroundRunningCount?: number;
  readonly pendingApprovalCount?: number;
  readonly suspectedStuckCount?: number;
  readonly pendingHandoffCount?: number;
  readonly pendingHandoffHasAlert?: boolean;
  readonly activeSessionHandoffCount?: number;
  readonly copyNotice?: string;
}

export interface StatusLineRenderHints {
  readonly splitActive?: boolean;
  readonly narrowFolded?: boolean;
}

/**
 * Selects and joins prioritized segments to fit strictly within `maxWidth` visible columns.
 * Higher-priority segments (lower priority number) are kept first; overflow segments are
 * automatically dropped cleanly without half-clipped fragments. If even the highest-priority
 * segment exceeds `maxWidth`, its `compact` variant is tried before final ellipsis truncation.
 */
export function fitPrioritySegments(
  segments: readonly StatusSegment[],
  maxWidth: number,
  separator = '  ',
): { readonly text: string; readonly includedIds: readonly string[] } {
  if (maxWidth <= 0 || segments.length === 0) {
    return { text: '', includedIds: [] };
  }

  const ordered = segments
    .map((seg, order) => ({ seg, order }))
    .sort((a, b) => a.seg.priority - b.seg.priority || a.order - b.order);

  const sepWidth = visibleWidth(separator);
  const chosen: Array<{ readonly order: number; readonly id: string; readonly text: string }> = [];
  let usedWidth = 0;

  for (const { seg, order } of ordered) {
    const cleanFull = sanitizeTerminalLine(seg.full);
    const fullWidth = visibleWidth(cleanFull);
    const needSep = chosen.length > 0 ? sepWidth : 0;

    if (usedWidth + needSep + fullWidth <= maxWidth) {
      chosen.push({ order, id: seg.id, text: cleanFull });
      usedWidth += needSep + fullWidth;
      continue;
    }

    if (seg.compact) {
      const cleanCompact = sanitizeTerminalLine(seg.compact);
      const compactWidth = visibleWidth(cleanCompact);
      if (usedWidth + needSep + compactWidth <= maxWidth) {
        chosen.push({ order, id: seg.id, text: cleanCompact });
        usedWidth += needSep + compactWidth;
        continue;
      }
    }

    // If not even the top-priority segment fits, truncate it cleanly so the line is never blank
    if (chosen.length === 0) {
      const candidate = seg.compact ? sanitizeTerminalLine(seg.compact) : cleanFull;
      const clipped = truncateToWidth(candidate, maxWidth, '…', false);
      chosen.push({ order, id: seg.id, text: clipped });
      usedWidth = visibleWidth(clipped);
      break;
    }
  }

  // Restore natural visual order among kept segments
  chosen.sort((a, b) => a.order - b.order);
  const text = chosen.map((c) => c.text).join(separator);
  return {
    text,
    includedIds: chosen.map((c) => c.id),
  };
}

function keyHint(key: string, label: string): string {
  return `${palette.bold(palette.muted(key))} ${palette.subtle(label)}`;
}

function primaryKeyHint(key: string, label: string): string {
  return `${palette.bold(palette.task(key))} ${palette.ink(label)}`;
}

/**
 * Full-width single-line adaptive bottom Statusline displaying the right Task Sidebar
 * toggle/focus shortcuts alongside core Mission Deck shortcuts. Automatically hides
 * lower-priority items when terminal width is constrained.
 */
export class StatusLineComponent implements Component {
  private state: StatusLineState;

  constructor(initial: StatusLineState) {
    this.state = initial;
  }

  update(next: StatusLineState): void {
    this.state = next;
  }

  invalidate(): void {
    // Recomputed per width
  }

  buildSegments(hints: StatusLineRenderHints = {}): {
    readonly leftSegments: readonly StatusSegment[];
    readonly rightBadge?: string;
  } {
    const {
      sidebarEnabled,
      sidebarFocused,
      sidebarSearchActive = false,
      sidebarFiltered = false,
      hasActiveWorkSession,
      openSessionCount,
      totalSessionCount,
      busy,
      mainRunning = false,
      backgroundRunningCount = 0,
      pendingApprovalCount = 0,
      suspectedStuckCount = 0,
      pendingHandoffCount = 0,
      pendingHandoffHasAlert = false,
      activeSessionHandoffCount = 0,
      copyNotice,
    } = this.state;
    const narrowFolded = Boolean(hints.narrowFolded);
    const splitActive = hints.splitActive ?? (sidebarEnabled && !narrowFolded);

    const toggleSegment: StatusSegment = narrowFolded
      ? {
          id: 'sidebar_toggle',
          priority: 0,
          full: primaryKeyHint('Ctrl+T', t('tui.status.tasksNarrow')),
          compact: primaryKeyHint('^T', t('tui.status.narrowCompact')),
        }
      : sidebarEnabled
        ? {
            id: 'sidebar_toggle',
            priority: 0,
            full: primaryKeyHint('Ctrl+T', t('tui.status.hideTasks')),
            compact: primaryKeyHint('^T', t('tui.status.hideCompact')),
          }
        : {
            id: 'sidebar_toggle',
            priority: 0,
            full: primaryKeyHint('Ctrl+T', t('tui.status.showTasks')),
            compact: primaryKeyHint('^T', t('tui.status.tasksCompact')),
          };

    const focusSegment: StatusSegment = sidebarFocused
      ? sidebarSearchActive
        ? {
            id: 'sidebar_focus',
            priority: 1,
            full: `${palette.task('↑↓/Enter')} ${palette.ink(t('tui.status.switchCompact'))} ${palette.subtle('·')} ${palette.muted('Tab')} ${palette.subtle(t('tui.status.filter'))} ${palette.subtle('·')} ${palette.muted('Esc')} ${palette.subtle(t('tui.status.clearSearch'))}`,
            compact: `${palette.task('↑↓/↵')} ${palette.ink(t('tui.status.switchCompact'))} ${palette.subtle(`· Esc ${t('tui.status.clearSearch')}`)}`,
          }
        : {
            id: 'sidebar_focus',
            priority: 1,
            full: `${palette.task('/')} ${palette.ink(t('tui.status.search'))} ${palette.subtle('·')} ${palette.task('↑↓/Enter')} ${palette.ink(t('tui.status.switchCompact'))} ${palette.subtle('·')} ${palette.muted('p')} ${palette.subtle(t('tui.status.pause'))} ${palette.subtle('·')} ${palette.muted('u')} ${palette.subtle(t('tui.status.clear'))} ${palette.subtle('·')} ${palette.muted('Esc')} ${palette.subtle(sidebarFiltered ? t('tui.status.clearSearch') : t('tui.status.editor'))}`,
            compact: `${palette.task('/')} ${palette.ink(t('tui.status.search'))} ${palette.subtle('·')} ${palette.task('↑↓/↵')} ${palette.ink(t('tui.status.switchCompact'))} ${palette.subtle('· Esc')}`,
          }
      : splitActive
        ? {
            id: 'sidebar_focus',
            priority: 1,
            full: primaryKeyHint('Ctrl+R', t('tui.status.focusTasks')),
            compact: primaryKeyHint('^R', t('tui.status.focusCompact')),
          }
        : {
            id: 'sidebar_focus',
            priority: 1,
            full: primaryKeyHint('Ctrl+R', t('tui.status.switchTask')),
            compact: primaryKeyHint('^R', t('tui.status.switchCompact')),
          };

    const leftSegments: StatusSegment[] = [
      toggleSegment,
      focusSegment,
      ...(mainRunning && !hasActiveWorkSession
        ? [
            {
              id: 'offload_main',
              priority: 0,
              full: primaryKeyHint('Ctrl+J', 'bg'),
              compact: primaryKeyHint('^J', 'bg'),
            },
          ]
        : []),
      ...(pendingHandoffCount > 0
        ? [
            {
              id: 'inbox',
              priority: 1,
              full: primaryKeyHint('Ctrl+N', t('tui.status.inboxCount', { count: pendingHandoffCount })),
              compact: primaryKeyHint('^N', t('tui.status.inboxCompact', { count: pendingHandoffCount })),
            },
          ]
        : []),
      ...(hasActiveWorkSession
        ? [
            {
              id: 'return_main',
              priority: 1,
              full: primaryKeyHint('Ctrl+X', t('tui.status.main')),
              compact: primaryKeyHint('^X', t('tui.status.main')),
            },
          ]
        : []),
      {
        id: 'mode',
        priority: 2,
        full: keyHint('Ctrl+K', t('tui.status.mode')),
        compact: keyHint('^K', t('tui.status.mode')),
      },
      {
        id: 'board',
        priority: 3,
        full: keyHint('Ctrl+B', t('tui.status.board')),
        compact: keyHint('^B', t('tui.status.board')),
      },
      {
        id: 'agent',
        priority: 4,
        full: keyHint('Ctrl+G', t('tui.status.agent')),
        compact: keyHint('^G', t('tui.status.agent')),
      },
      {
        id: 'model',
        priority: 5,
        full: keyHint('Ctrl+L', t('tui.status.model')),
        compact: keyHint('^L', t('tui.status.model')),
      },
      {
        id: 'expand',
        priority: 8,
        full: keyHint('Ctrl+O', t('tui.status.expand')),
        compact: keyHint('^O', t('tui.status.expandCompact')),
      },
      {
        id: 'preset',
        priority: 7,
        full: keyHint('Shift+Tab', t('tui.status.preset')),
        compact: keyHint('S-Tab', t('tui.status.preset')),
      },
      ...(hasActiveWorkSession
        ? [
            {
              id: 'plan',
              priority: 7,
              full: keyHint('Ctrl+P', t('tui.status.plan')),
              compact: keyHint('^P', t('tui.status.plan')),
            },
            {
              id: 'history',
              priority: activeSessionHandoffCount > 0 ? 6 : 7,
              full: keyHint(
                'Ctrl+Y',
                activeSessionHandoffCount > 0
                  ? t('tui.status.historyCount', { count: activeSessionHandoffCount })
                  : t('tui.status.history'),
              ),
              compact: keyHint(
                '^Y',
                activeSessionHandoffCount > 0
                  ? t('tui.status.historyCompact', { count: activeSessionHandoffCount })
                  : t('tui.status.history'),
              ),
            },
          ]
        : []),
    ];

    const bgBadge =
      backgroundRunningCount > 0 ? palette.running(t('tui.status.bgCount', { count: backgroundRunningCount })) : '';
    const approvalBadge =
      pendingApprovalCount > 0 ? palette.bold(palette.stuck(t('tui.status.approvalCount', { count: pendingApprovalCount }))) : '';
    const stuckBadge =
      suspectedStuckCount > 0
        ? palette.bold(palette.stuck(t('tui.status.stuckCount', { count: suspectedStuckCount })))
        : '';
    const inboxBadge =
      pendingHandoffCount > 0
        ? pendingHandoffHasAlert
          ? palette.bold(palette.stuck(t('tui.status.readyAlert', { count: pendingHandoffCount })))
          : palette.bold(palette.task(t('tui.status.ready', { count: pendingHandoffCount })))
        : '';
    const taskCountBadge =
      totalSessionCount > 0
        ? palette.subtle(t('tui.status.tasksRatio', { open: openSessionCount, total: totalSessionCount }))
        : '';
    const copyBadge = copyNotice ? palette.emeraldPill(` ${copyNotice} `) : '';

    const rightBadge = sidebarFocused
      ? `${copyBadge ? `${copyBadge} ` : ''}${palette.amberPill(t('tui.status.tasksFocusPill'))}${busy ? ` ${palette.running(t('tui.status.busy'))}` : ''}${approvalBadge ? ` ${approvalBadge}` : ''}${stuckBadge ? ` ${stuckBadge}` : ''}${inboxBadge ? ` ${inboxBadge}` : ''}${bgBadge ? ` ${bgBadge}` : ''}`
      : [copyBadge, approvalBadge, stuckBadge, inboxBadge, bgBadge, taskCountBadge]
          .filter(Boolean)
          .join(palette.subtle(' · ')) || undefined;

    return {
      leftSegments,
      ...(rightBadge ? { rightBadge } : {}),
    };
  }

  render(width: number, hints: StatusLineRenderHints = {}): string[] {
    const safeWidth = Math.max(1, width);
    const padX = safeWidth >= 16 ? 1 : 0;
    const innerWidth = Math.max(1, safeWidth - padX * 2);
    const { leftSegments, rightBadge } = this.buildSegments(hints);

    let cleanRight = rightBadge ? sanitizeTerminalLine(rightBadge) : '';
    let rightWidth = visibleWidth(cleanRight);
    // Keep right badge only when at least 26 columns remain for core shortcuts.
    // When a transient status notice is active and the full right badge would overflow,
    // fall back to a cleanly clipped notice pill so the transient feedback stays visible.
    const maxRightBudget = innerWidth - 28;
    if (this.state.copyNotice && rightWidth > maxRightBudget && maxRightBudget >= 10) {
      const clippedNotice = truncateToWidth(
        sanitizeTerminalLine(this.state.copyNotice),
        Math.max(6, maxRightBudget - 2),
        '…',
        false,
      );
      cleanRight = palette.emeraldPill(` ${clippedNotice} `);
      rightWidth = visibleWidth(cleanRight);
    }
    const showRight = Boolean(cleanRight) && innerWidth - rightWidth - 2 >= 26;
    const leftBudget = showRight ? innerWidth - rightWidth - 2 : innerWidth;

    const fitted = fitPrioritySegments(leftSegments, leftBudget, '  ');
    const leftVis = visibleWidth(fitted.text);

    let line: string;
    if (showRight) {
      const gap = Math.max(1, innerWidth - leftVis - rightWidth);
      line = `${' '.repeat(padX)}${fitted.text}${' '.repeat(gap)}${cleanRight}${' '.repeat(padX)}`;
    } else {
      const trailing = Math.max(0, innerWidth - leftVis);
      line = `${' '.repeat(padX)}${fitted.text}${' '.repeat(trailing)}${' '.repeat(padX)}`;
    }

    const finalLine =
      visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, '…', false) : line;
    return [finalLine];
  }
}

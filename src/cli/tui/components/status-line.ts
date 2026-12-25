import { truncateToWidth, visibleWidth, type Component } from '@mariozechner/pi-tui';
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
  readonly hasActiveTask: boolean;
  readonly openTaskCount: number;
  readonly totalTaskCount: number;
  readonly busy: boolean;
  readonly backgroundRunningCount?: number;
  readonly pendingApprovalCount?: number;
  readonly suspectedStuckCount?: number;
  readonly pendingHandoffCount?: number;
  readonly pendingHandoffHasAlert?: boolean;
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
      hasActiveTask,
      openTaskCount,
      totalTaskCount,
      busy,
      backgroundRunningCount = 0,
      pendingApprovalCount = 0,
      suspectedStuckCount = 0,
      pendingHandoffCount = 0,
      pendingHandoffHasAlert = false,
      copyNotice,
    } = this.state;
    const narrowFolded = Boolean(hints.narrowFolded);
    const splitActive = hints.splitActive ?? (sidebarEnabled && !narrowFolded);

    const toggleSegment: StatusSegment = narrowFolded
      ? {
          id: 'sidebar_toggle',
          priority: 0,
          full: primaryKeyHint('Ctrl+T', 'tasks(narrow)'),
          compact: primaryKeyHint('^T', 'narrow'),
        }
      : sidebarEnabled
        ? {
            id: 'sidebar_toggle',
            priority: 0,
            full: primaryKeyHint('Ctrl+T', 'hide tasks'),
            compact: primaryKeyHint('^T', 'hide'),
          }
        : {
            id: 'sidebar_toggle',
            priority: 0,
            full: primaryKeyHint('Ctrl+T', 'show tasks'),
            compact: primaryKeyHint('^T', 'tasks'),
          };

    const focusSegment: StatusSegment = sidebarFocused
      ? {
          id: 'sidebar_focus',
          priority: 1,
          full: `${palette.task('↑↓/Enter')} ${palette.ink('switch')} ${palette.subtle('·')} ${palette.muted('p')} ${palette.subtle('pause')} ${palette.subtle('·')} ${palette.muted('x')} ${palette.subtle('abort')} ${palette.subtle('·')} ${palette.muted('u')} ${palette.subtle('clear')} ${palette.subtle('·')} ${palette.muted('Esc')} ${palette.subtle('editor')}`,
          compact: `${palette.task('↑↓/↵')} ${palette.ink('switch')} ${palette.subtle('· x abort · Esc')}`,
        }
      : splitActive
        ? {
            id: 'sidebar_focus',
            priority: 1,
            full: primaryKeyHint('Ctrl+R', 'focus tasks'),
            compact: primaryKeyHint('^R', 'focus'),
          }
        : {
            id: 'sidebar_focus',
            priority: 1,
            full: primaryKeyHint('Ctrl+R', 'switch task'),
            compact: primaryKeyHint('^R', 'switch'),
          };

    const leftSegments: StatusSegment[] = [
      toggleSegment,
      focusSegment,
      ...(pendingHandoffCount > 0
        ? [
            {
              id: 'inbox',
              priority: 1,
              full: primaryKeyHint('Ctrl+N', `inbox(${pendingHandoffCount})`),
              compact: primaryKeyHint('^N', `in:${pendingHandoffCount}`),
            },
          ]
        : []),
      ...(hasActiveTask
        ? [
            {
              id: 'return_main',
              priority: 1,
              full: primaryKeyHint('Ctrl+X', 'main'),
              compact: primaryKeyHint('^X', 'main'),
            },
          ]
        : []),
      {
        id: 'mode',
        priority: 2,
        full: keyHint('Ctrl+K', 'mode'),
        compact: keyHint('^K', 'mode'),
      },
      {
        id: 'board',
        priority: 3,
        full: keyHint('Ctrl+B', 'board'),
        compact: keyHint('^B', 'board'),
      },
      {
        id: 'agent',
        priority: 4,
        full: keyHint('Ctrl+G', 'agent'),
        compact: keyHint('^G', 'agent'),
      },
      {
        id: 'model',
        priority: 5,
        full: keyHint('Ctrl+L', 'model'),
        compact: keyHint('^L', 'model'),
      },
      {
        id: 'expand',
        priority: 6,
        full: keyHint('Ctrl+O', 'expand'),
        compact: keyHint('^O', 'exp'),
      },
      {
        id: 'preset',
        priority: 8,
        full: keyHint('Shift+Tab', 'preset'),
        compact: keyHint('S-Tab', 'preset'),
      },
      ...(hasActiveTask
        ? [
            {
              id: 'plan',
              priority: 7,
              full: keyHint('Ctrl+P', 'plan'),
              compact: keyHint('^P', 'plan'),
            },
          ]
        : []),
    ];

    const bgBadge =
      backgroundRunningCount > 0 ? palette.running(`bg ${backgroundRunningCount}`) : '';
    const approvalBadge =
      pendingApprovalCount > 0 ? palette.bold(palette.stuck(`▲ ${pendingApprovalCount} approval`)) : '';
    const stuckBadge =
      suspectedStuckCount > 0
        ? palette.bold(palette.stuck(`⚠ ${suspectedStuckCount} stuck?`))
        : '';
    const inboxBadge =
      pendingHandoffCount > 0
        ? pendingHandoffHasAlert
          ? palette.bold(palette.stuck(`✦ ${pendingHandoffCount} ready!`))
          : palette.bold(palette.task(`✦ ${pendingHandoffCount} ready`))
        : '';
    const taskCountBadge =
      totalTaskCount > 0 ? palette.subtle(`tasks ${openTaskCount}/${totalTaskCount}`) : '';
    const copyBadge = copyNotice ? palette.emeraldPill(` ${copyNotice} `) : '';

    const rightBadge = sidebarFocused
      ? `${copyBadge ? `${copyBadge} ` : ''}${palette.amberPill(' TASKS FOCUS ')}${busy ? ` ${palette.running('busy')}` : ''}${approvalBadge ? ` ${approvalBadge}` : ''}${stuckBadge ? ` ${stuckBadge}` : ''}${inboxBadge ? ` ${inboxBadge}` : ''}${bgBadge ? ` ${bgBadge}` : ''}`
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

    const cleanRight = rightBadge ? sanitizeTerminalLine(rightBadge) : '';
    const rightWidth = visibleWidth(cleanRight);
    // Keep right badge only when at least 26 columns remain for core shortcuts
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

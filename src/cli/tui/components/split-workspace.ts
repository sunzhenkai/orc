import { Container, visibleWidth, type Component } from '@mariozechner/pi-tui';
import { t } from '../../../i18n/index.js';
import { fitWidth, palette } from '../theme.js';
import type { StatusLineComponent } from './status-line.js';
import type { TaskSidebarComponent } from './task-sidebar.js';

export const MIN_SPLIT_WIDTH = 96;
export const LAUNCH_DECK_THREE_COL_WIDTH = 96;
export const SIDEBAR_MIN_WIDTH = 28;
export const SIDEBAR_MAX_WIDTH = 52;
export const SIDEBAR_WIDTH_RATIO = 0.3;
const SEGMENT_RESET = '\x1b[0m';

export interface SplitLayoutGeometry {
  readonly splitActive: boolean;
  readonly mainWidth: number;
  readonly sidebarWidth: number;
  readonly gapWidth: number;
}

/**
 * Computes responsive split widths for main column + right Task Sidebar.
 * - Below `MIN_SPLIT_WIDTH` (96 cols), sidebar auto-folds so main conversation stays readable.
 * - Targets 30% of terminal width clamped to [28, 52] cols so task titles and detail hints stay legible.
 * - From 125 cols onward (`96 + 1 + 28`), caps sidebar width so `mainWidth` stays >= 96 cols,
 *   preserving the 3-column LaunchDeck layout (e.g. at 130 cols: sidebarWidth=33, gap=1, mainWidth=96;
 *   at 140 cols: sidebarWidth=42, gap=1, mainWidth=97).
 */
export function computeSplitWidths(
  totalWidth: number,
  sidebarEnabled: boolean,
): SplitLayoutGeometry {
  const safeTotal = Math.max(1, Math.floor(totalWidth));
  if (!sidebarEnabled || safeTotal < MIN_SPLIT_WIDTH) {
    return {
      splitActive: false,
      mainWidth: safeTotal,
      sidebarWidth: 0,
      gapWidth: 0,
    };
  }
  const gapWidth = 1;
  const idealSidebarWidth = Math.min(
    SIDEBAR_MAX_WIDTH,
    Math.max(SIDEBAR_MIN_WIDTH, Math.floor(safeTotal * SIDEBAR_WIDTH_RATIO)),
  );
  const maxSidebarForThreeCol = safeTotal - gapWidth - LAUNCH_DECK_THREE_COL_WIDTH;
  const sidebarWidth =
    maxSidebarForThreeCol >= SIDEBAR_MIN_WIDTH
      ? Math.min(idealSidebarWidth, maxSidebarForThreeCol)
      : idealSidebarWidth;
  const mainWidth = Math.max(40, safeTotal - sidebarWidth - gapWidth);
  return {
    splitActive: true,
    mainWidth,
    sidebarWidth,
    gapWidth,
  };
}

function renderFeedScrollBanner(width: number, linesBelow: number): string {
  const safeWidth = Math.max(1, width);
  const full = `${palette.bold(palette.task(t('tui.split.moreBelowFull', { count: linesBelow })))} ${palette.subtle(t('tui.split.moreBelowHintFull'))}`;
  if (visibleWidth(full) + 2 <= safeWidth) {
    return fitWidth(` ${full}`, safeWidth);
  }
  const compact = `${palette.bold(palette.task(t('tui.split.moreBelowFull', { count: linesBelow })))} ${palette.subtle(t('tui.split.moreBelowHintCompact'))}`;
  if (visibleWidth(compact) + 2 <= safeWidth) {
    return fitWidth(` ${compact}`, safeWidth);
  }
  return fitWidth(palette.bold(palette.task(t('tui.split.moreBelowMini', { count: linesBelow }))), safeWidth);
}

interface HeightBudgetedComponent extends Component {
  renderWithinHeight(width: number, maxHeight: number): string[];
}

function isHeightBudgetedComponent(child: Component): child is HeightBudgetedComponent {
  return (
    'renderWithinHeight' in child &&
    typeof (child as { renderWithinHeight?: unknown }).renderWithinHeight === 'function'
  );
}

/**
 * Fixed-viewport TUI workspace layout orchestrating:
 * - Left column split into an independently scrollable top feed pane (`LaunchDeck + Feed`)
 *   and a bottom-anchored dock (`MissionStrip + ComposerDock`), keeping total rendered rows
 *   strictly equal to terminal height (`termRows`).
 * - Right full-height Task Sidebar (`TaskSidebarComponent`), permanently pinned to visible
 *   viewport rows (`0..availBodyRows-1`) so scrolling the main conversation never scrolls
 *   the Task panel, while `CURSOR_MARKER` in the left editor retains exact 0-offset columns.
 * - Bottom full-width adaptive Statusline (`StatusLineComponent`).
 */
export class SplitWorkspaceComponent implements Component {
  readonly topColumn: Container;
  readonly bottomColumn: Container;
  private readonly bottomChildrenList: readonly Component[];
  private sidebarEnabled: boolean;
  private scrollOffset = 0;
  private lastTopLinesCount = 0;
  private lastMaxScrollOffset = 0;
  private lastFeedViewportRows = 1;
  private lastViewportStart = 0;
  private lastRenderWidth = 0;
  private lastRenderRows = 0;

  constructor(
    topChildren: readonly Component[],
    bottomChildren: readonly Component[],
    readonly sidebar: TaskSidebarComponent,
    readonly statusLine: StatusLineComponent,
    private readonly getTermRows: () => number,
    initialSidebarEnabled = true,
  ) {
    this.topColumn = new Container();
    for (const child of topChildren) {
      this.topColumn.addChild(child);
    }
    this.bottomColumn = new Container();
    this.bottomChildrenList = [...bottomChildren];
    for (const child of bottomChildren) {
      this.bottomColumn.addChild(child);
    }
    this.sidebarEnabled = initialSidebarEnabled;
  }

  isSidebarEnabled(): boolean {
    return this.sidebarEnabled;
  }

  setSidebarEnabled(enabled: boolean): void {
    if (this.sidebarEnabled !== enabled) {
      this.sidebarEnabled = enabled;
      this.lastTopLinesCount = 0;
    }
  }

  getLastViewportStart(): number {
    return this.lastViewportStart;
  }

  hasScrolledAboveTop(): boolean {
    return this.lastViewportStart > 0;
  }

  getScrollOffset(): number {
    return this.scrollOffset;
  }

  getMaxScrollOffset(): number {
    return this.lastMaxScrollOffset;
  }

  getFeedViewportRows(): number {
    return this.lastFeedViewportRows;
  }

  isScrolledUp(): boolean {
    return this.scrollOffset > 0;
  }

  scrollUp(lines: number): boolean {
    const step = Math.max(0, Math.floor(lines));
    if (step === 0 || this.lastMaxScrollOffset <= 0) return false;
    const next = Math.min(this.lastMaxScrollOffset, this.scrollOffset + step);
    if (next === this.scrollOffset) return false;
    this.scrollOffset = next;
    return true;
  }

  scrollDown(lines: number): boolean {
    const step = Math.max(0, Math.floor(lines));
    if (step === 0 || this.scrollOffset <= 0) return false;
    const next = Math.max(0, this.scrollOffset - step);
    if (next === this.scrollOffset) return false;
    this.scrollOffset = next;
    return true;
  }

  scrollToBottom(): boolean {
    if (this.scrollOffset === 0) return false;
    this.scrollOffset = 0;
    return true;
  }

  scrollToTop(): boolean {
    if (this.lastMaxScrollOffset <= 0 || this.scrollOffset === this.lastMaxScrollOffset) {
      return false;
    }
    this.scrollOffset = this.lastMaxScrollOffset;
    return true;
  }

  resetScrollFloor(): void {
    this.scrollOffset = 0;
    this.lastTopLinesCount = 0;
    this.lastMaxScrollOffset = 0;
    this.lastViewportStart = 0;
  }

  isSplitActiveForWidth(width: number): boolean {
    return computeSplitWidths(width, this.sidebarEnabled).splitActive;
  }

  invalidate(): void {
    this.topColumn.invalidate();
    this.bottomColumn.invalidate();
    this.sidebar.invalidate();
    this.statusLine.invalidate();
  }

  private renderMainColumn(width: number, availBodyRows: number, geometryChanged: boolean): string[] {
    const renderedByIndex: (string[] | undefined)[] = new Array(this.bottomChildrenList.length);
    const budgetedIndices: number[] = [];
    let fixedBottomHeight = 0;

    for (let i = 0; i < this.bottomChildrenList.length; i += 1) {
      const child = this.bottomChildrenList[i]!;
      if (isHeightBudgetedComponent(child)) {
        budgetedIndices.push(i);
      } else {
        const lines = child.render(width);
        renderedByIndex[i] = lines;
        fixedBottomHeight += lines.length;
      }
    }

    if (budgetedIndices.length > 0) {
      const minFeedRows = availBodyRows >= 14 ? 3 : availBodyRows >= 10 ? 2 : 0;
      const maxSafeBudget = Math.max(1, availBodyRows - fixedBottomHeight);
      let remainingBudget = Math.min(
        maxSafeBudget,
        Math.max(6, availBodyRows - fixedBottomHeight - minFeedRows),
      );
      for (let b = 0; b < budgetedIndices.length; b += 1) {
        const idx = budgetedIndices[b]!;
        const child = this.bottomChildrenList[idx]! as HeightBudgetedComponent;
        const remainingCount = budgetedIndices.length - b;
        const childBudget = Math.max(1, Math.floor(remainingBudget / remainingCount));
        const lines = child.renderWithinHeight(width, childBudget);
        renderedByIndex[idx] = lines;
        remainingBudget = Math.max(0, remainingBudget - lines.length);
      }
    }

    const bottomLines: string[] = [];
    for (let i = 0; i < renderedByIndex.length; i += 1) {
      const lines = renderedByIndex[i];
      if (lines && lines.length > 0) {
        bottomLines.push(...lines);
      }
    }

    const effectiveBottom =
      bottomLines.length > availBodyRows
        ? bottomLines.slice(bottomLines.length - availBodyRows)
        : bottomLines;
    const feedViewportRows = Math.max(0, availBodyRows - effectiveBottom.length);
    this.lastFeedViewportRows = Math.max(1, feedViewportRows);

    const topLines = this.topColumn.render(width);

    // Keep the user's visible reading window anchored when new output streams in while scrolled up
    if (
      !geometryChanged &&
      this.scrollOffset > 0 &&
      this.lastTopLinesCount > 0 &&
      topLines.length > this.lastTopLinesCount
    ) {
      this.scrollOffset += topLines.length - this.lastTopLinesCount;
    }
    this.lastTopLinesCount = topLines.length;

    if (feedViewportRows === 0) {
      this.scrollOffset = 0;
      this.lastMaxScrollOffset = 0;
      this.lastViewportStart = topLines.length;
      return effectiveBottom;
    }

    if (topLines.length <= feedViewportRows) {
      this.scrollOffset = 0;
      this.lastMaxScrollOffset = 0;
      this.lastViewportStart = 0;
      const padRows = feedViewportRows - topLines.length;
      if (padRows === 0) {
        return [...topLines, ...effectiveBottom];
      }
      return [...topLines, ...Array<string>(padRows).fill(''), ...effectiveBottom];
    }

    const canShowBanner = feedViewportRows >= 2;
    const scrolledContentRows = canShowBanner ? feedViewportRows - 1 : feedViewportRows;
    const maxScroll = Math.max(0, topLines.length - scrolledContentRows);
    this.lastMaxScrollOffset = maxScroll;
    if (this.scrollOffset > maxScroll) {
      this.scrollOffset = maxScroll;
    }

    const showBanner = this.scrollOffset > 0 && canShowBanner;
    const contentRows = showBanner ? feedViewportRows - 1 : feedViewportRows;
    const windowEnd = Math.max(contentRows, topLines.length - this.scrollOffset);
    const windowStart = Math.max(0, windowEnd - contentRows);
    this.lastViewportStart = windowStart;

    const visibleTop = topLines.slice(windowStart, windowStart + contentRows);
    while (visibleTop.length < contentRows) {
      visibleTop.push('');
    }
    if (showBanner) {
      visibleTop.push(renderFeedScrollBanner(width, this.scrollOffset));
    }
    return [...visibleTop, ...effectiveBottom];
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const termRows = Math.max(10, Math.floor(this.getTermRows() || 24));
    const geometryChanged =
      (this.lastRenderWidth !== 0 && this.lastRenderWidth !== safeWidth) ||
      (this.lastRenderRows !== 0 && this.lastRenderRows !== termRows);
    this.lastRenderWidth = safeWidth;
    this.lastRenderRows = termRows;

    const geom = computeSplitWidths(safeWidth, this.sidebarEnabled);
    const statusLines = this.statusLine.render(safeWidth, {
      splitActive: geom.splitActive,
      narrowFolded: this.sidebarEnabled && !geom.splitActive,
    });
    const availBodyRows = Math.max(6, termRows - statusLines.length);

    if (!geom.splitActive) {
      const mainLines = this.renderMainColumn(safeWidth, availBodyRows, geometryChanged);
      return [...mainLines, ...statusLines];
    }

    const mainLines = this.renderMainColumn(geom.mainWidth, availBodyRows, geometryChanged);
    const sideLines = this.sidebar.render(geom.sidebarWidth, availBodyRows);

    const out: string[] = [];
    const gap = ' '.repeat(geom.gapWidth);

    for (let i = 0; i < availBodyRows; i += 1) {
      const leftRaw = i < mainLines.length ? mainLines[i]! : '';
      const rightRaw = i < sideLines.length ? sideLines[i]! : '';
      const fittedLeft = fitWidth(leftRaw, geom.mainWidth);
      const fittedRight = fitWidth(rightRaw, geom.sidebarWidth);
      const merged = `${fittedLeft}${SEGMENT_RESET}${gap}${fittedRight}`;
      out.push(visibleWidth(merged) <= safeWidth ? merged : fitWidth(merged, safeWidth));
    }

    out.push(...statusLines);
    return out;
  }
}

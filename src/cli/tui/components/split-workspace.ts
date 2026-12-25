import { Container, visibleWidth, type Component } from '@mariozechner/pi-tui';
import { fitWidth } from '../theme.js';
import type { StatusLineComponent } from './status-line.js';
import type { TaskSidebarComponent } from './task-sidebar.js';

export const MIN_SPLIT_WIDTH = 96;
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
 * - At 130 cols: sidebarWidth=32, gap=1, mainWidth=97 (>= 96, keeping LaunchDeck 3-column layout).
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
  const sidebarWidth = Math.min(36, Math.max(24, Math.floor(safeTotal * 0.25)));
  const mainWidth = Math.max(40, safeTotal - sidebarWidth - gapWidth);
  return {
    splitActive: true,
    mainWidth,
    sidebarWidth,
    gapWidth,
  };
}

/**
 * Full-viewport TUI workspace layout orchestrating:
 * - Left column split into top flow (`LaunchDeck + Feed`) and bottom-anchored dock
 *   (`MissionStrip + ComposerDock`), padded to fill the terminal height so the composer
 *   always rests at the bottom right above the Statusline.
 * - Right full-height Task Sidebar (`TaskSidebarComponent`), composited ONLY onto the
 *   visible viewport rows (`availBodyRows`) so scrollback history stays clean and
 *   `CURSOR_MARKER` in the left editor retains exact 0-offset column coordinates.
 * - Bottom full-width adaptive Statusline (`StatusLineComponent`).
 */
export class SplitWorkspaceComponent implements Component {
  readonly topColumn: Container;
  readonly bottomColumn: Container;
  private sidebarEnabled: boolean;
  private highWaterBodyLines = 0;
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
      this.resetScrollFloor();
    }
  }

  getLastViewportStart(): number {
    return this.lastViewportStart;
  }

  hasScrolledAboveTop(): boolean {
    return this.lastViewportStart > 0;
  }

  resetScrollFloor(): void {
    this.highWaterBodyLines = 0;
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

  private renderMainColumn(width: number, availBodyRows: number): string[] {
    const topLines = this.topColumn.render(width);
    const bottomLines = this.bottomColumn.render(width);
    const naturalBodyLines = topLines.length + bottomLines.length;
    const prevViewportStart = Math.max(0, this.highWaterBodyLines - availBodyRows);

    // Keep total body height monotonic across minor shrinks (e.g. autocomplete closing,
    // liveness note clearing, composer line deletion) so viewportStart never drops below
    // pi-tui's previousViewportTop and triggers fullRender(true) (\x1b[3J). Release the
    // floor if topLines shrank completely above the prior viewport (bulk collapse/clear).
    if (naturalBodyLines < this.highWaterBodyLines && topLines.length <= prevViewportStart) {
      this.highWaterBodyLines = naturalBodyLines;
    }
    const targetBodyRows = Math.max(availBodyRows, this.highWaterBodyLines, naturalBodyLines);
    this.highWaterBodyLines = targetBodyRows;

    const padRows = Math.max(0, targetBodyRows - naturalBodyLines);
    if (padRows === 0) {
      return [...topLines, ...bottomLines];
    }
    return [...topLines, ...Array<string>(padRows).fill(''), ...bottomLines];
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const termRows = Math.max(10, Math.floor(this.getTermRows() || 24));
    if (
      (this.lastRenderWidth !== 0 && this.lastRenderWidth !== safeWidth) ||
      (this.lastRenderRows !== 0 && this.lastRenderRows !== termRows)
    ) {
      this.resetScrollFloor();
    }
    this.lastRenderWidth = safeWidth;
    this.lastRenderRows = termRows;

    const geom = computeSplitWidths(safeWidth, this.sidebarEnabled);
    const statusLines = this.statusLine.render(safeWidth, {
      splitActive: geom.splitActive,
      narrowFolded: this.sidebarEnabled && !geom.splitActive,
    });
    const availBodyRows = Math.max(6, termRows - statusLines.length);

    if (!geom.splitActive) {
      const mainLines = this.renderMainColumn(safeWidth, availBodyRows);
      this.lastViewportStart = Math.max(0, mainLines.length - availBodyRows);
      return [...mainLines, ...statusLines];
    }

    const mainLines = this.renderMainColumn(geom.mainWidth, availBodyRows);
    const sideLines = this.sidebar.render(geom.sidebarWidth, availBodyRows);

    const totalBodyLines = Math.max(mainLines.length, sideLines.length);
    const viewportStart = Math.max(0, totalBodyLines - availBodyRows);
    this.lastViewportStart = viewportStart;
    const sideAnchorStart = Math.max(viewportStart, totalBodyLines - sideLines.length);

    const out: string[] = [];
    const gap = ' '.repeat(geom.gapWidth);

    for (let i = 0; i < totalBodyLines; i += 1) {
      const leftRaw = i < mainLines.length ? mainLines[i]! : '';
      if (i < viewportStart) {
        // Already scrolled above visible viewport: keep clean without repeating sidebar
        out.push(leftRaw);
        continue;
      }

      const sideIdx = i - sideAnchorStart;
      const rightRaw = sideIdx >= 0 && sideIdx < sideLines.length ? sideLines[sideIdx]! : '';
      const fittedLeft = fitWidth(leftRaw, geom.mainWidth);
      const fittedRight = fitWidth(rightRaw, geom.sidebarWidth);
      const merged = `${fittedLeft}${SEGMENT_RESET}${gap}${fittedRight}`;
      out.push(visibleWidth(merged) <= safeWidth ? merged : fitWidth(merged, safeWidth));
    }

    out.push(...statusLines);
    return out;
  }
}

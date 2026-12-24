import { Container, visibleWidth, type Component } from '@mariozechner/pi-tui';
import { fitWidth } from '../theme.js';
import type { StatusLineComponent } from './status-line.js';
import type { TaskSidebarComponent } from './task-sidebar.js';

export const MIN_SPLIT_WIDTH = 96;
const MIN_SIDEBAR_HEIGHT = 10;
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
 * Root TUI workspace layout orchestrating:
 * - Left column (`mainColumn`: LaunchDeck + Feed + MissionStrip + ComposerDock)
 * - Right viewport-pinned Task Sidebar (`TaskSidebarComponent`), composited ONLY onto the
 *   visible viewport rows so scrollback history stays clean and `CURSOR_MARKER` in the left
 *   editor retains exact 0-offset column coordinates.
 * - Bottom full-width adaptive Statusline (`StatusLineComponent`).
 */
export class SplitWorkspaceComponent implements Component {
  readonly mainColumn: Container;
  private sidebarEnabled: boolean;

  constructor(
    mainChildren: readonly Component[],
    readonly sidebar: TaskSidebarComponent,
    readonly statusLine: StatusLineComponent,
    private readonly getTermRows: () => number,
    initialSidebarEnabled = true,
  ) {
    this.mainColumn = new Container();
    for (const child of mainChildren) {
      this.mainColumn.addChild(child);
    }
    this.sidebarEnabled = initialSidebarEnabled;
  }

  isSidebarEnabled(): boolean {
    return this.sidebarEnabled;
  }

  setSidebarEnabled(enabled: boolean): void {
    this.sidebarEnabled = enabled;
  }

  isSplitActiveForWidth(width: number): boolean {
    return computeSplitWidths(width, this.sidebarEnabled).splitActive;
  }

  invalidate(): void {
    this.mainColumn.invalidate();
    this.sidebar.invalidate();
    this.statusLine.invalidate();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const termRows = Math.max(10, Math.floor(this.getTermRows() || 24));
    const geom = computeSplitWidths(safeWidth, this.sidebarEnabled);
    const statusLines = this.statusLine.render(safeWidth, {
      splitActive: geom.splitActive,
      narrowFolded: this.sidebarEnabled && !geom.splitActive,
    });

    if (!geom.splitActive) {
      const mainLines = this.mainColumn.render(safeWidth);
      return [...mainLines, ...statusLines];
    }

    const availBodyRows = Math.max(6, termRows - statusLines.length);
    const mainLines = this.mainColumn.render(geom.mainWidth);
    const targetSidebarHeight = Math.min(
      availBodyRows,
      Math.max(mainLines.length, Math.min(MIN_SIDEBAR_HEIGHT, availBodyRows)),
    );
    const sideLines = this.sidebar.render(geom.sidebarWidth, targetSidebarHeight);

    const totalBodyLines = Math.max(mainLines.length, sideLines.length);
    const viewportStart = Math.max(0, totalBodyLines - availBodyRows);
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

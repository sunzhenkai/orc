import { CURSOR_MARKER, visibleWidth } from '@mariozechner/pi-tui';
import type { SplitLayoutGeometry } from './components/split-workspace.js';
import {
  extractAnsiAt,
  isTerminalImageLine,
  SgrStateTracker,
  type CapturedTuiFrame,
  type OverlayFrameRect,
} from './layout-safety.js';
import { palette } from './theme.js';

export type SelectionPaneId = 'main' | 'sidebar' | 'status' | 'overlay';

export interface SelectionPoint {
  readonly col: number; // 0-based visual column
  readonly row: number; // 0-based viewport row
}

export interface SelectionPaneRect {
  readonly id: SelectionPaneId;
  /** Outer hit-test region (inclusive 0-based viewport coordinates). */
  readonly hitMinCol: number;
  readonly hitMaxCol: number;
  readonly hitMinRow: number;
  readonly hitMaxRow: number;
  /** Inner selectable content region (inclusive 0-based viewport coordinates). */
  readonly minCol: number;
  readonly maxCol: number;
  readonly minRow: number;
  readonly maxRow: number;
}

export interface NormalizedSelection {
  readonly pane: SelectionPaneRect;
  readonly start: SelectionPoint;
  readonly end: SelectionPoint;
}

export interface PressResult {
  readonly changed: boolean;
  readonly paneId?: SelectionPaneId;
}

export interface DragResult {
  readonly changed: boolean;
  readonly startedDragging: boolean;
}

export interface ReleaseResult {
  readonly kind: 'none' | 'click' | 'selection';
  readonly paneId?: SelectionPaneId;
  readonly text?: string;
  readonly changed: boolean;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

interface VisualCell {
  readonly col: number;
  readonly width: number;
  readonly text: string;
}

function collectVisibleCells(line: string, minCol: number, maxCol: number): VisualCell[] {
  if (!line || minCol > maxCol || isTerminalImageLine(line)) return [];
  const cells: VisualCell[] = [];
  let col = 0;
  let i = 0;
  while (i < line.length && col <= maxCol) {
    const ansi = extractAnsiAt(line, i);
    if (ansi) {
      i += ansi.length;
      continue;
    }
    let textEnd = i;
    while (textEnd < line.length && line[textEnd] !== '\x1b') {
      textEnd += 1;
    }
    for (const { segment } of segmenter.segment(line.slice(i, textEnd))) {
      const w = visibleWidth(segment);
      if (w === 0) {
        if (cells.length > 0 && col > minCol) {
          const prev = cells[cells.length - 1]!;
          cells[cells.length - 1] = { col: prev.col, width: prev.width, text: prev.text + segment };
        }
        continue;
      }
      if (col + w > minCol && col <= maxCol) {
        cells.push({ col, width: w, text: segment });
      }
      col += w;
      if (col > maxCol) break;
    }
    i = textEnd;
  }
  return cells;
}

function charAtColumn(line: string, targetCol: number): string | undefined {
  const cells = collectVisibleCells(line, targetCol, targetCol);
  return cells[0]?.text;
}

function isBoxTopLeft(ch: string | undefined): boolean {
  return ch === '╭' || ch === '┌';
}

function isBoxTopRight(ch: string | undefined): boolean {
  return ch === '╮' || ch === '┐';
}

function isBoxBottomLeft(ch: string | undefined): boolean {
  return ch === '╰' || ch === '└';
}

function isBoxBottomRight(ch: string | undefined): boolean {
  return ch === '╯' || ch === '┘';
}

/**
 * Detects `renderPanel`-style rounded/rectangular borders around a pane or overlay so
 * multi-line drag selection cleanly excludes `╭─╮`, `│`, `╰─╯`, and uniform 1-column panel padding.
 */
export function detectPanelInnerBounds(
  lines: readonly string[],
  outer: {
    readonly minCol: number;
    readonly maxCol: number;
    readonly minRow: number;
    readonly maxRow: number;
  },
): {
  readonly minCol: number;
  readonly maxCol: number;
  readonly minRow: number;
  readonly maxRow: number;
} {
  const width = outer.maxCol - outer.minCol + 1;
  const height = outer.maxRow - outer.minRow + 1;
  if (width < 4 || height < 3) return outer;

  const topLine = lines[outer.minRow];
  const bottomLine = lines[outer.maxRow];
  if (topLine === undefined || bottomLine === undefined) return outer;

  if (
    !isBoxTopLeft(charAtColumn(topLine, outer.minCol)) ||
    !isBoxTopRight(charAtColumn(topLine, outer.maxCol)) ||
    !isBoxBottomLeft(charAtColumn(bottomLine, outer.minCol)) ||
    !isBoxBottomRight(charAtColumn(bottomLine, outer.maxCol))
  ) {
    return outer;
  }

  for (let r = outer.minRow + 1; r <= outer.maxRow - 1; r += 1) {
    const rowLine = lines[r];
    if (rowLine === undefined) return outer;
    if (
      charAtColumn(rowLine, outer.minCol) !== '│' ||
      charAtColumn(rowLine, outer.maxCol) !== '│'
    ) {
      return outer;
    }
  }

  const minRow = outer.minRow + 1;
  const maxRow = outer.maxRow - 1;
  let minCol = outer.minCol + 1;
  let maxCol = outer.maxCol - 1;

  // Strip symmetric 1-column interior padding when every content row leaves blank margin cells.
  if (maxCol - minCol >= 2) {
    let uniformPad = true;
    let hasInnerContent = false;
    for (let r = minRow; r <= maxRow; r += 1) {
      const rowLine = lines[r]!;
      const leftPad = charAtColumn(rowLine, minCol);
      const rightPad = charAtColumn(rowLine, maxCol);
      if ((leftPad !== undefined && leftPad !== ' ') || (rightPad !== undefined && rightPad !== ' ')) {
        uniformPad = false;
        break;
      }
      if (!hasInnerContent) {
        const innerCells = collectVisibleCells(rowLine, minCol + 1, maxCol - 1);
        if (innerCells.some((c) => c.text.trim().length > 0)) {
          hasInnerContent = true;
        }
      }
    }
    if (uniformPad && hasInnerContent) {
      minCol += 1;
      maxCol -= 1;
    }
  }

  return { minCol, maxCol, minRow, maxRow };
}

/**
 * Builds non-overlapping selectable pane regions for the current rendered frame.
 * Guarantees left/right split panes and modal overlays cannot bleed into one another during drags.
 */
export function computeSelectionPanes(
  frame: CapturedTuiFrame,
  split: SplitLayoutGeometry,
  statusHeight = 1,
): readonly SelectionPaneRect[] {
  const maxCol = Math.max(0, frame.termWidth - 1);
  const maxRow = Math.max(0, Math.min(frame.termHeight, Math.max(1, frame.lines.length)) - 1);

  if (frame.overlayRect) {
    const rect: OverlayFrameRect = frame.overlayRect;
    const outer = {
      minCol: Math.max(0, Math.min(maxCol, rect.col)),
      maxCol: Math.max(0, Math.min(maxCol, rect.col + rect.width - 1)),
      minRow: Math.max(0, Math.min(maxRow, rect.row)),
      maxRow: Math.max(0, Math.min(maxRow, rect.row + rect.height - 1)),
    };
    const inner = detectPanelInnerBounds(frame.lines, outer);
    return [
      {
        id: 'overlay',
        hitMinCol: outer.minCol,
        hitMaxCol: outer.maxCol,
        hitMinRow: inner.minRow,
        hitMaxRow: inner.maxRow,
        minCol: inner.minCol,
        maxCol: inner.maxCol,
        minRow: inner.minRow,
        maxRow: inner.maxRow,
      },
    ];
  }

  const effectiveStatus = Math.max(0, Math.min(statusHeight, maxRow));
  const bodyMaxRow = Math.max(0, maxRow - effectiveStatus);
  const panes: SelectionPaneRect[] = [];

  if (split.splitActive && split.sidebarWidth > 0) {
    const mainMaxCol = Math.max(0, Math.min(maxCol, split.mainWidth - 1));
    panes.push({
      id: 'main',
      hitMinCol: 0,
      hitMaxCol: mainMaxCol,
      hitMinRow: 0,
      hitMaxRow: bodyMaxRow,
      minCol: 0,
      maxCol: mainMaxCol,
      minRow: 0,
      maxRow: bodyMaxRow,
    });

    const sidebarStart = split.mainWidth + split.gapWidth;
    if (sidebarStart <= maxCol) {
      const sidebarOuter = {
        minCol: sidebarStart,
        maxCol: Math.min(maxCol, sidebarStart + split.sidebarWidth - 1),
        minRow: 0,
        maxRow: bodyMaxRow,
      };
      const sidebarInner = detectPanelInnerBounds(frame.lines, sidebarOuter);
      panes.push({
        id: 'sidebar',
        hitMinCol: sidebarOuter.minCol,
        hitMaxCol: sidebarOuter.maxCol,
        hitMinRow: sidebarInner.minRow,
        hitMaxRow: sidebarInner.maxRow,
        minCol: sidebarInner.minCol,
        maxCol: sidebarInner.maxCol,
        minRow: sidebarInner.minRow,
        maxRow: sidebarInner.maxRow,
      });
    }
  } else {
    panes.push({
      id: 'main',
      hitMinCol: 0,
      hitMaxCol: maxCol,
      hitMinRow: 0,
      hitMaxRow: bodyMaxRow,
      minCol: 0,
      maxCol: maxCol,
      minRow: 0,
      maxRow: bodyMaxRow,
    });
  }

  if (effectiveStatus > 0 && bodyMaxRow < maxRow) {
    panes.push({
      id: 'status',
      hitMinCol: 0,
      hitMaxCol: maxCol,
      hitMinRow: bodyMaxRow + 1,
      hitMaxRow: maxRow,
      minCol: 0,
      maxCol: maxCol,
      minRow: bodyMaxRow + 1,
      maxRow: maxRow,
    });
  }

  return panes;
}

function clampPointToPane(col0: number, row0: number, pane: SelectionPaneRect): SelectionPoint {
  return {
    col: Math.max(pane.minCol, Math.min(pane.maxCol, col0)),
    row: Math.max(pane.minRow, Math.min(pane.maxRow, row0)),
  };
}

function normalizeSelectionRange(
  pane: SelectionPaneRect,
  anchor: SelectionPoint,
  focus: SelectionPoint,
): NormalizedSelection {
  const forward =
    anchor.row < focus.row || (anchor.row === focus.row && anchor.col <= focus.col);
  return forward
    ? { pane, start: anchor, end: focus }
    : { pane, start: focus, end: anchor };
}

/**
 * Extracts plain text for a normalized selection from captured viewport lines.
 * - Strips all ANSI SGR, OSC 8, and `CURSOR_MARKER` sequences.
 * - Preserves wide CJK/emoji graphemes without ever slicing half-characters.
 * - Trims layout right-padding spaces while keeping intentional mid-line spaces intact.
 */
export function extractSelectedText(
  lines: readonly string[],
  selection: NormalizedSelection,
): string {
  const extractedRows: string[] = [];

  for (let row = selection.start.row; row <= selection.end.row; row += 1) {
    const line = lines[row];
    if (!line || isTerminalImageLine(line)) {
      extractedRows.push('');
      continue;
    }

    const rowStartCol = row === selection.start.row ? selection.start.col : selection.pane.minCol;
    const rowEndCol = row === selection.end.row ? selection.end.col : selection.pane.maxCol;

    const paneCells = collectVisibleCells(line, selection.pane.minCol, selection.pane.maxCol);
    let contentEndCol = selection.pane.minCol;
    for (const cell of paneCells) {
      if (cell.text.trim().length > 0) {
        contentEndCol = cell.col + cell.width;
      }
    }

    let rawText = '';
    for (const cell of paneCells) {
      if (cell.col + cell.width > rowStartCol && cell.col <= rowEndCol) {
        rawText += cell.text;
      }
    }

    const reachesContentEnd = row < selection.end.row || rowEndCol >= contentEndCol - 1;
    extractedRows.push(reachesContentEnd ? rawText.trimEnd() : rawText);
  }

  const joined = extractedRows.join('\n');
  if (joined.trim().length === 0) {
    return '';
  }
  return joined;
}

/**
 * Applies selection background/foreground SGR highlighting to inclusive visual columns
 * `[startCol, endCol]` on a single ANSI-styled terminal line.
 * Preserves `CURSOR_MARKER`, OSC 8 hyperlinks, wide CJK/emoji widths, and restores original SGR after the selection.
 */
export function highlightLineColumns(
  line: string,
  startCol: number,
  endCol: number,
): string {
  if (!line || startCol > endCol || isTerminalImageLine(line) || process.env['TERM'] === 'dumb') {
    return line;
  }

  const noColor = Boolean(process.env['NO_COLOR']);
  const highlightOpen = noColor
    ? '\x1b[7m'
    : `${palette.selectionBgCode}${palette.selectionFgCode}`;

  const tracker = new SgrStateTracker();
  let out = '';
  let col = 0;
  let inSelection = false;
  let i = 0;

  while (i < line.length) {
    const ansi = extractAnsiAt(line, i);
    if (ansi) {
      tracker.process(ansi.code);
      if (ansi.code === CURSOR_MARKER) {
        out += ansi.code;
      } else if (!inSelection) {
        out += ansi.code;
      } else if (ansi.code.startsWith('\x1b]8;')) {
        out += ansi.code;
      }
      i += ansi.length;
      continue;
    }

    let textEnd = i;
    while (textEnd < line.length && line[textEnd] !== '\x1b') {
      textEnd += 1;
    }

    for (const { segment } of segmenter.segment(line.slice(i, textEnd))) {
      const w = visibleWidth(segment);
      const selected = w === 0 ? inSelection : col + w > startCol && col <= endCol;
      if (selected && !inSelection) {
        out += `\x1b[0m${highlightOpen}`;
        inSelection = true;
      } else if (!selected && inSelection) {
        out += `\x1b[0m${tracker.getActiveSgrCodes()}`;
        inSelection = false;
      }
      out += segment;
      col += w;
    }

    i = textEnd;
  }

  if (inSelection) {
    out += `\x1b[0m${tracker.getActiveSgrCodes()}`;
  }

  return out;
}

/**
 * Stateful split-pane & overlay text selection manager for the Mission Deck TUI.
 */
export class ScreenSelectionManager {
  private capturedLines: readonly string[] = [];
  private termWidth = 0;
  private termHeight = 0;
  private hadOverlay = false;
  private overlayRect: OverlayFrameRect | undefined;
  private lastSplitActive = false;
  private lastMainWidth = 0;
  private panes: readonly SelectionPaneRect[] = [];
  private pendingPress:
    | {
        readonly pane: SelectionPaneRect;
        readonly anchor: SelectionPoint;
        readonly rawCol0: number;
        readonly rawRow0: number;
      }
    | null = null;
  private dragging = false;
  private focus: SelectionPoint | null = null;
  private committed: NormalizedSelection | null = null;

  captureFrame(frame: CapturedTuiFrame, split: SplitLayoutGeometry, statusHeight = 1): void {
    const hasOverlay = Boolean(frame.overlayRect);
    const geometryChanged =
      (this.termWidth !== 0 && this.termWidth !== frame.termWidth) ||
      (this.termHeight !== 0 && this.termHeight !== frame.termHeight) ||
      this.hadOverlay !== hasOverlay ||
      (!hasOverlay &&
        this.termWidth !== 0 &&
        (this.lastSplitActive !== split.splitActive || this.lastMainWidth !== split.mainWidth));

    this.capturedLines = frame.lines;
    this.termWidth = frame.termWidth;
    this.termHeight = frame.termHeight;
    this.hadOverlay = hasOverlay;
    this.overlayRect = frame.overlayRect;
    if (!hasOverlay) {
      this.lastSplitActive = split.splitActive;
      this.lastMainWidth = split.mainWidth;
    }
    this.panes = computeSelectionPanes(frame, split, statusHeight);

    if (geometryChanged) {
      this.pendingPress = null;
      this.dragging = false;
      this.focus = null;
      this.committed = null;
    }
  }

  getPanes(): readonly SelectionPaneRect[] {
    return this.panes;
  }

  hasOverlayFrame(): boolean {
    return this.hadOverlay;
  }

  getOverlayRect(): OverlayFrameRect | undefined {
    return this.overlayRect;
  }

  getActiveSelection(): NormalizedSelection | null {
    if (this.pendingPress && this.dragging && this.focus) {
      return normalizeSelectionRange(this.pendingPress.pane, this.pendingPress.anchor, this.focus);
    }
    return this.committed;
  }

  hasSelection(): boolean {
    return this.getActiveSelection() !== null;
  }

  isDragging(): boolean {
    return Boolean(this.pendingPress && this.dragging);
  }

  hasCommittedSelection(): boolean {
    return this.committed !== null && !this.dragging;
  }

  getCommittedText(): string | null {
    if (!this.committed) return null;
    const text = extractSelectedText(this.capturedLines, this.committed);
    return text || null;
  }

  clear(): boolean {
    const hadVisual = this.hasSelection();
    this.pendingPress = null;
    this.dragging = false;
    this.focus = null;
    this.committed = null;
    return hadVisual;
  }

  handleLeftPress(col1Based: number, row1Based: number): PressResult {
    const hadVisual = this.hasSelection();
    this.committed = null;
    this.dragging = false;
    this.focus = null;

    const col0 = col1Based - 1;
    const row0 = row1Based - 1;
    const pane = this.panes.find(
      (p) =>
        col0 >= p.hitMinCol &&
        col0 <= p.hitMaxCol &&
        row0 >= p.hitMinRow &&
        row0 <= p.hitMaxRow,
    );
    if (!pane) {
      this.pendingPress = null;
      return { changed: hadVisual };
    }

    const anchor = clampPointToPane(col0, row0, pane);
    this.pendingPress = { pane, anchor, rawCol0: col0, rawRow0: row0 };
    return { changed: hadVisual, paneId: pane.id };
  }

  handleLeftDrag(col1Based: number, row1Based: number): DragResult {
    if (!this.pendingPress) {
      return { changed: false, startedDragging: false };
    }

    const col0 = col1Based - 1;
    const row0 = row1Based - 1;
    const clamped = clampPointToPane(col0, row0, this.pendingPress.pane);

    if (!this.dragging) {
      if (
        clamped.col === this.pendingPress.anchor.col &&
        clamped.row === this.pendingPress.anchor.row &&
        col0 === this.pendingPress.rawCol0 &&
        row0 === this.pendingPress.rawRow0
      ) {
        return { changed: false, startedDragging: false };
      }
      this.dragging = true;
      this.focus = clamped;
      return { changed: true, startedDragging: true };
    }

    if (this.focus && this.focus.col === clamped.col && this.focus.row === clamped.row) {
      return { changed: false, startedDragging: false };
    }

    this.focus = clamped;
    return { changed: true, startedDragging: false };
  }

  handleLeftRelease(col1Based: number, row1Based: number): ReleaseResult {
    if (!this.pendingPress) {
      return { kind: 'none', changed: false };
    }

    const press = this.pendingPress;
    const clamped = clampPointToPane(col1Based - 1, row1Based - 1, press.pane);
    const wasDragged =
      this.dragging ||
      clamped.col !== press.anchor.col ||
      clamped.row !== press.anchor.row;

    this.pendingPress = null;
    this.dragging = false;
    this.focus = null;

    if (!wasDragged) {
      return { kind: 'click', paneId: press.pane.id, changed: false };
    }

    const normalized = normalizeSelectionRange(press.pane, press.anchor, clamped);
    const text = extractSelectedText(this.capturedLines, normalized);
    if (!text) {
      this.committed = null;
      return { kind: 'none', paneId: press.pane.id, changed: true };
    }

    this.committed = normalized;
    return { kind: 'selection', paneId: press.pane.id, text, changed: true };
  }

  applyHighlight(lines: string[], viewportStart: number, termWidth: number): string[] {
    const sel = this.getActiveSelection();
    if (!sel) return lines;

    const out = lines.slice();
    const maxCol = Math.max(0, termWidth - 1);
    for (let row = sel.start.row; row <= sel.end.row; row += 1) {
      const lineIdx = viewportStart + row;
      if (lineIdx < 0 || lineIdx >= out.length) continue;
      const rowStartCol = row === sel.start.row ? sel.start.col : sel.pane.minCol;
      const rowEndCol = Math.min(
        maxCol,
        row === sel.end.row ? sel.end.col : sel.pane.maxCol,
      );
      if (rowStartCol <= rowEndCol) {
        out[lineIdx] = highlightLineColumns(out[lineIdx]!, rowStartCol, rowEndCol);
      }
    }
    return out;
  }
}

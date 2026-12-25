import { CURSOR_MARKER, truncateToWidth, visibleWidth, type TUI } from '@mariozechner/pi-tui';
import { palette, sanitizeTerminalLine } from './theme.js';

export interface HeightAwareOverlay {
  setMaxHeightProvider?(getMaxHeight: () => number): void;
}

const SEGMENT_RESET = '\x1b[0m\x1b]8;;\x07';
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function isTerminalImageLine(line: string): boolean {
  return line.includes('\x1b_G') || line.includes('\x1b]1337;File=');
}

export interface ExtractedAnsi {
  readonly code: string;
  readonly length: number;
}

export function extractAnsiAt(str: string, pos: number): ExtractedAnsi | null {
  if (pos >= str.length || str[pos] !== '\x1b') return null;
  const next = str[pos + 1];
  if (next === '[') {
    let j = pos + 2;
    while (j < str.length) {
      const ch = str[j]!;
      const code = ch.charCodeAt(0);
      if (code >= 0x40 && code <= 0x7e) {
        return { code: str.slice(pos, j + 1), length: j + 1 - pos };
      }
      j += 1;
    }
    return null;
  }
  if (next === ']' || next === '_') {
    let j = pos + 2;
    while (j < str.length) {
      if (str[j] === '\x07') {
        return { code: str.slice(pos, j + 1), length: j + 1 - pos };
      }
      if (str[j] === '\x1b' && str[j + 1] === '\\') {
        return { code: str.slice(pos, j + 2), length: j + 2 - pos };
      }
      j += 1;
    }
    return null;
  }
  return null;
}

interface ActiveHyperlink {
  readonly params: string;
  readonly url: string;
  readonly terminator: '\x07' | '\x1b\\';
}

function parseOsc8(code: string): ActiveHyperlink | null | undefined {
  if (!code.startsWith('\x1b]8;')) return undefined;
  const terminator: '\x07' | '\x1b\\' = code.endsWith('\x07') ? '\x07' : '\x1b\\';
  const body = code.slice(4, terminator === '\x07' ? -1 : -2);
  const sep = body.indexOf(';');
  if (sep === -1) return undefined;
  const params = body.slice(0, sep);
  const url = body.slice(sep + 1);
  if (!url) return null;
  return { params, url, terminator };
}

export class SgrStateTracker {
  private bold = false;
  private dim = false;
  private italic = false;
  private underline = false;
  private blink = false;
  private inverse = false;
  private hidden = false;
  private strikethrough = false;
  private fgColor: string | null = null;
  private bgColor: string | null = null;
  private hyperlink: ActiveHyperlink | null = null;

  resetSgr(): void {
    this.bold = false;
    this.dim = false;
    this.italic = false;
    this.underline = false;
    this.blink = false;
    this.inverse = false;
    this.hidden = false;
    this.strikethrough = false;
    this.fgColor = null;
    this.bgColor = null;
  }

  process(code: string): void {
    const link = parseOsc8(code);
    if (link !== undefined) {
      this.hyperlink = link;
      return;
    }
    if (!code.startsWith('\x1b[') || !code.endsWith('m')) return;
    const params = code.slice(2, -1);
    if (params === '' || params === '0') {
      this.resetSgr();
      return;
    }
    const parts = params.split(';');
    let i = 0;
    while (i < parts.length) {
      const n = Number.parseInt(parts[i]!, 10);
      if (n === 38 || n === 48) {
        if (parts[i + 1] === '5' && parts[i + 2] !== undefined) {
          const val = `${parts[i]};${parts[i + 1]};${parts[i + 2]}`;
          if (n === 38) this.fgColor = val;
          else this.bgColor = val;
          i += 3;
          continue;
        }
        if (parts[i + 1] === '2' && parts[i + 4] !== undefined) {
          const val = `${parts[i]};${parts[i + 1]};${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
          if (n === 38) this.fgColor = val;
          else this.bgColor = val;
          i += 5;
          continue;
        }
      }
      switch (n) {
        case 0:
          this.resetSgr();
          break;
        case 1:
          this.bold = true;
          break;
        case 2:
          this.dim = true;
          break;
        case 3:
          this.italic = true;
          break;
        case 4:
          this.underline = true;
          break;
        case 5:
          this.blink = true;
          break;
        case 7:
          this.inverse = true;
          break;
        case 8:
          this.hidden = true;
          break;
        case 9:
          this.strikethrough = true;
          break;
        case 21:
          this.bold = false;
          break;
        case 22:
          this.bold = false;
          this.dim = false;
          break;
        case 23:
          this.italic = false;
          break;
        case 24:
          this.underline = false;
          break;
        case 25:
          this.blink = false;
          break;
        case 27:
          this.inverse = false;
          break;
        case 28:
          this.hidden = false;
          break;
        case 29:
          this.strikethrough = false;
          break;
        case 39:
          this.fgColor = null;
          break;
        case 49:
          this.bgColor = null;
          break;
        default:
          if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) {
            this.fgColor = String(n);
          } else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) {
            this.bgColor = String(n);
          }
          break;
      }
      i += 1;
    }
  }

  getActiveSgrCodes(): string {
    const codes: string[] = [];
    if (this.bold) codes.push('1');
    if (this.dim) codes.push('2');
    if (this.italic) codes.push('3');
    if (this.underline) codes.push('4');
    if (this.blink) codes.push('5');
    if (this.inverse) codes.push('7');
    if (this.hidden) codes.push('8');
    if (this.strikethrough) codes.push('9');
    if (this.fgColor) codes.push(this.fgColor);
    if (this.bgColor) codes.push(this.bgColor);
    return codes.length > 0 ? `\x1b[${codes.join(';')}m` : '';
  }

  getActiveCodes(): string {
    let out = this.getActiveSgrCodes();
    if (this.hyperlink) {
      out += `\x1b]8;${this.hyperlink.params};${this.hyperlink.url}${this.hyperlink.terminator}`;
    }
    return out;
  }
}

function sliceStrictColumns(line: string, maxCols: number): { readonly text: string; readonly width: number } {
  if (maxCols <= 0 || !line) return { text: '', width: 0 };
  let out = '';
  let width = 0;
  let pendingAnsi = '';
  let i = 0;
  while (i < line.length) {
    const ansi = extractAnsiAt(line, i);
    if (ansi) {
      pendingAnsi += ansi.code;
      i += ansi.length;
      continue;
    }
    let textEnd = i;
    while (textEnd < line.length && line[textEnd] !== '\x1b') {
      textEnd += 1;
    }
    for (const { segment } of segmenter.segment(line.slice(i, textEnd))) {
      const w = visibleWidth(segment);
      if (width + w > maxCols) {
        return { text: out, width };
      }
      if (pendingAnsi) {
        out += pendingAnsi;
        pendingAnsi = '';
      }
      out += segment;
      width += w;
    }
    i = textEnd;
  }
  if (pendingAnsi) {
    out += pendingAnsi;
  }
  return { text: out, width };
}

/**
 * Wide-char-safe overlay line compositor replacing pi-tui's `compositeLineAt`.
 * Fixes two issues in pi-tui's `extractSegments`:
 * 1. Wide (CJK/emoji) graphemes straddling `startCol` were included in `before`,
 *    making `beforeWidth = startCol + 1` and shifting the overlay +1 col right on CJK rows.
 * 2. Wide graphemes straddling `afterStart` shifted the trailing `after` text left by 1 col.
 */
export function compositeOverlayLine(
  baseLine: string,
  overlayLine: string,
  startCol: number,
  overlayWidth: number,
  totalWidth: number,
): string {
  if (isTerminalImageLine(baseLine)) return baseLine;
  const safeStartCol = Math.max(0, Math.min(startCol, totalWidth));
  const safeOverlayWidth = Math.max(0, Math.min(overlayWidth, totalWidth - safeStartCol));
  const afterStart = safeStartCol + safeOverlayWidth;
  const afterTarget = Math.max(0, totalWidth - afterStart);

  const safeBase = sanitizeTerminalLine(baseLine);
  const safeOverlay = sanitizeTerminalLine(overlayLine);

  let before = '';
  let beforeWidth = 0;
  let after = '';
  let afterWidth = 0;
  let currentCol = 0;
  let pendingBeforeAnsi = '';
  let afterStarted = false;
  const tracker = new SgrStateTracker();

  let i = 0;
  while (i < safeBase.length) {
    const ansi = extractAnsiAt(safeBase, i);
    if (ansi) {
      tracker.process(ansi.code);
      if (currentCol < safeStartCol) {
        pendingBeforeAnsi += ansi.code;
      } else if (afterStarted && currentCol >= afterStart && currentCol < totalWidth) {
        after += ansi.code;
      }
      i += ansi.length;
      continue;
    }

    let textEnd = i;
    while (textEnd < safeBase.length && safeBase[textEnd] !== '\x1b') {
      textEnd += 1;
    }

    for (const { segment } of segmenter.segment(safeBase.slice(i, textEnd))) {
      const w = visibleWidth(segment);
      if (currentCol < safeStartCol) {
        // Strict boundary: exclude wide grapheme if it would cross into the overlay region
        if (currentCol + w <= safeStartCol) {
          if (pendingBeforeAnsi) {
            before += pendingBeforeAnsi;
            pendingBeforeAnsi = '';
          }
          before += segment;
          beforeWidth += w;
        }
      } else if (afterTarget > 0 && currentCol >= afterStart && currentCol < totalWidth) {
        if (currentCol + w <= totalWidth) {
          if (!afterStarted) {
            // Restore active backdrop/base styling BEFORE any CJK-straddle lead pad so background color is seamless
            after += tracker.getActiveCodes();
            const leadPad = Math.max(0, currentCol - afterStart);
            if (leadPad > 0) {
              after += ' '.repeat(leadPad);
              afterWidth += leadPad;
            }
            afterStarted = true;
          }
          after += segment;
          afterWidth += w;
        }
      }
      currentCol += w;
      if (afterTarget <= 0 ? currentCol >= safeStartCol : currentCol >= totalWidth) {
        break;
      }
    }

    i = textEnd;
    if (afterTarget <= 0 ? currentCol >= safeStartCol : currentCol >= totalWidth) {
      break;
    }
  }

  const overlay = sliceStrictColumns(safeOverlay, safeOverlayWidth);
  const beforePad = Math.max(0, safeStartCol - beforeWidth);
  const overlayPad = Math.max(0, safeOverlayWidth - overlay.width);
  const afterPad = Math.max(0, afterTarget - afterWidth);

  const composed =
    before +
    ' '.repeat(beforePad) +
    SEGMENT_RESET +
    overlay.text +
    ' '.repeat(overlayPad) +
    SEGMENT_RESET +
    after +
    ' '.repeat(afterPad);

  if (visibleWidth(composed) <= totalWidth) {
    return composed;
  }
  return sliceStrictColumns(composed, totalWidth).text;
}

/**
 * Applies a calm dark scrim over a single underlying viewport row when a modal overlay is open:
 * strips bright foreground/background styling while preserving exact visible characters, wide-char
 * column widths, and any `CURSOR_MARKER`, so the elevated opaque modal separates cleanly from
 * busy chat transcripts behind it.
 */
export function dimBackdropLine(line: string, totalWidth: number): string {
  if (isTerminalImageLine(line)) return line;
  if (Boolean(process.env['NO_COLOR']) || process.env['TERM'] === 'dumb') return line;

  const safeWidth = Math.max(0, totalWidth);
  const safe = sanitizeTerminalLine(line);
  let stripped = '';
  let i = 0;
  while (i < safe.length) {
    const ansi = extractAnsiAt(safe, i);
    if (ansi) {
      if (ansi.code === CURSOR_MARKER) {
        stripped += ansi.code;
      }
      i += ansi.length;
      continue;
    }
    stripped += safe[i]!;
    i += 1;
  }

  const clamped = sliceStrictColumns(stripped, safeWidth);
  const pad = Math.max(0, safeWidth - clamped.width);
  return `${palette.backdropBgCode}${palette.backdropFgCode}${clamped.text}${' '.repeat(pad)}\x1b[0m`;
}

export interface OverlayFrameRect {
  readonly col: number;
  readonly row: number;
  readonly width: number;
  readonly height: number;
}

export interface CapturedTuiFrame {
  readonly lines: readonly string[];
  readonly termWidth: number;
  readonly termHeight: number;
  readonly overlayRect?: OverlayFrameRect;
}

export interface TuiRenderSelectionHooks {
  onFrameCaptured(frame: CapturedTuiFrame): void;
  applySelectionHighlight(lines: string[], viewportStart: number, termWidth: number): string[];
}

interface PiTuiCompositeHook {
  compositeLineAt: (
    baseLine: string,
    overlayLine: string,
    startCol: number,
    overlayWidth: number,
    totalWidth: number,
  ) => string;
  compositeOverlays?: (lines: string[], termWidth: number, termHeight: number) => string[];
}

/**
 * Installs defense-in-depth layout guards onto a pi-tui `TUI` instance:
 * 1. Sanitizes every base rendered line against raw CR/LF/TAB/cursor-CSI and clamps width.
 * 2. Replaces `compositeLineAt` with wide-char-safe `compositeOverlayLine` to eliminate CJK overlay jitter.
 * 3. Wraps `compositeOverlays` to apply a calm backdrop scrim across the visible viewport while an overlay is open.
 * 4. Optionally captures pre-highlight viewport frames and applies active text-selection highlights.
 */
export function installTuiLayoutGuards(tui: TUI, selectionHooks?: TuiRenderSelectionHooks): void {
  const baseRender = tui.render.bind(tui);
  tui.render = (width: number): string[] => {
    const rawLines = baseRender(width);
    const maxWidth = Math.max(1, width);
    const sanitizedLines = rawLines.map((line) => {
      if (isTerminalImageLine(line)) return line;
      const sanitized = sanitizeTerminalLine(line);
      if (visibleWidth(sanitized) <= maxWidth) {
        return sanitized;
      }
      return truncateToWidth(sanitized, maxWidth, '…', false);
    });
    if (selectionHooks && !tui.hasOverlay()) {
      const termHeight = Math.max(1, tui.terminal.rows || sanitizedLines.length);
      const viewportStart = Math.max(0, sanitizedLines.length - termHeight);
      const viewportLines = sanitizedLines.slice(viewportStart);
      selectionHooks.onFrameCaptured({
        lines: viewportLines,
        termWidth: maxWidth,
        termHeight,
      });
      return selectionHooks.applySelectionHighlight(sanitizedLines, viewportStart, maxWidth);
    }
    return sanitizedLines;
  };

  const hook = tui as unknown as PiTuiCompositeHook;
  hook.compositeLineAt = compositeOverlayLine;

  if (typeof hook.compositeOverlays === 'function') {
    const origCompositeOverlays = hook.compositeOverlays.bind(tui);
    hook.compositeOverlays = (
      lines: string[],
      termWidth: number,
      termHeight: number,
    ): string[] => {
      if (!tui.hasOverlay()) {
        return origCompositeOverlays(lines, termWidth, termHeight);
      }
      const workingHeight = Math.max(lines.length, termHeight);
      const viewportStart = Math.max(0, workingHeight - termHeight);
      const dimmed = lines.slice();
      while (dimmed.length < workingHeight) {
        dimmed.push('');
      }
      for (let idx = viewportStart; idx < dimmed.length; idx += 1) {
        dimmed[idx] = dimBackdropLine(dimmed[idx]!, termWidth);
      }

      if (!selectionHooks) {
        return origCompositeOverlays(dimmed, termWidth, termHeight);
      }

      let lastOverlayCol: number | undefined;
      let lastOverlayWidth = 0;
      const prevCompositeLineAt = hook.compositeLineAt;
      hook.compositeLineAt = (baseLine, overlayLine, startCol, overlayWidth, totalWidth) => {
        lastOverlayCol = startCol;
        lastOverlayWidth = overlayWidth;
        return prevCompositeLineAt(baseLine, overlayLine, startCol, overlayWidth, totalWidth);
      };

      let composited: string[];
      try {
        composited = origCompositeOverlays(dimmed, termWidth, termHeight);
      } finally {
        hook.compositeLineAt = prevCompositeLineAt;
      }

      const compositedViewportStart = Math.max(0, composited.length - termHeight);
      const viewportLines = composited.slice(compositedViewportStart);

      let firstOverlayRow = -1;
      let lastOverlayRow = -1;
      for (let r = 0; r < viewportLines.length; r += 1) {
        const compIdx = compositedViewportStart + r;
        const baseRef = compIdx < dimmed.length ? dimmed[compIdx] : '';
        if (composited[compIdx] !== baseRef) {
          if (firstOverlayRow === -1) firstOverlayRow = r;
          lastOverlayRow = r;
        }
      }

      const overlayRect: OverlayFrameRect | undefined =
        lastOverlayCol !== undefined && lastOverlayWidth > 0 && firstOverlayRow !== -1
          ? {
              col: Math.max(0, lastOverlayCol),
              row: firstOverlayRow,
              width: lastOverlayWidth,
              height: lastOverlayRow - firstOverlayRow + 1,
            }
          : undefined;

      selectionHooks.onFrameCaptured({
        lines: viewportLines,
        termWidth,
        termHeight,
        ...(overlayRect ? { overlayRect } : {}),
      });
      return selectionHooks.applySelectionHighlight(composited, compositedViewportStart, termWidth);
    };
  }
}

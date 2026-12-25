/**
 * Terminal alternate-screen and mouse tracking protocol helpers (SGR 1006 + Button-Event 1002 + X10 1000).
 * Keeps the TUI inside a fixed-height viewport so main-session scrolling never drags the right
 * Task Sidebar or bottom dock, while routing wheel, sidebar double-click, and split-pane drag
 * text selection events and swallowing stray events.
 */

export const ENTER_ALT_SCREEN_SEQ = '\x1b[?1049h\x1b[H';
export const EXIT_ALT_SCREEN_SEQ = '\x1b[?1049l';
export const ENABLE_MOUSE_TRACKING_SEQ = '\x1b[?1000h\x1b[?1002h\x1b[?1006h';
export const DISABLE_MOUSE_TRACKING_SEQ = '\x1b[?1006l\x1b[?1002l\x1b[?1000l';
export const MOUSE_WHEEL_SCROLL_LINES = 3;
export const MOUSE_DOUBLE_CLICK_MS = 450;

export type MouseInputKind =
  | 'wheel_up'
  | 'wheel_down'
  | 'wheel_left'
  | 'wheel_right'
  | 'other';

export interface ParsedMouseInput {
  readonly kind: MouseInputKind;
  readonly buttonCode: number;
  readonly col: number;
  readonly row: number;
  readonly release: boolean;
}

// SGR extended mouse sequence: CSI < Cb ; Cx ; Cy M (press) or m (release)
// eslint-disable-next-line no-control-regex
const SGR_MOUSE_REGEX = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/u;

function classifyMouseButton(cb: number, release: boolean): MouseInputKind {
  // Wheel events set bit 6 (64), clear bit 7 (128: buttons 8-11) and bit 5 (32: motion),
  // and arrive as press ('M') events rather than release ('m').
  if (!release && (cb & 224) === 64) {
    switch (cb & 3) {
      case 0:
        return 'wheel_up';
      case 1:
        return 'wheel_down';
      case 2:
        return 'wheel_left';
      case 3:
        return 'wheel_right';
    }
  }
  return 'other';
}

/**
 * Parses a single stdin sequence emitted by pi-tui's `StdinBuffer` as a mouse event.
 * Supports SGR 1006 (`\x1b[<Cb;Cx;Cy[Mm]`) and legacy X10 (`\x1b[M` + 3 chars).
 * Returns `null` for non-mouse input.
 */
export function parseMouseInput(data: string): ParsedMouseInput | null {
  if (!data.startsWith('\x1b[')) return null;

  const sgr = SGR_MOUSE_REGEX.exec(data);
  if (sgr) {
    const buttonCode = Number.parseInt(sgr[1]!, 10);
    const col = Number.parseInt(sgr[2]!, 10);
    const row = Number.parseInt(sgr[3]!, 10);
    const release = sgr[4] === 'm';
    return {
      kind: classifyMouseButton(buttonCode, release),
      buttonCode,
      col,
      row,
      release,
    };
  }

  // Legacy X10 mouse sequence: ESC [ M Cb Cx Cy (each encoded as value + 32)
  if (data.startsWith('\x1b[M') && data.length === 6) {
    const buttonCode = data.charCodeAt(3) - 32;
    const col = data.charCodeAt(4) - 32;
    const row = data.charCodeAt(5) - 32;
    if (buttonCode >= 0) {
      const release = (buttonCode & 3) === 3 && (buttonCode & 64) === 0;
      return {
        kind: classifyMouseButton(buttonCode, release),
        buttonCode,
        col,
        row,
        release,
      };
    }
  }

  return null;
}

/**
 * Returns true for an unmodified primary (left) mouse button press.
 * Releases, drags/motion, wheel events, modifier-clicks, and middle/right clicks return false.
 */
export function isLeftMousePress(mouse: ParsedMouseInput): boolean {
  return !mouse.release && mouse.buttonCode === 0;
}

/**
 * Returns true for an unmodified primary (left) mouse drag motion event (`?1002h` button-event mode).
 * SGR reports `Cb = 32` (`\x1b[<32;col;rowM`); legacy X10 reports `Cb = 32` (`\x1b[M@xy`).
 */
export function isLeftMouseDrag(mouse: ParsedMouseInput): boolean {
  return !mouse.release && mouse.buttonCode === 32;
}

/**
 * Returns true for a primary (left) mouse button release (SGR `Cb & 3 === 0` with `m`,
 * or legacy X10 generic release `Cb & 3 === 3`), excluding wheel and extra buttons.
 */
export function isLeftMouseRelease(mouse: ParsedMouseInput): boolean {
  return (
    mouse.release &&
    (mouse.buttonCode & 64) === 0 &&
    (mouse.buttonCode & 128) === 0 &&
    ((mouse.buttonCode & 3) === 0 || (mouse.buttonCode & 3) === 3)
  );
}

export function isMouseInputSequence(data: string): boolean {
  return parseMouseInput(data) !== null;
}

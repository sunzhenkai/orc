import {
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type MarkdownTheme,
  type SelectListTheme,
} from '@mariozechner/pi-tui';

export type TrackMode = 'chat' | 'task' | 'subtask';

function isNoColor(): boolean {
  return Boolean(process.env['NO_COLOR']) || process.env['TERM'] === 'dumb';
}

function fg(r: number, g: number, b: number, text: string): string {
  if (isNoColor() || !text) return text;
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

function bg(r: number, g: number, b: number, text: string): string {
  if (isNoColor() || !text) return text;
  return `\x1b[48;2;${r};${g};${b}m${text}\x1b[49m`;
}

function style(code: string, reset: string, text: string): string {
  if (isNoColor() || !text) return text;
  return `\x1b[${code}m${text}\x1b[${reset}m`;
}

export const palette = {
  // Core typography
  ink: (s: string) => fg(226, 232, 240, s), // #e2e8f0
  muted: (s: string) => fg(148, 163, 184, s), // #94a3b8
  subtle: (s: string) => fg(100, 116, 139, s), // #64748b
  faint: (s: string) => fg(71, 85, 105, s), // #475569
  border: (s: string) => fg(51, 65, 85, s), // #334155

  // Brand & track accents
  chat: (s: string) => fg(56, 189, 248, s), // #38bdf8 cool cyan
  chatBorder: (s: string) => fg(30, 75, 102, s), // #1e4b66
  task: (s: string) => fg(245, 158, 11, s), // #f59e0b signal amber
  taskBorder: (s: string) => fg(114, 74, 16, s), // #724a10
  subtask: (s: string) => fg(52, 211, 153, s), // #34d399 focused emerald
  subtaskBorder: (s: string) => fg(23, 89, 67, s), // #175943

  // Semantics
  ok: (s: string) => fg(52, 211, 153, s), // #34d399
  warn: (s: string) => fg(251, 191, 36, s), // #fbbf24
  err: (s: string) => fg(248, 113, 113, s), // #f87171
  info: (s: string) => fg(96, 165, 250, s), // #60a5fa
  thought: (s: string) => fg(167, 139, 250, s), // #a78bfa soft violet
  code: (s: string) => fg(125, 211, 252, s), // #7dd3fc
  skill: (s: string) => fg(232, 121, 249, s), // #e879f9 vivid fuchsia for skill mentions
  skillToken: (s: string) => style('1', '22', fg(232, 121, 249, s)), // bold vivid fuchsia for $skill
  skillPill: (s: string) => bg(88, 28, 135, fg(245, 208, 254, s)), // #581c87 bg / #f5d0fe fg
  roleToken: (s: string) => style('1', '22', fg(56, 189, 248, s)), // bold cool cyan for @role
  rolePill: (s: string) => bg(30, 58, 138, fg(219, 234, 254, s)), // #1e3a8a bg / #dbeafe fg

  // Surfaces / pills
  modalBgCode: '\x1b[48;2;18;24;36m',
  surfacePill: (s: string) => bg(30, 41, 59, fg(226, 232, 240, s)),
  activePill: (s: string) => bg(14, 116, 144, fg(240, 249, 255, s)),
  amberPill: (s: string) => bg(120, 53, 15, fg(254, 243, 199, s)),
  emeraldPill: (s: string) => bg(6, 78, 59, fg(209, 250, 229, s)),
  dangerPill: (s: string) => bg(127, 29, 29, fg(254, 226, 226, s)),
  selectedRow: (s: string) => bg(30, 41, 59, fg(248, 250, 252, s)),

  // Decorations
  bold: (s: string) => style('1', '22', s),
  dim: (s: string) => style('2', '22', s),
  italic: (s: string) => style('3', '23', s),
  underline: (s: string) => style('4', '24', s),
  strikethrough: (s: string) => style('9', '29', s),
};

export interface TrackStyle {
  readonly label: string;
  readonly accent: (s: string) => string;
  readonly border: (s: string) => string;
  readonly pill: (s: string) => string;
}

export function getTrackStyle(mode: TrackMode): TrackStyle {
  switch (mode) {
    case 'task':
      return {
        label: 'TASK',
        accent: palette.task,
        border: palette.taskBorder,
        pill: palette.amberPill,
      };
    case 'subtask':
      return {
        label: 'ATTACH',
        accent: palette.subtask,
        border: palette.subtaskBorder,
        pill: palette.emeraldPill,
      };
    default:
      return {
        label: 'CHAT',
        accent: palette.chat,
        border: palette.chatBorder,
        pill: palette.activePill,
      };
  }
}

export function buildMarkdownTheme(): MarkdownTheme {
  return {
    heading: (t) => palette.bold(palette.ink(t)),
    link: (t) => palette.underline(palette.info(t)),
    linkUrl: (t) => palette.subtle(t),
    code: (t) => palette.code(t),
    codeBlock: (t) => palette.ink(t),
    codeBlockBorder: (t) => palette.faint(t),
    quote: (t) => palette.italic(palette.muted(t)),
    quoteBorder: (t) => palette.faint(t),
    hr: (t) => palette.border(t),
    listBullet: (t) => palette.chat(t),
    bold: (t) => palette.bold(t),
    italic: (t) => palette.italic(t),
    strikethrough: (t) => palette.strikethrough(t),
    underline: (t) => palette.underline(t),
    codeBlockIndent: '  ',
  };
}

export function buildSelectListTheme(): SelectListTheme {
  return {
    selectedPrefix: (t) => palette.bold(palette.chat(t)),
    selectedText: (t) => palette.bold(palette.ink(t)),
    description: (t) => palette.muted(t),
    scrollInfo: (t) => palette.subtle(t),
    noMatch: (t) => palette.subtle(t),
  };
}

export function buildEditorTheme(borderColor: (s: string) => string): EditorTheme {
  return {
    borderColor,
    selectList: buildSelectListTheme(),
  };
}

/**
 * Pads or truncates an ANSI-styled line to an exact visible column width.
 */
export function fitWidth(text: string, width: number): string {
  if (width <= 0) return '';
  const vis = visibleWidth(text);
  if (vis > width) {
    return truncateToWidth(text, width, '…', true);
  }
  return text + ' '.repeat(width - vis);
}

/**
 * Renders a rounded horizontal frame line with embedded left/right labels:
 * e.g. ╭─ left ──────────── right ─╮
 */
export function buildEmbeddedBorderLine(options: {
  readonly width: number;
  readonly leftCorner: string;
  readonly rightCorner: string;
  readonly leftLabel?: string;
  readonly rightLabel?: string;
  readonly borderFn: (s: string) => string;
}): string {
  const { width, leftCorner, rightCorner, borderFn } = options;
  if (width < 4) return borderFn('─'.repeat(Math.max(0, width)));

  const innerMax = width - 2;
  const leftPart = options.leftLabel ? ` ${options.leftLabel} ` : '';
  const rightPart = options.rightLabel ? ` ${options.rightLabel} ` : '';

  const leftVis = visibleWidth(leftPart);
  const rightVis = visibleWidth(rightPart);

  // If both labels fit with at least 2 dashes total (1 prefix + 1 filler)
  if (leftVis + rightVis + 2 <= innerMax) {
    const fillCount = innerMax - leftVis - rightVis - 1;
    return (
      borderFn(`${leftCorner}─`) +
      leftPart +
      borderFn('─'.repeat(Math.max(1, fillCount))) +
      rightPart +
      borderFn(rightCorner)
    );
  }

  // Fallback: prioritize left label, truncate right label or omit
  const availLeft = Math.max(0, innerMax - 2);
  const clippedLeft = leftPart ? truncateToWidth(leftPart, availLeft, '…', false) : '';
  const rem = Math.max(0, innerMax - 1 - visibleWidth(clippedLeft));
  return borderFn(`${leftCorner}─`) + clippedLeft + borderFn('─'.repeat(rem) + rightCorner);
}

export function applyOpaqueBackground(line: string, bgCode: string = palette.modalBgCode): string {
  if (isNoColor()) return line;
  // Re-apply modal background after any SGR reset or default-bg reset so overlay stays solid
  const patched = line
    .replace(/\x1b\[0m/gu, `\x1b[0m${bgCode}`)
    .replace(/\x1b\[49m/gu, bgCode);
  return `${bgCode}${patched}\x1b[0m`;
}

/**
 * Wraps content lines in a rounded bordered panel with optional embedded title & footer.
 */
export function renderPanel(options: {
  readonly width: number;
  readonly lines: readonly string[];
  readonly leftTitle?: string;
  readonly rightTitle?: string;
  readonly leftFooter?: string;
  readonly rightFooter?: string;
  readonly borderFn?: (s: string) => string;
  readonly paddingX?: number;
  readonly opaqueBg?: boolean;
}): string[] {
  const width = Math.max(20, options.width);
  const borderFn = options.borderFn ?? palette.border;
  const padX = options.paddingX ?? 1;
  const innerWidth = Math.max(1, width - 2 - padX * 2);
  const padStr = ' '.repeat(padX);

  const out: string[] = [];
  out.push(
    buildEmbeddedBorderLine({
      width,
      leftCorner: '╭',
      rightCorner: '╮',
      ...(options.leftTitle ? { leftLabel: options.leftTitle } : {}),
      ...(options.rightTitle ? { rightLabel: options.rightTitle } : {}),
      borderFn,
    }),
  );

  for (const line of options.lines) {
    const fitted = fitWidth(line, innerWidth);
    out.push(`${borderFn('│')}${padStr}${fitted}${padStr}${borderFn('│')}`);
  }

  out.push(
    buildEmbeddedBorderLine({
      width,
      leftCorner: '╰',
      rightCorner: '╯',
      ...(options.leftFooter ? { leftLabel: options.leftFooter } : {}),
      ...(options.rightFooter ? { rightLabel: options.rightFooter } : {}),
      borderFn,
    }),
  );

  return options.opaqueBg ? out.map((l) => applyOpaqueBackground(l)) : out;
}

export function formatRelativeTime(isoDate: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function formatTokenCount(tokens: number): string {
  if (tokens <= 0) return '0';
  if (tokens < 1000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

export function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m${rem}s`;
}

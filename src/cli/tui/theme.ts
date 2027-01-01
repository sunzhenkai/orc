import {
  CURSOR_MARKER,
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type MarkdownTheme,
  type SelectListTheme,
} from '@mariozechner/pi-tui';

export type TrackMode = 'chat' | 'task' | 'sage' | 'subtask';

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
  brightInk: (s: string) => fg(248, 250, 252, s), // #f8fafc crisp highlighted text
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
  sage: (s: string) => fg(167, 139, 250, s), // #a78bfa calm violet
  sageBorder: (s: string) => fg(76, 29, 149, s), // #4c1d95
  subtask: (s: string) => fg(52, 211, 153, s), // #34d399 focused emerald
  subtaskBorder: (s: string) => fg(23, 89, 67, s), // #175943

  // Semantics
  ok: (s: string) => fg(52, 211, 153, s), // #34d399
  running: (s: string) => fg(74, 222, 128, s), // #4ade80 vivid active green
  stuck: (s: string) => fg(251, 146, 60, s), // #fb923c vivid blocked/approval orange
  warn: (s: string) => fg(251, 191, 36, s), // #fbbf24
  err: (s: string) => fg(248, 113, 113, s), // #f87171
  info: (s: string) => fg(96, 165, 250, s), // #60a5fa
  thought: (s: string) => fg(167, 139, 250, s), // #a78bfa soft violet
  code: (s: string) => fg(125, 211, 252, s), // #7dd3fc
  skill: (s: string) => fg(232, 121, 249, s), // #e879f9 vivid fuchsia for skill mentions
  skillToken: (s: string) => style('1', '22', fg(232, 121, 249, s)), // bold vivid fuchsia for /skill
  skillPill: (s: string) => bg(88, 28, 135, fg(245, 208, 254, s)), // #581c87 bg / #f5d0fe fg
  commandToken: (s: string) => style('1', '22', fg(251, 191, 36, s)), // bold warm amber for $command
  commandPill: (s: string) => bg(120, 53, 15, fg(254, 243, 199, s)), // #78350f bg / #fef3c7 fg
  quickPromptToken: (s: string) => style('1', '22', fg(52, 211, 153, s)), // bold bright emerald for %quick-prompt
  roleToken: (s: string) => style('1', '22', fg(56, 189, 248, s)), // bold cool cyan for @role
  rolePill: (s: string) => bg(30, 58, 138, fg(219, 234, 254, s)), // #1e3a8a bg / #dbeafe fg

  // Surfaces / pills
  modalBgCode: '\x1b[48;2;26;36;54m', // #1a2436 elevated dark slate surface
  backdropBgCode: '\x1b[48;2;9;13;21m', // #090d15 calm dimmed overlay backdrop
  backdropFgCode: '\x1b[2;38;2;74;88;110m', // muted slate foreground for dimmed background
  selectionBgCode: '\x1b[48;2;51;92;148m', // #335c94 crisp text selection background
  selectionFgCode: '\x1b[38;2;248;250;252m', // #f8fafc high-contrast text selection ink
  surfacePill: (s: string) => bg(30, 41, 59, fg(226, 232, 240, s)),
  activePill: (s: string) => bg(14, 116, 144, fg(240, 249, 255, s)),
  amberPill: (s: string) => bg(120, 53, 15, fg(254, 243, 199, s)),
  sagePill: (s: string) => bg(76, 29, 149, fg(237, 233, 254, s)),
  emeraldPill: (s: string) => bg(6, 78, 59, fg(209, 250, 229, s)),
  dangerPill: (s: string) => bg(127, 29, 29, fg(254, 226, 226, s)),
  confirmBgCode: '\x1b[48;2;194;65;12m', // #c2410c vivid burnt-orange confirm surface
  confirmPill: (s: string) => style('1', '22', bg(194, 65, 12, fg(255, 255, 255, s))), // bold #ffffff on #c2410c
  selectedRow: (s: string) => bg(43, 59, 87, fg(248, 250, 252, s)), // #2b3b57 crisp selection on modal surface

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
    case 'sage':
      return {
        label: 'SAGE',
        accent: palette.sage,
        border: palette.sageBorder,
        pill: palette.sagePill,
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
    bold: (t) => palette.bold(palette.brightInk(t)),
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

// eslint-disable-next-line no-control-regex
const RAW_ANSI_ESCAPE_REGEX =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/gu;
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_CHARS_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu;

/**
 * Sanitizes untrusted plain text for single-line inline display (titles, tool args, labels):
 * strips ANSI escapes and control characters, collapses line breaks into single spaces, and expands tabs.
 */
export function sanitizeInlineText(text: string): string {
  if (!text) return '';
  return text
    .replace(RAW_ANSI_ESCAPE_REGEX, '')
    .replace(/\r\n|\r|\n/gu, ' ')
    .replace(/\t/gu, '  ')
    .replace(DISALLOWED_CONTROL_CHARS_REGEX, '')
    .replace(/ {2,}/gu, ' ');
}

function readEscapeSequence(str: string, pos: number): { readonly seq: string; readonly end: number; readonly keep: boolean } {
  const next = str[pos + 1];
  if (next === '[') {
    let j = pos + 2;
    while (j < str.length) {
      const code = str.charCodeAt(j);
      if (code >= 0x40 && code <= 0x7e) {
        const seq = str.slice(pos, j + 1);
        const keep = str[j] === 'm' && /^\x1b\[[0-9;]*m$/u.test(seq);
        return { seq, end: j + 1, keep };
      }
      j += 1;
    }
    return { seq: str.slice(pos), end: str.length, keep: false };
  }
  if (next === ']') {
    let j = pos + 2;
    while (j < str.length) {
      if (str[j] === '\x07') {
        const seq = str.slice(pos, j + 1);
        return { seq, end: j + 1, keep: seq.startsWith('\x1b]8;') };
      }
      if (str[j] === '\x1b' && str[j + 1] === '\\') {
        const seq = str.slice(pos, j + 2);
        return { seq, end: j + 2, keep: seq.startsWith('\x1b]8;') };
      }
      j += 1;
    }
    return { seq: str.slice(pos), end: str.length, keep: false };
  }
  if (next === '_') {
    let j = pos + 2;
    while (j < str.length) {
      if (str[j] === '\x07') {
        const seq = str.slice(pos, j + 1);
        return { seq, end: j + 1, keep: seq === CURSOR_MARKER };
      }
      if (str[j] === '\x1b' && str[j + 1] === '\\') {
        const seq = str.slice(pos, j + 2);
        return { seq, end: j + 2, keep: false };
      }
      j += 1;
    }
    return { seq: str.slice(pos), end: str.length, keep: false };
  }
  return { seq: str.slice(pos, Math.min(str.length, pos + 2)), end: Math.min(str.length, pos + 2), keep: false };
}

/**
 * Sanitizes an already-styled single terminal line so it can never inject raw CR/LF/TAB
 * or cursor-control escapes into differential TUI rendering.
 * Preserves SGR styling (`\x1b[...m`), OSC 8 hyperlinks, and pi-tui's `CURSOR_MARKER`.
 */
export function sanitizeTerminalLine(line: string): string {
  if (!line) return '';
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    const code = ch.charCodeAt(0);
    if (code === 0x1b) {
      const esc = readEscapeSequence(line, i);
      if (esc.keep) {
        out += esc.seq;
      }
      i = esc.end;
      continue;
    }
    if (ch === '\r') {
      if (line[i + 1] === '\n') {
        out += ' ';
        i += 2;
      } else if (i === line.length - 1) {
        i += 1;
      } else {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '\n') {
      out += ' ';
      i += 1;
      continue;
    }
    if (ch === '\t') {
      // Expand tab to 3 spaces to match pi-tui's visibleWidth() and avoid 8-col terminal tab-stop drift
      out += '   ';
      i += 1;
      continue;
    }
    if ((code < 0x20 || (code >= 0x7f && code <= 0x9f))) {
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Pads or truncates an ANSI-styled line to an exact visible column width.
 */
export function fitWidth(text: string, width: number): string {
  if (width <= 0) return '';
  const clean = sanitizeTerminalLine(text);
  const vis = visibleWidth(clean);
  if (vis > width) {
    return truncateToWidth(clean, width, '…', true);
  }
  return clean + ' '.repeat(width - vis);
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
  const safeLeft = options.leftLabel ? sanitizeTerminalLine(options.leftLabel) : '';
  const safeRight = options.rightLabel ? sanitizeTerminalLine(options.rightLabel) : '';
  const leftPart = safeLeft ? ` ${safeLeft} ` : '';
  const rightPart = safeRight ? ` ${safeRight} ` : '';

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

  // When both labels are present and right label still leaves room for a readable left label,
  // shrink the left label (e.g. long CWD/title) instead of dropping the right telemetry outright.
  if (leftPart && rightPart && rightVis + 8 <= innerMax) {
    const availLeft = Math.max(4, innerMax - rightVis - 2);
    const clippedLeft = truncateToWidth(leftPart, availLeft, '…', false);
    const fillCount = Math.max(1, innerMax - visibleWidth(clippedLeft) - rightVis - 1);
    return (
      borderFn(`${leftCorner}─`) +
      clippedLeft +
      borderFn('─'.repeat(fillCount)) +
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
    .replace(/\x1b\[0?m/gu, `\x1b[0m${bgCode}`)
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
  readonly bgCode?: string;
}): string[] {
  const width = Math.max(4, options.width);
  const borderFn = options.borderFn ?? palette.border;
  const requestedPadX = options.paddingX ?? 1;
  const padX = width >= 2 + requestedPadX * 2 + 1 ? requestedPadX : 0;
  const innerWidth = Math.max(0, width - 2 - padX * 2);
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

  if (!options.opaqueBg) return out;
  const bgCode = options.bgCode ?? palette.modalBgCode;
  return out.map((l) => applyOpaqueBackground(l, bgCode));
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
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const totalSecs = Math.round(ms / 1000);
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const rem = totalSecs % 60;
  if (hours > 0) {
    return rem > 0 ? `${hours}h${mins}m${rem}s` : `${hours}h${mins}m`;
  }
  return `${mins}m${rem}s`;
}

const GENERIC_MCP_WRAPPER_NAMES = new Set(['call_mcp_tool', 'mcp_call', 'use_mcp_tool']);

function normalizeToolActionId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^mcp__.+?__/u, '')
    .replace(/^[a-z0-9_-]+[:./]/u, '');
}

function extractWrappedMcpToolName(detailRaw: string): string | undefined {
  const clean = sanitizeInlineText(detailRaw).trim();
  if (!clean) return undefined;

  const kvMatch = clean.match(
    /["']?(?:toolName|tool_name|ToolName)["']?\s*[:=]\s*["']?([a-zA-Z0-9_.:/-]+)["']?/u,
  );
  if (kvMatch?.[1]) return kvMatch[1];

  const prefixMatch = clean.match(
    /\b(?:mcp\s+(?:tool|call)|mcp|tool)\b\s*[:\-]?\s*([a-zA-Z0-9_.:/-]+)/iu,
  );
  if (prefixMatch?.[1] && !/^(?:call|tool|mcp)$/iu.test(prefixMatch[1])) {
    return prefixMatch[1];
  }

  const bareMatch = clean.match(/^([a-zA-Z][a-zA-Z0-9_.:/-]*)(?:\s|\(|$)/u);
  if (bareMatch?.[1] && !/^(?:call|tool|mcp)$/iu.test(bareMatch[1])) {
    return bareMatch[1];
  }

  return undefined;
}

function splitLeadingToolInvocation(
  rest: string,
): { readonly toolExpr: string; readonly tail: string } | undefined {
  const openIdx = rest.indexOf('(');
  if (openIdx <= 0) return undefined;
  const head = rest.slice(0, openIdx);
  if (/\s/u.test(head)) return undefined;
  let depth = 0;
  for (let i = openIdx; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return {
          toolExpr: rest.slice(0, i + 1),
          tail: rest.slice(i + 1).trim(),
        };
      }
    }
  }
  return undefined;
}

/**
 * Converts a raw tool name (and optional title / inline argument preview) into a concise
 * human-readable Chinese action phrase for Main and WorkSession feeds, without leaking raw tool
 * identifiers (`run_command`, `read_file`, `call_mcp_tool`, etc.), file paths, or shell commands.
 */
export function formatHumanToolAction(rawToolName: string, title?: string): string {
  const trimmed = rawToolName.trim();
  const parenIdx = trimmed.indexOf('(');
  const baseRaw = parenIdx >= 0 ? trimmed.slice(0, parenIdx).trim() : trimmed;
  const inlineDetail =
    parenIdx >= 0 && trimmed.endsWith(')')
      ? trimmed.slice(parenIdx + 1, -1).trim()
      : '';
  const detailRaw = `${title ?? ''} ${inlineDetail}`.trim();
  const detail = detailRaw.toLowerCase();

  // Strip common MCP / namespace prefixes (e.g. default_api:run_command, mcp__orc__orc_get_state)
  let normalized = normalizeToolActionId(baseRaw);
  if (GENERIC_MCP_WRAPPER_NAMES.has(normalized)) {
    const unwrapped = extractWrappedMcpToolName(detailRaw);
    if (unwrapped) {
      normalized = normalizeToolActionId(unwrapped);
    }
  }

  if (normalized === 'orch_consult_role') {
    return '正在咨询专家角色';
  }
  if (normalized === 'orch_delegate_role') {
    return '正在委派专家角色';
  }
  if (normalized === 'orch_run_council') {
    return '正在召开多模型会审';
  }
  if (normalized === 'orch_run_review') {
    return '正在执行独立评审';
  }
  if (normalized === 'task_dispatch') {
    return '正在派发子任务波次';
  }
  if (normalized === 'task_wait') {
    return '正在等待子任务完成';
  }
  if (normalized === 'update_steps') {
    return '正在更新执行步骤';
  }
  if (normalized === 'task_run' || normalized === 'task_retry') {
    return '正在运行子任务波次';
  }
  if (normalized === 'task_replan') {
    return '正在动态调整任务列表';
  }
  if (
    normalized === 'task_set_tree' ||
    normalized === 'task_upsert' ||
    normalized === 'task_insert' ||
    normalized === 'task_split' ||
    normalized === 'task_assign_worker' ||
    normalized === 'task_adopt_proposal'
  ) {
    return '正在规划子任务';
  }
  if (normalized === 'session_advance_step') {
    return '正在推进阶段步骤';
  }
  if (normalized === 'session_save_plan') {
    return '正在保存方案';
  }
  if (
    normalized.startsWith('orc_') ||
    normalized.startsWith('session_') ||
    normalized.startsWith('task_')
  ) {
    return '正在同步会话状态';
  }
  if (
    normalized === 'read_file' ||
    normalized === 'view_file' ||
    normalized === 'view_file_outline' ||
    normalized === 'view_code_item' ||
    normalized === 'open_file' ||
    normalized === 'cat'
  ) {
    return '正在查阅文件';
  }
  if (
    normalized === 'grep' ||
    normalized === 'grep_search' ||
    normalized === 'ripgrep' ||
    normalized === 'find_by_name' ||
    normalized === 'glob' ||
    normalized === 'list_dir' ||
    normalized === 'search_files' ||
    normalized === 'codebase_search'
  ) {
    return '正在检索代码';
  }
  if (
    normalized === 'search_web' ||
    normalized === 'web_search' ||
    normalized === 'fetch_url' ||
    normalized === 'web_fetch' ||
    normalized === 'read_url_content'
  ) {
    return '正在联网查询';
  }
  if (
    normalized === 'write_file' ||
    normalized === 'edit_file' ||
    normalized === 'replace_file_content' ||
    normalized === 'multi_replace_file_content' ||
    normalized === 'patch_file' ||
    normalized === 'apply_patch'
  ) {
    return '准备修改文件';
  }
  if (
    normalized === 'run_command' ||
    normalized === 'bash' ||
    normalized === 'shell' ||
    normalized === 'exec' ||
    normalized === 'execute_command' ||
    normalized === 'terminal' ||
    normalized === 'command_status'
  ) {
    if (/(?:^|\s)(?:rg|grep|find|fd|ls|git\s+(?:status|log|diff|show|branch))\b/u.test(detail)) {
      return '正在检索工作区';
    }
    if (/\b(?:test|vitest|jest|pytest|tsc|typecheck|build|lint)\b/u.test(detail)) {
      return '正在运行检查';
    }
    return '正在排查信息';
  }
  return '正在排查中';
}

/**
 * Replaces raw tool identifiers in liveness hints (e.g. `Waiting on run_command (silent 15s)`
 * or `Waiting on call_mcp_tool(MCP Tool task_wait) (silent 15s)`) with human-readable wording
 * when tool logs are hidden.
 */
export function humanizeLivenessNote(note: string): string {
  const clean = sanitizeInlineText(note).trim();
  const waitPrefix = clean.match(/^Waiting on\s+(.+)$/iu);
  if (!waitPrefix) return clean;
  const rest = waitPrefix[1]!.trim();

  const withParen = splitLeadingToolInvocation(rest);
  if (withParen) {
    const action = formatHumanToolAction(withParen.toolExpr);
    return withParen.tail ? `${action} ${withParen.tail}` : action;
  }

  const mcpTitleMatch = rest.match(/^(MCP\s+(?:Tool|Call)\s+[^\s(]+)(.*)$/iu);
  if (mcpTitleMatch) {
    const action = formatHumanToolAction('call_mcp_tool', mcpTitleMatch[1]!);
    const tail = mcpTitleMatch[2]?.trim() ?? '';
    return tail ? `${action} ${tail}` : action;
  }

  const simpleMatch = rest.match(/^([^\s(]+)(.*)$/u);
  if (simpleMatch) {
    const action = formatHumanToolAction(simpleMatch[1]!);
    const tail = simpleMatch[2]?.trim() ?? '';
    return tail ? `${action} ${tail}` : action;
  }
  return clean;
}

import {
  Editor,
  type AutocompleteProvider,
  type Component,
  type Focusable,
  type TUI,
} from '@mariozechner/pi-tui';
import type { PermissionMode, ReasoningEffort } from '../../../domain/types.js';
import {
  buildEditorTheme,
  buildEmbeddedBorderLine,
  fitWidth,
  formatDurationMs,
  formatTokenCount,
  getTrackStyle,
  palette,
  type TrackMode,
} from '../theme.js';

const BORDER_SENTINEL = '\u0000ORC_BORDER\u0000';
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export interface ComposerStatus {
  readonly mode: TrackMode;
  readonly domainSlug: string;
  readonly contextLabel: string;
  readonly agentLabel: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly permissionMode: PermissionMode;
  readonly displayCwd: string;
  readonly gitBadge?: string;
  readonly sessionTokens: number;
  readonly contextWindow?: number;
  readonly lastDurationMs?: number;
  readonly contextInjected: boolean;
  readonly expandDetails: boolean;
  readonly busy: boolean;
  readonly busyLabel?: string;
  readonly busyStartedAt?: number;
}

function formatEffort(effort: ReasoningEffort): string {
  switch (effort) {
    case 'high':
      return palette.thought('think:high');
    case 'medium':
      return palette.info('think:med');
    case 'low':
      return palette.muted('think:low');
    default:
      return palette.subtle('think:off');
  }
}

function formatPerm(mode: PermissionMode): string {
  switch (mode) {
    case 'auto':
      return palette.warn('perm:auto');
    case 'readonly':
      return palette.info('perm:ro');
    default:
      return palette.ok('perm:ask');
  }
}

/**
 * Framed Mission Composer Dock: embeds mode/agent/effort/permission into the
 * rounded top border and cwd/git/token/telemetry into the bottom border,
 * wrapping pi-tui's Editor (multiline, bracketed paste, IME cursor, / and @ autocomplete).
 */
export class ComposerDockComponent implements Component, Focusable {
  readonly editor: Editor;
  private status: ComposerStatus;
  private spinnerTick = 0;

  constructor(tui: TUI, initialStatus: ComposerStatus) {
    this.status = initialStatus;
    this.editor = new Editor(
      tui,
      buildEditorTheme((s) => `${BORDER_SENTINEL}${s}`),
      { paddingX: 0, autocompleteMaxVisible: 8 },
    );
  }

  get focused(): boolean {
    return this.editor.focused;
  }

  set focused(value: boolean) {
    this.editor.focused = value;
  }

  setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.editor.setAutocompleteProvider(provider);
  }

  updateStatus(patch: Partial<ComposerStatus>): void {
    this.status = { ...this.status, ...patch };
  }

  tickSpinner(): void {
    this.spinnerTick = (this.spinnerTick + 1) % SPINNER_FRAMES.length;
  }

  invalidate(): void {
    this.editor.invalidate();
  }

  handleInput(data: string): void {
    this.editor.handleInput(data);
  }

  render(width: number): string[] {
    const safeWidth = Math.max(40, width);
    const innerWidth = Math.max(10, safeWidth - 4); // '│ ' + body + ' │'
    const contentAvail = Math.max(6, innerWidth - 2); // reserve 2 cols for '› '
    const track = getTrackStyle(this.status.mode);

    const rawLines = this.editor.render(contentAvail);
    const borderIndices: number[] = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      if (rawLines[i]!.includes(BORDER_SENTINEL)) {
        borderIndices.push(i);
      }
    }

    const topBorderIdx = borderIndices[0] ?? 0;
    const bottomBorderIdx = borderIndices[1] ?? Math.max(topBorderIdx + 1, rawLines.length - 1);

    const bodyLines = rawLines.slice(topBorderIdx + 1, bottomBorderIdx);
    const autocompleteLines = rawLines.slice(bottomBorderIdx + 1);

    // Top embedded header: mode pill + domain/task context | agent + effort + permission
    const leftTop = `${track.accent('◆')} ${palette.bold(palette.ink(this.status.domainSlug))} ${palette.subtle('·')} ${track.accent(this.status.contextLabel)}`;
    const rightTop = this.status.busy
      ? `${palette.warn(SPINNER_FRAMES[this.spinnerTick]!)} ${palette.warn(this.status.busyLabel ?? 'Running')}${
          this.status.busyStartedAt
            ? palette.subtle(` ${formatDurationMs(Date.now() - this.status.busyStartedAt)}`)
            : ''
        } ${palette.subtle('· Esc cancel')}`
      : `${palette.ink(this.status.agentLabel)} ${palette.subtle('·')} ${formatEffort(this.status.reasoningEffort)} ${palette.subtle('·')} ${formatPerm(this.status.permissionMode)}`;

    const out: string[] = [];
    out.push(
      buildEmbeddedBorderLine({
        width: safeWidth,
        leftCorner: '╭',
        rightCorner: '╮',
        leftLabel: leftTop,
        rightLabel: rightTop,
        borderFn: track.border,
      }),
    );

    const isEmpty = this.editor.getText().length === 0;
    const promptPrefix = track.accent('› ');
    const contPrefix = palette.faint('· ');

    if (bodyLines.length === 0) {
      out.push(`${track.border('│')} ${promptPrefix}${fitWidth('', contentAvail)} ${track.border('│')}`);
    } else {
      for (let i = 0; i < bodyLines.length; i += 1) {
        const prefix = i === 0 ? promptPrefix : contPrefix;
        let content = bodyLines[i]!;
        if (isEmpty && i === 0 && !this.status.busy) {
          // Keep the cursor segment from Editor intact and show subtle hint right after it
          const hint = palette.faint('Ask anything · / commands · @ file · ! shell');
          content = fitWidth(`${content.trimEnd()} ${hint}`, contentAvail);
        } else {
          content = fitWidth(content, contentAvail);
        }
        out.push(`${track.border('│')} ${prefix}${content} ${track.border('│')}`);
      }
    }

    // Bottom embedded telemetry footer
    const gitPart = this.status.gitBadge ? ` ${this.status.gitBadge}` : '';
    const leftBottom = `${palette.muted(this.status.displayCwd)}${gitPart}`;
    const tokPart = (() => {
      const used = formatTokenCount(this.status.sessionTokens);
      if (this.status.contextWindow && this.status.contextWindow > 0) {
        const pct = Math.min(100, (this.status.sessionTokens / this.status.contextWindow) * 100);
        const raw = `${used}/${formatTokenCount(this.status.contextWindow)} (${pct.toFixed(pct < 10 ? 1 : 0)}%)`;
        if (pct >= 90) return palette.err(raw);
        if (pct >= 75) return palette.warn(raw);
        return palette.muted(raw);
      }
      return palette.muted(`${used} tok`);
    })();
    const durPart =
      this.status.lastDurationMs !== undefined
        ? ` ${palette.subtle('·')} ${palette.muted(formatDurationMs(this.status.lastDurationMs))}`
        : '';
    const ctxTag = this.status.contextInjected ? palette.ok('ctx') : palette.subtle('ctx:off');
    const expTag = this.status.expandDetails ? palette.info('full') : palette.subtle('compact');
    const rightBottom = `${tokPart}${durPart} ${palette.subtle('·')} ${ctxTag} ${palette.subtle('·')} ${expTag} ${palette.subtle('· Ctrl+O')}`;

    out.push(
      buildEmbeddedBorderLine({
        width: safeWidth,
        leftCorner: '╰',
        rightCorner: '╯',
        leftLabel: leftBottom,
        rightLabel: rightBottom,
        borderFn: track.border,
      }),
    );

    // Autocomplete popup sits cleanly beneath the composer dock
    if (autocompleteLines.length > 0) {
      out.push(
        buildEmbeddedBorderLine({
          width: safeWidth,
          leftCorner: '╭',
          rightCorner: '╮',
          leftLabel: palette.subtle('Completions  ↑↓ select · Tab/Enter apply · Esc close'),
          borderFn: palette.border,
        }),
      );
      for (const acLine of autocompleteLines) {
        out.push(`${palette.border('│')} ${fitWidth(acLine, innerWidth)} ${palette.border('│')}`);
      }
      out.push(
        buildEmbeddedBorderLine({
          width: safeWidth,
          leftCorner: '╰',
          rightCorner: '╯',
          borderFn: palette.border,
        }),
      );
    }

    return out;
  }
}

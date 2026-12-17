import { matchesKey, wrapTextWithAnsi, type Component } from '@mariozechner/pi-tui';
import type { PermissionRequest } from 'harnix';
import { fitWidth, palette, renderPanel } from '../theme.js';

export type ApprovalOutcome = 'allow_once' | 'allow_kind' | 'deny';

const OPTIONS: ReadonlyArray<{
  readonly key: string;
  readonly outcome: ApprovalOutcome;
  readonly label: string;
  readonly desc: string;
}> = [
  { key: 'Y', outcome: 'allow_once', label: 'Allow once', desc: 'Approve only this single call' },
  { key: 'A', outcome: 'allow_kind', label: 'Allow kind in session', desc: 'Auto-allow same tool kind this session' },
  { key: 'N', outcome: 'deny', label: 'Deny', desc: 'Reject this action (Esc also denies)' },
];

/**
 * Interactive inline-overlay security approval card replacing raw `[y/a/n]` prompts.
 */
export class ApprovalCardComponent implements Component {
  private selectedIndex = 0;

  constructor(
    private readonly request: PermissionRequest,
    private readonly inferredKind: string,
    private readonly onDecision: (outcome: ApprovalOutcome) => void,
  ) {}

  invalidate(): void {
    // Stateless layout
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'up') || matchesKey(data, 'left') || data === 'k') {
      this.selectedIndex = (this.selectedIndex - 1 + OPTIONS.length) % OPTIONS.length;
      return;
    }
    if (matchesKey(data, 'down') || matchesKey(data, 'right') || data === 'j') {
      this.selectedIndex = (this.selectedIndex + 1) % OPTIONS.length;
      return;
    }
    if (matchesKey(data, 'enter')) {
      this.onDecision(OPTIONS[this.selectedIndex]!.outcome);
      return;
    }
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      this.onDecision('deny');
      return;
    }
    const lower = data.toLowerCase();
    if (lower === 'y') {
      this.onDecision('allow_once');
    } else if (lower === 'a') {
      this.onDecision('allow_kind');
    } else if (lower === 'n') {
      this.onDecision('deny');
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(48, width);
    const innerWidth = safeWidth - 4;
    const body: string[] = [];

    body.push(
      `${palette.subtle('Tool ')}${palette.bold(palette.ink(this.request.toolName))}  ${palette.subtle('Kind ')}${palette.warn(this.inferredKind)}${
        this.request.title ? `  ${palette.muted(this.request.title)}` : ''
      }`,
    );

    if (this.request.input !== undefined) {
      const formatted =
        typeof this.request.input === 'string'
          ? this.request.input
          : JSON.stringify(this.request.input, null, 2);
      const previewLines = formatted.split('\n').slice(0, 8);
      body.push('');
      for (const l of previewLines) {
        for (const wrapped of wrapTextWithAnsi(palette.code(l), Math.max(20, innerWidth - 2))) {
          body.push(`  ${wrapped}`);
        }
      }
      if (formatted.split('\n').length > 8) {
        body.push(palette.subtle('  … (truncated)'));
      }
    }

    body.push('');
    for (let i = 0; i < OPTIONS.length; i += 1) {
      const opt = OPTIONS[i]!;
      const active = i === this.selectedIndex;
      const badge = active ? palette.amberPill(` ${opt.key} `) : palette.surfacePill(` ${opt.key} `);
      const label = active ? palette.bold(palette.ink(opt.label)) : palette.muted(opt.label);
      const cursor = active ? palette.task('▸ ') : '  ';
      body.push(fitWidth(`${cursor}${badge} ${label}  ${palette.subtle(opt.desc)}`, innerWidth));
    }

    return renderPanel({
      width: safeWidth,
      lines: body,
      leftTitle: palette.bold(palette.warn('▲ Approval Required')),
      rightTitle: palette.subtle('Y / A / N · ↑↓ Enter'),
      borderFn: palette.task,
      paddingX: 1,
      opaqueBg: true,
    });
  }
}

import { matchesKey, wrapTextWithAnsi, type Component } from '@mariozechner/pi-tui';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { t } from '../../../i18n/index.js';
import { fitWidth, palette, renderPanel, sanitizeInlineText } from '../theme.js';

export interface ConfirmDialogOptions {
  readonly title: string;
  readonly subtitle?: string;
  readonly danger?: boolean;
  readonly warningBanner?: string;
  readonly details: readonly string[];
  readonly note?: string;
  readonly confirmLabel: string;
  readonly confirmDesc?: string;
  readonly cancelLabel: string;
  readonly cancelDesc?: string;
  readonly footer?: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly onChange: () => void;
}

/**
 * Interactive confirmation modal overlay for guarded actions (such as archiving a WorkSession).
 * When `danger` is true (e.g., archiving a running session), defaults focus to Cancel so
 * accidental Enter presses cannot interrupt active work without explicit selection or `y`.
 */
export class ConfirmDialogComponent implements Component, HeightAwareOverlay {
  /** 0 = confirm, 1 = cancel */
  private selectedIndex: 0 | 1;
  private maxHeightProvider: (() => number) | undefined;

  constructor(private readonly options: ConfirmDialogOptions) {
    this.selectedIndex = options.danger ? 1 : 0;
  }

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  isDanger(): boolean {
    return Boolean(this.options.danger);
  }

  getSelectedOption(): 'confirm' | 'cancel' {
    return this.selectedIndex === 0 ? 'confirm' : 'cancel';
  }

  invalidate(): void {
    // Recomputed per render
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.options.onCancel();
      return;
    }
    // Follow orc TUI keyboard contract: Ctrl+C never closes overlays.
    if (matchesKey(data, 'ctrl+c')) {
      return;
    }
    if (
      matchesKey(data, 'up') ||
      matchesKey(data, 'down') ||
      matchesKey(data, 'left') ||
      matchesKey(data, 'right') ||
      matchesKey(data, 'tab') ||
      data === 'j' ||
      data === 'k'
    ) {
      this.selectedIndex = this.selectedIndex === 0 ? 1 : 0;
      this.options.onChange();
      return;
    }
    if (matchesKey(data, 'enter')) {
      if (this.selectedIndex === 0) {
        this.options.onConfirm();
      } else {
        this.options.onCancel();
      }
      return;
    }
    if (data === 'y' || data === 'Y') {
      this.options.onConfirm();
      return;
    }
    if (data === 'n' || data === 'N') {
      this.options.onCancel();
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(20, width);
    const padX = safeWidth >= 24 ? 1 : 0;
    const innerWidth = Math.max(8, safeWidth - 2 - padX * 2);
    const maxTotalHeight = this.maxHeightProvider
      ? Math.max(9, Math.floor(this.maxHeightProvider()))
      : 20;
    const maxBodyLines = Math.max(5, maxTotalHeight - 2);

    const danger = Boolean(this.options.danger);
    const bodyLines: string[] = [];

    if (this.options.warningBanner) {
      const wrappedWarning = wrapTextWithAnsi(
        palette.bold(palette.err(sanitizeInlineText(this.options.warningBanner))),
        innerWidth,
      );
      for (const line of wrappedWarning) {
        bodyLines.push(fitWidth(line, innerWidth));
      }
      bodyLines.push(palette.border('─'.repeat(innerWidth)));
    }

    for (const detail of this.options.details) {
      const wrapped = wrapTextWithAnsi(palette.ink(sanitizeInlineText(detail)), innerWidth);
      for (const line of wrapped) {
        bodyLines.push(fitWidth(line, innerWidth));
      }
    }

    if (this.options.note) {
      const wrappedNote = wrapTextWithAnsi(
        (danger ? palette.warn : palette.subtle)(sanitizeInlineText(this.options.note)),
        innerWidth,
      );
      for (const line of wrappedNote) {
        bodyLines.push(fitWidth(line, innerWidth));
      }
    }

    const optionRows: string[] = [];
    optionRows.push(palette.border('─'.repeat(innerWidth)));

    const specs: ReadonlyArray<{
      readonly idx: 0 | 1;
      readonly key: string;
      readonly label: string;
      readonly desc?: string;
      readonly isDangerAction: boolean;
    }> = [
      {
        idx: 0,
        key: 'Y',
        label: this.options.confirmLabel,
        ...(this.options.confirmDesc ? { desc: this.options.confirmDesc } : {}),
        isDangerAction: danger,
      },
      {
        idx: 1,
        key: 'N',
        label: this.options.cancelLabel,
        ...(this.options.cancelDesc ? { desc: this.options.cancelDesc } : {}),
        isDangerAction: false,
      },
    ];

    for (const spec of specs) {
      const active = this.selectedIndex === spec.idx;
      const pointer = active ? (spec.isDangerAction ? palette.err('▸ ') : palette.task('▸ ')) : '  ';
      const keyBadge = spec.isDangerAction
        ? palette.bold(palette.err(`[${spec.key}]`))
        : palette.bold(palette.muted(`[${spec.key}]`));
      const labelStyled = spec.isDangerAction
        ? palette.bold(palette.err(sanitizeInlineText(spec.label)))
        : active
          ? palette.bold(palette.ink(sanitizeInlineText(spec.label)))
          : palette.ink(sanitizeInlineText(spec.label));
      const descStyled = spec.desc ? `  ${palette.subtle(sanitizeInlineText(spec.desc))}` : '';
      const row = fitWidth(`${pointer}${keyBadge} ${labelStyled}${descStyled}`, innerWidth);
      optionRows.push(active ? palette.selectedRow(row) : row);
    }

    // Budget info lines so option rows are always visible
    const infoBudget = Math.max(1, maxBodyLines - optionRows.length);
    const visibleInfo = bodyLines.slice(0, infoBudget);
    const lines = [...visibleInfo, ...optionRows];

    const titleText = sanitizeInlineText(this.options.title);
    const leftTitle = danger
      ? palette.bold(palette.err(titleText))
      : palette.bold(palette.task(`◆ ${titleText}`));
    const rightTitle = this.options.subtitle
      ? palette.subtle(sanitizeInlineText(this.options.subtitle))
      : undefined;
    const leftFooter = palette.subtle(this.options.footer ?? t('tui.archiveConfirm.footer'));

    return renderPanel({
      width: safeWidth,
      lines,
      leftTitle,
      ...(rightTitle ? { rightTitle } : {}),
      leftFooter,
      borderFn: danger ? palette.err : palette.task,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}

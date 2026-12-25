import { fuzzyFilter, matchesKey, type Component } from '@mariozechner/pi-tui';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { t } from '../../../i18n/index.js';
import { fitWidth, palette, renderPanel, sanitizeInlineText } from '../theme.js';

export interface PickerItem<T = string> {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly description?: string;
  readonly badge?: string;
  /** Optional extra searchable text (e.g. task problem) not shown in the compact row. */
  readonly searchText?: string;
  readonly value: T;
}

/**
 * Reusable interactive fuzzy-search overlay modal used by Ctrl+K Mode Switcher,
 * Ctrl+G Agent Picker, Ctrl+L Model Picker, and zero-argument $domain, $task, $session, $assign.
 */
export class FuzzyPickerModal<T = string> implements Component, HeightAwareOverlay {
  private query = '';
  private selectedIndex = 0;
  private filtered: PickerItem<T>[];
  private maxHeightProvider: (() => number) | undefined;

  constructor(
    private readonly title: string,
    private readonly items: readonly PickerItem<T>[],
    private readonly onSelect: (item: PickerItem<T>) => void,
    private readonly onCancel: () => void,
    private readonly onChange: () => void,
    private readonly subtitle?: string,
    initialQuery?: string,
    private readonly customFilter?: (
      items: readonly PickerItem<T>[],
      query: string,
    ) => PickerItem<T>[],
    initialSelectedId?: string,
  ) {
    this.filtered = [...items];
    if (initialQuery && initialQuery.trim()) {
      this.query = initialQuery.trim();
      this.refilter();
    }
    if (initialSelectedId) {
      const idx = this.filtered.findIndex((item) => item.id === initialSelectedId);
      if (idx >= 0) {
        this.selectedIndex = idx;
      }
    }
  }

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  invalidate(): void {
    // Recomputed per render
  }

  private refilter(): void {
    const q = this.query.trim();
    if (!q) {
      this.filtered = [...this.items];
    } else if (this.customFilter) {
      this.filtered = this.customFilter(this.items, q);
    } else {
      this.filtered = fuzzyFilter(
        [...this.items],
        q,
        (item) =>
          `${item.group} ${item.label} ${item.description ?? ''} ${item.badge ?? ''} ${item.searchText ?? ''}`,
      );
    }
    if (this.selectedIndex >= this.filtered.length) {
      this.selectedIndex = Math.max(0, this.filtered.length - 1);
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      this.onCancel();
      return;
    }
    if (matchesKey(data, 'enter')) {
      const picked = this.filtered[this.selectedIndex];
      if (picked) {
        this.onSelect(picked);
      } else {
        this.onCancel();
      }
      return;
    }
    if (matchesKey(data, 'up') || matchesKey(data, 'ctrl+p')) {
      if (this.filtered.length > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + this.filtered.length) % this.filtered.length;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'down') || matchesKey(data, 'ctrl+n')) {
      if (this.filtered.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % this.filtered.length;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'backspace')) {
      if (this.query.length > 0) {
        this.query = this.query.slice(0, -1);
        this.selectedIndex = 0;
        this.refilter();
        this.onChange();
      }
      return;
    }
    // Printable character input (exclude control chars and escape sequences)
    if (data.length > 0 && !data.startsWith('\x1b') && data.charCodeAt(0) >= 0x20) {
      this.query += data;
      this.selectedIndex = 0;
      this.refilter();
      this.onChange();
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(12, width);
    const padX = safeWidth >= 20 ? 1 : 0;
    const innerWidth = Math.max(4, safeWidth - 2 - padX * 2);
    const maxTotalHeight = this.maxHeightProvider ? Math.max(7, Math.floor(this.maxHeightProvider())) : 17;
    // Overhead: top/bottom border (2) + search prompt (1) + divider (1) = 4
    const listBudget = Math.max(1, Math.min(13, maxTotalHeight - 4));
    const lines: string[] = [];

    const searchPrompt = `${palette.chat('› ')}${
      this.query
        ? palette.ink(sanitizeInlineText(this.query))
        : palette.faint(t('tui.picker.placeholder'))
    }${palette.chat('_')}`;
    lines.push(fitWidth(searchPrompt, innerWidth));
    lines.push(palette.border('─'.repeat(innerWidth)));

    if (this.filtered.length === 0) {
      lines.push(fitWidth(palette.subtle(t('tui.picker.noMatches')), innerWidth));
    } else {
      const needsCounter = this.filtered.length > listBudget;
      const maxVisible = Math.max(1, needsCounter ? listBudget - 1 : listBudget);
      const start = Math.max(
        0,
        Math.min(this.selectedIndex - Math.floor(maxVisible / 2), this.filtered.length - maxVisible),
      );
      const visible = this.filtered.slice(start, start + maxVisible);

      for (let i = 0; i < visible.length; i += 1) {
        const item = visible[i]!;
        const absIdx = start + i;
        const active = absIdx === this.selectedIndex;
        const prefix = active ? palette.chat('▸ ') : '  ';
        const groupBadge = palette.surfacePill(` ${sanitizeInlineText(item.group)} `);
        const cleanLabel = sanitizeInlineText(item.label);
        const label = active ? palette.bold(palette.ink(cleanLabel)) : palette.ink(cleanLabel);
        const badge = item.badge ? ` ${palette.task(sanitizeInlineText(item.badge))}` : '';
        const desc = item.description ? ` ${palette.subtle(sanitizeInlineText(item.description))}` : '';
        const row = `${prefix}${groupBadge} ${label}${badge}${desc}`;
        lines.push(active ? palette.selectedRow(fitWidth(row, innerWidth)) : fitWidth(row, innerWidth));
      }

      if (this.filtered.length > maxVisible) {
        lines.push(
          fitWidth(
            palette.subtle(`  (${this.selectedIndex + 1}/${this.filtered.length})`),
            innerWidth,
          ),
        );
      }
    }

    return renderPanel({
      width: safeWidth,
      lines,
      leftTitle: palette.bold(palette.chat(`◆ ${sanitizeInlineText(this.title)}`)),
      ...(this.subtitle ? { rightTitle: palette.subtle(sanitizeInlineText(this.subtitle)) } : {}),
      leftFooter: `${palette.muted('↑↓')} ${palette.subtle(t('tui.picker.move'))}  ${palette.muted('Enter')} ${palette.subtle(t('tui.picker.select'))}  ${palette.muted('Esc')} ${palette.subtle(t('tui.picker.close'))}`,
      borderFn: palette.chat,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}

import { fuzzyFilter, matchesKey, type Component } from '@mariozechner/pi-tui';
import { fitWidth, palette, renderPanel } from '../theme.js';

export interface PickerItem<T = string> {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly description?: string;
  readonly badge?: string;
  readonly value: T;
}

/**
 * Reusable interactive fuzzy-search overlay modal used by Ctrl+K Mode Switcher,
 * Ctrl+G Agent Picker, Ctrl+L Model Picker, and zero-argument /domain, /task, /session, /assign.
 */
export class FuzzyPickerModal<T = string> implements Component {
  private query = '';
  private selectedIndex = 0;
  private filtered: PickerItem<T>[];

  constructor(
    private readonly title: string,
    private readonly items: readonly PickerItem<T>[],
    private readonly onSelect: (item: PickerItem<T>) => void,
    private readonly onCancel: () => void,
    private readonly onChange: () => void,
    private readonly subtitle?: string,
  ) {
    this.filtered = [...items];
  }

  invalidate(): void {
    // Recomputed per render
  }

  private refilter(): void {
    const q = this.query.trim();
    if (!q) {
      this.filtered = [...this.items];
    } else {
      this.filtered = fuzzyFilter(
        [...this.items],
        q,
        (item) => `${item.group} ${item.label} ${item.description ?? ''} ${item.badge ?? ''}`,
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
    const safeWidth = Math.max(50, width);
    const innerWidth = safeWidth - 4;
    const lines: string[] = [];

    const searchPrompt = `${palette.chat('› ')}${
      this.query
        ? palette.ink(this.query)
        : palette.faint('Type to filter…')
    }${palette.chat('_')}`;
    lines.push(fitWidth(searchPrompt, innerWidth));
    lines.push(palette.border('─'.repeat(innerWidth)));

    const maxVisible = 12;
    if (this.filtered.length === 0) {
      lines.push(fitWidth(palette.subtle('  No matching items'), innerWidth));
    } else {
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
        const groupBadge = palette.surfacePill(` ${item.group} `);
        const label = active ? palette.bold(palette.ink(item.label)) : palette.ink(item.label);
        const badge = item.badge ? ` ${palette.task(item.badge)}` : '';
        const desc = item.description ? ` ${palette.subtle(item.description)}` : '';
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
      leftTitle: palette.bold(palette.chat(`◆ ${this.title}`)),
      ...(this.subtitle ? { rightTitle: palette.subtle(this.subtitle) } : {}),
      leftFooter: `${palette.muted('↑↓')} ${palette.subtle('move')}  ${palette.muted('Enter')} ${palette.subtle('select')}  ${palette.muted('Esc')} ${palette.subtle('close')}`,
      borderFn: palette.chat,
      paddingX: 1,
      opaqueBg: true,
    });
  }
}

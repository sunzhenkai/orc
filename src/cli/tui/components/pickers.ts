import { matchesKey, type Component } from '@mariozechner/pi-tui';
import { filterByWeightedFields } from '../../../domain/fuzzy-search.js';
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

export interface PickerMultiSelectConfig<T = string> {
  readonly canToggle: (item: PickerItem<T>) => boolean;
  /** Optional guard when toggling a new item against already-selected items. Return reason text to block toggle. */
  readonly getIncompatibleReason?: (
    candidate: PickerItem<T>,
    selected: readonly PickerItem<T>[],
  ) => string | undefined;
  readonly onSubmitMultiple: (items: readonly PickerItem<T>[]) => void;
  readonly initialSelectedIds?: readonly string[];
}

/**
 * Reusable interactive fuzzy-search overlay modal used by Style Switcher,
 * $agent Agent Picker, $model Model Picker, and zero-argument $domain, $task, $session, $assign, $do.
 */
export class FuzzyPickerModal<T = string> implements Component, HeightAwareOverlay {
  private query = '';
  private selectedIndex = 0;
  private filtered: PickerItem<T>[];
  private maxHeightProvider: (() => number) | undefined;
  private readonly selectedIds = new Set<string>();
  private multiSelectNotice: string | undefined;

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
    private readonly multiSelect?: PickerMultiSelectConfig<T>,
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
    if (this.multiSelect?.initialSelectedIds && this.multiSelect.initialSelectedIds.length > 0) {
      const selectedItems: PickerItem<T>[] = [];
      for (const id of this.multiSelect.initialSelectedIds) {
        if (this.selectedIds.has(id)) continue;
        const item = this.items.find((it) => it.id === id);
        if (!item) continue;
        if (!this.multiSelect.canToggle(item)) continue;
        if (this.multiSelect.getIncompatibleReason?.(item, selectedItems)) continue;
        this.selectedIds.add(item.id);
        selectedItems.push(item);
      }
    }
  }

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  getSelectedIds(): readonly string[] {
    return [...this.selectedIds];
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
      this.filtered = filterByWeightedFields(this.items, q, (item) => [
        { text: item.label, weight: 1.0, allowBoundaryAcronym: true },
        { text: item.group, weight: 0.72, allowBoundaryAcronym: false },
        { text: item.badge ?? '', weight: 0.65, allowBoundaryAcronym: false },
        { text: item.description ?? '', weight: 0.55, allowBoundaryAcronym: false },
        { text: item.searchText ?? '', weight: 0.5, allowBoundaryAcronym: false },
      ]);
    }
    if (this.selectedIndex >= this.filtered.length) {
      this.selectedIndex = Math.max(0, this.filtered.length - 1);
    }
  }

  private toggleCurrentSelection(): void {
    if (!this.multiSelect) return;
    const current = this.filtered[this.selectedIndex];
    if (!current) return;
    if (this.selectedIds.has(current.id)) {
      this.selectedIds.delete(current.id);
      this.multiSelectNotice = undefined;
      this.onChange();
      return;
    }
    if (!this.multiSelect.canToggle(current)) {
      this.multiSelectNotice = '系统动作不可混入多选，按 Enter 可直接执行当前项。';
      this.onChange();
      return;
    }
    const existingSelected = this.items.filter((it) => this.selectedIds.has(it.id));
    const incompatible = this.multiSelect.getIncompatibleReason?.(current, existingSelected);
    if (incompatible) {
      this.multiSelectNotice = incompatible;
      this.onChange();
      return;
    }
    this.selectedIds.add(current.id);
    this.multiSelectNotice = undefined;
    this.onChange();
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.onCancel();
      return;
    }
    if (matchesKey(data, 'ctrl+c')) {
      if (this.query.length > 0) {
        this.query = '';
        this.selectedIndex = 0;
        this.multiSelectNotice = undefined;
        this.refilter();
        this.onChange();
      }
      return;
    }
    if (this.multiSelect && matchesKey(data, 'tab')) {
      this.toggleCurrentSelection();
      return;
    }
    if (this.multiSelect && data === ' ' && this.query.length === 0) {
      this.toggleCurrentSelection();
      return;
    }
    if (matchesKey(data, 'enter')) {
      if (this.multiSelect && this.selectedIds.size > 0) {
        const pickedItems = this.items.filter((it) => this.selectedIds.has(it.id));
        if (pickedItems.length > 0) {
          this.multiSelect.onSubmitMultiple(pickedItems);
          return;
        }
      }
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
        const chars = [...this.query];
        chars.pop();
        this.query = chars.join('');
        this.selectedIndex = 0;
        this.multiSelectNotice = undefined;
        this.refilter();
        this.onChange();
      } else if (this.multiSelect && this.selectedIds.size > 0) {
        this.selectedIds.clear();
        this.multiSelectNotice = undefined;
        this.onChange();
      }
      return;
    }
    // Printable character input (exclude control chars and escape sequences)
    if (data.length > 0 && !data.startsWith('\x1b') && data.charCodeAt(0) >= 0x20) {
      this.query += data;
      this.selectedIndex = 0;
      this.multiSelectNotice = undefined;
      this.refilter();
      this.onChange();
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(12, width);
    const padX = safeWidth >= 20 ? 1 : 0;
    const innerWidth = Math.max(4, safeWidth - 2 - padX * 2);
    const maxTotalHeight = this.maxHeightProvider ? Math.max(7, Math.floor(this.maxHeightProvider())) : 17;
    const noticeRows = this.multiSelectNotice ? 1 : 0;
    // Overhead: top/bottom border (2) + search prompt (1) + divider (1) + optional notice (0|1)
    const listBudget = Math.max(1, maxTotalHeight - 4 - noticeRows);
    const lines: string[] = [];

    const searchPrompt = `${palette.chat('› ')}${
      this.query
        ? palette.ink(sanitizeInlineText(this.query))
        : palette.faint(this.multiSelect ? t('tui.picker.placeholderMulti') : t('tui.picker.placeholder'))
    }${palette.chat('_')}`;
    lines.push(fitWidth(searchPrompt, innerWidth));
    lines.push(palette.border('─'.repeat(innerWidth)));
    if (this.multiSelectNotice) {
      lines.push(
        fitWidth(
          `${palette.warn('▲')} ${palette.warn(sanitizeInlineText(this.multiSelectNotice))}`,
          innerWidth,
        ),
      );
    }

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
        const checkPrefix = this.multiSelect
          ? this.selectedIds.has(item.id)
            ? `${palette.bold(palette.ok('[✓]'))} `
            : this.multiSelect.canToggle(item)
              ? `${palette.subtle('[ ]')} `
              : `${palette.faint(' · ')} `
          : '';
        const groupBadge = palette.surfacePill(` ${sanitizeInlineText(item.group)} `);
        const cleanLabel = sanitizeInlineText(item.label);
        const label = active ? palette.bold(palette.ink(cleanLabel)) : palette.ink(cleanLabel);
        const badge = item.badge ? ` ${palette.task(sanitizeInlineText(item.badge))}` : '';
        const desc = item.description ? ` ${palette.subtle(sanitizeInlineText(item.description))}` : '';
        const row = `${prefix}${checkPrefix}${groupBadge} ${label}${badge}${desc}`;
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

    const targetInnerLines = 2 + noticeRows + listBudget;
    while (lines.length < targetInnerLines) {
      lines.push('');
    }

    const rightTitle =
      this.multiSelect && this.selectedIds.size > 0
        ? palette.ok(t('tui.picker.selectedSummary', { count: this.selectedIds.size }))
        : this.subtitle
          ? palette.subtle(sanitizeInlineText(this.subtitle))
          : undefined;
    const leftFooter = this.multiSelect
      ? `${palette.muted('↑↓')} ${palette.subtle(t('tui.picker.move'))}  ${palette.muted('Tab/Space')} ${palette.subtle(t('tui.picker.multi'))}  ${palette.muted('Enter')} ${palette.subtle(this.selectedIds.size > 0 ? t('tui.picker.submitCount', { count: this.selectedIds.size }) : t('tui.picker.run'))}  ${palette.muted('Esc')} ${palette.subtle(t('tui.picker.close'))}`
      : `${palette.muted('↑↓')} ${palette.subtle(t('tui.picker.move'))}  ${palette.muted('Enter')} ${palette.subtle(t('tui.picker.select'))}  ${palette.muted('Esc')} ${palette.subtle(t('tui.picker.close'))}`;
    const rightFooter =
      this.filtered.length > 0
        ? palette.subtle(`(${this.selectedIndex + 1}/${this.filtered.length})`)
        : undefined;

    return renderPanel({
      width: safeWidth,
      lines,
      leftTitle: palette.bold(palette.chat(`◆ ${sanitizeInlineText(this.title)}`)),
      ...(rightTitle ? { rightTitle } : {}),
      leftFooter,
      ...(rightFooter ? { rightFooter } : {}),
      borderFn: palette.chat,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}

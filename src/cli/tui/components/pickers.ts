import { matchesKey, truncateToWidth, visibleWidth, type Component } from '@mariozechner/pi-tui';
import { filterByWeightedFields } from '../../../domain/fuzzy-search.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { t } from '../../../i18n/index.js';
import { fitWidth, palette, renderPanel, sanitizeInlineText } from '../theme.js';

export interface PickerItem<T = string> {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  /** Short secondary label aligned in its own column after `label` (rendered in `palette.muted`). */
  readonly subtitle?: string;
  /** Structured primary metadata (e.g. model binding, fallback chain, spec, URL) rendered with clear contrast. */
  readonly meta?: string;
  /** Full untruncated description/context displayed in the bottom detail inspector strip when highlighted. */
  readonly detail?: string;
  readonly description?: string;
  readonly badge?: string;
  /** Optional extra searchable text (e.g. task problem) not shown in the compact row. */
  readonly searchText?: string;
  /** Renders a thin horizontal hairline divider (`─`) above this item when not the first visible row. */
  readonly separatorBefore?: boolean;
  /** Action/navigation rows do not distort aligned column widths of regular data rows. */
  readonly kind?: 'item' | 'action';
  readonly value: T;
}

export interface FuzzyPickerOptions {
  /** Force-show the fixed-height bottom detail inspector strip even if no item provides `detail`. */
  readonly showDetailBar?: boolean;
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

interface PickerColumnLayout {
  readonly groupWidth: number;
  readonly labelWidth: number;
  readonly subtitleWidth: number;
  readonly badgeWidth: number;
  readonly colGap: string;
  readonly hasTrailingColumns: boolean;
}

const SELECTED_ROW_BG_CODE = '\x1b[48;2;43;59;87m';

function padColumn(text: string, width: number): string {
  if (width <= 0) return '';
  const clean = sanitizeInlineText(text);
  const vis = visibleWidth(clean);
  if (vis > width) {
    const clipped = truncateToWidth(clean, width, '…', false);
    const clippedVis = visibleWidth(clipped);
    return clipped + ' '.repeat(Math.max(0, width - clippedVis));
  }
  return clean + ' '.repeat(width - vis);
}

function applySelectedRowHighlight(fitted: string): string {
  const probe = palette.selectedRow(' ');
  if (!probe.includes(SELECTED_ROW_BG_CODE)) {
    return palette.selectedRow(fitted);
  }
  // Restore selectedRow background after nested pills (\x1b[49m) and full resets (\x1b[0m / \x1b[m)
  // emitted by truncateToWidth so trailing ellipsis and padding spaces keep the highlight fill.
  return palette.selectedRow(
    fitted.replace(/\x1b\[(?:49|0?)m/gu, (match) =>
      match === '\x1b[49m' ? SELECTED_ROW_BG_CODE : `${match}${SELECTED_ROW_BG_CODE}`,
    ),
  );
}

function formatMetaSegment(segment: string, isPrimary: boolean, active: boolean): string {
  const parts = segment.split(' · ');
  const primaryFn = isPrimary
    ? active
      ? palette.code
      : palette.chat
    : active
      ? palette.ink
      : palette.muted;
  const secondaryFn = active ? palette.ink : palette.muted;
  const dotSep = active ? palette.muted(' · ') : palette.subtle(' · ');

  return parts
    .map((part, idx) => (idx === 0 ? primaryFn(part) : secondaryFn(part)))
    .join(dotSep);
}

function formatMeta(rawMeta: string, active: boolean): string {
  const clean = sanitizeInlineText(rawMeta);
  if (!clean) return '';
  if (!clean.includes('→')) {
    return formatMetaSegment(clean, true, active);
  }
  const arrowSep = active ? palette.muted(' → ') : palette.subtle(' → ');
  const leadingArrowMatch = clean.match(/^→\s*/u);
  const rest = leadingArrowMatch ? clean.slice(leadingArrowMatch[0].length) : clean;
  const leadingPrefix = leadingArrowMatch
    ? active
      ? palette.muted('→ ')
      : palette.subtle('→ ')
    : '';
  const chain = rest.split(/\s*→\s*/u);
  return (
    leadingPrefix +
    chain.map((seg, idx) => formatMetaSegment(seg, idx === 0, active)).join(arrowSep)
  );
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
  private readonly hasDetailBar: boolean;
  private readonly totalItemRows: number;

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
    private readonly options?: FuzzyPickerOptions,
  ) {
    this.hasDetailBar =
      this.options?.showDetailBar === true ||
      this.items.some((item) => Boolean(item.detail && item.detail.trim().length > 0));
    let unfilteredRows = 0;
    for (let i = 0; i < this.items.length; i += 1) {
      if (i > 0 && this.items[i]!.separatorBefore) {
        unfilteredRows += 1;
      }
      unfilteredRows += 1;
    }
    this.totalItemRows = Math.max(1, unfilteredRows);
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
        { text: item.subtitle ?? '', weight: 0.85, allowBoundaryAcronym: true },
        { text: item.group, weight: 0.72, allowBoundaryAcronym: false },
        { text: item.meta ?? '', weight: 0.68, allowBoundaryAcronym: false },
        { text: item.badge ?? '', weight: 0.65, allowBoundaryAcronym: false },
        { text: item.description ?? '', weight: 0.55, allowBoundaryAcronym: false },
        { text: item.detail ?? '', weight: 0.52, allowBoundaryAcronym: false },
        { text: item.searchText ?? '', weight: 0.5, allowBoundaryAcronym: false },
      ]);
    }
    if (this.selectedIndex >= this.filtered.length) {
      this.selectedIndex = Math.max(0, this.filtered.length - 1);
    }
  }

  private computeColumnLayout(innerWidth: number, checkWidth: number): PickerColumnLayout {
    const prefixWidth = 2;
    const groupCap = innerWidth < 36 ? 6 : 12;
    const maxGroupRaw = this.items.reduce(
      (max, item) => Math.max(max, visibleWidth(sanitizeInlineText(item.group))),
      0,
    );
    const groupWidth = Math.min(groupCap, maxGroupRaw);
    const groupSlotWidth = groupWidth > 0 ? groupWidth + 3 : 0;
    const contentWidth = Math.max(4, innerWidth - prefixWidth - checkWidth - groupSlotWidth);

    const dataItems = this.items.filter((item) => item.kind !== 'action');
    const sampleItems = dataItems.length > 0 ? dataItems : this.items;

    let rawLabelMax = 0;
    let rawSubtitleMax = 0;
    let rawBadgeMax = 0;
    let rawMetaMax = 0;
    let rawTailMax = 0;
    let hasMetaOrDesc = false;

    for (const item of sampleItems) {
      rawLabelMax = Math.max(rawLabelMax, visibleWidth(sanitizeInlineText(item.label)));
      if (item.subtitle) {
        rawSubtitleMax = Math.max(rawSubtitleMax, visibleWidth(sanitizeInlineText(item.subtitle)));
      }
      if (item.badge) {
        rawBadgeMax = Math.max(rawBadgeMax, visibleWidth(sanitizeInlineText(item.badge)));
      }
      if (item.meta) {
        const metaW = visibleWidth(sanitizeInlineText(item.meta));
        rawMetaMax = Math.max(rawMetaMax, metaW);
        rawTailMax = Math.max(rawTailMax, metaW);
      }
      if (item.description) {
        const descW = visibleWidth(sanitizeInlineText(item.description));
        rawTailMax = Math.max(
          rawTailMax,
          item.meta ? visibleWidth(sanitizeInlineText(item.meta)) + 2 + descW : descW,
        );
      }
      if (item.meta || item.description) {
        hasMetaOrDesc = true;
      }
    }

    const hasTrailingColumns = rawSubtitleMax > 0 || rawBadgeMax > 0 || hasMetaOrDesc;
    if (!hasTrailingColumns) {
      return {
        groupWidth,
        labelWidth: contentWidth,
        subtitleWidth: 0,
        badgeWidth: 0,
        colGap: ' ',
        hasTrailingColumns: false,
      };
    }

    let subtitleWidth = rawSubtitleMax > 0 ? Math.min(rawSubtitleMax, 16) : 0;
    let badgeWidth = rawBadgeMax > 0 ? Math.min(rawBadgeMax, 16) : 0;
    const labelRatio = subtitleWidth > 0 ? 0.34 : badgeWidth > 0 ? 0.39 : 0.45;
    const labelCap = Math.max(8, Math.floor(innerWidth * labelRatio));
    let labelWidth = Math.min(rawLabelMax, labelCap);

    const calcFixedTotal = (gW: number) =>
      labelWidth +
      (subtitleWidth > 0 ? gW + subtitleWidth : 0) +
      (badgeWidth > 0 ? gW + badgeWidth : 0) +
      (hasMetaOrDesc ? gW : 0);

    let colGap = innerWidth >= 60 ? '  ' : ' ';
    if (colGap.length > 1 && rawMetaMax > 0 && calcFixedTotal(colGap.length) + rawMetaMax > contentWidth) {
      colGap = ' ';
    }
    const gapW = colGap.length;

    // Reclaim unused right-edge slack for truncated labels, then subtitles, when tail content fits comfortably
    if (labelWidth < rawLabelMax) {
      const slack = contentWidth - (calcFixedTotal(gapW) + rawTailMax);
      if (slack > 0) {
        labelWidth = Math.min(rawLabelMax, labelWidth + slack);
      }
    }
    if (subtitleWidth > 0 && subtitleWidth < rawSubtitleMax) {
      const slack = contentWidth - (calcFixedTotal(gapW) + rawTailMax);
      if (slack > 0) {
        subtitleWidth = Math.min(rawSubtitleMax, subtitleWidth + slack);
      }
    }

    const baseTailReserve = hasMetaOrDesc
      ? Math.min(
          rawTailMax,
          contentWidth >= 72 ? 32 : contentWidth >= 50 ? 22 : contentWidth >= 36 ? 12 : 0,
        )
      : 0;
    const metaTailReserve =
      rawMetaMax > 0 ? Math.min(rawMetaMax, Math.floor(contentWidth * 0.54)) : 0;
    const minTailReserve = Math.min(rawTailMax, Math.max(baseTailReserve, metaTailReserve));
    const availForFixedCols = Math.max(4, contentWidth - minTailReserve);

    const fixedTotal = () => calcFixedTotal(gapW);

    // Compress over-wide labels down to a readable floor before shrinking subtitles or badges
    const labelFloor = Math.min(labelWidth, 16);
    if (fixedTotal() > availForFixedCols && labelWidth > labelFloor) {
      const overflow = fixedTotal() - availForFixedCols;
      labelWidth = Math.max(labelFloor, labelWidth - overflow);
    }

    if (fixedTotal() > availForFixedCols && subtitleWidth > 0) {
      const overflow = fixedTotal() - availForFixedCols;
      if (contentWidth < 36 || subtitleWidth - overflow < 4) {
        subtitleWidth = 0;
      } else {
        subtitleWidth -= overflow;
      }
    }

    if (fixedTotal() > availForFixedCols && badgeWidth > 0) {
      const overflow = fixedTotal() - availForFixedCols;
      if (contentWidth < 28 || badgeWidth - overflow < 4) {
        badgeWidth = 0;
      } else {
        badgeWidth -= overflow;
      }
    }

    if (fixedTotal() > availForFixedCols) {
      const overflow = fixedTotal() - availForFixedCols;
      labelWidth = Math.max(4, labelWidth - overflow);
    }

    return {
      groupWidth,
      labelWidth,
      subtitleWidth,
      badgeWidth,
      colGap,
      hasTrailingColumns: true,
    };
  }

  private computeVisibleWindow(listBudget: number): { start: number; end: number } {
    const count = this.filtered.length;
    if (count === 0 || listBudget <= 0) {
      return { start: 0, end: 0 };
    }

    const sel = Math.max(0, Math.min(this.selectedIndex, count - 1));
    let start = sel;
    let end = sel + 1;
    let usedLines = 1;
    let aboveLines = 0;
    const targetAbove = Math.floor((listBudget - 1) / 2);

    // 1. Expand upward toward centered position
    while (start > 0) {
      const cost = 1 + (this.filtered[start]?.separatorBefore ? 1 : 0);
      if (aboveLines + cost > targetAbove || usedLines + cost > listBudget) break;
      start -= 1;
      aboveLines += cost;
      usedLines += cost;
    }

    // 2. Expand downward to fill remaining viewport
    while (end < count) {
      const cost = 1 + (this.filtered[end]?.separatorBefore ? 1 : 0);
      if (usedLines + cost > listBudget) break;
      end += 1;
      usedLines += cost;
    }

    // 3. If bottom reached early, use leftover budget to show more items above
    while (start > 0) {
      const cost = 1 + (this.filtered[start]?.separatorBefore ? 1 : 0);
      if (usedLines + cost > listBudget) break;
      start -= 1;
      usedLines += cost;
    }

    return { start, end };
  }

  private renderItemRow(
    item: PickerItem<T>,
    active: boolean,
    innerWidth: number,
    layout: PickerColumnLayout,
  ): string {
    const prefix = active ? palette.chat('▸ ') : '  ';
    const checkPrefix = this.multiSelect
      ? this.selectedIds.has(item.id)
        ? `${palette.bold(palette.ok('[✓]'))} `
        : this.multiSelect.canToggle(item)
          ? `${palette.subtle('[ ]')} `
          : `${palette.faint(' · ')} `
      : '';
    const groupPart =
      layout.groupWidth > 0
        ? `${palette.surfacePill(` ${padColumn(item.group, layout.groupWidth)} `)} `
        : '';

    const cleanLabel = sanitizeInlineText(item.label);
    const hasOwnTrailing = Boolean(item.subtitle || item.badge || item.meta || item.description);
    const isAction = item.kind === 'action';

    let body: string;
    if (isAction || !layout.hasTrailingColumns || !hasOwnTrailing) {
      const styledLabel = active
        ? palette.bold(palette.brightInk(cleanLabel))
        : palette.ink(cleanLabel);
      const parts: string[] = [styledLabel];
      if (item.subtitle) {
        const cleanSub = sanitizeInlineText(item.subtitle);
        parts.push(active ? palette.ink(cleanSub) : palette.muted(cleanSub));
      }
      if (item.badge) {
        parts.push(palette.task(sanitizeInlineText(item.badge)));
      }
      if (item.meta) {
        parts.push(formatMeta(item.meta, active));
      }
      if (item.description) {
        const cleanDesc = sanitizeInlineText(item.description);
        parts.push(active ? palette.muted(cleanDesc) : palette.subtle(cleanDesc));
      }
      body = parts.join(isAction ? layout.colGap : ' ');
    } else {
      const paddedLabel = padColumn(cleanLabel, layout.labelWidth);
      const styledLabel = active
        ? palette.bold(palette.brightInk(paddedLabel))
        : palette.ink(paddedLabel);

      const hasAfterSubtitle = Boolean(item.badge || item.meta || item.description);
      const hasAfterBadge = Boolean(item.meta || item.description);

      const segments: string[] = [styledLabel];

      if (layout.subtitleWidth > 0) {
        if (item.subtitle) {
          const paddedSub = padColumn(item.subtitle, layout.subtitleWidth);
          segments.push(active ? palette.ink(paddedSub) : palette.muted(paddedSub));
        } else if (hasAfterSubtitle) {
          segments.push(' '.repeat(layout.subtitleWidth));
        }
      }

      if (layout.badgeWidth > 0) {
        if (item.badge) {
          const paddedBadge = padColumn(item.badge, layout.badgeWidth);
          segments.push(palette.task(paddedBadge));
        } else if (hasAfterBadge) {
          segments.push(' '.repeat(layout.badgeWidth));
        }
      }

      if (item.meta) {
        segments.push(formatMeta(item.meta, active));
      }

      if (item.description) {
        const cleanDesc = sanitizeInlineText(item.description);
        segments.push(active ? palette.muted(cleanDesc) : palette.subtle(cleanDesc));
      }

      body = segments.join(layout.colGap);
    }

    const row = `${prefix}${checkPrefix}${groupPart}${body}`;
    const fitted = fitWidth(row, innerWidth);
    return active ? applySelectedRowHighlight(fitted) : fitted;
  }

  private renderDetailLine(innerWidth: number): string {
    const active = this.filtered[this.selectedIndex];
    if (!active) {
      return fitWidth('', innerWidth);
    }
    const cleanDetail = active.detail ? sanitizeInlineText(active.detail).trim() : '';
    if (cleanDetail) {
      return fitWidth(`${palette.info('ℹ')} ${palette.ink(cleanDetail)}`, innerWidth);
    }
    const fallbackParts = [active.label, active.subtitle, active.meta, active.description]
      .map((part) => (part ? sanitizeInlineText(part).trim() : ''))
      .filter((part) => part.length > 0);
    if (fallbackParts.length === 0) {
      return fitWidth('', innerWidth);
    }
    return fitWidth(`${palette.subtle('ℹ')} ${palette.muted(fallbackParts.join(' · '))}`, innerWidth);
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
    // Overhead: top/bottom border (2) + search prompt (1) + divider (1) + optional notice (0|1) + optional detail bar (0|2)
    const detailReserveNotice = this.multiSelect ? 1 : 0;
    const detailRows = this.hasDetailBar && maxTotalHeight - 4 - detailReserveNotice >= 3 ? 2 : 0;
    const maxBodyRows = Math.max(1, maxTotalHeight - 4 - detailRows);
    const minBodyRows = this.multiSelect && maxBodyRows >= 2 ? 2 : 1;
    const stableBodyRows = Math.min(maxBodyRows, Math.max(minBodyRows, this.totalItemRows));
    const listBudget = Math.max(1, stableBodyRows - noticeRows);
    const checkWidth = this.multiSelect ? 4 : 0;
    const layout = this.computeColumnLayout(innerWidth, checkWidth);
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
      const { start, end } = this.computeVisibleWindow(listBudget);
      for (let i = start; i < end; i += 1) {
        const item = this.filtered[i]!;
        if (i > start && item.separatorBefore) {
          lines.push(palette.border('─'.repeat(innerWidth)));
        }
        const active = i === this.selectedIndex;
        lines.push(this.renderItemRow(item, active, innerWidth, layout));
      }
    }

    const targetListEnd = 2 + stableBodyRows;
    while (lines.length < targetListEnd) {
      lines.push('');
    }
    if (lines.length > targetListEnd) {
      lines.length = targetListEnd;
    }

    if (detailRows === 2) {
      lines.push(palette.border('─'.repeat(innerWidth)));
      lines.push(this.renderDetailLine(innerWidth));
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

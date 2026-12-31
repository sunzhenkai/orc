import {
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from '@mariozechner/pi-tui';
import {
  formatTokenUsageCompact,
  formatTokenUsageDetailed,
} from '../../../domain/token-usage.js';
import {
  formatBalanceMetric,
  formatCurrencyAmount,
  formatResetCountdown,
  renderRemainingBar,
  type LocalTokenUsageReport,
  type UsageCommandScope,
  type UsageLocalStatsMetric,
  type UsageQueryStatus,
  type UsageReport,
  type UsageTargetReport,
  type UsageWindowMetric,
} from '../../../domain/usage-command.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { MOUSE_WHEEL_SCROLL_LINES, parseMouseInput } from '../mouse.js';
import { fitWidth, palette, renderPanel, sanitizeInlineText } from '../theme.js';

export type UsageTabKind = 'overview' | 'target' | 'local';

export interface UsageOverlayTab {
  readonly id: string;
  readonly kind: UsageTabKind;
  readonly label: string;
  readonly target?: UsageTargetReport;
}

export interface UsageOverlayOptions {
  readonly initialScope?: UsageCommandScope;
  readonly initialTargetId?: string;
  readonly includeAll?: boolean;
  readonly onlyUsed?: boolean;
  readonly loading?: boolean;
  readonly report?: UsageReport;
  readonly localUsage?: LocalTokenUsageReport;
  readonly localLoading?: boolean;
  readonly onClose: () => void;
  readonly onChange: () => void;
  readonly onRefresh?: () => void;
  readonly onOptionsChange?: (opts: {
    readonly includeAll: boolean;
    readonly onlyUsed: boolean;
  }) => void;
  readonly onLoadLocal?: () => void;
  readonly onDispose?: () => void;
  readonly now?: () => Date;
}

interface OverviewRowEntry {
  readonly target: UsageTargetReport;
  readonly tabIndex: number;
  readonly lineIndex: number;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function formatPercentShort(pct: number): string {
  const clamped = clampPercent(pct);
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

function formatCompactCount(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs < 1000) {
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }
  if (abs < 1_000_000) {
    return `${(value / 1000).toFixed(1).replace(/\.0$/u, '')}k`;
  }
  return `${(value / 1_000_000).toFixed(2).replace(/\.00$/u, '').replace(/(\.\d)0$/u, '$1')}M`;
}

function formatVerifiableUsd(amount: number): string {
  if (amount > 0 && amount < 0.01) {
    return `$${amount.toFixed(4)}`;
  }
  return formatCurrencyAmount(amount, 'USD');
}

function getWindowRemainingPercent(metric: UsageWindowMetric): number | undefined {
  if (metric.remainingPercent !== undefined) {
    return clampPercent(metric.remainingPercent);
  }
  if (metric.usedPercent !== undefined) {
    return clampPercent(100 - metric.usedPercent);
  }
  return undefined;
}

function colorForRemainingPercent(remainingPct: number): (s: string) => string {
  if (remainingPct >= 50) return palette.ok;
  if (remainingPct >= 20) return palette.warn;
  return palette.err;
}

function renderColoredRemainingBar(remainingPct: number, barWidth: number): string {
  const clamped = clampPercent(remainingPct);
  const colorFn = colorForRemainingPercent(clamped);
  return colorFn(renderRemainingBar(clamped, barWidth));
}

function statusIcon(status: UsageQueryStatus): string {
  switch (status) {
    case 'ok':
      return palette.ok('●');
    case 'local_only':
      return palette.chat('◐');
    case 'auth_error':
    case 'entitlement_error':
      return palette.warn('✗');
    case 'error':
      return palette.err('✗');
    case 'unsupported':
    case 'disabled':
      return palette.muted('○');
  }
}

function statusIconPlain(status: UsageQueryStatus): string {
  switch (status) {
    case 'ok':
      return '●';
    case 'local_only':
      return '◐';
    case 'auth_error':
    case 'entitlement_error':
    case 'error':
      return '✗';
    case 'unsupported':
    case 'disabled':
      return '○';
  }
}

function statusColorFn(status: UsageQueryStatus): (s: string) => string {
  switch (status) {
    case 'ok':
      return palette.ok;
    case 'local_only':
      return palette.chat;
    case 'auth_error':
    case 'entitlement_error':
      return palette.warn;
    case 'error':
      return palette.err;
    case 'unsupported':
    case 'disabled':
      return palette.muted;
  }
}

function formatStatusLabel(status: UsageQueryStatus): string {
  switch (status) {
    case 'ok':
      return 'ok';
    case 'local_only':
      return 'local only';
    case 'auth_error':
      return 'auth error';
    case 'entitlement_error':
      return 'entitlement error';
    case 'error':
      return 'error';
    case 'unsupported':
      return 'unsupported';
    case 'disabled':
      return 'disabled';
  }
}

function formatLocalStatsInline(stats: UsageLocalStatsMetric): string {
  const parts: string[] = [];
  if (stats.sessions !== undefined) {
    parts.push(`${stats.sessions} session${stats.sessions === 1 ? '' : 's'}`);
  }
  if (stats.prompts !== undefined) {
    parts.push(`${stats.prompts} prompt${stats.prompts === 1 ? '' : 's'}`);
  }
  if (stats.totalTokens !== undefined && stats.totalTokens > 0) {
    parts.push(`${formatCompactCount(stats.totalTokens)} tok`);
  }
  if (stats.cost !== undefined) {
    parts.push(formatCurrencyAmount(stats.cost, stats.currency ?? 'USD'));
  }
  const windowLabel = stats.days !== undefined ? `${stats.days}d` : 'all';
  return parts.length > 0
    ? `local (${windowLabel}): ${parts.join(' · ')}`
    : `local (${windowLabel}): no activity`;
}

function formatLocalPeriodLabel(localUsage: LocalTokenUsageReport): string {
  if (localUsage.windowLabel) return localUsage.windowLabel;
  if (localUsage.days !== undefined) return `last ${localUsage.days}d`;
  if (localUsage.sinceIso && localUsage.untilIso) {
    return `${localUsage.sinceIso.slice(0, 19)}..${localUsage.untilIso.slice(0, 19)}`;
  }
  if (localUsage.sinceIso) return `since ${localUsage.sinceIso.slice(0, 10)}`;
  return 'all time';
}

function wrapIndented(
  prefix: string,
  text: string,
  innerWidth: number,
  continuationIndent: string,
  styleFn?: (s: string) => string,
): string[] {
  const safePrefixWidth = visibleWidth(prefix);
  const contWidth = visibleWidth(continuationIndent);
  const firstBudget = Math.max(1, innerWidth - safePrefixWidth);
  const restBudget = Math.max(1, innerWidth - contWidth);
  const clean = sanitizeInlineText(text);
  const styled = styleFn ? styleFn(clean) : clean;
  if (!clean) {
    return [fitWidth(prefix, innerWidth)];
  }
  const restWrapped = wrapTextWithAnsi(styled, Math.max(1, innerWidth - contWidth));
  if (firstBudget === restBudget) {
    if (restWrapped.length === 0) return [fitWidth(prefix, innerWidth)];
    return restWrapped.map((part, idx) =>
      fitWidth(`${idx === 0 ? prefix : continuationIndent}${part}`, innerWidth),
    );
  }
  const out: string[] = [fitWidth(prefix, innerWidth)];
  for (const part of restWrapped) {
    out.push(fitWidth(`${continuationIndent}${part}`, innerWidth));
  }
  return out;
}

function formatKeyValueLines(
  label: string,
  value: string,
  labelWidth: number,
  innerWidth: number,
  valueStyle?: (s: string) => string,
): string[] {
  const cleanLabel = sanitizeInlineText(label);
  const clippedLabel =
    visibleWidth(cleanLabel) > labelWidth
      ? truncateToWidth(cleanLabel, labelWidth, '…', false)
      : cleanLabel;
  const pad = ' '.repeat(Math.max(0, labelWidth - visibleWidth(clippedLabel)));
  const prefix = `  ${palette.subtle(`${clippedLabel}${pad}`)}  `;
  const contIndent = ' '.repeat(Math.min(Math.max(0, innerWidth - 4), 2 + labelWidth + 2));
  return wrapIndented(prefix, value, innerWidth, contIndent, valueStyle);
}

/**
 * Fixed-height, tabbed TUI modal for `$usage`:
 * - Tab 1: `Overview` (grouped ACP Agents / Providers summary with cursor + Enter jump)
 * - One tab per `UsageTargetReport` (horizontal tab windowing with `‹` / `›`)
 * - Trailing `Local` tab (`LocalTokenUsageReport`, lazily loaded via `onLoadLocal`)
 */
export class UsageOverlayComponent implements Component, HeightAwareOverlay {
  private readonly nowFn: () => Date;
  private maxHeightProvider: (() => number) | undefined;

  private report: UsageReport | undefined;
  private localUsage: LocalTokenUsageReport | undefined;
  private loading: boolean;
  private refreshing = false;
  private localLoading: boolean;
  private error: string | undefined;
  private localError: string | undefined;
  private includeAll: boolean;
  private onlyUsed: boolean;
  private readonly initialScope: UsageCommandScope;
  private readonly initialTargetId: string | undefined;
  private hasAppliedInitialTab = false;
  private disposed = false;

  private tabs: UsageOverlayTab[] = [];
  private activeTabIndex = 0;
  private tabWindowStart = 0;

  private overviewSelectedIndex = 0;
  private overviewScrollOffset = 0;
  private readonly scrollByTabId = new Map<string, number>();

  private lastBodyHeight = 14;
  private lastRenderedLineCount = 0;
  private lastOverviewEntries: OverviewRowEntry[] = [];

  constructor(private readonly options: UsageOverlayOptions) {
    this.nowFn = options.now ?? (() => new Date());
    this.initialScope = options.initialScope ?? 'default';
    this.initialTargetId = options.initialTargetId;
    this.includeAll = Boolean(options.includeAll);
    this.onlyUsed = Boolean(options.onlyUsed);
    this.report = options.report;
    this.localUsage = options.localUsage ?? options.report?.localUsage;
    this.loading = options.loading ?? options.report === undefined;
    this.localLoading = Boolean(options.localLoading);

    this.rebuildTabs(true);
    if (this.report) {
      this.hasAppliedInitialTab = true;
      this.loading = false;
    }
  }

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  getTabs(): readonly UsageOverlayTab[] {
    return this.tabs;
  }

  getActiveTabIndex(): number {
    return this.activeTabIndex;
  }

  getActiveTab(): UsageOverlayTab {
    return this.tabs[this.activeTabIndex] ?? this.tabs[0]!;
  }

  getActiveTabId(): string {
    return this.getActiveTab().id;
  }

  getOverviewSelectedIndex(): number {
    return this.overviewSelectedIndex;
  }

  getScrollOffset(): number {
    const tab = this.getActiveTab();
    if (tab.kind === 'overview') return this.overviewScrollOffset;
    return this.scrollByTabId.get(tab.id) ?? 0;
  }

  isLoading(): boolean {
    return this.loading;
  }

  isRefreshing(): boolean {
    return this.refreshing;
  }

  isLocalLoading(): boolean {
    return this.localLoading;
  }

  getIncludeAll(): boolean {
    return this.includeAll;
  }

  getOnlyUsed(): boolean {
    return this.onlyUsed;
  }

  getReport(): UsageReport | undefined {
    return this.report;
  }

  getLocalUsage(): LocalTokenUsageReport | undefined {
    return this.localUsage;
  }

  getError(): string | undefined {
    return this.error;
  }

  setLoading(loading: boolean): void {
    this.loading = loading;
    if (loading && !this.report) {
      this.error = undefined;
    }
    this.options.onChange();
  }

  setRefreshing(refreshing: boolean): void {
    this.refreshing = refreshing;
    if (refreshing) {
      this.error = undefined;
    }
    this.options.onChange();
  }

  setLocalLoading(loading: boolean): void {
    this.localLoading = loading;
    if (loading) {
      this.localError = undefined;
    }
    this.options.onChange();
  }

  setOptions(opts: { readonly includeAll?: boolean; readonly onlyUsed?: boolean }): void {
    if (opts.includeAll !== undefined) this.includeAll = opts.includeAll;
    if (opts.onlyUsed !== undefined) this.onlyUsed = opts.onlyUsed;
    this.options.onChange();
  }

  setReport(report: UsageReport): void {
    const prevTabId = this.tabs[this.activeTabIndex]?.id;
    this.report = report;
    this.loading = false;
    this.refreshing = false;
    this.error = undefined;
    if (report.localUsage) {
      this.localUsage = report.localUsage;
      this.localLoading = false;
      this.localError = undefined;
    }

    const applyInitial = !this.hasAppliedInitialTab;
    this.hasAppliedInitialTab = true;
    this.rebuildTabs(applyInitial, prevTabId);
    this.clampOverviewSelection();
    this.clampActiveScroll();
    this.options.onChange();
  }

  setLocalUsage(localUsage: LocalTokenUsageReport): void {
    this.localUsage = localUsage;
    this.localLoading = false;
    this.refreshing = false;
    this.localError = undefined;
    if (this.getActiveTab().kind === 'local') {
      this.scrollByTabId.set('local', 0);
    }
    this.options.onChange();
  }

  setLocalError(message: string): void {
    this.localLoading = false;
    this.refreshing = false;
    this.localError = sanitizeInlineText(message);
    this.options.onChange();
  }

  setError(message: string): void {
    this.loading = false;
    this.refreshing = false;
    this.error = sanitizeInlineText(message);
    this.options.onChange();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.options.onDispose?.();
  }

  invalidate(): void {
    // Dynamic render; no cached terminal lines to invalidate.
  }

  private buildTargetTabLabel(target: UsageTargetReport): string {
    const cleanId = sanitizeInlineText(target.id);
    const shortId = visibleWidth(cleanId) > 16 ? truncateToWidth(cleanId, 16, '…', false) : cleanId;
    const inUseMark = target.inUse ? '*' : '';
    return `${statusIconPlain(target.status)}${inUseMark}${shortId}`;
  }

  private rebuildTabs(applyInitial: boolean, preserveTabId?: string): void {
    const nextTabs: UsageOverlayTab[] = [
      { id: 'overview', kind: 'overview', label: 'Overview' },
    ];
    for (const target of this.report?.targets ?? []) {
      nextTabs.push({
        id: `target:${target.id}`,
        kind: 'target',
        label: this.buildTargetTabLabel(target),
        target,
      });
    }
    nextTabs.push({ id: 'local', kind: 'local', label: 'Local' });
    this.tabs = nextTabs;

    if (applyInitial) {
      this.activeTabIndex = this.resolveInitialTabIndex();
      return;
    }

    if (preserveTabId) {
      const preservedIdx = this.tabs.findIndex((tb) => tb.id === preserveTabId);
      if (preservedIdx >= 0) {
        this.activeTabIndex = preservedIdx;
        return;
      }
    }

    this.activeTabIndex = Math.max(0, Math.min(this.activeTabIndex, this.tabs.length - 1));
    if (preserveTabId && preserveTabId.startsWith('target:')) {
      this.activeTabIndex = 0;
    }
  }

  private resolveInitialTabIndex(): number {
    if (this.initialScope === 'local') {
      const idx = this.tabs.findIndex((tb) => tb.kind === 'local');
      return idx >= 0 ? idx : 0;
    }
    if (this.initialScope === 'target' && this.initialTargetId) {
      const q = this.initialTargetId.trim().toLowerCase();
      if (q) {
        const exact = this.tabs.findIndex(
          (tb) => tb.kind === 'target' && tb.target?.id.toLowerCase() === q,
        );
        if (exact >= 0) return exact;
        const fuzzy = this.tabs.findIndex(
          (tb) =>
            tb.kind === 'target' &&
            (tb.target?.id.toLowerCase().includes(q) || tb.target?.name.toLowerCase().includes(q)),
        );
        if (fuzzy >= 0) return fuzzy;
      }
      const targetTabs = this.tabs
        .map((tb, i) => ({ tb, i }))
        .filter((x) => x.tb.kind === 'target');
      if (targetTabs.length === 1) {
        return targetTabs[0]!.i;
      }
    }
    return 0;
  }

  private clampOverviewSelection(): void {
    const count = this.report?.targets.length ?? 0;
    if (count === 0) {
      this.overviewSelectedIndex = 0;
      this.overviewScrollOffset = 0;
      return;
    }
    this.overviewSelectedIndex = Math.max(0, Math.min(this.overviewSelectedIndex, count - 1));
  }

  private clampActiveScroll(knownTotal?: number): void {
    const tab = this.getActiveTab();
    const total = knownTotal ?? this.lastRenderedLineCount;
    const maxOffset = Math.max(0, total - Math.max(1, this.lastBodyHeight));
    if (tab.kind === 'overview') {
      this.overviewScrollOffset = Math.max(0, Math.min(this.overviewScrollOffset, maxOffset));
      return;
    }
    const cur = this.scrollByTabId.get(tab.id) ?? 0;
    this.scrollByTabId.set(tab.id, Math.max(0, Math.min(cur, maxOffset)));
  }

  private getOrderedOverviewTargets(): readonly UsageTargetReport[] {
    const targets = this.report?.targets ?? [];
    const acpTargets = targets.filter((t) => t.kind === 'acp');
    const providerTargets = targets.filter((t) => t.kind === 'provider');
    return [...acpTargets, ...providerTargets];
  }

  private ensureLocalLoaded(): void {
    if (this.localUsage || this.localLoading || this.localError || !this.options.onLoadLocal) {
      return;
    }
    this.localLoading = true;
    this.options.onLoadLocal();
  }

  private switchTab(nextIndex: number): void {
    if (this.tabs.length === 0) return;
    const clamped = ((nextIndex % this.tabs.length) + this.tabs.length) % this.tabs.length;
    if (clamped === this.activeTabIndex) return;
    this.activeTabIndex = clamped;
    if (this.getActiveTab().kind === 'local') {
      this.ensureLocalLoaded();
    }
    this.options.onChange();
  }

  private moveOverviewSelection(delta: number): void {
    const count = this.report?.targets.length ?? 0;
    if (count === 0) return;
    const next = Math.max(0, Math.min(this.overviewSelectedIndex + delta, count - 1));
    if (next === this.overviewSelectedIndex) return;
    this.overviewSelectedIndex = next;
    // Scroll smoothly so selected row stays in view on next render
    const entry = this.lastOverviewEntries[next];
    if (entry) {
      if (entry.lineIndex < this.overviewScrollOffset) {
        this.overviewScrollOffset = entry.lineIndex === 1 ? 0 : entry.lineIndex;
      } else if (entry.lineIndex >= this.overviewScrollOffset + this.lastBodyHeight) {
        this.overviewScrollOffset = Math.max(0, entry.lineIndex - this.lastBodyHeight + 1);
      }
    }
    this.options.onChange();
  }

  private scrollActiveBody(delta: number): void {
    const tab = this.getActiveTab();
    if (tab.kind === 'overview') {
      this.moveOverviewSelection(delta);
      return;
    }
    const maxOffset = Math.max(0, this.lastRenderedLineCount - Math.max(1, this.lastBodyHeight));
    const cur = this.scrollByTabId.get(tab.id) ?? 0;
    const next = Math.max(0, Math.min(cur + delta, maxOffset));
    if (next === cur) return;
    this.scrollByTabId.set(tab.id, next);
    this.options.onChange();
  }

  private triggerRefresh(): void {
    const tab = this.getActiveTab();
    if (tab.kind === 'local' && this.options.onLoadLocal) {
      this.localError = undefined;
      if (this.localUsage) {
        this.refreshing = true;
      } else {
        this.localLoading = true;
      }
      this.options.onLoadLocal();
      this.options.onChange();
      return;
    }
    if (!this.options.onRefresh) return;
    this.error = undefined;
    if (this.report) {
      this.refreshing = true;
    } else {
      this.loading = true;
    }
    this.options.onRefresh();
    this.options.onChange();
  }

  private toggleIncludeAll(): void {
    this.includeAll = !this.includeAll;
    if (this.report) {
      this.refreshing = true;
    } else if (this.getActiveTab().kind !== 'local') {
      this.loading = true;
    }
    this.options.onOptionsChange?.({ includeAll: this.includeAll, onlyUsed: this.onlyUsed });
    this.options.onChange();
  }

  private toggleOnlyUsed(): void {
    this.onlyUsed = !this.onlyUsed;
    if (this.report) {
      this.refreshing = true;
    } else if (this.getActiveTab().kind !== 'local') {
      this.loading = true;
    }
    this.options.onOptionsChange?.({ includeAll: this.includeAll, onlyUsed: this.onlyUsed });
    this.options.onChange();
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    const mouse = parseMouseInput(data);
    if (mouse) {
      const tab = this.getActiveTab();
      if (mouse.kind === 'wheel_up') {
        if (tab.kind === 'overview') {
          this.moveOverviewSelection(-1);
        } else {
          this.scrollActiveBody(-MOUSE_WHEEL_SCROLL_LINES);
        }
      } else if (mouse.kind === 'wheel_down') {
        if (tab.kind === 'overview') {
          this.moveOverviewSelection(1);
        } else {
          this.scrollActiveBody(MOUSE_WHEEL_SCROLL_LINES);
        }
      }
      return;
    }

    if (matchesKey(data, 'escape') || data === 'q') {
      if (isKeyRepeat(data)) return;
      this.dispose();
      this.options.onClose();
      return;
    }

    // Direct 1-9 tab jumps
    if (data.length === 1 && data >= '1' && data <= '9') {
      const targetIdx = Number.parseInt(data, 10) - 1;
      if (targetIdx < this.tabs.length) {
        this.switchTab(targetIdx);
      }
      return;
    }

    // Tab / Shift+Tab / Left / Right / h / l
    if (matchesKey(data, 'shift+tab') || matchesKey(data, 'left') || data === 'h') {
      this.switchTab(this.activeTabIndex - 1);
      return;
    }
    if (matchesKey(data, 'tab') || matchesKey(data, 'right') || data === 'l') {
      this.switchTab(this.activeTabIndex + 1);
      return;
    }

    // Refresh & filter toggles
    if (data === 'r' || data === 'R') {
      if (isKeyRepeat(data)) return;
      this.triggerRefresh();
      return;
    }
    if (data === 'a' || data === 'A') {
      if (isKeyRepeat(data)) return;
      this.toggleIncludeAll();
      return;
    }
    if (data === 'u' || data === 'U') {
      if (isKeyRepeat(data)) return;
      this.toggleOnlyUsed();
      return;
    }

    // Enter on Overview jumps to the selected provider tab
    if (matchesKey(data, 'enter')) {
      if (isKeyRepeat(data)) return;
      if (this.getActiveTab().kind === 'overview') {
        const entry = this.lastOverviewEntries[this.overviewSelectedIndex];
        if (entry) {
          this.switchTab(entry.tabIndex);
        } else {
          const ordered = this.getOrderedOverviewTargets();
          const target = ordered[this.overviewSelectedIndex];
          if (target) {
            const tabIdx = this.tabs.findIndex((tb) => tb.id === `target:${target.id}`);
            if (tabIdx >= 0) this.switchTab(tabIdx);
          }
        }
      }
      return;
    }

    // Vertical navigation & scrolling
    if (matchesKey(data, 'down') || data === 'j') {
      this.scrollActiveBody(1);
      return;
    }
    if (matchesKey(data, 'up') || data === 'k') {
      this.scrollActiveBody(-1);
      return;
    }
    if (matchesKey(data, 'pageDown')) {
      this.scrollActiveBody(Math.max(1, this.lastBodyHeight - 2));
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.scrollActiveBody(-Math.max(1, this.lastBodyHeight - 2));
      return;
    }
    if (data === 'g') {
      const tab = this.getActiveTab();
      if (tab.kind === 'overview') {
        this.overviewSelectedIndex = 0;
        this.overviewScrollOffset = 0;
        this.options.onChange();
      } else {
        this.scrollByTabId.set(tab.id, 0);
        this.options.onChange();
      }
      return;
    }
    if (data === 'G') {
      const tab = this.getActiveTab();
      if (tab.kind === 'overview') {
        const count = this.report?.targets.length ?? 0;
        if (count > 0) {
          this.moveOverviewSelection(count - 1);
        }
      } else {
        const maxOffset = Math.max(0, this.lastRenderedLineCount - Math.max(1, this.lastBodyHeight));
        this.scrollByTabId.set(tab.id, maxOffset);
        this.options.onChange();
      }
    }
  }

  private renderTabChip(tab: UsageOverlayTab, isActive: boolean): string {
    const padded = ` ${tab.label} `;
    if (isActive) {
      return palette.activePill(padded);
    }
    if (tab.kind === 'target' && tab.target) {
      const status = tab.target.status;
      if (status === 'error') return palette.err(padded);
      if (status === 'auth_error' || status === 'entitlement_error') return palette.warn(padded);
      if (status === 'unsupported' || status === 'disabled') return palette.faint(padded);
    }
    return palette.subtle(padded);
  }

  private renderTabBar(innerWidth: number): string {
    if (innerWidth <= 0 || this.tabs.length === 0) return fitWidth('', innerWidth);

    const chips = this.tabs.map((tab, idx) => this.renderTabChip(tab, idx === this.activeTabIndex));
    const chipWidths = chips.map((c) => visibleWidth(c));

    // Fast path: all tabs fit on a single line
    const fullWidth = chipWidths.reduce((sum, w) => sum + w, 0) + Math.max(0, chips.length - 1);
    if (fullWidth <= innerWidth) {
      this.tabWindowStart = 0;
      return fitWidth(chips.join(' '), innerWidth);
    }

    // Horizontal tab windowing with ‹ and › overflow markers
    const leftIndicator = `${palette.chat('‹')} `;
    const rightIndicator = ` ${palette.chat('›')}`;
    const indicatorWidth = 2;

    const sliceWidth = (start: number, end: number): number => {
      let w = 0;
      for (let i = start; i <= end; i += 1) {
        w += chipWidths[i]!;
        if (i > start) w += 1;
      }
      if (start > 0) w += indicatorWidth;
      if (end < chips.length - 1) w += indicatorWidth;
      return w;
    };

    let start = Math.max(0, Math.min(this.tabWindowStart, this.activeTabIndex));
    // Ensure active tab is visible by advancing start if needed
    let end = start;
    while (end < this.activeTabIndex) {
      end += 1;
    }
    while (start < this.activeTabIndex && sliceWidth(start, this.activeTabIndex) > innerWidth) {
      start += 1;
    }
    // Expand end to fill available space
    while (end + 1 < chips.length && sliceWidth(start, end + 1) <= innerWidth) {
      end += 1;
    }
    // Also pull start left if there's extra room after expanding end
    while (start > 0 && sliceWidth(start - 1, end) <= innerWidth) {
      start -= 1;
    }
    this.tabWindowStart = start;

    const hasLeft = start > 0;
    const hasRight = end < chips.length - 1;
    const prefix = hasLeft ? leftIndicator : '';
    const suffix = hasRight ? rightIndicator : '';

    // Edge case: even the single active tab chip exceeds innerWidth
    if (start === end && sliceWidth(start, end) > innerWidth) {
      const budget = Math.max(1, innerWidth - (hasLeft ? indicatorWidth : 0) - (hasRight ? indicatorWidth : 0));
      const activeText = truncateToWidth(` ${this.tabs[start]!.label} `, budget, '…', false);
      return fitWidth(`${prefix}${palette.activePill(activeText)}${suffix}`, innerWidth);
    }

    const joined = chips.slice(start, end + 1).join(' ');
    return fitWidth(`${prefix}${joined}${suffix}`, innerWidth);
  }

  private renderOverviewRow(
    target: UsageTargetReport,
    isSelected: boolean,
    nameColWidth: number,
    innerWidth: number,
    now: Date,
  ): string {
    const marker = isSelected ? palette.chat('▸') : ' ';
    const icon = statusIcon(target.status);
    const inUseMark = target.inUse ? palette.task('*') : ' ';

    const cleanId = sanitizeInlineText(target.id);
    const clippedId =
      visibleWidth(cleanId) > nameColWidth
        ? truncateToWidth(cleanId, nameColWidth, '…', false)
        : cleanId;
    const paddedId = clippedId + ' '.repeat(Math.max(0, nameColWidth - visibleWidth(clippedId)));
    const styledId = isSelected ? palette.bold(palette.brightInk(paddedId)) : palette.ink(paddedId);

    const metaParts = [target.adapter];
    if (target.plan) metaParts.push(target.plan);
    const metaRaw = `[${metaParts.join(' · ')}]`;

    const prefix = `${marker} ${icon}${inUseMark}${styledId}`;
    const showMeta = innerWidth >= 56 && visibleWidth(prefix) + visibleWidth(metaRaw) + 18 <= innerWidth;
    const leftWithMeta = showMeta ? `${prefix} ${palette.subtle(metaRaw)}` : prefix;
    const availRight = Math.max(0, innerWidth - visibleWidth(leftWithMeta) - 2);

    let metricPart = '';
    if (target.status === 'auth_error') {
      metricPart = palette.warn(`auth: ${sanitizeInlineText(target.error ?? target.summary)}`);
    } else if (target.status === 'entitlement_error') {
      metricPart = palette.warn(`entitlement: ${sanitizeInlineText(target.error ?? target.summary)}`);
    } else if (target.status === 'error') {
      metricPart = palette.err(`error: ${sanitizeInlineText(target.error ?? target.summary)}`);
    } else if (target.status === 'unsupported') {
      metricPart = palette.muted(`unsupported: ${sanitizeInlineText(target.summary)}`);
    } else if (target.status === 'disabled') {
      metricPart = palette.muted('disabled');
    } else if (target.status === 'local_only') {
      const detail = target.localStats
        ? formatLocalStatsInline(target.localStats)
        : sanitizeInlineText(target.summary);
      metricPart = palette.chat(detail);
    } else if (target.windows && target.windows.length > 0) {
      const primary = target.windows[0]!;
      const remPct = getWindowRemainingPercent(primary);
      if (remPct !== undefined) {
        const colorFn = colorForRemainingPercent(remPct);
        const barWidth = availRight >= 34 ? 10 : availRight >= 24 ? 8 : availRight >= 16 ? 6 : 0;
        const bar = barWidth > 0 ? `${renderColoredRemainingBar(remPct, barWidth)} ` : '';
        const pctStr = colorFn(`${formatPercentShort(remPct)} left`);
        const resetStr =
          primary.resetAt && availRight >= 30
            ? `  ${palette.subtle(formatResetCountdown(primary.resetAt, now))}`
            : '';
        metricPart = `${bar}${pctStr}${resetStr}`;
      } else {
        metricPart = palette.ink(sanitizeInlineText(primary.label));
      }
    } else if (target.balance) {
      metricPart = palette.ok(formatBalanceMetric(target.balance, now));
    } else {
      metricPart = palette.muted(sanitizeInlineText(target.summary));
    }

    const line =
      availRight >= 4
        ? `${leftWithMeta}  ${metricPart}`
        : leftWithMeta;
    const fitted = fitWidth(line, innerWidth);
    return isSelected ? palette.selectedRow(fitted) : fitted;
  }

  private buildOverviewContent(innerWidth: number, now: Date): {
    readonly lines: string[];
    readonly entries: OverviewRowEntry[];
  } {
    const entries: OverviewRowEntry[] = [];
    const lines: string[] = [];

    if (this.loading && !this.report) {
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.chat('◌')} ${palette.muted('Loading usage quotas…')}`, innerWidth));
      return { lines, entries };
    }

    if (this.error && !this.report) {
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.err('✗')} ${palette.bold(palette.err('Usage query failed'))}`, innerWidth));
      for (const wrapped of wrapTextWithAnsi(palette.muted(this.error), Math.max(1, innerWidth - 4))) {
        lines.push(fitWidth(`    ${wrapped}`, innerWidth));
      }
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.subtle('Press r to retry, or switch to Local tab.')}`, innerWidth));
      return { lines, entries };
    }

    const targets = this.report?.targets ?? [];
    if (targets.length === 0) {
      lines.push(fitWidth('', innerWidth));
      if (this.report?.scope === 'local') {
        lines.push(fitWidth(`  ${palette.muted('Local-only scope active. Switch to Local tab to view SQLite token usage.')}`, innerWidth));
        lines.push(fitWidth(`  ${palette.subtle('Press r to query remote providers & ACP agents.')}`, innerWidth));
      } else {
        const filterHint = this.onlyUsed
          ? ' (onlyUsed filter active — press u to show all)'
          : !this.includeAll
            ? ' (press a to include unsupported/disabled)'
            : '';
        lines.push(fitWidth(`  ${palette.muted(`No matching usage targets found.${filterHint}`)}`, innerWidth));
      }
      return { lines, entries };
    }

    if (this.error) {
      lines.push(
        fitWidth(`  ${palette.warn('⚠')} ${palette.warn(`Last refresh failed: ${this.error}`)}`, innerWidth),
      );
    }

    const acpTargets = targets.filter((t) => t.kind === 'acp');
    const providerTargets = targets.filter((t) => t.kind === 'provider');
    const showGroupHeaders = acpTargets.length > 0 && providerTargets.length > 0;

    const maxIdLen = targets.reduce((max, t) => Math.max(max, visibleWidth(sanitizeInlineText(t.id))), 0);
    const nameColWidth = Math.max(
      6,
      Math.min(maxIdLen, Math.min(20, Math.floor(innerWidth * 0.3))),
    );

    const pushTargetRows = (group: readonly UsageTargetReport[], headerLabel: string): void => {
      if (group.length === 0) return;
      if (showGroupHeaders) {
        if (lines.length > 0) {
          lines.push(fitWidth('', innerWidth));
        }
        lines.push(fitWidth(`  ${palette.bold(palette.info(headerLabel))}`, innerWidth));
      }
      for (const target of group) {
        const tabIndex = this.tabs.findIndex((tb) => tb.id === `target:${target.id}`);
        const entryIndex = entries.length;
        const isSelected = entryIndex === this.overviewSelectedIndex;
        const lineIndex = lines.length;
        entries.push({ target, tabIndex: tabIndex >= 0 ? tabIndex : 0, lineIndex });
        lines.push(this.renderOverviewRow(target, isSelected, nameColWidth, innerWidth, now));
      }
    };

    pushTargetRows(acpTargets, 'ACP Agents');
    pushTargetRows(providerTargets, 'Providers');

    const hiddenParts: string[] = [];
    if ((this.report?.hiddenUnsupportedCount ?? 0) > 0) {
      hiddenParts.push(`${this.report!.hiddenUnsupportedCount} unsupported`);
    }
    if ((this.report?.hiddenDisabledCount ?? 0) > 0) {
      hiddenParts.push(`${this.report!.hiddenDisabledCount} disabled`);
    }
    if (hiddenParts.length > 0) {
      lines.push(fitWidth('', innerWidth));
      lines.push(
        fitWidth(
          `  ${palette.subtle(`Hidden: ${hiddenParts.join(', ')} (press a to show all)`)}`,
          innerWidth,
        ),
      );
    }

    return { lines, entries };
  }

  private buildTargetDetailLines(target: UsageTargetReport, innerWidth: number, now: Date): string[] {
    const lines: string[] = [];
    const labelWidth = innerWidth >= 48 ? 10 : 8;

    if (this.error) {
      lines.push(
        fitWidth(`  ${palette.warn('⚠')} ${palette.warn(`Last refresh failed: ${this.error}`)}`, innerWidth),
      );
      lines.push(fitWidth('', innerWidth));
    }

    // Header title line
    const badge = target.inUse ? ` ${palette.amberPill(' * in use ')}` : '';
    const planPill = target.plan ? ` ${palette.surfacePill(` ${sanitizeInlineText(target.plan)} `)}` : '';
    const nameClean = sanitizeInlineText(target.name);
    const titleStr = `${statusIcon(target.status)} ${palette.bold(palette.brightInk(nameClean))}${planPill}${badge}`;
    lines.push(fitWidth(`  ${titleStr}`, innerWidth));
    lines.push(fitWidth('', innerWidth));

    // Metadata block
    lines.push(...formatKeyValueLines('ID', target.id, labelWidth, innerWidth, palette.ink));
    lines.push(
      ...formatKeyValueLines(
        'Kind',
        target.kind === 'acp' ? 'ACP Agent' : 'Provider',
        labelWidth,
        innerWidth,
        palette.ink,
      ),
    );
    lines.push(
      ...formatKeyValueLines('Adapter', target.adapter, labelWidth, innerWidth, palette.ink),
    );
    if (target.plan) {
      lines.push(
        ...formatKeyValueLines('Plan', target.plan, labelWidth, innerWidth, palette.chat),
      );
    }
    lines.push(
      ...formatKeyValueLines(
        'Status',
        formatStatusLabel(target.status),
        labelWidth,
        innerWidth,
        statusColorFn(target.status),
      ),
    );
    const fetchedVal =
      target.latencyMs !== undefined
        ? `${target.fetchedAt} (${target.latencyMs}ms)`
        : target.fetchedAt;
    lines.push(...formatKeyValueLines('Fetched', fetchedVal, labelWidth, innerWidth, palette.muted));
    if (target.inUseRoles && target.inUseRoles.length > 0) {
      lines.push(
        ...formatKeyValueLines(
          'In Use',
          target.inUseRoles.join(', '),
          labelWidth,
          innerWidth,
          palette.task,
        ),
      );
    }

    const hasWindows = Boolean(target.windows && target.windows.length > 0);
    const hasBalance = Boolean(target.balance);
    const hasLocalStats = Boolean(target.localStats);
    const isErrorStatus =
      target.status === 'auth_error' ||
      target.status === 'entitlement_error' ||
      target.status === 'error';
    const hasError = Boolean(target.error) || isErrorStatus;

    // Quota Windows
    if (hasWindows) {
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.bold(palette.info('Quota Windows'))}`, innerWidth));
      for (const w of target.windows!) {
        const remPct = getWindowRemainingPercent(w);
        const cleanLabel = sanitizeInlineText(w.label);

        const subParts: string[] = [];
        if (w.limitValue !== undefined && w.limitValue > 0 && w.usedValue !== undefined) {
          const unitSuffix = w.unit ? ` ${w.unit}` : '';
          const remPart =
            w.remainingValue !== undefined
              ? ` (${formatCompactCount(w.remainingValue)} left)`
              : '';
          subParts.push(
            `${formatCompactCount(w.usedValue)}/${formatCompactCount(w.limitValue)}${unitSuffix} used${remPart}`,
          );
        } else if (w.remainingValue !== undefined && remPct === undefined) {
          const unitSuffix = w.unit ? ` ${w.unit}` : '';
          subParts.push(`${formatCompactCount(w.remainingValue)}${unitSuffix} left`);
        }
        if (w.resetAt) {
          subParts.push(formatResetCountdown(w.resetAt, now));
        }

        if (remPct !== undefined) {
          const colorFn = colorForRemainingPercent(remPct);
          const barWidth = innerWidth >= 54 ? 16 : innerWidth >= 36 ? 12 : 8;
          const bar = renderColoredRemainingBar(remPct, barWidth);
          const pctPlain = `${formatPercentShort(remPct)} left`;
          const pctText = colorFn(pctPlain);
          const singleLineWidth = 2 + visibleWidth(cleanLabel) + 2 + (barWidth + 2) + 2 + visibleWidth(pctPlain);

          if (singleLineWidth <= innerWidth) {
            lines.push(
              fitWidth(`  ${palette.bold(palette.ink(cleanLabel))}  ${bar}  ${pctText}`, innerWidth),
            );
          } else {
            for (const wrappedLabel of wrapTextWithAnsi(
              palette.bold(palette.ink(cleanLabel)),
              Math.max(1, innerWidth - 2),
            )) {
              lines.push(fitWidth(`  ${wrappedLabel}`, innerWidth));
            }
            const metricLine = `    ${bar}  ${pctText}`;
            const subJoined = subParts.join(' · ');
            if (subJoined && visibleWidth(metricLine) + 3 + visibleWidth(subJoined) <= innerWidth) {
              lines.push(fitWidth(`${metricLine}   ${palette.subtle(subJoined)}`, innerWidth));
              subParts.length = 0;
            } else {
              lines.push(fitWidth(metricLine, innerWidth));
            }
          }
        } else {
          for (const wrappedLabel of wrapTextWithAnsi(
            palette.bold(palette.ink(cleanLabel)),
            Math.max(1, innerWidth - 2),
          )) {
            lines.push(fitWidth(`  ${wrappedLabel}`, innerWidth));
          }
        }

        if (subParts.length > 0) {
          for (const wrapped of wrapTextWithAnsi(
            palette.subtle(subParts.join(' · ')),
            Math.max(1, innerWidth - 4),
          )) {
            lines.push(fitWidth(`    ${wrapped}`, innerWidth));
          }
        }
      }
    }

    // Balance
    if (hasBalance && target.balance) {
      const b = target.balance;
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.bold(palette.info('Balance'))}`, innerWidth));
      if (b.unlimited) {
        lines.push(...formatKeyValueLines('Unlimited', 'yes', labelWidth, innerWidth, palette.ok));
      }
      if (b.remaining !== undefined) {
        lines.push(
          ...formatKeyValueLines(
            'Remaining',
            formatCurrencyAmount(b.remaining, b.currency),
            labelWidth,
            innerWidth,
            palette.ok,
          ),
        );
      }
      if (b.used !== undefined) {
        lines.push(
          ...formatKeyValueLines(
            'Used',
            formatCurrencyAmount(b.used, b.currency),
            labelWidth,
            innerWidth,
            palette.ink,
          ),
        );
      }
      if (b.total !== undefined) {
        lines.push(
          ...formatKeyValueLines(
            'Total',
            formatCurrencyAmount(b.total, b.currency),
            labelWidth,
            innerWidth,
            palette.ink,
          ),
        );
      }
      if (b.granted !== undefined) {
        lines.push(
          ...formatKeyValueLines(
            'Granted',
            formatCurrencyAmount(b.granted, b.currency),
            labelWidth,
            innerWidth,
            palette.muted,
          ),
        );
      }
      if (b.toppedUp !== undefined) {
        lines.push(
          ...formatKeyValueLines(
            'Topped Up',
            formatCurrencyAmount(b.toppedUp, b.currency),
            labelWidth,
            innerWidth,
            palette.muted,
          ),
        );
      }
      if (b.expiresAt) {
        const expMs = Date.parse(b.expiresAt);
        const dateStr = b.expiresAt.slice(0, 10);
        const expired = Number.isFinite(expMs) && expMs <= now.getTime();
        lines.push(
          ...formatKeyValueLines(
            'Expires',
            expired ? `${dateStr} (expired)` : dateStr,
            labelWidth,
            innerWidth,
            expired ? palette.warn : palette.muted,
          ),
        );
      }
    }

    // Local Stats
    if (hasLocalStats && target.localStats) {
      const s = target.localStats;
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.bold(palette.info('Local Stats'))}`, innerWidth));
      if (s.days !== undefined) {
        lines.push(...formatKeyValueLines('Days', `${s.days}d`, labelWidth, innerWidth, palette.ink));
      }
      if (s.sessions !== undefined) {
        lines.push(
          ...formatKeyValueLines('Sessions', String(s.sessions), labelWidth, innerWidth, palette.ink),
        );
      }
      if (s.prompts !== undefined) {
        lines.push(
          ...formatKeyValueLines('Prompts', String(s.prompts), labelWidth, innerWidth, palette.ink),
        );
      }
      if (s.steps !== undefined) {
        lines.push(
          ...formatKeyValueLines('Steps', String(s.steps), labelWidth, innerWidth, palette.ink),
        );
      }
      if (s.activeDays !== undefined) {
        lines.push(
          ...formatKeyValueLines(
            'ActiveDays',
            String(s.activeDays),
            labelWidth,
            innerWidth,
            palette.ink,
          ),
        );
      }
      const tokenParts: string[] = [];
      if (s.totalTokens !== undefined) tokenParts.push(`total ${formatCompactCount(s.totalTokens)}`);
      if (s.inputTokens !== undefined) tokenParts.push(`in ${formatCompactCount(s.inputTokens)}`);
      if (s.outputTokens !== undefined) tokenParts.push(`out ${formatCompactCount(s.outputTokens)}`);
      if (s.reasoningTokens !== undefined && s.reasoningTokens > 0) {
        tokenParts.push(`reasoning ${formatCompactCount(s.reasoningTokens)}`);
      }
      if (s.cacheReadTokens !== undefined && s.cacheReadTokens > 0) {
        tokenParts.push(`cache read ${formatCompactCount(s.cacheReadTokens)}`);
      }
      if (s.cacheWriteTokens !== undefined && s.cacheWriteTokens > 0) {
        tokenParts.push(`cache write ${formatCompactCount(s.cacheWriteTokens)}`);
      }
      if (tokenParts.length > 0) {
        lines.push(
          ...formatKeyValueLines('Tokens', tokenParts.join(' · '), labelWidth, innerWidth, palette.code),
        );
      }
      if (s.cost !== undefined) {
        lines.push(
          ...formatKeyValueLines(
            'Cost',
            formatCurrencyAmount(s.cost, s.currency ?? 'USD'),
            labelWidth,
            innerWidth,
            palette.ok,
          ),
        );
      }
    }

    // Error block
    if (hasError) {
      const errColor = target.status === 'error' ? palette.err : palette.warn;
      const errHeading =
        target.status === 'auth_error'
          ? 'Authentication Error'
          : target.status === 'entitlement_error'
            ? 'Entitlement Error'
            : 'Error';
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${errColor('▌')} ${palette.bold(errColor(errHeading))}`, innerWidth));
      const msg = sanitizeInlineText(target.error ?? target.summary);
      for (const wrapped of wrapTextWithAnsi(errColor(msg), Math.max(1, innerWidth - 6))) {
        lines.push(fitWidth(`  ${errColor('▌')} ${wrapped}`, innerWidth));
      }
      if (target.status === 'auth_error') {
        lines.push(
          fitWidth(
            `  ${errColor('▌')} ${palette.muted('Check credentials or re-login, then press r to refresh.')}`,
            innerWidth,
          ),
        );
      } else if (target.status === 'entitlement_error') {
        lines.push(
          fitWidth(
            `  ${errColor('▌')} ${palette.muted('Verify subscription/plan entitlement for this target.')}`,
            innerWidth,
          ),
        );
      }
    }

    // Summary fallback
    if (!hasWindows && !hasBalance && !hasLocalStats && !hasError) {
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.bold(palette.info('Summary'))}`, innerWidth));
      const cleanSummary = sanitizeInlineText(target.summary || 'No usage details reported.');
      for (const wrapped of wrapTextWithAnsi(palette.muted(cleanSummary), Math.max(1, innerWidth - 4))) {
        lines.push(fitWidth(`  ${wrapped}`, innerWidth));
      }
    }

    return lines;
  }

  private buildLocalUsageLines(innerWidth: number): string[] {
    const lines: string[] = [];
    const labelWidth = innerWidth >= 48 ? 10 : 8;

    if (this.localLoading && !this.localUsage) {
      lines.push(fitWidth('', innerWidth));
      lines.push(
        fitWidth(`  ${palette.chat('◌')} ${palette.muted('Loading local token usage…')}`, innerWidth),
      );
      return lines;
    }

    if (this.localError && !this.localUsage) {
      lines.push(fitWidth('', innerWidth));
      lines.push(
        fitWidth(`  ${palette.err('✗')} ${palette.bold(palette.err('Failed to load local token usage'))}`, innerWidth),
      );
      for (const wrapped of wrapTextWithAnsi(
        palette.muted(this.localError),
        Math.max(1, innerWidth - 4),
      )) {
        lines.push(fitWidth(`    ${wrapped}`, innerWidth));
      }
      lines.push(fitWidth(`  ${palette.subtle('Press r to retry.')}`, innerWidth));
      return lines;
    }

    if (!this.localUsage) {
      lines.push(fitWidth('', innerWidth));
      lines.push(
        fitWidth(`  ${palette.muted('No local token usage loaded yet. Press r to load.')}`, innerWidth),
      );
      return lines;
    }

    const lu = this.localUsage;
    if (this.localError) {
      lines.push(
        fitWidth(`  ${palette.warn('⚠')} ${palette.warn(`Last refresh failed: ${this.localError}`)}`, innerWidth),
      );
      lines.push(fitWidth('', innerWidth));
    }

    // Header
    const filterTags: string[] = [formatLocalPeriodLabel(lu)];
    if (lu.sessionCode ?? lu.workSessionId) {
      filterTags.push(`session=${lu.sessionCode ?? lu.workSessionId}`);
    }
    if (lu.taskKey ?? lu.sessionTaskId) {
      filterTags.push(`task=${lu.taskKey ?? lu.sessionTaskId}`);
    }
    lines.push(
      fitWidth(
        `  ${palette.bold(palette.brightInk('Local Token Usage'))} ${palette.subtle(`(${filterTags.join(' · ')})`)}`,
        innerWidth,
      ),
    );
    lines.push(...formatKeyValueLines('Generated', lu.generatedAt, labelWidth, innerWidth, palette.muted));

    // Budget warning
    if (lu.budgetWarning) {
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.warn('▌')} ${palette.bold(palette.warn('Budget Warning'))}`, innerWidth));
      for (const wrapped of wrapTextWithAnsi(
        palette.warn(sanitizeInlineText(lu.budgetWarning.message)),
        Math.max(1, innerWidth - 6),
      )) {
        lines.push(fitWidth(`  ${palette.warn('▌')} ${wrapped}`, innerWidth));
      }
    }

    const hasAnyRuns =
      lu.total.runCount > 0 ||
      lu.rows.length > 0 ||
      (lu.runBreakdown?.totalRuns ?? 0) > 0;
    if (!hasAnyRuns) {
      lines.push(fitWidth('', innerWidth));
      lines.push(
        fitWidth(`  ${palette.muted('No local token usage recorded in this period.')}`, innerWidth),
      );
      return lines;
    }

    // Total Tokens
    lines.push(fitWidth('', innerWidth));
    lines.push(fitWidth(`  ${palette.bold(palette.info('Total Tokens'))}`, innerWidth));
    if (lu.total.runCount > 0) {
      const totalStr = `${formatTokenUsageDetailed(lu.total)} across ${lu.total.runCount} run${lu.total.runCount === 1 ? '' : 's'}`;
      for (const wrapped of wrapTextWithAnsi(palette.ink(totalStr), Math.max(1, innerWidth - 4))) {
        lines.push(fitWidth(`  ${wrapped}`, innerWidth));
      }
    } else if (lu.runBreakdown && lu.runBreakdown.totalRuns > 0) {
      lines.push(
        fitWidth(
          `  ${palette.muted(`usage unknown across ${lu.runBreakdown.totalRuns} run${lu.runBreakdown.totalRuns === 1 ? '' : 's'}`)}`,
          innerWidth,
        ),
      );
    }

    // Run Breakdown
    if (lu.runBreakdown) {
      const rb = lu.runBreakdown;
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.bold(palette.info('Run Breakdown'))}`, innerWidth));
      const rbSummary = [
        `total=${rb.totalRuns}`,
        `completed=${rb.completedRuns}`,
        `failed=${rb.failedRuns}`,
        `cancelled=${rb.cancelledRuns}`,
        `running=${rb.runningRuns}`,
        `retries=${rb.retryRuns}`,
        `waits=${rb.waitCalls}`,
        `missing_usage=${rb.missingUsageRuns}`,
      ].join(' · ');
      for (const wrapped of wrapTextWithAnsi(palette.ink(rbSummary), Math.max(1, innerWidth - 4))) {
        lines.push(fitWidth(`  ${wrapped}`, innerWidth));
      }
    }

    // Cost Summary
    if (lu.costSummary) {
      const cs = lu.costSummary;
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.bold(palette.info(`Cost Summary (${cs.pricingVersion})`))}`, innerWidth));
      if (cs.status === 'verified' && cs.verifiableCostUsd !== null) {
        lines.push(
          ...formatKeyValueLines(
            'Status',
            `${formatVerifiableUsd(cs.verifiableCostUsd)} (verified)`,
            labelWidth,
            innerWidth,
            palette.ok,
          ),
        );
      } else if (cs.status === 'partial' && cs.verifiableCostUsd !== null) {
        const partialReasons: string[] = [];
        if (cs.unpricedRowCount > 0) {
          const list = cs.unpricedModels.length > 0 ? `: ${cs.unpricedModels.join(', ')}` : '';
          partialReasons.push(`${cs.unpricedRowCount} unpriced${list}`);
        }
        const missingRuns = lu.runBreakdown?.missingUsageRuns ?? 0;
        if (missingRuns > 0) {
          partialReasons.push(`${missingRuns} missing usage`);
        }
        const suffix = partialReasons.length > 0 ? `; ${partialReasons.join(', ')}` : '';
        lines.push(
          ...formatKeyValueLines(
            'Status',
            `${formatVerifiableUsd(cs.verifiableCostUsd)} verifiable (partial${suffix})`,
            labelWidth,
            innerWidth,
            palette.warn,
          ),
        );
      } else if (cs.status === 'unpriced') {
        const list = cs.unpricedModels.length > 0 ? ` (${cs.unpricedModels.join(', ')})` : '';
        const missingRuns = lu.runBreakdown?.missingUsageRuns ?? 0;
        const reason =
          cs.unpricedRowCount === 0 && missingRuns > 0
            ? `usage missing for ${missingRuns} run${missingRuns === 1 ? '' : 's'}`
            : `pricing unavailable${list}`;
        lines.push(
          ...formatKeyValueLines(
            'Status',
            `unknown / unpriced — ${reason}`,
            labelWidth,
            innerWidth,
            palette.muted,
          ),
        );
      } else {
        lines.push(
          ...formatKeyValueLines(
            'Status',
            'unknown / no billable usage',
            labelWidth,
            innerWidth,
            palette.muted,
          ),
        );
      }
      lines.push(
        ...formatKeyValueLines(
          'Rows',
          `${cs.pricedRowCount} priced · ${cs.unpricedRowCount} unpriced`,
          labelWidth,
          innerWidth,
          palette.muted,
        ),
      );
    }

    // Top Cost Drivers
    if (lu.topDrivers && lu.topDrivers.length > 0) {
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.bold(palette.info('Top Cost Drivers'))}`, innerWidth));
      for (const d of lu.topDrivers) {
        const costStr =
          d.costStatus === 'verified' && d.verifiableCostUsd !== null
            ? formatVerifiableUsd(d.verifiableCostUsd)
            : 'unpriced';
        const flags: string[] = [];
        if (d.failedRuns > 0) flags.push(`failed=${d.failedRuns}`);
        if (d.retryRuns > 0) flags.push(`retries=${d.retryRuns}`);
        const flagSuffix = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
        const text = `* ${sanitizeInlineText(d.label)}  ${formatCompactCount(d.totalTokens)} tok · ${costStr} (${d.runCount} run${d.runCount === 1 ? '' : 's'})${flagSuffix}`;
        for (const wrapped of wrapTextWithAnsi(palette.ink(text), Math.max(1, innerWidth - 4))) {
          lines.push(fitWidth(`  ${wrapped}`, innerWidth));
        }
      }
    }

    // Usage Breakdown Rows
    if (lu.rows.length > 0) {
      lines.push(fitWidth('', innerWidth));
      lines.push(fitWidth(`  ${palette.bold(palette.info('Breakdown by Agent / Model'))}`, innerWidth));
      for (const row of lu.rows) {
        const modelPart = row.model ? ` @ ${sanitizeInlineText(row.model)}` : '';
        const compact = formatTokenUsageCompact(row.stats, { includeTotal: true }) || '0 tok';
        const costPart =
          row.costStatus === 'verified' &&
          row.verifiableCostUsd !== null &&
          row.verifiableCostUsd !== undefined
            ? ` · ${formatVerifiableUsd(row.verifiableCostUsd)}`
            : row.costStatus === 'unpriced'
              ? ' · unpriced'
              : '';
        const text = `- ${sanitizeInlineText(row.agentRef)}${modelPart}  ${compact}${costPart}  (${row.stats.runCount} run${row.stats.runCount === 1 ? '' : 's'})`;
        for (const wrapped of wrapTextWithAnsi(palette.ink(text), Math.max(1, innerWidth - 4))) {
          lines.push(fitWidth(`  ${wrapped}`, innerWidth));
        }
      }
    }

    return lines;
  }

  private buildRightTitle(totalLines: number, start: number, visibleCount: number): string {
    const parts: string[] = [];
    if (this.refreshing) {
      parts.push(palette.chat('refreshing…'));
    } else if (this.loading && this.getActiveTab().kind !== 'local') {
      parts.push(palette.chat('loading…'));
    } else if (this.localLoading && this.getActiveTab().kind === 'local') {
      parts.push(palette.chat('loading…'));
    } else if (this.report && this.getActiveTab().kind !== 'local') {
      parts.push(this.report.cached ? palette.subtle('cached') : palette.ok('live'));
    }

    if (this.includeAll) {
      parts.push(palette.task('all'));
    }
    if (this.onlyUsed) {
      parts.push(palette.task('used'));
    }
    if (totalLines > visibleCount && visibleCount > 0) {
      parts.push(palette.subtle(`${start + 1}-${Math.min(totalLines, start + visibleCount)}/${totalLines}`));
    }
    return parts.join(' · ');
  }

  render(width: number): string[] {
    const safeWidth = Math.max(4, Math.floor(width));
    const padX = safeWidth >= 32 ? 1 : 0;
    const innerWidth = Math.max(0, safeWidth - 2 - padX * 2);

    const maxTotalHeight = this.maxHeightProvider
      ? Math.max(6, Math.floor(this.maxHeightProvider()))
      : 24;
    const targetInnerHeight = Math.max(4, maxTotalHeight - 2);
    const showHeaderDivider = targetInnerHeight >= 5;
    const headerHeight = showHeaderDivider ? 2 : 1;
    const bodyHeight = Math.max(1, targetInnerHeight - headerHeight);
    this.lastBodyHeight = bodyHeight;

    const tabBarLine = this.renderTabBar(innerWidth);
    const dividerLine = palette.border('─'.repeat(innerWidth));

    const activeTab = this.getActiveTab();
    const now = this.nowFn();
    let allBodyLines: string[];

    if (activeTab.kind === 'overview') {
      const built = this.buildOverviewContent(innerWidth, now);
      allBodyLines = built.lines;
      this.lastOverviewEntries = built.entries;
      this.lastRenderedLineCount = allBodyLines.length;
      const selEntry = built.entries[this.overviewSelectedIndex];
      if (selEntry) {
        if (selEntry.lineIndex < this.overviewScrollOffset) {
          this.overviewScrollOffset = selEntry.lineIndex === 1 ? 0 : selEntry.lineIndex;
        } else if (selEntry.lineIndex >= this.overviewScrollOffset + bodyHeight) {
          this.overviewScrollOffset = Math.max(0, selEntry.lineIndex - bodyHeight + 1);
        }
      }
      this.clampActiveScroll(allBodyLines.length);
    } else if (activeTab.kind === 'target' && activeTab.target) {
      allBodyLines = this.buildTargetDetailLines(activeTab.target, innerWidth, now);
      this.lastOverviewEntries = [];
      this.lastRenderedLineCount = allBodyLines.length;
      this.clampActiveScroll(allBodyLines.length);
    } else {
      allBodyLines = this.buildLocalUsageLines(innerWidth);
      this.lastOverviewEntries = [];
      this.lastRenderedLineCount = allBodyLines.length;
      this.clampActiveScroll(allBodyLines.length);
    }

    const start =
      activeTab.kind === 'overview'
        ? this.overviewScrollOffset
        : this.scrollByTabId.get(activeTab.id) ?? 0;
    const slice = allBodyLines.slice(start, start + bodyHeight).map((l) => fitWidth(l, innerWidth));
    while (slice.length < bodyHeight) {
      slice.push(fitWidth('', innerWidth));
    }

    const panelLines: string[] = [tabBarLine];
    if (showHeaderDivider) {
      panelLines.push(dividerLine);
    }
    panelLines.push(...slice);

    const footerText =
      safeWidth >= 78
        ? activeTab.kind === 'overview'
          ? 'Tab/←→/1-9 switch · ↑↓/jk select · Enter open · r refresh · a all · u used · Esc close'
          : 'Tab/←→/1-9 switch · ↑↓/jk/PgUp/PgDn scroll · r refresh · a all · u used · Esc close'
        : safeWidth >= 52
          ? activeTab.kind === 'overview'
            ? 'Tab/1-9 · ↑↓ · Enter · r · a · u · Esc'
            : 'Tab/1-9 · ↑↓ · r · a · u · Esc'
          : 'Tab/1-9 · r · Esc';

    return renderPanel({
      width: safeWidth,
      lines: panelLines,
      leftTitle: palette.bold(palette.chat('◆ Usage')),
      rightTitle: this.buildRightTitle(allBodyLines.length, start, Math.min(bodyHeight, allBodyLines.length - start)),
      leftFooter: palette.subtle(footerText),
      borderFn: palette.chat,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}

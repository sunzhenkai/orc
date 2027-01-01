import {
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
} from '@mariozechner/pi-tui';
import {
  formatHandoffOutcomeLabel,
  isHandoffPlanApprovalPending,
  isHandoffShapeAwaitingConfirm,
} from '../../../app/session-handoff-service.js';
import {
  getActiveLocale,
  type SessionHandoffDeliveryState,
  type SessionHandoffDispositionKind,
  type SessionHandoffView,
  type WorkSessionStatus,
} from '../../../domain/types.js';
import { t, type MessageKey } from '../../../i18n/index.js';
import {
  buildInboxMarkdownTheme,
  renderInboxSummaryLines,
} from '../inbox-summary-formatter.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { MOUSE_WHEEL_SCROLL_LINES, parseMouseInput } from '../mouse.js';
import {
  fitWidth,
  formatDurationMs,
  formatRelativeTime,
  palette,
  renderPanel,
  sanitizeInlineText,
} from '../theme.js';

export interface HandoffHistoryData {
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly sessionStatus: WorkSessionStatus;
  /** Ordered newest-first: index 0 is round #N, last index is round #1. */
  readonly handoffs: readonly SessionHandoffView[];
  /** Total persisted handoff count for the session (may exceed handoffs.length when capped). */
  readonly totalCount?: number;
}

export type HandoffHistoryAction =
  | { readonly type: 'close' }
  | {
      readonly type: 'open_inbox';
      readonly handoffId: string;
      readonly sessionCode: string;
    };

const mdTheme = buildInboxMarkdownTheme();

const DELIVERY_STATE_KEYS: Readonly<Record<SessionHandoffDeliveryState, MessageKey>> = {
  pending: 'tui.history.state.pending',
  digested: 'tui.history.state.digested',
  dismissed: 'tui.history.state.dismissed',
  superseded: 'tui.history.state.superseded',
};

const DISPOSITION_KIND_KEYS: Readonly<Record<SessionHandoffDispositionKind, MessageKey>> = {
  reply: 'tui.history.disp.reply',
  approve_plan: 'tui.history.disp.approve_plan',
  complete: 'tui.history.disp.complete',
  archive: 'tui.history.disp.archive',
  resume: 'tui.history.disp.resume',
  dismiss: 'tui.history.disp.dismiss',
  digest: 'tui.history.disp.digest',
  cancel: 'tui.history.disp.cancel',
  post_completion: 'tui.history.disp.post_completion',
  superseded: 'tui.history.disp.superseded',
};

function outcomeIcon(h: SessionHandoffView): string {
  switch (h.outcome) {
    case 'done':
      return palette.ok('✓');
    case 'failed':
      return palette.err('✗');
    case 'blocked':
      return palette.bold(palette.stuck('!'));
    default:
      if (isHandoffPlanApprovalPending(h)) return palette.warn('◆');
      if (isHandoffShapeAwaitingConfirm(h)) return palette.info('◇');
      return palette.chat('◎');
  }
}

function outcomeTag(h: SessionHandoffView): string {
  const label = formatHandoffOutcomeLabel(h);
  switch (h.outcome) {
    case 'done':
      return palette.ok(label);
    case 'failed':
      return palette.err(label);
    case 'blocked':
      return palette.bold(palette.stuck(label));
    default:
      if (isHandoffPlanApprovalPending(h)) return palette.warn(label);
      if (isHandoffShapeAwaitingConfirm(h)) return palette.info(label);
      return palette.chat(label);
  }
}

function deliveryStateBadge(state: SessionHandoffDeliveryState): string {
  const label = t(DELIVERY_STATE_KEYS[state]);
  switch (state) {
    case 'pending':
      return palette.amberPill(` ✦ ${label} `);
    case 'digested':
      return palette.activePill(` ${label} `);
    case 'dismissed':
      return palette.emeraldPill(` ${label} `);
    case 'superseded':
      return palette.surfacePill(` ${label} `);
  }
}

function styleDispositionText(
  text: string,
  kind: SessionHandoffDispositionKind | undefined,
  state: SessionHandoffDeliveryState,
): string {
  if (state === 'pending') return palette.bold(palette.warn(text));
  switch (kind) {
    case 'complete':
    case 'approve_plan':
    case 'reply':
    case 'resume':
    case 'post_completion':
      return palette.ok(text);
    case 'digest':
      return palette.info(text);
    case 'archive':
      return palette.warn(text);
    case 'cancel':
      return palette.err(text);
    case 'superseded':
      return palette.subtle(text);
    case 'dismiss':
      return palette.muted(text);
    default:
      if (state === 'digested') return palette.info(text);
      if (state === 'superseded') return palette.subtle(text);
      return palette.muted(text);
  }
}

function dispositionAccentFn(
  kind: SessionHandoffDispositionKind | undefined,
  state: SessionHandoffDeliveryState,
): (s: string) => string {
  if (state === 'pending') return palette.warn;
  switch (kind) {
    case 'complete':
    case 'approve_plan':
    case 'reply':
    case 'resume':
    case 'post_completion':
      return palette.ok;
    case 'digest':
      return palette.info;
    case 'archive':
      return palette.warn;
    case 'cancel':
      return palette.err;
    case 'superseded':
      return palette.subtle;
    case 'dismiss':
      return palette.muted;
    default:
      if (state === 'digested') return palette.info;
      if (state === 'superseded') return palette.subtle;
      return palette.muted;
  }
}

function resolveCompactDispositionLabel(h: SessionHandoffView): string {
  if (h.deliveryState === 'pending') {
    return t('tui.history.state.pending');
  }
  const explicit = h.dispositionLabel ? sanitizeInlineText(h.dispositionLabel).trim() : '';
  if (explicit) {
    return visibleWidth(explicit) > 14 ? truncateToWidth(explicit, 14, '…', false) : explicit;
  }
  if (h.dispositionKind) {
    return t(DISPOSITION_KIND_KEYS[h.dispositionKind]);
  }
  return t(DELIVERY_STATE_KEYS[h.deliveryState]);
}

function resolveFullDispositionLabel(h: SessionHandoffView): string {
  const explicit = h.dispositionLabel ? sanitizeInlineText(h.dispositionLabel).trim() : '';
  if (explicit) return explicit;
  if (h.dispositionKind) return t(DISPOSITION_KIND_KEYS[h.dispositionKind]);
  switch (h.deliveryState) {
    case 'digested':
      return t('tui.history.bannerLegacyDigested');
    case 'superseded':
      return t('tui.history.bannerLegacySuperseded');
    default:
      return t('tui.history.bannerLegacyHandled');
  }
}

function joinLeftRight(left: string, right: string, innerWidth: number): string {
  if (!right) return fitWidth(left, innerWidth);
  const rightVis = visibleWidth(right);
  if (rightVis + 4 >= innerWidth) {
    return fitWidth(left, innerWidth);
  }
  const leftBudget = innerWidth - rightVis - 2;
  const fittedLeft = fitWidth(left, leftBudget);
  const gap = Math.max(1, innerWidth - visibleWidth(fittedLeft) - rightVis);
  return fitWidth(`${fittedLeft}${' '.repeat(gap)}${right}`, innerWidth);
}

/**
 * Read-only Session Disposition History overlay (`Ctrl+Y` / `$session history`).
 * Displays all recorded background turn handoffs for a WorkSession in reverse chronological order
 * (index 0 = latest round #N, last = round #1), highlighting how each turn was disposed and
 * allowing quick jump (`n` / `Enter`) into Session Inbox for still-pending items.
 */
export class HandoffHistoryOverlayComponent implements Component, HeightAwareOverlay {
  private data: HandoffHistoryData;
  private selectedIdx = 0;
  private detailScrollOffset = 0;
  private lastDetailViewportHeight = 12;
  private lastMaxDetailScrollOffset: number | undefined;
  private summaryLinesCache: { readonly key: string; readonly lines: readonly string[] } | undefined;
  private maxHeightProvider: (() => number) | undefined;

  constructor(
    initial: HandoffHistoryData,
    private readonly onAction: (action: HandoffHistoryAction) => void,
    private readonly onChange: () => void,
  ) {
    this.data = initial;
  }

  setMaxHeightProvider(provider: () => number): void {
    this.maxHeightProvider = provider;
  }

  updateData(next: HandoffHistoryData): void {
    const prevId = this.getSelectedHandoff()?.id;
    this.data = next;
    this.summaryLinesCache = undefined;
    this.lastMaxDetailScrollOffset = undefined;

    if (next.handoffs.length === 0) {
      this.selectedIdx = 0;
      this.detailScrollOffset = 0;
    } else if (prevId) {
      const sameIdx = next.handoffs.findIndex((h) => h.id === prevId);
      if (sameIdx >= 0) {
        this.selectedIdx = sameIdx;
      } else {
        this.selectedIdx = Math.min(this.selectedIdx, next.handoffs.length - 1);
        this.detailScrollOffset = 0;
      }
    } else if (this.selectedIdx >= next.handoffs.length) {
      this.selectedIdx = next.handoffs.length - 1;
      this.detailScrollOffset = 0;
    }
    this.onChange();
  }

  invalidate(): void {
    this.summaryLinesCache = undefined;
    this.lastMaxDetailScrollOffset = undefined;
  }

  getSelectedIndex(): number {
    return this.selectedIdx;
  }

  getSelectedHandoff(): SessionHandoffView | undefined {
    return this.data.handoffs[this.selectedIdx];
  }

  getDetailScrollOffset(): number {
    return this.detailScrollOffset;
  }

  private selectIndex(nextIdx: number): void {
    const count = this.data.handoffs.length;
    if (count === 0) return;
    const clamped = Math.max(0, Math.min(nextIdx, count - 1));
    if (clamped === this.selectedIdx) return;
    this.selectedIdx = clamped;
    this.detailScrollOffset = 0;
    this.lastMaxDetailScrollOffset = undefined;
    this.onChange();
  }

  private scrollDetail(delta: number): void {
    const rawNext = Math.max(0, this.detailScrollOffset + delta);
    const next =
      this.lastMaxDetailScrollOffset !== undefined
        ? Math.min(this.lastMaxDetailScrollOffset, rawNext)
        : rawNext;
    if (next === this.detailScrollOffset) return;
    this.detailScrollOffset = next;
    this.onChange();
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;

    const mouse = parseMouseInput(data);
    if (mouse) {
      if (this.data.handoffs.length > 0) {
        if (mouse.kind === 'wheel_up') {
          this.scrollDetail(-MOUSE_WHEEL_SCROLL_LINES);
        } else if (mouse.kind === 'wheel_down') {
          this.scrollDetail(MOUSE_WHEEL_SCROLL_LINES);
        }
      }
      return;
    }

    if (
      matchesKey(data, 'escape') ||
      data === 'q' ||
      data === 'Q' ||
      matchesKey(data, 'ctrl+y')
    ) {
      if (isKeyRepeat(data)) return;
      this.onAction({ type: 'close' });
      return;
    }

    const count = this.data.handoffs.length;
    if (count === 0) return;

    const selected = this.data.handoffs[this.selectedIdx]!;

    // Jump into Session Inbox for pending handoffs only
    if (data === 'n' || data === 'N' || matchesKey(data, 'enter')) {
      if (isKeyRepeat(data)) return;
      if (selected.deliveryState === 'pending') {
        this.onAction({
          type: 'open_inbox',
          handoffId: selected.id,
          sessionCode: selected.sessionCode,
        });
      }
      return;
    }

    const pageStep = Math.max(4, this.lastDetailViewportHeight - 2);

    // Detail scrolling (always active for both single & multi records)
    if (matchesKey(data, 'pageDown')) {
      this.scrollDetail(pageStep);
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.scrollDetail(-pageStep);
      return;
    }
    if (matchesKey(data, 'shift+down') || data === 'j') {
      this.scrollDetail(1);
      return;
    }
    if (matchesKey(data, 'shift+up') || data === 'k') {
      this.scrollDetail(-1);
      return;
    }
    if (matchesKey(data, 'home') || data === 'g') {
      this.scrollDetail(-this.detailScrollOffset);
      return;
    }
    if (matchesKey(data, 'end') || data === 'G') {
      const target = this.lastMaxDetailScrollOffset ?? Number.MAX_SAFE_INTEGER;
      if (target !== this.detailScrollOffset) {
        this.detailScrollOffset = target;
        this.onChange();
      }
      return;
    }

    // Single record: Up/Down scroll detail directly
    if (count === 1) {
      if (matchesKey(data, 'down')) {
        this.scrollDetail(1);
      } else if (matchesKey(data, 'up')) {
        this.scrollDetail(-1);
      }
      return;
    }

    // Multi record: switch active handoff in list and reset detail scroll
    if (
      matchesKey(data, 'up') ||
      matchesKey(data, 'left') ||
      data === 'h' ||
      matchesKey(data, 'shift+tab') ||
      matchesKey(data, 'ctrl+up') ||
      data === '['
    ) {
      this.selectIndex((this.selectedIdx - 1 + count) % count);
      return;
    }
    if (
      matchesKey(data, 'down') ||
      matchesKey(data, 'right') ||
      data === 'l' ||
      matchesKey(data, 'tab') ||
      matchesKey(data, 'ctrl+down') ||
      data === ']'
    ) {
      this.selectIndex((this.selectedIdx + 1) % count);
      return;
    }
    if (/^[1-9]$/u.test(data)) {
      const idx = Number.parseInt(data, 10) - 1;
      if (idx < count) {
        this.selectIndex(idx);
      }
    }
  }

  private renderDispositionBanner(selected: SessionHandoffView, innerWidth: number): string[] {
    const accent = dispositionAccentFn(selected.dispositionKind, selected.deliveryState);
    const bar = accent('▌');

    if (selected.deliveryState === 'pending') {
      const left = `${bar} ${palette.bold(palette.warn(t('tui.history.bannerPending')))}`;
      const right = palette.bold(palette.task(t('tui.history.bannerPendingHint')));
      if (visibleWidth(left) + visibleWidth(right) + 2 <= innerWidth) {
        return [joinLeftRight(left, right, innerWidth)];
      }
      return [
        fitWidth(left, innerWidth),
        fitWidth(`  ${right}`, innerWidth),
      ];
    }

    const dispLabel = resolveFullDispositionLabel(selected);
    const styledLabel = palette.bold(
      styleDispositionText(dispLabel, selected.dispositionKind, selected.deliveryState),
    );
    const dispTime = selected.disposedAt ?? selected.updatedAt;
    const timeTag = palette.subtle(formatRelativeTime(dispTime));
    const prefix = `${bar} ${palette.muted(`${t('tui.history.bannerLabel')}:`)} ${styledLabel}`;
    const detail = selected.dispositionDetail
      ? sanitizeInlineText(selected.dispositionDetail).trim()
      : '';

    if (!detail) {
      return [joinLeftRight(prefix, timeTag, innerWidth)];
    }

    const inlineCandidate = `${prefix} ${palette.subtle('·')} ${palette.ink(detail)}`;
    if (visibleWidth(inlineCandidate) + visibleWidth(timeTag) + 2 <= innerWidth) {
      return [joinLeftRight(inlineCandidate, timeTag, innerWidth)];
    }

    return [
      joinLeftRight(prefix, timeTag, innerWidth),
      fitWidth(`  ${palette.muted(detail)}`, innerWidth),
    ];
  }

  render(width: number): string[] {
    const safeWidth = Math.max(46, width);
    const padX = safeWidth >= 60 ? 2 : 1;
    const innerWidth = Math.max(30, safeWidth - 2 - padX * 2);
    const maxHeight = Math.max(14, Math.floor(this.maxHeightProvider?.() ?? 32));
    const innerBudget = Math.max(10, maxHeight - 2);
    const cleanTitle = sanitizeInlineText(this.data.sessionTitle);
    const count = this.data.handoffs.length;
    const totalCount = Math.max(count, this.data.totalCount ?? count);

    // 0-record empty state
    if (count === 0) {
      const emptyLines = [
        '',
        fitWidth(palette.ink(t('tui.history.emptyTitle')), innerWidth),
        fitWidth(palette.muted(t('tui.history.emptyDesc')), innerWidth),
        '',
      ];
      while (emptyLines.length < innerBudget) {
        emptyLines.push('');
      }
      return renderPanel({
        width: safeWidth,
        lines: emptyLines.slice(0, innerBudget),
        leftTitle: `${palette.amberPill(t('tui.history.title'))} ${palette.bold(palette.task(this.data.sessionCode))} ${palette.muted(cleanTitle)}`,
        rightTitle: palette.muted(t('tui.history.emptyRightTitle')),
        leftFooter: palette.subtle(t('tui.history.emptyFooter')),
        borderFn: palette.task,
        paddingX: padX,
        opaqueBg: true,
        bgCode: palette.backdropBgCode,
      });
    }

    const lines: string[] = [];

    // Multi-record compact selector list (hidden when count === 1 to maximize detail viewport)
    if (count > 1) {
      const maxListCap = innerBudget >= 24 ? 5 : 4;
      const maxListRows = Math.min(
        count,
        Math.max(2, Math.min(maxListCap, Math.floor(innerBudget * 0.28))),
      );
      const listStart = Math.max(
        0,
        Math.min(this.selectedIdx - Math.floor(maxListRows / 2), count - maxListRows),
      );
      const visibleList = this.data.handoffs.slice(listStart, listStart + maxListRows);

      for (let i = 0; i < visibleList.length; i += 1) {
        const h = visibleList[i]!;
        const absIdx = listStart + i;
        const roundNum = totalCount - absIdx;
        const isSel = absIdx === this.selectedIdx;
        const pointer = isSel ? palette.bold(palette.task('▸')) : ' ';
        const num = absIdx < 9 ? palette.muted(`${absIdx + 1}`) : ' ';
        const roundTag = isSel
          ? palette.bold(palette.task(t('tui.history.roundTag', { round: roundNum })))
          : palette.muted(t('tui.history.roundTag', { round: roundNum }));
        const icon = outcomeIcon(h);
        const dispShort = styleDispositionText(
          resolveCompactDispositionLabel(h),
          h.dispositionKind,
          h.deliveryState,
        );
        const headline = sanitizeInlineText(h.headline || h.sessionTitle);
        const age = (isSel ? palette.muted : palette.subtle)(formatRelativeTime(h.createdAt));

        const leftRow = `${pointer}${num} ${roundTag} ${icon} [${dispShort}] ${isSel ? palette.brightInk(headline) : palette.ink(headline)}`;
        const fitted = joinLeftRight(leftRow, age, innerWidth);
        lines.push(isSel ? palette.selectedRow(fitted) : fitted);
      }

      const hiddenAbove = listStart;
      const hiddenBelow = Math.max(0, count - (listStart + visibleList.length));
      if (hiddenAbove > 0 || hiddenBelow > 0) {
        const hints: string[] = [];
        if (hiddenAbove > 0) hints.push(t('tui.history.listMoreAbove', { count: hiddenAbove }));
        if (hiddenBelow > 0) hints.push(t('tui.history.listMoreBelow', { count: hiddenBelow }));
        const hintText = ` ${hints.join(' · ')} `;
        const hintVis = visibleWidth(hintText);
        if (hintVis + 4 <= innerWidth) {
          const leftRule = Math.max(2, innerWidth - hintVis - 2);
          const rightRule = Math.max(0, innerWidth - leftRule - hintVis);
          lines.push(
            fitWidth(
              `${palette.border('─'.repeat(leftRule))}${palette.subtle(hintText)}${palette.border('─'.repeat(rightRule))}`,
              innerWidth,
            ),
          );
        } else {
          lines.push(palette.border('─'.repeat(innerWidth)));
        }
      } else {
        lines.push(palette.border('─'.repeat(innerWidth)));
      }
    }

    const selected = this.data.handoffs[this.selectedIdx]!;
    const selectedRound = totalCount - this.selectedIdx;

    // Render summary body with caching
    const noColorKey =
      Boolean(process.env['NO_COLOR']) || process.env['TERM'] === 'dumb' ? '1' : '0';
    const quickActions = selected.quickActions;
    const replyKey = (quickActions ?? [])
      .filter((a) => a.kind === 'reply')
      .map((a) => `${a.id}:${a.label}:${a.description ?? ''}:${a.recommended ? '1' : '0'}`)
      .join('|');
    const structKey = selected.structuredSummary ? '1' : '0';
    const failKey = selected.distillFailureReason ?? '';
    const cacheKey = `${getActiveLocale()}:${selected.id}:${selected.outcome}:${selected.workSessionStatus}:${selected.deliveryState}:${selected.summarySource}:${structKey}:${failKey}:${innerWidth}:${noColorKey}:${selected.summaryMarkdown}:${selected.artifacts.join(',')}:${replyKey}`;

    let renderedDetailLines: string[];
    if (this.summaryLinesCache && this.summaryLinesCache.key === cacheKey) {
      renderedDetailLines = [...this.summaryLinesCache.lines];
    } else {
      renderedDetailLines = renderInboxSummaryLines({
        summaryMarkdown: selected.summaryMarkdown,
        ...(selected.structuredSummary
          ? { structuredSummary: selected.structuredSummary }
          : {}),
        summarySource: selected.summarySource,
        ...(selected.distillFailureReason
          ? { distillFailureReason: selected.distillFailureReason }
          : {}),
        artifacts: selected.artifacts,
        ...(quickActions ? { quickActions } : {}),
        outcome: selected.outcome,
        workSessionStatus: selected.workSessionStatus,
        width: innerWidth,
        markdownTheme: mdTheme,
      });
      this.summaryLinesCache = { key: cacheKey, lines: [...renderedDetailLines] };
    }
    while (
      renderedDetailLines.length > 1 &&
      visibleWidth(renderedDetailLines[renderedDetailLines.length - 1]!.trim()) === 0
    ) {
      renderedDetailLines.pop();
    }

    // Build disposition banner first to know exact header height
    const bannerLines = this.renderDispositionBanner(selected, innerWidth);
    const detailHeaderRows = 1 + bannerLines.length + 1; // meta line + banner + spacer
    const detailViewportRows = Math.max(2, innerBudget - lines.length - detailHeaderRows);
    this.lastDetailViewportHeight = detailViewportRows;

    const totalDetailLines = renderedDetailLines.length;
    const rowsWhenAtBottom =
      totalDetailLines > detailViewportRows && detailViewportRows >= 3
        ? detailViewportRows - 1
        : detailViewportRows;
    const maxScroll = Math.max(0, totalDetailLines - rowsWhenAtBottom);
    this.lastMaxDetailScrollOffset = maxScroll;
    if (this.detailScrollOffset > maxScroll) {
      this.detailScrollOffset = maxScroll;
    }

    let finalHasAbove = false;
    let finalHasBelow = false;
    let visibleContentRows = detailViewportRows;
    if (totalDetailLines > detailViewportRows) {
      finalHasAbove = this.detailScrollOffset > 0 && detailViewportRows >= 3;
      const afterAbove = detailViewportRows - (finalHasAbove ? 1 : 0);
      finalHasBelow = this.detailScrollOffset + afterAbove < totalDetailLines && afterAbove >= 2;
      visibleContentRows = Math.max(1, afterAbove - (finalHasBelow ? 1 : 0));
    }

    const slice = renderedDetailLines.slice(
      this.detailScrollOffset,
      this.detailScrollOffset + visibleContentRows,
    );

    // Detail meta header line: Round #k/N · outcome · deliveryState · dur · createdAt · source | line progress
    const roundBadge = palette.bold(
      palette.task(t('tui.history.roundOf', { round: selectedRound, total: totalCount })),
    );
    const statusBadge = `[${outcomeTag(selected)}]`;
    const stateBadge = deliveryStateBadge(selected.deliveryState);
    const durPart =
      selected.durationMs > 0
        ? ` ${palette.subtle(`· ${formatDurationMs(selected.durationMs)}`)}`
        : '';
    const timePart = ` ${palette.subtle(`· ${formatRelativeTime(selected.createdAt)}`)}`;
    const sourceLabel =
      selected.summarySource === 'llm'
        ? t('tui.history.sourceLlm')
        : t('tui.history.sourceHeuristic');
    const sourcePart = ` ${palette.faint(`· ${sourceLabel}`)}`;

    const detailLeft = `${outcomeIcon(selected)} ${roundBadge} ${statusBadge} ${stateBadge}${durPart}${timePart}${sourcePart}`;
    const lineMeta =
      totalDetailLines > detailViewportRows
        ? palette.muted(
            t('tui.history.linesRange', {
              start: this.detailScrollOffset + 1,
              end: Math.min(totalDetailLines, this.detailScrollOffset + slice.length),
              total: totalDetailLines,
            }),
          )
        : palette.subtle(t('tui.history.linesCount', { count: totalDetailLines }));

    lines.push(joinLeftRight(detailLeft, lineMeta, innerWidth));
    lines.push(...bannerLines);
    lines.push('');

    // Scrollable detail body
    const bodyBlock: string[] = [];
    if (finalHasAbove) {
      bodyBlock.push(
        fitWidth(
          palette.subtle(t('tui.history.moreAbove', { count: this.detailScrollOffset })),
          innerWidth,
        ),
      );
    }
    for (const l of slice) {
      bodyBlock.push(fitWidth(l, innerWidth));
    }
    if (finalHasBelow) {
      const remBelow = Math.max(0, totalDetailLines - (this.detailScrollOffset + slice.length));
      bodyBlock.push(
        fitWidth(
          palette.subtle(t('tui.history.moreBelow', { count: remBelow })),
          innerWidth,
        ),
      );
    }
    while (bodyBlock.length < detailViewportRows) {
      bodyBlock.push('');
    }
    lines.push(...bodyBlock);

    const countLabel =
      totalCount === 1
        ? t('tui.history.titleSingle')
        : t('tui.history.titleCount', { count: totalCount });
    const leftTitle = `${palette.amberPill(t('tui.history.title'))} ${palette.bold(palette.task(this.data.sessionCode))} ${palette.brightInk(cleanTitle)} ${palette.subtle('·')} ${palette.muted(countLabel)}`;
    const rightTitle =
      safeWidth < 82
        ? palette.muted(t('tui.history.rightNarrow'))
        : count > 1
          ? palette.muted(t('tui.history.rightMulti'))
          : palette.muted(t('tui.history.rightSingle'));
    const isPending = selected.deliveryState === 'pending';
    const leftFooter =
      count > 1
        ? isPending
          ? palette.task(t('tui.history.footerMultiPending'))
          : palette.subtle(t('tui.history.footerMulti'))
        : isPending
          ? palette.task(t('tui.history.footerSinglePending'))
          : palette.subtle(t('tui.history.footerSingle'));

    return renderPanel({
      width: safeWidth,
      lines: lines.slice(0, innerBudget),
      leftTitle,
      rightTitle,
      leftFooter,
      borderFn: palette.task,
      paddingX: padX,
      opaqueBg: true,
      bgCode: palette.backdropBgCode,
    });
  }
}

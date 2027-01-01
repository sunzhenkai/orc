import { Markdown, isKeyRepeat, matchesKey, type Component } from '@mariozechner/pi-tui';
import type { SessionPlan, WorkSession } from '../../../domain/types.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { normalizeMarkdownForTerminal } from '../markdown-utils.js';
import { t, type MessageKey } from '../../../i18n/index.js';
import { buildMarkdownTheme, fitWidth, palette, renderPanel } from '../theme.js';

export type PlanViewerAction = 'approve' | 'revise' | 'close';

const TABS: readonly { readonly key: string; readonly labelKey: MessageKey }[] = [
  { key: '0', labelKey: 'tui.plan.tabFull' },
  { key: '1', labelKey: 'tui.plan.tabAnalysis' },
  { key: '2', labelKey: 'tui.plan.tabSteps' },
  { key: '3', labelKey: 'tui.plan.tabRisks' },
  { key: '4', labelKey: 'tui.plan.tabAcceptance' },
] as const;

const mdTheme = buildMarkdownTheme();

/**
 * 4-Section Structured Plan Reviewer overlay (Ctrl+P / $plan show).
 */
export class PlanViewerComponent implements Component, HeightAwareOverlay {
  private activeTab = 0;
  private scrollOffset = 0;
  private lastBodyHeight = 16;
  private maxHeightProvider: (() => number) | undefined;
  private cachedMaxTabWidth = -1;
  private cachedMaxTabLines = 0;

  constructor(
    private readonly session: WorkSession,
    private readonly plan: SessionPlan,
    private readonly onAction: (action: PlanViewerAction) => void,
    private readonly onChange: () => void,
  ) {}

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  invalidate(): void {
    this.cachedMaxTabWidth = -1;
    this.cachedMaxTabLines = 0;
  }

  private markdownForTab(tabIndex: number): string {
    switch (tabIndex) {
      case 1:
        return `${t('tui.plan.headingAnalysis')}\n\n${this.plan.sections.analysis}`;
      case 2:
        return `${t('tui.plan.headingSteps')}\n\n${this.plan.sections.steps}`;
      case 3:
        return `${t('tui.plan.headingRisks')}\n\n${this.plan.sections.risks}`;
      case 4:
        return `${t('tui.plan.headingAcceptance')}\n\n${this.plan.sections.acceptance}`;
      default:
        return this.plan.markdown;
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape') || data === 'q' || matchesKey(data, 'ctrl+p')) {
      if (isKeyRepeat(data)) return;
      this.onAction('close');
      return;
    }
    if (data === 'a' || data === 'A') {
      this.onAction('approve');
      return;
    }
    if (data === 'r' || data === 'R') {
      this.onAction('revise');
      return;
    }
    if (data >= '0' && data <= '4') {
      this.activeTab = Number.parseInt(data, 10);
      this.scrollOffset = 0;
      this.onChange();
      return;
    }
    if (matchesKey(data, 'left') || data === 'h') {
      this.activeTab = (this.activeTab - 1 + TABS.length) % TABS.length;
      this.scrollOffset = 0;
      this.onChange();
      return;
    }
    if (matchesKey(data, 'right') || data === 'l' || matchesKey(data, 'tab')) {
      this.activeTab = (this.activeTab + 1) % TABS.length;
      this.scrollOffset = 0;
      this.onChange();
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      this.scrollOffset += 1;
      this.onChange();
      return;
    }
    if (matchesKey(data, 'up') || data === 'k') {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.onChange();
      return;
    }
    if (matchesKey(data, 'pageDown')) {
      this.scrollOffset += Math.max(4, this.lastBodyHeight - 2);
      this.onChange();
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.scrollOffset = Math.max(0, this.scrollOffset - Math.max(4, this.lastBodyHeight - 2));
      this.onChange();
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(12, width);
    const padX = safeWidth >= 20 ? 1 : 0;
    const innerWidth = Math.max(4, safeWidth - 2 - padX * 2);
    const maxTotalHeight = this.maxHeightProvider ? Math.max(7, Math.floor(this.maxHeightProvider())) : 24;

    const tabBar = TABS.map((tab, idx) => {
      const label = t(tab.labelKey);
      return idx === this.activeTab ? palette.amberPill(` ${label} `) : palette.subtle(` ${label} `);
    }).join(' ');

    let contentLines: string[] = [];
    if (this.cachedMaxTabWidth !== innerWidth) {
      let maxTabLines = 0;
      for (let idx = 0; idx < TABS.length; idx += 1) {
        const rendered = new Markdown(
          normalizeMarkdownForTerminal(this.markdownForTab(idx)),
          0,
          0,
          mdTheme,
          { color: palette.ink },
        ).render(innerWidth);
        if (rendered.length > maxTabLines) {
          maxTabLines = rendered.length;
        }
        if (idx === this.activeTab) {
          contentLines = rendered;
        }
      }
      this.cachedMaxTabWidth = innerWidth;
      this.cachedMaxTabLines = maxTabLines;
    } else {
      const md = new Markdown(
        normalizeMarkdownForTerminal(this.markdownForTab(this.activeTab)),
        0,
        0,
        mdTheme,
        { color: palette.ink },
      );
      contentLines = md.render(innerWidth);
    }

    // Overhead: top/bottom border (2) + tabBar (1) + divider (1) = 4
    const maxViewport = Math.max(3, maxTotalHeight - 4);
    const stableViewport = Math.min(maxViewport, Math.max(3, this.cachedMaxTabLines));
    this.lastBodyHeight = stableViewport;
    const maxOffset = Math.max(0, contentLines.length - stableViewport);
    if (this.scrollOffset > maxOffset) this.scrollOffset = maxOffset;

    const slice = contentLines.slice(this.scrollOffset, this.scrollOffset + stableViewport);
    while (slice.length < stableViewport) {
      slice.push('');
    }
    const scrollTag =
      contentLines.length > stableViewport
        ? palette.subtle(
            t('tui.plan.linesRange', {
              start: this.scrollOffset + 1,
              end: Math.min(contentLines.length, this.scrollOffset + stableViewport),
              total: contentLines.length,
            }),
          )
        : palette.subtle(t('tui.plan.linesCount', { count: contentLines.length }));

    const panelLines: string[] = [
      fitWidth(tabBar, innerWidth),
      palette.border('─'.repeat(innerWidth)),
      ...slice,
    ];

    const statusPill =
      this.plan.status === 'approved'
        ? palette.emeraldPill(t('tui.plan.approvedPill'))
        : palette.amberPill(` ${this.plan.status.toUpperCase()} `);

    return renderPanel({
      width: safeWidth,
      lines: panelLines,
      leftTitle: `${palette.bold(palette.task(`◆ ${this.session.code}`))} ${palette.ink(t('tui.plan.title', { version: this.plan.version }))} ${statusPill}`,
      rightTitle: scrollTag,
      leftFooter: `${palette.muted('0-4/←→')} ${palette.subtle(t('tui.plan.footerSection'))}  ${palette.muted('↑↓')} ${palette.subtle(t('tui.plan.footerScroll'))}  ${palette.ok(t('tui.plan.footerApprove'))}  ${palette.task(t('tui.plan.footerRevise'))}  ${palette.subtle(t('tui.plan.footerClose'))}`,
      borderFn: palette.task,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}

import { Markdown, isKeyRepeat, matchesKey, type Component } from '@mariozechner/pi-tui';
import type { Task, TaskPlan } from '../../../domain/types.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { normalizeMarkdownForTerminal } from '../markdown-utils.js';
import { buildMarkdownTheme, fitWidth, palette, renderPanel } from '../theme.js';

export type PlanViewerAction = 'approve' | 'revise' | 'close';

const TABS = [
  { key: '0', label: '全文' },
  { key: '1', label: '1.问题分析' },
  { key: '2', label: '2.实施步骤' },
  { key: '3', label: '3.风险与应对' },
  { key: '4', label: '4.验收标准' },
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

  constructor(
    private readonly task: Task,
    private readonly plan: TaskPlan,
    private readonly onAction: (action: PlanViewerAction) => void,
    private readonly onChange: () => void,
  ) {}

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  invalidate(): void {
    // Re-rendered dynamically
  }

  private currentMarkdown(): string {
    switch (this.activeTab) {
      case 1:
        return `## 问题分析\n\n${this.plan.sections.analysis}`;
      case 2:
        return `## 实施步骤\n\n${this.plan.sections.steps}`;
      case 3:
        return `## 风险与应对\n\n${this.plan.sections.risks}`;
      case 4:
        return `## 验收标准\n\n${this.plan.sections.acceptance}`;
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

    const tabBar = TABS.map((t, idx) =>
      idx === this.activeTab ? palette.amberPill(` ${t.label} `) : palette.subtle(` ${t.label} `),
    ).join(' ');

    const md = new Markdown(normalizeMarkdownForTerminal(this.currentMarkdown()), 0, 0, mdTheme, {
      color: palette.ink,
    });
    const contentLines = md.render(innerWidth);
    // Overhead: top/bottom border (2) + tabBar (1) + divider (1) = 4
    const maxViewport = Math.max(3, Math.min(20, maxTotalHeight - 4));
    this.lastBodyHeight = maxViewport;
    const maxOffset = Math.max(0, contentLines.length - maxViewport);
    if (this.scrollOffset > maxOffset) this.scrollOffset = maxOffset;

    const slice = contentLines.slice(this.scrollOffset, this.scrollOffset + maxViewport);
    const scrollTag =
      contentLines.length > maxViewport
        ? palette.subtle(
            `lines ${this.scrollOffset + 1}-${Math.min(contentLines.length, this.scrollOffset + maxViewport)}/${contentLines.length}`,
          )
        : palette.subtle(`${contentLines.length} lines`);

    const panelLines: string[] = [
      fitWidth(tabBar, innerWidth),
      palette.border('─'.repeat(innerWidth)),
      ...slice,
    ];

    const statusPill =
      this.plan.status === 'approved'
        ? palette.emeraldPill(' APPROVED ')
        : palette.amberPill(` ${this.plan.status.toUpperCase()} `);

    return renderPanel({
      width: safeWidth,
      lines: panelLines,
      leftTitle: `${palette.bold(palette.task(`◆ ${this.task.code}`))} ${palette.ink(`Plan v${this.plan.version}`)} ${statusPill}`,
      rightTitle: scrollTag,
      leftFooter: `${palette.muted('0-4/←→')} ${palette.subtle('section')}  ${palette.muted('↑↓')} ${palette.subtle('scroll')}  ${palette.ok('[A] approve')}  ${palette.task('[R] revise')}  ${palette.subtle('[Esc] close')}`,
      borderFn: palette.task,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}

import { Markdown, isKeyRepeat, matchesKey, visibleWidth, type Component } from '@mariozechner/pi-tui';
import { formatOutcomeLabelZh } from '../../../app/task-handoff-service.js';
import type { TaskHandoffView } from '../../../domain/types.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import { normalizeMarkdownForTerminal } from '../markdown-utils.js';
import {
  buildMarkdownTheme,
  fitWidth,
  formatDurationMs,
  formatRelativeTime,
  palette,
  renderPanel,
  sanitizeInlineText,
} from '../theme.js';

export interface TaskInboxData {
  readonly domainSlug: string;
  readonly handoffs: readonly TaskHandoffView[];
  readonly busy: boolean;
  /** Optional map from taskId to the task's latest full assistant reply for `e`/`Tab` full view. */
  readonly fullReplyByTaskId?: ReadonlyMap<string, string>;
}

export type TaskInboxAction =
  | { readonly type: 'close' }
  | { readonly type: 'digest_one'; readonly handoffId: string; readonly taskCode: string }
  | { readonly type: 'digest_all' }
  | { readonly type: 'complete_task'; readonly handoffId: string; readonly taskCode: string }
  | {
      readonly type: 'reply_task';
      readonly handoffId: string;
      readonly taskCode: string;
      readonly prompt: string;
    }
  | { readonly type: 'resume_task'; readonly handoffId: string; readonly taskCode: string }
  | { readonly type: 'inspect_task'; readonly handoffId: string; readonly taskCode: string }
  | { readonly type: 'dismiss_one'; readonly handoffId: string; readonly taskCode: string }
  | { readonly type: 'cancel_task'; readonly handoffId: string; readonly taskCode: string };

const mdTheme = buildMarkdownTheme();

function outcomeIcon(h: TaskHandoffView): string {
  switch (h.outcome) {
    case 'completed':
      return palette.ok('✓');
    case 'failed':
      return palette.err('✗');
    case 'blocked':
      return palette.bold(palette.stuck('!'));
    default:
      if (h.currentTaskStatus === 'plan_ready') return palette.warn('◆');
      return palette.chat('◎');
  }
}

function outcomeTag(h: TaskHandoffView): string {
  const label = formatOutcomeLabelZh(h.outcome, h.currentTaskStatus);
  switch (h.outcome) {
    case 'completed':
      return palette.ok(label);
    case 'failed':
      return palette.err(label);
    case 'blocked':
      return palette.bold(palette.stuck(label));
    default:
      return palette.chat(label);
  }
}

function isPrintableInput(data: string): boolean {
  if (!data || data.startsWith('\x1b')) return false;
  for (const ch of data) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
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
 * Interactive Task Handoff Inbox overlay (`Ctrl+N` / `$inbox`):
 * lets the user read Markdown-rendered, scrollable summaries (or full task replies) of
 * finished background turns/tasks and dispose of them right from the Main Session
 * (digest, complete, inline follow-up reply, resume/retry, inspect full transcript,
 * mark read, or cancel) without interrupting any ongoing conversation.
 */
export class TaskInboxOverlayComponent implements Component, HeightAwareOverlay {
  private data: TaskInboxData;
  private selectedIdx = 0;
  private detailScrollOffset = 0;
  private lastDetailViewportHeight = 14;
  private showFullReply = false;
  private mdCache: { readonly key: string; readonly component: Markdown } | undefined;
  private replyDraft: string | undefined;
  private replyTarget: TaskHandoffView | undefined;
  private maxHeightProvider: (() => number) | undefined;

  constructor(
    initial: TaskInboxData,
    private readonly onAction: (action: TaskInboxAction) => void,
    private readonly onChange: () => void,
  ) {
    this.data = initial;
  }

  setMaxHeightProvider(provider: () => number): void {
    this.maxHeightProvider = provider;
  }

  updateData(next: TaskInboxData): void {
    const prevSelectedId = this.data.handoffs[this.selectedIdx]?.id;
    this.data = next;
    if (this.replyTarget && !next.handoffs.some((h) => h.id === this.replyTarget?.id)) {
      this.replyTarget = undefined;
      this.replyDraft = undefined;
    }
    if (next.handoffs.length === 0) {
      this.selectedIdx = 0;
      this.detailScrollOffset = 0;
      this.showFullReply = false;
    } else if (prevSelectedId) {
      const sameIdx = next.handoffs.findIndex((h) => h.id === prevSelectedId);
      if (sameIdx >= 0) {
        this.selectedIdx = sameIdx;
      } else {
        if (this.selectedIdx >= next.handoffs.length) {
          this.selectedIdx = next.handoffs.length - 1;
        }
        this.detailScrollOffset = 0;
        this.showFullReply = false;
      }
    } else if (this.selectedIdx >= next.handoffs.length) {
      this.selectedIdx = next.handoffs.length - 1;
      this.detailScrollOffset = 0;
      this.showFullReply = false;
    }
    this.onChange();
  }

  getSelectedHandoff(): TaskHandoffView | undefined {
    return this.data.handoffs[this.selectedIdx];
  }

  isReplying(): boolean {
    return this.replyTarget !== undefined;
  }

  getDetailScrollOffset(): number {
    return this.detailScrollOffset;
  }

  isShowingFullReply(): boolean {
    return this.showFullReply;
  }

  invalidate(): void {
    this.mdCache?.component.invalidate();
  }

  private selectIndex(nextIdx: number): void {
    if (nextIdx === this.selectedIdx) return;
    this.selectedIdx = nextIdx;
    this.detailScrollOffset = 0;
    this.showFullReply = false;
    this.onChange();
  }

  private scrollDetail(delta: number): void {
    const next = Math.max(0, this.detailScrollOffset + delta);
    if (next !== this.detailScrollOffset) {
      this.detailScrollOffset = next;
      this.onChange();
    }
  }

  private getMarkdownComponent(cacheKey: string, markdown: string): Markdown {
    if (this.mdCache && this.mdCache.key === cacheKey) {
      return this.mdCache.component;
    }
    const normalized = normalizeMarkdownForTerminal(markdown);
    const component = new Markdown(normalized, 0, 0, mdTheme, { color: palette.ink });
    this.mdCache = { key: cacheKey, component };
    return component;
  }

  private resolveDetailMarkdown(selected: TaskHandoffView): {
    readonly markdown: string;
    readonly hasDistinctFullReply: boolean;
    readonly showingFull: boolean;
  } {
    const fullReply = this.data.fullReplyByTaskId?.get(selected.taskId)?.trim();
    const hasDistinctFullReply = Boolean(
      fullReply && fullReply !== selected.summaryMarkdown.trim(),
    );
    const showingFull = this.showFullReply && hasDistinctFullReply;
    let markdown = showingFull ? fullReply! : selected.summaryMarkdown;
    if (
      !showingFull &&
      selected.artifacts.length > 0 &&
      !selected.summaryMarkdown.includes(selected.artifacts[0]!)
    ) {
      const artifactLinks = selected.artifacts
        .slice(0, 8)
        .map((a) => `\`${a}\``)
        .join(', ');
      markdown = `${markdown}\n\n**产物**：${artifactLinks}`;
    }
    return { markdown, hasDistinctFullReply, showingFull };
  }

  handleInput(data: string): void {
    // Inline quick follow-up reply input mode (stays in Main Session!)
    if (this.replyTarget !== undefined) {
      if (matchesKey(data, 'escape')) {
        this.replyTarget = undefined;
        this.replyDraft = undefined;
        this.onChange();
        return;
      }
      if (matchesKey(data, 'enter')) {
        const prompt = (this.replyDraft ?? '').trim();
        const target = this.replyTarget;
        if (!prompt) {
          this.replyTarget = undefined;
          this.replyDraft = undefined;
          this.onChange();
          return;
        }
        this.replyTarget = undefined;
        this.replyDraft = undefined;
        this.onAction({
          type: 'reply_task',
          handoffId: target.id,
          taskCode: target.taskCode,
          prompt,
        });
        return;
      }
      if (matchesKey(data, 'backspace') || data === '\x7f' || data === '\b') {
        const chars = Array.from(this.replyDraft ?? '');
        chars.pop();
        this.replyDraft = chars.join('');
        this.onChange();
        return;
      }
      if (matchesKey(data, 'ctrl+u')) {
        this.replyDraft = '';
        this.onChange();
        return;
      }
      if (isPrintableInput(data)) {
        this.replyDraft = `${this.replyDraft ?? ''}${data}`;
        this.onChange();
      }
      return;
    }

    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+n') || data === 'q' || data === 'Q') {
      if (isKeyRepeat(data)) return;
      this.onAction({ type: 'close' });
      return;
    }

    const count = this.data.handoffs.length;
    if (count === 0) return;

    const pageStep = Math.max(4, this.lastDetailViewportHeight - 2);
    if (matchesKey(data, 'pageDown') || data === ']') {
      this.scrollDetail(pageStep);
      return;
    }
    if (matchesKey(data, 'pageUp') || data === '[') {
      this.scrollDetail(-pageStep);
      return;
    }
    if (matchesKey(data, 'shift+down') || data === 'J') {
      this.scrollDetail(2);
      return;
    }
    if (matchesKey(data, 'shift+up') || data === 'K') {
      this.scrollDetail(-2);
      return;
    }

    if (matchesKey(data, 'up') || data === 'k') {
      if (count === 1) {
        this.scrollDetail(-1);
      } else {
        this.selectIndex((this.selectedIdx - 1 + count) % count);
      }
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (count === 1) {
        this.scrollDetail(1);
      } else {
        this.selectIndex((this.selectedIdx + 1) % count);
      }
      return;
    }

    if (/^[1-9]$/u.test(data)) {
      const idx = Number.parseInt(data, 10) - 1;
      if (idx < count) {
        this.selectIndex(idx);
      }
      return;
    }

    const selected = this.data.handoffs[this.selectedIdx];
    if (!selected) return;

    if (data === 'e' || data === 'E' || matchesKey(data, 'tab')) {
      const fullReply = this.data.fullReplyByTaskId?.get(selected.taskId)?.trim();
      if (fullReply && fullReply !== selected.summaryMarkdown.trim()) {
        this.showFullReply = !this.showFullReply;
        this.detailScrollOffset = 0;
        this.onChange();
      }
      return;
    }

    if (data === 'c' || data === 'C') {
      this.onAction({
        type: 'digest_one',
        handoffId: selected.id,
        taskCode: selected.taskCode,
      });
      return;
    }
    if (data === 'a' || data === 'A') {
      this.onAction({ type: 'digest_all' });
      return;
    }
    if (data === 'd' || data === 'D') {
      this.onAction({
        type: 'complete_task',
        handoffId: selected.id,
        taskCode: selected.taskCode,
      });
      return;
    }
    if (data === 'f' || data === 'F') {
      this.replyTarget = selected;
      this.replyDraft = '';
      this.onChange();
      return;
    }
    if (data === 'r' || data === 'R') {
      this.onAction({
        type: 'resume_task',
        handoffId: selected.id,
        taskCode: selected.taskCode,
      });
      return;
    }
    if (data === 'v' || data === 'V') {
      this.onAction({
        type: 'inspect_task',
        handoffId: selected.id,
        taskCode: selected.taskCode,
      });
      return;
    }
    if (data === 'm' || data === 'M') {
      this.onAction({
        type: 'dismiss_one',
        handoffId: selected.id,
        taskCode: selected.taskCode,
      });
      return;
    }
    if (data === 'x' || data === 'X') {
      this.onAction({
        type: 'cancel_task',
        handoffId: selected.id,
        taskCode: selected.taskCode,
      });
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(46, width);
    const padX = safeWidth >= 60 ? 2 : 1;
    const innerWidth = Math.max(30, safeWidth - 2 - padX * 2);
    const maxHeight = Math.max(14, this.maxHeightProvider?.() ?? 30);
    const innerBudget = Math.max(10, maxHeight - 2);
    const lines: string[] = [];

    const count = this.data.handoffs.length;
    if (count === 0) {
      lines.push('');
      lines.push(palette.ink('当前没有待处置的后台任务汇报。'));
      lines.push(palette.muted('后台任务单轮或全任务结束后，主会话会自动总结并汇入这里等你处置。'));
      lines.push('');
      return renderPanel({
        width: safeWidth,
        lines,
        leftTitle: `${palette.amberPill(' ✦ Task Inbox ')} ${palette.muted(`(${this.data.domainSlug})`)}`,
        rightTitle: palette.muted('Ctrl+N / Esc 关闭'),
        leftFooter: palette.subtle('No pending reports'),
        borderFn: palette.task,
        paddingX: padX,
        opaqueBg: true,
        bgCode: palette.backdropBgCode,
      });
    }

    const summarizedCount = this.data.handoffs.filter((h) => Boolean(h.digestedSessionId)).length;
    const busyNote = this.data.busy
      ? palette.warn('主会话繁忙：按 c/a 将排到本轮结束后执行，d/f/r/m 立即原地生效')
      : summarizedCount > 0
        ? palette.muted(`主会话已自动总结 ${summarizedCount}/${count} 项 · 可直接按 d 验收、f 追问或 m 标已读`)
        : palette.muted('主会话就绪：可直接原地处置，或按 c/a 汇入主会话消化');
    lines.push(fitWidth(busyNote, innerWidth));
    lines.push(palette.border('─'.repeat(innerWidth)));

    // Compact list (up to 6 visible rows)
    const maxListRows = Math.min(count, Math.max(1, Math.min(6, Math.floor(innerBudget * 0.28))));
    const listStart = Math.max(
      0,
      Math.min(this.selectedIdx - Math.floor(maxListRows / 2), count - maxListRows),
    );
    const visibleList = this.data.handoffs.slice(listStart, listStart + maxListRows);

    for (let i = 0; i < visibleList.length; i += 1) {
      const h = visibleList[i]!;
      const absIdx = listStart + i;
      const isSel = absIdx === this.selectedIdx;
      const pointer = isSel ? palette.bold(palette.task('▸')) : ' ';
      const num = absIdx < 9 ? palette.muted(`${absIdx + 1}`) : ' ';
      const icon = outcomeIcon(h);
      const code = palette.bold(isSel ? palette.task(h.taskCode) : palette.brightInk(h.taskCode));
      const tag = outcomeTag(h);
      const sumTag = h.digestedSessionId ? ` ${palette.ok('· 已总结')}` : '';
      const age = (isSel ? palette.muted : palette.subtle)(formatRelativeTime(h.createdAt));
      const title = sanitizeInlineText(h.taskTitle);
      const row = `${pointer}${num} ${icon} ${code} [${tag}]${sumTag} ${isSel ? palette.brightInk(title) : palette.ink(title)} ${palette.subtle('·')} ${age}`;
      const fitted = fitWidth(row, innerWidth);
      lines.push(isSel ? palette.selectedRow(fitted) : fitted);
    }

    lines.push(palette.border('─'.repeat(innerWidth)));

    // Selected report detail header
    const selected = this.data.handoffs[this.selectedIdx]!;
    const detail = this.resolveDetailMarkdown(selected);
    const srcTag = detail.showingFull
      ? '完整回复'
      : selected.summarySource === 'llm'
        ? 'LLM 简报'
        : '结构化提炼';
    const durTag = selected.durationMs > 0 ? ` · ${formatDurationMs(selected.durationMs)}` : '';
    const summarizedBadge = selected.digestedSessionId ? ` ${palette.emeraldPill(' 已总结 ')}` : '';
    const detailLeft = `${outcomeIcon(selected)} ${palette.bold(palette.task(selected.taskCode))} ${palette.bold(palette.brightInk(sanitizeInlineText(selected.taskTitle)))}${summarizedBadge}  ${palette.muted(`(${selected.currentTaskStatus} · ${srcTag}${durTag})`)}`;

    // Render Markdown detail lines
    const cacheKey = `${selected.id}:${detail.showingFull ? 'full' : 'summary'}:${detail.markdown}`;
    const md = this.getMarkdownComponent(cacheKey, detail.markdown);
    const renderedSummaryLines = md.render(innerWidth);
    // Trim trailing blank lines produced by paragraph spacing
    while (
      renderedSummaryLines.length > 1 &&
      visibleWidth(renderedSummaryLines[renderedSummaryLines.length - 1]!.trim()) === 0
    ) {
      renderedSummaryLines.pop();
    }

    // Reserve space for detail header (1) + spacer (1) + optional reply bar (3)
    const headerReserve = 2;
    const footerReserve = this.replyTarget ? 3 : 0;
    const maxDetailBudget = Math.max(4, innerBudget - lines.length - headerReserve - footerReserve);
    // Maintain a spacious modal viewport even for short summaries so the dialog reads clearly
    const desiredInnerHeight = Math.min(innerBudget, Math.max(18, Math.floor(innerBudget * 0.85)));
    const desiredDetailRows = Math.max(
      4,
      Math.min(maxDetailBudget, desiredInnerHeight - lines.length - headerReserve - footerReserve),
    );
    const detailViewportRows = Math.max(
      desiredDetailRows,
      Math.min(maxDetailBudget, renderedSummaryLines.length),
    );
    this.lastDetailViewportHeight = detailViewportRows;

    const totalDetailLines = renderedSummaryLines.length;
    const rowsWhenAtBottom =
      totalDetailLines > detailViewportRows && detailViewportRows >= 3
        ? detailViewportRows - 1
        : detailViewportRows;
    const maxScroll = Math.max(0, totalDetailLines - rowsWhenAtBottom);
    if (this.detailScrollOffset > maxScroll) {
      this.detailScrollOffset = maxScroll;
    }

    // Compute exact visible rows & top/bottom overflow hints without overflowing detailViewportRows
    let finalHasAbove = false;
    let finalHasBelow = false;
    let visibleContentRows = detailViewportRows;
    if (totalDetailLines > detailViewportRows) {
      finalHasAbove = this.detailScrollOffset > 0 && detailViewportRows >= 3;
      const afterAbove = detailViewportRows - (finalHasAbove ? 1 : 0);
      finalHasBelow = this.detailScrollOffset + afterAbove < totalDetailLines && afterAbove >= 2;
      visibleContentRows = Math.max(1, afterAbove - (finalHasBelow ? 1 : 0));
    }

    const slice = renderedSummaryLines.slice(
      this.detailScrollOffset,
      this.detailScrollOffset + visibleContentRows,
    );

    const scrollMetaParts: string[] = [];
    if (detail.hasDistinctFullReply) {
      scrollMetaParts.push(detail.showingFull ? palette.info('[e] 回简报') : palette.info('[e] 完整回复'));
    }
    if (totalDetailLines > detailViewportRows) {
      const startLine = this.detailScrollOffset + 1;
      const endLine = Math.min(totalDetailLines, this.detailScrollOffset + slice.length);
      scrollMetaParts.push(palette.muted(`${startLine}-${endLine}/${totalDetailLines} 行`));
    } else {
      scrollMetaParts.push(palette.subtle(`${totalDetailLines} 行`));
    }

    lines.push(joinLeftRight(detailLeft, scrollMetaParts.join(palette.subtle(' · ')), innerWidth));
    lines.push('');

    const renderedBodyBlock: string[] = [];
    if (finalHasAbove) {
      renderedBodyBlock.push(
        fitWidth(
          palette.subtle(
            `▲ 上方还有 ${this.detailScrollOffset} 行（${count === 1 ? '↑ / ' : ''}PgUp / [ 上滚）`,
          ),
          innerWidth,
        ),
      );
    }
    for (const l of slice) {
      renderedBodyBlock.push(fitWidth(l, innerWidth));
    }
    if (finalHasBelow) {
      const remBelow = Math.max(0, totalDetailLines - (this.detailScrollOffset + slice.length));
      renderedBodyBlock.push(
        fitWidth(
          palette.subtle(
            `▼ 下方还有 ${remBelow} 行（${count === 1 ? '↓ / ' : ''}PgDn / ] 下滚 · v 切入原会话）`,
          ),
          innerWidth,
        ),
      );
    }
    while (renderedBodyBlock.length < detailViewportRows) {
      renderedBodyBlock.push('');
    }
    lines.push(...renderedBodyBlock);

    // Inline quick-reply bar when user pressed `f`
    if (this.replyTarget) {
      lines.push(palette.border('─'.repeat(innerWidth)));
      const promptLine = `${palette.bold(palette.task(`追问 ${this.replyTarget.taskCode} ›`))} ${palette.brightInk(this.replyDraft ?? '')}${palette.task('█')}`;
      lines.push(fitWidth(promptLine, innerWidth));
      lines.push(
        fitWidth(
          palette.muted('Enter 立即后台发送并留在主会话 · Esc 取消输入 · Ctrl+U 清空'),
          innerWidth,
        ),
      );
    }

    const leftTitle = `${palette.amberPill(' ✦ Task Inbox ')} ${palette.muted(`${count} 待处置 · ${this.data.domainSlug}`)}`;
    const rightTitle =
      count > 1
        ? palette.muted('↑↓/1-9 切换 · PgUp/Dn 滚动 · Esc 关闭')
        : palette.muted('↑↓/PgUp/Dn 滚动 · e 全文 · Esc 关闭');
    const leftFooter = this.replyTarget
      ? palette.task(`原地追问 ${this.replyTarget.taskCode}（发送后不切离主会话）`)
      : `${palette.muted('c')} ${palette.subtle('交主会话')}  ${palette.muted('a')} ${palette.subtle('全消化')}  ${palette.ok('d')} ${palette.subtle('验收完成')}  ${palette.task('f')} ${palette.subtle('追问')}  ${palette.muted('r')} ${palette.subtle('续跑')}  ${palette.info('e')} ${palette.subtle('全文')}  ${palette.muted('v')} ${palette.subtle('查看')}  ${palette.muted('m')} ${palette.subtle('已读')}  ${palette.err('x')} ${palette.subtle('取消')}`;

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

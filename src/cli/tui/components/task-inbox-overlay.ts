import { isKeyRepeat, matchesKey, wrapTextWithAnsi, type Component } from '@mariozechner/pi-tui';
import { formatOutcomeLabelZh } from '../../../app/task-handoff-service.js';
import type { TaskHandoffView } from '../../../domain/types.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import {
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

/**
 * Interactive Task Handoff Inbox overlay (`Ctrl+N` / `$inbox`):
 * lets the user read human-readable summaries of finished background turns/tasks
 * and dispose of them right from the Main Session (digest, complete, inline follow-up
 * reply, resume/retry, inspect full transcript, mark read, or cancel) without
 * interrupting any ongoing conversation.
 */
export class TaskInboxOverlayComponent implements Component, HeightAwareOverlay {
  private data: TaskInboxData;
  private selectedIdx = 0;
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
    } else if (prevSelectedId) {
      const sameIdx = next.handoffs.findIndex((h) => h.id === prevSelectedId);
      if (sameIdx >= 0) {
        this.selectedIdx = sameIdx;
      } else if (this.selectedIdx >= next.handoffs.length) {
        this.selectedIdx = next.handoffs.length - 1;
      }
    } else if (this.selectedIdx >= next.handoffs.length) {
      this.selectedIdx = next.handoffs.length - 1;
    }
    this.onChange();
  }

  getSelectedHandoff(): TaskHandoffView | undefined {
    return this.data.handoffs[this.selectedIdx];
  }

  isReplying(): boolean {
    return this.replyTarget !== undefined;
  }

  invalidate(): void {
    // Recomputed on render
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

    if (matchesKey(data, 'up') || data === 'k') {
      this.selectedIdx = (this.selectedIdx - 1 + count) % count;
      this.onChange();
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      this.selectedIdx = (this.selectedIdx + 1) % count;
      this.onChange();
      return;
    }

    if (/^[1-9]$/u.test(data)) {
      const idx = Number.parseInt(data, 10) - 1;
      if (idx < count) {
        this.selectedIdx = idx;
        this.onChange();
      }
      return;
    }

    const selected = this.data.handoffs[this.selectedIdx];
    if (!selected) return;

    if (matchesKey(data, 'enter') || data === 'c' || data === 'C') {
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
    const innerWidth = Math.max(30, safeWidth - 4);
    const maxHeight = Math.max(12, this.maxHeightProvider?.() ?? 26);
    const innerBudget = Math.max(8, maxHeight - 2);
    const lines: string[] = [];

    const count = this.data.handoffs.length;
    if (count === 0) {
      lines.push(palette.subtle('当前没有待处置的后台任务汇报。'));
      lines.push(palette.muted('后台任务单轮或全任务结束后，人话简报会自动汇入这里。'));
      return renderPanel({
        width: safeWidth,
        lines,
        leftTitle: `${palette.bold(palette.task('✦ Task Inbox'))} ${palette.subtle(`(${this.data.domainSlug})`)}`,
        rightTitle: palette.subtle('Ctrl+N / Esc close'),
        leftFooter: palette.subtle('No pending reports'),
        borderFn: palette.task,
        paddingX: 1,
      });
    }

    const busyNote = this.data.busy
      ? palette.warn('主会话繁忙：按 c/a 将排到本轮结束后执行，d/f/r/m 立即原地生效')
      : palette.subtle('主会话就绪：可直接原地处置，或按 c/a 汇入主会话消化');
    lines.push(fitWidth(busyNote, innerWidth));
    lines.push(palette.border('─'.repeat(innerWidth)));

    // Compact list (up to 5 visible rows)
    const maxListRows = Math.min(count, Math.max(2, Math.min(5, Math.floor(innerBudget * 0.32))));
    const listStart = Math.max(
      0,
      Math.min(this.selectedIdx - Math.floor(maxListRows / 2), count - maxListRows),
    );
    const visibleList = this.data.handoffs.slice(listStart, listStart + maxListRows);

    for (let i = 0; i < visibleList.length; i += 1) {
      const h = visibleList[i]!;
      const absIdx = listStart + i;
      const isSel = absIdx === this.selectedIdx;
      const pointer = isSel ? palette.task('▸') : ' ';
      const num = absIdx < 9 ? palette.subtle(`${absIdx + 1}`) : ' ';
      const icon = outcomeIcon(h);
      const code = palette.bold(isSel ? palette.task(h.taskCode) : palette.ink(h.taskCode));
      const tag = outcomeTag(h);
      const age = palette.subtle(formatRelativeTime(h.createdAt));
      const title = sanitizeInlineText(h.taskTitle);
      const row = `${pointer}${num} ${icon} ${code} [${tag}] ${palette.ink(title)} ${palette.subtle('·')} ${age}`;
      const fitted = fitWidth(row, innerWidth);
      lines.push(isSel ? palette.selectedRow(fitted) : fitted);
    }

    lines.push(palette.border('─'.repeat(innerWidth)));

    // Selected report human summary detail
    const selected = this.data.handoffs[this.selectedIdx]!;
    const srcTag = selected.summarySource === 'llm' ? 'LLM 简报' : '结构化提炼';
    const durTag = selected.durationMs > 0 ? ` · ${formatDurationMs(selected.durationMs)}` : '';
    const detailHeader = `${outcomeIcon(selected)} ${palette.bold(palette.task(selected.taskCode))} ${palette.bold(palette.ink(sanitizeInlineText(selected.taskTitle)))}  ${palette.subtle(`(${selected.currentTaskStatus} · ${srcTag}${durTag})`)}`;
    lines.push(fitWidth(detailHeader, innerWidth));

    const footerReserve = this.replyTarget ? 3 : 1;
    const summaryBudget = Math.max(3, innerBudget - lines.length - footerReserve);
    const summaryLines: string[] = [];
    for (const rawLine of selected.summaryMarkdown.split(/\r?\n/u)) {
      const clean = rawLine.trimEnd();
      if (!clean) {
        summaryLines.push('');
        continue;
      }
      for (const wrapped of wrapTextWithAnsi(palette.ink(clean), innerWidth)) {
        summaryLines.push(wrapped);
      }
    }
    if (selected.artifacts.length > 0 && !selected.summaryMarkdown.includes(selected.artifacts[0]!)) {
      summaryLines.push(
        fitWidth(palette.muted(`产物：${selected.artifacts.slice(0, 6).join(', ')}`), innerWidth),
      );
    }

    const clippedSummary = summaryLines.slice(0, summaryBudget);
    lines.push(...clippedSummary.map((l) => fitWidth(l, innerWidth)));
    if (summaryLines.length > clippedSummary.length && clippedSummary.length > 0) {
      lines[lines.length - 1] = fitWidth(
        palette.subtle('…（按 v 切入原任务会话查看完整记录，按 Ctrl+X 一键回主会话）'),
        innerWidth,
      );
    }

    // Inline quick-reply bar when user pressed `f`
    if (this.replyTarget) {
      lines.push(palette.border('─'.repeat(innerWidth)));
      const promptLine = `${palette.bold(palette.task(`追问 ${this.replyTarget.taskCode} ›`))} ${palette.ink(this.replyDraft ?? '')}${palette.task('█')}`;
      lines.push(fitWidth(promptLine, innerWidth));
      lines.push(
        fitWidth(
          palette.subtle('Enter 立即后台发送并留在主会话 · Esc 取消输入 · Ctrl+U 清空'),
          innerWidth,
        ),
      );
    }

    const leftTitle = `${palette.bold(palette.task('✦ Task Inbox'))} ${palette.subtle(`(${count} 待处置 · ${this.data.domainSlug})`)}`;
    const rightTitle = palette.subtle('↑↓/1-9 · Esc close');
    const leftFooter = this.replyTarget
      ? palette.task(`原地追问 ${this.replyTarget.taskCode}（发送后不切离主会话）`)
      : palette.subtle(
          '↵/c 交主会话 · a 全部消化 · d 验收完成 · f 追问 · r 续跑 · v 查看 · m 已读 · x 取消',
        );

    return renderPanel({
      width: safeWidth,
      lines: lines.slice(0, innerBudget),
      leftTitle,
      rightTitle,
      leftFooter,
      borderFn: palette.task,
      paddingX: 1,
    });
  }
}

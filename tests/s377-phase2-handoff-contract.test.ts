import { describe, expect, it } from 'vitest';
import {
  extractReplyQuickActionsFromText,
  extractStructuredQuickActionsBlock,
  isPlaceholderQuickReplyAction,
} from '../src/app/session-handoff-service.js';
import { detectPrematureProgressReply } from '../src/domain/delivery-preflight.js';

describe('S-377 Phase 2: structured handoff quick-actions contract', () => {
  it('supports both fenced ```orc-quick-actions and HTML comment structured payloads', () => {
    const commentReply = [
      '请确认是否继续执行下一步。',
      '<!-- orc-quick-actions: [{"label":"直接合入 main","prompt":"合入到 main 并运行构建","recommended":true},{"label":"仅提交任务分支","prompt":"仅提交到当前任务分支，暂不合入"}] -->',
    ].join('\n');

    const actions = extractStructuredQuickActionsBlock(commentReply);
    expect(actions).toHaveLength(2);
    expect(actions[0]).toMatchObject({
      id: '1',
      label: '直接合入 main',
      prompt: '合入到 main 并运行构建',
      recommended: true,
    });
    expect(actions[1]).toMatchObject({
      id: '2',
      label: '仅提交任务分支',
    });

    // Structured quick-action comment prevents false premature-progress classification
    expect(detectPrematureProgressReply(commentReply).isPremature).toBe(false);
  });

  it('ignores malformed structured JSON blocks and falls back cleanly to standalone [1]/[2]', () => {
    const reply = [
      '```orc-quick-actions',
      '{not-valid-json',
      '```',
      '请选择：',
      '- [1] (Recommended) 执行单元测试',
      '- [2] 查看改动摘要',
    ].join('\n');

    const actions = extractReplyQuickActionsFromText(reply);
    expect(actions.map((a) => a.label)).toEqual(['执行单元测试', '查看改动摘要']);
    expect(actions[0]?.recommended).toBe(true);
  });

  it('filters placeholder/no-op options while preserving actionable negation clauses', () => {
    expect(isPlaceholderQuickReplyAction({ label: '其他', prompt: '其他处理' })).toBe(true);
    expect(isPlaceholderQuickReplyAction({ label: '暂不推送', prompt: '先不推送，保留本地提交' })).toBe(true);
    expect(isPlaceholderQuickReplyAction({ label: '指定路径', prompt: '请输出到 <请填写路径>' })).toBe(true);

    expect(
      isPlaceholderQuickReplyAction({
        label: '仅本地 commit',
        prompt: '请执行本地 commit，暂不 push',
      }),
    ).toBe(false);
  });
});

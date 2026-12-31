import { describe, expect, it } from 'vitest';
import {
  extractReplyQuickActionsFromDispositionSection,
  extractReplyQuickActionsFromDispositions,
  extractReplyQuickActionsFromText,
  extractStructuredQuickActionsBlock,
} from '../src/app/session-handoff-service.js';

describe('S-207 (simplified under S-377 Phase 2): structured-first quick actions & clean list fallback', () => {
  it('prefers structured orc-quick-actions blocks over any numbered plan text', () => {
    const reply = [
      '## 实施方案',
      '1. 修改角色模型定义',
      '2. 更新路由解析器',
      '3. 补充回归测试',
      '',
      '```orc-quick-actions',
      JSON.stringify([
        { label: '批准开工', prompt: '批准按当前方案立即开工', recommended: true },
        { label: '调整方案细节', prompt: '先暂停，我来调整方案细节' },
      ]),
      '```',
    ].join('\n');

    const extracted = extractReplyQuickActionsFromText(reply);
    expect(extracted.map((a) => ({ label: a.label, recommended: Boolean(a.recommended) }))).toEqual([
      { label: '批准开工', recommended: true },
      { label: '调整方案细节', recommended: false },
    ]);
    expect(extractStructuredQuickActionsBlock(reply)).toHaveLength(2);
  });

  it('does not regex-guess free-text [1]/[2] or plain numbered lists when no structured block is present', () => {
    const bracketedReply = [
      '## 执行计划',
      '1. 清理冗余正则',
      '2. 迁移到结构化块',
      '',
      '请拍板：',
      '- [1] (Recommended) 批准开工',
      '- [2] 调整方案细节',
    ].join('\n');
    expect(extractReplyQuickActionsFromText(bracketedReply)).toEqual([]);

    const recommendedPlain = [
      '处理方式：',
      '1. (推荐) 立即应用热修复',
      '2. 先在测试环境验证后再合并',
    ].join('\n');
    expect(extractReplyQuickActionsFromText(recommendedPlain)).toEqual([]);

    const ordinarySteps = [
      '已完成以下更改：',
      '1. 修复了配置文件路径解析',
      '2. 更新了单元测试用例',
    ].join('\n');
    expect(extractReplyQuickActionsFromText(ordinarySteps)).toEqual([]);
  });

  it('extracts structured dispositions array cleanly and does not regex-parse markdown **处置方案** text', () => {
    const fromArray = extractReplyQuickActionsFromDispositions([
      { target: '热修复', tag: '推荐', action: '立即合入并发布' },
      { target: '回滚', tag: '可选', action: '先回退到上一稳定版本' },
    ]);
    expect(fromArray.map((a) => ({ label: a.label, recommended: Boolean(a.recommended) }))).toEqual([
      { label: '热修复', recommended: true },
      { label: '回滚', recommended: false },
    ]);

    const rendered = [
      '**结论**：已完成根因排查。',
      '',
      '**处置方案**：',
      '- [推荐] 立即修复：按最小方案提交补丁',
      '- [可选] 先出影响清单：列出波及模块后再改',
    ].join('\n');
    expect(extractReplyQuickActionsFromDispositionSection(rendered)).toEqual([]);
  });
});

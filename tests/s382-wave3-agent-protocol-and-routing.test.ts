import { describe, expect, it } from 'vitest';
import { resolveTaskAcceptanceRequirements } from '../src/domain/acceptance-spec.js';
import { detectPrematureProgressReply } from '../src/domain/delivery-preflight.js';
import { isDesignReviewTask } from '../src/domain/review-governance.js';
import { inferDefaultSpecialistRole } from '../src/domain/roles.js';
import {
  extractReviewVerdictAndFindings,
  extractStructuredReviewResultBlock,
} from '../src/domain/task-outcome-evaluator.js';
import { isSessionTaskKind, SESSION_TASK_KINDS } from '../src/domain/types.js';

describe('S-382 Wave 3: Structured reviewer protocol, explicit taskKind enums & deduplicated heuristics', () => {
  it('parses fenced ```orc-review-result and HTML comment payloads with precedence over conflicting prose', () => {
    const fencedReply = [
      '本次审查讨论了历史 FAIL 样例与代码里的 `PASS` 常量，最终结论见结构化结果：',
      '```orc-review-result',
      JSON.stringify({
        verdict: 'PASS',
        findings: [
          {
            id: 'F-1',
            severity: 'P2',
            summary: '建议给辅助函数补充边界注释',
            targetKeys: ['T1'],
          },
        ],
      }),
      '```',
    ].join('\n');

    const structured = extractStructuredReviewResultBlock(fencedReply);
    expect(structured?.reviewVerdict).toBe('PASS');
    expect(structured?.blockingFindings).toEqual([]);
    expect(structured?.structuredFindings).toHaveLength(1);
    expect(structured?.structuredFindings[0]).toMatchObject({
      localId: 'F-1',
      severity: 'P2',
      targetKeys: ['T1'],
    });

    // extractReviewVerdictAndFindings must use the structured block and never trigger a prose PASS+FAIL conflict
    const evaluated = extractReviewVerdictAndFindings(fencedReply);
    expect(evaluated.reviewVerdict).toBe('PASS');
    expect(evaluated.verdictConflict).toBeUndefined();
    expect(evaluated.blockingFindings).toEqual([]);

    // HTML comment form with P0/P1 blocking findings + premature-progress protection
    const commentReply = [
      '审查已完成。',
      '<!-- orc-review-result: {"verdict":"FAIL","findings":[{"id":"R-1","severity":"P0","summary":"SQL 注入未参数化","targetKeys":["T2"]}]} -->',
    ].join('\n');
    const failEval = extractReviewVerdictAndFindings(commentReply);
    expect(failEval.reviewVerdict).toBe('FAIL');
    expect(failEval.blockingFindings).toEqual(['SQL 注入未参数化']);
    expect(detectPrematureProgressReply(commentReply).isPremature).toBe(false);
  });

  it('falls back cleanly to legacy prose verdict parsing when no structured block or malformed JSON is present', () => {
    const malformed = [
      '```orc-review-result',
      '{not-json',
      '```',
      'Verdict: FAIL',
      '- [P1] 缺少空值校验导致崩溃',
    ].join('\n');
    const evaluated = extractReviewVerdictAndFindings(malformed);
    expect(evaluated.reviewVerdict).toBe('FAIL');
    expect(evaluated.blockingFindings).toHaveLength(1);
  });

  it('supports explicit delivery and design_review taskKind enums across role inference, review governance, and acceptance requirements', () => {
    expect(SESSION_TASK_KINDS).toContain('delivery');
    expect(SESSION_TASK_KINDS).toContain('design_review');
    expect(isSessionTaskKind('delivery')).toBe(true);
    expect(isSessionTaskKind('design_review')).toBe(true);

    // Role inference respects explicit taskKind without needing title keywords
    expect(inferDefaultSpecialistRole({ title: '最终步骤', taskKind: 'delivery' })).toBe('helper');
    expect(inferDefaultSpecialistRole({ title: '阶段卡点', taskKind: 'design_review' })).toBe(
      'reviewer',
    );
    expect(inferDefaultSpecialistRole({ title: '阶段卡点', taskKind: 'verification' })).toBe(
      'reviewer',
    );

    // Review governance recognizes explicit taskKind === 'design_review' without title/key regex
    expect(
      isDesignReviewTask({
        key: 'T9',
        title: '任意自定义标题',
        roleId: 'oracle',
        taskKind: 'design_review',
      }),
    ).toBe(true);

    // Acceptance requirements skip forced prose code checks for design_review tasks without explicit checks
    const reqs = resolveTaskAcceptanceRequirements({
      task: {
        title: '任意自定义标题',
        taskKind: 'design_review',
        acceptance: '确认方案里写清 vitest 与 pnpm build 计划',
      },
    });
    expect(reqs.hasMachineCheckRequirement).toBe(false);
  });
});

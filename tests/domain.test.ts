import { describe, expect, it } from 'vitest';
import { getRunnableSubtasks, validateSubtaskDag } from '../src/domain/dag.js';
import { parseAndValidatePlan } from '../src/domain/plan-parser.js';
import { canTransitionTask, formatBinding, parseBindingSpec, type Subtask } from '../src/domain/types.js';

describe('domain/types', () => {
  it('parses and formats compact agent binding specs', () => {
    const b1 = parseBindingSpec('acp:opencode@claude-sonnet-4');
    expect(b1).toEqual({
      harnessKind: 'acp',
      acpAgentId: 'opencode',
      model: 'claude-sonnet-4',
    });
    expect(formatBinding(b1)).toBe('acp:opencode@claude-sonnet-4');

    const b2 = parseBindingSpec('native:openai', { model: 'gpt-4o', permissionMode: 'readonly' });
    expect(b2).toEqual({
      harnessKind: 'native',
      providerId: 'openai',
      model: 'gpt-4o',
      permissionMode: 'readonly',
    });
    expect(formatBinding(b2)).toBe('native:openai@gpt-4o [readonly]');
  });

  it('rejects invalid agent specs and checks task transitions', () => {
    expect(() => parseBindingSpec('invalid-spec')).toThrow(/Invalid agent spec/);
    expect(() => parseBindingSpec('unknown:foo')).toThrow(/Invalid harness kind/);
    expect(canTransitionTask('draft', 'planning')).toBe(true);
    expect(canTransitionTask('draft', 'completed')).toBe(false);
    expect(canTransitionTask('plan_ready', 'approved')).toBe(true);
  });
});

describe('domain/plan-parser', () => {
  it('accepts complete 4-section Chinese and English Markdown plans', () => {
    const zh = `
## 问题分析
当前 CLI 缺少统一的多任务编排能力，需要通过 harnix 接入异构 Agent。

## 实施步骤
1. 建立 SQLite 持久化层
2. 实现 DAG 调度器与子任务绑定

## 风险与应对
- 并发写文件冲突：默认串行执行，后续引入 worktree 隔离。

## 验收标准
- 输入问题后可产出 4 段结构化方案并驱动异构子任务跑通示例。
`;
    const res = parseAndValidatePlan(zh);
    expect(res.valid).toBe(true);
    expect(res.missingSections).toEqual([]);
    expect(res.sections?.analysis).toContain('多任务编排');
    expect(res.sections?.acceptance).toContain('4 段结构化方案');
  });

  it('rejects incomplete plans missing required sections', () => {
    const incomplete = `
## 问题分析
这里只有问题分析，没有风险和验收标准。

## 实施步骤
1. 直接开始写代码
`;
    const res = parseAndValidatePlan(incomplete);
    expect(res.valid).toBe(false);
    expect(res.missingSections.length).toBe(2);
    expect(res.missingSections.some((s) => s.includes('风险'))).toBe(true);
    expect(res.missingSections.some((s) => s.includes('验收'))).toBe(true);
  });
});

describe('domain/dag', () => {
  it('produces valid topological order and detects cycles / missing refs', () => {
    const ok = validateSubtaskDag([
      { key: 'S1', dependsOn: [] },
      { key: 'S2', dependsOn: ['S1'] },
      { key: 'S3', dependsOn: ['S1'] },
      { key: 'S4', dependsOn: ['S2', 'S3'] },
    ]);
    expect(ok.valid).toBe(true);
    expect(ok.order[0]).toBe('S1');
    expect(ok.order[3]).toBe('S4');

    const cycle = validateSubtaskDag([
      { key: 'S1', dependsOn: ['S2'] },
      { key: 'S2', dependsOn: ['S1'] },
    ]);
    expect(cycle.valid).toBe(false);
    expect(cycle.errors[0]).toMatch(/Cycle detected/);

    const unknown = validateSubtaskDag([{ key: 'S1', dependsOn: ['S9'] }]);
    expect(unknown.valid).toBe(false);
    expect(unknown.errors[0]).toMatch(/unknown subtask 'S9'/);
  });

  it('computes runnable subtasks based on upstream completion', () => {
    const base: Omit<Subtask, 'id' | 'key' | 'dependsOn' | 'status'> = {
      taskId: 't1',
      title: 'step',
      objective: 'obj',
      acceptance: 'acc',
      sessionId: 'ses1',
      artifacts: [],
      attempts: 0,
      createdAt: '2026-12-17T00:00:00Z',
      updatedAt: '2026-12-17T00:00:00Z',
    };
    const subtasks: Subtask[] = [
      { ...base, id: '1', key: 'S1', dependsOn: [], status: 'completed' },
      { ...base, id: '2', key: 'S2', dependsOn: ['S1'], status: 'pending' },
      { ...base, id: '3', key: 'S3', dependsOn: ['S2'], status: 'pending' },
    ];
    expect(getRunnableSubtasks(subtasks).map((s) => s.key)).toEqual(['S2']);
  });
});

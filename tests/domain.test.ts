import { describe, expect, it } from 'vitest';
import { getRunnableSessionTasks, validateSessionTaskDag } from '../src/domain/dag.js';
import { parseAndValidatePlan } from '../src/domain/plan-parser.js';
import {
  canTransitionWorkSession,
  formatBinding,
  parseBindingSpec,
  type SessionTask,
} from '../src/domain/types.js';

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

  it('rejects invalid agent specs and checks work session transitions', () => {
    expect(() => parseBindingSpec('invalid-spec')).toThrow(/Invalid agent spec/);
    expect(() => parseBindingSpec('unknown:foo')).toThrow(/Invalid harness kind/);
    expect(canTransitionWorkSession('active', 'waiting')).toBe(true);
    expect(canTransitionWorkSession('failed', 'done')).toBe(false);
    expect(canTransitionWorkSession('done', 'waiting')).toBe(false);
    expect(canTransitionWorkSession('waiting', 'done')).toBe(true);
    expect(canTransitionWorkSession('done', 'active')).toBe(true);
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
    const ok = validateSessionTaskDag([
      { key: 'T1', dependsOn: [] },
      { key: 'T2', dependsOn: ['T1'] },
      { key: 'T3', dependsOn: ['T1'] },
      { key: 'T4', dependsOn: ['T2', 'T3'] },
    ]);
    expect(ok.valid).toBe(true);
    expect(ok.order[0]).toBe('T1');
    expect(ok.order[3]).toBe('T4');

    const cycle = validateSessionTaskDag([
      { key: 'T1', dependsOn: ['T2'] },
      { key: 'T2', dependsOn: ['T1'] },
    ]);
    expect(cycle.valid).toBe(false);
    expect(cycle.errors[0]).toMatch(/Cycle detected/);

    const unknown = validateSessionTaskDag([{ key: 'T1', dependsOn: ['T9'] }]);
    expect(unknown.valid).toBe(false);
    expect(unknown.errors[0]).toMatch(/unknown task 'T9'/);
  });

  it('computes runnable session tasks based on upstream completion', () => {
    const base: Omit<SessionTask, 'id' | 'key' | 'dependsOn' | 'status'> = {
      scopeType: 'work_session',
      scopeId: 'wses_1',
      position: 0,
      title: 'step',
      objective: 'obj',
      acceptance: 'acc',
      artifacts: [],
      attempts: 0,
      createdAt: '2026-12-17T00:00:00Z',
      updatedAt: '2026-12-17T00:00:00Z',
    };
    const tasks: SessionTask[] = [
      { ...base, id: '1', key: 'T1', dependsOn: [], status: 'done' },
      { ...base, id: '2', key: 'T2', dependsOn: ['T1'], status: 'pending' },
      { ...base, id: '3', key: 'T3', dependsOn: ['T2'], status: 'pending' },
    ];
    expect(getRunnableSessionTasks(tasks).map((t) => t.key)).toEqual(['T2']);
  });
});

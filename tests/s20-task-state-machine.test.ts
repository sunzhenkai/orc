import { describe, expect, it } from 'vitest';
import {
  assessInTurnEscalation,
  assessOrchestratorInput,
  buildDynamicStageRail,
  canTransitionTask,
  checkpointStageToTaskStatus,
  evaluateTaskTransition,
  formatTaskPolicyCompact,
  getAllowedNextStatuses,
  inferTierFromPolicy,
  resolveTaskPolicy,
  TASK_TIER_PRESETS,
  taskStatusToCheckpointStage,
  type Task,
} from '../src/domain/types.js';

function makeTask(
  overrides: Partial<Pick<Task, 'status' | 'tier' | 'policy' | 'verificationSummary'>> = {},
): Pick<Task, 'status' | 'tier' | 'policy' | 'verificationSummary'> {
  const tier = overrides.tier ?? 'medium';
  return {
    status: overrides.status ?? 'draft',
    tier,
    policy: overrides.policy ?? resolveTaskPolicy(tier),
    ...(overrides.verificationSummary !== undefined
      ? { verificationSummary: overrides.verificationSummary }
      : {}),
  };
}

describe('S20: Unified Task State Machine, Dynamic Execution Policy & Intelligent Intake Assessment', () => {
  it('supports simple fast-track, medium balanced, complex gated, and hybrid custom policy paths', () => {
    // Simple: none/direct/quick -> can jump draft -> running -> completed directly
    const simpleDraft = makeTask({ tier: 'simple', status: 'draft' });
    expect(evaluateTaskTransition(simpleDraft, 'running').allowed).toBe(true);
    expect(evaluateTaskTransition(simpleDraft, 'completed').allowed).toBe(false); // still cannot skip running!

    const simpleRunning = makeTask({ tier: 'simple', status: 'running' });
    expect(evaluateTaskTransition(simpleRunning, 'completed').allowed).toBe(true);
    expect(evaluateTaskTransition(simpleRunning, 'verifying').allowed).toBe(true);

    // Medium: light/direct/strict -> draft -> running allowed, but running -> completed requires verifying or evidence
    const medDraft = makeTask({ tier: 'medium', status: 'draft' });
    expect(evaluateTaskTransition(medDraft, 'running').allowed).toBe(true);
    const medRunning = makeTask({ tier: 'medium', status: 'running' });
    expect(evaluateTaskTransition(medRunning, 'completed').allowed).toBe(false);
    expect(evaluateTaskTransition(medRunning, 'verifying').allowed).toBe(true);
    expect(
      evaluateTaskTransition(medRunning, 'completed', {
        allowAutoVerifyStep: true,
        hasVerificationEvidence: true,
      }),
    ).toEqual({ allowed: true, impliedIntermediateStatus: 'verifying' });

    const medVerifying = makeTask({ tier: 'medium', status: 'verifying' });
    expect(evaluateTaskTransition(medVerifying, 'completed').allowed).toBe(false);
    expect(
      evaluateTaskTransition(medVerifying, 'completed', { hasVerificationEvidence: true }).allowed,
    ).toBe(true);

    // Complex: formal/dag/strict -> blocks draft/exploring/planning -> running without approved plan!
    const complexDraft = makeTask({ tier: 'complex', status: 'draft' });
    const blockedRun = evaluateTaskTransition(complexDraft, 'running', { hasApprovedPlan: false });
    expect(blockedRun.allowed).toBe(false);
    expect(blockedRun.reason).toMatch(/planMode=formal/i);

    const complexApproved = makeTask({ tier: 'complex', status: 'approved' });
    expect(
      evaluateTaskTransition(complexApproved, 'running', { hasApprovedPlan: true }).allowed,
    ).toBe(true);

    // Hybrid policy: light plan + DAG execution + strict verify (no formal 4-section gate required)
    const hybrid = makeTask({
      tier: 'medium',
      policy: resolveTaskPolicy('medium', { planMode: 'light', executionMode: 'dag' }),
      status: 'draft',
    });
    expect(evaluateTaskTransition(hybrid, 'running').allowed).toBe(true);
    expect(formatTaskPolicyCompact(hybrid.policy)).toBe('light/dag/strict');
    expect(inferTierFromPolicy(hybrid.policy)).toBe('complex');
  });

  it('allows dynamic mid-flight escalation & downgrade and maps all 12 statuses <-> checkpoint stages', () => {
    // Simple task discovers complexity mid-execution -> can transition running -> planning
    expect(canTransitionTask('running', 'planning')).toBe(true);
    expect(canTransitionTask('running', 'exploring')).toBe(true);
    expect(canTransitionTask('exploring', 'running')).toBe(true);
    expect(canTransitionTask('running', 'blocked')).toBe(true);
    expect(canTransitionTask('blocked', 'running')).toBe(true);

    // Complex task downgraded to planMode=none while exploring -> immediately allowed into running
    const downgraded = makeTask({
      tier: 'simple',
      policy: TASK_TIER_PRESETS.simple,
      status: 'exploring',
    });
    expect(getAllowedNextStatuses(downgraded)).toContain('running');

    // Bidirectional mapping roundtrip for every status
    const statuses = [
      'draft',
      'exploring',
      'planning',
      'plan_ready',
      'approved',
      'running',
      'verifying',
      'paused',
      'blocked',
      'completed',
      'failed',
      'cancelled',
    ] as const;
    for (const status of statuses) {
      const stage = taskStatusToCheckpointStage(status);
      expect(checkpointStageToTaskStatus(stage)).toBe(status);
    }
  });

  it('builds policy-aware dynamic stage rails tailored to simple vs medium vs complex tasks', () => {
    const simpleRail = buildDynamicStageRail(
      makeTask({ tier: 'simple', status: 'running' }),
      undefined,
      [],
    );
    expect(simpleRail.map((n) => n.id)).toEqual(['draft', 'run', 'done']);
    expect(simpleRail[1]?.state).toBe('active');

    const mediumRail = buildDynamicStageRail(
      makeTask({ tier: 'medium', status: 'verifying' }),
      undefined,
      [],
    );
    expect(mediumRail.map((n) => n.id)).toEqual(['draft', 'plan', 'run', 'verify', 'done']);
    expect(mediumRail.find((n) => n.id === 'verify')?.state).toBe('active');

    const complexRail = buildDynamicStageRail(
      makeTask({ tier: 'complex', status: 'exploring' }),
      undefined,
      [],
    );
    expect(complexRail.map((n) => n.id)).toEqual([
      'draft',
      'explore',
      'plan',
      'approve',
      'run',
      'verify',
      'done',
    ]);
    expect(complexRail.find((n) => n.id === 'explore')?.state).toBe('active');
  });

  it('classifies pure Q&A / greetings / commands vs multi-step long-horizon tasks accurately', () => {
    // Must NOT auto-create for greetings, pure Q&A, slash commands, or direct readonly role calls
    for (const prompt of [
      '你好',
      '继续',
      '解释一下 src/app/chat-service.ts 是干嘛的？',
      'What is WAL mode in SQLite?',
      '列出当前项目所有的插件',
      '$board tasks',
      '@explorer 查找 sqlite 迁移位置',
      '@council SQLite vs Postgres?',
    ]) {
      const res = assessOrchestratorInput(prompt);
      expect(res.shouldAutoCreate, `Prompt should NOT auto-create: ${prompt}`).toBe(false);
      expect(res.classification).toBe('conversation');
    }

    // Skill-prefixed (`/skill`) engineering prompt is NOT treated as a built-in command
    const skillTaskRes = assessOrchestratorInput(
      '/way2ship 帮我新增 /health 健康检查接口，并补充对应的单测和 CLI 展示',
    );
    expect(skillTaskRes.shouldAutoCreate).toBe(true);
    expect(skillTaskRes.recommendedTier).toBe('medium');

    // Short ambiguous single fix -> task_candidate (waits for in-turn escalation)
    const shortFix = assessOrchestratorInput('修一下登录超时');
    expect(shortFix.shouldAutoCreate).toBe(false);
    expect(shortFix.classification).toBe('task_candidate');

    // Complex architectural multi-step prompt -> auto-creates as complex
    const complexRes = assessOrchestratorInput(
      '1. 为 task 分级，制定一套 task 状态机并兼容 SQLite 迁移；2. Orchestrator 下对长程任务自动创建任务并跟踪，补齐 TUI 和 CLI 单测',
    );
    expect(complexRes.shouldAutoCreate).toBe(true);
    expect(complexRes.classification).toBe('long_horizon_task');
    expect(complexRes.recommendedTier).toBe('complex');
    expect(complexRes.recommendedPolicy.planMode).toBe('formal');
    expect(complexRes.recommendedPolicy.executionMode).toBe('dag');

    // Multi-step medium engineering task -> auto-creates as medium
    const mediumRes = assessOrchestratorInput(
      '帮我新增 /health 健康检查接口，并补充对应的单测和 CLI 展示',
    );
    expect(mediumRes.shouldAutoCreate).toBe(true);
    expect(mediumRes.recommendedTier).toBe('medium');
    expect(mediumRes.recommendedPolicy.planMode).toBe('light');
    expect(mediumRes.recommendedPolicy.verificationMode).toBe('strict');

    // In-turn escalation from observed signals
    expect(
      assessInTurnEscalation({
        userInput: '修一下登录超时',
        todoCount: 1,
        writeDelegationCount: 0,
        mutatingToolCallCount: 0,
        consultRoleCount: 1,
      }).shouldEscalate,
    ).toBe(false);

    const escalated = assessInTurnEscalation({
      userInput: '修一下登录超时',
      todoCount: 3,
      writeDelegationCount: 1,
      mutatingToolCallCount: 0,
      consultRoleCount: 1,
    });
    expect(escalated.shouldEscalate).toBe(true);
    expect(escalated.policy.requireExplore).toBe(true);
    expect(escalated.policy.verificationMode).toBe('strict');
  });
});

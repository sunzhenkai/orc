import { describe, expect, it } from 'vitest';
import {
  buildAcpTurnPhaseGateDirective,
  buildDynamicStageRail,
  canTransitionWorkSession,
  DEFAULT_WORK_SESSION_POLICY,
  detectEmptyOrInterruptedTurn,
  evaluateWorkSessionTransition,
  formatWorkSessionPolicyCompact,
  getAllowedNextWorkSessionStatuses,
  isAbortError,
  isClosedWorkSessionStatus,
  isWorkSessionWorkspaceWriteGated,
  mapLegacyTaskStatusToWorkSessionStatus,
  normalizeStoredWorkSessionPolicy,
  parsePresetLaunchArgs,
  parseWorkSessionStatusStrict,
  resolveEffectivePhaseGate,
  resolvePresetLaunchConfig,
  resolveWorkSessionPolicy,
  WORK_SESSION_STATUSES,
  type WorkSession,
  type WorkSessionPolicy,
} from '../src/domain/types.js';

function makeWorkSession(
  overrides: Partial<Pick<WorkSession, 'status' | 'policy'>> = {},
): Pick<WorkSession, 'status' | 'policy'> {
  return {
    status: overrides.status ?? 'active',
    policy: overrides.policy ?? DEFAULT_WORK_SESSION_POLICY,
  };
}

describe('S20: 7-State WorkSession State Machine, Launch Presets, Phase Gates & Turn Integrity Guards', () => {
  it('supports ship, fix, shape, epic, research presets, strict verification gates, user overrides & hybrid custom policies', () => {
    // $ship: phaseGate=none, verificationMode=quick -> can finish directly without verificationSummary
    const shipCfg = resolvePresetLaunchConfig('ship');
    expect(shipCfg.policy).toEqual({
      style: 'sage',
      preset: 'ship',
      phaseGate: 'none',
      verificationMode: 'quick',
    });
    const shipActive = makeWorkSession({ status: 'active', policy: shipCfg.policy });
    expect(isWorkSessionWorkspaceWriteGated(shipActive)).toBe(false);
    expect(
      evaluateWorkSessionTransition(shipActive, 'done', { hasApprovedPlan: false, actor: 'agent' })
        .allowed,
    ).toBe(true);

    // $fix: phaseGate=none, verificationMode=strict -> agent requires verificationSummary, user may override
    const fixCfg = resolvePresetLaunchConfig('fix');
    expect(fixCfg.policy.verificationMode).toBe('strict');
    expect(fixCfg.policy.phaseGate).toBe('none');
    const fixWaiting = makeWorkSession({ status: 'waiting', policy: fixCfg.policy });
    const blockedNoVerify = evaluateWorkSessionTransition(fixWaiting, 'done', {
      hasApprovedPlan: false,
      actor: 'agent',
    });
    expect(blockedNoVerify.allowed).toBe(false);
    expect(blockedNoVerify.reason).toMatch(/verificationSummary/i);

    expect(
      evaluateWorkSessionTransition(fixWaiting, 'done', {
        hasApprovedPlan: false,
        verificationSummary: 'pnpm vitest run passed (8/8)',
        actor: 'agent',
      }).allowed,
    ).toBe(true);
    expect(
      evaluateWorkSessionTransition(fixWaiting, 'done', {
        hasApprovedPlan: false,
        actor: 'user',
      }).allowed,
    ).toBe(true);

    // $epic: phaseGate=plan_approval, verificationMode=strict -> locks writes until approved plan exists
    const epicCfg = resolvePresetLaunchConfig('epic', { style: 'orchestrator' });
    expect(epicCfg.policy).toEqual({
      style: 'orchestrator',
      preset: 'epic',
      phaseGate: 'plan_approval',
      verificationMode: 'strict',
    });
    const epicWaiting = makeWorkSession({ status: 'waiting', policy: epicCfg.policy });
    expect(resolveEffectivePhaseGate(epicWaiting, { hasApprovedPlan: false })).toBe('plan_approval');
    expect(isWorkSessionWorkspaceWriteGated(epicWaiting, { hasApprovedPlan: false })).toBe(true);
    expect(resolveEffectivePhaseGate(epicWaiting, { hasApprovedPlan: true })).toBe('none');
    expect(isWorkSessionWorkspaceWriteGated(epicWaiting, { hasApprovedPlan: true })).toBe(false);

    // $research: phaseGate=readonly_only, noWorktree=true -> stays write-gated even with an approved plan
    const researchCfg = resolvePresetLaunchConfig('research');
    expect(researchCfg.policy).toEqual({
      style: 'sage',
      preset: 'research',
      phaseGate: 'readonly_only',
      verificationMode: 'quick',
      noWorktree: true,
    });
    const researchActive = makeWorkSession({ status: 'active', policy: researchCfg.policy });
    expect(isWorkSessionWorkspaceWriteGated(researchActive, { hasApprovedPlan: true })).toBe(true);
    const unlockedResearch: WorkSessionPolicy = resolveWorkSessionPolicy(researchCfg.policy, {
      phaseGate: 'none',
    });
    expect(isWorkSessionWorkspaceWriteGated({ status: 'active', policy: unlockedResearch })).toBe(
      false,
    );

    // Hybrid custom policy compact badge formatting
    const hybrid = resolveWorkSessionPolicy(DEFAULT_WORK_SESSION_POLICY, {
      style: 'orchestrator',
      phaseGate: 'plan_approval',
      verificationMode: 'strict',
      noWorktree: true,
    });
    expect(formatWorkSessionPolicyCompact(hybrid)).toBe('orchestrator·strict·plan-gate·no-wt');
  });

  it('enforces 7-state WorkSession transitions, strict status parsing, allowed-next filtering & lossless legacy 12-state mapping', () => {
    expect(WORK_SESSION_STATUSES).toEqual([
      'active',
      'waiting',
      'paused',
      'blocked',
      'done',
      'failed',
      'cancelled',
    ]);

    // Closed states can only reopen to 'active'
    expect(isClosedWorkSessionStatus('done')).toBe(true);
    expect(isClosedWorkSessionStatus('cancelled')).toBe(true);
    expect(isClosedWorkSessionStatus('failed')).toBe(false);

    expect(canTransitionWorkSession('done', 'active')).toBe(true);
    expect(canTransitionWorkSession('done', 'paused')).toBe(false);
    expect(canTransitionWorkSession('done', 'cancelled')).toBe(false);
    expect(canTransitionWorkSession('cancelled', 'active')).toBe(true);
    expect(canTransitionWorkSession('cancelled', 'done')).toBe(false);

    // Active / waiting / blocked / paused / failed transitions
    expect(canTransitionWorkSession('active', 'waiting')).toBe(true);
    expect(canTransitionWorkSession('active', 'blocked')).toBe(true);
    expect(canTransitionWorkSession('blocked', 'active')).toBe(true);
    expect(canTransitionWorkSession('failed', 'active')).toBe(true);
    expect(canTransitionWorkSession('failed', 'done')).toBe(false);
    expect(canTransitionWorkSession('paused', 'done')).toBe(true);
    expect(canTransitionWorkSession('paused', 'failed')).toBe(false);

    // getAllowedNextWorkSessionStatuses filters out 'done' under strict verification when evidence is missing
    const strictActive = makeWorkSession({
      status: 'active',
      policy: resolveWorkSessionPolicy(DEFAULT_WORK_SESSION_POLICY, { verificationMode: 'strict' }),
    });
    expect(
      getAllowedNextWorkSessionStatuses(strictActive, { hasApprovedPlan: false, actor: 'agent' }),
    ).not.toContain('done');
    expect(
      getAllowedNextWorkSessionStatuses(strictActive, {
        hasApprovedPlan: false,
        verificationSummary: 'tests green',
        actor: 'agent',
      }),
    ).toContain('done');

    // Strict status parser supports canonical & legacy aliases and rejects unknown statuses
    expect(parseWorkSessionStatusStrict('completed')).toBe('done');
    expect(parseWorkSessionStatusStrict('running')).toBe('active');
    expect(parseWorkSessionStatusStrict('verifying')).toBe('waiting');
    expect(parseWorkSessionStatusStrict('paused')).toBe('paused');
    expect(() => parseWorkSessionStatusStrict('unknown_status')).toThrow(
      /Invalid work session status/i,
    );

    // All 12 legacy v11 Task statuses map cleanly into the 7 v12 statuses
    const legacyPairs: ReadonlyArray<readonly [string, WorkSession['status']]> = [
      ['draft', 'active'],
      ['exploring', 'active'],
      ['planning', 'active'],
      ['approved', 'active'],
      ['running', 'active'],
      ['plan_ready', 'waiting'],
      ['verifying', 'waiting'],
      ['paused', 'paused'],
      ['blocked', 'blocked'],
      ['completed', 'done'],
      ['failed', 'failed'],
      ['cancelled', 'cancelled'],
    ];
    for (const [legacy, expected] of legacyPairs) {
      expect(mapLegacyTaskStatusToWorkSessionStatus(legacy), legacy).toBe(expected);
    }

    // Legacy v11 policy JSON normalizes cleanly
    expect(
      normalizeStoredWorkSessionPolicy({
        workflowMode: 'orchestrator',
        planGate: 'required',
        verifyGate: 'strict',
        preset: 'epic',
      }),
    ).toEqual({
      style: 'orchestrator',
      preset: 'epic',
      phaseGate: 'plan_approval',
      verificationMode: 'strict',
    });
  });

  it('builds policy-aware dynamic stage rails tailored to standard vs plan-gated WorkSessions and warn/error states', () => {
    const standardActive = buildDynamicStageRail(
      makeWorkSession({ status: 'active', policy: resolvePresetLaunchConfig('ship').policy }),
    );
    expect(standardActive.map((n) => n.id)).toEqual(['active', 'waiting', 'done']);
    expect(standardActive[0]?.state).toBe('current');
    expect(standardActive[1]?.state).toBe('upcoming');

    const standardWaiting = buildDynamicStageRail(
      makeWorkSession({ status: 'waiting', policy: resolvePresetLaunchConfig('fix').policy }),
    );
    expect(standardWaiting.find((n) => n.id === 'active')?.state).toBe('done');
    expect(standardWaiting.find((n) => n.id === 'waiting')?.state).toBe('current');

    const epicPolicy = resolvePresetLaunchConfig('epic').policy;
    const epicUnapproved = buildDynamicStageRail(
      makeWorkSession({ status: 'active', policy: epicPolicy }),
      { hasApprovedPlan: false },
    );
    expect(epicUnapproved.map((n) => n.id)).toEqual(['plan', 'active', 'waiting', 'done']);
    expect(epicUnapproved.find((n) => n.id === 'plan')?.state).toBe('current');

    const epicApproved = buildDynamicStageRail(
      makeWorkSession({ status: 'active', policy: epicPolicy }),
      { hasApprovedPlan: true },
    );
    expect(epicApproved.find((n) => n.id === 'plan')?.state).toBe('done');
    expect(epicApproved.find((n) => n.id === 'active')?.state).toBe('current');

    const pausedRail = buildDynamicStageRail(makeWorkSession({ status: 'paused' }));
    expect(pausedRail.find((n) => n.id === 'active')).toMatchObject({
      state: 'warn',
      label: 'active(paused)',
    });

    const failedRail = buildDynamicStageRail(makeWorkSession({ status: 'failed' }));
    expect(failedRail.find((n) => n.id === 'active')).toMatchObject({
      state: 'error',
      label: 'active(failed)',
    });

    const doneRail = buildDynamicStageRail(makeWorkSession({ status: 'done' }));
    expect(doneRail.every((n) => n.state === 'done')).toBe(true);
  });

  it('prioritizes interruptions over denied and ordinary empty turns', () => {
    const empty = { replyContent: ' ' };
    const denied = { ...empty, deniedPermissions: [{ toolName: 'shell', commandSummary: 'cat a' }] };
    expect(detectEmptyOrInterruptedTurn(empty)?.code).toBe('empty_output');
    expect(detectEmptyOrInterruptedTurn(denied)).toMatchObject({
      code: 'empty_output_after_permission_denial',
      reason: expect.stringContaining('cat a'),
    });
    for (const stopReason of ['cancelled', 'error']) {
      expect(detectEmptyOrInterruptedTurn({ ...denied, stopReason })?.code).toBe('interrupted');
    }
  });

  it('parses preset launch arguments, builds ACP phase-gate directives, and detects empty or interrupted turns accurately', () => {
    expect(parsePresetLaunchArgs('')).toBeNull();
    expect(parsePresetLaunchArgs('--no-worktree')).toBeNull();

    const parsedPlain = parsePresetLaunchArgs('帮我新增 /health 健康检查接口，并补充单测');
    expect(parsedPlain).not.toBeNull();
    expect(parsedPlain?.goal).toContain('/health');
    expect(parsedPlain?.useWorktree).toBeUndefined();

    const parsedFlagged = parsePresetLaunchArgs('--no-worktree Auth Refactor :: Split JWT & session store');
    expect(parsedFlagged).toEqual({
      title: 'Auth Refactor',
      goal: 'Auth Refactor\n\nSplit JWT & session store',
      prompt: 'Auth Refactor\n\nSplit JWT & session store',
      useWorktree: false,
    });

    const parsedWt = parsePresetLaunchArgs('--worktree Fix timeout');
    expect(parsedWt?.useWorktree).toBe(true);

    // ACP phase-gate directives emit only on transitions
    expect(buildAcpTurnPhaseGateDirective('none', 'none')).toBeUndefined();
    expect(buildAcpTurnPhaseGateDirective('plan_approval', 'plan_approval')).toBeUndefined();
    expect(buildAcpTurnPhaseGateDirective('plan_approval', 'none')).toContain(
      '[Session Phase Gate Active: plan_approval]',
    );
    expect(buildAcpTurnPhaseGateDirective('readonly_only', 'none')).toContain(
      '[Session Phase Gate Active: readonly_only]',
    );
    expect(buildAcpTurnPhaseGateDirective('none', 'plan_approval')).toContain(
      '[Session Phase Gate Unlocked: plan_approval -> none]',
    );

    // Turn integrity & abort guards
    expect(detectEmptyOrInterruptedTurn({ stopReason: 'cancelled', replyContent: 'partial' })?.reason).toMatch(
      /cancelled/i,
    );
    expect(detectEmptyOrInterruptedTurn({ stopReason: 'error', replyContent: '' })?.reason).toMatch(
      /error/i,
    );
    expect(
      detectEmptyOrInterruptedTurn({
        replyContent: '   ',
        deniedPermissions: [{ toolName: 'edit_file', reason: 'phase_gate' }],
      })?.reason,
    ).toContain('edit_file');
    expect(detectEmptyOrInterruptedTurn({ replyContent: '', hasProgress: false })?.reason).toMatch(
      /empty output/i,
    );
    expect(detectEmptyOrInterruptedTurn({ replyContent: '', hasProgress: true })).toBeNull();
    expect(detectEmptyOrInterruptedTurn({ replyContent: 'All done.' })).toBeNull();

    const aborted = new AbortController();
    aborted.abort();
    expect(isAbortError(new Error('anything'), aborted.signal)).toBe(true);
    expect(isAbortError(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe(true);
    expect(isAbortError(new Error('request aborted'))).toBe(true);
    expect(isAbortError(new Error('network timeout'))).toBe(false);
  });
});

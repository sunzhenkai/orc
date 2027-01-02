import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Terminal } from '@mariozechner/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { OrcTuiController } from '../src/cli/tui/app.js';
import { DynamicDagError } from '../src/domain/dag.js';
import {
  evaluateTaskDispatchGovernance,
  isVerificationOrReviewTask,
} from '../src/domain/review-governance.js';
import type { ReviewFindingRecord, SessionTask } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];
const openControllers: OrcTuiController[] = [];

async function makeTempDir(prefix = 'orc-s261-phase2-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MemoryTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;

  constructor(columns = 140, rows = 38) {
    this.columns = columns;
    this.rows = rows;
  }

  start(_onInput: (data: string) => void, _onResize: () => void): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(_data: string): void {}
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/gu, '');
}

function makeTask(overrides: Partial<SessionTask> & { readonly id: string }): SessionTask {
  const now = '2027-01-02T00:00:00.000Z';
  return {
    scopeType: 'work_session',
    scopeId: 'ws_test',
    key: overrides.id.toUpperCase(),
    title: overrides.id,
    objective: `Objective for ${overrides.id}`,
    acceptance: '',
    position: 0,
    status: 'pending',
    dependsOn: [],
    priority: 0,
    artifacts: [],
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeFinding(
  overrides: Partial<ReviewFindingRecord> & {
    readonly findingId: string;
    readonly sourceTaskId: string;
  },
): ReviewFindingRecord {
  const now = '2027-01-02T00:00:00.000Z';
  return {
    workSessionId: 'ws_test',
    sourceAttempt: 1,
    localId: 'F-1',
    severity: 'P1',
    status: 'open',
    summary: 'Unresolved review defect',
    targetKeys: [],
    caseIds: [],
    rowVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s261',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  for (const role of ['fixer', 'reviewer', 'helper', 'explorer'] as const) {
    app.roles.setRoleBinding(role, {
      harnessKind: 'native',
      providerId: 'primary',
      model: role === 'reviewer' ? 'model-v2' : 'model-v1',
    });
  }
}

afterEach(async () => {
  while (openControllers.length > 0) {
    try {
      openControllers.pop()!.stop();
    } catch {
      // ignore cleanup error
    }
  }
  while (openApps.length > 0) {
    try {
      await openApps.pop()!.close();
    } catch {
      // ignore cleanup error
    }
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-261 Phase 2: Review Governance Rule D3 & D2', () => {
  it('Rule D3 blocks delivery while stepId=verify or acceptanceSpec.kind=review tasks are pending/in_progress', () => {
    const delivery = makeTask({
      id: 'tsk_deliver',
      key: 'DELIVER',
      taskKind: 'delivery',
      roleId: 'helper',
      dependsOn: [],
    });

    const verifyStepTask = makeTask({
      id: 'tsk_verify_step',
      key: 'VERIFY-STEP',
      stepId: 'verify',
      roleId: 'fixer',
      status: 'pending',
    });
    expect(isVerificationOrReviewTask(verifyStepTask)).toBe(true);
    const d1 = evaluateTaskDispatchGovernance({
      task: delivery,
      allTasks: [verifyStepTask, delivery],
      findings: [],
    });
    expect(d1.runnable).toBe(false);
    expect(d1.blockCode).toBe('verification_pending');
    expect(d1.blockingTaskKeys).toEqual(['VERIFY-STEP']);

    const reviewSpecTask = makeTask({
      id: 'tsk_review_spec',
      key: 'REV-SPEC',
      roleId: 'explorer',
      acceptanceSpec: { kind: 'review' },
      status: 'in_progress',
    });
    expect(isVerificationOrReviewTask(reviewSpecTask)).toBe(true);
    const d2 = evaluateTaskDispatchGovernance({
      task: delivery,
      allTasks: [reviewSpecTask, delivery],
      findings: [],
    });
    expect(d2.runnable).toBe(false);
    expect(d2.blockCode).toBe('verification_pending');
    expect(d2.blockingTaskKeys).toEqual(['REV-SPEC']);

    const verificationSpecTask = makeTask({
      id: 'tsk_ver_spec',
      key: 'VER-SPEC',
      roleId: 'fixer',
      acceptanceSpec: { kind: 'verification' },
      status: 'pending',
    });
    expect(isVerificationOrReviewTask(verificationSpecTask)).toBe(true);
    const d3 = evaluateTaskDispatchGovernance({
      task: delivery,
      allTasks: [verificationSpecTask, delivery],
      findings: [],
    });
    expect(d3.runnable).toBe(false);
    expect(d3.blockCode).toBe('verification_pending');
    expect(d3.blockingTaskKeys).toEqual(['VER-SPEC']);
  });

  it('Rule D2 requires remediation lineage, blocks while remediation is active, and matches remediation stems + fenced/whitelisted standard checks', () => {
    const rev = makeTask({
      id: 'tsk_rev',
      key: 'REV-1',
      roleId: 'reviewer',
      status: 'done',
    });
    const remDone = makeTask({
      id: 'tsk_rem_done',
      key: 'REMEDIATION-1',
      title: 'Fixes review defect via remediation',
      roleId: 'fixer',
      dependsOn: ['REV-1'],
      status: 'done',
    });
    const orphanVerify = makeTask({
      id: 'tsk_orphan_ver',
      key: 'VER-ORPHAN',
      taskKind: 'verification',
      roleId: 'fixer',
      stepId: 'verify',
      dependsOn: ['REV-1'],
      status: 'pending',
    });
    const fencedCheck = makeTask({
      id: 'tsk_fenced',
      key: 'CHK-FENCED',
      title: 'Run fenced check',
      objective: '```standard-check\n{"templateId":"tsc_noemit"}\n```',
      roleId: 'helper',
      dependsOn: ['REMEDIATION-1'],
      status: 'pending',
    });
    const singleLineCheck = makeTask({
      id: 'tsk_inline',
      key: 'CHK-INLINE',
      title: 'Run typecheck',
      objective: 'tsc --noEmit',
      roleId: 'helper',
      dependsOn: ['REMEDIATION-1'],
      status: 'pending',
    });
    const fixedPendingFinding = makeFinding({
      findingId: 'REV-1:1:F-1',
      sourceTaskId: rev.id,
      severity: 'P1',
      status: 'fixed_pending_review',
      summary: 'Defect fixed, pending review',
    });

    const baseTasks = [rev, remDone, orphanVerify, fencedCheck, singleLineCheck];

    // No remediation lineage -> verification task MUST stay blocked even under fixed_pending_review
    expect(
      evaluateTaskDispatchGovernance({
        task: orphanVerify,
        allTasks: baseTasks,
        findings: [fixedPendingFinding],
      }).runnable,
    ).toBe(false);

    // Remediation stem ('REMEDIATION-1' / 'Fixes ... remediation') + fenced & whitelisted checks -> allowed
    expect(
      evaluateTaskDispatchGovernance({
        task: fencedCheck,
        allTasks: baseTasks,
        findings: [fixedPendingFinding],
      }).runnable,
    ).toBe(true);
    expect(
      evaluateTaskDispatchGovernance({
        task: singleLineCheck,
        allTasks: baseTasks,
        findings: [fixedPendingFinding],
      }).runnable,
    ).toBe(true);

    // Another pending/in_progress remediation task exists -> post-remediation check MUST stay blocked
    const activeRem = makeTask({
      id: 'tsk_rem_active',
      key: 'REM-2',
      taskKind: 'remediation',
      roleId: 'fixer',
      dependsOn: ['REV-1'],
      status: 'in_progress',
    });
    expect(
      evaluateTaskDispatchGovernance({
        task: fencedCheck,
        allTasks: [...baseTasks, activeRem],
        findings: [fixedPendingFinding],
      }).runnable,
    ).toBe(false);
    expect(
      evaluateTaskDispatchGovernance({
        task: singleLineCheck,
        allTasks: [...baseTasks, activeRem],
        findings: [fixedPendingFinding],
      }).runnable,
    ).toBe(false);
  });

  it('Rule D2 allows verification and post-remediation standard_check tasks when P0/P1 findings are fixed_pending_review, while still blocking impl/delivery and open findings', () => {
    const rev = makeTask({
      id: 'tsk_rev',
      key: 'REV-1',
      roleId: 'reviewer',
      status: 'done',
    });
    const rem = makeTask({
      id: 'tsk_rem',
      key: 'REM-1',
      taskKind: 'remediation',
      roleId: 'fixer',
      dependsOn: ['REV-1'],
      status: 'done',
      acceptanceSpec: {
        kind: 'remediation',
        remediationForFindingIds: ['REV-1:1:F-1'],
      },
    });
    const verifyTask = makeTask({
      id: 'tsk_ver',
      key: 'VER-1',
      taskKind: 'verification',
      roleId: 'fixer',
      stepId: 'verify',
      dependsOn: ['REM-1'],
      status: 'pending',
    });
    const stdCheckTask = makeTask({
      id: 'tsk_chk',
      key: 'CHK-1',
      title: 'Run vitest after remediation',
      objective: 'standard_check: vitest_run tests/s256-delivery-review-gate.test.ts',
      roleId: 'helper',
      dependsOn: ['REM-1'],
      status: 'pending',
    });
    const ordinaryImpl = makeTask({
      id: 'tsk_impl',
      key: 'IMPL-2',
      title: 'Next feature step',
      objective: 'Implement follow-up feature',
      roleId: 'fixer',
      dependsOn: ['REM-1'],
      status: 'pending',
    });
    const delivery = makeTask({
      id: 'tsk_del',
      key: 'DELIVER',
      taskKind: 'delivery',
      roleId: 'helper',
      dependsOn: ['REM-1'],
      status: 'pending',
    });
    const allTasks = [rev, rem, verifyTask, stdCheckTask, ordinaryImpl, delivery];

    const fixedPendingFinding = makeFinding({
      findingId: 'REV-1:1:F-1',
      sourceTaskId: rev.id,
      severity: 'P1',
      status: 'fixed_pending_review',
      remediationTaskId: rem.id,
      summary: 'Missing guard on skipTask',
    });

    // Allowed before @reviewer re-reviews: taskKind=verification & standard_check depending on remediation
    expect(
      evaluateTaskDispatchGovernance({
        task: verifyTask,
        allTasks,
        findings: [fixedPendingFinding],
      }).runnable,
    ).toBe(true);
    expect(
      evaluateTaskDispatchGovernance({
        task: stdCheckTask,
        allTasks,
        findings: [fixedPendingFinding],
      }).runnable,
    ).toBe(true);

    // Still blocked: ordinary implementation & delivery tasks
    const implDecision = evaluateTaskDispatchGovernance({
      task: ordinaryImpl,
      allTasks,
      findings: [fixedPendingFinding],
    });
    expect(implDecision.runnable).toBe(false);
    expect(implDecision.blockCode).toBe('unresolved_review_findings');

    const deliveryDecision = evaluateTaskDispatchGovernance({
      task: delivery,
      allTasks,
      findings: [fixedPendingFinding],
    });
    expect(deliveryDecision.runnable).toBe(false);
    expect(deliveryDecision.blockCode).toBe('unresolved_review_findings');

    // Still blocked when finding is still `open` (remediation not done yet)
    const openFinding = makeFinding({
      findingId: 'REV-1:1:F-1',
      sourceTaskId: rev.id,
      severity: 'P1',
      status: 'open',
      summary: 'Still open',
    });
    expect(
      evaluateTaskDispatchGovernance({
        task: verifyTask,
        allTasks,
        findings: [openFinding],
      }).runnable,
    ).toBe(false);
    expect(
      evaluateTaskDispatchGovernance({
        task: stdCheckTask,
        allTasks,
        findings: [openFinding],
      }).runnable,
    ).toBe(false);
  });
});

describe('S-261 Phase 2: TUI review_findings_surfaced handling', () => {
  it('renders P0/P1 findings warning notice in MessageFeedComponent and waiting banner in MissionStripComponent', async () => {
    const dir = await makeTempDir('orc-s261-tui-findings-');
    const bridge = new FakeBridge(async () => ({
      text: [
        'Found blocking review issues:',
        '```orc-review-result',
        JSON.stringify({
          verdict: 'FAIL',
          findings: [
            { id: 'F-1', severity: 'P0', summary: 'Auth bypass on admin route' },
            { id: 'F-2', severity: 'P1', summary: 'Unchecked null dereference' },
          ],
          verifiesFindingIds: [],
        }),
        '```',
      ].join('\n'),
      stopReason: 'completed',
    }));

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'TUI Findings Banner Test',
      goal: 'Verify TUI renders review_findings_surfaced on waiting session',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
      permissionMode: 'auto',
    });
    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'Awaiting user review',
      actor: 'agent',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-TUI',
      title: 'Async reviewer gate',
      objective: 'Review changes',
      roleId: 'reviewer',
      stepId: 'verify',
    });

    const term = new MemoryTerminal(140, 38);
    const ctrl = new OrcTuiController(app, {
      cwd: dir,
      terminal: term,
      workSessionRef: ws.code,
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);

    await app.sessionTasks.runTask(ws.id, 'REV-TUI');

    const renderedFeed = stripAnsi(ctrl.feed.render(130).join('\n'));
    expect(renderedFeed).toContain('REV-TUI');
    expect(renderedFeed).toContain('2 open P0/P1 finding(s)');
    expect(renderedFeed).toContain('[P0] F-1: Auth bypass on admin route');
    expect(renderedFeed).toContain('[P1] F-2: Unchecked null dereference');

    const missionStrip = (
      ctrl as unknown as { missionStrip: { render: (w: number) => string[] } }
    ).missionStrip;
    const renderedBanner = stripAnsi(missionStrip.render(130).join('\n'));
    expect(renderedBanner).toContain('Review FAIL');
    expect(renderedBanner).toContain('REV-TUI');
    expect(renderedBanner).toContain('2 open P0/P1 finding(s)');
  });

  it('isolates attached worker feed, surfaces on non-waiting sessions, and clears empty-findingIds alert on review PASS / done / stop', async () => {
    const dir = await makeTempDir('orc-s261-tui-f2-');
    let reviewCallCount = 0;
    const bridge = new FakeBridge(async () => {
      reviewCallCount += 1;
      if (reviewCallCount === 1) {
        return {
          text: [
            'Blocking FAIL without structured findings:',
            '```orc-review-result',
            JSON.stringify({ verdict: 'FAIL', findings: [], verifiesFindingIds: [] }),
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      return {
        text: [
          'Re-review clean:',
          '```orc-review-result',
          JSON.stringify({ verdict: 'PASS', findings: [], verifiesFindingIds: [] }),
          '```',
        ].join('\n'),
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'TUI F2 Edge Cases',
      goal: 'Verify attached-task isolation, non-waiting banner, and empty-findingIds cleanup',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
      permissionMode: 'auto',
    });
    // Non-waiting unattended session (paused)
    app.workSessions.transitionWorkSession(ws.id, 'paused', {
      reason: 'Paused session',
      actor: 'user',
    });
    const workerTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL-1',
      title: 'Worker task',
      objective: 'Implement feature',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-EMPTY-FAIL',
      title: 'Async review fail with no structured findings',
      objective: 'Review changes',
      roleId: 'reviewer',
      stepId: 'verify',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-PASS',
      title: 'Subsequent passing review',
      objective: 'Re-review changes',
      roleId: 'reviewer',
      stepId: 'verify',
    });

    const term = new MemoryTerminal(140, 38);
    const ctrl = new OrcTuiController(app, {
      cwd: dir,
      terminal: term,
      workSessionRef: ws.code,
      autoSummaryOnFinish: false,
    });
    openControllers.push(ctrl);

    // Simulate attached worker task view so activeFeedSessionId !== ws.transcriptSessionId
    const ctrlAny = ctrl as unknown as {
      attachedTask?: SessionTask;
      activeFeedSessionId: string;
      missionStrip: { render: (w: number) => string[] };
      surfacedReviewFindingsBySessionId: Map<string, unknown>;
      loadActiveSessionHistory: (opts?: { forceReload?: boolean }) => void;
    };
    ctrlAny.attachedTask = workerTask;
    ctrlAny.activeFeedSessionId = `task:${workerTask.id}`;
    ctrl.feed.clear();

    await app.sessionTasks.runTask(ws.id, 'REV-EMPTY-FAIL');

    // Attached worker feed must NOT be polluted by session-level review findings notice
    const workerFeedText = stripAnsi(ctrl.feed.render(130).join('\n'));
    expect(workerFeedText).not.toContain('REV-EMPTY-FAIL');

    // Non-waiting (paused) session MUST render the alert banner
    const bannerPaused = stripAnsi(ctrlAny.missionStrip.render(130).join('\n'));
    expect(bannerPaused).toContain('Review FAIL');
    expect(bannerPaused).toContain('REV-EMPTY-FAIL');

    // Detaching back to the non-waiting session restores the notice from session feed cache
    ctrlAny.attachedTask = undefined;
    ctrlAny.loadActiveSessionHistory();
    const sessionFeedText = stripAnsi(ctrl.feed.render(130).join('\n'));
    expect(sessionFeedText).toContain('REV-EMPTY-FAIL');

    // Subsequent review PASS clears the findingIds.length === 0 alert
    await app.sessionTasks.runTask(ws.id, 'REV-PASS');
    expect(ctrlAny.surfacedReviewFindingsBySessionId.has(ws.id)).toBe(false);
    const bannerAfterPass = stripAnsi(ctrlAny.missionStrip.render(130).join('\n'));
    expect(bannerAfterPass).not.toContain('Review FAIL');

    // Re-seed an empty-findingIds entry and verify stop() clears it cleanly
    ctrlAny.surfacedReviewFindingsBySessionId.set(ws.id, {
      sessionCode: ws.code,
      taskId: 'tsk_fake',
      taskLabel: 'REV-FAKE',
      reviewVerdict: 'FAIL',
      findingIds: [],
      summaries: ['FAIL'],
      reason: 'FAIL',
    });
    ctrl.stop();
    expect(ctrlAny.surfacedReviewFindingsBySessionId.size).toBe(0);
  });
});

describe('S-261 Phase 2: skipTask verification/review guard & session_complete warnings', () => {
  it('requires non-empty reason for verification/review tasks, tags waived verification, and surfaces it in session_complete', async () => {
    const dir = await makeTempDir('orc-s261-skip-guard-');
    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      bridge: new FakeBridge(async () => ({ text: 'ok', stopReason: 'completed' })),
      env: {},
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Skip Verification Guard Test',
      goal: 'Ensure skipping verification requires reason and is surfaced in session_complete',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
      permissionMode: 'auto',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'V-KIND',
      title: 'Run verification suite',
      objective: 'Verify build',
      taskKind: 'verification',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'V-REV',
      title: 'Peer code review',
      objective: 'Review diff',
      roleId: 'reviewer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'V-STEP',
      title: 'Step verify check',
      objective: 'Verify step',
      stepId: 'verify',
      roleId: 'fixer',
    });

    // Empty or whitespace-only reason is rejected with structured validation error
    for (const key of ['V-KIND', 'V-REV', 'V-STEP']) {
      expect(() => app.sessionTasks.skipTask(ws.id, key, '')).toThrow(DynamicDagError);
      expect(() => app.sessionTasks.skipTask(ws.id, key, '   ')).toThrow(/validation_error/i);
    }

    // Also verify task_skip tool returns structured error JSON on empty reason
    const bundle = app.plugins.resolve({
      mode: 'work_session',
      domainId: app.domains.getActive().id,
      domainSlug: 'default',
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
      cwd: dir,
      permissionMode: 'auto',
    });
    const byName = new Map(bundle.tools.map((t) => [t.name, t]));
    const execCtx = {
      runId: 'r_skip_guard',
      sessionId: ws.transcriptSessionId,
      signal: new AbortController().signal,
    };

    const badSkipRes = await byName.get('task_skip')!.execute({ taskRef: 'V-KIND' }, execCtx);
    expect(badSkipRes.isError).toBe(true);
    const badSkipPayload = JSON.parse(badSkipRes.content);
    expect(badSkipPayload.ok).toBe(false);
    expect(badSkipPayload.code).toBe('INVALID_DAG');
    expect(badSkipPayload.error).toContain('validation_error');

    // Non-empty reason succeeds and records structured waived-verification tag & flag
    const skipped1 = app.sessionTasks.skipTask(ws.id, 'V-KIND', 'Covered by upstream CI run');
    expect(skipped1.waivedVerification).toBe(true);
    expect(skipped1.task.status).toBe('skipped');
    expect(skipped1.task.note).toBe('[waived_verification] Covered by upstream CI run');

    const skipped2 = app.sessionTasks.skipTask(ws.id, 'V-REV', 'Docs-only change approved by user');
    expect(skipped2.waivedVerification).toBe(true);
    expect(skipped2.task.note).toContain('[waived_verification]');

    const skipped3 = app.sessionTasks.skipTask(ws.id, 'V-STEP', 'Manual verification completed');
    expect(skipped3.waivedVerification).toBe(true);

    // session_complete explicitly surfaces waived/skipped verification tasks in output & warnings
    const completeRes = await byName.get('session_complete')!.execute(
      {
        verificationSummary: 'All required work done; 3 verification tasks explicitly waived',
        allowIncompleteClosure: true,
        reason: 'Verification tasks explicitly waived by user',
      },
      execCtx,
    );
    expect(completeRes.isError).toBe(false);
    const completedPayload = JSON.parse(completeRes.content);
    expect(completedPayload.ok).toBe(true);
    expect(completedPayload.waivedVerifications).toHaveLength(3);
    expect(completedPayload.waivedVerifications.map((w: { key: string }) => w.key)).toEqual(
      expect.arrayContaining(['V-KIND', 'V-REV', 'V-STEP']),
    );
    expect(
      completedPayload.warnings.some((w: string) =>
        w.includes('[waived_verification]') && w.includes('V-KIND') && w.includes('Covered by upstream CI run'),
      ),
    ).toBe(true);
  });

  it('enforces governed/finding/verification guards on cascade=true downstream tasks and tags waived cascaded verifications', async () => {
    const dir = await makeTempDir('orc-s261-cascade-guard-');
    const app = createOrcApp({
      dbPath: ':memory:',
      orcHome: dir,
      bridge: new FakeBridge(async () => ({ text: 'ok', stopReason: 'completed' })),
      env: {},
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Cascade Skip Guard Test',
      goal: 'Verify cascade=true enforces governed and verification guards on downstream tasks',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
      permissionMode: 'auto',
    });

    // 1) Downstream governed check task blocks cascade skip
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'ROOT-GOV',
      title: 'Ordinary root task',
      objective: 'Root work',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DOWN-GOV',
      title: 'Enforced downstream check',
      objective: 'Required check',
      dependsOn: ['ROOT-GOV'],
      roleId: 'fixer',
      acceptanceSpec: {
        version: 1,
        enforced: true,
        kind: 'verification',
        checks: [{ id: 'typecheck', templateId: 'tsc_noemit' }],
      },
    });
    expect(() =>
      app.sessionTasks.skipTask(ws.id, 'ROOT-GOV', 'Not needed', { cascade: true }),
    ).toThrow(/cannot_skip_governed_task/i);

    // 2) Downstream verification task requires non-empty reason on cascade skip and gets [waived_verification] tag
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'ROOT-VER',
      title: 'Ordinary root before verify',
      objective: 'Root work',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DOWN-VER',
      title: 'Downstream reviewer gate',
      objective: 'Review root work',
      dependsOn: ['ROOT-VER'],
      roleId: 'reviewer',
    });

    expect(() =>
      app.sessionTasks.skipTask(ws.id, 'ROOT-VER', '', { cascade: true }),
    ).toThrow(/validation_error/i);

    const cascadedRes = app.sessionTasks.skipTask(
      ws.id,
      'ROOT-VER',
      'Feature deferred by user',
      { cascade: true },
    );
    expect(cascadedRes.waivedVerification).toBe(true);
    expect(cascadedRes.cascadedKeys).toEqual(['DOWN-VER']);
    const downVerAfter = app.store
      .listSessionTasks('work_session', ws.id)
      .find((t) => t.key === 'DOWN-VER');
    expect(downVerAfter?.status).toBe('skipped');
    expect(downVerAfter?.note).toContain('[waived_verification]');
    expect(downVerAfter?.note).toContain('Feature deferred by user');
  });
});

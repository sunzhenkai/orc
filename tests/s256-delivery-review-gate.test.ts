import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import type { SessionTaskServiceEvent } from '../src/app/session-task-service.js';
import {
  evaluateTaskDispatchGovernance,
  isDeliveryTask,
} from '../src/domain/review-governance.js';
import type { ReviewFindingRecord, SessionTask } from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix = 'orc-s256-delivery-gate-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTask(overrides: Partial<SessionTask> & { readonly id: string }): SessionTask {
  const now = '2027-01-01T00:00:00.000Z';
  return {
    scopeType: 'work_session',
    scopeId: 'ws_test',
    key: overrides.id.toUpperCase(),
    title: overrides.id,
    objective: `Objective for ${overrides.id}`,
    status: 'pending',
    dependsOn: [],
    priority: 0,
    artifacts: [],
    attempts: 0,
    sortOrder: 0,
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
  const now = '2027-01-01T00:00:00.000Z';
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
    apiKey: 'test-key-s256',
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

describe('S-256 Delivery & Review Governance Gate (D2, D3, async FAIL surfacing)', () => {
  it('detects delivery tasks via taskKind=delivery or deliver/ship/release stepId while excluding remediation and proposal', () => {
    expect(isDeliveryTask(makeTask({ id: 't1', taskKind: 'delivery' }))).toBe(true);
    expect(isDeliveryTask(makeTask({ id: 't2', stepId: 'deliver' }))).toBe(true);
    expect(isDeliveryTask(makeTask({ id: 't3', stepId: 'ship' }))).toBe(true);
    expect(isDeliveryTask(makeTask({ id: 't4', stepId: 'release' }))).toBe(true);
    expect(isDeliveryTask(makeTask({ id: 't5', taskKind: 'remediation', stepId: 'deliver' }))).toBe(false);
    expect(isDeliveryTask(makeTask({ id: 't6', taskKind: 'proposal', stepId: 'deliver' }))).toBe(false);
    expect(
      isDeliveryTask(
        makeTask({
          id: 't7',
          taskKind: 'delivery',
          acceptanceSpec: { kind: 'implementation' },
        }),
      ),
    ).toBe(false);
  });

  it('(a) Rule D3 blocks a delivery task without dependsOn while verification/reviewer task is pending, in_progress, or waiting_approval', () => {
    const delivery = makeTask({
      id: 'tsk_deliver',
      key: 'DELIVER',
      taskKind: 'delivery',
      roleId: 'helper',
      dependsOn: [],
    });

    for (const status of ['pending', 'in_progress', 'waiting_approval'] as const) {
      const reviewerTask = makeTask({
        id: 'tsk_rev',
        key: 'REV-1',
        roleId: 'reviewer',
        status,
      });
      const decision = evaluateTaskDispatchGovernance({
        task: delivery,
        allTasks: [reviewerTask, delivery],
        findings: [],
      });
      expect(decision.runnable).toBe(false);
      expect(decision.blockCode).toBe('verification_pending');
      expect(decision.blockingTaskKeys).toEqual(['REV-1']);
    }

    const verificationTask = makeTask({
      id: 'tsk_ver',
      key: 'VERIFY-1',
      taskKind: 'verification',
      roleId: 'fixer',
      status: 'in_progress',
    });
    const decisionByKind = evaluateTaskDispatchGovernance({
      task: makeTask({
        id: 'tsk_ship',
        key: 'SHIP',
        stepId: 'ship',
        roleId: 'helper',
        dependsOn: [],
      }),
      allTasks: [verificationTask, delivery],
      findings: [],
    });
    expect(decisionByKind.runnable).toBe(false);
    expect(decisionByKind.blockCode).toBe('verification_pending');
    expect(decisionByKind.blockingTaskKeys).toEqual(['VERIFY-1']);
  });

  it('(b) Rule D2 blocks a delivery task without dependsOn or stepId when unresolved P0/P1 review findings exist', () => {
    const reviewer = makeTask({
      id: 'tsk_rev',
      key: 'REV-1',
      roleId: 'reviewer',
      status: 'done',
    });
    const delivery = makeTask({
      id: 'tsk_deliver',
      key: 'DELIVER',
      taskKind: 'delivery',
      roleId: 'helper',
      dependsOn: [],
      // stepId intentionally omitted
    });
    const finding = makeFinding({
      findingId: 'tsk_rev:1:F-1',
      sourceTaskId: 'tsk_rev',
      localId: 'F-1',
      severity: 'P1',
      status: 'open',
      summary: 'Missing null guard in handler',
    });

    const decision = evaluateTaskDispatchGovernance({
      task: delivery,
      allTasks: [reviewer, delivery],
      findings: [finding],
    });
    expect(decision.runnable).toBe(false);
    expect(decision.blockCode).toBe('unresolved_review_findings');
    expect(decision.blockingFindingIds).toEqual(['tsk_rev:1:F-1']);
  });

  it('(c) delivery task becomes runnable once verification/reviewer tasks are done and P0/P1 findings are verified or waived (or 0 findings)', () => {
    const reviewer = makeTask({
      id: 'tsk_rev',
      key: 'REV-1',
      roleId: 'reviewer',
      status: 'done',
    });
    const delivery = makeTask({
      id: 'tsk_deliver',
      key: 'DELIVER',
      taskKind: 'delivery',
      roleId: 'helper',
      dependsOn: [],
    });

    // Zero findings & reviewer done -> runnable
    expect(
      evaluateTaskDispatchGovernance({
        task: delivery,
        allTasks: [reviewer, delivery],
        findings: [],
      }),
    ).toEqual({ runnable: true });

    // Findings verified / waived -> runnable
    const verifiedFinding = makeFinding({
      findingId: 'tsk_rev:1:F-1',
      sourceTaskId: 'tsk_rev',
      localId: 'F-1',
      severity: 'P0',
      status: 'verified',
    });
    const waivedFinding = makeFinding({
      findingId: 'tsk_rev:1:F-2',
      sourceTaskId: 'tsk_rev',
      localId: 'F-2',
      severity: 'P1',
      status: 'waived',
    });
    expect(
      evaluateTaskDispatchGovernance({
        task: delivery,
        allTasks: [reviewer, delivery],
        findings: [verifiedFinding, waivedFinding],
      }),
    ).toEqual({ runnable: true });

    // Skipped / cancelled verification task does not block delivery
    const skippedVer = makeTask({
      id: 'tsk_ver_skip',
      key: 'VER-SKIP',
      taskKind: 'verification',
      status: 'skipped',
    });
    expect(
      evaluateTaskDispatchGovernance({
        task: delivery,
        allTasks: [reviewer, skippedVer, delivery],
        findings: [verifiedFinding],
      }),
    ).toEqual({ runnable: true });
  });

  it('(d) non-delivery remediation and read-only tasks remain runnable while verification is active or findings are open', () => {
    const activeReviewer = makeTask({
      id: 'tsk_rev_active',
      key: 'REV-2',
      roleId: 'reviewer',
      status: 'in_progress',
    });
    const failedReviewer = makeTask({
      id: 'tsk_rev_fail',
      key: 'REV-1',
      roleId: 'reviewer',
      status: 'done',
    });
    const openFinding = makeFinding({
      findingId: 'tsk_rev_fail:1:F-1',
      sourceTaskId: 'tsk_rev_fail',
      localId: 'F-1',
      severity: 'P1',
      status: 'open',
    });
    const remediation = makeTask({
      id: 'tsk_rem',
      key: 'REM-1',
      taskKind: 'remediation',
      roleId: 'fixer',
      dependsOn: ['REV-1'],
      acceptanceSpec: {
        kind: 'remediation',
        remediationForFindingIds: ['tsk_rev_fail:1:F-1'],
      },
    });
    const readOnly = makeTask({
      id: 'tsk_explore',
      key: 'EXPLORE-1',
      roleId: 'explorer',
      dependsOn: [],
    });

    const allTasks = [failedReviewer, activeReviewer, remediation, readOnly];

    expect(
      evaluateTaskDispatchGovernance({
        task: remediation,
        allTasks,
        findings: [openFinding],
      }),
    ).toEqual({ runnable: true });

    expect(
      evaluateTaskDispatchGovernance({
        task: readOnly,
        allTasks,
        findings: [openFinding],
      }),
    ).toEqual({ runnable: true });
  });

  it('(e) async review FAIL with open P0/P1 findings on a waiting session surfaces event and system message immediately', async () => {
    const dir = await makeTempDir();
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· REV-FAIL —')) {
        return {
          text: [
            '## Summary',
            'Review failed with P0 and P1 findings.',
            '',
            '## Artifacts',
            '- 无',
            '```orc-review-result',
            '{"verdict":"FAIL","findings":[{"id":"F-1","severity":"P0","summary":"Race condition allows delivery before review"},{"id":"F-2","severity":"P1","summary":"Silent review failure on waiting session"}],"verifiesFindingIds":[]}',
            '```',
          ].join('\n'),
          stopReason: 'completed',
        };
      }
      return {
        text: [
          '## Summary',
          'Review passed cleanly.',
          '',
          '## Artifacts',
          '- 无',
          '```orc-review-result',
          '{"verdict":"PASS","findings":[],"verifiesFindingIds":[]}',
          '```',
        ].join('\n'),
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', orcHome: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Async review FAIL surfacing',
      goal: 'Verify review FAIL surfaces on waiting session',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
      permissionMode: 'auto',
    });

    app.workSessions.transitionWorkSession(ws.id, 'waiting', {
      reason: 'Turn completed; awaiting user follow-up',
      actor: 'agent',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-FAIL',
      title: 'Async code review',
      objective: 'Review changes asynchronously',
      roleId: 'reviewer',
      stepId: 'verify',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REV-PASS',
      title: 'Passing review',
      objective: 'Confirm passing review does not emit FAIL warning',
      roleId: 'reviewer',
      stepId: 'verify',
    });

    const taskEvents: SessionTaskServiceEvent[] = [];
    const unsubTasks = app.sessionTasks.subscribe((ev) => taskEvents.push(ev));

    try {
      await app.sessionTasks.runTask(ws.id, 'REV-FAIL');
      await app.sessionTasks.runTask(ws.id, 'REV-PASS');
    } finally {
      unsubTasks();
    }

    const surfacedTaskEvents = taskEvents.filter(
      (ev): ev is Extract<SessionTaskServiceEvent, { kind: 'review_findings_surfaced' }> =>
        ev.kind === 'review_findings_surfaced',
    );
    expect(surfacedTaskEvents).toHaveLength(1);
    expect(surfacedTaskEvents[0]!.workSessionId).toBe(ws.id);
    expect(surfacedTaskEvents[0]!.sessionStatus).toBe('waiting');
    expect(surfacedTaskEvents[0]!.reviewVerdict).toBe('FAIL');
    expect(surfacedTaskEvents[0]!.findingIds).toHaveLength(2);
    expect(surfacedTaskEvents[0]!.summaries.some((s) => s.includes('[P0] F-1'))).toBe(true);
    expect(surfacedTaskEvents[0]!.summaries.some((s) => s.includes('[P1] F-2'))).toBe(true);

    const transcriptMessages = app.store.listMessages(ws.transcriptSessionId);
    const surfacedMsg = transcriptMessages.find(
      (m) => m.role === 'system' && m.content.includes('[Review FAIL Surfaced]'),
    );
    expect(surfacedMsg).toBeDefined();
    expect(surfacedMsg!.content).toContain('REV-FAIL');
    expect(surfacedMsg!.content).toContain('[P0] F-1');
    expect(surfacedMsg!.content).toContain('[P1] F-2');
  });
});

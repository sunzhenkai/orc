import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { HarnessEvent } from 'harnix';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../src/adapters/harnix/bridge.js';
import { LATEST_MIGRATION_VERSION, SqliteStore } from '../src/adapters/storage/sqlite-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { VerificationGateError } from '../src/app/work-session-service.js';
import {
  MAX_ACCEPTANCE_CHECKS_PER_TASK,
  resolveTaskAcceptanceRequirements,
  validateAcceptanceSpec,
} from '../src/domain/acceptance-spec.js';
import {
  evaluateWorkerOutcome,
  extractReviewVerdictAndFindings,
} from '../src/domain/task-outcome-evaluator.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class EventEmittingBridge extends FakeBridge {
  constructor(
    private readonly scripted: (
      req: ExecuteAgentRequest,
      callIndex: number,
    ) => Promise<{
      readonly text: string;
      readonly stopReason?: 'completed' | 'cancelled' | 'error';
      readonly events?: readonly HarnessEvent[];
    }>,
  ) {
    super();
  }

  override async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.scripted(request, idx);
    if (request.onEvent) {
      for (const ev of out.events ?? []) {
        await request.onEvent(ev);
      }
      await request.onEvent({
        type: 'text.delta',
        runId: `run_s376_${idx}`,
        sequence: (out.events?.length ?? 0) + 1,
        timestamp: new Date().toISOString(),
        text: out.text,
      });
    }
    return {
      result: {
        runId: `run_s376_${idx}`,
        sessionId: request.sessionId,
        text: out.text,
        stopReason: out.stopReason ?? 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: {
          turns: 1,
          toolCalls: out.events?.length ?? 0,
          inputTokens: 20,
          outputTokens: 20,
          totalTokens: 40,
        },
      },
      warnings: [],
    };
  }
}

function seedProvidersAndRoles(app: OrcApp): void {
  app.agents.addProvider({
    id: 'primary',
    name: 'Primary',
    kind: 'openai-compatible',
    baseUrl: 'https://primary.example.com/v1',
    apiKey: 'test-key-s376-evidence',
    defaultModel: 'model-v1',
    models: ['model-v1', 'model-v2'],
    enabled: true,
  });
  app.agents.useProvider('primary');
  app.agents.setDefaultHarnessKind('native');
  app.roles.setRoleBinding('fixer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('explorer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('helper', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v1',
  });
  app.roles.setRoleBinding('reviewer', {
    harnessKind: 'native',
    providerId: 'primary',
    model: 'model-v2',
  });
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

describe('S-376 P2 A2: durable review & outcome persistence across shared/separate workers and SQLite restarts', () => {
  it('A2 matrix (shared & separate workers, hot & reopened SQLite): blocks on REV-A FAIL across getTaskOutput, evaluateVerificationGate, advanceWorkflowStep, completeWorkSession, and unlocks after lineage remediation', async () => {
    for (const shareWorker of [true, false]) {
      const dir = await makeTempDir(`orc-s376-a2-share-${shareWorker ? 'yes' : 'no'}-`);
      const dbPath = path.join(dir, 'orc.db');
      let workSessionId = '';

      {
        const bridge = new FakeBridge(async (req) => {
          if (req.input.includes('· REV-A ')) {
            return {
              text: [
                'Verdict: FAIL',
                '',
                '## Findings',
                '- [P1] REV-A detected missing authorization check in delivery scope.',
                '',
                '## Summary',
                'FAIL: 1 P1 blocking finding.',
              ].join('\n'),
              stopReason: 'completed',
            };
          }
          if (req.input.includes('· REV-B ')) {
            return {
              text: ['Verdict: PASS', '', '## Summary', 'PASS: REV-B module clean.'].join('\n'),
              stopReason: 'completed',
            };
          }
          return { text: '## Summary\nDone.', stopReason: 'completed' };
        });

        const app = createOrcApp({ dbPath, homeDir: dir, bridge, env: {} });
        openApps.push(app);
        seedProvidersAndRoles(app);

        const ws = app.workSessions.createWorkSession({
          title: `A2 Matrix (shared=${shareWorker})`,
          goal: 'Verify REV-A FAIL + REV-B PASS across restart',
          cwd: dir,
          preset: 'fix',
          useWorktree: false,
        });
        workSessionId = ws.id;

        const revA = app.sessionTasks.upsertTask('work_session', ws.id, {
          key: 'REV-A',
          title: 'Review module A',
          objective: 'Audit module A',
          roleId: 'reviewer',
          stepId: 'verify',
        });
        const rA = await app.sessionTasks.runTask(ws.id, revA.id, { stickyWorker: true });

        const revB = app.sessionTasks.upsertTask('work_session', ws.id, {
          key: 'REV-B',
          title: 'Review module B',
          objective: 'Audit module B',
          roleId: 'reviewer',
          stepId: 'verify',
        });
        const rB = await app.sessionTasks.runTask(
          ws.id,
          revB.id,
          shareWorker ? { reuseWorkerFromTaskKey: 'REV-A', stickyWorker: true } : {},
        );
        if (shareWorker) {
          expect(rB.task.workerSessionId).toBe(rA.task.workerSessionId);
        } else {
          expect(rB.task.workerSessionId).not.toBe(rA.task.workerSessionId);
        }

        // Hot-state checks
        expect(app.sessionTasks.getTaskOutput(ws.id, 'REV-A').reviewVerdict).toBe('FAIL');
        expect(app.sessionTasks.getTaskOutput(ws.id, 'REV-B').reviewVerdict).toBe('PASS');
        const hotEval = app.workSessions.evaluateVerificationGate(ws.id, {
          targetKind: 'session_complete',
        });
        expect(hotEval.allowed).toBe(false);
        expect(hotEval.blockingKeys).toContain('REV-A');
        expect(hotEval.blockingKeys).not.toContain('REV-B');

        await app.close();
        openApps.pop();
      }

      // Reopen fresh OrcApp against the exact same SQLite file
      {
        const bridge2 = new FakeBridge(async (req) => {
          if (req.input.includes('· FIX-A ')) {
            return { text: '## Summary\nFixed REV-A finding.\n\n## Artifacts\n- 无' };
          }
          return {
            text: ['Verdict: PASS', '', '## Summary', 'PASS: REV-A2 verified FIX-A.'].join('\n'),
          };
        });
        const restarted = createOrcApp({ dbPath, homeDir: dir, bridge: bridge2, env: {} });
        openApps.push(restarted);
        seedProvidersAndRoles(restarted);

        const outA = restarted.sessionTasks.getTaskOutput(workSessionId, 'REV-A');
        const outB = restarted.sessionTasks.getTaskOutput(workSessionId, 'REV-B');
        expect(outA.reviewVerdict).toBe('FAIL');
        expect(outA.blockingFindings?.length ?? 0).toBeGreaterThan(0);
        expect(outB.reviewVerdict).toBe('PASS');

        const evalAfter = restarted.workSessions.evaluateVerificationGate(workSessionId, {
          targetKind: 'session_complete',
        });
        expect(evalAfter.allowed).toBe(false);
        expect(evalAfter.blockingKeys).toContain('REV-A');

        expect(() =>
          restarted.workSessions.advanceWorkflowStep(workSessionId, {
            stepId: 'verify',
            status: 'done',
            summary: 'attempt restart advance',
          }),
        ).toThrow(VerificationGateError);

        expect(() =>
          restarted.workSessions.completeWorkSession(workSessionId, {
            verificationSummary: 'attempt restart complete',
          }),
        ).toThrow(VerificationGateError);

        // Positive resolution: lineage-linked FIX-A -> REV-A2 PASS clears REV-A
        const fixA = restarted.sessionTasks.upsertTask('work_session', workSessionId, {
          key: 'FIX-A',
          title: 'Fix REV-A finding',
          objective: 'Resolve REV-A P1 finding',
          roleId: 'fixer',
          stepId: 'fix',
          dependsOn: ['REV-A'],
        });
        await restarted.sessionTasks.runTask(workSessionId, fixA.id);

        const revA2 = restarted.sessionTasks.upsertTask('work_session', workSessionId, {
          key: 'REV-A2',
          title: 'Re-review module A',
          objective: 'Confirm REV-A finding fixed',
          roleId: 'reviewer',
          stepId: 'verify',
          dependsOn: ['FIX-A'],
        });
        await restarted.sessionTasks.runTask(workSessionId, revA2.id);

        const adv = restarted.workSessions.advanceWorkflowStep(workSessionId, {
          stepId: 'verify',
          status: 'done',
          summary: 'REV-A2 passed',
        });
        expect(adv.updatedStep.status).toBe('done');

        const done = restarted.workSessions.completeWorkSession(workSessionId, {
          verificationSummary: 'All reviews resolved after restart',
        });
        expect(done.status).toBe('done');
      }
    }
  });

  it('A2 durable review persistence: when shared worker transcript history is compacted/pruned before SQLite reopen, REV-A FAIL is STILL recognized and blocks all 4 entrypoints', async () => {
    const dir = await makeTempDir('orc-s376-a2-pruned-');
    const dbPath = path.join(dir, 'orc.db');
    let workSessionId = '';
    let sharedWorkerSessionId = '';

    {
      const bridge = new FakeBridge(async (req) => {
        if (req.input.includes('· REV-A ')) {
          return {
            text: [
              'Verdict: FAIL',
              '',
              '## Findings',
              '- [P1] Persisted review finding in module A.',
              '',
              '## Summary',
              'Completed module A audit.',
            ].join('\n'),
            stopReason: 'completed',
          };
        }
        return {
          text: ['Verdict: PASS', '', '## Summary', 'REV-B module clean.'].join('\n'),
          stopReason: 'completed',
        };
      });

      const app = createOrcApp({ dbPath, homeDir: dir, bridge, env: {} });
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'A2 Durable Review Persistence',
        goal: 'Persisted review FAIL must survive transcript pruning across SQLite restart',
        cwd: dir,
        preset: 'fix',
        useWorktree: false,
      });
      workSessionId = ws.id;

      const revA = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'REV-A',
        title: 'Review module A',
        objective: 'Audit module A',
        roleId: 'reviewer',
        stepId: 'verify',
      });
      const rA = await app.sessionTasks.runTask(ws.id, revA.id, { stickyWorker: true });
      sharedWorkerSessionId = rA.task.workerSessionId!;

      const revB = app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'REV-B',
        title: 'Review module B',
        objective: 'Audit module B',
        roleId: 'reviewer',
        stepId: 'verify',
      });
      const rB = await app.sessionTasks.runTask(ws.id, revB.id, {
        reuseWorkerFromTaskKey: 'REV-A',
        stickyWorker: true,
      });
      expect(rB.task.workerSessionId).toBe(sharedWorkerSessionId);

      await app.close();
      openApps.pop();
    }

    // Delete ALL historical messages on shared worker session to prove zero dependence on transcript slicing
    {
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb.prepare('DELETE FROM messages WHERE session_id = ?').run(sharedWorkerSessionId);
      } finally {
        rawDb.close();
      }
    }

    {
      const restarted = createOrcApp({
        dbPath,
        homeDir: dir,
        bridge: new FakeBridge(async () => ({ text: 'unused' })),
        env: {},
      });
      openApps.push(restarted);

      const outA = restarted.sessionTasks.getTaskOutput(workSessionId, 'REV-A');
      const gateEval = restarted.workSessions.evaluateVerificationGate(workSessionId, {
        targetKind: 'session_complete',
      });
      let advanceBlocked = false;
      try {
        restarted.workSessions.advanceWorkflowStep(workSessionId, {
          stepId: 'verify',
          status: 'done',
          summary: 'attempt advance after transcript loss',
        });
      } catch (err) {
        if (err instanceof VerificationGateError) advanceBlocked = true;
        else throw err;
      }
      let completeBlocked = false;
      try {
        restarted.workSessions.completeWorkSession(workSessionId, {
          verificationSummary: 'attempt complete after transcript loss',
        });
      } catch (err) {
        if (err instanceof VerificationGateError) completeBlocked = true;
        else throw err;
      }

      expect({
        reviewVerdict: outA.reviewVerdict,
        hasBlockingFindings: (outA.blockingFindings?.length ?? 0) > 0,
        gateAllowed: gateEval.allowed,
        gateBlocksRevA: gateEval.blockingKeys.includes('REV-A'),
        advanceBlocked,
        completeBlocked,
      }).toEqual({
        reviewVerdict: 'FAIL',
        hasBlockingFindings: true,
        gateAllowed: false,
        gateBlocksRevA: true,
        advanceBlocked: true,
        completeBlocked: true,
      });
    }
  });

  it('A2 durable task outcome metadata: blocked task errorCategory and missingItems survive SQLite restart in getTaskOutput', async () => {
    const dir = await makeTempDir('orc-s376-a2-outcome-meta-');
    const dbPath = path.join(dir, 'orc.db');
    let workSessionId = '';

    {
      const bridge = new FakeBridge(async () => ({
        text: '正在执行验收检查，稍后汇报最终结论...',
        stopReason: 'completed',
      }));
      const app = createOrcApp({ dbPath, homeDir: dir, bridge, env: {} });
      openApps.push(app);
      seedProvidersAndRoles(app);

      const ws = app.workSessions.createWorkSession({
        title: 'A2 Outcome Metadata Persistence',
        goal: 'Persist errorCategory and missingItems across restart',
        cwd: dir,
        preset: 'fix',
        useWorktree: false,
      });
      workSessionId = ws.id;

      app.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'BLK-1',
        title: 'Run audit',
        objective: 'Run verification audit and report conclusion',
        roleId: 'helper',
      });
      const res = await app.sessionTasks.runTask(ws.id, 'BLK-1');
      expect(res.task.status).toBe('blocked');

      await app.close();
      openApps.pop();
    }

    {
      const restarted = createOrcApp({
        dbPath,
        homeDir: dir,
        bridge: new FakeBridge(async () => ({ text: 'unused' })),
        env: {},
      });
      openApps.push(restarted);

      const restartedOut = restarted.sessionTasks.getTaskOutput(workSessionId, 'BLK-1');
      expect(restartedOut.status).toBe('blocked');
      expect(restartedOut.errorCategory).toBe('premature_progress');
      expect(restartedOut.missingItems).toContain('terminal_verification_result');
    }
  });
});

describe('S-376 P2 A4: managed fixer acceptance evidence enforcement & check-only recovery', () => {
  it('A4 positive control: managed fixer with explicit typecheck/test acceptance succeeds with real exit-0 tool executions; read-only explorer Q&A succeeds without checks', async () => {
    const dir = await makeTempDir('orc-s376-a4-ctrl-');
    const bridge = new EventEmittingBridge(async (req, idx) => {
      if (req.input.includes('· A4-WITH-TOOLS ')) {
        const now = new Date().toISOString();
        return {
          text: '## Summary\nImplemented fix; pnpm typecheck and vitest both exited 0.\n\n## Artifacts\n- src/demo.ts',
          stopReason: 'completed',
          events: [
            {
              type: 'tool.started',
              runId: `run_s376_${idx}`,
              sequence: 1,
              timestamp: now,
              toolCallId: 'tc_typecheck',
              toolName: 'run_command',
              title: 'pnpm typecheck',
              input: { command: 'pnpm typecheck' },
            },
            {
              type: 'tool.completed',
              runId: `run_s376_${idx}`,
              sequence: 2,
              timestamp: now,
              toolCallId: 'tc_typecheck',
              toolName: 'run_command',
              isError: false,
              content: 'exit code 0',
            },
            {
              type: 'tool.started',
              runId: `run_s376_${idx}`,
              sequence: 3,
              timestamp: now,
              toolCallId: 'tc_vitest',
              toolName: 'run_command',
              title: 'pnpm exec vitest run tests/demo.test.ts',
              input: { command: 'pnpm exec vitest run tests/demo.test.ts' },
            },
            {
              type: 'tool.completed',
              runId: `run_s376_${idx}`,
              sequence: 4,
              timestamp: now,
              toolCallId: 'tc_vitest',
              toolName: 'run_command',
              isError: false,
              content: '1 passed (1)\nexit code 0',
            },
          ],
        };
      }
      return {
        text: '## Summary\nRead-only architecture explanation complete.\n\n## Artifacts\n- 无',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A4 Positive Control',
      goal: 'Allow fixer with real passing check executions and allow read-only explorer Q&A',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'A4-WITH-TOOLS',
      title: 'Fix bug with real verification',
      objective: 'Fix src/demo.ts and run typecheck + unit tests',
      acceptance: '运行 pnpm typecheck 与 pnpm exec vitest run tests/demo.test.ts 全部通过（exit code 0）',
      roleId: 'fixer',
      stepId: 'fix',
    });
    const fixRes = await app.sessionTasks.runTask(ws.id, 'A4-WITH-TOOLS');
    expect(fixRes.task.status).toBe('done');

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'A4-READONLY-QA',
      title: 'Inspect verification flow',
      objective: 'Explain how verification gate checks tasks (read-only)',
      roleId: 'explorer',
    });
    const qaRes = await app.sessionTasks.runTask(ws.id, 'A4-READONLY-QA');
    expect(qaRes.task.status).toBe('done');
  });

  it('A4 text-only fake pass: managed fixer with explicit typecheck/test acceptance is blocked (never done) when FakeBridge only replies "已通过" with zero tool calls', async () => {
    const dir = await makeTempDir('orc-s376-a4-repro-');
    const bridge = new FakeBridge(async () => ({
      text: [
        '## Summary',
        '已通过，pnpm typecheck 与全部测试均已通过。',
        '',
        '## Artifacts',
        '- src/domain/verification-gate.ts',
      ].join('\n'),
      stopReason: 'completed',
    }));

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A4 Text-Only Fake Pass',
      goal: 'Reject text-only "已通过" reply when fixer task acceptance requires typecheck and tests',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });

    const t = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'A4-NO-TOOLS',
      title: 'Implement verification fix and run checks',
      objective: 'Update verification-gate.ts and verify with typecheck and regression tests',
      acceptance: '必须执行 pnpm typecheck 与 pnpm exec vitest run tests/s199-phase5-q2-verify-gate.test.ts 且全部通过',
      roleId: 'fixer',
      stepId: 'fix',
    });

    const res = await app.sessionTasks.runTask(ws.id, t.id);
    const persisted = app.store.getSessionTaskById(t.id)!;
    expect(persisted.status).toBe('blocked');
    expect(res.outcomeDecision?.errorCategory).toBe('missing_verification_evidence');
    expect(res.outcomeDecision?.missingItems).toEqual(
      expect.arrayContaining(['acceptance:typecheck', 'acceptance:test']),
    );
    expect(app.sessionTasks.getCapturedTaskHandoff(t.id)).toBeUndefined();
  });

  it('A4 StandardCheckExecutor matrix & check-only recovery: handles pass, non-zero fail, timeout, disabled, unsupported text, foreign/stale evidence, and recovers via checksOnly without re-running fixer writes', async () => {
    const dir = await makeTempDir('orc-s376-a4-matrix-');
    await fsp.writeFile(path.join(dir, 'demo.js'), 'export const x = 1;\n', 'utf8');

    let runnerMode: 'pass' | 'nonzero' | 'timeout' = 'pass';
    let checkExecCount = 0;
    let bridgeCalls = 0;

    const bridge = new FakeBridge(async () => {
      bridgeCalls += 1;
      return {
        text: '## Summary\nApplied edit to demo.js.\n\n## Artifacts\n- demo.js',
        stopReason: 'completed',
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_STANDARD_CHECK: '1' },
      standardCheckProcessRunner: async () => {
        checkExecCount += 1;
        if (runnerMode === 'nonzero') {
          return { exitCode: 1, stdout: '', stderr: 'SyntaxError: unexpected token', timedOut: false, durationMs: 12 };
        }
        if (runnerMode === 'timeout') {
          return { exitCode: null, stdout: '', stderr: 'timed out', timedOut: true, durationMs: 180000 };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 8 };
      },
    });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'A4 Standard Check Matrix',
      goal: 'Exercise structured acceptanceSpec checks and check-only recovery',
      cwd: dir,
      preset: 'fix',
      permissionMode: 'auto',
      useWorktree: false,
    });

    // 1) Passing bound check -> done + persisted standard_check row in SQLite
    runnerMode = 'pass';
    const tPass = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'A4-PASS',
      title: 'Edit demo.js and check syntax',
      objective: 'Modify demo.js',
      roleId: 'fixer',
      stepId: 'fix',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        checks: [{ id: 'syntax', templateId: 'node_check_syntax', args: ['demo.js'] }],
      },
    });
    const rPass = await app.sessionTasks.runTask(ws.id, tPass.id);
    expect(rPass.task.status).toBe('done');
    const persistedChecks = app.store.listTaskAcceptanceResults({
      taskId: tPass.id,
      resultKind: 'standard_check',
    });
    expect(persistedChecks).toHaveLength(1);
    expect(persistedChecks[0]?.status).toBe('passed');
    expect(persistedChecks[0]?.checkId).toBe('syntax');
    expect(checkExecCount).toBe(1);

    // 2) Non-zero exit -> failed (acceptance_check_failed)
    runnerMode = 'nonzero';
    const tFail = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'A4-NONZERO',
      title: 'Check fails with exit 1',
      objective: 'Modify demo.js',
      roleId: 'fixer',
      stepId: 'fix',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        checks: [{ id: 'syntax', templateId: 'node_check_syntax', args: ['demo.js'] }],
      },
    });
    await expect(app.sessionTasks.runTask(ws.id, tFail.id)).rejects.toThrow(
      /acceptance_check_failed/,
    );
    expect(app.store.getSessionTaskById(tFail.id)?.status).toBe('failed');

    // 3) Timeout -> failed (acceptance_check_failed)
    runnerMode = 'timeout';
    const tTimeout = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'A4-TIMEOUT',
      title: 'Check times out',
      objective: 'Modify demo.js',
      roleId: 'fixer',
      stepId: 'fix',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        checks: [{ id: 'syntax', templateId: 'node_check_syntax', args: ['demo.js'] }],
      },
    });
    await expect(app.sessionTasks.runTask(ws.id, tTimeout.id)).rejects.toThrow(
      /acceptance_check_failed/,
    );
    expect(app.store.getSessionTaskById(tTimeout.id)?.status).toBe('failed');

    // 4) Disabled standard check -> blocked (missing_verification_evidence), NEVER done!
    const appDisabled = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_STANDARD_CHECK: '0' },
    });
    openApps.push(appDisabled);
    seedProvidersAndRoles(appDisabled);
    const wsDis = appDisabled.workSessions.createWorkSession({
      title: 'A4 Disabled Check',
      goal: 'Block when standard check executor is disabled',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });
    const tDis = appDisabled.sessionTasks.upsertTask('work_session', wsDis.id, {
      key: 'A4-DISABLED',
      title: 'Requires check while disabled',
      objective: 'Modify demo.js',
      roleId: 'fixer',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        checks: [{ id: 'syntax', templateId: 'node_check_syntax', args: ['demo.js'] }],
      },
    });
    const rDis = await appDisabled.sessionTasks.runTask(wsDis.id, tDis.id);
    expect(rDis.task.status).toBe('blocked');
    expect(rDis.outcomeDecision?.errorCategory).toBe('missing_verification_evidence');

    // 4b) Denied by permission policy (ask mode without interactive approver) -> blocked, NEVER done!
    const wsAsk = app.workSessions.createWorkSession({
      title: 'A4 Denied Check',
      goal: 'Block when standard check is denied by permission policy',
      cwd: dir,
      preset: 'fix',
      permissionMode: 'ask',
      useWorktree: false,
    });
    const tDenied = app.sessionTasks.upsertTask('work_session', wsAsk.id, {
      key: 'A4-DENIED',
      title: 'Requires check while ask-mode denied',
      objective: 'Modify demo.js',
      roleId: 'fixer',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        checks: [{ id: 'syntax', templateId: 'node_check_syntax', args: ['demo.js'] }],
      },
    });
    const rDenied = await app.sessionTasks.runTask(wsAsk.id, tDenied.id);
    expect(rDenied.task.status).toBe('blocked');
    expect(rDenied.outcomeDecision?.errorCategory).toBe('missing_verification_evidence');

    // 5) Check-only recovery (`retryTask(..., { checksOnly: true })`) fixes a failed/blocked task WITHOUT invoking fixer LLM again!
    const callsBeforeRecovery = bridgeCalls;
    runnerMode = 'pass';
    const recovered = await app.sessionTasks.retryTask(ws.id, tFail.id, { checksOnly: true });
    expect(recovered.task.status).toBe('done');
    expect(bridgeCalls).toBe(callsBeforeRecovery); // ZERO extra fixer LLM/write calls!

    // 6) Pure evaluator checks: unsupported text requirement -> missing_check_spec; foreign task / stale snapshot / missing 1 of 2 checks -> blocked
    const unsupportedDec = evaluateWorkerOutcome({
      taskKey: 'A4-UNSUP',
      roleId: 'fixer',
      taskObjective: 'Implement page',
      taskAcceptance: '通过 playwright e2e 压测报告',
      replyText: '## Summary\n已通过。',
      stopReason: 'completed',
    });
    expect(unsupportedDec.outcome).toBe('blocked');
    expect(unsupportedDec.errorCategory).toBe('missing_check_spec');

    // P1-5: non-check/cleanup mentions of unsupported tools & negated test clauses MUST NOT falsely block
    for (const benignAcceptance of [
      '清理废弃的 cypress 配置说明',
      '移除旧的 playwright 文档',
      '更新 cypress 说明文档，无需运行 playwright',
      'clean up deprecated cypress config docs',
      '无需补充单元测试',
      '不要求回归测试通过',
      '无须运行 pnpm build',
      'no unit tests required; skip eslint',
      'do not run pytest',
      '无需人工点击验证',
    ]) {
      const reqs = resolveTaskAcceptanceRequirements({
        task: {
          title: 'Doc/cleanup task',
          objective: 'Update docs or cleanup config',
          acceptance: benignAcceptance,
          roleId: 'fixer',
        },
        replyText: '## Summary\n已更新 12/12 passed。',
      });
      expect(reqs.missingCheckSpecReason, `unexpected missingCheckSpecReason for: ${benignAcceptance}`).toBeUndefined();
      expect(reqs.unprovableTextRequirements, `unexpected unprovable for: ${benignAcceptance}`).toEqual([]);
      expect(reqs.textCheckRequirements, `unexpected textCheckRequirements for: ${benignAcceptance}`).toEqual([]);
      expect(reqs.hasMachineCheckRequirement, `expected false for: ${benignAcceptance}`).toBe(false);

      const dec = evaluateWorkerOutcome({
        taskKey: 'P1-5-BENIGN',
        roleId: 'fixer',
        taskObjective: 'Update docs',
        taskAcceptance: benignAcceptance,
        replyText: '## Summary\n已完成。\n\n## Artifacts\n- README.md',
        stopReason: 'completed',
      });
      expect(dec.outcome, `expected done for: ${benignAcceptance}`).toBe('done');
    }

    // Mixed clauses: keep positive checks while ignoring negated/cleanup clauses
    const mixedTypecheck = resolveTaskAcceptanceRequirements({
      task: {
        title: 'Refactor',
        objective: 'Update code',
        acceptance: 'pnpm typecheck 通过，无需补充单元测试',
        roleId: 'fixer',
      },
    });
    expect(mixedTypecheck.textCheckRequirements.map((r) => r.family)).toEqual(['typecheck']);

    const reversalTest = resolveTaskAcceptanceRequirements({
      task: {
        title: 'Fix',
        objective: 'Update code',
        acceptance: '无需补充单元测试，但必须运行 vitest',
        roleId: 'fixer',
      },
    });
    expect(reversalTest.textCheckRequirements.map((r) => r.family)).toEqual(['test']);

    // Guard against false negation from "no test failures" / "避免回归测试失败"
    const noTestFailures = resolveTaskAcceptanceRequirements({
      task: {
        title: 'Fix',
        objective: 'Update code',
        acceptance: 'no test failures in vitest',
        roleId: 'fixer',
      },
    });
    expect(noTestFailures.textCheckRequirements.map((r) => r.family)).toEqual(['test']);

    const avoidRegression = resolveTaskAcceptanceRequirements({
      task: {
        title: 'Fix',
        objective: 'Update code',
        acceptance: '避免回归测试失败',
        roleId: 'fixer',
      },
    });
    expect(avoidRegression.textCheckRequirements.map((r) => r.family)).toEqual(['test']);

    // Mixed unsupported: cleanup mention ignored, genuine later check still blocked
    const mixedUnsup = resolveTaskAcceptanceRequirements({
      task: {
        title: 'Migrate',
        objective: 'Migrate e2e',
        acceptance: '清理废弃的 cypress 配置说明，并运行 playwright 测试',
        roleId: 'fixer',
      },
    });
    expect(mixedUnsup.missingCheckSpecReason).toContain('unsupported_check_requirement:playwright');

    // Transition after cleanup into execution MUST still be flagged
    const cleanupThenRun = resolveTaskAcceptanceRequirements({
      task: {
        title: 'Migrate',
        objective: 'Run e2e after cleanup',
        acceptance: '清理旧配置后执行 cypress e2e',
        roleId: 'fixer',
      },
    });
    expect(cleanupThenRun.missingCheckSpecReason).toContain('unsupported_check_requirement:cypress');

    const staleSnapDec = evaluateWorkerOutcome({
      taskKey: 'A4-STALE-SNAP',
      roleId: 'fixer',
      taskObjective: 'Implement fix',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        checks: [
          { id: 'c1', templateId: 'tsc_noemit' },
          { id: 'c2', templateId: 'vitest_run' },
        ],
      },
      replyText: '## Summary\nDone.',
      verifiedStandardCheckResults: [
        { checkId: 'c1', status: 'passed', executed: true, exitCode: 0, timedOut: false, snapshotMatch: false, taskIdMatch: true },
        // c2 missing!
      ],
    });
    expect(staleSnapDec.outcome).toBe('blocked');
    expect(staleSnapDec.errorCategory).toBe('missing_verification_evidence');
    expect(staleSnapDec.missingItems?.some((m) => m.includes('snapshot_mismatch'))).toBe(true);
    expect(staleSnapDec.missingItems).toContain('c2');

    const foreignTaskDec = evaluateWorkerOutcome({
      taskKey: 'A4-FOREIGN',
      roleId: 'fixer',
      taskObjective: 'Implement fix',
      acceptanceSpec: {
        version: 1,
        kind: 'implementation',
        checks: [{ id: 'c1', templateId: 'tsc_noemit' }],
      },
      replyText: '## Summary\nDone.',
      verifiedStandardCheckResults: [
        { checkId: 'c1', status: 'passed', executed: true, exitCode: 0, timedOut: false, snapshotMatch: true, taskIdMatch: false },
      ],
    });
    expect(foreignTaskDec.outcome).toBe('blocked');
    expect(foreignTaskDec.missingItems?.some((m) => m.includes('task_mismatch'))).toBe(true);
  });
});

describe('S-376 P2 S2 / F2 / S7 / F4: review parser hardening & permission denial correlation', () => {
  it('S2 & F2: handles parenthetical verdicts, backticks, 2nd-col severity tables, ignores nested 位置/根因 sub-bullets & fenced examples, and fails closed on conflicting verdicts', () => {
    // 1) Parenthetical ASCII/CJK verdicts + backticks
    expect(extractReviewVerdictAndFindings('Verdict: PASS(all green)').reviewVerdict).toBe('PASS');
    expect(extractReviewVerdictAndFindings('**评审结论：通过（零阻塞项）**').reviewVerdict).toBe('PASS');
    expect(extractReviewVerdictAndFindings('评审结论：`FAIL`（2 项 P1）').reviewVerdict).toBe('FAIL');

    // 2) Nested sub-bullets (位置 / 根因 / 修复建议) MUST NOT be double-counted!
    const nestedReport = [
      '评审结论：不通过（1 项 P1）',
      '',
      '## 问题清单',
      '- [P1] 缺少工作区快照内容校验',
      '  - 位置：src/app/work-session-service.ts:190',
      '  - 根因：仅哈希 git status 与 diff HEAD',
      '  - 修复建议：改用 ls-files -z 内容摘要',
      '',
      '```markdown',
      'Verdict: PASS',
      '- [P0] 示例代码块中的假发现不应计入',
      '```',
    ].join('\n');
    const parsedNested = extractReviewVerdictAndFindings(nestedReport);
    expect(parsedNested.reviewVerdict).toBe('FAIL');
    expect(parsedNested.verdictConflict).toBeUndefined();
    expect(parsedNested.blockingFindings).toHaveLength(1);
    expect(parsedNested.blockingFindings[0]).toContain('缺少工作区快照内容校验');

    // 3) 2nd-column severity table with backticks
    const tableReport = [
      'Verdict: `FAIL`',
      '| ID | 严重级别 | 文件 | 说明 |',
      '| --- | --- | --- | --- |',
      '| F-1 | `P1` | src/a.ts | 第一项阻塞 |',
      '| F-2 | **P0** | src/b.ts | 第二项阻断 |',
    ].join('\n');
    const parsedTable = extractReviewVerdictAndFindings(tableReport);
    expect(parsedTable.reviewVerdict).toBe('FAIL');
    expect(parsedTable.blockingFindings).toHaveLength(2);

    // 4) Conflicting top-level PASS + FAIL verdicts -> fails closed with verdictConflict=true
    const conflictReport = [
      'Verdict: PASS',
      'Some mixed narrative.',
      '评审结论：不通过',
    ].join('\n');
    const parsedConflict = extractReviewVerdictAndFindings(conflictReport);
    expect(parsedConflict.reviewVerdict).toBe('FAIL');
    expect(parsedConflict.verdictConflict).toBe(true);
    expect(parsedConflict.blockingFindings.some((f) => f.includes('Conflicting review verdicts'))).toBe(
      true,
    );
  });

  it('S7 & F4: correlates permission.requested -> permission.resolved denial without onAsk/tool.started and deduplicates floating_ref_push_forbidden to exact count 1', async () => {
    const dir = await makeTempDir('orc-s376-s7-f4-');
    const bridge = new EventEmittingBridge(async (req, idx) => {
      const now = new Date().toISOString();
      if (req.input.includes('· S7-JSON ')) {
        return {
          text: '## Summary\nRan lint.',
          events: [
            {
              type: 'tool.started',
              runId: `r_${idx}`,
              sequence: 1,
              timestamp: now,
              toolCallId: 'c_json',
              toolName: 'run_shell',
              input: { command: 'pnpm lint' },
            },
            {
              type: 'tool.completed',
              runId: `r_${idx}`,
              sequence: 2,
              timestamp: now,
              toolCallId: 'c_json',
              toolName: 'run_shell',
              isError: false,
              content: JSON.stringify({ exit_code: 1, status: 'failed', stderr: 'lint err' }),
            },
          ],
        };
      }
      // F4: NO onAskPermission, NO tool.started — ONLY permission.requested -> permission.resolved (emitted twice!)
      return {
        text: 'Blocked by policy.',
        events: [
          {
            type: 'permission.requested',
            runId: `r_${idx}`,
            sequence: 1,
            timestamp: now,
            request: {
              requestId: 'req-f4-1',
              toolName: 'run_shell',
              toolKind: 'execute',
              title: 'run_shell',
              input: { command: 'git push origin main' },
            },
          },
          {
            type: 'permission.resolved',
            runId: `r_${idx}`,
            sequence: 2,
            timestamp: now,
            requestId: 'req-f4-1',
            decision: {
              outcome: 'deny',
              reason: 'git_push_scope_violation:floating_ref_push_forbidden',
            },
          },
          {
            type: 'permission.resolved',
            runId: `r_${idx}`,
            sequence: 3,
            timestamp: now,
            requestId: 'req-f4-1',
            decision: {
              outcome: 'deny',
              reason: 'git_push_scope_violation:floating_ref_push_forbidden',
            },
          },
        ],
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge, env: {} });
    openApps.push(app);
    seedProvidersAndRoles(app);

    const ws = app.workSessions.createWorkSession({
      title: 'S7 & F4 Permission Correlation',
      goal: 'Verify JSON exit failure and exact-once floating_ref_push_forbidden dedup',
      cwd: dir,
      preset: 'fix',
      useWorktree: false,
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'S7-JSON',
      title: 'Lint with JSON exit_code',
      objective: 'Run pnpm lint',
      acceptance: 'pnpm lint',
      roleId: 'fixer',
    });
    const s7Outcome = await app.sessionTasks.runTask(ws.id, 'S7-JSON');
    expect(s7Outcome.task.status).toBe('blocked');
    expect(s7Outcome.task.error).toMatch(/missing_verification_evidence/);

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'F4-DENY',
      title: 'Policy auto-deny floating push',
      objective: 'Push to origin',
      roleId: 'fixer',
    });
    await expect(app.sessionTasks.runTask(ws.id, 'F4-DENY')).rejects.toThrow(/permission_denied/);

    const failed = app.store.getSessionTaskByKey('work_session', ws.id, 'F4-DENY')!;
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('git push origin main');
    // S7: exact string `floating_ref_push_forbidden` MUST appear EXACTLY 1 time!
    const exactOccurrences = (failed.error ?? '').split('floating_ref_push_forbidden').length - 1;
    expect(exactOccurrences).toBe(1);
  });
});

describe('S-376 P2 SQLite v23 migration, CAS, idempotency, non-cascade deletion & AcceptanceSpec validation', () => {
  it('verifies v23 schema, idempotent vs conflicting result writes, row_version CAS, non-cascade finding preservation, legacy v22 upgrade, and AcceptanceSpec bounds', async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(23);

    // 1) AcceptanceSpec validation bounds (<=16 checks, unique IDs, valid templates, safe paths, enforced missing_check_spec)
    const tooManyChecks = Array.from({ length: MAX_ACCEPTANCE_CHECKS_PER_TASK + 1 }, (_, i) => ({
      id: `chk-${i}`,
      templateId: 'tsc_noemit' as const,
    }));
    expect(
      validateAcceptanceSpec({ version: 1, kind: 'implementation', checks: tooManyChecks }).ok,
    ).toBe(false);
    expect(
      validateAcceptanceSpec({
        version: 1,
        kind: 'implementation',
        checks: [
          { id: 'dup', templateId: 'tsc_noemit' },
          { id: 'dup', templateId: 'vitest_run' },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateAcceptanceSpec({
        version: 1,
        kind: 'implementation',
        checks: [{ id: 'bad', templateId: 'bash_exec' }],
      }).ok,
    ).toBe(false);
    expect(
      validateAcceptanceSpec({
        version: 1,
        kind: 'implementation',
        checks: [{ id: 'esc', templateId: 'vitest_run', args: ['../outside.test.ts'] }],
      }).ok,
    ).toBe(false);
    expect(
      validateAcceptanceSpec({
        version: 1,
        kind: 'implementation',
        enforced: true,
        checks: [],
      }),
    ).toMatchObject({ ok: false, code: 'missing_check_spec' });

    // 2) Store-level idempotency, conflict rejection, row_version CAS, and non-cascade finding retention
    const dir = await makeTempDir('orc-s376-v22-db-');
    const dbPath = path.join(dir, 'v22.db');
    const store = new SqliteStore(dbPath);
    try {
      const first = store.upsertTaskAcceptanceResult({
        taskId: 'tsk_demo',
        attempt: 1,
        resultKind: 'worker_outcome',
        workSessionId: 'wses_demo',
        status: 'done',
        verdict: 'PASS',
        workspaceSnapshot: 'snap_1',
      });
      expect(first.idempotentHit).toBe(false);

      // Identical duplicate -> idempotent hit
      const dup = store.upsertTaskAcceptanceResult({
        taskId: 'tsk_demo',
        attempt: 1,
        resultKind: 'worker_outcome',
        workSessionId: 'wses_demo',
        status: 'done',
        verdict: 'PASS',
        workspaceSnapshot: 'snap_1',
      });
      expect(dup.idempotentHit).toBe(true);

      // Conflicting write for same (task, attempt, kind, check) -> rejected!
      expect(() =>
        store.upsertTaskAcceptanceResult({
          taskId: 'tsk_demo',
          attempt: 1,
          resultKind: 'worker_outcome',
          workSessionId: 'wses_demo',
          status: 'failed',
          verdict: 'FAIL',
          workspaceSnapshot: 'snap_1',
        }),
      ).toThrow(/ACCEPTANCE_RESULT_CONFLICT/);

      // Review finding optimistic locking (row_version CAS) + non-cascade survival when source task deleted
      const domain = store.listDomains()[0]!;
      const task = store.createSessionTask({
        scopeType: 'work_session',
        scopeId: 'wses_demo',
        key: 'REV-DEL',
        title: 'Temp review task',
        objective: 'Review',
        roleId: 'reviewer',
      });
      expect(domain.id).toBeTruthy();

      const f1 = store.upsertReviewFinding({
        workSessionId: 'wses_demo',
        findingId: `${task.id}:1:F-1`,
        sourceTaskId: task.id,
        sourceAttempt: 1,
        localId: 'F-1',
        severity: 'P1',
        summary: 'Must survive source task deletion',
      });
      expect(f1.record.rowVersion).toBe(1);

      const f1Updated = store.updateReviewFindingCas({
        workSessionId: 'wses_demo',
        findingId: f1.record.findingId,
        expectedRowVersion: 1,
        status: 'fixed_pending_review',
        remediationTaskId: 'tsk_fix_1',
      });
      expect(f1Updated.rowVersion).toBe(2);
      expect(f1Updated.status).toBe('fixed_pending_review');

      // Stale row_version -> rejected!
      expect(() =>
        store.updateReviewFindingCas({
          workSessionId: 'wses_demo',
          findingId: f1.record.findingId,
          expectedRowVersion: 1,
          status: 'verified',
        }),
      ).toThrow(/REVIEW_FINDING_VERSION_CONFLICT/);

      // Deleting source task row MUST NOT cascade-delete review_findings!
      store.deleteSessionTask(task.id);
      const surviving = store.listReviewFindings('wses_demo');
      expect(surviving).toHaveLength(1);
      expect(surviving[0]?.findingId).toBe(f1.record.findingId);
    } finally {
      store.close();
    }

    // 3) Legacy pre-v23 upgrade compatibility: simulate v22 DB (drop v23 tables & schema_migrations=23), reopen via createOrcApp
    const legacyDbPath = path.join(dir, 'legacy-v22.db');
    {
      const seedApp = createOrcApp({
        dbPath: legacyDbPath,
        homeDir: dir,
        bridge: new FakeBridge(async () => ({ text: 'ok' })),
        env: {},
      });
      seedProvidersAndRoles(seedApp);
      const ws = seedApp.workSessions.createWorkSession({
        title: 'Legacy v22 Session',
        goal: 'Test v22 -> v23 upgrade',
        cwd: dir,
        useWorktree: false,
      });
      seedApp.sessionTasks.upsertTask('work_session', ws.id, {
        key: 'LEGACY-1',
        title: 'Pre-v23 task',
        objective: 'Legacy work',
        roleId: 'fixer',
      });
      await seedApp.close();
    }
    // Roll back v23 metadata to simulate a v22 database on disk
    {
      const raw = new DatabaseSync(legacyDbPath);
      try {
        raw.exec('DROP TABLE IF EXISTS task_acceptance_results; DROP TABLE IF EXISTS review_findings;');
        raw.prepare('DELETE FROM schema_migrations WHERE version >= 23').run();
      } finally {
        raw.close();
      }
    }
    // Reopen -> cleanly applies v23 migration and preserves legacy task!
    {
      const upgraded = createOrcApp({
        dbPath: legacyDbPath,
        homeDir: dir,
        bridge: new FakeBridge(async () => ({ text: 'ok' })),
        env: {},
      });
      openApps.push(upgraded);
      const sessions = upgraded.workSessions.listWorkSessions();
      expect(sessions).toHaveLength(1);
      const legacyTask = upgraded.store.getSessionTaskByKey(
        'work_session',
        sessions[0]!.id,
        'LEGACY-1',
      );
      expect(legacyTask?.title).toBe('Pre-v23 task');
      expect(upgraded.store.listTaskAcceptanceResults({ taskId: legacyTask!.id })).toEqual([]);
    }
  });
});

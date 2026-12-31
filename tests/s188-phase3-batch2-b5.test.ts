import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  PartialRerunSideEffectBlockedError,
  TaskRetryExhaustedError,
} from '../src/app/session-task-service.js';
import {
  planPartialRerun,
  StandardCheckExecutor,
  type StandardCheckProcessInput,
} from '../src/app/standard-check-executor.js';
import { resolvePartialRerunEnabled } from '../src/domain/efficiency-flags.js';
import {
  detectExternalSideEffect,
  extractStructuredFailureEvidence,
  formatFailureEvidenceForBrief,
  formatStandardCheckFailureDetail,
} from '../src/domain/tool-error-summary.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProviders(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s188-b5',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-188 Phase 3 Batch 2 B5: structured failure evidence & targeted partial rerun', () => {
  it('extracts failing cases, stack trace, related diff hint, targeted repro command, and log ref across runners', () => {
    const wsRoot = '/tmp/demo-repo';
    const vitestLog = [
      '\x1b[31m❯ tests/math.test.ts (2 tests | 1 failed) 18ms\x1b[0m',
      '  ✓ adds positive numbers 2ms',
      '  × adds negative numbers 15ms',
      'FAIL  tests/math.test.ts > math suite > adds negative numbers',
      'AssertionError: expected -1 to be -2 // Object.is equality',
      ` ❯ ${wsRoot}/tests/math.test.ts:14:22`,
      `    at add (${wsRoot}/src/math.ts:4:10)`,
      '    at node:internal/process/task_queues:95:5',
      'Log saved to /tmp/demo-repo/.tmp/vitest-fail.log',
    ].join('\n');

    const ev = extractStructuredFailureEvidence(vitestLog, {
      command: 'vitest run tests/math.test.ts tests/auth.test.ts',
      workspaceRoot: wsRoot,
      diffFiles: ['src/math.ts', 'src/utils/number.ts'],
      logRefId: 'S-188:CHK_MATH:attempt-1',
    });

    expect(ev.parsed).toBe(true);
    expect(ev.framework).toBe('vitest');
    expect(ev.failingFiles).toEqual(['tests/math.test.ts']);
    expect(ev.failingCases).toHaveLength(1);
    expect(ev.failingCases[0]).toMatchObject({
      file: 'tests/math.test.ts',
      testName: 'math suite > adds negative numbers',
      line: 14,
      column: 22,
    });
    expect(ev.keyStackTrace.some((l) => l.includes('AssertionError: expected -1 to be -2'))).toBe(
      true,
    );
    expect(ev.keyStackTrace.some((l) => l.includes('src/math.ts:4:10'))).toBe(true);
    expect(ev.keyStackTrace.some((l) => l.includes('node:internal'))).toBe(false);
    expect(ev.relatedDiffHint).toContain('src/math.ts');
    expect(ev.relatedDiffHint).toContain('src/utils/number.ts');
    expect(ev.targetedReproCommand).toBe(
      'vitest run tests/math.test.ts -t "adds negative numbers"',
    );
    expect(ev.logRef.refId).toBe('S-188:CHK_MATH:attempt-1');
    expect(ev.logRef.logPath).toBe('/tmp/demo-repo/.tmp/vitest-fail.log');
    expect(ev.logRef.totalLines).toBe(9);
    expect(ev.logRef.excerpt).toContain('AssertionError');
    expect(ev.hasExternalSideEffect).toBe(false);

    const briefBlock = formatFailureEvidenceForBrief(ev);
    expect(briefBlock).toContain('tests/math.test.ts:14:22');
    expect(briefBlock).toContain('Targeted Repro Command');
    expect(briefBlock).toContain('S-188:CHK_MATH:attempt-1');

    // Go test extraction
    const goLog = [
      '--- FAIL: TestCalculateFee/negative_amount (0.00s)',
      '    fee_test.go:42: expected error, got nil',
      'FAIL',
      'FAIL\t./internal/fee\t0.112s',
    ].join('\n');
    const goEv = extractStructuredFailureEvidence(goLog, { command: 'go test ./...' });
    expect(goEv.parsed).toBe(true);
    expect(goEv.framework).toBe('go_test');
    expect(goEv.failingCases[0]).toMatchObject({
      file: 'fee_test.go',
      testName: 'TestCalculateFee/negative_amount',
      line: 42,
    });
    expect(goEv.targetedReproCommand).toBe(
      'go test -count=1 -run TestCalculateFee/negative_amount ./internal/fee',
    );

    // TypeScript tsc extraction
    const tscLog =
      "src/app/billing.ts(42,15): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.";
    const tscEv = extractStructuredFailureEvidence(tscLog, { command: 'tsc --noEmit' });
    expect(tscEv.parsed).toBe(true);
    expect(tscEv.framework).toBe('tsc');
    expect(tscEv.failingFiles).toEqual(['src/app/billing.ts']);
    expect(tscEv.targetedReproCommand).toBe('tsc --noEmit');

    // ESLint extraction
    const eslintLog = [
      `${wsRoot}/src/app/billing.ts`,
      '  12:5  error  Unexpected any  @typescript-eslint/no-explicit-any',
    ].join('\n');
    const eslintEv = extractStructuredFailureEvidence(eslintLog, {
      command: 'eslint --no-cache src/app/billing.ts',
      workspaceRoot: wsRoot,
    });
    expect(eslintEv.parsed).toBe(true);
    expect(eslintEv.framework).toBe('eslint');
    expect(eslintEv.failingFiles).toEqual(['src/app/billing.ts']);
    expect(eslintEv.targetedReproCommand).toBe('eslint --no-cache src/app/billing.ts');

    // Node --check syntax extraction
    const syntaxLog = `${wsRoot}/src/bad.js:7\nexport const x = ;\n                 ^\nSyntaxError: Unexpected token ';'`;
    const syntaxEv = extractStructuredFailureEvidence(syntaxLog, {
      command: 'node --check src/bad.js',
      workspaceRoot: wsRoot,
    });
    expect(syntaxEv.parsed).toBe(true);
    expect(syntaxEv.framework).toBe('node_syntax');
    expect(syntaxEv.failingFiles).toEqual(['src/bad.js']);
    expect(syntaxEv.targetedReproCommand).toBe('node --check src/bad.js');

    // Unparseable failure output
    const unparseable = extractStructuredFailureEvidence(
      'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
      { command: 'vitest run' },
    );
    expect(unparseable.parsed).toBe(false);
    expect(unparseable.failingCases).toHaveLength(0);
    expect(unparseable.failingFiles).toHaveLength(0);
    expect(unparseable.targetedReproCommand).toBeUndefined();
    expect(unparseable.logRef.refId).toMatch(/^log:/);
  });

  it('runs targeted -> related -> mandatory final full check sequence after fix, and fails fast when earlier stages fail', async () => {
    const dir = await makeTempDir('orc-s188-b5-seq-');
    const mathSrc = path.join(dir, 'src/math.ts');
    const mathTest = path.join(dir, 'tests/math.test.ts');
    const mathEdgeTest = path.join(dir, 'tests/math-edge.test.ts');
    const authTest = path.join(dir, 'tests/auth.test.ts');
    await fs.mkdir(path.dirname(mathSrc), { recursive: true });
    await fs.mkdir(path.dirname(mathTest), { recursive: true });
    await fs.writeFile(mathSrc, 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    await fs.writeFile(mathTest, 'export const t1 = 1;\n', 'utf8');
    await fs.writeFile(mathEdgeTest, 'export const t2 = 2;\n', 'utf8');
    await fs.writeFile(authTest, 'export const t3 = 3;\n', 'utf8');

    const executedArgs: string[][] = [];
    let fixed = false;
    let breakRelated = false;

    const runner = async (input: StandardCheckProcessInput) => {
      executedArgs.push([...input.args]);
      if (!fixed) {
        return {
          exitCode: 1,
          stdout: [
            'FAIL  tests/math.test.ts > math suite > adds negative numbers',
            'AssertionError: expected -1 to be -2',
            ` ❯ ${mathTest}:14:22`,
            `    at add (${mathSrc}:1:15)`,
          ].join('\n'),
          stderr: '',
          timedOut: false,
          durationMs: 12,
        };
      }
      if (breakRelated && input.args.includes('tests/math-edge.test.ts') && !input.args.includes('tests/auth.test.ts')) {
        return {
          exitCode: 1,
          stdout: [
            'FAIL  tests/math-edge.test.ts > edge suite > handles zero',
            'AssertionError: expected 1 to be 0',
          ].join('\n'),
          stderr: '',
          timedOut: false,
          durationMs: 9,
        };
      }
      return {
        exitCode: 0,
        stdout: `PASS ${input.args.join(' ')}`,
        stderr: '',
        timedOut: false,
        durationMs: 8,
      };
    };

    const bridge = new FakeBridge(async () => ({ text: 'SHOULD_NOT_CALL_MODEL' }));
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      standardCheckProcessRunner: runner,
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B5 targeted rerun sequence',
      goal: 'Verify targeted -> related -> full sequence',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHK_SUITE',
      title: 'Run vitest suite',
      objective: 'vitest run tests/math.test.ts tests/math-edge.test.ts tests/auth.test.ts',
      roleId: 'fixer',
    });

    // Attempt 1: initial run fails -> captures structured failure evidence
    await expect(
      app.sessionTasks.runTask(ws.id, 'CHK_SUITE', { enforceRetryLimit: true }),
    ).rejects.toThrow(/Standard check exited with code 1/);
    expect(executedArgs).toHaveLength(1);
    expect(executedArgs[0]).toEqual([
      'run',
      'tests/math.test.ts',
      'tests/math-edge.test.ts',
      'tests/auth.test.ts',
    ]);

    const captured = app.sessionTasks.getTaskFailureEvidence(ws.id, 'CHK_SUITE');
    expect(captured?.parsed).toBe(true);
    expect(captured?.failingFiles).toEqual(['tests/math.test.ts']);
    expect(captured?.relatedDiffHint).toContain('src/math.ts');
    expect(captured?.targetedReproCommand).toBe(
      'vitest run tests/math.test.ts -t "adds negative numbers"',
    );

    // Fail-fast check via executor when related stage fails (must NOT proceed to full stage)
    fixed = true;
    breakRelated = true;
    executedArgs.length = 0;
    const failAtRelated = await app.sessionTasks.executePartialRerun(ws.id, {
      originalSpec: {
        templateId: 'vitest_run',
        args: ['run', 'tests/math.test.ts', 'tests/math-edge.test.ts', 'tests/auth.test.ts'],
      },
      failureEvidence: captured!,
      permissionMode: 'auto',
      effectiveRoleId: 'fixer',
    });
    expect(failAtRelated.status).toBe('failed');
    expect(failAtRelated.failedStage).toBe('related');
    expect(failAtRelated.finalFullCheckExecuted).toBe(false);
    expect(failAtRelated.stages.map((s) => s.kind)).toEqual(['targeted', 'related']);
    expect(failAtRelated.latestFailureEvidence?.failingFiles).toEqual(['tests/math-edge.test.ts']);

    // Now fix everything, touch source file, and retry task -> targeted -> related -> mandatory full!
    breakRelated = false;
    executedArgs.length = 0;
    await fs.writeFile(
      mathSrc,
      'export const add = (a: number, b: number) => Number(a) + Number(b);\n',
      'utf8',
    );
    const retried = await app.sessionTasks.retryTask(ws.id, 'CHK_SUITE', {
      enforceRetryLimit: true,
    });
    expect(bridge.calls).toHaveLength(0);
    expect(retried.task.status).toBe('done');
    expect(retried.task.attempts).toBe(2);
    expect(retried.partialRerunResult?.plan.mode).toBe('staged_partial');
    expect(retried.partialRerunResult?.stages.map((s) => s.kind)).toEqual([
      'targeted',
      'related',
      'full',
    ]);
    expect(retried.partialRerunResult?.finalFullCheckExecuted).toBe(true);
    expect(retried.partialRerunResult?.finalFullCheckPassed).toBe(true);
    expect(retried.partialRerunResult?.stages[2]?.result.forcedFullVerify).toBe(true);
    expect(executedArgs).toEqual([
      ['run', 'tests/math.test.ts', '-t', 'adds negative numbers'],
      ['run', 'tests/math.test.ts', 'tests/math-edge.test.ts'],
      ['run', 'tests/math.test.ts', 'tests/math-edge.test.ts', 'tests/auth.test.ts'],
    ]);
    // Failure evidence is cleared once task succeeds
    expect(app.sessionTasks.getTaskFailureEvidence(ws.id, 'CHK_SUITE')).toBeUndefined();
  });

  it('falls back cleanly to mandatory full check when failure output cannot be parsed', async () => {
    const dir = await makeTempDir('orc-s188-b5-unparseable-');
    const t1 = path.join(dir, 'tests/a.test.ts');
    const t2 = path.join(dir, 'tests/b.test.ts');
    await fs.mkdir(path.dirname(t1), { recursive: true });
    await fs.writeFile(t1, 'export const a = 1;\n', 'utf8');
    await fs.writeFile(t2, 'export const b = 2;\n', 'utf8');

    const executedArgs: string[][] = [];
    let attempt = 0;
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: 'NO_MODEL' })),
      standardCheckProcessRunner: async (input) => {
        attempt += 1;
        executedArgs.push([...input.args]);
        if (attempt === 1) {
          return {
            exitCode: 137,
            stdout: '',
            stderr: 'Killed (exit 137 - OOM)',
            timedOut: false,
            durationMs: 10,
          };
        }
        return { exitCode: 0, stdout: 'all ok', stderr: '', timedOut: false, durationMs: 5 };
      },
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B5 unparseable fallback',
      goal: 'Fallback to full check on unparseable error',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHK_OOM',
      title: 'Run tests',
      objective: 'vitest run tests/a.test.ts tests/b.test.ts',
      roleId: 'fixer',
    });

    await expect(
      app.sessionTasks.runTask(ws.id, 'CHK_OOM', { enforceRetryLimit: true }),
    ).rejects.toThrow(/exited with code 137/);
    expect(app.sessionTasks.getTaskFailureEvidence(ws.id, 'CHK_OOM')?.parsed).toBe(false);

    executedArgs.length = 0;
    const res = await app.sessionTasks.retryTask(ws.id, 'CHK_OOM', { enforceRetryLimit: true });
    expect(res.task.status).toBe('done');
    expect(res.partialRerunResult?.plan.mode).toBe('fallback_full');
    expect(res.partialRerunResult?.stages.map((s) => s.kind)).toEqual(['full']);
    expect(res.partialRerunResult?.finalFullCheckExecuted).toBe(true);
    expect(res.partialRerunResult?.stages[0]?.result.forcedFullVerify).toBe(true);
    expect(executedArgs).toEqual([['run', 'tests/a.test.ts', 'tests/b.test.ts']]);
  });

  it('strictly obeys A1 retry budget (total attempts <= 3) across initial run, partial reruns, and async retry dispatch', async () => {
    const dir = await makeTempDir('orc-s188-b5-budget-');
    const t1 = path.join(dir, 'tests/flaky.test.ts');
    const t2 = path.join(dir, 'tests/other.test.ts');
    await fs.mkdir(path.dirname(t1), { recursive: true });
    await fs.writeFile(t1, 'export const f = 1;\n', 'utf8');
    await fs.writeFile(t2, 'export const o = 2;\n', 'utf8');

    const executedArgs: string[][] = [];
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: 'NO_MODEL' })),
      standardCheckProcessRunner: async (input) => {
        executedArgs.push([...input.args]);
        return {
          exitCode: 1,
          stdout: [
            'FAIL  tests/flaky.test.ts > suite > keeps failing',
            'AssertionError: expected true to be false',
          ].join('\n'),
          stderr: '',
          timedOut: false,
          durationMs: 6,
        };
      },
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B5 retry budget cap',
      goal: 'Enforce <= 3 attempts',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHK_CAP',
      title: 'Always failing test',
      objective: 'vitest run tests/flaky.test.ts tests/other.test.ts',
      roleId: 'fixer',
    });

    // Attempt 1 (full check fails)
    await expect(
      app.sessionTasks.runTask(ws.id, 'CHK_CAP', { enforceRetryLimit: true }),
    ).rejects.toThrow(/exited with code 1/);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'CHK_CAP')?.attempts).toBe(1);

    // Attempt 2 (targeted stage fails fast -> only 1 spawn, attempts becomes 2)
    await expect(
      app.sessionTasks.retryTask(ws.id, 'CHK_CAP', { enforceRetryLimit: true }),
    ).rejects.toThrow(/exited with code 1/);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'CHK_CAP')?.attempts).toBe(2);
    expect(executedArgs[1]).toEqual(['run', 'tests/flaky.test.ts', '-t', 'keeps failing']);

    // Attempt 3 (targeted stage fails fast -> hits A1 cap of 3, pauses session, throws TaskRetryExhaustedError)
    await expect(
      app.sessionTasks.retryTask(ws.id, 'CHK_CAP', { enforceRetryLimit: true }),
    ).rejects.toThrow(TaskRetryExhaustedError);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'CHK_CAP')?.attempts).toBe(3);
    expect(app.workSessions.getWorkSession(ws.id).status).toBe('paused');

    const spawnsAtExhaustion = executedArgs.length;
    expect(spawnsAtExhaustion).toBe(3);

    // Attempt 4 via BOTH sync retryTask and async dispatchRetryTask MUST be rejected with ZERO extra spawns
    await expect(
      app.sessionTasks.retryTask(ws.id, 'CHK_CAP', { enforceRetryLimit: true }),
    ).rejects.toThrow(TaskRetryExhaustedError);
    expect(() =>
      app.sessionTasks.dispatchRetryTask(ws.id, 'CHK_CAP', {
        requestId: 'req-over-cap',
        enforceRetryLimit: true,
      }),
    ).toThrow(TaskRetryExhaustedError);
    expect(executedArgs.length).toBe(spawnsAtExhaustion);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'CHK_CAP')?.attempts).toBe(3);
  });

  it('forbids auto-replaying operations with external side effects across planner, retryTask, dispatchRetryTask, and runSessionTasks', async () => {
    const dir = await makeTempDir('orc-s188-b5-side-effect-');
    const t1 = path.join(dir, 'tests/release-notes.test.ts');
    await fs.mkdir(path.dirname(t1), { recursive: true });
    await fs.writeFile(t1, 'export const r = 1;\n', 'utf8');

    // Benign test file named "release-notes.test.ts" MUST NOT false-positive
    expect(
      detectExternalSideEffect({
        command: 'vitest run tests/release-notes.test.ts',
        rawOutput: 'FAIL tests/release-notes.test.ts > formats title\nAssertionError: expected A to be B',
      }).hasSideEffect,
    ).toBe(false);

    // Real external side-effect commands & outputs MUST be detected
    expect(detectExternalSideEffect({ command: 'git push origin main' }).hasSideEffect).toBe(true);
    expect(
      detectExternalSideEffect({ command: 'curl -X POST https://api.example.com/deploy' })
        .hasSideEffect,
    ).toBe(true);
    expect(detectExternalSideEffect({ command: 'vitest run -u tests/a.test.ts' }).hasSideEffect).toBe(
      true,
    );
    // Prose rawOutput alone MUST NOT trigger side-effect heuristics; only executable command does
    expect(
      detectExternalSideEffect({
        rawOutput: 'HTTP POST https://hooks.example.com/notify returned 503',
      }).hasSideEffect,
    ).toBe(false);

    // 1. StandardCheckExecutor.executePartialRerun blocks side-effect replay with ZERO spawns (even if partialRerunEnabled=false)
    let executorSpawns = 0;
    const executor = new StandardCheckExecutor({
      env: { ORC_EXP_PARTIAL_RERUN: '0' },
      processRunner: async () => {
        executorSpawns += 1;
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 1 };
      },
    });
    const blockedPlan = planPartialRerun({
      originalSpec: { templateId: 'vitest_run', args: ['run', 'tests/release-notes.test.ts'] },
      originalCommand: 'vitest run -u tests/release-notes.test.ts',
      workspaceRoot: dir,
      failureOutput: 'FAIL tests/release-notes.test.ts > notifies webhook',
      partialRerunEnabled: false,
    });
    expect(blockedPlan.mode).toBe('blocked_side_effect');
    expect(blockedPlan.stages).toHaveLength(0);

    const blockedExec = await executor.executePartialRerun(
      {
        originalSpec: { templateId: 'vitest_run', args: ['run', 'tests/release-notes.test.ts'] },
        originalCommand: 'vitest run -u tests/release-notes.test.ts',
        failureOutput: 'Snapshot mismatch',
      },
      {
        workSessionId: 'ws_se',
        domainId: 'dom_se',
        workspaceRoot: dir,
        permissionMode: 'auto',
        effectiveRoleId: 'fixer',
      },
    );
    expect(blockedExec.status).toBe('blocked_side_effect');
    expect(blockedExec.stages).toHaveLength(0);
    expect(executorSpawns).toBe(0);

    // 2. SessionTaskService blocks retryTask, dispatchRetryTask, and runSessionTasks auto-retry when task carries structured side-effect evidence
    const bridge = new FakeBridge(async () => {
      throw new Error('[git_push_rejected] remote rejected push');
    });
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B5 side-effect guard',
      goal: 'Never auto-replay side-effect operations',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DEPLOY_WEBHOOK',
      title: 'Deploy and trigger webhook',
      objective: 'Deploy service to production and trigger webhook notification',
      roleId: 'fixer',
    });

    // runSessionTasks with maxTaskRetries=2 MUST NOT auto-retry after attempt 1 fails
    const runRes = await app.sessionTasks.runSessionTasks(ws.id, {
      maxTaskRetries: 2,
      permissionMode: 'auto',
    });
    expect(runRes.failedKeys).toEqual(['DEPLOY_WEBHOOK']);
    expect(bridge.calls).toHaveLength(1);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'DEPLOY_WEBHOOK')?.attempts).toBe(1);

    // Agent-driven retryTask and dispatchRetryTask MUST refuse replay with PartialRerunSideEffectBlockedError
    await expect(
      app.sessionTasks.retryTask(ws.id, 'DEPLOY_WEBHOOK', { enforceRetryLimit: true }),
    ).rejects.toThrow(PartialRerunSideEffectBlockedError);
    expect(() =>
      app.sessionTasks.dispatchRetryTask(ws.id, 'DEPLOY_WEBHOOK', {
        requestId: 'req-se-1',
        enforceRetryLimit: true,
      }),
    ).toThrow(PartialRerunSideEffectBlockedError);
    expect(bridge.calls).toHaveLength(1);
  });

  it('honors ORC_EXP_PARTIAL_RERUN=0 rollback switch for both standard-check reruns and worker retry briefs', async () => {
    expect(resolvePartialRerunEnabled({ env: {} })).toBe(true);
    expect(resolvePartialRerunEnabled({ env: { ORC_EXP_PARTIAL_RERUN: '0' } })).toBe(false);
    expect(resolvePartialRerunEnabled({ env: { ORC_EXP_PARTIAL_RERUN: 'false' } })).toBe(false);

    const dir = await makeTempDir('orc-s188-b5-rollback-');
    const t1 = path.join(dir, 'tests/math.test.ts');
    const t2 = path.join(dir, 'tests/other.test.ts');
    await fs.mkdir(path.dirname(t1), { recursive: true });
    await fs.writeFile(t1, 'export const m = 1;\n', 'utf8');
    await fs.writeFile(t2, 'export const o = 2;\n', 'utf8');

    // 1. With ORC_EXP_PARTIAL_RERUN=0, standard-check retry runs ONLY full check directly
    const executedArgs: string[][] = [];
    let attempt = 0;
    const seenPrompts: string[] = [];
    let workerCall = 0;
    const bridge = new FakeBridge(async (req) => {
      workerCall += 1;
      seenPrompts.push(req.input);
      if (workerCall === 1) {
        throw new Error(
          'FAIL tests/math.test.ts > suite > adds numbers\nAssertionError: expected 1 to be 2',
        );
      }
      return { text: '## Summary\nFixed.\n## Artifacts\n- tests/math.test.ts' };
    });

    const appOff = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_PARTIAL_RERUN: '0' },
      standardCheckProcessRunner: async (input) => {
        attempt += 1;
        executedArgs.push([...input.args]);
        if (attempt === 1) {
          return {
            exitCode: 1,
            stdout: [
              'FAIL  tests/math.test.ts > suite > adds numbers',
              'AssertionError: expected 1 to be 2',
            ].join('\n'),
            stderr: '',
            timedOut: false,
            durationMs: 5,
          };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 4 };
      },
    });
    openApps.push(appOff);
    seedProviders(appOff);
    expect(appOff.sessionTasks.isPartialRerunEnabled()).toBe(false);

    const ws = appOff.workSessions.createWorkSession({
      title: 'B5 rollback',
      goal: 'Verify ORC_EXP_PARTIAL_RERUN=0',
      cwd: dir,
      permissionMode: 'auto',
    });
    appOff.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHK_RB',
      title: 'Suite check',
      objective: 'vitest run tests/math.test.ts tests/other.test.ts',
      roleId: 'fixer',
    });

    await expect(
      appOff.sessionTasks.runTask(ws.id, 'CHK_RB', { enforceRetryLimit: true }),
    ).rejects.toThrow(/exited with code 1/);

    executedArgs.length = 0;
    const retryCheck = await appOff.sessionTasks.retryTask(ws.id, 'CHK_RB', {
      enforceRetryLimit: true,
    });
    expect(retryCheck.task.status).toBe('done');
    expect(retryCheck.partialRerunResult?.plan.mode).toBe('disabled_full');
    expect(retryCheck.partialRerunResult?.stages.map((s) => s.kind)).toEqual(['full']);
    expect(executedArgs).toEqual([['run', 'tests/math.test.ts', 'tests/other.test.ts']]);

    // 2. Worker retry brief omits Prior Failure Evidence when ORC_EXP_PARTIAL_RERUN=0
    appOff.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX_RB',
      title: 'Fix math logic',
      objective: 'Fix math logic in tests/math.test.ts',
      roleId: 'fixer',
    });
    await expect(
      appOff.sessionTasks.runTask(ws.id, 'FIX_RB', { enforceRetryLimit: true }),
    ).rejects.toThrow(/AssertionError/);
    await appOff.sessionTasks.retryTask(ws.id, 'FIX_RB', { enforceRetryLimit: true });
    expect(seenPrompts[1]).not.toContain('## Prior Failure Evidence');

    // 3. Contrast: with partial rerun enabled (default), worker retry brief includes Prior Failure Evidence
    const seenPromptsOn: string[] = [];
    let callOn = 0;
    const appOn = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async (req) => {
        callOn += 1;
        seenPromptsOn.push(req.input);
        if (callOn === 1) {
          throw new Error(
            'FAIL tests/math.test.ts > suite > adds numbers\nAssertionError: expected 1 to be 2',
          );
        }
        return { text: '## Summary\nFixed.\n## Artifacts\n- tests/math.test.ts' };
      }),
    });
    openApps.push(appOn);
    seedProviders(appOn);
    const wsOn = appOn.workSessions.createWorkSession({
      title: 'B5 enabled brief',
      goal: 'Verify brief includes structured failure evidence',
      cwd: dir,
      permissionMode: 'auto',
    });
    appOn.sessionTasks.upsertTask('work_session', wsOn.id, {
      key: 'FIX_ON',
      title: 'Fix math logic',
      objective: 'Fix math logic in tests/math.test.ts',
      roleId: 'fixer',
    });
    await expect(
      appOn.sessionTasks.runTask(wsOn.id, 'FIX_ON', { enforceRetryLimit: true }),
    ).rejects.toThrow(/AssertionError/);
    await appOn.sessionTasks.retryTask(wsOn.id, 'FIX_ON', { enforceRetryLimit: true });
    expect(seenPromptsOn[1]).toContain('## Prior Failure Evidence (Targeted Rerun Context)');
    expect(seenPromptsOn[1]).toContain('vitest run tests/math.test.ts -t "adds numbers"');
  });

  it('does not false-positive on negated git/deploy prohibitions, prose topic nouns, or read-only roles, and keeps Q1 side-effect retry block active even when ORC_EXP_PARTIAL_RERUN=0', async () => {
    // 1. Unit assertions for detectExternalSideEffect prose vs executable command separation
    expect(
      detectExternalSideEffect({
        taskObjective: 'Implement B5 partial rerun and run vitest. Do NOT git commit.',
      }).hasSideEffect,
    ).toBe(false);
    expect(
      detectExternalSideEffect({
        taskObjective: '完成修复并跑单测，禁止 git push 到远端，不要部署生产环境',
      }).hasSideEffect,
    ).toBe(false);
    expect(
      detectExternalSideEffect({
        taskObjective: 'Fix ssh config parser and curl retry timeout handling',
      }).hasSideEffect,
    ).toBe(false);
    expect(
      detectExternalSideEffect({
        taskObjective: 'Audit git push workflow and deploy pipeline',
        isReadOnly: true,
      }).hasSideEffect,
    ).toBe(false);
    // Real executable commands still trigger; free-text taskObjective prose does NOT
    expect(detectExternalSideEffect({ command: 'ssh prod-host reboot' }).hasSideEffect).toBe(true);
    expect(detectExternalSideEffect({ command: 'git commit -m "wip"' }).hasSideEffect).toBe(true);
    expect(
      detectExternalSideEffect({
        taskObjective: 'Run git push origin main to release hotfix',
      }).hasSideEffect,
    ).toBe(false);

    // 2. Tasks with negated constraints / prose topic nouns retry normally across retryTask, dispatchRetryTask, and runSessionTasks
    const dir = await makeTempDir('orc-s188-b5-negated-');
    const attemptsByPrompt = new Map<string, number>();
    const bridge = new FakeBridge(async (req) => {
      const m = /# Task Execution Brief:\s*[^\s]+\s*·\s*([A-Z0-9_-]+)/u.exec(req.input);
      const key = m?.[1] ?? 'UNK';
      const n = (attemptsByPrompt.get(key) ?? 0) + 1;
      attemptsByPrompt.set(key, n);
      if (n === 1) {
        throw new Error('Transient error during attempt 1');
      }
      return { text: `## Summary\n${key} succeeded on attempt ${n}.` };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B5 negated constraints retry',
      goal: 'Ensure negated constraints do not block retry',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'NO_COMMIT',
      title: 'Implement fix without committing',
      objective: 'Fix auth bug and run tests. Do NOT git commit.',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'SSH_PARSER',
      title: 'Fix ssh config parser',
      objective: 'Fix ssh config parser edge cases and 禁止 git push',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'RO_AUDIT',
      title: 'Read-only deploy audit',
      objective: 'Inspect deploy service to production script',
      roleId: 'reviewer',
    });

    // Sync retryTask succeeds on negated "Do NOT git commit"
    await expect(
      app.sessionTasks.runTask(ws.id, 'NO_COMMIT', { enforceRetryLimit: true }),
    ).rejects.toThrow(/Transient error/);
    const retriedSync = await app.sessionTasks.retryTask(ws.id, 'NO_COMMIT', {
      enforceRetryLimit: true,
    });
    expect(retriedSync.task.status).toBe('done');
    expect(retriedSync.task.attempts).toBe(2);

    // Async dispatchRetryTask succeeds on prose "Fix ssh config parser" + "禁止 git push"
    await expect(
      app.sessionTasks.runTask(ws.id, 'SSH_PARSER', { enforceRetryLimit: true }),
    ).rejects.toThrow(/Transient error/);
    const dispatched = app.sessionTasks.dispatchRetryTask(ws.id, 'SSH_PARSER', {
      requestId: 'req-ssh-parser-1',
      enforceRetryLimit: true,
    });
    const waited = await app.sessionTasks.waitForDispatch(ws.id, {
      runId: dispatched.runId,
      maxWaitMs: 3000,
    });
    expect(waited.status).toBe('completed');
    expect(waited.failedKeys).toEqual([]);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'SSH_PARSER')?.status).toBe('done');

    // runSessionTasks auto-retry succeeds on read-only reviewer mentioning deploy
    const runRes = await app.sessionTasks.runSessionTasks(ws.id, {
      maxTaskRetries: 1,
      permissionMode: 'auto',
    });
    expect(runRes.failedKeys).toEqual([]);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'RO_AUDIT')?.status).toBe('done');
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'RO_AUDIT')?.attempts).toBe(2);

    // 3. Phase 5 Q1: External side-effect anti-replay is an unconditional safety gate
    //    (decoupled from ORC_EXP_PARTIAL_RERUN=0); auto-replay stays blocked unless
    //    allowSideEffectReplay: true is explicitly granted.
    let offCalls = 0;
    const appOff = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      env: { ORC_EXP_PARTIAL_RERUN: '0' },
      bridge: new FakeBridge(async () => {
        offCalls += 1;
        if (offCalls === 1) {
          throw new Error('[git_push_rejected] 502 Bad Gateway');
        }
        return { text: '## Summary\nRetried under explicit allowSideEffectReplay.' };
      }),
    });
    openApps.push(appOff);
    seedProviders(appOff);

    const wsOff = appOff.workSessions.createWorkSession({
      title: 'Q1 unconditional side-effect block under ORC_EXP_PARTIAL_RERUN=0',
      goal: 'Verify ORC_EXP_PARTIAL_RERUN=0 does NOT disable Q1 side-effect retry block',
      cwd: dir,
      permissionMode: 'auto',
    });
    appOff.sessionTasks.upsertTask('work_session', wsOff.id, {
      key: 'DEPLOY_OFF',
      title: 'Deploy service',
      objective: 'Deploy service to production and trigger webhook notification',
      roleId: 'fixer',
    });
    await expect(
      appOff.sessionTasks.runTask(wsOff.id, 'DEPLOY_OFF', { enforceRetryLimit: true }),
    ).rejects.toThrow(/502/);
    await expect(
      appOff.sessionTasks.retryTask(wsOff.id, 'DEPLOY_OFF', {
        enforceRetryLimit: true,
      }),
    ).rejects.toThrow(PartialRerunSideEffectBlockedError);
    expect(offCalls).toBe(1);

    const retriedExplicit = await appOff.sessionTasks.retryTask(wsOff.id, 'DEPLOY_OFF', {
      enforceRetryLimit: true,
      allowSideEffectReplay: true,
    });
    expect(retriedExplicit.task.status).toBe('done');
    expect(offCalls).toBe(2);
  });

  it('formats ANSI-free structured failure details for standard-check task errors instead of truncating head banners', async () => {
    const dir = await makeTempDir('orc-b5-stdchk-error-detail-');
    await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
    await fs.writeFile(path.join(dir, 'tests/s67.test.ts'), 'export {};\n', 'utf8');

    const noisyHead = [
      '\x1b[1m\x1b[46m RUN \x1b[49m\x1b[22m \x1b[36mv3.2.7 \x1b[39m\x1b[90m/tmp/worktree\x1b[39m',
      ...Array.from(
        { length: 12 },
        (_, i) => `\x1b[32m✓\x1b[39m passing suite > passing case ${i + 1} with long description text 2ms`,
      ),
      ' FAIL  tests/s67.test.ts > Post-Completion Workflows > surfaces wrap shortcut',
      "AssertionError: expected 'dismiss' to be 'wrap'",
      ' ❯ tests/s67.test.ts:293:87',
    ].join('\n');

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: 'SHOULD_NOT_CALL_MODEL' })),
      standardCheckProcessRunner: async () => ({
        exitCode: 1,
        stdout: noisyHead,
        stderr: '',
        timedOut: false,
        durationMs: 42,
      }),
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'Standard check failure detail',
      goal: 'Ensure persisted task.error preserves real failure instead of RUN header',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHECK_VITEST',
      title: 'Run vitest suite',
      objective: 'vitest run tests/s67.test.ts',
      roleId: 'fixer',
    });

    await expect(app.sessionTasks.runTask(ws.id, 'CHECK_VITEST')).rejects.toThrow(
      /Standard check exited with code 1/,
    );
    const failed = app.store.getSessionTaskByKey('work_session', ws.id, 'CHECK_VITEST');
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toContain('Standard check exited with code 1.');
    expect(failed?.error).toContain('tests/s67.test.ts:293');
    expect(failed?.error).toContain("expected 'dismiss' to be 'wrap'");
    expect(failed?.error).not.toContain('\x1b[');
    expect(failed?.error).not.toContain('RUN  v3.2.7');

    // Unparseable logs fall back to ANSI-stripped tail excerpt rather than noisy head lines
    const unparseable = formatStandardCheckFailureDetail({
      failureMsg: 'Standard check exited with code 1.',
      rawLog: `${'INFO startup banner line\n'.repeat(40)}\x1b[31mFATAL: missing sqlite binding\x1b[39m`,
      maxChars: 240,
    });
    expect(unparseable).toContain('Standard check exited with code 1.');
    expect(unparseable).toContain('FATAL: missing sqlite binding');
    expect(unparseable).not.toContain('\x1b[');
  });
});

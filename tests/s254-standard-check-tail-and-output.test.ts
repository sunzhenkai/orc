import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  defaultProcessRunner,
  redactCheckLog,
  redactFullCheckLog,
  StandardCheckExecutor,
} from '../src/app/standard-check-executor.js';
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
    apiKey: 'test-key-s254',
    defaultModel: 'gpt-5',
    models: ['gpt-5'],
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

describe('S-254: StandardCheckExecutor tail capture, failure parsing decoupling, and task_get_output persistence', () => {
  it('defaultProcessRunner retains tail of stdout and stderr independently without stdout starving stderr', async () => {
    const dir = await makeTempDir('orc-s254-runner-');
    const maxOutputBytes = 16 * 1024;
    const script = [
      // Emit >64KB of passing ✓ lines on stdout first (exceeds maxOutputBytes by >4x)
      'for (let i = 1; i <= 900; i++) {',
      '  process.stdout.write(`✓ Slice ${i}: passing test suite case description with padding ${"x".repeat(40)}\\n`);',
      '}',
      // Emit real Vitest FAIL summary at the tail of stdout
      'process.stdout.write(" FAIL  tests/picker.test.ts > PickerModal > renders filtered items\\n");',
      'process.stdout.write(" Test Files  1 failed | 89 passed (90)\\n");',
      // Emit assertion details on stderr AFTER stdout has already exceeded maxOutputBytes
      'process.stderr.write("AssertionError: expected \'empty\' to be \'filtered\'\\n");',
      'process.stderr.write(" ❯ tests/picker.test.ts:142:21\\n");',
      'process.exitCode = 1;',
    ].join('\n');

    const proc = await defaultProcessRunner({
      command: process.execPath,
      args: ['-e', script],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '' },
      timeoutMs: 10_000,
      maxOutputBytes,
    });

    expect(proc.exitCode).toBe(1);
    expect(proc.timedOut).toBe(false);
    // Total captured bytes stay within maxOutputBytes
    const totalCapturedBytes =
      Buffer.byteLength(proc.stdout, 'utf8') + Buffer.byteLength(proc.stderr, 'utf8');
    expect(totalCapturedBytes).toBeLessThanOrEqual(maxOutputBytes);
    // Tail of stdout preserved, early passing head evicted
    expect(proc.stdout).toContain('FAIL  tests/picker.test.ts > PickerModal > renders filtered items');
    expect(proc.stdout).toContain('Test Files  1 failed | 89 passed (90)');
    expect(proc.stdout).not.toContain('✓ Slice 1:');
    expect(proc.stdout).not.toContain('\uFFFD');
    // Stderr preserved independently despite huge stdout
    expect(proc.stderr).toContain("AssertionError: expected 'empty' to be 'filtered'");
    expect(proc.stderr).toContain('❯ tests/picker.test.ts:142:21');
  });

  it('redactCheckLog preserves tail and prioritizes stderr while redacting secrets', () => {
    const noisyStdout = [
      'RUN v3.2.7 /tmp/worktree',
      ...Array.from(
        { length: 120 },
        (_, i) => `✓ Slice ${i + 1}: On-Demand passing test case with token sk-ant-api03-secretvalue1234567890abcdef`,
      ),
      'Test Files  1 failed | 119 passed (120)',
    ].join('\n');
    const stderr = [
      ' FAIL  tests/picker.test.ts > PickerModal > highlights selected row',
      "AssertionError: expected 'none' to be 'highlighted'",
      ' ❯ tests/picker.test.ts:88:12',
    ].join('\n');

    const displayLog = redactCheckLog(noisyStdout, stderr, 4000);
    expect(displayLog.length).toBeLessThanOrEqual(4000);
    expect(displayLog).toContain('...(truncated)');
    expect(displayLog).toContain('FAIL tests/picker.test.ts > PickerModal > highlights selected row');
    expect(displayLog).toContain("AssertionError: expected 'none' to be 'highlighted'");
    expect(displayLog).not.toContain('RUN v3.2.7');
    expect(displayLog).not.toContain('✓ Slice 1:');
    expect(displayLog).not.toContain('sk-ant-api03-secretvalue');

    const fullLog = redactFullCheckLog(noisyStdout, stderr);
    expect(fullLog.length).toBeGreaterThan(4000);
    expect(fullLog).toContain('FAIL tests/picker.test.ts > PickerModal > highlights selected row');
    expect(fullLog).not.toContain('sk-ant-api03-secretvalue');
  });

  it('StandardCheckExecutor extracts structured failure evidence from full tail-retained log even when stdout >64KB', async () => {
    const dir = await makeTempDir('orc-s254-exec-');
    await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
    await fs.writeFile(path.join(dir, 'tests/picker.test.ts'), 'export {};\n', 'utf8');

    const hugePassingStdout = [
      ...Array.from(
        { length: 900 },
        (_, i) => `✓ Slice ${i + 1}: On-Demand passing test suite item ${'a'.repeat(50)} 3ms`,
      ),
      ' FAIL  tests/picker.test.ts > PickerModal > renders filtered items',
      ' ❯ tests/picker.test.ts:142:21',
    ].join('\n');
    const stderrFailure = "AssertionError: expected 'empty' to be 'filtered'\n";

    const executor = new StandardCheckExecutor({
      processRunner: async () => ({
        exitCode: 1,
        stdout: hugePassingStdout,
        stderr: stderrFailure,
        timedOut: false,
        durationMs: 120,
      }),
    });

    const res = await executor.execute(
      { templateId: 'vitest_run', args: ['run', 'tests/picker.test.ts'] },
      {
        workSessionId: 'ws_s254',
        domainId: 'dom_s254',
        workspaceRoot: dir,
        permissionMode: 'auto',
        effectiveRoleId: 'fixer',
      },
    );

    expect(res.status).toBe('failed');
    expect(res.failureEvidence?.parsed).toBe(true);
    expect(res.failureEvidence?.framework).toBe('vitest');
    expect(res.failureEvidence?.failingFiles).toContain('tests/picker.test.ts');
    expect(res.failureEvidence?.failingCases[0]?.testName).toContain('renders filtered items');
    expect(res.failureEvidence?.summary).toContain("expected 'empty' to be 'filtered'");
    expect(res.redactedLog.length).toBeLessThanOrEqual(4000);
    expect(res.fullRedactedLog).toBeDefined();
    expect(res.fullRedactedLog!.length).toBeGreaterThan(res.redactedLog.length);
  });

  it('SessionTaskService persists standard-check failure & success logs for task_get_output across SQLite restart', async () => {
    const dir = await makeTempDir('orc-s254-svc-');
    const dbPath = path.join(dir, 'orc.sqlite');
    await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
    await fs.writeFile(path.join(dir, 'tests/picker.test.ts'), 'export {};\n', 'utf8');

    const hugePassingStdout = [
      '\x1b[1m\x1b[46m RUN \x1b[49m\x1b[22m \x1b[36mv3.2.7 \x1b[39m/tmp/worktree',
      ...Array.from(
        { length: 200 },
        (_, i) =>
          `\x1b[32m✓\x1b[39m Slice ${i + 1}: On-Demand passing test case with Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb 2ms`,
      ),
      ' FAIL  tests/picker.test.ts > PickerModal > renders filtered items',
      "AssertionError: expected 'empty' to be 'filtered'",
      ' ❯ tests/picker.test.ts:142:21',
    ].join('\n');

    const app = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: 'SHOULD_NOT_CALL_MODEL' })),
      standardCheckProcessRunner: async (input) => {
        if (input.args.includes('tests/picker.test.ts')) {
          return {
            exitCode: 1,
            stdout: hugePassingStdout,
            stderr: 'stderr tail: Vitest exited with 1 failure',
            timedOut: false,
            durationMs: 85,
          };
        }
        return {
          exitCode: 0,
          stdout: '✓ all syntax checks passed cleanly\n',
          stderr: '',
          timedOut: false,
          durationMs: 15,
        };
      },
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'S-254 standard check output persistence',
      goal: 'Verify failed and passed standard-check logs persist for task_get_output',
      cwd: dir,
      permissionMode: 'auto',
    });

    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHECK_TESTS',
      title: 'Run full Vitest suite',
      objective: 'vitest run tests/picker.test.ts',
      roleId: 'helper',
    });

    await expect(app.sessionTasks.runTask(ws.id, 'CHECK_TESTS')).rejects.toThrow(
      /Standard check exited with code 1/,
    );

    const failedTask = app.store.getSessionTaskByKey('work_session', ws.id, 'CHECK_TESTS');
    expect(failedTask?.status).toBe('failed');
    expect(failedTask?.error).toContain('Standard check exited with code 1.');
    expect(failedTask?.error).toContain('tests/picker.test.ts:142');
    expect(failedTask?.error).toContain("expected 'empty' to be 'filtered'");
    expect(failedTask?.error).not.toContain('✓ Slice 1:');
    expect(failedTask?.error).not.toContain('RUN  v3.2.7');

    // task_get_output returns non-empty persisted redacted check log (head & tail)
    const outHead = app.sessionTasks.getTaskOutput(ws.id, 'CHECK_TESTS', { offset: 0, maxChars: 1000 });
    expect(outHead.status).toBe('failed');
    expect(outHead.totalChars).toBeGreaterThan(12_000);
    expect(outHead.output).toContain('## Log (Redacted)');

    const outHot = app.sessionTasks.getTaskOutput(ws.id, 'CHECK_TESTS', { tail: true });
    expect(outHot.status).toBe('failed');
    expect(outHot.totalChars).toBe(outHead.totalChars);
    expect(outHot.output).toContain('FAIL tests/picker.test.ts > PickerModal > renders filtered items');
    expect(outHot.output).toContain('stderr tail: Vitest exited with 1 failure');
    expect(outHot.output).not.toContain('eyJhbGciOiJIUzI1NiJ9');

    // Also verify passing standard-check persists output
    await fs.writeFile(path.join(dir, 'ok.js'), 'export const x = 1;\n', 'utf8');
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHECK_OK',
      title: 'Syntax check ok.js',
      objective: 'node --check ok.js',
      roleId: 'helper',
    });
    const okRes = await app.sessionTasks.runTask(ws.id, 'CHECK_OK');
    expect(okRes.task.status).toBe('done');
    const okOut = app.sessionTasks.getTaskOutput(ws.id, 'CHECK_OK');
    expect(okOut.totalChars).toBeGreaterThan(0);
    expect(okOut.output).toContain('✓ all syntax checks passed cleanly');

    // Close and reopen SQLite to verify durability across restarts
    await app.close();
    openApps.pop();

    const reopened = createOrcApp({
      dbPath,
      homeDir: dir,
      bridge: new FakeBridge(async () => ({ text: 'SHOULD_NOT_CALL_MODEL' })),
    });
    openApps.push(reopened);

    const outReopened = reopened.sessionTasks.getTaskOutput(ws.id, 'CHECK_TESTS', { tail: true });
    expect(outReopened.status).toBe('failed');
    expect(outReopened.totalChars).toBe(outHot.totalChars);
    expect(outReopened.output).toContain('FAIL tests/picker.test.ts > PickerModal > renders filtered items');
    expect(outReopened.output).toContain('stderr tail: Vitest exited with 1 failure');
  });
});

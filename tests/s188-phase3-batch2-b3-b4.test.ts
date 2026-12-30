import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  parseStandardCheckFromTask,
  StandardCheckExecutor,
  type StandardCheckProcessInput,
  type StandardCheckProcessOutput,
} from '../src/app/standard-check-executor.js';
import {
  resolveIncrementalVerifyEnabled,
  resolveStandardCheckEnabled,
} from '../src/domain/efficiency-flags.js';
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
    apiKey: 'test-key-s188-b3-b4',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

function createDeferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-188 Phase 3 Batch 2 B3 + B4: controlled standard check executor & incremental verification', () => {
  it('B3: executes real whitelisted read-only check without LLM, enforces resource bounds, strips secret env, and redacts logs', async () => {
    const dir = await makeTempDir('orc-s188-b3-real-');
    const jsPath = path.join(dir, 'src/ok.js');
    await fs.mkdir(path.dirname(jsPath), { recursive: true });
    await fs.writeFile(jsPath, 'export const ok = 1 + 2;\n', 'utf8');

    const bridge = new FakeBridge(async () => ({ text: 'SHOULD_NOT_CALL_MODEL' }));
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B3 real syntax check',
      goal: 'Run real node --check without model',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHK_REAL',
      title: 'Syntax check ok.js',
      objective: 'node --check src/ok.js',
      roleId: 'fixer',
    });

    const res = await app.sessionTasks.runTask(ws.id, 'CHK_REAL');
    expect(bridge.calls).toHaveLength(0);
    expect(res.agentRef).toBe('standard-check');
    expect(res.task.status).toBe('done');
    expect(res.standardCheckResult?.exitCode).toBe(0);
    expect(res.standardCheckResult?.executed).toBe(true);
    expect(res.standardCheckResult?.resourceBounds.timeoutMs).toBeGreaterThan(0);
    expect(res.standardCheckResult?.resourceBounds.maxOutputBytes).toBeGreaterThan(0);

    // Verify secret stripping from child env AND log redaction
    let seenEnv: Readonly<Record<string, string>> | undefined;
    const executor = new StandardCheckExecutor({
      env: {
        PATH: process.env['PATH'],
        OPENAI_API_KEY: 'sk-super-secret-value-1234567890abcdef',
        GITHUB_TOKEN: 'ghp_123456789012345678901234567890123456',
        NODE_ENV: 'test',
      },
      processRunner: async (input) => {
        seenEnv = input.env;
        return {
          exitCode: 0,
          stdout: 'checked ok with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb and sk-ant-api03-secretvalue1234567890abcdef',
          stderr: '',
          timedOut: false,
          durationMs: 12,
        };
      },
    });
    const r = await executor.execute(
      { templateId: 'node_check_syntax', args: ['src/ok.js'] },
      {
        workSessionId: ws.id,
        domainId: ws.domainId,
        workspaceRoot: dir,
        permissionMode: 'auto',
        effectiveRoleId: 'fixer',
      },
    );
    expect(r.status).toBe('passed');
    expect(seenEnv?.['OPENAI_API_KEY']).toBeUndefined();
    expect(seenEnv?.['GITHUB_TOKEN']).toBeUndefined();
    expect(seenEnv?.['NODE_ENV']).toBe('test');
    expect(r.redactedLog).not.toContain('sk-ant-api03-secretvalue');
    expect(r.redactedLog).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
  });

  it('B3: denies disallowed flags, workspace/symlink escapes, shell metacharacters, and permission rejections with zero side effects', async () => {
    const dir = await makeTempDir('orc-s188-b3-sec-');
    const outsideDir = await makeTempDir('orc-s188-b3-out-');
    const srcFile = path.join(dir, 'src/app.ts');
    const outsideJs = path.join(outsideDir, 'outside.js');
    await fs.mkdir(path.dirname(srcFile), { recursive: true });
    await fs.writeFile(srcFile, 'export const a = 1;\n', 'utf8');
    await fs.writeFile(outsideJs, 'export const x = 1;\n', 'utf8');
    await fs.symlink(outsideJs, path.join(dir, 'escape.js'));

    let spawnCount = 0;
    const runner = async (): Promise<StandardCheckProcessOutput> => {
      spawnCount += 1;
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 5 };
    };

    const bridge = new FakeBridge(async () => ({ text: 'SHOULD_NOT_RUN' }));
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      standardCheckProcessRunner: runner,
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B3 deny checks',
      goal: 'Verify zero side effects on denial',
      cwd: dir,
      permissionMode: 'auto',
    });

    // 1. Disallowed write/snapshot/emit flags
    const badSpecs = [
      { templateId: 'tsc_noemit' as const, args: ['--outDir', 'dist'] },
      { templateId: 'vitest_run' as const, args: ['run', '-u'] },
      { templateId: 'eslint_readonly' as const, args: ['--fix', 'src/app.ts'] },
      { templateId: 'git_readonly_inspect' as const, args: ['commit', '-m', 'oops'] },
      { templateId: 'node_check_syntax' as const, args: ['../outside.js'] },
      { templateId: 'node_check_syntax' as const, args: ['escape.js'] },
      { templateId: 'tsc_noemit' as const, args: ['--noEmit; rm -rf /'] },
    ];

    for (const spec of badSpecs) {
      const res = await app.sessionTasks.executeStandardCheck(ws.id, spec, {
        permissionMode: 'auto',
        effectiveRoleId: 'fixer',
      });
      expect(res.status).toBe('denied');
      expect(res.executed).toBe(false);
    }
    expect(spawnCount).toBe(0);

    // 2. Permission policy rejection under ask mode (approval denied) -> zero side effects & no LLM fallback
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHK_ASK_DENY',
      title: 'Typecheck with denied approval',
      objective: 'tsc --noEmit',
      roleId: 'fixer',
    });
    await expect(
      app.sessionTasks.runTask(ws.id, 'CHK_ASK_DENY', {
        permissionMode: 'ask',
        callbacks: {
          onAskPermission: async () => 'deny',
        },
      }),
    ).rejects.toThrow(/Denied by permission policy/i);
    expect(spawnCount).toBe(0);
    expect(bridge.calls).toHaveLength(0);
    expect(app.store.getSessionTaskByKey('work_session', ws.id, 'CHK_ASK_DENY')?.status).toBe(
      'failed',
    );

    // 3. Explicit approval allows execution under ask mode
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'CHK_ASK_ALLOW',
      title: 'Typecheck with explicit approval',
      objective: 'tsc --noEmit',
      roleId: 'fixer',
    });
    const allowed = await app.sessionTasks.runTask(ws.id, 'CHK_ASK_ALLOW', {
      permissionMode: 'ask',
      callbacks: {
        onAskPermission: async () => 'allow_once',
      },
    });
    expect(allowed.task.status).toBe('done');
    expect(spawnCount).toBe(1);
    expect(bridge.calls).toHaveLength(0);
  });

  it('B3: routes unknown tasks and untrusted project scripts (pnpm/npm run) cleanly back to normal model worker', async () => {
    const dir = await makeTempDir('orc-s188-b3-fallback-');
    let spawnCount = 0;
    const bridge = new FakeBridge(async () => ({
      text: '## Summary\nModel worker handled task.\n## Artifacts\n- src/a.ts',
    }));
    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      standardCheckProcessRunner: async () => {
        spawnCount += 1;
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 2 };
      },
    });
    openApps.push(app);
    seedProviders(app);

    // Untrusted project scripts must NEVER be treated as safe read-only templates
    expect(parseStandardCheckFromTask({ objective: 'pnpm test' }).kind).toBe('unknown');
    expect(parseStandardCheckFromTask({ objective: 'npm run lint' }).kind).toBe('unknown');
    expect(parseStandardCheckFromTask({ objective: 'sh -c "tsc --noEmit"' }).kind).toBe('unknown');
    expect(parseStandardCheckFromTask({ objective: 'Fix auth bug in src/auth.ts' }).kind).toBe(
      'unknown',
    );

    const ws = app.workSessions.createWorkSession({
      title: 'B3 fallback',
      goal: 'Unknown tasks fall back to model',
      cwd: dir,
      permissionMode: 'auto',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'SCRIPT_TASK',
      title: 'Run project script',
      objective: 'pnpm test',
      roleId: 'fixer',
    });
    const r = await app.sessionTasks.runTask(ws.id, 'SCRIPT_TASK');
    expect(spawnCount).toBe(0);
    expect(bridge.calls).toHaveLength(1);
    expect(r.agentRef).not.toBe('standard-check');
    expect(r.task.status).toBe('done');
  });

  it('B4: merges identical in-flight checks in same permission scope and isolates different scopes', async () => {
    const dir = await makeTempDir('orc-s188-b4-inflight-');
    const testFile = path.join(dir, 'tests/sample.test.ts');
    await fs.mkdir(path.dirname(testFile), { recursive: true });
    await fs.writeFile(testFile, 'export const t = 1;\n', 'utf8');

    const started = createDeferred();
    const release = createDeferred();
    let spawnCount = 0;

    const executor = new StandardCheckExecutor({
      processRunner: async (input: StandardCheckProcessInput) => {
        spawnCount += 1;
        if (spawnCount === 1) {
          started.resolve();
          await release.promise;
        }
        return {
          exitCode: 0,
          stdout: `passed ${input.args.join(' ')}`,
          stderr: '',
          timedOut: false,
          durationMs: 25,
        };
      },
    });

    const spec = {
      templateId: 'vitest_run' as const,
      args: ['run', 'tests/sample.test.ts'],
      inputFiles: ['tests/sample.test.ts'],
    };
    const baseCtx = {
      workSessionId: 'ws_1',
      domainId: 'dom_1',
      workspaceRoot: dir,
      permissionMode: 'auto' as const,
      effectiveRoleId: 'fixer' as const,
    };

    const p1 = executor.execute(spec, baseCtx);
    await started.promise;
    const p2 = executor.execute(spec, baseCtx);
    // Different session / permission scope MUST NOT merge with ws_1
    const pOtherSession = executor.execute(spec, { ...baseCtx, workSessionId: 'ws_2' });
    // Let p2 finish async permission check and attach to in-flight slot before p1 completes
    await new Promise((r) => setTimeout(r, 15));

    release.resolve();
    const [r1, r2, rOther] = await Promise.all([p1, p2, pOtherSession]);

    expect(spawnCount).toBe(2); // 1 for ws_1 (merged p1+p2), 1 for ws_2
    expect(r1.status).toBe('passed');
    expect(r1.dedupedInFlight).toBe(false);
    expect(r2.status).toBe('passed');
    expect(r2.dedupedInFlight).toBe(true);
    expect(rOther.status).toBe('passed');
    expect(rOther.dedupedInFlight).toBe(false);
  });

  it('B4: reuses proven session results, invalidates on file/config/lockfile/env/version change, rejects unproven or mid-run mutated cache, and always forces final full verify', async () => {
    const dir = await makeTempDir('orc-s188-b4-cache-');
    const srcFile = path.join(dir, 'src/math.ts');
    const cfgFile = path.join(dir, 'tsconfig.json');
    const lockFile = path.join(dir, 'pnpm-lock.yaml');
    await fs.mkdir(path.dirname(srcFile), { recursive: true });
    await fs.writeFile(srcFile, 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    await fs.writeFile(cfgFile, '{"compilerOptions":{"strict":true}}\n', 'utf8');
    await fs.writeFile(lockFile, 'lockfileVersion: 9.0\n', 'utf8');

    let spawnCount = 0;
    let mutateDuringNextRun = false;
    const executor = new StandardCheckExecutor({
      processRunner: async () => {
        spawnCount += 1;
        if (mutateDuringNextRun) {
          mutateDuringNextRun = false;
          await fs.writeFile(
            srcFile,
            'export const add = (a: number, b: number) => a + b + 1;\n',
            'utf8',
          );
        }
        return { exitCode: 0, stdout: '0 errors', stderr: '', timedOut: false, durationMs: 10 };
      },
    });

    const ctx = {
      workSessionId: 'ws_cache',
      domainId: 'dom_cache',
      workspaceRoot: dir,
      permissionMode: 'auto' as const,
      effectiveRoleId: 'fixer' as const,
      toolVersionOverride: 'node:v22|typescript@5.8.2',
    };
    const spec = {
      templateId: 'tsc_noemit' as const,
      args: ['--noEmit'],
      inputFiles: ['src/math.ts'],
    };

    // 1. Initial execution -> miss, cached
    const r1 = await executor.execute(spec, ctx);
    expect(r1.status).toBe('passed');
    expect(r1.cacheHit).toBe(false);
    expect(r1.fingerprint?.proofComplete).toBe(true);
    expect(spawnCount).toBe(1);

    // 2. Identical check in same session -> cache hit
    const r2 = await executor.execute(spec, ctx);
    expect(r2.status).toBe('passed');
    expect(r2.cacheHit).toBe(true);
    expect(spawnCount).toBe(1);

    // 3. Forced final full verify MUST bypass cache without skipping assertions
    const rFinal = await executor.execute({ ...spec, isFinalVerification: true }, ctx);
    expect(rFinal.status).toBe('passed');
    expect(rFinal.cacheHit).toBe(false);
    expect(rFinal.forcedFullVerify).toBe(true);
    expect(spawnCount).toBe(2);

    // 4. Uncommitted input file modification -> invalidates cache immediately
    await fs.writeFile(srcFile, 'export const add = (a: number, b: number) => a + b + 0;\n', 'utf8');
    const rFileChanged = await executor.execute(spec, ctx);
    expect(rFileChanged.cacheHit).toBe(false);
    expect(spawnCount).toBe(3);

    // 5. Config change -> invalidates cache
    await fs.writeFile(cfgFile, '{"compilerOptions":{"strict":true,"noUncheckedIndexedAccess":true}}\n', 'utf8');
    const rCfgChanged = await executor.execute(spec, ctx);
    expect(rCfgChanged.cacheHit).toBe(false);
    expect(spawnCount).toBe(4);

    // 6. Lockfile change -> invalidates cache
    await fs.writeFile(lockFile, 'lockfileVersion: 9.1\n', 'utf8');
    const rLockChanged = await executor.execute(spec, ctx);
    expect(rLockChanged.cacheHit).toBe(false);
    expect(spawnCount).toBe(5);

    // 7. Env fingerprint change -> invalidates cache
    const rEnvChanged = await executor.execute(
      { ...spec, extraEnv: { CUSTOM_MODE: 'strict' } },
      ctx,
    );
    expect(rEnvChanged.cacheHit).toBe(false);
    expect(spawnCount).toBe(6);

    // 8. Tool version change -> invalidates cache
    const rVerChanged = await executor.execute(spec, {
      ...ctx,
      toolVersionOverride: 'node:v22|typescript@5.9.0',
    });
    expect(rVerChanged.cacheHit).toBe(false);
    expect(spawnCount).toBe(7);

    // 9. Incomplete/unknown input proof (empty explicit inputFiles) -> NEVER cached
    const rUnproven1 = await executor.execute({ ...spec, inputFiles: [] }, ctx);
    const rUnproven2 = await executor.execute({ ...spec, inputFiles: [] }, ctx);
    expect(rUnproven1.fingerprint?.proofComplete).toBe(false);
    expect(rUnproven1.cacheHit).toBe(false);
    expect(rUnproven2.cacheHit).toBe(false);
    expect(spawnCount).toBe(9);

    // 10. File mutated mid-run -> marked changedDuringRun and NOT cached
    mutateDuringNextRun = true;
    await fs.writeFile(srcFile, 'export const add = (a: number, b: number) => a + b + 2;\n', 'utf8');
    const rMidRun = await executor.execute(spec, ctx);
    expect(rMidRun.changedDuringRun).toBe(true);
    expect(spawnCount).toBe(10);
    const rAfterMidRun = await executor.execute(spec, ctx);
    expect(rAfterMidRun.cacheHit).toBe(false);
    expect(spawnCount).toBe(11);
  });

  it('B3 + B4: honors ORC_EXP_STANDARD_CHECK=0 and ORC_EXP_INCREMENTAL_VERIFY=0 rollback switches', async () => {
    expect(resolveStandardCheckEnabled({ env: {} })).toBe(true);
    expect(resolveStandardCheckEnabled({ env: { ORC_EXP_STANDARD_CHECK: '0' } })).toBe(false);
    expect(resolveIncrementalVerifyEnabled({ env: {} })).toBe(true);
    expect(resolveIncrementalVerifyEnabled({ env: { ORC_EXP_INCREMENTAL_VERIFY: '0' } })).toBe(
      false,
    );

    const dir = await makeTempDir('orc-s188-b3b4-rb-');
    const jsPath = path.join(dir, 'src/a.js');
    await fs.mkdir(path.dirname(jsPath), { recursive: true });
    await fs.writeFile(jsPath, 'export const a = 1;\n', 'utf8');

    // 1. ORC_EXP_STANDARD_CHECK=0 -> routes check task to normal model worker
    let spawnDisabled = 0;
    const bridge = new FakeBridge(async () => ({ text: '## Summary\nHandled by model.' }));
    const appDisabled = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_STANDARD_CHECK: '0' },
      standardCheckProcessRunner: async () => {
        spawnDisabled += 1;
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 1 };
      },
    });
    openApps.push(appDisabled);
    seedProviders(appDisabled);

    const ws1 = appDisabled.workSessions.createWorkSession({
      title: 'Rollback B3',
      goal: 'B3 off',
      cwd: dir,
      permissionMode: 'auto',
    });
    appDisabled.sessionTasks.upsertTask('work_session', ws1.id, {
      key: 'CHK',
      title: 'Syntax check',
      objective: 'node --check src/a.js',
      roleId: 'fixer',
    });
    const resOff = await appDisabled.sessionTasks.runTask(ws1.id, 'CHK');
    expect(spawnDisabled).toBe(0);
    expect(bridge.calls).toHaveLength(1);
    expect(resOff.agentRef).not.toBe('standard-check');

    // 2. ORC_EXP_INCREMENTAL_VERIFY=0 -> never uses cache, always executes fresh
    let spawnNoInc = 0;
    const execNoInc = new StandardCheckExecutor({
      env: { ORC_EXP_INCREMENTAL_VERIFY: '0' },
      processRunner: async () => {
        spawnNoInc += 1;
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 1 };
      },
    });
    const spec = { templateId: 'node_check_syntax' as const, args: ['src/a.js'] };
    const ctx = {
      workSessionId: 'ws_rb',
      domainId: 'dom_rb',
      workspaceRoot: dir,
      permissionMode: 'auto' as const,
      effectiveRoleId: 'fixer' as const,
    };
    const inc1 = await execNoInc.execute(spec, ctx);
    const inc2 = await execNoInc.execute(spec, ctx);
    expect(inc1.cacheHit).toBe(false);
    expect(inc2.cacheHit).toBe(false);
    expect(spawnNoInc).toBe(2);
  });

  it('B4: never serves stale sessionCacheByKey results for git_readonly_inspect after git add / git commit', async () => {
    const dir = await makeTempDir('orc-s188-b4-git-cache-');
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
    await fs.writeFile(path.join(dir, 'README.md'), 'initial\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    const executor = new StandardCheckExecutor();
    const ctx = {
      workSessionId: 'ws_git_fresh',
      domainId: 'dom_git_fresh',
      workspaceRoot: dir,
      permissionMode: 'auto' as const,
      effectiveRoleId: 'explorer' as const,
    };

    // Modify working-tree file -> untracked/modified before git add
    await fs.writeFile(path.join(dir, 'README.md'), 'modified\n', 'utf8');
    const beforeAdd = await executor.execute(
      { templateId: 'git_readonly_inspect', args: ['status', '--porcelain'] },
      ctx,
    );
    expect(beforeAdd.status).toBe('passed');
    expect(beforeAdd.cacheHit).toBe(false);
    expect(beforeAdd.fingerprint?.proofComplete).toBe(false);
    expect(beforeAdd.redactedLog).toContain('M README.md');

    const headBefore = await executor.execute(
      { templateId: 'git_readonly_inspect', args: ['rev-parse', '--short', 'HEAD'] },
      ctx,
    );
    expect(headBefore.status).toBe('passed');
    expect(headBefore.cacheHit).toBe(false);

    // Stage file (git add does NOT change working-tree file contents!)
    execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
    const afterAdd = await executor.execute(
      { templateId: 'git_readonly_inspect', args: ['diff', '--cached', '--name-only'] },
      ctx,
    );
    expect(afterAdd.status).toBe('passed');
    expect(afterAdd.cacheHit).toBe(false);
    expect(afterAdd.redactedLog).toContain('README.md');

    // Commit file (git commit changes HEAD & index without changing working-tree file contents!)
    execFileSync('git', ['commit', '-m', 'update readme'], { cwd: dir, stdio: 'ignore' });
    const afterCommitStatus = await executor.execute(
      { templateId: 'git_readonly_inspect', args: ['status', '--porcelain'] },
      ctx,
    );
    expect(afterCommitStatus.status).toBe('passed');
    expect(afterCommitStatus.cacheHit).toBe(false);
    expect(afterCommitStatus.redactedLog).toBe('');

    const headAfter = await executor.execute(
      { templateId: 'git_readonly_inspect', args: ['rev-parse', '--short', 'HEAD'] },
      ctx,
    );
    expect(headAfter.status).toBe('passed');
    expect(headAfter.cacheHit).toBe(false);
    expect(headAfter.redactedLog).not.toBe(headBefore.redactedLog);
  });

  it('B3: enforces resolveEffectiveRolePermission for read-only roles under ask mode and blocks execution-hijack env keys in extraEnv', async () => {
    const dir = await makeTempDir('orc-s188-b3-env-role-');
    const jsPath = path.join(dir, 'src/ok.js');
    await fs.mkdir(path.dirname(jsPath), { recursive: true });
    await fs.writeFile(jsPath, 'export const ok = 1;\n', 'utf8');

    let seenEnv: Readonly<Record<string, string>> | undefined;
    let askedCount = 0;
    const executor = new StandardCheckExecutor({
      env: { PATH: '/usr/bin:/bin' },
      processRunner: async (input) => {
        seenEnv = input.env;
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 3 };
      },
    });

    // 1. Read-only role under `ask` mode MUST enforce `readonly` via resolveEffectiveRolePermission:
    //    non-readonly-allowlisted commands (e.g. node --check) are strictly denied without prompting onAskPermission,
    //    even if onAskPermission would return allow_once.
    const deniedForReadOnly = await executor.execute(
      { templateId: 'node_check_syntax', args: ['src/ok.js'] },
      {
        workSessionId: 'ws_ro_ask',
        domainId: 'dom_ro_ask',
        workspaceRoot: dir,
        permissionMode: 'ask',
        effectiveRoleId: 'explorer',
        onAskPermission: async () => {
          askedCount += 1;
          return 'allow_once';
        },
      },
    );
    expect(deniedForReadOnly.status).toBe('denied');
    expect(deniedForReadOnly.executed).toBe(false);
    expect(askedCount).toBe(0);

    // 2. Read-only allowlisted command (git status) passes under `explorer` + `ask` mode,
    //    and execution-hijack env keys in extraEnv are strictly stripped.
    const res = await executor.execute(
      {
        templateId: 'git_readonly_inspect',
        args: ['status', '--porcelain'],
        extraEnv: {
          NODE_OPTIONS: '--require=/tmp/evil.js',
          LD_PRELOAD: '/tmp/evil.so',
          DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
          GIT_SSH_COMMAND: 'sh -c evil',
          GIT_EXEC_PATH: '/tmp/evil-git',
          PATH: '/tmp/evil-bin',
          CUSTOM_SAFE_FLAG: 'yes',
        },
      },
      {
        workSessionId: 'ws_ro_ask',
        domainId: 'dom_ro_ask',
        workspaceRoot: dir,
        permissionMode: 'ask',
        effectiveRoleId: 'explorer',
        onAskPermission: async () => {
          askedCount += 1;
          return 'deny';
        },
      },
    );

    expect(res.status).toBe('passed');
    expect(askedCount).toBe(0);
    expect(seenEnv?.['NODE_OPTIONS']).toBeUndefined();
    expect(seenEnv?.['LD_PRELOAD']).toBeUndefined();
    expect(seenEnv?.['DYLD_INSERT_LIBRARIES']).toBeUndefined();
    expect(seenEnv?.['GIT_SSH_COMMAND']).toBeUndefined();
    expect(seenEnv?.['GIT_EXEC_PATH']).toBeUndefined();
    expect(seenEnv?.['PATH']).toBe('/usr/bin:/bin');
    expect(seenEnv?.['CUSTOM_SAFE_FLAG']).toBe('yes');
  });
});

import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseStandardCheckFromTask,
  StandardCheckExecutor,
  type StandardCheckProcessInput,
} from '../src/app/standard-check-executor.js';
import { validateAcceptanceSpec } from '../src/domain/acceptance-spec.js';
import { classifyReadOnlyShellCommand } from '../src/domain/readonly-shell.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-261 Phase 3: StandardCheckExecutor push-filename false-positive fix & new zero-LLM templates', () => {
  describe('1. FORBIDDEN_COMMIT_PUSH_DEPLOY_RE false-positive fix', () => {
    it('accepts vitest_run, tsc_noemit, and node_check_syntax file paths containing push/merge/commit/clean/tag/release', () => {
      const directiveCases = [
        'standard_check: vitest_run tests/s261-push-lock-and-worktree-reconcile.test.ts',
        'standard_check: vitest_run tests/commit-merge-clean-tag-release.test.ts',
        'standard_check: vitest_run tests/s261-push-lock.test.ts -t push-lock',
        'standard_check: tsc_noemit -p tsconfig.release.json',
        'standard_check: tsc_noemit --project packages/merge/tsconfig.json',
        'standard_check: node_check_syntax --check scripts/clean-tag-release.mjs',
      ];

      for (const objective of directiveCases) {
        const parsed = parseStandardCheckFromTask({ objective });
        expect(parsed.kind, `expected matched for: ${objective}`).toBe('matched');
      }

      const jsonVitest = parseStandardCheckFromTask({
        objective: [
          '```standard-check',
          JSON.stringify({
            templateId: 'vitest_run',
            args: [
              'tests/s261-push-lock-and-worktree-reconcile.test.ts',
              '--testNamePattern',
              'blocks concurrent push and merge cleanly on release tag',
            ],
          }),
          '```',
        ].join('\n'),
      });
      expect(jsonVitest.kind).toBe('matched');
      if (jsonVitest.kind === 'matched') {
        expect(jsonVitest.spec.templateId).toBe('vitest_run');
        expect(jsonVitest.spec.args).toContain('tests/s261-push-lock-and-worktree-reconcile.test.ts');
      }

      const jsonTsc = parseStandardCheckFromTask({
        objective: '```standard-check\n{"templateId":"tsc_noemit","args":["--project","tsconfig.release.json"]}\n```',
      });
      expect(jsonTsc.kind).toBe('matched');

      const jsonNode = parseStandardCheckFromTask({
        objective: '```standard-check\n{"templateId":"node_check_syntax","args":["--check","scripts/commit-clean.cjs"]}\n```',
      });
      expect(jsonNode.kind).toBe('matched');
    });

    it('executes vitest_run, tsc_noemit, and node_check_syntax with push/release/clean paths end-to-end', async () => {
      const dir = await makeTempDir('orc-s261-paths-');
      await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
      await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });
      await fs.writeFile(
        path.join(dir, 'tests/s261-push-lock-and-worktree-reconcile.test.ts'),
        'export {};\n',
        'utf8',
      );
      await fs.writeFile(path.join(dir, 'tsconfig.release.json'), '{}\n', 'utf8');
      await fs.writeFile(path.join(dir, 'scripts/clean-tag.mjs'), 'export const ok = true;\n', 'utf8');

      const calls: StandardCheckProcessInput[] = [];
      const executor = new StandardCheckExecutor({
        processRunner: async (input) => {
          calls.push(input);
          return { exitCode: 0, stdout: 'ok\n', stderr: '', timedOut: false, durationMs: 12 };
        },
      });
      const ctx = {
        workSessionId: 'ws_s261_paths',
        domainId: 'dom_s261',
        workspaceRoot: dir,
        permissionMode: 'auto' as const,
        effectiveRoleId: 'fixer' as const,
      };

      const vRes = await executor.execute(
        {
          templateId: 'vitest_run',
          args: [
            'tests/s261-push-lock-and-worktree-reconcile.test.ts',
            '-t',
            'serializes push lock and merge cleanly',
          ],
        },
        ctx,
      );
      expect(vRes.status).toBe('passed');
      expect(vRes.templateId).toBe('vitest_run');

      const tRes = await executor.execute(
        { templateId: 'tsc_noemit', args: ['-p', 'tsconfig.release.json'] },
        ctx,
      );
      expect(tRes.status).toBe('passed');

      const nRes = await executor.execute(
        { templateId: 'node_check_syntax', args: ['--check', 'scripts/clean-tag.mjs'] },
        ctx,
      );
      expect(nRes.status).toBe('passed');
      expect(calls).toHaveLength(3);
    });

    it('still strictly rejects mutating git subcommands, bare forbidden tokens, shell metacharacters, and forbidden script runners', async () => {
      const rejectedDirectives = [
        'standard_check: git_readonly_inspect push origin main',
        'standard_check: git_readonly_inspect commit -m bad',
        'standard_check: git_readonly_inspect merge main',
        'standard_check: git_readonly_inspect rebase main',
        'standard_check: git_readonly_inspect reset --hard',
        'standard_check: git_readonly_inspect checkout main',
        'standard_check: git_readonly_inspect clean -fd',
        'standard_check: git_readonly_inspect tag v1.0.0',
        'standard_check: vitest_run push origin main',
        'standard_check: vitest_run tests/s261-push-lock.test.ts; rm -rf /',
        'standard_check: vitest_run tests/s261-push-lock.test.ts && git push',
        '```standard-check\n{"templateId":"git_readonly_inspect","args":["push","origin","main"]}\n```',
        '```standard-check\n{"templateId":"vitest_run","args":["tests/push.test.ts","--clean"]}\n```',
        '```standard-check\n{"templateId":"vitest_run","args":["tests/push.test.ts","-t","ok;rm -rf /"]}\n```',
      ];

      for (const objective of rejectedDirectives) {
        const parsed = parseStandardCheckFromTask({ objective });
        expect(parsed.kind, `expected rejected for: ${objective}`).toBe('rejected');
      }

      // Forbidden script runners still return unknown (never executed by StandardCheckExecutor)
      for (const runner of ['npm run build', 'pnpm test', 'sh -c "tsc --noEmit"', 'bash -c "git status"']) {
        const parsed = parseStandardCheckFromTask({ objective: runner });
        expect(parsed.kind, `expected unknown for runner: ${runner}`).toBe('unknown');
      }

      // Direct execute() also rejects mutating git_readonly_inspect subcommands with templateId in reason
      const dir = await makeTempDir('orc-s261-git-deny-');
      const executor = new StandardCheckExecutor({
        processRunner: async () => {
          throw new Error('processRunner should not be invoked for denied check');
        },
      });
      const res = await executor.execute(
        { templateId: 'git_readonly_inspect', args: ['push', 'origin', 'main'] },
        {
          workSessionId: 'ws_s261_deny',
          domainId: 'dom_s261',
          workspaceRoot: dir,
          permissionMode: 'auto',
          effectiveRoleId: 'fixer',
        },
      );
      expect(res.status).toBe('denied');
      expect(res.executed).toBe(false);
      expect(res.templateId).toBe('git_readonly_inspect');
      expect(res.reason).toContain('git_readonly_inspect');
    });
  });

  describe('2. secret_scan template', () => {
    it('parses secret_scan directives, validates contained paths & read-only flags, and rejects unsafe args', async () => {
      const dir = await makeTempDir('orc-s261-secret-');
      await fs.mkdir(path.join(dir, 'src'), { recursive: true });
      await fs.writeFile(path.join(dir, 'src/push-lock.ts'), 'export const x = 1;\n', 'utf8');

      expect(parseStandardCheckFromTask({ objective: 'standard_check: secret_scan' }).kind).toBe('matched');
      expect(parseStandardCheckFromTask({ objective: 'standard_check: secret_scan --changed' }).kind).toBe('matched');
      expect(parseStandardCheckFromTask({ objective: 'standard_check: secret_scan src/push-lock.ts' }).kind).toBe('matched');
      expect(parseStandardCheckFromTask({ objective: 'grepom scan --changed' }).kind).toBe('matched');
      expect(parseStandardCheckFromTask({ objective: 'standard_check: secret_scan push' }).kind).toBe('rejected');

      const seenInputs: StandardCheckProcessInput[] = [];
      const executor = new StandardCheckExecutor({
        processRunner: async (input) => {
          seenInputs.push(input);
          return { exitCode: 0, stdout: '0 findings\n', stderr: '', timedOut: false, durationMs: 25 };
        },
      });
      const ctx = {
        workSessionId: 'ws_s261_secret',
        domainId: 'dom_s261',
        workspaceRoot: dir,
        permissionMode: 'auto' as const,
        effectiveRoleId: 'fixer' as const,
      };

      const res = await executor.execute(
        { templateId: 'secret_scan', args: ['--changed', '--format', 'json', 'src/push-lock.ts'] },
        ctx,
      );
      expect(res.status).toBe('passed');
      expect(res.templateId).toBe('secret_scan');
      expect(seenInputs).toHaveLength(1);
      expect(seenInputs[0]!.command).toBe('grepom');
      expect(seenInputs[0]!.args).toEqual([
        'scan',
        '-p',
        '.',
        '--files',
        'src/push-lock.ts',
        '--changed',
        '--format',
        'json',
      ]);

      // Reject write/config/escape flags
      const badOutput = await executor.execute(
        { templateId: 'secret_scan', args: ['--output', 'out.txt'] },
        ctx,
      );
      expect(badOutput.status).toBe('denied');
      expect(badOutput.reason).toContain('secret_scan');

      const badEscape = await executor.execute(
        { templateId: 'secret_scan', args: ['-p', '../outside'] },
        ctx,
      );
      expect(badEscape.status).toBe('denied');
      expect(badEscape.reason).toContain('escapes workspace root');
    });

    it('returns clear actionable diagnostic when grepom binary is missing (ENOENT)', async () => {
      const dir = await makeTempDir('orc-s261-secret-enoent-');
      const executor = new StandardCheckExecutor({
        processRunner: async () => ({
          exitCode: null,
          stdout: '',
          stderr: 'spawn grepom ENOENT',
          timedOut: false,
          durationMs: 7,
        }),
      });

      const res = await executor.execute(
        { templateId: 'secret_scan' },
        {
          workSessionId: 'ws_s261_enoent',
          domainId: 'dom_s261',
          workspaceRoot: dir,
          permissionMode: 'auto',
          effectiveRoleId: 'fixer',
        },
      );
      expect(res.status).toBe('failed');
      expect(res.templateId).toBe('secret_scan');
      expect(res.exitCode).toBeNull();
      expect(res.reason).toContain('secret_scan');
      expect(res.reason).toContain('grepom');
      expect(res.reason).toContain('duration=7ms');
    });
  });

  describe('3. git_delivery_audit template', () => {
    it('parses and rejects any arguments on git_delivery_audit', async () => {
      expect(parseStandardCheckFromTask({ objective: 'standard_check: git_delivery_audit' }).kind).toBe('matched');
      expect(
        parseStandardCheckFromTask({
          objective: '```standard-check\n{"templateId":"git_delivery_audit"}\n```',
        }).kind,
      ).toBe('matched');
      expect(parseStandardCheckFromTask({ objective: 'standard_check: git_delivery_audit push' }).kind).toBe('rejected');

      const dir = await makeTempDir('orc-s261-audit-deny-');
      const executor = new StandardCheckExecutor({
        processRunner: async () => {
          throw new Error('should not execute');
        },
      });
      const denied = await executor.execute(
        { templateId: 'git_delivery_audit', args: ['--all'] },
        {
          workSessionId: 'ws_s261_audit_deny',
          domainId: 'dom_s261',
          workspaceRoot: dir,
          permissionMode: 'readonly',
          effectiveRoleId: 'reviewer',
        },
      );
      expect(denied.status).toBe('denied');
      expect(denied.templateId).toBe('git_delivery_audit');
      expect(denied.reason).toContain('git_delivery_audit');
    });

    it('runs read-only consolidated git audit against a real temp git repo without mutating state', async () => {
      const dir = await makeTempDir('orc-s261-audit-repo-');
      runGit(dir, ['init', '-b', 'feat/s261-test']);
      await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
      runGit(dir, ['add', 'README.md']);
      runGit(dir, ['commit', '-m', 'init']);
      runGit(dir, ['remote', 'add', 'origin', 'https://example.invalid/repo.git']);
      // Add one untracked file to test dirty_count
      await fs.writeFile(path.join(dir, 'untracked.txt'), 'dirty\n', 'utf8');

      const statusBefore = runGit(dir, ['status', '--porcelain']);
      const executor = new StandardCheckExecutor();
      const res = await executor.execute(
        { templateId: 'git_delivery_audit' },
        {
          workSessionId: 'ws_s261_audit_real',
          domainId: 'dom_s261',
          workspaceRoot: dir,
          permissionMode: 'readonly',
          effectiveRoleId: 'reviewer',
        },
      );

      expect(res.status).toBe('passed');
      expect(res.templateId).toBe('git_delivery_audit');
      expect(res.exitCode).toBe(0);
      expect(res.command).toContain('git rev-parse --abbrev-ref HEAD');
      expect(res.command).toContain('git status --short --branch');
      expect(res.command).toContain("git rev-list --left-right --count '@{u}...HEAD'");
      expect(res.command).toContain('git remote -v');
      expect(res.redactedLog).toContain('[git_delivery_audit]');
      expect(res.redactedLog).toContain('branch: feat/s261-test');
      expect(res.redactedLog).toContain('dirty_count: 1');
      expect(res.redactedLog).toContain('upstream: none');
      expect(res.redactedLog).toContain('ahead: n/a');
      expect(res.redactedLog).toContain('behind: n/a');
      expect(res.redactedLog).toContain('remotes: origin');
      // Never mutates git state
      expect(runGit(dir, ['status', '--porcelain'])).toBe(statusBefore);
    });

    it('reports ahead/behind counts when upstream is configured (mocked runner)', async () => {
      const dir = await makeTempDir('orc-s261-audit-mock-');
      const invokedArgs: string[][] = [];
      const executor = new StandardCheckExecutor({
        processRunner: async (input) => {
          invokedArgs.push([...input.args]);
          if (input.args[0] === 'rev-parse') {
            return { exitCode: 0, stdout: 'feat/demo\n', stderr: '', timedOut: false, durationMs: 4 };
          }
          if (input.args[0] === 'status') {
            return { exitCode: 0, stdout: '## feat/demo...origin/feat/demo [ahead 2, behind 1]\n', stderr: '', timedOut: false, durationMs: 5 };
          }
          if (input.args[0] === 'rev-list') {
            return { exitCode: 0, stdout: '1\t2\n', stderr: '', timedOut: false, durationMs: 4 };
          }
          if (input.args[0] === 'remote') {
            return {
              exitCode: 0,
              stdout: 'origin\thttps://example.invalid/orc.git (fetch)\norigin\thttps://example.invalid/orc.git (push)\n',
              stderr: '',
              timedOut: false,
              durationMs: 3,
            };
          }
          return { exitCode: 1, stdout: '', stderr: 'unexpected', timedOut: false, durationMs: 1 };
        },
      });

      const res = await executor.execute(
        { templateId: 'git_delivery_audit' },
        {
          workSessionId: 'ws_s261_audit_mock',
          domainId: 'dom_s261',
          workspaceRoot: dir,
          permissionMode: 'auto',
          effectiveRoleId: 'fixer',
        },
      );

      expect(res.status).toBe('passed');
      expect(res.redactedLog).toContain('branch: feat/demo');
      expect(res.redactedLog).toContain('dirty_count: 0');
      expect(res.redactedLog).toContain('upstream: configured');
      expect(res.redactedLog).toContain('ahead: 2');
      expect(res.redactedLog).toContain('behind: 1');
      expect(res.redactedLog).toContain('remotes: origin');
      expect(invokedArgs).toEqual([
        ['rev-parse', '--abbrev-ref', 'HEAD'],
        ['status', '--short', '--branch'],
        ['rev-list', '--left-right', '--count', '@{u}...HEAD'],
        ['remote', '-v'],
      ]);
    });
  });

  describe('4. build_check template', () => {
    it('parses, validates, executes local tsc build check safely, and reports structured failure observability', async () => {
      const dir = await makeTempDir('orc-s261-build-');
      await fs.writeFile(path.join(dir, 'tsconfig.json'), '{"compilerOptions":{"noEmit":true}}\n', 'utf8');
      await fs.writeFile(path.join(dir, 'tsconfig.release.json'), '{"extends":"./tsconfig.json"}\n', 'utf8');

      expect(parseStandardCheckFromTask({ objective: 'standard_check: build_check' }).kind).toBe('matched');
      expect(
        parseStandardCheckFromTask({ objective: 'standard_check: build_check -p tsconfig.release.json' }).kind,
      ).toBe('matched');
      expect(parseStandardCheckFromTask({ objective: 'standard_check: build_check clean' }).kind).toBe('rejected');

      const seenInputs: StandardCheckProcessInput[] = [];
      let nextExitCode = 0;
      const executor = new StandardCheckExecutor({
        processRunner: async (input) => {
          seenInputs.push(input);
          if (nextExitCode !== 0) {
            return {
              exitCode: nextExitCode,
              stdout: "src/index.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.\n",
              stderr: '',
              timedOut: false,
              durationMs: 42,
            };
          }
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 30 };
        },
      });
      const ctx = {
        workSessionId: 'ws_s261_build',
        domainId: 'dom_s261',
        workspaceRoot: dir,
        permissionMode: 'auto' as const,
        effectiveRoleId: 'fixer' as const,
      };

      // Default uses tsconfig.json with isolated temp --outDir and --incremental false (cleaned up after run)
      const okDefault = await executor.execute({ templateId: 'build_check' }, ctx);
      expect(okDefault.status).toBe('passed');
      expect(okDefault.templateId).toBe('build_check');
      const defaultArgs = seenInputs[0]!.args;
      expect(defaultArgs.slice(0, 3)).toEqual(['--project', 'tsconfig.json', '--outDir']);
      const tmpOutDir0 = defaultArgs[3]!;
      expect(tmpOutDir0).toContain('orc-build-check-');
      expect(defaultArgs.slice(4)).toEqual(['--incremental', 'false']);
      expect(fsSync.existsSync(tmpOutDir0)).toBe(false);

      // Explicit tsconfig with 'release' in filename
      const okCustom = await executor.execute(
        { templateId: 'build_check', args: ['-p', 'tsconfig.release.json', '--pretty', 'false'] },
        ctx,
      );
      expect(okCustom.status).toBe('passed');
      expect(seenInputs[1]!.args.slice(0, 5)).toEqual([
        '--project',
        'tsconfig.release.json',
        '--pretty',
        'false',
        '--outDir',
      ]);
      expect(fsSync.existsSync(seenInputs[1]!.args[5]!)).toBe(false);

      // Explicit --noEmit runs without creating a temp outDir
      const okNoEmit = await executor.execute(
        { templateId: 'build_check', args: ['--noEmit'] },
        ctx,
      );
      expect(okNoEmit.status).toBe('passed');
      expect(seenInputs[2]!.args).toEqual(['--project', 'tsconfig.json', '--noEmit']);

      // Unsafe flags rejected
      const badFlag = await executor.execute(
        { templateId: 'build_check', args: ['--outDir', 'dist'] },
        ctx,
      );
      expect(badFlag.status).toBe('denied');
      expect(badFlag.reason).toContain('build_check');

      const badNonJson = await executor.execute(
        { templateId: 'build_check', args: ['-p', 'src/index.ts'] },
        ctx,
      );
      expect(badNonJson.status).toBe('denied');

      // Failure reports templateId, exit code, and duration clearly
      nextExitCode = 2;
      const failed = await executor.execute({ templateId: 'build_check' }, ctx);
      expect(failed.status).toBe('failed');
      expect(failed.templateId).toBe('build_check');
      expect(failed.exitCode).toBe(2);
      expect(failed.durationMs).toBe(42);
      expect(failed.reason).toContain('Standard check exited with code 2.');
      expect(failed.reason).toContain('template=build_check');
      expect(failed.reason).toContain('duration=42ms');
    });

    it('denies build_check when tsconfig.json is missing and no --project is supplied', async () => {
      const dir = await makeTempDir('orc-s261-build-missing-');
      const executor = new StandardCheckExecutor({
        processRunner: async () => {
          throw new Error('should not execute');
        },
      });
      const res = await executor.execute(
        { templateId: 'build_check' },
        {
          workSessionId: 'ws_s261_build_missing',
          domainId: 'dom_s261',
          workspaceRoot: dir,
          permissionMode: 'auto',
          effectiveRoleId: 'fixer',
        },
      );
      expect(res.status).toBe('denied');
      expect(res.reason).toContain('build_check');
      expect(res.reason).toContain('tsconfig.json');
    });

    it('F-1: real tsc build_check with outDir/declaration/sourceMap never dirties git working tree', async () => {
      const dir = await makeTempDir('orc-s261-real-build-');
      runGit(dir, ['init', '-b', 'main']);
      await fs.mkdir(path.join(dir, 'src'), { recursive: true });
      await fs.writeFile(
        path.join(dir, 'src/index.ts'),
        'export function add(a: number, b: number): number { return a + b; }\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              strict: true,
              outDir: 'dist',
              declaration: true,
              sourceMap: true,
            },
            include: ['src/**/*.ts'],
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-m', 'init']);

      const localBinDir = path.resolve(process.cwd(), 'node_modules', '.bin');
      const executor = new StandardCheckExecutor({
        env: {
          ...process.env,
          PATH: `${localBinDir}:${process.env['PATH'] ?? ''}`,
        },
      });

      const res = await executor.execute(
        { templateId: 'build_check' },
        {
          workSessionId: 'ws_s261_real_build',
          domainId: 'dom_s261',
          workspaceRoot: dir,
          permissionMode: 'auto',
          effectiveRoleId: 'fixer',
        },
      );

      expect(res.status).toBe('passed');
      expect(res.exitCode).toBe(0);
      expect(runGit(dir, ['status', '--porcelain']).trim()).toBe('');
      expect(fsSync.existsSync(path.join(dir, 'dist'))).toBe(false);
      expect(fsSync.existsSync(path.join(dir, 'tsconfig.tsbuildinfo'))).toBe(false);
    });
  });

  describe('5. F-3 & F-5: readonly-shell grepom, acceptanceSpec, Path 3 non-hijack, and relativeCwd fingerprint', () => {
    it('F-3: readonly-shell allows strictly read-only grepom scan and rejects write flags / non-scan subcommands', async () => {
      expect(classifyReadOnlyShellCommand('grepom scan').allowed).toBe(true);
      expect(classifyReadOnlyShellCommand('grepom scan -p . --changed --format json').allowed).toBe(true);
      expect(classifyReadOnlyShellCommand('grepom scan -p . --files src/a.ts --strict --show-ignored').allowed).toBe(true);
      expect(classifyReadOnlyShellCommand('grepom scan --history src/app').allowed).toBe(true);

      expect(classifyReadOnlyShellCommand('grepom push').allowed).toBe(false);
      expect(classifyReadOnlyShellCommand('grepom commit').allowed).toBe(false);
      expect(classifyReadOnlyShellCommand('grepom sync').allowed).toBe(false);
      expect(classifyReadOnlyShellCommand('grepom scan -o out.json').allowed).toBe(false);
      expect(classifyReadOnlyShellCommand('grepom scan --output out.txt').allowed).toBe(false);
      expect(classifyReadOnlyShellCommand('grepom scan --fix').allowed).toBe(false);
      expect(classifyReadOnlyShellCommand('grepom scan --gitleaks-config rules.toml').allowed).toBe(false);
      expect(classifyReadOnlyShellCommand('grepom scan -p . ; rm -rf /').allowed).toBe(false);

      // secret_scan executes cleanly under readonly role permission policy
      const dir = await makeTempDir('orc-s261-ro-secret-');
      const executor = new StandardCheckExecutor({
        processRunner: async () => ({
          exitCode: 0,
          stdout: '0 findings\n',
          stderr: '',
          timedOut: false,
          durationMs: 10,
        }),
      });
      const roRes = await executor.execute(
        { templateId: 'secret_scan', args: ['--changed'] },
        {
          workSessionId: 'ws_s261_ro_secret',
          domainId: 'dom_s261',
          workspaceRoot: dir,
          permissionMode: 'readonly',
          effectiveRoleId: 'reviewer',
        },
      );
      expect(roRes.status).toBe('passed');
    });

    it('F-3: validateAcceptanceSpec accepts secret_scan, git_delivery_audit, and build_check', () => {
      const validated = validateAcceptanceSpec({
        version: 1,
        kind: 'verification',
        checks: [
          { id: 'secrets', templateId: 'secret_scan', args: ['--changed'] },
          { id: 'git_audit', templateId: 'git_delivery_audit' },
          { id: 'build', templateId: 'build_check' },
        ],
      });
      expect(validated.ok).toBe(true);
      if (validated.ok) {
        expect(validated.spec.checks?.map((c) => c.templateId)).toEqual([
          'secret_scan',
          'git_delivery_audit',
          'build_check',
        ]);
      }
    });

    it('F-5: Path 3 does not hijack unprefixed grepom scan with unsupported flags', () => {
      expect(parseStandardCheckFromTask({ objective: 'grepom scan --changed' }).kind).toBe('matched');
      expect(parseStandardCheckFromTask({ objective: 'grepom scan --gitleaks-config rules.toml' }).kind).toBe(
        'unknown',
      );
      expect(parseStandardCheckFromTask({ objective: 'grepom scan -o report.json' }).kind).toBe('unknown');
      expect(parseStandardCheckFromTask({ objective: 'grepom scan --output report.json' }).kind).toBe('unknown');
    });

    it('F-5: referencedFiles under relativeCwd are normalized relative to workspaceRoot for fingerprinting', async () => {
      const dir = await makeTempDir('orc-s261-relcwd-');
      const subDir = path.join(dir, 'packages', 'sub');
      await fs.mkdir(subDir, { recursive: true });
      const targetFile = path.join(subDir, 'check.mjs');
      await fs.writeFile(targetFile, 'export const v = 1;\n', 'utf8');

      let runCount = 0;
      const executor = new StandardCheckExecutor({
        incrementalVerifyEnabled: true,
        processRunner: async () => {
          runCount += 1;
          return { exitCode: 0, stdout: 'ok\n', stderr: '', timedOut: false, durationMs: 5 };
        },
      });
      const ctx = {
        workSessionId: 'ws_s261_relcwd',
        domainId: 'dom_s261',
        workspaceRoot: dir,
        permissionMode: 'auto' as const,
        effectiveRoleId: 'fixer' as const,
      };

      const r1 = await executor.execute(
        { templateId: 'node_check_syntax', relativeCwd: 'packages/sub', args: ['check.mjs'] },
        ctx,
      );
      expect(r1.status).toBe('passed');
      expect(r1.cacheHit).toBe(false);
      expect(runCount).toBe(1);

      // Same file content -> cache hit
      const r2 = await executor.execute(
        { templateId: 'node_check_syntax', relativeCwd: 'packages/sub', args: ['check.mjs'] },
        ctx,
      );
      expect(r2.cacheHit).toBe(true);
      expect(runCount).toBe(1);

      // Mutate packages/sub/check.mjs -> fingerprint MUST change (proves real file was hashed, not MISSING:check.mjs)
      await fs.writeFile(targetFile, 'export const v = 2;\n', 'utf8');
      const r3 = await executor.execute(
        { templateId: 'node_check_syntax', relativeCwd: 'packages/sub', args: ['check.mjs'] },
        ctx,
      );
      expect(r3.status).toBe('passed');
      expect(r3.cacheHit).toBe(false);
      expect(r3.fingerprint?.fingerprint).not.toBe(r1.fingerprint?.fingerprint);
      expect(runCount).toBe(2);
    });
  });
});

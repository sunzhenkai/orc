import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createGitWorktree,
  inspectGitWorktreeStatus,
  removeGitWorktree,
} from '../src/adapters/git/git-worktree.js';
import {
  classifyCheckFamilies,
  evaluateWorkerOutcome,
} from '../src/domain/task-outcome-evaluator.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd });
  return stdout.trim();
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('S-377 Phase 1: verification outcome simplification & worktree node_modules reuse', () => {
  it('classifies all check families proven by exit-0 && chains while rejecting || fallbacks and stale ; prefixes', () => {
    expect(
      new Set(
        classifyCheckFamilies(
          'npx tsc --noEmit && npx vitest run tests/s198-settings-overlay.test.ts && git status --short',
        ),
      ),
    ).toEqual(new Set(['typecheck', 'test']));

    expect(classifyCheckFamilies('npx tsc --noEmit || true')).toEqual([]);
    expect(
      classifyCheckFamilies('npx tsc --noEmit || true && npx vitest run tests/a.test.ts'),
    ).toEqual(['test']);
    expect(classifyCheckFamilies('npx tsc --noEmit; echo done')).toEqual([]);
    expect(
      new Set(classifyCheckFamilies('echo prep; pnpm typecheck && pnpm lint && pnpm build')),
    ).toEqual(new Set(['typecheck', 'lint', 'build']));
  });

  it('does not falsely fail S-211 style tasks where an earlier tsc trial failed before a green compound check or separate verify task', () => {
    const s211Replay = evaluateWorkerOutcome({
      taskKey: 'T1',
      roleId: 'fixer',
      taskTitle: 'Improve settings preview formatting and Overview soft-wrapping',
      taskObjective: 'Update settings-overlay.ts and tests',
      replyText: '## Summary\nUpdated formatting and verified with tsc + vitest (all passed).',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 'edit-1',
          toolName: 'edit_file',
          started: true,
          completed: true,
          isError: false,
        },
        {
          toolCallId: 'tsc-fail-1',
          toolName: 'run_command',
          command:
            'NODE_PATH=/repo/node_modules /repo/node_modules/.bin/tsc --noEmit -p tsconfig.json',
          started: true,
          completed: true,
          isError: true,
          exitCode: 2,
          output: "error TS2307: Cannot find module 'node:os'",
        },
        {
          toolCallId: 'compound-pass',
          toolName: 'run_command',
          command:
            'npx tsc --noEmit && npx vitest run tests/s198-settings-overlay.test.ts && git status --short',
          started: true,
          completed: true,
          isError: false,
          exitCode: 0,
          output: 'Test Files 4 passed (4)',
        },
      ],
    });
    expect(s211Replay.outcome).toBe('done');

    // Without explicit acceptance requirements on T1 (e.g. T2 handles final typecheck),
    // an intermediate non-zero tsc command no longer fails T1.
    const trialFailureWithoutAcceptance = evaluateWorkerOutcome({
      taskKey: 'T1',
      roleId: 'fixer',
      taskTitle: 'Implement feature',
      taskObjective: 'Edit module; T2 will run final typecheck',
      replyText: '## Summary\nImplemented module changes.',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 'edit-1',
          toolName: 'edit_file',
          started: true,
          completed: true,
          isError: false,
        },
        {
          toolCallId: 'trial-tsc',
          toolName: 'run_command',
          command: 'tsc --noEmit',
          started: true,
          completed: true,
          isError: true,
          exitCode: 2,
        },
      ],
    });
    expect(trialFailureWithoutAcceptance.outcome).toBe('done');
  });

  it('satisfies explicit text acceptance for typecheck+test via exit-0 && command but rejects || true masking', () => {
    const compoundPass = evaluateWorkerOutcome({
      taskKey: 'T-ACC-1',
      roleId: 'fixer',
      taskTitle: 'Update overlay',
      taskObjective: 'Update overlay and verify',
      taskAcceptance: 'pnpm typecheck and vitest run pass',
      replyText: '## Summary\nDone and verified.',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 'w1',
          toolName: 'edit_file',
          started: true,
          completed: true,
          isError: false,
        },
        {
          toolCallId: 'v1',
          toolName: 'run_command',
          command: 'npx tsc --noEmit && npx vitest run tests/s198-settings-overlay.test.ts',
          started: true,
          completed: true,
          isError: false,
          exitCode: 0,
        },
      ],
    });
    expect(compoundPass.outcome).toBe('done');

    const maskedBypass = evaluateWorkerOutcome({
      taskKey: 'T-ACC-2',
      roleId: 'fixer',
      taskTitle: 'Update overlay',
      taskObjective: 'Update overlay and verify',
      taskAcceptance: 'pnpm typecheck and vitest run pass',
      replyText: '## Summary\nDone and verified.',
      stopReason: 'completed',
      toolExecutions: [
        {
          toolCallId: 'w1',
          toolName: 'edit_file',
          started: true,
          completed: true,
          isError: false,
        },
        {
          toolCallId: 'v1',
          toolName: 'run_command',
          command: 'npx tsc --noEmit || true && npx vitest run tests/s198-settings-overlay.test.ts',
          started: true,
          completed: true,
          isError: false,
          exitCode: 0,
        },
      ],
    });
    expect(maskedBypass.outcome).toBe('blocked');
    expect(maskedBypass.errorCategory).toBe('missing_verification_evidence');
    expect(maskedBypass.missingItems).toContain('acceptance:typecheck');
  });

  it('symlinks gitignored node_modules into linked worktrees without dirtying git status and unlinks safely on removal', async () => {
    const repoDir = await makeTempDir('orc-wt-nm-');
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.email', 'test@orc.local']);
    await git(repoDir, ['config', 'user.name', 'orc-test']);
    await git(repoDir, ['config', 'core.excludesfile', '/dev/null']);
    await fs.writeFile(path.join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'chore: init']);

    const sentinelFile = path.join(repoDir, 'node_modules', 'demo-pkg', 'index.js');
    await fs.mkdir(path.dirname(sentinelFile), { recursive: true });
    await fs.writeFile(sentinelFile, 'export const ok = true;\n', 'utf8');

    const wt = await createGitWorktree({
      sourceCwd: repoDir,
      sessionCode: 'S-377',
      title: 'node modules link test',
    });

    const wtNodeModules = path.join(wt.worktreePath, 'node_modules');
    const stat = await fs.lstat(wtNodeModules);
    expect(stat.isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(wtNodeModules, 'demo-pkg', 'index.js'), 'utf8')).toContain(
      'ok = true',
    );

    const status = await inspectGitWorktreeStatus(wt);
    expect(status.isClean).toBe(true);
    expect(status.isUntouched).toBe(true);
    expect(await git(repoDir, ['status', '--porcelain'])).toBe('');

    const rmRes = await removeGitWorktree({ worktree: wt });
    expect(rmRes.ok).toBe(true);
    expect(rmRes.removedWorktree).toBe(true);
    // Primary checkout node_modules remains intact
    expect(await fs.readFile(sentinelFile, 'utf8')).toContain('ok = true');
  });

  it('skips node_modules symlink when repository does not gitignore node_modules/', async () => {
    const repoDir = await makeTempDir('orc-wt-noignore-');
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.email', 'test@orc.local']);
    await git(repoDir, ['config', 'user.name', 'orc-test']);
    await git(repoDir, ['config', 'core.excludesfile', '/dev/null']);
    await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'chore: init']);

    await fs.mkdir(path.join(repoDir, 'node_modules', 'demo-pkg'), { recursive: true });

    const wt = await createGitWorktree({
      sourceCwd: repoDir,
      sessionCode: 'S-377B',
      title: 'no ignore test',
    });

    await expect(fs.lstat(path.join(wt.worktreePath, 'node_modules'))).rejects.toThrow();
    const status = await inspectGitWorktreeStatus(wt);
    expect(status.isClean).toBe(true);
    expect((await removeGitWorktree({ worktree: wt })).ok).toBe(true);
  });
});

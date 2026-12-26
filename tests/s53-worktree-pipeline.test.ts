import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { initWorkspace } from '../src/adapters/workspace/workspace-inspector.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { ORC_HANDOFF_SUMMARIZER_MARKER } from '../src/app/task-handoff-service.js';
import { parseWorktreeSlashArgs } from '../src/app/worktree-service.js';
import { buildCli } from '../src/cli/bin.js';
import { startChatRepl } from '../src/cli/repl.js';
import { MissionStripComponent } from '../src/cli/tui/components/mission-strip.js';
import { OrcAutocompleteProvider } from '../src/cli/tui/commands.js';
import {
  assessDangerousAction,
  buildTaskWorktreeNames,
  DEFAULT_UI_PREFERENCES,
  parsePresetLaunchArgs,
  parseWorktreeEnvFlag,
  shouldAutoProvisionWorktree,
  slugifyWorktreeSegment,
} from '../src/domain/types.js';
import { isReadOnlyOrcSlashCommand } from '../src/plugins/orc-control-plugin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

async function initRealGitRepo(
  parentDir: string,
  name = 'repo',
  branch = 'master',
): Promise<string> {
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', branch]);
  await git(repoDir, ['config', 'user.email', 'test@orc.local']);
  await git(repoDir, ['config', 'user.name', 'orc-test']);
  // Isolate from host user's global gitignore so .git/info/exclude behavior is verified deterministically
  await git(repoDir, ['config', 'core.excludesfile', '/dev/null']);
  await fs.writeFile(path.join(repoDir, 'README.md'), '# initial\n', 'utf8');
  await fs.writeFile(path.join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'chore: initial commit']);
  return repoDir;
}

function seedProvider(app: ReturnType<typeof createOrcApp>): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: 'gpt-4o',
    apiKey: 'sk-test-worktree',
  });
  app.agents.setDefaultHarnessKind('native');
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

afterEach(async () => {
  process.exitCode = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Slice 53: Default Git Worktree Isolation & End-to-End Pipeline', () => {
  it('validates domain worktree naming, defaults, preset flags, and dangerous-action guard for forced removal', () => {
    expect(DEFAULT_UI_PREFERENCES.useWorktree).toBe(true);
    expect(parseWorktreeEnvFlag({})).toBeUndefined();
    expect(parseWorktreeEnvFlag({ ORC_WORKTREE: 'off' })).toBe(false);
    expect(parseWorktreeEnvFlag({ ORC_WORKTREE: '0' })).toBe(false);
    expect(parseWorktreeEnvFlag({ ORC_WORKTREE: 'on' })).toBe(true);

    expect(slugifyWorktreeSegment('Fix Markdown & Overflow Isolation')).toBe(
      'fix-markdown-overflow-isolation',
    );
    expect(slugifyWorktreeSegment('纯中文任务标题')).toBe('');

    expect(buildTaskWorktreeNames('P-12', 'Fix Markdown width')).toEqual({
      dirName: 'p-12-fix-markdown-width',
      branchName: 'task/p-12-fix-markdown-width',
    });
    expect(buildTaskWorktreeNames('P-12', '纯中文任务')).toEqual({
      dirName: 'p-12',
      branchName: 'task/p-12',
    });

    expect(
      shouldAutoProvisionWorktree({ phaseGate: 'none' }, { defaultEnabled: true }),
    ).toBe(true);
    expect(
      shouldAutoProvisionWorktree({ phaseGate: 'readonly_only', preset: 'research' }, { defaultEnabled: true }),
    ).toBe(false);
    expect(
      shouldAutoProvisionWorktree({ noWorktree: true }, { defaultEnabled: true }),
    ).toBe(false);
    expect(
      shouldAutoProvisionWorktree({ noWorktree: true }, { defaultEnabled: false, explicitOverride: true }),
    ).toBe(true);

    expect(parsePresetLaunchArgs('--no-worktree fix button width')).toMatchObject({
      useWorktree: false,
      prompt: 'fix button width',
    });
    expect(parsePresetLaunchArgs('--worktree add tests :: cover edge cases')).toMatchObject({
      useWorktree: true,
      title: 'add tests',
    });

    expect(parseWorktreeSlashArgs('')).toEqual({ action: 'status' });
    expect(parseWorktreeSlashArgs('clean P-1 --keep-branch --force')).toEqual({
      action: 'clean',
      taskRef: 'P-1',
      deleteBranch: false,
      force: true,
    });
    expect(parseWorktreeSlashArgs('off')).toEqual({ action: 'mode', enabled: false });

    // Read-only classification must allow status/list but never clean/create/off
    expect(isReadOnlyOrcSlashCommand('$worktree')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$worktree status P-1')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$worktree list')).toBe(true);
    expect(isReadOnlyOrcSlashCommand('$worktree clean P-1 --force')).toBe(false);
    expect(isReadOnlyOrcSlashCommand('$worktree off')).toBe(false);

    // Dangerous-Action Guard protects forced worktree removal while permitting safe removal
    expect(
      assessDangerousAction({
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: 'git worktree remove --force .worktrees/p-1' },
      }),
    ).toMatchObject({
      category: 'git_destructive',
      reasonKey: 'danger.reason.gitWorktreeForceRemove',
    });
    expect(
      assessDangerousAction({
        toolName: 'run_command',
        toolKind: 'execute',
        input: { command: 'git worktree remove .worktrees/p-1' },
      }),
    ).toBeUndefined();
    expect(
      assessDangerousAction({
        toolName: 'orch_cleanup_worktree',
        toolKind: 'execute',
        input: { taskRef: 'P-1', force: true },
      }),
    ).toMatchObject({
      category: 'git_destructive',
      reasonKey: 'danger.reason.gitWorktreeForceRemove',
    });
    expect(
      assessDangerousAction({
        toolName: 'orch_cleanup_worktree',
        toolKind: 'execute',
        input: { taskRef: 'P-1', force: false },
      }),
    ).toBeUndefined();
    expect(
      assessDangerousAction({
        toolName: 'orc_exec_command',
        toolKind: 'execute',
        input: { command: '$worktree clean P-1 --force' },
      }),
    ).toMatchObject({
      category: 'git_destructive',
      reasonKey: 'danger.reason.gitWorktreeForceRemove',
    });
  });

  it('auto-provisions isolated worktree in .worktrees/ when master has uncommitted dirty edits and injects worktree-first prompt discipline', async () => {
    const tmp = await makeTempDir('orc-s53-dirty-master-');
    const repoDir = await initRealGitRepo(tmp, 'app', 'master');

    // Run `orc init` first to create `.tmp/` & `.worktrees/`
    const initRes = await initWorkspace(repoDir);
    expect(initRes.gitignoreStatus).toBe('updated');
    await git(repoDir, ['add', '.gitignore']);
    await git(repoDir, ['commit', '-m', 'chore: orc init']);

    // Simulate user having dirty uncommitted work on master (exact triggering scenario)
    await fs.writeFile(path.join(repoDir, 'README.md'), '# user dirty master edit\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'untracked-notes.txt'), 'keep me intact\n', 'utf8');

    let capturedCwd = '';
    let capturedSystemPrompt = '';

    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '已在独立 worktree 完成对齐',
            conclusion: '已在独立 worktree 探查完毕。',
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
        };
      }
      capturedCwd = req.cwd;
      capturedSystemPrompt = req.systemPrompt ?? '';
      // Verify the isolated worktree sees clean HEAD README, NOT master's dirty edits
      const readmeInWorktree = await fs.readFile(path.join(req.cwd, 'README.md'), 'utf8');
      expect(readmeInWorktree).toBe('# initial\n');
      await expect(fs.access(path.join(req.cwd, 'untracked-notes.txt'))).rejects.toThrow();

      // Mutate file inside the worktree
      await fs.writeFile(path.join(req.cwd, 'README.md'), '# fixed in worktree\n', 'utf8');
      return { text: '已在独立 worktree 完成 Markdown 宽度自适应方案。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge, env: {} });
    try {
      seedProvider(app);
      expect(app.worktrees.isAutoWorktreeEnabled()).toBe(true);

      const handle = app.backgroundTasks.dispatchTaskTurn({
        workflow: 'sage',
        title: '修复 Markdown 宽度自适应',
        problem: '修复 Markdown + 块文档 + 阅读浮层宽度自适应与溢出隔离',
        input: '修复 Markdown + 块文档 + 阅读浮层宽度自适应与溢出隔离',
        cwd: repoDir,
        permissionMode: 'auto',
      });

      const finished = await handle.promise;
      expect(finished.worktree).toBeDefined();
      expect(finished.worktree!.status).toBe('active');
      expect(finished.worktree!.worktreePath.startsWith(path.join(repoDir, '.worktrees'))).toBe(
        true,
      );
      expect(finished.worktree!.branch).toMatch(/^task\/p-1-/u);
      expect(finished.worktree!.baseBranch).toBe('master');
      expect(finished.cwd).toBe(finished.worktree!.worktreePath);
      expect(capturedCwd).toBe(finished.worktree!.worktreePath);

      // System prompt explicitly binds the active worktree and forbids proposing in-place master edits
      expect(capturedSystemPrompt).toContain('Git Worktree Isolation (ACTIVE');
      expect(capturedSystemPrompt).toContain(finished.worktree!.branch);
      expect(capturedSystemPrompt).toContain('NEVER');
      expect(capturedSystemPrompt).toContain(`Worktree: ${finished.worktree!.branch}`);

      // Master working tree remains 100% untouched!
      expect(await fs.readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe(
        '# user dirty master edit\n',
      );
      expect(await fs.readFile(path.join(repoDir, 'untracked-notes.txt'), 'utf8')).toBe(
        'keep me intact\n',
      );

      // MissionStrip renders compact worktree branch badge
      const strip = new MissionStripComponent({
        task: finished,
        subtasks: [],
        runningSinceBySubtaskKey: new Map(),
        activeToolBySubtaskKey: new Map(),
      });
      const rendered = strip.render(140).join('\n');
      expect(rendered).toContain(`⎇ ${finished.worktree!.branch}`);
    } finally {
      await app.close();
    }
  });

  it('auto-creates .worktrees/ with .git/info/exclude when orc init was not run, keeping tracked .gitignore and git status clean', async () => {
    const tmp = await makeTempDir('orc-s53-no-init-');
    const repoDir = await initRealGitRepo(tmp, 'clean-repo', 'main');
    const originalGitignore = await fs.readFile(path.join(repoDir, '.gitignore'), 'utf8');

    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge: new FakeBridge(), env: {} });
    try {
      seedProvider(app);
      const task = app.planner.createTask({
        title: 'Add health route',
        problem: 'Add /health endpoint',
        cwd: repoDir,
      });
      const res = await app.worktrees.ensureTaskWorktree(task.id);
      expect(res.status).toBe('created');
      expect(res.worktree!.worktreePath.startsWith(path.join(repoDir, '.worktrees'))).toBe(true);

      // Tracked .gitignore is untouched and main repo `git status --porcelain` stays completely clean
      expect(await fs.readFile(path.join(repoDir, '.gitignore'), 'utf8')).toBe(originalGitignore);
      expect(await git(repoDir, ['status', '--porcelain'])).toBe('');

      const excludeContent = await fs.readFile(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8');
      expect(excludeContent).toContain('/.worktrees/');
    } finally {
      await app.close();
    }
  });

  it('preserves relative subdir, prevents nested worktrees inside a linked worktree, and serializes concurrent ensureTaskWorktree calls', async () => {
    const tmp = await makeTempDir('orc-s53-subdir-nested-');
    const repoDir = await initRealGitRepo(tmp, 'mono', 'main');
    const subDir = path.join(repoDir, 'packages', 'web');
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(path.join(subDir, 'index.ts'), 'export const x = 1;\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'feat: add web package']);

    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge: new FakeBridge(), env: {} });
    try {
      seedProvider(app);

      // 1. Subdirectory start + concurrent ensure calls
      const t1 = app.planner.createTask({
        title: 'Web layout tweak',
        problem: 'Update web layout',
        cwd: subDir,
      });
      const [r1, r2] = await Promise.all([
        app.worktrees.ensureTaskWorktree(t1.id),
        app.worktrees.ensureTaskWorktree(t1.id),
      ]);
      expect(r1.status).toBe('created');
      expect(r2.task.worktree?.worktreePath).toBe(r1.task.worktree?.worktreePath);
      expect(r1.task.cwd).toBe(path.join(r1.worktree!.worktreePath, 'packages', 'web'));
      expect(r1.worktree!.repoRoot).toBe(repoDir);

      // 2. Creating a second task while cwd is inside t1's linked worktree -> sibling, NOT nested!
      const t2 = app.planner.createTask({
        title: 'Sibling task from linked wt',
        problem: 'Must not nest under t1 worktree',
        cwd: r1.task.cwd,
      });
      const rSibling = await app.worktrees.ensureTaskWorktree(t2.id);
      expect(rSibling.status).toBe('created');
      expect(rSibling.worktree!.repoRoot).toBe(repoDir);
      expect(path.dirname(rSibling.worktree!.worktreePath)).toBe(path.join(repoDir, '.worktrees'));
      expect(rSibling.worktree!.worktreePath.startsWith(r1.worktree!.worktreePath)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('skips auto-worktree for $research, --no-worktree, disabled preference, non-git dirs, and unborn git repos', async () => {
    const tmp = await makeTempDir('orc-s53-skip-');
    const repoDir = await initRealGitRepo(tmp, 'app', 'main');
    const nonGitDir = await makeTempDir('orc-s53-nongit-');
    const unbornDir = path.join(tmp, 'unborn');
    await fs.mkdir(unbornDir, { recursive: true });
    await git(unbornDir, ['init']);

    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge: new FakeBridge(), env: {} });
    try {
      seedProvider(app);

      // $research skips
      const researchTask = app.planner.createTask({
        preset: 'research',
        title: 'Survey architecture',
        problem: 'Read-only survey',
        cwd: repoDir,
      });
      expect((await app.worktrees.ensureTaskWorktree(researchTask.id)).reason).toBe('readonly_task');

      // --no-worktree persists on policy and stays skipped on orchestrator.runTask
      const optOutTask = app.planner.createTask({
        tier: 'simple',
        title: 'Quick in-place fix',
        problem: 'Fix directly',
        cwd: repoDir,
        useWorktree: false,
      });
      expect(optOutTask.policy.noWorktree).toBe(true);
      const runOut = await app.orchestrator.runTask(optOutTask.id);
      expect(runOut.task.worktree).toBeUndefined();
      expect(runOut.task.cwd).toBe(repoDir);

      // Non-git dir skips
      const nonGitTask = app.planner.createTask({
        title: 'Scratch notes',
        problem: 'Notes in non-git folder',
        cwd: nonGitDir,
      });
      expect((await app.worktrees.ensureTaskWorktree(nonGitTask.id)).reason).toBe('not_git_repo');

      // Unborn git repo (no commits) skips
      const unbornTask = app.planner.createTask({
        title: 'Empty repo task',
        problem: 'No HEAD yet',
        cwd: unbornDir,
      });
      expect((await app.worktrees.ensureTaskWorktree(unbornTask.id)).reason).toBe('unborn_repo');

      // Global preference off skips
      app.worktrees.setPreferenceEnabled(false);
      const disabledTask = app.planner.createTask({
        title: 'Disabled preference task',
        problem: 'Should skip when global off',
        cwd: repoDir,
      });
      expect((await app.worktrees.ensureTaskWorktree(disabledTask.id)).reason).toBe(
        'disabled_by_config',
      );
    } finally {
      await app.close();
    }
  });

  it('catches shell-only edits in worktree via Git delivery gate, enforces safe cleanup, and recovers untouched cancelled worktrees', async () => {
    const tmp = await makeTempDir('orc-s53-gate-cleanup-');
    const repoDir = await initRealGitRepo(tmp, 'svc', 'main');

    let completeToolResult: Record<string, unknown> | undefined;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      if (req.systemPrompt?.includes(ORC_HANDOFF_SUMMARIZER_MARKER)) {
        return {
          text: JSON.stringify({
            headline: '待交付',
            conclusion: '改动已完成。',
            outputs: [],
            nextStep: '',
            quickActions: [],
          }),
        };
      }
      // Simulate shell-only mutation (NO edit_file tool event emitted!)
      await fs.writeFile(path.join(req.cwd, 'README.md'), '# shell edit in worktree\n', 'utf8');
      const completeTool = (req.extraTools ?? []).find((t) => t.name === 'orch_complete_task');
      expect(completeTool).toBeDefined();
      const res = await completeTool!.execute(
        { verificationSummary: 'tests pass' },
        { runId: 'r_gate', sessionId: req.sessionId, signal: new AbortController().signal },
      );
      completeToolResult = JSON.parse(res.content) as Record<string, unknown>;
      return { text: '改动已完成，等待确认合入与清理 worktree。' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge, env: {} });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      const finished = await app.backgroundTasks.dispatchTaskTurn({
        preset: 'ship',
        title: 'Shell edit delivery test',
        problem: 'Modify README via shell inside worktree',
        input: 'Modify README via shell inside worktree',
        cwd: repoDir,
      }).promise;

      // 1. Delivery gate caught the dirty worktree even with zero file-edit tool events!
      expect(completeToolResult?.['ok']).toBe(false);
      expect(completeToolResult?.['gated']).toBe(true);
      expect(finished.status).toBe('verifying');
      expect(finished.worktree?.status).toBe('active');
      const wtPath = finished.worktree!.worktreePath;
      const wtBranch = finished.worktree!.branch;

      // Handoff surfaced worktree merge quick actions
      const handoff = app.handoffs.getLatestForTask(finished.id);
      expect(handoff?.summaryMarkdown).toContain('worktree');

      // 2. Cleanup refuses dirty worktree
      const dirtyClean = await app.worktrees.cleanupTaskWorktree(finished.id);
      expect(dirtyClean.result.ok).toBe(false);
      expect(dirtyClean.result.reason).toBe('dirty_worktree');

      // 3. Commit in worktree (still unmerged) -> cleanup STILL refuses!
      await git(wtPath, ['add', 'README.md']);
      await git(wtPath, ['commit', '-m', 'feat: worktree change']);
      const unmergedClean = await app.worktrees.cleanupTaskWorktree(finished.id);
      expect(unmergedClean.result.ok).toBe(false);
      expect(unmergedClean.result.reason).toBe('unmerged_commits');

      // 4. Merge into main -> cleanup succeeds, deletes branch, restores task.cwd!
      await git(repoDir, ['merge', '--ff-only', wtBranch]);
      const okClean = await app.worktrees.cleanupTaskWorktree(finished.id);
      expect(okClean.result.ok).toBe(true);
      expect(okClean.result.removedWorktree).toBe(true);
      expect(okClean.result.deletedBranch).toBe(true);
      expect(okClean.task.worktree?.status).toBe('cleaned');
      expect(okClean.task.cwd).toBe(repoDir);
      await expect(fs.access(wtPath)).rejects.toThrow();

      // 5. Cancel untouched worktree auto-cleans safely; cancel dirty worktree preserves it
      const untouchedTask = app.planner.createTask({
        title: 'Untouched cancel test',
        problem: 'Cancel before any edits',
        cwd: repoDir,
      });
      const wtUntouched = (await app.worktrees.ensureTaskWorktree(untouchedTask.id)).worktree!;
      app.backgroundTasks.cancelTask(untouchedTask.id, 'no longer needed');
      await waitFor(async () => {
        try {
          await fs.access(wtUntouched.worktreePath);
          return false;
        } catch {
          return true;
        }
      });

      const dirtyCancelTask = app.planner.createTask({
        title: 'Dirty cancel test',
        problem: 'Must preserve edits on cancel',
        cwd: repoDir,
      });
      const wtDirtyCancel = (await app.worktrees.ensureTaskWorktree(dirtyCancelTask.id)).worktree!;
      await fs.writeFile(path.join(wtDirtyCancel.worktreePath, 'draft.txt'), 'precious\n', 'utf8');
      app.backgroundTasks.cancelTask(dirtyCancelTask.id, 'cancelled with edits');
      // Wait briefly and confirm dirty worktree was NOT deleted
      await new Promise((r) => setTimeout(r, 150));
      expect(await fs.readFile(path.join(wtDirtyCancel.worktreePath, 'draft.txt'), 'utf8')).toBe(
        'precious\n',
      );
    } finally {
      await app.close();
    }
  });

  it('supports meta-workspace orch_prepare_worktree (with acpSessionId reset & review), foreground auto-track, CLI, and REPL $worktree', async () => {
    const tmp = await makeTempDir('orc-s53-surfaces-');
    const metaWs = path.join(tmp, 'meta-workspace');
    await fs.mkdir(metaWs, { recursive: true });
    await initWorkspace(metaWs); // creates metaWs/.worktrees/
    const subRepo = await initRealGitRepo(path.join(metaWs, 'repos'), 'target-app', 'main');

    let foregroundObservedCwd = '';
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      foregroundObservedCwd = req.cwd;
      return { text: 'ok' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: tmp, bridge, env: {} });
    try {
      seedProvider(app);
      app.updateUiPreferences({ permissionMode: 'auto' });

      // 1. Meta-workspace: orch_prepare_worktree targets sub-repo and places worktree in metaWs/.worktrees/
      const metaTask = app.planner.createTask({
        title: 'Meta workspace target fix',
        problem: 'Fix sub-repo from meta workspace',
        cwd: metaWs,
      });
      app.store.updateSession(metaTask.orchestratorSessionId, { acpSessionId: 'old-acp-id' });
      const domain = app.domains.getActive();
      const bundle = app.plugins.resolve({
        mode: 'orchestrator',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: metaTask.orchestratorSessionId,
        taskId: metaTask.id,
        taskCode: metaTask.code,
        cwd: metaTask.cwd,
        permissionMode: 'auto',
        outputMode: 'standard',
      });
      const prepareTool = bundle.tools.find((t) => t.name === 'orch_prepare_worktree')!;
      const statusTool = bundle.tools.find((t) => t.name === 'orch_worktree_status')!;
      const execCtx = {
        runId: 'r_wt',
        sessionId: metaTask.orchestratorSessionId,
        signal: new AbortController().signal,
      };
      const prepRes = JSON.parse(
        (await prepareTool.execute({ targetRepoCwd: 'repos/target-app' }, execCtx)).content,
      ) as { ok: boolean; status: string; worktree: { worktreePath: string; branch: string } };
      expect(prepRes.ok).toBe(true);
      expect(prepRes.status).toBe('created');
      expect(prepRes.worktree.worktreePath.startsWith(path.join(metaWs, '.worktrees'))).toBe(true);

      // Session cwd updated and stale acpSessionId cleared
      const updatedSession = app.store.getSession(metaTask.orchestratorSessionId)!;
      expect(updatedSession.cwd).toBe(prepRes.worktree.worktreePath);
      expect(updatedSession.acpSessionId).toBeUndefined();

      // Status tool reports live worktree metadata
      const stRes = JSON.parse((await statusTool.execute({}, execCtx)).content) as {
        ok: boolean;
        live: { existsOnDisk: boolean; isClean: boolean };
      };
      expect(stRes.ok).toBe(true);
      expect(stRes.live.existsOnDisk).toBe(true);
      expect(stRes.live.isClean).toBe(true);

      // 2. Foreground Orchestrator auto-track (opt-in) provisions worktree BEFORE Turn 1 bridge.execute
      app.updateUiPreferences({ autoTrackOrchestratorTasks: true });
      const fgSession = app.chat.createOrchestratorSession({ cwd: subRepo });
      const fgRes = await app.chat.sendMessage({
        sessionId: fgSession.id,
        input: '实现用户登录态校验与单测回归，步骤：1. 加中间件 2. 补单元测试',
        permissionMode: 'auto',
      });
      expect(fgRes.autoCreatedTask).toBeDefined();
      const autoTaskFresh = app.planner.getTask(fgRes.autoCreatedTask!.id);
      expect(autoTaskFresh.worktree?.status).toBe('active');
      expect(foregroundObservedCwd).toBe(autoTaskFresh.worktree!.worktreePath);

      // 3. Autocomplete exposes $worktree and its subcommands
      const acProvider = new OrcAutocompleteProvider({
        cwd: subRepo,
        activeMode: 'orchestrator',
        promptTemplates: [],
        acpCommands: [],
        domainSlugs: ['personal'],
        taskCodes: [autoTaskFresh.code],
        subtaskKeys: [],
        providerIds: [],
      });
      const wtSuggestions = await acProvider.getSuggestions(['$worktree '], 0, 10, {
        signal: new AbortController().signal,
      });
      expect(wtSuggestions?.items.map((i) => i.value)).toEqual(
        expect.arrayContaining(['status', 'list', 'create', 'clean', 'prune', 'on', 'off']),
      );

      // 4. CLI `orc worktree mode|list|clean --json` and `orc task new --no-worktree --json`
      //    (uses a real SQLite file so each CLI invocation opens/closes cleanly like production)
      const cliDbPath = path.join(tmp, 'cli-worktree.db');
      let cliOut = '';
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        cliOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;
      try {
        const makeCliApp = () =>
          createOrcApp({ dbPath: cliDbPath, homeDir: tmp, bridge: new FakeBridge(), env: {} });
        const cli = buildCli(makeCliApp);
        await cli.parseAsync(['node', 'orc', 'task', 'new', 'CLI auto wt task', '--cwd', subRepo, '--json']);
        const cliTask = JSON.parse(cliOut) as { code: string; worktree?: { status: string; branch: string } };
        expect(cliTask.worktree?.status).toBe('active');

        cliOut = '';
        await cli.parseAsync([
          'node',
          'orc',
          'task',
          'new',
          'CLI opt-out task',
          '--cwd',
          subRepo,
          '--no-worktree',
          '--json',
        ]);
        const optOutCli = JSON.parse(cliOut) as { worktree?: unknown; policy: { noWorktree?: boolean } };
        expect(optOutCli.worktree).toBeUndefined();
        expect(optOutCli.policy.noWorktree).toBe(true);

        cliOut = '';
        await cli.parseAsync(['node', 'orc', 'worktree', 'clean', cliTask.code, '--json']);
        const cleanJson = JSON.parse(cliOut) as { result: { ok: boolean; removedWorktree: boolean } };
        expect(cleanJson.result.ok).toBe(true);
        expect(cleanJson.result.removedWorktree).toBe(true);
      } finally {
        process.stdout.write = origWrite;
      }

      // 5. REPL `$worktree list` and `$worktree off` / `$worktree on`
      const input = new PassThrough();
      const output = new PassThrough();
      let replOut = '';
      output.on('data', (c) => {
        replOut += c.toString('utf8');
      });
      const replPromise = startChatRepl(app, {
        cwd: subRepo,
        permissionMode: 'auto',
        input,
        output,
      });
      input.write('$worktree list\n');
      await waitFor(() => replOut.includes('Default auto-worktree: on'));
      input.write('$worktree off\n');
      await waitFor(() => replOut.includes('Default auto-worktree set to off'));
      input.write('$worktree on\n');
      await waitFor(() => replOut.includes('Default auto-worktree set to on'));
      input.write('$exit\n');
      input.end();
      await replPromise;
      expect(app.worktrees.isAutoWorktreeEnabled()).toBe(true);

      // 6. orc_get_config / orc_update_config expose & toggle preferences.useWorktree
      const controlBundle = app.plugins.resolve({
        mode: 'orchestrator',
        domainId: domain.id,
        domainSlug: domain.slug,
        sessionId: metaTask.orchestratorSessionId,
        cwd: subRepo,
        permissionMode: 'auto',
        outputMode: 'standard',
      });
      const updateCfg = controlBundle.tools.find((t) => t.name === 'orc_update_config')!;
      const getCfg = controlBundle.tools.find((t) => t.name === 'orc_get_config')!;
      await updateCfg.execute({ preferences: { useWorktree: false } }, execCtx);
      expect(app.getUiPreferences().useWorktree).toBe(false);
      const cfgSnap = JSON.parse(
        (await getCfg.execute({ section: 'preferences' }, execCtx)).content,
      ) as { preferences: { useWorktree: boolean } };
      expect(cfgSnap.preferences.useWorktree).toBe(false);
    } finally {
      await app.close();
    }
  });
});

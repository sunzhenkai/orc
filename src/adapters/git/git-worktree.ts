import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildSessionWorktreeNames,
  sanitizeCustomBranchName,
  type WorktreeInfo,
} from '../../domain/worktree.js';

const execFileAsync = promisify(execFile);

const GIT_FAST_TIMEOUT_MS = 5000;
const GIT_WORKTREE_ADD_TIMEOUT_MS = 15_000;
const MAX_NAME_ATTEMPTS = 8;

async function execGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = GIT_FAST_TIMEOUT_MS,
): Promise<{ readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly stderr: string }> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trimEnd() };
  } catch (err) {
    const rec = err as { stderr?: unknown; message?: unknown };
    const stderr =
      typeof rec.stderr === 'string' && rec.stderr.trim()
        ? rec.stderr.trim()
        : typeof rec.message === 'string'
          ? rec.message
          : String(err);
    return { ok: false, stderr };
  }
}

async function safeRealpath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

async function dirExists(targetPath: string): Promise<boolean> {
  try {
    return (await fs.stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export interface GitWorktreeListEntry {
  readonly path: string;
  readonly head?: string;
  readonly branch?: string;
  readonly bare: boolean;
  readonly detached: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly isMain: boolean;
}

export function parseGitWorktreeListPorcelain(raw: string): GitWorktreeListEntry[] {
  const entries: GitWorktreeListEntry[] = [];
  const blocks = raw
    .replace(/\r\n/gu, '\n')
    .split(/\n{2,}/u)
    .map((b) => b.trim())
    .filter(Boolean);

  for (let i = 0; i < blocks.length; i += 1) {
    const lines = blocks[i]!.split('\n');
    let wtPath = '';
    let head: string | undefined;
    let branch: string | undefined;
    let bare = false;
    let detached = false;
    let locked = false;
    let prunable = false;

    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        wtPath = path.resolve(line.slice('worktree '.length).trim());
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.replace(/^refs\/heads\//u, '');
      } else if (line === 'bare') {
        bare = true;
      } else if (line === 'detached') {
        detached = true;
      } else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        prunable = true;
      }
    }

    if (wtPath) {
      entries.push({
        path: wtPath,
        ...(head ? { head } : {}),
        ...(branch ? { branch } : {}),
        bare,
        detached,
        locked,
        prunable,
        isMain: i === 0,
      });
    }
  }
  return entries;
}

export async function listGitWorktrees(cwd: string): Promise<readonly GitWorktreeListEntry[]> {
  const resolved = path.resolve(cwd);
  if (!(await dirExists(resolved))) return [];
  const res = await execGit(resolved, ['worktree', 'list', '--porcelain']);
  if (!res.ok) return [];
  return parseGitWorktreeListPorcelain(res.stdout);
}

export type GitWorktreeContext =
  | {
      readonly isGitRepo: false;
      readonly reason: 'missing_dir' | 'not_git_repo' | 'unborn_repo';
    }
  | {
      readonly isGitRepo: true;
      /** Resolved cwd where inspection ran. */
      readonly cwd: string;
      /** Top-level of the checkout enclosing `cwd` (may itself be a linked worktree). */
      readonly checkoutRoot: string;
      /** Primary repository root (the main checkout; equals checkoutRoot when not in a linked worktree). */
      readonly primaryRepoRoot: string;
      /** Common .git directory shared by primary repo and all linked worktrees. */
      readonly gitCommonDir: string;
      /** Relative subdirectory from `checkoutRoot` to `cwd` (empty string when at root). */
      readonly relSubdir: string;
      readonly isLinkedWorktree: boolean;
      readonly currentBranch: string;
      readonly headCommit: string;
      readonly defaultBranch?: string;
    };

async function resolveDefaultBranch(repoRoot: string): Promise<string | undefined> {
  const sym = await execGit(repoRoot, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (sym.ok && sym.stdout.trim()) {
    const stripped = sym.stdout.trim().replace(/^origin\//u, '').trim();
    if (stripped) return stripped;
  }
  for (const candidate of ['main', 'master']) {
    const check = await execGit(repoRoot, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${candidate}`,
    ]);
    if (check.ok && check.stdout.trim()) return candidate;
  }
  return undefined;
}

export async function inspectGitWorktreeContext(cwd: string): Promise<GitWorktreeContext> {
  const resolvedCwd = path.resolve(cwd);
  if (!(await dirExists(resolvedCwd))) {
    return { isGitRepo: false, reason: 'missing_dir' };
  }

  const [topRes, gitDirRes, commonDirRes, headCommitRes, branchRes] = await Promise.all([
    execGit(resolvedCwd, ['rev-parse', '--show-toplevel']),
    execGit(resolvedCwd, ['rev-parse', '--git-dir']),
    execGit(resolvedCwd, ['rev-parse', '--git-common-dir']),
    execGit(resolvedCwd, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    execGit(resolvedCwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
  ]);

  if (!topRes.ok || !topRes.stdout.trim() || !gitDirRes.ok || !commonDirRes.ok) {
    return { isGitRepo: false, reason: 'not_git_repo' };
  }
  if (!headCommitRes.ok || !headCommitRes.stdout.trim()) {
    return { isGitRepo: false, reason: 'unborn_repo' };
  }

  const checkoutRoot = path.resolve(topRes.stdout.trim());
  const gitDir = await safeRealpath(path.resolve(resolvedCwd, gitDirRes.stdout.trim()));
  const gitCommonDir = await safeRealpath(path.resolve(resolvedCwd, commonDirRes.stdout.trim()));
  const isLinkedWorktree = gitDir !== gitCommonDir;

  let primaryRepoRoot = checkoutRoot;
  if (isLinkedWorktree) {
    const list = await listGitWorktrees(checkoutRoot);
    const mainEntry = list.find((e) => e.isMain && !e.bare) ?? list[0];
    if (mainEntry) {
      primaryRepoRoot = path.resolve(mainEntry.path);
    }
  }

  const realCheckoutRoot = await safeRealpath(checkoutRoot);
  const realCwd = await safeRealpath(resolvedCwd);
  const rawRel = path.relative(realCheckoutRoot, realCwd);
  const relSubdir = rawRel && !rawRel.startsWith('..') && !path.isAbsolute(rawRel) ? rawRel : '';

  const defaultBranch = await resolveDefaultBranch(primaryRepoRoot);

  return {
    isGitRepo: true,
    cwd: resolvedCwd,
    checkoutRoot,
    primaryRepoRoot,
    gitCommonDir,
    relSubdir,
    isLinkedWorktree,
    currentBranch: (branchRes.ok && branchRes.stdout.trim()) || 'HEAD',
    headCommit: headCommitRes.stdout.trim(),
    ...(defaultBranch ? { defaultBranch } : {}),
  };
}

/**
 * Ensures a relative path entry (e.g. `.worktrees/` or `node_modules` symlink) is ignored inside
 * `.git/info/exclude` when not already ignored by `.gitignore` or global excludes.
 * Never modifies tracked `.gitignore`.
 */
async function ensureLocalGitExclude(
  repoRoot: string,
  gitCommonDir: string,
  relPathPosix: string,
  options?: { readonly matchSymlink?: boolean },
): Promise<void> {
  const cleanRel = relPathPosix.replace(/^\.\/+/u, '').replace(/\/+$/u, '');
  if (!cleanRel || cleanRel.startsWith('..')) return;

  const matchSymlink = options?.matchSymlink === true;
  const checkTarget = matchSymlink ? cleanRel : `${cleanRel}/`;
  const ignoreCheck = await execGit(repoRoot, ['check-ignore', '-q', checkTarget]);
  if (ignoreCheck.ok) return;

  const excludePath = path.join(gitCommonDir, 'info', 'exclude');
  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  let existing = '';
  try {
    existing = await fs.readFile(excludePath, 'utf8');
  } catch {
    existing = '';
  }

  const entry = matchSymlink ? `/${cleanRel}` : `/${cleanRel}/`;
  const altEntry = matchSymlink ? cleanRel : `${cleanRel}/`;
  const lines = new Set(existing.split(/\r?\n/u).map((l) => l.trim()));
  if (
    lines.has(entry) ||
    lines.has(altEntry) ||
    (!matchSymlink && (lines.has(cleanRel) || lines.has(`/${cleanRel}`)))
  ) {
    return;
  }

  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const suffix =
    existing.length === 0
      ? `${entry}${eol}`
      : `${existing.endsWith('\n') || existing.endsWith('\r') ? '' : eol}${entry}${eol}`;
  await fs.writeFile(excludePath, `${existing}${suffix}`, 'utf8');
}

/**
 * Symlinks gitignored `node_modules` directories from the primary checkout into a freshly created
 * linked worktree so tools like `tsc` and `vitest` work out of the box without dirtying git status.
 * Only links when the primary checkout already ignores `<rel>/node_modules/`.
 */
async function linkIgnoredNodeModulesIntoWorktree(
  context: Extract<GitWorktreeContext, { isGitRepo: true }>,
  worktreePath: string,
): Promise<void> {
  const candidates = new Set<string>(['node_modules']);
  if (context.relSubdir) {
    const relPosix = context.relSubdir.split(path.sep).join('/');
    if (relPosix && !relPosix.startsWith('..')) {
      candidates.add(`${relPosix}/node_modules`);
    }
  }

  for (const relPosix of candidates) {
    const relParts = relPosix.split('/');
    const sourceDir = path.join(context.primaryRepoRoot, ...relParts);
    const targetLink = path.join(worktreePath, ...relParts);
    if (!(await dirExists(sourceDir))) continue;
    if (await pathExists(targetLink)) continue;
    if (!(await dirExists(path.dirname(targetLink)))) continue;

    // Only reuse `node_modules` if the repository already ignores that directory.
    const dirIgnored = await execGit(context.primaryRepoRoot, ['check-ignore', '-q', `${relPosix}/`]);
    if (!dirIgnored.ok) continue;

    try {
      await fs.symlink(sourceDir, targetLink, 'dir');
    } catch {
      // Best-effort: symlink failure must not block worktree creation.
      continue;
    }

    // `.gitignore` entries with a trailing slash (e.g. `node_modules/`) ignore directories in the
    // primary checkout but do NOT ignore symlinks in the linked worktree; check inside `worktreePath`
    // after symlink creation and record a slashless local exclude in `.git/info/exclude`.
    await ensureLocalGitExclude(worktreePath, context.gitCommonDir, relPosix, {
      matchSymlink: true,
    });
  }
}

/**
 * Safely unlinks managed `node_modules` symlinks inside a linked worktree before removal.
 * Never removes real directories and never touches the primary checkout's `node_modules`.
 */
async function unlinkManagedNodeModulesSymlinks(worktree: WorktreeInfo): Promise<void> {
  const candidateLinks = new Set<string>([path.join(worktree.worktreePath, 'node_modules')]);
  if (worktree.worktreeCwd && worktree.worktreeCwd !== worktree.worktreePath) {
    candidateLinks.add(path.join(worktree.worktreeCwd, 'node_modules'));
  }

  const realRepoRoot = await safeRealpath(worktree.repoRoot);
  for (const linkPath of candidateLinks) {
    try {
      const stat = await fs.lstat(linkPath);
      if (!stat.isSymbolicLink()) continue;
      const resolvedTarget = await safeRealpath(linkPath);
      if (
        resolvedTarget === path.join(realRepoRoot, 'node_modules') ||
        (resolvedTarget.startsWith(`${realRepoRoot}${path.sep}`) &&
          path.basename(resolvedTarget) === 'node_modules')
      ) {
        await fs.unlink(linkPath);
      }
    } catch {
      // Ignore missing or already-removed symlinks.
    }
  }
}

async function resolveWorktreeContainerDir(options: {
  readonly context: Extract<GitWorktreeContext, { isGitRepo: true }>;
  readonly workspaceContainerRoot?: string;
}): Promise<{ readonly containerDir: string; readonly insideRepo: boolean }> {
  const { context, workspaceContainerRoot } = options;

  // 1. If a non-git meta-workspace was explicitly initialized via `orc init` (`<ws>/.worktrees/`),
  //    honor that workspace-level `.worktrees/` directory so the target sub-repo stays untouched.
  if (workspaceContainerRoot) {
    const resolvedWs = path.resolve(workspaceContainerRoot);
    const wsWtDir = path.join(resolvedWs, '.worktrees');
    const realWs = await safeRealpath(resolvedWs);
    const realPrimary = await safeRealpath(context.primaryRepoRoot);
    const isSameOrInsideRepo =
      realWs === realPrimary || realWs.startsWith(`${realPrimary}${path.sep}`);
    if (!isSameOrInsideRepo && (await dirExists(wsWtDir))) {
      return { containerDir: wsWtDir, insideRepo: false };
    }
  }

  // 2. If the current directory (or subdir) already has `.worktrees/` from `orc init` (and is not
  //    inside another linked worktree), reuse it.
  if (!context.isLinkedWorktree) {
    const cwdWtDir = path.join(context.cwd, '.worktrees');
    if (await dirExists(cwdWtDir)) {
      return { containerDir: cwdWtDir, insideRepo: true };
    }
  }

  // 3. Default container: `<primaryRepoRoot>/.worktrees` (reuses `orc init` if present; otherwise
  //    auto-creates and records local `.git/info/exclude` without dirtying tracked `.gitignore`).
  const repoWtDir = path.join(context.primaryRepoRoot, '.worktrees');
  await fs.mkdir(repoWtDir, { recursive: true });
  const relPosix = path.relative(context.primaryRepoRoot, repoWtDir).split(path.sep).join('/');
  await ensureLocalGitExclude(context.primaryRepoRoot, context.gitCommonDir, relPosix);
  return { containerDir: repoWtDir, insideRepo: true };
}

async function branchExists(repoRoot: string, branchName: string): Promise<boolean> {
  const res = await execGit(repoRoot, [
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/heads/${branchName}`,
  ]);
  return res.ok && Boolean(res.stdout.trim());
}

export interface CreateGitWorktreeOptions {
  /** Source directory for the session (repo root or subdirectory, or target repo in meta-workspace). */
  readonly sourceCwd: string;
  readonly sessionCode: string;
  readonly title: string;
  /** Optional explicit base ref (defaults to current `HEAD`). */
  readonly baseRef?: string;
  /** Optional explicit custom branch name. */
  readonly branchName?: string;
  /** Optional enclosing non-git meta-workspace root (e.g. `~/projects` when initialized with `orc init`). */
  readonly workspaceContainerRoot?: string;
}

export async function createGitWorktree(
  options: CreateGitWorktreeOptions,
): Promise<WorktreeInfo> {
  const context = await inspectGitWorktreeContext(options.sourceCwd);
  if (!context.isGitRepo) {
    throw new Error(
      context.reason === 'unborn_repo'
        ? `Git repository at '${options.sourceCwd}' has no commits yet; cannot create a worktree.`
        : `Directory '${options.sourceCwd}' is not inside a valid Git repository.`,
    );
  }

  const baseRefRaw = options.baseRef?.trim() || 'HEAD';
  const baseCommitRes = await execGit(context.checkoutRoot, [
    'rev-parse',
    '--verify',
    `${baseRefRaw}^{commit}`,
  ]);
  if (!baseCommitRes.ok || !baseCommitRes.stdout.trim()) {
    throw new Error(`Invalid Git base ref '${baseRefRaw}': ${baseCommitRes.ok ? 'empty commit' : baseCommitRes.stderr}`);
  }
  const baseCommit = baseCommitRes.stdout.trim();
  const baseBranch = baseRefRaw === 'HEAD' ? context.currentBranch : baseRefRaw;

  const { containerDir, insideRepo } = await resolveWorktreeContainerDir({
    context,
    ...(options.workspaceContainerRoot
      ? { workspaceContainerRoot: options.workspaceContainerRoot }
      : {}),
  });

  const repoLabel = insideRepo ? undefined : path.basename(context.primaryRepoRoot);
  const customBranch = options.branchName?.trim()
    ? sanitizeCustomBranchName(options.branchName)
    : undefined;

  let chosenDirPath: string | undefined;
  let chosenBranch: string | undefined;

  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
    const suffix =
      attempt === 0
        ? undefined
        : attempt < 5
          ? String(attempt + 1)
          : crypto.randomBytes(2).toString('hex');
    const names = buildSessionWorktreeNames(options.sessionCode, options.title, {
      ...(repoLabel ? { repoLabel } : {}),
      ...(suffix ? { suffix } : {}),
    });
    const candidatePath = path.join(containerDir, names.dirName);
    const candidateBranch =
      customBranch && attempt === 0
        ? customBranch
        : customBranch
          ? `${customBranch}-${suffix}`
          : names.branchName;

    if (await pathExists(candidatePath)) continue;
    if (await branchExists(context.primaryRepoRoot, candidateBranch)) continue;

    chosenDirPath = candidatePath;
    chosenBranch = candidateBranch;
    break;
  }

  if (!chosenDirPath || !chosenBranch) {
    throw new Error(
      `Could not allocate a unique worktree path/branch under '${containerDir}' for session ${options.sessionCode}.`,
    );
  }

  const addRes = await execGit(
    context.primaryRepoRoot,
    ['worktree', 'add', '-b', chosenBranch, chosenDirPath, baseCommit],
    GIT_WORKTREE_ADD_TIMEOUT_MS,
  );
  if (!addRes.ok) {
    throw new Error(`Failed to create Git worktree '${chosenDirPath}': ${addRes.stderr}`);
  }

  await linkIgnoredNodeModulesIntoWorktree(context, chosenDirPath);

  const worktreeCwd = context.relSubdir
    ? path.join(chosenDirPath, context.relSubdir)
    : chosenDirPath;
  const effectiveWorktreeCwd = (await dirExists(worktreeCwd)) ? worktreeCwd : chosenDirPath;

  return {
    sourceCwd: context.cwd,
    repoRoot: context.primaryRepoRoot,
    worktreePath: chosenDirPath,
    worktreeCwd: effectiveWorktreeCwd,
    branch: chosenBranch,
    baseBranch,
    baseCommit,
    status: 'active',
    createdAt: new Date().toISOString(),
  };
}

export interface GitWorktreeLiveStatus {
  readonly existsOnDisk: boolean;
  readonly registeredInGit: boolean;
  readonly currentBranch?: string;
  readonly defaultBranch?: string;
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly commitsAheadOfBase: number;
  readonly unmergedIntoDefault: number;
  readonly isMergedIntoDefault: boolean;
  readonly isClean: boolean;
  /** True when worktree has 0 dirty/untracked files AND 0 commits ahead of its creation baseCommit. */
  readonly isUntouched: boolean;
  readonly branchExists: boolean;
}

export async function inspectGitWorktreeStatus(
  worktree: WorktreeInfo,
): Promise<GitWorktreeLiveStatus> {
  const existsOnDisk = await dirExists(worktree.worktreePath);
  const repoAvailable = await dirExists(worktree.repoRoot);
  const [wtList, hasBranch, defaultBranch] = repoAvailable
    ? await Promise.all([
        listGitWorktrees(worktree.repoRoot),
        branchExists(worktree.repoRoot, worktree.branch),
        resolveDefaultBranch(worktree.repoRoot),
      ])
    : [[], false, undefined];

  const realTarget = await safeRealpath(worktree.worktreePath);
  let registeredInGit = false;
  for (const entry of wtList) {
    if ((await safeRealpath(entry.path)) === realTarget) {
      registeredInGit = true;
      break;
    }
  }

  let dirtyCount = 0;
  let untrackedCount = 0;
  let currentBranch: string | undefined;

  if (existsOnDisk) {
    const [statusRes, branchRes] = await Promise.all([
      execGit(worktree.worktreePath, ['status', '--porcelain=v1']),
      execGit(worktree.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    ]);
    if (branchRes.ok && branchRes.stdout.trim()) {
      currentBranch = branchRes.stdout.trim();
    }
    if (statusRes.ok && statusRes.stdout) {
      for (const line of statusRes.stdout.split(/\r?\n/u)) {
        if (!line || line.length < 2) continue;
        if (line.startsWith('??')) untrackedCount += 1;
        else dirtyCount += 1;
      }
    }
  }

  const branchRef = hasBranch
    ? `refs/heads/${worktree.branch}`
    : existsOnDisk
      ? 'HEAD'
      : undefined;
  const gitCwd = existsOnDisk ? worktree.worktreePath : worktree.repoRoot;

  let commitsAheadOfBase = 0;
  if (branchRef && repoAvailable && worktree.baseCommit) {
    const aheadRes = await execGit(gitCwd, [
      'rev-list',
      '--count',
      `${worktree.baseCommit}..${branchRef}`,
    ]);
    if (aheadRes.ok && aheadRes.stdout.trim()) {
      commitsAheadOfBase = Number.parseInt(aheadRes.stdout.trim(), 10) || 0;
    }
  }

  const mergeTarget =
    (worktree.baseBranch &&
    worktree.baseBranch !== 'HEAD' &&
    (await branchExists(worktree.repoRoot, worktree.baseBranch))
      ? worktree.baseBranch
      : defaultBranch) ?? undefined;

  let unmergedIntoDefault = 0;
  if (branchRef && repoAvailable && mergeTarget && mergeTarget !== worktree.branch) {
    const unmergedRes = await execGit(gitCwd, [
      'rev-list',
      '--count',
      `${mergeTarget}..${branchRef}`,
    ]);
    if (unmergedRes.ok && unmergedRes.stdout.trim()) {
      unmergedIntoDefault = Number.parseInt(unmergedRes.stdout.trim(), 10) || 0;
    }
  }

  const isClean = dirtyCount === 0 && untrackedCount === 0;
  const isMergedIntoDefault = unmergedIntoDefault === 0;
  const isUntouched = isClean && commitsAheadOfBase === 0;

  return {
    existsOnDisk,
    registeredInGit,
    ...(currentBranch ? { currentBranch } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    dirtyCount,
    untrackedCount,
    commitsAheadOfBase,
    unmergedIntoDefault,
    isMergedIntoDefault,
    isClean,
    isUntouched,
    branchExists: hasBranch,
  };
}

export interface RemoveGitWorktreeOptions {
  readonly worktree: WorktreeInfo;
  /** Delete the task branch after removing the worktree (default: true). */
  readonly deleteBranch?: boolean;
  /** Force-remove even if dirty or unmerged (must only be set after explicit confirmation). */
  readonly force?: boolean;
}

export interface RemoveGitWorktreeResult {
  readonly ok: boolean;
  readonly removedWorktree: boolean;
  readonly deletedBranch: boolean;
  readonly reason?:
    | 'dirty_worktree'
    | 'unmerged_commits'
    | 'remove_failed'
    | 'already_cleaned'
    | 'active_tasks_in_flight'
    | 'unresolved_review_findings';
  readonly message: string;
  readonly status: GitWorktreeLiveStatus;
}

/**
 * Safely removes a linked Git worktree and optionally deletes its merged/untouched branch.
 * Hard-refuses dirty or unmerged worktrees unless `force: true` is explicitly passed.
 */
export async function removeGitWorktree(
  options: RemoveGitWorktreeOptions,
): Promise<RemoveGitWorktreeResult> {
  const { worktree } = options;
  const deleteBranch = options.deleteBranch !== false;
  const force = options.force === true;
  const status = await inspectGitWorktreeStatus(worktree);

  if (!status.existsOnDisk && !status.registeredInGit && !status.branchExists) {
    return {
      ok: true,
      removedWorktree: false,
      deletedBranch: false,
      reason: 'already_cleaned',
      message: `Worktree '${worktree.worktreePath}' and branch '${worktree.branch}' are already cleaned.`,
      status,
    };
  }

  if (!force && !status.isClean) {
    return {
      ok: false,
      removedWorktree: false,
      deletedBranch: false,
      reason: 'dirty_worktree',
      message: `Refused to remove dirty worktree '${worktree.worktreePath}' (${status.dirtyCount} modified, ${status.untrackedCount} untracked). Commit/stash changes first or pass force=true after explicit confirmation.`,
      status,
    };
  }

  if (!force && status.commitsAheadOfBase > 0 && !status.isMergedIntoDefault) {
    return {
      ok: false,
      removedWorktree: false,
      deletedBranch: false,
      reason: 'unmerged_commits',
      message: `Refused to remove worktree '${worktree.worktreePath}' because branch '${worktree.branch}' has ${status.unmergedIntoDefault} unmerged commit(s). Merge into '${worktree.baseBranch}' first or pass force=true after explicit confirmation.`,
      status,
    };
  }

  let removedWorktree = false;
  if (status.existsOnDisk || status.registeredInGit) {
    await unlinkManagedNodeModulesSymlinks(worktree);
    const removeArgs = ['worktree', 'remove', ...(force ? ['--force'] : []), worktree.worktreePath];
    const rmRes = await execGit(worktree.repoRoot, removeArgs, GIT_WORKTREE_ADD_TIMEOUT_MS);
    if (!rmRes.ok) {
      // If directory was already deleted externally, prune stale git registration cleanly
      if (!status.existsOnDisk) {
        await execGit(worktree.repoRoot, ['worktree', 'prune']);
      } else {
        return {
          ok: false,
          removedWorktree: false,
          deletedBranch: false,
          reason: 'remove_failed',
          message: `git worktree remove failed: ${rmRes.stderr}`,
          status,
        };
      }
    } else {
      removedWorktree = true;
    }
  }

  await execGit(worktree.repoRoot, ['worktree', 'prune']);

  let deletedBranch = false;
  if (deleteBranch && status.branchExists) {
    const delFlag = force ? '-D' : '-d';
    const brRes = await execGit(worktree.repoRoot, ['branch', delFlag, worktree.branch]);
    if (brRes.ok) {
      deletedBranch = true;
    } else if (!force && status.isUntouched) {
      // Untouched branch pointing at baseCommit may fail `-d` if current HEAD in main repo moved
      // onto a different branch; verify baseCommit is an ancestor of baseBranch or still equals baseCommit
      const branchTip = await execGit(worktree.repoRoot, [
        'rev-parse',
        '--verify',
        `refs/heads/${worktree.branch}`,
      ]);
      if (branchTip.ok && branchTip.stdout.trim() === worktree.baseCommit) {
        const retryDel = await execGit(worktree.repoRoot, ['branch', '-D', worktree.branch]);
        deletedBranch = retryDel.ok;
      }
    }
  }

  return {
    ok: true,
    removedWorktree,
    deletedBranch,
    message: `Cleaned worktree '${worktree.worktreePath}'${deletedBranch ? ` and deleted branch '${worktree.branch}'` : ''}.`,
    status: await inspectGitWorktreeStatus(worktree),
  };
}

export async function pruneGitWorktrees(cwd: string): Promise<{
  readonly ok: boolean;
  readonly repoRoot?: string;
  readonly message: string;
}> {
  const ctx = await inspectGitWorktreeContext(cwd);
  if (!ctx.isGitRepo) {
    return { ok: false, message: `Directory '${cwd}' is not inside a Git repository.` };
  }
  const res = await execGit(ctx.primaryRepoRoot, ['worktree', 'prune', '--verbose']);
  if (!res.ok) {
    return { ok: false, repoRoot: ctx.primaryRepoRoot, message: res.stderr };
  }
  return {
    ok: true,
    repoRoot: ctx.primaryRepoRoot,
    message: res.stdout || 'Worktree metadata pruned cleanly.',
  };
}

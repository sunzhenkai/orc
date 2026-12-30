import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildExactGitPushCommand,
  FULL_GIT_SHA_RE,
  matchesGitPushScopeBinding,
  parseManagedGitPushCommand,
  sanitizeRemoteDisplayName,
  type GitPushPostReadbackResult,
  type GitPushPreCheckResult,
  type GitPushScopeBinding,
} from '../../domain/git-delivery-scope.js';
import type { RunEventRecord, SessionQuickAction } from '../../domain/types.js';
import { findEnclosingGitRoot, formatDisplayPath } from '../workspace/workspace-inspector.js';

export {
  buildExactGitPushCommand,
  matchesGitPushScopeBinding,
  parseManagedGitPushCommand,
  type GitPushPostReadbackResult,
  type GitPushPreCheckResult,
  type GitPushScopeBinding,
};

const execFileAsync = promisify(execFile);

const GIT_CMD_TIMEOUT_MS = 2000;
const MAX_TOUCHED_PATHS = 60;
const MAX_REPOS_TO_INSPECT = 12;

export type GitDeliveryPendingItem =
  | 'uncommitted_changes'
  | 'unmerged_branch'
  | 'unpushed_commits';

export interface GitRepoDeliveryStatus {
  readonly repoRoot: string;
  readonly displayRoot: string;
  readonly repoName: string;
  readonly branch: string;
  readonly defaultBranch?: string;
  readonly isWorktree: boolean;
  /** Main/common repository root when `isWorktree` is true (preserved before worktree cleanup). */
  readonly commonRepoRoot?: string;
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly aheadCount: number;
  readonly unmergedCount: number;
  readonly hasUpstream: boolean;
  readonly hasRemote: boolean;
  readonly touchedInRepo: readonly string[];
  readonly pendingItems: readonly GitDeliveryPendingItem[];
  /** Phase 5 Q3: safe remote name (never raw URL/credentials). */
  readonly remoteName?: string;
  /** Phase 5 Q3: explicit full target ref (e.g. `refs/heads/main`). */
  readonly targetFullRef?: string;
  /** Phase 5 Q3: full 40-char verified HEAD SHA. */
  readonly candidateSha?: string;
  /** Phase 5 Q3: expected remote old tip SHA from live remote or tracking ref. */
  readonly expectedRemoteOldSha?: string;
  /** P1: explicit remote ref presence (`absent` for new branch first push). */
  readonly expectedRemoteState?: 'present' | 'absent';
  /** P1: candidate commit tree SHA (`<candidateSha>^{tree}`). */
  readonly candidateTreeSha?: string;
  /** P1: true when remote has multiple push URLs configured (blocked for auto-push). */
  readonly hasMultiplePushUrls?: boolean;
  /** P1: true when new branch lacks a verified remote baseline for commit enumeration. */
  readonly missingBaseline?: boolean;
  /** Phase 5 Q3: whether live remote query succeeded. */
  readonly remoteReadable?: boolean;
  /** Phase 5 Q3: ordered full SHAs in `expectedRemoteOldSha..candidateSha`. */
  readonly pendingCommitShas?: readonly string[];
  /** Phase 5 Q3: true when unmerged conflict entries or MERGE/REBASE/CHERRY_PICK_HEAD exist. */
  readonly hasConflicts?: boolean;
  /** Phase 5 Q3: true when worktree has zero dirty files, zero untracked files, and zero conflicts. */
  readonly worktreeMatchesCandidate?: boolean;
  /** Phase 5 Q3: bound push delivery scope when remote/target/SHAs are resolved. */
  readonly deliveryScope?: GitPushScopeBinding;
}

export interface GitDeliverySnapshot {
  readonly touchedPaths: readonly string[];
  readonly touchedDisplayPaths: readonly string[];
  readonly repos: readonly GitRepoDeliveryStatus[];
  readonly hasPendingDelivery: boolean;
  readonly summaryLine: string;
}

export interface ToolCallLike {
  readonly name?: string;
  readonly title?: string;
  readonly input?: unknown;
}

const FILE_MUTATING_TOOL_BASES = new Set([
  'edit_file',
  'write_file',
  'create_file',
  'delete_file',
  'remove_file',
  'patch_file',
  'apply_patch',
  'multi_edit',
  'multiedit',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'notebook_edit',
  'edit',
  'write',
]);

const PATH_INPUT_KEYS = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'TargetFile',
  'target_file',
  'targetFile',
  'AbsolutePath',
  'absolutePath',
  'filename',
  'fileName',
  'file',
  'notebook_path',
] as const;

const PATH_ARRAY_INPUT_KEYS = ['paths', 'files', 'file_paths', 'filePaths'] as const;

function normalizeToolBaseName(rawName?: string): string {
  if (!rawName) return '';
  const lower = rawName.trim().toLowerCase();
  const tail = lower.split(/[.:/]/u).pop() ?? lower;
  return tail;
}

export function isFileMutatingToolName(rawName?: string): boolean {
  const base = normalizeToolBaseName(rawName);
  return base.length > 0 && FILE_MUTATING_TOOL_BASES.has(base);
}

const TRAILING_ANNOTATION_STATUS_RE =
  /\s+\((?:updated|modified|added|created|deleted|removed|edited|changed|new|fixed|renamed|refactored|tested|verified|passed|clean|untracked|staged)\)$/iu;
const MARKDOWN_LINK_RE = /^\[[^\]]+\]\(([^)]+)\)$/u;
const NON_WINDOWS_SCHEME_RE = /^([a-z][a-z0-9+.-]*):/iu;

function stripWrappingQuotes(value: string): string {
  let out = value.trim();
  while (
    out.length >= 2 &&
    ((out.startsWith('`') && out.endsWith('`')) ||
      (out.startsWith('"') && out.endsWith('"')) ||
      (out.startsWith("'") && out.endsWith("'")) ||
      (out.startsWith('<') && out.endsWith('>')))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function decodeFileUriPath(fileUri: string): string | undefined {
  let rest = fileUri.slice('file://'.length);
  if (rest.toLowerCase().startsWith('localhost/')) {
    rest = rest.slice('localhost'.length);
  }
  const withoutFrag = rest.split('#')[0]?.split('?')[0] ?? '';
  if (!withoutFrag) return undefined;
  try {
    return decodeURIComponent(withoutFrag);
  } catch {
    return withoutFrag;
  }
}

export function expandHomeAndResolve(rawPath: string, cwd: string): string | undefined {
  if (!rawPath || rawPath.includes('\n') || rawPath.includes('\r') || rawPath.includes('\0')) {
    return undefined;
  }

  let cleaned = stripWrappingQuotes(rawPath);
  if (!cleaned) return undefined;

  // Strip common trailing prose annotations (` — updated`, `（已修改）`, ` (modified)`)
  cleaned = cleaned
    .replace(/\s+(?:—|–)\s+.*$/u, '')
    .replace(/\s*（[^）]*）$/u, '')
    .replace(TRAILING_ANNOTATION_STATUS_RE, '')
    .trim();
  cleaned = stripWrappingQuotes(cleaned);
  if (!cleaned) return undefined;

  // Unwrap Markdown link `[label](target)` (e.g. `[mission-strip.ts](file:///abs/path#L10-L20)`)
  const mdMatch = MARKDOWN_LINK_RE.exec(cleaned);
  if (mdMatch?.[1]) {
    cleaned = stripWrappingQuotes(mdMatch[1]);
    if (!cleaned) return undefined;
  }

  // Handle URI schemes (`file://...` -> local path; reject `http://`, `https://`, `mailto:`, etc.)
  const schemeMatch = NON_WINDOWS_SCHEME_RE.exec(cleaned);
  if (schemeMatch?.[1]) {
    const scheme = schemeMatch[1].toLowerCase();
    // Preserve Windows drive letters like `C:\foo` or `C:/foo`
    const isWindowsDrive = scheme.length === 1 && /^.[\\/]/u.test(cleaned.slice(1));
    if (!isWindowsDrive) {
      if (scheme === 'file' && cleaned.toLowerCase().startsWith('file://')) {
        const decoded = decodeFileUriPath(cleaned);
        return decoded ? path.resolve(decoded) : undefined;
      }
      return undefined;
    }
  }

  // Strip line/column anchors (`#L10-L20`, `:42`, `:42:10`, `:42-60`)
  cleaned = cleaned
    .replace(/#L\d+(?:-L?\d+)?$/iu, '')
    .replace(/(?<=[^:/\\]):\d+(?::\d+)?(?:-\d+)?$/u, '')
    .trim();
  if (!cleaned) return undefined;

  if (cleaned === '~') return os.homedir();
  if (cleaned.startsWith('~/') || cleaned.startsWith(`~${path.sep}`)) {
    return path.resolve(path.join(os.homedir(), cleaned.slice(2)));
  }
  return path.resolve(cwd, cleaned);
}

/**
 * Resolves the main/common Git repository root for a path inside an existing repository or
 * linked worktree (before worktree cleanup deletes the `.git` pointer).
 */
export async function resolveGitCommonRepoRoot(
  targetPath: string,
  cwd = process.cwd(),
): Promise<string | undefined> {
  const absPath = expandHomeAndResolve(targetPath, cwd);
  if (!absPath) return undefined;
  const existingDir = await resolveExistingDirForPath(absPath);
  if (!existingDir) return undefined;
  const [topLevel, gitCommonDirRaw] = await Promise.all([
    runGit(existingDir, ['rev-parse', '--show-toplevel']),
    runGit(existingDir, ['rev-parse', '--git-common-dir']),
  ]);
  if (!topLevel) return undefined;
  const canonicalTop = path.resolve(topLevel);
  if (crossesDeletedWorktreeContainer(canonicalTop, existingDir, absPath)) {
    return undefined;
  }
  if (!gitCommonDirRaw) return canonicalTop;
  const gitCommonDir = path.resolve(canonicalTop, gitCommonDirRaw);
  if (path.basename(gitCommonDir) === '.git') {
    return path.dirname(gitCommonDir);
  }
  return canonicalTop;
}

function extractPathsFromPatchText(patchText: string, cwd: string): string[] {
  const found: string[] = [];
  for (const line of patchText.split(/\r?\n/u)) {
    const updateMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/u.exec(line);
    if (updateMatch?.[1]) {
      const resolved = expandHomeAndResolve(updateMatch[1], cwd);
      if (resolved) found.push(resolved);
      continue;
    }
    const diffMatch = /^diff --git a\/.+ b\/(.+?)\s*$/u.exec(line);
    if (diffMatch?.[1]) {
      const resolved = expandHomeAndResolve(diffMatch[1], cwd);
      if (resolved) found.push(resolved);
    }
  }
  return found;
}

function extractRawPathsFromTool(tool: ToolCallLike, cwd: string): string[] {
  const out: string[] = [];
  const input = tool.input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    for (const key of PATH_INPUT_KEYS) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim()) {
        const resolved = expandHomeAndResolve(val, cwd);
        if (resolved) out.push(resolved);
      }
    }
    for (const key of PATH_ARRAY_INPUT_KEYS) {
      const val = rec[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string' && item.trim()) {
            const resolved = expandHomeAndResolve(item, cwd);
            if (resolved) out.push(resolved);
          }
        }
      }
    }
    const patch = rec['patch'] ?? rec['input'] ?? rec['diff'];
    if (typeof patch === 'string' && patch.trim()) {
      out.push(...extractPathsFromPatchText(patch, cwd));
    }
  } else if (typeof input === 'string' && input.trim()) {
    out.push(...extractPathsFromPatchText(input, cwd));
  }

  if (out.length === 0 && typeof tool.title === 'string') {
    const title = tool.title.trim();
    const filePrefix = /^(?:File|Edit|Write|Create|Delete)\s+(.+)$/iu.exec(title);
    if (filePrefix?.[1]) {
      const resolved = expandHomeAndResolve(filePrefix[1], cwd);
      if (resolved) out.push(resolved);
    }
  }

  return out;
}

export function extractTouchedPathsFromTools(
  tools: readonly ToolCallLike[],
  cwd: string,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tool of tools) {
    if (!isFileMutatingToolName(tool.name)) continue;
    for (const p of extractRawPathsFromTool(tool, cwd)) {
      if (seen.has(p)) continue;
      seen.add(p);
      out.push(p);
      if (out.length >= MAX_TOUCHED_PATHS) return out;
    }
  }
  return out;
}

export function extractTouchedPathsFromRunEvents(
  events: readonly RunEventRecord[],
  cwd: string,
): string[] {
  const tools: ToolCallLike[] = [];
  for (const ev of events) {
    if (ev.type !== 'tool.started') continue;
    const payload = ev.payload;
    const name =
      typeof payload['toolName'] === 'string'
        ? payload['toolName']
        : typeof payload['name'] === 'string'
          ? payload['name']
          : undefined;
    const title = typeof payload['title'] === 'string' ? payload['title'] : undefined;
    const input = payload['input'];
    tools.push({
      ...(name ? { name } : {}),
      ...(title ? { title } : {}),
      ...(input !== undefined ? { input } : {}),
    });
  }
  return extractTouchedPathsFromTools(tools, cwd);
}

async function runGit(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      timeout: GIT_CMD_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

const WORKTREE_CONTAINER_SEGMENTS = new Set(['worktrees', '.worktrees']);

async function resolveExistingDirForPath(targetPath: string): Promise<string | undefined> {
  let cursor = path.resolve(targetPath);
  for (let i = 0; i < 6; i += 1) {
    try {
      const st = await fs.stat(cursor);
      return st.isDirectory() ? cursor : path.dirname(cursor);
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return undefined;
      cursor = parent;
    }
  }
  return undefined;
}

function crossesDeletedWorktreeContainer(
  canonicalRoot: string,
  existingDir: string,
  absPath: string,
): boolean {
  // Only guard when at least one parent directory of `absPath` no longer exists (e.g. a cleaned
  // linked worktree), never when merely a leaf file was deleted inside an existing directory.
  if (path.resolve(existingDir) === path.resolve(path.dirname(absPath))) return false;
  const rel = path.relative(canonicalRoot, absPath);
  if (!rel || rel.startsWith('..')) return false;
  const segments = rel.split(/[\\/]/u);
  return segments.some((seg) => WORKTREE_CONTAINER_SEGMENTS.has(seg));
}

async function resolveDefaultBranch(repoRoot: string): Promise<string | undefined> {
  const sym = await runGit(repoRoot, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (sym) {
    const stripped = sym.replace(/^origin\//u, '').trim();
    if (stripped) return stripped;
  }
  for (const candidate of ['main', 'master']) {
    const exists = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`]);
    if (exists) return candidate;
  }
  return undefined;
}

async function inspectSingleRepoDelivery(
  repoRoot: string,
  touchedInRepo: readonly string[],
): Promise<GitRepoDeliveryStatus | undefined> {
  const [topLevel, gitDirRaw, gitCommonDirRaw, branchRaw, statusRaw, remotesRaw] = await Promise.all([
    runGit(repoRoot, ['rev-parse', '--show-toplevel']),
    runGit(repoRoot, ['rev-parse', '--git-dir']),
    runGit(repoRoot, ['rev-parse', '--git-common-dir']),
    runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(repoRoot, ['status', '--porcelain=v1']),
    runGit(repoRoot, ['remote']),
  ]);

  if (!topLevel) return undefined;
  const canonicalRoot = path.resolve(topLevel);
  const gitDir = gitDirRaw ? path.resolve(canonicalRoot, gitDirRaw) : undefined;
  const gitCommonDir = gitCommonDirRaw ? path.resolve(canonicalRoot, gitCommonDirRaw) : undefined;
  const isWorktree = Boolean(gitDir && gitCommonDir && gitDir !== gitCommonDir);
  const commonRepoRoot =
    isWorktree && gitCommonDir && path.basename(gitCommonDir) === '.git'
      ? path.dirname(gitCommonDir)
      : undefined;
  const branch = branchRaw || 'HEAD';

  let dirtyCount = 0;
  let untrackedCount = 0;
  let hasConflicts = false;
  const CONFLICT_STATUS_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  if (statusRaw) {
    for (const rawLine of statusRaw.split(/\r?\n/u)) {
      if (!rawLine || rawLine.length < 2) continue;
      const xy = rawLine.slice(0, 2);
      if (CONFLICT_STATUS_CODES.has(xy)) {
        hasConflicts = true;
      }
      if (rawLine.startsWith('??')) untrackedCount += 1;
      else dirtyCount += 1;
    }
  }
  if (!hasConflicts && gitDir) {
    for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
      try {
        await fs.access(path.join(gitDir, marker));
        hasConflicts = true;
        break;
      } catch {
        // marker not present
      }
    }
  }

  const remotes = (remotesRaw ?? '')
    .split(/\r?\n/u)
    .map((r) => r.trim())
    .filter(Boolean);
  const hasRemote = remotes.length > 0;
  const defaultBranch = await resolveDefaultBranch(canonicalRoot);

  const upstream = await runGit(canonicalRoot, [
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{u}',
  ]);
  const hasUpstream = Boolean(upstream);

  let aheadCount = 0;
  if (hasUpstream) {
    const rawAhead = await runGit(canonicalRoot, ['rev-list', '--count', '@{u}..HEAD']);
    aheadCount = rawAhead ? Number.parseInt(rawAhead, 10) || 0 : 0;
  } else if (hasRemote && defaultBranch) {
    const remoteDefaultRef = `refs/remotes/origin/${defaultBranch}`;
    const hasRemoteDefault = Boolean(
      await runGit(canonicalRoot, ['rev-parse', '--verify', '--quiet', remoteDefaultRef]),
    );
    if (hasRemoteDefault) {
      const rawAhead = await runGit(canonicalRoot, ['rev-list', '--count', `${remoteDefaultRef}..HEAD`]);
      aheadCount = rawAhead ? Number.parseInt(rawAhead, 10) || 0 : 0;
    }
  }

  let unmergedCount = 0;
  if (branch !== 'HEAD' && defaultBranch && branch !== defaultBranch) {
    const rawUnmerged = await runGit(canonicalRoot, ['rev-list', '--count', `${defaultBranch}..HEAD`]);
    unmergedCount = rawUnmerged ? Number.parseInt(rawUnmerged, 10) || 0 : 0;
  }

  // Phase 5 Q3 + P1: bind exact candidate SHA, tree SHA, safe remote name, push URL digest, full target ref, expected old SHA/state, and pending commit set
  const candidateShaRaw = await runGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD']);
  const candidateSha = candidateShaRaw && FULL_GIT_SHA_RE.test(candidateShaRaw) ? candidateShaRaw : undefined;
  const candidateTreeRaw = candidateSha
    ? await runGit(canonicalRoot, ['rev-parse', '--verify', `${candidateSha}^{tree}`])
    : undefined;
  const candidateTreeSha =
    candidateTreeRaw && FULL_GIT_SHA_RE.test(candidateTreeRaw) ? candidateTreeRaw : undefined;
  const upstreamRemote = upstream?.includes('/') ? upstream.split('/')[0] : undefined;
  const upstreamBranch = upstream?.includes('/') ? upstream.slice(upstream.indexOf('/') + 1) : undefined;
  const rawRemoteName =
    upstreamRemote && remotes.includes(upstreamRemote)
      ? upstreamRemote
      : remotes.includes('origin')
        ? 'origin'
        : remotes[0];
  const remoteName = rawRemoteName ? sanitizeRemoteDisplayName(rawRemoteName) : undefined;
  const targetBranch = upstreamBranch || (branch !== 'HEAD' ? branch : defaultBranch);
  const targetFullRef = targetBranch ? `refs/heads/${targetBranch}` : undefined;

  let expectedRemoteOldSha: string | undefined;
  let expectedRemoteState: 'present' | 'absent' | undefined;
  let remoteReadable: boolean | undefined;
  let hasMultiplePushUrls = false;
  let remotePushTargetDigest: string | undefined;
  if (remoteName && targetFullRef) {
    const pushTarget = await inspectRemotePushTarget(canonicalRoot, remoteName);
    if (!pushTarget.ok) {
      if (pushTarget.code === 'multiple_push_urls_forbidden') {
        hasMultiplePushUrls = true;
      }
    } else {
      remotePushTargetDigest = pushTarget.pushTargetDigest;
    }

    const lsRes = await runGitDetailed(canonicalRoot, [
      'ls-remote',
      '--heads',
      remoteName,
      targetFullRef,
    ]);
    if (lsRes.ok) {
      remoteReadable = true;
      const firstLine = lsRes.stdout.split(/\r?\n/u).find((l) => l.trim().length > 0);
      const parsedSha = firstLine?.trim().split(/\s+/u)[0];
      if (parsedSha && FULL_GIT_SHA_RE.test(parsedSha)) {
        expectedRemoteOldSha = parsedSha;
        expectedRemoteState = 'present';
      } else if (!firstLine) {
        // Remote is reachable, target branch does not exist yet on remote (new feature branch first push)
        expectedRemoteOldSha = ZERO_GIT_SHA;
        expectedRemoteState = 'absent';
      }
    } else {
      remoteReadable = false;
      const trackingRef = hasUpstream ? '@{u}' : `refs/remotes/${remoteName}/${targetBranch}`;
      const fallbackSha = await runGit(canonicalRoot, ['rev-parse', '--verify', '--quiet', trackingRef]);
      if (fallbackSha && FULL_GIT_SHA_RE.test(fallbackSha)) {
        expectedRemoteOldSha = fallbackSha;
        expectedRemoteState = 'present';
      }
    }
  }

  let pendingCommitShas: string[] | undefined;
  let missingBaseline = false;
  if (candidateSha && expectedRemoteOldSha) {
    if (expectedRemoteOldSha === ZERO_GIT_SHA && remoteName) {
      const resolvedNew = await resolveNewBranchPendingCommits(
        canonicalRoot,
        remoteName,
        candidateSha,
        defaultBranch,
      );
      if (!resolvedNew.hasVerifiedBaseline) {
        missingBaseline = true;
      } else {
        pendingCommitShas = [...resolvedNew.commits];
      }
    } else {
      const revListRaw = await runGit(canonicalRoot, [
        'rev-list',
        '--reverse',
        `${expectedRemoteOldSha}..${candidateSha}`,
      ]);
      if (revListRaw !== undefined) {
        pendingCommitShas = revListRaw
          .split(/\r?\n/u)
          .map((s) => s.trim())
          .filter((s) => FULL_GIT_SHA_RE.test(s));
      }
    }
  }

  const worktreeMatchesCandidate = dirtyCount === 0 && untrackedCount === 0 && !hasConflicts;
  const deliveryScope: GitPushScopeBinding | undefined =
    remoteName &&
    targetFullRef &&
    expectedRemoteOldSha &&
    candidateSha &&
    !hasMultiplePushUrls &&
    !missingBaseline
      ? {
          repoRoot: canonicalRoot,
          repoName: path.basename(canonicalRoot),
          remoteName,
          targetFullRef,
          expectedRemoteOldSha,
          ...(expectedRemoteState ? { expectedRemoteState } : {}),
          candidateSha,
          ...(candidateTreeSha ? { candidateTreeSha } : {}),
          ...(remotePushTargetDigest ? { remotePushTargetDigest } : {}),
          pendingCommitShas: pendingCommitShas ?? [],
        }
      : undefined;

  const pendingItems: GitDeliveryPendingItem[] = [];
  if (dirtyCount > 0 || untrackedCount > 0) {
    pendingItems.push('uncommitted_changes');
  }
  if (unmergedCount > 0) {
    pendingItems.push('unmerged_branch');
  }
  if (aheadCount > 0 || (expectedRemoteState === 'absent' && (pendingCommitShas?.length ?? 0) > 0)) {
    pendingItems.push('unpushed_commits');
  }

  return {
    repoRoot: canonicalRoot,
    displayRoot: formatDisplayPath(canonicalRoot),
    repoName: path.basename(canonicalRoot),
    branch,
    ...(defaultBranch ? { defaultBranch } : {}),
    isWorktree,
    ...(commonRepoRoot ? { commonRepoRoot } : {}),
    dirtyCount,
    untrackedCount,
    aheadCount,
    unmergedCount,
    hasUpstream,
    hasRemote,
    touchedInRepo,
    pendingItems,
    ...(remoteName ? { remoteName } : {}),
    ...(targetFullRef ? { targetFullRef } : {}),
    ...(candidateSha ? { candidateSha } : {}),
    ...(candidateTreeSha ? { candidateTreeSha } : {}),
    ...(expectedRemoteOldSha ? { expectedRemoteOldSha } : {}),
    ...(expectedRemoteState ? { expectedRemoteState } : {}),
    ...(hasMultiplePushUrls ? { hasMultiplePushUrls: true } : {}),
    ...(missingBaseline ? { missingBaseline: true } : {}),
    ...(remoteReadable !== undefined ? { remoteReadable } : {}),
    ...(pendingCommitShas ? { pendingCommitShas } : {}),
    hasConflicts,
    worktreeMatchesCandidate,
    ...(deliveryScope ? { deliveryScope } : {}),
  };
}

export function formatRepoDeliveryLine(repo: GitRepoDeliveryStatus): string {
  const wtTag = repo.isWorktree ? 'worktree · ' : '';
  const parts: string[] = [];
  if (repo.dirtyCount > 0 || repo.untrackedCount > 0) {
    const fileBits: string[] = [];
    if (repo.dirtyCount > 0) fileBits.push(`${repo.dirtyCount} 处修改`);
    if (repo.untrackedCount > 0) fileBits.push(`${repo.untrackedCount} 个新增未跟踪`);
    parts.push(`未提交（${fileBits.join(' + ')}）`);
  }
  if (repo.unmergedCount > 0) {
    parts.push(
      `未合入 ${repo.defaultBranch ?? '主分支'}（领先 ${repo.unmergedCount} 个提交）`,
    );
  }
  if (repo.aheadCount > 0) {
    parts.push(`未推送（领先远端 ${repo.aheadCount} 个提交）`);
  }
  const statusText = parts.length > 0 ? parts.join('；') : '工作区干净且已同步';
  return `${repo.repoName}（${wtTag}${repo.displayRoot}，分支 ${repo.branch}）：${statusText}`;
}

export async function inspectGitDeliveryState(options: {
  readonly touchedPaths: readonly string[];
  readonly cwd: string;
  /** Optional explicit Git repo/worktree roots (e.g. a task's bound worktree) to always inspect. */
  readonly extraRepoRoots?: readonly string[];
}): Promise<GitDeliverySnapshot> {
  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const raw of options.touchedPaths) {
    const resolved = expandHomeAndResolve(raw, options.cwd);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    uniquePaths.push(resolved);
    if (uniquePaths.length >= MAX_TOUCHED_PATHS) break;
  }

  const touchedDisplayPaths = uniquePaths.map((p) => formatDisplayPath(p));
  const extraRoots = (options.extraRepoRoots ?? [])
    .map((raw) => expandHomeAndResolve(raw, options.cwd))
    .filter((p): p is string => Boolean(p));

  if (uniquePaths.length === 0 && extraRoots.length === 0) {
    return {
      touchedPaths: [],
      touchedDisplayPaths: [],
      repos: [],
      hasPendingDelivery: false,
      summaryLine: '',
    };
  }

  const repoFilesMap = new Map<string, string[]>();
  for (const absPath of uniquePaths) {
    const existingDir = await resolveExistingDirForPath(absPath);
    if (!existingDir) continue;
    const enclosing = await findEnclosingGitRoot(existingDir);
    if (!enclosing) continue;
    const canonicalRoot = path.resolve(enclosing);
    if (crossesDeletedWorktreeContainer(canonicalRoot, existingDir, absPath)) {
      continue;
    }
    if (!repoFilesMap.has(canonicalRoot)) {
      if (repoFilesMap.size >= MAX_REPOS_TO_INSPECT) continue;
      repoFilesMap.set(canonicalRoot, []);
    }
    const rel = path.relative(canonicalRoot, absPath);
    if (rel && !rel.startsWith('..')) {
      repoFilesMap.get(canonicalRoot)!.push(rel);
    }
  }

  for (const rootCandidate of extraRoots) {
    try {
      const st = await fs.stat(rootCandidate);
      if (!st.isDirectory()) continue;
    } catch {
      continue;
    }
    const enclosing = await findEnclosingGitRoot(rootCandidate);
    if (!enclosing) continue;
    const canonicalRoot = path.resolve(enclosing);
    if (!repoFilesMap.has(canonicalRoot) && repoFilesMap.size < MAX_REPOS_TO_INSPECT) {
      repoFilesMap.set(canonicalRoot, []);
    }
  }

  const repos: GitRepoDeliveryStatus[] = [];
  for (const [repoRoot, relFiles] of repoFilesMap.entries()) {
    const inspected = await inspectSingleRepoDelivery(repoRoot, relFiles);
    if (inspected) repos.push(inspected);
  }

  const pendingRepos = repos.filter((r) => r.pendingItems.length > 0);
  const hasPendingDelivery = pendingRepos.length > 0;
  const summaryLine = (hasPendingDelivery ? pendingRepos : repos)
    .map((r) => formatRepoDeliveryLine(r))
    .join(' | ');

  return {
    touchedPaths: uniquePaths,
    touchedDisplayPaths,
    repos,
    hasPendingDelivery,
    summaryLine,
  };
}

/**
 * Builds deterministic, actionable quick-reply dispositions for pending Git delivery states
 * so a task never dead-ends on `[标已读]` while uncommitted/unmerged/unpushed changes exist.
 */
export function buildGitDeliveryQuickActions(
  snapshot: GitDeliverySnapshot | undefined,
  options?: {
    readonly verificationBasis?: string;
    readonly deliveryActionIdsByRepoRoot?: ReadonlyMap<string, string>;
  },
): SessionQuickAction[] {
  if (!snapshot?.hasPendingDelivery) return [];
  const pending = snapshot.repos.filter((r) => r.pendingItems.length > 0);
  if (pending.length === 0) return [];

  const primary = pending[0]!;
  const multi = pending.length > 1;
  const targetDesc = multi
    ? `${pending.map((r) => r.repoName).join('、')}（共 ${pending.length} 个仓库）`
    : `${primary.repoName}（${primary.displayRoot}，分支 ${primary.branch}）`;

  const hasUncommitted = pending.some((r) => r.pendingItems.includes('uncommitted_changes'));
  const hasWorktreeOrUnmerged = pending.some(
    (r) => r.isWorktree || r.pendingItems.includes('unmerged_branch'),
  );
  const hasUnpushed = pending.some((r) => r.pendingItems.includes('unpushed_commits'));
  const hasRemote = pending.some((r) => r.hasRemote);
  const defaultBranchLabel = primary.defaultBranch ?? '主分支';

  const actions: SessionQuickAction[] = [];

  const targetRemoteLabel = primary.remoteName ?? 'origin';
  const targetFullRefLabel =
    primary.targetFullRef ?? `refs/heads/${primary.defaultBranch ?? primary.branch}`;
  const fixedPushConstraint = `推送阶段仅允许按验收后的完整固定 SHA 精确快进推送至 ${targetRemoteLabel} ${targetFullRefLabel}（禁止浮动分支/HEAD 与 force，推送后回读远端 SHA 一致再单独清理）`;

  if (hasUncommitted) {
    if (hasWorktreeOrUnmerged) {
      if (hasRemote) {
        actions.push({
          id: String(actions.length + 1),
          label: '提交、合入并推送',
          kind: 'reply',
          prompt: `将 ${targetDesc} 的未提交改动按范围 commit（排除无关文件），合入 ${defaultBranchLabel} 并在新树重验，经密钥扫描后执行推送；${fixedPushConstraint}${primary.isWorktree ? '，核验一致后再清理对应 worktree 与临时分支' : ''}。`,
          description: `一次完成提交、合入 ${defaultBranchLabel}、精确 SHA 推送${primary.isWorktree ? '（回读后清 worktree）' : ''}`,
          recommended: true,
        });
        actions.push({
          id: String(actions.length + 1),
          label: '仅本地提交合入',
          kind: 'reply',
          prompt: `将 ${targetDesc} 的未提交改动 commit 并合入 ${defaultBranchLabel}${primary.isWorktree ? '，按需构建并清理对应 worktree' : ''}，暂不推送远端。`,
          description: `本地提交并合入 ${defaultBranchLabel}，暂不推送`,
        });
      } else {
        actions.push({
          id: String(actions.length + 1),
          label: '提交并合入主分支',
          kind: 'reply',
          prompt: `将 ${targetDesc} 的未提交改动 commit 并合入 ${defaultBranchLabel}${primary.isWorktree ? '，按需构建并清理对应 worktree 与临时分支' : ''}。`,
          description: `提交 ${primary.repoName} 改动并合入 ${defaultBranchLabel}`,
          recommended: true,
        });
      }
      actions.push({
        id: String(actions.length + 1),
        label: '仅本地 commit',
        kind: 'reply',
        prompt: `仅将 ${targetDesc} 当前改动执行本地 commit，暂不合并或推送。`,
        description: '仅提交到当前分支，不合并也不推送',
      });
    } else if (hasRemote) {
      actions.push({
        id: String(actions.length + 1),
        label: '提交并推送改动',
        kind: 'reply',
        prompt: `将 ${targetDesc} 当前未提交的改动执行 commit 并完成重验，经密钥扫描后推送；${fixedPushConstraint}，再汇报最新状态。`,
        description: `提交并按固定 SHA 精确推送 ${primary.repoName} 的本地改动`,
        recommended: true,
      });
      actions.push({
        id: String(actions.length + 1),
        label: '仅本地 commit',
        kind: 'reply',
        prompt: `仅将 ${targetDesc} 当前未提交的改动执行本地 commit，暂不推送远端。`,
        description: '仅提交到本地分支，暂不推送',
      });
    } else {
      actions.push({
        id: String(actions.length + 1),
        label: '仅本地 commit',
        kind: 'reply',
        prompt: `将 ${targetDesc} 当前未提交的改动执行本地 commit。`,
        description: '提交到本地分支',
        recommended: true,
      });
    }
    actions.push({
      id: String(actions.length + 1),
      label: '先看改动 diff',
      kind: 'reply',
      prompt: `展示 ${targetDesc} 的 git status 与关键 diff 摘要，再决定是否提交与发布。`,
      description: '复核未提交文件与关键变更后再决定',
    });
    return actions;
  }

  if (hasWorktreeOrUnmerged) {
    if (hasRemote) {
      actions.push({
        id: String(actions.length + 1),
        label: '合入主分支并推送',
        kind: 'reply',
        prompt: `将 ${targetDesc} 的已提交改动合入 ${defaultBranchLabel} 并在新树重验，经密钥扫描后推送；${fixedPushConstraint}${primary.isWorktree ? '，核验一致后再清理对应 worktree 与临时分支' : ''}。`,
        description: `合入 ${defaultBranchLabel} 并按固定 SHA 精确推送远端`,
        recommended: true,
      });
      actions.push({
        id: String(actions.length + 1),
        label: '仅本地合入主分支',
        kind: 'reply',
        prompt: `将 ${targetDesc} 的已提交改动合入 ${defaultBranchLabel}${primary.isWorktree ? '，并清理对应 worktree' : ''}，暂不推送远端。`,
        description: `仅合入本地 ${defaultBranchLabel}，暂不推送`,
      });
    } else {
      actions.push({
        id: String(actions.length + 1),
        label: '合入主分支',
        kind: 'reply',
        prompt: `将 ${targetDesc} 的已提交改动合入 ${defaultBranchLabel}${primary.isWorktree ? '，并清理对应 worktree' : ''}。`,
        description: `合入 ${defaultBranchLabel}`,
        recommended: true,
      });
    }
    return actions;
  }

  if (hasUnpushed) {
    const pushableRepos = pending.filter(
      (r) =>
        r.pendingItems.includes('unpushed_commits') &&
        r.worktreeMatchesCandidate &&
        !r.hasConflicts &&
        r.remoteReadable !== false &&
        Boolean(r.deliveryScope),
    );
    const basisNote = options?.verificationBasis?.trim()
      ? `（验证依据：${options.verificationBasis.trim().slice(0, 120)}）`
      : '';

    if (pushableRepos.length > 0) {
      for (const repo of pushableRepos) {
        const scope = repo.deliveryScope!;
        const exactPushCmd = buildExactGitPushCommand(scope);
        const oldLabel =
          scope.expectedRemoteState === 'absent' || scope.expectedRemoteOldSha === ZERO_GIT_SHA
            ? 'absent(新分支)'
            : scope.expectedRemoteOldSha.slice(0, 12);
        const deliveryActionId = options?.deliveryActionIdsByRepoRoot?.get(repo.repoRoot);
        const label =
          pushableRepos.length > 1 ? `推送 ${repo.repoName}` : '推送到远端';
        actions.push({
          id: String(actions.length + 1),
          label,
          kind: 'reply',
          prompt: `经密钥扫描与执行前远端校验后，目标 ${scope.remoteName} ${scope.targetFullRef}，预期远端基线 ${oldLabel}，已验证候选 ${scope.candidateSha}（共 ${scope.pendingCommitShas.length} 个提交），仅执行单一精确快进推送 \`${exactPushCmd}\`（禁止浮动分支/force）并在推送后回读远端 SHA 核对${basisNote}；校验一致后再单独处理清理。`,
          description: `精确快进推送 ${repo.repoName} ${scope.candidateSha.slice(0, 12)} → ${scope.remoteName} ${scope.targetFullRef}（旧值 ${oldLabel}，${scope.pendingCommitShas.length} 提交）`,
          ...(pushableRepos.length === 1 ? { recommended: true } : {}),
          ...(deliveryActionId ? { deliveryActionId } : {}),
        });
      }
    } else {
      const scope = primary.deliveryScope;
      const exactPushCmd = scope ? buildExactGitPushCommand(scope) : undefined;
      const scopeDetail =
        scope && !multi
          ? `目标 ${scope.remoteName} ${scope.targetFullRef}，预期远端基线 ${scope.expectedRemoteOldSha.slice(0, 12)}，已验证候选 ${scope.candidateSha}（共 ${scope.pendingCommitShas.length} 个提交），仅执行单一精确快进推送 \`${exactPushCmd}\`（禁止浮动分支/force）并在推送后回读远端 SHA 核对`
          : `将 ${targetDesc} 领先远端的本任务提交按固定候选 SHA 精确推送到远端并回读校验`;
      actions.push({
        id: String(actions.length + 1),
        label: '推送到远端',
        kind: 'reply',
        prompt: `经密钥扫描与执行前远端校验后，${scopeDetail}${basisNote}；校验一致后再单独处理清理。`,
        description:
          scope && !multi
            ? `精确快进推送 ${scope.candidateSha.slice(0, 12)} → ${scope.remoteName} ${scope.targetFullRef}（${scope.pendingCommitShas.length} 提交）`
            : `推送 ${primary.repoName} 本地提交至远端`,
        recommended: true,
      });
    }
  }

  return actions;
}

const ZERO_GIT_SHA = '0'.repeat(40);

async function inspectRemotePushTarget(
  repoRoot: string,
  remoteName: string,
): Promise<
  | { readonly ok: true; readonly pushTargetDigest: string }
  | {
      readonly ok: false;
      readonly code: 'remote_unreadable' | 'multiple_push_urls_forbidden';
      readonly reason: string;
    }
> {
  const urlRes = await runGitDetailed(repoRoot, [
    'remote',
    'get-url',
    '--push',
    '--all',
    remoteName,
  ]);
  if (!urlRes.ok) {
    return {
      ok: false,
      code: 'remote_unreadable',
      reason: `Unable to resolve push URL for remote '${remoteName}': ${urlRes.stderr}`,
    };
  }
  const urls = Array.from(
    new Set(
      urlRes.stdout
        .split(/\r?\n/u)
        .map((u) => u.trim())
        .filter(Boolean),
    ),
  );
  if (urls.length === 0) {
    return {
      ok: false,
      code: 'remote_unreadable',
      reason: `Remote '${remoteName}' has no push URL configured.`,
    };
  }
  if (urls.length > 1) {
    return {
      ok: false,
      code: 'multiple_push_urls_forbidden',
      reason: `Remote '${remoteName}' has ${urls.length} push URLs configured; refusing ambiguous multi-target push.`,
    };
  }
  const digest = crypto.createHash('sha256').update(urls[0]!, 'utf8').digest('hex').slice(0, 16);
  return { ok: true, pushTargetDigest: digest };
}

async function resolveNewBranchPendingCommits(
  repoRoot: string,
  remoteName: string,
  candidateSha: string,
  defaultBranch?: string,
): Promise<{
  readonly hasVerifiedBaseline: boolean;
  readonly baselineRef?: string;
  readonly commits: readonly string[];
}> {
  const effectiveDefault = defaultBranch ?? (await resolveDefaultBranch(repoRoot));
  if (effectiveDefault) {
    const remoteDefaultRef = `refs/remotes/${remoteName}/${effectiveDefault}`;
    const hasRemoteDefault = await runGitDetailed(repoRoot, [
      'rev-parse',
      '--verify',
      '--quiet',
      remoteDefaultRef,
    ]);
    if (hasRemoteDefault.ok && hasRemoteDefault.stdout) {
      const revListRes = await runGitDetailed(repoRoot, [
        'rev-list',
        '--reverse',
        `${remoteDefaultRef}..${candidateSha}`,
      ]);
      if (revListRes.ok) {
        return {
          hasVerifiedBaseline: true,
          baselineRef: remoteDefaultRef,
          commits: revListRes.stdout
            .split(/\r?\n/u)
            .map((s) => s.trim())
            .filter((s) => FULL_GIT_SHA_RE.test(s)),
        };
      }
    }
  }
  // Check whether remote is truly empty (brand new repo with 0 heads); if remote already has heads
  // but no local tracking baseline exists, refuse to fabricate `[candidateSha]` as the full set!
  const allRemoteHeads = await runGitDetailed(repoRoot, ['ls-remote', '--heads', remoteName]);
  if (allRemoteHeads.ok && allRemoteHeads.stdout.trim().length === 0) {
    const allCommitsRes = await runGitDetailed(repoRoot, ['rev-list', '--reverse', candidateSha]);
    if (allCommitsRes.ok) {
      return {
        hasVerifiedBaseline: true,
        commits: allCommitsRes.stdout
          .split(/\r?\n/u)
          .map((s) => s.trim())
          .filter((s) => FULL_GIT_SHA_RE.test(s)),
      };
    }
  }
  return {
    hasVerifiedBaseline: false,
    commits: [],
  };
}

async function runGitDetailed(
  cwd: string,
  args: readonly string[],
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', [...args], {
      cwd,
      timeout: GIT_CMD_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout.trim() : '',
      stderr: typeof e.stderr === 'string' ? e.stderr.trim() : (e.message ?? 'git command failed'),
    };
  }
}

/**
 * Phase 5 Q3 pre-execution verification before running any managed Git push:
 * 1. Validates command syntax & exact-object binding (single push, full 40-char SHA, full target ref, no force, no compound shell).
 * 2. Checks worktree cleanliness, untracked files, and merge/rebase conflicts.
 * 3. Re-resolves candidate commit & live remote tip (`git ls-remote`).
 * 4. Verifies expected remote old SHA matches live remote tip, fast-forward ancestry, and exact commit set (zero extra/leaked commits).
 */
export async function verifyGitPushPreExecution(
  scope: GitPushScopeBinding,
  options?: { readonly commandText?: string; readonly cwd?: string },
): Promise<GitPushPreCheckResult> {
  if (options?.commandText !== undefined) {
    const cmdMatch = matchesGitPushScopeBinding(
      options.commandText,
      scope,
      options.cwd ? { cwd: options.cwd } : undefined,
    );
    if (!cmdMatch.matched) {
      return {
        ok: false,
        code: cmdMatch.code ?? 'push_scope_mismatch',
        reason: cmdMatch.reason ?? 'Push command does not match bound delivery scope.',
        shouldPreserveWorkspace: true,
      };
    }
    const parsedCmd = parseManagedGitPushCommand(options.commandText);
    if (parsedCmd.explicitCwd || options.cwd) {
      const baseCwd = options.cwd ? path.resolve(options.cwd) : path.resolve(scope.repoRoot);
      const effectiveDir = parsedCmd.explicitCwd
        ? path.resolve(baseCwd, parsedCmd.explicitCwd)
        : baseCwd;
      const topRes = await runGitDetailed(effectiveDir, ['rev-parse', '--show-toplevel']);
      if (!topRes.ok || path.resolve(topRes.stdout) !== path.resolve(scope.repoRoot)) {
        return {
          ok: false,
          code: 'push_scope_mismatch',
          reason: `Push directory '${effectiveDir}' resolves outside authorized repository '${path.resolve(scope.repoRoot)}'.`,
          shouldPreserveWorkspace: true,
        };
      }
    }
  }

  const repoRoot = scope.repoRoot;
  // 1) Check working tree conflicts, dirty changes, and untracked files
  const [statusRes, gitDirRes] = await Promise.all([
    runGitDetailed(repoRoot, ['status', '--porcelain=v1']),
    runGitDetailed(repoRoot, ['rev-parse', '--git-dir']),
  ]);
  if (!statusRes.ok) {
    return {
      ok: false,
      code: 'worktree_dirty_or_untracked',
      reason: `Unable to inspect git status in '${repoRoot}': ${statusRes.stderr}`,
      shouldPreserveWorkspace: true,
    };
  }

  const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  let hasConflict = false;
  let dirtyOrUntrackedCount = 0;
  for (const line of statusRes.stdout.split(/\r?\n/u)) {
    if (!line || line.length < 2) continue;
    if (CONFLICT_CODES.has(line.slice(0, 2))) {
      hasConflict = true;
    }
    dirtyOrUntrackedCount += 1;
  }

  if (!hasConflict && gitDirRes.ok && gitDirRes.stdout) {
    const gitDir = path.resolve(repoRoot, gitDirRes.stdout);
    for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
      try {
        await fs.access(path.join(gitDir, marker));
        hasConflict = true;
        break;
      } catch {
        // not present
      }
    }
  }

  if (hasConflict) {
    return {
      ok: false,
      code: 'merge_conflict_detected',
      reason: 'Repository has unresolved merge/rebase conflicts; refusing push and preserving workspace.',
      shouldPreserveWorkspace: true,
    };
  }

  if (dirtyOrUntrackedCount > 0) {
    return {
      ok: false,
      code: 'worktree_dirty_or_untracked',
      reason: `Working tree has ${dirtyOrUntrackedCount} uncommitted or untracked change(s) diverging from verified candidate ${scope.candidateSha.slice(0, 12)}.`,
      shouldPreserveWorkspace: true,
    };
  }

  // 2) Verify candidate SHA resolves to a real commit (and matching tree when pinned)
  const candRes = await runGitDetailed(repoRoot, [
    'rev-parse',
    '--verify',
    `${scope.candidateSha}^{commit}`,
  ]);
  if (!candRes.ok || candRes.stdout !== scope.candidateSha) {
    return {
      ok: false,
      code: 'candidate_sha_not_found',
      reason: `Verified candidate commit '${scope.candidateSha}' could not be resolved in repository.`,
      shouldPreserveWorkspace: true,
    };
  }
  if (scope.candidateTreeSha) {
    const treeRes = await runGitDetailed(repoRoot, [
      'rev-parse',
      '--verify',
      `${scope.candidateSha}^{tree}`,
    ]);
    if (!treeRes.ok || treeRes.stdout !== scope.candidateTreeSha) {
      return {
        ok: false,
        code: 'push_scope_mismatch',
        reason: `Candidate commit tree '${treeRes.stdout || 'unknown'}' does not match verified tree '${scope.candidateTreeSha.slice(0, 12)}'.`,
        shouldPreserveWorkspace: true,
      };
    }
  }

  // 2.5) Verify remote push target URL is unambiguous (single URL) and unchanged since inspection
  const pushTarget = await inspectRemotePushTarget(repoRoot, scope.remoteName);
  if (!pushTarget.ok) {
    return {
      ok: false,
      code: pushTarget.code,
      reason: pushTarget.reason,
      shouldPreserveWorkspace: true,
    };
  }
  if (
    scope.remotePushTargetDigest &&
    pushTarget.pushTargetDigest !== scope.remotePushTargetDigest
  ) {
    return {
      ok: false,
      code: 'remote_target_changed',
      reason: `Remote '${scope.remoteName}' push target changed since candidate verification; re-verify before pushing.`,
      shouldPreserveWorkspace: true,
    };
  }

  // 3) Re-resolve live remote tip via read-only `git ls-remote`
  const lsRes = await runGitDetailed(repoRoot, [
    'ls-remote',
    '--heads',
    scope.remoteName,
    scope.targetFullRef,
  ]);
  if (!lsRes.ok) {
    return {
      ok: false,
      code: 'remote_unreadable',
      reason: `Unable to query remote '${scope.remoteName}' for '${scope.targetFullRef}': ${lsRes.stderr}`,
      shouldPreserveWorkspace: true,
    };
  }

  const firstLine = lsRes.stdout.split(/\r?\n/u).find((l) => l.trim().length > 0);
  const parsedRemoteSha = firstLine?.trim().split(/\s+/u)[0];
  const isNewRemoteBranch =
    scope.expectedRemoteState === 'absent' || scope.expectedRemoteOldSha === ZERO_GIT_SHA;

  if (isNewRemoteBranch) {
    // New remote branch first push: remote MUST still have no head for targetFullRef.
    // If another pusher already created the branch concurrently, fail with remote_tip_advanced!
    if (firstLine) {
      const actualSha = parsedRemoteSha && FULL_GIT_SHA_RE.test(parsedRemoteSha) ? parsedRemoteSha : undefined;
      return {
        ok: false,
        code: 'remote_tip_advanced',
        reason: `Remote '${scope.remoteName}' '${scope.targetFullRef}' was concurrently created${actualSha ? ` at ${actualSha.slice(0, 12)}` : ''} while expecting a new branch; stop and inspect before re-verifying.`,
        ...(actualSha ? { actualRemoteSha: actualSha } : {}),
        shouldPreserveWorkspace: true,
      };
    }

    // Skip `merge-base --is-ancestor` for absent/all-zero SHA; verify pendingCommitShas against verified remote baseline
    const resolvedNew = await resolveNewBranchPendingCommits(
      repoRoot,
      scope.remoteName,
      scope.candidateSha,
    );
    if (!resolvedNew.hasVerifiedBaseline) {
      return {
        ok: false,
        code: 'baseline_missing',
        reason: `Unable to verify new-branch baseline for '${scope.remoteName}' '${scope.targetFullRef}'; fetch remote baseline before pushing.`,
        actualRemoteSha: ZERO_GIT_SHA,
        shouldPreserveWorkspace: true,
      };
    }
    const actualCommits = resolvedNew.commits;
    const expectedSet = new Set(scope.pendingCommitShas);
    const extraCommits = actualCommits.filter((sha) => !expectedSet.has(sha));
    if (
      extraCommits.length > 0 ||
      actualCommits.length !== scope.pendingCommitShas.length ||
      actualCommits.some((sha, idx) => sha !== scope.pendingCommitShas[idx])
    ) {
      return {
        ok: false,
        code: 'commit_set_mismatch',
        reason: `New-branch pending commit set (${actualCommits.length}) does not match authorized commit set (${scope.pendingCommitShas.length}).`,
        actualRemoteSha: ZERO_GIT_SHA,
        ...(extraCommits.length > 0 ? { extraCommitShas: extraCommits } : {}),
        shouldPreserveWorkspace: true,
      };
    }

    return {
      ok: true,
      actualRemoteOldSha: ZERO_GIT_SHA,
      verifiedCandidateSha: scope.candidateSha,
      commitShasToPush: actualCommits,
    };
  }

  const actualRemoteSha = parsedRemoteSha;
  if (!actualRemoteSha || !FULL_GIT_SHA_RE.test(actualRemoteSha)) {
    return {
      ok: false,
      code: 'remote_unreadable',
      reason: `Remote '${scope.remoteName}' returned no valid SHA for '${scope.targetFullRef}'.`,
      shouldPreserveWorkspace: true,
    };
  }

  if (actualRemoteSha !== scope.expectedRemoteOldSha) {
    return {
      ok: false,
      code: 'remote_tip_advanced',
      reason: `Remote '${scope.remoteName}' '${scope.targetFullRef}' moved from expected ${scope.expectedRemoteOldSha.slice(0, 12)} to ${actualRemoteSha.slice(0, 12)}; stop and inspect before re-verifying.`,
      actualRemoteSha,
      shouldPreserveWorkspace: true,
    };
  }

  // 4) Fast-forward ancestry check: actualRemoteSha MUST be an ancestor of candidateSha
  const ancRes = await runGitDetailed(repoRoot, [
    'merge-base',
    '--is-ancestor',
    actualRemoteSha,
    scope.candidateSha,
  ]);
  if (!ancRes.ok) {
    return {
      ok: false,
      code: 'non_fast_forward',
      reason: `Candidate ${scope.candidateSha.slice(0, 12)} is not a fast-forward descendant of remote tip ${actualRemoteSha.slice(0, 12)}.`,
      actualRemoteSha,
      shouldPreserveWorkspace: true,
    };
  }

  // 5) Exact commit set verification: commits in actualRemoteSha..candidateSha MUST match authorized pendingCommitShas
  const revListRes = await runGitDetailed(repoRoot, [
    'rev-list',
    '--reverse',
    `${actualRemoteSha}..${scope.candidateSha}`,
  ]);
  if (!revListRes.ok) {
    return {
      ok: false,
      code: 'commit_set_mismatch',
      reason: `Unable to compute commit range ${actualRemoteSha.slice(0, 12)}..${scope.candidateSha.slice(0, 12)}: ${revListRes.stderr}`,
      actualRemoteSha,
      shouldPreserveWorkspace: true,
    };
  }
  const actualCommits = revListRes.stdout
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .filter((s) => FULL_GIT_SHA_RE.test(s));

  const expectedSet = new Set(scope.pendingCommitShas);
  const extraCommits = actualCommits.filter((sha) => !expectedSet.has(sha));
  if (
    extraCommits.length > 0 ||
    actualCommits.length !== scope.pendingCommitShas.length ||
    actualCommits.some((sha, idx) => sha !== scope.pendingCommitShas[idx])
  ) {
    return {
      ok: false,
      code: 'commit_set_mismatch',
      reason: `Pending commit set (${actualCommits.length}) does not match authorized commit set (${scope.pendingCommitShas.length}).`,
      actualRemoteSha,
      ...(extraCommits.length > 0 ? { extraCommitShas: extraCommits } : {}),
      shouldPreserveWorkspace: true,
    };
  }

  return {
    ok: true,
    actualRemoteOldSha: actualRemoteSha,
    verifiedCandidateSha: scope.candidateSha,
    commitShasToPush: actualCommits,
  };
}

/**
 * Phase 5 Q3 (P1-1): live pre-execution check for managed WorkSession/TaskWorker `git push`
 * commands when no pre-seeded TurnDangerGrant exists (one-time interactive approval).
 * Enforces single pinned 40-char SHA + full ref + no force + clean worktree + no conflicts +
 * readable remote + fast-forward ancestry.
 */
export async function verifyManagedGitPushCommandPreExecution(
  commandText: string,
  cwd?: string,
  options?: {
    readonly expectedVerifiedCandidateSha?: string;
    readonly expectedVerifiedRepoRoot?: string;
  },
): Promise<GitPushPreCheckResult> {
  const parsed = parseManagedGitPushCommand(commandText);
  if (!parsed.valid || !parsed.remoteName || !parsed.sourceRef || !parsed.targetRef) {
    return {
      ok: false,
      code: parsed.rejectCode ?? 'push_scope_mismatch',
      reason:
        parsed.rejectReason ??
        'Managed git push requires a single explicit `<remote> <40-char-sha>:refs/heads/<branch>` without force.',
      shouldPreserveWorkspace: true,
    };
  }

  const baseDir = cwd ? path.resolve(cwd) : process.cwd();
  const effectiveDir = parsed.explicitCwd ? path.resolve(baseDir, parsed.explicitCwd) : baseDir;
  const topRes = await runGitDetailed(effectiveDir, ['rev-parse', '--show-toplevel']);
  if (!topRes.ok || !topRes.stdout) {
    return {
      ok: false,
      code: 'push_scope_mismatch',
      reason: `Unable to resolve Git repository root from '${effectiveDir}': ${topRes.stderr}`,
      shouldPreserveWorkspace: true,
    };
  }
  const repoRoot = path.resolve(topRes.stdout);

  // Reject cross-repository `-C` pointing outside the session's workspace repository
  let cwdRepoRoot: string | undefined;
  if (cwd) {
    const cwdTopRes = await runGitDetailed(baseDir, ['rev-parse', '--show-toplevel']);
    if (cwdTopRes.ok && cwdTopRes.stdout) {
      cwdRepoRoot = path.resolve(cwdTopRes.stdout);
      if (parsed.explicitCwd && cwdRepoRoot !== repoRoot) {
        return {
          ok: false,
          code: 'push_scope_mismatch',
          reason: `Push command '-C ${parsed.explicitCwd}' targets '${repoRoot}', outside session workspace repository '${cwdRepoRoot}'.`,
          shouldPreserveWorkspace: true,
        };
      }
    }
  }

  // P2-6 (A1): When the session has a recorded verified candidate SHA for this repository,
  // reject pushing any unverified commit SHA (e.g. drifted commit C) even via interactive onAsk.
  const expectedVerifiedSha = options?.expectedVerifiedCandidateSha?.trim();
  if (expectedVerifiedSha) {
    const expectedRoot = options?.expectedVerifiedRepoRoot
      ? path.resolve(options.expectedVerifiedRepoRoot)
      : cwdRepoRoot;
    if (!expectedRoot || expectedRoot === repoRoot) {
      if (
        expectedVerifiedSha.startsWith('proof_incomplete:') ||
        expectedVerifiedSha.includes(':snap:')
      ) {
        return {
          ok: false,
          code: 'push_scope_mismatch',
          reason: `Session verification record '${expectedVerifiedSha}' is not a clean commit SHA; re-verify cleanly before pushing '${parsed.sourceRef.slice(0, 12)}'.`,
          shouldPreserveWorkspace: true,
        };
      }
      if (parsed.sourceRef !== expectedVerifiedSha) {
        return {
          ok: false,
          code: 'push_scope_mismatch',
          reason: `Push target SHA '${parsed.sourceRef.slice(0, 12)}' does not match session's verified candidate SHA '${expectedVerifiedSha.slice(0, 12)}'; re-verify before pushing.`,
          shouldPreserveWorkspace: true,
        };
      }
    }
  }

  // Resolve live remote tip & pending commits to delegate to the exact same pre-execution validator
  const lsRes = await runGitDetailed(repoRoot, [
    'ls-remote',
    '--heads',
    parsed.remoteName,
    parsed.targetRef,
  ]);
  if (!lsRes.ok) {
    return {
      ok: false,
      code: 'remote_unreadable',
      reason: `Unable to query remote '${parsed.remoteName}' for '${parsed.targetRef}': ${lsRes.stderr}`,
      shouldPreserveWorkspace: true,
    };
  }
  const firstLine = lsRes.stdout.split(/\r?\n/u).find((l) => l.trim().length > 0);
  const parsedRemoteSha = firstLine?.trim().split(/\s+/u)[0];
  const isNewRemoteBranch = !firstLine;
  const actualRemoteSha = isNewRemoteBranch ? ZERO_GIT_SHA : parsedRemoteSha;
  if (!actualRemoteSha || !FULL_GIT_SHA_RE.test(actualRemoteSha)) {
    return {
      ok: false,
      code: 'remote_unreadable',
      reason: `Remote '${parsed.remoteName}' returned no valid SHA for '${parsed.targetRef}'.`,
      shouldPreserveWorkspace: true,
    };
  }

  let pendingCommitShas: readonly string[];
  if (isNewRemoteBranch) {
    const resolvedNew = await resolveNewBranchPendingCommits(
      repoRoot,
      parsed.remoteName,
      parsed.sourceRef,
    );
    if (!resolvedNew.hasVerifiedBaseline) {
      return {
        ok: false,
        code: 'baseline_missing',
        reason: `Unable to verify new-branch baseline for '${parsed.remoteName}' '${parsed.targetRef}'; fetch remote baseline before pushing.`,
        actualRemoteSha: ZERO_GIT_SHA,
        shouldPreserveWorkspace: true,
      };
    }
    pendingCommitShas = resolvedNew.commits;
  } else {
    const revListRes = await runGitDetailed(repoRoot, [
      'rev-list',
      '--reverse',
      `${actualRemoteSha}..${parsed.sourceRef}`,
    ]);
    pendingCommitShas = revListRes.ok
      ? revListRes.stdout
          .split(/\r?\n/u)
          .map((s) => s.trim())
          .filter((s) => FULL_GIT_SHA_RE.test(s))
      : [];
  }

  return verifyGitPushPreExecution(
    {
      repoRoot,
      remoteName: parsed.remoteName,
      targetFullRef: parsed.targetRef,
      expectedRemoteOldSha: actualRemoteSha,
      expectedRemoteState: isNewRemoteBranch ? 'absent' : 'present',
      candidateSha: parsed.sourceRef,
      pendingCommitShas,
    },
    { commandText, cwd: baseDir },
  );
}

/**
 * Phase 5 Q3 post-push readback verification: re-queries remote ref and confirms
 * it matches `scope.candidateSha` before allowing any subsequent cleanup.
 */
export async function verifyGitPushPostReadback(
  scope: GitPushScopeBinding,
): Promise<GitPushPostReadbackResult> {
  const lsRes = await runGitDetailed(scope.repoRoot, [
    'ls-remote',
    '--heads',
    scope.remoteName,
    scope.targetFullRef,
  ]);
  if (!lsRes.ok) {
    return {
      ok: false,
      code: 'remote_readback_unreadable',
      reason: `Post-push readback failed for '${scope.remoteName}' '${scope.targetFullRef}': ${lsRes.stderr}`,
      expectedSha: scope.candidateSha,
      canProceedToCleanup: false,
    };
  }
  const firstLine = lsRes.stdout.split(/\r?\n/u).find((l) => l.trim().length > 0);
  const actualRemoteSha = firstLine?.trim().split(/\s+/u)[0];
  if (!actualRemoteSha || !FULL_GIT_SHA_RE.test(actualRemoteSha)) {
    return {
      ok: false,
      code: 'remote_readback_unreadable',
      reason: `Post-push readback returned no valid SHA for '${scope.remoteName}' '${scope.targetFullRef}'.`,
      expectedSha: scope.candidateSha,
      canProceedToCleanup: false,
    };
  }
  if (actualRemoteSha !== scope.candidateSha) {
    return {
      ok: false,
      code: 'remote_readback_mismatch',
      reason: `Post-push remote SHA ${actualRemoteSha.slice(0, 12)} does not match expected candidate ${scope.candidateSha.slice(0, 12)}; refusing automatic re-push and preserving workspace.`,
      actualRemoteSha,
      expectedSha: scope.candidateSha,
      canProceedToCleanup: false,
    };
  }
  return {
    ok: true,
    verifiedRemoteSha: actualRemoteSha,
    canProceedToCleanup: true,
  };
}

export interface ExecuteScopedGitPushResult {
  readonly ok: boolean;
  readonly pushed: boolean;
  readonly readbackVerified: boolean;
  readonly cleanedUp: boolean;
  readonly command: string;
  readonly preCheck: GitPushPreCheckResult;
  readonly postReadback?: GitPushPostReadbackResult;
  readonly error?: string;
  readonly autoRetryForbidden?: boolean;
  readonly shouldPreserveWorkspace: boolean;
}

/**
 * Executes a single pinned ordinary fast-forward push (`git push -- <remote> <sha>:<fullRef>`),
 * verifies post-push remote readback, and ONLY runs optional cleanup after readback passes.
 * Never auto-retries on failure and never cleans up on failure/mismatch.
 */
export async function executeScopedGitPush(
  scope: GitPushScopeBinding,
  options?: {
    readonly commandText?: string;
    readonly onCleanup?: () => Promise<void>;
  },
): Promise<ExecuteScopedGitPushResult> {
  const command = options?.commandText ?? buildExactGitPushCommand(scope);
  const preCheck = await verifyGitPushPreExecution(scope, { commandText: command });
  if (!preCheck.ok) {
    return {
      ok: false,
      pushed: false,
      readbackVerified: false,
      cleanedUp: false,
      command,
      preCheck,
      error: preCheck.reason,
      autoRetryForbidden: true,
      shouldPreserveWorkspace: true,
    };
  }

  const pushRes = await runGitDetailed(scope.repoRoot, [
    'push',
    '--',
    scope.remoteName,
    `${scope.candidateSha}:${scope.targetFullRef}`,
  ]);
  if (!pushRes.ok) {
    return {
      ok: false,
      pushed: false,
      readbackVerified: false,
      cleanedUp: false,
      command,
      preCheck,
      error: pushRes.stderr || pushRes.stdout || 'git push rejected by remote',
      autoRetryForbidden: true,
      shouldPreserveWorkspace: true,
    };
  }

  const postReadback = await verifyGitPushPostReadback(scope);
  if (!postReadback.ok) {
    return {
      ok: false,
      pushed: true,
      readbackVerified: false,
      cleanedUp: false,
      command,
      preCheck,
      postReadback,
      error: postReadback.reason,
      autoRetryForbidden: true,
      shouldPreserveWorkspace: true,
    };
  }

  let cleanedUp = false;
  if (options?.onCleanup) {
    await options.onCleanup();
    cleanedUp = true;
  }

  return {
    ok: true,
    pushed: true,
    readbackVerified: true,
    cleanedUp,
    command,
    preCheck,
    postReadback,
    shouldPreserveWorkspace: false,
  };
}

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { extractMarkdownLinkTarget } from '../../domain/handoff-content.js';
import type { RunEventRecord, SessionQuickAction } from '../../domain/types.js';
import { findEnclosingGitRoot, formatDisplayPath } from '../workspace/workspace-inspector.js';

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
  /** Repo-relative normalized dirty/untracked paths from `git status --porcelain=v1 -z`. */
  readonly dirtyPaths?: readonly string[];
  readonly aheadCount: number;
  readonly unmergedCount: number;
  readonly hasUpstream: boolean;
  readonly hasRemote: boolean;
  readonly touchedInRepo: readonly string[];
  readonly pendingItems: readonly GitDeliveryPendingItem[];
  readonly hasConflicts?: boolean;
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
const LEADING_LIST_BULLET_RE = /^(?:[-*•]|\d+[.)、])\s+/u;
const NON_WINDOWS_SCHEME_RE = /^([a-z][a-z0-9+.-]*):/iu;
const EMBEDDED_URI_SCHEME_RE = /(?:^|[\s/\\])(?:https?|file|mailto|ftp|ssh|git|ws|wss):/iu;
const FILE_EXTENSION_TAIL_RE = /\.[a-z0-9]{1,10}$/iu;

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

function hasUnbalancedPair(value: string, open: string, close: string): boolean {
  let depth = 0;
  for (const ch of value) {
    if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

function isMalformedPathCandidate(value: string): boolean {
  if (!value) return true;
  if (value.includes('](') || value.includes('://')) return true;
  if (EMBEDDED_URI_SCHEME_RE.test(value)) return true;
  if (
    hasUnbalancedPair(value, '[', ']') ||
    hasUnbalancedPair(value, '(', ')') ||
    hasUnbalancedPair(value, '<', '>')
  ) {
    return true;
  }
  // Reject multi-word prose sentences with no path separator and no file extension
  if (/\s/u.test(value) && !/[\\/]/u.test(value) && !FILE_EXTENSION_TAIL_RE.test(value)) {
    return true;
  }
  return false;
}

function decodeFileUriPath(fileUri: string): string | undefined {
  const lower = fileUri.toLowerCase();
  let rest: string;
  if (lower.startsWith('file://')) {
    rest = fileUri.slice('file://'.length);
    if (rest.toLowerCase().startsWith('localhost/')) {
      rest = rest.slice('localhost'.length);
    }
  } else if (lower.startsWith('file:/')) {
    rest = fileUri.slice('file:'.length);
  } else {
    return undefined;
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

  // Unwrap Markdown link `[label](target)` (including leading bullets/prefixes and trailing prose)
  const mdTarget = extractMarkdownLinkTarget(cleaned);
  if (mdTarget) {
    cleaned = stripWrappingQuotes(mdTarget);
    if (!cleaned) return undefined;
  } else {
    cleaned = stripWrappingQuotes(cleaned.replace(LEADING_LIST_BULLET_RE, '').trim());
    if (!cleaned) return undefined;
  }

  // Handle URI schemes (`file://...` / `file:/...` -> local path; reject `http://`, `https://`, etc.)
  const schemeMatch = NON_WINDOWS_SCHEME_RE.exec(cleaned);
  if (schemeMatch?.[1]) {
    const scheme = schemeMatch[1].toLowerCase();
    // Preserve Windows drive letters like `C:\foo` or `C:/foo`
    const isWindowsDrive = scheme.length === 1 && /^.[\\/]/u.test(cleaned.slice(1));
    if (!isWindowsDrive) {
      if (scheme === 'file') {
        const lower = cleaned.toLowerCase();
        if (lower.startsWith('file://') || lower.startsWith('file:/')) {
          const decoded = decodeFileUriPath(cleaned);
          if (!decoded || isMalformedPathCandidate(decoded)) return undefined;
          return path.resolve(decoded);
        }
      }
      return undefined;
    }
  }

  // Strip line/column anchors (`#L10-L20`, `:42`, `:42:10`, `:42-60`)
  cleaned = cleaned
    .replace(/#L\d+(?:-L?\d+)?$/iu, '')
    .replace(/(?<=[^:/\\]):\d+(?::\d+)?(?:-\d+)?$/u, '')
    .trim();
  if (!cleaned || isMalformedPathCandidate(cleaned)) return undefined;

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

async function runGitRaw(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      timeout: GIT_CMD_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
    });
    return stdout;
  } catch {
    return undefined;
  }
}

const CONFLICT_STATUS_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function normalizeRepoRelativePath(raw: string): string {
  return raw.replace(/\\/gu, '/').replace(/^\.\/+/u, '').replace(/\/+$/u, '');
}

interface ParsedGitStatus {
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly hasConflicts: boolean;
  readonly dirtyPaths: readonly string[];
  readonly deletedPaths: ReadonlySet<string>;
  readonly copyOrigPaths: readonly string[];
}

function parseGitStatusPorcelainZ(raw: string | undefined): ParsedGitStatus {
  let dirtyCount = 0;
  let untrackedCount = 0;
  let hasConflicts = false;
  const dirtyPaths: string[] = [];
  const dirtySeen = new Set<string>();
  const deletedPaths = new Set<string>();
  const copyOrigPaths: string[] = [];

  const recordDirty = (filePath: string): void => {
    const norm = normalizeRepoRelativePath(filePath);
    if (!norm || dirtySeen.has(norm)) return;
    dirtySeen.add(norm);
    dirtyPaths.push(norm);
  };

  if (raw) {
    const tokens = raw.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const firstPath = entry.slice(3);
      if (CONFLICT_STATUS_CODES.has(xy)) {
        hasConflicts = true;
      }
      if (xy === '??') {
        untrackedCount += 1;
      } else {
        dirtyCount += 1;
      }
      const normFirst = normalizeRepoRelativePath(firstPath);
      recordDirty(normFirst);
      if (xy[0] === 'D' || xy[1] === 'D') {
        if (normFirst) deletedPaths.add(normFirst);
      }
      // In `-z` mode, rename/copy entries carry an extra NUL-terminated original path token.
      if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
        const origPath = tokens[i + 1];
        if (origPath) {
          const normOrig = normalizeRepoRelativePath(origPath);
          recordDirty(normOrig);
          if (normOrig && (xy[0] === 'R' || xy[1] === 'R')) {
            deletedPaths.add(normOrig);
          } else if (normOrig) {
            copyOrigPaths.push(normOrig);
          }
          i += 1;
        }
      }
    }
  }

  return { dirtyCount, untrackedCount, hasConflicts, dirtyPaths, deletedPaths, copyOrigPaths };
}

function repoRelativePathsIntersect(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Checks whether a repository's parsed `dirtyPaths` intersect any path in `touchedInRepo`.
 * Returns `undefined` when `dirtyPaths` was not populated (caller should fail closed).
 */
export function repoDirtyPathsIntersectTouched(
  repo: Pick<GitRepoDeliveryStatus, 'dirtyPaths' | 'touchedInRepo'>,
): boolean | undefined {
  if (!repo.dirtyPaths) return undefined;
  if (repo.dirtyPaths.length === 0) return false;
  if (repo.touchedInRepo.length === 0) return false;
  const touchedNorm = repo.touchedInRepo.map(normalizeRepoRelativePath).filter(Boolean);
  if (touchedNorm.length === 0) return false;
  for (const dirty of repo.dirtyPaths) {
    const dirtyNorm = normalizeRepoRelativePath(dirty);
    if (!dirtyNorm) continue;
    for (const touched of touchedNorm) {
      if (repoRelativePathsIntersect(touched, dirtyNorm)) {
        return true;
      }
    }
  }
  return false;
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
  cachedStatus?: ParsedGitStatus,
): Promise<GitRepoDeliveryStatus | undefined> {
  const [topLevel, gitDirRaw, gitCommonDirRaw, branchRaw, statusRaw, remotesRaw] = await Promise.all([
    runGit(repoRoot, ['rev-parse', '--show-toplevel']),
    runGit(repoRoot, ['rev-parse', '--git-dir']),
    runGit(repoRoot, ['rev-parse', '--git-common-dir']),
    runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
    cachedStatus ? Promise.resolve(undefined) : runGitRaw(repoRoot, ['status', '--porcelain=v1', '-z']),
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

  const parsedStatus = cachedStatus ?? parseGitStatusPorcelainZ(statusRaw);
  const { dirtyCount, untrackedCount, dirtyPaths } = parsedStatus;
  let { hasConflicts } = parsedStatus;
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

  const pendingItems: GitDeliveryPendingItem[] = [];
  if (dirtyCount > 0 || untrackedCount > 0) {
    pendingItems.push('uncommitted_changes');
  }
  if (unmergedCount > 0) {
    pendingItems.push('unmerged_branch');
  }
  if (aheadCount > 0) {
    pendingItems.push('unpushed_commits');
  }

  const leafName = path.basename(canonicalRoot);
  const commonName = commonRepoRoot ? path.basename(commonRepoRoot) : undefined;
  const repoName =
    isWorktree && commonName
      ? leafName && leafName !== commonName
        ? `${commonName} (${leafName})`
        : commonName
      : leafName;

  return {
    repoRoot: canonicalRoot,
    displayRoot: formatDisplayPath(canonicalRoot),
    repoName,
    branch,
    ...(defaultBranch ? { defaultBranch } : {}),
    isWorktree,
    ...(commonRepoRoot ? { commonRepoRoot } : {}),
    dirtyCount,
    untrackedCount,
    dirtyPaths,
    aheadCount,
    unmergedCount,
    hasUpstream,
    hasRemote,
    touchedInRepo,
    pendingItems,
    hasConflicts,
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
  const candidatePaths: string[] = [];
  const seen = new Set<string>();
  for (const raw of options.touchedPaths) {
    const resolved = expandHomeAndResolve(raw, options.cwd);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    candidatePaths.push(resolved);
    if (candidatePaths.length >= MAX_TOUCHED_PATHS) break;
  }

  const extraRoots = (options.extraRepoRoots ?? [])
    .map((raw) => expandHomeAndResolve(raw, options.cwd))
    .filter((p): p is string => Boolean(p));

  if (candidatePaths.length === 0 && extraRoots.length === 0) {
    return {
      touchedPaths: [],
      touchedDisplayPaths: [],
      repos: [],
      hasPendingDelivery: false,
      summaryLine: '',
    };
  }

  const uniquePaths: string[] = [];
  const repoFilesMap = new Map<string, string[]>();
  const statusCache = new Map<string, ParsedGitStatus>();
  const getCachedStatus = async (canonicalRoot: string): Promise<ParsedGitStatus> => {
    let cached = statusCache.get(canonicalRoot);
    if (!cached) {
      const raw = await runGitRaw(canonicalRoot, ['status', '--porcelain=v1', '-z']);
      const parsed = parseGitStatusPorcelainZ(raw);
      if (parsed.copyOrigPaths.length > 0) {
        const deleted = new Set(parsed.deletedPaths);
        for (const origRel of parsed.copyOrigPaths) {
          try {
            await fs.lstat(path.join(canonicalRoot, origRel));
          } catch {
            deleted.add(origRel);
          }
        }
        cached = { ...parsed, deletedPaths: deleted };
      } else {
        cached = parsed;
      }
      statusCache.set(canonicalRoot, cached);
    }
    return cached;
  };

  for (const absPath of candidatePaths) {
    let existsOnDisk = false;
    try {
      await fs.lstat(absPath);
      existsOnDisk = true;
    } catch {
      existsOnDisk = false;
    }

    const existingDir = await resolveExistingDirForPath(absPath);
    if (!existingDir) continue;
    const enclosing = await findEnclosingGitRoot(existingDir);
    if (!enclosing) {
      if (existsOnDisk) {
        uniquePaths.push(absPath);
      }
      continue;
    }
    const canonicalRoot = path.resolve(enclosing);
    if (crossesDeletedWorktreeContainer(canonicalRoot, existingDir, absPath)) {
      continue;
    }
    const rel = path.relative(canonicalRoot, absPath);
    const normRel = rel && !rel.startsWith('..') ? normalizeRepoRelativePath(rel) : '';
    if (!existsOnDisk) {
      // Keep genuinely deleted/renamed tracked files (uncommitted or already committed);
      // discard hallucinated/nonexistent paths so they don't pollute touchedPaths.
      if (!normRel) continue;
      const status = await getCachedStatus(canonicalRoot);
      const isUncommittedDeleted = status.deletedPaths.has(normRel);
      if (!isUncommittedDeleted) {
        const existingDirInsideRepo =
          existingDir === canonicalRoot || existingDir.startsWith(`${canonicalRoot}${path.sep}`);
        const committedHit = existingDirInsideRepo
          ? await runGit(canonicalRoot, ['log', '-1', '--format=%H', '--', normRel])
          : undefined;
        if (!committedHit) {
          continue;
        }
      }
    }
    uniquePaths.push(absPath);
    if (!repoFilesMap.has(canonicalRoot)) {
      if (repoFilesMap.size >= MAX_REPOS_TO_INSPECT) continue;
      repoFilesMap.set(canonicalRoot, []);
    }
    if (normRel) {
      repoFilesMap.get(canonicalRoot)!.push(normRel);
    }
  }

  const touchedDisplayPaths = uniquePaths.map((p) => formatDisplayPath(p));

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
    const inspected = await inspectSingleRepoDelivery(
      repoRoot,
      relFiles,
      statusCache.get(repoRoot),
    );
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
  const finalize = (items: SessionQuickAction[]): SessionQuickAction[] =>
    items.map((a) => ({ ...a, source: 'git_delivery' as const }));

  if (hasUncommitted) {
    if (hasWorktreeOrUnmerged) {
      if (hasRemote) {
        actions.push({
          id: String(actions.length + 1),
          label: '提交、合入并推送',
          kind: 'reply',
          prompt: `将 ${targetDesc} 的未提交改动按范围 commit（排除无关文件），合入 ${defaultBranchLabel}${primary.isWorktree ? '并清理对应 worktree 与临时分支' : ''}，经密钥扫描后推送到远端（禁止 --force）。`,
          description: `一次完成提交、合入 ${defaultBranchLabel} 与推送${primary.isWorktree ? '（并清 worktree）' : ''}`,
          recommended: true,
          turnGrants: ['git_push'],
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
        prompt: `将 ${targetDesc} 当前未提交的改动执行 commit，经密钥扫描后推送到远端（禁止 --force），再汇报最新状态。`,
        description: `提交并推送 ${primary.repoName} 的本地改动`,
        recommended: true,
        turnGrants: ['git_push'],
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
    return finalize(actions);
  }

  if (hasWorktreeOrUnmerged) {
    if (hasRemote) {
      actions.push({
        id: String(actions.length + 1),
        label: '合入主分支并推送',
        kind: 'reply',
        prompt: `将 ${targetDesc} 的已提交改动合入 ${defaultBranchLabel}${primary.isWorktree ? '并清理对应 worktree 与临时分支' : ''}，经密钥扫描后推送到远端（禁止 --force）。`,
        description: `合入 ${defaultBranchLabel} 并推送远端`,
        recommended: true,
        turnGrants: ['git_push'],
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
    return finalize(actions);
  }

  if (hasUnpushed) {
    const canDirectPush =
      hasRemote &&
      pending.every(
        (r) =>
          r.hasRemote &&
          !r.isWorktree &&
          r.dirtyCount === 0 &&
          r.untrackedCount === 0 &&
          r.unmergedCount === 0 &&
          (!r.defaultBranch || r.branch === r.defaultBranch),
      );
    if (canDirectPush) {
      const repoPaths = pending.map((r) => r.repoRoot);
      actions.push({
        id: String(actions.length + 1),
        label: '推送到远端',
        kind: 'local_delivery',
        description: `本地直执：密钥扫描 + git push ${primary.repoName}（禁止 --force）并结束会话`,
        recommended: true,
        turnGrants: ['git_push'],
        contextual: true,
        directDelivery: {
          repoPaths,
          push: true,
          secretScan: true,
          completeSession: true,
          autoWrap: false,
        },
      });
      actions.push({
        id: String(actions.length + 1),
        label: '推送并统一收尾',
        kind: 'local_delivery',
        description: `本地直执：密钥扫描 + git push ${primary.repoName}，完成后自动触发统一收尾`,
        turnGrants: ['git_push'],
        autoWrap: true,
        contextual: true,
        directDelivery: {
          repoPaths,
          push: true,
          secretScan: true,
          completeSession: true,
          autoWrap: true,
        },
      });
      actions.push({
        id: String(actions.length + 1),
        label: '暂不推送，保留本地',
        kind: 'complete',
        description: '直接验收完成并结束等待，本地提交保留不推送（不唤醒 LLM）',
        contextual: true,
      });
    } else {
      actions.push({
        id: String(actions.length + 1),
        label: '推送到远端',
        kind: 'reply',
        prompt: `将 ${targetDesc} 领先远端的本地提交经密钥扫描后推送到远端（禁止 --force）。`,
        description: `推送 ${primary.repoName} 本地提交至远端`,
        recommended: true,
        turnGrants: ['git_push'],
      });
    }
  }

  return finalize(actions);
}


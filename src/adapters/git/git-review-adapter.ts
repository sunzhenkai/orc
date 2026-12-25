import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { HarnessTool } from 'harnix';
import type {
  GitReviewInspection,
  GitReviewPreview,
  ReviewDiffSnapshot,
  ReviewExcludedFileEntry,
  ReviewFileEntry,
  ReviewGuidelineFile,
  ReviewRecommendation,
  ReviewScopeMode,
} from '../../domain/review.js';

const execFileAsync = promisify(execFile);

const GIT_DIFF_ARGS = ['--no-ext-diff', '--no-textconv', '--no-color'] as const;
const MAX_GIT_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 80 * 1024;
const DEFAULT_GUIDELINE_MAX_BYTES = 24 * 1024;
const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;

export const GUIDELINE_CANDIDATES: readonly string[] = [
  'AGENTS.md',
  'CLAUDE.md',
  '.cursorrules',
  'CONTRIBUTING.md',
  '.github/copilot-instructions.md',
];

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'uv.lock',
  'Gemfile.lock',
  'composer.lock',
]);

const GENERATED_PATTERNS: readonly string[] = ['*.min.js', '*.min.css', '*.map', '*.pb.go'];

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.svg',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp3',
  '.mp4',
  '.mov',
  '.wasm',
  '.pyc',
  '.so',
  '.dylib',
  '.dll',
  '.exe',
]);

export const REVIEW_READONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'git_review_diff',
  'git_show_file',
  'git_grep',
]);

export function assertSafeGitRef(raw: string, label = 'ref'): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Git ${label} must not be empty.`);
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`Invalid git ${label} '${raw}': refs starting with '-' are rejected.`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\s]/u.test(trimmed)) {
    throw new Error(`Invalid git ${label} '${raw}': contains whitespace or control characters.`);
  }
  return trimmed;
}

function assertSafeRepoRelativePath(gitRoot: string, rawPath: string): {
  readonly relPosix: string;
  readonly absPath: string;
} {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('File path must not be empty.');
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`Invalid file path '${rawPath}': paths starting with '-' are rejected.`);
  }
  const root = path.resolve(gitRoot);
  const absPath = path.resolve(root, trimmed);
  if (absPath !== root && !absPath.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path '${rawPath}' escapes repository root '${root}'.`);
  }
  const relPosix = path.relative(root, absPath).split(path.sep).join('/');
  if (!relPosix || relPosix === '.' || relPosix.startsWith('..')) {
    throw new Error(`Path '${rawPath}' must point to a file inside repository root.`);
  }
  return { relPosix, absPath };
}

async function runGit(
  args: readonly string[],
  cwd: string,
  options?: { readonly check?: boolean; readonly signal?: AbortSignal },
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      'git',
      ['--no-pager', '-c', 'core.quotepath=false', ...args],
      {
        cwd,
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; name?: string };
    if (options?.signal?.aborted || e.name === 'AbortError') {
      throw err;
    }
    if (options?.check !== false) {
      const detail = (e.stderr || e.stdout || e.message || String(err)).trim();
      throw new Error(`git ${args.join(' ')} failed: ${detail}`);
    }
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : e.message ?? '',
    };
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '::DOUBLE_STAR::')
    .replace(/\*/gu, '[^/]*')
    .replace(/\?/gu, '[^/]')
    .replace(/::DOUBLE_STAR::/gu, '.*');
  return new RegExp(`^${escaped}$`, 'u');
}

function matchesGlob(relPath: string, pattern: string): boolean {
  const name = path.posix.basename(relPath);
  const re = globToRegExp(pattern);
  return re.test(relPath) || re.test(name);
}

function excludeReason(
  relPath: string,
  isBinary: boolean,
  extraPatterns: readonly string[],
): string | undefined {
  const name = path.posix.basename(relPath);
  const ext = path.posix.extname(relPath).toLowerCase();
  if (isBinary || BINARY_EXTS.has(ext)) {
    return 'binary/media';
  }
  if (LOCKFILE_NAMES.has(name)) {
    return 'lockfile';
  }
  for (const pat of GENERATED_PATTERNS) {
    if (matchesGlob(relPath, pat)) {
      return 'generated';
    }
  }
  for (const pat of extraPatterns) {
    if (pat.trim() && matchesGlob(relPath, pat)) {
      return `excluded(${pat.trim()})`;
    }
  }
  return undefined;
}

function parseNumstat(output: string): Map<string, { insertions: number; deletions: number; binary: boolean }> {
  const stats = new Map<string, { insertions: number; deletions: number; binary: boolean }>();
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 3) continue;
    const addStr = parts[0]!.trim();
    const delStr = parts[1]!.trim();
    let filePath = parts.slice(2).join('\t').trim();
    if (filePath.includes(' => ')) {
      filePath = filePath.replace(/\{[^}]*=>\s*([^}]+)\}/u, '$1');
      if (filePath.includes(' => ')) {
        filePath = filePath.split(' => ').pop()!.trim();
      }
    }
    const binary = addStr === '-' || delStr === '-';
    const insertions = binary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delStr, 10) || 0;
    stats.set(filePath, { insertions, deletions, binary });
  }
  return stats;
}

function parseNameStatus(output: string): Map<string, string> {
  const statuses = new Map<string, string>();
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 2) continue;
    const code = parts[0]!.trim();
    const filePath = parts[parts.length - 1]!.trim();
    statuses.set(filePath, code[0] ?? 'M');
  }
  return statuses;
}

async function isBinaryLocalFile(filePath: string): Promise<boolean> {
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buf, 0, 4096, 0);
      for (let i = 0; i < bytesRead; i += 1) {
        if (buf[i] === 0) return true;
      }
      return false;
    } finally {
      await handle.close();
    }
  } catch {
    return true;
  }
}

async function countLocalLines(filePath: string): Promise<number> {
  try {
    const content = await fs.readFile(filePath, 'utf8');
    if (!content) return 0;
    return content.split(/\r?\n/u).length;
  } catch {
    return 0;
  }
}

export async function resolveGitRoot(cwd: string, signal?: AbortSignal): Promise<string> {
  const resolvedCwd = path.resolve(cwd);
  const res = await runGit(['rev-parse', '--show-toplevel'], resolvedCwd, {
    check: false,
    ...(signal ? { signal } : {}),
  });
  if (!res.ok || !res.stdout.trim()) {
    throw new Error(`Not a git repository: ${resolvedCwd}`);
  }
  return path.resolve(res.stdout.trim());
}

async function detectDefaultBranch(gitRoot: string, signal?: AbortSignal): Promise<string> {
  const sym = await runGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], gitRoot, {
    check: false,
    ...(signal ? { signal } : {}),
  });
  if (sym.ok && sym.stdout.trim()) {
    return sym.stdout.trim().replace(/^refs\/remotes\/origin\//u, '');
  }
  for (const candidate of ['main', 'master', 'develop']) {
    const localRef = await runGit(['rev-parse', '--verify', '--quiet', candidate], gitRoot, {
      check: false,
      ...(signal ? { signal } : {}),
    });
    if (localRef.ok) return candidate;
    const remoteRef = await runGit(
      ['rev-parse', '--verify', '--quiet', `origin/${candidate}`],
      gitRoot,
      { check: false, ...(signal ? { signal } : {}) },
    );
    if (remoteRef.ok) return candidate;
  }
  const current = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], gitRoot, {
    check: false,
    ...(signal ? { signal } : {}),
  });
  return current.ok && current.stdout.trim() && current.stdout.trim() !== 'HEAD'
    ? current.stdout.trim()
    : 'main';
}

async function detectComparisonRef(
  gitRoot: string,
  defaultBranch: string,
  signal?: AbortSignal,
): Promise<string> {
  const remote = await runGit(
    ['rev-parse', '--verify', '--quiet', `origin/${defaultBranch}`],
    gitRoot,
    { check: false, ...(signal ? { signal } : {}) },
  );
  if (remote.ok) return `origin/${defaultBranch}`;
  return defaultBranch;
}

async function detectGuidelines(
  gitRoot: string,
  ref?: string,
  signal?: AbortSignal,
): Promise<string[]> {
  if (ref) {
    const safeRef = assertSafeGitRef(ref, 'ref');
    const res = await runGit(
      ['ls-tree', '--name-only', safeRef, '--', ...GUIDELINE_CANDIDATES],
      gitRoot,
      { check: false, ...(signal ? { signal } : {}) },
    );
    if (!res.ok) return [];
    const tracked = new Set(
      res.stdout
        .split(/\r?\n/u)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    return GUIDELINE_CANDIDATES.filter((c) => tracked.has(c));
  }

  const found: string[] = [];
  for (const rel of GUIDELINE_CANDIDATES) {
    try {
      const stat = await fs.stat(path.join(gitRoot, rel));
      if (stat.isFile()) found.push(rel);
    } catch {
      // ignore missing file
    }
  }
  return found;
}

export async function inspectGitRepo(
  cwd: string,
  signal?: AbortSignal,
): Promise<GitReviewInspection> {
  const gitRoot = await resolveGitRoot(cwd, signal);
  const repoName = path.basename(gitRoot);

  const headCheck = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], gitRoot, {
    check: false,
    ...(signal ? { signal } : {}),
  });
  const hasCommits = headCheck.ok && Boolean(headCheck.stdout.trim());

  const branchRes = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], gitRoot, {
    check: false,
    ...(signal ? { signal } : {}),
  });
  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : 'HEAD';

  const porcelain = await runGit(['status', '--porcelain', '-uall'], gitRoot, {
    check: false,
    ...(signal ? { signal } : {}),
  });
  const dirtyPaths = porcelain.stdout
    .split(/\r?\n/u)
    .filter((line) => line.length >= 4)
    .map((line) => line.slice(3).trim())
    .filter(Boolean);

  const defaultBranch = await detectDefaultBranch(gitRoot, signal);
  const comparisonRef = await detectComparisonRef(gitRoot, defaultBranch, signal);

  let aheadOfDefault = 0;
  if (hasCommits) {
    const cmpExists = await runGit(['rev-parse', '--verify', '--quiet', comparisonRef], gitRoot, {
      check: false,
      ...(signal ? { signal } : {}),
    });
    if (cmpExists.ok) {
      const countRes = await runGit(['rev-list', '--count', `${comparisonRef}..HEAD`], gitRoot, {
        check: false,
        ...(signal ? { signal } : {}),
      });
      aheadOfDefault = Number.parseInt(countRes.stdout.trim(), 10) || 0;
    }
  }

  const dirty = dirtyPaths.length > 0;
  const onDefaultBranch = branch === defaultBranch || branch === `origin/${defaultBranch}`;

  let recommendation: ReviewRecommendation;
  let reason: string;
  if (dirty && aheadOfDefault > 0) {
    recommendation = 'ask';
    reason = `同时存在未提交改动（${dirtyPaths.length} 项）和相对 ${comparisonRef} 的 ${aheadOfDefault} 个提交，需明确二选一。`;
  } else if (dirty) {
    recommendation = 'uncommitted';
    reason = `工作区存在未提交改动（${dirtyPaths.length} 项，含未跟踪文件）。`;
  } else if (aheadOfDefault > 0) {
    recommendation = 'default-branch';
    reason = `当前分支相对 ${comparisonRef} 超前 ${aheadOfDefault} 个提交。`;
  } else {
    recommendation = 'nothing';
    reason = `工作区干净且相对 ${comparisonRef} 没有新提交。`;
  }

  const guidelines = await detectGuidelines(gitRoot, undefined, signal);

  return {
    gitRoot,
    repoName,
    branch,
    defaultBranch,
    comparisonRef,
    onDefaultBranch,
    hasCommits,
    dirty,
    dirtyPaths,
    aheadOfDefault,
    guidelines,
    recommendation,
    reason,
  };
}

export interface PreviewGitReviewOptions {
  readonly mode: ReviewScopeMode;
  readonly commit?: string;
  readonly fromRef?: string;
  readonly toRef?: string;
  readonly exclude?: readonly string[];
}

export async function previewGitReview(
  cwd: string,
  options: PreviewGitReviewOptions,
  signal?: AbortSignal,
): Promise<GitReviewPreview> {
  const inspection = await inspectGitRepo(cwd, signal);
  const { gitRoot, repoName, branch, defaultBranch, comparisonRef } = inspection;
  const extraPatterns = (options.exclude ?? []).map((p) => p.trim()).filter(Boolean);

  interface RawEntry {
    readonly path: string;
    readonly status: string;
    readonly insertions: number;
    readonly deletions: number;
    readonly binary: boolean;
  }

  const rawEntries: RawEntry[] = [];
  let fromRef: string | undefined;
  let toRef: string | undefined;
  let mergeBase: string | undefined;
  let commit: string | undefined;
  let guidelineRef: string | undefined;

  if (options.mode === 'uncommitted') {
    const diffTarget = inspection.hasCommits ? ['HEAD'] : ['--cached'];
    let nsRes = await runGit(['diff', ...GIT_DIFF_ARGS, '--numstat', ...diffTarget], gitRoot, {
      check: false,
      ...(signal ? { signal } : {}),
    });
    let stRes = await runGit(['diff', ...GIT_DIFF_ARGS, '--name-status', ...diffTarget], gitRoot, {
      check: false,
      ...(signal ? { signal } : {}),
    });
    if (!inspection.hasCommits && !nsRes.stdout.trim()) {
      nsRes = await runGit(['diff', ...GIT_DIFF_ARGS, '--numstat'], gitRoot, {
        check: false,
        ...(signal ? { signal } : {}),
      });
      stRes = await runGit(['diff', ...GIT_DIFF_ARGS, '--name-status'], gitRoot, {
        check: false,
        ...(signal ? { signal } : {}),
      });
    }
    const numstats = parseNumstat(nsRes.stdout);
    const statuses = parseNameStatus(stRes.stdout);
    const trackedPaths = [...new Set([...numstats.keys(), ...statuses.keys()])].sort();
    for (const p of trackedPaths) {
      const stat = numstats.get(p) ?? { insertions: 0, deletions: 0, binary: false };
      rawEntries.push({
        path: p,
        status: statuses.get(p) ?? 'M',
        insertions: stat.insertions,
        deletions: stat.deletions,
        binary: stat.binary,
      });
    }

    const untrackedRes = await runGit(['ls-files', '--others', '--exclude-standard'], gitRoot, {
      check: false,
      ...(signal ? { signal } : {}),
    });
    for (const rawRel of untrackedRes.stdout.split(/\r?\n/u)) {
      const rel = rawRel.trim();
      if (!rel) continue;
      const abs = path.join(gitRoot, rel);
      const bin = await isBinaryLocalFile(abs);
      const lines = bin ? 0 : await countLocalLines(abs);
      rawEntries.push({
        path: rel,
        status: 'untracked',
        insertions: lines,
        deletions: 0,
        binary: bin,
      });
    }
  } else if (options.mode === 'commit') {
    if (!options.commit?.trim()) {
      throw new Error("Scope mode 'commit' requires --commit <sha>.");
    }
    const safeCommit = assertSafeGitRef(options.commit, 'commit');
    const resolvedSha = await runGit(['rev-parse', '--short', `${safeCommit}^{commit}`], gitRoot, {
      check: true,
      ...(signal ? { signal } : {}),
    });
    commit = resolvedSha.stdout.trim();
    guidelineRef = safeCommit;

    const nsRes = await runGit(
      ['show', ...GIT_DIFF_ARGS, '--numstat', '--format=', safeCommit],
      gitRoot,
      { check: true, ...(signal ? { signal } : {}) },
    );
    const stRes = await runGit(
      ['show', ...GIT_DIFF_ARGS, '--name-status', '--format=', safeCommit],
      gitRoot,
      { check: true, ...(signal ? { signal } : {}) },
    );
    const numstats = parseNumstat(nsRes.stdout);
    const statuses = parseNameStatus(stRes.stdout);
    const paths = [...new Set([...numstats.keys(), ...statuses.keys()])].sort();
    for (const p of paths) {
      const stat = numstats.get(p) ?? { insertions: 0, deletions: 0, binary: false };
      rawEntries.push({
        path: p,
        status: statuses.get(p) ?? 'M',
        insertions: stat.insertions,
        deletions: stat.deletions,
        binary: stat.binary,
      });
    }
  } else {
    // default-branch or range
    if (!inspection.hasCommits) {
      throw new Error(`Repository at ${gitRoot} has no commits yet; use 'uncommitted' scope.`);
    }
    const rawFrom = options.fromRef?.trim() || comparisonRef;
    const rawTo = options.toRef?.trim() || 'HEAD';
    fromRef = assertSafeGitRef(rawFrom, 'from ref');
    toRef = assertSafeGitRef(rawTo, 'to ref');

    const mbRes = await runGit(['merge-base', fromRef, toRef], gitRoot, {
      check: false,
      ...(signal ? { signal } : {}),
    });
    mergeBase = mbRes.ok && mbRes.stdout.trim() ? mbRes.stdout.trim() : fromRef;
    if (options.mode === 'range' && toRef !== 'HEAD') {
      guidelineRef = toRef;
    }

    const rangeSpec = `${mergeBase}..${toRef}`;
    const nsRes = await runGit(['diff', ...GIT_DIFF_ARGS, '--numstat', rangeSpec], gitRoot, {
      check: true,
      ...(signal ? { signal } : {}),
    });
    const stRes = await runGit(['diff', ...GIT_DIFF_ARGS, '--name-status', rangeSpec], gitRoot, {
      check: true,
      ...(signal ? { signal } : {}),
    });
    const numstats = parseNumstat(nsRes.stdout);
    const statuses = parseNameStatus(stRes.stdout);
    const paths = [...new Set([...numstats.keys(), ...statuses.keys()])].sort();
    for (const p of paths) {
      const stat = numstats.get(p) ?? { insertions: 0, deletions: 0, binary: false };
      rawEntries.push({
        path: p,
        status: statuses.get(p) ?? 'M',
        insertions: stat.insertions,
        deletions: stat.deletions,
        binary: stat.binary,
      });
    }
  }

  const reviewableFiles: ReviewFileEntry[] = [];
  const excludedFiles: ReviewExcludedFileEntry[] = [];
  for (const entry of rawEntries) {
    const reason = excludeReason(entry.path, entry.binary, extraPatterns);
    const clean: ReviewFileEntry = {
      path: entry.path,
      status: entry.status,
      insertions: entry.insertions,
      deletions: entry.deletions,
    };
    if (reason) {
      excludedFiles.push({ ...clean, reason });
    } else {
      reviewableFiles.push(clean);
    }
  }

  const guidelines = await detectGuidelines(gitRoot, guidelineRef, signal);

  return {
    gitRoot,
    repoName,
    mode: options.mode,
    branch,
    defaultBranch,
    comparisonRef,
    ...(fromRef ? { fromRef } : {}),
    ...(toRef ? { toRef } : {}),
    ...(mergeBase ? { mergeBase } : {}),
    ...(commit ? { commit } : {}),
    guidelines,
    reviewableFiles,
    excludedFiles,
    summary: {
      reviewable: reviewableFiles.length,
      excluded: excludedFiles.length,
      insertions: reviewableFiles.reduce((acc, f) => acc + f.insertions, 0),
      deletions: reviewableFiles.reduce((acc, f) => acc + f.deletions, 0),
    },
  };
}

async function readGuidelineFiles(
  preview: GitReviewPreview,
  maxBytesPerFile: number,
  signal?: AbortSignal,
): Promise<ReviewGuidelineFile[]> {
  const ref =
    preview.mode === 'commit'
      ? preview.commit
      : preview.mode === 'range' && preview.toRef && preview.toRef !== 'HEAD'
        ? preview.toRef
        : undefined;

  const files: ReviewGuidelineFile[] = [];
  for (const rel of preview.guidelines) {
    let raw = '';
    if (ref) {
      const res = await runGit(['show', `${ref}:${rel}`], preview.gitRoot, {
        check: false,
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) continue;
      raw = res.stdout;
    } else {
      try {
        raw = await fs.readFile(path.join(preview.gitRoot, rel), 'utf8');
      } catch {
        continue;
      }
    }
    const buf = Buffer.from(raw, 'utf8');
    const truncated = buf.byteLength > maxBytesPerFile;
    const content = truncated ? buf.subarray(0, maxBytesPerFile).toString('utf8') : raw;
    files.push({ path: rel, content, truncated });
  }
  return files;
}

async function formatUntrackedFileAsDiff(gitRoot: string, relPath: string): Promise<string> {
  try {
    const content = await fs.readFile(path.join(gitRoot, relPath), 'utf8');
    const lines = content.split(/\r?\n/u);
    return [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => `+${l}`),
    ].join('\n');
  } catch {
    return `diff --git a/${relPath} b/${relPath}\n# (unreadable untracked file)`;
  }
}

async function loadFileDiff(
  preview: GitReviewPreview,
  entry: ReviewFileEntry,
  hasCommits: boolean,
  signal?: AbortSignal,
): Promise<string> {
  if (preview.mode === 'uncommitted') {
    if (entry.status === 'untracked') {
      return formatUntrackedFileAsDiff(preview.gitRoot, entry.path);
    }
    const target = hasCommits ? ['HEAD'] : ['--cached'];
    const res = await runGit(
      ['diff', ...GIT_DIFF_ARGS, ...target, '--', entry.path],
      preview.gitRoot,
      { check: false, ...(signal ? { signal } : {}) },
    );
    return res.stdout;
  }
  if (preview.mode === 'commit' && preview.commit) {
    const res = await runGit(
      ['show', ...GIT_DIFF_ARGS, '--format=', preview.commit, '--', entry.path],
      preview.gitRoot,
      { check: false, ...(signal ? { signal } : {}) },
    );
    return res.stdout;
  }
  const rangeSpec = `${preview.mergeBase ?? preview.fromRef ?? 'HEAD'}..${preview.toRef ?? 'HEAD'}`;
  const res = await runGit(
    ['diff', ...GIT_DIFF_ARGS, rangeSpec, '--', entry.path],
    preview.gitRoot,
    { check: false, ...(signal ? { signal } : {}) },
  );
  return res.stdout;
}

export async function loadReviewDiffSnapshot(
  preview: GitReviewPreview,
  options?: {
    readonly maxDiffBytes?: number;
    readonly maxGuidelineBytes?: number;
  },
  signal?: AbortSignal,
): Promise<ReviewDiffSnapshot> {
  const maxDiffBytes = options?.maxDiffBytes ?? DEFAULT_INLINE_DIFF_MAX_BYTES;
  const maxGuidelineBytes = options?.maxGuidelineBytes ?? DEFAULT_GUIDELINE_MAX_BYTES;

  const headCheck = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], preview.gitRoot, {
    check: false,
    ...(signal ? { signal } : {}),
  });
  const hasCommits = headCheck.ok && Boolean(headCheck.stdout.trim());

  const guidelines = await readGuidelineFiles(preview, maxGuidelineBytes, signal);
  const chunks: string[] = [];
  for (const entry of preview.reviewableFiles) {
    const patch = await loadFileDiff(preview, entry, hasCommits, signal);
    if (patch.trim()) {
      chunks.push(patch.trimEnd());
    }
  }

  const fullDiff = chunks.join('\n\n');
  const totalBytes = Buffer.byteLength(fullDiff, 'utf8');
  const diffTruncated = totalBytes > maxDiffBytes;
  const diffText = diffTruncated
    ? `${Buffer.from(fullDiff, 'utf8').subarray(0, maxDiffBytes).toString('utf8')}\n\n... [diff truncated at ${maxDiffBytes} of ${totalBytes} bytes]`
    : fullDiff;

  return {
    preview,
    guidelines,
    diffText,
    diffTruncated,
    diffTotalBytes: totalBytes,
  };
}

/**
 * Strictly read-only git inspection tools injected for `native` / `pi` harnesses during
 * builtin code review so the reviewer can trace callers, inspect truncated files, and
 * check historical refs without ever needing `run_command` or write permissions.
 */
export function createReadonlyReviewTools(
  gitRoot: string,
  preview: GitReviewPreview,
): HarnessTool[] {
  const gitReviewDiffTool: HarnessTool = {
    name: 'git_review_diff',
    description:
      'Read the unified git diff for a specific file path within the active review scope (read-only).',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Repository-relative file path to inspect diff for',
        },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const rawPath = typeof args['path'] === 'string' ? args['path'] : '';
      try {
        const { relPosix } = assertSafeRepoRelativePath(gitRoot, rawPath);
        const matched = preview.reviewableFiles.find((f) => f.path === relPosix);
        const entry: ReviewFileEntry = matched ?? {
          path: relPosix,
          status: 'M',
          insertions: 0,
          deletions: 0,
        };
        const headCheck = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], gitRoot, {
          check: false,
          signal: ctx.signal,
        });
        const diff = await loadFileDiff(
          preview,
          entry,
          headCheck.ok && Boolean(headCheck.stdout.trim()),
          ctx.signal,
        );
        const clipped = diff.slice(0, MAX_TOOL_OUTPUT_BYTES);
        return {
          content: clipped || `(no diff in active review scope for ${relPosix})`,
          isError: false,
        };
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  };

  const gitShowFileTool: HarnessTool = {
    name: 'git_show_file',
    description:
      'Read a file at a specific git ref (default HEAD or review target ref) without modifying the working tree (read-only).',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Repository-relative file path',
        },
        ref: {
          type: 'string',
          description: 'Optional git ref (defaults to review target ref or HEAD)',
        },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const rawPath = typeof args['path'] === 'string' ? args['path'] : '';
      const rawRef =
        typeof args['ref'] === 'string' && args['ref'].trim()
          ? args['ref'].trim()
          : preview.mode === 'commit' && preview.commit
            ? preview.commit
            : preview.toRef ?? 'HEAD';
      try {
        const safeRef = assertSafeGitRef(rawRef, 'ref');
        const { relPosix } = assertSafeRepoRelativePath(gitRoot, rawPath);
        const res = await runGit(['show', `${safeRef}:${relPosix}`], gitRoot, {
          check: true,
          signal: ctx.signal,
        });
        const clipped = res.stdout.slice(0, MAX_TOOL_OUTPUT_BYTES);
        return {
          content:
            res.stdout.length > MAX_TOOL_OUTPUT_BYTES
              ? `${clipped}\n\n[truncated at ${MAX_TOOL_OUTPUT_BYTES} chars]`
              : clipped,
          isError: false,
        };
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  };

  const gitGrepTool: HarnessTool = {
    name: 'git_grep',
    description:
      'Search tracked repository files for callers, symbol definitions, or config references via read-only git grep.',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Search pattern (fixed string by default unless regex=true)',
        },
        path: {
          type: 'string',
          description: 'Optional repository-relative path or directory to narrow search',
        },
        regex: {
          type: 'boolean',
          description: 'Treat pattern as extended regex instead of fixed string (default false)',
        },
      },
      required: ['pattern'],
    },
    async execute(args, ctx) {
      const pattern = typeof args['pattern'] === 'string' ? args['pattern'] : '';
      if (!pattern.trim()) {
        return { content: 'Missing required argument: pattern', isError: true };
      }
      const useRegex = args['regex'] === true;
      const rawPath = typeof args['path'] === 'string' && args['path'].trim() ? args['path'].trim() : undefined;
      try {
        const gitArgs = [
          'grep',
          '-n',
          '--no-color',
          ...(useRegex ? ['-E'] : ['-F']),
          '-e',
          pattern,
        ];
        if (rawPath) {
          const { relPosix } = assertSafeRepoRelativePath(gitRoot, rawPath);
          gitArgs.push('--', relPosix);
        }
        const res = await runGit(gitArgs, gitRoot, { check: false, signal: ctx.signal });
        if (!res.ok && !res.stdout.trim()) {
          return { content: `(no matches for '${pattern}')`, isError: false };
        }
        const lines = res.stdout.split(/\r?\n/u).filter(Boolean);
        const limited = lines.slice(0, 120).join('\n').slice(0, MAX_TOOL_OUTPUT_BYTES);
        return {
          content:
            lines.length > 120
              ? `${limited}\n\n... [${lines.length - 120} more matches truncated]`
              : limited || `(no matches for '${pattern}')`,
          isError: false,
        };
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  };

  return [gitReviewDiffTool, gitShowFileTool, gitGrepTool];
}

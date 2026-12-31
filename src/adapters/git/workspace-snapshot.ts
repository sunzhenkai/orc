import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const WORKSPACE_SNAPSHOT_MAX_PATHS = 10_000;
export const WORKSPACE_SNAPSHOT_MAX_TOTAL_BYTES = 256 * 1024 * 1024; // 256 MiB
export const WORKSPACE_SNAPSHOT_MAX_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB
export const WORKSPACE_SNAPSHOT_MAX_CONCURRENCY = 4;
export const WORKSPACE_SNAPSHOT_DEFAULT_TIMEOUT_MS = 15_000;
const READ_CHUNK_BYTES = 64 * 1024;

export interface WorkspaceSnapshotLimits {
  readonly maxPaths?: number;
  readonly maxTotalBytes?: number;
  readonly maxFileBytes?: number;
  readonly maxConcurrency?: number;
  readonly timeoutMs?: number;
}

export interface CaptureWorkspaceSnapshotOptions {
  readonly cwd: string;
  /** Optional explicit workspace-relative files (e.g. ignored inputs or non-Git inputs) to validate & hash. */
  readonly explicitInputPaths?: readonly string[];
  readonly limits?: WorkspaceSnapshotLimits;
  /** Test hook invoked between pre-scan and post-scan to deterministically verify mid-scan mutation detection. */
  readonly onBeforePostScanVerify?: () => void | Promise<void>;
}

export type WorkspaceSnapshotFailureCode =
  | 'merge_conflict'
  | 'submodule_dirty_or_error'
  | 'path_escape'
  | 'path_limit_exceeded'
  | 'file_size_limit_exceeded'
  | 'total_bytes_limit_exceeded'
  | 'file_unreadable'
  | 'concurrent_mutation'
  | 'scan_timeout'
  | 'git_error';

export type WorkspaceSnapshotResult =
  | {
      readonly ok: true;
      readonly isGitRepo: boolean;
      readonly repoRealRoot: string;
      readonly headSha: string;
      readonly treeSha?: string;
      readonly snapshotDigest: string;
      /**
       * Content-only SHA-256 digest of workspace entries (paths, kinds, modes, sizes, contents),
       * intentionally independent of `repoRealRoot`, `headSha`, `treeSha`, and Git index stage tags.
       * Identical across pure `git add` / `git commit` / clean `ff-merge` of the exact same tree,
       * while changing immediately on any 1-byte file edit, mode/symlink change, addition, or deletion.
       */
      readonly contentDigest: string;
      readonly fileCount: number;
      readonly totalBytes: number;
      readonly hasUncommittedOrUntracked: boolean;
      /**
       * Version token suitable for `verifiedGitHeadSha`:
       * - Clean Git repo: 40-char `headSha`
       * - Dirty/untracked/staged Git repo: `${headSha}:snap:${snapshotDigest.slice(0, 16)}`
       * - Non-Git workspace: `nogit:snap:${snapshotDigest.slice(0, 16)}`
       */
      readonly versionToken: string;
    }
  | {
      readonly ok: false;
      readonly code: 'proof_incomplete';
      readonly reasonCode: WorkspaceSnapshotFailureCode;
      readonly reason: string;
    };

export const PROOF_INCOMPLETE_VERSION_PREFIX = 'proof_incomplete:';

export function formatProofIncompleteToken(
  reasonCode: WorkspaceSnapshotFailureCode,
  reason: string,
): string {
  const cleanReason = reason.replace(/[\r\n]+/gu, ' ').trim().slice(0, 240);
  return `${PROOF_INCOMPLETE_VERSION_PREFIX}${reasonCode}:${cleanReason}`;
}

export function parseProofIncompleteToken(
  token: string | undefined,
): { readonly reasonCode: string; readonly reason: string } | undefined {
  if (!token || !token.startsWith(PROOF_INCOMPLETE_VERSION_PREFIX)) return undefined;
  const rest = token.slice(PROOF_INCOMPLETE_VERSION_PREFIX.length);
  const sepIdx = rest.indexOf(':');
  if (sepIdx < 0) {
    return { reasonCode: rest || 'unknown', reason: 'Workspace snapshot proof incomplete.' };
  }
  return {
    reasonCode: rest.slice(0, sepIdx) || 'unknown',
    reason: rest.slice(sepIdx + 1).trim() || 'Workspace snapshot proof incomplete.',
  };
}

interface StageEntry {
  readonly mode: string;
  readonly oid: string;
  readonly stage: string;
  readonly relPath: string;
}

interface ResolvedLimits {
  readonly maxPaths: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;
  readonly maxConcurrency: number;
  readonly timeoutMs: number;
}

function resolveLimits(limits?: WorkspaceSnapshotLimits): ResolvedLimits {
  return {
    maxPaths: Math.max(1, Math.floor(limits?.maxPaths ?? WORKSPACE_SNAPSHOT_MAX_PATHS)),
    maxTotalBytes: Math.max(1, Math.floor(limits?.maxTotalBytes ?? WORKSPACE_SNAPSHOT_MAX_TOTAL_BYTES)),
    maxFileBytes: Math.max(1, Math.floor(limits?.maxFileBytes ?? WORKSPACE_SNAPSHOT_MAX_FILE_BYTES)),
    maxConcurrency: Math.max(1, Math.min(16, Math.floor(limits?.maxConcurrency ?? WORKSPACE_SNAPSHOT_MAX_CONCURRENCY))),
    timeoutMs: Math.max(100, Math.floor(limits?.timeoutMs ?? WORKSPACE_SNAPSHOT_DEFAULT_TIMEOUT_MS)),
  };
}

function hashLengthPrefixed(hasher: crypto.Hash, value: string | Buffer): void {
  const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  hasher.update(`${buf.length}:`, 'ascii');
  hasher.update(buf);
  hasher.update('\n', 'ascii');
}

function fail(
  reasonCode: WorkspaceSnapshotFailureCode,
  reason: string,
): Extract<WorkspaceSnapshotResult, { readonly ok: false }> {
  return {
    ok: false,
    code: 'proof_incomplete',
    reasonCode,
    reason,
  };
}

function validateRelativeRepoPath(
  repoRealRoot: string,
  relPath: string,
): { readonly ok: true; readonly fullPath: string; readonly normalizedRel: string } | { readonly ok: false; readonly reason: string } {
  if (!relPath || relPath.includes('\0')) {
    return { ok: false, reason: `Invalid path in workspace snapshot: '${relPath}'` };
  }
  const normalizedRel = relPath.replace(/\\/gu, '/');
  if (path.isAbsolute(relPath) || normalizedRel.startsWith('/')) {
    return { ok: false, reason: `Absolute path escapes workspace root: '${relPath}'` };
  }
  const segments = normalizedRel.split('/');
  if (segments.some((seg) => seg === '..')) {
    return { ok: false, reason: `Parent traversal escapes workspace root: '${relPath}'` };
  }
  const fullPath = path.resolve(repoRealRoot, relPath);
  const relBack = path.relative(repoRealRoot, fullPath);
  if (relBack === '..' || relBack.startsWith(`..${path.sep}`) || path.isAbsolute(relBack)) {
    return { ok: false, reason: `Resolved path '${relPath}' escapes workspace root.` };
  }
  return { ok: true, fullPath, normalizedRel };
}

function parseStageBuffer(buf: Buffer): {
  readonly ok: true;
  readonly entries: Map<string, StageEntry>;
} | {
  readonly ok: false;
  readonly reasonCode: WorkspaceSnapshotFailureCode;
  readonly reason: string;
} {
  const entries = new Map<string, StageEntry>();
  let offset = 0;
  while (offset < buf.length) {
    const nulIdx = buf.indexOf(0, offset);
    const slice = nulIdx >= 0 ? buf.subarray(offset, nulIdx) : buf.subarray(offset);
    offset = nulIdx >= 0 ? nulIdx + 1 : buf.length;
    if (slice.length === 0) continue;
    const tabIdx = slice.indexOf(9); // '\t'
    if (tabIdx <= 0) {
      return { ok: false, reasonCode: 'git_error', reason: 'Malformed git ls-files --stage entry.' };
    }
    const meta = slice.subarray(0, tabIdx).toString('utf8').trim();
    const relPath = slice.subarray(tabIdx + 1).toString('utf8');
    const parts = meta.split(/\s+/u);
    if (parts.length < 3) {
      return { ok: false, reasonCode: 'git_error', reason: `Malformed git stage metadata '${meta}'.` };
    }
    const mode = parts[0]!;
    const oid = parts[1]!;
    const stage = parts[2]!;
    if (stage !== '0') {
      return {
        ok: false,
        reasonCode: 'merge_conflict',
        reason: `Unmerged index conflict (stage ${stage}) detected at '${relPath}'.`,
      };
    }
    entries.set(relPath, { mode, oid, stage, relPath });
  }
  return { ok: true, entries };
}

function parseNulPathBuffer(buf: Buffer): string[] {
  const out: string[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const nulIdx = buf.indexOf(0, offset);
    const slice = nulIdx >= 0 ? buf.subarray(offset, nulIdx) : buf.subarray(offset);
    offset = nulIdx >= 0 ? nulIdx + 1 : buf.length;
    if (slice.length === 0) continue;
    out.push(slice.toString('utf8'));
  }
  return out;
}

function runGitBufSync(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
): { readonly ok: true; readonly stdout: Buffer } | { readonly ok: false; readonly timedOut: boolean; readonly stderr: string } {
  try {
    const stdout = execFileSync('git', ['--no-optional-locks', ...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) };
  } catch (err) {
    const e = err as { code?: string; signal?: string; killed?: boolean; stderr?: Buffer | string; message?: string };
    const timedOut = e.code === 'ETIMEDOUT' || Boolean(e.killed && e.signal);
    const stderr = Buffer.isBuffer(e.stderr)
      ? e.stderr.toString('utf8').trim()
      : typeof e.stderr === 'string'
        ? e.stderr.trim()
        : (e.message ?? 'git failed');
    return { ok: false, timedOut, stderr };
  }
}

async function runGitBufAsync(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly stdout: Buffer } | { readonly ok: false; readonly timedOut: boolean; readonly stderr: string }> {
  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd,
      encoding: 'buffer',
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) };
  } catch (err) {
    const e = err as { code?: string; signal?: string; killed?: boolean; stderr?: Buffer | string; message?: string };
    const timedOut = e.code === 'ETIMEDOUT' || Boolean(e.killed && e.signal);
    const stderr = Buffer.isBuffer(e.stderr)
      ? e.stderr.toString('utf8').trim()
      : typeof e.stderr === 'string'
        ? e.stderr.trim()
        : (e.message ?? 'git failed');
    return { ok: false, timedOut, stderr };
  }
}

function hashFileSyncBounded(
  fullPath: string,
  expectedSize: number,
  maxFileBytes: number,
  deadlineMs: number,
): { readonly ok: true; readonly sha256: string; readonly bytesRead: number } | { readonly ok: false; readonly reasonCode: WorkspaceSnapshotFailureCode; readonly reason: string } {
  if (expectedSize > maxFileBytes) {
    return {
      ok: false,
      reasonCode: 'file_size_limit_exceeded',
      reason: `File '${fullPath}' (${expectedSize} bytes) exceeds maxFileBytes limit (${maxFileBytes} bytes).`,
    };
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(fullPath, 'r');
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, expectedSize || 1)));
    const hasher = crypto.createHash('sha256');
    let totalRead = 0;
    while (true) {
      if (Date.now() > deadlineMs) {
        return {
          ok: false,
          reasonCode: 'scan_timeout',
          reason: `Workspace snapshot timed out while reading '${fullPath}'.`,
        };
      }
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      totalRead += n;
      if (totalRead > maxFileBytes) {
        return {
          ok: false,
          reasonCode: 'file_size_limit_exceeded',
          reason: `File '${fullPath}' grew beyond maxFileBytes limit (${maxFileBytes} bytes) during scan.`,
        };
      }
      hasher.update(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
    return { ok: true, sha256: hasher.digest('hex'), bytesRead: totalRead };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reasonCode: 'file_unreadable',
      reason: `Unable to read file '${fullPath}': ${msg}`,
    };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

async function hashFileAsyncBounded(
  fullPath: string,
  expectedSize: number,
  maxFileBytes: number,
  deadlineMs: number,
): Promise<{ readonly ok: true; readonly sha256: string; readonly bytesRead: number } | { readonly ok: false; readonly reasonCode: WorkspaceSnapshotFailureCode; readonly reason: string }> {
  if (expectedSize > maxFileBytes) {
    return {
      ok: false,
      reasonCode: 'file_size_limit_exceeded',
      reason: `File '${fullPath}' (${expectedSize} bytes) exceeds maxFileBytes limit (${maxFileBytes} bytes).`,
    };
  }
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(fullPath, 'r');
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, expectedSize || 1)));
    const hasher = crypto.createHash('sha256');
    let totalRead = 0;
    while (true) {
      if (Date.now() > deadlineMs) {
        return {
          ok: false,
          reasonCode: 'scan_timeout',
          reason: `Workspace snapshot timed out while reading '${fullPath}'.`,
        };
      }
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > maxFileBytes) {
        return {
          ok: false,
          reasonCode: 'file_size_limit_exceeded',
          reason: `File '${fullPath}' grew beyond maxFileBytes limit (${maxFileBytes} bytes) during scan.`,
        };
      }
      hasher.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    return { ok: true, sha256: hasher.digest('hex'), bytesRead: totalRead };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reasonCode: 'file_unreadable',
      reason: `Unable to read file '${fullPath}': ${msg}`,
    };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

interface EntryHashRecord {
  readonly relPath: string;
  readonly indexTag: string;
  readonly kind: 'file' | 'symlink' | 'deleted' | 'submodule' | 'dir';
  readonly mode: string;
  readonly digestOrTarget: string;
  readonly size: number;
}

function finalizeContentDigest(records: readonly EntryHashRecord[]): string {
  const hasher = crypto.createHash('sha256');
  hashLengthPrefixed(hasher, 'orc-workspace-content-v1');
  for (const rec of records) {
    hashLengthPrefixed(hasher, rec.relPath);
    hashLengthPrefixed(hasher, rec.kind);
    hashLengthPrefixed(hasher, rec.mode);
    hashLengthPrefixed(hasher, String(rec.size));
    hashLengthPrefixed(hasher, rec.digestOrTarget);
  }
  return hasher.digest('hex');
}

function finalizeSnapshotDigest(params: {
  readonly repoRealRoot: string;
  readonly headSha: string;
  readonly treeSha?: string;
  readonly records: readonly EntryHashRecord[];
}): string {
  const hasher = crypto.createHash('sha256');
  hashLengthPrefixed(hasher, 'orc-workspace-snapshot-v1');
  hashLengthPrefixed(hasher, params.repoRealRoot);
  hashLengthPrefixed(hasher, params.headSha);
  hashLengthPrefixed(hasher, params.treeSha ?? '');
  for (const rec of params.records) {
    hashLengthPrefixed(hasher, rec.relPath);
    hashLengthPrefixed(hasher, rec.indexTag);
    hashLengthPrefixed(hasher, rec.kind);
    hashLengthPrefixed(hasher, rec.mode);
    hashLengthPrefixed(hasher, String(rec.size));
    hashLengthPrefixed(hasher, rec.digestOrTarget);
  }
  return hasher.digest('hex');
}

function sortPathsUtf8(paths: Iterable<string>): string[] {
  return Array.from(new Set(paths)).sort((a, b) =>
    Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
  );
}

function checkGitConflictMarkersSync(gitDir: string): string | undefined {
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
    try {
      fs.accessSync(path.join(gitDir, marker));
      return marker;
    } catch {
      // not present
    }
  }
  return undefined;
}

/**
 * Synchronous shared candidate workspace snapshot reader used by `WorkSessionService` and
 * `StandardCheckExecutor`.
 *
 * Covers: real repo root, HEAD/tree, `git ls-files -z --stage`, `git ls-files -z --others --exclude-standard`,
 * explicit deleted markers, symlink targets (without following out of root), submodule cleanliness,
 * bounded path/file/total-byte limits, and pre/post-scan mutation checks.
 * Never falls back to HEAD-only on error — returns `proof_incomplete`.
 */
export function captureWorkspaceSnapshotSync(
  options: CaptureWorkspaceSnapshotOptions,
): WorkspaceSnapshotResult {
  const limits = resolveLimits(options.limits);
  const deadlineMs = Date.now() + limits.timeoutMs;
  const remainingMs = () => Math.max(50, deadlineMs - Date.now());

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(options.cwd));
  } catch (err) {
    return fail(
      'file_unreadable',
      `Workspace path '${options.cwd}' is inaccessible: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Probe enclosing Git repo root
  const topRes = runGitBufSync(realCwd, ['rev-parse', '--show-toplevel'], remainingMs());
  if (!topRes.ok) {
    if (topRes.timedOut) {
      return fail('scan_timeout', 'Timed out checking Git repository root.');
    }
    // Non-Git workspace: validate and hash only explicitly declared inputs (never producing Git authorization)
    const explicitPaths = sortPathsUtf8(options.explicitInputPaths ?? []);
    if (explicitPaths.length > limits.maxPaths) {
      return fail(
        'path_limit_exceeded',
        `Non-Git explicit input count (${explicitPaths.length}) exceeds maxPaths (${limits.maxPaths}).`,
      );
    }
    const records: EntryHashRecord[] = [];
    let totalBytes = 0;
    for (const rel of explicitPaths) {
      if (Date.now() > deadlineMs) {
        return fail('scan_timeout', 'Workspace snapshot timed out.');
      }
      const checked = validateRelativeRepoPath(realCwd, rel);
      if (!checked.ok) {
        return fail('path_escape', checked.reason);
      }
      const entryRes = inspectEntrySync({
        fullPath: checked.fullPath,
        relPath: checked.normalizedRel,
        indexTag: 'explicit',
        isSubmodule: false,
        limits,
        deadlineMs,
      });
      if (!entryRes.ok) return entryRes;
      totalBytes += entryRes.record.size;
      if (totalBytes > limits.maxTotalBytes) {
        return fail(
          'total_bytes_limit_exceeded',
          `Total scanned bytes (${totalBytes}) exceeded maxTotalBytes (${limits.maxTotalBytes}).`,
        );
      }
      records.push(entryRes.record);
    }
    const digest = finalizeSnapshotDigest({
      repoRealRoot: realCwd,
      headSha: 'NOGIT',
      records,
    });
    const contentDigest = finalizeContentDigest(records);
    return {
      ok: true,
      isGitRepo: false,
      repoRealRoot: realCwd,
      headSha: 'NOGIT',
      snapshotDigest: digest,
      contentDigest,
      fileCount: records.length,
      totalBytes,
      hasUncommittedOrUntracked: false,
      versionToken: `nogit:snap:${digest.slice(0, 16)}`,
    };
  }

  let repoRealRoot: string;
  try {
    repoRealRoot = fs.realpathSync(topRes.stdout.toString('utf8').trim());
  } catch (err) {
    return fail(
      'file_unreadable',
      `Unable to resolve canonical Git repo root: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const gitDirRes = runGitBufSync(repoRealRoot, ['rev-parse', '--git-dir'], remainingMs());
  if (!gitDirRes.ok) {
    return fail(
      gitDirRes.timedOut ? 'scan_timeout' : 'git_error',
      `Failed to resolve git dir: ${gitDirRes.stderr}`,
    );
  }
  const gitDir = path.resolve(repoRealRoot, gitDirRes.stdout.toString('utf8').trim());
  const conflictMarker = checkGitConflictMarkersSync(gitDir);
  if (conflictMarker) {
    return fail(
      'merge_conflict',
      `Unresolved Git operation marker '${conflictMarker}' detected in '${repoRealRoot}'.`,
    );
  }

  const headRes = runGitBufSync(repoRealRoot, ['rev-parse', '--verify', 'HEAD'], remainingMs());
  const headSha = headRes.ok ? headRes.stdout.toString('utf8').trim() : 'UNBORN';
  const treeRes =
    headSha !== 'UNBORN'
      ? runGitBufSync(repoRealRoot, ['rev-parse', '--verify', 'HEAD^{tree}'], remainingMs())
      : undefined;
  const treeSha = treeRes?.ok ? treeRes.stdout.toString('utf8').trim() : undefined;

  const stageBefore = runGitBufSync(repoRealRoot, ['ls-files', '-z', '--stage'], remainingMs());
  if (!stageBefore.ok) {
    return fail(
      stageBefore.timedOut ? 'scan_timeout' : 'git_error',
      `git ls-files --stage failed: ${stageBefore.stderr}`,
    );
  }
  const parsedStage = parseStageBuffer(stageBefore.stdout);
  if (!parsedStage.ok) {
    return fail(parsedStage.reasonCode, parsedStage.reason);
  }

  const othersBefore = runGitBufSync(
    repoRealRoot,
    ['ls-files', '-z', '--others', '--exclude-standard'],
    remainingMs(),
  );
  if (!othersBefore.ok) {
    return fail(
      othersBefore.timedOut ? 'scan_timeout' : 'git_error',
      `git ls-files --others failed: ${othersBefore.stderr}`,
    );
  }
  const untrackedPaths = parseNulPathBuffer(othersBefore.stdout);

  const allPaths = sortPathsUtf8([
    ...parsedStage.entries.keys(),
    ...untrackedPaths,
    ...(options.explicitInputPaths ?? []),
  ]);

  if (allPaths.length > limits.maxPaths) {
    return fail(
      'path_limit_exceeded',
      `Workspace path count (${allPaths.length}) exceeds maxPaths limit (${limits.maxPaths}).`,
    );
  }

  const records: EntryHashRecord[] = [];
  let totalBytes = 0;

  for (const relPath of allPaths) {
    if (Date.now() > deadlineMs) {
      return fail('scan_timeout', 'Workspace snapshot scan timed out.');
    }
    const checked = validateRelativeRepoPath(repoRealRoot, relPath);
    if (!checked.ok) {
      return fail('path_escape', checked.reason);
    }
    const stageEntry = parsedStage.entries.get(relPath);
    const indexTag = stageEntry ? `${stageEntry.mode}:${stageEntry.oid}:${stageEntry.stage}` : 'untracked';
    const isSubmodule = stageEntry?.mode === '160000';
    const entryRes = inspectEntrySync({
      fullPath: checked.fullPath,
      relPath: checked.normalizedRel,
      indexTag,
      isSubmodule,
      limits,
      deadlineMs,
    });
    if (!entryRes.ok) return entryRes;
    totalBytes += entryRes.record.size;
    if (totalBytes > limits.maxTotalBytes) {
      return fail(
        'total_bytes_limit_exceeded',
        `Total scanned workspace bytes (${totalBytes}) exceeds maxTotalBytes limit (${limits.maxTotalBytes}).`,
      );
    }
    records.push(entryRes.record);
  }

  if (options.onBeforePostScanVerify) {
    const maybePromise = options.onBeforePostScanVerify();
    if (maybePromise && typeof (maybePromise as Promise<void>).then === 'function') {
      // sync caller ignores async hook return; async tests should use captureWorkspaceSnapshot
    }
  }

  // Post-scan consistency verification: confirm HEAD, index stage set, and untracked set did not mutate during scan
  const headAfter = runGitBufSync(repoRealRoot, ['rev-parse', '--verify', 'HEAD'], remainingMs());
  const headShaAfter = headAfter.ok ? headAfter.stdout.toString('utf8').trim() : 'UNBORN';
  if (headShaAfter !== headSha) {
    return fail(
      'concurrent_mutation',
      `Git HEAD mutated during workspace snapshot scan (${headSha.slice(0, 12)} -> ${headShaAfter.slice(0, 12)}).`,
    );
  }
  const stageAfter = runGitBufSync(repoRealRoot, ['ls-files', '-z', '--stage'], remainingMs());
  if (!stageAfter.ok) {
    return fail(
      stageAfter.timedOut ? 'scan_timeout' : 'git_error',
      `Post-scan git ls-files --stage failed: ${stageAfter.stderr}`,
    );
  }
  if (!stageAfter.stdout.equals(stageBefore.stdout)) {
    return fail('concurrent_mutation', 'Git index changed during workspace snapshot scan.');
  }
  const othersAfter = runGitBufSync(
    repoRealRoot,
    ['ls-files', '-z', '--others', '--exclude-standard'],
    remainingMs(),
  );
  if (!othersAfter.ok) {
    return fail(
      othersAfter.timedOut ? 'scan_timeout' : 'git_error',
      `Post-scan git ls-files --others failed: ${othersAfter.stderr}`,
    );
  }
  if (!othersAfter.stdout.equals(othersBefore.stdout)) {
    return fail('concurrent_mutation', 'Untracked file set changed during workspace snapshot scan.');
  }

  const statusRes = runGitBufSync(repoRealRoot, ['status', '--porcelain=v1'], remainingMs());
  const hasUncommittedOrUntracked =
    untrackedPaths.length > 0 ||
    headSha === 'UNBORN' ||
    !statusRes.ok ||
    statusRes.stdout.toString('utf8').trim().length > 0;

  const snapshotDigest = finalizeSnapshotDigest({
    repoRealRoot,
    headSha,
    ...(treeSha ? { treeSha } : {}),
    records,
  });
  const contentDigest = finalizeContentDigest(records);

  const versionToken =
    !hasUncommittedOrUntracked && /^[0-9a-f]{40}$/u.test(headSha)
      ? headSha
      : `${headSha}:snap:${snapshotDigest.slice(0, 16)}`;

  return {
    ok: true,
    isGitRepo: true,
    repoRealRoot,
    headSha,
    ...(treeSha ? { treeSha } : {}),
    snapshotDigest,
    contentDigest,
    fileCount: records.length,
    totalBytes,
    hasUncommittedOrUntracked,
    versionToken,
  };
}

function inspectEntrySync(params: {
  readonly fullPath: string;
  readonly relPath: string;
  readonly indexTag: string;
  readonly isSubmodule: boolean;
  readonly limits: ResolvedLimits;
  readonly deadlineMs: number;
}): { readonly ok: true; readonly record: EntryHashRecord } | Extract<WorkspaceSnapshotResult, { readonly ok: false }> {
  const { fullPath, relPath, indexTag, isSubmodule, limits, deadlineMs } = params;
  let stBefore: fs.Stats;
  try {
    stBefore = fs.lstatSync(fullPath);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') {
      return {
        ok: true,
        record: {
          relPath,
          indexTag,
          kind: 'deleted',
          mode: '000000',
          digestOrTarget: 'DELETED',
          size: 0,
        },
      };
    }
    return fail(
      'file_unreadable',
      `Unable to stat '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (isSubmodule) {
    if (!stBefore.isDirectory()) {
      return fail('submodule_dirty_or_error', `Submodule path '${relPath}' is not a directory.`);
    }
    const remaining = Math.max(50, deadlineMs - Date.now());
    const subHead = runGitBufSync(fullPath, ['rev-parse', '--verify', 'HEAD'], remaining);
    const subStatus = runGitBufSync(fullPath, ['status', '--porcelain=v1'], remaining);
    if (!subHead.ok || !subStatus.ok) {
      return fail(
        'submodule_dirty_or_error',
        `Unable to inspect submodule '${relPath}': ${subHead.ok ? '' : subHead.stderr} ${subStatus.ok ? '' : subStatus.stderr}`.trim(),
      );
    }
    if (subStatus.stdout.toString('utf8').trim().length > 0) {
      return fail('submodule_dirty_or_error', `Submodule '${relPath}' has uncommitted or untracked changes.`);
    }
    return {
      ok: true,
      record: {
        relPath,
        indexTag,
        kind: 'submodule',
        mode: '160000',
        digestOrTarget: subHead.stdout.toString('utf8').trim(),
        size: 0,
      },
    };
  }

  if (stBefore.isSymbolicLink()) {
    // Strictly read symlink target text without following out of root!
    try {
      const target = fs.readlinkSync(fullPath, 'utf8');
      return {
        ok: true,
        record: {
          relPath,
          indexTag,
          kind: 'symlink',
          mode: '120000',
          digestOrTarget: target,
          size: 0,
        },
      };
    } catch (err) {
      return fail(
        'file_unreadable',
        `Unable to readlink '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (stBefore.isDirectory()) {
    return {
      ok: true,
      record: {
        relPath,
        indexTag,
        kind: 'dir',
        mode: '040000',
        digestOrTarget: 'DIR',
        size: 0,
      },
    };
  }

  if (!stBefore.isFile()) {
    return fail('file_unreadable', `Unsupported special file type at '${relPath}'.`);
  }

  const hashed = hashFileSyncBounded(fullPath, stBefore.size, limits.maxFileBytes, deadlineMs);
  if (!hashed.ok) {
    return fail(hashed.reasonCode, hashed.reason);
  }

  // Re-lstat after reading to detect mid-read file mutation
  let stAfter: fs.Stats;
  try {
    stAfter = fs.lstatSync(fullPath);
  } catch {
    return fail('concurrent_mutation', `File '${relPath}' disappeared during snapshot read.`);
  }
  if (
    !stAfter.isFile() ||
    stAfter.size !== stBefore.size ||
    stAfter.mtimeMs !== stBefore.mtimeMs ||
    hashed.bytesRead !== stBefore.size
  ) {
    return fail('concurrent_mutation', `File '${relPath}' mutated while reading snapshot.`);
  }

  const mode = (stBefore.mode & 0o111) !== 0 ? '100755' : '100644';
  return {
    ok: true,
    record: {
      relPath,
      indexTag,
      kind: 'file',
      mode,
      digestOrTarget: hashed.sha256,
      size: hashed.bytesRead,
    },
  };
}

/**
 * Asynchronous streaming candidate workspace snapshot reader with bounded concurrency (default 4).
 * Produces the exact same deterministic `snapshotDigest` and `versionToken` as `captureWorkspaceSnapshotSync`.
 */
export async function captureWorkspaceSnapshot(
  options: CaptureWorkspaceSnapshotOptions,
): Promise<WorkspaceSnapshotResult> {
  const limits = resolveLimits(options.limits);
  const deadlineMs = Date.now() + limits.timeoutMs;
  const remainingMs = () => Math.max(50, deadlineMs - Date.now());

  let realCwd: string;
  try {
    realCwd = await fsp.realpath(path.resolve(options.cwd));
  } catch (err) {
    return fail(
      'file_unreadable',
      `Workspace path '${options.cwd}' is inaccessible: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const topRes = await runGitBufAsync(realCwd, ['rev-parse', '--show-toplevel'], remainingMs());
  if (!topRes.ok) {
    if (topRes.timedOut) {
      return fail('scan_timeout', 'Timed out checking Git repository root.');
    }
    const explicitPaths = sortPathsUtf8(options.explicitInputPaths ?? []);
    if (explicitPaths.length > limits.maxPaths) {
      return fail(
        'path_limit_exceeded',
        `Non-Git explicit input count (${explicitPaths.length}) exceeds maxPaths (${limits.maxPaths}).`,
      );
    }
    const scanRes = await inspectEntriesBoundedAsync({
      repoRealRoot: realCwd,
      paths: explicitPaths,
      stageEntries: undefined,
      limits,
      deadlineMs,
      defaultIndexTag: 'explicit',
    });
    if (!scanRes.ok) return scanRes;
    const digest = finalizeSnapshotDigest({
      repoRealRoot: realCwd,
      headSha: 'NOGIT',
      records: scanRes.records,
    });
    const contentDigest = finalizeContentDigest(scanRes.records);
    return {
      ok: true,
      isGitRepo: false,
      repoRealRoot: realCwd,
      headSha: 'NOGIT',
      snapshotDigest: digest,
      contentDigest,
      fileCount: scanRes.records.length,
      totalBytes: scanRes.totalBytes,
      hasUncommittedOrUntracked: false,
      versionToken: `nogit:snap:${digest.slice(0, 16)}`,
    };
  }

  let repoRealRoot: string;
  try {
    repoRealRoot = await fsp.realpath(topRes.stdout.toString('utf8').trim());
  } catch (err) {
    return fail(
      'file_unreadable',
      `Unable to resolve canonical Git repo root: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const gitDirRes = await runGitBufAsync(repoRealRoot, ['rev-parse', '--git-dir'], remainingMs());
  if (!gitDirRes.ok) {
    return fail(
      gitDirRes.timedOut ? 'scan_timeout' : 'git_error',
      `Failed to resolve git dir: ${gitDirRes.stderr}`,
    );
  }
  const gitDir = path.resolve(repoRealRoot, gitDirRes.stdout.toString('utf8').trim());
  const conflictMarker = checkGitConflictMarkersSync(gitDir);
  if (conflictMarker) {
    return fail(
      'merge_conflict',
      `Unresolved Git operation marker '${conflictMarker}' detected in '${repoRealRoot}'.`,
    );
  }

  const [headRes, stageBefore, othersBefore] = await Promise.all([
    runGitBufAsync(repoRealRoot, ['rev-parse', '--verify', 'HEAD'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['ls-files', '-z', '--stage'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['ls-files', '-z', '--others', '--exclude-standard'], remainingMs()),
  ]);

  if (!stageBefore.ok) {
    return fail(
      stageBefore.timedOut ? 'scan_timeout' : 'git_error',
      `git ls-files --stage failed: ${stageBefore.stderr}`,
    );
  }
  const parsedStage = parseStageBuffer(stageBefore.stdout);
  if (!parsedStage.ok) {
    return fail(parsedStage.reasonCode, parsedStage.reason);
  }
  if (!othersBefore.ok) {
    return fail(
      othersBefore.timedOut ? 'scan_timeout' : 'git_error',
      `git ls-files --others failed: ${othersBefore.stderr}`,
    );
  }

  const headSha = headRes.ok ? headRes.stdout.toString('utf8').trim() : 'UNBORN';
  const treeRes =
    headSha !== 'UNBORN'
      ? await runGitBufAsync(repoRealRoot, ['rev-parse', '--verify', 'HEAD^{tree}'], remainingMs())
      : undefined;
  const treeSha = treeRes?.ok ? treeRes.stdout.toString('utf8').trim() : undefined;
  const untrackedPaths = parseNulPathBuffer(othersBefore.stdout);

  const allPaths = sortPathsUtf8([
    ...parsedStage.entries.keys(),
    ...untrackedPaths,
    ...(options.explicitInputPaths ?? []),
  ]);
  if (allPaths.length > limits.maxPaths) {
    return fail(
      'path_limit_exceeded',
      `Workspace path count (${allPaths.length}) exceeds maxPaths limit (${limits.maxPaths}).`,
    );
  }

  const scanRes = await inspectEntriesBoundedAsync({
    repoRealRoot,
    paths: allPaths,
    stageEntries: parsedStage.entries,
    limits,
    deadlineMs,
    defaultIndexTag: 'untracked',
  });
  if (!scanRes.ok) return scanRes;

  if (options.onBeforePostScanVerify) {
    await options.onBeforePostScanVerify();
  }

  const [headAfter, stageAfter, othersAfter, statusRes] = await Promise.all([
    runGitBufAsync(repoRealRoot, ['rev-parse', '--verify', 'HEAD'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['ls-files', '-z', '--stage'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['ls-files', '-z', '--others', '--exclude-standard'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['status', '--porcelain=v1'], remainingMs()),
  ]);

  const headShaAfter = headAfter.ok ? headAfter.stdout.toString('utf8').trim() : 'UNBORN';
  if (headShaAfter !== headSha) {
    return fail(
      'concurrent_mutation',
      `Git HEAD mutated during workspace snapshot scan (${headSha.slice(0, 12)} -> ${headShaAfter.slice(0, 12)}).`,
    );
  }
  if (!stageAfter.ok) {
    return fail(
      stageAfter.timedOut ? 'scan_timeout' : 'git_error',
      `Post-scan git ls-files --stage failed: ${stageAfter.stderr}`,
    );
  }
  if (!stageAfter.stdout.equals(stageBefore.stdout)) {
    return fail('concurrent_mutation', 'Git index changed during workspace snapshot scan.');
  }
  if (!othersAfter.ok) {
    return fail(
      othersAfter.timedOut ? 'scan_timeout' : 'git_error',
      `Post-scan git ls-files --others failed: ${othersAfter.stderr}`,
    );
  }
  if (!othersAfter.stdout.equals(othersBefore.stdout)) {
    return fail('concurrent_mutation', 'Untracked file set changed during workspace snapshot scan.');
  }

  const hasUncommittedOrUntracked =
    untrackedPaths.length > 0 ||
    headSha === 'UNBORN' ||
    !statusRes.ok ||
    statusRes.stdout.toString('utf8').trim().length > 0;

  const snapshotDigest = finalizeSnapshotDigest({
    repoRealRoot,
    headSha,
    ...(treeSha ? { treeSha } : {}),
    records: scanRes.records,
  });
  const contentDigest = finalizeContentDigest(scanRes.records);

  const versionToken =
    !hasUncommittedOrUntracked && /^[0-9a-f]{40}$/u.test(headSha)
      ? headSha
      : `${headSha}:snap:${snapshotDigest.slice(0, 16)}`;

  return {
    ok: true,
    isGitRepo: true,
    repoRealRoot,
    headSha,
    ...(treeSha ? { treeSha } : {}),
    snapshotDigest,
    contentDigest,
    fileCount: scanRes.records.length,
    totalBytes: scanRes.totalBytes,
    hasUncommittedOrUntracked,
    versionToken,
  };
}

async function inspectEntriesBoundedAsync(params: {
  readonly repoRealRoot: string;
  readonly paths: readonly string[];
  readonly stageEntries: ReadonlyMap<string, StageEntry> | undefined;
  readonly limits: ResolvedLimits;
  readonly deadlineMs: number;
  readonly defaultIndexTag: string;
}): Promise<
  | { readonly ok: true; readonly records: readonly EntryHashRecord[]; readonly totalBytes: number }
  | Extract<WorkspaceSnapshotResult, { readonly ok: false }>
> {
  const { repoRealRoot, paths, stageEntries, limits, deadlineMs, defaultIndexTag } = params;
  const results: Array<EntryHashRecord | undefined> = new Array(paths.length);
  let nextIdx = 0;
  let totalBytes = 0;
  let firstError: Extract<WorkspaceSnapshotResult, { readonly ok: false }> | undefined;

  const worker = async (): Promise<void> => {
    while (true) {
      if (firstError) return;
      const i = nextIdx;
      nextIdx += 1;
      if (i >= paths.length) return;
      if (Date.now() > deadlineMs) {
        firstError = fail('scan_timeout', 'Workspace snapshot scan timed out.');
        return;
      }
      const relPath = paths[i]!;
      const checked = validateRelativeRepoPath(repoRealRoot, relPath);
      if (!checked.ok) {
        firstError = fail('path_escape', checked.reason);
        return;
      }
      const stageEntry = stageEntries?.get(relPath);
      const indexTag = stageEntry
        ? `${stageEntry.mode}:${stageEntry.oid}:${stageEntry.stage}`
        : defaultIndexTag;
      const isSubmodule = stageEntry?.mode === '160000';
      const inspected = await inspectEntryAsync({
        fullPath: checked.fullPath,
        relPath: checked.normalizedRel,
        indexTag,
        isSubmodule,
        limits,
        deadlineMs,
      });
      if (!inspected.ok) {
        firstError = firstError ?? inspected;
        return;
      }
      totalBytes += inspected.record.size;
      if (totalBytes > limits.maxTotalBytes) {
        firstError =
          firstError ??
          fail(
            'total_bytes_limit_exceeded',
            `Total scanned workspace bytes (${totalBytes}) exceeds maxTotalBytes limit (${limits.maxTotalBytes}).`,
          );
        return;
      }
      results[i] = inspected.record;
    }
  };

  const workerCount = Math.min(limits.maxConcurrency, Math.max(1, paths.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (firstError) return firstError;
  return {
    ok: true,
    records: results.filter((r): r is EntryHashRecord => Boolean(r)),
    totalBytes,
  };
}

async function inspectEntryAsync(params: {
  readonly fullPath: string;
  readonly relPath: string;
  readonly indexTag: string;
  readonly isSubmodule: boolean;
  readonly limits: ResolvedLimits;
  readonly deadlineMs: number;
}): Promise<
  | { readonly ok: true; readonly record: EntryHashRecord }
  | Extract<WorkspaceSnapshotResult, { readonly ok: false }>
> {
  const { fullPath, relPath, indexTag, isSubmodule, limits, deadlineMs } = params;
  let stBefore: fs.Stats;
  try {
    stBefore = await fsp.lstat(fullPath);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') {
      return {
        ok: true,
        record: {
          relPath,
          indexTag,
          kind: 'deleted',
          mode: '000000',
          digestOrTarget: 'DELETED',
          size: 0,
        },
      };
    }
    return fail(
      'file_unreadable',
      `Unable to stat '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (isSubmodule) {
    if (!stBefore.isDirectory()) {
      return fail('submodule_dirty_or_error', `Submodule path '${relPath}' is not a directory.`);
    }
    const remaining = Math.max(50, deadlineMs - Date.now());
    const [subHead, subStatus] = await Promise.all([
      runGitBufAsync(fullPath, ['rev-parse', '--verify', 'HEAD'], remaining),
      runGitBufAsync(fullPath, ['status', '--porcelain=v1'], remaining),
    ]);
    if (!subHead.ok || !subStatus.ok) {
      return fail(
        'submodule_dirty_or_error',
        `Unable to inspect submodule '${relPath}': ${subHead.ok ? '' : subHead.stderr} ${subStatus.ok ? '' : subStatus.stderr}`.trim(),
      );
    }
    if (subStatus.stdout.toString('utf8').trim().length > 0) {
      return fail('submodule_dirty_or_error', `Submodule '${relPath}' has uncommitted or untracked changes.`);
    }
    return {
      ok: true,
      record: {
        relPath,
        indexTag,
        kind: 'submodule',
        mode: '160000',
        digestOrTarget: subHead.stdout.toString('utf8').trim(),
        size: 0,
      },
    };
  }

  if (stBefore.isSymbolicLink()) {
    try {
      const target = await fsp.readlink(fullPath, 'utf8');
      return {
        ok: true,
        record: {
          relPath,
          indexTag,
          kind: 'symlink',
          mode: '120000',
          digestOrTarget: target,
          size: 0,
        },
      };
    } catch (err) {
      return fail(
        'file_unreadable',
        `Unable to readlink '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (stBefore.isDirectory()) {
    return {
      ok: true,
      record: {
        relPath,
        indexTag,
        kind: 'dir',
        mode: '040000',
        digestOrTarget: 'DIR',
        size: 0,
      },
    };
  }

  if (!stBefore.isFile()) {
    return fail('file_unreadable', `Unsupported special file type at '${relPath}'.`);
  }

  const hashed = await hashFileAsyncBounded(fullPath, stBefore.size, limits.maxFileBytes, deadlineMs);
  if (!hashed.ok) {
    return fail(hashed.reasonCode, hashed.reason);
  }

  let stAfter: fs.Stats;
  try {
    stAfter = await fsp.lstat(fullPath);
  } catch {
    return fail('concurrent_mutation', `File '${relPath}' disappeared during snapshot read.`);
  }
  if (
    !stAfter.isFile() ||
    stAfter.size !== stBefore.size ||
    stAfter.mtimeMs !== stBefore.mtimeMs ||
    hashed.bytesRead !== stBefore.size
  ) {
    return fail('concurrent_mutation', `File '${relPath}' mutated while reading snapshot.`);
  }

  const mode = (stBefore.mode & 0o111) !== 0 ? '100755' : '100644';
  return {
    ok: true,
    record: {
      relPath,
      indexTag,
      kind: 'file',
      mode,
      digestOrTarget: hashed.sha256,
      size: hashed.bytesRead,
    },
  };
}

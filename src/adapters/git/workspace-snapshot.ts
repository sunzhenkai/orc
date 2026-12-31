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
const HASH_OBJECT_BATCH_SIZE = 1000;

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

interface DiffFileEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldOid: string;
  readonly newOid: string;
  readonly status: string;
  readonly relPath: string;
}

interface GitOidEntry {
  readonly mode: string;
  readonly oid: string;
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

function parseDiffFilesRawBuffer(buf: Buffer): {
  readonly ok: true;
  readonly entries: DiffFileEntry[];
} | {
  readonly ok: false;
  readonly reasonCode: WorkspaceSnapshotFailureCode;
  readonly reason: string;
} {
  const entries: DiffFileEntry[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const metaEnd = buf.indexOf(0, offset);
    if (metaEnd < 0) {
      return { ok: false, reasonCode: 'git_error', reason: 'Malformed git diff-files --raw entry (missing NUL after metadata).' };
    }
    const metaSlice = buf.subarray(offset, metaEnd);
    offset = metaEnd + 1;
    if (metaSlice.length === 0) continue;
    const meta = metaSlice.toString('utf8').trim();
    if (!meta.startsWith(':')) {
      return { ok: false, reasonCode: 'git_error', reason: `Malformed git diff-files metadata '${meta}'.` };
    }
    const parts = meta.slice(1).split(/\s+/u);
    if (parts.length < 5) {
      return { ok: false, reasonCode: 'git_error', reason: `Incomplete git diff-files metadata '${meta}'.` };
    }
    const pathEnd = buf.indexOf(0, offset);
    if (pathEnd < 0) {
      return { ok: false, reasonCode: 'git_error', reason: 'Malformed git diff-files --raw entry (missing NUL after path).' };
    }
    let relPath = buf.subarray(offset, pathEnd).toString('utf8');
    offset = pathEnd + 1;
    const status = parts[4]!;
    if (status === 'U') {
      return {
        ok: false,
        reasonCode: 'merge_conflict',
        reason: `Unmerged index conflict detected at '${relPath}'.`,
      };
    }
    // Defensive: diff-files normally emits single-path entries, skip second path if R/C ever appears.
    if (status.startsWith('R') || status.startsWith('C')) {
      const destEnd = buf.indexOf(0, offset);
      if (destEnd < 0) {
        return { ok: false, reasonCode: 'git_error', reason: 'Malformed git diff-files rename/copy entry.' };
      }
      relPath = buf.subarray(offset, destEnd).toString('utf8');
      offset = destEnd + 1;
    }
    entries.push({
      oldMode: parts[0]!,
      newMode: parts[1]!,
      oldOid: parts[2]!,
      newOid: parts[3]!,
      status,
      relPath,
    });
  }
  return { ok: true, entries };
}

function formatGitStdinPath(relPath: string): string {
  const needsQuote = relPath.startsWith('"') || /[\x00-\x1f\x7f\\"]/u.test(relPath);
  if (!needsQuote) return relPath;
  const buf = Buffer.from(relPath, 'utf8');
  let out = '"';
  for (const byte of buf) {
    switch (byte) {
      case 0x07: out += '\\a'; break;
      case 0x08: out += '\\b'; break;
      case 0x09: out += '\\t'; break;
      case 0x0a: out += '\\n'; break;
      case 0x0b: out += '\\v'; break;
      case 0x0c: out += '\\f'; break;
      case 0x0d: out += '\\r'; break;
      case 0x22: out += '\\"'; break;
      case 0x5c: out += '\\\\'; break;
      default:
        if (byte < 0x20 || byte >= 0x7f) {
          out += `\\${byte.toString(8).padStart(3, '0')}`;
        } else {
          out += String.fromCharCode(byte);
        }
    }
  }
  out += '"';
  return out;
}

function computeGitBlobOid(content: Buffer, objectFormat: 'sha1' | 'sha256'): string {
  const hasher = crypto.createHash(objectFormat);
  hasher.update(`blob ${content.length}\0`, 'ascii');
  hasher.update(content);
  return hasher.digest('hex');
}

function isZeroOid(oid: string): boolean {
  return oid.length === 0 || /^0+$/u.test(oid);
}

function inferObjectFormat(headSha: string, stageEntries: ReadonlyMap<string, StageEntry>): 'sha1' | 'sha256' | undefined {
  if (/^[0-9a-f]{64}$/u.test(headSha)) return 'sha256';
  if (/^[0-9a-f]{40}$/u.test(headSha)) return 'sha1';
  for (const entry of stageEntries.values()) {
    if (entry.oid.length === 64) return 'sha256';
    if (entry.oid.length === 40) return 'sha1';
  }
  return undefined;
}

function finalizeGitContentDigest(oidMap: ReadonlyMap<string, GitOidEntry>): string {
  const sortedPaths = sortPathsUtf8(oidMap.keys());
  const hasher = crypto.createHash('sha256');
  hashLengthPrefixed(hasher, 'orc-workspace-content-v2');
  for (const relPath of sortedPaths) {
    const entry = oidMap.get(relPath)!;
    hashLengthPrefixed(hasher, relPath);
    hashLengthPrefixed(hasher, entry.mode);
    hashLengthPrefixed(hasher, entry.oid);
  }
  return hasher.digest('hex');
}

function finalizeGitSnapshotDigest(params: {
  readonly repoRealRoot: string;
  readonly headSha: string;
  readonly treeSha?: string;
  readonly oidMap: ReadonlyMap<string, GitOidEntry>;
}): string {
  const sortedPaths = sortPathsUtf8(params.oidMap.keys());
  const hasher = crypto.createHash('sha256');
  hashLengthPrefixed(hasher, 'orc-workspace-snapshot-v2');
  hashLengthPrefixed(hasher, params.repoRealRoot);
  hashLengthPrefixed(hasher, params.headSha);
  hashLengthPrefixed(hasher, params.treeSha ?? '');
  for (const relPath of sortedPaths) {
    const entry = params.oidMap.get(relPath)!;
    hashLengthPrefixed(hasher, relPath);
    hashLengthPrefixed(hasher, entry.mode);
    hashLengthPrefixed(hasher, entry.oid);
  }
  return hasher.digest('hex');
}

function runGitBufSync(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  input?: Buffer,
): { readonly ok: true; readonly stdout: Buffer } | { readonly ok: false; readonly timedOut: boolean; readonly stderr: string } {
  try {
    const stdout = execFileSync('git', ['--no-optional-locks', ...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      ...(input !== undefined ? { input, stdio: ['pipe', 'pipe', 'pipe'] } : { stdio: ['ignore', 'pipe', 'pipe'] }),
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
  input?: Buffer,
): Promise<{ readonly ok: true; readonly stdout: Buffer } | { readonly ok: false; readonly timedOut: boolean; readonly stderr: string }> {
  if (input !== undefined) {
    return await new Promise((resolve) => {
      const child = execFile(
        'git',
        ['--no-optional-locks', ...args],
        {
          cwd,
          encoding: 'buffer',
          timeout: timeoutMs,
          maxBuffer: 32 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          if (!err) {
            resolve({ ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) });
            return;
          }
          const e = err as { code?: string; signal?: string; killed?: boolean; message?: string };
          const timedOut = e.code === 'ETIMEDOUT' || Boolean(e.killed && e.signal);
          const rawStderr = stderr as Buffer | string | undefined;
          const errText = Buffer.isBuffer(rawStderr)
            ? rawStderr.toString('utf8').trim()
            : typeof rawStderr === 'string'
              ? rawStderr.trim()
              : (e.message ?? 'git failed');
          resolve({ ok: false, timedOut, stderr: errText });
        },
      );
      child.stdin?.end(input);
    });
  }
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

function hashObjectBatchSync(
  repoRealRoot: string,
  relPaths: readonly string[],
  deadlineMs: number,
): { readonly ok: true; readonly oids: string[] } | Extract<WorkspaceSnapshotResult, { readonly ok: false }> {
  const oids: string[] = [];
  for (let i = 0; i < relPaths.length; i += HASH_OBJECT_BATCH_SIZE) {
    const remaining = Math.max(50, deadlineMs - Date.now());
    if (Date.now() > deadlineMs) {
      return fail('scan_timeout', 'Workspace snapshot timed out while hashing dirty files.');
    }
    const chunk = relPaths.slice(i, i + HASH_OBJECT_BATCH_SIZE);
    const input = Buffer.from(`${chunk.map(formatGitStdinPath).join('\n')}\n`, 'utf8');
    // Strictly read-only: NEVER pass `-w` to `git hash-object`.
    const res = runGitBufSync(repoRealRoot, ['hash-object', '--stdin-paths'], remaining, input);
    if (!res.ok) {
      return fail(
        res.timedOut ? 'scan_timeout' : 'git_error',
        `git hash-object --stdin-paths failed: ${res.stderr}`,
      );
    }
    const lines = res.stdout.toString('utf8').trim().split(/\r?\n/u).filter(Boolean);
    if (lines.length !== chunk.length) {
      return fail(
        'git_error',
        `git hash-object returned ${lines.length} OIDs for ${chunk.length} path(s).`,
      );
    }
    oids.push(...lines);
  }
  return { ok: true, oids };
}

async function hashObjectBatchAsync(
  repoRealRoot: string,
  relPaths: readonly string[],
  deadlineMs: number,
): Promise<{ readonly ok: true; readonly oids: string[] } | Extract<WorkspaceSnapshotResult, { readonly ok: false }>> {
  const oids: string[] = [];
  for (let i = 0; i < relPaths.length; i += HASH_OBJECT_BATCH_SIZE) {
    const remaining = Math.max(50, deadlineMs - Date.now());
    if (Date.now() > deadlineMs) {
      return fail('scan_timeout', 'Workspace snapshot timed out while hashing dirty files.');
    }
    const chunk = relPaths.slice(i, i + HASH_OBJECT_BATCH_SIZE);
    const input = Buffer.from(`${chunk.map(formatGitStdinPath).join('\n')}\n`, 'utf8');
    // Strictly read-only: NEVER pass `-w` to `git hash-object`.
    const res = await runGitBufAsync(repoRealRoot, ['hash-object', '--stdin-paths'], remaining, input);
    if (!res.ok) {
      return fail(
        res.timedOut ? 'scan_timeout' : 'git_error',
        `git hash-object --stdin-paths failed: ${res.stderr}`,
      );
    }
    const lines = res.stdout.toString('utf8').trim().split(/\r?\n/u).filter(Boolean);
    if (lines.length !== chunk.length) {
      return fail(
        'git_error',
        `git hash-object returned ${lines.length} OIDs for ${chunk.length} path(s).`,
      );
    }
    oids.push(...lines);
  }
  return { ok: true, oids };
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

  const diffBefore = runGitBufSync(repoRealRoot, ['diff-files', '-z', '--raw'], remainingMs());
  if (!diffBefore.ok) {
    return fail(
      diffBefore.timedOut ? 'scan_timeout' : 'git_error',
      `git diff-files --raw failed: ${diffBefore.stderr}`,
    );
  }
  const parsedDiff = parseDiffFilesRawBuffer(diffBefore.stdout);
  if (!parsedDiff.ok) {
    return fail(parsedDiff.reasonCode, parsedDiff.reason);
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

  const oidMap = new Map<string, GitOidEntry>();
  for (const [relPath, entry] of parsedStage.entries) {
    const checked = validateRelativeRepoPath(repoRealRoot, relPath);
    if (!checked.ok) {
      return fail('path_escape', checked.reason);
    }
    oidMap.set(checked.normalizedRel, { mode: entry.mode, oid: entry.oid });
  }

  const diffByNormalizedRel = new Map<string, DiffFileEntry>();
  for (const entry of parsedDiff.entries) {
    const checked = validateRelativeRepoPath(repoRealRoot, entry.relPath);
    if (!checked.ok) {
      return fail('path_escape', checked.reason);
    }
    diffByNormalizedRel.set(checked.normalizedRel, entry);
  }

  const dirtyCandidateCount = new Set([
    ...[...diffByNormalizedRel.entries()]
      .filter(([, entry]) => entry.status !== 'D')
      .map(([norm]) => norm),
    ...untrackedPaths.map((p) => p.replace(/\\/gu, '/')),
    ...(options.explicitInputPaths ?? [])
      .map((p) => p.replace(/\\/gu, '/'))
      .filter((norm) => !oidMap.has(norm) && !diffByNormalizedRel.has(norm)),
  ]).size;
  if (dirtyCandidateCount > limits.maxPaths) {
    return fail(
      'path_limit_exceeded',
      `Dirty/untracked workspace path count (${dirtyCandidateCount}) exceeds maxPaths limit (${limits.maxPaths}).`,
    );
  }

  let cachedObjectFormat = inferObjectFormat(headSha, parsedStage.entries);
  const resolveObjectFormatSync = (): 'sha1' | 'sha256' => {
    if (cachedObjectFormat) return cachedObjectFormat;
    const fmtRes = runGitBufSync(repoRealRoot, ['rev-parse', '--show-object-format'], remainingMs());
    const fmt = fmtRes.ok ? fmtRes.stdout.toString('utf8').trim() : 'sha1';
    cachedObjectFormat = fmt === 'sha256' ? 'sha256' : 'sha1';
    return cachedObjectFormat;
  };

  let totalBytes = 0;
  const filesToHash: Array<{
    readonly relPath: string;
    readonly normalizedRel: string;
    readonly fullPath: string;
    readonly mode: string;
    readonly stBefore: fs.Stats;
  }> = [];
  const handledSubmodules = new Set<string>();

  const inspectSubmoduleGitSync = (
    relPath: string,
    normalizedRel: string,
    fullPath: string,
  ): { readonly ok: true } | Extract<WorkspaceSnapshotResult, { readonly ok: false }> => {
    if (handledSubmodules.has(normalizedRel)) return { ok: true };
    handledSubmodules.add(normalizedRel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(fullPath);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOENT') {
        oidMap.delete(normalizedRel);
        return { ok: true };
      }
      return fail(
        'file_unreadable',
        `Unable to stat submodule '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!st.isDirectory()) {
      return fail('submodule_dirty_or_error', `Submodule path '${relPath}' is not a directory.`);
    }
    const subHead = runGitBufSync(fullPath, ['rev-parse', '--verify', 'HEAD'], remainingMs());
    const subStatus = runGitBufSync(fullPath, ['status', '--porcelain=v1'], remainingMs());
    if (!subHead.ok || !subStatus.ok) {
      return fail(
        'submodule_dirty_or_error',
        `Unable to inspect submodule '${relPath}': ${subHead.ok ? '' : subHead.stderr} ${subStatus.ok ? '' : subStatus.stderr}`.trim(),
      );
    }
    if (subStatus.stdout.toString('utf8').trim().length > 0) {
      return fail('submodule_dirty_or_error', `Submodule '${relPath}' has uncommitted or untracked changes.`);
    }
    oidMap.set(normalizedRel, { mode: '160000', oid: subHead.stdout.toString('utf8').trim() });
    return { ok: true };
  };

  const inspectWorktreePathSync = (
    relPath: string,
    overrideMode?: string,
    isSubmoduleHint?: boolean,
  ): { readonly ok: true } | Extract<WorkspaceSnapshotResult, { readonly ok: false }> => {
    if (Date.now() > deadlineMs) {
      return fail('scan_timeout', 'Workspace snapshot scan timed out.');
    }
    const checked = validateRelativeRepoPath(repoRealRoot, relPath);
    if (!checked.ok) {
      return fail('path_escape', checked.reason);
    }
    const { fullPath, normalizedRel } = checked;
    if (isSubmoduleHint) {
      return inspectSubmoduleGitSync(relPath, normalizedRel, fullPath);
    }
    let stBefore: fs.Stats;
    try {
      stBefore = fs.lstatSync(fullPath);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOENT') {
        oidMap.delete(normalizedRel);
        return { ok: true };
      }
      return fail(
        'file_unreadable',
        `Unable to stat '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (stBefore.isSymbolicLink()) {
      try {
        const targetBuf = fs.readlinkSync(fullPath, 'buffer');
        const oid = computeGitBlobOid(targetBuf, resolveObjectFormatSync());
        oidMap.set(normalizedRel, { mode: '120000', oid });
        return { ok: true };
      } catch (err) {
        return fail(
          'file_unreadable',
          `Unable to readlink '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (stBefore.isDirectory()) {
      oidMap.set(normalizedRel, { mode: '040000', oid: 'DIR' });
      return { ok: true };
    }
    if (!stBefore.isFile()) {
      return fail('file_unreadable', `Unsupported special file type at '${relPath}'.`);
    }
    if (stBefore.size > limits.maxFileBytes) {
      return fail(
        'file_size_limit_exceeded',
        `File '${fullPath}' (${stBefore.size} bytes) exceeds maxFileBytes limit (${limits.maxFileBytes} bytes).`,
      );
    }
    totalBytes += stBefore.size;
    if (totalBytes > limits.maxTotalBytes) {
      return fail(
        'total_bytes_limit_exceeded',
        `Total scanned workspace bytes (${totalBytes}) exceeds maxTotalBytes limit (${limits.maxTotalBytes}).`,
      );
    }
    const mode =
      overrideMode === '100644' || overrideMode === '100755'
        ? overrideMode
        : (stBefore.mode & 0o111) !== 0
          ? '100755'
          : '100644';
    filesToHash.push({ relPath, normalizedRel, fullPath, mode, stBefore });
    return { ok: true };
  };

  // 1) Process dirty tracked files from `diff-files` (deleted removed from map, mode/content updated)
  const queuedNormalized = new Set<string>();
  for (const [normalizedRel, diffEntry] of diffByNormalizedRel) {
    if (diffEntry.status === 'D') {
      oidMap.delete(normalizedRel);
      continue;
    }
    const stageEntry = parsedStage.entries.get(diffEntry.relPath);
    const isSubmodule = stageEntry?.mode === '160000' || diffEntry.oldMode === '160000' || diffEntry.newMode === '160000';
    if (isSubmodule) {
      const subRes = inspectSubmoduleGitSync(
        diffEntry.relPath,
        normalizedRel,
        path.resolve(repoRealRoot, diffEntry.relPath),
      );
      if (!subRes.ok) return subRes;
      continue;
    }
    // Pure mode change with known non-zero new OID needs no disk read.
    if (
      diffEntry.status === 'M' &&
      !isZeroOid(diffEntry.newOid) &&
      (diffEntry.newMode === '100644' || diffEntry.newMode === '100755')
    ) {
      oidMap.set(normalizedRel, { mode: diffEntry.newMode, oid: diffEntry.newOid });
      continue;
    }
    const res = inspectWorktreePathSync(diffEntry.relPath, diffEntry.newMode, false);
    if (!res.ok) return res;
    queuedNormalized.add(normalizedRel);
  }

  // 2) Validate cleanliness of all tracked submodules (mode 160000), including those not reported by diff-files
  for (const [relPath, entry] of parsedStage.entries) {
    if (entry.mode !== '160000') continue;
    const checked = validateRelativeRepoPath(repoRealRoot, relPath);
    if (!checked.ok) return fail('path_escape', checked.reason);
    const subRes = inspectSubmoduleGitSync(relPath, checked.normalizedRel, checked.fullPath);
    if (!subRes.ok) return subRes;
  }

  // 3) Inspect untracked files and any explicit extra inputs (e.g. gitignored inputs)
  const extraPaths = sortPathsUtf8([
    ...untrackedPaths,
    ...(options.explicitInputPaths ?? []).filter((p) => {
      const norm = p.replace(/\\/gu, '/');
      return !oidMap.has(norm) && !diffByNormalizedRel.has(norm);
    }),
  ]);
  for (const relPath of extraPaths) {
    const norm = relPath.replace(/\\/gu, '/');
    if (queuedNormalized.has(norm)) continue;
    const res = inspectWorktreePathSync(relPath);
    if (!res.ok) return res;
    queuedNormalized.add(norm);
  }

  // 4) Batch-compute Git blob OIDs for dirty/untracked regular files ONLY (no `-w`, zero .git writes)
  if (filesToHash.length > 0) {
    const hashedBatch = hashObjectBatchSync(
      repoRealRoot,
      filesToHash.map((f) => f.relPath),
      deadlineMs,
    );
    if (!hashedBatch.ok) return hashedBatch;
    for (let i = 0; i < filesToHash.length; i += 1) {
      const item = filesToHash[i]!;
      let stAfter: fs.Stats;
      try {
        stAfter = fs.lstatSync(item.fullPath);
      } catch {
        return fail('concurrent_mutation', `File '${item.relPath}' disappeared during snapshot read.`);
      }
      if (
        !stAfter.isFile() ||
        stAfter.size !== item.stBefore.size ||
        stAfter.mtimeMs !== item.stBefore.mtimeMs
      ) {
        return fail('concurrent_mutation', `File '${item.relPath}' mutated while reading snapshot.`);
      }
      oidMap.set(item.normalizedRel, { mode: item.mode, oid: hashedBatch.oids[i]! });
    }
  }

  if (options.onBeforePostScanVerify) {
    const maybePromise = options.onBeforePostScanVerify();
    if (maybePromise && typeof (maybePromise as Promise<void>).then === 'function') {
      // sync caller ignores async hook return; async tests should use captureWorkspaceSnapshot
    }
  }

  // Post-scan consistency verification: confirm HEAD, index stage set, dirty diff set, and untracked set did not mutate during scan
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
  const diffAfter = runGitBufSync(repoRealRoot, ['diff-files', '-z', '--raw'], remainingMs());
  if (!diffAfter.ok) {
    return fail(
      diffAfter.timedOut ? 'scan_timeout' : 'git_error',
      `Post-scan git diff-files --raw failed: ${diffAfter.stderr}`,
    );
  }
  if (!diffAfter.stdout.equals(diffBefore.stdout)) {
    return fail('concurrent_mutation', 'Working tree diff set changed during workspace snapshot scan.');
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

  let hasUncommittedOrUntracked =
    headSha === 'UNBORN' || untrackedPaths.length > 0 || parsedDiff.entries.length > 0;
  if (!hasUncommittedOrUntracked) {
    const stagedDiffRes = runGitBufSync(
      repoRealRoot,
      ['diff-index', '-z', '--cached', '--name-only', 'HEAD', '--'],
      remainingMs(),
    );
    hasUncommittedOrUntracked =
      !stagedDiffRes.ok || stagedDiffRes.stdout.length > 0;
  }

  const snapshotDigest = finalizeGitSnapshotDigest({
    repoRealRoot,
    headSha,
    ...(treeSha ? { treeSha } : {}),
    oidMap,
  });
  const contentDigest = finalizeGitContentDigest(oidMap);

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
    fileCount: oidMap.size,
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

  const [headRes, stageBefore, diffBefore, othersBefore] = await Promise.all([
    runGitBufAsync(repoRealRoot, ['rev-parse', '--verify', 'HEAD'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['ls-files', '-z', '--stage'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['diff-files', '-z', '--raw'], remainingMs()),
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
  if (!diffBefore.ok) {
    return fail(
      diffBefore.timedOut ? 'scan_timeout' : 'git_error',
      `git diff-files --raw failed: ${diffBefore.stderr}`,
    );
  }
  const parsedDiff = parseDiffFilesRawBuffer(diffBefore.stdout);
  if (!parsedDiff.ok) {
    return fail(parsedDiff.reasonCode, parsedDiff.reason);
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

  const oidMap = new Map<string, GitOidEntry>();
  for (const [relPath, entry] of parsedStage.entries) {
    const checked = validateRelativeRepoPath(repoRealRoot, relPath);
    if (!checked.ok) {
      return fail('path_escape', checked.reason);
    }
    oidMap.set(checked.normalizedRel, { mode: entry.mode, oid: entry.oid });
  }

  const diffByNormalizedRel = new Map<string, DiffFileEntry>();
  for (const entry of parsedDiff.entries) {
    const checked = validateRelativeRepoPath(repoRealRoot, entry.relPath);
    if (!checked.ok) {
      return fail('path_escape', checked.reason);
    }
    diffByNormalizedRel.set(checked.normalizedRel, entry);
  }

  const dirtyCandidateCount = new Set([
    ...[...diffByNormalizedRel.entries()]
      .filter(([, entry]) => entry.status !== 'D')
      .map(([norm]) => norm),
    ...untrackedPaths.map((p) => p.replace(/\\/gu, '/')),
    ...(options.explicitInputPaths ?? [])
      .map((p) => p.replace(/\\/gu, '/'))
      .filter((norm) => !oidMap.has(norm) && !diffByNormalizedRel.has(norm)),
  ]).size;
  if (dirtyCandidateCount > limits.maxPaths) {
    return fail(
      'path_limit_exceeded',
      `Dirty/untracked workspace path count (${dirtyCandidateCount}) exceeds maxPaths limit (${limits.maxPaths}).`,
    );
  }

  let cachedObjectFormat = inferObjectFormat(headSha, parsedStage.entries);
  const resolveObjectFormatAsync = async (): Promise<'sha1' | 'sha256'> => {
    if (cachedObjectFormat) return cachedObjectFormat;
    const fmtRes = await runGitBufAsync(repoRealRoot, ['rev-parse', '--show-object-format'], remainingMs());
    const fmt = fmtRes.ok ? fmtRes.stdout.toString('utf8').trim() : 'sha1';
    cachedObjectFormat = fmt === 'sha256' ? 'sha256' : 'sha1';
    return cachedObjectFormat;
  };

  let totalBytes = 0;
  const filesToHash: Array<{
    readonly relPath: string;
    readonly normalizedRel: string;
    readonly fullPath: string;
    readonly mode: string;
    readonly stBefore: fs.Stats;
  }> = [];
  const handledSubmodules = new Set<string>();

  const inspectSubmoduleGitAsync = async (
    relPath: string,
    normalizedRel: string,
    fullPath: string,
  ): Promise<{ readonly ok: true } | Extract<WorkspaceSnapshotResult, { readonly ok: false }>> => {
    if (handledSubmodules.has(normalizedRel)) return { ok: true };
    handledSubmodules.add(normalizedRel);
    let st: fs.Stats;
    try {
      st = await fsp.lstat(fullPath);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOENT') {
        oidMap.delete(normalizedRel);
        return { ok: true };
      }
      return fail(
        'file_unreadable',
        `Unable to stat submodule '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!st.isDirectory()) {
      return fail('submodule_dirty_or_error', `Submodule path '${relPath}' is not a directory.`);
    }
    const [subHead, subStatus] = await Promise.all([
      runGitBufAsync(fullPath, ['rev-parse', '--verify', 'HEAD'], remainingMs()),
      runGitBufAsync(fullPath, ['status', '--porcelain=v1'], remainingMs()),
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
    oidMap.set(normalizedRel, { mode: '160000', oid: subHead.stdout.toString('utf8').trim() });
    return { ok: true };
  };

  const inspectWorktreePathAsync = async (
    relPath: string,
    overrideMode?: string,
    isSubmoduleHint?: boolean,
  ): Promise<{ readonly ok: true } | Extract<WorkspaceSnapshotResult, { readonly ok: false }>> => {
    if (Date.now() > deadlineMs) {
      return fail('scan_timeout', 'Workspace snapshot scan timed out.');
    }
    const checked = validateRelativeRepoPath(repoRealRoot, relPath);
    if (!checked.ok) {
      return fail('path_escape', checked.reason);
    }
    const { fullPath, normalizedRel } = checked;
    if (isSubmoduleHint) {
      return await inspectSubmoduleGitAsync(relPath, normalizedRel, fullPath);
    }
    let stBefore: fs.Stats;
    try {
      stBefore = await fsp.lstat(fullPath);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOENT') {
        oidMap.delete(normalizedRel);
        return { ok: true };
      }
      return fail(
        'file_unreadable',
        `Unable to stat '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (stBefore.isSymbolicLink()) {
      try {
        const targetBuf = await fsp.readlink(fullPath, { encoding: 'buffer' });
        const oid = computeGitBlobOid(targetBuf, await resolveObjectFormatAsync());
        oidMap.set(normalizedRel, { mode: '120000', oid });
        return { ok: true };
      } catch (err) {
        return fail(
          'file_unreadable',
          `Unable to readlink '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (stBefore.isDirectory()) {
      oidMap.set(normalizedRel, { mode: '040000', oid: 'DIR' });
      return { ok: true };
    }
    if (!stBefore.isFile()) {
      return fail('file_unreadable', `Unsupported special file type at '${relPath}'.`);
    }
    if (stBefore.size > limits.maxFileBytes) {
      return fail(
        'file_size_limit_exceeded',
        `File '${fullPath}' (${stBefore.size} bytes) exceeds maxFileBytes limit (${limits.maxFileBytes} bytes).`,
      );
    }
    totalBytes += stBefore.size;
    if (totalBytes > limits.maxTotalBytes) {
      return fail(
        'total_bytes_limit_exceeded',
        `Total scanned workspace bytes (${totalBytes}) exceeds maxTotalBytes limit (${limits.maxTotalBytes}).`,
      );
    }
    const mode =
      overrideMode === '100644' || overrideMode === '100755'
        ? overrideMode
        : (stBefore.mode & 0o111) !== 0
          ? '100755'
          : '100644';
    filesToHash.push({ relPath, normalizedRel, fullPath, mode, stBefore });
    return { ok: true };
  };

  const queuedNormalized = new Set<string>();
  for (const [normalizedRel, diffEntry] of diffByNormalizedRel) {
    if (diffEntry.status === 'D') {
      oidMap.delete(normalizedRel);
      continue;
    }
    const stageEntry = parsedStage.entries.get(diffEntry.relPath);
    const isSubmodule = stageEntry?.mode === '160000' || diffEntry.oldMode === '160000' || diffEntry.newMode === '160000';
    if (isSubmodule) {
      const subRes = await inspectSubmoduleGitAsync(
        diffEntry.relPath,
        normalizedRel,
        path.resolve(repoRealRoot, diffEntry.relPath),
      );
      if (!subRes.ok) return subRes;
      continue;
    }
    if (
      diffEntry.status === 'M' &&
      !isZeroOid(diffEntry.newOid) &&
      (diffEntry.newMode === '100644' || diffEntry.newMode === '100755')
    ) {
      oidMap.set(normalizedRel, { mode: diffEntry.newMode, oid: diffEntry.newOid });
      continue;
    }
    const res = await inspectWorktreePathAsync(diffEntry.relPath, diffEntry.newMode, false);
    if (!res.ok) return res;
    queuedNormalized.add(normalizedRel);
  }

  for (const [relPath, entry] of parsedStage.entries) {
    if (entry.mode !== '160000') continue;
    const checked = validateRelativeRepoPath(repoRealRoot, relPath);
    if (!checked.ok) return fail('path_escape', checked.reason);
    const subRes = await inspectSubmoduleGitAsync(relPath, checked.normalizedRel, checked.fullPath);
    if (!subRes.ok) return subRes;
  }

  const extraPaths = sortPathsUtf8([
    ...untrackedPaths,
    ...(options.explicitInputPaths ?? []).filter((p) => {
      const norm = p.replace(/\\/gu, '/');
      return !oidMap.has(norm) && !diffByNormalizedRel.has(norm);
    }),
  ]);
  for (const relPath of extraPaths) {
    const norm = relPath.replace(/\\/gu, '/');
    if (queuedNormalized.has(norm)) continue;
    const res = await inspectWorktreePathAsync(relPath);
    if (!res.ok) return res;
    queuedNormalized.add(norm);
  }

  if (filesToHash.length > 0) {
    const hashedBatch = await hashObjectBatchAsync(
      repoRealRoot,
      filesToHash.map((f) => f.relPath),
      deadlineMs,
    );
    if (!hashedBatch.ok) return hashedBatch;
    for (let i = 0; i < filesToHash.length; i += 1) {
      const item = filesToHash[i]!;
      let stAfter: fs.Stats;
      try {
        stAfter = await fsp.lstat(item.fullPath);
      } catch {
        return fail('concurrent_mutation', `File '${item.relPath}' disappeared during snapshot read.`);
      }
      if (
        !stAfter.isFile() ||
        stAfter.size !== item.stBefore.size ||
        stAfter.mtimeMs !== item.stBefore.mtimeMs
      ) {
        return fail('concurrent_mutation', `File '${item.relPath}' mutated while reading snapshot.`);
      }
      oidMap.set(item.normalizedRel, { mode: item.mode, oid: hashedBatch.oids[i]! });
    }
  }

  if (options.onBeforePostScanVerify) {
    await options.onBeforePostScanVerify();
  }

  const [headAfter, stageAfter, diffAfter, othersAfter] = await Promise.all([
    runGitBufAsync(repoRealRoot, ['rev-parse', '--verify', 'HEAD'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['ls-files', '-z', '--stage'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['diff-files', '-z', '--raw'], remainingMs()),
    runGitBufAsync(repoRealRoot, ['ls-files', '-z', '--others', '--exclude-standard'], remainingMs()),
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
  if (!diffAfter.ok) {
    return fail(
      diffAfter.timedOut ? 'scan_timeout' : 'git_error',
      `Post-scan git diff-files --raw failed: ${diffAfter.stderr}`,
    );
  }
  if (!diffAfter.stdout.equals(diffBefore.stdout)) {
    return fail('concurrent_mutation', 'Working tree diff set changed during workspace snapshot scan.');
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

  let hasUncommittedOrUntracked =
    headSha === 'UNBORN' || untrackedPaths.length > 0 || parsedDiff.entries.length > 0;
  if (!hasUncommittedOrUntracked) {
    const stagedDiffRes = await runGitBufAsync(
      repoRealRoot,
      ['diff-index', '-z', '--cached', '--name-only', 'HEAD', '--'],
      remainingMs(),
    );
    hasUncommittedOrUntracked =
      !stagedDiffRes.ok || stagedDiffRes.stdout.length > 0;
  }

  const snapshotDigest = finalizeGitSnapshotDigest({
    repoRealRoot,
    headSha,
    ...(treeSha ? { treeSha } : {}),
    oidMap,
  });
  const contentDigest = finalizeGitContentDigest(oidMap);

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
    fileCount: oidMap.size,
    totalBytes,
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

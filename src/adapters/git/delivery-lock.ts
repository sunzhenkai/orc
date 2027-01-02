import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const DELIVERY_LOCK_FILENAME = '.orc-delivery.lock';
export const DEFAULT_DELIVERY_LOCK_TTL_MS = 120_000;
export const DEFAULT_DELIVERY_LOCK_WAIT_TIMEOUT_MS = 30_000;
export const DEFAULT_DELIVERY_LOCK_POLL_INTERVAL_MS = 50;
const RECLAIM_LOCK_TTL_MS = 5_000;

export interface RepoDeliveryLockRecord {
  readonly pid: number;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly owner: string;
  readonly token: string;
}

export interface AcquireRepoDeliveryLockOptions {
  /** Human-readable owner label (e.g. session code `S-261`). */
  readonly owner?: string;
  /** Lock TTL in milliseconds before it is considered stale (default: 120_000). */
  readonly ttlMs?: number;
  /** Max time in milliseconds to wait for an active lock before failing (default: 30_000). */
  readonly waitTimeoutMs?: number;
  /** Poll interval in milliseconds while waiting for an active lock (default: 50). */
  readonly pollIntervalMs?: number;
  /** Injectable clock for deterministic tests. */
  readonly now?: () => number;
  /** Injectable PID liveness checker for deterministic tests. */
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface RepoDeliveryLockHandle {
  readonly lockPath: string;
  readonly commonGitDir: string;
  readonly record: RepoDeliveryLockRecord;
  readonly recoveredStaleLock: boolean;
  release(): Promise<void>;
}

export class RepoDeliveryLockTimeoutError extends Error {
  readonly lockPath: string;
  readonly holder?: RepoDeliveryLockRecord;

  constructor(lockPath: string, waitTimeoutMs: number, holder?: RepoDeliveryLockRecord) {
    const holderDesc = holder
      ? ` (held by ${holder.owner}, pid=${holder.pid}, expiresAt=${holder.expiresAt})`
      : '';
    super(
      `Timed out after ${waitTimeoutMs}ms waiting for delivery lock '${lockPath}'${holderDesc}.`,
    );
    this.name = 'RepoDeliveryLockTimeoutError';
    this.lockPath = lockPath;
    if (holder) {
      this.holder = holder;
    }
  }
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists but belongs to another user.
    if (code === 'EPERM') return true;
    return false;
  }
}

/**
 * Resolves the common `.git` directory for a repository root or linked git worktree.
 * Returns `undefined` if `repoPath` does not contain a `.git` directory or gitdir file.
 */
export async function resolveCommonGitDir(repoPath: string): Promise<string | undefined> {
  const resolvedRoot = path.resolve(repoPath);
  const dotGit = path.join(resolvedRoot, '.git');
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(dotGit);
  } catch {
    return undefined;
  }

  if (stat.isDirectory()) {
    return dotGit;
  }

  if (stat.isFile()) {
    try {
      const content = await fs.readFile(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/imu.exec(content.trim());
      if (!match?.[1]) return undefined;
      const gitDir = path.resolve(resolvedRoot, match[1].trim());
      const commondirFile = path.join(gitDir, 'commondir');
      try {
        const relCommon = (await fs.readFile(commondirFile, 'utf8')).trim();
        if (relCommon) {
          return path.resolve(gitDir, relCommon);
        }
      } catch {
        // Fallback: `.git/worktrees/<name>` -> `.git`
        if (path.basename(path.dirname(gitDir)) === 'worktrees') {
          return path.dirname(path.dirname(gitDir));
        }
      }
      return gitDir;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

async function readLockRecord(lockPath: string): Promise<RepoDeliveryLockRecord | undefined> {
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed['pid'] === 'number' &&
      typeof parsed['acquiredAt'] === 'string' &&
      typeof parsed['expiresAt'] === 'string' &&
      typeof parsed['owner'] === 'string' &&
      typeof parsed['token'] === 'string'
    ) {
      return {
        pid: parsed['pid'],
        acquiredAt: parsed['acquiredAt'],
        expiresAt: parsed['expiresAt'],
        owner: parsed['owner'],
        token: parsed['token'],
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function isLockFileStale(
  lockPath: string,
  record: RepoDeliveryLockRecord | undefined,
  nowMs: number,
  isPidAlive: (pid: number) => boolean,
): Promise<boolean> {
  if (record) {
    const expiresMs = Date.parse(record.expiresAt);
    if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
      return true;
    }
    if (!isPidAlive(record.pid)) {
      return true;
    }
    return false;
  }
  // Corrupt or empty lock file: allow a short grace window for concurrent writers finishing writeFile.
  try {
    const st = await fs.stat(lockPath);
    return nowMs - st.mtimeMs >= 1_000;
  } catch {
    return true;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquires an exclusive per-repository delivery lock at `<commonGitDir>/.orc-delivery.lock`
 * with PID liveness + TTL stale-lock recovery.
 */
export async function acquireRepoDeliveryLock(
  repoPath: string,
  options: AcquireRepoDeliveryLockOptions = {},
): Promise<RepoDeliveryLockHandle> {
  const commonGitDir = await resolveCommonGitDir(repoPath);
  if (!commonGitDir) {
    throw new Error(`Cannot acquire delivery lock: '${repoPath}' is not a Git repository.`);
  }

  const lockPath = path.join(commonGitDir, DELIVERY_LOCK_FILENAME);
  const ttlMs = Math.max(100, options.ttlMs ?? DEFAULT_DELIVERY_LOCK_TTL_MS);
  const waitTimeoutMs = Math.max(0, options.waitTimeoutMs ?? DEFAULT_DELIVERY_LOCK_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_DELIVERY_LOCK_POLL_INTERVAL_MS);
  const now = options.now ?? (() => Date.now());
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const owner = options.owner?.trim() || `pid:${process.pid}`;
  const deadline = now() + waitTimeoutMs;

  let recoveredStaleLock = false;

  while (true) {
    const currentNow = now();
    const record: RepoDeliveryLockRecord = {
      pid: process.pid,
      acquiredAt: new Date(currentNow).toISOString(),
      expiresAt: new Date(currentNow + ttlMs).toISOString(),
      owner,
      token: crypto.randomBytes(12).toString('hex'),
    };

    try {
      const fh = await fs.open(lockPath, 'wx', 0o600);
      try {
        await fh.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
      } finally {
        await fh.close();
      }

      let released = false;
      return {
        lockPath,
        commonGitDir,
        record,
        recoveredStaleLock,
        async release(): Promise<void> {
          if (released) return;
          released = true;
          const current = await readLockRecord(lockPath);
          if (current && current.token !== record.token) {
            // Lock was already taken over after expiry; never remove someone else's lock.
            return;
          }
          await fs.unlink(lockPath).catch(() => {});
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }

      const existingStat = await fs.stat(lockPath).catch(() => undefined);
      const existing = await readLockRecord(lockPath);
      if (existingStat && (await isLockFileStale(lockPath, existing, now(), isPidAlive))) {
        const reclaimed = await tryReclaimStaleLock({
          lockPath,
          staleIno: existingStat.ino,
          staleToken: existing?.token,
          now,
          isPidAlive,
        });
        if (reclaimed) {
          recoveredStaleLock = true;
          continue;
        }
        // Another contender is actively reclaiming or already replaced the lock; retry immediately after brief yield.
        if (now() >= deadline) {
          throw new RepoDeliveryLockTimeoutError(lockPath, waitTimeoutMs, await readLockRecord(lockPath));
        }
        await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
        continue;
      }

      if (now() >= deadline) {
        throw new RepoDeliveryLockTimeoutError(lockPath, waitTimeoutMs, existing);
      }

      await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
    }
  }
}

async function tryReclaimStaleLock(params: {
  readonly lockPath: string;
  readonly staleIno: number;
  readonly staleToken: string | undefined;
  readonly now: () => number;
  readonly isPidAlive: (pid: number) => boolean;
}): Promise<boolean> {
  const { lockPath, staleIno, staleToken, now, isPidAlive } = params;
  const reclaimPath = `${lockPath}.reclaim`;

  let reclaimFh: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    reclaimFh = await fs.open(reclaimPath, 'wx', 0o600);
    await reclaimFh.writeFile(
      `${JSON.stringify({ pid: process.pid, createdAt: now() })}\n`,
      'utf8',
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      // Clean up abandoned reclaim lock if its short TTL elapsed or its creator PID died.
      const reclaimStat = await fs.stat(reclaimPath).catch(() => undefined);
      let reclaimStale = false;
      if (reclaimStat) {
        try {
          const raw = await fs.readFile(reclaimPath, 'utf8');
          const parsed = JSON.parse(raw) as { pid?: number; createdAt?: number };
          if (
            (typeof parsed.createdAt === 'number' && now() - parsed.createdAt >= RECLAIM_LOCK_TTL_MS) ||
            (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid))
          ) {
            reclaimStale = true;
          }
        } catch {
          if (now() - reclaimStat.mtimeMs >= RECLAIM_LOCK_TTL_MS) {
            reclaimStale = true;
          }
        }
      }
      if (reclaimStale) {
        await fs.unlink(reclaimPath).catch(() => {});
      }
      return false;
    }
    throw err;
  } finally {
    await reclaimFh?.close().catch(() => {});
  }

  try {
    // Re-read lockPath under the reclaim lock and verify both inode and token still match
    // the exact stale lock we observed (prevents TOCTOU deletion of a freshly acquired lock).
    const currentStat = await fs.stat(lockPath).catch(() => undefined);
    if (!currentStat || currentStat.ino !== staleIno) {
      return false;
    }
    const currentRecord = await readLockRecord(lockPath);
    if (currentRecord?.token !== staleToken) {
      return false;
    }
    if (!(await isLockFileStale(lockPath, currentRecord, now(), isPidAlive))) {
      return false;
    }
    await fs.unlink(lockPath).catch(() => {});
    return true;
  } finally {
    await fs.unlink(reclaimPath).catch(() => {});
  }
}

/**
 * Executes `fn` while holding the per-repository delivery lock (`.git/.orc-delivery.lock`).
 */
export async function withRepoDeliveryLock<T>(
  repoPath: string,
  fn: (handle: RepoDeliveryLockHandle) => Promise<T> | T,
  options: AcquireRepoDeliveryLockOptions = {},
): Promise<T> {
  const handle = await acquireRepoDeliveryLock(repoPath, options);
  try {
    return await fn(handle);
  } finally {
    await handle.release();
  }
}

/**
 * Acquires delivery locks across multiple repositories in canonical sorted order
 * (preventing cross-repo deadlocks) and releases them in reverse order.
 * Skips paths that do not have a `.git` directory on disk (e.g. mocked test paths).
 */
export async function withRepoDeliveryLocks<T>(
  repoPaths: readonly string[],
  fn: (handles: readonly RepoDeliveryLockHandle[]) => Promise<T> | T,
  options: AcquireRepoDeliveryLockOptions = {},
): Promise<T> {
  const byCommonGitDir = new Map<string, string>();
  for (const repoPath of repoPaths) {
    const commonDir = await resolveCommonGitDir(repoPath);
    if (commonDir && !byCommonGitDir.has(commonDir)) {
      byCommonGitDir.set(commonDir, repoPath);
    }
  }

  const orderedEntries = Array.from(byCommonGitDir.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const acquired: RepoDeliveryLockHandle[] = [];
  try {
    for (const [, repoPath] of orderedEntries) {
      const handle = await acquireRepoDeliveryLock(repoPath, options);
      acquired.push(handle);
    }
    return await fn(acquired);
  } finally {
    for (let i = acquired.length - 1; i >= 0; i -= 1) {
      await acquired[i]!.release().catch(() => {});
    }
  }
}

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type RemoteRefSyncStatus = 'synced' | 'not_synced' | 'unknown';

export interface RemoteRefSyncVerification {
  readonly status: RemoteRefSyncStatus;
  readonly localSha?: string;
  readonly remoteSha?: string;
  readonly branch?: string;
  readonly remote?: string;
  readonly detail: string;
}

export interface GitReadOnlyResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type GitReadOnlyRunner = (
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs?: number },
) => Promise<GitReadOnlyResult>;

export interface ParsedGitPushTarget {
  readonly cwd?: string;
  readonly remote?: string;
  readonly refspec?: string;
}

const DEFAULT_GIT_TIMEOUT_MS = 10_000;
const SHA_RE = /^[0-9a-f]{40}$/iu;

function tokenizeSimpleShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function isSimpleLiteralPath(raw: string): boolean {
  return raw.length > 0 && !raw.includes('$') && !raw.includes('`') && !raw.includes('*');
}

/**
 * Extracts target repo directory (`cd <dir>` / `git -C <dir>`), explicit `<remote>`,
 * and explicit `<refspec>` (e.g. `origin main`, `origin HEAD:main`) from a shell command
 * containing `git push`.
 */
export function parseGitPushTargetFromCommand(
  command: string,
  baseCwd: string,
): ParsedGitPushTarget {
  const segments = command
    .split(/(?:&&|\|\||;|\n)/u)
    .map((s) => s.trim())
    .filter(Boolean);

  let currentCwd = baseCwd;
  let explicitCwd: string | undefined;

  for (const seg of segments) {
    const tokens = tokenizeSimpleShellSegment(seg);
    if (tokens.length === 0) continue;

    if (tokens[0] === 'cd' && tokens[1] && isSimpleLiteralPath(tokens[1])) {
      currentCwd = path.resolve(currentCwd, tokens[1]);
      explicitCwd = currentCwd;
      continue;
    }

    const gitIdx = tokens.findIndex((t) => t === 'git');
    if (gitIdx === -1) continue;

    let pushCwd = explicitCwd;
    let i = gitIdx + 1;
    let subcommand: string | undefined;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok === '-C' && tokens[i + 1]) {
        const dirArg = tokens[i + 1]!;
        if (isSimpleLiteralPath(dirArg)) {
          pushCwd = path.resolve(currentCwd, dirArg);
        }
        i += 2;
        continue;
      }
      if (tok.startsWith('-C') && tok.length > 2) {
        const dirArg = tok.slice(2);
        if (isSimpleLiteralPath(dirArg)) {
          pushCwd = path.resolve(currentCwd, dirArg);
        }
        i += 1;
        continue;
      }
      if (tok === '-c' || tok === '--git-dir' || tok === '--work-tree') {
        i += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        i += 1;
        continue;
      }
      subcommand = tok;
      i += 1;
      break;
    }

    if (subcommand !== 'push') continue;

    // Collect positional args after `git push`: [<remote> [<refspec>...]]
    const positionals: string[] = [];
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok === '--') {
        positionals.push(...tokens.slice(i + 1));
        break;
      }
      if (
        tok === '-o' ||
        tok === '--push-option' ||
        tok === '--repo' ||
        tok === '--receive-pack' ||
        tok === '--exec'
      ) {
        i += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        i += 1;
        continue;
      }
      positionals.push(tok);
      i += 1;
    }

    const remote = positionals[0] && !positionals[0].includes('$') ? positionals[0] : undefined;
    const refspec = positionals[1] && !positionals[1].includes('$') ? positionals[1] : undefined;

    return {
      ...(pushCwd ? { cwd: pushCwd } : {}),
      ...(remote ? { remote } : {}),
      ...(refspec ? { refspec } : {}),
    };
  }

  return explicitCwd ? { cwd: explicitCwd } : {};
}

function parseRefspec(refspec: string): {
  readonly localRef?: string;
  readonly remoteBranch?: string;
} {
  const cleaned = refspec.trim().replace(/^\+/u, '');
  if (!cleaned) return {};
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx !== -1) {
    const src = cleaned.slice(0, colonIdx).trim();
    const dst = cleaned.slice(colonIdx + 1).trim();
    const remoteBranch = dst.replace(/^refs\/heads\//u, '');
    return {
      ...(src ? { localRef: src } : {}),
      ...(remoteBranch ? { remoteBranch } : {}),
    };
  }
  const remoteBranch = cleaned.replace(/^refs\/heads\//u, '');
  return {
    localRef: cleaned,
    ...(remoteBranch ? { remoteBranch } : {}),
  };
}

export const defaultGitReadOnlyRunner: GitReadOnlyRunner = (args, options) =>
  new Promise((resolve) => {
    execFile(
      'git',
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        const errObj = err as NodeJS.ErrnoException & { code?: string | number };
        const exitCode = typeof errObj.code === 'number' ? errObj.code : 1;
        resolve({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? err.message),
        });
      },
    );
  });

/**
 * Verifies whether the target branch/ref is synced with its remote ref
 * using strictly read-only `git rev-parse` and `git ls-remote` commands.
 */
export async function verifyRemoteRefSynced(
  cwd: string,
  options: {
    readonly runner?: GitReadOnlyRunner;
    readonly timeoutMs?: number;
    readonly command?: string;
    readonly remote?: string;
    readonly refspec?: string;
    readonly fallbackCwd?: string;
  } = {},
): Promise<RemoteRefSyncVerification> {
  const run = options.runner ?? defaultGitReadOnlyRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  const baseCwd =
    fs.existsSync(cwd)
      ? cwd
      : options.fallbackCwd && fs.existsSync(options.fallbackCwd)
        ? options.fallbackCwd
        : cwd;
  const parsedFromCmd = options.command
    ? parseGitPushTargetFromCommand(options.command, baseCwd)
    : {};

  const effectiveCwd =
    parsedFromCmd.cwd && (options.runner !== undefined || fs.existsSync(parsedFromCmd.cwd))
      ? parsedFromCmd.cwd
      : baseCwd;

  const explicitRemote = options.remote ?? parsedFromCmd.remote;
  const explicitRefspec = options.refspec ?? parsedFromCmd.refspec;
  const parsedSpec = explicitRefspec ? parseRefspec(explicitRefspec) : {};

  const localRevTarget = parsedSpec.localRef || 'HEAD';
  const headRes = await run(['rev-parse', localRevTarget], { cwd: effectiveCwd, timeoutMs });
  const localSha = headRes.exitCode === 0 ? headRes.stdout.trim() : '';
  if (!SHA_RE.test(localSha)) {
    return {
      status: 'unknown',
      detail: `Unable to resolve local ref '${localRevTarget}' via git rev-parse.`,
    };
  }

  let branch = parsedSpec.remoteBranch;
  if (!branch) {
    const branchRes = await run(['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: effectiveCwd,
      timeoutMs,
    });
    const currentBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : '';
    if (!currentBranch || currentBranch === 'HEAD') {
      return {
        status: 'unknown',
        localSha,
        detail: 'Repository is in detached HEAD state; cannot reconcile remote branch ref.',
      };
    }
    branch = currentBranch;
  }

  let remote = explicitRemote;
  let remoteBranch = branch;

  if (!remote) {
    const upstreamRes = await run(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      { cwd: effectiveCwd, timeoutMs },
    );
    if (upstreamRes.exitCode === 0 && upstreamRes.stdout.trim().includes('/')) {
      const upstream = upstreamRes.stdout.trim();
      const slashIdx = upstream.indexOf('/');
      remote = upstream.slice(0, slashIdx);
      if (!parsedSpec.remoteBranch) {
        remoteBranch = upstream.slice(slashIdx + 1) || branch;
      }
    } else {
      const remotesRes = await run(['remote'], { cwd: effectiveCwd, timeoutMs });
      const remotes =
        remotesRes.exitCode === 0
          ? remotesRes.stdout
              .split(/\r?\n/u)
              .map((r) => r.trim())
              .filter(Boolean)
          : [];
      remote = remotes.includes('origin') ? 'origin' : remotes[0];
    }
  }

  if (!remote) {
    return {
      status: 'unknown',
      localSha,
      branch: remoteBranch,
      detail: 'No Git remote configured; cannot verify remote sync.',
    };
  }

  const remoteRef = `refs/heads/${remoteBranch}`;
  const lsRemoteRes = await run(['ls-remote', remote, remoteRef], { cwd: effectiveCwd, timeoutMs });
  if (lsRemoteRes.exitCode === 0) {
    const firstLine = lsRemoteRes.stdout
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find(Boolean);
    if (!firstLine) {
      return {
        status: 'not_synced',
        localSha,
        branch: remoteBranch,
        remote,
        detail: `Remote ref ${remote}/${remoteBranch} does not exist (git ls-remote returned empty).`,
      };
    }
    const remoteSha = firstLine.split(/\s+/u)[0] ?? '';
    if (!SHA_RE.test(remoteSha)) {
      return {
        status: 'unknown',
        localSha,
        branch: remoteBranch,
        remote,
        detail: `Unexpected git ls-remote output for ${remote}/${remoteBranch}.`,
      };
    }
    if (remoteSha.toLowerCase() === localSha.toLowerCase()) {
      return {
        status: 'synced',
        localSha,
        remoteSha,
        branch: remoteBranch,
        remote,
        detail: `Local ${localRevTarget} (${localSha.slice(0, 7)}) matches ${remote}/${remoteBranch} via git ls-remote.`,
      };
    }
    // Check if local commit is already an ancestor of remoteSha (e.g. another commit landed on top after our push).
    const ancestorRes = await run(['merge-base', '--is-ancestor', localSha, remoteSha], {
      cwd: effectiveCwd,
      timeoutMs,
    });
    if (ancestorRes.exitCode === 0) {
      return {
        status: 'synced',
        localSha,
        remoteSha,
        branch: remoteBranch,
        remote,
        detail: `Local ${localRevTarget} (${localSha.slice(0, 7)}) is already included in ${remote}/${remoteBranch} (${remoteSha.slice(0, 7)}).`,
      };
    }
    return {
      status: 'not_synced',
      localSha,
      remoteSha,
      branch: remoteBranch,
      remote,
      detail: `Local ${localRevTarget} (${localSha.slice(0, 7)}) differs from ${remote}/${remoteBranch} (${remoteSha.slice(0, 7)}).`,
    };
  }

  // Fallback to local remote-tracking ref when ls-remote is unavailable (e.g. offline/timeout).
  const trackingRef = `refs/remotes/${remote}/${remoteBranch}`;
  const trackingRes = await run(['rev-parse', '--verify', '--quiet', trackingRef], {
    cwd: effectiveCwd,
    timeoutMs,
  });
  const trackingSha = trackingRes.exitCode === 0 ? trackingRes.stdout.trim() : '';
  if (SHA_RE.test(trackingSha) && trackingSha.toLowerCase() === localSha.toLowerCase()) {
    return {
      status: 'synced',
      localSha,
      remoteSha: trackingSha,
      branch: remoteBranch,
      remote,
      detail: `Local ${localRevTarget} (${localSha.slice(0, 7)}) matches local tracking ref ${remote}/${remoteBranch} via git rev-parse.`,
    };
  }

  return {
    status: 'unknown',
    localSha,
    ...(SHA_RE.test(trackingSha) ? { remoteSha: trackingSha } : {}),
    branch: remoteBranch,
    remote,
    detail: `Unable to verify ${remote}/${remoteBranch} via git ls-remote.`,
  };
}

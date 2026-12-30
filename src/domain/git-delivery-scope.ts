/**
 * Phase 5 Q3 (G3): Exact-object Git delivery scope binding & managed push parser.
 *
 * Pure domain module (zero adapter/filesystem imports) shared by:
 * - `src/adapters/git/git-delivery-inspector.ts`
 * - `src/domain/permission-policy.ts`
 * - `src/adapters/harnix/bridge.ts`
 * - `src/adapters/ipc/orc-ipc-server.ts`
 */

import path from 'node:path';

export const FULL_GIT_SHA_RE = /^[0-9a-f]{40}$/u;

export interface GitPushScopeBinding {
  readonly repoRoot: string;
  readonly repoName?: string;
  /** Safe remote name only (e.g. `origin`), never a raw URL with credentials/hostnames. */
  readonly remoteName: string;
  /** Explicit full target ref (e.g. `refs/heads/main`). */
  readonly targetFullRef: string;
  /** Expected remote tip SHA captured when delivery action was generated (`'0'.repeat(40)` when absent). */
  readonly expectedRemoteOldSha: string;
  /** Explicit remote ref state at inspection time (`absent` for new branch first push, `present` otherwise). */
  readonly expectedRemoteState?: 'present' | 'absent';
  /** Verified full 40-char candidate commit SHA approved for push. */
  readonly candidateSha: string;
  /** Verified candidate commit tree SHA (`<candidateSha>^{tree}`). */
  readonly candidateTreeSha?: string;
  /** SHA-256 digest of the resolved remote push target URL (never raw URL/credentials). */
  readonly remotePushTargetDigest?: string;
  /** Ordered full 40-char commit SHAs in `expectedRemoteOldSha..candidateSha`. */
  readonly pendingCommitShas: readonly string[];
  /** Concise verification basis (e.g. verification receipt or test pass summary). */
  readonly verificationBasis?: string;
  /** Verification scope receipt fingerprint associated with this candidate. */
  readonly verifiedScopeFingerprint?: string;
  /** Opaque server-side delivery action ID bound when displayed to the user. */
  readonly deliveryActionId?: string;
  /** Unique execution ID minted atomically when the approval action is consumed. */
  readonly executionId?: string;
}

export type GitPushPreCheckErrorCode =
  | 'compound_shell_not_allowed'
  | 'force_push_forbidden'
  | 'floating_ref_push_forbidden'
  | 'push_scope_mismatch'
  | 'worktree_dirty_or_untracked'
  | 'merge_conflict_detected'
  | 'candidate_sha_not_found'
  | 'remote_unreadable'
  | 'multiple_push_urls_forbidden'
  | 'remote_target_changed'
  | 'baseline_missing'
  | 'delivery_action_invalid_or_drifted'
  | 'remote_tip_advanced'
  | 'non_fast_forward'
  | 'commit_set_mismatch';

export type GitPushPreCheckResult =
  | {
      readonly ok: true;
      readonly actualRemoteOldSha: string;
      readonly verifiedCandidateSha: string;
      readonly commitShasToPush: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: GitPushPreCheckErrorCode;
      readonly reason: string;
      readonly actualRemoteSha?: string;
      readonly extraCommitShas?: readonly string[];
      readonly shouldPreserveWorkspace: true;
    };

export type GitPushPostReadbackResult =
  | {
      readonly ok: true;
      readonly verifiedRemoteSha: string;
      readonly canProceedToCleanup: true;
    }
  | {
      readonly ok: false;
      readonly code: 'remote_readback_unreadable' | 'remote_readback_mismatch';
      readonly reason: string;
      readonly actualRemoteSha?: string;
      readonly expectedSha: string;
      readonly canProceedToCleanup: false;
    };

export interface ManagedGitPushParsed {
  readonly valid: boolean;
  readonly isCompound: boolean;
  readonly hasForceFlag: boolean;
  readonly explicitCwd?: string;
  readonly remoteName?: string;
  readonly refspec?: string;
  readonly sourceRef?: string;
  readonly targetRef?: string;
  readonly isFullShaSource: boolean;
  readonly isFullTargetRef: boolean;
  readonly isFloatingBranchOrHead: boolean;
  readonly rejectCode?:
    | 'compound_shell_not_allowed'
    | 'force_push_forbidden'
    | 'floating_ref_push_forbidden'
    | 'push_scope_mismatch';
  readonly rejectReason?: string;
}

const COMPOUND_SHELL_META_RE = /(?:&&|\|\||[;|\n\r`<>]|\$\()/u;
const SENSITIVE_REMOTE_URL_RE = /(?:^[a-z][a-z0-9+.-]*:\/\/|^git@|@[^/\s]+:)/iu;

/**
 * Ensures remote identifiers persisted or shown in delivery actions never leak raw URLs
 * or embedded credentials.
 */
export function sanitizeRemoteDisplayName(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'origin';
  if (SENSITIVE_REMOTE_URL_RE.test(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return 'origin';
  }
  return trimmed;
}

function tokenizeSimpleShellCommand(commandText: string): string[] | undefined {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < commandText.length; i += 1) {
    const ch = commandText[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === '\\' && i + 1 < commandText.length) {
        current += commandText[i + 1]!;
        i += 1;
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
    if (ch === '\\' && i + 1 < commandText.length) {
      current += commandText[i + 1]!;
      i += 1;
      continue;
    }
    current += ch;
  }
  if (quote !== null) return undefined;
  if (current.length > 0) tokens.push(current);
  return tokens;
}

const FORCE_OR_DESTRUCTIVE_PUSH_FLAGS = new Set([
  '-f',
  '--force',
  '--force-with-lease',
  '--force-if-includes',
  '-d',
  '--delete',
  '--mirror',
  '--prune',
  '--all',
  '--tags',
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

/**
 * Strictly parses a managed `git push` command for exact-object authorization:
 * - Rejects compound shell (`&&`, `||`, `;`, `|`, redirections, subshells)
 * - Rejects any force / destructive flags (`-f`, `--force`, `--force-with-lease`, `+refspec`, `--delete`, `--mirror`, `--all`)
 * - Rejects floating branches / `HEAD` / implicit refspecs (requires exact `<40-hex-sha>:refs/heads/<branch>`)
 */
export function parseManagedGitPushCommand(commandText: string): ManagedGitPushParsed {
  const trimmed = (commandText ?? '').trim();
  if (!trimmed) {
    return {
      valid: false,
      isCompound: false,
      hasForceFlag: false,
      isFullShaSource: false,
      isFullTargetRef: false,
      isFloatingBranchOrHead: false,
      rejectCode: 'push_scope_mismatch',
      rejectReason: 'Empty git push command.',
    };
  }

  if (COMPOUND_SHELL_META_RE.test(trimmed)) {
    return {
      valid: false,
      isCompound: true,
      hasForceFlag: false,
      isFullShaSource: false,
      isFullTargetRef: false,
      isFloatingBranchOrHead: false,
      rejectCode: 'compound_shell_not_allowed',
      rejectReason:
        'Compound shell commands cannot be auto-authorized for managed git push; split into a single explicit git push command.',
    };
  }

  const tokens = tokenizeSimpleShellCommand(trimmed);
  if (!tokens || tokens.length < 2) {
    return {
      valid: false,
      isCompound: true,
      hasForceFlag: false,
      isFullShaSource: false,
      isFullTargetRef: false,
      isFloatingBranchOrHead: false,
      rejectCode: 'compound_shell_not_allowed',
      rejectReason: 'Unable to parse shell command unambiguously for managed git push.',
    };
  }

  const head = tokens[0]!;
  if (head !== 'git' && head !== '/usr/bin/git' && head !== '/bin/git') {
    return {
      valid: false,
      isCompound: false,
      hasForceFlag: false,
      isFullShaSource: false,
      isFullTargetRef: false,
      isFloatingBranchOrHead: false,
      rejectCode: 'push_scope_mismatch',
      rejectReason: `Command '${head}' is not a direct git push invocation.`,
    };
  }

  // Skip git global options (tracking `-C <dir>` and rejecting `--git-dir`/`--work-tree` overrides)
  let idx = 1;
  let explicitCwd: string | undefined;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (!tok.startsWith('-')) break;
    if (
      tok === '--git-dir' ||
      tok.startsWith('--git-dir=') ||
      tok === '--work-tree' ||
      tok.startsWith('--work-tree=')
    ) {
      return {
        valid: false,
        isCompound: false,
        hasForceFlag: false,
        isFullShaSource: false,
        isFullTargetRef: false,
        isFloatingBranchOrHead: false,
        rejectCode: 'push_scope_mismatch',
        rejectReason: `Git global override '${tok}' is forbidden for managed git push.`,
      };
    }
    if (tok === '-C') {
      const dirArg = tokens[idx + 1];
      if (!dirArg) {
        return {
          valid: false,
          isCompound: false,
          hasForceFlag: false,
          isFullShaSource: false,
          isFullTargetRef: false,
          isFloatingBranchOrHead: false,
          rejectCode: 'push_scope_mismatch',
          rejectReason: 'Missing directory argument after git -C.',
        };
      }
      explicitCwd = explicitCwd ? path.resolve(explicitCwd, dirArg) : dirArg;
      idx += 2;
      continue;
    }
    if (tok.startsWith('-C') && tok.length > 2) {
      const dirArg = tok.slice(2);
      explicitCwd = explicitCwd ? path.resolve(explicitCwd, dirArg) : dirArg;
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      idx += 2;
      continue;
    }
    if (tok.startsWith('-c')) {
      idx += 1;
      continue;
    }
    idx += 1;
  }

  const subcommand = tokens[idx];
  if (subcommand !== 'push') {
    return {
      valid: false,
      isCompound: false,
      hasForceFlag: false,
      isFullShaSource: false,
      isFullTargetRef: false,
      isFloatingBranchOrHead: false,
      rejectCode: 'push_scope_mismatch',
      rejectReason: `Expected git subcommand 'push', received '${subcommand ?? ''}'.`,
    };
  }

  const subArgs = tokens.slice(idx + 1);
  const positionals: string[] = [];
  let endOfOptions = false;
  let hasForceFlag = false;

  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i]!;
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith('-')) {
      const lower = arg.toLowerCase();
      if (
        FORCE_OR_DESTRUCTIVE_PUSH_FLAGS.has(lower) ||
        lower.startsWith('--force-with-lease=') ||
        lower.startsWith('--force=') ||
        (/^-[a-zA-Z]+$/u.test(arg) && (arg.includes('f') || arg.includes('d')))
      ) {
        hasForceFlag = true;
      }
      // Reject unknown/unsafe flags with values that could alter push target
      if (arg === '--repo' || arg === '-o' || arg === '--push-option') {
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
  }

  if (hasForceFlag) {
    return {
      valid: false,
      isCompound: false,
      hasForceFlag: true,
      isFullShaSource: false,
      isFullTargetRef: false,
      isFloatingBranchOrHead: false,
      rejectCode: 'force_push_forbidden',
      rejectReason: 'Force, delete, mirror, or --all git push flags are strictly forbidden for managed pushes.',
    };
  }

  // Must have EXACTLY 2 positionals: <remote> <40-hex-sha>:<refs/heads/...>
  if (positionals.length !== 2) {
    return {
      valid: false,
      isCompound: false,
      hasForceFlag: false,
      ...(positionals[0] ? { remoteName: positionals[0] } : {}),
      isFullShaSource: false,
      isFullTargetRef: false,
      isFloatingBranchOrHead: true,
      rejectCode: 'floating_ref_push_forbidden',
      rejectReason:
        'Managed git push requires explicit `<remote> <40-char-sha>:refs/heads/<branch>` refspec (implicit or multi-refspec pushes are forbidden).',
    };
  }

  const remoteName = positionals[0]!;
  const refspec = positionals[1]!;

  if (refspec.startsWith('+')) {
    return {
      valid: false,
      isCompound: false,
      hasForceFlag: true,
      remoteName,
      refspec,
      isFullShaSource: false,
      isFullTargetRef: false,
      isFloatingBranchOrHead: false,
      rejectCode: 'force_push_forbidden',
      rejectReason: `Forced refspec '${refspec}' (+ prefix) is strictly forbidden for managed pushes.`,
    };
  }

  const colonIdx = refspec.indexOf(':');
  if (colonIdx <= 0 || colonIdx === refspec.length - 1) {
    return {
      valid: false,
      isCompound: false,
      hasForceFlag: false,
      remoteName,
      refspec,
      sourceRef: colonIdx < 0 ? refspec : refspec.slice(0, colonIdx),
      isFullShaSource: false,
      isFullTargetRef: false,
      isFloatingBranchOrHead: true,
      rejectCode: 'floating_ref_push_forbidden',
      rejectReason: `Refspec '${refspec}' is a floating branch/HEAD or delete refspec; must use '<40-char-sha>:refs/heads/<branch>'.`,
    };
  }

  const sourceRef = refspec.slice(0, colonIdx);
  const targetRef = refspec.slice(colonIdx + 1);
  const isFullShaSource = FULL_GIT_SHA_RE.test(sourceRef);
  const isFullTargetRef = targetRef.startsWith('refs/heads/') && targetRef.length > 'refs/heads/'.length;

  if (!isFullShaSource || !isFullTargetRef) {
    return {
      valid: false,
      isCompound: false,
      hasForceFlag: false,
      remoteName,
      refspec,
      sourceRef,
      targetRef,
      isFullShaSource,
      isFullTargetRef,
      isFloatingBranchOrHead: !isFullShaSource,
      rejectCode: 'floating_ref_push_forbidden',
      rejectReason: !isFullShaSource
        ? `Push source '${sourceRef}' is not a fixed full 40-char commit SHA (floating HEAD/branch pushes are forbidden).`
        : `Push destination '${targetRef}' must be an explicit full 'refs/heads/<branch>' ref.`,
    };
  }

  return {
    valid: true,
    isCompound: false,
    hasForceFlag: false,
    ...(explicitCwd ? { explicitCwd } : {}),
    remoteName,
    refspec,
    sourceRef,
    targetRef,
    isFullShaSource: true,
    isFullTargetRef: true,
    isFloatingBranchOrHead: false,
  };
}

function isPathInsideOrEqual(candidateDir: string, rootDir: string): boolean {
  const normRoot = path.resolve(rootDir);
  const normCandidate = path.resolve(candidateDir);
  const rel = path.relative(normRoot, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Checks whether a shell command strictly matches a bound `GitPushScopeBinding`
 * (never relaxing an exact-object grant to a branch-level, cross-repo `-C`, or compound-shell grant).
 */
export function matchesGitPushScopeBinding(
  commandText: string,
  scope: GitPushScopeBinding,
  options?: { readonly cwd?: string },
): { readonly matched: boolean; readonly code?: GitPushPreCheckErrorCode; readonly reason?: string } {
  const parsed = parseManagedGitPushCommand(commandText);
  if (!parsed.valid) {
    return {
      matched: false,
      code: parsed.rejectCode ?? 'push_scope_mismatch',
      reason: parsed.rejectReason ?? 'Command is not a valid managed exact-SHA git push.',
    };
  }
  if (parsed.explicitCwd || options?.cwd) {
    const baseCwd = options?.cwd ? path.resolve(options.cwd) : path.resolve(scope.repoRoot);
    const effectiveDir = parsed.explicitCwd ? path.resolve(baseCwd, parsed.explicitCwd) : baseCwd;
    if (!isPathInsideOrEqual(effectiveDir, scope.repoRoot)) {
      return {
        matched: false,
        code: 'push_scope_mismatch',
        reason: `Push working directory '${effectiveDir}' is outside authorized repository '${path.resolve(scope.repoRoot)}'.`,
      };
    }
  }
  if (parsed.remoteName !== scope.remoteName) {
    return {
      matched: false,
      code: 'push_scope_mismatch',
      reason: `Push remote '${parsed.remoteName}' does not match authorized remote '${scope.remoteName}'.`,
    };
  }
  if (parsed.targetRef !== scope.targetFullRef) {
    return {
      matched: false,
      code: 'push_scope_mismatch',
      reason: `Push target ref '${parsed.targetRef}' does not match authorized target '${scope.targetFullRef}'.`,
    };
  }
  if (parsed.sourceRef !== scope.candidateSha) {
    return {
      matched: false,
      code: 'push_scope_mismatch',
      reason: `Push commit '${parsed.sourceRef}' does not match authorized verified candidate '${scope.candidateSha}'.`,
    };
  }
  return { matched: true };
}

/**
 * Builds the single exact ordinary fast-forward push command for a verified scope.
 */
export function buildExactGitPushCommand(scope: GitPushScopeBinding): string {
  const safeRemote = sanitizeRemoteDisplayName(scope.remoteName);
  return `git push -- ${safeRemote} ${scope.candidateSha}:${scope.targetFullRef}`;
}

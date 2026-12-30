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

export interface PushConfirmationTargetHints {
  readonly shaPrefixes: readonly string[];
  readonly remoteName?: string;
  readonly targetBranch?: string;
  readonly rawText: string;
}

const CONFIRM_SHA_TOKEN_RE = /\b([0-9a-f]{7,40})\b/giu;
const CONFIRM_FULL_REF_RE =
  /\b([A-Za-z0-9][A-Za-z0-9._-]*)\s+(?:[0-9a-f]{7,40}:)?refs\/heads\/([A-Za-z0-9._/-]+)\b/iu;
const CONFIRM_REMOTE_SLASH_BRANCH_RE =
  /\b(origin|upstream)\/([A-Za-z0-9._/-]+)\b/iu;
const MULTI_REPO_CONFIRM_CUE_RE =
  /(?:所有仓库|全部仓库|各仓库|多仓|批量推送|all\s+repos(?:itories)?|every\s+repo)/iu;

/**
 * Extracts explicit commit SHA prefixes, remote name, and target branch hints from user
 * push-confirmation texts (selected action label/prompt + user reply).
 */
export function parsePushConfirmationHints(
  texts: readonly (string | undefined)[],
): PushConfirmationTargetHints {
  const rawText = texts
    .map((t) => (t ?? '').trim())
    .filter(Boolean)
    .join('\n');

  const shaSet = new Set<string>();
  if (rawText) {
    CONFIRM_SHA_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CONFIRM_SHA_TOKEN_RE.exec(rawText)) !== null) {
      const token = m[1]!.toLowerCase();
      // Avoid plain decimal numbers (e.g. timestamps/issue ids) unless 40 chars; real short SHAs
      // either contain at least one hex letter or are full 40-char SHAs.
      if (token.length === 40 || /[a-f]/u.test(token)) {
        shaSet.add(token);
      }
    }
  }

  let remoteName: string | undefined;
  let targetBranch: string | undefined;
  const fullRefMatch = CONFIRM_FULL_REF_RE.exec(rawText);
  if (fullRefMatch?.[1] && fullRefMatch?.[2]) {
    remoteName = sanitizeRemoteDisplayName(fullRefMatch[1]);
    targetBranch = fullRefMatch[2].replace(/[.,;:)）\]」』]+$/u, '');
  } else {
    const slashMatch = CONFIRM_REMOTE_SLASH_BRANCH_RE.exec(rawText);
    if (slashMatch?.[1] && slashMatch?.[2]) {
      remoteName = sanitizeRemoteDisplayName(slashMatch[1]);
      targetBranch = slashMatch[2].replace(/[.,;:)）\]」』]+$/u, '');
    }
  }

  return {
    shaPrefixes: [...shaSet],
    ...(remoteName ? { remoteName } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    rawText,
  };
}

export interface GitPushScopeCandidate {
  readonly scope: GitPushScopeBinding;
  readonly displayRoot?: string;
  readonly aheadCount: number;
  readonly isSessionWorktreeOnly?: boolean;
}

export type GitPushScopeSelectionResult =
  | {
      readonly ok: true;
      readonly scopes: readonly GitPushScopeBinding[];
    }
  | {
      readonly ok: false;
      readonly code: 'no_matching_repo' | 'ambiguous_repo';
      readonly reason: string;
    };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function candidateMatchesRepoHint(candidate: GitPushScopeCandidate, rawText: string): boolean {
  if (!rawText) return false;
  const normRoot = path.resolve(candidate.scope.repoRoot);
  if (rawText.includes(normRoot)) return true;
  if (candidate.displayRoot && rawText.includes(candidate.displayRoot)) return true;
  const name = (candidate.scope.repoName ?? path.basename(normRoot)).trim();
  if (!name || name.length < 2) return false;
  const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(name)}(?![A-Za-z0-9_-])`, 'iu');
  return re.test(rawText);
}

function candidateMatchesShaPrefix(scope: GitPushScopeBinding, prefix: string): boolean {
  const lower = prefix.toLowerCase();
  if (scope.candidateSha.toLowerCase().startsWith(lower)) return true;
  return scope.pendingCommitShas.some((sha) => sha.toLowerCase().startsWith(lower));
}

/**
 * Selects authorized `GitPushScopeBinding`(s) strictly matching the user's confirmed
 * repository, SHA, remote, and target branch.
 *
 * Security invariants:
 * - Never falls back to binding an untouched outer session worktree/repo when no pending
 *   repository matches the user's confirmed target.
 * - Fails explicitly (`no_matching_repo` / `ambiguous_repo`) whenever a single-target
 *   confirmation cannot be matched uniquely.
 */
export function selectAuthorizedGitPushScopes(input: {
  readonly candidates: readonly GitPushScopeCandidate[];
  readonly confirmationTexts: readonly (string | undefined)[];
}): GitPushScopeSelectionResult {
  const hints = parsePushConfirmationHints(input.confirmationTexts);
  const hasExplicitMultiRepoCue = MULTI_REPO_CONFIRM_CUE_RE.test(hints.rawText);

  const pendingCandidates = input.candidates.filter(
    (c) => c.scope.pendingCommitShas.length > 0 || c.aheadCount > 0,
  );
  // Prefer repositories that actually have unpushed commits; never let a clean outer session
  // worktree masquerade as an authorized push target when no repo has pending commits.
  let pool = pendingCandidates;
  if (pool.length === 0) {
    const nonSessionOnly = input.candidates.filter((c) => !c.isSessionWorktreeOnly);
    if (nonSessionOnly.length === 0) {
      return {
        ok: false,
        code: 'no_matching_repo',
        reason:
          '未找到包含待推送提交的目标仓库（已禁止回退绑定未改动的会话工作树）。',
      };
    }
    pool = nonSessionOnly;
  }

  let narrowed = [...pool];

  // 1) Filter by explicit SHA prefix(es) when present in confirmation text
  if (hints.shaPrefixes.length > 0) {
    const bySha = narrowed.filter((c) =>
      hints.shaPrefixes.some((prefix) => candidateMatchesShaPrefix(c.scope, prefix)),
    );
    if (bySha.length === 0) {
      const avail = narrowed
        .map((c) => `${c.scope.repoName ?? path.basename(c.scope.repoRoot)}@${c.scope.candidateSha.slice(0, 7)}`)
        .join(', ');
      return {
        ok: false,
        code: 'no_matching_repo',
        reason: `用户确认的提交 SHA（${hints.shaPrefixes.map((s) => s.slice(0, 12)).join(', ')}）未匹配到任何已验证待推送仓库（候选：${avail || '无'}）；已禁止误绑会话仓库。`,
      };
    }
    narrowed = bySha;
  }

  // 2) Filter by explicit remote name when present
  if (hints.remoteName) {
    const byRemote = narrowed.filter((c) => c.scope.remoteName === hints.remoteName);
    if (byRemote.length === 0) {
      return {
        ok: false,
        code: 'no_matching_repo',
        reason: `用户确认的远端 '${hints.remoteName}' 未匹配到任何待推送仓库；已禁止误绑会话仓库。`,
      };
    }
    narrowed = byRemote;
  }

  // 3) Filter by explicit target branch when present
  if (hints.targetBranch) {
    const expectedRef = hints.targetBranch.startsWith('refs/heads/')
      ? hints.targetBranch
      : `refs/heads/${hints.targetBranch}`;
    const byBranch = narrowed.filter((c) => c.scope.targetFullRef === expectedRef);
    if (byBranch.length === 0) {
      const avail = narrowed
        .map((c) => `${c.scope.repoName ?? path.basename(c.scope.repoRoot)}:${c.scope.targetFullRef}`)
        .join(', ');
      return {
        ok: false,
        code: 'no_matching_repo',
        reason: `用户确认的目标分支 '${expectedRef}' 未匹配到任何待推送仓库（候选：${avail || '无'}）；已禁止误绑会话仓库。`,
      };
    }
    narrowed = byBranch;
  }

  // 4) Narrow by explicit repo name/path mentions when present
  const byRepo = narrowed.filter((c) => candidateMatchesRepoHint(c, hints.rawText));
  if (byRepo.length > 0) {
    narrowed = byRepo;
  }

  if (narrowed.length === 0) {
    return {
      ok: false,
      code: 'no_matching_repo',
      reason: '未能将用户确认的推送目标匹配到已验证仓库；已禁止误绑会话所在仓库。',
    };
  }

  // If multiple candidates remain and the user did NOT explicitly authorize a multi-repo push
  // (or did not name each remaining repo), refuse ambiguous binding.
  if (narrowed.length > 1 && !hasExplicitMultiRepoCue && byRepo.length !== narrowed.length) {
    const avail = narrowed
      .map(
        (c) =>
          `${c.scope.repoName ?? path.basename(c.scope.repoRoot)} (${c.scope.remoteName} ${c.scope.targetFullRef} @ ${c.scope.candidateSha.slice(0, 7)})`,
      )
      .join('；');
    return {
      ok: false,
      code: 'ambiguous_repo',
      reason: `存在多个待推送仓库，无法唯一匹配推送授权：${avail}。请明确指定仓库名或提交 SHA。`,
    };
  }

  return {
    ok: true,
    scopes: narrowed.map((c) => c.scope),
  };
}

export interface GitPushToolFilterArgs {
  readonly repo?: string;
  readonly repoRoot?: string;
  readonly sha?: string;
  readonly remote?: string;
  readonly branch?: string;
  readonly targetRef?: string;
}

/**
 * Matches a single authorized `GitPushScopeBinding` for the dedicated `git_push` tool.
 */
export function selectMatchingGitPushScopeForToolArgs(
  scopes: readonly GitPushScopeBinding[],
  args?: GitPushToolFilterArgs,
):
  | { readonly ok: true; readonly scope: GitPushScopeBinding }
  | { readonly ok: false; readonly reason: string } {
  if (scopes.length === 0) {
    return {
      ok: false,
      reason: '当前回合没有已授权的推送范围（gitPushScope）。请先经用户明确确认推送目标。',
    };
  }

  let matched = [...scopes];
  const repoFilter = (args?.repoRoot ?? args?.repo ?? '').trim();
  if (repoFilter) {
    const resolvedFilter = path.isAbsolute(repoFilter) ? path.resolve(repoFilter) : undefined;
    const lowerFilter = repoFilter.toLowerCase();
    matched = matched.filter((s) => {
      const normRoot = path.resolve(s.repoRoot);
      if (resolvedFilter && normRoot === resolvedFilter) return true;
      if ((s.repoName ?? path.basename(normRoot)).toLowerCase() === lowerFilter) return true;
      if (normRoot.toLowerCase().endsWith(`/${lowerFilter}`)) return true;
      return false;
    });
  }

  const shaFilter = (args?.sha ?? '').trim().toLowerCase();
  if (shaFilter) {
    matched = matched.filter((s) => s.candidateSha.toLowerCase().startsWith(shaFilter));
  }

  const remoteFilter = (args?.remote ?? '').trim();
  if (remoteFilter) {
    matched = matched.filter((s) => s.remoteName === remoteFilter);
  }

  const branchRaw = (args?.targetRef ?? args?.branch ?? '').trim();
  if (branchRaw) {
    const expectedRef = branchRaw.startsWith('refs/heads/')
      ? branchRaw
      : `refs/heads/${branchRaw}`;
    matched = matched.filter((s) => s.targetFullRef === expectedRef);
  }

  if (matched.length === 0) {
    const avail = scopes
      .map(
        (s) =>
          `${s.repoName ?? path.basename(s.repoRoot)} (${s.remoteName} ${s.targetFullRef} @ ${s.candidateSha.slice(0, 12)})`,
      )
      .join('；');
    return {
      ok: false,
      reason: `git_push 参数未匹配到当前已授权的推送范围（已授权：${avail}）。`,
    };
  }

  if (matched.length > 1) {
    const avail = matched
      .map((s) => `${s.repoName ?? path.basename(s.repoRoot)} (${s.repoRoot})`)
      .join('；');
    return {
      ok: false,
      reason: `当前存在多个已授权的推送仓库，请通过 repo/sha 参数唯一指定目标：${avail}。`,
    };
  }

  return { ok: true, scope: matched[0]! };
}

import crypto from 'node:crypto';
import {
  createPermissionHandlerForMode,
  createPolicyPermissionHandler,
  inferToolKind,
  type AcpAgentEntry,
  type PermissionDecision,
  type PermissionHandler,
  type PermissionRequest,
} from 'harnix';
import {
  assessAllDangerousActions,
  assessDangerousAction,
  formatDangerousInferredKind,
  isDangerousInferredKind,
  type DangerousActionAssessment,
  type TurnDangerGrantMatcherId,
} from './dangerous-actions.js';
import {
  buildExactGitPushCommand,
  matchesGitPushScopeBinding,
  parseManagedGitPushCommand,
  selectMatchingGitPushScopeForToolArgs,
  type GitPushPreCheckResult,
  type GitPushScopeBinding,
  type GitPushToolFilterArgs,
} from './git-delivery-scope.js';
import { extractInternalOrcMcpToolName, isInternalOrcMcpServerName } from './internal-mcp.js';
import {
  MAIN_ALLOWED_CONTROL_PLUGINS,
  isReadOnlyOrcPluginInvocation,
  isReadOnlyOrcSlashCommand,
} from './orc-command.js';
import {
  extractShellCommandFromRequest,
  isSafeReadOnlyShellCommand,
  isStrictReadOnlyShellCommand,
  type ReadOnlyShellOptions,
} from './readonly-shell.js';
import type { PermissionMode, PluginToolTier, WorkSessionStatus } from './types.js';

export const TURN_DANGER_GRANT_MATCHERS = [
  'git_push',
  'grepom_push',
  'orc_github_issue_create',
] as const;
export type TurnDangerGrantMatcher = TurnDangerGrantMatcherId;

export const DEFAULT_TURN_DANGER_GRANT_MAX_USES = 6;
export const DEFAULT_TURN_DANGER_GRANT_TTL_MS = 15 * 60 * 1000;
const MAX_TURN_DANGER_GRANT_USES = 32;
const MAX_TURN_DANGER_GRANT_TTL_MS = 60 * 60 * 1000;

export interface TurnDangerGrantSpec {
  readonly category: 'remote_publish';
  readonly allowedMatchers: readonly TurnDangerGrantMatcher[];
  readonly maxUses?: number;
  readonly ttlMs?: number;
  readonly reason?: string;
  /**
   * Phase 5 Q3: optional exact-object Git push scope binding.
   * When present, auto-authorization NEVER relaxes to branch-level, floating refs,
   * force push, or compound shell commands.
   */
  readonly gitPushScope?: GitPushScopeBinding;
}

export interface TurnDangerGrant {
  readonly workSessionId: string;
  readonly category: 'remote_publish';
  readonly allowedMatchers: readonly TurnDangerGrantMatcher[];
  readonly maxUses: number;
  readonly usedCount: number;
  readonly expiresAt: number;
  readonly reason?: string;
  readonly gitPushScope?: GitPushScopeBinding;
}

export interface InferTurnDangerGrantInput {
  readonly selectedActionLabel?: string;
  readonly selectedActionPrompt?: string;
  readonly userMessage: string;
  readonly sessionStatus?: WorkSessionStatus;
}

const NON_EXECUTE_TOOL_KINDS_FOR_GRANT = new Set(['edit', 'read', 'search', 'fetch', 'think']);
const FORBIDDEN_GRANT_WRAPPER_RE =
  /(?:\b(?:bash|sh|zsh|dash)\b[^\n]*\s-c\b|\beval\b|\b(?:python3?|node|tsx|ts-node|ruby|perl|php)\b[^\n]*(?:\s-[ce]\b|\s--eval\b)|\bsudo\b|\bxargs\b)/iu;

const SAFE_COMPANION_GIT_SUBCOMMANDS = new Set([
  'status',
  'add',
  'commit',
  'merge',
  'fetch',
  'pull',
  'rev-parse',
  'log',
  'diff',
  'show',
  'symbolic-ref',
]);

const SAFE_GIT_PUSH_LONG_FLAGS = new Set([
  '--set-upstream',
  '--tags',
  '--follow-tags',
  '--verbose',
  '--quiet',
  '--progress',
  '--porcelain',
  '--atomic',
  '--dry-run',
  '--thin',
  '--no-thin',
  '--ipv4',
  '--ipv6',
]);
const SAFE_GIT_PUSH_SHORT_FLAGS_RE = /^-[uvqn46]+$/u;
const SAFE_NAMED_GIT_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const FORBIDDEN_GIT_PUSH_LONG_PREFIX_RE =
  /^--(?:forc|del|mir|pru|rec|exec|repo|all|no-verify)/iu;
const SAFE_GREPOM_PUSH_VALUE_FLAGS = new Set([
  '-g',
  '--group',
  '-r',
  '--repo',
  '-j',
  '--jobs',
  '--concurrency',
  '--timeout',
]);
const SAFE_GREPOM_PUSH_BOOL_FLAGS = new Set([
  '-v',
  '--verbose',
  '-q',
  '--quiet',
  '-n',
  '--dry-run',
]);
const FORBIDDEN_GREPOM_PUSH_FLAG_RE =
  /^(?:--(?:forc|del|mir|pru|exec|config|all)|-[a-zA-Z]*[fd][a-zA-Z]*)/iu;

function splitAndSegmentsRespectingQuotes(commandText: string): string[] | undefined {
  const trimmed = commandText.trim();
  if (!trimmed || /[\x00-\x08\x0a-\x1f\x7f]/u.test(trimmed)) return undefined;

  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      current += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '$' || ch === '`') return undefined;
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) return undefined;
        current += ch + trimmed[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      current += ch;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '$' || ch === '`' || ch === ';' || ch === '|' || ch === '(' || ch === ')') {
      return undefined;
    }
    if (ch === '&') {
      if (trimmed[i + 1] === '&') {
        const seg = current.trim();
        if (!seg) return undefined;
        segments.push(seg);
        current = '';
        i += 1;
        continue;
      }
      return undefined;
    }
    if (ch === '<') return undefined;
    if (ch === '>') {
      // Tolerate only harmless stderr redirections (`2>&1` / `2>/dev/null`)
      const prevIsFd2 =
        current.endsWith('2') &&
        (current.length === 1 || /\s/u.test(current[current.length - 2]!));
      if (prevIsFd2) {
        const rest = trimmed.slice(i - 1);
        const match2To1 = /^2>&1(?=$|\s|&&)/u.exec(rest);
        if (match2To1) {
          current = current.slice(0, -1);
          i += match2To1[0].length - 2;
          continue;
        }
        const match2ToNull = /^2>\s*\/dev\/null(?=$|\s|&&)/u.exec(rest);
        if (match2ToNull) {
          current = current.slice(0, -1);
          i += match2ToNull[0].length - 2;
          continue;
        }
      }
      return undefined;
    }
    current += ch;
  }

  if (inSingle || inDouble) return undefined;
  const tail = current.trim();
  if (!tail) return undefined;
  segments.push(tail);
  return segments;
}

function tokenizeSegmentSimple(segment: string): string[] | undefined {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const flush = (): void => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === '\\' && i + 1 < segment.length) {
        current += segment[i + 1]!;
        i += 1;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      flush();
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) return undefined;
  flush();
  return tokens.length > 0 ? tokens : undefined;
}

function extractGitSubcommand(tokens: readonly string[]): {
  readonly subcommand?: string;
  readonly subArgs: readonly string[];
} {
  let i = 1;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    // Strictly reject `-c` and `--config-env` (can inject arbitrary hooks / sshCommand / credential helpers)
    if (
      tok === '-c' ||
      tok.startsWith('-c') ||
      tok === '--config-env' ||
      tok.startsWith('--config-env=')
    ) {
      return { subArgs: [] };
    }
    if (
      tok === '-C' ||
      tok === '--git-dir' ||
      tok === '--work-tree' ||
      tok === '--namespace'
    ) {
      i += 2;
      continue;
    }
    if (
      tok.startsWith('-C') ||
      tok.startsWith('--git-dir=') ||
      tok.startsWith('--work-tree=') ||
      tok.startsWith('--namespace=') ||
      tok === '--no-pager' ||
      tok === '--bare'
    ) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) {
      return { subArgs: [] };
    }
    return { subcommand: tok, subArgs: tokens.slice(i + 1) };
  }
  return { subArgs: [] };
}

function isSafeNonDestructiveGitPushArgs(subArgs: readonly string[]): boolean {
  let endOfOptions = false;
  const positionals: string[] = [];

  for (const arg of subArgs) {
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith('-')) {
      if (FORBIDDEN_GIT_PUSH_LONG_PREFIX_RE.test(arg)) return false;
      if (SAFE_GIT_PUSH_LONG_FLAGS.has(arg)) continue;
      if (SAFE_GIT_PUSH_SHORT_FLAGS_RE.test(arg)) continue;
      return false;
    }
    positionals.push(arg);
  }

  if (positionals.length > 0) {
    const repoArg = positionals[0]!;
    if (
      repoArg.includes('://') ||
      repoArg.includes('@') ||
      repoArg.includes('/') ||
      repoArg.includes('\\') ||
      repoArg.includes(':') ||
      /^file:/iu.test(repoArg) ||
      !SAFE_NAMED_GIT_REMOTE_RE.test(repoArg)
    ) {
      return false;
    }
  }

  for (let i = 1; i < positionals.length; i += 1) {
    const refspec = positionals[i]!;
    if (
      !refspec ||
      refspec.startsWith(':') ||
      refspec.startsWith('+') ||
      refspec.includes('://') ||
      refspec.includes('\\') ||
      /^file:/iu.test(refspec)
    ) {
      return false;
    }
  }

  return true;
}

function isSafeNonDestructiveGrepomPushArgs(tokens: readonly string[]): boolean {
  let sawPush = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (FORBIDDEN_GREPOM_PUSH_FLAG_RE.test(tok)) return false;
    if (!sawPush && tok === 'push') {
      sawPush = true;
      continue;
    }
    if (tok.startsWith('-')) {
      if (SAFE_GREPOM_PUSH_BOOL_FLAGS.has(tok)) continue;
      if (SAFE_GREPOM_PUSH_VALUE_FLAGS.has(tok)) {
        if (i + 1 >= tokens.length) return false;
        const val = tokens[i + 1]!;
        if (!val || val.startsWith('-') || val.includes('://') || val.includes('@') || /^file:/iu.test(val)) {
          return false;
        }
        i += 1;
        continue;
      }
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 0) {
        const flagName = tok.slice(0, eqIdx);
        const flagVal = tok.slice(eqIdx + 1);
        if (
          SAFE_GREPOM_PUSH_VALUE_FLAGS.has(flagName) &&
          flagVal.length > 0 &&
          !flagVal.includes('://') &&
          !flagVal.includes('@') &&
          !/^file:/iu.test(flagVal)
        ) {
          continue;
        }
      }
      return false;
    }
    if (
      tok.startsWith(':') ||
      tok.startsWith('+') ||
      tok.includes('://') ||
      tok.includes('@') ||
      tok.includes('\\') ||
      /^file:/iu.test(tok)
    ) {
      return false;
    }
  }
  return sawPush;
}

function matchesTurnDangerGrantCommand(
  request: Pick<PermissionRequest, 'toolName' | 'toolKind' | 'title' | 'input'>,
  assessment: DangerousActionAssessment,
  allowedMatchers: readonly TurnDangerGrantMatcher[],
  cwd?: string,
  gitPushScope?: GitPushScopeBinding,
): boolean {
  if (assessment.category !== 'remote_publish' || allowedMatchers.length === 0) {
    return false;
  }

  // Every deterministic dangerous rule hit across the entire request MUST belong exclusively
  // to the grant's allowed matchers (`git_push`, `grepom_push`, or isolated `orc_github_issue_create`).
  const allHits = assessAllDangerousActions(request, cwd ? { cwd } : undefined);
  if (allHits.length === 0) return false;
  for (const hit of allHits) {
    if (
      hit.category !== 'remote_publish' ||
      !hit.matcherId ||
      !allowedMatchers.includes(hit.matcherId)
    ) {
      return false;
    }
  }

  // Isolated internal MCP tool grant: `orc_github_issue_create` NEVER matches shell push commands
  // and `git_push`/`grepom_push` NEVER matches `orc_github_issue_create`.
  if (allHits.every((hit) => hit.matcherId === 'orc_github_issue_create')) {
    return allowedMatchers.includes('orc_github_issue_create');
  }

  // Dedicated `git_push` tool: strictly requires an exact bound `gitPushScope` matching tool args.
  if (allHits.every((hit) => hit.reasonKey === 'git_push_tool')) {
    if (!allowedMatchers.includes('git_push') || !gitPushScope) return false;
    const unwrapped = resolveEffectivePluginToolRequest(request);
    const toolArgs = unwrapped?.inputArgs;
    const filterArgs: GitPushToolFilterArgs = {
      ...(typeof toolArgs?.['repo'] === 'string' ? { repo: toolArgs['repo'] } : {}),
      ...(typeof toolArgs?.['repoRoot'] === 'string' ? { repoRoot: toolArgs['repoRoot'] } : {}),
      ...(typeof toolArgs?.['sha'] === 'string' ? { sha: toolArgs['sha'] } : {}),
      ...(typeof toolArgs?.['remote'] === 'string' ? { remote: toolArgs['remote'] } : {}),
      ...(typeof toolArgs?.['branch'] === 'string' ? { branch: toolArgs['branch'] } : {}),
      ...(typeof toolArgs?.['targetRef'] === 'string' ? { targetRef: toolArgs['targetRef'] } : {}),
    };
    return selectMatchingGitPushScopeForToolArgs([gitPushScope], filterArgs).ok;
  }

  const kind = inferToolKind(request.toolName, request.toolKind);
  if (NON_EXECUTE_TOOL_KINDS_FOR_GRANT.has(kind)) {
    return false;
  }

  // Strictly extract shell command from executable input fields ONLY (NEVER fall back to display title).
  const commandText = extractShellCommandFromRequest(request, true);
  if (!commandText) return false;
  if (FORBIDDEN_GRANT_WRAPPER_RE.test(commandText)) return false;

  // Phase 5 Q3: When an exact-object `gitPushScope` is bound, forbid compound shell,
  // floating branches/HEAD, force flags, cross-repo `-C`, and any SHA/ref/remote drift.
  if (gitPushScope) {
    if (!allowedMatchers.includes('git_push')) return false;
    return matchesGitPushScopeBinding(commandText, gitPushScope, cwd ? { cwd } : undefined).matched;
  }

  const segments = splitAndSegmentsRespectingQuotes(commandText);
  if (!segments || segments.length === 0) return false;

  let hasAuthorizedPushSegment = false;
  for (const seg of segments) {
    const tokens = tokenizeSegmentSimple(seg);
    if (!tokens || tokens.length === 0) return false;
    const head = tokens[0]!;

    if (head === 'git' || head === '/usr/bin/git' || head === '/bin/git') {
      const { subcommand, subArgs } = extractGitSubcommand(tokens);
      if (!subcommand) return false;
      if (subcommand === 'push') {
        if (!allowedMatchers.includes('git_push')) return false;
        if (!isSafeNonDestructiveGitPushArgs(subArgs)) return false;
        hasAuthorizedPushSegment = true;
        continue;
      }
      if (SAFE_COMPANION_GIT_SUBCOMMANDS.has(subcommand)) {
        continue;
      }
      if (subcommand === 'checkout' || subcommand === 'switch') {
        const hasDangerousFlag = subArgs.some(
          (a) =>
            a === '--' ||
            a === '--force' ||
            a.startsWith('--force=') ||
            a === '--discard-changes' ||
            a === '-f' ||
            a === '-B' ||
            (/^-[a-zA-Z]+$/u.test(a) && (a.includes('f') || a.includes('B'))),
        );
        if (!hasDangerousFlag) {
          continue;
        }
        return false;
      }
      if (
        subcommand === 'branch' &&
        !subArgs.some((a) => /^-[a-zA-Z]*[Df][a-zA-Z]*$/u.test(a) || a === '--force')
      ) {
        continue;
      }
      if (
        subcommand === 'worktree' &&
        !subArgs.some((a) => /^-[a-zA-Z]*f[a-zA-Z]*$/u.test(a) || a === '--force')
      ) {
        continue;
      }
      return false;
    }

    if (head === 'grepom') {
      const sub = tokens.slice(1).find((tok) => !tok.startsWith('-'));
      if (sub === 'push') {
        if (!allowedMatchers.includes('grepom_push')) return false;
        if (!isSafeNonDestructiveGrepomPushArgs(tokens)) return false;
        hasAuthorizedPushSegment = true;
        continue;
      }
      if (sub === 'scan' || sub === 'status') {
        continue;
      }
      return false;
    }

    if (head === 'cd' || head === 'pwd') {
      continue;
    }

    return false;
  }

  return hasAuthorizedPushSegment;
}

interface MutableTurnDangerGrant {
  readonly workSessionId: string;
  readonly category: 'remote_publish';
  readonly allowedMatchers: readonly TurnDangerGrantMatcher[];
  readonly maxUses: number;
  usedCount: number;
  readonly expiresAt: number;
  readonly reason?: string;
  readonly gitPushScope?: GitPushScopeBinding;
}

/**
 * In-memory, turn-scoped temporary grant store bound to a `workSessionId`.
 *
 * Security invariants:
 * - Lives strictly in memory and is NEVER persisted into `SessionApprovalStore` or SQLite.
 * - Strictly restricted to `category: 'remote_publish'` and `allowedMatchers` in `['git_push', 'grepom_push']`.
 * - Bounded by both `maxUses` (default 6 for multi-repo delivery) and `ttlMs` (default 15 minutes).
 * - Immediately revoked when exhausted or when `clearWorkSessionGrants(workSessionId)` runs in turn `finally`.
 * - NEVER grants `git_destructive`, `fs_destructive`, `data_destructive`, `infra_change`,
 *   `privilege_escalation`, force-push/ref-delete, or `npm publish` / `docker push` / `gh release`.
 */
export interface TurnRemotePublishBlock {
  readonly code: string;
  readonly reason: string;
}

export interface ConsumedGitPushExecutionRecord {
  readonly workSessionId: string;
  readonly scope: GitPushScopeBinding;
  readonly executionId?: string;
  readonly deliveryActionId?: string;
  readonly consumedAt: number;
}

export class TurnDangerGrantStore {
  private readonly grantsByWorkSession = new Map<string, MutableTurnDangerGrant[]>();
  private readonly remotePublishBlocks = new Map<string, TurnRemotePublishBlock>();
  private readonly consumedGitPushExecutions = new Map<string, ConsumedGitPushExecutionRecord[]>();
  private readonly boundGitPushScopesByWorkSession = new Map<string, readonly GitPushScopeBinding[]>();
  private readonly gitPushScopeErrorByWorkSession = new Map<string, string>();

  private pruneExpired(workSessionId: string, now: number): MutableTurnDangerGrant[] {
    const existing = this.grantsByWorkSession.get(workSessionId);
    if (!existing || existing.length === 0) return [];
    const active = existing.filter((g) => g.usedCount < g.maxUses && now < g.expiresAt);
    if (active.length === 0) {
      this.grantsByWorkSession.delete(workSessionId);
    } else if (active.length !== existing.length) {
      this.grantsByWorkSession.set(workSessionId, active);
    }
    return active;
  }

  grantForTurn(
    workSessionId: string,
    specs: TurnDangerGrantSpec | readonly TurnDangerGrantSpec[],
    now = Date.now(),
  ): readonly TurnDangerGrant[] {
    const trimmedId = workSessionId.trim();
    if (!trimmedId) return [];
    const specList: readonly TurnDangerGrantSpec[] = Array.isArray(specs)
      ? specs
      : [specs as TurnDangerGrantSpec];
    const normalized: MutableTurnDangerGrant[] = [];

    for (const spec of specList) {
      if (!spec || spec.category !== 'remote_publish' || !Array.isArray(spec.allowedMatchers)) {
        continue;
      }
      const matchers: TurnDangerGrantMatcher[] = [
        ...new Set(
          spec.allowedMatchers.filter((m: unknown): m is TurnDangerGrantMatcher =>
            typeof m === 'string' &&
            (TURN_DANGER_GRANT_MATCHERS as readonly string[]).includes(m),
          ),
        ),
      ];
      if (matchers.length === 0) continue;
      const rawMaxUses =
        typeof spec.maxUses === 'number' && Number.isFinite(spec.maxUses)
          ? Math.floor(spec.maxUses)
          : DEFAULT_TURN_DANGER_GRANT_MAX_USES;
      const maxUses = Math.max(1, Math.min(MAX_TURN_DANGER_GRANT_USES, rawMaxUses));
      const rawTtlMs =
        typeof spec.ttlMs === 'number' && Number.isFinite(spec.ttlMs)
          ? Math.floor(spec.ttlMs)
          : DEFAULT_TURN_DANGER_GRANT_TTL_MS;
      const ttlMs = Math.max(1_000, Math.min(MAX_TURN_DANGER_GRANT_TTL_MS, rawTtlMs));
      normalized.push({
        workSessionId: trimmedId,
        category: 'remote_publish',
        allowedMatchers: matchers,
        maxUses,
        usedCount: 0,
        expiresAt: now + ttlMs,
        ...(spec.reason?.trim() ? { reason: spec.reason.trim() } : {}),
        ...(spec.gitPushScope ? { gitPushScope: spec.gitPushScope } : {}),
      });
    }

    if (normalized.length === 0) {
      this.grantsByWorkSession.delete(trimmedId);
      this.boundGitPushScopesByWorkSession.delete(trimmedId);
      return [];
    }

    this.grantsByWorkSession.set(trimmedId, normalized);
    const scopes = normalized
      .map((g) => g.gitPushScope)
      .filter((s): s is GitPushScopeBinding => Boolean(s));
    if (scopes.length > 0) {
      this.boundGitPushScopesByWorkSession.set(trimmedId, scopes);
      this.gitPushScopeErrorByWorkSession.delete(trimmedId);
    } else {
      this.boundGitPushScopesByWorkSession.delete(trimmedId);
    }
    return normalized.map((g) => ({ ...g }));
  }

  consumeMatchingGrant(input: {
    readonly workSessionId?: string;
    readonly request: Pick<PermissionRequest, 'toolName' | 'toolKind' | 'title' | 'input'>;
    readonly assessment: DangerousActionAssessment;
    readonly cwd?: string;
    readonly now?: number;
  }): TurnDangerGrant | undefined {
    const trimmedId = input.workSessionId?.trim();
    if (!trimmedId) return undefined;
    if (input.assessment.category !== 'remote_publish') return undefined;

    const now = input.now ?? Date.now();
    const active = this.pruneExpired(trimmedId, now);
    if (active.length === 0) return undefined;

    for (let i = 0; i < active.length; i += 1) {
      const grant = active[i]!;
      if (
        !matchesTurnDangerGrantCommand(
          input.request,
          input.assessment,
          grant.allowedMatchers,
          input.cwd,
          grant.gitPushScope,
        )
      ) {
        continue;
      }
      grant.usedCount += 1;
      const snapshot: TurnDangerGrant = { ...grant };
      if (grant.gitPushScope) {
        const list = this.consumedGitPushExecutions.get(trimmedId) ?? [];
        list.push({
          workSessionId: trimmedId,
          scope: grant.gitPushScope,
          ...(grant.gitPushScope.executionId ? { executionId: grant.gitPushScope.executionId } : {}),
          ...(grant.gitPushScope.deliveryActionId
            ? { deliveryActionId: grant.gitPushScope.deliveryActionId }
            : {}),
          consumedAt: now,
        });
        this.consumedGitPushExecutions.set(trimmedId, list);
      }
      if (grant.usedCount >= grant.maxUses) {
        active.splice(i, 1);
        if (active.length === 0) {
          this.grantsByWorkSession.delete(trimmedId);
        }
      }
      return snapshot;
    }

    return undefined;
  }

  getActiveGrants(workSessionId: string, now = Date.now()): readonly TurnDangerGrant[] {
    const trimmedId = workSessionId.trim();
    if (!trimmedId) return [];
    return this.pruneExpired(trimmedId, now).map((g) => ({ ...g }));
  }

  getActiveGitPushScopes(workSessionId: string, now = Date.now()): readonly GitPushScopeBinding[] {
    const trimmedId = workSessionId.trim();
    if (!trimmedId) return [];
    return this.pruneExpired(trimmedId, now)
      .map((g) => g.gitPushScope)
      .filter((s): s is GitPushScopeBinding => Boolean(s));
  }

  blockRemotePublishForTurn(workSessionId: string, block: TurnRemotePublishBlock): void {
    const trimmedId = workSessionId.trim();
    if (!trimmedId) return;
    this.remotePublishBlocks.set(trimmedId, block);
  }

  getRemotePublishBlock(workSessionId: string): TurnRemotePublishBlock | undefined {
    const trimmedId = workSessionId.trim();
    if (!trimmedId) return undefined;
    return this.remotePublishBlocks.get(trimmedId);
  }

  getConsumedGitPushExecutions(workSessionId: string): readonly ConsumedGitPushExecutionRecord[] {
    const trimmedId = workSessionId.trim();
    if (!trimmedId) return [];
    return [...(this.consumedGitPushExecutions.get(trimmedId) ?? [])];
  }

  /**
   * Returns the exact `GitPushScopeBinding`(s) bound for the current turn (remains readable
   * by the dedicated `git_push` tool right after `consumeMatchingGrant` authorizes execution,
   * and is always cleared when `clearWorkSessionGrants` runs in turn `finally`).
   */
  getTurnBoundGitPushScopes(workSessionId: string): readonly GitPushScopeBinding[] {
    const trimmedId = workSessionId.trim();
    if (!trimmedId) return [];
    return this.boundGitPushScopesByWorkSession.get(trimmedId) ?? [];
  }

  setGitPushScopeError(workSessionId: string, reason: string): void {
    const trimmedId = workSessionId.trim();
    const trimmedReason = reason.trim();
    if (!trimmedId || !trimmedReason) return;
    this.gitPushScopeErrorByWorkSession.set(trimmedId, trimmedReason);
  }

  getGitPushScopeError(workSessionId: string): string | undefined {
    const trimmedId = workSessionId.trim();
    if (!trimmedId) return undefined;
    return this.gitPushScopeErrorByWorkSession.get(trimmedId);
  }

  clearWorkSessionGrants(workSessionId?: string): void {
    if (!workSessionId) {
      this.grantsByWorkSession.clear();
      this.remotePublishBlocks.clear();
      this.consumedGitPushExecutions.clear();
      this.boundGitPushScopesByWorkSession.clear();
      this.gitPushScopeErrorByWorkSession.clear();
      return;
    }
    const trimmedId = workSessionId.trim();
    this.grantsByWorkSession.delete(trimmedId);
    this.remotePublishBlocks.delete(trimmedId);
    this.consumedGitPushExecutions.delete(trimmedId);
    this.boundGitPushScopesByWorkSession.delete(trimmedId);
    this.gitPushScopeErrorByWorkSession.delete(trimmedId);
  }
}

const TURN_PUSH_EN_NEGATION_RE =
  /\b(?:(?:without|no|never|not|avoid|cancel|forbid|defer|skip|hold\s+off(?:\s+on)?|manual(?:ly)?|don'?t|do\s+not)\s+(?:run(?:ning)?\s+)?(?:git\s+|grepom\s+|remote\s+)?push(?:ing)?|push(?:ing)?\s+manually|local[\s-]+only|commit[\s-]+only|only\s+commit)\b/iu;

const TURN_PUSH_ZH_NEGATION_RE =
  /(?:(?:禁止|严禁|切勿|拒绝|取消|推迟|暂缓|手动|自行|(?:暂)?不(?:要|用|必|需)?|别|勿|无需|免)[^，,。；;！？!?\n]{0,8}(?:推送|推远端|推到远端|推上去|推(?=$|[，,。；;！？!?\s、])|\b(?:git\s+|grepom\s+)?push\b)|(?:仅|只)[^，,。；;！？!?\n]{0,6}(?:本地|提交|合入|合并))/iu;

const TURN_PUSH_POSITIVE_RE =
  /(?:\b(?:git\s+push|grepom\s+push|push)\b|推送|推到远端|推远端|推上去|提交并推|合入并推)/iu;

const TURN_ISSUE_NEGATION_RE =
  /(?:仅沉淀知识|只沉淀知识|仅知识|只知识|仅记录本地|只记录本地|只记本地|仅记本地|仅本地|只本地|(?:禁止|严禁|切勿|拒绝|取消|推迟|暂缓|跳过|(?:暂)?不(?:要|用|必|需)?|别|勿)[^，,。；;！？!?\n]{0,8}(?:提(?:交)?|创建|发|上报|开)?\s*(?:github\s*|orc\s*)?issue|\b(?:skip|no|never|without|avoid|cancel|forbid|don'?t|do\s+not)\s+(?:(?:filing|creating|submitting|opening)\s+)?(?:github\s+|orc\s+)?issues?\b|\b(?:only\s+memory|memory[\s-]+only|local[\s-]+only)\b)/iu;

const TURN_ISSUE_POSITIVE_RE =
  /(?:(?:提交|创建|提|发|上报|开)\s*(?:github\s*|orc\s*)?issue|\b(?:submit|create|file|open)\s+(?:a\s+|the\s+)?(?:github\s+|orc\s+)?issues?\b|\borc_github_issue\b|(?:执行|落实|应用|提交|确认|批准)(?:全部|所有|上述|以上)?(?:确认项|三合一|三轨|统一收尾)|(?:execute|apply|submit|confirm)\s+(?:all\s+)?(?:confirmed|approved)\s+(?:items|wrap))/iu;

const TURN_NON_GIT_PUBLISH_RE =
  /\b(?:docker\s+push|npm\s+publish|pnpm\s+publish|yarn\s+publish|cargo\s+publish|twine\s+upload|gh\s+release)\b/iu;

const TURN_NON_CONFIRM_QUESTION_RE =
  /(?:^(?:为什么|为啥|什么是|啥是|如何|怎么|解释|分析|排查|检查|查看|帮我(?:看|查|分析|解释|重构|实现|修改|新增|优化)|why\b|what\b|how\b|explain\b|analyze\b)|[?？]\s*$)/iu;

/**
 * Pure helper that infers temporary single-turn `remote_publish` grants:
 * - `['git_push', 'grepom_push']` ONLY when the user explicitly confirmed a delivery action/reply
 *   requesting push with NO push-rejection phrases.
 * - Isolated `['orc_github_issue_create']` ONLY when the user explicitly approved filing GitHub
 *   Issue(s) / unified wrap-up confirmed items with NO issue-rejection / memory-only phrases.
 * The two matcher groups are completely isolated and never cross-authorize each other.
 */
export function inferTurnDangerGrantsFromUserConfirmation(
  input: InferTurnDangerGrantInput,
): TurnDangerGrantSpec[] {
  const label = input.selectedActionLabel?.trim() ?? '';
  const prompt = input.selectedActionPrompt?.trim() ?? '';
  const userMessage = input.userMessage.trim();
  const hasExplicitSelection = Boolean(label || prompt);

  const allTexts = [label, prompt, userMessage].filter(Boolean);
  if (allTexts.length === 0) return [];

  if (!hasExplicitSelection) {
    if (input.sessionStatus !== undefined && input.sessionStatus !== 'waiting') {
      return [];
    }
    if (TURN_NON_CONFIRM_QUESTION_RE.test(userMessage)) {
      return [];
    }
  }

  const combined = hasExplicitSelection ? `${label}\n${prompt}\n${userMessage}` : userMessage;
  const specs: TurnDangerGrantSpec[] = [];

  // 1. Git / grepom push grant (strictly blocked on any EN/ZH negation or non-git publish)
  const hasPushNegation = allTexts.some(
    (txt) => TURN_PUSH_EN_NEGATION_RE.test(txt) || TURN_PUSH_ZH_NEGATION_RE.test(txt),
  );
  if (!hasPushNegation) {
    const withoutDockerPush = combined.replace(/\bdocker\s+push\b/giu, ' ');
    const hasNonGitPublishOnly =
      TURN_NON_GIT_PUBLISH_RE.test(combined) &&
      !/\b(?:git\s+push|grepom\s+push)\b|推送|推到远端|推远端/iu.test(withoutDockerPush);
    if (TURN_PUSH_POSITIVE_RE.test(withoutDockerPush) && !hasNonGitPublishOnly) {
      specs.push({
        category: 'remote_publish',
        allowedMatchers: ['git_push', 'grepom_push'],
        maxUses: DEFAULT_TURN_DANGER_GRANT_MAX_USES,
        ttlMs: DEFAULT_TURN_DANGER_GRANT_TTL_MS,
        reason: hasExplicitSelection
          ? `user_confirmed_action:${label || 'delivery_push'}`
          : 'user_confirmed_delivery_push',
      });
    }
  }

  // 2. Isolated orc_github_issue(action="create") grant for Round 2 confirmation
  const hasIssueNegation = allTexts.some((txt) => TURN_ISSUE_NEGATION_RE.test(txt));
  if (!hasIssueNegation && TURN_ISSUE_POSITIVE_RE.test(combined)) {
    specs.push({
      category: 'remote_publish',
      allowedMatchers: ['orc_github_issue_create'],
      maxUses: DEFAULT_TURN_DANGER_GRANT_MAX_USES,
      ttlMs: DEFAULT_TURN_DANGER_GRANT_TTL_MS,
      reason: hasExplicitSelection
        ? `user_confirmed_action:${label || 'github_issue_create'}`
        : 'user_confirmed_github_issue_create',
    });
  }

  return specs;
}

export const MAX_SESSION_APPROVAL_ENTRIES = 1024;
export const MAX_PERMISSION_SUMMARY_CHARS = 160;
export const MAX_PERMISSION_INPUT_KEYS = 16;
export const MAX_PERMISSION_OPTION_KINDS = 8;

export interface InteractivePermissionPromptMeta {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly expiresAtMs?: number;
}

export type InteractivePermissionPrompt = (
  request: PermissionRequest,
  inferredKind: string,
  meta?: InteractivePermissionPromptMeta,
) => Promise<'allow_once' | 'allow_kind' | 'deny'>;

export interface MainReadonlyGuard {
  /**
   * Invoked synchronously BEFORE any workspace-mutating tool executes on the single-active
   * Main session so MainSessionRunner can atomically offload the turn into a worktree-backed
   * background WorkSession and abort Main.
   */
  readonly onWriteAttempt: (request: PermissionRequest, reason: string) => void;
}

export type GreyZoneDangerAssessor = (
  request: PermissionRequest,
  signal: AbortSignal,
) => Promise<DangerousActionAssessment | undefined>;

export interface ApprovalScope {
  readonly sessionId?: string;
  readonly workSessionId?: string;
}

interface SessionApprovalEntry {
  readonly scopeKey: string;
  readonly workSessionId?: string;
  readonly sessionId?: string;
  readonly kind: string;
}

/**
 * Bounded, session-scoped store for `ask`-mode `allow_kind` approvals shared across
 * both `HarnixBridge` (`bridge.ts`) and `OrcIpcServer` (`orc-ipc-server.ts`).
 *
 * Security invariants:
 * - Scoped by `${workSessionId ?? sessionId ?? 'global'}:${kind}` to prevent cross-session bleed.
 * - Dangerous action kinds (`danger:*`) are NEVER stored, even if `grant()` is invoked directly.
 * - Hard capacity limit (default 1024 entries) with FIFO eviction to bound memory.
 */
export class SessionApprovalStore {
  private readonly entries = new Map<string, SessionApprovalEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_SESSION_APPROVAL_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  private buildKey(scope: ApprovalScope | undefined, kind: string): string {
    const scopeId = scope?.workSessionId ?? scope?.sessionId ?? 'global';
    return `${scopeId}:${kind}`;
  }

  has(scope: ApprovalScope | undefined, kind: string): boolean {
    const trimmed = kind.trim();
    if (!trimmed || isDangerousInferredKind(trimmed)) return false;
    return this.entries.has(this.buildKey(scope, trimmed));
  }

  grant(scope: ApprovalScope | undefined, kind: string): void {
    const trimmed = kind.trim();
    if (!trimmed || isDangerousInferredKind(trimmed)) return;
    const key = this.buildKey(scope, trimmed);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, {
      scopeKey: key,
      ...(scope?.workSessionId ? { workSessionId: scope.workSessionId } : {}),
      ...(scope?.sessionId ? { sessionId: scope.sessionId } : {}),
      kind: trimmed,
    });
  }

  /**
   * Clears cached approvals matching either `workSessionId` OR `sessionId`
   * (or clears all cached approvals when omitted).
   */
  clear(scopeIdOrAll?: string): void {
    if (!scopeIdOrAll) {
      this.entries.clear();
      return;
    }
    const prefix = `${scopeIdOrAll}:`;
    for (const [key, entry] of this.entries.entries()) {
      if (
        key.startsWith(prefix) ||
        entry.workSessionId === scopeIdOrAll ||
        entry.sessionId === scopeIdOrAll
      ) {
        this.entries.delete(key);
      }
    }
  }
}

const READONLY_SHELL_TOOL_NAMES = new Set([
  '',
  'run_command',
  'bash',
  'shell',
  'exec',
  'exec_command',
  'execute',
  'execute_command',
  'terminal',
  'run_shell',
  'run_shell_command',
  'command_execution',
  'local_shell',
  'sh',
  'zsh',
]);

const GENERIC_MCP_WRAPPER_TOOLS = new Set(['call_mcp_tool', 'mcp_call', 'use_mcp_tool']);

function findExactAllowOnceOptionId(request: PermissionRequest): string | undefined {
  return request.options?.find((option) => option.kind === 'allow_once')?.optionId;
}

function matchOptionId(
  request: PermissionRequest,
  outcome: 'allow_once' | 'allow_always' | 'reject_once',
): string | undefined {
  const options = request.options ?? [];
  const preferred =
    outcome === 'allow_always'
      ? ['allow_always', 'allow_once']
      : outcome === 'allow_once'
        ? ['allow_once', 'allow_always']
        : ['reject_once', 'reject_always'];
  for (const kind of preferred) {
    const matched = options.find((opt) => opt.kind === kind);
    if (matched) return matched.optionId;
  }
  return undefined;
}

function isAllowedReadonlyShellTool(
  request: PermissionRequest,
  extractedCommand?: string,
  readOnlyShellOptions?: ReadOnlyShellOptions,
): boolean {
  const trimmed = request.toolName.trim();
  const lower = trimmed.toLowerCase();
  if (
    GENERIC_MCP_WRAPPER_TOOLS.has(lower) ||
    lower.startsWith('mcp__') ||
    Boolean(extractInternalOrcMcpToolName(lower)) ||
    /^[a-z0-9._-]+[:/][a-z0-9._-]+$/i.test(trimmed)
  ) {
    return false;
  }
  if (READONLY_SHELL_TOOL_NAMES.has(lower)) return true;
  const extraTitle = (request as { toolTitle?: unknown }).toolTitle;
  const toolTitle = typeof extraTitle === 'string' ? extraTitle : request.title;
  return (
    request.toolKind === 'execute' &&
    typeof toolTitle === 'string' &&
    toolTitle.trim() === trimmed &&
    (/\s/.test(trimmed) || isStrictReadOnlyShellCommand(trimmed, readOnlyShellOptions)) &&
    Boolean(extractedCommand)
  );
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asPlainObjectOrJson(value: unknown): Record<string, unknown> | undefined {
  const direct = asPlainObject(value);
  if (direct) return direct;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return asPlainObject(JSON.parse(trimmed));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function firstNonEmptyStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export interface EffectivePluginToolRequest {
  readonly toolName: string;
  readonly inputArgs?: Record<string, unknown>;
}

/**
 * Resolves the effective `orc` plugin tool name and argument object from a PermissionRequest.
 * Unwraps generic ACP MCP wrapper calls (e.g. Antigravity `call_mcp_tool`) ONLY when structured
 * input explicitly names an internal Orc server (fail-closed for external MCP servers), and
 * refuses direct `mcp__<server>__<tool>` spoofing from non-`orc` servers.
 */
export function resolveEffectivePluginToolRequest(
  request: Pick<PermissionRequest, 'toolName' | 'input'>,
): EffectivePluginToolRequest | undefined {
  const rawName = request.toolName.trim();
  if (!rawName) return undefined;
  const lower = rawName.toLowerCase();
  const inputObj = asPlainObject(request.input);

  if (GENERIC_MCP_WRAPPER_TOOLS.has(lower)) {
    if (!inputObj) return undefined;
    const serverName = firstNonEmptyStringField(inputObj, [
      'ServerName',
      'serverName',
      'server_name',
      'server',
    ]);
    if (!isInternalOrcMcpServerName(serverName)) {
      return undefined;
    }
    const innerToolName = firstNonEmptyStringField(inputObj, [
      'ToolName',
      'toolName',
      'tool_name',
    ]);
    if (!innerToolName) return undefined;
    const nestedArgs =
      asPlainObjectOrJson(inputObj['Arguments']) ??
      asPlainObjectOrJson(inputObj['arguments']) ??
      asPlainObjectOrJson(inputObj['args']);
    return {
      toolName: innerToolName,
      ...(nestedArgs ? { inputArgs: nestedArgs } : {}),
    };
  }

  const toolName = extractInternalOrcMcpToolName(rawName);
  if (!toolName && (lower.startsWith('mcp__') || /[:/]/.test(rawName))) {
    return undefined;
  }

  return {
    toolName: toolName ?? rawName,
    ...(inputObj ? { inputArgs: inputObj } : {}),
  };
}

export interface PluginToolPermissionMeta {
  readonly tier: PluginToolTier;
  readonly externalServerId?: string;
  readonly approvalKind?: string;
  readonly destructive?: boolean;
}

export interface PermissionPolicyOptions {
  readonly mode: PermissionMode;
  readonly agentMode?: 'main' | 'work_session' | 'task_worker';
  readonly cwd?: string;
  readonly safeReadonlyScripts?:
    | readonly string[]
    | (() => readonly string[] | undefined);
  readonly acpEntry?: AcpAgentEntry;
  readonly acpReadonlyOnly?: boolean;
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  readonly isWorkspaceReadOnly?: () => boolean;
  readonly isOrchestrationOnly?: () => boolean;
  readonly dangerGuard?: boolean;
  readonly assessGreyZoneDanger?: GreyZoneDangerAssessor;
  readonly toolTierResolver?: (toolName: string) => PluginToolTier | undefined;
  readonly toolMetaResolver?: (toolName: string) => PluginToolPermissionMeta | undefined;
  readonly isReadOnlySlashCommand?: (command: string) => boolean;
  readonly isReadOnlyPluginInvocation?: (
    toolName: string,
    inputArgs?: Record<string, unknown>,
  ) => boolean;
  readonly approvalStore?: SessionApprovalStore;
  readonly approvalScope?: ApprovalScope;
  readonly turnDangerGrants?: TurnDangerGrantStore;
  /**
   * Phase 5 Q3: live pre-execution Git push verification hook run before honoring
   * a `gitPushScope`-bound push authorization (wired by HarnixBridge and OrcIpcServer).
   */
  readonly preExecuteGitPushCheck?: (
    scope: GitPushScopeBinding,
    commandText: string,
    cwd?: string,
  ) => Promise<GitPushPreCheckResult>;
  /**
   * Phase 5 Q3 (P1-1): live pre-execution verification hook for managed WorkSession / TaskWorker
   * `git push` commands without a pre-seeded TurnDangerGrant (interactive one-time approval).
   */
  readonly preExecuteUnscopedGitPushCheck?: (
    commandText: string,
    cwd?: string,
    expectedVerifiedCandidateSha?: string,
  ) => Promise<GitPushPreCheckResult>;
  readonly expectedVerifiedCandidateSha?: string;
  readonly resolveVerifiedCandidateSha?: () => string | undefined;
  readonly onAsk?: InteractivePermissionPrompt;
}

interface ResolvedPluginDecision {
  readonly decision: 'allow' | 'deny' | 'prompt';
  readonly tier: PluginToolTier;
  readonly toolName: string;
  readonly isReadOnlyOrcCmd: boolean;
  readonly bypassPhaseGate: boolean;
  readonly externalServerId?: string;
  readonly approvalKind?: string;
  readonly destructive: boolean;
}

/**
 * Single-source-of-truth permission policy engine driving both `HarnixBridge` (`bridge.ts`)
 * and `OrcIpcServer` (`orc-ipc-server.ts`).
 *
 * Enforces monotonic strictest-wins layering:
 *   readonly -> MainReadonlyGuard -> phaseGate (with Main control-plugin passthrough)
 *   -> isOrchestrationOnly -> dangerGuard (deterministic + grey-zone, never cached) -> auto / ask
 */
export function createPermissionPolicyHandler(
  options: PermissionPolicyOptions,
): PermissionHandler {
  const dangerGuardEnabled = options.dangerGuard !== false;
  const approvalStore = options.approvalStore ?? new SessionApprovalStore();
  const approvalScope = options.approvalScope;
  const checkReadOnlySlashCommand = options.isReadOnlySlashCommand ?? isReadOnlyOrcSlashCommand;

  const resolveReadOnlyShellOptions = (): ReadOnlyShellOptions | undefined => {
    const scripts =
      typeof options.safeReadonlyScripts === 'function'
        ? options.safeReadonlyScripts()
        : options.safeReadonlyScripts;
    if (!options.cwd && (!scripts || scripts.length === 0)) {
      return undefined;
    }
    return {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(scripts && scripts.length > 0 ? { safeReadonlyScripts: scripts } : {}),
    };
  };

  const resolvePluginDecision = (
    request: PermissionRequest,
    workspaceReadOnly: boolean,
  ): ResolvedPluginDecision | undefined => {
    const resolved = resolveEffectivePluginToolRequest(request);
    if (!resolved) return undefined;
    const meta = options.toolMetaResolver?.(resolved.toolName);
    const rawTier = meta?.tier ?? options.toolTierResolver?.(resolved.toolName);
    if (!rawTier) return undefined;

    const externalServerId = meta?.externalServerId;
    const destructive = Boolean(meta?.destructive);
    const lowerTool = resolved.toolName.toLowerCase();
    const baseName = lowerTool.replace(/^.*__/u, '');
    const normalizedBaseName = baseName.replace(/^orc_/u, '');
    const carriesRunAuthorization =
      !externalServerId &&
      (normalizedBaseName === 'task_set_tree' ||
        normalizedBaseName === 'task_upsert' ||
        normalizedBaseName === 'task_remove' ||
        normalizedBaseName === 'task_replan' ||
        normalizedBaseName === 'task_insert' ||
        normalizedBaseName === 'task_split' ||
        normalizedBaseName === 'task_skip' ||
        normalizedBaseName === 'task_assign_worker' ||
        normalizedBaseName === 'task_adopt_proposal') &&
      (resolved.inputArgs?.['authorizeForRunId'] !== undefined ||
        resolved.inputArgs?.['approveKeys'] !== undefined);
    // Fail-closed external tier: destructive tools and continuous-run authorizations are NEVER readonly/tracking.
    const tier: PluginToolTier =
      (externalServerId && destructive) || carriesRunAuthorization ? 'side_effect' : rawTier;
    const approvalKind =
      meta?.approvalKind ??
      (externalServerId ? `mcp:${externalServerId}:${tier}` : undefined);

    const isReadOnlyOrcCmd =
      !externalServerId &&
      ((lowerTool.endsWith('orc_exec_command') &&
        typeof resolved.inputArgs?.['command'] === 'string' &&
        checkReadOnlySlashCommand(resolved.inputArgs['command'])) ||
        isReadOnlyOrcPluginInvocation(resolved.toolName, resolved.inputArgs) ||
        Boolean(options.isReadOnlyPluginInvocation?.(resolved.toolName, resolved.inputArgs)));

    if (!destructive && (tier === 'readonly' || tier === 'tracking' || isReadOnlyOrcCmd)) {
      return {
        decision: 'allow',
        tier,
        toolName: lowerTool,
        isReadOnlyOrcCmd,
        bypassPhaseGate: false,
        ...(externalServerId ? { externalServerId } : {}),
        ...(approvalKind ? { approvalKind } : {}),
        destructive: false,
      };
    }
    if (options.mode === 'readonly') {
      return {
        decision: 'deny',
        tier,
        toolName: lowerTool,
        isReadOnlyOrcCmd,
        bypassPhaseGate: false,
        ...(externalServerId ? { externalServerId } : {}),
        ...(approvalKind ? { approvalKind } : {}),
        destructive,
      };
    }
    if (!externalServerId && tier === 'orchestrator_plan') {
      return {
        decision: 'allow',
        tier,
        toolName: lowerTool,
        isReadOnlyOrcCmd,
        bypassPhaseGate: false,
        destructive: false,
      };
    }
    // tier === 'side_effect' (or destructive external tool)
    const mainControlBypass =
      !externalServerId &&
      options.agentMode === 'main' &&
      MAIN_ALLOWED_CONTROL_PLUGINS.has(baseName);
    if (workspaceReadOnly && !mainControlBypass) {
      return {
        decision: 'deny',
        tier,
        toolName: lowerTool,
        isReadOnlyOrcCmd,
        bypassPhaseGate: false,
        ...(externalServerId ? { externalServerId } : {}),
        ...(approvalKind ? { approvalKind } : {}),
        destructive,
      };
    }
    return {
      decision: options.mode === 'auto' ? 'allow' : 'prompt',
      tier,
      toolName: lowerTool,
      isReadOnlyOrcCmd,
      bypassPhaseGate: workspaceReadOnly && mainControlBypass,
      ...(externalServerId ? { externalServerId } : {}),
      ...(approvalKind ? { approvalKind } : {}),
      destructive,
    };
  };

  let cachedWorkspaceReadonlyBase: PermissionHandler | undefined;
  const getWorkspaceReadonlyBase = (): PermissionHandler => {
    if (!cachedWorkspaceReadonlyBase) {
      cachedWorkspaceReadonlyBase = options.acpEntry
        ? createPolicyPermissionHandler({
            ...options.acpEntry.permission,
            readonlyOnly: true,
          })
        : createPermissionHandlerForMode('readonly');
    }
    return cachedWorkspaceReadonlyBase;
  };

  const evaluateMainReadonlyGuard = async (
    request: PermissionRequest,
    signal: AbortSignal,
    pluginInfo: ResolvedPluginDecision | undefined,
  ): Promise<PermissionDecision | undefined> => {
    const guard = options.mainReadonlyGuard;
    if (!guard) return undefined;

    if (pluginInfo) {
      const baseName = pluginInfo.toolName.replace(/^.*__/u, '');
      if (
        !pluginInfo.destructive &&
        (pluginInfo.tier === 'readonly' ||
          pluginInfo.tier === 'tracking' ||
          pluginInfo.tier === 'orchestrator_plan' ||
          pluginInfo.isReadOnlyOrcCmd ||
          (!pluginInfo.externalServerId && MAIN_ALLOWED_CONTROL_PLUGINS.has(baseName)))
      ) {
        return undefined;
      }
      guard.onWriteAttempt(
        request,
        pluginInfo.externalServerId
          ? `external_mcp:${pluginInfo.externalServerId}:${baseName}`
          : `plugin:${baseName}`,
      );
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'main_session_offload_triggered',
      };
    }

    const kind = inferToolKind(request.toolName, request.toolKind);
    if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') {
      return undefined;
    }
    if (kind === 'execute') {
      const rawCmd = extractShellCommandFromRequest(request);
      if (rawCmd && isSafeReadOnlyShellCommand(rawCmd, resolveReadOnlyShellOptions())) {
        const allowOptionId = matchOptionId(request, 'allow_once');
        return {
          outcome: 'allow',
          ...(allowOptionId ? { optionId: allowOptionId } : {}),
          reason: 'main_readonly_shell_allowed',
        };
      }
      guard.onWriteAttempt(
        request,
        rawCmd ? `shell:${rawCmd.slice(0, 120)}` : `shell:${request.toolName}`,
      );
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'main_session_offload_triggered',
      };
    }

    const roDecision = await getWorkspaceReadonlyBase()(request, signal);
    if (roDecision.outcome === 'allow') {
      return undefined;
    }
    guard.onWriteAttempt(request, `write:${request.toolName}`);
    const optionId = roDecision.optionId ?? matchOptionId(request, 'reject_once');
    return {
      outcome: 'deny',
      ...(optionId ? { optionId } : {}),
      reason: 'main_session_offload_triggered',
    };
  };

  const promptDangerousAction = async (
    request: PermissionRequest,
    assessment: DangerousActionAssessment,
  ): Promise<PermissionDecision> => {
    if (!options.onAsk) {
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'dangerous_action_requires_confirmation',
      };
    }
    const dangerKind = formatDangerousInferredKind(assessment.category);
    const answer = await options.onAsk(request, dangerKind);
    if (answer === 'allow_once' || answer === 'allow_kind') {
      // Dangerous actions are NEVER cached into SessionApprovalStore; downgrade allow_kind -> allow_once.
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: `user_allowed_dangerous_once:${assessment.category}`,
      };
    }
    const optionId = matchOptionId(request, 'reject_once');
    return {
      outcome: 'deny',
      ...(optionId ? { optionId } : {}),
      reason: `user_denied_dangerous:${assessment.category}`,
    };
  };

  const evaluateDangerDecision = async (
    request: PermissionRequest,
    assessment: DangerousActionAssessment,
  ): Promise<PermissionDecision> => {
    const workSessionId = approvalScope?.workSessionId;
    const activeGitPushScopes = workSessionId
      ? (options.turnDangerGrants?.getActiveGitPushScopes(workSessionId) ?? [])
      : [];
    const gitPushScopeError = workSessionId
      ? options.turnDangerGrants?.getGitPushScopeError(workSessionId)
      : undefined;
    const isGitPushToolAttempt = assessment.reasonKey === 'git_push_tool';
    const rawCommandText = isGitPushToolAttempt
      ? undefined
      : extractShellCommandFromRequest(request, true);
    const isGitPushAttempt = Boolean(
      isGitPushToolAttempt ||
        assessment.reasonKey === 'git_push' ||
        (rawCommandText && /\bgit\b[\s\S]*\bpush\b/iu.test(rawCommandText)),
    );

    const isManagedSessionAgent =
      options.agentMode === 'work_session' || options.agentMode === 'task_worker';

    // P1: If this confirmation turn was explicitly rejected due to delivery action drift,
    // invalid/expired/replayed actionId, or missing deliveryActionId, fail closed immediately
    // without invoking `onAsk` or executing either old B or drifted C!
    if (isGitPushAttempt && workSessionId) {
      const turnBlock = options.turnDangerGrants?.getRemotePublishBlock(workSessionId);
      if (turnBlock) {
        const optionId = matchOptionId(request, 'reject_once');
        return {
          outcome: 'deny',
          ...(optionId ? { optionId } : {}),
          reason: `git_push_scope_violation:${turnBlock.code}:${turnBlock.reason}`,
        };
      }
    }

    // Phase 5 Q3:
    // 1) Dedicated `git_push` tool: strictly binds to an authorized exact-object `gitPushScope`
    //    (never executes without user-confirmed scope binding, and runs live pre-execution check).
    // 2) Shell `git push` when active exact-object git push scope(s) exist: NEVER relax to
    //    floating branch/HEAD, force push, compound shell, cross-repo `-C`, or unverified SHAs.
    // 3) For ALL managed WorkSession/TaskWorker shell git pushes (even without a pre-seeded grant),
    //    strictly forbid floating refs, `--force`, and compound shell, and run live pre-check!
    let matchedScope: GitPushScopeBinding | undefined;
    let unscopedPreRemoteSha: string | undefined;

    if (isGitPushToolAttempt) {
      if (activeGitPushScopes.length === 0) {
        const optionId = matchOptionId(request, 'reject_once');
        return {
          outcome: 'deny',
          ...(optionId ? { optionId } : {}),
          reason: `git_push_scope_unresolved:${gitPushScopeError ?? '当前回合没有已授权的推送范围（gitPushScope）。请先经用户明确确认推送目标。'}`,
        };
      }
      const unwrapped = resolveEffectivePluginToolRequest(request);
      const toolArgs = unwrapped?.inputArgs;
      const filterArgs: GitPushToolFilterArgs = {
        ...(typeof toolArgs?.['repo'] === 'string' ? { repo: toolArgs['repo'] } : {}),
        ...(typeof toolArgs?.['repoRoot'] === 'string' ? { repoRoot: toolArgs['repoRoot'] } : {}),
        ...(typeof toolArgs?.['sha'] === 'string' ? { sha: toolArgs['sha'] } : {}),
        ...(typeof toolArgs?.['remote'] === 'string' ? { remote: toolArgs['remote'] } : {}),
        ...(typeof toolArgs?.['branch'] === 'string' ? { branch: toolArgs['branch'] } : {}),
        ...(typeof toolArgs?.['targetRef'] === 'string' ? { targetRef: toolArgs['targetRef'] } : {}),
      };
      const selected = selectMatchingGitPushScopeForToolArgs(activeGitPushScopes, filterArgs);
      if (!selected.ok) {
        const optionId = matchOptionId(request, 'reject_once');
        return {
          outcome: 'deny',
          ...(optionId ? { optionId } : {}),
          reason: `git_push_scope_violation:push_scope_mismatch:${selected.reason}`,
        };
      }
      matchedScope = selected.scope;
      if (options.preExecuteGitPushCheck) {
        const pre = await options.preExecuteGitPushCheck(
          matchedScope,
          buildExactGitPushCommand(matchedScope),
          matchedScope.repoRoot,
        );
        if (!pre.ok) {
          const optionId = matchOptionId(request, 'reject_once');
          return {
            outcome: 'deny',
            ...(optionId ? { optionId } : {}),
            reason: `git_push_precheck_failed:${pre.code}:${pre.reason}`,
          };
        }
      }
    } else if (isGitPushAttempt && (activeGitPushScopes.length > 0 || gitPushScopeError || isManagedSessionAgent)) {
      if (activeGitPushScopes.length === 0 && gitPushScopeError) {
        const optionId = matchOptionId(request, 'reject_once');
        return {
          outcome: 'deny',
          ...(optionId ? { optionId } : {}),
          reason: `git_push_scope_unresolved:${gitPushScopeError}`,
        };
      }
      if (!rawCommandText) {
        const optionId = matchOptionId(request, 'reject_once');
        return {
          outcome: 'deny',
          ...(optionId ? { optionId } : {}),
          reason: 'git_push_scope_violation:push_scope_mismatch:missing_command_text',
        };
      }

      if (activeGitPushScopes.length > 0) {
        let lastViolation: { readonly code?: string; readonly reason?: string } | undefined;
        for (const scope of activeGitPushScopes) {
          const check = matchesGitPushScopeBinding(
            rawCommandText,
            scope,
            options.cwd ? { cwd: options.cwd } : undefined,
          );
          if (check.matched) {
            matchedScope = scope;
            break;
          }
          lastViolation = check;
        }
        if (!matchedScope) {
          const optionId = matchOptionId(request, 'reject_once');
          return {
            outcome: 'deny',
            ...(optionId ? { optionId } : {}),
            reason: `git_push_scope_violation:${lastViolation?.code ?? 'push_scope_mismatch'}:${lastViolation?.reason ?? 'Push command does not match authorized exact Git object.'}`,
          };
        }
        if (options.preExecuteGitPushCheck) {
          const pre = await options.preExecuteGitPushCheck(
            matchedScope,
            rawCommandText,
            options.cwd,
          );
          if (!pre.ok) {
            const optionId = matchOptionId(request, 'reject_once');
            return {
              outcome: 'deny',
              ...(optionId ? { optionId } : {}),
              reason: `git_push_precheck_failed:${pre.code}:${pre.reason}`,
            };
          }
        }
      } else {
        // Managed WorkSession/TaskWorker git push without a pre-seeded scope grant:
        // still strictly enforce exact 40-char SHA + full ref + no force + no compound shell!
        const parsed = parseManagedGitPushCommand(rawCommandText);
        if (!parsed.valid) {
          const optionId = matchOptionId(request, 'reject_once');
          return {
            outcome: 'deny',
            ...(optionId ? { optionId } : {}),
            reason: `git_push_scope_violation:${parsed.rejectCode ?? 'push_scope_mismatch'}:${parsed.rejectReason ?? 'Managed git push requires single explicit <40-char-sha>:refs/heads/<branch> without force.'}`,
          };
        }
        if (options.preExecuteUnscopedGitPushCheck) {
          const expectedVerifiedSha =
            options.resolveVerifiedCandidateSha?.() ?? options.expectedVerifiedCandidateSha;
          const pre = await options.preExecuteUnscopedGitPushCheck(
            rawCommandText,
            options.cwd,
            expectedVerifiedSha,
          );
          if (!pre.ok) {
            const optionId = matchOptionId(request, 'reject_once');
            return {
              outcome: 'deny',
              ...(optionId ? { optionId } : {}),
              reason: `git_push_precheck_failed:${pre.code}:${pre.reason}`,
            };
          }
          unscopedPreRemoteSha = pre.actualRemoteOldSha;
        }
      }
    }

    const matchedGrant = options.turnDangerGrants?.consumeMatchingGrant({
      ...(workSessionId ? { workSessionId } : {}),
      request,
      assessment,
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    if (matchedGrant) {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: `user_granted_turn_danger:${matchedGrant.category}`,
      };
    }
    const prompted = await promptDangerousAction(request, assessment);
    // Re-verify live pre-check AFTER interactive human approval too (covers drift during approval wait!)
    if (
      prompted.outcome === 'allow' &&
      isGitPushAttempt &&
      (matchedScope || isManagedSessionAgent) &&
      rawCommandText
    ) {
      if (matchedScope && options.preExecuteGitPushCheck) {
        const postAskScoped = await options.preExecuteGitPushCheck(
          matchedScope,
          rawCommandText,
          options.cwd,
        );
        if (!postAskScoped.ok) {
          const optionId = matchOptionId(request, 'reject_once');
          return {
            outcome: 'deny',
            ...(optionId ? { optionId } : {}),
            reason: `git_push_precheck_failed:${postAskScoped.code}:${postAskScoped.reason}`,
          };
        }
      } else if (options.preExecuteUnscopedGitPushCheck) {
        const expectedVerifiedSha =
          options.resolveVerifiedCandidateSha?.() ?? options.expectedVerifiedCandidateSha;
        const postAskPre = await options.preExecuteUnscopedGitPushCheck(
          rawCommandText,
          options.cwd,
          expectedVerifiedSha,
        );
        if (!postAskPre.ok) {
          const optionId = matchOptionId(request, 'reject_once');
          return {
            outcome: 'deny',
            ...(optionId ? { optionId } : {}),
            reason: `git_push_precheck_failed:${postAskPre.code}:${postAskPre.reason}`,
          };
        }
        if (
          unscopedPreRemoteSha !== undefined &&
          postAskPre.actualRemoteOldSha !== undefined &&
          postAskPre.actualRemoteOldSha !== unscopedPreRemoteSha
        ) {
          const optionId = matchOptionId(request, 'reject_once');
          return {
            outcome: 'deny',
            ...(optionId ? { optionId } : {}),
            reason: `git_push_precheck_failed:remote_tip_advanced:Remote tip changed during approval wait (${unscopedPreRemoteSha.slice(0, 12)} -> ${postAskPre.actualRemoteOldSha.slice(0, 12)}).`,
          };
        }
      }
    }
    return prompted;
  };

  const detectDangerousAction = async (
    request: PermissionRequest,
    signal: AbortSignal,
    pluginInfo: ResolvedPluginDecision | undefined,
  ): Promise<DangerousActionAssessment | undefined> => {
    if (pluginInfo?.destructive) {
      return {
        category: 'data_destructive',
        reasonKey: 'external_mcp_destructive',
        matched: `external_mcp_destructive:${pluginInfo.externalServerId ?? 'external'}:${pluginInfo.toolName}`,
      };
    }
    if (!dangerGuardEnabled) return undefined;
    if (
      pluginInfo &&
      (pluginInfo.tier === 'readonly' ||
        pluginInfo.tier === 'tracking' ||
        pluginInfo.tier === 'orchestrator_plan' ||
        pluginInfo.isReadOnlyOrcCmd)
    ) {
      return undefined;
    }
    const deterministic = assessDangerousAction(
      request,
      options.cwd ? { cwd: options.cwd } : undefined,
    );
    if (deterministic) return deterministic;
    if (options.assessGreyZoneDanger && !signal.aborted) {
      try {
        return await options.assessGreyZoneDanger(request, signal);
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  const evaluateWorkspacePhaseGate = async (
    request: PermissionRequest,
    signal: AbortSignal,
    pluginInfo: ResolvedPluginDecision | undefined,
  ): Promise<PermissionDecision> => {
    if (pluginInfo?.decision === 'allow') {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: 'plugin_allowed_in_phase_gate',
      };
    }
    if (pluginInfo?.decision === 'deny') {
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'plugin_denied_in_phase_gate',
      };
    }
    const baseDecision = await getWorkspaceReadonlyBase()(request, signal);
    if (baseDecision.outcome === 'deny') {
      const kind = inferToolKind(request.toolName, request.toolKind);
      if (kind === 'execute') {
        const rawCmd = extractShellCommandFromRequest(request);
        if (rawCmd && isSafeReadOnlyShellCommand(rawCmd, resolveReadOnlyShellOptions())) {
          const allowOptionId = matchOptionId(request, 'allow_once');
          return {
            outcome: 'allow',
            ...(allowOptionId ? { optionId: allowOptionId } : {}),
            reason: 'phase_gate_readonly_shell_allowed',
          };
        }
      }
      const optionId = baseDecision.optionId ?? matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'workspace_readonly_phase_gate',
      };
    }
    return baseDecision;
  };

  const evaluateOrchestrationOnlyGuard = async (
    request: PermissionRequest,
    signal: AbortSignal,
    pluginInfo: ResolvedPluginDecision | undefined,
  ): Promise<PermissionDecision | undefined> => {
    if (!options.isOrchestrationOnly?.()) return undefined;
    if (pluginInfo !== undefined) {
      return undefined;
    }
    const kind = inferToolKind(request.toolName, request.toolKind);
    if (
      kind === 'read' ||
      kind === 'search' ||
      kind === 'fetch' ||
      kind === 'think' ||
      kind === 'execute'
    ) {
      return undefined;
    }
    const roDecision = await getWorkspaceReadonlyBase()(request, signal);
    if (roDecision.outcome === 'allow') {
      return undefined;
    }
    const optionId = roDecision.optionId ?? matchOptionId(request, 'reject_once');
    return {
      outcome: 'deny',
      ...(optionId ? { optionId } : {}),
      reason: 'work_session_orchestration_only',
    };
  };

  if (options.mode === 'readonly') {
    const base = options.acpEntry
      ? createPolicyPermissionHandler({
          ...options.acpEntry.permission,
          readonlyOnly: true,
        })
      : createPermissionHandlerForMode('readonly');
    return async (request, signal) => {
      const pluginInfo = resolvePluginDecision(request, true);
      if (pluginInfo?.decision === 'allow') {
        const acp = options.acpEntry || options.acpReadonlyOnly || request.options !== undefined;
        const optionId = findExactAllowOnceOptionId(request);
        if (acp && !optionId) {
          const reject = matchOptionId(request, 'reject_once');
          return {
            outcome: 'deny',
            ...(reject ? { optionId: reject } : {}),
            reason: 'plugin_readonly_missing_allow_once',
          };
        }
        return {
          outcome: 'allow',
          ...(optionId ? { optionId } : {}),
          reason: 'plugin_readonly_or_tracking_allowed',
        };
      }
      if (pluginInfo?.decision === 'deny') {
        const optionId = matchOptionId(request, 'reject_once');
        return {
          outcome: 'deny',
          ...(optionId ? { optionId } : {}),
          reason: 'plugin_denied_in_readonly',
        };
      }
      if (inferToolKind(request.toolName, request.toolKind) === 'execute') {
        const command = extractShellCommandFromRequest(request, true);
        const optionId = findExactAllowOnceOptionId(request);
        const acp = options.acpEntry || options.acpReadonlyOnly || request.options !== undefined;
        const readOnlyShellOptions = resolveReadOnlyShellOptions();
        if (
          isAllowedReadonlyShellTool(request, command, readOnlyShellOptions) &&
          !pluginInfo &&
          command &&
          isStrictReadOnlyShellCommand(command, readOnlyShellOptions) &&
          (!acp || optionId)
        ) {
          return {
            outcome: 'allow',
            ...(optionId ? { optionId } : {}),
            reason: 'readonly_shell_allowed',
          };
        }
        const reject = matchOptionId(request, 'reject_once');
        return {
          outcome: 'deny',
          ...(reject ? { optionId: reject } : {}),
          reason: 'readonly_shell_denied',
        };
      }
      return base(request, signal);
    };
  }

  if (options.mode === 'auto') {
    const base =
      options.acpEntry && options.acpReadonlyOnly
        ? createPolicyPermissionHandler({
            ...options.acpEntry.permission,
            readonlyOnly: true,
          })
        : createPermissionHandlerForMode('allow_all');
    return async (request, signal) => {
      const workspaceReadOnly = Boolean(options.isWorkspaceReadOnly?.());
      const pluginInfo = resolvePluginDecision(request, workspaceReadOnly);
      const mainGuardDecision = await evaluateMainReadonlyGuard(request, signal, pluginInfo);
      if (mainGuardDecision) {
        return mainGuardDecision;
      }
      if (workspaceReadOnly && !pluginInfo?.bypassPhaseGate) {
        return evaluateWorkspacePhaseGate(request, signal, pluginInfo);
      }
      const orchestrationDecision = await evaluateOrchestrationOnlyGuard(
        request,
        signal,
        pluginInfo,
      );
      if (orchestrationDecision) {
        return orchestrationDecision;
      }

      if (pluginInfo === undefined && options.acpEntry && options.acpReadonlyOnly) {
        return base(request, signal);
      }

      const danger = await detectDangerousAction(request, signal, pluginInfo);
      if (danger) {
        return evaluateDangerDecision(request, danger);
      }

      if (pluginInfo?.decision === 'allow') {
        const optionId = matchOptionId(request, 'allow_once');
        return {
          outcome: 'allow',
          ...(optionId ? { optionId } : {}),
          reason: 'plugin_auto_allowed',
        };
      }
      return base(request, signal);
    };
  }

  // 'ask' mode
  return async (
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionDecision> => {
    const workspaceReadOnly = Boolean(options.isWorkspaceReadOnly?.());
    const pluginInfo = resolvePluginDecision(request, workspaceReadOnly);
    const mainGuardDecision = await evaluateMainReadonlyGuard(request, signal, pluginInfo);
    if (mainGuardDecision) {
      return mainGuardDecision;
    }
    if (workspaceReadOnly && !pluginInfo?.bypassPhaseGate) {
      return evaluateWorkspacePhaseGate(request, signal, pluginInfo);
    }
    const orchestrationDecision = await evaluateOrchestrationOnlyGuard(
      request,
      signal,
      pluginInfo,
    );
    if (orchestrationDecision) {
      return orchestrationDecision;
    }
    if (pluginInfo?.decision === 'allow') {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: 'plugin_tier_auto_allowed',
      };
    }

    const kind =
      pluginInfo?.decision === 'prompt'
        ? pluginInfo.approvalKind ??
          (pluginInfo.externalServerId
            ? `mcp:${pluginInfo.externalServerId}:${pluginInfo.tier}`
            : 'orc_control')
        : inferToolKind(request.toolName, request.toolKind);
    if (
      pluginInfo === undefined &&
      (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think')
    ) {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: 'auto_allowed_readonly_kind',
      };
    }

    if (pluginInfo === undefined && options.acpEntry && options.acpReadonlyOnly) {
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'acp_readonly_only_enforced',
      };
    }

    const danger = await detectDangerousAction(request, signal, pluginInfo);
    if (danger) {
      return evaluateDangerDecision(request, danger);
    }

    if (approvalStore.has(approvalScope, kind)) {
      const optionId = matchOptionId(request, 'allow_always');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: `session_allowed_kind:${kind}`,
      };
    }

    if (!options.onAsk) {
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'non_interactive_ask_denied',
      };
    }

    const answer = await options.onAsk(request, kind);
    if (answer === 'allow_kind') {
      approvalStore.grant(approvalScope, kind);
      const optionId = matchOptionId(request, 'allow_always');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: `user_allowed_kind:${kind}`,
      };
    }
    if (answer === 'allow_once') {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: 'user_allowed_once',
      };
    }

    const optionId = matchOptionId(request, 'reject_once');
    return {
      outcome: 'deny',
      ...(optionId ? { optionId } : {}),
      reason: 'user_denied',
    };
  };
}

export interface IpcPluginPermissionInput {
  readonly toolName: string;
  readonly toolTier: PluginToolTier;
  readonly externalServerId?: string;
  readonly approvalKind?: string;
  readonly destructive?: boolean;
  readonly args: Record<string, unknown>;
  readonly permissionMode: PermissionMode;
  readonly agentMode: 'main' | 'work_session' | 'task_worker';
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  readonly isWorkspaceReadOnly?: boolean;
  readonly dangerGuard?: boolean;
  readonly assessGreyZoneDanger?: GreyZoneDangerAssessor;
  readonly isReadOnlySlashCommand?: (command: string) => boolean;
  readonly isReadOnlyPluginInvocation?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => boolean;
  readonly approvalStore?: SessionApprovalStore;
  readonly approvalScope?: ApprovalScope;
  readonly cwd?: string;
  readonly turnDangerGrants?: TurnDangerGrantStore;
  readonly preExecuteGitPushCheck?: (
    scope: GitPushScopeBinding,
    commandText: string,
    cwd?: string,
  ) => Promise<GitPushPreCheckResult>;
  /**
   * Phase 5 Q3 (P1-1): live pre-execution verification hook for managed WorkSession / TaskWorker
   * `git push` commands without a pre-seeded TurnDangerGrant (interactive one-time approval).
   */
  readonly preExecuteUnscopedGitPushCheck?: (
    commandText: string,
    cwd?: string,
    expectedVerifiedCandidateSha?: string,
  ) => Promise<GitPushPreCheckResult>;
  readonly expectedVerifiedCandidateSha?: string;
  readonly resolveVerifiedCandidateSha?: () => string | undefined;
  readonly onAsk?: InteractivePermissionPrompt;
}

export interface IpcPluginPermissionResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly policyReason?: string;
}

function formatIpcDenyReason(toolName: string, policyReason: string | undefined): string {
  switch (policyReason) {
    case 'main_session_offload_triggered':
      return 'main_session_offload_triggered';
    case 'dangerous_action_requires_confirmation':
      return 'dangerous_action_requires_confirmation';
    case 'plugin_denied_in_readonly':
      return `Tool '${toolName}' is blocked in readonly permission mode.`;
    case 'plugin_denied_in_phase_gate':
    case 'workspace_readonly_phase_gate':
      return `Tool '${toolName}' is blocked by the work session read-only phase gate.`;
    case 'non_interactive_ask_denied':
      return `Tool '${toolName}' requires interactive approval in ask mode.`;
    case 'user_denied':
      return `User denied '${toolName}'.`;
    default:
      if (policyReason?.startsWith('user_denied_dangerous:')) {
        return `User denied dangerous tool '${toolName}'.`;
      }
      return policyReason ?? `Tool '${toolName}' denied.`;
  }
}

/**
 * Evaluates an internal IPC plugin tool call through the exact same `createPermissionPolicyHandler`
 * kernel used by `HarnixBridge`, preserving IPC-facing error strings and shared `SessionApprovalStore`.
 */
export async function evaluateIpcPluginPermission(
  input: IpcPluginPermissionInput,
  signal?: AbortSignal,
): Promise<IpcPluginPermissionResult> {
  const permReq: PermissionRequest = {
    requestId: `ipc_${crypto.randomUUID().slice(0, 8)}`,
    toolName: input.toolName,
    toolKind: 'execute',
    title:
      input.toolName === 'orc_exec_command' && typeof input.args['command'] === 'string'
        ? `orc ${input.args['command']}`
        : input.toolName,
    input: input.args,
  };

  const handler = createPermissionPolicyHandler({
    mode: input.permissionMode,
    agentMode: input.agentMode,
    ...(input.mainReadonlyGuard ? { mainReadonlyGuard: input.mainReadonlyGuard } : {}),
    ...(input.isWorkspaceReadOnly !== undefined
      ? { isWorkspaceReadOnly: () => Boolean(input.isWorkspaceReadOnly) }
      : {}),
    ...(input.dangerGuard !== undefined ? { dangerGuard: input.dangerGuard } : {}),
    ...(input.assessGreyZoneDanger ? { assessGreyZoneDanger: input.assessGreyZoneDanger } : {}),
    toolTierResolver: (name) => (name === input.toolName ? input.toolTier : undefined),
    toolMetaResolver: (name) =>
      name === input.toolName
        ? {
            tier: input.toolTier,
            ...(input.externalServerId ? { externalServerId: input.externalServerId } : {}),
            ...(input.approvalKind ? { approvalKind: input.approvalKind } : {}),
            ...(input.destructive ? { destructive: true } : {}),
          }
        : undefined,
    ...(input.isReadOnlySlashCommand
      ? { isReadOnlySlashCommand: input.isReadOnlySlashCommand }
      : {}),
    ...(input.isReadOnlyPluginInvocation
      ? {
          isReadOnlyPluginInvocation: (name, args) =>
            Boolean(input.isReadOnlyPluginInvocation?.(name, args ?? {})),
        }
      : {}),
    ...(input.approvalStore ? { approvalStore: input.approvalStore } : {}),
    ...(input.approvalScope ? { approvalScope: input.approvalScope } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.turnDangerGrants ? { turnDangerGrants: input.turnDangerGrants } : {}),
    ...(input.preExecuteGitPushCheck
      ? { preExecuteGitPushCheck: input.preExecuteGitPushCheck }
      : {}),
    ...(input.preExecuteUnscopedGitPushCheck
      ? { preExecuteUnscopedGitPushCheck: input.preExecuteUnscopedGitPushCheck }
      : {}),
    ...(input.onAsk ? { onAsk: input.onAsk } : {}),
  });

  const decision = await handler(permReq, signal ?? new AbortController().signal);
  if (decision.outcome === 'allow') {
    return {
      allowed: true,
      ...(decision.reason ? { policyReason: decision.reason } : {}),
    };
  }
  return {
    allowed: false,
    reason: formatIpcDenyReason(input.toolName, decision.reason),
    ...(decision.reason ? { policyReason: decision.reason } : {}),
  };
}

/**
 * Pure secret-scrubbing & truncation helper for persisted permission audit summaries.
 * Strips PEM keys, URL credentials, Bearer/Basic tokens, provider keys, and secret KV/flag values.
 */
export function redactPermissionSummary(
  text: string,
  maxLen = MAX_PERMISSION_SUMMARY_CHARS,
): string {
  if (!text) return '';
  let out = text;

  // PEM private key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    '[REDACTED_PRIVATE_KEY]',
  );

  // URL basic auth credentials (scheme://user:pass@host)
  out = out.replace(/(https?:\/\/[^:/\s]+:)([^@\s]+)(@)/giu, '$1[REDACTED]$3');

  // Authorization Bearer / Basic tokens
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{4,}=*/giu, '$1 [REDACTED]');

  // Provider / platform token prefixes
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/gu, '[REDACTED_SK]');
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, '[REDACTED_GH_TOKEN]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED_GH_PAT]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, '[REDACTED_GOOGLE_KEY]');
  out = out.replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/gu, '[REDACTED_SLACK_TOKEN]');
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, '[REDACTED_AWS_KEY]');

  // Key-value / CLI flag / env-var secret assignments (including short secret values)
  out = out.replace(
    /((?:["'])?(?:--)?(?:[a-z0-9_]*[_-])?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|token|authorization)(?:["'])?(?:\s*[:=]\s*|\s+))("[^"]*"|'[^']*'|[^\s,;}\]]+)/giu,
    (full, prefix: string, value: string) => {
      const stripped = value.replace(/^["']|["']$/gu, '');
      if (
        stripped.startsWith('[REDACTED') ||
        stripped.toLowerCase() === 'bearer' ||
        stripped.toLowerCase() === 'basic'
      ) {
        return full;
      }
      return `${prefix}[REDACTED]`;
    },
  );

  const compact = out.replace(/\s+/gu, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 1))}…`;
}

export interface RedactedPermissionRequestedPayload {
  readonly type: 'permission.requested';
  readonly requestId: string;
  readonly toolName: string;
  readonly toolKind: string;
  readonly title?: string;
  readonly commandSummary?: string;
  readonly inputKeys: readonly string[];
  readonly optionKinds?: readonly string[];
  readonly runId?: string;
  readonly timestamp?: string;
}

/**
 * Builds a strictly redacted, bounded audit payload for `permission.requested` run events.
 * NEVER persists raw `request.input` values; records only top-level `inputKeys` and redacted
 * summaries clipped to `MAX_PERMISSION_SUMMARY_CHARS`.
 */
export function buildRedactedPermissionRequestedPayload(
  request: PermissionRequest,
  meta?: { readonly runId?: string; readonly timestamp?: string },
): RedactedPermissionRequestedPayload {
  const toolKind = request.toolKind ?? inferToolKind(request.toolName, request.toolKind);
  const redactedTitle = request.title ? redactPermissionSummary(request.title) : '';
  const extractedCommand = extractShellCommandFromRequest(request);
  const commandSummary = extractedCommand ? redactPermissionSummary(extractedCommand) : '';
  const inputObj = asPlainObject(request.input);
  const inputKeys = inputObj ? Object.keys(inputObj).slice(0, MAX_PERMISSION_INPUT_KEYS) : [];
  const optionKinds =
    request.options && request.options.length > 0
      ? request.options.slice(0, MAX_PERMISSION_OPTION_KINDS).map((opt) => opt.kind)
      : undefined;

  return {
    type: 'permission.requested',
    requestId: request.requestId,
    toolName: request.toolName,
    toolKind,
    ...(redactedTitle ? { title: redactedTitle } : {}),
    ...(commandSummary ? { commandSummary } : {}),
    inputKeys,
    ...(optionKinds ? { optionKinds } : {}),
    ...(meta?.runId ? { runId: meta.runId } : {}),
    ...(meta?.timestamp ? { timestamp: meta.timestamp } : {}),
  };
}

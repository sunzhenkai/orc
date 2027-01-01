import crypto from 'node:crypto';
import path from 'node:path';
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
  GENERIC_MCP_WRAPPER_TOOLS,
  asPlainObject,
  extractInternalOrcMcpToolName,
  resolveEffectivePluginToolRequest,
  type EffectivePluginToolRequest,
} from './internal-mcp.js';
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
import { parseShellCommandAst, type ParsedShellCommand } from './shell-command-ast.js';
import type {
  PermissionMode,
  PluginToolTier,
  QuickActionTurnGrant,
  TaskPermissionDenial,
  TaskPermissionDenialReason,
  WorkSessionStatus,
} from './types.js';

export { resolveEffectivePluginToolRequest, type EffectivePluginToolRequest };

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

export interface TurnDangerGrantScope {
  /** Normalized repository path (if set, every git push target must match this repo). */
  readonly repoPath?: string;
  /** Named git remote (e.g. `origin`). */
  readonly remote?: string;
  /** Target branch name (e.g. `main`, `feat/x`). */
  readonly branch?: string;
}

export interface DangerScopeTarget {
  readonly matcher: 'git_push' | 'grepom_push';
  readonly repoPath?: string;
  readonly remote?: string;
  readonly branch?: string;
  readonly scopeKey: string;
  readonly label: string;
}

export interface RemotePublishScopeExtraction {
  readonly targets: readonly DangerScopeTarget[];
  readonly displayScope: string;
}

export interface TurnDangerGrantSpec {
  readonly category: 'remote_publish';
  readonly allowedMatchers: readonly TurnDangerGrantMatcher[];
  readonly scope?: TurnDangerGrantScope;
  readonly maxUses?: number;
  readonly ttlMs?: number;
  readonly reason?: string;
}

export interface TurnDangerGrant {
  readonly workSessionId: string;
  readonly category: 'remote_publish';
  readonly allowedMatchers: readonly TurnDangerGrantMatcher[];
  readonly scope?: TurnDangerGrantScope;
  readonly maxUses: number;
  readonly usedCount: number;
  readonly expiresAt: number;
  readonly reason?: string;
}

export interface InferTurnDangerGrantInput {
  readonly declaredTurnGrants?: readonly QuickActionTurnGrant[];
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
  'ls-remote',
]);

const SAFE_READONLY_PIPE_FILTERS = new Set([
  'grep',
  'egrep',
  'fgrep',
  'wc',
  'head',
  'tail',
  'cut',
  'uniq',
  'tr',
]);

const SAFE_SIMPLE_INFO_COMMANDS = new Set(['echo', 'printf', 'pwd', 'true']);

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

function normalizeScopeRepoPath(rawPath: string | undefined, baseCwd?: string): string | undefined {
  const trimmed = rawPath?.trim();
  if (!trimmed) return undefined;
  return baseCwd ? path.resolve(baseCwd, trimmed) : path.resolve(trimmed);
}

function isSafeSetCommand(argv: readonly string[]): boolean {
  if (argv.length < 2) return false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '-o') {
      const next = argv[i + 1];
      if (next !== 'pipefail' && next !== 'errexit' && next !== 'nounset') return false;
      i += 1;
      continue;
    }
    if (/^-[euo]+$/u.test(arg)) {
      if (arg.endsWith('o')) {
        const next = argv[i + 1];
        if (next !== 'pipefail' && next !== 'errexit' && next !== 'nounset') return false;
        i += 1;
      }
      continue;
    }
    return false;
  }
  return true;
}

function isSafeReadonlyFilterCommand(argv: readonly string[]): boolean {
  const head = argv[0];
  if (!head || !SAFE_READONLY_PIPE_FILTERS.has(head)) return false;
  if (head === 'grep' || head === 'egrep' || head === 'fgrep') {
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]!;
      if (
        arg === '-f' ||
        arg === '--file' ||
        arg.startsWith('--file=') ||
        /^-[a-zA-Z]*f[a-zA-Z]*$/u.test(arg)
      ) {
        return false;
      }
    }
  }
  return true;
}

function extractGitSubcommand(tokens: readonly string[]): {
  readonly subcommand?: string;
  readonly subArgs: readonly string[];
  readonly repoOverride?: string;
} {
  let i = 1;
  let repoOverride: string | undefined;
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
    if (tok === '-C') {
      const dir = tokens[i + 1];
      if (!dir) return { subArgs: [] };
      repoOverride = repoOverride ? path.resolve(repoOverride, dir) : dir;
      i += 2;
      continue;
    }
    if (tok.startsWith('-C') && tok.length > 2) {
      const dir = tok.slice(2);
      repoOverride = repoOverride ? path.resolve(repoOverride, dir) : dir;
      i += 1;
      continue;
    }
    if (
      tok === '--git-dir' ||
      tok === '--work-tree' ||
      tok === '--namespace'
    ) {
      i += 2;
      continue;
    }
    if (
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
    return {
      subcommand: tok,
      subArgs: tokens.slice(i + 1),
      ...(repoOverride ? { repoOverride } : {}),
    };
  }
  return { subArgs: [] };
}

function extractSafeGitPushTargets(
  subArgs: readonly string[],
  repoPath: string | undefined,
): readonly DangerScopeTarget[] | undefined {
  let endOfOptions = false;
  const positionals: string[] = [];

  for (const arg of subArgs) {
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith('-')) {
      if (FORBIDDEN_GIT_PUSH_LONG_PREFIX_RE.test(arg)) return undefined;
      if (SAFE_GIT_PUSH_LONG_FLAGS.has(arg)) continue;
      if (SAFE_GIT_PUSH_SHORT_FLAGS_RE.test(arg)) continue;
      return undefined;
    }
    positionals.push(arg);
  }

  let remote: string | undefined;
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
      return undefined;
    }
    remote = repoArg;
  }

  const branches: (string | undefined)[] = [];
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
      return undefined;
    }
    const colonIdx = refspec.indexOf(':');
    const dst = colonIdx >= 0 ? refspec.slice(colonIdx + 1) : refspec;
    if (!dst) return undefined;
    const normalizedBranch = dst.replace(/^refs\/heads\//u, '');
    branches.push(normalizedBranch);
  }

  if (branches.length === 0) {
    branches.push(undefined);
  }

  const repoLabel = repoPath ? path.basename(repoPath) : undefined;
  return branches.map((branch) => {
    const scopeKey = `remote_publish:git_push:${repoPath ?? '*'}:${remote ?? '*'}:${branch ?? '*'}`;
    const targetPart = remote
      ? branch
        ? `${remote}/${branch}`
        : remote
      : branch ?? 'default';
    const label = repoLabel ? `git push ${targetPart} (${repoLabel})` : `git push ${targetPart}`;
    return {
      matcher: 'git_push' as const,
      ...(repoPath ? { repoPath } : {}),
      ...(remote ? { remote } : {}),
      ...(branch ? { branch } : {}),
      scopeKey,
      label,
    };
  });
}

function extractSafeGrepomPushTarget(
  tokens: readonly string[],
  repoPath: string | undefined,
): DangerScopeTarget | undefined {
  let sawPush = false;
  let group: string | undefined;
  let repo: string | undefined;

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (FORBIDDEN_GREPOM_PUSH_FLAG_RE.test(tok)) return undefined;
    if (!sawPush && tok === 'push') {
      sawPush = true;
      continue;
    }
    if (tok.startsWith('-')) {
      if (SAFE_GREPOM_PUSH_BOOL_FLAGS.has(tok)) continue;
      if (SAFE_GREPOM_PUSH_VALUE_FLAGS.has(tok)) {
        if (i + 1 >= tokens.length) return undefined;
        const val = tokens[i + 1]!;
        if (
          !val ||
          val.startsWith('-') ||
          val.includes('://') ||
          val.includes('@') ||
          /^file:/iu.test(val)
        ) {
          return undefined;
        }
        if (tok === '-g' || tok === '--group') group = val;
        if (tok === '-r' || tok === '--repo') repo = val;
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
          if (flagName === '-g' || flagName === '--group') group = flagVal;
          if (flagName === '-r' || flagName === '--repo') repo = flagVal;
          continue;
        }
      }
      return undefined;
    }
    if (
      tok.startsWith(':') ||
      tok.startsWith('+') ||
      tok.includes('://') ||
      tok.includes('@') ||
      tok.includes('\\') ||
      /^file:/iu.test(tok)
    ) {
      return undefined;
    }
  }
  if (!sawPush) return undefined;
  const scopeKey = `remote_publish:grepom_push:${group ?? '*'}:${repo ?? '*'}`;
  const label = `grepom push${group ? ` -g ${group}` : ''}${repo ? ` -r ${repo}` : ''}`;
  return {
    matcher: 'grepom_push',
    ...(repoPath ? { repoPath } : {}),
    ...(group ? { remote: group } : {}),
    ...(repo ? { branch: repo } : {}),
    scopeKey,
    label,
  };
}

function isCommandAllowedUnderRemotePublishGrant(
  stmt: ParsedShellCommand,
  trackedCwd: string | undefined,
):
  | {
      readonly ok: true;
      readonly nextCwd?: string;
      readonly pushTargets?: readonly DangerScopeTarget[];
    }
  | { readonly ok: false } {
  const tokens = stmt.argv;
  if (tokens.length === 0) return { ok: false };
  const head = tokens[0]!;

  // Pipe consumers must be strictly read-only filters (never push/mutating commands)
  if (stmt.precededBy === '|') {
    if (stmt.inlineEnv) return { ok: false };
    return isSafeReadonlyFilterCommand(tokens) ? { ok: true } : { ok: false };
  }

  if (head === 'git' || head === '/usr/bin/git' || head === '/bin/git') {
    if (stmt.inlineEnv) return { ok: false };
    const { subcommand, subArgs, repoOverride } = extractGitSubcommand(tokens);
    if (!subcommand) return { ok: false };
    if (subcommand === 'push') {
      const targetRepoPath = repoOverride
        ? normalizeScopeRepoPath(repoOverride, trackedCwd)
        : normalizeScopeRepoPath(trackedCwd);
      const targets = extractSafeGitPushTargets(subArgs, targetRepoPath);
      if (!targets || targets.length === 0) return { ok: false };
      return { ok: true, pushTargets: targets };
    }
    if (SAFE_COMPANION_GIT_SUBCOMMANDS.has(subcommand)) {
      return { ok: true };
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
      return hasDangerousFlag ? { ok: false } : { ok: true };
    }
    if (
      subcommand === 'branch' &&
      !subArgs.some((a) => /^-[a-zA-Z]*[Df][a-zA-Z]*$/u.test(a) || a === '--force')
    ) {
      return { ok: true };
    }
    if (
      subcommand === 'worktree' &&
      !subArgs.some((a) => /^-[a-zA-Z]*f[a-zA-Z]*$/u.test(a) || a === '--force')
    ) {
      return { ok: true };
    }
    return { ok: false };
  }

  if (head === 'grepom') {
    if (stmt.inlineEnv) return { ok: false };
    const sub = tokens.slice(1).find((tok) => !tok.startsWith('-'));
    if (sub === 'push') {
      const target = extractSafeGrepomPushTarget(tokens, normalizeScopeRepoPath(trackedCwd));
      if (!target) return { ok: false };
      return { ok: true, pushTargets: [target] };
    }
    if (sub === 'scan' || sub === 'status') {
      return { ok: true };
    }
    return { ok: false };
  }

  if (head === 'cd') {
    if (stmt.inlineEnv) return { ok: false };
    const args = tokens.slice(1);
    const targetDir = args[0] === '--' ? args[1] : args[0];
    if (!targetDir || args.length > (args[0] === '--' ? 2 : 1)) {
      return args.length === 0 ? { ok: true } : { ok: false };
    }
    if (targetDir === '-' || targetDir.startsWith('-')) return { ok: false };
    const resolved = normalizeScopeRepoPath(targetDir, trackedCwd);
    return { ok: true, ...(resolved ? { nextCwd: resolved } : {}) };
  }

  if (SAFE_SIMPLE_INFO_COMMANDS.has(head)) {
    if (stmt.inlineEnv) return { ok: false };
    return { ok: true };
  }

  if (head === 'set') {
    if (stmt.inlineEnv) return { ok: false };
    return isSafeSetCommand(tokens) ? { ok: true } : { ok: false };
  }

  if (isSafeReadonlyFilterCommand(tokens)) {
    if (stmt.inlineEnv) return { ok: false };
    return { ok: true };
  }

  return { ok: false };
}

/**
 * Extracts verified, non-destructive `remote_publish` (`git_push` / `grepom_push`) targets from a
 * shell permission request via fail-closed AST auditing. Returns `undefined` if the command
 * contains any non-allowlisted subcommand, dynamic shell expansion, force/delete push flag, or
 * non-remote_publish dangerous rule hit.
 */
export function extractSafeRemotePublishScopes(
  request: Pick<PermissionRequest, 'toolName' | 'toolKind' | 'title' | 'input'>,
  cwd?: string,
): RemotePublishScopeExtraction | undefined {
  const allHits = assessAllDangerousActions(request, cwd ? { cwd } : undefined);
  if (allHits.length === 0) return undefined;
  for (const hit of allHits) {
    if (
      hit.category !== 'remote_publish' ||
      (hit.matcherId !== 'git_push' && hit.matcherId !== 'grepom_push')
    ) {
      return undefined;
    }
  }

  const kind = inferToolKind(request.toolName, request.toolKind);
  if (NON_EXECUTE_TOOL_KINDS_FOR_GRANT.has(kind)) {
    return undefined;
  }

  // Strictly extract shell command from executable input fields ONLY (NEVER fall back to display title).
  const commandText = extractShellCommandFromRequest(request, true);
  if (!commandText) return undefined;
  if (FORBIDDEN_GRANT_WRAPPER_RE.test(commandText)) return undefined;

  const parsed = parseShellCommandAst(commandText);
  if (!parsed.ok) return undefined;

  let trackedCwd = cwd ? path.resolve(cwd) : undefined;
  const targets: DangerScopeTarget[] = [];

  for (const stmt of parsed.statements) {
    if (stmt.kind === 'assignment') {
      continue;
    }
    const res = isCommandAllowedUnderRemotePublishGrant(stmt, trackedCwd);
    if (!res.ok) return undefined;
    if (res.nextCwd) {
      trackedCwd = res.nextCwd;
    }
    if (res.pushTargets) {
      targets.push(...res.pushTargets);
    }
  }

  if (targets.length === 0) return undefined;

  // Deduplicate by scopeKey while preserving order
  const deduped: DangerScopeTarget[] = [];
  const seen = new Set<string>();
  for (const t of targets) {
    if (seen.has(t.scopeKey)) continue;
    seen.add(t.scopeKey);
    deduped.push(t);
  }
  const displayScope =
    deduped.length === 1
      ? deduped[0]!.label
      : `${deduped[0]!.label} (+${deduped.length - 1})`;

  return { targets: deduped, displayScope };
}

function targetMatchesTurnDangerGrantScope(
  target: DangerScopeTarget,
  scope: TurnDangerGrantScope | undefined,
): boolean {
  if (!scope) return true;
  if (scope.repoPath) {
    const expectedRepo = path.resolve(scope.repoPath);
    if (!target.repoPath || path.resolve(target.repoPath) !== expectedRepo) {
      return false;
    }
  }
  if (scope.remote && target.remote !== scope.remote) {
    return false;
  }
  if (scope.branch && target.branch !== scope.branch) {
    return false;
  }
  return true;
}

function matchesTurnDangerGrantCommand(
  request: Pick<PermissionRequest, 'toolName' | 'toolKind' | 'title' | 'input'>,
  assessment: DangerousActionAssessment,
  allowedMatchers: readonly TurnDangerGrantMatcher[],
  cwd?: string,
  scope?: TurnDangerGrantScope,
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

  const extracted = extractSafeRemotePublishScopes(request, cwd);
  if (!extracted || extracted.targets.length === 0) return false;

  for (const target of extracted.targets) {
    if (!allowedMatchers.includes(target.matcher)) return false;
    if (!targetMatchesTurnDangerGrantScope(target, scope)) return false;
  }

  return true;
}

interface MutableTurnDangerGrant {
  readonly workSessionId: string;
  readonly category: 'remote_publish';
  readonly allowedMatchers: readonly TurnDangerGrantMatcher[];
  readonly scope?: TurnDangerGrantScope;
  readonly maxUses: number;
  usedCount: number;
  readonly expiresAt: number;
  readonly reason?: string;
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
export class TurnDangerGrantStore {
  private readonly grantsByWorkSession = new Map<string, MutableTurnDangerGrant[]>();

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
      const normalizedScope: TurnDangerGrantScope | undefined = spec.scope
        ? {
            ...(spec.scope.repoPath?.trim()
              ? { repoPath: path.resolve(spec.scope.repoPath.trim()) }
              : {}),
            ...(spec.scope.remote?.trim() ? { remote: spec.scope.remote.trim() } : {}),
            ...(spec.scope.branch?.trim() ? { branch: spec.scope.branch.trim() } : {}),
          }
        : undefined;
      normalized.push({
        workSessionId: trimmedId,
        category: 'remote_publish',
        allowedMatchers: matchers,
        ...(normalizedScope && Object.keys(normalizedScope).length > 0
          ? { scope: normalizedScope }
          : {}),
        maxUses,
        usedCount: 0,
        expiresAt: now + ttlMs,
        ...(spec.reason?.trim() ? { reason: spec.reason.trim() } : {}),
      });
    }

    if (normalized.length === 0) {
      this.grantsByWorkSession.delete(trimmedId);
      return [];
    }

    this.grantsByWorkSession.set(trimmedId, normalized);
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
          grant.scope,
        )
      ) {
        continue;
      }
      grant.usedCount += 1;
      const snapshot: TurnDangerGrant = { ...grant };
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

  clearWorkSessionGrants(workSessionId?: string): void {
    if (!workSessionId) {
      this.grantsByWorkSession.clear();
      return;
    }
    this.grantsByWorkSession.delete(workSessionId.trim());
  }
}

const TURN_FORCE_PUSH_PROHIBITION_RE =
  /(?:(?:禁止|严禁|切勿|不要|不用|不必|不需要|不需|不能|不可|不得|不应|不许|不准|暂不|先不|别(?!名|人|处|的|样|致)|勿|无需)\s*(?:强制\s*推送|强推|(?:使用\s*)?(?:force(?:[\s-]+push)?|--force(?:-with-lease)?\b))|\b(?:no|never|don'?t|do\s+not|without|avoid|forbid)\s+(?:use\s+|using\s+|run\s+|running\s+)?(?:force(?:d)?[\s-]+push(?:ing)?|--force(?:-with-lease)?(?:\s+push)?|force(?:\s+push)?)\b)/giu;

const TURN_PUSH_EN_NEGATION_RE =
  /\b(?:(?:without|never|not|avoid|cancel|forbid|defer|skip|hold\s+off(?:\s+on)?|manual(?:ly)?|don'?t|do\s+not)\s+(?:[^,.;:!?\n()]{0,40}\s+)?(?:run(?:ning)?\s+)?(?:git\s+|grepom\s+|remote\s+)?push(?:ing)?|no\s+(?!(?:regressions?|errors?|failures?|issues?|changes?|warnings?|conflicts?|bugs?|problems?|blockers?)\b)(?:[^,.;:!?\n()]{0,40}\s+)?(?:run(?:ning)?\s+)?(?:git\s+|grepom\s+|remote\s+)?push(?:ing)?|push(?:ing)?\s+manually|local[\s-]+only|commit[\s-]+only|only\s+commit)\b/iu;

const TURN_PUSH_ZH_NEGATION_RE =
  /(?:(?:禁止|严禁|切勿|拒绝|推迟|暂缓|勿|无需|不要|不用|不必|不需|不需要|不能|不可|不得|不应|不许|不准|暂不|先不|不推|不发|不提|不开|别(?!名|人|处|的|样|致))[^，,。；;！？!?\n()（）]*(?:推送|推(?:到|至)\s*(?:远端|远程|origin|upstream|remote|main|master|github|gitlab|主分支|分支|仓库)|推远端|推远程|推上去|推(?=$|[，,。；;！？!?\s、]|(?:了|吧|呢|啦|哈|哦|呀|嘛)(?=$|[，,。；;！？!?\s、])|代码|分支|改动|提交)|\b(?:git\s+|grepom\s+)?push\b)|(?:取消|手动|自行)\s*(?:本次|这次|当前|后续|自动|远端|远程|执行|进行|再|去|稍后)?\s*(?:推送|推(?:到|至)\s*(?:远端|远程|origin|upstream|remote|main|master|github|gitlab|主分支|分支|仓库)|推远端|推远程|推上去|推(?=$|[，,。；;！？!?\s、]|(?:了|吧|呢|啦|哈|哦|呀|嘛)(?=$|[，,。；;！？!?\s、])|代码|分支|改动|提交)|\b(?:git\s+|grepom\s+)?push\b)|(?:仅|只)[^，,。；;！？!?\n()（）]{0,6}(?:本地|提交|合入|合并))/iu;

const TURN_PUSH_NON_GIT_OBJECT_FOLLOW_RE =
  '(?!\\s*(?:消息|通知|邮件|短信|告警|事件|数据|服务|通道|接口|逻辑|配置|策略|模板|客户端|用户|前端))';

const TURN_EXPLICIT_GIT_REMOTE_PUSH_RE =
  /\b(?:git\s+push|grepom\s+push)\b|推(?:送)?(?:到|至)\s*(?:远端|远程|origin|upstream|remote|main|master|github|gitlab|主分支|分支|仓库)|推远端|推远程/iu;

const TURN_PUSH_POSITIVE_RE = new RegExp(
  [
    '\\b(?:git|grepom)\\s+push\\b',
    '\\bpush\\s+(?:to\\s+(?:origin|upstream|remote|main|master|github|gitlab)\\b|origin\\b|upstream\\b|remote\\b|changes?\\b|commits?\\b|branch\\b|main\\b|master\\b|it\\b|now\\b)',
    '\\b(?:commit|merge|scan|rebase|confirm(?:ed)?|approved?|yes|ok|okay|please)\\s+(?:and\\s+)?push\\b',
    '(?:确认|同意|批准|执行|直接|立即|继续|请)\\s*push\\b',
    '^\\s*(?:(?:yes|ok|okay|sure|confirm(?:ed)?|please)[,，\\s]*)?push\\s*[!！.。]*$',
    '推(?:送)?(?:到|至)\\s*(?:远端|远程|origin|upstream|remote|main|master|github|gitlab|主分支|分支|仓库)',
    '推远端|推远程|推上去',
    '推送\\s*(?:主分支|分支|改动|提交|代码|本地|远端|远程|main|master|origin)',
    `(?:提交|合入|合并|扫描|连带|一并|并|再|后|确认|同意|批准|执行|直接|立即|继续)\\s*推送${TURN_PUSH_NON_GIT_OBJECT_FOLLOW_RE}`,
    '(?:提交|合入|合并)并推',
    '^\\s*(?:(?:好|行|可以|嗯|确认|同意|ok|yes)[，,。\\s]*)?推送(?:吧|一下)?\\s*[!！.。]*$',
  ].join('|'),
  'iu',
);

const TURN_ISSUE_NEGATION_RE =
  /(?:仅沉淀知识|只沉淀知识|仅知识|只知识|仅记录本地|只记录本地|只记本地|仅记本地|仅本地|只本地|(?:禁止|严禁|切勿|拒绝|推迟|暂缓|跳过|勿|无需|不要|不用|不必|不需|不需要|不能|不可|不得|不应|不许|不准|暂不|先不|不提|不发|不开|别(?!名|人|处|的|样|致))[^，,。；;！？!?\n()（）]*(?:提(?:交)?|创建|发|上报|开)?\s*(?:(?:github|orc)\s+){0,2}issue|取消\s*(?:本次|这次|当前|后续|自动)?\s*(?:提(?:交)?|创建|发|上报|开)?\s*(?:(?:github|orc)\s+){0,2}issue|\b(?:skip|never|without|avoid|cancel|forbid|don'?t|do\s+not)\s+(?:[^,.;:!?\n()]{0,40}\s+)?(?:(?:filing|creating|submitting|opening)\s+)?(?:(?:github|orc)\s+){0,2}issues?\b|\bno\s+(?!(?:regressions?|errors?|failures?|changes?|warnings?|conflicts?|bugs?|problems?|blockers?)\b)(?:[^,.;:!?\n()]{0,40}\s+)?(?:(?:filing|creating|submitting|opening)\s+)?(?:(?:github|orc)\s+){0,2}issues?\b|\b(?:only\s+memory|memory[\s-]+only|local[\s-]+only)\b)/iu;

const TURN_ISSUE_POSITIVE_RE =
  /(?:(?:提交|创建|上报|(?:(?<![\p{Script=Han}])|(?<=请|确认|同意|直接|并|后|再|去|一并|顺便))提(?:一个)?)\s*(?:(?:github|orc)\s+){0,2}issues?\b|\b(?:(?:submit|create|file)\s+(?:a\s+|the\s+)?(?:(?:github|orc)\s+){0,2}issues?\b|open\s+(?:a\s+|the\s+)?(?:(?:github|orc)\s+){0,2}issues?\b(?!\s+(?:modal|link|page|tab|panel|drawer|dialog|list|url)\b))|\borc_github_issue\b|(?:执行|落实|应用|提交|确认|批准)(?:全部|所有|上述|以上)?(?:确认项|三合一|三轨|统一收尾)|(?:execute|apply|submit|confirm)\s+(?:all\s+)?(?:confirmed|approved)\s+(?:items|wrap))/iu;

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
  const hasExplicitSelection = Boolean(label || prompt || input.declaredTurnGrants !== undefined);

  // Fast declarative path: when a selected quick action explicitly declares `turnGrants`,
  // honor those grants directly (zero regex on label/prompt) while still failing closed on
  // any explicit negation in the user's own reply/extra note.
  if (input.declaredTurnGrants !== undefined) {
    const specs: TurnDangerGrantSpec[] = [];
    const cleanedUser = userMessage.replace(TURN_FORCE_PUSH_PROHIBITION_RE, ' ');
    const userNegatedPush =
      Boolean(cleanedUser) &&
      (TURN_PUSH_EN_NEGATION_RE.test(cleanedUser) || TURN_PUSH_ZH_NEGATION_RE.test(cleanedUser));
    if (input.declaredTurnGrants.includes('git_push') && !userNegatedPush) {
      specs.push({
        category: 'remote_publish',
        allowedMatchers: ['git_push', 'grepom_push'],
        maxUses: DEFAULT_TURN_DANGER_GRANT_MAX_USES,
        ttlMs: DEFAULT_TURN_DANGER_GRANT_TTL_MS,
        reason: `declared_action_grant:${label || 'delivery_push'}`,
      });
    }
    const userNegatedIssue = Boolean(userMessage) && TURN_ISSUE_NEGATION_RE.test(userMessage);
    if (input.declaredTurnGrants.includes('github_issue') && !userNegatedIssue) {
      specs.push({
        category: 'remote_publish',
        allowedMatchers: ['orc_github_issue_create'],
        maxUses: DEFAULT_TURN_DANGER_GRANT_MAX_USES,
        ttlMs: DEFAULT_TURN_DANGER_GRANT_TTL_MS,
        reason: `declared_action_grant:${label || 'github_issue_create'}`,
      });
    }
    return specs;
  }

  const allTexts = [label, prompt, userMessage].filter(Boolean);
  if (allTexts.length === 0) return [];

  if (!hasExplicitSelection) {
    if (input.sessionStatus !== undefined && input.sessionStatus !== 'waiting') {
      return [];
    }
    // Fail closed on long / multi-paragraph / code-fenced free-text prose so incidental mentions
    // of `git push` or `issue` never silently grant remote publish; runtime Danger Guard will prompt.
    if (
      userMessage.length > 220 ||
      userMessage.includes('```') ||
      userMessage.includes('\n\n') ||
      TURN_NON_CONFIRM_QUESTION_RE.test(userMessage)
    ) {
      return [];
    }
  }

  const combined = hasExplicitSelection ? `${label}\n${prompt}\n${userMessage}` : userMessage;
  const specs: TurnDangerGrantSpec[] = [];

  // 1. Git / grepom push grant (strictly blocked on any EN/ZH negation or non-git publish)
  // Strip force-push-only prohibitions so confirming normal fast-forward push still grants.
  const pushCheckTexts = allTexts.map((txt) =>
    txt.replace(TURN_FORCE_PUSH_PROHIBITION_RE, ' '),
  );
  const hasPushNegation = pushCheckTexts.some(
    (txt) => TURN_PUSH_EN_NEGATION_RE.test(txt) || TURN_PUSH_ZH_NEGATION_RE.test(txt),
  );
  if (!hasPushNegation) {
    const pushTexts = pushCheckTexts.map((txt) => txt.replace(/\bdocker\s+push\b/giu, ' '));
    const hasNonGitPublishOnly =
      TURN_NON_GIT_PUBLISH_RE.test(combined) &&
      !pushTexts.some((txt) => TURN_EXPLICIT_GIT_REMOTE_PUSH_RE.test(txt));
    if (pushTexts.some((txt) => TURN_PUSH_POSITIVE_RE.test(txt)) && !hasNonGitPublishOnly) {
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
  if (!hasIssueNegation && allTexts.some((txt) => TURN_ISSUE_POSITIVE_RE.test(txt))) {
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

export type InteractivePermissionAnswer = 'allow_once' | 'allow_kind' | 'allow_scope' | 'deny';

export type InteractivePermissionPrompt = (
  request: PermissionRequest,
  inferredKind: string,
  meta?: InteractivePermissionPromptMeta,
) => Promise<InteractivePermissionAnswer>;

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
const ALLOWED_SCOPED_DANGER_KEY_RE =
  /^remote_publish:(?:git_push|grepom_push):.+$/u;
const WILDCARD_ONLY_SCOPED_DANGER_KEYS = new Set([
  'remote_publish:git_push:*:*:*',
  'remote_publish:grepom_push:*:*',
]);

export class SessionApprovalStore {
  private readonly entries = new Map<string, SessionApprovalEntry>();
  private readonly scopedDangerEntries = new Map<string, SessionApprovalEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_SESSION_APPROVAL_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  get dangerScopeSize(): number {
    return this.scopedDangerEntries.size;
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
   * Checks a narrow, target-scoped `remote_publish` approval (e.g. `remote_publish:git_push:<repo>:<remote>:<branch>`).
   * Strictly isolated from `allow_kind` (`grant()`/`has()`), never accepts broad `danger:*` or wildcard-all scopes.
   */
  hasDangerScope(scope: ApprovalScope | undefined, dangerScopeKey: string): boolean {
    const trimmed = dangerScopeKey.trim();
    if (
      !trimmed ||
      !ALLOWED_SCOPED_DANGER_KEY_RE.test(trimmed) ||
      WILDCARD_ONLY_SCOPED_DANGER_KEYS.has(trimmed)
    ) {
      return false;
    }
    return this.scopedDangerEntries.has(this.buildKey(scope, trimmed));
  }

  /**
   * Records a narrow, target-scoped `remote_publish` approval for the active session/workSession.
   * Rejects any non-`remote_publish` key or wildcard-all scope.
   */
  grantDangerScope(scope: ApprovalScope | undefined, dangerScopeKey: string): boolean {
    const trimmed = dangerScopeKey.trim();
    if (
      !trimmed ||
      !ALLOWED_SCOPED_DANGER_KEY_RE.test(trimmed) ||
      WILDCARD_ONLY_SCOPED_DANGER_KEYS.has(trimmed)
    ) {
      return false;
    }
    const key = this.buildKey(scope, trimmed);
    if (this.scopedDangerEntries.has(key)) {
      this.scopedDangerEntries.delete(key);
    } else if (this.scopedDangerEntries.size >= this.maxEntries) {
      const oldestKey = this.scopedDangerEntries.keys().next().value;
      if (oldestKey !== undefined) {
        this.scopedDangerEntries.delete(oldestKey);
      }
    }
    this.scopedDangerEntries.set(key, {
      scopeKey: key,
      ...(scope?.workSessionId ? { workSessionId: scope.workSessionId } : {}),
      ...(scope?.sessionId ? { sessionId: scope.sessionId } : {}),
      kind: trimmed,
    });
    return true;
  }

  /**
   * Clears cached approvals matching either `workSessionId` OR `sessionId`
   * (or clears all cached approvals when omitted).
   */
  clear(scopeIdOrAll?: string): void {
    if (!scopeIdOrAll) {
      this.entries.clear();
      this.scopedDangerEntries.clear();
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
    for (const [key, entry] of this.scopedDangerEntries.entries()) {
      if (
        key.startsWith(prefix) ||
        entry.workSessionId === scopeIdOrAll ||
        entry.sessionId === scopeIdOrAll
      ) {
        this.scopedDangerEntries.delete(key);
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
    eligibleRemotePublishScopes?: RemotePublishScopeExtraction,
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
    if (answer === 'allow_scope') {
      const optionId = matchOptionId(request, 'allow_once');
      if (
        assessment.category === 'remote_publish' &&
        eligibleRemotePublishScopes &&
        eligibleRemotePublishScopes.targets.length > 0 &&
        options.approvalStore
      ) {
        let allGranted = true;
        for (const target of eligibleRemotePublishScopes.targets) {
          if (!options.approvalStore.grantDangerScope(approvalScope, target.scopeKey)) {
            allGranted = false;
          }
        }
        if (allGranted) {
          return {
            outcome: 'allow',
            ...(optionId ? { optionId } : {}),
            reason: `user_allowed_dangerous_scope:${assessment.category}`,
          };
        }
      }
      // Non-eligible danger action: fail closed to single-use allow_once without caching.
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: `user_allowed_dangerous_once:${assessment.category}`,
      };
    }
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
    const extractedScopes =
      assessment.category === 'remote_publish'
        ? extractSafeRemotePublishScopes(request, options.cwd)
        : undefined;
    if (
      extractedScopes &&
      extractedScopes.targets.length > 0 &&
      options.approvalStore &&
      extractedScopes.targets.every((target) =>
        options.approvalStore!.hasDangerScope(approvalScope, target.scopeKey),
      )
    ) {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: `session_allowed_danger_scope:${assessment.category}`,
      };
    }
    return promptDangerousAction(request, assessment, extractedScopes);
  };

  const MANDATORY_VERIFICATION_GATE_REASON_KEYS = new Set([
    'danger.reason.waiveReviewFinding',
    'danger.reason.incompleteSessionClosure',
  ]);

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
    const deterministic = assessDangerousAction(
      request,
      options.cwd ? { cwd: options.cwd } : undefined,
    );
    // Verification-gate waivers and incomplete closures always require explicit user confirmation,
    // even when dangerGuard=false, because execution records user-authorized overrides.
    if (deterministic && MANDATORY_VERIFICATION_GATE_REASON_KEYS.has(deterministic.reasonKey)) {
      return deterministic;
    }
    if (!dangerGuardEnabled) return undefined;
    if (
      pluginInfo &&
      (pluginInfo.tier === 'readonly' ||
        pluginInfo.tier === 'tracking' ||
        pluginInfo.isReadOnlyOrcCmd)
    ) {
      return undefined;
    }
    if (deterministic) return deterministic;
    if (pluginInfo?.tier === 'orchestrator_plan') {
      return undefined;
    }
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
      if (pluginInfo.tier === 'orchestrator_plan') {
        const danger = await detectDangerousAction(request, signal, pluginInfo);
        if (danger) {
          return evaluateDangerDecision(request, danger);
        }
      }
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
      if (pluginInfo.tier === 'orchestrator_plan') {
        const danger = await detectDangerousAction(request, signal, pluginInfo);
        if (danger) {
          return evaluateDangerDecision(request, danger);
        }
      }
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

export interface RawDeniedPermissionLike {
  readonly requestId?: string;
  readonly toolName?: string;
  readonly toolTitle?: string;
  readonly title?: string;
  readonly commandSummary?: string;
  readonly reason?: string;
}

/**
 * Normalizes a raw permission denial reason string into a coarse, stable category
 * suitable for Layer 3 task metadata.
 */
export function normalizeTaskPermissionDenialReason(
  rawReason?: string,
): TaskPermissionDenialReason {
  const lower = (rawReason ?? '').trim().toLowerCase();
  if (
    lower.startsWith('user_denied') ||
    lower === 'approval_wait_timeout' ||
    /denied\s+by\s+user|user\s+denied/iu.test(lower)
  ) {
    return 'user_denied';
  }
  if (lower === 'non_interactive_ask_denied') {
    return 'non_interactive';
  }
  return 'policy_denied';
}

/**
 * Converts raw denied permission records into deduplicated, redacted structured
 * `TaskPermissionDenial` entries. Returns `undefined` when empty.
 */
export function normalizeTaskPermissionDenials(
  items: readonly RawDeniedPermissionLike[] | undefined,
): readonly TaskPermissionDenial[] | undefined {
  if (!items || items.length === 0) return undefined;
  const out: TaskPermissionDenial[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const rawTool = (item.toolName ?? '').trim();
    const tool = rawTool ? redactPermissionSummary(rawTool, 120) : 'unknown';
    const rawCmd = (item.commandSummary ?? item.toolTitle ?? item.title ?? '').trim();
    const command = rawCmd
      ? redactPermissionSummary(rawCmd, MAX_PERMISSION_SUMMARY_CHARS)
      : undefined;
    const rawReasonTrimmed = (item.reason ?? '').trim();
    const rawReason = rawReasonTrimmed
      ? redactPermissionSummary(rawReasonTrimmed, 240)
      : undefined;
    const reason = normalizeTaskPermissionDenialReason(rawReasonTrimmed);
    const requestId = item.requestId?.trim() || undefined;
    const reqKey = requestId ? `req:${requestId}` : undefined;
    const sigKey = `sig:${tool.toLowerCase()}|${(command ?? '').toLowerCase()}|${reason}|${(rawReason ?? '').toLowerCase()}`;
    if ((reqKey && seen.has(reqKey)) || seen.has(sigKey)) continue;
    if (reqKey) seen.add(reqKey);
    seen.add(sigKey);
    out.push({
      tool,
      ...(command ? { command } : {}),
      reason,
      ...(rawReason ? { rawReason } : {}),
      ...(requestId ? { requestId } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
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

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import { captureWorkspaceSnapshotSync } from '../adapters/git/workspace-snapshot.js';
import { redactCapabilityText } from '../domain/capability-contracts.js';
import {
  resolveIncrementalVerifyEnabled,
  resolvePartialRerunEnabled,
  resolveStandardCheckEnabled,
} from '../domain/efficiency-flags.js';
import {
  createPermissionPolicyHandler,
  redactPermissionSummary,
} from '../domain/permission-policy.js';
import { resolveEffectiveRolePermission } from '../domain/roles.js';
import {
  detectExternalSideEffect,
  extractStructuredFailureEvidence,
  formatStandardCheckFailureDetail,
  type StructuredFailureEvidence,
} from '../domain/tool-error-summary.js';
import type {
  PermissionMode,
  SessionTask,
  SpecialistRoleId,
  TurnDangerGrantStore,
} from '../domain/types.js';
import type { RuntimeErrorLogger } from './issue-log-service.js';

export type StandardCheckTemplateId =
  | 'tsc_noemit'
  | 'vitest_run'
  | 'git_readonly_inspect'
  | 'eslint_readonly'
  | 'go_test_vet'
  | 'node_check_syntax'
  | 'secret_scan'
  | 'git_delivery_audit'
  | 'build_check';

export interface StandardCheckSpec {
  readonly templateId: StandardCheckTemplateId;
  readonly args?: readonly string[];
  /** Relative working directory inside workspace root (defaults to workspace root). */
  readonly relativeCwd?: string;
  /** Explicit workspace-relative input files for B4 complete input proof. */
  readonly inputFiles?: readonly string[];
  /** Optional explicit timeout in ms (capped at MAX_STANDARD_CHECK_TIMEOUT_MS). */
  readonly timeoutMs?: number;
  /** Optional explicit max captured log bytes (capped at MAX_STANDARD_CHECK_OUTPUT_BYTES). */
  readonly maxOutputBytes?: number;
  /** Force complete fresh execution, bypassing in-flight merge and session cache (mandatory for final verification). */
  readonly forceFullVerify?: boolean;
  /** Marks this check as final delivery verification (always enforces forceFullVerify=true). */
  readonly isFinalVerification?: boolean;
  /** Explicit safe env overrides (non-secret keys only) included in env fingerprint. */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export type StandardCheckParseResult =
  | { readonly kind: 'matched'; readonly spec: StandardCheckSpec }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly reason: string };

export interface StandardCheckResourceBounds {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export interface VerificationInputFingerprint {
  readonly fingerprint: string;
  readonly proofComplete: boolean;
  readonly missingProofReason?: string;
  readonly worktreeRealPath: string;
  readonly inputFileCount: number;
  readonly lockfileHash: string;
  readonly configHash: string;
  readonly gitStateHash: string;
  readonly toolVersion: string;
  readonly envFingerprint: string;
  readonly argsDigest: string;
}

export interface StandardCheckProcessInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

export interface StandardCheckProcessOutput {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

export type StandardCheckProcessRunner = (
  input: StandardCheckProcessInput,
) => Promise<StandardCheckProcessOutput>;

export interface StandardCheckExecutionContext {
  readonly workSessionId: string;
  readonly domainId: string;
  readonly workspaceRoot: string;
  readonly permissionMode: PermissionMode;
  readonly effectiveRoleId?: SpecialistRoleId;
  readonly isWorkspaceReadOnly?: boolean;
  readonly turnDangerGrants?: TurnDangerGrantStore;
  readonly onAskPermission?: InteractivePermissionPrompt;
  readonly signal?: AbortSignal;
  /** Override tool version probe for deterministic testing. */
  readonly toolVersionOverride?: string;
}

export interface StandardCheckExecutionResult {
  readonly status: 'passed' | 'failed' | 'denied' | 'unknown' | 'disabled';
  readonly executed: boolean;
  readonly templateId?: StandardCheckTemplateId;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly resourceBounds: StandardCheckResourceBounds;
  readonly redactedLog: string;
  /** Full tail-retained redacted log before display truncation, for failure parsing and persistence. */
  readonly fullRedactedLog?: string;
  readonly reason?: string;
  readonly fingerprint?: VerificationInputFingerprint;
  readonly cacheHit: boolean;
  readonly dedupedInFlight: boolean;
  readonly forcedFullVerify: boolean;
  readonly changedDuringRun?: boolean;
  /** Phase 3 B5: structured failure evidence extracted when check fails. */
  readonly failureEvidence?: StructuredFailureEvidence;
}

export class PartialRerunSideEffectBlockedError extends Error {
  readonly code = 'PARTIAL_RERUN_SIDE_EFFECT_BLOCKED';
  readonly reason: string;

  constructor(reason: string) {
    super(`Auto-replay blocked due to external side effects: ${reason}`);
    this.name = 'PartialRerunSideEffectBlockedError';
    this.reason = reason;
  }
}

export type PartialRerunStageKind = 'targeted' | 'related' | 'full';

export interface PartialRerunStage {
  readonly kind: PartialRerunStageKind;
  readonly label: string;
  readonly spec: StandardCheckSpec;
  readonly description: string;
}

export interface PartialRerunPlan {
  readonly mode: 'staged_partial' | 'fallback_full' | 'blocked_side_effect' | 'disabled_full';
  readonly reason: string;
  readonly evidence: StructuredFailureEvidence;
  readonly stages: readonly PartialRerunStage[];
}

export interface PlanPartialRerunOptions {
  readonly originalSpec: StandardCheckSpec;
  readonly workspaceRoot: string;
  readonly failureEvidence?: StructuredFailureEvidence;
  readonly failureOutput?: string;
  readonly originalCommand?: string;
  readonly taskObjective?: string;
  readonly relatedFiles?: readonly string[];
  readonly diffFiles?: readonly string[];
  readonly logRefId?: string;
  readonly logPath?: string;
  readonly partialRerunEnabled?: boolean;
}

export interface PartialRerunStageExecution {
  readonly kind: PartialRerunStageKind;
  readonly label: string;
  readonly result: StandardCheckExecutionResult;
}

export interface PartialRerunExecutionResult {
  readonly status: 'passed' | 'failed' | 'denied' | 'blocked_side_effect' | 'disabled';
  readonly plan: PartialRerunPlan;
  readonly stages: readonly PartialRerunStageExecution[];
  readonly failedStage?: PartialRerunStageKind;
  readonly finalFullCheckExecuted: boolean;
  readonly finalFullCheckPassed: boolean;
  readonly latestFailureEvidence?: StructuredFailureEvidence;
  readonly reason?: string;
}

export interface StandardCheckExecutorOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly standardCheckEnabled?: boolean;
  readonly incrementalVerifyEnabled?: boolean;
  readonly partialRerunEnabled?: boolean;
  readonly processRunner?: StandardCheckProcessRunner;
  readonly issueLog?: RuntimeErrorLogger;
}

export const DEFAULT_STANDARD_CHECK_TIMEOUT_MS = 60_000;
export const MAX_STANDARD_CHECK_TIMEOUT_MS = 180_000;
export const DEFAULT_STANDARD_CHECK_OUTPUT_BYTES = 64 * 1024;
export const MAX_STANDARD_CHECK_OUTPUT_BYTES = 256 * 1024;
const MAX_PROOF_FILE_BYTES = 512 * 1024;
const MAX_AUTO_DISCOVERED_INPUT_FILES = 400;

const SHELL_METACHAR_RE = /[;&|`$<>\\\r\n\0]/u;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;
const SAFE_FLAG_VALUE_RE = /^[A-Za-z0-9._/@:=,+*?-]+$/u;
const SAFE_TEST_NAME_PATTERN_RE = /^[A-Za-z0-9 ._:/@()[\]|+?^$-]+$/u;

const FORBIDDEN_COMMIT_PUSH_DEPLOY_RE =
  /\b(?:commit|push|deploy|publish|release|reset|checkout|clean|rebase|merge|cherry-pick|tag|rm|mv|chmod|chown|sudo|curl|wget)\b/iu;

function isLikelyRepoFilePath(token: string): boolean {
  if (!token || token.startsWith('-')) return false;
  return token.includes('/') || /\.[A-Za-z0-9]{1,8}$/u.test(token);
}

/**
 * Checks template arguments for forbidden mutating/publish/deploy command tokens while
 * avoiding false positives on contained repo file paths (e.g. `tests/s261-push-lock.test.ts`,
 * `tsconfig.release.json`) and test-name filter patterns (`-t` / `--testNamePattern`, `-run`).
 * Mutating git templates (`git_readonly_inspect`, `git_delivery_audit`) remain strictly blocked
 * on every argument position.
 */
function findForbiddenArgToken(
  templateId: StandardCheckTemplateId,
  args: readonly string[],
): string | undefined {
  if (templateId === 'git_readonly_inspect' || templateId === 'git_delivery_audit') {
    for (const arg of args) {
      if (FORBIDDEN_COMMIT_PUSH_DEPLOY_RE.test(arg)) return arg;
    }
    return undefined;
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (templateId === 'vitest_run' && (arg === '-t' || arg === '--testNamePattern')) {
      i += 1;
      continue;
    }
    if (templateId === 'go_test_vet' && arg === '-run') {
      i += 1;
      continue;
    }
    if (
      (templateId === 'tsc_noemit' || templateId === 'build_check') &&
      (arg === '-p' || arg === '--project')
    ) {
      const next = args[i + 1];
      if (next !== undefined) {
        if (!isLikelyRepoFilePath(next) && FORBIDDEN_COMMIT_PUSH_DEPLOY_RE.test(next)) {
          return next;
        }
        i += 1;
      }
      continue;
    }
    if (templateId === 'secret_scan' && (arg === '-p' || arg === '--path' || arg === '--files')) {
      const next = args[i + 1];
      if (next !== undefined) {
        const parts = arg === '--files' ? next.split(',').filter(Boolean) : [next];
        for (const part of parts) {
          if (part !== '.' && !isLikelyRepoFilePath(part) && FORBIDDEN_COMMIT_PUSH_DEPLOY_RE.test(part)) {
            return part;
          }
        }
        i += 1;
      }
      continue;
    }

    const acceptsPositionalPaths =
      templateId === 'vitest_run' ||
      templateId === 'node_check_syntax' ||
      templateId === 'eslint_readonly' ||
      templateId === 'secret_scan' ||
      (templateId === 'go_test_vet' && i > 0);
    if (acceptsPositionalPaths && isLikelyRepoFilePath(arg)) {
      continue;
    }

    if (FORBIDDEN_COMMIT_PUSH_DEPLOY_RE.test(arg)) {
      return arg;
    }
  }
  return undefined;
}

const FORBIDDEN_SCRIPT_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'make', 'just', 'sh', 'bash', 'zsh', 'dash']);

const ALLOWED_SAFE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'TZ',
  'NODE_ENV',
  'CI',
  'FORCE_COLOR',
  'NO_COLOR',
  'TERM',
  'GOPATH',
  'GOROOT',
  'GOCACHE',
  'GOMODCACHE',
]);

const SECRET_ENV_KEY_RE =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE|CERT|AWS_|OPENAI_|ANTHROPIC_|GEMINI_|GITHUB_)/iu;

const FORBIDDEN_EXTRA_ENV_KEY_RE =
  /^(?:PATH|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_.*|GIT_.*|BASH_ENV|ENV|ZDOTDIR|IFS|SHELL|SHELLOPTS|PS4|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT|GOFLAGS|GOCACHE|GOPATH|GOROOT|HOME|USER|LOGNAME|TMPDIR|TEMP|TMP)$/iu;

const LOCKFILE_CANDIDATES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lockb',
  'go.sum',
  'Cargo.lock',
  'poetry.lock',
] as const;

const CONFIG_CANDIDATES = [
  'package.json',
  'tsconfig.json',
  'tsconfig.build.json',
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.js',
  'vitest.config.mjs',
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.ts',
  '.eslintrc.json',
  '.eslintrc.cjs',
  'go.mod',
] as const;

const ALLOWED_CHECK_ROLES = new Set<SpecialistRoleId>([
  'explorer',
  'oracle',
  'reviewer',
  'designer',
  'fixer',
  'helper',
]);

function isPathWithinRoot(realRoot: string, realTarget: string, allowEqual = false): boolean {
  const rel = path.relative(realRoot, realTarget);
  if (!rel) return allowEqual;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveContainedPath(
  workspaceRoot: string,
  rawTarget: string,
  options: { readonly allowEqual?: boolean; readonly mustExist?: boolean } = {},
): { readonly ok: true; readonly realPath: string; readonly relativePath: string } | { readonly ok: false; readonly reason: string } {
  const trimmed = rawTarget.trim();
  if (!trimmed || SHELL_METACHAR_RE.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, reason: `Invalid or unsafe path argument: '${rawTarget}'` };
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(workspaceRoot));
  } catch {
    return { ok: false, reason: `Workspace root '${workspaceRoot}' does not exist.` };
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed);

  if (
    !isPathWithinRoot(resolvedRoot, candidate, options.allowEqual) &&
    !isPathWithinRoot(realRoot, candidate, options.allowEqual)
  ) {
    return { ok: false, reason: `Path '${rawTarget}' escapes workspace root.` };
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    if (options.mustExist) {
      return { ok: false, reason: `Path '${rawTarget}' does not exist inside workspace.` };
    }
    const rel = path.relative(resolvedRoot, candidate).split(path.sep).join('/');
    return { ok: true, realPath: candidate, relativePath: rel || '.' };
  }

  if (!isPathWithinRoot(realRoot, realTarget, options.allowEqual)) {
    return { ok: false, reason: `Symlink '${rawTarget}' resolves outside workspace root.` };
  }

  const relativePath = path.relative(realRoot, realTarget).split(path.sep).join('/') || '.';
  return { ok: true, realPath: realTarget, relativePath };
}

function resolveLocalBin(workspaceRoot: string, binName: string): string {
  const localBin = path.join(path.resolve(workspaceRoot), 'node_modules', '.bin', binName);
  try {
    if (fs.existsSync(localBin) && fs.statSync(localBin).isFile()) {
      return localBin;
    }
  } catch {
    // Fall back to PATH binary name
  }
  return binName;
}

interface ValidatedCommandPlan {
  readonly command: string;
  readonly displayCommand: string;
  readonly args: readonly string[];
  readonly cwdRealPath: string;
  readonly cwdRelative: string;
  readonly referencedFiles: readonly string[];
}

function validateAndBuildCommandPlan(
  workspaceRoot: string,
  spec: StandardCheckSpec,
): { readonly ok: true; readonly plan: ValidatedCommandPlan } | { readonly ok: false; readonly reason: string } {
  const cwdCheck = resolveContainedPath(workspaceRoot, spec.relativeCwd ?? '.', {
    allowEqual: true,
    mustExist: true,
  });
  if (!cwdCheck.ok) {
    return cwdCheck;
  }
  try {
    if (!fs.statSync(cwdCheck.realPath).isDirectory()) {
      return { ok: false, reason: `Working directory '${spec.relativeCwd ?? '.'}' is not a directory.` };
    }
  } catch {
    return { ok: false, reason: `Working directory '${spec.relativeCwd ?? '.'}' is inaccessible.` };
  }

  const rawArgs = spec.args ?? [];
  for (const arg of rawArgs) {
    if (typeof arg !== 'string' || !arg.trim()) {
      return { ok: false, reason: 'Empty or non-string argument is forbidden.' };
    }
    if (SHELL_METACHAR_RE.test(arg) || CONTROL_CHAR_RE.test(arg)) {
      return { ok: false, reason: `Shell metacharacter or control character forbidden in arg '${arg}'.` };
    }
  }

  const referencedFiles: string[] = [];
  const toWorkspaceRel = (cwdRelativeFile: string): string => {
    if (cwdCheck.relativePath === '.') return cwdRelativeFile;
    if (cwdRelativeFile === '.') return cwdCheck.relativePath;
    return path.posix.join(cwdCheck.relativePath, cwdRelativeFile);
  };

  switch (spec.templateId) {
    case 'tsc_noemit': {
      const normalizedArgs: string[] = [];
      let sawNoEmit = false;
      for (let i = 0; i < rawArgs.length; i += 1) {
        const a = rawArgs[i]!;
        if (a === '--noEmit') {
          sawNoEmit = true;
          normalizedArgs.push(a);
          continue;
        }
        if (a === '--pretty') {
          const val = rawArgs[i + 1];
          if (val !== 'false' && val !== 'true') {
            return { ok: false, reason: `Invalid --pretty value '${val ?? ''}'.` };
          }
          normalizedArgs.push(a, val);
          i += 1;
          continue;
        }
        if (a === '-p' || a === '--project') {
          const proj = rawArgs[i + 1];
          if (!proj) return { ok: false, reason: 'Missing value after --project.' };
          const pCheck = resolveContainedPath(cwdCheck.realPath, proj, { mustExist: true });
          if (!pCheck.ok) return pCheck;
          if (!pCheck.relativePath.endsWith('.json')) {
            return { ok: false, reason: `tsc --project must target a .json file, got '${proj}'.` };
          }
          referencedFiles.push(toWorkspaceRel(pCheck.relativePath));
          normalizedArgs.push('--project', pCheck.relativePath);
          i += 1;
          continue;
        }
        return {
          ok: false,
          reason: `Disallowed tsc flag '${a}' (only --noEmit, --project <json>, --pretty allowed).`,
        };
      }
      if (!sawNoEmit) {
        normalizedArgs.unshift('--noEmit');
      }
      const cmd = resolveLocalBin(workspaceRoot, 'tsc');
      return {
        ok: true,
        plan: {
          command: cmd,
          displayCommand: `tsc ${normalizedArgs.join(' ')}`,
          args: normalizedArgs,
          cwdRealPath: cwdCheck.realPath,
          cwdRelative: cwdCheck.relativePath,
          referencedFiles,
        },
      };
    }

    case 'vitest_run': {
      const normalizedArgs: string[] = ['run'];
      let i = rawArgs[0] === 'run' ? 1 : 0;
      for (; i < rawArgs.length; i += 1) {
        const a = rawArgs[i]!;
        if (a === '-t' || a === '--testNamePattern') {
          const pat = rawArgs[i + 1];
          if (!pat || !SAFE_TEST_NAME_PATTERN_RE.test(pat)) {
            return { ok: false, reason: `Invalid testNamePattern '${pat ?? ''}'.` };
          }
          normalizedArgs.push('-t', pat);
          i += 1;
          continue;
        }
        if (a === '--reporter=default' || a === '--reporter=verbose' || a === '--reporter=basic') {
          normalizedArgs.push(a);
          continue;
        }
        if (a === '--bail') {
          const val = rawArgs[i + 1];
          if (!val || !/^\d+$/u.test(val)) {
            return { ok: false, reason: `Invalid --bail value '${val ?? ''}'.` };
          }
          normalizedArgs.push('--bail', val);
          i += 1;
          continue;
        }
        if (a.startsWith('-')) {
          return {
            ok: false,
            reason: `Disallowed vitest flag '${a}' (write/watch/snapshot/config flags are forbidden).`,
          };
        }
        const fCheck = resolveContainedPath(cwdCheck.realPath, a, { mustExist: true });
        if (!fCheck.ok) return fCheck;
        referencedFiles.push(toWorkspaceRel(fCheck.relativePath));
        normalizedArgs.push(fCheck.relativePath);
      }
      const cmd = resolveLocalBin(workspaceRoot, 'vitest');
      return {
        ok: true,
        plan: {
          command: cmd,
          displayCommand: `vitest ${normalizedArgs.join(' ')}`,
          args: normalizedArgs,
          cwdRealPath: cwdCheck.realPath,
          cwdRelative: cwdCheck.relativePath,
          referencedFiles,
        },
      };
    }

    case 'git_readonly_inspect': {
      const sub = rawArgs[0];
      const rest = rawArgs.slice(1);
      if (sub === 'status') {
        const allowed = new Set(['--porcelain', '-sb', '--short', '--branch']);
        for (const f of rest) {
          if (!allowed.has(f)) {
            return { ok: false, reason: `Disallowed git status arg '${f}'.` };
          }
        }
        const args = rest.length > 0 ? ['status', ...rest] : ['status', '--porcelain'];
        return {
          ok: true,
          plan: {
            command: 'git',
            displayCommand: `git ${args.join(' ')}`,
            args,
            cwdRealPath: cwdCheck.realPath,
            cwdRelative: cwdCheck.relativePath,
            referencedFiles,
          },
        };
      }
      if (sub === 'diff') {
        const allowed = new Set(['--stat', '--name-only', '--cached', '--staged', '--check']);
        for (const f of rest) {
          if (!allowed.has(f)) {
            return { ok: false, reason: `Disallowed git diff arg '${f}'.` };
          }
        }
        const args = rest.length > 0 ? ['diff', ...rest] : ['diff', '--stat'];
        return {
          ok: true,
          plan: {
            command: 'git',
            displayCommand: `git ${args.join(' ')}`,
            args,
            cwdRealPath: cwdCheck.realPath,
            cwdRelative: cwdCheck.relativePath,
            referencedFiles,
          },
        };
      }
      if (sub === 'rev-parse' && rest.length <= 2 && rest.every((r) => r === '--short' || r === 'HEAD')) {
        const args = rest.length > 0 ? ['rev-parse', ...rest] : ['rev-parse', '--short', 'HEAD'];
        return {
          ok: true,
          plan: {
            command: 'git',
            displayCommand: `git ${args.join(' ')}`,
            args,
            cwdRealPath: cwdCheck.realPath,
            cwdRelative: cwdCheck.relativePath,
            referencedFiles,
          },
        };
      }
      return {
        ok: false,
        reason: `Disallowed git subcommand '${sub ?? ''}' (only readonly status/diff/rev-parse HEAD allowed).`,
      };
    }

    case 'eslint_readonly': {
      const normalizedArgs: string[] = ['--no-cache'];
      for (const a of rawArgs) {
        if (a === '--no-cache') continue;
        if (a === '--quiet' || a === '--max-warnings=0') {
          normalizedArgs.push(a);
          continue;
        }
        if (a.startsWith('-')) {
          return {
            ok: false,
            reason: `Disallowed eslint flag '${a}' (--fix, --output-file, --plugin, etc. are forbidden).`,
          };
        }
        const fCheck = resolveContainedPath(cwdCheck.realPath, a, { mustExist: true });
        if (!fCheck.ok) return fCheck;
        referencedFiles.push(toWorkspaceRel(fCheck.relativePath));
        normalizedArgs.push(fCheck.relativePath);
      }
      if (referencedFiles.length === 0) {
        return { ok: false, reason: 'eslint_readonly requires at least one workspace-relative target path.' };
      }
      const cmd = resolveLocalBin(workspaceRoot, 'eslint');
      return {
        ok: true,
        plan: {
          command: cmd,
          displayCommand: `eslint ${normalizedArgs.join(' ')}`,
          args: normalizedArgs,
          cwdRealPath: cwdCheck.realPath,
          cwdRelative: cwdCheck.relativePath,
          referencedFiles,
        },
      };
    }

    case 'go_test_vet': {
      const sub = rawArgs[0];
      if (sub !== 'vet' && sub !== 'test') {
        return { ok: false, reason: `Disallowed go subcommand '${sub ?? ''}' (only vet or test allowed).` };
      }
      const normalizedArgs: string[] = [sub];
      for (let i = 1; i < rawArgs.length; i += 1) {
        const a = rawArgs[i]!;
        if (sub === 'test' && (a === '-count=1' || a === '-v' || a === '-race')) {
          normalizedArgs.push(a);
          continue;
        }
        if (sub === 'test' && a === '-run') {
          const pat = rawArgs[i + 1];
          if (!pat || !SAFE_FLAG_VALUE_RE.test(pat)) {
            return { ok: false, reason: `Invalid go test -run pattern '${pat ?? ''}'.` };
          }
          normalizedArgs.push('-run', pat);
          i += 1;
          continue;
        }
        if (a.startsWith('-')) {
          return { ok: false, reason: `Disallowed go ${sub} flag '${a}'.` };
        }
        if (a === './...' || (/^\.\/[A-Za-z0-9._/-]+(?:\/\.\.\.)?$/u.test(a) && !a.includes('..'))) {
          normalizedArgs.push(a);
          continue;
        }
        return { ok: false, reason: `Invalid Go package pattern '${a}' (must stay inside workspace).` };
      }
      if (normalizedArgs.length === 1) {
        normalizedArgs.push('./...');
      }
      return {
        ok: true,
        plan: {
          command: 'go',
          displayCommand: `go ${normalizedArgs.join(' ')}`,
          args: normalizedArgs,
          cwdRealPath: cwdCheck.realPath,
          cwdRelative: cwdCheck.relativePath,
          referencedFiles,
        },
      };
    }

    case 'node_check_syntax': {
      const targets = rawArgs.filter((a) => a !== '--check');
      if (targets.length !== 1) {
        return { ok: false, reason: 'node_check_syntax requires exactly one JS/MJS/CJS file path.' };
      }
      const target = targets[0]!;
      if (target.startsWith('-')) {
        return { ok: false, reason: `Disallowed node flag '${target}' (only --check <file> allowed).` };
      }
      const fCheck = resolveContainedPath(cwdCheck.realPath, target, { mustExist: true });
      if (!fCheck.ok) return fCheck;
      if (!/\.(?:js|mjs|cjs)$/iu.test(fCheck.relativePath)) {
        return { ok: false, reason: `node_check_syntax only supports .js/.mjs/.cjs files, got '${target}'.` };
      }
      referencedFiles.push(toWorkspaceRel(fCheck.relativePath));
      return {
        ok: true,
        plan: {
          command: process.execPath,
          displayCommand: `node --check ${fCheck.relativePath}`,
          args: ['--check', fCheck.relativePath],
          cwdRealPath: cwdCheck.realPath,
          cwdRelative: cwdCheck.relativePath,
          referencedFiles,
        },
      };
    }

    case 'secret_scan': {
      const safeFlags: string[] = [];
      const fileTargets: string[] = [];
      let pathTarget: string | undefined;
      let i = rawArgs[0] === 'scan' ? 1 : 0;

      for (; i < rawArgs.length; i += 1) {
        const a = rawArgs[i]!;
        if (a === '--changed' || a === '--history' || a === '--strict' || a === '--show-ignored') {
          safeFlags.push(a);
          continue;
        }
        if (a === '--format=table' || a === '--format=json') {
          safeFlags.push(a);
          continue;
        }
        if (a === '-f' || a === '--format') {
          const fmt = rawArgs[i + 1];
          if (fmt !== 'table' && fmt !== 'json') {
            return {
              ok: false,
              reason: `Invalid secret_scan --format value '${fmt ?? ''}' (only table or json allowed).`,
            };
          }
          safeFlags.push('--format', fmt);
          i += 1;
          continue;
        }
        if (a === '-p' || a === '--path') {
          const target = rawArgs[i + 1];
          if (!target) {
            return { ok: false, reason: 'Missing value after secret_scan --path.' };
          }
          if (pathTarget !== undefined) {
            return { ok: false, reason: 'secret_scan allows at most one --path target.' };
          }
          const pCheck = resolveContainedPath(cwdCheck.realPath, target, {
            allowEqual: true,
            mustExist: true,
          });
          if (!pCheck.ok) return pCheck;
          pathTarget = pCheck.relativePath;
          if (pCheck.relativePath !== '.') {
            referencedFiles.push(toWorkspaceRel(pCheck.relativePath));
          }
          i += 1;
          continue;
        }
        if (a === '--files') {
          const rawList = rawArgs[i + 1];
          if (!rawList) {
            return { ok: false, reason: 'Missing value after secret_scan --files.' };
          }
          const entries = rawList
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean);
          if (entries.length === 0) {
            return { ok: false, reason: 'secret_scan --files requires at least one file path.' };
          }
          for (const entry of entries) {
            const fCheck = resolveContainedPath(cwdCheck.realPath, entry, { mustExist: true });
            if (!fCheck.ok) return fCheck;
            fileTargets.push(fCheck.relativePath);
            referencedFiles.push(toWorkspaceRel(fCheck.relativePath));
          }
          i += 1;
          continue;
        }
        if (a.startsWith('-')) {
          return {
            ok: false,
            reason: `Disallowed secret_scan flag '${a}' (only read-only scan flags --changed, --history, --strict, --show-ignored, --format, --path, --files are allowed).`,
          };
        }
        const tCheck = resolveContainedPath(cwdCheck.realPath, a, {
          allowEqual: true,
          mustExist: true,
        });
        if (!tCheck.ok) return tCheck;
        let isDir = false;
        try {
          isDir = fs.statSync(tCheck.realPath).isDirectory();
        } catch {
          isDir = false;
        }
        if (isDir) {
          if (pathTarget !== undefined) {
            return { ok: false, reason: `secret_scan allows at most one directory target (got extra '${a}').` };
          }
          pathTarget = tCheck.relativePath;
        } else {
          fileTargets.push(tCheck.relativePath);
          referencedFiles.push(toWorkspaceRel(tCheck.relativePath));
        }
      }

      const normalizedArgs: string[] = ['scan', '-p', pathTarget ?? '.'];
      if (fileTargets.length > 0) {
        normalizedArgs.push('--files', Array.from(new Set(fileTargets)).join(','));
      }
      normalizedArgs.push(...safeFlags);

      return {
        ok: true,
        plan: {
          command: 'grepom',
          displayCommand: `grepom ${normalizedArgs.join(' ')}`,
          args: normalizedArgs,
          cwdRealPath: cwdCheck.realPath,
          cwdRelative: cwdCheck.relativePath,
          referencedFiles,
        },
      };
    }

    case 'git_delivery_audit': {
      if (rawArgs.length > 0) {
        return {
          ok: false,
          reason: `Disallowed git_delivery_audit argument '${rawArgs[0]}' (git_delivery_audit takes no arguments and runs a fixed read-only git inspection).`,
        };
      }
      return {
        ok: true,
        plan: {
          command: 'git',
          displayCommand:
            "git rev-parse --abbrev-ref HEAD && git status --short --branch && git rev-list --left-right --count '@{u}...HEAD' && git remote -v",
          args: ['status', '--short', '--branch'],
          cwdRealPath: cwdCheck.realPath,
          cwdRelative: cwdCheck.relativePath,
          referencedFiles,
        },
      };
    }

    case 'build_check': {
      const normalizedArgs: string[] = [];
      let sawProject = false;
      for (let i = 0; i < rawArgs.length; i += 1) {
        const a = rawArgs[i]!;
        if (a === '--noEmit') {
          normalizedArgs.push(a);
          continue;
        }
        if (a === '--pretty') {
          const val = rawArgs[i + 1];
          if (val !== 'false' && val !== 'true') {
            return { ok: false, reason: `Invalid build_check --pretty value '${val ?? ''}'.` };
          }
          normalizedArgs.push(a, val);
          i += 1;
          continue;
        }
        if (a === '-p' || a === '--project') {
          const proj = rawArgs[i + 1];
          if (!proj) return { ok: false, reason: 'Missing value after build_check --project.' };
          const pCheck = resolveContainedPath(cwdCheck.realPath, proj, { mustExist: true });
          if (!pCheck.ok) return pCheck;
          if (!pCheck.relativePath.endsWith('.json')) {
            return { ok: false, reason: `build_check --project must target a .json file, got '${proj}'.` };
          }
          sawProject = true;
          referencedFiles.push(toWorkspaceRel(pCheck.relativePath));
          normalizedArgs.push('--project', pCheck.relativePath);
          i += 1;
          continue;
        }
        return {
          ok: false,
          reason: `Disallowed build_check flag '${a}' (only --project <json>, --noEmit, --pretty allowed).`,
        };
      }
      if (!sawProject) {
        const defaultTsconfig = resolveContainedPath(cwdCheck.realPath, 'tsconfig.json', {
          mustExist: true,
        });
        if (!defaultTsconfig.ok) {
          return {
            ok: false,
            reason: `build_check requires 'tsconfig.json' in working directory '${cwdCheck.relativePath}' or an explicit --project <tsconfig.json>.`,
          };
        }
        referencedFiles.push(toWorkspaceRel(defaultTsconfig.relativePath));
        normalizedArgs.unshift('--project', defaultTsconfig.relativePath);
      }
      const cmd = resolveLocalBin(workspaceRoot, 'tsc');
      return {
        ok: true,
        plan: {
          command: cmd,
          displayCommand: `tsc ${normalizedArgs.join(' ')}`,
          args: normalizedArgs,
          cwdRealPath: cwdCheck.realPath,
          cwdRelative: cwdCheck.relativePath,
          referencedFiles,
        },
      };
    }
  }
}

const VALID_TEMPLATES = new Set<StandardCheckTemplateId>([
  'tsc_noemit',
  'vitest_run',
  'git_readonly_inspect',
  'eslint_readonly',
  'go_test_vet',
  'node_check_syntax',
  'secret_scan',
  'git_delivery_audit',
  'build_check',
]);

/**
 * Parses an explicit, unambiguous standard check directive from a SessionTask.
 * - Unknown / prose / project-script (`pnpm test`, `npm run ...`) / editing tasks return `unknown`
 *   so they fall back to normal LLM model workers.
 * - Explicit `standard_check:` directives with unsafe flags or forbidden actions return `rejected`
 *   so they stop immediately with zero side effects.
 */
export function parseStandardCheckFromTask(
  task: Pick<SessionTask, 'objective' | 'note' | 'taskKind' | 'stepId'>,
): StandardCheckParseResult {
  const raw = task.objective.trim();
  if (!raw) {
    return { kind: 'unknown', reason: 'Empty objective.' };
  }

  // 1. Explicit JSON fence: ```standard-check\n{...}\n```
  const fenceMatch = /```standard-check\s*\n([\s\S]*?)\n```/u.exec(raw);
  if (fenceMatch?.[1]) {
    try {
      const parsed = JSON.parse(fenceMatch[1]) as Record<string, unknown>;
      const templateId = String(parsed['templateId'] ?? '').trim() as StandardCheckTemplateId;
      if (!VALID_TEMPLATES.has(templateId)) {
        return { kind: 'rejected', reason: `Unsupported standard_check templateId '${templateId}'.` };
      }
      const args = Array.isArray(parsed['args'])
        ? parsed['args'].map((x) => String(x))
        : undefined;
      if (args && args.some((a) => SHELL_METACHAR_RE.test(a) || CONTROL_CHAR_RE.test(a))) {
        return {
          kind: 'rejected',
          reason: 'Shell metacharacters or control characters are forbidden in standard-check JSON args.',
        };
      }
      if (args) {
        const forbiddenToken = findForbiddenArgToken(templateId, args);
        if (forbiddenToken) {
          return {
            kind: 'rejected',
            reason: `[${templateId}] Write/commit/push/deploy token '${forbiddenToken}' is forbidden in standard-check JSON block.`,
          };
        }
      }
      const inputFiles = Array.isArray(parsed['inputFiles'])
        ? parsed['inputFiles'].map((x) => String(x))
        : undefined;
      return {
        kind: 'matched',
        spec: {
          templateId,
          ...(args ? { args } : {}),
          ...(typeof parsed['relativeCwd'] === 'string'
            ? { relativeCwd: parsed['relativeCwd'] }
            : {}),
          ...(inputFiles ? { inputFiles } : {}),
          ...(typeof parsed['timeoutMs'] === 'number' ? { timeoutMs: parsed['timeoutMs'] } : {}),
          ...(parsed['forceFullVerify'] === true ? { forceFullVerify: true } : {}),
          ...(parsed['isFinalVerification'] === true || task.stepId === 'verify'
            ? { isFinalVerification: true }
            : {}),
        },
      };
    } catch (err) {
      return {
        kind: 'rejected',
        reason: `Malformed standard-check JSON block: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // 2. Explicit prefix: `standard_check: <templateId> [args...]`
  const explicitMatch = /^standard_check\s*:\s*([^\r\n]+)$/iu.exec(raw);
  if (explicitMatch?.[1]) {
    const body = explicitMatch[1].trim();
    if (SHELL_METACHAR_RE.test(body) || CONTROL_CHAR_RE.test(body)) {
      return { kind: 'rejected', reason: 'Shell metacharacters are forbidden in standard_check directive.' };
    }
    const tokens = body.split(/\s+/u).filter(Boolean);
    const templateId = tokens[0] as StandardCheckTemplateId;
    if (!VALID_TEMPLATES.has(templateId)) {
      return { kind: 'rejected', reason: `Unknown standard_check template '${tokens[0] ?? ''}'.` };
    }
    const args = tokens.slice(1);
    const forbiddenToken = findForbiddenArgToken(templateId, args);
    if (forbiddenToken) {
      return {
        kind: 'rejected',
        reason: `[${templateId}] Write/commit/push/deploy token '${forbiddenToken}' is forbidden in standard_check.`,
      };
    }
    return {
      kind: 'matched',
      spec: {
        templateId,
        args,
        ...(task.stepId === 'verify' ? { isFinalVerification: true } : {}),
      },
    };
  }

  // 3. Single-line canonical whitelisted command (strictly NO shell operators, NO project scripts)
  if (!raw.includes('\n') && !SHELL_METACHAR_RE.test(raw) && !CONTROL_CHAR_RE.test(raw)) {
    const tokens = raw.split(/\s+/u).filter(Boolean);
    const head = tokens[0]?.toLowerCase() ?? '';
    if (!head || FORBIDDEN_SCRIPT_RUNNERS.has(head)) {
      return {
        kind: 'unknown',
        reason: `Command '${head}' is not a whitelisted read-only check template (project scripts/shells fall back to model worker).`,
      };
    }
    if (head === 'tsc' && tokens.includes('--noEmit')) {
      return {
        kind: 'matched',
        spec: {
          templateId: 'tsc_noemit',
          args: tokens.slice(1),
          ...(task.stepId === 'verify' ? { isFinalVerification: true } : {}),
        },
      };
    }
    if (head === 'vitest' && tokens[1] === 'run') {
      return {
        kind: 'matched',
        spec: {
          templateId: 'vitest_run',
          args: tokens.slice(1),
          ...(task.stepId === 'verify' ? { isFinalVerification: true } : {}),
        },
      };
    }
    if (head === 'git' && (tokens[1] === 'status' || tokens[1] === 'diff' || tokens[1] === 'rev-parse')) {
      return {
        kind: 'matched',
        spec: {
          templateId: 'git_readonly_inspect',
          args: tokens.slice(1),
          ...(task.stepId === 'verify' ? { isFinalVerification: true } : {}),
        },
      };
    }
    if (head === 'node' && tokens[1] === '--check' && tokens.length === 3) {
      return {
        kind: 'matched',
        spec: {
          templateId: 'node_check_syntax',
          args: tokens.slice(1),
          ...(task.stepId === 'verify' ? { isFinalVerification: true } : {}),
        },
      };
    }
    if (head === 'grepom' && tokens[1] === 'scan' && isSupportedSecretScanPath3Args(tokens.slice(2))) {
      return {
        kind: 'matched',
        spec: {
          templateId: 'secret_scan',
          args: tokens.slice(1),
          ...(task.stepId === 'verify' ? { isFinalVerification: true } : {}),
        },
      };
    }
  }

  return { kind: 'unknown', reason: 'Task objective is not a whitelisted standard check.' };
}

function isSupportedSecretScanPath3Args(scanArgs: readonly string[]): boolean {
  for (let i = 0; i < scanArgs.length; i += 1) {
    const a = scanArgs[i]!;
    if (a === '--changed' || a === '--history' || a === '--strict' || a === '--show-ignored') {
      continue;
    }
    if (a === '--format=table' || a === '--format=json') {
      continue;
    }
    if (a === '-f' || a === '--format') {
      const fmt = scanArgs[i + 1];
      if (fmt !== 'table' && fmt !== 'json') return false;
      i += 1;
      continue;
    }
    if (a === '-p' || a === '--path' || a === '--files') {
      const val = scanArgs[i + 1];
      if (!val || val.startsWith('-')) return false;
      i += 1;
      continue;
    }
    if (a.startsWith('-')) {
      return false;
    }
  }
  return true;
}

function buildSanitizedEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraEnv?: Readonly<Record<string, string>>,
): { readonly env: Record<string, string>; readonly envFingerprint: string } {
  const out: Record<string, string> = {};
  for (const key of Object.keys(baseEnv).sort()) {
    if (!ALLOWED_SAFE_ENV_KEYS.has(key) || SECRET_ENV_KEY_RE.test(key)) continue;
    const val = baseEnv[key];
    if (val !== undefined) {
      out[key] = val;
    }
  }
  out['CI'] = out['CI'] ?? '1';
  if (extraEnv) {
    for (const key of Object.keys(extraEnv).sort()) {
      if (
        SECRET_ENV_KEY_RE.test(key) ||
        FORBIDDEN_EXTRA_ENV_KEY_RE.test(key) ||
        CONTROL_CHAR_RE.test(key)
      ) {
        continue;
      }
      const val = extraEnv[key];
      if (val !== undefined && !CONTROL_CHAR_RE.test(val)) {
        out[key] = val;
      }
    }
  }

  const fpHasher = crypto.createHash('sha256');
  for (const key of Object.keys(out).sort()) {
    // Exclude volatile temp/user dirs from fingerprint while preserving behavioral env vars
    if (key === 'TMPDIR' || key === 'TEMP' || key === 'TMP') continue;
    fpHasher.update(`${key}=${out[key]}\0`, 'utf8');
  }
  return { env: out, envFingerprint: fpHasher.digest('hex').slice(0, 16) };
}

function hashFileList(
  rootDir: string,
  relFiles: readonly string[],
): { readonly hash: string; readonly complete: boolean; readonly reason?: string } {
  const hasher = crypto.createHash('sha256');
  const sorted = Array.from(new Set(relFiles)).sort();
  for (const rel of sorted) {
    const check = resolveContainedPath(rootDir, rel);
    if (!check.ok) {
      return { hash: '', complete: false, reason: check.reason };
    }
    try {
      const stat = fs.statSync(check.realPath);
      if (stat.isDirectory()) {
        hasher.update(`DIR:${check.relativePath}\0`, 'utf8');
        continue;
      }
      if (!stat.isFile()) {
        return { hash: '', complete: false, reason: `Non-regular file '${check.relativePath}'.` };
      }
      if (stat.size > MAX_PROOF_FILE_BYTES) {
        return {
          hash: '',
          complete: false,
          reason: `Input file '${check.relativePath}' exceeds ${MAX_PROOF_FILE_BYTES} bytes proof cap.`,
        };
      }
      const content = fs.readFileSync(check.realPath);
      hasher.update(`FILE:${check.relativePath}:${stat.size}:`, 'utf8');
      hasher.update(content);
      hasher.update('\0', 'utf8');
    } catch {
      hasher.update(`MISSING:${check.relativePath}\0`, 'utf8');
    }
  }
  return { hash: hasher.digest('hex').slice(0, 16), complete: true };
}

function collectBoundedWorkspaceSourceFiles(
  rootDir: string,
): { readonly files: readonly string[]; readonly complete: boolean; readonly reason?: string } {
  const ignoredDirs = new Set(['.git', 'node_modules', 'dist', 'build', '.tmp', '.worktrees', 'worktrees', 'coverage']);
  const files: string[] = [];

  const walk = (dir: string, relPrefix: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) {
        // Symlinks cannot be blindly trusted for completeness
        return false;
      }
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ignoredDirs.has(ent.name)) continue;
        if (!walk(path.join(dir, ent.name), rel)) return false;
      } else if (ent.isFile()) {
        files.push(rel);
        if (files.length > MAX_AUTO_DISCOVERED_INPUT_FILES) {
          return false;
        }
      }
    }
    return true;
  };

  const ok = walk(rootDir, '');
  if (!ok) {
    return {
      files: [],
      complete: false,
      reason: `Workspace exceeds ${MAX_AUTO_DISCOVERED_INPUT_FILES} files or contains symlinks; supply explicit inputFiles for incremental proof.`,
    };
  }
  return { files, complete: true };
}

function resolveToolVersion(
  workspaceRoot: string,
  templateId: StandardCheckTemplateId,
  override?: string,
): string {
  if (override) return override;
  const pkgMap: Partial<Record<StandardCheckTemplateId, string>> = {
    tsc_noemit: 'typescript',
    build_check: 'typescript',
    vitest_run: 'vitest',
    eslint_readonly: 'eslint',
  };
  const pkgName = pkgMap[templateId];
  let toolVer = 'unknown';
  if (pkgName) {
    const installedPkgPath = path.join(workspaceRoot, 'node_modules', pkgName, 'package.json');
    try {
      const installed = JSON.parse(fs.readFileSync(installedPkgPath, 'utf8')) as { version?: string };
      if (installed.version) toolVer = `${pkgName}@${installed.version}`;
    } catch {
      try {
        const rootPkg = JSON.parse(
          fs.readFileSync(path.join(workspaceRoot, 'package.json'), 'utf8'),
        ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
        const declared = rootPkg.devDependencies?.[pkgName] ?? rootPkg.dependencies?.[pkgName];
        if (declared) toolVer = `${pkgName}@${declared}`;
      } catch {
        // leave unknown
      }
    }
  } else {
    toolVer = templateId;
  }
  return `node:${process.version}|${toolVer}`;
}

function detectUncoveredGitDirtyFiles(
  realRoot: string,
  coveredFiles: readonly string[],
): { readonly ok: true; readonly uncoveredDirtyFiles: readonly string[] } | { readonly ok: false; readonly reason: string } {
  const coveredSet = new Set<string>();
  for (const rel of coveredFiles) {
    const check = resolveContainedPath(realRoot, rel);
    if (check.ok) {
      coveredSet.add(check.relativePath);
    }
  }
  let raw: string;
  try {
    raw = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall'], {
      cwd: realRoot,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return {
      ok: false,
      reason:
        'Workspace exceeds bounded source scan and git status is unavailable; cannot prove explicit inputFiles cover all dirty workspace changes.',
    };
  }
  const tokens = raw.split('\0');
  const uncovered: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const statusXY = entry.slice(0, 2);
    const primaryPath = entry.slice(3).replace(/\\/gu, '/').replace(/\/+$/u, '');
    if (primaryPath && !coveredSet.has(primaryPath)) {
      uncovered.push(primaryPath);
    }
    if (statusXY.includes('R') || statusXY.includes('C')) {
      const origPath = tokens[i + 1]?.replace(/\\/gu, '/').replace(/\/+$/u, '');
      if (origPath && !coveredSet.has(origPath)) {
        uncovered.push(origPath);
      }
      i += 1;
    }
  }
  return { ok: true, uncoveredDirtyFiles: uncovered };
}

/**
 * Computes a B4 verification fingerprint covering:
 * worktree realpath, live input file contents (including uncommitted changes),
 * lockfile, tool version, config files, live Git HEAD/index state, sanitized env fingerprint, and full args.
 */
export function computeVerificationFingerprint(options: {
  readonly workspaceRoot: string;
  readonly plan: ValidatedCommandPlan;
  readonly templateId: StandardCheckTemplateId;
  readonly explicitInputFiles?: readonly string[];
  readonly envFingerprint: string;
  readonly toolVersionOverride?: string;
}): VerificationInputFingerprint {
  const realRoot = fs.realpathSync(path.resolve(options.workspaceRoot));

  // Lockfiles & config files present in workspace
  const presentLockfiles = LOCKFILE_CANDIDATES.filter((f) =>
    fs.existsSync(path.join(realRoot, f)),
  );
  const presentConfigs = CONFIG_CANDIDATES.filter((f) =>
    fs.existsSync(path.join(realRoot, f)),
  );

  const lockRes = hashFileList(realRoot, presentLockfiles);
  const cfgRes = hashFileList(realRoot, presentConfigs);
  const workspaceSnap = captureWorkspaceSnapshotSync({ cwd: realRoot });
  const gitStateHash = workspaceSnap.ok
    ? workspaceSnap.isGitRepo
      ? workspaceSnap.snapshotDigest.slice(0, 24)
      : 'no-git'
    : `proof_incomplete:${workspaceSnap.reasonCode}`;
  const toolVersion = resolveToolVersion(realRoot, options.templateId, options.toolVersionOverride);

  // Determine input files for complete proof
  let inputFilePaths: readonly string[];
  let proofComplete = lockRes.complete && cfgRes.complete && workspaceSnap.ok;
  let missingProofReason =
    lockRes.reason ??
    cfgRes.reason ??
    (!workspaceSnap.ok ? workspaceSnap.reason : undefined);

  if (options.templateId === 'git_readonly_inspect' || options.templateId === 'git_delivery_audit') {
    // git status/diff/rev-parse/remote depend on live .git HEAD/index/ref/remote state (and worktree gitdir/commondir),
    // which are excluded from working-tree hashing; disable incremental caching so git state changes never hit stale cache.
    inputFilePaths = [];
    proofComplete = false;
    missingProofReason = `${options.templateId} depends on live .git HEAD/index/ref/remote state; incremental caching is disabled.`;
  } else if (options.templateId === 'build_check') {
    // build_check may emit build artifacts outside source hash (e.g. dist/); disable incremental caching.
    inputFilePaths = [];
    proofComplete = false;
    missingProofReason =
      'build_check verifies emitted project build output outside source hash; incremental caching is disabled.';
  } else if (options.explicitInputFiles !== undefined) {
    if (options.explicitInputFiles.length === 0) {
      inputFilePaths = [];
      proofComplete = false;
      missingProofReason = 'Empty explicit inputFiles cannot prove incremental completeness.';
    } else {
      const explicitAndReferenced = [
        ...options.explicitInputFiles,
        ...options.plan.referencedFiles,
      ];
      // Merge bounded workspace source files so uncovered working-tree edits invalidate the fingerprint;
      // if the workspace exceeds the bounded scan, fall back to git dirty-file detection (fail-closed).
      const discovered = collectBoundedWorkspaceSourceFiles(realRoot);
      if (discovered.complete) {
        inputFilePaths = Array.from(new Set([...explicitAndReferenced, ...discovered.files]));
      } else {
        inputFilePaths = Array.from(new Set(explicitAndReferenced));
        const dirtyCheck = detectUncoveredGitDirtyFiles(realRoot, [
          ...explicitAndReferenced,
          ...presentLockfiles,
          ...presentConfigs,
        ]);
        if (!dirtyCheck.ok) {
          proofComplete = false;
          missingProofReason = dirtyCheck.reason;
        } else if (dirtyCheck.uncoveredDirtyFiles.length > 0) {
          proofComplete = false;
          const sample = dirtyCheck.uncoveredDirtyFiles.slice(0, 5).join(', ');
          missingProofReason = `Workspace contains uncovered dirty file(s) outside explicit inputFiles: ${sample}`;
        }
      }
    }
  } else if (options.templateId === 'node_check_syntax' && options.plan.referencedFiles.length > 0) {
    // Syntax check depends strictly on the single checked file
    inputFilePaths = options.plan.referencedFiles;
  } else {
    // Discover bounded workspace files (including uncommitted/untracked changes)
    const discovered = collectBoundedWorkspaceSourceFiles(realRoot);
    if (!discovered.complete) {
      inputFilePaths = [];
      proofComplete = false;
      missingProofReason = discovered.reason;
    } else {
      inputFilePaths = discovered.files;
    }
  }

  let inputHash = 'unproven';
  if (proofComplete) {
    const inputRes = hashFileList(realRoot, inputFilePaths);
    if (!inputRes.complete) {
      proofComplete = false;
      missingProofReason = inputRes.reason;
    } else {
      inputHash = inputRes.hash;
    }
  }

  const argsDigest = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        templateId: options.templateId,
        command: options.plan.displayCommand,
        args: options.plan.args,
        cwdRelative: options.plan.cwdRelative,
      }),
      'utf8',
    )
    .digest('hex')
    .slice(0, 16);

  const combined = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        worktreeRealPath: realRoot,
        inputHash,
        lockfileHash: lockRes.hash,
        configHash: cfgRes.hash,
        gitStateHash,
        toolVersion,
        envFingerprint: options.envFingerprint,
        argsDigest,
      }),
      'utf8',
    )
    .digest('hex')
    .slice(0, 24);

  return {
    fingerprint: combined,
    proofComplete,
    ...(missingProofReason ? { missingProofReason } : {}),
    worktreeRealPath: realRoot,
    inputFileCount: inputFilePaths.length,
    lockfileHash: lockRes.hash,
    configHash: cfgRes.hash,
    gitStateHash,
    toolVersion,
    envFingerprint: options.envFingerprint,
    argsDigest,
  };
}

interface TailBuffer {
  append(chunk: Buffer): void;
  toString(): string;
  readonly byteLength: number;
  readonly truncated: boolean;
}

function createTailBuffer(maxBytes: number): TailBuffer {
  const limit = Math.max(0, Math.trunc(maxBytes));
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;

  return {
    append(chunk: Buffer): void {
      if (chunk.length === 0) return;
      if (limit <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length >= limit) {
        chunks.length = 0;
        chunks.push(Buffer.from(chunk.subarray(chunk.length - limit)));
        totalBytes = limit;
        truncated = true;
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
      while (totalBytes > limit && chunks.length > 0) {
        truncated = true;
        const overflow = totalBytes - limit;
        const head = chunks[0]!;
        if (head.length <= overflow) {
          chunks.shift();
          totalBytes -= head.length;
        } else {
          chunks[0] = Buffer.from(head.subarray(overflow));
          totalBytes -= overflow;
        }
      }
    },
    toString(): string {
      if (chunks.length === 0) return '';
      const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
      let start = 0;
      if (truncated) {
        // Skip leading UTF-8 continuation bytes (10xxxxxx) if slicing landed mid-character.
        while (start < buf.length && start < 3 && (buf[start]! & 0xc0) === 0x80) {
          start += 1;
        }
      }
      return buf.toString('utf8', start);
    },
    get byteLength(): number {
      return totalBytes;
    },
    get truncated(): boolean {
      return truncated;
    },
  };
}

function redactStreamLines(text: string, maxLineChars?: number): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed
    .split(/\r?\n/u)
    .map((line) =>
      redactCapabilityText(
        redactPermissionSummary(
          line,
          maxLineChars !== undefined ? maxLineChars : Math.max(4000, line.length),
        ),
      ),
    )
    .join('\n');
}

function takeTailText(text: string, budget: number): string {
  if (budget <= 0) return '';
  if (text.length <= budget) return text;
  const start = text.length - budget;
  const nl = text.indexOf('\n', start);
  if (nl >= 0 && nl < text.length - 1) {
    return text.slice(nl + 1);
  }
  return text.slice(-budget);
}

export function redactFullCheckLog(stdout: string, stderr: string): string {
  const redactedStdout = redactStreamLines(stdout);
  const redactedStderr = redactStreamLines(stderr);
  return [redactedStdout, redactedStderr].filter(Boolean).join('\n');
}

export function redactCheckLog(stdout: string, stderr: string, maxChars = 4000): string {
  const limit = Math.max(32, Math.trunc(maxChars));
  const redactedStdout = redactStreamLines(stdout, limit);
  const redactedStderr = redactStreamLines(stderr, limit);
  const combined = [redactedStdout, redactedStderr].filter(Boolean).join('\n');
  if (!combined) return '';
  if (combined.length <= limit) return combined;

  const marker = '...(truncated)\n';
  const avail = Math.max(1, limit - marker.length);

  if (redactedStderr) {
    if (redactedStderr.length >= avail) {
      return `${marker}${takeTailText(redactedStderr, avail)}`;
    }
    if (redactedStdout) {
      const stdoutBudget = avail - redactedStderr.length - 1;
      if (stdoutBudget > 0) {
        const stdoutTail = takeTailText(redactedStdout, stdoutBudget);
        if (stdoutTail) {
          return `${marker}${stdoutTail}\n${redactedStderr}`;
        }
      }
    }
    return `${marker}${redactedStderr}`;
  }

  return `${marker}${takeTailText(redactedStdout, avail)}`;
}

export function defaultProcessRunner(
  input: StandardCheckProcessInput,
): Promise<StandardCheckProcessOutput> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let timedOut = false;
    let settled = false;
    const totalBudget = Math.max(0, Math.trunc(input.maxOutputBytes));
    // Independent tail-preserving budgets for stdout (60%) and stderr (40%) so noisy stdout
    // cannot starve stderr and failure summaries at the tail are retained within maxOutputBytes.
    const stderrMaxBytes =
      totalBudget >= 2 ? Math.max(1, Math.floor(totalBudget * 0.4)) : totalBudget;
    const stdoutMaxBytes = Math.max(0, totalBudget - stderrMaxBytes);
    const stdoutBuf = createTailBuffer(stdoutMaxBytes);
    const stderrBuf = createTailBuffer(stderrMaxBytes);

    const child = spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (c: Buffer) => stdoutBuf.append(c));
    child.stderr?.on('data', (c: Buffer) => stderrBuf.append(c));

    const killChild = (): void => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 500).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, input.timeoutMs);
    timer.unref();

    const onAbort = (): void => {
      timedOut = false;
      killChild();
    };
    if (input.signal) {
      if (input.signal.aborted) {
        onAbort();
      } else {
        input.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const finish = (exitCode: number | null, errText?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener('abort', onAbort);
      }
      const stdout = stdoutBuf.toString();
      const stderrBase = stderrBuf.toString();
      const stderr = errText ? `${stderrBase}\n${errText}`.trim() : stderrBase;
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    };

    child.on('error', (err) => {
      finish(null, err.message);
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

const SAFE_TARGETED_TEST_PATTERN_RE = /^[A-Za-z0-9 ._:/@()+-]+$/u;

function extractSafeSingleLeafTestPattern(evidence: StructuredFailureEvidence): string | undefined {
  const candidates = Array.from(
    new Set(
      evidence.failingCases
        .map((c) => {
          if (!c.testName) return undefined;
          const withoutDuration = c.testName
            .replace(/\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\)\s*$/iu, '')
            .replace(/\s+\d+(?:\.\d+)?\s*(?:ms|s)\s*$/iu, '')
            .trim();
          const parts = withoutDuration
            .split(/\s*(?:>|›)\s*/u)
            .map((p) => p.trim())
            .filter(Boolean);
          const leaf = (parts.length > 0 ? parts[parts.length - 1]! : withoutDuration)
            .replace(/\s+/gu, ' ')
            .trim();
          if (!leaf || leaf.length > 120) return undefined;
          if (SHELL_METACHAR_RE.test(leaf) || CONTROL_CHAR_RE.test(leaf)) return undefined;
          if (!SAFE_TARGETED_TEST_PATTERN_RE.test(leaf)) return undefined;
          return leaf;
        })
        .filter((v): v is string => Boolean(v)),
    ),
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

function fileStemTokens(filePath: string): string[] {
  const base = path.posix
    .basename(filePath)
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/iu, '')
    .replace(/_test\.go$/iu, '')
    .replace(/\.[A-Za-z0-9]+$/u, '')
    .toLowerCase();
  return base
    .split(/[-_.]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);
}

function resolveExistingContainedFiles(
  cwdRoot: string,
  candidates: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const check = resolveContainedPath(cwdRoot, raw, { mustExist: true });
    if (!check.ok) continue;
    try {
      if (!fs.statSync(check.realPath).isFile()) continue;
    } catch {
      continue;
    }
    if (!seen.has(check.relativePath)) {
      seen.add(check.relativePath);
      out.push(check.relativePath);
    }
  }
  return out;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Plans a B5 partial rerun sequence from structured failure evidence:
 * 1. Blocks immediately if external side effects are detected (zero auto-replay).
 * 2. Falls back to mandatory full check if ORC_EXP_PARTIAL_RERUN=0 or failure output is unparseable.
 * 3. Otherwise builds: targeted failing cases -> related test/check set -> mandatory final full check.
 */
export function planPartialRerun(options: PlanPartialRerunOptions): PartialRerunPlan {
  const commandText =
    options.originalCommand ??
    `${options.originalSpec.templateId} ${(options.originalSpec.args ?? []).join(' ')}`.trim();

  const evidence: StructuredFailureEvidence =
    options.failureEvidence ??
    extractStructuredFailureEvidence(options.failureOutput ?? '', {
      command: commandText,
      ...(options.taskObjective ? { taskObjective: options.taskObjective } : {}),
      workspaceRoot: options.workspaceRoot,
      ...(options.diffFiles ? { diffFiles: options.diffFiles } : {}),
      ...(options.logRefId ? { logRefId: options.logRefId } : {}),
      ...(options.logPath ? { logPath: options.logPath } : {}),
    });

  // 1. External side-effect safety gate (ALWAYS enforced, even when partial rerun is disabled)
  const extraSideEffect = detectExternalSideEffect({
    command: commandText,
    ...(options.taskObjective ? { taskObjective: options.taskObjective } : {}),
    ...(options.failureOutput ? { rawOutput: options.failureOutput } : {}),
  });
  if (evidence.hasExternalSideEffect || extraSideEffect.hasSideEffect) {
    const reason =
      evidence.sideEffectReason ??
      extraSideEffect.reason ??
      'Operation has external side effects and cannot be automatically replayed.';
    return {
      mode: 'blocked_side_effect',
      reason,
      evidence: evidence.hasExternalSideEffect
        ? evidence
        : { ...evidence, hasExternalSideEffect: true, sideEffectReason: reason },
      stages: [],
    };
  }

  const fullStage: PartialRerunStage = {
    kind: 'full',
    label: 'full',
    spec: {
      ...options.originalSpec,
      forceFullVerify: true,
      isFinalVerification: true,
    },
    description: `Mandatory final full check (${options.originalSpec.templateId})`,
  };

  // 2. Rollback switch (ORC_EXP_PARTIAL_RERUN=0)
  const enabled = options.partialRerunEnabled ?? resolvePartialRerunEnabled();
  if (!enabled) {
    return {
      mode: 'disabled_full',
      reason: 'Partial rerun disabled (ORC_EXP_PARTIAL_RERUN=0); running full check directly.',
      evidence,
      stages: [fullStage],
    };
  }

  // 3. Unparseable failure output -> fallback cleanly to full check
  if (!evidence.parsed) {
    return {
      mode: 'fallback_full',
      reason:
        'Failure output could not be parsed into structured failing cases; falling back to full check.',
      evidence,
      stages: [fullStage],
    };
  }

  const cwdCheck = resolveContainedPath(
    options.workspaceRoot,
    options.originalSpec.relativeCwd ?? '.',
    { allowEqual: true, mustExist: true },
  );
  if (!cwdCheck.ok) {
    return {
      mode: 'fallback_full',
      reason: `Cannot narrow check (${cwdCheck.reason}); falling back to full check.`,
      evidence,
      stages: [fullStage],
    };
  }
  const cwdRoot = cwdCheck.realPath;
  const specBase: Omit<StandardCheckSpec, 'args' | 'forceFullVerify' | 'isFinalVerification'> = {
    templateId: options.originalSpec.templateId,
    ...(options.originalSpec.relativeCwd ? { relativeCwd: options.originalSpec.relativeCwd } : {}),
    ...(options.originalSpec.timeoutMs !== undefined
      ? { timeoutMs: options.originalSpec.timeoutMs }
      : {}),
    ...(options.originalSpec.maxOutputBytes !== undefined
      ? { maxOutputBytes: options.originalSpec.maxOutputBytes }
      : {}),
    ...(options.originalSpec.extraEnv ? { extraEnv: options.originalSpec.extraEnv } : {}),
  };

  switch (options.originalSpec.templateId) {
    case 'vitest_run': {
      const existingFailingFiles = resolveExistingContainedFiles(cwdRoot, evidence.failingFiles);
      if (existingFailingFiles.length === 0) {
        return {
          mode: 'fallback_full',
          reason:
            'No failing test files could be resolved inside workspace; falling back to full check.',
          evidence,
          stages: [fullStage],
        };
      }

      const rawOrigArgs = options.originalSpec.args ?? [];
      const origFileArgs = resolveExistingContainedFiles(
        cwdRoot,
        rawOrigArgs.filter((a, idx) => a !== 'run' && !a.startsWith('-') && rawOrigArgs[idx - 1] !== '-t' && rawOrigArgs[idx - 1] !== '--testNamePattern' && rawOrigArgs[idx - 1] !== '--bail'),
      );

      const safePattern = extractSafeSingleLeafTestPattern(evidence);
      const targetedArgs = safePattern
        ? ['run', ...existingFailingFiles, '-t', safePattern]
        : ['run', ...existingFailingFiles];

      // Build related test set: failing files (whole file, without -t) + explicit relatedFiles +
      // test files in relatedDiffHint + stem-matched test files from originalSpec args.
      const seedStems = new Set<string>();
      for (const f of [...existingFailingFiles, ...evidence.relatedDiffHint, ...(options.diffFiles ?? [])]) {
        for (const tok of fileStemTokens(f)) seedStems.add(tok);
      }
      const stemMatchedOrigTests = origFileArgs.filter((f) => {
        if (existingFailingFiles.includes(f)) return false;
        return fileStemTokens(f).some((tok) => seedStems.has(tok));
      });
      const diffTestFiles = evidence.relatedDiffHint.filter((f) =>
        /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(f),
      );
      const relatedFiles = resolveExistingContainedFiles(cwdRoot, [
        ...existingFailingFiles,
        ...(options.relatedFiles ?? []),
        ...diffTestFiles,
        ...stemMatchedOrigTests,
      ]);

      const fullNormalized = validateAndBuildCommandPlan(options.workspaceRoot, fullStage.spec);
      const fullArgs = fullNormalized.ok ? fullNormalized.plan.args : ['run', ...origFileArgs];

      const targetedStage: PartialRerunStage = {
        kind: 'targeted',
        label: 'targeted',
        spec: {
          ...specBase,
          args: targetedArgs,
          forceFullVerify: false,
          isFinalVerification: false,
        },
        description: safePattern
          ? `Run failing case "${safePattern}" in ${existingFailingFiles.join(', ')}`
          : `Run failing test file(s): ${existingFailingFiles.join(', ')}`,
      };

      const relatedArgs = ['run', ...relatedFiles];
      const relatedIsBroaderThanTargeted = !sameStringList(relatedArgs, targetedArgs);
      const relatedDiffersFromFull = !sameStringList(relatedArgs, fullArgs);

      const stages: PartialRerunStage[] = [];
      if (!sameStringList(targetedArgs, fullArgs)) {
        stages.push(targetedStage);
      }
      if (relatedIsBroaderThanTargeted && relatedDiffersFromFull) {
        stages.push({
          kind: 'related',
          label: 'related',
          spec: {
            ...specBase,
            args: relatedArgs,
            forceFullVerify: false,
            isFinalVerification: false,
          },
          description: `Run related test set: ${relatedFiles.join(', ')}`,
        });
      }
      stages.push(fullStage);

      if (stages.length === 1) {
        return {
          mode: 'fallback_full',
          reason: 'Targeted scope already equals full check; running full check directly.',
          evidence,
          stages: [fullStage],
        };
      }

      return {
        mode: 'staged_partial',
        reason: `Planned ${stages.map((s) => s.kind).join(' -> ')} partial rerun for ${existingFailingFiles.join(', ')}.`,
        evidence,
        stages,
      };
    }

    case 'go_test_vet': {
      const origArgs = options.originalSpec.args ?? [];
      if (origArgs[0] !== 'test') {
        return {
          mode: 'fallback_full',
          reason: 'go vet requires full package analysis; falling back to full check.',
          evidence,
          stages: [fullStage],
        };
      }
      const goTestNames = Array.from(
        new Set(
          evidence.failingCases
            .map((c) => c.testName?.trim())
            .filter((v): v is string => Boolean(v) && /^[A-Za-z0-9_./-]+$/u.test(v!)),
        ),
      );
      if (goTestNames.length === 0) {
        return {
          mode: 'fallback_full',
          reason: 'No parseable Go test name found; falling back to full check.',
          evidence,
          stages: [fullStage],
        };
      }
      const origPkgs = origArgs
        .slice(1)
        .filter((a, idx) => !a.startsWith('-') && origArgs[idx] !== '-run');
      const pkgArgs = origPkgs.length > 0 ? origPkgs : ['./...'];
      const relatedPkgs = (options.relatedFiles ?? []).filter(
        (p) => p === './...' || (/^\.\/[A-Za-z0-9._/-]+(?:\/\.\.\.)?$/u.test(p) && !p.includes('..')),
      );
      const targetedArgs = ['test', '-count=1', '-run', goTestNames[0]!, ...(relatedPkgs.length > 0 ? relatedPkgs : pkgArgs)];
      const relatedArgs = ['test', '-count=1', ...(relatedPkgs.length > 0 ? relatedPkgs : pkgArgs)];
      const fullNormalized = validateAndBuildCommandPlan(options.workspaceRoot, fullStage.spec);
      const fullArgs = fullNormalized.ok ? fullNormalized.plan.args : ['test', ...pkgArgs];

      const stages: PartialRerunStage[] = [
        {
          kind: 'targeted',
          label: 'targeted',
          spec: { ...specBase, args: targetedArgs, forceFullVerify: false, isFinalVerification: false },
          description: `Run failing Go test ${goTestNames[0]!}`,
        },
      ];
      if (!sameStringList(relatedArgs, fullArgs) && !sameStringList(relatedArgs, targetedArgs)) {
        stages.push({
          kind: 'related',
          label: 'related',
          spec: { ...specBase, args: relatedArgs, forceFullVerify: false, isFinalVerification: false },
          description: `Run related Go package(s): ${(relatedPkgs.length > 0 ? relatedPkgs : pkgArgs).join(', ')}`,
        });
      }
      stages.push(fullStage);
      return {
        mode: 'staged_partial',
        reason: `Planned ${stages.map((s) => s.kind).join(' -> ')} partial rerun for Go test ${goTestNames[0]!}.`,
        evidence,
        stages,
      };
    }

    case 'eslint_readonly': {
      const existingFailingFiles = resolveExistingContainedFiles(cwdRoot, evidence.failingFiles);
      if (existingFailingFiles.length === 0) {
        return {
          mode: 'fallback_full',
          reason: 'No failing lint files resolved inside workspace; falling back to full check.',
          evidence,
          stages: [fullStage],
        };
      }
      const relatedFiles = resolveExistingContainedFiles(cwdRoot, [
        ...existingFailingFiles,
        ...(options.relatedFiles ?? []),
        ...evidence.relatedDiffHint,
      ]);
      const fullNormalized = validateAndBuildCommandPlan(options.workspaceRoot, fullStage.spec);
      const fullArgs = fullNormalized.ok ? fullNormalized.plan.args : ['--no-cache', ...(options.originalSpec.args ?? [])];
      const targetedArgs = ['--no-cache', ...existingFailingFiles];
      const relatedArgs = ['--no-cache', ...relatedFiles];

      const stages: PartialRerunStage[] = [];
      if (!sameStringList(targetedArgs, fullArgs)) {
        stages.push({
          kind: 'targeted',
          label: 'targeted',
          spec: { ...specBase, args: targetedArgs, forceFullVerify: false, isFinalVerification: false },
          description: `Lint failing file(s): ${existingFailingFiles.join(', ')}`,
        });
      }
      if (!sameStringList(relatedArgs, targetedArgs) && !sameStringList(relatedArgs, fullArgs)) {
        stages.push({
          kind: 'related',
          label: 'related',
          spec: { ...specBase, args: relatedArgs, forceFullVerify: false, isFinalVerification: false },
          description: `Lint related file(s): ${relatedFiles.join(', ')}`,
        });
      }
      stages.push(fullStage);
      if (stages.length === 1) {
        return {
          mode: 'fallback_full',
          reason: 'Targeted lint scope already equals full check; running full check directly.',
          evidence,
          stages: [fullStage],
        };
      }
      return {
        mode: 'staged_partial',
        reason: `Planned ${stages.map((s) => s.kind).join(' -> ')} partial lint rerun.`,
        evidence,
        stages,
      };
    }

    default:
      return {
        mode: 'fallback_full',
        reason: `Template '${options.originalSpec.templateId}' requires whole-scope verification; running full check directly.`,
        evidence,
        stages: [fullStage],
      };
  }
}

function inspectTsconfigBuildFlags(
  cwdRealPath: string,
  planArgs: readonly string[],
): { readonly composite: boolean; readonly hasDeclarationDir: boolean } {
  const projIdx = planArgs.indexOf('--project');
  const projRel = projIdx >= 0 ? planArgs[projIdx + 1] : undefined;
  if (!projRel) return { composite: false, hasDeclarationDir: false };
  try {
    const raw = fs.readFileSync(path.resolve(cwdRealPath, projRel), 'utf8');
    // Strip JSONC comments/trailing commas lightly for compilerOptions inspection
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//gu, '')
      .replace(/^\s*\/\/.*$/gmu, '')
      .replace(/,\s*([}\]])/gu, '$1');
    const parsed = JSON.parse(stripped) as {
      compilerOptions?: { composite?: boolean; declarationDir?: string };
    };
    return {
      composite: parsed.compilerOptions?.composite === true,
      hasDeclarationDir: Boolean(parsed.compilerOptions?.declarationDir),
    };
  } catch {
    return { composite: false, hasDeclarationDir: false };
  }
}

interface SessionCachedCheckEntry {
  readonly workSessionId: string;
  readonly result: StandardCheckExecutionResult;
}

/**
 * Runs a consolidated read-only Git delivery inspection using sequential shell:false invocations:
 * 1. `git rev-parse --abbrev-ref HEAD`
 * 2. `git status --short --branch`
 * 3. `git rev-list --left-right --count @{u}...HEAD` (tolerates missing upstream)
 * 4. `git remote -v`
 */
async function runGitDeliveryAudit(options: {
  readonly processRunner: StandardCheckProcessRunner;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}): Promise<StandardCheckProcessOutput> {
  const startedAt = Date.now();
  const runGit = (args: readonly string[]): Promise<StandardCheckProcessOutput> => {
    const remainingMs = Math.max(500, options.timeoutMs - (Date.now() - startedAt));
    return options.processRunner({
      command: 'git',
      args,
      cwd: options.cwd,
      env: options.env,
      timeoutMs: remainingMs,
      maxOutputBytes: options.maxOutputBytes,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  };

  const branchProc = await runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branchProc.timedOut || branchProc.exitCode !== 0) {
    return {
      exitCode: branchProc.exitCode,
      stdout: branchProc.stdout,
      stderr: branchProc.stderr || 'Failed to resolve current git branch (rev-parse --abbrev-ref HEAD).',
      timedOut: branchProc.timedOut,
      durationMs: Date.now() - startedAt,
    };
  }
  const branch = branchProc.stdout.trim() || '(unknown)';

  const statusProc = await runGit(['status', '--short', '--branch']);
  if (statusProc.timedOut || statusProc.exitCode !== 0) {
    return {
      exitCode: statusProc.exitCode,
      stdout: statusProc.stdout,
      stderr: statusProc.stderr || 'Failed to inspect git status (--short --branch).',
      timedOut: statusProc.timedOut,
      durationMs: Date.now() - startedAt,
    };
  }
  const statusLines = statusProc.stdout
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter(Boolean);
  const dirtyLines = statusLines.filter((line) => !line.startsWith('## '));
  const dirtyCount = dirtyLines.length;

  let hasUpstream = false;
  let ahead = 'n/a';
  let behind = 'n/a';
  const revListProc = await runGit(['rev-list', '--left-right', '--count', '@{u}...HEAD']);
  if (revListProc.timedOut) {
    return {
      exitCode: revListProc.exitCode,
      stdout: revListProc.stdout,
      stderr: revListProc.stderr || 'Timed out checking ahead/behind against upstream.',
      timedOut: true,
      durationMs: Date.now() - startedAt,
    };
  }
  if (revListProc.exitCode === 0) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(revListProc.stdout.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      hasUpstream = true;
      behind = match[1];
      ahead = match[2];
    }
  }

  const remoteProc = await runGit(['remote', '-v']);
  if (remoteProc.timedOut || remoteProc.exitCode !== 0) {
    return {
      exitCode: remoteProc.exitCode,
      stdout: remoteProc.stdout,
      stderr: remoteProc.stderr || 'Failed to inspect git remotes (remote -v).',
      timedOut: remoteProc.timedOut,
      durationMs: Date.now() - startedAt,
    };
  }
  const remoteLines = remoteProc.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const remoteNames = Array.from(
    new Set(remoteLines.map((line) => line.split(/\s+/u)[0]).filter((name): name is string => Boolean(name))),
  );

  const consolidatedStdout = [
    '[git_delivery_audit]',
    `branch: ${branch}`,
    `dirty_count: ${dirtyCount}`,
    `upstream: ${hasUpstream ? 'configured' : 'none'}`,
    `ahead: ${ahead}`,
    `behind: ${behind}`,
    `remotes: ${remoteNames.length > 0 ? remoteNames.join(', ') : 'none'}`,
    '--- status ---',
    statusLines.length > 0 ? statusLines.join('\n') : '(clean)',
    '--- remotes ---',
    remoteLines.length > 0 ? remoteLines.join('\n') : '(none)',
  ].join('\n');

  return {
    exitCode: 0,
    stdout: consolidatedStdout,
    stderr: '',
    timedOut: false,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Controlled executor for B3 (whitelisted, parameter-validated, permission-checked read-only
 * standard checks) + B4 (incremental verification with complete input-proof fingerprinting,
 * same-scope in-flight deduplication, session-scoped success cache, and forced final full verify)
 * + B5 (structured failure evidence extraction and targeted -> related -> mandatory full rerun).
 */
export class StandardCheckExecutor {
  private readonly envOverride: Readonly<Record<string, string | undefined>> | undefined;
  private readonly standardCheckEnabledOverride: boolean | undefined;
  private readonly incrementalVerifyEnabledOverride: boolean | undefined;
  private readonly partialRerunEnabledOverride: boolean | undefined;
  private readonly processRunner: StandardCheckProcessRunner;
  private readonly issueLog: RuntimeErrorLogger | undefined;
  private readonly inFlightByKey = new Map<string, Promise<StandardCheckExecutionResult>>();
  private readonly sessionCacheByKey = new Map<string, SessionCachedCheckEntry>();

  constructor(options: StandardCheckExecutorOptions = {}) {
    this.envOverride = options.env;
    this.standardCheckEnabledOverride = options.standardCheckEnabled;
    this.incrementalVerifyEnabledOverride = options.incrementalVerifyEnabled;
    this.partialRerunEnabledOverride = options.partialRerunEnabled;
    this.processRunner = options.processRunner ?? defaultProcessRunner;
    this.issueLog = options.issueLog;
  }

  isStandardCheckEnabled(): boolean {
    return resolveStandardCheckEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.standardCheckEnabledOverride !== undefined
        ? { override: this.standardCheckEnabledOverride }
        : {}),
    });
  }

  isIncrementalVerifyEnabled(): boolean {
    return resolveIncrementalVerifyEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.incrementalVerifyEnabledOverride !== undefined
        ? { override: this.incrementalVerifyEnabledOverride }
        : {}),
    });
  }

  isPartialRerunEnabled(): boolean {
    return resolvePartialRerunEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.partialRerunEnabledOverride !== undefined
        ? { override: this.partialRerunEnabledOverride }
        : {}),
    });
  }

  planPartialRerun(
    options: Omit<PlanPartialRerunOptions, 'partialRerunEnabled'> & {
      readonly partialRerunEnabled?: boolean;
    },
  ): PartialRerunPlan {
    return planPartialRerun({
      ...options,
      partialRerunEnabled: options.partialRerunEnabled ?? this.isPartialRerunEnabled(),
    });
  }

  async executePartialRerun(
    options: Omit<PlanPartialRerunOptions, 'workspaceRoot' | 'partialRerunEnabled'> & {
      readonly partialRerunEnabled?: boolean;
    },
    ctx: StandardCheckExecutionContext,
  ): Promise<PartialRerunExecutionResult> {
    const plan = this.planPartialRerun({
      ...options,
      workspaceRoot: ctx.workspaceRoot,
      ...(options.partialRerunEnabled !== undefined
        ? { partialRerunEnabled: options.partialRerunEnabled }
        : {}),
    });

    if (plan.mode === 'blocked_side_effect') {
      this.issueLog?.recordRuntimeError({
        level: 'warn',
        source: 'check',
        code: 'CHECK_SIDE_EFFECT_BLOCKED',
        message: `Standard check partial rerun blocked due to external side effects (${options.originalSpec.templateId}): ${plan.reason}`,
        workSessionId: ctx.workSessionId,
        metadata: {
          templateId: options.originalSpec.templateId,
          reason: plan.reason,
        },
      });
      return {
        status: 'blocked_side_effect',
        plan,
        stages: [],
        finalFullCheckExecuted: false,
        finalFullCheckPassed: false,
        latestFailureEvidence: plan.evidence,
        reason: plan.reason,
      };
    }

    const executedStages: PartialRerunStageExecution[] = [];
    for (const stage of plan.stages) {
      const res = await this.execute(stage.spec, ctx);
      executedStages.push({ kind: stage.kind, label: stage.label, result: res });

      if (res.status === 'disabled' || res.status === 'denied') {
        return {
          status: res.status,
          plan,
          stages: executedStages,
          failedStage: stage.kind,
          finalFullCheckExecuted: stage.kind === 'full' && res.executed,
          finalFullCheckPassed: false,
          ...(res.reason ? { reason: res.reason } : {}),
        };
      }

      if (res.status !== 'passed') {
        const freshEvidence =
          res.failureEvidence ??
          extractStructuredFailureEvidence(res.fullRedactedLog ?? res.redactedLog, {
            ...(res.command ? { command: res.command } : {}),
            workspaceRoot: ctx.workspaceRoot,
            ...(options.diffFiles ? { diffFiles: options.diffFiles } : {}),
            ...(options.logRefId ? { logRefId: `${options.logRefId}:${stage.kind}` } : {}),
          });
        return {
          status: 'failed',
          plan,
          stages: executedStages,
          failedStage: stage.kind,
          finalFullCheckExecuted: stage.kind === 'full',
          finalFullCheckPassed: false,
          latestFailureEvidence: freshEvidence,
          reason:
            res.reason ??
            `Partial rerun stage '${stage.kind}' failed with exit code ${res.exitCode ?? 'null'}.`,
        };
      }
    }

    const finalStage = executedStages[executedStages.length - 1];
    const finalFullExecuted = finalStage?.kind === 'full' && finalStage.result.executed;
    const finalFullPassed = finalFullExecuted && finalStage.result.status === 'passed';

    return {
      status: finalFullPassed ? 'passed' : 'failed',
      plan,
      stages: executedStages,
      finalFullCheckExecuted: finalFullExecuted,
      finalFullCheckPassed: finalFullPassed,
      ...(!finalFullPassed
        ? { reason: 'Mandatory final full verification check did not complete successfully.' }
        : {}),
    };
  }

  clearSessionCache(workSessionId: string): void {
    for (const [k, v] of this.sessionCacheByKey.entries()) {
      if (v.workSessionId === workSessionId) {
        this.sessionCacheByKey.delete(k);
      }
    }
  }

  async execute(
    spec: StandardCheckSpec,
    ctx: StandardCheckExecutionContext,
  ): Promise<StandardCheckExecutionResult> {
    const timeoutMs = Math.min(
      MAX_STANDARD_CHECK_TIMEOUT_MS,
      Math.max(500, Math.trunc(spec.timeoutMs ?? DEFAULT_STANDARD_CHECK_TIMEOUT_MS)),
    );
    const maxOutputBytes = Math.min(
      MAX_STANDARD_CHECK_OUTPUT_BYTES,
      Math.max(1024, Math.trunc(spec.maxOutputBytes ?? DEFAULT_STANDARD_CHECK_OUTPUT_BYTES)),
    );
    const resourceBounds: StandardCheckResourceBounds = { timeoutMs, maxOutputBytes };
    const forcedFullVerify = Boolean(spec.forceFullVerify || spec.isFinalVerification);

    if (!this.isStandardCheckEnabled()) {
      return {
        status: 'disabled',
        executed: false,
        templateId: spec.templateId,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        resourceBounds,
        redactedLog: '',
        reason: 'Standard check executor disabled (ORC_EXP_STANDARD_CHECK=0).',
        cacheHit: false,
        dedupedInFlight: false,
        forcedFullVerify,
      };
    }

    // 1. Strict template, argument, and workspace containment validation (zero side effects on failure)
    const validated = validateAndBuildCommandPlan(ctx.workspaceRoot, spec);
    if (!validated.ok) {
      const validationReason = `[${spec.templateId}] ${validated.reason}`;
      this.issueLog?.recordRuntimeError({
        level: 'warn',
        source: 'check',
        code: 'CHECK_DENIED',
        message: `Standard check '${spec.templateId}' validation rejected: ${validated.reason}`,
        workSessionId: ctx.workSessionId,
        metadata: {
          templateId: spec.templateId,
          reason: validated.reason,
          ...(ctx.effectiveRoleId ? { roleId: ctx.effectiveRoleId } : {}),
          permissionMode: ctx.permissionMode,
        },
      });
      return {
        status: 'denied',
        executed: false,
        templateId: spec.templateId,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        resourceBounds,
        redactedLog: '',
        reason: validationReason,
        cacheHit: false,
        dedupedInFlight: false,
        forcedFullVerify,
      };
    }
    const { plan } = validated;

    // 2. Role validation
    if (ctx.effectiveRoleId && !ALLOWED_CHECK_ROLES.has(ctx.effectiveRoleId)) {
      const roleReason = `[${spec.templateId}] Role '${ctx.effectiveRoleId}' is not permitted to execute standard checks.`;
      this.issueLog?.recordRuntimeError({
        level: 'warn',
        source: 'check',
        code: 'CHECK_DENIED',
        message: roleReason,
        workSessionId: ctx.workSessionId,
        metadata: {
          templateId: spec.templateId,
          command: plan.displayCommand,
          roleId: ctx.effectiveRoleId,
          permissionMode: ctx.permissionMode,
        },
      });
      return {
        status: 'denied',
        executed: false,
        templateId: spec.templateId,
        command: plan.displayCommand,
        args: plan.args,
        cwd: plan.cwdRelative,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        resourceBounds,
        redactedLog: '',
        reason: roleReason,
        cacheHit: false,
        dedupedInFlight: false,
        forcedFullVerify,
      };
    }

    // 3. Single-source-of-truth permission-policy + approval gate (zero side effects on deny)
    const effectiveMode: PermissionMode = ctx.effectiveRoleId
      ? resolveEffectiveRolePermission(ctx.effectiveRoleId, ctx.permissionMode)
      : ctx.permissionMode;

    const permissionPolicy = createPermissionPolicyHandler({
      mode: effectiveMode,
      agentMode: 'task_worker',
      cwd: plan.cwdRealPath,
      isWorkspaceReadOnly: () => Boolean(ctx.isWorkspaceReadOnly),
      dangerGuard: true,
      ...(ctx.turnDangerGrants ? { turnDangerGrants: ctx.turnDangerGrants } : {}),
      ...(ctx.onAskPermission ? { onAsk: ctx.onAskPermission } : {}),
    });

    const decision = await permissionPolicy(
      {
        requestId: `stdchk_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        toolName: 'bash',
        toolKind: 'execute',
        input: { command: plan.displayCommand },
      },
      ctx.signal ?? new AbortController().signal,
    );

    if (decision.outcome !== 'allow') {
      const policyDenyReason = `[${spec.templateId}] Denied by permission policy (${decision.reason ?? decision.outcome}).`;
      this.issueLog?.recordRuntimeError({
        level: 'warn',
        source: 'check',
        code: 'CHECK_DENIED',
        message: `Standard check '${plan.displayCommand}' denied: ${policyDenyReason}`,
        workSessionId: ctx.workSessionId,
        metadata: {
          templateId: spec.templateId,
          command: plan.displayCommand,
          reason: decision.reason ?? decision.outcome,
          ...(ctx.effectiveRoleId ? { roleId: ctx.effectiveRoleId } : {}),
          permissionMode: effectiveMode,
        },
      });
      return {
        status: 'denied',
        executed: false,
        templateId: spec.templateId,
        command: plan.displayCommand,
        args: plan.args,
        cwd: plan.cwdRelative,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        resourceBounds,
        redactedLog: '',
        reason: policyDenyReason,
        cacheHit: false,
        dedupedInFlight: false,
        forcedFullVerify,
      };
    }

    // 4. Sanitize env & compute complete B4 input-proof fingerprint
    const { env: sanitizedEnv, envFingerprint } = buildSanitizedEnv(
      this.envOverride ?? process.env,
      spec.extraEnv,
    );

    const preFingerprint = computeVerificationFingerprint({
      workspaceRoot: ctx.workspaceRoot,
      plan,
      templateId: spec.templateId,
      ...(spec.inputFiles !== undefined ? { explicitInputFiles: spec.inputFiles } : {}),
      envFingerprint,
      ...(ctx.toolVersionOverride ? { toolVersionOverride: ctx.toolVersionOverride } : {}),
    });

    const permissionScopeKey = [
      ctx.workSessionId,
      ctx.domainId,
      effectiveMode,
      ctx.effectiveRoleId ?? '',
      ctx.isWorkspaceReadOnly ? 'ro' : 'rw',
    ].join('|');
    const dedupeKey = `${permissionScopeKey}::${preFingerprint.fingerprint}`;

    const incrementalEnabled = this.isIncrementalVerifyEnabled();
    const canUseIncremental =
      incrementalEnabled && !forcedFullVerify && preFingerprint.proofComplete;

    // 5. Session-scoped cache hit (ONLY when incremental enabled, not final full verify, and proof complete)
    if (canUseIncremental) {
      const cached = this.sessionCacheByKey.get(dedupeKey);
      if (cached && cached.workSessionId === ctx.workSessionId) {
        return {
          ...cached.result,
          fingerprint: preFingerprint,
          cacheHit: true,
          dedupedInFlight: false,
          forcedFullVerify: false,
        };
      }

      // 6. Merge identical in-flight read-only check in the same permission scope
      const existingInFlight = this.inFlightByKey.get(dedupeKey);
      if (existingInFlight) {
        const shared = await existingInFlight;
        return {
          ...shared,
          cacheHit: false,
          dedupedInFlight: true,
          forcedFullVerify: false,
        };
      }
    }

    // 7. Execute controlled process directly (shell: false)
    const runPromise = (async (): Promise<StandardCheckExecutionResult> => {
      let proc: StandardCheckProcessOutput;
      if (spec.templateId === 'git_delivery_audit') {
        proc = await runGitDeliveryAudit({
          processRunner: this.processRunner,
          cwd: plan.cwdRealPath,
          env: sanitizedEnv,
          timeoutMs,
          maxOutputBytes,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      } else if (spec.templateId === 'build_check' && !plan.args.includes('--noEmit')) {
        const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-build-check-'));
        try {
          const tsFlags = inspectTsconfigBuildFlags(plan.cwdRealPath, plan.args);
          const isolatedArgs: string[] = [...plan.args, '--outDir', tmpOutDir];
          if (tsFlags.hasDeclarationDir) {
            isolatedArgs.push('--declarationDir', tmpOutDir);
          }
          if (tsFlags.composite) {
            isolatedArgs.push('--tsBuildInfoFile', path.join(tmpOutDir, '.tsbuildinfo'));
          } else {
            isolatedArgs.push('--incremental', 'false');
          }
          proc = await this.processRunner({
            command: plan.command,
            args: isolatedArgs,
            cwd: plan.cwdRealPath,
            env: sanitizedEnv,
            timeoutMs,
            maxOutputBytes,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
        } finally {
          fs.rmSync(tmpOutDir, { recursive: true, force: true });
        }
      } else {
        proc = await this.processRunner({
          command: plan.command,
          args: plan.args,
          cwd: plan.cwdRealPath,
          env: sanitizedEnv,
          timeoutMs,
          maxOutputBytes,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      }

      const fullRedactedLog = redactFullCheckLog(proc.stdout, proc.stderr);
      const redactedLog = redactCheckLog(proc.stdout, proc.stderr);
      const passed = proc.exitCode === 0 && !proc.timedOut;

      // Post-run fingerprint verification: if any input changed during execution, refuse to cache
      let changedDuringRun = false;
      if (preFingerprint.proofComplete) {
        const postFingerprint = computeVerificationFingerprint({
          workspaceRoot: ctx.workspaceRoot,
          plan,
          templateId: spec.templateId,
          ...(spec.inputFiles !== undefined ? { explicitInputFiles: spec.inputFiles } : {}),
          envFingerprint,
          ...(ctx.toolVersionOverride ? { toolVersionOverride: ctx.toolVersionOverride } : {}),
        });
        if (postFingerprint.fingerprint !== preFingerprint.fingerprint) {
          changedDuringRun = true;
        }
      }

      const failureEvidence = !passed
        ? extractStructuredFailureEvidence(fullRedactedLog, {
            command: plan.displayCommand,
            workspaceRoot: ctx.workspaceRoot,
            logRefId: `${ctx.workSessionId}:${spec.templateId}:${preFingerprint.fingerprint.slice(0, 8)}`,
          })
        : undefined;

      if (!passed && !ctx.signal?.aborted) {
        const failReason = proc.timedOut
          ? `Standard check '${plan.displayCommand}' timed out after ${timeoutMs}ms.`
          : `Standard check '${plan.displayCommand}' exited with code ${proc.exitCode ?? 'null'}.`;
        const logExcerpt = formatStandardCheckFailureDetail({
          ...(failureEvidence ? { evidence: failureEvidence } : {}),
          ...(redactedLog ? { rawLog: redactedLog } : {}),
          maxChars: 400,
        });
        this.issueLog?.recordRuntimeError({
          level: 'error',
          source: 'check',
          code: proc.timedOut ? 'CHECK_TIMEOUT' : 'CHECK_FAILED',
          message: failReason,
          workSessionId: ctx.workSessionId,
          metadata: {
            templateId: spec.templateId,
            command: plan.displayCommand,
            exitCode: proc.exitCode,
            timedOut: proc.timedOut,
            durationMs: proc.durationMs,
            ...(logExcerpt ? { logExcerpt } : {}),
          },
        });
      }

      const missingGrepomBinary =
        spec.templateId === 'secret_scan' &&
        proc.exitCode === null &&
        !proc.timedOut &&
        /\bENOENT\b/iu.test(proc.stderr);
      const failureReason = proc.timedOut
        ? `Standard check timed out after ${timeoutMs}ms. (template=${spec.templateId}, duration=${proc.durationMs}ms)`
        : missingGrepomBinary
          ? `Standard check exited with code null. (template=secret_scan, duration=${proc.durationMs}ms; 'grepom' binary not found in PATH — install grepom or ensure it is on PATH)`
          : `Standard check exited with code ${proc.exitCode ?? 'null'}. (template=${spec.templateId}, duration=${proc.durationMs}ms)`;

      const result: StandardCheckExecutionResult = {
        status: passed ? 'passed' : 'failed',
        executed: true,
        templateId: spec.templateId,
        command: plan.displayCommand,
        args: plan.args,
        cwd: plan.cwdRelative,
        exitCode: proc.exitCode,
        timedOut: proc.timedOut,
        durationMs: proc.durationMs,
        resourceBounds,
        redactedLog,
        fullRedactedLog,
        ...(!passed
          ? {
              reason: failureReason,
              ...(failureEvidence ? { failureEvidence } : {}),
            }
          : {}),
        fingerprint: preFingerprint,
        cacheHit: false,
        dedupedInFlight: false,
        forcedFullVerify,
        ...(changedDuringRun ? { changedDuringRun: true } : {}),
      };

      // Cache successful, proven, non-mutated results within current session only
      if (incrementalEnabled && passed && preFingerprint.proofComplete && !changedDuringRun) {
        this.sessionCacheByKey.set(dedupeKey, {
          workSessionId: ctx.workSessionId,
          result,
        });
      }

      return result;
    })();

    if (canUseIncremental) {
      this.inFlightByKey.set(dedupeKey, runPromise);
      try {
        return await runPromise;
      } finally {
        if (this.inFlightByKey.get(dedupeKey) === runPromise) {
          this.inFlightByKey.delete(dedupeKey);
        }
      }
    }

    return await runPromise;
  }
}

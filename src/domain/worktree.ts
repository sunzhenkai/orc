import type { WorkSession, WorkSessionPolicy } from './types.js';

export const WORKTREE_STATUSES = ['active', 'cleaned', 'missing'] as const;
export type WorktreeStatus = (typeof WORKTREE_STATUSES)[number];

export interface WorktreeInfo {
  /** Original working directory before worktree isolation (repo root or subdirectory inside it). */
  readonly sourceCwd: string;
  /** Primary Git repository root (main checkout, never a linked worktree). */
  readonly repoRoot: string;
  /** Linked Git worktree root directory (e.g. `<repoRoot>/.worktrees/s-35-fix-markdown`). */
  readonly worktreePath: string;
  /** Effective execution cwd inside the worktree (preserves relative subdirectory when applicable). */
  readonly worktreeCwd: string;
  /** Dedicated session Git branch name (e.g. `session/s-35-fix-markdown`). */
  readonly branch: string;
  /** Base branch name at creation time (or `HEAD` when detached). */
  readonly baseBranch: string;
  /** Base commit SHA at creation time. */
  readonly baseCommit: string;
  /** Lifecycle status of this worktree binding. */
  readonly status: WorktreeStatus;
  readonly createdAt: string;
  readonly cleanedAt?: string;
}

export function isWorktreeStatus(value: unknown): value is WorktreeStatus {
  return typeof value === 'string' && (WORKTREE_STATUSES as readonly string[]).includes(value);
}

export function normalizeStoredWorktree(raw: unknown): WorktreeInfo | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const sourceCwd = typeof rec['sourceCwd'] === 'string' ? rec['sourceCwd'].trim() : '';
  const repoRoot = typeof rec['repoRoot'] === 'string' ? rec['repoRoot'].trim() : '';
  const worktreePath = typeof rec['worktreePath'] === 'string' ? rec['worktreePath'].trim() : '';
  const worktreeCwd =
    typeof rec['worktreeCwd'] === 'string' && rec['worktreeCwd'].trim()
      ? rec['worktreeCwd'].trim()
      : worktreePath;
  const branch = typeof rec['branch'] === 'string' ? rec['branch'].trim() : '';
  const baseBranch =
    typeof rec['baseBranch'] === 'string' && rec['baseBranch'].trim()
      ? rec['baseBranch'].trim()
      : 'HEAD';
  const baseCommit = typeof rec['baseCommit'] === 'string' ? rec['baseCommit'].trim() : '';
  const status: WorktreeStatus = isWorktreeStatus(rec['status']) ? rec['status'] : 'active';
  const createdAt =
    typeof rec['createdAt'] === 'string' && rec['createdAt'].trim()
      ? rec['createdAt'].trim()
      : new Date().toISOString();
  const cleanedAt =
    typeof rec['cleanedAt'] === 'string' && rec['cleanedAt'].trim()
      ? rec['cleanedAt'].trim()
      : undefined;

  if (!sourceCwd || !repoRoot || !worktreePath || !branch) {
    return undefined;
  }

  return {
    sourceCwd,
    repoRoot,
    worktreePath,
    worktreeCwd,
    branch,
    baseBranch,
    baseCommit,
    status,
    createdAt,
    ...(cleanedAt ? { cleanedAt } : {}),
  };
}

export function parseWorktreeEnvFlag(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean | undefined {
  const raw = env['ORC_WORKTREE'];
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return undefined;
  if (cleaned === '1' || cleaned === 'true' || cleaned === 'on' || cleaned === 'yes') {
    return true;
  }
  if (cleaned === '0' || cleaned === 'false' || cleaned === 'off' || cleaned === 'no') {
    return false;
  }
  return undefined;
}

export function slugifyWorktreeSegment(raw: string, maxLen = 32): string {
  const normalized = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .replace(/-{2,}/gu, '-');
  if (!normalized) return '';
  if (normalized.length <= maxLen) return normalized;
  return normalized.slice(0, maxLen).replace(/-+$/gu, '');
}

export interface WorktreeNamePair {
  readonly dirName: string;
  readonly branchName: string;
}

/**
 * Builds deterministic, Git-ref-safe directory and branch names for a work session worktree:
 * - dirName: `<code-lower>-<slug>`
 * - branchName: `session/<dirName>`
 */
export function buildSessionWorktreeNames(
  sessionCode: string,
  title: string,
  options?: { readonly suffix?: string; readonly repoLabel?: string },
): WorktreeNamePair {
  const codeSlug = slugifyWorktreeSegment(sessionCode, 16) || 'session';
  const titleSlug = slugifyWorktreeSegment(title, 28);
  const repoSlug = options?.repoLabel ? slugifyWorktreeSegment(options.repoLabel, 18) : '';
  const suffixSlug = options?.suffix ? slugifyWorktreeSegment(options.suffix, 12) : '';

  const parts = [codeSlug];
  if (repoSlug && repoSlug !== codeSlug) parts.push(repoSlug);
  if (titleSlug && titleSlug !== codeSlug && titleSlug !== repoSlug) parts.push(titleSlug);
  if (suffixSlug) parts.push(suffixSlug);

  const dirName = parts.join('-').replace(/\.lock$/iu, '-wt').slice(0, 64).replace(/-+$/gu, '');
  return {
    dirName,
    branchName: `session/${dirName}`,
  };
}

export function sanitizeCustomBranchName(rawBranch: string): string {
  const cleaned = rawBranch
    .trim()
    .replace(/\s+/gu, '-')
    .replace(/[~^:?*[\]\\@{}\x00-\x1f\x7f]+/gu, '-')
    .replace(/\.{2,}/gu, '-')
    .replace(/\/{2,}/gu, '/')
    .replace(/^\/+|\/+$/gu, '')
    .replace(/\.+$/gu, '');
  if (!cleaned || cleaned === 'HEAD' || cleaned.endsWith('.lock')) {
    throw new Error(`Invalid Git branch name '${rawBranch}'.`);
  }
  return cleaned;
}

const CODING_PRESETS = new Set(['ship', 'fix', 'shape', 'epic']);

/**
 * Decides whether a work session should automatically provision an isolated git worktree on start.
 * Follows the on-demand worktree policy (D-4):
 * - Explicit per-call override (`--worktree` / `--no-worktree`) always wins.
 * - `noWorktree`, `readonly_only`, `$research`, or `$quick` never auto-provision.
 * - Coding presets (`$ship`, `$fix`, `$shape`, `$epic`) or `requireWorktree` (e.g. Main pre-write
 *   auto-offload) auto-provision when `defaultEnabled` is true.
 * - Generic/readonly-budget sessions stay worktree-free until coding starts (`session_prepare_worktree`).
 */
export function shouldAutoProvisionWorktree(
  policy: Pick<WorkSessionPolicy, 'phaseGate' | 'preset' | 'noWorktree'> | undefined,
  options: {
    readonly defaultEnabled: boolean;
    readonly explicitOverride?: boolean;
    readonly requireWorktree?: boolean;
  },
): boolean {
  if (options.explicitOverride !== undefined) {
    return options.explicitOverride;
  }
  if (policy?.noWorktree) {
    return false;
  }
  if (!options.defaultEnabled) {
    return false;
  }
  if (
    policy?.phaseGate === 'readonly_only' ||
    policy?.preset === 'research' ||
    policy?.preset === 'quick'
  ) {
    return false;
  }
  if (options.requireWorktree) {
    return true;
  }
  if (policy?.preset && CODING_PRESETS.has(policy.preset)) {
    return true;
  }
  return false;
}

export function formatWorktreeShortBadge(worktree?: WorktreeInfo): string | undefined {
  if (!worktree || worktree.status !== 'active') return undefined;
  return `⎇ ${worktree.branch}`;
}

export interface WorktreeDirectiveOptions {
  readonly session?: Pick<WorkSession, 'code' | 'cwd' | 'policy' | 'worktree'>;
  readonly autoWorktreeEnabled: boolean;
}

export function buildWorktreePolicyLines(options: WorktreeDirectiveOptions): readonly string[] {
  const { session, autoWorktreeEnabled } = options;
  const activeWt = session?.worktree?.status === 'active' ? session.worktree : undefined;

  if (activeWt) {
    return [
      '- **Git Worktree Isolation (ACTIVE — bound to this work session)**:',
      `  - This work session is ALREADY isolated in a dedicated Git worktree: \`${activeWt.worktreeCwd}\` (worktree root \`${activeWt.worktreePath}\`, branch \`${activeWt.branch}\`, base \`${activeWt.baseBranch}\`${activeWt.baseCommit ? `@${activeWt.baseCommit.slice(0, 7)}` : ''}, main repo \`${activeWt.repoRoot}\`).`,
      '  - All reads, edits, builds, and tests run inside this worktree — completely isolated from the user’s main checkout. **NEVER** propose editing directly in the main `main`/`master` checkout unless the user explicitly opts out.',
      `  - During delivery wrap-up, commit inside this worktree on \`${activeWt.branch}\`, and after user confirmation merge into \`${activeWt.baseBranch}\` in \`${activeWt.repoRoot}\` and remove the clean worktree/branch via \`session_cleanup_worktree\`.`,
    ];
  }

  if (session?.policy.preset === 'quick') {
    return [
      '- **Git Worktree Policy**: `$quick` sessions run directly in the current working directory without auto-creating a worktree. Pass `--worktree` at launch or call `session_prepare_worktree` when isolation is needed.',
    ];
  }

  if (!autoWorktreeEnabled) {
    return [
      '- **Git Worktree Policy**: Automatic worktree creation is currently disabled (`useWorktree=off`). You can still isolate risky changes on demand via `session_prepare_worktree` or ask the user before modifying a dirty main checkout.',
    ];
  }

  if (session?.policy.phaseGate === 'readonly_only' || session?.policy.preset === 'research') {
    return [
      '- **Git Worktree Policy**: Read-only research sessions skip worktree creation. If unlocked for code edits later, call `session_prepare_worktree` before writing repository files.',
    ];
  }

  return [
    '- **Git Worktree Isolation (on-demand policy)**:',
    '  - This work session currently has no linked worktree yet. Before editing any target Git repository, call `session_prepare_worktree` (passing `targetRepoCwd` in multi-repo workspaces) to isolate changes cleanly rather than editing directly on `main`/`master`.',
  ];
}

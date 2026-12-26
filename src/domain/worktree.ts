import type { Task, TaskExecutionPolicy } from './types.js';

export const TASK_WORKTREE_STATUSES = ['active', 'cleaned', 'missing'] as const;
export type TaskWorktreeStatus = (typeof TASK_WORKTREE_STATUSES)[number];

export interface TaskWorktreeInfo {
  /** Original working directory before worktree isolation (repo root or subdirectory inside it). */
  readonly sourceCwd: string;
  /** Primary Git repository root (main checkout, never a linked worktree). */
  readonly repoRoot: string;
  /** Linked Git worktree root directory (e.g. `<repoRoot>/.worktrees/p-12-fix-markdown`). */
  readonly worktreePath: string;
  /** Effective execution cwd inside the worktree (preserves relative subdirectory when applicable). */
  readonly worktreeCwd: string;
  /** Dedicated task Git branch name (e.g. `task/p-12-fix-markdown`). */
  readonly branch: string;
  /** Base branch name at creation time (or `HEAD` when detached). */
  readonly baseBranch: string;
  /** Base commit SHA at creation time. */
  readonly baseCommit: string;
  /** Lifecycle status of this worktree binding. */
  readonly status: TaskWorktreeStatus;
  readonly createdAt: string;
  readonly cleanedAt?: string;
}

export function isTaskWorktreeStatus(value: unknown): value is TaskWorktreeStatus {
  return typeof value === 'string' && (TASK_WORKTREE_STATUSES as readonly string[]).includes(value);
}

export function normalizeStoredTaskWorktree(raw: unknown): TaskWorktreeInfo | undefined {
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
  const status: TaskWorktreeStatus = isTaskWorktreeStatus(rec['status']) ? rec['status'] : 'active';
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

/**
 * Parses `ORC_WORKTREE` environment override (`1|on|true|yes` vs `0|off|false|no`).
 * Returns `undefined` when unset or unrecognized so saved `UiPreferences.useWorktree` applies.
 */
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

/**
 * Produces a safe ASCII kebab-case slug suitable for directory names and Git branch refs.
 * Returns empty string when the input contains no ASCII alphanumeric tokens.
 */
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

export interface TaskWorktreeNamePair {
  readonly dirName: string;
  readonly branchName: string;
}

/**
 * Builds deterministic, Git-ref-safe directory and branch names for a task worktree:
 * - dirName: `<code-lower>-<slug>` (or `<code-lower>` if title has no ASCII tokens)
 * - branchName: `task/<dirName>`
 */
export function buildTaskWorktreeNames(
  taskCode: string,
  title: string,
  options?: { readonly suffix?: string; readonly repoLabel?: string },
): TaskWorktreeNamePair {
  const codeSlug = slugifyWorktreeSegment(taskCode, 16) || 'task';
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
    branchName: `task/${dirName}`,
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

/**
 * Decides whether a task should automatically provision an isolated git worktree.
 * Explicit per-call override wins; otherwise follows default enabled state and skips
 * purely read-only tasks (`phaseGate === 'readonly_only'`).
 */
export function shouldAutoProvisionWorktree(
  policy: Pick<TaskExecutionPolicy, 'phaseGate' | 'preset' | 'noWorktree'> | undefined,
  options: {
    readonly defaultEnabled: boolean;
    readonly explicitOverride?: boolean;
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
  if (policy?.phaseGate === 'readonly_only' || policy?.preset === 'research') {
    return false;
  }
  return true;
}

export function formatWorktreeShortBadge(worktree?: TaskWorktreeInfo): string | undefined {
  if (!worktree || worktree.status !== 'active') return undefined;
  return `⎇ ${worktree.branch}`;
}

export interface WorktreeDirectiveOptions {
  readonly task?: Pick<Task, 'code' | 'cwd' | 'policy' | 'worktree'>;
  readonly autoWorktreeEnabled: boolean;
}

/**
 * Shared prompt directive instructing Orchestrator / Sage / Preset agents to honor
 * orc's default Git worktree isolation and never propose editing directly on main/master.
 */
export function buildWorktreePolicyLines(options: WorktreeDirectiveOptions): readonly string[] {
  const { task, autoWorktreeEnabled } = options;
  const activeWt = task?.worktree?.status === 'active' ? task.worktree : undefined;

  if (activeWt) {
    return [
      '- **Git Worktree Isolation (ACTIVE — default isolation bound to this task)**:',
      `  - This task is ALREADY isolated in a dedicated Git worktree: \`${activeWt.worktreeCwd}\` (worktree root \`${activeWt.worktreePath}\`, branch \`${activeWt.branch}\`, base \`${activeWt.baseBranch}\`${activeWt.baseCommit ? `@${activeWt.baseCommit.slice(0, 7)}` : ''}, main repo \`${activeWt.repoRoot}\`).`,
      '  - All reads, edits, builds, and tests for this task run inside this worktree — completely isolated from any uncommitted changes on the user’s main checkout. **NEVER** propose editing directly in the main `main`/`master` checkout or overlaying on top of the user’s uncommitted changes unless the user explicitly opts out.',
      '  - During delivery wrap-up, commit inside this worktree on `' +
        activeWt.branch +
        '`, and after user confirmation merge into `' +
        activeWt.baseBranch +
        '` in `' +
        activeWt.repoRoot +
        '` and remove the clean worktree/branch via `orch_cleanup_worktree` (never force-remove a dirty or unmerged worktree without explicit confirmation).',
    ];
  }

  if (!autoWorktreeEnabled) {
    return [
      '- **Git Worktree Policy**: Automatic worktree creation is currently disabled (`useWorktree=off`). You can still isolate risky changes on demand via `orch_prepare_worktree` or ask the user before modifying a dirty main checkout.',
    ];
  }

  if (task?.policy.phaseGate === 'readonly_only' || task?.policy.preset === 'research') {
    return [
      '- **Git Worktree Policy**: Read-only research tasks skip worktree creation. If unlocked for code edits later, call `orch_prepare_worktree` before writing repository files.',
    ];
  }

  return [
    '- **Git Worktree Isolation (default-on policy)**:',
    '  - `orc` isolates Git code tasks inside `.worktrees/` by default (`orc init` prepares `.worktrees/`). When working in a multi-repo workspace (where the workspace root is not itself a single Git repo) or before editing any target Git repository without an active worktree, call `orch_prepare_worktree` (passing `targetRepoCwd` when targeting a sub-repo) BEFORE editing files.',
    '  - **NEVER** recommend editing directly on the main `main`/`master` checkout (especially when it has existing uncommitted changes) as the `[1] (推荐)` option — default to an isolated worktree unless the user explicitly asks to work in-place.',
  ];
}

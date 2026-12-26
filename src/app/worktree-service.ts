import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createGitWorktree,
  inspectGitWorktreeContext,
  inspectGitWorktreeStatus,
  listGitWorktrees,
  pruneGitWorktrees,
  removeGitWorktree,
  type GitWorktreeListEntry,
  type GitWorktreeLiveStatus,
  type RemoveGitWorktreeResult,
} from '../adapters/git/git-worktree.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { formatDisplayPath } from '../adapters/workspace/workspace-inspector.js';
import {
  DEFAULT_UI_PREFERENCES,
  parseWorktreeEnvFlag,
  shouldAutoProvisionWorktree,
  type Task,
  type TaskWorktreeInfo,
  type UiPreferences,
} from '../domain/types.js';
import type { DomainService } from './domain-service.js';
import type { PlannerService } from './planner-service.js';

const UI_PREFERENCES_KEY = 'ui_preferences';

export interface WorktreeServiceOptions {
  /** Optional environment map (defaults to `process.env`) for `ORC_WORKTREE` override. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface EnsureTaskWorktreeOptions {
  /** Explicit per-call override (`true` forces creation even if global default is off; `false` skips). */
  readonly useWorktree?: boolean;
  /** Optional base Git ref (defaults to current `HEAD`). */
  readonly baseRef?: string;
  /** Optional target Git repo directory (useful in non-git multi-repo meta-workspaces). */
  readonly targetRepoCwd?: string;
  /** Optional custom branch name. */
  readonly branchName?: string;
  /** Re-create even if a prior worktree on this task was cleaned or missing. */
  readonly recreateIfCleaned?: boolean;
}

export interface EnsureTaskWorktreeResult {
  readonly task: Task;
  readonly worktree?: TaskWorktreeInfo;
  readonly status: 'created' | 'reused' | 'skipped' | 'failed';
  readonly reason?: string;
}

export interface TaskWorktreeInspection {
  readonly task: Task;
  readonly worktree?: TaskWorktreeInfo;
  readonly live?: GitWorktreeLiveStatus;
}

export interface CleanupTaskWorktreeOptions {
  readonly deleteBranch?: boolean;
  readonly force?: boolean;
}

export interface CleanupTaskWorktreeResult {
  readonly task: Task;
  readonly result: RemoveGitWorktreeResult;
}

export interface DomainWorktreesOverview {
  readonly autoWorktreeEnabled: boolean;
  readonly envOverride?: boolean;
  readonly repoWorktrees: readonly GitWorktreeListEntry[];
  readonly taskWorktrees: readonly {
    readonly taskCode: string;
    readonly taskTitle: string;
    readonly taskStatus: Task['status'];
    readonly archived: boolean;
    readonly worktree: TaskWorktreeInfo;
    readonly live?: GitWorktreeLiveStatus;
  }[];
}

async function dirExists(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * First-class task worktree lifecycle service:
 * - Default-on Git worktree isolation (`UiPreferences.useWorktree`, overridable via `ORC_WORKTREE`)
 * - Idempotent, race-free per-task worktree provisioning bound to `.worktrees/`
 * - Atomic task + session `cwd` binding & ACP session invalidation
 * - Strict safety checks before removing worktrees or task branches
 */
export class WorktreeService {
  private readonly inFlightByTaskId = new Map<string, Promise<EnsureTaskWorktreeResult>>();
  private readonly env: Readonly<Record<string, string | undefined>>;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly planner: PlannerService,
    options: WorktreeServiceOptions = {},
  ) {
    this.env = options.env ?? process.env;
  }

  getEnvOverride(): boolean | undefined {
    return parseWorktreeEnvFlag(this.env);
  }

  getPreferenceEnabled(): boolean {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return typeof raw?.useWorktree === 'boolean'
      ? raw.useWorktree
      : DEFAULT_UI_PREFERENCES.useWorktree;
  }

  isAutoWorktreeEnabled(): boolean {
    const envVal = this.getEnvOverride();
    if (envVal !== undefined) return envVal;
    return this.getPreferenceEnabled();
  }

  setPreferenceEnabled(enabled: boolean): UiPreferences {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    const next: UiPreferences = {
      ...DEFAULT_UI_PREFERENCES,
      ...(raw ?? {}),
      useWorktree: enabled,
    };
    this.store.setSetting(UI_PREFERENCES_KEY, next);
    return next;
  }

  /**
   * Idempotently ensures a task has an active linked Git worktree when eligible.
   * Serializes concurrent calls on the same task ID to prevent duplicate `git worktree add` races.
   */
  async ensureTaskWorktree(
    taskRef: string,
    options: EnsureTaskWorktreeOptions = {},
  ): Promise<EnsureTaskWorktreeResult> {
    const task = this.planner.getTask(taskRef);
    const existingInFlight = this.inFlightByTaskId.get(task.id);
    if (existingInFlight) {
      return existingInFlight;
    }

    const work = this.ensureTaskWorktreeInternal(task.id, options).finally(() => {
      if (this.inFlightByTaskId.get(task.id) === work) {
        this.inFlightByTaskId.delete(task.id);
      }
    });
    this.inFlightByTaskId.set(task.id, work);
    return work;
  }

  private async ensureTaskWorktreeInternal(
    taskId: string,
    options: EnsureTaskWorktreeOptions,
  ): Promise<EnsureTaskWorktreeResult> {
    let task = this.store.getTaskById(taskId);
    if (!task) {
      throw new Error(`Task '${taskId}' not found`);
    }

    // 1. Existing active worktree binding: verify still present on disk
    if (task.worktree?.status === 'active') {
      const existingWt = task.worktree;
      const exists = await dirExists(existingWt.worktreePath);
      if (exists) {
        // Ensure task.cwd is synced to worktreeCwd if it drifted
        const desiredCwd = (await dirExists(existingWt.worktreeCwd))
          ? existingWt.worktreeCwd
          : existingWt.worktreePath;
        if (path.resolve(task.cwd) !== path.resolve(desiredCwd)) {
          task = this.store.updateTaskWorktreeBinding(task.id, desiredCwd, existingWt);
        }
        return { task, worktree: task.worktree ?? existingWt, status: 'reused' };
      }

      // Worktree directory disappeared externally -> mark missing and restore sourceCwd
      const missingWt: TaskWorktreeInfo = {
        ...existingWt,
        status: 'missing',
      };
      const fallbackCwd = (await dirExists(existingWt.sourceCwd))
        ? existingWt.sourceCwd
        : existingWt.repoRoot;
      task = this.store.updateTaskWorktreeBinding(task.id, fallbackCwd, missingWt);
      if (!options.recreateIfCleaned && options.useWorktree !== true) {
        return {
          task,
          worktree: missingWt,
          status: 'skipped',
          reason: 'worktree_missing_on_disk',
        };
      }
    }

    // 2. Prior worktree explicitly cleaned: do not silently recreate unless explicitly requested
    if (
      task.worktree?.status === 'cleaned' &&
      !options.recreateIfCleaned &&
      options.useWorktree !== true
    ) {
      return {
        task,
        worktree: task.worktree,
        status: 'skipped',
        reason: 'worktree_already_cleaned',
      };
    }

    // 3. Policy & preference check
    const shouldCreate = shouldAutoProvisionWorktree(task.policy, {
      defaultEnabled: this.isAutoWorktreeEnabled(),
      ...(options.useWorktree !== undefined ? { explicitOverride: options.useWorktree } : {}),
    });
    if (!shouldCreate) {
      const reason =
        options.useWorktree === false || task.policy.noWorktree
          ? 'opted_out'
          : task.policy.phaseGate === 'readonly_only' || task.policy.preset === 'research'
            ? 'readonly_task'
            : 'disabled_by_config';
      return { task, status: 'skipped', reason };
    }

    // 4. Inspect target Git repository context
    const targetCwd = options.targetRepoCwd?.trim()
      ? path.resolve(task.cwd, options.targetRepoCwd.trim())
      : task.cwd;
    const gitCtx = await inspectGitWorktreeContext(targetCwd);
    if (!gitCtx.isGitRepo) {
      return { task, status: 'skipped', reason: gitCtx.reason };
    }

    // Determine if task.cwd itself is an enclosing non-git meta-workspace (e.g. ~/projects)
    const workspaceContainerRoot = options.targetRepoCwd?.trim() ? task.cwd : undefined;

    try {
      const wt = await createGitWorktree({
        sourceCwd: targetCwd,
        taskCode: task.code,
        title: task.title,
        ...(options.baseRef ? { baseRef: options.baseRef } : {}),
        ...(options.branchName ? { branchName: options.branchName } : {}),
        ...(workspaceContainerRoot ? { workspaceContainerRoot } : {}),
      });
      const updated = this.store.updateTaskWorktreeBinding(task.id, wt.worktreeCwd, wt);
      return {
        task: updated,
        worktree: wt,
        status: 'created',
      };
    } catch (err) {
      return {
        task,
        status: 'failed',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async inspectTaskWorktree(taskRef: string): Promise<TaskWorktreeInspection> {
    let task = this.planner.getTask(taskRef);
    if (!task.worktree) {
      return { task };
    }
    const live = await inspectGitWorktreeStatus(task.worktree);
    if (task.worktree.status === 'active' && !live.existsOnDisk && !live.registeredInGit) {
      const nextStatus: TaskWorktreeInfo['status'] = live.branchExists ? 'missing' : 'cleaned';
      const updatedWt: TaskWorktreeInfo = {
        ...task.worktree,
        status: nextStatus,
        ...(nextStatus === 'cleaned' ? { cleanedAt: new Date().toISOString() } : {}),
      };
      const restoreCwd = (await dirExists(task.worktree.sourceCwd))
        ? task.worktree.sourceCwd
        : task.worktree.repoRoot;
      task = this.store.updateTaskWorktreeBinding(task.id, restoreCwd, updatedWt);
      return { task, worktree: updatedWt, live };
    }
    return { task, worktree: task.worktree, live };
  }

  async cleanupTaskWorktree(
    taskRef: string,
    options: CleanupTaskWorktreeOptions = {},
  ): Promise<CleanupTaskWorktreeResult> {
    const task = this.planner.getTask(taskRef);
    if (!task.worktree) {
      throw new Error(`Task '${task.code}' has no worktree bound.`);
    }

    const res = await removeGitWorktree({
      worktree: task.worktree,
      ...(options.deleteBranch !== undefined ? { deleteBranch: options.deleteBranch } : {}),
      ...(options.force !== undefined ? { force: options.force } : {}),
    });

    if (!res.ok) {
      return { task, result: res };
    }

    const cleanedWt: TaskWorktreeInfo = {
      ...task.worktree,
      status: 'cleaned',
      cleanedAt: new Date().toISOString(),
    };
    const restoreCwd = (await dirExists(task.worktree.sourceCwd))
      ? task.worktree.sourceCwd
      : task.worktree.repoRoot;
    const updated = this.store.updateTaskWorktreeBinding(task.id, restoreCwd, cleanedWt);
    return { task: updated, result: res };
  }

  /**
   * Safely cleans a task's worktree ONLY if it is completely untouched (clean + 0 commits ahead).
   * Preserves any worktree with uncommitted edits or local commits without error.
   */
  async autoCleanUntouchedWorktree(taskId: string): Promise<{
    readonly cleaned: boolean;
    readonly preservedReason?: string;
    readonly worktree?: TaskWorktreeInfo;
  }> {
    const task = this.store.getTaskById(taskId);
    if (!task?.worktree || task.worktree.status !== 'active') {
      return { cleaned: false };
    }
    const status = await inspectGitWorktreeStatus(task.worktree);
    if (!status.isUntouched) {
      const reason = !status.isClean
        ? `dirty (${status.dirtyCount} modified, ${status.untrackedCount} untracked)`
        : `${status.commitsAheadOfBase} commit(s) ahead of base`;
      return { cleaned: false, preservedReason: reason, worktree: task.worktree };
    }
    const res = await this.cleanupTaskWorktree(task.id, { deleteBranch: true, force: false });
    return {
      cleaned: res.result.ok,
      ...(!res.result.ok ? { preservedReason: res.result.message } : {}),
      ...(res.task.worktree ? { worktree: res.task.worktree } : {}),
    };
  }

  /**
   * Safe best-effort cleanup for a worktree snapshot whose task row was already deleted
   * (e.g. `abortTask`). Strictly refuses dirty or >0-commit worktrees.
   */
  async autoCleanUntouchedWorktreeInfo(worktree: TaskWorktreeInfo | undefined): Promise<{
    readonly cleaned: boolean;
    readonly preservedReason?: string;
  }> {
    if (!worktree || worktree.status !== 'active') {
      return { cleaned: false };
    }
    const status = await inspectGitWorktreeStatus(worktree);
    if (!status.isUntouched) {
      const reason = !status.isClean
        ? `dirty (${status.dirtyCount} modified, ${status.untrackedCount} untracked)`
        : `${status.commitsAheadOfBase} commit(s) ahead of base`;
      return { cleaned: false, preservedReason: reason };
    }
    const res = await removeGitWorktree({ worktree, deleteBranch: true, force: false });
    return {
      cleaned: res.ok,
      ...(!res.ok ? { preservedReason: res.message } : {}),
    };
  }

  async listDomainWorktrees(options?: {
    readonly domainSlug?: string;
    readonly cwd?: string;
    readonly includeLiveStatus?: boolean;
  }): Promise<DomainWorktreesOverview> {
    const domain = this.domains.resolve(options?.domainSlug);
    const effectiveCwd = this.domains.resolveCwd(domain, options?.cwd);
    const repoWorktrees = await listGitWorktrees(effectiveCwd);
    const tasks = this.planner.listTasks(domain.slug, false, { archived: 'all' });
    const withWt = tasks.filter((t): t is Task & { readonly worktree: TaskWorktreeInfo } =>
      Boolean(t.worktree),
    );
    const taskWorktrees = await Promise.all(
      withWt.map(async (task) => {
        const live =
          options?.includeLiveStatus !== false
            ? await inspectGitWorktreeStatus(task.worktree).catch(() => undefined)
            : undefined;
        return {
          taskCode: task.code,
          taskTitle: task.title,
          taskStatus: task.status,
          archived: Boolean(task.archivedAt),
          worktree: task.worktree,
          ...(live ? { live } : {}),
        };
      }),
    );

    const envOverride = this.getEnvOverride();
    return {
      autoWorktreeEnabled: this.isAutoWorktreeEnabled(),
      ...(envOverride !== undefined ? { envOverride } : {}),
      repoWorktrees,
      taskWorktrees,
    };
  }

  async prune(cwd?: string, domainSlug?: string): Promise<{
    readonly ok: boolean;
    readonly repoRoot?: string;
    readonly message: string;
    readonly reconciledTaskCodes: readonly string[];
  }> {
    const domain = this.domains.resolve(domainSlug);
    const effectiveCwd = this.domains.resolveCwd(domain, cwd);
    const pruneRes = await pruneGitWorktrees(effectiveCwd);
    const tasks = this.planner.listTasks(domain.slug, false, { archived: 'all' });
    const reconciledTaskCodes: string[] = [];
    for (const task of tasks) {
      if (task.worktree?.status === 'active') {
        const inspected = await this.inspectTaskWorktree(task.id);
        if (inspected.worktree && inspected.worktree.status !== 'active') {
          reconciledTaskCodes.push(task.code);
        }
      }
    }
    return {
      ...pruneRes,
      reconciledTaskCodes,
    };
  }
}

export function formatTaskWorktreeLine(worktree?: TaskWorktreeInfo): string | undefined {
  if (!worktree) return undefined;
  const displayPath = formatDisplayPath(worktree.worktreePath);
  const baseTag = worktree.baseCommit
    ? `${worktree.baseBranch}@${worktree.baseCommit.slice(0, 7)}`
    : worktree.baseBranch;
  return `${worktree.branch} (${displayPath}, base ${baseTag}, status ${worktree.status})`;
}

export type ParsedWorktreeSlashCommand =
  | { readonly action: 'status'; readonly taskRef?: string }
  | { readonly action: 'list' }
  | {
      readonly action: 'create';
      readonly taskRef?: string;
      readonly baseRef?: string;
      readonly targetRepoCwd?: string;
      readonly branchName?: string;
    }
  | {
      readonly action: 'clean';
      readonly taskRef?: string;
      readonly deleteBranch: boolean;
      readonly force: boolean;
    }
  | { readonly action: 'prune' }
  | { readonly action: 'mode'; readonly enabled: boolean }
  | { readonly action: 'usage'; readonly error?: string };

export function parseWorktreeSlashArgs(rawRest: string): ParsedWorktreeSlashCommand {
  const trimmed = rawRest.trim();
  if (!trimmed) return { action: 'status' };
  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  const head = (tokens[0] ?? '').toLowerCase();
  const restTokens = tokens.slice(1);

  if (head === 'on' || head === 'enable' || head === 'true') {
    return { action: 'mode', enabled: true };
  }
  if (head === 'off' || head === 'disable' || head === 'false') {
    return { action: 'mode', enabled: false };
  }
  if (head === 'mode') {
    const val = (restTokens[0] ?? '').toLowerCase();
    if (!val) return { action: 'status' };
    if (val === 'on' || val === 'enable' || val === 'true') return { action: 'mode', enabled: true };
    if (val === 'off' || val === 'disable' || val === 'false') return { action: 'mode', enabled: false };
    return { action: 'usage', error: `Invalid worktree mode '${val}'. Expected 'on' or 'off'.` };
  }
  if (head === 'list' || head === 'ls') {
    return { action: 'list' };
  }
  if (head === 'prune') {
    return { action: 'prune' };
  }
  if (head === 'status') {
    const taskRef = restTokens.join(' ').trim();
    return { action: 'status', ...(taskRef ? { taskRef } : {}) };
  }
  if (head === 'create' || head === 'prepare' || head === 'add') {
    let taskRef: string | undefined;
    let baseRef: string | undefined;
    let targetRepoCwd: string | undefined;
    let branchName: string | undefined;
    for (let i = 0; i < restTokens.length; i += 1) {
      const tok = restTokens[i]!;
      if (tok === '--base' && restTokens[i + 1]) {
        baseRef = restTokens[++i]!;
      } else if (tok === '--repo' && restTokens[i + 1]) {
        targetRepoCwd = restTokens[++i]!;
      } else if (tok === '--branch' && restTokens[i + 1]) {
        branchName = restTokens[++i]!;
      } else if (!tok.startsWith('--') && !taskRef) {
        taskRef = tok;
      }
    }
    return {
      action: 'create',
      ...(taskRef ? { taskRef } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(targetRepoCwd ? { targetRepoCwd } : {}),
      ...(branchName ? { branchName } : {}),
    };
  }
  if (head === 'clean' || head === 'remove' || head === 'rm') {
    let taskRef: string | undefined;
    let deleteBranch = true;
    let force = false;
    for (const tok of restTokens) {
      if (tok === '--keep-branch') {
        deleteBranch = false;
      } else if (tok === '--force' || tok === '-f') {
        force = true;
      } else if (!tok.startsWith('-') && !taskRef) {
        taskRef = tok;
      }
    }
    return {
      action: 'clean',
      ...(taskRef ? { taskRef } : {}),
      deleteBranch,
      force,
    };
  }
  return {
    action: 'usage',
    error: `Unknown $worktree subcommand '${tokens[0]}'.`,
  };
}

export function formatWorktreeInspectionReport(inspected: TaskWorktreeInspection): string {
  const { task, worktree, live } = inspected;
  if (!worktree) {
    return `Task ${task.code} (${task.title}) has no bound worktree.\nCWD: ${task.cwd}`;
  }
  const lines = [
    `Task: ${task.code} — ${task.title}`,
    `Branch: ${worktree.branch}  (status: ${worktree.status})`,
    `Path: ${formatDisplayPath(worktree.worktreePath)}`,
    `Main Repo: ${formatDisplayPath(worktree.repoRoot)}`,
    `Base: ${worktree.baseBranch}${worktree.baseCommit ? `@${worktree.baseCommit.slice(0, 7)}` : ''}`,
  ];
  if (live) {
    const stateBits = [
      live.existsOnDisk ? 'exists' : 'missing on disk',
      live.isClean ? 'clean' : `${live.dirtyCount} modified + ${live.untrackedCount} untracked`,
      `${live.commitsAheadOfBase} ahead of base`,
      live.unmergedIntoDefault > 0
        ? `${live.unmergedIntoDefault} unmerged`
        : 'merged / 0 unmerged',
    ];
    lines.push(`Live Git: ${stateBits.join(' · ')}`);
  }
  return lines.join('\n');
}

export function formatDomainWorktreesReport(overview: DomainWorktreesOverview): string {
  const envNote = overview.envOverride !== undefined ? ' (ORC_WORKTREE env)' : '';
  const lines: string[] = [
    `Default auto-worktree: ${overview.autoWorktreeEnabled ? 'on' : 'off'}${envNote}`,
  ];
  if (overview.taskWorktrees.length > 0) {
    lines.push('', 'Task Worktrees:');
    for (const item of overview.taskWorktrees) {
      const liveBits = item.live
        ? item.live.isClean
          ? `clean, ${item.live.unmergedIntoDefault} unmerged`
          : `${item.live.dirtyCount} dirty + ${item.live.untrackedCount} untracked, ${item.live.unmergedIntoDefault} unmerged`
        : item.worktree.status;
      lines.push(
        `  - ${item.taskCode} [${item.taskStatus}${item.archived ? '/archived' : ''}] ${item.worktree.branch} (${item.worktree.status} · ${liveBits}) → ${formatDisplayPath(item.worktree.worktreePath)}`,
      );
    }
  } else {
    lines.push('', '(No task worktrees recorded in this domain)');
  }
  if (overview.repoWorktrees.length > 0) {
    lines.push('', 'Git Worktrees:');
    for (const w of overview.repoWorktrees) {
      lines.push(
        `  ${w.isMain ? '*' : '-'} ${formatDisplayPath(w.path)}  [${w.branch ?? (w.detached ? 'detached' : 'bare')}]${w.prunable ? ' (prunable)' : ''}`,
      );
    }
  }
  return lines.join('\n');
}

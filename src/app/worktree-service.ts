import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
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
  type Domain,
  type UiPreferences,
  type WorkSession,
  type WorktreeInfo,
} from '../domain/types.js';
import type { DomainService } from './domain-service.js';
import {
  resolveMutationScope,
  type MutationScope,
  type MutationScopeOptions,
} from './mutation-scope.js';
import type { WorkSessionService } from './work-session-service.js';

export interface ReconcileAbsentWorktreeResult {
  readonly session: WorkSession;
  readonly reconciled: boolean;
  readonly nextStatus?: 'cleaned' | 'missing';
  readonly live?: GitWorktreeLiveStatus;
}

/**
 * Shared predicate deciding whether an active worktree whose directory is absent on disk
 * should be reconciled to `'cleaned'` or `'missing'`.
 *
 * Only mark `'cleaned'` when the branch is gone, has 0 commits ahead of base, or is merged
 * into the default/base branch. If unmerged commits remain on a surviving branch, mark `'missing'`
 * so the delivery gate blocks `unmerged_branch`.
 */
export function resolveAbsentWorktreeReconcileStatus(live: {
  readonly branchExists: boolean;
  readonly commitsAheadOfBase: number;
  readonly isMergedIntoDefault: boolean;
}): 'cleaned' | 'missing' {
  return !live.branchExists || live.commitsAheadOfBase === 0 || live.isMergedIntoDefault
    ? 'cleaned'
    : 'missing';
}

/**
 * Async shared helper used by `session_complete` and worktree inspection paths to reconcile
 * a stale `'active'` worktree whose directory is already absent on disk.
 */
export async function reconcileAbsentActiveWorktree(
  store: SqliteStore,
  ws: WorkSession,
): Promise<ReconcileAbsentWorktreeResult> {
  if (
    ws.worktree?.status !== 'active' ||
    !ws.worktree.worktreePath ||
    fsSync.existsSync(ws.worktree.worktreePath)
  ) {
    return { session: ws, reconciled: false };
  }

  const live = await inspectGitWorktreeStatus(ws.worktree);
  if (live.existsOnDisk) {
    return { session: ws, reconciled: false, live };
  }

  const nextStatus = resolveAbsentWorktreeReconcileStatus(live);
  const updatedWorktree: WorktreeInfo = {
    ...ws.worktree,
    status: nextStatus,
    ...(nextStatus === 'cleaned'
      ? { cleanedAt: ws.worktree.cleanedAt ?? new Date().toISOString() }
      : {}),
  };
  const restoreCwd =
    ws.worktree.sourceCwd && fsSync.existsSync(ws.worktree.sourceCwd)
      ? ws.worktree.sourceCwd
      : ws.worktree.repoRoot && fsSync.existsSync(ws.worktree.repoRoot)
        ? ws.worktree.repoRoot
        : ws.cwd;
  const updated = store.updateWorkSessionWorktreeBinding(ws.id, restoreCwd, updatedWorktree);
  return { session: updated, reconciled: true, nextStatus, live };
}

function execGitSyncSafe(cwd: string, args: readonly string[]): { ok: boolean; stdout: string } {
  try {
    const stdout = execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    });
    return { ok: true, stdout: stdout.trim() };
  } catch {
    return { ok: false, stdout: '' };
  }
}

/**
 * Synchronous counterpart of `reconcileAbsentActiveWorktree` for synchronous completion paths
 * (`WorkSessionService.completeWorkSession` / `local-delivery-executor` via `completeSessionFromMain`).
 */
export function reconcileAbsentActiveWorktreeSync(
  store: SqliteStore,
  ws: WorkSession,
): { readonly session: WorkSession; readonly reconciled: boolean; readonly nextStatus?: 'cleaned' | 'missing' } {
  if (
    ws.worktree?.status !== 'active' ||
    !ws.worktree.worktreePath ||
    fsSync.existsSync(ws.worktree.worktreePath)
  ) {
    return { session: ws, reconciled: false };
  }

  const repoRoot = ws.worktree.repoRoot;
  const repoAvailable = Boolean(repoRoot && fsSync.existsSync(repoRoot));
  let hasBranch = false;
  let commitsAheadOfBase = 0;
  let unmergedIntoDefault = 0;

  if (repoAvailable) {
    hasBranch = execGitSyncSafe(repoRoot, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${ws.worktree.branch}`,
    ]).ok;

    if (hasBranch) {
      const branchRef = `refs/heads/${ws.worktree.branch}`;
      if (ws.worktree.baseCommit) {
        const ahead = execGitSyncSafe(repoRoot, [
          'rev-list',
          '--count',
          `${ws.worktree.baseCommit}..${branchRef}`,
        ]);
        if (ahead.ok && ahead.stdout) {
          commitsAheadOfBase = Number.parseInt(ahead.stdout, 10) || 0;
        }
      }

      let mergeTarget: string | undefined;
      if (
        ws.worktree.baseBranch &&
        ws.worktree.baseBranch !== 'HEAD' &&
        execGitSyncSafe(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${ws.worktree.baseBranch}`]).ok
      ) {
        mergeTarget = ws.worktree.baseBranch;
      } else {
        const sym = execGitSyncSafe(repoRoot, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
        if (sym.ok && sym.stdout.includes('/')) {
          mergeTarget = sym.stdout.split('/').slice(1).join('/');
        } else if (execGitSyncSafe(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/main']).ok) {
          mergeTarget = 'main';
        } else if (execGitSyncSafe(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/master']).ok) {
          mergeTarget = 'master';
        }
      }

      if (mergeTarget && mergeTarget !== ws.worktree.branch) {
        const unmerged = execGitSyncSafe(repoRoot, [
          'rev-list',
          '--count',
          `${mergeTarget}..${branchRef}`,
        ]);
        if (unmerged.ok && unmerged.stdout) {
          unmergedIntoDefault = Number.parseInt(unmerged.stdout, 10) || 0;
        }
      }
    }
  }

  const nextStatus = resolveAbsentWorktreeReconcileStatus({
    branchExists: hasBranch,
    commitsAheadOfBase,
    isMergedIntoDefault: unmergedIntoDefault === 0,
  });
  const updatedWorktree: WorktreeInfo = {
    ...ws.worktree,
    status: nextStatus,
    ...(nextStatus === 'cleaned'
      ? { cleanedAt: ws.worktree.cleanedAt ?? new Date().toISOString() }
      : {}),
  };
  const restoreCwd =
    ws.worktree.sourceCwd && fsSync.existsSync(ws.worktree.sourceCwd)
      ? ws.worktree.sourceCwd
      : repoAvailable
        ? repoRoot
        : ws.cwd;
  const updated = store.updateWorkSessionWorktreeBinding(ws.id, restoreCwd, updatedWorktree);
  return { session: updated, reconciled: true, nextStatus };
}

const UI_PREFERENCES_KEY = 'ui_preferences';

export interface WorktreeServiceOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface EnsureSessionWorktreeOptions {
  /** Explicit per-call override (`true` forces creation even if global default is off; `false` skips). */
  readonly useWorktree?: boolean;
  /** Signals coding/write intent (e.g. Main pre-write auto-offload) so on-demand policy provisions a worktree. */
  readonly requireWorktree?: boolean;
  readonly baseRef?: string;
  readonly targetRepoCwd?: string;
  readonly branchName?: string;
  readonly recreateIfCleaned?: boolean;
}

export interface EnsureSessionWorktreeResult {
  readonly session: WorkSession;
  readonly worktree?: WorktreeInfo;
  readonly status: 'created' | 'reused' | 'skipped' | 'failed';
  readonly reason?: string;
}

export interface SessionWorktreeInspection {
  readonly session: WorkSession;
  readonly worktree?: WorktreeInfo;
  readonly live?: GitWorktreeLiveStatus;
}

export interface CleanupSessionWorktreeOptions {
  readonly deleteBranch?: boolean;
  readonly force?: boolean;
}

export interface ActiveWorktreeTaskBlocker {
  readonly taskId: string;
  readonly taskKey?: string;
  readonly title: string;
  readonly status: string;
  readonly waitingApproval?: boolean;
}

export interface CleanupSessionWorktreeResult {
  readonly session: WorkSession;
  readonly result: RemoveGitWorktreeResult;
}

export interface DomainWorktreesOverview {
  readonly autoWorktreeEnabled: boolean;
  readonly envOverride?: boolean;
  readonly repoWorktrees: readonly GitWorktreeListEntry[];
  readonly sessionWorktrees: readonly {
    readonly sessionCode: string;
    readonly sessionTitle: string;
    readonly sessionStatus: WorkSession['status'];
    readonly archived: boolean;
    readonly worktree: WorktreeInfo;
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
 * First-class WorkSession Git worktree lifecycle service (on-demand isolation).
 */
export class WorktreeService {
  private readonly inFlightBySessionId = new Map<string, Promise<EnsureSessionWorktreeResult>>();
  private readonly env: Readonly<Record<string, string | undefined>>;
  private activeTaskBlockerProvider:
    | ((workSessionId: string) => readonly ActiveWorktreeTaskBlocker[])
    | undefined;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly workSessions: WorkSessionService,
    options: WorktreeServiceOptions = {},
  ) {
    this.env = options.env ?? process.env;
  }

  setActiveTaskBlockerProvider(
    provider: (workSessionId: string) => readonly ActiveWorktreeTaskBlocker[],
  ): void {
    this.activeTaskBlockerProvider = provider;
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

  isAutoWorktreeEnabled(domainOrSlug?: Domain | string): boolean {
    const envVal = this.getEnvOverride();
    if (envVal !== undefined) return envVal;
    if (domainOrSlug !== undefined) {
      const domain =
        typeof domainOrSlug === 'string'
          ? this.domains.get(domainOrSlug)
          : (this.domains.getById(domainOrSlug.id) ?? domainOrSlug);
      if (domain?.policy?.safety?.useWorktree !== undefined) {
        return domain.policy.safety.useWorktree;
      }
    }
    return this.getPreferenceEnabled();
  }

  setScopedPreferenceEnabled(
    enabled: boolean,
    scopeOpts?: MutationScopeOptions,
  ): { readonly scope: MutationScope; readonly enabled: boolean; readonly domain?: Domain } {
    const scope = resolveMutationScope(this.domains, scopeOpts);
    if (scope.kind === 'domain') {
      const updated = this.domains.updatePolicy(scope.domain.slug, {
        safety: { useWorktree: enabled },
      });
      return {
        scope: { kind: 'domain', domain: updated },
        enabled,
        domain: updated,
      };
    }
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    const next: UiPreferences = {
      ...DEFAULT_UI_PREFERENCES,
      ...(raw ?? {}),
      useWorktree: enabled,
    };
    this.store.setSetting(UI_PREFERENCES_KEY, next);
    return { scope, enabled };
  }

  setPreferenceEnabled(enabled: boolean, scopeOpts?: MutationScopeOptions): UiPreferences {
    const result = this.setScopedPreferenceEnabled(enabled, scopeOpts);
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return {
      ...DEFAULT_UI_PREFERENCES,
      ...(raw ?? {}),
      useWorktree: result.enabled,
    };
  }

  async ensureSessionWorktree(
    sessionRef: string,
    options: EnsureSessionWorktreeOptions = {},
  ): Promise<EnsureSessionWorktreeResult> {
    const ws = this.workSessions.getWorkSession(sessionRef);
    const existingInFlight = this.inFlightBySessionId.get(ws.id);
    if (existingInFlight) return existingInFlight;

    const work = this.ensureSessionWorktreeInternal(ws.id, options).finally(() => {
      if (this.inFlightBySessionId.get(ws.id) === work) {
        this.inFlightBySessionId.delete(ws.id);
      }
    });
    this.inFlightBySessionId.set(ws.id, work);
    return work;
  }

  private async ensureSessionWorktreeInternal(
    workSessionId: string,
    options: EnsureSessionWorktreeOptions,
  ): Promise<EnsureSessionWorktreeResult> {
    let ws = this.store.getWorkSessionById(workSessionId);
    if (!ws) throw new Error(`Work session '${workSessionId}' not found`);

    if (ws.worktree?.status === 'active') {
      const existingWt = ws.worktree;
      const exists = await dirExists(existingWt.worktreePath);
      if (exists) {
        const desiredCwd = (await dirExists(existingWt.worktreeCwd))
          ? existingWt.worktreeCwd
          : existingWt.worktreePath;
        if (path.resolve(ws.cwd) !== path.resolve(desiredCwd)) {
          ws = this.store.updateWorkSessionWorktreeBinding(ws.id, desiredCwd, existingWt);
        }
        return { session: ws, worktree: ws.worktree ?? existingWt, status: 'reused' };
      }

      const missingWt: WorktreeInfo = { ...existingWt, status: 'missing' };
      const fallbackCwd = (await dirExists(existingWt.sourceCwd))
        ? existingWt.sourceCwd
        : existingWt.repoRoot;
      ws = this.store.updateWorkSessionWorktreeBinding(ws.id, fallbackCwd, missingWt);
      if (!options.recreateIfCleaned && options.useWorktree !== true) {
        return {
          session: ws,
          worktree: missingWt,
          status: 'skipped',
          reason: 'worktree_missing_on_disk',
        };
      }
    }

    if (
      ws.worktree?.status === 'cleaned' &&
      !options.recreateIfCleaned &&
      options.useWorktree !== true
    ) {
      return {
        session: ws,
        worktree: ws.worktree,
        status: 'skipped',
        reason: 'worktree_already_cleaned',
      };
    }

    const domain = this.store.getDomainById(ws.domainId);
    const shouldCreate = shouldAutoProvisionWorktree(ws.policy, {
      defaultEnabled: this.isAutoWorktreeEnabled(domain),
      ...(options.useWorktree !== undefined ? { explicitOverride: options.useWorktree } : {}),
      ...(options.requireWorktree !== undefined ? { requireWorktree: options.requireWorktree } : {}),
    });
    if (!shouldCreate) {
      const reason =
        options.useWorktree === false
          ? 'opted_out'
          : ws.policy.phaseGate === 'readonly_only' || ws.policy.preset === 'research'
            ? 'readonly_session'
            : !this.isAutoWorktreeEnabled(domain)
              ? 'disabled_by_config'
              : ws.policy.noWorktree || (ws.policy.preset === 'quick' && options.useWorktree !== true)
                ? 'opted_out'
                : 'on_demand_deferred';
      return { session: ws, status: 'skipped', reason };
    }

    const targetCwd = options.targetRepoCwd?.trim()
      ? path.resolve(ws.cwd, options.targetRepoCwd.trim())
      : ws.cwd;
    const gitCtx = await inspectGitWorktreeContext(targetCwd);
    if (!gitCtx.isGitRepo) {
      return { session: ws, status: 'skipped', reason: gitCtx.reason };
    }

    // Structural Vitest guardrail: prevent tests (even those passing `createOrcApp({ env: {} })`)
    // from accidentally provisioning worktrees or `session/s-1-*` branches inside the host orc repo.
    if (process.env['VITEST'] === 'true' || process.env['ORC_VITEST_HOST_REPO_ROOT']) {
      const tmpRoot = path.resolve(os.tmpdir());
      const hostRepoRoot = path.resolve(process.env['ORC_VITEST_HOST_REPO_ROOT'] || process.cwd());
      const candidateRoots = [
        path.resolve(gitCtx.primaryRepoRoot),
        path.resolve(gitCtx.checkoutRoot),
      ];
      const touchesHostRepoOutsideTmp = candidateRoots.some((resolvedRoot) => {
        const isInTmp =
          resolvedRoot === tmpRoot || resolvedRoot.startsWith(`${tmpRoot}${path.sep}`);
        if (isInTmp) return false;
        return (
          resolvedRoot === hostRepoRoot ||
          resolvedRoot.startsWith(`${hostRepoRoot}${path.sep}`) ||
          hostRepoRoot.startsWith(`${resolvedRoot}${path.sep}`)
        );
      });
      if (touchesHostRepoOutsideTmp) {
        return { session: ws, status: 'skipped', reason: 'vitest_host_repo_guard' };
      }
    }

    const workspaceContainerRoot = options.targetRepoCwd?.trim() ? ws.cwd : undefined;

    try {
      const wt = await createGitWorktree({
        sourceCwd: targetCwd,
        sessionCode: ws.code,
        title: ws.title,
        ...(options.baseRef ? { baseRef: options.baseRef } : {}),
        ...(options.branchName ? { branchName: options.branchName } : {}),
        ...(workspaceContainerRoot ? { workspaceContainerRoot } : {}),
      });
      const updated = this.store.updateWorkSessionWorktreeBinding(ws.id, wt.worktreeCwd, wt);
      return {
        session: updated,
        worktree: wt,
        status: 'created',
      };
    } catch (err) {
      return {
        session: ws,
        status: 'failed',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async inspectSessionWorktree(sessionRef: string): Promise<SessionWorktreeInspection> {
    let ws = this.workSessions.getWorkSession(sessionRef);
    if (!ws.worktree) return { session: ws };
    const live = await inspectGitWorktreeStatus(ws.worktree);
    if (ws.worktree.status === 'active' && !live.existsOnDisk && !live.registeredInGit) {
      const nextStatus: WorktreeInfo['status'] = live.branchExists ? 'missing' : 'cleaned';
      const updatedWt: WorktreeInfo = {
        ...ws.worktree,
        status: nextStatus,
        ...(nextStatus === 'cleaned' ? { cleanedAt: new Date().toISOString() } : {}),
      };
      const restoreCwd = (await dirExists(ws.worktree.sourceCwd))
        ? ws.worktree.sourceCwd
        : ws.worktree.repoRoot;
      ws = this.store.updateWorkSessionWorktreeBinding(ws.id, restoreCwd, updatedWt);
      return { session: ws, worktree: updatedWt, live };
    }
    return { session: ws, worktree: ws.worktree, live };
  }

  async cleanupSessionWorktree(
    sessionRef: string,
    options: CleanupSessionWorktreeOptions = {},
  ): Promise<CleanupSessionWorktreeResult> {
    const ws = this.workSessions.getWorkSession(sessionRef);
    if (!ws.worktree) {
      throw new Error(`Work session '${ws.code}' has no worktree bound.`);
    }

    // Lifecycle mutex: refuse to delete a worktree while any worker task for this session is
    // still active (`in_progress`) or blocked on a pending permission prompt (`waiting_approval`).
    const blockersById = new Map<string, ActiveWorktreeTaskBlocker>();
    for (const task of this.store.listSessionTasks('work_session', ws.id)) {
      if (task.status === 'in_progress' || task.status === 'waiting_approval') {
        blockersById.set(task.id, {
          taskId: task.id,
          ...(task.key ? { taskKey: task.key } : {}),
          title: task.title,
          status: task.status,
          ...(task.status === 'waiting_approval' ? { waitingApproval: true } : {}),
        });
      }
    }
    if (this.activeTaskBlockerProvider) {
      for (const live of this.activeTaskBlockerProvider(ws.id)) {
        blockersById.set(live.taskId, live);
      }
    }
    if (blockersById.size > 0) {
      const liveStatus = await inspectGitWorktreeStatus(ws.worktree);
      const summary = Array.from(blockersById.values())
        .map((b) => {
          const ref = b.taskKey ?? b.taskId;
          const tag = b.waitingApproval ? 'waiting_approval' : b.status;
          return `${ref}(${tag})`;
        })
        .join(', ');
      return {
        session: ws,
        result: {
          ok: false,
          removedWorktree: false,
          deletedBranch: false,
          reason: 'active_tasks_in_flight',
          message: `WORKTREE_IN_USE: Cannot remove worktree '${ws.worktree.worktreePath}' while task(s) are still active or waiting for approval: ${summary}. Wait for completion or cancel active task(s) first.`,
          status: liveStatus,
        },
      };
    }

    if (!options.force) {
      const unresolvedFindings = this.store
        .listReviewFindings(ws.id)
        .filter(
          (f) =>
            (f.severity === 'P0' || f.severity === 'P1') &&
            f.status !== 'verified' &&
            f.status !== 'waived',
        );
      if (unresolvedFindings.length > 0) {
        const liveStatus = await inspectGitWorktreeStatus(ws.worktree);
        const summary = unresolvedFindings
          .map((f) => `${f.findingId}(${f.status})`)
          .join(', ');
        return {
          session: ws,
          result: {
            ok: false,
            removedWorktree: false,
            deletedBranch: false,
            reason: 'unresolved_review_findings',
            message: `UNRESOLVED_REVIEW_FINDINGS: Cannot remove worktree '${ws.worktree.worktreePath}' while unresolved P0/P1 review finding(s) remain: ${summary}. Complete re-review verification or waive them first (or pass force=true after explicit confirmation).`,
            status: liveStatus,
          },
        };
      }
    }

    const res = await removeGitWorktree({
      worktree: ws.worktree,
      ...(options.deleteBranch !== undefined ? { deleteBranch: options.deleteBranch } : {}),
      ...(options.force !== undefined ? { force: options.force } : {}),
    });

    if (!res.ok) return { session: ws, result: res };

    const cleanedWt: WorktreeInfo = {
      ...ws.worktree,
      status: 'cleaned',
      cleanedAt: new Date().toISOString(),
    };
    const restoreCwd = (await dirExists(ws.worktree.sourceCwd))
      ? ws.worktree.sourceCwd
      : ws.worktree.repoRoot;
    const updated = this.store.updateWorkSessionWorktreeBinding(ws.id, restoreCwd, cleanedWt);
    return { session: updated, result: res };
  }

  async autoCleanUntouchedWorktree(workSessionId: string): Promise<{
    readonly cleaned: boolean;
    readonly preservedReason?: string;
    readonly worktree?: WorktreeInfo;
  }> {
    const ws = this.store.getWorkSessionById(workSessionId);
    if (!ws?.worktree || ws.worktree.status !== 'active') {
      return { cleaned: false };
    }
    const status = await inspectGitWorktreeStatus(ws.worktree);
    if (!status.isUntouched) {
      const reason = !status.isClean
        ? `dirty (${status.dirtyCount} modified, ${status.untrackedCount} untracked)`
        : `${status.commitsAheadOfBase} commit(s) ahead of base`;
      return { cleaned: false, preservedReason: reason, worktree: ws.worktree };
    }
    const res = await this.cleanupSessionWorktree(ws.id, { deleteBranch: true, force: false });
    return {
      cleaned: res.result.ok,
      ...(!res.result.ok ? { preservedReason: res.result.message } : {}),
      ...(res.session.worktree ? { worktree: res.session.worktree } : {}),
    };
  }

  async autoCleanUntouchedWorktreeInfo(worktree: WorktreeInfo | undefined): Promise<{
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
    const sessions = this.workSessions.listWorkSessions(domain.slug, false, { archived: 'all' });
    const withWt = sessions.filter((s): s is WorkSession & { readonly worktree: WorktreeInfo } =>
      Boolean(s.worktree),
    );
    const sessionWorktrees = await Promise.all(
      withWt.map(async (session) => {
        const live =
          options?.includeLiveStatus !== false
            ? await inspectGitWorktreeStatus(session.worktree).catch(() => undefined)
            : undefined;
        return {
          sessionCode: session.code,
          sessionTitle: session.title,
          sessionStatus: session.status,
          archived: Boolean(session.archivedAt),
          worktree: session.worktree,
          ...(live ? { live } : {}),
        };
      }),
    );

    const envOverride = this.getEnvOverride();
    return {
      autoWorktreeEnabled: this.isAutoWorktreeEnabled(domain),
      ...(envOverride !== undefined ? { envOverride } : {}),
      repoWorktrees,
      sessionWorktrees,
    };
  }

  async prune(cwd?: string, domainSlug?: string): Promise<{
    readonly ok: boolean;
    readonly repoRoot?: string;
    readonly message: string;
    readonly reconciledSessionCodes: readonly string[];
  }> {
    const domain = this.domains.resolve(domainSlug);
    const effectiveCwd = this.domains.resolveCwd(domain, cwd);
    const pruneRes = await pruneGitWorktrees(effectiveCwd);
    const sessions = this.workSessions.listWorkSessions(domain.slug, false, { archived: 'all' });
    const reconciledSessionCodes: string[] = [];
    for (const session of sessions) {
      if (session.worktree?.status === 'active') {
        const inspected = await this.inspectSessionWorktree(session.id);
        if (inspected.worktree && inspected.worktree.status !== 'active') {
          reconciledSessionCodes.push(session.code);
        }
      }
    }
    return {
      ...pruneRes,
      reconciledSessionCodes,
    };
  }
}

export function formatSessionWorktreeLine(worktree?: WorktreeInfo): string | undefined {
  if (!worktree) return undefined;
  const displayPath = formatDisplayPath(worktree.worktreePath);
  const baseTag = worktree.baseCommit
    ? `${worktree.baseBranch}@${worktree.baseCommit.slice(0, 7)}`
    : worktree.baseBranch;
  return `${worktree.branch} (${displayPath}, base ${baseTag}, status ${worktree.status})`;
}

export type ParsedWorktreeSlashCommand =
  | { readonly action: 'status'; readonly sessionRef?: string }
  | { readonly action: 'list' }
  | {
      readonly action: 'create';
      readonly sessionRef?: string;
      readonly baseRef?: string;
      readonly targetRepoCwd?: string;
      readonly branchName?: string;
    }
  | {
      readonly action: 'clean';
      readonly sessionRef?: string;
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
    const sessionRef = restTokens.join(' ').trim();
    return { action: 'status', ...(sessionRef ? { sessionRef } : {}) };
  }
  if (head === 'create' || head === 'prepare' || head === 'add') {
    let sessionRef: string | undefined;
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
      } else if (!tok.startsWith('--') && !sessionRef) {
        sessionRef = tok;
      }
    }
    return {
      action: 'create',
      ...(sessionRef ? { sessionRef } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(targetRepoCwd ? { targetRepoCwd } : {}),
      ...(branchName ? { branchName } : {}),
    };
  }
  if (head === 'clean' || head === 'remove' || head === 'rm') {
    let sessionRef: string | undefined;
    let deleteBranch = true;
    let force = false;
    for (const tok of restTokens) {
      if (tok === '--keep-branch') {
        deleteBranch = false;
      } else if (tok === '--force' || tok === '-f') {
        force = true;
      } else if (!tok.startsWith('-') && !sessionRef) {
        sessionRef = tok;
      }
    }
    return {
      action: 'clean',
      ...(sessionRef ? { sessionRef } : {}),
      deleteBranch,
      force,
    };
  }
  return {
    action: 'usage',
    error: `Unknown $worktree subcommand '${tokens[0]}'.`,
  };
}

export function formatWorktreeInspectionReport(inspected: SessionWorktreeInspection): string {
  const { session, worktree, live } = inspected;
  if (!worktree) {
    return `Session ${session.code} (${session.title}) has no bound worktree.\nCWD: ${session.cwd}`;
  }
  const lines = [
    `Session: ${session.code} — ${session.title}`,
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
  if (overview.sessionWorktrees.length > 0) {
    lines.push('', 'Session Worktrees:');
    for (const item of overview.sessionWorktrees) {
      const liveBits = item.live
        ? item.live.isClean
          ? `clean, ${item.live.unmergedIntoDefault} unmerged`
          : `${item.live.dirtyCount} dirty + ${item.live.untrackedCount} untracked, ${item.live.unmergedIntoDefault} unmerged`
        : item.worktree.status;
      lines.push(
        `  - ${item.sessionCode} [${item.sessionStatus}${item.archived ? '/archived' : ''}] ${item.worktree.branch} (${item.worktree.status} · ${liveBits}) → ${formatDisplayPath(item.worktree.worktreePath)}`,
      );
    }
  } else {
    lines.push('', '(No session worktrees recorded in this domain)');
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

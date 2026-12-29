import {
  isTaskActivelyExecuting,
  isTaskWaitingUserApproval,
} from '../domain/session-task-tree.js';
import type { WorkSession } from '../domain/types.js';
import { t } from '../i18n/index.js';
import type { OrcApp } from './orc-app.js';

export interface WorkSessionRunningSnapshot {
  readonly isRunning: boolean;
  readonly hasLiveRun: boolean;
  readonly isForegroundBusy: boolean;
  readonly waitingApproval: boolean;
  readonly suspectedStuck: boolean;
  readonly activeToolName?: string;
  readonly elapsedMs?: number;
  readonly queuedFollowUps: number;
  readonly runningTaskCount: number;
  readonly runningDelegationCount: number;
  readonly activeReviewCount: number;
  readonly externalLeasePid?: number;
}

export interface InspectWorkSessionRunningOptions {
  readonly isForegroundBusy?: boolean;
  readonly waitingApproval?: boolean;
  readonly activeToolName?: string;
  readonly busyStartedAt?: number;
  readonly queuedInputsCount?: number;
  /** When true (e.g. CLI separate process), also check SQLite cross-process lease heartbeat. */
  readonly includePersistedLease?: boolean;
}

function formatCompactDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function inspectWorkSessionRunningState(
  app: OrcApp,
  session: WorkSession,
  options?: InspectWorkSessionRunningOptions,
): WorkSessionRunningSnapshot {
  const liveView = app.workSessionRunner.getLiveView(session.id);
  const hasSingleTaskRun = app.workSessionRunner.hasRunningSingleTaskForWorkSession(session.id);
  const hasLiveRun = Boolean(liveView) || hasSingleTaskRun;
  const isForegroundBusy = Boolean(options?.isForegroundBusy);

  const tasks = app.store.listSessionTasks('work_session', session.id);
  const runningTaskCount = tasks.filter((task) => isTaskActivelyExecuting(task)).length;
  const hasWaitingApprovalTask = tasks.some((task) => isTaskWaitingUserApproval(task));

  const runningDelegationCount = app.delegations
    .listDelegations({ workSessionId: session.id, status: 'running', limit: 20 })
    .length;
  const activeReviewCount = app.review
    .listActiveReviews({ domainId: session.domainId })
    .filter((r) => r.workSessionId === session.id).length;

  let externalLeasePid: number | undefined;
  if (options?.includePersistedLease && !hasLiveRun) {
    const lease = app.store.getWorkSessionLease(session.id, app.staleLeaseTtlMs);
    if (lease.active && lease.ownerToken !== app.instanceToken) {
      externalLeasePid = lease.ownerPid;
    }
  }

  const waitingApproval = Boolean(
    liveView?.waitingApproval || options?.waitingApproval || hasWaitingApprovalTask,
  );
  const suspectedStuck = Boolean(liveView?.suspectedStuck);
  const activeToolName = liveView?.activeToolName ?? (isForegroundBusy ? options?.activeToolName : undefined);
  const startedAt = liveView?.startedAt ?? (isForegroundBusy ? options?.busyStartedAt : undefined);
  const elapsedMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;
  const queuedFollowUps =
    (liveView?.queuedFollowUps.length ?? 0) + (isForegroundBusy ? (options?.queuedInputsCount ?? 0) : 0);

  const isRunning =
    hasLiveRun ||
    isForegroundBusy ||
    waitingApproval ||
    runningTaskCount > 0 ||
    runningDelegationCount > 0 ||
    activeReviewCount > 0 ||
    externalLeasePid !== undefined;

  return {
    isRunning,
    hasLiveRun,
    isForegroundBusy,
    waitingApproval,
    suspectedStuck,
    ...(activeToolName ? { activeToolName } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    queuedFollowUps,
    runningTaskCount,
    runningDelegationCount,
    activeReviewCount,
    ...(externalLeasePid !== undefined ? { externalLeasePid } : {}),
  };
}

export function formatWorkSessionRunningSummary(snapshot: WorkSessionRunningSnapshot): string {
  const parts: string[] = [];
  if (snapshot.hasLiveRun || snapshot.isForegroundBusy) {
    const turnDetail: string[] = [];
    if (snapshot.elapsedMs !== undefined) {
      turnDetail.push(formatCompactDuration(snapshot.elapsedMs));
    }
    if (snapshot.activeToolName) {
      turnDetail.push(t('tui.archiveConfirm.detailTool', { tool: snapshot.activeToolName }));
    }
    const base = t('tui.archiveConfirm.detailActiveTurn');
    parts.push(turnDetail.length > 0 ? `${base} (${turnDetail.join(' · ')})` : base);
  }
  if (snapshot.externalLeasePid !== undefined) {
    parts.push(t('tui.archiveConfirm.detailOtherProcess', { pid: snapshot.externalLeasePid }));
  }
  if (snapshot.waitingApproval) {
    parts.push(t('tui.archiveConfirm.detailWaitingApproval'));
  }
  if (snapshot.suspectedStuck) {
    parts.push(t('tui.archiveConfirm.detailSuspectedStuck'));
  }
  if (snapshot.runningTaskCount > 0) {
    parts.push(t('tui.archiveConfirm.detailTasks', { count: snapshot.runningTaskCount }));
  }
  if (snapshot.runningDelegationCount > 0) {
    parts.push(t('tui.archiveConfirm.detailDelegations', { count: snapshot.runningDelegationCount }));
  }
  if (snapshot.activeReviewCount > 0) {
    parts.push(t('tui.archiveConfirm.detailReviews', { count: snapshot.activeReviewCount }));
  }
  if (snapshot.queuedFollowUps > 0) {
    parts.push(t('tui.archiveConfirm.detailQueued', { count: snapshot.queuedFollowUps }));
  }
  return parts.join(' · ');
}

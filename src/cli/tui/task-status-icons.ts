import { isPendingWorkerProposal } from '../../domain/session-task-tree.js';
import type {
  SessionTaskKind,
  SessionTaskStatus,
  WorkerEntry,
  WorkSessionStatus,
} from '../../domain/types.js';
import { t } from '../../i18n/index.js';
import { palette } from './theme.js';

export const TASK_SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export function getSpinnerFrame(tick: number): string {
  const len = TASK_SPINNER_FRAMES.length;
  const idx = ((Math.floor(tick) % len) + len) % len;
  return TASK_SPINNER_FRAMES[idx]!;
}

export type WorkSessionVisualState =
  | 'live_running'
  | 'waiting_approval'
  | 'suspected_stuck'
  | 'active_idle'
  | 'waiting'
  | 'paused'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface WorkSessionLiveStatusInput {
  readonly waitingApproval?: boolean;
  readonly suspectedStuck?: boolean;
}

/**
 * Resolves the effective visual status of a WorkSession by combining authoritative DB status
 * with live runtime signals (permission approval wait, suspected stuck alert, live streaming).
 */
export function resolveWorkSessionVisualState(
  status: WorkSessionStatus,
  live?: WorkSessionLiveStatusInput,
  hasWaitingApprovalTask = false,
): WorkSessionVisualState {
  if (live?.waitingApproval || hasWaitingApprovalTask) {
    return 'waiting_approval';
  }
  if (live?.suspectedStuck) {
    return 'suspected_stuck';
  }
  if (live) {
    return 'live_running';
  }
  switch (status) {
    case 'active':
      return 'active_idle';
    case 'waiting':
      return 'waiting';
    case 'paused':
      return 'paused';
    case 'blocked':
      return 'blocked';
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

export function formatWorkSessionStatusIcon(
  state: WorkSessionVisualState,
  spinnerTick = 0,
): string {
  switch (state) {
    case 'live_running':
      return palette.running(getSpinnerFrame(spinnerTick));
    case 'waiting_approval':
      return palette.bold(palette.stuck('▲'));
    case 'suspected_stuck':
      return palette.bold(palette.stuck(getSpinnerFrame(spinnerTick)));
    case 'blocked':
      return palette.bold(palette.stuck('!'));
    case 'active_idle':
      return palette.ok('▶');
    case 'waiting':
      return palette.chat('◎');
    case 'paused':
      return palette.muted('⏸');
    case 'done':
      return palette.ok('✓');
    case 'failed':
      return palette.err('✗');
    case 'cancelled':
      return palette.subtle('⊘');
  }
}

export function formatWorkSessionStatusBadge(
  state: WorkSessionVisualState,
  spinnerTick = 0,
): string {
  const icon = formatWorkSessionStatusIcon(state, spinnerTick);
  switch (state) {
    case 'live_running':
      return `${icon} ${palette.running(t('tui.badge.running'))}`;
    case 'waiting_approval':
      return `${icon} ${palette.bold(palette.stuck(t('tui.badge.approval')))}`;
    case 'suspected_stuck':
      return `${icon} ${palette.bold(palette.stuck(t('tui.badge.stuck')))}`;
    case 'blocked':
      return `${icon} ${palette.bold(palette.stuck(t('tui.badge.blocked')))}`;
    case 'active_idle':
      return `${icon} ${palette.ok(t('tui.badge.running'))}`;
    case 'waiting':
      return `${icon} ${palette.chat(t('tui.badge.verifying'))}`;
    case 'paused':
      return `${icon} ${palette.muted(t('tui.badge.paused'))}`;
    case 'done':
      return `${icon} ${palette.ok(t('tui.badge.done'))}`;
    case 'failed':
      return `${icon} ${palette.err(t('tui.badge.failed'))}`;
    case 'cancelled':
      return `${icon} ${palette.subtle(t('tui.badge.cancelled'))}`;
  }
}

export function formatSessionTaskStatusIcon(
  status: SessionTaskStatus,
  spinnerTick = 0,
  options?: { readonly taskKind?: SessionTaskKind | undefined },
): string {
  if (isPendingWorkerProposal({ status, taskKind: options?.taskKind })) {
    return palette.warn('◇');
  }
  switch (status) {
    case 'in_progress':
      return palette.running(getSpinnerFrame(spinnerTick));
    case 'waiting_approval':
      return palette.bold(palette.stuck('▲'));
    case 'done':
      return palette.ok('✓');
    case 'failed':
      return palette.err('✗');
    case 'blocked':
      return palette.bold(palette.stuck('!'));
    case 'skipped':
      return palette.subtle('↷');
    case 'cancelled':
      return palette.subtle('⊘');
    default:
      return palette.subtle('○');
  }
}

export function formatWorkerStatusBadge(
  status: WorkerEntry['status'],
  spinnerTick = 0,
): string {
  switch (status) {
    case 'in_progress':
    case 'active':
    case 'running':
      return `${palette.running(getSpinnerFrame(spinnerTick))} ${palette.running(t('tui.worker.run'))}`;
    case 'waiting_approval':
      return `${palette.bold(palette.stuck('▲'))} ${palette.bold(palette.stuck(t('tui.worker.approval')))}`;
    case 'waiting':
      return palette.chat(`◎ ${t('tui.badge.verifying')}`);
    case 'blocked':
      return `${palette.bold(palette.stuck('!'))} ${palette.bold(palette.stuck(t('tui.worker.blocked')))}`;
    case 'done':
    case 'completed':
      return palette.ok(`✓ ${t('tui.worker.done')}`);
    case 'failed':
      return palette.err(`✗ ${t('tui.worker.fail')}`);
    case 'paused':
      return palette.muted(`⏸ ${t('tui.worker.pause')}`);
    case 'skipped':
      return palette.subtle(`↷ ${t('tui.worker.skip')}`);
    case 'queued':
      return palette.info(`⋯ ${t('tui.worker.queue')}`);
    case 'cancelled':
      return palette.subtle(`⊘ ${t('tui.worker.stop')}`);
    default:
      return palette.subtle(`○ ${status}`);
  }
}

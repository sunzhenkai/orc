import type { SubtaskStatus, TaskStatus, WorkerEntry } from '../../domain/types.js';
import { t } from '../../i18n/index.js';
import { palette } from './theme.js';

export const TASK_SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export function getSpinnerFrame(tick: number): string {
  const len = TASK_SPINNER_FRAMES.length;
  const idx = ((Math.floor(tick) % len) + len) % len;
  return TASK_SPINNER_FRAMES[idx]!;
}

export type TaskVisualState =
  | 'live_running'
  | 'waiting_approval'
  | 'suspected_stuck'
  | 'waiting_slot'
  | 'blocked'
  | 'running_idle'
  | 'verifying'
  | 'exploring'
  | 'planning'
  | 'plan_ready'
  | 'approved'
  | 'paused'
  | 'draft'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface TaskLiveStatusInput {
  readonly waitingApproval?: boolean;
  readonly suspectedStuck?: boolean;
  readonly waitingSlot?: boolean;
}

/**
 * Resolves the effective visual status of a Task by combining authoritative DB status
 * with live runtime signals (permission approval wait, suspected stuck alert, concurrency queue, active worker).
 *
 * Priority:
 * 1. Stuck waiting for permission approval (`waiting_approval`) -> bold orange `▲`
 * 2. Suspected stuck / silent without progress (`suspected_stuck`) -> bold orange animated spinner `⠋..⠏`
 * 3. Queued waiting for concurrency slot (`waiting_slot`) -> blue `⋯`
 * 4. Actively running right now (`live_running`) -> vivid green animated spinner `⠋..⠏`
 * 5. Persisted TaskStatus (`blocked`, `running_idle`, `paused`, `verifying`, etc.)
 */
export function resolveTaskVisualState(
  status: TaskStatus,
  live?: TaskLiveStatusInput,
  hasWaitingApprovalSubtask = false,
): TaskVisualState {
  if (live?.waitingApproval || hasWaitingApprovalSubtask) {
    return 'waiting_approval';
  }
  if (live?.suspectedStuck) {
    return 'suspected_stuck';
  }
  if (live?.waitingSlot) {
    return 'waiting_slot';
  }
  if (live) {
    return 'live_running';
  }
  switch (status) {
    case 'running':
      return 'running_idle';
    case 'blocked':
      return 'blocked';
    case 'verifying':
      return 'verifying';
    case 'exploring':
      return 'exploring';
    case 'planning':
      return 'planning';
    case 'plan_ready':
      return 'plan_ready';
    case 'approved':
      return 'approved';
    case 'paused':
      return 'paused';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'draft';
  }
}

/**
 * Single-column (visibleWidth = 1) color-coded status icon for Tasks.
 */
export function formatTaskStatusIcon(state: TaskVisualState, spinnerTick = 0): string {
  switch (state) {
    case 'live_running':
      return palette.running(getSpinnerFrame(spinnerTick));
    case 'waiting_approval':
      return palette.bold(palette.stuck('▲'));
    case 'suspected_stuck':
      return palette.bold(palette.stuck(getSpinnerFrame(spinnerTick)));
    case 'waiting_slot':
      return palette.info('⋯');
    case 'blocked':
      return palette.bold(palette.stuck('!'));
    case 'running_idle':
      return palette.ok('▶');
    case 'verifying':
      return palette.chat('◎');
    case 'exploring':
      return palette.info('◐');
    case 'planning':
      return palette.info('◑');
    case 'plan_ready':
      return palette.warn('◆');
    case 'approved':
      return palette.info('◇');
    case 'paused':
      return palette.muted('⏸');
    case 'completed':
      return palette.ok('✓');
    case 'failed':
      return palette.err('✗');
    case 'cancelled':
      return palette.subtle('⊘');
    default:
      return palette.subtle('○');
  }
}

/**
 * Icon + short semantic label badge for Board Overlay & Launch Deck task rows.
 */
export function formatTaskStatusBadge(state: TaskVisualState, spinnerTick = 0): string {
  const icon = formatTaskStatusIcon(state, spinnerTick);
  switch (state) {
    case 'live_running':
      return `${icon} ${palette.running(t('tui.badge.running'))}`;
    case 'waiting_approval':
      return `${icon} ${palette.bold(palette.stuck(t('tui.badge.approval')))}`;
    case 'suspected_stuck':
      return `${icon} ${palette.bold(palette.stuck(t('tui.badge.stuck')))}`;
    case 'waiting_slot':
      return `${icon} ${palette.info(t('tui.badge.queued'))}`;
    case 'blocked':
      return `${icon} ${palette.bold(palette.stuck(t('tui.badge.blocked')))}`;
    case 'running_idle':
      return `${icon} ${palette.ok(t('tui.badge.running'))}`;
    case 'verifying':
      return `${icon} ${palette.chat(t('tui.badge.verifying'))}`;
    case 'exploring':
      return `${icon} ${palette.info(t('tui.badge.exploring'))}`;
    case 'planning':
      return `${icon} ${palette.info(t('tui.badge.planning'))}`;
    case 'plan_ready':
      return `${icon} ${palette.warn(t('tui.badge.plan_ready'))}`;
    case 'approved':
      return `${icon} ${palette.info(t('tui.badge.approved'))}`;
    case 'paused':
      return `${icon} ${palette.muted(t('tui.badge.paused'))}`;
    case 'completed':
      return `${icon} ${palette.ok(t('tui.badge.done'))}`;
    case 'failed':
      return `${icon} ${palette.err(t('tui.badge.failed'))}`;
    case 'cancelled':
      return `${icon} ${palette.subtle(t('tui.badge.cancelled'))}`;
    default:
      return `${icon} ${palette.subtle(t('tui.badge.draft'))}`;
  }
}

/**
 * Single-column status icon for DAG Subtasks (Mission Strip).
 */
export function formatSubtaskStatusIcon(status: SubtaskStatus, spinnerTick = 0): string {
  switch (status) {
    case 'running':
      return palette.running(getSpinnerFrame(spinnerTick));
    case 'waiting_approval':
      return palette.bold(palette.stuck('▲'));
    case 'completed':
      return palette.ok('✓');
    case 'failed':
      return palette.err('✗');
    case 'skipped':
      return palette.subtle('↷');
    case 'ready':
      return palette.info('○');
    default:
      return palette.subtle('○');
  }
}

/**
 * Unified Worker status badge for Mission Board Workers tab.
 */
export function formatWorkerStatusBadge(
  status: WorkerEntry['status'],
  spinnerTick = 0,
): string {
  switch (status) {
    case 'running':
      return `${palette.running(getSpinnerFrame(spinnerTick))} ${palette.running(t('tui.worker.run'))}`;
    case 'waiting_approval':
      return `${palette.bold(palette.stuck('▲'))} ${palette.bold(palette.stuck(t('tui.worker.approval')))}`;
    case 'blocked':
      return `${palette.bold(palette.stuck('!'))} ${palette.bold(palette.stuck(t('tui.worker.blocked')))}`;
    case 'completed':
      return palette.ok(`✓ ${t('tui.worker.done')}`);
    case 'failed':
      return palette.err(`✗ ${t('tui.worker.fail')}`);
    case 'paused':
      return palette.muted(`⏸ ${t('tui.worker.pause')}`);
    case 'skipped':
      return palette.subtle(`↷ ${t('tui.worker.skip')}`);
    case 'ready':
      return palette.info(`○ ${t('tui.worker.ready')}`);
    case 'queued':
      return palette.info(`⋯ ${t('tui.worker.queue')}`);
    case 'cancelled':
      return palette.subtle(`⊘ ${t('tui.worker.stop')}`);
    default:
      return palette.subtle(`○ ${status}`);
  }
}

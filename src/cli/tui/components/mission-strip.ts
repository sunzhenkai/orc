import { truncateToWidth, visibleWidth, type Component } from '@mariozechner/pi-tui';
import type { TodoTreeSnapshot } from '../../../app/todo-service.js';
import {
  buildDynamicStageRail,
  formatBinding,
  formatTaskPolicyCompact,
  formatTaskPresetBadge,
  formatWorktreeShortBadge,
  type Subtask,
  type Task,
  type TaskCheckpoint,
  type TaskPlan,
  type TaskTier,
  type TodoStatus,
  type TodoTreeNode,
} from '../../../domain/types.js';
import {
  formatSubtaskStatusIcon,
  formatTaskStatusIcon,
  resolveTaskVisualState,
} from '../task-status-icons.js';
import { t } from '../../../i18n/index.js';
import { fitWidth, formatDurationMs, getTrackStyle, palette, sanitizeInlineText } from '../theme.js';
import type { TaskSidebarLiveMeta } from './task-sidebar.js';

export interface MissionStripState {
  readonly task?: Task;
  readonly plan?: TaskPlan;
  readonly latestCheckpoint?: TaskCheckpoint;
  readonly subtasks: readonly Subtask[];
  readonly attachedSubtaskKey?: string;
  readonly runningSinceBySubtaskKey: ReadonlyMap<string, number>;
  readonly activeToolBySubtaskKey: ReadonlyMap<string, string>;
  readonly todoSnapshot?: TodoTreeSnapshot;
  readonly todoScopeLabel?: string;
  readonly expandDetails?: boolean;
  readonly liveMeta?: TaskSidebarLiveMeta;
  readonly spinnerTick?: number;
}

function styledTodoIcon(status: TodoStatus): string {
  switch (status) {
    case 'completed':
      return palette.ok('✓');
    case 'in_progress':
      return palette.warn('▶');
    case 'blocked':
      return palette.err('✗');
    case 'cancelled':
      return palette.subtle('⊘');
    default:
      return palette.muted('○');
  }
}

function tierBadge(tier?: TaskTier): string {
  switch (tier) {
    case 'simple':
      return palette.ok('[simple]');
    case 'complex':
      return palette.task('[complex]');
    default:
      return palette.info('[medium]');
  }
}

function renderStageRail(task: Task, plan: TaskPlan | undefined, subtasks: readonly Subtask[]): string {
  const nodes = buildDynamicStageRail(task, plan, subtasks);
  return nodes
    .map((node) => {
      if (node.state === 'completed') return palette.ok(`✓ ${node.label}`);
      if (node.state === 'failed') return palette.bold(palette.err(`✗ ${node.label}`));
      if (node.state === 'blocked') return palette.bold(palette.stuck(`! ${node.label}`));
      if (node.state === 'active') return palette.bold(palette.task(`● ${node.label}`));
      return palette.subtle(node.label);
    })
    .join(palette.faint(' ▸ '));
}

function nextActionHint(
  task: Task,
  plan: TaskPlan | undefined,
  subtasks: readonly Subtask[],
  attachedKey?: string,
  checkpoint?: TaskCheckpoint,
): string {
  if (attachedKey) return t('tui.mission.attachedHint');
  if (task.status === 'blocked') {
    return checkpoint?.blockers[0]
      ? t('tui.mission.blockedWithReason', { reason: checkpoint.blockers[0] })
      : t('tui.mission.blockedHint');
  }
  if (task.status === 'exploring' && task.policy.phaseGate === 'readonly_only') {
    return t('tui.mission.gateReadonly');
  }
  if (task.status === 'exploring' && task.policy.phaseGate === 'plan_approval') {
    return t('tui.mission.gatePlanApproval');
  }
  if (task.status === 'exploring' && (task.policy.preset === 'shape' || task.policy.workflow === 'sage')) {
    return t('tui.mission.gateIntentConfirm');
  }
  if (task.status === 'verifying') {
    return t('tui.mission.verifyingHint');
  }
  if (task.status === 'completed') {
    return task.verificationSummary
      ? t('tui.mission.completedWithSummary', { summary: task.verificationSummary.slice(0, 60) })
      : t('tui.mission.completedHint');
  }
  if (checkpoint?.nextAction && (task.status === 'paused' || task.status === 'draft')) {
    return t('tui.mission.checkpointHint', {
      version: checkpoint.version,
      stage: checkpoint.stage,
      nextAction: checkpoint.nextAction,
    });
  }
  if (task.policy.planMode === 'formal' && !plan) {
    return t('tui.mission.formalPlanRequired');
  }
  if (plan && plan.status !== 'approved') return t('tui.mission.reviewPlanHint');
  if (task.policy.executionMode === 'dag' && subtasks.length === 0) {
    return t('tui.mission.dagSplitHint');
  }
  if (subtasks.length > 0) {
    const hasFailed = subtasks.some((s) => s.status === 'failed');
    if (hasFailed) return t('tui.mission.subtaskFailedHint');
    const allDone = subtasks.every((s) => s.status === 'completed' || s.status === 'skipped');
    if (allDone) return t('tui.mission.subtaskAllDoneHint');
    return t('tui.mission.subtaskDefaultHint');
  }
  return t('tui.mission.policyHint', { policy: formatTaskPolicyCompact(task.policy) });
}

function renderTodoTreeRows(
  roots: readonly TodoTreeNode[],
  bar: string,
  safeWidth: number,
  maxLines: number,
): { readonly lines: string[]; readonly totalNodes: number; readonly shownNodes: number } {
  const lines: string[] = [];
  let totalNodes = 0;
  let shownNodes = 0;

  const visit = (nodes: readonly TodoTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      totalNodes += 1;
      const isLast = i === nodes.length - 1;
      const connector = node.depth === 0 ? '' : isLast ? '└─ ' : '├─ ';
      if (lines.length < maxLines) {
        const owner = node.ownerSubtaskKey ? palette.subtask(` [${node.ownerSubtaskKey}]`) : '';
        const title =
          node.status === 'completed'
            ? palette.muted(node.title)
            : node.status === 'in_progress'
              ? palette.bold(palette.ink(node.title))
              : palette.ink(node.title);
        const note = node.note ? palette.subtle(` — ${node.note}`) : '';
        lines.push(
          fitWidth(
            `${bar}   ${palette.faint(`${prefix}${connector}`)}${styledTodoIcon(node.status)} ${title}${owner}${note}`,
            safeWidth,
          ),
        );
        shownNodes += 1;
      }
      if (node.children.length > 0) {
        const nextPrefix = node.depth === 0 ? '  ' : `${prefix}${isLast ? '   ' : '│  '}`;
        visit(node.children, nextPrefix);
      }
    }
  };

  visit(roots, '');
  return { lines, totalNodes, shownNodes };
}

/**
 * Persistent compact Mission Strip shown above the composer whenever the user
 * is inside a structured Task, attached to a Subtask, OR when the `todos` Agent
 * plugin has active multi-level steps for the current task/session.
 */
export class MissionStripComponent implements Component {
  private state: MissionStripState;

  constructor(initial: MissionStripState) {
    this.state = initial;
  }

  update(next: MissionStripState): void {
    this.state = next;
  }

  invalidate(): void {
    // Recomputed on render
  }

  render(width: number): string[] {
    const {
      task,
      plan,
      latestCheckpoint,
      subtasks,
      attachedSubtaskKey,
      runningSinceBySubtaskKey,
      activeToolBySubtaskKey,
      todoSnapshot,
      todoScopeLabel,
      expandDetails,
      liveMeta,
      spinnerTick = 0,
    } = this.state;

    const hasTodos = Boolean(todoSnapshot && todoSnapshot.flat.length > 0);
    if (!task && !hasTodos) return [];

    const safeWidth = Math.max(12, width);
    const mode = attachedSubtaskKey
      ? 'subtask'
      : task?.policy.workflow === 'sage'
        ? 'sage'
        : task
          ? 'task'
          : 'chat';
    const track = getTrackStyle(mode);
    const hasWaitingSub = subtasks.some((s) => s.status === 'waiting_approval');
    const visualState = task ? resolveTaskVisualState(task.status, liveMeta, hasWaitingSub) : undefined;
    const isSuspectedStuck = visualState === 'suspected_stuck';
    const bar = isSuspectedStuck ? palette.stuck('┃') : track.border('┃');
    const lines: string[] = [];

    if (task && visualState) {
      const rail = renderStageRail(task, plan, subtasks);
      const taskIcon = formatTaskStatusIcon(visualState, spinnerTick);
      const autoTag = task.autoCreated ? ` ${palette.subtle('auto')}` : '';
      const presetLabel = formatTaskPresetBadge(task.policy, task.status);
      const presetTag = presetLabel ? ` ${palette.info(`[${presetLabel}]`)}` : '';
      const wtLabel = formatWorktreeShortBadge(task.worktree);
      const wtTag = wtLabel ? ` ${palette.subtle(`[${wtLabel}]`)}` : '';
      const stuckTag = isSuspectedStuck ? ` ${palette.bold(palette.stuck(t('tui.mission.stuckTag')))}` : '';
      const codeStyled = isSuspectedStuck ? palette.bold(palette.stuck(task.code)) : track.accent(task.code);
      const prefix = `${bar} ${taskIcon} ${codeStyled} ${tierBadge(task.tier)}${presetTag}${wtTag}${stuckTag}${autoTag} `;
      const cleanTitle = sanitizeInlineText(task.title);
      const availForTitleWithRail = safeWidth - visibleWidth(prefix) - visibleWidth(rail) - 2;
      const shownTitle =
        availForTitleWithRail >= 12 && visibleWidth(cleanTitle) > availForTitleWithRail
          ? truncateToWidth(cleanTitle, availForTitleWithRail, '…', false)
          : cleanTitle;
      const titleStyled = isSuspectedStuck
        ? palette.bold(palette.stuck(shownTitle))
        : palette.bold(palette.ink(shownTitle));
      const header = `${prefix}${titleStyled}  ${rail}`;
      lines.push(fitWidth(header, safeWidth));

      if (subtasks.length > 0) {
        for (const sub of subtasks.slice(0, 6)) {
          const isAttached = sub.key === attachedSubtaskKey;
          const icon = formatSubtaskStatusIcon(sub.status, spinnerTick);
          const keyStr = isAttached
            ? palette.emeraldPill(` ${sub.key} `)
            : palette.bold(palette.ink(sub.key));
          const depsStr = sub.dependsOn.length > 0 ? palette.subtle(` ←${sub.dependsOn.join(',')}`) : '';
          const bindStr = palette.muted(` (${formatBinding(sub.binding)})`);

          const startedMs = runningSinceBySubtaskKey.get(sub.key);
          const liveTool = activeToolBySubtaskKey.get(sub.key);
          const runtimeNote =
            sub.status === 'waiting_approval'
              ? palette.bold(palette.stuck(t('tui.mission.waitingApproval')))
              : sub.status === 'running' && startedMs
                ? palette.running(` · ${formatDurationMs(Date.now() - startedMs)}${liveTool ? ` · ${liveTool}` : ''}`)
                : sub.status === 'failed' && sub.error
                  ? palette.err(` · ${sub.error.slice(0, 42)}`)
                  : '';

          const row = `${bar}   ${icon} ${keyStr} ${palette.ink(sub.title)}${depsStr}${bindStr}${runtimeNote}`;
          lines.push(fitWidth(row, safeWidth));
        }
        if (subtasks.length > 6) {
          lines.push(
            fitWidth(`${bar}   ${palette.subtle(t('tui.mission.moreSubtasks', { count: subtasks.length - 6 }))}`, safeWidth),
          );
        }
      }
    }

    // Live Multi-level Todos tree (Agent plugin progress)
    if (todoSnapshot && todoSnapshot.flat.length > 0) {
      const { summary } = todoSnapshot;
      const scopeNote = !task && todoScopeLabel ? ` · ${todoScopeLabel}` : '';
      const todoHeader = `${bar} ${palette.bold(palette.chat(t('tui.mission.todosTitle')))}${palette.subtle(scopeNote)} ${palette.ok(`${summary.completed}/${summary.total}`)}${summary.inProgress > 0 ? palette.warn(t('tui.mission.todosActive', { count: summary.inProgress })) : ''}${summary.blocked > 0 ? palette.err(t('tui.mission.todosBlocked', { count: summary.blocked })) : ''} ${palette.subtle(t('tui.mission.todosControls'))}`;
      lines.push(fitWidth(todoHeader, safeWidth));

      const maxTodoRows = expandDetails ? 16 : 6;
      const tree = renderTodoTreeRows(todoSnapshot.roots, bar, safeWidth, maxTodoRows);
      lines.push(...tree.lines);
      if (tree.totalNodes > tree.shownNodes) {
        lines.push(
          fitWidth(
            `${bar}   ${palette.subtle(t('tui.mission.moreTodos', { count: tree.totalNodes - tree.shownNodes }))}`,
            safeWidth,
          ),
        );
      }
    }

    if (task) {
      if (isSuspectedStuck && liveMeta) {
        const livePrefix = liveMeta.source === 'foreground' ? 'fg' : 'bg';
        const liveDur = formatDurationMs(Date.now() - liveMeta.startedAt);
        const reason = liveMeta.stuckReason
          ? ` · ${sanitizeInlineText(liveMeta.stuckReason)}`
          : liveMeta.livenessNote
            ? ` · ${sanitizeInlineText(liveMeta.livenessNote)}`
            : '';
        const stuckHint = t('tui.mission.stuckHint', { prefix: livePrefix, dur: liveDur, reason });
        lines.push(fitWidth(`${bar} ${palette.stuck('→')} ${palette.bold(palette.stuck(stuckHint))}`, safeWidth));
      } else if (liveMeta && !attachedSubtaskKey) {
        const livePrefix = liveMeta.source === 'foreground' ? 'fg' : 'bg';
        const liveDur = formatDurationMs(Math.max(0, Date.now() - liveMeta.startedAt));
        const detail = liveMeta.waitingApproval
          ? t('tui.mission.runningWaitingApproval')
          : liveMeta.waitingSlot
            ? t('tui.mission.runningQueuedSlot')
            : liveMeta.activeToolName
              ? ` · ${sanitizeInlineText(liveMeta.activeToolName)}`
              : liveMeta.livenessNote
                ? ` · ${sanitizeInlineText(liveMeta.livenessNote)}`
                : '';
        const runningHint = t('tui.mission.runningHint', {
          prefix: livePrefix,
          dur: liveDur,
          detail,
        });
        lines.push(fitWidth(`${bar} ${palette.running('→')} ${palette.muted(runningHint)}`, safeWidth));
      } else {
        const hint = nextActionHint(task, plan, subtasks, attachedSubtaskKey, latestCheckpoint);
        lines.push(fitWidth(`${bar} ${palette.subtle('→')} ${palette.muted(hint)}`, safeWidth));
      }
    }
    lines.push('');
    return lines;
  }
}

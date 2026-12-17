import type { Component } from '@mariozechner/pi-tui';
import { formatBinding, type Subtask, type Task, type TaskPlan } from '../../../domain/types.js';
import { fitWidth, formatDurationMs, getTrackStyle, palette } from '../theme.js';

export interface MissionStripState {
  readonly task?: Task;
  readonly plan?: TaskPlan;
  readonly subtasks: readonly Subtask[];
  readonly attachedSubtaskKey?: string;
  readonly runningSinceBySubtaskKey: ReadonlyMap<string, number>;
  readonly activeToolBySubtaskKey: ReadonlyMap<string, string>;
}

function subtaskStatusIcon(status: Subtask['status']): string {
  switch (status) {
    case 'completed':
      return palette.ok('✓');
    case 'running':
      return palette.warn('▶');
    case 'waiting_approval':
      return palette.warn('▪');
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

function renderStageRail(task: Task, plan: TaskPlan | undefined, subtasks: readonly Subtask[]): string {
  const doneCount = subtasks.filter((s) => s.status === 'completed' || s.status === 'skipped').length;
  const stageIdx = (() => {
    if (task.status === 'completed') return 4;
    if (task.status === 'running' || task.status === 'paused' || task.status === 'failed') return 3;
    if (subtasks.length > 0) return 3;
    if (task.status === 'approved' || plan?.status === 'approved') return 2;
    if (task.status === 'plan_ready' || task.status === 'planning' || plan) return 1;
    return 0;
  })();

  const stages = [
    'Draft',
    plan ? `Plan v${plan.version}` : 'Plan',
    'Approved',
    subtasks.length > 0 ? `DAG ${doneCount}/${subtasks.length}` : 'Split/Run',
    'Done',
  ];

  return stages
    .map((label, idx) => {
      if (idx < stageIdx) return palette.ok(`✓ ${label}`);
      if (idx === stageIdx) return palette.bold(palette.task(`● ${label}`));
      return palette.subtle(label);
    })
    .join(palette.faint(' ▸ '));
}

function nextActionHint(task: Task, plan: TaskPlan | undefined, subtasks: readonly Subtask[], attachedKey?: string): string {
  if (attachedKey) return 'Attached takeover · /done [summary] · /back';
  if (!plan) return 'Next: /plan to generate 4-section plan';
  if (plan.status !== 'approved') return 'Next: Ctrl+P review · /revise · /approve';
  if (subtasks.length === 0) return 'Next: /split to build subtask DAG';
  const hasFailed = subtasks.some((s) => s.status === 'failed');
  if (hasFailed) return 'Next: /retry <key> · /attach <key>';
  const allDone = subtasks.every((s) => s.status === 'completed' || s.status === 'skipped');
  if (allDone) return 'All subtasks done · /task exit to return to chat';
  return 'Next: /assign <key> · /run · /attach <key>';
}

/**
 * Persistent compact Mission Strip shown above the composer whenever the user
 * is inside a structured Task or attached to a Subtask. Returns [] in pure Chat mode.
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
    const { task, plan, subtasks, attachedSubtaskKey, runningSinceBySubtaskKey, activeToolBySubtaskKey } =
      this.state;
    if (!task) return [];

    const safeWidth = Math.max(40, width);
    const mode = attachedSubtaskKey ? 'subtask' : 'task';
    const track = getTrackStyle(mode);
    const bar = track.border('┃');
    const lines: string[] = [];

    const rail = renderStageRail(task, plan, subtasks);
    const header = `${bar} ${track.accent(`◆ ${task.code}`)} ${palette.bold(palette.ink(task.title))}  ${rail}`;
    lines.push(fitWidth(header, safeWidth));

    if (subtasks.length > 0) {
      for (const sub of subtasks.slice(0, 6)) {
        const isAttached = sub.key === attachedSubtaskKey;
        const icon = subtaskStatusIcon(sub.status);
        const keyStr = isAttached
          ? palette.emeraldPill(` ${sub.key} `)
          : palette.bold(palette.ink(sub.key));
        const depsStr = sub.dependsOn.length > 0 ? palette.subtle(` ←${sub.dependsOn.join(',')}`) : '';
        const bindStr = palette.muted(` (${formatBinding(sub.binding)})`);

        const startedMs = runningSinceBySubtaskKey.get(sub.key);
        const liveTool = activeToolBySubtaskKey.get(sub.key);
        const runtimeNote =
          sub.status === 'running' && startedMs
            ? palette.warn(` · ${formatDurationMs(Date.now() - startedMs)}${liveTool ? ` · ${liveTool}` : ''}`)
            : sub.status === 'failed' && sub.error
              ? palette.err(` · ${sub.error.slice(0, 42)}`)
              : '';

        const row = `${bar}   ${icon} ${keyStr} ${palette.ink(sub.title)}${depsStr}${bindStr}${runtimeNote}`;
        lines.push(fitWidth(row, safeWidth));
      }
      if (subtasks.length > 6) {
        lines.push(fitWidth(`${bar}   ${palette.subtle(`… +${subtasks.length - 6} more (/subtasks)`)}`, safeWidth));
      }
    }

    const hint = nextActionHint(task, plan, subtasks, attachedSubtaskKey);
    lines.push(fitWidth(`${bar} ${palette.subtle('→')} ${palette.muted(hint)}`, safeWidth));
    lines.push('');
    return lines;
  }
}

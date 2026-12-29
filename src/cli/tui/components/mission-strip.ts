import { formatCompactTaskError } from '../../../domain/tool-error-summary.js';
import { truncateToWidth, visibleWidth, type Component } from '@mariozechner/pi-tui';
import type { SessionTaskTreeSnapshot } from '../../../app/session-task-service.js';
import {
  buildDynamicStageRail,
  buildWorkflowStepRail,
  formatBinding,
  formatWorkSessionPolicyCompact,
  formatWorkSessionPresetBadge,
  formatWorktreeShortBadge,
  type SessionCheckpoint,
  type SessionPlan,
  type SessionTask,
  type SessionTaskStatus,
  type SessionTaskTreeNode,
  type WorkSession,
} from '../../../domain/types.js';
import { t } from '../../../i18n/index.js';
import {
  formatSessionTaskStatusIcon,
  formatWorkSessionStatusIcon,
  resolveWorkSessionVisualState,
} from '../task-status-icons.js';
import { fitWidth, formatDurationMs, getTrackStyle, palette, sanitizeInlineText } from '../theme.js';
import type { SessionSidebarLiveMeta } from './task-sidebar.js';

export interface MissionActiveDelegation {
  readonly roleId: string;
  readonly bindingLabel?: string;
  readonly startedAt: number;
}

export interface MissionRoleCount {
  readonly roleId: string;
  readonly count: number;
}

export interface MissionStripState {
  readonly session?: WorkSession;
  readonly plan?: SessionPlan;
  readonly latestCheckpoint?: SessionCheckpoint;
  readonly isShapeFirstTurn?: boolean;
  readonly isShapeAwaitingConfirm?: boolean;
  readonly tasks: readonly SessionTask[];
  readonly attachedTaskKey?: string;
  readonly runningSinceByTaskKey: ReadonlyMap<string, number>;
  readonly activeToolByTaskKey: ReadonlyMap<string, string>;
  readonly activeDelegations?: readonly MissionActiveDelegation[];
  readonly roleSummary?: readonly MissionRoleCount[];
  readonly taskTree?: SessionTaskTreeSnapshot;
  readonly taskScopeLabel?: string;
  readonly expandDetails?: boolean;
  readonly liveMeta?: SessionSidebarLiveMeta;
  readonly spinnerTick?: number;
}

function compactBindingModel(bindingLabel?: string): string | undefined {
  if (!bindingLabel) return undefined;
  const cleaned = bindingLabel
    .replace(/\s*\[[^\]]+\]\s*$/u, '')
    .replace(/\s*·\s*think:\S+/u, '')
    .replace(/^acp:/u, '')
    .trim();
  return cleaned || undefined;
}

function styledTaskIcon(status: SessionTaskStatus, spinnerTick = 0): string {
  return formatSessionTaskStatusIcon(status, spinnerTick);
}

function renderStageRail(
  session: WorkSession,
  plan: SessionPlan | undefined,
  ctx?: {
    readonly isShapeFirstTurn?: boolean;
    readonly isShapeAwaitingConfirm?: boolean;
  },
): string {
  const nodes =
    buildWorkflowStepRail(session) ??
    buildDynamicStageRail(session, {
      hasApprovedPlan: plan?.status === 'approved',
      hasPendingDraftPlan: plan?.status === 'draft',
      ...(ctx?.isShapeFirstTurn !== undefined ? { isShapeFirstTurn: ctx.isShapeFirstTurn } : {}),
      ...(ctx?.isShapeAwaitingConfirm !== undefined
        ? { isShapeAwaitingConfirm: ctx.isShapeAwaitingConfirm }
        : {}),
    });
  return nodes
    .map((node) => {
      if (node.state === 'done') return palette.ok(`✓ ${node.label}`);
      if (node.state === 'error') return palette.bold(palette.err(`✗ ${node.label}`));
      if (node.state === 'warn') return palette.bold(palette.stuck(`! ${node.label}`));
      if (node.state === 'current') return palette.bold(palette.task(`● ${node.label}`));
      return palette.subtle(node.label);
    })
    .join(palette.faint(' ▸ '));
}

function nextActionHint(
  session: WorkSession,
  plan: SessionPlan | undefined,
  tasks: readonly SessionTask[],
  attachedKey?: string,
  checkpoint?: SessionCheckpoint,
  ctx?: {
    readonly isShapeFirstTurn?: boolean;
    readonly isShapeAwaitingConfirm?: boolean;
  },
): string {
  if (attachedKey) return t('tui.mission.attachedHint');
  if (session.status === 'blocked') {
    return checkpoint?.blockers[0]
      ? t('tui.mission.blockedWithReason', { reason: checkpoint.blockers[0] })
      : t('tui.mission.blockedHint');
  }
  if (session.policy.phaseGate === 'readonly_only') {
    return t('tui.mission.gateReadonly');
  }
  if (plan?.status === 'draft') {
    return t('tui.mission.reviewPlanHint');
  }
  if (session.policy.phaseGate === 'plan_approval' && plan?.status !== 'approved') {
    return t('tui.mission.gatePlanApproval');
  }
  if (session.policy.preset === 'shape' && ctx?.isShapeAwaitingConfirm) {
    return t('tui.mission.gateIntentConfirm');
  }
  if (session.policy.preset === 'shape' && ctx?.isShapeFirstTurn) {
    return t('tui.mission.gateShapeFirstTurn');
  }
  if (session.status === 'waiting') {
    return t('tui.mission.verifyingHint');
  }
  if (session.status === 'done') {
    return session.verificationSummary
      ? t('tui.mission.completedWithSummary', { summary: session.verificationSummary.slice(0, 60) })
      : t('tui.mission.completedHint');
  }
  if (checkpoint?.nextAction && session.status === 'paused') {
    return t('tui.mission.checkpointHint', {
      version: checkpoint.version,
      stage: checkpoint.stage,
      nextAction: checkpoint.nextAction,
    });
  }
  const keyed = tasks.filter((item) => Boolean(item.key));
  if (keyed.length > 0) {
    if (keyed.some((s) => s.status === 'failed')) return t('tui.mission.subtaskFailedHint');
    if (keyed.every((s) => s.status === 'done' || s.status === 'skipped')) {
      return t('tui.mission.subtaskAllDoneHint');
    }
    return t('tui.mission.subtaskDefaultHint');
  }
  if (session.routeReason?.trim().startsWith('智能规划')) {
    return sanitizeInlineText(session.routeReason.trim());
  }
  return t('tui.mission.policyHint', { policy: formatWorkSessionPolicyCompact(session.policy) });
}

function renderTaskTreeRows(
  roots: readonly SessionTaskTreeNode[],
  bar: string,
  safeWidth: number,
  maxLines: number,
  attachedKey: string | undefined,
  runningSinceByTaskKey: ReadonlyMap<string, number>,
  activeToolByTaskKey: ReadonlyMap<string, string>,
  spinnerTick: number,
): { readonly lines: string[]; readonly totalNodes: number; readonly shownNodes: number } {
  const lines: string[] = [];
  let totalNodes = 0;
  let shownNodes = 0;

  const visit = (nodes: readonly SessionTaskTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      totalNodes += 1;
      const isLast = i === nodes.length - 1;
      const connector = node.depth === 0 ? '' : isLast ? '└─ ' : '├─ ';
      if (lines.length < maxLines) {
        const isAttached = Boolean(node.key && node.key === attachedKey);
        const keyStr = node.key
          ? isAttached
            ? `${palette.emeraldPill(` ${node.key} `)} `
            : `${palette.subtask(`[${node.key}]`)} `
          : '';
        const title =
          node.status === 'done'
            ? palette.muted(node.title)
            : node.status === 'in_progress'
              ? palette.bold(palette.ink(node.title))
              : palette.ink(node.title);
        const deps = node.dependsOn.length > 0 ? palette.subtle(` ←${node.dependsOn.join(',')}`) : '';
        const originTag =
          node.taskKind === 'proposal'
            ? palette.warn(' ?prop')
            : node.origin === 'dynamic'
              ? palette.subtle(' +dyn')
              : '';
        const roleTag = node.roleId ? palette.info(` @${node.roleId}`) : '';
        const bindTag = node.binding ? palette.muted(` (${formatBinding(node.binding)})`) : '';
        const startedMs =
          runningSinceByTaskKey.get(node.id) ??
          (node.key ? runningSinceByTaskKey.get(node.key) : undefined);
        const liveTool =
          activeToolByTaskKey.get(node.id) ??
          (node.key ? activeToolByTaskKey.get(node.key) : undefined);
        const runtime =
          node.status === 'waiting_approval'
            ? palette.bold(palette.stuck(t('tui.mission.waitingApproval')))
            : node.status === 'in_progress' && startedMs
              ? palette.running(
                  ` · ${formatDurationMs(Date.now() - startedMs)}${liveTool ? ` · ${liveTool}` : ''}`,
                )
              : node.status === 'failed' && node.error
                ? palette.err(` · ${formatCompactTaskError(node.error)}`)
                : node.note
                  ? palette.subtle(` — ${node.note}`)
                  : '';
        lines.push(
          fitWidth(
            `${bar}   ${palette.faint(`${prefix}${connector}`)}${styledTaskIcon(node.status, spinnerTick)} ${keyStr}${title}${originTag}${deps}${roleTag}${bindTag}${runtime}`,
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
 * is inside a WorkSession, attached to a Task Worker, or when lightweight tasks exist.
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
      session,
      plan,
      latestCheckpoint,
      isShapeFirstTurn,
      isShapeAwaitingConfirm,
      tasks,
      attachedTaskKey,
      runningSinceByTaskKey,
      activeToolByTaskKey,
      activeDelegations,
      roleSummary,
      taskTree,
      taskScopeLabel,
      expandDetails,
      liveMeta,
      spinnerTick = 0,
    } = this.state;

    const hasTasks = Boolean(taskTree && taskTree.flat.length > 0);
    if (!session && !hasTasks) return [];

    const safeWidth = Math.max(12, width);
    const mode = attachedTaskKey
      ? 'subtask'
      : session?.policy.style === 'sage'
        ? 'sage'
        : session
          ? 'task'
          : 'chat';
    const track = getTrackStyle(mode);
    const hasWaitingTask = tasks.some((item) => item.status === 'waiting_approval');
    const visualState = session
      ? resolveWorkSessionVisualState(session.status, liveMeta, hasWaitingTask)
      : undefined;
    const isSuspectedStuck = visualState === 'suspected_stuck';
    const bar = isSuspectedStuck ? palette.stuck('┃') : track.border('┃');
    const lines: string[] = [];

    if (session && visualState) {
      const shapeCtx = {
        ...(isShapeFirstTurn !== undefined ? { isShapeFirstTurn } : {}),
        ...(isShapeAwaitingConfirm !== undefined ? { isShapeAwaitingConfirm } : {}),
      };
      const rail = renderStageRail(session, plan, shapeCtx);
      const icon = formatWorkSessionStatusIcon(visualState, spinnerTick);
      const styleBadge =
        session.policy.style === 'sage' ? palette.sage('[SG]') : palette.task('[OR]');
      const autoTag = session.autoCreated ? ` ${palette.subtle('auto')}` : '';
      const presetLabel = formatWorkSessionPresetBadge(session.policy, session.status, {
        hasApprovedPlan: plan?.status === 'approved',
        hasPendingDraftPlan: plan?.status === 'draft',
        isShapeAlignmentPending: Boolean(isShapeFirstTurn || isShapeAwaitingConfirm),
      });
      const presetTag = presetLabel ? ` ${palette.info(`[${presetLabel}]`)}` : '';
      const wtLabel = formatWorktreeShortBadge(session.worktree);
      const wtTag = wtLabel ? ` ${palette.subtle(`[${wtLabel}]`)}` : '';
      const stuckTag = isSuspectedStuck
        ? ` ${palette.bold(palette.stuck(t('tui.mission.stuckTag')))}`
        : '';
      const codeStyled = isSuspectedStuck
        ? palette.bold(palette.stuck(session.code))
        : track.accent(session.code);
      const prefix = `${bar} ${icon} ${codeStyled} ${styleBadge}${presetTag}${wtTag}${stuckTag}${autoTag} `;
      const cleanTitle = sanitizeInlineText(session.title);
      const availForTitleWithRail = safeWidth - visibleWidth(prefix) - visibleWidth(rail) - 2;
      const shownTitle =
        availForTitleWithRail >= 12 && visibleWidth(cleanTitle) > availForTitleWithRail
          ? truncateToWidth(cleanTitle, availForTitleWithRail, '…', false)
          : cleanTitle;
      const titleStyled = isSuspectedStuck
        ? palette.bold(palette.stuck(shownTitle))
        : palette.bold(palette.ink(shownTitle));
      lines.push(fitWidth(`${prefix}${titleStyled}  ${rail}`, safeWidth));
    }

    if (taskTree && taskTree.flat.length > 0) {
      const { summary } = taskTree;
      const scopeNote = !session && taskScopeLabel ? ` · ${taskScopeLabel}` : '';
      const taskHeader = `${bar} ${palette.bold(palette.chat(t('tui.mission.todosTitle')))}${palette.subtle(scopeNote)} ${palette.ok(`${summary.done}/${summary.total}`)}${summary.inProgress > 0 ? palette.warn(t('tui.mission.todosActive', { count: summary.inProgress })) : ''}${summary.failed > 0 ? palette.err(t('tui.mission.todosFailed', { count: summary.failed })) : ''}${summary.blocked > 0 ? palette.err(t('tui.mission.todosBlocked', { count: summary.blocked })) : ''} ${palette.subtle(t('tui.mission.todosControls'))}`;
      lines.push(fitWidth(taskHeader, safeWidth));

      const maxRows = expandDetails ? 16 : 6;
      const rendered = renderTaskTreeRows(
        taskTree.roots,
        bar,
        safeWidth,
        maxRows,
        attachedTaskKey,
        runningSinceByTaskKey,
        activeToolByTaskKey,
        spinnerTick,
      );
      lines.push(...rendered.lines);
      if (rendered.totalNodes > rendered.shownNodes) {
        lines.push(
          fitWidth(
            `${bar}   ${palette.subtle(t('tui.mission.moreTodos', { count: rendered.totalNodes - rendered.shownNodes }))}`,
            safeWidth,
          ),
        );
      }
    }

    if (session && roleSummary && roleSummary.length > 0) {
      const rolesText = roleSummary
        .map((r) => `${palette.info(`@${r.roleId}`)}${palette.subtle(`×${r.count}`)}`)
        .join(' ');
      lines.push(fitWidth(`${bar} ${palette.subtle('roles')} ${rolesText}`, safeWidth));
    }

    if (session) {
      if (isSuspectedStuck && liveMeta) {
        const liveDur = formatDurationMs(Date.now() - liveMeta.startedAt);
        const reason = liveMeta.stuckReason
          ? ` · ${sanitizeInlineText(liveMeta.stuckReason)}`
          : liveMeta.livenessNote
            ? ` · ${sanitizeInlineText(liveMeta.livenessNote)}`
            : '';
        const stuckHint = t('tui.mission.stuckHint', { prefix: 'bg', dur: liveDur, reason });
        lines.push(fitWidth(`${bar} ${palette.stuck('→')} ${palette.bold(palette.stuck(stuckHint))}`, safeWidth));
      } else if (activeDelegations && activeDelegations.length > 0 && !attachedTaskKey) {
        const primary = activeDelegations[0]!;
        const modelTag = compactBindingModel(primary.bindingLabel);
        const dur = formatDurationMs(Math.max(0, Date.now() - primary.startedAt));
        const extra =
          activeDelegations.length > 1
            ? palette.subtle(` +${activeDelegations.length - 1}`)
            : '';
        const roleRunText = `${palette.info(`@${primary.roleId}`)}${modelTag ? palette.muted(` (${sanitizeInlineText(modelTag)})`) : ''}${extra} ${palette.running(`· ${dur}`)}`;
        lines.push(fitWidth(`${bar} ${palette.running('→')} ${roleRunText}`, safeWidth));
      } else if (liveMeta && !attachedTaskKey) {
        const liveDur = formatDurationMs(Math.max(0, Date.now() - liveMeta.startedAt));
        const detail = liveMeta.waitingApproval
          ? t('tui.mission.runningWaitingApproval')
          : liveMeta.activeToolName
            ? ` · ${sanitizeInlineText(liveMeta.activeToolName)}`
            : liveMeta.livenessNote
              ? ` · ${sanitizeInlineText(liveMeta.livenessNote)}`
              : '';
        const runningHint = t('tui.mission.runningHint', { prefix: 'bg', dur: liveDur, detail });
        lines.push(fitWidth(`${bar} ${palette.running('→')} ${palette.muted(runningHint)}`, safeWidth));
      } else {
        const hint = nextActionHint(session, plan, tasks, attachedTaskKey, latestCheckpoint, {
          ...(isShapeFirstTurn !== undefined ? { isShapeFirstTurn } : {}),
          ...(isShapeAwaitingConfirm !== undefined ? { isShapeAwaitingConfirm } : {}),
        });
        lines.push(fitWidth(`${bar} ${palette.subtle('→')} ${palette.muted(hint)}`, safeWidth));
      }
    }

    lines.push('');
    return lines;
  }
}

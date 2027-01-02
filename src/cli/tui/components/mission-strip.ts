import {
  isPendingWorkerProposal,
  isTaskWaitingUserApproval,
  resolveTaskNodeDisplayStatus,
} from '../../../domain/session-task-tree.js';
import { formatCompactTaskError } from '../../../domain/tool-error-summary.js';
import { truncateToWidth, visibleWidth, type Component } from '@mariozechner/pi-tui';
import type { SessionTaskTreeSnapshot } from '../../../app/session-task-service.js';
import {
  buildDynamicStageRail,
  buildWorkflowStepRail,
  formatBinding,
  formatTokenUsageCompact,
  formatWorkSessionPolicyCompact,
  formatWorkSessionPresetBadge,
  formatWorktreeShortBadge,
  type SessionCheckpoint,
  type SessionPlan,
  type SessionTask,
  type SessionTaskKind,
  type SessionTaskStatus,
  type SessionTaskTreeNode,
  type TokenUsageStats,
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

export interface MissionReviewFindingsAlert {
  readonly count: number;
  readonly taskLabel?: string;
  readonly reviewVerdict?: string;
  readonly summaries: readonly string[];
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
  readonly reviewFindingsAlert?: MissionReviewFindingsAlert;
  readonly taskTree?: SessionTaskTreeSnapshot;
  readonly taskScopeLabel?: string;
  readonly expandDetails?: boolean;
  readonly liveMeta?: SessionSidebarLiveMeta;
  readonly totalDurationMs?: number;
  readonly isTotalDurationLive?: boolean;
  readonly sessionTokenUsage?: TokenUsageStats;
  readonly taskTokenUsageById?: ReadonlyMap<string, TokenUsageStats>;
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

function styledTaskIcon(
  status: SessionTaskStatus,
  spinnerTick = 0,
  options?: { readonly taskKind?: SessionTaskKind | undefined },
): string {
  return formatSessionTaskStatusIcon(status, spinnerTick, options);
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

export const COMPACT_MAX_TODO_ROWS = 6;

export interface FlattenedTaskTreeEntry {
  readonly index: number;
  readonly node: SessionTaskTreeNode;
  readonly parentIndex: number | undefined;
  readonly depth: number;
  readonly isAttached: boolean;
}

export interface SelectVisibleTaskRowsOptions {
  readonly attachedKey?: string;
  readonly runningSinceByTaskKey?: ReadonlyMap<string, number>;
}

export interface VisibleTaskRowSelection {
  readonly flat: readonly FlattenedTaskTreeEntry[];
  readonly selectedIndices: readonly number[];
  readonly totalNodes: number;
  readonly shownNodes: number;
  readonly hiddenCount: number;
  readonly hiddenBefore: number;
  readonly hiddenMiddle: number;
  readonly hiddenAfter: number;
}

function flattenTaskTree(
  roots: readonly SessionTaskTreeNode[],
  attachedKey?: string,
): FlattenedTaskTreeEntry[] {
  const flat: FlattenedTaskTreeEntry[] = [];
  const visit = (
    nodes: readonly SessionTaskTreeNode[],
    parentIndex: number | undefined,
    depth: number,
  ): void => {
    for (const node of nodes) {
      const index = flat.length;
      const isAttached = Boolean(attachedKey && node.key === attachedKey);
      flat.push({
        index,
        node,
        parentIndex,
        depth,
        isAttached,
      });
      if (node.children.length > 0) {
        visit(node.children, index, depth + 1);
      }
    }
  };
  visit(roots, undefined, 0);
  return flat;
}

function isLiveRunningTask(
  node: SessionTaskTreeNode,
  runningSinceByTaskKey?: ReadonlyMap<string, number>,
): boolean {
  if (!runningSinceByTaskKey || runningSinceByTaskKey.size === 0) return false;
  return (
    runningSinceByTaskKey.has(node.id) ||
    Boolean(node.key && runningSinceByTaskKey.has(node.key))
  );
}

/**
 * Selects up to `maxRows` task-tree indices using priority-aware windowing so active,
 * waiting-approval, attached, failed/blocked, and upcoming pending tasks are never
 * pushed out by completed/skipped history.
 */
export function selectVisibleTaskRowIndices(
  roots: readonly SessionTaskTreeNode[],
  maxRows: number,
  options?: SelectVisibleTaskRowsOptions,
): VisibleTaskRowSelection {
  const attachedKey = options?.attachedKey;
  const runningSinceByTaskKey = options?.runningSinceByTaskKey;
  const flat = flattenTaskTree(roots, attachedKey);
  const totalNodes = flat.length;

  if (totalNodes === 0 || maxRows <= 0) {
    return {
      flat,
      selectedIndices: [],
      totalNodes,
      shownNodes: 0,
      hiddenCount: totalNodes,
      hiddenBefore: 0,
      hiddenMiddle: 0,
      hiddenAfter: totalNodes,
    };
  }

  if (totalNodes <= maxRows) {
    const allIndices = flat.map((entry) => entry.index);
    return {
      flat,
      selectedIndices: allIndices,
      totalNodes,
      shownNodes: totalNodes,
      hiddenCount: 0,
      hiddenBefore: 0,
      hiddenMiddle: 0,
      hiddenAfter: 0,
    };
  }

  const limit = Math.max(0, Math.floor(maxRows));
  const selected = new Set<number>();
  const trySelect = (idx: number): boolean => {
    if (selected.has(idx)) return true;
    if (selected.size >= limit) return false;
    selected.add(idx);
    return true;
  };

  const isActive = (entry: FlattenedTaskTreeEntry): boolean =>
    entry.node.status === 'in_progress' ||
    isLiveRunningTask(entry.node, runningSinceByTaskKey);

  const activeIndices: number[] = [];
  const hasActiveDescendant = new Set<number>();
  for (const entry of flat) {
    if (isActive(entry)) {
      activeIndices.push(entry.index);
      let p = entry.parentIndex;
      while (p !== undefined) {
        hasActiveDescendant.add(p);
        p = flat[p]!.parentIndex;
      }
    }
  }

  const activeLeaves: FlattenedTaskTreeEntry[] = [];
  const activeContainers: FlattenedTaskTreeEntry[] = [];
  for (const idx of activeIndices) {
    const entry = flat[idx]!;
    if (hasActiveDescendant.has(idx)) {
      activeContainers.push(entry);
    } else {
      activeLeaves.push(entry);
    }
  }
  activeContainers.sort((a, b) => b.depth - a.depth || a.index - b.index);

  const allAttentionIndices: number[] = [];
  for (const entry of flat) {
    if (
      entry.isAttached ||
      isTaskWaitingUserApproval(entry.node) ||
      isActive(entry) ||
      entry.node.status === 'failed' ||
      entry.node.status === 'blocked'
    ) {
      allAttentionIndices.push(entry.index);
    }
  }

  const selectedAttentionOrder: number[] = [];
  const selectAttention = (idx: number): void => {
    const had = selected.has(idx);
    if (trySelect(idx) && !had) {
      selectedAttentionOrder.push(idx);
    }
  };

  // (a) Attached task
  for (const entry of flat) {
    if (entry.isAttached) selectAttention(entry.index);
  }

  // (b) Waiting-approval tasks (human approval only; worker proposals belong in pending tier)
  for (const entry of flat) {
    if (isTaskWaitingUserApproval(entry.node)) selectAttention(entry.index);
  }

  // (c) Active (in_progress / live-running) tasks: leaves first, then containers
  for (const entry of activeLeaves) {
    selectAttention(entry.index);
  }
  for (const entry of activeContainers) {
    selectAttention(entry.index);
  }

  // (d) Failed and blocked tasks (failed before downstream blocked)
  for (const entry of flat) {
    if (entry.node.status === 'failed') selectAttention(entry.index);
  }
  for (const entry of flat) {
    if (entry.node.status === 'blocked') selectAttention(entry.index);
  }

  // (e) Immediate parent (1 level up) of each selected active/attention node
  for (const idx of selectedAttentionOrder) {
    if (selected.size >= limit) break;
    const p = flat[idx]!.parentIndex;
    if (p !== undefined) {
      trySelect(p);
    }
  }

  // (f) Reserve up to 2 upcoming pending tasks (or pending worker proposals) after earliest active/attention index (wrap if needed)
  const isPendingOrProposal = (entry: FlattenedTaskTreeEntry): boolean =>
    entry.node.status === 'pending' || isPendingWorkerProposal(entry.node);
  const earliestAttentionIndex =
    allAttentionIndices.length > 0 ? allAttentionIndices[0]! : -1;
  const pendingAfter: number[] = [];
  const pendingBefore: number[] = [];
  for (const entry of flat) {
    if (!isPendingOrProposal(entry) || entry.isAttached || isActive(entry)) continue;
    if (earliestAttentionIndex < 0 || entry.index > earliestAttentionIndex) {
      pendingAfter.push(entry.index);
    } else {
      pendingBefore.push(entry.index);
    }
  }
  const orderedPending = [...pendingAfter, ...pendingBefore];
  const reservedPending: number[] = [];
  for (const idx of orderedPending) {
    if (reservedPending.length >= 2 || selected.size >= limit) break;
    if (!selected.has(idx) && trySelect(idx)) {
      reservedPending.push(idx);
    }
  }

  // (g) Remaining ancestor chains of selected nodes (bottom-up, level-by-level round-robin)
  if (selected.size < limit && selected.size > 0) {
    const ancestorSeeds: number[] = [
      ...selectedAttentionOrder,
      ...reservedPending,
      ...[...selected].filter(
        (idx) => !selectedAttentionOrder.includes(idx) && !reservedPending.includes(idx),
      ),
    ];
    const cursors = ancestorSeeds.map((idx) => flat[idx]!.parentIndex);
    let progressed = true;
    while (progressed && selected.size < limit) {
      progressed = false;
      for (let s = 0; s < cursors.length && selected.size < limit; s += 1) {
        let anc = cursors[s];
        while (anc !== undefined && selected.has(anc)) {
          anc = flat[anc]!.parentIndex;
        }
        if (anc !== undefined) {
          if (trySelect(anc)) {
            progressed = true;
          }
          cursors[s] = flat[anc]!.parentIndex;
        } else {
          cursors[s] = undefined;
        }
      }
    }
  }

  // (h) Remaining pending tasks (after frontier, then earlier; include immediate parent if space allows)
  for (const idx of orderedPending) {
    if (selected.size >= limit) break;
    if (selected.has(idx)) continue;
    trySelect(idx);
    const p = flat[idx]!.parentIndex;
    if (p !== undefined && !selected.has(p) && selected.size < limit) {
      trySelect(p);
    }
  }

  // (i) Remaining terminal tasks closest to the active/pending frontier
  if (selected.size < limit) {
    const earliestPendingIndex = flat.findIndex(
      (entry) => isPendingOrProposal(entry) && !entry.isAttached && !isActive(entry),
    );
    let anchorIndex: number;
    if (earliestAttentionIndex >= 0 && earliestPendingIndex >= 0) {
      anchorIndex = Math.min(earliestAttentionIndex, earliestPendingIndex);
    } else if (earliestAttentionIndex >= 0) {
      anchorIndex = earliestAttentionIndex;
    } else if (earliestPendingIndex >= 0) {
      anchorIndex = earliestPendingIndex;
    } else {
      anchorIndex = totalNodes - 1;
    }

    for (let i = anchorIndex; i >= 0 && selected.size < limit; i -= 1) {
      trySelect(i);
    }
    for (let i = anchorIndex + 1; i < totalNodes && selected.size < limit; i += 1) {
      trySelect(i);
    }
  }

  const selectedIndices = [...selected].sort((a, b) => a - b);
  const shownNodes = selectedIndices.length;
  const hiddenCount = totalNodes - shownNodes;
  let hiddenBefore = 0;
  let hiddenAfter = 0;
  let hiddenMiddle = 0;
  if (shownNodes === 0) {
    hiddenAfter = totalNodes;
  } else {
    const firstShown = selectedIndices[0]!;
    const lastShown = selectedIndices[selectedIndices.length - 1]!;
    hiddenBefore = firstShown;
    hiddenAfter = totalNodes - 1 - lastShown;
    hiddenMiddle = Math.max(0, hiddenCount - hiddenBefore - hiddenAfter);
  }

  return {
    flat,
    selectedIndices,
    totalNodes,
    shownNodes,
    hiddenCount,
    hiddenBefore,
    hiddenMiddle,
    hiddenAfter,
  };
}

interface RenderedTaskTreeRows {
  readonly lines: string[];
  readonly totalNodes: number;
  readonly shownNodes: number;
  readonly hiddenCount: number;
  readonly hiddenBefore: number;
  readonly hiddenMiddle: number;
  readonly hiddenAfter: number;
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
  taskTokenUsageById?: ReadonlyMap<string, TokenUsageStats>,
): RenderedTaskTreeRows {
  const selection = selectVisibleTaskRowIndices(roots, maxLines, {
    ...(attachedKey !== undefined ? { attachedKey } : {}),
    runningSinceByTaskKey,
  });
  const { flat, selectedIndices, totalNodes, shownNodes, hiddenCount, hiddenBefore, hiddenMiddle, hiddenAfter } =
    selection;

  if (shownNodes === 0) {
    return {
      lines: [],
      totalNodes,
      shownNodes,
      hiddenCount,
      hiddenBefore,
      hiddenMiddle,
      hiddenAfter,
    };
  }

  const selectedSet = new Set(selectedIndices);
  const visibleRoots: number[] = [];
  const visibleChildren = new Map<number, number[]>();

  for (const idx of selectedIndices) {
    let anc = flat[idx]!.parentIndex;
    while (anc !== undefined && !selectedSet.has(anc)) {
      anc = flat[anc]!.parentIndex;
    }
    if (anc === undefined) {
      visibleRoots.push(idx);
    } else {
      const list = visibleChildren.get(anc);
      if (list) list.push(idx);
      else visibleChildren.set(anc, [idx]);
    }
  }

  const lines: string[] = [];

  const visitInduced = (indices: readonly number[], inducedDepth: number, prefix: string): void => {
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i]!;
      const entry = flat[idx]!;
      const node = entry.node;
      const isLastVisibleSibling = i === indices.length - 1;
      const connector =
        inducedDepth === 0
          ? entry.depth === 0
            ? ''
            : '↳ '
          : isLastVisibleSibling
            ? '└─ '
            : '├─ ';

      const keyStr = node.key
        ? entry.isAttached
          ? `${palette.emeraldPill(` ${node.key} `)} `
          : `${palette.subtask(`[${node.key}]`)} `
        : '';
      const displayStatus = resolveTaskNodeDisplayStatus(node);
      const title =
        displayStatus === 'done' || displayStatus === 'skipped' || displayStatus === 'cancelled'
          ? palette.muted(node.title)
          : displayStatus === 'in_progress'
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
      const runtime = isPendingWorkerProposal(node)
        ? palette.warn(t('tui.mission.proposalPending'))
        : isTaskWaitingUserApproval(node)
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

      const baseLine = `${bar}   ${palette.faint(`${prefix}${connector}`)}${styledTaskIcon(displayStatus, spinnerTick, { taskKind: node.taskKind })} ${keyStr}${title}${originTag}${deps}${roleTag}${bindTag}${runtime}`;
      const taskTok = taskTokenUsageById?.get(node.id);
      let tokSuffix = '';
      if (taskTok && taskTok.totalTokens > 0) {
        const baseWidth = visibleWidth(baseLine);
        const fullTok = formatTokenUsageCompact(taskTok);
        const fullTag = fullTok ? ` ${palette.subtle('·')} ${palette.subtle(fullTok)}` : '';
        const ultraTok = formatTokenUsageCompact(taskTok, {
          ultraCompact: true,
          includeTotal: false,
        });
        const ultraTag = ultraTok ? ` ${palette.subtle('·')} ${palette.subtle(ultraTok)}` : '';
        if (fullTag && baseWidth + visibleWidth(fullTag) <= safeWidth) {
          tokSuffix = fullTag;
        } else if (ultraTag && baseWidth + visibleWidth(ultraTag) <= safeWidth) {
          tokSuffix = ultraTag;
        }
      }

      lines.push(fitWidth(`${baseLine}${tokSuffix}`, safeWidth));

      const children = visibleChildren.get(idx);
      if (children && children.length > 0) {
        const nextPrefix =
          inducedDepth === 0 ? '  ' : `${prefix}${isLastVisibleSibling ? '   ' : '│  '}`;
        visitInduced(children, inducedDepth + 1, nextPrefix);
      }
    }
  };

  visitInduced(visibleRoots, 0, '');
  return {
    lines,
    totalNodes,
    shownNodes,
    hiddenCount,
    hiddenBefore,
    hiddenMiddle,
    hiddenAfter,
  };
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

  renderWithinHeight(width: number, maxHeight: number): string[] {
    return this.render(width, maxHeight);
  }

  render(width: number, maxHeight?: number): string[] {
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
      reviewFindingsAlert,
      taskTree,
      taskScopeLabel,
      expandDetails,
      liveMeta,
      totalDurationMs,
      isTotalDurationLive,
      sessionTokenUsage,
      taskTokenUsageById,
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
    const hasWaitingTask = tasks.some((item) => isTaskWaitingUserApproval(item));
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
      const styleTitle = (title: string): string =>
        isSuspectedStuck ? palette.bold(palette.stuck(title)) : palette.bold(palette.ink(title));
      const totalDurSuffix =
        totalDurationMs !== undefined && totalDurationMs > 0
          ? (() => {
              const totalDurLabel = t('tui.mission.totalDuration', {
                dur: formatDurationMs(totalDurationMs),
              });
              const isActivelyRunning =
                isTotalDurationLive ??
                (Boolean(liveMeta) || Boolean(activeDelegations && activeDelegations.length > 0));
              const totalDurStyled = isSuspectedStuck
                ? palette.stuck(totalDurLabel)
                : isActivelyRunning
                  ? palette.running(totalDurLabel)
                  : palette.muted(totalDurLabel);
              return ` ${palette.subtle('·')} ${totalDurStyled}`;
            })()
          : '';
      const fullTokSuffix =
        sessionTokenUsage && sessionTokenUsage.totalTokens > 0
          ? (() => {
              const s = formatTokenUsageCompact(sessionTokenUsage, { includeTotal: true });
              return s ? ` ${palette.subtle('·')} ${palette.muted(s)}` : '';
            })()
          : '';
      const ultraTokSuffix =
        sessionTokenUsage && sessionTokenUsage.totalTokens > 0
          ? (() => {
              const s = formatTokenUsageCompact(sessionTokenUsage, { ultraCompact: true });
              return s ? ` ${palette.subtle('·')} ${palette.muted(s)}` : '';
            })()
          : '';
      const rightBase = totalDurSuffix ? `${rail}${totalDurSuffix}` : rail;
      const rightCandidates = [
        ...(fullTokSuffix ? [`${rightBase}${fullTokSuffix}`] : []),
        ...(ultraTokSuffix && ultraTokSuffix !== fullTokSuffix
          ? [`${rightBase}${ultraTokSuffix}`]
          : []),
        rightBase,
      ];
      let headerRendered = false;
      for (const rightCandidate of rightCandidates) {
        const avail = safeWidth - visibleWidth(prefix) - visibleWidth(rightCandidate) - 2;
        if (avail >= 12) {
          const shownTitle =
            visibleWidth(cleanTitle) > avail
              ? truncateToWidth(cleanTitle, avail, '…', false)
              : cleanTitle;
          lines.push(fitWidth(`${prefix}${styleTitle(shownTitle)}  ${rightCandidate}`, safeWidth));
          headerRendered = true;
          break;
        }
      }
      if (!headerRendered) {
        if (totalDurSuffix) {
          const durWithTok = ultraTokSuffix ? `${totalDurSuffix}${ultraTokSuffix}` : '';
          const availWithDurTok = durWithTok
            ? safeWidth - visibleWidth(prefix) - visibleWidth(durWithTok) - 1
            : -1;
          if (durWithTok && availWithDurTok >= 10) {
            const shownTitle =
              visibleWidth(cleanTitle) > availWithDurTok
                ? truncateToWidth(cleanTitle, availWithDurTok, '…', false)
                : cleanTitle;
            lines.push(fitWidth(`${prefix}${styleTitle(shownTitle)}${durWithTok}`, safeWidth));
          } else {
            const availWithDur = safeWidth - visibleWidth(prefix) - visibleWidth(totalDurSuffix) - 1;
            if (availWithDur >= 8) {
              const shownTitle =
                visibleWidth(cleanTitle) > availWithDur
                  ? truncateToWidth(cleanTitle, availWithDur, '…', false)
                  : cleanTitle;
              lines.push(fitWidth(`${prefix}${styleTitle(shownTitle)}${totalDurSuffix}`, safeWidth));
            } else {
              lines.push(fitWidth(`${prefix}${styleTitle(cleanTitle)}  ${rightBase}`, safeWidth));
            }
          }
        } else if (ultraTokSuffix) {
          const availWithTok = safeWidth - visibleWidth(prefix) - visibleWidth(ultraTokSuffix) - 1;
          if (availWithTok >= 10) {
            const shownTitle =
              visibleWidth(cleanTitle) > availWithTok
                ? truncateToWidth(cleanTitle, availWithTok, '…', false)
                : cleanTitle;
            lines.push(fitWidth(`${prefix}${styleTitle(shownTitle)}${ultraTokSuffix}`, safeWidth));
          } else {
            lines.push(fitWidth(`${prefix}${styleTitle(cleanTitle)}  ${rail}`, safeWidth));
          }
        } else {
          lines.push(fitWidth(`${prefix}${styleTitle(cleanTitle)}  ${rail}`, safeWidth));
        }
      }
    }

    if (taskTree && taskTree.flat.length > 0) {
      const { summary } = taskTree;
      const scopeNote = !session && taskScopeLabel ? ` · ${taskScopeLabel}` : '';
      const controlsKey = expandDetails
        ? 'tui.mission.todosControlsExpanded'
        : 'tui.mission.todosControls';
      const taskHeader = `${bar} ${palette.bold(palette.chat(t('tui.mission.todosTitle')))}${palette.subtle(scopeNote)} ${palette.ok(`${summary.done}/${summary.total}`)}${summary.inProgress > 0 ? palette.warn(t('tui.mission.todosActive', { count: summary.inProgress })) : ''}${summary.failed > 0 ? palette.err(t('tui.mission.todosFailed', { count: summary.failed })) : ''}${summary.blocked > 0 ? palette.err(t('tui.mission.todosBlocked', { count: summary.blocked })) : ''}${summary.skipped > 0 ? palette.subtle(t('tui.mission.todosSkipped', { count: summary.skipped })) : ''} ${palette.subtle(t(controlsKey))}`;
      lines.push(fitWidth(taskHeader, safeWidth));

      const hasReviewFindingsBanner = Boolean(session && reviewFindingsAlert);
      const nonTodoChromeRows =
        (session && visualState ? 1 : 0) +
        1 + // todos header
        (session && roleSummary && roleSummary.length > 0 ? 1 : 0) +
        (hasReviewFindingsBanner ? 1 : 0) +
        (session ? 1 : 0) +
        1; // trailing blank line
      const boundedMaxHeight =
        maxHeight !== undefined && Number.isFinite(maxHeight) ? Math.floor(maxHeight) : undefined;
      const totalTreeNodes = taskTree.flat.length;

      let maxTodoRows: number;
      if (expandDetails) {
        if (boundedMaxHeight === undefined) {
          maxTodoRows = Number.POSITIVE_INFINITY;
        } else {
          const availTodoRows = boundedMaxHeight - nonTodoChromeRows;
          maxTodoRows =
            totalTreeNodes <= availTodoRows
              ? totalTreeNodes
              : Math.max(1, availTodoRows - 1);
        }
      } else if (boundedMaxHeight === undefined) {
        // Avoid zero-savings fold when total === cap + 1 (footer would occupy the saved row).
        maxTodoRows =
          totalTreeNodes <= COMPACT_MAX_TODO_ROWS + 1
            ? totalTreeNodes
            : COMPACT_MAX_TODO_ROWS;
      } else {
        const availTodoRows = boundedMaxHeight - nonTodoChromeRows;
        const effectiveCap = Math.min(COMPACT_MAX_TODO_ROWS + 1, availTodoRows);
        maxTodoRows =
          totalTreeNodes <= effectiveCap
            ? totalTreeNodes
            : Math.max(1, Math.min(COMPACT_MAX_TODO_ROWS, availTodoRows - 1));
      }

      const rendered = renderTaskTreeRows(
        taskTree.roots,
        bar,
        safeWidth,
        maxTodoRows,
        attachedTaskKey,
        runningSinceByTaskKey,
        activeToolByTaskKey,
        spinnerTick,
        taskTokenUsageById,
      );
      lines.push(...rendered.lines);
      if (rendered.hiddenCount > 0) {
        const hasFocusedSkip = rendered.hiddenBefore > 0 || rendered.hiddenMiddle > 0;
        const isSingular = rendered.hiddenCount === 1;
        const moreKey = expandDetails
          ? hasFocusedSkip
            ? isSingular
              ? 'tui.mission.moreTodosViewportFocusedOne'
              : 'tui.mission.moreTodosViewportFocused'
            : isSingular
              ? 'tui.mission.moreTodosViewportOne'
              : 'tui.mission.moreTodosViewport'
          : hasFocusedSkip
            ? isSingular
              ? 'tui.mission.moreTodosFocusedOne'
              : 'tui.mission.moreTodosFocused'
            : isSingular
              ? 'tui.mission.moreTodosOne'
              : 'tui.mission.moreTodos';
        lines.push(
          fitWidth(
            `${bar}   ${palette.subtle(t(moreKey, { count: rendered.hiddenCount }))}`,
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

    if (session && reviewFindingsAlert) {
      const verdict = reviewFindingsAlert.reviewVerdict ?? 'FAIL';
      const taskSuffix = reviewFindingsAlert.taskLabel
        ? ` [${sanitizeInlineText(reviewFindingsAlert.taskLabel)}]`
        : '';
      const countText =
        reviewFindingsAlert.count > 0
          ? `${reviewFindingsAlert.count} open P0/P1 finding(s)`
          : 'blocking review findings';
      const firstSummary = reviewFindingsAlert.summaries[0]
        ? ` · ${sanitizeInlineText(reviewFindingsAlert.summaries[0])}`
        : '';
      const moreSuffix =
        reviewFindingsAlert.summaries.length > 1
          ? ` (+${reviewFindingsAlert.summaries.length - 1} more)`
          : '';
      const bannerText = `Review ${verdict}${taskSuffix}: ${countText}${firstSummary}${moreSuffix}`;
      lines.push(
        fitWidth(
          `${bar} ${palette.bold(palette.stuck('▲'))} ${palette.bold(palette.stuck(bannerText))}`,
          safeWidth,
        ),
      );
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

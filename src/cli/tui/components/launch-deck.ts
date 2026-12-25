import type { Component } from '@mariozechner/pi-tui';
import type { WorkspaceSnapshot } from '../../../adapters/workspace/workspace-inspector.js';
import type { DiagnosticsReport } from '../../../app/diagnostics-service.js';
import type { ConversationMode, Domain, Session, Task } from '../../../domain/types.js';
import { formatTaskStatusBadge, resolveTaskVisualState } from '../task-status-icons.js';
import {
  buildEmbeddedBorderLine,
  fitWidth,
  formatRelativeTime,
  formatTokenCount,
  palette,
} from '../theme.js';
import { fitPrioritySegments } from './status-line.js';
import type { TaskSidebarLiveMeta } from './task-sidebar.js';

export interface LaunchDeckData {
  readonly version: string;
  readonly conversationMode?: ConversationMode;
  readonly activeDomain: Domain;
  readonly domains: readonly Domain[];
  readonly activeAgentLabel: string;
  readonly tasks: readonly Task[];
  readonly recentSessions: readonly Session[];
  readonly workspace?: WorkspaceSnapshot;
  readonly diagnostics?: DiagnosticsReport;
  readonly liveByTaskId?: ReadonlyMap<string, TaskSidebarLiveMeta>;
  readonly spinnerTick?: number;
}

/**
 * Original 3-column Mission Deck header card tailored to orc's multi-domain,
 * dual-track (Chat + Structured Task DAG) workflow.
 * Automatically adapts to compact single-column layout below 96 columns.
 */
export class LaunchDeckComponent implements Component {
  private data: LaunchDeckData;
  private snapshotNowMs: number;

  constructor(data: LaunchDeckData) {
    this.data = data;
    this.snapshotNowMs = Date.now();
  }

  update(data: LaunchDeckData): void {
    this.data = data;
    this.snapshotNowMs = Date.now();
  }

  invalidate(): void {
    // Recomputed per width cleanly
  }

  render(width: number): string[] {
    const safeWidth = Math.max(12, width);
    const {
      version,
      conversationMode = 'orchestrator',
      activeDomain,
      domains,
      activeAgentLabel,
      tasks,
      recentSessions,
      workspace,
      diagnostics,
    } = this.data;

    // Domain strip in top border: [● personal]  work  ...
    const domainBadges = domains
      .slice(0, 4)
      .map((d) =>
        d.slug === activeDomain.slug
          ? palette.bold(palette.chat(`[● ${d.slug}]`))
          : palette.subtle(d.slug),
      )
      .join('  ');

    const gitSuffix = workspace?.git
      ? ` ${palette.subtle('(')}${palette.info(workspace.git.branch)}${
          workspace.git.dirtyCount > 0 ? palette.warn(` *${workspace.git.dirtyCount}`) : ''
        }${
          workspace.git.untrackedCount > 0 ? palette.subtle(` ?${workspace.git.untrackedCount}`) : ''
        }${palette.subtle(')')}`
      : '';

    const leftTitle = `${palette.bold(palette.chat('◆ orc'))} ${palette.subtle(`v${version}`)}  ${domainBadges}`;
    const rightTitle = `${palette.muted(workspace?.displayCwd ?? activeDomain.defaultCwd ?? '.')}${gitSuffix}`;

    const lines: string[] = [];
    lines.push(
      buildEmbeddedBorderLine({
        width: safeWidth,
        leftCorner: '╭',
        rightCorner: '╮',
        leftLabel: leftTitle,
        rightLabel: rightTitle,
        borderFn: palette.border,
      }),
    );

    // Prepare 3 logical sections
    const ctxCount = workspace?.contextFiles.length ?? 0;
    const skillCount = workspace?.skills.length ?? 0;
    const tplCount = workspace?.promptTemplates.length ?? 0;
    const ctxTok = workspace ? formatTokenCount(workspace.estimatedContextTokens) : '0';

    const modeBadge =
      conversationMode === 'orchestrator'
        ? palette.amberPill(' ORCHESTRATOR ')
        : palette.activePill(' CHAT ');
    const colWorkspace: string[] = [
      `${palette.bold(palette.chat('WORKSPACE'))}  ${modeBadge}`,
      `${palette.subtle('agent ')}${palette.ink(activeAgentLabel)}`,
      `${palette.subtle('loaded ')}${palette.ok(`${ctxCount} ctx`)} ${palette.subtle('·')} ${palette.ok(`${skillCount} skills`)} ${palette.subtle('·')} ${palette.ok(`${tplCount} prompts`)}`,
      `${palette.subtle('context ')}${palette.muted(`~${ctxTok} init tok`)}`,
    ];

    const openTasks = tasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled').slice(0, 3);
    const colTasks: string[] = [palette.bold(palette.task('ACTIVE TASKS'))];
    if (openTasks.length === 0) {
      colTasks.push(palette.subtle('No active tasks in this domain'));
      colTasks.push(`${palette.muted('$promote')} ${palette.subtle('or')} ${palette.muted('$task new')}`);
      colTasks.push(palette.subtle('to enter 4-section plan + DAG flow'));
    } else {
      for (const task of openTasks) {
        const ver = task.activePlanVersion ? palette.subtle(` v${task.activePlanVersion}`) : '';
        const tierTag = task.tier ? palette.subtle(`[${task.tier[0]!.toUpperCase()}] `) : '';
        const rawVisual = resolveTaskVisualState(task.status, this.data.liveByTaskId?.get(task.id));
        // Never animate spinner frames in LaunchDeck: once scrolled above viewport, per-tick changes
        // trigger pi-tui fullRender(true) (\x1b[2J\x1b[H\x1b[3J) and wipe native scrollback.
        const visual = rawVisual === 'live_running' ? 'running_idle' : rawVisual;
        const badge =
          visual === 'suspected_stuck'
            ? `${palette.bold(palette.stuck('▶'))} ${palette.bold(palette.stuck('stuck?'))}`
            : formatTaskStatusBadge(visual, 0);
        colTasks.push(
          `${palette.bold(palette.task(task.code))} ${tierTag}${badge}${ver} ${palette.ink(task.title)}`,
        );
      }
    }

    const readyAcp = diagnostics?.readyAcpCount ?? 0;
    const readyProv = diagnostics?.readyProviderCount ?? 0;
    const colRecent: string[] = [palette.bold(palette.info('RECENT & ENGINES'))];
    if (recentSessions.length === 0) {
      colRecent.push(palette.subtle('Fresh chat session ready'));
    } else {
      for (const ses of recentSessions.slice(0, 2)) {
        colRecent.push(
          `${palette.chat('·')} ${palette.ink(ses.title)} ${palette.subtle(`(${formatRelativeTime(ses.updatedAt, this.snapshotNowMs)})`)}`,
        );
      }
    }
    colRecent.push(
      `${palette.subtle('engines ')}${readyAcp > 0 ? palette.ok(`acp:${readyAcp}`) : palette.warn('acp:0')} ${palette.subtle('·')} ${readyProv > 0 ? palette.ok(`prov:${readyProv}`) : palette.subtle('prov:0')}`,
    );

    const innerWidth = safeWidth - 4; // '│ ' + content + ' │'
    if (safeWidth >= 96) {
      // 3-column horizontal deck separated by crisp hairlines
      const gap = 3; // ' │ '
      const col1W = Math.floor((innerWidth - gap * 2) * 0.34);
      const col2W = Math.floor((innerWidth - gap * 2) * 0.36);
      const col3W = Math.max(10, innerWidth - gap * 2 - col1W - col2W);
      const rowCount = Math.max(colWorkspace.length, colTasks.length, colRecent.length);

      for (let i = 0; i < rowCount; i += 1) {
        const c1 = fitWidth(colWorkspace[i] ?? '', col1W);
        const c2 = fitWidth(colTasks[i] ?? '', col2W);
        const c3 = fitWidth(colRecent[i] ?? '', col3W);
        lines.push(
          `${palette.border('│')} ${c1} ${palette.border('│')} ${c2} ${palette.border('│')} ${c3} ${palette.border('│')}`,
        );
      }
    } else {
      // Compact stacked layout for narrow terminals
      for (const row of [...colWorkspace.slice(1, 3), ...colTasks.slice(0, 3), colRecent[colRecent.length - 1]!]) {
        lines.push(`${palette.border('│')} ${fitWidth(row, innerWidth)} ${palette.border('│')}`);
      }
    }

    const shortcuts = fitPrioritySegments(
      [
        { id: 'cmd', priority: 0, full: `${palette.muted('$')} ${palette.subtle('cmds')}` },
        { id: 'skill', priority: 1, full: `${palette.muted('/')} ${palette.subtle('skills')}` },
        { id: 'at', priority: 2, full: `${palette.muted('@')} ${palette.subtle('files')}` },
        { id: 'bang', priority: 3, full: `${palette.muted('!')} ${palette.subtle('shell')}` },
        { id: 'sidebar', priority: 4, full: `${palette.muted('Ctrl+T')} ${palette.subtle('tasks')}` },
        { id: 'mode', priority: 5, full: `${palette.muted('Ctrl+K')} ${palette.subtle('mode')}` },
        { id: 'board', priority: 6, full: `${palette.muted('Ctrl+B')} ${palette.subtle('board')}` },
        { id: 'agent', priority: 7, full: `${palette.muted('Ctrl+G')} ${palette.subtle('agent')}` },
        { id: 'model', priority: 8, full: `${palette.muted('Ctrl+L')} ${palette.subtle('model')}` },
        { id: 'preset', priority: 9, full: `${palette.muted('Shift+Tab')} ${palette.subtle('preset')}` },
      ],
      Math.max(8, safeWidth - 6),
      '  ',
    ).text;
    lines.push(
      buildEmbeddedBorderLine({
        width: safeWidth,
        leftCorner: '╰',
        rightCorner: '╯',
        leftLabel: shortcuts,
        borderFn: palette.border,
      }),
    );

    // Startup diagnostics strip right underneath the deck
    if (diagnostics && diagnostics.items.length > 0) {
      const visibleItems = diagnostics.items.slice(0, 4);
      for (const item of visibleItems) {
        const icon =
          item.severity === 'error'
            ? palette.err('✖')
            : item.severity === 'warn'
              ? palette.warn('▲')
              : palette.info('●');
        const headline =
          item.severity === 'error' ? palette.err(item.title) : palette.warn(item.title);
        const hint = item.fixHint ? ` ${palette.subtle('→')} ${palette.muted(item.fixHint)}` : '';
        lines.push(fitWidth(`  ${icon} ${headline}${hint}`, safeWidth));
      }
      if (diagnostics.items.length > visibleItems.length) {
        lines.push(
          fitWidth(
            `  ${palette.subtle(`… +${diagnostics.items.length - visibleItems.length} more — run $doctor for full report`)}`,
            safeWidth,
          ),
        );
      }
    }

    return lines;
  }
}

import type { Component } from '@mariozechner/pi-tui';
import type { WorkspaceSnapshot } from '../../../adapters/workspace/workspace-inspector.js';
import type { DiagnosticsReport } from '../../../app/diagnostics-service.js';
import type {
  Domain,
  MainReasoningEffort,
  SessionStyle,
  WorkSession,
} from '../../../domain/types.js';
import { t } from '../../../i18n/index.js';
import {
  formatWorkSessionStatusBadge,
  resolveWorkSessionVisualState,
} from '../task-status-icons.js';
import {
  buildEmbeddedBorderLine,
  fitWidth,
  formatRelativeTime,
  formatTokenCount,
  palette,
} from '../theme.js';
import { fitPrioritySegments } from './status-line.js';
import type { SessionSidebarLiveMeta } from './task-sidebar.js';

export interface LaunchDeckData {
  readonly version: string;
  readonly defaultSessionStyle?: SessionStyle;
  readonly mainReasoningEffort?: MainReasoningEffort;
  readonly activeDomain: Domain;
  readonly domains: readonly Domain[];
  readonly activeAgentLabel: string;
  readonly sessions: readonly WorkSession[];
  readonly workspace?: WorkspaceSnapshot;
  readonly diagnostics?: DiagnosticsReport;
  readonly liveByWorkSessionId?: ReadonlyMap<string, SessionSidebarLiveMeta>;
  readonly spinnerTick?: number;
}

/**
 * 3-column Mission Deck header card for orc's 3-layer architecture (`Main -> Session -> Task`).
 * Shows single-active Main status, active background WorkSessions, recent sessions & engines.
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
      defaultSessionStyle = 'sage',
      mainReasoningEffort = 'low',
      activeDomain,
      domains,
      activeAgentLabel,
      sessions,
      workspace,
      diagnostics,
    } = this.data;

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

    const ctxCount = workspace?.contextFiles.length ?? 0;
    const skillCount = workspace?.skills.length ?? 0;
    const tplCount = workspace?.promptTemplates.length ?? 0;
    const ctxTok = workspace ? formatTokenCount(workspace.estimatedContextTokens) : '0';

    const styleBadge =
      defaultSessionStyle === 'sage'
        ? palette.sagePill(t('tui.deck.modeSage'))
        : palette.amberPill(t('tui.deck.modeOrchestrator'));
    const mainBadge = palette.activePill(' MAIN ');
    const colWorkspace: string[] = [
      `${mainBadge} ${styleBadge} ${palette.subtle(`think:${mainReasoningEffort}`)}`,
      `${palette.subtle(t('tui.deck.agent'))}${palette.ink(activeAgentLabel)}`,
      `${palette.subtle(t('tui.deck.loaded'))}${palette.ok(t('tui.deck.loadedSummary', { ctx: ctxCount, skills: skillCount, prompts: tplCount }))}`,
      `${palette.subtle(t('tui.deck.context'))}${palette.muted(t('tui.deck.initTok', { tok: ctxTok }))}`,
    ];

    const openSessions = sessions
      .filter((s) => s.status !== 'done' && s.status !== 'cancelled')
      .slice(0, 3);
    const colSessions: string[] = [palette.bold(palette.task(t('tui.deck.activeTasks')))];
    if (openSessions.length === 0) {
      colSessions.push(palette.subtle(t('tui.deck.noActiveTasks')));
      colSessions.push(
        `${palette.muted('$ship / $fix / $bg')} ${palette.subtle(t('tui.deck.or'))} ${palette.muted('$session new')}`,
      );
      colSessions.push(palette.subtle(t('tui.deck.enterPlanDag')));
    } else {
      for (const ws of openSessions) {
        const ver = ws.activePlanVersion ? palette.subtle(` v${ws.activePlanVersion}`) : '';
        const styleTag = palette.subtle(`[${ws.policy.style === 'sage' ? 'SG' : 'OR'}] `);
        const rawVisual = resolveWorkSessionVisualState(
          ws.status,
          this.data.liveByWorkSessionId?.get(ws.id),
        );
        // Never animate spinner frames inside LaunchDeck (scrollback preservation)
        const visual = rawVisual === 'live_running' ? 'active_idle' : rawVisual;
        const badge =
          visual === 'suspected_stuck'
            ? `${palette.bold(palette.stuck('▶'))} ${palette.bold(palette.stuck(t('tui.badge.stuck')))}`
            : formatWorkSessionStatusBadge(visual, 0);
        colSessions.push(
          `${palette.bold(palette.task(ws.code))} ${styleTag}${badge}${ver} ${palette.ink(ws.title)}`,
        );
      }
    }

    const readyAcp = diagnostics?.readyAcpCount ?? 0;
    const readyProv = diagnostics?.readyProviderCount ?? 0;
    const recentClosed = sessions
      .filter((s) => s.status === 'done' || s.status === 'cancelled')
      .slice(0, 2);
    const colRecent: string[] = [palette.bold(palette.info(t('tui.deck.recentAndEngines')))];
    if (recentClosed.length === 0) {
      colRecent.push(palette.subtle(t('tui.deck.freshChatReady')));
    } else {
      for (const ws of recentClosed) {
        colRecent.push(
          `${palette.chat('·')} ${palette.bold(palette.muted(ws.code))} ${palette.ink(ws.title)} ${palette.subtle(`(${formatRelativeTime(ws.updatedAt, this.snapshotNowMs)})`)}`,
        );
      }
    }
    colRecent.push(
      `${palette.subtle(t('tui.deck.engines'))}${readyAcp > 0 ? palette.ok(`acp:${readyAcp}`) : palette.warn('acp:0')} ${palette.subtle('·')} ${readyProv > 0 ? palette.ok(`prov:${readyProv}`) : palette.subtle('prov:0')}`,
    );

    const innerWidth = safeWidth - 4;
    if (safeWidth >= 96) {
      const gap = 3;
      const col1W = Math.floor((innerWidth - gap * 2) * 0.34);
      const col2W = Math.floor((innerWidth - gap * 2) * 0.36);
      const col3W = Math.max(10, innerWidth - gap * 2 - col1W - col2W);
      const rowCount = Math.max(colWorkspace.length, colSessions.length, colRecent.length);

      for (let i = 0; i < rowCount; i += 1) {
        const c1 = fitWidth(colWorkspace[i] ?? '', col1W);
        const c2 = fitWidth(colSessions[i] ?? '', col2W);
        const c3 = fitWidth(colRecent[i] ?? '', col3W);
        lines.push(
          `${palette.border('│')} ${c1} ${palette.border('│')} ${c2} ${palette.border('│')} ${c3} ${palette.border('│')}`,
        );
      }
    } else {
      for (const row of [
        ...colWorkspace.slice(0, 2),
        ...colSessions.slice(0, 3),
        colRecent[colRecent.length - 1]!,
      ]) {
        lines.push(`${palette.border('│')} ${fitWidth(row, innerWidth)} ${palette.border('│')}`);
      }
    }

    const shortcuts = fitPrioritySegments(
      [
        { id: 'cmd', priority: 0, full: `${palette.muted('$')} ${palette.subtle(t('tui.deck.shortcutCmds'))}` },
        { id: 'skill', priority: 1, full: `${palette.muted('/')} ${palette.subtle(t('tui.deck.shortcutSkills'))}` },
        { id: 'at', priority: 2, full: `${palette.muted('@')} ${palette.subtle(t('tui.deck.shortcutFiles'))}` },
        { id: 'offload', priority: 3, full: `${palette.muted('Ctrl+J')} ${palette.subtle('bg')}` },
        { id: 'sidebar', priority: 4, full: `${palette.muted('Ctrl+T')} ${palette.subtle(t('tui.deck.shortcutTasks'))}` },
        { id: 'style', priority: 5, full: `${palette.muted('Ctrl+K')} ${palette.subtle(t('tui.deck.shortcutMode'))}` },
        { id: 'board', priority: 6, full: `${palette.muted('Ctrl+B')} ${palette.subtle(t('tui.deck.shortcutBoard'))}` },
        { id: 'agent', priority: 7, full: `${palette.muted('Ctrl+G')} ${palette.subtle(t('tui.deck.shortcutAgent'))}` },
        { id: 'model', priority: 8, full: `${palette.muted('Ctrl+L')} ${palette.subtle(t('tui.deck.shortcutModel'))}` },
        { id: 'preset', priority: 9, full: `${palette.muted('Shift+Tab')} ${palette.subtle(t('tui.deck.shortcutPreset'))}` },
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
            `  ${palette.subtle(t('tui.deck.diagMore', { count: diagnostics.items.length - visibleItems.length }))}`,
            safeWidth,
          ),
        );
      }
    }

    return lines;
  }
}

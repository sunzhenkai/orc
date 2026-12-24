import { isKeyRepeat, matchesKey, type Component } from '@mariozechner/pi-tui';
import type { TodoTreeSnapshot } from '../../../app/todo-service.js';
import type {
  BoardTab,
  Task,
  TaskCheckpoint,
  TaskTier,
  TodoStatus,
  TodoTreeNode,
  WorkerEntry,
} from '../../../domain/types.js';
import type { HeightAwareOverlay } from '../layout-safety.js';
import {
  formatTaskStatusBadge,
  formatWorkerStatusBadge,
  resolveTaskVisualState,
} from '../task-status-icons.js';
import {
  fitWidth,
  formatDurationMs,
  formatRelativeTime,
  palette,
  renderPanel,
  sanitizeInlineText,
} from '../theme.js';
import type { TaskSidebarLiveMeta } from './task-sidebar.js';

export interface BoardTaskRow {
  readonly task: Task;
  readonly completedSubtasks: number;
  readonly totalSubtasks: number;
  readonly latestCheckpoint?: TaskCheckpoint;
  readonly hasWaitingApprovalSubtask?: boolean;
  readonly isActive: boolean;
}

export interface BoardTodoScopeItem {
  readonly id: string;
  readonly label: string;
  readonly snapshot: TodoTreeSnapshot;
}

export interface BoardData {
  readonly domainSlug: string;
  readonly tasks: readonly BoardTaskRow[];
  readonly todoScopes: readonly BoardTodoScopeItem[];
  readonly workers: readonly WorkerEntry[];
  readonly runningSinceBySubtaskKey: ReadonlyMap<string, number>;
  readonly activeToolBySubtaskKey: ReadonlyMap<string, string>;
  readonly liveByTaskId?: ReadonlyMap<string, TaskSidebarLiveMeta>;
  readonly spinnerTick?: number;
}

export type BoardAction =
  | { readonly type: 'close' }
  | { readonly type: 'tab_changed'; readonly tab: BoardTab }
  | { readonly type: 'select_task'; readonly taskCode: string }
  | { readonly type: 'resume_task'; readonly taskCode: string }
  | { readonly type: 'pause_task'; readonly taskCode: string }
  | { readonly type: 'abort_task'; readonly taskCode: string }
  | { readonly type: 'view_plan'; readonly taskCode: string }
  | { readonly type: 'reassign_worker'; readonly taskCode: string; readonly subtaskKey: string }
  | { readonly type: 'attach_worker'; readonly taskCode: string; readonly subtaskKey: string }
  | { readonly type: 'retry_worker'; readonly taskCode: string; readonly subtaskKey: string }
  | { readonly type: 'inspect_delegation'; readonly delegationId: string }
  | { readonly type: 'cancel_delegation'; readonly delegationId: string };

interface FlattenedTodoRow {
  readonly node: TodoTreeNode;
  readonly prefix: string;
  readonly connector: string;
  readonly isCollapsed: boolean;
}

const BOARD_TABS: readonly { readonly id: BoardTab; readonly key: string; readonly label: string }[] = [
  { id: 'tasks', key: '1', label: '1.Tasks' },
  { id: 'todos', key: '2', label: '2.Todos' },
  { id: 'workers', key: '3', label: '3.Workers' },
];

function taskTierBadge(tier?: TaskTier): string {
  switch (tier) {
    case 'simple':
      return palette.ok('[S]');
    case 'complex':
      return palette.task('[C]');
    case 'medium':
      return palette.info('[M]');
    default:
      return '';
  }
}

function todoIconStyled(status: TodoStatus): string {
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

function flattenTodoTree(
  roots: readonly TodoTreeNode[],
  collapsedIds: ReadonlySet<string>,
): FlattenedTodoRow[] {
  const rows: FlattenedTodoRow[] = [];
  const visit = (nodes: readonly TodoTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const connector = node.depth === 0 ? '' : isLast ? '└─ ' : '├─ ';
      const isCollapsed = collapsedIds.has(node.id);
      rows.push({ node, prefix, connector, isCollapsed });
      if (node.children.length > 0 && !isCollapsed) {
        const nextPrefix = node.depth === 0 ? '  ' : `${prefix}${isLast ? '   ' : '│  '}`;
        visit(node.children, nextPrefix);
      }
    }
  };
  visit(roots, '');
  return rows;
}

/**
 * Interactive 3-tab Mission Board overlay (`Ctrl+B` or `$switch` -> Board):
 * - Tab 1: Tasks (lifecycle stage, subtask progress, checkpoint next action, resume/pause/plan)
 * - Tab 2: Todos (multi-level hierarchical step tree maintained by the `todos` Agent plugin)
 * - Tab 3: Workers (Task/Subtask ↔ Agent+Model binding & runtime status, reassign/attach/retry)
 */
export class BoardOverlayComponent implements Component, HeightAwareOverlay {
  private activeTab: BoardTab;
  private selectedByTab: Record<BoardTab, number> = { tasks: 0, todos: 0, workers: 0 };
  private todoScopeIdx = 0;
  private readonly collapsedTodoIds = new Set<string>();
  private data: BoardData;
  private maxHeightProvider: (() => number) | undefined;
  private confirmAbortTaskCode: string | undefined;

  constructor(
    initialTab: BoardTab,
    initialData: BoardData,
    private readonly onAction: (action: BoardAction) => void,
    private readonly onChange: () => void,
  ) {
    this.activeTab = initialTab;
    this.data = initialData;
  }

  setMaxHeightProvider(getMaxHeight: () => number): void {
    this.maxHeightProvider = getMaxHeight;
  }

  getActiveTab(): BoardTab {
    return this.activeTab;
  }

  updateData(next: BoardData): void {
    this.data = next;
    if (
      this.confirmAbortTaskCode &&
      !this.data.tasks.some((r) => r.task.code === this.confirmAbortTaskCode)
    ) {
      this.confirmAbortTaskCode = undefined;
    }
    if (this.todoScopeIdx >= this.data.todoScopes.length) {
      this.todoScopeIdx = Math.max(0, this.data.todoScopes.length - 1);
    }
    this.clampSelection();
  }

  invalidate(): void {
    // Re-rendered dynamically
  }

  private activeTodoRows(): FlattenedTodoRow[] {
    const scope = this.data.todoScopes[this.todoScopeIdx];
    if (!scope) return [];
    return flattenTodoTree(scope.snapshot.roots, this.collapsedTodoIds);
  }

  private currentRowCount(): number {
    if (this.activeTab === 'tasks') return this.data.tasks.length;
    if (this.activeTab === 'todos') return this.activeTodoRows().length;
    return this.data.workers.length;
  }

  private clampSelection(): void {
    const count = this.currentRowCount();
    if (count === 0) {
      this.selectedByTab[this.activeTab] = 0;
      return;
    }
    const cur = this.selectedByTab[this.activeTab];
    if (cur >= count) this.selectedByTab[this.activeTab] = count - 1;
    if (cur < 0) this.selectedByTab[this.activeTab] = 0;
  }

  private switchTab(tab: BoardTab): void {
    if (this.activeTab === tab) return;
    this.confirmAbortTaskCode = undefined;
    this.activeTab = tab;
    this.clampSelection();
    this.onAction({ type: 'tab_changed', tab });
    this.onChange();
  }

  handleInput(data: string): void {
    if (this.activeTab === 'tasks' && this.confirmAbortTaskCode) {
      const pendingCode = this.confirmAbortTaskCode;
      if (
        data === 'y' ||
        data === 'Y' ||
        data === 'x' ||
        data === 'X' ||
        data === 'd' ||
        data === 'D' ||
        matchesKey(data, 'enter')
      ) {
        this.confirmAbortTaskCode = undefined;
        this.onAction({ type: 'abort_task', taskCode: pendingCode });
        return;
      }
      if (matchesKey(data, 'escape') || data === 'n' || data === 'N') {
        this.confirmAbortTaskCode = undefined;
        this.onChange();
        return;
      }
      this.confirmAbortTaskCode = undefined;
    }

    if (matchesKey(data, 'escape') || data === 'q' || matchesKey(data, 'ctrl+b')) {
      if (isKeyRepeat(data)) return;
      this.onAction({ type: 'close' });
      return;
    }

    if (data === '1') {
      this.switchTab('tasks');
      return;
    }
    if (data === '2') {
      this.switchTab('todos');
      return;
    }
    if (data === '3') {
      this.switchTab('workers');
      return;
    }
    if (matchesKey(data, 'left') || data === 'h') {
      const idx = BOARD_TABS.findIndex((t) => t.id === this.activeTab);
      const prev = BOARD_TABS[(idx - 1 + BOARD_TABS.length) % BOARD_TABS.length]!;
      this.switchTab(prev.id);
      return;
    }
    if (matchesKey(data, 'right') || data === 'l' || matchesKey(data, 'tab')) {
      const idx = BOARD_TABS.findIndex((t) => t.id === this.activeTab);
      const next = BOARD_TABS[(idx + 1) % BOARD_TABS.length]!;
      this.switchTab(next.id);
      return;
    }

    const count = this.currentRowCount();
    if (matchesKey(data, 'up') || data === 'k') {
      if (count > 0) {
        this.selectedByTab[this.activeTab] = (this.selectedByTab[this.activeTab] - 1 + count) % count;
        this.onChange();
      }
      return;
    }
    if (matchesKey(data, 'down') || data === 'j') {
      if (count > 0) {
        this.selectedByTab[this.activeTab] = (this.selectedByTab[this.activeTab] + 1) % count;
        this.onChange();
      }
      return;
    }

    // Tab-specific actions
    if (this.activeTab === 'tasks') {
      const row = this.data.tasks[this.selectedByTab.tasks];
      if (!row) return;
      if (matchesKey(data, 'enter')) {
        this.onAction({ type: 'select_task', taskCode: row.task.code });
        return;
      }
      if (data === 'r' || data === 'R') {
        this.onAction({ type: 'resume_task', taskCode: row.task.code });
        return;
      }
      if (data === 'p' || data === 'P') {
        this.onAction({ type: 'pause_task', taskCode: row.task.code });
        return;
      }
      if (
        data === 'x' ||
        data === 'X' ||
        data === 'd' ||
        data === 'D' ||
        data === '\x1b[3~' ||
        matchesKey(data, 'backspace')
      ) {
        this.confirmAbortTaskCode = row.task.code;
        this.onChange();
        return;
      }
      if (data === 'v' || data === 'V') {
        this.onAction({ type: 'view_plan', taskCode: row.task.code });
        return;
      }
      return;
    }

    if (this.activeTab === 'todos') {
      if (data === '[' && this.data.todoScopes.length > 1) {
        this.todoScopeIdx =
          (this.todoScopeIdx - 1 + this.data.todoScopes.length) % this.data.todoScopes.length;
        this.selectedByTab.todos = 0;
        this.onChange();
        return;
      }
      if (data === ']' && this.data.todoScopes.length > 1) {
        this.todoScopeIdx = (this.todoScopeIdx + 1) % this.data.todoScopes.length;
        this.selectedByTab.todos = 0;
        this.onChange();
        return;
      }
      if (matchesKey(data, 'enter') || data === ' ') {
        const rows = this.activeTodoRows();
        const picked = rows[this.selectedByTab.todos];
        if (picked && picked.node.children.length > 0) {
          if (this.collapsedTodoIds.has(picked.node.id)) {
            this.collapsedTodoIds.delete(picked.node.id);
          } else {
            this.collapsedTodoIds.add(picked.node.id);
          }
          this.clampSelection();
          this.onChange();
        }
        return;
      }
      return;
    }

    if (this.activeTab === 'workers') {
      const worker = this.data.workers[this.selectedByTab.workers];
      if (!worker) return;
      if (worker.role === 'delegation' && worker.delegationId) {
        if (matchesKey(data, 'enter')) {
          this.onAction({ type: 'inspect_delegation', delegationId: worker.delegationId });
          return;
        }
        if ((data === 'c' || data === 'C') && worker.status === 'running') {
          this.onAction({ type: 'cancel_delegation', delegationId: worker.delegationId });
        }
        return;
      }
      if (worker.role !== 'subtask' || !worker.subtaskKey) return;
      if (matchesKey(data, 'enter')) {
        this.onAction({
          type: 'reassign_worker',
          taskCode: worker.taskCode,
          subtaskKey: worker.subtaskKey,
        });
        return;
      }
      if (data === 'a' || data === 'A') {
        this.onAction({
          type: 'attach_worker',
          taskCode: worker.taskCode,
          subtaskKey: worker.subtaskKey,
        });
        return;
      }
      if (data === 'r' || data === 'R') {
        this.onAction({
          type: 'retry_worker',
          taskCode: worker.taskCode,
          subtaskKey: worker.subtaskKey,
        });
      }
    }
  }

  private renderTabBody(
    innerWidth: number,
    maxBodyLines: number,
  ): { readonly lines: string[]; readonly footer: string } {
    const out: string[] = [];

    if (this.activeTab === 'tasks') {
      if (this.data.tasks.length === 0) {
        out.push(palette.subtle('  No tasks in this domain yet.'));
        out.push(
          palette.muted('  Switch to Orchestrator mode (Ctrl+K) and describe your goal naturally.'),
        );
      } else {
        const needsCounter = this.data.tasks.length > maxBodyLines;
        const maxVisible = Math.max(1, needsCounter ? maxBodyLines - 1 : maxBodyLines);
        const sel = this.selectedByTab.tasks;
        const start = Math.max(
          0,
          Math.min(sel - Math.floor(maxVisible / 2), this.data.tasks.length - maxVisible),
        );
        const visible = this.data.tasks.slice(start, start + maxVisible);
        for (let i = 0; i < visible.length; i += 1) {
          const row = visible[i]!;
          const absIdx = start + i;
          const active = absIdx === sel;
          const pointer = active ? palette.task('▸ ') : '  ';
          const code = palette.bold(palette.task(row.task.code));
          const tierStr = taskTierBadge(row.task.tier);
          const tierTag = tierStr ? ` ${tierStr}` : '';
          const autoTag = row.task.autoCreated ? palette.subtle('*') : '';
          const activeTag = row.isActive ? ` ${palette.amberPill(' ACTIVE ')}` : '';
          const planTag = row.task.activePlanVersion ? palette.subtle(` v${row.task.activePlanVersion}`) : '';
          const subTag =
            row.totalSubtasks > 0
              ? palette.info(` [${row.completedSubtasks}/${row.totalSubtasks}]`)
              : '';
          const chkTag = row.latestCheckpoint
            ? palette.subtle(` · chk:${sanitizeInlineText(row.latestCheckpoint.stage)}`)
            : '';
          const nextTag = row.latestCheckpoint?.nextAction
            ? palette.muted(` → ${sanitizeInlineText(row.latestCheckpoint.nextAction)}`)
            : '';
          const visual = resolveTaskVisualState(
            row.task.status,
            this.data.liveByTaskId?.get(row.task.id),
            Boolean(row.hasWaitingApprovalSubtask),
          );
          const line = `${pointer}${code}${autoTag}${tierTag} ${formatTaskStatusBadge(visual, this.data.spinnerTick ?? 0)}${activeTag}${planTag}${subTag} ${palette.ink(sanitizeInlineText(row.task.title))}${chkTag}${nextTag}`;
          out.push(active ? palette.selectedRow(fitWidth(line, innerWidth)) : fitWidth(line, innerWidth));
        }
        if (this.data.tasks.length > maxVisible) {
          out.push(fitWidth(palette.subtle(`  (${sel + 1}/${this.data.tasks.length})`), innerWidth));
        }
      }
      const abortFooter = this.confirmAbortTaskCode
        ? `${palette.err(`Delete ${this.confirmAbortTaskCode}?`)}  ${palette.bold(palette.err('Y/X/Enter'))} ${palette.ink('confirm')}  ${palette.muted('Esc/N')} ${palette.subtle('cancel')}`
        : `${palette.muted('Enter')} ${palette.ok('use')}  ${palette.muted('R')} ${palette.ok('resume')}  ${palette.muted('P')} ${palette.subtle('pause')}  ${palette.muted('X')} ${palette.err('rm')}  ${palette.muted('V')} ${palette.subtle('plan')}  ${palette.muted('1-3/←→')} ${palette.subtle('tab')}  ${palette.muted('Esc')} ${palette.subtle('close')}`;
      return {
        lines: out,
        footer: abortFooter,
      };
    }

    if (this.activeTab === 'todos') {
      const scope = this.data.todoScopes[this.todoScopeIdx];
      if (!scope) {
        out.push(palette.subtle('  No active todo scope.'));
      } else {
        const { summary } = scope.snapshot;
        const scopeCounter =
          this.data.todoScopes.length > 1
            ? palette.subtle(` (${this.todoScopeIdx + 1}/${this.data.todoScopes.length}, [ ] switch)`)
            : '';
        out.push(
          fitWidth(
            `${palette.bold(palette.chat('Scope:'))} ${palette.ink(sanitizeInlineText(scope.label))}  ${palette.ok(`${summary.completed}/${summary.total} done`)}${summary.inProgress > 0 ? palette.warn(` · ${summary.inProgress} active`) : ''}${summary.blocked > 0 ? palette.err(` · ${summary.blocked} blocked`) : ''}${scopeCounter}`,
            innerWidth,
          ),
        );
        out.push(palette.border('─'.repeat(innerWidth)));

        const rows = this.activeTodoRows();
        if (rows.length === 0) {
          out.push(palette.subtle('  No multi-level todo steps recorded for this scope yet.'));
          out.push(
            palette.muted('  Agents populate hierarchical steps automatically via the `todos` plugin.'),
          );
        } else {
          const todoBudget = Math.max(1, maxBodyLines - 2);
          const needsCounter = rows.length > todoBudget;
          const maxVisible = Math.max(1, needsCounter ? todoBudget - 1 : todoBudget);
          const sel = this.selectedByTab.todos;
          const start = Math.max(
            0,
            Math.min(sel - Math.floor(maxVisible / 2), rows.length - maxVisible),
          );
          const visible = rows.slice(start, start + maxVisible);
          for (let i = 0; i < visible.length; i += 1) {
            const row = visible[i]!;
            const absIdx = start + i;
            const active = absIdx === sel;
            const pointer = active ? palette.chat('▸ ') : '  ';
            const foldMark =
              row.node.children.length > 0
                ? row.isCollapsed
                  ? palette.warn(`[+${row.node.children.length}] `)
                  : palette.subtle('▾ ')
                : '';
            const owner = row.node.ownerSubtaskKey
              ? ` ${palette.emeraldPill(` ${row.node.ownerSubtaskKey} `)}`
              : '';
            const note = row.node.note ? palette.subtle(` — ${sanitizeInlineText(row.node.note)}`) : '';
            const cleanTitle = sanitizeInlineText(row.node.title);
            const titleStyled =
              row.node.status === 'completed'
                ? palette.muted(cleanTitle)
                : active
                  ? palette.bold(palette.ink(cleanTitle))
                  : palette.ink(cleanTitle);
            const line = `${pointer}${palette.faint(`${row.prefix}${row.connector}`)}${todoIconStyled(row.node.status)} ${foldMark}${titleStyled}${owner}${note}`;
            out.push(active ? palette.selectedRow(fitWidth(line, innerWidth)) : fitWidth(line, innerWidth));
          }
          if (rows.length > maxVisible) {
            out.push(fitWidth(palette.subtle(`  (${sel + 1}/${rows.length})`), innerWidth));
          }
        }
      }
      return {
        lines: out,
        footer: `${palette.muted('Enter/Space')} ${palette.subtle('fold/unfold')}  ${palette.muted('[ ]')} ${palette.subtle('scope')}  ${palette.muted('1-3/←→')} ${palette.subtle('tab')}  ${palette.muted('Esc')} ${palette.subtle('close')}`,
      };
    }

    // Workers tab: Task/Subtask ↔ Agent+Model bindings & live state
    if (this.data.workers.length === 0) {
      out.push(palette.subtle('  No Task/Subtask Workers bound in this domain yet.'));
      out.push(
        palette.muted('  Use Orchestrator mode to create a task and assign heterogeneous agents to subtasks.'),
      );
    } else {
      const needsCounter = this.data.workers.length > maxBodyLines;
      const maxVisible = Math.max(1, needsCounter ? maxBodyLines - 1 : maxBodyLines);
      const sel = this.selectedByTab.workers;
      const start = Math.max(
        0,
        Math.min(sel - Math.floor(maxVisible / 2), this.data.workers.length - maxVisible),
      );
      const visible = this.data.workers.slice(start, start + maxVisible);
      for (let i = 0; i < visible.length; i += 1) {
        const w = visible[i]!;
        const absIdx = start + i;
        const active = absIdx === sel;
        const pointer = active ? palette.subtask('▸ ') : '  ';
        const idTag =
          w.role === 'delegation'
            ? palette.roleToken(`@${w.specialistRole ?? 'role'}`) +
              (w.delegationMode ? palette.subtle(`[${w.delegationMode === 'background' ? 'bg' : w.delegationMode}]`) : '')
            : w.role === 'subtask'
              ? palette.bold(palette.subtask(w.id))
              : palette.bold(palette.task(w.id));
        const agentTag = palette.info(sanitizeInlineText(w.effectiveAgentLabel));
        const depsTag = w.dependsOn.length > 0 ? palette.subtle(` ←${w.dependsOn.join(',')}`) : '';
        const startedMs = w.subtaskKey ? this.data.runningSinceBySubtaskKey.get(w.subtaskKey) : undefined;
        const liveTool = w.subtaskKey ? this.data.activeToolBySubtaskKey.get(w.subtaskKey) : undefined;
        const runtime =
          w.status === 'running' && startedMs
            ? palette.running(` · ${formatDurationMs(Date.now() - startedMs)}${liveTool ? ` · ${sanitizeInlineText(liveTool)}` : ''}`)
            : w.error
              ? palette.err(` · ${sanitizeInlineText(w.error).slice(0, 36)}`)
              : w.lastRun?.startedAt
                ? palette.subtle(` · ${formatRelativeTime(w.lastRun.startedAt)}`)
                : '';
        const label = sanitizeInlineText(w.subtaskTitle ?? w.taskTitle);
        const line = `${pointer}${idTag} ${formatWorkerStatusBadge(w.status, this.data.spinnerTick ?? 0)}  ${agentTag}${depsTag}  ${palette.ink(label)}${runtime}`;
        out.push(active ? palette.selectedRow(fitWidth(line, innerWidth)) : fitWidth(line, innerWidth));
      }
      if (this.data.workers.length > maxVisible) {
        out.push(fitWidth(palette.subtle(`  (${sel + 1}/${this.data.workers.length})`), innerWidth));
      }
    }

    return {
      lines: out,
      footer: `${palette.muted('Enter')} ${palette.info('reassign/inspect')}  ${palette.muted('A')} ${palette.subtask('attach')}  ${palette.muted('R')} ${palette.warn('retry')}  ${palette.muted('C')} ${palette.err('cancel bg')}  ${palette.muted('1-3/←→')} ${palette.subtle('tab')}  ${palette.muted('Esc')} ${palette.subtle('close')}`,
    };
  }

  render(width: number): string[] {
    const safeWidth = Math.max(12, width);
    const padX = safeWidth >= 20 ? 1 : 0;
    const innerWidth = Math.max(4, safeWidth - 2 - padX * 2);
    const maxTotalHeight = this.maxHeightProvider ? Math.max(7, Math.floor(this.maxHeightProvider())) : 20;
    // Overhead: top/bottom border (2) + tabBar (1) + divider (1) = 4
    const maxBodyLines = Math.max(3, Math.min(15, maxTotalHeight - 4));

    const tabBar = BOARD_TABS.map((t) => {
      const count =
        t.id === 'tasks'
          ? this.data.tasks.length
          : t.id === 'todos'
            ? (this.data.todoScopes[this.todoScopeIdx]?.snapshot.summary.total ?? 0)
            : this.data.workers.length;
      const text = ` ${t.label} (${count}) `;
      if (t.id === this.activeTab) {
        return t.id === 'tasks'
          ? palette.amberPill(text)
          : t.id === 'todos'
            ? palette.activePill(text)
            : palette.emeraldPill(text);
      }
      return palette.subtle(text);
    }).join(' ');

    const body = this.renderTabBody(innerWidth, maxBodyLines);
    const panelLines: string[] = [
      fitWidth(tabBar, innerWidth),
      palette.border('─'.repeat(innerWidth)),
      ...body.lines.slice(0, maxBodyLines),
    ];

    const borderFn =
      this.activeTab === 'tasks'
        ? palette.task
        : this.activeTab === 'todos'
          ? palette.chat
          : palette.subtask;

    return renderPanel({
      width: safeWidth,
      lines: panelLines,
      leftTitle: `${palette.bold(borderFn('◆ Mission Board'))} ${palette.subtle(`· ${this.data.domainSlug}`)}`,
      rightTitle: palette.subtle('Ctrl+B'),
      leftFooter: body.footer,
      borderFn,
      paddingX: padX,
      opaqueBg: true,
    });
  }
}

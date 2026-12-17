import {
  ProcessTerminal,
  Spacer,
  TUI,
  matchesKey,
  type OverlayHandle,
  type Terminal,
} from '@mariozechner/pi-tui';
import type { HarnessEvent, HarnessSlashCommand, PermissionRequest } from 'harnix';
import type { InteractivePermissionPrompt } from '../../adapters/harnix/bridge.js';
import type { WorkspaceSnapshot } from '../../adapters/workspace/workspace-inspector.js';
import type { DiagnosticsReport } from '../../app/diagnostics-service.js';
import type { OrcApp } from '../../app/orc-app.js';
import {
  formatBinding,
  parseBindingSpec,
  type AgentBinding,
  type Domain,
  type PermissionMode,
  type ReasoningEffort,
  type Session,
  type Subtask,
  type Task,
} from '../../domain/types.js';
import { OrcAutocompleteProvider, ORC_SLASH_COMMANDS } from './commands.js';
import { ApprovalCardComponent } from './components/approval-card.js';
import { ComposerDockComponent } from './components/composer-dock.js';
import { LaunchDeckComponent } from './components/launch-deck.js';
import { MessageFeedComponent, type AssistantFeedItem } from './components/message-feed.js';
import { MissionStripComponent } from './components/mission-strip.js';
import { FuzzyPickerModal, type PickerItem } from './components/pickers.js';
import { PlanViewerComponent } from './components/plan-viewer.js';
import { formatRelativeTime, palette, type TrackMode } from './theme.js';

export interface TuiOptions {
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly taskRef?: string;
  readonly subtaskKey?: string;
  readonly binding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly cwd?: string;
  readonly showThinking?: boolean;
  readonly terminal?: Terminal;
}

const EFFORT_CYCLE: readonly ReasoningEffort[] = ['off', 'low', 'medium', 'high'];
const PERM_CYCLE: readonly PermissionMode[] = ['readonly', 'ask', 'auto'];

export class OrcTuiController {
  readonly tui: TUI;
  readonly launchDeck: LaunchDeckComponent;
  readonly feed: MessageFeedComponent;
  readonly missionStrip: MissionStripComponent;
  readonly composer: ComposerDockComponent;

  private readonly app: OrcApp;
  private readonly options: TuiOptions;
  private readonly autocomplete: OrcAutocompleteProvider;

  private domain: Domain;
  private activeTask: Task | undefined;
  private attachedSubtask: Subtask | undefined;
  private chatSession: Session;
  private bindingOverride: AgentBinding | undefined;
  private permissionMode: PermissionMode;
  private reasoningEffort: ReasoningEffort;
  private injectWorkspaceContext: boolean;
  private expandDetails: boolean;

  private workspaceSnapshot: WorkspaceSnapshot | undefined;
  private diagnosticsReport: DiagnosticsReport | undefined;
  private acpCommands: readonly HarnessSlashCommand[] = [];
  private pendingShellContext: string | undefined;

  private activeAbort: AbortController | undefined;
  private busy = false;
  private busyLabel = '';
  private busyStartedAt: number | undefined;
  private lastDurationMs: number | undefined;
  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  private lastCtrlCAt = 0;

  private readonly runningSinceBySubtaskKey = new Map<string, number>();
  private readonly activeToolBySubtaskKey = new Map<string, string>();
  private activeOverlay: OverlayHandle | undefined;
  private exitResolve: (() => void) | undefined;
  private closed = false;

  constructor(app: OrcApp, options: TuiOptions = {}) {
    this.app = app;
    this.options = options;

    const prefs = app.getUiPreferences();
    this.permissionMode = options.permissionMode ?? prefs.permissionMode;
    this.reasoningEffort = prefs.reasoningEffort;
    this.injectWorkspaceContext = prefs.injectWorkspaceContext;
    this.expandDetails = options.showThinking ? true : prefs.expandDetails;

    this.domain = app.domains.resolve(options.domainSlug);
    this.activeTask = options.taskRef ? app.planner.getTask(options.taskRef) : undefined;
    if (this.activeTask) {
      const taskDomain = app.store.getDomainById(this.activeTask.domainId);
      if (taskDomain) this.domain = taskDomain;
    }

    this.attachedSubtask =
      this.activeTask && options.subtaskKey
        ? app.store.getSubtaskByKey(this.activeTask.id, options.subtaskKey)
        : undefined;

    this.chatSession = options.sessionId
      ? app.chat.getSession(options.sessionId)
      : app.chat.getOrCreateLatestChatSession(this.domain, options.cwd);
    this.bindingOverride = options.binding;

    const terminal = options.terminal ?? new ProcessTerminal();
    this.tui = new TUI(terminal, true);

    this.launchDeck = new LaunchDeckComponent(this.buildLaunchDeckData());
    this.feed = new MessageFeedComponent();
    this.feed.setExpandDetails(this.expandDetails);
    this.missionStrip = new MissionStripComponent(this.buildMissionStripState());
    this.composer = new ComposerDockComponent(this.tui, this.buildComposerStatus());

    this.autocomplete = new OrcAutocompleteProvider(this.buildCompletionSources());
    this.composer.setAutocompleteProvider(this.autocomplete);

    this.tui.addChild(this.launchDeck);
    this.tui.addChild(new Spacer(1));
    this.tui.addChild(this.feed);
    this.tui.addChild(this.missionStrip);
    this.tui.addChild(this.composer);

    this.composer.editor.onSubmit = (text) => {
      void this.handleSubmit(text);
    };

    this.installGlobalKeybindings();
    this.loadActiveSessionHistory();
  }

  private currentCwd(): string {
    return this.activeTask?.cwd ?? this.chatSession.cwd;
  }

  private currentTrackMode(): TrackMode {
    if (this.attachedSubtask && this.activeTask) return 'subtask';
    if (this.activeTask) return 'task';
    return 'chat';
  }

  private currentSessionId(): string {
    if (this.attachedSubtask) return this.attachedSubtask.sessionId;
    if (this.activeTask) return this.activeTask.orchestratorSessionId;
    return this.chatSession.id;
  }

  private resolveActiveAgentLabel(): string {
    try {
      const r = this.app.agents.resolveBinding({
        domain: this.domain,
        ...(this.attachedSubtask?.binding
          ? { subtaskBinding: this.attachedSubtask.binding }
          : this.chatSession.binding
            ? { sessionBinding: this.chatSession.binding }
            : {}),
        ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
        permissionModeOverride: this.permissionMode,
      });
      const target =
        r.binding.harnessKind === 'acp'
          ? r.binding.acpAgentId ?? 'default'
          : r.binding.providerId ?? 'default';
      return `${r.binding.harnessKind}:${target}${r.binding.model ? `@${r.binding.model}` : ''}`;
    } catch {
      return 'unconfigured (/discover)';
    }
  }

  private buildLaunchDeckData() {
    return {
      version: '0.1.0',
      activeDomain: this.domain,
      domains: this.app.domains.list(),
      activeAgentLabel: this.resolveActiveAgentLabel(),
      tasks: this.app.planner.listTasks(this.domain.slug),
      recentSessions: this.app.chat.listChatSessions(this.domain.slug),
      ...(this.workspaceSnapshot ? { workspace: this.workspaceSnapshot } : {}),
      ...(this.diagnosticsReport ? { diagnostics: this.diagnosticsReport } : {}),
    };
  }

  private buildMissionStripState() {
    if (!this.activeTask) {
      return {
        subtasks: [] as readonly Subtask[],
        runningSinceBySubtaskKey: this.runningSinceBySubtaskKey,
        activeToolBySubtaskKey: this.activeToolBySubtaskKey,
      };
    }
    const ov = this.app.orchestrator.getOverview(this.activeTask.id);
    this.activeTask = ov.task;
    return {
      task: ov.task,
      ...(ov.plan ? { plan: ov.plan } : {}),
      subtasks: ov.subtasks,
      ...(this.attachedSubtask ? { attachedSubtaskKey: this.attachedSubtask.key } : {}),
      runningSinceBySubtaskKey: this.runningSinceBySubtaskKey,
      activeToolBySubtaskKey: this.activeToolBySubtaskKey,
    };
  }

  private buildComposerStatus() {
    const mode = this.currentTrackMode();
    const contextLabel =
      mode === 'subtask' && this.activeTask && this.attachedSubtask
        ? `${this.activeTask.code}/${this.attachedSubtask.key} [attach]`
        : mode === 'task' && this.activeTask
          ? `${this.activeTask.code} · ${this.activeTask.status}`
          : 'Chat';

    const usage = this.app.chat.getSessionUsageSummary(this.currentSessionId());
    const git = this.workspaceSnapshot?.git;
    const gitBadge = git
      ? `${palette.subtle('(')}${palette.info(git.branch)}${
          git.dirtyCount > 0 ? palette.warn(` *${git.dirtyCount}`) : ''
        }${git.untrackedCount > 0 ? palette.subtle(` ?${git.untrackedCount}`) : ''}${palette.subtle(')')}`
      : undefined;

    return {
      mode,
      domainSlug: this.domain.slug,
      contextLabel,
      agentLabel: this.resolveActiveAgentLabel(),
      reasoningEffort: this.reasoningEffort,
      permissionMode: this.permissionMode,
      displayCwd: this.workspaceSnapshot?.displayCwd ?? this.currentCwd(),
      ...(gitBadge ? { gitBadge } : {}),
      sessionTokens: usage.totalTokens,
      ...(this.lastDurationMs !== undefined ? { lastDurationMs: this.lastDurationMs } : {}),
      contextInjected: this.injectWorkspaceContext,
      expandDetails: this.expandDetails,
      busy: this.busy,
      ...(this.busyLabel ? { busyLabel: this.busyLabel } : {}),
      ...(this.busyStartedAt !== undefined ? { busyStartedAt: this.busyStartedAt } : {}),
    };
  }

  private buildCompletionSources() {
    const tasks = this.app.planner.listTasks(this.domain.slug);
    const subtasks = this.activeTask ? this.app.orchestrator.listSubtasks(this.activeTask.id) : [];
    return {
      cwd: this.currentCwd(),
      promptTemplates: this.workspaceSnapshot?.promptTemplates ?? [],
      acpCommands: this.acpCommands,
      domainSlugs: this.app.domains.list().map((d) => d.slug),
      taskCodes: tasks.map((t) => t.code),
      subtaskKeys: subtasks.map((s) => s.key),
    };
  }

  refreshUi(): void {
    this.launchDeck.update(this.buildLaunchDeckData());
    this.missionStrip.update(this.buildMissionStripState());
    this.composer.updateStatus(this.buildComposerStatus());
    this.autocomplete.update(this.buildCompletionSources());
    this.tui.requestRender();
  }

  async refreshWorkspaceAndDiagnostics(): Promise<void> {
    try {
      this.workspaceSnapshot = await this.app.workspace.inspect(this.currentCwd());
      this.diagnosticsReport = this.app.diagnostics.inspect({
        domain: this.domain,
        ...(this.chatSession.binding ? { sessionBinding: this.chatSession.binding } : {}),
        ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
        workspace: this.workspaceSnapshot,
      });
      this.refreshUi();
    } catch {
      // Non-fatal background refresh
    }
  }

  private loadActiveSessionHistory(): void {
    const messages = this.app.chat.listMessages(this.currentSessionId());
    if (messages.length > 0) {
      const label =
        this.attachedSubtask && this.activeTask
          ? `${this.activeTask.code}/${this.attachedSubtask.key}`
          : this.activeTask
            ? this.activeTask.code
            : this.chatSession.title;
      this.feed.loadHistory(messages, this.currentTrackMode(), label);
    } else {
      this.feed.clear();
    }
  }

  private installGlobalKeybindings(): void {
    this.tui.addInputListener((data) => {
      // Let active modal overlays handle all input themselves
      if (this.tui.hasOverlay()) {
        return undefined;
      }

      if (matchesKey(data, 'ctrl+c')) {
        if (this.busy && this.activeAbort) {
          this.cancelActiveRun();
          return { consume: true };
        }
        if (this.composer.editor.getText().trim().length > 0) {
          this.composer.editor.setText('');
          this.tui.requestRender();
          return { consume: true };
        }
        const now = Date.now();
        if (now - this.lastCtrlCAt < 1500) {
          this.stop();
          return { consume: true };
        }
        this.lastCtrlCAt = now;
        this.feed.addNotice('info', 'Press Ctrl+C again or run /exit to quit.');
        this.tui.requestRender();
        return { consume: true };
      }

      if (matchesKey(data, 'escape')) {
        if (this.composer.editor.isShowingAutocomplete()) {
          return undefined; // Let Editor dismiss autocomplete
        }
        if (this.busy && this.activeAbort) {
          this.cancelActiveRun();
          return { consume: true };
        }
        return undefined;
      }

      if (matchesKey(data, 'shift+tab')) {
        this.cycleReasoningEffort();
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+o')) {
        this.toggleExpandDetails();
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+k')) {
        if (!this.busy) this.openQuickSwitcher();
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+l')) {
        if (!this.busy) void this.openAgentModelPicker();
        return { consume: true };
      }

      if (matchesKey(data, 'ctrl+p')) {
        if (!this.busy) this.openPlanViewer();
        return { consume: true };
      }

      return undefined;
    });
  }

  private setBusy(busy: boolean, label = ''): void {
    this.busy = busy;
    this.busyLabel = label;
    this.composer.editor.disableSubmit = busy;
    if (busy) {
      this.busyStartedAt = Date.now();
      this.tui.terminal.setProgress(true);
      this.spinnerTimer = setInterval(() => {
        this.composer.tickSpinner();
        this.composer.updateStatus(this.buildComposerStatus());
        if (this.activeTask) {
          this.missionStrip.update(this.buildMissionStripState());
        }
        this.tui.requestRender();
      }, 120);
      this.spinnerTimer.unref();
    } else {
      if (this.busyStartedAt !== undefined) {
        this.lastDurationMs = Date.now() - this.busyStartedAt;
      }
      this.busyStartedAt = undefined;
      this.tui.terminal.setProgress(false);
      if (this.spinnerTimer) {
        clearInterval(this.spinnerTimer);
        this.spinnerTimer = undefined;
      }
      this.activeAbort = undefined;
    }
    this.refreshUi();
  }

  private cancelActiveRun(): void {
    if (!this.activeAbort) return;
    this.activeAbort.abort();
    this.feed.addNotice('warn', 'Cancellation requested (Esc)…');
    this.tui.requestRender();
  }

  private cycleReasoningEffort(): void {
    const idx = EFFORT_CYCLE.indexOf(this.reasoningEffort);
    this.reasoningEffort = EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length]!;
    this.app.updateUiPreferences({ reasoningEffort: this.reasoningEffort });
    this.refreshUi();
  }

  private toggleExpandDetails(): void {
    this.expandDetails = !this.expandDetails;
    this.feed.setExpandDetails(this.expandDetails);
    this.app.updateUiPreferences({ expandDetails: this.expandDetails });
    this.refreshUi();
  }

  private openOverlay(component: Parameters<TUI['showOverlay']>[0], width: `${number}%` = '84%'): void {
    this.closeOverlay();
    this.activeOverlay = this.tui.showOverlay(component, {
      anchor: 'center',
      width,
      minWidth: 54,
      maxHeight: '82%',
      margin: 1,
    });
    this.tui.requestRender();
  }

  private closeOverlay(): void {
    if (this.activeOverlay) {
      this.activeOverlay.hide();
      this.activeOverlay = undefined;
      this.tui.setFocus(this.composer);
      this.tui.requestRender();
    }
  }

  private createPermissionPrompt(): InteractivePermissionPrompt {
    return (request: PermissionRequest, inferredKind: string) =>
      new Promise((resolve) => {
        const card = new ApprovalCardComponent(request, inferredKind, (outcome) => {
          this.closeOverlay();
          resolve(outcome);
        });
        this.openOverlay(card, '76%');
      });
  }

  // ---- Overlays & Pickers ----

  private openQuickSwitcher(): void {
    const items: PickerItem<{ kind: 'domain' | 'task' | 'session' | 'subtask'; id: string }>[] = [];

    for (const d of this.app.domains.list()) {
      items.push({
        id: `dom:${d.slug}`,
        group: 'DOMAIN',
        label: d.slug,
        description: d.name,
        ...(d.slug === this.domain.slug ? { badge: 'active' } : {}),
        value: { kind: 'domain', id: d.slug },
      });
    }

    for (const t of this.app.planner.listTasks(this.domain.slug)) {
      items.push({
        id: `tsk:${t.code}`,
        group: 'TASK',
        label: `${t.code} ${t.title}`,
        description: t.status,
        ...(this.activeTask?.id === t.id ? { badge: 'current' } : {}),
        value: { kind: 'task', id: t.code },
      });
    }

    if (this.activeTask) {
      for (const s of this.app.orchestrator.listSubtasks(this.activeTask.id)) {
        items.push({
          id: `sub:${s.key}`,
          group: 'SUBTASK',
          label: `${this.activeTask.code}/${s.key} ${s.title}`,
          description: `${s.status} · ${formatBinding(s.binding)}`,
          ...(this.attachedSubtask?.key === s.key ? { badge: 'attached' } : {}),
          value: { kind: 'subtask', id: s.key },
        });
      }
    }

    for (const ses of this.app.chat.listChatSessions(this.domain.slug).slice(0, 12)) {
      items.push({
        id: `ses:${ses.id}`,
        group: 'CHAT',
        label: ses.title,
        description: `${ses.id} · ${formatRelativeTime(ses.updatedAt)}`,
        ...(!this.activeTask && ses.id === this.chatSession.id ? { badge: 'current' } : {}),
        value: { kind: 'session', id: ses.id },
      });
    }

    const modal = new FuzzyPickerModal(
      'Quick Switcher',
      items,
      (picked) => {
        this.closeOverlay();
        this.applyQuickSwitch(picked.value);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      'Domain · Task · Subtask · Chat',
    );
    this.openOverlay(modal, '80%');
  }

  private applyQuickSwitch(target: { kind: 'domain' | 'task' | 'session' | 'subtask'; id: string }): void {
    try {
      if (target.kind === 'domain') {
        this.domain = this.app.domains.use(target.id);
        this.activeTask = undefined;
        this.attachedSubtask = undefined;
        this.chatSession = this.app.chat.getOrCreateLatestChatSession(this.domain, this.options.cwd);
        this.loadActiveSessionHistory();
        this.feed.addNotice('ok', `Switched to domain '${this.domain.slug}'`);
        void this.refreshWorkspaceAndDiagnostics();
      } else if (target.kind === 'task') {
        this.activeTask = this.app.planner.getTask(target.id);
        this.attachedSubtask = undefined;
        this.loadActiveSessionHistory();
        this.feed.addNotice('ok', `Entered task ${this.activeTask.code}: ${this.activeTask.title}`);
        void this.refreshWorkspaceAndDiagnostics();
      } else if (target.kind === 'subtask' && this.activeTask) {
        const sub = this.app.store.getSubtaskByKey(this.activeTask.id, target.id);
        if (sub) {
          this.attachedSubtask = sub;
          this.loadActiveSessionHistory();
          this.feed.addNotice(
            'ok',
            `Attached to ${this.activeTask.code}/${sub.key} (${sub.title})`,
            'Messages go directly to this subtask agent. Use /done [summary] or /back.',
          );
        }
      } else if (target.kind === 'session') {
        this.chatSession = this.app.chat.getSession(target.id);
        this.activeTask = undefined;
        this.attachedSubtask = undefined;
        this.loadActiveSessionHistory();
        this.feed.addNotice('ok', `Resumed session ${this.chatSession.id} (${this.chatSession.title})`);
      }
      this.refreshUi();
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  private async openAgentModelPicker(targetSubtaskKey?: string): Promise<void> {
    const settings = this.app.agents.getHarnixSettings();
    const providers = this.app.agents.listProviders().filter((p) => p.enabled);
    const acpAgents = Object.values(settings.acp.agents).filter((a) => a.enabled);

    const items: PickerItem<string>[] = [];
    if (targetSubtaskKey) {
      items.push({
        id: 'inherit',
        group: 'RESET',
        label: 'inherit',
        description: 'Reset subtask binding to inherit domain default',
        value: 'inherit',
      });
    }

    for (const a of acpAgents) {
      items.push({
        id: `acp:${a.id}`,
        group: 'ACP',
        label: `acp:${a.id}`,
        description: `${a.name} (${a.command})`,
        ...(a.id === settings.acp.defaultAgentId ? { badge: 'default' } : {}),
        value: `acp:${a.id}`,
      });
    }

    for (const p of providers) {
      const models = p.models.length > 0 ? p.models : [p.defaultModel];
      for (const m of models) {
        items.push({
          id: `native:${p.id}@${m}`,
          group: 'NATIVE',
          label: `native:${p.id}@${m}`,
          description: `${p.name} · native loop`,
          value: `native:${p.id}@${m}`,
        });
        items.push({
          id: `pi:${p.id}@${m}`,
          group: 'PI',
          label: `pi:${p.id}@${m}`,
          description: `${p.name} · pi harness`,
          value: `pi:${p.id}@${m}`,
        });
      }
    }

    if (items.length === 0) {
      this.feed.addNotice(
        'warn',
        'No configured ACP agents or providers yet.',
        'Run /discover to auto-sync local ACP coding agents, or `orc provider add ...`.',
      );
      this.refreshUi();
      return;
    }

    const title = targetSubtaskKey
      ? `Assign Agent & Model to ${targetSubtaskKey}`
      : 'Select Agent & Model';
    const modal = new FuzzyPickerModal(
      title,
      items,
      (picked) => {
        this.closeOverlay();
        try {
          if (targetSubtaskKey && this.activeTask) {
            const binding =
              picked.value === 'inherit'
                ? null
                : parseBindingSpec(picked.value, { permissionMode: this.permissionMode });
            const updated = this.app.orchestrator.assignSubtask(
              this.activeTask.id,
              targetSubtaskKey,
              binding,
            );
            this.feed.addNotice(
              'ok',
              `Assigned ${updated.key} → ${formatBinding(updated.binding)}`,
            );
          } else {
            this.bindingOverride = parseBindingSpec(picked.value, {
              permissionMode: this.permissionMode,
            });
            this.feed.addNotice('ok', `Active agent set to ${formatBinding(this.bindingOverride)}`);
          }
        } catch (err) {
          this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        }
        this.refreshUi();
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      'ACP · Native · Pi',
    );
    this.openOverlay(modal, '80%');
  }

  private openPlanViewer(): void {
    if (!this.activeTask) {
      this.feed.addNotice('warn', 'No active task selected. Use Ctrl+K or /task use <code>.');
      this.refreshUi();
      return;
    }
    const plan = this.app.planner.getActivePlan(this.activeTask.id);
    if (!plan) {
      this.feed.addNotice('warn', `Task ${this.activeTask.code} has no plan yet. Run /plan first.`);
      this.refreshUi();
      return;
    }

    const viewer = new PlanViewerComponent(
      this.activeTask,
      plan,
      (action) => {
        this.closeOverlay();
        if (action === 'approve' && this.activeTask) {
          try {
            const res = this.app.planner.approvePlan(this.activeTask.id);
            this.activeTask = res.task;
            this.feed.addNotice(
              'ok',
              `Approved Plan v${res.plan.version} for ${this.activeTask.code}`,
              'Next: run /split to decompose into heterogeneous subtasks.',
            );
          } catch (err) {
            this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
          }
          this.refreshUi();
        } else if (action === 'revise') {
          this.composer.editor.setText('/revise ');
          this.tui.requestRender();
        }
      },
      () => this.tui.requestRender(),
    );
    this.openOverlay(viewer, '90%');
  }

  private openSubtaskPicker(
    title: string,
    onPick: (subtaskKey: string) => void,
  ): void {
    if (!this.activeTask) {
      this.feed.addNotice('warn', 'Select a task first (/task or Ctrl+K).');
      this.refreshUi();
      return;
    }
    const subtasks = this.app.orchestrator.listSubtasks(this.activeTask.id);
    if (subtasks.length === 0) {
      this.feed.addNotice('warn', 'No subtasks yet — run /split after approving the plan.');
      this.refreshUi();
      return;
    }
    const items: PickerItem<string>[] = subtasks.map((s) => ({
      id: s.key,
      group: s.status.toUpperCase(),
      label: `${s.key} ${s.title}`,
      description: formatBinding(s.binding),
      ...(s.dependsOn.length > 0 ? { badge: `←${s.dependsOn.join(',')}` } : {}),
      value: s.key,
    }));
    const modal = new FuzzyPickerModal(
      title,
      items,
      (picked) => {
        this.closeOverlay();
        onPick(picked.value);
      },
      () => this.closeOverlay(),
      () => this.tui.requestRender(),
      this.activeTask.code,
    );
    this.openOverlay(modal, '80%');
  }

  // ---- Stream Event Binding ----

  private attachStreamToFeedItem(
    feedItem: AssistantFeedItem,
    subtaskKey?: string,
  ): (event: HarnessEvent) => void {
    return (event: HarnessEvent) => {
      switch (event.type) {
        case 'thought.delta':
          feedItem.thinking += event.text;
          break;
        case 'text.delta':
          feedItem.text += event.text;
          break;
        case 'tool.started': {
          const toolEntry = {
            id: event.toolCallId,
            name: event.toolName,
            ...(event.title ? { title: event.title } : {}),
            ...(event.input !== undefined ? { input: event.input } : {}),
            status: 'running' as const,
            startedAt: Date.now(),
          };
          feedItem.tools.push(toolEntry);
          if (subtaskKey) {
            this.activeToolBySubtaskKey.set(subtaskKey, event.toolName);
            this.missionStrip.update(this.buildMissionStripState());
          }
          break;
        }
        case 'tool.updated': {
          const existing = feedItem.tools.find((t) => t.id === event.toolCallId);
          if (existing) {
            if (event.title) existing.title = event.title;
            if (event.output !== undefined) {
              existing.output =
                typeof event.output === 'string'
                  ? event.output
                  : JSON.stringify(event.output, null, 2);
            }
          }
          break;
        }
        case 'tool.completed': {
          const existing = feedItem.tools.find((t) => t.id === event.toolCallId);
          if (existing) {
            existing.status = event.isError ? 'error' : 'ok';
            existing.output = event.content;
            existing.durationMs = Date.now() - existing.startedAt;
          }
          if (subtaskKey) {
            this.activeToolBySubtaskKey.delete(subtaskKey);
            this.missionStrip.update(this.buildMissionStripState());
          }
          break;
        }
        case 'plan.updated':
          feedItem.planEntries = event.entries;
          break;
        case 'agent.commands_updated':
          this.acpCommands = event.commands;
          this.autocomplete.update(this.buildCompletionSources());
          break;
        case 'usage.updated': {
          const tot =
            event.usage.totalTokens ??
            ((event.usage.inputTokens ?? 0) + (event.usage.outputTokens ?? 0));
          if (tot > 0) feedItem.tokens = tot;
          break;
        }
        case 'run.failed':
          feedItem.status = 'error';
          feedItem.errorMessage = event.error.message;
          break;
        default:
          break;
      }
      this.tui.requestRender();
    };
  }

  // ---- Input & Command Dispatch ----

  async handleSubmit(rawText: string): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed || this.busy) return;

    this.composer.editor.addToHistory(trimmed);

    // Local shell passthrough: `!! <cmd>` (inject into next turn) or `! <cmd>`
    if (trimmed.startsWith('!')) {
      const inject = trimmed.startsWith('!!');
      const command = (inject ? trimmed.slice(2) : trimmed.slice(1)).trim();
      if (!command) {
        this.feed.addNotice('warn', 'Usage: !<command> (run locally) or !!<command> (run & attach output to next turn)');
        this.refreshUi();
        return;
      }
      await this.runLocalShellCommand(command, inject);
      return;
    }

    // Slash commands
    if (trimmed.startsWith('/')) {
      await this.handleSlashCommand(trimmed);
      return;
    }

    await this.sendChatTurn(trimmed);
  }

  private async runLocalShellCommand(command: string, inject: boolean): Promise<void> {
    const entry = this.feed.startShellEntry(command, inject);
    const ac = new AbortController();
    this.activeAbort = ac;
    this.setBusy(true, `$ ${command.slice(0, 30)}`);

    try {
      const res = await this.app.workspace.runLocalShell(this.currentCwd(), command, {
        signal: ac.signal,
        onOutput: (chunk) => {
          entry.output += chunk;
          this.tui.requestRender();
        },
      });
      entry.output = res.output;
      entry.exitCode = res.exitCode;
      entry.durationMs = res.durationMs;
      entry.truncated = res.truncated;
      entry.running = false;

      if (inject) {
        const snippet = res.output.slice(0, 12_000);
        this.pendingShellContext = `<local_shell_output command="${res.command}" exit_code="${res.exitCode}">\n${snippet}\n</local_shell_output>`;
        this.feed.addNotice('info', 'Shell output queued for your next message.');
      }
    } catch (err) {
      entry.running = false;
      entry.exitCode = 1;
      entry.output = err instanceof Error ? err.message : String(err);
    } finally {
      this.setBusy(false);
    }
  }

  private async sendChatTurn(userInput: string): Promise<void> {
    // Resolve @path references inside workspace boundary
    const atRes = await this.app.workspace.resolveAtReferences(this.currentCwd(), userInput);
    for (const w of atRes.warnings) {
      this.feed.addNotice('warn', w);
    }

    let finalInput = atRes.augmentedInput;
    if (this.pendingShellContext) {
      finalInput = `${finalInput}\n\n${this.pendingShellContext}`;
      this.pendingShellContext = undefined;
    }

    this.feed.addUserMessage(
      userInput,
      this.currentTrackMode(),
      atRes.references.map((r) => r.relPath),
    );

    const agentLabel = this.resolveActiveAgentLabel();
    const feedItem = this.feed.startAssistantMessage(agentLabel);
    const onEvent = this.attachStreamToFeedItem(feedItem, this.attachedSubtask?.key);
    const onAskPermission = this.createPermissionPrompt();

    const ac = new AbortController();
    this.activeAbort = ac;
    const startedAt = Date.now();
    this.setBusy(true, `Thinking (${this.reasoningEffort})`);

    try {
      const workspaceContextPrompt = this.injectWorkspaceContext
        ? await this.app.workspace.buildContextSystemPrompt(this.currentCwd())
        : undefined;

      const result =
        this.attachedSubtask && this.activeTask
          ? await this.app.orchestrator.chatWithSubtask(
              this.activeTask.id,
              this.attachedSubtask.key,
              finalInput,
              {
                ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
                permissionMode: this.permissionMode,
                reasoningEffort: this.reasoningEffort,
                ...(workspaceContextPrompt ? { systemPromptOverride: workspaceContextPrompt } : {}),
                signal: ac.signal,
                onEvent,
                onAskPermission,
              },
            )
          : await this.app.chat.sendMessage({
              sessionId: this.activeTask
                ? this.activeTask.orchestratorSessionId
                : this.chatSession.id,
              input: finalInput,
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              permissionMode: this.permissionMode,
              reasoningEffort: this.reasoningEffort,
              ...(workspaceContextPrompt ? { systemPromptOverride: workspaceContextPrompt } : {}),
              signal: ac.signal,
              onEvent,
              onAskPermission,
            });

      if (!this.activeTask) this.chatSession = result.session;
      feedItem.agentLabel = `${result.agentRef}${result.model ? `@${result.model}` : ''}`;
      if (!feedItem.text && result.reply.content) {
        feedItem.text = result.reply.content;
      }
      if (!feedItem.thinking && result.reply.thinking) {
        feedItem.thinking = result.reply.thinking;
      }
      const totalTok =
        result.usage.totalTokens ??
        ((result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0));
      if (totalTok > 0) feedItem.tokens = totalTok;
      feedItem.durationMs = Date.now() - startedAt;
      feedItem.warnings.push(...result.warnings);
      feedItem.status = ac.signal.aborted ? 'cancelled' : 'done';
    } catch (err) {
      feedItem.durationMs = Date.now() - startedAt;
      if (ac.signal.aborted) {
        feedItem.status = 'cancelled';
      } else {
        feedItem.status = 'error';
        feedItem.errorMessage = err instanceof Error ? err.message : String(err);
      }
    } finally {
      this.setBusy(false);
    }
  }

  private async handleSlashCommand(trimmed: string): Promise<void> {
    const spaceIdx = trimmed.indexOf(' ');
    const cmdName = (spaceIdx >= 0 ? trimmed.slice(1, spaceIdx) : trimmed.slice(1)).toLowerCase();
    const rest = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';

    // Prompt template shorthand: /tpl:<name> [args]
    if (cmdName.startsWith('tpl:')) {
      const tplName = cmdName.slice(4);
      try {
        const expanded = await this.app.workspace.expandPromptTemplate(
          this.currentCwd(),
          tplName,
          rest,
        );
        this.feed.addNotice('info', `Expanded prompt template '${expanded.template.name}'`);
        await this.sendChatTurn(expanded.prompt);
      } catch (err) {
        this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
        this.refreshUi();
      }
      return;
    }

    try {
      switch (cmdName) {
        case 'exit':
        case 'quit':
          this.stop();
          return;

        case 'clear':
          this.feed.clear();
          this.refreshUi();
          return;

        case 'expand':
          this.toggleExpandDetails();
          this.feed.addNotice(
            'info',
            `Detail view: ${this.expandDetails ? 'expanded (thinking/tools/shell)' : 'compact'}`,
          );
          this.refreshUi();
          return;

        case 'switch':
          this.openQuickSwitcher();
          return;

        case 'help': {
          const grouped = new Map<string, string[]>();
          for (const c of ORC_SLASH_COMMANDS) {
            const list = grouped.get(c.group) ?? [];
            list.push(`/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ''}  —  ${c.description}`);
            grouped.set(c.group, list);
          }
          const bodyLines: string[] = [
            'Shortcuts: Shift+Tab cycle thinking · Ctrl+K quick switch · Ctrl+L model picker · Ctrl+P plan viewer · Ctrl+O expand/collapse · Esc cancel · !cmd local shell · !!cmd inject shell · @path attach file',
            '',
          ];
          for (const [group, entries] of grouped) {
            bodyLines.push(`[${group}]`);
            bodyLines.push(...entries.map((e) => `  ${e}`));
          }
          this.feed.addNotice('info', 'orc Mission Deck Help', bodyLines.join('\n'));
          this.refreshUi();
          return;
        }

        case 'think': {
          if (!rest) {
            this.cycleReasoningEffort();
            this.feed.addNotice('ok', `Reasoning effort → ${this.reasoningEffort}`);
            this.refreshUi();
            return;
          }
          if (!EFFORT_CYCLE.includes(rest as ReasoningEffort)) {
            this.feed.addNotice('warn', 'Usage: /think [off | low | medium | high]');
            this.refreshUi();
            return;
          }
          this.reasoningEffort = rest as ReasoningEffort;
          this.app.updateUiPreferences({ reasoningEffort: this.reasoningEffort });
          this.feed.addNotice('ok', `Reasoning effort → ${this.reasoningEffort}`);
          this.refreshUi();
          return;
        }

        case 'perm': {
          if (!rest) {
            const nextIdx = (PERM_CYCLE.indexOf(this.permissionMode) + 1) % PERM_CYCLE.length;
            this.permissionMode = PERM_CYCLE[nextIdx]!;
          } else if (PERM_CYCLE.includes(rest as PermissionMode)) {
            this.permissionMode = rest as PermissionMode;
          } else {
            this.feed.addNotice('warn', 'Usage: /perm [readonly | ask | auto]');
            this.refreshUi();
            return;
          }
          this.app.updateUiPreferences({ permissionMode: this.permissionMode });
          this.feed.addNotice('ok', `Permission mode → ${this.permissionMode}`);
          this.refreshUi();
          return;
        }

        case 'context': {
          if (rest === 'on') {
            this.injectWorkspaceContext = true;
            this.app.updateUiPreferences({ injectWorkspaceContext: true });
            this.feed.addNotice('ok', 'Workspace context file auto-injection enabled.');
          } else if (rest === 'off') {
            this.injectWorkspaceContext = false;
            this.app.updateUiPreferences({ injectWorkspaceContext: false });
            this.feed.addNotice('ok', 'Workspace context file auto-injection disabled.');
          } else {
            await this.refreshWorkspaceAndDiagnostics();
            const ws = this.workspaceSnapshot;
            const lines = [
              `Auto-inject: ${this.injectWorkspaceContext ? 'ON' : 'OFF'}`,
              `Context files (${ws?.contextFiles.length ?? 0}, ~${ws?.estimatedContextTokens ?? 0} tok):`,
              ...(ws?.contextFiles.map((f) => `  · ${f.displayPath} (~${f.estimatedTokens} tok)`) ?? ['  (none)']),
              `Skills (${ws?.skills.length ?? 0}, collisions: ${ws?.skillCollisions.length ?? 0}):`,
              ...(ws?.skills.slice(0, 12).map((s) => `  · [${s.scope}] ${s.name}`) ?? ['  (none)']),
              `Prompt templates (${ws?.promptTemplates.length ?? 0}):`,
              ...(ws?.promptTemplates.map((t) => `  · /prompt ${t.name} (${t.scope}) — ${t.description}`) ?? ['  (none)']),
            ];
            this.feed.addNotice('info', 'Loaded Workspace Context & Assets', lines.join('\n'));
          }
          this.refreshUi();
          return;
        }

        case 'prompt': {
          if (!rest) {
            const templates = this.workspaceSnapshot?.promptTemplates ?? [];
            if (templates.length === 0) {
              this.feed.addNotice(
                'warn',
                'No prompt templates found.',
                'Create Markdown files under .orc/prompts/<name>.md or ~/.orc/prompts/<name>.md.',
              );
              this.refreshUi();
              return;
            }
            const modal = new FuzzyPickerModal(
              'Prompt Templates',
              templates.map((t) => ({
                id: t.name,
                group: t.scope.toUpperCase(),
                label: t.name,
                description: t.description,
                value: t.name,
              })),
              (picked) => {
                this.closeOverlay();
                this.composer.editor.setText(`/prompt ${picked.value} `);
                this.tui.requestRender();
              },
              () => this.closeOverlay(),
              () => this.tui.requestRender(),
            );
            this.openOverlay(modal, '78%');
            return;
          }
          const parts = rest.split(/\s+/u);
          const name = parts[0]!;
          const args = rest.slice(name.length).trim();
          const expanded = await this.app.workspace.expandPromptTemplate(
            this.currentCwd(),
            name,
            args,
          );
          this.feed.addNotice('info', `Expanded prompt template '${expanded.template.name}'`);
          await this.sendChatTurn(expanded.prompt);
          return;
        }

        case 'doctor': {
          await this.refreshWorkspaceAndDiagnostics();
          const rep = this.diagnosticsReport;
          if (!rep || rep.items.length === 0) {
            this.feed.addNotice(
              'ok',
              `All checks passed (ready ACP: ${rep?.readyAcpCount ?? 0}, providers: ${rep?.readyProviderCount ?? 0}).`,
            );
          } else {
            const body = rep.items
              .map(
                (i) =>
                  `[${i.severity.toUpperCase()}] ${i.title}\n  ${i.detail}${i.fixHint ? `\n  Fix: ${i.fixHint}` : ''}`,
              )
              .join('\n');
            this.feed.addNotice('warn', `Diagnostics found ${rep.items.length} item(s)`, body);
          }
          this.refreshUi();
          return;
        }

        case 'discover': {
          this.setBusy(true, 'Scanning local ACP agents');
          try {
            const res = await this.app.agents.discoverLocalAgents({ sync: true });
            const lines = res.discovered.map(
              (d) =>
                `  ${d.status === 'not_found' ? '·' : '✓'} ${d.id.padEnd(14)} ${d.status.padEnd(10)} ${d.suggestedEntry.command}`,
            );
            this.feed.addNotice(
              'ok',
              `Synced ${res.syncedIds.length} local ACP agent(s): ${res.syncedIds.join(', ') || '(none)'}`,
              lines.join('\n'),
            );
          } finally {
            this.setBusy(false);
          }
          await this.refreshWorkspaceAndDiagnostics();
          return;
        }

        case 'senv': {
          const parts = rest ? rest.split(/\s+/u) : [];
          const sub = parts[0]?.toLowerCase();

          if (!sub) {
            this.setBusy(true, 'Loading senv providers');
            let profiles;
            try {
              profiles = await this.app.agents.listSenvProviders();
            } finally {
              this.setBusy(false);
            }
            if (profiles.length === 0) {
              this.feed.addNotice(
                'warn',
                'No LLM providers found in `senv ai provider`.',
                'Add one with `senv ai provider add <alias> ...` first.',
              );
              this.refreshUi();
              return;
            }
            const pickerItems: PickerItem<string>[] = [
              {
                id: '__all__',
                group: 'ALL',
                label: 'Sync all senv providers',
                description: `Import all ${profiles.length} provider(s) with on-demand senv credential lookup`,
                value: '__all__',
              },
              ...profiles.map((p) => ({
                id: p.alias,
                group: 'SENV',
                label: p.alias,
                description: `${p.defaultModel} (${p.models.length} models) · ${p.baseUrl}`,
                value: p.alias,
              })),
            ];
            const modal = new FuzzyPickerModal(
              'Load Provider from senv',
              pickerItems,
              (picked) => {
                this.closeOverlay();
                const cmd = picked.value === '__all__' ? '/senv sync' : `/senv sync ${picked.value}`;
                void this.handleSlashCommand(cmd);
              },
              () => this.closeOverlay(),
              () => this.tui.requestRender(),
              'senv ai provider',
            );
            this.openOverlay(modal, '82%');
            return;
          }

          if (sub === 'list') {
            this.setBusy(true, 'Listing senv providers');
            try {
              const profiles = await this.app.agents.listSenvProviders();
              const body =
                profiles.length > 0
                  ? profiles
                      .map(
                        (p) =>
                          `  · ${p.alias.padEnd(14)} default=${p.defaultModel} (${p.models.length} models)  ${p.baseUrl}`,
                      )
                      .join('\n')
                  : '(no senv providers found)';
              this.feed.addNotice('info', `senv AI Providers (${profiles.length})`, body);
            } finally {
              this.setBusy(false);
            }
            this.refreshUi();
            return;
          }

          if (sub === 'sync') {
            const aliases = parts.slice(1);
            this.setBusy(true, aliases.length > 0 ? `Syncing senv: ${aliases.join(', ')}` : 'Syncing all senv providers');
            try {
              const res = await this.app.agents.syncProvidersFromSenv(
                aliases.length > 0 ? { aliases } : undefined,
              );
              const body = res.synced
                .map((p) => `  ✓ ${p.id.padEnd(18)} ${p.defaultModel} (${p.models.length} models) [${p.secretRef ?? '-'}]`)
                .join('\n');
              this.feed.addNotice(
                'ok',
                `Synced ${res.synced.length} provider(s) from senv`,
                `${body}\n\nPress Ctrl+L to select native/pi models from the imported providers.`,
              );
            } finally {
              this.setBusy(false);
            }
            await this.refreshWorkspaceAndDiagnostics();
            return;
          }

          // Convenience shorthand: `/senv <alias>` directly syncs that alias
          this.setBusy(true, `Syncing senv: ${parts.join(', ')}`);
          try {
            const res = await this.app.agents.syncProvidersFromSenv({ aliases: parts });
            const body = res.synced
              .map((p) => `  ✓ ${p.id.padEnd(18)} ${p.defaultModel} (${p.models.length} models)`)
              .join('\n');
            this.feed.addNotice('ok', `Synced ${res.synced.length} provider(s) from senv`, body);
          } finally {
            this.setBusy(false);
          }
          await this.refreshWorkspaceAndDiagnostics();
          return;
        }

        case 'model':
        case 'agent': {
          if (!rest) {
            await this.openAgentModelPicker();
            return;
          }
          this.bindingOverride = parseBindingSpec(rest, { permissionMode: this.permissionMode });
          this.feed.addNotice('ok', `Active agent set to ${formatBinding(this.bindingOverride)}`);
          this.refreshUi();
          return;
        }

        case 'agents': {
          const settings = this.app.agents.getHarnixSettings();
          const providers = this.app.agents.listProviders();
          const acpEntries = Object.values(settings.acp.agents);
          const lines = [
            `Default Harness: ${settings.defaultKind}`,
            `Providers: ${providers.map((p) => `${p.id}(${p.defaultModel})`).join(', ') || '(none)'}`,
            `ACP Agents: ${acpEntries.map((a) => `${a.id}${a.id === settings.acp.defaultAgentId ? '*' : ''}`).join(', ') || '(none — run /discover)'}`,
          ];
          this.feed.addNotice('info', 'Configured Harnesses & Agents', lines.join('\n'));
          this.refreshUi();
          return;
        }

        case 'probe': {
          const kindArg = (rest || undefined) as 'native' | 'pi' | 'acp' | undefined;
          this.setBusy(true, `Probing ${kindArg ?? 'default'} harness`);
          try {
            const res = await this.app.agents.probe({
              ...(kindArg ? { kind: kindArg } : {}),
              cwd: this.currentCwd(),
            });
            this.feed.addNotice(res.ok ? 'ok' : 'err', `[${res.kind}] ${res.message}`);
          } finally {
            this.setBusy(false);
          }
          return;
        }

        case 'domain': {
          if (!rest) {
            const domains = this.app.domains.list();
            const modal = new FuzzyPickerModal(
              'Switch Domain',
              domains.map((d) => ({
                id: d.slug,
                group: d.isActive ? 'ACTIVE' : 'DOMAIN',
                label: d.slug,
                description: `${d.name} · ${formatBinding(d.defaultBinding)}`,
                value: d.slug,
              })),
              (picked) => {
                this.closeOverlay();
                this.applyQuickSwitch({ kind: 'domain', id: picked.value });
              },
              () => this.closeOverlay(),
              () => this.tui.requestRender(),
            );
            this.openOverlay(modal, '76%');
            return;
          }
          const parts = rest.split(/\s+/u);
          const sub = parts[0];
          if (sub === 'list') {
            const lines = this.app.domains
              .list()
              .map(
                (d) =>
                  `${d.isActive ? '●' : '○'} ${d.slug.padEnd(12)} ${d.name.padEnd(14)} ${formatBinding(d.defaultBinding)}  ${d.defaultCwd ?? '-'}`,
              );
            this.feed.addNotice('info', 'Domains', lines.join('\n'));
          } else if (sub === 'use' && parts[1]) {
            this.applyQuickSwitch({ kind: 'domain', id: parts[1] });
            return;
          } else if (sub === 'new' && parts[1]) {
            const slug = parts[1];
            const name = parts.slice(2).join(' ') || slug;
            const created = this.app.domains.create({ slug, name });
            this.feed.addNotice('ok', `Created domain '${created.slug}' (${created.name})`);
          } else {
            this.feed.addNotice('warn', 'Usage: /domain [list | use <slug> | new <slug> <name>]');
          }
          this.refreshUi();
          return;
        }

        case 'new': {
          this.activeTask = undefined;
          this.attachedSubtask = undefined;
          this.chatSession = this.app.chat.createChatSession({
            domainSlug: this.domain.slug,
            ...(rest ? { title: rest } : {}),
            ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
            ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
          });
          this.feed.clear();
          this.feed.addNotice('ok', `Started new chat session ${this.chatSession.id}`);
          this.refreshUi();
          return;
        }

        case 'sessions': {
          const sessions = this.app.chat.listChatSessions(this.domain.slug);
          if (sessions.length === 0) {
            this.feed.addNotice('info', 'No chat sessions yet.');
            this.refreshUi();
            return;
          }
          const modal = new FuzzyPickerModal(
            `Chat Sessions (${this.domain.slug})`,
            sessions.map((s) => ({
              id: s.id,
              group: !this.activeTask && s.id === this.chatSession.id ? 'CURRENT' : 'CHAT',
              label: s.title,
              description: `${s.id} · ${formatRelativeTime(s.updatedAt)}`,
              value: s.id,
            })),
            (picked) => {
              this.closeOverlay();
              this.applyQuickSwitch({ kind: 'session', id: picked.value });
            },
            () => this.closeOverlay(),
            () => this.tui.requestRender(),
          );
          this.openOverlay(modal, '80%');
          return;
        }

        case 'use': {
          if (!rest) {
            this.feed.addNotice('warn', 'Usage: /use <session-id> (or run /sessions)');
            this.refreshUi();
            return;
          }
          this.applyQuickSwitch({ kind: 'session', id: rest });
          return;
        }

        case 'promote': {
          this.activeTask = this.app.planner.promoteSessionToTask(this.chatSession.id, {
            ...(rest ? { title: rest } : {}),
            ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
          });
          this.attachedSubtask = undefined;
          this.feed.addNotice(
            'ok',
            `Promoted chat → Task ${this.activeTask.code}: ${this.activeTask.title}`,
            'Track switched to Task mode. Run /plan to generate the 4-section structured plan.',
          );
          this.refreshUi();
          return;
        }

        case 'task': {
          if (!rest) {
            const tasks = this.app.planner.listTasks(this.domain.slug);
            if (tasks.length === 0) {
              this.feed.addNotice(
                'info',
                'No tasks in this domain yet.',
                'Use /promote to promote this chat, or /task new <title> :: <problem>.',
              );
              this.refreshUi();
              return;
            }
            const modal = new FuzzyPickerModal(
              `Tasks (${this.domain.slug})`,
              tasks.map((t) => ({
                id: t.code,
                group: t.status.toUpperCase(),
                label: `${t.code} ${t.title}`,
                description: t.activePlanVersion ? `Plan v${t.activePlanVersion}` : 'No plan',
                ...(this.activeTask?.id === t.id ? { badge: 'active' } : {}),
                value: t.code,
              })),
              (picked) => {
                this.closeOverlay();
                this.applyQuickSwitch({ kind: 'task', id: picked.value });
              },
              () => this.closeOverlay(),
              () => this.tui.requestRender(),
            );
            this.openOverlay(modal, '80%');
            return;
          }
          if (rest === 'list') {
            const tasks = this.app.planner.listTasks(this.domain.slug);
            const body =
              tasks.length > 0
                ? tasks
                    .map(
                      (t) =>
                        `${this.activeTask?.id === t.id ? '●' : '○'} ${t.code.padEnd(6)} ${t.status.padEnd(11)} ${t.activePlanVersion ? `v${t.activePlanVersion}` : '-'.padEnd(2)}  ${t.title}`,
                    )
                    .join('\n')
                : '(no tasks in this domain)';
            this.feed.addNotice('info', `Tasks in '${this.domain.slug}'`, body);
          } else if (rest === 'exit') {
            this.activeTask = undefined;
            this.attachedSubtask = undefined;
            this.loadActiveSessionHistory();
            this.feed.addNotice('ok', `Returned to Chat (${this.chatSession.id})`);
          } else if (rest === 'show') {
            if (!this.activeTask) {
              this.feed.addNotice('warn', 'No active task selected.');
            } else {
              const ov = this.app.orchestrator.getOverview(this.activeTask.id);
              this.activeTask = ov.task;
              const lines = [
                `Status: ${ov.task.status}  |  CWD: ${ov.task.cwd}`,
                `Problem: ${ov.task.problem}`,
                ov.plan ? `Plan: v${ov.plan.version} (${ov.plan.status}) — press Ctrl+P to inspect` : 'Plan: none',
                `Subtasks: ${ov.subtasks.length}`,
              ];
              this.feed.addNotice('info', `${ov.task.code}: ${ov.task.title}`, lines.join('\n'));
            }
          } else if (rest.startsWith('use ')) {
            this.applyQuickSwitch({ kind: 'task', id: rest.slice(4).trim() });
            return;
          } else if (rest.startsWith('new ')) {
            const body = rest.slice(4).trim();
            const sepIdx = body.indexOf('::');
            const title = (sepIdx >= 0 ? body.slice(0, sepIdx) : body).trim();
            const problem = (sepIdx >= 0 ? body.slice(sepIdx + 2) : body).trim();
            this.activeTask = this.app.planner.createTask({
              domainSlug: this.domain.slug,
              title,
              problem,
              ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
              ...(this.bindingOverride ? { binding: this.bindingOverride } : {}),
            });
            this.attachedSubtask = undefined;
            this.feed.clear();
            this.feed.addNotice(
              'ok',
              `Created task ${this.activeTask.code}: ${this.activeTask.title}`,
              'Next: run /plan to generate a structured 4-section solution plan.',
            );
          } else {
            this.feed.addNotice(
              'warn',
              'Usage: /task [list | new <title> :: <problem> | use <code> | show | exit]',
            );
          }
          this.refreshUi();
          return;
        }

        case 'plan': {
          if (rest === 'show') {
            this.openPlanViewer();
            return;
          }
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select or create a task first (/task new or /promote).');
            this.refreshUi();
            return;
          }
          const feedItem = this.feed.startAssistantMessage(`planner · ${this.resolveActiveAgentLabel()}`);
          const ac = new AbortController();
          this.activeAbort = ac;
          const startedAt = Date.now();
          this.setBusy(true, `Planning ${this.activeTask.code}`);
          try {
            const res = await this.app.planner.generatePlan(this.activeTask.id, {
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              onEvent: this.attachStreamToFeedItem(feedItem),
              onAskPermission: this.createPermissionPrompt(),
            });
            this.activeTask = res.task;
            if (!feedItem.text && res.plan.markdown) {
              feedItem.text = res.plan.markdown;
            }
            feedItem.durationMs = Date.now() - startedAt;
            feedItem.warnings.push(...res.warnings);
            feedItem.status = 'done';
            this.feed.addNotice(
              'ok',
              `Plan v${res.plan.version} ready for ${this.activeTask.code}`,
              'Press Ctrl+P to review sections, /revise <feedback> to iterate, or /approve.',
            );
          } catch (err) {
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'error';
            feedItem.errorMessage = err instanceof Error ? err.message : String(err);
          } finally {
            this.setBusy(false);
          }
          return;
        }

        case 'revise': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          if (!rest) {
            this.feed.addNotice('warn', 'Usage: /revise <feedback>');
            this.refreshUi();
            return;
          }
          const feedItem = this.feed.startAssistantMessage(`planner · ${this.resolveActiveAgentLabel()}`);
          const ac = new AbortController();
          this.activeAbort = ac;
          const startedAt = Date.now();
          this.setBusy(true, `Revising plan for ${this.activeTask.code}`);
          try {
            const res = await this.app.planner.revisePlan(this.activeTask.id, rest, {
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              onEvent: this.attachStreamToFeedItem(feedItem),
              onAskPermission: this.createPermissionPrompt(),
            });
            this.activeTask = res.task;
            if (!feedItem.text && res.plan.markdown) {
              feedItem.text = res.plan.markdown;
            }
            feedItem.durationMs = Date.now() - startedAt;
            feedItem.warnings.push(...res.warnings);
            feedItem.status = 'done';
            this.feed.addNotice(
              'ok',
              `Plan v${res.plan.version} revised for ${this.activeTask.code}`,
              'Press Ctrl+P to inspect or /approve when ready.',
            );
          } catch (err) {
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'error';
            feedItem.errorMessage = err instanceof Error ? err.message : String(err);
          } finally {
            this.setBusy(false);
          }
          return;
        }

        case 'approve': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const res = this.app.planner.approvePlan(this.activeTask.id);
          this.activeTask = res.task;
          this.feed.addNotice(
            'ok',
            `Approved Plan v${res.plan.version} for ${this.activeTask.code}`,
            'Next: run /split to decompose into DAG subtasks.',
          );
          this.refreshUi();
          return;
        }

        case 'split': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const ac = new AbortController();
          this.activeAbort = ac;
          this.setBusy(true, `Splitting ${this.activeTask.code} into DAG`);
          try {
            const res = await this.app.orchestrator.splitTaskWithAgent(this.activeTask.id, {
              ...(this.bindingOverride ? { overrideBinding: this.bindingOverride } : {}),
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
            });
            const summary = res.subtasks
              .map(
                (s) =>
                  `${s.key}  ${s.title}  ${s.dependsOn.length ? `←${s.dependsOn.join(',')}` : ''}  (${formatBinding(s.binding)})`,
              )
              .join('\n');
            this.feed.addNotice(
              'ok',
              `Split ${this.activeTask.code} into ${res.subtasks.length} subtask(s)`,
              `${summary}\n\nUse /assign to customize per-subtask agent+model, then /run.`,
            );
          } finally {
            this.setBusy(false);
          }
          return;
        }

        case 'subtasks': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const subs = this.app.orchestrator.listSubtasks(this.activeTask.id);
          const body =
            subs.length > 0
              ? subs
                  .map(
                    (s) =>
                      `${s.key.padEnd(4)} ${s.status.padEnd(10)} ${(s.dependsOn.join(',') || '-').padEnd(8)} ${formatBinding(s.binding).padEnd(26)} ${s.title}`,
                  )
                  .join('\n')
              : '(no subtasks yet — run /split)';
          this.feed.addNotice('info', `Subtasks for ${this.activeTask.code}`, body);
          this.refreshUi();
          return;
        }

        case 'assign': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          if (!rest) {
            this.openSubtaskPicker('Pick Subtask to Assign', (subKey) => {
              void this.openAgentModelPicker(subKey);
            });
            return;
          }
          const parts = rest.split(/\s+/u);
          const key = parts[0]!;
          const spec = parts[1];
          if (!spec) {
            await this.openAgentModelPicker(key);
            return;
          }
          const nextBinding =
            spec === 'inherit' ? null : parseBindingSpec(spec, { permissionMode: this.permissionMode });
          const updated = this.app.orchestrator.assignSubtask(this.activeTask.id, key, nextBinding);
          this.feed.addNotice('ok', `Assigned ${updated.key} → ${formatBinding(updated.binding)}`);
          this.refreshUi();
          return;
        }

        case 'run': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const concArg = Number.parseInt(rest || '1', 10);
          const concurrency = Number.isNaN(concArg) || concArg < 1 ? 1 : concArg;
          const ac = new AbortController();
          this.activeAbort = ac;
          this.setBusy(true, `Running ${this.activeTask.code} DAG (c=${concurrency})`);
          const feedBySubtask = new Map<string, AssistantFeedItem>();

          try {
            const res = await this.app.orchestrator.runTask(this.activeTask.id, {
              concurrency,
              permissionMode: this.permissionMode,
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              onAskPermission: this.createPermissionPrompt(),
              onSubtaskStart: (sub, agentRef, model) => {
                this.runningSinceBySubtaskKey.set(sub.key, Date.now());
                const label = `[${sub.key}] ${agentRef}${model ? `@${model}` : ''}`;
                this.feed.addNotice('divider', `Subtask ${sub.key}: ${sub.title}`);
                const item = this.feed.startAssistantMessage(label);
                feedBySubtask.set(sub.key, item);
                this.missionStrip.update(this.buildMissionStripState());
                this.tui.requestRender();
              },
              onSubtaskEvent: (sub, ev) => {
                const item = feedBySubtask.get(sub.key);
                if (item) {
                  this.attachStreamToFeedItem(item, sub.key)(ev);
                }
              },
              onSubtaskFinish: (sub, warnings) => {
                const started = this.runningSinceBySubtaskKey.get(sub.key);
                this.runningSinceBySubtaskKey.delete(sub.key);
                this.activeToolBySubtaskKey.delete(sub.key);
                const item = feedBySubtask.get(sub.key);
                if (item) {
                  item.status = 'done';
                  if (started) item.durationMs = Date.now() - started;
                  item.warnings.push(...warnings);
                }
                this.feed.addNotice('ok', `[${sub.key}] completed`);
                this.missionStrip.update(this.buildMissionStripState());
                this.tui.requestRender();
              },
              onSubtaskError: (sub, err) => {
                this.runningSinceBySubtaskKey.delete(sub.key);
                this.activeToolBySubtaskKey.delete(sub.key);
                const item = feedBySubtask.get(sub.key);
                if (item) {
                  item.status = 'error';
                  item.errorMessage = err;
                }
                this.feed.addNotice('err', `[${sub.key}] failed: ${err}`);
                this.missionStrip.update(this.buildMissionStripState());
                this.tui.requestRender();
              },
            });
            this.activeTask = res.task;
            this.feed.addNotice(
              res.failedKeys.length === 0 ? 'ok' : 'warn',
              `Task ${this.activeTask.code} finished → ${this.activeTask.status}`,
            );
          } finally {
            this.runningSinceBySubtaskKey.clear();
            this.activeToolBySubtaskKey.clear();
            this.setBusy(false);
          }
          return;
        }

        case 'attach': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          if (!rest) {
            this.openSubtaskPicker('Attach to Subtask Session', (subKey) => {
              this.applyQuickSwitch({ kind: 'subtask', id: subKey });
            });
            return;
          }
          const sub = this.app.store.getSubtaskByKey(this.activeTask.id, rest);
          if (!sub) {
            this.feed.addNotice('err', `Subtask '${rest}' not found in ${this.activeTask.code}`);
            this.refreshUi();
            return;
          }
          this.applyQuickSwitch({ kind: 'subtask', id: sub.key });
          return;
        }

        case 'back': {
          if (this.attachedSubtask) {
            this.attachedSubtask = undefined;
            this.loadActiveSessionHistory();
            this.feed.addNotice('ok', `Returned to task ${this.activeTask?.code}`);
          } else if (this.activeTask) {
            this.activeTask = undefined;
            this.loadActiveSessionHistory();
            this.feed.addNotice('ok', `Returned to Chat (${this.chatSession.id})`);
          }
          this.refreshUi();
          return;
        }

        case 'done': {
          if (!this.activeTask || !this.attachedSubtask) {
            this.feed.addNotice('warn', 'Use /done while attached to a subtask (/attach <key>).');
            this.refreshUi();
            return;
          }
          const summary = rest || 'Completed interactively via /attach.';
          const completed = this.app.orchestrator.markSubtaskCompleted(
            this.activeTask.id,
            this.attachedSubtask.key,
            summary,
          );
          this.attachedSubtask = undefined;
          this.loadActiveSessionHistory();
          this.feed.addNotice('ok', `Marked ${completed.key} completed. Returned to ${this.activeTask.code}.`);
          this.refreshUi();
          return;
        }

        case 'retry': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const parts = rest.split(/\s+/u);
          const key = parts[0];
          const newSpec = parts[1];
          if (!key) {
            this.feed.addNotice('warn', 'Usage: /retry <subtask-key> [kind:id[@model]]');
            this.refreshUi();
            return;
          }
          const feedItem = this.feed.startAssistantMessage(`retry ${key}`);
          const ac = new AbortController();
          this.activeAbort = ac;
          const startedAt = Date.now();
          this.setBusy(true, `Retrying ${key}`);
          try {
            const res = await this.app.orchestrator.retrySubtask(this.activeTask.id, key, {
              ...(newSpec
                ? { newBinding: parseBindingSpec(newSpec, { permissionMode: this.permissionMode }) }
                : {}),
              permissionMode: this.permissionMode,
              reasoningEffort: this.reasoningEffort,
              signal: ac.signal,
              callbacks: {
                onSubtaskEvent: (_s, ev) => this.attachStreamToFeedItem(feedItem, key)(ev),
                onAskPermission: this.createPermissionPrompt(),
              },
            });
            feedItem.durationMs = Date.now() - startedAt;
            feedItem.status = 'done';
            this.feed.addNotice('ok', `✓ [${res.subtask.key}] retry completed`);
          } catch (err) {
            feedItem.status = ac.signal.aborted ? 'cancelled' : 'error';
            feedItem.errorMessage = err instanceof Error ? err.message : String(err);
          } finally {
            this.setBusy(false);
          }
          return;
        }

        case 'logs': {
          if (!this.activeTask) {
            this.feed.addNotice('warn', 'Select a task first.');
            this.refreshUi();
            return;
          }
          const logs = this.app.orchestrator.getLogs(this.activeTask.id, rest || undefined);
          const body =
            logs.length > 0
              ? logs
                  .map(
                    (l) =>
                      `${l.run.id}  ${l.run.status.padEnd(10)} ${l.run.agentRef}${l.run.model ? `@${l.run.model}` : ''}  events=${l.events.length}  ${l.run.startedAt.slice(0, 19)}`,
                  )
                  .join('\n')
              : '(no runs recorded yet)';
          this.feed.addNotice('info', `Run Logs (${this.activeTask.code})`, body);
          this.refreshUi();
          return;
        }

        default: {
          // If the command matches an ACP agent advertised slash command, forward as regular input
          const isAcpCmd = this.acpCommands.some(
            (c) => c.name.replace(/^\/+/u, '').toLowerCase() === cmdName,
          );
          if (isAcpCmd) {
            await this.sendChatTurn(trimmed);
            return;
          }
          this.feed.addNotice(
            'warn',
            `Unknown command '/${cmdName}'`,
            'Type / to browse available commands or /help for full reference.',
          );
          this.refreshUi();
        }
      }
    } catch (err) {
      this.feed.addNotice('err', err instanceof Error ? err.message : String(err));
      this.refreshUi();
    }
  }

  async run(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.exitResolve = resolve;
      this.tui.terminal.setTitle(`orc · ${this.domain.slug}`);
      this.tui.setFocus(this.composer);
      this.tui.start();
      void this.refreshWorkspaceAndDiagnostics();
    });
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.activeAbort) {
      this.activeAbort.abort();
    }
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
    this.tui.terminal.setProgress(false);
    this.tui.stop();
    this.exitResolve?.();
  }
}

export async function startMissionDeckTui(app: OrcApp, options: TuiOptions = {}): Promise<void> {
  const controller = new OrcTuiController(app, options);
  await controller.run();
}

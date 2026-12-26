import crypto from 'node:crypto';
import path from 'node:path';
import { AcpModelDiskCache } from '../adapters/acp/local-acp-models.js';
import { ModelsDevCatalog } from '../adapters/catalog/models-dev-catalog.js';
import { HarnixBridge, type AgentExecutionPort } from '../adapters/harnix/bridge.js';
import { FileSecretStore, type SecretStore } from '../adapters/secrets/secret-store.js';
import { SenvProviderLoader } from '../adapters/senv/senv-provider-loader.js';
import { LEASE_STALE_TTL_MS, SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  normalizeLanguagePreference,
  resolveEffectiveLocale,
  setActiveLocale,
  type LanguagePreference,
  type ResolvedLocaleInfo,
} from '../domain/i18n.js';
import { normalizeOutputMode } from '../domain/output-mode.js';
import { canTransitionTask } from '../domain/task-state-machine.js';
import {
  DEFAULT_UI_PREFERENCES,
  normalizeConversationMode,
  type UiPreferences,
} from '../domain/types.js';
import { createOrcControlPlugin } from '../plugins/orc-control-plugin.js';
import { createOrchestratorPlugin } from '../plugins/orchestrator-plugin.js';
import { AgentPluginRegistry } from '../plugins/registry.js';
import { createTodosPlugin } from '../plugins/todos-plugin.js';
import { AgentService } from './agent-service.js';
import { BackgroundTaskService } from './background-task-service.js';
import { ChatService } from './chat-service.js';
import { CheckpointService } from './checkpoint-service.js';
import { DelegationService } from './delegation-service.js';
import { DiagnosticsService } from './diagnostics-service.js';
import { DomainService } from './domain-service.js';
import { NotificationService } from './notification-service.js';
import { Orchestrator } from './orchestrator.js';
import { PlannerService } from './planner-service.js';
import { ReviewService } from './review-service.js';
import { RoleService } from './role-service.js';
import { SessionRunnerService } from './session-runner-service.js';
import { TaskHandoffService } from './task-handoff-service.js';
import { TaskHealthObserver } from './task-health-observer.js';
import { TaskTrackerService } from './task-tracker-service.js';
import { TodoService } from './todo-service.js';
import { WorkspaceService } from './workspace-service.js';
import { WorktreeService } from './worktree-service.js';

const UI_PREFERENCES_KEY = 'ui_preferences';

export interface CreateOrcAppOptions {
  readonly orcHome?: string;
  readonly dbPath?: string;
  readonly homeDir?: string;
  readonly language?: LanguagePreference;
  readonly secrets?: SecretStore;
  readonly bridge?: AgentExecutionPort;
  readonly senvLoader?: SenvProviderLoader;
  readonly catalog?: ModelsDevCatalog;
  readonly handoffDistillTimeoutMs?: number;
  readonly healthInspectTimeoutMs?: number;
  readonly healthInspectCooldownMs?: number;
  readonly recoverOnStart?: boolean;
  readonly staleLeaseTtlMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export class OrcApp {
  readonly instanceToken: string;
  readonly staleLeaseTtlMs: number;
  readonly store: SqliteStore;
  readonly secrets: SecretStore;
  readonly bridge: AgentExecutionPort;
  readonly domains: DomainService;
  readonly agents: AgentService;
  readonly roles: RoleService;
  readonly delegations: DelegationService;
  readonly chat: ChatService;
  readonly planner: PlannerService;
  readonly review: ReviewService;
  readonly todos: TodoService;
  readonly checkpoints: CheckpointService;
  readonly handoffs: TaskHandoffService;
  readonly notifications: NotificationService;
  readonly healthObserver: TaskHealthObserver;
  readonly tracker: TaskTrackerService;
  readonly orchestrator: Orchestrator;
  readonly backgroundTasks: BackgroundTaskService;
  readonly sessionRunner: SessionRunnerService;
  readonly plugins: AgentPluginRegistry;
  readonly workspace: WorkspaceService;
  readonly worktrees: WorktreeService;
  readonly diagnostics: DiagnosticsService;

  constructor(options: CreateOrcAppOptions = {}) {
    this.instanceToken = `inst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.staleLeaseTtlMs = options.staleLeaseTtlMs ?? LEASE_STALE_TTL_MS;
    this.store = new SqliteStore({
      ...(options.dbPath ? { dbPath: options.dbPath } : {}),
      ...(options.orcHome ? { orcHome: options.orcHome } : {}),
    });
    const senvLoader = options.senvLoader ?? new SenvProviderLoader();
    const catalog = options.catalog ?? new ModelsDevCatalog(options.orcHome ? { orcHome: options.orcHome } : undefined);
    const acpModelCache = new AcpModelDiskCache(options.orcHome ? { orcHome: options.orcHome } : undefined);
    this.secrets =
      options.secrets ??
      new FileSecretStore(options.orcHome, {
        senvResolver: (ref) => senvLoader.resolveCredentialSync(ref),
      });
    this.bridge = options.bridge ?? new HarnixBridge(this.secrets);
    this.domains = new DomainService(this.store);
    this.agents = new AgentService(this.store, this.secrets, this.bridge, senvLoader, catalog, {
      acpModelCache,
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    });
    this.workspace = new WorkspaceService(
      options.homeDir ? { homeDir: options.homeDir } : undefined,
    );
    this.roles = new RoleService(this.store, this.agents);
    this.delegations = new DelegationService(
      this.store,
      this.domains,
      this.roles,
      this.bridge,
      this.workspace,
      { instanceToken: this.instanceToken, staleLeaseTtlMs: this.staleLeaseTtlMs },
    );
    this.plugins = new AgentPluginRegistry();
    this.chat = new ChatService(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      this.workspace,
      this.plugins,
      this.roles,
    );
    this.planner = new PlannerService(this.store, this.domains, this.chat, this.bridge);
    this.worktrees = new WorktreeService(
      this.store,
      this.domains,
      this.planner,
      options.env ? { env: options.env } : undefined,
    );
    this.chat.setWorktrees(this.worktrees);
    const reviewOrcHome =
      options.orcHome ?? (options.homeDir ? path.join(options.homeDir, '.orc') : undefined);
    this.review = new ReviewService(
      this.store,
      this.domains,
      this.agents,
      this.roles,
      this.bridge,
      ...(reviewOrcHome ? [{ orcHome: reviewOrcHome }] : []),
    );
    this.todos = new TodoService(this.store);
    this.checkpoints = new CheckpointService(this.store, this.planner, this.todos);
    this.handoffs = new TaskHandoffService(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      this.planner,
      this.checkpoints,
      ...(options.handoffDistillTimeoutMs !== undefined
        ? [{ distillTimeoutMs: options.handoffDistillTimeoutMs }]
        : []),
    );
    this.notifications = new NotificationService(this.domains, this.handoffs);
    this.sessionRunner = new SessionRunnerService(this.store, this.chat);
    this.healthObserver = new TaskHealthObserver(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      ...(options.healthInspectTimeoutMs !== undefined
        ? [{ inspectTimeoutMs: options.healthInspectTimeoutMs }]
        : []),
    );
    this.tracker = new TaskTrackerService(this.store, this.planner, this.todos, this.checkpoints);
    this.chat.setTaskTracker(this.tracker);
    this.orchestrator = new Orchestrator(
      this.store,
      this.agents,
      this.chat,
      this.planner,
      this.checkpoints,
      this.roles,
      this.delegations,
      {
        instanceToken: this.instanceToken,
        staleLeaseTtlMs: this.staleLeaseTtlMs,
        worktrees: this.worktrees,
      },
    );
    this.backgroundTasks = new BackgroundTaskService(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      this.chat,
      this.planner,
      this.checkpoints,
      this.orchestrator,
      this.delegations,
      this.handoffs,
      this.healthObserver,
      {
        ...(options.healthInspectCooldownMs !== undefined
          ? { healthInspectCooldownMs: options.healthInspectCooldownMs }
          : {}),
        instanceToken: this.instanceToken,
        staleLeaseTtlMs: this.staleLeaseTtlMs,
        worktrees: this.worktrees,
      },
    );
    this.diagnostics = new DiagnosticsService(this.agents, this.secrets);

    this.plugins.register(createOrcControlPlugin(this));
    this.plugins.register(createTodosPlugin(this.todos, this.planner));
    this.plugins.register(createOrchestratorPlugin(this));
    this.syncActiveLocale(options.language);

    if (options.recoverOnStart) {
      this.recoverStaleRuns();
    }
  }

  /**
   * Reclaims stale role delegations and in-flight tasks left behind by crashed/dead processes.
   * Strictly checks PID liveness and lease heartbeat TTL so active runs in sibling processes are untouched.
   */
  recoverStaleRuns(): {
    readonly recoveredDelegations: number;
    readonly recoveredTaskIds: readonly string[];
    readonly recoveredSubtaskCount: number;
  } {
    const recoveredDelegations = this.store.recoverStaleRoleDelegations({
      activeIds: this.delegations.getActiveDelegationIds(),
      selfOwnerToken: this.instanceToken,
      staleTtlMs: this.staleLeaseTtlMs,
    });

    const staleTasks = this.store.listStaleInFlightTasks({
      activeTaskIds: this.backgroundTasks.getActiveTaskIds(),
      selfOwnerToken: this.instanceToken,
      staleTtlMs: this.staleLeaseTtlMs,
    });

    const recoveredTaskIds: string[] = [];
    let recoveredSubtaskCount = 0;

    for (const task of staleTasks) {
      const subtasks = this.store.listSubtasks(task.id);
      const resetKeys: string[] = [];
      for (const sub of subtasks) {
        if (sub.status === 'running' || sub.status === 'waiting_approval') {
          this.store.updateSubtask(sub.id, { status: 'ready', error: null });
          resetKeys.push(sub.key);
          recoveredSubtaskCount += 1;
        }
      }
      this.store.releaseTaskLease(task.id);
      if (canTransitionTask(task.status, 'paused') && task.status !== 'paused') {
        const reason =
          resetKeys.length > 0
            ? `Recovered after previous process exit (reset subtask(s): ${resetKeys.join(', ')})`
            : 'Recovered after previous process exit';
        this.planner.transitionTask(task.id, 'paused', {
          reason,
          actor: 'system',
        });
        const latest = this.store.getLatestTaskCheckpoint(task.id);
        this.checkpoints.saveCheckpoint(task.id, {
          stage: 'paused',
          ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
          ...(latest?.criterion ? { criterion: latest.criterion } : {}),
          decisions: latest?.decisions ?? [],
          blockers: ['Previous orc process exited unexpectedly while task was active.'],
          nextAction: 'Resume task from interrupted breakpoint.',
          contextSummary: reason,
        });
        recoveredTaskIds.push(task.id);
      }
    }

    return {
      recoveredDelegations,
      recoveredTaskIds,
      recoveredSubtaskCount,
    };
  }

  getUiPreferences(): UiPreferences {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return {
      ...DEFAULT_UI_PREFERENCES,
      ...(raw ?? {}),
      dangerGuard:
        typeof raw?.dangerGuard === 'boolean'
          ? raw.dangerGuard
          : DEFAULT_UI_PREFERENCES.dangerGuard,
      useWorktree:
        typeof raw?.useWorktree === 'boolean'
          ? raw.useWorktree
          : DEFAULT_UI_PREFERENCES.useWorktree,
      workMode: normalizeConversationMode(raw?.workMode) ?? DEFAULT_UI_PREFERENCES.workMode,
      outputMode: normalizeOutputMode(raw?.outputMode),
      language: normalizeLanguagePreference(raw?.language),
    };
  }

  getLocaleInfo(cliLang?: string): ResolvedLocaleInfo {
    const prefs = this.getUiPreferences();
    return resolveEffectiveLocale({
      ...(cliLang !== undefined ? { cliLang } : {}),
      preference: prefs.language,
    });
  }

  syncActiveLocale(cliLang?: string): ResolvedLocaleInfo {
    const info = this.getLocaleInfo(cliLang);
    setActiveLocale(info.locale);
    return info;
  }

  updateUiPreferences(patch: Partial<UiPreferences>): UiPreferences {
    const next: UiPreferences = {
      ...this.getUiPreferences(),
      ...patch,
      ...(patch.workMode !== undefined
        ? { workMode: normalizeConversationMode(patch.workMode) ?? DEFAULT_UI_PREFERENCES.workMode }
        : {}),
      ...(patch.outputMode !== undefined
        ? { outputMode: normalizeOutputMode(patch.outputMode) }
        : {}),
      ...(patch.language !== undefined
        ? { language: normalizeLanguagePreference(patch.language) }
        : {}),
    };
    this.store.setSetting(UI_PREFERENCES_KEY, next);
    if (patch.language !== undefined) {
      this.syncActiveLocale();
    }
    return next;
  }

  private closed = false;

  isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.notifications.close();
    await this.sessionRunner.cancelAll();
    await this.backgroundTasks.cancelAll();
    await this.delegations.cancelAll();
    await this.bridge.closeAll();
    this.store.close();
  }
}

export function createOrcApp(options: CreateOrcAppOptions = {}): OrcApp {
  return new OrcApp(options);
}

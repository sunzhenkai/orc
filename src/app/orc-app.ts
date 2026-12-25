import { AcpModelDiskCache } from '../adapters/acp/local-acp-models.js';
import { ModelsDevCatalog } from '../adapters/catalog/models-dev-catalog.js';
import { HarnixBridge, type AgentExecutionPort } from '../adapters/harnix/bridge.js';
import { FileSecretStore, type SecretStore } from '../adapters/secrets/secret-store.js';
import { SenvProviderLoader } from '../adapters/senv/senv-provider-loader.js';
import { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  normalizeLanguagePreference,
  resolveEffectiveLocale,
  setActiveLocale,
  type LanguagePreference,
  type ResolvedLocaleInfo,
} from '../domain/i18n.js';
import { normalizeOutputMode } from '../domain/output-mode.js';
import { DEFAULT_UI_PREFERENCES, type UiPreferences } from '../domain/types.js';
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
import { Orchestrator } from './orchestrator.js';
import { PlannerService } from './planner-service.js';
import { ReviewService } from './review-service.js';
import { RoleService } from './role-service.js';
import { TaskHandoffService } from './task-handoff-service.js';
import { TaskHealthObserver } from './task-health-observer.js';
import { TaskTrackerService } from './task-tracker-service.js';
import { TodoService } from './todo-service.js';
import { WorkspaceService } from './workspace-service.js';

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
}

export class OrcApp {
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
  readonly healthObserver: TaskHealthObserver;
  readonly tracker: TaskTrackerService;
  readonly orchestrator: Orchestrator;
  readonly backgroundTasks: BackgroundTaskService;
  readonly plugins: AgentPluginRegistry;
  readonly workspace: WorkspaceService;
  readonly diagnostics: DiagnosticsService;

  constructor(options: CreateOrcAppOptions = {}) {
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
    this.review = new ReviewService(
      this.store,
      this.domains,
      this.agents,
      this.roles,
      this.bridge,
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
      ...(options.healthInspectCooldownMs !== undefined
        ? [{ healthInspectCooldownMs: options.healthInspectCooldownMs }]
        : []),
    );
    this.diagnostics = new DiagnosticsService(this.agents, this.secrets);

    this.plugins.register(createOrcControlPlugin());
    this.plugins.register(createTodosPlugin(this.todos, this.planner));
    this.plugins.register(createOrchestratorPlugin(this));
    this.syncActiveLocale(options.language);
  }

  getUiPreferences(): UiPreferences {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return {
      ...DEFAULT_UI_PREFERENCES,
      ...(raw ?? {}),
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

  async close(): Promise<void> {
    await this.backgroundTasks.cancelAll();
    await this.delegations.cancelAll();
    await this.bridge.closeAll();
    this.store.close();
  }
}

export function createOrcApp(options: CreateOrcAppOptions = {}): OrcApp {
  return new OrcApp(options);
}

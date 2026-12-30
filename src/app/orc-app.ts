import crypto from 'node:crypto';
import path from 'node:path';
import { AcpModelDiskCache } from '../adapters/acp/local-acp-models.js';
import { ModelsDevCatalog } from '../adapters/catalog/models-dev-catalog.js';
import { GithubIssueClient } from '../adapters/github/github-issue-client.js';
import { HarnixBridge, type AgentExecutionPort } from '../adapters/harnix/bridge.js';
import { FileSecretStore, type SecretStore } from '../adapters/secrets/secret-store.js';
import { SenvProviderLoader } from '../adapters/senv/senv-provider-loader.js';
import { LEASE_STALE_TTL_MS, SqliteStore } from '../adapters/storage/sqlite-store.js';
import type { UsageAdapterDeps } from '../adapters/usage/usage-adapters.js';
import {
  normalizeLanguagePreference,
  resolveEffectiveLocale,
  setActiveLocale,
  type LanguagePreference,
  type ResolvedLocaleInfo,
} from '../domain/i18n.js';
import { normalizeOutputMode } from '../domain/output-mode.js';
import { isTaskActivelyExecuting } from '../domain/session-task-tree.js';
import {
  canTransitionWorkSession,
  clampMainOffloadElapsedMs,
  clampMainOffloadSteps,
  CREDENTIAL_HELPERS_SETTING_KEY,
  DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS,
  DEFAULT_UI_PREFERENCES,
  isMainReasoningEffort,
  isReservedCredentialScheme,
  normalizeCredentialHelpersConfig,
  normalizeDeliveryMode,
  normalizeSafeReadonlyScripts,
  normalizeSessionStyle,
  parseSecretRefScheme,
  SessionApprovalStore,
  TurnDangerGrantStore,
  validateCredentialHelperInput,
  type AgentBinding,
  type CredentialHelperConfig,
  type CredentialHelperInput,
  type CredentialHelpersConfig,
  type CredentialHelperTestResult,
  type UiPreferences,
} from '../domain/types.js';
import { createKnowledgePlugin } from '../plugins/knowledge-plugin.js';
import { createOrcControlPlugin } from '../plugins/orc-control-plugin.js';
import { AgentPluginRegistry } from '../plugins/registry.js';
import { createSessionTasksPlugin } from '../plugins/session-tasks-plugin.js';
import { createWorkSessionsPlugin } from '../plugins/work-sessions-plugin.js';
import { ActiveTurnHookRegistry } from './active-turn-hooks.js';
import { AgentService } from './agent-service.js';
import { ChatService } from './chat-service.js';
import { CheckpointService } from './checkpoint-service.js';
import { DecisionService } from './decision-service.js';
import { DelegationService } from './delegation-service.js';
import { DiagnosticsService } from './diagnostics-service.js';
import { DomainService } from './domain-service.js';
import { IssueLogService } from './issue-log-service.js';
import { KnowledgeRetrievalService } from './knowledge-retrieval-service.js';
import { KnowledgeService } from './knowledge-service.js';
import { MainSessionRunner } from './main-session-runner.js';
import { NotificationService } from './notification-service.js';
import { PostCompletionService } from './post-completion-service.js';
import { ReviewService } from './review-service.js';
import { RoleService } from './role-service.js';
import { SessionHandoffService } from './session-handoff-service.js';
import { SessionTaskService } from './session-task-service.js';
import { TaskHealthObserver } from './task-health-observer.js';
import { UsageService } from './usage-service.js';
import { UserMessageSummarizer } from './user-message-summarizer.js';
import { WorkSessionRunner } from './work-session-runner.js';
import { WorkSessionService } from './work-session-service.js';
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
  readonly githubIssueClient?: GithubIssueClient;
  readonly senvLoader?: SenvProviderLoader;
  readonly catalog?: ModelsDevCatalog;
  readonly usageAdapterDeps?: UsageAdapterDeps;
  readonly handoffDistillTimeoutMs?: number;
  readonly userMessageSummaryTimeoutMs?: number;
  readonly healthInspectTimeoutMs?: number;
  readonly healthInspectCooldownMs?: number;
  readonly decisionTimeoutMs?: number;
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
  readonly permissionApprovals: SessionApprovalStore;
  readonly turnDangerGrants: TurnDangerGrantStore;
  readonly githubIssueClient: GithubIssueClient;
  readonly turnHooks: ActiveTurnHookRegistry;
  readonly domains: DomainService;
  readonly agents: AgentService;
  readonly roles: RoleService;
  readonly decisions: DecisionService;
  readonly delegations: DelegationService;
  readonly chat: ChatService;
  readonly workSessions: WorkSessionService;
  readonly sessionTasks: SessionTaskService;
  readonly review: ReviewService;
  readonly checkpoints: CheckpointService;
  readonly handoffs: SessionHandoffService;
  readonly userMessageSummarizer: UserMessageSummarizer;
  readonly notifications: NotificationService;
  readonly healthObserver: TaskHealthObserver;
  readonly workSessionRunner: WorkSessionRunner;
  readonly mainRunner: MainSessionRunner;
  readonly plugins: AgentPluginRegistry;
  readonly workspace: WorkspaceService;
  readonly worktrees: WorktreeService;
  readonly knowledge: KnowledgeService;
  readonly knowledgeRetrieval: KnowledgeRetrievalService;
  readonly postCompletion: PostCompletionService;
  readonly issueLog: IssueLogService;
  readonly diagnostics: DiagnosticsService;
  readonly usage: UsageService;

  constructor(options: CreateOrcAppOptions = {}) {
    this.instanceToken = `inst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.staleLeaseTtlMs = options.staleLeaseTtlMs ?? LEASE_STALE_TTL_MS;
    this.store = new SqliteStore({
      ...(options.dbPath ? { dbPath: options.dbPath } : {}),
      ...(options.orcHome ? { orcHome: options.orcHome } : {}),
    });
    const senvLoader = options.senvLoader ?? new SenvProviderLoader();
    const catalog =
      options.catalog ??
      new ModelsDevCatalog(options.orcHome ? { orcHome: options.orcHome } : undefined);
    const acpModelCache = new AcpModelDiskCache(
      options.orcHome ? { orcHome: options.orcHome } : undefined,
    );
    this.secrets =
      options.secrets ??
      new FileSecretStore(options.orcHome, {
        senvResolver: (ref) => senvLoader.resolveCredentialSync(ref),
        senvAsyncResolver: (ref, opts) =>
          senvLoader.resolveCredentialAsync(ref, DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS, opts?.signal),
        getCredentialHelpers: () => this.listCredentialHelpers(),
      });
    this.bridge = options.bridge ?? new HarnixBridge(this.secrets);
    this.permissionApprovals = new SessionApprovalStore();
    this.turnDangerGrants = new TurnDangerGrantStore();
    this.githubIssueClient = options.githubIssueClient ?? new GithubIssueClient();
    this.turnHooks = new ActiveTurnHookRegistry();
    this.domains = new DomainService(this.store);
    this.knowledge = new KnowledgeService(this.store, this.secrets);
    this.agents = new AgentService(this.store, this.secrets, this.bridge, senvLoader, catalog, {
      acpModelCache,
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    });
    this.workspace = new WorkspaceService(
      options.homeDir ? { homeDir: options.homeDir } : undefined,
    );
    this.roles = new RoleService(this.store, this.agents);
    const resolvedOrcHome =
      options.orcHome ?? (options.homeDir ? path.join(options.homeDir, '.orc') : undefined);
    this.decisions = new DecisionService(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      ...(options.decisionTimeoutMs !== undefined
        ? [{ defaultTimeoutMs: options.decisionTimeoutMs }]
        : []),
    );
    this.knowledgeRetrieval = new KnowledgeRetrievalService(
      this.store,
      this.knowledge,
      this.decisions,
    );
    this.issueLog = new IssueLogService(
      this.store,
      this.domains,
      this.agents,
      this.decisions,
      ...(resolvedOrcHome ? [{ orcHome: resolvedOrcHome }] : []),
    );
    this.decisions.setIssueLog(this.issueLog);
    this.delegations = new DelegationService(
      this.store,
      this.domains,
      this.roles,
      this.bridge,
      this.workspace,
      {
        instanceToken: this.instanceToken,
        staleLeaseTtlMs: this.staleLeaseTtlMs,
        approvalStore: this.permissionApprovals,
      },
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
      this.turnHooks,
      this.decisions,
      this.issueLog,
      this.permissionApprovals,
      this.turnDangerGrants,
    );
    this.workSessions = new WorkSessionService(
      this.store,
      this.domains,
      this.chat,
      this.bridge,
      this.decisions,
    );
    this.worktrees = new WorktreeService(
      this.store,
      this.domains,
      this.workSessions,
      options.env ? { env: options.env } : undefined,
    );
    this.review = new ReviewService(
      this.store,
      this.domains,
      this.agents,
      this.roles,
      this.bridge,
      ...(resolvedOrcHome ? [{ orcHome: resolvedOrcHome }] : []),
    );
    this.sessionTasks = new SessionTaskService(
      this.store,
      this.agents,
      this.chat,
      this.workSessions,
      this.roles,
      this.delegations,
      {
        instanceToken: this.instanceToken,
        staleLeaseTtlMs: this.staleLeaseTtlMs,
        worktrees: this.worktrees,
        bridge: this.bridge,
        turnDangerGrants: this.turnDangerGrants,
        knowledgeRetrieval: this.knowledgeRetrieval,
      },
    );
    this.checkpoints = new CheckpointService(this.store, this.workSessions, this.sessionTasks);
    this.sessionTasks.setCheckpoints(this.checkpoints);
    this.handoffs = new SessionHandoffService(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      this.workSessions,
      this.checkpoints,
      {
        decisions: this.decisions,
        ...(options.handoffDistillTimeoutMs !== undefined
          ? { distillTimeoutMs: options.handoffDistillTimeoutMs }
          : {}),
      },
    );
    this.userMessageSummarizer = new UserMessageSummarizer(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      ...(options.userMessageSummaryTimeoutMs !== undefined
        ? [{ timeoutMs: options.userMessageSummaryTimeoutMs }]
        : []),
    );
    this.notifications = new NotificationService(this.domains, this.handoffs);
    this.healthObserver = new TaskHealthObserver(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      {
        decisions: this.decisions,
        ...(options.healthInspectTimeoutMs !== undefined
          ? { inspectTimeoutMs: options.healthInspectTimeoutMs }
          : {}),
      },
    );
    this.workSessionRunner = new WorkSessionRunner(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      this.chat,
      this.workSessions,
      this.checkpoints,
      this.sessionTasks,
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
        issueLog: this.issueLog,
        roles: this.roles,
        turnDangerGrants: this.turnDangerGrants,
        knowledgeRetrieval: this.knowledgeRetrieval,
      },
    );
    this.mainRunner = new MainSessionRunner(
      this.store,
      this.domains,
      this.agents,
      this.chat,
      this.workSessionRunner,
      this.decisions,
      this.issueLog,
    );
    this.postCompletion = new PostCompletionService(
      this.store,
      this.domains,
      this.workSessions,
      this.workSessionRunner,
      this.handoffs,
      this.knowledge,
      {
        githubIssueClient: this.githubIssueClient,
        issueLog: this.issueLog,
      },
    );
    this.handoffs.setShowDonePostCompletionActionsProvider(
      () => this.postCompletion.getConfig().showDoneQuickActions,
    );
    this.diagnostics = new DiagnosticsService(this.agents, this.secrets, {
      store: this.store,
      decisions: this.decisions,
      issueLog: this.issueLog,
      bridge: this.bridge,
      ...(resolvedOrcHome ? { orcHome: resolvedOrcHome } : {}),
    });
    const mergedUsageAdapterDeps: UsageAdapterDeps | undefined =
      options.usageAdapterDeps || options.homeDir
        ? {
            ...(options.homeDir ? { homeDir: options.homeDir } : {}),
            ...(options.usageAdapterDeps ?? {}),
          }
        : undefined;
    this.usage = new UsageService(
      this.store,
      this.agents,
      this.roles,
      this.decisions,
      this.secrets,
      mergedUsageAdapterDeps ? { adapterDeps: mergedUsageAdapterDeps } : undefined,
    );

    this.plugins.register(createOrcControlPlugin(this));
    this.plugins.register(createKnowledgePlugin(this));
    this.plugins.register(createSessionTasksPlugin(this.sessionTasks, this.workSessions));
    this.plugins.register(createWorkSessionsPlugin(this));
    this.workSessionRunnerUnsubscribe = this.workSessionRunner.subscribe((ev) => {
      if (ev.kind === 'cancelled') {
        this.sessionTasks.cancelActiveDispatches(ev.workSessionId);
      } else if (
        ev.kind === 'finished' &&
        (ev.event.session.status === 'cancelled' || ev.event.session.status === 'paused')
      ) {
        this.sessionTasks.cancelActiveDispatches(ev.event.session.id);
      } else if (
        ev.kind === 'finished' &&
        ev.event.outcome === 'completed' &&
        ev.event.session.status === 'done' &&
        this.workSessionRunner.consumePendingAutoWrap(ev.event.session.id)
      ) {
        const completedWs = ev.event.session;
        queueMicrotask(() => {
          if (this.closed) return;
          try {
            this.postCompletion.dispatch({
              sessionRef: completedWs.id,
              actions: ['unified'],
              ...(completedWs.originSessionId
                ? { originSessionId: completedWs.originSessionId }
                : {}),
            });
          } catch {
            // Auto unified wrap-up after confirmed delivery is best-effort
          }
        });
      }
    });
    this.syncActiveLocale(options.language);

    if (options.recoverOnStart) {
      this.recoverStaleRuns();
    }
  }

  /**
   * Reclaims stale role delegations and in-flight WorkSessions left behind by crashed processes.
   */
  recoverStaleRuns(): {
    readonly recoveredDelegations: number;
    readonly recoveredWorkSessionIds: readonly string[];
    readonly recoveredTaskCount: number;
  } {
    const recoveredDelegations = this.store.recoverStaleRoleDelegations({
      activeIds: this.delegations.getActiveDelegationIds(),
      selfOwnerToken: this.instanceToken,
      staleTtlMs: this.staleLeaseTtlMs,
    });

    const staleSessions = this.store.listStaleInFlightWorkSessions({
      activeWorkSessionIds: new Set(this.workSessionRunner.getActiveSessionIds()),
      selfOwnerToken: this.instanceToken,
      staleTtlMs: this.staleLeaseTtlMs,
    });

    const recoveredWorkSessionIds: string[] = [];
    let recoveredTaskCount = 0;

    for (const ws of staleSessions) {
      const tasks = this.store.listSessionTasks('work_session', ws.id);
      const resetKeys: string[] = [];
      for (const task of tasks) {
        if (isTaskActivelyExecuting(task)) {
          this.store.updateSessionTask(task.id, { status: 'pending', error: null });
          resetKeys.push(task.key ?? task.id);
          recoveredTaskCount += 1;
        }
      }
      this.store.releaseWorkSessionLease(ws.id);
      if (canTransitionWorkSession(ws.status, 'paused') && ws.status !== 'paused') {
        const reason =
          resetKeys.length > 0
            ? `Recovered after previous process exit (reset task(s): ${resetKeys.join(', ')})`
            : 'Recovered after previous process exit';
        this.workSessions.transitionWorkSession(ws.id, 'paused', {
          reason,
          actor: 'system',
        });
        const latest = this.store.getLatestSessionCheckpoint(ws.id);
        this.checkpoints.saveCheckpoint(ws.id, {
          stage: 'paused',
          ...(latest?.confirmedIntent ? { confirmedIntent: latest.confirmedIntent } : {}),
          ...(latest?.criterion ? { criterion: latest.criterion } : {}),
          decisions: latest?.decisions ?? [],
          blockers: ['Previous orc process exited unexpectedly while session was active.'],
          nextAction: 'Resume work session from interrupted breakpoint.',
          contextSummary: reason,
        });
        recoveredWorkSessionIds.push(ws.id);
      }
    }

    if (recoveredDelegations > 0 || recoveredWorkSessionIds.length > 0) {
      this.issueLog.recordRuntimeError({
        level: 'warn',
        source: 'process',
        code: 'STALE_RUN_RECOVERED',
        message: `Recovered stale runs after unexpected previous exit (sessions=${recoveredWorkSessionIds.length}, tasks=${recoveredTaskCount}, delegations=${recoveredDelegations})`,
        metadata: {
          recoveredDelegations,
          recoveredWorkSessionIds,
          recoveredTaskCount,
        },
      });
    }

    return {
      recoveredDelegations,
      recoveredWorkSessionIds,
      recoveredTaskCount,
    };
  }

  getUiPreferences(): UiPreferences {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return {
      ...DEFAULT_UI_PREFERENCES,
      ...(raw ?? {}),
      deliveryMode: normalizeDeliveryMode(
        raw?.deliveryMode,
        DEFAULT_UI_PREFERENCES.deliveryMode,
      ),
      dangerGuard:
        typeof raw?.dangerGuard === 'boolean'
          ? raw.dangerGuard
          : DEFAULT_UI_PREFERENCES.dangerGuard,
      safeReadonlyScripts: normalizeSafeReadonlyScripts(raw?.safeReadonlyScripts),
      useWorktree:
        typeof raw?.useWorktree === 'boolean'
          ? raw.useWorktree
          : DEFAULT_UI_PREFERENCES.useWorktree,
      defaultSessionStyle:
        normalizeSessionStyle(raw?.defaultSessionStyle) ??
        DEFAULT_UI_PREFERENCES.defaultSessionStyle,
      mainReasoningEffort: isMainReasoningEffort(raw?.mainReasoningEffort)
        ? raw.mainReasoningEffort
        : DEFAULT_UI_PREFERENCES.mainReasoningEffort,
      mainOffloadMaxReadonlySteps: clampMainOffloadSteps(
        raw?.mainOffloadMaxReadonlySteps,
        DEFAULT_UI_PREFERENCES.mainOffloadMaxReadonlySteps,
      ),
      mainOffloadMaxElapsedMs: clampMainOffloadElapsedMs(
        raw?.mainOffloadMaxElapsedMs,
        DEFAULT_UI_PREFERENCES.mainOffloadMaxElapsedMs,
      ),
      showSessionSidebar:
        typeof raw?.showSessionSidebar === 'boolean'
          ? raw.showSessionSidebar
          : DEFAULT_UI_PREFERENCES.showSessionSidebar,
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

  updateUiPreferences(
    patch: Partial<Omit<UiPreferences, 'mainBinding'>> & {
      readonly mainBinding?: AgentBinding | undefined;
    },
  ): UiPreferences {
    const current = this.getUiPreferences();
    const merged: Record<string, unknown> = {
      ...current,
      ...patch,
    };
    if ('mainBinding' in patch && patch.mainBinding === undefined) {
      delete merged['mainBinding'];
    }
    const next: UiPreferences = {
      ...(merged as unknown as UiPreferences),
      deliveryMode: normalizeDeliveryMode(
        merged['deliveryMode'],
        DEFAULT_UI_PREFERENCES.deliveryMode,
      ),
      safeReadonlyScripts: normalizeSafeReadonlyScripts(merged['safeReadonlyScripts']),
      defaultSessionStyle:
        normalizeSessionStyle(merged['defaultSessionStyle']) ??
        DEFAULT_UI_PREFERENCES.defaultSessionStyle,
      mainReasoningEffort: isMainReasoningEffort(merged['mainReasoningEffort'])
        ? merged['mainReasoningEffort']
        : DEFAULT_UI_PREFERENCES.mainReasoningEffort,
      mainOffloadMaxReadonlySteps: clampMainOffloadSteps(
        merged['mainOffloadMaxReadonlySteps'],
        DEFAULT_UI_PREFERENCES.mainOffloadMaxReadonlySteps,
      ),
      mainOffloadMaxElapsedMs: clampMainOffloadElapsedMs(
        merged['mainOffloadMaxElapsedMs'],
        DEFAULT_UI_PREFERENCES.mainOffloadMaxElapsedMs,
      ),
      outputMode: normalizeOutputMode(merged['outputMode'] as string | undefined),
      language: normalizeLanguagePreference(merged['language'] as string | undefined),
    };
    this.store.setSetting(UI_PREFERENCES_KEY, next);
    if (patch.language !== undefined) {
      this.syncActiveLocale();
    }
    return next;
  }

  listCredentialHelpers(): readonly CredentialHelperConfig[] {
    const raw = this.store.getSetting<unknown>(CREDENTIAL_HELPERS_SETTING_KEY);
    return normalizeCredentialHelpersConfig(raw).helpers;
  }

  upsertCredentialHelper(input: CredentialHelperInput): CredentialHelperConfig {
    const validated = validateCredentialHelperInput(input);
    const current = this.listCredentialHelpers();
    const next = [
      ...current.filter((h) => h.scheme !== validated.scheme),
      validated,
    ].sort((a, b) => a.scheme.localeCompare(b.scheme));
    const config: CredentialHelpersConfig = { helpers: next };
    this.store.setSetting(CREDENTIAL_HELPERS_SETTING_KEY, config);
    this.secrets.clearSecretCache?.();
    return validated;
  }

  removeCredentialHelper(schemeRaw: string): boolean {
    const scheme = schemeRaw.trim().toLowerCase();
    if (!scheme) return false;
    const current = this.listCredentialHelpers();
    const next = current.filter((h) => h.scheme !== scheme);
    if (next.length === current.length) {
      return false;
    }
    const config: CredentialHelpersConfig = { helpers: next };
    this.store.setSetting(CREDENTIAL_HELPERS_SETTING_KEY, config);
    this.secrets.clearSecretCache?.();
    return true;
  }

  async testCredentialHelper(secretRef: string): Promise<CredentialHelperTestResult> {
    const startedAt = Date.now();
    const trimmedRef = secretRef.trim();
    const scheme = parseSecretRefScheme(trimmedRef) ?? '';

    if (!scheme) {
      return {
        ok: false,
        scheme: '',
        secretRef: trimmedRef,
        latencyMs: Date.now() - startedAt,
        error: "Invalid secret reference: expected '<scheme>:<payload>'.",
      };
    }

    if (isReservedCredentialScheme(scheme)) {
      return {
        ok: false,
        scheme,
        secretRef: trimmedRef,
        latencyMs: Date.now() - startedAt,
        error: `Scheme '${scheme}' is reserved for local secrets and cannot be resolved via an external credential helper.`,
      };
    }

    const helpers = this.listCredentialHelpers();
    const isConfigured = scheme === 'senv' || helpers.some((h) => h.scheme === scheme);
    if (!isConfigured) {
      return {
        ok: false,
        scheme,
        secretRef: trimmedRef,
        latencyMs: Date.now() - startedAt,
        error: `No credential helper registered for scheme '${scheme}'. Register one with 'orc secret helper add ${scheme} --command <bin> -- ...'.`,
      };
    }

    try {
      const value = await this.secrets.resolveSecretAsync(trimmedRef, { bypassCache: true });
      const latencyMs = Date.now() - startedAt;
      if (!value) {
        return {
          ok: false,
          scheme,
          secretRef: trimmedRef,
          latencyMs,
          error: `Credential helper '${scheme}' returned an empty secret.`,
        };
      }
      return {
        ok: true,
        scheme,
        secretRef: trimmedRef,
        length: value.length,
        latencyMs,
      };
    } catch (err) {
      return {
        ok: false,
        scheme,
        secretRef: trimmedRef,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private closed = false;
  private workSessionRunnerUnsubscribe: (() => void) | undefined;

  isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.workSessionRunnerUnsubscribe?.();
    this.workSessionRunnerUnsubscribe = undefined;
    this.userMessageSummarizer.close();
    this.workSessions.close();
    this.notifications.close();
    this.turnHooks.clearAll();
    await this.mainRunner.cancelAll();
    await this.workSessionRunner.cancelAll();
    this.sessionTasks.close();
    await this.delegations.cancelAll();
    await this.decisions.close();
    await this.bridge.closeAll();
    this.store.close();
  }
}

export function createOrcApp(options: CreateOrcAppOptions = {}): OrcApp {
  return new OrcApp(options);
}

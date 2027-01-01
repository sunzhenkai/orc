import crypto from 'node:crypto';
import path from 'node:path';
import { AcpModelDiskCache } from '../adapters/acp/local-acp-models.js';
import { ModelsDevCatalog } from '../adapters/catalog/models-dev-catalog.js';
import { GithubIssueClient } from '../adapters/github/github-issue-client.js';
import { HarnixBridge, type AgentExecutionPort } from '../adapters/harnix/bridge.js';
import { McpClientManager } from '../adapters/mcp/mcp-client-manager.js';
import { FileSecretStore, type SecretStore } from '../adapters/secrets/secret-store.js';
import { SenvProviderLoader } from '../adapters/senv/senv-provider-loader.js';
import { LEASE_STALE_TTL_MS, SqliteStore } from '../adapters/storage/sqlite-store.js';
import type { SyncTransport } from '../adapters/sync/http-sync-client.js';
import type { UsageAdapterDeps } from '../adapters/usage/usage-adapters.js';
import {
  normalizeLanguagePreference,
  resolveEffectiveLocale,
  setActiveLocale,
  type LanguagePreference,
  type ResolvedLocaleInfo,
} from '../domain/i18n.js';
import {
  resolveContextBudgetEnabled,
  resolveEfficiencyFlags,
  resolveHistoryCompactEnabled,
  resolvePromptSlimEnabled,
  resolveShortTaskFastPathEnabled,
  resolveStablePromptPrefixEnabled,
  resolveTieredToolsEnabled,
  resolveToolSchemaSlimEnabled,
  type EfficiencyFlags,
  type EfficiencyFlagsOverride,
} from '../domain/efficiency-flags.js';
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
  type Domain,
  type DomainPolicyPatch,
  type UiPreferences,
} from '../domain/types.js';
import {
  collectBoundRawMcpToolsForDomain,
} from '../domain/capability-bindings.js';
import {
  EXTERNAL_MCP_SERVERS_SETTING_KEY,
  normalizeExternalMcpConfig,
  validateExternalMcpProfileInput,
  validateExternalMcpServerInput,
  type ExternalMcpConfig,
  type ExternalMcpProfileConfig,
  type ExternalMcpProfileInput,
  type ExternalMcpServerConfig,
  type ExternalMcpServerInput,
} from '../domain/external-mcp.js';
import {
  normalizeSkillPoliciesConfig,
  SKILL_POLICIES_SETTING_KEY,
  validateSkillActivationPolicyInput,
  type SkillActivationPolicy,
  type SkillActivationPolicyInput,
  type SkillPoliciesConfig,
} from '../domain/skill-policy.js';
import { createCapabilityPlugin } from '../plugins/capability-plugin.js';
import { createExternalMcpPlugin } from '../plugins/external-mcp-plugin.js';
import { createKnowledgePlugin } from '../plugins/knowledge-plugin.js';
import { createOrcControlPlugin } from '../plugins/orc-control-plugin.js';
import {
  AgentPluginRegistry,
  registerBuiltInReadOnlySymbolTools,
} from '../plugins/registry.js';
import { createSessionTasksPlugin } from '../plugins/session-tasks-plugin.js';
import { createWorkSessionsPlugin } from '../plugins/work-sessions-plugin.js';
import { ActiveTurnHookRegistry } from './active-turn-hooks.js';
import { AgentService } from './agent-service.js';
import { CapabilityService } from './capability-service.js';
import { ChatService } from './chat-service.js';
import { CheckpointService } from './checkpoint-service.js';
import { ConfigAuditService } from './config-audit-service.js';
import { DecisionService } from './decision-service.js';
import { DelegationService } from './delegation-service.js';
import { DiagnosticsService } from './diagnostics-service.js';
import { DomainService } from './domain-service.js';
import { IssueLogService } from './issue-log-service.js';
import { KnowledgeRetrievalService } from './knowledge-retrieval-service.js';
import { KnowledgeService } from './knowledge-service.js';
import { LifecycleHookService } from './lifecycle-hook-service.js';
import { MainSessionRunner } from './main-session-runner.js';
import {
  formatMutationScope,
  formatMutationScopeTag,
  resolveMutationScope,
  type MutationScope,
  type MutationScopeOptions,
} from './mutation-scope.js';
import { NotificationService } from './notification-service.js';
import { PostCompletionService } from './post-completion-service.js';
import { PromptService } from './prompt-service.js';
import { QuickPromptService } from './quick-prompt-service.js';
import { ReviewService } from './review-service.js';
import { RoleService } from './role-service.js';
import { SessionHandoffService } from './session-handoff-service.js';
import { SessionTaskService, type StandardCheckProcessRunner } from './session-task-service.js';
import { SyncService, type SyncServiceOptions } from './sync-service.js';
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
  readonly syncTransport?: SyncTransport;
  readonly syncOptions?: Omit<SyncServiceOptions, 'orcHome' | 'env' | 'client'>;
  readonly usageAdapterDeps?: UsageAdapterDeps;
  readonly handoffDistillTimeoutMs?: number;
  readonly immediateHandoffGraceMs?: number;
  readonly userMessageSummaryTimeoutMs?: number;
  readonly healthInspectTimeoutMs?: number;
  readonly healthInspectCooldownMs?: number;
  readonly decisionTimeoutMs?: number;
  readonly shortTaskPreflightTimeoutMs?: number;
  readonly recoverOnStart?: boolean;
  readonly staleLeaseTtlMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly efficiencyFlags?: EfficiencyFlagsOverride;
  readonly standardCheckProcessRunner?: StandardCheckProcessRunner;
}

export class OrcApp {
  readonly instanceToken: string;
  readonly staleLeaseTtlMs: number;
  readonly efficiencyFlags: EfficiencyFlags;
  private readonly runtimeEnv: Readonly<Record<string, string | undefined>> | undefined;
  private cliLanguageOverride: string | undefined;
  readonly store: SqliteStore;
  readonly secrets: SecretStore;
  readonly mcpClients: McpClientManager;
  readonly bridge: AgentExecutionPort;
  readonly permissionApprovals: SessionApprovalStore;
  readonly turnDangerGrants: TurnDangerGrantStore;
  readonly githubIssueClient: GithubIssueClient;
  readonly turnHooks: ActiveTurnHookRegistry;
  readonly domains: DomainService;
  readonly configAudit: ConfigAuditService;
  readonly prompts: PromptService;
  readonly quickPrompts: QuickPromptService;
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
  readonly capabilities: CapabilityService;
  readonly lifecycleHooks: LifecycleHookService;
  readonly knowledgeRetrieval: KnowledgeRetrievalService;
  readonly postCompletion: PostCompletionService;
  readonly issueLog: IssueLogService;
  readonly diagnostics: DiagnosticsService;
  readonly usage: UsageService;
  readonly sync: SyncService;

  constructor(options: CreateOrcAppOptions = {}) {
    this.instanceToken = `inst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.staleLeaseTtlMs = options.staleLeaseTtlMs ?? LEASE_STALE_TTL_MS;
    this.runtimeEnv = options.env;
    this.cliLanguageOverride = options.language;
    this.efficiencyFlags = resolveEfficiencyFlags({
      env: options.env ?? process.env,
      ...(options.efficiencyFlags ? { overrides: options.efficiencyFlags } : {}),
    });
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
    this.configAudit = new ConfigAuditService(this.store, {
      onMutated: () => {
        this.secrets.clearSecretCache?.();
        void this.mcpClients.invalidateAll().catch(() => {});
        try {
          this.syncActiveLocale(this.cliLanguageOverride);
        } catch {
          // Non-fatal locale sync
        }
      },
    });
    this.prompts = new PromptService(this.store, this.domains);
    this.quickPrompts = new QuickPromptService(this.store);
    this.mcpClients = new McpClientManager({
      getConfig: () => this.getExternalMcpConfig(),
      secrets: this.secrets,
    });
    const resolvedOrcHome =
      options.orcHome ?? (options.homeDir ? path.join(options.homeDir, '.orc') : undefined);
    const capabilityLedgerDbPath =
      options.dbPath === ':memory:'
        ? ':memory:'
        : options.orcHome
          ? path.join(options.orcHome, 'capability-ledger.db')
          : options.dbPath
            ? path.join(path.dirname(options.dbPath), 'capability-ledger.db')
            : resolvedOrcHome
              ? path.join(resolvedOrcHome, 'capability-ledger.db')
              : undefined;
    this.capabilities = new CapabilityService(this.store, {
      ...(capabilityLedgerDbPath ? { ledgerDbPath: capabilityLedgerDbPath } : {}),
      ...(resolvedOrcHome ? { orcHome: resolvedOrcHome } : {}),
      workerId: this.instanceToken,
      mcpClients: this.mcpClients,
      getExternalMcpConfig: () => this.getExternalMcpConfig(),
    });
    this.knowledge = new KnowledgeService(this.store, this.secrets, {
      mcpToolCaller: this.mcpClients.asKnowledgeToolCaller(),
      getKnowledgeBinding: (domainSlug) =>
        this.capabilities.getKnowledgeBinding(domainSlug)?.binding,
      resolveKnowledgeBinding: (input) => this.capabilities.resolveKnowledgeBinding(input),
    });
    this.lifecycleHooks = new LifecycleHookService(this.store, this.secrets);
    this.capabilities.setKnowledgeService(this.knowledge);
    this.capabilities.setLifecycleHooks(this.lifecycleHooks);
    this.agents = new AgentService(this.store, this.secrets, this.bridge, senvLoader, catalog, {
      acpModelCache,
      domains: this.domains,
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    });
    this.workspace = new WorkspaceService({
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      getSkillPolicies: () => this.getSkillPoliciesConfig(),
    });
    this.roles = new RoleService(this.store, this.agents, {
      prompts: this.prompts,
      domains: this.domains,
    });
    this.decisions = new DecisionService(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      {
        roles: this.roles,
        prompts: this.prompts,
        ...(options.decisionTimeoutMs !== undefined
          ? { defaultTimeoutMs: options.decisionTimeoutMs }
          : {}),
      },
    );
    this.knowledgeRetrieval = new KnowledgeRetrievalService(
      this.store,
      this.knowledge,
      this.decisions,
      {
        getDomainKnowledgeRetrievalPolicy: (domainSlug) => {
          const domain = domainSlug ? this.domains.get(domainSlug) : this.domains.getActive();
          return domain?.policy?.knowledgeRetrieval;
        },
        getKnowledgeBindingSummary: (domainSlug) =>
          this.capabilities.getKnowledgeBinding(domainSlug),
        ...(options.env ? { env: options.env } : {}),
      },
    );
    this.issueLog = new IssueLogService(
      this.store,
      this.domains,
      this.agents,
      this.decisions,
      ...(resolvedOrcHome ? [{ orcHome: resolvedOrcHome }] : []),
    );
    this.decisions.setIssueLog(this.issueLog);
    this.mcpClients.setIssueLog(this.issueLog);
    this.lifecycleHooks.setIssueLog(this.issueLog);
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
        issueLog: this.issueLog,
        prompts: this.prompts,
      },
    );
    this.plugins = new AgentPluginRegistry(options.env ? { env: options.env } : undefined);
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
      {
        prompts: this.prompts,
        ...(options.env ? { env: options.env } : {}),
        ...(options.shortTaskPreflightTimeoutMs !== undefined
          ? { preflightTimeoutMs: options.shortTaskPreflightTimeoutMs }
          : {}),
      },
    );
    this.chat.setMcpClients(this.mcpClients);
    this.chat.setLifecycleHooks(this.lifecycleHooks);
    this.chat.setCapabilities(this.capabilities);
    this.workSessions = new WorkSessionService(
      this.store,
      this.domains,
      this.chat,
      this.bridge,
      this.decisions,
      this.prompts,
    );
    this.delegations.setWorkSessions(this.workSessions);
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
      {
        ...(resolvedOrcHome ? { orcHome: resolvedOrcHome } : {}),
        issueLog: this.issueLog,
        prompts: this.prompts,
      },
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
        efficiencyFlags: this.efficiencyFlags,
        issueLog: this.issueLog,
        ...(options.env ? { env: options.env } : {}),
        ...(options.shortTaskPreflightTimeoutMs !== undefined
          ? { preflightTimeoutMs: options.shortTaskPreflightTimeoutMs }
          : {}),
        ...(options.standardCheckProcessRunner
          ? { standardCheckProcessRunner: options.standardCheckProcessRunner }
          : {}),
      },
    );
    this.checkpoints = new CheckpointService(this.store, this.workSessions, this.sessionTasks);
    this.sessionTasks.setCheckpoints(this.checkpoints);
    this.worktrees.setActiveTaskBlockerProvider((workSessionId) =>
      this.sessionTasks.getActiveWorktreeBlockers(workSessionId),
    );
    this.workSessions.attachVerificationEvidenceProvider({
      getTaskOutcomeHint: (taskId) => {
        const decision = this.sessionTasks.getTaskOutcomeDecision(taskId);
        if (!decision) return undefined;
        return {
          ...(decision.reviewVerdict ? { reviewVerdict: decision.reviewVerdict } : {}),
          ...(decision.blockingFindings ? { blockingFindings: decision.blockingFindings } : {}),
          ...(decision.errorCategory ? { errorCategory: decision.errorCategory } : {}),
        };
      },
    });
    this.handoffs = new SessionHandoffService(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      this.workSessions,
      this.checkpoints,
      {
        decisions: this.decisions,
        roles: this.roles,
        prompts: this.prompts,
        efficiencyFlags: this.efficiencyFlags,
        ...(options.handoffDistillTimeoutMs !== undefined
          ? { distillTimeoutMs: options.handoffDistillTimeoutMs }
          : {}),
        ...(options.immediateHandoffGraceMs !== undefined
          ? { immediateHandoffGraceMs: options.immediateHandoffGraceMs }
          : {}),
        ...(options.env ? { env: options.env } : {}),
      },
    );
    this.userMessageSummarizer = new UserMessageSummarizer(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      {
        roles: this.roles,
        prompts: this.prompts,
        ...(options.userMessageSummaryTimeoutMs !== undefined
          ? { timeoutMs: options.userMessageSummaryTimeoutMs }
          : {}),
      },
    );
    this.notifications = new NotificationService(this.domains, this.handoffs);
    this.healthObserver = new TaskHealthObserver(
      this.store,
      this.domains,
      this.agents,
      this.bridge,
      {
        decisions: this.decisions,
        roles: this.roles,
        prompts: this.prompts,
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
        efficiencyFlags: this.efficiencyFlags,
        ...(options.env ? { env: options.env } : {}),
        ...(options.shortTaskPreflightTimeoutMs !== undefined
          ? { preflightTimeoutMs: options.shortTaskPreflightTimeoutMs }
          : {}),
      },
    );
    this.handoffs.setIsSessionRunningProvider((wsId) => this.workSessionRunner.isRunning(wsId));
    this.mainRunner = new MainSessionRunner(
      this.store,
      this.domains,
      this.agents,
      this.chat,
      this.workSessionRunner,
      this.decisions,
      this.issueLog,
      this.roles,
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
        capabilities: this.capabilities,
      },
    );
    this.handoffs.setShowDonePostCompletionActionsProvider((domainId) => {
      const domain = domainId ? this.domains.getById(domainId) : undefined;
      return this.domains.resolveEffectivePolicy(domain).postCompletion.enabled;
    });
    this.diagnostics = new DiagnosticsService(this.agents, this.secrets, {
      store: this.store,
      decisions: this.decisions,
      issueLog: this.issueLog,
      bridge: this.bridge,
      roles: this.roles,
      prompts: this.prompts,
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
      {
        ...(mergedUsageAdapterDeps ? { adapterDeps: mergedUsageAdapterDeps } : {}),
        ...(options.env ? { env: options.env } : {}),
      },
    );
    this.sync = new SyncService(this.store, this.secrets, {
      ...(options.syncOptions ?? {}),
      ...(resolvedOrcHome ? { orcHome: resolvedOrcHome } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.syncTransport ? { client: options.syncTransport } : {}),
      onRuntimeWarning: (message) => {
        options.syncOptions?.onRuntimeWarning?.(message);
        try {
          this.issueLog.recordRuntimeError({
            level: 'warn',
            source: 'other',
            message,
          });
        } catch {
          // Never allow logging failure to affect sync or local workflows
        }
      },
    });

    this.plugins.register(createOrcControlPlugin(this));
    this.plugins.register(createKnowledgePlugin(this));
    this.plugins.register(createCapabilityPlugin(this));
    this.plugins.register(createExternalMcpPlugin(this));
    this.plugins.register(createSessionTasksPlugin(this.sessionTasks, this.workSessions));
    this.plugins.register(createWorkSessionsPlugin(this));
    registerBuiltInReadOnlySymbolTools(this.plugins, {
      ...(options.env ? { env: options.env } : {}),
    });
    this.workSessionServiceUnsubscribe = this.workSessions.subscribe((ev) => {
      if (this.closed) return;
      this.sync.scheduleAutoSync(`work_session:${ev.kind}`);
    });

    this.handoffLifecycleUnsubscribe = this.handoffs.subscribe((ev) => {
      if (this.closed || ev.kind !== 'created') return;
      this.sync.scheduleAutoSync('handoff:created');
      const domain = this.store.getDomainById(ev.handoff.domainId);
      this.lifecycleHooks.emit({
        event: 'handoff.created',
        occurredAt: ev.handoff.createdAt,
        ...(domain?.slug ? { domainSlug: domain.slug } : {}),
        workSessionId: ev.handoff.workSessionId,
        sessionCode: ev.handoff.sessionCode,
        handoffId: ev.handoff.id,
        outcome: ev.handoff.outcome,
        headline: ev.handoff.headline,
        summary: ev.handoff.summaryMarkdown,
      });
    });

    this.workSessionRunnerUnsubscribe = this.workSessionRunner.subscribe((ev) => {
      if (ev.kind === 'waiting') {
        this.sync.scheduleAutoSync('runner:waiting');
        const domain = this.store.getDomainById(ev.session.domainId);
        this.lifecycleHooks.emit({
          event: 'session.waiting',
          occurredAt: new Date().toISOString(),
          ...(domain?.slug ? { domainSlug: domain.slug } : {}),
          workSessionId: ev.session.id,
          sessionCode: ev.session.code,
          status: ev.session.status,
          headline: ev.session.title,
          ...(ev.reason ? { summary: ev.reason } : {}),
        });
        return;
      }
      if (ev.kind === 'cancelled') {
        this.sync.scheduleAutoSync('runner:cancelled');
        this.sessionTasks.cancelActiveDispatches(ev.workSessionId);
        this.capabilities.cancelSessionWriteIntents(ev.workSessionId, 'WorkSession cancelled');
        const ws = this.store.getWorkSessionById(ev.workSessionId);
        const domain = ws ? this.store.getDomainById(ws.domainId) : undefined;
        this.lifecycleHooks.emit({
          event: 'session.finished',
          occurredAt: new Date().toISOString(),
          ...(domain?.slug ? { domainSlug: domain.slug } : {}),
          workSessionId: ev.workSessionId,
          sessionCode: ev.sessionCode,
          status: 'cancelled',
          outcome: 'cancelled',
          ...(ws?.title ? { headline: ws.title } : {}),
        });
      } else if (ev.kind === 'finished') {
        this.sync.scheduleAutoSync('runner:finished');
        const domain = this.store.getDomainById(ev.event.session.domainId);
        this.lifecycleHooks.emit({
          event: 'session.finished',
          occurredAt: new Date().toISOString(),
          ...(domain?.slug ? { domainSlug: domain.slug } : {}),
          workSessionId: ev.event.session.id,
          sessionCode: ev.event.session.code,
          status: ev.event.session.status,
          outcome: ev.event.outcome,
          headline: ev.event.session.title,
          ...(ev.event.summary ? { summary: ev.event.summary } : {}),
          ...(ev.event.error ? { error: ev.event.error } : {}),
          metadata: { durationMs: ev.event.durationMs },
        });
        if (ev.event.session.status === 'cancelled' || ev.event.session.status === 'paused') {
          this.sessionTasks.cancelActiveDispatches(ev.event.session.id);
        } else if (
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
      }
    });
    this.syncActiveLocale(options.language);
    this.domains.subscribe(() => {
      if (!this.closed) {
        this.syncActiveLocale(this.cliLanguageOverride);
      }
    });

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
    readonly recoveredRunCount: number;
  } {
    const recoveredDelegations = this.store.recoverStaleRoleDelegations({
      activeIds: this.delegations.getActiveDelegationIds(),
      selfOwnerToken: this.instanceToken,
      staleTtlMs: this.staleLeaseTtlMs,
    });

    const activeWorkSessionIds = new Set<string>([
      ...this.workSessionRunner.getActiveSessionIds(),
      ...this.sessionTasks.getActiveDispatchWorkSessionIds(),
    ]);
    const localDeviceId = this.sync.getConfig()?.deviceId;
    const staleSessions = this.store.listStaleInFlightWorkSessions({
      activeWorkSessionIds,
      selfOwnerToken: this.instanceToken,
      staleTtlMs: this.staleLeaseTtlMs,
      ...(localDeviceId ? { localDeviceId } : {}),
    });

    const recoveredWorkSessionIds: string[] = [];
    let recoveredTaskCount = 0;

    for (const ws of staleSessions) {
      const tasks = this.store.listSessionTasks('work_session', ws.id);
      const resetKeys: string[] = [];
      for (const task of tasks) {
        if (isTaskActivelyExecuting(task)) {
          this.store.updateSessionTask(task.id, {
            status: 'pending',
            error: null,
            permissionDenials: null,
          });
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

    const recoveredRunCount = this.store.recoverStaleRuns({
      activeWorkSessionIds,
      selfOwnerToken: this.instanceToken,
      staleTtlMs: this.staleLeaseTtlMs,
    });

    if (recoveredDelegations > 0 || recoveredWorkSessionIds.length > 0 || recoveredRunCount > 0) {
      this.issueLog.recordRuntimeError({
        level: 'warn',
        source: 'process',
        code: 'STALE_RUN_RECOVERED',
        message: `Recovered stale runs after unexpected previous exit (sessions=${recoveredWorkSessionIds.length}, tasks=${recoveredTaskCount}, delegations=${recoveredDelegations}, runs=${recoveredRunCount})`,
        metadata: {
          recoveredDelegations,
          recoveredWorkSessionIds,
          recoveredTaskCount,
          recoveredRunCount,
        },
      });
    }

    return {
      recoveredDelegations,
      recoveredWorkSessionIds,
      recoveredTaskCount,
      recoveredRunCount,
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

  getLocaleInfo(cliLang?: string, domainOrSlug?: Domain | string): ResolvedLocaleInfo {
    const prefs = this.getUiPreferences();
    let domainLanguage: LanguagePreference | undefined;
    try {
      const domain =
        typeof domainOrSlug === 'object' && domainOrSlug !== null
          ? domainOrSlug
          : domainOrSlug !== undefined
            ? this.domains.get(domainOrSlug)
            : this.domains.getActive();
      domainLanguage = domain?.policy?.session?.language;
    } catch {
      // Non-fatal fallback to global preference
    }
    return resolveEffectiveLocale({
      ...(cliLang !== undefined ? { cliLang } : {}),
      preference: domainLanguage ?? prefs.language,
    });
  }

  syncActiveLocale(cliLang?: string, domainOrSlug?: Domain | string): ResolvedLocaleInfo {
    if (cliLang !== undefined) {
      this.cliLanguageOverride = cliLang;
    }
    const info = this.getLocaleInfo(cliLang ?? this.cliLanguageOverride, domainOrSlug);
    setActiveLocale(info.locale);
    return info;
  }

  resolveMutationScope(opts?: MutationScopeOptions): MutationScope {
    return resolveMutationScope(this.domains, opts);
  }

  getEffectiveUiPreferences(domainOrSlug?: Domain | string): UiPreferences {
    const base = this.getUiPreferences();
    const effective = this.domains.resolveEffectivePolicy(domainOrSlug);
    return {
      ...base,
      deliveryMode: normalizeDeliveryMode(effective.delivery.mode, base.deliveryMode),
      permissionMode: effective.safety.permissionMode,
      dangerGuard: effective.safety.dangerGuard,
      useWorktree: effective.safety.useWorktree,
      ...(effective.safety.safeReadonlyScripts !== undefined
        ? { safeReadonlyScripts: effective.safety.safeReadonlyScripts }
        : {}),
      ...(effective.session.mainBinding ? { mainBinding: effective.session.mainBinding } : {}),
      mainReasoningEffort: effective.session.mainReasoningEffort,
      reasoningEffort: effective.session.reasoningEffort,
      defaultSessionStyle: effective.session.defaultSessionStyle,
      outputMode: effective.session.outputMode,
      language: effective.session.language,
      injectWorkspaceContext: effective.session.injectWorkspaceContext,
      mainOffloadMaxReadonlySteps: effective.session.mainOffloadMaxReadonlySteps,
      mainOffloadMaxElapsedMs: effective.session.mainOffloadMaxElapsedMs,
    };
  }

  updateScopedPreferences(
    patch: Partial<Omit<UiPreferences, 'mainBinding'>> & {
      readonly mainBinding?: AgentBinding | null | undefined;
    },
    scopeOpts?: MutationScopeOptions,
  ): {
    readonly scope: MutationScope;
    readonly preferences: UiPreferences;
    readonly domain?: Domain;
  } {
    const scope = this.resolveMutationScope(scopeOpts);
    if (scope.kind === 'global') {
      const { mainBinding, ...rest } = patch;
      const globalPatch: Partial<Omit<UiPreferences, 'mainBinding'>> & {
        readonly mainBinding?: AgentBinding | undefined;
      } = {
        ...rest,
        ...('mainBinding' in patch ? { mainBinding: mainBinding ?? undefined } : {}),
      };
      return {
        scope,
        preferences: this.updateUiPreferences(globalPatch),
      };
    }

    const domain = scope.domain;
    const sessionPatch: Record<string, unknown> = {};
    const safetyPatch: Record<string, unknown> = {};
    const deliveryPatch: Record<string, unknown> = {};
    const rolesPatch: Record<string, unknown> = {};

    if ('mainBinding' in patch) {
      if (patch.mainBinding === undefined || patch.mainBinding === null) {
        sessionPatch['mainBinding'] = null;
        rolesPatch['main'] = { binding: null };
      } else {
        const { permissionMode: _ignoredPerm, ...rest } = patch.mainBinding;
        const effectiveMainEffort =
          patch.mainReasoningEffort ?? domain.policy?.session?.mainReasoningEffort;
        const syncedBinding: AgentBinding = {
          ...rest,
          ...(effectiveMainEffort && effectiveMainEffort !== 'inherit' && !rest.reasoningEffort
            ? { reasoningEffort: effectiveMainEffort }
            : {}),
        };
        sessionPatch['mainBinding'] = rest;
        rolesPatch['main'] = { binding: syncedBinding };
      }
    } else if (patch.mainReasoningEffort !== undefined) {
      const existingMainBinding =
        domain.policy?.roles?.main?.binding ?? domain.policy?.session?.mainBinding;
      if (existingMainBinding) {
        const { reasoningEffort: _ignoredEffort, ...rest } = existingMainBinding;
        const syncedBinding: AgentBinding =
          patch.mainReasoningEffort === 'inherit'
            ? rest
            : { ...rest, reasoningEffort: patch.mainReasoningEffort };
        rolesPatch['main'] = { binding: syncedBinding };
      }
    }

    if (patch.mainReasoningEffort !== undefined) {
      sessionPatch['mainReasoningEffort'] = patch.mainReasoningEffort;
    }
    if (patch.reasoningEffort !== undefined) {
      sessionPatch['reasoningEffort'] = patch.reasoningEffort;
    }
    if (patch.defaultSessionStyle !== undefined) {
      sessionPatch['defaultSessionStyle'] = patch.defaultSessionStyle;
    }
    if (patch.outputMode !== undefined) {
      sessionPatch['outputMode'] = normalizeOutputMode(patch.outputMode);
    }
    if (patch.language !== undefined) {
      sessionPatch['language'] = normalizeLanguagePreference(patch.language);
    }
    if (patch.injectWorkspaceContext !== undefined) {
      sessionPatch['injectWorkspaceContext'] = patch.injectWorkspaceContext;
    }
    if (patch.mainOffloadMaxReadonlySteps !== undefined) {
      sessionPatch['mainOffloadMaxReadonlySteps'] = clampMainOffloadSteps(
        patch.mainOffloadMaxReadonlySteps,
        DEFAULT_UI_PREFERENCES.mainOffloadMaxReadonlySteps,
      );
    }
    if (patch.mainOffloadMaxElapsedMs !== undefined) {
      sessionPatch['mainOffloadMaxElapsedMs'] = clampMainOffloadElapsedMs(
        patch.mainOffloadMaxElapsedMs,
        DEFAULT_UI_PREFERENCES.mainOffloadMaxElapsedMs,
      );
    }

    if (patch.useWorktree !== undefined) {
      safetyPatch['useWorktree'] = patch.useWorktree;
    }
    if (patch.permissionMode !== undefined) {
      safetyPatch['permissionMode'] = patch.permissionMode;
    }
    if (patch.dangerGuard !== undefined) {
      safetyPatch['dangerGuard'] = patch.dangerGuard;
    }
    if (patch.safeReadonlyScripts !== undefined) {
      safetyPatch['safeReadonlyScripts'] = normalizeSafeReadonlyScripts(patch.safeReadonlyScripts);
    }

    if (patch.deliveryMode !== undefined) {
      deliveryPatch['mode'] = normalizeDeliveryMode(
        patch.deliveryMode,
        DEFAULT_UI_PREFERENCES.deliveryMode,
      );
    }

    const policyPatch: Record<string, unknown> = {};
    if (Object.keys(sessionPatch).length > 0) policyPatch['session'] = sessionPatch;
    if (Object.keys(safetyPatch).length > 0) policyPatch['safety'] = safetyPatch;
    if (Object.keys(deliveryPatch).length > 0) policyPatch['delivery'] = deliveryPatch;
    if (Object.keys(rolesPatch).length > 0) policyPatch['roles'] = rolesPatch;

    const updatedDomain =
      Object.keys(policyPatch).length > 0
        ? this.domains.updatePolicy(domain.slug, policyPatch as DomainPolicyPatch)
        : domain;

    if (patch.language !== undefined) {
      this.syncActiveLocale(this.cliLanguageOverride, updatedDomain);
    }

    return {
      scope: { kind: 'domain', domain: updatedDomain },
      preferences: this.getEffectiveUiPreferences(updatedDomain),
      domain: updatedDomain,
    };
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
    if ('mainBinding' in patch) {
      if (patch.mainBinding === undefined) {
        this.roles.setRoleBinding('main', null, { global: true, skipValidation: true });
      } else {
        const { permissionMode: _ignoredPerm, ...rest } = patch.mainBinding;
        const syncedBinding: AgentBinding = {
          ...rest,
          ...(next.mainReasoningEffort !== 'inherit' && !rest.reasoningEffort
            ? { reasoningEffort: next.mainReasoningEffort }
            : {}),
        };
        this.roles.setRoleBinding('main', syncedBinding, { global: true, skipValidation: true });
      }
    } else if (patch.mainReasoningEffort !== undefined) {
      const existingMain = this.roles.getRoleProfile('main');
      if (existingMain?.binding) {
        const { reasoningEffort: _ignoredEffort, ...rest } = existingMain.binding;
        const syncedBinding: AgentBinding =
          next.mainReasoningEffort === 'inherit'
            ? rest
            : { ...rest, reasoningEffort: next.mainReasoningEffort };
        this.roles.setRoleBinding('main', syncedBinding, { global: true, skipValidation: true });
      }
    }
    if (patch.language !== undefined) {
      this.syncActiveLocale(this.cliLanguageOverride);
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

  getExternalMcpConfig(): ExternalMcpConfig {
    const raw = this.store.getSetting<unknown>(EXTERNAL_MCP_SERVERS_SETTING_KEY);
    return normalizeExternalMcpConfig(raw);
  }

  getExcludedExternalMcpTools(domainSlug: string): ReadonlySet<string> {
    return collectBoundRawMcpToolsForDomain(
      this.capabilities.getBindingsConfig(),
      this.getExternalMcpConfig(),
      domainSlug,
    );
  }

  private saveExternalMcpConfig(config: ExternalMcpConfig): void {
    this.store.setSetting(EXTERNAL_MCP_SERVERS_SETTING_KEY, config);
  }

  listExternalMcpServers(): readonly ExternalMcpServerConfig[] {
    return this.getExternalMcpConfig().servers;
  }

  async upsertExternalMcpServer(input: ExternalMcpServerInput): Promise<ExternalMcpServerConfig> {
    const validated = validateExternalMcpServerInput(input);
    const current = this.getExternalMcpConfig();
    const existing = current.servers.find((s) => s.id === validated.id);
    const saved: ExternalMcpServerConfig = {
      ...validated,
      ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
      updatedAt: new Date().toISOString(),
    };
    const nextServers = [
      ...current.servers.filter((s) => s.id !== saved.id),
      saved,
    ].sort((a, b) => a.id.localeCompare(b.id));
    this.saveExternalMcpConfig({
      servers: nextServers,
      profiles: current.profiles,
    });
    await this.mcpClients.invalidateServer(saved.id);
    return saved;
  }

  async removeExternalMcpServer(serverIdRaw: string): Promise<boolean> {
    const id = serverIdRaw.trim().toLowerCase();
    if (!id) return false;
    const current = this.getExternalMcpConfig();
    const nextServers = current.servers.filter((s) => s.id !== id);
    if (nextServers.length === current.servers.length) {
      return false;
    }
    this.saveExternalMcpConfig({
      servers: nextServers,
      profiles: current.profiles,
    });
    await this.mcpClients.invalidateServer(id);
    return true;
  }

  listExternalMcpProfiles(): readonly ExternalMcpProfileConfig[] {
    return this.getExternalMcpConfig().profiles;
  }

  upsertExternalMcpProfile(input: ExternalMcpProfileInput): ExternalMcpProfileConfig {
    const validated = validateExternalMcpProfileInput(input);
    const current = this.getExternalMcpConfig();
    const nextProfiles = [
      ...current.profiles.filter((p) => p.id !== validated.id),
      validated,
    ].sort((a, b) => a.id.localeCompare(b.id));
    this.saveExternalMcpConfig({
      servers: current.servers,
      profiles: nextProfiles,
    });
    return validated;
  }

  removeExternalMcpProfile(profileIdRaw: string): boolean {
    const id = profileIdRaw.trim().toLowerCase();
    if (!id) return false;
    const current = this.getExternalMcpConfig();
    const nextProfiles = current.profiles.filter((p) => p.id !== id);
    if (nextProfiles.length === current.profiles.length) {
      return false;
    }
    this.saveExternalMcpConfig({
      servers: current.servers,
      profiles: nextProfiles,
    });
    return true;
  }

  getSkillPoliciesConfig(): SkillPoliciesConfig {
    const raw = this.store.getSetting<unknown>(SKILL_POLICIES_SETTING_KEY);
    return normalizeSkillPoliciesConfig(raw);
  }

  listSkillPolicies(): readonly SkillActivationPolicy[] {
    return this.getSkillPoliciesConfig().policies;
  }

  upsertSkillPolicy(input: SkillActivationPolicyInput): SkillActivationPolicy {
    const validated = validateSkillActivationPolicyInput(input);
    const current = this.getSkillPoliciesConfig().policies;
    const next = [
      ...current.filter((p) => p.skillName !== validated.skillName),
      validated,
    ].sort((a, b) => a.skillName.localeCompare(b.skillName));
    this.store.setSetting(SKILL_POLICIES_SETTING_KEY, { policies: next });
    return validated;
  }

  removeSkillPolicy(skillNameRaw: string): boolean {
    const target = skillNameRaw.trim();
    if (!target) return false;
    const current = this.getSkillPoliciesConfig().policies;
    const next = current.filter((p) => p.skillName !== target);
    if (next.length === current.length) return false;
    this.store.setSetting(SKILL_POLICIES_SETTING_KEY, { policies: next });
    return true;
  }

  private closed = false;
  private workSessionRunnerUnsubscribe: (() => void) | undefined;
  private workSessionServiceUnsubscribe: (() => void) | undefined;
  private handoffLifecycleUnsubscribe: (() => void) | undefined;

  isPromptSlimEnabled(): boolean {
    return resolvePromptSlimEnabled(this.runtimeEnv ? { env: this.runtimeEnv } : undefined);
  }

  isToolSchemaSlimEnabled(): boolean {
    return resolveToolSchemaSlimEnabled(this.runtimeEnv ? { env: this.runtimeEnv } : undefined);
  }

  isStablePromptPrefixEnabled(): boolean {
    return resolveStablePromptPrefixEnabled(
      this.runtimeEnv ? { env: this.runtimeEnv } : undefined,
    );
  }

  isContextBudgetEnabled(): boolean {
    return resolveContextBudgetEnabled(this.runtimeEnv ? { env: this.runtimeEnv } : undefined);
  }

  isTieredToolsEnabled(): boolean {
    return resolveTieredToolsEnabled(this.runtimeEnv ? { env: this.runtimeEnv } : undefined);
  }

  isHistoryCompactEnabled(): boolean {
    return resolveHistoryCompactEnabled(this.runtimeEnv ? { env: this.runtimeEnv } : undefined);
  }

  isShortTaskFastPathEnabled(): boolean {
    return resolveShortTaskFastPathEnabled(this.runtimeEnv ? { env: this.runtimeEnv } : undefined);
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.sync.close();
    this.workSessionRunnerUnsubscribe?.();
    this.workSessionRunnerUnsubscribe = undefined;
    this.workSessionServiceUnsubscribe?.();
    this.workSessionServiceUnsubscribe = undefined;
    this.handoffLifecycleUnsubscribe?.();
    this.handoffLifecycleUnsubscribe = undefined;
    this.userMessageSummarizer.close();
    this.handoffs.close();
    this.workSessions.close();
    this.notifications.close();
    this.turnHooks.clearAll();
    await this.mainRunner.cancelAll();
    await this.workSessionRunner.cancelAll();
    this.sessionTasks.close();
    await this.delegations.cancelAll();
    await this.decisions.close();
    await this.bridge.closeAll();
    await this.mcpClients.closeAll();
    await this.lifecycleHooks.close();
    await this.capabilities.close();
    this.store.close();
  }
}

export {
  formatMutationScope,
  formatMutationScopeTag,
  resolveMutationScope,
  type MutationScope,
  type MutationScopeOptions,
};

export function createOrcApp(options: CreateOrcAppOptions = {}): OrcApp {
  return new OrcApp(options);
}

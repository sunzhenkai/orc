import type { AcpAgentEntry } from 'harnix';
import type { SecretStore } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  detectAcpUsageAdapter,
  detectProviderUsageAdapter,
  isAbortError,
  queryAcpAgentUsage,
  queryProviderUsage,
  sanitizeUsageError,
  type UsageAdapterDeps,
} from '../adapters/usage/usage-adapters.js';
import { ConcurrencySemaphore } from '../domain/concurrency.js';
import { resolveBudgetAnalyticsEnabled } from '../domain/efficiency-flags.js';
import type { AgentBinding, ProviderConfig, UiPreferences } from '../domain/types.js';
import {
  DEFAULT_MODEL_PRICING_RATES,
  formatCurrencyAmount,
  parseUsageCommandArgs,
  PRICING_TABLE_VERSION,
  resolveUsageTimeBound,
  type FixedWindowUsageOptions,
  type FixedWindowUsageReport,
  type LocalTokenUsageReport,
  type ModelPricingRate,
  type SessionBudgetWarning,
  type UsageCommandScope,
  type UsageReport,
  type UsageTargetReport,
} from '../domain/usage-command.js';
import type { AgentService } from './agent-service.js';
import type { DecisionService } from './decision-service.js';
import type { RoleService } from './role-service.js';

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_MAX_CONCURRENCY = 6;
const UI_PREFERENCES_KEY = 'ui_preferences';

export interface UsageServiceOptions {
  readonly adapterDeps?: UsageAdapterDeps;
  readonly cacheTtlMs?: number;
  readonly maxConcurrency?: number;
  readonly now?: () => number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly budgetAnalyticsEnabled?: boolean;
  readonly pricingVersion?: string;
  readonly pricingRates?: readonly ModelPricingRate[];
  readonly sessionBudgetUsd?: number;
}

export interface QueryUsageOptions {
  readonly scope?: UsageCommandScope;
  readonly targetId?: string;
  readonly includeAll?: boolean;
  readonly onlyUsed?: boolean;
  readonly forceRefresh?: boolean;
  readonly days?: number;
  readonly domainId?: string;
  readonly sessionRef?: string;
  readonly taskRef?: string;
  readonly since?: string;
  readonly until?: string;
  readonly window?: string;
  readonly budgetUsd?: number;
  readonly signal?: AbortSignal;
}

export interface EvaluateSessionBudgetResult {
  readonly exceeded: boolean;
  readonly alreadyWarned: boolean;
  readonly warning?: SessionBudgetWarning;
}

interface CachedTargetEntry {
  readonly report: UsageTargetReport;
  readonly expiresAt: number;
}

interface TargetAttribution {
  readonly acpRoles: Map<string, Set<string>>;
  readonly providerRoles: Map<string, Set<string>>;
}

function addRoleTag(map: Map<string, Set<string>>, targetId: string | undefined, tag: string): void {
  const cleaned = targetId?.trim();
  if (!cleaned) return;
  let set = map.get(cleaned);
  if (!set) {
    set = new Set<string>();
    map.set(cleaned, set);
  }
  set.add(tag);
}

function statusSortRank(status: UsageTargetReport['status']): number {
  switch (status) {
    case 'ok':
      return 0;
    case 'local_only':
      return 1;
    case 'auth_error':
    case 'entitlement_error':
      return 2;
    case 'error':
      return 3;
    case 'unsupported':
      return 4;
    case 'disabled':
      return 5;
  }
}

function sortTargetReports(a: UsageTargetReport, b: UsageTargetReport): number {
  if (a.kind !== b.kind) {
    return a.kind === 'acp' ? -1 : 1;
  }
  if (a.inUse !== b.inUse) {
    return a.inUse ? -1 : 1;
  }
  const rankDiff = statusSortRank(a.status) - statusSortRank(b.status);
  if (rankDiff !== 0) return rankDiff;
  return a.id.localeCompare(b.id);
}

export class UsageService {
  private readonly adapterDeps: UsageAdapterDeps;
  private readonly cacheTtlMs: number;
  private readonly semaphore: ConcurrencySemaphore;
  private readonly nowFn: () => number;
  private readonly envOverride: Readonly<Record<string, string | undefined>> | undefined;
  private readonly budgetAnalyticsEnabledOverride: boolean | undefined;
  private readonly pricingVersion: string;
  private readonly pricingRates: readonly ModelPricingRate[];
  private readonly defaultSessionBudgetUsd: number | undefined;
  private readonly sessionBudgetsUsd = new Map<string, number>();
  private readonly budgetWarnedSessionIds = new Set<string>();
  private readonly cache = new Map<string, CachedTargetEntry>();

  constructor(
    private readonly store: SqliteStore,
    private readonly agents: AgentService,
    private readonly roles: RoleService,
    private readonly decisions: DecisionService,
    private readonly secrets: SecretStore,
    options?: UsageServiceOptions,
  ) {
    this.adapterDeps = options?.adapterDeps ?? {};
    this.cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.semaphore = new ConcurrencySemaphore(options?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.nowFn = options?.now ?? this.adapterDeps.now ?? (() => Date.now());
    this.envOverride = options?.env;
    this.budgetAnalyticsEnabledOverride = options?.budgetAnalyticsEnabled;
    this.pricingVersion = options?.pricingVersion ?? PRICING_TABLE_VERSION;
    this.pricingRates = options?.pricingRates ?? DEFAULT_MODEL_PRICING_RATES;
    const rawEnvBudget = (options?.env ?? process.env)['ORC_SESSION_BUDGET_USD']?.trim();
    const parsedEnvBudget =
      rawEnvBudget && Number.isFinite(Number(rawEnvBudget)) && Number(rawEnvBudget) > 0
        ? Number(rawEnvBudget)
        : undefined;
    this.defaultSessionBudgetUsd =
      options?.sessionBudgetUsd !== undefined &&
      Number.isFinite(options.sessionBudgetUsd) &&
      options.sessionBudgetUsd > 0
        ? options.sessionBudgetUsd
        : parsedEnvBudget;
  }

  isBudgetAnalyticsEnabled(): boolean {
    return resolveBudgetAnalyticsEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.budgetAnalyticsEnabledOverride !== undefined
        ? { override: this.budgetAnalyticsEnabledOverride }
        : {}),
    });
  }

  /**
   * Configures an optional advisory USD budget threshold for a WorkSession.
   * Purely advisory: never switches models, lowers acceptance criteria, or auto-raises budget.
   */
  setSessionBudget(sessionRef: string, thresholdUsd: number | undefined): void {
    const ws = this.store.getWorkSessionByRef(sessionRef);
    const key = ws?.id ?? sessionRef.trim();
    if (!key) return;
    if (thresholdUsd === undefined) {
      this.sessionBudgetsUsd.delete(key);
      return;
    }
    if (!Number.isFinite(thresholdUsd) || thresholdUsd <= 0) {
      throw new Error(`Invalid session budget '${thresholdUsd}': expected a positive USD number.`);
    }
    this.sessionBudgetsUsd.set(key, thresholdUsd);
  }

  getSessionBudget(sessionRef: string): number | undefined {
    const ws = this.store.getWorkSessionByRef(sessionRef);
    const key = ws?.id ?? sessionRef.trim();
    return this.sessionBudgetsUsd.get(key) ?? this.defaultSessionBudgetUsd;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private resolveSessionAndTaskFilter(options?: {
    readonly sessionRef?: string;
    readonly taskRef?: string;
    readonly workSessionId?: string;
    readonly sessionTaskId?: string;
  }): {
    readonly workSessionId?: string;
    readonly sessionCode?: string;
    readonly sessionTaskId?: string;
    readonly taskKey?: string;
  } {
    let workSessionId = options?.workSessionId?.trim() || undefined;
    let sessionCode: string | undefined;
    if (options?.sessionRef?.trim()) {
      const ws = this.store.getWorkSessionByRef(options.sessionRef.trim());
      if (!ws) {
        throw new Error(`WorkSession '${options.sessionRef.trim()}' not found.`);
      }
      workSessionId = ws.id;
      sessionCode = ws.code;
    } else if (workSessionId) {
      sessionCode = this.store.getWorkSessionById(workSessionId)?.code;
    }

    let sessionTaskId = options?.sessionTaskId?.trim() || undefined;
    let taskKey: string | undefined;
    if (options?.taskRef?.trim()) {
      const ref = options.taskRef.trim();
      const byId = this.store.getSessionTaskById(ref);
      if (byId && (!workSessionId || byId.scopeId === workSessionId)) {
        sessionTaskId = byId.id;
        taskKey = byId.key ?? byId.id;
        if (!workSessionId && byId.scopeType === 'work_session') {
          workSessionId = byId.scopeId;
          sessionCode = this.store.getWorkSessionById(workSessionId)?.code;
        }
      } else if (workSessionId) {
        const byKey = this.store.getSessionTaskByKey('work_session', workSessionId, ref);
        if (!byKey) {
          throw new Error(
            `Task '${ref}' not found in WorkSession '${sessionCode ?? workSessionId}'.`,
          );
        }
        sessionTaskId = byKey.id;
        taskKey = byKey.key ?? byKey.id;
      } else {
        throw new Error(
          `Task '${ref}' not found. Pass --session <code|id> when filtering by task key.`,
        );
      }
    } else if (sessionTaskId) {
      const t = this.store.getSessionTaskById(sessionTaskId);
      if (t) taskKey = t.key ?? t.id;
    }

    return {
      ...(workSessionId ? { workSessionId } : {}),
      ...(sessionCode ? { sessionCode } : {}),
      ...(sessionTaskId ? { sessionTaskId } : {}),
      ...(taskKey ? { taskKey } : {}),
    };
  }

  /**
   * Evaluates a session's verifiable spend against its configured (or supplied) USD budget threshold.
   * Fires a warning AT MOST ONCE per session, listing top cost drivers; never switches models,
   * lowers acceptance criteria, or auto-raises the budget threshold.
   */
  evaluateSessionBudget(
    sessionRef: string,
    options?: {
      readonly thresholdUsd?: number;
      readonly localUsage?: LocalTokenUsageReport;
    },
  ): EvaluateSessionBudgetResult {
    if (!this.isBudgetAnalyticsEnabled()) {
      return { exceeded: false, alreadyWarned: false };
    }
    const ws = this.store.getWorkSessionByRef(sessionRef);
    const workSessionId = ws?.id ?? sessionRef.trim();
    const sessionCode = ws?.code;
    const thresholdUsd =
      options?.thresholdUsd ??
      this.sessionBudgetsUsd.get(workSessionId) ??
      this.defaultSessionBudgetUsd;
    if (thresholdUsd === undefined || !Number.isFinite(thresholdUsd) || thresholdUsd <= 0) {
      return { exceeded: false, alreadyWarned: false };
    }

    const isFilteredLocalUsage = Boolean(
      options?.localUsage &&
        (options.localUsage.workSessionId !== workSessionId ||
          options.localUsage.sessionTaskId !== undefined ||
          options.localUsage.taskKey !== undefined ||
          options.localUsage.sinceIso !== undefined ||
          options.localUsage.untilIso !== undefined ||
          options.localUsage.windowLabel !== undefined ||
          options.localUsage.days !== undefined ||
          options.localUsage.domainId !== undefined),
    );
    const usageReport =
      options?.localUsage && !isFilteredLocalUsage
        ? options.localUsage
        : this.store.getGlobalTokenUsageBreakdown({
            workSessionId,
            ...(sessionCode ? { sessionCode } : {}),
            includeAnalytics: true,
            pricingVersion: this.pricingVersion,
            pricingRates: this.pricingRates,
          });

    const cs = usageReport.costSummary;
    if (!cs || cs.verifiableCostUsd === null || (cs.status !== 'verified' && cs.status !== 'partial')) {
      return { exceeded: false, alreadyWarned: false };
    }
    if (cs.verifiableCostUsd < thresholdUsd) {
      return { exceeded: false, alreadyWarned: false };
    }
    if (this.budgetWarnedSessionIds.has(workSessionId)) {
      return { exceeded: true, alreadyWarned: true };
    }

    this.budgetWarnedSessionIds.add(workSessionId);
    const topDrivers = (usageReport.topDrivers ?? []).slice(0, 3);
    const driverText =
      topDrivers.length > 0
        ? ` Top drivers: ${topDrivers.map((d) => `${d.label} (${d.verifiableCostUsd !== null ? formatCurrencyAmount(d.verifiableCostUsd, 'USD') : 'unpriced'})`).join('; ')}.`
        : '';
    const sessionLabel = sessionCode ?? workSessionId;
    const warning: SessionBudgetWarning = {
      workSessionId,
      ...(sessionCode ? { sessionCode } : {}),
      thresholdUsd,
      verifiableCostUsd: cs.verifiableCostUsd,
      pricingVersion: cs.pricingVersion,
      costStatus: cs.status,
      triggeredAt: new Date(this.nowFn()).toISOString(),
      topDrivers,
      message: `Session ${sessionLabel} verifiable cost (${formatCurrencyAmount(cs.verifiableCostUsd, 'USD')}, ${cs.pricingVersion}) reached budget threshold ${formatCurrencyAmount(thresholdUsd, 'USD')} (advisory only; model/acceptance/budget unchanged).${driverText}`,
    };
    return { exceeded: true, alreadyWarned: false, warning };
  }

  getLocalTokenUsage(options?: {
    readonly sinceIso?: string;
    readonly untilIso?: string;
    readonly windowLabel?: string;
    readonly domainId?: string;
    readonly sessionRef?: string;
    readonly workSessionId?: string;
    readonly taskRef?: string;
    readonly sessionTaskId?: string;
    readonly days?: number;
    readonly budgetUsd?: number;
  }): LocalTokenUsageReport {
    const analyticsEnabled = this.isBudgetAnalyticsEnabled();
    if (
      analyticsEnabled &&
      options?.budgetUsd !== undefined &&
      !options.sessionRef?.trim() &&
      !options.workSessionId?.trim()
    ) {
      throw new Error(
        'Option --budget requires --session <code|id> to specify the target WorkSession.',
      );
    }
    const resolved = analyticsEnabled
      ? this.resolveSessionAndTaskFilter(options)
      : {};
    const report = this.store.getGlobalTokenUsageBreakdown({
      ...(options?.sinceIso ? { sinceIso: options.sinceIso } : {}),
      ...(analyticsEnabled && options?.untilIso ? { untilIso: options.untilIso } : {}),
      ...(analyticsEnabled && options?.windowLabel ? { windowLabel: options.windowLabel } : {}),
      ...(options?.domainId ? { domainId: options.domainId } : {}),
      ...(options?.days !== undefined ? { days: options.days } : {}),
      ...resolved,
      includeAnalytics: analyticsEnabled,
      pricingVersion: this.pricingVersion,
      pricingRates: this.pricingRates,
    });

    const isFullSessionReport =
      !resolved.sessionTaskId &&
      !options?.sinceIso &&
      !options?.untilIso &&
      !options?.windowLabel &&
      options?.days === undefined &&
      !options?.domainId;
    if (analyticsEnabled && resolved.workSessionId) {
      const budgetRes = this.evaluateSessionBudget(resolved.workSessionId, {
        ...(options?.budgetUsd !== undefined ? { thresholdUsd: options.budgetUsd } : {}),
        ...(isFullSessionReport ? { localUsage: report } : {}),
      });
      if (budgetRes.warning) {
        return { ...report, budgetWarning: budgetRes.warning };
      }
      if (budgetRes.alreadyWarned) {
        return { ...report, budgetWarningAlreadyFired: true };
      }
    }
    return report;
  }

  getFixedWindowUsageReport(options?: FixedWindowUsageOptions): FixedWindowUsageReport {
    return this.store.getFixedWindowUsageReport(options);
  }

  computeInUseAttribution(): TargetAttribution {
    const acpRoles = new Map<string, Set<string>>();
    const providerRoles = new Map<string, Set<string>>();

    const attributeBinding = (binding: AgentBinding | undefined, label: string): void => {
      if (!binding) return;
      if (binding.harnessKind === 'acp') {
        addRoleTag(acpRoles, binding.acpAgentId, label);
      } else if (binding.harnessKind === 'native' || binding.harnessKind === 'pi') {
        addRoleTag(providerRoles, binding.providerId, label);
      }
    };

    // 1. Default harness settings
    const settings = this.agents.getHarnixSettings();
    if (settings.defaultKind === 'acp') {
      addRoleTag(acpRoles, settings.acp.defaultAgentId, 'default');
    } else if (settings.defaultKind === 'native') {
      addRoleTag(providerRoles, settings.native.providerInstanceId, 'default');
    } else if (settings.defaultKind === 'pi') {
      addRoleTag(providerRoles, settings.pi.providerInstanceId, 'default');
    }

    // 2. Active provider
    const activeProviderId = this.agents.getActiveProviderId();
    if (activeProviderId) {
      addRoleTag(providerRoles, activeProviderId, 'active');
    }

    // 3. UI preferences mainBinding (if explicitly configured)
    const uiPrefs = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    if (uiPrefs?.mainBinding) {
      attributeBinding(uiPrefs.mainBinding, 'main');
    }

    // 4. Roles & council seats (effective for active domain)
    const activeDomain = this.store.getActiveDomain();
    const roleViews = this.roles.listRoles(activeDomain);
    for (const role of roleViews) {
      if (role.id === 'council' && role.council) {
        if (role.council.masterBinding) {
          attributeBinding(role.council.masterBinding, 'council:master');
        }
        for (const seat of role.council.seats) {
          if (seat.enabled === false) continue;
          attributeBinding(seat.binding, `council:${seat.name}`);
        }
      } else if (role.configuredBinding) {
        attributeBinding(role.configuredBinding, role.id);
      }
    }

    // 5. Agent presets
    const presets = this.agents.listAgentPresets();
    for (const preset of presets) {
      attributeBinding(preset.binding, `preset:${preset.id}`);
    }

    // 6. Decision LLM config
    const decisionCfg = this.decisions.getConfig();
    if (decisionCfg.enabled && decisionCfg.mode !== 'inherit' && decisionCfg.binding) {
      attributeBinding(decisionCfg.binding, 'decision');
    }

    return { acpRoles, providerRoles };
  }

  private matchTargetsByQuery(
    queryRaw: string,
    acpAgents: readonly AcpAgentEntry[],
    providers: readonly ProviderConfig[],
  ): { readonly acp: readonly AcpAgentEntry[]; readonly providers: readonly ProviderConfig[] } {
    const q = queryRaw.trim().toLowerCase();

    // 1. Exact ID match
    const exactAcp = acpAgents.filter((a) => a.id.toLowerCase() === q);
    const exactProv = providers.filter((p) => p.id.toLowerCase() === q);
    if (exactAcp.length > 0 || exactProv.length > 0) {
      return { acp: exactAcp, providers: exactProv };
    }

    // 2. Exact name match
    const exactNameAcp = acpAgents.filter((a) => a.name.toLowerCase() === q);
    const exactNameProv = providers.filter((p) => p.name.toLowerCase() === q);
    if (exactNameAcp.length > 0 || exactNameProv.length > 0) {
      return { acp: exactNameAcp, providers: exactNameProv };
    }

    // 3. Prefix match on id/name
    const prefixAcp = acpAgents.filter(
      (a) => a.id.toLowerCase().startsWith(q) || a.name.toLowerCase().startsWith(q),
    );
    const prefixProv = providers.filter(
      (p) => p.id.toLowerCase().startsWith(q) || p.name.toLowerCase().startsWith(q),
    );
    if (prefixAcp.length > 0 || prefixProv.length > 0) {
      return { acp: prefixAcp, providers: prefixProv };
    }

    // 4. Substring match on id/name
    const subAcp = acpAgents.filter(
      (a) => a.id.toLowerCase().includes(q) || a.name.toLowerCase().includes(q),
    );
    const subProv = providers.filter(
      (p) => p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q),
    );
    return { acp: subAcp, providers: subProv };
  }

  private getCached(cacheKey: string, nowMs: number, forceRefresh: boolean): UsageTargetReport | undefined {
    if (forceRefresh || this.cacheTtlMs <= 0) return undefined;
    const entry = this.cache.get(cacheKey);
    if (!entry) return undefined;
    if (entry.expiresAt <= nowMs) {
      this.cache.delete(cacheKey);
      return undefined;
    }
    return entry.report;
  }

  private setCached(cacheKey: string, report: UsageTargetReport, nowMs: number): void {
    if (this.cacheTtlMs <= 0) return;
    this.cache.set(cacheKey, {
      report,
      expiresAt: nowMs + this.cacheTtlMs,
    });
  }

  private attachInUse(
    report: UsageTargetReport,
    enabled: boolean,
    rolesSet: Set<string> | undefined,
  ): UsageTargetReport {
    const inUseRoles = rolesSet && rolesSet.size > 0 ? [...rolesSet] : undefined;
    return {
      ...report,
      enabled,
      inUse: Boolean(inUseRoles && inUseRoles.length > 0),
      ...(inUseRoles ? { inUseRoles } : {}),
    };
  }

  async queryUsageFromArgs(
    rawRest: string,
    extra?: { readonly domainId?: string; readonly signal?: AbortSignal },
  ): Promise<UsageReport> {
    const parsed = parseUsageCommandArgs(rawRest);
    return this.queryUsage({
      ...parsed,
      ...(extra?.domainId ? { domainId: extra.domainId } : {}),
      ...(extra?.signal ? { signal: extra.signal } : {}),
    });
  }

  async queryUsage(options: QueryUsageOptions = {}): Promise<UsageReport> {
    const scope: UsageCommandScope = options.scope ?? (options.includeAll ? 'all' : 'default');
    const includeAll = Boolean(options.includeAll || scope === 'all');
    const onlyUsed = Boolean(options.onlyUsed);
    const forceRefresh = Boolean(options.forceRefresh);
    const nowMs = this.nowFn();
    const fetchedAt = new Date(nowMs).toISOString();

    if (
      this.isBudgetAnalyticsEnabled() &&
      options.budgetUsd !== undefined &&
      !options.sessionRef?.trim()
    ) {
      throw new Error(
        'Option --budget requires --session <code|id> to specify the target WorkSession.',
      );
    }

    // Local SQLite token usage scope does not perform remote/CLI probes
    if (scope === 'local') {
      const analyticsEnabled = this.isBudgetAnalyticsEnabled();
      let sinceIso: string | undefined;
      let untilIso: string | undefined;
      let windowLabel: string | undefined;

      if (analyticsEnabled) {
        if (options.window) {
          sinceIso = resolveUsageTimeBound(options.window, '--window', nowMs);
          windowLabel = `last ${options.window}`;
        }
        if (options.since) {
          sinceIso = resolveUsageTimeBound(options.since, '--since', nowMs);
        }
        if (options.until) {
          untilIso = resolveUsageTimeBound(options.until, '--until', nowMs);
        }
        if (sinceIso && untilIso && Date.parse(sinceIso) > Date.parse(untilIso)) {
          throw new Error(
            `Invalid time window: --since ('${sinceIso}') must be <= --until ('${untilIso}').`,
          );
        }
      }

      const hasExplicitWindow = Boolean(sinceIso || untilIso);
      const hasSessionOrTask = Boolean(options.sessionRef || options.taskRef);
      const defaultDays =
        options.days !== undefined
          ? options.days
          : includeAll || hasExplicitWindow || (analyticsEnabled && hasSessionOrTask)
            ? undefined
            : 7;

      const localUsage = this.getLocalTokenUsage({
        ...(sinceIso ? { sinceIso } : {}),
        ...(untilIso ? { untilIso } : {}),
        ...(windowLabel ? { windowLabel } : {}),
        ...(defaultDays !== undefined ? { days: defaultDays } : {}),
        ...(options.domainId ? { domainId: options.domainId } : {}),
        ...(analyticsEnabled && options.sessionRef ? { sessionRef: options.sessionRef } : {}),
        ...(analyticsEnabled && options.taskRef ? { taskRef: options.taskRef } : {}),
        ...(analyticsEnabled && options.budgetUsd !== undefined
          ? { budgetUsd: options.budgetUsd }
          : {}),
      });
      return {
        scope: 'local',
        includeAll,
        onlyUsed,
        fetchedAt,
        cached: false,
        targets: [],
        hiddenUnsupportedCount: 0,
        hiddenDisabledCount: 0,
        localUsage,
      };
    }

    const settings = this.agents.getHarnixSettings();
    const allAcpAgents = Object.values(settings.acp.agents);
    const allProviders = this.agents.listProviders();
    const attribution = this.computeInUseAttribution();

    let selectedAcp: readonly AcpAgentEntry[] = [];
    let selectedProviders: readonly ProviderConfig[] = [];

    if (scope === 'agents') {
      selectedAcp = allAcpAgents;
    } else if (scope === 'providers') {
      selectedProviders = allProviders;
    } else if (scope === 'target') {
      const query = options.targetId?.trim() ?? '';
      if (!query) {
        throw new Error('Target ID is required when scope is "target".');
      }
      const matched = this.matchTargetsByQuery(query, allAcpAgents, allProviders);
      if (matched.acp.length === 0 && matched.providers.length === 0) {
        const available = [
          ...allAcpAgents.map((a) => a.id),
          ...allProviders.map((p) => p.id),
        ];
        const hint = available.length > 0 ? ` Available: ${available.join(', ')}` : '';
        throw new Error(`No ACP agent or provider matching '${query}'.${hint}`);
      }
      selectedAcp = matched.acp;
      selectedProviders = matched.providers;
    } else {
      selectedAcp = allAcpAgents;
      selectedProviders = allProviders;
    }

    if (onlyUsed) {
      selectedAcp = selectedAcp.filter((a) => (attribution.acpRoles.get(a.id)?.size ?? 0) > 0);
      selectedProviders = selectedProviders.filter(
        (p) => (attribution.providerRoles.get(p.id)?.size ?? 0) > 0,
      );
    }

    const showDisabledAndUnsupported = includeAll || scope === 'target';
    let hiddenDisabledCount = 0;
    let hiddenUnsupportedCount = 0;

    const acpWorkItems: AcpAgentEntry[] = [];
    const providerWorkItems: ProviderConfig[] = [];
    const immediateReports: UsageTargetReport[] = [];

    for (const entry of selectedAcp) {
      const rolesSet = attribution.acpRoles.get(entry.id);
      const inUseRoles = rolesSet && rolesSet.size > 0 ? [...rolesSet] : undefined;
      const inUse = Boolean(inUseRoles && inUseRoles.length > 0);

      if (!entry.enabled) {
        if (!showDisabledAndUnsupported) {
          hiddenDisabledCount += 1;
          continue;
        }
        const match = detectAcpUsageAdapter(entry);
        immediateReports.push({
          id: entry.id,
          name: entry.name,
          kind: 'acp',
          enabled: false,
          inUse,
          ...(inUseRoles ? { inUseRoles } : {}),
          adapter: match.adapter,
          status: 'disabled',
          summary: 'ACP agent is disabled',
          fetchedAt,
        });
        continue;
      }

      const match = detectAcpUsageAdapter(entry);
      if (!match.supported) {
        if (!showDisabledAndUnsupported) {
          hiddenUnsupportedCount += 1;
          continue;
        }
        immediateReports.push({
          id: entry.id,
          name: entry.name,
          kind: 'acp',
          enabled: true,
          inUse,
          ...(inUseRoles ? { inUseRoles } : {}),
          adapter: 'unsupported',
          status: 'unsupported',
          summary: `No usage adapter available for ACP agent '${entry.id}'`,
          fetchedAt,
        });
        continue;
      }

      acpWorkItems.push(entry);
    }

    for (const provider of selectedProviders) {
      const rolesSet = attribution.providerRoles.get(provider.id);
      const inUseRoles = rolesSet && rolesSet.size > 0 ? [...rolesSet] : undefined;
      const inUse = Boolean(inUseRoles && inUseRoles.length > 0);

      if (!provider.enabled) {
        if (!showDisabledAndUnsupported) {
          hiddenDisabledCount += 1;
          continue;
        }
        const match = detectProviderUsageAdapter(provider);
        immediateReports.push({
          id: provider.id,
          name: provider.name,
          kind: 'provider',
          enabled: false,
          inUse,
          ...(inUseRoles ? { inUseRoles } : {}),
          adapter: match.adapter,
          status: 'disabled',
          summary: 'Provider is disabled',
          fetchedAt,
        });
        continue;
      }

      const match = detectProviderUsageAdapter(provider);
      if (!match.supported) {
        if (!showDisabledAndUnsupported) {
          hiddenUnsupportedCount += 1;
          continue;
        }
        immediateReports.push({
          id: provider.id,
          name: provider.name,
          kind: 'provider',
          enabled: true,
          inUse,
          ...(inUseRoles ? { inUseRoles } : {}),
          adapter: 'unsupported',
          status: 'unsupported',
          summary: 'Provider does not expose a public per-key quota endpoint',
          fetchedAt,
        });
        continue;
      }

      providerWorkItems.push(provider);
    }

    let queriedCount = 0;
    let cacheHits = 0;
    const daysKey =
      options.days !== undefined ? String(options.days) : includeAll ? 'all' : '7';

    const acpPromises = acpWorkItems.map(async (entry): Promise<UsageTargetReport> => {
      const rolesSet = attribution.acpRoles.get(entry.id);
      const cacheKey = `acp:${entry.id}:${daysKey}`;
      const cached = this.getCached(cacheKey, nowMs, forceRefresh);
      queriedCount += 1;
      if (cached) {
        cacheHits += 1;
        return this.attachInUse(cached, entry.enabled, rolesSet);
      }

      return this.semaphore.run(async () => {
        const res = await queryAcpAgentUsage(entry, this.adapterDeps, {
          ...(options.days !== undefined ? { days: options.days } : {}),
          ...(includeAll && options.days === undefined ? { includeAllDays: true } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        const report: UsageTargetReport = {
          id: entry.id,
          name: entry.name,
          kind: 'acp',
          enabled: entry.enabled,
          inUse: Boolean(rolesSet && rolesSet.size > 0),
          ...(rolesSet && rolesSet.size > 0 ? { inUseRoles: [...rolesSet] } : {}),
          adapter: res.adapter,
          status: res.status,
          ...(res.plan !== undefined ? { plan: res.plan } : {}),
          summary: res.summary,
          ...(res.windows !== undefined ? { windows: res.windows } : {}),
          ...(res.balance !== undefined ? { balance: res.balance } : {}),
          ...(res.localStats !== undefined ? { localStats: res.localStats } : {}),
          ...(res.error !== undefined ? { error: res.error } : {}),
          fetchedAt: new Date(this.nowFn()).toISOString(),
          latencyMs: res.latencyMs,
        };
        if (!options.signal?.aborted) {
          this.setCached(cacheKey, report, this.nowFn());
        }
        return report;
      }, options.signal);
    });

    const providerPromises = providerWorkItems.map(async (provider): Promise<UsageTargetReport> => {
      const rolesSet = attribution.providerRoles.get(provider.id);
      const cacheKey = `provider:${provider.id}`;
      const cached = this.getCached(cacheKey, nowMs, forceRefresh);
      queriedCount += 1;
      if (cached) {
        cacheHits += 1;
        return this.attachInUse(cached, provider.enabled, rolesSet);
      }

      return this.semaphore.run(async () => {
        const match = detectProviderUsageAdapter(provider);
        let apiKey = '';
        try {
          apiKey = await this.secrets.resolveProviderApiKeyAsync({
            ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
            ...(provider.secretRef ? { secretRef: provider.secretRef } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          });
        } catch (err) {
          if (options.signal?.aborted || isAbortError(err)) {
            throw err;
          }
          const msg = sanitizeUsageError(
            err instanceof Error ? err.message : String(err),
          );
          const errorReport: UsageTargetReport = {
            id: provider.id,
            name: provider.name,
            kind: 'provider',
            enabled: provider.enabled,
            inUse: Boolean(rolesSet && rolesSet.size > 0),
            ...(rolesSet && rolesSet.size > 0 ? { inUseRoles: [...rolesSet] } : {}),
            adapter: match.adapter,
            status: 'auth_error',
            summary: msg,
            error: msg,
            fetchedAt: new Date(this.nowFn()).toISOString(),
            latencyMs: 0,
          };
          if (!options.signal?.aborted) {
            this.setCached(cacheKey, errorReport, this.nowFn());
          }
          return errorReport;
        }

        const res = await queryProviderUsage(provider, apiKey, this.adapterDeps, options.signal);
        const report: UsageTargetReport = {
          id: provider.id,
          name: provider.name,
          kind: 'provider',
          enabled: provider.enabled,
          inUse: Boolean(rolesSet && rolesSet.size > 0),
          ...(rolesSet && rolesSet.size > 0 ? { inUseRoles: [...rolesSet] } : {}),
          adapter: res.adapter,
          status: res.status,
          ...(res.plan !== undefined ? { plan: res.plan } : {}),
          summary: res.summary,
          ...(res.windows !== undefined ? { windows: res.windows } : {}),
          ...(res.balance !== undefined ? { balance: res.balance } : {}),
          ...(res.localStats !== undefined ? { localStats: res.localStats } : {}),
          ...(res.error !== undefined ? { error: res.error } : {}),
          fetchedAt: new Date(this.nowFn()).toISOString(),
          latencyMs: res.latencyMs,
        };
        if (!options.signal?.aborted) {
          this.setCached(cacheKey, report, this.nowFn());
        }
        return report;
      }, options.signal);
    });

    const probedReports = await Promise.all([...acpPromises, ...providerPromises]);

    const visibleTargets: UsageTargetReport[] = [...immediateReports];
    for (const rep of probedReports) {
      if (rep.status === 'unsupported' && !showDisabledAndUnsupported) {
        hiddenUnsupportedCount += 1;
        continue;
      }
      visibleTargets.push(rep);
    }

    visibleTargets.sort(sortTargetReports);

    return {
      scope,
      ...(options.targetId !== undefined ? { targetId: options.targetId } : {}),
      includeAll,
      onlyUsed,
      fetchedAt,
      cached: queriedCount > 0 && cacheHits === queriedCount,
      targets: visibleTargets,
      hiddenUnsupportedCount,
      hiddenDisabledCount,
    };
  }
}

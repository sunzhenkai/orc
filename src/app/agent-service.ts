import type {
  AcpAgentEntry,
  AcpIdleTimeoutAction,
  AcpSessionModelsState,
  DiscoveredLocalAgent,
  HarnixSettings,
  HarnessDescriptor,
  HarnessHealthCheckResult,
  HarnessKind,
} from 'harnix';
import {
  defaultHarnixSettings,
  normalizeHarnixSettings,
  validateHarnixSettings,
  type AgentExecutionPort,
} from '../adapters/harnix/bridge.js';
import { upgradeAcpAgentEntry } from '../adapters/acp/acp-compat.js';
import {
  AcpModelDiskCache,
  mergeLocalAndLiveAcpModels,
  readLocalAcpAgentModels,
  type ResolvedAcpModelsState,
} from '../adapters/acp/local-acp-models.js';
import {
  ModelsDevCatalog,
  type CatalogProviderEntry,
  type CatalogStatus,
} from '../adapters/catalog/models-dev-catalog.js';
import type { SecretStore } from '../adapters/secrets/secret-store.js';
import {
  mapSenvProfileToOrcTarget,
  sanitizeProviderId,
  SenvProviderLoader,
  toOrcSenvSecretRef,
  type SenvProviderProfile,
} from '../adapters/senv/senv-provider-loader.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import type {
  AgentBinding,
  CreateProviderInput,
  Domain,
  ModelMetadataSummary,
  PermissionMode,
  ProviderConfig,
  ProviderKind,
} from '../domain/types.js';

const HARNIX_SETTINGS_KEY = 'harnix_settings';
const ACTIVE_PROVIDER_KEY = 'active_provider_id';
const PROVIDER_MODEL_META_KEY = 'provider_model_meta';

export interface ResolvedExecutionConfig {
  readonly binding: AgentBinding;
  readonly settings: HarnixSettings;
  readonly provider?: ProviderConfig;
  readonly agentRef: string;
}

export class AgentService {
  private readonly senvLoader: SenvProviderLoader;
  readonly catalog: ModelsDevCatalog;
  private readonly acpModelCache: AcpModelDiskCache;
  private readonly homeDir: string | undefined;
  private readonly cachedAcpModelMemo = new Map<
    string,
    { readonly value: string | undefined; readonly at: number }
  >();
  private static readonly ACP_MODEL_MEMO_TTL_MS = 5000;

  constructor(
    private readonly store: SqliteStore,
    private readonly secrets: SecretStore,
    private readonly bridge: AgentExecutionPort,
    senvLoader?: SenvProviderLoader,
    catalog?: ModelsDevCatalog,
    options?: { readonly acpModelCache?: AcpModelDiskCache; readonly homeDir?: string },
  ) {
    this.senvLoader = senvLoader ?? new SenvProviderLoader();
    this.catalog = catalog ?? new ModelsDevCatalog();
    this.acpModelCache = options?.acpModelCache ?? new AcpModelDiskCache();
    this.homeDir = options?.homeDir;
  }

  listDescriptors(): readonly HarnessDescriptor[] {
    return this.bridge.listDescriptors();
  }

  getHarnixSettings(): HarnixSettings {
    const raw = this.store.getSetting<unknown>(HARNIX_SETTINGS_KEY);
    if (!raw) {
      const defaults = defaultHarnixSettings();
      this.store.setSetting(HARNIX_SETTINGS_KEY, defaults);
      return defaults;
    }
    const normalized = normalizeHarnixSettings(raw);
    let upgradedAny = false;
    const upgradedAgents: Record<string, AcpAgentEntry> = {};
    for (const [id, entry] of Object.entries(normalized.acp.agents)) {
      const { entry: nextEntry, changed } = upgradeAcpAgentEntry(entry);
      upgradedAgents[id] = nextEntry;
      if (changed) upgradedAny = true;
    }
    if (upgradedAny) {
      const migrated: HarnixSettings = {
        ...normalized,
        acp: {
          ...normalized.acp,
          agents: upgradedAgents,
        },
      };
      this.store.setSetting(HARNIX_SETTINGS_KEY, migrated);
      return migrated;
    }
    return normalized;
  }

  updateHarnixSettings(patch: {
    readonly defaultKind?: HarnessKind;
    readonly native?: Partial<HarnixSettings['native']>;
    readonly pi?: Partial<HarnixSettings['pi']>;
    readonly acp?: Partial<HarnixSettings['acp']>;
  }): HarnixSettings {
    const current = this.getHarnixSettings();
    const merged: HarnixSettings = normalizeHarnixSettings({
      ...current,
      ...(patch.defaultKind ? { defaultKind: patch.defaultKind } : {}),
      native: { ...current.native, ...(patch.native ?? {}) },
      pi: { ...current.pi, ...(patch.pi ?? {}) },
      acp: {
        ...current.acp,
        ...(patch.acp ?? {}),
        defaults: { ...current.acp.defaults, ...(patch.acp?.defaults ?? {}) },
        agents: { ...current.acp.agents, ...(patch.acp?.agents ?? {}) },
      },
    });
    validateHarnixSettings(merged);
    this.store.setSetting(HARNIX_SETTINGS_KEY, merged);
    return merged;
  }

  setDefaultHarnessKind(kind: HarnessKind): HarnixSettings {
    // Switching defaultKind preserves native/pi/acp sub-settings intact
    return this.updateHarnixSettings({ defaultKind: kind });
  }

  setAcpReadonlyOnly(readonlyOnly: boolean): HarnixSettings {
    const current = this.getHarnixSettings();
    const updatedAgents: Record<string, AcpAgentEntry> = {};
    for (const [id, entry] of Object.entries(current.acp.agents)) {
      updatedAgents[id] = {
        ...entry,
        permission: {
          ...entry.permission,
          allowWrite: readonlyOnly ? false : true,
          allowExecute: readonlyOnly ? false : true,
        },
      };
    }
    return this.updateHarnixSettings({
      acp: {
        defaults: { ...current.acp.defaults, readonlyOnly },
        agents: updatedAgents,
      },
    });
  }

  // ---- Providers ----

  listProviders(): ProviderConfig[] {
    return this.store.listProviders();
  }

  getProvider(id: string): ProviderConfig | undefined {
    return this.store.getProvider(id);
  }

  addProvider(input: CreateProviderInput): ProviderConfig {
    const id = input.id.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(id)) {
      throw new Error(`Invalid provider id '${input.id}'.`);
    }
    let secretRef: string | undefined;
    if (input.apiKey && input.apiKey.trim().length > 0) {
      secretRef = `provider:${id}:apiKey`;
      this.secrets.set(secretRef, input.apiKey.trim());
    }
    const models = [
      ...new Set([input.defaultModel.trim(), ...(input.models ?? []).map((m) => m.trim())].filter(Boolean)),
    ];
    return this.store.upsertProvider({
      id,
      name: input.name.trim(),
      kind: input.kind,
      baseUrl: input.baseUrl.trim(),
      ...(input.apiKeyEnv?.trim() ? { apiKeyEnv: input.apiKeyEnv.trim() } : {}),
      ...(secretRef ? { secretRef } : {}),
      defaultModel: input.defaultModel.trim(),
      models,
      enabled: input.enabled ?? true,
    });
  }

  removeProvider(id: string): boolean {
    const existing = this.store.getProvider(id);
    if (existing?.secretRef && !existing.secretRef.startsWith('senv:')) {
      this.secrets.delete(existing.secretRef);
    }
    const deleted = this.store.deleteProvider(id);
    if (deleted) {
      const metaMap = this.getStoredModelMetaMap();
      if (id in metaMap) {
        delete metaMap[id];
        this.store.setSetting(PROVIDER_MODEL_META_KEY, metaMap);
      }
      if (this.getActiveProviderId() === id) {
        const next = this.store.listProviders().find((p) => p.enabled);
        this.store.setSetting(ACTIVE_PROVIDER_KEY, next?.id ?? null);
      }
    }
    return deleted;
  }

  setProviderEnabled(id: string, enabled: boolean): ProviderConfig {
    const existing = this.store.getProvider(id);
    if (!existing) throw new Error(`Provider '${id}' not found.`);
    const updated = this.store.upsertProvider({
      id: existing.id,
      name: existing.name,
      kind: existing.kind,
      baseUrl: existing.baseUrl,
      ...(existing.apiKeyEnv ? { apiKeyEnv: existing.apiKeyEnv } : {}),
      ...(existing.secretRef ? { secretRef: existing.secretRef } : {}),
      defaultModel: existing.defaultModel,
      models: existing.models,
      enabled,
    });
    if (!enabled && this.getActiveProviderId() === id) {
      const fallback = this.store.listProviders().find((p) => p.enabled && p.id !== id);
      this.store.setSetting(ACTIVE_PROVIDER_KEY, fallback?.id ?? null);
    }
    return updated;
  }

  getActiveProviderId(): string | undefined {
    const saved = this.store.getSetting<string | null>(ACTIVE_PROVIDER_KEY);
    if (typeof saved === 'string' && saved.trim().length > 0) {
      const found = this.store.getProvider(saved);
      if (found && found.enabled) return found.id;
    }
    const settings = this.getHarnixSettings();
    const fromSettings = settings.native.providerInstanceId ?? settings.pi.providerInstanceId;
    if (fromSettings) {
      const found = this.store.getProvider(fromSettings);
      if (found && found.enabled) return found.id;
    }
    return this.store.listProviders().find((p) => p.enabled)?.id;
  }

  getActiveProvider(): ProviderConfig | undefined {
    const id = this.getActiveProviderId();
    return id ? this.store.getProvider(id) : undefined;
  }

  useProvider(id: string): ProviderConfig {
    const target = this.store.getProvider(id);
    if (!target) throw new Error(`Provider '${id}' not found.`);
    const ensured = target.enabled ? target : this.setProviderEnabled(id, true);
    this.store.setSetting(ACTIVE_PROVIDER_KEY, ensured.id);
    // Sync native & pi default provider pointers so runtime bindings align immediately
    this.updateHarnixSettings({
      native: { providerInstanceId: ensured.id, model: ensured.defaultModel },
      pi: { providerInstanceId: ensured.id, model: ensured.defaultModel },
    });
    return ensured;
  }

  private getStoredModelMetaMap(): Record<string, Record<string, ModelMetadataSummary>> {
    const raw = this.store.getSetting<Record<string, Record<string, ModelMetadataSummary>>>(
      PROVIDER_MODEL_META_KEY,
    );
    return raw && typeof raw === 'object' ? { ...raw } : {};
  }

  private saveProviderModelMeta(
    providerId: string,
    meta: Readonly<Record<string, ModelMetadataSummary>>,
  ): void {
    if (Object.keys(meta).length === 0) return;
    const all = this.getStoredModelMetaMap();
    all[providerId] = { ...meta };
    this.store.setSetting(PROVIDER_MODEL_META_KEY, all);
  }

  getModelMetadata(providerId: string | undefined, modelId: string): ModelMetadataSummary | undefined {
    if (providerId) {
      const stored = this.getStoredModelMetaMap()[providerId]?.[modelId];
      if (stored) return stored;
    }
    const catalogHint = providerId?.startsWith('senv-') ? providerId.slice(5) : providerId;
    const entry = this.catalog.lookupModelMetadata(modelId, catalogHint);
    if (!entry) return undefined;
    return {
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.outputLimit !== undefined ? { outputLimit: entry.outputLimit } : {}),
      reasoning: entry.reasoning,
    };
  }

  // ---- models.dev Catalog Integration ----

  getCatalogStatus(): CatalogStatus {
    return this.catalog.getStatus();
  }

  async refreshCatalog(signal?: AbortSignal): Promise<CatalogStatus> {
    return this.catalog.refresh(signal ? { signal } : undefined);
  }

  async ensureCatalogLoaded(allowNetwork = true): Promise<CatalogStatus> {
    return this.catalog.ensureLoaded({ allowNetwork });
  }

  listCatalogProviders(options?: { readonly query?: string; readonly requireBaseUrl?: boolean }): CatalogProviderEntry[] {
    return this.catalog.listProviders(options);
  }

  getCatalogProvider(catalogId: string): CatalogProviderEntry | undefined {
    return this.catalog.getProvider(catalogId);
  }

  addProviderFromCatalog(
    catalogId: string,
    options?: {
      readonly id?: string;
      readonly baseUrl?: string;
      readonly kind?: ProviderKind;
      readonly apiKeyEnv?: string;
      readonly apiKey?: string;
      readonly models?: readonly string[];
      readonly defaultModel?: string;
      readonly activate?: boolean;
    },
  ): ProviderConfig {
    const entry = this.catalog.getProvider(catalogId);
    if (!entry) {
      throw new Error(
        `Provider '${catalogId}' not found in models.dev catalog. Run 'orc provider catalog refresh' first.`,
      );
    }
    const baseUrl = (options?.baseUrl?.trim() || entry.defaultBaseUrl).trim();
    if (!baseUrl) {
      throw new Error(
        `Catalog provider '${entry.id}' has no default base URL in models.dev. Pass --base-url explicitly.`,
      );
    }
    const id = sanitizeProviderId(options?.id ?? entry.id);
    const models =
      options?.models && options.models.length > 0
        ? [...new Set(options.models.map((m) => m.trim()).filter(Boolean))]
        : entry.models.map((m) => m.id);
    const defaultModel = options?.defaultModel?.trim() || models[0] || entry.defaultModel;
    const apiKeyEnv =
      options?.apiKeyEnv?.trim() ||
      entry.env.find((envName) => Boolean(process.env[envName]?.trim())) ||
      entry.env[0];

    const saved = this.addProvider({
      id,
      name: entry.name,
      kind: options?.kind ?? entry.kind,
      baseUrl,
      ...(apiKeyEnv && !options?.apiKey ? { apiKeyEnv } : {}),
      ...(options?.apiKey ? { apiKey: options.apiKey } : {}),
      defaultModel,
      models,
      enabled: true,
    });

    const meta: Record<string, ModelMetadataSummary> = {};
    for (const m of entry.models) {
      if (models.includes(m.id)) {
        meta[m.id] = {
          ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
          ...(m.outputLimit !== undefined ? { outputLimit: m.outputLimit } : {}),
          reasoning: m.reasoning,
        };
      }
    }
    this.saveProviderModelMeta(saved.id, meta);

    if (options?.activate !== false) {
      return this.useProvider(saved.id);
    }
    return saved;
  }

  // ---- senv Provider Integration ----

  async listSenvProviders(): Promise<SenvProviderProfile[]> {
    return this.senvLoader.loadProfiles();
  }

  async syncProvidersFromSenv(options?: {
    readonly aliases?: readonly string[];
    readonly kind?: ProviderKind;
    readonly noPrefix?: boolean;
    readonly activate?: boolean;
  }): Promise<{
    readonly synced: readonly ProviderConfig[];
    readonly profiles: readonly SenvProviderProfile[];
  }> {
    const profiles = await this.senvLoader.loadProfiles(options?.aliases);
    const synced: ProviderConfig[] = [];

    for (const profile of profiles) {
      const id = sanitizeProviderId(
        options?.noPrefix ? profile.alias : `senv-${profile.alias}`,
      );
      const target = mapSenvProfileToOrcTarget(profile, options?.kind);
      const secretRef = toOrcSenvSecretRef(profile.credentialRef);

      const saved = this.store.upsertProvider({
        id,
        name: `senv:${profile.alias}`,
        kind: target.kind,
        baseUrl: target.baseUrl,
        ...(secretRef ? { secretRef } : {}),
        defaultModel: profile.defaultModel,
        models: profile.models,
        enabled: true,
      });
      this.saveProviderModelMeta(saved.id, profile.modelMeta);
      synced.push(saved);
    }

    if (synced.length > 0 && (options?.activate === true || (options?.activate !== false && synced.length === 1))) {
      this.useProvider(synced[0]!.id);
    }

    return { synced, profiles };
  }

  // ---- ACP Discovery & Probing ----

  async discoverLocalAgents(options?: {
    readonly sync?: boolean;
    readonly enableWrite?: boolean;
  }): Promise<{
    readonly discovered: readonly DiscoveredLocalAgent[];
    readonly syncedIds: readonly string[];
  }> {
    const discovered = await this.bridge.discoverLocalAcpAgents();
    const syncedIds: string[] = [];

    if (options?.sync) {
      const current = this.getHarnixSettings();
      const nextAgents: Record<string, AcpAgentEntry> = { ...current.acp.agents };
      const allowWrite = options.enableWrite === true && !current.acp.defaults.readonlyOnly;

      for (const item of discovered) {
        if (item.status === 'not_found') continue;

        const existing = nextAgents[item.id];
        const suggested = item.suggestedEntry;
        nextAgents[item.id] = {
          ...suggested,
          enabled: existing ? existing.enabled : true,
          cwdPolicy: existing?.cwdPolicy ?? suggested.cwdPolicy,
          initTimeoutMs: existing?.initTimeoutMs ?? suggested.initTimeoutMs,
          promptTimeoutMs: existing?.promptTimeoutMs ?? suggested.promptTimeoutMs,
          idleTimeoutMs: existing?.idleTimeoutMs ?? suggested.idleTimeoutMs,
          ...(existing?.idleTimeoutAction ?? suggested.idleTimeoutAction
            ? { idleTimeoutAction: existing?.idleTimeoutAction ?? suggested.idleTimeoutAction }
            : {}),
          permission: existing?.permission ?? {
            ...suggested.permission,
            allowWrite,
            allowExecute: allowWrite,
          },
        };
        syncedIds.push(item.id);
      }

      const defaultAgentId =
        current.acp.defaultAgentId && nextAgents[current.acp.defaultAgentId]
          ? current.acp.defaultAgentId
          : syncedIds[0] ?? current.acp.defaultAgentId;

      this.updateHarnixSettings({
        acp: {
          defaultAgentId,
          agents: nextAgents,
        },
      });
    }

    return { discovered, syncedIds };
  }

  upsertAcpAgent(entry: AcpAgentEntry, setAsDefault = false): HarnixSettings {
    const current = this.getHarnixSettings();
    return this.updateHarnixSettings({
      acp: {
        ...(setAsDefault ? { defaultAgentId: entry.id } : {}),
        agents: {
          ...current.acp.agents,
          [entry.id]: entry,
        },
      },
    });
  }

  updateAcpAgentTimeouts(
    agentId: string,
    patch: {
      readonly initTimeoutMs?: number;
      readonly promptTimeoutMs?: number;
      readonly idleTimeoutMs?: number;
      readonly idleTimeoutAction?: AcpIdleTimeoutAction;
    },
  ): AcpAgentEntry {
    const current = this.getHarnixSettings();
    const existing = current.acp.agents[agentId];
    if (!existing) {
      throw new Error(`Unknown ACP agent '${agentId}'. Run 'orc agent list' to inspect configured agents.`);
    }
    const nextEntry: AcpAgentEntry = {
      ...existing,
      ...(patch.initTimeoutMs !== undefined ? { initTimeoutMs: patch.initTimeoutMs } : {}),
      ...(patch.promptTimeoutMs !== undefined ? { promptTimeoutMs: patch.promptTimeoutMs } : {}),
      ...(patch.idleTimeoutMs !== undefined ? { idleTimeoutMs: patch.idleTimeoutMs } : {}),
      ...(patch.idleTimeoutAction !== undefined
        ? { idleTimeoutAction: patch.idleTimeoutAction }
        : {}),
    };
    const updated = this.upsertAcpAgent(nextEntry);
    return updated.acp.agents[agentId]!;
  }

  /**
   * One-click sync & optional activation for a single discovered local ACP agent.
   */
  syncDiscoveredAcpAgent(
    discovered: DiscoveredLocalAgent,
    options?: { readonly setAsDefault?: boolean; readonly enableWrite?: boolean },
  ): AcpAgentEntry {
    const current = this.getHarnixSettings();
    const existing = current.acp.agents[discovered.id];
    const suggested = discovered.suggestedEntry;
    const allowWrite =
      options?.enableWrite !== undefined
        ? options.enableWrite && !current.acp.defaults.readonlyOnly
        : existing?.permission.allowWrite ?? !current.acp.defaults.readonlyOnly;

    const entry: AcpAgentEntry = {
      ...suggested,
      enabled: true,
      cwdPolicy: existing?.cwdPolicy ?? suggested.cwdPolicy,
      initTimeoutMs: existing?.initTimeoutMs ?? suggested.initTimeoutMs,
      promptTimeoutMs: existing?.promptTimeoutMs ?? suggested.promptTimeoutMs,
      idleTimeoutMs: existing?.idleTimeoutMs ?? suggested.idleTimeoutMs,
      ...(existing?.idleTimeoutAction ?? suggested.idleTimeoutAction
        ? { idleTimeoutAction: existing?.idleTimeoutAction ?? suggested.idleTimeoutAction }
        : {}),
      permission: existing?.permission ?? {
        ...suggested.permission,
        allowWrite,
        allowExecute: allowWrite,
      },
    };

    this.upsertAcpAgent(entry, options?.setAsDefault === true);
    return entry;
  }

  async probe(options: {
    readonly kind?: HarnessKind;
    readonly providerId?: string;
    readonly acpAgentId?: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
  }): Promise<HarnessHealthCheckResult> {
    const settings = this.getHarnixSettings();
    const kind = options.kind ?? settings.defaultKind;
    const providerId =
      options.providerId ??
      (kind === 'native'
        ? settings.native.providerInstanceId
        : kind === 'pi'
          ? settings.pi.providerInstanceId
          : undefined);
    const provider = providerId ? this.store.getProvider(providerId) : undefined;
    return this.bridge.probe({
      kind,
      settings,
      ...(provider ? { provider } : {}),
      ...(options.acpAgentId ? { acpAgentId: options.acpAgentId } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  /**
   * Persists live ACP session model metadata observed during execution so subsequent
   * TUI renders and restarts immediately display the agent's real active model.
   */
  recordLiveAcpModels(acpAgentId: string, state: AcpSessionModelsState): void {
    if (state.availableModels.length === 0 && !state.currentModelId) return;
    try {
      this.acpModelCache.set(acpAgentId, state);
    } catch {
      // Non-fatal cache write error
    }
    this.cachedAcpModelMemo.delete(acpAgentId);
  }

  /**
   * Synchronously resolves an ACP agent's effective default/current model ID (< 2ms,
   * zero subprocesses) using strict authority order:
   * 1. Live ACP connection/pool cache for the active session or agent
   * 2. Authoritative local agent config (when it provides a model list, e.g. codex/opencode/claude-code)
   * 3. Persistent disk cache (`~/.orc/cache/acp-models.json`, including stale fallback)
   * 4. Display-only local config fallback (e.g. antigravity settings.json before first live run/probe)
   */
  getCachedAcpModelId(acpAgentId: string, sessionId?: string): string | undefined {
    const live = this.bridge.getCachedAcpModels?.(acpAgentId, sessionId);
    if (live?.currentModelId) {
      return live.currentModelId;
    }

    const now = Date.now();
    const memo = this.cachedAcpModelMemo.get(acpAgentId);
    if (memo && now - memo.at < AgentService.ACP_MODEL_MEMO_TTL_MS) {
      return memo.value;
    }

    const local = readLocalAcpAgentModels(acpAgentId, this.homeDir);
    let resolved: string | undefined;
    if (local && local.availableModels.length > 0 && local.currentModelId) {
      resolved = local.currentModelId;
    } else {
      const disk = this.acpModelCache.get(acpAgentId, Number.POSITIVE_INFINITY);
      resolved = disk?.currentModelId ?? local?.currentModelId;
    }

    this.cachedAcpModelMemo.set(acpAgentId, { value: resolved, at: now });
    return resolved;
  }

  async listAcpModels(
    acpAgentId: string,
    cwd?: string,
    options?: { readonly forceLiveProbe?: boolean; readonly signal?: AbortSignal },
  ): Promise<ResolvedAcpModelsState> {
    const local = readLocalAcpAgentModels(acpAgentId, this.homeDir);

    // Fast authoritative path (< 2ms): use agent's own local config/cache unless live probe forced
    if (!options?.forceLiveProbe) {
      const cached = this.acpModelCache.get(acpAgentId);
      if (local && local.availableModels.length > 0) {
        if (local.isCompleteCatalog || !cached || cached.availableModels.length === 0) {
          return local;
        }
        return mergeLocalAndLiveAcpModels(local, {
          ...(cached.currentModelId ? { currentModelId: cached.currentModelId } : {}),
          availableModels: cached.availableModels,
          source: 'config_option',
          ...(cached.configId ? { configId: cached.configId } : {}),
        });
      }
      if (cached && (cached.availableModels.length > 0 || cached.currentModelId)) {
        return local ? mergeLocalAndLiveAcpModels(local, {
          ...(cached.currentModelId ? { currentModelId: cached.currentModelId } : {}),
          availableModels: cached.availableModels,
          source: 'config_option',
          ...(cached.configId ? { configId: cached.configId } : {}),
        }) : cached;
      }
    }

    const settings = this.getHarnixSettings();
    const live = await this.bridge.probeAcpModels({
      settings,
      acpAgentId,
      ...(cwd ? { cwd } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.forceLiveProbe ? { skipPoolCache: true } : {}),
    });

    if (live.availableModels.length > 0 || live.currentModelId) {
      this.recordLiveAcpModels(acpAgentId, live);
    }

    return mergeLocalAndLiveAcpModels(local, live);
  }

  // ---- Binding Resolution ----

  resolveBinding(options: {
    readonly domain: Domain;
    readonly subtaskBinding?: AgentBinding;
    readonly sessionBinding?: AgentBinding;
    readonly overrideBinding?: AgentBinding;
    readonly permissionModeOverride?: PermissionMode;
  }): ResolvedExecutionConfig {
    const settings = this.getHarnixSettings();
    const base =
      options.overrideBinding ??
      options.subtaskBinding ??
      options.sessionBinding ??
      options.domain.defaultBinding;

    const harnessKind: HarnessKind = base?.harnessKind ?? settings.defaultKind;
    const permissionMode: PermissionMode =
      options.permissionModeOverride ?? base?.permissionMode ?? 'ask';

    if (harnessKind === 'acp') {
      const acpAgentId = base?.acpAgentId ?? settings.acp.defaultAgentId;
      if (!acpAgentId) {
        throw new Error(
          `No ACP agent configured for domain '${options.domain.slug}'. Run 'orc agent discover --sync' or pass '--agent acp:<id>'.`,
        );
      }
      const binding: AgentBinding = {
        harnessKind: 'acp',
        acpAgentId,
        ...(base?.model ? { model: base.model } : {}),
        permissionMode,
      };
      return {
        binding,
        settings,
        agentRef: `acp:${acpAgentId}`,
      };
    }

    // native or pi
    const kindSettings = harnessKind === 'native' ? settings.native : settings.pi;
    const enabledProviders = this.store.listProviders().filter((p) => p.enabled);
    const candidateProviderId =
      base?.providerId ?? kindSettings.providerInstanceId ?? enabledProviders[0]?.id;
    if (!candidateProviderId) {
      throw new Error(
        `No provider configured for '${harnessKind}' harness. Add one via 'orc provider add' or switch to an ACP agent.`,
      );
    }

    if (
      options.domain.allowedProviders &&
      options.domain.allowedProviders.length > 0 &&
      !options.domain.allowedProviders.includes(candidateProviderId)
    ) {
      throw new Error(
        `Provider '${candidateProviderId}' is not permitted in domain '${options.domain.slug}' (allowed: ${options.domain.allowedProviders.join(', ')}).`,
      );
    }

    const provider = this.store.getProvider(candidateProviderId);
    if (!provider) {
      throw new Error(`Provider '${candidateProviderId}' not found.`);
    }
    if (!provider.enabled) {
      throw new Error(`Provider '${candidateProviderId}' is disabled.`);
    }

    const model = base?.model ?? kindSettings.model ?? provider.defaultModel;
    const binding: AgentBinding = {
      harnessKind,
      providerId: provider.id,
      model,
      permissionMode,
    };
    return {
      binding,
      settings,
      provider,
      agentRef: `${harnessKind}:${provider.id}`,
    };
  }
}

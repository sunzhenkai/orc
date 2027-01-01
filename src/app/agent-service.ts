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
import {
  DEFAULT_AGENT_PRESETS_CONFIG,
  filterAgentPresetsForDomain,
  isAgentPresetAllowedInDomain,
  normalizeAgentPresetDomains,
  normalizeAgentPresetId,
  normalizeAgentPresetsConfig,
  parseBindingSpec,
  parsePresetReference,
  parseReasoningEffortStrict,
  stripBindingPermission,
  toAgentPresetBinding,
  type AgentBinding,
  type AgentPreset,
  type AgentPresetsConfig,
  type CreateProviderInput,
  type Domain,
  type ModelMetadataSummary,
  type PermissionMode,
  type ProviderConfig,
  type ProviderKind,
  type ReasoningEffort,
} from '../domain/types.js';

import { DomainService } from './domain-service.js';
import {
  resolveMutationScope,
  type MutationScope,
} from './mutation-scope.js';

const HARNIX_SETTINGS_KEY = 'harnix_settings';
const ACTIVE_PROVIDER_KEY = 'active_provider_id';
const PROVIDER_MODEL_META_KEY = 'provider_model_meta';
const AGENT_PRESETS_KEY = 'agent_presets';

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
  private readonly domains: DomainService;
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
    options?: {
      readonly acpModelCache?: AcpModelDiskCache;
      readonly homeDir?: string;
      readonly domains?: DomainService;
    },
  ) {
    this.senvLoader = senvLoader ?? new SenvProviderLoader();
    this.catalog = catalog ?? new ModelsDevCatalog();
    this.acpModelCache = options?.acpModelCache ?? new AcpModelDiskCache();
    this.homeDir = options?.homeDir;
    this.domains = options?.domains ?? new DomainService(store);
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
    if (input.kind !== 'openai-compatible' && input.kind !== 'anthropic') {
      throw new Error(
        `Invalid provider kind '${String(input.kind)}'. Expected 'openai-compatible' or 'anthropic'.`,
      );
    }
    const existing = this.store.getProvider(id);
    let secretRef: string | undefined = existing?.secretRef;
    let apiKeyEnv: string | undefined = existing?.apiKeyEnv;
    if (input.apiKey && input.apiKey.trim().length > 0) {
      secretRef = `provider:${id}:apiKey`;
      this.secrets.set(secretRef, input.apiKey.trim());
    }
    if (input.apiKeyEnv !== undefined) {
      apiKeyEnv = input.apiKeyEnv.trim() || undefined;
    }
    const models = [
      ...new Set([input.defaultModel.trim(), ...(input.models ?? []).map((m) => m.trim())].filter(Boolean)),
    ];
    return this.store.upsertProvider({
      id,
      name: input.name.trim(),
      kind: input.kind,
      baseUrl: input.baseUrl.trim(),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(secretRef ? { secretRef } : {}),
      defaultModel: input.defaultModel.trim(),
      models,
      enabled: input.enabled ?? existing?.enabled ?? true,
    });
  }

  private syncFallbackAfterProviderUnavailable(unavailableId: string): void {
    const fallback = this.store.listProviders().find((p) => p.enabled && p.id !== unavailableId);
    if (this.getActiveProviderId() === unavailableId || !this.getActiveProviderId()) {
      this.store.setSetting(ACTIVE_PROVIDER_KEY, fallback?.id ?? null);
    }
    const settings = this.getHarnixSettings();
    const nativeMatches = settings.native.providerInstanceId === unavailableId;
    const piMatches = settings.pi.providerInstanceId === unavailableId;
    if (nativeMatches || piMatches) {
      if (fallback) {
        this.updateHarnixSettings({
          ...(nativeMatches
            ? { native: { providerInstanceId: fallback.id, model: fallback.defaultModel } }
            : {}),
          ...(piMatches
            ? { pi: { providerInstanceId: fallback.id, model: fallback.defaultModel } }
            : {}),
        });
      } else {
        const nextNative = { ...settings.native };
        if (nativeMatches) {
          delete nextNative.providerInstanceId;
          delete nextNative.model;
        }
        const nextPi = { ...settings.pi };
        if (piMatches) {
          delete nextPi.providerInstanceId;
          delete nextPi.model;
        }
        const cleaned = normalizeHarnixSettings({
          ...settings,
          native: nextNative,
          pi: nextPi,
        });
        validateHarnixSettings(cleaned);
        this.store.setSetting(HARNIX_SETTINGS_KEY, cleaned);
      }
    }
    const activePresetId = this.getActiveAgentPresetId();
    const activePreset = activePresetId ? this.getAgentPreset(activePresetId) : undefined;
    if (
      activePreset &&
      activePreset.binding.harnessKind !== 'acp' &&
      activePreset.binding.providerId === unavailableId
    ) {
      this.setActiveAgentPresetId(null);
    }
  }

  removeProvider(idRaw: string): boolean {
    const id = idRaw.trim().toLowerCase();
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
      this.syncFallbackAfterProviderUnavailable(id);
    }
    return deleted;
  }

  setProviderEnabled(idRaw: string, enabled: boolean): ProviderConfig {
    const id = idRaw.trim().toLowerCase();
    const existing = this.store.getProvider(id);
    if (!existing) throw new Error(`Provider '${idRaw}' not found.`);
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
    if (!enabled) {
      this.syncFallbackAfterProviderUnavailable(id);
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

  private lookupAcpModelContextWindow(acpAgentId: string, modelId: string): number | undefined {
    const trimmed = modelId.trim();
    if (!trimmed) return undefined;
    const slashIdx = trimmed.lastIndexOf('/');
    const bare = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : undefined;

    const findInModels = (
      models: readonly { readonly id: string; readonly contextWindow?: number }[] | undefined,
    ): number | undefined => {
      if (!models || models.length === 0) return undefined;
      for (const m of models) {
        if (
          m.id.trim() === trimmed &&
          typeof m.contextWindow === 'number' &&
          Number.isFinite(m.contextWindow) &&
          m.contextWindow > 0
        ) {
          return m.contextWindow;
        }
      }
      if (bare) {
        for (const m of models) {
          const mid = m.id.trim();
          const mSlash = mid.lastIndexOf('/');
          const mBare = mSlash >= 0 ? mid.slice(mSlash + 1) : mid;
          if (
            (mid === bare || mBare === bare) &&
            typeof m.contextWindow === 'number' &&
            Number.isFinite(m.contextWindow) &&
            m.contextWindow > 0
          ) {
            return m.contextWindow;
          }
        }
      } else {
        for (const m of models) {
          const mid = m.id.trim();
          const mSlash = mid.lastIndexOf('/');
          if (
            mSlash >= 0 &&
            mid.slice(mSlash + 1) === trimmed &&
            typeof m.contextWindow === 'number' &&
            Number.isFinite(m.contextWindow) &&
            m.contextWindow > 0
          ) {
            return m.contextWindow;
          }
        }
      }
      return undefined;
    };

    const live = this.bridge.getCachedAcpModels?.(acpAgentId);
    const liveCtx = findInModels(live?.availableModels);
    if (liveCtx !== undefined) return liveCtx;

    const disk = this.acpModelCache.get(acpAgentId, Number.POSITIVE_INFINITY);
    const diskCtx = findInModels(disk?.availableModels);
    if (diskCtx !== undefined) return diskCtx;

    const local = readLocalAcpAgentModels(acpAgentId, this.homeDir);
    return findInModels(local?.availableModels);
  }

  getModelMetadata(
    providerId: string | undefined,
    modelId: string,
    acpAgentId?: string,
  ): ModelMetadataSummary | undefined {
    const acpContextWindow = acpAgentId
      ? this.lookupAcpModelContextWindow(acpAgentId, modelId)
      : undefined;

    if (providerId) {
      const stored = this.getStoredModelMetaMap()[providerId]?.[modelId];
      if (stored) {
        return acpContextWindow !== undefined
          ? { ...stored, contextWindow: acpContextWindow }
          : stored;
      }
    }
    const catalogHint = providerId?.startsWith('senv-') ? providerId.slice(5) : providerId;
    const entry = this.catalog.lookupModelMetadata(modelId, catalogHint);
    if (acpContextWindow !== undefined) {
      return {
        contextWindow: acpContextWindow,
        ...(entry?.outputLimit !== undefined ? { outputLimit: entry.outputLimit } : {}),
        ...(entry ? { reasoning: entry.reasoning } : {}),
        ...(entry?.reasoningEfforts ? { reasoningEfforts: entry.reasoningEfforts } : {}),
      };
    }
    if (!entry) return undefined;
    return {
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.outputLimit !== undefined ? { outputLimit: entry.outputLimit } : {}),
      reasoning: entry.reasoning,
      ...(entry.reasoningEfforts ? { reasoningEfforts: entry.reasoningEfforts } : {}),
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
      const cachedAsLive = cached
        ? {
            ...(cached.currentModelId ? { currentModelId: cached.currentModelId } : {}),
            availableModels: cached.availableModels,
            source: 'config_option' as const,
            ...(cached.configId ? { configId: cached.configId } : {}),
            ...(cached.thoughtLevel ? { thoughtLevel: cached.thoughtLevel } : {}),
            ...(cached.modelThoughtLevels ? { modelThoughtLevels: cached.modelThoughtLevels } : {}),
          }
        : undefined;
      if (local && local.availableModels.length > 0) {
        if (local.isCompleteCatalog || !cachedAsLive || cachedAsLive.availableModels.length === 0) {
          return cachedAsLive
            ? {
                ...local,
                ...(cachedAsLive.thoughtLevel ? { thoughtLevel: cachedAsLive.thoughtLevel } : {}),
                ...(cachedAsLive.modelThoughtLevels
                  ? { modelThoughtLevels: cachedAsLive.modelThoughtLevels }
                  : {}),
              }
            : local;
        }
        return mergeLocalAndLiveAcpModels(local, cachedAsLive);
      }
      if (cached && cachedAsLive && (cached.availableModels.length > 0 || cached.currentModelId)) {
        return local ? mergeLocalAndLiveAcpModels(local, cachedAsLive) : cached;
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

  // ---- Agent + Model + Effort Presets ----

  getAgentPresetsConfig(): AgentPresetsConfig {
    const raw = this.store.getSetting<unknown>(AGENT_PRESETS_KEY);
    if (!raw) return DEFAULT_AGENT_PRESETS_CONFIG;
    return normalizeAgentPresetsConfig(raw);
  }

  private saveAgentPresetsConfig(config: AgentPresetsConfig): AgentPresetsConfig {
    const normalized = normalizeAgentPresetsConfig(config);
    this.store.setSetting(AGENT_PRESETS_KEY, normalized);
    return normalized;
  }

  listAgentPresets(options?: { readonly domainSlug?: string }): readonly AgentPreset[] {
    const presets = this.getAgentPresetsConfig().presets;
    return options?.domainSlug
      ? filterAgentPresetsForDomain(presets, options.domainSlug)
      : presets;
  }

  listAgentPresetsForDomain(domainSlug?: string): readonly AgentPreset[] {
    const presets = this.getAgentPresetsConfig().presets;
    if (!domainSlug?.trim()) return presets;
    return filterAgentPresetsForDomain(presets, domainSlug);
  }

  getAgentPreset(idRaw: string): AgentPreset | undefined {
    const cleaned = idRaw.trim().toLowerCase();
    if (!cleaned) return undefined;
    return this.getAgentPresetsConfig().presets.find((p) => p.id === cleaned);
  }

  getActiveAgentPresetId(): string | undefined {
    return this.getAgentPresetsConfig().activePresetId;
  }

  /**
   * Returns the persisted active preset only when it still matches the current default harness
   * settings (harness kind, target ACP/provider, and manual model override) and its target is usable.
   * Used uniformly by TUI, plain REPL, and CLI so ACP preset model + reasoningEffort stay consistent.
   */
  getEffectiveActivePreset(settingsOverride?: HarnixSettings): AgentPreset | undefined {
    const activeId = this.getActiveAgentPresetId();
    if (!activeId) return undefined;
    const preset = this.getAgentPreset(activeId);
    if (!preset) {
      this.setActiveAgentPresetId(null);
      return undefined;
    }
    const settings = settingsOverride ?? this.getHarnixSettings();
    if (preset.binding.harnessKind !== settings.defaultKind) {
      return undefined;
    }
    if (preset.binding.harnessKind === 'acp') {
      if (!preset.binding.acpAgentId || settings.acp.defaultAgentId !== preset.binding.acpAgentId) {
        return undefined;
      }
      const acpEntry = settings.acp.agents[preset.binding.acpAgentId];
      if (acpEntry && acpEntry.enabled === false) {
        this.setActiveAgentPresetId(null);
        return undefined;
      }
      return preset;
    }

    const kindSettings = preset.binding.harnessKind === 'native' ? settings.native : settings.pi;
    if (
      !preset.binding.providerId ||
      kindSettings.providerInstanceId !== preset.binding.providerId
    ) {
      return undefined;
    }
    if (
      preset.binding.model &&
      kindSettings.model &&
      kindSettings.model !== preset.binding.model
    ) {
      return undefined;
    }
    const provider = this.store.getProvider(preset.binding.providerId);
    if (!provider || !provider.enabled) {
      this.setActiveAgentPresetId(null);
      return undefined;
    }
    return preset;
  }

  setActiveAgentPresetId(idRaw: string | null): AgentPresetsConfig {
    const config = this.getAgentPresetsConfig();
    if (idRaw === null) {
      return this.saveAgentPresetsConfig({ presets: config.presets });
    }
    const id = idRaw.trim().toLowerCase();
    if (!config.presets.some((p) => p.id === id)) {
      throw new Error(`Agent preset '${idRaw}' not found.`);
    }
    return this.saveAgentPresetsConfig({ presets: config.presets, activePresetId: id });
  }

  validatePresetUsable(preset: AgentPreset, domain?: Domain): void {
    const targetDomain = domain ?? this.store.getActiveDomain() ?? this.store.listDomains()[0];
    if (targetDomain && !isAgentPresetAllowedInDomain(preset, targetDomain.slug)) {
      throw new Error(
        `Agent preset '${preset.id}' is not allowed in domain '${targetDomain.slug}' (allowed domains: ${preset.domains?.join(', ') ?? ''}).`,
      );
    }
    if (preset.binding.harnessKind === 'acp' && preset.binding.acpAgentId) {
      const settings = this.getHarnixSettings();
      const entry = settings.acp.agents[preset.binding.acpAgentId];
      if (entry && !entry.enabled) {
        throw new Error(`ACP agent '${preset.binding.acpAgentId}' is disabled.`);
      }
    }
    if (targetDomain) {
      this.resolveBinding({ domain: targetDomain, overrideBinding: preset.binding });
    }
  }

  saveAgentPreset(input: {
    readonly id: string;
    readonly label?: string;
    readonly binding: AgentBinding;
    readonly reasoningEffort: ReasoningEffort;
    readonly description?: string;
    readonly domains?: readonly string[] | null;
    readonly domain?: Domain;
    readonly skipValidation?: boolean;
    readonly activate?: boolean;
  }): AgentPreset {
    const id = normalizeAgentPresetId(input.id);
    const reasoningEffort = parseReasoningEffortStrict(input.reasoningEffort);
    const cleanBinding = stripBindingPermission(input.binding);
    if (cleanBinding.harnessKind === 'acp' && !cleanBinding.acpAgentId) {
      throw new Error(`ACP preset '${id}' requires an acpAgentId.`);
    }
    if (cleanBinding.harnessKind !== 'acp' && !cleanBinding.providerId) {
      throw new Error(`Preset '${id}' requires a providerId for '${cleanBinding.harnessKind}' harness.`);
    }

    const config = this.getAgentPresetsConfig();
    const existing = config.presets.find((p) => p.id === id);
    const domains =
      input.domains === null
        ? undefined
        : input.domains !== undefined
          ? normalizeAgentPresetDomains(input.domains)
          : existing?.domains;

    const nextPreset: AgentPreset = {
      id,
      ...(input.label?.trim() ? { label: input.label.trim() } : {}),
      binding: cleanBinding,
      reasoningEffort,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      ...(domains ? { domains } : {}),
    };

    if (!input.skipValidation) {
      if (nextPreset.domains && nextPreset.domains.length > 0) {
        const existingScopedDomains = nextPreset.domains
          .map((slug) => this.store.getDomainBySlug(slug))
          .filter((d): d is Domain => Boolean(d));
        if (existingScopedDomains.length > 0) {
          for (const scopedDomain of existingScopedDomains) {
            this.validatePresetUsable(nextPreset, scopedDomain);
          }
        } else if (nextPreset.binding.harnessKind === 'acp' && nextPreset.binding.acpAgentId) {
          const settings = this.getHarnixSettings();
          const entry = settings.acp.agents[nextPreset.binding.acpAgentId];
          if (entry && !entry.enabled) {
            throw new Error(`ACP agent '${nextPreset.binding.acpAgentId}' is disabled.`);
          }
        } else if (nextPreset.binding.providerId) {
          const prov = this.store.getProvider(nextPreset.binding.providerId);
          if (!prov) {
            throw new Error(`Provider '${nextPreset.binding.providerId}' not found.`);
          }
          if (!prov.enabled) {
            throw new Error(`Provider '${nextPreset.binding.providerId}' is disabled.`);
          }
        }
      } else {
        this.validatePresetUsable(nextPreset, input.domain);
      }
    }

    if (input.activate && nextPreset.domains && nextPreset.domains.length > 0) {
      const activateDomain =
        input.domain ?? this.store.getActiveDomain() ?? this.store.listDomains()[0];
      if (activateDomain && !isAgentPresetAllowedInDomain(nextPreset, activateDomain.slug)) {
        throw new Error(
          `Agent preset '${nextPreset.id}' is not allowed in domain '${activateDomain.slug}' (allowed domains: ${nextPreset.domains.join(', ')}).`,
        );
      }
    }

    const list = [...config.presets];
    const existingIdx = list.findIndex((p) => p.id === id);
    if (existingIdx >= 0) {
      list[existingIdx] = nextPreset;
    } else {
      list.push(nextPreset);
    }

    this.saveAgentPresetsConfig({
      presets: list,
      ...(input.activate ? { activePresetId: id } : config.activePresetId ? { activePresetId: config.activePresetId } : {}),
    });
    return nextPreset;
  }

  removeAgentPreset(idRaw: string): { readonly removed: boolean; readonly config: AgentPresetsConfig } {
    const id = idRaw.trim().toLowerCase();
    const config = this.getAgentPresetsConfig();
    const filtered = config.presets.filter((p) => p.id !== id);
    const removed = filtered.length !== config.presets.length;
    if (!removed) {
      return { removed: false, config };
    }
    const nextConfig = this.saveAgentPresetsConfig({
      presets: filtered,
      ...(config.activePresetId && config.activePresetId !== id
        ? { activePresetId: config.activePresetId }
        : {}),
    });
    return { removed: true, config: nextConfig };
  }

  moveAgentPreset(idRaw: string, positionOneBased: number): AgentPresetsConfig {
    const id = idRaw.trim().toLowerCase();
    const config = this.getAgentPresetsConfig();
    const fromIdx = config.presets.findIndex((p) => p.id === id);
    if (fromIdx < 0) {
      throw new Error(`Agent preset '${idRaw}' not found.`);
    }
    if (!Number.isInteger(positionOneBased) || positionOneBased < 1 || positionOneBased > config.presets.length) {
      throw new Error(
        `Invalid position '${positionOneBased}'. Expected an integer between 1 and ${config.presets.length}.`,
      );
    }
    const list = [...config.presets];
    const [moved] = list.splice(fromIdx, 1);
    list.splice(positionOneBased - 1, 0, moved!);
    return this.saveAgentPresetsConfig({
      presets: list,
      ...(config.activePresetId ? { activePresetId: config.activePresetId } : {}),
    });
  }

  /**
   * Activates a saved preset. Defaults to the active domain (writing `domain.defaultBinding`,
   * `domain.policy.session.mainBinding`, `mainReasoningEffort`, and `domain.policy.roles.main`)
   * unless `global: true` is passed, in which case global `harnix_settings`, `active_provider_id`,
   * and `activePresetId` are updated.
   */
  activateAgentPreset(
    idRaw: string,
    options?: {
      readonly domain?: Domain | string;
      readonly global?: boolean;
      readonly permissionMode?: PermissionMode;
    },
  ): {
    readonly preset: AgentPreset;
    readonly binding: AgentBinding;
    readonly scope: MutationScope;
  } {
    const preset = this.getAgentPreset(idRaw);
    if (!preset) {
      const known = this.listAgentPresets().map((p) => p.id).join(', ');
      throw new Error(
        `Agent preset '${idRaw}' not found.${known ? ` Available presets: ${known}.` : ''}`,
      );
    }

    const scope = resolveMutationScope(this.domains, {
      ...(options?.domain !== undefined ? { domain: options.domain } : {}),
      ...(options?.global !== undefined ? { global: options.global } : {}),
    });
    const validationDomain = scope.kind === 'domain' ? scope.domain : undefined;
    this.validatePresetUsable(preset, validationDomain);

    const binding = toAgentPresetBinding(
      preset,
      options?.permissionMode ? { permissionMode: options.permissionMode } : undefined,
    );

    if (scope.kind === 'domain') {
      const cleanBinding: AgentBinding = {
        ...stripBindingPermission(binding),
        reasoningEffort: preset.reasoningEffort,
      };
      this.domains.update(scope.domain.slug, {
        defaultBinding: cleanBinding,
      });
      const updatedDomain = this.domains.updatePolicy(scope.domain.slug, {
        session: {
          mainBinding: cleanBinding,
          mainReasoningEffort: preset.reasoningEffort,
        },
        roles: {
          main: {
            binding: cleanBinding,
          },
        },
      });
      return {
        preset,
        binding,
        scope: { kind: 'domain', domain: updatedDomain },
      };
    }

    if (preset.binding.harnessKind === 'acp') {
      this.updateHarnixSettings({
        defaultKind: 'acp',
        ...(preset.binding.acpAgentId ? { acp: { defaultAgentId: preset.binding.acpAgentId } } : {}),
      });
    } else {
      const provId = preset.binding.providerId;
      if (provId) {
        const prov = this.store.getProvider(provId);
        if (!prov) throw new Error(`Provider '${provId}' not found.`);
        if (!prov.enabled) throw new Error(`Provider '${provId}' is disabled.`);
        this.store.setSetting(ACTIVE_PROVIDER_KEY, prov.id);
        const model = preset.binding.model ?? prov.defaultModel;
        this.updateHarnixSettings({
          defaultKind: preset.binding.harnessKind,
          ...(preset.binding.harnessKind === 'native'
            ? { native: { providerInstanceId: prov.id, model } }
            : { pi: { providerInstanceId: prov.id, model } }),
        });
      }
    }

    this.setActiveAgentPresetId(preset.id);
    return { preset, binding, scope };
  }

  /**
   * Resolves either a preset reference (`preset:<id>` or bare `<presetId>`) or a raw
   * binding spec (`<native|pi|acp>:<target>[@model]`).
   */
  resolveBindingOrPresetSpec(
    specRaw: string,
    options?: {
      readonly model?: string;
      readonly permissionMode?: PermissionMode;
      readonly reasoningEffort?: ReasoningEffort;
      readonly domain?: Domain;
      readonly domainSlug?: string;
    },
  ): { readonly binding: AgentBinding; readonly preset?: AgentPreset } {
    const spec = specRaw.trim();
    const targetDomainSlug = options?.domain?.slug ?? options?.domainSlug;
    const assertPresetDomainAllowed = (preset: AgentPreset): void => {
      if (targetDomainSlug && !isAgentPresetAllowedInDomain(preset, targetDomainSlug)) {
        throw new Error(
          `Agent preset '${preset.id}' is not allowed in domain '${targetDomainSlug}' (allowed domains: ${preset.domains?.join(', ') ?? ''}).`,
        );
      }
    };
    const explicitPresetId = parsePresetReference(spec);
    if (explicitPresetId !== undefined) {
      const preset = this.getAgentPreset(explicitPresetId);
      if (!preset) {
        const known = this.listAgentPresets().map((p) => p.id).join(', ');
        throw new Error(
          `Unknown agent preset '${explicitPresetId}'.${known ? ` Available presets: ${known}.` : ' Add one via $preset add or $preset save.'}`,
        );
      }
      assertPresetDomainAllowed(preset);
      const baseBinding = toAgentPresetBinding(
        preset,
        options?.permissionMode ? { permissionMode: options.permissionMode } : undefined,
      );
      return {
        preset,
        binding: {
          ...baseBinding,
          ...(options?.model?.trim() ? { model: options.model.trim() } : {}),
          ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        },
      };
    }

    if (!spec.includes(':')) {
      const preset = this.getAgentPreset(spec);
      if (preset) {
        assertPresetDomainAllowed(preset);
        const baseBinding = toAgentPresetBinding(
          preset,
          options?.permissionMode ? { permissionMode: options.permissionMode } : undefined,
        );
        return {
          preset,
          binding: {
            ...baseBinding,
            ...(options?.model?.trim() ? { model: options.model.trim() } : {}),
            ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          },
        };
      }
      const known = this.listAgentPresets().map((p) => p.id).join(', ');
      throw new Error(
        `Invalid agent spec or unknown preset '${spec}'. Expected '<native|pi|acp>:<id>[@model]' or a saved preset${known ? ` (${known})` : ''}.`,
      );
    }

    const parsed = parseBindingSpec(spec, {
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
    });
    return {
      binding: {
        ...parsed,
        ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      },
    };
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

    const rawFallbackPreset = base ? undefined : this.getEffectiveActivePreset(settings);
    const fallbackPreset =
      rawFallbackPreset && isAgentPresetAllowedInDomain(rawFallbackPreset, options.domain.slug)
        ? rawFallbackPreset
        : undefined;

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
      const acpEntry = settings.acp.agents[acpAgentId];
      if (acpEntry && acpEntry.enabled === false) {
        throw new Error(`ACP agent '${acpAgentId}' is disabled.`);
      }
      const resolvedModel =
        base?.model ??
        (fallbackPreset?.binding.harnessKind === 'acp' &&
        fallbackPreset.binding.acpAgentId === acpAgentId
          ? fallbackPreset.binding.model
          : undefined);
      const resolvedEffort =
        base?.reasoningEffort ??
        (fallbackPreset?.binding.harnessKind === 'acp' &&
        fallbackPreset.binding.acpAgentId === acpAgentId
          ? fallbackPreset.reasoningEffort
          : undefined);
      const binding: AgentBinding = {
        harnessKind: 'acp',
        acpAgentId,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        permissionMode,
        ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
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

    const presetMatchesProvider =
      fallbackPreset?.binding.harnessKind === harnessKind &&
      fallbackPreset.binding.providerId === provider.id;
    const model =
      base?.model ??
      (provider.id === kindSettings.providerInstanceId ? kindSettings.model : undefined) ??
      (presetMatchesProvider ? fallbackPreset?.binding.model : undefined) ??
      provider.defaultModel;
    const resolvedEffort =
      base?.reasoningEffort ?? (presetMatchesProvider ? fallbackPreset?.reasoningEffort : undefined);
    const binding: AgentBinding = {
      harnessKind,
      providerId: provider.id,
      model,
      permissionMode,
      ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
    };
    return {
      binding,
      settings,
      provider,
      agentRef: `${harnessKind}:${provider.id}`,
    };
  }
}

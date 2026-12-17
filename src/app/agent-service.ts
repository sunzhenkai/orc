import type {
  AcpAgentEntry,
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
  PermissionMode,
  ProviderConfig,
  ProviderKind,
} from '../domain/types.js';

const HARNIX_SETTINGS_KEY = 'harnix_settings';

export interface ResolvedExecutionConfig {
  readonly binding: AgentBinding;
  readonly settings: HarnixSettings;
  readonly provider?: ProviderConfig;
  readonly agentRef: string;
}

export class AgentService {
  private readonly senvLoader: SenvProviderLoader;

  constructor(
    private readonly store: SqliteStore,
    private readonly secrets: SecretStore,
    private readonly bridge: AgentExecutionPort,
    senvLoader?: SenvProviderLoader,
  ) {
    this.senvLoader = senvLoader ?? new SenvProviderLoader();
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
    return normalizeHarnixSettings(raw);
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
    return this.store.deleteProvider(id);
  }

  // ---- senv Provider Integration ----

  async listSenvProviders(): Promise<SenvProviderProfile[]> {
    return this.senvLoader.loadProfiles();
  }

  async syncProvidersFromSenv(options?: {
    readonly aliases?: readonly string[];
    readonly kind?: ProviderKind;
    readonly noPrefix?: boolean;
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
      synced.push(saved);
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

  async listAcpModels(acpAgentId: string, cwd?: string): Promise<AcpSessionModelsState> {
    const settings = this.getHarnixSettings();
    return this.bridge.probeAcpModels({
      settings,
      acpAgentId,
      ...(cwd ? { cwd } : {}),
    });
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

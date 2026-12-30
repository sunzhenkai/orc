import type { SecretStore } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { HttpKbKnowledgeAdapter } from '../adapters/knowledge/http-kb-adapter.js';
import { LlmWikiKnowledgeAdapter } from '../adapters/knowledge/llmwiki-adapter.js';
import { LocalMarkdownKnowledgeAdapter } from '../adapters/knowledge/local-markdown-adapter.js';
import {
  McpKbKnowledgeAdapter,
  type McpKbToolCaller,
} from '../adapters/knowledge/mcp-kb-adapter.js';
import type {
  KnowledgeBindingConfig,
  ResolveKnowledgeBindingInput,
  ResolveKnowledgeBindingResult,
} from '../domain/capability-bindings.js';
import type { CapabilityActorRole } from '../domain/capability-contracts.js';
import {
  DEFAULT_KNOWLEDGE_REGISTRY_CONFIG,
  formatKnowledgeKeySource,
  isKnowledgeSourceAvailableInDomain,
  isKnowledgeVisibility,
  isKnowledgeWriteMode,
  normalizeKnowledgeSourceId,
  preflightKnowledgeWrite,
  resolveEffectiveKnowledgeSpace,
  type CreateKnowledgeSourceInput,
  type KnowledgeAdapter,
  type KnowledgeAdapterRuntimeContext,
  type KnowledgeDocRef,
  type KnowledgeDocument,
  type KnowledgeHealthResult,
  type KnowledgeJobStatusResult,
  type KnowledgeProviderKind,
  type KnowledgeRegistryConfig,
  type KnowledgeSearchHit,
  type KnowledgeSearchQuery,
  type KnowledgeSearchResponse,
  type KnowledgeSourceConfig,
  type KnowledgeSpace,
  type KnowledgeWriteInput,
  type KnowledgeWriteResult,
  type UpdateKnowledgeSourceInput,
} from '../domain/knowledge.js';

const KNOWLEDGE_REGISTRY_SETTING_KEY = 'knowledge_registry';

const KNOWN_SOURCE_KEYS = new Set<string>([
  'id',
  'name',
  'kind',
  'enabled',
  'readonly',
  'visibility',
  'domains',
  'defaultSpace',
  'domainSpaces',
  'baseUrl',
  'apiKeyEnv',
  'secretRef',
  'caCertPath',
  'caCertEnv',
  'rootDir',
  'defaultWriteMode',
  'config',
  'createdAt',
  'updatedAt',
]);

function knowledgeSecretRefForId(id: string): string {
  return `kb:${id}:api_key`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function cloneJsonValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function sanitizeStringMap(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeConfigBag(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const cloned = cloneJsonValue(raw);
  return Object.keys(cloned).length > 0 ? cloned : undefined;
}

function redactConfigForSnapshot(
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (/(?:api[_-]?key|token|secret|password|passwd|authorization)/iu.test(k)) {
      out[k] = '<redacted>';
    } else if (isPlainRecord(v)) {
      out[k] = redactConfigForSnapshot(v);
    } else {
      out[k] = cloneJsonValue(v);
    }
  }
  return out;
}

function extractUnknownSourceExtras(raw: Record<string, unknown>): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (KNOWN_SOURCE_KEYS.has(k) || v === undefined) continue;
    extras[k] = cloneJsonValue(v);
  }
  return extras;
}

function normalizeStoredSource(raw: unknown): KnowledgeSourceConfig | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
  const kind = typeof raw['kind'] === 'string' ? raw['kind'].trim() : '';
  if (!id || !kind) return undefined;

  const now = new Date().toISOString();
  const domains = Array.isArray(raw['domains'])
    ? raw['domains']
        .map((d) => (typeof d === 'string' ? d.trim() : ''))
        .filter(Boolean)
    : undefined;
  const domainSpaces = sanitizeStringMap(raw['domainSpaces']);
  const config = sanitizeConfigBag(raw['config']);

  return {
    id,
    name: typeof raw['name'] === 'string' && raw['name'].trim() ? raw['name'].trim() : id,
    kind,
    enabled: typeof raw['enabled'] === 'boolean' ? raw['enabled'] : true,
    ...(raw['readonly'] === true ? { readonly: true } : {}),
    visibility: isKnowledgeVisibility(raw['visibility']) ? raw['visibility'] : 'private',
    ...(domains && domains.length > 0 ? { domains } : {}),
    ...(typeof raw['defaultSpace'] === 'string' && raw['defaultSpace'].trim()
      ? { defaultSpace: raw['defaultSpace'].trim() }
      : {}),
    ...(domainSpaces ? { domainSpaces } : {}),
    ...(typeof raw['baseUrl'] === 'string' && raw['baseUrl'].trim()
      ? { baseUrl: raw['baseUrl'].trim().replace(/\/+$/u, '') }
      : {}),
    ...(typeof raw['apiKeyEnv'] === 'string' && raw['apiKeyEnv'].trim()
      ? { apiKeyEnv: raw['apiKeyEnv'].trim() }
      : {}),
    ...(typeof raw['secretRef'] === 'string' && raw['secretRef'].trim()
      ? { secretRef: raw['secretRef'].trim() }
      : {}),
    ...(typeof raw['caCertPath'] === 'string' && raw['caCertPath'].trim()
      ? { caCertPath: raw['caCertPath'].trim() }
      : {}),
    ...(typeof raw['caCertEnv'] === 'string' && raw['caCertEnv'].trim()
      ? { caCertEnv: raw['caCertEnv'].trim() }
      : {}),
    ...(typeof raw['rootDir'] === 'string' && raw['rootDir'].trim()
      ? { rootDir: raw['rootDir'].trim() }
      : {}),
    ...(isKnowledgeWriteMode(raw['defaultWriteMode'])
      ? { defaultWriteMode: raw['defaultWriteMode'] }
      : {}),
    ...(config ? { config } : {}),
    createdAt: typeof raw['createdAt'] === 'string' ? raw['createdAt'] : now,
    updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : now,
  };
}

interface StoredRegistryBundle {
  readonly config: KnowledgeRegistryConfig;
  readonly rawById: ReadonlyMap<string, Record<string, unknown>>;
  readonly extrasById: ReadonlyMap<string, Record<string, unknown>>;
  readonly unparsedEntries: readonly unknown[];
  readonly extraTopLevel: Readonly<Record<string, unknown>>;
}

export class KnowledgeService {
  private readonly adapters = new Map<KnowledgeProviderKind, KnowledgeAdapter>();
  private readonly mcpKbAdapter: McpKbKnowledgeAdapter;
  private readonly getKnowledgeBinding:
    | ((domainSlug: string) => KnowledgeBindingConfig | undefined)
    | undefined;
  private readonly resolveKnowledgeBinding:
    | ((input: ResolveKnowledgeBindingInput) => ResolveKnowledgeBindingResult)
    | undefined;

  constructor(
    private readonly store: SqliteStore,
    private readonly secrets: SecretStore,
    options?: {
      readonly adapters?: readonly KnowledgeAdapter[];
      readonly mcpToolCaller?: McpKbToolCaller;
      readonly getKnowledgeBinding?: (domainSlug: string) => KnowledgeBindingConfig | undefined;
      readonly resolveKnowledgeBinding?: (
        input: ResolveKnowledgeBindingInput,
      ) => ResolveKnowledgeBindingResult;
    },
  ) {
    this.getKnowledgeBinding = options?.getKnowledgeBinding;
    this.resolveKnowledgeBinding = options?.resolveKnowledgeBinding;
    this.registerAdapter(new LlmWikiKnowledgeAdapter());
    this.registerAdapter(new LocalMarkdownKnowledgeAdapter());
    this.registerAdapter(new HttpKbKnowledgeAdapter());
    this.mcpKbAdapter = new McpKbKnowledgeAdapter(options?.mcpToolCaller);
    this.registerAdapter(this.mcpKbAdapter);
    for (const adapter of options?.adapters ?? []) {
      this.registerAdapter(adapter);
    }
  }

  setMcpToolCaller(caller: McpKbToolCaller | undefined): void {
    this.mcpKbAdapter.setToolCaller(caller);
  }

  registerAdapter(adapter: KnowledgeAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  hasAdapter(kind: KnowledgeProviderKind): boolean {
    return this.adapters.has(kind);
  }

  getAdapterOptional(kind: KnowledgeProviderKind): KnowledgeAdapter | undefined {
    return this.adapters.get(kind);
  }

  getAdapter(kind: KnowledgeProviderKind): KnowledgeAdapter {
    const adapter = this.adapters.get(kind);
    if (!adapter) {
      throw new Error(
        `No knowledge adapter registered for kind '${kind}'. Registered kinds: ${this.listRegisteredKinds().join(', ')}.`,
      );
    }
    return adapter;
  }

  listRegisteredKinds(): readonly KnowledgeProviderKind[] {
    return [...this.adapters.keys()];
  }

  private readRegistryBundle(): StoredRegistryBundle {
    const raw = this.store.getSetting<unknown>(KNOWLEDGE_REGISTRY_SETTING_KEY);
    if (!isPlainRecord(raw)) {
      return {
        config: { ...DEFAULT_KNOWLEDGE_REGISTRY_CONFIG },
        rawById: new Map(),
        extrasById: new Map(),
        unparsedEntries: [],
        extraTopLevel: {},
      };
    }

    const extraTopLevel: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'defaultSourceId' || k === 'sources' || v === undefined) continue;
      extraTopLevel[k] = cloneJsonValue(v);
    }

    const sources: KnowledgeSourceConfig[] = [];
    const rawById = new Map<string, Record<string, unknown>>();
    const extrasById = new Map<string, Record<string, unknown>>();
    const unparsedEntries: unknown[] = [];
    const seen = new Set<string>();

    for (const item of Array.isArray(raw['sources']) ? raw['sources'] : []) {
      const normalized = normalizeStoredSource(item);
      if (!normalized) {
        unparsedEntries.push(cloneJsonValue(item));
        continue;
      }
      if (seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      sources.push(normalized);
      if (isPlainRecord(item)) {
        rawById.set(normalized.id, cloneJsonValue(item));
        const extras = extractUnknownSourceExtras(item);
        if (Object.keys(extras).length > 0) {
          extrasById.set(normalized.id, extras);
        }
      }
    }

    const rawDefault = raw['defaultSourceId'];
    const defaultSourceId =
      typeof rawDefault === 'string' && seen.has(rawDefault)
        ? rawDefault
        : sources[0]?.id;

    return {
      config: {
        ...(defaultSourceId ? { defaultSourceId } : {}),
        sources,
      },
      rawById,
      extrasById,
      unparsedEntries,
      extraTopLevel,
    };
  }

  getRegistryConfig(): KnowledgeRegistryConfig {
    return this.readRegistryBundle().config;
  }

  private saveRegistryConfig(
    config: KnowledgeRegistryConfig,
    bundle: StoredRegistryBundle,
    mutatedIds?: ReadonlySet<string>,
  ): void {
    const serializedSources: unknown[] = config.sources.map((src) => {
      const isMutated = mutatedIds ? mutatedIds.has(src.id) : true;
      const existingRaw = bundle.rawById.get(src.id);
      // Preserve untouched unknown-kind records completely verbatim.
      if (!isMutated && existingRaw && !this.hasAdapter(src.kind)) {
        return cloneJsonValue(existingRaw);
      }
      const extras = bundle.extrasById.get(src.id);
      if (extras) {
        return {
          ...cloneJsonValue(extras),
          ...src,
        };
      }
      return src;
    });

    for (const entry of bundle.unparsedEntries) {
      serializedSources.push(cloneJsonValue(entry));
    }

    const doc: Record<string, unknown> = {
      ...cloneJsonValue(bundle.extraTopLevel),
      ...(config.defaultSourceId ? { defaultSourceId: config.defaultSourceId } : {}),
      sources: serializedSources,
    };
    this.store.setSetting(KNOWLEDGE_REGISTRY_SETTING_KEY, doc);
  }

  listSources(options?: {
    readonly domainSlug?: string;
    readonly includeDisabled?: boolean;
  }): readonly KnowledgeSourceConfig[] {
    const cfg = this.getRegistryConfig();
    const domainSlug = options?.domainSlug?.trim();
    const matchesDomain = (s: KnowledgeSourceConfig): boolean => {
      if (!domainSlug) return true;
      if (!s.domains || s.domains.length === 0) return true;
      const target = domainSlug.toLowerCase();
      return s.domains.some((d) => d.trim().toLowerCase() === target);
    };

    let available = options?.includeDisabled
      ? cfg.sources.filter(matchesDomain)
      : cfg.sources.filter((s) => isKnowledgeSourceAvailableInDomain(s, domainSlug));

    if (domainSlug && this.getKnowledgeBinding) {
      const binding = this.getKnowledgeBinding(domainSlug);
      if (binding) {
        if (binding.enabled === false && !options?.includeDisabled) return [];
        const boundId = binding.sourceId.toLowerCase();
        available = available.filter((s) => s.id.toLowerCase() === boundId);
      }
    }
    return available;
  }

  getSource(id: string): KnowledgeSourceConfig | undefined {
    const target = id.trim().toLowerCase();
    return this.getRegistryConfig().sources.find((s) => s.id.toLowerCase() === target);
  }

  resolveSource(sourceId?: string, domainSlug?: string): KnowledgeSourceConfig {
    const cfg = this.getRegistryConfig();
    const domainBinding =
      domainSlug && this.getKnowledgeBinding ? this.getKnowledgeBinding(domainSlug) : undefined;
    if (domainBinding) {
      if (domainBinding.enabled === false) {
        throw new Error(`Knowledge capability binding for domain '${domainSlug}' is disabled.`);
      }
      if (sourceId?.trim() && sourceId.trim().toLowerCase() !== domainBinding.sourceId.toLowerCase()) {
        throw new Error(
          `Knowledge source '${sourceId}' is not allowed in domain '${domainSlug}' (bound source: '${domainBinding.sourceId}').`,
        );
      }
    }
    const effectiveSourceId = sourceId?.trim() || domainBinding?.sourceId;

    if (effectiveSourceId) {
      const exact = this.getSource(effectiveSourceId);
      if (!exact) {
        throw new Error(`Knowledge source '${effectiveSourceId}' not found.`);
      }
      if (!exact.enabled) {
        throw new Error(`Knowledge source '${exact.id}' is currently disabled.`);
      }
      if (domainSlug && !isKnowledgeSourceAvailableInDomain(exact, domainSlug)) {
        throw new Error(
          `Knowledge source '${exact.id}' is not enabled for domain '${domainSlug}' (allowed domains: ${(exact.domains ?? []).join(', ')}).`,
        );
      }
      return exact;
    }

    const available = this.listSources(domainSlug ? { domainSlug } : undefined);
    const runnable = available.filter((s) => this.hasAdapter(s.kind));
    if (runnable.length === 0) {
      if (available.length > 0) {
        const missingKinds = [...new Set(available.map((s) => s.kind))].join(', ');
        throw new Error(
          `Enabled knowledge source(s) exist for ${domainSlug ? `domain '${domainSlug}'` : 'this workspace'}, but no adapter is registered for kind(s): ${missingKinds}.`,
        );
      }
      throw new Error(
        domainSlug
          ? `No enabled knowledge sources configured for domain '${domainSlug}'. Add one via '$kb add ...'.`
          : `No enabled knowledge sources configured. Add one via '$kb add ...'.`,
      );
    }
    const preferred = cfg.defaultSourceId
      ? runnable.find((s) => s.id === cfg.defaultSourceId)
      : undefined;
    return preferred ?? runnable[0]!;
  }

  addSource(input: CreateKnowledgeSourceInput): KnowledgeSourceConfig {
    const id = normalizeKnowledgeSourceId(input.id);
    const bundle = this.readRegistryBundle();
    const cfg = bundle.config;
    if (cfg.sources.some((s) => s.id === id)) {
      throw new Error(`Knowledge source '${id}' already exists.`);
    }
    this.getAdapter(input.kind);

    if ((input.kind === 'llmwiki' || input.kind === 'http-kb') && !input.baseUrl?.trim()) {
      throw new Error(
        `${input.kind} knowledge source requires 'baseUrl' (e.g. https://wiki.example.com).`,
      );
    }
    if (input.kind === 'local-markdown' && !input.rootDir?.trim()) {
      throw new Error("local-markdown knowledge source requires 'rootDir' (e.g. ./docs/wiki).");
    }
    if (input.kind === 'mcp-kb') {
      const serverId =
        isPlainRecord(input.config) && typeof input.config['serverId'] === 'string'
          ? input.config['serverId'].trim()
          : '';
      if (!serverId) {
        throw new Error(
          "mcp-kb knowledge source requires 'config.serverId' (e.g. --server-id <mcpServerId> or --config-json '{\"serverId\":\"...\"}').",
        );
      }
    }

    let secretRef = input.secretRef?.trim() || undefined;
    if (input.apiKey?.trim()) {
      secretRef = knowledgeSecretRefForId(id);
      this.secrets.set(secretRef, input.apiKey.trim());
    }

    const now = new Date().toISOString();
    const domains = input.domains?.map((d) => d.trim()).filter(Boolean);
    const domainSpaces = sanitizeStringMap(input.domainSpaces);
    const config = sanitizeConfigBag(input.config);
    const created: KnowledgeSourceConfig = {
      id,
      name: input.name?.trim() || id,
      kind: input.kind,
      enabled: input.enabled !== false,
      ...(input.readonly ? { readonly: true } : {}),
      visibility: input.visibility ?? 'private',
      ...(domains && domains.length > 0 ? { domains } : {}),
      ...(input.defaultSpace?.trim() ? { defaultSpace: input.defaultSpace.trim() } : {}),
      ...(domainSpaces ? { domainSpaces } : {}),
      ...(input.baseUrl?.trim() ? { baseUrl: input.baseUrl.trim().replace(/\/+$/u, '') } : {}),
      ...(input.apiKeyEnv?.trim() ? { apiKeyEnv: input.apiKeyEnv.trim() } : {}),
      ...(secretRef ? { secretRef } : {}),
      ...(input.caCertPath?.trim() ? { caCertPath: input.caCertPath.trim() } : {}),
      ...(input.caCertEnv?.trim() ? { caCertEnv: input.caCertEnv.trim() } : {}),
      ...(input.rootDir?.trim() ? { rootDir: input.rootDir.trim() } : {}),
      ...(input.defaultWriteMode ? { defaultWriteMode: input.defaultWriteMode } : {}),
      ...(config ? { config } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const nextSources = [...cfg.sources, created];
    this.saveRegistryConfig(
      {
        defaultSourceId: cfg.defaultSourceId ?? created.id,
        sources: nextSources,
      },
      bundle,
      new Set([created.id]),
    );
    return created;
  }

  updateSource(id: string, patch: UpdateKnowledgeSourceInput): KnowledgeSourceConfig {
    const bundle = this.readRegistryBundle();
    const cfg = bundle.config;
    const idx = cfg.sources.findIndex((s) => s.id.toLowerCase() === id.trim().toLowerCase());
    if (idx < 0) {
      throw new Error(`Knowledge source '${id}' not found.`);
    }
    const existing = cfg.sources[idx]!;
    let nextSecretRef = existing.secretRef;
    if (patch.secretRef === null) {
      if (existing.secretRef === knowledgeSecretRefForId(existing.id)) {
        this.secrets.delete(existing.secretRef);
      }
      nextSecretRef = undefined;
    } else if (typeof patch.secretRef === 'string' && patch.secretRef.trim()) {
      nextSecretRef = patch.secretRef.trim();
    }
    if (patch.apiKey?.trim()) {
      nextSecretRef = knowledgeSecretRefForId(existing.id);
      this.secrets.set(nextSecretRef, patch.apiKey.trim());
    }

    const nextDomains =
      patch.domains === null
        ? undefined
        : patch.domains !== undefined
          ? patch.domains.map((d) => d.trim()).filter(Boolean)
          : existing.domains;
    const nextDomainSpaces =
      patch.domainSpaces === null
        ? undefined
        : patch.domainSpaces !== undefined
          ? sanitizeStringMap(patch.domainSpaces)
          : existing.domainSpaces;
    const nextConfig =
      patch.config === null
        ? undefined
        : patch.config !== undefined
          ? sanitizeConfigBag(patch.config)
          : existing.config;

    const updatedRaw: Record<string, unknown> = {
      ...existing,
      ...(patch.name?.trim() ? { name: patch.name.trim() } : {}),
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(patch.readonly !== undefined ? { readonly: patch.readonly } : {}),
      ...(patch.visibility ? { visibility: patch.visibility } : {}),
      domains: nextDomains && nextDomains.length > 0 ? nextDomains : undefined,
      defaultSpace:
        patch.defaultSpace === null
          ? undefined
          : typeof patch.defaultSpace === 'string' && patch.defaultSpace.trim()
            ? patch.defaultSpace.trim()
            : existing.defaultSpace,
      domainSpaces: nextDomainSpaces,
      ...(patch.baseUrl?.trim() ? { baseUrl: patch.baseUrl.trim().replace(/\/+$/u, '') } : {}),
      apiKeyEnv:
        patch.apiKeyEnv === null
          ? undefined
          : typeof patch.apiKeyEnv === 'string' && patch.apiKeyEnv.trim()
            ? patch.apiKeyEnv.trim()
            : existing.apiKeyEnv,
      secretRef: nextSecretRef,
      caCertPath:
        patch.caCertPath === null
          ? undefined
          : typeof patch.caCertPath === 'string' && patch.caCertPath.trim()
            ? patch.caCertPath.trim()
            : existing.caCertPath,
      caCertEnv:
        patch.caCertEnv === null
          ? undefined
          : typeof patch.caCertEnv === 'string' && patch.caCertEnv.trim()
            ? patch.caCertEnv.trim()
            : existing.caCertEnv,
      ...(patch.rootDir?.trim() ? { rootDir: patch.rootDir.trim() } : {}),
      defaultWriteMode:
        patch.defaultWriteMode === null
          ? undefined
          : patch.defaultWriteMode ?? existing.defaultWriteMode,
      config: nextConfig,
      updatedAt: new Date().toISOString(),
    };

    const cleaned = normalizeStoredSource(updatedRaw)!;
    const nextSources = [...cfg.sources];
    nextSources[idx] = cleaned;
    this.saveRegistryConfig(
      {
        ...(cfg.defaultSourceId ? { defaultSourceId: cfg.defaultSourceId } : {}),
        sources: nextSources,
      },
      bundle,
      new Set([cleaned.id]),
    );
    return cleaned;
  }

  removeSource(id: string): boolean {
    const bundle = this.readRegistryBundle();
    const cfg = bundle.config;
    const existing = cfg.sources.find((s) => s.id.toLowerCase() === id.trim().toLowerCase());
    if (!existing) return false;
    if (existing.secretRef === knowledgeSecretRefForId(existing.id)) {
      this.secrets.delete(existing.secretRef);
    }
    const remaining = cfg.sources.filter((s) => s.id !== existing.id);
    const nextDefault =
      cfg.defaultSourceId === existing.id ? remaining[0]?.id : cfg.defaultSourceId;
    this.saveRegistryConfig(
      {
        ...(nextDefault ? { defaultSourceId: nextDefault } : {}),
        sources: remaining,
      },
      bundle,
      new Set(),
    );
    return true;
  }

  setDefaultSource(id: string): KnowledgeSourceConfig {
    const bundle = this.readRegistryBundle();
    const existing = bundle.config.sources.find(
      (s) => s.id.toLowerCase() === id.trim().toLowerCase(),
    );
    if (!existing) {
      throw new Error(`Knowledge source '${id}' not found.`);
    }
    this.saveRegistryConfig(
      {
        defaultSourceId: existing.id,
        sources: bundle.config.sources,
      },
      bundle,
      new Set(),
    );
    return existing;
  }

  private buildRuntimeContext(cwd: string): KnowledgeAdapterRuntimeContext {
    return {
      cwd,
      resolveSecret: (source) =>
        this.secrets.resolveProviderApiKeyAsync({
          ...(source.apiKeyEnv ? { apiKeyEnv: source.apiKeyEnv } : {}),
          ...(source.secretRef ? { secretRef: source.secretRef } : {}),
        }),
    };
  }

  async healthCheck(
    options: { readonly sourceId?: string; readonly domainSlug?: string; readonly cwd: string },
  ): Promise<readonly KnowledgeHealthResult[]> {
    const targets = options.sourceId
      ? [this.getSource(options.sourceId)].filter((s): s is KnowledgeSourceConfig => Boolean(s))
      : this.listSources({
          ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
          includeDisabled: true,
        });
    if (options.sourceId && targets.length === 0) {
      throw new Error(`Knowledge source '${options.sourceId}' not found.`);
    }
    const runtime = this.buildRuntimeContext(options.cwd);
    return Promise.all(
      targets.map(async (source): Promise<KnowledgeHealthResult> => {
        const adapter = this.getAdapterOptional(source.kind);
        if (!adapter) {
          return {
            ok: false,
            sourceId: source.id,
            kind: source.kind,
            detail: `No adapter registered for knowledge provider kind '${source.kind}' (configuration preserved losslessly).`,
            error: `Unregistered knowledge provider kind '${source.kind}'. Registered kinds: ${this.listRegisteredKinds().join(', ')}.`,
          };
        }
        return adapter.healthCheck(source, runtime);
      }),
    );
  }

  async listSpaces(options: {
    readonly sourceId?: string;
    readonly domainSlug?: string;
    readonly writableOnly?: boolean;
    readonly cwd: string;
    readonly role?: CapabilityActorRole;
  }): Promise<{ readonly source: KnowledgeSourceConfig; readonly spaces: readonly KnowledgeSpace[] }> {
    const domainBinding =
      options.domainSlug && this.getKnowledgeBinding
        ? this.getKnowledgeBinding(options.domainSlug)
        : undefined;
    if (domainBinding && this.resolveKnowledgeBinding && options.domainSlug) {
      const check = this.resolveKnowledgeBinding({
        domain: options.domainSlug,
        operation: 'listSpaces',
        role: options.role ?? 'operator',
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
      });
      if (!check.ok) {
        throw new Error(check.detail);
      }
    }

    const source = this.resolveSource(options.sourceId, options.domainSlug);
    if (domainBinding && options.writableOnly && domainBinding.writeSpaces.length === 0) {
      return { source, spaces: [] };
    }
    if (domainBinding && !options.writableOnly && domainBinding.readSpaces.length === 0) {
      return { source, spaces: [] };
    }

    const adapter = this.getAdapter(source.kind);
    if (!adapter.listSpaces) {
      return { source, spaces: [] };
    }
    const rawSpaces = await adapter.listSpaces(source, this.buildRuntimeContext(options.cwd), {
      ...(options.writableOnly ? { writableOnly: true } : {}),
    });
    if (domainBinding) {
      const allowList = options.writableOnly ? domainBinding.writeSpaces : domainBinding.readSpaces;
      const filtered = rawSpaces.filter((sp) => allowList.includes(sp.id));
      return { source, spaces: filtered };
    }
    return { source, spaces: rawSpaces };
  }

  async search(options: {
    readonly sourceId?: string;
    readonly domainSlug?: string;
    readonly cwd: string;
    readonly query: KnowledgeSearchQuery;
    readonly role?: CapabilityActorRole;
  }): Promise<{
    readonly responses: readonly KnowledgeSearchResponse[];
    readonly hits: readonly KnowledgeSearchHit[];
  }> {
    const domainBinding =
      options.domainSlug && this.getKnowledgeBinding
        ? this.getKnowledgeBinding(options.domainSlug)
        : undefined;
    let boundSpaces: readonly string[] | undefined;
    let effectiveSourceId = options.sourceId;

    if (domainBinding && this.resolveKnowledgeBinding && options.domainSlug) {
      const check = this.resolveKnowledgeBinding({
        domain: options.domainSlug,
        operation: 'search',
        role: options.role ?? 'operator',
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
        ...(options.query.space ? { space: options.query.space } : {}),
        ...(options.query.spaces ? { spaces: options.query.spaces } : {}),
      });
      if (!check.ok) {
        throw new Error(check.detail);
      }
      boundSpaces = check.effectiveSpaces;
      effectiveSourceId = check.sourceId;
    }

    let targets: readonly KnowledgeSourceConfig[];
    if (effectiveSourceId) {
      targets = [this.resolveSource(effectiveSourceId, options.domainSlug)];
    } else {
      const enabled = this.listSources(
        options.domainSlug ? { domainSlug: options.domainSlug } : undefined,
      );
      targets = enabled.filter((s) => this.hasAdapter(s.kind));
      if (targets.length === 0 && enabled.length > 0) {
        const missingKinds = [...new Set(enabled.map((s) => s.kind))].join(', ');
        throw new Error(
          `Enabled knowledge source(s) exist, but no adapter is registered for kind(s): ${missingKinds}.`,
        );
      }
    }
    if (targets.length === 0) {
      throw new Error(
        options.domainSlug
          ? `No enabled knowledge sources configured for domain '${options.domainSlug}'.`
          : 'No enabled knowledge sources configured.',
      );
    }

    const runtime = this.buildRuntimeContext(options.cwd);
    const responses = await Promise.all(
      targets.map(async (source) => {
        const adapter = this.getAdapter(source.kind);
        let effectiveQuery: KnowledgeSearchQuery;
        if (boundSpaces) {
          effectiveQuery =
            boundSpaces.length === 1
              ? {
                  ...options.query,
                  space: boundSpaces[0]!,
                  spaces: [boundSpaces[0]!],
                }
              : {
                  ...options.query,
                  spaces: [...boundSpaces],
                };
        } else {
          const mappedSpace =
            options.query.space ||
            (options.query.spaces && options.query.spaces.length > 0)
              ? options.query.space
              : options.domainSlug && source.domainSpaces
                ? resolveEffectiveKnowledgeSpace(source, options.domainSlug)
                : undefined;
          effectiveQuery = {
            ...options.query,
            ...(mappedSpace ? { space: mappedSpace } : {}),
          };
        }
        const response = await adapter.search(source, effectiveQuery, runtime);
        if (boundSpaces) {
          // Discard any hit whose space lies outside the bound allowlist.
          const allowedSet = new Set(boundSpaces);
          const filteredHits = response.hits.filter(
            (h) => !h.space || allowedSet.has(h.space),
          );
          if (filteredHits.length !== response.hits.length) {
            return {
              ...response,
              hits: filteredHits,
              total: filteredHits.length,
            };
          }
        }
        return response;
      }),
    );

    const hits = responses.flatMap((r) => r.hits);
    return { responses, hits };
  }

  async read(options: {
    readonly sourceId?: string;
    readonly domainSlug?: string;
    readonly cwd: string;
    readonly ref: KnowledgeDocRef;
    readonly role?: CapabilityActorRole;
  }): Promise<KnowledgeDocument> {
    const domainBinding =
      options.domainSlug && this.getKnowledgeBinding
        ? this.getKnowledgeBinding(options.domainSlug)
        : undefined;
    let allowedReadSpaces: readonly string[] | undefined;
    let effectiveSourceId = options.sourceId;
    let pinnedSpace: string | undefined;

    if (domainBinding && options.domainSlug) {
      if (this.resolveKnowledgeBinding) {
        const check = this.resolveKnowledgeBinding({
          domain: options.domainSlug,
          operation: 'read',
          role: options.role ?? 'operator',
          ...(options.sourceId ? { sourceId: options.sourceId } : {}),
          ...(options.ref.space ? { space: options.ref.space } : {}),
        });
        if (!check.ok) {
          throw new Error(check.detail);
        }
        allowedReadSpaces = check.allowedSpaces;
        effectiveSourceId = check.sourceId;
        pinnedSpace = check.effectiveSpaces[0];
      } else {
        if (domainBinding.enabled === false) {
          throw new Error(`Knowledge capability binding for domain '${options.domainSlug}' is disabled.`);
        }
        allowedReadSpaces = domainBinding.readSpaces;
        effectiveSourceId = domainBinding.sourceId;
        const requested = options.ref.space?.trim();
        if (requested) {
          if (!allowedReadSpaces.includes(requested)) {
            throw new Error(
              `Space '${requested}' is not in readSpaces [${allowedReadSpaces.join(', ')}] for domain '${options.domainSlug}'.`,
            );
          }
          pinnedSpace = requested;
        } else if (allowedReadSpaces.length === 0) {
          throw new Error(
            `Knowledge binding for domain '${options.domainSlug}' has no readable spaces (readSpaces is empty).`,
          );
        } else if (allowedReadSpaces.length > 1) {
          throw new Error(
            `Knowledge binding for domain '${options.domainSlug}' allows multiple readSpaces (${allowedReadSpaces.join(', ')}); specify an explicit space for read.`,
          );
        } else {
          pinnedSpace = allowedReadSpaces[0];
        }
      }
    }

    const source = this.resolveSource(effectiveSourceId, options.domainSlug);
    const adapter = this.getAdapter(source.kind);
    const effectiveSpace = domainBinding
      ? pinnedSpace
      : resolveEffectiveKnowledgeSpace(source, options.domainSlug, options.ref.space);
    const doc = await adapter.read(
      source,
      {
        ...options.ref,
        ...(effectiveSpace ? { space: effectiveSpace } : {}),
      },
      this.buildRuntimeContext(options.cwd),
    );
    if (allowedReadSpaces && doc.space && !allowedReadSpaces.includes(doc.space)) {
      throw new Error(
        `Discarded knowledge document from foreign space '${doc.space}' (allowed readSpaces: [${allowedReadSpaces.join(', ')}]).`,
      );
    }
    return doc;
  }

  async write(options: {
    readonly sourceId?: string;
    readonly domainSlug?: string;
    readonly cwd: string;
    readonly input: KnowledgeWriteInput;
    readonly role?: CapabilityActorRole;
  }): Promise<KnowledgeWriteResult> {
    const domainBinding =
      options.domainSlug && this.getKnowledgeBinding
        ? this.getKnowledgeBinding(options.domainSlug)
        : undefined;
    let effectiveSourceId = options.sourceId;
    let boundWriteSpace: string | undefined;

    if (domainBinding && this.resolveKnowledgeBinding && options.domainSlug) {
      const check = this.resolveKnowledgeBinding({
        domain: options.domainSlug,
        operation: 'write',
        role: options.role ?? 'operator',
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
        ...(options.input.space ? { space: options.input.space } : {}),
      });
      if (!check.ok) {
        throw new Error(check.detail);
      }
      effectiveSourceId = check.sourceId;
      boundWriteSpace = check.effectiveSpaces[0];
    }

    const source = this.resolveSource(effectiveSourceId, options.domainSlug);
    const preflight = preflightKnowledgeWrite(source, options.input);
    if (!preflight.ok) {
      throw new Error(preflight.errors.join(' '));
    }

    const adapter = this.getAdapter(source.kind);
    const mode = options.input.mode ?? source.defaultWriteMode ?? 'create';
    if (!adapter.capabilities.writeModes.includes(mode)) {
      throw new Error(
        `Knowledge source '${source.id}' (${source.kind}) does not support write mode '${mode}'. Supported: ${adapter.capabilities.writeModes.join(', ')}.`,
      );
    }

    const effectiveSpace = domainBinding
      ? boundWriteSpace
      : resolveEffectiveKnowledgeSpace(source, options.domainSlug, options.input.space);
    const result = await adapter.write(
      source,
      {
        ...options.input,
        mode,
        ...(effectiveSpace ? { space: effectiveSpace } : {}),
      },
      this.buildRuntimeContext(options.cwd),
    );

    if (preflight.warnings.length > 0) {
      return {
        ...result,
        warnings: [...(result.warnings ?? []), ...preflight.warnings],
      };
    }
    return result;
  }

  async getJobStatus(options: {
    readonly sourceId?: string;
    readonly domainSlug?: string;
    readonly jobId: string;
    readonly cwd: string;
  }): Promise<KnowledgeJobStatusResult> {
    const source = this.resolveSource(options.sourceId, options.domainSlug);
    const adapter = this.getAdapter(source.kind);
    if (!adapter.getJobStatus) {
      return {
        ok: false,
        sourceId: source.id,
        jobId: options.jobId,
        state: 'unknown',
        detail: `Knowledge adapter '${source.kind}' does not support async job status lookup.`,
      };
    }
    return adapter.getJobStatus(source, options.jobId, this.buildRuntimeContext(options.cwd));
  }

  getSanitizedConfigSnapshot(domainSlug?: string): Record<string, unknown> {
    const cfg = this.getRegistryConfig();
    return {
      defaultSourceId: cfg.defaultSourceId ?? null,
      registeredKinds: this.listRegisteredKinds(),
      items: cfg.sources.map((s) => {
        const adapter = this.adapters.get(s.kind);
        const adapterRegistered = Boolean(adapter);
        const status = !s.enabled
          ? 'disabled'
          : adapterRegistered
            ? 'ready'
            : 'adapter_missing';
        const sanitizedConfig = redactConfigForSnapshot(s.config);
        return {
          id: s.id,
          name: s.name,
          kind: s.kind,
          adapterRegistered,
          status,
          ...(!adapterRegistered
            ? {
                diagnostic: `No adapter registered for kind '${s.kind}' (configuration preserved losslessly).`,
              }
            : {}),
          enabled: s.enabled,
          activeInDomain: domainSlug
            ? adapterRegistered && isKnowledgeSourceAvailableInDomain(s, domainSlug)
            : s.enabled && adapterRegistered,
          readonly: Boolean(s.readonly),
          visibility: s.visibility,
          domains: s.domains ?? null,
          defaultSpace: s.defaultSpace ?? null,
          domainSpaces: s.domainSpaces ?? null,
          ...(s.baseUrl ? { baseUrl: s.baseUrl } : {}),
          ...(s.rootDir ? { rootDir: s.rootDir } : {}),
          ...(s.caCertPath ? { caCertPath: s.caCertPath } : {}),
          ...(s.caCertEnv ? { caCertEnv: s.caCertEnv } : {}),
          ...(s.defaultWriteMode ? { defaultWriteMode: s.defaultWriteMode } : {}),
          ...(sanitizedConfig ? { config: sanitizedConfig } : {}),
          keySource: formatKnowledgeKeySource(s),
          capabilities: adapter?.capabilities ?? null,
        };
      }),
    };
  }
}

function formatSourceTarget(source: KnowledgeSourceConfig): string {
  if (source.baseUrl) return source.baseUrl;
  if (source.rootDir) return source.rootDir;
  if (source.kind === 'mcp-kb' && source.config && typeof source.config['serverId'] === 'string') {
    return `mcp:${source.config['serverId']}`;
  }
  return '-';
}

export function formatKnowledgeSourcesList(
  sources: readonly KnowledgeSourceConfig[],
  options?: {
    readonly defaultSourceId?: string;
    readonly domainSlug?: string;
    readonly registeredKinds?: readonly string[];
  },
): string {
  if (sources.length === 0) {
    return [
      '(No knowledge sources configured yet.)',
      'Add LLMWiki:       $kb add wiki --kind llmwiki --url https://wiki.example.com --api-key-env LLMWIKI_API_KEY',
      'Add Local Markdown: $kb add notes --kind local-markdown --dir ./docs/wiki',
      'Add HTTP KB:       $kb add docs --kind http-kb --url https://kb.example.com/api --api-key-env KB_TOKEN',
      'Add MCP KB:        $kb add ext --kind mcp-kb --server-id my-kb-server',
    ].join('\n');
  }
  const registeredSet = options?.registeredKinds ? new Set(options.registeredKinds) : undefined;
  return sources
    .map((s) => {
      const star = options?.defaultSourceId === s.id ? '*' : ' ';
      const adapterMissing = registeredSet ? !registeredSet.has(s.kind) : false;
      const state = !s.enabled
        ? 'off'
        : adapterMissing
          ? 'adapter-missing'
          : s.readonly
            ? 'ro'
            : 'rw';
      const target = formatSourceTarget(s);
      const space = resolveEffectiveKnowledgeSpace(s, options?.domainSlug);
      const domains = s.domains?.length ? ` domains=[${s.domains.join(',')}]` : '';
      const spaceStr = space ? ` space=${space}` : '';
      const auth = formatKnowledgeKeySource(s);
      return `${star} ${s.id} (${s.kind} · ${state} · ${s.visibility})  ${target}${spaceStr}${domains}  auth=${auth}`;
    })
    .join('\n');
}

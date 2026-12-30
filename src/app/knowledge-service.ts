import type { SecretStore } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { LlmWikiKnowledgeAdapter } from '../adapters/knowledge/llmwiki-adapter.js';
import { LocalMarkdownKnowledgeAdapter } from '../adapters/knowledge/local-markdown-adapter.js';
import {
  DEFAULT_KNOWLEDGE_REGISTRY_CONFIG,
  formatKnowledgeKeySource,
  isKnowledgeProviderKind,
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

function knowledgeSecretRefForId(id: string): string {
  return `kb:${id}:api_key`;
}

function sanitizeStringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeStoredSource(raw: unknown): KnowledgeSourceConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
  if (!id || !isKnowledgeProviderKind(rec['kind'])) return undefined;

  const now = new Date().toISOString();
  const domains = Array.isArray(rec['domains'])
    ? rec['domains']
        .map((d) => (typeof d === 'string' ? d.trim() : ''))
        .filter(Boolean)
    : undefined;
  const domainSpaces = sanitizeStringMap(rec['domainSpaces']);

  return {
    id,
    name: typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : id,
    kind: rec['kind'],
    enabled: typeof rec['enabled'] === 'boolean' ? rec['enabled'] : true,
    ...(rec['readonly'] === true ? { readonly: true } : {}),
    visibility: isKnowledgeVisibility(rec['visibility']) ? rec['visibility'] : 'private',
    ...(domains && domains.length > 0 ? { domains } : {}),
    ...(typeof rec['defaultSpace'] === 'string' && rec['defaultSpace'].trim()
      ? { defaultSpace: rec['defaultSpace'].trim() }
      : {}),
    ...(domainSpaces ? { domainSpaces } : {}),
    ...(typeof rec['baseUrl'] === 'string' && rec['baseUrl'].trim()
      ? { baseUrl: rec['baseUrl'].trim().replace(/\/+$/u, '') }
      : {}),
    ...(typeof rec['apiKeyEnv'] === 'string' && rec['apiKeyEnv'].trim()
      ? { apiKeyEnv: rec['apiKeyEnv'].trim() }
      : {}),
    ...(typeof rec['secretRef'] === 'string' && rec['secretRef'].trim()
      ? { secretRef: rec['secretRef'].trim() }
      : {}),
    ...(typeof rec['caCertPath'] === 'string' && rec['caCertPath'].trim()
      ? { caCertPath: rec['caCertPath'].trim() }
      : {}),
    ...(typeof rec['caCertEnv'] === 'string' && rec['caCertEnv'].trim()
      ? { caCertEnv: rec['caCertEnv'].trim() }
      : {}),
    ...(typeof rec['rootDir'] === 'string' && rec['rootDir'].trim()
      ? { rootDir: rec['rootDir'].trim() }
      : {}),
    ...(isKnowledgeWriteMode(rec['defaultWriteMode'])
      ? { defaultWriteMode: rec['defaultWriteMode'] }
      : {}),
    createdAt: typeof rec['createdAt'] === 'string' ? rec['createdAt'] : now,
    updatedAt: typeof rec['updatedAt'] === 'string' ? rec['updatedAt'] : now,
  };
}

export class KnowledgeService {
  private readonly adapters = new Map<KnowledgeProviderKind, KnowledgeAdapter>();

  constructor(
    private readonly store: SqliteStore,
    private readonly secrets: SecretStore,
    options?: { readonly adapters?: readonly KnowledgeAdapter[] },
  ) {
    this.registerAdapter(new LlmWikiKnowledgeAdapter());
    this.registerAdapter(new LocalMarkdownKnowledgeAdapter());
    for (const adapter of options?.adapters ?? []) {
      this.registerAdapter(adapter);
    }
  }

  registerAdapter(adapter: KnowledgeAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  getAdapter(kind: KnowledgeProviderKind): KnowledgeAdapter {
    const adapter = this.adapters.get(kind);
    if (!adapter) {
      throw new Error(`No knowledge adapter registered for kind '${kind}'.`);
    }
    return adapter;
  }

  listRegisteredKinds(): readonly KnowledgeProviderKind[] {
    return [...this.adapters.keys()];
  }

  getRegistryConfig(): KnowledgeRegistryConfig {
    const raw = this.store.getSetting<Partial<KnowledgeRegistryConfig>>(
      KNOWLEDGE_REGISTRY_SETTING_KEY,
    );
    if (!raw || typeof raw !== 'object') {
      return { ...DEFAULT_KNOWLEDGE_REGISTRY_CONFIG };
    }
    const sources: KnowledgeSourceConfig[] = [];
    const seen = new Set<string>();
    for (const item of Array.isArray(raw.sources) ? raw.sources : []) {
      const normalized = normalizeStoredSource(item);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      sources.push(normalized);
    }
    const defaultSourceId =
      typeof raw.defaultSourceId === 'string' && seen.has(raw.defaultSourceId)
        ? raw.defaultSourceId
        : sources[0]?.id;
    return {
      ...(defaultSourceId ? { defaultSourceId } : {}),
      sources,
    };
  }

  private saveRegistryConfig(config: KnowledgeRegistryConfig): void {
    this.store.setSetting(KNOWLEDGE_REGISTRY_SETTING_KEY, config);
  }

  listSources(options?: {
    readonly domainSlug?: string;
    readonly includeDisabled?: boolean;
  }): readonly KnowledgeSourceConfig[] {
    const cfg = this.getRegistryConfig();
    if (options?.includeDisabled) {
      return cfg.sources;
    }
    return cfg.sources.filter((s) => isKnowledgeSourceAvailableInDomain(s, options?.domainSlug));
  }

  getSource(id: string): KnowledgeSourceConfig | undefined {
    const target = id.trim().toLowerCase();
    return this.getRegistryConfig().sources.find((s) => s.id.toLowerCase() === target);
  }

  resolveSource(sourceId?: string, domainSlug?: string): KnowledgeSourceConfig {
    const cfg = this.getRegistryConfig();
    if (sourceId?.trim()) {
      const exact = this.getSource(sourceId);
      if (!exact) {
        throw new Error(`Knowledge source '${sourceId}' not found.`);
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
    if (available.length === 0) {
      throw new Error(
        domainSlug
          ? `No enabled knowledge sources configured for domain '${domainSlug}'. Add one via '$kb add ...'.`
          : `No enabled knowledge sources configured. Add one via '$kb add ...'.`,
      );
    }
    const preferred = cfg.defaultSourceId
      ? available.find((s) => s.id === cfg.defaultSourceId)
      : undefined;
    return preferred ?? available[0]!;
  }

  addSource(input: CreateKnowledgeSourceInput): KnowledgeSourceConfig {
    const id = normalizeKnowledgeSourceId(input.id);
    const cfg = this.getRegistryConfig();
    if (cfg.sources.some((s) => s.id === id)) {
      throw new Error(`Knowledge source '${id}' already exists.`);
    }
    this.getAdapter(input.kind);

    if (input.kind === 'llmwiki' && !input.baseUrl?.trim()) {
      throw new Error("LLMWiki knowledge source requires 'baseUrl' (e.g. https://wiki.example.com).");
    }
    if (input.kind === 'local-markdown' && !input.rootDir?.trim()) {
      throw new Error("local-markdown knowledge source requires 'rootDir' (e.g. ./docs/wiki).");
    }

    let secretRef = input.secretRef?.trim() || undefined;
    if (input.apiKey?.trim()) {
      secretRef = knowledgeSecretRefForId(id);
      this.secrets.set(secretRef, input.apiKey.trim());
    }

    const now = new Date().toISOString();
    const domains = input.domains?.map((d) => d.trim()).filter(Boolean);
    const domainSpaces = sanitizeStringMap(input.domainSpaces);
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
      createdAt: now,
      updatedAt: now,
    };

    const nextSources = [...cfg.sources, created];
    this.saveRegistryConfig({
      defaultSourceId: cfg.defaultSourceId ?? created.id,
      sources: nextSources,
    });
    return created;
  }

  updateSource(id: string, patch: UpdateKnowledgeSourceInput): KnowledgeSourceConfig {
    const cfg = this.getRegistryConfig();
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
      updatedAt: new Date().toISOString(),
    };

    const cleaned = normalizeStoredSource(updatedRaw)!;
    const nextSources = [...cfg.sources];
    nextSources[idx] = cleaned;
    this.saveRegistryConfig({
      ...(cfg.defaultSourceId ? { defaultSourceId: cfg.defaultSourceId } : {}),
      sources: nextSources,
    });
    return cleaned;
  }

  removeSource(id: string): boolean {
    const cfg = this.getRegistryConfig();
    const existing = cfg.sources.find((s) => s.id.toLowerCase() === id.trim().toLowerCase());
    if (!existing) return false;
    if (existing.secretRef === knowledgeSecretRefForId(existing.id)) {
      this.secrets.delete(existing.secretRef);
    }
    const remaining = cfg.sources.filter((s) => s.id !== existing.id);
    const nextDefault =
      cfg.defaultSourceId === existing.id ? remaining[0]?.id : cfg.defaultSourceId;
    this.saveRegistryConfig({
      ...(nextDefault ? { defaultSourceId: nextDefault } : {}),
      sources: remaining,
    });
    return true;
  }

  setDefaultSource(id: string): KnowledgeSourceConfig {
    const existing = this.getSource(id);
    if (!existing) {
      throw new Error(`Knowledge source '${id}' not found.`);
    }
    const cfg = this.getRegistryConfig();
    this.saveRegistryConfig({
      defaultSourceId: existing.id,
      sources: cfg.sources,
    });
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
      targets.map(async (source) => {
        const adapter = this.getAdapter(source.kind);
        return adapter.healthCheck(source, runtime);
      }),
    );
  }

  async listSpaces(options: {
    readonly sourceId?: string;
    readonly domainSlug?: string;
    readonly writableOnly?: boolean;
    readonly cwd: string;
  }): Promise<{ readonly source: KnowledgeSourceConfig; readonly spaces: readonly KnowledgeSpace[] }> {
    const source = this.resolveSource(options.sourceId, options.domainSlug);
    const adapter = this.getAdapter(source.kind);
    if (!adapter.listSpaces) {
      return { source, spaces: [] };
    }
    const spaces = await adapter.listSpaces(source, this.buildRuntimeContext(options.cwd), {
      ...(options.writableOnly ? { writableOnly: true } : {}),
    });
    return { source, spaces };
  }

  async search(options: {
    readonly sourceId?: string;
    readonly domainSlug?: string;
    readonly cwd: string;
    readonly query: KnowledgeSearchQuery;
  }): Promise<{
    readonly responses: readonly KnowledgeSearchResponse[];
    readonly hits: readonly KnowledgeSearchHit[];
  }> {
    const targets = options.sourceId
      ? [this.resolveSource(options.sourceId, options.domainSlug)]
      : this.listSources(options.domainSlug ? { domainSlug: options.domainSlug } : undefined);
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
        const mappedSpace =
          options.query.space ||
          (options.query.spaces && options.query.spaces.length > 0)
            ? options.query.space
            : options.domainSlug && source.domainSpaces
              ? resolveEffectiveKnowledgeSpace(source, options.domainSlug)
              : undefined;
        const effectiveQuery: KnowledgeSearchQuery = {
          ...options.query,
          ...(mappedSpace ? { space: mappedSpace } : {}),
        };
        return adapter.search(source, effectiveQuery, runtime);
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
  }): Promise<KnowledgeDocument> {
    const source = this.resolveSource(options.sourceId, options.domainSlug);
    const adapter = this.getAdapter(source.kind);
    const effectiveSpace = resolveEffectiveKnowledgeSpace(
      source,
      options.domainSlug,
      options.ref.space,
    );
    return adapter.read(
      source,
      {
        ...options.ref,
        ...(effectiveSpace ? { space: effectiveSpace } : {}),
      },
      this.buildRuntimeContext(options.cwd),
    );
  }

  async write(options: {
    readonly sourceId?: string;
    readonly domainSlug?: string;
    readonly cwd: string;
    readonly input: KnowledgeWriteInput;
  }): Promise<KnowledgeWriteResult> {
    const source = this.resolveSource(options.sourceId, options.domainSlug);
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

    const effectiveSpace = resolveEffectiveKnowledgeSpace(
      source,
      options.domainSlug,
      options.input.space,
    );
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

  getSanitizedConfigSnapshot(domainSlug?: string): Record<string, unknown> {
    const cfg = this.getRegistryConfig();
    return {
      defaultSourceId: cfg.defaultSourceId ?? null,
      registeredKinds: this.listRegisteredKinds(),
      items: cfg.sources.map((s) => {
        const adapter = this.adapters.get(s.kind);
        return {
          id: s.id,
          name: s.name,
          kind: s.kind,
          enabled: s.enabled,
          activeInDomain: domainSlug ? isKnowledgeSourceAvailableInDomain(s, domainSlug) : s.enabled,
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
          keySource: formatKnowledgeKeySource(s),
          capabilities: adapter?.capabilities ?? null,
        };
      }),
    };
  }
}

export function formatKnowledgeSourcesList(
  sources: readonly KnowledgeSourceConfig[],
  options?: { readonly defaultSourceId?: string; readonly domainSlug?: string },
): string {
  if (sources.length === 0) {
    return [
      '(No knowledge sources configured yet.)',
      'Add LLMWiki:       $kb add wiki --kind llmwiki --url https://wiki.example.com --api-key-env LLMWIKI_API_KEY',
      'Add Local Markdown: $kb add notes --kind local-markdown --dir ./docs/wiki',
    ].join('\n');
  }
  return sources
    .map((s) => {
      const star = options?.defaultSourceId === s.id ? '*' : ' ';
      const state = s.enabled ? (s.readonly ? 'ro' : 'rw') : 'off';
      const target = s.baseUrl ?? s.rootDir ?? '-';
      const space = resolveEffectiveKnowledgeSpace(s, options?.domainSlug);
      const domains = s.domains?.length ? ` domains=[${s.domains.join(',')}]` : '';
      const spaceStr = space ? ` space=${space}` : '';
      const auth = formatKnowledgeKeySource(s);
      return `${star} ${s.id} (${s.kind} · ${state} · ${s.visibility})  ${target}${spaceStr}${domains}  auth=${auth}`;
    })
    .join('\n');
}

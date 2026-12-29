import fs from 'node:fs';
import path from 'node:path';
import { scoreWeightedFields } from '../../domain/fuzzy-search.js';
import type { ProviderKind } from '../../domain/types.js';
import { resolveOrcHome } from '../secrets/secret-store.js';

export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const CATALOG_CACHE_VERSION = 1;
export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CATALOG_BYTES = 24 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 25_000;

export interface CatalogModelEntry {
  readonly id: string;
  readonly name: string;
  readonly contextWindow?: number;
  readonly outputLimit?: number;
  readonly reasoning: boolean;
  /** Optional model-advertised reasoning effort levels (e.g. ['low','medium','high','xhigh','max']). */
  readonly reasoningEfforts?: readonly string[];
  readonly inputModalities: readonly string[];
  readonly costInput?: number;
  readonly costOutput?: number;
  readonly releaseDate?: string;
}

export interface CatalogProviderEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: ProviderKind;
  readonly defaultBaseUrl: string;
  readonly env: readonly string[];
  readonly npm?: string;
  readonly doc?: string;
  readonly models: readonly CatalogModelEntry[];
  readonly defaultModel: string;
}

export interface CatalogStatus {
  readonly cached: boolean;
  readonly stale: boolean;
  readonly fetchedAt?: string;
  readonly source?: string;
  readonly cachePath: string;
  readonly providerCount: number;
  readonly modelCount: number;
}

interface RawModelsDevModel {
  id?: string;
  name?: string;
  reasoning?: boolean;
  release_date?: string;
  limit?: { context?: number; output?: number };
  modalities?: { input?: string[]; output?: string[] };
  cost?: { input?: number; output?: number } | null;
  reasoning_options?: Array<{ type?: string; values?: string[]; default?: string }>;
}

interface RawModelsDevProvider {
  id?: string;
  name?: string;
  api?: string;
  env?: string[];
  npm?: string;
  doc?: string;
  models?: Record<string, RawModelsDevModel>;
}

interface CatalogEnvelope {
  version: number;
  fetchedAt: string;
  source: string;
  providers: Record<string, RawModelsDevProvider>;
}

const KNOWN_PROVIDER_DEFAULTS: Readonly<
  Record<string, { readonly kind: ProviderKind; readonly baseUrl: string; readonly env: readonly string[] }>
> = {
  openai: { kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', env: ['OPENAI_API_KEY'] },
  anthropic: { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', env: ['ANTHROPIC_API_KEY'] },
  deepseek: { kind: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', env: ['DEEPSEEK_API_KEY'] },
  openrouter: { kind: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', env: ['OPENROUTER_API_KEY'] },
  google: {
    kind: 'openai-compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    env: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  },
  groq: { kind: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', env: ['GROQ_API_KEY'] },
  xai: { kind: 'openai-compatible', baseUrl: 'https://api.x.ai/v1', env: ['XAI_API_KEY'] },
  mistral: { kind: 'openai-compatible', baseUrl: 'https://api.mistral.ai/v1', env: ['MISTRAL_API_KEY'] },
  moonshotai: { kind: 'openai-compatible', baseUrl: 'https://api.moonshot.ai/v1', env: ['MOONSHOT_API_KEY'] },
  'moonshotai-cn': { kind: 'openai-compatible', baseUrl: 'https://api.moonshot.cn/v1', env: ['MOONSHOT_API_KEY'] },
  zhipuai: { kind: 'openai-compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', env: ['ZHIPU_API_KEY'] },
  minimax: { kind: 'openai-compatible', baseUrl: 'https://api.minimax.chat/v1', env: ['MINIMAX_API_KEY'] },
  siliconflow: { kind: 'openai-compatible', baseUrl: 'https://api.siliconflow.cn/v1', env: ['SILICONFLOW_API_KEY'] },
  togetherai: { kind: 'openai-compatible', baseUrl: 'https://api.together.xyz/v1', env: ['TOGETHER_API_KEY'] },
  fireworks: { kind: 'openai-compatible', baseUrl: 'https://api.fireworks.ai/inference/v1', env: ['FIREWORKS_API_KEY'] },
  perplexity: { kind: 'openai-compatible', baseUrl: 'https://api.perplexity.ai', env: ['PERPLEXITY_API_KEY'] },
  cerebras: { kind: 'openai-compatible', baseUrl: 'https://api.cerebras.ai/v1', env: ['CEREBRAS_API_KEY'] },
};

const POPULAR_PROVIDER_ORDER = [
  'openai',
  'anthropic',
  'deepseek',
  'openrouter',
  'google',
  'xai',
  'groq',
  'mistral',
  'moonshotai',
  'moonshotai-cn',
  'zhipuai',
  'minimax',
  'siliconflow',
] as const;

const POPULAR_RANK = new Map<string, number>(POPULAR_PROVIDER_ORDER.map((id, idx) => [id, idx]));

/**
 * Minimal offline fallback catalog used only when no local cache exists and
 * models.dev cannot be reached.
 */
const OFFLINE_FALLBACK_RAW: Record<string, RawModelsDevProvider> = {
  openai: {
    id: 'openai',
    name: 'OpenAI',
    api: 'https://api.openai.com/v1',
    env: ['OPENAI_API_KEY'],
    models: {
      'gpt-4o': { id: 'gpt-4o', name: 'GPT-4o', limit: { context: 128000, output: 16384 } },
      'gpt-4o-mini': { id: 'gpt-4o-mini', name: 'GPT-4o mini', limit: { context: 128000, output: 16384 } },
      'o3-mini': { id: 'o3-mini', name: 'o3-mini', reasoning: true, limit: { context: 200000, output: 100000 } },
    },
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    api: 'https://api.anthropic.com',
    env: ['ANTHROPIC_API_KEY'],
    npm: '@ai-sdk/anthropic',
    models: {
      'claude-sonnet-4-20250514': {
        id: 'claude-sonnet-4-20250514',
        name: 'Claude Sonnet 4',
        reasoning: true,
        limit: { context: 200000, output: 64000 },
      },
      'claude-3-7-sonnet-20250219': {
        id: 'claude-3-7-sonnet-20250219',
        name: 'Claude 3.7 Sonnet',
        reasoning: true,
        limit: { context: 200000, output: 64000 },
      },
    },
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'https://api.deepseek.com/v1',
    env: ['DEEPSEEK_API_KEY'],
    models: {
      'deepseek-chat': { id: 'deepseek-chat', name: 'DeepSeek Chat', limit: { context: 128000, output: 8192 } },
      'deepseek-reasoner': {
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        reasoning: true,
        limit: { context: 128000, output: 65536 },
      },
    },
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    api: 'https://openrouter.ai/api/v1',
    env: ['OPENROUTER_API_KEY'],
    models: {
      'anthropic/claude-sonnet-4': {
        id: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        reasoning: true,
        limit: { context: 200000, output: 64000 },
      },
      'openai/gpt-4o': { id: 'openai/gpt-4o', name: 'GPT-4o', limit: { context: 128000, output: 16384 } },
    },
  },
};

function inferProviderKind(id: string, raw: RawModelsDevProvider): ProviderKind {
  const known = KNOWN_PROVIDER_DEFAULTS[id];
  if (known) return known.kind;
  const npm = (raw.npm ?? '').toLowerCase();
  if (id === 'anthropic' || npm.includes('anthropic')) {
    return 'anthropic';
  }
  return 'openai-compatible';
}

function resolveDefaultBaseUrl(id: string, kind: ProviderKind, raw: RawModelsDevProvider): string {
  const api = raw.api?.trim();
  if (api && /^https?:\/\//iu.test(api)) {
    const trimmed = api.replace(/\/+$/u, '');
    if (kind === 'openai-compatible') {
      try {
        const parsed = new URL(trimmed);
        if (parsed.pathname === '' || parsed.pathname === '/') {
          return `${trimmed}/v1`;
        }
      } catch {
        // Keep trimmed verbatim if URL parsing fails
      }
    }
    return trimmed;
  }
  const known = KNOWN_PROVIDER_DEFAULTS[id];
  if (known) return known.baseUrl;
  return '';
}

function extractReasoningEfforts(
  options?: Array<{ type?: string; values?: string[]; default?: string }>,
): readonly string[] | undefined {
  if (!Array.isArray(options) || options.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const opt of options) {
    if (!opt || typeof opt !== 'object') continue;
    if (opt.type && opt.type.toLowerCase() !== 'effort') continue;
    if (!Array.isArray(opt.values)) continue;
    for (const raw of opt.values) {
      if (typeof raw !== 'string') continue;
      const cleaned = raw.trim().toLowerCase();
      const mapped = cleaned === 'none' ? 'off' : cleaned;
      if (!mapped || seen.has(mapped)) continue;
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out.length > 0 ? out : undefined;
}

function normalizeProvider(id: string, raw: RawModelsDevProvider): CatalogProviderEntry | undefined {
  const rawModels = raw.models;
  if (!rawModels || typeof rawModels !== 'object') return undefined;

  const models: CatalogModelEntry[] = [];
  for (const [modelKey, m] of Object.entries(rawModels)) {
    if (!m || typeof m !== 'object') continue;
    const modelId = (m.id ?? modelKey).trim();
    if (!modelId) continue;
    const hasReasoning = Boolean(
      m.reasoning || (Array.isArray(m.reasoning_options) && m.reasoning_options.length > 0),
    );
    const reasoningEfforts = extractReasoningEfforts(m.reasoning_options);
    const ctx = typeof m.limit?.context === 'number' && m.limit.context > 0 ? m.limit.context : undefined;
    const out = typeof m.limit?.output === 'number' && m.limit.output > 0 ? m.limit.output : undefined;
    const costIn = typeof m.cost?.input === 'number' ? m.cost.input : undefined;
    const costOut = typeof m.cost?.output === 'number' ? m.cost.output : undefined;
    models.push({
      id: modelId,
      name: (m.name ?? modelId).trim(),
      ...(ctx !== undefined ? { contextWindow: ctx } : {}),
      ...(out !== undefined ? { outputLimit: out } : {}),
      reasoning: hasReasoning,
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
      inputModalities: Array.isArray(m.modalities?.input) ? m.modalities.input : ['text'],
      ...(costIn !== undefined ? { costInput: costIn } : {}),
      ...(costOut !== undefined ? { costOutput: costOut } : {}),
      ...(m.release_date ? { releaseDate: m.release_date } : {}),
    });
  }

  if (models.length === 0) return undefined;

  // Sort models newest-first by releaseDate, then alphabetically
  models.sort((a, b) => {
    const da = a.releaseDate ?? '';
    const db = b.releaseDate ?? '';
    if (da !== db) return db.localeCompare(da);
    return a.id.localeCompare(b.id);
  });

  const known = KNOWN_PROVIDER_DEFAULTS[id];
  const env =
    Array.isArray(raw.env) && raw.env.length > 0
      ? raw.env.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
      : known?.env ?? [];

  const kind = inferProviderKind(id, raw);
  return {
    id,
    name: (raw.name ?? id).trim(),
    kind,
    defaultBaseUrl: resolveDefaultBaseUrl(id, kind, raw),
    env,
    ...(raw.npm ? { npm: raw.npm } : {}),
    ...(raw.doc ? { doc: raw.doc } : {}),
    models,
    defaultModel: models[0]!.id,
  };
}

export type CatalogFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export class ModelsDevCatalog {
  readonly cachePath: string;
  private readonly url: string;
  private readonly fetchFn: CatalogFetchFn;
  private memoryCache: {
    readonly envelope: CatalogEnvelope;
    readonly parsed: Map<string, CatalogProviderEntry>;
    readonly byModelId: Map<string, CatalogModelEntry>;
  } | null = null;

  constructor(options?: {
    readonly orcHome?: string;
    readonly cachePath?: string;
    readonly url?: string;
    readonly fetchFn?: CatalogFetchFn;
  }) {
    const home = resolveOrcHome(options?.orcHome);
    this.cachePath = options?.cachePath ?? path.join(home, 'cache', 'models-dev.json');
    this.url = options?.url ?? MODELS_DEV_URL;
    this.fetchFn = options?.fetchFn ?? ((url, init) => fetch(url, init));
  }

  private indexEnvelope(envelope: CatalogEnvelope): {
    readonly envelope: CatalogEnvelope;
    readonly parsed: Map<string, CatalogProviderEntry>;
    readonly byModelId: Map<string, CatalogModelEntry>;
  } {
    const parsed = new Map<string, CatalogProviderEntry>();
    const byModelId = new Map<string, CatalogModelEntry>();

    const providerEntries = Object.entries(envelope.providers).map(([id, raw], idx) => ({
      id,
      raw,
      idx,
      rank: POPULAR_RANK.get(id.toLowerCase()),
    }));
    providerEntries.sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
      if (a.rank !== undefined) return -1;
      if (b.rank !== undefined) return 1;
      return a.idx - b.idx;
    });

    for (const { id, raw } of providerEntries) {
      const entry = normalizeProvider(id, raw);
      if (!entry) continue;
      parsed.set(entry.id, entry);
      for (const m of entry.models) {
        if (!byModelId.has(m.id)) {
          byModelId.set(m.id, m);
        }
      }
    }
    return { envelope, parsed, byModelId };
  }

  private loadFromDisk(): typeof this.memoryCache {
    if (this.memoryCache) return this.memoryCache;
    if (!fs.existsSync(this.cachePath)) return null;
    try {
      const raw = fs.readFileSync(this.cachePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<CatalogEnvelope>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !parsed.providers ||
        typeof parsed.providers !== 'object' ||
        Array.isArray(parsed.providers)
      ) {
        return null;
      }
      const envelope: CatalogEnvelope = {
        version: typeof parsed.version === 'number' ? parsed.version : CATALOG_CACHE_VERSION,
        fetchedAt: typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : '',
        source: typeof parsed.source === 'string' ? parsed.source : this.url,
        providers: parsed.providers,
      };
      this.memoryCache = this.indexEnvelope(envelope);
      return this.memoryCache;
    } catch {
      return null;
    }
  }

  private saveToDisk(envelope: CatalogEnvelope): void {
    const dir = path.dirname(this.cachePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.cachePath);
  }

  isStale(fetchedAt?: string, nowMs: number = Date.now()): boolean {
    if (!fetchedAt) return true;
    const parsed = Date.parse(fetchedAt);
    if (Number.isNaN(parsed)) return true;
    return nowMs - parsed >= CATALOG_TTL_MS;
  }

  getStatus(): CatalogStatus {
    const loaded = this.loadFromDisk();
    if (!loaded) {
      return {
        cached: false,
        stale: true,
        cachePath: this.cachePath,
        providerCount: 0,
        modelCount: 0,
      };
    }
    let modelCount = 0;
    for (const p of loaded.parsed.values()) modelCount += p.models.length;
    return {
      cached: true,
      stale: this.isStale(loaded.envelope.fetchedAt),
      fetchedAt: loaded.envelope.fetchedAt,
      source: loaded.envelope.source,
      cachePath: this.cachePath,
      providerCount: loaded.parsed.size,
      modelCount,
    };
  }

  async refresh(options?: { readonly signal?: AbortSignal }): Promise<CatalogStatus> {
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    const resp = await this.fetchFn(this.url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'orc/0.1.0',
      },
      signal,
    });
    if (!resp.ok) {
      throw new Error(`models.dev returned HTTP ${resp.status}`);
    }

    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_CATALOG_BYTES) {
      throw new Error(`models.dev payload exceeds ${MAX_CATALOG_BYTES} bytes`);
    }

    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('models.dev payload is not a JSON object');
    }

    const envelope: CatalogEnvelope = {
      version: CATALOG_CACHE_VERSION,
      fetchedAt: new Date().toISOString(),
      source: this.url,
      providers: raw as Record<string, RawModelsDevProvider>,
    };

    const indexed = this.indexEnvelope(envelope);
    if (indexed.parsed.size === 0) {
      throw new Error('models.dev payload contained no usable providers');
    }

    this.saveToDisk(envelope);
    this.memoryCache = indexed;
    return this.getStatus();
  }

  private getActiveIndex(): {
    readonly parsed: Map<string, CatalogProviderEntry>;
    readonly byModelId: Map<string, CatalogModelEntry>;
  } {
    const cached = this.loadFromDisk();
    if (cached && cached.parsed.size > 0) return cached;
    return this.indexEnvelope({
      version: CATALOG_CACHE_VERSION,
      fetchedAt: '',
      source: 'builtin-fallback',
      providers: OFFLINE_FALLBACK_RAW,
    });
  }

  async ensureLoaded(options?: { readonly allowNetwork?: boolean; readonly force?: boolean }): Promise<CatalogStatus> {
    const status = this.getStatus();
    const shouldFetch = options?.force || (!status.cached && options?.allowNetwork !== false) || (status.stale && options?.allowNetwork === true);
    if (shouldFetch) {
      try {
        return await this.refresh();
      } catch {
        // Fall back cleanly to stale cache or built-in fallback
      }
    }
    return this.getStatus();
  }

  listProviders(options?: { readonly query?: string; readonly requireBaseUrl?: boolean }): CatalogProviderEntry[] {
    const { parsed } = this.getActiveIndex();
    const q = options?.query?.trim() ?? '';
    const scored: Array<{ readonly entry: CatalogProviderEntry; readonly score: number }> = [];

    for (const entry of parsed.values()) {
      if (options?.requireBaseUrl && !entry.defaultBaseUrl) continue;
      if (q) {
        const matchScore = scoreWeightedFields(
          [
            { text: entry.id, weight: 1.0, allowBoundaryAcronym: true },
            { text: entry.name, weight: 0.85, allowBoundaryAcronym: true },
          ],
          q,
        );
        if (matchScore === null) continue;
        scored.push({ entry, score: matchScore });
      } else {
        scored.push({ entry, score: 0 });
      }
    }

    scored.sort((a, b) => {
      if (q && b.score !== a.score) return b.score - a.score;
      const ra = POPULAR_RANK.get(a.entry.id);
      const rb = POPULAR_RANK.get(b.entry.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.entry.id.localeCompare(b.entry.id);
    });
    return scored.map((s) => s.entry);
  }

  getProvider(catalogId: string): CatalogProviderEntry | undefined {
    const { parsed } = this.getActiveIndex();
    return parsed.get(catalogId.trim().toLowerCase());
  }

  lookupModelMetadata(modelId: string, catalogProviderHint?: string): CatalogModelEntry | undefined {
    const trimmed = modelId.trim();
    if (!trimmed) return undefined;
    const { parsed, byModelId } = this.getActiveIndex();

    if (catalogProviderHint) {
      const prov = parsed.get(catalogProviderHint.trim().toLowerCase());
      const exact = prov?.models.find((m) => m.id === trimmed);
      if (exact) return exact;
    }

    const direct = byModelId.get(trimmed);
    if (direct) return direct;

    // Match stripped prefix (e.g. `openai/gpt-4o` -> `gpt-4o`)
    const slashIdx = trimmed.lastIndexOf('/');
    if (slashIdx >= 0) {
      const bare = trimmed.slice(slashIdx + 1);
      const byBare = byModelId.get(bare);
      if (byBare) return byBare;
    }

    return undefined;
  }
}

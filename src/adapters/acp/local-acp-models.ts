import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AcpModelOption,
  AcpSessionModelsState,
  AcpSessionThoughtLevelState,
} from 'harnix';
import { resolveOrcHome } from '../secrets/secret-store.js';

export type ResolvedAcpModelSource =
  | 'local_config'
  | 'disk_cache'
  | 'pool_cache'
  | 'config_option'
  | 'legacy_models'
  | 'none';

export interface ResolvedAcpModelsState {
  readonly currentModelId?: string;
  readonly availableModels: readonly AcpModelOption[];
  readonly source: ResolvedAcpModelSource;
  readonly detail?: string;
  readonly configId?: string;
  readonly cachedAt?: string;
  /** True when local config holds a full catalog (codex/opencode/kimi) rather than only defaults/preferences. */
  readonly isCompleteCatalog?: boolean;
  /** Live or cached ACP thought_level configOption (e.g. antigravity low/medium/high/xhigh). */
  readonly thoughtLevel?: AcpSessionThoughtLevelState;
  /** Optional per-model supported thought levels inferred from ACP legacy model variants & configOptions. */
  readonly modelThoughtLevels?: Readonly<Record<string, readonly string[]>>;
}

const ACP_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface DiskAcpModelCacheEntry {
  readonly fetchedAt: string;
  readonly state: AcpSessionModelsState;
}

type DiskAcpModelCache = Record<string, DiskAcpModelCacheEntry>;

function readJsonSafe(filePath: string): unknown {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function readTextSafe(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function pushUnique(seen: Set<string>, out: AcpModelOption[], item: AcpModelOption): void {
  const id = item.id.trim();
  if (!id || seen.has(id)) return;
  seen.add(id);
  out.push({
    id,
    name: item.name?.trim() || id,
    ...(item.description ? { description: item.description } : {}),
    ...(item.group ? { group: item.group } : {}),
  });
}

function parseTopLevelTomlString(toml: string, key: string): string | undefined {
  for (const rawLine of toml.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) break; // Stop at first [section]
    const m = new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`, 'u').exec(trimmed);
    if (m?.[1]) return m[1].trim();
  }
  return undefined;
}

// ---- Per-agent local authoritative readers (< 2ms, zero subprocesses) ----

function readCodexLocalModels(homeDir: string): ResolvedAcpModelsState | undefined {
  const codexDir = path.join(homeDir, '.codex');
  const configToml = readTextSafe(path.join(codexDir, 'config.toml'));
  const currentModelId = configToml ? parseTopLevelTomlString(configToml, 'model') : undefined;
  const customCatalogPath = configToml
    ? parseTopLevelTomlString(configToml, 'model_catalog_json')
    : undefined;

  const seen = new Set<string>();
  const availableModels: AcpModelOption[] = [];

  const ingestCatalogFile = (filePath: string, requireListVisibility: boolean) => {
    const data = readJsonSafe(filePath) as
      | {
          models?: Array<{
            slug?: string;
            id?: string;
            display_name?: string;
            description?: string;
            visibility?: string;
            priority?: number;
          }>;
        }
      | undefined;
    if (!data || !Array.isArray(data.models)) return;

    const sorted = [...data.models]
      .filter((m) => {
        if (!m || typeof m !== 'object') return false;
        if (requireListVisibility && m.visibility && m.visibility !== 'list') return false;
        return Boolean(m.slug || m.id);
      })
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));

    for (const m of sorted) {
      const id = (m.slug ?? m.id ?? '').trim();
      if (!id) continue;
      pushUnique(seen, availableModels, {
        id,
        name: (m.display_name ?? id).trim(),
        ...(m.description ? { description: m.description.trim() } : {}),
      });
    }
  };

  let detail = '~/.codex/config.toml';
  // Prefer explicit custom model_catalog_json (e.g. senv-switched custom provider)
  if (customCatalogPath) {
    const resolvedCatalog = customCatalogPath.startsWith('~')
      ? path.join(homeDir, customCatalogPath.slice(1))
      : path.resolve(codexDir, customCatalogPath);
    ingestCatalogFile(resolvedCatalog, false);
    if (availableModels.length > 0) {
      detail = '~/.codex/config.toml (model_catalog_json)';
    }
  }

  // Official Codex CLI models_cache.json (matches `codex` TUI "Select Model and Effort")
  if (availableModels.length === 0) {
    ingestCatalogFile(path.join(codexDir, 'models_cache.json'), true);
    if (availableModels.length > 0) {
      detail = '~/.codex/models_cache.json';
    }
  }

  const hasFullCatalog = availableModels.length > 0;
  if (currentModelId) {
    pushUnique(seen, availableModels, { id: currentModelId, name: currentModelId });
  }

  if (availableModels.length === 0 && !currentModelId) return undefined;
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
    source: 'local_config',
    detail,
    isCompleteCatalog: hasFullCatalog,
  };
}

function readOpenCodeLocalModels(homeDir: string): ResolvedAcpModelsState | undefined {
  const cfgPath = path.join(homeDir, '.config', 'opencode', 'opencode.json');
  const data = readJsonSafe(cfgPath) as
    | {
        model?: string;
        small_model?: string;
        provider?: Record<
          string,
          {
            name?: string;
            models?: Record<string, { name?: string }>;
          }
        >;
      }
    | undefined;
  if (!data || typeof data !== 'object') return undefined;

  const seen = new Set<string>();
  const availableModels: AcpModelOption[] = [];
  const currentModelId = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : undefined;

  if (data.provider && typeof data.provider === 'object') {
    for (const [provId, prov] of Object.entries(data.provider)) {
      if (!prov || typeof prov !== 'object' || !prov.models) continue;
      for (const [modelId, meta] of Object.entries(prov.models)) {
        const fullId = modelId.includes('/') ? modelId : `${provId}/${modelId}`;
        pushUnique(seen, availableModels, {
          id: fullId,
          name: meta?.name?.trim() || modelId,
          description: prov.name?.trim() || provId,
          group: provId,
        });
      }
    }
  }

  const hasFullCatalog = availableModels.length > 0;
  if (currentModelId) {
    pushUnique(seen, availableModels, { id: currentModelId, name: currentModelId });
  }

  if (availableModels.length === 0 && !currentModelId) return undefined;
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
    source: 'local_config',
    detail: '~/.config/opencode/opencode.json',
    isCompleteCatalog: hasFullCatalog,
  };
}

function readKimiLocalModels(homeDir: string): ResolvedAcpModelsState | undefined {
  const candidates = [
    path.join(homeDir, '.kimi-code', 'config.toml'),
    path.join(homeDir, '.kimi', 'config.toml'),
  ];
  let toml: string | undefined;
  let usedPath = '';
  for (const c of candidates) {
    const raw = readTextSafe(c);
    if (raw) {
      toml = raw;
      usedPath = c.includes('.kimi-code') ? '~/.kimi-code/config.toml' : '~/.kimi/config.toml';
      break;
    }
  }
  if (!toml) return undefined;

  const currentModelId = parseTopLevelTomlString(toml, 'default_model');
  const seen = new Set<string>();
  const availableModels: AcpModelOption[] = [];

  // Parse [models."key"] or [models.key] sections
  let currentKey: string | undefined;
  let currentProvider: string | undefined;
  let currentModelName: string | undefined;

  const flush = () => {
    if (!currentKey) return;
    pushUnique(seen, availableModels, {
      id: currentKey,
      name: currentModelName || currentKey,
      ...(currentProvider ? { description: currentProvider } : {}),
    });
    currentKey = undefined;
    currentProvider = undefined;
    currentModelName = undefined;
  };

  for (const rawLine of toml.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const secMatch = /^\[models\.(?:"([^"]+)"|'([^']+)'|([^\]]+))\]$/u.exec(trimmed);
    if (secMatch) {
      flush();
      currentKey = (secMatch[1] ?? secMatch[2] ?? secMatch[3] ?? '').trim();
      continue;
    }
    if (trimmed.startsWith('[')) {
      flush();
      continue;
    }
    if (currentKey) {
      const provMatch = /^provider\s*=\s*["']([^"']+)["']/u.exec(trimmed);
      if (provMatch?.[1]) currentProvider = provMatch[1];
      const modMatch = /^model\s*=\s*["']([^"']+)["']/u.exec(trimmed);
      if (modMatch?.[1]) currentModelName = modMatch[1];
    }
  }
  flush();

  const hasFullCatalog = availableModels.length > 0;
  if (currentModelId) {
    pushUnique(seen, availableModels, { id: currentModelId, name: currentModelId });
  }

  if (availableModels.length === 0 && !currentModelId) return undefined;
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
    source: 'local_config',
    detail: usedPath,
    isCompleteCatalog: hasFullCatalog,
  };
}

function readClaudeCodeLocalModels(homeDir: string): ResolvedAcpModelsState | undefined {
  const cfgPath = path.join(homeDir, '.claude', 'settings.json');
  const data = readJsonSafe(cfgPath) as
    | {
        model?: string;
        availableModels?: string[];
        env?: Record<string, string>;
      }
    | undefined;
  if (!data || typeof data !== 'object') return undefined;

  const seen = new Set<string>();
  const availableModels: AcpModelOption[] = [];
  const currentModelId = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : undefined;

  if (currentModelId) {
    pushUnique(seen, availableModels, { id: currentModelId, name: currentModelId, description: 'configured default' });
  }
  if (Array.isArray(data.availableModels)) {
    for (const m of data.availableModels) {
      if (typeof m === 'string' && m.trim()) {
        pushUnique(seen, availableModels, { id: m.trim(), name: m.trim() });
      }
    }
  }
  const env = data.env ?? {};
  const tierMap: Array<[string, string]> = [
    ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'opus tier'],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'sonnet tier'],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'haiku tier'],
    ['ANTHROPIC_SMALL_FAST_MODEL', 'fast tier'],
  ];
  for (const [envKey, label] of tierMap) {
    const val = env[envKey];
    if (typeof val === 'string' && val.trim()) {
      pushUnique(seen, availableModels, { id: val.trim(), name: val.trim(), description: label });
    }
  }

  if (availableModels.length === 0 && !currentModelId) return undefined;
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
    source: 'local_config',
    detail: '~/.claude/settings.json',
  };
}

function readCursorLocalModels(homeDir: string): ResolvedAcpModelsState | undefined {
  const cfgPath = path.join(homeDir, '.cursor', 'cli-config.json');
  const data = readJsonSafe(cfgPath) as
    | {
        model?: { modelId?: string; displayName?: string };
        modelParameters?: Record<string, unknown>;
      }
    | undefined;
  if (!data || typeof data !== 'object') return undefined;

  const seen = new Set<string>();
  const availableModels: AcpModelOption[] = [];
  const currentModelId = data.model?.modelId?.trim() || undefined;

  if (currentModelId) {
    pushUnique(seen, availableModels, {
      id: currentModelId,
      name: data.model?.displayName?.trim() || currentModelId,
      description: 'current cursor-agent model',
    });
  }
  if (data.modelParameters && typeof data.modelParameters === 'object') {
    for (const key of Object.keys(data.modelParameters)) {
      if (key === 'default') continue;
      pushUnique(seen, availableModels, { id: key, name: key });
    }
  }

  if (availableModels.length === 0 && !currentModelId) return undefined;
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
    source: 'local_config',
    detail: '~/.cursor/cli-config.json',
  };
}

function readQoderLocalModels(homeDir: string, dirName: '.qoder' | '.qoder-cn'): ResolvedAcpModelsState | undefined {
  const cfgPath = path.join(homeDir, dirName, 'settings.json');
  const data = readJsonSafe(cfgPath) as
    | {
        model?: {
          name?: string;
          preferences?: Record<string, { contextWindow?: number }>;
        };
      }
    | undefined;
  if (!data?.model || typeof data.model !== 'object') return undefined;

  const seen = new Set<string>();
  const availableModels: AcpModelOption[] = [];
  const currentModelId = typeof data.model.name === 'string' && data.model.name.trim() ? data.model.name.trim() : undefined;

  if (currentModelId) {
    pushUnique(seen, availableModels, { id: currentModelId, name: currentModelId, description: 'configured default' });
  }
  if (data.model.preferences && typeof data.model.preferences === 'object') {
    for (const [mId, meta] of Object.entries(data.model.preferences)) {
      const ctxNote =
        typeof meta?.contextWindow === 'number' && meta.contextWindow > 0
          ? `${Math.round(meta.contextWindow / 1000)}k ctx`
          : undefined;
      pushUnique(seen, availableModels, {
        id: mId,
        name: mId,
        ...(ctxNote ? { description: ctxNote } : {}),
      });
    }
  }

  if (availableModels.length === 0 && !currentModelId) return undefined;
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
    source: 'local_config',
    detail: `~/${dirName}/settings.json`,
  };
}

/**
 * Reads an ACP coding agent's authoritative local config/cache in < 2ms without
 * spawning slow external ACP bridge processes or falling back to stale static tables.
 */
export function readLocalAcpAgentModels(
  acpAgentId: string,
  homeDir: string = os.homedir(),
): ResolvedAcpModelsState | undefined {
  switch (acpAgentId.trim().toLowerCase()) {
    case 'codex':
      return readCodexLocalModels(homeDir);
    case 'opencode':
      return readOpenCodeLocalModels(homeDir);
    case 'kimi':
      return readKimiLocalModels(homeDir);
    case 'claude-code':
      return readClaudeCodeLocalModels(homeDir);
    case 'cursor-agent':
      return readCursorLocalModels(homeDir);
    case 'qodercli':
      return readQoderLocalModels(homeDir, '.qoder');
    case 'qoderclicn':
      return readQoderLocalModels(homeDir, '.qoder-cn');
    default:
      return undefined;
  }
}

/**
 * Persistent disk cache for live ACP model probe results (`~/.orc/cache/acp-models.json`).
 */
export class AcpModelDiskCache {
  readonly cachePath: string;

  constructor(options?: { readonly orcHome?: string; readonly cachePath?: string }) {
    const home = resolveOrcHome(options?.orcHome);
    this.cachePath = options?.cachePath ?? path.join(home, 'cache', 'acp-models.json');
  }

  private readAll(): DiskAcpModelCache {
    const parsed = readJsonSafe(this.cachePath);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as DiskAcpModelCache;
  }

  get(acpAgentId: string, maxAgeMs: number = ACP_CACHE_TTL_MS): ResolvedAcpModelsState | undefined {
    const entry = this.readAll()[acpAgentId];
    if (!entry || !entry.state) return undefined;
    const ts = Date.parse(entry.fetchedAt);
    if (!Number.isNaN(ts) && Date.now() - ts > maxAgeMs) return undefined;
    return {
      ...(entry.state.currentModelId ? { currentModelId: entry.state.currentModelId } : {}),
      availableModels: entry.state.availableModels,
      source: 'disk_cache',
      ...(entry.state.configId ? { configId: entry.state.configId } : {}),
      ...(entry.state.thoughtLevel ? { thoughtLevel: entry.state.thoughtLevel } : {}),
      ...(entry.state.modelThoughtLevels ? { modelThoughtLevels: entry.state.modelThoughtLevels } : {}),
      cachedAt: entry.fetchedAt,
      detail: '~/.orc/cache/acp-models.json',
    };
  }

  set(acpAgentId: string, state: AcpSessionModelsState): void {
    const all = this.readAll();
    all[acpAgentId] = {
      fetchedAt: new Date().toISOString(),
      state,
    };
    const dir = path.dirname(this.cachePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.cachePath);
  }
}

/**
 * Merges local authoritative models with live ACP probe models (keeping local models
 * first so stale bridge tables like old codex-acp never hide newer local models).
 */
export function mergeLocalAndLiveAcpModels(
  local: ResolvedAcpModelsState | undefined,
  live: AcpSessionModelsState,
): ResolvedAcpModelsState {
  if (!local || local.availableModels.length === 0) {
    return {
      ...(live.currentModelId ? { currentModelId: live.currentModelId } : {}),
      availableModels: live.availableModels,
      source: live.source,
      ...(live.configId ? { configId: live.configId } : {}),
      ...(live.thoughtLevel ? { thoughtLevel: live.thoughtLevel } : {}),
      ...(live.modelThoughtLevels ? { modelThoughtLevels: live.modelThoughtLevels } : {}),
    };
  }

  const seen = new Set<string>();
  const merged: AcpModelOption[] = [];
  for (const m of local.availableModels) pushUnique(seen, merged, m);
  for (const m of live.availableModels) pushUnique(seen, merged, m);

  const currentModelId = local.currentModelId ?? live.currentModelId;
  const thoughtLevel = live.thoughtLevel ?? local.thoughtLevel;
  const modelThoughtLevels = live.modelThoughtLevels ?? local.modelThoughtLevels;
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels: merged,
    source: local.source,
    ...(local.detail ? { detail: `${local.detail} + live ACP` } : {}),
    ...(live.configId ? { configId: live.configId } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(modelThoughtLevels ? { modelThoughtLevels } : {}),
  };
}

import {
  execFile,
  execFileSync,
  type ExecFileOptionsWithStringEncoding,
} from 'node:child_process';
import {
  DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS,
  type ProviderKind,
} from '../../domain/types.js';

export const SENV_SECRET_REF_PREFIX = 'senv:';

export interface SenvShapeUrls {
  readonly chat?: string;
  readonly responses?: string;
  readonly anthropic?: string;
}

export interface SenvModelMetadata {
  readonly contextWindow?: number;
  readonly outputLimit?: number;
  readonly reasoning?: boolean;
}

export interface SenvProviderProfile {
  readonly alias: string;
  readonly baseUrl: string;
  readonly credentialRef: string;
  readonly catalogProvider?: string;
  readonly apiShape?: string;
  readonly shapeUrls: SenvShapeUrls;
  readonly models: readonly string[];
  readonly modelMeta: Readonly<Record<string, SenvModelMetadata>>;
  readonly defaultModel: string;
  readonly description?: string;
}

export interface SenvCommandRunner {
  runAsync(args: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<string>;
  runSync(args: readonly string[], timeoutMs?: number): string;
}

export class DefaultSenvCommandRunner implements SenvCommandRunner {
  constructor(private readonly binary: string = process.env['ORC_SENV_BIN'] || 'senv') {}

  runAsync(args: readonly string[], timeoutMs = 8000, signal?: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (signal?.aborted) {
        const abortErr = new Error('senv command aborted.');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }
      const execOptions: ExecFileOptionsWithStringEncoding = {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      };
      const child = execFile(this.binary, [...args], execOptions, (err, stdout, stderr) => {
        if (err) {
          if (signal?.aborted) {
            const abortErr = new Error('senv command aborted.');
            abortErr.name = 'AbortError';
            reject(abortErr);
            return;
          }
          reject(formatSenvError(this.binary, args, err, stderr));
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : '');
      });
      // Close stdin immediately so locked-vault interactive prompts fail fast instead of hanging.
      child.stdin?.end();
    });
  }

  runSync(args: readonly string[], timeoutMs = 5000): string {
    try {
      return execFileSync(this.binary, [...args], {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      throw formatSenvError(this.binary, args, err);
    }
  }
}

function formatSenvError(
  binary: string,
  args: readonly string[],
  err: unknown,
  stderrOverride?: string | Buffer,
): Error {
  const e = err as { code?: string; stderr?: string | Buffer; message?: string };
  if (e?.code === 'ENOENT') {
    return new Error(`'${binary}' CLI not found in PATH. Install senv or set ORC_SENV_BIN.`);
  }
  const rawStderr = stderrOverride ?? e?.stderr;
  const stderr =
    typeof rawStderr === 'string'
      ? rawStderr.trim()
      : Buffer.isBuffer(rawStderr)
        ? rawStderr.toString('utf8').trim()
        : '';
  const detail = stderr || e?.message || String(err);
  if (/password|session|unlock|vault/iu.test(detail)) {
    return new Error(
      `senv vault is locked while running 'senv ${args.join(' ')}': ${detail}. Unlock your senv session first.`,
    );
  }
  return new Error(`senv command failed ('senv ${args.join(' ')}'): ${detail}`);
}

/**
 * Parses `senv ai provider list` stdout into provider aliases.
 * Handles multi-line descriptions safely by matching tab-delimited header lines
 * whose 2nd column is an HTTP(S) base URL.
 */
export function parseSenvProviderListAliases(stdout: string): string[] {
  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (!rawLine.includes('\t')) continue;
    const cols = rawLine.split('\t');
    if (cols.length < 4) continue;
    const alias = cols[0]?.trim() ?? '';
    const url = cols[1]?.trim() ?? '';
    if (!alias || !/^https?:\/\//iu.test(url)) continue;
    if (!seen.has(alias)) {
      seen.add(alias);
      aliases.push(alias);
    }
  }
  return aliases;
}

function normalizeOptional(raw?: string): string | undefined {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed === '-') return undefined;
  return trimmed;
}

function parseShapeUrls(raw: string): SenvShapeUrls {
  const chatMatch = /\bchat=(\S+)/u.exec(raw);
  const respMatch = /\bresponses=(\S+)/u.exec(raw);
  const anthMatch = /\banthropic=(\S+)/u.exec(raw);
  const chat = normalizeOptional(chatMatch?.[1]);
  const responses = normalizeOptional(respMatch?.[1]);
  const anthropic = normalizeOptional(anthMatch?.[1]);
  return {
    ...(chat ? { chat } : {}),
    ...(responses ? { responses } : {}),
    ...(anthropic ? { anthropic } : {}),
  };
}

/**
 * Parses `senv ai provider show <alias>` stdout into a structured profile.
 */
export function parseSenvProviderShowOutput(
  stdout: string,
  fallbackAlias?: string,
): SenvProviderProfile {
  let alias = fallbackAlias?.trim() ?? '';
  let baseUrl = '';
  let credentialRef = '';
  let catalogProvider: string | undefined;
  let apiShape: string | undefined;
  let shapeUrls: SenvShapeUrls = {};
  let models: string[] = [];
  const modelMeta: Record<string, SenvModelMetadata> = {};
  let defaultModel = '';
  let description: string | undefined;

  const lines = stdout.split(/\r?\n/u);
  let collectingDescription = false;
  let collectingModelInfo = false;
  const descLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (collectingDescription) {
      descLines.push(line);
      continue;
    }

    if (collectingModelInfo) {
      if (/^\s{2,}\S+:\s+/u.test(line)) {
        const idx = line.indexOf(':');
        const mId = line.slice(0, idx).trim();
        const attrs = line.slice(idx + 1).trim();
        const ctxMatch = /\bcontext=(\d+)/u.exec(attrs);
        const outMatch = /\boutput=(\d+)/u.exec(attrs);
        const hasReason = /\breasoning=\S+/u.test(attrs);
        if (mId) {
          modelMeta[mId] = {
            ...(ctxMatch?.[1] ? { contextWindow: Number.parseInt(ctxMatch[1], 10) } : {}),
            ...(outMatch?.[1] ? { outputLimit: Number.parseInt(outMatch[1], 10) } : {}),
            ...(hasReason ? { reasoning: true } : {}),
          };
        }
        continue;
      }
      collectingModelInfo = false;
    }

    if (/^模型信息\s*[:：]\s*$/u.test(line)) {
      collectingModelInfo = true;
      continue;
    }

    const kv = /^(别名|Base URL|凭据引用|目录 provider|接入形态|形态地址|默认模型|说明)\s*[:：]\s*(.*)$/u.exec(
      line,
    );
    if (kv) {
      const key = kv[1]!;
      const value = kv[2]!.trim();
      switch (key) {
        case '别名':
          alias = value || alias;
          break;
        case 'Base URL':
          baseUrl = value;
          break;
        case '凭据引用':
          credentialRef = value;
          break;
        case '目录 provider':
          catalogProvider = normalizeOptional(value);
          break;
        case '接入形态':
          apiShape = normalizeOptional(value);
          break;
        case '形态地址':
          shapeUrls = parseShapeUrls(value);
          break;
        case '默认模型':
          defaultModel = normalizeOptional(value) ?? '';
          break;
        case '说明': {
          collectingDescription = true;
          const first = normalizeOptional(value);
          if (first) descLines.push(first);
          break;
        }
        default:
          break;
      }
      continue;
    }

    const modelsMatch = /^模型(?:（\d+）|\(\d+\))?\s*[:：]\s*(.*)$/u.exec(line);
    if (modelsMatch?.[1] !== undefined) {
      models = modelsMatch[1]
        .split(',')
        .map((m) => m.trim())
        .filter((m) => m.length > 0 && m !== '-');
    }
  }

  if (descLines.length > 0) {
    description = descLines.join('\n').trim();
  }

  if (!alias) {
    throw new Error('Failed to parse senv provider alias from `senv ai provider show`.');
  }
  if (!baseUrl) {
    throw new Error(`senv provider '${alias}' is missing Base URL.`);
  }
  if (!defaultModel) {
    defaultModel = models[0] ?? '';
  }
  if (!defaultModel) {
    throw new Error(`senv provider '${alias}' has no models configured.`);
  }
  if (models.length === 0) {
    models = [defaultModel];
  } else if (!models.includes(defaultModel)) {
    models = [defaultModel, ...models];
  }

  return {
    alias,
    baseUrl,
    credentialRef,
    ...(catalogProvider ? { catalogProvider } : {}),
    ...(apiShape ? { apiShape } : {}),
    shapeUrls,
    models,
    modelMeta,
    defaultModel,
    ...(description ? { description } : {}),
  };
}

export interface ParsedSenvCredentialRef {
  readonly source: 'text' | 'env';
  readonly group: string;
  readonly key: string;
}

/**
 * Parses `senv:text:<group>/<key>` or `senv:env:<group>/<key>` (with or without `senv:` prefix).
 */
export function parseSenvCredentialRef(rawRef: string): ParsedSenvCredentialRef | undefined {
  const withoutPrefix = rawRef.startsWith(SENV_SECRET_REF_PREFIX)
    ? rawRef.slice(SENV_SECRET_REF_PREFIX.length)
    : rawRef;
  const m = /^(text|env):([^/\s:]+)\/(.+)$/u.exec(withoutPrefix.trim());
  if (!m) return undefined;
  return {
    source: m[1] as 'text' | 'env',
    group: m[2]!,
    key: m[3]!.trim(),
  };
}

export function toOrcSenvSecretRef(credentialRef: string): string {
  const trimmed = credentialRef.trim();
  if (!trimmed) return '';
  return trimmed.startsWith(SENV_SECRET_REF_PREFIX)
    ? trimmed
    : `${SENV_SECRET_REF_PREFIX}${trimmed}`;
}

/**
 * Resolves the effective orc ProviderKind + baseUrl from a senv provider profile.
 */
export function mapSenvProfileToOrcTarget(
  profile: SenvProviderProfile,
  preferredKind?: ProviderKind,
): { readonly kind: ProviderKind; readonly baseUrl: string } {
  const wantsAnthropic =
    preferredKind === 'anthropic' ||
    (!preferredKind && profile.apiShape?.toLowerCase() === 'anthropic');

  if (wantsAnthropic) {
    return {
      kind: 'anthropic',
      baseUrl: profile.shapeUrls.anthropic ?? profile.baseUrl,
    };
  }

  return {
    kind: 'openai-compatible',
    baseUrl: profile.shapeUrls.chat ?? profile.baseUrl,
  };
}

export function sanitizeProviderId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48);
  if (!cleaned || !/^[a-z0-9]/u.test(cleaned)) {
    return `senv-${cleaned || 'provider'}`.slice(0, 48);
  }
  return cleaned;
}

export class SenvProviderLoader {
  private readonly runner: SenvCommandRunner;
  private readonly credentialCache = new Map<string, string>();

  constructor(runner: SenvCommandRunner = new DefaultSenvCommandRunner()) {
    this.runner = runner;
  }

  async listAliases(): Promise<string[]> {
    const stdout = await this.runner.runAsync(['ai', 'provider', 'list']);
    return parseSenvProviderListAliases(stdout);
  }

  async getProfile(alias: string): Promise<SenvProviderProfile> {
    const trimmed = alias.trim();
    if (!trimmed) throw new Error('senv provider alias cannot be empty.');
    const stdout = await this.runner.runAsync(['ai', 'provider', 'show', trimmed]);
    return parseSenvProviderShowOutput(stdout, trimmed);
  }

  async loadProfiles(aliases?: readonly string[]): Promise<SenvProviderProfile[]> {
    const targetAliases =
      aliases && aliases.length > 0
        ? [...new Set(aliases.map((a) => a.trim()).filter(Boolean))]
        : await this.listAliases();

    const profiles: SenvProviderProfile[] = [];
    for (const alias of targetAliases) {
      profiles.push(await this.getProfile(alias));
    }
    return profiles;
  }

  /**
   * Resolves a `senv:text:<group>/<key>` or `senv:env:<group>/<key>` credential asynchronously
   * via `runner.runAsync` without blocking the Node.js event loop.
   * Caching (TTL, negative circuit-breaker, and `bypassCache`) is managed by `SecretStore`.
   */
  async resolveCredentialAsync(
    secretRef: string,
    timeoutMs: number = DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<string> {
    const parsed = parseSenvCredentialRef(secretRef);
    if (!parsed) {
      throw new Error(
        `Invalid senv credential reference '${secretRef}'. Expected 'senv:text:<group>/<key>' or 'senv:env:<group>/<key>'.`,
      );
    }

    const args =
      parsed.source === 'text'
        ? ['text', 'get', '-g', parsed.group, parsed.key]
        : ['env', 'get', '-g', parsed.group, parsed.key];

    const stdout = await this.runner.runAsync(args, timeoutMs, signal);
    return stdout.trim();
  }

  /**
   * @deprecated Prefer {@link resolveCredentialAsync} via `SecretStore.resolveSecretAsync` /
   * `SecretStore.resolveProviderApiKeyAsync` to avoid blocking the Node.js event loop.
   * Retained for legacy synchronous callers and backward compatibility.
   */
  resolveCredentialSync(secretRef: string): string {
    const cached = this.credentialCache.get(secretRef);
    if (cached !== undefined) return cached;

    const parsed = parseSenvCredentialRef(secretRef);
    if (!parsed) {
      throw new Error(
        `Invalid senv credential reference '${secretRef}'. Expected 'senv:text:<group>/<key>' or 'senv:env:<group>/<key>'.`,
      );
    }

    const args =
      parsed.source === 'text'
        ? ['text', 'get', '-g', parsed.group, parsed.key]
        : ['env', 'get', '-g', parsed.group, parsed.key];

    const value = this.runner.runSync(args).trim();
    if (value) {
      this.credentialCache.set(secretRef, value);
    }
    return value;
  }
}

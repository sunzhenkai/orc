import { isExternalSecretRef } from './credential-helper.js';

export const KNOWLEDGE_PROVIDER_KINDS = [
  'llmwiki',
  'local-markdown',
  'http-kb',
  'mcp-kb',
] as const;
export type BuiltinKnowledgeProviderKind = (typeof KNOWLEDGE_PROVIDER_KINDS)[number];
export type KnowledgeProviderKind = BuiltinKnowledgeProviderKind | (string & {});

export const KNOWLEDGE_PROVIDER_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/u;

export const KNOWLEDGE_VISIBILITIES = ['private', 'shared', 'public'] as const;
export type KnowledgeVisibility = (typeof KNOWLEDGE_VISIBILITIES)[number];

export const KNOWLEDGE_SEARCH_MODES = ['hybrid', 'keyword', 'semantic'] as const;
export type KnowledgeSearchMode = (typeof KNOWLEDGE_SEARCH_MODES)[number];

export const KNOWLEDGE_WRITE_MODES = ['create', 'append', 'patch', 'ingest'] as const;
export type KnowledgeWriteMode = (typeof KNOWLEDGE_WRITE_MODES)[number];

export interface KnowledgeCapabilities {
  readonly searchModes: readonly KnowledgeSearchMode[];
  readonly read: boolean;
  readonly writeModes: readonly KnowledgeWriteMode[];
  readonly spaces: boolean;
  readonly optimisticLocking: boolean;
}

export interface KnowledgeSourceConfig {
  readonly id: string;
  readonly name: string;
  readonly kind: KnowledgeProviderKind;
  readonly enabled: boolean;
  readonly readonly?: boolean;
  readonly visibility: KnowledgeVisibility;
  /** Optional list of orc domain slugs where this knowledge source is active. Empty/omitted = all domains. */
  readonly domains?: readonly string[];
  /** Default space/namespace for backends that support multi-space isolation (e.g. llmwiki). */
  readonly defaultSpace?: string;
  /** Optional per-domain space mapping, e.g. { personal: "default", work: "work" }. */
  readonly domainSpaces?: Readonly<Record<string, string>>;
  /** HTTP(S) base URL for remote backends (e.g. llmwiki). Never hardcoded in open-source code. */
  readonly baseUrl?: string;
  /** Environment variable name holding the API key/token. */
  readonly apiKeyEnv?: string;
  /** Secret reference resolved via SecretStore (local 0600 secrets.json or external ref like senv:...). */
  readonly secretRef?: string;
  /** Optional PEM file path for a private/custom root CA (merged with system roots; TLS verification stays on). */
  readonly caCertPath?: string;
  /** Optional env var name holding a PEM file path for a private/custom root CA. */
  readonly caCertEnv?: string;
  /** Root directory for local-markdown backend (supports ~/ expansion or path relative to cwd). */
  readonly rootDir?: string;
  /** Preferred write mode when caller does not specify one explicitly. */
  readonly defaultWriteMode?: KnowledgeWriteMode;
  /** Optional adapter-specific declarative configuration bag (e.g. http-kb endpoints, mcp-kb serverId/tools). */
  readonly config?: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateKnowledgeSourceInput {
  readonly id: string;
  readonly name?: string;
  readonly kind: KnowledgeProviderKind;
  readonly enabled?: boolean;
  readonly readonly?: boolean;
  readonly visibility?: KnowledgeVisibility;
  readonly domains?: readonly string[];
  readonly defaultSpace?: string;
  readonly domainSpaces?: Readonly<Record<string, string>>;
  readonly baseUrl?: string;
  readonly apiKeyEnv?: string;
  readonly secretRef?: string;
  readonly apiKey?: string;
  readonly caCertPath?: string;
  readonly caCertEnv?: string;
  readonly rootDir?: string;
  readonly defaultWriteMode?: KnowledgeWriteMode;
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface UpdateKnowledgeSourceInput {
  readonly name?: string;
  readonly enabled?: boolean;
  readonly readonly?: boolean;
  readonly visibility?: KnowledgeVisibility;
  readonly domains?: readonly string[] | null;
  readonly defaultSpace?: string | null;
  readonly domainSpaces?: Readonly<Record<string, string>> | null;
  readonly baseUrl?: string;
  readonly apiKeyEnv?: string | null;
  readonly secretRef?: string | null;
  readonly apiKey?: string;
  readonly caCertPath?: string | null;
  readonly caCertEnv?: string | null;
  readonly rootDir?: string;
  readonly defaultWriteMode?: KnowledgeWriteMode | null;
  readonly config?: Readonly<Record<string, unknown>> | null;
}

export interface KnowledgeRegistryConfig {
  readonly defaultSourceId?: string;
  readonly sources: readonly KnowledgeSourceConfig[];
}

export const DEFAULT_KNOWLEDGE_REGISTRY_CONFIG: KnowledgeRegistryConfig = {
  sources: [],
};

export interface KnowledgeSpace {
  readonly id: string;
  readonly name: string;
  readonly role?: string;
  readonly writable: boolean;
  readonly description?: string;
}

export interface KnowledgeHealthResult {
  readonly ok: boolean;
  readonly sourceId: string;
  readonly kind: KnowledgeProviderKind;
  readonly detail: string;
  readonly identity?: string;
  readonly spacesCount?: number;
  readonly error?: string;
}

export interface KnowledgeSearchQuery {
  readonly query: string;
  readonly space?: string;
  readonly spaces?: readonly string[];
  readonly mode?: KnowledgeSearchMode;
  readonly limit?: number;
  readonly folder?: string;
  readonly tags?: readonly string[];
  readonly types?: readonly string[];
}

export interface KnowledgeSearchHit {
  readonly sourceId: string;
  readonly docId: string;
  readonly title: string;
  readonly path: string;
  readonly space?: string;
  readonly pageType?: string;
  readonly version?: number;
  readonly score?: number;
  readonly matchType?: string;
  readonly snippet?: string;
  readonly url?: string;
}

export interface KnowledgeSearchResponse {
  readonly sourceId: string;
  readonly effectiveMode?: string;
  readonly degradedReason?: string;
  readonly hits: readonly KnowledgeSearchHit[];
}

export interface KnowledgeDocRef {
  readonly docId?: string;
  readonly path?: string;
  readonly space?: string;
  readonly heading?: string;
  readonly outlineOnly?: boolean;
  readonly metaOnly?: boolean;
}

export interface KnowledgeDocument {
  readonly sourceId: string;
  readonly docId: string;
  readonly title: string;
  readonly path: string;
  readonly space?: string;
  readonly version?: number;
  readonly tags?: readonly string[];
  readonly content?: string;
  readonly outline?: readonly string[];
  readonly url?: string;
}

export interface KnowledgeWriteInput {
  readonly mode: KnowledgeWriteMode;
  readonly space?: string;
  /** Target doc ID for patch / append when updating an existing page. */
  readonly docId?: string;
  /** Logical directory or file path (e.g. "/wiki/dev/notes" or "dev/notes/foo.md"). */
  readonly path?: string;
  readonly filename?: string;
  readonly title?: string;
  readonly content?: string;
  /** Section heading for append/patch when supported by the backend. */
  readonly heading?: string;
  readonly createHeadingIfMissing?: boolean;
  /** Exact replacement target/replacement for patch mode. */
  readonly replaceOld?: string;
  readonly replaceNew?: string;
  readonly tags?: readonly string[];
  readonly archiveFolder?: string;
  readonly frontmatterMerge?: Readonly<Record<string, unknown>>;
  readonly dryRun?: boolean;
  /** Required explicit flag when writing to a `visibility: 'public'` source. */
  readonly allowPublicWrite?: boolean;
}

export interface KnowledgeWriteResult {
  readonly ok: boolean;
  readonly sourceId: string;
  readonly mode: KnowledgeWriteMode;
  readonly dryRun?: boolean;
  readonly docId?: string;
  readonly path?: string;
  readonly space?: string;
  readonly version?: number;
  readonly jobId?: string;
  readonly status?: string;
  readonly url?: string;
  readonly warnings?: readonly string[];
  readonly detail?: string;
}

export type KnowledgeJobState = 'pending' | 'running' | 'completed' | 'failed' | 'unknown';

export interface KnowledgeJobStatusResult {
  readonly ok: boolean;
  readonly sourceId: string;
  readonly jobId: string;
  readonly state: KnowledgeJobState;
  readonly docId?: string;
  readonly path?: string;
  readonly version?: number;
  readonly detail?: string;
}

export interface KnowledgeAdapterRuntimeContext {
  readonly cwd: string;
  readonly resolveSecret: (source: KnowledgeSourceConfig) => string | Promise<string>;
}

/**
 * Backend-agnostic knowledge base driver contract.
 * Adding a new knowledge base (e.g. Obsidian, Notion, Outline, Confluence, custom HTTP)
 * only requires implementing this interface and registering it in `KnowledgeService`.
 */
export interface KnowledgeAdapter {
  readonly kind: KnowledgeProviderKind;
  readonly capabilities: KnowledgeCapabilities;
  healthCheck(
    source: KnowledgeSourceConfig,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeHealthResult>;
  listSpaces?(
    source: KnowledgeSourceConfig,
    ctx: KnowledgeAdapterRuntimeContext,
    options?: { readonly writableOnly?: boolean },
  ): Promise<readonly KnowledgeSpace[]>;
  search(
    source: KnowledgeSourceConfig,
    query: KnowledgeSearchQuery,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeSearchResponse>;
  read(
    source: KnowledgeSourceConfig,
    ref: KnowledgeDocRef,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeDocument>;
  write(
    source: KnowledgeSourceConfig,
    input: KnowledgeWriteInput,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeWriteResult>;
  getJobStatus?(
    source: KnowledgeSourceConfig,
    jobId: string,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeJobStatusResult>;
}

export function isBuiltinKnowledgeProviderKind(
  value: unknown,
): value is BuiltinKnowledgeProviderKind {
  return (
    typeof value === 'string' &&
    (KNOWLEDGE_PROVIDER_KINDS as readonly string[]).includes(value)
  );
}

export function isKnowledgeProviderKind(value: unknown): value is KnowledgeProviderKind {
  return typeof value === 'string' && KNOWLEDGE_PROVIDER_KIND_PATTERN.test(value.trim());
}

export function parseKnowledgeProviderKindStrict(raw: string): KnowledgeProviderKind {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'markdown' || cleaned === 'local' || cleaned === 'local-md') {
    return 'local-markdown';
  }
  if (cleaned === 'http') {
    return 'http-kb';
  }
  if (cleaned === 'mcp') {
    return 'mcp-kb';
  }
  if (!KNOWLEDGE_PROVIDER_KIND_PATTERN.test(cleaned)) {
    throw new Error(
      `Invalid knowledge provider kind '${raw}'. Expected a lowercase identifier (e.g. ${KNOWLEDGE_PROVIDER_KINDS.join(', ')}).`,
    );
  }
  return cleaned;
}

export function isKnowledgeVisibility(value: unknown): value is KnowledgeVisibility {
  return (
    typeof value === 'string' &&
    (KNOWLEDGE_VISIBILITIES as readonly string[]).includes(value)
  );
}

export function parseKnowledgeVisibilityStrict(raw: string): KnowledgeVisibility {
  const cleaned = raw.trim().toLowerCase();
  if (!isKnowledgeVisibility(cleaned)) {
    throw new Error(
      `Invalid knowledge visibility '${raw}'. Expected one of: ${KNOWLEDGE_VISIBILITIES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isKnowledgeSearchMode(value: unknown): value is KnowledgeSearchMode {
  return (
    typeof value === 'string' &&
    (KNOWLEDGE_SEARCH_MODES as readonly string[]).includes(value)
  );
}

export function parseKnowledgeSearchModeStrict(raw: string): KnowledgeSearchMode {
  const cleaned = raw.trim().toLowerCase();
  if (!isKnowledgeSearchMode(cleaned)) {
    throw new Error(
      `Invalid search mode '${raw}'. Expected one of: ${KNOWLEDGE_SEARCH_MODES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isKnowledgeWriteMode(value: unknown): value is KnowledgeWriteMode {
  return (
    typeof value === 'string' &&
    (KNOWLEDGE_WRITE_MODES as readonly string[]).includes(value)
  );
}

export function parseKnowledgeWriteModeStrict(raw: string): KnowledgeWriteMode {
  const cleaned = raw.trim().toLowerCase();
  if (!isKnowledgeWriteMode(cleaned)) {
    throw new Error(
      `Invalid write mode '${raw}'. Expected one of: ${KNOWLEDGE_WRITE_MODES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function normalizeKnowledgeSourceId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48);
  if (!cleaned || !/^[a-z0-9]/u.test(cleaned)) {
    throw new Error(
      `Invalid knowledge source id '${raw}'. Use lowercase letters, digits, '-' or '_'.`,
    );
  }
  return cleaned;
}

export function isKnowledgeSourceAvailableInDomain(
  source: Pick<KnowledgeSourceConfig, 'enabled' | 'domains'>,
  domainSlug?: string,
): boolean {
  if (!source.enabled) return false;
  if (!source.domains || source.domains.length === 0) return true;
  if (!domainSlug) return true;
  const target = domainSlug.trim().toLowerCase();
  return source.domains.some((d) => d.trim().toLowerCase() === target);
}

export function resolveEffectiveKnowledgeSpace(
  source: Pick<KnowledgeSourceConfig, 'defaultSpace' | 'domainSpaces'>,
  domainSlug?: string,
  explicitSpace?: string,
): string | undefined {
  if (explicitSpace?.trim()) return explicitSpace.trim();
  if (domainSlug && source.domainSpaces) {
    const exact = source.domainSpaces[domainSlug];
    if (exact?.trim()) return exact.trim();
    const lowerTarget = domainSlug.trim().toLowerCase();
    for (const [k, v] of Object.entries(source.domainSpaces)) {
      if (k.trim().toLowerCase() === lowerTarget && v.trim()) {
        return v.trim();
      }
    }
  }
  return source.defaultSpace?.trim() || undefined;
}

export function formatKnowledgeKeySource(
  source: Pick<KnowledgeSourceConfig, 'kind' | 'apiKeyEnv' | 'secretRef'>,
): string {
  if (source.kind === 'local-markdown') return 'none';
  if (source.apiKeyEnv) return `env:${source.apiKeyEnv}`;
  if (source.secretRef && isExternalSecretRef(source.secretRef)) return source.secretRef;
  if (source.secretRef) return 'local-secret';
  return 'none';
}

export interface KnowledgeWritePreflightResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export const SECRET_DETECTION_PATTERNS: readonly {
  readonly label: string;
  readonly regex: RegExp;
}[] = [
  {
    label: 'PEM private key block',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/u,
  },
  {
    label: 'OpenAI/Anthropic-style secret key',
    regex: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/u,
  },
  {
    label: 'GitHub personal/app token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/u,
  },
  {
    label: 'GitHub fine-grained PAT',
    regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/u,
  },
  {
    label: 'AWS access key ID',
    regex: /\bAKIA[0-9A-Z]{16}\b/u,
  },
  {
    label: 'Slack token',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/u,
  },
  {
    label: 'Authorization Bearer token',
    regex: /\bAuthorization\s*:\s*Bearer\s+(?!<|\[|\$\{)[A-Za-z0-9._-]{20,}/iu,
  },
  {
    label: 'URL with embedded credentials',
    regex: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]{6,}@[^\s/]+/iu,
  },
  {
    label: 'Inline secret assignment',
    regex:
      /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd)\b\s*[:=]\s*['"]?(?!<|\[|\$\{|env:|senv:|process\.env|REDACTED|PLACEHOLDER|EXAMPLE|YOUR_|changeme)[A-Za-z0-9+/=._-]{16,}['"]?/iu,
  },
];

/**
 * Scans outgoing knowledge write payloads for unredacted secrets and checks public-visibility
 * isolation boundaries before any adapter performs a write.
 */
export function preflightKnowledgeWrite(
  source: Pick<KnowledgeSourceConfig, 'id' | 'readonly' | 'visibility'>,
  input: Pick<KnowledgeWriteInput, 'title' | 'content' | 'replaceNew' | 'allowPublicWrite' | 'dryRun'>,
): KnowledgeWritePreflightResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (source.readonly && !input.dryRun) {
    errors.push(`Knowledge source '${source.id}' is marked readonly.`);
  }

  if (source.visibility === 'public' && !input.dryRun && !input.allowPublicWrite) {
    errors.push(
      `Knowledge source '${source.id}' has visibility='public'. Confirm redaction/sanitization with the user and pass allowPublicWrite=true explicitly.`,
    );
  } else if (source.visibility === 'public') {
    warnings.push(
      `Target source '${source.id}' is public; verify no internal hostnames, private URLs, or confidential data remain.`,
    );
  }

  const textParts = [input.title, input.content, input.replaceNew].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  const combined = textParts.join('\n');
  if (combined) {
    for (const rule of SECRET_DETECTION_PATTERNS) {
      if (rule.regex.test(combined)) {
        errors.push(
          `Blocked knowledge write: detected possible unredacted secret (${rule.label}). Replace secrets with env/vault key references or '<redacted>' before writing.`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

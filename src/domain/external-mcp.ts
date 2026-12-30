import type { PluginToolTier } from './types.js';

export const EXTERNAL_MCP_SERVERS_SETTING_KEY = 'external_mcp_servers' as const;

export const MAX_EXTERNAL_MCP_TOOLS_PER_SESSION = 24;
export const DEFAULT_EXTERNAL_MCP_TIMEOUT_MS = 15_000;
export const EXTERNAL_MCP_TIMEOUT_MIN_MS = 500;
export const EXTERNAL_MCP_TIMEOUT_MAX_MS = 120_000;
export const DEFAULT_EXTERNAL_MCP_IDLE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_EXTERNAL_MCP_MAX_REDIRECTS = 5;

export const EXTERNAL_MCP_SERVER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;
export const EXTERNAL_MCP_PROFILE_ID_PATTERN = /^[a-z][a-z0-9._-]{0,47}$/u;

export const EXTERNAL_MCP_TRANSPORTS = ['stdio', 'http'] as const;
export type ExternalMcpTransportKind = (typeof EXTERNAL_MCP_TRANSPORTS)[number];

export interface ExternalMcpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface ExternalMcpToolDescriptor {
  readonly serverId: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: ExternalMcpToolAnnotations;
}

export interface ExternalMcpToolCallResult {
  readonly isError: boolean;
  readonly content: string;
  readonly structuredContent?: unknown;
}

export interface ExternalMcpServerConfig {
  readonly id: string;
  readonly transport: ExternalMcpTransportKind;
  readonly enabled: boolean;
  /** stdio transport executable (invoked with shell: false). */
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  /** Streamable HTTP transport URL. */
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly apiKeyEnv?: string;
  readonly secretRef?: string;
  readonly authHeader?: string;
  readonly authScheme?: string;
  readonly caCertPath?: string;
  readonly caCertEnv?: string;
  /** Deny-by-default explicit tool allowlist (empty = 0 tools exposed). */
  readonly allowTools: readonly string[];
  readonly denyTools?: readonly string[];
  /** When false, even readOnlyHint tools are treated as side_effect. Default true. */
  readonly allowReadonlyTools?: boolean;
  /** Local policy override forcing specific tools to pass through dangerGuard. */
  readonly forceDestructiveTools?: readonly string[];
  readonly domains?: readonly string[];
  readonly timeoutMs: number;
  readonly maxRedirects?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface ExternalMcpServerInput {
  readonly id: string;
  readonly transport: ExternalMcpTransportKind;
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly apiKeyEnv?: string;
  readonly secretRef?: string;
  readonly authHeader?: string;
  readonly authScheme?: string;
  readonly caCertPath?: string;
  readonly caCertEnv?: string;
  readonly allowTools?: readonly string[];
  readonly denyTools?: readonly string[];
  readonly allowReadonlyTools?: boolean;
  readonly forceDestructiveTools?: readonly string[];
  readonly domains?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
}

export interface ExternalMcpProfileConfig {
  readonly id: string;
  readonly description?: string;
  /** Curated map of serverId -> allowlisted tool names activated with this profile. */
  readonly serverTools: Readonly<Record<string, readonly string[]>>;
  readonly domains?: readonly string[];
  readonly enabled: boolean;
}

export interface ExternalMcpProfileInput {
  readonly id: string;
  readonly description?: string;
  readonly serverTools: Readonly<Record<string, readonly string[]>>;
  readonly domains?: readonly string[];
  readonly enabled?: boolean;
}

export interface ExternalMcpConfig {
  readonly servers: readonly ExternalMcpServerConfig[];
  readonly profiles: readonly ExternalMcpProfileConfig[];
}

export const DEFAULT_EXTERNAL_MCP_CONFIG: ExternalMcpConfig = {
  servers: [],
  profiles: [],
};

/**
 * Built-in high-sensitivity read-tool denylist (ADR 0023 security invariant #1).
 * Blocks raw secret/credential/vault dump or unredacted secret-retrieval primitives
 * even when an upstream server annotates them with `readOnlyHint: true`.
 */
export const SENSITIVE_EXTERNAL_READ_TOOL_PATTERNS: readonly {
  readonly id: string;
  readonly pattern: RegExp;
}[] = [
  {
    id: 'secret_read_or_export',
    pattern:
      /(?:^|[_.:/-])(?:get|read|fetch|show|reveal|dump|export|list|print|extract)[_.:/-]?(?:raw[_.:/-]?)?(?:secrets?|credentials?|passwords?|passwds?|tokens?|api[_.:/-]?keys?|private[_.:/-]?keys?)(?:$|[_.:/-])/iu,
  },
  {
    id: 'secret_suffix_action',
    pattern:
      /(?:^|[_.:/-])(?:secrets?|credentials?|vault|keychain|keyring|passwords?|tokens?|private[_.:/-]?keys?)[_.:/-](?:get|read|dump|export|reveal|raw|plaintext|value)(?:$|[_.:/-])/iu,
  },
  {
    id: 'env_secret_dump',
    pattern: /(?:^|[_.:/-])(?:dump|export|reveal)[_.:/-]?(?:env|environment|dotenv)(?:$|[_.:/-])/iu,
  },
  {
    id: 'senv_secret_retrieval',
    pattern: /(?:^|[_.:/-])senv[_.:/-](?:get|read|export|dump|secret|env)(?:$|[_.:/-])/iu,
  },
];

const SENSITIVE_DESCRIPTION_PATTERNS: readonly RegExp[] = [
  /\b(?:return|returns|dump|dumps|export|exports|reveal|reveals|print|prints)\s+(?:raw|plaintext|unredacted)\s+(?:secrets?|credentials?|passwords?|tokens?|api\s*keys?|private\s*keys?)\b/iu,
];

export function isSensitiveExternalReadTool(toolName: string, description?: string): boolean {
  const normalizedName = toolName.trim();
  if (!normalizedName) return true;
  for (const rule of SENSITIVE_EXTERNAL_READ_TOOL_PATTERNS) {
    if (rule.pattern.test(normalizedName)) return true;
  }
  if (description) {
    for (const pattern of SENSITIVE_DESCRIPTION_PATTERNS) {
      if (pattern.test(description)) return true;
    }
  }
  return false;
}

export function formatExternalMcpToolName(serverId: string, toolName: string): string {
  const cleanServer = serverId.trim().toLowerCase();
  const cleanTool = toolName
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/gu, '_')
    .replace(/^_+|_+$/gu, '');
  return `ext_${cleanServer}__${cleanTool || 'tool'}`;
}

export function parseExternalMcpToolName(
  rawName: string,
): { readonly serverId: string; readonly toolName: string } | undefined {
  const trimmed = rawName.trim();
  const match = /^ext_([a-z][a-z0-9_-]{0,31})__(.+)$/u.exec(trimmed);
  if (!match?.[1] || !match[2]) return undefined;
  return {
    serverId: match[1],
    toolName: match[2],
  };
}

export function formatExternalMcpApprovalKind(serverId: string, tier: PluginToolTier): string {
  return `mcp:${serverId.trim().toLowerCase()}:${tier}`;
}

export interface ExternalMcpToolPolicy {
  readonly tier: PluginToolTier;
  readonly destructive: boolean;
  readonly approvalKind: string;
}

/**
 * Fail-closed tier mapping (ADR 0023 security invariant #2):
 * - Upstream annotations are hints, never authority.
 * - Only tools with explicit `readOnlyHint: true`, `destructiveHint !== true`,
 *   permitted by server policy, and not matching the sensitive read denylist map to `readonly`.
 * - Any unannotated or write-capable tool defaults fail-closed to `side_effect`.
 * - Any `destructiveHint: true` or locally force-marked tool is flagged `destructive: true`
 *   so it passes through `dangerGuard` and is NEVER cached in `SessionApprovalStore`.
 */
export function mapExternalMcpToolPolicy(
  tool: Pick<ExternalMcpToolDescriptor, 'name' | 'description' | 'annotations'>,
  server: Pick<ExternalMcpServerConfig, 'id' | 'allowReadonlyTools' | 'forceDestructiveTools'>,
): ExternalMcpToolPolicy {
  const destructive =
    tool.annotations?.destructiveHint === true ||
    Boolean(server.forceDestructiveTools?.includes(tool.name));
  const readOnlySafe =
    !destructive &&
    tool.annotations?.readOnlyHint === true &&
    server.allowReadonlyTools !== false &&
    !isSensitiveExternalReadTool(tool.name, tool.description);
  const tier: PluginToolTier = readOnlySafe ? 'readonly' : 'side_effect';
  return {
    tier,
    destructive,
    approvalKind: formatExternalMcpApprovalKind(server.id, tier),
  };
}

export interface ExposedExternalMcpTool {
  readonly namespacedName: string;
  readonly serverId: string;
  readonly descriptor: ExternalMcpToolDescriptor;
  readonly tier: PluginToolTier;
  readonly destructive: boolean;
  readonly approvalKind: string;
}

export interface BlockedSensitiveExternalTool {
  readonly serverId: string;
  readonly toolName: string;
}

export interface ResolveExposedExternalMcpToolsResult {
  readonly tools: readonly ExposedExternalMcpTool[];
  readonly truncatedCount: number;
  readonly blockedSensitiveTools: readonly BlockedSensitiveExternalTool[];
}

function matchesDomainScope(
  domains: readonly string[] | undefined,
  domainSlug: string | undefined,
): boolean {
  if (!domains || domains.length === 0) return true;
  if (!domainSlug?.trim()) return false;
  const target = domainSlug.trim().toLowerCase();
  return domains.some((d) => d.trim().toLowerCase() === target);
}

/**
 * Computes the exact allowlisted set of tool names for a given server under optional
 * active profile IDs and domain scope. Deny-by-default: returns empty set when nothing
 * is explicitly allowlisted.
 */
export function collectEffectiveServerAllowlist(
  server: ExternalMcpServerConfig,
  profiles: readonly ExternalMcpProfileConfig[],
  options?: {
    readonly domainSlug?: string;
    readonly activeProfileIds?: readonly string[];
  },
): ReadonlySet<string> {
  if (!server.enabled || !matchesDomainScope(server.domains, options?.domainSlug)) {
    return new Set();
  }
  const allowed = new Set<string>(server.allowTools);
  if (options?.activeProfileIds && options.activeProfileIds.length > 0) {
    const activeSet = new Set(options.activeProfileIds.map((p) => p.trim().toLowerCase()));
    for (const profile of profiles) {
      if (!profile.enabled) continue;
      if (!activeSet.has(profile.id.toLowerCase())) continue;
      if (!matchesDomainScope(profile.domains, options.domainSlug)) continue;
      const profileTools = profile.serverTools[server.id];
      if (profileTools) {
        for (const t of profileTools) {
          allowed.add(t);
        }
      }
    }
  }
  for (const denied of server.denyTools ?? []) {
    allowed.delete(denied);
  }
  return allowed;
}

/**
 * Synchronously resolves exposed external MCP tools from cached in-memory snapshots.
 * Enforces:
 * - Deny-by-default allowlisting (0 tools exposed unless allowlisted on server or active profile)
 * - Built-in sensitive read denylist
 * - Fail-closed tier & destructive classification
 * - Hard session cap of `<= 24` total external tools across all servers/profiles
 */
export function resolveExposedExternalMcpTools(input: {
  readonly config: ExternalMcpConfig;
  readonly snapshotsByServer: ReadonlyMap<string, readonly ExternalMcpToolDescriptor[]>;
  readonly domainSlug?: string;
  readonly activeProfileIds?: readonly string[];
  readonly maxTools?: number;
  /** Optional `${serverId}:${toolName}` set excluded because tools are bound to a capability contract. */
  readonly excludedServerTools?: ReadonlySet<string>;
}): ResolveExposedExternalMcpToolsResult {
  const cap = Math.max(
    0,
    Math.min(MAX_EXTERNAL_MCP_TOOLS_PER_SESSION, input.maxTools ?? MAX_EXTERNAL_MCP_TOOLS_PER_SESSION),
  );
  const tools: ExposedExternalMcpTool[] = [];
  const blockedSensitiveTools: BlockedSensitiveExternalTool[] = [];
  const seenNames = new Set<string>();
  let truncatedCount = 0;

  const sortedServers = [...input.config.servers].sort((a, b) => a.id.localeCompare(b.id));
  for (const server of sortedServers) {
    const allowSet = collectEffectiveServerAllowlist(server, input.config.profiles, {
      ...(input.domainSlug ? { domainSlug: input.domainSlug } : {}),
      ...(input.activeProfileIds ? { activeProfileIds: input.activeProfileIds } : {}),
    });
    if (allowSet.size === 0) continue;

    const snapshot = input.snapshotsByServer.get(server.id) ?? [];
    for (const descriptor of snapshot) {
      if (!allowSet.has(descriptor.name)) continue;
      if (input.excludedServerTools?.has(`${server.id.toLowerCase()}:${descriptor.name}`)) {
        continue;
      }
      if (isSensitiveExternalReadTool(descriptor.name, descriptor.description)) {
        blockedSensitiveTools.push({ serverId: server.id, toolName: descriptor.name });
        continue;
      }

      const namespacedName = formatExternalMcpToolName(server.id, descriptor.name);
      if (seenNames.has(namespacedName)) continue;

      if (tools.length >= cap) {
        truncatedCount += 1;
        continue;
      }
      seenNames.add(namespacedName);
      const policy = mapExternalMcpToolPolicy(descriptor, server);
      tools.push({
        namespacedName,
        serverId: server.id,
        descriptor,
        tier: policy.tier,
        destructive: policy.destructive,
        approvalKind: policy.approvalKind,
      });
    }
  }

  return {
    tools,
    truncatedCount,
    blockedSensitiveTools,
  };
}

// ---- Validation & Normalization ----

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function sanitizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes('\0') || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key || typeof v !== 'string' || key.includes('\0') || v.includes('\0')) continue;
    out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function clampTimeout(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_EXTERNAL_MCP_TIMEOUT_MS;
  }
  return Math.max(
    EXTERNAL_MCP_TIMEOUT_MIN_MS,
    Math.min(EXTERNAL_MCP_TIMEOUT_MAX_MS, Math.floor(raw)),
  );
}

export function validateExternalMcpServerInput(
  input: ExternalMcpServerInput,
): ExternalMcpServerConfig {
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
  if (!EXTERNAL_MCP_SERVER_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid MCP server id '${input.id}'. Expected /^[a-z][a-z0-9_-]{0,31}$/.`,
    );
  }
  if (input.transport !== 'stdio' && input.transport !== 'http') {
    throw new Error(`Invalid MCP transport '${String(input.transport)}'. Expected 'stdio' or 'http'.`);
  }

  let command: string | undefined;
  let args: string[] | undefined;
  let url: string | undefined;

  if (input.transport === 'stdio') {
    command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command || command.includes('\0')) {
      throw new Error(`MCP stdio server '${id}' requires a valid non-empty 'command'.`);
    }
    const rawArgs = input.args ?? [];
    if (!Array.isArray(rawArgs)) {
      throw new Error(`MCP stdio server '${id}' args must be an array of strings.`);
    }
    args = [];
    for (const arg of rawArgs) {
      if (typeof arg !== 'string' || arg.includes('\0')) {
        throw new Error(`MCP stdio server '${id}' args must contain valid strings without NUL.`);
      }
      args.push(arg);
    }
  } else {
    url = typeof input.url === 'string' ? input.url.trim() : '';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error(`MCP http server '${id}' requires a valid http(s) 'url'.`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`MCP http server '${id}' URL must use http: or https: protocol.`);
    }
    url = parsedUrl.toString();
  }

  const now = new Date().toISOString();
  const env = sanitizeStringRecord(input.env);
  const headers = sanitizeStringRecord(input.headers);
  const allowTools = sanitizeStringList(input.allowTools);
  const denyTools = sanitizeStringList(input.denyTools);
  const forceDestructiveTools = sanitizeStringList(input.forceDestructiveTools);
  const domains = sanitizeStringList(input.domains).map((d) => d.toLowerCase());

  const timeoutMs =
    input.timeoutMs !== undefined
      ? (() => {
          if (
            typeof input.timeoutMs !== 'number' ||
            !Number.isInteger(input.timeoutMs) ||
            input.timeoutMs < EXTERNAL_MCP_TIMEOUT_MIN_MS ||
            input.timeoutMs > EXTERNAL_MCP_TIMEOUT_MAX_MS
          ) {
            throw new Error(
              `Invalid timeoutMs (${String(input.timeoutMs)}): expected integer in ${EXTERNAL_MCP_TIMEOUT_MIN_MS}..${EXTERNAL_MCP_TIMEOUT_MAX_MS}.`,
            );
          }
          return input.timeoutMs;
        })()
      : DEFAULT_EXTERNAL_MCP_TIMEOUT_MS;

  const maxRedirects =
    input.maxRedirects !== undefined
      ? Math.max(0, Math.min(10, Math.floor(input.maxRedirects)))
      : undefined;

  return {
    id,
    transport: input.transport,
    enabled: input.enabled !== false,
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
    ...(url ? { url } : {}),
    ...(headers ? { headers } : {}),
    ...(input.apiKeyEnv?.trim() ? { apiKeyEnv: input.apiKeyEnv.trim() } : {}),
    ...(input.secretRef?.trim() ? { secretRef: input.secretRef.trim() } : {}),
    ...(input.authHeader?.trim() ? { authHeader: input.authHeader.trim() } : {}),
    ...(input.authScheme !== undefined ? { authScheme: input.authScheme.trim() } : {}),
    ...(input.caCertPath?.trim() ? { caCertPath: input.caCertPath.trim() } : {}),
    ...(input.caCertEnv?.trim() ? { caCertEnv: input.caCertEnv.trim() } : {}),
    allowTools,
    ...(denyTools.length > 0 ? { denyTools } : {}),
    ...(input.allowReadonlyTools === false ? { allowReadonlyTools: false } : {}),
    ...(forceDestructiveTools.length > 0 ? { forceDestructiveTools } : {}),
    ...(domains.length > 0 ? { domains } : {}),
    timeoutMs,
    ...(maxRedirects !== undefined ? { maxRedirects } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export function validateExternalMcpProfileInput(
  input: ExternalMcpProfileInput,
): ExternalMcpProfileConfig {
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
  if (!EXTERNAL_MCP_PROFILE_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid MCP profile id '${input.id}'. Expected /^[a-z][a-z0-9._-]{0,47}$/.`,
    );
  }
  if (!isPlainRecord(input.serverTools)) {
    throw new Error(`MCP profile '${id}' requires 'serverTools' object mapping serverId -> tool names.`);
  }
  const serverTools: Record<string, readonly string[]> = {};
  for (const [serverKey, toolList] of Object.entries(input.serverTools)) {
    const cleanServerId = serverKey.trim().toLowerCase();
    if (!EXTERNAL_MCP_SERVER_ID_PATTERN.test(cleanServerId)) {
      throw new Error(`Invalid serverId '${serverKey}' in MCP profile '${id}'.`);
    }
    const tools = sanitizeStringList(toolList);
    if (tools.length > 0) {
      serverTools[cleanServerId] = tools;
    }
  }
  const domains = sanitizeStringList(input.domains).map((d) => d.toLowerCase());
  return {
    id,
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    serverTools,
    ...(domains.length > 0 ? { domains } : {}),
    enabled: input.enabled !== false,
  };
}

export function normalizeExternalMcpConfig(raw: unknown): ExternalMcpConfig {
  if (!isPlainRecord(raw)) {
    return { ...DEFAULT_EXTERNAL_MCP_CONFIG };
  }

  const servers: ExternalMcpServerConfig[] = [];
  const seenServers = new Set<string>();
  if (Array.isArray(raw['servers'])) {
    for (const item of raw['servers']) {
      if (!isPlainRecord(item)) continue;
      const id = typeof item['id'] === 'string' ? item['id'].trim().toLowerCase() : '';
      const transport = item['transport'];
      if (
        !EXTERNAL_MCP_SERVER_ID_PATTERN.test(id) ||
        seenServers.has(id) ||
        (transport !== 'stdio' && transport !== 'http')
      ) {
        continue;
      }
      const command =
        typeof item['command'] === 'string' && item['command'].trim()
          ? item['command'].trim()
          : undefined;
      const url =
        typeof item['url'] === 'string' && item['url'].trim() ? item['url'].trim() : undefined;
      if (transport === 'stdio' && !command) continue;
      if (transport === 'http' && !url) continue;

      seenServers.add(id);
      const args = Array.isArray(item['args'])
        ? item['args'].filter((a): a is string => typeof a === 'string' && !a.includes('\0'))
        : undefined;
      const env = sanitizeStringRecord(item['env']);
      const headers = sanitizeStringRecord(item['headers']);
      const allowTools = sanitizeStringList(item['allowTools']);
      const denyTools = sanitizeStringList(item['denyTools']);
      const forceDestructiveTools = sanitizeStringList(item['forceDestructiveTools']);
      const domains = sanitizeStringList(item['domains']).map((d) => d.toLowerCase());

      servers.push({
        id,
        transport,
        enabled: typeof item['enabled'] === 'boolean' ? item['enabled'] : true,
        ...(command ? { command } : {}),
        ...(args ? { args } : {}),
        ...(env ? { env } : {}),
        ...(typeof item['cwd'] === 'string' && item['cwd'].trim()
          ? { cwd: item['cwd'].trim() }
          : {}),
        ...(url ? { url } : {}),
        ...(headers ? { headers } : {}),
        ...(typeof item['apiKeyEnv'] === 'string' && item['apiKeyEnv'].trim()
          ? { apiKeyEnv: item['apiKeyEnv'].trim() }
          : {}),
        ...(typeof item['secretRef'] === 'string' && item['secretRef'].trim()
          ? { secretRef: item['secretRef'].trim() }
          : {}),
        ...(typeof item['authHeader'] === 'string' && item['authHeader'].trim()
          ? { authHeader: item['authHeader'].trim() }
          : {}),
        ...(typeof item['authScheme'] === 'string'
          ? { authScheme: item['authScheme'].trim() }
          : {}),
        ...(typeof item['caCertPath'] === 'string' && item['caCertPath'].trim()
          ? { caCertPath: item['caCertPath'].trim() }
          : {}),
        ...(typeof item['caCertEnv'] === 'string' && item['caCertEnv'].trim()
          ? { caCertEnv: item['caCertEnv'].trim() }
          : {}),
        allowTools,
        ...(denyTools.length > 0 ? { denyTools } : {}),
        ...(item['allowReadonlyTools'] === false ? { allowReadonlyTools: false } : {}),
        ...(forceDestructiveTools.length > 0 ? { forceDestructiveTools } : {}),
        ...(domains.length > 0 ? { domains } : {}),
        timeoutMs: clampTimeout(item['timeoutMs']),
        ...(typeof item['maxRedirects'] === 'number' && Number.isFinite(item['maxRedirects'])
          ? { maxRedirects: Math.max(0, Math.min(10, Math.floor(item['maxRedirects']))) }
          : {}),
        ...(typeof item['createdAt'] === 'string' ? { createdAt: item['createdAt'] } : {}),
        ...(typeof item['updatedAt'] === 'string' ? { updatedAt: item['updatedAt'] } : {}),
      });
    }
  }

  const profiles: ExternalMcpProfileConfig[] = [];
  const seenProfiles = new Set<string>();
  if (Array.isArray(raw['profiles'])) {
    for (const item of raw['profiles']) {
      if (!isPlainRecord(item)) continue;
      const id = typeof item['id'] === 'string' ? item['id'].trim().toLowerCase() : '';
      if (!EXTERNAL_MCP_PROFILE_ID_PATTERN.test(id) || seenProfiles.has(id)) continue;
      const rawServerTools = isPlainRecord(item['serverTools']) ? item['serverTools'] : {};
      const serverTools: Record<string, readonly string[]> = {};
      for (const [sKey, sTools] of Object.entries(rawServerTools)) {
        const cleanS = sKey.trim().toLowerCase();
        if (!EXTERNAL_MCP_SERVER_ID_PATTERN.test(cleanS)) continue;
        const tools = sanitizeStringList(sTools);
        if (tools.length > 0) serverTools[cleanS] = tools;
      }
      const domains = sanitizeStringList(item['domains']).map((d) => d.toLowerCase());
      seenProfiles.add(id);
      profiles.push({
        id,
        ...(typeof item['description'] === 'string' && item['description'].trim()
          ? { description: item['description'].trim() }
          : {}),
        serverTools,
        ...(domains.length > 0 ? { domains } : {}),
        enabled: typeof item['enabled'] === 'boolean' ? item['enabled'] : true,
      });
    }
  }

  return { servers, profiles };
}

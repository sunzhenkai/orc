import { normalizeAgentPresetsConfig } from './agent-presets.js';
import { sortedDefinedKeys } from './capability-contracts.js';
import { normalizeStoredDomainPolicy, type DomainPolicy } from './domain-policy.js';
import { SECRET_DETECTION_PATTERNS } from './knowledge.js';
import {
  normalizePromptOverrideMap,
  PROMPT_OVERRIDES_SETTING_KEY,
} from './prompt-overrides.js';
import type {
  AgentBinding,
  Domain,
  PermissionMode,
  PlanSections,
  ProviderConfig,
  ProviderKind,
  SessionCheckpoint,
  SessionHandoff,
  SessionPlan,
  SessionPlanStatus,
  SessionQuickAction,
  SessionTask,
  SessionTaskKind,
  SessionTaskOrigin,
  SessionTaskStatus,
  SessionWrapupFollowUp,
  SessionWrapupRecord,
  StructuredHandoffSummary,
  TaskAcceptanceSpec,
  TaskPermissionDenial,
  WorkSession,
} from './types.js';
import type { SpecialistRoleId } from './roles.js';
import type {
  WorkflowStep,
  WorkSessionPolicy,
  WorkSessionStatus,
} from './work-session-state-machine.js';

export const SYNC_ENTITY_TYPES = ['domain', 'provider', 'setting', 'work_session'] as const;
export type SyncEntityType = (typeof SYNC_ENTITY_TYPES)[number];

export const SYNC_OPS = ['upsert', 'delete'] as const;
export type SyncOp = (typeof SYNC_OPS)[number];

export const SYNC_CONFLICT_STRATEGIES = ['lww', 'manual'] as const;
export type SyncConflictStrategy = (typeof SYNC_CONFLICT_STRATEGIES)[number];

export const SYNC_CONFLICT_REASONS = ['version_mismatch', 'deleted_remotely'] as const;
export type SyncConflictReason = (typeof SYNC_CONFLICT_REASONS)[number];

export const SYNC_CONFLICT_RESOLUTIONS = ['local', 'remote'] as const;
export type SyncConflictResolution = (typeof SYNC_CONFLICT_RESOLUTIONS)[number];

export interface SyncEntityVersionRecord {
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly version: number;
  readonly lastSyncedHash?: string;
  readonly lastSyncedAt: string;
}

export interface SyncConflictRecord {
  readonly id: string;
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly baseVersion: number;
  readonly remoteVersion: number;
  readonly remoteOp: SyncOp;
  readonly localPayload?: SyncEntityPayload | null;
  readonly remotePayload?: SyncEntityPayload | null;
  readonly reason: SyncConflictReason;
  readonly createdAt: string;
  readonly resolvedAt?: string;
  readonly resolution?: SyncConflictResolution;
}

export const SYNC_CONFIG_SETTING_KEY = 'sync_config' as const;
export const DEFAULT_SYNC_TOKEN_SECRET_REF = 'sync:device-token' as const;
export const SYNC_DEVICE_TOKEN_PREFIX = 'orc_sync_' as const;

export const MAX_SYNC_PUSH_BATCH_SIZE = 500;
export const MAX_SYNC_PUSH_BATCH_BYTES = 1024 * 1024;
export const MAX_SYNC_CHANGES_LIMIT = 500;
export const DEFAULT_SYNC_CHANGES_LIMIT = 100;
export const MAX_SYNC_ENTITY_ID_CHARS = 128;

export const SYNC_WORK_SESSION_SCHEMA_VERSION = 1 as const;
export const MAX_SYNC_WORK_SESSION_CHECKPOINTS = 20;
export const MAX_SYNC_WORK_SESSION_HANDOFFS = 30;
export const MAX_SYNC_WORK_SESSION_PAYLOAD_BYTES = 512 * 1024;
export const SYNC_REDACTED_PLACEHOLDER = '[REDACTED_SECRET]' as const;

/**
 * Tier 1 allowlist of global settings eligible for cross-device sync (ADR 0025).
 * Host-bound / cache / local-runtime keys (e.g. `sync_config`, `harnix_settings`,
 * `active_provider_id`, `provider_model_meta`, `main_user_message_summaries`) are
 * intentionally excluded.
 */
export const SYNCABLE_SETTING_KEYS = [
  'role_profiles',
  'agent_presets',
  'decision_config',
  'review_preferences',
  'post_completion_config',
  'knowledge_registry',
  'knowledge_retrieval_config',
  'external_mcp_servers',
  'lifecycle_hooks',
  'capability_bindings',
  'skill_policies',
  'credential_helpers',
  'ui_preferences',
  PROMPT_OVERRIDES_SETTING_KEY,
] as const;

export type SyncableSettingKey = (typeof SYNCABLE_SETTING_KEYS)[number];

const SYNCABLE_SETTING_KEY_SET: ReadonlySet<string> = new Set(SYNCABLE_SETTING_KEYS);

/**
 * Machine-local fields on `domains` that MUST never be transmitted across devices.
 */
export const LOCAL_ONLY_DOMAIN_FIELDS = [
  'defaultCwd',
  'default_cwd',
  'isActive',
  'is_active',
] as const;

const LOCAL_ONLY_DOMAIN_FIELD_SET: ReadonlySet<string> = new Set(LOCAL_ONLY_DOMAIN_FIELDS);

/**
 * Machine-local fields on `work_sessions` that MUST never be transmitted across devices.
 */
export const LOCAL_ONLY_WORK_SESSION_FIELDS = [
  'cwd',
  'worktree',
  'worktree_json',
  'ownerPid',
  'owner_pid',
  'ownerToken',
  'owner_token',
  'heartbeatAt',
  'heartbeat_at',
  'transcriptSessionId',
  'transcript_session_id',
  'originSessionId',
  'origin_session_id',
  'acpSessionId',
  'acp_session_id',
  'roleFailoverState',
  'role_failover_json',
  'knowledgeRetrieval',
  'knowledge_retrieval_json',
] as const;

const LOCAL_ONLY_WORK_SESSION_FIELD_SET: ReadonlySet<string> = new Set(
  LOCAL_ONLY_WORK_SESSION_FIELDS,
);

/**
 * Ephemeral / machine-local UI layout fields stripped from `ui_preferences` when syncing.
 */
export const LOCAL_ONLY_UI_PREFERENCE_KEYS = [
  'lastBoardTab',
  'showSessionSidebar',
  'expandDetails',
] as const;

const LOCAL_ONLY_UI_PREFERENCE_KEY_SET: ReadonlySet<string> = new Set(
  LOCAL_ONLY_UI_PREFERENCE_KEYS,
);

export type SyncEntityPayload = Readonly<Record<string, unknown>>;

export interface SyncDomainPayload {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly systemPrompt?: string;
  readonly defaultBinding?: AgentBinding;
  readonly allowedProviders?: readonly string[];
  readonly envPassthrough?: readonly string[];
  readonly policy?: DomainPolicy;
}

export interface SyncProviderPayload {
  readonly id: string;
  readonly name: string;
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  readonly apiKeyEnv?: string;
  readonly secretRef?: string;
  readonly defaultModel: string;
  readonly models: readonly string[];
  readonly enabled: boolean;
}

export interface SyncSettingPayload {
  readonly key: SyncableSettingKey;
  readonly value: unknown;
}

export interface SyncWorkSessionTaskPayload {
  readonly id: string;
  readonly key?: string;
  readonly parentId?: string;
  readonly position: number;
  readonly stepId?: string;
  readonly origin?: SessionTaskOrigin;
  readonly taskKind?: SessionTaskKind;
  readonly priority?: number;
  readonly proposedByTaskId?: string;
  readonly title: string;
  readonly objective: string;
  readonly acceptance: string;
  readonly acceptanceSpec?: TaskAcceptanceSpec;
  readonly dependsOn: readonly string[];
  readonly roleId?: SpecialistRoleId;
  readonly binding?: AgentBinding;
  readonly reuseWorkerFromTaskKey?: string;
  readonly reuseWorkerOptOut?: boolean;
  readonly status: SessionTaskStatus;
  readonly note?: string;
  readonly summary?: string;
  readonly artifacts: readonly string[];
  readonly error?: string;
  readonly permissionDenials?: readonly TaskPermissionDenial[];
  readonly attempts: number;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SyncWorkSessionPlanPayload {
  readonly id: string;
  readonly version: number;
  readonly markdown: string;
  readonly sections: PlanSections;
  readonly status: SessionPlanStatus;
  readonly createdAt: string;
}

export interface SyncWorkSessionCheckpointPayload {
  readonly id: string;
  readonly version: number;
  readonly stage: WorkSessionStatus;
  readonly confirmedIntent?: string;
  readonly criterion?: string;
  readonly decisions: readonly string[];
  readonly blockers: readonly string[];
  readonly nextAction: string;
  readonly contextSummary: string;
  readonly activeTaskKeys: readonly string[];
  readonly createdAt: string;
}

export interface SyncWorkSessionHandoffPayload {
  readonly id: string;
  readonly workSessionStatus: WorkSessionStatus;
  readonly outcome: SessionHandoff['outcome'];
  readonly headline: string;
  readonly summaryMarkdown: string;
  readonly structuredSummary?: StructuredHandoffSummary;
  readonly distillFailureReason?: string;
  readonly artifacts: readonly string[];
  readonly followUpHint?: string;
  readonly quickActions?: readonly SessionQuickAction[];
  readonly summarySource: SessionHandoff['summarySource'];
  readonly deliveryState: SessionHandoff['deliveryState'];
  readonly dispositionKind?: SessionHandoff['dispositionKind'];
  readonly dispositionLabel?: string;
  readonly dispositionDetail?: string;
  readonly disposedAt?: string;
  readonly durationMs: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SyncWorkSessionWrapupPayload {
  readonly id: string;
  readonly deliverySummary: string;
  readonly knowledgeAdded: readonly string[];
  readonly knowledgeCorrected: readonly string[];
  readonly lessonsLearned: readonly string[];
  readonly followUps: readonly SessionWrapupFollowUp[];
  readonly externalSyncNotes: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SyncWorkSessionPayload {
  readonly schemaVersion: typeof SYNC_WORK_SESSION_SCHEMA_VERSION;
  readonly id: string;
  readonly code: string;
  readonly domainSlug: string;
  readonly originDeviceId?: string;
  readonly originDeviceName?: string;
  readonly title: string;
  readonly goal: string;
  readonly status: WorkSessionStatus;
  readonly policy: WorkSessionPolicy;
  readonly workflowSteps?: readonly WorkflowStep[];
  readonly permissionMode?: PermissionMode;
  readonly autoCreated: boolean;
  readonly routeReason?: string;
  readonly verificationSummary?: string;
  readonly activePlanVersion: number | null;
  readonly archivedAt?: string;
  readonly orcVersion?: string;
  readonly orcCommit?: string;
  readonly lastOrcVersion?: string;
  readonly lastOrcCommit?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly tasks: readonly SyncWorkSessionTaskPayload[];
  readonly plans: readonly SyncWorkSessionPlanPayload[];
  readonly checkpoints: readonly SyncWorkSessionCheckpointPayload[];
  readonly handoffs: readonly SyncWorkSessionHandoffPayload[];
  readonly wrapup: SyncWorkSessionWrapupPayload | null;
}

export interface SyncWorkSessionSnapshotInput {
  readonly workSession: WorkSession;
  readonly domainSlug: string;
  readonly originDeviceId?: string;
  readonly originDeviceName?: string;
  readonly tasks: readonly SessionTask[];
  readonly plans: readonly SessionPlan[];
  readonly checkpoints: readonly SessionCheckpoint[];
  readonly handoffs: readonly SessionHandoff[];
  readonly wrapup?: SessionWrapupRecord | null;
}

export interface SanitizeWorkSessionResult {
  readonly payload: SyncWorkSessionPayload;
  readonly redactedCount: number;
  readonly truncated: boolean;
}

export type SyncRuntimeStatusKind =
  | 'disabled'
  | 'idle'
  | 'syncing'
  | 'offline'
  | 'auth_error'
  | 'error';

export interface SyncRuntimeState {
  readonly state: SyncRuntimeStatusKind;
  readonly autoSyncEnabled: boolean;
  readonly syncTasksEnabled: boolean;
  readonly lastAttemptAt?: string;
  readonly lastSuccessAt?: string;
  readonly lastError?: string;
  readonly lastReason?: string;
  readonly consecutiveFailures: number;
  readonly nextRetryAt?: string;
}

export interface SyncChange {
  readonly seq: number;
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly version: number;
  readonly op: SyncOp;
  readonly payload?: SyncEntityPayload | null;
  readonly deviceId: string;
  readonly createdAt: string;
}

export interface SyncPushChange {
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly baseVersion: number;
  readonly op: SyncOp;
  readonly payload?: SyncEntityPayload | null;
}

export interface SyncPushRequest {
  readonly deviceId?: string;
  readonly changes: readonly SyncPushChange[];
}

export interface SyncAcceptedChange {
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly version: number;
  readonly seq: number;
  readonly op: SyncOp;
}

export interface SyncConflict {
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly baseVersion: number;
  readonly remoteVersion: number;
  readonly remoteOp: SyncOp;
  readonly remotePayload?: SyncEntityPayload | null;
  readonly remoteUpdatedAt: string;
  readonly remoteUpdatedByDeviceId: string;
  readonly reason: SyncConflictReason;
}

export interface SyncPushResponse {
  readonly accepted: readonly SyncAcceptedChange[];
  readonly conflicts: readonly SyncConflict[];
  readonly latestSeq: number;
}

export interface SyncChangesResponse {
  readonly changes: readonly SyncChange[];
  readonly latestSeq: number;
  readonly nextSeq: number;
  readonly hasMore: boolean;
}

export interface SyncDeviceInfo {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
}

export interface SyncDeviceRegisterRequest {
  readonly deviceId?: string;
  readonly deviceName: string;
  readonly bootstrapToken: string;
}

export interface SyncDeviceRegisterResponse {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly token: string;
  readonly createdAt: string;
}

export interface SyncHealthResponse {
  readonly status: 'ok';
  readonly service: 'orc-sync';
  readonly protocolVersion: 'v1';
  readonly latestSeq: number;
  readonly timestamp: string;
}

export interface SyncClientConfig {
  readonly serverUrl: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly tokenSecretRef: string;
  readonly conflictStrategy: SyncConflictStrategy;
  readonly excludeDomains: readonly string[];
  readonly includeDomains?: readonly string[];
  readonly syncTasks?: boolean;
  readonly autoSync?: boolean;
  readonly lastSeq: number;
  readonly lastSyncAt?: string;
}

export interface SyncSecretLeakFinding {
  readonly path: string;
  readonly reason: string;
}

export interface SyncSecretValidationResult {
  readonly ok: boolean;
  readonly findings: readonly SyncSecretLeakFinding[];
}

export class SyncPayloadSecurityError extends Error {
  readonly code = 'secret_leak_rejected' as const;
  readonly findings: readonly SyncSecretLeakFinding[];

  constructor(findings: readonly SyncSecretLeakFinding[], message?: string) {
    const summary =
      message ??
      `Sync payload rejected due to potential secret leak (${findings
        .slice(0, 3)
        .map((f) => `${f.path}: ${f.reason}`)
        .join('; ')})`;
    super(summary);
    this.name = 'SyncPayloadSecurityError';
    this.findings = findings;
  }
}

export function isSyncEntityType(value: unknown): value is SyncEntityType {
  return typeof value === 'string' && (SYNC_ENTITY_TYPES as readonly string[]).includes(value);
}

export function parseSyncEntityTypeStrict(raw: string): SyncEntityType {
  const cleaned = raw.trim().toLowerCase();
  if (!isSyncEntityType(cleaned)) {
    throw new Error(
      `Invalid sync entity type '${raw}'. Expected one of: ${SYNC_ENTITY_TYPES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isSyncOp(value: unknown): value is SyncOp {
  return typeof value === 'string' && (SYNC_OPS as readonly string[]).includes(value);
}

export function parseSyncOpStrict(raw: string): SyncOp {
  const cleaned = raw.trim().toLowerCase();
  if (!isSyncOp(cleaned)) {
    throw new Error(`Invalid sync operation '${raw}'. Expected one of: ${SYNC_OPS.join(', ')}.`);
  }
  return cleaned;
}

export function isSyncConflictStrategy(value: unknown): value is SyncConflictStrategy {
  return (
    typeof value === 'string' &&
    (SYNC_CONFLICT_STRATEGIES as readonly string[]).includes(value)
  );
}

export function parseSyncConflictStrategy(raw: unknown): SyncConflictStrategy | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  return isSyncConflictStrategy(cleaned) ? cleaned : undefined;
}

export function parseSyncConflictStrategyStrict(raw: string): SyncConflictStrategy {
  const parsed = parseSyncConflictStrategy(raw);
  if (!parsed) {
    throw new Error(
      `Invalid sync conflict strategy '${raw}'. Expected one of: ${SYNC_CONFLICT_STRATEGIES.join(', ')}.`,
    );
  }
  return parsed;
}

export function isSyncableSettingKey(key: string): key is SyncableSettingKey {
  return SYNCABLE_SETTING_KEY_SET.has(key);
}

export function normalizeSyncDomainScopeList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function normalizeSyncServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Sync server URL cannot be empty.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid sync server URL '${raw}'. Expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported sync server URL protocol '${parsed.protocol}'. Expected http: or https:.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('Sync server URL must not contain embedded credentials.');
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
  return `${parsed.origin}${normalizedPath}`;
}

export function normalizeSyncClientConfig(raw: unknown): SyncClientConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec['serverUrl'] !== 'string' ||
    typeof rec['deviceId'] !== 'string' ||
    typeof rec['deviceName'] !== 'string'
  ) {
    return undefined;
  }
  let serverUrl: string;
  try {
    serverUrl = normalizeSyncServerUrl(rec['serverUrl']);
  } catch {
    return undefined;
  }
  const deviceId = rec['deviceId'].trim();
  const deviceName = rec['deviceName'].trim();
  if (!deviceId || !deviceName) return undefined;

  const tokenSecretRef =
    typeof rec['tokenSecretRef'] === 'string' && rec['tokenSecretRef'].trim().length > 0
      ? rec['tokenSecretRef'].trim()
      : DEFAULT_SYNC_TOKEN_SECRET_REF;

  const conflictStrategy = parseSyncConflictStrategy(rec['conflictStrategy']) ?? 'lww';
  const excludeDomains = normalizeSyncDomainScopeList(rec['excludeDomains']);
  const includeRaw = rec['includeDomains'];
  const includeDomains =
    Array.isArray(includeRaw) ? normalizeSyncDomainScopeList(includeRaw) : undefined;
  const rawLastSeq = rec['lastSeq'];
  const lastSeq =
    typeof rawLastSeq === 'number' && Number.isSafeInteger(rawLastSeq) && rawLastSeq >= 0
      ? rawLastSeq
      : 0;
  const lastSyncAt =
    typeof rec['lastSyncAt'] === 'string' && rec['lastSyncAt'].trim().length > 0
      ? rec['lastSyncAt'].trim()
      : undefined;
  const syncTasks = typeof rec['syncTasks'] === 'boolean' ? rec['syncTasks'] : true;
  const autoSync = typeof rec['autoSync'] === 'boolean' ? rec['autoSync'] : true;

  return {
    serverUrl,
    deviceId,
    deviceName,
    tokenSecretRef,
    conflictStrategy,
    excludeDomains,
    ...(includeDomains && includeDomains.length > 0 ? { includeDomains } : {}),
    syncTasks,
    autoSync,
    lastSeq,
    ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
  };
}

/**
 * Evaluates domain sync scope rules. `excludeDomains` always takes precedence over `includeDomains`.
 */
export function isDomainIncludedInSyncScope(
  domainSlug: string,
  scope: Pick<SyncClientConfig, 'excludeDomains' | 'includeDomains'>,
): boolean {
  const normalized = domainSlug.trim().toLowerCase();
  if (!normalized) return false;
  const excluded = normalizeSyncDomainScopeList(scope.excludeDomains);
  if (excluded.includes(normalized)) {
    return false;
  }
  const included = scope.includeDomains ? normalizeSyncDomainScopeList(scope.includeDomains) : [];
  if (included.length > 0) {
    return included.includes(normalized);
  }
  return true;
}

function cloneBinding(binding: AgentBinding): AgentBinding {
  return {
    harnessKind: binding.harnessKind,
    ...(binding.providerId !== undefined ? { providerId: binding.providerId } : {}),
    ...(binding.acpAgentId !== undefined ? { acpAgentId: binding.acpAgentId } : {}),
    ...(binding.model !== undefined ? { model: binding.model } : {}),
    ...(binding.permissionMode !== undefined ? { permissionMode: binding.permissionMode } : {}),
    ...(binding.reasoningEffort !== undefined ? { reasoningEffort: binding.reasoningEffort } : {}),
  };
}

function normalizeStringArray(values: readonly string[] | undefined): string[] | undefined {
  if (!values) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Produces a cross-device Domain payload using an explicit allowlist of shared fields.
 * Strictly strips machine-local fields (`defaultCwd`, `isActive`) and local DB row metadata.
 */
export function sanitizeDomainForSync(
  domain: Pick<
    Domain,
    | 'slug'
    | 'name'
    | 'description'
    | 'systemPrompt'
    | 'defaultBinding'
    | 'allowedProviders'
    | 'envPassthrough'
    | 'policy'
  >,
): SyncDomainPayload {
  const slug = domain.slug.trim().toLowerCase();
  const name = domain.name.trim();
  const description = typeof domain.description === 'string' ? domain.description : '';
  const systemPrompt =
    typeof domain.systemPrompt === 'string' && domain.systemPrompt.length > 0
      ? domain.systemPrompt
      : undefined;
  const defaultBinding = domain.defaultBinding ? cloneBinding(domain.defaultBinding) : undefined;
  const allowedProviders = normalizeStringArray(domain.allowedProviders);
  const envPassthrough = normalizeStringArray(domain.envPassthrough);
  const policy = domain.policy ? normalizeStoredDomainPolicy(domain.policy) : undefined;

  const sanitized: SyncDomainPayload = {
    slug,
    name,
    description,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(defaultBinding !== undefined ? { defaultBinding } : {}),
    ...(allowedProviders !== undefined ? { allowedProviders } : {}),
    ...(envPassthrough !== undefined ? { envPassthrough } : {}),
    ...(policy !== undefined ? { policy } : {}),
  };

  assertSyncPayloadNoSecrets(sanitized);
  return sanitized;
}

/**
 * Produces a cross-device Provider payload containing ONLY metadata + `apiKeyEnv` / `secretRef`.
 * Plaintext secrets (`apiKey`, tokens, passwords, etc.) are strictly stripped and rejected.
 */
export function sanitizeProviderForSync(
  provider: Pick<
    ProviderConfig,
    'id' | 'name' | 'kind' | 'baseUrl' | 'apiKeyEnv' | 'secretRef' | 'defaultModel' | 'models' | 'enabled'
  >,
): SyncProviderPayload {
  const apiKeyEnv =
    typeof provider.apiKeyEnv === 'string' && provider.apiKeyEnv.trim().length > 0
      ? provider.apiKeyEnv.trim()
      : undefined;
  const secretRef =
    typeof provider.secretRef === 'string' && provider.secretRef.trim().length > 0
      ? provider.secretRef.trim()
      : undefined;
  const models = normalizeStringArray(provider.models) ?? [];

  const sanitized: SyncProviderPayload = {
    id: provider.id.trim(),
    name: provider.name.trim(),
    kind: provider.kind,
    baseUrl: provider.baseUrl.trim(),
    ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
    ...(secretRef !== undefined ? { secretRef } : {}),
    defaultModel: provider.defaultModel.trim(),
    models,
    enabled: Boolean(provider.enabled),
  };

  assertSyncPayloadNoSecrets(sanitized);
  return sanitized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Sanitizes a whitelisted setting entry for cross-device sync.
 * Returns `undefined` when `key` is not in `SYNCABLE_SETTING_KEYS`.
 */
export function sanitizeSettingForSync(
  key: string,
  value: unknown,
): SyncSettingPayload | undefined {
  if (!isSyncableSettingKey(key)) {
    return undefined;
  }

  let sanitizedValue: unknown = value;
  if (key === 'ui_preferences' && isPlainObject(value)) {
    const filtered: Record<string, unknown> = {};
    for (const [field, fieldVal] of Object.entries(value)) {
      if (LOCAL_ONLY_UI_PREFERENCE_KEY_SET.has(field)) continue;
      filtered[field] = fieldVal;
    }
    sanitizedValue = filtered;
  } else if (key === 'agent_presets' && isPlainObject(value)) {
    sanitizedValue = normalizeAgentPresetsConfig(value);
  } else if (key === PROMPT_OVERRIDES_SETTING_KEY) {
    sanitizedValue = normalizePromptOverrideMap(value) ?? {};
  }

  const payload: SyncSettingPayload = {
    key,
    value: sanitizedValue,
  };
  assertSyncPayloadNoSecrets(payload);
  return payload;
}

// ---- Secret-leak detection ----

const FORBIDDEN_SECRET_FIELD_KEYS = new Set([
  'apikey',
  'api_key',
  'secret',
  'secretkey',
  'secret_key',
  'apisecret',
  'api_secret',
  'clientsecret',
  'client_secret',
  'password',
  'passwd',
  'passphrase',
  'privatekey',
  'private_key',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'bearertoken',
  'bearer_token',
  'authtoken',
  'auth_token',
  'bootstraptoken',
  'bootstrap_token',
  'devicetoken',
  'device_token',
  'token',
  'secrets',
]);

const SENSITIVE_HTTP_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'cookie',
  'set-cookie',
]);

const SENSITIVE_ENV_KEY_SUFFIX_PATTERN =
  /(?:^|_)(?:API_KEY|SECRET|SECRET_KEY|TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)$/iu;

const SAFE_PLACEHOLDER_PREFIXES = [
  '${',
  '<',
  '[',
  'env:',
  'senv:',
  'process.env.',
  'REDACTED',
  'PLACEHOLDER',
];

const EXTRA_SYNC_SECRET_VALUE_PATTERNS: readonly {
  readonly label: string;
  readonly regex: RegExp;
}[] = [
  {
    label: 'orc sync device token',
    regex: /\borc_sync_[A-Za-z0-9_-]{16,}\b/u,
  },
  {
    label: 'OpenAI/Anthropic-style secret key',
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/u,
  },
  {
    label: 'GitLab personal access token',
    regex: /\bglpat-[A-Za-z0-9_-]{16,}\b/u,
  },
  {
    label: 'Google API key',
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/u,
  },
  {
    label: 'AWS temporary access key ID',
    regex: /\bASIA[0-9A-Z]{16}\b/u,
  },
  {
    label: 'HTTP Bearer/Basic credential value',
    regex: /^\s*(?:Bearer|Basic)\s+(?!<|\[|\$\{)[A-Za-z0-9._~+/=-]{12,}\s*$/iu,
  },
];

const ALL_SECRET_VALUE_PATTERNS = [
  ...SECRET_DETECTION_PATTERNS,
  ...EXTRA_SYNC_SECRET_VALUE_PATTERNS,
];

function isSafePlaceholderValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return SAFE_PLACEHOLDER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function scanSyncValueForSecrets(
  value: unknown,
  pathSegments: readonly string[],
  parentKeyLower: string | undefined,
  findings: SyncSecretLeakFinding[],
  depth: number,
): void {
  if (findings.length >= 20 || depth > 32) return;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return;
    for (const rule of ALL_SECRET_VALUE_PATTERNS) {
      if (rule.regex.test(trimmed)) {
        findings.push({
          path: pathSegments.join('.') || '$',
          reason: `matched plaintext secret pattern (${rule.label})`,
        });
        return;
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanSyncValueForSecrets(
        value[i],
        [...pathSegments, `[${i}]`],
        undefined,
        findings,
        depth + 1,
      );
      if (findings.length >= 20) return;
    }
    return;
  }

  if (!isPlainObject(value)) {
    return;
  }

  for (const [key, fieldValue] of Object.entries(value)) {
    const keyLower = key.trim().toLowerCase();
    const fieldPath = [...pathSegments, key];

    if (FORBIDDEN_SECRET_FIELD_KEYS.has(keyLower)) {
      const hasNonEmptyValue =
        fieldValue !== undefined &&
        fieldValue !== null &&
        !(typeof fieldValue === 'string' && fieldValue.trim().length === 0);
      if (hasNonEmptyValue) {
        findings.push({
          path: fieldPath.join('.'),
          reason: `forbidden secret field '${key}' is not allowed in sync payloads`,
        });
        if (findings.length >= 20) return;
        continue;
      }
    }

    if (parentKeyLower === 'headers' && SENSITIVE_HTTP_HEADER_KEYS.has(keyLower)) {
      if (typeof fieldValue === 'string' && !isSafePlaceholderValue(fieldValue)) {
        findings.push({
          path: fieldPath.join('.'),
          reason: `sensitive HTTP header '${key}' with literal value is not allowed in sync payloads`,
        });
        if (findings.length >= 20) return;
        continue;
      }
    }

    if (parentKeyLower === 'env' && SENSITIVE_ENV_KEY_SUFFIX_PATTERN.test(key)) {
      if (typeof fieldValue === 'string' && !isSafePlaceholderValue(fieldValue)) {
        findings.push({
          path: fieldPath.join('.'),
          reason: `sensitive env entry '${key}' with literal value is not allowed in sync payloads`,
        });
        if (findings.length >= 20) return;
        continue;
      }
    }

    scanSyncValueForSecrets(fieldValue, fieldPath, keyLower, findings, depth + 1);
    if (findings.length >= 20) return;
  }
}

/**
 * Recursively inspects any sync payload for forbidden plaintext secret fields
 * (e.g., `apiKey`, `password`, `token`, `secrets`, sensitive HTTP headers) and
 * high-confidence credential patterns (OpenAI/Anthropic keys, GitHub/GitLab/Slack tokens,
 * PEM private keys, embedded URL credentials, `orc_sync_*` device tokens).
 */
export function validateSyncPayloadNoSecrets(payload: unknown): SyncSecretValidationResult {
  const findings: SyncSecretLeakFinding[] = [];
  scanSyncValueForSecrets(payload, [], undefined, findings, 0);
  return {
    ok: findings.length === 0,
    findings,
  };
}

export function assertSyncPayloadNoSecrets(payload: unknown): void {
  const result = validateSyncPayloadNoSecrets(payload);
  if (!result.ok) {
    throw new SyncPayloadSecurityError(result.findings);
  }
}

/**
 * Builds a compact uppercase device tag (`[A-Z0-9]{2,6}`) used when disambiguating
 * colliding cross-device work session codes (e.g. `MBP-S-1`).
 */
export function buildSyncDeviceTag(deviceName?: string, deviceId?: string): string {
  const fromName = (deviceName ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, '');
  if (fromName.length >= 2) {
    return fromName.slice(0, 6);
  }
  const fromId = (deviceId ?? '')
    .toUpperCase()
    .replace(/^DEV[_-]?/u, '')
    .replace(/[^A-Z0-9]+/gu, '');
  if (fromId.length >= 2) {
    return fromId.slice(-4);
  }
  return 'REM';
}

export interface ResolveLocalWorkSessionCodeInput {
  readonly workSessionId: string;
  readonly remoteCode: string;
  readonly originDeviceId?: string;
  readonly originDeviceName?: string;
  readonly existingLocalCode?: string;
  /** Uppercase codes currently occupied by OTHER work_session IDs on this machine. */
  readonly occupiedCodes: ReadonlySet<string>;
}

export interface ResolveLocalWorkSessionCodeResult {
  readonly code: string;
  readonly disambiguated: boolean;
}

/**
 * Deterministically assigns a locally unique `work_sessions.code` when applying a synced
 * work session snapshot:
 * 1. Updates to an existing `workSessionId` always keep their current local code stable.
 * 2. New remote sessions reuse `remoteCode` directly when unoccupied on this machine.
 * 3. Colliding codes (e.g. both offline devices created `S-1`) receive a readable,
 *    deterministic disambiguated code (`<DEVTAG>-<origCode>`, falling back to
 *    `<DEVTAG>-<origCode>-<idTail4>` and numeric suffix) while preserving `syncRemoteCode`.
 */
export function resolveLocalWorkSessionCode(
  input: ResolveLocalWorkSessionCodeInput,
): ResolveLocalWorkSessionCodeResult {
  const existing = input.existingLocalCode?.trim();
  if (existing) {
    return { code: existing, disambiguated: false };
  }

  const normalizedRemote = input.remoteCode.trim().toUpperCase() || 'S-1';
  if (!input.occupiedCodes.has(normalizedRemote)) {
    return { code: normalizedRemote, disambiguated: false };
  }

  const deviceTag = buildSyncDeviceTag(input.originDeviceName, input.originDeviceId);
  const prefixed = `${deviceTag}-${normalizedRemote}`;
  if (!input.occupiedCodes.has(prefixed)) {
    return { code: prefixed, disambiguated: true };
  }

  const idTail =
    input.workSessionId
      .toUpperCase()
      .replace(/[^A-Z0-9]/gu, '')
      .slice(-4) || '0000';
  const withTail = `${prefixed}-${idTail}`;
  if (!input.occupiedCodes.has(withTail)) {
    return { code: withTail, disambiguated: true };
  }

  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${withTail}-${i}`;
    if (!input.occupiedCodes.has(candidate)) {
      return { code: candidate, disambiguated: true };
    }
  }
  return { code: `${withTail}-${Date.now().toString(36).toUpperCase()}`, disambiguated: true };
}

function makeGlobalRegex(regex: RegExp): RegExp {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  return new RegExp(regex.source, flags);
}

/**
 * Replaces high-confidence plaintext secrets inside arbitrary text with `[REDACTED_SECRET]`
 * so Tier 2 work-session text (summaries, plans, logs) never leaks secrets nor blocks sync.
 */
export function redactSyncSecretsInString(text: string): {
  readonly text: string;
  readonly redactedCount: number;
} {
  if (!text) return { text, redactedCount: 0 };
  let current = text;
  let redactedCount = 0;

  for (const rule of ALL_SECRET_VALUE_PATTERNS) {
    const globalRe = makeGlobalRegex(rule.regex);
    current = current.replace(globalRe, () => {
      redactedCount += 1;
      return SYNC_REDACTED_PLACEHOLDER;
    });
  }

  return { text: current, redactedCount };
}

function redactSyncValueRecursive(
  value: unknown,
  parentKeyLower: string | undefined,
  depth: number,
  counter: { count: number },
): unknown {
  if (depth > 32 || value === null || value === undefined) return value;

  if (typeof value === 'string') {
    const res = redactSyncSecretsInString(value);
    counter.count += res.redactedCount;
    return res.text;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSyncValueRecursive(item, undefined, depth + 1, counter));
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const out: Record<string, unknown> = {};
  for (const [key, fieldValue] of Object.entries(value)) {
    const keyLower = key.trim().toLowerCase();
    if (FORBIDDEN_SECRET_FIELD_KEYS.has(keyLower)) {
      if (
        fieldValue !== undefined &&
        fieldValue !== null &&
        !(typeof fieldValue === 'string' && fieldValue.trim().length === 0)
      ) {
        counter.count += 1;
        continue;
      }
      continue;
    }

    if (parentKeyLower === 'headers' && SENSITIVE_HTTP_HEADER_KEYS.has(keyLower)) {
      if (typeof fieldValue === 'string' && !isSafePlaceholderValue(fieldValue)) {
        counter.count += 1;
        out[key] = SYNC_REDACTED_PLACEHOLDER;
        continue;
      }
    }

    if (parentKeyLower === 'env' && SENSITIVE_ENV_KEY_SUFFIX_PATTERN.test(key)) {
      if (typeof fieldValue === 'string' && !isSafePlaceholderValue(fieldValue)) {
        counter.count += 1;
        out[key] = SYNC_REDACTED_PLACEHOLDER;
        continue;
      }
    }

    out[key] = redactSyncValueRecursive(fieldValue, keyLower, depth + 1, counter);
  }
  return out;
}

export function redactSyncSecretsInValue<T>(value: T): {
  readonly value: T;
  readonly redactedCount: number;
} {
  const counter = { count: 0 };
  const redacted = redactSyncValueRecursive(value, undefined, 0, counter) as T;
  return { value: redacted, redactedCount: counter.count };
}

function truncateText(text: string, maxChars: number): { readonly text: string; readonly cut: boolean } {
  if (text.length <= maxChars) return { text, cut: false };
  return { text: `${text.slice(0, Math.max(0, maxChars - 16))}\n…[truncated]`, cut: true };
}

/**
 * Produces a cross-device `work_session` aggregate payload:
 * - Strictly excludes machine-local runtime fields (`cwd`, `worktree`, `owner_*`,
 *   `transcriptSessionId`, `workerSessionId`, `digestedSessionId`, etc.).
 * - Redacts plaintext secret patterns in free-text fields instead of deadlocking sync.
 * - Enforces checkpoint/handoff count caps and the 512 KiB aggregate size budget.
 */
export function sanitizeWorkSessionForSync(
  input: SyncWorkSessionSnapshotInput,
): SanitizeWorkSessionResult {
  const ws = input.workSession;
  const domainSlug = input.domainSlug.trim().toLowerCase();
  const originDeviceId = (ws.syncOriginDeviceId ?? input.originDeviceId)?.trim() || undefined;
  const originDeviceName = (ws.syncOriginDeviceName ?? input.originDeviceName)?.trim() || undefined;
  const sourceCode = (ws.syncRemoteCode ?? ws.code).trim();

  const tasks: SyncWorkSessionTaskPayload[] = [...input.tasks]
    .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((task) => ({
      id: task.id,
      ...(task.key !== undefined ? { key: task.key } : {}),
      ...(task.parentId !== undefined ? { parentId: task.parentId } : {}),
      position: task.position,
      ...(task.stepId !== undefined ? { stepId: task.stepId } : {}),
      ...(task.origin !== undefined ? { origin: task.origin } : {}),
      ...(task.taskKind !== undefined ? { taskKind: task.taskKind } : {}),
      ...(task.priority !== undefined ? { priority: task.priority } : {}),
      ...(task.proposedByTaskId !== undefined ? { proposedByTaskId: task.proposedByTaskId } : {}),
      title: task.title,
      objective: task.objective,
      acceptance: task.acceptance,
      ...(task.acceptanceSpec !== undefined ? { acceptanceSpec: task.acceptanceSpec } : {}),
      dependsOn: [...task.dependsOn],
      ...(task.roleId !== undefined ? { roleId: task.roleId } : {}),
      ...(task.binding !== undefined ? { binding: cloneBinding(task.binding) } : {}),
      ...(task.reuseWorkerFromTaskKey !== undefined
        ? { reuseWorkerFromTaskKey: task.reuseWorkerFromTaskKey }
        : {}),
      status: task.status,
      ...(task.note !== undefined ? { note: task.note } : {}),
      ...(task.summary !== undefined ? { summary: task.summary } : {}),
      artifacts: [...task.artifacts],
      ...(task.error !== undefined ? { error: task.error } : {}),
      ...(task.permissionDenials && task.permissionDenials.length > 0
        ? { permissionDenials: task.permissionDenials.map((d) => ({ ...d })) }
        : {}),
      attempts: task.attempts,
      ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
      ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    }));

  const plans: SyncWorkSessionPlanPayload[] = [...input.plans]
    .sort((a, b) => a.version - b.version)
    .map((plan) => ({
      id: plan.id,
      version: plan.version,
      markdown: plan.markdown,
      sections: { ...plan.sections },
      status: plan.status,
      createdAt: plan.createdAt,
    }));

  let truncated = false;

  const sortedCheckpoints = [...input.checkpoints].sort((a, b) => b.version - a.version);
  if (sortedCheckpoints.length > MAX_SYNC_WORK_SESSION_CHECKPOINTS) {
    truncated = true;
  }
  const checkpoints: SyncWorkSessionCheckpointPayload[] = sortedCheckpoints
    .slice(0, MAX_SYNC_WORK_SESSION_CHECKPOINTS)
    .reverse()
    .map((cp) => ({
      id: cp.id,
      version: cp.version,
      stage: cp.stage,
      ...(cp.confirmedIntent !== undefined ? { confirmedIntent: cp.confirmedIntent } : {}),
      ...(cp.criterion !== undefined ? { criterion: cp.criterion } : {}),
      decisions: [...cp.decisions],
      blockers: [...cp.blockers],
      nextAction: cp.nextAction,
      contextSummary: cp.contextSummary,
      activeTaskKeys: [...cp.activeTaskKeys],
      createdAt: cp.createdAt,
    }));

  const sortedHandoffs = [...input.handoffs].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );
  if (sortedHandoffs.length > MAX_SYNC_WORK_SESSION_HANDOFFS) {
    truncated = true;
  }
  const handoffs: SyncWorkSessionHandoffPayload[] = sortedHandoffs
    .slice(0, MAX_SYNC_WORK_SESSION_HANDOFFS)
    .reverse()
    .map((h) => ({
      id: h.id,
      workSessionStatus: h.workSessionStatus,
      outcome: h.outcome,
      headline: h.headline,
      summaryMarkdown: h.summaryMarkdown,
      ...(h.structuredSummary !== undefined ? { structuredSummary: h.structuredSummary } : {}),
      ...(h.distillFailureReason !== undefined ? { distillFailureReason: h.distillFailureReason } : {}),
      artifacts: [...h.artifacts],
      ...(h.followUpHint !== undefined ? { followUpHint: h.followUpHint } : {}),
      ...(h.quickActions !== undefined
        ? {
            quickActions: h.quickActions.map((a) => ({
              ...a,
              ...(a.turnGrants ? { turnGrants: [...a.turnGrants] } : {}),
              ...(a.directDelivery
                ? {
                    directDelivery: {
                      ...a.directDelivery,
                      ...(a.directDelivery.repoPaths
                        ? { repoPaths: [...a.directDelivery.repoPaths] }
                        : {}),
                    },
                  }
                : {}),
            })),
          }
        : {}),
      summarySource: h.summarySource,
      deliveryState: h.deliveryState,
      ...(h.dispositionKind !== undefined ? { dispositionKind: h.dispositionKind } : {}),
      ...(h.dispositionLabel !== undefined ? { dispositionLabel: h.dispositionLabel } : {}),
      ...(h.dispositionDetail !== undefined ? { dispositionDetail: h.dispositionDetail } : {}),
      ...(h.disposedAt !== undefined ? { disposedAt: h.disposedAt } : {}),
      durationMs: h.durationMs,
      createdAt: h.createdAt,
      updatedAt: h.updatedAt,
    }));

  const wrapup: SyncWorkSessionWrapupPayload | null = input.wrapup
    ? {
        id: input.wrapup.id,
        deliverySummary: input.wrapup.deliverySummary,
        knowledgeAdded: [...input.wrapup.knowledgeAdded],
        knowledgeCorrected: [...input.wrapup.knowledgeCorrected],
        lessonsLearned: [...input.wrapup.lessonsLearned],
        followUps: input.wrapup.followUps.map((f) => ({ ...f })),
        externalSyncNotes: [...input.wrapup.externalSyncNotes],
        createdAt: input.wrapup.createdAt,
        updatedAt: input.wrapup.updatedAt,
      }
    : null;

  const rawPayload: SyncWorkSessionPayload = {
    schemaVersion: SYNC_WORK_SESSION_SCHEMA_VERSION,
    id: ws.id,
    code: sourceCode,
    domainSlug,
    ...(originDeviceId !== undefined ? { originDeviceId } : {}),
    ...(originDeviceName !== undefined ? { originDeviceName } : {}),
    title: ws.title,
    goal: ws.goal,
    status: ws.status,
    policy: { ...ws.policy },
    ...(ws.workflowSteps !== undefined ? { workflowSteps: ws.workflowSteps.map((s) => ({ ...s })) } : {}),
    ...(ws.permissionMode !== undefined ? { permissionMode: ws.permissionMode } : {}),
    autoCreated: ws.autoCreated,
    ...(ws.routeReason !== undefined ? { routeReason: ws.routeReason } : {}),
    ...(ws.verificationSummary !== undefined ? { verificationSummary: ws.verificationSummary } : {}),
    activePlanVersion: ws.activePlanVersion,
    ...(ws.archivedAt !== undefined ? { archivedAt: ws.archivedAt } : {}),
    ...(ws.orcVersion !== undefined ? { orcVersion: ws.orcVersion } : {}),
    ...(ws.orcCommit !== undefined ? { orcCommit: ws.orcCommit } : {}),
    ...(ws.lastOrcVersion !== undefined ? { lastOrcVersion: ws.lastOrcVersion } : {}),
    ...(ws.lastOrcCommit !== undefined ? { lastOrcCommit: ws.lastOrcCommit } : {}),
    createdAt: ws.createdAt,
    updatedAt: ws.updatedAt,
    tasks,
    plans,
    checkpoints,
    handoffs,
    wrapup,
  };

  const redacted = redactSyncSecretsInValue(rawPayload);
  let payload: SyncWorkSessionPayload = redacted.value;

  const byteLen = (val: unknown): number =>
    Buffer.byteLength(canonicalJsonStringify(val), 'utf8');

  // Enforce 512 KiB aggregate size budget gracefully by trimming oldest history first.
  if (byteLen(payload) > MAX_SYNC_WORK_SESSION_PAYLOAD_BYTES) {
    truncated = true;
    const mutableHandoffs = [...payload.handoffs];
    const mutableCheckpoints = [...payload.checkpoints];
    const mutablePlans = [...payload.plans];

    while (mutableHandoffs.length > 1 && byteLen({ ...payload, handoffs: mutableHandoffs }) > MAX_SYNC_WORK_SESSION_PAYLOAD_BYTES) {
      mutableHandoffs.shift();
    }
    payload = { ...payload, handoffs: mutableHandoffs };

    while (mutableCheckpoints.length > 1 && byteLen({ ...payload, checkpoints: mutableCheckpoints }) > MAX_SYNC_WORK_SESSION_PAYLOAD_BYTES) {
      mutableCheckpoints.shift();
    }
    payload = { ...payload, checkpoints: mutableCheckpoints };

    while (mutablePlans.length > 1 && byteLen({ ...payload, plans: mutablePlans }) > MAX_SYNC_WORK_SESSION_PAYLOAD_BYTES) {
      mutablePlans.shift();
    }
    payload = { ...payload, plans: mutablePlans };

    if (byteLen(payload) > MAX_SYNC_WORK_SESSION_PAYLOAD_BYTES) {
      payload = {
        ...payload,
        goal: truncateText(payload.goal, 8_000).text,
        handoffs: payload.handoffs.map((h) => ({
          ...h,
          summaryMarkdown: truncateText(h.summaryMarkdown, 16_000).text,
        })),
        plans: payload.plans.map((p) => ({
          ...p,
          markdown: truncateText(p.markdown, 16_000).text,
          sections: {
            analysis: truncateText(p.sections.analysis, 4_000).text,
            steps: truncateText(p.sections.steps, 4_000).text,
            risks: truncateText(p.sections.risks, 4_000).text,
            acceptance: truncateText(p.sections.acceptance, 4_000).text,
          },
        })),
        tasks: payload.tasks.map((t) => ({
          ...t,
          objective: truncateText(t.objective, 4_000).text,
          ...(t.summary !== undefined ? { summary: truncateText(t.summary, 4_000).text } : {}),
          ...(t.error !== undefined ? { error: truncateText(t.error, 2_000).text } : {}),
        })),
      };
    }
  }

  assertSyncPayloadNoSecrets(payload);
  return {
    payload,
    redactedCount: redacted.redactedCount,
    truncated,
  };
}

/**
 * Detects machine-local domain fields (`defaultCwd`, `isActive`, snake_case variants)
 * that must never appear in a synced `domain` payload.
 */
export function detectForbiddenLocalDomainFields(payload: unknown): string[] {
  if (!isPlainObject(payload)) return [];
  const found: string[] = [];
  for (const key of Object.keys(payload)) {
    if (LOCAL_ONLY_DOMAIN_FIELD_SET.has(key) && payload[key] !== undefined) {
      found.push(key);
    }
  }
  return found;
}

/**
 * Detects machine-local work_session runtime fields (`cwd`, `worktree`, `owner_*`,
 * `transcriptSessionId`, `acpSessionId`, etc.) that must never cross the sync wire.
 */
export function detectForbiddenLocalWorkSessionFields(payload: unknown): string[] {
  if (!isPlainObject(payload)) return [];
  const found: string[] = [];
  for (const key of Object.keys(payload)) {
    if (LOCAL_ONLY_WORK_SESSION_FIELD_SET.has(key) && payload[key] !== undefined) {
      found.push(key);
    }
  }
  return found;
}

export interface ValidatedSyncPushChangeResult {
  readonly change: SyncPushChange;
  readonly domainSlug: string | null;
}

export class SyncChangeValidationError extends Error {
  readonly code:
    | 'invalid_change'
    | 'unsyncable_setting'
    | 'local_field_forbidden'
    | 'secret_leak_rejected';
  readonly findings?: readonly SyncSecretLeakFinding[];

  constructor(
    code:
      | 'invalid_change'
      | 'unsyncable_setting'
      | 'local_field_forbidden'
      | 'secret_leak_rejected',
    message: string,
    findings?: readonly SyncSecretLeakFinding[],
  ) {
    super(message);
    this.name = 'SyncChangeValidationError';
    this.code = code;
    if (findings !== undefined) {
      this.findings = findings;
    }
  }
}

/**
 * Validates an incoming `SyncPushChange` structurally, enforces the Tier 1 setting
 * whitelist and domain local-field boundary, and rejects any plaintext secret leaks.
 */
export function validateSyncPushChange(raw: unknown, index = 0): ValidatedSyncPushChangeResult {
  if (!isPlainObject(raw)) {
    throw new SyncChangeValidationError('invalid_change', `changes[${index}] must be an object.`);
  }
  const entityType = raw['entityType'];
  if (!isSyncEntityType(entityType)) {
    throw new SyncChangeValidationError(
      'invalid_change',
      `changes[${index}].entityType must be one of: ${SYNC_ENTITY_TYPES.join(', ')}.`,
    );
  }
  const entityIdRaw = raw['entityId'];
  if (typeof entityIdRaw !== 'string' || entityIdRaw.trim().length === 0) {
    throw new SyncChangeValidationError(
      'invalid_change',
      `changes[${index}].entityId must be a non-empty string.`,
    );
  }
  const entityId = entityIdRaw.trim();
  if (entityId.length > MAX_SYNC_ENTITY_ID_CHARS) {
    throw new SyncChangeValidationError(
      'invalid_change',
      `changes[${index}].entityId exceeds ${MAX_SYNC_ENTITY_ID_CHARS} characters.`,
    );
  }

  const op = raw['op'];
  if (!isSyncOp(op)) {
    throw new SyncChangeValidationError(
      'invalid_change',
      `changes[${index}].op must be one of: ${SYNC_OPS.join(', ')}.`,
    );
  }

  const baseVersion = raw['baseVersion'];
  if (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion) || baseVersion < 0) {
    throw new SyncChangeValidationError(
      'invalid_change',
      `changes[${index}].baseVersion must be a non-negative integer.`,
    );
  }

  const domainSlugRaw = raw['domainSlug'];
  if (domainSlugRaw !== undefined && domainSlugRaw !== null && typeof domainSlugRaw !== 'string') {
    throw new SyncChangeValidationError(
      'invalid_change',
      `changes[${index}].domainSlug must be a string when provided.`,
    );
  }
  const normalizedExplicitDomain =
    typeof domainSlugRaw === 'string' && domainSlugRaw.trim().length > 0
      ? domainSlugRaw.trim().toLowerCase()
      : undefined;

  if (entityType === 'setting' && !isSyncableSettingKey(entityId)) {
    throw new SyncChangeValidationError(
      'unsyncable_setting',
      `Setting '${entityId}' is not in SYNCABLE_SETTING_KEYS and cannot be synced.`,
    );
  }

  if (entityType === 'domain' && normalizedExplicitDomain !== undefined) {
    if (normalizedExplicitDomain !== entityId.toLowerCase()) {
      throw new SyncChangeValidationError(
        'invalid_change',
        `changes[${index}].domainSlug '${normalizedExplicitDomain}' must match domain entityId '${entityId.toLowerCase()}'.`,
      );
    }
  }

  let payload: SyncEntityPayload | null | undefined;
  const rawPayload = raw['payload'];
  if (op === 'upsert') {
    if (!isPlainObject(rawPayload)) {
      throw new SyncChangeValidationError(
        'invalid_change',
        `changes[${index}].payload must be a plain JSON object for 'upsert'.`,
      );
    }
    if (entityType === 'domain') {
      const localFields = detectForbiddenLocalDomainFields(rawPayload);
      if (localFields.length > 0) {
        throw new SyncChangeValidationError(
          'local_field_forbidden',
          `changes[${index}] domain payload must not include machine-local fields: ${localFields.join(', ')}.`,
        );
      }
      if (
        typeof rawPayload['slug'] === 'string' &&
        rawPayload['slug'].trim().length > 0 &&
        rawPayload['slug'].trim().toLowerCase() !== entityId.toLowerCase()
      ) {
        throw new SyncChangeValidationError(
          'invalid_change',
          `changes[${index}].payload.slug '${rawPayload['slug'].trim().toLowerCase()}' must match domain entityId '${entityId.toLowerCase()}'.`,
        );
      }
    }
    if (entityType === 'work_session') {
      const localFields = detectForbiddenLocalWorkSessionFields(rawPayload);
      if (localFields.length > 0) {
        throw new SyncChangeValidationError(
          'local_field_forbidden',
          `changes[${index}] work_session payload must not include machine-local fields: ${localFields.join(', ')}.`,
        );
      }
      if (
        typeof rawPayload['id'] === 'string' &&
        rawPayload['id'].trim().length > 0 &&
        rawPayload['id'].trim() !== entityId
      ) {
        throw new SyncChangeValidationError(
          'invalid_change',
          `changes[${index}].payload.id '${rawPayload['id'].trim()}' must match work_session entityId '${entityId}'.`,
        );
      }
      const payloadDomainSlug =
        typeof rawPayload['domainSlug'] === 'string' && rawPayload['domainSlug'].trim().length > 0
          ? rawPayload['domainSlug'].trim().toLowerCase()
          : undefined;
      if (
        normalizedExplicitDomain !== undefined &&
        payloadDomainSlug !== undefined &&
        normalizedExplicitDomain !== payloadDomainSlug
      ) {
        throw new SyncChangeValidationError(
          'invalid_change',
          `changes[${index}].domainSlug '${normalizedExplicitDomain}' must match payload.domainSlug '${payloadDomainSlug}'.`,
        );
      }
      if (!normalizedExplicitDomain && !payloadDomainSlug) {
        throw new SyncChangeValidationError(
          'invalid_change',
          `changes[${index}] work_session upsert requires a non-empty domainSlug.`,
        );
      }
    }
    const secretCheck = validateSyncPayloadNoSecrets(rawPayload);
    if (!secretCheck.ok) {
      throw new SyncChangeValidationError(
        'secret_leak_rejected',
        `changes[${index}] rejected due to plaintext secret leak (${secretCheck.findings
          .slice(0, 3)
          .map((f) => `${f.path}: ${f.reason}`)
          .join('; ')}).`,
        secretCheck.findings,
      );
    }
    payload = rawPayload;
  } else {
    if (rawPayload !== undefined && rawPayload !== null) {
      throw new SyncChangeValidationError(
        'invalid_change',
        `changes[${index}].payload must be omitted or null for 'delete'.`,
      );
    }
    payload = null;
  }

  // Also ensure entityId / domainSlug themselves do not carry secret patterns.
  const idCheck = validateSyncPayloadNoSecrets({
    entityId,
    ...(normalizedExplicitDomain ? { domainSlug: normalizedExplicitDomain } : {}),
  });
  if (!idCheck.ok) {
    throw new SyncChangeValidationError(
      'secret_leak_rejected',
      `changes[${index}] identifier rejected due to plaintext secret pattern.`,
      idCheck.findings,
    );
  }

  const payloadDomainSlugForWorkSession =
    entityType === 'work_session' &&
    isPlainObject(rawPayload) &&
    typeof rawPayload['domainSlug'] === 'string' &&
    rawPayload['domainSlug'].trim().length > 0
      ? rawPayload['domainSlug'].trim().toLowerCase()
      : undefined;

  const effectiveDomainSlug =
    entityType === 'domain'
      ? normalizedExplicitDomain ?? entityId.toLowerCase()
      : entityType === 'work_session'
        ? normalizedExplicitDomain ?? payloadDomainSlugForWorkSession ?? null
        : normalizedExplicitDomain ?? null;

  const normalizedChange: SyncPushChange = {
    entityType,
    entityId: entityType === 'domain' ? entityId.toLowerCase() : entityId,
    ...(effectiveDomainSlug !== null ? { domainSlug: effectiveDomainSlug } : {}),
    baseVersion,
    op,
    ...(payload !== undefined ? { payload } : {}),
  };

  return {
    change: normalizedChange,
    domainSlug: effectiveDomainSlug,
  };
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of sortedDefinedKeys(value)) {
      sorted[key] = canonicalizeJsonValue(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Produces deterministic JSON serialization with recursively sorted object keys
 * for idempotent push comparison and stable server storage.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

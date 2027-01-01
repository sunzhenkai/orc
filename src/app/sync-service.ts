import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveOrcHome, type SecretStore } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  HttpSyncClient,
  SyncHttpClientError,
  type SyncRequestOptions,
  type SyncTransport,
} from '../adapters/sync/http-sync-client.js';
import { isExternalSecretRef } from '../domain/credential-helper.js';
import { runWithConfigAuditContext } from '../domain/config-audit.js';
import { normalizeStoredDomainPolicy } from '../domain/domain-policy.js';
import {
  normalizePromptOverrideMap,
  PROMPT_OVERRIDES_SETTING_KEY,
} from '../domain/prompt-overrides.js';
import {
  canonicalJsonStringify,
  DEFAULT_SYNC_CHANGES_LIMIT,
  DEFAULT_SYNC_TOKEN_SECRET_REF,
  isDomainIncludedInSyncScope,
  isSyncableSettingKey,
  LOCAL_ONLY_UI_PREFERENCE_KEYS,
  MAX_SYNC_PUSH_BATCH_BYTES,
  MAX_SYNC_PUSH_BATCH_SIZE,
  normalizeSyncClientConfig,
  normalizeSyncDomainScopeList,
  normalizeSyncServerUrl,
  parseSyncConflictStrategyStrict,
  sanitizeDomainForSync,
  sanitizeProviderForSync,
  sanitizeSettingForSync,
  sanitizeWorkSessionForSync,
  SYNC_CONFIG_SETTING_KEY,
  SYNC_ENTITY_TYPES,
  SYNCABLE_SETTING_KEYS,
  type SyncAcceptedChange,
  type SyncChange,
  type SyncClientConfig,
  type SyncConflict,
  type SyncConflictReason,
  type SyncConflictRecord,
  type SyncConflictResolution,
  type SyncConflictStrategy,
  type SyncEntityPayload,
  type SyncEntityType,
  type SyncOp,
  type SyncPushChange,
  type SyncRuntimeState,
  type SyncRuntimeStatusKind,
  type SyncWorkSessionPayload,
} from '../domain/sync.js';
import type { AgentBinding, ProviderKind } from '../domain/types.js';

const DELETED_ENTITY_HASH = '__DELETED__';
const LOCAL_ONLY_UI_KEY_SET: ReadonlySet<string> = new Set(LOCAL_ONLY_UI_PREFERENCE_KEYS);

const ENTITY_PULL_PRIORITY: Readonly<Record<SyncEntityType, number>> = {
  domain: 0,
  provider: 1,
  setting: 2,
  work_session: 3,
};

export const DEFAULT_AUTO_SYNC_DEBOUNCE_MS = 3_000;
export const DEFAULT_AUTO_SYNC_STARTUP_DELAY_MS = 500;
export const DEFAULT_AUTO_SYNC_INITIAL_BACKOFF_MS = 15_000;
export const DEFAULT_AUTO_SYNC_MAX_BACKOFF_MS = 300_000;
export const DEFAULT_AUTO_SYNC_TIMEOUT_MS = 5_000;

export interface SyncServiceOptions {
  readonly orcHome?: string;
  readonly client?: SyncTransport;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly autoSyncDebounceMs?: number;
  readonly autoSyncStartupDelayMs?: number;
  readonly autoSyncInitialBackoffMs?: number;
  readonly autoSyncMaxBackoffMs?: number;
  readonly autoSyncTimeoutMs?: number;
  readonly onRuntimeWarning?: (message: string) => void;
}

export interface SyncBootstrapOptions {
  readonly serverUrl: string;
  readonly bootstrapToken: string;
  readonly deviceName?: string;
  readonly deviceId?: string;
  readonly tokenSecretRef?: string;
  readonly conflictStrategy?: SyncConflictStrategy;
  readonly excludeDomains?: readonly string[];
  readonly includeDomains?: readonly string[];
  readonly syncTasks?: boolean;
  readonly autoSync?: boolean;
}

export interface SyncMissingDomainCwd {
  readonly slug: string;
  readonly name: string;
}

export interface SyncMissingProviderCredential {
  readonly providerId: string;
  readonly providerName: string;
  readonly apiKeyEnv?: string;
  readonly secretRef?: string;
  readonly reason: string;
}

export interface SyncLwwBackupRecord {
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly backupPath: string;
  readonly remoteVersion: number;
}

export interface SyncPullResult {
  readonly applied: number;
  readonly skipped: number;
  readonly conflicts: readonly SyncConflictRecord[];
  readonly lwwBackups: readonly SyncLwwBackupRecord[];
  readonly warnings: readonly string[];
  readonly fromSeq: number;
  readonly lastSeq: number;
  readonly serverLatestSeq: number;
}

export interface SyncPushResult {
  readonly pushed: number;
  readonly accepted: readonly SyncAcceptedChange[];
  readonly conflicts: readonly SyncConflictRecord[];
  readonly serverConflicts: readonly SyncConflict[];
  readonly lwwBackups: readonly SyncLwwBackupRecord[];
  readonly warnings: readonly string[];
  readonly latestSeq: number;
}

export interface SyncRunResult {
  readonly pull: SyncPullResult;
  readonly push: SyncPushResult;
  readonly config: SyncClientConfig;
}

export interface SyncBootstrapResult {
  readonly config: SyncClientConfig;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly tokenSecretRef: string;
  readonly pull: SyncPullResult;
  readonly missingDomainCwds: readonly SyncMissingDomainCwd[];
  readonly missingProviderCredentials: readonly SyncMissingProviderCredential[];
}

export interface SyncEntityTypeCounts {
  readonly tracked: number;
  readonly pending: number;
}

export interface SyncStatusReport {
  readonly configured: boolean;
  readonly config?: SyncClientConfig;
  readonly tokenConfigured: boolean;
  readonly serverReachable?: boolean;
  readonly serverLatestSeq?: number;
  readonly serverError?: string;
  readonly trackedEntities: number;
  readonly pendingLocalChanges: number;
  readonly countsByType: Readonly<Record<SyncEntityType, SyncEntityTypeCounts>>;
  readonly unresolvedConflicts: number;
  readonly runtime: SyncRuntimeState;
  readonly missingDomainCwds: readonly SyncMissingDomainCwd[];
  readonly missingProviderCredentials: readonly SyncMissingProviderCredential[];
}

export interface SyncResolveConflictResult {
  readonly conflict: SyncConflictRecord;
  readonly resolution: SyncConflictResolution;
  readonly newVersion: number;
}

interface LocalEntitySnapshot {
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly domainSlug?: string;
  readonly payload: SyncEntityPayload;
  readonly hash: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function hashPayload(payload: unknown): string {
  return crypto.createHash('sha256').update(canonicalJsonStringify(payload), 'utf8').digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
}

function asProviderKind(value: unknown): ProviderKind {
  return value === 'anthropic' ? 'anthropic' : 'openai-compatible';
}

function sanitizeFilenameSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/gu, '_').slice(0, 64) || 'entity';
}

/**
 * Local-first Tier 1 + Tier 2 sync orchestrator (`domains`, `providers` references,
 * allowlisted `settings`, and `work_session` aggregate snapshots) with built-in
 * non-blocking background scheduling and offline exponential backoff.
 * Stores the per-device Bearer token ONLY in `SecretStore` via `tokenSecretRef`
 * and never writes plaintext secrets to `orc.db`.
 */
export class SyncService {
  private readonly orcHome?: string;
  private readonly client: SyncTransport;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly autoSyncDebounceMs: number;
  private readonly autoSyncStartupDelayMs: number;
  private readonly autoSyncInitialBackoffMs: number;
  private readonly autoSyncMaxBackoffMs: number;
  private readonly autoSyncTimeoutMs: number;
  private readonly onRuntimeWarning?: (message: string) => void;

  private closed = false;
  private runtimeStatus: SyncRuntimeStatusKind = 'idle';
  private lastAttemptAt: string | undefined;
  private lastSuccessAt: string | undefined;
  private lastError: string | undefined;
  private lastReason: string | undefined;
  private consecutiveFailures = 0;
  private nextRetryAtMs: number | undefined;

  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlightPromise: Promise<SyncRuntimeState> | undefined;
  private inFlightAbort: AbortController | undefined;
  private pendingResyncReason: string | undefined;

  constructor(
    private readonly store: SqliteStore,
    private readonly secrets: SecretStore,
    options: SyncServiceOptions = {},
  ) {
    if (options.orcHome !== undefined) {
      this.orcHome = options.orcHome;
    }
    this.client = options.client ?? new HttpSyncClient();
    this.env = options.env ?? process.env;
    this.autoSyncDebounceMs = options.autoSyncDebounceMs ?? DEFAULT_AUTO_SYNC_DEBOUNCE_MS;
    this.autoSyncStartupDelayMs =
      options.autoSyncStartupDelayMs ?? DEFAULT_AUTO_SYNC_STARTUP_DELAY_MS;
    this.autoSyncInitialBackoffMs =
      options.autoSyncInitialBackoffMs ?? DEFAULT_AUTO_SYNC_INITIAL_BACKOFF_MS;
    this.autoSyncMaxBackoffMs =
      options.autoSyncMaxBackoffMs ?? DEFAULT_AUTO_SYNC_MAX_BACKOFF_MS;
    this.autoSyncTimeoutMs = options.autoSyncTimeoutMs ?? DEFAULT_AUTO_SYNC_TIMEOUT_MS;
    if (options.onRuntimeWarning) {
      this.onRuntimeWarning = options.onRuntimeWarning;
    }
  }

  getConfig(): SyncClientConfig | undefined {
    const raw = this.store.getSetting<unknown>(SYNC_CONFIG_SETTING_KEY);
    return normalizeSyncClientConfig(raw);
  }

  saveConfig(config: SyncClientConfig): SyncClientConfig {
    const normalized = normalizeSyncClientConfig(config);
    if (!normalized) {
      throw new Error('Invalid sync client configuration.');
    }
    this.store.setSetting(SYNC_CONFIG_SETTING_KEY, normalized);
    return normalized;
  }

  updateConfig(patch: {
    readonly serverUrl?: string;
    readonly deviceName?: string;
    readonly conflictStrategy?: SyncConflictStrategy;
    readonly excludeDomains?: readonly string[];
    readonly includeDomains?: readonly string[] | null;
    readonly syncTasks?: boolean;
    readonly autoSync?: boolean;
  }): SyncClientConfig {
    const current = this.requireConfig();
    const nextExclude =
      patch.excludeDomains !== undefined
        ? normalizeSyncDomainScopeList(patch.excludeDomains)
        : current.excludeDomains;
    const nextInclude =
      patch.includeDomains === null
        ? undefined
        : patch.includeDomains !== undefined
          ? normalizeSyncDomainScopeList(patch.includeDomains)
          : current.includeDomains;
    const next: SyncClientConfig = {
      ...current,
      ...(patch.serverUrl !== undefined ? { serverUrl: normalizeSyncServerUrl(patch.serverUrl) } : {}),
      ...(patch.deviceName !== undefined ? { deviceName: patch.deviceName.trim() } : {}),
      ...(patch.conflictStrategy !== undefined
        ? { conflictStrategy: parseSyncConflictStrategyStrict(patch.conflictStrategy) }
        : {}),
      ...(patch.syncTasks !== undefined ? { syncTasks: Boolean(patch.syncTasks) } : {}),
      ...(patch.autoSync !== undefined ? { autoSync: Boolean(patch.autoSync) } : {}),
      excludeDomains: nextExclude,
      ...(nextInclude && nextInclude.length > 0 ? { includeDomains: nextInclude } : {}),
    };
    // Reset error/backoff state whenever config is updated so user fixes take effect immediately.
    this.resetFailureState();
    if (patch.autoSync === false) {
      this.clearTimers();
    }
    if (patch.includeDomains === null || (nextInclude && nextInclude.length === 0)) {
      const { includeDomains: _removed, ...withoutInclude } = next;
      return this.saveConfig(withoutInclude);
    }
    return this.saveConfig(next);
  }

  getRuntimeState(): SyncRuntimeState {
    const config = this.getConfig();
    const configured = Boolean(config);
    const autoSyncEnabled = configured && config?.autoSync !== false;
    const syncTasksEnabled = configured && config?.syncTasks !== false;
    let state: SyncRuntimeStatusKind = this.runtimeStatus;
    if (!configured || !autoSyncEnabled) {
      if (state === 'idle' || state === 'offline') {
        state = 'disabled';
      }
    }
    return {
      state,
      autoSyncEnabled,
      syncTasksEnabled,
      ...(this.lastAttemptAt !== undefined ? { lastAttemptAt: this.lastAttemptAt } : {}),
      ...(this.lastSuccessAt !== undefined ? { lastSuccessAt: this.lastSuccessAt } : {}),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      ...(this.lastReason !== undefined ? { lastReason: this.lastReason } : {}),
      consecutiveFailures: this.consecutiveFailures,
      ...(this.nextRetryAtMs !== undefined
        ? { nextRetryAt: new Date(this.nextRetryAtMs).toISOString() }
        : {}),
    };
  }

  private clearTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private resetFailureState(): void {
    this.consecutiveFailures = 0;
    this.nextRetryAtMs = undefined;
    this.lastError = undefined;
    if (this.runtimeStatus === 'offline' || this.runtimeStatus === 'auth_error' || this.runtimeStatus === 'error') {
      this.runtimeStatus = 'idle';
    }
  }

  /**
   * Starts non-blocking background sync after a short startup delay.
   * Never throws; silently no-ops when sync is unconfigured or `autoSync === false`.
   */
  startAutoSync(options: { readonly immediate?: boolean } = {}): void {
    if (this.closed) return;
    const config = this.getConfig();
    if (!config || config.autoSync === false) return;
    if (!this.hasDeviceTokenSync(config)) return;

    if (options.immediate) {
      void this.runAutoSyncNow('startup');
      return;
    }
    this.scheduleAutoSync('startup', { delayMs: this.autoSyncStartupDelayMs });
  }

  /**
   * Schedules a debounced, non-blocking background sync (e.g. after task completion,
   * pause, handoff, or wrapup). Never throws and respects offline exponential backoff.
   */
  scheduleAutoSync(
    reason: string,
    options: { readonly immediate?: boolean; readonly delayMs?: number } = {},
  ): void {
    if (this.closed) return;
    const config = this.getConfig();
    if (!config || config.autoSync === false) return;
    if (!this.hasDeviceTokenSync(config)) return;

    // Do not spam an invalid token until user re-bootstraps or runs manual sync.
    if (this.runtimeStatus === 'auth_error' && !options.immediate) {
      return;
    }

    // If currently in an offline backoff window, let the scheduled retry timer handle it
    // unless caller explicitly asked for an immediate attempt.
    if (
      !options.immediate &&
      this.nextRetryAtMs !== undefined &&
      Date.now() < this.nextRetryAtMs
    ) {
      this.pendingResyncReason = reason;
      return;
    }

    if (this.inFlightPromise) {
      this.pendingResyncReason = reason;
      return;
    }

    if (options.immediate) {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = undefined;
      }
      void this.runAutoSyncNow(reason);
      return;
    }

    const delayMs = Math.max(0, options.delayMs ?? this.autoSyncDebounceMs);
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.runAutoSyncNow(reason);
    }, delayMs);
    this.debounceTimer.unref?.();
  }

  /**
   * Runs one guarded, single-flight pull-then-push sync cycle.
   * Always resolves with `SyncRuntimeState` and NEVER throws, guaranteeing remote
   * unavailability can never break or block local orc operations.
   */
  async runAutoSyncNow(reason = 'auto'): Promise<SyncRuntimeState> {
    if (this.closed) {
      return this.getRuntimeState();
    }
    const config = this.getConfig();
    if (!config || config.autoSync === false) {
      this.runtimeStatus = 'disabled';
      return this.getRuntimeState();
    }
    if (this.inFlightPromise) {
      this.pendingResyncReason = reason;
      return this.inFlightPromise;
    }

    const runPromise = (async (): Promise<SyncRuntimeState> => {
      this.runtimeStatus = 'syncing';
      this.lastAttemptAt = nowIso();
      this.lastReason = reason;
      this.nextRetryAtMs = undefined;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
      }

      const controller = new AbortController();
      this.inFlightAbort = controller;

      try {
        const reqOpts: SyncRequestOptions = {
          timeoutMs: this.autoSyncTimeoutMs,
          signal: controller.signal,
        };
        await this.pull({ requestOptions: reqOpts });
        if (!this.closed && !controller.signal.aborted) {
          await this.push({ requestOptions: reqOpts });
        }
        this.consecutiveFailures = 0;
        this.lastSuccessAt = nowIso();
        this.lastError = undefined;
        this.nextRetryAtMs = undefined;
        this.runtimeStatus = 'idle';
      } catch (err) {
        if (this.closed || controller.signal.aborted) {
          this.runtimeStatus = 'idle';
        } else {
          this.handleBackgroundSyncError(err);
        }
      } finally {
        if (this.inFlightAbort === controller) {
          this.inFlightAbort = undefined;
        }
        this.inFlightPromise = undefined;
      }

      const followUpReason = this.pendingResyncReason;
      this.pendingResyncReason = undefined;
      if (
        followUpReason &&
        !this.closed &&
        this.runtimeStatus === 'idle'
      ) {
        this.scheduleAutoSync(followUpReason, { delayMs: Math.min(250, this.autoSyncDebounceMs) });
      }

      return this.getRuntimeState();
    })();

    this.inFlightPromise = runPromise;
    return runPromise;
  }

  private handleBackgroundSyncError(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.lastError = message;
    this.consecutiveFailures += 1;

    const isAuthError =
      err instanceof SyncHttpClientError && (err.status === 401 || err.status === 403);
    const isNetworkOrServerError =
      err instanceof SyncHttpClientError && (err.status === 0 || err.status >= 500 || err.status === 429);

    if (isAuthError) {
      this.runtimeStatus = 'auth_error';
      this.nextRetryAtMs = undefined;
      if (this.consecutiveFailures === 1) {
        this.onRuntimeWarning?.(`Background sync authentication failed: ${message}`);
      }
      return;
    }

    this.runtimeStatus = isNetworkOrServerError ? 'offline' : 'error';
    if (this.consecutiveFailures === 1) {
      this.onRuntimeWarning?.(`Background sync deferred (${this.runtimeStatus}): ${message}`);
    }

    const exponent = Math.min(6, Math.max(0, this.consecutiveFailures - 1));
    const baseDelay = Math.min(
      this.autoSyncMaxBackoffMs,
      this.autoSyncInitialBackoffMs * 2 ** exponent,
    );
    const jitter = Math.round(baseDelay * (0.85 + Math.random() * 0.3));
    const delayMs = Math.max(50, Math.min(this.autoSyncMaxBackoffMs, jitter));
    this.nextRetryAtMs = Date.now() + delayMs;

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.nextRetryAtMs = undefined;
      if (!this.closed) {
        void this.runAutoSyncNow('backoff_retry');
      }
    }, delayMs);
    this.retryTimer.unref?.();
  }

  close(): void {
    this.closed = true;
    this.pendingResyncReason = undefined;
    this.clearTimers();
    this.inFlightAbort?.abort(new Error('SyncService closed'));
    this.inFlightAbort = undefined;
  }

  private requireConfig(): SyncClientConfig {
    const cfg = this.getConfig();
    if (!cfg) {
      throw new Error(
        "Sync is not configured on this machine. Run 'orc sync bootstrap --server <url> --token <bootstrap-token>' first.",
      );
    }
    return cfg;
  }

  private async resolveDeviceToken(config: SyncClientConfig): Promise<string> {
    const ref = config.tokenSecretRef;
    let token: string | undefined;
    if (isExternalSecretRef(ref)) {
      token = await this.secrets.resolveSecretAsync(ref);
    } else {
      token = this.secrets.get(ref);
    }
    const trimmed = token?.trim();
    if (!trimmed) {
      throw new Error(
        `Sync device token not found in SecretStore for reference '${ref}'. Re-run 'orc sync bootstrap' to register this device.`,
      );
    }
    return trimmed;
  }

  private hasDeviceTokenSync(config: SyncClientConfig): boolean {
    try {
      const val = this.secrets.get(config.tokenSecretRef);
      return typeof val === 'string' && val.trim().length > 0;
    } catch {
      return false;
    }
  }

  private getConflictsBackupDir(): string {
    return path.join(resolveOrcHome(this.orcHome), 'sync-conflicts');
  }

  private writeLwwConflictBackup(input: {
    readonly deviceId: string;
    readonly entityType: SyncEntityType;
    readonly entityId: string;
    readonly domainSlug?: string;
    readonly baseVersion: number;
    readonly remoteVersion: number;
    readonly remoteOp: SyncOp;
    readonly reason: SyncConflictReason;
    readonly localPayload: SyncEntityPayload | null;
    readonly remotePayload: SyncEntityPayload | null;
  }): SyncLwwBackupRecord {
    const dir = this.getConflictsBackupDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
    const nonce = crypto.randomBytes(3).toString('hex');
    const filename = `${stamp}-${input.entityType}-${sanitizeFilenameSegment(input.entityId)}-${nonce}.json`;
    const backupPath = path.join(dir, filename);
    const body = {
      backedUpAt: nowIso(),
      deviceId: input.deviceId,
      strategy: 'lww' as const,
      entityType: input.entityType,
      entityId: input.entityId,
      ...(input.domainSlug !== undefined ? { domainSlug: input.domainSlug } : {}),
      baseVersion: input.baseVersion,
      remoteVersion: input.remoteVersion,
      remoteOp: input.remoteOp,
      reason: input.reason,
      localPayload: input.localPayload,
      remotePayload: input.remotePayload,
    };
    fs.writeFileSync(backupPath, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    return {
      entityType: input.entityType,
      entityId: input.entityId,
      ...(input.domainSlug !== undefined ? { domainSlug: input.domainSlug } : {}),
      backupPath,
      remoteVersion: input.remoteVersion,
    };
  }

  private getLocalEntitySnapshot(
    entityType: SyncEntityType,
    entityId: string,
    config?: SyncClientConfig,
  ): LocalEntitySnapshot | undefined {
    if (entityType === 'domain') {
      const domain = this.store.getDomainBySlug(entityId.trim().toLowerCase());
      if (!domain) return undefined;
      const payload = sanitizeDomainForSync(domain) as unknown as SyncEntityPayload;
      return {
        entityType: 'domain',
        entityId: domain.slug,
        domainSlug: domain.slug,
        payload,
        hash: hashPayload(payload),
      };
    }

    if (entityType === 'provider') {
      const provider = this.store.getProvider(entityId);
      if (!provider) return undefined;
      const payload = sanitizeProviderForSync(provider) as unknown as SyncEntityPayload;
      return {
        entityType: 'provider',
        entityId: provider.id,
        payload,
        hash: hashPayload(payload),
      };
    }

    if (entityType === 'work_session') {
      const effectiveCfg = config ?? this.getConfig();
      const rawSnap = this.store.exportWorkSessionSyncSnapshot(entityId, {
        ...(effectiveCfg?.deviceId ? { originDeviceId: effectiveCfg.deviceId } : {}),
        ...(effectiveCfg?.deviceName ? { originDeviceName: effectiveCfg.deviceName } : {}),
      });
      if (!rawSnap) return undefined;
      const sanitized = sanitizeWorkSessionForSync(rawSnap);
      const payload = sanitized.payload as unknown as SyncEntityPayload;
      return {
        entityType: 'work_session',
        entityId: rawSnap.workSession.id,
        domainSlug: rawSnap.domainSlug,
        payload,
        hash: hashPayload(payload),
      };
    }

    if (!isSyncableSettingKey(entityId)) return undefined;
    const raw = this.store.getSetting<unknown>(entityId);
    if (raw === undefined) return undefined;
    const payload = sanitizeSettingForSync(entityId, raw) as unknown as SyncEntityPayload;
    return {
      entityType: 'setting',
      entityId,
      payload,
      hash: hashPayload(payload),
    };
  }

  private collectLocalSyncableEntities(config: SyncClientConfig): Map<string, LocalEntitySnapshot> {
    const map = new Map<string, LocalEntitySnapshot>();
    const domainSlugById = new Map<string, string>();

    for (const domain of this.store.listDomains()) {
      domainSlugById.set(domain.id, domain.slug);
      if (!isDomainIncludedInSyncScope(domain.slug, config)) continue;
      const payload = sanitizeDomainForSync(domain) as unknown as SyncEntityPayload;
      map.set(`domain:${domain.slug}`, {
        entityType: 'domain',
        entityId: domain.slug,
        domainSlug: domain.slug,
        payload,
        hash: hashPayload(payload),
      });
    }

    for (const provider of this.store.listProviders()) {
      const payload = sanitizeProviderForSync(provider) as unknown as SyncEntityPayload;
      map.set(`provider:${provider.id}`, {
        entityType: 'provider',
        entityId: provider.id,
        payload,
        hash: hashPayload(payload),
      });
    }

    for (const key of SYNCABLE_SETTING_KEYS) {
      const raw = this.store.getSetting<unknown>(key);
      if (raw === undefined) continue;
      const sanitized = sanitizeSettingForSync(key, raw);
      if (!sanitized) continue;
      const payload = sanitized as unknown as SyncEntityPayload;
      map.set(`setting:${key}`, {
        entityType: 'setting',
        entityId: key,
        payload,
        hash: hashPayload(payload),
      });
    }

    if (config.syncTasks !== false) {
      for (const ws of this.store.listWorkSessions(undefined, { archived: 'all' })) {
        const domainSlug = domainSlugById.get(ws.domainId);
        if (!domainSlug || !isDomainIncludedInSyncScope(domainSlug, config)) continue;
        const rawSnap = this.store.exportWorkSessionSyncSnapshot(ws.id, {
          originDeviceId: config.deviceId,
          originDeviceName: config.deviceName,
        });
        if (!rawSnap) continue;
        const sanitized = sanitizeWorkSessionForSync(rawSnap);
        const payload = sanitized.payload as unknown as SyncEntityPayload;
        map.set(`work_session:${ws.id}`, {
          entityType: 'work_session',
          entityId: ws.id,
          domainSlug,
          payload,
          hash: hashPayload(payload),
        });
      }
    }

    return map;
  }

  private computePendingLocalChanges(config: SyncClientConfig): {
    readonly changes: SyncPushChange[];
    readonly localPayloadsByKey: Map<string, SyncEntityPayload | null>;
    readonly localHashesByKey: Map<string, string>;
  } {
    const localMap = this.collectLocalSyncableEntities(config);
    const trackedRows = this.store.listSyncEntityVersions();
    const trackedByKey = new Map(trackedRows.map((row) => [`${row.entityType}:${row.entityId}`, row]));
    const unresolvedConflicts = new Set(
      this.store.listSyncConflicts().map((c) => `${c.entityType}:${c.entityId}`),
    );

    const changes: SyncPushChange[] = [];
    const localPayloadsByKey = new Map<string, SyncEntityPayload | null>();
    const localHashesByKey = new Map<string, string>();

    // Upserts: new or locally modified entities
    for (const [key, snap] of localMap) {
      if (unresolvedConflicts.has(key)) continue;
      const tracked = trackedByKey.get(key);
      if (!tracked || tracked.lastSyncedHash !== snap.hash) {
        changes.push({
          entityType: snap.entityType,
          entityId: snap.entityId,
          ...(snap.domainSlug !== undefined ? { domainSlug: snap.domainSlug } : {}),
          baseVersion: tracked?.version ?? 0,
          op: 'upsert',
          payload: snap.payload,
        });
        localPayloadsByKey.set(key, snap.payload);
        localHashesByKey.set(key, snap.hash);
      }
    }

    // Deletes: tracked entities removed locally
    for (const tracked of trackedRows) {
      const key = `${tracked.entityType}:${tracked.entityId}`;
      if (unresolvedConflicts.has(key)) continue;
      if (localMap.has(key)) continue;
      if (tracked.lastSyncedHash === DELETED_ENTITY_HASH) continue;
      if (
        tracked.entityType === 'domain' &&
        !isDomainIncludedInSyncScope(tracked.entityId, config)
      ) {
        continue;
      }
      if (tracked.entityType === 'work_session') {
        if (config.syncTasks === false) {
          continue;
        }
        if (
          tracked.domainSlug &&
          !isDomainIncludedInSyncScope(tracked.domainSlug, config)
        ) {
          continue;
        }
      }
      if (tracked.entityType === 'setting' && !isSyncableSettingKey(tracked.entityId)) {
        continue;
      }
      changes.push({
        entityType: tracked.entityType,
        entityId: tracked.entityId,
        ...(tracked.domainSlug !== undefined ? { domainSlug: tracked.domainSlug } : {}),
        baseVersion: tracked.version,
        op: 'delete',
        payload: null,
      });
      localPayloadsByKey.set(key, null);
      localHashesByKey.set(key, DELETED_ENTITY_HASH);
    }

    return { changes, localPayloadsByKey, localHashesByKey };
  }

  private applyRemoteEntity(
    entityType: SyncEntityType,
    entityId: string,
    op: SyncOp,
    payload: SyncEntityPayload | null | undefined,
    warnings: string[],
  ): { readonly applied: boolean; readonly syncedHash: string } {
    if (entityType === 'domain') {
      const slug = entityId.trim().toLowerCase();
      if (op === 'delete') {
        const existing = this.store.getDomainBySlug(slug);
        if (!existing) {
          return { applied: true, syncedHash: DELETED_ENTITY_HASH };
        }
        const counts = this.store.getDomainLinkedCounts(existing.id);
        if (existing.isActive || this.store.listDomains().length <= 1) {
          warnings.push(
            `Skipped remote delete of domain '${slug}' because it is active or the last remaining domain on this machine.`,
          );
          return { applied: false, syncedHash: DELETED_ENTITY_HASH };
        }
        if (counts.workSessions > 0 || counts.sessions > 0) {
          warnings.push(
            `Skipped remote delete of domain '${slug}' because this machine has ${counts.workSessions} local work session(s) and ${counts.sessions} session(s).`,
          );
          return { applied: false, syncedHash: DELETED_ENTITY_HASH };
        }
        this.store.deleteDomain(slug);
        return { applied: true, syncedHash: DELETED_ENTITY_HASH };
      }

      if (!isPlainObject(payload)) {
        warnings.push(`Ignored malformed remote domain payload for '${slug}'.`);
        return { applied: false, syncedHash: '' };
      }

      const name =
        typeof payload['name'] === 'string' && payload['name'].trim().length > 0
          ? payload['name'].trim()
          : slug;
      const description =
        typeof payload['description'] === 'string' ? payload['description'] : '';
      const systemPrompt =
        typeof payload['systemPrompt'] === 'string' && payload['systemPrompt'].length > 0
          ? payload['systemPrompt']
          : undefined;
      const defaultBinding = isPlainObject(payload['defaultBinding'])
        ? (payload['defaultBinding'] as unknown as AgentBinding)
        : undefined;
      const allowedProviders = toStringArray(payload['allowedProviders']);
      const envPassthrough = toStringArray(payload['envPassthrough']);
      const policy = normalizeStoredDomainPolicy(payload['policy']);

      const existing = this.store.getDomainBySlug(slug);
      let saved;
      if (existing) {
        // Deliberately omit `defaultCwd` so machine-local override & `isActive` stay intact.
        saved = this.store.updateDomain(slug, {
          name,
          description,
          systemPrompt: systemPrompt ?? null,
          defaultBinding: defaultBinding ?? null,
          allowedProviders: allowedProviders ?? null,
          envPassthrough: envPassthrough ?? null,
          policy: policy ?? null,
        });
      } else {
        saved = this.store.createDomain({
          slug,
          name,
          description,
          ...(systemPrompt !== undefined ? { systemPrompt } : {}),
          ...(defaultBinding !== undefined ? { defaultBinding } : {}),
          ...(allowedProviders !== undefined ? { allowedProviders } : {}),
          ...(envPassthrough !== undefined ? { envPassthrough } : {}),
          ...(policy !== undefined ? { policy } : {}),
        });
      }

      return {
        applied: true,
        syncedHash: hashPayload(sanitizeDomainForSync(saved)),
      };
    }

    if (entityType === 'provider') {
      if (op === 'delete') {
        this.store.deleteProvider(entityId);
        return { applied: true, syncedHash: DELETED_ENTITY_HASH };
      }
      if (!isPlainObject(payload)) {
        warnings.push(`Ignored malformed remote provider payload for '${entityId}'.`);
        return { applied: false, syncedHash: '' };
      }
      const name =
        typeof payload['name'] === 'string' && payload['name'].trim().length > 0
          ? payload['name'].trim()
          : entityId;
      const baseUrl = typeof payload['baseUrl'] === 'string' ? payload['baseUrl'].trim() : '';
      const defaultModel =
        typeof payload['defaultModel'] === 'string' ? payload['defaultModel'].trim() : '';
      const apiKeyEnv =
        typeof payload['apiKeyEnv'] === 'string' && payload['apiKeyEnv'].trim().length > 0
          ? payload['apiKeyEnv'].trim()
          : undefined;
      const secretRef =
        typeof payload['secretRef'] === 'string' && payload['secretRef'].trim().length > 0
          ? payload['secretRef'].trim()
          : undefined;
      const models = toStringArray(payload['models']) ?? (defaultModel ? [defaultModel] : []);
      const enabled = payload['enabled'] !== false;

      const saved = this.store.upsertProvider({
        id: entityId,
        name,
        kind: asProviderKind(payload['kind']),
        baseUrl,
        ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
        ...(secretRef !== undefined ? { secretRef } : {}),
        defaultModel,
        models,
        enabled,
      });

      return {
        applied: true,
        syncedHash: hashPayload(sanitizeProviderForSync(saved)),
      };
    }

    if (entityType === 'work_session') {
      if (op === 'delete') {
        const existing = this.store.getWorkSessionById(entityId);
        if (!existing) {
          return { applied: true, syncedHash: DELETED_ENTITY_HASH };
        }
        const lease = this.store.getWorkSessionLease(entityId);
        if (lease?.active) {
          warnings.push(
            `Skipped remote delete of work session '${existing.code}' (${entityId}) because it has an active local execution lease.`,
          );
          return { applied: false, syncedHash: '' };
        }
        this.store.deleteWorkSession(entityId);
        return { applied: true, syncedHash: DELETED_ENTITY_HASH };
      }

      if (!isPlainObject(payload)) {
        warnings.push(`Ignored malformed remote work_session payload for '${entityId}'.`);
        return { applied: false, syncedHash: '' };
      }
      const domainSlug =
        typeof payload['domainSlug'] === 'string' && payload['domainSlug'].trim().length > 0
          ? payload['domainSlug'].trim().toLowerCase()
          : '';
      if (!domainSlug) {
        warnings.push(`Ignored remote work_session '${entityId}' with missing domainSlug.`);
        return { applied: false, syncedHash: '' };
      }

      const normalizedPayload: SyncWorkSessionPayload = {
        schemaVersion: 1,
        id: entityId,
        code:
          typeof payload['code'] === 'string' && payload['code'].trim().length > 0
            ? payload['code'].trim()
            : 'S-1',
        domainSlug,
        ...(typeof payload['originDeviceId'] === 'string' && payload['originDeviceId'].trim()
          ? { originDeviceId: payload['originDeviceId'].trim() }
          : {}),
        ...(typeof payload['originDeviceName'] === 'string' && payload['originDeviceName'].trim()
          ? { originDeviceName: payload['originDeviceName'].trim() }
          : {}),
        title: typeof payload['title'] === 'string' ? payload['title'] : entityId,
        goal: typeof payload['goal'] === 'string' ? payload['goal'] : '',
        status: (typeof payload['status'] === 'string' ? payload['status'] : 'paused') as SyncWorkSessionPayload['status'],
        policy: (isPlainObject(payload['policy']) ? payload['policy'] : {}) as unknown as SyncWorkSessionPayload['policy'],
        ...(Array.isArray(payload['workflowSteps'])
          ? { workflowSteps: payload['workflowSteps'] as NonNullable<SyncWorkSessionPayload['workflowSteps']> }
          : {}),
        ...(typeof payload['permissionMode'] === 'string'
          ? { permissionMode: payload['permissionMode'] as NonNullable<SyncWorkSessionPayload['permissionMode']> }
          : {}),
        autoCreated: Boolean(payload['autoCreated']),
        ...(typeof payload['routeReason'] === 'string' ? { routeReason: payload['routeReason'] } : {}),
        ...(typeof payload['verificationSummary'] === 'string'
          ? { verificationSummary: payload['verificationSummary'] }
          : {}),
        activePlanVersion:
          typeof payload['activePlanVersion'] === 'number' &&
          Number.isInteger(payload['activePlanVersion'])
            ? payload['activePlanVersion']
            : null,
        ...(typeof payload['archivedAt'] === 'string' && payload['archivedAt'].trim()
          ? { archivedAt: payload['archivedAt'].trim() }
          : {}),
        ...(typeof payload['orcVersion'] === 'string' && payload['orcVersion'].trim()
          ? { orcVersion: payload['orcVersion'].trim() }
          : {}),
        ...(typeof payload['orcCommit'] === 'string' && payload['orcCommit'].trim()
          ? { orcCommit: payload['orcCommit'].trim() }
          : {}),
        ...(typeof payload['lastOrcVersion'] === 'string' && payload['lastOrcVersion'].trim()
          ? { lastOrcVersion: payload['lastOrcVersion'].trim() }
          : {}),
        ...(typeof payload['lastOrcCommit'] === 'string' && payload['lastOrcCommit'].trim()
          ? { lastOrcCommit: payload['lastOrcCommit'].trim() }
          : {}),
        createdAt:
          typeof payload['createdAt'] === 'string' && payload['createdAt'].trim()
            ? payload['createdAt'].trim()
            : nowIso(),
        updatedAt:
          typeof payload['updatedAt'] === 'string' && payload['updatedAt'].trim()
            ? payload['updatedAt'].trim()
            : nowIso(),
        tasks: Array.isArray(payload['tasks'])
          ? (payload['tasks'] as SyncWorkSessionPayload['tasks'])
          : [],
        plans: Array.isArray(payload['plans'])
          ? (payload['plans'] as SyncWorkSessionPayload['plans'])
          : [],
        checkpoints: Array.isArray(payload['checkpoints'])
          ? (payload['checkpoints'] as SyncWorkSessionPayload['checkpoints'])
          : [],
        handoffs: Array.isArray(payload['handoffs'])
          ? (payload['handoffs'] as SyncWorkSessionPayload['handoffs'])
          : [],
        wrapup: isPlainObject(payload['wrapup'])
          ? (payload['wrapup'] as unknown as SyncWorkSessionPayload['wrapup'])
          : null,
      };

      const applied = this.store.applySyncedWorkSessionSnapshot(normalizedPayload);
      if (applied.codeDisambiguated) {
        warnings.push(
          `Disambiguated remote work session '${normalizedPayload.code}' (${entityId}) to local code '${applied.workSession.code}'.`,
        );
      }
      const config = this.getConfig();
      const postSnap = this.getLocalEntitySnapshot('work_session', entityId, config);
      return {
        applied: true,
        syncedHash: postSnap?.hash ?? hashPayload(normalizedPayload),
      };
    }

    // setting
    if (!isSyncableSettingKey(entityId)) {
      warnings.push(`Ignored remote setting '${entityId}' outside SYNCABLE_SETTING_KEYS.`);
      return { applied: false, syncedHash: '' };
    }
    if (op === 'delete') {
      this.store.deleteSetting(entityId);
      return { applied: true, syncedHash: DELETED_ENTITY_HASH };
    }
    if (!isPlainObject(payload)) {
      warnings.push(`Ignored malformed remote setting payload for '${entityId}'.`);
      return { applied: false, syncedHash: '' };
    }

    const remoteValue = 'value' in payload ? payload['value'] : payload;
    let nextValue: unknown = remoteValue;

    if (entityId === PROMPT_OVERRIDES_SETTING_KEY) {
      const normalized = normalizePromptOverrideMap(remoteValue);
      if (!normalized) {
        this.store.setPromptOverrides(null);
        return { applied: true, syncedHash: DELETED_ENTITY_HASH };
      }
      const saved = this.store.setPromptOverrides(normalized);
      const sanitized = sanitizeSettingForSync(entityId, saved);
      return {
        applied: true,
        syncedHash: sanitized
          ? hashPayload(sanitized)
          : hashPayload({ key: entityId, value: saved }),
      };
    }

    if (entityId === 'ui_preferences' && isPlainObject(remoteValue)) {
      const existingLocal = this.store.getSetting<unknown>('ui_preferences');
      const merged: Record<string, unknown> = isPlainObject(existingLocal)
        ? { ...existingLocal }
        : {};
      for (const [k, v] of Object.entries(remoteValue)) {
        if (LOCAL_ONLY_UI_KEY_SET.has(k)) continue;
        merged[k] = v;
      }
      nextValue = merged;
    }

    this.store.setSetting(entityId, nextValue);
    const sanitized = sanitizeSettingForSync(entityId, nextValue);
    return {
      applied: true,
      syncedHash: sanitized ? hashPayload(sanitized) : hashPayload({ key: entityId, value: nextValue }),
    };
  }

  /**
   * Registers this machine with the sync server, persists the device token ONLY in
   * `SecretStore` (via `tokenSecretRef`), saves `sync_config`, runs the initial pull,
   * and returns missing machine-local `defaultCwd` and provider credential checks.
   */
  async bootstrap(options: SyncBootstrapOptions): Promise<SyncBootstrapResult> {
    const serverUrl = normalizeSyncServerUrl(options.serverUrl);
    const bootstrapToken = options.bootstrapToken.trim();
    if (!bootstrapToken) {
      throw new Error('Bootstrap token is required.');
    }
    const deviceName = (options.deviceName?.trim() || os.hostname() || 'orc-device').slice(0, 128);
    const tokenSecretRef = options.tokenSecretRef?.trim() || DEFAULT_SYNC_TOKEN_SECRET_REF;
    const conflictStrategy = options.conflictStrategy
      ? parseSyncConflictStrategyStrict(options.conflictStrategy)
      : 'lww';
    const excludeDomains = normalizeSyncDomainScopeList(options.excludeDomains ?? []);
    const includeDomains = options.includeDomains
      ? normalizeSyncDomainScopeList(options.includeDomains)
      : undefined;

    const registered = await this.client.registerDevice(serverUrl, {
      ...(options.deviceId?.trim() ? { deviceId: options.deviceId.trim() } : {}),
      deviceName,
      bootstrapToken,
    });

    // Store device Bearer token ONLY in SecretStore (never in orc.db).
    this.secrets.set(tokenSecretRef, registered.token);

    const savedConfig = this.saveConfig({
      serverUrl,
      deviceId: registered.deviceId,
      deviceName: registered.deviceName,
      tokenSecretRef,
      conflictStrategy,
      excludeDomains,
      ...(includeDomains && includeDomains.length > 0 ? { includeDomains } : {}),
      syncTasks: options.syncTasks ?? true,
      autoSync: options.autoSync ?? true,
      lastSeq: 0,
    });
    this.resetFailureState();

    const pull = await this.pull({ initialBootstrap: true });
    const latestConfig = this.getConfig() ?? savedConfig;
    const readiness = this.checkLocalReadiness();

    return {
      config: latestConfig,
      deviceId: registered.deviceId,
      deviceName: registered.deviceName,
      tokenSecretRef,
      pull,
      missingDomainCwds: readiness.missingDomainCwds,
      missingProviderCredentials: readiness.missingProviderCredentials,
    };
  }

  /**
   * Cursor-based incremental pull from the sync server.
   */
  async pull(
    options: {
      readonly initialBootstrap?: boolean;
      readonly limit?: number;
      readonly requestOptions?: SyncRequestOptions;
    } = {},
  ): Promise<SyncPullResult> {
    const config = this.requireConfig();
    const token = await this.resolveDeviceToken(config);
    const fromSeq = config.lastSeq;
    let cursor = fromSeq;
    let serverLatestSeq = fromSeq;
    let applied = 0;
    let skipped = 0;
    const conflicts: SyncConflictRecord[] = [];
    const lwwBackups: SyncLwwBackupRecord[] = [];
    const warnings: string[] = [];

    const limit = options.limit ?? DEFAULT_SYNC_CHANGES_LIMIT;
    const pullBatchId = `sync_pull_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    let hasMore = true;

    while (hasMore) {
      const page = await this.client.getChanges(config.serverUrl, token, {
        since: cursor,
        ...(config.includeDomains && config.includeDomains.length > 0
          ? { domains: config.includeDomains }
          : {}),
        ...(config.excludeDomains.length > 0 ? { excludeDomains: config.excludeDomains } : {}),
        limit,
        ...(options.requestOptions?.timeoutMs !== undefined
          ? { timeoutMs: options.requestOptions.timeoutMs }
          : {}),
        ...(options.requestOptions?.signal !== undefined
          ? { signal: options.requestOptions.signal }
          : {}),
      });

      serverLatestSeq = Math.max(serverLatestSeq, page.latestSeq);

      // Apply domain/provider/setting changes before work_sessions within each page so domain FKs exist.
      const orderedChanges = [...page.changes].sort(
        (a, b) =>
          (ENTITY_PULL_PRIORITY[a.entityType] ?? 9) - (ENTITY_PULL_PRIORITY[b.entityType] ?? 9) ||
          a.seq - b.seq,
      );

      runWithConfigAuditContext(
        {
          source: 'sync',
          actor: config.deviceId,
          reason: options.initialBootstrap ? 'sync bootstrap pull' : 'sync pull',
          batchId: pullBatchId,
        },
        () => {
          for (const change of orderedChanges) {
            const outcome = this.processPulledChange(
              change,
              config,
              Boolean(options.initialBootstrap),
              conflicts,
              lwwBackups,
              warnings,
            );
            if (outcome === 'applied') {
              applied += 1;
            } else {
              skipped += 1;
            }
          }
        },
      );

      cursor = page.nextSeq;
      hasMore = page.hasMore && page.changes.length > 0;
    }

    const nextSeq = Math.max(fromSeq, cursor);
    this.saveConfig({
      ...config,
      lastSeq: nextSeq,
      lastSyncAt: nowIso(),
    });

    return {
      applied,
      skipped,
      conflicts,
      lwwBackups,
      warnings,
      fromSeq,
      lastSeq: nextSeq,
      serverLatestSeq,
    };
  }

  private processPulledChange(
    change: SyncChange,
    config: SyncClientConfig,
    initialBootstrap: boolean,
    conflicts: SyncConflictRecord[],
    lwwBackups: SyncLwwBackupRecord[],
    warnings: string[],
  ): 'applied' | 'skipped' {
    // Defense-in-depth client-side domain & feature scope checks.
    if (
      change.entityType === 'domain' &&
      !isDomainIncludedInSyncScope(change.domainSlug ?? change.entityId, config)
    ) {
      return 'skipped';
    }
    if (change.entityType === 'work_session') {
      if (config.syncTasks === false) {
        return 'skipped';
      }
      const changeDomain =
        change.domainSlug ??
        (isPlainObject(change.payload) && typeof change.payload['domainSlug'] === 'string'
          ? change.payload['domainSlug']
          : undefined);
      if (changeDomain && !isDomainIncludedInSyncScope(changeDomain, config)) {
        return 'skipped';
      }
    }
    if (change.entityType === 'setting' && !isSyncableSettingKey(change.entityId)) {
      return 'skipped';
    }

    const tracked = this.store.getSyncEntityVersion(change.entityType, change.entityId);
    if (tracked && tracked.version >= change.version) {
      return 'skipped';
    }

    const localSnap = this.getLocalEntitySnapshot(change.entityType, change.entityId, config);
    const remoteHash =
      change.op === 'delete'
        ? DELETED_ENTITY_HASH
        : hashPayload(change.payload ?? {});

    // Already identical locally — just advance tracked version.
    if (
      (change.op === 'delete' && !localSnap) ||
      (change.op === 'upsert' && localSnap && localSnap.hash === remoteHash)
    ) {
      this.store.upsertSyncEntityVersion({
        entityType: change.entityType,
        entityId: change.entityId,
        ...(change.domainSlug !== undefined ? { domainSlug: change.domainSlug } : {}),
        version: change.version,
        lastSyncedHash: remoteHash,
      });
      return 'skipped';
    }

    // Detect concurrent unpushed local modification vs incoming remote change.
    const isFromOtherDevice = change.deviceId !== config.deviceId;
    const isLocallyDirty =
      tracked !== undefined
        ? (localSnap?.hash ?? DELETED_ENTITY_HASH) !== (tracked.lastSyncedHash ?? '')
        : Boolean(localSnap && !initialBootstrap);

    if (isFromOtherDevice && isLocallyDirty) {
      const reason: SyncConflictReason =
        change.op === 'delete' ? 'deleted_remotely' : 'version_mismatch';
      const localPayload = localSnap?.payload ?? null;
      const remotePayload = change.op === 'delete' ? null : (change.payload ?? null);

      if (config.conflictStrategy === 'manual') {
        const rec = this.store.createSyncConflict({
          entityType: change.entityType,
          entityId: change.entityId,
          ...(change.domainSlug !== undefined ? { domainSlug: change.domainSlug } : {}),
          baseVersion: tracked?.version ?? 0,
          remoteVersion: change.version,
          remoteOp: change.op,
          localPayload,
          remotePayload,
          reason,
        });
        conflicts.push(rec);
        return 'skipped';
      }

      // LWW: back up overwritten local snapshot before applying remote state.
      const backup = this.writeLwwConflictBackup({
        deviceId: config.deviceId,
        entityType: change.entityType,
        entityId: change.entityId,
        ...(change.domainSlug !== undefined ? { domainSlug: change.domainSlug } : {}),
        baseVersion: tracked?.version ?? 0,
        remoteVersion: change.version,
        remoteOp: change.op,
        reason,
        localPayload,
        remotePayload,
      });
      lwwBackups.push(backup);
    }

    const res = this.applyRemoteEntity(
      change.entityType,
      change.entityId,
      change.op,
      change.payload,
      warnings,
    );
    if (!res.applied) {
      return 'skipped';
    }

    this.store.upsertSyncEntityVersion({
      entityType: change.entityType,
      entityId: change.entityId,
      ...(change.domainSlug !== undefined ? { domainSlug: change.domainSlug } : {}),
      version: change.version,
      lastSyncedHash: res.syncedHash,
    });
    return 'applied';
  }

  private partitionPushBatches(changes: readonly SyncPushChange[]): SyncPushChange[][] {
    const batches: SyncPushChange[][] = [];
    let current: SyncPushChange[] = [];
    let currentBytes = 0;

    for (const change of changes) {
      const changeBytes = Buffer.byteLength(JSON.stringify(change), 'utf8') + 2;
      if (
        current.length > 0 &&
        (current.length >= MAX_SYNC_PUSH_BATCH_SIZE ||
          currentBytes + changeBytes > MAX_SYNC_PUSH_BATCH_BYTES)
      ) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(change);
      currentBytes += changeBytes;
    }

    if (current.length > 0) {
      batches.push(current);
    }
    return batches;
  }

  /**
   * Pushes dirty Tier 1 + Tier 2 local changes to the sync server with optimistic locking
   * and automatic byte-budget batching.
   */
  async push(
    options: { readonly requestOptions?: SyncRequestOptions } = {},
  ): Promise<SyncPushResult> {
    const config = this.requireConfig();
    const token = await this.resolveDeviceToken(config);
    const { changes, localPayloadsByKey, localHashesByKey } =
      this.computePendingLocalChanges(config);

    if (changes.length === 0) {
      return {
        pushed: 0,
        accepted: [],
        conflicts: [],
        serverConflicts: [],
        lwwBackups: [],
        warnings: [],
        latestSeq: config.lastSeq,
      };
    }

    const batches = this.partitionPushBatches(changes);
    const allAccepted: SyncAcceptedChange[] = [];
    const allServerConflicts: SyncConflict[] = [];
    const recordedConflicts: SyncConflictRecord[] = [];
    const lwwBackups: SyncLwwBackupRecord[] = [];
    const warnings: string[] = [];
    let latestSeq = config.lastSeq;
    let pushedCount = 0;

    const pushBatchWithIsolation = async (
      batch: readonly SyncPushChange[],
    ): Promise<void> => {
      try {
        const response = await this.client.pushChanges(
          config.serverUrl,
          token,
          {
            deviceId: config.deviceId,
            changes: batch,
          },
          options.requestOptions,
        );
        pushedCount += batch.length;
        latestSeq = Math.max(latestSeq, response.latestSeq);
        allAccepted.push(...response.accepted);
        allServerConflicts.push(...response.conflicts);
      } catch (err) {
        // Isolate a single malformed/rejected item in a multi-item batch so healthy items still sync.
        if (err instanceof SyncHttpClientError && err.status === 400 && batch.length > 1) {
          for (const single of batch) {
            try {
              const singleRes = await this.client.pushChanges(
                config.serverUrl,
                token,
                {
                  deviceId: config.deviceId,
                  changes: [single],
                },
                options.requestOptions,
              );
              pushedCount += 1;
              latestSeq = Math.max(latestSeq, singleRes.latestSeq);
              allAccepted.push(...singleRes.accepted);
              allServerConflicts.push(...singleRes.conflicts);
            } catch (singleErr) {
              if (singleErr instanceof SyncHttpClientError && singleErr.status === 400) {
                warnings.push(
                  `Skipped rejected change '${single.entityType}:${single.entityId}': ${singleErr.message}`,
                );
                continue;
              }
              throw singleErr;
            }
          }
          return;
        }
        throw err;
      }
    };

    for (const batch of batches) {
      await pushBatchWithIsolation(batch);
    }

    for (const acc of allAccepted) {
      const key = `${acc.entityType}:${acc.entityId}`;
      const syncedHash =
        acc.op === 'delete'
          ? DELETED_ENTITY_HASH
          : (localHashesByKey.get(key) ?? '');
      this.store.upsertSyncEntityVersion({
        entityType: acc.entityType,
        entityId: acc.entityId,
        ...(acc.domainSlug !== undefined ? { domainSlug: acc.domainSlug } : {}),
        version: acc.version,
        lastSyncedHash: syncedHash,
      });
    }

    for (const conflict of allServerConflicts) {
      const key = `${conflict.entityType}:${conflict.entityId}`;
      const localPayload = localPayloadsByKey.get(key) ?? null;
      const remotePayload =
        conflict.remoteOp === 'delete' ? null : (conflict.remotePayload ?? null);

      if (config.conflictStrategy === 'manual') {
        const rec = this.store.createSyncConflict({
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          ...(conflict.domainSlug !== undefined ? { domainSlug: conflict.domainSlug } : {}),
          baseVersion: conflict.baseVersion,
          remoteVersion: conflict.remoteVersion,
          remoteOp: conflict.remoteOp,
          localPayload,
          remotePayload,
          reason: conflict.reason,
        });
        recordedConflicts.push(rec);
        continue;
      }

      // LWW: remote wins; back up overwritten local snapshot to <orcHome>/sync-conflicts/.
      const backup = this.writeLwwConflictBackup({
        deviceId: config.deviceId,
        entityType: conflict.entityType,
        entityId: conflict.entityId,
        ...(conflict.domainSlug !== undefined ? { domainSlug: conflict.domainSlug } : {}),
        baseVersion: conflict.baseVersion,
        remoteVersion: conflict.remoteVersion,
        remoteOp: conflict.remoteOp,
        reason: conflict.reason,
        localPayload,
        remotePayload,
      });
      lwwBackups.push(backup);

      const lwwBatchId = `sync_lww_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const appliedRes = runWithConfigAuditContext(
        {
          source: 'sync',
          actor: config.deviceId,
          reason: 'sync push lww conflict',
          batchId: lwwBatchId,
        },
        () =>
          this.applyRemoteEntity(
            conflict.entityType,
            conflict.entityId,
            conflict.remoteOp,
            remotePayload,
            warnings,
          ),
      );
      if (appliedRes.applied) {
        this.store.upsertSyncEntityVersion({
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          ...(conflict.domainSlug !== undefined ? { domainSlug: conflict.domainSlug } : {}),
          version: conflict.remoteVersion,
          lastSyncedHash: appliedRes.syncedHash,
        });
      }
    }

    // Advance lastSeq only when no conflicts occurred and all changes came cleanly from our push,
    // or keep lastSeq conservative so subsequent pull picks up unseen changes from other devices.
    const nextLastSeq =
      allServerConflicts.length === 0 &&
      allAccepted.length > 0 &&
      allAccepted[0]!.seq === config.lastSeq + 1 &&
      allAccepted[allAccepted.length - 1]!.seq === latestSeq
        ? latestSeq
        : config.lastSeq;

    this.saveConfig({
      ...config,
      lastSeq: nextLastSeq,
      lastSyncAt: nowIso(),
    });

    return {
      pushed: pushedCount,
      accepted: allAccepted,
      conflicts: recordedConflicts,
      serverConflicts: allServerConflicts,
      lwwBackups,
      warnings,
      latestSeq,
    };
  }

  /**
   * Performs a full pull-then-push synchronization cycle.
   */
  async sync(): Promise<SyncRunResult> {
    const pull = await this.pull();
    const push = await this.push();
    const config = this.requireConfig();
    this.resetFailureState();
    this.lastSuccessAt = nowIso();
    return { pull, push, config };
  }

  listConflicts(options: { readonly includeResolved?: boolean } = {}): SyncConflictRecord[] {
    return this.store.listSyncConflicts(options);
  }

  /**
   * Resolves a persisted manual conflict by choosing either `'local'` (re-pushing local state
   * at `baseVersion = conflict.remoteVersion`) or `'remote'` (applying remote state locally).
   */
  async resolveConflict(
    conflictId: string,
    resolution: SyncConflictResolution,
  ): Promise<SyncResolveConflictResult> {
    if (resolution !== 'local' && resolution !== 'remote') {
      throw new Error(`Invalid conflict resolution '${String(resolution)}'. Expected 'local' or 'remote'.`);
    }
    const conflict = this.store.getSyncConflict(conflictId);
    if (!conflict) {
      throw new Error(`Sync conflict '${conflictId}' not found.`);
    }
    if (conflict.resolvedAt) {
      throw new Error(
        `Sync conflict '${conflictId}' is already resolved (${conflict.resolution ?? 'unknown'}).`,
      );
    }

    const warnings: string[] = [];

    if (resolution === 'remote') {
      const syncConfig = this.getConfig();
      const applied = runWithConfigAuditContext(
        {
          source: 'sync',
          ...(syncConfig?.deviceId ? { actor: syncConfig.deviceId } : {}),
          reason: `sync resolve conflict ${conflictId}`,
          batchId: `sync_conflict_${conflictId}`,
        },
        () =>
          this.applyRemoteEntity(
            conflict.entityType,
            conflict.entityId,
            conflict.remoteOp,
            conflict.remotePayload,
            warnings,
          ),
      );
      if (!applied.applied) {
        throw new Error(
          warnings[0] ?? `Failed to apply remote state for conflict '${conflictId}'.`,
        );
      }
      this.store.upsertSyncEntityVersion({
        entityType: conflict.entityType,
        entityId: conflict.entityId,
        ...(conflict.domainSlug !== undefined ? { domainSlug: conflict.domainSlug } : {}),
        version: conflict.remoteVersion,
        lastSyncedHash: applied.syncedHash,
      });
      const resolved = this.store.markSyncConflictResolved(conflict.id, 'remote')!;
      return {
        conflict: resolved,
        resolution: 'remote',
        newVersion: conflict.remoteVersion,
      };
    }

    // resolution === 'local': push local state on top of `conflict.remoteVersion`
    const config = this.requireConfig();
    const token = await this.resolveDeviceToken(config);
    const localSnap = this.getLocalEntitySnapshot(conflict.entityType, conflict.entityId, config);
    const change: SyncPushChange = localSnap
      ? {
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          ...(conflict.domainSlug !== undefined ? { domainSlug: conflict.domainSlug } : {}),
          baseVersion: conflict.remoteVersion,
          op: 'upsert',
          payload: localSnap.payload,
        }
      : {
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          ...(conflict.domainSlug !== undefined ? { domainSlug: conflict.domainSlug } : {}),
          baseVersion: conflict.remoteVersion,
          op: 'delete',
          payload: null,
        };

    const res = await this.client.pushChanges(config.serverUrl, token, {
      deviceId: config.deviceId,
      changes: [change],
    });

    if (res.conflicts.length > 0) {
      const latest = res.conflicts[0]!;
      this.store.createSyncConflict({
        entityType: latest.entityType,
        entityId: latest.entityId,
        ...(latest.domainSlug !== undefined ? { domainSlug: latest.domainSlug } : {}),
        baseVersion: latest.baseVersion,
        remoteVersion: latest.remoteVersion,
        remoteOp: latest.remoteOp,
        localPayload: localSnap?.payload ?? null,
        remotePayload: latest.remoteOp === 'delete' ? null : (latest.remotePayload ?? null),
        reason: latest.reason,
      });
      throw new Error(
        `Remote entity '${conflict.entityType}:${conflict.entityId}' advanced again to v${latest.remoteVersion}. Inspect updated conflict and resolve again.`,
      );
    }

    const accepted = res.accepted[0];
    const newVersion = accepted?.version ?? conflict.remoteVersion + 1;
    this.store.upsertSyncEntityVersion({
      entityType: conflict.entityType,
      entityId: conflict.entityId,
      ...(conflict.domainSlug !== undefined ? { domainSlug: conflict.domainSlug } : {}),
      version: newVersion,
      lastSyncedHash: localSnap ? localSnap.hash : DELETED_ENTITY_HASH,
    });
    const resolved = this.store.markSyncConflictResolved(conflict.id, 'local')!;
    return {
      conflict: resolved,
      resolution: 'local',
      newVersion,
    };
  }

  /**
   * Checks local-only bindings required on this host after sync/bootstrap:
   * domains missing `defaultCwd` and enabled providers whose credentials are not
   * resolvable on this machine.
   */
  checkLocalReadiness(): {
    readonly missingDomainCwds: readonly SyncMissingDomainCwd[];
    readonly missingProviderCredentials: readonly SyncMissingProviderCredential[];
  } {
    const missingDomainCwds: SyncMissingDomainCwd[] = [];
    for (const domain of this.store.listDomains()) {
      if (!domain.defaultCwd || !domain.defaultCwd.trim()) {
        missingDomainCwds.push({ slug: domain.slug, name: domain.name });
      }
    }

    const missingProviderCredentials: SyncMissingProviderCredential[] = [];
    for (const provider of this.store.listProviders()) {
      if (!provider.enabled) continue;
      let resolved = false;
      if (provider.apiKeyEnv) {
        const envVal = this.env[provider.apiKeyEnv];
        if (typeof envVal === 'string' && envVal.trim().length > 0) {
          resolved = true;
        }
      }
      if (!resolved && provider.secretRef) {
        try {
          const secretVal = this.secrets.get(provider.secretRef);
          if (typeof secretVal === 'string' && secretVal.trim().length > 0) {
            resolved = true;
          }
        } catch {
          resolved = false;
        }
      }
      if (!resolved) {
        const reason = provider.apiKeyEnv
          ? `Environment variable '${provider.apiKeyEnv}' is not set`
          : provider.secretRef
            ? `Secret reference '${provider.secretRef}' is not configured locally`
            : 'No apiKeyEnv or secretRef configured';
        missingProviderCredentials.push({
          providerId: provider.id,
          providerName: provider.name,
          ...(provider.apiKeyEnv !== undefined ? { apiKeyEnv: provider.apiKeyEnv } : {}),
          ...(provider.secretRef !== undefined ? { secretRef: provider.secretRef } : {}),
          reason,
        });
      }
    }

    return { missingDomainCwds, missingProviderCredentials };
  }

  /**
   * Returns current local sync status and (optionally) probes `/api/v1/healthz` without
   * throwing if the server is offline (local-first).
   */
  async status(options: { readonly checkServer?: boolean } = {}): Promise<SyncStatusReport> {
    const config = this.getConfig();
    const readiness = this.checkLocalReadiness();
    const trackedRows = this.store.listSyncEntityVersions();
    const trackedEntities = trackedRows.length;
    const unresolvedConflicts = this.store.listSyncConflicts().length;
    const runtime = this.getRuntimeState();

    const buildCountsByType = (
      pendingChanges: readonly SyncPushChange[],
    ): Readonly<Record<SyncEntityType, SyncEntityTypeCounts>> => {
      const counts: Record<SyncEntityType, { tracked: number; pending: number }> = {
        domain: { tracked: 0, pending: 0 },
        provider: { tracked: 0, pending: 0 },
        setting: { tracked: 0, pending: 0 },
        work_session: { tracked: 0, pending: 0 },
      };
      for (const row of trackedRows) {
        if ((SYNC_ENTITY_TYPES as readonly string[]).includes(row.entityType)) {
          counts[row.entityType].tracked += 1;
        }
      }
      for (const ch of pendingChanges) {
        counts[ch.entityType].pending += 1;
      }
      return counts;
    };

    if (!config) {
      return {
        configured: false,
        tokenConfigured: false,
        trackedEntities,
        pendingLocalChanges: 0,
        countsByType: buildCountsByType([]),
        unresolvedConflicts,
        runtime,
        missingDomainCwds: readiness.missingDomainCwds,
        missingProviderCredentials: readiness.missingProviderCredentials,
      };
    }

    const tokenConfigured = this.hasDeviceTokenSync(config);
    const pendingChanges = this.computePendingLocalChanges(config).changes;
    const pendingLocalChanges = pendingChanges.length;
    const countsByType = buildCountsByType(pendingChanges);

    let serverReachable: boolean | undefined;
    let serverLatestSeq: number | undefined;
    let serverError: string | undefined;

    if (options.checkServer !== false) {
      try {
        const health = await this.client.healthz(config.serverUrl);
        serverReachable = health.status === 'ok';
        serverLatestSeq = health.latestSeq;
      } catch (err) {
        serverReachable = false;
        serverError = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      configured: true,
      config,
      tokenConfigured,
      ...(serverReachable !== undefined ? { serverReachable } : {}),
      ...(serverLatestSeq !== undefined ? { serverLatestSeq } : {}),
      ...(serverError !== undefined ? { serverError } : {}),
      trackedEntities,
      pendingLocalChanges,
      countsByType,
      unresolvedConflicts,
      runtime,
      missingDomainCwds: readiness.missingDomainCwds,
      missingProviderCredentials: readiness.missingProviderCredentials,
    };
  }
}

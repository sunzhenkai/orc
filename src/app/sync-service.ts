import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveOrcHome, type SecretStore } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { HttpSyncClient, type SyncTransport } from '../adapters/sync/http-sync-client.js';
import { isExternalSecretRef } from '../domain/credential-helper.js';
import { normalizeStoredDomainPolicy } from '../domain/domain-policy.js';
import {
  canonicalJsonStringify,
  DEFAULT_SYNC_CHANGES_LIMIT,
  DEFAULT_SYNC_TOKEN_SECRET_REF,
  isDomainIncludedInSyncScope,
  isSyncableSettingKey,
  LOCAL_ONLY_UI_PREFERENCE_KEYS,
  normalizeSyncClientConfig,
  normalizeSyncDomainScopeList,
  normalizeSyncServerUrl,
  parseSyncConflictStrategyStrict,
  sanitizeDomainForSync,
  sanitizeProviderForSync,
  sanitizeSettingForSync,
  SYNC_CONFIG_SETTING_KEY,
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
} from '../domain/sync.js';
import type { AgentBinding, ProviderKind } from '../domain/types.js';

const DELETED_ENTITY_HASH = '__DELETED__';
const LOCAL_ONLY_UI_KEY_SET: ReadonlySet<string> = new Set(LOCAL_ONLY_UI_PREFERENCE_KEYS);

export interface SyncServiceOptions {
  readonly orcHome?: string;
  readonly client?: SyncTransport;
  readonly env?: Readonly<Record<string, string | undefined>>;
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

export interface SyncStatusReport {
  readonly configured: boolean;
  readonly config?: SyncClientConfig;
  readonly tokenConfigured: boolean;
  readonly serverReachable?: boolean;
  readonly serverLatestSeq?: number;
  readonly serverError?: string;
  readonly trackedEntities: number;
  readonly pendingLocalChanges: number;
  readonly unresolvedConflicts: number;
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
 * Local-first Tier 1 configuration sync orchestrator (`domains`, `providers` references,
 * and allowlisted `settings`). Stores the per-device Bearer token ONLY in `SecretStore`
 * via `tokenSecretRef` and never writes plaintext secrets to `orc.db`.
 */
export class SyncService {
  private readonly orcHome?: string;
  private readonly client: SyncTransport;
  private readonly env: Readonly<Record<string, string | undefined>>;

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
      excludeDomains: nextExclude,
      ...(nextInclude && nextInclude.length > 0 ? { includeDomains: nextInclude } : {}),
    };
    if (patch.includeDomains === null || (nextInclude && nextInclude.length === 0)) {
      const { includeDomains: _removed, ...withoutInclude } = next;
      return this.saveConfig(withoutInclude);
    }
    return this.saveConfig(next);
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

    for (const domain of this.store.listDomains()) {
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
      lastSeq: 0,
    });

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
    options: { readonly initialBootstrap?: boolean; readonly limit?: number } = {},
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
    let hasMore = true;

    while (hasMore) {
      const page = await this.client.getChanges(config.serverUrl, token, {
        since: cursor,
        ...(config.includeDomains && config.includeDomains.length > 0
          ? { domains: config.includeDomains }
          : {}),
        ...(config.excludeDomains.length > 0 ? { excludeDomains: config.excludeDomains } : {}),
        limit,
      });

      serverLatestSeq = Math.max(serverLatestSeq, page.latestSeq);

      for (const change of page.changes) {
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
    // Defense-in-depth client-side domain scope check.
    if (
      change.entityType === 'domain' &&
      !isDomainIncludedInSyncScope(change.domainSlug ?? change.entityId, config)
    ) {
      return 'skipped';
    }
    if (change.entityType === 'setting' && !isSyncableSettingKey(change.entityId)) {
      return 'skipped';
    }

    const tracked = this.store.getSyncEntityVersion(change.entityType, change.entityId);
    if (tracked && tracked.version >= change.version) {
      return 'skipped';
    }

    const localSnap = this.getLocalEntitySnapshot(change.entityType, change.entityId);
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

  /**
   * Pushes dirty Tier 1 local changes to the sync server with optimistic locking.
   */
  async push(): Promise<SyncPushResult> {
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

    const response = await this.client.pushChanges(config.serverUrl, token, {
      deviceId: config.deviceId,
      changes,
    });

    const recordedConflicts: SyncConflictRecord[] = [];
    const lwwBackups: SyncLwwBackupRecord[] = [];
    const warnings: string[] = [];

    for (const acc of response.accepted) {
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

    for (const conflict of response.conflicts) {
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

      const appliedRes = this.applyRemoteEntity(
        conflict.entityType,
        conflict.entityId,
        conflict.remoteOp,
        remotePayload,
        warnings,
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
      response.conflicts.length === 0 &&
      response.accepted.length > 0 &&
      response.accepted[0]!.seq === config.lastSeq + 1 &&
      response.accepted[response.accepted.length - 1]!.seq === response.latestSeq
        ? response.latestSeq
        : config.lastSeq;

    this.saveConfig({
      ...config,
      lastSeq: nextLastSeq,
      lastSyncAt: nowIso(),
    });

    return {
      pushed: changes.length,
      accepted: response.accepted,
      conflicts: recordedConflicts,
      serverConflicts: response.conflicts,
      lwwBackups,
      warnings,
      latestSeq: response.latestSeq,
    };
  }

  /**
   * Performs a full pull-then-push synchronization cycle.
   */
  async sync(): Promise<SyncRunResult> {
    const pull = await this.pull();
    const push = await this.push();
    const config = this.requireConfig();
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
      const applied = this.applyRemoteEntity(
        conflict.entityType,
        conflict.entityId,
        conflict.remoteOp,
        conflict.remotePayload,
        warnings,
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
    const localSnap = this.getLocalEntitySnapshot(conflict.entityType, conflict.entityId);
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
    const trackedEntities = this.store.listSyncEntityVersions().length;
    const unresolvedConflicts = this.store.listSyncConflicts().length;

    if (!config) {
      return {
        configured: false,
        tokenConfigured: false,
        trackedEntities,
        pendingLocalChanges: 0,
        unresolvedConflicts,
        missingDomainCwds: readiness.missingDomainCwds,
        missingProviderCredentials: readiness.missingProviderCredentials,
      };
    }

    const tokenConfigured = this.hasDeviceTokenSync(config);
    const pendingLocalChanges = this.computePendingLocalChanges(config).changes.length;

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
      unresolvedConflicts,
      missingDomainCwds: readiness.missingDomainCwds,
      missingProviderCredentials: readiness.missingProviderCredentials,
    };
  }
}

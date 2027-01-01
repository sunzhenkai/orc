import { AsyncLocalStorage } from 'node:async_hooks';
import { redactSyncSecretsInString, SYNC_REDACTED_PLACEHOLDER } from './sync.js';

export const CONFIG_AUDIT_ENTITY_TYPES = [
  'domain',
  'local_domain_override',
  'provider',
  'setting',
] as const;
export type ConfigAuditEntityType = (typeof CONFIG_AUDIT_ENTITY_TYPES)[number];

export const CONFIG_AUDIT_ACTIONS = ['create', 'update', 'delete', 'rollback'] as const;
export type ConfigAuditAction = (typeof CONFIG_AUDIT_ACTIONS)[number];

export const CONFIG_AUDIT_SOURCES = [
  'cli',
  'repl',
  'tui',
  'mcp',
  'sync',
  'rollback',
  'system',
] as const;
export type ConfigAuditSource = (typeof CONFIG_AUDIT_SOURCES)[number];

export const CONFIG_AUDIT_REDACTED_VALUE = '[REDACTED]' as const;

export const CONFIG_AUDIT_IGNORED_SETTING_KEYS = [
  'main_user_message_summaries',
  'provider_model_meta',
] as const;

const IGNORED_SETTING_KEY_SET: ReadonlySet<string> = new Set(CONFIG_AUDIT_IGNORED_SETTING_KEYS);

export interface ConfigAuditContext {
  readonly source?: ConfigAuditSource;
  readonly actor?: string;
  readonly reason?: string;
  readonly batchId?: string;
  readonly rollbackOfId?: string;
  readonly suppress?: boolean;
}

export interface ConfigAuditEntry {
  readonly id: string;
  readonly seq: number;
  readonly createdAt: string;
  readonly entityType: ConfigAuditEntityType;
  readonly entityKey: string;
  readonly action: ConfigAuditAction;
  readonly beforeJson: string | null;
  readonly afterJson: string | null;
  readonly source: ConfigAuditSource;
  readonly actor?: string;
  readonly reason?: string;
  readonly batchId?: string;
  readonly rollbackOfId?: string;
  readonly summary?: string;
}

export interface ConfigAuditFilter {
  readonly entityType?: ConfigAuditEntityType;
  readonly entityKey?: string;
  readonly action?: ConfigAuditAction;
  readonly source?: ConfigAuditSource;
  readonly batchId?: string;
  readonly since?: string;
  readonly until?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ConfigAuditFieldChange {
  readonly path: string;
  readonly kind: 'added' | 'removed' | 'changed';
  readonly before?: unknown;
  readonly after?: unknown;
}

export interface ConfigAuditDiff {
  readonly entry: ConfigAuditEntry;
  readonly before: unknown;
  readonly after: unknown;
  readonly changes: readonly ConfigAuditFieldChange[];
}

export interface ConfigAuditRollbackOptions {
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly reason?: string;
  readonly actor?: string;
}

export interface ConfigAuditRollbackItem {
  readonly targetAuditId: string;
  readonly entityType: ConfigAuditEntityType;
  readonly entityKey: string;
  readonly originalAction: ConfigAuditAction;
  readonly operation: 'delete' | 'restore' | 'recreate';
  readonly drifted: boolean;
  readonly rollbackAuditId?: string;
}

export interface ConfigAuditRollbackResult {
  readonly dryRun: boolean;
  readonly forced: boolean;
  readonly batchId?: string;
  readonly items: readonly ConfigAuditRollbackItem[];
  readonly auditEntries: readonly ConfigAuditEntry[];
}

export interface ConfigAuditPruneOptions {
  readonly keepDays?: number;
  readonly keepCount?: number;
  readonly nowMs?: number;
}

export interface ConfigAuditPruneResult {
  readonly deleted: number;
  readonly remaining: number;
}

export class ConfigAuditConflictError extends Error {
  readonly code = 'CONFIG_AUDIT_DRIFT_CONFLICT' as const;
  readonly auditId: string;
  readonly entityType: ConfigAuditEntityType;
  readonly entityKey: string;

  constructor(params: {
    readonly auditId: string;
    readonly entityType: ConfigAuditEntityType;
    readonly entityKey: string;
    readonly message?: string;
  }) {
    super(
      params.message ??
        `CONFIG_AUDIT_DRIFT_CONFLICT: Current state of ${params.entityType} '${params.entityKey}' has drifted from audit entry '${params.auditId}'. Pass force=true to override.`,
    );
    this.name = 'ConfigAuditConflictError';
    this.auditId = params.auditId;
    this.entityType = params.entityType;
    this.entityKey = params.entityKey;
  }
}

const configAuditContextStorage = new AsyncLocalStorage<ConfigAuditContext>();

export function getConfigAuditContext(): ConfigAuditContext | undefined {
  return configAuditContextStorage.getStore();
}

export function runWithConfigAuditContext<T>(ctx: ConfigAuditContext, fn: () => T): T {
  const parent = configAuditContextStorage.getStore();
  const merged: ConfigAuditContext = parent ? { ...parent, ...ctx } : { ...ctx };
  return configAuditContextStorage.run(merged, fn);
}

export function isIgnoredAuditSettingKey(key: string): boolean {
  return IGNORED_SETTING_KEY_SET.has(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function canonicalizeAuditJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeAuditJsonValue(item));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      const prop = value[key];
      if (prop !== undefined) {
        sorted[key] = canonicalizeAuditJsonValue(prop);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalAuditJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeAuditJsonValue(value));
}

export function areCanonicalJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return canonicalAuditJsonStringify(a) === canonicalAuditJsonStringify(b);
}

function normalizeKeyForSensitivity(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[-\s]+/gu, '_')
    .toLowerCase();
}

const PRESERVED_REFERENCE_KEYS: ReadonlySet<string> = new Set([
  'secret_ref',
  'secretref',
  'api_key_env',
  'apikeyenv',
  'token_secret_ref',
  'tokensecretref',
]);

const NON_SENSITIVE_STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  'key',
  'entity_key',
  'task_key',
  'dedup_key',
  'sort_key',
  'primary_key',
  'cache_key',
  'setting_key',
  'target_key',
  'target_keys',
  'check_key',
  'group_key',
  'public_key',
  'hotkey',
]);

const SENSITIVE_KEY_PATTERN =
  /(?:^|_)(?:token|secret|password|passwd|pwd|pat|api_?key|access_?key|private_?key|client_?secret|authorization|bearer|cookie|credential)(?:$|_)|_key$/u;

const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/giu;
const CLI_SENSITIVE_INLINE_ARG_RE =
  /(--?(?:token|api[-_]?key|apikey|password|passwd|pwd|secret|pat|auth[-_]?token|access[-_]?key|client[-_]?secret)=)(\S+)/giu;
const CLI_SENSITIVE_FLAG_RE =
  /^--?(?:token|api[-_]?key|apikey|password|passwd|pwd|secret|pat|auth[-_]?token|access[-_]?key|client[-_]?secret)$/iu;

export function isPreservedReferenceKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  return PRESERVED_REFERENCE_KEYS.has(lower);
}

export function isSensitiveConfigKey(key: string): boolean {
  if (isPreservedReferenceKey(key)) {
    return false;
  }
  const normalized = normalizeKeyForSensitivity(key);
  if (NON_SENSITIVE_STRUCTURAL_KEYS.has(normalized)) {
    return false;
  }
  return SENSITIVE_KEY_PATTERN.test(normalized);
}

export function redactSensitiveStringValue(text: string): string {
  if (!text) return text;
  let current = redactSyncSecretsInString(text).text;
  if (current.includes(SYNC_REDACTED_PLACEHOLDER)) {
    current = current.split(SYNC_REDACTED_PLACEHOLDER).join(CONFIG_AUDIT_REDACTED_VALUE);
  }
  current = current.replace(URL_CREDENTIALS_RE, `$1${CONFIG_AUDIT_REDACTED_VALUE}$3`);
  current = current.replace(CLI_SENSITIVE_INLINE_ARG_RE, `$1${CONFIG_AUDIT_REDACTED_VALUE}`);
  return current;
}

/**
 * Recursively masks sensitive leaf values, value-pattern secrets (API keys, tokens,
 * Bearer headers, URL credentials), and sensitive CLI flag arguments for human-facing
 * display (`show` / `diff`). Preserves exact reference/env-var pointer keys
 * (`secret_ref`, `secretRef`, `api_key_env`, `apiKeyEnv`, `token_secret_ref`, `tokenSecretRef`)
 * as-is, and keeps raw snapshots untouched in SQLite for exact rollback.
 */
export function maskSensitiveConfigValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactSensitiveStringValue(value);
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      const prev = i > 0 ? value[i - 1] : undefined;
      if (
        typeof prev === 'string' &&
        CLI_SENSITIVE_FLAG_RE.test(prev.trim()) &&
        typeof item === 'string' &&
        item.length > 0 &&
        !item.startsWith('-')
      ) {
        out.push(CONFIG_AUDIT_REDACTED_VALUE);
      } else {
        out.push(maskSensitiveConfigValue(item));
      }
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const prop = value[key];
      if (prop === undefined) continue;
      if (isPreservedReferenceKey(key)) {
        out[key] = prop;
      } else if (isPlainObject(prop) || Array.isArray(prop)) {
        out[key] = maskSensitiveConfigValue(prop);
      } else if (isSensitiveConfigKey(key) && prop !== null && prop !== '') {
        out[key] = CONFIG_AUDIT_REDACTED_VALUE;
      } else if (typeof prop === 'string') {
        out[key] = redactSensitiveStringValue(prop);
      } else {
        out[key] = prop;
      }
    }
    return out;
  }
  return value;
}

export function computeConfigAuditFieldChanges(
  before: unknown,
  after: unknown,
  prefix = '',
): ConfigAuditFieldChange[] {
  if (areCanonicalJsonEqual(before, after)) {
    return [];
  }

  const beforeIsObj = isPlainObject(before);
  const afterIsObj = isPlainObject(after);

  if (beforeIsObj && afterIsObj) {
    const changes: ConfigAuditFieldChange[] = [];
    const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
    for (const key of keys) {
      const nextPath = prefix ? `${prefix}.${key}` : key;
      const hasBefore = Object.prototype.hasOwnProperty.call(before, key) && before[key] !== undefined;
      const hasAfter = Object.prototype.hasOwnProperty.call(after, key) && after[key] !== undefined;
      if (!hasBefore && hasAfter) {
        changes.push({ path: nextPath, kind: 'added', after: after[key] });
      } else if (hasBefore && !hasAfter) {
        changes.push({ path: nextPath, kind: 'removed', before: before[key] });
      } else if (hasBefore && hasAfter) {
        changes.push(...computeConfigAuditFieldChanges(before[key], after[key], nextPath));
      }
    }
    return changes;
  }

  if ((before === null || before === undefined) && afterIsObj) {
    return Object.keys(after)
      .sort()
      .filter((key) => after[key] !== undefined)
      .map((key) => ({
        path: prefix ? `${prefix}.${key}` : key,
        kind: 'added' as const,
        after: after[key],
      }));
  }

  if (beforeIsObj && (after === null || after === undefined)) {
    return Object.keys(before)
      .sort()
      .filter((key) => before[key] !== undefined)
      .map((key) => ({
        path: prefix ? `${prefix}.${key}` : key,
        kind: 'removed' as const,
        before: before[key],
      }));
  }

  const targetPath = prefix || '(root)';
  if (before === null || before === undefined) {
    return [{ path: targetPath, kind: 'added', after }];
  }
  if (after === null || after === undefined) {
    return [{ path: targetPath, kind: 'removed', before }];
  }
  return [{ path: targetPath, kind: 'changed', before, after }];
}

export function parseConfigAuditJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

export function computeConfigAuditDiff(entry: ConfigAuditEntry): ConfigAuditDiff {
  const rawBefore = parseConfigAuditJson(entry.beforeJson);
  const rawAfter = parseConfigAuditJson(entry.afterJson);
  const maskedBefore = maskSensitiveConfigValue(rawBefore);
  const maskedAfter = maskSensitiveConfigValue(rawAfter);
  const rawChanges = computeConfigAuditFieldChanges(rawBefore, rawAfter);
  const changes: ConfigAuditFieldChange[] = rawChanges.map((ch) => {
    const leafKey = ch.path.split('.').pop() ?? ch.path;
    const maskLeaf = (val: unknown): unknown => {
      if (isPreservedReferenceKey(leafKey)) {
        return val;
      }
      if (isPlainObject(val) || Array.isArray(val)) {
        return maskSensitiveConfigValue(val);
      }
      if (isSensitiveConfigKey(leafKey) && val !== null && val !== undefined && val !== '') {
        return CONFIG_AUDIT_REDACTED_VALUE;
      }
      if (typeof val === 'string') {
        return redactSensitiveStringValue(val);
      }
      return val;
    };
    return {
      path: ch.path,
      kind: ch.kind,
      ...(ch.before !== undefined ? { before: maskLeaf(ch.before) } : {}),
      ...(ch.after !== undefined ? { after: maskLeaf(ch.after) } : {}),
    };
  });
  return {
    entry,
    before: maskedBefore,
    after: maskedAfter,
    changes,
  };
}

export function buildConfigAuditSummary(params: {
  readonly entityType: ConfigAuditEntityType;
  readonly entityKey: string;
  readonly action: ConfigAuditAction;
  readonly before: unknown;
  readonly after: unknown;
  readonly rollbackOfId?: string;
}): string {
  const { entityType, entityKey, action, before, after, rollbackOfId } = params;
  if (action === 'rollback') {
    const suffix = rollbackOfId ? ` (of ${rollbackOfId})` : '';
    return `rollback ${entityType} '${entityKey}'${suffix}`;
  }
  if (action === 'create') {
    return `create ${entityType} '${entityKey}'`;
  }
  if (action === 'delete') {
    return `delete ${entityType} '${entityKey}'`;
  }
  const changes = computeConfigAuditFieldChanges(before, after);
  if (changes.length === 1 && changes[0]) {
    return `update ${entityType} '${entityKey}' (${changes[0].path})`;
  }
  if (changes.length > 1) {
    return `update ${entityType} '${entityKey}' (${changes.length} fields)`;
  }
  return `update ${entityType} '${entityKey}'`;
}

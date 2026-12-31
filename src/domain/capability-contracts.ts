import crypto from 'node:crypto';
import { SECRET_DETECTION_PATTERNS } from './knowledge.js';
import type { RoleId } from './roles.js';

export const LEDGER_V1_CONTRACT = 'ledger/v1' as const;
export const TRACKER_V1_CONTRACT = 'tracker/v1' as const;
export const KNOWLEDGE_V1_CONTRACT = 'knowledge/v1' as const;

export const KNOWN_CAPABILITY_CONTRACTS = [
  LEDGER_V1_CONTRACT,
  TRACKER_V1_CONTRACT,
  KNOWLEDGE_V1_CONTRACT,
] as const;

export type KnownCapabilityContract = (typeof KNOWN_CAPABILITY_CONTRACTS)[number];
export type CapabilityContractId = KnownCapabilityContract | (string & {});

export interface ParsedCapabilityContract {
  readonly raw: string;
  readonly family: string;
  readonly major: number;
}

const CAPABILITY_CONTRACT_PATTERN = /^([a-z][a-z0-9-]{0,31})\/v([1-9][0-9]*)$/u;

export function parseCapabilityContract(raw: unknown): ParsedCapabilityContract | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const match = CAPABILITY_CONTRACT_PATTERN.exec(trimmed);
  if (!match?.[1] || !match[2]) return undefined;
  const major = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(major) || major <= 0) return undefined;
  return {
    raw: trimmed,
    family: match[1],
    major,
  };
}

export function isExactCapabilityContract(
  contract: unknown,
  expected: KnownCapabilityContract,
): boolean {
  return typeof contract === 'string' && contract.trim() === expected;
}

export const CAPABILITY_READ_FAILURE_REASONS = [
  'missing',
  'denied',
  'unsupported',
  'unavailable',
  'invalid',
] as const;

export type CapabilityReadFailureReason = (typeof CAPABILITY_READ_FAILURE_REASONS)[number];

export const WRITE_REJECTION_REASONS = ['denied', 'unsupported', 'invalid'] as const;
export type WriteRejectionReason = (typeof WRITE_REJECTION_REASONS)[number];

export type WriteResult =
  | {
      readonly state: 'applied';
      readonly receipt: string;
      readonly revision?: string;
    }
  | {
      readonly state: 'pending';
      readonly jobRef: string;
    }
  | {
      readonly state: 'conflict';
      readonly currentRevision?: string;
      readonly detail?: string;
    }
  | {
      readonly state: 'unknown';
      readonly correlationId: string;
      readonly detail?: string;
    }
  | {
      readonly state: 'rejected';
      readonly reason: WriteRejectionReason;
      readonly detail?: string;
    };

export type CapabilityActorRole = 'operator' | 'worker' | RoleId;

const CAPABILITY_WRITE_ALLOWED_ROLES: ReadonlySet<string> = new Set<string>([
  'operator',
  'orchestrator',
]);

/**
 * Per ADR 0024, workers remain read-only for capability bindings.
 * Only direct operator invocations and the orchestrator role are write-eligible.
 */
export function isCapabilityWriteAllowedRole(role: CapabilityActorRole): boolean {
  return CAPABILITY_WRITE_ALLOWED_ROLES.has(role);
}

/**
 * Core-derived, attempt-pinned invocation context.
 * Callers cannot supply their own permission or override the resolved destination.
 */
export interface CapabilityCallContext {
  readonly domain: string;
  readonly bindingKey: string;
  readonly bindingVersion: string;
  readonly contract: CapabilityContractId;
  readonly provider: string;
  readonly sessionId?: string;
  readonly role: CapabilityActorRole;
  readonly requestId: string;
  readonly deadlineAt: string;
  /** Stable idempotency identifier preserved across retries for writes. */
  readonly operationId?: string;
}

export function createCapabilityRequestId(): string {
  return `creq_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function createCapabilityOperationId(): string {
  return `cop_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/**
 * Returns own enumerable keys whose values are not `undefined`, in lexicographical order.
 */
export function sortedDefinedKeys(record: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
}

function serializeCanonicalValue(
  value: unknown,
  strict: boolean,
  seen: WeakSet<object>,
): string {
  if (value === null) return 'null';
  if (!strict && value === undefined) return 'null';
  const kind = typeof value;
  if (kind !== 'object') {
    if (!strict) {
      return JSON.stringify(value);
    }
    if (kind === 'string' || kind === 'boolean') {
      return JSON.stringify(value);
    }
    if (kind === 'number') {
      if (!Number.isFinite(value as number)) {
        throw new Error('Canonical JSON does not support non-finite numbers.');
      }
      return JSON.stringify(Object.is(value, -0) ? 0 : value);
    }
    if (kind === 'undefined' || kind === 'function' || kind === 'symbol' || kind === 'bigint') {
      throw new Error(`Canonical JSON does not support value of type '${kind}'.`);
    }
    throw new Error('Unsupported value in canonical JSON serialization.');
  }
  const obj = value as object;
  if (strict) {
    if (seen.has(obj)) {
      throw new Error('Canonical JSON does not support circular structures.');
    }
    seen.add(obj);
  }
  try {
    if (Array.isArray(obj)) {
      const items = obj.map((item) =>
        item === undefined ? 'null' : serializeCanonicalValue(item, strict, seen),
      );
      return `[${items.join(',')}]`;
    }
    const record = obj as Record<string, unknown>;
    const entries = sortedDefinedKeys(record).map(
      (k) => `${JSON.stringify(k)}:${serializeCanonicalValue(record[k], strict, seen)}`,
    );
    return `{${entries.join(',')}}`;
  } finally {
    if (strict) seen.delete(obj);
  }
}

/**
 * Serializes a value to deterministic JSON with sorted object keys and omitted `undefined`
 * properties. When `strict` is `true` (default), rejects non-finite numbers, circular
 * references, and unsupported types (`undefined`, `function`, `symbol`, `bigint`) and
 * normalizes `-0` to `0`; when `false`, maps `undefined` to `'null'` and delegates
 * primitives to `JSON.stringify`.
 */
export function stringifyCanonicalJson(
  value: unknown,
  options?: { readonly strict?: boolean },
): string {
  return serializeCanonicalValue(value, options?.strict ?? true, new WeakSet<object>());
}

/**
 * Deterministic canonical JSON encoding (sorted object keys, omitted undefined properties).
 */
export function canonicalJson(value: unknown): string {
  return stringifyCanonicalJson(value, { strict: true });
}

/**
 * Computes a SHA-256 digest (`sha256:<hex>`) over the canonical JSON representation of `value`.
 */
export function computeCanonicalSha256(value: unknown): string {
  const encoded = canonicalJson(value);
  const hex = crypto.createHash('sha256').update(encoded, 'utf8').digest('hex');
  return `sha256:${hex}`;
}

export interface LedgerDigestPayload {
  readonly entity: string;
  readonly eventId: string;
  readonly occurredAt: string;
  readonly summary: string;
  readonly evidenceRef: string;
  readonly corrects?: string;
}

/**
 * Computes the canonical SHA-256 payload digest for a `ledger.append` call.
 * Used to enforce idempotent replay and reject reused event/operation IDs with altered payloads.
 */
export function computeLedgerPayloadDigest(payload: LedgerDigestPayload): string {
  const normalized: Record<string, string> = {
    entity: payload.entity,
    eventId: payload.eventId,
    occurredAt: payload.occurredAt,
    summary: payload.summary,
    evidenceRef: payload.evidenceRef,
  };
  if (payload.corrects !== undefined) {
    normalized['corrects'] = payload.corrects;
  }
  return computeCanonicalSha256(normalized);
}

export interface CapabilitySecretMatch {
  readonly field: string;
  readonly label: string;
}

export interface CapabilitySecretScanResult {
  readonly ok: boolean;
  readonly matches: readonly CapabilitySecretMatch[];
}

/**
 * Scans outbound capability fields for unredacted secrets using the shared
 * `SECRET_DETECTION_PATTERNS` from `knowledge.ts`.
 */
export function scanCapabilityFieldsForSecrets(
  fields: Readonly<Record<string, string | undefined>>,
): CapabilitySecretScanResult {
  const matches: CapabilitySecretMatch[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || value.length === 0) continue;
    for (const rule of SECRET_DETECTION_PATTERNS) {
      if (rule.regex.test(value)) {
        matches.push({ field, label: rule.label });
      }
    }
  }
  return {
    ok: matches.length === 0,
    matches,
  };
}

/**
 * Redacts any detected secret substrings in a string before audit logging or preview rendering.
 */
export function redactCapabilityText(text: string): string {
  if (!text) return text;
  let redacted = text;
  for (const rule of SECRET_DETECTION_PATTERNS) {
    const flags = rule.regex.flags.includes('g') ? rule.regex.flags : `${rule.regex.flags}g`;
    const globalRegex = new RegExp(rule.regex.source, flags);
    redacted = redacted.replace(globalRegex, '<redacted>');
  }
  return redacted;
}

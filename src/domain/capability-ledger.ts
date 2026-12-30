import {
  LEDGER_V1_CONTRACT,
  scanCapabilityFieldsForSecrets,
  type CapabilityCallContext,
  type CapabilityReadFailureReason,
  type WriteResult,
} from './capability-contracts.js';

export const LEDGER_V1_OPERATIONS = ['ledger.get', 'ledger.history', 'ledger.append'] as const;
export type LedgerOperation = (typeof LEDGER_V1_OPERATIONS)[number];

const LEDGER_V1_OPERATION_SET: ReadonlySet<string> = new Set<string>(LEDGER_V1_OPERATIONS);

export const LEDGER_DEFAULT_HISTORY_LIMIT = 50;
export const LEDGER_MAX_HISTORY_LIMIT = 200;
export const LEDGER_MAX_SUMMARY_LENGTH = 2_000;
export const LEDGER_MAX_EVIDENCE_REF_LENGTH = 256;
export const LEDGER_MAX_ID_LENGTH = 128;

const LEDGER_ENTITY_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/u;
const LEDGER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const LEDGER_EVIDENCE_REF_PATTERN = /^[^\s\x00-\x1f\x7f]{1,256}$/u;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

export function isLedgerOperation(value: unknown): value is LedgerOperation {
  return typeof value === 'string' && LEDGER_V1_OPERATION_SET.has(value);
}

export interface LedgerGetCall {
  readonly op: 'ledger.get';
  readonly entity: string;
}

export interface LedgerHistoryCall {
  readonly op: 'ledger.history';
  readonly entity: string;
  readonly cursor?: string;
  readonly limit: number;
}

export interface LedgerAppendCall {
  readonly op: 'ledger.append';
  readonly entity: string;
  readonly eventId: string;
  readonly occurredAt: string;
  readonly summary: string;
  readonly evidenceRef: string;
  readonly corrects?: string;
}

export type LedgerCall = LedgerGetCall | LedgerHistoryCall | LedgerAppendCall;

export interface LedgerScopeRef {
  readonly domain: string;
  readonly bindingKey: string;
  readonly provider: string;
}

export interface LedgerEventRecord {
  readonly seq: number;
  readonly receipt: string;
  readonly entity: string;
  readonly eventId: string;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly summary: string;
  readonly evidenceRef: string;
  readonly corrects?: string;
  readonly payloadDigest: string;
  readonly operationId?: string;
}

export interface LedgerEntityView {
  readonly entity: string;
  readonly scope: LedgerScopeRef;
  readonly revision: string;
  readonly eventCount: number;
  readonly latestReceipt: string;
  readonly latestEventId: string;
  readonly latestOccurredAt: string;
  readonly latestRecordedAt: string;
  readonly latestSummary: string;
  readonly latestEvidenceRef: string;
  readonly latestCorrects?: string;
  readonly observedAt: string;
}

export type LedgerGetResult =
  | {
      readonly ok: true;
      readonly entity: LedgerEntityView;
      readonly observedAt: string;
    }
  | {
      readonly ok: false;
      readonly reason: CapabilityReadFailureReason;
      readonly entity: string;
      readonly observedAt: string;
      readonly detail?: string;
    };

export type LedgerHistoryResult =
  | {
      readonly ok: true;
      readonly entity: string;
      readonly scope: LedgerScopeRef;
      readonly events: readonly LedgerEventRecord[];
      readonly nextCursor?: string;
      readonly hasMore: boolean;
      readonly observedAt: string;
    }
  | {
      readonly ok: false;
      readonly reason: CapabilityReadFailureReason;
      readonly entity: string;
      readonly observedAt: string;
      readonly detail?: string;
    };

export type LedgerOperationLookupResult =
  | {
      readonly found: true;
      readonly receipt: string;
      readonly revision: string;
      readonly payloadDigest: string;
      readonly event: LedgerEventRecord;
      readonly observedAt: string;
    }
  | {
      readonly found: false;
      readonly observedAt: string;
    };

export type LedgerJobState = 'pending' | 'running' | 'completed' | 'failed' | 'unknown';

export type LedgerJobStatusResult =
  | {
      readonly state: 'completed';
      readonly receipt: string;
      readonly revision?: string;
      readonly observedAt: string;
    }
  | {
      readonly state: 'pending' | 'running';
      readonly detail?: string;
      readonly observedAt: string;
    }
  | {
      readonly state: 'failed' | 'unknown';
      readonly detail?: string;
      readonly observedAt: string;
    };

export interface LedgerAdapterDescriptor {
  readonly providerId: string;
  readonly contract: typeof LEDGER_V1_CONTRACT;
  readonly supportedOperations: readonly LedgerOperation[];
  readonly supportsIdempotency: boolean;
  readonly supportsOperationLookup: boolean;
  readonly supportsCorrections: boolean;
  readonly supportsJobStatus?: boolean;
  readonly maxHistoryLimit: number;
}

export interface LedgerAdapter {
  readonly descriptor: LedgerAdapterDescriptor;
  get(call: LedgerGetCall, ctx: CapabilityCallContext): Promise<LedgerGetResult>;
  history(call: LedgerHistoryCall, ctx: CapabilityCallContext): Promise<LedgerHistoryResult>;
  append(call: LedgerAppendCall, ctx: CapabilityCallContext): Promise<WriteResult>;
  lookupByOperationId?(
    operationId: string,
    ctx: CapabilityCallContext,
  ): Promise<LedgerOperationLookupResult>;
  getJobStatus?(
    jobRef: string,
    ctx: CapabilityCallContext,
  ): Promise<LedgerJobStatusResult>;
  close?(): Promise<void> | void;
}

export type LedgerValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly detail: string };

export function validateLedgerEntity(raw: unknown): LedgerValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, detail: 'Ledger entity must be a non-empty string.' };
  }
  const entity = raw.trim();
  if (!entity || !LEDGER_ENTITY_PATTERN.test(entity) || entity.includes('..')) {
    return {
      ok: false,
      detail: `Invalid ledger entity '${raw}'. Expected lowercase identifier matching /^[a-z0-9][a-z0-9._:-]{0,127}$/ without '..'.`,
    };
  }
  return { ok: true, value: entity };
}

export function validateLedgerEventId(raw: unknown): LedgerValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, detail: 'Ledger eventId must be a non-empty string.' };
  }
  const value = raw.trim();
  if (!value || value.length > LEDGER_MAX_ID_LENGTH || !LEDGER_ID_PATTERN.test(value)) {
    return {
      ok: false,
      detail: `Invalid ledger eventId '${raw}'. Expected 1..${LEDGER_MAX_ID_LENGTH} characters matching /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.`,
    };
  }
  return { ok: true, value };
}

export function validateLedgerReceiptRef(raw: unknown): LedgerValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, detail: 'Ledger receipt reference must be a non-empty string.' };
  }
  const value = raw.trim();
  if (!value || value.length > LEDGER_MAX_ID_LENGTH || !LEDGER_ID_PATTERN.test(value)) {
    return {
      ok: false,
      detail: `Invalid ledger receipt reference '${raw}'.`,
    };
  }
  return { ok: true, value };
}

export function validateLedgerOccurredAt(raw: unknown): LedgerValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, detail: 'Ledger occurredAt must be an ISO-8601 timestamp string.' };
  }
  const value = raw.trim();
  if (!ISO_TIMESTAMP_PATTERN.test(value) || !Number.isFinite(Date.parse(value))) {
    return {
      ok: false,
      detail: `Invalid ledger occurredAt '${raw}'. Expected ISO-8601 timestamp with timezone (e.g. 2026-12-30T05:00:00Z).`,
    };
  }
  return { ok: true, value };
}

export function validateLedgerSummary(raw: unknown): LedgerValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, detail: 'Ledger summary must be a non-empty string.' };
  }
  const value = raw.trim();
  if (!value) {
    return { ok: false, detail: 'Ledger summary must not be empty.' };
  }
  if (value.length > LEDGER_MAX_SUMMARY_LENGTH) {
    return {
      ok: false,
      detail: `Ledger summary exceeds maximum length of ${LEDGER_MAX_SUMMARY_LENGTH} characters.`,
    };
  }
  if (value.includes('\0')) {
    return { ok: false, detail: 'Ledger summary must not contain NUL bytes.' };
  }
  return { ok: true, value };
}

export function validateLedgerEvidenceRef(raw: unknown): LedgerValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, detail: 'Ledger evidenceRef must be a non-empty opaque reference.' };
  }
  const value = raw.trim();
  if (
    !value ||
    value.length > LEDGER_MAX_EVIDENCE_REF_LENGTH ||
    !LEDGER_EVIDENCE_REF_PATTERN.test(value)
  ) {
    return {
      ok: false,
      detail: `Invalid ledger evidenceRef '${raw}'. Expected opaque non-whitespace token (1..${LEDGER_MAX_EVIDENCE_REF_LENGTH} chars).`,
    };
  }
  return { ok: true, value };
}

export function validateLedgerHistoryLimit(
  raw: unknown,
  maxLimit: number = LEDGER_MAX_HISTORY_LIMIT,
): LedgerValidationResult<number> {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    return { ok: false, detail: 'Ledger history limit must be an integer.' };
  }
  if (raw < 1 || raw > maxLimit) {
    return {
      ok: false,
      detail: `Ledger history limit (${raw}) must be between 1 and ${maxLimit}.`,
    };
  }
  return { ok: true, value: raw };
}

export function validateLedgerCall(raw: unknown): LedgerValidationResult<LedgerCall> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, detail: 'Ledger call payload must be an object.' };
  }
  const rec = raw as Record<string, unknown>;
  const op = rec['op'];
  if (!isLedgerOperation(op)) {
    return {
      ok: false,
      detail: `Unsupported ledger operation '${String(op)}'. Expected one of: ${LEDGER_V1_OPERATIONS.join(', ')}.`,
    };
  }

  const entityRes = validateLedgerEntity(rec['entity']);
  if (!entityRes.ok) return entityRes;

  if (op === 'ledger.get') {
    return {
      ok: true,
      value: {
        op: 'ledger.get',
        entity: entityRes.value,
      },
    };
  }

  if (op === 'ledger.history') {
    const limitRes = validateLedgerHistoryLimit(rec['limit']);
    if (!limitRes.ok) return limitRes;
    const rawCursor = rec['cursor'];
    if (rawCursor !== undefined && (typeof rawCursor !== 'string' || !rawCursor.trim())) {
      return { ok: false, detail: 'Ledger history cursor must be a non-empty string when provided.' };
    }
    return {
      ok: true,
      value: {
        op: 'ledger.history',
        entity: entityRes.value,
        limit: limitRes.value,
        ...(typeof rawCursor === 'string' && rawCursor.trim() ? { cursor: rawCursor.trim() } : {}),
      },
    };
  }

  // ledger.append
  const eventIdRes = validateLedgerEventId(rec['eventId']);
  if (!eventIdRes.ok) return eventIdRes;
  const occurredAtRes = validateLedgerOccurredAt(rec['occurredAt']);
  if (!occurredAtRes.ok) return occurredAtRes;
  const summaryRes = validateLedgerSummary(rec['summary']);
  if (!summaryRes.ok) return summaryRes;
  const evidenceRefRes = validateLedgerEvidenceRef(rec['evidenceRef']);
  if (!evidenceRefRes.ok) return evidenceRefRes;

  let corrects: string | undefined;
  if (rec['corrects'] !== undefined) {
    const correctsRes = validateLedgerReceiptRef(rec['corrects']);
    if (!correctsRes.ok) return correctsRes;
    corrects = correctsRes.value;
  }

  const secretScan = scanCapabilityFieldsForSecrets({
    summary: summaryRes.value,
    evidenceRef: evidenceRefRes.value,
  });
  if (!secretScan.ok) {
    const details = secretScan.matches.map((m) => `${m.field} (${m.label})`).join(', ');
    return {
      ok: false,
      detail: `Blocked ledger append: detected possible unredacted secret in ${details}. Replace secrets with opaque references or '<redacted>' before writing.`,
    };
  }

  return {
    ok: true,
    value: {
      op: 'ledger.append',
      entity: entityRes.value,
      eventId: eventIdRes.value,
      occurredAt: occurredAtRes.value,
      summary: summaryRes.value,
      evidenceRef: evidenceRefRes.value,
      ...(corrects !== undefined ? { corrects } : {}),
    },
  };
}

export interface LedgerCursorPayload {
  readonly domain: string;
  readonly bindingKey: string;
  readonly entity: string;
  readonly afterSeq: number;
}

const CURSOR_PREFIX = 'lcur1_';

/**
 * Encodes an opaque pagination cursor scoped strictly to `(domain, bindingKey, entity)`.
 */
export function encodeLedgerCursor(payload: LedgerCursorPayload): string {
  if (!Number.isInteger(payload.afterSeq) || payload.afterSeq < 0) {
    throw new Error(`Invalid ledger cursor sequence '${payload.afterSeq}'.`);
  }
  const body = JSON.stringify({
    v: 1,
    d: payload.domain,
    b: payload.bindingKey,
    e: payload.entity,
    s: payload.afterSeq,
  });
  return `${CURSOR_PREFIX}${Buffer.from(body, 'utf8').toString('base64url')}`;
}

/**
 * Decodes and validates an opaque ledger cursor against the expected `(domain, bindingKey, entity)` scope.
 */
export function decodeLedgerCursor(
  cursor: string,
  expectedScope: {
    readonly domain: string;
    readonly bindingKey: string;
    readonly entity: string;
  },
): LedgerValidationResult<number> {
  if (typeof cursor !== 'string' || !cursor.startsWith(CURSOR_PREFIX)) {
    return { ok: false, detail: 'Malformed ledger history cursor.' };
  }
  const encoded = cursor.slice(CURSOR_PREFIX.length);
  if (!encoded || !/^[A-Za-z0-9_-]+$/u.test(encoded)) {
    return { ok: false, detail: 'Malformed ledger history cursor encoding.' };
  }

  let parsed: unknown;
  try {
    const rawJson = Buffer.from(encoded, 'base64url').toString('utf8');
    parsed = JSON.parse(rawJson) as unknown;
  } catch {
    return { ok: false, detail: 'Malformed ledger history cursor payload.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, detail: 'Malformed ledger history cursor structure.' };
  }
  const rec = parsed as Record<string, unknown>;
  if (
    rec['v'] !== 1 ||
    typeof rec['d'] !== 'string' ||
    typeof rec['b'] !== 'string' ||
    typeof rec['e'] !== 'string' ||
    typeof rec['s'] !== 'number' ||
    !Number.isInteger(rec['s']) ||
    rec['s'] < 0
  ) {
    return { ok: false, detail: 'Invalid ledger history cursor fields.' };
  }

  if (
    rec['d'] !== expectedScope.domain ||
    rec['b'] !== expectedScope.bindingKey ||
    rec['e'] !== expectedScope.entity
  ) {
    return {
      ok: false,
      detail: 'Ledger history cursor scope mismatch: cursor does not belong to the requested entity and binding.',
    };
  }

  return { ok: true, value: rec['s'] };
}

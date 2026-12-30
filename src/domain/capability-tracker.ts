import {
  computeCanonicalSha256,
  redactCapabilityText,
  scanCapabilityFieldsForSecrets,
  TRACKER_V1_CONTRACT,
  type CapabilityCallContext,
  type CapabilityReadFailureReason,
  type WriteResult,
} from './capability-contracts.js';

export { TRACKER_V1_CONTRACT };

export const TRACKER_V1_OPERATIONS = [
  'tracker.get',
  'tracker.create',
  'tracker.update',
] as const;
export type TrackerOperation = (typeof TRACKER_V1_OPERATIONS)[number];

const TRACKER_V1_OPERATION_SET: ReadonlySet<string> = new Set<string>(TRACKER_V1_OPERATIONS);

export const TRACKER_MAX_TITLE_LENGTH = 200;
export const TRACKER_MAX_NOTE_LENGTH = 2_000;
export const TRACKER_MAX_EVIDENCE_REF_LENGTH = 256;
export const TRACKER_MAX_REF_LENGTH = 128;
export const TRACKER_MAX_STATUS_LENGTH = 64;
export const TRACKER_MAX_REVISION_LENGTH = 128;

const TRACKER_PROJECT_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/u;
const TRACKER_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
const TRACKER_EVIDENCE_REF_PATTERN = /^[^\s\x00-\x1f\x7f]{1,256}$/u;
const SCOPED_TRACKER_REF_PREFIX = 'trk1_';

/**
 * Patterns detecting private/local-only data (absolute user home paths, credential URLs,
 * raw transcript markers) that MUST be filtered before sending to an external tracker.
 */
const PRIVATE_LOCAL_DATA_PATTERNS: readonly {
  readonly id: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}[] = [
  {
    id: 'unix_home_path',
    pattern: /(?:\/(?:home|Users)\/[A-Za-z0-9._-]+\/[^\s"'`<>|;)\]]*)/gu,
    replacement: '<local-path>',
  },
  {
    id: 'windows_home_path',
    pattern: /(?:[A-Za-z]:\\Users\\[^\s"'`<>|;)\]]*)/gu,
    replacement: '<local-path>',
  },
  {
    id: 'credential_url',
    pattern: /https?:\/\/[^/\s:@]+:[^/\s@]+@[^\s"'`<>]+/giu,
    replacement: '<redacted-url>',
  },
];

/**
 * Allowlist of inbound fields permitted on `TrackerIssueView`. Any other field returned by
 * an external tracker (e.g. private comments, internal notes, PII, credentials, raw transcripts)
 * is dropped unconditionally.
 */
export const TRACKER_ALLOWED_INBOUND_FIELDS: ReadonlySet<string> = new Set<string>([
  'ref',
  'project',
  'title',
  'status',
  'revision',
  'updatedAt',
  'evidenceRef',
  'url',
]);

export function isTrackerOperation(value: unknown): value is TrackerOperation {
  return typeof value === 'string' && TRACKER_V1_OPERATION_SET.has(value);
}

export interface TrackerGetCall {
  readonly op: 'tracker.get';
  readonly ref: string;
}

export interface TrackerCreateCall {
  readonly op: 'tracker.create';
  readonly project?: string;
  readonly title: string;
  readonly evidenceRef: string;
}

export interface TrackerUpdateCall {
  readonly op: 'tracker.update';
  readonly ref: string;
  readonly expectedRevision: string;
  readonly note: string;
}

export type TrackerCall = TrackerGetCall | TrackerCreateCall | TrackerUpdateCall;

export interface TrackerScopeRef {
  readonly domain: string;
  readonly bindingKey: string;
  readonly provider: string;
  readonly project?: string;
}

export interface TrackerIssueView {
  readonly ref: string;
  readonly scopedRef: string;
  readonly scope: TrackerScopeRef;
  readonly project: string;
  readonly title: string;
  readonly status: string;
  readonly revision: string;
  readonly updatedAt: string;
  readonly evidenceRef?: string;
  readonly url?: string;
  readonly observedAt: string;
}

export type TrackerGetResult =
  | {
      readonly ok: true;
      readonly issue: TrackerIssueView;
      readonly observedAt: string;
    }
  | {
      readonly ok: false;
      readonly reason: CapabilityReadFailureReason;
      readonly ref: string;
      readonly observedAt: string;
      readonly detail?: string;
    };

export type TrackerOperationLookupResult =
  | {
      readonly found: true;
      readonly ref: string;
      readonly revision?: string;
      readonly payloadDigest: string;
      readonly issue?: TrackerIssueView;
      readonly observedAt: string;
    }
  | {
      readonly found: false;
      readonly observedAt: string;
    };

export interface TrackerAdapterDescriptor {
  readonly providerId: string;
  readonly contract: typeof TRACKER_V1_CONTRACT;
  readonly supportedOperations: readonly TrackerOperation[];
  /**
   * ADR 0024 invariant: a backend without conditional update support CANNOT advertise
   * `tracker.update`.
   */
  readonly supportsConditionalUpdate: boolean;
  readonly supportsIdempotency: boolean;
  readonly supportsOperationLookup: boolean;
  readonly supportsDuplicateSearch?: boolean;
}

export interface TrackerAdapter {
  readonly descriptor: TrackerAdapterDescriptor;
  get(call: TrackerGetCall, ctx: CapabilityCallContext): Promise<TrackerGetResult>;
  create(
    call: TrackerCreateCall & { readonly project: string },
    ctx: CapabilityCallContext,
  ): Promise<WriteResult>;
  update?(call: TrackerUpdateCall, ctx: CapabilityCallContext): Promise<WriteResult>;
  lookupByOperationId?(
    operationId: string,
    ctx: CapabilityCallContext,
  ): Promise<TrackerOperationLookupResult>;
  findDuplicates?(
    query: { readonly project: string; readonly title: string },
    ctx: CapabilityCallContext,
  ): Promise<readonly TrackerIssueView[]>;
  close?(): Promise<void> | void;
}

export interface TrackerLinkRecord {
  readonly linkId: string;
  readonly domain: string;
  readonly bindingKey: string;
  readonly bindingVersion: string;
  readonly project: string;
  readonly externalRef: string;
  readonly scopedRef: string;
  readonly workSessionId: string;
  readonly sessionCode?: string;
  readonly attemptId: string;
  readonly machineId?: string;
  readonly title?: string;
  readonly lastKnownStatus?: string;
  readonly lastKnownRevision?: string;
  readonly lastSyncedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type TrackerValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly detail: string };

/**
 * Validates that a `TrackerAdapterDescriptor` obeys ADR 0024's conditional-update invariant:
 * a backend without `supportsConditionalUpdate: true` cannot advertise `tracker.update`.
 */
export function validateTrackerAdapterDescriptor(
  descriptor: TrackerAdapterDescriptor,
): TrackerValidationResult<TrackerAdapterDescriptor> {
  if (descriptor.contract !== TRACKER_V1_CONTRACT) {
    return {
      ok: false,
      detail: `Tracker adapter '${descriptor.providerId}' contract '${descriptor.contract}' must be '${TRACKER_V1_CONTRACT}'.`,
    };
  }
  if (
    descriptor.supportedOperations.includes('tracker.update') &&
    !descriptor.supportsConditionalUpdate
  ) {
    return {
      ok: false,
      detail: `Tracker adapter '${descriptor.providerId}' advertises 'tracker.update' without supportsConditionalUpdate=true (forbidden by ADR 0024).`,
    };
  }
  return { ok: true, value: descriptor };
}

export function validateTrackerProject(raw: unknown): TrackerValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, detail: 'Tracker project must be a non-empty string.' };
  }
  const value = raw.trim().toLowerCase();
  if (!value || !TRACKER_PROJECT_PATTERN.test(value)) {
    return {
      ok: false,
      detail: `Invalid tracker project '${raw}'. Expected lowercase identifier matching /^[a-z0-9][a-z0-9._:-]{0,63}$/.`,
    };
  }
  return { ok: true, value };
}

export function validateTrackerRef(raw: unknown): TrackerValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, detail: 'Tracker ref must be a non-empty string.' };
  }
  const value = raw.trim();
  if (!value || !TRACKER_REF_PATTERN.test(value)) {
    return {
      ok: false,
      detail: `Invalid tracker ref '${raw}'. Expected bounded opaque identifier matching /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.`,
    };
  }
  return { ok: true, value };
}

/**
 * Filters private/local-only fields and patterns from text crossing the tracker boundary
 * (secrets, credential URLs, local user home paths, and non-printable control chars).
 */
export function filterTrackerPrivateText(raw: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex
  let text = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, ' ').trim();
  text = redactCapabilityText(text);
  for (const rule of PRIVATE_LOCAL_DATA_PATTERNS) {
    text = text.replace(rule.pattern, rule.replacement);
  }
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Filters an arbitrary upstream tracker object down to ONLY the allowlisted public fields
 * of `TrackerIssueView`, discarding all private/internal/extra fields and redacting text.
 */
export function filterInboundTrackerFields(
  raw: Readonly<Record<string, unknown>>,
): {
  readonly ref?: string;
  readonly project?: string;
  readonly title?: string;
  readonly status?: string;
  readonly revision?: string;
  readonly updatedAt?: string;
  readonly evidenceRef?: string;
  readonly url?: string;
  readonly strippedKeys: readonly string[];
} {
  const strippedKeys: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!TRACKER_ALLOWED_INBOUND_FIELDS.has(key)) {
      strippedKeys.push(key);
    }
  }

  const pickStr = (key: string, maxChars: number): string | undefined => {
    const val = raw[key];
    if (typeof val !== 'string') return undefined;
    const cleaned = filterTrackerPrivateText(val, maxChars);
    return cleaned || undefined;
  };

  const rawUrl = typeof raw['url'] === 'string' ? raw['url'].trim() : undefined;
  let safeUrl: string | undefined;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username &&
        !parsed.password
      ) {
        safeUrl = parsed.toString();
      }
    } catch {
      safeUrl = undefined;
    }
  }

  const ref = pickStr('ref', TRACKER_MAX_REF_LENGTH);
  const project = pickStr('project', 64)?.toLowerCase();
  const title = pickStr('title', TRACKER_MAX_TITLE_LENGTH);
  const status = pickStr('status', TRACKER_MAX_STATUS_LENGTH);
  const revision = pickStr('revision', TRACKER_MAX_REVISION_LENGTH);
  const updatedAt = pickStr('updatedAt', 64);
  const evidenceRef = pickStr('evidenceRef', TRACKER_MAX_EVIDENCE_REF_LENGTH);

  return {
    ...(ref ? { ref } : {}),
    ...(project ? { project } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(revision ? { revision } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(evidenceRef ? { evidenceRef } : {}),
    ...(safeUrl ? { url: safeUrl } : {}),
    strippedKeys,
  };
}

export function validateTrackerCall(call: unknown): TrackerValidationResult<TrackerCall> {
  if (!call || typeof call !== 'object' || Array.isArray(call)) {
    return { ok: false, detail: 'Tracker call must be a plain object.' };
  }
  const rec = call as Record<string, unknown>;
  const op = rec['op'];

  if (op === 'tracker.get') {
    const refCheck = validateTrackerRef(rec['ref']);
    if (!refCheck.ok) return refCheck;
    return { ok: true, value: { op: 'tracker.get', ref: refCheck.value } };
  }

  if (op === 'tracker.create') {
    let project: string | undefined;
    if (rec['project'] !== undefined) {
      const projCheck = validateTrackerProject(rec['project']);
      if (!projCheck.ok) return projCheck;
      project = projCheck.value;
    }
    const rawTitle = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
    if (!rawTitle) {
      return { ok: false, detail: 'tracker.create requires a non-empty title.' };
    }
    const rawEvidenceRef =
      typeof rec['evidenceRef'] === 'string' ? rec['evidenceRef'].trim() : '';
    if (!rawEvidenceRef || !TRACKER_EVIDENCE_REF_PATTERN.test(rawEvidenceRef)) {
      return {
        ok: false,
        detail: 'tracker.create requires a valid opaque evidenceRef (no whitespace/control chars).',
      };
    }
    const secretScan = scanCapabilityFieldsForSecrets({
      title: rawTitle,
      evidenceRef: rawEvidenceRef,
    });
    if (!secretScan.ok) {
      return {
        ok: false,
        detail: `Refused tracker.create containing unredacted secret material (${secretScan.matches.map((m) => `${m.field}:${m.label}`).join(', ')}).`,
      };
    }
    const title = filterTrackerPrivateText(rawTitle, TRACKER_MAX_TITLE_LENGTH);
    return {
      ok: true,
      value: {
        op: 'tracker.create',
        ...(project ? { project } : {}),
        title,
        evidenceRef: rawEvidenceRef,
      },
    };
  }

  if (op === 'tracker.update') {
    const refCheck = validateTrackerRef(rec['ref']);
    if (!refCheck.ok) return refCheck;
    const expectedRevision =
      typeof rec['expectedRevision'] === 'string' ? rec['expectedRevision'].trim() : '';
    if (!expectedRevision || expectedRevision.length > TRACKER_MAX_REVISION_LENGTH) {
      return {
        ok: false,
        detail: 'tracker.update requires a non-empty expectedRevision for conditional update.',
      };
    }
    const rawNote = typeof rec['note'] === 'string' ? rec['note'].trim() : '';
    if (!rawNote) {
      return { ok: false, detail: 'tracker.update requires a non-empty note.' };
    }
    const secretScan = scanCapabilityFieldsForSecrets({ note: rawNote });
    if (!secretScan.ok) {
      return {
        ok: false,
        detail: `Refused tracker.update containing unredacted secret material (${secretScan.matches.map((m) => `${m.field}:${m.label}`).join(', ')}).`,
      };
    }
    const note = filterTrackerPrivateText(rawNote, TRACKER_MAX_NOTE_LENGTH);
    return {
      ok: true,
      value: {
        op: 'tracker.update',
        ref: refCheck.value,
        expectedRevision,
        note,
      },
    };
  }

  return {
    ok: false,
    detail: `Unknown tracker operation '${String(op)}'. Expected one of: ${TRACKER_V1_OPERATIONS.join(', ')}.`,
  };
}

export function computeTrackerPayloadDigest(payload: Readonly<Record<string, unknown>>): string {
  return computeCanonicalSha256(payload);
}

// ---- Portable Scoped Reference for Cross-Machine Resume ----

export interface DecodedScopedTrackerRef {
  readonly domain: string;
  readonly bindingKey: string;
  readonly project: string;
  readonly externalRef: string;
}

interface WireScopedTrackerRef {
  readonly v: 1;
  readonly d: string;
  readonly b: string;
  readonly p: string;
  readonly r: string;
}

/**
 * Encodes an opaque portable scoped tracker reference (`trk1_...`) binding domain,
 * binding key, project, and external reference so another machine with the same trusted
 * binding can resume safely without leaking credentials or endpoints.
 */
export function encodeScopedTrackerRef(input: DecodedScopedTrackerRef): string {
  const wire: WireScopedTrackerRef = {
    v: 1,
    d: input.domain.trim().toLowerCase(),
    b: input.bindingKey.trim(),
    p: input.project.trim().toLowerCase(),
    r: input.externalRef.trim(),
  };
  return `${SCOPED_TRACKER_REF_PREFIX}${Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url')}`;
}

export function decodeScopedTrackerRef(
  raw: string,
): TrackerValidationResult<DecodedScopedTrackerRef> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(SCOPED_TRACKER_REF_PREFIX)) {
    return { ok: false, detail: `Invalid scoped tracker ref '${raw}': missing '${SCOPED_TRACKER_REF_PREFIX}' prefix.` };
  }
  try {
    const json = Buffer.from(trimmed.slice(SCOPED_TRACKER_REF_PREFIX.length), 'base64url').toString(
      'utf8',
    );
    const parsed = JSON.parse(json) as Partial<WireScopedTrackerRef>;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.d !== 'string' ||
      typeof parsed.b !== 'string' ||
      typeof parsed.p !== 'string' ||
      typeof parsed.r !== 'string' ||
      !parsed.d.trim() ||
      !parsed.b.trim() ||
      !parsed.p.trim() ||
      !parsed.r.trim()
    ) {
      return { ok: false, detail: 'Scoped tracker reference payload is malformed.' };
    }
    const projCheck = validateTrackerProject(parsed.p);
    if (!projCheck.ok) return projCheck;
    const refCheck = validateTrackerRef(parsed.r);
    if (!refCheck.ok) return refCheck;
    return {
      ok: true,
      value: {
        domain: parsed.d.trim().toLowerCase(),
        bindingKey: parsed.b.trim(),
        project: projCheck.value,
        externalRef: refCheck.value,
      },
    };
  } catch {
    return { ok: false, detail: 'Scoped tracker reference could not be decoded.' };
  }
}

import {
  computeCanonicalSha256,
  isCapabilityWriteAllowedRole,
  isExactCapabilityContract,
  LEDGER_V1_CONTRACT,
  parseCapabilityContract,
  TRACKER_V1_CONTRACT,
  type CapabilityActorRole,
  type CapabilityContractId,
  type CapabilityReadFailureReason,
} from './capability-contracts.js';
import {
  isLedgerOperation,
  validateLedgerEntity,
  type LedgerAdapterDescriptor,
  type LedgerOperation,
} from './capability-ledger.js';
import {
  isTrackerOperation,
  validateTrackerAdapterDescriptor,
  validateTrackerProject,
  type TrackerAdapterDescriptor,
  type TrackerOperation,
} from './capability-tracker.js';
import {
  isSensitiveExternalReadTool,
  type ExternalMcpConfig,
  type ExternalMcpProfileConfig,
  type ExternalMcpServerConfig,
} from './external-mcp.js';

export const CAPABILITY_BINDINGS_SETTING_KEY = 'capability_bindings' as const;
export const CAPABILITY_BINDINGS_SCHEMA_VERSION = 1 as const;
export const MCP_PROFILE_LEDGER_PROVIDER_ID = 'mcp-profile' as const;
export const MCP_PROFILE_TRACKER_PROVIDER_ID = 'mcp-tracker' as const;

const DOMAIN_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const KNOWLEDGE_SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

const KNOWN_LEDGER_BINDING_KEYS = new Set<string>([
  'contract',
  'provider',
  'profileId',
  'enabled',
  'entities',
  'operations',
  'tools',
  'allowedWorkspaceProfiles',
]);

const KNOWN_KNOWLEDGE_BINDING_KEYS = new Set<string>([
  'sourceId',
  'readSpaces',
  'writeSpaces',
  'enabled',
  'allowedWorkspaceProfiles',
]);

const KNOWN_TRACKER_BINDING_KEYS = new Set<string>([
  'contract',
  'provider',
  'profileId',
  'enabled',
  'projects',
  'operations',
  'tools',
  'supportsConditionalUpdate',
  'allowedWorkspaceProfiles',
]);

const FORBIDDEN_WORKSPACE_OVERRIDE_KEYS = new Set<string>([
  'provider',
  'sourceId',
  'readSpaces',
  'writeSpaces',
  'entities',
  'projects',
  'operations',
  'tools',
  'supportsConditionalUpdate',
  'command',
  'args',
  'url',
  'baseUrl',
  'endpoint',
  'credentials',
  'secretRef',
  'apiKey',
  'apiKeyEnv',
  'grants',
  'tier',
  'tierOverride',
  'permissionMode',
]);

export interface TrackerBindingConfig {
  readonly contract: CapabilityContractId;
  readonly provider?: string;
  readonly profileId?: string;
  readonly enabled?: boolean;
  readonly projects: readonly string[];
  readonly operations?: readonly string[];
  readonly tools?: Readonly<Record<string, string>>;
  /** Must be explicitly true before `tracker.update` can be advertised on MCP profile bindings. */
  readonly supportsConditionalUpdate?: boolean;
  readonly allowedWorkspaceProfiles?: readonly string[];
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface SetTrackerBindingInput {
  readonly contract?: string;
  readonly provider?: string;
  readonly profileId?: string;
  readonly enabled?: boolean;
  readonly projects: readonly string[];
  readonly operations?: readonly string[];
  readonly tools?: Readonly<Record<string, string>>;
  readonly supportsConditionalUpdate?: boolean;
  readonly allowedWorkspaceProfiles?: readonly string[];
}

export interface KnowledgeBindingConfig {
  readonly sourceId: string;
  readonly readSpaces: readonly string[];
  readonly writeSpaces: readonly string[];
  readonly enabled?: boolean;
  readonly allowedWorkspaceProfiles?: readonly string[];
  /** Preserves unrecognized fields losslessly for forward compatibility. */
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface SetKnowledgeBindingInput {
  readonly sourceId: string;
  readonly readSpaces: readonly string[];
  readonly writeSpaces: readonly string[];
  readonly enabled?: boolean;
  readonly allowedWorkspaceProfiles?: readonly string[];
}

export interface LedgerBindingConfig {
  readonly contract: CapabilityContractId;
  readonly provider?: string;
  readonly profileId?: string;
  readonly enabled?: boolean;
  readonly entities: readonly string[];
  readonly operations?: readonly string[];
  readonly tools?: Readonly<Record<string, string>>;
  readonly allowedWorkspaceProfiles?: readonly string[];
  /** Preserves unrecognized fields losslessly for forward compatibility. */
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface DomainCapabilityBindings {
  readonly ledger?: LedgerBindingConfig;
  readonly knowledge?: KnowledgeBindingConfig;
  readonly tracker?: TrackerBindingConfig;
  /** Preserves any unrecognized capability slot keys losslessly. */
  readonly unknownSlots?: Readonly<Record<string, unknown>>;
}

export interface CapabilityBindingsConfig {
  readonly version: number;
  readonly domains: Readonly<Record<string, DomainCapabilityBindings>>;
  /** Preserves unrecognized top-level keys losslessly. */
  readonly extra?: Readonly<Record<string, unknown>>;
}

export const DEFAULT_CAPABILITY_BINDINGS_CONFIG: CapabilityBindingsConfig = {
  version: CAPABILITY_BINDINGS_SCHEMA_VERSION,
  domains: {},
};

export interface SetLedgerBindingInput {
  readonly contract?: string;
  readonly provider?: string;
  readonly profileId?: string;
  readonly enabled?: boolean;
  readonly entities: readonly string[];
  readonly operations?: readonly string[];
  readonly tools?: Readonly<Record<string, string>>;
  readonly allowedWorkspaceProfiles?: readonly string[];
}

/**
 * Untrusted workspace-level request. A workspace may only request an already-approved
 * profile ID within its scope; it can never supply commands, destinations, credentials,
 * grants, or tier overrides.
 */
export interface WorkspaceCapabilityRequest {
  readonly profileId?: string;
  readonly [key: string]: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function cloneJsonValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export function normalizeCapabilityDomainSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!slug || !DOMAIN_SLUG_PATTERN.test(slug)) {
    throw new Error(
      `Invalid domain slug '${raw}'. Expected lowercase identifier matching /^[a-z0-9][a-z0-9._-]{0,63}$/.`,
    );
  }
  return slug;
}

function sanitizeStringArrayPreserveOrder(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    const k = key.trim();
    const v = typeof val === 'string' ? val.trim() : '';
    if (k && v) {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeStoredLedgerBinding(raw: unknown): LedgerBindingConfig | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const rawContract = typeof raw['contract'] === 'string' ? raw['contract'].trim() : '';
  if (!rawContract) return undefined;

  const provider =
    typeof raw['provider'] === 'string' && raw['provider'].trim()
      ? raw['provider'].trim()
      : undefined;
  const profileId =
    typeof raw['profileId'] === 'string' && raw['profileId'].trim()
      ? raw['profileId'].trim()
      : undefined;
  const enabled = typeof raw['enabled'] === 'boolean' ? raw['enabled'] : undefined;
  const entities = sanitizeStringArrayPreserveOrder(raw['entities']) ?? [];
  const operations = sanitizeStringArrayPreserveOrder(raw['operations']);
  const tools = sanitizeStringRecord(raw['tools']);
  const allowedWorkspaceProfiles = sanitizeStringArrayPreserveOrder(
    raw['allowedWorkspaceProfiles'],
  );

  const extra: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (KNOWN_LEDGER_BINDING_KEYS.has(key) || val === undefined) continue;
    extra[key] = cloneJsonValue(val);
  }

  return {
    contract: rawContract,
    ...(provider ? { provider } : {}),
    ...(profileId ? { profileId } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    entities,
    ...(operations !== undefined ? { operations } : {}),
    ...(tools ? { tools } : {}),
    ...(allowedWorkspaceProfiles && allowedWorkspaceProfiles.length > 0
      ? { allowedWorkspaceProfiles }
      : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

function normalizeStoredKnowledgeBinding(raw: unknown): KnowledgeBindingConfig | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const sourceId = typeof raw['sourceId'] === 'string' ? raw['sourceId'].trim() : '';
  if (!sourceId) return undefined;

  const readSpaces = sanitizeStringArrayPreserveOrder(raw['readSpaces']) ?? [];
  const writeSpaces = sanitizeStringArrayPreserveOrder(raw['writeSpaces']) ?? [];
  const enabled = typeof raw['enabled'] === 'boolean' ? raw['enabled'] : undefined;
  const allowedWorkspaceProfiles = sanitizeStringArrayPreserveOrder(
    raw['allowedWorkspaceProfiles'],
  );

  const extra: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (KNOWN_KNOWLEDGE_BINDING_KEYS.has(key) || val === undefined) continue;
    extra[key] = cloneJsonValue(val);
  }

  return {
    sourceId,
    readSpaces,
    writeSpaces,
    ...(enabled !== undefined ? { enabled } : {}),
    ...(allowedWorkspaceProfiles && allowedWorkspaceProfiles.length > 0
      ? { allowedWorkspaceProfiles }
      : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

function normalizeStoredTrackerBinding(raw: unknown): TrackerBindingConfig | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const rawContract = typeof raw['contract'] === 'string' ? raw['contract'].trim() : '';
  if (!rawContract) return undefined;

  const provider =
    typeof raw['provider'] === 'string' && raw['provider'].trim()
      ? raw['provider'].trim()
      : undefined;
  const profileId =
    typeof raw['profileId'] === 'string' && raw['profileId'].trim()
      ? raw['profileId'].trim()
      : undefined;
  const enabled = typeof raw['enabled'] === 'boolean' ? raw['enabled'] : undefined;
  const projects = (sanitizeStringArrayPreserveOrder(raw['projects']) ?? []).map((p) =>
    p.toLowerCase(),
  );
  const operations = sanitizeStringArrayPreserveOrder(raw['operations']);
  const tools = sanitizeStringRecord(raw['tools']);
  const supportsConditionalUpdate =
    typeof raw['supportsConditionalUpdate'] === 'boolean'
      ? raw['supportsConditionalUpdate']
      : undefined;
  const allowedWorkspaceProfiles = sanitizeStringArrayPreserveOrder(
    raw['allowedWorkspaceProfiles'],
  );

  const extra: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (KNOWN_TRACKER_BINDING_KEYS.has(key) || val === undefined) continue;
    extra[key] = cloneJsonValue(val);
  }

  return {
    contract: rawContract,
    ...(provider ? { provider } : {}),
    ...(profileId ? { profileId } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    projects,
    ...(operations !== undefined ? { operations } : {}),
    ...(tools ? { tools } : {}),
    ...(supportsConditionalUpdate !== undefined ? { supportsConditionalUpdate } : {}),
    ...(allowedWorkspaceProfiles && allowedWorkspaceProfiles.length > 0
      ? { allowedWorkspaceProfiles }
      : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

/**
 * Losslessly normalizes stored `capability_bindings` settings JSON, preserving unknown
 * contract versions (e.g. `ledger/v2`), unknown providers, future slots (`knowledge`, `tracker`),
 * and unrecognized fields.
 */
export function normalizeCapabilityBindingsConfig(raw: unknown): CapabilityBindingsConfig {
  if (!isPlainRecord(raw)) {
    return { ...DEFAULT_CAPABILITY_BINDINGS_CONFIG };
  }

  const version =
    typeof raw['version'] === 'number' && Number.isInteger(raw['version']) && raw['version'] >= 1
      ? raw['version']
      : CAPABILITY_BINDINGS_SCHEMA_VERSION;

  const extra: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (key === 'version' || key === 'domains' || val === undefined) continue;
    extra[key] = cloneJsonValue(val);
  }

  const domains: Record<string, DomainCapabilityBindings> = {};
  if (isPlainRecord(raw['domains'])) {
    for (const [domainRaw, domainVal] of Object.entries(raw['domains'])) {
      const domainSlug = domainRaw.trim().toLowerCase();
      if (!domainSlug || !isPlainRecord(domainVal)) continue;

      let ledger: LedgerBindingConfig | undefined;
      let knowledge: KnowledgeBindingConfig | undefined;
      let tracker: TrackerBindingConfig | undefined;
      const unknownSlots: Record<string, unknown> = {};

      for (const [slotKey, slotVal] of Object.entries(domainVal)) {
        if (slotVal === undefined) continue;
        if (slotKey === 'ledger') {
          const parsedLedger = normalizeStoredLedgerBinding(slotVal);
          if (parsedLedger) {
            ledger = parsedLedger;
          } else {
            // Preserve malformed/unusual ledger object verbatim rather than dropping it silently.
            unknownSlots['ledger'] = cloneJsonValue(slotVal);
          }
        } else if (slotKey === 'knowledge') {
          const parsedKnowledge = normalizeStoredKnowledgeBinding(slotVal);
          if (parsedKnowledge) {
            knowledge = parsedKnowledge;
          } else {
            unknownSlots['knowledge'] = cloneJsonValue(slotVal);
          }
        } else if (slotKey === 'tracker') {
          const parsedTracker = normalizeStoredTrackerBinding(slotVal);
          if (parsedTracker) {
            tracker = parsedTracker;
          } else {
            unknownSlots['tracker'] = cloneJsonValue(slotVal);
          }
        } else {
          unknownSlots[slotKey] = cloneJsonValue(slotVal);
        }
      }

      if (ledger || knowledge || tracker || Object.keys(unknownSlots).length > 0) {
        domains[domainSlug] = {
          ...(ledger ? { ledger } : {}),
          ...(knowledge ? { knowledge } : {}),
          ...(tracker ? { tracker } : {}),
          ...(Object.keys(unknownSlots).length > 0 ? { unknownSlots } : {}),
        };
      }
    }
  }

  return {
    version,
    domains,
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

function serializeLedgerBinding(binding: LedgerBindingConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...(binding.extra ? cloneJsonValue(binding.extra) : {}),
    contract: binding.contract,
  };
  if (binding.provider !== undefined) out['provider'] = binding.provider;
  if (binding.profileId !== undefined) out['profileId'] = binding.profileId;
  if (binding.enabled !== undefined) out['enabled'] = binding.enabled;
  out['entities'] = [...binding.entities];
  if (binding.operations !== undefined) out['operations'] = [...binding.operations];
  if (binding.tools !== undefined) out['tools'] = { ...binding.tools };
  if (binding.allowedWorkspaceProfiles && binding.allowedWorkspaceProfiles.length > 0) {
    out['allowedWorkspaceProfiles'] = [...binding.allowedWorkspaceProfiles];
  }
  return out;
}

function serializeKnowledgeBinding(binding: KnowledgeBindingConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...(binding.extra ? cloneJsonValue(binding.extra) : {}),
    sourceId: binding.sourceId,
    readSpaces: [...binding.readSpaces],
    writeSpaces: [...binding.writeSpaces],
  };
  if (binding.enabled !== undefined) out['enabled'] = binding.enabled;
  if (binding.allowedWorkspaceProfiles && binding.allowedWorkspaceProfiles.length > 0) {
    out['allowedWorkspaceProfiles'] = [...binding.allowedWorkspaceProfiles];
  }
  return out;
}

function serializeTrackerBinding(binding: TrackerBindingConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...(binding.extra ? cloneJsonValue(binding.extra) : {}),
    contract: binding.contract,
  };
  if (binding.provider !== undefined) out['provider'] = binding.provider;
  if (binding.profileId !== undefined) out['profileId'] = binding.profileId;
  if (binding.enabled !== undefined) out['enabled'] = binding.enabled;
  out['projects'] = [...binding.projects];
  if (binding.operations !== undefined) out['operations'] = [...binding.operations];
  if (binding.tools !== undefined) out['tools'] = { ...binding.tools };
  if (binding.supportsConditionalUpdate !== undefined) {
    out['supportsConditionalUpdate'] = binding.supportsConditionalUpdate;
  }
  if (binding.allowedWorkspaceProfiles && binding.allowedWorkspaceProfiles.length > 0) {
    out['allowedWorkspaceProfiles'] = [...binding.allowedWorkspaceProfiles];
  }
  return out;
}

/**
 * Serializes `CapabilityBindingsConfig` back to a clean settings JSON document while
 * preserving all unknown slots, unknown providers, unknown contract versions, and extra fields.
 */
export function serializeCapabilityBindingsConfig(
  config: CapabilityBindingsConfig,
): Record<string, unknown> {
  const serializedDomains: Record<string, Record<string, unknown>> = {};
  for (const domainKey of Object.keys(config.domains).sort()) {
    const entry = config.domains[domainKey];
    if (!entry) continue;
    const domainObj: Record<string, unknown> = {
      ...(entry.unknownSlots ? cloneJsonValue(entry.unknownSlots) : {}),
    };
    if (entry.knowledge) domainObj['knowledge'] = serializeKnowledgeBinding(entry.knowledge);
    if (entry.ledger) domainObj['ledger'] = serializeLedgerBinding(entry.ledger);
    if (entry.tracker) domainObj['tracker'] = serializeTrackerBinding(entry.tracker);
    if (Object.keys(domainObj).length > 0) {
      serializedDomains[domainKey] = domainObj;
    }
  }

  return {
    ...(config.extra ? cloneJsonValue(config.extra) : {}),
    version: config.version,
    domains: serializedDomains,
  };
}

export function validateSetTrackerBindingInput(
  input: SetTrackerBindingInput,
): TrackerBindingConfig {
  const contract = (input.contract ?? TRACKER_V1_CONTRACT).trim();
  const parsedContract = parseCapabilityContract(contract);
  if (!parsedContract) {
    throw new Error(
      `Invalid capability contract '${contract}'. Expected '<family>/v<major>' (e.g. 'tracker/v1').`,
    );
  }
  const provider = input.provider?.trim() || undefined;
  const profileId = input.profileId?.trim() || undefined;
  if (!provider && !profileId) {
    throw new Error("Tracker binding requires either 'provider' or 'profileId'.");
  }
  if (!Array.isArray(input.projects) || input.projects.length === 0) {
    throw new Error('Tracker binding requires at least one explicitly allowlisted project.');
  }
  const projects: string[] = [];
  const seenProjects = new Set<string>();
  for (const rawProj of input.projects) {
    const res = validateTrackerProject(rawProj);
    if (!res.ok) throw new Error(res.detail);
    if (!seenProjects.has(res.value)) {
      seenProjects.add(res.value);
      projects.push(res.value);
    }
  }

  let operations: string[] | undefined;
  if (input.operations !== undefined) {
    if (!Array.isArray(input.operations)) {
      throw new Error('Tracker binding operations must be an array.');
    }
    const opList: string[] = [];
    const seenOps = new Set<string>();
    for (const rawOp of input.operations) {
      const op = typeof rawOp === 'string' ? rawOp.trim() : '';
      if (!isTrackerOperation(op)) {
        throw new Error(
          `Invalid tracker operation '${String(rawOp)}'. Expected one of: tracker.get, tracker.create, tracker.update.`,
        );
      }
      if (!seenOps.has(op)) {
        seenOps.add(op);
        opList.push(op);
      }
    }
    operations = opList;
  }

  const tools = sanitizeStringRecord(input.tools);
  if (operations === undefined && !tools) {
    throw new Error(
      "Tracker binding requires an explicit 'operations' allowlist (or 'tools' mapping).",
    );
  }

  const allowedWorkspaceProfiles = sanitizeStringArrayPreserveOrder(
    input.allowedWorkspaceProfiles,
  );

  return {
    contract,
    ...(provider ? { provider } : {}),
    ...(profileId ? { profileId } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    projects,
    ...(operations !== undefined ? { operations } : {}),
    ...(tools ? { tools } : {}),
    ...(input.supportsConditionalUpdate !== undefined
      ? { supportsConditionalUpdate: input.supportsConditionalUpdate }
      : {}),
    ...(allowedWorkspaceProfiles && allowedWorkspaceProfiles.length > 0
      ? { allowedWorkspaceProfiles }
      : {}),
  };
}

export function buildTrackerBindingKey(domain: string, binding: TrackerBindingConfig): string {
  const target = binding.provider ?? binding.profileId ?? 'unassigned';
  return `${domain}:tracker:${target}`;
}

export function computeTrackerBindingVersion(domain: string, binding: TrackerBindingConfig): string {
  const canonicalPayload: Record<string, unknown> = {
    domain,
    slot: 'tracker',
    contract: binding.contract,
    enabled: binding.enabled !== false,
    projects: [...binding.projects].sort(),
    supportsConditionalUpdate: binding.supportsConditionalUpdate === true,
  };
  if (binding.provider !== undefined) canonicalPayload['provider'] = binding.provider;
  if (binding.profileId !== undefined) canonicalPayload['profileId'] = binding.profileId;
  if (binding.operations !== undefined) {
    canonicalPayload['operations'] = [...binding.operations].sort();
  }
  if (binding.tools !== undefined) canonicalPayload['tools'] = binding.tools;
  if (binding.allowedWorkspaceProfiles !== undefined) {
    canonicalPayload['allowedWorkspaceProfiles'] = [...binding.allowedWorkspaceProfiles].sort();
  }
  if (binding.extra !== undefined && Object.keys(binding.extra).length > 0) {
    canonicalPayload['extra'] = binding.extra;
  }
  const digest = computeCanonicalSha256(canonicalPayload);
  const hex = digest.startsWith('sha256:') ? digest.slice(7) : digest;
  return `tv1:${hex.slice(0, 32)}`;
}

export function validateSetKnowledgeBindingInput(
  input: SetKnowledgeBindingInput,
): KnowledgeBindingConfig {
  const sourceId = typeof input.sourceId === 'string' ? input.sourceId.trim().toLowerCase() : '';
  if (!sourceId || !KNOWLEDGE_SOURCE_ID_PATTERN.test(sourceId)) {
    throw new Error(
      `Invalid knowledge binding sourceId '${String(input.sourceId)}'. Expected lowercase identifier matching /^[a-z0-9][a-z0-9._-]{0,63}$/.`,
    );
  }
  if (!Array.isArray(input.readSpaces)) {
    throw new Error('Knowledge binding readSpaces must be an array of space names.');
  }
  if (!Array.isArray(input.writeSpaces)) {
    throw new Error('Knowledge binding writeSpaces must be an array of space names.');
  }
  const readSpaces = sanitizeStringArrayPreserveOrder(input.readSpaces) ?? [];
  const writeSpaces = sanitizeStringArrayPreserveOrder(input.writeSpaces) ?? [];
  const allowedWorkspaceProfiles = sanitizeStringArrayPreserveOrder(
    input.allowedWorkspaceProfiles,
  );
  return {
    sourceId,
    readSpaces,
    writeSpaces,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(allowedWorkspaceProfiles && allowedWorkspaceProfiles.length > 0
      ? { allowedWorkspaceProfiles }
      : {}),
  };
}

export function buildKnowledgeBindingKey(domain: string, binding: KnowledgeBindingConfig): string {
  return `${domain}:knowledge:${binding.sourceId}`;
}

export function computeKnowledgeBindingVersion(
  domain: string,
  binding: KnowledgeBindingConfig,
): string {
  const canonicalPayload: Record<string, unknown> = {
    domain,
    slot: 'knowledge',
    sourceId: binding.sourceId,
    enabled: binding.enabled !== false,
    readSpaces: [...binding.readSpaces].sort(),
    writeSpaces: [...binding.writeSpaces].sort(),
  };
  if (binding.allowedWorkspaceProfiles !== undefined) {
    canonicalPayload['allowedWorkspaceProfiles'] = [...binding.allowedWorkspaceProfiles].sort();
  }
  if (binding.extra !== undefined && Object.keys(binding.extra).length > 0) {
    canonicalPayload['extra'] = binding.extra;
  }
  const digest = computeCanonicalSha256(canonicalPayload);
  const hex = digest.startsWith('sha256:') ? digest.slice(7) : digest;
  return `kv1:${hex.slice(0, 32)}`;
}

export function validateSetLedgerBindingInput(input: SetLedgerBindingInput): LedgerBindingConfig {
  const contract = (input.contract ?? LEDGER_V1_CONTRACT).trim();
  const parsedContract = parseCapabilityContract(contract);
  if (!parsedContract) {
    throw new Error(
      `Invalid capability contract '${contract}'. Expected '<family>/v<major>' (e.g. 'ledger/v1').`,
    );
  }

  const provider = input.provider?.trim() || undefined;
  const profileId = input.profileId?.trim() || undefined;
  if (!provider && !profileId) {
    throw new Error("Ledger binding requires either 'provider' (e.g. 'local-sqlite') or 'profileId'.");
  }

  if (!Array.isArray(input.entities) || input.entities.length === 0) {
    throw new Error('Ledger binding requires at least one explicitly allowlisted entity.');
  }
  const entities: string[] = [];
  const seenEntities = new Set<string>();
  for (const rawEntity of input.entities) {
    const res = validateLedgerEntity(rawEntity);
    if (!res.ok) {
      throw new Error(res.detail);
    }
    if (!seenEntities.has(res.value)) {
      seenEntities.add(res.value);
      entities.push(res.value);
    }
  }

  let operations: string[] | undefined;
  if (input.operations !== undefined) {
    if (!Array.isArray(input.operations)) {
      throw new Error('Ledger binding operations must be an array of operation names.');
    }
    const opList: string[] = [];
    const seenOps = new Set<string>();
    for (const rawOp of input.operations) {
      const op = typeof rawOp === 'string' ? rawOp.trim() : '';
      if (!isLedgerOperation(op)) {
        throw new Error(
          `Invalid ledger operation '${String(rawOp)}'. Expected one of: ledger.get, ledger.history, ledger.append.`,
        );
      }
      if (!seenOps.has(op)) {
        seenOps.add(op);
        opList.push(op);
      }
    }
    operations = opList;
  }

  const tools = sanitizeStringRecord(input.tools);
  if (operations === undefined && !tools) {
    throw new Error(
      "Ledger binding requires an explicit 'operations' allowlist (or 'tools' mapping).",
    );
  }

  const allowedWorkspaceProfiles = sanitizeStringArrayPreserveOrder(
    input.allowedWorkspaceProfiles,
  );

  return {
    contract,
    ...(provider ? { provider } : {}),
    ...(profileId ? { profileId } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    entities,
    ...(operations !== undefined ? { operations } : {}),
    ...(tools ? { tools } : {}),
    ...(allowedWorkspaceProfiles && allowedWorkspaceProfiles.length > 0
      ? { allowedWorkspaceProfiles }
      : {}),
  };
}

/**
 * Stable binding key for a domain's ledger binding (`<domain>:ledger:<providerOrProfile>`).
 */
export function buildLedgerBindingKey(domain: string, binding: LedgerBindingConfig): string {
  const target = binding.provider ?? binding.profileId ?? 'unassigned';
  return `${domain}:ledger:${target}`;
}

/**
 * Computes a deterministic canonical `bindingVersion` (`bv1:<32-hex>`) from the normalized
 * binding definition. Key order and allowlist array order do not perturb the version, while
 * any semantic change to contract, provider, profileId, enabled state, entities, operations,
 * tools, or allowedWorkspaceProfiles produces a distinct version.
 */
export function computeLedgerBindingVersion(domain: string, binding: LedgerBindingConfig): string {
  const canonicalPayload: Record<string, unknown> = {
    domain,
    slot: 'ledger',
    contract: binding.contract,
    enabled: binding.enabled !== false,
    entities: [...binding.entities].sort(),
  };
  if (binding.provider !== undefined) canonicalPayload['provider'] = binding.provider;
  if (binding.profileId !== undefined) canonicalPayload['profileId'] = binding.profileId;
  if (binding.operations !== undefined) {
    canonicalPayload['operations'] = [...binding.operations].sort();
  }
  if (binding.tools !== undefined) {
    canonicalPayload['tools'] = binding.tools;
  }
  if (binding.allowedWorkspaceProfiles !== undefined) {
    canonicalPayload['allowedWorkspaceProfiles'] = [...binding.allowedWorkspaceProfiles].sort();
  }
  if (binding.extra !== undefined && Object.keys(binding.extra).length > 0) {
    canonicalPayload['extra'] = binding.extra;
  }
  const digest = computeCanonicalSha256(canonicalPayload);
  const hex = digest.startsWith('sha256:') ? digest.slice(7) : digest;
  return `bv1:${hex.slice(0, 32)}`;
}

export type ResolveLedgerBindingFailureCode =
  | 'INVALID_DOMAIN'
  | 'INVALID_ENTITY'
  | 'BINDING_NOT_CONFIGURED'
  | 'BINDING_DISABLED'
  | 'UNSUPPORTED_CONTRACT'
  | 'PROVIDER_UNAVAILABLE'
  | 'CONTRACT_DESCRIPTOR_MISMATCH'
  | 'MCP_PROFILE_NOT_FOUND'
  | 'MCP_PROFILE_DISABLED'
  | 'MCP_PROFILE_DOMAIN_MISMATCH'
  | 'MCP_TOOL_UNMAPPED'
  | 'MCP_TOOL_NOT_ALLOWLISTED'
  | 'MCP_TOOL_AMBIGUOUS'
  | 'MCP_TOOL_SENSITIVE'
  | 'WORKSPACE_TRUST_VIOLATION'
  | 'UNAPPROVED_WORKSPACE_PROFILE'
  | 'ENTITY_NOT_ALLOWED'
  | 'OPERATION_UNSUPPORTED'
  | 'OPERATION_NOT_ALLOWED'
  | 'ROLE_READ_ONLY';

export interface ResolvedMcpLedgerTarget {
  readonly profileId: string;
  readonly serverId: string;
  readonly toolName: string;
}

export type ResolveLedgerBindingResult =
  | {
      readonly ok: true;
      readonly domain: string;
      readonly binding: LedgerBindingConfig;
      readonly bindingKey: string;
      readonly bindingVersion: string;
      readonly providerId: string;
      readonly descriptor: LedgerAdapterDescriptor;
      readonly effectiveOperations: readonly LedgerOperation[];
      readonly mcpTarget?: ResolvedMcpLedgerTarget;
    }
  | {
      readonly ok: false;
      readonly reason: CapabilityReadFailureReason;
      readonly code: ResolveLedgerBindingFailureCode;
      readonly detail: string;
    };

export interface ResolveLedgerBindingInput {
  readonly domain: string;
  readonly entity?: string;
  readonly operation: LedgerOperation;
  readonly role: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
}

export type KnowledgeBindingOperation = 'search' | 'read' | 'write' | 'listSpaces';

export type ResolveKnowledgeBindingFailureCode =
  | 'INVALID_DOMAIN'
  | 'BINDING_NOT_CONFIGURED'
  | 'BINDING_DISABLED'
  | 'WORKSPACE_TRUST_VIOLATION'
  | 'UNAPPROVED_WORKSPACE_PROFILE'
  | 'SOURCE_NOT_ALLOWED'
  | 'ROLE_READ_ONLY'
  | 'WRITE_NOT_ALLOWED'
  | 'SPACE_NOT_ALLOWED'
  | 'SPACE_REQUIRED';

export interface ResolveKnowledgeBindingInput {
  readonly domain: string;
  readonly operation: KnowledgeBindingOperation;
  readonly role: CapabilityActorRole;
  readonly sourceId?: string;
  readonly space?: string;
  readonly spaces?: readonly string[];
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
}

export type ResolveKnowledgeBindingResult =
  | {
      readonly ok: true;
      readonly domain: string;
      readonly binding: KnowledgeBindingConfig;
      readonly bindingKey: string;
      readonly bindingVersion: string;
      readonly sourceId: string;
      readonly allowedSpaces: readonly string[];
      readonly effectiveSpaces: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: CapabilityReadFailureReason;
      readonly code: ResolveKnowledgeBindingFailureCode;
      readonly detail: string;
    };

export type ResolveTrackerBindingFailureCode =
  | 'INVALID_DOMAIN'
  | 'INVALID_PROJECT'
  | 'BINDING_NOT_CONFIGURED'
  | 'BINDING_DISABLED'
  | 'UNSUPPORTED_CONTRACT'
  | 'PROVIDER_UNAVAILABLE'
  | 'CONTRACT_DESCRIPTOR_MISMATCH'
  | 'CONDITIONAL_UPDATE_UNSUPPORTED'
  | 'MCP_PROFILE_NOT_FOUND'
  | 'MCP_PROFILE_DISABLED'
  | 'MCP_PROFILE_DOMAIN_MISMATCH'
  | 'MCP_TOOL_UNMAPPED'
  | 'MCP_TOOL_NOT_ALLOWLISTED'
  | 'MCP_TOOL_AMBIGUOUS'
  | 'MCP_TOOL_SENSITIVE'
  | 'WORKSPACE_TRUST_VIOLATION'
  | 'UNAPPROVED_WORKSPACE_PROFILE'
  | 'PROJECT_NOT_ALLOWED'
  | 'PROJECT_AMBIGUOUS'
  | 'OPERATION_UNSUPPORTED'
  | 'OPERATION_NOT_ALLOWED'
  | 'ROLE_READ_ONLY';

export interface ResolveTrackerBindingInput {
  readonly domain: string;
  readonly project?: string;
  readonly operation: TrackerOperation;
  readonly role: CapabilityActorRole;
  readonly workspaceRequest?: WorkspaceCapabilityRequest;
}

export type ResolveTrackerBindingResult =
  | {
      readonly ok: true;
      readonly domain: string;
      readonly binding: TrackerBindingConfig;
      readonly bindingKey: string;
      readonly bindingVersion: string;
      readonly providerId: string;
      readonly descriptor: TrackerAdapterDescriptor;
      readonly effectiveOperations: readonly TrackerOperation[];
      readonly resolvedProject?: string;
      readonly mcpTarget?: ResolvedMcpLedgerTarget;
    }
  | {
      readonly ok: false;
      readonly reason: CapabilityReadFailureReason;
      readonly code: ResolveTrackerBindingFailureCode;
      readonly detail: string;
    };

export interface CapabilityBindingResolverOptions {
  readonly externalMcpConfig?: ExternalMcpConfig;
  readonly trackerDescriptors?: readonly TrackerAdapterDescriptor[];
}

function matchesMcpDomainScope(
  domains: readonly string[] | undefined,
  domainSlug: string,
): boolean {
  if (!domains || domains.length === 0) return true;
  return domains.some((d) => d.trim().toLowerCase() === domainSlug);
}

/**
 * Resolves the single unambiguous enabled external MCP server + tool mapped by a trusted
 * MCP profile and a ledger binding's `tools[op]` map. Fails closed on missing profile,
 * domain mismatch, unmapped operation, missing server allowlist, sensitive tool, or ambiguity.
 */
export function resolveMcpProfileToolTarget(input: {
  readonly externalMcpConfig: ExternalMcpConfig;
  readonly profileId: string;
  readonly domain: string;
  readonly toolName: string;
}):
  | {
      readonly ok: true;
      readonly profile: ExternalMcpProfileConfig;
      readonly server: ExternalMcpServerConfig;
      readonly toolName: string;
    }
  | {
      readonly ok: false;
      readonly reason: CapabilityReadFailureReason;
      readonly code:
        | 'MCP_PROFILE_NOT_FOUND'
        | 'MCP_PROFILE_DISABLED'
        | 'MCP_PROFILE_DOMAIN_MISMATCH'
        | 'MCP_TOOL_NOT_ALLOWLISTED'
        | 'MCP_TOOL_AMBIGUOUS'
        | 'MCP_TOOL_SENSITIVE';
      readonly detail: string;
    } {
  const targetProfileId = input.profileId.trim().toLowerCase();
  const profile = input.externalMcpConfig.profiles.find(
    (p) => p.id.toLowerCase() === targetProfileId,
  );
  if (!profile) {
    return {
      ok: false,
      reason: 'unavailable',
      code: 'MCP_PROFILE_NOT_FOUND',
      detail: `Trusted external MCP profile '${input.profileId}' is not configured.`,
    };
  }
  if (!profile.enabled) {
    return {
      ok: false,
      reason: 'denied',
      code: 'MCP_PROFILE_DISABLED',
      detail: `External MCP profile '${profile.id}' is disabled.`,
    };
  }
  if (!matchesMcpDomainScope(profile.domains, input.domain)) {
    return {
      ok: false,
      reason: 'denied',
      code: 'MCP_PROFILE_DOMAIN_MISMATCH',
      detail: `External MCP profile '${profile.id}' is not scoped for domain '${input.domain}'.`,
    };
  }

  const toolName = input.toolName.trim();
  if (isSensitiveExternalReadTool(toolName)) {
    return {
      ok: false,
      reason: 'denied',
      code: 'MCP_TOOL_SENSITIVE',
      detail: `Bound MCP tool '${toolName}' is blocked by the sensitive read-tool denylist.`,
    };
  }

  const matchingServers: ExternalMcpServerConfig[] = [];
  for (const [serverId, profileTools] of Object.entries(profile.serverTools)) {
    if (!profileTools.includes(toolName)) continue;
    const server = input.externalMcpConfig.servers.find(
      (s) => s.id.toLowerCase() === serverId.toLowerCase(),
    );
    if (!server || !server.enabled) continue;
    if (!matchesMcpDomainScope(server.domains, input.domain)) continue;
    if (server.denyTools?.includes(toolName)) continue;
    matchingServers.push(server);
  }

  if (matchingServers.length === 0) {
    return {
      ok: false,
      reason: 'denied',
      code: 'MCP_TOOL_NOT_ALLOWLISTED',
      detail: `MCP tool '${toolName}' is not allowlisted on any enabled server in profile '${profile.id}' for domain '${input.domain}'.`,
    };
  }
  if (matchingServers.length > 1) {
    return {
      ok: false,
      reason: 'denied',
      code: 'MCP_TOOL_AMBIGUOUS',
      detail: `MCP tool '${toolName}' matches multiple servers (${matchingServers.map((s) => s.id).join(', ')}) in profile '${profile.id}'; destination must be unambiguous.`,
    };
  }

  return {
    ok: true,
    profile,
    server: matchingServers[0]!,
    toolName,
  };
}

/**
 * Collects raw `${serverId}:${toolName}` identifiers bound to capability operations for a
 * domain so `ExternalMcpPlugin` suppresses raw `ext_<serverId>__<toolName>` aliases that
 * would otherwise bypass capability resource/entity checks (ADR 0024).
 */
export function collectBoundRawMcpToolsForDomain(
  capabilityConfig: CapabilityBindingsConfig,
  externalMcpConfig: ExternalMcpConfig,
  domainSlug: string,
): ReadonlySet<string> {
  const excluded = new Set<string>();
  const normalizedDomain = domainSlug.trim().toLowerCase();
  if (!normalizedDomain) return excluded;

  const domainBindings = capabilityConfig.domains[normalizedDomain];
  if (!domainBindings) return excluded;

  const collectFromSlot = (
    slot: { readonly enabled?: boolean; readonly profileId?: string; readonly tools?: Readonly<Record<string, string>> } | undefined,
  ) => {
    if (!slot || slot.enabled === false || !slot.profileId || !slot.tools) return;
    const profile = externalMcpConfig.profiles.find(
      (p) => p.id.toLowerCase() === slot.profileId!.toLowerCase(),
    );
    if (!profile) return;
    for (const mappedToolName of Object.values(slot.tools)) {
      const cleanTool = mappedToolName.trim();
      if (!cleanTool) continue;
      for (const [serverId, profileTools] of Object.entries(profile.serverTools)) {
        if (profileTools.includes(cleanTool)) {
          excluded.add(`${serverId.toLowerCase()}:${cleanTool}`);
        }
      }
    }
  };

  collectFromSlot(domainBindings.ledger);
  collectFromSlot(domainBindings.tracker);
  return excluded;
}

function validateWorkspaceCapabilityRequest(
  workspaceRequest: WorkspaceCapabilityRequest | undefined,
):
  | { readonly ok: true; readonly requestedProfileId?: string }
  | { readonly ok: false; readonly detail: string } {
  if (workspaceRequest === undefined) {
    return { ok: true };
  }
  if (!isPlainRecord(workspaceRequest)) {
    return {
      ok: false,
      detail:
        'Workspace capability request must be a plain object containing only an approved profileId.',
    };
  }
  for (const [key, val] of Object.entries(workspaceRequest)) {
    if (val === undefined) continue;
    if (key !== 'profileId' || FORBIDDEN_WORKSPACE_OVERRIDE_KEYS.has(key)) {
      return {
        ok: false,
        detail: `Workspace request cannot supply '${key}': destinations, commands, credentials, grants, and tier overrides must come from trusted global settings.`,
      };
    }
  }
  const requestedProfileId =
    typeof workspaceRequest.profileId === 'string' && workspaceRequest.profileId.trim()
      ? workspaceRequest.profileId.trim()
      : undefined;
  return {
    ok: true,
    ...(requestedProfileId ? { requestedProfileId } : {}),
  };
}

/**
 * Pure, side-effect-free resolver enforcing ADR 0024 trust boundaries:
 * domain isolation, exact contract major, provider descriptor match, MCP profile allowlist
 * intersection, workspace profile constraints, entity/space allowlists, operation allowlist
 * intersection, and role write restrictions.
 */
export class CapabilityBindingResolver {
  private readonly descriptorsByProvider: ReadonlyMap<string, LedgerAdapterDescriptor>;
  private readonly trackerDescriptorsByProvider: ReadonlyMap<string, TrackerAdapterDescriptor>;
  private readonly externalMcpConfig: ExternalMcpConfig | undefined;

  constructor(
    private readonly config: CapabilityBindingsConfig,
    descriptors: readonly LedgerAdapterDescriptor[],
    options?: CapabilityBindingResolverOptions,
  ) {
    const map = new Map<string, LedgerAdapterDescriptor>();
    for (const desc of descriptors) {
      map.set(desc.providerId, desc);
    }
    this.descriptorsByProvider = map;

    const trackerMap = new Map<string, TrackerAdapterDescriptor>();
    for (const desc of options?.trackerDescriptors ?? []) {
      trackerMap.set(desc.providerId, desc);
    }
    this.trackerDescriptorsByProvider = trackerMap;
    this.externalMcpConfig = options?.externalMcpConfig;
  }

  private getBindingAllowedOperations(binding: LedgerBindingConfig): readonly LedgerOperation[] {
    const sourceOps =
      binding.operations !== undefined
        ? binding.operations
        : binding.tools
          ? Object.keys(binding.tools)
          : [];
    const allowed: LedgerOperation[] = [];
    const seen = new Set<LedgerOperation>();
    for (const op of sourceOps) {
      if (isLedgerOperation(op) && !seen.has(op)) {
        seen.add(op);
        allowed.push(op);
      }
    }
    return allowed;
  }

  resolveLedger(input: ResolveLedgerBindingInput): ResolveLedgerBindingResult {
    const rawDomain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
    if (!rawDomain || !DOMAIN_SLUG_PATTERN.test(rawDomain)) {
      return {
        ok: false,
        reason: 'invalid',
        code: 'INVALID_DOMAIN',
        detail: `Invalid capability domain '${String(input.domain)}'.`,
      };
    }

    // 1. Validate workspace trust boundary BEFORE trusting any workspace hint.
    const workspaceCheck = validateWorkspaceCapabilityRequest(input.workspaceRequest);
    if (!workspaceCheck.ok) {
      return {
        ok: false,
        reason: 'denied',
        code: 'WORKSPACE_TRUST_VIOLATION',
        detail: workspaceCheck.detail,
      };
    }

    // 2. Domain lookup — never silently fall back to another domain.
    const domainEntry = this.config.domains[rawDomain];
    const binding = domainEntry?.ledger;
    if (!binding) {
      return {
        ok: false,
        reason: 'missing',
        code: 'BINDING_NOT_CONFIGURED',
        detail: `No ledger capability binding configured for domain '${rawDomain}'.`,
      };
    }

    // 3. Enabled check.
    if (binding.enabled === false) {
      return {
        ok: false,
        reason: 'denied',
        code: 'BINDING_DISABLED',
        detail: `Ledger capability binding for domain '${rawDomain}' is disabled.`,
      };
    }

    // 4. Workspace profile approval check (when workspace requests a specific profileId).
    const requestedProfileId = workspaceCheck.requestedProfileId;
    if (requestedProfileId) {
      const approvedProfiles = new Set<string>([
        ...(binding.profileId ? [binding.profileId] : []),
        ...(binding.allowedWorkspaceProfiles ?? []),
      ]);
      if (!approvedProfiles.has(requestedProfileId)) {
        return {
          ok: false,
          reason: 'denied',
          code: 'UNAPPROVED_WORKSPACE_PROFILE',
          detail: `Workspace profile '${requestedProfileId}' is not approved in trusted bindings for domain '${rawDomain}'.`,
        };
      }
    }

    // 5. Exact contract major check.
    if (!isExactCapabilityContract(binding.contract, LEDGER_V1_CONTRACT)) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'UNSUPPORTED_CONTRACT',
        detail: `Ledger binding for domain '${rawDomain}' declares unsupported contract '${binding.contract}'; expected '${LEDGER_V1_CONTRACT}'.`,
      };
    }

    // 6. Provider & locally approved adapter descriptor lookup.
    const explicitProviderId = binding.provider?.trim();
    const isProfileBacked =
      !explicitProviderId && Boolean(binding.profileId?.trim()) ||
      explicitProviderId === MCP_PROFILE_LEDGER_PROVIDER_ID;
    const providerId = explicitProviderId || (binding.profileId?.trim() ? MCP_PROFILE_LEDGER_PROVIDER_ID : '');
    if (!providerId) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'PROVIDER_UNAVAILABLE',
        detail: `Ledger binding for domain '${rawDomain}' has neither 'provider' nor 'profileId'.`,
      };
    }
    const descriptor = this.descriptorsByProvider.get(providerId);
    if (!descriptor) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'PROVIDER_UNAVAILABLE',
        detail: `No ledger adapter registered for provider '${providerId}'.`,
      };
    }
    if (descriptor.contract !== LEDGER_V1_CONTRACT) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'CONTRACT_DESCRIPTOR_MISMATCH',
        detail: `Adapter '${providerId}' contract '${descriptor.contract}' does not match '${LEDGER_V1_CONTRACT}'.`,
      };
    }

    // 7. Role trust boundary (workers stay read-only).
    if (input.operation === 'ledger.append' && !isCapabilityWriteAllowedRole(input.role)) {
      return {
        ok: false,
        reason: 'denied',
        code: 'ROLE_READ_ONLY',
        detail: `Role '${input.role}' is read-only for capability bindings and cannot invoke '${input.operation}'.`,
      };
    }

    // 8. Operation support + profile allowlist intersection.
    if (!descriptor.supportedOperations.includes(input.operation)) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'OPERATION_UNSUPPORTED',
        detail: `Provider '${providerId}' does not support operation '${input.operation}'.`,
      };
    }
    const bindingAllowedOps = this.getBindingAllowedOperations(binding);
    const effectiveOperations = descriptor.supportedOperations.filter((op) =>
      bindingAllowedOps.includes(op),
    );
    if (!effectiveOperations.includes(input.operation)) {
      return {
        ok: false,
        reason: 'denied',
        code: 'OPERATION_NOT_ALLOWED',
        detail: `Operation '${input.operation}' is not in the allowed operations for domain '${rawDomain}'.`,
      };
    }

    // 9. Explicit entity allowlist enforcement (when operation targets an entity).
    if (input.entity !== undefined) {
      const entityCheck = validateLedgerEntity(input.entity);
      if (!entityCheck.ok) {
        return {
          ok: false,
          reason: 'invalid',
          code: 'INVALID_ENTITY',
          detail: entityCheck.detail,
        };
      }
      if (!binding.entities.includes(entityCheck.value)) {
        return {
          ok: false,
          reason: 'denied',
          code: 'ENTITY_NOT_ALLOWED',
          detail: `Entity '${entityCheck.value}' is not in the allowed entities for domain '${rawDomain}'.`,
        };
      }
    }

    // 10. Trusted MCP profile & tool mapping validation (for profile-backed bindings).
    let mcpTarget: ResolvedMcpLedgerTarget | undefined;
    if (isProfileBacked) {
      const profileId = binding.profileId?.trim();
      const mappedToolName = binding.tools?.[input.operation]?.trim();
      if (!profileId || !mappedToolName) {
        return {
          ok: false,
          reason: 'unsupported',
          code: 'MCP_TOOL_UNMAPPED',
          detail: `MCP ledger binding for domain '${rawDomain}' does not map operation '${input.operation}' to a tool.`,
        };
      }
      if (this.externalMcpConfig) {
        const targetCheck = resolveMcpProfileToolTarget({
          externalMcpConfig: this.externalMcpConfig,
          profileId,
          domain: rawDomain,
          toolName: mappedToolName,
        });
        if (!targetCheck.ok) {
          return {
            ok: false,
            reason: targetCheck.reason,
            code: targetCheck.code,
            detail: targetCheck.detail,
          };
        }
        mcpTarget = {
          profileId: targetCheck.profile.id,
          serverId: targetCheck.server.id,
          toolName: targetCheck.toolName,
        };
      }
    }

    return {
      ok: true,
      domain: rawDomain,
      binding,
      bindingKey: buildLedgerBindingKey(rawDomain, binding),
      bindingVersion: computeLedgerBindingVersion(rawDomain, binding),
      providerId,
      descriptor,
      effectiveOperations,
      ...(mcpTarget ? { mcpTarget } : {}),
    };
  }

  resolveKnowledge(input: ResolveKnowledgeBindingInput): ResolveKnowledgeBindingResult {
    const rawDomain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
    if (!rawDomain || !DOMAIN_SLUG_PATTERN.test(rawDomain)) {
      return {
        ok: false,
        reason: 'invalid',
        code: 'INVALID_DOMAIN',
        detail: `Invalid capability domain '${String(input.domain)}'.`,
      };
    }

    const workspaceCheck = validateWorkspaceCapabilityRequest(input.workspaceRequest);
    if (!workspaceCheck.ok) {
      return {
        ok: false,
        reason: 'denied',
        code: 'WORKSPACE_TRUST_VIOLATION',
        detail: workspaceCheck.detail,
      };
    }

    const binding = this.config.domains[rawDomain]?.knowledge;
    if (!binding) {
      return {
        ok: false,
        reason: 'missing',
        code: 'BINDING_NOT_CONFIGURED',
        detail: `No knowledge capability binding configured for domain '${rawDomain}'.`,
      };
    }

    if (binding.enabled === false) {
      return {
        ok: false,
        reason: 'denied',
        code: 'BINDING_DISABLED',
        detail: `Knowledge capability binding for domain '${rawDomain}' is disabled.`,
      };
    }

    if (workspaceCheck.requestedProfileId) {
      const approved = new Set<string>(binding.allowedWorkspaceProfiles ?? []);
      if (!approved.has(workspaceCheck.requestedProfileId)) {
        return {
          ok: false,
          reason: 'denied',
          code: 'UNAPPROVED_WORKSPACE_PROFILE',
          detail: `Workspace profile '${workspaceCheck.requestedProfileId}' is not approved for knowledge binding in domain '${rawDomain}'.`,
        };
      }
    }

    if (input.sourceId?.trim()) {
      const requestedSource = input.sourceId.trim().toLowerCase();
      if (requestedSource !== binding.sourceId.toLowerCase()) {
        return {
          ok: false,
          reason: 'denied',
          code: 'SOURCE_NOT_ALLOWED',
          detail: `Knowledge source '${input.sourceId}' is not allowed in domain '${rawDomain}' (bound source: '${binding.sourceId}').`,
        };
      }
    }

    if (input.operation === 'write') {
      if (!isCapabilityWriteAllowedRole(input.role)) {
        return {
          ok: false,
          reason: 'denied',
          code: 'ROLE_READ_ONLY',
          detail: `Role '${input.role}' cannot write to bound knowledge source '${binding.sourceId}'.`,
        };
      }
      if (binding.writeSpaces.length === 0) {
        return {
          ok: false,
          reason: 'denied',
          code: 'WRITE_NOT_ALLOWED',
          detail: `Knowledge binding for domain '${rawDomain}' has no writable spaces (writeSpaces is empty).`,
        };
      }
      const requestedSpace = input.space?.trim();
      if (requestedSpace) {
        if (!binding.writeSpaces.includes(requestedSpace)) {
          return {
            ok: false,
            reason: 'denied',
            code: 'SPACE_NOT_ALLOWED',
            detail: `Space '${requestedSpace}' is not in writeSpaces [${binding.writeSpaces.join(', ')}] for domain '${rawDomain}'.`,
          };
        }
        return {
          ok: true,
          domain: rawDomain,
          binding,
          bindingKey: buildKnowledgeBindingKey(rawDomain, binding),
          bindingVersion: computeKnowledgeBindingVersion(rawDomain, binding),
          sourceId: binding.sourceId,
          allowedSpaces: binding.writeSpaces,
          effectiveSpaces: [requestedSpace],
        };
      }
      if (binding.writeSpaces.length > 1) {
        return {
          ok: false,
          reason: 'invalid',
          code: 'SPACE_REQUIRED',
          detail: `Knowledge binding for domain '${rawDomain}' allows multiple writeSpaces (${binding.writeSpaces.join(', ')}); specify an explicit space.`,
        };
      }
      return {
        ok: true,
        domain: rawDomain,
        binding,
        bindingKey: buildKnowledgeBindingKey(rawDomain, binding),
        bindingVersion: computeKnowledgeBindingVersion(rawDomain, binding),
        sourceId: binding.sourceId,
        allowedSpaces: binding.writeSpaces,
        effectiveSpaces: [binding.writeSpaces[0]!],
      };
    }

    // Read / search / listSpaces
    const allowedSpaces = binding.readSpaces;
    const requestedSpaces: string[] = [];
    if (input.space?.trim()) {
      requestedSpaces.push(input.space.trim());
    }
    if (input.spaces && input.spaces.length > 0) {
      for (const sp of input.spaces) {
        const clean = sp.trim();
        if (clean && !requestedSpaces.includes(clean)) {
          requestedSpaces.push(clean);
        }
      }
    }

    if (requestedSpaces.length > 0) {
      for (const sp of requestedSpaces) {
        if (!allowedSpaces.includes(sp)) {
          return {
            ok: false,
            reason: 'denied',
            code: 'SPACE_NOT_ALLOWED',
            detail: `Space '${sp}' is not in readSpaces [${allowedSpaces.join(', ')}] for domain '${rawDomain}'.`,
          };
        }
      }
      if (input.operation === 'read' && requestedSpaces.length > 1) {
        return {
          ok: false,
          reason: 'invalid',
          code: 'SPACE_REQUIRED',
          detail: `Knowledge read in domain '${rawDomain}' requires a single explicit space (received: ${requestedSpaces.join(', ')}).`,
        };
      }
    } else if (input.operation !== 'listSpaces' && allowedSpaces.length === 0) {
      return {
        ok: false,
        reason: 'denied',
        code: 'SPACE_NOT_ALLOWED',
        detail: `Knowledge binding for domain '${rawDomain}' has no readable spaces (readSpaces is empty).`,
      };
    } else if (input.operation === 'read' && allowedSpaces.length > 1) {
      return {
        ok: false,
        reason: 'invalid',
        code: 'SPACE_REQUIRED',
        detail: `Knowledge binding for domain '${rawDomain}' allows multiple readSpaces (${allowedSpaces.join(', ')}); specify an explicit space for read.`,
      };
    }

    return {
      ok: true,
      domain: rawDomain,
      binding,
      bindingKey: buildKnowledgeBindingKey(rawDomain, binding),
      bindingVersion: computeKnowledgeBindingVersion(rawDomain, binding),
      sourceId: binding.sourceId,
      allowedSpaces,
      effectiveSpaces: requestedSpaces.length > 0 ? requestedSpaces : allowedSpaces,
    };
  }

  private getTrackerBindingAllowedOperations(
    binding: TrackerBindingConfig,
  ): readonly TrackerOperation[] {
    const sourceOps =
      binding.operations !== undefined
        ? binding.operations
        : binding.tools
          ? Object.keys(binding.tools)
          : [];
    const allowed: TrackerOperation[] = [];
    const seen = new Set<TrackerOperation>();
    for (const op of sourceOps) {
      if (isTrackerOperation(op) && !seen.has(op)) {
        seen.add(op);
        allowed.push(op);
      }
    }
    return allowed;
  }

  resolveTracker(input: ResolveTrackerBindingInput): ResolveTrackerBindingResult {
    const rawDomain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
    if (!rawDomain || !DOMAIN_SLUG_PATTERN.test(rawDomain)) {
      return {
        ok: false,
        reason: 'invalid',
        code: 'INVALID_DOMAIN',
        detail: `Invalid capability domain '${String(input.domain)}'.`,
      };
    }

    const workspaceCheck = validateWorkspaceCapabilityRequest(input.workspaceRequest);
    if (!workspaceCheck.ok) {
      return {
        ok: false,
        reason: 'denied',
        code: 'WORKSPACE_TRUST_VIOLATION',
        detail: workspaceCheck.detail,
      };
    }

    const binding = this.config.domains[rawDomain]?.tracker;
    if (!binding) {
      return {
        ok: false,
        reason: 'missing',
        code: 'BINDING_NOT_CONFIGURED',
        detail: `No tracker capability binding configured for domain '${rawDomain}'.`,
      };
    }

    if (binding.enabled === false) {
      return {
        ok: false,
        reason: 'denied',
        code: 'BINDING_DISABLED',
        detail: `Tracker capability binding for domain '${rawDomain}' is disabled.`,
      };
    }

    const requestedProfileId = workspaceCheck.requestedProfileId;
    if (requestedProfileId) {
      const approvedProfiles = new Set<string>([
        ...(binding.profileId ? [binding.profileId] : []),
        ...(binding.allowedWorkspaceProfiles ?? []),
      ]);
      if (!approvedProfiles.has(requestedProfileId)) {
        return {
          ok: false,
          reason: 'denied',
          code: 'UNAPPROVED_WORKSPACE_PROFILE',
          detail: `Workspace profile '${requestedProfileId}' is not approved for tracker binding in domain '${rawDomain}'.`,
        };
      }
    }

    if (!isExactCapabilityContract(binding.contract, TRACKER_V1_CONTRACT)) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'UNSUPPORTED_CONTRACT',
        detail: `Tracker binding for domain '${rawDomain}' declares unsupported contract '${binding.contract}'; expected '${TRACKER_V1_CONTRACT}'.`,
      };
    }

    const explicitProviderId = binding.provider?.trim();
    const isProfileBacked =
      (!explicitProviderId && Boolean(binding.profileId?.trim())) ||
      explicitProviderId === MCP_PROFILE_TRACKER_PROVIDER_ID;
    const providerId =
      explicitProviderId || (binding.profileId?.trim() ? MCP_PROFILE_TRACKER_PROVIDER_ID : '');
    if (!providerId) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'PROVIDER_UNAVAILABLE',
        detail: `Tracker binding for domain '${rawDomain}' has neither 'provider' nor 'profileId'.`,
      };
    }

    const descriptor = this.trackerDescriptorsByProvider.get(providerId);
    if (!descriptor) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'PROVIDER_UNAVAILABLE',
        detail: `No tracker adapter registered for provider '${providerId}'.`,
      };
    }
    const descValid = validateTrackerAdapterDescriptor(descriptor);
    if (!descValid.ok) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'CONTRACT_DESCRIPTOR_MISMATCH',
        detail: descValid.detail,
      };
    }

    // Role trust boundary: workers stay strictly read-only.
    if (
      (input.operation === 'tracker.create' || input.operation === 'tracker.update') &&
      !isCapabilityWriteAllowedRole(input.role)
    ) {
      return {
        ok: false,
        reason: 'denied',
        code: 'ROLE_READ_ONLY',
        detail: `Role '${input.role}' is read-only for tracker bindings and cannot invoke '${input.operation}'.`,
      };
    }

    // Conditional update gating: tracker.update requires explicit supportsConditionalUpdate.
    if (input.operation === 'tracker.update') {
      if (!descriptor.supportsConditionalUpdate) {
        return {
          ok: false,
          reason: 'unsupported',
          code: 'CONDITIONAL_UPDATE_UNSUPPORTED',
          detail: `Tracker provider '${providerId}' does not support conditional updates and cannot perform 'tracker.update'.`,
        };
      }
      if (isProfileBacked && binding.supportsConditionalUpdate !== true) {
        return {
          ok: false,
          reason: 'unsupported',
          code: 'CONDITIONAL_UPDATE_UNSUPPORTED',
          detail: `MCP tracker binding for domain '${rawDomain}' does not declare supportsConditionalUpdate=true.`,
        };
      }
    }

    if (!descriptor.supportedOperations.includes(input.operation)) {
      return {
        ok: false,
        reason: 'unsupported',
        code: 'OPERATION_UNSUPPORTED',
        detail: `Tracker provider '${providerId}' does not support operation '${input.operation}'.`,
      };
    }

    const bindingAllowedOps = this.getTrackerBindingAllowedOperations(binding);
    const effectiveOperations = descriptor.supportedOperations.filter((op) => {
      if (!bindingAllowedOps.includes(op)) return false;
      if (op === 'tracker.update' && !descriptor.supportsConditionalUpdate) return false;
      if (op === 'tracker.update' && isProfileBacked && binding.supportsConditionalUpdate !== true) {
        return false;
      }
      return true;
    });
    if (!effectiveOperations.includes(input.operation)) {
      return {
        ok: false,
        reason: 'denied',
        code: 'OPERATION_NOT_ALLOWED',
        detail: `Operation '${input.operation}' is not allowed in tracker binding for domain '${rawDomain}'.`,
      };
    }

    // Unambiguous project resolution (never infer from issue text).
    let resolvedProject: string | undefined;
    if (input.project !== undefined) {
      const projCheck = validateTrackerProject(input.project);
      if (!projCheck.ok) {
        return {
          ok: false,
          reason: 'invalid',
          code: 'INVALID_PROJECT',
          detail: projCheck.detail,
        };
      }
      if (!binding.projects.includes(projCheck.value)) {
        return {
          ok: false,
          reason: 'denied',
          code: 'PROJECT_NOT_ALLOWED',
          detail: `Project '${projCheck.value}' is not in allowed projects [${binding.projects.join(', ')}] for domain '${rawDomain}'.`,
        };
      }
      resolvedProject = projCheck.value;
    } else if (input.operation === 'tracker.create') {
      if (binding.projects.length === 1) {
        resolvedProject = binding.projects[0]!;
      } else {
        return {
          ok: false,
          reason: 'invalid',
          code: 'PROJECT_AMBIGUOUS',
          detail: `Tracker binding for domain '${rawDomain}' allows multiple projects (${binding.projects.join(', ')}); specify an explicit project before approval (never infer from issue text).`,
        };
      }
    } else if (binding.projects.length === 1) {
      resolvedProject = binding.projects[0]!;
    }

    let mcpTarget: ResolvedMcpLedgerTarget | undefined;
    if (isProfileBacked) {
      const profileId = binding.profileId?.trim();
      const mappedToolName = binding.tools?.[input.operation]?.trim();
      if (!profileId || !mappedToolName) {
        return {
          ok: false,
          reason: 'unsupported',
          code: 'MCP_TOOL_UNMAPPED',
          detail: `MCP tracker binding for domain '${rawDomain}' does not map operation '${input.operation}' to a tool.`,
        };
      }
      if (this.externalMcpConfig) {
        const targetCheck = resolveMcpProfileToolTarget({
          externalMcpConfig: this.externalMcpConfig,
          profileId,
          domain: rawDomain,
          toolName: mappedToolName,
        });
        if (!targetCheck.ok) {
          return {
            ok: false,
            reason: targetCheck.reason,
            code: targetCheck.code,
            detail: targetCheck.detail,
          };
        }
        mcpTarget = {
          profileId: targetCheck.profile.id,
          serverId: targetCheck.server.id,
          toolName: targetCheck.toolName,
        };
      }
    }

    return {
      ok: true,
      domain: rawDomain,
      binding,
      bindingKey: buildTrackerBindingKey(rawDomain, binding),
      bindingVersion: computeTrackerBindingVersion(rawDomain, binding),
      providerId,
      descriptor,
      effectiveOperations,
      ...(resolvedProject ? { resolvedProject } : {}),
      ...(mcpTarget ? { mcpTarget } : {}),
    };
  }
}

import { redactCapabilityText } from './capability-contracts.js';
import { redactPermissionSummary } from './permission-policy.js';

export const LIFECYCLE_HOOKS_SETTING_KEY = 'lifecycle_hooks' as const;

export const LIFECYCLE_HOOK_EVENTS = [
  'handoff.created',
  'session.finished',
  'session.waiting',
  'permission.waiting',
] as const;

export type LifecycleHookEventName = (typeof LIFECYCLE_HOOK_EVENTS)[number];

const LIFECYCLE_HOOK_EVENT_SET: ReadonlySet<string> = new Set<string>(LIFECYCLE_HOOK_EVENTS);

export const LIFECYCLE_HOOK_TRANSPORTS = ['webhook', 'exec'] as const;
export type LifecycleHookTransportKind = (typeof LIFECYCLE_HOOK_TRANSPORTS)[number];

export const LIFECYCLE_HOOK_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;

export const DEFAULT_LIFECYCLE_HOOK_TIMEOUT_MS = 5_000;
export const LIFECYCLE_HOOK_TIMEOUT_MIN_MS = 100;
export const LIFECYCLE_HOOK_TIMEOUT_MAX_MS = 30_000;
export const DEFAULT_LIFECYCLE_HOOK_MAX_CONCURRENCY = 4;
export const DEFAULT_LIFECYCLE_HOOK_MAX_REDIRECTS = 3;

export interface LifecycleHookConfig {
  readonly id: string;
  readonly transport: LifecycleHookTransportKind;
  readonly events: readonly LifecycleHookEventName[];
  readonly enabled: boolean;
  readonly domains?: readonly string[];
  readonly timeoutMs: number;
  // Webhook fields
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly apiKeyEnv?: string;
  readonly secretRef?: string;
  readonly authHeader?: string;
  readonly authScheme?: string;
  readonly caCertPath?: string;
  readonly caCertEnv?: string;
  readonly maxRedirects?: number;
  // Exec fields
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface LifecycleHookInput {
  readonly id: string;
  readonly transport: LifecycleHookTransportKind;
  readonly events: readonly string[];
  readonly enabled?: boolean;
  readonly domains?: readonly string[];
  readonly timeoutMs?: number;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly apiKeyEnv?: string;
  readonly secretRef?: string;
  readonly authHeader?: string;
  readonly authScheme?: string;
  readonly caCertPath?: string;
  readonly caCertEnv?: string;
  readonly maxRedirects?: number;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

export interface LifecycleHooksConfig {
  readonly hooks: readonly LifecycleHookConfig[];
}

export const DEFAULT_LIFECYCLE_HOOKS_CONFIG: LifecycleHooksConfig = {
  hooks: [],
};

export interface LifecycleHookEventPayload {
  readonly event: LifecycleHookEventName;
  readonly occurredAt: string;
  readonly domainSlug?: string;
  readonly workSessionId?: string;
  readonly sessionCode?: string;
  readonly sessionId?: string;
  readonly status?: string;
  readonly outcome?: string;
  readonly handoffId?: string;
  readonly requestId?: string;
  readonly toolName?: string;
  readonly inferredKind?: string;
  readonly headline?: string;
  readonly summary?: string;
  readonly error?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export function isLifecycleHookEventName(value: unknown): value is LifecycleHookEventName {
  return typeof value === 'string' && LIFECYCLE_HOOK_EVENT_SET.has(value);
}

export function parseLifecycleHookEventStrict(raw: string): LifecycleHookEventName {
  const cleaned = raw.trim().toLowerCase();
  if (!isLifecycleHookEventName(cleaned)) {
    throw new Error(
      `Invalid lifecycle hook event '${raw}'. Expected one of: ${LIFECYCLE_HOOK_EVENTS.join(', ')}.`,
    );
  }
  return cleaned;
}

export function validateLifecycleHookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid webhook URL '${rawUrl}'. Expected a valid http(s) URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported webhook URL protocol '${parsed.protocol}'. Expected 'http:' or 'https:'.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      'Webhook URL must not embed credentials. Use --api-key-env or --secret-ref instead.',
    );
  }
  return parsed;
}

export function resolveLifecycleHookRedirect(
  currentUrl: URL,
  locationHeader: string,
): { readonly nextUrl: URL; readonly originChanged: boolean } {
  const nextUrl = new URL(locationHeader, currentUrl);
  if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
    throw new Error(
      `Lifecycle webhook blocked redirect to unsupported protocol '${nextUrl.protocol}'.`,
    );
  }
  return {
    nextUrl,
    originChanged: nextUrl.origin !== currentUrl.origin,
  };
}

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
    return DEFAULT_LIFECYCLE_HOOK_TIMEOUT_MS;
  }
  return Math.max(
    LIFECYCLE_HOOK_TIMEOUT_MIN_MS,
    Math.min(LIFECYCLE_HOOK_TIMEOUT_MAX_MS, Math.floor(raw)),
  );
}

export function validateLifecycleHookInput(input: LifecycleHookInput): LifecycleHookConfig {
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
  if (!LIFECYCLE_HOOK_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid lifecycle hook id '${input.id}'. Expected /^[a-z][a-z0-9_-]{0,31}$/.`,
    );
  }
  if (input.transport !== 'webhook' && input.transport !== 'exec') {
    throw new Error(
      `Invalid lifecycle hook transport '${String(input.transport)}'. Expected 'webhook' or 'exec'.`,
    );
  }
  if (!Array.isArray(input.events) || input.events.length === 0) {
    throw new Error(
      `Lifecycle hook '${id}' requires at least one event (${LIFECYCLE_HOOK_EVENTS.join(', ')}).`,
    );
  }
  const events: LifecycleHookEventName[] = [];
  const seenEvents = new Set<LifecycleHookEventName>();
  for (const rawEv of input.events) {
    const ev = parseLifecycleHookEventStrict(String(rawEv));
    if (!seenEvents.has(ev)) {
      seenEvents.add(ev);
      events.push(ev);
    }
  }

  let url: string | undefined;
  let command: string | undefined;
  let args: string[] | undefined;

  if (input.transport === 'webhook') {
    if (typeof input.url !== 'string' || !input.url.trim()) {
      throw new Error(`Webhook lifecycle hook '${id}' requires a valid http(s) 'url'.`);
    }
    url = validateLifecycleHookUrl(input.url).toString();
  } else {
    command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command || command.includes('\0')) {
      throw new Error(`Exec lifecycle hook '${id}' requires a non-empty executable 'command'.`);
    }
    const rawArgs = input.args ?? [];
    if (!Array.isArray(rawArgs)) {
      throw new Error(`Exec lifecycle hook '${id}' args must be an array of strings.`);
    }
    args = [];
    for (const arg of rawArgs) {
      if (typeof arg !== 'string' || arg.includes('\0')) {
        throw new Error(`Exec lifecycle hook '${id}' args must contain valid strings without NUL.`);
      }
      args.push(arg);
    }
  }

  const timeoutMs =
    input.timeoutMs !== undefined
      ? (() => {
          if (
            typeof input.timeoutMs !== 'number' ||
            !Number.isInteger(input.timeoutMs) ||
            input.timeoutMs < LIFECYCLE_HOOK_TIMEOUT_MIN_MS ||
            input.timeoutMs > LIFECYCLE_HOOK_TIMEOUT_MAX_MS
          ) {
            throw new Error(
              `Invalid timeoutMs (${String(input.timeoutMs)}): expected integer in ${LIFECYCLE_HOOK_TIMEOUT_MIN_MS}..${LIFECYCLE_HOOK_TIMEOUT_MAX_MS}.`,
            );
          }
          return input.timeoutMs;
        })()
      : DEFAULT_LIFECYCLE_HOOK_TIMEOUT_MS;

  const domains = sanitizeStringList(input.domains).map((d) => d.toLowerCase());
  const headers = sanitizeStringRecord(input.headers);
  const env = sanitizeStringRecord(input.env);
  const maxRedirects =
    input.maxRedirects !== undefined
      ? Math.max(0, Math.min(10, Math.floor(input.maxRedirects)))
      : undefined;
  const now = new Date().toISOString();

  return {
    id,
    transport: input.transport,
    events,
    enabled: input.enabled !== false,
    ...(domains.length > 0 ? { domains } : {}),
    timeoutMs,
    ...(url ? { url } : {}),
    ...(headers ? { headers } : {}),
    ...(input.apiKeyEnv?.trim() ? { apiKeyEnv: input.apiKeyEnv.trim() } : {}),
    ...(input.secretRef?.trim() ? { secretRef: input.secretRef.trim() } : {}),
    ...(input.authHeader?.trim() ? { authHeader: input.authHeader.trim() } : {}),
    ...(input.authScheme !== undefined ? { authScheme: input.authScheme.trim() } : {}),
    ...(input.caCertPath?.trim() ? { caCertPath: input.caCertPath.trim() } : {}),
    ...(input.caCertEnv?.trim() ? { caCertEnv: input.caCertEnv.trim() } : {}),
    ...(maxRedirects !== undefined ? { maxRedirects } : {}),
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export function normalizeLifecycleHooksConfig(raw: unknown): LifecycleHooksConfig {
  if (!isPlainRecord(raw) || !Array.isArray(raw['hooks'])) {
    return { ...DEFAULT_LIFECYCLE_HOOKS_CONFIG };
  }

  const hooks: LifecycleHookConfig[] = [];
  const seen = new Set<string>();
  for (const item of raw['hooks']) {
    if (!isPlainRecord(item)) continue;
    const id = typeof item['id'] === 'string' ? item['id'].trim().toLowerCase() : '';
    const transport = item['transport'];
    if (
      !LIFECYCLE_HOOK_ID_PATTERN.test(id) ||
      seen.has(id) ||
      (transport !== 'webhook' && transport !== 'exec')
    ) {
      continue;
    }

    const events: LifecycleHookEventName[] = [];
    const seenEv = new Set<LifecycleHookEventName>();
    if (Array.isArray(item['events'])) {
      for (const ev of item['events']) {
        if (typeof ev === 'string') {
          const lower = ev.trim().toLowerCase();
          if (isLifecycleHookEventName(lower) && !seenEv.has(lower)) {
            seenEv.add(lower);
            events.push(lower);
          }
        }
      }
    }
    if (events.length === 0) continue;

    const url =
      typeof item['url'] === 'string' && item['url'].trim() ? item['url'].trim() : undefined;
    const command =
      typeof item['command'] === 'string' && item['command'].trim()
        ? item['command'].trim()
        : undefined;
    if (transport === 'webhook' && !url) continue;
    if (transport === 'exec' && !command) continue;

    seen.add(id);
    const domains = sanitizeStringList(item['domains']).map((d) => d.toLowerCase());
    const headers = sanitizeStringRecord(item['headers']);
    const env = sanitizeStringRecord(item['env']);
    const args = Array.isArray(item['args'])
      ? item['args'].filter((a): a is string => typeof a === 'string' && !a.includes('\0'))
      : undefined;

    hooks.push({
      id,
      transport,
      events,
      enabled: typeof item['enabled'] === 'boolean' ? item['enabled'] : true,
      ...(domains.length > 0 ? { domains } : {}),
      timeoutMs: clampTimeout(item['timeoutMs']),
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
      ...(typeof item['maxRedirects'] === 'number' && Number.isFinite(item['maxRedirects'])
        ? { maxRedirects: Math.max(0, Math.min(10, Math.floor(item['maxRedirects']))) }
        : {}),
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      ...(typeof item['cwd'] === 'string' && item['cwd'].trim()
        ? { cwd: item['cwd'].trim() }
        : {}),
      ...(typeof item['createdAt'] === 'string' ? { createdAt: item['createdAt'] } : {}),
      ...(typeof item['updatedAt'] === 'string' ? { updatedAt: item['updatedAt'] } : {}),
    });
  }

  return { hooks };
}

function redactTextField(text: string | undefined, maxLen: number): string | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const pass1 = redactPermissionSummary(text, maxLen * 2);
  const pass2 = redactCapabilityText(pass1);
  if (pass2.length <= maxLen) return pass2;
  return `${pass2.slice(0, Math.max(0, maxLen - 1))}…`;
}

const SENSITIVE_META_KEY_RE =
  /(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|cookie|private[_-]?key)/iu;

function redactMetadataValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactTextField(value, 320) ?? '';
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 32).map((item) => redactMetadataValue(item, depth + 1));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_META_KEY_RE.test(k)) {
        out[k] = '<redacted>';
      } else {
        out[k] = redactMetadataValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Redacts secrets and clamps free-text fields in a lifecycle hook payload before any
 * Webhook or Exec transport sees it.
 */
export function redactLifecycleHookPayload(
  payload: LifecycleHookEventPayload,
): LifecycleHookEventPayload {
  const headline = redactTextField(payload.headline, 240);
  const summary = redactTextField(payload.summary, 1_000);
  const error = redactTextField(payload.error, 400);
  const metadata = payload.metadata
    ? (redactMetadataValue(payload.metadata) as Record<string, unknown>)
    : undefined;

  return {
    event: payload.event,
    occurredAt: payload.occurredAt,
    ...(payload.domainSlug ? { domainSlug: payload.domainSlug } : {}),
    ...(payload.workSessionId ? { workSessionId: payload.workSessionId } : {}),
    ...(payload.sessionCode ? { sessionCode: payload.sessionCode } : {}),
    ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
    ...(payload.status ? { status: payload.status } : {}),
    ...(payload.outcome ? { outcome: payload.outcome } : {}),
    ...(payload.handoffId ? { handoffId: payload.handoffId } : {}),
    ...(payload.requestId ? { requestId: payload.requestId } : {}),
    ...(payload.toolName ? { toolName: payload.toolName } : {}),
    ...(payload.inferredKind ? { inferredKind: payload.inferredKind } : {}),
    ...(headline ? { headline } : {}),
    ...(summary ? { summary } : {}),
    ...(error ? { error } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

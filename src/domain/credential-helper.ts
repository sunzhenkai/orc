export const CREDENTIAL_HELPERS_SETTING_KEY = 'credential_helpers';

/**
 * Schemes reserved for local secret storage keys or built-in non-exec semantics.
 * Prevents external credential helpers from hijacking local `provider:<id>:apiKey`
 * or `kb:<id>:apiKey` entries in `secrets.json`.
 */
export const RESERVED_CREDENTIAL_SCHEMES = ['provider', 'kb', 'env', 'local', 'file'] as const;
export type ReservedCredentialScheme = (typeof RESERVED_CREDENTIAL_SCHEMES)[number];

const RESERVED_CREDENTIAL_SCHEME_SET: ReadonlySet<string> = new Set(RESERVED_CREDENTIAL_SCHEMES);

export const CREDENTIAL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]{0,31}$/u;

export const DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS = 5_000;
export const CREDENTIAL_HELPER_TIMEOUT_MIN_MS = 500;
export const CREDENTIAL_HELPER_TIMEOUT_MAX_MS = 30_000;

export const DEFAULT_CREDENTIAL_HELPER_TTL_MS = 300_000;
export const CREDENTIAL_HELPER_TTL_MIN_MS = 1_000;
export const CREDENTIAL_HELPER_TTL_MAX_MS = 3_600_000;

export const DEFAULT_CREDENTIAL_HELPER_NEGATIVE_TTL_MS = 15_000;
export const CREDENTIAL_HELPER_NEGATIVE_TTL_MIN_MS = 1_000;
export const CREDENTIAL_HELPER_NEGATIVE_TTL_MAX_MS = 300_000;

export interface CredentialHelperConfig {
  readonly scheme: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly ttlMs: number;
  readonly negativeTtlMs: number;
  readonly enabled: boolean;
}

export interface CredentialHelpersConfig {
  readonly helpers: readonly CredentialHelperConfig[];
}

export const DEFAULT_CREDENTIAL_HELPERS_CONFIG: CredentialHelpersConfig = {
  helpers: [],
};

export interface CredentialHelperInput {
  readonly scheme: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly ttlMs?: number;
  readonly negativeTtlMs?: number;
  readonly enabled?: boolean;
}

export interface CredentialHelperTestResult {
  readonly ok: boolean;
  readonly scheme: string;
  readonly secretRef: string;
  readonly length?: number;
  readonly latencyMs: number;
  readonly error?: string;
}

export function isReservedCredentialScheme(scheme: string): scheme is ReservedCredentialScheme {
  return RESERVED_CREDENTIAL_SCHEME_SET.has(scheme.trim().toLowerCase());
}

/**
 * Returns true if `value` is a valid lowercase credential helper scheme
 * matching `/^[a-z][a-z0-9+.-]{0,31}$/` and not in `RESERVED_CREDENTIAL_SCHEMES`.
 */
export function isValidCredentialScheme(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    CREDENTIAL_SCHEME_PATTERN.test(value) &&
    !RESERVED_CREDENTIAL_SCHEME_SET.has(value)
  );
}

/**
 * Extracts the `<scheme>` prefix from a `<scheme>:<payload>` secret reference.
 * Returns `undefined` when no valid scheme prefix is present.
 * Note: reserved schemes such as `provider` or `kb` are still returned here so
 * callers can distinguish local secret keys from external references.
 */
export function parseSecretRefScheme(secretRef: string): string | undefined {
  const trimmed = secretRef.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) return undefined;
  const candidate = trimmed.slice(0, colonIdx);
  return CREDENTIAL_SCHEME_PATTERN.test(candidate) ? candidate : undefined;
}

/**
 * Determines whether `secretRef` refers to an external credential helper reference
 * rather than a local `secrets.json` entry.
 *
 * - Without `helpers`: returns true for any syntactically valid non-reserved
 *   `<scheme>:<non-empty-payload>` reference (e.g. `senv:...`, `vault:...`, `op:...`),
 *   and false for reserved local prefixes (`provider:...`, `kb:...`, etc.) or plain keys.
 * - With `helpers`: returns true only when the scheme is built-in `senv` or matches
 *   a registered helper in `helpers`.
 */
export function isExternalSecretRef(
  secretRef: string,
  helpers?: readonly Pick<CredentialHelperConfig, 'scheme'>[],
): boolean {
  const trimmed = secretRef.trim();
  const scheme = parseSecretRefScheme(trimmed);
  if (!scheme || !isValidCredentialScheme(scheme)) {
    return false;
  }
  const payload = trimmed.slice(scheme.length + 1);
  if (payload.length === 0) {
    return false;
  }
  if (helpers === undefined) {
    return true;
  }
  if (scheme === 'senv') {
    return true;
  }
  return helpers.some((helper) => helper.scheme === scheme);
}

function assertIntegerInRange(
  value: unknown,
  field: string,
  min: number,
  max: number,
  allowZero: boolean,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`Invalid credential helper ${field}: expected an integer.`);
  }
  if (allowZero && value === 0) {
    return 0;
  }
  if (value < min || value > max) {
    const rangeHint = allowZero ? `0 or ${min}..${max}` : `${min}..${max}`;
    throw new Error(`Invalid credential helper ${field} (${value}): expected ${rangeHint} ms.`);
  }
  return value;
}

function clampStoredDuration(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  allowZero: boolean,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  if (allowZero && value === 0) {
    return 0;
  }
  const intVal = Math.floor(value);
  return Math.max(min, Math.min(max, intVal));
}

export function validateCredentialHelperInput(
  input: CredentialHelperInput,
): CredentialHelperConfig {
  if (typeof input.scheme !== 'string') {
    throw new Error('Credential helper scheme must be a string.');
  }
  const scheme = input.scheme.trim().toLowerCase();
  if (!CREDENTIAL_SCHEME_PATTERN.test(scheme)) {
    throw new Error(
      `Invalid credential helper scheme '${input.scheme}'. Expected /^[a-z][a-z0-9+.-]{0,31}$/.`,
    );
  }
  if (RESERVED_CREDENTIAL_SCHEME_SET.has(scheme)) {
    throw new Error(
      `Cannot register reserved credential helper scheme '${scheme}'. Reserved schemes: ${RESERVED_CREDENTIAL_SCHEMES.join(', ')}.`,
    );
  }

  if (typeof input.command !== 'string') {
    throw new Error(`Credential helper '${scheme}' command must be a string.`);
  }
  const command = input.command.trim();
  if (!command || command.includes('\0')) {
    throw new Error(`Credential helper '${scheme}' command must be a non-empty executable path or name.`);
  }

  const rawArgs = input.args ?? [];
  if (!Array.isArray(rawArgs)) {
    throw new Error(`Credential helper '${scheme}' args must be an array of strings.`);
  }
  const args: string[] = [];
  for (const arg of rawArgs) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new Error(`Credential helper '${scheme}' args must contain only valid strings.`);
    }
    args.push(arg);
  }

  const timeoutMs =
    input.timeoutMs === undefined
      ? DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS
      : assertIntegerInRange(
          input.timeoutMs,
          'timeoutMs',
          CREDENTIAL_HELPER_TIMEOUT_MIN_MS,
          CREDENTIAL_HELPER_TIMEOUT_MAX_MS,
          false,
        );

  const ttlMs =
    input.ttlMs === undefined
      ? DEFAULT_CREDENTIAL_HELPER_TTL_MS
      : assertIntegerInRange(
          input.ttlMs,
          'ttlMs',
          CREDENTIAL_HELPER_TTL_MIN_MS,
          CREDENTIAL_HELPER_TTL_MAX_MS,
          true,
        );

  const negativeTtlMs =
    input.negativeTtlMs === undefined
      ? DEFAULT_CREDENTIAL_HELPER_NEGATIVE_TTL_MS
      : assertIntegerInRange(
          input.negativeTtlMs,
          'negativeTtlMs',
          CREDENTIAL_HELPER_NEGATIVE_TTL_MIN_MS,
          CREDENTIAL_HELPER_NEGATIVE_TTL_MAX_MS,
          true,
        );

  let enabled = true;
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      throw new Error(`Credential helper '${scheme}' enabled flag must be a boolean.`);
    }
    enabled = input.enabled;
  }

  return {
    scheme,
    command,
    args,
    timeoutMs,
    ttlMs,
    negativeTtlMs,
    enabled,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function normalizeCredentialHelpersConfig(raw: unknown): CredentialHelpersConfig {
  if (!isPlainRecord(raw) || !Array.isArray(raw['helpers'])) {
    return DEFAULT_CREDENTIAL_HELPERS_CONFIG;
  }

  const helpers: CredentialHelperConfig[] = [];
  const seen = new Set<string>();

  for (const item of raw['helpers']) {
    if (!isPlainRecord(item)) continue;
    const rawScheme = typeof item['scheme'] === 'string' ? item['scheme'].trim().toLowerCase() : '';
    if (!isValidCredentialScheme(rawScheme) || seen.has(rawScheme)) {
      continue;
    }
    const rawCommand = typeof item['command'] === 'string' ? item['command'].trim() : '';
    if (!rawCommand || rawCommand.includes('\0')) {
      continue;
    }
    const rawArgs = item['args'];
    if (rawArgs !== undefined && !Array.isArray(rawArgs)) {
      continue;
    }
    const args: string[] = [];
    let argsValid = true;
    for (const arg of rawArgs ?? []) {
      if (typeof arg !== 'string' || arg.includes('\0')) {
        argsValid = false;
        break;
      }
      args.push(arg);
    }
    if (!argsValid) continue;

    seen.add(rawScheme);
    helpers.push({
      scheme: rawScheme,
      command: rawCommand,
      args,
      timeoutMs: clampStoredDuration(
        item['timeoutMs'],
        DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS,
        CREDENTIAL_HELPER_TIMEOUT_MIN_MS,
        CREDENTIAL_HELPER_TIMEOUT_MAX_MS,
        false,
      ),
      ttlMs: clampStoredDuration(
        item['ttlMs'],
        DEFAULT_CREDENTIAL_HELPER_TTL_MS,
        CREDENTIAL_HELPER_TTL_MIN_MS,
        CREDENTIAL_HELPER_TTL_MAX_MS,
        true,
      ),
      negativeTtlMs: clampStoredDuration(
        item['negativeTtlMs'],
        DEFAULT_CREDENTIAL_HELPER_NEGATIVE_TTL_MS,
        CREDENTIAL_HELPER_NEGATIVE_TTL_MIN_MS,
        CREDENTIAL_HELPER_NEGATIVE_TTL_MAX_MS,
        true,
      ),
      enabled: typeof item['enabled'] === 'boolean' ? item['enabled'] : true,
    });
  }

  return { helpers };
}

const CREDENTIAL_ARG_PLACEHOLDER_REGEX = /\{(ref|scheme|payload|group|key)\}/gu;

/**
 * Expands 1A placeholders in a credential helper argument template using a single-pass scan:
 * - `{ref}`: full secret reference (trimmed)
 * - `{scheme}`: scheme before the first `:`
 * - `{payload}`: full substring after the first `:`
 * - `{group}`: substring of `{payload}` before the first `/`
 * - `{key}`: substring of `{payload}` after the first `/`
 *
 * Unknown `{...}` sequences remain untouched, and replacement values are never re-scanned.
 * Throws if `{group}` or `{key}` is referenced when `{payload}` lacks a valid `<group>/<key>` split.
 */
export function expandCredentialHelperArgs(
  argsTemplate: readonly string[],
  secretRef: string,
): string[] {
  const trimmedRef = secretRef.trim();
  const colonIdx = trimmedRef.indexOf(':');
  if (colonIdx <= 0) {
    throw new Error(`Invalid secret reference '${secretRef}': expected '<scheme>:<payload>'.`);
  }
  const scheme = trimmedRef.slice(0, colonIdx);
  if (!CREDENTIAL_SCHEME_PATTERN.test(scheme)) {
    throw new Error(`Invalid credential scheme '${scheme}' in secret reference '${secretRef}'.`);
  }
  const payload = trimmedRef.slice(colonIdx + 1);
  if (payload.length === 0) {
    throw new Error(`Invalid secret reference '${secretRef}': empty payload after '${scheme}:'.`);
  }

  const slashIdx = payload.indexOf('/');
  const group = slashIdx > 0 ? payload.slice(0, slashIdx) : undefined;
  const key = slashIdx > 0 && slashIdx < payload.length - 1 ? payload.slice(slashIdx + 1) : undefined;
  const hasValidGroupKey =
    group !== undefined &&
    key !== undefined &&
    group.trim().length > 0 &&
    key.trim().length > 0;

  return argsTemplate.map((template) =>
    template.replace(CREDENTIAL_ARG_PLACEHOLDER_REGEX, (match, token: string) => {
      switch (token) {
        case 'ref':
          return trimmedRef;
        case 'scheme':
          return scheme;
        case 'payload':
          return payload;
        case 'group':
          if (!hasValidGroupKey || group === undefined) {
            throw new Error(
              `Cannot expand '{group}' for secret reference '${trimmedRef}': payload must contain non-empty '<group>/<key>' separated by '/'.`,
            );
          }
          return group;
        case 'key':
          if (!hasValidGroupKey || key === undefined) {
            throw new Error(
              `Cannot expand '{key}' for secret reference '${trimmedRef}': payload must contain non-empty '<group>/<key>' separated by '/'.`,
            );
          }
          return key;
        default:
          return match;
      }
    }),
  );
}

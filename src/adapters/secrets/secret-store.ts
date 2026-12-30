import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CREDENTIAL_HELPER_NEGATIVE_TTL_MS,
  DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS,
  DEFAULT_CREDENTIAL_HELPER_TTL_MS,
  expandCredentialHelperArgs,
  isExternalSecretRef as isDomainExternalSecretRef,
  parseSecretRefScheme,
  type CredentialHelperConfig,
} from '../../domain/credential-helper.js';
import {
  SENV_SECRET_REF_PREFIX,
  SenvProviderLoader,
} from '../senv/senv-provider-loader.js';

export type ExternalSecretResolver = (secretRef: string) => string;

export type AsyncExternalSecretResolver = (
  secretRef: string,
  options?: { readonly signal?: AbortSignal },
) => Promise<string>;

export interface ResolveSecretAsyncOptions {
  readonly bypassCache?: boolean;
  readonly signal?: AbortSignal;
}

export interface ResolveProviderApiKeyOptions {
  readonly apiKeyEnv?: string;
  readonly secretRef?: string;
}

export interface ResolveProviderApiKeyAsyncOptions extends ResolveProviderApiKeyOptions {
  readonly bypassCache?: boolean;
  readonly signal?: AbortSignal;
}

export interface ExecCredentialHelperRequest {
  readonly scheme: string;
  readonly secretRef: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export type ExecCredentialHelperRunner = (
  request: ExecCredentialHelperRequest,
) => Promise<string>;

export interface SecretStoreOptions {
  readonly senvResolver?: ExternalSecretResolver;
  readonly senvAsyncResolver?: AsyncExternalSecretResolver;
  readonly getCredentialHelpers?: () => readonly CredentialHelperConfig[];
  readonly execRunner?: ExecCredentialHelperRunner;
  readonly now?: () => number;
}

export interface SecretStore {
  get(ref: string): string | undefined;
  set(ref: string, value: string): void;
  delete(ref: string): void;
  resolveProviderApiKey(options: ResolveProviderApiKeyOptions): string;
  resolveSecretAsync(secretRef: string, options?: ResolveSecretAsyncOptions): Promise<string>;
  resolveProviderApiKeyAsync(options: ResolveProviderApiKeyAsyncOptions): Promise<string>;
  clearSecretCache?(secretRef?: string): void;
  isExternalSecretRef?(secretRef: string): boolean;
}

export function resolveOrcHome(override?: string): string {
  const raw = override ?? process.env['ORC_HOME'] ?? path.join(os.homedir(), '.orc');
  return path.resolve(raw);
}

const MAX_CREDENTIAL_HELPER_BUFFER_BYTES = 1024 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 400;

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const err = new Error(
    typeof reason === 'string' && reason.trim().length > 0
      ? reason.trim()
      : 'Credential resolution was aborted.',
  );
  err.name = 'AbortError';
  return err;
}

function sanitizeErrorDetail(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .trim();
  if (cleaned.length <= MAX_ERROR_MESSAGE_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_ERROR_MESSAGE_CHARS - 3)}...`;
}

/**
 * Formats an execFile failure without ever reading or echoing `stdout`.
 */
function formatExecHelperError(
  request: ExecCredentialHelperRequest,
  err: unknown,
  stderr: unknown,
): Error {
  const e = err as {
    readonly code?: string | number | null;
    readonly killed?: boolean;
    readonly signal?: string | null;
  };
  if (e?.code === 'ENOENT') {
    return new Error(
      `Credential helper '${request.scheme}' command '${request.command}' not found in PATH.`,
    );
  }
  if (e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return new Error(
      `Credential helper '${request.scheme}' output exceeded buffer limit for '${request.secretRef}'.`,
    );
  }
  if (e?.code === 'ETIMEDOUT' || (e?.killed && (!e?.code || e?.signal === 'SIGTERM'))) {
    return new Error(
      `Credential helper '${request.scheme}' timed out after ${request.timeoutMs}ms for '${request.secretRef}'.`,
    );
  }
  const stderrText =
    typeof stderr === 'string'
      ? sanitizeErrorDetail(stderr)
      : Buffer.isBuffer(stderr)
        ? sanitizeErrorDetail(stderr.toString('utf8'))
        : '';
  if (stderrText) {
    return new Error(
      `Credential helper '${request.scheme}' failed for '${request.secretRef}': ${stderrText}`,
    );
  }
  const codePart = e?.code !== undefined && e?.code !== null ? `exit code ${String(e.code)}` : 'unknown error';
  const signalPart = e?.signal ? `, signal ${e.signal}` : '';
  return new Error(
    `Credential helper '${request.scheme}' failed for '${request.secretRef}' (${codePart}${signalPart}).`,
  );
}

/**
 * Shell-free `execFile` runner for external credential helpers.
 * Closes stdin immediately, enforces timeout & maxBuffer, supports AbortSignal,
 * and never echoes stdout in error messages.
 */
export const defaultExecCredentialHelperRunner: ExecCredentialHelperRunner = (
  request: ExecCredentialHelperRequest,
): Promise<string> => {
  return new Promise<string>((resolve, reject) => {
    if (request.signal?.aborted) {
      reject(createAbortError(request.signal.reason));
      return;
    }

    const execOptions: ExecFileOptionsWithStringEncoding = {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      maxBuffer: MAX_CREDENTIAL_HELPER_BUFFER_BYTES,
      timeout: request.timeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
    };

    const child = execFile(
      request.command,
      [...request.args],
      execOptions,
      (err, stdout, stderr) => {
        if (err) {
          if (request.signal?.aborted) {
            reject(createAbortError(request.signal.reason));
            return;
          }
          reject(formatExecHelperError(request, err, stderr));
          return;
        }
        resolve(typeof stdout === 'string' ? stdout.trim() : '');
      },
    );

    // Prevent helpers from hanging while waiting for interactive stdin prompts.
    child.stdin?.end();
  });
};

interface PositiveCacheEntry {
  readonly value: string;
  readonly expiresAt: number;
}

interface NegativeCacheEntry {
  readonly message: string;
  readonly expiresAt: number;
}

interface InFlightEntry {
  readonly promise: Promise<string>;
  readonly controller: AbortController;
  waiters: number;
  abortedByAllWaiters: boolean;
}

interface ResolvedExternalPlan {
  readonly scheme: string;
  readonly ttlMs: number;
  readonly negativeTtlMs: number;
  readonly execute: (signal?: AbortSignal) => Promise<string>;
}

function awaitWithCallerAbort(
  promise: Promise<string>,
  signal?: AbortSignal,
  onCallerAbort?: () => void,
): Promise<string> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    onCallerAbort?.();
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const handleAbort = (): void => {
      if (settled) return;
      settled = true;
      onCallerAbort?.();
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', handleAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', handleAbort);
        reject(err);
      },
    );
  });
}

abstract class BaseSecretStore implements SecretStore {
  protected readonly senvResolver?: ExternalSecretResolver;
  protected readonly senvAsyncResolver?: AsyncExternalSecretResolver;
  protected readonly getCredentialHelpersFn?: () => readonly CredentialHelperConfig[];
  protected readonly execRunner: ExecCredentialHelperRunner;
  protected readonly now: () => number;

  private readonly positiveCache = new Map<string, PositiveCacheEntry>();
  private readonly negativeCache = new Map<string, NegativeCacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private cacheGeneration = 0;

  protected constructor(options?: SecretStoreOptions) {
    if (options?.senvResolver) {
      this.senvResolver = options.senvResolver;
    }
    if (options?.senvAsyncResolver) {
      this.senvAsyncResolver = options.senvAsyncResolver;
    } else if (options?.senvResolver) {
      const syncFn = options.senvResolver;
      this.senvAsyncResolver = async (ref: string) => syncFn(ref);
    }
    if (options?.getCredentialHelpers) {
      this.getCredentialHelpersFn = options.getCredentialHelpers;
    }
    this.execRunner = options?.execRunner ?? defaultExecCredentialHelperRunner;
    this.now = options?.now ?? (() => Date.now());
  }

  abstract get(ref: string): string | undefined;
  abstract set(ref: string, value: string): void;
  abstract delete(ref: string): void;

  protected getHelpers(): readonly CredentialHelperConfig[] {
    return this.getCredentialHelpersFn ? this.getCredentialHelpersFn() : [];
  }

  protected findRegisteredHelper(secretRef: string): CredentialHelperConfig | undefined {
    const scheme = parseSecretRefScheme(secretRef);
    if (!scheme) return undefined;
    return this.getHelpers().find((h) => h.scheme === scheme);
  }

  isExternalSecretRef(secretRef: string): boolean {
    return isDomainExternalSecretRef(secretRef, this.getHelpers());
  }

  clearSecretCache(secretRef?: string): void {
    this.cacheGeneration += 1;
    if (secretRef !== undefined) {
      const ref = secretRef.trim();
      this.positiveCache.delete(ref);
      this.negativeCache.delete(ref);
      this.inFlight.delete(ref);
      return;
    }
    this.positiveCache.clear();
    this.negativeCache.clear();
    this.inFlight.clear();
  }

  private readHotPositiveCache(ref: string): string | undefined {
    const entry = this.positiveCache.get(ref);
    if (!entry) return undefined;
    if (entry.expiresAt > this.now()) {
      return entry.value;
    }
    this.positiveCache.delete(ref);
    return undefined;
  }

  private writePositiveCache(ref: string, value: string, ttlMs: number, generation: number): void {
    if (generation !== this.cacheGeneration) return;
    this.negativeCache.delete(ref);
    if (ttlMs > 0 && value.length > 0) {
      this.positiveCache.set(ref, {
        value,
        expiresAt: this.now() + ttlMs,
      });
    } else if (ttlMs === 0) {
      this.positiveCache.delete(ref);
    }
  }

  private writeNegativeCache(
    ref: string,
    message: string,
    negativeTtlMs: number,
    generation: number,
  ): void {
    if (generation !== this.cacheGeneration) return;
    this.positiveCache.delete(ref);
    if (negativeTtlMs > 0) {
      this.negativeCache.set(ref, {
        message,
        expiresAt: this.now() + negativeTtlMs,
      });
    }
  }

  private resolveExternalPlan(ref: string): ResolvedExternalPlan | undefined {
    const helper = this.findRegisteredHelper(ref);
    if (helper) {
      if (!helper.enabled) {
        throw new Error(
          `Credential helper '${helper.scheme}' is disabled. Re-enable or remove it before resolving '${ref}'.`,
        );
      }
      const expandedArgs = expandCredentialHelperArgs(helper.args, ref);
      return {
        scheme: helper.scheme,
        ttlMs: helper.ttlMs,
        negativeTtlMs: helper.negativeTtlMs,
        execute: (signal) =>
          this.execRunner({
            scheme: helper.scheme,
            secretRef: ref,
            command: helper.command,
            args: expandedArgs,
            timeoutMs: helper.timeoutMs,
            ...(signal ? { signal } : {}),
          }),
      };
    }

    if (ref.startsWith(SENV_SECRET_REF_PREFIX) && this.senvAsyncResolver) {
      const resolver = this.senvAsyncResolver;
      return {
        scheme: 'senv',
        ttlMs: DEFAULT_CREDENTIAL_HELPER_TTL_MS,
        negativeTtlMs: DEFAULT_CREDENTIAL_HELPER_NEGATIVE_TTL_MS,
        execute: (signal) => resolver(ref, signal ? { signal } : undefined),
      };
    }

    return undefined;
  }

  resolveProviderApiKey(options: ResolveProviderApiKeyOptions): string {
    if (options.apiKeyEnv) {
      const fromEnv = process.env[options.apiKeyEnv];
      if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
        return fromEnv.trim();
      }
    }
    if (options.secretRef) {
      const ref = options.secretRef.trim();
      if (!ref) return '';

      const cached = this.readHotPositiveCache(ref);
      if (cached !== undefined) {
        return cached;
      }

      const helper = this.findRegisteredHelper(ref);
      if (helper) {
        if (!helper.enabled) {
          throw new Error(
            `Credential helper '${helper.scheme}' is disabled. Re-enable or remove it before resolving '${ref}'.`,
          );
        }
        // Custom exec credential helpers are async-only; do not fall back to local secrets.json.
        return '';
      }

      if (ref.startsWith(SENV_SECRET_REF_PREFIX) && this.senvResolver) {
        const cachedNeg = this.negativeCache.get(ref);
        if (cachedNeg) {
          if (cachedNeg.expiresAt > this.now()) {
            throw new Error(cachedNeg.message);
          }
          this.negativeCache.delete(ref);
        }
        const generation = this.cacheGeneration;
        let resolved: string;
        try {
          resolved = this.senvResolver(ref).trim();
        } catch (err) {
          const sanitizedMsg = sanitizeErrorDetail(
            err instanceof Error ? err.message : String(err),
          );
          const finalMsg = sanitizedMsg || `Credential helper 'senv' failed for '${ref}'.`;
          this.writeNegativeCache(
            ref,
            finalMsg,
            DEFAULT_CREDENTIAL_HELPER_NEGATIVE_TTL_MS,
            generation,
          );
          throw new Error(finalMsg);
        }
        if (resolved.length > 0) {
          this.writePositiveCache(
            ref,
            resolved,
            DEFAULT_CREDENTIAL_HELPER_TTL_MS,
            generation,
          );
          return resolved;
        }
      }

      const stored = this.get(ref);
      if (typeof stored === 'string' && stored.trim().length > 0) {
        return stored.trim();
      }
    }
    return '';
  }

  async resolveSecretAsync(
    secretRef: string,
    options?: ResolveSecretAsyncOptions,
  ): Promise<string> {
    if (options?.signal?.aborted) {
      throw createAbortError(options.signal.reason);
    }

    const ref = secretRef.trim();
    if (!ref) return '';

    const plan = this.resolveExternalPlan(ref);
    if (!plan) {
      return this.get(ref)?.trim() ?? '';
    }

    const bypassCache = options?.bypassCache === true;

    if (!bypassCache) {
      const cachedPos = this.readHotPositiveCache(ref);
      if (cachedPos !== undefined) {
        return cachedPos;
      }
      const cachedNeg = this.negativeCache.get(ref);
      if (cachedNeg) {
        if (cachedNeg.expiresAt > this.now()) {
          throw new Error(cachedNeg.message);
        }
        this.negativeCache.delete(ref);
      }
    }

    const generation = this.cacheGeneration;

    if (bypassCache) {
      let raw: string;
      try {
        raw = await awaitWithCallerAbort(
          Promise.resolve().then(() => plan.execute(options?.signal)),
          options?.signal,
        );
      } catch (err: unknown) {
        if (options?.signal?.aborted) {
          throw createAbortError(options.signal.reason);
        }
        const sanitizedMsg = sanitizeErrorDetail(
          err instanceof Error ? err.message : String(err),
        );
        const finalMsg =
          sanitizedMsg || `Credential helper '${plan.scheme}' failed for '${ref}'.`;
        this.writeNegativeCache(ref, finalMsg, plan.negativeTtlMs, generation);
        throw new Error(finalMsg);
      }
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        this.writePositiveCache(ref, trimmed, plan.ttlMs, generation);
      } else {
        this.negativeCache.delete(ref);
      }
      return trimmed;
    }

    // Singleflight deduplication for concurrent normal async resolutions of the same secretRef.
    let entry = this.inFlight.get(ref);
    if (!entry) {
      const controller = new AbortController();
      const created: InFlightEntry = {
        controller,
        waiters: 0,
        abortedByAllWaiters: false,
        promise: Promise.resolve(''),
      };
      // Register inFlight before invoking plan.execute so finally() always cleans up
      // even if an injected execRunner throws synchronously.
      this.inFlight.set(ref, created);

      const sharedPromise = (async (): Promise<string> => {
        try {
          const raw = await plan.execute(controller.signal);
          const trimmed = raw.trim();
          if (trimmed.length > 0) {
            this.writePositiveCache(ref, trimmed, plan.ttlMs, generation);
          } else {
            this.negativeCache.delete(ref);
          }
          return trimmed;
        } catch (err) {
          if (created.abortedByAllWaiters || controller.signal.aborted) {
            throw createAbortError(controller.signal.reason);
          }
          const sanitizedMsg = sanitizeErrorDetail(
            err instanceof Error ? err.message : String(err),
          );
          const finalMsg =
            sanitizedMsg || `Credential helper '${plan.scheme}' failed for '${ref}'.`;
          this.writeNegativeCache(ref, finalMsg, plan.negativeTtlMs, generation);
          throw new Error(finalMsg);
        } finally {
          if (this.inFlight.get(ref) === created) {
            this.inFlight.delete(ref);
          }
        }
      })();

      // Prevent unhandled rejection warnings when all waiters abort before child termination settles.
      sharedPromise.catch(() => {});

      Object.assign(created, { promise: sharedPromise });
      entry = created;
    }

    const activeEntry = entry;
    activeEntry.waiters += 1;

    return awaitWithCallerAbort(activeEntry.promise, options?.signal, () => {
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      if (activeEntry.waiters === 0) {
        activeEntry.abortedByAllWaiters = true;
        if (this.inFlight.get(ref) === activeEntry) {
          this.inFlight.delete(ref);
        }
        activeEntry.controller.abort();
      }
    });
  }

  async resolveProviderApiKeyAsync(
    options: ResolveProviderApiKeyAsyncOptions,
  ): Promise<string> {
    if (options.signal?.aborted) {
      throw createAbortError(options.signal.reason);
    }
    if (options.apiKeyEnv) {
      const fromEnv = process.env[options.apiKeyEnv];
      if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
        return fromEnv.trim();
      }
    }
    if (options.secretRef) {
      return this.resolveSecretAsync(options.secretRef, {
        ...(options.bypassCache !== undefined ? { bypassCache: options.bypassCache } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
    return '';
  }
}

/**
 * Local file-backed secret store with 0600 permissions.
 * Environment variables always take precedence when `apiKeyEnv` is set.
 */
export class FileSecretStore extends BaseSecretStore {
  private readonly filePath: string;

  constructor(orcHome?: string, options?: SecretStoreOptions) {
    const defaultLoader =
      !options?.senvResolver || !options?.senvAsyncResolver
        ? new SenvProviderLoader()
        : undefined;

    const senvResolver: ExternalSecretResolver =
      options?.senvResolver ?? ((ref: string) => defaultLoader!.resolveCredentialSync(ref));

    const senvAsyncResolver: AsyncExternalSecretResolver =
      options?.senvAsyncResolver ??
      (options?.senvResolver
        ? async (ref: string) => options.senvResolver!(ref)
        : (ref: string, opts) =>
            defaultLoader!.resolveCredentialAsync(
              ref,
              DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS,
              opts?.signal,
            ));

    super({
      ...options,
      senvResolver,
      senvAsyncResolver,
    });

    const dir = resolveOrcHome(orcHome);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.filePath = path.join(dir, 'secrets.json');
  }

  private readAll(): Record<string, string> {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const result: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string') result[k] = v;
        }
        return result;
      }
    } catch {
      // Treat corrupted/empty file as empty
    }
    return {};
  }

  private writeAll(data: Record<string, string>): void {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
  }

  override get(ref: string): string | undefined {
    const data = this.readAll();
    return data[ref];
  }

  override set(ref: string, value: string): void {
    const data = this.readAll();
    data[ref] = value;
    this.writeAll(data);
  }

  override delete(ref: string): void {
    const data = this.readAll();
    if (ref in data) {
      delete data[ref];
      this.writeAll(data);
    }
  }
}

export class MemorySecretStore extends BaseSecretStore {
  private readonly store = new Map<string, string>();

  constructor(options?: SecretStoreOptions) {
    super(options);
  }

  override get(ref: string): string | undefined {
    return this.store.get(ref);
  }

  override set(ref: string, value: string): void {
    this.store.set(ref, value);
  }

  override delete(ref: string): void {
    this.store.delete(ref);
  }
}

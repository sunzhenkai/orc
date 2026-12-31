import {
  normalizeSyncDomainScopeList,
  normalizeSyncServerUrl,
  type SyncChangesResponse,
  type SyncDeviceRegisterRequest,
  type SyncDeviceRegisterResponse,
  type SyncHealthResponse,
  type SyncPushRequest,
  type SyncPushResponse,
} from '../../domain/sync.js';

export const DEFAULT_HTTP_SYNC_TIMEOUT_MS = 15_000;

export interface SyncRequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SyncChangesQueryOptions extends SyncRequestOptions {
  readonly since?: number;
  readonly domains?: readonly string[];
  readonly excludeDomains?: readonly string[];
  readonly limit?: number;
}

export interface SyncTransport {
  healthz(serverUrl: string, options?: SyncRequestOptions): Promise<SyncHealthResponse>;
  registerDevice(
    serverUrl: string,
    input: SyncDeviceRegisterRequest,
    options?: SyncRequestOptions,
  ): Promise<SyncDeviceRegisterResponse>;
  getChanges(
    serverUrl: string,
    token: string,
    options?: SyncChangesQueryOptions,
  ): Promise<SyncChangesResponse>;
  pushChanges(
    serverUrl: string,
    token: string,
    request: SyncPushRequest,
    options?: SyncRequestOptions,
  ): Promise<SyncPushResponse>;
}

export interface HttpSyncClientOptions {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class SyncHttpClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'SyncHttpClientError';
    this.status = status;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Native `fetch`-based HTTP client for the `orc` sync server (`/api/v1/*`).
 */
export class HttpSyncClient implements SyncTransport {
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpSyncClientOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_SYNC_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async requestJson<T>(
    url: string,
    init: {
      readonly method: 'GET' | 'POST';
      readonly token?: string;
      readonly body?: unknown;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (init.token) {
      headers['Authorization'] = `Bearer ${init.token}`;
    }
    let bodyText: string | undefined;
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      bodyText = JSON.stringify(init.body);
    }

    const effectiveTimeoutMs = init.timeoutMs ?? this.timeoutMs;
    const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
    const combinedSignal = init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        signal: combinedSignal,
      });
    } catch (err) {
      throw new SyncHttpClientError(
        0,
        'network_error',
        `Sync request failed (${init.method} ${url}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const rawText = await response.text();
    let parsed: unknown;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = undefined;
      }
    }

    if (!response.ok) {
      const rec = isPlainRecord(parsed) ? parsed : undefined;
      const code =
        typeof rec?.['error'] === 'string' && rec['error'].trim().length > 0
          ? rec['error'].trim()
          : `http_${response.status}`;
      const message =
        typeof rec?.['message'] === 'string' && rec['message'].trim().length > 0
          ? rec['message'].trim()
          : `Sync server returned HTTP ${response.status} for ${init.method} ${url}.`;
      throw new SyncHttpClientError(response.status, code, message, rec);
    }

    if (parsed === undefined) {
      throw new SyncHttpClientError(
        response.status,
        'invalid_response',
        `Sync server returned an empty or non-JSON response for ${init.method} ${url}.`,
      );
    }

    return parsed as T;
  }

  async healthz(serverUrl: string, options?: SyncRequestOptions): Promise<SyncHealthResponse> {
    const base = normalizeSyncServerUrl(serverUrl);
    return this.requestJson<SyncHealthResponse>(`${base}/api/v1/healthz`, {
      method: 'GET',
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
  }

  async registerDevice(
    serverUrl: string,
    input: SyncDeviceRegisterRequest,
    options?: SyncRequestOptions,
  ): Promise<SyncDeviceRegisterResponse> {
    const base = normalizeSyncServerUrl(serverUrl);
    return this.requestJson<SyncDeviceRegisterResponse>(`${base}/api/v1/devices/register`, {
      method: 'POST',
      body: {
        ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
        deviceName: input.deviceName,
        bootstrapToken: input.bootstrapToken,
      },
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
  }

  async getChanges(
    serverUrl: string,
    token: string,
    options: SyncChangesQueryOptions = {},
  ): Promise<SyncChangesResponse> {
    const base = normalizeSyncServerUrl(serverUrl);
    const params = new URLSearchParams();
    if (options.since !== undefined) {
      params.set('since', String(Math.max(0, Math.floor(options.since))));
    }
    if (options.limit !== undefined) {
      params.set('limit', String(Math.max(1, Math.floor(options.limit))));
    }
    const domains = options.domains ? normalizeSyncDomainScopeList(options.domains) : [];
    if (domains.length > 0) {
      params.set('domains', domains.join(','));
    }
    const excludeDomains = options.excludeDomains
      ? normalizeSyncDomainScopeList(options.excludeDomains)
      : [];
    if (excludeDomains.length > 0) {
      params.set('excludeDomains', excludeDomains.join(','));
    }
    const qs = params.toString();
    const url = qs ? `${base}/api/v1/sync/changes?${qs}` : `${base}/api/v1/sync/changes`;
    return this.requestJson<SyncChangesResponse>(url, {
      method: 'GET',
      token,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  }

  async pushChanges(
    serverUrl: string,
    token: string,
    request: SyncPushRequest,
    options?: SyncRequestOptions,
  ): Promise<SyncPushResponse> {
    const base = normalizeSyncServerUrl(serverUrl);
    return this.requestJson<SyncPushResponse>(`${base}/api/v1/sync/push`, {
      method: 'POST',
      token,
      body: request,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
  }
}

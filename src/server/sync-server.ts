import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_SYNC_CHANGES_LIMIT,
  MAX_SYNC_CHANGES_LIMIT,
  MAX_SYNC_PUSH_BATCH_SIZE,
  normalizeSyncDomainScopeList,
  SyncChangeValidationError,
  SyncPayloadSecurityError,
  type SyncHealthResponse,
  type SyncPushChange,
} from '../domain/sync.js';
import {
  createSyncStore,
  type ISyncStore,
  type SyncStorageDriver,
} from './storage/index.js';

export const DEFAULT_SYNC_SERVER_HOST = '127.0.0.1';
export const DEFAULT_SYNC_SERVER_PORT = 8787;
export const DEFAULT_SYNC_MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface OrcSyncServerOptions {
  /** Bind host (default: `127.0.0.1`). */
  readonly host?: string;
  /** Bind port (default: `8787`; pass `0` for an ephemeral OS-assigned port). */
  readonly port?: number;
  /**
   * Database URL (`sqlite://`, `file:`, `:memory:`, `postgres://`, `postgresql://`,
   * `mysql://`). Takes precedence over `dbPath` and `dataDir`.
   */
  readonly dbUrl?: string;
  /** Data directory for `orc-sync.db` when `store`, `dbUrl`, and `dbPath` are omitted. */
  readonly dataDir?: string;
  /** Explicit SQLite database path (or `':memory:'`) when `store` and `dbUrl` are omitted. */
  readonly dbPath?: string;
  /** Optional pre-created `ISyncStore` (caller retains ownership on `close()`). */
  readonly store?: ISyncStore;
  /** Required operator bootstrap token used by `POST /api/v1/devices/register`. */
  readonly bootstrapToken: string;
  /** Maximum accepted JSON request body size in bytes (default: 2 MiB). */
  readonly maxBodyBytes?: number;
  /** Optional diagnostic logger callback. */
  readonly logger?: (message: string) => void;
}

export interface OrcSyncServerHandle {
  readonly server: http.Server;
  readonly store: ISyncStore;
  readonly driver: SyncStorageDriver;
  /** Credential-redacted database target safe for logs and CLI output. */
  readonly targetDisplay: string;
  /** Resolved SQLite file path (or `':memory:'`); omitted for remote SQL backends. */
  readonly dbPath?: string;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

interface HttpErrorLike {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

class SyncHttpError extends Error implements HttpErrorLike {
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
    this.name = 'SyncHttpError';
    this.status = status;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/**
 * Constant-time token comparison. Hashing both inputs to 32-byte SHA-256 digests first
 * prevents length-mismatch throws and avoids leaking expected token length via timing.
 */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function sendError(res: ServerResponse, err: HttpErrorLike): void {
  sendJson(res, err.status, {
    error: err.code,
    message: err.message,
    ...(err.details ?? {}),
  });
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers['authorization'];
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  const match = /^\s*Bearer\s+(.+?)\s*$/iu.exec(raw);
  return match?.[1];
}

async function readJsonBody(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBodyBytes) {
      throw new SyncHttpError(
        413,
        'payload_too_large',
        `Request body exceeds limit of ${maxBodyBytes} bytes.`,
      );
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (!rawText) {
    throw new SyncHttpError(400, 'invalid_json', 'Request body must be a JSON object.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new SyncHttpError(400, 'invalid_json', 'Request body is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyncHttpError(400, 'invalid_json', 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function parseOptionalNonNegativeInt(raw: string | null, name: string, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  if (!/^\d+$/u.test(raw.trim())) {
    throw new SyncHttpError(400, 'invalid_query', `Query parameter '${name}' must be a non-negative integer.`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new SyncHttpError(400, 'invalid_query', `Query parameter '${name}' is out of range.`);
  }
  return parsed;
}

function parseCsvParam(raw: string | null): string[] {
  if (!raw || !raw.trim()) return [];
  return normalizeSyncDomainScopeList(raw.split(','));
}

export interface OrcSyncRequestHandlerDeps {
  readonly store: ISyncStore;
  readonly bootstrapToken: string;
  readonly maxBodyBytes?: number;
  readonly logger?: (message: string) => void;
}

/**
 * Builds the `node:http` request listener for the `orc` sync server API (`/api/v1/*`).
 */
export function createOrcSyncRequestHandler(
  deps: OrcSyncRequestHandlerDeps,
): (req: IncomingMessage, res: ServerResponse) => void {
  const maxBodyBytes = deps.maxBodyBytes ?? DEFAULT_SYNC_MAX_BODY_BYTES;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendError(res, new SyncHttpError(400, 'invalid_url', 'Malformed request URL.'));
      return;
    }

    const pathname = url.pathname.replace(/\/+$/u, '') || '/';

    // 1. GET /api/v1/healthz (unauthenticated)
    if (pathname === '/api/v1/healthz') {
      if (method !== 'GET') {
        sendJson(
          res,
          405,
          { error: 'method_not_allowed', message: 'Use GET for /api/v1/healthz.' },
          { Allow: 'GET' },
        );
        return;
      }
      const body: SyncHealthResponse = {
        status: 'ok',
        service: 'orc-sync',
        protocolVersion: 'v1',
        latestSeq: await deps.store.getLatestSeq(),
        timestamp: new Date().toISOString(),
      };
      sendJson(res, 200, body);
      return;
    }

    // 2. POST /api/v1/devices/register (timing-safe bootstrapToken check)
    if (pathname === '/api/v1/devices/register') {
      if (method !== 'POST') {
        sendJson(
          res,
          405,
          { error: 'method_not_allowed', message: 'Use POST for /api/v1/devices/register.' },
          { Allow: 'POST' },
        );
        return;
      }

      const body = await readJsonBody(req, maxBodyBytes);
      const bodyBootstrapToken =
        typeof body['bootstrapToken'] === 'string' ? body['bootstrapToken'] : undefined;
      const headerBootstrapRaw = req.headers['x-bootstrap-token'];
      const headerBootstrapToken = Array.isArray(headerBootstrapRaw)
        ? headerBootstrapRaw[0]
        : headerBootstrapRaw;
      const providedToken =
        bodyBootstrapToken ?? headerBootstrapToken ?? extractBearerToken(req) ?? '';

      if (!timingSafeTokenEqual(providedToken, deps.bootstrapToken)) {
        throw new SyncHttpError(401, 'invalid_bootstrap_token', 'Invalid bootstrap token.');
      }

      const deviceName = typeof body['deviceName'] === 'string' ? body['deviceName'].trim() : '';
      if (!deviceName) {
        throw new SyncHttpError(400, 'invalid_request', 'Field "deviceName" is required.');
      }
      const deviceId =
        typeof body['deviceId'] === 'string' && body['deviceId'].trim().length > 0
          ? body['deviceId'].trim()
          : undefined;

      try {
        const registered = await deps.store.registerDevice({
          deviceName,
          ...(deviceId !== undefined ? { deviceId } : {}),
        });
        sendJson(res, 201, registered);
      } catch (err) {
        throw new SyncHttpError(
          400,
          'invalid_request',
          err instanceof Error ? err.message : 'Failed to register device.',
        );
      }
      return;
    }

    // 3. GET /api/v1/sync/changes (Bearer device token required)
    if (pathname === '/api/v1/sync/changes') {
      if (method !== 'GET') {
        sendJson(
          res,
          405,
          { error: 'method_not_allowed', message: 'Use GET for /api/v1/sync/changes.' },
          { Allow: 'GET' },
        );
        return;
      }

      const bearer = extractBearerToken(req);
      const device = bearer ? await deps.store.verifyDeviceToken(bearer) : undefined;
      if (!device) {
        throw new SyncHttpError(401, 'unauthorized', 'Missing or invalid device Bearer token.');
      }

      const since = parseOptionalNonNegativeInt(url.searchParams.get('since'), 'since', 0);
      const limit = parseOptionalNonNegativeInt(
        url.searchParams.get('limit'),
        'limit',
        DEFAULT_SYNC_CHANGES_LIMIT,
      );
      if (limit < 1 || limit > MAX_SYNC_CHANGES_LIMIT) {
        throw new SyncHttpError(
          400,
          'invalid_query',
          `Query parameter 'limit' must be between 1 and ${MAX_SYNC_CHANGES_LIMIT}.`,
        );
      }

      const domains = parseCsvParam(url.searchParams.get('domains'));
      const excludeDomains = parseCsvParam(
        url.searchParams.get('excludeDomains') ?? url.searchParams.get('exclude_domains'),
      );

      const response = await deps.store.listChanges({
        since,
        ...(domains.length > 0 ? { domains } : {}),
        ...(excludeDomains.length > 0 ? { excludeDomains } : {}),
        limit,
      });
      sendJson(res, 200, response);
      return;
    }

    // 4. POST /api/v1/sync/push (Bearer device token required; strict secret-leak rejection)
    if (pathname === '/api/v1/sync/push') {
      if (method !== 'POST') {
        sendJson(
          res,
          405,
          { error: 'method_not_allowed', message: 'Use POST for /api/v1/sync/push.' },
          { Allow: 'POST' },
        );
        return;
      }

      const bearer = extractBearerToken(req);
      const device = bearer ? await deps.store.verifyDeviceToken(bearer) : undefined;
      if (!device) {
        throw new SyncHttpError(401, 'unauthorized', 'Missing or invalid device Bearer token.');
      }

      const body = await readJsonBody(req, maxBodyBytes);
      const claimedDeviceId =
        typeof body['deviceId'] === 'string' && body['deviceId'].trim().length > 0
          ? body['deviceId'].trim()
          : undefined;
      if (claimedDeviceId !== undefined && claimedDeviceId !== device.id) {
        throw new SyncHttpError(
          403,
          'device_mismatch',
          'Request deviceId does not match authenticated device token.',
        );
      }

      const rawChanges = body['changes'];
      if (!Array.isArray(rawChanges)) {
        throw new SyncHttpError(400, 'invalid_request', 'Field "changes" must be an array.');
      }
      if (rawChanges.length > MAX_SYNC_PUSH_BATCH_SIZE) {
        throw new SyncHttpError(
          400,
          'batch_too_large',
          `Push batch size exceeds maximum of ${MAX_SYNC_PUSH_BATCH_SIZE} changes.`,
        );
      }

      try {
        const result = await deps.store.pushChanges(
          device.id,
          rawChanges as readonly SyncPushChange[],
        );
        sendJson(res, 200, result);
      } catch (err) {
        if (err instanceof SyncChangeValidationError) {
          throw new SyncHttpError(
            400,
            err.code,
            err.message,
            err.findings ? { findings: err.findings } : undefined,
          );
        }
        if (err instanceof SyncPayloadSecurityError) {
          throw new SyncHttpError(400, err.code, err.message, { findings: err.findings });
        }
        throw err;
      }
      return;
    }

    sendError(res, new SyncHttpError(404, 'not_found', `Route '${pathname}' not found.`));
  };

  return (req: IncomingMessage, res: ServerResponse): void => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (res.writableEnded) return;
      if (err instanceof SyncHttpError) {
        sendError(res, err);
        return;
      }
      deps.logger?.(
        `[orc-sync] unhandled request error: ${err instanceof Error ? err.message : String(err)}`,
      );
      sendError(res, new SyncHttpError(500, 'internal_error', 'Internal sync server error.'));
    });
  };
}

function formatListenUrl(host: string, port: number): string {
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const bracketedHost =
    displayHost.includes(':') && !displayHost.startsWith('[')
      ? `[${displayHost}]`
      : displayHost;
  return `http://${bracketedHost}:${port}`;
}

/**
 * Starts the built-in `node:http` `orc` sync server backed by SQLite, PostgreSQL, or MySQL.
 * Supports `port: 0` (ephemeral OS-assigned port) and graceful idempotent `close()`.
 */
export async function createOrcSyncServer(
  options: OrcSyncServerOptions,
): Promise<OrcSyncServerHandle> {
  const bootstrapToken = options.bootstrapToken.trim();
  if (!bootstrapToken) {
    throw new Error('bootstrapToken must be a non-empty string.');
  }

  const host = options.host?.trim() || DEFAULT_SYNC_SERVER_HOST;
  const requestedPort = options.port ?? DEFAULT_SYNC_SERVER_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`Invalid port '${requestedPort}'. Expected an integer in 0..65535.`);
  }

  const ownsStore = !options.store;
  const store =
    options.store ??
    (await createSyncStore({
      ...(options.dbUrl !== undefined ? { dbUrl: options.dbUrl } : {}),
      ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}),
      ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    }));

  const handler = createOrcSyncRequestHandler({
    store,
    bootstrapToken,
    ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });

  const server = http.createServer(handler);

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(requestedPort, host);
    });
  } catch (err) {
    if (ownsStore) {
      await store.close();
    }
    throw err;
  }

  const addr = server.address() as AddressInfo | null;
  const boundPort = addr?.port ?? requestedPort;
  const url = formatListenUrl(host, boundPort);

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolve, reject) => {
      server.close((err) => {
        const finalize = (): Promise<void> => (ownsStore ? store.close() : Promise.resolve());
        void finalize().then(
          () => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          },
          (closeErr) => {
            reject(err ?? closeErr);
          },
        );
      });
      // Release idle keep-alive sockets (e.g. from native fetch) so close() completes promptly.
      server.closeIdleConnections?.();
    });
    return closePromise;
  };

  return {
    server,
    store,
    driver: store.driver,
    targetDisplay: store.targetDisplay,
    ...(store.dbPath !== undefined ? { dbPath: store.dbPath } : {}),
    host,
    port: boundPort,
    url,
    close,
  };
}

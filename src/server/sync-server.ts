import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_SYNC_CHANGES_LIMIT,
  isSyncEntityType,
  MAX_SYNC_CHANGES_LIMIT,
  MAX_SYNC_PUSH_BATCH_SIZE,
  normalizeSyncDomainScopeList,
  SyncChangeValidationError,
  SyncPayloadSecurityError,
  type SyncEntityType,
  type SyncHealthResponse,
  type SyncPushChange,
} from '../domain/sync.js';
import {
  createSyncStore,
  type ISyncStore,
  type SyncEntityRecord,
  type SyncStorageDriver,
} from './storage/index.js';
import { WEB_UI_CSS, WEB_UI_HTML, WEB_UI_JS } from './web-ui/assets.js';
import {
  extractUiSessionIdFromRequest,
  UiAuthManager,
  type UiAuthMode,
} from './web-ui/auth.js';

export const DEFAULT_SYNC_SERVER_HOST = '127.0.0.1';
export const DEFAULT_SYNC_SERVER_PORT = 8787;
export const DEFAULT_SYNC_MAX_BODY_BYTES = 2 * 1024 * 1024;
const UI_LOGIN_MAX_BODY_BYTES = 4096;
const DEFAULT_UI_PAGE_LIMIT = 20;
const MAX_UI_PAGE_LIMIT = 200;
const UI_ENTITY_HISTORY_LIMIT = 50;

const WEB_UI_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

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
  /** Optional dedicated read-only Web UI token (when set, UI auth accepts only this token). */
  readonly uiToken?: string;
  /** Enable the built-in read-only Web UI and `/api/v1/ui/*` routes (default: `true`). */
  readonly enableWebUi?: boolean;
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
  readonly webUiEnabled: boolean;
  readonly webUiUrl: string | null;
  readonly uiAuthMode: UiAuthMode;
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

function sendStaticAsset(
  res: ServerResponse,
  contentType: string,
  body: string,
): void {
  res.writeHead(200, {
    'Content-Type': contentType,
    ...WEB_UI_SECURITY_HEADERS,
  });
  res.end(body);
}

function parseOptionalEntityType(raw: string | null): SyncEntityType | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!isSyncEntityType(normalized)) {
    throw new SyncHttpError(
      400,
      'invalid_query',
      `Query parameter 'type' must be a valid entity type.`,
    );
  }
  return normalized;
}

function parseOptionalBoolean(raw: string | null): boolean {
  if (raw === null) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function serializeEntityForUi(entity: SyncEntityRecord): Record<string, unknown> {
  return {
    ...entity,
    payload: entity.payload ?? null,
    payloadJson:
      entity.payload === null || entity.payload === undefined
        ? null
        : JSON.stringify(entity.payload),
  };
}

function parseCsvParam(raw: string | null): string[] {
  if (!raw || !raw.trim()) return [];
  return normalizeSyncDomainScopeList(raw.split(','));
}

export interface OrcSyncRequestHandlerDeps {
  readonly store: ISyncStore;
  readonly bootstrapToken: string;
  readonly uiToken?: string;
  readonly enableWebUi?: boolean;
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
  const webUiEnabled = deps.enableWebUi !== false;
  const uiAuth = new UiAuthManager({
    ...(deps.uiToken !== undefined ? { uiToken: deps.uiToken } : {}),
    bootstrapToken: deps.bootstrapToken,
    verifyDeviceTokenReadOnly: async (token) => {
      const device = await deps.store.verifyDeviceToken(token, { touchLastSeen: false });
      return device !== undefined;
    },
  });

  const requireUiAuth = async (req: IncomingMessage): Promise<void> => {
    const auth = await uiAuth.authenticateRequest(req);
    if (!auth.authenticated) {
      throw new SyncHttpError(401, 'unauthorized', 'UI authentication required.');
    }
  };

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

    // 0. Optional read-only Web UI static shell & /api/v1/ui/* endpoints
    if (webUiEnabled) {
      if (pathname === '/' || pathname === '/ui') {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: `Use GET for ${pathname}.` },
            { Allow: 'GET' },
          );
          return;
        }
        sendStaticAsset(res, 'text/html; charset=utf-8', WEB_UI_HTML);
        return;
      }

      if (pathname === '/ui/app.css') {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use GET for /ui/app.css.' },
            { Allow: 'GET' },
          );
          return;
        }
        sendStaticAsset(res, 'text/css; charset=utf-8', WEB_UI_CSS);
        return;
      }

      if (pathname === '/ui/app.js') {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use GET for /ui/app.js.' },
            { Allow: 'GET' },
          );
          return;
        }
        sendStaticAsset(res, 'application/javascript; charset=utf-8', WEB_UI_JS);
        return;
      }

      if (pathname === '/api/v1/ui/auth/status') {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use GET for /api/v1/ui/auth/status.' },
            { Allow: 'GET' },
          );
          return;
        }
        const auth = await uiAuth.authenticateRequest(req);
        if (auth.authenticated) {
          sendJson(res, 200, {
            authenticated: true,
            authMode: uiAuth.authMode,
            authKind: auth.authKind,
          });
        } else {
          sendJson(res, 200, {
            authenticated: false,
            authMode: uiAuth.authMode,
          });
        }
        return;
      }

      if (pathname === '/api/v1/ui/auth/login') {
        if (method !== 'POST') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use POST for /api/v1/ui/auth/login.' },
            { Allow: 'POST' },
          );
          return;
        }
        const body = await readJsonBody(req, UI_LOGIN_MAX_BODY_BYTES);
        const token = typeof body['token'] === 'string' ? body['token'] : '';
        const verified = await uiAuth.verifyToken(token);
        if (!verified.ok) {
          sendJson(res, 401, { error: 'unauthorized', message: 'Invalid token.' });
          return;
        }
        const { sessionId } = uiAuth.createSession(verified.authKind);
        sendJson(
          res,
          200,
          { ok: true, authMode: uiAuth.authMode, authKind: verified.authKind },
          { 'Set-Cookie': uiAuth.buildSessionCookie(sessionId, req) },
        );
        return;
      }

      if (pathname === '/api/v1/ui/auth/logout') {
        if (method !== 'POST') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use POST for /api/v1/ui/auth/logout.' },
            { Allow: 'POST' },
          );
          return;
        }
        const sessionId = extractUiSessionIdFromRequest(req);
        if (sessionId) {
          uiAuth.revokeSession(sessionId);
        }
        sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': uiAuth.buildClearSessionCookie(req) },
        );
        return;
      }

      if (pathname === '/api/v1/ui/overview') {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use GET for /api/v1/ui/overview.' },
            { Allow: 'GET' },
          );
          return;
        }
        await requireUiAuth(req);
        const stats = await deps.store.getStats();
        sendJson(res, 200, {
          service: 'orc-sync',
          protocolVersion: 'v1',
          dialect: deps.store.driver,
          latestSeq: stats.latestSeq,
          stats,
          authMode: uiAuth.authMode,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (pathname === '/api/v1/ui/entities') {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use GET for /api/v1/ui/entities.' },
            { Allow: 'GET' },
          );
          return;
        }
        await requireUiAuth(req);
        const entityType = parseOptionalEntityType(url.searchParams.get('type'));
        const domainSlug = url.searchParams.get('domain')?.trim() || undefined;
        const includeDeleted = parseOptionalBoolean(url.searchParams.get('includeDeleted'));
        const search = url.searchParams.get('q')?.trim() || undefined;
        const rawLimit = parseOptionalNonNegativeInt(
          url.searchParams.get('limit'),
          'limit',
          DEFAULT_UI_PAGE_LIMIT,
        );
        const limit = Math.max(1, Math.min(MAX_UI_PAGE_LIMIT, rawLimit));
        const offset = parseOptionalNonNegativeInt(url.searchParams.get('offset'), 'offset', 0);

        const result = await deps.store.listEntities({
          ...(entityType !== undefined ? { entityType } : {}),
          ...(domainSlug !== undefined ? { domainSlug } : {}),
          includeDeleted,
          ...(search !== undefined ? { search } : {}),
          limit,
          offset,
        });
        sendJson(res, 200, {
          items: result.items.map(serializeEntityForUi),
          total: result.total,
          limit,
          offset,
        });
        return;
      }

      const entityDetailMatch = /^\/api\/v1\/ui\/entities\/([^/]+)\/([^/]+)$/u.exec(pathname);
      if (entityDetailMatch) {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use GET for entity detail.' },
            { Allow: 'GET' },
          );
          return;
        }
        await requireUiAuth(req);
        let rawType: string;
        let entityId: string;
        try {
          rawType = decodeURIComponent(entityDetailMatch[1]!);
          entityId = decodeURIComponent(entityDetailMatch[2]!);
        } catch {
          throw new SyncHttpError(400, 'invalid_request', 'Malformed URL encoding in entity path.');
        }
        const normalizedType = rawType.trim().toLowerCase();
        if (!isSyncEntityType(normalizedType)) {
          throw new SyncHttpError(400, 'invalid_entity_type', `Invalid entity type '${rawType}'.`);
        }
        const entity = await deps.store.getEntity(normalizedType, entityId);
        if (!entity) {
          sendJson(res, 404, { error: 'not_found', message: 'Entity not found.' });
          return;
        }
        const history = await deps.store.listRecentChanges({
          entityType: normalizedType,
          entityId,
          limit: UI_ENTITY_HISTORY_LIMIT,
        });
        sendJson(res, 200, {
          entity: serializeEntityForUi(entity),
          history: history.items,
        });
        return;
      }

      if (pathname === '/api/v1/ui/devices') {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use GET for /api/v1/ui/devices.' },
            { Allow: 'GET' },
          );
          return;
        }
        await requireUiAuth(req);
        const devices = await deps.store.listDevices();
        sendJson(res, 200, {
          items: devices.map(({ id, name, createdAt, lastSeenAt }) => ({
            id,
            name,
            createdAt,
            lastSeenAt,
          })),
        });
        return;
      }

      if (pathname === '/api/v1/ui/changes') {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'method_not_allowed', message: 'Use GET for /api/v1/ui/changes.' },
            { Allow: 'GET' },
          );
          return;
        }
        await requireUiAuth(req);
        const rawBeforeSeq = url.searchParams.get('beforeSeq');
        const beforeSeq =
          rawBeforeSeq !== null && rawBeforeSeq.trim() !== ''
            ? parseOptionalNonNegativeInt(rawBeforeSeq, 'beforeSeq', 0)
            : undefined;
        const entityType = parseOptionalEntityType(url.searchParams.get('type'));
        const entityId = url.searchParams.get('entityId')?.trim() || undefined;
        const domainSlug = url.searchParams.get('domain')?.trim() || undefined;
        const deviceId = url.searchParams.get('deviceId')?.trim() || undefined;
        const rawLimit = parseOptionalNonNegativeInt(
          url.searchParams.get('limit'),
          'limit',
          DEFAULT_UI_PAGE_LIMIT,
        );
        const limit = Math.max(1, Math.min(MAX_UI_PAGE_LIMIT, rawLimit));

        const result = await deps.store.listRecentChanges({
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(entityType !== undefined ? { entityType } : {}),
          ...(entityId !== undefined ? { entityId } : {}),
          ...(domainSlug !== undefined ? { domainSlug } : {}),
          ...(deviceId !== undefined ? { deviceId } : {}),
          limit,
        });
        const nextBeforeSeq =
          result.hasMore && result.items.length > 0
            ? result.items[result.items.length - 1]!.seq
            : null;
        sendJson(res, 200, {
          items: result.items,
          hasMore: result.hasMore,
          nextBeforeSeq,
        });
        return;
      }
    }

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

  const uiToken = options.uiToken?.trim() || undefined;
  const webUiEnabled = options.enableWebUi !== false;
  const uiAuthMode: UiAuthMode = uiToken !== undefined ? 'ui_token' : 'server_token';

  const handler = createOrcSyncRequestHandler({
    store,
    bootstrapToken,
    ...(uiToken !== undefined ? { uiToken } : {}),
    enableWebUi: webUiEnabled,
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
    webUiEnabled,
    webUiUrl: webUiEnabled ? `${url}/ui` : null,
    uiAuthMode,
    close,
  };
}

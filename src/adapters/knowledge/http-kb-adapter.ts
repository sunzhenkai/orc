import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import {
  preflightKnowledgeWrite,
  type KnowledgeAdapter,
  type KnowledgeAdapterRuntimeContext,
  type KnowledgeCapabilities,
  type KnowledgeDocRef,
  type KnowledgeDocument,
  type KnowledgeHealthResult,
  type KnowledgeSearchHit,
  type KnowledgeSearchQuery,
  type KnowledgeSearchResponse,
  type KnowledgeSourceConfig,
  type KnowledgeSpace,
  type KnowledgeWriteInput,
  type KnowledgeWriteResult,
} from '../../domain/knowledge.js';

const DEFAULT_HTTP_KB_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export interface HttpKbAdapterConfig {
  readonly healthPath: string;
  readonly spacesPath?: string;
  readonly searchPath: string;
  readonly searchMethod: 'GET' | 'POST';
  readonly readPath: string;
  readonly readByPathPath: string;
  readonly writePath: string;
  readonly writeMethod: 'POST' | 'PUT' | 'PATCH';
  readonly authHeader: string;
  readonly authScheme: string;
  readonly spaceHeader: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxRedirects: number;
}

interface HttpRawResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
  readonly finalUrl: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function normalizeEndpointPath(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function parseHttpKbConfig(source: KnowledgeSourceConfig): HttpKbAdapterConfig {
  const cfg = isPlainRecord(source.config) ? source.config : {};
  const rawSearchMethod =
    typeof cfg['searchMethod'] === 'string' ? cfg['searchMethod'].trim().toUpperCase() : 'GET';
  const searchMethod: 'GET' | 'POST' = rawSearchMethod === 'POST' ? 'POST' : 'GET';

  const rawWriteMethod =
    typeof cfg['writeMethod'] === 'string' ? cfg['writeMethod'].trim().toUpperCase() : 'POST';
  const writeMethod: 'POST' | 'PUT' | 'PATCH' =
    rawWriteMethod === 'PUT' || rawWriteMethod === 'PATCH' ? rawWriteMethod : 'POST';

  const headers: Record<string, string> = {};
  if (isPlainRecord(cfg['headers'])) {
    for (const [k, v] of Object.entries(cfg['headers'])) {
      const key = k.trim();
      const val = typeof v === 'string' ? v.trim() : '';
      if (key && val) headers[key] = val;
    }
  }

  const rawTimeout = cfg['timeoutMs'];
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.max(500, Math.min(120_000, Math.floor(rawTimeout)))
      : DEFAULT_HTTP_KB_TIMEOUT_MS;

  const rawMaxRedirects = cfg['maxRedirects'];
  const maxRedirects =
    typeof rawMaxRedirects === 'number' && Number.isFinite(rawMaxRedirects)
      ? Math.max(0, Math.min(10, Math.floor(rawMaxRedirects)))
      : DEFAULT_MAX_REDIRECTS;

  const spacesPath =
    typeof cfg['spacesPath'] === 'string' && cfg['spacesPath'].trim()
      ? normalizeEndpointPath(cfg['spacesPath'], '/spaces')
      : cfg['spacesPath'] === null
        ? undefined
        : '/spaces';

  const authHeader =
    typeof cfg['authHeader'] === 'string' && cfg['authHeader'].trim()
      ? cfg['authHeader'].trim()
      : 'Authorization';
  const authScheme =
    typeof cfg['authScheme'] === 'string' ? cfg['authScheme'].trim() : 'Bearer';
  const spaceHeader =
    typeof cfg['spaceHeader'] === 'string' && cfg['spaceHeader'].trim()
      ? cfg['spaceHeader'].trim()
      : 'X-KB-Space';

  return {
    healthPath: normalizeEndpointPath(cfg['healthPath'], '/health'),
    ...(spacesPath ? { spacesPath } : {}),
    searchPath: normalizeEndpointPath(cfg['searchPath'], '/search'),
    searchMethod,
    readPath: normalizeEndpointPath(cfg['readPath'], '/documents/{docId}'),
    readByPathPath: normalizeEndpointPath(cfg['readByPathPath'], '/documents/by-path'),
    writePath: normalizeEndpointPath(cfg['writePath'], '/documents'),
    writeMethod,
    authHeader,
    authScheme,
    spaceHeader,
    headers,
    timeoutMs,
    maxRedirects,
  };
}

function resolveCaBundle(source: KnowledgeSourceConfig): readonly string[] | undefined {
  const fromEnv = source.caCertEnv ? process.env[source.caCertEnv]?.trim() : undefined;
  const candidate = fromEnv || source.caCertPath?.trim();
  if (!candidate) return undefined;
  const resolved = path.resolve(expandHome(candidate));
  if (!fs.existsSync(resolved)) {
    throw new Error(
      `Configured CA certificate file for http-kb source '${source.id}' not found: ${resolved}`,
    );
  }
  const pem = fs.readFileSync(resolved, 'utf8');
  return [...tls.rootCertificates, pem];
}

function decodeBody(buf: Buffer, encodingHeader?: string): string {
  if (buf.length === 0) return '';
  if (encodingHeader && encodingHeader.toLowerCase().includes('gzip')) {
    try {
      return zlib.gunzipSync(buf).toString('utf8');
    } catch {
      return buf.toString('utf8');
    }
  }
  return buf.toString('utf8');
}

function isSensitiveHeaderName(name: string, configuredAuthHeader: string): boolean {
  const lower = name.trim().toLowerCase();
  if (lower === configuredAuthHeader.trim().toLowerCase()) return true;
  if (
    lower === 'authorization' ||
    lower === 'proxy-authorization' ||
    lower === 'cookie' ||
    lower === 'x-api-key' ||
    lower === 'x-auth-token'
  ) {
    return true;
  }
  return /(?:auth|token|secret|api[-_]?key|cookie)/iu.test(lower);
}

function stripSensitiveHeaders(
  headers: Readonly<Record<string, string>>,
  configuredAuthHeader: string,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (isSensitiveHeaderName(k, configuredAuthHeader)) continue;
    cleaned[k] = v;
  }
  return cleaned;
}

function sendSingleHttpRequest(options: {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBytes?: Buffer;
  readonly ca?: readonly string[];
  readonly timeoutMs: number;
}): Promise<HttpRawResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = options.url.protocol === 'https:';
    if (!isHttps && options.url.protocol !== 'http:') {
      reject(new Error(`Unsupported URL protocol '${options.url.protocol}' for http-kb adapter.`));
      return;
    }

    const reqOptions: https.RequestOptions = {
      protocol: options.url.protocol,
      hostname: options.url.hostname,
      port: options.url.port || undefined,
      path: `${options.url.pathname}${options.url.search}`,
      method: options.method,
      headers: { ...options.headers },
      timeout: options.timeoutMs,
      ...(isHttps
        ? {
            rejectUnauthorized: true,
            ...(options.ca ? { ca: [...options.ca] } : {}),
          }
        : {}),
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      res.on('end', () => {
        const encoding =
          typeof res.headers['content-encoding'] === 'string'
            ? res.headers['content-encoding']
            : undefined;
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: decodeBody(Buffer.concat(chunks), encoding),
          finalUrl: options.url.toString(),
        });
      });
    });

    req.on('timeout', () => {
      req.destroy(
        new Error(
          `http-kb request timed out after ${options.timeoutMs}ms (${options.method} ${options.url.pathname})`,
        ),
      );
    });
    req.on('error', (err) => reject(err));

    if (options.bodyBytes) {
      req.write(options.bodyBytes);
    }
    req.end();
  });
}

async function requestHttpJson(options: {
  readonly method: string;
  readonly url: string;
  readonly apiKey?: string;
  readonly spaceId?: string;
  readonly payload?: unknown;
  readonly ca?: readonly string[];
  readonly cfg: HttpKbAdapterConfig;
}): Promise<{ readonly status: number; readonly data: Record<string, unknown>; readonly finalUrl: string }> {
  let currentUrl = new URL(options.url);
  let currentMethod = options.method.toUpperCase();
  let currentHeaders: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Encoding': 'gzip',
    ...options.cfg.headers,
  };

  if (options.apiKey) {
    currentHeaders[options.cfg.authHeader] = options.cfg.authScheme
      ? `${options.cfg.authScheme} ${options.apiKey}`
      : options.apiKey;
  }
  if (options.spaceId) {
    currentHeaders[options.cfg.spaceHeader] = options.spaceId;
  }

  let bodyBytes: Buffer | undefined;
  if (options.payload !== undefined) {
    currentHeaders['Content-Type'] = 'application/json';
    bodyBytes = Buffer.from(JSON.stringify(options.payload), 'utf8');
    currentHeaders['Content-Length'] = String(bodyBytes.length);
  }

  let redirectsFollowed = 0;
  while (true) {
    const res = await sendSingleHttpRequest({
      method: currentMethod,
      url: currentUrl,
      headers: currentHeaders,
      ...(bodyBytes ? { bodyBytes } : {}),
      ...(options.ca ? { ca: options.ca } : {}),
      timeoutMs: options.cfg.timeoutMs,
    });

    const locationHeader = res.headers['location'];
    const location = typeof locationHeader === 'string' ? locationHeader.trim() : '';

    if (REDIRECT_STATUS_CODES.has(res.status) && location) {
      if (redirectsFollowed >= options.cfg.maxRedirects) {
        throw new Error(
          `http-kb exceeded maximum redirect count (${options.cfg.maxRedirects}) from ${currentUrl.toString()}.`,
        );
      }

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new Error(
          `http-kb blocked redirect to unsupported protocol '${nextUrl.protocol}'.`,
        );
      }

      // ADR 0023 security invariant: strip Authorization and secret headers on cross-origin redirects.
      if (nextUrl.origin !== currentUrl.origin) {
        currentHeaders = stripSensitiveHeaders(currentHeaders, options.cfg.authHeader);
      }

      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        bodyBytes = undefined;
        delete currentHeaders['Content-Type'];
        delete currentHeaders['Content-Length'];
      }

      currentUrl = nextUrl;
      redirectsFollowed += 1;
      continue;
    }

    if (!res.body.trim()) {
      return { status: res.status, data: {}, finalUrl: res.finalUrl };
    }
    try {
      const parsed = JSON.parse(res.body) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          status: res.status,
          data: parsed as Record<string, unknown>,
          finalUrl: res.finalUrl,
        };
      }
      return { status: res.status, data: { items: parsed }, finalUrl: res.finalUrl };
    } catch {
      return { status: res.status, data: { rawText: res.body.trim() }, finalUrl: res.finalUrl };
    }
  }
}

function requireBaseUrl(source: KnowledgeSourceConfig): string {
  const base = source.baseUrl?.trim().replace(/\/+$/u, '');
  if (!base) {
    throw new Error(`http-kb knowledge source '${source.id}' is missing required baseUrl.`);
  }
  return base;
}

function formatHttpKbError(
  label: string,
  status: number,
  data: Record<string, unknown>,
  sourceId: string,
): Error {
  const detail =
    typeof data['error'] === 'string'
      ? data['error']
      : typeof data['message'] === 'string'
        ? data['message']
        : typeof data['rawText'] === 'string'
          ? data['rawText'].slice(0, 240)
          : JSON.stringify(data).slice(0, 240);
  return new Error(`http-kb '${sourceId}' ${label} failed (HTTP ${status}): ${detail}`);
}

function extractRawHitArray(data: Record<string, unknown>): readonly unknown[] {
  if (Array.isArray(data['results'])) return data['results'];
  if (Array.isArray(data['hits'])) return data['hits'];
  if (Array.isArray(data['items'])) return data['items'];
  return [];
}

/**
 * Declarative REST/JSON KnowledgeAdapter (`kind: 'http-kb'`).
 * Enforces custom Root CA PEM merging against `tls.rootCertificates`, `rejectUnauthorized: true`,
 * cross-origin redirect secret/Authorization header stripping, and `preflightKnowledgeWrite`.
 */
export class HttpKbKnowledgeAdapter implements KnowledgeAdapter {
  readonly kind = 'http-kb' as const;
  readonly capabilities: KnowledgeCapabilities = {
    searchModes: ['hybrid', 'keyword', 'semantic'],
    read: true,
    writeModes: ['create', 'append', 'patch', 'ingest'],
    spaces: true,
    optimisticLocking: false,
  };

  async healthCheck(
    source: KnowledgeSourceConfig,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeHealthResult> {
    try {
      const base = requireBaseUrl(source);
      const cfg = parseHttpKbConfig(source);
      const apiKey = await ctx.resolveSecret(source);
      const ca = resolveCaBundle(source);

      const res = await requestHttpJson({
        method: 'GET',
        url: `${base}${cfg.healthPath}`,
        ...(apiKey ? { apiKey } : {}),
        ...(ca ? { ca } : {}),
        cfg: { ...cfg, timeoutMs: Math.min(cfg.timeoutMs, 10_000) },
      });

      if (res.status < 200 || res.status >= 300) {
        return {
          ok: false,
          sourceId: source.id,
          kind: this.kind,
          detail: `HTTP KB health endpoint returned HTTP ${res.status}`,
          error:
            typeof res.data['error'] === 'string'
              ? res.data['error']
              : `HTTP ${res.status} on ${cfg.healthPath}`,
        };
      }

      const identity =
        typeof res.data['identity'] === 'string'
          ? res.data['identity']
          : typeof res.data['user'] === 'string'
            ? res.data['user']
            : undefined;

      return {
        ok: true,
        sourceId: source.id,
        kind: this.kind,
        detail: `Connected to HTTP KB (${base}${cfg.healthPath})`,
        ...(identity ? { identity } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        sourceId: source.id,
        kind: this.kind,
        detail: 'Connection error',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listSpaces(
    source: KnowledgeSourceConfig,
    ctx: KnowledgeAdapterRuntimeContext,
    options?: { readonly writableOnly?: boolean },
  ): Promise<readonly KnowledgeSpace[]> {
    const cfg = parseHttpKbConfig(source);
    if (!cfg.spacesPath) return [];
    const base = requireBaseUrl(source);
    const apiKey = await ctx.resolveSecret(source);
    const ca = resolveCaBundle(source);

    const qs = options?.writableOnly ? '?writable=1' : '';
    const res = await requestHttpJson({
      method: 'GET',
      url: `${base}${cfg.spacesPath}${qs}`,
      ...(apiKey ? { apiKey } : {}),
      ...(ca ? { ca } : {}),
      cfg,
    });

    if (res.status === 404) return [];
    if (res.status < 200 || res.status >= 300) {
      throw formatHttpKbError(`GET ${cfg.spacesPath}`, res.status, res.data, source.id);
    }

    const rawSpaces = Array.isArray(res.data['spaces'])
      ? res.data['spaces']
      : Array.isArray(res.data['items'])
        ? res.data['items']
        : [];
    const spaces: KnowledgeSpace[] = [];
    for (const item of rawSpaces) {
      if (!isPlainRecord(item)) continue;
      const id = typeof item['id'] === 'string' ? item['id'].trim() : '';
      if (!id) continue;
      const role = typeof item['role'] === 'string' ? item['role'].trim() : undefined;
      const writable =
        item['writable'] === true || role === 'rw' || role === 'admin';
      if (options?.writableOnly && !writable) continue;
      spaces.push({
        id,
        name: typeof item['name'] === 'string' && item['name'].trim() ? item['name'].trim() : id,
        ...(role ? { role } : {}),
        writable,
        ...(typeof item['description'] === 'string' && item['description'].trim()
          ? { description: item['description'].trim() }
          : {}),
      });
    }
    return spaces;
  }

  async search(
    source: KnowledgeSourceConfig,
    query: KnowledgeSearchQuery,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeSearchResponse> {
    const base = requireBaseUrl(source);
    const cfg = parseHttpKbConfig(source);
    const apiKey = await ctx.resolveSecret(source);
    const ca = resolveCaBundle(source);
    const limit = Math.max(1, Math.min(50, query.limit ?? 10));

    let res: { readonly status: number; readonly data: Record<string, unknown> };
    if (cfg.searchMethod === 'POST') {
      res = await requestHttpJson({
        method: 'POST',
        url: `${base}${cfg.searchPath}`,
        ...(apiKey ? { apiKey } : {}),
        ...(query.space ? { spaceId: query.space } : {}),
        payload: {
          query: query.query,
          limit,
          ...(query.mode ? { mode: query.mode } : {}),
          ...(query.space ? { space: query.space } : {}),
          ...(query.spaces && query.spaces.length > 0 ? { spaces: query.spaces } : {}),
          ...(query.folder ? { folder: query.folder } : {}),
          ...(query.tags && query.tags.length > 0 ? { tags: query.tags } : {}),
          ...(query.types && query.types.length > 0 ? { types: query.types } : {}),
        },
        ...(ca ? { ca } : {}),
        cfg,
      });
    } else {
      const params = new URLSearchParams();
      params.set('q', query.query);
      params.set('limit', String(limit));
      if (query.mode) params.set('mode', query.mode);
      if (query.space) params.set('space', query.space);
      if (query.spaces && query.spaces.length > 0) params.set('spaces', query.spaces.join(','));
      if (query.folder) params.set('folder', query.folder);
      if (query.tags && query.tags.length > 0) params.set('tags', query.tags.join(','));
      if (query.types && query.types.length > 0) params.set('types', query.types.join(','));

      res = await requestHttpJson({
        method: 'GET',
        url: `${base}${cfg.searchPath}?${params.toString()}`,
        ...(apiKey ? { apiKey } : {}),
        ...(query.space ? { spaceId: query.space } : {}),
        ...(ca ? { ca } : {}),
        cfg,
      });
    }

    if (res.status < 200 || res.status >= 300) {
      throw formatHttpKbError(`${cfg.searchMethod} ${cfg.searchPath}`, res.status, res.data, source.id);
    }

    const hits: KnowledgeSearchHit[] = [];
    for (const item of extractRawHitArray(res.data)) {
      if (!isPlainRecord(item)) continue;
      const docId =
        typeof item['docId'] === 'string'
          ? item['docId']
          : typeof item['document_id'] === 'string'
            ? item['document_id']
            : typeof item['id'] === 'string'
              ? item['id']
              : '';
      const relPath =
        typeof item['path'] === 'string'
          ? item['path']
          : typeof item['relative_path'] === 'string'
            ? item['relative_path']
            : '';
      const sp =
        typeof item['space'] === 'string'
          ? item['space']
          : typeof item['space_id'] === 'string'
            ? item['space_id']
            : query.space;
      hits.push({
        sourceId: source.id,
        docId: docId || relPath,
        title:
          typeof item['title'] === 'string' && item['title'].trim()
            ? item['title'].trim()
            : '(untitled)',
        path: relPath,
        ...(sp ? { space: sp } : {}),
        ...(typeof item['pageType'] === 'string'
          ? { pageType: item['pageType'] }
          : typeof item['page_type'] === 'string'
            ? { pageType: item['page_type'] }
            : {}),
        ...(typeof item['version'] === 'number' ? { version: item['version'] } : {}),
        ...(typeof item['score'] === 'number' ? { score: item['score'] } : {}),
        ...(typeof item['matchType'] === 'string'
          ? { matchType: item['matchType'] }
          : typeof item['match_type'] === 'string'
            ? { matchType: item['match_type'] }
            : {}),
        ...(typeof item['snippet'] === 'string' && item['snippet'].trim()
          ? { snippet: item['snippet'].trim() }
          : {}),
        ...(typeof item['url'] === 'string' && item['url'].trim() ? { url: item['url'].trim() } : {}),
      });
    }

    return {
      sourceId: source.id,
      ...(typeof res.data['effectiveMode'] === 'string'
        ? { effectiveMode: res.data['effectiveMode'] }
        : typeof res.data['effective_mode'] === 'string'
          ? { effectiveMode: res.data['effective_mode'] }
          : {}),
      ...(typeof res.data['degradedReason'] === 'string'
        ? { degradedReason: res.data['degradedReason'] }
        : {}),
      hits,
    };
  }

  async read(
    source: KnowledgeSourceConfig,
    ref: KnowledgeDocRef,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeDocument> {
    if (!ref.docId?.trim() && !ref.path?.trim()) {
      throw new Error('http-kb read requires either docId or path.');
    }
    const base = requireBaseUrl(source);
    const cfg = parseHttpKbConfig(source);
    const apiKey = await ctx.resolveSecret(source);
    const ca = resolveCaBundle(source);
    const space = ref.space?.trim() || source.defaultSpace?.trim();

    const params = new URLSearchParams();
    if (ref.heading?.trim()) params.set('heading', ref.heading.trim());
    if (ref.outlineOnly) params.set('outline_only', 'true');
    if (ref.metaOnly) params.set('meta_only', 'true');
    if (space) params.set('space', space);

    let url: string;
    if (ref.docId?.trim()) {
      const encodedId = encodeURIComponent(ref.docId.trim());
      const resolvedPath = cfg.readPath.includes('{docId}')
        ? cfg.readPath.replace('{docId}', encodedId)
        : `${cfg.readPath.replace(/\/+$/u, '')}/${encodedId}`;
      const qs = params.toString();
      url = `${base}${resolvedPath}${qs ? `?${qs}` : ''}`;
    } else {
      params.set('path', ref.path!.trim());
      url = `${base}${cfg.readByPathPath}?${params.toString()}`;
    }

    const res = await requestHttpJson({
      method: 'GET',
      url,
      ...(apiKey ? { apiKey } : {}),
      ...(space ? { spaceId: space } : {}),
      ...(ca ? { ca } : {}),
      cfg,
    });
    if (res.status < 200 || res.status >= 300) {
      throw formatHttpKbError('read document', res.status, res.data, source.id);
    }

    const data = res.data;
    const docId =
      (typeof data['docId'] === 'string' ? data['docId'] : undefined) ??
      (typeof data['id'] === 'string' ? data['id'] : undefined) ??
      ref.docId?.trim() ??
      '';
    const tags = Array.isArray(data['tags'])
      ? data['tags'].filter((t): t is string => typeof t === 'string')
      : undefined;
    const outline = Array.isArray(data['outline'])
      ? data['outline'].map((item) => String(item))
      : undefined;
    const content =
      typeof data['content'] === 'string'
        ? data['content']
        : typeof data['rawText'] === 'string'
          ? data['rawText']
          : undefined;

    const responseSpace =
      (typeof data['space'] === 'string' && data['space'].trim()
        ? data['space'].trim()
        : undefined) ??
      (typeof data['space_id'] === 'string' && data['space_id'].trim()
        ? data['space_id'].trim()
        : undefined);
    const effectiveSpace = responseSpace ?? space;

    return {
      sourceId: source.id,
      docId,
      title:
        typeof data['title'] === 'string' && data['title'].trim()
          ? data['title'].trim()
          : '(untitled)',
      path:
        (typeof data['path'] === 'string' ? data['path'] : undefined) ??
        (typeof data['relative_path'] === 'string' ? data['relative_path'] : undefined) ??
        ref.path?.trim() ??
        '',
      ...(effectiveSpace ? { space: effectiveSpace } : {}),
      ...(typeof data['version'] === 'number' ? { version: data['version'] } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(content !== undefined && !ref.metaOnly && !ref.outlineOnly ? { content } : {}),
      ...(outline ? { outline } : {}),
      ...(typeof data['url'] === 'string' && data['url'].trim() ? { url: data['url'].trim() } : {}),
    };
  }

  async write(
    source: KnowledgeSourceConfig,
    input: KnowledgeWriteInput,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeWriteResult> {
    // Always enforce preflight guardrails even when adapter.write is invoked directly.
    const preflight = preflightKnowledgeWrite(source, input);
    if (!preflight.ok) {
      throw new Error(preflight.errors.join(' '));
    }

    const base = requireBaseUrl(source);
    const cfg = parseHttpKbConfig(source);
    const space = input.space?.trim() || source.defaultSpace?.trim();

    if (input.dryRun) {
      return {
        ok: true,
        sourceId: source.id,
        mode: input.mode,
        dryRun: true,
        ...(space ? { space } : {}),
        ...(input.docId ? { docId: input.docId } : {}),
        ...(input.path ? { path: input.path } : {}),
        detail: `Dry-run: would ${cfg.writeMethod} ${base}${cfg.writePath}`,
        ...(preflight.warnings.length > 0 ? { warnings: preflight.warnings } : {}),
      };
    }

    const apiKey = await ctx.resolveSecret(source);
    const ca = resolveCaBundle(source);

    const payload: Record<string, unknown> = {
      mode: input.mode,
      ...(space ? { space } : {}),
      ...(input.docId ? { docId: input.docId } : {}),
      ...(input.path ? { path: input.path } : {}),
      ...(input.filename ? { filename: input.filename } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.heading ? { heading: input.heading } : {}),
      ...(input.createHeadingIfMissing !== undefined
        ? { createHeadingIfMissing: input.createHeadingIfMissing }
        : {}),
      ...(input.replaceOld !== undefined ? { replaceOld: input.replaceOld } : {}),
      ...(input.replaceNew !== undefined ? { replaceNew: input.replaceNew } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
      ...(input.archiveFolder ? { archiveFolder: input.archiveFolder } : {}),
      ...(input.frontmatterMerge ? { frontmatterMerge: input.frontmatterMerge } : {}),
    };

    const res = await requestHttpJson({
      method: cfg.writeMethod,
      url: `${base}${cfg.writePath}`,
      ...(apiKey ? { apiKey } : {}),
      ...(space ? { spaceId: space } : {}),
      payload,
      ...(ca ? { ca } : {}),
      cfg,
    });
    if (res.status < 200 || res.status >= 300) {
      throw formatHttpKbError(`${cfg.writeMethod} ${cfg.writePath}`, res.status, res.data, source.id);
    }

    const docId =
      (typeof res.data['docId'] === 'string' ? res.data['docId'] : undefined) ??
      (typeof res.data['id'] === 'string' ? res.data['id'] : undefined) ??
      input.docId;
    const relPath =
      (typeof res.data['path'] === 'string' ? res.data['path'] : undefined) ??
      (typeof res.data['relative_path'] === 'string' ? res.data['relative_path'] : undefined) ??
      input.path;

    return {
      ok: true,
      sourceId: source.id,
      mode: input.mode,
      ...(space ? { space } : {}),
      ...(docId ? { docId } : {}),
      ...(relPath ? { path: relPath } : {}),
      ...(typeof res.data['version'] === 'number' ? { version: res.data['version'] } : {}),
      ...(typeof res.data['jobId'] === 'string' ? { jobId: res.data['jobId'] } : {}),
      ...(typeof res.data['status'] === 'string' ? { status: res.data['status'] } : {}),
      ...(typeof res.data['url'] === 'string' ? { url: res.data['url'] } : {}),
      ...(preflight.warnings.length > 0 ? { warnings: preflight.warnings } : {}),
    };
  }
}

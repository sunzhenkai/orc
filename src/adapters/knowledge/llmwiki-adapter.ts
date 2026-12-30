import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import type {
  KnowledgeAdapter,
  KnowledgeAdapterRuntimeContext,
  KnowledgeCapabilities,
  KnowledgeDocRef,
  KnowledgeDocument,
  KnowledgeHealthResult,
  KnowledgeJobState,
  KnowledgeJobStatusResult,
  KnowledgeSearchHit,
  KnowledgeSearchQuery,
  KnowledgeSearchResponse,
  KnowledgeSourceConfig,
  KnowledgeSpace,
  KnowledgeWriteInput,
  KnowledgeWriteResult,
} from '../../domain/knowledge.js';

const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const INGEST_WAIT_TIMEOUT_MS = 65_000;

interface HttpResponse {
  readonly status: number;
  readonly body: string;
}

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function resolveCaBundle(source: KnowledgeSourceConfig): readonly string[] | undefined {
  const fromEnv = source.caCertEnv ? process.env[source.caCertEnv]?.trim() : undefined;
  const candidate = fromEnv || source.caCertPath?.trim();
  if (!candidate) return undefined;
  const resolved = path.resolve(expandHome(candidate));
  if (!fs.existsSync(resolved)) {
    throw new Error(
      `Configured CA certificate file for knowledge source '${source.id}' not found: ${resolved}`,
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

function requestText(options: {
  readonly method: string;
  readonly url: string;
  readonly apiKey?: string;
  readonly spaceId?: string;
  readonly payload?: unknown;
  readonly ca?: readonly string[];
  readonly timeoutMs?: number;
}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(options.url);
    const isHttps = parsed.protocol === 'https:';
    if (!isHttps && parsed.protocol !== 'http:') {
      reject(new Error(`Unsupported URL protocol '${parsed.protocol}' for LLMWiki adapter.`));
      return;
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Accept-Encoding': 'gzip',
    };
    if (options.apiKey) {
      headers['Authorization'] = `Bearer ${options.apiKey}`;
    }
    if (options.spaceId) {
      headers['X-LLMWiki-Space'] = options.spaceId;
    }

    let bodyBytes: Buffer | undefined;
    if (options.payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyBytes = Buffer.from(JSON.stringify(options.payload), 'utf8');
      headers['Content-Length'] = String(bodyBytes.length);
    }

    const reqOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || undefined,
      path: `${parsed.pathname}${parsed.search}`,
      method: options.method,
      headers,
      timeout: options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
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
          body: decodeBody(Buffer.concat(chunks), encoding),
        });
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`LLMWiki request timed out after ${options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS}ms (${options.method} ${parsed.pathname})`));
    });
    req.on('error', (err) => reject(err));

    if (bodyBytes) {
      req.write(bodyBytes);
    }
    req.end();
  });
}

async function requestJson(options: {
  readonly method: string;
  readonly url: string;
  readonly apiKey?: string;
  readonly spaceId?: string;
  readonly payload?: unknown;
  readonly ca?: readonly string[];
  readonly timeoutMs?: number;
}): Promise<{ readonly status: number; readonly data: Record<string, unknown> }> {
  const res = await requestText(options);
  if (!res.body.trim()) return { status: res.status, data: {} };
  try {
    const parsed = JSON.parse(res.body) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { status: res.status, data: parsed as Record<string, unknown> };
    }
    return { status: res.status, data: { data: parsed } };
  } catch {
    return { status: res.status, data: { error: res.body.trim() } };
  }
}

function formatHttpError(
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
        : JSON.stringify(data).slice(0, 240);
  if (status === 401) {
    return new Error(
      `LLMWiki '${sourceId}' authentication failed (HTTP 401 on ${label}): ${detail}. Check your configured apiKeyEnv / secretRef.`,
    );
  }
  if (status === 403) {
    return new Error(
      `LLMWiki '${sourceId}' permission denied (HTTP 403 on ${label}): ${detail}. Verify space role (rw/admin required for writes).`,
    );
  }
  if (status === 409) {
    return new Error(
      `LLMWiki '${sourceId}' version conflict (HTTP 409 on ${label}): ${detail}. Re-read the document and retry.`,
    );
  }
  if (status === 503) {
    return new Error(
      `LLMWiki '${sourceId}' backend unavailable (HTTP 503 on ${label}): ${detail}.`,
    );
  }
  return new Error(`LLMWiki '${sourceId}' ${label} failed (HTTP ${status}): ${detail}`);
}

function requireBaseUrl(source: KnowledgeSourceConfig): string {
  const base = source.baseUrl?.trim().replace(/\/+$/u, '');
  if (!base) {
    throw new Error(`LLMWiki knowledge source '${source.id}' is missing required baseUrl.`);
  }
  return base;
}

function computeRelPath(item: Record<string, unknown>): string {
  const rel = typeof item['relative_path'] === 'string' ? item['relative_path'].trim().replace(/^\/+/u, '') : '';
  if (rel) return rel;
  const p = typeof item['path'] === 'string' ? item['path'].trim().replace(/^\/+|\/+$/gu, '') : '';
  const f = typeof item['filename'] === 'string' ? item['filename'].trim().replace(/^\/+/u, '') : '';
  if (p && f) {
    return p === f || p.endsWith(`/${f}`) ? p : `${p}/${f}`;
  }
  return p || f;
}

function buildWebUrl(baseUrl: string, docId: string | undefined, spaceId?: string): string | undefined {
  if (!docId) return undefined;
  const encodedId = encodeURIComponent(docId);
  const pathUrl = `${baseUrl}/wiki/${encodedId}`;
  if (spaceId?.trim()) {
    return `${pathUrl}?space=${encodeURIComponent(spaceId.trim())}`;
  }
  return pathUrl;
}

function normalizeWikiCreatePath(rawPath?: string): string {
  const stripped = (rawPath ?? '').trim().replace(/^\/+|\/+$/gu, '');
  if (!stripped) return '/wiki';
  if (stripped === 'wiki' || stripped.startsWith('wiki/')) return `/${stripped}`;
  if (
    stripped === 'raw' ||
    stripped.startsWith('raw/') ||
    stripped === 'sources' ||
    stripped.startsWith('sources/')
  ) {
    return `/${stripped}`;
  }
  return `/wiki/${stripped}`;
}

function extractMarkdownOutline(content: string): string[] {
  const out: string[] = [];
  let inFence = false;
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*$/u.exec(line);
    if (m?.[1] && m[2]) {
      out.push(`L${i + 1}: ${m[1]} ${m[2]}`);
    }
  }
  return out;
}

function extractMarkdownSection(content: string, heading: string): string {
  const needle = heading.trim().replace(/^#+/u, '').trim().toLowerCase();
  if (!needle) return content;
  const lines = content.split(/\r?\n/u);
  let inFence = false;
  let startIdx = -1;
  let startLevel = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*$/u.exec(line);
    if (!m?.[1] || !m[2]) continue;
    const level = m[1].length;
    const text = m[2].trim().toLowerCase();
    if (startIdx === -1) {
      if (text === needle || text.includes(needle)) {
        startIdx = i;
        startLevel = level;
      }
    } else if (level <= startLevel) {
      return lines.slice(startIdx, i).join('\n').trimEnd();
    }
  }
  if (startIdx === -1) return '';
  return lines.slice(startIdx).join('\n').trimEnd();
}

function sanitizeSlugFilename(titleOrName: string): string {
  const base = titleOrName.trim().replace(/\.md$/iu, '');
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64);
  return `${slug || 'note'}.md`;
}

export class LlmWikiKnowledgeAdapter implements KnowledgeAdapter {
  readonly kind = 'llmwiki' as const;
  readonly capabilities: KnowledgeCapabilities = {
    searchModes: ['hybrid', 'keyword', 'semantic'],
    read: true,
    writeModes: ['create', 'append', 'patch', 'ingest'],
    spaces: true,
    optimisticLocking: true,
  };

  async healthCheck(
    source: KnowledgeSourceConfig,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeHealthResult> {
    try {
      const base = requireBaseUrl(source);
      const apiKey = await ctx.resolveSecret(source);
      const ca = resolveCaBundle(source);

      const healthRes = await requestJson({
        method: 'GET',
        url: `${base}/api/v1/health`,
        ...(ca ? { ca } : {}),
        timeoutMs: 10_000,
      });
      if (healthRes.status !== 200) {
        const errText =
          typeof healthRes.data['error'] === 'string' ? healthRes.data['error'] : undefined;
        return {
          ok: false,
          sourceId: source.id,
          kind: this.kind,
          detail: `Health endpoint returned HTTP ${healthRes.status}`,
          ...(errText ? { error: errText } : {}),
        };
      }

      if (!apiKey) {
        return {
          ok: false,
          sourceId: source.id,
          kind: this.kind,
          detail: `Server reachable (${base}), but no API key could be resolved.`,
          error: 'Missing API key (configure --api-key-env, --secret-ref, or --api-key).',
        };
      }

      const meRes = await requestJson({
        method: 'GET',
        url: `${base}/api/v1/auth/me`,
        apiKey,
        ...(ca ? { ca } : {}),
        timeoutMs: 10_000,
      });
      if (meRes.status !== 200) {
        return {
          ok: false,
          sourceId: source.id,
          kind: this.kind,
          detail: `Auth check failed (HTTP ${meRes.status})`,
          error:
            typeof meRes.data['error'] === 'string'
              ? meRes.data['error']
              : `HTTP ${meRes.status} on /api/v1/auth/me`,
        };
      }

      const identity =
        typeof meRes.data['name'] === 'string'
          ? meRes.data['name']
          : typeof meRes.data['username'] === 'string'
            ? meRes.data['username']
            : typeof meRes.data['id'] === 'string'
              ? meRes.data['id']
              : undefined;
      const spaces = await this.listSpaces(source, ctx).catch(() => []);
      return {
        ok: true,
        sourceId: source.id,
        kind: this.kind,
        detail: `Connected to LLMWiki (${base})${identity ? ` as ${identity}` : ''} · ${spaces.length} visible space(s)`,
        ...(identity ? { identity } : {}),
        spacesCount: spaces.length,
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
    const base = requireBaseUrl(source);
    const apiKey = await ctx.resolveSecret(source);
    const ca = resolveCaBundle(source);
    const qs = options?.writableOnly ? '?writable=1' : '';
    const res = await requestJson({
      method: 'GET',
      url: `${base}/api/v1/spaces${qs}`,
      ...(apiKey ? { apiKey } : {}),
      ...(ca ? { ca } : {}),
    });
    if (res.status !== 200) {
      throw formatHttpError('GET /api/v1/spaces', res.status, res.data, source.id);
    }
    const rawSpaces = Array.isArray(res.data['spaces']) ? res.data['spaces'] : [];
    const spaces: KnowledgeSpace[] = [];
    for (const entry of rawSpaces) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
      if (!id) continue;
      const role = typeof rec['role'] === 'string' ? rec['role'].trim() : undefined;
      const writable = role === 'rw' || role === 'admin' || rec['writable'] === true;
      if (options?.writableOnly && !writable) continue;
      spaces.push({
        id,
        name: typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : id,
        ...(role ? { role } : {}),
        writable,
        ...(typeof rec['description'] === 'string' && rec['description'].trim()
          ? { description: rec['description'].trim() }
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
    const apiKey = await ctx.resolveSecret(source);
    const ca = resolveCaBundle(source);

    const params = new URLSearchParams();
    params.set('q', query.query);
    params.set('limit', String(Math.max(1, Math.min(50, query.limit ?? 10))));
    if (query.mode) params.set('mode', query.mode);
    if (query.folder) params.set('folder', query.folder);
    if (query.tags && query.tags.length > 0) params.set('tags', query.tags.join(','));
    if (query.types && query.types.length > 0) params.set('types', query.types.join(','));

    let spaceHeader: string | undefined;
    if (query.space?.trim()) {
      spaceHeader = query.space.trim();
      params.set('spaces', spaceHeader);
    } else if (query.spaces && query.spaces.length > 0) {
      params.set('spaces', query.spaces.join(','));
    } else {
      const visible = await this.listSpaces(source, ctx).catch(() => []);
      if (visible.length > 0) {
        params.set(
          'spaces',
          visible.map((s) => s.id).join(','),
        );
      }
    }

    const res = await requestJson({
      method: 'GET',
      url: `${base}/api/v1/search?${params.toString()}`,
      ...(apiKey ? { apiKey } : {}),
      ...(spaceHeader ? { spaceId: spaceHeader } : {}),
      ...(ca ? { ca } : {}),
    });
    if (res.status !== 200) {
      throw formatHttpError('GET /api/v1/search', res.status, res.data, source.id);
    }

    const rawResults = Array.isArray(res.data['results']) ? res.data['results'] : [];
    const hits: KnowledgeSearchHit[] = [];
    for (const item of rawResults) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const docId =
        typeof rec['document_id'] === 'string'
          ? rec['document_id']
          : typeof rec['id'] === 'string'
            ? rec['id']
            : '';
      const sp =
        (typeof rec['space_id'] === 'string' && rec['space_id'].trim()
          ? rec['space_id'].trim()
          : undefined) ??
        (typeof rec['space'] === 'string' && rec['space'].trim()
          ? rec['space'].trim()
          : undefined) ??
        spaceHeader;
      const url = buildWebUrl(base, docId || undefined, sp);
      hits.push({
        sourceId: source.id,
        docId: docId || computeRelPath(rec),
        title: typeof rec['title'] === 'string' && rec['title'].trim() ? rec['title'].trim() : '(untitled)',
        path: computeRelPath(rec),
        ...(sp ? { space: sp } : {}),
        ...(typeof rec['page_type'] === 'string' ? { pageType: rec['page_type'] } : {}),
        ...(typeof rec['version'] === 'number' ? { version: rec['version'] } : {}),
        ...(typeof rec['score'] === 'number' ? { score: rec['score'] } : {}),
        ...(typeof rec['match_type'] === 'string' ? { matchType: rec['match_type'] } : {}),
        ...(typeof rec['snippet'] === 'string' && rec['snippet'].trim()
          ? { snippet: rec['snippet'].trim() }
          : typeof rec['description'] === 'string' && rec['description'].trim()
            ? { snippet: rec['description'].trim() }
            : {}),
        ...(url ? { url } : {}),
      });
    }

    return {
      sourceId: source.id,
      ...(typeof res.data['effective_mode'] === 'string'
        ? { effectiveMode: res.data['effective_mode'] }
        : {}),
      ...(typeof res.data['degraded_reason'] === 'string' && res.data['degraded_reason'].trim()
        ? { degradedReason: res.data['degraded_reason'].trim() }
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
      throw new Error('LLMWiki read requires either docId or path.');
    }
    const base = requireBaseUrl(source);
    const apiKey = await ctx.resolveSecret(source);
    const ca = resolveCaBundle(source);
    const space = ref.space?.trim() || source.defaultSpace?.trim();

    const params = new URLSearchParams();
    params.set('include_refs', 'false');
    if (ref.outlineOnly) params.set('outline_only', 'true');
    if (ref.heading?.trim()) params.set('heading', ref.heading.trim());

    let url: string;
    if (ref.docId?.trim()) {
      const encodedId = encodeURIComponent(ref.docId.trim());
      if (ref.metaOnly || ref.outlineOnly || ref.heading?.trim()) {
        url = `${base}/api/v1/documents/${encodedId}?${params.toString()}`;
      } else {
        url = `${base}/api/v1/documents/${encodedId}/content`;
      }
    } else {
      params.set('path', ref.path!.trim());
      params.set('include_content', ref.metaOnly || ref.outlineOnly ? 'false' : 'true');
      url = `${base}/api/v1/documents/by-path?${params.toString()}`;
    }

    const res = await requestJson({
      method: 'GET',
      url,
      ...(apiKey ? { apiKey } : {}),
      ...(space ? { spaceId: space } : {}),
      ...(ca ? { ca } : {}),
    });
    if (res.status !== 200) {
      throw formatHttpError('read document', res.status, res.data, source.id);
    }

    const data = res.data;
    const docId =
      (typeof data['id'] === 'string' ? data['id'] : undefined) ??
      (typeof data['document_id'] === 'string' ? data['document_id'] : undefined) ??
      ref.docId?.trim() ??
      '';
    let content = typeof data['content'] === 'string' ? data['content'] : undefined;
    let outline: string[] | undefined;

    if (ref.outlineOnly) {
      const rawOutline = data['outline'];
      if (Array.isArray(rawOutline)) {
        outline = rawOutline.map((item) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object') {
            const o = item as Record<string, unknown>;
            const lvl = typeof o['level'] === 'number' ? o['level'] : 1;
            return `L${String(o['line'] ?? '?')}: ${'#'.repeat(Math.max(1, lvl))} ${String(o['text'] ?? '')}`;
          }
          return String(item);
        });
      } else if (content) {
        outline = extractMarkdownOutline(content);
      }
      content = undefined;
    } else if (ref.heading?.trim() && content && data['section_matched'] !== true) {
      content = extractMarkdownSection(content, ref.heading);
    }

    const tags = Array.isArray(data['tags'])
      ? data['tags'].filter((t): t is string => typeof t === 'string')
      : undefined;
    const nestedDoc =
      data['document'] && typeof data['document'] === 'object' && !Array.isArray(data['document'])
        ? (data['document'] as Record<string, unknown>)
        : undefined;
    const responseSpace =
      (typeof data['space_id'] === 'string' && data['space_id'].trim()
        ? data['space_id'].trim()
        : undefined) ??
      (typeof data['space'] === 'string' && data['space'].trim()
        ? data['space'].trim()
        : undefined) ??
      (typeof nestedDoc?.['space_id'] === 'string' && nestedDoc['space_id'].trim()
        ? nestedDoc['space_id'].trim()
        : undefined) ??
      (typeof nestedDoc?.['space'] === 'string' && nestedDoc['space'].trim()
        ? nestedDoc['space'].trim()
        : undefined);
    const effectiveSpace = responseSpace ?? space;
    const webUrl = buildWebUrl(base, docId || undefined, effectiveSpace);

    return {
      sourceId: source.id,
      docId,
      title: typeof data['title'] === 'string' && data['title'].trim() ? data['title'].trim() : '(untitled)',
      path: computeRelPath(data) || ref.path?.trim() || '',
      ...(effectiveSpace ? { space: effectiveSpace } : {}),
      ...(typeof data['version'] === 'number' ? { version: data['version'] } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(content !== undefined && !ref.metaOnly ? { content } : {}),
      ...(outline ? { outline } : {}),
      ...(webUrl ? { url: webUrl } : {}),
    };
  }

  async write(
    source: KnowledgeSourceConfig,
    input: KnowledgeWriteInput,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeWriteResult> {
    const base = requireBaseUrl(source);
    const apiKey = await ctx.resolveSecret(source);
    const ca = resolveCaBundle(source);
    const space = input.space?.trim() || source.defaultSpace?.trim() || 'default';

    if (input.mode === 'create') {
      const content = input.content?.trim() ?? '';
      if (!content) {
        throw new Error('LLMWiki create requires non-empty content.');
      }
      const title = input.title?.trim() || 'Untitled Note';
      const filename = input.filename?.trim() || sanitizeSlugFilename(title);
      const targetPath = normalizeWikiCreatePath(input.path);

      if (input.dryRun) {
        return {
          ok: true,
          sourceId: source.id,
          mode: 'create',
          dryRun: true,
          space,
          path: `${targetPath.replace(/\/+$/u, '')}/${filename}`,
          detail: `Dry-run: would POST /api/v1/documents to space '${space}'`,
        };
      }

      const payload: Record<string, unknown> = {
        filename,
        path: targetPath,
        title,
        content,
        ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
      };
      const res = await requestJson({
        method: 'POST',
        url: `${base}/api/v1/documents`,
        ...(apiKey ? { apiKey } : {}),
        spaceId: space,
        payload,
        ...(ca ? { ca } : {}),
      });
      if (res.status !== 200 && res.status !== 201) {
        throw formatHttpError('POST /api/v1/documents', res.status, res.data, source.id);
      }
      const nestedDoc =
        res.data['document'] && typeof res.data['document'] === 'object'
          ? (res.data['document'] as Record<string, unknown>)
          : undefined;
      const docId =
        (typeof res.data['id'] === 'string' ? res.data['id'] : undefined) ??
        (typeof nestedDoc?.['id'] === 'string' ? nestedDoc['id'] : undefined);
      const relPath = computeRelPath(nestedDoc ?? res.data) || `${targetPath}/${filename}`;
      const version =
        typeof res.data['version'] === 'number'
          ? res.data['version']
          : typeof nestedDoc?.['version'] === 'number'
            ? nestedDoc['version']
            : undefined;
      const webUrl = buildWebUrl(base, docId, space);
      return {
        ok: true,
        sourceId: source.id,
        mode: 'create',
        space,
        ...(docId ? { docId } : {}),
        path: relPath,
        ...(version !== undefined ? { version } : {}),
        ...(webUrl ? { url: webUrl } : {}),
      };
    }

    if (input.mode === 'patch' || input.mode === 'append') {
      const docId = input.docId?.trim();
      if (!docId) {
        throw new Error(`LLMWiki ${input.mode} requires docId.`);
      }
      const encodedId = encodeURIComponent(docId);
      const currentRes = await requestJson({
        method: 'GET',
        url: `${base}/api/v1/documents/${encodedId}`,
        ...(apiKey ? { apiKey } : {}),
        spaceId: space,
        ...(ca ? { ca } : {}),
      });
      if (currentRes.status !== 200) {
        throw formatHttpError('GET /api/v1/documents/{id}', currentRes.status, currentRes.data, source.id);
      }
      const version = currentRes.data['version'];

      let edit: Record<string, unknown>;
      const isAppend = input.mode === 'append' || (input.replaceOld === undefined && input.replaceNew === undefined);
      if (!isAppend) {
        if (input.replaceOld === undefined || input.replaceNew === undefined) {
          throw new Error('LLMWiki patch replacement requires both replaceOld and replaceNew.');
        }
        edit = {
          op: 'replace',
          old_text: input.replaceOld,
          new_text: input.replaceNew,
        };
      } else {
        const text = input.content ?? '';
        if (!text.trim()) {
          throw new Error(`LLMWiki ${input.mode} requires non-empty content.`);
        }
        edit = input.heading?.trim()
          ? {
              op: 'append_section',
              heading: input.heading.trim(),
              text,
              create_if_missing: input.createHeadingIfMissing !== false,
            }
          : { op: 'append', text };
      }

      const payload: Record<string, unknown> = {
        expected_version: version,
        dry_run: Boolean(input.dryRun),
        edits: [edit],
        ...(input.frontmatterMerge && Object.keys(input.frontmatterMerge).length > 0
          ? { frontmatter_merge: input.frontmatterMerge }
          : {}),
      };

      let patchRes = await requestJson({
        method: 'PATCH',
        url: `${base}/api/v1/documents/${encodedId}/content`,
        ...(apiKey ? { apiKey } : {}),
        spaceId: space,
        payload,
        ...(ca ? { ca } : {}),
      });

      // Fallback for older LLMWiki servers that only support plain append op
      if (patchRes.status === 400 && isAppend && (input.heading?.trim() || input.frontmatterMerge)) {
        const cleanHeading = input.heading?.trim().replace(/^#+/u, '').trim();
        const fallbackText = cleanHeading
          ? `\n\n## ${cleanHeading}\n\n${(input.content ?? '').trimStart()}`
          : (input.content ?? '');
        patchRes = await requestJson({
          method: 'PATCH',
          url: `${base}/api/v1/documents/${encodedId}/content`,
          ...(apiKey ? { apiKey } : {}),
          spaceId: space,
          payload: {
            expected_version: version,
            dry_run: Boolean(input.dryRun),
            edits: [{ op: 'append', text: fallbackText }],
          },
          ...(ca ? { ca } : {}),
        });
      }

      if (patchRes.status !== 200) {
        throw formatHttpError('PATCH /api/v1/documents/{id}/content', patchRes.status, patchRes.data, source.id);
      }
      const nextVersion =
        typeof patchRes.data['version'] === 'number'
          ? patchRes.data['version']
          : typeof version === 'number'
            ? version
            : undefined;
      const webUrl = buildWebUrl(base, docId, space);
      return {
        ok: true,
        sourceId: source.id,
        mode: input.mode,
        ...(input.dryRun ? { dryRun: true } : {}),
        space,
        docId,
        path: computeRelPath(patchRes.data) || computeRelPath(currentRes.data),
        ...(nextVersion !== undefined ? { version: nextVersion } : {}),
        ...(webUrl ? { url: webUrl } : {}),
      };
    }

    // mode === 'ingest'
    const content = input.content?.trim() ?? '';
    if (!content) {
      throw new Error('LLMWiki ingest requires non-empty content.');
    }
    const title = input.title?.trim() || 'Session Knowledge Note';
    const filename = input.filename?.trim() || sanitizeSlugFilename(title);

    if (input.dryRun) {
      return {
        ok: true,
        sourceId: source.id,
        mode: 'ingest',
        dryRun: true,
        space,
        path: input.archiveFolder ? `${input.archiveFolder}/${filename}` : filename,
        detail: `Dry-run: would POST /api/v1/ingest/jobs/text to space '${space}'`,
      };
    }

    const payload: Record<string, unknown> = {
      title,
      filename,
      content,
      source_ref: 'orc',
      ...(input.path?.trim() ? { target_path: input.path.trim() } : {}),
      ...(input.archiveFolder?.trim() ? { archive_folder: input.archiveFolder.trim() } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
    };

    const res = await requestJson({
      method: 'POST',
      url: `${base}/api/v1/ingest/jobs/text?wait=30s`,
      ...(apiKey ? { apiKey } : {}),
      spaceId: space,
      payload,
      ...(ca ? { ca } : {}),
      timeoutMs: INGEST_WAIT_TIMEOUT_MS,
    });
    if (res.status !== 200 && res.status !== 201) {
      throw formatHttpError('POST /api/v1/ingest/jobs/text', res.status, res.data, source.id);
    }

    const job =
      res.data['job'] && typeof res.data['job'] === 'object'
        ? (res.data['job'] as Record<string, unknown>)
        : undefined;
    const doc =
      res.data['document'] && typeof res.data['document'] === 'object'
        ? (res.data['document'] as Record<string, unknown>)
        : undefined;
    const jobId = typeof job?.['id'] === 'string' ? job['id'] : undefined;
    const status = typeof job?.['status'] === 'string' ? job['status'] : 'queued';
    const docId = typeof doc?.['id'] === 'string' ? doc['id'] : undefined;
    const webUrl = buildWebUrl(base, docId, space);

    return {
      ok: true,
      sourceId: source.id,
      mode: 'ingest',
      space,
      ...(jobId ? { jobId } : {}),
      status,
      ...(docId ? { docId } : {}),
      ...(doc ? { path: computeRelPath(doc) } : {}),
      ...(webUrl ? { url: webUrl } : {}),
    };
  }

  async getJobStatus(
    source: KnowledgeSourceConfig,
    jobId: string,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeJobStatusResult> {
    const base = requireBaseUrl(source);
    const apiKey = await ctx.resolveSecret(source);
    const ca = resolveCaBundle(source);
    const res = await requestJson({
      method: 'GET',
      url: `${base}/api/v1/ingest/jobs/${encodeURIComponent(jobId)}`,
      ...(apiKey ? { apiKey } : {}),
      ...(ca ? { ca } : {}),
      timeoutMs: 10_000,
    });
    if (res.status !== 200) {
      return {
        ok: false,
        sourceId: source.id,
        jobId,
        state: 'unknown',
        detail: `GET /api/v1/ingest/jobs/${jobId} returned HTTP ${res.status}`,
      };
    }

    const job =
      res.data['job'] && typeof res.data['job'] === 'object'
        ? (res.data['job'] as Record<string, unknown>)
        : res.data;
    const doc =
      res.data['document'] && typeof res.data['document'] === 'object'
        ? (res.data['document'] as Record<string, unknown>)
        : undefined;
    const rawStatus = typeof job['status'] === 'string' ? job['status'].trim().toLowerCase() : '';
    let state: KnowledgeJobState = 'unknown';
    if (rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'succeeded') {
      state = 'completed';
    } else if (rawStatus === 'failed' || rawStatus === 'error' || rawStatus === 'cancelled') {
      state = 'failed';
    } else if (rawStatus === 'running' || rawStatus === 'processing') {
      state = 'running';
    } else if (rawStatus === 'queued' || rawStatus === 'pending') {
      state = 'pending';
    }

    const docId =
      typeof doc?.['id'] === 'string'
        ? doc['id']
        : typeof job['document_id'] === 'string'
          ? job['document_id']
          : undefined;
    const relPath = doc ? computeRelPath(doc) : undefined;
    const version =
      typeof doc?.['version'] === 'number' && Number.isFinite(doc['version'])
        ? doc['version']
        : undefined;
    const detail =
      typeof job['error'] === 'string' && job['error'].trim()
        ? job['error'].trim()
        : typeof job['message'] === 'string' && job['message'].trim()
          ? job['message'].trim()
          : undefined;

    return {
      ok: state !== 'failed' && state !== 'unknown',
      sourceId: source.id,
      jobId,
      state,
      ...(docId ? { docId } : {}),
      ...(relPath ? { path: relPath } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(detail ? { detail } : {}),
    };
  }
}

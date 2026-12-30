import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import {
  DEFAULT_EXTERNAL_MCP_MAX_REDIRECTS,
  type ExternalMcpServerConfig,
  type ExternalMcpToolCallResult,
  type ExternalMcpToolDescriptor,
} from '../../domain/external-mcp.js';
import {
  parseMcpToolCallResult,
  parseMcpToolDescriptors,
  type ExternalMcpTransport,
} from './stdio-transport.js';

const MCP_PROTOCOL_VERSION = '2024-11-05';
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export interface StreamableHttpMcpTransportOptions {
  readonly resolveSecret: (server: ExternalMcpServerConfig) => Promise<string>;
}

interface HttpRawResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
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

function resolveCaBundle(server: ExternalMcpServerConfig): readonly string[] | undefined {
  const fromEnv = server.caCertEnv ? process.env[server.caCertEnv]?.trim() : undefined;
  const candidate = fromEnv || server.caCertPath?.trim();
  if (!candidate) return undefined;
  const resolved = path.resolve(expandHome(candidate));
  if (!fs.existsSync(resolved)) {
    throw new Error(
      `Configured CA certificate file for MCP server '${server.id}' not found: ${resolved}`,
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

function isSensitiveHeader(name: string, configuredAuthHeader: string): boolean {
  const lower = name.trim().toLowerCase();
  if (lower === configuredAuthHeader.trim().toLowerCase()) return true;
  if (
    lower === 'authorization' ||
    lower === 'proxy-authorization' ||
    lower === 'cookie' ||
    lower === 'x-api-key' ||
    lower === 'x-auth-token' ||
    lower === 'mcp-session-id'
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
    if (isSensitiveHeader(k, configuredAuthHeader)) continue;
    cleaned[k] = v;
  }
  return cleaned;
}

function extractRpcResponseFromSse(body: string, expectedId?: number): Record<string, unknown> | undefined {
  const lines = body.split(/\r?\n/u);
  let lastValid: Record<string, unknown> | undefined;
  let dataLines: string[] = [];

  const flush = (): void => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isPlainRecord(parsed)) {
        lastValid = parsed;
      }
    } catch {
      // ignore non-JSON SSE frames
    }
  };

  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    } else if (line.trim() === '') {
      flush();
      if (lastValid && expectedId !== undefined && lastValid['id'] === expectedId) {
        return lastValid;
      }
    }
  }
  flush();
  return lastValid;
}

/**
 * Streamable HTTP MCP transport (JSON-RPC over HTTP/HTTPS with SSE response support).
 * Enforces custom Root CA PEM merging against `tls.rootCertificates`, `rejectUnauthorized: true`,
 * cross-origin redirect auth/secret header stripping, and async SecretStore header resolution.
 */
export class StreamableHttpMcpTransport implements ExternalMcpTransport {
  private connected = false;
  private sessionId: string | undefined;
  private nextId = 1;

  constructor(
    private readonly server: ExternalMcpServerConfig,
    private readonly options: StreamableHttpMcpTransportOptions,
  ) {
    if (server.transport !== 'http' || !server.url) {
      throw new Error(`StreamableHttpMcpTransport requires an http server config with 'url'.`);
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.connected) return;
    await this.sendRpc(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'orc', version: '0.1.0' },
      },
      signal,
    );
    await this.sendNotification('notifications/initialized', {}, signal).catch(() => {});
    this.connected = true;
  }

  async listTools(signal?: AbortSignal): Promise<readonly ExternalMcpToolDescriptor[]> {
    if (!this.connected) {
      await this.connect(signal);
    }
    const all: ExternalMcpToolDescriptor[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const res = await this.sendRpc('tools/list', cursor ? { cursor } : {}, signal);
      if (isPlainRecord(res)) {
        all.push(...parseMcpToolDescriptors(this.server.id, res['tools']));
        const nextCursor =
          typeof res['nextCursor'] === 'string' && res['nextCursor'].trim()
            ? res['nextCursor'].trim()
            : undefined;
        if (!nextCursor) break;
        cursor = nextCursor;
      } else {
        break;
      }
    }
    return all;
  }

  async callTool(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ExternalMcpToolCallResult> {
    if (!this.connected) {
      await this.connect(signal);
    }
    const res = await this.sendRpc(
      'tools/call',
      {
        name: toolName,
        arguments: args,
      },
      signal,
    );
    return parseMcpToolCallResult(res);
  }

  async close(): Promise<void> {
    const sid = this.sessionId;
    this.connected = false;
    this.sessionId = undefined;
    if (!sid) return;
    try {
      await this.performHttpRequest('DELETE', undefined, undefined, sid);
    } catch {
      // Best-effort session teardown
    }
  }

  private async sendNotification(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.performHttpRequest(
      'POST',
      { jsonrpc: '2.0', method, params },
      signal,
    );
  }

  private async sendRpc(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;

    const res = await this.performHttpRequest(
      'POST',
      { jsonrpc: '2.0', id, method, params },
      signal,
    );

    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `MCP HTTP server '${this.server.id}' failed on '${method}' (HTTP ${res.status}): ${res.body.slice(0, 240)}`,
      );
    }

    const sessionHeader = res.headers['mcp-session-id'];
    if (typeof sessionHeader === 'string' && sessionHeader.trim()) {
      this.sessionId = sessionHeader.trim();
    }

    const contentType =
      typeof res.headers['content-type'] === 'string'
        ? res.headers['content-type'].toLowerCase()
        : '';

    let rpcMsg: Record<string, unknown> | undefined;
    if (contentType.includes('text/event-stream')) {
      rpcMsg = extractRpcResponseFromSse(res.body, id);
    } else if (res.body.trim()) {
      const parsed = JSON.parse(res.body) as unknown;
      if (isPlainRecord(parsed)) {
        rpcMsg = parsed;
      }
    }

    if (!rpcMsg) {
      throw new Error(
        `MCP HTTP server '${this.server.id}' returned empty/invalid JSON-RPC response on '${method}'.`,
      );
    }

    if (isPlainRecord(rpcMsg['error'])) {
      const msg =
        typeof rpcMsg['error']['message'] === 'string'
          ? rpcMsg['error']['message']
          : JSON.stringify(rpcMsg['error']);
      throw new Error(`MCP server '${this.server.id}' error on '${method}': ${msg}`);
    }

    return rpcMsg['result'];
  }

  private async performHttpRequest(
    method: string,
    payload: Record<string, unknown> | undefined,
    signal?: AbortSignal,
    sessionIdOverride?: string,
  ): Promise<HttpRawResponse> {
    const apiKey = await this.options.resolveSecret(this.server);
    const ca = resolveCaBundle(this.server);
    const authHeader = this.server.authHeader?.trim() || 'Authorization';
    const authScheme = this.server.authScheme !== undefined ? this.server.authScheme : 'Bearer';
    const maxRedirects = this.server.maxRedirects ?? DEFAULT_EXTERNAL_MCP_MAX_REDIRECTS;

    let currentUrl = new URL(this.server.url!);
    let currentMethod = method.toUpperCase();
    let currentHeaders: Record<string, string> = {
      Accept: 'application/json, text/event-stream',
      'Accept-Encoding': 'gzip',
      ...(this.server.headers ?? {}),
    };
    if (apiKey) {
      currentHeaders[authHeader] = authScheme ? `${authScheme} ${apiKey}` : apiKey;
    }
    const effectiveSessionId = sessionIdOverride ?? this.sessionId;
    if (effectiveSessionId) {
      currentHeaders['Mcp-Session-Id'] = effectiveSessionId;
    }

    let bodyBytes: Buffer | undefined;
    if (payload !== undefined) {
      currentHeaders['Content-Type'] = 'application/json';
      bodyBytes = Buffer.from(JSON.stringify(payload), 'utf8');
      currentHeaders['Content-Length'] = String(bodyBytes.length);
    }

    let redirects = 0;
    while (true) {
      const res = await this.sendSingleRequest({
        method: currentMethod,
        url: currentUrl,
        headers: currentHeaders,
        ...(bodyBytes ? { bodyBytes } : {}),
        ...(ca ? { ca } : {}),
        ...(signal ? { signal } : {}),
      });

      const location =
        typeof res.headers['location'] === 'string' ? res.headers['location'].trim() : '';
      if (REDIRECT_STATUS_CODES.has(res.status) && location) {
        if (redirects >= maxRedirects) {
          throw new Error(
            `MCP HTTP server '${this.server.id}' exceeded maximum redirects (${maxRedirects}).`,
          );
        }
        const nextUrl = new URL(location, currentUrl);
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          throw new Error(
            `MCP HTTP server '${this.server.id}' blocked redirect to unsupported protocol '${nextUrl.protocol}'.`,
          );
        }
        if (nextUrl.origin !== currentUrl.origin) {
          currentHeaders = stripSensitiveHeaders(currentHeaders, authHeader);
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
          bodyBytes = undefined;
          delete currentHeaders['Content-Type'];
          delete currentHeaders['Content-Length'];
        }
        currentUrl = nextUrl;
        redirects += 1;
        continue;
      }

      return res;
    }
  }

  private sendSingleRequest(options: {
    readonly method: string;
    readonly url: URL;
    readonly headers: Readonly<Record<string, string>>;
    readonly bodyBytes?: Buffer;
    readonly ca?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<HttpRawResponse> {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error(`MCP HTTP request to '${this.server.id}' aborted.`));
        return;
      }

      const isHttps = options.url.protocol === 'https:';
      if (!isHttps && options.url.protocol !== 'http:') {
        reject(new Error(`Unsupported URL protocol '${options.url.protocol}' for MCP HTTP server.`));
        return;
      }

      const reqOptions: https.RequestOptions = {
        protocol: options.url.protocol,
        hostname: options.url.hostname,
        port: options.url.port || undefined,
        path: `${options.url.pathname}${options.url.search}`,
        method: options.method,
        headers: { ...options.headers },
        timeout: this.server.timeoutMs,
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
          if (onAbort && options.signal) {
            options.signal.removeEventListener('abort', onAbort);
          }
          const encoding =
            typeof res.headers['content-encoding'] === 'string'
              ? res.headers['content-encoding']
              : undefined;
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: decodeBody(Buffer.concat(chunks), encoding),
          });
        });
      });

      let onAbort: (() => void) | undefined;
      if (options.signal) {
        onAbort = () => {
          req.destroy(new Error(`MCP HTTP request to '${this.server.id}' aborted.`));
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('timeout', () => {
        req.destroy(
          new Error(
            `MCP HTTP server '${this.server.id}' timed out after ${this.server.timeoutMs}ms.`,
          ),
        );
      });
      req.on('error', (err) => {
        if (onAbort && options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
        reject(err);
      });

      if (options.bodyBytes) {
        req.write(options.bodyBytes);
      }
      req.end();
    });
  }
}

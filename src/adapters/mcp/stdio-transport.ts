import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  ExternalMcpServerConfig,
  ExternalMcpToolAnnotations,
  ExternalMcpToolCallResult,
  ExternalMcpToolDescriptor,
} from '../../domain/external-mcp.js';

export interface ExternalMcpTransport {
  connect(signal?: AbortSignal): Promise<void>;
  listTools(signal?: AbortSignal): Promise<readonly ExternalMcpToolDescriptor[]>;
  callTool(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ExternalMcpToolCallResult>;
  isConnected(): boolean;
  close(): Promise<void>;
}

const MCP_PROTOCOL_VERSION = '2024-11-05';

interface PendingRpcRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort?: () => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function parseMcpToolDescriptors(
  serverId: string,
  rawTools: unknown,
): readonly ExternalMcpToolDescriptor[] {
  if (!Array.isArray(rawTools)) return [];
  const out: ExternalMcpToolDescriptor[] = [];
  for (const item of rawTools) {
    if (!isPlainRecord(item)) continue;
    const name = typeof item['name'] === 'string' ? item['name'].trim() : '';
    if (!name) continue;
    const description =
      typeof item['description'] === 'string' ? item['description'].trim() : '';
    const inputSchema = isPlainRecord(item['inputSchema'])
      ? item['inputSchema']
      : { type: 'object', properties: {} };

    let annotations: ExternalMcpToolAnnotations | undefined;
    if (isPlainRecord(item['annotations'])) {
      const a = item['annotations'];
      annotations = {
        ...(typeof a['title'] === 'string' && a['title'].trim()
          ? { title: a['title'].trim() }
          : {}),
        ...(typeof a['readOnlyHint'] === 'boolean' ? { readOnlyHint: a['readOnlyHint'] } : {}),
        ...(typeof a['destructiveHint'] === 'boolean'
          ? { destructiveHint: a['destructiveHint'] }
          : {}),
        ...(typeof a['idempotentHint'] === 'boolean'
          ? { idempotentHint: a['idempotentHint'] }
          : {}),
        ...(typeof a['openWorldHint'] === 'boolean' ? { openWorldHint: a['openWorldHint'] } : {}),
      };
    }

    out.push({
      serverId,
      name,
      description,
      inputSchema,
      ...(annotations ? { annotations } : {}),
    });
  }
  return out;
}

export function parseMcpToolCallResult(raw: unknown): ExternalMcpToolCallResult {
  if (!isPlainRecord(raw)) {
    return {
      isError: false,
      content: typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''),
    };
  }
  const isError = raw['isError'] === true;
  const structuredContent = raw['structuredContent'];
  const rawContent = raw['content'];
  let content = '';
  if (Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const block of rawContent) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (isPlainRecord(block)) {
        if (typeof block['text'] === 'string') {
          parts.push(block['text']);
        } else if (typeof block['data'] === 'string') {
          parts.push(block['data']);
        } else {
          parts.push(JSON.stringify(block));
        }
      }
    }
    content = parts.join('\n');
  } else if (typeof rawContent === 'string') {
    content = rawContent;
  } else if (structuredContent !== undefined) {
    content = JSON.stringify(structuredContent);
  }
  return {
    isError,
    content,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

/**
 * Shell-free stdio JSON-RPC 2.0 MCP transport (`shell: false`).
 * Supports standard MCP newline-delimited JSON and gracefully parses Content-Length headers.
 */
export class StdioMcpTransport implements ExternalMcpTransport {
  private child: ChildProcessWithoutNullStreams | undefined;
  private connected = false;
  private nextId = 1;
  private stdoutBuf = Buffer.alloc(0);
  private readonly pending = new Map<number, PendingRpcRequest>();
  private stderrTail = '';

  constructor(private readonly server: ExternalMcpServerConfig) {
    if (server.transport !== 'stdio' || !server.command) {
      throw new Error(`StdioMcpTransport requires a stdio server config with 'command'.`);
    }
  }

  isConnected(): boolean {
    return this.connected && Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.isConnected()) return;
    await this.close();

    const child = spawn(this.server.command!, [...(this.server.args ?? [])], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(this.server.cwd ? { cwd: this.server.cwd } : {}),
      env: {
        ...process.env,
        ...(this.server.env ?? {}),
      },
    });
    this.child = child;
    this.stdoutBuf = Buffer.alloc(0);
    this.stderrTail = '';

    child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuf = Buffer.concat([this.stdoutBuf, chunk]);
      this.drainStdout();
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-1024);
    });

    child.on('error', (err) => {
      this.failAllPending(
        new Error(`MCP stdio server '${this.server.id}' process error: ${err.message}`),
      );
      this.connected = false;
    });

    child.on('exit', (code, sig) => {
      const detail = this.stderrTail.trim() ? ` (${this.stderrTail.trim()})` : '';
      this.failAllPending(
        new Error(
          `MCP stdio server '${this.server.id}' exited (code=${String(code)}, signal=${String(sig)})${detail}`,
        ),
      );
      this.connected = false;
      if (this.child === child) {
        this.child = undefined;
      }
    });

    await this.sendRequest(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'orc', version: '0.1.0' },
      },
      signal,
    );
    this.sendNotification('notifications/initialized', {});
    this.connected = true;
  }

  async listTools(signal?: AbortSignal): Promise<readonly ExternalMcpToolDescriptor[]> {
    if (!this.isConnected()) {
      await this.connect(signal);
    }
    const all: ExternalMcpToolDescriptor[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const res = await this.sendRequest(
        'tools/list',
        cursor ? { cursor } : {},
        signal,
      );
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
    if (!this.isConnected()) {
      await this.connect(signal);
    }
    const res = await this.sendRequest(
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
    this.connected = false;
    const child = this.child;
    this.child = undefined;
    this.failAllPending(new Error(`MCP stdio server '${this.server.id}' closed.`));
    if (!child) return;

    try {
      child.stdin.end();
    } catch {
      // ignore
    }

    if (child.exitCode !== null || child.killed) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once('exit', done);
      try {
        child.kill('SIGTERM');
      } catch {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, 1_000);
      killTimer.unref?.();
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    const child = this.child;
    if (!child || !child.stdin.writable) return;
    const line = `${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`;
    child.stdin.write(line);
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return Promise.reject(
        new Error(`MCP stdio server '${this.server.id}' stdin is not writable.`),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`MCP request '${method}' aborted.`));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        this.pending.delete(id);
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `MCP stdio server '${this.server.id}' timed out after ${this.server.timeoutMs}ms on '${method}'.`,
          ),
        );
      }, this.server.timeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          cleanup();
          reject(new Error(`MCP stdio server '${this.server.id}' request '${method}' aborted.`));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
        ...(cleanupAbort ? { cleanupAbort } : {}),
      });

      const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
      child.stdin.write(payload, (err) => {
        if (err) {
          const entry = this.pending.get(id);
          entry?.reject(
            new Error(`Failed writing to MCP stdio server '${this.server.id}': ${err.message}`),
          );
        }
      });
    });
  }

  private drainStdout(): void {
    while (this.stdoutBuf.length > 0) {
      // Support Content-Length framed messages if emitted by a server
      if (
        this.stdoutBuf.length >= 15 &&
        this.stdoutBuf.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:'
      ) {
        const sepIdx = this.stdoutBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerText = this.stdoutBuf.subarray(0, sepIdx).toString('ascii');
        const m = /content-length:\s*(\d+)/iu.exec(headerText);
        if (!m?.[1]) {
          this.stdoutBuf = this.stdoutBuf.subarray(sepIdx + 4);
          continue;
        }
        const len = Number.parseInt(m[1], 10);
        const bodyStart = sepIdx + 4;
        if (this.stdoutBuf.length < bodyStart + len) return;
        const bodyText = this.stdoutBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
        this.stdoutBuf = this.stdoutBuf.subarray(bodyStart + len);
        this.handleMessage(bodyText);
        continue;
      }

      const nlIdx = this.stdoutBuf.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = this.stdoutBuf.subarray(0, nlIdx).toString('utf8').trim();
      this.stdoutBuf = this.stdoutBuf.subarray(nlIdx + 1);
      if (!line) continue;
      this.handleMessage(line);
    }
  }

  private handleMessage(rawText: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) return;
    const rawId = parsed['id'];
    if (typeof rawId !== 'number') return;
    const entry = this.pending.get(rawId);
    if (!entry) return;

    if (isPlainRecord(parsed['error'])) {
      const msg =
        typeof parsed['error']['message'] === 'string'
          ? parsed['error']['message']
          : JSON.stringify(parsed['error']);
      entry.reject(new Error(`MCP server '${this.server.id}' error: ${msg}`));
      return;
    }
    entry.resolve(parsed['result']);
  }

  private failAllPending(err: Error): void {
    for (const entry of [...this.pending.values()]) {
      entry.reject(err);
    }
    this.pending.clear();
  }
}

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

export interface McpKbToolCallRequest {
  readonly serverId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly cwd: string;
  readonly source: KnowledgeSourceConfig;
}

export interface McpKbToolCallResult {
  readonly isError?: boolean;
  readonly content: string;
  readonly structuredContent?: unknown;
}

/**
 * Pluggable MCP tool caller interface for `McpKbKnowledgeAdapter`.
 * Wired to `McpClientManager` in ADR 0023 M3, and easily stubbed in unit/contract tests.
 */
export interface McpKbToolCaller {
  callTool(request: McpKbToolCallRequest): Promise<McpKbToolCallResult>;
  isServerAvailable?(serverId: string): boolean | Promise<boolean>;
  listServerTools?(serverId: string): Promise<readonly string[]>;
}

export interface McpKbAdapterConfig {
  readonly serverId: string;
  readonly tools: {
    readonly health?: string;
    readonly listSpaces?: string;
    readonly search: string;
    readonly read: string;
    readonly write: string;
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function parseMcpKbConfig(source: KnowledgeSourceConfig): McpKbAdapterConfig {
  const cfg = isPlainRecord(source.config) ? source.config : {};
  const serverId = typeof cfg['serverId'] === 'string' ? cfg['serverId'].trim() : '';
  if (!serverId) {
    throw new Error(
      `mcp-kb knowledge source '${source.id}' is missing required config.serverId.`,
    );
  }
  const rawTools = isPlainRecord(cfg['tools']) ? cfg['tools'] : {};
  const optTool = (key: string): string | undefined =>
    typeof rawTools[key] === 'string' && rawTools[key].trim() ? rawTools[key].trim() : undefined;

  return {
    serverId,
    tools: {
      ...(optTool('health') ? { health: optTool('health')! } : {}),
      ...(optTool('listSpaces') ? { listSpaces: optTool('listSpaces')! } : {}),
      search: optTool('search') ?? 'search',
      read: optTool('read') ?? 'read',
      write: optTool('write') ?? 'write',
    },
  };
}

function parseMcpPayload(res: McpKbToolCallResult): Record<string, unknown> {
  if (isPlainRecord(res.structuredContent)) {
    return res.structuredContent;
  }
  if (Array.isArray(res.structuredContent)) {
    return { items: res.structuredContent };
  }
  const trimmed = res.content.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainRecord(parsed)) return parsed;
      if (Array.isArray(parsed)) return { items: parsed };
    } catch {
      // Fall through to plain text wrapper
    }
  }
  return { rawText: res.content };
}

/**
 * Protocol-driven `KnowledgeAdapter` (`kind: 'mcp-kb'`) that delegates knowledge operations
 * to an external MCP server through a pluggable `McpKbToolCaller` interface while enforcing
 * `preflightKnowledgeWrite` before any write invocation.
 */
export class McpKbKnowledgeAdapter implements KnowledgeAdapter {
  readonly kind = 'mcp-kb' as const;
  readonly capabilities: KnowledgeCapabilities = {
    searchModes: ['hybrid', 'keyword', 'semantic'],
    read: true,
    writeModes: ['create', 'append', 'patch', 'ingest'],
    spaces: true,
    optimisticLocking: false,
  };

  private caller: McpKbToolCaller | undefined;

  constructor(caller?: McpKbToolCaller) {
    this.caller = caller;
  }

  setToolCaller(caller: McpKbToolCaller | undefined): void {
    this.caller = caller;
  }

  hasToolCaller(): boolean {
    return this.caller !== undefined;
  }

  private requireCaller(source: KnowledgeSourceConfig): McpKbToolCaller {
    if (!this.caller) {
      throw new Error(
        `mcp-kb knowledge source '${source.id}' cannot execute because no MCP tool caller is attached (configure and connect external MCP client manager).`,
      );
    }
    return this.caller;
  }

  async healthCheck(
    source: KnowledgeSourceConfig,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeHealthResult> {
    let cfg: McpKbAdapterConfig;
    try {
      cfg = parseMcpKbConfig(source);
    } catch (err) {
      return {
        ok: false,
        sourceId: source.id,
        kind: this.kind,
        detail: 'Invalid mcp-kb configuration',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (!this.caller) {
      return {
        ok: false,
        sourceId: source.id,
        kind: this.kind,
        detail: `MCP server '${cfg.serverId}' is configured, but no MCP client caller is attached.`,
        error: 'MCP_CALLER_UNBOUND',
      };
    }

    try {
      if (this.caller.isServerAvailable) {
        const available = await this.caller.isServerAvailable(cfg.serverId);
        if (!available) {
          return {
            ok: false,
            sourceId: source.id,
            kind: this.kind,
            detail: `MCP server '${cfg.serverId}' is not configured or unavailable.`,
            error: `MCP server '${cfg.serverId}' unavailable`,
          };
        }
      }

      if (cfg.tools.health) {
        const res = await this.caller.callTool({
          serverId: cfg.serverId,
          toolName: cfg.tools.health,
          arguments: {},
          cwd: ctx.cwd,
          source,
        });
        if (res.isError) {
          return {
            ok: false,
            sourceId: source.id,
            kind: this.kind,
            detail: `MCP health tool '${cfg.tools.health}' on '${cfg.serverId}' failed`,
            error: res.content || 'MCP health check returned error',
          };
        }
        return {
          ok: true,
          sourceId: source.id,
          kind: this.kind,
          detail: `Connected to MCP KB server '${cfg.serverId}' via '${cfg.tools.health}'`,
        };
      }

      const tools = this.caller.listServerTools
        ? await this.caller.listServerTools(cfg.serverId)
        : undefined;
      return {
        ok: true,
        sourceId: source.id,
        kind: this.kind,
        detail: `Connected to MCP KB server '${cfg.serverId}'${tools ? ` (${tools.length} tool(s))` : ''}`,
      };
    } catch (err) {
      return {
        ok: false,
        sourceId: source.id,
        kind: this.kind,
        detail: `MCP KB health check failed for server '${cfg.serverId}'`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listSpaces(
    source: KnowledgeSourceConfig,
    ctx: KnowledgeAdapterRuntimeContext,
    options?: { readonly writableOnly?: boolean },
  ): Promise<readonly KnowledgeSpace[]> {
    const cfg = parseMcpKbConfig(source);
    if (!cfg.tools.listSpaces) return [];
    const caller = this.requireCaller(source);

    const res = await caller.callTool({
      serverId: cfg.serverId,
      toolName: cfg.tools.listSpaces,
      arguments: {
        ...(options?.writableOnly ? { writableOnly: true } : {}),
      },
      cwd: ctx.cwd,
      source,
    });
    if (res.isError) {
      throw new Error(
        `mcp-kb '${source.id}' listSpaces via '${cfg.serverId}/${cfg.tools.listSpaces}' failed: ${res.content}`,
      );
    }

    const data = parseMcpPayload(res);
    const rawSpaces = Array.isArray(data['spaces'])
      ? data['spaces']
      : Array.isArray(data['items'])
        ? data['items']
        : [];
    const spaces: KnowledgeSpace[] = [];
    for (const item of rawSpaces) {
      if (!isPlainRecord(item)) continue;
      const id = typeof item['id'] === 'string' ? item['id'].trim() : '';
      if (!id) continue;
      const role = typeof item['role'] === 'string' ? item['role'].trim() : undefined;
      const writable = item['writable'] === true || role === 'rw' || role === 'admin';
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
    const cfg = parseMcpKbConfig(source);
    const caller = this.requireCaller(source);

    const res = await caller.callTool({
      serverId: cfg.serverId,
      toolName: cfg.tools.search,
      arguments: {
        query: query.query,
        limit: Math.max(1, Math.min(50, query.limit ?? 10)),
        ...(query.mode ? { mode: query.mode } : {}),
        ...(query.space ? { space: query.space } : {}),
        ...(query.spaces && query.spaces.length > 0 ? { spaces: [...query.spaces] } : {}),
        ...(query.folder ? { folder: query.folder } : {}),
        ...(query.tags && query.tags.length > 0 ? { tags: [...query.tags] } : {}),
        ...(query.types && query.types.length > 0 ? { types: [...query.types] } : {}),
      },
      cwd: ctx.cwd,
      source,
    });

    if (res.isError) {
      throw new Error(
        `mcp-kb '${source.id}' search via '${cfg.serverId}/${cfg.tools.search}' failed: ${res.content}`,
      );
    }

    const data = parseMcpPayload(res);
    const rawItems = Array.isArray(data['results'])
      ? data['results']
      : Array.isArray(data['hits'])
        ? data['hits']
        : Array.isArray(data['items'])
          ? data['items']
          : [];

    const hits: KnowledgeSearchHit[] = [];
    for (const item of rawItems) {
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
        ...(typeof item['version'] === 'number' ? { version: item['version'] } : {}),
        ...(typeof item['score'] === 'number' ? { score: item['score'] } : {}),
        ...(typeof item['snippet'] === 'string' && item['snippet'].trim()
          ? { snippet: item['snippet'].trim() }
          : {}),
        ...(typeof item['url'] === 'string' && item['url'].trim() ? { url: item['url'].trim() } : {}),
      });
    }

    if (hits.length === 0 && typeof data['rawText'] === 'string' && data['rawText'].trim()) {
      hits.push({
        sourceId: source.id,
        docId: `${cfg.serverId}:result`,
        title: `${source.name} result`,
        path: '',
        ...(query.space ? { space: query.space } : {}),
        snippet: data['rawText'].trim().slice(0, 400),
      });
    }

    return {
      sourceId: source.id,
      ...(typeof data['effectiveMode'] === 'string' ? { effectiveMode: data['effectiveMode'] } : {}),
      hits,
    };
  }

  async read(
    source: KnowledgeSourceConfig,
    ref: KnowledgeDocRef,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeDocument> {
    if (!ref.docId?.trim() && !ref.path?.trim()) {
      throw new Error('mcp-kb read requires either docId or path.');
    }
    const cfg = parseMcpKbConfig(source);
    const caller = this.requireCaller(source);
    const space = ref.space?.trim() || source.defaultSpace?.trim();

    const res = await caller.callTool({
      serverId: cfg.serverId,
      toolName: cfg.tools.read,
      arguments: {
        ...(ref.docId ? { docId: ref.docId.trim() } : {}),
        ...(ref.path ? { path: ref.path.trim() } : {}),
        ...(space ? { space } : {}),
        ...(ref.heading ? { heading: ref.heading.trim() } : {}),
        ...(ref.outlineOnly ? { outlineOnly: true } : {}),
        ...(ref.metaOnly ? { metaOnly: true } : {}),
      },
      cwd: ctx.cwd,
      source,
    });

    if (res.isError) {
      throw new Error(
        `mcp-kb '${source.id}' read via '${cfg.serverId}/${cfg.tools.read}' failed: ${res.content}`,
      );
    }

    const data = parseMcpPayload(res);
    const docId =
      (typeof data['docId'] === 'string' ? data['docId'] : undefined) ??
      (typeof data['id'] === 'string' ? data['id'] : undefined) ??
      ref.docId?.trim() ??
      '';
    const content =
      typeof data['content'] === 'string'
        ? data['content']
        : typeof data['rawText'] === 'string'
          ? data['rawText']
          : undefined;
    const tags = Array.isArray(data['tags'])
      ? data['tags'].filter((t): t is string => typeof t === 'string')
      : undefined;
    const outline = Array.isArray(data['outline'])
      ? data['outline'].map((item) => String(item))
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
          : ref.path?.trim() || docId || '(untitled)',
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
    // Always enforce preflight guardrails before invoking any MCP write tool.
    const preflight = preflightKnowledgeWrite(source, input);
    if (!preflight.ok) {
      throw new Error(preflight.errors.join(' '));
    }

    const cfg = parseMcpKbConfig(source);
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
        detail: `Dry-run: would invoke MCP tool '${cfg.serverId}/${cfg.tools.write}'`,
        ...(preflight.warnings.length > 0 ? { warnings: preflight.warnings } : {}),
      };
    }

    const caller = this.requireCaller(source);
    const res = await caller.callTool({
      serverId: cfg.serverId,
      toolName: cfg.tools.write,
      arguments: {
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
      },
      cwd: ctx.cwd,
      source,
    });

    if (res.isError) {
      throw new Error(
        `mcp-kb '${source.id}' write via '${cfg.serverId}/${cfg.tools.write}' failed: ${res.content}`,
      );
    }

    const data = parseMcpPayload(res);
    const docId =
      (typeof data['docId'] === 'string' ? data['docId'] : undefined) ??
      (typeof data['id'] === 'string' ? data['id'] : undefined) ??
      input.docId;
    const relPath =
      (typeof data['path'] === 'string' ? data['path'] : undefined) ??
      (typeof data['relative_path'] === 'string' ? data['relative_path'] : undefined) ??
      input.path;

    return {
      ok: true,
      sourceId: source.id,
      mode: input.mode,
      ...(space ? { space } : {}),
      ...(docId ? { docId } : {}),
      ...(relPath ? { path: relPath } : {}),
      ...(typeof data['version'] === 'number' ? { version: data['version'] } : {}),
      ...(typeof data['jobId'] === 'string' ? { jobId: data['jobId'] } : {}),
      ...(typeof data['status'] === 'string' ? { status: data['status'] } : {}),
      ...(typeof data['url'] === 'string' ? { url: data['url'] } : {}),
      ...(typeof data['detail'] === 'string'
        ? { detail: data['detail'] }
        : typeof data['rawText'] === 'string' && data['rawText'].trim()
          ? { detail: data['rawText'].trim().slice(0, 240) }
          : {}),
      ...(preflight.warnings.length > 0 ? { warnings: preflight.warnings } : {}),
    };
  }
}

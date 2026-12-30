import type { OrcApp } from '../app/orc-app.js';
import {
  formatKnowledgeKeySource,
  parseKnowledgeSearchModeStrict,
  parseKnowledgeWriteModeStrict,
  resolveEffectiveKnowledgeSpace,
  type KnowledgeSearchMode,
  type KnowledgeWriteMode,
} from '../domain/knowledge.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((v) => (typeof v === 'string' ? v.trim() : String(v).trim()))
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/**
 * Built-in Knowledge Base Abstraction Plugin (`knowledge`):
 * exposes backend-agnostic `kb_*` tools (supporting LLMWiki, local Markdown, and future adapters)
 * with domain-scoped routing, zero-secret preflight checks, and public-write guardrails.
 */
export function createKnowledgePlugin(app: OrcApp): AgentPlugin {
  return {
    id: 'knowledge',
    name: 'Knowledge Base Abstraction Layer',
    description:
      'Search, read, and write configured knowledge bases (LLMWiki, local Markdown, or custom adapters) with secret redaction & domain isolation',
    modes: ['main', 'work_session', 'task_worker'],

    buildSystemPrompt(ctx: AgentPluginContext): string | undefined {
      const sources = app.knowledge.listSources({ domainSlug: ctx.domainSlug });
      if (sources.length === 0) return undefined;

      if (ctx.mode === 'task_worker') {
        return [
          `## Knowledge Base Tools (Domain \`${ctx.domainSlug}\`, Read-Only)`,
          '- Read-only `kb_list_sources`, `kb_search`, and `kb_read` are available when you need full content of referenced documents; writing is disabled for task workers.',
        ].join('\n');
      }

      const summaryLines = sources.map((s) => {
        const space = resolveEffectiveKnowledgeSpace(s, ctx.domainSlug);
        const adapterMissing = !app.knowledge.hasAdapter(s.kind);
        const access = adapterMissing ? 'adapter-missing' : s.readonly ? 'readonly' : 'writable';
        return `- \`${s.id}\` (${s.kind} · ${access} · visibility=${s.visibility}${space ? ` · space=${space}` : ''})`;
      });

      return [
        `## Knowledge Base Tools (Domain \`${ctx.domainSlug}\`)`,
        'External/local knowledge bases configured for this domain are available through a backend-agnostic abstraction:',
        ...summaryLines,
        '- Use `kb_list_sources`, `kb_search`, and `kb_read` to look up prior pitfalls, architecture decisions, or stale pages before duplicating work.',
        '- Use `kb_write` ONLY after user confirmation (or with `dryRun: true` to preview). Never include raw API keys/tokens/passwords; writing to `visibility=public` sources requires explicit user confirmation and `allowPublicWrite: true`.',
      ].join('\n');
    },

    createTools(ctx: AgentPluginContext): readonly RegisteredPluginTool[] {
      const enabledSources = app.knowledge.listSources({ domainSlug: ctx.domainSlug });
      if (enabledSources.length === 0) {
        return [];
      }

      const actorRole =
        ctx.mode === 'task_worker'
          ? 'worker'
          : ctx.mode === 'work_session'
            ? 'orchestrator'
            : 'operator';

      const listSourcesTool: RegisteredPluginTool = {
        pluginId: 'knowledge',
        tier: 'readonly',
        name: 'kb_list_sources',
        description:
          'List configured knowledge base sources available in the current domain (sanitized, never exposes secrets) and optionally list spaces.',
        parameters: {
          type: 'object',
          properties: {
            includeDisabled: { type: 'boolean' },
            includeSpaces: {
              type: 'boolean',
              description: 'When true, also query spaces for multi-space backends like LLMWiki',
            },
            writableSpacesOnly: { type: 'boolean' },
          },
        },
        async execute(args) {
          try {
            const includeDisabled = args['includeDisabled'] === true;
            const includeSpaces = args['includeSpaces'] === true;
            const writableOnly = args['writableSpacesOnly'] === true;
            const cfg = app.knowledge.getRegistryConfig();
            const sources = app.knowledge.listSources({
              domainSlug: ctx.domainSlug,
              includeDisabled,
            });
            const items = await Promise.all(
              sources.map(async (s) => {
                const adapter = app.knowledge.getAdapterOptional(s.kind);
                let spaces: unknown;
                let spacesError: string | undefined;
                if (includeSpaces && s.enabled && adapter?.listSpaces) {
                  try {
                    const res = await app.knowledge.listSpaces({
                      sourceId: s.id,
                      domainSlug: ctx.domainSlug,
                      writableOnly,
                      cwd: ctx.cwd,
                      role: actorRole,
                    });
                    spaces = res.spaces;
                  } catch (err) {
                    spacesError = err instanceof Error ? err.message : String(err);
                  }
                }
                return {
                  id: s.id,
                  name: s.name,
                  kind: s.kind,
                  adapterRegistered: Boolean(adapter),
                  status: !s.enabled ? 'disabled' : adapter ? 'ready' : 'adapter_missing',
                  ...(!adapter
                    ? {
                        diagnostic: `No adapter registered for kind '${s.kind}' (configuration preserved losslessly).`,
                      }
                    : {}),
                  isDefault: cfg.defaultSourceId === s.id,
                  enabled: s.enabled,
                  readonly: Boolean(s.readonly),
                  visibility: s.visibility,
                  effectiveSpace: resolveEffectiveKnowledgeSpace(s, ctx.domainSlug) ?? null,
                  domains: s.domains ?? null,
                  keySource: formatKnowledgeKeySource(s),
                  capabilities: adapter?.capabilities ?? null,
                  ...(spaces !== undefined ? { spaces } : {}),
                  ...(spacesError ? { spacesError } : {}),
                };
              }),
            );
            return {
              content: JSON.stringify({ domain: ctx.domainSlug, sources: items }, null, 2),
              isError: false,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const searchTool: RegisteredPluginTool = {
        pluginId: 'knowledge',
        tier: 'readonly',
        name: 'kb_search',
        description:
          'Search configured knowledge base(s) in the current domain (supports hybrid/keyword/semantic where backed by the adapter).',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query (natural language or exact keyword)' },
            sourceId: { type: 'string', description: 'Optional specific knowledge source ID' },
            space: { type: 'string', description: 'Optional target space ID (multi-space backends)' },
            mode: { type: 'string', enum: ['hybrid', 'keyword', 'semantic'] },
            limit: { type: 'number' },
            folder: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            types: { type: 'array', items: { type: 'string' } },
          },
          required: ['query'],
        },
        async execute(args) {
          try {
            const queryText = String(args['query'] ?? '').trim();
            if (!queryText) return { content: 'Missing required argument: query', isError: true };
            const sourceId =
              typeof args['sourceId'] === 'string' && args['sourceId'].trim()
                ? args['sourceId'].trim()
                : undefined;
            const mode: KnowledgeSearchMode | undefined =
              typeof args['mode'] === 'string' && args['mode'].trim()
                ? parseKnowledgeSearchModeStrict(args['mode'])
                : undefined;
            const space =
              typeof args['space'] === 'string' && args['space'].trim()
                ? args['space'].trim()
                : undefined;
            const folder =
              typeof args['folder'] === 'string' && args['folder'].trim()
                ? args['folder'].trim()
                : undefined;
            const tags = asStringArray(args['tags']);
            const types = asStringArray(args['types']);
            const res = await app.knowledge.search({
              ...(sourceId ? { sourceId } : {}),
              domainSlug: ctx.domainSlug,
              cwd: ctx.cwd,
              role: actorRole,
              query: {
                query: queryText,
                ...(mode ? { mode } : {}),
                ...(space ? { space } : {}),
                ...(typeof args['limit'] === 'number' ? { limit: args['limit'] } : {}),
                ...(folder ? { folder } : {}),
                ...(tags ? { tags } : {}),
                ...(types ? { types } : {}),
              },
            });
            return { content: JSON.stringify(res, null, 2), isError: false };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const readTool: RegisteredPluginTool = {
        pluginId: 'knowledge',
        tier: 'readonly',
        name: 'kb_read',
        description:
          'Read a knowledge document (full content, section by heading, outline only, or metadata only) by docId or path.',
        parameters: {
          type: 'object',
          properties: {
            sourceId: { type: 'string' },
            docId: { type: 'string' },
            path: { type: 'string' },
            space: { type: 'string' },
            heading: { type: 'string' },
            outlineOnly: { type: 'boolean' },
            metaOnly: { type: 'boolean' },
          },
        },
        async execute(args) {
          try {
            const sourceId =
              typeof args['sourceId'] === 'string' && args['sourceId'].trim()
                ? args['sourceId'].trim()
                : undefined;
            const docId =
              typeof args['docId'] === 'string' && args['docId'].trim()
                ? args['docId'].trim()
                : undefined;
            const docPath =
              typeof args['path'] === 'string' && args['path'].trim()
                ? args['path'].trim()
                : undefined;
            if (!docId && !docPath) {
              return { content: 'kb_read requires either docId or path.', isError: true };
            }
            const doc = await app.knowledge.read({
              ...(sourceId ? { sourceId } : {}),
              domainSlug: ctx.domainSlug,
              cwd: ctx.cwd,
              role: actorRole,
              ref: {
                ...(docId ? { docId } : {}),
                ...(docPath ? { path: docPath } : {}),
                ...(typeof args['space'] === 'string' && args['space'].trim()
                  ? { space: args['space'].trim() }
                  : {}),
                ...(typeof args['heading'] === 'string' && args['heading'].trim()
                  ? { heading: args['heading'].trim() }
                  : {}),
                ...(args['outlineOnly'] === true ? { outlineOnly: true } : {}),
                ...(args['metaOnly'] === true ? { metaOnly: true } : {}),
              },
            });
            return { content: JSON.stringify(doc, null, 2), isError: false };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      const writeTool: RegisteredPluginTool = {
        pluginId: 'knowledge',
        tier: 'side_effect',
        name: 'kb_write',
        description:
          'Write or update a knowledge entry in a configured writable knowledge base (create, append, patch, or ingest). Automatically blocks unredacted secrets and guards public sources.',
        parameters: {
          type: 'object',
          properties: {
            sourceId: { type: 'string' },
            mode: {
              type: 'string',
              enum: ['create', 'append', 'patch', 'ingest'],
              description: 'Write operation mode (defaults to source defaultWriteMode or create)',
            },
            space: { type: 'string' },
            docId: { type: 'string', description: 'Required for patch/append on existing remote docs' },
            path: { type: 'string', description: 'Target folder or relative document path' },
            filename: { type: 'string' },
            title: { type: 'string' },
            content: { type: 'string' },
            heading: { type: 'string' },
            createHeadingIfMissing: { type: 'boolean' },
            replaceOld: { type: 'string' },
            replaceNew: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            archiveFolder: { type: 'string' },
            frontmatterMerge: { type: 'object' },
            dryRun: { type: 'boolean' },
            allowPublicWrite: {
              type: 'boolean',
              description:
                'Must be explicitly true when writing to a visibility=public knowledge source after user confirmation',
            },
          },
        },
        async execute(args) {
          const dryRun = args['dryRun'] === true;
          if (ctx.permissionMode === 'readonly' && !dryRun) {
            return {
              content: 'Blocked kb_write in readonly permission mode (pass dryRun: true to preview).',
              isError: true,
            };
          }
          try {
            const sourceId =
              typeof args['sourceId'] === 'string' && args['sourceId'].trim()
                ? args['sourceId'].trim()
                : undefined;
            const resolved = app.knowledge.resolveSource(sourceId, ctx.domainSlug);
            const mode: KnowledgeWriteMode =
              typeof args['mode'] === 'string' && args['mode'].trim()
                ? parseKnowledgeWriteModeStrict(args['mode'])
                : resolved.defaultWriteMode ?? 'create';
            const tags = asStringArray(args['tags']);
            const fmMerge =
              args['frontmatterMerge'] &&
              typeof args['frontmatterMerge'] === 'object' &&
              !Array.isArray(args['frontmatterMerge'])
                ? (args['frontmatterMerge'] as Record<string, unknown>)
                : undefined;

            const result = await app.knowledge.write({
              sourceId: resolved.id,
              domainSlug: ctx.domainSlug,
              cwd: ctx.cwd,
              role: actorRole,
              input: {
                mode,
                ...(typeof args['space'] === 'string' && args['space'].trim()
                  ? { space: args['space'].trim() }
                  : {}),
                ...(typeof args['docId'] === 'string' && args['docId'].trim()
                  ? { docId: args['docId'].trim() }
                  : {}),
                ...(typeof args['path'] === 'string' && args['path'].trim()
                  ? { path: args['path'].trim() }
                  : {}),
                ...(typeof args['filename'] === 'string' && args['filename'].trim()
                  ? { filename: args['filename'].trim() }
                  : {}),
                ...(typeof args['title'] === 'string' && args['title'].trim()
                  ? { title: args['title'].trim() }
                  : {}),
                ...(typeof args['content'] === 'string' ? { content: args['content'] } : {}),
                ...(typeof args['heading'] === 'string' && args['heading'].trim()
                  ? { heading: args['heading'].trim() }
                  : {}),
                ...(typeof args['createHeadingIfMissing'] === 'boolean'
                  ? { createHeadingIfMissing: args['createHeadingIfMissing'] }
                  : {}),
                ...(typeof args['replaceOld'] === 'string'
                  ? { replaceOld: args['replaceOld'] }
                  : {}),
                ...(typeof args['replaceNew'] === 'string'
                  ? { replaceNew: args['replaceNew'] }
                  : {}),
                ...(tags ? { tags } : {}),
                ...(typeof args['archiveFolder'] === 'string' && args['archiveFolder'].trim()
                  ? { archiveFolder: args['archiveFolder'].trim() }
                  : {}),
                ...(fmMerge ? { frontmatterMerge: fmMerge } : {}),
                ...(dryRun ? { dryRun: true } : {}),
                ...(args['allowPublicWrite'] === true ? { allowPublicWrite: true } : {}),
              },
            });
            return { content: JSON.stringify(result, null, 2), isError: false };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };

      if (ctx.mode === 'task_worker') {
        const available = app.knowledge.listSources({ domainSlug: ctx.domainSlug });
        if (available.length === 0) return [];
        return [listSourcesTool, searchTool, readTool];
      }

      return [listSourcesTool, searchTool, readTool, writeTool];
    },
  };
}

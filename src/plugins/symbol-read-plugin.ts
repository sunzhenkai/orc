import { resolveSymbolReadEnabled } from '../domain/efficiency-flags.js';
import {
  codeOutline,
  readSymbol,
  SymbolReadError,
} from '../domain/symbol-reader.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

export interface SymbolReadPluginOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly enabled?: boolean;
  readonly maxFileBytes?: number;
  readonly disableTypeScriptAst?: boolean;
}

function formatSymbolReadError(err: unknown): string {
  if (err instanceof SymbolReadError) {
    return JSON.stringify({
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.details ?? {}),
    });
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Built-in read-only symbol reading plugin (`symbol-read`):
 * exposes `code_outline` and `read_symbol` across main, work_session, and task_worker modes
 * so agents can inspect large TypeScript/JavaScript files by symbol without reading full files.
 * Controlled by rollback switch `ORC_EXP_SYMBOL_READ=0`.
 */
export function createSymbolReadPlugin(options: SymbolReadPluginOptions = {}): AgentPlugin {
  const isEnabled = (): boolean =>
    resolveSymbolReadEnabled({
      ...(options.env ? { env: options.env } : {}),
      ...(options.enabled !== undefined ? { override: options.enabled } : {}),
    });

  return {
    id: 'symbol-read',
    name: 'Symbol Code Outline & Read',
    description:
      'Read-only TypeScript/JavaScript symbol outline and bounded declaration reader with contentVersion drift checks',
    modes: ['main', 'work_session', 'task_worker'],

    buildSystemPrompt(_ctx: AgentPluginContext): string | undefined {
      if (!isEnabled()) return undefined;
      return [
        '## Symbol-Level Code Reading (Read-Only)',
        '- On large TypeScript/JavaScript files, prefer `code_outline({ path })` followed by `read_symbol({ path, symbol, expectedVersion })` over reading the entire file. Always pass `expectedVersion` when re-reading located symbols; re-run `code_outline` if the file changed.',
      ].join('\n');
    },

    createTools(ctx: AgentPluginContext): readonly RegisteredPluginTool[] {
      if (!isEnabled()) {
        return [];
      }

      return [
        {
          pluginId: 'symbol-read',
          tier: 'readonly',
          name: 'code_outline',
          description:
            'List top-level and class member symbol declarations (name, qualifiedName, kind, line range, signature) and contentVersion hash for a workspace file without reading the full file.',
          annotations: {
            title: 'Code Outline',
            readOnlyHint: true,
            idempotentHint: true,
          },
          parameters: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'Workspace-relative path to the source file',
              },
              query: {
                type: 'string',
                description: 'Optional case-insensitive substring filter on symbol name',
              },
              kind: {
                type: 'string',
                description:
                  'Optional declaration kind filter (function|class|method|interface|type|enum|variable|namespace)',
              },
              exportedOnly: {
                type: 'boolean',
                description: 'When true, list only exported declarations',
              },
              limit: {
                type: 'number',
                description: 'Maximum symbols to return (default 100, max 500)',
              },
            },
            required: ['path'],
          },
          execute(args) {
            if (!isEnabled()) {
              return {
                content: 'Symbol reading tools are disabled (ORC_EXP_SYMBOL_READ=0).',
                isError: true,
              };
            }
            try {
              const filePath = String(args['path'] ?? '').trim();
              const result = codeOutline({
                workspaceRoot: ctx.cwd,
                filePath,
                ...(typeof args['query'] === 'string' ? { query: args['query'] } : {}),
                ...(typeof args['kind'] === 'string' ? { kind: args['kind'] } : {}),
                ...(args['exportedOnly'] === true ? { exportedOnly: true } : {}),
                ...(typeof args['limit'] === 'number' ? { limit: args['limit'] } : {}),
                ...(options.maxFileBytes !== undefined
                  ? { maxFileBytes: options.maxFileBytes }
                  : {}),
                ...(options.disableTypeScriptAst ? { disableTypeScriptAst: true } : {}),
              });
              return { content: JSON.stringify(result), isError: false };
            } catch (err) {
              return { content: formatSymbolReadError(err), isError: true };
            }
          },
        },
        {
          pluginId: 'symbol-read',
          tier: 'readonly',
          name: 'read_symbol',
          description:
            'Read a specific symbol declaration snippet (or confirmed line range) from a workspace file, returning relativePath, contentVersion, line range, and snippet. Rejects stale versions/ranges, ambiguous duplicate symbols, oversized files, and workspace escapes.',
          annotations: {
            title: 'Read Symbol',
            readOnlyHint: true,
            idempotentHint: true,
          },
          parameters: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'Workspace-relative path to the source file',
              },
              symbol: {
                type: 'string',
                description:
                  'Symbol name or qualifiedName (e.g. "retryTask" or "SessionTaskService.retryTask")',
              },
              kind: {
                type: 'string',
                description: 'Optional kind filter to disambiguate duplicate symbol names',
              },
              expectedVersion: {
                type: 'string',
                description:
                  'Optional contentVersion hash from code_outline; rejects with STALE_VERSION if file changed',
              },
              expectedStartLine: {
                type: 'number',
                description:
                  'Optional expected start line from code_outline; rejects with STALE_RANGE if symbol moved',
              },
              expectedEndLine: {
                type: 'number',
                description:
                  'Optional expected end line from code_outline; rejects with STALE_RANGE if symbol moved',
              },
              startLine: {
                type: 'number',
                description:
                  'Optional 1-based start line (to disambiguate duplicates or confirm a text-located range)',
              },
              endLine: {
                type: 'number',
                description: 'Optional 1-based inclusive end line when reading a confirmed range',
              },
              maxBytes: {
                type: 'number',
                description: 'Maximum snippet bytes to return (default 24576, max 65536)',
              },
            },
            required: ['path'],
          },
          execute(args) {
            if (!isEnabled()) {
              return {
                content: 'Symbol reading tools are disabled (ORC_EXP_SYMBOL_READ=0).',
                isError: true,
              };
            }
            try {
              const filePath = String(args['path'] ?? '').trim();
              const result = readSymbol({
                workspaceRoot: ctx.cwd,
                filePath,
                ...(typeof args['symbol'] === 'string' ? { symbol: args['symbol'] } : {}),
                ...(typeof args['kind'] === 'string' ? { kind: args['kind'] } : {}),
                ...(typeof args['expectedVersion'] === 'string'
                  ? { expectedVersion: args['expectedVersion'] }
                  : {}),
                ...(typeof args['expectedStartLine'] === 'number'
                  ? { expectedStartLine: args['expectedStartLine'] }
                  : {}),
                ...(typeof args['expectedEndLine'] === 'number'
                  ? { expectedEndLine: args['expectedEndLine'] }
                  : {}),
                ...(typeof args['startLine'] === 'number' ? { startLine: args['startLine'] } : {}),
                ...(typeof args['endLine'] === 'number' ? { endLine: args['endLine'] } : {}),
                ...(typeof args['maxBytes'] === 'number' ? { maxBytes: args['maxBytes'] } : {}),
                ...(options.maxFileBytes !== undefined
                  ? { maxFileBytes: options.maxFileBytes }
                  : {}),
                ...(options.disableTypeScriptAst ? { disableTypeScriptAst: true } : {}),
              });
              return { content: JSON.stringify(result), isError: false };
            } catch (err) {
              return { content: formatSymbolReadError(err), isError: true };
            }
          },
        },
      ];
    },
  };
}

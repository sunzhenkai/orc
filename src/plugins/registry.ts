import { extractInternalOrcMcpToolName } from '../domain/internal-mcp.js';
import {
  createSymbolReadPlugin,
  type SymbolReadPluginOptions,
} from './symbol-read-plugin.js';
import type {
  AgentMode,
  AgentPlugin,
  AgentPluginContext,
  PluginToolTier,
  RegisteredPluginTool,
} from './types.js';

export { createSymbolReadPlugin, type SymbolReadPluginOptions };

export interface ResolvedPluginBundle {
  readonly plugins: readonly AgentPlugin[];
  readonly tools: readonly RegisteredPluginTool[];
  readonly toolTierByName: ReadonlyMap<string, PluginToolTier>;
  readonly toolMetaByName: ReadonlyMap<string, RegisteredPluginTool>;
  readonly systemPrompt?: string;
}

/**
 * Strips common MCP server prefixes (e.g. `mcp__orc__todo_upsert`, `orc__todo_upsert`,
 * `orc:todo_upsert`, `orc/todo_upsert`) so permission & routing rules match uniformly
 * across native, pi, and ACP harnesses.
 */
export function normalizePluginToolName(rawName: string): string {
  return (extractInternalOrcMcpToolName(rawName) ?? rawName).trim().toLowerCase();
}

export class AgentPluginRegistry {
  private readonly plugins: AgentPlugin[] = [];

  register(plugin: AgentPlugin): void {
    const idx = this.plugins.findIndex((p) => p.id === plugin.id);
    if (idx >= 0) {
      this.plugins[idx] = plugin;
    } else {
      this.plugins.push(plugin);
    }
  }

  unregister(pluginId: string): boolean {
    const idx = this.plugins.findIndex((p) => p.id === pluginId);
    if (idx < 0) return false;
    this.plugins.splice(idx, 1);
    return true;
  }

  listPlugins(mode?: AgentMode): readonly AgentPlugin[] {
    if (!mode) return [...this.plugins];
    return this.plugins.filter((p) => p.modes.includes(mode));
  }

  resolve(ctx: AgentPluginContext): ResolvedPluginBundle {
    const activePlugins = this.listPlugins(ctx.mode);
    const tools: RegisteredPluginTool[] = [];
    const toolTierByName = new Map<string, PluginToolTier>();
    const toolMetaByName = new Map<string, RegisteredPluginTool>();
    const promptParts: string[] = [];

    for (const plugin of activePlugins) {
      const prompt = plugin.buildSystemPrompt?.(ctx)?.trim();
      if (prompt) promptParts.push(prompt);

      const created = plugin.createTools(ctx);
      for (const tool of created) {
        tools.push(tool);
        const key = tool.name.toLowerCase();
        toolTierByName.set(key, tool.tier);
        toolMetaByName.set(key, tool);
      }
    }

    const systemPrompt = promptParts.length > 0 ? promptParts.join('\n\n') : undefined;
    return {
      plugins: activePlugins,
      tools,
      toolTierByName,
      toolMetaByName,
      ...(systemPrompt ? { systemPrompt } : {}),
    };
  }
}

export function resolveToolTierFromMap(
  rawToolName: string,
  tierMap: ReadonlyMap<string, PluginToolTier>,
): PluginToolTier | undefined {
  const exact = tierMap.get(rawToolName.trim().toLowerCase());
  if (exact) return exact;
  const normalized = normalizePluginToolName(rawToolName);
  return tierMap.get(normalized);
}

export function registerBuiltInReadOnlySymbolTools(
  registry: AgentPluginRegistry,
  options?: SymbolReadPluginOptions,
): void {
  registry.register(createSymbolReadPlugin(options));
}

export function resolveToolMetaFromMap(
  rawToolName: string,
  metaMap: ReadonlyMap<string, RegisteredPluginTool>,
): RegisteredPluginTool | undefined {
  const exact = metaMap.get(rawToolName.trim().toLowerCase());
  if (exact) return exact;
  const normalized = normalizePluginToolName(rawToolName);
  return metaMap.get(normalized);
}

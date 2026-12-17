import type {
  AgentMode,
  AgentPlugin,
  AgentPluginContext,
  PluginToolTier,
  RegisteredPluginTool,
} from './types.js';

export interface ResolvedPluginBundle {
  readonly plugins: readonly AgentPlugin[];
  readonly tools: readonly RegisteredPluginTool[];
  readonly toolTierByName: ReadonlyMap<string, PluginToolTier>;
  readonly systemPrompt?: string;
}

/**
 * Strips common MCP server prefixes (e.g. `mcp__orc__todo_upsert`, `orc__todo_upsert`,
 * `orc:todo_upsert`, `orc/todo_upsert`) so permission & routing rules match uniformly
 * across native, pi, and ACP harnesses.
 */
export function normalizePluginToolName(rawName: string): string {
  let name = rawName.trim();
  if (!name) return '';
  if (name.startsWith('mcp__')) {
    const rest = name.slice(5);
    const sep = rest.indexOf('__');
    if (sep >= 0) {
      name = rest.slice(sep + 2);
    }
  } else if (name.startsWith('orc__')) {
    name = name.slice(5);
  } else if (name.startsWith('orc:')) {
    name = name.slice(4);
  } else if (name.startsWith('orc/')) {
    name = name.slice(4);
  }
  return name.trim().toLowerCase();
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
    const promptParts: string[] = [];

    for (const plugin of activePlugins) {
      const prompt = plugin.buildSystemPrompt?.(ctx)?.trim();
      if (prompt) promptParts.push(prompt);

      const created = plugin.createTools(ctx);
      for (const tool of created) {
        tools.push(tool);
        toolTierByName.set(tool.name.toLowerCase(), tool.tier);
      }
    }

    const systemPrompt = promptParts.length > 0 ? promptParts.join('\n\n') : undefined;
    return {
      plugins: activePlugins,
      tools,
      toolTierByName,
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

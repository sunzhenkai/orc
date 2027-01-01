import {
  resolveContextBudgetEnabled,
  resolvePromptSlimEnabled,
  resolveStablePromptPrefixEnabled,
  resolveTieredToolsEnabled,
  resolveToolSchemaSlimEnabled,
} from '../domain/efficiency-flags.js';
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
  /** All callable tools for the mode (core + deferred), preserving direct callability & IPC/permission lookups. */
  readonly tools: readonly RegisteredPluginTool[];
  /**
   * Tools exposed in the LLM wire schema for this turn.
   * When `ORC_EXP_TIERED_TOOLS` is enabled in `work_session` / `task_worker` modes,
   * `deferred` tools are omitted from `wireTools` while remaining callable via `tools`.
   */
  readonly wireTools: readonly RegisteredPluginTool[];
  /** Deferred tools omitted from `wireTools` for this bundle (empty when tiered exposure is disabled). */
  readonly deferredTools: readonly RegisteredPluginTool[];
  readonly toolTierByName: ReadonlyMap<string, PluginToolTier>;
  readonly toolMetaByName: ReadonlyMap<string, RegisteredPluginTool>;
  readonly systemPrompt?: string;
  /** Invariant static prompt prefix across active plugins (populated when D3 is enabled). */
  readonly staticSystemPrompt?: string;
  /** Volatile per-turn prompt tail across active plugins (populated when D3 is enabled). */
  readonly dynamicSystemPrompt?: string;
}

export interface AgentPluginRegistryOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface SlimToolSchemaOverride {
  readonly description?: string;
  readonly paramDescriptions?: Readonly<Record<string, string | null>>;
}

/** Tools strictly belonging to Layer 1 `main` Command Deck, never valid inside `work_session`. */
const WORK_SESSION_DISALLOWED_TOOLS = new Set<string>([
  'orc_doctor_evolve',
  'session_dispatch',
  'session_archive',
  'session_delete',
]);

/** Orchestrator-only task tools never valid inside an isolated `task_worker`. */
const TASK_WORKER_DISALLOWED_PREFIXES = ['session_', 'orch_', 'orc_'] as const;
const TASK_WORKER_DISALLOWED_TASK_TOOLS = new Set<string>([
  'task_set_tree',
  'task_upsert',
  'task_remove',
  'task_assign_worker',
  'task_complete',
  'task_replan',
  'task_insert',
  'task_split',
  'task_skip',
  'task_adopt_proposal',
  'task_message',
  'task_run',
  'task_dispatch',
  'task_wait',
  'task_retry',
  'task_get_output',
]);

/**
 * Rarely-used administrative, diagnostic, council, and cross-session tools classified as
 * `deferred` under Phase 4 D5 (`ORC_EXP_TIERED_TOOLS`). Omitted from routine `work_session`
 * and `task_worker` wire tool schemas while remaining directly callable via `tools` / IPC
 * and restored to wire schemas when `ORC_EXP_TIERED_TOOLS=0`.
 */
export const WORK_SESSION_DEFERRED_TOOLS: ReadonlySet<string> = new Set<string>([
  'orc_update_config',
  'orc_prompt',
  'orc_github_issue',
  'orc_record_issue',
  'orc_list_issues',
  'orc_init_workspace',
  'orc_get_config',
  'orc_get_state',
  'orc_exec_command',
  'orch_get_review_prefs',
  'orch_list_roles',
  'session_list_wrapups',
  'session_pause',
  'session_resume',
  'session_cancel',
  'session_create',
  'session_get_result',
]);

function isToolAllowedInMode(mode: AgentMode, toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  if (mode === 'work_session') {
    return !WORK_SESSION_DISALLOWED_TOOLS.has(lower);
  }
  if (mode === 'task_worker') {
    if (TASK_WORKER_DISALLOWED_TASK_TOOLS.has(lower)) return false;
    for (const prefix of TASK_WORKER_DISALLOWED_PREFIXES) {
      if (lower.startsWith(prefix)) return false;
    }
    return true;
  }
  return true;
}

function compactText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  const firstSentenceMatch = /^([^.。!?！？]+[.。!?！？]?)/u.exec(normalized);
  const first = firstSentenceMatch?.[1]?.trim() ?? '';
  if (first.length >= 16 && first.length <= maxChars) return first;
  return `${normalized.slice(0, Math.max(12, maxChars - 1)).trimEnd()}…`;
}

function slimParameterNode(
  node: unknown,
  paramDescriptions?: Readonly<Record<string, string | null>>,
  propName?: string,
  depth = 0,
): unknown {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map((item) => slimParameterNode(item, undefined, undefined, depth + 1));
  }
  const rec = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k === 'description' && typeof v === 'string') {
      if (depth === 1 && propName && paramDescriptions && propName in paramDescriptions) {
        const override = paramDescriptions[propName];
        if (override !== null && override !== undefined && override.length > 0) {
          out[k] = override;
        }
        continue;
      }
      // Drop verbose nested descriptions on self-explanatory properties or compact them tightly
      if (depth >= 1) {
        const compacted = compactText(v, depth === 1 ? 56 : 36);
        if (compacted.length > 0) out[k] = compacted;
        continue;
      }
      out[k] = compactText(v, 96);
    } else if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const nextProps: Record<string, unknown> = {};
      for (const [pKey, pVal] of Object.entries(v as Record<string, unknown>)) {
        nextProps[pKey] = slimParameterNode(
          pVal,
          depth === 0 ? paramDescriptions : undefined,
          pKey,
          depth + 1,
        );
      }
      out[k] = nextProps;
    } else if (k === 'items' && v && typeof v === 'object') {
      out[k] = slimParameterNode(v, undefined, undefined, depth + 1);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const alreadySlimmedTools = new WeakSet<RegisteredPluginTool>();

/**
 * Produces a slimmed copy of a `RegisteredPluginTool` preserving 100% of tool names,
 * parameter names, types, enums, and required fields while compacting verbose descriptions.
 */
export function slimToolSchema(
  tool: RegisteredPluginTool,
  override?: SlimToolSchemaOverride,
): RegisteredPluginTool {
  if (!override && alreadySlimmedTools.has(tool)) {
    return tool;
  }
  const nextDescription =
    override?.description !== undefined
      ? override.description
      : compactText(tool.description, 100);
  const nextParameters = slimParameterNode(
    tool.parameters,
    override?.paramDescriptions,
    undefined,
    0,
  ) as Record<string, unknown>;
  const slimmed: RegisteredPluginTool = {
    ...tool,
    description: nextDescription,
    parameters: nextParameters,
  };
  alreadySlimmedTools.add(slimmed);
  return slimmed;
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
  private readonly envOverride: Readonly<Record<string, string | undefined>> | undefined;

  constructor(options?: AgentPluginRegistryOptions) {
    this.envOverride = options?.env;
  }

  isPromptSlimEnabled(): boolean {
    return resolvePromptSlimEnabled(this.envOverride ? { env: this.envOverride } : undefined);
  }

  isToolSchemaSlimEnabled(): boolean {
    return resolveToolSchemaSlimEnabled(this.envOverride ? { env: this.envOverride } : undefined);
  }

  isStablePromptPrefixEnabled(): boolean {
    return resolveStablePromptPrefixEnabled(
      this.envOverride ? { env: this.envOverride } : undefined,
    );
  }

  isContextBudgetEnabled(): boolean {
    return resolveContextBudgetEnabled(this.envOverride ? { env: this.envOverride } : undefined);
  }

  isTieredToolsEnabled(): boolean {
    return resolveTieredToolsEnabled(this.envOverride ? { env: this.envOverride } : undefined);
  }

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
    const slimSchemas = this.isToolSchemaSlimEnabled();
    const stablePrefix = this.isStablePromptPrefixEnabled();
    const tieredTools = this.isTieredToolsEnabled();
    const applyTieredExposure =
      tieredTools &&
      !ctx.includeDeferredTools &&
      (ctx.mode === 'work_session' || ctx.mode === 'task_worker');
    const tools: RegisteredPluginTool[] = [];
    const wireTools: RegisteredPluginTool[] = [];
    const deferredTools: RegisteredPluginTool[] = [];
    const toolTierByName = new Map<string, PluginToolTier>();
    const toolMetaByName = new Map<string, RegisteredPluginTool>();
    const staticPromptParts: string[] = [];
    const dynamicPromptParts: string[] = [];

    for (const plugin of activePlugins) {
      const splitDynamic = Boolean(stablePrefix && plugin.buildDynamicSystemPrompt);
      const pluginPromptCtx: AgentPluginContext = splitDynamic
        ? { ...ctx, splitDynamicSystemPrompt: true }
        : ctx;
      const prompt = plugin.buildSystemPrompt?.(pluginPromptCtx)?.trim();
      if (prompt) staticPromptParts.push(prompt);

      if (splitDynamic) {
        const dynPrompt = plugin.buildDynamicSystemPrompt?.(pluginPromptCtx)?.trim();
        if (dynPrompt) dynamicPromptParts.push(dynPrompt);
      }

      const created = plugin.createTools(ctx);
      for (const rawTool of created) {
        if (slimSchemas && !isToolAllowedInMode(ctx.mode, rawTool.name)) {
          continue;
        }
        const slimmed = slimSchemas ? slimToolSchema(rawTool) : rawTool;
        const key = slimmed.name.toLowerCase();
        const isDeferred =
          slimmed.exposureTier === 'deferred' || WORK_SESSION_DEFERRED_TOOLS.has(key);
        const tool: RegisteredPluginTool = slimmed.exposureTier
          ? slimmed
          : { ...slimmed, exposureTier: isDeferred ? 'deferred' : 'core' };
        tools.push(tool);
        toolTierByName.set(key, tool.tier);
        toolMetaByName.set(key, tool);
        if (applyTieredExposure && isDeferred) {
          deferredTools.push(tool);
        } else {
          wireTools.push(tool);
        }
      }
    }

    const staticSystemPrompt =
      staticPromptParts.length > 0 ? staticPromptParts.join('\n\n') : undefined;
    const dynamicSystemPrompt =
      dynamicPromptParts.length > 0 ? dynamicPromptParts.join('\n\n') : undefined;
    const combinedParts = [staticSystemPrompt, dynamicSystemPrompt].filter((s): s is string =>
      Boolean(s),
    );
    const systemPrompt = combinedParts.length > 0 ? combinedParts.join('\n\n') : undefined;
    return {
      plugins: activePlugins,
      tools,
      wireTools,
      deferredTools,
      toolTierByName,
      toolMetaByName,
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(staticSystemPrompt ? { staticSystemPrompt } : {}),
      ...(dynamicSystemPrompt ? { dynamicSystemPrompt } : {}),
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

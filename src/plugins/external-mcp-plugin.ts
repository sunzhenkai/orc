import type { McpClientManager } from '../adapters/mcp/mcp-client-manager.js';
import {
  resolveExposedExternalMcpTools,
  type ExternalMcpConfig,
} from '../domain/external-mcp.js';
import type { AgentPlugin, AgentPluginContext, RegisteredPluginTool } from './types.js';

export interface ExternalMcpPluginHost {
  getExternalMcpConfig(): ExternalMcpConfig;
  readonly mcpClients: McpClientManager;
  /** Optional `${serverId}:${toolName}` exclusion set for tools bound to capability contracts. */
  getExcludedExternalMcpTools?(domainSlug: string): ReadonlySet<string>;
}

/**
 * Built-in External MCP Proxy Plugin (`external-mcp`).
 *
 * Strictly synchronous in `createTools(ctx)` and `buildSystemPrompt(ctx)`: reads only
 * user-global `external_mcp_servers` settings and in-memory cached tool catalog snapshots
 * from `McpClientManager`, enforcing ADR 0023 deny-by-default allowlisting, sensitive read
 * denylist, fail-closed tier mapping, and the `<= 24` per-session external tool cap.
 */
export function createExternalMcpPlugin(host: ExternalMcpPluginHost): AgentPlugin {
  return {
    id: 'external-mcp',
    name: 'External MCP Tool Proxy',
    description:
      'Exposes explicitly allowlisted external MCP tools under unified ADR 0022 permission policy across native, pi, and ACP harnesses',
    modes: ['main', 'work_session', 'task_worker'],

    buildSystemPrompt(ctx: AgentPluginContext): string | undefined {
      const excluded = host.getExcludedExternalMcpTools?.(ctx.domainSlug);
      const resolved = resolveExposedExternalMcpTools({
        config: host.getExternalMcpConfig(),
        snapshotsByServer: host.mcpClients.getAllSnapshots(),
        domainSlug: ctx.domainSlug,
        ...(ctx.activeMcpProfiles ? { activeProfileIds: ctx.activeMcpProfiles } : {}),
        ...(excluded && excluded.size > 0 ? { excludedServerTools: excluded } : {}),
      });
      if (resolved.tools.length === 0) return undefined;

      const byServer = new Map<string, string[]>();
      for (const t of resolved.tools) {
        const list = byServer.get(t.serverId) ?? [];
        list.push(`\`${t.namespacedName}\` (${t.tier}${t.destructive ? ', destructive' : ''})`);
        byServer.set(t.serverId, list);
      }

      const lines = [
        `## External MCP Tools (Domain \`${ctx.domainSlug}\`)`,
        'Allowlisted external MCP tools are routed through orc permission policy:',
      ];
      for (const [serverId, toolLabels] of byServer.entries()) {
        lines.push(`- \`${serverId}\`: ${toolLabels.join(', ')}`);
      }
      return lines.join('\n');
    },

    createTools(ctx: AgentPluginContext): readonly RegisteredPluginTool[] {
      const excluded = host.getExcludedExternalMcpTools?.(ctx.domainSlug);
      const resolved = resolveExposedExternalMcpTools({
        config: host.getExternalMcpConfig(),
        snapshotsByServer: host.mcpClients.getAllSnapshots(),
        domainSlug: ctx.domainSlug,
        ...(ctx.activeMcpProfiles ? { activeProfileIds: ctx.activeMcpProfiles } : {}),
        ...(excluded && excluded.size > 0 ? { excludedServerTools: excluded } : {}),
      });

      return resolved.tools.map((exposed): RegisteredPluginTool => ({
        pluginId: 'external-mcp',
        tier: exposed.tier,
        externalServerId: exposed.serverId,
        externalToolName: exposed.descriptor.name,
        approvalKind: exposed.approvalKind,
        ...(exposed.destructive ? { destructive: true } : {}),
        ...(exposed.descriptor.annotations ? { annotations: exposed.descriptor.annotations } : {}),
        name: exposed.namespacedName,
        description: exposed.descriptor.description
          ? `[MCP:${exposed.serverId}] ${exposed.descriptor.description}`
          : `[MCP:${exposed.serverId}] ${exposed.descriptor.name}`,
        parameters: { ...exposed.descriptor.inputSchema },
        async execute(args, execCtx) {
          try {
            const res = await host.mcpClients.callTool(
              exposed.serverId,
              exposed.descriptor.name,
              args,
              execCtx.signal,
            );
            return {
              content: res.content,
              isError: res.isError,
            };
          } catch (err) {
            return {
              content: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      }));
    },
  };
}

import type { OrcApp } from '../app/orc-app.js';
import {
  isSensitiveExternalReadTool,
  mapExternalMcpToolPolicy,
  resolveExposedExternalMcpTools,
} from '../domain/external-mcp.js';
import { parseLifecycleHookEventStrict } from '../domain/lifecycle-hooks.js';
import { parseSkillLoadModeStrict } from '../domain/skill-policy.js';
import { tokenizeCommandArgs } from './kb-wrap-commands.js';
import { resolveRegistryScopeGuard } from './setting-command-helpers.js';

export interface ExtensionCommandExecutionResult {
  readonly ok: boolean;
  readonly title: string;
  readonly body: string;
  readonly stateChanged?: boolean;
  readonly data?: unknown;
}

function splitCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Shared `$setting mcp` / `$mcp` command handler for TUI and plain REPL.
 */
export async function executeMcpSlashCommand(
  app: OrcApp,
  options: {
    readonly domainSlug: string;
    readonly rest: string;
  },
): Promise<ExtensionCommandExecutionResult> {
  const tokens = tokenizeCommandArgs(options.rest.trim());
  const sub = (tokens[0] ?? 'list').toLowerCase();

  if (sub === 'list' || sub === 'ls') {
    const cfg = app.getExternalMcpConfig();
    const lines: string[] = [];
    if (cfg.servers.length === 0) {
      lines.push(
        '(No external MCP servers configured — add one via `orc mcp add <id> --transport stdio|http ...`)',
      );
    } else {
      lines.push('Servers:');
      for (const s of cfg.servers) {
        const target =
          s.transport === 'stdio'
            ? `${s.command ?? ''} ${(s.args ?? []).join(' ')}`.trim()
            : (s.url ?? '-');
        const allow =
          s.allowTools.length > 0 ? s.allowTools.join(', ') : '(none: deny-by-default)';
        const doms = s.domains?.join(', ') || '*';
        lines.push(
          `  - ${s.id} (${s.transport} · ${s.enabled ? 'on' : 'off'} · timeout=${s.timeoutMs}ms · domains=${doms})  ${target}  allow=[${allow}]`,
        );
      }
    }
    if (cfg.profiles.length > 0) {
      lines.push('', 'Profiles:');
      for (const p of cfg.profiles) {
        const mappings =
          Object.entries(p.serverTools)
            .map(([sid, tools]) => `${sid}:[${tools.join(',')}]`)
            .join('; ') || '-';
        lines.push(
          `  - ${p.id} (${p.enabled ? 'on' : 'off'} · domains=${p.domains?.join(', ') || '*'})  ${mappings}${p.description ? ` — ${p.description}` : ''}`,
        );
      }
    }
    return {
      ok: true,
      title: `External MCP (${cfg.servers.length} server(s), ${cfg.profiles.length} profile(s))`,
      body: lines.join('\n'),
      data: cfg,
    };
  }

  if (sub === 'probe' || sub === 'check') {
    const targetId = tokens[1]?.trim();
    const cfg = app.getExternalMcpConfig();
    const targets = targetId
      ? [targetId]
      : cfg.servers.filter((s) => s.enabled).map((s) => s.id);
    if (targets.length === 0) {
      return {
        ok: true,
        title: 'External MCP Probe',
        body: '(No enabled external MCP servers configured.)',
        data: [],
      };
    }
    const results = await Promise.all(targets.map((id) => app.mcpClients.probeServer(id)));
    const lines = results.map((r) =>
      r.ok
        ? `✓ ${r.serverId} (${r.transport}): ${r.toolCount} tool(s) (${r.latencyMs}ms)`
        : `✗ ${r.serverId} (${r.transport}): ${r.error ?? 'Probe failed'} (${r.latencyMs}ms)`,
    );
    return {
      ok: results.every((r) => r.ok),
      title: `External MCP Probe (${results.filter((r) => r.ok).length}/${results.length} ok)`,
      body: lines.join('\n'),
      data: results,
    };
  }

  if (sub === 'tools') {
    let targetId: string | undefined;
    const profiles: string[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok === '--profile' && tokens[i + 1]) {
        profiles.push(...splitCsv(tokens[++i]!));
      } else if (!tok.startsWith('-') && !targetId) {
        targetId = tok.trim().toLowerCase();
      } else {
        return {
          ok: false,
          title: 'Usage: $setting mcp tools',
          body: 'Usage: $setting mcp tools [serverId] [--profile <id1,id2>]',
        };
      }
    }

    const cfg = app.getExternalMcpConfig();
    const targets = targetId
      ? cfg.servers.filter((s) => s.id === targetId)
      : cfg.servers.filter((s) => s.enabled);
    if (targets.length === 0) {
      return {
        ok: !targetId,
        title: 'External MCP Tools',
        body: targetId
          ? `External MCP server '${targetId}' not found.`
          : '(No enabled external MCP servers configured.)',
      };
    }

    const probes = await Promise.all(targets.map((s) => app.mcpClients.probeServer(s.id)));
    const snapshots = app.mcpClients.getAllSnapshots();
    const exposed = resolveExposedExternalMcpTools({
      config: cfg,
      snapshotsByServer: snapshots,
      domainSlug: options.domainSlug,
      ...(profiles.length > 0 ? { activeProfileIds: profiles } : {}),
    });
    const exposedSet = new Set(exposed.tools.map((t) => `${t.serverId}:${t.descriptor.name}`));

    const lines: string[] = [];
    for (const p of probes) {
      if (!p.ok) {
        lines.push(`✗ ${p.serverId}: ${p.error ?? 'Probe failed'}`);
        continue;
      }
      const srv = cfg.servers.find((s) => s.id === p.serverId);
      for (const tool of p.tools) {
        const sensitive = isSensitiveExternalReadTool(tool.name, tool.description);
        const isExposed = exposedSet.has(`${p.serverId}:${tool.name}`);
        const policy = srv ? mapExternalMcpToolPolicy(tool, srv) : undefined;
        const status = sensitive ? 'blocked-sensitive' : isExposed ? 'exposed' : 'hidden';
        lines.push(
          `- ${p.serverId}/${tool.name} [${status}] tier=${policy?.tier ?? 'side_effect'}${policy?.destructive ? ', destructive' : ''} key=${policy?.approvalKind ?? '-'}`,
        );
      }
    }
    return {
      ok: probes.every((p) => p.ok),
      title: `External MCP Tools (${exposed.tools.length} exposed in '${options.domainSlug}')`,
      body: lines.length > 0 ? lines.join('\n') : '(No external MCP tools discovered.)',
      data: { probes, exposed },
    };
  }

  if (sub === 'remove' || sub === 'rm') {
    const id = tokens[1]?.trim().toLowerCase();
    if (!id) {
      return {
        ok: false,
        title: 'Usage: $setting mcp remove',
        body: 'Usage: $setting mcp remove <serverId>',
      };
    }
    const removed = await app.removeExternalMcpServer(id);
    return {
      ok: removed,
      stateChanged: removed,
      title: removed
        ? `Removed external MCP server '${id}'`
        : `External MCP server '${id}' not found`,
      body: removed
        ? 'Server configuration and cached snapshot have been cleared.'
        : 'Run `$setting mcp list` to view configured servers.',
    };
  }

  if (sub === 'profile' || sub === 'profiles') {
    const action = (tokens[1] ?? 'list').toLowerCase();
    if (action === 'list' || action === 'ls') {
      const profiles = app.listExternalMcpProfiles();
      if (profiles.length === 0) {
        return {
          ok: true,
          title: 'External MCP Profiles (0)',
          body: '(No external MCP profiles configured.)',
          data: { profiles },
        };
      }
      const body = profiles
        .map((p) => {
          const mappings =
            Object.entries(p.serverTools)
              .map(([sid, tools]) => `${sid}:[${tools.join(',')}]`)
              .join('; ') || '-';
          return `- ${p.id} (${p.enabled ? 'on' : 'off'} · domains=${p.domains?.join(', ') || '*'})  ${mappings}${p.description ? ` — ${p.description}` : ''}`;
        })
        .join('\n');
      return {
        ok: true,
        title: `External MCP Profiles (${profiles.length})`,
        body,
        data: { profiles },
      };
    }

    if (action === 'set') {
      const id = tokens[2]?.trim();
      if (!id || id.startsWith('--')) {
        return {
          ok: false,
          title: 'Usage: $setting mcp profile set',
          body: 'Usage: $setting mcp profile set <id> --server-tool <serverId>:<t1,t2> (--domain <slug> | --domains <a,b> | --global) [--description <text>] [--disabled]',
        };
      }
      const serverTools: Record<string, string[]> = {};
      const domains: string[] = [];
      let globalFlag = false;
      let description: string | undefined;
      let disabled = false;
      for (let i = 3; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        const next = (): string => {
          const val = tokens[i + 1];
          if (val === undefined) throw new Error(`Missing value after '${tok}'.`);
          i += 1;
          return val;
        };
        if (tok === '--server-tool') {
          const spec = next();
          const idx = spec.indexOf(':');
          if (idx <= 0 || idx === spec.length - 1) {
            throw new Error(`Invalid --server-tool '${spec}'. Expected '<serverId>:<tool1,tool2>'.`);
          }
          const sid = spec.slice(0, idx).trim().toLowerCase();
          const tools = splitCsv(spec.slice(idx + 1));
          if (tools.length > 0) {
            serverTools[sid] = [...new Set([...(serverTools[sid] ?? []), ...tools])];
          }
        } else if (tok === '-d' || tok === '--domain' || tok === '--domains') {
          domains.push(...splitCsv(next()));
        } else if (tok === '--global') {
          globalFlag = true;
        } else if (tok === '--description') {
          description = next();
        } else if (tok === '--disabled') {
          disabled = true;
        } else {
          throw new Error(`Unknown option '${tok}' for $setting mcp profile set.`);
        }
      }
      if (Object.keys(serverTools).length === 0) {
        return {
          ok: false,
          title: 'Usage: $setting mcp profile set',
          body: 'At least one --server-tool <serverId>:<t1,t2> mapping is required.',
        };
      }
      const registryScope = resolveRegistryScopeGuard({
        domains,
        global: globalFlag,
      });
      const saved = app.upsertExternalMcpProfile({
        id,
        serverTools,
        ...(description ? { description } : {}),
        ...(registryScope.domains && registryScope.domains.length > 0
          ? { domains: [...registryScope.domains] }
          : {}),
        enabled: !disabled,
      });
      return {
        ok: true,
        stateChanged: true,
        title: `Saved external MCP profile '${saved.id}' ${registryScope.scopeTag}`,
        body: `servers=${Object.keys(saved.serverTools).join(', ')}  enabled=${saved.enabled ? 'yes' : 'no'}`,
        data: saved,
      };
    }

    if (action === 'remove' || action === 'rm') {
      const id = tokens[2]?.trim().toLowerCase();
      if (!id) {
        return {
          ok: false,
          title: 'Usage: $setting mcp profile remove',
          body: 'Usage: $setting mcp profile remove <id>',
        };
      }
      const removed = app.removeExternalMcpProfile(id);
      return {
        ok: removed,
        stateChanged: removed,
        title: removed
          ? `Removed external MCP profile '${id}'`
          : `External MCP profile '${id}' not found`,
        body: removed
          ? 'Profile removed from user-global configuration.'
          : 'Run `$setting mcp profile list` to view configured profiles.',
      };
    }

    return {
      ok: false,
      title: 'Unknown $setting mcp profile action',
      body: 'Usage: $setting mcp profile [list | set <id> --server-tool <srv>:<t1,t2> | remove <id>]',
    };
  }

  return {
    ok: false,
    title: 'Unknown $setting mcp subcommand',
    body: 'Usage: $setting mcp [list | probe [id] | tools [id] [--profile <id>] | remove <id> | profile [list|set|remove]]',
  };
}

/**
 * Shared `$setting hook` / `$hook` command handler for TUI and plain REPL.
 */
export async function executeHookSlashCommand(
  app: OrcApp,
  options: { readonly rest: string },
): Promise<ExtensionCommandExecutionResult> {
  const tokens = tokenizeCommandArgs(options.rest.trim());
  const sub = (tokens[0] ?? 'list').toLowerCase();

  if (sub === 'list' || sub === 'ls') {
    const hooks = app.lifecycleHooks.listHooks();
    if (hooks.length === 0) {
      return {
        ok: true,
        title: 'Lifecycle Hooks (0)',
        body: '(No lifecycle hooks configured — add one via `orc hook add <id> --transport webhook|exec --event handoff.created ...`)',
        data: { hooks },
      };
    }
    const body = hooks
      .map((h) => {
        const target =
          h.transport === 'webhook'
            ? (h.url ?? '-')
            : `${h.command ?? ''} ${(h.args ?? []).join(' ')}`.trim();
        return `- ${h.id} (${h.transport} · ${h.enabled ? 'on' : 'off'} · events=[${h.events.join(', ')}] · domains=${h.domains?.join(', ') || '*'} · timeout=${h.timeoutMs}ms)  ${target}`;
      })
      .join('\n');
    return {
      ok: true,
      title: `Lifecycle Hooks (${hooks.length})`,
      body,
      data: { hooks },
    };
  }

  if (sub === 'enable' || sub === 'disable') {
    const id = tokens[1]?.trim();
    if (!id) {
      return {
        ok: false,
        title: `Usage: $setting hook ${sub}`,
        body: `Usage: $setting hook ${sub} <id>`,
      };
    }
    const updated = app.lifecycleHooks.setHookEnabled(id, sub === 'enable');
    return {
      ok: true,
      stateChanged: true,
      title: `Lifecycle hook '${updated.id}' ${updated.enabled ? 'enabled' : 'disabled'}`,
      body: `transport=${updated.transport}  events=[${updated.events.join(', ')}]`,
      data: updated,
    };
  }

  if (sub === 'remove' || sub === 'rm') {
    const id = tokens[1]?.trim().toLowerCase();
    if (!id) {
      return {
        ok: false,
        title: 'Usage: $setting hook remove',
        body: 'Usage: $setting hook remove <id>',
      };
    }
    const removed = app.lifecycleHooks.removeHook(id);
    return {
      ok: removed,
      stateChanged: removed,
      title: removed ? `Removed lifecycle hook '${id}'` : `Lifecycle hook '${id}' not found`,
      body: removed
        ? 'Lifecycle hook removed from user-global configuration.'
        : 'Run `$setting hook list` to view configured hooks.',
    };
  }

  if (sub === 'test') {
    const id = tokens[1]?.trim();
    if (!id) {
      return {
        ok: false,
        title: 'Usage: $setting hook test',
        body: 'Usage: $setting hook test <id> [--event <handoff.created|session.finished|session.waiting|permission.waiting>]',
      };
    }
    let eventOverride: ReturnType<typeof parseLifecycleHookEventStrict> | undefined;
    for (let i = 2; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if ((tok === '--event' || tok === '-e') && tokens[i + 1]) {
        eventOverride = parseLifecycleHookEventStrict(tokens[++i]!);
      } else {
        return {
          ok: false,
          title: 'Usage: $setting hook test',
          body: `Unknown option '${tok}'. Usage: $setting hook test <id> [--event <event>]`,
        };
      }
    }
    const res = await app.lifecycleHooks.testHook(id, eventOverride);
    return {
      ok: res.ok,
      title: res.ok
        ? `Hook '${res.hookId}' test succeeded (${res.latencyMs}ms)`
        : `Hook '${res.hookId}' test failed (${res.latencyMs}ms)`,
      body: res.ok
        ? `transport=${res.transport}  event=${res.event}${res.statusCode !== undefined ? `  status=${res.statusCode}` : ''}`
        : `transport=${res.transport}  event=${res.event}  error=${res.error ?? 'Unknown error'}`,
      data: res,
    };
  }

  return {
    ok: false,
    title: 'Unknown $setting hook subcommand',
    body: 'Usage: $setting hook [list | enable <id> | disable <id> | remove <id> | test <id> [--event <event>]]',
  };
}

/**
 * Shared `$setting skill` / `$skill` command handler for TUI and plain REPL.
 */
export function executeSkillSlashCommand(
  app: OrcApp,
  options: { readonly rest: string },
): ExtensionCommandExecutionResult {
  const rawTokens = tokenizeCommandArgs(options.rest.trim());
  const tokens =
    rawTokens[0]?.toLowerCase() === 'policy' || rawTokens[0]?.toLowerCase() === 'policies'
      ? rawTokens.slice(1)
      : rawTokens;
  const sub = (tokens[0] ?? 'list').toLowerCase();

  if (sub === 'list' || sub === 'ls') {
    const policies = app.listSkillPolicies();
    if (policies.length === 0) {
      return {
        ok: true,
        title: 'Skill Activation Policies (0)',
        body: '(No global skill policies configured — skills default to on-demand.)',
        data: { policies },
      };
    }
    const body = policies
      .map(
        (p) =>
          `- ${p.skillName} (${p.loadMode} · ${p.enabled ? 'on' : 'off'} · domains=${p.domains?.join(', ') || '*'} · modes=${p.modes?.join(', ') || '*'} · mcpProfile=${p.mcpProfile ?? '-'})`,
      )
      .join('\n');
    return {
      ok: true,
      title: `Skill Activation Policies (${policies.length})`,
      body,
      data: { policies },
    };
  }

  if (sub === 'set') {
    const skillName = tokens[1]?.trim();
    if (!skillName || skillName.startsWith('--')) {
      return {
        ok: false,
        title: 'Usage: $setting skill policy set',
        body: 'Usage: $setting skill policy set <skillName> [--load-mode on-demand|eager] (--domain <slug> | --domains <a,b> | --global) [--mode <main|work_session|task_worker>] [--mcp-profile <id|none>] [--disabled]',
      };
    }
    let loadModeRaw = 'on-demand';
    const domains: string[] = [];
    let globalFlag = false;
    const modes: string[] = [];
    let mcpProfileRaw: string | undefined;
    let disabled = false;

    for (let i = 2; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      const next = (): string => {
        const val = tokens[i + 1];
        if (val === undefined) throw new Error(`Missing value after '${tok}'.`);
        i += 1;
        return val;
      };
      switch (tok) {
        case '--load-mode':
          loadModeRaw = next();
          break;
        case '-d':
        case '--domain':
        case '--domains':
          domains.push(...splitCsv(next()));
          break;
        case '--global':
          globalFlag = true;
          break;
        case '--mode':
        case '--modes':
          modes.push(...splitCsv(next()));
          break;
        case '--mcp-profile':
          mcpProfileRaw = next();
          break;
        case '--disabled':
          disabled = true;
          break;
        default:
          throw new Error(`Unknown option '${tok}' for $setting skill policy set.`);
      }
    }

    const registryScope = resolveRegistryScopeGuard({
      domains,
      global: globalFlag,
    });
    const loadMode = parseSkillLoadModeStrict(loadModeRaw);
    const mcpProfile =
      mcpProfileRaw && mcpProfileRaw.toLowerCase() !== 'none' && mcpProfileRaw !== '-'
        ? mcpProfileRaw
        : undefined;
    const saved = app.upsertSkillPolicy({
      skillName,
      loadMode,
      ...(registryScope.domains && registryScope.domains.length > 0
        ? { domains: [...registryScope.domains] }
        : {}),
      ...(modes.length > 0 ? { modes } : {}),
      ...(mcpProfile ? { mcpProfile } : {}),
      enabled: !disabled,
    });
    return {
      ok: true,
      stateChanged: true,
      title: `Saved skill policy '${saved.skillName}' ${registryScope.scopeTag}`,
      body: `loadMode=${saved.loadMode}  enabled=${saved.enabled ? 'yes' : 'no'}  domains=${saved.domains?.join(', ') || '*'}  modes=${saved.modes?.join(', ') || '*'}  mcpProfile=${saved.mcpProfile ?? '-'}`,
      data: saved,
    };
  }

  if (sub === 'remove' || sub === 'rm') {
    const skillName = tokens[1]?.trim();
    if (!skillName) {
      return {
        ok: false,
        title: 'Usage: $setting skill policy remove',
        body: 'Usage: $setting skill policy remove <skillName>',
      };
    }
    const removed = app.removeSkillPolicy(skillName);
    return {
      ok: removed,
      stateChanged: removed,
      title: removed
        ? `Removed skill policy '${skillName}'`
        : `Skill policy '${skillName}' not found`,
      body: removed
        ? 'Skill returns to default on-demand behavior.'
        : 'Run `$setting skill policy list` to view configured policies.',
    };
  }

  return {
    ok: false,
    title: 'Unknown $setting skill subcommand',
    body: 'Usage: $setting skill [policy list | policy set <skillName> [--load-mode on-demand|eager] [--domain <slug>] [--mode <mode>] [--mcp-profile <id|none>] [--disabled] | policy remove <skillName>]',
  };
}

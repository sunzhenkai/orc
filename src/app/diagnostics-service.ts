import fs from 'node:fs';
import path from 'node:path';
import type { SecretStore } from '../adapters/secrets/secret-store.js';
import type { WorkspaceSnapshot } from '../adapters/workspace/workspace-inspector.js';
import type { AgentBinding, Domain } from '../domain/types.js';
import type { AgentService } from './agent-service.js';

export type DiagnosticSeverity = 'info' | 'warn' | 'error';

export interface DiagnosticItem {
  readonly severity: DiagnosticSeverity;
  readonly category: 'binding' | 'provider' | 'acp' | 'skill' | 'workspace';
  readonly title: string;
  readonly detail: string;
  readonly fixHint?: string;
}

export interface DiagnosticsReport {
  readonly items: readonly DiagnosticItem[];
  readonly readyAcpCount: number;
  readonly readyProviderCount: number;
}

function commandExistsOnPath(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (trimmed.includes(path.sep) || trimmed.includes('/')) {
    try {
      fs.accessSync(trimmed, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = process.env['PATH'] ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, trimmed);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // keep searching
    }
  }
  return false;
}

export class DiagnosticsService {
  constructor(
    private readonly agents: AgentService,
    private readonly secrets: SecretStore,
  ) {}

  inspect(options: {
    readonly domain: Domain;
    readonly sessionBinding?: AgentBinding;
    readonly overrideBinding?: AgentBinding;
    readonly workspace?: WorkspaceSnapshot;
  }): DiagnosticsReport {
    const items: DiagnosticItem[] = [];
    const settings = this.agents.getHarnixSettings();
    const providers = this.agents.listProviders().filter((p) => p.enabled);
    const acpAgents = Object.values(settings.acp.agents).filter((a) => a.enabled);

    // 1. Active binding resolution check
    try {
      this.agents.resolveBinding({
        domain: options.domain,
        ...(options.sessionBinding ? { sessionBinding: options.sessionBinding } : {}),
        ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      });
    } catch (err) {
      items.push({
        severity: 'error',
        category: 'binding',
        title: `Domain '${options.domain.slug}' has no ready agent binding`,
        detail: err instanceof Error ? err.message : String(err),
        fixHint: 'Run $discover to sync local ACP agents or $model to choose a provider.',
      });
    }

    // 2. Provider API key availability check
    let readyProviderCount = 0;
    for (const provider of providers) {
      let hasKey = false;
      let resolveError: string | undefined;
      try {
        const key = this.secrets.resolveProviderApiKey({
          ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
          ...(provider.secretRef ? { secretRef: provider.secretRef } : {}),
        });
        hasKey = Boolean(key && key.trim().length > 0);
      } catch (err) {
        hasKey = false;
        resolveError = err instanceof Error ? err.message : String(err);
      }

      if (hasKey) {
        readyProviderCount += 1;
      } else {
        const isSenv = Boolean(provider.secretRef?.startsWith('senv:'));
        items.push({
          severity: 'warn',
          category: 'provider',
          title: `Provider '${provider.id}' is missing API credentials`,
          detail: isSenv
            ? (resolveError ?? `Unable to resolve ${provider.secretRef} from senv.`)
            : provider.apiKeyEnv
              ? `Environment variable ${provider.apiKeyEnv} is not set.`
              : 'No apiKeyEnv or local secret configured.',
          fixHint: isSenv
            ? 'Unlock your senv session or run $senv sync to refresh.'
            : provider.apiKeyEnv
              ? `Export ${provider.apiKeyEnv} or run \`orc provider add ${provider.id} ...\`.`
              : `Run \`orc provider add ${provider.id} --api-key-env ...\`.`,
        });
      }
    }

    // 3. Configured ACP binary availability check
    let readyAcpCount = 0;
    for (const agent of acpAgents) {
      if (commandExistsOnPath(agent.command)) {
        readyAcpCount += 1;
      } else {
        items.push({
          severity: 'warn',
          category: 'acp',
          title: `ACP agent '${agent.id}' binary '${agent.command}' not found in PATH`,
          detail: `Configured command '${agent.command}' is currently unavailable.`,
          fixHint: 'Run $discover to refresh installed local ACP agents.',
        });
      }
    }

    if (providers.length === 0 && acpAgents.length === 0) {
      items.push({
        severity: 'warn',
        category: 'acp',
        title: 'No providers or ACP agents configured yet',
        detail: 'orc needs at least one local ACP coding agent or LLM provider.',
        fixHint: 'Run $discover to auto-detect installed coding agents.',
      });
    }

    // 4. Skill collision warnings from workspace scan
    if (options.workspace) {
      for (const col of options.workspace.skillCollisions) {
        items.push({
          severity: 'warn',
          category: 'skill',
          title: `Skill collision: "${col.name}"`,
          detail: `Using ${col.activeScope} (${col.activePath}); skipped ${col.skippedScope} (${col.skippedPath}).`,
        });
      }
    }

    return { items, readyAcpCount, readyProviderCount };
  }
}

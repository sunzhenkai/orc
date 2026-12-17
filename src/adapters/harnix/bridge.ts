import {
  AcpHarness,
  LOCAL_AGENT_PRESETS as HARNIX_LOCAL_AGENT_PRESETS,
  createHarness,
  createPermissionHandlerForMode,
  createPolicyPermissionHandler,
  defaultHarnixSettings,
  discoverLocalAgents,
  inferToolKind,
  listAcpAgentModels,
  listHarnessDescriptors,
  normalizeHarnixSettings,
  probeHarness,
  redactAcpAgents,
  resolveLoginShellPath,
  validateHarnixSettings,
  type AcpAgentEntry,
  type AcpSessionModelsState,
  type DiscoveredLocalAgent,
  type HarnixSettings,
  type Harness,
  type HarnessDescriptor,
  type HarnessEvent,
  type HarnessHealthCheckResult,
  type HarnessKind,
  type HarnessMessage,
  type HarnessProviderCredentials,
  type HarnessRunResult,
  type HarnessTool,
  type LocalAgentPreset,
  type PermissionDecision,
  type PermissionHandler,
  type PermissionRequest,
} from 'harnix';
import type { AgentBinding, PermissionMode, ProviderConfig, ReasoningEffort } from '../../domain/types.js';
import {
  formatAgentErrorMessage,
  mergeLocalAgentPresets,
  mergeSearchPath,
  shouldRetryWithoutAcpModel,
  upgradeAcpAgentEntry,
  upgradeDiscoveredLocalAgent,
} from '../acp/acp-compat.js';
import type { SecretStore } from '../secrets/secret-store.js';
import { createLocalWorkspaceTools } from '../tools/local-tools.js';

export type InteractivePermissionPrompt = (
  request: PermissionRequest,
  inferredKind: string,
) => Promise<'allow_once' | 'allow_kind' | 'deny'>;

export interface ExecuteAgentRequest {
  readonly sessionId: string;
  readonly acpSessionId?: string;
  readonly cwd: string;
  readonly input: string;
  readonly systemPrompt?: string;
  readonly history?: readonly HarnessMessage[];
  readonly binding: AgentBinding;
  readonly settings: HarnixSettings;
  readonly provider?: ProviderConfig;
  readonly tools?: readonly HarnessTool[];
  readonly readonlyAllowedRoots?: readonly string[];
  readonly reasoningEffort?: ReasoningEffort;
  readonly extraEnvPassthrough?: readonly string[];
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export interface ExecuteAgentResponse {
  readonly result: HarnessRunResult;
  readonly remoteAcpSessionId?: string;
  readonly warnings: readonly string[];
}

export interface AgentExecutionPort {
  listDescriptors(): readonly HarnessDescriptor[];
  discoverLocalAcpAgents(): Promise<readonly DiscoveredLocalAgent[]>;
  probe(options: {
    readonly kind: HarnessKind;
    readonly settings: HarnixSettings;
    readonly provider?: ProviderConfig;
    readonly acpAgentId?: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
  }): Promise<HarnessHealthCheckResult>;
  probeAcpModels(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipPoolCache?: boolean;
  }): Promise<AcpSessionModelsState>;
  execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse>;
  closeSession(sessionId: string): Promise<void>;
  closeAll(): Promise<void>;
}

function matchOptionId(
  request: PermissionRequest,
  outcome: 'allow_once' | 'allow_always' | 'reject_once',
): string | undefined {
  const options = request.options ?? [];
  const preferred =
    outcome === 'allow_always'
      ? ['allow_always', 'allow_once']
      : outcome === 'allow_once'
        ? ['allow_once', 'allow_always']
        : ['reject_once', 'reject_always'];
  for (const kind of preferred) {
    const matched = options.find((opt) => opt.kind === kind);
    if (matched) return matched.optionId;
  }
  return undefined;
}

export function buildPermissionHandler(options: {
  readonly mode: PermissionMode;
  readonly acpEntry?: AcpAgentEntry;
  readonly acpReadonlyOnly?: boolean;
  readonly onAsk?: InteractivePermissionPrompt;
}): PermissionHandler {
  if (options.mode === 'readonly') {
    if (options.acpEntry) {
      return createPolicyPermissionHandler({
        ...options.acpEntry.permission,
        readonlyOnly: true,
      });
    }
    return createPermissionHandlerForMode('readonly');
  }

  if (options.mode === 'auto') {
    if (options.acpEntry && options.acpReadonlyOnly) {
      return createPolicyPermissionHandler({
        ...options.acpEntry.permission,
        readonlyOnly: true,
      });
    }
    return createPermissionHandlerForMode('allow_all');
  }

  // 'ask' mode: auto-allow read/search/fetch/think; prompt for edit/write/delete/execute/other
  const allowedKinds = new Set<string>();
  return async (request: PermissionRequest): Promise<PermissionDecision> => {
    const kind = inferToolKind(request.toolName, request.toolKind);
    if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: 'auto_allowed_readonly_kind',
      };
    }

    if (options.acpEntry && options.acpReadonlyOnly) {
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'acp_readonly_only_enforced',
      };
    }

    if (allowedKinds.has(kind)) {
      const optionId = matchOptionId(request, 'allow_always');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: `session_allowed_kind:${kind}`,
      };
    }

    if (!options.onAsk) {
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'non_interactive_ask_denied',
      };
    }

    const answer = await options.onAsk(request, kind);
    if (answer === 'allow_kind') {
      allowedKinds.add(kind);
      const optionId = matchOptionId(request, 'allow_always');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: `user_allowed_kind:${kind}`,
      };
    }
    if (answer === 'allow_once') {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: 'user_allowed_once',
      };
    }

    const optionId = matchOptionId(request, 'reject_once');
    return {
      outcome: 'deny',
      ...(optionId ? { optionId } : {}),
      reason: 'user_denied',
    };
  };
}

const LOCAL_AGENT_PRESETS: readonly LocalAgentPreset[] = mergeLocalAgentPresets(
  HARNIX_LOCAL_AGENT_PRESETS,
);

interface PooledAcpEntry {
  readonly fingerprint: string;
  readonly harness: AcpHarness;
}

export class HarnixBridge implements AgentExecutionPort {
  private readonly acpPool = new Map<string, PooledAcpEntry>();

  constructor(private readonly secrets: SecretStore) {}

  listDescriptors(): readonly HarnessDescriptor[] {
    return listHarnessDescriptors();
  }

  async discoverLocalAcpAgents(): Promise<readonly DiscoveredLocalAgent[]> {
    const pathEnv = mergeSearchPath(await resolveLoginShellPath());
    const raw = await discoverLocalAgents({
      presets: LOCAL_AGENT_PRESETS,
      pathEnv,
    });
    return raw.map((item) => upgradeDiscoveredLocalAgent(item));
  }

  private resolveCredentials(
    provider: ProviderConfig,
    modelOverride?: string,
  ): HarnessProviderCredentials {
    const apiKey = this.secrets.resolveProviderApiKey({
      ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
      ...(provider.secretRef ? { secretRef: provider.secretRef } : {}),
    });
    return {
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      apiKey,
      model: modelOverride?.trim() || provider.defaultModel,
    };
  }

  async probe(options: {
    readonly kind: HarnessKind;
    readonly settings: HarnixSettings;
    readonly provider?: ProviderConfig;
    readonly acpAgentId?: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
  }): Promise<HarnessHealthCheckResult> {
    const normalized = normalizeHarnixSettings(options.settings);
    const targetAcpId = options.acpAgentId ?? normalized.acp.defaultAgentId;
    const effectiveSettings =
      options.kind === 'acp' && targetAcpId && normalized.acp.agents[targetAcpId]
        ? {
            ...normalized,
            acp: {
              ...normalized.acp,
              agents: {
                ...normalized.acp.agents,
                [targetAcpId]: upgradeAcpAgentEntry(normalized.acp.agents[targetAcpId]!).entry,
              },
            },
          }
        : normalized;
    const providerCreds = options.provider
      ? this.resolveCredentials(options.provider)
      : undefined;
    return probeHarness({
      kind: options.kind,
      settings: effectiveSettings,
      ...(providerCreds ? { provider: providerCreds } : {}),
      ...(options.acpAgentId ? { acpAgentId: options.acpAgentId } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async probeAcpModels(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipPoolCache?: boolean;
  }): Promise<AcpSessionModelsState> {
    if (!options.skipPoolCache) {
      const pooled = this.acpPool.get(options.acpAgentId);
      const cached = pooled?.harness.getCachedModels();
      if (cached && (cached.availableModels.length > 0 || cached.currentModelId)) {
        return cached;
      }
    }
    const normalized = normalizeHarnixSettings(options.settings);
    const rawEntry = normalized.acp.agents[options.acpAgentId];
    if (!rawEntry) {
      throw new Error(`Unknown ACP agent '${options.acpAgentId}'`);
    }
    const entry = upgradeAcpAgentEntry(rawEntry).entry;
    const probed = await listAcpAgentModels(
      {
        command: entry.command,
        args: entry.args,
        envPassthrough: entry.envPassthrough,
        ...(entry.envOverrides ? { envOverrides: entry.envOverrides } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        initTimeoutMs: entry.initTimeoutMs,
        idleTimeoutMs: entry.idleTimeoutMs,
      },
      options.signal,
    );
    return probed.models;
  }

  private getOrCreateAcpHarness(
    settings: HarnixSettings,
    acpAgentId: string,
    cwd: string,
    extraEnvPassthrough?: readonly string[],
  ): { readonly harness: AcpHarness; readonly entry: AcpAgentEntry } {
    const rawEntry = settings.acp.agents[acpAgentId];
    if (!rawEntry) {
      throw new Error(`ACP agent '${acpAgentId}' is not configured. Run 'orc agent discover --sync'.`);
    }
    const entry = upgradeAcpAgentEntry(rawEntry).entry;
    if (!entry.enabled) {
      throw new Error(`ACP agent '${acpAgentId}' is disabled.`);
    }

    const mergedPassthrough = [
      ...new Set([...entry.envPassthrough, ...(extraEnvPassthrough ?? [])]),
    ];
    const effectiveSettings: HarnixSettings = {
      ...settings,
      acp: {
        ...settings.acp,
        agents: {
          ...settings.acp.agents,
          [acpAgentId]: {
            ...entry,
            envPassthrough: mergedPassthrough,
          },
        },
      },
    };
    const fingerprint = JSON.stringify({
      command: entry.command,
      args: entry.args,
      envPassthrough: mergedPassthrough,
      maxConcurrent: settings.acp.maxConcurrentSessions,
    });

    const cached = this.acpPool.get(acpAgentId);
    if (cached && cached.fingerprint === fingerprint) {
      return { harness: cached.harness, entry };
    }
    if (cached) {
      void cached.harness.close();
      this.acpPool.delete(acpAgentId);
    }

    const harness = createHarness({
      kind: 'acp',
      settings: effectiveSettings,
      acpAgentId,
      cwd,
      clientInfo: { name: 'orc', version: '0.1.0' },
    }) as AcpHarness;

    this.acpPool.set(acpAgentId, { fingerprint, harness });
    return { harness, entry };
  }

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const normalized = normalizeHarnixSettings(request.settings);
    validateHarnixSettings(normalized);

    const kind = request.binding.harnessKind;
    const permissionMode: PermissionMode = request.binding.permissionMode ?? 'ask';
    const effectiveEffort: ReasoningEffort | undefined =
      request.reasoningEffort ?? request.binding.reasoningEffort;
    const warnings: string[] = [];

    if (kind === 'native' || kind === 'pi') {
      if (!request.provider) {
        throw new Error(
          `Provider is required for '${kind}' harness. Add one via 'orc provider add' or bind an ACP agent.`,
        );
      }
      const providerCreds = this.resolveCredentials(request.provider, request.binding.model);
      const tools =
        request.tools ??
        createLocalWorkspaceTools({
          cwd: request.cwd,
          allowWriteAndExec: permissionMode !== 'readonly',
          ...(request.readonlyAllowedRoots && request.readonlyAllowedRoots.length > 0
            ? { readonlyAllowedRoots: request.readonlyAllowedRoots }
            : {}),
        });

      const effectiveSettings: HarnixSettings =
        kind === 'pi' && effectiveEffort !== undefined
          ? {
              ...normalized,
              pi: {
                ...normalized.pi,
                reasoning: effectiveEffort !== 'off',
                ...(effectiveEffort !== 'off' ? { reasoningEffort: effectiveEffort } : {}),
              },
            }
          : normalized;

      const harness: Harness = createHarness({
        kind,
        settings: effectiveSettings,
        provider: providerCreds,
        cwd: request.cwd,
        defaultTools: tools,
      });

      const onPermission = buildPermissionHandler({
        mode: permissionMode,
        ...(request.onAskPermission ? { onAsk: request.onAskPermission } : {}),
      });

      const result = await harness.run(
        {
          sessionId: request.sessionId,
          cwd: request.cwd,
          input: request.input,
          ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
          ...(request.history ? { history: request.history } : {}),
          ...(effectiveEffort && effectiveEffort !== 'off'
            ? { reasoningEffort: effectiveEffort }
            : {}),
          tools,
        },
        {
          ...(request.signal ? { signal: request.signal } : {}),
          ...(request.onEvent ? { onEvent: request.onEvent } : {}),
          onPermission,
        },
      );

      return { result, warnings };
    }

    // ACP path
    const acpAgentId = request.binding.acpAgentId ?? normalized.acp.defaultAgentId;
    if (!acpAgentId) {
      throw new Error("No ACP agent specified. Use '--agent acp:<id>' or configure defaultAgentId.");
    }

    const { harness, entry } = this.getOrCreateAcpHarness(
      normalized,
      acpAgentId,
      request.cwd,
      request.extraEnvPassthrough,
    );

    if (!harness.hasSessionCapacity(request.sessionId)) {
      throw new Error(
        `ACP agent '${acpAgentId}' reached max concurrent sessions (${normalized.acp.maxConcurrentSessions}).`,
      );
    }

    const onPermission = buildPermissionHandler({
      mode: permissionMode,
      acpEntry: entry,
      acpReadonlyOnly: permissionMode === 'readonly' ? true : normalized.acp.defaults.readonlyOnly,
      ...(request.onAskPermission ? { onAsk: request.onAskPermission } : {}),
    });

    const metadata: Record<string, unknown> = {};
    if (request.acpSessionId) metadata['acpSessionId'] = request.acpSessionId;
    if (request.binding.model) metadata['acpModel'] = request.binding.model;
    if (effectiveEffort && effectiveEffort !== 'off') {
      metadata['reasoningEffort'] = effectiveEffort;
    }

    let result: HarnessRunResult;
    try {
      result = await harness.run(
        {
          sessionId: request.sessionId,
          cwd: request.cwd,
          input: request.input,
          ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
          ...(request.history ? { history: request.history } : {}),
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        },
        {
          ...(request.signal ? { signal: request.signal } : {}),
          ...(request.onEvent ? { onEvent: request.onEvent } : {}),
          onPermission,
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (request.binding.model && shouldRetryWithoutAcpModel(msg)) {
        const cleanReason = formatAgentErrorMessage(msg);
        warnings.push(
          `ACP agent '${acpAgentId}' rejected model '${request.binding.model}' (${cleanReason}); retrying with agent default model.`,
        );
        const fallbackMeta: Record<string, unknown> = {};
        if (request.acpSessionId) fallbackMeta['acpSessionId'] = request.acpSessionId;
        try {
          result = await harness.run(
            {
              sessionId: request.sessionId,
              cwd: request.cwd,
              input: request.input,
              ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
              ...(request.history ? { history: request.history } : {}),
              ...(Object.keys(fallbackMeta).length > 0 ? { metadata: fallbackMeta } : {}),
            },
            {
              ...(request.signal ? { signal: request.signal } : {}),
              ...(request.onEvent ? { onEvent: request.onEvent } : {}),
              onPermission,
            },
          );
        } catch (retryErr) {
          if (request.signal?.aborted) throw retryErr;
          const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          throw new Error(formatAgentErrorMessage(retryMsg));
        }
      } else {
        if (request.signal?.aborted) throw err;
        throw new Error(formatAgentErrorMessage(msg));
      }
    }

    const remoteAcpSessionId = harness.getRemoteSessionId(request.sessionId);
    return {
      result,
      ...(remoteAcpSessionId ? { remoteAcpSessionId } : {}),
      warnings,
    };
  }

  async closeSession(sessionId: string): Promise<void> {
    await Promise.all(
      [...this.acpPool.values()].map(async ({ harness }) => {
        await harness.closeSession(sessionId);
      }),
    );
  }

  async closeAll(): Promise<void> {
    const entries = [...this.acpPool.values()];
    this.acpPool.clear();
    await Promise.all(entries.map(({ harness }) => harness.close()));
  }
}

export {
  LOCAL_AGENT_PRESETS,
  defaultHarnixSettings,
  normalizeHarnixSettings,
  redactAcpAgents,
  validateHarnixSettings,
};

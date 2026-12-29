import { isStrictReadOnlyShellCommand } from '../../domain/readonly-shell.js';
import { extractInternalOrcMcpToolName, isInternalOrcMcpServerName } from '../../domain/internal-mcp.js';
import {
  AcpHarness,
  HarnixError,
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
  type HarnessSlashCommand,
  type HarnessTool,
  type LocalAgentPreset,
  type PermissionDecision,
  type PermissionHandler,
  type PermissionRequest,
} from 'harnix';
import type {
  AgentBinding,
  PermissionMode,
  PluginToolTier,
  ProviderConfig,
  ReasoningEffort,
} from '../../domain/types.js';
import {
  ConcurrencySemaphore,
  assessDangerousAction,
  extractShellCommandFromRequest,
  formatDangerousInferredKind,
  isSafeReadOnlyShellCommand,
  type DangerousActionAssessment,
} from '../../domain/types.js';
import {
  MAIN_ALLOWED_CONTROL_PLUGINS,
  isReadOnlyOrcPluginInvocation,
  isReadOnlyOrcSlashCommand,
} from '../../domain/orc-command.js';
import {
  ORC_NON_INTERACTIVE_ENV_DEFAULTS,
  formatAgentErrorMessage,
  mergeLocalAgentPresets,
  mergeSearchPath,
  shouldRetryWithoutAcpModel,
  upgradeAcpAgentEntry,
  upgradeDiscoveredLocalAgent,
} from '../acp/acp-compat.js';
import { probeAcpAgentCommands, type ProbeAcpCommandsResult } from '../acp/acp-review.js';
import type { SecretStore } from '../secrets/secret-store.js';
import { createLocalWorkspaceTools } from '../tools/local-tools.js';

export type InteractivePermissionPrompt = (
  request: PermissionRequest,
  inferredKind: string,
) => Promise<'allow_once' | 'allow_kind' | 'deny'>;

export interface MainReadonlyGuard {
  /**
   * Invoked synchronously BEFORE any workspace-mutating tool executes on the single-active
   * Main session so MainSessionRunner can atomically offload the turn into a worktree-backed
   * background WorkSession and abort Main.
   */
  readonly onWriteAttempt: (request: PermissionRequest, reason: string) => void;
}

export interface ExecuteAgentRequest {
  readonly concurrencyLane?: 'default' | 'worker';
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
  readonly extraTools?: readonly HarnessTool[];
  readonly toolTierResolver?: (toolName: string) => PluginToolTier | undefined;
  readonly isReadOnlyPluginInvocation?: (
    toolName: string,
    inputArgs?: Record<string, unknown>,
  ) => boolean;
  /**
   * Pre-execution read-only workspace guard for the single-active Main session.
   * Intercepts any workspace write/edit/delete or non-readonly shell command BEFORE
   * execution (even under `permissionMode: 'auto'`) and triggers automatic offload.
   */
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  /**
   * Dynamic per-tool-call phase gate check. When true (and mode !== 'readonly'), workspace
   * write/edit/delete/exec tools and `side_effect` plugins are denied while `readonly`,
   * `tracking`, and `orchestrator_plan` tools remain allowed so agents can explore, save
   * plans/checkpoints, and unlock the gate once confirmed.
   */
  readonly isWorkspaceReadOnly?: () => boolean;
  /**
   * WorkSession orchestration-only workspace guard. When true (and phase gate is not active),
   * direct workspace write/edit/delete tools and non-readonly shell commands are mechanically
   * denied with `work_session_orchestration_only`, while read-only inspection and ALL `orc`
   * orchestration plugins (`task_*`, `session_*`, `orch_*`, etc.) remain allowed so the
   * WorkSession orchestrates and delegates actual execution to specialist role Task Workers.
   */
  readonly isOrchestrationOnly?: () => boolean;
  /**
   * When true (default), dangerous/irreversible actions require explicit per-call interactive
   * confirmation even in `auto` mode or after `allow_kind` in `ask` mode, and fail closed
   * when no interactive `onAskPermission` handler is available.
   */
  readonly dangerGuard?: boolean;
  /**
   * Optional tighten-only grey-zone safety auditor (powered by DecisionService).
   * Invoked ONLY when deterministic danger rules did NOT trigger and the command is not
   * proven safe read-only; can upgrade an ambiguous command to require confirmation,
   * never downgrade a deterministically dangerous command.
   */
  readonly assessGreyZoneDanger?: (
    request: PermissionRequest,
    signal: AbortSignal,
  ) => Promise<DangerousActionAssessment | undefined>;
  readonly mcpServers?: readonly unknown[];
  readonly extraEnvOverrides?: Readonly<Record<string, string>>;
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
  readonly acpModels?: AcpSessionModelsState;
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
  getCachedAcpModels?(acpAgentId: string, sessionId?: string): AcpSessionModelsState | undefined;
  probeAcpModels(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipPoolCache?: boolean;
  }): Promise<AcpSessionModelsState>;
  getCachedAcpCommands?(acpAgentId: string): readonly HarnessSlashCommand[] | undefined;
  probeAcpCommands?(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipCache?: boolean;
  }): Promise<ProbeAcpCommandsResult>;
  execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse>;
  closeSession(sessionId: string): Promise<void>;
  closeAll(): Promise<void>;
}

const READONLY_SHELL_TOOL_NAMES = new Set(['', 'run_command', 'bash', 'shell', 'exec', 'exec_command', 'execute', 'execute_command', 'terminal', 'run_shell', 'run_shell_command', 'command_execution', 'local_shell', 'sh', 'zsh']);

function findExactAllowOnceOptionId(request: PermissionRequest): string | undefined {
  return request.options?.find(option => option.kind === 'allow_once')?.optionId;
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

const GENERIC_MCP_WRAPPER_TOOLS = new Set(['call_mcp_tool', 'mcp_call', 'use_mcp_tool']);

function isAllowedReadonlyShellTool(request: PermissionRequest, extractedCommand?: string): boolean {
  const trimmed = request.toolName.trim();
  const lower = trimmed.toLowerCase();
  if (
    GENERIC_MCP_WRAPPER_TOOLS.has(lower) ||
    lower.startsWith('mcp__') ||
    Boolean(extractInternalOrcMcpToolName(lower)) ||
    /^[a-z0-9._-]+[:/][a-z0-9._-]+$/i.test(trimmed)
  ) {
    return false;
  }
  if (READONLY_SHELL_TOOL_NAMES.has(lower)) return true;
  const extraTitle = (request as { toolTitle?: unknown }).toolTitle;
  const toolTitle = typeof extraTitle === 'string' ? extraTitle : request.title;
  return (
    request.toolKind === 'execute' &&
    typeof toolTitle === 'string' &&
    toolTitle.trim() === trimmed &&
    (/\s/.test(trimmed) || isStrictReadOnlyShellCommand(trimmed)) &&
    Boolean(extractedCommand)
  );
}


function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asPlainObjectOrJson(value: unknown): Record<string, unknown> | undefined {
  const direct = asPlainObject(value);
  if (direct) return direct;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return asPlainObject(JSON.parse(trimmed));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function firstNonEmptyStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export interface EffectivePluginToolRequest {
  readonly toolName: string;
  readonly inputArgs?: Record<string, unknown>;
}

/**
 * Resolves the effective `orc` plugin tool name and argument object from a PermissionRequest.
 * Unwraps generic ACP MCP wrapper calls (e.g. Antigravity `call_mcp_tool`) ONLY when structured
 * input explicitly names an internal Orc server (fail-closed for external MCP servers), and
 * refuses direct `mcp__<server>__<tool>` spoofing from non-`orc` servers.
 */
export function resolveEffectivePluginToolRequest(
  request: Pick<PermissionRequest, 'toolName' | 'input'>,
): EffectivePluginToolRequest | undefined {
  const rawName = request.toolName.trim();
  if (!rawName) return undefined;
  const lower = rawName.toLowerCase();
  const inputObj = asPlainObject(request.input);

  if (GENERIC_MCP_WRAPPER_TOOLS.has(lower)) {
    if (!inputObj) return undefined;
    const serverName = firstNonEmptyStringField(inputObj, [
      'ServerName',
      'serverName',
      'server_name',
      'server',
    ]);
    if (!isInternalOrcMcpServerName(serverName)) {
      return undefined;
    }
    const innerToolName = firstNonEmptyStringField(inputObj, [
      'ToolName',
      'toolName',
      'tool_name',
    ]);
    if (!innerToolName) return undefined;
    const nestedArgs =
      asPlainObjectOrJson(inputObj['Arguments']) ??
      asPlainObjectOrJson(inputObj['arguments']) ??
      asPlainObjectOrJson(inputObj['args']);
    return {
      toolName: innerToolName,
      ...(nestedArgs ? { inputArgs: nestedArgs } : {}),
    };
  }

  const toolName = extractInternalOrcMcpToolName(rawName);
  if (!toolName && (lower.startsWith('mcp__') || /[:/]/.test(rawName))) {
    return undefined;
  }

  return {
    toolName: toolName ?? rawName,
    ...(inputObj ? { inputArgs: inputObj } : {}),
  };
}

export function buildPermissionHandler(options: {
  readonly mode: PermissionMode;
  readonly acpEntry?: AcpAgentEntry;
  readonly acpReadonlyOnly?: boolean;
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  readonly isWorkspaceReadOnly?: () => boolean;
  readonly isOrchestrationOnly?: () => boolean;
  readonly dangerGuard?: boolean;
  readonly assessGreyZoneDanger?: (
    request: PermissionRequest,
    signal: AbortSignal,
  ) => Promise<DangerousActionAssessment | undefined>;
  readonly toolTierResolver?: (toolName: string) => PluginToolTier | undefined;
  readonly isReadOnlyPluginInvocation?: (
    toolName: string,
    inputArgs?: Record<string, unknown>,
  ) => boolean;
  readonly onAsk?: InteractivePermissionPrompt;
}): PermissionHandler {
  const dangerGuardEnabled = options.dangerGuard !== false;

  type ResolvedPluginDecision = {
    readonly decision: 'allow' | 'deny' | 'prompt';
    readonly tier: PluginToolTier;
    readonly toolName: string;
    readonly isReadOnlyOrcCmd: boolean;
  };

  const resolvePluginDecision = (
    request: PermissionRequest,
    workspaceReadOnly: boolean,
  ): ResolvedPluginDecision | undefined => {
    const resolved = resolveEffectivePluginToolRequest(request);
    if (!resolved) return undefined;
    const tier = options.toolTierResolver?.(resolved.toolName);
    if (!tier) return undefined;

    const lowerTool = resolved.toolName.toLowerCase();
    const isReadOnlyOrcCmd =
      (lowerTool.endsWith('orc_exec_command') &&
        typeof resolved.inputArgs?.['command'] === 'string' &&
        isReadOnlyOrcSlashCommand(resolved.inputArgs['command'])) ||
      isReadOnlyOrcPluginInvocation(resolved.toolName, resolved.inputArgs) ||
      Boolean(options.isReadOnlyPluginInvocation?.(resolved.toolName, resolved.inputArgs));

    if (tier === 'readonly' || tier === 'tracking' || isReadOnlyOrcCmd) {
      return { decision: 'allow', tier, toolName: lowerTool, isReadOnlyOrcCmd };
    }
    if (options.mode === 'readonly') {
      return { decision: 'deny', tier, toolName: lowerTool, isReadOnlyOrcCmd };
    }
    if (tier === 'orchestrator_plan') {
      return { decision: 'allow', tier, toolName: lowerTool, isReadOnlyOrcCmd };
    }
    // tier === 'side_effect'
    if (workspaceReadOnly) {
      return { decision: 'deny', tier, toolName: lowerTool, isReadOnlyOrcCmd };
    }
    return {
      decision: options.mode === 'auto' ? 'allow' : 'prompt',
      tier,
      toolName: lowerTool,
      isReadOnlyOrcCmd,
    };
  };

  const evaluateMainReadonlyGuard = async (
    request: PermissionRequest,
    signal: AbortSignal,
    pluginInfo: ResolvedPluginDecision | undefined,
  ): Promise<PermissionDecision | undefined> => {
    const guard = options.mainReadonlyGuard;
    if (!guard) return undefined;

    if (pluginInfo) {
      const baseName = pluginInfo.toolName.replace(/^.*__/u, '');
      if (
        pluginInfo.tier === 'readonly' ||
        pluginInfo.tier === 'tracking' ||
        pluginInfo.tier === 'orchestrator_plan' ||
        pluginInfo.isReadOnlyOrcCmd ||
        MAIN_ALLOWED_CONTROL_PLUGINS.has(baseName)
      ) {
        return undefined;
      }
      guard.onWriteAttempt(request, `plugin:${baseName}`);
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'main_session_offload_triggered',
      };
    }

    const kind = inferToolKind(request.toolName, request.toolKind);
    if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') {
      return undefined;
    }
    if (kind === 'execute') {
      const rawCmd = extractShellCommandFromRequest(request);
      if (rawCmd && isSafeReadOnlyShellCommand(rawCmd)) {
        const allowOptionId = matchOptionId(request, 'allow_once');
        return {
          outcome: 'allow',
          ...(allowOptionId ? { optionId: allowOptionId } : {}),
          reason: 'main_readonly_shell_allowed',
        };
      }
      guard.onWriteAttempt(request, rawCmd ? `shell:${rawCmd.slice(0, 120)}` : `shell:${request.toolName}`);
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'main_session_offload_triggered',
      };
    }

    // Double-check against readonly policy for any remaining unknown/write tool
    const roDecision = await getWorkspaceReadonlyBase()(request, signal);
    if (roDecision.outcome === 'allow') {
      return undefined;
    }
    guard.onWriteAttempt(request, `write:${request.toolName}`);
    const optionId = roDecision.optionId ?? matchOptionId(request, 'reject_once');
    return {
      outcome: 'deny',
      ...(optionId ? { optionId } : {}),
      reason: 'main_session_offload_triggered',
    };
  };

  const promptDangerousAction = async (
    request: PermissionRequest,
    assessment: DangerousActionAssessment,
  ): Promise<PermissionDecision> => {
    if (!options.onAsk) {
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'dangerous_action_requires_confirmation',
      };
    }
    const dangerKind = formatDangerousInferredKind(assessment.category);
    const answer = await options.onAsk(request, dangerKind);
    if (answer === 'allow_once' || answer === 'allow_kind') {
      // Dangerous actions are never cached into allowedKinds; downgrade allow_kind -> allow_once.
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: `user_allowed_dangerous_once:${assessment.category}`,
      };
    }
    const optionId = matchOptionId(request, 'reject_once');
    return {
      outcome: 'deny',
      ...(optionId ? { optionId } : {}),
      reason: `user_denied_dangerous:${assessment.category}`,
    };
  };

  const detectDangerousAction = async (
    request: PermissionRequest,
    signal: AbortSignal,
    pluginInfo: ResolvedPluginDecision | undefined,
  ): Promise<DangerousActionAssessment | undefined> => {
    if (!dangerGuardEnabled) return undefined;
    if (
      pluginInfo &&
      (pluginInfo.tier === 'readonly' ||
        pluginInfo.tier === 'tracking' ||
        pluginInfo.tier === 'orchestrator_plan' ||
        pluginInfo.isReadOnlyOrcCmd)
    ) {
      return undefined;
    }
    const deterministic = assessDangerousAction(request);
    if (deterministic) return deterministic;
    if (options.assessGreyZoneDanger) {
      try {
        return await options.assessGreyZoneDanger(request, signal);
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  let cachedWorkspaceReadonlyBase: PermissionHandler | undefined;
  const getWorkspaceReadonlyBase = (): PermissionHandler => {
    if (!cachedWorkspaceReadonlyBase) {
      cachedWorkspaceReadonlyBase = options.acpEntry
        ? createPolicyPermissionHandler({
            ...options.acpEntry.permission,
            readonlyOnly: true,
          })
        : createPermissionHandlerForMode('readonly');
    }
    return cachedWorkspaceReadonlyBase;
  };

  const evaluateWorkspacePhaseGate = async (
    request: PermissionRequest,
    signal: AbortSignal,
    pluginInfo: ResolvedPluginDecision | undefined,
  ): Promise<PermissionDecision> => {
    if (pluginInfo?.decision === 'allow') {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: 'plugin_allowed_in_phase_gate',
      };
    }
    if (pluginInfo?.decision === 'deny') {
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'plugin_denied_in_phase_gate',
      };
    }
    const baseDecision = await getWorkspaceReadonlyBase()(request, signal);
    if (baseDecision.outcome === 'deny') {
      const kind = inferToolKind(request.toolName, request.toolKind);
      if (kind === 'execute') {
        const rawCmd = extractShellCommandFromRequest(request);
        if (rawCmd && isSafeReadOnlyShellCommand(rawCmd)) {
          const allowOptionId = matchOptionId(request, 'allow_once');
          return {
            outcome: 'allow',
            ...(allowOptionId ? { optionId: allowOptionId } : {}),
            reason: 'phase_gate_readonly_shell_allowed',
          };
        }
      }
      const optionId = baseDecision.optionId ?? matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'workspace_readonly_phase_gate',
      };
    }
    return baseDecision;
  };

  const evaluateOrchestrationOnlyGuard = async (
    request: PermissionRequest,
    signal: AbortSignal,
    pluginInfo: ResolvedPluginDecision | undefined,
  ): Promise<PermissionDecision | undefined> => {
    if (!options.isOrchestrationOnly?.()) return undefined;
    // All internal orc orchestration plugins (task_*, session_*, orch_*, kb_*, orc_*) pass through
    // to normal tier/permission/dangerGuard evaluation.
    if (pluginInfo !== undefined) {
      return undefined;
    }
    const kind = inferToolKind(request.toolName, request.toolKind);
    if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') {
      return undefined;
    }
    if (kind === 'execute') {
      const rawCmd = extractShellCommandFromRequest(request);
      if (rawCmd && isSafeReadOnlyShellCommand(rawCmd)) {
        const allowOptionId = matchOptionId(request, 'allow_once');
        return {
          outcome: 'allow',
          ...(allowOptionId ? { optionId: allowOptionId } : {}),
          reason: 'orchestration_readonly_shell_allowed',
        };
      }
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'work_session_orchestration_only',
      };
    }
    const roDecision = await getWorkspaceReadonlyBase()(request, signal);
    if (roDecision.outcome === 'allow') {
      return undefined;
    }
    const optionId = roDecision.optionId ?? matchOptionId(request, 'reject_once');
    return {
      outcome: 'deny',
      ...(optionId ? { optionId } : {}),
      reason: 'work_session_orchestration_only',
    };
  };

  if (options.mode === 'readonly') {
    const base = options.acpEntry
      ? createPolicyPermissionHandler({
          ...options.acpEntry.permission,
          readonlyOnly: true,
        })
      : createPermissionHandlerForMode('readonly');
    return async (request, signal) => {
      const pluginInfo = resolvePluginDecision(request, true);
      if (pluginInfo?.decision === 'allow') {
        const acp = options.acpEntry || options.acpReadonlyOnly || request.options !== undefined;
        const optionId = findExactAllowOnceOptionId(request);
        if (acp && !optionId) {
          const reject = matchOptionId(request, 'reject_once');
          return { outcome: 'deny', ...(reject ? { optionId: reject } : {}), reason: 'plugin_readonly_missing_allow_once' };
        }
        return {
          outcome: 'allow',
          ...(optionId ? { optionId } : {}),
          reason: 'plugin_readonly_or_tracking_allowed',
        };
      }
      if (pluginInfo?.decision === 'deny') {
        const optionId = matchOptionId(request, 'reject_once');
        return {
          outcome: 'deny',
          ...(optionId ? { optionId } : {}),
          reason: 'plugin_denied_in_readonly',
        };
      }
      if (inferToolKind(request.toolName, request.toolKind) === 'execute') {
        const command = extractShellCommandFromRequest(request, true);
        const optionId = findExactAllowOnceOptionId(request);
        const acp = options.acpEntry || options.acpReadonlyOnly || request.options !== undefined;
        if (isAllowedReadonlyShellTool(request, command) && !pluginInfo && command && isStrictReadOnlyShellCommand(command) &&
            (!acp || optionId)) {
          return { outcome: 'allow', ...(optionId ? { optionId } : {}), reason: 'readonly_shell_allowed' };
        }
        const reject = matchOptionId(request, 'reject_once');
        return { outcome: 'deny', ...(reject ? { optionId: reject } : {}), reason: 'readonly_shell_denied' };
      }
      return base(request, signal);
    };
  }

  if (options.mode === 'auto') {
    const base =
      options.acpEntry && options.acpReadonlyOnly
        ? createPolicyPermissionHandler({
            ...options.acpEntry.permission,
            readonlyOnly: true,
          })
        : createPermissionHandlerForMode('allow_all');
    return async (request, signal) => {
      const workspaceReadOnly = Boolean(options.isWorkspaceReadOnly?.());
      const pluginInfo = resolvePluginDecision(request, workspaceReadOnly);
      const mainGuardDecision = await evaluateMainReadonlyGuard(request, signal, pluginInfo);
      if (mainGuardDecision) {
        return mainGuardDecision;
      }
      if (workspaceReadOnly) {
        return evaluateWorkspacePhaseGate(request, signal, pluginInfo);
      }
      const orchestrationDecision = await evaluateOrchestrationOnlyGuard(request, signal, pluginInfo);
      if (orchestrationDecision) {
        return orchestrationDecision;
      }

      if (pluginInfo === undefined && options.acpEntry && options.acpReadonlyOnly) {
        return base(request, signal);
      }

      const danger = await detectDangerousAction(request, signal, pluginInfo);
      if (danger) {
        return promptDangerousAction(request, danger);
      }

      if (pluginInfo?.decision === 'allow') {
        const optionId = matchOptionId(request, 'allow_once');
        return {
          outcome: 'allow',
          ...(optionId ? { optionId } : {}),
          reason: 'plugin_auto_allowed',
        };
      }
      return base(request, signal);
    };
  }

  // 'ask' mode: auto-allow read/search/fetch/think + readonly/tracking/orchestrator_plan plugins;
  // prompt for edit/write/delete/execute/side_effect plugins (or enforce workspace phase gate)
  const allowedKinds = new Set<string>();
  return async (
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionDecision> => {
    const workspaceReadOnly = Boolean(options.isWorkspaceReadOnly?.());
    const pluginInfo = resolvePluginDecision(request, workspaceReadOnly);
    const mainGuardDecision = await evaluateMainReadonlyGuard(request, signal, pluginInfo);
    if (mainGuardDecision) {
      return mainGuardDecision;
    }
    if (workspaceReadOnly) {
      return evaluateWorkspacePhaseGate(request, signal, pluginInfo);
    }
    const orchestrationDecision = await evaluateOrchestrationOnlyGuard(request, signal, pluginInfo);
    if (orchestrationDecision) {
      return orchestrationDecision;
    }
    if (pluginInfo?.decision === 'allow') {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: 'plugin_tier_auto_allowed',
      };
    }

    const kind =
      pluginInfo?.decision === 'prompt'
        ? 'orc_control'
        : inferToolKind(request.toolName, request.toolKind);
    if (
      pluginInfo === undefined &&
      (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think')
    ) {
      const optionId = matchOptionId(request, 'allow_once');
      return {
        outcome: 'allow',
        ...(optionId ? { optionId } : {}),
        reason: 'auto_allowed_readonly_kind',
      };
    }

    if (pluginInfo === undefined && options.acpEntry && options.acpReadonlyOnly) {
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'acp_readonly_only_enforced',
      };
    }

    const danger = await detectDangerousAction(request, signal, pluginInfo);
    if (danger) {
      return promptDangerousAction(request, danger);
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
  readonly poolKey: string;
  readonly acpAgentId: string;
  readonly fingerprint: string;
  readonly harness: AcpHarness;
  inFlightCount: number;
}

const ACP_COMMANDS_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedAcpCommandsEntry {
  readonly commands: readonly HarnessSlashCommand[];
  readonly updatedAt: number;
}

export class HarnixBridge implements AgentExecutionPort {
  private readonly acpPool = new Map<string, PooledAcpEntry>();
  private readonly acpSemaphores = new Map<string, { limit: number; sem: ConcurrencySemaphore }>();
  private readonly activeAcpSessionIds = new Set<string>();
  private readonly acpCommandsCache = new Map<string, CachedAcpCommandsEntry>();

  constructor(private readonly secrets: SecretStore) {}

  private getAcpSemaphore(
    acpAgentId: string,
    maxConcurrentSessions: number,
    lane: ExecuteAgentRequest['concurrencyLane'] = 'default',
  ): ConcurrencySemaphore {
    // A parent can hold its slot while awaiting task_run on the same agent.
    const key = lane === 'worker' ? `${acpAgentId}:worker` : acpAgentId;
    const limit = Math.max(1, maxConcurrentSessions);
    const existing = this.acpSemaphores.get(key);
    if (existing && existing.limit === limit) {
      return existing.sem;
    }
    const sem = new ConcurrencySemaphore(limit);
    this.acpSemaphores.set(key, { limit, sem });
    return sem;
  }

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
    if (!apiKey.trim() && provider.apiKeyEnv && !provider.secretRef) {
      throw new Error(
        `Provider '${provider.id}' requires environment variable '${provider.apiKeyEnv}', which is not set or empty.`,
      );
    }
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

  getCachedAcpModels(acpAgentId: string, sessionId?: string): AcpSessionModelsState | undefined {
    if (sessionId) {
      for (const entry of this.acpPool.values()) {
        if (entry.acpAgentId !== acpAgentId) continue;
        const sessionModels = entry.harness.getSessionModels(sessionId);
        if (sessionModels && (sessionModels.availableModels.length > 0 || sessionModels.currentModelId)) {
          return sessionModels;
        }
      }
    }
    for (const entry of this.acpPool.values()) {
      if (entry.acpAgentId !== acpAgentId) continue;
      const cached = entry.harness.getCachedModels();
      if (cached && (cached.availableModels.length > 0 || cached.currentModelId)) {
        return cached;
      }
    }
    return undefined;
  }

  async probeAcpModels(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipPoolCache?: boolean;
  }): Promise<AcpSessionModelsState> {
    if (!options.skipPoolCache) {
      const cached = this.getCachedAcpModels(options.acpAgentId);
      if (cached) {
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

  getCachedAcpCommands(acpAgentId: string): readonly HarnessSlashCommand[] | undefined {
    const cached = this.acpCommandsCache.get(acpAgentId);
    if (!cached) return undefined;
    if (Date.now() - cached.updatedAt > ACP_COMMANDS_CACHE_TTL_MS) {
      this.acpCommandsCache.delete(acpAgentId);
      return undefined;
    }
    return cached.commands;
  }

  async probeAcpCommands(options: {
    readonly settings: HarnixSettings;
    readonly acpAgentId: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly skipCache?: boolean;
  }): Promise<ProbeAcpCommandsResult> {
    if (!options.skipCache) {
      const cached = this.getCachedAcpCommands(options.acpAgentId);
      if (cached) {
        return { ok: true, commands: cached };
      }
    }
    const normalized = normalizeHarnixSettings(options.settings);
    const rawEntry = normalized.acp.agents[options.acpAgentId];
    if (!rawEntry) {
      return {
        ok: false,
        commands: [],
        message: `Unknown ACP agent '${options.acpAgentId}'`,
      };
    }
    const entry = upgradeAcpAgentEntry(rawEntry).entry;
    if (!entry.enabled) {
      return {
        ok: false,
        commands: [],
        message: `ACP agent '${options.acpAgentId}' is disabled`,
      };
    }
    const probed = await probeAcpAgentCommands(
      {
        command: entry.command,
        args: entry.args,
        envPassthrough: entry.envPassthrough,
        ...(entry.envOverrides ? { envOverrides: entry.envOverrides } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        initTimeoutMs: entry.initTimeoutMs,
        idleTimeoutMs: entry.idleTimeoutMs,
        clientInfo: { name: 'orc', version: '0.1.0' },
      },
      {
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (probed.ok) {
      this.acpCommandsCache.set(options.acpAgentId, {
        commands: probed.commands,
        updatedAt: Date.now(),
      });
    }
    return probed;
  }

  private getOrCreateAcpHarness(
    settings: HarnixSettings,
    acpAgentId: string,
    cwd: string,
    extraEnvPassthrough?: readonly string[],
    extraEnvOverrides?: Readonly<Record<string, string>>,
    mcpServers?: readonly unknown[],
    concurrencyLane: ExecuteAgentRequest['concurrencyLane'] = 'default',
  ): { readonly poolEntry: PooledAcpEntry; readonly entry: AcpAgentEntry } {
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
    const mergedEnvOverrides: Record<string, string> = {
      ...ORC_NON_INTERACTIVE_ENV_DEFAULTS,
      ...(entry.envOverrides ?? {}),
      ...(extraEnvOverrides ?? {}),
    };
    const effectiveSettings: HarnixSettings = {
      ...settings,
      acp: {
        ...settings.acp,
        agents: {
          ...settings.acp.agents,
          [acpAgentId]: {
            ...entry,
            envPassthrough: mergedPassthrough,
            envOverrides: mergedEnvOverrides,
          },
        },
      },
    };
    const fingerprint = JSON.stringify({
      command: entry.command,
      args: entry.args,
      envPassthrough: mergedPassthrough,
      envOverrides: mergedEnvOverrides ?? null,
      initTimeoutMs: entry.initTimeoutMs,
      promptTimeoutMs: entry.promptTimeoutMs,
      idleTimeoutMs: entry.idleTimeoutMs,
      idleTimeoutAction: entry.idleTimeoutAction ?? 'warn',
      mcpServers: mcpServers ?? null,
      maxConcurrent: settings.acp.maxConcurrentSessions,
    });
    const lane = concurrencyLane === 'worker' ? 'worker' : 'default';
    const poolKey = `${acpAgentId}::${lane}::${fingerprint}`;

    const cached = this.acpPool.get(poolKey);
    if (cached) {
      return { poolEntry: cached, entry };
    }

    const harness = createHarness({
      kind: 'acp',
      settings: effectiveSettings,
      acpAgentId,
      cwd,
      ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
      clientInfo: { name: 'orc', version: '0.1.0' },
    }) as AcpHarness;

    const poolEntry: PooledAcpEntry = {
      poolKey,
      acpAgentId,
      fingerprint,
      harness,
      inFlightCount: 0,
    };
    this.acpPool.set(poolKey, poolEntry);
    return { poolEntry, entry };
  }

  private async ensureAcpSessionSlot(poolEntry: PooledAcpEntry, sessionId: string): Promise<void> {
    if (poolEntry.harness.hasSessionCapacity(sessionId)) return;
    // Evict an idle (non-active) session connection on this harness before rejecting
    for (const existingSessionId of poolEntry.harness.listSessionIds()) {
      if (existingSessionId !== sessionId && !this.activeAcpSessionIds.has(existingSessionId)) {
        await poolEntry.harness.closeSession(existingSessionId).catch(() => {});
        if (poolEntry.harness.hasSessionCapacity(sessionId)) return;
      }
    }
  }

  private async pruneEmptyAcpPoolEntries(): Promise<void> {
    for (const [key, entry] of [...this.acpPool.entries()]) {
      if (entry.inFlightCount === 0 && entry.harness.listSessionIds().length === 0) {
        this.acpPool.delete(key);
        await entry.harness.close().catch(() => {});
      }
    }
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
      const baseTools =
        request.tools ??
        createLocalWorkspaceTools({
          cwd: request.cwd,
          allowWrite: permissionMode !== 'readonly',
          shellMode: permissionMode === 'readonly' ? 'readonly' : 'full',
          ...(request.readonlyAllowedRoots && request.readonlyAllowedRoots.length > 0
            ? { readonlyAllowedRoots: request.readonlyAllowedRoots }
            : {}),
        });
      const seenNames = new Set(baseTools.map((t) => t.name));
      const tools: HarnessTool[] = [
        ...baseTools,
        ...(request.extraTools ?? []).filter((t) => !seenNames.has(t.name)),
      ];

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
        ...(request.mainReadonlyGuard ? { mainReadonlyGuard: request.mainReadonlyGuard } : {}),
        ...(request.isWorkspaceReadOnly ? { isWorkspaceReadOnly: request.isWorkspaceReadOnly } : {}),
        ...(request.isOrchestrationOnly ? { isOrchestrationOnly: request.isOrchestrationOnly } : {}),
        ...(request.dangerGuard !== undefined ? { dangerGuard: request.dangerGuard } : {}),
        ...(request.assessGreyZoneDanger
          ? { assessGreyZoneDanger: request.assessGreyZoneDanger }
          : {}),
        ...(request.toolTierResolver ? { toolTierResolver: request.toolTierResolver } : {}),
        ...(request.isReadOnlyPluginInvocation
          ? { isReadOnlyPluginInvocation: request.isReadOnlyPluginInvocation }
          : {}),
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

    const sem = this.getAcpSemaphore(
      acpAgentId,
      normalized.acp.maxConcurrentSessions,
      request.concurrencyLane,
    );
    return sem.run(async () => {
      const { poolEntry, entry } = this.getOrCreateAcpHarness(
        normalized,
        acpAgentId,
        request.cwd,
        request.extraEnvPassthrough,
        request.extraEnvOverrides,
        request.mcpServers,
        request.concurrencyLane,
      );
      const { harness } = poolEntry;

      await this.ensureAcpSessionSlot(poolEntry, request.sessionId);
      if (!harness.hasSessionCapacity(request.sessionId)) {
        throw new Error(
          `ACP agent '${acpAgentId}' reached max concurrent sessions (${normalized.acp.maxConcurrentSessions}).`,
        );
      }

      const onPermission = buildPermissionHandler({
        mode: permissionMode,
        acpEntry: entry,
        acpReadonlyOnly: permissionMode === 'readonly',
        ...(request.mainReadonlyGuard ? { mainReadonlyGuard: request.mainReadonlyGuard } : {}),
        ...(request.isWorkspaceReadOnly ? { isWorkspaceReadOnly: request.isWorkspaceReadOnly } : {}),
        ...(request.isOrchestrationOnly ? { isOrchestrationOnly: request.isOrchestrationOnly } : {}),
        ...(request.dangerGuard !== undefined ? { dangerGuard: request.dangerGuard } : {}),
        ...(request.assessGreyZoneDanger
          ? { assessGreyZoneDanger: request.assessGreyZoneDanger }
          : {}),
        ...(request.toolTierResolver ? { toolTierResolver: request.toolTierResolver } : {}),
        ...(request.isReadOnlyPluginInvocation
          ? { isReadOnlyPluginInvocation: request.isReadOnlyPluginInvocation }
          : {}),
        ...(request.onAskPermission ? { onAsk: request.onAskPermission } : {}),
      });

      const metadata: Record<string, unknown> = {};
      if (request.acpSessionId) metadata['acpSessionId'] = request.acpSessionId;
      if (request.binding.model) metadata['acpModel'] = request.binding.model;
      if (effectiveEffort && effectiveEffort !== 'off') {
        metadata['reasoningEffort'] = effectiveEffort;
      }

      const wrappedOnEvent = async (event: HarnessEvent): Promise<void> => {
        if (event.type === 'agent.commands_updated') {
          this.acpCommandsCache.set(acpAgentId, {
            commands: event.commands,
            updatedAt: Date.now(),
          });
        }
        if (request.onEvent) {
          await request.onEvent(event);
        }
      };

      poolEntry.inFlightCount += 1;
      this.activeAcpSessionIds.add(request.sessionId);
      let result: HarnessRunResult;
      try {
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
              onEvent: wrappedOnEvent,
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
                  onEvent: wrappedOnEvent,
                  onPermission,
                },
              );
            } catch (retryErr) {
              if (request.signal?.aborted) throw retryErr;
              const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              const formatted = formatAgentErrorMessage(retryMsg);
              if (retryErr instanceof HarnixError) {
                throw new HarnixError(retryErr.code, formatted, {
                  retryable: retryErr.retryable,
                  ...(retryErr.details ? { details: retryErr.details } : {}),
                  cause: retryErr,
                });
              }
              throw new Error(formatted);
            }
          } else {
            if (request.signal?.aborted) throw err;
            const formatted = formatAgentErrorMessage(msg);
            if (err instanceof HarnixError) {
              throw new HarnixError(err.code, formatted, {
                retryable: err.retryable,
                ...(err.details ? { details: err.details } : {}),
                cause: err,
              });
            }
            throw new Error(formatted);
          }
        }
      } finally {
        poolEntry.inFlightCount = Math.max(0, poolEntry.inFlightCount - 1);
        this.activeAcpSessionIds.delete(request.sessionId);
      }

      const remoteAcpSessionId = harness.getRemoteSessionId(request.sessionId);
      const sessionModels = harness.getSessionModels(request.sessionId) ?? harness.getCachedModels();
      const acpModels =
        sessionModels && (sessionModels.availableModels.length > 0 || sessionModels.currentModelId)
          ? sessionModels
          : undefined;
      return {
        result,
        ...(remoteAcpSessionId ? { remoteAcpSessionId } : {}),
        ...(acpModels ? { acpModels } : {}),
        warnings,
      };
    }, request.signal);
  }

  async closeSession(sessionId: string): Promise<void> {
    await Promise.all(
      [...this.acpPool.values()].map(async ({ harness }) => {
        await harness.closeSession(sessionId);
      }),
    );
    await this.pruneEmptyAcpPoolEntries();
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

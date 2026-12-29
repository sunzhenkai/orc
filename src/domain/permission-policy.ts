import crypto from 'node:crypto';
import {
  createPermissionHandlerForMode,
  createPolicyPermissionHandler,
  inferToolKind,
  type AcpAgentEntry,
  type PermissionDecision,
  type PermissionHandler,
  type PermissionRequest,
} from 'harnix';
import {
  assessDangerousAction,
  formatDangerousInferredKind,
  isDangerousInferredKind,
  type DangerousActionAssessment,
} from './dangerous-actions.js';
import { extractInternalOrcMcpToolName, isInternalOrcMcpServerName } from './internal-mcp.js';
import {
  MAIN_ALLOWED_CONTROL_PLUGINS,
  isReadOnlyOrcPluginInvocation,
  isReadOnlyOrcSlashCommand,
} from './orc-command.js';
import {
  extractShellCommandFromRequest,
  isSafeReadOnlyShellCommand,
  isStrictReadOnlyShellCommand,
  type ReadOnlyShellOptions,
} from './readonly-shell.js';
import type { PermissionMode, PluginToolTier } from './types.js';

export const MAX_SESSION_APPROVAL_ENTRIES = 1024;
export const MAX_PERMISSION_SUMMARY_CHARS = 160;
export const MAX_PERMISSION_INPUT_KEYS = 16;
export const MAX_PERMISSION_OPTION_KINDS = 8;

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

export type GreyZoneDangerAssessor = (
  request: PermissionRequest,
  signal: AbortSignal,
) => Promise<DangerousActionAssessment | undefined>;

export interface ApprovalScope {
  readonly sessionId?: string;
  readonly workSessionId?: string;
}

interface SessionApprovalEntry {
  readonly scopeKey: string;
  readonly workSessionId?: string;
  readonly sessionId?: string;
  readonly kind: string;
}

/**
 * Bounded, session-scoped store for `ask`-mode `allow_kind` approvals shared across
 * both `HarnixBridge` (`bridge.ts`) and `OrcIpcServer` (`orc-ipc-server.ts`).
 *
 * Security invariants:
 * - Scoped by `${workSessionId ?? sessionId ?? 'global'}:${kind}` to prevent cross-session bleed.
 * - Dangerous action kinds (`danger:*`) are NEVER stored, even if `grant()` is invoked directly.
 * - Hard capacity limit (default 1024 entries) with FIFO eviction to bound memory.
 */
export class SessionApprovalStore {
  private readonly entries = new Map<string, SessionApprovalEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_SESSION_APPROVAL_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  private buildKey(scope: ApprovalScope | undefined, kind: string): string {
    const scopeId = scope?.workSessionId ?? scope?.sessionId ?? 'global';
    return `${scopeId}:${kind}`;
  }

  has(scope: ApprovalScope | undefined, kind: string): boolean {
    const trimmed = kind.trim();
    if (!trimmed || isDangerousInferredKind(trimmed)) return false;
    return this.entries.has(this.buildKey(scope, trimmed));
  }

  grant(scope: ApprovalScope | undefined, kind: string): void {
    const trimmed = kind.trim();
    if (!trimmed || isDangerousInferredKind(trimmed)) return;
    const key = this.buildKey(scope, trimmed);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, {
      scopeKey: key,
      ...(scope?.workSessionId ? { workSessionId: scope.workSessionId } : {}),
      ...(scope?.sessionId ? { sessionId: scope.sessionId } : {}),
      kind: trimmed,
    });
  }

  /**
   * Clears cached approvals matching either `workSessionId` OR `sessionId`
   * (or clears all cached approvals when omitted).
   */
  clear(scopeIdOrAll?: string): void {
    if (!scopeIdOrAll) {
      this.entries.clear();
      return;
    }
    const prefix = `${scopeIdOrAll}:`;
    for (const [key, entry] of this.entries.entries()) {
      if (
        key.startsWith(prefix) ||
        entry.workSessionId === scopeIdOrAll ||
        entry.sessionId === scopeIdOrAll
      ) {
        this.entries.delete(key);
      }
    }
  }
}

const READONLY_SHELL_TOOL_NAMES = new Set([
  '',
  'run_command',
  'bash',
  'shell',
  'exec',
  'exec_command',
  'execute',
  'execute_command',
  'terminal',
  'run_shell',
  'run_shell_command',
  'command_execution',
  'local_shell',
  'sh',
  'zsh',
]);

const GENERIC_MCP_WRAPPER_TOOLS = new Set(['call_mcp_tool', 'mcp_call', 'use_mcp_tool']);

function findExactAllowOnceOptionId(request: PermissionRequest): string | undefined {
  return request.options?.find((option) => option.kind === 'allow_once')?.optionId;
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

function isAllowedReadonlyShellTool(
  request: PermissionRequest,
  extractedCommand?: string,
  readOnlyShellOptions?: ReadOnlyShellOptions,
): boolean {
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
    (/\s/.test(trimmed) || isStrictReadOnlyShellCommand(trimmed, readOnlyShellOptions)) &&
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

export interface PermissionPolicyOptions {
  readonly mode: PermissionMode;
  readonly agentMode?: 'main' | 'work_session' | 'task_worker';
  readonly cwd?: string;
  readonly safeReadonlyScripts?:
    | readonly string[]
    | (() => readonly string[] | undefined);
  readonly acpEntry?: AcpAgentEntry;
  readonly acpReadonlyOnly?: boolean;
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  readonly isWorkspaceReadOnly?: () => boolean;
  readonly isOrchestrationOnly?: () => boolean;
  readonly dangerGuard?: boolean;
  readonly assessGreyZoneDanger?: GreyZoneDangerAssessor;
  readonly toolTierResolver?: (toolName: string) => PluginToolTier | undefined;
  readonly isReadOnlySlashCommand?: (command: string) => boolean;
  readonly isReadOnlyPluginInvocation?: (
    toolName: string,
    inputArgs?: Record<string, unknown>,
  ) => boolean;
  readonly approvalStore?: SessionApprovalStore;
  readonly approvalScope?: ApprovalScope;
  readonly onAsk?: InteractivePermissionPrompt;
}

interface ResolvedPluginDecision {
  readonly decision: 'allow' | 'deny' | 'prompt';
  readonly tier: PluginToolTier;
  readonly toolName: string;
  readonly isReadOnlyOrcCmd: boolean;
  readonly bypassPhaseGate: boolean;
}

/**
 * Single-source-of-truth permission policy engine driving both `HarnixBridge` (`bridge.ts`)
 * and `OrcIpcServer` (`orc-ipc-server.ts`).
 *
 * Enforces monotonic strictest-wins layering:
 *   readonly -> MainReadonlyGuard -> phaseGate (with Main control-plugin passthrough)
 *   -> isOrchestrationOnly -> dangerGuard (deterministic + grey-zone, never cached) -> auto / ask
 */
export function createPermissionPolicyHandler(
  options: PermissionPolicyOptions,
): PermissionHandler {
  const dangerGuardEnabled = options.dangerGuard !== false;
  const approvalStore = options.approvalStore ?? new SessionApprovalStore();
  const approvalScope = options.approvalScope;
  const checkReadOnlySlashCommand = options.isReadOnlySlashCommand ?? isReadOnlyOrcSlashCommand;

  const resolveReadOnlyShellOptions = (): ReadOnlyShellOptions | undefined => {
    const scripts =
      typeof options.safeReadonlyScripts === 'function'
        ? options.safeReadonlyScripts()
        : options.safeReadonlyScripts;
    if (!options.cwd && (!scripts || scripts.length === 0)) {
      return undefined;
    }
    return {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(scripts && scripts.length > 0 ? { safeReadonlyScripts: scripts } : {}),
    };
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
    const baseName = lowerTool.replace(/^.*__/u, '');
    const isReadOnlyOrcCmd =
      (lowerTool.endsWith('orc_exec_command') &&
        typeof resolved.inputArgs?.['command'] === 'string' &&
        checkReadOnlySlashCommand(resolved.inputArgs['command'])) ||
      isReadOnlyOrcPluginInvocation(resolved.toolName, resolved.inputArgs) ||
      Boolean(options.isReadOnlyPluginInvocation?.(resolved.toolName, resolved.inputArgs));

    if (tier === 'readonly' || tier === 'tracking' || isReadOnlyOrcCmd) {
      return {
        decision: 'allow',
        tier,
        toolName: lowerTool,
        isReadOnlyOrcCmd,
        bypassPhaseGate: false,
      };
    }
    if (options.mode === 'readonly') {
      return {
        decision: 'deny',
        tier,
        toolName: lowerTool,
        isReadOnlyOrcCmd,
        bypassPhaseGate: false,
      };
    }
    if (tier === 'orchestrator_plan') {
      return {
        decision: 'allow',
        tier,
        toolName: lowerTool,
        isReadOnlyOrcCmd,
        bypassPhaseGate: false,
      };
    }
    // tier === 'side_effect'
    const mainControlBypass =
      options.agentMode === 'main' && MAIN_ALLOWED_CONTROL_PLUGINS.has(baseName);
    if (workspaceReadOnly && !mainControlBypass) {
      return {
        decision: 'deny',
        tier,
        toolName: lowerTool,
        isReadOnlyOrcCmd,
        bypassPhaseGate: false,
      };
    }
    return {
      decision: options.mode === 'auto' ? 'allow' : 'prompt',
      tier,
      toolName: lowerTool,
      isReadOnlyOrcCmd,
      bypassPhaseGate: workspaceReadOnly && mainControlBypass,
    };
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
      if (rawCmd && isSafeReadOnlyShellCommand(rawCmd, resolveReadOnlyShellOptions())) {
        const allowOptionId = matchOptionId(request, 'allow_once');
        return {
          outcome: 'allow',
          ...(allowOptionId ? { optionId: allowOptionId } : {}),
          reason: 'main_readonly_shell_allowed',
        };
      }
      guard.onWriteAttempt(
        request,
        rawCmd ? `shell:${rawCmd.slice(0, 120)}` : `shell:${request.toolName}`,
      );
      const optionId = matchOptionId(request, 'reject_once');
      return {
        outcome: 'deny',
        ...(optionId ? { optionId } : {}),
        reason: 'main_session_offload_triggered',
      };
    }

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
      // Dangerous actions are NEVER cached into SessionApprovalStore; downgrade allow_kind -> allow_once.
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
    if (options.assessGreyZoneDanger && !signal.aborted) {
      try {
        return await options.assessGreyZoneDanger(request, signal);
      } catch {
        return undefined;
      }
    }
    return undefined;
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
        if (rawCmd && isSafeReadOnlyShellCommand(rawCmd, resolveReadOnlyShellOptions())) {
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
    if (pluginInfo !== undefined) {
      return undefined;
    }
    const kind = inferToolKind(request.toolName, request.toolKind);
    if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') {
      return undefined;
    }
    if (kind === 'execute') {
      const rawCmd = extractShellCommandFromRequest(request);
      if (rawCmd && isSafeReadOnlyShellCommand(rawCmd, resolveReadOnlyShellOptions())) {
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
          return {
            outcome: 'deny',
            ...(reject ? { optionId: reject } : {}),
            reason: 'plugin_readonly_missing_allow_once',
          };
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
        const readOnlyShellOptions = resolveReadOnlyShellOptions();
        if (
          isAllowedReadonlyShellTool(request, command, readOnlyShellOptions) &&
          !pluginInfo &&
          command &&
          isStrictReadOnlyShellCommand(command, readOnlyShellOptions) &&
          (!acp || optionId)
        ) {
          return {
            outcome: 'allow',
            ...(optionId ? { optionId } : {}),
            reason: 'readonly_shell_allowed',
          };
        }
        const reject = matchOptionId(request, 'reject_once');
        return {
          outcome: 'deny',
          ...(reject ? { optionId: reject } : {}),
          reason: 'readonly_shell_denied',
        };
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
      if (workspaceReadOnly && !pluginInfo?.bypassPhaseGate) {
        return evaluateWorkspacePhaseGate(request, signal, pluginInfo);
      }
      const orchestrationDecision = await evaluateOrchestrationOnlyGuard(
        request,
        signal,
        pluginInfo,
      );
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

  // 'ask' mode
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
    if (workspaceReadOnly && !pluginInfo?.bypassPhaseGate) {
      return evaluateWorkspacePhaseGate(request, signal, pluginInfo);
    }
    const orchestrationDecision = await evaluateOrchestrationOnlyGuard(
      request,
      signal,
      pluginInfo,
    );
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

    if (approvalStore.has(approvalScope, kind)) {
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
      approvalStore.grant(approvalScope, kind);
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

export interface IpcPluginPermissionInput {
  readonly toolName: string;
  readonly toolTier: PluginToolTier;
  readonly args: Record<string, unknown>;
  readonly permissionMode: PermissionMode;
  readonly agentMode: 'main' | 'work_session' | 'task_worker';
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  readonly isWorkspaceReadOnly?: boolean;
  readonly dangerGuard?: boolean;
  readonly assessGreyZoneDanger?: GreyZoneDangerAssessor;
  readonly isReadOnlySlashCommand?: (command: string) => boolean;
  readonly isReadOnlyPluginInvocation?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => boolean;
  readonly approvalStore?: SessionApprovalStore;
  readonly approvalScope?: ApprovalScope;
  readonly onAsk?: InteractivePermissionPrompt;
}

export interface IpcPluginPermissionResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly policyReason?: string;
}

function formatIpcDenyReason(toolName: string, policyReason: string | undefined): string {
  switch (policyReason) {
    case 'main_session_offload_triggered':
      return 'main_session_offload_triggered';
    case 'dangerous_action_requires_confirmation':
      return 'dangerous_action_requires_confirmation';
    case 'plugin_denied_in_readonly':
      return `Tool '${toolName}' is blocked in readonly permission mode.`;
    case 'plugin_denied_in_phase_gate':
    case 'workspace_readonly_phase_gate':
      return `Tool '${toolName}' is blocked by the work session read-only phase gate.`;
    case 'non_interactive_ask_denied':
      return `Tool '${toolName}' requires interactive approval in ask mode.`;
    case 'user_denied':
      return `User denied '${toolName}'.`;
    default:
      if (policyReason?.startsWith('user_denied_dangerous:')) {
        return `User denied dangerous tool '${toolName}'.`;
      }
      return policyReason ?? `Tool '${toolName}' denied.`;
  }
}

/**
 * Evaluates an internal IPC plugin tool call through the exact same `createPermissionPolicyHandler`
 * kernel used by `HarnixBridge`, preserving IPC-facing error strings and shared `SessionApprovalStore`.
 */
export async function evaluateIpcPluginPermission(
  input: IpcPluginPermissionInput,
  signal?: AbortSignal,
): Promise<IpcPluginPermissionResult> {
  const permReq: PermissionRequest = {
    requestId: `ipc_${crypto.randomUUID().slice(0, 8)}`,
    toolName: input.toolName,
    toolKind: 'execute',
    title:
      input.toolName === 'orc_exec_command' && typeof input.args['command'] === 'string'
        ? `orc ${input.args['command']}`
        : input.toolName,
    input: input.args,
  };

  const handler = createPermissionPolicyHandler({
    mode: input.permissionMode,
    agentMode: input.agentMode,
    ...(input.mainReadonlyGuard ? { mainReadonlyGuard: input.mainReadonlyGuard } : {}),
    ...(input.isWorkspaceReadOnly !== undefined
      ? { isWorkspaceReadOnly: () => Boolean(input.isWorkspaceReadOnly) }
      : {}),
    ...(input.dangerGuard !== undefined ? { dangerGuard: input.dangerGuard } : {}),
    ...(input.assessGreyZoneDanger ? { assessGreyZoneDanger: input.assessGreyZoneDanger } : {}),
    toolTierResolver: (name) => (name === input.toolName ? input.toolTier : undefined),
    ...(input.isReadOnlySlashCommand
      ? { isReadOnlySlashCommand: input.isReadOnlySlashCommand }
      : {}),
    ...(input.isReadOnlyPluginInvocation
      ? {
          isReadOnlyPluginInvocation: (name, args) =>
            Boolean(input.isReadOnlyPluginInvocation?.(name, args ?? {})),
        }
      : {}),
    ...(input.approvalStore ? { approvalStore: input.approvalStore } : {}),
    ...(input.approvalScope ? { approvalScope: input.approvalScope } : {}),
    ...(input.onAsk ? { onAsk: input.onAsk } : {}),
  });

  const decision = await handler(permReq, signal ?? new AbortController().signal);
  if (decision.outcome === 'allow') {
    return {
      allowed: true,
      ...(decision.reason ? { policyReason: decision.reason } : {}),
    };
  }
  return {
    allowed: false,
    reason: formatIpcDenyReason(input.toolName, decision.reason),
    ...(decision.reason ? { policyReason: decision.reason } : {}),
  };
}

/**
 * Pure secret-scrubbing & truncation helper for persisted permission audit summaries.
 * Strips PEM keys, URL credentials, Bearer/Basic tokens, provider keys, and secret KV/flag values.
 */
export function redactPermissionSummary(
  text: string,
  maxLen = MAX_PERMISSION_SUMMARY_CHARS,
): string {
  if (!text) return '';
  let out = text;

  // PEM private key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    '[REDACTED_PRIVATE_KEY]',
  );

  // URL basic auth credentials (scheme://user:pass@host)
  out = out.replace(/(https?:\/\/[^:/\s]+:)([^@\s]+)(@)/giu, '$1[REDACTED]$3');

  // Authorization Bearer / Basic tokens
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{4,}=*/giu, '$1 [REDACTED]');

  // Provider / platform token prefixes
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/gu, '[REDACTED_SK]');
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, '[REDACTED_GH_TOKEN]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED_GH_PAT]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, '[REDACTED_GOOGLE_KEY]');
  out = out.replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/gu, '[REDACTED_SLACK_TOKEN]');
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, '[REDACTED_AWS_KEY]');

  // Key-value / CLI flag / env-var secret assignments (including short secret values)
  out = out.replace(
    /((?:["'])?(?:--)?(?:[a-z0-9_]*[_-])?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|token|authorization)(?:["'])?(?:\s*[:=]\s*|\s+))("[^"]*"|'[^']*'|[^\s,;}\]]+)/giu,
    (full, prefix: string, value: string) => {
      const stripped = value.replace(/^["']|["']$/gu, '');
      if (
        stripped.startsWith('[REDACTED') ||
        stripped.toLowerCase() === 'bearer' ||
        stripped.toLowerCase() === 'basic'
      ) {
        return full;
      }
      return `${prefix}[REDACTED]`;
    },
  );

  const compact = out.replace(/\s+/gu, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 1))}…`;
}

export interface RedactedPermissionRequestedPayload {
  readonly type: 'permission.requested';
  readonly requestId: string;
  readonly toolName: string;
  readonly toolKind: string;
  readonly title?: string;
  readonly commandSummary?: string;
  readonly inputKeys: readonly string[];
  readonly optionKinds?: readonly string[];
  readonly runId?: string;
  readonly timestamp?: string;
}

/**
 * Builds a strictly redacted, bounded audit payload for `permission.requested` run events.
 * NEVER persists raw `request.input` values; records only top-level `inputKeys` and redacted
 * summaries clipped to `MAX_PERMISSION_SUMMARY_CHARS`.
 */
export function buildRedactedPermissionRequestedPayload(
  request: PermissionRequest,
  meta?: { readonly runId?: string; readonly timestamp?: string },
): RedactedPermissionRequestedPayload {
  const toolKind = request.toolKind ?? inferToolKind(request.toolName, request.toolKind);
  const redactedTitle = request.title ? redactPermissionSummary(request.title) : '';
  const extractedCommand = extractShellCommandFromRequest(request);
  const commandSummary = extractedCommand ? redactPermissionSummary(extractedCommand) : '';
  const inputObj = asPlainObject(request.input);
  const inputKeys = inputObj ? Object.keys(inputObj).slice(0, MAX_PERMISSION_INPUT_KEYS) : [];
  const optionKinds =
    request.options && request.options.length > 0
      ? request.options.slice(0, MAX_PERMISSION_OPTION_KINDS).map((opt) => opt.kind)
      : undefined;

  return {
    type: 'permission.requested',
    requestId: request.requestId,
    toolName: request.toolName,
    toolKind,
    ...(redactedTitle ? { title: redactedTitle } : {}),
    ...(commandSummary ? { commandSummary } : {}),
    inputKeys,
    ...(optionKinds ? { optionKinds } : {}),
    ...(meta?.runId ? { runId: meta.runId } : {}),
    ...(meta?.timestamp ? { timestamp: meta.timestamp } : {}),
  };
}

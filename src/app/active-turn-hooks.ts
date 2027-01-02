import type { MainReadonlyGuard } from '../adapters/harnix/bridge.js';
import {
  resolveEagerSkillPolicies,
  type SkillPoliciesConfig,
  type SkillPolicyAgentMode,
} from '../domain/skill-policy.js';
import type { SessionTaskScopeType, WorkSession } from '../domain/types.js';

/**
 * Per-session live turn callbacks registered while a turn is active so both in-process
 * plugins and out-of-process ACP MCP calls (`OrcIpcServer.getContext`) observe the exact
 * same turn hooks (cooperative `session_dispatch`, task mutations, active MCP profiles,
 * and Main pre-write guard).
 */
export interface ActiveTurnHooks {
  readonly activeMcpProfiles?: readonly string[];
  readonly includeDeferredTools?: boolean;
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  readonly getActiveWorkSessionId?: () => string | undefined;
  readonly getActiveSessionCode?: () => string | undefined;
  readonly onWorkSessionCreated?: (session: WorkSession) => void;
  readonly onWorkSessionDispatched?: (workSessionId: string) => void;
  readonly onWorkSessionFocused?: (session: WorkSession | null) => void;
  readonly onTasksChanged?: (scopeType: SessionTaskScopeType, scopeId: string) => void;
  readonly onStateChanged?: () => void;
}

/**
 * Resolves the effective `activeMcpProfiles` for an IPC/ACP context:
 * - When an active turn hook has resolved `activeMcpProfiles` (even an empty array),
 *   returns that exact turn-scoped list (covering both discovered eager skills and
 *   explicit `/skill-name` activations).
 * - Outside an active turn (e.g. initial ACP `tools/list` before `sendMessage` starts),
 *   falls back to enabled `eager` skill policies matching `(domainSlug, mode)`.
 */
export function resolveScopedActiveMcpProfiles(
  skillPolicies: SkillPoliciesConfig,
  scope: { readonly domainSlug: string; readonly mode: SkillPolicyAgentMode },
  hook?: ActiveTurnHooks,
): readonly string[] | undefined {
  if (hook?.activeMcpProfiles !== undefined) {
    return hook.activeMcpProfiles.length > 0 ? hook.activeMcpProfiles : undefined;
  }
  const eagerProfiles = resolveEagerSkillPolicies(skillPolicies, {
    domainSlug: scope.domainSlug,
    mode: scope.mode,
  })
    .map((p) => p.mcpProfile)
    .filter((id): id is string => Boolean(id));
  const unique = [...new Set(eagerProfiles)];
  return unique.length > 0 ? unique : undefined;
}

export class ActiveTurnHookRegistry {
  private readonly hooksBySessionId = new Map<string, ActiveTurnHooks>();

  register(sessionId: string, hooks: ActiveTurnHooks): () => void {
    this.hooksBySessionId.set(sessionId, hooks);
    return () => {
      if (this.hooksBySessionId.get(sessionId) === hooks) {
        this.hooksBySessionId.delete(sessionId);
      }
    };
  }

  get(sessionId?: string): ActiveTurnHooks | undefined {
    if (!sessionId) return undefined;
    return this.hooksBySessionId.get(sessionId);
  }

  clear(sessionId: string): void {
    this.hooksBySessionId.delete(sessionId);
  }

  clearAll(): void {
    this.hooksBySessionId.clear();
  }
}

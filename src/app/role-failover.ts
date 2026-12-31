import type { SingleBindingRoleId } from '../domain/roles.js';
import type {
  AgentBinding,
  Domain,
  PermissionMode,
  ReasoningEffort,
  RoleFailoverReason,
  RoleSessionFailoverState,
  WorkSession,
} from '../domain/types.js';
import { classifyRoleFailoverError } from './decision-service.js';
import type { ResolvedRoleExecution, RoleService } from './role-service.js';

export interface StickyCandidateContext {
  readonly candidates: readonly AgentBinding[];
  readonly failoverState?: RoleSessionFailoverState;
  readonly activeCandidateIndex: number;
  readonly preferredBinding?: AgentBinding;
}

export interface RoleFailoverAdvanceResult {
  readonly state: RoleSessionFailoverState;
  readonly switchedNow: boolean;
  readonly fromBinding: AgentBinding;
  readonly toBinding: AgentBinding;
}

export interface RoleFailoverSwitchEvent {
  readonly roleId: SingleBindingRoleId;
  readonly reason: RoleFailoverReason;
  readonly errorMessage: string;
  readonly switched: RoleFailoverAdvanceResult;
}

export function findCandidateIndexByIdentity(
  candidates: readonly AgentBinding[],
  targetIdentity: string,
  getIdentity: (binding: AgentBinding) => string,
  fallbackIndex = 0,
): number {
  const matched = candidates.findIndex((c) => getIdentity(c) === targetIdentity);
  return matched >= 0 ? matched : fallbackIndex;
}

export function resolveStickyCandidateContext(params: {
  readonly roles: RoleService;
  readonly workSession: WorkSession | undefined;
  readonly roleId: SingleBindingRoleId;
  readonly domain: Domain;
}): StickyCandidateContext {
  const { roles, workSession, roleId, domain } = params;
  const candidates = roles.getRoleCandidateBindings(roleId, domain);
  const failoverState = workSession?.roleFailoverState?.[roleId];
  if (!failoverState) {
    return { candidates, activeCandidateIndex: 0 };
  }
  const stickyIdentity = roles.getCanonicalRoleBindingIdentity(
    failoverState.activeBinding,
    domain,
  );
  const matchedIdx = candidates.findIndex(
    (c) => roles.getCanonicalRoleBindingIdentity(c, domain) === stickyIdentity,
  );
  if (matchedIdx >= 0) {
    return {
      candidates,
      failoverState,
      activeCandidateIndex: matchedIdx,
      preferredBinding: failoverState.activeBinding,
    };
  }
  return { candidates, failoverState, activeCandidateIndex: 0 };
}

export function resolveRoleExecutionWithFailover<
  TContext extends StickyCandidateContext & { readonly overrideBinding?: AgentBinding },
>(params: {
  readonly roles: RoleService;
  readonly roleId: SingleBindingRoleId;
  readonly domain: Domain;
  readonly callerPermissionMode: PermissionMode;
  readonly callerReasoningEffort?: ReasoningEffort;
  readonly getContext: () => TContext;
  readonly advanceFailover: (args: {
    readonly context: TContext;
    readonly reason: RoleFailoverReason;
    readonly errorMessage: string;
  }) => RoleFailoverAdvanceResult;
  readonly onFailover?: (event: RoleFailoverSwitchEvent) => void;
}): {
  readonly context: TContext;
  readonly roleResolution: ResolvedRoleExecution;
} {
  const {
    roles,
    roleId,
    domain,
    callerPermissionMode,
    callerReasoningEffort,
    getContext,
    advanceFailover,
    onFailover,
  } = params;
  const maxAttempts = Math.max(1, roles.getRoleCandidateBindings(roleId, domain).length + 1);
  for (let step = 0; step < maxAttempts; step += 1) {
    const context = getContext();
    try {
      const roleResolution = roles.resolveRoleExecution(roleId, {
        domain,
        callerPermissionMode,
        ...(callerReasoningEffort ? { callerReasoningEffort } : {}),
        ...(context.overrideBinding
          ? { overrideBinding: context.overrideBinding }
          : context.preferredBinding
            ? { preferredBinding: context.preferredBinding }
            : {}),
      });
      return { context, roleResolution };
    } catch (err) {
      const reason = classifyRoleFailoverError(err);
      const canFailover =
        reason !== undefined &&
        !context.overrideBinding &&
        context.candidates.length > 1 &&
        context.activeCandidateIndex + 1 < context.candidates.length;
      if (!canFailover) {
        throw err;
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      const switched = advanceFailover({ context, reason, errorMessage });
      onFailover?.({ roleId, reason, errorMessage, switched });
    }
  }
  throw new Error(`Role '@${roleId}' exhausted all candidates during resolution.`);
}

import crypto from 'node:crypto';
import type { HarnessEvent, HarnessUsage } from 'harnix';
import type {
  AgentExecutionPort,
  InteractivePermissionPrompt,
} from '../adapters/harnix/bridge.js';
import {
  LEASE_HEARTBEAT_INTERVAL_MS,
  LEASE_STALE_TTL_MS,
  type SqliteStore,
} from '../adapters/storage/sqlite-store.js';
import {
  BUILT_IN_ROLE_SPECS,
  getRoleBindingIdentity,
  isSingleBindingRoleId,
  type CouncilRunPayload,
  type CouncilSeat,
  type CouncilSeatResult,
  type RoleDelegationMode,
  type RoleDelegationRecord,
  type RoleDelegationStatus,
  type RoleId,
  type SingleBindingRoleId,
} from '../domain/roles.js';
import {
  buildOutputModeSystemPrompt,
  normalizeOutputMode,
  type OutputMode,
} from '../domain/output-mode.js';
import {
  formatBinding,
  sumHarnessUsages,
  type AgentBinding,
  type Domain,
  type PermissionMode,
  type ReasoningEffort,
  type RoleFailoverReason,
  type RoleSessionFailoverState,
  type SessionApprovalStore,
  type StoredUsage,
  type UiPreferences,
} from '../domain/types.js';

const UI_PREFERENCES_KEY = 'ui_preferences';
import { classifyRoleFailoverError } from './decision-service.js';
import type { DomainService } from './domain-service.js';
import type { RuntimeErrorLogger } from './issue-log-service.js';
import { executeBridgeWithPermissionRecovery } from './permission-recovery.js';
import type { ResolvedRoleExecution, RoleService } from './role-service.js';
import type { WorkSessionService } from './work-session-service.js';
import type { WorkspaceService } from './workspace-service.js';

function summarizeText(text: string, maxLen = 400): string {
  const cleaned = text.trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

function toExternalContextUsage(usage: HarnessUsage): StoredUsage {
  const { contextTokens: _ctxTokens, contextWindow: _ctxWindow, ...rest } = usage;
  return {
    ...rest,
    externalContext: true,
  };
}

function formatCouncilFallbackOutput(
  seats: readonly CouncilSeatResult[],
  masterError: string,
): string {
  const lines: string[] = [
    `> ⚠️ Council Master 综合失败（${masterError}），已保留全部成功席位的独立观点：`,
    '',
  ];
  for (const seat of seats) {
    if (seat.status === 'completed' && seat.content) {
      lines.push(
        `### [${seat.name}] ${seat.bindingLabel}${seat.focus ? ` (${seat.focus})` : ''}`,
        seat.content.trim(),
        '',
      );
    } else {
      lines.push(
        `### [${seat.name}] ${seat.bindingLabel} — ${seat.status.toUpperCase()}`,
        seat.error ?? '(no output)',
        '',
      );
    }
  }
  return lines.join('\n').trim();
}

export interface RunSpecialistOptions {
  readonly domainSlug?: string;
  readonly cwd?: string;
  readonly parentSessionId?: string;
  readonly persistToSessionId?: string;
  readonly displayInput?: string;
  readonly workSessionId?: string;
  readonly mode?: RoleDelegationMode;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly overrideBinding?: AgentBinding;
  readonly extraSystemPrompt?: string;
  readonly injectWorkspaceContext?: boolean;
  readonly isWorkspaceReadOnly?: () => boolean;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onAskPermission?: InteractivePermissionPrompt;
  readonly onStateChanged?: () => void;
}

export interface RunSpecialistResult {
  readonly delegation: RoleDelegationRecord;
  readonly content: string;
  readonly thinking?: string;
  readonly agentRef: string;
  readonly model?: string;
  readonly bindingLabel: string;
  readonly usage: HarnessUsage;
  readonly warnings: readonly string[];
  readonly durationMs: number;
}

export interface CouncilCallbacks {
  readonly onSeatStart?: (seat: CouncilSeat, bindingLabel: string) => void;
  readonly onSeatEvent?: (seat: CouncilSeat, event: HarnessEvent) => void | Promise<void>;
  readonly onSeatFinish?: (result: CouncilSeatResult) => void;
  readonly onMasterStart?: (masterLabel: string, succeededCount: number, totalCount: number) => void;
  readonly onMasterEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onStateChanged?: () => void;
}

export interface RunCouncilOptions extends CouncilCallbacks {
  readonly domainSlug?: string;
  readonly cwd?: string;
  readonly parentSessionId?: string;
  readonly persistToSessionId?: string;
  readonly displayInput?: string;
  readonly workSessionId?: string;
  readonly preset?: string;
  readonly seatOverrides?: readonly CouncilSeat[];
  readonly masterOverride?: AgentBinding;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly injectWorkspaceContext?: boolean;
  readonly isWorkspaceReadOnly?: () => boolean;
  readonly signal?: AbortSignal;
}

export interface RunCouncilResult {
  readonly delegation: RoleDelegationRecord;
  readonly content: string;
  readonly thinking?: string;
  readonly payload: CouncilRunPayload;
  readonly usage: HarnessUsage;
  readonly warnings: readonly string[];
  readonly durationMs: number;
}

interface ActiveBackgroundJob {
  readonly id: string;
  readonly roleId: RoleId;
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

export interface DelegationServiceOptions {
  readonly instanceToken?: string;
  readonly staleLeaseTtlMs?: number;
  readonly approvalStore?: SessionApprovalStore;
  readonly issueLog?: RuntimeErrorLogger;
  readonly workSessions?: WorkSessionService;
}

export class DelegationService {
  private readonly activeJobs = new Map<string, ActiveBackgroundJob>();
  private readonly activeHeartbeatTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly stateListeners = new Set<() => void>();
  private readonly instanceToken: string;
  private readonly staleLeaseTtlMs: number;
  private readonly approvalStore?: SessionApprovalStore;
  private readonly issueLog?: RuntimeErrorLogger;
  private workSessions?: WorkSessionService;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly roles: RoleService,
    private readonly bridge: AgentExecutionPort,
    private readonly workspace?: WorkspaceService,
    options: DelegationServiceOptions = {},
  ) {
    this.instanceToken =
      options.instanceToken ?? `dlginst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.staleLeaseTtlMs = options.staleLeaseTtlMs ?? LEASE_STALE_TTL_MS;
    if (options.approvalStore) {
      this.approvalStore = options.approvalStore;
    }
    if (options.issueLog) {
      this.issueLog = options.issueLog;
    }
    if (options.workSessions) {
      this.workSessions = options.workSessions;
    }
    // Safely reclaim only dead-PID / expired / unowned delegations without disturbing live sibling processes
    this.store.recoverStaleRoleDelegations({
      selfOwnerToken: this.instanceToken,
      staleTtlMs: this.staleLeaseTtlMs,
    });
  }

  setWorkSessions(workSessions: WorkSessionService): void {
    this.workSessions = workSessions;
  }

  private resolveStickyCandidateContext(
    workSessionId: string | undefined,
    roleId: SingleBindingRoleId,
    domain: Domain,
  ): {
    readonly candidates: readonly AgentBinding[];
    readonly activeCandidateIndex: number;
    readonly preferredBinding?: AgentBinding;
  } {
    const candidates = this.roles.getRoleCandidateBindings(roleId, domain);
    if (!workSessionId) {
      return { candidates, activeCandidateIndex: 0 };
    }
    const ws = this.store.getWorkSessionById(workSessionId);
    const failoverState = ws?.roleFailoverState?.[roleId];
    if (!failoverState) {
      return { candidates, activeCandidateIndex: 0 };
    }
    const stickyIdentity = this.roles.getCanonicalRoleBindingIdentity(
      failoverState.activeBinding,
      domain,
    );
    const matchedIdx = candidates.findIndex(
      (c) => this.roles.getCanonicalRoleBindingIdentity(c, domain) === stickyIdentity,
    );
    if (matchedIdx >= 0) {
      return {
        candidates,
        activeCandidateIndex: matchedIdx,
        preferredBinding: failoverState.activeBinding,
      };
    }
    return { candidates, activeCandidateIndex: 0 };
  }

  private advanceWorkSessionFailover(
    workSessionId: string,
    roleId: SingleBindingRoleId,
    currentIdx: number,
    candidates: readonly AgentBinding[],
    reason: RoleFailoverReason,
    errorMessage: string,
    domain: Domain,
  ): {
    readonly state: RoleSessionFailoverState;
    readonly fromBinding: AgentBinding;
    readonly toBinding: AgentBinding;
  } {
    const getIdentity = (b: AgentBinding) =>
      this.roles.getCanonicalRoleBindingIdentity(b, domain);
    if (this.workSessions) {
      return this.workSessions.advanceRoleFailoverState(
        workSessionId,
        roleId,
        currentIdx,
        candidates,
        reason,
        errorMessage,
        { getIdentity },
      );
    }
    const stripPerm = (b: AgentBinding): AgentBinding => {
      const { permissionMode: _ignored, ...rest } = b;
      return rest;
    };
    return this.store.runInTransaction(() => {
      const ws = this.store.getWorkSessionById(workSessionId);
      const existing = ws?.roleFailoverState?.[roleId];
      if (existing) {
        const existingId = getIdentity(existing.activeBinding);
        const existingIdx = candidates.findIndex((c) => getIdentity(c) === existingId);
        if (existingIdx > currentIdx && existingIdx < candidates.length) {
          return {
            state: existing,
            fromBinding: candidates[currentIdx]!,
            toBinding: existing.activeBinding,
          };
        }
      }
      const nextIndex = currentIdx + 1;
      const fromBinding = stripPerm(candidates[currentIdx]!);
      const toBinding = stripPerm(candidates[nextIndex]!);
      const now = new Date().toISOString();
      const attempted: AgentBinding[] = [];
      const seen = new Set<string>();
      const pushUnique = (b: AgentBinding): void => {
        const key = getIdentity(b) || getRoleBindingIdentity(b);
        if (seen.has(key)) return;
        seen.add(key);
        attempted.push(stripPerm(b));
      };
      for (const prev of existing?.attemptedBindings ?? []) {
        pushUnique(prev);
      }
      pushUnique(fromBinding);
      pushUnique(toBinding);
      const nextState: RoleSessionFailoverState = {
        activeCandidateIndex: nextIndex,
        activeBinding: toBinding,
        attemptedBindings: attempted,
        transitions: [
          ...(existing?.transitions ?? []),
          {
            fromIndex: currentIdx,
            toIndex: nextIndex,
            fromBinding,
            toBinding,
            reason,
            error: errorMessage,
            switchedAt: now,
          },
        ],
        updatedAt: now,
      };
      if (ws) {
        this.store.updateWorkSession(ws.id, {
          roleFailoverState: {
            ...(ws.roleFailoverState ?? {}),
            [roleId]: nextState,
          },
        });
      }
      return { state: nextState, fromBinding, toBinding };
    });
  }

  getActiveDelegationIds(): ReadonlySet<string> {
    return new Set([...this.activeJobs.keys(), ...this.activeHeartbeatTimers.keys()]);
  }

  subscribe(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private notifyStateChanged(callback?: () => void): void {
    for (const listener of this.stateListeners) {
      try {
        listener();
      } catch {
        // Non-fatal
      }
    }
    callback?.();
  }

  private startDelegationHeartbeat(delegationId: string): void {
    if (this.activeHeartbeatTimers.has(delegationId)) return;
    const timer = setInterval(() => {
      try {
        this.store.heartbeatRoleDelegationLease(delegationId, this.instanceToken);
      } catch {
        // Ignore if store closed during shutdown
      }
    }, LEASE_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    this.activeHeartbeatTimers.set(delegationId, timer);
  }

  private stopDelegationHeartbeat(delegationId: string): void {
    const timer = this.activeHeartbeatTimers.get(delegationId);
    if (timer) {
      clearInterval(timer);
      this.activeHeartbeatTimers.delete(delegationId);
    }
  }

  private resolveDefaultOutputMode(): OutputMode {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return normalizeOutputMode(raw?.outputMode);
  }

  private resolveDangerGuard(): boolean {
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return typeof raw?.dangerGuard === 'boolean' ? raw.dangerGuard : true;
  }

  private async preparePromptAndContext(
    cwd: string,
    rawPrompt: string,
    harnessKind: 'native' | 'pi' | 'acp',
    injectWorkspaceContext: boolean,
    acpAgentId?: string,
  ): Promise<{
    readonly modelInput: string;
    readonly workspaceSystemPrompt?: string;
    readonly readonlyAllowedRoots: readonly string[];
    readonly warnings: string[];
  }> {
    const warnings: string[] = [];
    if (!this.workspace) {
      return { modelInput: rawPrompt, readonlyAllowedRoots: [], warnings };
    }

    const atRes = await this.workspace.resolveAtReferences(cwd, rawPrompt);
    warnings.push(...atRes.warnings);

    const runtimeCtx = await this.workspace.buildRuntimeContext(cwd, {
      harnessKind,
      ...(acpAgentId ? { acpAgentId } : {}),
      injectWorkspaceContext,
    });
    const skillRes = await this.workspace.resolveSkillReferences(
      cwd,
      atRes.augmentedInput,
      runtimeCtx.skills,
    );
    warnings.push(...skillRes.warnings);

    return {
      modelInput: skillRes.augmentedInput,
      ...(runtimeCtx.systemPrompt ? { workspaceSystemPrompt: runtimeCtx.systemPrompt } : {}),
      readonlyAllowedRoots: runtimeCtx.readonlyAllowedRoots,
      warnings,
    };
  }

  async runSpecialist(
    roleId: RoleId,
    prompt: string,
    options: RunSpecialistOptions = {},
  ): Promise<RunSpecialistResult> {
    return this.executeSpecialist(roleId, prompt, options);
  }

  private async executeSpecialist(
    roleId: RoleId,
    prompt: string,
    options: RunSpecialistOptions,
    existingDelegationId?: string,
  ): Promise<RunSpecialistResult> {
    if (roleId === 'council') {
      const councilRes = await this.executeCouncil(
        prompt,
        {
          ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
          ...(options.persistToSessionId ? { persistToSessionId: options.persistToSessionId } : {}),
          ...(options.displayInput ? { displayInput: options.displayInput } : {}),
          ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
          ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          ...(options.outputMode ? { outputMode: options.outputMode } : {}),
          ...(options.injectWorkspaceContext !== undefined
            ? { injectWorkspaceContext: options.injectWorkspaceContext }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onEvent ? { onMasterEvent: options.onEvent } : {}),
          ...(options.onStateChanged ? { onStateChanged: options.onStateChanged } : {}),
        },
        existingDelegationId,
      );
      return {
        delegation: councilRes.delegation,
        content: councilRes.content,
        ...(councilRes.thinking ? { thinking: councilRes.thinking } : {}),
        agentRef: councilRes.payload.masterAgentRef ?? 'council',
        ...(councilRes.payload.masterModel ? { model: councilRes.payload.masterModel } : {}),
        bindingLabel: councilRes.delegation.bindingLabel,
        usage: councilRes.usage,
        warnings: councilRes.warnings,
        durationMs: councilRes.durationMs,
      };
    }

    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      throw new Error(`Prompt for @${roleId} cannot be empty.`);
    }

    const domain = this.domains.resolve(options.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options.cwd);
    const canFailoverInWorkSession =
      isSingleBindingRoleId(roleId) &&
      !options.overrideBinding &&
      Boolean(options.workSessionId);

    const resolveActiveSpecialist = (): {
      readonly resolved: ResolvedRoleExecution;
      readonly candidates: readonly AgentBinding[];
      readonly activeCandidateIndex: number;
    } => {
      if (!canFailoverInWorkSession || !isSingleBindingRoleId(roleId)) {
        const resolved = this.roles.resolveRoleExecution(roleId, {
          domain,
          callerPermissionMode: options.permissionMode ?? 'ask',
          ...(options.reasoningEffort ? { callerReasoningEffort: options.reasoningEffort } : {}),
          ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
        });
        return { resolved, candidates: [], activeCandidateIndex: 0 };
      }
      const maxSteps = Math.max(
        1,
        this.roles.getRoleCandidateBindings(roleId, domain).length + 1,
      );
      for (let step = 0; step < maxSteps; step += 1) {
        const stickyCtx = this.resolveStickyCandidateContext(
          options.workSessionId,
          roleId,
          domain,
        );
        try {
          const resolved = this.roles.resolveRoleExecution(roleId, {
            domain,
            callerPermissionMode: options.permissionMode ?? 'ask',
            ...(options.reasoningEffort ? { callerReasoningEffort: options.reasoningEffort } : {}),
            ...(stickyCtx.preferredBinding ? { preferredBinding: stickyCtx.preferredBinding } : {}),
          });
          return {
            resolved,
            candidates: stickyCtx.candidates,
            activeCandidateIndex: stickyCtx.activeCandidateIndex,
          };
        } catch (err) {
          const reason = classifyRoleFailoverError(err);
          const hasNext =
            reason !== undefined &&
            stickyCtx.candidates.length > 1 &&
            stickyCtx.activeCandidateIndex + 1 < stickyCtx.candidates.length;
          if (!hasNext) {
            throw err;
          }
          const message = err instanceof Error ? err.message : String(err);
          this.advanceWorkSessionFailover(
            options.workSessionId!,
            roleId,
            stickyCtx.activeCandidateIndex,
            stickyCtx.candidates,
            reason,
            message,
            domain,
          );
        }
      }
      throw new Error(`Role '@${roleId}' exhausted all candidates during resolution.`);
    };

    let currentAttempt = resolveActiveSpecialist();
    let resolved = currentAttempt.resolved;
    let bindingLabel = formatBinding(resolved.binding);
    const delegationId =
      existingDelegationId ?? `dlg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const startedAt = Date.now();

    if (!existingDelegationId) {
      this.store.createRoleDelegation({
        id: delegationId,
        domainId: domain.id,
        ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
        ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
        roleId,
        mode: options.mode ?? 'sync',
        prompt: cleanPrompt,
        bindingLabel,
        status: 'running',
        ownerPid: process.pid,
        ownerToken: this.instanceToken,
      });
      this.notifyStateChanged(options.onStateChanged);
    }
    this.startDelegationHeartbeat(delegationId);

    const runSessionId = options.persistToSessionId ?? options.parentSessionId;
    if (options.persistToSessionId && this.store.getSession(options.persistToSessionId)) {
      this.store.appendMessage({
        sessionId: options.persistToSessionId,
        role: 'user',
        content: options.displayInput ?? `@${roleId} ${cleanPrompt}`,
      });
    }

    const maxFailoverAttempts = canFailoverInWorkSession
      ? Math.max(1, currentAttempt.candidates.length)
      : 1;

    try {
      for (let attemptIdx = 0; attemptIdx < maxFailoverAttempts; attemptIdx += 1) {
        if (attemptIdx > 0) {
          currentAttempt = resolveActiveSpecialist();
          resolved = currentAttempt.resolved;
          bindingLabel = formatBinding(resolved.binding);
        }

        const ephemeralSessionId =
          attemptIdx === 0
            ? `role_${roleId}_${delegationId}`
            : `role_${roleId}_${delegationId}_fb${attemptIdx}`;

        const trackedRun =
          runSessionId && this.store.getSession(runSessionId)
            ? this.store.createRun({
                sessionId: runSessionId,
                ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
                harnessKind: resolved.binding.harnessKind,
                agentRef: resolved.agentRef,
                ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
              })
            : undefined;

        try {
          const prepared = await this.preparePromptAndContext(
            cwd,
            cleanPrompt,
            resolved.binding.harnessKind,
            options.injectWorkspaceContext ?? true,
            resolved.binding.acpAgentId,
          );
          const effectiveOutputMode = options.outputMode ?? this.resolveDefaultOutputMode();
          const outputModePrompt = buildOutputModeSystemPrompt(effectiveOutputMode);
          const systemPrompt = [
            domain.systemPrompt,
            prepared.workspaceSystemPrompt,
            resolved.roleSystemPrompt,
            options.extraSystemPrompt,
            outputModePrompt,
          ]
            .filter((s): s is string => Boolean(s && s.trim()))
            .join('\n\n');

          const execFn = async () =>
            executeBridgeWithPermissionRecovery(
              this.bridge,
              {
                sessionId: ephemeralSessionId,
                cwd,
                input: prepared.modelInput,
                ...(systemPrompt ? { systemPrompt } : {}),
                binding: resolved.binding,
                settings: resolved.settings,
                ...(resolved.provider ? { provider: resolved.provider } : {}),
                ...(prepared.readonlyAllowedRoots.length > 0
                  ? { readonlyAllowedRoots: prepared.readonlyAllowedRoots }
                  : {}),
                reasoningEffort: resolved.effectiveReasoningEffort,
                dangerGuard: this.resolveDangerGuard(),
                ...(this.approvalStore ? { approvalStore: this.approvalStore } : {}),
                approvalScope: {
                  ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
                  sessionId:
                    options.persistToSessionId ?? options.parentSessionId ?? ephemeralSessionId,
                },
                ...(options.isWorkspaceReadOnly
                  ? { isWorkspaceReadOnly: options.isWorkspaceReadOnly }
                  : {}),
                ...(domain.envPassthrough ? { extraEnvPassthrough: domain.envPassthrough } : {}),
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.onEvent ? { onEvent: options.onEvent } : {}),
                ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
              },
              {
                ...(this.issueLog ? { issueLog: this.issueLog } : {}),
                domainSlug: domain.slug,
                ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
                agentRef: resolved.agentRef,
              },
            );

          const response = await execFn();

          const durationMs = Date.now() - startedAt;
          const content = response.result.text;
          const warnings = [...prepared.warnings, ...response.warnings];

          if (trackedRun) {
            this.store.finishRun(trackedRun.id, {
              status: 'completed',
              usage: { ...response.result.usage, externalContext: true },
            });
          }

          if (options.persistToSessionId && this.store.getSession(options.persistToSessionId)) {
            this.store.appendMessage({
              sessionId: options.persistToSessionId,
              role: 'assistant',
              content: `[${resolved.spec.name} · ${bindingLabel}]\n\n${content}`,
              ...(response.result.thinking ? { thinking: response.result.thinking } : {}),
              usage: toExternalContextUsage(response.result.usage),
            });
          }

          const delegation = this.store.updateRoleDelegation(delegationId, {
            status: 'completed',
            resultSummary: summarizeText(content),
            resultContent: content,
            durationMs,
            finishedAt: new Date().toISOString(),
          });
          this.notifyStateChanged(options.onStateChanged);

          return {
            delegation,
            content,
            ...(response.result.thinking ? { thinking: response.result.thinking } : {}),
            agentRef: resolved.agentRef,
            ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
            bindingLabel,
            usage: response.result.usage,
            warnings,
            durationMs,
          };
        } catch (err) {
          const aborted = Boolean(options.signal?.aborted);
          const message = err instanceof Error ? err.message : String(err);
          if (trackedRun) {
            this.store.finishRun(trackedRun.id, {
              status: aborted ? 'cancelled' : 'failed',
              error: message,
            });
          }

          const failoverReason =
            !aborted && canFailoverInWorkSession && isSingleBindingRoleId(roleId)
              ? classifyRoleFailoverError(err)
              : undefined;
          const hasNextCandidate =
            failoverReason !== undefined &&
            currentAttempt.candidates.length > 1 &&
            currentAttempt.activeCandidateIndex + 1 < currentAttempt.candidates.length;
          if (hasNextCandidate && isSingleBindingRoleId(roleId) && options.workSessionId) {
            this.advanceWorkSessionFailover(
              options.workSessionId,
              roleId,
              currentAttempt.activeCandidateIndex,
              currentAttempt.candidates,
              failoverReason,
              message,
              domain,
            );
            continue;
          }

          const durationMs = Date.now() - startedAt;
          if (!aborted) {
            this.issueLog?.recordRuntimeError({
              level: 'error',
              source: 'chat',
              code: 'DELEGATION_FAILED',
              error: err,
              message: `Specialist delegation '@${roleId}' failed: ${message}`,
              domainSlug: domain.slug,
              sessionId: options.persistToSessionId ?? options.parentSessionId ?? ephemeralSessionId,
              ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
              agentRef: resolved.agentRef,
              ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
              metadata: {
                delegationId,
                roleId,
                durationMs,
              },
            });
          }
          this.store.updateRoleDelegation(delegationId, {
            status: aborted ? 'cancelled' : 'failed',
            error: message,
            durationMs,
            finishedAt: new Date().toISOString(),
          });
          this.notifyStateChanged(options.onStateChanged);
          throw err;
        } finally {
          if (resolved.binding.harnessKind === 'acp') {
            try {
              await this.bridge.closeSession(ephemeralSessionId);
            } catch {
              // Non-fatal cleanup
            }
          }
        }
      }
      throw new Error(`Specialist delegation '@${roleId}' exhausted all candidates.`);
    } finally {
      this.stopDelegationHeartbeat(delegationId);
    }
  }

  async runCouncil(prompt: string, options: RunCouncilOptions = {}): Promise<RunCouncilResult> {
    return this.executeCouncil(prompt, options);
  }

  private async executeCouncil(
    prompt: string,
    options: RunCouncilOptions,
    existingDelegationId?: string,
  ): Promise<RunCouncilResult> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      throw new Error('Prompt for @council cannot be empty.');
    }

    const domain = this.domains.resolve(options.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options.cwd);
    const plan = this.roles.resolveCouncilPlan({
      domain,
      ...(options.preset ? { preset: options.preset } : {}),
      ...(options.seatOverrides ? { seatOverrides: options.seatOverrides } : {}),
      ...(options.masterOverride ? { masterOverride: options.masterOverride } : {}),
      ...(options.reasoningEffort ? { callerReasoningEffort: options.reasoningEffort } : {}),
    });

    const delegationId =
      existingDelegationId ?? `dlg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const bindingSummary = `council:${plan.preset} (${plan.seats.length} seats -> ${plan.master.bindingLabel})`;
    const startedAt = Date.now();

    if (!existingDelegationId) {
      this.store.createRoleDelegation({
        id: delegationId,
        domainId: domain.id,
        ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
        ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
        roleId: 'council',
        mode: 'council',
        prompt: cleanPrompt,
        bindingLabel: bindingSummary,
        status: 'running',
        ownerPid: process.pid,
        ownerToken: this.instanceToken,
      });
      this.notifyStateChanged(options.onStateChanged);
    }
    this.startDelegationHeartbeat(delegationId);

    const runSessionId = options.persistToSessionId ?? options.parentSessionId;
    const trackedRun =
      runSessionId && this.store.getSession(runSessionId)
        ? this.store.createRun({
            sessionId: runSessionId,
            ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
            harnessKind: plan.master.resolved.binding.harnessKind,
            agentRef: `council:${plan.preset}`,
            ...(plan.master.resolved.binding.model
              ? { model: plan.master.resolved.binding.model }
              : {}),
          })
        : undefined;

    if (options.persistToSessionId && this.store.getSession(options.persistToSessionId)) {
      this.store.appendMessage({
        sessionId: options.persistToSessionId,
        role: 'user',
        content: options.displayInput ?? `@council ${cleanPrompt}`,
      });
    }

    const allWarnings: string[] = [];
    const allUsages: HarnessUsage[] = [];
    const injectCtx = options.injectWorkspaceContext ?? true;

    try {
      const atRes = this.workspace
        ? await this.workspace.resolveAtReferences(cwd, cleanPrompt)
        : { references: [], warnings: [], augmentedInput: cleanPrompt };
      allWarnings.push(...atRes.warnings);

      const seatSettled = await Promise.allSettled(
        plan.seats.map(async (entry, idx): Promise<CouncilSeatResult> => {
          const seatStart = Date.now();
          const seatSessionId = `council_${delegationId}_seat${idx}_${entry.seat.name}`;
          options.onSeatStart?.(entry.seat, entry.bindingLabel);

          try {
            const runtimeCtx = this.workspace
              ? await this.workspace.buildRuntimeContext(cwd, {
                  harnessKind: entry.resolved.binding.harnessKind,
                  ...(entry.resolved.binding.acpAgentId
                    ? { acpAgentId: entry.resolved.binding.acpAgentId }
                    : {}),
                  injectWorkspaceContext: injectCtx,
                })
              : undefined;
            const skillRes = this.workspace
              ? await this.workspace.resolveSkillReferences(
                  cwd,
                  atRes.augmentedInput,
                  runtimeCtx?.skills,
                )
              : undefined;
            const seatWarnings: string[] = [...(skillRes?.warnings ?? [])];

            const seatFocusBlock = entry.seat.focus
              ? `## Your Seat Focus ([${entry.seat.name}])\n${entry.seat.focus}`
              : `## Your Seat\nCouncillor [${entry.seat.name}]`;

            const seatOutputModePrompt = buildOutputModeSystemPrompt(
              options.outputMode ?? this.resolveDefaultOutputMode(),
              { context: 'council_seat' },
            );

            const seatSystemPrompt = [
              domain.systemPrompt,
              runtimeCtx?.systemPrompt,
              BUILT_IN_ROLE_SPECS.council.systemPrompt,
              seatFocusBlock,
              seatOutputModePrompt,
            ]
              .filter((s): s is string => Boolean(s && s.trim()))
              .join('\n\n');

            const execSeat = async () =>
              executeBridgeWithPermissionRecovery(this.bridge, {
                sessionId: seatSessionId,
                cwd,
                input: skillRes?.augmentedInput ?? atRes.augmentedInput,
                systemPrompt: seatSystemPrompt,
                binding: entry.resolved.binding,
                settings: entry.resolved.settings,
                ...(entry.resolved.provider ? { provider: entry.resolved.provider } : {}),
                ...(runtimeCtx && runtimeCtx.readonlyAllowedRoots.length > 0
                  ? { readonlyAllowedRoots: runtimeCtx.readonlyAllowedRoots }
                  : {}),
                reasoningEffort: entry.effectiveReasoningEffort,
                dangerGuard: this.resolveDangerGuard(),
                ...(domain.envPassthrough ? { extraEnvPassthrough: domain.envPassthrough } : {}),
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.onSeatEvent
                  ? {
                      onEvent: async (ev) => {
                        await options.onSeatEvent?.(entry.seat, ev);
                      },
                    }
                  : {}),
              },
              {
                ...(this.issueLog ? { issueLog: this.issueLog } : {}),
                domainSlug: domain.slug,
                ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
                agentRef: entry.resolved.agentRef,
              },
            );

            const response = await execSeat();

            allUsages.push(response.result.usage);
            seatWarnings.push(...response.warnings);

            const seatResult: CouncilSeatResult = {
              name: entry.seat.name,
              ...(entry.seat.focus ? { focus: entry.seat.focus } : {}),
              bindingLabel: entry.bindingLabel,
              agentRef: entry.resolved.agentRef,
              ...(entry.resolved.binding.model ? { model: entry.resolved.binding.model } : {}),
              status: 'completed',
              content: response.result.text,
              durationMs: Date.now() - seatStart,
              warnings: seatWarnings,
            };
            options.onSeatFinish?.(seatResult);
            return seatResult;
          } catch (err) {
            const seatDurationMs = Date.now() - seatStart;
            const seatErrMsg = err instanceof Error ? err.message : String(err);
            if (!options.signal?.aborted) {
              this.issueLog?.recordRuntimeError({
                level: 'error',
                source: 'chat',
                code: 'COUNCIL_SEAT_FAILED',
                error: err,
                message: `Council seat '${entry.seat.name}' (${entry.bindingLabel}) failed: ${seatErrMsg}`,
                domainSlug: domain.slug,
                sessionId: seatSessionId,
                ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
                agentRef: entry.resolved.agentRef,
                ...(entry.resolved.binding.model ? { model: entry.resolved.binding.model } : {}),
                metadata: {
                  delegationId,
                  preset: plan.preset,
                  seatName: entry.seat.name,
                  durationMs: seatDurationMs,
                },
              });
            }
            const seatResult: CouncilSeatResult = {
              name: entry.seat.name,
              ...(entry.seat.focus ? { focus: entry.seat.focus } : {}),
              bindingLabel: entry.bindingLabel,
              agentRef: entry.resolved.agentRef,
              ...(entry.resolved.binding.model ? { model: entry.resolved.binding.model } : {}),
              status: options.signal?.aborted ? 'cancelled' : 'failed',
              error: seatErrMsg,
              durationMs: seatDurationMs,
              warnings: [],
            };
            options.onSeatFinish?.(seatResult);
            return seatResult;
          } finally {
            if (entry.resolved.binding.harnessKind === 'acp') {
              try {
                await this.bridge.closeSession(seatSessionId);
              } catch {
                // Non-fatal cleanup
              }
            }
          }
        }),
      );

      const preFailedSeatResults: CouncilSeatResult[] = (plan.failedSeats ?? []).map((f) => {
        allWarnings.push(`Council seat [${f.seat.name}] skipped (${f.error})`);
        return {
          name: f.seat.name,
          ...(f.seat.focus ? { focus: f.seat.focus } : {}),
          bindingLabel: f.bindingLabel,
          agentRef:
            f.seat.binding.harnessKind === 'acp'
              ? `acp:${f.seat.binding.acpAgentId ?? 'unknown'}`
              : `${f.seat.binding.harnessKind}:${f.seat.binding.providerId ?? 'unknown'}`,
          ...(f.seat.binding.model ? { model: f.seat.binding.model } : {}),
          status: 'failed',
          error: f.error,
          durationMs: 0,
          warnings: [],
        };
      });

      const seatResults: CouncilSeatResult[] = [
        ...preFailedSeatResults,
        ...seatSettled.map((settled, idx): CouncilSeatResult => {
          if (settled.status === 'fulfilled') return settled.value;
          const entry = plan.seats[idx]!;
          return {
            name: entry.seat.name,
            ...(entry.seat.focus ? { focus: entry.seat.focus } : {}),
            bindingLabel: entry.bindingLabel,
            agentRef: entry.resolved.agentRef,
            ...(entry.resolved.binding.model ? { model: entry.resolved.binding.model } : {}),
            status: options.signal?.aborted ? 'cancelled' : 'failed',
            error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason),
            durationMs: 0,
            warnings: [],
          };
        }),
      ];

      for (const s of seatResults) {
        allWarnings.push(...s.warnings);
      }

      const succeeded = seatResults.filter((s) => s.status === 'completed' && s.content !== undefined);
      const failed = seatResults.filter((s) => s.status !== 'completed');

      if (options.signal?.aborted) {
        const abortErr = new Error('Council run cancelled.');
        const payload: CouncilRunPayload = {
          preset: plan.preset,
          masterLabel: plan.master.bindingLabel,
          masterAgentRef: plan.master.resolved.agentRef,
          ...(plan.master.resolved.binding.model ? { masterModel: plan.master.resolved.binding.model } : {}),
          masterStatus: 'failed',
          masterError: abortErr.message,
          seats: seatResults,
        };
        this.store.updateRoleDelegation(delegationId, {
          status: 'cancelled',
          councilPayload: payload,
          error: abortErr.message,
          durationMs: Date.now() - startedAt,
          finishedAt: new Date().toISOString(),
        });
        if (trackedRun) {
          this.store.finishRun(trackedRun.id, { status: 'cancelled', error: abortErr.message });
        }
        this.notifyStateChanged(options.onStateChanged);
        throw abortErr;
      }

      if (succeeded.length === 0) {
        const failureSummary = failed
          .map((f) => `[${f.name}] (${f.bindingLabel}): ${f.error ?? 'failed'}`)
          .join('; ');
        const errMsg = `All ${seatResults.length} council seats failed: ${failureSummary}`;
        const payload: CouncilRunPayload = {
          preset: plan.preset,
          masterLabel: plan.master.bindingLabel,
          masterAgentRef: plan.master.resolved.agentRef,
          ...(plan.master.resolved.binding.model ? { masterModel: plan.master.resolved.binding.model } : {}),
          masterStatus: 'failed',
          masterError: errMsg,
          seats: seatResults,
        };
        this.store.updateRoleDelegation(delegationId, {
          status: 'failed',
          councilPayload: payload,
          error: errMsg,
          durationMs: Date.now() - startedAt,
          finishedAt: new Date().toISOString(),
        });
        if (trackedRun) {
          this.store.finishRun(trackedRun.id, { status: 'failed', error: errMsg });
        }
        this.notifyStateChanged(options.onStateChanged);
        throw new Error(errMsg);
      }

      if (failed.length > 0) {
        allWarnings.push(
          `Council partial failure: ${failed.length}/${seatResults.length} seat(s) failed (${failed.map((f) => f.name).join(', ')}); synthesizing from ${succeeded.length} succeeded seat(s).`,
        );
      }
      if (seatResults.length === 1) {
        allWarnings.push(
          `Council preset '${plan.preset}' has only 1 enabled seat; add more seats with '$role council add' for stronger multi-model consensus.`,
        );
      }

      const synthesisPromptLines: string[] = [
        '# Multi-Model Council Synthesis Request',
        '',
        '## Original Question',
        atRes.augmentedInput,
        '',
        `## Councillor Responses (${succeeded.length}/${seatResults.length} succeeded)`,
      ];
      for (const s of succeeded) {
        synthesisPromptLines.push(
          '',
          `### Councillor [${s.name}] (${s.bindingLabel})${s.focus ? ` — Focus: ${s.focus}` : ''}`,
          s.content!.trim(),
        );
      }
      if (failed.length > 0) {
        synthesisPromptLines.push('', '## Unavailable / Failed Seats');
        for (const f of failed) {
          synthesisPromptLines.push(`- [${f.name}] (${f.bindingLabel}): ${f.error ?? f.status}`);
        }
      }
      synthesisPromptLines.push(
        '',
        'Synthesize the perspectives above into one crisp, decisive consensus answer.',
      );

      options.onMasterStart?.(plan.master.bindingLabel, succeeded.length, seatResults.length);

      const masterSessionId = `council_${delegationId}_master`;
      let finalContent: string;
      let masterThinking: string | undefined;
      let masterStatus: CouncilRunPayload['masterStatus'] = 'completed';
      let masterError: string | undefined;

      try {
        const masterOutputModePrompt = buildOutputModeSystemPrompt(
          options.outputMode ?? this.resolveDefaultOutputMode(),
          { context: 'council_master' },
        );
        const masterSystemPrompt = [
          domain.systemPrompt,
          plan.masterSystemPrompt,
          masterOutputModePrompt,
        ]
          .filter((s): s is string => Boolean(s && s.trim()))
          .join('\n\n');

        const execMaster = async () =>
          executeBridgeWithPermissionRecovery(this.bridge, {
            sessionId: masterSessionId,
            cwd,
            input: synthesisPromptLines.join('\n'),
            systemPrompt: masterSystemPrompt,
            binding: plan.master.resolved.binding,
            settings: plan.master.resolved.settings,
            ...(plan.master.resolved.provider ? { provider: plan.master.resolved.provider } : {}),
            reasoningEffort: plan.master.effectiveReasoningEffort,
            dangerGuard: this.resolveDangerGuard(),
            ...(domain.envPassthrough ? { extraEnvPassthrough: domain.envPassthrough } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.onMasterEvent ? { onEvent: options.onMasterEvent } : {}),
          },
          {
            ...(this.issueLog ? { issueLog: this.issueLog } : {}),
            domainSlug: domain.slug,
            ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
            agentRef: plan.master.resolved.agentRef,
          },
        );

        const masterRes = await execMaster();

        finalContent = masterRes.result.text;
        masterThinking = masterRes.result.thinking;
        allUsages.push(masterRes.result.usage);
        allWarnings.push(...masterRes.warnings);
      } catch (err) {
        if (options.signal?.aborted) {
          const abortMsg = err instanceof Error ? err.message : 'Council synthesis cancelled.';
          const payload: CouncilRunPayload = {
            preset: plan.preset,
            masterLabel: plan.master.bindingLabel,
            masterAgentRef: plan.master.resolved.agentRef,
            ...(plan.master.resolved.binding.model
              ? { masterModel: plan.master.resolved.binding.model }
              : {}),
            masterStatus: 'failed',
            masterError: abortMsg,
            seats: seatResults,
          };
          this.store.updateRoleDelegation(delegationId, {
            status: 'cancelled',
            councilPayload: payload,
            error: abortMsg,
            durationMs: Date.now() - startedAt,
            finishedAt: new Date().toISOString(),
          });
          if (trackedRun) {
            this.store.finishRun(trackedRun.id, { status: 'cancelled', error: abortMsg });
          }
          this.notifyStateChanged(options.onStateChanged);
          throw err;
        }
        masterStatus = 'fallback_raw';
        masterError = err instanceof Error ? err.message : String(err);
        this.issueLog?.recordRuntimeError({
          level: 'error',
          source: 'chat',
          code: 'COUNCIL_MASTER_FAILED',
          error: err,
          message: `Council master (${plan.master.bindingLabel}) failed: ${masterError}`,
          domainSlug: domain.slug,
          sessionId: masterSessionId,
          ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
          agentRef: plan.master.resolved.agentRef,
          ...(plan.master.resolved.binding.model ? { model: plan.master.resolved.binding.model } : {}),
          metadata: {
            delegationId,
            preset: plan.preset,
            durationMs: Date.now() - startedAt,
          },
        });
        allWarnings.push(
          `Council Master (${plan.master.bindingLabel}) failed: ${masterError}. Returned raw councillor outputs instead.`,
        );
        finalContent = formatCouncilFallbackOutput(seatResults, masterError);
      } finally {
        if (plan.master.resolved.binding.harnessKind === 'acp') {
          try {
            await this.bridge.closeSession(masterSessionId);
          } catch {
            // Non-fatal cleanup
          }
        }
      }

      const durationMs = Date.now() - startedAt;
      const totalUsage = sumHarnessUsages(allUsages);
      const payload: CouncilRunPayload = {
        preset: plan.preset,
        masterLabel: plan.master.bindingLabel,
        masterAgentRef: plan.master.resolved.agentRef,
        ...(plan.master.resolved.binding.model ? { masterModel: plan.master.resolved.binding.model } : {}),
        masterStatus,
        ...(masterError ? { masterError } : {}),
        seats: seatResults,
      };

      if (trackedRun) {
        this.store.finishRun(trackedRun.id, {
          status: 'completed',
          usage: { ...totalUsage, externalContext: true },
        });
      }

      if (options.persistToSessionId && this.store.getSession(options.persistToSessionId)) {
        this.store.appendMessage({
          sessionId: options.persistToSessionId,
          role: 'assistant',
          content: `[Council:${plan.preset} · ${succeeded.length}/${seatResults.length} seats -> ${plan.master.bindingLabel}]\n\n${finalContent}`,
          ...(masterThinking ? { thinking: masterThinking } : {}),
          usage: toExternalContextUsage(totalUsage),
        });
      }

      const delegation = this.store.updateRoleDelegation(delegationId, {
        status: 'completed',
        resultSummary: summarizeText(finalContent),
        resultContent: finalContent,
        councilPayload: payload,
        durationMs,
        finishedAt: new Date().toISOString(),
      });
      this.notifyStateChanged(options.onStateChanged);

      return {
        delegation,
        content: finalContent,
        ...(masterThinking ? { thinking: masterThinking } : {}),
        payload,
        usage: totalUsage,
        warnings: allWarnings,
        durationMs,
      };
    } catch (err) {
      const existing = this.store.getRoleDelegation(delegationId);
      if (existing && (existing.status === 'running' || existing.status === 'queued')) {
        const message = err instanceof Error ? err.message : String(err);
        const aborted = Boolean(options.signal?.aborted);
        this.store.updateRoleDelegation(delegationId, {
          status: aborted ? 'cancelled' : 'failed',
          error: message,
          durationMs: Date.now() - startedAt,
          finishedAt: new Date().toISOString(),
        });
        if (trackedRun) {
          this.store.finishRun(trackedRun.id, {
            status: aborted ? 'cancelled' : 'failed',
            error: message,
          });
        }
        this.notifyStateChanged(options.onStateChanged);
      }
      throw err;
    } finally {
      this.stopDelegationHeartbeat(delegationId);
    }
  }

  /**
   * Launches a specialist or council execution asynchronously in the background and
   * returns the initial tracking record immediately.
   */
  dispatchBackground(
    roleId: RoleId,
    prompt: string,
    options: Omit<RunSpecialistOptions, 'mode'> & {
      readonly preset?: string;
      readonly seatOverrides?: readonly CouncilSeat[];
      readonly masterOverride?: AgentBinding;
    } = {},
  ): RoleDelegationRecord {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      throw new Error(`Prompt for background @${roleId} cannot be empty.`);
    }

    const domain = this.domains.resolve(options.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options.cwd);

    // Pre-validate synchronously so misconfigured roles/seats fail immediately
    let initialBindingLabel: string;
    if (roleId === 'council') {
      const plan = this.roles.resolveCouncilPlan({
        domain,
        ...(options.preset ? { preset: options.preset } : {}),
        ...(options.seatOverrides ? { seatOverrides: options.seatOverrides } : {}),
        ...(options.masterOverride ? { masterOverride: options.masterOverride } : {}),
        ...(options.reasoningEffort ? { callerReasoningEffort: options.reasoningEffort } : {}),
      });
      initialBindingLabel = `council:${plan.preset} (${plan.seats.length} seats -> ${plan.master.bindingLabel})`;
    } else {
      const resolved = this.roles.resolveRoleExecution(roleId, {
        domain,
        callerPermissionMode: options.permissionMode ?? 'ask',
        ...(options.reasoningEffort ? { callerReasoningEffort: options.reasoningEffort } : {}),
        ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      });
      initialBindingLabel = formatBinding(resolved.binding);
    }

    const delegationId = `dlg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const initial = this.store.createRoleDelegation({
      id: delegationId,
      domainId: domain.id,
      ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
      ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
      roleId,
      mode: 'background',
      prompt: cleanPrompt,
      bindingLabel: initialBindingLabel,
      status: 'running',
      ownerPid: process.pid,
      ownerToken: this.instanceToken,
    });
    this.startDelegationHeartbeat(delegationId);
    this.notifyStateChanged(options.onStateChanged);

    const controller = new AbortController();
    const promise = (async () => {
      try {
        if (roleId === 'council') {
          await this.executeCouncil(
            cleanPrompt,
            {
              domainSlug: domain.slug,
              cwd,
              ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
              ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
              ...(options.preset ? { preset: options.preset } : {}),
              ...(options.seatOverrides ? { seatOverrides: options.seatOverrides } : {}),
              ...(options.masterOverride ? { masterOverride: options.masterOverride } : {}),
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
              ...(options.outputMode ? { outputMode: options.outputMode } : {}),
              ...(options.injectWorkspaceContext !== undefined
                ? { injectWorkspaceContext: options.injectWorkspaceContext }
                : {}),
              signal: controller.signal,
              ...(options.onStateChanged ? { onStateChanged: options.onStateChanged } : {}),
            },
            delegationId,
          );
        } else {
          await this.executeSpecialist(
            roleId,
            cleanPrompt,
            {
              ...options,
              domainSlug: domain.slug,
              cwd,
              mode: 'background',
              signal: controller.signal,
            },
            delegationId,
          );
        }
      } catch {
        // Error state already persisted on role_delegations by executeSpecialist / executeCouncil
      } finally {
        this.activeJobs.delete(delegationId);
        this.notifyStateChanged(options.onStateChanged);
      }
    })();

    this.activeJobs.set(delegationId, { id: delegationId, roleId, controller, promise });
    return initial;
  }

  getDelegation(id: string): RoleDelegationRecord | undefined {
    return this.store.getRoleDelegation(id);
  }

  listDelegations(filter?: {
    readonly domainSlug?: string;
    readonly workSessionId?: string;
    readonly roleId?: RoleId;
    readonly status?: RoleDelegationStatus;
    readonly limit?: number;
  }): RoleDelegationRecord[] {
    const domainId = filter?.domainSlug ? this.domains.resolve(filter.domainSlug).id : undefined;
    return this.store.listRoleDelegations({
      ...(domainId ? { domainId } : {}),
      ...(filter?.workSessionId ? { workSessionId: filter.workSessionId } : {}),
      ...(filter?.roleId ? { roleId: filter.roleId } : {}),
      ...(filter?.status ? { status: filter.status } : {}),
      ...(filter?.limit !== undefined ? { limit: filter.limit } : {}),
    });
  }

  getRunningDelegationCount(): number {
    return this.activeJobs.size;
  }

  async waitDelegations(
    ids?: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<RoleDelegationRecord[]> {
    const targetIds =
      ids && ids.length > 0 ? [...ids] : [...this.activeJobs.keys()];
    const pending = targetIds
      .map((id) => this.activeJobs.get(id)?.promise)
      .filter((p): p is Promise<void> => Boolean(p));

    if (pending.length > 0) {
      if (options?.signal) {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            if (options.signal!.aborted) {
              resolve();
              return;
            }
            options.signal!.addEventListener('abort', () => resolve(), { once: true });
          }),
        ]);
      } else {
        await Promise.allSettled(pending);
      }
    }

    return targetIds
      .map((id) => this.store.getRoleDelegation(id))
      .filter((r): r is RoleDelegationRecord => Boolean(r));
  }

  cancelDelegation(id: string): boolean {
    const job = this.activeJobs.get(id);
    if (!job) return false;
    job.controller.abort();
    return true;
  }

  cancelDelegationsForWorkSession(workSessionId: string): number {
    let count = 0;
    for (const [id, job] of this.activeJobs) {
      const record = this.store.getRoleDelegation(id);
      if (record?.workSessionId === workSessionId) {
        job.controller.abort();
        count += 1;
      }
    }
    return count;
  }

  async cancelAll(): Promise<void> {
    const jobs = [...this.activeJobs.values()];
    for (const job of jobs) {
      job.controller.abort();
    }
    if (jobs.length > 0) {
      await Promise.allSettled(jobs.map((j) => j.promise));
    }
    for (const id of [...this.activeHeartbeatTimers.keys()]) {
      this.stopDelegationHeartbeat(id);
    }
  }
}

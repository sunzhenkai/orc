import fs from 'node:fs';
import type { HarnessEvent } from 'harnix';
import {
  captureWorkspaceSnapshotSync,
  formatProofIncompleteToken,
} from '../adapters/git/workspace-snapshot.js';
import { reconcileAbsentActiveWorktreeSync } from './worktree-service.js';
import type {
  AgentExecutionPort,
  InteractivePermissionPrompt,
} from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { parseAndValidatePlan } from '../domain/plan-parser.js';
import {
  computeWorkSessionTotalDurationMs,
  type WorkSessionDurationSummary,
} from '../domain/session-duration.js';
import {
  evaluateSessionVerificationGate,
  isVerificationWorkflowStep,
  VerificationGateError,
  type VerificationGateEvaluation,
  type VerificationGateTaskOutcomeHint,
  type VerificationGateTargetKind,
} from '../domain/verification-gate.js';
import {
  buildInitialWorkflowSteps,
  canTransitionWorkSession,
  DEFAULT_UI_PREFERENCES,
  DEFAULT_WORK_SESSION_POLICY,
  evaluateWorkSessionTransition,
  extractSuggestedSessionTitle,
  formatWorkSessionPolicyCompact,
  getActiveWorkflowStep,
  getAllowedNextWorkSessionStatuses,
  getRoleBindingIdentity,
  getWorkSessionLaunchPreset,
  inferDefaultComplexityForPreset,
  isAbortError,
  mergeWorkflowStepsForPolicyChange,
  normalizePermissionMode,
  normalizeSessionStyle,
  resolvePresetLaunchConfig,
  resolveWorkSessionPolicy,
  resolveWorkSessionQueryFromList,
  searchWorkSessionCandidates,
  type AgentBinding,
  type PermissionMode,
  type ReasoningEffort,
  type ReviewFindingRecord,
  type RoleFailoverReason,
  type RoleFailoverTransition,
  type RoleSessionFailoverState,
  type SessionArchiveFilter,
  type SessionPlan,
  type SessionStyle,
  type SingleBindingRoleId,
  type TaskComplexity,
  type TokenUsageStats,
  type UiPreferences,
  type WorkflowStep,
  type WorkflowStepStatus,
  type WorkSession,
  type WorkSessionPolicy,
  type WorkSessionPolicyPatch,
  type WorkSessionPreset,
  type WorkSessionQueryResolution,
  type WorkSessionSearchMatch,
  type WorkSessionStatus,
  type WorkSessionTokenUsageSummary,
  type WorkSessionTransitionActor,
  type WorkSessionTransitionContext,
  type WorkSessionTransitionRecord,
} from '../domain/types.js';
import type { ChatService } from './chat-service.js';
import type { DecisionService } from './decision-service.js';
import { getOrcRuntimeVersion } from './orc-version.js';
import type { DomainService } from './domain-service.js';
import type { PromptService } from './prompt-service.js';

const UI_PREFERENCES_KEY = 'ui_preferences';

const PLAN_SYSTEM_PROMPT_BASE = `You are the Lead Solution Architect inside orc (a multi-agent orchestration workbench).
Your job is to analyze a concrete engineering or workflow problem and produce an actionable, structured Markdown plan.`;

const PLAN_SYSTEM_PROMPT_CONTRACT_TAIL = `STRICT OUTPUT REQUIREMENT:
Your Markdown plan MUST contain these exact 4 level-2 headings, each with substantive, concrete content:
## 问题分析
(Root cause, context, constraints, and key assumptions)

## 实施步骤
(Numbered, concrete, actionable steps that can be tracked or split into tasks)

## 风险与应对
(Key technical or execution risks with concrete mitigations and rollback approach)

## 验收标准
(Concrete, checkable criteria and commands/outputs to verify completion)

Do not skip any of the 4 sections. Keep the plan crisp, concrete, and ready for execution.`;

const PLAN_SYSTEM_PROMPT = `${PLAN_SYSTEM_PROMPT_BASE}\n\n${PLAN_SYSTEM_PROMPT_CONTRACT_TAIL}`;

export interface CreateWorkSessionOptions {
  readonly domainSlug?: string;
  readonly title?: string;
  /**
   * Controls async intent-driven title generation after creation:
   * - `true`: generate title asynchronously via DecisionService (`session_title`)
   * - `false`: keep initial title as-is
   * - `undefined` (default): auto-generate when `title` was omitted/blank, skip when explicit `title` was given
   */
  readonly autoTitle?: boolean;
  readonly goal: string;
  readonly cwd?: string;
  readonly useWorktree?: boolean;
  readonly preset?: WorkSessionPreset;
  readonly complexity?: TaskComplexity;
  readonly style?: SessionStyle;
  readonly policy?: WorkSessionPolicyPatch;
  readonly permissionMode?: PermissionMode;
  readonly autoCreated?: boolean;
  readonly routeReason?: string;
  readonly originSessionId?: string;
  readonly binding?: AgentBinding;
}

export type WorkSessionServiceEvent = {
  readonly kind: 'title_updated';
  readonly session: WorkSession;
  readonly previousTitle: string;
  readonly source: 'auto' | 'manual';
};

export { VerificationGateError, type VerificationGateEvaluation };

export interface VerificationEvidenceProvider {
  readonly getTaskOutcomeHint?: (taskId: string) => VerificationGateTaskOutcomeHint | undefined;
  readonly resolveGitHeadSha?: (cwd: string) => string | undefined;
}

export interface TransitionWorkSessionOptions {
  readonly reason?: string;
  readonly actor?: WorkSessionTransitionActor;
  readonly verificationSummary?: string;
  /** Phase 5 Q2: TOCTOU guard — rejects completion if task/code state changed since pre-check. */
  readonly expectedSnapshotFingerprint?: string;
  /**
   * Phase 5 Q2: explicit user termination of incomplete work (requires `actor: 'user'`).
   * Preserves honest `[unverified_incomplete_closure]` record rather than claiming verified pass.
   */
  readonly allowIncompleteClosure?: boolean;
}

export interface UpdateWorkSessionPolicyOptions {
  readonly reason?: string;
  readonly actor?: WorkSessionTransitionActor;
}

export interface CompleteWorkSessionOptions {
  readonly verificationSummary?: string;
  readonly reason?: string;
  readonly actor?: WorkSessionTransitionActor;
  readonly expectedSnapshotFingerprint?: string;
  readonly allowIncompleteClosure?: boolean;
}

export interface WaiveReviewFindingsOptions {
  readonly findingIds: readonly string[];
  readonly reason: string;
  readonly actor?: WorkSessionTransitionActor;
}

export interface WaiveReviewFindingsResult {
  readonly session: WorkSession;
  readonly waived: readonly ReviewFindingRecord[];
  readonly alreadyTerminal: readonly ReviewFindingRecord[];
  readonly evidenceRef: string;
}

export interface GenerateSessionPlanOptions {
  readonly overrideBinding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

/**
 * Layer 2 (`WorkSession`) domain service: lifecycle CRUD, `S-n` numbering & fuzzy lookup
 * (compatible with legacy `P-1..P-34`), 7-state transition validation, 4-section plans,
 * archiving, and Main-to-WorkSession promotion.
 */
export class WorkSessionService {
  private readonly listeners = new Set<(event: WorkSessionServiceEvent) => void>();
  private readonly titleControllers = new Map<string, AbortController>();
  private readonly titlePromises = new Map<string, Promise<void>>();
  private verificationEvidenceProvider: VerificationEvidenceProvider | undefined;
  private closed = false;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly chat: ChatService,
    _bridge?: AgentExecutionPort,
    private readonly decisions?: DecisionService,
    private readonly prompts?: PromptService,
  ) {}

  attachVerificationEvidenceProvider(provider: VerificationEvidenceProvider): void {
    this.verificationEvidenceProvider = provider;
  }

  private captureEffectiveWorkspaceSnapshot(ws: WorkSession): {
    readonly gitHeadSha?: string;
    readonly currentWorkspaceSnapshot?: string;
    readonly currentWorkspaceContentDigest?: string;
  } {
    // Reconcile stale 'active' worktree when its path is already absent on disk before evaluating snapshot.
    if (
      ws.worktree?.status === 'active' &&
      ws.worktree.worktreePath &&
      !fs.existsSync(ws.worktree.worktreePath)
    ) {
      ws = reconcileAbsentActiveWorktreeSync(this.store, ws).session;
    }
    // Once a session's dedicated worktree has been cleanly merged and removed (`status === 'cleaned'`),
    // do NOT fall back to scanning the shared main repository (`ws.cwd`): concurrent sessions advance
    // and modify the main repo independently, which would falsely invalidate this session's verified evidence.
    if (ws.worktree?.status === 'cleaned') {
      return {};
    }
    const primaryCwd =
      ws.worktree?.status === 'active' ? ws.worktree.worktreePath : ws.cwd;
    if (!primaryCwd?.trim()) return {};
    if (this.verificationEvidenceProvider?.resolveGitHeadSha) {
      const provided = this.verificationEvidenceProvider.resolveGitHeadSha(primaryCwd);
      return provided ? { gitHeadSha: provided } : {};
    }
    let effectiveCwd = primaryCwd;
    if (!fs.existsSync(effectiveCwd)) {
      const repoRoot = ws.worktree?.repoRoot?.trim();
      const fallbackCwd = ws.cwd?.trim();
      if (repoRoot && repoRoot !== effectiveCwd && fs.existsSync(repoRoot)) {
        effectiveCwd = repoRoot;
      } else if (fallbackCwd && fallbackCwd !== effectiveCwd && fs.existsSync(fallbackCwd)) {
        effectiveCwd = fallbackCwd;
      } else {
        // Worktree directory has already been cleaned up; do not emit a synthetic proof_incomplete blocker.
        return {};
      }
    }
    const snap = captureWorkspaceSnapshotSync({ cwd: effectiveCwd });
    if (!snap.ok) {
      // Never fall back to bare HEAD when snapshot proof is incomplete!
      return { gitHeadSha: formatProofIncompleteToken(snap.reasonCode, snap.reason) };
    }
    return {
      ...(snap.isGitRepo ? { gitHeadSha: snap.versionToken } : {}),
      currentWorkspaceSnapshot: snap.snapshotDigest,
      currentWorkspaceContentDigest: snap.contentDigest,
    };
  }

  evaluateVerificationGate(
    sessionRef: string,
    options: {
      readonly targetKind: VerificationGateTargetKind;
      readonly targetStep?: WorkflowStep;
      readonly targetStatus?: WorkflowStepStatus;
      readonly summary?: string;
      readonly evidence?: string;
      readonly expectedSnapshotFingerprint?: string;
    },
  ): VerificationGateEvaluation {
    const ws = this.getWorkSession(sessionRef);
    const tasks = this.store.listSessionTasks('work_session', ws.id);
    const seenWorkerSessionIds = new Set<string>();
    const activeWorkerRuns = [];
    const taskOutcomes = new Map<string, VerificationGateTaskOutcomeHint>();

    for (const task of tasks) {
      if (task.workerSessionId && !seenWorkerSessionIds.has(task.workerSessionId)) {
        seenWorkerSessionIds.add(task.workerSessionId);
        const recentRuns = this.store.listRunsBySession(task.workerSessionId, 5);
        for (const run of recentRuns) {
          if (run.status === 'running') {
            activeWorkerRuns.push(run);
          }
        }
      }
      const providerHint = this.verificationEvidenceProvider?.getTaskOutcomeHint?.(task.id);
      if (providerHint) {
        taskOutcomes.set(task.id, providerHint);
      } else {
        // P2 (v22): Prefer durable SQLite task_acceptance_results & review_findings over transcript slicing!
        const persistedResults = this.store.listTaskAcceptanceResults({ taskId: task.id });
        const persistedFindings = this.store.listReviewFindings(ws.id, { sourceTaskId: task.id });
        const latestReviewRes = persistedResults.find((r) => r.resultKind === 'review_verdict');
        const latestOutcomeRes = persistedResults.find((r) => r.resultKind === 'worker_outcome');
        if (latestReviewRes || latestOutcomeRes || persistedFindings.length > 0) {
          const verdict = latestReviewRes?.verdict ?? latestOutcomeRes?.verdict;
          const details = (latestReviewRes?.details ?? latestOutcomeRes?.details ?? {}) as Record<
            string,
            unknown
          >;
          const blockingFromFindings = persistedFindings
            .filter(
              (f) =>
                (f.severity === 'P0' || f.severity === 'P1') &&
                f.status !== 'verified' &&
                f.status !== 'waived',
            )
            .map((f) => f.summary);
          const blockingFromDetails = Array.isArray(details['blockingFindings'])
            ? (details['blockingFindings'] as unknown[]).filter(
                (x): x is string => typeof x === 'string' && x.trim().length > 0,
              )
            : [];
          const blockingFindings =
            blockingFromFindings.length > 0 ? blockingFromFindings : blockingFromDetails;
          const errorCategory = latestOutcomeRes?.errorKind;
          taskOutcomes.set(task.id, {
            ...(verdict ? { reviewVerdict: verdict } : {}),
            ...(blockingFindings.length > 0 ? { blockingFindings } : {}),
            ...(errorCategory ? { errorCategory } : {}),
          });
        }
      }
    }

    const wsSnap = this.captureEffectiveWorkspaceSnapshot(ws);
    const reviewFindings = this.store.listReviewFindings(ws.id);
    const taskAcceptanceResults = this.store.listTaskAcceptanceResults({ workSessionId: ws.id });
    return evaluateSessionVerificationGate({
      session: ws,
      targetKind: options.targetKind,
      ...(options.targetStep ? { targetStep: options.targetStep } : {}),
      ...(options.targetStatus ? { targetStatus: options.targetStatus } : {}),
      tasks,
      activeWorkerRuns,
      taskOutcomes,
      reviewFindings,
      taskAcceptanceResults,
      ...(wsSnap.currentWorkspaceSnapshot
        ? { currentWorkspaceSnapshot: wsSnap.currentWorkspaceSnapshot }
        : {}),
      ...(wsSnap.currentWorkspaceContentDigest
        ? { currentWorkspaceContentDigest: wsSnap.currentWorkspaceContentDigest }
        : {}),
      ...(options.summary !== undefined ? { summary: options.summary } : {}),
      ...(options.evidence !== undefined ? { evidence: options.evidence } : {}),
      ...(wsSnap.gitHeadSha ? { gitHeadSha: wsSnap.gitHeadSha } : {}),
      ...(options.expectedSnapshotFingerprint
        ? { expectedSnapshotFingerprint: options.expectedSnapshotFingerprint }
        : {}),
    });
  }

  subscribe(listener: (event: WorkSessionServiceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: WorkSessionServiceEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private abortPendingTitle(workSessionId: string): void {
    const controller = this.titleControllers.get(workSessionId);
    if (!controller) return;
    this.titleControllers.delete(workSessionId);
    controller.abort(new Error('WorkSession title generation superseded'));
  }

  async waitForPendingTitles(): Promise<void> {
    if (this.titlePromises.size === 0) return;
    await Promise.allSettled([...this.titlePromises.values()]);
  }

  close(): void {
    this.closed = true;
    for (const controller of this.titleControllers.values()) {
      controller.abort(new Error('WorkSessionService closed'));
    }
    this.titleControllers.clear();
    this.titlePromises.clear();
  }

  private scheduleAsyncTitleGeneration(
    session: WorkSession,
    sessionBinding?: AgentBinding,
  ): void {
    if (this.closed || !this.decisions) return;
    const goal = session.goal.trim();
    if (!goal) return;

    const initialTitle = session.title;
    const controller = new AbortController();
    this.abortPendingTitle(session.id);
    this.titleControllers.set(session.id, controller);

    const task = (async () => {
      try {
        const outcome = await this.decisions!.decideSessionTitle(
          {
            goal,
            ...(session.policy.preset ? { preset: session.policy.preset } : {}),
            cwd: session.cwd,
            fallbackTitle: initialTitle,
          },
          {
            domainId: session.domainId,
            workSessionId: session.id,
            sessionId: session.transcriptSessionId,
            cwd: session.cwd,
            ...(sessionBinding ? { sessionBinding } : {}),
            signal: controller.signal,
          },
        );
        if (this.closed || controller.signal.aborted) return;
        if (outcome.source !== 'decision_llm' && outcome.source !== 'inherited_agent') return;

        const nextTitle = outcome.result.title.trim();
        if (!nextTitle || nextTitle === initialTitle) return;

        const latest = this.store.getWorkSessionById(session.id);
        if (!latest || latest.title !== initialTitle) return;

        this.applyWorkSessionTitleUpdate(latest, nextTitle, 'auto');
      } catch {
        // Silent fallback: preserve initial rule-based title on timeout/error/shutdown
      } finally {
        if (this.titleControllers.get(session.id) === controller) {
          this.titleControllers.delete(session.id);
        }
      }
    })();

    this.titlePromises.set(session.id, task);
    void task.finally(() => {
      if (this.titlePromises.get(session.id) === task) {
        this.titlePromises.delete(session.id);
      }
    });
  }

  private applyWorkSessionTitleUpdate(
    ws: WorkSession,
    cleanTitle: string,
    source: 'auto' | 'manual',
  ): WorkSession {
    const previousTitle = ws.title;
    const updated = this.store.updateWorkSession(ws.id, { title: cleanTitle });
    if (this.store.getSession(ws.transcriptSessionId)) {
      this.store.updateSession(ws.transcriptSessionId, {
        title: `[${updated.code}] ${cleanTitle}`,
      });
    }
    if (updated.title !== previousTitle) {
      this.emit({
        kind: 'title_updated',
        session: updated,
        previousTitle,
        source,
      });
    }
    return updated;
  }

  private resolveDefaultPermissionMode(domainId?: string): PermissionMode {
    const domain = domainId ? this.domains.getById(domainId) : undefined;
    if (domain) {
      return this.domains.resolveEffectivePolicy(domain).safety.permissionMode;
    }
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return normalizePermissionMode(raw?.permissionMode) ?? DEFAULT_UI_PREFERENCES.permissionMode;
  }

  private resolveDefaultSessionStyle(domainId?: string): SessionStyle {
    const domain = domainId ? this.domains.getById(domainId) : undefined;
    if (domain?.policy?.session?.defaultSessionStyle) {
      return (
        normalizeSessionStyle(domain.policy.session.defaultSessionStyle) ??
        DEFAULT_UI_PREFERENCES.defaultSessionStyle
      );
    }
    const raw = this.store.getSetting<Partial<UiPreferences>>(UI_PREFERENCES_KEY);
    return normalizeSessionStyle(raw?.defaultSessionStyle) ?? DEFAULT_UI_PREFERENCES.defaultSessionStyle;
  }

  resolvePermissionMode(sessionRef: string, override?: PermissionMode): PermissionMode {
    if (override) return override;
    const ws = this.getWorkSession(sessionRef);
    return ws.permissionMode ?? this.resolveDefaultPermissionMode(ws.domainId);
  }

  setPermissionMode(sessionRef: string, permissionMode: PermissionMode): WorkSession {
    const ws = this.getWorkSession(sessionRef);
    if (ws.permissionMode === permissionMode) return ws;
    return this.store.updateWorkSession(ws.id, { permissionMode });
  }

  getRoleFailoverState(
    sessionRef: string,
    roleId: SingleBindingRoleId,
  ): RoleSessionFailoverState | undefined {
    const ws = this.getWorkSession(sessionRef);
    return ws.roleFailoverState?.[roleId];
  }

  getRoleFailoverStates(
    sessionRef: string,
  ): Readonly<Partial<Record<SingleBindingRoleId, RoleSessionFailoverState>>> {
    const ws = this.getWorkSession(sessionRef);
    return ws.roleFailoverState ?? {};
  }

  setRoleFailoverState(
    sessionRef: string,
    roleId: SingleBindingRoleId,
    state: RoleSessionFailoverState | null,
  ): WorkSession {
    return this.store.runInTransaction(() => {
      const ws = this.getWorkSession(sessionRef);
      const next: Partial<Record<SingleBindingRoleId, RoleSessionFailoverState>> = {
        ...(ws.roleFailoverState ?? {}),
      };
      if (state === null) {
        delete next[roleId];
      } else {
        next[roleId] = state;
      }
      return this.store.updateWorkSession(ws.id, {
        roleFailoverState: Object.keys(next).length > 0 ? next : null,
      });
    });
  }

  clearRoleFailoverState(
    sessionRef: string,
    roleId?: SingleBindingRoleId,
  ): WorkSession {
    if (roleId) {
      return this.setRoleFailoverState(sessionRef, roleId, null);
    }
    const ws = this.getWorkSession(sessionRef);
    if (!ws.roleFailoverState || Object.keys(ws.roleFailoverState).length === 0) {
      return ws;
    }
    return this.store.updateWorkSession(ws.id, { roleFailoverState: null });
  }

  advanceRoleFailoverState(
    sessionRef: string,
    roleId: SingleBindingRoleId,
    currentIdx: number,
    candidates: readonly AgentBinding[],
    reason: RoleFailoverReason,
    errorMessage: string,
    options?: {
      readonly taskKey?: string;
      readonly attemptsConsumed?: number;
      readonly getIdentity?: (binding: AgentBinding) => string;
    },
  ): {
    readonly state: RoleSessionFailoverState;
    readonly switchedNow: boolean;
    readonly fromBinding: AgentBinding;
    readonly toBinding: AgentBinding;
  } {
    const getIdentity = options?.getIdentity ?? getRoleBindingIdentity;
    const stripPerm = (b: AgentBinding): AgentBinding => {
      const { permissionMode: _ignored, ...rest } = b;
      return rest;
    };
    return this.store.runInTransaction(() => {
      const ws = this.getWorkSession(sessionRef);
      const existing = ws.roleFailoverState?.[roleId];
      if (existing) {
        const existingIdentity = getIdentity(existing.activeBinding);
        const existingIdx = candidates.findIndex((c) => getIdentity(c) === existingIdentity);
        if (existingIdx > currentIdx && existingIdx < candidates.length) {
          return {
            state: existing,
            switchedNow: false,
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
        const key = getIdentity(b);
        if (seen.has(key)) return;
        seen.add(key);
        attempted.push(stripPerm(b));
      };
      for (const prev of existing?.attemptedBindings ?? []) {
        pushUnique(prev);
      }
      pushUnique(fromBinding);
      pushUnique(toBinding);

      const transition: RoleFailoverTransition = {
        fromIndex: currentIdx,
        toIndex: nextIndex,
        fromBinding,
        toBinding,
        reason,
        error: errorMessage,
        ...(options?.taskKey ? { taskKey: options.taskKey } : {}),
        ...(options?.attemptsConsumed !== undefined
          ? { attemptsConsumed: options.attemptsConsumed }
          : {}),
        switchedAt: now,
      };
      const nextState: RoleSessionFailoverState = {
        activeCandidateIndex: nextIndex,
        activeBinding: toBinding,
        attemptedBindings: attempted,
        transitions: [...(existing?.transitions ?? []), transition],
        updatedAt: now,
      };
      this.setRoleFailoverState(ws.id, roleId, nextState);
      return {
        state: nextState,
        switchedNow: true,
        fromBinding,
        toBinding,
      };
    });
  }

  createWorkSession(options: CreateWorkSessionOptions): WorkSession {
    const domain = this.domains.resolve(options.domainSlug);
    const effectiveDomainPolicy = this.domains.resolveEffectivePolicy(domain);
    const cwd = this.domains.resolveCwd(domain, options.cwd);
    const defaultStyle = options.style ?? this.resolveDefaultSessionStyle(domain.id);

    const mergedPolicyPatch: WorkSessionPolicyPatch | undefined =
      options.complexity !== undefined || options.policy
        ? {
            ...(options.policy ?? {}),
            ...(options.complexity !== undefined ? { complexity: options.complexity } : {}),
          }
        : undefined;

    const presetResolved = options.preset
      ? resolvePresetLaunchConfig(options.preset, {
          style: defaultStyle,
          ...(mergedPolicyPatch ? { policy: mergedPolicyPatch } : {}),
          ...(options.routeReason ? { routeReason: options.routeReason } : {}),
        })
      : undefined;

    const rawPolicy: WorkSessionPolicy = presetResolved
      ? resolveWorkSessionPolicy({ style: defaultStyle }, presetResolved.policy)
      : resolveWorkSessionPolicy(
          { ...DEFAULT_WORK_SESSION_POLICY, style: defaultStyle },
          mergedPolicyPatch,
        );

    // Strip redundant complexity that exactly matches the preset default so compact policy stays clean
    const inferredDefault = inferDefaultComplexityForPreset(rawPolicy.preset);
    const cleanedPolicy: WorkSessionPolicy =
      rawPolicy.complexity && rawPolicy.preset && rawPolicy.complexity === inferredDefault
        ? resolveWorkSessionPolicy(rawPolicy, { complexity: null })
        : rawPolicy;

    const domainDisablesWorktree =
      options.useWorktree === undefined && domain.policy?.safety?.useWorktree === false;
    const finalPolicy: WorkSessionPolicy =
      options.useWorktree === false || domainDisablesWorktree
        ? { ...cleanedPolicy, noWorktree: true }
        : options.useWorktree === true && cleanedPolicy.noWorktree
          ? resolveWorkSessionPolicy(cleanedPolicy, { noWorktree: false })
          : cleanedPolicy;

    const initialSteps = buildInitialWorkflowSteps(finalPolicy);

    const explicitTitle = options.title?.replace(/\s+/gu, ' ').trim();
    const title = explicitTitle || extractSuggestedSessionTitle(options.goal);
    const shouldAutoTitle =
      options.autoTitle !== undefined ? options.autoTitle : !explicitTitle;
    const routeReason = presetResolved?.routeReason ?? options.routeReason;
    const permissionMode =
      options.permissionMode ??
      options.binding?.permissionMode ??
      effectiveDomainPolicy.safety.permissionMode;

    const created = this.store.createWorkSession({
      domainId: domain.id,
      title,
      goal: options.goal.trim(),
      cwd,
      status: 'active',
      policy: finalPolicy,
      ...(initialSteps ? { workflowSteps: initialSteps } : {}),
      permissionMode,
      ...(options.autoCreated !== undefined ? { autoCreated: options.autoCreated } : {}),
      ...(routeReason ? { routeReason } : {}),
      ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
      ...(options.binding ? { binding: options.binding } : {}),
    });

    if (shouldAutoTitle) {
      this.scheduleAsyncTitleGeneration(created, options.binding);
    }

    return created;
  }

  promoteMainToWorkSession(
    mainSessionId: string,
    options?: {
      readonly title?: string;
      readonly goal?: string;
      readonly cwd?: string;
      readonly preset?: WorkSessionPreset;
      readonly style?: SessionStyle;
      readonly policy?: WorkSessionPolicyPatch;
      readonly permissionMode?: PermissionMode;
      readonly routeReason?: string;
      readonly binding?: AgentBinding;
      readonly useWorktree?: boolean;
    },
  ): WorkSession {
    const session = this.chat.getSession(mainSessionId);
    const domain = this.store.getDomainById(session.domainId);
    if (!domain) throw new Error(`Domain '${session.domainId}' not found`);

    const transcript = this.chat.buildPromotionGoalSummary(session.id);
    const goal = options?.goal?.trim() || transcript || session.title;
    const explicitTitle = options?.title?.trim();

    return this.createWorkSession({
      domainSlug: domain.slug,
      ...(explicitTitle ? { title: explicitTitle } : {}),
      goal,
      cwd: options?.cwd ?? session.cwd,
      ...(options?.preset ? { preset: options.preset } : {}),
      ...(options?.style ? { style: options.style } : {}),
      ...(options?.policy ? { policy: options.policy } : {}),
      ...(options?.permissionMode
        ? { permissionMode: options.permissionMode }
        : session.binding?.permissionMode
          ? { permissionMode: session.binding.permissionMode }
          : {}),
      ...(options?.routeReason ? { routeReason: options.routeReason } : {}),
      originSessionId: session.id,
      ...(options?.binding
        ? { binding: options.binding }
        : session.binding
          ? { binding: session.binding }
          : {}),
      ...(options?.useWorktree !== undefined ? { useWorktree: options.useWorktree } : {}),
    });
  }

  buildTransitionContext(
    workSessionId: string,
    extra?: Partial<WorkSessionTransitionContext>,
  ): WorkSessionTransitionContext {
    const plan = this.store.getSessionPlan(workSessionId);
    return {
      hasApprovedPlan: plan?.status === 'approved',
      hasPendingDraftPlan: plan?.status === 'draft',
      ...(extra ?? {}),
    };
  }

  getAllowedNextStatuses(sessionRef: string): readonly WorkSessionStatus[] {
    const ws = this.getWorkSession(sessionRef);
    return getAllowedNextWorkSessionStatuses(ws, this.buildTransitionContext(ws.id));
  }

  listTransitions(sessionRef: string, limit = 50): WorkSessionTransitionRecord[] {
    const ws = this.getWorkSession(sessionRef);
    return this.store.listWorkSessionTransitions(ws.id, limit);
  }

  transitionWorkSession(
    sessionRef: string,
    toStatus: WorkSessionStatus,
    options: TransitionWorkSessionOptions = {},
  ): { readonly session: WorkSession; readonly transitions: readonly WorkSessionTransitionRecord[] } {
    return this.store.runInTransaction(() => {
      const ws = this.getWorkSession(sessionRef);
      const rawVerificationSummary = options.verificationSummary?.trim();
      const actor = options.actor ?? 'system';
      let verificationSummary = rawVerificationSummary;
      let effectiveReason = options.reason;

      if (toStatus === 'done') {
        const gate = this.evaluateVerificationGate(ws.id, {
          targetKind: 'session_complete',
          ...(rawVerificationSummary ? { summary: rawVerificationSummary } : {}),
          ...(options.expectedSnapshotFingerprint
            ? { expectedSnapshotFingerprint: options.expectedSnapshotFingerprint }
            : {}),
        });
        if (!gate.allowed) {
          const explicitUserEarlyClosure =
            options.allowIncompleteClosure === true && actor === 'user';
          if (!explicitUserEarlyClosure) {
            throw new VerificationGateError(gate);
          }
          const closureNote = `[unverified_incomplete_closure] Closed explicitly by user with unresolved blocker(s): ${gate.blockingKeys.join(', ')}.`;
          verificationSummary = verificationSummary
            ? `${verificationSummary}\n${closureNote}`
            : closureNote;
          effectiveReason = effectiveReason
            ? `${effectiveReason} (${closureNote})`
            : closureNote;
        }
      }

      const effectiveSummary = verificationSummary || ws.verificationSummary;
      const ctx = this.buildTransitionContext(ws.id, {
        ...(effectiveSummary ? { verificationSummary: effectiveSummary } : {}),
        actor,
      });

      const evalRes = evaluateWorkSessionTransition(ws, toStatus, ctx);
      if (!evalRes.allowed) {
        throw new Error(
          `Cannot transition work session '${ws.code}' from '${ws.status}' to '${toStatus}': ${evalRes.reason}`,
        );
      }

      const runtimeVersion = getOrcRuntimeVersion();
      const hasRuntimeVersion =
        runtimeVersion.version !== undefined || runtimeVersion.commit !== undefined;
      const runtimeVersionChanged =
        hasRuntimeVersion &&
        (runtimeVersion.version !== ws.lastOrcVersion ||
          runtimeVersion.commit !== ws.lastOrcCommit);
      const lastVersionPatch = runtimeVersionChanged
        ? {
            lastOrcVersion: runtimeVersion.version ?? null,
            lastOrcCommit: runtimeVersion.commit ?? null,
          }
        : {};

      if (ws.status === toStatus) {
        const nextVerificationSummary =
          verificationSummary && verificationSummary !== ws.verificationSummary
            ? verificationSummary
            : undefined;
        const updated =
          nextVerificationSummary !== undefined || runtimeVersionChanged
            ? this.store.updateWorkSession(ws.id, {
                ...(nextVerificationSummary !== undefined
                  ? { verificationSummary: nextVerificationSummary }
                  : {}),
                ...lastVersionPatch,
              })
            : ws;
        if (toStatus === 'done' || toStatus === 'cancelled') {
          this.store.supersedeDraftSessionPlans(ws.id);
        }
        return { session: updated, transitions: [] };
      }

      const shouldClearStaleVerification =
        ws.status === 'done' && toStatus === 'active' && !verificationSummary;
      const updated = this.store.updateWorkSession(ws.id, {
        status: toStatus,
        ...(verificationSummary
          ? { verificationSummary }
          : shouldClearStaleVerification
            ? { verificationSummary: null }
            : {}),
        ...lastVersionPatch,
      });
      if (toStatus === 'done' || toStatus === 'cancelled') {
        this.store.supersedeDraftSessionPlans(ws.id);
      }
      const rec = this.store.recordWorkSessionTransition({
        workSessionId: ws.id,
        fromStatus: ws.status,
        toStatus,
        ...(effectiveReason ? { reason: effectiveReason } : {}),
        actor,
      });
      return { session: updated, transitions: [rec] };
    });
  }

  updateWorkSessionPolicy(
    sessionRef: string,
    patch: WorkSessionPolicyPatch,
    options: UpdateWorkSessionPolicyOptions = {},
  ): WorkSession {
    const ws = this.getWorkSession(sessionRef);
    const presetSpec = patch.preset ? getWorkSessionLaunchPreset(patch.preset) : undefined;
    const basePolicy = presetSpec ? { ...ws.policy, ...presetSpec.policy } : ws.policy;
    const nextPolicy = resolveWorkSessionPolicy(basePolicy, patch);

    const shouldSyncSteps =
      patch.preset !== undefined || patch.complexity !== undefined;
    const nextWorkflowSteps = shouldSyncSteps
      ? mergeWorkflowStepsForPolicyChange(ws.workflowSteps, nextPolicy)
      : undefined;

    const updated = this.store.updateWorkSession(ws.id, {
      policy: nextPolicy,
      ...(shouldSyncSteps ? { workflowSteps: nextWorkflowSteps ?? null } : {}),
      ...(options.reason?.trim() ? { routeReason: options.reason.trim() } : {}),
    });

    this.store.recordWorkSessionTransition({
      workSessionId: ws.id,
      fromStatus: ws.status,
      toStatus: updated.status,
      reason:
        options.reason?.trim() ||
        `Policy updated: ${formatWorkSessionPolicyCompact(nextPolicy)}`,
      actor: options.actor ?? 'system',
    });

    return updated;
  }

  advanceWorkflowStep(
    sessionRef: string,
    input: {
      readonly stepId?: string;
      readonly status?: WorkflowStepStatus;
      readonly summary?: string;
      readonly evidence?: string;
      readonly actor?: WorkSessionTransitionActor;
      readonly expectedSnapshotFingerprint?: string;
    } = {},
  ): {
    readonly session: WorkSession;
    readonly updatedStep: WorkflowStep;
    readonly nextStep?: WorkflowStep;
  } {
    return this.store.runInTransaction(() => {
      const ws = this.getWorkSession(sessionRef);
      const currentSteps = ws.workflowSteps ?? buildInitialWorkflowSteps(ws.policy);
      if (!currentSteps || currentSteps.length === 0) {
        throw new Error(
          `Work session '${ws.code}' has no workflow steps configured (simple/unstructured session).`,
        );
      }

      const now = new Date().toISOString();
      const targetStep = input.stepId?.trim()
        ? currentSteps.find((s) => s.id.toLowerCase() === input.stepId!.trim().toLowerCase())
        : getActiveWorkflowStep(currentSteps);
      if (!targetStep) {
        const ids = currentSteps.map((s) => s.id).join(', ');
        throw new Error(
          input.stepId
            ? `Workflow step '${input.stepId}' not found in session '${ws.code}'. Available steps: ${ids}.`
            : `All workflow steps in session '${ws.code}' are already completed.`,
        );
      }

      const targetStatus: WorkflowStepStatus = input.status ?? 'done';
      let verifyReceipt: VerificationGateEvaluation['receipt'] | undefined;
      if (
        isVerificationWorkflowStep(targetStep) &&
        (targetStatus === 'done' || targetStatus === 'skipped')
      ) {
        const gate = this.evaluateVerificationGate(ws.id, {
          targetKind: 'verify_step',
          targetStep,
          targetStatus,
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
          ...(input.expectedSnapshotFingerprint
            ? { expectedSnapshotFingerprint: input.expectedSnapshotFingerprint }
            : {}),
        });
        if (!gate.allowed) {
          throw new VerificationGateError(gate);
        }
        if (targetStatus === 'done' && !gate.isReadOnlyZeroTaskPass) {
          verifyReceipt = gate.receipt;
        }
      }

      const nextSteps: WorkflowStep[] = currentSteps.map((s) => {
        if (s.id !== targetStep.id) return s;
        const isTerminal = targetStatus === 'done' || targetStatus === 'skipped';
        return {
          ...s,
          status: targetStatus,
          ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
          ...(input.evidence?.trim() ? { evidence: input.evidence.trim() } : {}),
          startedAt: s.startedAt ?? now,
          ...(isTerminal ? { finishedAt: now } : {}),
          ...(verifyReceipt
            ? {
                verifiedScopeFingerprint: verifyReceipt.fingerprint,
                ...(verifyReceipt.gitHeadSha
                  ? { verifiedGitHeadSha: verifyReceipt.gitHeadSha }
                  : {}),
                ...(verifyReceipt.contentDigest
                  ? { verifiedContentDigest: verifyReceipt.contentDigest }
                  : {}),
                verifiedTaskKeys: [...verifyReceipt.taskKeys],
                verifiedAt: verifyReceipt.verifiedAt,
              }
            : {}),
        };
      });

      let activatedNext: WorkflowStep | undefined;
      if (targetStatus === 'done' || targetStatus === 'skipped') {
        const targetIdx = nextSteps.findIndex((s) => s.id === targetStep.id);
        const hasOtherActive = nextSteps.some(
          (s) => s.status === 'in_progress' || s.status === 'waiting',
        );
        if (!hasOtherActive) {
          const nextIdx = nextSteps.findIndex(
            (s, idx) => idx > targetIdx && s.status === 'pending',
          );
          const fallbackIdx =
            nextIdx >= 0 ? nextIdx : nextSteps.findIndex((s) => s.status === 'pending');
          if (fallbackIdx >= 0) {
            activatedNext = {
              ...nextSteps[fallbackIdx]!,
              status: 'in_progress',
              startedAt: nextSteps[fallbackIdx]!.startedAt ?? now,
            };
            nextSteps[fallbackIdx] = activatedNext;
          }
        }
      }

      const updated = this.store.updateWorkSession(ws.id, { workflowSteps: nextSteps });
      const updatedStep = updated.workflowSteps!.find((s) => s.id === targetStep.id)!;
      this.store.recordWorkSessionTransition({
        workSessionId: ws.id,
        fromStatus: ws.status,
        toStatus: updated.status,
        reason: `Workflow step '${targetStep.id}' -> ${targetStatus}${input.summary?.trim() ? `: ${input.summary.trim().slice(0, 120)}` : ''}`,
        actor: input.actor ?? 'agent',
      });
      return {
        session: updated,
        updatedStep,
        ...(activatedNext ? { nextStep: activatedNext } : {}),
      };
    });
  }

  syncWorkflowStepsOnPlanSaved(workSessionId: string, planVersion: number): WorkSession | undefined {
    const ws = this.store.getWorkSessionById(workSessionId);
    if (!ws?.workflowSteps || ws.workflowSteps.length === 0) return ws;
    const planIdx = ws.workflowSteps.findIndex(
      (s) => s.id === 'plan' || s.gate === 'plan_approval',
    );
    if (planIdx < 0) return ws;
    const now = new Date().toISOString();
    const nextSteps = ws.workflowSteps.map((s, idx) => {
      if (idx < planIdx && s.status !== 'done' && s.status !== 'skipped') {
        return {
          ...s,
          status: 'done' as const,
          startedAt: s.startedAt ?? now,
          finishedAt: now,
          summary: s.summary ?? `Completed prior to saving Plan v${planVersion}`,
        };
      }
      if (idx === planIdx) {
        return {
          ...s,
          status: 'waiting' as const,
          startedAt: s.startedAt ?? now,
          summary: `Plan v${planVersion} saved and awaiting approval`,
        };
      }
      return s;
    });
    return this.store.updateWorkSession(ws.id, { workflowSteps: nextSteps });
  }

  syncWorkflowStepsOnPlanApproved(workSessionId: string, planVersion: number): WorkSession | undefined {
    const ws = this.store.getWorkSessionById(workSessionId);
    if (!ws?.workflowSteps || ws.workflowSteps.length === 0) return ws;
    const planIdx = ws.workflowSteps.findIndex(
      (s) => s.id === 'plan' || s.gate === 'plan_approval',
    );
    if (planIdx < 0) return ws;
    const now = new Date().toISOString();
    let activatedNext = false;
    const nextSteps = ws.workflowSteps.map((s, idx) => {
      if (idx < planIdx && s.status !== 'done' && s.status !== 'skipped') {
        return {
          ...s,
          status: 'done' as const,
          startedAt: s.startedAt ?? now,
          finishedAt: now,
        };
      }
      if (idx === planIdx) {
        return {
          ...s,
          status: 'done' as const,
          startedAt: s.startedAt ?? now,
          finishedAt: now,
          summary: `Plan v${planVersion} approved`,
        };
      }
      if (idx > planIdx && !activatedNext && s.status === 'pending') {
        activatedNext = true;
        return {
          ...s,
          status: 'in_progress' as const,
          startedAt: s.startedAt ?? now,
        };
      }
      return s;
    });
    return this.store.updateWorkSession(ws.id, { workflowSteps: nextSteps });
  }

  syncWorkflowStepsOnShapeAligned(workSessionId: string): WorkSession | undefined {
    const ws = this.store.getWorkSessionById(workSessionId);
    if (!ws?.workflowSteps || ws.workflowSteps.length === 0) return ws;
    const alignIdx = ws.workflowSteps.findIndex((s) => s.id === 'align');
    if (alignIdx < 0) return ws;
    const alignStep = ws.workflowSteps[alignIdx]!;
    if (alignStep.status === 'done' || alignStep.status === 'skipped') return ws;
    return this.advanceWorkflowStep(ws.id, {
      stepId: 'align',
      status: 'done',
      summary: 'User confirmed alignment option',
      actor: 'user',
    }).session;
  }

  markRemainingWorkflowStepsDone(
    workSessionId: string,
    summary?: string,
    options?: {
      readonly actor?: WorkSessionTransitionActor;
      readonly allowIncompleteClosure?: boolean;
      readonly expectedSnapshotFingerprint?: string;
    },
  ): WorkSession | undefined {
    return this.store.runInTransaction(() => {
      const ws = this.store.getWorkSessionById(workSessionId);
      if (!ws?.workflowSteps || ws.workflowSteps.length === 0) return ws;
      const remainingSteps = ws.workflowSteps.filter(
        (s) => s.status !== 'done' && s.status !== 'skipped',
      );
      if (remainingSteps.length === 0) return ws;

      const hasRemainingVerifyStep = remainingSteps.some((s) => isVerificationWorkflowStep(s));
      let verifyReceipt: VerificationGateEvaluation['receipt'] | undefined;
      if (hasRemainingVerifyStep) {
        const gate = this.evaluateVerificationGate(ws.id, {
          targetKind: 'mark_remaining_steps',
          ...(summary !== undefined ? { summary } : {}),
          ...(options?.expectedSnapshotFingerprint
            ? { expectedSnapshotFingerprint: options.expectedSnapshotFingerprint }
            : {}),
        });
        const explicitUserEarlyClosure =
          options?.allowIncompleteClosure === true && options?.actor === 'user';
        if (!gate.allowed) {
          if (explicitUserEarlyClosure) {
            // Phase 5 Q2 (P2-1): user early incomplete closure MUST NOT fabricate unexecuted steps as `done`.
            return ws;
          }
          throw new VerificationGateError(gate);
        }
        if (!gate.isReadOnlyZeroTaskPass) {
          verifyReceipt = gate.receipt;
        }
      }

      const now = new Date().toISOString();
      const nextSteps = ws.workflowSteps.map((s) =>
        s.status === 'done' || s.status === 'skipped'
          ? s
          : {
              ...s,
              status: 'done' as const,
              startedAt: s.startedAt ?? now,
              finishedAt: now,
              ...(summary?.trim() && !s.evidence ? { evidence: summary.trim().slice(0, 300) } : {}),
              ...(verifyReceipt && isVerificationWorkflowStep(s)
                ? {
                    verifiedScopeFingerprint: verifyReceipt.fingerprint,
                    ...(verifyReceipt.gitHeadSha
                      ? { verifiedGitHeadSha: verifyReceipt.gitHeadSha }
                      : {}),
                    ...(verifyReceipt.contentDigest
                      ? { verifiedContentDigest: verifyReceipt.contentDigest }
                      : {}),
                    verifiedTaskKeys: [...verifyReceipt.taskKeys],
                    verifiedAt: verifyReceipt.verifiedAt,
                  }
                : {}),
            },
      );
      return this.store.updateWorkSession(ws.id, { workflowSteps: nextSteps });
    });
  }

  completeWorkSession(sessionRef: string, options: CompleteWorkSessionOptions = {}): WorkSession {
    const existing = this.getWorkSession(sessionRef);
    if (
      existing.worktree?.status === 'active' &&
      existing.worktree.worktreePath &&
      !fs.existsSync(existing.worktree.worktreePath)
    ) {
      reconcileAbsentActiveWorktreeSync(this.store, existing);
    }
    return this.transitionWorkSession(sessionRef, 'done', {
      ...(options.verificationSummary ? { verificationSummary: options.verificationSummary } : {}),
      reason: options.reason ?? 'Work session verified and completed',
      actor: options.actor ?? 'system',
      ...(options.expectedSnapshotFingerprint
        ? { expectedSnapshotFingerprint: options.expectedSnapshotFingerprint }
        : {}),
      ...(options.allowIncompleteClosure !== undefined
        ? { allowIncompleteClosure: options.allowIncompleteClosure }
        : {}),
    }).session;
  }

  waiveReviewFindings(
    sessionRef: string,
    options: WaiveReviewFindingsOptions,
  ): WaiveReviewFindingsResult {
    const requestedIds = Array.from(
      new Set(
        (options.findingIds ?? [])
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter((id) => id.length > 0),
      ),
    );
    if (requestedIds.length === 0) {
      throw new Error('waiveReviewFindings requires at least one non-empty findingId.');
    }
    const reason = typeof options.reason === 'string' ? options.reason.trim() : '';
    if (reason.length < 3) {
      throw new Error('waiveReviewFindings requires a non-empty reason (at least 3 characters).');
    }
    const actor: WorkSessionTransitionActor = options.actor ?? 'user';

    return this.store.runInTransaction(() => {
      const ws = this.getWorkSession(sessionRef);
      const allFindings = this.store.listReviewFindings(ws.id);
      const resolvedByFindingId = new Map<string, ReviewFindingRecord>();

      for (const rawId of requestedIds) {
        const lower = rawId.toLowerCase();
        const exact = allFindings.find((f) => f.findingId.toLowerCase() === lower);
        if (exact) {
          resolvedByFindingId.set(exact.findingId, exact);
          continue;
        }
        const localMatches = allFindings.filter((f) => f.localId.toLowerCase() === lower);
        if (localMatches.length === 1) {
          resolvedByFindingId.set(localMatches[0]!.findingId, localMatches[0]!);
          continue;
        }
        if (localMatches.length > 1) {
          throw new Error(
            `Ambiguous review finding localId '${rawId}' in session '${ws.code}' (matches: ${localMatches.map((f) => f.findingId).join(', ')}). Specify the full findingId.`,
          );
        }
        throw new Error(`Review finding '${rawId}' not found in session '${ws.code}'.`);
      }

      const waivedAt = new Date().toISOString();
      const evidenceRef = `waived:${actor}:${waivedAt}:${reason.slice(0, 160)}`;
      const waived: ReviewFindingRecord[] = [];
      const alreadyTerminal: ReviewFindingRecord[] = [];

      for (const finding of resolvedByFindingId.values()) {
        if (finding.status === 'waived') {
          alreadyTerminal.push(finding);
          continue;
        }
        const updated = this.store.updateReviewFindingCas({
          workSessionId: ws.id,
          findingId: finding.findingId,
          expectedRowVersion: finding.rowVersion,
          status: 'waived',
          evidenceRef,
        });
        waived.push(updated);
      }

      if (waived.length > 0) {
        const waivedIds = waived.map((f) => f.findingId).join(', ');
        const auditNote = `[waive_review_findings] Waived ${waivedIds} by ${actor}: ${reason}`;
        this.store.recordWorkSessionTransition({
          workSessionId: ws.id,
          fromStatus: ws.status,
          toStatus: ws.status,
          reason: auditNote,
          actor,
        });
        const latestCp = this.store.getLatestSessionCheckpoint(ws.id);
        this.store.createSessionCheckpoint({
          workSessionId: ws.id,
          stage: ws.status,
          ...(latestCp?.confirmedIntent ? { confirmedIntent: latestCp.confirmedIntent } : {}),
          ...(latestCp?.criterion ? { criterion: latestCp.criterion } : {}),
          decisions: [...(latestCp?.decisions ?? []), auditNote],
          blockers: latestCp?.blockers ?? [],
          nextAction:
            latestCp?.nextAction ??
            `Continue session '${ws.code}' after explicit waiver of ${waivedIds}.`,
          contextSummary: latestCp?.contextSummary
            ? `${latestCp.contextSummary}\n${auditNote}`
            : auditNote,
          ...(latestCp?.activeTaskKeys ? { activeTaskKeys: latestCp.activeTaskKeys } : {}),
        });
      }

      return {
        session: ws,
        waived,
        alreadyTerminal,
        evidenceRef,
      };
    });
  }

  getWorkSession(ref: string): WorkSession {
    const ws = this.store.getWorkSessionByRef(ref);
    if (!ws) throw new Error(`Work session '${ref}' not found`);
    return ws;
  }

  getWorkSessionOptional(ref: string): WorkSession | undefined {
    return this.store.getWorkSessionByRef(ref);
  }

  listWorkSessions(
    domainSlug?: string,
    allDomains = false,
    options?: { readonly archived?: SessionArchiveFilter },
  ): WorkSession[] {
    const filterOpts = options?.archived ? { archived: options.archived } : undefined;
    if (allDomains) return this.store.listWorkSessions(undefined, filterOpts);
    const domain = this.domains.resolve(domainSlug);
    return this.store.listWorkSessions(domain.id, filterOpts);
  }

  listArchivedWorkSessions(domainSlug?: string, allDomains = false): WorkSession[] {
    return this.listWorkSessions(domainSlug, allDomains, { archived: 'only' });
  }

  searchWorkSessions(
    query: string,
    options?: {
      readonly domainSlug?: string;
      readonly allDomains?: boolean;
      readonly archived?: SessionArchiveFilter;
    },
  ): WorkSessionSearchMatch<WorkSession>[] {
    const sessions = this.listWorkSessions(
      options?.domainSlug,
      Boolean(options?.allDomains),
      options?.archived ? { archived: options.archived } : undefined,
    );
    return searchWorkSessionCandidates(sessions, query);
  }

  resolveWorkSessionQuery(
    query: string,
    options?: {
      readonly domainSlug?: string;
      readonly allDomains?: boolean;
      readonly archived?: SessionArchiveFilter;
    },
  ): WorkSessionQueryResolution {
    const trimmed = query.trim();
    if (!trimmed) return { kind: 'none', query: trimmed };
    const archived = options?.archived ?? 'exclude';
    const exact = this.store.getWorkSessionByRef(trimmed);
    if (exact) {
      const allowed =
        archived === 'all' ||
        (archived === 'only' ? Boolean(exact.archivedAt) : !exact.archivedAt);
      if (allowed) return { kind: 'exact', session: exact };
    }
    const sessions = this.listWorkSessions(options?.domainSlug, Boolean(options?.allDomains), {
      archived,
    });
    return resolveWorkSessionQueryFromList(sessions, trimmed);
  }

  resolveWorkSessionOrThrow(
    query: string,
    options?: {
      readonly domainSlug?: string;
      readonly allDomains?: boolean;
      readonly archived?: SessionArchiveFilter;
    },
  ): WorkSession {
    const resolved = this.resolveWorkSessionQuery(query, options);
    if (resolved.kind === 'exact' || resolved.kind === 'unique') {
      return resolved.session;
    }
    if (resolved.kind === 'ambiguous') {
      const preview = resolved.matches
        .slice(0, 6)
        .map((m) => `${m.item.code} (${m.item.title})`)
        .join(', ');
      throw new Error(
        `Multiple work sessions match '${resolved.query}': ${preview}. Specify a session code or a more specific query.`,
      );
    }
    throw new Error(`Work session '${query}' not found`);
  }

  archiveWorkSession(
    sessionRef: string,
    options?: { readonly reason?: string; readonly actor?: WorkSessionTransitionActor },
  ): WorkSession {
    const ws = this.getWorkSession(sessionRef);
    if (ws.archivedAt) return ws;
    const archivedAt = new Date().toISOString();
    const updated = this.store.updateWorkSession(ws.id, { archivedAt });
    this.store.recordWorkSessionTransition({
      workSessionId: ws.id,
      fromStatus: ws.status,
      toStatus: updated.status,
      reason: options?.reason?.trim() ? `Archived: ${options.reason.trim()}` : 'Archived session',
      actor: options?.actor ?? 'user',
    });
    return updated;
  }

  unarchiveWorkSession(
    sessionRef: string,
    options?: { readonly reason?: string; readonly actor?: WorkSessionTransitionActor },
  ): WorkSession {
    const ws = this.getWorkSession(sessionRef);
    if (!ws.archivedAt) return ws;
    const updated = this.store.updateWorkSession(ws.id, { archivedAt: null });
    this.store.recordWorkSessionTransition({
      workSessionId: ws.id,
      fromStatus: ws.status,
      toStatus: updated.status,
      reason: options?.reason?.trim() || 'Unarchived session',
      actor: options?.actor ?? 'user',
    });
    return updated;
  }

  renameWorkSession(sessionRef: string, newTitle: string): WorkSession {
    const clean = newTitle.trim();
    if (!clean) throw new Error('New session title cannot be empty.');
    const ws = this.getWorkSession(sessionRef);
    this.abortPendingTitle(ws.id);
    return this.applyWorkSessionTitleUpdate(ws, clean, 'manual');
  }

  cancelWorkSession(
    sessionRef: string,
    options?: { readonly reason?: string; readonly actor?: WorkSessionTransitionActor },
  ): WorkSession {
    const ws = this.getWorkSession(sessionRef);
    if (ws.status === 'cancelled') return ws;
    if (ws.status === 'done') {
      throw new Error(
        `Work session '${ws.code}' is already done. Archive it instead via '$session archive ${ws.code}'.`,
      );
    }
    return this.transitionWorkSession(ws.id, 'cancelled', {
      reason: options?.reason?.trim() || 'Cancelled by user',
      actor: options?.actor ?? 'user',
    }).session;
  }

  deleteWorkSession(sessionRef: string): {
    readonly session: WorkSession;
    readonly ownedSessionIds: readonly string[];
  } {
    const ws = this.getWorkSession(sessionRef);
    if (!ws.archivedAt) {
      throw new Error(
        `Cannot delete unarchived session '${ws.code}'. Archive it first (e.g. '$session archive ${ws.code}' or 'orc session archive ${ws.code}'), then delete it from the Archive tab.`,
      );
    }
    this.abortPendingTitle(ws.id);
    const res = this.store.deleteWorkSession(ws.id);
    if (!res.deleted) throw new Error(`Work session '${sessionRef}' not found`);
    return {
      session: ws,
      ownedSessionIds: res.ownedSessionIds,
    };
  }

  pruneClosedWorkSessions(options?: {
    readonly domainSlug?: string;
    readonly includeFailed?: boolean;
    readonly skipSessionIds?: ReadonlySet<string>;
  }): readonly { readonly session: WorkSession; readonly ownedSessionIds: readonly string[] }[] {
    const sessions = this.listWorkSessions(options?.domainSlug, false, { archived: 'only' });
    const targets = sessions.filter((s) => {
      if (options?.skipSessionIds?.has(s.id)) return false;
      if (s.status === 'done' || s.status === 'cancelled') return true;
      return Boolean(options?.includeFailed && s.status === 'failed');
    });
    const removed: Array<{ readonly session: WorkSession; readonly ownedSessionIds: readonly string[] }> = [];
    for (const session of targets) {
      const res = this.store.deleteWorkSession(session.id);
      if (res.deleted) {
        removed.push({ session, ownedSessionIds: res.ownedSessionIds });
      }
    }
    return removed;
  }

  getActivePlan(sessionRef: string): SessionPlan | undefined {
    const ws = this.getWorkSession(sessionRef);
    return this.store.getSessionPlan(ws.id, ws.activePlanVersion ?? undefined);
  }

  listPlans(sessionRef: string): SessionPlan[] {
    const ws = this.getWorkSession(sessionRef);
    return this.store.listSessionPlans(ws.id);
  }

  async generatePlan(
    sessionRef: string,
    options: GenerateSessionPlanOptions = {},
  ): Promise<{ readonly session: WorkSession; readonly plan: SessionPlan; readonly warnings: readonly string[] }> {
    const ws = this.getWorkSession(sessionRef);
    if (!canTransitionWorkSession(ws.status, 'active')) {
      throw new Error(`Cannot plan work session '${ws.code}' from status '${ws.status}'.`);
    }
    if (ws.status !== 'active') {
      this.transitionWorkSession(ws.id, 'active', {
        reason: 'Generating structured 4-section plan',
        actor: 'agent',
      });
    }

    const prompt = [
      `Work Session: ${ws.code} — ${ws.title}`,
      `Working Directory: ${ws.cwd}`,
      '',
      'Goal:',
      ws.goal,
      '',
      'Please produce the structured 4-section Markdown implementation plan now.',
    ].join('\n');

    return this.runPlanningTurn(ws, prompt, options);
  }

  async revisePlan(
    sessionRef: string,
    feedback: string,
    options: GenerateSessionPlanOptions = {},
  ): Promise<{ readonly session: WorkSession; readonly plan: SessionPlan; readonly warnings: readonly string[] }> {
    const ws = this.getWorkSession(sessionRef);
    const currentPlan = this.store.getSessionPlan(ws.id, ws.activePlanVersion ?? undefined);
    if (!currentPlan) {
      throw new Error(
        `Work session '${ws.code}' has no existing plan to revise. Generate a plan first.`,
      );
    }

    if (ws.status !== 'active') {
      this.transitionWorkSession(ws.id, 'active', {
        reason: `Revising Plan v${currentPlan.version}`,
        actor: 'agent',
      });
    }
    const prompt = [
      `Please revise Plan v${currentPlan.version} for session ${ws.code} based on this feedback:`,
      feedback.trim(),
      '',
      'Output the complete updated Markdown plan containing all 4 required sections (## 问题分析, ## 实施步骤, ## 风险与应对, ## 验收标准).',
    ].join('\n');

    return this.runPlanningTurn(ws, prompt, options);
  }

  private async runPlanningTurn(
    ws: WorkSession,
    prompt: string,
    options: GenerateSessionPlanOptions,
  ): Promise<{ readonly session: WorkSession; readonly plan: SessionPlan; readonly warnings: readonly string[] }> {
    const warnings: string[] = [];
    const permissionMode: PermissionMode = options.permissionMode ?? 'readonly';
    const planSystemPrompt = this.prompts
      ? this.prompts.resolvePrompt({
          target: 'plan',
          domainId: ws.domainId,
          basePrompt: PLAN_SYSTEM_PROMPT_BASE,
          safetyTail: PLAN_SYSTEM_PROMPT_CONTRACT_TAIL,
        }).prompt
      : PLAN_SYSTEM_PROMPT;

    try {
      const first = await this.chat.sendMessage({
        sessionId: ws.transcriptSessionId,
        workSessionId: ws.id,
        sessionCode: ws.code,
        input: prompt,
        ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
        permissionMode,
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        systemPromptOverride: planSystemPrompt,
        disableOutputMode: true,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      });
      warnings.push(...first.warnings);

      let markdown = first.reply.content;
      let parsed = parseAndValidatePlan(markdown);

      if (!parsed.valid && !options.signal?.aborted) {
        const repairPrompt = [
          `Your previous plan is missing required section(s): ${parsed.missingSections.join(', ')}.`,
          'Please output the complete revised Markdown plan with all 4 exact level-2 headings:',
          '## 问题分析',
          '## 实施步骤',
          '## 风险与应对',
          '## 验收标准',
        ].join('\n');

        const retry = await this.chat.sendMessage({
          sessionId: ws.transcriptSessionId,
          workSessionId: ws.id,
          sessionCode: ws.code,
          input: repairPrompt,
          ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
          permissionMode,
          ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          systemPromptOverride: planSystemPrompt,
          disableOutputMode: true,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onEvent ? { onEvent: options.onEvent } : {}),
          ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
        });
        warnings.push(...retry.warnings);
        markdown = retry.reply.content;
        parsed = parseAndValidatePlan(markdown);
      }

      if (options.signal?.aborted) {
        const latest = this.store.getWorkSessionById(ws.id);
        if (latest && latest.status === 'active') {
          this.transitionWorkSession(ws.id, 'paused', {
            reason: 'Plan generation aborted by caller',
            actor: 'system',
          });
        }
        throw new Error('Plan generation aborted by caller');
      }

      if (!parsed.valid || !parsed.sections) {
        this.transitionWorkSession(ws.id, 'failed', {
          reason: `Plan validation failed (missing: ${parsed.missingSections.join(', ')})`,
          actor: 'system',
        });
        throw new Error(
          `Generated plan failed validation. Missing required section(s): ${parsed.missingSections.join(', ')}`,
        );
      }

      const plan = this.store.createSessionPlan({
        workSessionId: ws.id,
        markdown,
        sections: parsed.sections,
      });
      this.store.updateWorkSession(ws.id, { activePlanVersion: plan.version });
      this.syncWorkflowStepsOnPlanSaved(ws.id, plan.version);
      const updated = this.transitionWorkSession(ws.id, 'waiting', {
        reason: `Plan v${plan.version} ready for review`,
        actor: 'agent',
      }).session;
      return { session: updated, plan, warnings };
    } catch (err) {
      const latest = this.store.getWorkSessionById(ws.id);
      if (latest && latest.status === 'active') {
        const targetStatus: WorkSessionStatus = isAbortError(err, options.signal) ? 'paused' : 'failed';
        this.transitionWorkSession(ws.id, targetStatus, {
          reason:
            targetStatus === 'paused'
              ? 'Plan generation cancelled by caller'
              : err instanceof Error
                ? err.message
                : String(err),
          actor: 'system',
        });
      }
      throw err;
    }
  }

  approvePlan(
    sessionRef: string,
    version?: number,
  ): { readonly session: WorkSession; readonly plan: SessionPlan } {
    const ws = this.getWorkSession(sessionRef);
    const targetVersion = version ?? ws.activePlanVersion;
    if (targetVersion === null) {
      throw new Error(
        `Work session '${ws.code}' has no plan yet. Generate a plan before approving.`,
      );
    }
    const prevStatus = ws.status;
    const plan = this.store.approveSessionPlan(ws.id, targetVersion);
    this.syncWorkflowStepsOnPlanApproved(ws.id, plan.version);
    let updated = this.getWorkSession(ws.id);
    if (prevStatus !== 'active' && canTransitionWorkSession(prevStatus, 'active')) {
      updated = this.store.updateWorkSession(ws.id, { status: 'active' });
    }
    this.store.recordWorkSessionTransition({
      workSessionId: ws.id,
      fromStatus: prevStatus,
      toStatus: updated.status,
      reason: `Approved Plan v${plan.version}`,
      actor: 'user',
    });
    return { session: updated, plan };
  }

  getWorkSessionDurationSummary(workSessionId: string): WorkSessionDurationSummary {
    return this.store.getWorkSessionDurationSummary(workSessionId);
  }

  getWorkSessionsDurationSummaryMap(
    workSessionIds: readonly string[],
  ): Map<string, WorkSessionDurationSummary> {
    return this.store.getWorkSessionsDurationSummaryMap(workSessionIds);
  }

  getWorkSessionTotalDurationMs(
    workSessionId: string,
    activeStartedAtMs?: readonly number[],
    nowMs?: number,
  ): number {
    const summary = this.store.getWorkSessionDurationSummary(workSessionId);
    return computeWorkSessionTotalDurationMs({
      finishedIntervals: summary.finishedIntervals,
      fallbackCompletedDurationMs: summary.fallbackCompletedDurationMs,
      ...(activeStartedAtMs !== undefined ? { activeStartedAtMs } : {}),
      ...(nowMs !== undefined ? { nowMs } : {}),
    });
  }

  getWorkSessionTokenUsage(workSessionId: string): WorkSessionTokenUsageSummary {
    return this.store.getWorkSessionTokenUsageSummary(workSessionId);
  }

  getWorkSessionsTokenUsageMap(
    workSessionIds: readonly string[],
  ): Map<string, TokenUsageStats> {
    return this.store.getWorkSessionsTokenUsageMap(workSessionIds);
  }

  getTaskTokenUsageMapByWorkSessions(
    workSessionIds: readonly string[],
  ): Map<string, TokenUsageStats> {
    return this.store.getTaskTokenUsageMapByWorkSessions(workSessionIds);
  }
}

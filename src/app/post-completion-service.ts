import fs from 'node:fs';
import {
  assertValidGithubRepoSlug,
  GithubIssueClient,
  type GithubCliAvailability,
  type GithubIssueSummary,
} from '../adapters/github/github-issue-client.js';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  buildPostCompletionPrompt,
  DEFAULT_POST_COMPLETION_CONFIG,
  evaluateCloseoutStatusReport,
  formatCloseoutStatusMarkdown,
  formatPostCompletionActionsCommand,
  formatPostCompletionActionsId,
  formatPostCompletionActionsLabelZh,
  normalizePostCompletionActions,
  normalizePostCompletionConfig,
  type CloseoutDedupeStatus,
  type CloseoutScopedWritePreview,
  type CloseoutStatusReport,
  type PostCompletionActionKind,
  type PostCompletionConfig,
  type PostCompletionConfigPatch,
  type PostCompletionDiagnosticSummary,
  type PostCompletionHookConfig,
} from '../domain/post-completion.js';
import {
  buildRedactedWritePreview,
  type CapabilityWriteIntent,
  type WriteAuthorizationInput,
} from '../domain/capability-writes.js';
import type { TrackerIssueView, TrackerLinkRecord } from '../domain/capability-tracker.js';
import {
  redactPermissionSummary,
  type AgentBinding,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type WorkSession,
} from '../domain/types.js';
import type { OrcProcessControlPort } from '../plugins/types.js';
import type {
  CapabilityService,
  TrackerCreateServiceResult,
} from './capability-service.js';
import type { DomainService } from './domain-service.js';
import type { IssueCategory, IssueLogService, IssueSeverity } from './issue-log-service.js';
import type { KnowledgeService } from './knowledge-service.js';
import type { SessionHandoffService } from './session-handoff-service.js';
import type {
  SessionMcpBridgePayload,
  WorkSessionHandle,
  WorkSessionRunner,
} from './work-session-runner.js';
import type { WorkSessionService } from './work-session-service.js';

const POST_COMPLETION_CONFIG_KEY = 'post_completion_config';

export interface PostCompletionServiceOptions {
  readonly githubIssueClient?: GithubIssueClient;
  readonly issueLog?: IssueLogService;
  readonly capabilities?: CapabilityService;
}

export interface PreviewCloseoutKnowledgeWriteInput {
  readonly domainSlug: string;
  readonly cwd: string;
  readonly sourceId?: string;
  readonly space?: string;
  readonly title: string;
  readonly content: string;
  readonly searchQuery?: string;
}

export interface ProposeExternalFollowUpInput {
  readonly sessionRef: string;
  readonly domainSlug?: string;
  readonly project?: string;
  readonly title: string;
  readonly evidenceRef: string;
}

export interface ExternalFollowUpProposal {
  readonly ok: boolean;
  readonly workSessionId: string;
  readonly sessionCode: string;
  readonly domainSlug: string;
  readonly project?: string;
  readonly destination: string;
  readonly redactedTitle: string;
  readonly evidenceRef: string;
  readonly requiredPermission: string;
  readonly dedupeStatus: CloseoutDedupeStatus;
  readonly existingMatches: readonly TrackerIssueView[];
  readonly existingLinks: readonly TrackerLinkRecord[];
  readonly detail?: string;
}

export interface CreateApprovedExternalFollowUpInput {
  readonly sessionRef: string;
  readonly domainSlug?: string;
  readonly project?: string;
  readonly title: string;
  readonly evidenceRef: string;
  readonly operationId?: string;
  readonly attemptId?: string;
  readonly machineId?: string;
  readonly authorization: WriteAuthorizationInput;
}

export interface BuildCloseoutStatusReportInput {
  readonly sessionRef: string;
  readonly domainSlug?: string;
  readonly verificationPassed: boolean;
  readonly verificationSummary?: string;
  readonly verificationCheckedAt?: string;
  readonly extraRequiredPreviews?: readonly CloseoutScopedWritePreview[];
  readonly extraOptionalPreviews?: readonly CloseoutScopedWritePreview[];
  readonly dedupeSearchFailed?: boolean;
  readonly dedupeSearchError?: string;
}

export interface DispatchPostCompletionOptions {
  readonly sessionRef: string;
  readonly action?: PostCompletionActionKind;
  readonly actions?: readonly PostCompletionActionKind[];
  readonly domainSlug?: string;
  readonly userNote?: string;
  readonly originSessionId?: string;
  readonly overrideBinding?: AgentBinding;
  readonly agentLabel?: string;
  readonly permissionMode?: PermissionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly outputMode?: OutputMode;
  readonly processControl?: OrcProcessControlPort;
  readonly buildMcpBridge?: (session: WorkSession) => SessionMcpBridgePayload | undefined;
  readonly onAskPermission?: (session: WorkSession) => InteractivePermissionPrompt | undefined;
  readonly emitHandoff?: boolean;
}

export interface OrcGithubIssueStatus {
  readonly configuredRepo: string | null;
  readonly remoteEnabled: boolean;
  readonly availability: GithubCliAvailability;
}

export interface SearchOrcGithubIssuesInput {
  readonly query?: string;
  readonly repo?: string;
  readonly limit?: number;
}

export interface SearchOrcGithubIssuesResult {
  readonly ok: boolean;
  readonly available: boolean;
  readonly remoteDisabled?: boolean;
  readonly repo: string | null;
  readonly issues: readonly GithubIssueSummary[];
  readonly reason?: string;
}

export interface CreateOrcGithubIssueInput {
  readonly title: string;
  readonly body: string;
  readonly labels?: readonly string[];
  readonly repo?: string | null;
  readonly dryRun?: boolean;
  readonly sessionRef?: string;
  readonly workSessionId?: string;
  readonly domainSlug?: string;
  readonly category?: IssueCategory;
  readonly severity?: IssueSeverity;
}

export interface CreateOrcGithubIssueResult {
  readonly ok: boolean;
  readonly mode: 'github' | 'dry_run' | 'local_fallback' | 'blocked' | 'unavailable';
  readonly dryRun: boolean;
  readonly blocked?: boolean;
  readonly reason?: string;
  readonly fallbackReason?: string;
  readonly findings?: readonly string[];
  readonly redactions: readonly string[];
  readonly repo: string | null;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly number?: number;
  readonly url?: string;
  readonly localIssueId?: string;
  readonly markdownPath?: string;
}

function clipOneLine(raw: string, maxLen: number): string {
  const single = raw.replace(/\s+/gu, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export class PostCompletionService {
  private readonly githubIssueClient: GithubIssueClient;
  private readonly issueLog?: IssueLogService;
  private readonly capabilities?: CapabilityService;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly workSessions: WorkSessionService,
    private readonly workSessionRunner: WorkSessionRunner,
    private readonly handoffs: SessionHandoffService,
    private readonly knowledge: KnowledgeService,
    options?: PostCompletionServiceOptions,
  ) {
    this.githubIssueClient = options?.githubIssueClient ?? new GithubIssueClient();
    if (options?.issueLog) {
      this.issueLog = options.issueLog;
    }
    if (options?.capabilities) {
      this.capabilities = options.capabilities;
    }
  }

  getConfig(): PostCompletionConfig {
    const raw = this.store.getSetting<unknown>(POST_COMPLETION_CONFIG_KEY);
    return normalizePostCompletionConfig(raw ?? DEFAULT_POST_COMPLETION_CONFIG);
  }

  updateConfig(patch: PostCompletionConfigPatch): PostCompletionConfig {
    const current = this.getConfig();
    const nextHooks: Partial<Record<PostCompletionActionKind, PostCompletionHookConfig>> = {
      ...current.hooks,
    };

    if (patch.hook) {
      const existing = nextHooks[patch.hook.action];
      const nextSkill =
        patch.hook.skillName === null
          ? undefined
          : patch.hook.skillName !== undefined
            ? patch.hook.skillName.trim().replace(/^\/+/u, '') || undefined
            : existing?.skillName;
      const nextExtra =
        patch.hook.extraInstructions === null
          ? undefined
          : patch.hook.extraInstructions !== undefined
            ? patch.hook.extraInstructions.trim() || undefined
            : existing?.extraInstructions;

      if (!nextSkill && !nextExtra) {
        delete nextHooks[patch.hook.action];
      } else {
        nextHooks[patch.hook.action] = {
          ...(nextSkill ? { skillName: nextSkill } : {}),
          ...(nextExtra ? { extraInstructions: nextExtra } : {}),
        };
      }
    }

    let nextIssueRepo: string | null | undefined = current.issueRepo;
    if (patch.issueRepo !== undefined) {
      if (patch.issueRepo === null) {
        nextIssueRepo = null;
      } else {
        const trimmed = patch.issueRepo.trim();
        if (!trimmed || /^(?:none|off|disable|disabled|-)$/iu.test(trimmed)) {
          nextIssueRepo = null;
        } else {
          nextIssueRepo = assertValidGithubRepoSlug(trimmed);
        }
      }
    }

    const next: PostCompletionConfig = normalizePostCompletionConfig({
      showDoneQuickActions:
        typeof patch.showDoneQuickActions === 'boolean'
          ? patch.showDoneQuickActions
          : current.showDoneQuickActions,
      issueRepo: nextIssueRepo,
      hooks: nextHooks,
    });
    this.store.setSetting(POST_COMPLETION_CONFIG_KEY, next);
    return next;
  }

  resolveEffectiveCwd(ws: WorkSession): string {
    if (ws.cwd && fs.existsSync(ws.cwd)) {
      return ws.cwd;
    }
    const domain = this.store.getDomainById(ws.domainId);
    if (domain?.defaultCwd && fs.existsSync(domain.defaultCwd)) {
      return domain.defaultCwd;
    }
    return process.cwd();
  }

  private collectSessionDiagnosticsSummary(
    ws: WorkSession,
    domainSlug: string,
  ): PostCompletionDiagnosticSummary {
    const wsCreatedMs = Date.parse(ws.createdAt);
    const hasValidCreatedMs = Number.isFinite(wsCreatedMs);

    // 1. Runtime errors (IssueLogService runtime-errors.jsonl + failed runs in SqliteStore)
    let runtimeErrorCount = 0;
    const recentRuntimeErrors: string[] = [];
    try {
      if (this.issueLog) {
        const rawErrors = this.issueLog.listRuntimeErrors({ limit: 50 });
        const matched = rawErrors.filter((e) => {
          if (
            e.workSessionId === ws.id ||
            e.workSessionCode === ws.code ||
            (ws.transcriptSessionId && e.sessionId === ws.transcriptSessionId)
          ) {
            return true;
          }
          if (
            !e.workSessionId &&
            !e.workSessionCode &&
            (!e.domainSlug || e.domainSlug === domainSlug) &&
            hasValidCreatedMs
          ) {
            const ts = Date.parse(e.timestamp);
            return Number.isFinite(ts) && ts >= wsCreatedMs;
          }
          return false;
        });
        runtimeErrorCount += matched.length;
        for (const err of matched.slice(0, 3)) {
          recentRuntimeErrors.push(
            `[${err.source}] ${redactPermissionSummary(clipOneLine(err.message, 120), 90)}`,
          );
        }
      }
    } catch {
      // Read-only best-effort diagnostics: never fail prompt construction
    }

    try {
      const failedRuns = this.store
        .listRuns({ workSessionId: ws.id, limit: 15 })
        .filter((r) => r.status === 'failed');
      if (failedRuns.length > 0 && runtimeErrorCount === 0) {
        runtimeErrorCount += failedRuns.length;
        for (const run of failedRuns.slice(0, 3 - recentRuntimeErrors.length)) {
          const errText = run.error
            ? redactPermissionSummary(clipOneLine(run.error, 120), 90)
            : 'run failed';
          recentRuntimeErrors.push(`[run:${run.id}] ${errText}`);
        }
      }
    } catch {
      // Read-only best-effort diagnostics
    }

    // 2. Decision fallbacks
    let decisionFallbackCount = 0;
    const recentDecisionFallbacks: string[] = [];
    try {
      const logs = this.store.listDecisionLogs({
        domainId: ws.domainId,
        source: 'fallback',
        limit: 30,
      });
      const matched = logs.filter((d) => {
        if (d.sessionId) {
          return Boolean(ws.transcriptSessionId && d.sessionId === ws.transcriptSessionId);
        }
        if (hasValidCreatedMs) {
          const ts = Date.parse(d.createdAt);
          return Number.isFinite(ts) && ts >= wsCreatedMs;
        }
        return false;
      });
      decisionFallbackCount = matched.length;
      for (const d of matched.slice(0, 3)) {
        const detail = d.fallbackReason?.trim() || d.rationale;
        recentDecisionFallbacks.push(
          `${d.scenario}: ${redactPermissionSummary(clipOneLine(detail, 120), 80)}`,
        );
      }
    } catch {
      // Read-only best-effort diagnostics
    }

    // 3. Failed / blocked session tasks
    let failedTaskCount = 0;
    const failedTaskHighlights: string[] = [];
    try {
      const tasks = this.store.listSessionTasks('work_session', ws.id);
      const problematic = tasks.filter(
        (task) => task.status === 'failed' || task.status === 'blocked',
      );
      failedTaskCount = problematic.length;
      for (const task of problematic.slice(0, 3)) {
        const errPart = task.error
          ? `: ${redactPermissionSummary(clipOneLine(task.error, 100), 60)}`
          : '';
        failedTaskHighlights.push(
          `${task.key} ${redactPermissionSummary(clipOneLine(task.title, 60), 40)} (${task.status}${errPart})`,
        );
      }
    } catch {
      // Read-only best-effort diagnostics
    }

    return {
      runtimeErrorCount,
      ...(recentRuntimeErrors.length > 0 ? { recentRuntimeErrors } : {}),
      decisionFallbackCount,
      ...(recentDecisionFallbacks.length > 0 ? { recentDecisionFallbacks } : {}),
      failedTaskCount,
      ...(failedTaskHighlights.length > 0 ? { failedTaskHighlights } : {}),
    };
  }

  buildPromptForSession(
    ws: WorkSession,
    actionOrActions:
      | PostCompletionActionKind
      | readonly PostCompletionActionKind[]
      | undefined = ['unified'],
    options?: { readonly userNote?: string },
  ): {
    readonly prompt: string;
    readonly displayInput: string;
    readonly effectiveCwd: string;
    readonly actions: readonly PostCompletionActionKind[];
    readonly command: string;
    readonly actionId: string;
    readonly labelZh: string;
  } {
    const resolvedInput = Array.isArray(actionOrActions)
      ? actionOrActions.length > 0
        ? actionOrActions
        : (['unified'] as const)
      : actionOrActions ?? (['unified'] as const);
    const actions = normalizePostCompletionActions(resolvedInput);
    const domain = this.store.getDomainById(ws.domainId) ?? this.domains.getActive();
    const effectiveCwd = this.resolveEffectiveCwd(ws);
    const config = this.getConfig();
    const knowledgeSources = this.knowledge.listSources({ domainSlug: domain.slug });
    const existingWrapup = this.store.getSessionWrapup(ws.id);

    const worktreeSummary = ws.worktree
      ? `${ws.worktree.branch} (${ws.worktree.status}, path=${ws.worktree.worktreePath})`
      : undefined;
    const existingWrapupSummary = existingWrapup
      ? `+${existingWrapup.knowledgeAdded.length} knowledge, ~${existingWrapup.knowledgeCorrected.length} corrections, ${existingWrapup.lessonsLearned.length} lessons, ${existingWrapup.followUps.filter((f) => f.status === 'open').length} open follow-up(s)`
      : undefined;

    const selectedHooks: Partial<Record<PostCompletionActionKind, PostCompletionHookConfig>> = {};
    const hookKindsToCollect = new Set<PostCompletionActionKind>(actions);
    if (actions.includes('unified')) {
      hookKindsToCollect.add('memory');
      hookKindsToCollect.add('skill');
      hookKindsToCollect.add('orc');
    }
    for (const act of hookKindsToCollect) {
      if (config.hooks[act]) {
        selectedHooks[act] = config.hooks[act];
      }
    }

    const includesDiagnosticsTrack = actions.includes('unified') || actions.includes('orc');
    const diagnosticsSummary = includesDiagnosticsTrack
      ? this.collectSessionDiagnosticsSummary(ws, domain.slug)
      : undefined;

    const prompt = buildPostCompletionPrompt({
      action: actions[0]!,
      actions,
      sessionCode: ws.code,
      sessionTitle: ws.title,
      sessionStatus: ws.status,
      domainSlug: domain.slug,
      cwd: effectiveCwd,
      ...(worktreeSummary ? { worktreeSummary } : {}),
      ...(existingWrapupSummary ? { existingWrapupSummary } : {}),
      knowledgeSources,
      ...(includesDiagnosticsTrack
        ? {
            issueRepo: config.issueRepo ?? null,
            ...(diagnosticsSummary ? { diagnosticsSummary } : {}),
          }
        : {}),
      ...(actions.length === 1 && selectedHooks[actions[0]!]
        ? { hook: selectedHooks[actions[0]!] }
        : {}),
      ...(Object.keys(selectedHooks).length > 0 ? { hooks: selectedHooks } : {}),
      ...(options?.userNote?.trim() ? { userNote: options.userNote.trim() } : {}),
    });

    const command = formatPostCompletionActionsCommand(actions);
    const labelZh = formatPostCompletionActionsLabelZh(actions);
    const actionId = formatPostCompletionActionsId(actions);
    const displayInput = options?.userNote?.trim()
      ? `$${command} ${ws.code}: ${options.userNote.trim()}`
      : `$${command} ${ws.code} (${labelZh})`;

    return { prompt, displayInput, effectiveCwd, actions, command, actionId, labelZh };
  }

  dispatch(options: DispatchPostCompletionOptions): {
    readonly handle: WorkSessionHandle;
    readonly action: PostCompletionActionKind;
    readonly actions: readonly PostCompletionActionKind[];
    readonly session: WorkSession;
    readonly displayInput: string;
  } {
    const actions = normalizePostCompletionActions(
      options.actions && options.actions.length > 0
        ? options.actions
        : options.action
          ? [options.action]
          : ['unified'],
    );
    const ws = this.workSessions.resolveWorkSessionOrThrow(options.sessionRef, {
      ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
      archived: 'all',
    });

    const built = this.buildPromptForSession(ws, actions, {
      ...(options.userNote ? { userNote: options.userNote } : {}),
    });

    // If the worktree directory was already cleaned up and ws.cwd no longer exists on disk,
    // update ws.cwd to the resolved base repo cwd before starting the follow-up turn.
    if (built.effectiveCwd !== ws.cwd) {
      this.store.updateWorkSession(ws.id, { cwd: built.effectiveCwd });
    }

    const note = options.userNote?.trim();
    this.handoffs.dismissForSession(ws.id, {
      kind: 'post_completion',
      label: built.labelZh,
      ...(note ? { detail: note } : {}),
    });

    // Never allow a post-completion wrap turn itself to trigger another auto-wrap loop
    this.workSessionRunner.clearPendingAutoWrap(ws.id);

    const handle = this.workSessionRunner.dispatchTurn({
      sessionRef: ws.id,
      cwd: built.effectiveCwd,
      input: built.prompt,
      displayInput: built.displayInput,
      autoCreated: false,
      includeDeferredTools: true,
      explicitConfirmationMeta: { autoWrapAfterComplete: false },
      ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.outputMode ? { outputMode: options.outputMode } : {}),
      ...(options.processControl ? { processControl: options.processControl } : {}),
      ...(options.buildMcpBridge ? { buildMcpBridge: options.buildMcpBridge } : {}),
      ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      ...(options.emitHandoff !== undefined ? { emitHandoff: options.emitHandoff } : {}),
    });

    return {
      handle,
      action: actions[0]!,
      actions,
      session: handle.session,
      displayInput: built.displayInput,
    };
  }

  async inspectGithubIssueStatus(): Promise<OrcGithubIssueStatus> {
    const cfg = this.getConfig();
    const configuredRepo = cfg.issueRepo ?? null;
    const availability = await this.githubIssueClient.checkAvailability();
    return {
      configuredRepo,
      remoteEnabled: Boolean(configuredRepo),
      availability,
    };
  }

  async searchOrcGithubIssues(
    input: SearchOrcGithubIssuesInput,
  ): Promise<SearchOrcGithubIssuesResult> {
    const cfg = this.getConfig();
    const configuredRepo = cfg.issueRepo ?? null;
    // Strictly enforce configured wrap.issueRepo: when disabled (null), ignore any external repo override.
    const repo = configuredRepo;
    if (!repo) {
      return {
        ok: false,
        available: false,
        remoteDisabled: true,
        repo: null,
        issues: [],
        reason: 'Remote GitHub issue submission is disabled (issueRepo is null).',
      };
    }

    const availability = await this.githubIssueClient.checkAvailability();
    if (!availability.available) {
      return {
        ok: false,
        available: false,
        repo,
        issues: [],
        reason: availability.reason ?? 'GitHub CLI (`gh`) is unavailable.',
      };
    }

    try {
      const issues = await this.githubIssueClient.searchOpenIssues({
        repo,
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
      return {
        ok: true,
        available: true,
        repo,
        issues,
      };
    } catch (err) {
      return {
        ok: false,
        available: true,
        repo,
        issues: [],
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async createOrcGithubIssue(
    input: CreateOrcGithubIssueInput,
  ): Promise<CreateOrcGithubIssueResult> {
    const validation = this.githubIssueClient.validateAndRedactIssueDraft({
      title: input.title,
      body: input.body,
    });
    const labels = [...(input.labels ?? [])];

    const cfg = this.getConfig();
    const configuredRepo = cfg.issueRepo ?? null;
    // Strictly enforce configured wrap.issueRepo: when disabled (null), ignore any external repo override
    // and never redirect remote submissions away from the configured repository.
    const targetRepo = !configuredRepo ? null : input.repo === null ? null : configuredRepo;

    if (!validation.ok) {
      return {
        ok: false,
        mode: 'blocked',
        dryRun: Boolean(input.dryRun),
        blocked: true,
        ...(validation.reason ? { reason: validation.reason } : {}),
        findings: validation.findings,
        redactions: validation.redactions,
        repo: targetRepo,
        title: validation.title,
        body: validation.body,
        labels,
      };
    }

    if (input.dryRun) {
      if (targetRepo) {
        const preview = await this.githubIssueClient.createIssue({
          repo: targetRepo,
          title: input.title,
          body: input.body,
          labels,
          dryRun: true,
        });
        return {
          ok: preview.ok,
          mode: preview.blocked ? 'blocked' : 'dry_run',
          dryRun: true,
          ...(preview.blocked ? { blocked: true } : {}),
          ...(preview.reason ? { reason: preview.reason } : {}),
          ...(preview.findings ? { findings: preview.findings } : {}),
          redactions: preview.redactions,
          repo: targetRepo,
          title: preview.title,
          body: preview.body,
          labels: preview.labels,
        };
      }
      return {
        ok: true,
        mode: 'dry_run',
        dryRun: true,
        redactions: validation.redactions,
        repo: null,
        title: validation.title,
        body: validation.body,
        labels,
        fallbackReason:
          'Remote GitHub submission is disabled (issueRepo is null); will record locally via IssueLogService.',
      };
    }

    let fallbackReason: string | undefined;
    if (targetRepo) {
      const availability = await this.githubIssueClient.checkAvailability();
      if (availability.available) {
        try {
          const created = await this.githubIssueClient.createIssue({
            repo: targetRepo,
            title: input.title,
            body: input.body,
            labels,
            dryRun: false,
          });
          if (created.ok) {
            return {
              ok: true,
              mode: 'github',
              dryRun: false,
              redactions: created.redactions,
              repo: targetRepo,
              title: created.title,
              body: created.body,
              labels: created.labels,
              ...(created.number !== undefined ? { number: created.number } : {}),
              ...(created.url ? { url: created.url } : {}),
            };
          }
          if (created.blocked) {
            return {
              ok: false,
              mode: 'blocked',
              dryRun: false,
              blocked: true,
              ...(created.reason ? { reason: created.reason } : {}),
              ...(created.findings ? { findings: created.findings } : {}),
              redactions: created.redactions,
              repo: targetRepo,
              title: created.title,
              body: created.body,
              labels: created.labels,
            };
          }
          fallbackReason = created.reason ?? 'GitHub issue creation did not succeed.';
        } catch (err) {
          fallbackReason = err instanceof Error ? err.message : String(err);
        }
      } else {
        fallbackReason = availability.reason ?? 'GitHub CLI (`gh`) is unavailable.';
      }
    } else {
      fallbackReason = 'Remote GitHub issue submission is disabled (issueRepo is null).';
    }

    // Offline / gh-unavailable / remote-disabled fallback to local IssueLogService
    if (this.issueLog) {
      let resolvedSession: WorkSession | undefined;
      if (input.workSessionId) {
        try {
          resolvedSession = this.store.getWorkSessionById(input.workSessionId);
        } catch {
          resolvedSession = undefined;
        }
      } else if (input.sessionRef) {
        try {
          resolvedSession = this.workSessions.resolveWorkSessionOrThrow(input.sessionRef, {
            ...(input.domainSlug ? { domainSlug: input.domainSlug } : {}),
            archived: 'all',
          });
        } catch {
          resolvedSession = undefined;
        }
      }

      const localRecord = this.issueLog.recordIssue({
        title: validation.title,
        description: validation.body,
        category: input.category ?? 'improvement',
        severity: input.severity ?? 'medium',
        source: 'agent',
        tags: ['orc-issue', ...labels],
        ...(input.domainSlug ? { domainSlug: input.domainSlug } : {}),
        ...(resolvedSession
          ? { workSession: resolvedSession }
          : input.workSessionId
            ? { workSessionId: input.workSessionId }
            : {}),
        extraContext: {
          targetRepo,
          fallbackReason,
          redactions: validation.redactions,
        },
      });

      return {
        ok: true,
        mode: 'local_fallback',
        dryRun: false,
        fallbackReason,
        redactions: validation.redactions,
        repo: targetRepo,
        title: localRecord.title,
        body: validation.body,
        labels,
        localIssueId: localRecord.id,
        markdownPath: localRecord.markdownPath,
      };
    }

    return {
      ok: false,
      mode: 'unavailable',
      dryRun: false,
      reason: `${fallbackReason} Local IssueLogService is not configured.`,
      fallbackReason,
      redactions: validation.redactions,
      repo: targetRepo,
      title: validation.title,
      body: validation.body,
      labels,
    };
  }

  private mapIntentToCloseoutPreview(intent: CapabilityWriteIntent): CloseoutScopedWritePreview {
    return {
      intentId: intent.intentId,
      kind: intent.requiredForCloseout ? 'required_record' : 'optional_knowledge',
      destination: intent.destination,
      redactedDelta: intent.redactedPreview,
      requiredPermission: intent.requiredPermission,
      dedupeStatus: 'checked',
      status: intent.status,
      ...(intent.receipt ? { receipt: intent.receipt } : {}),
      ...(intent.jobRef ? { jobRef: intent.jobRef } : {}),
      ...(intent.lastError ? { error: intent.lastError } : {}),
    };
  }

  /**
   * Builds a scoped closeout preview for an optional knowledge publication candidate,
   * running a mandatory destination deduplication search first.
   * Per ADR 0024: a failed dedupe search leaves review pending (`dedupeStatus: 'search_failed'`).
   */
  async previewScopedCloseoutKnowledgeWrite(
    input: PreviewCloseoutKnowledgeWriteInput,
  ): Promise<CloseoutScopedWritePreview> {
    const query = (input.searchQuery?.trim() || input.title.trim()).slice(0, 120);
    let destination = input.sourceId?.trim() || 'default-kb';
    if (input.space?.trim()) {
      destination = `${destination}/${input.space.trim()}`;
    }

    let dedupeStatus: CloseoutDedupeStatus = 'checked';
    let dedupeDetail: string | undefined;

    try {
      const resolved = this.knowledge.resolveSource(input.sourceId, input.domainSlug);
      destination = input.space?.trim()
        ? `${resolved.id}/${input.space.trim()}`
        : resolved.id;
      const searchRes = await this.knowledge.search({
        sourceId: resolved.id,
        domainSlug: input.domainSlug,
        cwd: input.cwd,
        query: {
          query,
          ...(input.space?.trim() ? { space: input.space.trim() } : {}),
          limit: 5,
        },
      });
      if (searchRes.hits.length > 0) {
        dedupeStatus = 'duplicate_found';
        dedupeDetail = `Found ${searchRes.hits.length} existing candidate(s): ${searchRes.hits
          .slice(0, 3)
          .map((h) => h.docId || h.path)
          .join(', ')}`;
      }
    } catch (err) {
      dedupeStatus = 'search_failed';
      dedupeDetail = err instanceof Error ? err.message : String(err);
    }

    return {
      kind: 'optional_knowledge',
      destination,
      redactedDelta: buildRedactedWritePreview(`${input.title}: ${input.content}`),
      requiredPermission: `kb:${destination}:write`,
      dedupeStatus,
      ...(dedupeDetail ? { dedupeDetail } : {}),
      status: 'not_prepared',
    };
  }

  /**
   * Builds the ADR 0024 Stage 3 closeout status report separating verification,
   * required record delivery (missing receipt keeps closeout pending), and optional
   * knowledge publication (failures remain visible without undoing verification).
   */
  buildCloseoutStatusReport(
    input: BuildCloseoutStatusReportInput,
  ): CloseoutStatusReport & { readonly markdown: string } {
    const ws = this.workSessions.resolveWorkSessionOrThrow(input.sessionRef, {
      ...(input.domainSlug ? { domainSlug: input.domainSlug } : {}),
      archived: 'all',
    });
    const domain = this.store.getDomainById(ws.domainId) ?? this.domains.getActive();
    const intents = this.capabilities
      ? this.capabilities.listWriteIntents({ workSessionId: ws.id })
      : [];

    const requiredRecords: CloseoutScopedWritePreview[] = [
      ...intents
        .filter((i) => i.requiredForCloseout)
        .map((i) => this.mapIntentToCloseoutPreview(i)),
      ...(input.extraRequiredPreviews ?? []),
    ];
    const optionalKnowledge: CloseoutScopedWritePreview[] = [
      ...intents
        .filter((i) => !i.requiredForCloseout)
        .map((i) => this.mapIntentToCloseoutPreview(i)),
      ...(input.extraOptionalPreviews ?? []),
    ];

    const report = evaluateCloseoutStatusReport({
      workSessionId: ws.id,
      sessionCode: ws.code,
      domainSlug: domain.slug,
      verification: {
        passed: input.verificationPassed,
        ...(input.verificationSummary ? { summary: input.verificationSummary } : {}),
        ...(input.verificationCheckedAt ? { checkedAt: input.verificationCheckedAt } : {}),
      },
      requiredRecords,
      optionalKnowledge,
      ...(input.dedupeSearchFailed ? { dedupeSearchFailed: true } : {}),
      ...(input.dedupeSearchError ? { dedupeSearchError: input.dedupeSearchError } : {}),
    });

    return {
      ...report,
      markdown: formatCloseoutStatusMarkdown(report),
    };
  }

  /**
   * Proposes an external follow-up in the domain's bound `tracker/v1` destination:
   * resolves unambiguous project (never infers from title text), deduplicates against
   * existing tracker issues and local session links, and returns a redacted preview
   * awaiting separate explicit approval.
   */
  async proposeExternalFollowUp(
    input: ProposeExternalFollowUpInput,
  ): Promise<ExternalFollowUpProposal> {
    const ws = this.workSessions.resolveWorkSessionOrThrow(input.sessionRef, {
      ...(input.domainSlug ? { domainSlug: input.domainSlug } : {}),
      archived: 'all',
    });
    const domain = this.store.getDomainById(ws.domainId) ?? this.domains.getActive();
    const redactedTitle = buildRedactedWritePreview(input.title, 200);

    if (!this.capabilities) {
      return {
        ok: false,
        workSessionId: ws.id,
        sessionCode: ws.code,
        domainSlug: domain.slug,
        destination: `${domain.slug}:tracker`,
        redactedTitle,
        evidenceRef: input.evidenceRef,
        requiredPermission: 'capability:tracker.create',
        dedupeStatus: 'search_failed',
        existingMatches: [],
        existingLinks: [],
        detail: 'CapabilityService is not wired into PostCompletionService.',
      };
    }

    const resolved = this.capabilities.resolveTrackerBinding({
      domain: domain.slug,
      ...(input.project ? { project: input.project } : {}),
      operation: 'tracker.create',
      role: 'operator',
    });
    if (!resolved.ok) {
      return {
        ok: false,
        workSessionId: ws.id,
        sessionCode: ws.code,
        domainSlug: domain.slug,
        destination: `${domain.slug}:tracker`,
        redactedTitle,
        evidenceRef: input.evidenceRef,
        requiredPermission: 'capability:tracker.create',
        dedupeStatus: 'search_failed',
        existingMatches: [],
        existingLinks: [],
        detail: resolved.detail,
      };
    }

    const project = resolved.resolvedProject!;
    const existingLinks = this.capabilities.listTrackerLinks({ workSessionId: ws.id });
    const dupCheck = await this.capabilities.trackerFindDuplicates({
      domain: domain.slug,
      project,
      title: redactedTitle,
      role: 'operator',
    });
    if (!dupCheck.ok) {
      return {
        ok: false,
        workSessionId: ws.id,
        sessionCode: ws.code,
        domainSlug: domain.slug,
        project,
        destination: `${resolved.bindingKey}/${project}`,
        redactedTitle,
        evidenceRef: input.evidenceRef,
        requiredPermission: `capability:${resolved.providerId}:tracker.create`,
        dedupeStatus: 'search_failed',
        existingMatches: [],
        existingLinks,
        detail: dupCheck.detail,
      };
    }

    const hasDup = dupCheck.matches.length > 0;
    return {
      ok: true,
      workSessionId: ws.id,
      sessionCode: ws.code,
      domainSlug: domain.slug,
      project,
      destination: `${resolved.bindingKey}/${project}`,
      redactedTitle,
      evidenceRef: input.evidenceRef,
      requiredPermission: `capability:${resolved.providerId}:tracker.create`,
      dedupeStatus: hasDup ? 'duplicate_found' : 'checked',
      existingMatches: dupCheck.matches,
      existingLinks,
      ...(hasDup
        ? {
            detail: `Found ${dupCheck.matches.length} potential duplicate(s): ${dupCheck.matches.map((m) => m.ref).join(', ')}`,
          }
        : {}),
    };
  }

  /**
   * Creates an external follow-up ONLY with separate explicit human approval, links the
   * resulting opaque scoped ref to the WorkSession, and keeps local session completion
   * strictly independent of external issue state.
   */
  async createApprovedExternalFollowUp(
    input: CreateApprovedExternalFollowUpInput,
  ): Promise<TrackerCreateServiceResult> {
    const ws = this.workSessions.resolveWorkSessionOrThrow(input.sessionRef, {
      ...(input.domainSlug ? { domainSlug: input.domainSlug } : {}),
      archived: 'all',
    });
    const domain = this.store.getDomainById(ws.domainId) ?? this.domains.getActive();
    if (!this.capabilities) {
      return {
        ok: false,
        reason: 'unsupported',
        detail: 'CapabilityService is not wired into PostCompletionService.',
      };
    }
    return this.capabilities.trackerCreate({
      domain: domain.slug,
      ...(input.project ? { project: input.project } : {}),
      title: input.title,
      evidenceRef: input.evidenceRef,
      ...(input.operationId ? { operationId: input.operationId } : {}),
      authorization: input.authorization,
      workSessionId: ws.id,
      sessionCode: ws.code,
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      ...(input.machineId ? { machineId: input.machineId } : {}),
      role: 'operator',
    });
  }

  getSanitizedConfigSnapshot(): Record<string, unknown> {
    const cfg = this.getConfig();
    return {
      showDoneQuickActions: cfg.showDoneQuickActions,
      issueRepo: cfg.issueRepo ?? null,
      hooks: cfg.hooks,
    };
  }
}

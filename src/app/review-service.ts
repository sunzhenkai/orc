import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { HarnessEvent, HarnessSlashCommand } from 'harnix';
import {
  buildAcpNativeReviewSystemPrompt,
  listSupportedNativeReviewCommands,
  resolveAcpNativeReviewCommand,
} from '../adapters/acp/acp-review.js';
import {
  createReadonlyReviewTools,
  inspectGitRepo,
  loadReviewDiffSnapshot,
  previewGitReview,
  REVIEW_READONLY_TOOL_NAMES,
} from '../adapters/git/git-review-adapter.js';
import type { AgentExecutionPort } from '../adapters/harnix/bridge.js';
import { resolveOrcHome } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  buildBuiltinReviewPrompts,
  buildReviewChangeName,
  countReviewPriorities,
  DEFAULT_REVIEW_PREFERENCES,
  findMissingReviewEvidence,
  normalizeReviewPreferences,
  parseReviewEngineStrict,
  parseReviewModelOutput,
  renderReviewFullMarkdown,
  renderReviewSummaryMarkdown,
  updateReviewIndexMarkdown,
  type AcpReviewDiscoverySource,
  type GitReviewInspection,
  type GitReviewPreview,
  type ReviewEngine,
  type ReviewPreferences,
  type ReviewReport,
  type ReviewReportMeta,
  type ReviewSavedFiles,
  type ReviewScopeMode,
} from '../domain/review.js';
import {
  isReadOnlyRole,
  isSingleBindingRoleId,
  parseRoleAssignReference,
  type RoleId,
} from '../domain/roles.js';
import type { RuntimeErrorLogger } from './issue-log-service.js';
import { executeBridgeWithPermissionRecovery } from './permission-recovery.js';
import type { PromptService } from './prompt-service.js';
import {
  formatBinding,
  type AgentBinding,
  type Domain,
  type ReasoningEffort,
} from '../domain/types.js';
import type { AgentService, ResolvedExecutionConfig } from './agent-service.js';
import type { DomainService } from './domain-service.js';
import {
  resolveMutationScope,
  type MutationScope,
  type MutationScopeOptions,
} from './mutation-scope.js';
import type { RoleService } from './role-service.js';

const REVIEW_PREFERENCES_KEY = 'review_preferences';

export class ReviewDisambiguationError extends Error {
  readonly code = 'REVIEW_SCOPE_AMBIGUOUS' as const;

  constructor(readonly inspection: GitReviewInspection) {
    super(
      `Both uncommitted working-tree changes (${inspection.dirtyPaths.length} item(s)) and ${inspection.aheadOfDefault} commit(s) ahead of '${inspection.comparisonRef}' exist. ` +
        `Choose one explicitly: '--uncommitted' or '--branch' (refusing to silently merge both diffs).`,
    );
    this.name = 'ReviewDisambiguationError';
  }
}

export class ReviewEmptyScopeError extends Error {
  readonly code = 'REVIEW_NOTHING_TO_REVIEW' as const;

  constructor(
    message: string,
    readonly inspection?: GitReviewInspection,
    readonly preview?: GitReviewPreview,
  ) {
    super(message);
    this.name = 'ReviewEmptyScopeError';
  }
}

export interface AcpReviewCapabilityEntry {
  readonly acpAgentId: string;
  readonly enabled: boolean;
  readonly probed: boolean;
  readonly supported: boolean;
  readonly supportedCommands: readonly string[];
  readonly advertisedCommands: readonly string[];
  readonly discoverySource: AcpReviewDiscoverySource;
  readonly note?: string;
  readonly error?: string;
}

export interface ActiveReviewEntry {
  readonly id: string;
  readonly domainId: string;
  readonly workSessionId?: string;
  readonly parentSessionId?: string;
  readonly roleId: RoleId;
  readonly bindingLabel?: string;
  readonly startedAt: number;
}

export interface RunReviewOptions {
  readonly domainSlug?: string;
  readonly cwd?: string;
  readonly workSessionId?: string;
  readonly parentSessionId?: string;
  readonly mode?: ReviewScopeMode;
  readonly commit?: string;
  readonly fromRef?: string;
  readonly toRef?: string;
  readonly exclude?: readonly string[];
  readonly engine?: ReviewEngine;
  readonly agentSpec?: string;
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly activeBinding?: AgentBinding;
  readonly liveAcpCommands?: readonly HarnessSlashCommand[];
  readonly liveAcpAgentId?: string;
  readonly contextNote?: string;
  readonly save?: boolean;
  readonly saveDir?: string;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void | Promise<void>;
  readonly onProgress?: (stage: string) => void;
  readonly onStateChanged?: () => void;
}

export interface ReviewServiceOptions {
  readonly orcHome?: string;
  readonly issueLog?: RuntimeErrorLogger;
  readonly prompts?: PromptService;
}

function isoDateLocal(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function localTimeStampCompact(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${hh}${mm}${ss}`;
}

function slugifyRepoDirName(repoName: string): string {
  const cleaned = repoName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/gu, '-')
    .replace(/^[.-]+|[.-]+$/gu, '');
  return cleaned || 'repo';
}

const ACP_REVIEW_SAFETY_TAIL = [
  'Strict review safety guardrails:',
  '- Perform a read-only code review only. NEVER edit files, NEVER run git checkout/stash/reset/commit/push, and NEVER post remote PR/MR comments.',
  '- When reporting findings, include file path, line numbers, severity/priority (P0-P3), concrete trigger conditions, and evidence.',
].join('\n');

const BUILTIN_REVIEW_SAFETY_TAIL = [
  'Strict read-only & output format contract (MANDATORY):',
  '- Strict read-only boundary: NEVER modify files, NEVER run git checkout/stash/reset/commit/push, and NEVER fabricate file contents or line numbers.',
  '- ALWAYS end with ONE valid fenced ```json code block matching: {"status":"complete","message":"...","comments":[{"path":"...","start_line":10,"end_line":15,"priority":"P0|P1|P2|P3","category":"bug|security|performance|maintainability|style|test|docs","title":"...","content":"...","evidence":{"level":"reproduced|traced|unconfirmed","detail":"..."}}],"warnings":["[verified] ... (required when comments is empty)"]}.',
].join('\n');

export class ReviewService {
  private readonly orcHome: string | undefined;
  private readonly issueLog: RuntimeErrorLogger | undefined;
  private readonly prompts: PromptService | undefined;
  private readonly activeReviews = new Map<string, ActiveReviewEntry>();

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly roles: RoleService,
    private readonly bridge: AgentExecutionPort,
    options?: ReviewServiceOptions,
  ) {
    this.orcHome = options?.orcHome;
    this.issueLog = options?.issueLog;
    this.prompts = options?.prompts;
  }

  listActiveReviews(filter?: {
    readonly domainId?: string;
    readonly workSessionId?: string;
  }): readonly ActiveReviewEntry[] {
    const out: ActiveReviewEntry[] = [];
    for (const entry of this.activeReviews.values()) {
      if (filter?.domainId && entry.domainId !== filter.domainId) continue;
      if (filter?.workSessionId && entry.workSessionId !== filter.workSessionId) continue;
      out.push(entry);
    }
    return out;
  }

  getActiveReviewCount(): number {
    return this.activeReviews.size;
  }

  getPreferences(): ReviewPreferences {
    const raw = this.store.getSetting<unknown>(REVIEW_PREFERENCES_KEY);
    return normalizeReviewPreferences(raw);
  }

  getEffectivePreferences(domainOrSlug?: Domain | string): ReviewPreferences {
    const base = this.getPreferences();
    let domain: Domain | undefined;
    if (typeof domainOrSlug === 'object' && domainOrSlug !== null) {
      domain = this.domains.getById(domainOrSlug.id) ?? domainOrSlug;
    } else if (typeof domainOrSlug === 'string' && domainOrSlug.trim()) {
      domain = this.domains.resolve(domainOrSlug);
    } else {
      domain = this.domains.getActive();
    }
    const override = domain?.policy?.review;
    if (!override) return base;
    const effectiveEngine =
      override.engine !== undefined
        ? normalizeReviewPreferences({ defaultEngine: override.engine }).defaultEngine
        : base.defaultEngine;
    return {
      ...(effectiveEngine ? { defaultEngine: effectiveEngine } : {}),
      saveByDefault: override.saveByDefault ?? base.saveByDefault ?? false,
    };
  }

  updateScopedPreferences(
    patch: {
      readonly defaultEngine?: ReviewEngine | null;
      readonly saveByDefault?: boolean;
    },
    scopeOpts?: MutationScopeOptions,
  ): {
    readonly scope: MutationScope;
    readonly preferences: ReviewPreferences;
    readonly domain?: Domain;
  } {
    const scope = resolveMutationScope(this.domains, scopeOpts);
    if (scope.kind === 'domain') {
      const reviewPatch: {
        engine?: string | null;
        saveByDefault?: boolean | null;
      } = {};
      if (patch.defaultEngine === null) {
        reviewPatch.engine = null;
      } else if (patch.defaultEngine !== undefined) {
        reviewPatch.engine = parseReviewEngineStrict(patch.defaultEngine);
      }
      if (patch.saveByDefault !== undefined) {
        reviewPatch.saveByDefault = patch.saveByDefault;
      }
      const updated = this.domains.updatePolicy(scope.domain.slug, {
        review: reviewPatch,
      });
      return {
        scope: { kind: 'domain', domain: updated },
        preferences: this.getEffectivePreferences(updated),
        domain: updated,
      };
    }

    const current = this.getPreferences();
    const nextEngine =
      patch.defaultEngine === null
        ? undefined
        : patch.defaultEngine !== undefined
          ? parseReviewEngineStrict(patch.defaultEngine)
          : current.defaultEngine;
    const nextSave =
      patch.saveByDefault !== undefined ? patch.saveByDefault : current.saveByDefault ?? false;
    const next: ReviewPreferences = {
      ...(nextEngine ? { defaultEngine: nextEngine } : {}),
      saveByDefault: nextSave,
    };
    this.store.setSetting(REVIEW_PREFERENCES_KEY, next);
    return { scope, preferences: next };
  }

  updatePreferences(
    patch: {
      readonly defaultEngine?: ReviewEngine | null;
      readonly saveByDefault?: boolean;
    },
    scopeOpts?: MutationScopeOptions,
  ): ReviewPreferences {
    return this.updateScopedPreferences(patch, scopeOpts).preferences;
  }

  resetScopedPreferences(scopeOpts?: MutationScopeOptions): {
    readonly scope: MutationScope;
    readonly preferences: ReviewPreferences;
    readonly domain?: Domain;
  } {
    const scope = resolveMutationScope(this.domains, scopeOpts);
    if (scope.kind === 'domain') {
      const updated = this.domains.updatePolicy(scope.domain.slug, {
        review: { engine: null, saveByDefault: null },
      });
      return {
        scope: { kind: 'domain', domain: updated },
        preferences: this.getEffectivePreferences(updated),
        domain: updated,
      };
    }
    const next: ReviewPreferences = { ...DEFAULT_REVIEW_PREFERENCES };
    this.store.setSetting(REVIEW_PREFERENCES_KEY, next);
    return { scope, preferences: next };
  }

  resetPreferences(scopeOpts?: MutationScopeOptions): ReviewPreferences {
    return this.resetScopedPreferences(scopeOpts).preferences;
  }

  async inspect(options?: {
    readonly domainSlug?: string;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
  }): Promise<GitReviewInspection> {
    const domain = this.domains.resolve(options?.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options?.cwd);
    return inspectGitRepo(cwd, options?.signal);
  }

  async preview(options: {
    readonly domainSlug?: string;
    readonly cwd?: string;
    readonly mode: ReviewScopeMode;
    readonly commit?: string;
    readonly fromRef?: string;
    readonly toRef?: string;
    readonly exclude?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<GitReviewPreview> {
    const domain = this.domains.resolve(options.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options.cwd);
    return previewGitReview(
      cwd,
      {
        mode: options.mode,
        ...(options.commit ? { commit: options.commit } : {}),
        ...(options.fromRef ? { fromRef: options.fromRef } : {}),
        ...(options.toRef ? { toRef: options.toRef } : {}),
        ...(options.exclude ? { exclude: options.exclude } : {}),
      },
      options.signal,
    );
  }

  /**
   * Lists native ACP review capabilities for one specified ACP agent or all configured ACP agents.
   * Uses live/cached commands first and probes on-demand when `probe` is true (default).
   */
  async probeAcpCapabilities(options?: {
    readonly domainSlug?: string;
    readonly cwd?: string;
    readonly acpAgentId?: string;
    readonly liveAcpAgentId?: string;
    readonly liveAcpCommands?: readonly HarnessSlashCommand[];
    readonly probe?: boolean;
    readonly skipCache?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<readonly AcpReviewCapabilityEntry[]> {
    const domain = this.domains.resolve(options?.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options?.cwd);
    const settings = this.agents.getHarnixSettings();
    const targetIds = options?.acpAgentId
      ? [options.acpAgentId]
      : Object.keys(settings.acp.agents).sort();

    const shouldProbe = options?.probe !== false;
    const results: AcpReviewCapabilityEntry[] = [];

    for (const id of targetIds) {
      const entry = settings.acp.agents[id];
      if (!entry) {
        results.push({
          acpAgentId: id,
          enabled: false,
          probed: false,
          supported: false,
          supportedCommands: [],
          advertisedCommands: [],
          discoverySource: 'none',
          error: `ACP agent '${id}' is not configured. Run 'orc agent discover --sync'.`,
        });
        continue;
      }
      if (!entry.enabled) {
        results.push({
          acpAgentId: id,
          enabled: false,
          probed: false,
          supported: false,
          supportedCommands: [],
          advertisedCommands: [],
          discoverySource: 'none',
          error: `ACP agent '${id}' is disabled.`,
        });
        continue;
      }

      let commands: readonly HarnessSlashCommand[] | undefined;
      let discoveryHint: 'live_commands' | 'probed_commands' | 'none' = 'none';
      let probed = false;
      let probeError: string | undefined;

      if (
        !options?.skipCache &&
        options?.liveAcpAgentId === id &&
        options.liveAcpCommands &&
        options.liveAcpCommands.length > 0
      ) {
        commands = options.liveAcpCommands;
        discoveryHint = 'live_commands';
      } else if (!options?.skipCache) {
        const cached = this.bridge.getCachedAcpCommands?.(id);
        if (cached && cached.length > 0) {
          commands = cached;
          discoveryHint = 'live_commands';
        }
      }

      if (!commands && shouldProbe && this.bridge.probeAcpCommands) {
        probed = true;
        const probeRes = await this.bridge.probeAcpCommands({
          settings,
          acpAgentId: id,
          cwd,
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.skipCache ? { skipCache: true } : {}),
        });
        if (probeRes.ok) {
          commands = probeRes.commands;
          discoveryHint = probeRes.commands.length > 0 ? 'probed_commands' : 'none';
        } else {
          probeError = probeRes.message;
        }
      }

      const cap = listSupportedNativeReviewCommands(id, commands, discoveryHint);
      results.push({
        acpAgentId: id,
        enabled: true,
        probed,
        supported: cap.supportedCommands.length > 0,
        supportedCommands: cap.supportedCommands,
        advertisedCommands: cap.advertisedNames,
        discoverySource: cap.discoverySource,
        ...(cap.note ? { note: cap.note } : {}),
        ...(probeError ? { error: probeError } : {}),
      });
    }

    return results;
  }

  private resolveTargetExecution(
    domain: Domain,
    options: Pick<
      RunReviewOptions,
      'agentSpec' | 'model' | 'reasoningEffort' | 'activeBinding'
    >,
  ): {
    readonly resolved: ResolvedExecutionConfig;
    readonly effectiveReasoningEffort?: ReasoningEffort;
    readonly effectiveRoleId: RoleId;
  } {
    let overrideBinding: AgentBinding | undefined;
    let roleReasoningEffort: ReasoningEffort | undefined;
    let effectiveRoleId: RoleId = 'reviewer';

    if (options.agentSpec?.trim()) {
      const spec = options.agentSpec.trim();
      const cleanedSpec = spec.toLowerCase();
      const rawRoleCandidate = cleanedSpec.startsWith('role:')
        ? cleanedSpec.slice(5).trim()
        : cleanedSpec.startsWith('@')
          ? cleanedSpec.slice(1).trim()
          : undefined;
      const roleRef =
        parseRoleAssignReference(spec) ??
        (rawRoleCandidate &&
        isSingleBindingRoleId(rawRoleCandidate) &&
        isReadOnlyRole(rawRoleCandidate)
          ? rawRoleCandidate
          : undefined);
      if (roleRef) {
        effectiveRoleId = roleRef;
        const roleExec = this.roles.resolveRoleExecution(roleRef, {
          domain,
          callerPermissionMode: 'readonly',
        });
        overrideBinding = {
          ...roleExec.binding,
          ...(options.model?.trim() ? { model: options.model.trim() } : {}),
          permissionMode: 'readonly',
        };
        roleReasoningEffort = roleExec.effectiveReasoningEffort;
      } else {
        const parsed = this.agents.resolveBindingOrPresetSpec(spec, {
          ...(options.model?.trim() ? { model: options.model.trim() } : {}),
          permissionMode: 'readonly',
          ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        });
        overrideBinding = parsed.binding;
      }
    } else {
      const scenarioExec = this.roles.resolveScenarioExecution('review', {
        domain,
        callerPermissionMode: 'readonly',
        onWarning: (msg) => {
          this.issueLog?.recordRuntimeError({
            level: 'warn',
            source: 'other',
            code: 'REVIEW_INVALID_SCENARIO_ROLE',
            message: msg,
            domainSlug: domain.slug,
          });
        },
      });
      if (scenarioExec.roleId !== 'council') {
        effectiveRoleId = scenarioExec.roleId;
      }
      if (!scenarioExec.inherited) {
        overrideBinding = {
          ...scenarioExec.binding,
          ...(options.model?.trim() ? { model: options.model.trim() } : {}),
          permissionMode: 'readonly',
        };
        roleReasoningEffort = scenarioExec.effectiveReasoningEffort;
      } else if (options.activeBinding) {
        overrideBinding = {
          ...options.activeBinding,
          ...(options.model?.trim() ? { model: options.model.trim() } : {}),
          permissionMode: 'readonly',
        };
      } else if (options.model?.trim()) {
        const fallback = this.agents.resolveBinding({
          domain,
          permissionModeOverride: 'readonly',
        });
        overrideBinding = {
          ...fallback.binding,
          model: options.model.trim(),
          permissionMode: 'readonly',
        };
      }
    }

    const resolved = this.agents.resolveBinding({
      domain,
      ...(overrideBinding ? { overrideBinding } : {}),
      permissionModeOverride: 'readonly',
    });

    const effectiveReasoningEffort =
      options.reasoningEffort ??
      resolved.binding.reasoningEffort ??
      roleReasoningEffort;

    return {
      resolved: {
        ...resolved,
        binding: {
          ...resolved.binding,
          permissionMode: 'readonly',
          ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
        },
      },
      ...(effectiveReasoningEffort ? { effectiveReasoningEffort } : {}),
      effectiveRoleId,
    };
  }

  private async allocateReportDir(
    saveRoot: string,
    date: string,
    changeName: string,
  ): Promise<string> {
    const dateDir = path.join(saveRoot, date);
    await fs.mkdir(dateDir, { recursive: true });
    const baseName = `${changeName}-${localTimeStampCompact()}`;
    for (let seq = 1; seq <= 999; seq += 1) {
      const dirName = seq === 1 ? baseName : `${baseName}-${seq}`;
      const candidate = path.join(dateDir, dirName);
      try {
        await fs.mkdir(candidate);
        return candidate;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          continue;
        }
        throw err;
      }
    }
    const fallback = path.join(dateDir, `${baseName}-${crypto.randomUUID().slice(0, 6)}`);
    await fs.mkdir(fallback, { recursive: true });
    return fallback;
  }

  private async persistReport(
    report: ReviewReport,
    saveRoot: string,
  ): Promise<ReviewSavedFiles> {
    const outDir = await this.allocateReportDir(saveRoot, report.meta.date, report.meta.changeName);

    const rawPath = path.join(outDir, 'raw.json');
    const reviewPath = path.join(outDir, 'review.md');
    const summaryPath = path.join(outDir, 'summary.md');
    const indexPath = path.join(saveRoot, 'INDEX.md');

    const relToRepo = (abs: string): string => {
      const rel = path.relative(report.meta.gitRoot, abs);
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
        ? rel.split(path.sep).join('/')
        : abs;
    };

    const reviewRelDisplay = relToRepo(reviewPath);
    const savedFiles: ReviewSavedFiles = {
      outDir: relToRepo(outDir),
      reviewPath: reviewRelDisplay,
      summaryPath: relToRepo(summaryPath),
      rawPath: relToRepo(rawPath),
      indexPath: relToRepo(indexPath),
    };
    const reportWithFiles: ReviewReport = { ...report, savedFiles };
    const fullMd = renderReviewFullMarkdown(reportWithFiles);
    const summaryMd = renderReviewSummaryMarkdown(reportWithFiles, reviewRelDisplay);

    await fs.writeFile(rawPath, `${JSON.stringify(reportWithFiles, null, 2)}\n`, 'utf8');
    await fs.writeFile(reviewPath, fullMd, 'utf8');
    await fs.writeFile(summaryPath, summaryMd, 'utf8');

    let existingIndex: string | undefined;
    try {
      existingIndex = await fs.readFile(indexPath, 'utf8');
    } catch {
      existingIndex = undefined;
    }
    const indexDocRel = `${report.meta.date}/${path.basename(outDir)}/review.md`;
    const nextIndex = updateReviewIndexMarkdown(existingIndex, reportWithFiles, indexDocRel);
    await fs.writeFile(indexPath, nextIndex, 'utf8');

    return savedFiles;
  }

  async runReview(options: RunReviewOptions = {}): Promise<ReviewReport> {
    const startedAt = Date.now();
    const domain = this.domains.resolve(options.domainSlug);
    const cwd = this.domains.resolveCwd(domain, options.cwd);
    const activeReviewId = `rev_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const reviewRoleId: RoleId =
      (options.agentSpec ? parseRoleAssignReference(options.agentSpec) : undefined) ?? 'reviewer';
    this.activeReviews.set(activeReviewId, {
      id: activeReviewId,
      domainId: domain.id,
      ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
      ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
      roleId: reviewRoleId,
      startedAt,
    });
    options.onStateChanged?.();

    try {
    options.onProgress?.('Inspecting git repository…');
    const inspection = await inspectGitRepo(cwd, options.signal);

    let mode: ReviewScopeMode;
    if (options.mode) {
      mode = options.mode;
    } else if (options.commit) {
      mode = 'commit';
    } else if (options.fromRef || options.toRef) {
      mode = 'range';
    } else if (inspection.recommendation === 'ask') {
      throw new ReviewDisambiguationError(inspection);
    } else if (inspection.recommendation === 'nothing') {
      throw new ReviewEmptyScopeError(
        `Nothing to review in '${inspection.repoName}' (${inspection.reason}). Specify --commit <sha> or --from <ref> --to <ref>.`,
        inspection,
      );
    } else {
      mode = inspection.recommendation;
    }

    options.onProgress?.(`Previewing ${mode} changes…`);
    const preview = await previewGitReview(
      inspection.gitRoot,
      {
        mode,
        inspection,
        ...(options.commit ? { commit: options.commit } : {}),
        ...(options.fromRef ? { fromRef: options.fromRef } : {}),
        ...(options.toRef ? { toRef: options.toRef } : {}),
        ...(options.exclude ? { exclude: options.exclude } : {}),
      },
      options.signal,
    );

    if (preview.reviewableFiles.length === 0) {
      const excludedNote =
        preview.excludedFiles.length > 0
          ? ` (${preview.excludedFiles.length} file(s) excluded as lockfile/binary/generated)`
          : '';
      throw new ReviewEmptyScopeError(
        `No reviewable files in '${preview.repoName}' for scope '${preview.mode}'${excludedNote}.`,
        inspection,
        preview,
      );
    }

    const prefs = this.getEffectivePreferences(domain);
    const engine: ReviewEngine = options.engine ?? prefs.defaultEngine ?? 'builtin';
    const { resolved, effectiveReasoningEffort, effectiveRoleId } = this.resolveTargetExecution(
      domain,
      options,
    );
    const curActiveReview = this.activeReviews.get(activeReviewId);
    if (curActiveReview) {
      this.activeReviews.set(activeReviewId, {
        ...curActiveReview,
        bindingLabel: formatBinding(resolved.binding),
      });
      options.onStateChanged?.();
    }
    const date = isoDateLocal();
    const changeName = buildReviewChangeName({
      repoName: preview.repoName,
      mode: preview.mode,
      branch: preview.branch,
      ...(preview.commit ? { commit: preview.commit } : {}),
      ...(preview.fromRef ? { fromRef: preview.fromRef } : {}),
      ...(preview.toRef ? { toRef: preview.toRef } : {}),
    });

    const meta: ReviewReportMeta = {
      repo: preview.repoName,
      gitRoot: preview.gitRoot,
      mode: preview.mode,
      date,
      changeName,
      branch: preview.branch,
      defaultBranch: preview.defaultBranch,
      comparisonRef: preview.comparisonRef,
      ...(preview.fromRef ? { from: preview.fromRef } : {}),
      ...(preview.toRef ? { to: preview.toRef } : {}),
      ...(preview.mergeBase ? { mergeBase: preview.mergeBase } : {}),
      ...(preview.commit ? { commit: preview.commit } : {}),
      guidelines: preview.guidelines,
      reviewableFiles: preview.summary.reviewable,
      excludedFiles: preview.summary.excluded,
      insertions: preview.summary.insertions,
      deletions: preview.summary.deletions,
      ...(options.contextNote?.trim() ? { contextNote: options.contextNote.trim() } : {}),
    };

    const sessionId = `review_${engine}_${crypto.randomUUID().slice(0, 12)}`;
    let rawOutput = '';
    let acpCommand: string | undefined;
    let acpDiscoverySource: AcpReviewDiscoverySource | undefined;
    const extraWarnings: string[] = [];

    try {
      if (engine === 'acp') {
        if (resolved.binding.harnessKind !== 'acp' || !resolved.binding.acpAgentId) {
          throw new Error(
            `ACP native review requires an ACP agent, but resolved target is '${resolved.agentRef}'. ` +
              `Pass '--agent acp:<id>' (or a preset pointing to an ACP agent), or use '--engine builtin'.`,
          );
        }
        const acpAgentId = resolved.binding.acpAgentId;

        options.onProgress?.(`Checking ACP native review commands for ${acpAgentId}…`);
        let advertisedCommands: readonly HarnessSlashCommand[] | undefined;
        let discoveryHint: 'live_commands' | 'probed_commands' | 'none' = 'none';

        if (
          options.liveAcpAgentId === acpAgentId &&
          options.liveAcpCommands &&
          options.liveAcpCommands.length > 0
        ) {
          advertisedCommands = options.liveAcpCommands;
          discoveryHint = 'live_commands';
        } else {
          const cached = this.bridge.getCachedAcpCommands?.(acpAgentId);
          if (cached && cached.length > 0) {
            advertisedCommands = cached;
            discoveryHint = 'live_commands';
          } else if (this.bridge.probeAcpCommands) {
            const probeRes = await this.bridge.probeAcpCommands({
              settings: resolved.settings,
              acpAgentId,
              cwd: preview.gitRoot,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            if (probeRes.ok) {
              advertisedCommands = probeRes.commands;
              discoveryHint = probeRes.commands.length > 0 ? 'probed_commands' : 'none';
            } else if (probeRes.message) {
              extraWarnings.push(`ACP command probe warning (${acpAgentId}): ${probeRes.message}`);
            }
          }
        }

        const resolution = resolveAcpNativeReviewCommand({
          acpAgentId,
          ...(advertisedCommands ? { advertisedCommands } : {}),
          discoverySourceHint: discoveryHint,
          preview,
          ...(options.contextNote ? { contextNote: options.contextNote } : {}),
        });

        if (!resolution.supported || !resolution.invocation) {
          throw new Error(
            resolution.reason ??
              `ACP agent '${acpAgentId}' does not support native review. Use '--engine builtin' instead.`,
          );
        }

        acpCommand = resolution.commandName;
        acpDiscoverySource = resolution.discoverySource;
        if (resolution.note) {
          extraWarnings.push(resolution.note);
        }

        const acpReviewSystemPrompt = this.composeReviewSystemPrompt({
          domain,
          roleId: effectiveRoleId,
          basePrompt: buildAcpNativeReviewSystemPrompt(preview),
          ...(options.contextNote ? { contextNote: options.contextNote } : {}),
          safetyTail: ACP_REVIEW_SAFETY_TAIL,
        });

        options.onProgress?.(`Running ACP native ${resolution.commandName} via ${acpAgentId}…`);
        const response = await executeBridgeWithPermissionRecovery(
          this.bridge,
          {
            sessionId,
            cwd: preview.gitRoot,
            input: resolution.invocation,
            systemPrompt: acpReviewSystemPrompt,
            binding: resolved.binding,
            settings: resolved.settings,
            ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
            ...(domain.envPassthrough ? { extraEnvPassthrough: domain.envPassthrough } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.onEvent ? { onEvent: options.onEvent } : {}),
          },
          {
            ...(this.issueLog ? { issueLog: this.issueLog } : {}),
            domainSlug: domain.slug,
            ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
            agentRef: resolved.agentRef,
          },
        );
        rawOutput = response.result.text;
        extraWarnings.push(...response.warnings);
      } else {
        // builtin engine (works on native / pi / acp in strict readonly isolation)
        options.onProgress?.('Loading diff snapshot & repository guidelines…');
        const snapshot = await loadReviewDiffSnapshot(preview, undefined, options.signal);
        const useReadonlyGitTools =
          resolved.binding.harnessKind === 'native' || resolved.binding.harnessKind === 'pi';
        const extraTools = useReadonlyGitTools
          ? createReadonlyReviewTools(preview.gitRoot, preview)
          : undefined;
        const { systemPrompt: baseReviewSystemPrompt, userPrompt } = buildBuiltinReviewPrompts(
          snapshot,
          {
            ...(options.contextNote ? { contextNote: options.contextNote } : {}),
            hasReadonlyGitTools: useReadonlyGitTools,
          },
        );
        const systemPrompt = this.composeReviewSystemPrompt({
          domain,
          roleId: effectiveRoleId,
          basePrompt: baseReviewSystemPrompt,
          safetyTail: BUILTIN_REVIEW_SAFETY_TAIL,
        });

        if (snapshot.diffTruncated) {
          extraWarnings.push(
            `Inline diff truncated (${snapshot.diffTotalBytes} bytes total); remaining files require on-demand inspection.`,
          );
        }
        if (preview.guidelines.length === 0) {
          extraWarnings.push(
            'Tip: add a concise AGENTS.md or CLAUDE.md in repo root so future reviews enforce project-specific guardrails.',
          );
        }

        options.onProgress?.(`Running builtin review via ${resolved.agentRef}…`);
        const response = await executeBridgeWithPermissionRecovery(
          this.bridge,
          {
            sessionId,
            cwd: preview.gitRoot,
            input: userPrompt,
            systemPrompt,
            binding: resolved.binding,
            settings: resolved.settings,
            ...(resolved.provider ? { provider: resolved.provider } : {}),
            ...(extraTools ? { extraTools } : {}),
            ...(useReadonlyGitTools
              ? {
                  toolTierResolver: (name) =>
                    REVIEW_READONLY_TOOL_NAMES.has(name) ? 'readonly' : undefined,
                }
              : {}),
            ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
            ...(domain.envPassthrough ? { extraEnvPassthrough: domain.envPassthrough } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.onEvent ? { onEvent: options.onEvent } : {}),
          },
          {
            ...(this.issueLog ? { issueLog: this.issueLog } : {}),
            domainSlug: domain.slug,
            ...(options.workSessionId ? { workSessionId: options.workSessionId } : {}),
            agentRef: resolved.agentRef,
          },
        );
        rawOutput = response.result.text;
        extraWarnings.push(...response.warnings);
      }
    } finally {
      await this.bridge.closeSession(sessionId).catch(() => {});
    }

    const isEmptyOutput = rawOutput.trim().length === 0;
    const parsed = parseReviewModelOutput(rawOutput, engine);
    const allWarnings = [
      ...new Set([
        ...parsed.warnings,
        ...extraWarnings,
        ...(isEmptyOutput ? ['Review engine returned empty output.'] : []),
      ]),
    ];
    const counts = countReviewPriorities(parsed.findings);
    const missingEvidence = findMissingReviewEvidence(parsed.findings);

    if (
      !isEmptyOutput &&
      engine === 'builtin' &&
      parsed.structuredParsed &&
      parsed.findings.length === 0 &&
      !allWarnings.some((w) => w.includes('[verified]'))
    ) {
      allWarnings.push(
        'Reviewer reported 0 findings without listing [verified] cross-file checks; double-check critical paths if high risk.',
      );
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const message = isEmptyOutput
      ? `${engine} review${acpCommand ? ` (${acpCommand})` : ''}: empty output from review engine`
      : (parsed.message ??
        `${engine} review${acpCommand ? ` (${acpCommand})` : ''}: ${parsed.findings.length} finding(s) across ${preview.summary.reviewable} file(s)`);

    let report: ReviewReport = {
      engine,
      ...(acpCommand ? { acpCommand } : {}),
      ...(acpDiscoverySource ? { acpDiscoverySource } : {}),
      status: isEmptyOutput ? 'empty' : 'complete',
      sessionId,
      agentRef: resolved.agentRef,
      ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
      ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
      meta,
      summary: {
        filesReviewed: preview.summary.reviewable,
        findings: parsed.findings.length,
        counts,
        missingEvidence,
        durationMs,
      },
      findings: parsed.findings,
      warnings: allWarnings,
      message,
      rawOutput,
      structuredParsed: !isEmptyOutput && parsed.structuredParsed,
      explicitNoFindings: !isEmptyOutput && parsed.explicitNoFindings,
    };

    const shouldSave = options.save ?? prefs.saveByDefault ?? false;
    if (shouldSave) {
      const saveRoot = options.saveDir?.trim()
        ? path.resolve(preview.gitRoot, options.saveDir.trim())
        : path.join(resolveOrcHome(this.orcHome), 'reviews', slugifyRepoDirName(preview.repoName));
      const savedFiles = await this.persistReport(report, saveRoot);
      report = { ...report, savedFiles };
    }

    return report;
    } finally {
      this.activeReviews.delete(activeReviewId);
      options.onStateChanged?.();
    }
  }

  /**
   * Composes the final review system prompt by keeping domain context (`domain.systemPrompt`,
   * `domain.policy.guidelines`, and ACP `contextNote`) outside the replaceable base prompt,
   * applying the effective role's overrides (Global/legacy + Domain) and `scenario:review`
   * overrides (Global + Domain), and always preserving readonly & output format guardrails
   * (`safetyTail`) even when `mode === 'replace'`.
   */
  private composeReviewSystemPrompt(input: {
    readonly domain: Domain;
    readonly roleId: RoleId;
    readonly basePrompt: string;
    readonly contextNote?: string;
    readonly safetyTail: string;
  }): string {
    const contextPrefixParts = [
      input.domain.systemPrompt?.trim(),
      input.domain.policy?.guidelines?.trim()
        ? `## Domain Guidelines\n${input.domain.policy.guidelines.trim()}`
        : undefined,
      input.contextNote?.trim()
        ? `## Review Focus / Business Context\n${input.contextNote.trim()}`
        : undefined,
    ].filter((s): s is string => Boolean(s));

    const legacyRoleOverride = isSingleBindingRoleId(input.roleId)
      ? this.roles.getConfig().roles[input.roleId]?.systemPromptOverride?.trim()
      : undefined;

    if (!this.prompts) {
      const body = legacyRoleOverride
        ? `${input.basePrompt}\n\n## Custom Role Guidance\n${legacyRoleOverride}`
        : input.basePrompt;
      return [...contextPrefixParts, body].join('\n\n');
    }

    const afterRole = this.prompts.resolvePrompt({
      target: `role:${input.roleId}`,
      domain: input.domain,
      basePrompt: input.basePrompt,
      heading: '## Custom Role Guidance',
      ...(legacyRoleOverride ? { legacyRoleOverride } : {}),
    });

    const afterReviewScenario = this.prompts.resolvePrompt({
      target: 'scenario:review',
      domain: input.domain,
      basePrompt: afterRole.prompt,
    });

    const usedReplace =
      afterRole.globalOverride?.mode === 'replace' ||
      afterRole.domainOverride?.mode === 'replace' ||
      afterReviewScenario.globalOverride?.mode === 'replace' ||
      afterReviewScenario.domainOverride?.mode === 'replace';

    const composedBody = usedReplace
      ? `${afterReviewScenario.prompt}\n\n${input.safetyTail}`
      : afterReviewScenario.prompt;

    return [...contextPrefixParts, composedBody].join('\n\n');
  }
}

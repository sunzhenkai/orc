import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentExecutionPort } from '../adapters/harnix/bridge.js';
import { resolveOrcHome, type SecretStore } from '../adapters/secrets/secret-store.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import type { WorkspaceSnapshot } from '../adapters/workspace/workspace-inspector.js';
import {
  formatBinding,
  isExternalSecretRef,
  parseSecretRefScheme,
  type AgentBinding,
  type DecisionLogRecord,
  type DecisionStatsSummary,
  type Domain,
  type SessionWrapupRecord,
  type WorkSession,
} from '../domain/types.js';
import { isSingleBindingRoleId, type RoleId } from '../domain/roles.js';
import type { AgentService } from './agent-service.js';
import type { DecisionService } from './decision-service.js';
import {
  redactSensitiveText,
  type IssueLogService,
  type IssueLogStatsSummary,
  type IssueRecord,
  type RuntimeErrorRecord,
} from './issue-log-service.js';
import type { PromptService } from './prompt-service.js';
import type { RoleService } from './role-service.js';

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
  readonly logSummary?: IssueLogStatsSummary;
}

export type DoctorEvolutionMode = 'auto' | 'llm' | 'heuristic';

export interface DoctorEvolutionContext {
  readonly generatedAt: string;
  readonly domain: {
    readonly slug: string;
    readonly name: string;
    readonly cwd: string;
  };
  readonly focus?: string;
  readonly diagnostics: DiagnosticsReport;
  readonly logStats: IssueLogStatsSummary;
  readonly issues: readonly IssueRecord[];
  readonly runtimeErrors: readonly RuntimeErrorRecord[];
  readonly errorClusters: readonly {
    readonly source: string;
    readonly signature: string;
    readonly count: number;
    readonly latestAt: string;
    readonly sampleId: string;
  }[];
  readonly decisionStats?: DecisionStatsSummary;
  readonly recentDecisionFallbacks: readonly DecisionLogRecord[];
  readonly problematicWorkSessions: readonly {
    readonly code: string;
    readonly title: string;
    readonly status: string;
    readonly updatedAt: string;
    readonly style: string;
    readonly preset?: string;
  }[];
  readonly wrapupSignals: readonly {
    readonly sessionCode: string;
    readonly lessonsLearned: readonly string[];
    readonly openFollowUps: readonly string[];
  }[];
  readonly workspaceSummary?: {
    readonly cwd: string;
    readonly skillCount: number;
    readonly skillCollisions: number;
    readonly contextFiles: number;
  };
  readonly runtimeConfigSummary: {
    readonly defaultHarness: string;
    readonly enabledProviders: number;
    readonly enabledAcpAgents: number;
    readonly decisionEnabled?: boolean;
    readonly decisionMode?: string;
  };
}

export interface DoctorEvolutionHistoryEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly mode: 'llm' | 'heuristic';
  readonly fallbackReason?: string;
  readonly domainSlug: string;
  readonly cwd: string;
  readonly focus?: string;
  readonly agentRef?: string;
  readonly model?: string;
  readonly reportPath: string;
  readonly summary: string;
  readonly stats: {
    readonly diagnosticErrors: number;
    readonly diagnosticWarnings: number;
    readonly issuesAnalyzed: number;
    readonly runtimeErrorsAnalyzed: number;
    readonly decisionFallbacksAnalyzed: number;
    readonly problematicSessionsAnalyzed: number;
  };
}

export interface DoctorEvolutionReport extends DoctorEvolutionHistoryEntry {
  readonly historyPath: string;
  readonly context: DoctorEvolutionContext;
  readonly markdown: string;
}

export interface ExploreSelfEvolutionOptions {
  readonly domain: Domain;
  readonly cwd?: string;
  readonly focus?: string;
  readonly sessionBinding?: AgentBinding;
  readonly overrideBinding?: AgentBinding;
  readonly workspace?: WorkspaceSnapshot;
  readonly mode?: DoctorEvolutionMode;
  readonly outPath?: string;
  readonly issueLimit?: number;
  readonly errorLimit?: number;
  readonly decisionLimit?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

export interface DiagnosticsServiceDeps {
  readonly store?: SqliteStore;
  readonly decisions?: DecisionService;
  readonly issueLog?: IssueLogService;
  readonly bridge?: AgentExecutionPort;
  readonly orcHome?: string;
  readonly roles?: RoleService;
  readonly prompts?: PromptService;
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

function compactTimestampForFile(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function normalizeErrorSignature(message: string): string {
  return message
    .replace(/\b[0-9a-f]{8,}\b/giu, '<hex>')
    .replace(/\b\d{4,}\b/gu, '<num>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120);
}

function readJsonLines<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const out: T[] = [];
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as T);
      } catch {
        // skip malformed lines
      }
    }
    return out;
  } catch {
    return [];
  }
}

function clipText(raw: string, maxLen: number): string {
  const single = raw.replace(/\s+/gu, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1))}…`;
}

export class DiagnosticsService {
  private readonly store: SqliteStore | undefined;
  private readonly decisions: DecisionService | undefined;
  private readonly issueLog: IssueLogService | undefined;
  private readonly bridge: AgentExecutionPort | undefined;
  private readonly orcHomeOverride: string | undefined;
  private readonly roles: RoleService | undefined;
  private readonly prompts: PromptService | undefined;

  constructor(
    private readonly agents: AgentService,
    private readonly secrets: SecretStore,
    deps?: DiagnosticsServiceDeps,
  ) {
    this.store = deps?.store;
    this.decisions = deps?.decisions;
    this.issueLog = deps?.issueLog;
    this.bridge = deps?.bridge;
    this.orcHomeOverride = deps?.orcHome;
    this.roles = deps?.roles;
    this.prompts = deps?.prompts;
  }

  private getDoctorDirPaths(): { readonly doctorDir: string; readonly historyPath: string } {
    if (this.issueLog) {
      const p = this.issueLog.getLogPaths();
      return { doctorDir: p.doctorDir, historyPath: p.doctorHistoryPath };
    }
    const doctorDir = path.join(resolveOrcHome(this.orcHomeOverride), 'logs', 'doctor');
    return {
      doctorDir,
      historyPath: path.join(doctorDir, 'evolution-history.jsonl'),
    };
  }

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
        const secretRef = provider.secretRef?.trim();
        const isSenv = Boolean(secretRef?.startsWith('senv:'));
        const isRegisteredExternal = Boolean(
          secretRef && this.secrets.isExternalSecretRef?.(secretRef),
        );
        const isUnregisteredExternal = Boolean(
          secretRef && !isRegisteredExternal && isExternalSecretRef(secretRef),
        );
        if (isRegisteredExternal && !isSenv && !resolveError) {
          items.push({
            severity: 'info',
            category: 'provider',
            title: `Provider '${provider.id}' uses async credential helper (${secretRef})`,
            detail: `External credential '${secretRef}' is resolved asynchronously on demand and not yet cached in this process.`,
            fixHint: `Run \`orc secret helper test ${secretRef}\` to verify resolution.`,
          });
        } else if (isRegisteredExternal && !isSenv && resolveError) {
          items.push({
            severity: 'warn',
            category: 'provider',
            title: `Provider '${provider.id}' credential helper error`,
            detail: resolveError,
            fixHint: `Run \`orc secret helper test ${secretRef}\` or update the helper via \`orc secret helper add\`.`,
          });
        } else if (isUnregisteredExternal && secretRef) {
          const scheme = parseSecretRefScheme(secretRef) ?? 'custom';
          items.push({
            severity: 'warn',
            category: 'provider',
            title: `Provider '${provider.id}' is missing API credentials`,
            detail: `No credential helper registered for external reference '${secretRef}'.`,
            fixHint: `Register a helper via \`orc secret helper add ${scheme} --command <bin> -- ...\`.`,
          });
        } else {
          items.push({
            severity: 'warn',
            category: 'provider',
            title: `Provider '${provider.id}' is missing API credentials`,
            detail: isSenv
              ? (resolveError ?? `Unable to resolve ${secretRef} from senv.`)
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

    const logSummary = this.issueLog?.summarizeLogStats();
    return {
      items,
      readyAcpCount,
      readyProviderCount,
      ...(logSummary && (logSummary.totalIssues > 0 || logSummary.totalRuntimeErrors > 0)
        ? { logSummary }
        : {}),
    };
  }

  collectEvolutionContext(options: ExploreSelfEvolutionOptions): DoctorEvolutionContext {
    const cwd = options.cwd ?? options.domain.defaultCwd ?? process.cwd();
    const diagnostics = this.inspect({
      domain: options.domain,
      ...(options.sessionBinding ? { sessionBinding: options.sessionBinding } : {}),
      ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
      ...(options.workspace ? { workspace: options.workspace } : {}),
    });

    const issueLimit = Math.max(1, Math.min(100, options.issueLimit ?? 25));
    const errorLimit = Math.max(1, Math.min(200, options.errorLimit ?? 40));
    const decisionLimit = Math.max(1, Math.min(100, options.decisionLimit ?? 30));

    const issues = this.issueLog ? this.issueLog.listIssues({ limit: issueLimit }) : [];
    const runtimeErrors = this.issueLog
      ? this.issueLog.listRuntimeErrors({ limit: errorLimit })
      : [];
    const logStats: IssueLogStatsSummary = this.issueLog
      ? this.issueLog.summarizeLogStats()
      : {
          totalIssues: 0,
          totalRuntimeErrors: 0,
          issuesByCategory: {},
          issuesBySeverity: {},
          errorsBySource: {},
        };

    // Cluster recurring runtime errors by source + normalized signature
    const clusterMap = new Map<
      string,
      {
        source: string;
        signature: string;
        count: number;
        latestAt: string;
        sampleId: string;
      }
    >();
    for (const err of runtimeErrors) {
      const signature = normalizeErrorSignature(err.message);
      const key = `${err.source}::${signature}`;
      const existing = clusterMap.get(key);
      if (existing) {
        existing.count += 1;
        if (err.timestamp > existing.latestAt) {
          existing.latestAt = err.timestamp;
          existing.sampleId = err.id;
        }
      } else {
        clusterMap.set(key, {
          source: err.source,
          signature,
          count: 1,
          latestAt: err.timestamp,
          sampleId: err.id,
        });
      }
    }
    const errorClusters = [...clusterMap.values()]
      .sort((a, b) => b.count - a.count || b.latestAt.localeCompare(a.latestAt))
      .slice(0, 15);

    const decisionStats = this.decisions?.getStats({ domainSlug: options.domain.slug });
    const allDecisionLogs = this.decisions
      ? this.decisions.listLogs({ domainSlug: options.domain.slug, limit: decisionLimit })
      : this.store
        ? this.store.listDecisionLogs({ domainId: options.domain.id, limit: decisionLimit })
        : [];
    const recentDecisionFallbacks = allDecisionLogs
      .filter((d) => d.source === 'fallback' || Boolean(d.fallbackReason) || d.confidence === 'low')
      .slice(0, 15);

    const workSessions: WorkSession[] = this.store
      ? this.store.listWorkSessions(options.domain.id, { archived: 'exclude' })
      : [];
    const problematicWorkSessions = workSessions
      .filter((ws) => ws.status === 'failed' || ws.status === 'blocked' || ws.status === 'paused')
      .slice(0, 15)
      .map((ws) => ({
        code: ws.code,
        title: clipText(redactSensitiveText(ws.title), 100),
        status: ws.status,
        updatedAt: ws.updatedAt,
        style: ws.policy.style,
        ...(ws.policy.preset ? { preset: ws.policy.preset } : {}),
      }));

    const wrapups: SessionWrapupRecord[] = this.store
      ? this.store.listDomainSessionWrapups(options.domain.id, { limit: 15 })
      : [];
    const wrapupSignals = wrapups
      .map((w) => ({
        sessionCode: w.sessionCode ?? w.workSessionId,
        lessonsLearned: w.lessonsLearned.map((l) => clipText(redactSensitiveText(l), 180)),
        openFollowUps: w.followUps
          .filter((f) => f.status === 'open')
          .map((f) => clipText(redactSensitiveText(`[${f.category}] ${f.title}`), 180)),
      }))
      .filter((w) => w.lessonsLearned.length > 0 || w.openFollowUps.length > 0)
      .slice(0, 10);

    const settings = this.agents.getHarnixSettings();
    const enabledProviders = this.agents.listProviders().filter((p) => p.enabled).length;
    const enabledAcpAgents = Object.values(settings.acp.agents).filter((a) => a.enabled).length;
    const decisionCfg = this.decisions?.getEffectiveStatus(options.domain.slug);

    return {
      generatedAt: new Date().toISOString(),
      domain: {
        slug: options.domain.slug,
        name: options.domain.name,
        cwd,
      },
      ...(options.focus?.trim() ? { focus: redactSensitiveText(options.focus.trim()) } : {}),
      diagnostics,
      logStats,
      issues,
      runtimeErrors,
      errorClusters,
      ...(decisionStats ? { decisionStats } : {}),
      recentDecisionFallbacks,
      problematicWorkSessions,
      wrapupSignals,
      ...(options.workspace
        ? {
            workspaceSummary: {
              cwd: options.workspace.cwd,
              skillCount: options.workspace.skills.length,
              skillCollisions: options.workspace.skillCollisions.length,
              contextFiles: options.workspace.contextFiles.length,
            },
          }
        : {}),
      runtimeConfigSummary: {
        defaultHarness: settings.defaultKind,
        enabledProviders,
        enabledAcpAgents,
        ...(decisionCfg
          ? {
              decisionEnabled: decisionCfg.config.enabled,
              decisionMode: decisionCfg.config.mode,
            }
          : {}),
      },
    };
  }

  /**
   * Performs context-driven self-evolution exploration for `orc` (beyond static health checks)
   * using accumulated issues, runtime errors, decision logs, work session outcomes, wrapups,
   * and static diagnostics, then persists the resulting Markdown report to disk.
   */
  async exploreSelfEvolution(options: ExploreSelfEvolutionOptions): Promise<DoctorEvolutionReport> {
    const context = this.collectEvolutionContext(options);
    const now = new Date();
    const id = `evo_${compactTimestampForFile(now)}_${crypto.randomBytes(3).toString('hex')}`;
    const requestedMode: DoctorEvolutionMode = options.mode ?? 'auto';

    let actualMode: 'llm' | 'heuristic' = 'heuristic';
    let fallbackReason: string | undefined;
    let agentRef: string | undefined;
    let model: string | undefined;
    let bodyMarkdown = '';

    if (requestedMode !== 'heuristic' && this.bridge) {
      let resolved: ReturnType<AgentService['resolveBinding']> | undefined;
      let roleReasoningEffort: AgentBinding['reasoningEffort'];
      let effectiveRoleId: RoleId = 'oracle';
      try {
        if (this.roles) {
          let scenarioWarning: string | undefined;
          const scenarioExec = this.roles.resolveScenarioExecution('diagnostics_analyze', {
            domain: options.domain,
            callerPermissionMode: 'readonly',
            ...(options.sessionBinding ? { sessionBinding: options.sessionBinding } : {}),
            ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
            onWarning: (msg) => {
              scenarioWarning = msg;
            },
          });
          if (scenarioExec.roleId !== 'council') {
            effectiveRoleId = scenarioExec.roleId;
          }
          if (scenarioWarning) {
            this.issueLog?.recordRuntimeError({
              level: 'warn',
              source: 'other',
              code: 'DIAGNOSTICS_INVALID_SCENARIO_ROLE',
              message: scenarioWarning,
              domainSlug: options.domain.slug,
            });
          }
          resolved = scenarioExec;
          if (!scenarioExec.inherited) {
            roleReasoningEffort = scenarioExec.effectiveReasoningEffort;
          }
        } else {
          resolved = this.agents.resolveBinding({
            domain: options.domain,
            ...(options.sessionBinding ? { sessionBinding: options.sessionBinding } : {}),
            ...(options.overrideBinding ? { overrideBinding: options.overrideBinding } : {}),
            permissionModeOverride: 'readonly',
          });
        }
      } catch (err) {
        fallbackReason = `no_ready_agent:${err instanceof Error ? err.message : String(err)}`;
      }

      if (resolved) {
        const sessionId = `doc_evo_${id}`;
        agentRef = resolved.agentRef;
        model = resolved.binding.model;
        options.onProgress?.(`Running orc self-evolution exploration via ${resolved.agentRef}…`);
        try {
          const prompt = buildEvolutionExplorationPrompt(context);
          const legacyRoleOverride =
            this.roles && isSingleBindingRoleId(effectiveRoleId)
              ? this.roles.getConfig().roles[effectiveRoleId]?.systemPromptOverride?.trim()
              : undefined;
          const evolutionSystemPrompt = this.prompts
            ? (() => {
                const afterRole = this.prompts.resolvePrompt({
                  target: `role:${effectiveRoleId}`,
                  domain: options.domain,
                  basePrompt: DOCTOR_EVOLUTION_SYSTEM_PROMPT_BASE,
                  heading: '## Custom Role Guidance',
                  ...(legacyRoleOverride ? { legacyRoleOverride } : {}),
                });
                return this.prompts.resolvePrompt({
                  target: 'scenario:diagnostics_analyze',
                  domain: options.domain,
                  basePrompt: afterRole.prompt,
                  safetyTail: DOCTOR_EVOLUTION_SAFETY_TAIL,
                }).prompt;
              })()
            : legacyRoleOverride
              ? `${DOCTOR_EVOLUTION_SYSTEM_PROMPT_BASE}\n\n## Custom Role Guidance\n${legacyRoleOverride}\n\n${DOCTOR_EVOLUTION_SAFETY_TAIL}`
              : DOCTOR_EVOLUTION_SYSTEM_PROMPT;
          const response = await this.bridge.execute({
            sessionId,
            cwd: context.domain.cwd,
            input: prompt,
            systemPrompt: evolutionSystemPrompt,
            binding: { ...resolved.binding, permissionMode: 'readonly' },
            settings: resolved.settings,
            ...(resolved.provider ? { provider: resolved.provider } : {}),
            ...(roleReasoningEffort ? { reasoningEffort: roleReasoningEffort } : {}),
            ...(options.domain.envPassthrough
              ? { extraEnvPassthrough: options.domain.envPassthrough }
              : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          });
          const text = redactSensitiveText(response.result.text.trim());
          if (text) {
            actualMode = 'llm';
            bodyMarkdown = text;
          } else {
            fallbackReason = 'empty_llm_output';
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          fallbackReason = `llm_error:${clipText(errMsg, 120)}`;
          this.issueLog?.recordRuntimeError({
            level: 'warn',
            source: 'other',
            code: 'DOCTOR_EVOLVE_FALLBACK',
            error: err,
            message: `doctor evolve fell back to heuristic analysis: ${errMsg}`,
            domainSlug: options.domain.slug,
            agentRef: resolved.agentRef,
            ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
          });
        } finally {
          await this.bridge.closeSession(sessionId).catch(() => {});
        }
      }
    } else if (requestedMode === 'llm' && !this.bridge) {
      fallbackReason = 'bridge_unavailable';
    }

    if (actualMode === 'heuristic') {
      bodyMarkdown = renderHeuristicEvolutionBody(context, fallbackReason);
    }

    const stats = {
      diagnosticErrors: context.diagnostics.items.filter((i) => i.severity === 'error').length,
      diagnosticWarnings: context.diagnostics.items.filter((i) => i.severity === 'warn').length,
      issuesAnalyzed: context.issues.length,
      runtimeErrorsAnalyzed: context.runtimeErrors.length,
      decisionFallbacksAnalyzed: context.recentDecisionFallbacks.length,
      problematicSessionsAnalyzed: context.problematicWorkSessions.length,
    };

    const { doctorDir, historyPath } = this.getDoctorDirPaths();
    fs.mkdirSync(doctorDir, { recursive: true, mode: 0o700 });

    const reportPath = options.outPath?.trim()
      ? path.isAbsolute(options.outPath.trim())
        ? options.outPath.trim()
        : path.resolve(context.domain.cwd, options.outPath.trim())
      : path.join(doctorDir, `evolution-${compactTimestampForFile(now)}-${id.slice(-6)}.md`);

    fs.mkdirSync(path.dirname(reportPath), { recursive: true, mode: 0o700 });

    const summary = buildEvolutionSummaryLine(actualMode, stats, context.focus, fallbackReason);
    const fullMarkdown = renderFullEvolutionReportDocument({
      id,
      timestamp: now.toISOString(),
      mode: actualMode,
      ...(fallbackReason ? { fallbackReason } : {}),
      domainSlug: options.domain.slug,
      cwd: context.domain.cwd,
      ...(context.focus ? { focus: context.focus } : {}),
      ...(agentRef ? { agentRef } : {}),
      ...(model ? { model } : {}),
      stats,
      bodyMarkdown,
    });

    fs.writeFileSync(reportPath, fullMarkdown, { encoding: 'utf8', mode: 0o600 });

    const historyEntry: DoctorEvolutionHistoryEntry = {
      id,
      timestamp: now.toISOString(),
      mode: actualMode,
      ...(fallbackReason ? { fallbackReason } : {}),
      domainSlug: options.domain.slug,
      cwd: context.domain.cwd,
      ...(context.focus ? { focus: context.focus } : {}),
      ...(agentRef ? { agentRef } : {}),
      ...(model ? { model } : {}),
      reportPath,
      summary,
      stats,
    };

    try {
      fs.appendFileSync(historyPath, `${JSON.stringify(historyEntry)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // ignore history index append errors after report file write succeeds
    }

    return {
      ...historyEntry,
      historyPath,
      context,
      markdown: fullMarkdown,
    };
  }

  listEvolutionReports(limit = 20): DoctorEvolutionHistoryEntry[] {
    const { historyPath } = this.getDoctorDirPaths();
    const entries = readJsonLines<DoctorEvolutionHistoryEntry>(historyPath);
    entries.reverse();
    return entries.slice(0, Math.max(1, Math.min(100, limit)));
  }

  getEvolutionReport(
    idOrIndex: string,
  ): { readonly entry: DoctorEvolutionHistoryEntry; readonly markdown?: string } | undefined {
    const query = idOrIndex.trim() || '1';
    const all = this.listEvolutionReports(100);
    let entry: DoctorEvolutionHistoryEntry | undefined;
    if (/^\d+$/u.test(query)) {
      const idx = Number.parseInt(query, 10) - 1;
      if (idx >= 0 && idx < all.length) entry = all[idx];
    }
    if (!entry) {
      entry =
        all.find((e) => e.id === query) ??
        all.find((e) => e.id.toLowerCase().startsWith(query.toLowerCase()));
    }
    if (!entry) return undefined;

    let markdown: string | undefined;
    try {
      if (fs.existsSync(entry.reportPath)) {
        markdown = fs.readFileSync(entry.reportPath, 'utf8');
      }
    } catch {
      markdown = undefined;
    }
    return { entry, ...(markdown !== undefined ? { markdown } : {}) };
  }
}

const DOCTOR_EVOLUTION_SYSTEM_PROMPT_BASE = [
  'You are the Self-Evolution Architect for `orc` (a CLI-first, chat-native multi-domain agent orchestration workbench).',
  'Analyze the provided operational context (static diagnostics, user/agent recorded issues, auto-captured runtime errors, decision fallback logs, failed/paused work sessions, and wrapup lessons) to propose concrete, high-ROI improvements to `orc` itself.',
].join('\n');

const DOCTOR_EVOLUTION_SAFETY_TAIL = [
  'You are running in strict READ-ONLY diagnostic mode. Never edit files or execute mutating commands.',
  'Output clean Markdown with these sections:',
  '## 1. Executive Diagnosis',
  '## 2. Recurring Failure & Friction Patterns',
  '## 3. Prioritized Self-Evolution Proposals (P0 / P1 / P2)',
  '## 4. Quick Wins (Config & Workflow)',
  '## 5. Suggested Follow-up WorkSessions',
  'Ground every finding in concrete evidence (cite issue IDs, error IDs, decision scenarios, or session codes). Do NOT fabricate logs or credentials.',
].join('\n');

const DOCTOR_EVOLUTION_SYSTEM_PROMPT = `${DOCTOR_EVOLUTION_SYSTEM_PROMPT_BASE}\n\n${DOCTOR_EVOLUTION_SAFETY_TAIL}`;

function buildEvolutionExplorationPrompt(ctx: DoctorEvolutionContext): string {
  const lines: string[] = [
    '# orc Operational Context for Self-Evolution Exploration',
    '',
    `- Generated At: ${ctx.generatedAt}`,
    `- Domain: ${ctx.domain.slug} (${ctx.domain.name})`,
    `- CWD: ${ctx.domain.cwd}`,
    `- Runtime Config: defaultHarness=${ctx.runtimeConfigSummary.defaultHarness}, enabledProviders=${ctx.runtimeConfigSummary.enabledProviders}, enabledAcpAgents=${ctx.runtimeConfigSummary.enabledAcpAgents}, decision=${ctx.runtimeConfigSummary.decisionEnabled ? ctx.runtimeConfigSummary.decisionMode : 'off'}`,
  ];
  if (ctx.focus) {
    lines.push(`- **User Focus**: ${ctx.focus}`);
  }
  lines.push('');

  lines.push(`## Static Diagnostics (${ctx.diagnostics.items.length} item(s))`);
  if (ctx.diagnostics.items.length === 0) {
    lines.push('- All static checks passed.');
  } else {
    for (const item of ctx.diagnostics.items) {
      lines.push(`- [${item.severity.toUpperCase()}/${item.category}] ${item.title}: ${item.detail}`);
    }
  }
  lines.push('');

  lines.push(`## Recorded Issues (${ctx.issues.length} of ${ctx.logStats.totalIssues} total)`);
  if (ctx.issues.length === 0) {
    lines.push('- No manual/agent issues recorded yet.');
  } else {
    for (const iss of ctx.issues) {
      lines.push(
        `- [${iss.id}] (${iss.severity}/${iss.category}, ${iss.source}) ${iss.title} | ${iss.contextSummary}`,
      );
      if (iss.description !== iss.title) {
        lines.push(`  Description: ${clipText(iss.description, 260)}`);
      }
      if (iss.expected || iss.actual) {
        lines.push(`  Expected: ${iss.expected ?? '-'} | Actual: ${iss.actual ?? '-'}`);
      }
    }
  }
  lines.push('');

  lines.push(
    `## Runtime Error Clusters (${ctx.errorClusters.length} clusters from ${ctx.runtimeErrors.length} recent errors)`,
  );
  if (ctx.errorClusters.length === 0) {
    lines.push('- No runtime errors captured.');
  } else {
    for (const cl of ctx.errorClusters) {
      lines.push(
        `- [${cl.source}] x${cl.count} (latest=${cl.latestAt}, sample=${cl.sampleId}): ${cl.signature}`,
      );
    }
  }
  lines.push('');

  lines.push(`## Decision Engine Signals`);
  if (ctx.decisionStats) {
    lines.push(
      `- Total=${ctx.decisionStats.total}, fallbackRate=${(ctx.decisionStats.fallbackRate * 100).toFixed(1)}%, avgLatency=${Math.round(ctx.decisionStats.avgLatencyMs)}ms`,
    );
  }
  if (ctx.recentDecisionFallbacks.length === 0) {
    lines.push('- No recent decision fallbacks or low-confidence entries.');
  } else {
    for (const d of ctx.recentDecisionFallbacks) {
      lines.push(
        `- [${d.scenario}] source=${d.source} conf=${d.confidence} ${d.latencyMs}ms${d.fallbackReason ? ` reason=${d.fallbackReason}` : ''} — ${clipText(d.rationale, 160)}`,
      );
    }
  }
  lines.push('');

  lines.push(`## Failed / Blocked / Paused WorkSessions (${ctx.problematicWorkSessions.length})`);
  if (ctx.problematicWorkSessions.length === 0) {
    lines.push('- None.');
  } else {
    for (const ws of ctx.problematicWorkSessions) {
      lines.push(`- ${ws.code} [${ws.status}] (${ws.style}${ws.preset ? `/${ws.preset}` : ''}): ${ws.title}`);
    }
  }
  lines.push('');

  if (ctx.wrapupSignals.length > 0) {
    lines.push(`## Past Session Wrapup Lessons & Open Follow-ups (${ctx.wrapupSignals.length})`);
    for (const w of ctx.wrapupSignals) {
      lines.push(`- ${w.sessionCode}:`);
      for (const l of w.lessonsLearned.slice(0, 3)) lines.push(`  - Lesson: ${l}`);
      for (const f of w.openFollowUps.slice(0, 3)) lines.push(`  - Open follow-up: ${f}`);
    }
    lines.push('');
  }

  lines.push(
    'Please synthesize a concise, evidence-backed self-evolution plan for `orc` based strictly on the above context.',
  );
  return lines.join('\n');
}

function renderHeuristicEvolutionBody(
  ctx: DoctorEvolutionContext,
  fallbackReason?: string,
): string {
  const lines: string[] = [];
  const diagErrors = ctx.diagnostics.items.filter((i) => i.severity === 'error');
  const diagWarns = ctx.diagnostics.items.filter((i) => i.severity === 'warn');

  lines.push('## 1. Executive Diagnosis', '');
  if (fallbackReason) {
    lines.push(`> Mode note: heuristic local synthesis used (\`${fallbackReason}\`).`, '');
  }
  lines.push(
    `- Static health: **${diagErrors.length} error(s)**, **${diagWarns.length} warning(s)** (ready ACP: ${ctx.diagnostics.readyAcpCount}, providers: ${ctx.diagnostics.readyProviderCount}).`,
    `- Problem telemetry: **${ctx.issues.length} recorded issue(s)** analyzed (${ctx.logStats.totalIssues} total), **${ctx.runtimeErrors.length} recent runtime error(s)** (${ctx.errorClusters.length} distinct signature clusters).`,
    `- Orchestration friction: **${ctx.recentDecisionFallbacks.length} decision fallback/low-confidence event(s)**, **${ctx.problematicWorkSessions.length} failed/blocked/paused work session(s)**.`,
  );
  if (ctx.focus) {
    lines.push(`- Requested exploration focus: **${ctx.focus}**.`);
  }
  lines.push('');

  lines.push('## 2. Recurring Failure & Friction Patterns', '');
  let patternCount = 0;
  for (const cl of ctx.errorClusters.slice(0, 6)) {
    patternCount += 1;
    lines.push(
      `- **Runtime error cluster (${cl.source}, x${cl.count})**: \`${cl.signature}\` (latest ${cl.latestAt}, sample \`${cl.sampleId}\`)`,
    );
  }
  for (const iss of ctx.issues.slice(0, 6)) {
    patternCount += 1;
    lines.push(
      `- **Recorded issue [${iss.id}] (${iss.severity}/${iss.category})**: ${iss.title}${iss.actual ? ` — actual: ${clipText(iss.actual, 120)}` : ''}`,
    );
  }
  if (ctx.recentDecisionFallbacks.length > 0) {
    const byScenario = new Map<string, number>();
    for (const d of ctx.recentDecisionFallbacks) {
      byScenario.set(d.scenario, (byScenario.get(d.scenario) ?? 0) + 1);
    }
    for (const [sc, cnt] of byScenario.entries()) {
      patternCount += 1;
      lines.push(`- **Decision fallback hotspot**: scenario \`${sc}\` fell back / hit low confidence ${cnt} time(s).`);
    }
  }
  if (patternCount === 0) {
    lines.push(
      '- No recurring errors or user issues have been recorded yet. Use `$issue <description>` whenever behavior deviates from expectations to build empirical signal.',
    );
  }
  lines.push('');

  lines.push('## 3. Prioritized Self-Evolution Proposals (P0 / P1 / P2)', '');
  const proposals: string[] = [];

  if (diagErrors.length > 0) {
    proposals.push(
      `- **[P0] Resolve static environment blockers**: Fix ${diagErrors.map((e) => `\`${e.title}\``).join(', ')} before scaling automated workflows.`,
    );
  }

  const highIssues = ctx.issues.filter((i) => i.severity === 'critical' || i.severity === 'high');
  if (highIssues.length > 0) {
    proposals.push(
      `- **[P0] Address high-severity user-reported issues (${highIssues.length})**: Start with ${highIssues
        .slice(0, 3)
        .map((i) => `\`${i.id}\` (${i.title})`)
        .join('; ')}.`,
    );
  }

  const repeatedCluster = ctx.errorClusters.find((c) => c.count >= 2);
  if (repeatedCluster) {
    proposals.push(
      `- **[P1] Eliminate top recurring runtime error (${repeatedCluster.source}, x${repeatedCluster.count})**: Harden \`${repeatedCluster.source}\` error path against \`${repeatedCluster.signature}\` and add a regression test.`,
    );
  }

  if (ctx.decisionStats && ctx.decisionStats.total > 0 && ctx.decisionStats.fallbackRate >= 0.2) {
    proposals.push(
      `- **[P1] Tune Decision Engine reliability (fallback rate ${(ctx.decisionStats.fallbackRate * 100).toFixed(1)}%)**: Review \`$decision stats\` / \`$decision history\`, raise timeout or switch to a faster dedicated decision model via \`$decision agent <spec>\`.`,
    );
  }

  if (ctx.problematicWorkSessions.length > 0) {
    proposals.push(
      `- **[P1] Audit interrupted/failed WorkSessions (${ctx.problematicWorkSessions.length})**: Inspect ${ctx.problematicWorkSessions
        .slice(0, 3)
        .map((s) => `${s.code}[${s.status}]`)
        .join(', ')} to tighten checkpoint recovery and phase-gate handoffs.`,
    );
  }

  if (ctx.wrapupSignals.length > 0) {
    const openCount = ctx.wrapupSignals.reduce((acc, w) => acc + w.openFollowUps.length, 0);
    if (openCount > 0) {
      proposals.push(
        `- **[P2] Convert open wrapup follow-ups (${openCount}) into scheduled tasks**: Triage open items from ${ctx.wrapupSignals
          .slice(0, 3)
          .map((w) => w.sessionCode)
          .join(', ')}.`,
      );
    }
  }

  if (proposals.length === 0) {
    proposals.push(
      '- **[P2] Baseline observability healthy**: Continue capturing unexpected behavior via `$issue <description>` and periodically re-run `$doctor evolve` to surface long-tail friction.',
    );
  }
  lines.push(...proposals, '');

  lines.push('## 4. Quick Wins (Config & Workflow)', '');
  if (diagWarns.length > 0) {
    for (const w of diagWarns.slice(0, 4)) {
      lines.push(`- ${w.title}${w.fixHint ? ` — ${w.fixHint}` : ''}`);
    }
  } else {
    lines.push('- Static bindings, credentials, and skill discovery look clean.');
  }
  if (ctx.issues.length > 0) {
    lines.push('- Inspect detailed issue snapshots via `$issue list` / `$issue show 1` before opening a fix session.');
  }
  lines.push('');

  lines.push('## 5. Suggested Follow-up WorkSessions', '');
  if (highIssues.length > 0) {
    lines.push(`- \`$fix Investigate and resolve ${highIssues[0]!.id}: ${clipText(highIssues[0]!.title, 70)}\``);
  } else if (repeatedCluster) {
    lines.push(`- \`$fix Investigate recurring ${repeatedCluster.source} error (${repeatedCluster.sampleId}): ${clipText(repeatedCluster.signature, 60)}\``);
  } else if (ctx.focus) {
    lines.push(`- \`$shape Deep-dive orc self-evolution on: ${clipText(ctx.focus, 80)}\``);
  } else {
    lines.push('- `$shape Review recent orc logs and prioritize next UX/reliability improvements`');
  }

  return lines.join('\n');
}

function buildEvolutionSummaryLine(
  mode: 'llm' | 'heuristic',
  stats: DoctorEvolutionHistoryEntry['stats'],
  focus?: string,
  fallbackReason?: string,
): string {
  const modeLabel = fallbackReason ? `${mode} (fallback: ${fallbackReason})` : mode;
  return [
    `mode=${modeLabel}`,
    `issues=${stats.issuesAnalyzed}`,
    `errors=${stats.runtimeErrorsAnalyzed}`,
    `decisions=${stats.decisionFallbacksAnalyzed}`,
    `sessions=${stats.problematicSessionsAnalyzed}`,
    ...(focus ? [`focus="${clipText(focus, 48)}"`] : []),
  ].join(' · ');
}

function renderFullEvolutionReportDocument(input: {
  readonly id: string;
  readonly timestamp: string;
  readonly mode: 'llm' | 'heuristic';
  readonly fallbackReason?: string;
  readonly domainSlug: string;
  readonly cwd: string;
  readonly focus?: string;
  readonly agentRef?: string;
  readonly model?: string;
  readonly stats: DoctorEvolutionHistoryEntry['stats'];
  readonly bodyMarkdown: string;
}): string {
  const header = [
    `# orc Self-Evolution Exploration Report (${input.id})`,
    '',
    `- **Generated At**: ${input.timestamp}`,
    `- **Mode**: ${input.mode}${input.fallbackReason ? ` (fallback: ${input.fallbackReason})` : ''}`,
    `- **Domain**: ${input.domainSlug}`,
    `- **CWD**: \`${input.cwd}\``,
    ...(input.focus ? [`- **Focus**: ${input.focus}`] : []),
    ...(input.agentRef ? [`- **Explorer Agent**: ${input.agentRef}${input.model ? ` (${input.model})` : ''}`] : []),
    `- **Context Scope**: ${input.stats.issuesAnalyzed} issue(s), ${input.stats.runtimeErrorsAnalyzed} runtime error(s), ${input.stats.decisionFallbacksAnalyzed} decision fallback(s), ${input.stats.problematicSessionsAnalyzed} failed/paused session(s), ${input.stats.diagnosticErrors} static error(s) / ${input.stats.diagnosticWarnings} warning(s)`,
    '',
    '---',
    '',
  ];
  return `${header.join('\n')}${input.bodyMarkdown.trim()}\n`;
}

export type ParsedDoctorCommand =
  | { readonly kind: 'inspect' }
  | { readonly kind: 'help' }
  | {
      readonly kind: 'evolve';
      readonly mode: DoctorEvolutionMode;
      readonly outPath?: string;
      readonly focus?: string;
    }
  | { readonly kind: 'history'; readonly limit?: number }
  | { readonly kind: 'show'; readonly target: string };

export function parseDoctorCommandArgs(rawRest: string): ParsedDoctorCommand {
  const trimmed = rawRest.trim();
  if (!trimmed) return { kind: 'inspect' };

  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  const head = (tokens[0] ?? '').toLowerCase();

  if (head === 'help' || head === '--help' || head === '-h') {
    return { kind: 'help' };
  }

  if (head === 'history' || head === 'list' || head === 'ls') {
    const rawLimit = tokens[1];
    const limit = rawLimit && /^\d+$/u.test(rawLimit) ? Number.parseInt(rawLimit, 10) : undefined;
    return { kind: 'history', ...(limit !== undefined ? { limit } : {}) };
  }

  if (head === 'show' || head === 'view') {
    return { kind: 'show', target: tokens[1] ?? '1' };
  }

  if (head === 'evolve' || head === '--evolve' || head === 'explore') {
    let mode: DoctorEvolutionMode = 'auto';
    let outPath: string | undefined;
    const focusParts: string[] = [];

    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      const lower = tok.toLowerCase();
      if (lower === '--offline' || lower === '--local' || lower === '--heuristic') {
        mode = 'heuristic';
      } else if (lower === '--llm') {
        mode = 'llm';
      } else if ((lower === '--out' || lower === '-o') && tokens[i + 1]) {
        outPath = tokens[i + 1]!;
        i += 1;
      } else {
        focusParts.push(tok);
      }
    }

    const focus = focusParts.join(' ').trim() || undefined;
    return {
      kind: 'evolve',
      mode,
      ...(outPath ? { outPath } : {}),
      ...(focus ? { focus } : {}),
    };
  }

  throw new Error(
    `Unknown $doctor subcommand '${tokens[0]}'. Usage: $doctor | $doctor evolve [--offline] [--out <file>] [focus] | $doctor history | $doctor show [1|id]`,
  );
}

export function formatEvolutionHistory(entries: readonly DoctorEvolutionHistoryEntry[]): string {
  if (entries.length === 0) {
    return '(No doctor self-evolution reports yet. Run `$doctor evolve [focus]` to generate one.)';
  }
  return entries
    .map((e, idx) => {
      const num = String(idx + 1).padStart(2, ' ');
      return `${num}. [${e.id}] ${e.timestamp} (${e.domainSlug}) · ${e.summary}\n    ${e.reportPath}`;
    })
    .join('\n');
}

import readline from 'node:readline/promises';
import type { PermissionRequest } from 'harnix';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import {
  createHerdrAgentReporter,
  type HerdrAgentReporter,
} from '../adapters/herdr/herdr-reporter.js';
import { OrcIpcServer } from '../adapters/ipc/orc-ipc-server.js';
import { resolveScopedActiveMcpProfiles } from '../app/active-turn-hooks.js';
import {
  createIpcGreyZoneDangerAssessor,
  isReadOnlyTaskRunInvocation,
  isWorkSessionWriteGated,
  resolveScopedWorkSessionPermissionMode,
} from '../adapters/ipc/ipc-scope-policy.js';
import { formatOrcAboutText } from '../app/about-service.js';
import { executeLocalDeliveryAction } from '../app/local-delivery-executor.js';
import { formatMutationScopeTag } from '../app/mutation-scope.js';
import {
  formatDomainDetailLines,
  parseDomainDeleteSlashArgs,
  parseDomainRenameSlashArgs,
} from '../app/domain-service.js';
import { executeDomainConfigSlashCommand } from './domain-config-command.js';
import { executeAuditDollarCommand } from './audit-command.js';
import { runWithConfigAuditContext } from '../domain/config-audit.js';
import {
  formatEvolutionHistory,
  parseDoctorCommandArgs,
} from '../app/diagnostics-service.js';
import {
  formatIssueList,
  formatIssuePathsReport,
  formatRuntimeErrorList,
  installProcessErrorHooks,
  parseIssueCommandArgs,
  redactSensitiveText,
} from '../app/issue-log-service.js';
import {
  formatWorkSessionRunningSummary,
  inspectWorkSessionRunningState,
} from '../app/archive-guard.js';
import type { OrcApp } from '../app/orc-app.js';
import {
  ReviewDisambiguationError,
  ReviewEmptyScopeError,
} from '../app/review-service.js';
import {
  executeKbSlashCommand,
  formatDonePostCompletionHint,
  formatPostCompletionConfigSummary,
  parsePostCompletionCommand,
  resolveParsedPostCompletionActions,
} from './kb-wrap-commands.js';
import {
  executeHookSlashCommand,
  executeMcpSlashCommand,
  executeSkillSlashCommand,
} from './extension-commands.js';
import {
  formatDomainWrapupsList,
  formatSessionWrapupDetail,
} from '../app/sage-context.js';
import {
  composeQuickReplySubmission,
  isPostCompletionQuickAction,
  parseQuickActionSelectionSpec,
  resolveEffectiveQuickActions,
} from '../app/session-handoff-service.js';
import {
  formatDomainWorktreesReport,
  formatSessionWorktreeLine,
  formatWorktreeInspectionReport,
  parseWorktreeSlashArgs,
} from '../app/worktree-service.js';
import {
  formatWorkspaceInitGitignorePrompt,
  formatWorkspaceInitReport,
  parseOrcCommandArgs,
  wrapOrcPromptForTurn,
} from '../domain/orc-command.js';
import {
  getActiveLocale,
  type LanguagePreference,
} from '../domain/i18n.js';
import {
  hasExecutableTaskCreateOptions,
  parseManualTaskCreateArgs,
  parseTaskRunArgs,
} from '../domain/task-command.js';
import {
  formatUsageReport,
  parseUsageCommandArgs,
} from '../domain/usage-command.js';
import {
  formatOutputModeDescription,
} from '../domain/output-mode.js';
import { formatLanguageStatus, formatLocaleName, hasMessageKey, t } from '../i18n/index.js';
import {
  applyDeliverySettingCommand,
  applyLanguageSettingCommand,
  applyMainSettingCommand,
  applyOutputSettingCommand,
  executeScopedDecisionSlashCommand,
  extractMutationScopeFlags,
  extractMutationScopeFromTokens,
  parseScenarioSetArgs,
  resolveInteractiveMutationScope,
} from './setting-command-helpers.js';
import {
  parseReviewCommandArgs,
  renderReviewFullMarkdown,
  renderReviewSummaryMarkdown,
  type ReviewScopeMode,
} from '../domain/review.js';
import { parseRoleInvocation } from '../domain/role-mentions.js';
import { parseRoleAssignReference } from '../domain/roles.js';
import { formatSettingUsage, resolveSettingCommand } from '../domain/setting-command.js';
import {
  assessDangerousAction,
  EMPTY_TOKEN_USAGE_STATS,
  extractSuggestedSessionTitle,
  formatAgentPresetSpec,
  formatTokenUsageCompact,
  formatTokenUsageDetailed,
  formatWorkSessionUsageBreakdown,
  type TokenUsageStats,
  formatBinding,
  formatDomainPolicySummary,
  formatKnowledgeRetrievalTransitionNote,
  formatPostCompletionActionsCommand,
  formatWorkSessionPolicyCompact,
  formatWorkSessionPresetBadge,
  getNextAgentPreset,
  getWorkSessionLaunchPreset,
  hasExplicitPresetLaunchTitle,
  isAgentPresetAllowedInDomain,
  isAutoWrapRequestedFromReply,
  isWorkSessionLaunchPresetCommand,
  isWorkSessionWorkspaceWriteGated,
  parseBindingSpec,
  parseDangerousCategoryFromKind,
  parsePermissionModeStrict,
  BUILT_IN_SCENARIO_SPECS,
  parseLlmScenarioIdStrict,
  parsePostCompletionActions,
  parsePresetLaunchArgs,
  parseReasoningEffortStrict,
  parseSessionStyleStrict,
  parseWorkSessionStatusStrict,
  PERMISSION_MODES,
  POST_COMPLETION_ACTION_SPECS,
  REASONING_EFFORT_OPTIONS,
  type AgentBinding,
  type Domain,
  type MainReasoningEffort,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type SessionArchiveFilter,
  type SessionStyle,
  type SessionTask,
  type SessionTaskScopeType,
  type SessionTaskTreeNode,
  type WorkSession,
  type WorkSessionPreset,
} from '../domain/types.js';
import {
  formatOrcConfigSummary,
  isReadOnlyOrcSlashCommand,
} from '../plugins/orc-control-plugin.js';
import type { AgentMode, LiveOrcStateSnapshot, OrcProcessControlPort } from '../plugins/types.js';
import {
  QUICK_PROMPT_PREFIX,
  parseQuickPromptCommandArgs,
  parseQuickPromptInput,
} from '../domain/quick-prompts.js';
import {
  getTuiOnlyCommandHint,
  parseDollarCommand,
} from './command-parity.js';
import { createStreamRenderer, fmt, renderTable } from './render.js';
import { resolveOrcBinPath } from './tui/app.js';
import {
  isSessionContextShorthandCommand,
  parseSessionContextResumeArgs,
  parseWorkSessionPolicyArguments,
  stripOptionalLeadingSeparator,
} from './tui/commands.js';

export interface ReplOptions {
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly workSessionRef?: string;
  readonly taskKey?: string;
  readonly binding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly outputMode?: OutputMode;
  readonly language?: LanguagePreference;
  readonly cwd?: string;
  readonly showThinking?: boolean;
  readonly herdrReporter?: HerdrAgentReporter;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  /** Optional test hook exposing the readline SIGINT trigger without emitting process-wide SIGINT. */
  readonly onReady?: (controls: { readonly triggerSigint: () => void }) => void;
}

export function createTerminalPermissionPrompt(
  rl: readline.Interface,
  herdr?: HerdrAgentReporter,
  onPermissionWaiting?: (request: PermissionRequest, inferredKind: string) => void,
): InteractivePermissionPrompt {
  return async (request: PermissionRequest, inferredKind: string) => {
    onPermissionWaiting?.(request, inferredKind);
    const danger = assessDangerousAction(request);
    const dangerCat = danger?.category ?? parseDangerousCategoryFromKind(inferredKind);
    const isDangerous = dangerCat !== undefined;
    const preview =
      request.input !== undefined ? JSON.stringify(request.input).slice(0, 180) : '';

    if (isDangerous) {
      const catKey = `danger.cat.${dangerCat}`;
      const catLabel = hasMessageKey(catKey) ? t(catKey) : dangerCat;
      const reasonLabel = danger
        ? hasMessageKey(danger.reasonKey)
          ? t(danger.reasonKey)
          : danger.reasonKey
        : catLabel;
      const detailLine = danger
        ? t('repl.dangerDetail', {
            category: catLabel,
            reason: reasonLabel,
            matched: danger.matched,
          })
        : `  Risk: ${catLabel}`;
      process.stdout.write(
        `\n${fmt.red(fmt.bold(t('repl.dangerBanner')))} tool=${fmt.bold(request.toolName)} kind=${fmt.red(inferredKind)}` +
          `${request.title ? ` (${request.title})` : ''}\n` +
          `${fmt.red(detailLine)}` +
          `${preview ? `\n  input: ${fmt.dim(preview)}` : ''}\n`,
      );
      const blockedMessage = request.title
        ? `[HIGH RISK: ${dangerCat}] ${request.toolName} (${inferredKind}): ${request.title}`
        : `[HIGH RISK: ${dangerCat}] Approve ${request.toolName} (${inferredKind})`;
      const releaseBlocked = herdr?.enterBlocked(blockedMessage);
      try {
        const answer = (await rl.question(fmt.red(t('repl.dangerQuestion'))))
          .trim()
          .toLowerCase();
        if (answer === 'y' || answer === 'yes') return 'allow_once';
        if (answer === 'a' || answer === 'always') {
          process.stdout.write(`${fmt.yellow(t('repl.dangerAllowOnceNotice'))}\n`);
          return 'allow_once';
        }
        return 'deny';
      } finally {
        releaseBlocked?.();
      }
    }

    process.stdout.write(
      `\n${fmt.yellow(t('repl.approvalBanner'))} tool=${fmt.bold(request.toolName)} kind=${inferredKind}` +
        `${request.title ? ` (${request.title})` : ''}` +
        `${preview ? `\n  input: ${fmt.dim(preview)}` : ''}\n`,
    );
    const blockedMessage = request.title
      ? `${request.toolName} (${inferredKind}): ${request.title}`
      : `Approve ${request.toolName} (${inferredKind})`;
    const releaseBlocked = herdr?.enterBlocked(blockedMessage);
    try {
      const answer = (await rl.question(fmt.yellow(t('repl.approvalQuestion'))))
        .trim()
        .toLowerCase();
      if (answer === 'y' || answer === 'yes') return 'allow_once';
      if (answer === 'a' || answer === 'always') return 'allow_kind';
      return 'deny';
    } finally {
      releaseBlocked?.();
    }
  };
}

async function confirmArchiveSessionInRepl(
  rl: readline.Interface,
  app: OrcApp,
  target: WorkSession,
): Promise<boolean> {
  if (target.archivedAt) return true;
  const running = inspectWorkSessionRunningState(app, target);
  if (running.isRunning) {
    const summary = formatWorkSessionRunningSummary(running);
    const detail = summary ? ` (${summary})` : '';
    process.stdout.write(
      `${fmt.red(fmt.bold(t('cli.archive.runningWarning', { code: target.code, title: target.title, detail })))}\n`,
    );
    const answer = (
      await rl.question(fmt.red(t('cli.archive.confirmRunningPrompt', { code: target.code })))
    )
      .trim()
      .toLowerCase();
    if (answer !== 'y' && answer !== 'yes') {
      process.stdout.write(`${fmt.dim(t('cli.archive.cancelled'))}\n\n`);
      return false;
    }
    return true;
  }
  const answer = (
    await rl.question(
      fmt.yellow(t('cli.archive.confirmPrompt', { code: target.code, title: target.title })),
    )
  )
    .trim()
    .toLowerCase();
  if (answer !== 'y' && answer !== 'yes') {
    process.stdout.write(`${fmt.dim(t('cli.archive.cancelled'))}\n\n`);
    return false;
  }
  return true;
}

function renderSessionTaskTable(
  tasks: readonly SessionTask[],
  tokenUsageByTaskId?: Readonly<Record<string, TokenUsageStats>>,
): string {
  if (tasks.length === 0) return fmt.dim(t('repl.noSubtasks'));
  return renderTable(
    [
      t('cli.col.key'),
      t('cli.col.status'),
      t('cli.col.depends'),
      t('cli.col.agentModel'),
      t('cli.col.tokens'),
      t('cli.col.title'),
    ],
    tasks.map((s) => {
      const tok = tokenUsageByTaskId?.[s.id];
      const tokText = tok && tok.totalTokens > 0 ? formatTokenUsageCompact(tok) : '-';
      return [
        s.key ?? s.id.slice(0, 8),
        s.status,
        s.dependsOn.join(',') || '-',
        s.binding ? formatBinding(s.binding) : s.roleId ? `role:${s.roleId}` : '-',
        tokText,
        s.title.slice(0, 44),
      ];
    }),
  );
}

function formatTaskTreeLines(
  roots: readonly SessionTaskTreeNode[],
  depth = 0,
  tokenUsageByTaskId?: Readonly<Record<string, TokenUsageStats>>,
): string[] {
  const lines: string[] = [];
  for (const node of roots) {
    const indent = '  '.repeat(depth);
    const mark =
      node.status === 'done'
        ? '[x]'
        : node.status === 'in_progress'
          ? '[>]'
          : node.status === 'failed'
            ? '[!]'
            : node.status === 'blocked'
              ? '[B]'
              : '[ ]';
    const keyPart = node.key ? `${node.key} ` : '';
    const workerPart =
      node.binding ? ` (${formatBinding(node.binding)})` : node.roleId ? ` (@${node.roleId})` : '';
    const tok = tokenUsageByTaskId?.[node.id];
    const tokPart = tok && tok.totalTokens > 0 ? ` · ${fmt.dim(formatTokenUsageCompact(tok))}` : '';
    lines.push(`${indent}${mark} ${keyPart}${node.title}${workerPart}${tokPart}`);
    if (node.children.length > 0) {
      lines.push(...formatTaskTreeLines(node.children, depth + 1, tokenUsageByTaskId));
    }
  }
  return lines;
}

export function startChatRepl(app: OrcApp, options: ReplOptions = {}): Promise<void> {
  return runWithConfigAuditContext({ source: 'repl' }, () => startChatReplInner(app, options));
}

async function startChatReplInner(app: OrcApp, options: ReplOptions = {}): Promise<void> {
  let domain = app.domains.resolve(options.domainSlug);
  let activeWorkSession: WorkSession | undefined;

  if (options.workSessionRef) {
    activeWorkSession = app.workSessions.getWorkSession(options.workSessionRef);
  } else if (options.sessionId) {
    const byWs =
      app.store.getWorkSessionByRef(options.sessionId) ??
      app.store.getWorkSessionByTranscriptSessionId(options.sessionId);
    if (byWs) {
      activeWorkSession = byWs;
    }
  }

  if (activeWorkSession) {
    const wsDomain = app.store.getDomainById(activeWorkSession.domainId);
    if (wsDomain) domain = wsDomain;
  }

  let mainSession = app.chat.getOrCreateMainSession(domain, options.cwd);
  if (options.sessionId && !activeWorkSession) {
    const direct = app.store.getSession(options.sessionId);
    if (direct && direct.kind === 'main') {
      mainSession = direct;
      const sesDomain = app.store.getDomainById(direct.domainId);
      if (sesDomain) domain = sesDomain;
    }
  }

  let attachedTask: SessionTask | undefined =
    activeWorkSession && options.taskKey
      ? app.store.getSessionTaskByKey('work_session', activeWorkSession.id, options.taskKey)
      : undefined;

  let bindingOverride = options.binding;
  let bindingOverrideFromPreset = false;
  let activePresetOverrideId: string | undefined;
  const sessionReasoningEffortOverrides = new Map<string, ReasoningEffort>();
  const initialEffectivePolicy = app.domains.resolveEffectivePolicy(domain);
  const rawInitialActivePreset = !options.binding ? app.agents.getEffectiveActivePreset() : undefined;
  const initialActivePreset =
    rawInitialActivePreset && isAgentPresetAllowedInDomain(rawInitialActivePreset, domain.slug)
      ? rawInitialActivePreset
      : undefined;
  if (rawInitialActivePreset && !initialActivePreset) {
    app.agents.setActiveAgentPresetId(null);
  }
  if (initialActivePreset) {
    activePresetOverrideId = initialActivePreset.id;
  }
  let permissionMode: PermissionMode =
    options.permissionMode ?? initialEffectivePolicy.safety.permissionMode;
  let reasoningEffort: ReasoningEffort =
    options.binding?.reasoningEffort ??
    initialActivePreset?.reasoningEffort ??
    initialEffectivePolicy.session.reasoningEffort;
  let mainReasoningEffort: MainReasoningEffort = initialEffectivePolicy.session.mainReasoningEffort;
  let defaultSessionStyle: SessionStyle = initialEffectivePolicy.session.defaultSessionStyle;
  let outputMode: OutputMode = options.outputMode ?? initialEffectivePolicy.session.outputMode;
  let injectWorkspaceContext = initialEffectivePolicy.session.injectWorkspaceContext;

  const out = options.output ?? process.stdout;
  const rl = readline.createInterface({
    input: options.input ?? process.stdin,
    output: out,
    terminal: options.input ? false : Boolean(process.stdin.isTTY),
  });

  let replIpcServer: OrcIpcServer | undefined;
  let replIpcServerStartPromise: Promise<OrcIpcServer> | undefined;
  let replClosed = false;
  app.syncActiveLocale(options.language, domain);

  const currentAgentMode = (): AgentMode => {
    if (attachedTask) return 'task_worker';
    if (activeWorkSession) return 'work_session';
    return 'main';
  };
  const currentCwd = () => activeWorkSession?.cwd ?? mainSession.cwd;
  const currentSessionId = () =>
    attachedTask?.workerSessionId ?? activeWorkSession?.transcriptSessionId ?? mainSession.id;
  const currentTaskScope = (): {
    readonly scopeType: SessionTaskScopeType;
    readonly scopeId: string;
    readonly label: string;
  } =>
    activeWorkSession
      ? {
          scopeType: 'work_session',
          scopeId: activeWorkSession.id,
          label: `${activeWorkSession.code} · ${activeWorkSession.title}`,
        }
      : {
          scopeType: 'main',
          scopeId: mainSession.id,
          label: 'Main',
        };

  const applyEffectiveDomainPolicyToRepl = (targetDomain: Domain = domain) => {
    const effectivePolicy = app.domains.resolveEffectivePolicy(targetDomain);
    if (effectivePolicy.safety.permissionMode !== permissionMode) {
      app.permissionApprovals.clear();
    }
    permissionMode = effectivePolicy.safety.permissionMode;
    reasoningEffort = effectivePolicy.session.reasoningEffort;
    mainReasoningEffort = effectivePolicy.session.mainReasoningEffort;
    defaultSessionStyle = effectivePolicy.session.defaultSessionStyle;
    outputMode = effectivePolicy.session.outputMode;
    injectWorkspaceContext = effectivePolicy.session.injectWorkspaceContext;
    if (bindingOverride) {
      bindingOverride = { ...bindingOverride, permissionMode };
    }
    app.syncActiveLocale(options.language, targetDomain);
  };

  const clearIncompatiblePresetForReplDomain = (targetDomain: Domain = domain) => {
    const currentPreset = activePresetOverrideId
      ? app.agents.getAgentPreset(activePresetOverrideId)
      : undefined;
    if (
      bindingOverrideFromPreset &&
      (!currentPreset || !isAgentPresetAllowedInDomain(currentPreset, targetDomain.slug))
    ) {
      bindingOverride = undefined;
      bindingOverrideFromPreset = false;
      activePresetOverrideId = undefined;
    }
    const storedActiveId = app.agents.getActiveAgentPresetId();
    if (storedActiveId) {
      const storedPreset = app.agents.getAgentPreset(storedActiveId);
      if (!storedPreset || !isAgentPresetAllowedInDomain(storedPreset, targetDomain.slug)) {
        app.agents.setActiveAgentPresetId(null);
      }
    }
  };

  const syncReplPrefsFromApp = () => {
    const latestDomain = app.domains.getActive();
    if (latestDomain.id !== domain.id) {
      domain = latestDomain;
      mainSession = app.chat.getOrCreateMainSession(domain, options.cwd);
      clearIncompatiblePresetForReplDomain(domain);
    }
    applyEffectiveDomainPolicyToRepl(domain);
  };

  const resolveReplMainBindingInfo = (): {
    readonly binding?: AgentBinding;
    readonly label: string;
    readonly explicitEffort?: ReasoningEffort;
  } => {
    const curPrefs = app.getUiPreferences();
    const mainScenario = app.roles.getScenarioView('main_chat', domain);
    if (mainScenario.targetKind === 'preset' && !mainScenario.presetMissing) {
      const preset = mainScenario.presetId
        ? app.agents.getAgentPreset(mainScenario.presetId)
        : undefined;
      if (preset) {
        return {
          binding: { ...preset.binding, reasoningEffort: preset.reasoningEffort },
          label: `preset:${preset.id} (${mainScenario.bindingLabel})`,
          explicitEffort: preset.reasoningEffort,
        };
      }
    }
    if (mainScenario.targetKind === 'binding' && mainScenario.directBinding) {
      return {
        binding: mainScenario.directBinding,
        label: `binding ${mainScenario.bindingLabel}`,
        ...(mainScenario.directBinding.reasoningEffort
          ? { explicitEffort: mainScenario.directBinding.reasoningEffort }
          : {}),
      };
    }
    const roleBinding =
      mainScenario.effectiveRole !== 'council'
        ? app.roles.getRoleBinding(mainScenario.effectiveRole, domain)
        : undefined;
    const effective =
      roleBinding ?? app.domains.resolveEffectivePolicy(domain).session.mainBinding ?? curPrefs.mainBinding;
    return {
      ...(effective ? { binding: effective } : {}),
      label:
        mainScenario.targetKind === 'role'
          ? `@${mainScenario.effectiveRole} (${mainScenario.bindingLabel})`
          : effective
            ? formatBinding(effective)
            : '(inherit domain default)',
    };
  };

  const resolveReplMainEffectiveEffort = (): ReasoningEffort | undefined => {
    if (bindingOverride?.reasoningEffort) {
      return bindingOverride.reasoningEffort;
    }
    if (!bindingOverride) {
      const info = resolveReplMainBindingInfo();
      if (info.explicitEffort) {
        return info.explicitEffort;
      }
    }
    return mainReasoningEffort === 'inherit' ? reasoningEffort : mainReasoningEffort;
  };

  const buildReplProcessControl = (): OrcProcessControlPort => ({
    getState(): LiveOrcStateSnapshot {
      const scope = currentTaskScope();
      const taskSnap = app.sessionTasks.getTree(scope.scopeType, scope.scopeId);
      let activeAgentLabel = '(unconfigured)';
      try {
        const prefMainBinding = resolveReplMainBindingInfo().binding;
        const resolved = app.agents.resolveBinding({
          domain,
          ...(attachedTask?.binding
            ? { subtaskBinding: attachedTask.binding }
            : !activeWorkSession && prefMainBinding
              ? { sessionBinding: prefMainBinding }
              : mainSession.binding
                ? { sessionBinding: mainSession.binding }
                : {}),
          ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
          permissionModeOverride: permissionMode,
        });
        activeAgentLabel = formatBinding(resolved.binding);
      } catch {
        // leave unconfigured label
      }
      return {
        activeView: activeWorkSession ? 'work_session' : 'main',
        defaultSessionStyle,
        mainReasoningEffort,
        domain: {
          id: domain.id,
          slug: domain.slug,
          name: domain.name,
          cwd: currentCwd(),
        },
        domains: app.domains.list().map((d) => ({
          slug: d.slug,
          name: d.name,
          isActive: d.slug === domain.slug,
        })),
        sessionId: currentSessionId(),
        sessionTitle: activeWorkSession ? activeWorkSession.title : mainSession.title,
        ...(attachedTask ? { attachedTaskKey: attachedTask.key ?? attachedTask.id } : {}),
        activeAgentLabel,
        permissionMode,
        reasoningEffort,
        outputMode,
        tasksSummary: {
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          total: taskSnap.summary.total,
          completed: taskSnap.summary.done,
          inProgress: taskSnap.summary.inProgress,
        },
      };
    },
    isReadOnlyCommand: (cmd) => isReadOnlyOrcSlashCommand(cmd),
    async executeCommand(command) {
      return {
        ok: false,
        output: `Direct REPL slash dispatch for '${command}' is unavailable; use orc_get_config, orc_update_config, or orc_init_workspace instead.`,
      };
    },
    onStateChanged: () => {
      syncReplPrefsFromApp();
    },
  });

  const ensureReplIpcServer = async (): Promise<OrcIpcServer> => {
    if (replClosed) throw new Error('OrcIpcServer is closed');
    if (replIpcServerStartPromise) return replIpcServerStartPromise;
    if (replIpcServer?.url && replIpcServer?.configPath) return replIpcServer;

    const startPromise = (async (): Promise<OrcIpcServer> => {
      if (!replIpcServer) {
        replIpcServer = new OrcIpcServer({
          registry: app.plugins,
          getContext: (scope) => {
            const scopedSessionId = scope?.sessionId ?? currentSessionId();
            const hook = app.turnHooks.get(scopedSessionId);
            if (scope?.workSessionId || scope?.sessionCode) {
              const scopedWs = scope.workSessionId
                ? app.store.getWorkSessionById(scope.workSessionId)
                : app.store.getWorkSessionByRef(scope.sessionCode!);
              if (scopedWs) {
                const scopedDomain = app.store.getDomainById(scopedWs.domainId) ?? domain;
                const wsSessionId = scope.sessionId ?? scopedWs.transcriptSessionId;
                const wsOwnHook = app.turnHooks.get(wsSessionId);
                const wsHook = wsOwnHook ?? hook;
                const wsMode = scope.taskKey ? 'task_worker' : 'work_session';
                const activeMcpProfiles = resolveScopedActiveMcpProfiles(
                  app.getSkillPoliciesConfig(),
                  { domainSlug: scopedDomain.slug, mode: wsMode },
                  wsHook,
                );
                return {
                  mode: wsMode,
                  domainId: scopedDomain.id,
                  domainSlug: scopedDomain.slug,
                  sessionId: wsSessionId,
                  workSessionId: scopedWs.id,
                  sessionCode: scopedWs.code,
                  ...(scope.taskKey ? { taskKey: scope.taskKey } : {}),
                  cwd: scopedWs.cwd,
                  permissionMode: resolveScopedWorkSessionPermissionMode(
                    app,
                    scopedWs,
                    scope,
                    permissionMode,
                  ),
                  outputMode,
                  processControl: buildReplProcessControl(),
                  ...(activeMcpProfiles ? { activeMcpProfiles } : {}),
                  ...(wsOwnHook?.includeDeferredTools ? { includeDeferredTools: true } : {}),
                  ...(wsHook?.mainReadonlyGuard
                    ? { mainReadonlyGuard: wsHook.mainReadonlyGuard }
                    : {}),
                  ...(wsHook?.onWorkSessionDispatched
                    ? { onWorkSessionDispatched: wsHook.onWorkSessionDispatched }
                    : {}),
                  onAskPermission,
                };
              }
            }
            const mode = currentAgentMode();
            const activeMcpProfiles = resolveScopedActiveMcpProfiles(
              app.getSkillPoliciesConfig(),
              { domainSlug: domain.slug, mode },
              hook,
            );
            return {
              mode,
              domainId: domain.id,
              domainSlug: domain.slug,
              sessionId: scopedSessionId,
              ...(activeWorkSession
                ? { workSessionId: activeWorkSession.id, sessionCode: activeWorkSession.code }
                : {}),
              ...(attachedTask ? { taskKey: attachedTask.key ?? attachedTask.id } : {}),
              cwd: currentCwd(),
              permissionMode,
              outputMode,
              processControl: buildReplProcessControl(),
              ...(activeMcpProfiles ? { activeMcpProfiles } : {}),
              ...(hook?.includeDeferredTools ? { includeDeferredTools: true } : {}),
              ...(hook?.mainReadonlyGuard ? { mainReadonlyGuard: hook.mainReadonlyGuard } : {}),
              ...(hook?.onWorkSessionDispatched
                ? { onWorkSessionDispatched: hook.onWorkSessionDispatched }
                : {}),
              onAskPermission,
            };
          },
          onAskPermission: () => onAskPermission,
          isWorkspaceReadOnly: (scope) => {
            if (scope?.sessionId) {
              const s = app.store.getSession(scope.sessionId);
              if (s?.kind === 'main') return true;
            }
            const targetId =
              scope?.workSessionId ??
              (scope?.sessionCode
                ? app.store.getWorkSessionByRef(scope.sessionCode)?.id
                : undefined) ??
              activeWorkSession?.id;
            if (targetId) {
              return isWorkSessionWriteGated(app, targetId);
            }
            return !activeWorkSession && !attachedTask;
          },
          isReadOnlyPluginInvocation: (toolName, args, scope) => {
            const targetId =
              scope?.workSessionId ??
              (scope?.sessionCode
                ? app.store.getWorkSessionByRef(scope.sessionCode)?.id
                : undefined) ??
              activeWorkSession?.id;
            return isReadOnlyTaskRunInvocation(app, targetId, toolName, args);
          },
          getDangerGuard: () => app.getEffectiveUiPreferences(domain).dangerGuard,
          assessGreyZoneDanger: createIpcGreyZoneDangerAssessor(app, () => ({
            domainId: domain.id,
            cwd: currentCwd(),
          })),
          approvalStore: app.permissionApprovals,
          turnDangerGrants: app.turnDangerGrants,
          issueLog: app.issueLog,
        });
      }
      const server = replIpcServer;
      if (!server.url || !server.configPath) {
        try {
          await server.start();
        } catch (err) {
          await server.close().catch(() => {});
          if (replIpcServer === server) replIpcServer = undefined;
          if (!replClosed) {
            app.issueLog.recordRuntimeError({
              level: 'warn',
              source: 'ipc',
              code: 'IPC_SERVER_START_FAILED',
              error: err,
              message: `Failed to start orc REPL IPC server: ${err instanceof Error ? err.message : String(err)}`,
              domainSlug: domain.slug,
            });
          }
          throw err;
        }
      }
      if (replClosed) throw new Error('OrcIpcServer is closed');
      const buildWorkSessionMcpBridge = (ws: WorkSession) => {
        const active = (server.url && server.configPath ? server : undefined) ?? replIpcServer;
        if (!active?.url || !active?.configPath) return undefined;
        const scope = {
          sessionId: ws.transcriptSessionId,
          workSessionId: ws.id,
          sessionCode: ws.code,
        };
        return {
          mcpServers: [active.buildMcpServerConfig(resolveOrcBinPath(), scope)],
          extraEnvOverrides: active.buildEnvOverrides(scope),
        };
      };
      app.workSessionRunner.setDefaultRuntimeProviders({
        buildMcpBridge: buildWorkSessionMcpBridge,
        onAskPermission: () => onAskPermission,
      });
      app.sessionTasks.setDefaultTaskMcpBridgeProvider((ws, task) => {
        const active = (server.url && server.configPath ? server : undefined) ?? replIpcServer;
        if (!active?.url || !active?.configPath) return undefined;
        const scope = {
          ...(task.workerSessionId ? { sessionId: task.workerSessionId } : {}),
          workSessionId: ws.id,
          sessionCode: ws.code,
          taskKey: task.key ?? task.id,
        };
        return {
          mcpServers: [active.buildMcpServerConfig(resolveOrcBinPath(), scope)],
          extraEnvOverrides: active.buildEnvOverrides(scope),
        };
      });
      app.sessionTasks.setDefaultWorkSessionMcpBridgeProvider(buildWorkSessionMcpBridge);
      return server;
    })();

    replIpcServerStartPromise = startPromise;
    try {
      return await startPromise;
    } finally {
      if (replIpcServerStartPromise === startPromise) {
        replIpcServerStartPromise = undefined;
      }
    }
  };

  const herdr = options.herdrReporter ?? createHerdrAgentReporter();
  const syncHerdrSession = () => {
    herdr.updateSession({
      sessionId: currentSessionId(),
      domainSlug: domain.slug,
      plain: true,
    });
  };

  let activeTurnAbort: AbortController | undefined;
  let lastSigintAt = 0;
  let lastSigintHandledAt = 0;

  const handleSigint = () => {
    const now = Date.now();
    if (now - lastSigintHandledAt < 25) return;
    lastSigintHandledAt = now;
    if (activeTurnAbort && !activeTurnAbort.signal.aborted) {
      activeTurnAbort.abort();
      process.stdout.write(`\n${fmt.yellow('[Cancelled active turn]')}\n`);
      return;
    }
    if (now - lastSigintAt < 1500) {
      rl.close();
      return;
    }
    lastSigintAt = now;
    process.stdout.write(`\n${fmt.dim('Press Ctrl+C again or run $exit to quit.')}\n`);
  };

  rl.on('SIGINT', handleSigint);
  process.on('SIGINT', handleSigint);
  options.onReady?.({ triggerSigint: () => rl.emit('SIGINT') });

  const withWorking = async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const ac = new AbortController();
    activeTurnAbort = ac;
    const releaseWorking = herdr.enterWorking();
    try {
      return await fn(ac.signal);
    } finally {
      if (activeTurnAbort === ac) {
        activeTurnAbort = undefined;
      }
      releaseWorking();
    }
  };

  const isActiveWorkSessionWriteGated = (): boolean => {
    if (!activeWorkSession) return true; // Main is always workspace-readonly
    const liveWs = app.store.getWorkSessionById(activeWorkSession.id);
    if (!liveWs) return false;
    const plan = app.store.getSessionPlan(liveWs.id, liveWs.activePlanVersion ?? undefined);
    const isShapeFirstTurn =
      liveWs.policy.preset === 'shape' &&
      liveWs.status !== 'done' &&
      liveWs.status !== 'cancelled' &&
      !app.store
        .listMessages(liveWs.transcriptSessionId)
        .some((m) => m.role === 'assistant' && m.content.trim().length > 0);
    return isWorkSessionWorkspaceWriteGated(liveWs, {
      hasApprovedPlan: plan?.status === 'approved',
      isShapeFirstTurn,
    });
  };

  const onAskPermission = createTerminalPermissionPrompt(rl, herdr, (permReq, inferredKind) => {
    app.lifecycleHooks.notifyPermissionWaiting({
      requestId: permReq.requestId,
      toolName: permReq.toolName,
      inferredKind,
      ...(permReq.title ? { title: permReq.title } : {}),
      domainSlug: domain.slug,
    });
  });

  const waitWorkSessionHandleWithStream = async (
    handle: ReturnType<OrcApp['workSessionRunner']['dispatchTurn']>,
  ) => {
    let printedLen = 0;
    const unsub = app.workSessionRunner.subscribe((ev) => {
      if (ev.kind === 'stream_delta' && ev.workSessionId === handle.session.id) {
        const next = ev.view.stream.text;
        if (next.length > printedLen) {
          out.write(next.slice(printedLen));
          printedLen = next.length;
        }
      }
    });
    try {
      const finished = await withWorking((signal) => {
        const onAbort = () => {
          app.workSessionRunner.pauseOrCancelSession(
            handle.session.id,
            'pause',
            'Cancelled via SIGINT',
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        return handle.promise.finally(() => signal.removeEventListener('abort', onAbort));
      });
      if (printedLen === 0 && finished.summary) {
        out.write(`${finished.summary.trimEnd()}\n`);
      } else if (printedLen > 0) {
        out.write('\n');
      }
      if (finished.error) {
        out.write(`${fmt.red(`Error: ${finished.error}`)}\n`);
      }
      return finished;
    } finally {
      unsub();
    }
  };

  const printBanner = () => {
    const resolvedPreview = (() => {
      try {
        const prefMainBinding = resolveReplMainBindingInfo().binding;
        const r = app.agents.resolveBinding({
          domain,
          ...(attachedTask?.binding
            ? { subtaskBinding: attachedTask.binding }
            : !activeWorkSession && prefMainBinding
              ? { sessionBinding: prefMainBinding }
              : mainSession.binding
                ? { sessionBinding: mainSession.binding }
                : {}),
          ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
          permissionModeOverride: permissionMode,
        });
        return formatBinding(r.binding);
      } catch {
        return t('repl.unconfigured');
      }
    })();

    const modeTag =
      attachedTask && activeWorkSession
        ? `task=${fmt.magenta(`${activeWorkSession.code}/${attachedTask.key ?? attachedTask.id.slice(0, 8)}`)}`
        : activeWorkSession
          ? `session=${fmt.yellow(activeWorkSession.code)}`
          : `main=${fmt.cyan(mainSession.id)} style=${fmt.dim(defaultSessionStyle)}`;

    process.stdout.write(
      `${fmt.bold('orc')} ${fmt.dim('v0.2.0')}  ` +
        `domain=${fmt.cyan(domain.slug)}  ` +
        `${modeTag}  ` +
        `agent=${fmt.green(resolvedPreview)}  ` +
        `output=${outputMode === 'minimal' ? fmt.yellow(outputMode) : fmt.dim(outputMode)}  ` +
        `lang=${fmt.dim(getActiveLocale())}\n` +
        `${fmt.dim(t('repl.bannerHint'))}\n\n`,
    );
  };

  printBanner();

  const printHelp = () => {
    process.stdout.write(
      [
        fmt.bold(t('repl.help.secDomain')),
        '  $orc <prompt> | init [--no-gitignore] | config                                   Chat directly in Main, init workspace, or inspect config',
        '  $switch [sage|orchestrator]                                                      Switch default WorkSession style',
        '  $domain [list|show [slug]|use <slug>|new <slug> [name]|delete <slug>]           Manage domains & policies',
        '  $new [title]                                                                     Start a fresh Main session',
        '  $promote [title]                                                                 Promote current Main thread to a WorkSession',
        '',
        fmt.bold(t('repl.help.secTask')),
        '  (plain text in Main)                          Launch a background WorkSession directly (zero routing delay)',
        '  $ship <goal>                                  Quick launch: clear lightweight WorkSession (worktree)',
        '  $shape <idea>                                 Quick launch: clarify intent & options first (write-gated)',
        '  $fix <symptom>                                Quick launch: root-cause diagnosis before fix + strict verify',
        '  $epic <goal>                                  Quick launch: formal 4-section plan approval + DAG workers',
        '  $research <topic>                             Quick launch: read-only investigation & findings report',
        '  $session [list|show|wrapup [q] [clear]|use|exit|new|run|pause|resume|reply|complete|ack|inbox|digest|archive|unarchive|archives|cancel|rm|prune|rename|policy|status]',
        '  $archive|$pause|$resume|$complete|$cancel|$rename|$show|$policy|$status|$ack  Current-session shorthands',
        '  $inbox                                        List pending human-readable WorkSession handoff reports',
        '  $do [<code> <action|prompt>]                  Quickly dispose of a pending session handoff report',
        '  $digest [code|all] [:: <note>]                Digest pending session reports into Main',
        '  $plan | $revise <feedback> | $approve | $split  Structured 4-section planning & Task DAG split',
        '',
        fmt.bold(t('repl.help.secSubtask')),
        '  $task [list|add <title>|done <key>|assign <key> <spec>|run [c]|retry <key> [spec]|attach <key>|rm <key>]',
        '  $assign <key> <spec> | $run [c] | $attach <key> | $back | $done [summary] | $retry <key> [spec] | $logs [key]',
        '',
        fmt.bold(t('repl.help.secAgent')),
        '  $agent [list|discover|probe [kind]|<preset|kind:id[@model]>]  Switch/inspect harnesses (aliases: $agents, $discover, $probe)',
        '  $model [list|<modelId>]                       Inspect or switch active model',
        '  $preset [list|use <id>|save <id>|add <id> <spec> [--effort <lvl>]|remove <id>|move <id> <pos>|next]  Manage presets (alias: $presets)',
        '  $role [list|set <role> <preset|spec|inherit>|reset <role|all>|council ...]  Configure 8 roles & Council (alias: $roles)',
        '  $usage [all|agents|providers|local|<id>] [--all] [--used] [--refresh]  Inspect provider/ACP quota & local token stats',
        '  $council <question> | @council <question>     Parallel multi-model consensus synthesis',
        '  $review [uncommitted|branch|commit <sha>|range <a..b>|inspect|probe|prefs] [--engine builtin|acp] [--agent <spec>] [--save]',
        '  @explorer / @oracle / @reviewer / @designer / @fixer <q>  Invoke a bound specialist role directly',
        '  $think [off|minimal|low|medium|high|xhigh|max] Set or cycle reasoning effort',
        '',
        fmt.bold('Workspace & System:'),
        '  $setting [show|main|role|preset|provider|decision|kb|mcp|hook|skill|permission|output|lang|context|worktree|review|wrap]  Settings overview & configuration (alias: $settings)',
        '  $orc <prompt> | init [--no-gitignore] | config  Chat directly in Main, init workspace (.tmp/.worktrees), or inspect config',
        '  $worktree [status|list|create|clean|prune|on|off]  Manage WorkSession Git worktrees & default isolation',
        '  $prompt [template] [args] | $tpl:<name>       List or expand custom prompt templates (.orc/prompts/)',
        '  $qp [list|show|add|set|rm|reset] | %<name>    Manage or invoke custom quick prompts (e.g. %why)',
        '  $doctor [evolve [--offline] [--out <file>] [focus] | history | show [1|id]]  Diagnostics & context-based self-evolution',
        '  $audit [list|show <id>|diff <id>|rollback <id> [--batch] [--dry-run] [--force]|prune]  Config audit history & rollback',
        '  $issue [<desc> | list | show [1|id] | errors | path]  Record problem snapshot to ~/.orc/logs/ (alias: $bug)',
        '  $help | $exit                                 Help / Quit (Ctrl+C cancels active turn; double Ctrl+C exits)',
        '',
        fmt.dim(t('cmd.help.settingCompatNote')),
        '',
      ].join('\n'),
    );
  };

  const runDigestCommand = async (rawArg: string): Promise<void> => {
    const sepIdx = rawArg.indexOf('::');
    const head = (sepIdx >= 0 ? rawArg.slice(0, sepIdx) : rawArg).trim();
    const userNote = sepIdx >= 0 ? rawArg.slice(sepIdx + 2).trim() || undefined : undefined;
    const refs = head ? head.split(/[\s,]+/u).filter(Boolean) : [];
    const targets = app.handoffs.resolveHandoffsForAction(
      domain.slug,
      refs.length === 0 || refs.some((r) => r.toLowerCase() === 'all') ? undefined : refs,
      {
        includeNonPendingForExplicitRef:
          refs.length > 0 && !refs.some((r) => r.toLowerCase() === 'all'),
      },
    );
    if (targets.length === 0) {
      process.stdout.write(`${fmt.dim('(No pending session handoffs to digest)')}\n\n`);
      return;
    }
    const packet = app.handoffs.buildMainSessionDigestPrompt(targets, {
      ...(userNote ? { userNote } : {}),
    });
    const renderer = createStreamRenderer({
      ...(options.showThinking ? { showThinking: true } : {}),
    });
    const res = await withWorking((signal) =>
      app.chat.sendMessage({
        sessionId: mainSession.id,
        input: packet.input,
        displayInput: packet.displayInput,
        agentMode: 'main',
        permissionMode: 'readonly',
        ...(resolveReplMainEffectiveEffort()
          ? { reasoningEffort: resolveReplMainEffectiveEffort()! }
          : {}),
        outputMode,
        injectWorkspaceContext,
        ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
        signal,
        onEvent: renderer.onEvent,
        onAskPermission,
      }),
    );
    renderer.flush();
    app.handoffs.markDigested(
      targets.map((h) => h.id),
      { sessionId: mainSession.id, messageId: res.reply.id },
      domain.slug,
    );
    process.stdout.write(
      `${fmt.green(`Digested ${targets.length} handoff(s):`)} ${targets.map((h) => h.sessionCode).join(', ')}\n\n`,
    );
  };

  const runChatTurn = async (promptText: string): Promise<void> => {
    await ensureReplIpcServer().catch(() => undefined);
    if (attachedTask && activeWorkSession) {
      const renderer = createStreamRenderer({
        ...(options.showThinking ? { showThinking: true } : {}),
      });
      const result = await withWorking((signal) =>
        app.sessionTasks.chatWithTaskWorker(
          activeWorkSession!.id,
          attachedTask!.key ?? attachedTask!.id,
          promptText,
          {
            permissionMode,
            reasoningEffort,
            signal,
            onEvent: renderer.onEvent,
            onAskPermission,
          },
        ),
      );
      renderer.flush();
      attachedTask = result.task;
      for (const w of result.warnings) {
        process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
      }
      process.stdout.write(
        `${fmt.dim(`[task_worker ${activeWorkSession.code}/${attachedTask.key ?? attachedTask.id.slice(0, 8)}]`)}\n\n`,
      );
      return;
    }

    if (activeWorkSession) {
      const isQuickTarget = activeWorkSession.policy.preset === 'quick';
      const explicitSessionEffort = sessionReasoningEffortOverrides.get(activeWorkSession.id);
      const handle = app.workSessionRunner.dispatchTurn({
        sessionRef: activeWorkSession.id,
        domainSlug: domain.slug,
        input: promptText,
        displayInput: promptText,
        cwd: activeWorkSession.cwd,
        originSessionId: mainSession.id,
        ...(!isQuickTarget && bindingOverride ? { overrideBinding: bindingOverride } : {}),
        permissionMode,
        ...(explicitSessionEffort
          ? { reasoningEffort: explicitSessionEffort, explicitReasoningEffort: true }
          : !isQuickTarget
            ? { reasoningEffort }
            : {}),
        outputMode,
        injectWorkspaceContext,
        processControl: buildReplProcessControl(),
        onAskPermission: () => onAskPermission,
      });
      const finished = await waitWorkSessionHandleWithStream(handle);
      activeWorkSession = finished.session;
      process.stdout.write(
        `${fmt.dim(`[${activeWorkSession.code} -> ${activeWorkSession.status}]`)}\n\n`,
      );
      return;
    }

    // Default Main input dispatches directly to a WorkSession (zero routing latency); use `$orc <prompt>` for direct Main chat.
    const handle = app.workSessionRunner.dispatchTurn({
      domainSlug: domain.slug,
      autoTitle: true,
      goal: promptText,
      input: promptText,
      displayInput: promptText,
      style: defaultSessionStyle,
      originSessionId: mainSession.id,
      cwd: options.cwd ?? mainSession.cwd,
      permissionMode,
      reasoningEffort,
      outputMode,
      injectWorkspaceContext,
      processControl: buildReplProcessControl(),
      ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
      onAskPermission: () => onAskPermission,
    });
    process.stdout.write(
      `${fmt.green(`Dispatched WorkSession ${handle.session.code}`)}: ${handle.session.title}\n`,
    );
    const finished = await waitWorkSessionHandleWithStream(handle);
    process.stdout.write(
      `${fmt.dim(`[${finished.session.code} -> ${finished.session.status} | ${finished.durationMs}ms]`)}\n\n`,
    );
  };

  const onSignal = () => {
    rl.close();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
  const disposeProcessErrorHooks = installProcessErrorHooks(app.issueLog);

  herdr.start({
    sessionId: currentSessionId(),
    domainSlug: domain.slug,
    plain: true,
    resumed: Boolean(options.sessionId || options.workSessionRef),
  });

  const buildReplWorkSessionMcpBridgeLazy = async (ws: WorkSession) => {
    if (replClosed || app.isClosed()) return undefined;
    const active = await ensureReplIpcServer().catch(() => undefined);
    if (replClosed || app.isClosed() || !active?.url || !active?.configPath) return undefined;
    const scope = {
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
    };
    return {
      mcpServers: [active.buildMcpServerConfig(resolveOrcBinPath(), scope)],
      extraEnvOverrides: active.buildEnvOverrides(scope),
    };
  };

  const buildReplTaskMcpBridgeLazy = async (ws: WorkSession, task: SessionTask) => {
    if (replClosed || app.isClosed()) return undefined;
    const active = await ensureReplIpcServer().catch(() => undefined);
    if (replClosed || app.isClosed() || !active?.url || !active?.configPath) return undefined;
    const scope = {
      ...(task.workerSessionId ? { sessionId: task.workerSessionId } : {}),
      workSessionId: ws.id,
      sessionCode: ws.code,
      taskKey: task.key ?? task.id,
    };
    return {
      mcpServers: [active.buildMcpServerConfig(resolveOrcBinPath(), scope)],
      extraEnvOverrides: active.buildEnvOverrides(scope),
    };
  };

  app.workSessionRunner.setDefaultRuntimeProviders({
    buildMcpBridge: buildReplWorkSessionMcpBridgeLazy,
    onAskPermission: () => onAskPermission,
  });
  app.sessionTasks.setDefaultTaskMcpBridgeProvider(buildReplTaskMcpBridgeLazy);
  app.sessionTasks.setDefaultWorkSessionMcpBridgeProvider(buildReplWorkSessionMcpBridgeLazy);

  try {
    while (true) {
      syncHerdrSession();
      const ctxLabel =
        attachedTask && activeWorkSession
          ? `${fmt.cyan(domain.slug)}:${fmt.magenta(`${activeWorkSession.code}/${attachedTask.key ?? attachedTask.id.slice(0, 8)}`)}`
          : activeWorkSession
            ? `${fmt.cyan(domain.slug)}:${fmt.yellow(activeWorkSession.code)}`
            : `${fmt.cyan(domain.slug)}${fmt.dim(':main')}`;
      const promptLabel = `${ctxLabel}${fmt.bold('>')} `;

      let line: string;
      try {
        line = await rl.question(promptLabel);
      } catch {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const dollar = parseDollarCommand(trimmed);
        if (dollar) {
          let { name: cmdName, rest } = dollar;

          const tuiHint = getTuiOnlyCommandHint(cmdName);
          if (tuiHint) {
            process.stdout.write(`${fmt.yellow(`'$${cmdName}' is TUI-only.`)} ${tuiHint}\n\n`);
            continue;
          }

          if (cmdName.startsWith('tpl:')) {
            const tplName = cmdName.slice(4);
            const expanded = await app.workspace.expandPromptTemplate(currentCwd(), tplName, rest);
            process.stdout.write(`${fmt.dim(`Expanded prompt template '${expanded.template.name}'`)}\n`);
            await runChatTurn(expanded.prompt);
            continue;
          }

          if (isWorkSessionLaunchPresetCommand(cmdName)) {
            const preset: WorkSessionPreset = cmdName;
            const spec = getWorkSessionLaunchPreset(preset);
            const parsed = parsePresetLaunchArgs(rest);
            if (!parsed) {
              process.stdout.write(`${fmt.yellow(spec.usage)}\n${fmt.dim(spec.description)}\n\n`);
              continue;
            }
            const explicitPresetTitle = hasExplicitPresetLaunchTitle(rest);
            await ensureReplIpcServer().catch(() => undefined);
            const isQuickTarget = preset === 'quick';
            const handle = app.workSessionRunner.dispatchTurn({
              domainSlug: domain.slug,
              preset,
              style: defaultSessionStyle,
              ...(explicitPresetTitle
                ? { title: parsed.title, autoTitle: false }
                : { autoTitle: true }),
              goal: parsed.goal,
              input: parsed.prompt,
              displayInput: parsed.prompt,
              originSessionId: mainSession.id,
              ...(options.cwd ? { cwd: options.cwd } : { cwd: mainSession.cwd }),
              ...(parsed.useWorktree !== undefined ? { useWorktree: parsed.useWorktree } : {}),
              permissionMode,
              ...(!isQuickTarget ? { reasoningEffort } : {}),
              outputMode,
              injectWorkspaceContext,
              processControl: buildReplProcessControl(),
              ...(!isQuickTarget && bindingOverride ? { overrideBinding: bindingOverride } : {}),
              onAskPermission: () => onAskPermission,
            });
            activeWorkSession = handle.session;
            attachedTask = undefined;
            const badge =
              formatWorkSessionPresetBadge(handle.session.policy, handle.session.status) ?? preset;
            process.stdout.write(
              `${fmt.green(`Launched $${preset} session ${handle.session.code}`)} [${badge} · ${handle.session.policy.style} · ${formatWorkSessionPolicyCompact(handle.session.policy)}]: ${handle.session.title}\n`,
            );
            const finished = await waitWorkSessionHandleWithStream(handle);
            activeWorkSession = finished.session;
            process.stdout.write(
              `${fmt.dim(`Session ${activeWorkSession.code} -> ${activeWorkSession.status}`)}\n\n`,
            );
            continue;
          }

          if (isSessionContextShorthandCommand(cmdName)) {
            if (!activeWorkSession) {
              process.stdout.write(
                `${fmt.yellow(`'$${cmdName}' requires an active work session context. Use '$session use <code|query>' or '$session ${cmdName}'.`)}\n\n`,
              );
              continue;
            }
            if (cmdName === 'archive') {
              if (!(await confirmArchiveSessionInRepl(rl, app, activeWorkSession))) {
                continue;
              }
              const archived = app.workSessionRunner.archiveSession(
                activeWorkSession.id,
                rest ? { reason: rest } : undefined,
              );
              if (activeWorkSession.id === archived.id) {
                activeWorkSession = undefined;
                attachedTask = undefined;
              }
              process.stdout.write(
                `${fmt.green(`Archived session ${archived.code}`)}: ${archived.title}\n\n`,
              );
              continue;
            }
            if (cmdName === 'pause') {
              const res = app.workSessionRunner.pauseOrCancelSession(
                activeWorkSession.id,
                'pause',
                rest || undefined,
              );
              activeWorkSession = res.session;
              const chk = app.checkpoints.getLatest(res.session.id);
              process.stdout.write(
                `${fmt.green(`Paused session ${res.session.code}`)}${chk ? ` (checkpoint v${chk.version} saved)` : ''}\n\n`,
              );
              continue;
            }
            if (cmdName === 'resume') {
              const parsed = parseSessionContextResumeArgs(rest);
              attachedTask = undefined;
              await ensureReplIpcServer().catch(() => undefined);
              const isQuickTarget = activeWorkSession.policy.preset === 'quick';
              const explicitSessionEffort = sessionReasoningEffortOverrides.get(
                activeWorkSession.id,
              );
              const resumed = app.workSessionRunner.dispatchResume({
                sessionRef: activeWorkSession.id,
                ...(parsed.prompt ? { userNote: parsed.prompt } : {}),
                originSessionId: mainSession.id,
                permissionMode,
                ...(explicitSessionEffort
                  ? { reasoningEffort: explicitSessionEffort, explicitReasoningEffort: true }
                  : !isQuickTarget
                    ? { reasoningEffort }
                    : {}),
                outputMode,
                processControl: buildReplProcessControl(),
                ...(!isQuickTarget && bindingOverride ? { overrideBinding: bindingOverride } : {}),
                onAskPermission: () => onAskPermission,
              });
              const finished = await waitWorkSessionHandleWithStream(resumed.handle);
              activeWorkSession = finished.session;
              process.stdout.write(
                `${fmt.bold(`Resumed ${activeWorkSession.code} -> ${activeWorkSession.status}`)}\n\n`,
              );
              continue;
            }
            if (cmdName === 'complete') {
              const summary = stripOptionalLeadingSeparator(rest);
              const completed = app.handoffs.completeSessionFromMain(activeWorkSession.id, {
                ...(summary ? { verificationSummary: summary } : {}),
                actor: 'user',
              });
              activeWorkSession = completed;
              process.stdout.write(`${fmt.green(`Completed session ${completed.code}`)}\n\n`);
              continue;
            }
            if (cmdName === 'cancel') {
              const cancelled = app.workSessionRunner.cancelSession(
                activeWorkSession.id,
                rest || undefined,
              );
              activeWorkSession = cancelled;
              process.stdout.write(
                `${fmt.green(`Cancelled session ${cancelled.code}`)}: ${cancelled.title}\n\n`,
              );
              continue;
            }
            if (cmdName === 'rename') {
              if (!rest) {
                process.stdout.write(`${fmt.yellow('Usage: $rename <new title>')}\n\n`);
                continue;
              }
              const renamed = app.workSessions.renameWorkSession(activeWorkSession.id, rest);
              activeWorkSession = renamed;
              process.stdout.write(`${fmt.green(`Renamed ${renamed.code}`)} -> ${renamed.title}\n\n`);
              continue;
            }
            if (cmdName === 'show') {
              const ov = app.sessionTasks.getOverview(activeWorkSession.id);
              activeWorkSession = ov.session;
              const allowedNext = app.workSessions.getAllowedNextStatuses(ov.session.id);
              const tokenSummary = ov.tokenUsage;
              const tokenBreakdown =
                tokenSummary.tasks.totalTokens > 0 || tokenSummary.delegations.totalTokens > 0
                  ? formatWorkSessionUsageBreakdown(tokenSummary)
                  : '';
              process.stdout.write(
                `${fmt.bold(`${ov.session.code}: ${ov.session.title}`)}  style=${fmt.cyan(ov.session.policy.style)}  status=${fmt.yellow(ov.session.status)}  policy=${formatWorkSessionPolicyCompact(ov.session.policy)}${ov.session.autoCreated ? ' [auto]' : ''}  cwd=${ov.session.cwd}\n` +
                  (tokenSummary.total.totalTokens > 0
                    ? `Tokens: ${formatTokenUsageDetailed(tokenSummary.total)}\n`
                    : '') +
                  (tokenBreakdown ? `Breakdown: ${tokenBreakdown}\n` : '') +
                  `allowed-next: ${allowedNext.join(', ') || '(none)'}\n` +
                  `${fmt.dim(ov.session.goal)}\n\n`,
              );
              if (ov.activePlan) {
                process.stdout.write(
                  `${fmt.bold(`Plan v${ov.activePlan.version} (${ov.activePlan.status}):`)}\n${ov.activePlan.markdown}\n\n`,
                );
              }
              process.stdout.write(
                `${renderSessionTaskTable(ov.tasks, tokenSummary.byTaskId)}\n\n`,
              );
              continue;
            }
            if (cmdName === 'policy') {
              if (!rest) {
                process.stdout.write(
                  `${fmt.yellow('Usage: $policy <sage|orchestrator|preset=...|plan=...|verify=...> [reason]')}\n\n`,
                );
                continue;
              }
              const { patch, reason } = parseWorkSessionPolicyArguments(rest);
              activeWorkSession = app.workSessions.updateWorkSessionPolicy(
                activeWorkSession.id,
                patch,
                {
                  ...(reason ? { reason } : {}),
                  actor: 'user',
                },
              );
              process.stdout.write(
                `${fmt.green(`Updated ${activeWorkSession.code}`)}: style=${activeWorkSession.policy.style} policy=${formatWorkSessionPolicyCompact(activeWorkSession.policy)}\n\n`,
              );
              continue;
            }
            if (cmdName === 'status') {
              if (!rest) {
                process.stdout.write(`${fmt.yellow('Usage: $status <nextStatus> [reason]')}\n\n`);
                continue;
              }
              const sp = rest.indexOf(' ');
              const targetRaw = sp >= 0 ? rest.slice(0, sp) : rest;
              const reason = sp >= 0 ? rest.slice(sp + 1).trim() : undefined;
              const res = app.workSessions.transitionWorkSession(
                activeWorkSession.id,
                parseWorkSessionStatusStrict(targetRaw),
                {
                  ...(reason ? { reason } : {}),
                  actor: 'user',
                },
              );
              activeWorkSession = res.session;
              process.stdout.write(
                `${fmt.green(`Session ${activeWorkSession.code} -> ${activeWorkSession.status}`)}\n\n`,
              );
              continue;
            }
            if (cmdName === 'ack') {
              const targets = app.handoffs.resolveHandoffsForAction(domain.slug, [
                activeWorkSession.code,
              ]);
              if (targets.length === 0) {
                process.stdout.write(
                  `${fmt.dim(`(No pending handoff for ${activeWorkSession.code})`)}\n\n`,
                );
              } else {
                app.handoffs.markDismissed(
                  targets.map((h) => h.id),
                  domain.slug,
                );
                process.stdout.write(
                  `${fmt.green(`Marked handoff read:`)} ${activeWorkSession.code}\n\n`,
                );
              }
              continue;
            }
          }

          if (cmdName === 'setting' || cmdName === 'settings') {
            const resolved = resolveSettingCommand(rest);
            if (resolved.kind === 'hub') {
              const curPrefs = app.getEffectiveUiPreferences(domain);
              const localeInfo = app.getLocaleInfo(options.language, domain);
              const wtEnabled = app.worktrees.isAutoWorktreeEnabled(domain);
              const decisionStatus = app.decisions.getEffectiveStatus(domain.slug);
              const mainAgentLabel = resolveReplMainBindingInfo().label;
              process.stdout.write(
                `${[
                  fmt.bold(`Settings Overview ($setting) [scope: domain:${domain.slug}]`),
                  `  output:     ${outputMode}`,
                  `  lang:       ${localeInfo.locale} (${localeInfo.preference})`,
                  `  permission: ${permissionMode} (dangerGuard=${curPrefs.dangerGuard ? 'on' : 'off'})`,
                  `  delivery:   ${curPrefs.deliveryMode}`,
                  `  context:    ${injectWorkspaceContext ? 'on' : 'off'}`,
                  `  main:       think=${curPrefs.mainReasoningEffort}, style=${curPrefs.defaultSessionStyle}, agent=${mainAgentLabel}`,
                  `  worktree:   ${wtEnabled ? 'on' : 'off'}`,
                  `  decision:   ${decisionStatus.config.enabled ? 'on' : 'off'} (mode=${decisionStatus.config.mode})`,
                  '',
                  formatSettingUsage(),
                ].join('\n')}\n\n`,
              );
              continue;
            }
            if (resolved.kind === 'help') {
              process.stdout.write(
                `${fmt.bold('Settings ($setting)')}\n${formatSettingUsage()}\n\n`,
              );
              continue;
            }
            if (resolved.kind === 'about') {
              const aboutText = await formatOrcAboutText(app.getLocaleInfo(options.language).locale);
              process.stdout.write(`${aboutText}\n\n`);
              continue;
            }
            if (resolved.kind === 'snapshot') {
              const summary = await formatOrcConfigSummary(app, currentCwd(), resolved.section);
              process.stdout.write(`${summary}\n\n`);
              continue;
            }
            if (resolved.kind === 'unknown' || resolved.kind === 'invalid') {
              process.stdout.write(`${fmt.yellow(resolved.message)}\n\n`);
              continue;
            }
            cmdName = resolved.targetCommand;
            rest = resolved.targetRest;
          }

          switch (cmdName) {
            case 'exit':
            case 'quit':
              return;

            case 'help':
              printHelp();
              continue;

            case 'audit': {
              const res = executeAuditDollarCommand(app, rest);
              if (res.mutated) {
                syncReplPrefsFromApp();
              }
              const header = res.ok ? fmt.green(res.title) : fmt.yellow(res.title);
              process.stdout.write(`${header}${res.body ? `\n${res.body}` : ''}\n\n`);
              continue;
            }

            case 'delivery': {
              const res = applyDeliverySettingCommand(app, rest, domain);
              if (res.kind === 'show') {
                process.stdout.write(
                  `${fmt.bold('Delivery Mode')}: ${fmt.cyan(res.deliveryMode)} ${fmt.dim(res.scopeTag)}\n` +
                    `${fmt.dim('Usage: $setting delivery <confirm_all|auto_local_confirm_remote> [--global | --domain <slug>]')}\n\n`,
                );
                continue;
              }
              if (res.kind === 'invalid') {
                process.stdout.write(
                  `${fmt.yellow(`Invalid delivery mode '${res.raw}'. Expected: confirm_all | auto_local_confirm_remote`)}\n\n`,
                );
                continue;
              }
              process.stdout.write(
                `${fmt.green(`Delivery mode -> ${res.deliveryMode}`)} ${fmt.dim(res.scopeTag)}\n\n`,
              );
              continue;
            }

            case 'main': {
              const res = applyMainSettingCommand(app, rest, {
                allowStatusAlias: true,
                strictStyleParse: true,
                activeDomain: domain,
              });
              if (res.kind === 'empty') {
                activeWorkSession = undefined;
                attachedTask = undefined;
                process.stdout.write(
                  `${fmt.green(`Returned to Main (${mainSession.id})`)} [style=${defaultSessionStyle}, think=${mainReasoningEffort}]\n\n`,
                );
                continue;
              }
              if (res.kind === 'show') {
                const curPrefs = res.prefs;
                const mainInfo = resolveReplMainBindingInfo();
                process.stdout.write(
                  `${fmt.bold('Main Session')} id=${mainSession.id} domain=${domain.slug} cwd=${mainSession.cwd} ${fmt.dim(res.scopeTag)}\n` +
                    `  workspace: readonly (auto-offloads writes & long work to WorkSession)\n` +
                    `  think: ${curPrefs.mainReasoningEffort}\n` +
                    `  default session style: ${curPrefs.defaultSessionStyle}\n` +
                    `  agent: ${mainInfo.label}\n` +
                    `  budgets: maxReadonlySteps=${curPrefs.mainOffloadMaxReadonlySteps}, maxElapsedMs=${curPrefs.mainOffloadMaxElapsedMs}\n\n`,
                );
                continue;
              }
              if (res.kind === 'think') {
                if (res.scope.kind === 'global' || res.scope.domain.id === domain.id) {
                  mainReasoningEffort = res.effort;
                  domain = app.domains.getById(domain.id) ?? domain;
                }
                process.stdout.write(
                  `${fmt.green(`Main reasoning effort -> ${res.effort}`)} ${fmt.dim(res.scopeTag)}\n\n`,
                );
                continue;
              }
              if (res.kind === 'style') {
                const updated = app.updateScopedPreferences(
                  { defaultSessionStyle: res.style },
                  res.scopeOpts,
                );
                if (updated.scope.kind === 'global' || updated.scope.domain.id === domain.id) {
                  defaultSessionStyle = res.style;
                  domain = app.domains.getById(domain.id) ?? domain;
                }
                process.stdout.write(
                  `${fmt.green(`Default WorkSession style -> ${res.style}`)} ${fmt.dim(formatMutationScopeTag(updated.scope))}\n\n`,
                );
                continue;
              }
              if (res.kind === 'agent_inherit') {
                if (res.scope.kind === 'domain' && res.scope.domain.id === domain.id) {
                  domain = res.scope.domain;
                }
                process.stdout.write(
                  `${fmt.green('Main agent -> inherited domain default')} ${fmt.dim(res.scopeTag)}\n\n`,
                );
                continue;
              }
              if (res.kind === 'agent_binding') {
                if (res.scope.kind === 'domain' && res.scope.domain.id === domain.id) {
                  domain = res.scope.domain;
                }
                process.stdout.write(
                  `${fmt.green(`Main agent -> ${res.bindingLabel}`)} ${fmt.dim(res.scopeTag)}\n\n`,
                );
                continue;
              }
              const usageMsg =
                res.usage === 'think'
                  ? 'Usage: $main think <off|minimal|low|medium|high|xhigh|max|inherit> [--global | --domain <slug>]'
                  : res.usage === 'style'
                    ? 'Usage: $main style <sage|orchestrator> [--global | --domain <slug>]'
                    : res.usage === 'agent'
                      ? 'Usage: $main agent <preset|harness:id[@model]|inherit> [--global | --domain <slug>]'
                      : 'Usage: $main [show | think <off|minimal|low|medium|high|xhigh|max|inherit> | style <sage|orchestrator> | agent <spec|inherit>] [--global | --domain <slug>]';
              process.stdout.write(`${fmt.yellow(usageMsg)}\n\n`);
              continue;
            }

            case 'decision': {
              const res = await executeScopedDecisionSlashCommand(app, rest, {
                domain,
                cwd: activeWorkSession?.cwd ?? mainSession.cwd,
              });
              if (res.scope.kind === 'domain' && res.scope.domain.id === domain.id) {
                domain = app.domains.getById(domain.id) ?? domain;
              }
              const header = res.ok ? fmt.green(res.title) : fmt.yellow(res.title);
              process.stdout.write(`${header}${res.body ? `\n${res.body}` : ''}\n\n`);
              continue;
            }

            case 'domain': {
              const parts = rest ? rest.split(/\s+/u) : [];
              const sub = (parts[0] ?? 'list').toLowerCase();
              if (sub === 'list') {
                const list = app.domains.list();
                process.stdout.write(
                  `${renderTable(
                    [
                      t('cli.col.active'),
                      t('cli.col.slug'),
                      t('cli.col.name'),
                      t('cli.col.defaultAgent'),
                      t('cli.col.policy'),
                      t('cli.col.defaultCwd'),
                    ],
                    list.map((d) => [
                      d.isActive ? '*' : '',
                      d.slug,
                      d.name,
                      formatBinding(d.defaultBinding),
                      formatDomainPolicySummary(d.policy),
                      d.defaultCwd ?? '-',
                    ]),
                  )}\n\n`,
                );
              } else if (sub === 'show') {
                const target = app.domains.resolve(parts[1] || domain.slug);
                const linkedCounts = app.domains.getLinkedCounts(target.slug);
                const effectivePolicy = app.domains.resolveEffectivePolicy(target);
                process.stdout.write(
                  `${formatDomainDetailLines(target, effectivePolicy, linkedCounts).join('\n')}\n\n`,
                );
              } else if (sub === 'use' && parts[1]) {
                domain = app.domains.use(parts[1]);
                activeWorkSession = undefined;
                attachedTask = undefined;
                mainSession = app.chat.getOrCreateMainSession(domain, options.cwd);
                clearIncompatiblePresetForReplDomain(domain);
                applyEffectiveDomainPolicyToRepl(domain);
                process.stdout.write(
                  `${fmt.green(`Switched to domain '${domain.slug}'`)} (Main ${mainSession.id})\n\n`,
                );
              } else if (sub === 'new' && parts[1]) {
                const slug = parts[1];
                const name = parts.slice(2).join(' ') || slug;
                const created = app.domains.create({ slug, name });
                process.stdout.write(
                  `${fmt.green(`Created domain '${created.slug}'`)} (${created.name})\n\n`,
                );
              } else if (sub === 'rename' || sub === 'mv') {
                const parsed = parseDomainRenameSlashArgs(parts.slice(1));
                if (!parsed.oldSlug || !parsed.newSlug) {
                  process.stdout.write(`${fmt.yellow(t('cli.domain.usage'))}\n\n`);
                } else {
                  const res = app.domains.rename(parsed.oldSlug, parsed.newSlug, {
                    ...(parsed.name ? { name: parsed.name } : {}),
                  });
                  if (res.domain.id === domain.id) {
                    domain = res.domain;
                    applyEffectiveDomainPolicyToRepl(domain);
                  }
                  process.stdout.write(
                    `${fmt.green(
                      t('cli.domain.renamed', {
                        oldSlug: res.oldSlug,
                        newSlug: res.newSlug,
                        name: res.domain.name,
                      }),
                    )}\n\n`,
                  );
                }
              } else if (sub === 'config' || sub === 'policy') {
                const subArgs = rest.slice(parts[0]!.length).trim();
                const res = executeDomainConfigSlashCommand(app, subArgs, domain.slug);
                if (res.kind === 'updated' && res.domain && res.domain.slug === domain.slug) {
                  domain = res.domain;
                  applyEffectiveDomainPolicyToRepl(domain);
                }
                const header =
                  res.kind === 'updated' ? fmt.green(res.title) : fmt.cyan(res.title);
                process.stdout.write(`${header}\n${res.body}\n\n`);
              } else if (sub === 'delete' || sub === 'rm' || sub === 'remove') {
                const parsed = parseDomainDeleteSlashArgs(parts.slice(1));
                if (!parsed.slug) {
                  process.stdout.write(`${fmt.yellow(t('cli.domain.usage'))}\n\n`);
                } else {
                  const res = app.domains.delete(parsed.slug, {
                    ...(parsed.reassignTo ? { reassignTo: parsed.reassignTo } : {}),
                    ...(parsed.force ? { force: true } : {}),
                  });
                  const msg = res.reassignedToSlug
                    ? t('cli.domain.deletedReassigned', {
                        slug: res.deletedSlug,
                        workSessions: res.reassignedWorkSessions,
                        sessions: res.reassignedSessions,
                        target: res.reassignedToSlug,
                      })
                    : t('cli.domain.deleted', { slug: res.deletedSlug });
                  process.stdout.write(`${fmt.green(msg)}\n\n`);
                }
              } else {
                process.stdout.write(`${fmt.yellow(t('cli.domain.usage'))}\n\n`);
              }
              continue;
            }

            case 'switch': {
              const extracted = extractMutationScopeFlags(rest);
              const resolvedScope = resolveInteractiveMutationScope(app, extracted.scopeOpts, domain);
              const target = extracted.rest.toLowerCase();
              let nextStyle: SessionStyle;
              if (!target) {
                nextStyle = defaultSessionStyle === 'sage' ? 'orchestrator' : 'sage';
              } else if (target === 'sage') {
                nextStyle = 'sage';
              } else if (target === 'orchestrator' || target === 'orch') {
                nextStyle = 'orchestrator';
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $switch [sage | orchestrator] [--global | --domain <slug>]')}\n\n`,
                );
                continue;
              }
              const updated = app.updateScopedPreferences(
                { defaultSessionStyle: nextStyle },
                resolvedScope.scopeOpts,
              );
              if (updated.scope.kind === 'global' || updated.scope.domain.id === domain.id) {
                defaultSessionStyle = nextStyle;
                domain = app.domains.getById(domain.id) ?? domain;
              }
              process.stdout.write(
                `${fmt.green(`Default WorkSession style -> ${nextStyle}`)} ${fmt.dim(formatMutationScopeTag(updated.scope))}\n\n`,
              );
              continue;
            }

            case 'new': {
              const title = rest || undefined;
              activeWorkSession = undefined;
              attachedTask = undefined;
              mainSession = app.chat.createMainSession({
                domainSlug: domain.slug,
                ...(title ? { title } : {}),
                ...(bindingOverride ? { binding: bindingOverride } : {}),
                ...(options.cwd ? { cwd: options.cwd } : {}),
              });
              process.stdout.write(
                `${fmt.green(`Started new Main session ${mainSession.id}`)}\n\n`,
              );
              continue;
            }

            case 'sessions':
            case 'use':
            case 'session': {
              const firstSpace = rest.indexOf(' ');
              const sub =
                cmdName === 'sessions'
                  ? 'list'
                  : cmdName === 'use'
                    ? 'use'
                    : (firstSpace >= 0 ? rest.slice(0, firstSpace) : rest).toLowerCase();
              const subRest =
                cmdName === 'use'
                  ? rest
                  : cmdName === 'sessions'
                    ? ''
                    : firstSpace >= 0
                      ? rest.slice(firstSpace + 1).trim()
                      : '';

              if (!sub || sub === 'list' || sub === 'ls') {
                const listFlags = subRest.toLowerCase();
                const archivedFilter: SessionArchiveFilter = listFlags.includes('--archived')
                  ? 'only'
                  : listFlags.includes('--all') || listFlags.includes('--include-archived')
                    ? 'all'
                    : 'exclude';
                const sessions = app.workSessions.listWorkSessions(domain.slug, false, {
                  archived: archivedFilter,
                });
                const usageMap = app.workSessions.getWorkSessionsTokenUsageMap(
                  sessions.map((s) => s.id),
                );
                process.stdout.write(
                  sessions.length > 0
                    ? `${renderTable(
                        ['Code', 'Style', 'Status', 'Archived', 'Policy', 'Plan', t('cli.col.tokens'), 'Title'],
                        sessions.map((s) => {
                          const tok = usageMap.get(s.id) ?? EMPTY_TOKEN_USAGE_STATS;
                          const tokCell =
                            tok.totalTokens > 0
                              ? formatTokenUsageCompact(tok, { ultraCompact: true })
                              : '-';
                          return [
                            activeWorkSession?.id === s.id ? `* ${s.code}` : s.code,
                            s.policy.style,
                            s.status,
                            s.archivedAt ? s.archivedAt.slice(0, 16).replace('T', ' ') : '-',
                            formatWorkSessionPolicyCompact(s.policy),
                            s.activePlanVersion ? `v${s.activePlanVersion}` : '-',
                            tokCell,
                            s.title.slice(0, 44),
                          ];
                        }),
                      )}\n\n`
                    : `${fmt.dim(archivedFilter === 'only' ? '(No archived work sessions in this domain)' : '(No work sessions in this domain — type a prompt directly or use $ship/$fix/$session new)')}\n\n`,
                );
              } else if (sub === 'archive') {
                let target: WorkSession | undefined;
                let reason: string | undefined;
                if (!subRest) {
                  target = activeWorkSession;
                } else {
                  const sp = subRest.indexOf(' ');
                  const firstTok = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const tail = sp >= 0 ? subRest.slice(sp + 1).trim() : undefined;
                  const exact = app.store.getWorkSessionByRef(firstTok);
                  if (exact) {
                    target = exact;
                    reason = tail || undefined;
                  } else {
                    target = app.workSessions.resolveWorkSessionOrThrow(subRest, {
                      domainSlug: domain.slug,
                    });
                  }
                }
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active session. Usage: $session archive [code|query] [reason]')}\n\n`,
                  );
                } else if (await confirmArchiveSessionInRepl(rl, app, target)) {
                  const archived = app.workSessionRunner.archiveSession(
                    target.id,
                    reason ? { reason } : undefined,
                  );
                  if (activeWorkSession?.id === archived.id) {
                    activeWorkSession = undefined;
                    attachedTask = undefined;
                  }
                  process.stdout.write(
                    `${fmt.green(`Archived session ${archived.code}`)}: ${archived.title}\n\n`,
                  );
                }
              } else if (sub === 'unarchive') {
                if (!subRest) {
                  process.stdout.write(`${fmt.yellow('Usage: $session unarchive <code|query>')}\n\n`);
                } else {
                  const target = app.workSessions.resolveWorkSessionOrThrow(subRest, {
                    domainSlug: domain.slug,
                    archived: 'only',
                  });
                  const restored = app.workSessionRunner.unarchiveSession(target.id);
                  process.stdout.write(
                    `${fmt.green(`Unarchived session ${restored.code}`)}: ${restored.title}\n\n`,
                  );
                }
              } else if (sub === 'archives' || sub === 'archived') {
                const sessions = app.workSessions.listArchivedWorkSessions(domain.slug);
                process.stdout.write(
                  sessions.length > 0
                    ? `${renderTable(
                        ['Code', 'Style', 'Status', 'Archived', 'Title'],
                        sessions.map((s) => [
                          s.code,
                          s.policy.style,
                          s.status,
                          s.archivedAt ? s.archivedAt.slice(0, 16).replace('T', ' ') : '-',
                          s.title.slice(0, 48),
                        ]),
                      )}\n\n`
                    : `${fmt.dim('(No archived work sessions in this domain)')}\n\n`,
                );
              } else if (sub === 'exit') {
                activeWorkSession = undefined;
                attachedTask = undefined;
                process.stdout.write(`${fmt.green(`Returned to Main (${mainSession.id})`)}\n\n`);
              } else if (sub === 'wrapup') {
                const wrapArg = subRest.trim();
                if (!wrapArg) {
                  if (activeWorkSession) {
                    const record = app.store.getSessionWrapup(activeWorkSession.id);
                    process.stdout.write(
                      record
                        ? `${formatSessionWrapupDetail(activeWorkSession, record)}\n\n`
                        : `${fmt.dim(`(No wrap-up recorded for ${activeWorkSession.code})`)}\n\n`,
                    );
                  } else {
                    const recent = app.store.listDomainSessionWrapups(domain.id, { limit: 15 });
                    process.stdout.write(`${formatDomainWrapupsList(recent)}\n\n`);
                  }
                } else if (wrapArg.toLowerCase() === 'clear') {
                  if (!activeWorkSession) {
                    process.stdout.write(
                      `${fmt.yellow('Usage: $session wrapup <code|query> clear (or select an active session first).')}\n\n`,
                    );
                  } else {
                    const deleted = app.store.deleteSessionWrapup(activeWorkSession.id);
                    process.stdout.write(
                      deleted
                        ? `${fmt.green(`Cleared wrap-up record for ${activeWorkSession.code}`)}\n\n`
                        : `${fmt.dim(`(No wrap-up record to clear for ${activeWorkSession.code})`)}\n\n`,
                    );
                  }
                } else {
                  const clearMatch = /^(.+?)\s+clear$/iu.exec(wrapArg);
                  const query = clearMatch?.[1] ? clearMatch[1].trim() : wrapArg;
                  const target = app.workSessions.resolveWorkSessionOrThrow(query, {
                    domainSlug: domain.slug,
                    archived: 'all',
                  });
                  if (clearMatch) {
                    const deleted = app.store.deleteSessionWrapup(target.id);
                    process.stdout.write(
                      deleted
                        ? `${fmt.green(`Cleared wrap-up record for ${target.code}`)}\n\n`
                        : `${fmt.dim(`(No wrap-up record to clear for ${target.code})`)}\n\n`,
                    );
                  } else {
                    const record = app.store.getSessionWrapup(target.id);
                    process.stdout.write(
                      record
                        ? `${formatSessionWrapupDetail(target, record)}\n\n`
                        : `${fmt.dim(`(No wrap-up recorded for ${target.code})`)}\n\n`,
                    );
                  }
                }
              } else if (sub === 'show') {
                const target = subRest
                  ? app.workSessions.resolveWorkSessionOrThrow(subRest, {
                      domainSlug: domain.slug,
                      archived: 'all',
                    })
                  : activeWorkSession;
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active session selected. Use $session use <code|query>.')}\n\n`,
                  );
                } else {
                  const ov = app.sessionTasks.getOverview(target.id);
                  if (activeWorkSession?.id === ov.session.id) {
                    activeWorkSession = ov.session;
                  }
                  const allowedNext = app.workSessions.getAllowedNextStatuses(ov.session.id);
                  const wtLine = formatSessionWorktreeLine(ov.session.worktree);
                  const tokenSummary = ov.tokenUsage;
                  const tokenBreakdown =
                    tokenSummary.tasks.totalTokens > 0 || tokenSummary.delegations.totalTokens > 0
                      ? formatWorkSessionUsageBreakdown(tokenSummary)
                      : '';
                  process.stdout.write(
                    `${fmt.bold(`${ov.session.code}: ${ov.session.title}`)}  style=${fmt.cyan(ov.session.policy.style)}  status=${fmt.yellow(ov.session.status)}  policy=${formatWorkSessionPolicyCompact(ov.session.policy)}${ov.session.autoCreated ? ' [auto]' : ''}  cwd=${ov.session.cwd}\n` +
                      (wtLine ? `worktree: ${fmt.cyan(wtLine)}\n` : '') +
                      (ov.session.knowledgeRetrieval
                        ? `Knowledge Retrieval: ${formatKnowledgeRetrievalTransitionNote(ov.session.knowledgeRetrieval)}\n`
                        : '') +
                      (tokenSummary.total.totalTokens > 0
                        ? `Tokens: ${formatTokenUsageDetailed(tokenSummary.total)}\n`
                        : '') +
                      (tokenBreakdown ? `Breakdown: ${tokenBreakdown}\n` : '') +
                      `allowed-next: ${allowedNext.join(', ') || '(none)'}\n` +
                      `${fmt.dim(ov.session.goal)}\n\n`,
                  );
                  if (ov.activePlan) {
                    process.stdout.write(
                      `${fmt.bold(`Plan v${ov.activePlan.version} (${ov.activePlan.status}):`)}\n${ov.activePlan.markdown}\n\n`,
                    );
                  }
                  process.stdout.write(
                    `${renderSessionTaskTable(ov.tasks, tokenSummary.byTaskId)}\n\n`,
                  );
                }
              } else if (sub === 'policy') {
                if (!activeWorkSession) {
                  process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                } else if (!subRest) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $session policy <sage|orchestrator|preset=...|plan=...|verify=...> [reason]')}\n\n`,
                  );
                } else {
                  const { patch, reason } = parseWorkSessionPolicyArguments(subRest);
                  activeWorkSession = app.workSessions.updateWorkSessionPolicy(
                    activeWorkSession.id,
                    patch,
                    {
                      ...(reason ? { reason } : {}),
                      actor: 'user',
                    },
                  );
                  process.stdout.write(
                    `${fmt.green(`Updated ${activeWorkSession.code}`)}: style=${activeWorkSession.policy.style} policy=${formatWorkSessionPolicyCompact(activeWorkSession.policy)}\n\n`,
                  );
                }
              } else if (sub === 'status' || sub === 'transition') {
                if (!activeWorkSession) {
                  process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                } else if (!subRest) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $session status <nextStatus> [reason]')}\n\n`,
                  );
                } else {
                  const sp = subRest.indexOf(' ');
                  const targetRaw = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const reason = sp >= 0 ? subRest.slice(sp + 1).trim() : undefined;
                  const res = app.workSessions.transitionWorkSession(
                    activeWorkSession.id,
                    parseWorkSessionStatusStrict(targetRaw),
                    {
                      ...(reason ? { reason } : {}),
                      actor: 'user',
                    },
                  );
                  activeWorkSession = res.session;
                  process.stdout.write(
                    `${fmt.green(`Session ${activeWorkSession.code} -> ${activeWorkSession.status}`)}\n\n`,
                  );
                }
              } else if (sub === 'inbox') {
                const pending = app.handoffs.listPending(domain.slug);
                if (pending.length === 0) {
                  process.stdout.write(`${fmt.dim('(No pending session handoffs)')}\n\n`);
                } else {
                  for (const h of pending) {
                    process.stdout.write(
                      `${fmt.bold(`${h.sessionCode} [${h.currentSessionStatus}] ${h.sessionTitle}`)} ${fmt.dim(`(${h.summarySource})`)}\n${h.summaryMarkdown}\n\n`,
                    );
                  }
                }
              } else if (sub === 'digest') {
                await runDigestCommand(subRest);
              } else if (sub === 'ack') {
                const refs = subRest ? subRest.split(/[\s,]+/u).filter(Boolean) : [];
                const targets = app.handoffs.resolveHandoffsForAction(
                  domain.slug,
                  refs.length === 0 || refs.some((r) => r.toLowerCase() === 'all') ? undefined : refs,
                );
                if (targets.length === 0) {
                  process.stdout.write(`${fmt.dim('(No pending session handoffs to acknowledge)')}\n\n`);
                } else {
                  app.handoffs.markDismissed(
                    targets.map((h) => h.id),
                    domain.slug,
                  );
                  process.stdout.write(
                    `${fmt.green(`Marked ${targets.length} handoff(s) read:`)} ${targets.map((h) => h.sessionCode).join(', ')}\n\n`,
                  );
                }
              } else if (sub === 'reply') {
                const sepIdx = subRest.indexOf('::');
                const sp = subRest.indexOf(' ');
                const targetQuery =
                  sepIdx >= 0
                    ? subRest.slice(0, sepIdx).trim()
                    : sp >= 0
                      ? subRest.slice(0, sp).trim()
                      : '';
                const followUpPrompt =
                  sepIdx >= 0
                    ? subRest.slice(sepIdx + 2).trim()
                    : sp >= 0
                      ? subRest.slice(sp + 1).trim()
                      : '';
                if (!targetQuery || !followUpPrompt) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $session reply <code|query> [::] <follow-up prompt>')}\n\n`,
                  );
                } else {
                  const target = app.workSessions.resolveWorkSessionOrThrow(targetQuery, {
                    domainSlug: domain.slug,
                  });
                  await ensureReplIpcServer().catch(() => undefined);
                  const isQuickTarget = target.policy.preset === 'quick';
                  const handle = app.workSessionRunner.dispatchTurn({
                    sessionRef: target.id,
                    domainSlug: domain.slug,
                    input: followUpPrompt,
                    displayInput: followUpPrompt,
                    originSessionId: mainSession.id,
                    permissionMode,
                    ...(!isQuickTarget ? { reasoningEffort } : {}),
                    outputMode,
                    processControl: buildReplProcessControl(),
                    ...(!isQuickTarget && bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    onAskPermission: () => onAskPermission,
                  });
                  const finished = await waitWorkSessionHandleWithStream(handle);
                  process.stdout.write(
                    `${fmt.green(`Replied to ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
                  );
                }
              } else if (sub === 'complete') {
                let target: WorkSession | undefined = activeWorkSession;
                let summary: string | undefined;
                if (subRest) {
                  const sepIdx = subRest.indexOf('::');
                  const headPart = (sepIdx >= 0 ? subRest.slice(0, sepIdx) : subRest).trim();
                  const sepSummary =
                    sepIdx >= 0 ? subRest.slice(sepIdx + 2).trim() || undefined : undefined;
                  const sp = headPart.indexOf(' ');
                  const firstTok = sp >= 0 ? headPart.slice(0, sp) : headPart;
                  const restAfter = sp >= 0 ? headPart.slice(sp + 1).trim() || undefined : undefined;
                  const exact = app.store.getWorkSessionByRef(firstTok);
                  if (exact) {
                    target = exact;
                    summary = sepSummary ?? restAfter;
                  } else if (sepIdx >= 0 && headPart) {
                    target = app.workSessions.resolveWorkSessionOrThrow(headPart, {
                      domainSlug: domain.slug,
                    });
                    summary = sepSummary;
                  } else if (activeWorkSession) {
                    target = activeWorkSession;
                    summary = subRest;
                  } else {
                    target = app.workSessions.resolveWorkSessionOrThrow(subRest, {
                      domainSlug: domain.slug,
                    });
                  }
                }
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active session. Usage: $session complete [code|query] [:: <summary>]')}\n\n`,
                  );
                } else {
                  const completed = app.handoffs.completeSessionFromMain(target.id, {
                    ...(summary ? { verificationSummary: summary } : {}),
                    actor: 'user',
                  });
                  if (activeWorkSession?.id === completed.id) {
                    activeWorkSession = completed;
                  }
                  process.stdout.write(`${fmt.green(`Completed session ${completed.code}`)}\n\n`);
                }
              } else if (sub === 'pause') {
                let target: WorkSession | undefined;
                let reason: string | undefined;
                if (!subRest) {
                  target = activeWorkSession;
                } else {
                  const sp = subRest.indexOf(' ');
                  const firstTok = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const tail = sp >= 0 ? subRest.slice(sp + 1).trim() : undefined;
                  const exact = app.store.getWorkSessionByRef(firstTok);
                  if (exact) {
                    target = exact;
                    reason = tail || undefined;
                  } else if (activeWorkSession) {
                    target = activeWorkSession;
                    reason = subRest;
                  } else {
                    target = app.workSessions.resolveWorkSessionOrThrow(subRest, {
                      domainSlug: domain.slug,
                    });
                  }
                }
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active session. Usage: $session pause [code|query] [reason]')}\n\n`,
                  );
                } else {
                  const res = app.workSessionRunner.pauseOrCancelSession(target.id, 'pause', reason);
                  if (activeWorkSession?.id === res.session.id) {
                    activeWorkSession = res.session;
                  }
                  const chk = app.checkpoints.getLatest(res.session.id);
                  process.stdout.write(
                    `${fmt.green(`Paused session ${res.session.code}`)}${chk ? ` (checkpoint v${chk.version} saved)` : ''}\n\n`,
                  );
                }
              } else if (sub === 'resume') {
                const sepIdx = subRest.indexOf('::');
                const head = (sepIdx >= 0 ? subRest.slice(0, sepIdx) : subRest).trim();
                const resumePrompt =
                  sepIdx >= 0 ? subRest.slice(sepIdx + 2).trim() || undefined : undefined;
                const target = head
                  ? app.workSessions.resolveWorkSessionOrThrow(head, {
                      domainSlug: domain.slug,
                      archived: 'all',
                    })
                  : activeWorkSession;
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active session. Usage: $session resume [code|query] [:: <note>]')}\n\n`,
                  );
                } else {
                  activeWorkSession = target;
                  attachedTask = undefined;
                  await ensureReplIpcServer().catch(() => undefined);
                  const isQuickTarget = target.policy.preset === 'quick';
                  const resumed = app.workSessionRunner.dispatchResume({
                    sessionRef: target.id,
                    ...(resumePrompt ? { userNote: resumePrompt } : {}),
                    originSessionId: mainSession.id,
                    permissionMode,
                    ...(!isQuickTarget ? { reasoningEffort } : {}),
                    outputMode,
                    processControl: buildReplProcessControl(),
                    ...(!isQuickTarget && bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    onAskPermission: () => onAskPermission,
                  });
                  const finished = await waitWorkSessionHandleWithStream(resumed.handle);
                  activeWorkSession = finished.session;
                  process.stdout.write(
                    `${fmt.bold(`Resumed ${activeWorkSession.code} -> ${activeWorkSession.status}`)}\n\n`,
                  );
                }
              } else if (sub === 'run') {
                const tokens = subRest ? subRest.split(/\s+/u).filter(Boolean) : [];
                let concurrency = 1;
                const queryTokens: string[] = [];
                for (let i = 0; i < tokens.length; i += 1) {
                  const tok = tokens[i]!;
                  if ((tok === '-c' || tok === '--concurrency') && tokens[i + 1]) {
                    const parsed = Number.parseInt(tokens[i + 1]!, 10);
                    if (!Number.isNaN(parsed) && parsed >= 1) concurrency = parsed;
                    i += 1;
                  } else if (
                    queryTokens.length === 0 &&
                    i === tokens.length - 1 &&
                    /^\d+$/u.test(tok) &&
                    activeWorkSession
                  ) {
                    concurrency = Math.max(1, Number.parseInt(tok, 10));
                  } else {
                    queryTokens.push(tok);
                  }
                }
                const targetQuery = queryTokens.join(' ').trim();
                const target = targetQuery
                  ? app.workSessions.resolveWorkSessionOrThrow(targetQuery, {
                      domainSlug: domain.slug,
                    })
                  : activeWorkSession;
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active session. Usage: $session run [code|query] [concurrency]')}\n\n`,
                  );
                } else {
                  activeWorkSession = target;
                  attachedTask = undefined;
                  const renderer = createStreamRenderer({
                    ...(options.showThinking ? { showThinking: true } : {}),
                  });
                  const res = await withWorking((signal) =>
                    app.sessionTasks.runSessionTasks(target.id, {
                      concurrency,
                      permissionMode,
                      reasoningEffort,
                      signal,
                      onAskPermission,
                      onDirectEvent: (_ws, ev) => renderer.onEvent(ev),
                      onTaskStart: (task, agentRef, model) => {
                        process.stdout.write(
                          `\n${fmt.bold(`==> [${task.key ?? task.id.slice(0, 8)}] ${task.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                        );
                      },
                      onTaskEvent: (_task, ev) => renderer.onEvent(ev),
                      onTaskFinish: (task, warnings) => {
                        renderer.flush();
                        for (const w of warnings)
                          process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                        process.stdout.write(
                          `${fmt.green(`✓ [${task.key ?? task.id.slice(0, 8)}] completed`)}\n`,
                        );
                      },
                      onTaskError: (task, err) => {
                        renderer.flush();
                        process.stdout.write(
                          `${fmt.red(`✗ [${task.key ?? task.id.slice(0, 8)}] failed: ${err}`)}\n`,
                        );
                      },
                    }),
                  );
                  renderer.flush();
                  if (!renderer.hasWrittenText() && res.directReply) {
                    process.stdout.write(`${res.directReply.trimEnd()}\n`);
                  }
                  activeWorkSession = res.session;
                  const runTokByTaskId = app.workSessions.getWorkSessionTokenUsage(
                    activeWorkSession.id,
                  ).byTaskId;
                  process.stdout.write(
                    `\n${fmt.bold(`Session ${activeWorkSession.code} finished with status: ${activeWorkSession.status}`)}\n` +
                      (res.tasks.length > 0
                        ? `${renderSessionTaskTable(res.tasks, runTokByTaskId)}\n\n`
                        : '\n'),
                  );
                }
              } else if (sub === 'rm' || sub === 'delete' || sub === 'del') {
                const targetCode = subRest.trim();
                if (!targetCode) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $session rm <exact-code> (archive first; fuzzy queries are not allowed for permanent deletion)')}\n\n`,
                  );
                } else {
                  const exact = app.store.getWorkSessionByRef(targetCode);
                  if (!exact) {
                    process.stdout.write(
                      `${fmt.red(`Exact session code '${targetCode}' not found. Permanent deletion requires an exact code (e.g. S-1 or P-1).`)}\n\n`,
                    );
                  } else {
                    const res = app.workSessionRunner.abortSession(exact.id);
                    if (activeWorkSession?.id === res.session.id) {
                      activeWorkSession = undefined;
                      attachedTask = undefined;
                    }
                    process.stdout.write(
                      `${fmt.green(`Deleted session ${res.session.code}`)}: ${res.session.title}\n\n`,
                    );
                  }
                }
              } else if (sub === 'cancel') {
                let target: WorkSession | undefined;
                let reason: string | undefined;
                if (!subRest) {
                  target = activeWorkSession;
                } else {
                  const sp = subRest.indexOf(' ');
                  const firstTok = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const tail = sp >= 0 ? subRest.slice(sp + 1).trim() : undefined;
                  const exact = app.store.getWorkSessionByRef(firstTok);
                  if (exact) {
                    target = exact;
                    reason = tail || undefined;
                  } else {
                    target = app.workSessions.resolveWorkSessionOrThrow(subRest, {
                      domainSlug: domain.slug,
                    });
                  }
                }
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active session. Usage: $session cancel <code|query> [reason]')}\n\n`,
                  );
                } else {
                  const cancelled = app.workSessionRunner.cancelSession(target.id, reason);
                  if (activeWorkSession?.id === cancelled.id) {
                    activeWorkSession = cancelled;
                  }
                  process.stdout.write(
                    `${fmt.green(`Cancelled session ${cancelled.code}`)}: ${cancelled.title}\n\n`,
                  );
                }
              } else if (sub === 'prune' || sub === 'clean') {
                const flags = subRest.toLowerCase();
                const includeFailed = flags.includes('--all') || flags.includes('--failed');
                const deleted = app.workSessionRunner.pruneClosedSessions({
                  domainSlug: domain.slug,
                  includeFailed,
                });
                if (deleted.length === 0) {
                  process.stdout.write(`${fmt.dim('(No closed work sessions to prune)')}\n\n`);
                } else {
                  const deletedIds = new Set(deleted.map((s) => s.id));
                  if (activeWorkSession && deletedIds.has(activeWorkSession.id)) {
                    activeWorkSession = undefined;
                    attachedTask = undefined;
                  }
                  process.stdout.write(
                    `${fmt.green(`Pruned ${deleted.length} session(s):`)} ${deleted.map((s) => s.code).join(', ')}\n\n`,
                  );
                }
              } else if (sub === 'rename') {
                if (!subRest) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $session rename [code] <new title>')}\n\n`,
                  );
                } else {
                  const sp = subRest.indexOf(' ');
                  const firstTok = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const tail = sp >= 0 ? subRest.slice(sp + 1).trim() : '';
                  const exact = tail ? app.store.getWorkSessionByRef(firstTok) : undefined;
                  const target = exact ?? activeWorkSession;
                  const nextTitle = exact ? tail : subRest;
                  if (!target) {
                    process.stdout.write(
                      `${fmt.yellow('No active session. Usage: $session rename <code> <new title>')}\n\n`,
                    );
                  } else {
                    const renamed = app.workSessions.renameWorkSession(target.id, nextTitle);
                    if (activeWorkSession?.id === renamed.id) activeWorkSession = renamed;
                    process.stdout.write(
                      `${fmt.green(`Renamed ${renamed.code}`)} -> ${renamed.title}\n\n`,
                    );
                  }
                }
              } else if (sub === 'use') {
                if (!subRest) {
                  const sessions = app.workSessions.listWorkSessions(domain.slug);
                  process.stdout.write(
                    sessions.length > 0
                      ? `${renderTable(
                          ['Code', 'Style', 'Status', 'Title'],
                          sessions.map((s) => [
                            activeWorkSession?.id === s.id ? `* ${s.code}` : s.code,
                            s.policy.style,
                            s.status,
                            s.title.slice(0, 48),
                          ]),
                        )}\n${fmt.dim('Usage: $session use <code|fuzzy query>')}\n\n`
                      : `${fmt.dim('(No work sessions in this domain)')}\n\n`,
                  );
                } else if (subRest.toLowerCase() === 'main') {
                  activeWorkSession = undefined;
                  attachedTask = undefined;
                  process.stdout.write(`${fmt.green(`Returned to Main (${mainSession.id})`)}\n\n`);
                } else {
                  const resolved = app.workSessions.resolveWorkSessionQuery(subRest, {
                    domainSlug: domain.slug,
                  });
                  if (resolved.kind === 'exact' || resolved.kind === 'unique') {
                    activeWorkSession = resolved.session;
                    attachedTask = undefined;
                    process.stdout.write(
                      `${fmt.green(`Switched to session ${activeWorkSession.code}`)} [${activeWorkSession.policy.style}] (${activeWorkSession.title} | ${activeWorkSession.status})\n\n`,
                    );
                  } else if (resolved.kind === 'ambiguous') {
                    process.stdout.write(
                      `${fmt.yellow(`Multiple sessions match '${subRest}':`)}\n` +
                        `${renderTable(
                          ['Code', 'Style', 'Status', 'Title'],
                          resolved.matches.slice(0, 8).map((m) => [
                            m.item.code,
                            m.item.policy.style,
                            m.item.status,
                            m.item.title.slice(0, 48),
                          ]),
                        )}\n${fmt.dim('Specify a session code or narrower query.')}\n\n`,
                    );
                  } else {
                    process.stdout.write(
                      `${fmt.yellow(`No work session matching '${subRest}' in domain '${domain.slug}'.`)}\n\n`,
                    );
                  }
                }
              } else if (sub === 'new' && subRest) {
                let body = subRest;
                let style: SessionStyle | undefined;
                let useWorktree: boolean | undefined;
                let baseRef: string | undefined;
                while (body.startsWith('--')) {
                  const styleFlagMatch = /^--style\s+(\S+)\s+/u.exec(body);
                  if (styleFlagMatch?.[1]) {
                    style = parseSessionStyleStrict(styleFlagMatch[1]);
                    body = body.slice(styleFlagMatch[0].length).trim();
                    continue;
                  }
                  const wtFlagMatch = /^(--no-worktree|--worktree)(?:\s+|$)/u.exec(body);
                  if (wtFlagMatch?.[1]) {
                    useWorktree = wtFlagMatch[1] === '--worktree';
                    body = body.slice(wtFlagMatch[0].length).trim();
                    continue;
                  }
                  const baseFlagMatch = /^--base\s+(\S+)\s+/u.exec(body);
                  if (baseFlagMatch?.[1]) {
                    baseRef = baseFlagMatch[1];
                    body = body.slice(baseFlagMatch[0].length).trim();
                    continue;
                  }
                  break;
                }
                const sepIdx = body.indexOf('::');
                const rawTitle = (sepIdx >= 0 ? body.slice(0, sepIdx) : body).trim();
                const explicitTitle =
                  sepIdx >= 0 ? rawTitle.replace(/\s+/gu, ' ').trim().slice(0, 80).trim() : '';
                const goal = (sepIdx >= 0 ? body.slice(sepIdx + 2) : body).trim();
                activeWorkSession = app.workSessions.createWorkSession({
                  domainSlug: domain.slug,
                  ...(explicitTitle
                    ? { title: explicitTitle, autoTitle: false }
                    : { autoTitle: true }),
                  goal,
                  style: style ?? defaultSessionStyle,
                  ...(useWorktree !== undefined ? { useWorktree } : {}),
                  permissionMode,
                  ...(options.cwd ? { cwd: options.cwd } : { cwd: mainSession.cwd }),
                  ...(bindingOverride ? { binding: bindingOverride } : {}),
                });
                if (useWorktree) {
                  const wtRes = await app.worktrees
                    .ensureSessionWorktree(activeWorkSession.id, {
                      useWorktree: true,
                      ...(baseRef ? { baseRef } : {}),
                    })
                    .catch(() => undefined);
                  if (wtRes?.session) {
                    activeWorkSession = wtRes.session;
                  }
                }
                attachedTask = undefined;
                const wtLine = formatSessionWorktreeLine(activeWorkSession.worktree);
                process.stdout.write(
                  `${fmt.green(`Created session ${activeWorkSession.code}`)} [${activeWorkSession.policy.style} · ${formatWorkSessionPolicyCompact(activeWorkSession.policy)}]: ${activeWorkSession.title}\n` +
                    (wtLine ? `  worktree: ${fmt.cyan(wtLine)}\n` : '') +
                    '\n',
                );
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $session [list | show [query] | use <code|query> | exit | new [--style ...] [--worktree] <title> [:: <goal>] | run [query] [c] | pause [query] [reason] | resume [query] [:: <note>] | reply <code|query> <prompt> | complete [code|query] [summary] | ack [code|all] | inbox | digest [code|all] | archive [query] | unarchive <query> | archives | cancel [query] | rm <exact-code> | prune [--all] | rename [code] <title> | policy <...> | status <next>]')}\n\n`,
                );
              }
              continue;
            }

            case 'subtask':
            case 'tasks':
            case 'task': {
              const scope = currentTaskScope();
              const sp = rest.indexOf(' ');
              const sub =
                cmdName === 'tasks'
                  ? 'list'
                  : cmdName === 'subtask'
                    ? 'start'
                    : (sp >= 0 ? rest.slice(0, sp) : rest).toLowerCase();
              const subRest =
                cmdName === 'tasks'
                  ? ''
                  : cmdName === 'subtask'
                    ? rest.trim()
                    : sp >= 0
                      ? rest.slice(sp + 1).trim()
                      : '';

              const runSingleTaskInRepl = async (taskRef: string, bg: boolean): Promise<void> => {
                if (!activeWorkSession) {
                  process.stdout.write(
                    `${fmt.yellow('Select a work session first (non-Main session required).')}\n\n`,
                  );
                  return;
                }
                const target = app.sessionTasks
                  .listTasks(activeWorkSession.id)
                  .find(
                    (t) =>
                      t.id === taskRef || t.key?.toLowerCase() === taskRef.trim().toLowerCase(),
                  );
                if (!target) {
                  process.stdout.write(
                    `${fmt.red(`Task '${taskRef}' not found in ${activeWorkSession.code}`)}\n\n`,
                  );
                  return;
                }
                if (bg) {
                  await ensureReplIpcServer().catch(() => undefined);
                  const handle = app.workSessionRunner.dispatchRunSingleTask({
                    sessionRef: activeWorkSession.id,
                    taskRef: target.id,
                    permissionMode,
                    reasoningEffort,
                    onAskPermission: () => onAskPermission,
                  });
                  process.stdout.write(
                    `${fmt.green(
                      handle.alreadyRunning
                        ? `Subtask [${target.key ?? target.id.slice(0, 8)}] is already running in background.`
                        : `Started subtask [${target.key ?? target.id.slice(0, 8)}] in background: ${target.title}`,
                    )}\n\n`,
                  );
                  return;
                }
                const renderer = createStreamRenderer({
                  ...(options.showThinking ? { showThinking: true } : {}),
                });
                const res = await withWorking((signal) =>
                  app.sessionTasks.runTask(activeWorkSession!.id, target.id, {
                    permissionMode,
                    reasoningEffort,
                    signal,
                    callbacks: {
                      onTaskStart: (task, agentRef, model) => {
                        process.stdout.write(
                          `\n${fmt.bold(`==> [${task.key ?? task.id.slice(0, 8)}] ${task.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                        );
                      },
                      onTaskEvent: (_task, ev) => renderer.onEvent(ev),
                      onTaskFinish: (task, warnings) => {
                        renderer.flush();
                        for (const w of warnings)
                          process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                        process.stdout.write(
                          `${fmt.green(`✓ [${task.key ?? task.id.slice(0, 8)}] completed`)}\n`,
                        );
                      },
                      onTaskError: (task, err) => {
                        renderer.flush();
                        process.stdout.write(
                          `${fmt.red(`✗ [${task.key ?? task.id.slice(0, 8)}] failed: ${err}`)}\n`,
                        );
                      },
                      onAskPermission,
                    },
                  }),
                );
                renderer.flush();
                if (res.task.summary) {
                  process.stdout.write(`${res.task.summary}\n`);
                }
                process.stdout.write('\n');
              };

              if (!sub || sub === 'list' || sub === 'ls') {
                const snap = app.sessionTasks.getTree(scope.scopeType, scope.scopeId);
                if (snap.roots.length === 0) {
                  process.stdout.write(`${fmt.dim(`(No tasks in ${scope.label})`)}\n\n`);
                } else {
                  const wsUsage =
                    scope.scopeType === 'work_session'
                      ? app.workSessions.getWorkSessionTokenUsage(scope.scopeId)
                      : undefined;
                  const byTaskId: Record<string, TokenUsageStats> = { ...(wsUsage?.byTaskId ?? {}) };
                  if (scope.scopeType === 'work_session') {
                    for (const item of snap.flat) {
                      if (!byTaskId[item.id] && item.workerSessionId) {
                        const fallbackTok = app.sessionTasks.getTaskTokenUsage(item.id);
                        if (fallbackTok.totalTokens > 0) byTaskId[item.id] = fallbackTok;
                      }
                    }
                  }
                  process.stdout.write(
                    `${fmt.bold(`Tasks (${scope.label})`)}\n${formatTaskTreeLines(snap.roots, 0, byTaskId).join('\n')}\n\n`,
                  );
                }
              } else if (sub === 'add' || sub === 'new' || sub === 'start') {
                if (!subRest) {
                  process.stdout.write(
                    `${fmt.yellow(`Usage: ${cmdName === 'subtask' ? '$subtask' : `$task ${sub}`} [--run|--bg|--no-run] [--role <r>|--agent <spec>] [--after <keys>] [--parent <key>] <title> [:: <objective>]`)}\n\n`,
                  );
                } else {
                  const defaultRun = sub === 'start';
                  const parsed = parseManualTaskCreateArgs(subRest, { defaultRun });
                  if (!activeWorkSession) {
                    if (defaultRun || hasExecutableTaskCreateOptions(parsed)) {
                      process.stdout.write(
                        `${fmt.yellow('Manual executable subtasks require an active work session (non-Main). Use $session use or $session new first.')}\n\n`,
                      );
                    } else {
                      const created = app.sessionTasks.upsertTask(scope.scopeType, scope.scopeId, {
                        title: parsed.title,
                      });
                      process.stdout.write(
                        `${fmt.green(`Added task ${created.key ?? created.id.slice(0, 8)}`)}: ${created.title}\n\n`,
                      );
                    }
                  } else if (parsed.checklist) {
                    const created = app.sessionTasks.upsertTask(
                      'work_session',
                      activeWorkSession.id,
                      { title: parsed.title },
                    );
                    process.stdout.write(
                      `${fmt.green(`Added checklist item ${created.id.slice(0, 8)}`)}: ${created.title}\n\n`,
                    );
                  } else {
                    const binding = parsed.agentSpec
                      ? app.agents.resolveBindingOrPresetSpec(parsed.agentSpec, { domain }).binding
                      : undefined;
                    const created = app.sessionTasks.addExecutableTask(activeWorkSession.id, {
                      title: parsed.title,
                      objective: parsed.objective ?? parsed.title,
                      ...(parsed.key ? { key: parsed.key } : {}),
                      ...(parsed.parentRef ? { parentId: parsed.parentRef } : {}),
                      ...(parsed.dependsOn.length > 0 ? { dependsOn: parsed.dependsOn } : {}),
                      ...(parsed.roleId ? { roleId: parsed.roleId } : {}),
                      ...(binding ? { binding } : {}),
                      origin: 'dynamic',
                    });
                    const key = created.key ?? created.id.slice(0, 8);
                    process.stdout.write(
                      `${fmt.green(`Created subtask [${key}]`)}: ${created.title}\n`,
                    );
                    if (parsed.run) {
                      await runSingleTaskInRepl(created.id, parsed.bg);
                    } else {
                      process.stdout.write(
                        `${fmt.dim(`Run with: $task run ${key} (or $task run ${key} --bg)`)}\n\n`,
                      );
                    }
                  }
                }
              } else if (sub === 'insert') {
                if (!activeWorkSession || !subRest) {
                  process.stdout.write(
                    `${fmt.yellow('Usage (inside WorkSession): $task insert [--after T1] [--before T2] <title>')}\n\n`,
                  );
                } else {
                  const tokens = subRest.split(/\s+/u);
                  const afterKeys: string[] = [];
                  const beforeKeys: string[] = [];
                  const titleParts: string[] = [];
                  for (let i = 0; i < tokens.length; i += 1) {
                    const tok = tokens[i]!;
                    if (tok === '--after' && tokens[i + 1]) {
                      afterKeys.push(
                        ...tokens[++i]!
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      );
                    } else if (tok === '--before' && tokens[i + 1]) {
                      beforeKeys.push(
                        ...tokens[++i]!
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      );
                    } else {
                      titleParts.push(tok);
                    }
                  }
                  const title = titleParts.join(' ').trim();
                  if (!title) {
                    process.stdout.write(`${fmt.yellow('Missing task title for $task insert.')}\n\n`);
                  } else {
                    const inserted = app.sessionTasks.insertDynamicTask(activeWorkSession.id, {
                      title,
                      ...(afterKeys.length > 0 ? { afterTaskKeys: afterKeys } : {}),
                      ...(beforeKeys.length > 0 ? { beforeTaskKeys: beforeKeys } : {}),
                    });
                    process.stdout.write(
                      `${fmt.green(`Inserted dynamic task [${inserted.task.key}]`)}: ${inserted.task.title}\n\n`,
                    );
                  }
                }
              } else if (sub === 'skip' && subRest) {
                if (!activeWorkSession) {
                  process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                } else {
                  const parts = subRest.split(/\s+/u);
                  const key = parts[0]!;
                  const reason = parts.slice(1).join(' ').trim() || undefined;
                  const skipped = app.sessionTasks.skipTask(activeWorkSession.id, key, reason);
                  process.stdout.write(
                    `${fmt.green(`Skipped task ${skipped.task.key ?? skipped.task.id.slice(0, 8)}`)}\n\n`,
                  );
                }
              } else if (sub === 'wave') {
                if (!activeWorkSession) {
                  process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                } else {
                  const wave = await withWorking((signal) =>
                    app.sessionTasks.runTaskWave(activeWorkSession!.id, {
                      mode: 'next_wave',
                      permissionMode,
                      reasoningEffort,
                      signal,
                    }),
                  );
                  process.stdout.write(
                    `${fmt.green(`Wave finished (${wave.executed.length} run, ${wave.remainingCount} remaining)`)}\n\n`,
                  );
                }
              } else if (sub === 'done' && subRest) {
                if (activeWorkSession) {
                  const doneTask = app.sessionTasks.completeTask(activeWorkSession.id, subRest);
                  process.stdout.write(
                    `${fmt.green(`Completed task ${doneTask.key ?? doneTask.id.slice(0, 8)}`)}: ${doneTask.title}\n\n`,
                  );
                } else {
                  const updated = app.sessionTasks.upsertTask(scope.scopeType, scope.scopeId, {
                    id: subRest,
                    status: 'done',
                  });
                  process.stdout.write(`${fmt.green(`Completed task`)}: ${updated.title}\n\n`);
                }
              } else if (sub === 'rm' || sub === 'delete' || sub === 'del') {
                if (!subRest) {
                  process.stdout.write(`${fmt.yellow('Usage: $task rm <id|key>')}\n\n`);
                } else {
                  const removed = app.sessionTasks.removeTask(
                    scope.scopeType,
                    scope.scopeId,
                    subRest,
                  );
                  process.stdout.write(
                    `${removed ? fmt.green(`Removed task '${subRest}'`) : fmt.yellow(`Task '${subRest}' not found`)}\n\n`,
                  );
                }
              } else if (sub === 'assign') {
                if (!activeWorkSession) {
                  process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                } else {
                  const parts = subRest.split(/\s+/u).filter(Boolean);
                  const key = parts[0];
                  const spec = parts[1];
                  if (!key || !spec) {
                    process.stdout.write(
                      `${fmt.yellow('Usage: $task assign <key> <kind:id[@model]|role:<id>|inherit>')}\n\n`,
                    );
                  } else {
                    const parsedRole = parseRoleAssignReference(spec);
                    if (parsedRole) {
                      const updated = app.sessionTasks.assignTaskRole(
                        activeWorkSession.id,
                        key,
                        parsedRole,
                      );
                      process.stdout.write(
                        `${fmt.green(`Assigned ${updated.key ?? updated.id}`)} -> role:${parsedRole}\n\n`,
                      );
                    } else {
                      const nextBinding =
                        spec.toLowerCase() === 'inherit'
                          ? null
                          : app.agents.resolveBindingOrPresetSpec(spec, { domain }).binding;
                      const updated = app.sessionTasks.assignTaskWorker(
                        activeWorkSession.id,
                        key,
                        nextBinding,
                        ...(spec.toLowerCase() === 'inherit' ? [{ roleId: null }] : []),
                      );
                      process.stdout.write(
                        `${fmt.green(`Assigned ${updated.key ?? updated.id}`)} -> ${formatBinding(updated.binding)}\n\n`,
                      );
                    }
                  }
                }
              } else if (sub === 'attach' && subRest) {
                if (!activeWorkSession) {
                  process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                } else {
                  const found = app.store.getSessionTaskByKey(
                    'work_session',
                    activeWorkSession.id,
                    subRest,
                  );
                  if (!found) {
                    process.stdout.write(
                      `${fmt.red(`Task '${subRest}' not found in ${activeWorkSession.code}`)}\n\n`,
                    );
                  } else {
                    attachedTask = found;
                    process.stdout.write(
                      `${fmt.magenta(`Attached to ${activeWorkSession.code}/${found.key ?? found.id.slice(0, 8)}`)} (${found.title})\n\n`,
                    );
                  }
                }
              } else if (sub === 'run') {
                if (!activeWorkSession) {
                  process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                } else {
                  const parsedRun = parseTaskRunArgs(subRest);
                  if (parsedRun.taskRef) {
                    await runSingleTaskInRepl(parsedRun.taskRef, parsedRun.bg);
                  } else if (parsedRun.bg) {
                    await ensureReplIpcServer().catch(() => undefined);
                    const handle = app.workSessionRunner.dispatchRunTasks({
                      sessionRef: activeWorkSession.id,
                      concurrency: parsedRun.concurrency,
                      permissionMode,
                      reasoningEffort,
                      onAskPermission: () => onAskPermission,
                    });
                    activeWorkSession = handle.session;
                    process.stdout.write(
                      `${fmt.green(`Started ${activeWorkSession.code} tasks in background (c=${parsedRun.concurrency})`)}\n\n`,
                    );
                  } else {
                    const renderer = createStreamRenderer({
                      ...(options.showThinking ? { showThinking: true } : {}),
                    });
                    const res = await withWorking((signal) =>
                      app.sessionTasks.runSessionTasks(activeWorkSession!.id, {
                        concurrency: parsedRun.concurrency,
                        permissionMode,
                        reasoningEffort,
                        signal,
                        onAskPermission,
                        onDirectEvent: (_ws, ev) => renderer.onEvent(ev),
                        onTaskStart: (task, agentRef, model) => {
                          process.stdout.write(
                            `\n${fmt.bold(`==> [${task.key ?? task.id.slice(0, 8)}] ${task.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                          );
                        },
                        onTaskEvent: (_task, ev) => renderer.onEvent(ev),
                        onTaskFinish: (task, warnings) => {
                          renderer.flush();
                          for (const w of warnings)
                            process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                          process.stdout.write(
                            `${fmt.green(`✓ [${task.key ?? task.id.slice(0, 8)}] completed`)}\n`,
                          );
                        },
                        onTaskError: (task, err) => {
                          renderer.flush();
                          process.stdout.write(
                            `${fmt.red(`✗ [${task.key ?? task.id.slice(0, 8)}] failed: ${err}`)}\n`,
                          );
                        },
                      }),
                    );
                    renderer.flush();
                    if (!renderer.hasWrittenText() && res.directReply) {
                      process.stdout.write(`${res.directReply.trimEnd()}\n`);
                    }
                    activeWorkSession = res.session;
                    const taskRunTokById = app.workSessions.getWorkSessionTokenUsage(
                      activeWorkSession.id,
                    ).byTaskId;
                    process.stdout.write(
                      `\n${fmt.bold(`Session ${activeWorkSession.code} -> ${activeWorkSession.status}`)}\n${renderSessionTaskTable(res.tasks, taskRunTokById)}\n\n`,
                    );
                  }
                }
              } else if (sub === 'retry' && subRest) {
                if (!activeWorkSession) {
                  process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                } else {
                  const parts = subRest.split(/\s+/u).filter(Boolean);
                  const key = parts[0]!;
                  const newSpec = parts[1];
                  const renderer = createStreamRenderer({
                    ...(options.showThinking ? { showThinking: true } : {}),
                  });
                  const res = await withWorking((signal) =>
                    app.sessionTasks.retryTask(activeWorkSession!.id, key, {
                      ...(newSpec ? { newBinding: parseBindingSpec(newSpec) } : {}),
                      permissionMode,
                      reasoningEffort,
                      signal,
                      callbacks: {
                        onTaskEvent: (_t, ev) => renderer.onEvent(ev),
                        onAskPermission,
                      },
                    }),
                  );
                  renderer.flush();
                  process.stdout.write(
                    `${fmt.green(`✓ [${res.task.key ?? res.task.id.slice(0, 8)}] retry completed`)}\n\n`,
                  );
                }
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $task [list | add [--run|--bg] [--role <r>] [--after <keys>] <title> [:: <objective>] | start [--bg] <title> | run [<key>] [--bg] [concurrency] | insert | skip | wave | done <key> | assign <key> <spec> | retry <key> [spec] | attach <key> | rm <key>]')}\n\n`,
                );
              }
              continue;
            }

            case 'permission':
            case 'perm': {
              const extracted = extractMutationScopeFlags(rest);
              const resolvedScope = resolveInteractiveMutationScope(app, extracted.scopeOpts, domain);
              const permTokens = extracted.tokens;
              const permSub = (permTokens[0] ?? '').toLowerCase();
              if (permSub === 'guard') {
                const guardArg = (permTokens[1] ?? '').toLowerCase();
                const currentGuard = (
                  resolvedScope.scope.kind === 'domain'
                    ? app.getEffectiveUiPreferences(resolvedScope.scope.domain)
                    : app.getUiPreferences()
                ).dangerGuard;
                if (guardArg === 'status' || guardArg === 'show') {
                  process.stdout.write(
                    `Dangerous-action guard: ${currentGuard ? fmt.green('on') : fmt.yellow('off')} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                  continue;
                }
                let nextGuard: boolean;
                if (!guardArg) {
                  nextGuard = !currentGuard;
                } else if (guardArg === 'on' || guardArg === 'true' || guardArg === 'enable') {
                  nextGuard = true;
                } else if (guardArg === 'off' || guardArg === 'false' || guardArg === 'disable') {
                  nextGuard = false;
                } else {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $permission guard [on | off | status] [--global | --domain <slug>]')}\n\n`,
                  );
                  continue;
                }
                const updated = app.updateScopedPreferences(
                  { dangerGuard: nextGuard },
                  resolvedScope.scopeOpts,
                );
                if (updated.scope.kind === 'domain' && updated.scope.domain.id === domain.id) {
                  domain = updated.scope.domain;
                }
                process.stdout.write(
                  `${nextGuard ? fmt.green('Dangerous-action guard set to on') : fmt.yellow('Dangerous-action guard set to off')} ${fmt.dim(formatMutationScopeTag(updated.scope))}\n\n`,
                );
                continue;
              }
              let nextPermissionMode: PermissionMode;
              if (!extracted.rest) {
                const nextIdx =
                  (PERMISSION_MODES.indexOf(permissionMode) + 1) % PERMISSION_MODES.length;
                nextPermissionMode = PERMISSION_MODES[nextIdx]!;
              } else {
                nextPermissionMode = parsePermissionModeStrict(extracted.rest);
              }
              const updated = app.updateScopedPreferences(
                { permissionMode: nextPermissionMode },
                resolvedScope.scopeOpts,
              );
              if (updated.scope.kind === 'global' || updated.scope.domain.id === domain.id) {
                permissionMode = nextPermissionMode;
                domain = app.domains.getById(domain.id) ?? domain;
                app.permissionApprovals.clear();
                if (bindingOverride) {
                  bindingOverride = { ...bindingOverride, permissionMode };
                }
                if (activeWorkSession) {
                  activeWorkSession = app.workSessions.setPermissionMode(
                    activeWorkSession.id,
                    permissionMode,
                  );
                }
              }
              process.stdout.write(
                `${fmt.green(`Permission mode set to ${nextPermissionMode}`)} ${fmt.dim(formatMutationScopeTag(updated.scope))}\n\n`,
              );
              continue;
            }

            case 'think': {
              const extracted = extractMutationScopeFlags(rest);
              const resolvedScope = resolveInteractiveMutationScope(app, extracted.scopeOpts, domain);
              let nextEffort: ReasoningEffort;
              if (!extracted.rest) {
                const idx = REASONING_EFFORT_OPTIONS.findIndex((o) => o.value === reasoningEffort);
                nextEffort =
                  REASONING_EFFORT_OPTIONS[(idx + 1) % REASONING_EFFORT_OPTIONS.length]!.value;
              } else {
                nextEffort = parseReasoningEffortStrict(extracted.rest);
              }
              const updated = app.updateScopedPreferences(
                { reasoningEffort: nextEffort },
                resolvedScope.scopeOpts,
              );
              if (updated.scope.kind === 'global' || updated.scope.domain.id === domain.id) {
                reasoningEffort = nextEffort;
                domain = app.domains.getById(domain.id) ?? domain;
                if (bindingOverride) {
                  bindingOverride = { ...bindingOverride, reasoningEffort };
                }
                if (activeWorkSession && !attachedTask) {
                  sessionReasoningEffortOverrides.set(activeWorkSession.id, reasoningEffort);
                }
              }
              process.stdout.write(
                `${fmt.green(`Reasoning effort set to ${nextEffort}`)} ${fmt.dim(formatMutationScopeTag(updated.scope))}\n\n`,
              );
              continue;
            }

            case 'model': {
              const extracted = extractMutationScopeFlags(rest);
              const resolved = app.agents.resolveBinding({
                domain,
                ...(mainSession.binding ? { sessionBinding: mainSession.binding } : {}),
                ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                permissionModeOverride: permissionMode,
              });
              if (!extracted.rest || extracted.rest.toLowerCase() === 'list') {
                if (resolved.binding.harnessKind === 'acp' && resolved.binding.acpAgentId) {
                  const state = await app.agents.listAcpModels(
                    resolved.binding.acpAgentId,
                    currentCwd(),
                  );
                  process.stdout.write(
                    `${fmt.bold(`ACP ${resolved.binding.acpAgentId}`)} current=${resolved.binding.model ?? state.currentModelId ?? '(default)'}\n` +
                      (state.availableModels.length > 0
                        ? state.availableModels.map((m) => `  - ${m.id}`).join('\n') + '\n\n'
                        : `${fmt.dim('  (no model list advertised)')}\n\n`),
                  );
                } else if (resolved.provider) {
                  process.stdout.write(
                    `${fmt.bold(`${resolved.agentRef}`)} current=${resolved.binding.model ?? resolved.provider.defaultModel}\n` +
                      resolved.provider.models.map((m) => `  - ${m}`).join('\n') +
                      '\n\n',
                  );
                }
              } else {
                const resolvedScope = resolveInteractiveMutationScope(
                  app,
                  extracted.scopeOpts,
                  domain,
                );
                const nextModel = extracted.rest;
                const nextBinding: AgentBinding = {
                  ...resolved.binding,
                  model: nextModel,
                  permissionMode,
                };
                if (resolvedScope.scope.kind === 'global') {
                  bindingOverride = nextBinding;
                  bindingOverrideFromPreset = false;
                  activePresetOverrideId = undefined;
                  if (resolved.binding.harnessKind === 'native' && resolved.provider) {
                    app.agents.updateHarnixSettings({
                      native: { providerInstanceId: resolved.provider.id, model: nextModel },
                    });
                  } else if (resolved.binding.harnessKind === 'pi' && resolved.provider) {
                    app.agents.updateHarnixSettings({
                      pi: { providerInstanceId: resolved.provider.id, model: nextModel },
                    });
                  }
                  const activePresetId = app.agents.getActiveAgentPresetId();
                  const activePreset = activePresetId
                    ? app.agents.getAgentPreset(activePresetId)
                    : undefined;
                  if (
                    activePreset &&
                    activePreset.binding.model &&
                    activePreset.binding.model !== nextModel
                  ) {
                    app.agents.setActiveAgentPresetId(null);
                  }
                } else {
                  app.updateScopedPreferences(
                    { mainBinding: nextBinding },
                    resolvedScope.scopeOpts,
                  );
                  if (resolvedScope.scope.domain.id === domain.id) {
                    domain = app.domains.getById(domain.id) ?? domain;
                    bindingOverride = nextBinding;
                    bindingOverrideFromPreset = false;
                    activePresetOverrideId = undefined;
                  }
                }
                process.stdout.write(
                  `${fmt.green(`Active model -> ${formatBinding(nextBinding)}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                );
              }
              continue;
            }

            case 'senv':
            case 'provider': {
              const tokens = rest ? rest.split(/\s+/u) : [];
              const sub = cmdName === 'senv' ? 'senv' : (tokens[0] ?? 'list').toLowerCase();
              const subArgs = cmdName === 'senv' ? tokens : tokens.slice(1);
              if (sub === 'help' || sub === '--help' || sub === '-h') {
                process.stdout.write(
                  `${fmt.cyan('Usage: $provider [list | use <id> --global | add <catalogId> | senv [alias|--all] | refresh | enable|disable|remove <id>]')}\n\n`,
                );
              } else if (sub === 'list' || sub === 'ls') {
                const providers = app.agents.listProviders();
                const activeId = app.agents.getActiveProviderId();
                process.stdout.write(
                  providers.length > 0
                    ? `${renderTable(
                        ['Active', 'ID', 'Kind', 'Default Model', 'Enabled', 'Key'],
                        providers.map((p) => [
                          p.id === activeId ? '*' : '',
                          p.id,
                          p.kind,
                          p.defaultModel,
                          p.enabled ? 'yes' : 'no',
                          p.apiKeyEnv ? `env:${p.apiKeyEnv}` : p.secretRef ? 'secret' : '-',
                        ]),
                      )}\n\n`
                    : `${fmt.dim('(No providers configured — run orc provider add or $provider senv)')}\n\n`,
                );
              } else if (sub === 'use') {
                const extracted = extractMutationScopeFromTokens(subArgs);
                const targetId = extracted.tokens[0]?.trim();
                if (!targetId) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $provider use <id> --global')}\n\n`,
                  );
                } else if (extracted.scopeOpts.domain !== undefined) {
                  throw new Error(
                    "$provider use updates the global default LLM provider and cannot be combined with --domain. Pass --global to update the global default, or use '$model <id>' / '$role set main <spec>' for the active domain.",
                  );
                } else if (extracted.scopeOpts.global !== true) {
                  throw new Error(
                    "Refusing to switch the global default LLM provider without --global (this affects all domains inheriting the global default). Pass '$provider use <id> --global' to update the global default, or use '$model <id>' / '$role set main <spec>' for the active domain.",
                  );
                } else {
                  const p = app.agents.useProvider(targetId);
                  process.stdout.write(
                    `${fmt.green(`Active provider -> ${p.id} (${p.defaultModel})`)} ${fmt.dim('[scope: global]')}\n\n`,
                  );
                }
              } else if (sub === 'catalog') {
                await app.agents.ensureCatalogLoaded(false);
                const query = subArgs.join(' ').trim();
                const entries = app.agents.listCatalogProviders(query ? { query } : undefined);
                process.stdout.write(
                  entries.length > 0
                    ? `${renderTable(
                        ['Catalog ID', 'Name', 'Kind', 'Models'],
                        entries.slice(0, 20).map((e) => [
                          e.id,
                          e.name.slice(0, 24),
                          e.kind,
                          String(e.models.length),
                        ]),
                      )}\n\n`
                    : `${fmt.dim('(No matching catalog providers)')}\n\n`,
                );
              } else if (sub === 'refresh') {
                const refreshed = await app.agents.refreshCatalog();
                process.stdout.write(
                  `${fmt.green(`Refreshed models.dev catalog (${refreshed.providerCount} providers).`)}\n\n`,
                );
              } else if (sub === 'senv') {
                const res = await app.agents.syncProvidersFromSenv({
                  ...(subArgs.length > 0 ? { aliases: subArgs } : {}),
                });
                process.stdout.write(
                  res.synced.length > 0
                    ? `${fmt.green(`Synced ${res.synced.length} provider(s) from senv:`)} ${res.synced.map((p) => p.id).join(', ')}\n\n`
                    : `${fmt.yellow('No providers found in `senv ai provider`.')}\n\n`,
                );
              } else if ((sub === 'enable' || sub === 'disable') && subArgs[0]) {
                const updated = app.agents.setProviderEnabled(subArgs[0], sub === 'enable');
                process.stdout.write(
                  `${fmt.green(`Provider '${updated.id}' ${updated.enabled ? 'enabled' : 'disabled'}`)}\n\n`,
                );
              } else if ((sub === 'remove' || sub === 'rm') && subArgs[0]) {
                const removed = app.agents.removeProvider(subArgs[0]);
                process.stdout.write(
                  `${removed ? fmt.green(`Removed provider '${subArgs[0]}'`) : fmt.yellow(`Provider '${subArgs[0]}' not found`)}\n\n`,
                );
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $provider [list | use <id> | catalog [q] | senv [alias] | refresh | enable <id> | disable <id> | remove <id>]')}\n\n`,
                );
              }
              continue;
            }

            case 'context': {
              const extracted = extractMutationScopeFlags(rest);
              const resolvedScope = resolveInteractiveMutationScope(app, extracted.scopeOpts, domain);
              const sub = (extracted.rest || 'list').toLowerCase();
              if (sub === 'on' || sub === 'off') {
                const nextVal = sub === 'on';
                const updated = app.updateScopedPreferences(
                  { injectWorkspaceContext: nextVal },
                  resolvedScope.scopeOpts,
                );
                if (updated.scope.kind === 'global' || updated.scope.domain.id === domain.id) {
                  injectWorkspaceContext = nextVal;
                  domain = app.domains.getById(domain.id) ?? domain;
                }
                process.stdout.write(
                  `${fmt.green(`Workspace context injection -> ${nextVal ? 'on' : 'off'}`)} ${fmt.dim(formatMutationScopeTag(updated.scope))}\n\n`,
                );
              } else {
                const ws = await app.workspace.inspect(currentCwd());
                process.stdout.write(
                  `${fmt.bold('Workspace Context')} (${injectWorkspaceContext ? 'on' : 'off'}) cwd=${ws.cwd}\n` +
                    `  Context files (${ws.contextFiles.length}): ${ws.contextFiles.map((f) => f.displayPath).join(', ') || '(none)'}\n` +
                    `  Skills (${ws.skills.length}): ${ws.skills.map((s) => s.name).slice(0, 20).join(', ') || '(none)'}\n` +
                    `  Prompts (${ws.promptTemplates.length}): ${ws.promptTemplates.map((p) => p.name).join(', ') || '(none)'}\n\n`,
                );
              }
              continue;
            }

            case 'qp':
            case 'quick-prompt': {
              const parsedQp = parseQuickPromptCommandArgs(rest);
              if (parsedQp.kind === 'help') {
                process.stdout.write(
                  `${fmt.cyan('Usage: $qp [list | show <name> | add|set <name> [--desc "..."] <content> | rm|reset <name>]')}\n` +
                    `${fmt.dim('Invoke any quick prompt with %<name> [args] (e.g. %why)')}\n\n`,
                );
                continue;
              }
              if (parsedQp.kind === 'error') {
                process.stdout.write(`${fmt.yellow(parsedQp.message)}\n\n`);
                continue;
              }
              if (parsedQp.kind === 'list') {
                const items = app.quickPrompts.list();
                process.stdout.write(
                  `${renderTable(
                    ['Trigger', 'Source', 'Description', 'Content'],
                    items.map((item) => [
                      `${QUICK_PROMPT_PREFIX}${item.name}`,
                      item.overridesBuiltin ? 'custom*' : item.source,
                      item.description || '-',
                      item.content.length > 60
                        ? `${item.content.slice(0, 59)}…`
                        : item.content,
                    ]),
                  )}\n\n`,
                );
                continue;
              }
              if (parsedQp.kind === 'show') {
                const item = app.quickPrompts.get(parsedQp.name);
                if (!item) {
                  process.stdout.write(
                    `${fmt.yellow(`未知快捷提示词 '${QUICK_PROMPT_PREFIX}${parsedQp.name}'，输入 $qp list 查看可用项`)}\n\n`,
                  );
                  continue;
                }
                const sourceLabel = item.overridesBuiltin ? 'custom (overrides builtin)' : item.source;
                process.stdout.write(
                  [
                    `${fmt.bold(`${QUICK_PROMPT_PREFIX}${item.name}`)} ${fmt.dim(`[${sourceLabel}]`)}`,
                    ...(item.description ? [`Description: ${item.description}`] : []),
                    '',
                    item.content,
                    '',
                  ].join('\n') + '\n',
                );
                continue;
              }
              if (parsedQp.kind === 'set') {
                const saved = app.quickPrompts.upsert({
                  name: parsedQp.name,
                  content: parsedQp.content,
                  ...(parsedQp.description ? { description: parsedQp.description } : {}),
                });
                const verb = saved.overridesBuiltin ? 'Overrode built-in' : 'Saved';
                process.stdout.write(
                  `${fmt.green(`${verb} quick prompt '${QUICK_PROMPT_PREFIX}${saved.name}'`)}\n\n`,
                );
                continue;
              }
              const removed = app.quickPrompts.remove(parsedQp.name);
              if (removed.restoredBuiltin) {
                process.stdout.write(
                  `${fmt.green(`Reset '${QUICK_PROMPT_PREFIX}${removed.name}' to built-in default`)}\n\n`,
                );
              } else {
                process.stdout.write(
                  `${fmt.green(`Removed custom quick prompt '${QUICK_PROMPT_PREFIX}${removed.name}'`)}\n\n`,
                );
              }
              continue;
            }

            case 'prompt': {
              if (!rest) {
                const ws = await app.workspace.inspect(currentCwd());
                if (ws.promptTemplates.length === 0) {
                  process.stdout.write(
                    `${fmt.dim('(No prompt templates found in .orc/prompts/)')}\n\n`,
                  );
                } else {
                  process.stdout.write(
                    `${renderTable(
                      ['Template', 'Description', 'Path'],
                      ws.promptTemplates.map((p) => [p.name, p.description || '-', p.path]),
                    )}\n\n`,
                  );
                }
                continue;
              }
              const sp = rest.indexOf(' ');
              const tplName = sp >= 0 ? rest.slice(0, sp) : rest;
              const tplArgs = sp >= 0 ? rest.slice(sp + 1).trim() : '';
              const expanded = await app.workspace.expandPromptTemplate(
                currentCwd(),
                tplName,
                tplArgs,
              );
              process.stdout.write(
                `${fmt.dim(`Expanded prompt template '${expanded.template.name}'`)}\n`,
              );
              await runChatTurn(expanded.prompt);
              continue;
            }

            case 'usage': {
              const parsed = parseUsageCommandArgs(rest);
              const report = await withWorking((signal) =>
                app.usage.queryUsage({
                  ...parsed,
                  signal,
                }),
              );
              process.stdout.write(`${formatUsageReport(report)}\n\n`);
              continue;
            }

            case 'doctor': {
              const parsed = parseDoctorCommandArgs(rest);
              if (parsed.kind === 'help') {
                process.stdout.write(
                  `${fmt.cyan('Usage: $doctor | $doctor evolve [--offline|--llm] [--out <file>] [focus] | $doctor history [n] | $doctor show [1|id]')}\n\n`,
                );
                continue;
              }
              if (parsed.kind === 'history') {
                const entries = app.diagnostics.listEvolutionReports(parsed.limit ?? 20);
                process.stdout.write(`${formatEvolutionHistory(entries)}\n\n`);
                continue;
              }
              if (parsed.kind === 'show') {
                const found = app.diagnostics.getEvolutionReport(parsed.target);
                if (!found) {
                  process.stdout.write(
                    `${fmt.yellow(`Doctor evolution report '${parsed.target}' not found.`)}\n\n`,
                  );
                } else {
                  process.stdout.write(
                    `${fmt.dim(`File: ${found.entry.reportPath}`)}\n${found.markdown ?? '(Report file missing)'}\n\n`,
                  );
                }
                continue;
              }
              if (parsed.kind === 'evolve') {
                const ws = await app.workspace.inspect(currentCwd()).catch(() => undefined);
                const evo = await withWorking((signal) =>
                  app.diagnostics.exploreSelfEvolution({
                    domain,
                    cwd: currentCwd(),
                    mode: parsed.mode,
                    ...(parsed.focus ? { focus: parsed.focus } : {}),
                    ...(parsed.outPath ? { outPath: parsed.outPath } : {}),
                    ...(mainSession.binding ? { sessionBinding: mainSession.binding } : {}),
                    ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    ...(ws ? { workspace: ws } : {}),
                    signal,
                  }),
                );
                process.stdout.write(
                  `${fmt.green(`Saved doctor self-evolution report -> ${evo.reportPath}`)}\n${fmt.dim(evo.summary)}\n\n${evo.markdown}\n`,
                );
                continue;
              }

              let report: ReturnType<typeof app.diagnostics.inspect>;
              try {
                const ws = await app.workspace.inspect(currentCwd());
                report = app.diagnostics.inspect({
                  domain,
                  ...(mainSession.binding ? { sessionBinding: mainSession.binding } : {}),
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  workspace: ws,
                });
              } catch (err) {
                report = {
                  items: [
                    {
                      severity: 'error',
                      category: 'workspace',
                      title: 'Diagnostics check failed',
                      detail: err instanceof Error ? err.message : String(err),
                    },
                  ],
                  readyAcpCount: 0,
                  readyProviderCount: 0,
                };
              }
              if (report.items.length === 0) {
                process.stdout.write(
                  `${fmt.green(`All checks passed (ready ACP: ${report.readyAcpCount}, providers: ${report.readyProviderCount}).`)}\n`,
                );
              } else {
                for (const item of report.items) {
                  const tag =
                    item.severity === 'error'
                      ? fmt.red('[ERROR]')
                      : item.severity === 'warn'
                        ? fmt.yellow('[WARN]')
                        : fmt.cyan('[INFO]');
                  process.stdout.write(
                    `${tag} ${item.title}\n  ${item.detail}${item.fixHint ? `\n  Fix: ${item.fixHint}` : ''}\n`,
                  );
                }
              }
              if (report.logSummary) {
                process.stdout.write(
                  `${fmt.dim(`Logs: ${report.logSummary.totalIssues} issue(s), ${report.logSummary.totalRuntimeErrors} runtime error(s) — run $doctor evolve to analyze and write an evolution report.`)}\n`,
                );
              }
              process.stdout.write('\n');
              continue;
            }

            case 'bug':
            case 'issue': {
              const parsed = parseIssueCommandArgs(rest);
              if (parsed.kind === 'help') {
                process.stdout.write(
                  `${fmt.cyan('Usage: $issue [--category bug|unexpected|ux|performance|improvement] [--severity low|medium|high|critical] <description> | list [n] | show [1|id] | errors [n] | path')}\n\n`,
                );
                continue;
              }
              if (parsed.kind === 'overview') {
                const stats = app.issueLog.summarizeLogStats();
                const recent = app.issueLog.listIssues({ limit: 5 });
                process.stdout.write(
                  `${formatIssuePathsReport(app.issueLog.getLogPaths(), stats)}\n\n${formatIssueList(recent)}\n\n`,
                );
                continue;
              }
              if (parsed.kind === 'path') {
                process.stdout.write(
                  `${formatIssuePathsReport(app.issueLog.getLogPaths(), app.issueLog.summarizeLogStats())}\n\n`,
                );
                continue;
              }
              if (parsed.kind === 'list') {
                const issues = app.issueLog.listIssues({ limit: parsed.limit ?? 15 });
                process.stdout.write(`${formatIssueList(issues)}\n\n`);
                continue;
              }
              if (parsed.kind === 'errors') {
                const errs = app.issueLog.listRuntimeErrors({ limit: parsed.limit ?? 20 });
                process.stdout.write(`${formatRuntimeErrorList(errs)}\n\n`);
                continue;
              }
              if (parsed.kind === 'show') {
                const found = app.issueLog.getIssue(parsed.target);
                if (!found) {
                  process.stdout.write(`${fmt.yellow(`Issue '${parsed.target}' not found.`)}\n\n`);
                } else {
                  process.stdout.write(
                    `${fmt.dim(`File: ${found.record.markdownPath}`)}\n${found.markdown ?? JSON.stringify(found.record, null, 2)}\n\n`,
                  );
                }
                continue;
              }
              const viewMode = attachedTask
                ? 'task_worker'
                : activeWorkSession
                  ? 'work_session'
                  : 'main';
              const effectiveBinding = bindingOverride ?? mainSession.binding;
              const record = app.issueLog.recordIssue({
                description: parsed.description,
                ...(parsed.category ? { category: parsed.category } : {}),
                ...(parsed.severity ? { severity: parsed.severity } : {}),
                ...(parsed.expected ? { expected: parsed.expected } : {}),
                ...(parsed.actual ? { actual: parsed.actual } : {}),
                tags: parsed.tags,
                source: 'user',
                domain,
                cwd: currentCwd(),
                viewMode,
                permissionMode,
                reasoningEffort,
                outputMode,
                sessionId: currentSessionId(),
                ...(activeWorkSession ? { workSession: activeWorkSession } : {}),
                ...(attachedTask?.key ? { taskKey: attachedTask.key } : {}),
                ...(effectiveBinding ? { binding: effectiveBinding } : {}),
              });
              process.stdout.write(
                `${fmt.green(`Saved issue ${record.id} -> ${record.markdownPath}`)}\n` +
                  `${fmt.dim(`category=${record.category} severity=${record.severity} · ${record.contextSummary} · relatedErrors=${record.relatedErrorIds.length}`)}\n\n`,
              );
              continue;
            }

            case 'promote': {
              const title = rest || undefined;
              activeWorkSession = app.workSessions.promoteMainToWorkSession(mainSession.id, {
                ...(title ? { title } : {}),
                style: defaultSessionStyle,
                permissionMode,
                ...(bindingOverride ? { binding: bindingOverride } : {}),
              });
              const wtRes = await app.worktrees
                .ensureSessionWorktree(activeWorkSession.id)
                .catch(() => undefined);
              if (wtRes?.session) {
                activeWorkSession = wtRes.session;
              }
              attachedTask = undefined;
              const wtLine = formatSessionWorktreeLine(activeWorkSession.worktree);
              process.stdout.write(
                `${fmt.green(`Promoted Main thread to session ${activeWorkSession.code}`)}: ${activeWorkSession.title}\n` +
                  (wtLine ? `  worktree: ${fmt.cyan(wtLine)}\n` : '') +
                  `${fmt.dim('Next: run $plan to generate a structured 4-section plan.')}\n\n`,
              );
              continue;
            }

            case 'inbox': {
              const pending = app.handoffs.listPending(domain.slug);
              if (pending.length === 0) {
                process.stdout.write(`${fmt.dim('(No pending session handoffs)')}\n\n`);
              } else {
                for (const h of pending) {
                  process.stdout.write(
                    `${fmt.bold(`${h.sessionCode} [${h.currentSessionStatus}] ${h.sessionTitle}`)} ${fmt.dim(`(${h.summarySource})`)}\n${h.summaryMarkdown}\n\n`,
                  );
                }
              }
              continue;
            }

            case 'do': {
              const pending = app.handoffs.listPending(domain.slug);
              if (!rest) {
                if (pending.length === 0) {
                  process.stdout.write(`${fmt.dim('(No pending session handoffs)')}\n\n`);
                } else {
                  for (const h of pending) {
                    const actions =
                      resolveEffectiveQuickActions(h)
                        .map((a) => a.id)
                        .join(', ') || 'complete, ack, digest';
                    process.stdout.write(
                      `${fmt.bold(h.sessionCode)} [${h.currentSessionStatus}] ${h.sessionTitle}  actions: ${fmt.cyan(actions)}\n`,
                    );
                  }
                  process.stdout.write(
                    `${fmt.dim('Usage: $do <sessionCode> <complete|ack|digest|cancel|reply prompt>')}\n\n`,
                  );
                }
                continue;
              }
              const sp = rest.indexOf(' ');
              const targetCode = sp >= 0 ? rest.slice(0, sp).trim() : rest;
              const actionRest = sp >= 0 ? rest.slice(sp + 1).trim() : 'digest';
              const actionLower = actionRest.toLowerCase();
              const target = app.workSessions.resolveWorkSessionOrThrow(targetCode, {
                domainSlug: domain.slug,
              });
              const matchedPendingHandoff = pending.find(
                (h) => h.sessionCode.toLowerCase() === target.code.toLowerCase(),
              );
              const targetQuickActions = matchedPendingHandoff
                ? resolveEffectiveQuickActions(matchedPendingHandoff, {
                    includeDonePostCompletionActions:
                      app.postCompletion.getConfig().showDoneQuickActions,
                  })
                : [];
              const parsedQuickSpec =
                targetQuickActions.length > 0
                  ? parseQuickActionSelectionSpec(targetQuickActions, actionRest)
                  : ({ kind: 'none' } as const);

              if (parsedQuickSpec.kind === 'multi_reply') {
                const composed = composeQuickReplySubmission(
                  parsedQuickSpec.actions,
                  parsedQuickSpec.extraNote,
                );
                if (composed) {
                  await ensureReplIpcServer().catch(() => undefined);
                  const isQuickTarget = target.policy.preset === 'quick';
                  const autoWrap =
                    composed.autoWrap !== undefined
                      ? composed.autoWrap
                      : isAutoWrapRequestedFromReply(
                          `${composed.actionLabel}\n${composed.prompt}`,
                        );
                  const handle = app.workSessionRunner.dispatchTurn({
                    sessionRef: target.id,
                    domainSlug: domain.slug,
                    input: composed.prompt,
                    displayInput: composed.prompt,
                    originSessionId: mainSession.id,
                    permissionMode,
                    ...(!isQuickTarget ? { reasoningEffort } : {}),
                    outputMode,
                    processControl: buildReplProcessControl(),
                    ...(!isQuickTarget && bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    onAskPermission: () => onAskPermission,
                    explicitConfirmationMeta: {
                      ...(composed.turnGrants !== undefined
                        ? { declaredTurnGrants: composed.turnGrants }
                        : {}),
                      selectedActionLabel: composed.actionLabel,
                      selectedActionPrompt: composed.prompt,
                      ...(autoWrap ? { autoWrapAfterComplete: true } : {}),
                    },
                  });
                  const finished = await waitWorkSessionHandleWithStream(handle);
                  process.stdout.write(
                    `${fmt.green(`Updated ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
                  );
                }
              } else if (parsedQuickSpec.kind === 'multi_post_completion') {
                const dispatched = app.postCompletion.dispatch({
                  sessionRef: target.id,
                  actions: parsedQuickSpec.actions,
                  domainSlug: domain.slug,
                  ...(parsedQuickSpec.extraNote ? { userNote: parsedQuickSpec.extraNote } : {}),
                  originSessionId: mainSession.id,
                  permissionMode,
                  reasoningEffort,
                  outputMode,
                  processControl: buildReplProcessControl(),
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  onAskPermission: () => onAskPermission,
                });
                const finished = await waitWorkSessionHandleWithStream(dispatched.handle);
                process.stdout.write(
                  `${fmt.green(`Updated ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
                );
              } else if (
                parsedQuickSpec.kind === 'single' &&
                parsedQuickSpec.action.kind === 'local_delivery'
              ) {
                const res = await executeLocalDeliveryAction({
                  sessionRef: target.id,
                  action: parsedQuickSpec.action,
                  handoffs: app.handoffs,
                  workSessions: app.workSessions,
                  ...(parsedQuickSpec.rest ? { note: parsedQuickSpec.rest } : {}),
                  triggerAutoWrap: async (completed) => {
                    const dispatched = app.postCompletion.dispatch({
                      sessionRef: completed.id,
                      actions: ['unified'],
                      domainSlug: domain.slug,
                      ...(parsedQuickSpec.rest ? { userNote: parsedQuickSpec.rest } : {}),
                      originSessionId: mainSession.id,
                      permissionMode,
                      reasoningEffort,
                      outputMode,
                      processControl: buildReplProcessControl(),
                      ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                      onAskPermission: () => onAskPermission,
                    });
                    const finished = await waitWorkSessionHandleWithStream(dispatched.handle);
                    process.stdout.write(
                      `${fmt.green(`Updated ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
                    );
                  },
                });
                if (res.ok) {
                  process.stdout.write(`${fmt.green(res.summary)}\n\n`);
                } else {
                  process.stdout.write(`${fmt.red(res.error ?? res.summary)}\n\n`);
                }
              } else if (
                parsedQuickSpec.kind === 'single' &&
                parsedQuickSpec.action.kind === 'complete'
              ) {
                const completed = app.handoffs.completeSessionFromMain(target.id, {
                  ...(parsedQuickSpec.rest ? { verificationSummary: parsedQuickSpec.rest } : {}),
                  actor: 'user',
                });
                const hint = app.postCompletion.getConfig().showDoneQuickActions
                  ? `\n${fmt.dim(formatDonePostCompletionHint(completed.code))}`
                  : '';
                process.stdout.write(`${fmt.green(`Completed session ${completed.code}`)}${hint}\n\n`);
              } else if (
                parsedQuickSpec.kind === 'single' &&
                parsedQuickSpec.action.kind === 'reply'
              ) {
                const composed = composeQuickReplySubmission(
                  [parsedQuickSpec.action],
                  parsedQuickSpec.rest || undefined,
                );
                if (composed) {
                  await ensureReplIpcServer().catch(() => undefined);
                  const isQuickTarget = target.policy.preset === 'quick';
                  const selectedPrompt = parsedQuickSpec.action.prompt ?? composed.prompt;
                  const autoWrap =
                    composed.autoWrap !== undefined
                      ? composed.autoWrap
                      : isAutoWrapRequestedFromReply(
                          `${parsedQuickSpec.action.label}\n${selectedPrompt}\n${composed.prompt}`,
                        );
                  const handle = app.workSessionRunner.dispatchTurn({
                    sessionRef: target.id,
                    domainSlug: domain.slug,
                    input: composed.prompt,
                    displayInput: composed.prompt,
                    originSessionId: mainSession.id,
                    permissionMode,
                    ...(!isQuickTarget ? { reasoningEffort } : {}),
                    outputMode,
                    processControl: buildReplProcessControl(),
                    ...(!isQuickTarget && bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    onAskPermission: () => onAskPermission,
                    explicitConfirmationMeta: {
                      ...(composed.turnGrants !== undefined
                        ? { declaredTurnGrants: composed.turnGrants }
                        : {}),
                      selectedActionLabel: parsedQuickSpec.action.label,
                      selectedActionPrompt: selectedPrompt,
                      ...(autoWrap ? { autoWrapAfterComplete: true } : {}),
                    },
                  });
                  const finished = await waitWorkSessionHandleWithStream(handle);
                  process.stdout.write(
                    `${fmt.green(`Updated ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
                  );
                }
              } else if (
                parsedQuickSpec.kind === 'single' &&
                isPostCompletionQuickAction(parsedQuickSpec.action)
              ) {
                const mappedAction =
                  parsedQuickSpec.action.kind === 'wrap' ? 'unified' : parsedQuickSpec.action.kind;
                const dispatched = app.postCompletion.dispatch({
                  sessionRef: target.id,
                  actions: [mappedAction],
                  domainSlug: domain.slug,
                  ...(parsedQuickSpec.rest ? { userNote: parsedQuickSpec.rest } : {}),
                  originSessionId: mainSession.id,
                  permissionMode,
                  reasoningEffort,
                  outputMode,
                  processControl: buildReplProcessControl(),
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  onAskPermission: () => onAskPermission,
                });
                const finished = await waitWorkSessionHandleWithStream(dispatched.handle);
                process.stdout.write(
                  `${fmt.green(`Updated ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
                );
              } else if (actionLower === 'approve' || actionLower === 'p' || actionLower === '批准') {
                const approved = app.workSessionRunner.approvePlanAndContinue({
                  sessionRef: target.id,
                  originSessionId: mainSession.id,
                  permissionMode,
                  reasoningEffort,
                  outputMode,
                  processControl: buildReplProcessControl(),
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  onAskPermission: () => onAskPermission,
                });
                process.stdout.write(
                  `${fmt.green(`Approved Plan v${approved.plan.version} for ${approved.session.code} — running implementation…`)}\n`,
                );
                const finished = await waitWorkSessionHandleWithStream(approved.handle);
                process.stdout.write(
                  `${fmt.green(`Updated ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
                );
              } else if (actionLower === 'complete' || actionLower === 'done') {
                const completed = app.handoffs.completeSessionFromMain(target.id, {
                  actor: 'user',
                });
                const hint = app.postCompletion.getConfig().showDoneQuickActions
                  ? `\n${fmt.dim(formatDonePostCompletionHint(completed.code))}`
                  : '';
                process.stdout.write(`${fmt.green(`Completed session ${completed.code}`)}${hint}\n\n`);
              } else if (actionLower === 'ack' || actionLower === 'dismiss') {
                const hs = app.handoffs.resolveHandoffsForAction(domain.slug, [target.code]);
                app.handoffs.markDismissed(
                  hs.map((h) => h.id),
                  domain.slug,
                );
                process.stdout.write(`${fmt.green(`Acknowledged ${target.code}`)}\n\n`);
              } else if (actionLower === 'cancel') {
                const cancelled = app.workSessionRunner.cancelSession(target.id);
                process.stdout.write(`${fmt.green(`Cancelled session ${cancelled.code}`)}\n\n`);
              } else if (actionLower === 'digest') {
                await runDigestCommand(target.code);
              } else {
                const postMatch =
                  /^([^\s,+、，&]+(?:\s*[,+、，&]\s*[^\s,+、，&]+)*)(?:\s+([\s\S]*))?$/u.exec(
                    actionRest,
                  );
                const parsedPostActions = postMatch?.[1]
                  ? parsePostCompletionActions(postMatch[1])
                  : undefined;
                if (parsedPostActions) {
                  const note = (postMatch?.[2] ?? '').trim();
                  const dispatched = app.postCompletion.dispatch({
                    sessionRef: target.id,
                    actions: parsedPostActions,
                    domainSlug: domain.slug,
                    ...(note ? { userNote: note } : {}),
                    originSessionId: mainSession.id,
                    permissionMode,
                    reasoningEffort,
                    outputMode,
                    processControl: buildReplProcessControl(),
                    ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    onAskPermission: () => onAskPermission,
                  });
                  const finished = await waitWorkSessionHandleWithStream(dispatched.handle);
                  process.stdout.write(
                    `${fmt.green(`Updated ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
                  );
                } else {
                  await ensureReplIpcServer().catch(() => undefined);
                  const isQuickTarget = target.policy.preset === 'quick';
                  const autoWrap = isAutoWrapRequestedFromReply(actionRest);
                  const handle = app.workSessionRunner.dispatchTurn({
                    sessionRef: target.id,
                    domainSlug: domain.slug,
                    input: actionRest,
                    displayInput: actionRest,
                    originSessionId: mainSession.id,
                    permissionMode,
                    ...(!isQuickTarget ? { reasoningEffort } : {}),
                    outputMode,
                    processControl: buildReplProcessControl(),
                    ...(!isQuickTarget && bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    onAskPermission: () => onAskPermission,
                    ...(autoWrap ? { explicitConfirmationMeta: { autoWrapAfterComplete: true } } : {}),
                  });
                  const finished = await waitWorkSessionHandleWithStream(handle);
                  process.stdout.write(
                    `${fmt.green(`Updated ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
                  );
                }
              }
              continue;
            }

            case 'digest': {
              await runDigestCommand(rest);
              continue;
            }

            case 'plan': {
              if (!activeWorkSession) {
                process.stdout.write(
                  `${fmt.yellow('Select or create a work session first ($session new or $promote).')}\n\n`,
                );
                continue;
              }
              if (rest.toLowerCase() === 'show') {
                const ov = app.sessionTasks.getOverview(activeWorkSession.id);
                process.stdout.write(
                  ov.activePlan
                    ? `${fmt.bold(`Plan v${ov.activePlan.version} (${ov.activePlan.status}):`)}\n${ov.activePlan.markdown}\n\n`
                    : `${fmt.dim('(No plan yet — run $plan to generate one)')}\n\n`,
                );
                continue;
              }
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const res = await withWorking((signal) =>
                app.workSessions.generatePlan(activeWorkSession!.id, {
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  signal,
                  onEvent: renderer.onEvent,
                  onAskPermission,
                }),
              );
              renderer.flush();
              activeWorkSession = res.session;
              process.stdout.write(
                `${fmt.green(`Plan v${res.plan.version} ready for ${activeWorkSession.code}`)} — review above, then $revise <feedback> or $approve.\n\n`,
              );
              continue;
            }

            case 'revise': {
              if (!activeWorkSession) {
                process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                continue;
              }
              if (!rest) {
                process.stdout.write(`${fmt.yellow('Usage: $revise <feedback>')}\n\n`);
                continue;
              }
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const res = await withWorking((signal) =>
                app.workSessions.revisePlan(activeWorkSession!.id, rest, {
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  signal,
                  onEvent: renderer.onEvent,
                  onAskPermission,
                }),
              );
              renderer.flush();
              activeWorkSession = res.session;
              process.stdout.write(
                `${fmt.green(`Plan v${res.plan.version} updated for ${activeWorkSession.code}`)} — run $approve when satisfied.\n\n`,
              );
              continue;
            }

            case 'approve': {
              if (!activeWorkSession) {
                process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                continue;
              }
              const noRun = /(?:^|\s)--no-run(?:\s|$)/u.test(rest);
              const note = rest.replace(/(?:^|\s)--no-run(?=\s|$)/gu, ' ').trim();
              if (noRun) {
                const res = app.workSessions.approvePlan(activeWorkSession.id);
                activeWorkSession = res.session;
                process.stdout.write(
                  `${fmt.green(`Approved Plan v${res.plan.version} for ${activeWorkSession.code}`)} — next: $split\n\n`,
                );
                continue;
              }
              const approved = app.workSessionRunner.approvePlanAndContinue({
                sessionRef: activeWorkSession.id,
                ...(note ? { userNote: note } : {}),
                originSessionId: mainSession.id,
                permissionMode,
                reasoningEffort,
                outputMode,
                processControl: buildReplProcessControl(),
                ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                onAskPermission: () => onAskPermission,
              });
              activeWorkSession = approved.session;
              process.stdout.write(
                `${fmt.green(`Approved Plan v${approved.plan.version} for ${activeWorkSession.code} — running implementation…`)}\n`,
              );
              const finished = await waitWorkSessionHandleWithStream(approved.handle);
              activeWorkSession = finished.session;
              process.stdout.write(
                `${fmt.green(`Updated ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
              );
              continue;
            }

            case 'split': {
              if (!activeWorkSession) {
                process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                continue;
              }
              const res = await withWorking((signal) =>
                app.sessionTasks.splitSessionWithAgent(activeWorkSession!.id, {
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  signal,
                }),
              );
              const splitTokById = app.workSessions.getWorkSessionTokenUsage(
                activeWorkSession.id,
              ).byTaskId;
              process.stdout.write(
                `${fmt.green(`Split ${activeWorkSession.code} into ${res.tasks.length} task(s):`)}\n` +
                  `${renderSessionTaskTable(res.tasks, splitTokById)}\n` +
                  `${fmt.dim('Use $assign <key> <kind:id[@model]> to customize per-task worker, then $run.')}\n\n`,
              );
              continue;
            }

            case 'assign': {
              if (!activeWorkSession) {
                process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                continue;
              }
              const parts = rest ? rest.split(/\s+/u) : [];
              const key = parts[0];
              const spec = parts[1];
              if (!key || !spec) {
                process.stdout.write(
                  `${fmt.yellow('Usage: $assign <task-key> <kind:id[@model]|role:<id>|inherit>')}\n\n`,
                );
                continue;
              }
              const parsedRole = parseRoleAssignReference(spec);
              if (parsedRole) {
                const updated = app.sessionTasks.assignTaskRole(
                  activeWorkSession.id,
                  key,
                  parsedRole,
                );
                process.stdout.write(
                  `${fmt.green(`Assigned ${updated.key ?? updated.id}`)} -> role:${parsedRole}\n\n`,
                );
                continue;
              }
              const nextBinding =
                spec.toLowerCase() === 'inherit'
                  ? null
                  : app.agents.resolveBindingOrPresetSpec(spec, { domain }).binding;
              const updated = app.sessionTasks.assignTaskWorker(
                activeWorkSession.id,
                key,
                nextBinding,
                ...(spec.toLowerCase() === 'inherit' ? [{ roleId: null }] : []),
              );
              process.stdout.write(
                `${fmt.green(`Assigned ${updated.key ?? updated.id}`)} -> ${formatBinding(updated.binding)}\n\n`,
              );
              continue;
            }

            case 'run': {
              if (!activeWorkSession) {
                process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                continue;
              }
              const concArg = Number.parseInt(rest.split(/\s+/u)[0] ?? '1', 10);
              const concurrency = Number.isNaN(concArg) || concArg < 1 ? 1 : concArg;
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const res = await withWorking((signal) =>
                app.sessionTasks.runSessionTasks(activeWorkSession!.id, {
                  concurrency,
                  permissionMode,
                  reasoningEffort,
                  signal,
                  onAskPermission,
                  onDirectEvent: (_ws, ev) => renderer.onEvent(ev),
                  onTaskStart: (task, agentRef, model) => {
                    process.stdout.write(
                      `\n${fmt.bold(`==> [${task.key ?? task.id.slice(0, 8)}] ${task.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                    );
                  },
                  onTaskEvent: (_task, ev) => renderer.onEvent(ev),
                  onTaskFinish: (task, warnings) => {
                    renderer.flush();
                    for (const w of warnings)
                      process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                    process.stdout.write(
                      `${fmt.green(`✓ [${task.key ?? task.id.slice(0, 8)}] completed`)}\n`,
                    );
                  },
                  onTaskError: (task, err) => {
                    renderer.flush();
                    process.stdout.write(
                      `${fmt.red(`✗ [${task.key ?? task.id.slice(0, 8)}] failed: ${err}`)}\n`,
                    );
                  },
                }),
              );
              renderer.flush();
              if (!renderer.hasWrittenText() && res.directReply) {
                process.stdout.write(`${res.directReply.trimEnd()}\n`);
              }
              activeWorkSession = res.session;
              const topRunTokById = app.workSessions.getWorkSessionTokenUsage(
                activeWorkSession.id,
              ).byTaskId;
              process.stdout.write(
                `\n${fmt.bold(`Session ${activeWorkSession.code} finished with status: ${activeWorkSession.status}`)}\n` +
                  (res.tasks.length > 0
                    ? `${renderSessionTaskTable(res.tasks, topRunTokById)}\n\n`
                    : '\n'),
              );
              continue;
            }

            case 'attach': {
              if (!activeWorkSession) {
                process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                continue;
              }
              if (!rest) {
                process.stdout.write(`${fmt.yellow('Usage: $attach <task-key>')}\n\n`);
                continue;
              }
              const found = app.store.getSessionTaskByKey(
                'work_session',
                activeWorkSession.id,
                rest,
              );
              if (!found) {
                process.stdout.write(
                  `${fmt.red(`Task '${rest}' not found in ${activeWorkSession.code}`)}\n\n`,
                );
                continue;
              }
              attachedTask = found;
              process.stdout.write(
                `${fmt.magenta(`Attached to ${activeWorkSession.code}/${found.key ?? found.id.slice(0, 8)}`)} (${found.title} | ${formatBinding(found.binding)})\n` +
                  `${fmt.dim('Messages now go directly to this task worker. Use $done [summary] or $back to exit.')}\n\n`,
              );
              continue;
            }

            case 'back': {
              if (attachedTask) {
                attachedTask = undefined;
                process.stdout.write(
                  `${fmt.green(`Returned to session ${activeWorkSession?.code}`)}\n\n`,
                );
              } else if (activeWorkSession) {
                activeWorkSession = undefined;
                process.stdout.write(`${fmt.green(`Returned to Main (${mainSession.id})`)}\n\n`);
              }
              continue;
            }

            case 'done': {
              if (!activeWorkSession || !attachedTask) {
                process.stdout.write(
                  `${fmt.yellow('Use $done while attached to a task worker ($attach <key>).')}\n\n`,
                );
                continue;
              }
              const summary = rest || 'Completed interactively via $attach.';
              attachedTask = app.sessionTasks.completeTask(
                activeWorkSession.id,
                attachedTask.key ?? attachedTask.id,
                summary,
              );
              process.stdout.write(
                `${fmt.green(`Marked ${attachedTask.key ?? attachedTask.id.slice(0, 8)} as completed.`)} Returning to ${activeWorkSession.code}.\n\n`,
              );
              attachedTask = undefined;
              continue;
            }

            case 'retry': {
              if (!activeWorkSession) {
                process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                continue;
              }
              const parts = rest ? rest.split(/\s+/u) : [];
              const key = parts[0];
              const newSpec = parts[1];
              if (!key) {
                process.stdout.write(
                  `${fmt.yellow('Usage: $retry <task-key> [kind:id[@model]]')}\n\n`,
                );
                continue;
              }
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const res = await withWorking((signal) =>
                app.sessionTasks.retryTask(activeWorkSession!.id, key, {
                  ...(newSpec ? { newBinding: parseBindingSpec(newSpec) } : {}),
                  permissionMode,
                  reasoningEffort,
                  signal,
                  callbacks: {
                    onTaskEvent: (_t, ev) => renderer.onEvent(ev),
                    onAskPermission,
                  },
                }),
              );
              renderer.flush();
              process.stdout.write(
                `${fmt.green(`✓ [${res.task.key ?? res.task.id.slice(0, 8)}] retry completed`)}\n\n`,
              );
              continue;
            }

            case 'logs': {
              if (!activeWorkSession) {
                process.stdout.write(`${fmt.yellow('Select a work session first.')}\n\n`);
                continue;
              }
              const key = rest.split(/\s+/u)[0] || undefined;
              const logs = app.sessionTasks.getLogs(activeWorkSession.id, key);
              process.stdout.write(
                logs.runs.length > 0
                  ? `${renderTable(
                      ['Run', 'Status', 'Agent', 'Model', 'Started'],
                      logs.runs.map((r) => [
                        r.id,
                        r.status,
                        r.agentRef,
                        r.model ?? '-',
                        r.startedAt.slice(0, 19),
                      ]),
                    )}\n\n`
                  : `${fmt.dim('(No runs recorded yet)')}\n\n`,
              );
              continue;
            }

            case 'preset':
            case 'presets': {
              const extracted = extractMutationScopeFlags(rest);
              const resolvedScope = resolveInteractiveMutationScope(app, extracted.scopeOpts, domain);
              const targetDomain =
                resolvedScope.scope.kind === 'domain' ? resolvedScope.scope.domain : domain;
              const tokens = extracted.tokens;
              const sub = (tokens[0] ?? 'list').toLowerCase();
              if (sub === 'help' || sub === '--help' || sub === '-h') {
                process.stdout.write(
                  `${fmt.cyan('Usage: $preset [list [--all] | use <name> [--global | --domain <slug>] | save <name> [--domains <csv>] | add <name> <spec> [--effort <level>] [--domains <csv>] | remove <name> | move <name> <pos> | next [--global | --domain <slug>]]')}\n\n`,
                );
              } else if (sub === 'list' || sub === 'ls') {
                const showAll = tokens.includes('--all') || tokens.includes('-a');
                const presets = showAll
                  ? app.agents.listAgentPresets()
                  : app.agents.listAgentPresets({ domainSlug: targetDomain.slug });
                const activeId = app.agents.getActiveAgentPresetId();
                if (presets.length === 0) {
                  process.stdout.write(
                    `${fmt.dim(
                      showAll
                        ? '(No presets saved — use $preset save <name> or $preset add <name> <spec> --effort <level>)'
                        : `(No presets available for domain '${targetDomain.slug}' — pass --all to view all domains or add one with $preset add)`,
                    )}\n\n`,
                  );
                } else {
                  process.stdout.write(
                    `${renderTable(
                      ['#', 'Preset', 'Agent + Model + Effort', 'Domains', 'Label'],
                      presets.map((p, idx) => [
                        String(idx + 1),
                        `${p.id === activeId ? '* ' : '  '}${p.id}`,
                        formatAgentPresetSpec(p),
                        p.domains && p.domains.length > 0 ? `[domains: ${p.domains.join(', ')}]` : '* (all)',
                        p.label ?? '-',
                      ]),
                    )}\n\n`,
                  );
                }
              } else if (sub === 'next' || sub === 'cycle') {
                const presets = app.agents.listAgentPresets({ domainSlug: targetDomain.slug });
                const next = getNextAgentPreset(presets, app.agents.getActiveAgentPresetId());
                if (!next) {
                  process.stdout.write(`${fmt.yellow(`No presets available for domain '${targetDomain.slug}'.`)}\n\n`);
                } else {
                  const activated = app.agents.activateAgentPreset(next.id, {
                    ...resolvedScope.scopeOpts,
                    permissionMode,
                  });
                  app.updateScopedPreferences(
                    {
                      reasoningEffort: next.reasoningEffort,
                      ...(resolvedScope.scope.kind === 'global' && next.binding.harnessKind !== 'acp'
                        ? { llmHarnessKind: next.binding.harnessKind }
                        : {}),
                    },
                    resolvedScope.scopeOpts,
                  );
                  if (activated.scope.kind === 'global' || activated.scope.domain.id === domain.id) {
                    bindingOverride = activated.binding;
                    bindingOverrideFromPreset = true;
                    activePresetOverrideId = next.id;
                    reasoningEffort = next.reasoningEffort;
                    domain = app.domains.getById(domain.id) ?? domain;
                  }
                  process.stdout.write(
                    `${fmt.green(`Active preset -> ${next.id}`)} (${formatAgentPresetSpec(next)}) ${fmt.dim(formatMutationScopeTag(activated.scope))}\n\n`,
                  );
                }
              } else if (sub === 'use' && tokens[1]) {
                const activated = app.agents.activateAgentPreset(tokens[1], {
                  ...resolvedScope.scopeOpts,
                  permissionMode,
                });
                app.updateScopedPreferences(
                  {
                    reasoningEffort: activated.preset.reasoningEffort,
                    ...(resolvedScope.scope.kind === 'global' &&
                    activated.preset.binding.harnessKind !== 'acp'
                      ? { llmHarnessKind: activated.preset.binding.harnessKind }
                      : {}),
                  },
                  resolvedScope.scopeOpts,
                );
                if (activated.scope.kind === 'global' || activated.scope.domain.id === domain.id) {
                  bindingOverride = activated.binding;
                  bindingOverrideFromPreset = true;
                  activePresetOverrideId = activated.preset.id;
                  reasoningEffort = activated.preset.reasoningEffort;
                  domain = app.domains.getById(domain.id) ?? domain;
                }
                process.stdout.write(
                  `${fmt.green(`Active preset -> ${activated.preset.id}`)} (${formatAgentPresetSpec(activated.preset)}) ${fmt.dim(formatMutationScopeTag(activated.scope))}\n\n`,
                );
              } else if (sub === 'save' && tokens[1]) {
                const domainsIdx = tokens.indexOf('--domains');
                const domainsOpt =
                  domainsIdx >= 0 && tokens[domainsIdx + 1] !== undefined
                    ? (() => {
                        const raw = tokens[domainsIdx + 1]!.trim();
                        if (!raw || raw.toLowerCase() === 'all' || raw.toLowerCase() === 'clear') {
                          return null;
                        }
                        return raw.split(',').map((d) => d.trim()).filter(Boolean);
                      })()
                    : undefined;
                const sessionBaseBinding = mainSession.binding ?? resolveReplMainBindingInfo().binding;
                const resolved = app.agents.resolveBinding({
                  domain,
                  ...(sessionBaseBinding ? { sessionBinding: sessionBaseBinding } : {}),
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  permissionModeOverride: permissionMode,
                });
                const effectiveDomains =
                  domainsOpt === null
                    ? undefined
                    : domainsOpt !== undefined
                      ? domainsOpt
                      : app.agents.getAgentPreset(tokens[1])?.domains;
                const allowedInCurrentDomain =
                  !effectiveDomains ||
                  effectiveDomains.length === 0 ||
                  effectiveDomains.some((d) => d.toLowerCase() === targetDomain.slug.toLowerCase());
                const saved = app.agents.saveAgentPreset({
                  id: tokens[1],
                  binding: resolved.binding,
                  reasoningEffort,
                  ...(domainsOpt !== undefined ? { domains: domainsOpt } : {}),
                  ...(allowedInCurrentDomain ? { domain: targetDomain } : {}),
                });
                let activatedScopeTag = '';
                if (allowedInCurrentDomain) {
                  const activated = app.agents.activateAgentPreset(saved.id, {
                    ...resolvedScope.scopeOpts,
                    permissionMode,
                  });
                  activatedScopeTag = ` ${formatMutationScopeTag(activated.scope)}`;
                  if (activated.scope.kind === 'global' || activated.scope.domain.id === domain.id) {
                    bindingOverrideFromPreset = true;
                    activePresetOverrideId = saved.id;
                    domain = app.domains.getById(domain.id) ?? domain;
                  }
                }
                const scopeTag =
                  saved.domains && saved.domains.length > 0
                    ? ` [domains: ${saved.domains.join(', ')}]`
                    : '';
                process.stdout.write(
                  `${fmt.green(`Saved preset '${saved.id}'`)} -> ${formatAgentPresetSpec(saved)}${scopeTag}${activatedScopeTag ? fmt.dim(activatedScopeTag) : ''}\n\n`,
                );
              } else if ((sub === 'add' || sub === 'set') && tokens[1] && tokens[2]) {
                const effortIdx = tokens.indexOf('--effort');
                const effort =
                  effortIdx >= 0 && tokens[effortIdx + 1]
                    ? parseReasoningEffortStrict(tokens[effortIdx + 1]!)
                    : reasoningEffort;
                const domainsIdx = tokens.indexOf('--domains');
                const domainsOpt =
                  domainsIdx >= 0 && tokens[domainsIdx + 1] !== undefined
                    ? (() => {
                        const raw = tokens[domainsIdx + 1]!.trim();
                        if (!raw || raw.toLowerCase() === 'all' || raw.toLowerCase() === 'clear') {
                          return null;
                        }
                        return raw.split(',').map((d) => d.trim()).filter(Boolean);
                      })()
                    : undefined;
                const parsed = parseBindingSpec(tokens[2]);
                const effectiveDomains =
                  domainsOpt === null
                    ? undefined
                    : domainsOpt !== undefined
                      ? domainsOpt
                      : app.agents.getAgentPreset(tokens[1])?.domains;
                const allowedInCurrentDomain =
                  !effectiveDomains ||
                  effectiveDomains.length === 0 ||
                  effectiveDomains.some((d) => d.toLowerCase() === domain.slug.toLowerCase());
                const saved = app.agents.saveAgentPreset({
                  id: tokens[1],
                  binding: parsed,
                  reasoningEffort: effort,
                  ...(domainsOpt !== undefined ? { domains: domainsOpt } : {}),
                  ...(allowedInCurrentDomain ? { domain } : {}),
                });
                const scopeTag =
                  saved.domains && saved.domains.length > 0
                    ? ` [domains: ${saved.domains.join(', ')}]`
                    : '';
                process.stdout.write(
                  `${fmt.green(`Saved preset '${saved.id}'`)} -> ${formatAgentPresetSpec(saved)}${scopeTag}\n\n`,
                );
              } else if ((sub === 'remove' || sub === 'rm' || sub === 'del') && tokens[1]) {
                const res = app.agents.removeAgentPreset(tokens[1]);
                process.stdout.write(
                  `${res.removed ? fmt.green(`Removed preset '${tokens[1]}'`) : fmt.yellow(`Preset '${tokens[1]}' not found`)}\n\n`,
                );
              } else if ((sub === 'move' || sub === 'mv') && tokens[1] && tokens[2]) {
                const updated = app.agents.moveAgentPreset(
                  tokens[1],
                  Number.parseInt(tokens[2], 10),
                );
                process.stdout.write(
                  `${fmt.green(`Reordered presets -> ${updated.presets.map((p, idx) => `${idx + 1}.${p.id}`).join('  ')}`)}\n\n`,
                );
              } else {
                const direct = app.agents.getAgentPreset(sub);
                if (direct && tokens.length === 1) {
                  const activated = app.agents.activateAgentPreset(direct.id, {
                    ...resolvedScope.scopeOpts,
                    permissionMode,
                  });
                  app.updateScopedPreferences(
                    {
                      reasoningEffort: direct.reasoningEffort,
                      ...(resolvedScope.scope.kind === 'global' &&
                      direct.binding.harnessKind !== 'acp'
                        ? { llmHarnessKind: direct.binding.harnessKind }
                        : {}),
                    },
                    resolvedScope.scopeOpts,
                  );
                  if (activated.scope.kind === 'global' || activated.scope.domain.id === domain.id) {
                    bindingOverride = activated.binding;
                    bindingOverrideFromPreset = true;
                    activePresetOverrideId = direct.id;
                    reasoningEffort = direct.reasoningEffort;
                    domain = app.domains.getById(domain.id) ?? domain;
                  }
                  process.stdout.write(
                    `${fmt.green(`Active preset -> ${direct.id}`)} (${formatAgentPresetSpec(direct)}) ${fmt.dim(formatMutationScopeTag(activated.scope))}\n\n`,
                  );
                } else {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $preset [list | use <id> [--global | --domain <slug>] | save <id> | add <id> <spec> [--effort <level>] | remove <id> | move <id> <pos> | next]')}\n\n`,
                  );
                }
              }
              continue;
            }

            case 'agents':
            case 'discover':
            case 'probe':
            case 'agent': {
              const tokens = rest ? rest.split(/\s+/u) : [];
              const sub =
                cmdName === 'agents'
                  ? 'list'
                  : cmdName === 'discover'
                    ? 'discover'
                    : cmdName === 'probe'
                      ? 'probe'
                      : (tokens[0] ?? 'list').toLowerCase();
              const subArg = cmdName === 'probe' ? tokens[0] : tokens[1];

              if (sub === 'help' || sub === '--help' || sub === '-h') {
                process.stdout.write(
                  `${fmt.cyan('Usage: $agent [list | discover | probe [native|pi|acp] | <native|pi|preset:<id>|<harness:id[@model]>|<acpAgentId>>]')}\n\n`,
                );
              } else if (sub === 'list' || sub === 'ls') {
                const settings = app.agents.getHarnixSettings();
                const providers = app.agents.listProviders();
                const acpEntries = Object.values(settings.acp.agents);
                process.stdout.write(`${fmt.bold('Default Harness:')} ${settings.defaultKind}\n`);
                process.stdout.write(
                  `${fmt.bold('Providers (native/pi):')} ${providers.map((p) => `${p.id}(${p.defaultModel})`).join(', ') || '(none)'}\n`,
                );
                process.stdout.write(
                  `${fmt.bold('ACP Agents:')} ${acpEntries.map((a) => `${a.id}${a.id === settings.acp.defaultAgentId ? '*' : ''}`).join(', ') || '(none — run $agent discover)'}\n\n`,
                );
              } else if (sub === 'discover') {
                const res = await withWorking(() => app.agents.discoverLocalAgents({ sync: true }));
                process.stdout.write(
                  `${fmt.green(`Synced ${res.syncedIds.length} local ACP agent(s):`)} ${res.syncedIds.join(', ') || '(none)'}\n\n`,
                );
              } else if (sub === 'probe') {
                if (subArg && subArg !== 'native' && subArg !== 'pi' && subArg !== 'acp') {
                  throw new Error(`Invalid harness kind '${subArg}'. Expected native, pi, or acp.`);
                }
                const kindArg = subArg as 'native' | 'pi' | 'acp' | undefined;
                const res = await withWorking(() =>
                  app.agents.probe({
                    ...(kindArg ? { kind: kindArg } : {}),
                    cwd: currentCwd(),
                  }),
                );
                process.stdout.write(
                  `${res.ok ? fmt.green('OK') : fmt.red('FAIL')} [${res.kind}] ${res.message}\n\n`,
                );
              } else {
                const resolved = app.agents.resolveBindingOrPresetSpec(rest, {
                  permissionMode,
                  domain,
                });
                if (resolved.preset) {
                  const activated = app.agents.activateAgentPreset(resolved.preset.id, {
                    domain,
                    permissionMode,
                  });
                  bindingOverride = resolved.binding;
                  bindingOverrideFromPreset = true;
                  activePresetOverrideId = resolved.preset.id;
                  reasoningEffort = resolved.preset.reasoningEffort;
                  app.updateScopedPreferences(
                    { reasoningEffort },
                    { domain },
                  );
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green(`Active preset -> ${resolved.preset.id}`)} (${formatAgentPresetSpec(resolved.preset)}) ${fmt.dim(formatMutationScopeTag(activated.scope))}\n\n`,
                  );
                } else {
                  bindingOverride = resolved.binding;
                  bindingOverrideFromPreset = false;
                  activePresetOverrideId = undefined;
                  process.stdout.write(
                    `${fmt.green(`Agent override set to ${formatBinding(bindingOverride)}`)}\n\n`,
                  );
                }
              }
              continue;
            }

            case 'output': {
              const res = applyOutputSettingCommand(app, outputMode, rest, domain);
              if (res.kind === 'invalid') {
                process.stdout.write(`${fmt.yellow(t('repl.outputUsage'))}\n\n`);
                continue;
              }
              if (res.scope.kind === 'global' || res.scope.domain.id === domain.id) {
                outputMode = res.outputMode;
                domain = app.domains.getById(domain.id) ?? domain;
              }
              process.stdout.write(
                `${fmt.green(t('repl.outputUpdated', { desc: formatOutputModeDescription(res.outputMode) }))} ${fmt.dim(res.scopeTag)}\n\n`,
              );
              continue;
            }

            case 'lang': {
              const res = applyLanguageSettingCommand(app, rest, options.language, domain);
              if (res.kind === 'show') {
                process.stdout.write(
                  `${fmt.cyan(formatLanguageStatus(res.info))} ${fmt.dim(res.scopeTag)}\n\n`,
                );
                continue;
              }
              if (res.kind === 'invalid') {
                process.stdout.write(`${fmt.yellow(t('lang.usage'))}\n\n`);
                continue;
              }
              if (res.scope.kind === 'domain' && res.scope.domain.id === domain.id) {
                domain = res.scope.domain;
              }
              process.stdout.write(
                `${fmt.green(
                  t('lang.updated', {
                    localeName: formatLocaleName(res.effectiveLocale, res.effectiveLocale),
                    pref: res.preference,
                  }),
                )} ${fmt.dim(res.scopeTag)}\n\n`,
              );
              continue;
            }

            case 'role':
            case 'roles': {
              const rawTokens = rest ? rest.split(/\s+/u).filter(Boolean) : [];
              const extracted = extractMutationScopeFromTokens(rawTokens);
              const resolvedScope = resolveInteractiveMutationScope(app, extracted.scopeOpts, domain);
              const targetDomain =
                resolvedScope.scope.kind === 'domain' ? resolvedScope.scope.domain : domain;
              const tokens = extracted.tokens;
              const sub = (tokens[0] ?? 'list').toLowerCase();
              const formatRoleChain = (r: ReturnType<typeof app.roles.getRoleView>): string =>
                r.configuredFallbacks.length > 0
                  ? `${r.effectiveLabel} -> ${r.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')}`
                  : r.effectiveLabel;
              if (sub === 'help' || sub === '--help' || sub === '-h') {
                process.stdout.write(
                  `${fmt.cyan('Usage: $role [list | show <role> | set <role> <spec|inherit> [--effort <level>] [--fallback <spec>...] | fallback <role> add|remove|clear|set ... | scenarios | scenario <list|set <scenario> <role|preset:id|harness:id[@model]> [--effort <level>]|reset <scenario|all>> | reset <role|all> | council [list|master|add|remove]] [--global | --domain <slug>]')}\n\n`,
                );
              } else if (sub === 'list' || sub === 'ls') {
                const roles = app.roles.listRoles(
                  resolvedScope.scope.kind === 'global' ? undefined : targetDomain,
                );
                process.stdout.write(
                  `${renderTable(
                    ['Role', 'Policy', 'Binding / Seats', 'Summary'],
                    roles.map((r) => [
                      `@${r.id}`,
                      r.permissionPolicy,
                      formatRoleChain(r),
                      r.spec.titleZh,
                    ]),
                  )}\n\n`,
                );
              } else if (sub === 'show') {
                const target = tokens[1];
                const readDomain = resolvedScope.scope.kind === 'global' ? undefined : targetDomain;
                const views = target
                  ? [app.roles.getRoleView(app.roles.requireRoleId(target), readDomain)]
                  : app.roles.listRoles(readDomain);
                for (const v of views) {
                  process.stdout.write(
                    `${fmt.bold(`@${v.id}`)} [${v.permissionPolicy}] ${formatRoleChain(v)}\n`,
                  );
                  if (v.configuredFallbacks.length > 0) {
                    process.stdout.write(
                      `  Fallbacks: ${v.configuredFallbacks.map((fb, idx) => `#${idx + 1} ${formatBinding(fb)}`).join(' -> ')}\n`,
                    );
                  }
                }
                process.stdout.write('\n');
              } else if (sub === 'set' && tokens[1] && tokens[2]) {
                let effort: ReasoningEffort | undefined;
                const fallbackSpecs: string[] = [];
                for (let i = 3; i < tokens.length; i += 1) {
                  const tok = tokens[i]!;
                  if (tok === '--effort' && tokens[i + 1]) {
                    effort = parseReasoningEffortStrict(tokens[i + 1]!);
                    i += 1;
                  } else if ((tok === '--fallback' || tok === '-f') && tokens[i + 1]) {
                    fallbackSpecs.push(tokens[i + 1]!);
                    i += 1;
                  }
                }
                const binding =
                  tokens[2].toLowerCase() === 'inherit'
                    ? null
                    : app.agents.resolveBindingOrPresetSpec(tokens[2], {
                        ...(effort ? { reasoningEffort: effort } : {}),
                      }).binding;
                const fallbacks =
                  fallbackSpecs.length > 0
                    ? fallbackSpecs.map((s) => app.agents.resolveBindingOrPresetSpec(s).binding)
                    : undefined;
                const updated = app.roles.setRoleBinding(tokens[1], binding, {
                  ...resolvedScope.scopeOpts,
                  ...(fallbacks !== undefined ? { fallbacks } : {}),
                });
                domain = app.domains.getById(domain.id) ?? domain;
                process.stdout.write(
                  `${fmt.green(`Role @${updated.id} -> ${formatRoleChain(updated)}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                );
              } else if (sub === 'fallback' || sub === 'fallbacks') {
                const fbActions = new Set(['add', 'remove', 'rm', 'clear', 'set', 'list', 'show']);
                const tok1 = tokens[1] ?? '';
                const tok2 = tokens[2] ?? '';
                const actionFirst = fbActions.has(tok1.toLowerCase());
                const action = (actionFirst ? tok1 : tok2 || 'show').toLowerCase();
                const roleArg = actionFirst ? tok2 : tok1;
                const extraArgs = tokens.slice(3);

                if (!roleArg) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $role fallback <role> <add <spec> | remove <index|spec> | clear | set <specs...>> [--global | --domain <slug>]')}\n\n`,
                  );
                } else if (action === 'add' && extraArgs[0]) {
                  const effortIdx = extraArgs.indexOf('--effort');
                  const effort =
                    effortIdx >= 0 && extraArgs[effortIdx + 1]
                      ? parseReasoningEffortStrict(extraArgs[effortIdx + 1]!)
                      : undefined;
                  const binding = app.agents.resolveBindingOrPresetSpec(extraArgs[0], {
                    ...(effort ? { reasoningEffort: effort } : {}),
                  }).binding;
                  const updated = app.roles.addRoleFallback(roleArg, binding, resolvedScope.scopeOpts);
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green(`Added fallback to @${updated.id} -> ${formatRoleChain(updated)}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                } else if ((action === 'remove' || action === 'rm') && extraArgs[0]) {
                  const res = app.roles.removeRoleFallback(
                    roleArg,
                    extraArgs[0],
                    resolvedScope.scopeOpts,
                  );
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${res.removed ? `${fmt.green(`Removed fallback from @${res.view.id} -> ${formatRoleChain(res.view)}`)} ${fmt.dim(resolvedScope.scopeTag)}` : fmt.yellow(`Fallback '${extraArgs[0]}' not found on @${res.view.id}`)}\n\n`,
                  );
                } else if (action === 'clear') {
                  const updated = app.roles.clearRoleFallbacks(roleArg, resolvedScope.scopeOpts);
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green(`Cleared fallbacks on @${updated.id} -> ${formatRoleChain(updated)}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                } else if (action === 'set' && extraArgs.length > 0) {
                  let effort: ReasoningEffort | undefined;
                  const specs: string[] = [];
                  for (let i = 0; i < extraArgs.length; i += 1) {
                    if (extraArgs[i] === '--effort' && extraArgs[i + 1]) {
                      effort = parseReasoningEffortStrict(extraArgs[i + 1]!);
                      i += 1;
                    } else {
                      specs.push(extraArgs[i]!);
                    }
                  }
                  const bindings =
                    specs.length === 1 &&
                    (specs[0]!.toLowerCase() === 'none' || specs[0]!.toLowerCase() === 'clear')
                      ? []
                      : specs.map(
                          (s) =>
                            app.agents.resolveBindingOrPresetSpec(s, {
                              ...(effort ? { reasoningEffort: effort } : {}),
                            }).binding,
                        );
                  const updated = app.roles.setRoleFallbacks(
                    roleArg,
                    bindings,
                    resolvedScope.scopeOpts,
                  );
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green(`Updated fallbacks for @${updated.id} -> ${formatRoleChain(updated)}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                } else if (action === 'list' || action === 'show') {
                  const view = app.roles.getRoleView(
                    app.roles.requireRoleId(roleArg),
                    resolvedScope.scope.kind === 'global' ? undefined : targetDomain,
                  );
                  process.stdout.write(
                    `${fmt.bold(`@${view.id}`)} ${formatRoleChain(view)}\n\n`,
                  );
                } else {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $role fallback <role> <add <spec> | remove <index|spec> | clear | set <specs...>> [--global | --domain <slug>]')}\n\n`,
                  );
                }
              } else if (sub === 'scenarios' || sub === 'scenario') {
                const action = sub === 'scenarios' ? 'list' : (tokens[1] ?? 'list').toLowerCase();
                if (action === 'list' || action === 'ls' || action === 'show') {
                  const scenarios = app.roles.listScenarios(
                    resolvedScope.scope.kind === 'global' ? undefined : targetDomain,
                  );
                  process.stdout.write(
                    `${renderTable(
                      ['Scenario', 'Target', 'Effective', 'Status', 'Policy', 'Summary'],
                      scenarios.map((s) => {
                        const target =
                          s.targetKind === 'preset'
                            ? s.presetMissing
                              ? `preset:${s.presetId} (MISSING)`
                              : `preset:${s.presetId}`
                            : s.targetKind === 'binding'
                              ? 'binding'
                              : `@${s.effectiveRole}`;
                        const effective = s.presetMissing
                          ? `${s.bindingLabel} (fallback @${s.defaultRole})`
                          : s.bindingLabel;
                        const status = s.presetMissing
                          ? 'missing→default'
                          : s.warning
                            ? 'invalid→default'
                            : !s.allowOverride
                              ? 'locked'
                              : s.overridden
                                ? s.targetKind
                                : 'default';
                        return [
                          s.id,
                          target,
                          effective,
                          status,
                          s.readonlyRequired ? 'RO' : 'RW',
                          s.spec.titleZh,
                        ];
                      }),
                    )}\n\n`,
                  );
                } else if (action === 'set' && tokens[2]) {
                  const { rawSpec, effort } = parseScenarioSetArgs(tokens.slice(3));
                  const scenarioId = parseLlmScenarioIdStrict(tokens[2]);
                  const target = app.roles.parseScenarioTargetSpec(rawSpec, {
                    scenarioId,
                    ...(effort ? { reasoningEffort: effort } : {}),
                  });
                  if (effort && target.kind !== 'binding') {
                    throw new Error(
                      '--effort only applies to direct binding targets (<native|pi|acp>:<target>[@model]).',
                    );
                  }
                  if (target.kind === 'binding') {
                    app.agents.resolveBinding({
                      domain: targetDomain,
                      overrideBinding: target.binding,
                      ...(BUILT_IN_SCENARIO_SPECS[scenarioId].readonlyRequired
                        ? { permissionModeOverride: 'readonly' as const }
                        : {}),
                    });
                  }
                  const updated = app.roles.setScenarioTarget(
                    scenarioId,
                    target,
                    resolvedScope.scopeOpts,
                  );
                  domain = app.domains.getById(domain.id) ?? domain;
                  const detail =
                    updated.targetKind === 'preset'
                      ? `preset:${updated.presetId} (${updated.bindingLabel})`
                      : updated.targetKind === 'binding'
                        ? `binding ${updated.bindingLabel}`
                        : `@${updated.effectiveRole}${updated.overridden ? ` (default @${updated.defaultRole})` : ' (default)'}`;
                  process.stdout.write(
                    `${fmt.green(`Scenario ${updated.id} -> ${detail}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                } else if (action === 'reset' && tokens[2]) {
                  if (tokens[2].toLowerCase() === 'all') {
                    app.roles.resetAllScenarioTargets(resolvedScope.scopeOpts);
                    domain = app.domains.getById(domain.id) ?? domain;
                    process.stdout.write(
                      `${fmt.green('Reset all scenario target overrides to defaults')} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                    );
                  } else {
                    const updated = app.roles.resetScenarioTarget(
                      tokens[2],
                      resolvedScope.scopeOpts,
                    );
                    domain = app.domains.getById(domain.id) ?? domain;
                    process.stdout.write(
                      `${fmt.green(`Reset scenario ${updated.id} -> @${updated.effectiveRole} (default)`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                    );
                  }
                } else {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $role scenario <list | set <scenario> <role|preset:<id>|<native|pi|acp>:<target>[@model]> [--effort <level>] | reset <scenario|all>> [--global | --domain <slug>]')}\n\n`,
                  );
                }
              } else if (sub === 'reset' && tokens[1]) {
                if (tokens[1].toLowerCase() === 'all') {
                  app.roles.resetAllRoles(resolvedScope.scopeOpts);
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green('Reset all roles to defaults')} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                } else {
                  const updated = app.roles.resetRole(tokens[1], resolvedScope.scopeOpts);
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green(`Reset @${updated.id} -> ${updated.effectiveLabel}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                }
              } else if (sub === 'council') {
                const action = (tokens[1] ?? 'list').toLowerCase();
                if (action === 'master' && tokens[2]) {
                  const binding =
                    tokens[2].toLowerCase() === 'inherit'
                      ? null
                      : app.agents.resolveBindingOrPresetSpec(tokens[2]).binding;
                  const updated = app.roles.setCouncilMaster(binding, resolvedScope.scopeOpts);
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green(`Council master -> ${updated.council?.effectiveMasterLabel ?? 'default'}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                } else if ((action === 'add' || action === 'add-seat') && tokens[2] && tokens[3]) {
                  const binding = app.agents.resolveBindingOrPresetSpec(tokens[3]).binding;
                  app.roles.setCouncilSeat(tokens[2], binding, resolvedScope.scopeOpts);
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green(`Added Council seat [${tokens[2]}] -> ${formatBinding(binding)}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                } else if ((action === 'remove' || action === 'rm') && tokens[2]) {
                  const res = app.roles.removeCouncilSeat(tokens[2], resolvedScope.scopeOpts);
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${res.removed ? `${fmt.green(`Removed seat '${tokens[2]}'`)} ${fmt.dim(resolvedScope.scopeTag)}` : fmt.yellow(`Seat '${tokens[2]}' not found`)}\n\n`,
                  );
                } else {
                  const view = app.roles.getRoleView(
                    'council',
                    resolvedScope.scope.kind === 'global' ? undefined : targetDomain,
                  );
                  const c = view.council!;
                  process.stdout.write(
                    `${fmt.bold(`Council (${c.activePreset})`)} master=${c.effectiveMasterLabel} ${fmt.dim(resolvedScope.scopeTag)}\n` +
                      (c.seats.length > 0
                        ? c.seats.map((s) => `  - [${s.name}] ${formatBinding(s.binding)}`).join('\n')
                        : '  (no seats configured)') +
                      '\n\n',
                  );
                }
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $role [list | show <role> | set <role> <spec|inherit> [--fallback <spec>...] | fallback <role> add|remove|clear|set ... | reset <role|all> | council [list|master|add|remove]] [--global | --domain <slug>]')}\n\n`,
                );
              }
              continue;
            }

            case 'kb': {
              const res = await executeKbSlashCommand(app, {
                domainSlug: domain.slug,
                cwd: currentCwd(),
                rest,
              });
              process.stdout.write(
                `${res.ok ? fmt.green(res.title) : fmt.yellow(res.title)}\n${res.body}\n\n`,
              );
              continue;
            }

            case 'mcp': {
              const res = await executeMcpSlashCommand(app, {
                domainSlug: domain.slug,
                rest,
              });
              process.stdout.write(
                `${res.ok ? fmt.green(res.title) : fmt.yellow(res.title)}\n${res.body}\n\n`,
              );
              continue;
            }

            case 'hook': {
              const res = await executeHookSlashCommand(app, { rest });
              process.stdout.write(
                `${res.ok ? fmt.green(res.title) : fmt.yellow(res.title)}\n${res.body}\n\n`,
              );
              continue;
            }

            case 'skill': {
              const res = executeSkillSlashCommand(app, { rest });
              process.stdout.write(
                `${res.ok ? fmt.green(res.title) : fmt.yellow(res.title)}\n${res.body}\n\n`,
              );
              continue;
            }

            case 'wrap': {
              const extracted = extractMutationScopeFlags(rest);
              const resolvedScope = resolveInteractiveMutationScope(app, extracted.scopeOpts, domain);
              const parsed = parsePostCompletionCommand(extracted.rest);
              if (parsed.kind === 'help') {
                process.stdout.write(
                  `${fmt.cyan('Usage: $wrap [check|memory|better|mb|all] [sessionCode] [:: <note>] | config | quick <on|off> --global | repo <owner/repo|show|none> --global | hook <action> [--skill ...] [--extra ...] --global')}\n\n`,
                );
                continue;
              }
              if (parsed.kind === 'config_show') {
                process.stdout.write(
                  `${fmt.bold('Post-Completion Workflows ($wrap)')}\n${formatPostCompletionConfigSummary(app.postCompletion.getConfig())}\n\n`,
                );
                continue;
              }
              if (
                parsed.kind === 'toggle_quick_actions' ||
                parsed.kind === 'set_issue_repo' ||
                parsed.kind === 'set_hook'
              ) {
                if (resolvedScope.scope.kind !== 'global') {
                  process.stdout.write(
                    `${fmt.yellow('Post-completion config ($wrap quick/repo/hook) is global-only; pass --global to update global defaults.')}\n\n`,
                  );
                  continue;
                }
                if (parsed.kind === 'toggle_quick_actions') {
                  const next = app.postCompletion.updateConfig({
                    showDoneQuickActions: parsed.enabled,
                  });
                  process.stdout.write(
                    `${fmt.green(`Done quick actions -> ${next.showDoneQuickActions ? 'on' : 'off'}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                  continue;
                }
                if (parsed.kind === 'set_issue_repo') {
                  const next = app.postCompletion.updateConfig({
                    issueRepo: parsed.issueRepo,
                  });
                  process.stdout.write(
                    `${fmt.green(`orc GitHub Issue repo -> ${next.issueRepo ?? 'off (local only)'}`)} ${fmt.dim(resolvedScope.scopeTag)}\n\n`,
                  );
                  continue;
                }
                const next = app.postCompletion.updateConfig({
                  hook: {
                    action: parsed.action,
                    ...(parsed.skillName !== undefined ? { skillName: parsed.skillName } : {}),
                    ...(parsed.extraInstructions !== undefined
                      ? { extraInstructions: parsed.extraInstructions }
                      : {}),
                  },
                });
                const spec = POST_COMPLETION_ACTION_SPECS[parsed.action];
                process.stdout.write(
                  `${fmt.green(`Updated local hook for $${spec.command}`)} ${fmt.dim(resolvedScope.scopeTag)}\n${formatPostCompletionConfigSummary(next)}\n\n`,
                );
                continue;
              }

              const actions = resolveParsedPostCompletionActions(parsed);
              const cmdText = formatPostCompletionActionsCommand(actions);
              const targetRef =
                parsed.sessionQuery ??
                activeWorkSession?.code ??
                app.workSessions
                  .listWorkSessions(domain.slug, false, { archived: 'exclude' })
                  .find((s) => s.status === 'done')?.code ??
                app.workSessions.listWorkSessions(domain.slug, false, { archived: 'exclude' })[0]
                  ?.code;
              if (!targetRef) {
                process.stdout.write(
                  `${fmt.yellow(`No work session found. Usage: $${cmdText} <sessionCode> [:: <note>]`)}\n\n`,
                );
                continue;
              }
              const dispatched = app.postCompletion.dispatch({
                sessionRef: targetRef,
                actions,
                domainSlug: domain.slug,
                ...(parsed.userNote ? { userNote: parsed.userNote } : {}),
                originSessionId: mainSession.id,
                permissionMode,
                reasoningEffort,
                outputMode,
                processControl: buildReplProcessControl(),
                ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                onAskPermission: () => onAskPermission,
              });
              const finished = await waitWorkSessionHandleWithStream(dispatched.handle);
              process.stdout.write(
                `${fmt.green(`Finished $${cmdText} on ${finished.session.code}`)} -> ${finished.session.status}\n\n`,
              );
              continue;
            }

            case 'review': {
              const extractedReview = extractMutationScopeFlags(rest);
              const resolvedReviewScope = resolveInteractiveMutationScope(
                app,
                extractedReview.scopeOpts,
                domain,
              );
              const parsed = parseReviewCommandArgs(extractedReview.rest);
              const baseCwd = currentCwd();

              if (parsed.action === 'help') {
                process.stdout.write(
                  `${fmt.cyan('Usage: $review [uncommitted|branch|commit <sha>|range <from>..<to>] [--engine builtin|acp] [--agent <spec>] [--save] | inspect | probe | prefs [...]')}\n\n`,
                );
                continue;
              }

              if (parsed.action === 'inspect') {
                const inspection = await app.review.inspect({
                  domainSlug: domain.slug,
                  cwd: parsed.cwd ?? baseCwd,
                });
                process.stdout.write(
                  [
                    `${fmt.bold(`Review Inspect · ${inspection.repoName}`)} (${inspection.gitRoot})`,
                    `  branch: ${inspection.branch} (default: ${inspection.defaultBranch}, compare: ${inspection.comparisonRef})`,
                    `  dirty: ${inspection.dirty ? `yes (${inspection.dirtyPaths.length} item(s))` : 'no'}`,
                    `  ahead: ${inspection.aheadOfDefault} commit(s)`,
                    `  guidelines: ${inspection.guidelines.length > 0 ? inspection.guidelines.join(', ') : '(none)'}`,
                    `  recommendation: ${fmt.cyan(inspection.recommendation)} — ${inspection.reason}`,
                  ].join('\n') + '\n\n',
                );
                continue;
              }

              if (parsed.action === 'probe') {
                const rawAgent = parsed.agentSpec?.trim();
                const acpAgentId = rawAgent?.startsWith('acp:') ? rawAgent.slice(4) : rawAgent;
                const caps = await app.review.probeAcpCapabilities({
                  domainSlug: domain.slug,
                  cwd: parsed.cwd ?? baseCwd,
                  ...(acpAgentId ? { acpAgentId } : {}),
                });
                if (caps.length === 0) {
                  process.stdout.write(
                    `${fmt.dim('No ACP agents configured. Run "$agent discover" first.')}\n\n`,
                  );
                } else {
                  process.stdout.write(
                    `${renderTable(
                      ['ACP Agent', 'Native Review', 'Commands', 'Source', 'Detail'],
                      caps.map((c) => [
                        c.acpAgentId,
                        c.supported ? 'yes' : 'no',
                        c.supportedCommands.join(', ') || '-',
                        c.discoverySource,
                        c.error ??
                          c.note ??
                          (c.advertisedCommands.length > 0
                            ? `advertised: ${c.advertisedCommands.join(', ')}`
                            : '-'),
                      ]),
                    )}\n\n`,
                  );
                }
                continue;
              }

              if (parsed.action === 'prefs') {
                if (parsed.subAction === 'reset') {
                  const res = app.review.resetScopedPreferences(resolvedReviewScope.scopeOpts);
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green('Reset review preferences to defaults.')} ${fmt.dim(formatMutationScopeTag(res.scope))}\n\n`,
                  );
                } else if (parsed.subAction === 'set') {
                  const res = app.review.updateScopedPreferences(
                    {
                      ...(parsed.defaultEngine !== undefined
                        ? { defaultEngine: parsed.defaultEngine }
                        : {}),
                      ...(parsed.saveByDefault !== undefined
                        ? { saveByDefault: parsed.saveByDefault }
                        : {}),
                    },
                    resolvedReviewScope.scopeOpts,
                  );
                  domain = app.domains.getById(domain.id) ?? domain;
                  process.stdout.write(
                    `${fmt.green(`Updated review prefs: defaultEngine=${res.preferences.defaultEngine ?? 'builtin (default)'} saveByDefault=${res.preferences.saveByDefault ? 'on' : 'off'}`)} ${fmt.dim(formatMutationScopeTag(res.scope))}\n\n`,
                  );
                } else {
                  const revPrefs =
                    resolvedReviewScope.scope.kind === 'domain'
                      ? app.review.getEffectivePreferences(resolvedReviewScope.scope.domain)
                      : app.review.getPreferences();
                  process.stdout.write(
                    `Review prefs: defaultEngine=${revPrefs.defaultEngine ?? 'builtin (default)'}  saveByDefault=${revPrefs.saveByDefault ? 'on' : 'off'} ${fmt.dim(resolvedReviewScope.scopeTag)}\n\n`,
                  );
                }
                continue;
              }

              let chosenMode: ReviewScopeMode | undefined = parsed.mode;
              const activeBinding =
                bindingOverride ?? attachedTask?.binding ?? mainSession.binding;
              const runOnce = async (modeOverride?: ReviewScopeMode) => {
                const renderer = createStreamRenderer({
                  ...(options.showThinking ? { showThinking: true } : {}),
                });
                const report = await withWorking((signal) =>
                  app.review.runReview({
                    domainSlug: domain.slug,
                    cwd: parsed.cwd ?? baseCwd,
                    ...(modeOverride ? { mode: modeOverride } : {}),
                    ...(parsed.commit ? { commit: parsed.commit } : {}),
                    ...(parsed.fromRef ? { fromRef: parsed.fromRef } : {}),
                    ...(parsed.toRef ? { toRef: parsed.toRef } : {}),
                    ...(parsed.exclude ? { exclude: parsed.exclude } : {}),
                    ...(parsed.engine ? { engine: parsed.engine } : {}),
                    ...(parsed.agentSpec ? { agentSpec: parsed.agentSpec } : {}),
                    ...(parsed.model ? { model: parsed.model } : {}),
                    reasoningEffort: parsed.effort ?? reasoningEffort,
                    ...(activeBinding ? { activeBinding } : {}),
                    ...(parsed.contextNote ? { contextNote: parsed.contextNote } : {}),
                    ...(parsed.save !== undefined ? { save: parsed.save } : {}),
                    ...(parsed.saveDir ? { saveDir: parsed.saveDir } : {}),
                    signal,
                    onEvent: renderer.onEvent,
                  }),
                );
                renderer.flush();
                if (renderer.hasWrittenText()) {
                  process.stdout.write('\n');
                }
                process.stdout.write(
                  parsed.full
                    ? renderReviewFullMarkdown(report)
                    : renderReviewSummaryMarkdown(report),
                );
                if (report.savedFiles) {
                  process.stdout.write(
                    `${fmt.green(`Saved review artifacts -> ${report.savedFiles.outDir}`)}\n`,
                  );
                }
                if (report.findings.length > 0) {
                  process.stdout.write(
                    `${fmt.dim('Read-only review complete. Use "$fix ..." to hand findings to a fix session.')}\n`,
                  );
                }
                process.stdout.write('\n');
              };

              try {
                await runOnce(chosenMode);
              } catch (err) {
                if (err instanceof ReviewDisambiguationError) {
                  process.stdout.write(`${fmt.yellow(err.message)}\n`);
                  const answer = (
                    await rl.question(
                      fmt.yellow(
                        '  Choose scope: [1] uncommitted / [2] default-branch / [q] cancel: ',
                      ),
                    )
                  )
                    .trim()
                    .toLowerCase();
                  if (answer === '1' || answer === 'u' || answer === 'uncommitted') {
                    chosenMode = 'uncommitted';
                    await runOnce(chosenMode);
                  } else if (
                    answer === '2' ||
                    answer === 'b' ||
                    answer === 'branch' ||
                    answer === 'default-branch'
                  ) {
                    chosenMode = 'default-branch';
                    await runOnce(chosenMode);
                  } else {
                    process.stdout.write(`${fmt.dim('Review cancelled.')}\n\n`);
                  }
                } else if (err instanceof ReviewEmptyScopeError) {
                  process.stdout.write(`${fmt.yellow(err.message)}\n\n`);
                } else {
                  throw err;
                }
              }
              continue;
            }

            case 'council': {
              if (!rest) {
                process.stdout.write(`${fmt.yellow('Usage: $council <question>')}\n\n`);
                continue;
              }
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const targetSessionId = activeWorkSession
                ? activeWorkSession.transcriptSessionId
                : mainSession.id;
              const res = await withWorking((signal) =>
                app.delegations.runCouncil(rest, {
                  domainSlug: domain.slug,
                  cwd: currentCwd(),
                  parentSessionId: targetSessionId,
                  persistToSessionId: targetSessionId,
                  displayInput: trimmed,
                  ...(activeWorkSession ? { workSessionId: activeWorkSession.id } : {}),
                  reasoningEffort,
                  outputMode,
                  injectWorkspaceContext,
                  isWorkspaceReadOnly: isActiveWorkSessionWriteGated,
                  signal,
                  onSeatFinish: (s) => {
                    process.stdout.write(
                      `${fmt.dim(`[seat:${s.name} ${s.status} ${s.bindingLabel} ${s.durationMs}ms]`)}\n`,
                    );
                  },
                  onMasterEvent: renderer.onEvent,
                }),
              );
              renderer.flush();
              if (!renderer.hasWrittenText() && res.content) {
                process.stdout.write(`${res.content}\n`);
              }
              for (const w of res.warnings)
                process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
              process.stdout.write(
                `${fmt.dim(`[council:${res.payload.preset} | master ${res.payload.masterLabel}]`)}\n\n`,
              );
              continue;
            }

            case 'worktree': {
              const extractedWt = extractMutationScopeFlags(rest);
              const resolvedWtScope = resolveInteractiveMutationScope(
                app,
                extractedWt.scopeOpts,
                domain,
              );
              const parsedWt = parseWorktreeSlashArgs(extractedWt.rest);
              if (parsedWt.action === 'usage') {
                out.write(
                  `${fmt.yellow(parsedWt.error ?? 'Usage: $worktree [status [session] | list | create [session] [--base <ref>] | clean [session] [--keep-branch] [--force] | prune | on | off] [--global | --domain <slug>]')}\n\n`,
                );
                continue;
              }
              if (parsedWt.action === 'mode') {
                app.worktrees.setPreferenceEnabled(parsedWt.enabled, resolvedWtScope.scopeOpts);
                domain = app.domains.getById(domain.id) ?? domain;
                const effective = app.worktrees.isAutoWorktreeEnabled(
                  resolvedWtScope.scope.kind === 'domain' ? resolvedWtScope.scope.domain : undefined,
                );
                const envOv = app.worktrees.getEnvOverride();
                out.write(
                  `${fmt.green(`Default auto-worktree set to ${parsedWt.enabled ? 'on' : 'off'}`)}${envOv !== undefined ? ` (effective: ${effective ? 'on' : 'off'} via ORC_WORKTREE)` : ''} ${fmt.dim(resolvedWtScope.scopeTag)}\n\n`,
                );
                continue;
              }
              if (parsedWt.action === 'list') {
                const overview = await app.worktrees.listDomainWorktrees({
                  domainSlug: domain.slug,
                  cwd: currentCwd(),
                });
                out.write(`${formatDomainWorktreesReport(overview)}\n\n`);
                continue;
              }
              if (parsedWt.action === 'prune') {
                const res = await app.worktrees.prune(currentCwd(), domain.slug);
                out.write(
                  `${res.ok ? fmt.green(res.message) : fmt.yellow(res.message)}${res.reconciledSessionCodes.length > 0 ? ` (reconciled: ${res.reconciledSessionCodes.join(', ')})` : ''}\n\n`,
                );
                continue;
              }
              if (parsedWt.action === 'status') {
                const targetRef = parsedWt.sessionRef ?? activeWorkSession?.id;
                if (!targetRef) {
                  const overview = await app.worktrees.listDomainWorktrees({
                    domainSlug: domain.slug,
                    cwd: currentCwd(),
                  });
                  out.write(`${formatDomainWorktreesReport(overview)}\n\n`);
                  continue;
                }
                const target = app.workSessions.resolveWorkSessionOrThrow(targetRef, {
                  domainSlug: domain.slug,
                  archived: 'all',
                });
                const inspected = await app.worktrees.inspectSessionWorktree(target.id);
                if (activeWorkSession?.id === inspected.session.id) {
                  activeWorkSession = inspected.session;
                }
                out.write(`${formatWorktreeInspectionReport(inspected)}\n\n`);
                continue;
              }
              if (parsedWt.action === 'create') {
                const targetRef = parsedWt.sessionRef ?? activeWorkSession?.id;
                if (!targetRef) {
                  out.write(
                    `${fmt.yellow('Select an active session or pass a session code: $worktree create <sessionCode> [--base <ref>]')}\n\n`,
                  );
                  continue;
                }
                const target = app.workSessions.resolveWorkSessionOrThrow(targetRef, {
                  domainSlug: domain.slug,
                });
                const res = await app.worktrees.ensureSessionWorktree(target.id, {
                  useWorktree: true,
                  recreateIfCleaned: true,
                  ...(parsedWt.baseRef ? { baseRef: parsedWt.baseRef } : {}),
                  ...(parsedWt.targetRepoCwd ? { targetRepoCwd: parsedWt.targetRepoCwd } : {}),
                  ...(parsedWt.branchName ? { branchName: parsedWt.branchName } : {}),
                });
                if (activeWorkSession?.id === res.session.id) activeWorkSession = res.session;
                if (res.worktree && (res.status === 'created' || res.status === 'reused')) {
                  out.write(
                    `${fmt.green(`${res.status === 'created' ? 'Created' : 'Reused'} worktree for ${res.session.code}`)}: ${formatSessionWorktreeLine(res.worktree)}\n\n`,
                  );
                } else {
                  out.write(
                    `${fmt.yellow(`Worktree ${res.status} for ${res.session.code}`)}${res.reason ? `: ${res.reason}` : ''}\n\n`,
                  );
                }
                continue;
              }
              if (parsedWt.action === 'clean') {
                const targetRef = parsedWt.sessionRef ?? activeWorkSession?.id;
                if (!targetRef) {
                  out.write(
                    `${fmt.yellow('Select an active session or pass a session code: $worktree clean <sessionCode> [--keep-branch] [--force]')}\n\n`,
                  );
                  continue;
                }
                const target = app.workSessions.resolveWorkSessionOrThrow(targetRef, {
                  domainSlug: domain.slug,
                  archived: 'all',
                });
                const res = await app.worktrees.cleanupSessionWorktree(target.id, {
                  deleteBranch: parsedWt.deleteBranch,
                  force: parsedWt.force,
                });
                if (activeWorkSession?.id === res.session.id) activeWorkSession = res.session;
                out.write(
                  `${res.result.ok ? fmt.green(res.result.message) : fmt.red(res.result.message)}\n\n`,
                );
                continue;
              }
              continue;
            }

            case 'orc': {
              const parsedOrc = parseOrcCommandArgs(rest);
              if (parsedOrc.kind === 'menu' || parsedOrc.kind === 'help') {
                out.write(
                  `${fmt.bold('Usage:')}\n` +
                    '  $orc <prompt>                                          Chat directly in Main session (general chat & orc MCP control)\n' +
                    '  $orc init [--gitignore | --no-gitignore | --dry-run]   Initialize workspace (.tmp/ & .worktrees/)\n' +
                    '  $orc config [section]                                  Inspect current orc configuration\n\n',
                );
                continue;
              }
              if (parsedOrc.kind === 'config') {
                const summary = await formatOrcConfigSummary(app, currentCwd(), parsedOrc.section);
                out.write(`${summary}\n\n`);
                continue;
              }
              if (parsedOrc.kind === 'init') {
                const cwd = currentCwd();
                let addToGitignore = parsedOrc.addToGitignore;
                if (!parsedOrc.dryRun && addToGitignore === undefined) {
                  const inspection = await app.workspace.inspectWorkspaceInit(cwd);
                  if (inspection.isGitRepo && inspection.missingGitignoreEntries.length > 0) {
                    const answer = (
                      await rl.question(
                        `${fmt.yellow(formatWorkspaceInitGitignorePrompt(inspection))} [Y/n]: `,
                      )
                    )
                      .trim()
                      .toLowerCase();
                    addToGitignore = !(answer === 'n' || answer === 'no');
                  } else {
                    addToGitignore = true;
                  }
                }
                const initRes = await app.workspace.initWorkspace(cwd, {
                  addToGitignore: addToGitignore ?? true,
                  ...(parsedOrc.dryRun ? { dryRun: true } : {}),
                });
                out.write(`${fmt.green(formatWorkspaceInitReport(initRes))}\n\n`);
                continue;
              }

              const resolvedForOrc = app.agents.resolveBinding({
                domain,
                ...(mainSession.binding ? { sessionBinding: mainSession.binding } : {}),
                ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                permissionModeOverride: permissionMode,
              });
              let acpMcpServers: readonly unknown[] | undefined;
              let acpEnvOverrides: Readonly<Record<string, string>> | undefined;
              if (resolvedForOrc.binding.harnessKind === 'acp') {
                try {
                  const ipc = await ensureReplIpcServer();
                  acpMcpServers = [ipc.buildMcpServerConfig(resolveOrcBinPath())];
                  acpEnvOverrides = ipc.buildEnvOverrides();
                } catch {
                  // Non-fatal fallback
                }
              }
              const wrappedInput = wrapOrcPromptForTurn(parsedOrc.prompt, {
                cwd: mainSession.cwd,
                domainSlug: domain.slug,
              });
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const result = await withWorking((signal) =>
                app.chat.sendMessage({
                  sessionId: mainSession.id,
                  input: wrappedInput,
                  displayInput: `$orc ${parsedOrc.prompt}`,
                  agentMode: 'main',
                  processControl: buildReplProcessControl(),
                  ...(acpMcpServers ? { mcpServers: acpMcpServers } : {}),
                  ...(acpEnvOverrides ? { extraEnvOverrides: acpEnvOverrides } : {}),
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  permissionMode,
                  ...(resolveReplMainEffectiveEffort()
                    ? { reasoningEffort: resolveReplMainEffectiveEffort()! }
                    : {}),
                  outputMode,
                  injectWorkspaceContext,
                  signal,
                  onEvent: renderer.onEvent,
                  onAskPermission,
                }),
              );
              renderer.flush();
              syncReplPrefsFromApp();
              mainSession = result.session;
              for (const w of result.warnings) {
                out.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
              }
              out.write(
                `${fmt.dim(`[orc | ${result.agentRef}${result.model ? `@${result.model}` : ''} | run ${result.runId}]`)}\n\n`,
              );
              continue;
            }

            default: {
              process.stdout.write(
                `${fmt.red(`Unknown command '$${cmdName}'.`)} Run ${fmt.cyan('$help')} to list available commands.\n\n`,
              );
              continue;
            }
          }
        }

        // Direct @council / @explorer / @oracle / @reviewer / @designer / @fixer invocations
        const roleInvocation = parseRoleInvocation(trimmed);
        if (roleInvocation && roleInvocation.roleId !== 'orchestrator' && roleInvocation.prompt) {
          const renderer = createStreamRenderer({
            ...(options.showThinking ? { showThinking: true } : {}),
          });
          const targetSessionId = activeWorkSession
            ? activeWorkSession.transcriptSessionId
            : mainSession.id;
          if (roleInvocation.roleId === 'council') {
            const res = await withWorking((signal) =>
              app.delegations.runCouncil(roleInvocation.prompt, {
                domainSlug: domain.slug,
                cwd: currentCwd(),
                parentSessionId: targetSessionId,
                persistToSessionId: targetSessionId,
                displayInput: trimmed,
                ...(activeWorkSession ? { workSessionId: activeWorkSession.id } : {}),
                reasoningEffort,
                outputMode,
                injectWorkspaceContext,
                isWorkspaceReadOnly: isActiveWorkSessionWriteGated,
                signal,
                ...(roleInvocation.preset ? { preset: roleInvocation.preset } : {}),
                onSeatFinish: (s) => {
                  process.stdout.write(
                    `${fmt.dim(`[seat:${s.name} ${s.status} ${s.bindingLabel} ${s.durationMs}ms]`)}\n`,
                  );
                },
                onMasterEvent: renderer.onEvent,
              }),
            );
            renderer.flush();
            if (!renderer.hasWrittenText() && res.content) {
              process.stdout.write(`${res.content}\n`);
            }
            for (const w of res.warnings)
              process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
            process.stdout.write(
              `${fmt.dim(`[council:${res.payload.preset} | master ${res.payload.masterLabel}]`)}\n\n`,
            );
          } else {
            const res = await withWorking((signal) =>
              app.delegations.runSpecialist(roleInvocation.roleId, roleInvocation.prompt, {
                domainSlug: domain.slug,
                cwd: currentCwd(),
                parentSessionId: targetSessionId,
                persistToSessionId: targetSessionId,
                displayInput: trimmed,
                ...(activeWorkSession ? { workSessionId: activeWorkSession.id } : {}),
                mode: 'direct',
                permissionMode,
                reasoningEffort,
                outputMode,
                injectWorkspaceContext,
                isWorkspaceReadOnly: isActiveWorkSessionWriteGated,
                signal,
                onEvent: renderer.onEvent,
                onAskPermission,
              }),
            );
            renderer.flush();
            if (!renderer.hasWrittenText() && res.content) {
              process.stdout.write(`${res.content}\n`);
            }
            for (const w of res.warnings)
              process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
            process.stdout.write(
              `${fmt.dim(`[@${roleInvocation.roleId} | ${res.bindingLabel}]`)}\n\n`,
            );
          }
          continue;
        }

        const parsedQpInput = parseQuickPromptInput(trimmed);
        if (parsedQpInput) {
          const expanded = app.quickPrompts.expand(parsedQpInput.name, parsedQpInput.rest);
          process.stdout.write(
            `${fmt.dim(`Expanded quick prompt '${QUICK_PROMPT_PREFIX}${expanded.item.name}'`)}\n`,
          );
          await runChatTurn(expanded.prompt);
          continue;
        }

        // Regular message routed to attached task worker, active WorkSession, or Main
        await runChatTurn(trimmed);
      } catch (err) {
        const isAbort =
          err instanceof Error &&
          (err.name === 'AbortError' || /\b(?:abort(?:ed)?|cancelled)\b/iu.test(err.message));
        if (!isAbort) {
          const parsedCmd = parseDollarCommand(trimmed);
          app.issueLog.recordRuntimeError({
            level: 'error',
            source: 'cli',
            code: parsedCmd ? 'CLI_COMMAND_FAILED' : 'REPL_TURN_FAILED',
            error: err,
            domainSlug: domain.slug,
            sessionId: currentSessionId(),
            ...(activeWorkSession
              ? { workSessionId: activeWorkSession.id, workSessionCode: activeWorkSession.code }
              : {}),
            ...(attachedTask?.key ? { taskKey: attachedTask.key } : {}),
            metadata: {
              ...(parsedCmd
                ? { command: parsedCmd.name, rawCommand: redactSensitiveText(trimmed).slice(0, 120) }
                : {}),
            },
          });
        }
        process.stdout.write(`${fmt.red(err instanceof Error ? err.message : String(err))}\n\n`);
      }
    }
  } finally {
    replClosed = true;
    disposeProcessErrorHooks();
    rl.off('SIGINT', handleSigint);
    process.off('SIGINT', handleSigint);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
    rl.close();
    app.workSessionRunner.setDefaultRuntimeProviders({});
    app.sessionTasks.setDefaultTaskMcpBridgeProvider(undefined);
    app.sessionTasks.setDefaultWorkSessionMcpBridgeProvider(undefined);
    replIpcServerStartPromise = undefined;
    if (replIpcServer) {
      const srv = replIpcServer;
      replIpcServer = undefined;
      await srv.close().catch(() => {});
    }
    await herdr.release();
  }
}

import readline from 'node:readline/promises';
import type { PermissionRequest } from 'harnix';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import {
  createHerdrAgentReporter,
  type HerdrAgentReporter,
} from '../adapters/herdr/herdr-reporter.js';
import { OrcIpcServer } from '../adapters/ipc/orc-ipc-server.js';
import type { OrcApp } from '../app/orc-app.js';
import {
  ReviewDisambiguationError,
  ReviewEmptyScopeError,
} from '../app/review-service.js';
import {
  formatDomainWrapupsList,
  formatTaskWrapupDetail,
} from '../app/sage-context.js';
import {
  formatDomainWorktreesReport,
  formatTaskWorktreeLine,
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
  parseLanguagePreference,
  setActiveLocale,
  toggleLocale,
  type LanguagePreference,
} from '../domain/i18n.js';
import {
  formatOutputModeDescription,
  parseOutputMode,
  toggleOutputMode,
} from '../domain/output-mode.js';
import { formatLanguageStatus, formatLocaleName, hasMessageKey, t } from '../i18n/index.js';
import {
  parseReviewCommandArgs,
  renderReviewFullMarkdown,
  renderReviewSummaryMarkdown,
  type ReviewScopeMode,
} from '../domain/review.js';
import { parseRoleInvocation } from '../domain/role-mentions.js';
import { parseRoleAssignReference } from '../domain/roles.js';
import {
  assessDangerousAction,
  extractSuggestedTaskTitle,
  formatAgentPresetSpec,
  formatBinding,
  formatTaskPolicyCompact,
  formatTaskPresetBadge,
  getNextAgentPreset,
  getTaskLaunchPreset,
  isTaskLaunchPresetCommand,
  isTaskWorkspaceWriteGated,
  parseBindingSpec,
  parseDangerousCategoryFromKind,
  parsePermissionModeStrict,
  parsePresetLaunchArgs,
  parseReasoningEffortStrict,
  parseTaskStatusStrict,
  parseTaskTierStrict,
  PERMISSION_MODES,
  REASONING_EFFORT_OPTIONS,
  type AgentBinding,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type Subtask,
  type Task,
  type TaskArchiveFilter,
  type TaskPreset,
} from '../domain/types.js';
import {
  formatOrcConfigSummary,
  isReadOnlyOrcSlashCommand,
} from '../plugins/orc-control-plugin.js';
import type { LiveOrcStateSnapshot, OrcProcessControlPort } from '../plugins/types.js';
import {
  getTuiOnlyCommandHint,
  parseDollarCommand,
} from './command-parity.js';
import { createStreamRenderer, fmt, renderTable } from './render.js';
import { resolveOrcBinPath } from './tui/app.js';
import {
  isTaskContextShorthandCommand,
  parseTaskContextResumeArgs,
  parseTaskPolicyArguments,
  stripOptionalLeadingSeparator,
} from './tui/commands.js';

export interface ReplOptions {
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly taskRef?: string;
  readonly subtaskKey?: string;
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
): InteractivePermissionPrompt {
  return async (request: PermissionRequest, inferredKind: string) => {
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

function renderSubtaskTable(subtasks: readonly Subtask[]): string {
  if (subtasks.length === 0) return fmt.dim(t('repl.noSubtasks'));
  return renderTable(
    [
      t('cli.col.key'),
      t('cli.col.status'),
      t('cli.col.depends'),
      t('cli.col.agentModel'),
      t('cli.col.title'),
    ],
    subtasks.map((s) => [
      s.key,
      s.status,
      s.dependsOn.join(',') || '-',
      formatBinding(s.binding),
      s.title.slice(0, 44),
    ]),
  );
}

export async function startChatRepl(app: OrcApp, options: ReplOptions = {}): Promise<void> {
  let domain = app.domains.resolve(options.domainSlug);
  let activeTask: Task | undefined = options.taskRef
    ? app.planner.getTask(options.taskRef)
    : undefined;
  if (activeTask) {
    const taskDomain = app.store.getDomainById(activeTask.domainId);
    if (taskDomain) domain = taskDomain;
  }

  let attachedSubtask: Subtask | undefined =
    activeTask && options.subtaskKey
      ? app.store.getSubtaskByKey(activeTask.id, options.subtaskKey)
      : undefined;

  let chatSession = options.sessionId
    ? app.chat.getSession(options.sessionId)
    : app.chat.getOrCreateLatestChatSession(domain, options.cwd);
  let bindingOverride = options.binding;
  const prefs = app.getUiPreferences();
  const initialActivePreset = !options.binding ? app.agents.getEffectiveActivePreset() : undefined;
  let permissionMode: PermissionMode = options.permissionMode ?? prefs.permissionMode;
  let reasoningEffort: ReasoningEffort =
    options.binding?.reasoningEffort ??
    initialActivePreset?.reasoningEffort ??
    prefs.reasoningEffort;
  let outputMode: OutputMode = options.outputMode ?? prefs.outputMode;
  let injectWorkspaceContext = prefs.injectWorkspaceContext;

  const out = options.output ?? process.stdout;
  const rl = readline.createInterface({
    input: options.input ?? process.stdin,
    output: out,
    terminal: options.input ? false : Boolean(process.stdin.isTTY),
  });

  let replIpcServer: OrcIpcServer | undefined;
  app.syncActiveLocale(options.language);
  const currentReplMode = (): 'chat' | 'orchestrator' | 'sage' => {
    if (activeTask) {
      return activeTask.policy.workflow === 'sage' ? 'sage' : 'orchestrator';
    }
    if (chatSession.kind === 'sage') return 'sage';
    if (chatSession.kind === 'orchestrator') return 'orchestrator';
    return 'chat';
  };
  const currentReplCwd = () => activeTask?.cwd ?? chatSession.cwd;
  const syncReplPrefsFromApp = () => {
    const prefs = app.getUiPreferences();
    permissionMode = prefs.permissionMode;
    reasoningEffort = prefs.reasoningEffort;
    outputMode = prefs.outputMode;
    const latestDomain = app.domains.getActive();
    if (latestDomain.id !== domain.id) {
      domain = latestDomain;
      if (!activeTask) {
        chatSession = app.chat.getOrCreateLatestChatSession(domain, options.cwd);
      }
    }
  };
  const buildReplProcessControl = (): OrcProcessControlPort => ({
    getState(): LiveOrcStateSnapshot {
      const scopeType = activeTask ? 'task' : 'session';
      const scopeId = activeTask ? activeTask.id : chatSession.id;
      const todoSnap = app.todos.getTree(scopeType, scopeId);
      let activeAgentLabel = '(unconfigured)';
      try {
        const resolved = app.agents.resolveBinding({
          domain,
          ...(attachedSubtask?.binding
            ? { subtaskBinding: attachedSubtask.binding }
            : chatSession.binding
              ? { sessionBinding: chatSession.binding }
              : {}),
          ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
          permissionModeOverride: permissionMode,
        });
        activeAgentLabel = formatBinding(resolved.binding);
      } catch {
        // leave unconfigured label
      }
      const activeMode = currentReplMode();
      return {
        workMode: activeMode,
        conversationMode: activeMode,
        domain: {
          id: domain.id,
          slug: domain.slug,
          name: domain.name,
          cwd: currentReplCwd(),
        },
        domains: app.domains.list().map((d) => ({
          slug: d.slug,
          name: d.name,
          isActive: d.slug === domain.slug,
        })),
        sessionId: currentSessionId(),
        sessionTitle: activeTask ? activeTask.title : chatSession.title,
        activeAgentLabel,
        permissionMode,
        reasoningEffort,
        outputMode,
        todosSummary: {
          scopeType,
          scopeId,
          total: todoSnap.summary.total,
          completed: todoSnap.summary.completed,
          inProgress: todoSnap.summary.inProgress,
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
    if (!replIpcServer) {
      replIpcServer = new OrcIpcServer({
        registry: app.plugins,
        getContext: () => ({
          mode: currentReplMode(),
          domainId: domain.id,
          domainSlug: domain.slug,
          sessionId: currentSessionId(),
          ...(activeTask ? { taskId: activeTask.id, taskCode: activeTask.code } : {}),
          ...(attachedSubtask ? { subtaskKey: attachedSubtask.key } : {}),
          cwd: currentReplCwd(),
          permissionMode,
          outputMode,
          processControl: buildReplProcessControl(),
          onAskPermission,
        }),
        onAskPermission: () => onAskPermission,
        getDangerGuard: () => app.getUiPreferences().dangerGuard,
      });
    }
    if (!replIpcServer.url) {
      await replIpcServer.start();
    }
    return replIpcServer;
  };

  const herdr = options.herdrReporter ?? createHerdrAgentReporter();
  const currentCwd = () => activeTask?.cwd ?? chatSession.cwd;
  const currentSessionId = () =>
    attachedSubtask?.sessionId ?? activeTask?.orchestratorSessionId ?? chatSession.id;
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

  const isActiveTaskWriteGated = (): boolean => {
    if (!activeTask) return false;
    const liveTask = app.store.getTaskById(activeTask.id);
    if (!liveTask) return false;
    const plan = app.store.getTaskPlan(liveTask.id, liveTask.activePlanVersion ?? undefined);
    return isTaskWorkspaceWriteGated(liveTask, { hasApprovedPlan: plan?.status === 'approved' });
  };

  const onAskPermission = createTerminalPermissionPrompt(rl, herdr);

  const printBanner = () => {
    const resolvedPreview = (() => {
      try {
        const r = app.agents.resolveBinding({
          domain,
          ...(attachedSubtask?.binding
            ? { subtaskBinding: attachedSubtask.binding }
            : chatSession.binding
              ? { sessionBinding: chatSession.binding }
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
      attachedSubtask && activeTask
        ? `subtask=${fmt.magenta(`${activeTask.code}/${attachedSubtask.key}`)}`
        : activeTask
          ? `task=${fmt.yellow(activeTask.code)}`
          : `session=${fmt.dim(chatSession.id)}`;

    process.stdout.write(
      `${fmt.bold('orc')} ${fmt.dim('v0.1.0')}  ` +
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
        '  $switch [chat|orchestrator|sage]              Switch work mode (Chat / Orchestrator / Sage)',
        '  $domain [list|use <slug>|new <slug> <name>]   Manage & switch domains',
        '  $session [list|all|use <id>|new [title]]      List, resume, or start sessions (aliases: $sessions, $use)',
        '  $new [title]                                  New session in current mode',
        '  $promote [title]                              Promote current chat into a structured task',
        '',
        fmt.bold(t('repl.help.secTask')),
        '  $ship <goal>                                  Quick launch: clear lightweight task (direct ship)',
        '  $shape <idea>                                 Quick launch: clarify intent & options first (write-gated)',
        '  $fix <symptom>                                Quick launch: root-cause diagnosis before fix + strict verify',
        '  $epic <goal>                                  Quick launch: formal 4-section plan approval + DAG workers',
        '  $research <topic>                             Quick launch: read-only investigation & findings report',
        '  $task [list|show|wrapup [query] [clear]|use|exit|new|bg|run|pause|resume|reply|complete|ack|inbox|digest|archive|unarchive|archives|cancel|rm|prune|rename|policy|status|auto]',
        '  $archive|$pause|$resume|$complete|$cancel|$rename|$show|$policy|$status|$ack  Current-task shorthands (active task context)',
        '  $inbox                                        List pending human-readable background task reports',
        '  $do [<code> <action|prompt>]                  Quickly dispose of a pending task handoff report',
        '  $digest [code|all] [:: <note>]                Digest pending task reports into Main Orchestrator session',
        '  $plan | $revise <feedback> | $approve | $split  Structured 4-section planning & DAG split',
        '',
        fmt.bold(t('repl.help.secSubtask')),
        '  $subtasks | $assign <key> <spec> | $run [c] | $attach <key> | $back | $done [summary] | $retry <key> [spec] | $logs [key]',
        '',
        fmt.bold(t('repl.help.secAgent')),
        '  $preset [list|use <id>|save <id>|add <id> <spec> [--effort <lvl>]|remove <id>|move <id> <pos>|next]',
        '  $agent [list|discover|probe [kind]|<preset|kind:id[@model]>]  Switch/inspect harnesses (aliases: $agents, $discover, $probe)',
        '  $model [list|<modelId>]                       Inspect or switch active model',
        '  $provider [list|use <id>|catalog [q]|senv [alias]|refresh|enable|disable|remove <id>]  Manage providers',
        '  $role [list|set <role> <preset|spec|inherit>|reset <role|all>|council ...]',
        '  $council <question> | @council <question>     Parallel multi-model consensus synthesis',
        '  $review [uncommitted|branch|commit <sha>|range <a..b>|inspect|probe|prefs] [--engine builtin|acp] [--agent <spec>] [--save]',
        '  @explorer / @oracle / @designer / @fixer <q>  Invoke a bound specialist role directly',
        '  $think [off|low|medium|high]                  Set or cycle reasoning effort',
        '  $permission [readonly|ask|auto|guard [on|off]] Switch tool permission mode or danger guard (default: on)',
        t('repl.help.outputLine'),
        t('repl.help.langLine'),
        '',
        fmt.bold('Workspace & System:'),
        '  $orc <prompt> | init [--no-gitignore] | config  Init workspace (.tmp/.worktrees) or manage orc via internal MCP',
        '  $worktree [status|list|create|clean|prune|on|off]  Manage task Git worktrees & default isolation',
        '  $context [list|on|off]                        Inspect workspace context/skills or toggle auto-injection',
        '  $prompt [template] [args] | $tpl:<name>       List or expand custom prompt templates (.orc/prompts/)',
        '  $doctor                                       Run workspace, credentials, ACP binary & skill diagnostics',
        '  $help | $exit                                 Help / Quit (Ctrl+C cancels active turn; double Ctrl+C exits)',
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
      process.stdout.write(`${fmt.dim('(No pending task handoffs to digest)')}\n\n`);
      return;
    }
    const orchSes = app.chat.getOrCreateOrchestratorSession(domain, options.cwd);
    const packet = app.handoffs.buildMainSessionDigestPrompt(targets, {
      ...(userNote ? { userNote } : {}),
    });
    const renderer = createStreamRenderer({
      ...(options.showThinking ? { showThinking: true } : {}),
    });
    const res = await withWorking((signal) =>
      app.chat.sendMessage({
        sessionId: orchSes.id,
        input: packet.input,
        displayInput: packet.displayInput,
        agentMode: 'orchestrator',
        disableAutoTaskCreate: true,
        permissionMode,
        reasoningEffort,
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
      { sessionId: orchSes.id, messageId: res.reply.id },
      domain.slug,
    );
    process.stdout.write(
      `${fmt.green(`Digested ${targets.length} handoff(s):`)} ${targets.map((h) => h.taskCode).join(', ')}\n\n`,
    );
  };

  const runChatTurn = async (promptText: string): Promise<void> => {
    const renderer = createStreamRenderer({
      ...(options.showThinking ? { showThinking: true } : {}),
    });
    const result = await withWorking((signal) =>
      attachedSubtask && activeTask
        ? app.orchestrator.chatWithSubtask(activeTask.id, attachedSubtask.key, promptText, {
            ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
            permissionMode,
            reasoningEffort,
            outputMode,
            signal,
            onEvent: renderer.onEvent,
            onAskPermission,
          })
        : app.chat.sendMessage({
            sessionId: activeTask ? activeTask.orchestratorSessionId : chatSession.id,
            input: promptText,
            agentMode: currentReplMode(),
            ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
            permissionMode,
            reasoningEffort,
            outputMode,
            injectWorkspaceContext,
            signal,
            onEvent: renderer.onEvent,
            onAskPermission,
          }),
    );
    renderer.flush();
    if (result.autoCreatedTask) {
      activeTask = result.activeTask ?? result.autoCreatedTask;
      process.stdout.write(
        `${fmt.cyan(`[auto-tracked ${result.autoCreatedTask.code} (${result.autoCreatedTask.tier} · ${formatTaskPolicyCompact(result.autoCreatedTask.policy)}): ${result.autoCreatedTask.title}]`)}\n`,
      );
    } else if (result.activeTask) {
      activeTask = result.activeTask;
    }
    if (!activeTask) chatSession = result.session;
    for (const w of result.warnings) {
      process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
    }
    process.stdout.write(
      `${fmt.dim(`[${result.agentRef}${result.model ? `@${result.model}` : ''} | run ${result.runId}]`)}\n\n`,
    );
  };

  const onSignal = () => {
    rl.close();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);

  herdr.start({
    sessionId: currentSessionId(),
    domainSlug: domain.slug,
    plain: true,
    resumed: Boolean(options.sessionId),
  });

  try {
    while (true) {
      syncHerdrSession();
      const ctxLabel =
        attachedSubtask && activeTask
          ? `${fmt.cyan(domain.slug)}:${fmt.magenta(`${activeTask.code}/${attachedSubtask.key}`)}`
          : activeTask
            ? `${fmt.cyan(domain.slug)}:${fmt.yellow(activeTask.code)}`
            : `${fmt.cyan(domain.slug)}${fmt.dim(':chat')}`;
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
          const { name: cmdName, rest } = dollar;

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

          if (isTaskLaunchPresetCommand(cmdName)) {
            const preset: TaskPreset = cmdName;
            const spec = getTaskLaunchPreset(preset);
            const parsed = parsePresetLaunchArgs(rest);
            if (!parsed) {
              process.stdout.write(`${fmt.yellow(spec.usage)}\n${fmt.dim(spec.description)}\n\n`);
              continue;
            }
            const renderer = createStreamRenderer({
              ...(options.showThinking ? { showThinking: true } : {}),
            });
            const handle = app.backgroundTasks.dispatchTaskTurn({
              domainSlug: domain.slug,
              preset,
              title: parsed.title,
              problem: parsed.problem,
              input: parsed.prompt,
              displayInput: parsed.prompt,
              ...(options.cwd ? { cwd: options.cwd } : {}),
              ...(parsed.useWorktree !== undefined ? { useWorktree: parsed.useWorktree } : {}),
              permissionMode,
              reasoningEffort,
              outputMode,
              injectWorkspaceContext,
              ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
              onEvent: (ev) => renderer.onEvent(ev),
              onAskPermission,
            });
            activeTask = handle.task;
            attachedSubtask = undefined;
            const badge = formatTaskPresetBadge(handle.task.policy, handle.task.status) ?? preset;
            process.stdout.write(
              `${fmt.green(`Launched $${preset} task ${handle.task.code}`)} [${badge} · ${handle.task.tier} · ${formatTaskPolicyCompact(handle.task.policy)}]: ${handle.task.title}\n`,
            );
            const finalTask = await withWorking((signal) => {
              const onAbort = () => {
                app.backgroundTasks.pauseOrCancelTask(handle.task.id, 'Cancelled via SIGINT');
              };
              signal.addEventListener('abort', onAbort, { once: true });
              return handle.promise.finally(() => signal.removeEventListener('abort', onAbort));
            });
            renderer.flush();
            activeTask = finalTask;
            process.stdout.write(`\n${fmt.dim(`Task ${finalTask.code} -> ${finalTask.status}`)}\n\n`);
            continue;
          }

          if (isTaskContextShorthandCommand(cmdName)) {
            if (!activeTask) {
              process.stdout.write(
                `${fmt.yellow(`'$${cmdName}' requires an active task context. Use '$task use <code|query>' or '$task ${cmdName}'.`)}\n\n`,
              );
              continue;
            }
            if (cmdName === 'archive') {
              const res = app.backgroundTasks.archiveTask(activeTask.id, rest || undefined);
              if (activeTask.id === res.task.id) {
                activeTask = undefined;
                attachedSubtask = undefined;
              }
              process.stdout.write(`${fmt.green(`Archived task ${res.task.code}`)}: ${res.task.title}\n\n`);
              continue;
            }
            if (cmdName === 'pause') {
              const res = app.backgroundTasks.pauseOrCancelTask(activeTask.id, rest || undefined);
              activeTask = res.task;
              const chk = app.checkpoints.getLatest(res.task.id);
              process.stdout.write(
                `${fmt.green(`Paused task ${res.task.code}`)}${chk ? ` (checkpoint v${chk.version} saved)` : ''}\n\n`,
              );
              continue;
            }
            if (cmdName === 'resume') {
              const parsed = parseTaskContextResumeArgs(rest);
              attachedSubtask = undefined;
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const resumed = app.backgroundTasks.dispatchResumeTask({
                taskRef: activeTask.id,
                ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
                ...(parsed.resetFailed ? { resetFailed: true } : {}),
                permissionMode,
                reasoningEffort,
                outputMode,
                ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                onAskPermission,
                onEvent: (ev) => renderer.onEvent(ev),
                onDirectEvent: (ev) => renderer.onEvent(ev),
                onSubtaskStart: (sub, agentRef, model) => {
                  process.stdout.write(
                    `\n${fmt.bold(`==> [${sub.key}] ${sub.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                  );
                },
                onSubtaskEvent: (_sub, ev) => renderer.onEvent(ev),
                onSubtaskFinish: (sub, warnings) => {
                  renderer.flush();
                  for (const w of warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                  process.stdout.write(`${fmt.green(`✓ [${sub.key}] completed`)}\n`);
                },
                onSubtaskError: (sub, err) => {
                  renderer.flush();
                  process.stdout.write(`${fmt.red(`✗ [${sub.key}] failed: ${err}`)}\n`);
                },
              });
              const finalTask = await withWorking((signal) => {
                const onAbort = () => {
                  app.backgroundTasks.pauseOrCancelTask(resumed.task.id, 'Cancelled via SIGINT');
                };
                signal.addEventListener('abort', onAbort, { once: true });
                return resumed.handle.promise.finally(() => signal.removeEventListener('abort', onAbort));
              });
              renderer.flush();
              activeTask = finalTask;
              process.stdout.write(
                `\n${fmt.bold(`Resumed ${finalTask.code} (${resumed.mode}) -> ${finalTask.status}`)}\n\n`,
              );
              continue;
            }
            if (cmdName === 'complete') {
              const summary = stripOptionalLeadingSeparator(rest);
              const completed = app.handoffs.completeTaskFromMain(activeTask.id, {
                ...(summary ? { verificationSummary: summary } : {}),
                actor: 'user',
              });
              activeTask = completed;
              process.stdout.write(`${fmt.green(`Completed task ${completed.code}`)}\n\n`);
              continue;
            }
            if (cmdName === 'cancel') {
              const res = app.backgroundTasks.cancelTask(activeTask.id, rest || undefined);
              activeTask = res.task;
              process.stdout.write(`${fmt.green(`Cancelled task ${res.task.code}`)}: ${res.task.title}\n\n`);
              continue;
            }
            if (cmdName === 'rename') {
              if (!rest) {
                process.stdout.write(`${fmt.yellow('Usage: $rename <new title>')}\n\n`);
                continue;
              }
              const renamed = app.planner.renameTask(activeTask.id, rest);
              activeTask = renamed;
              process.stdout.write(`${fmt.green(`Renamed ${renamed.code}`)} -> ${renamed.title}\n\n`);
              continue;
            }
            if (cmdName === 'show') {
              const ov = app.orchestrator.getOverview(activeTask.id);
              activeTask = ov.task;
              process.stdout.write(
                `${fmt.bold(`${ov.task.code}: ${ov.task.title}`)}  tier=${fmt.cyan(ov.task.tier)}  status=${fmt.yellow(ov.task.status)}  policy=${formatTaskPolicyCompact(ov.task.policy)}${ov.task.autoCreated ? ' [auto]' : ''}  cwd=${ov.task.cwd}\n` +
                  `allowed-next: ${ov.allowedNextStatuses.join(', ') || '(none)'}\n` +
                  `${fmt.dim(ov.task.problem)}\n\n`,
              );
              if (ov.plan) {
                process.stdout.write(
                  `${fmt.bold(`Plan v${ov.plan.version} (${ov.plan.status}):`)}\n${ov.plan.markdown}\n\n`,
                );
              }
              process.stdout.write(`${renderSubtaskTable(ov.subtasks)}\n\n`);
              continue;
            }
            if (cmdName === 'policy') {
              if (!rest) {
                process.stdout.write(
                  `${fmt.yellow('Usage: $policy <simple|medium|complex|tier=...|plan=...|exec=...|verify=...> [reason]')}\n\n`,
                );
                continue;
              }
              const { patch, reason } = parseTaskPolicyArguments(rest);
              activeTask = app.planner.updateTaskPolicy(activeTask.id, patch, {
                ...(reason ? { reason } : {}),
                actor: 'user',
              });
              process.stdout.write(
                `${fmt.green(`Updated ${activeTask.code}`)}: tier=${activeTask.tier} policy=${formatTaskPolicyCompact(activeTask.policy)}\n\n`,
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
              const res = app.planner.transitionTask(activeTask.id, parseTaskStatusStrict(targetRaw), {
                ...(reason ? { reason } : {}),
                actor: 'user',
              });
              activeTask = res.task;
              process.stdout.write(`${fmt.green(`Task ${activeTask.code} -> ${activeTask.status}`)}\n\n`);
              continue;
            }
            if (cmdName === 'ack') {
              const targets = app.handoffs.resolveHandoffsForAction(domain.slug, [activeTask.code]);
              if (targets.length === 0) {
                process.stdout.write(`${fmt.dim(`(No pending handoff for ${activeTask.code})`)}\n\n`);
              } else {
                app.handoffs.markDismissed(
                  targets.map((h) => h.id),
                  domain.slug,
                );
                process.stdout.write(`${fmt.green(`Marked handoff read:`)} ${activeTask.code}\n\n`);
              }
              continue;
            }
          }

          switch (cmdName) {
            case 'exit':
            case 'quit':
              return;

            case 'help':
              printHelp();
              continue;

            case 'domain': {
              const parts = rest ? rest.split(/\s+/u) : [];
              const sub = (parts[0] ?? 'list').toLowerCase();
              if (sub === 'list') {
                const list = app.domains.list();
                process.stdout.write(
                  `${renderTable(
                    ['Active', 'Slug', 'Name', 'Default Agent', 'Default CWD'],
                    list.map((d) => [
                      d.isActive ? '*' : '',
                      d.slug,
                      d.name,
                      formatBinding(d.defaultBinding),
                      d.defaultCwd ?? '-',
                    ]),
                  )}\n\n`,
                );
              } else if (sub === 'use' && parts[1]) {
                domain = app.domains.use(parts[1]);
                activeTask = undefined;
                attachedSubtask = undefined;
                chatSession = app.chat.getOrCreateLatestChatSession(domain, options.cwd);
                process.stdout.write(
                  `${fmt.green(`Switched to domain '${domain.slug}'`)} (session ${chatSession.id})\n\n`,
                );
              } else if (sub === 'new' && parts[1]) {
                const slug = parts[1];
                const name = parts.slice(2).join(' ') || slug;
                const created = app.domains.create({ slug, name });
                process.stdout.write(
                  `${fmt.green(`Created domain '${created.slug}'`)} (${created.name})\n\n`,
                );
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $domain [list | use <slug> | new <slug> <name>]')}\n\n`,
                );
              }
              continue;
            }

            case 'switch': {
              const target = rest.toLowerCase();
              const order = ['chat', 'orchestrator', 'sage'] as const;
              let nextMode: 'chat' | 'orchestrator' | 'sage';
              if (!target) {
                const cur = currentReplMode();
                nextMode = order[(order.indexOf(cur) + 1) % order.length]!;
              } else if (target === 'chat') {
                nextMode = 'chat';
              } else if (target === 'orchestrator' || target === 'orch' || target === 'task') {
                nextMode = 'orchestrator';
              } else if (target === 'sage') {
                nextMode = 'sage';
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $switch [chat | orchestrator | sage]')}\n\n`,
                );
                continue;
              }
              activeTask = undefined;
              attachedSubtask = undefined;
              chatSession =
                nextMode === 'sage'
                  ? app.chat.getOrCreateSageSession(domain, options.cwd)
                  : nextMode === 'orchestrator'
                    ? app.chat.getOrCreateOrchestratorSession(domain, options.cwd)
                    : app.chat.getOrCreateLatestChatSession(domain, options.cwd);
              app.updateUiPreferences({ workMode: nextMode });
              process.stdout.write(
                `${fmt.green(`Switched mode → ${nextMode}`)} (session ${chatSession.id}: ${chatSession.title})\n\n`,
              );
              continue;
            }

            case 'new': {
              const title = rest || undefined;
              const kind =
                chatSession.kind === 'sage'
                  ? 'sage'
                  : chatSession.kind === 'orchestrator'
                    ? 'orchestrator'
                    : 'chat';
              activeTask = undefined;
              attachedSubtask = undefined;
              chatSession =
                kind === 'sage'
                  ? app.chat.createSageSession({
                      domainSlug: domain.slug,
                      ...(title ? { title } : {}),
                      ...(bindingOverride ? { binding: bindingOverride } : {}),
                      ...(options.cwd ? { cwd: options.cwd } : {}),
                    })
                  : kind === 'orchestrator'
                    ? app.chat.createOrchestratorSession({
                        domainSlug: domain.slug,
                        ...(title ? { title } : {}),
                        ...(bindingOverride ? { binding: bindingOverride } : {}),
                        ...(options.cwd ? { cwd: options.cwd } : {}),
                      })
                    : app.chat.createChatSession({
                        domainSlug: domain.slug,
                        ...(title ? { title } : {}),
                        ...(bindingOverride ? { binding: bindingOverride } : {}),
                        ...(options.cwd ? { cwd: options.cwd } : {}),
                      });
              process.stdout.write(
                `${fmt.green(`Started new ${kind} session ${chatSession.id}`)}\n\n`,
              );
              continue;
            }

            case 'sessions':
            case 'use':
            case 'session': {
              const tokens = rest ? rest.split(/\s+/u) : [];
              const sub =
                cmdName === 'sessions'
                  ? 'list'
                  : cmdName === 'use'
                    ? 'use'
                    : (tokens[0] ?? 'list').toLowerCase();
              const arg =
                cmdName === 'use'
                  ? rest
                  : cmdName === 'sessions'
                    ? ''
                    : tokens.slice(1).join(' ').trim();
              if (sub === 'list' || sub === 'ls' || sub === 'all') {
                const showAll = sub === 'all' || arg === '--all';
                const sessions = showAll
                  ? [
                      ...app.chat.listSageSessions(domain.slug),
                      ...app.chat.listOrchestratorSessions(domain.slug),
                      ...app.chat.listChatSessions(domain.slug),
                    ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
                  : chatSession.kind === 'sage'
                    ? app.chat.listSageSessions(domain.slug)
                    : chatSession.kind === 'orchestrator'
                      ? app.chat.listOrchestratorSessions(domain.slug)
                      : app.chat.listChatSessions(domain.slug);
                process.stdout.write(
                  `${renderTable(
                    ['Current', 'Mode', 'ID', 'Title', 'Agent', 'Updated'],
                    sessions.map((s) => [
                      !activeTask && s.id === chatSession.id ? '*' : '',
                      s.kind,
                      s.id,
                      s.title.slice(0, 40),
                      formatBinding(s.binding),
                      s.updatedAt.slice(0, 19),
                    ]),
                  )}\n\n`,
                );
              } else if (sub === 'use' && arg) {
                chatSession = app.chat.getSession(arg);
                activeTask = undefined;
                attachedSubtask = undefined;
                if (
                  chatSession.kind === 'sage' ||
                  chatSession.kind === 'orchestrator' ||
                  chatSession.kind === 'chat'
                ) {
                  app.updateUiPreferences({ workMode: chatSession.kind });
                }
                process.stdout.write(
                  `${fmt.green(`Resumed ${chatSession.kind} session ${chatSession.id}`)} (${chatSession.title})\n\n`,
                );
              } else if (sub === 'new') {
                const kind =
                  chatSession.kind === 'sage'
                    ? 'sage'
                    : chatSession.kind === 'orchestrator'
                      ? 'orchestrator'
                      : 'chat';
                activeTask = undefined;
                attachedSubtask = undefined;
                chatSession =
                  kind === 'sage'
                    ? app.chat.createSageSession({
                        domainSlug: domain.slug,
                        ...(arg ? { title: arg } : {}),
                        ...(bindingOverride ? { binding: bindingOverride } : {}),
                        ...(options.cwd ? { cwd: options.cwd } : {}),
                      })
                    : kind === 'orchestrator'
                      ? app.chat.createOrchestratorSession({
                          domainSlug: domain.slug,
                          ...(arg ? { title: arg } : {}),
                          ...(bindingOverride ? { binding: bindingOverride } : {}),
                          ...(options.cwd ? { cwd: options.cwd } : {}),
                        })
                      : app.chat.createChatSession({
                          domainSlug: domain.slug,
                          ...(arg ? { title: arg } : {}),
                          ...(bindingOverride ? { binding: bindingOverride } : {}),
                          ...(options.cwd ? { cwd: options.cwd } : {}),
                        });
                process.stdout.write(
                  `${fmt.green(`Started new ${kind} session ${chatSession.id}`)}\n\n`,
                );
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $session [list | all | use <session-id> | new [title]]')}\n\n`,
                );
              }
              continue;
            }

            case 'permission':
            case 'perm': {
              const permTokens = rest ? rest.split(/\s+/u).filter(Boolean) : [];
              const permSub = (permTokens[0] ?? '').toLowerCase();
              if (permSub === 'guard') {
                const guardArg = (permTokens[1] ?? '').toLowerCase();
                const currentGuard = app.getUiPreferences().dangerGuard;
                if (guardArg === 'status' || guardArg === 'show') {
                  process.stdout.write(
                    `Dangerous-action guard: ${currentGuard ? fmt.green('on') : fmt.yellow('off')}\n\n`,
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
                    `${fmt.yellow('Usage: $permission guard [on | off | status]')}\n\n`,
                  );
                  continue;
                }
                app.updateUiPreferences({ dangerGuard: nextGuard });
                process.stdout.write(
                  `${nextGuard ? fmt.green('Dangerous-action guard set to on') : fmt.yellow('Dangerous-action guard set to off')}\n\n`,
                );
                continue;
              }
              if (!rest) {
                const nextIdx = (PERMISSION_MODES.indexOf(permissionMode) + 1) % PERMISSION_MODES.length;
                permissionMode = PERMISSION_MODES[nextIdx]!;
              } else {
                permissionMode = parsePermissionModeStrict(rest);
              }
              app.updateUiPreferences({ permissionMode });
              if (bindingOverride) {
                bindingOverride = { ...bindingOverride, permissionMode };
              }
              if (activeTask) {
                activeTask = app.planner.setTaskPermissionMode(activeTask.id, permissionMode);
              }
              process.stdout.write(`${fmt.green(`Permission mode set to ${permissionMode}`)}\n\n`);
              continue;
            }

            case 'think': {
              if (!rest) {
                const idx = REASONING_EFFORT_OPTIONS.findIndex((o) => o.value === reasoningEffort);
                reasoningEffort =
                  REASONING_EFFORT_OPTIONS[(idx + 1) % REASONING_EFFORT_OPTIONS.length]!.value;
              } else {
                reasoningEffort = parseReasoningEffortStrict(rest);
              }
              app.updateUiPreferences({ reasoningEffort });
              if (bindingOverride) {
                bindingOverride = { ...bindingOverride, reasoningEffort };
              }
              process.stdout.write(`${fmt.green(`Reasoning effort set to ${reasoningEffort}`)}\n\n`);
              continue;
            }

            case 'model': {
              const resolved = app.agents.resolveBinding({
                domain,
                ...(chatSession.binding ? { sessionBinding: chatSession.binding } : {}),
                ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                permissionModeOverride: permissionMode,
              });
              if (!rest || rest.toLowerCase() === 'list') {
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
                const nextModel = rest.trim();
                bindingOverride = {
                  ...resolved.binding,
                  model: nextModel,
                  permissionMode,
                };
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
                const activePreset = activePresetId ? app.agents.getAgentPreset(activePresetId) : undefined;
                if (activePreset && activePreset.binding.model && activePreset.binding.model !== nextModel) {
                  app.agents.setActiveAgentPresetId(null);
                }
                process.stdout.write(
                  `${fmt.green(`Active model -> ${formatBinding(bindingOverride)}`)}\n\n`,
                );
              }
              continue;
            }

            case 'senv':
            case 'provider': {
              const tokens = rest ? rest.split(/\s+/u) : [];
              const sub = cmdName === 'senv' ? 'senv' : (tokens[0] ?? 'list').toLowerCase();
              const subArgs = cmdName === 'senv' ? tokens : tokens.slice(1);
              if (sub === 'list' || sub === 'ls') {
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
              } else if (sub === 'use' && subArgs[0]) {
                const p = app.agents.useProvider(subArgs[0]);
                process.stdout.write(`${fmt.green(`Active provider -> ${p.id} (${p.defaultModel})`)}\n\n`);
              } else if (sub === 'catalog') {
                await app.agents.ensureCatalogLoaded(false);
                const query = subArgs.join(' ').trim();
                const entries = app.agents.listCatalogProviders(query ? { query } : undefined);
                process.stdout.write(
                  entries.length > 0
                    ? `${renderTable(
                        ['Catalog ID', 'Name', 'Kind', 'Models'],
                        entries.slice(0, 20).map((e) => [e.id, e.name.slice(0, 24), e.kind, String(e.models.length)]),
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
              const sub = (rest || 'list').toLowerCase();
              if (sub === 'on' || sub === 'off') {
                injectWorkspaceContext = sub === 'on';
                app.updateUiPreferences({ injectWorkspaceContext });
                process.stdout.write(
                  `${fmt.green(`Workspace context injection -> ${injectWorkspaceContext ? 'on' : 'off'}`)}\n\n`,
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

            case 'prompt': {
              if (!rest) {
                const ws = await app.workspace.inspect(currentCwd());
                if (ws.promptTemplates.length === 0) {
                  process.stdout.write(`${fmt.dim('(No prompt templates found in .orc/prompts/)')}\n\n`);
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
              process.stdout.write(`${fmt.dim(`Expanded prompt template '${expanded.template.name}'`)}\n`);
              await runChatTurn(expanded.prompt);
              continue;
            }

            case 'doctor': {
              let report: ReturnType<typeof app.diagnostics.inspect>;
              try {
                const ws = await app.workspace.inspect(currentCwd());
                report = app.diagnostics.inspect({
                  domain,
                  ...(chatSession.binding ? { sessionBinding: chatSession.binding } : {}),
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
                  `${fmt.green(`All checks passed (ready ACP: ${report.readyAcpCount}, providers: ${report.readyProviderCount}).`)}\n\n`,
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
                process.stdout.write('\n');
              }
              continue;
            }

            case 'promote': {
              const title = rest || undefined;
              activeTask = app.planner.promoteSessionToTask(chatSession.id, {
                ...(title ? { title } : {}),
                permissionMode,
                ...(bindingOverride ? { binding: bindingOverride } : {}),
              });
              const wtRes = await app.worktrees.ensureTaskWorktree(activeTask.id).catch(() => undefined);
              if (wtRes?.task) {
                activeTask = wtRes.task;
              }
              attachedSubtask = undefined;
              const wtLine = formatTaskWorktreeLine(activeTask.worktree);
              process.stdout.write(
                `${fmt.green(`Promoted chat to task ${activeTask.code}`)}: ${activeTask.title}\n` +
                  (wtLine ? `  worktree: ${fmt.cyan(wtLine)}\n` : '') +
                  `${fmt.dim('Next: run $plan to generate a structured 4-section plan.')}\n\n`,
              );
              continue;
            }

            case 'task': {
              const taskSpace = rest.indexOf(' ');
              const sub = (taskSpace >= 0 ? rest.slice(0, taskSpace) : rest).toLowerCase();
              const subRest = taskSpace >= 0 ? rest.slice(taskSpace + 1).trim() : '';

              if (!sub || sub === 'list') {
                const listFlags = subRest.toLowerCase();
                const archivedFilter: TaskArchiveFilter = listFlags.includes('--archived')
                  ? 'only'
                  : listFlags.includes('--all') || listFlags.includes('--include-archived')
                    ? 'all'
                    : 'exclude';
                const tasks = app.planner.listTasks(domain.slug, false, { archived: archivedFilter });
                process.stdout.write(
                  tasks.length > 0
                    ? `${renderTable(
                        ['Code', 'Tier', 'Status', 'Archived', 'Policy', 'Plan', 'Title'],
                        tasks.map((t) => [
                          activeTask?.id === t.id ? `* ${t.code}` : t.code,
                          t.tier,
                          t.status,
                          t.archivedAt ? t.archivedAt.slice(0, 16).replace('T', ' ') : '-',
                          formatTaskPolicyCompact(t.policy),
                          t.activePlanVersion ? `v${t.activePlanVersion}` : '-',
                          t.title.slice(0, 44),
                        ]),
                      )}\n\n`
                    : `${fmt.dim(archivedFilter === 'only' ? '(No archived tasks in this domain)' : '(No tasks in this domain — use $task new <title> :: <problem> or $promote)')}\n\n`,
                );
              } else if (sub === 'archive') {
                let target: Task | undefined;
                let reason: string | undefined;
                if (!subRest) {
                  target = activeTask;
                } else {
                  const sp = subRest.indexOf(' ');
                  const firstTok = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const tail = sp >= 0 ? subRest.slice(sp + 1).trim() : undefined;
                  const exact = app.store.getTaskByRef(firstTok);
                  if (exact) {
                    target = exact;
                    reason = tail || undefined;
                  } else {
                    target = app.planner.resolveTaskOrThrow(subRest, { domainSlug: domain.slug });
                  }
                }
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active task. Usage: $task archive [code|query] [reason]')}\n\n`,
                  );
                } else {
                  const res = app.backgroundTasks.archiveTask(target.id, reason);
                  if (activeTask?.id === res.task.id) {
                    activeTask = undefined;
                    attachedSubtask = undefined;
                  }
                  process.stdout.write(
                    `${fmt.green(`Archived task ${res.task.code}`)}: ${res.task.title}\n\n`,
                  );
                }
              } else if (sub === 'unarchive') {
                if (!subRest) {
                  process.stdout.write(`${fmt.yellow('Usage: $task unarchive <code|query>')}\n\n`);
                } else {
                  const target = app.planner.resolveTaskOrThrow(subRest, {
                    domainSlug: domain.slug,
                    archived: 'only',
                  });
                  const restored = app.backgroundTasks.unarchiveTask(target.id);
                  process.stdout.write(
                    `${fmt.green(`Unarchived task ${restored.code}`)}: ${restored.title}\n\n`,
                  );
                }
              } else if (sub === 'archives' || sub === 'archived') {
                const tasks = app.planner.listArchivedTasks(domain.slug);
                process.stdout.write(
                  tasks.length > 0
                    ? `${renderTable(
                        ['Code', 'Tier', 'Status', 'Archived', 'Title'],
                        tasks.map((t) => [
                          t.code,
                          t.tier,
                          t.status,
                          t.archivedAt ? t.archivedAt.slice(0, 16).replace('T', ' ') : '-',
                          t.title.slice(0, 48),
                        ]),
                      )}\n\n`
                    : `${fmt.dim('(No archived tasks in this domain)')}\n\n`,
                );
              } else if (sub === 'exit') {
                activeTask = undefined;
                attachedSubtask = undefined;
                process.stdout.write(
                  `${fmt.green(`Returned to general chat (${chatSession.id})`)}\n\n`,
                );
              } else if (sub === 'wrapup') {
                const wrapArg = subRest.trim();
                if (!wrapArg) {
                  if (activeTask) {
                    const record = app.store.getTaskWrapup(activeTask.id);
                    process.stdout.write(
                      record
                        ? `${formatTaskWrapupDetail(activeTask, record)}\n\n`
                        : `${fmt.dim(`(No wrap-up recorded for ${activeTask.code})`)}\n\n`,
                    );
                  } else {
                    const recent = app.store.listDomainTaskWrapups(domain.id, { limit: 15 });
                    process.stdout.write(`${formatDomainWrapupsList(recent)}\n\n`);
                  }
                } else if (wrapArg.toLowerCase() === 'clear') {
                  if (!activeTask) {
                    process.stdout.write(
                      `${fmt.yellow('Usage: $task wrapup <code|query> clear (or select an active task first).')}\n\n`,
                    );
                  } else {
                    const deleted = app.store.deleteTaskWrapup(activeTask.id);
                    process.stdout.write(
                      deleted
                        ? `${fmt.green(`Cleared wrap-up record for ${activeTask.code}`)}\n\n`
                        : `${fmt.dim(`(No wrap-up record to clear for ${activeTask.code})`)}\n\n`,
                    );
                  }
                } else {
                  const clearMatch = /^(.+?)\s+clear$/iu.exec(wrapArg);
                  const query = clearMatch?.[1] ? clearMatch[1].trim() : wrapArg;
                  const target = app.planner.resolveTaskOrThrow(query, {
                    domainSlug: domain.slug,
                    archived: 'all',
                  });
                  if (clearMatch) {
                    const deleted = app.store.deleteTaskWrapup(target.id);
                    process.stdout.write(
                      deleted
                        ? `${fmt.green(`Cleared wrap-up record for ${target.code}`)}\n\n`
                        : `${fmt.dim(`(No wrap-up record to clear for ${target.code})`)}\n\n`,
                    );
                  } else {
                    const record = app.store.getTaskWrapup(target.id);
                    process.stdout.write(
                      record
                        ? `${formatTaskWrapupDetail(target, record)}\n\n`
                        : `${fmt.dim(`(No wrap-up recorded for ${target.code})`)}\n\n`,
                    );
                  }
                }
              } else if (sub === 'show') {
                const target = subRest
                  ? app.planner.resolveTaskOrThrow(subRest, {
                      domainSlug: domain.slug,
                      archived: 'all',
                    })
                  : activeTask;
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active task selected. Use $task use <code|query>.')}\n\n`,
                  );
                } else {
                  const ov = app.orchestrator.getOverview(target.id);
                  if (activeTask?.id === ov.task.id) {
                    activeTask = ov.task;
                  }
                  const wtLine = formatTaskWorktreeLine(ov.task.worktree);
                  process.stdout.write(
                    `${fmt.bold(`${ov.task.code}: ${ov.task.title}`)}  tier=${fmt.cyan(ov.task.tier)}  status=${fmt.yellow(ov.task.status)}  policy=${formatTaskPolicyCompact(ov.task.policy)}${ov.task.autoCreated ? ' [auto]' : ''}  cwd=${ov.task.cwd}\n` +
                      (wtLine ? `worktree: ${fmt.cyan(wtLine)}\n` : '') +
                      `allowed-next: ${ov.allowedNextStatuses.join(', ') || '(none)'}\n` +
                      `${fmt.dim(ov.task.problem)}\n\n`,
                  );
                  if (ov.plan) {
                    process.stdout.write(
                      `${fmt.bold(`Plan v${ov.plan.version} (${ov.plan.status}):`)}\n${ov.plan.markdown}\n\n`,
                    );
                  }
                  process.stdout.write(`${renderSubtaskTable(ov.subtasks)}\n\n`);
                }
              } else if (sub === 'auto') {
                const arg = subRest.toLowerCase();
                if (!arg) {
                  const enabled = app.getUiPreferences().autoTrackOrchestratorTasks;
                  process.stdout.write(
                    `Orchestrator auto task tracking: ${enabled ? fmt.green('on') : fmt.yellow('off')}\n\n`,
                  );
                } else if (arg === 'on' || arg === 'off') {
                  const next = app.updateUiPreferences({ autoTrackOrchestratorTasks: arg === 'on' });
                  process.stdout.write(
                    `${fmt.green(`Orchestrator auto task tracking set to ${next.autoTrackOrchestratorTasks ? 'on' : 'off'}`)}\n\n`,
                  );
                } else {
                  process.stdout.write(`${fmt.yellow('Usage: $task auto [on|off]')}\n\n`);
                }
              } else if (sub === 'policy') {
                if (!activeTask) {
                  process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                } else if (!subRest) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $task policy <simple|medium|complex|tier=...|plan=...|exec=...|verify=...> [reason]')}\n\n`,
                  );
                } else {
                  const { patch, reason } = parseTaskPolicyArguments(subRest);
                  activeTask = app.planner.updateTaskPolicy(activeTask.id, patch, {
                    ...(reason ? { reason } : {}),
                    actor: 'user',
                  });
                  process.stdout.write(
                    `${fmt.green(`Updated ${activeTask.code}`)}: tier=${activeTask.tier} policy=${formatTaskPolicyCompact(activeTask.policy)}\n\n`,
                  );
                }
              } else if (sub === 'status' || sub === 'transition') {
                if (!activeTask) {
                  process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                } else if (!subRest) {
                  process.stdout.write(`${fmt.yellow('Usage: $task status <nextStatus> [reason]')}\n\n`);
                } else {
                  const sp = subRest.indexOf(' ');
                  const targetRaw = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const reason = sp >= 0 ? subRest.slice(sp + 1).trim() : undefined;
                  const res = app.planner.transitionTask(
                    activeTask.id,
                    parseTaskStatusStrict(targetRaw),
                    {
                      ...(reason ? { reason } : {}),
                      actor: 'user',
                    },
                  );
                  activeTask = res.task;
                  process.stdout.write(
                    `${fmt.green(`Task ${activeTask.code} -> ${activeTask.status}`)}\n\n`,
                  );
                }
              } else if (sub === 'inbox') {
                const pending = app.handoffs.listPending(domain.slug);
                if (pending.length === 0) {
                  process.stdout.write(`${fmt.dim('(No pending task handoffs)')}\n\n`);
                } else {
                  for (const h of pending) {
                    process.stdout.write(
                      `${fmt.bold(`${h.taskCode} [${h.currentTaskStatus}] ${h.taskTitle}`)} ${fmt.dim(`(${h.summarySource})`)}\n${h.summaryMarkdown}\n\n`,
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
                  process.stdout.write(`${fmt.dim('(No pending task handoffs to acknowledge)')}\n\n`);
                } else {
                  app.handoffs.markDismissed(
                    targets.map((h) => h.id),
                    domain.slug,
                  );
                  process.stdout.write(
                    `${fmt.green(`Marked ${targets.length} handoff(s) read:`)} ${targets.map((h) => h.taskCode).join(', ')}\n\n`,
                  );
                }
              } else if (sub === 'reply') {
                const sepIdx = subRest.indexOf('::');
                const sp = subRest.indexOf(' ');
                const targetQuery =
                  sepIdx >= 0 ? subRest.slice(0, sepIdx).trim() : sp >= 0 ? subRest.slice(0, sp).trim() : '';
                const followUpPrompt =
                  sepIdx >= 0
                    ? subRest.slice(sepIdx + 2).trim()
                    : sp >= 0
                      ? subRest.slice(sp + 1).trim()
                      : '';
                if (!targetQuery || !followUpPrompt) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $task reply <code|query> [::] <follow-up prompt>')}\n\n`,
                  );
                } else {
                  const target = app.planner.resolveTaskOrThrow(targetQuery, {
                    domainSlug: domain.slug,
                  });
                  const renderer = createStreamRenderer({
                    ...(options.showThinking ? { showThinking: true } : {}),
                  });
                  const handle = app.backgroundTasks.dispatchTaskTurn({
                    taskRef: target.id,
                    input: followUpPrompt,
                    displayInput: followUpPrompt,
                    permissionMode,
                    reasoningEffort,
                    outputMode,
                    ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    onEvent: (ev) => renderer.onEvent(ev),
                    onAskPermission,
                  });
                  const finished = await withWorking((signal) => {
                    const onAbort = () => {
                      app.backgroundTasks.pauseOrCancelTask(handle.task.id, 'Cancelled via SIGINT');
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                    return handle.promise.finally(() => signal.removeEventListener('abort', onAbort));
                  });
                  renderer.flush();
                  process.stdout.write(
                    `\n${fmt.green(`Replied to ${finished.code}`)} -> ${finished.status}\n\n`,
                  );
                }
              } else if (sub === 'bg') {
                let bgBody = subRest;
                let bgUseWorktree: boolean | undefined;
                let bgBaseRef: string | undefined;
                while (bgBody.startsWith('--')) {
                  const wtFlag = /^(--no-worktree|--worktree)(?:\s+|$)/u.exec(bgBody);
                  if (wtFlag?.[1]) {
                    bgUseWorktree = wtFlag[1] === '--worktree';
                    bgBody = bgBody.slice(wtFlag[0].length).trim();
                    continue;
                  }
                  const baseFlag = /^--base\s+(\S+)(?:\s+|$)/u.exec(bgBody);
                  if (baseFlag?.[1]) {
                    bgBaseRef = baseFlag[1];
                    bgBody = bgBody.slice(baseFlag[0].length).trim();
                    continue;
                  }
                  break;
                }
                if (!bgBody) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $task bg [--no-worktree|--worktree] [--base <ref>] <prompt>')}\n\n`,
                  );
                } else {
                  const renderer = createStreamRenderer({
                    ...(options.showThinking ? { showThinking: true } : {}),
                  });
                  const handle = app.backgroundTasks.dispatchTaskTurn({
                    domainSlug: domain.slug,
                    title: extractSuggestedTaskTitle(bgBody),
                    problem: bgBody,
                    input: bgBody,
                    displayInput: bgBody,
                    ...(options.cwd ? { cwd: options.cwd } : {}),
                    ...(bgUseWorktree !== undefined ? { useWorktree: bgUseWorktree } : {}),
                    ...(bgBaseRef ? { baseRef: bgBaseRef } : {}),
                    permissionMode,
                    reasoningEffort,
                    outputMode,
                    injectWorkspaceContext,
                    ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    onEvent: (ev) => renderer.onEvent(ev),
                    onAskPermission,
                  });
                  process.stdout.write(
                    `${fmt.green(`Dispatched task ${handle.task.code}`)}: ${handle.task.title}\n`,
                  );
                  const finished = await withWorking((signal) => {
                    const onAbort = () => {
                      app.backgroundTasks.pauseOrCancelTask(handle.task.id, 'Cancelled via SIGINT');
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                    return handle.promise.finally(() => signal.removeEventListener('abort', onAbort));
                  });
                  renderer.flush();
                  process.stdout.write(
                    `\n${fmt.dim(`Task ${finished.code} -> ${finished.status}`)}\n\n`,
                  );
                }
              } else if (sub === 'complete') {
                let target: Task | undefined = activeTask;
                let summary: string | undefined;
                if (subRest) {
                  const sepIdx = subRest.indexOf('::');
                  const headPart = (sepIdx >= 0 ? subRest.slice(0, sepIdx) : subRest).trim();
                  const sepSummary =
                    sepIdx >= 0 ? subRest.slice(sepIdx + 2).trim() || undefined : undefined;
                  const sp = headPart.indexOf(' ');
                  const firstTok = sp >= 0 ? headPart.slice(0, sp) : headPart;
                  const restAfter = sp >= 0 ? headPart.slice(sp + 1).trim() || undefined : undefined;
                  const exact = app.store.getTaskByRef(firstTok);
                  if (exact) {
                    target = exact;
                    summary = sepSummary ?? restAfter;
                  } else if (sepIdx >= 0 && headPart) {
                    target = app.planner.resolveTaskOrThrow(headPart, { domainSlug: domain.slug });
                    summary = sepSummary;
                  } else if (activeTask) {
                    target = activeTask;
                    summary = subRest;
                  } else {
                    target = app.planner.resolveTaskOrThrow(subRest, { domainSlug: domain.slug });
                  }
                }
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active task. Usage: $task complete [code|query] [:: <summary>]')}\n\n`,
                  );
                } else {
                  const completed = app.handoffs.completeTaskFromMain(target.id, {
                    ...(summary ? { verificationSummary: summary } : {}),
                    actor: 'user',
                  });
                  if (activeTask?.id === completed.id) {
                    activeTask = completed;
                  }
                  process.stdout.write(`${fmt.green(`Completed task ${completed.code}`)}\n\n`);
                }
              } else if (sub === 'pause') {
                let target: Task | undefined;
                let reason: string | undefined;
                if (!subRest) {
                  target = activeTask;
                } else {
                  const sp = subRest.indexOf(' ');
                  const firstTok = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const tail = sp >= 0 ? subRest.slice(sp + 1).trim() : undefined;
                  const exact = app.store.getTaskByRef(firstTok);
                  if (exact) {
                    target = exact;
                    reason = tail || undefined;
                  } else if (activeTask) {
                    target = activeTask;
                    reason = subRest;
                  } else {
                    target = app.planner.resolveTaskOrThrow(subRest, { domainSlug: domain.slug });
                  }
                }
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active task. Usage: $task pause [code|query] [reason]')}\n\n`,
                  );
                } else {
                  const res = app.backgroundTasks.pauseOrCancelTask(target.id, reason);
                  if (activeTask?.id === res.task.id) {
                    activeTask = res.task;
                  }
                  const chk = app.checkpoints.getLatest(res.task.id);
                  process.stdout.write(
                    `${fmt.green(`Paused task ${res.task.code}`)}${chk ? ` (checkpoint v${chk.version} saved)` : ''}\n\n`,
                  );
                }
              } else if (sub === 'resume') {
                const sepIdx = subRest.indexOf('::');
                let head = (sepIdx >= 0 ? subRest.slice(0, sepIdx) : subRest).trim();
                const resumePrompt =
                  sepIdx >= 0 ? subRest.slice(sepIdx + 2).trim() || undefined : undefined;
                const retryFailed = /(?:^|\s)--retry-failed(?:\s|$)/u.test(head);
                if (retryFailed) {
                  head = head.replace(/(?:^|\s)--retry-failed(?:\s|$)/gu, ' ').trim();
                }
                const target = head
                  ? app.planner.resolveTaskOrThrow(head, {
                      domainSlug: domain.slug,
                      archived: 'all',
                    })
                  : activeTask;
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active task. Usage: $task resume [code|query] [:: <note>]')}\n\n`,
                  );
                } else {
                  activeTask = target;
                  attachedSubtask = undefined;
                  const renderer = createStreamRenderer({
                    ...(options.showThinking ? { showThinking: true } : {}),
                  });
                  const resumed = app.backgroundTasks.dispatchResumeTask({
                    taskRef: target.id,
                    ...(resumePrompt ? { prompt: resumePrompt } : {}),
                    ...(retryFailed ? { resetFailed: true } : {}),
                    permissionMode,
                    reasoningEffort,
                    outputMode,
                    ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                    onAskPermission,
                    onEvent: (ev) => renderer.onEvent(ev),
                    onDirectEvent: (ev) => renderer.onEvent(ev),
                    onSubtaskStart: (s, agentRef, model) => {
                      process.stdout.write(
                        `\n${fmt.bold(`==> [${s.key}] ${s.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                      );
                    },
                    onSubtaskEvent: (_s, ev) => renderer.onEvent(ev),
                    onSubtaskFinish: (s, warnings) => {
                      renderer.flush();
                      for (const w of warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                      process.stdout.write(`${fmt.green(`✓ [${s.key}] completed`)}\n`);
                    },
                    onSubtaskError: (s, err) => {
                      renderer.flush();
                      process.stdout.write(`${fmt.red(`✗ [${s.key}] failed: ${err}`)}\n`);
                    },
                  });
                  const finalTask = await withWorking((signal) => {
                    const onAbort = () => {
                      app.backgroundTasks.pauseOrCancelTask(resumed.task.id, 'Cancelled via SIGINT');
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                    return resumed.handle.promise.finally(() =>
                      signal.removeEventListener('abort', onAbort),
                    );
                  });
                  renderer.flush();
                  activeTask = finalTask;
                  process.stdout.write(
                    `\n${fmt.bold(`Resumed ${finalTask.code} (${resumed.mode}) -> ${finalTask.status}`)}\n\n`,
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
                    activeTask
                  ) {
                    concurrency = Math.max(1, Number.parseInt(tok, 10));
                  } else {
                    queryTokens.push(tok);
                  }
                }
                const targetQuery = queryTokens.join(' ').trim();
                const target = targetQuery
                  ? app.planner.resolveTaskOrThrow(targetQuery, { domainSlug: domain.slug })
                  : activeTask;
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active task. Usage: $task run [code|query] [concurrency]')}\n\n`,
                  );
                } else {
                  activeTask = target;
                  attachedSubtask = undefined;
                  const renderer = createStreamRenderer({
                    ...(options.showThinking ? { showThinking: true } : {}),
                  });
                  const res = await withWorking((signal) =>
                    app.orchestrator.runTask(target.id, {
                      concurrency,
                      permissionMode,
                      reasoningEffort,
                      signal,
                      onAskPermission,
                      onDirectEvent: (ev) => renderer.onEvent(ev),
                      onSubtaskStart: (s, agentRef, model) => {
                        process.stdout.write(
                          `\n${fmt.bold(`==> [${s.key}] ${s.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                        );
                      },
                      onSubtaskEvent: (_s, ev) => renderer.onEvent(ev),
                      onSubtaskFinish: (s, warnings) => {
                        renderer.flush();
                        for (const w of warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                        process.stdout.write(`${fmt.green(`✓ [${s.key}] completed`)}\n`);
                      },
                      onSubtaskError: (s, err) => {
                        renderer.flush();
                        process.stdout.write(`${fmt.red(`✗ [${s.key}] failed: ${err}`)}\n`);
                      },
                    }),
                  );
                  renderer.flush();
                  if (!renderer.hasWrittenText() && res.directReply) {
                    process.stdout.write(`${res.directReply.trimEnd()}\n`);
                  }
                  activeTask = res.task;
                  process.stdout.write(
                    `\n${fmt.bold(`Task ${activeTask.code} finished with status: ${activeTask.status}`)}\n` +
                      (res.subtasks.length > 0 ? `${renderSubtaskTable(res.subtasks)}\n\n` : '\n'),
                  );
                }
              } else if (sub === 'abort') {
                process.stdout.write(
                  `${fmt.red("'$task abort' has been removed to prevent accidental permanent deletion. Use '$task pause' / '$task cancel' to stop a task, or '$task archive' followed by '$task rm <exact-code>' to delete.")}\n\n`,
                );
              } else if (sub === 'rm' || sub === 'delete' || sub === 'del') {
                const targetCode = subRest.trim();
                if (!targetCode) {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $task rm <exact-task-code> (archive first; fuzzy queries are not allowed for permanent deletion)')}\n\n`,
                  );
                } else {
                  const exact = app.store.getTaskByRef(targetCode);
                  if (!exact) {
                    process.stdout.write(
                      `${fmt.red(`Exact task code '${targetCode}' not found. Permanent deletion requires an exact task code (e.g. P-1), not a fuzzy title query.`)}\n\n`,
                    );
                  } else {
                    const res = app.backgroundTasks.abortTask(exact.id);
                    if (activeTask?.id === res.task.id) {
                      activeTask = undefined;
                      attachedSubtask = undefined;
                    }
                    process.stdout.write(
                      `${fmt.green(`Deleted task ${res.task.code}`)}: ${res.task.title}\n\n`,
                    );
                  }
                }
              } else if (sub === 'cancel') {
                let target: Task | undefined;
                let reason: string | undefined;
                if (!subRest) {
                  target = activeTask;
                } else {
                  const sp = subRest.indexOf(' ');
                  const firstTok = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const tail = sp >= 0 ? subRest.slice(sp + 1).trim() : undefined;
                  const exact = app.store.getTaskByRef(firstTok);
                  if (exact) {
                    target = exact;
                    reason = tail || undefined;
                  } else {
                    target = app.planner.resolveTaskOrThrow(subRest, { domainSlug: domain.slug });
                  }
                }
                if (!target) {
                  process.stdout.write(
                    `${fmt.yellow('No active task. Usage: $task cancel <code|query> [reason]')}\n\n`,
                  );
                } else {
                  const res = app.backgroundTasks.cancelTask(target.id, reason);
                  if (activeTask?.id === res.task.id) {
                    activeTask = res.task;
                  }
                  process.stdout.write(
                    `${fmt.green(`Cancelled task ${res.task.code}`)}: ${res.task.title}\n\n`,
                  );
                }
              } else if (sub === 'prune' || sub === 'clean') {
                const flags = subRest.toLowerCase();
                const includeFailed = flags.includes('--all') || flags.includes('--failed');
                const deleted = app.backgroundTasks.pruneClosedTasks({
                  domainSlug: domain.slug,
                  includeFailed,
                });
                if (deleted.length === 0) {
                  process.stdout.write(`${fmt.dim('(No closed tasks to prune)')}\n\n`);
                } else {
                  const deletedIds = new Set(deleted.map((t) => t.id));
                  if (activeTask && deletedIds.has(activeTask.id)) {
                    activeTask = undefined;
                    attachedSubtask = undefined;
                  }
                  process.stdout.write(
                    `${fmt.green(`Pruned ${deleted.length} task(s):`)} ${deleted.map((t) => t.code).join(', ')}\n\n`,
                  );
                }
              } else if (sub === 'rename') {
                if (!subRest) {
                  process.stdout.write(`${fmt.yellow('Usage: $task rename [code] <new title>')}\n\n`);
                } else {
                  const sp = subRest.indexOf(' ');
                  const firstTok = sp >= 0 ? subRest.slice(0, sp) : subRest;
                  const tail = sp >= 0 ? subRest.slice(sp + 1).trim() : '';
                  const exact = tail ? app.store.getTaskByRef(firstTok) : undefined;
                  const target = exact ?? activeTask;
                  const nextTitle = exact ? tail : subRest;
                  if (!target) {
                    process.stdout.write(
                      `${fmt.yellow('No active task. Usage: $task rename <code> <new title>')}\n\n`,
                    );
                  } else {
                    const renamed = app.planner.renameTask(target.id, nextTitle);
                    if (activeTask?.id === renamed.id) activeTask = renamed;
                    process.stdout.write(
                      `${fmt.green(`Renamed ${renamed.code}`)} -> ${renamed.title}\n\n`,
                    );
                  }
                }
              } else if (sub === 'use') {
                if (!subRest) {
                  const tasks = app.planner.listTasks(domain.slug);
                  process.stdout.write(
                    tasks.length > 0
                      ? `${renderTable(
                          ['Code', 'Tier', 'Status', 'Title'],
                          tasks.map((t) => [
                            activeTask?.id === t.id ? `* ${t.code}` : t.code,
                            t.tier,
                            t.status,
                            t.title.slice(0, 48),
                          ]),
                        )}\n${fmt.dim('Usage: $task use <code|fuzzy query>')}\n\n`
                      : `${fmt.dim('(No tasks in this domain)')}\n\n`,
                  );
                } else {
                  const resolved = app.planner.resolveTaskQuery(subRest, { domainSlug: domain.slug });
                  if (resolved.kind === 'exact' || resolved.kind === 'unique') {
                    activeTask = resolved.task;
                    attachedSubtask = undefined;
                    process.stdout.write(
                      `${fmt.green(`Switched to task ${activeTask.code}`)} [${activeTask.tier}] (${activeTask.title} | ${activeTask.status})\n\n`,
                    );
                  } else if (resolved.kind === 'ambiguous') {
                    process.stdout.write(
                      `${fmt.yellow(`Multiple tasks match '${subRest}':`)}\n` +
                        `${renderTable(
                          ['Code', 'Tier', 'Status', 'Title'],
                          resolved.matches.slice(0, 8).map((m) => [
                            m.item.code,
                            m.item.tier,
                            m.item.status,
                            m.item.title.slice(0, 48),
                          ]),
                        )}\n${fmt.dim('Specify a task code or narrower query.')}\n\n`,
                    );
                  } else {
                    process.stdout.write(
                      `${fmt.yellow(`No task matching '${subRest}' in domain '${domain.slug}'.`)}\n\n`,
                    );
                  }
                }
              } else if (sub === 'new' && subRest) {
                let body = subRest;
                let tier: ReturnType<typeof parseTaskTierStrict> | undefined;
                let useWorktree: boolean | undefined;
                let baseRef: string | undefined;
                while (body.startsWith('--')) {
                  const tierFlagMatch = /^--tier\s+(\S+)\s+/u.exec(body);
                  if (tierFlagMatch?.[1]) {
                    tier = parseTaskTierStrict(tierFlagMatch[1]);
                    body = body.slice(tierFlagMatch[0].length).trim();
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
                const title =
                  sepIdx >= 0
                    ? rawTitle.replace(/\s+/gu, ' ').trim().slice(0, 80).trim() ||
                      extractSuggestedTaskTitle(body)
                    : extractSuggestedTaskTitle(rawTitle);
                const problem = (sepIdx >= 0 ? body.slice(sepIdx + 2) : body).trim();
                activeTask = app.planner.createTask({
                  domainSlug: domain.slug,
                  title,
                  problem,
                  ...(tier ? { tier } : {}),
                  ...(useWorktree !== undefined ? { useWorktree } : {}),
                  permissionMode,
                  ...(options.cwd ? { cwd: options.cwd } : {}),
                  ...(bindingOverride ? { binding: bindingOverride } : {}),
                });
                const wtRes = await app.worktrees
                  .ensureTaskWorktree(activeTask.id, {
                    ...(useWorktree !== undefined ? { useWorktree } : {}),
                    ...(baseRef ? { baseRef } : {}),
                  })
                  .catch(() => undefined);
                if (wtRes?.task) {
                  activeTask = wtRes.task;
                }
                attachedSubtask = undefined;
                const wtLine = formatTaskWorktreeLine(activeTask.worktree);
                process.stdout.write(
                  `${fmt.green(`Created task ${activeTask.code}`)} [${activeTask.tier} · ${formatTaskPolicyCompact(activeTask.policy)}]: ${activeTask.title}\n` +
                    (wtLine ? `  worktree: ${fmt.cyan(wtLine)}\n` : '') +
                    '\n',
                );
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $task [list | show [query] | use <code|query> | exit | new [--tier ...] <title> [:: <problem>] | bg <prompt> | run [query] [c] | pause [query] [reason] | resume [query] [:: <note>] | reply <code|query> <prompt> | complete [code|query] [summary] | ack [code|all] | inbox | digest [code|all] | archive [query] | unarchive <query> | archives | cancel [query] | rm <exact-code> | prune [--all] | rename [code] <title> | policy <...> | status <next> | auto [on|off]]')}\n\n`,
                );
              }
              continue;
            }

            case 'inbox': {
              const pending = app.handoffs.listPending(domain.slug);
              if (pending.length === 0) {
                process.stdout.write(`${fmt.dim('(No pending task handoffs)')}\n\n`);
              } else {
                for (const h of pending) {
                  process.stdout.write(
                    `${fmt.bold(`${h.taskCode} [${h.currentTaskStatus}] ${h.taskTitle}`)} ${fmt.dim(`(${h.summarySource})`)}\n${h.summaryMarkdown}\n\n`,
                  );
                }
              }
              continue;
            }

            case 'do': {
              const pending = app.handoffs.listPending(domain.slug);
              if (!rest) {
                if (pending.length === 0) {
                  process.stdout.write(`${fmt.dim('(No pending task handoffs)')}\n\n`);
                } else {
                  for (const h of pending) {
                    const actions = (h.quickActions ?? []).map((a) => a.id).join(', ') || 'complete, ack, digest';
                    process.stdout.write(
                      `${fmt.bold(h.taskCode)} [${h.currentTaskStatus}] ${h.taskTitle}  actions: ${fmt.cyan(actions)}\n`,
                    );
                  }
                  process.stdout.write(`${fmt.dim('Usage: $do <taskCode> <complete|ack|digest|cancel|reply prompt>')}\n\n`);
                }
                continue;
              }
              const sp = rest.indexOf(' ');
              const targetCode = sp >= 0 ? rest.slice(0, sp).trim() : rest;
              const actionRest = sp >= 0 ? rest.slice(sp + 1).trim() : 'digest';
              const actionLower = actionRest.toLowerCase();
              const target = app.planner.resolveTaskOrThrow(targetCode, { domainSlug: domain.slug });
              if (actionLower === 'complete' || actionLower === 'done') {
                const completed = app.handoffs.completeTaskFromMain(target.id, { actor: 'user' });
                process.stdout.write(`${fmt.green(`Completed task ${completed.code}`)}\n\n`);
              } else if (actionLower === 'ack' || actionLower === 'dismiss') {
                const hs = app.handoffs.resolveHandoffsForAction(domain.slug, [target.code]);
                app.handoffs.markDismissed(hs.map((h) => h.id), domain.slug);
                process.stdout.write(`${fmt.green(`Acknowledged ${target.code}`)}\n\n`);
              } else if (actionLower === 'cancel') {
                const res = app.backgroundTasks.cancelTask(target.id);
                process.stdout.write(`${fmt.green(`Cancelled task ${res.task.code}`)}\n\n`);
              } else if (actionLower === 'digest') {
                await runDigestCommand(target.code);
              } else {
                const renderer = createStreamRenderer({
                  ...(options.showThinking ? { showThinking: true } : {}),
                });
                const handle = app.backgroundTasks.dispatchTaskTurn({
                  taskRef: target.id,
                  input: actionRest,
                  displayInput: actionRest,
                  permissionMode,
                  reasoningEffort,
                  outputMode,
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  onEvent: (ev) => renderer.onEvent(ev),
                  onAskPermission,
                });
                const finished = await withWorking((signal) => {
                  const onAbort = () => {
                    app.backgroundTasks.pauseOrCancelTask(handle.task.id, 'Cancelled via SIGINT');
                  };
                  signal.addEventListener('abort', onAbort, { once: true });
                  return handle.promise.finally(() => signal.removeEventListener('abort', onAbort));
                });
                renderer.flush();
                process.stdout.write(`${fmt.green(`Updated ${finished.code}`)} -> ${finished.status}\n\n`);
              }
              continue;
            }

            case 'digest': {
              await runDigestCommand(rest);
              continue;
            }

            case 'plan': {
              if (!activeTask) {
                process.stdout.write(
                  `${fmt.yellow('Select or create a task first ($task new or $promote).')}\n\n`,
                );
                continue;
              }
              if (rest.toLowerCase() === 'show') {
                const ov = app.orchestrator.getOverview(activeTask.id);
                process.stdout.write(
                  ov.plan
                    ? `${fmt.bold(`Plan v${ov.plan.version} (${ov.plan.status}):`)}\n${ov.plan.markdown}\n\n`
                    : `${fmt.dim('(No plan yet — run $plan to generate one)')}\n\n`,
                );
                continue;
              }
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const res = await withWorking((signal) =>
                app.planner.generatePlan(activeTask!.id, {
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  signal,
                  onEvent: renderer.onEvent,
                  onAskPermission,
                }),
              );
              renderer.flush();
              activeTask = res.task;
              process.stdout.write(
                `${fmt.green(`Plan v${res.plan.version} ready for ${activeTask.code}`)} — review above, then $revise <feedback> or $approve.\n\n`,
              );
              continue;
            }

            case 'revise': {
              if (!activeTask) {
                process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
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
                app.planner.revisePlan(activeTask!.id, rest, {
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  signal,
                  onEvent: renderer.onEvent,
                  onAskPermission,
                }),
              );
              renderer.flush();
              activeTask = res.task;
              process.stdout.write(
                `${fmt.green(`Plan v${res.plan.version} updated for ${activeTask.code}`)} — run $approve when satisfied.\n\n`,
              );
              continue;
            }

            case 'approve': {
              if (!activeTask) {
                process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                continue;
              }
              const res = app.planner.approvePlan(activeTask.id);
              activeTask = res.task;
              process.stdout.write(
                `${fmt.green(`Approved Plan v${res.plan.version} for ${activeTask.code}`)} — next: $split\n\n`,
              );
              continue;
            }

            case 'split': {
              if (!activeTask) {
                process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                continue;
              }
              const res = await withWorking((signal) =>
                app.orchestrator.splitTaskWithAgent(activeTask!.id, {
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  signal,
                }),
              );
              process.stdout.write(
                `${fmt.green(`Split ${activeTask.code} into ${res.subtasks.length} subtask(s):`)}\n` +
                  `${renderSubtaskTable(res.subtasks)}\n` +
                  `${fmt.dim('Use $assign <key> <kind:id[@model]> to customize per-subtask agent+model, then $run.')}\n\n`,
              );
              continue;
            }

            case 'subtasks': {
              if (!activeTask) {
                process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                continue;
              }
              const subs = app.orchestrator.listSubtasks(activeTask.id);
              process.stdout.write(`${renderSubtaskTable(subs)}\n\n`);
              continue;
            }

            case 'assign': {
              if (!activeTask) {
                process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                continue;
              }
              const parts = rest ? rest.split(/\s+/u) : [];
              const key = parts[0];
              const spec = parts[1];
              if (!key || !spec) {
                process.stdout.write(
                  `${fmt.yellow('Usage: $assign <subtask-key> <kind:id[@model]|inherit>')}\n\n`,
                );
                continue;
              }
              const parsedRole = parseRoleAssignReference(spec);
              if (parsedRole) {
                const updated = app.orchestrator.assignSubtaskRole(activeTask.id, key, parsedRole);
                process.stdout.write(`${fmt.green(`Assigned ${updated.key}`)} -> role:${parsedRole}\n\n`);
                continue;
              }
              const nextBinding =
                spec.toLowerCase() === 'inherit'
                  ? null
                  : app.agents.resolveBindingOrPresetSpec(spec).binding;
              const updated = app.orchestrator.assignSubtask(
                activeTask.id,
                key,
                nextBinding,
                ...(spec.toLowerCase() === 'inherit' ? [{ roleId: null }] : []),
              );
              process.stdout.write(
                `${fmt.green(`Assigned ${updated.key}`)} -> ${formatBinding(updated.binding)}\n\n`,
              );
              continue;
            }

            case 'run': {
              if (!activeTask) {
                process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                continue;
              }
              const concArg = Number.parseInt(rest.split(/\s+/u)[0] ?? '1', 10);
              const concurrency = Number.isNaN(concArg) || concArg < 1 ? 1 : concArg;
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const res = await withWorking((signal) =>
                app.orchestrator.runTask(activeTask!.id, {
                  concurrency,
                  permissionMode,
                  reasoningEffort,
                  signal,
                  onAskPermission,
                  onDirectEvent: (ev) => renderer.onEvent(ev),
                  onSubtaskStart: (sub, agentRef, model) => {
                    process.stdout.write(
                      `\n${fmt.bold(`==> [${sub.key}] ${sub.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                    );
                  },
                  onSubtaskEvent: (_sub, ev) => renderer.onEvent(ev),
                  onSubtaskFinish: (sub, warnings) => {
                    renderer.flush();
                    for (const w of warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                    process.stdout.write(`${fmt.green(`✓ [${sub.key}] completed`)}\n`);
                  },
                  onSubtaskError: (sub, err) => {
                    renderer.flush();
                    process.stdout.write(`${fmt.red(`✗ [${sub.key}] failed: ${err}`)}\n`);
                  },
                }),
              );
              renderer.flush();
              if (!renderer.hasWrittenText() && res.directReply) {
                process.stdout.write(`${res.directReply.trimEnd()}\n`);
              }
              activeTask = res.task;
              process.stdout.write(
                `\n${fmt.bold(`Task ${activeTask.code} finished with status: ${activeTask.status}`)}\n` +
                  (res.subtasks.length > 0 ? `${renderSubtaskTable(res.subtasks)}\n\n` : '\n'),
              );
              continue;
            }

            case 'attach': {
              if (!activeTask) {
                process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                continue;
              }
              if (!rest) {
                process.stdout.write(`${fmt.yellow('Usage: $attach <subtask-key>')}\n\n`);
                continue;
              }
              const sub = app.store.getSubtaskByKey(activeTask.id, rest);
              if (!sub) {
                process.stdout.write(
                  `${fmt.red(`Subtask '${rest}' not found in ${activeTask.code}`)}\n\n`,
                );
                continue;
              }
              attachedSubtask = sub;
              process.stdout.write(
                `${fmt.magenta(`Attached to ${activeTask.code}/${sub.key}`)} (${sub.title} | ${formatBinding(sub.binding)})\n` +
                  `${fmt.dim('Messages now go directly to this subtask agent. Use $done [summary] or $back to exit.')}\n\n`,
              );
              continue;
            }

            case 'back': {
              if (attachedSubtask) {
                attachedSubtask = undefined;
                process.stdout.write(`${fmt.green(`Returned to task ${activeTask?.code}`)}\n\n`);
              } else if (activeTask) {
                activeTask = undefined;
                process.stdout.write(
                  `${fmt.green(`Returned to general chat (${chatSession.id})`)}\n\n`,
                );
              }
              continue;
            }

            case 'done': {
              if (!activeTask || !attachedSubtask) {
                process.stdout.write(
                  `${fmt.yellow('Use $done while attached to a subtask ($attach <key>).')}\n\n`,
                );
                continue;
              }
              const summary = rest || 'Completed interactively via $attach.';
              attachedSubtask = app.orchestrator.markSubtaskCompleted(
                activeTask.id,
                attachedSubtask.key,
                summary,
              );
              process.stdout.write(
                `${fmt.green(`Marked ${attachedSubtask.key} as completed.`)} Returning to ${activeTask.code}.\n\n`,
              );
              attachedSubtask = undefined;
              continue;
            }

            case 'retry': {
              if (!activeTask) {
                process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                continue;
              }
              const parts = rest ? rest.split(/\s+/u) : [];
              const key = parts[0];
              const newSpec = parts[1];
              if (!key) {
                process.stdout.write(
                  `${fmt.yellow('Usage: $retry <subtask-key> [kind:id[@model]]')}\n\n`,
                );
                continue;
              }
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const res = await withWorking((signal) =>
                app.orchestrator.retrySubtask(activeTask!.id, key, {
                  ...(newSpec ? { newBinding: parseBindingSpec(newSpec) } : {}),
                  permissionMode,
                  callbacks: {
                    onSubtaskEvent: (_s, ev) => renderer.onEvent(ev),
                    onAskPermission,
                  },
                  signal,
                }),
              );
              renderer.flush();
              process.stdout.write(`${fmt.green(`✓ [${res.subtask.key}] retry completed`)}\n\n`);
              continue;
            }

            case 'logs': {
              if (!activeTask) {
                process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
                continue;
              }
              const key = rest.split(/\s+/u)[0] || undefined;
              const logs = app.orchestrator.getLogs(activeTask.id, key);
              process.stdout.write(
                logs.length > 0
                  ? `${renderTable(
                      ['Run', 'Status', 'Agent', 'Model', 'Events', 'Started'],
                      logs.map((l) => [
                        l.run.id,
                        l.run.status,
                        l.run.agentRef,
                        l.run.model ?? '-',
                        String(l.events.length),
                        l.run.startedAt.slice(0, 19),
                      ]),
                    )}\n\n`
                  : `${fmt.dim('(No runs recorded yet)')}\n\n`,
              );
              continue;
            }

            case 'preset':
            case 'presets': {
              const tokens = rest ? rest.split(/\s+/u) : [];
              const sub = (tokens[0] ?? 'list').toLowerCase();
              if (sub === 'list' || sub === 'ls') {
                const presets = app.agents.listAgentPresets();
                const activeId = app.agents.getActiveAgentPresetId();
                if (presets.length === 0) {
                  process.stdout.write(
                    `${fmt.dim('(No presets saved — use $preset save <name> or $preset add <name> <spec> --effort <level>)')}\n\n`,
                  );
                } else {
                  process.stdout.write(
                    `${renderTable(
                      ['#', 'Preset', 'Agent + Model + Effort', 'Label'],
                      presets.map((p, idx) => [
                        String(idx + 1),
                        `${p.id === activeId ? '* ' : '  '}${p.id}`,
                        formatAgentPresetSpec(p),
                        p.label ?? '-',
                      ]),
                    )}\n\n`,
                  );
                }
              } else if (sub === 'next' || sub === 'cycle') {
                const presets = app.agents.listAgentPresets();
                const next = getNextAgentPreset(presets, app.agents.getActiveAgentPresetId());
                if (!next) {
                  process.stdout.write(`${fmt.yellow('No presets saved yet.')}\n\n`);
                } else {
                  const activated = app.agents.activateAgentPreset(next.id, { domain, permissionMode });
                  bindingOverride = activated.binding;
                  reasoningEffort = next.reasoningEffort;
                  app.updateUiPreferences({
                    reasoningEffort,
                    ...(next.binding.harnessKind !== 'acp'
                      ? { llmHarnessKind: next.binding.harnessKind }
                      : {}),
                  });
                  process.stdout.write(
                    `${fmt.green(`Active preset -> ${next.id}`)} (${formatAgentPresetSpec(next)})\n\n`,
                  );
                }
              } else if (sub === 'use' && tokens[1]) {
                const activated = app.agents.activateAgentPreset(tokens[1], {
                  domain,
                  permissionMode,
                });
                bindingOverride = activated.binding;
                reasoningEffort = activated.preset.reasoningEffort;
                app.updateUiPreferences({
                  reasoningEffort,
                  ...(activated.preset.binding.harnessKind !== 'acp'
                    ? { llmHarnessKind: activated.preset.binding.harnessKind }
                    : {}),
                });
                process.stdout.write(
                  `${fmt.green(`Active preset -> ${activated.preset.id}`)} (${formatAgentPresetSpec(activated.preset)})\n\n`,
                );
              } else if (sub === 'save' && tokens[1]) {
                const resolved = app.agents.resolveBinding({
                  domain,
                  ...(chatSession.binding ? { sessionBinding: chatSession.binding } : {}),
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  permissionModeOverride: permissionMode,
                });
                const saved = app.agents.saveAgentPreset({
                  id: tokens[1],
                  binding: resolved.binding,
                  reasoningEffort,
                  domain,
                  activate: true,
                });
                process.stdout.write(
                  `${fmt.green(`Saved preset '${saved.id}'`)} -> ${formatAgentPresetSpec(saved)}\n\n`,
                );
              } else if ((sub === 'add' || sub === 'set') && tokens[1] && tokens[2]) {
                const effortIdx = tokens.indexOf('--effort');
                const effort =
                  effortIdx >= 0 && tokens[effortIdx + 1]
                    ? parseReasoningEffortStrict(tokens[effortIdx + 1]!)
                    : reasoningEffort;
                const parsed = parseBindingSpec(tokens[2]);
                const saved = app.agents.saveAgentPreset({
                  id: tokens[1],
                  binding: parsed,
                  reasoningEffort: effort,
                  domain,
                });
                process.stdout.write(
                  `${fmt.green(`Saved preset '${saved.id}'`)} -> ${formatAgentPresetSpec(saved)}\n\n`,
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
                    domain,
                    permissionMode,
                  });
                  bindingOverride = activated.binding;
                  reasoningEffort = direct.reasoningEffort;
                  app.updateUiPreferences({
                    reasoningEffort,
                    ...(direct.binding.harnessKind !== 'acp'
                      ? { llmHarnessKind: direct.binding.harnessKind }
                      : {}),
                  });
                  process.stdout.write(
                    `${fmt.green(`Active preset -> ${direct.id}`)} (${formatAgentPresetSpec(direct)})\n\n`,
                  );
                } else {
                  process.stdout.write(
                    `${fmt.yellow('Usage: $preset [list | use <id> | save <id> | add <id> <spec> [--effort <level>] | remove <id> | move <id> <pos> | next]')}\n\n`,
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

              if (sub === 'list' || sub === 'ls') {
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
                const resolved = app.agents.resolveBindingOrPresetSpec(rest, { permissionMode });
                bindingOverride = resolved.binding;
                if (resolved.preset) {
                  app.agents.activateAgentPreset(resolved.preset.id, { domain, permissionMode });
                  reasoningEffort = resolved.preset.reasoningEffort;
                  app.updateUiPreferences({
                    reasoningEffort,
                    ...(resolved.preset.binding.harnessKind !== 'acp'
                      ? { llmHarnessKind: resolved.preset.binding.harnessKind }
                      : {}),
                  });
                  process.stdout.write(
                    `${fmt.green(`Active preset -> ${resolved.preset.id}`)} (${formatAgentPresetSpec(resolved.preset)})\n\n`,
                  );
                } else {
                  process.stdout.write(
                    `${fmt.green(`Agent override set to ${formatBinding(bindingOverride)}`)}\n\n`,
                  );
                }
              }
              continue;
            }

            case 'output': {
              if (!rest) {
                outputMode = toggleOutputMode(outputMode);
              } else {
                const parsed = parseOutputMode(rest);
                if (!parsed) {
                  process.stdout.write(`${fmt.yellow(t('repl.outputUsage'))}\n\n`);
                  continue;
                }
                outputMode = parsed;
              }
              app.updateUiPreferences({ outputMode });
              process.stdout.write(
                `${fmt.green(t('repl.outputUpdated', { desc: formatOutputModeDescription(outputMode) }))}\n\n`,
              );
              continue;
            }

            case 'lang': {
              const arg = rest.trim();
              const lower = arg.toLowerCase();
              if (!arg || lower === 'show') {
                const info = app.getLocaleInfo(options.language);
                process.stdout.write(`${fmt.cyan(formatLanguageStatus(info))}\n\n`);
                continue;
              }
              const nextPref: LanguagePreference | undefined =
                lower === 'toggle' ? toggleLocale(getActiveLocale()) : parseLanguagePreference(arg);
              if (!nextPref) {
                process.stdout.write(`${fmt.yellow(t('lang.usage'))}\n\n`);
                continue;
              }
              app.updateUiPreferences({ language: nextPref });
              const effectiveLocale =
                nextPref === 'auto' ? app.getLocaleInfo().locale : nextPref;
              setActiveLocale(effectiveLocale);
              process.stdout.write(
                `${fmt.green(
                  t('lang.updated', {
                    localeName: formatLocaleName(effectiveLocale, effectiveLocale),
                    pref: nextPref,
                  }),
                )}\n\n`,
              );
              continue;
            }

            case 'role':
            case 'roles': {
              const tokens = rest ? rest.split(/\s+/u) : [];
              const sub = (tokens[0] ?? 'list').toLowerCase();
              if (sub === 'list' || sub === 'ls') {
                const roles = app.roles.listRoles(domain);
                process.stdout.write(
                  `${renderTable(
                    ['Role', 'Policy', 'Binding / Seats', 'Summary'],
                    roles.map((r) => [
                      `@${r.id}`,
                      r.permissionPolicy,
                      r.effectiveLabel,
                      r.spec.titleZh,
                    ]),
                  )}\n\n`,
                );
              } else if (sub === 'set' && tokens[1] && tokens[2]) {
                const effortIdx = tokens.indexOf('--effort');
                const effort =
                  effortIdx >= 0 && tokens[effortIdx + 1]
                    ? parseReasoningEffortStrict(tokens[effortIdx + 1]!)
                    : undefined;
                const binding =
                  tokens[2].toLowerCase() === 'inherit'
                    ? null
                    : app.agents.resolveBindingOrPresetSpec(tokens[2], {
                        ...(effort ? { reasoningEffort: effort } : {}),
                      }).binding;
                const updated = app.roles.setRoleBinding(tokens[1], binding, { domain });
                process.stdout.write(
                  `${fmt.green(`Role @${updated.id} -> ${updated.effectiveLabel}`)}\n\n`,
                );
              } else if (sub === 'reset' && tokens[1]) {
                if (tokens[1].toLowerCase() === 'all') {
                  app.roles.resetAllRoles(domain);
                  process.stdout.write(`${fmt.green('Reset all roles to defaults')}\n\n`);
                } else {
                  const updated = app.roles.resetRole(tokens[1], domain);
                  process.stdout.write(
                    `${fmt.green(`Reset @${updated.id} -> ${updated.effectiveLabel}`)}\n\n`,
                  );
                }
              } else if (sub === 'council') {
                const action = (tokens[1] ?? 'list').toLowerCase();
                if (action === 'master' && tokens[2]) {
                  const binding =
                    tokens[2].toLowerCase() === 'inherit'
                      ? null
                      : app.agents.resolveBindingOrPresetSpec(tokens[2]).binding;
                  const updated = app.roles.setCouncilMaster(binding, { domain });
                  process.stdout.write(
                    `${fmt.green(`Council master -> ${updated.council?.effectiveMasterLabel ?? 'default'}`)}\n\n`,
                  );
                } else if ((action === 'add' || action === 'add-seat') && tokens[2] && tokens[3]) {
                  const binding = app.agents.resolveBindingOrPresetSpec(tokens[3]).binding;
                  app.roles.setCouncilSeat(tokens[2], binding, { domain });
                  process.stdout.write(
                    `${fmt.green(`Added Council seat [${tokens[2]}] -> ${formatBinding(binding)}`)}\n\n`,
                  );
                } else if ((action === 'remove' || action === 'rm') && tokens[2]) {
                  const res = app.roles.removeCouncilSeat(tokens[2], { domain });
                  process.stdout.write(
                    `${res.removed ? fmt.green(`Removed seat '${tokens[2]}'`) : fmt.yellow(`Seat '${tokens[2]}' not found`)}\n\n`,
                  );
                } else {
                  const view = app.roles.getRoleView('council', domain);
                  const c = view.council!;
                  process.stdout.write(
                    `${fmt.bold(`Council (${c.activePreset})`)} master=${c.effectiveMasterLabel}\n` +
                      (c.seats.length > 0
                        ? c.seats.map((s) => `  - [${s.name}] ${formatBinding(s.binding)}`).join('\n')
                        : '  (no seats configured)') +
                      '\n\n',
                  );
                }
              } else {
                process.stdout.write(
                  `${fmt.yellow('Usage: $role [list | set <role> <spec|inherit> | reset <role|all> | council [list|master|add|remove]]')}\n\n`,
                );
              }
              continue;
            }

            case 'review': {
              const parsed = parseReviewCommandArgs(rest);
              const baseCwd = currentCwd();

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
                  app.review.resetPreferences();
                  process.stdout.write(`${fmt.green('Reset review preferences to defaults.')}\n\n`);
                } else if (parsed.subAction === 'set') {
                  const updated = app.review.updatePreferences({
                    ...(parsed.defaultEngine !== undefined
                      ? { defaultEngine: parsed.defaultEngine }
                      : {}),
                    ...(parsed.saveByDefault !== undefined
                      ? { saveByDefault: parsed.saveByDefault }
                      : {}),
                  });
                  process.stdout.write(
                    `${fmt.green(`Updated review prefs: defaultEngine=${updated.defaultEngine ?? 'builtin (default)'} saveByDefault=${updated.saveByDefault ? 'on' : 'off'}`)}\n\n`,
                  );
                } else {
                  const revPrefs = app.review.getPreferences();
                  process.stdout.write(
                    `Review prefs: defaultEngine=${revPrefs.defaultEngine ?? 'builtin (default)'}  saveByDefault=${revPrefs.saveByDefault ? 'on' : 'off'}\n\n`,
                  );
                }
                continue;
              }

              let chosenMode: ReviewScopeMode | undefined = parsed.mode;
              const activeBinding =
                bindingOverride ?? attachedSubtask?.binding ?? chatSession.binding;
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
                    `${fmt.dim('Read-only review complete. Use "$fix ..." to hand findings to a fix task.')}\n`,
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
              const targetSessionId = activeTask ? activeTask.orchestratorSessionId : chatSession.id;
              const res = await withWorking((signal) =>
                app.delegations.runCouncil(rest, {
                  domainSlug: domain.slug,
                  cwd: currentCwd(),
                  parentSessionId: targetSessionId,
                  persistToSessionId: targetSessionId,
                  displayInput: trimmed,
                  ...(activeTask ? { taskId: activeTask.id } : {}),
                  reasoningEffort,
                  outputMode,
                  injectWorkspaceContext,
                  isWorkspaceReadOnly: isActiveTaskWriteGated,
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
              for (const w of res.warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
              process.stdout.write(
                `${fmt.dim(`[council:${res.payload.preset} | master ${res.payload.masterLabel}]`)}\n\n`,
              );
              continue;
            }

            case 'worktree': {
              const parsedWt = parseWorktreeSlashArgs(rest);
              if (parsedWt.action === 'usage') {
                out.write(
                  `${fmt.yellow(parsedWt.error ?? 'Usage: $worktree [status [task] | list | create [task] [--base <ref>] | clean [task] [--keep-branch] [--force] | prune | on | off]')}\n\n`,
                );
                continue;
              }
              if (parsedWt.action === 'mode') {
                app.worktrees.setPreferenceEnabled(parsedWt.enabled);
                const effective = app.worktrees.isAutoWorktreeEnabled();
                const envOv = app.worktrees.getEnvOverride();
                out.write(
                  `${fmt.green(`Default auto-worktree set to ${parsedWt.enabled ? 'on' : 'off'}`)}${envOv !== undefined ? ` (effective: ${effective ? 'on' : 'off'} via ORC_WORKTREE)` : ''}\n\n`,
                );
                continue;
              }
              if (parsedWt.action === 'list') {
                const overview = await app.worktrees.listDomainWorktrees({
                  domainSlug: domain.slug,
                  cwd: currentReplCwd(),
                });
                out.write(`${formatDomainWorktreesReport(overview)}\n\n`);
                continue;
              }
              if (parsedWt.action === 'prune') {
                const res = await app.worktrees.prune(currentReplCwd(), domain.slug);
                out.write(
                  `${res.ok ? fmt.green(res.message) : fmt.yellow(res.message)}${res.reconciledTaskCodes.length > 0 ? ` (reconciled: ${res.reconciledTaskCodes.join(', ')})` : ''}\n\n`,
                );
                continue;
              }
              if (parsedWt.action === 'status') {
                const targetRef = parsedWt.taskRef ?? activeTask?.id;
                if (!targetRef) {
                  const overview = await app.worktrees.listDomainWorktrees({
                    domainSlug: domain.slug,
                    cwd: currentReplCwd(),
                  });
                  out.write(`${formatDomainWorktreesReport(overview)}\n\n`);
                  continue;
                }
                const target = app.planner.resolveTaskOrThrow(targetRef, {
                  domainSlug: domain.slug,
                  archived: 'all',
                });
                const inspected = await app.worktrees.inspectTaskWorktree(target.id);
                if (activeTask?.id === inspected.task.id) activeTask = inspected.task;
                out.write(`${formatWorktreeInspectionReport(inspected)}\n\n`);
                continue;
              }
              if (parsedWt.action === 'create') {
                const targetRef = parsedWt.taskRef ?? activeTask?.id;
                if (!targetRef) {
                  out.write(
                    `${fmt.yellow('Select an active task or pass a task code: $worktree create <taskCode> [--base <ref>]')}\n\n`,
                  );
                  continue;
                }
                const target = app.planner.resolveTaskOrThrow(targetRef, { domainSlug: domain.slug });
                const res = await app.worktrees.ensureTaskWorktree(target.id, {
                  useWorktree: true,
                  recreateIfCleaned: true,
                  ...(parsedWt.baseRef ? { baseRef: parsedWt.baseRef } : {}),
                  ...(parsedWt.targetRepoCwd ? { targetRepoCwd: parsedWt.targetRepoCwd } : {}),
                  ...(parsedWt.branchName ? { branchName: parsedWt.branchName } : {}),
                });
                if (activeTask?.id === res.task.id) activeTask = res.task;
                if (res.worktree && (res.status === 'created' || res.status === 'reused')) {
                  out.write(
                    `${fmt.green(`${res.status === 'created' ? 'Created' : 'Reused'} worktree for ${res.task.code}`)}: ${formatTaskWorktreeLine(res.worktree)}\n\n`,
                  );
                } else {
                  out.write(
                    `${fmt.yellow(`Worktree ${res.status} for ${res.task.code}`)}${res.reason ? `: ${res.reason}` : ''}\n\n`,
                  );
                }
                continue;
              }
              if (parsedWt.action === 'clean') {
                const targetRef = parsedWt.taskRef ?? activeTask?.id;
                if (!targetRef) {
                  out.write(
                    `${fmt.yellow('Select an active task or pass a task code: $worktree clean <taskCode> [--keep-branch] [--force]')}\n\n`,
                  );
                  continue;
                }
                const target = app.planner.resolveTaskOrThrow(targetRef, {
                  domainSlug: domain.slug,
                  archived: 'all',
                });
                const res = await app.worktrees.cleanupTaskWorktree(target.id, {
                  deleteBranch: parsedWt.deleteBranch,
                  force: parsedWt.force,
                });
                if (activeTask?.id === res.task.id) activeTask = res.task;
                out.write(
                  `${res.result.ok ? fmt.green(res.result.message) : fmt.red(res.result.message)}\n\n`,
                );
                continue;
              }
              continue;
            }

            case 'orc': {
              const parsedOrc = parseOrcCommandArgs(rest);
              if (parsedOrc.kind === 'menu') {
                out.write(
                  `${fmt.bold('Usage:')}\n` +
                    '  $orc init [--gitignore | --no-gitignore | --dry-run]   Initialize workspace (.tmp/ & .worktrees/)\n' +
                    '  $orc config [section]                                  Inspect current orc configuration\n' +
                    '  $orc <prompt>                                          Manage orc config & workspace via internal MCP\n\n',
                );
                continue;
              }
              if (parsedOrc.kind === 'config') {
                const summary = await formatOrcConfigSummary(app, currentReplCwd(), parsedOrc.section);
                out.write(`${summary}\n\n`);
                continue;
              }
              if (parsedOrc.kind === 'init') {
                const cwd = currentReplCwd();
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
                ...(chatSession.binding ? { sessionBinding: chatSession.binding } : {}),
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
                cwd: currentReplCwd(),
                domainSlug: domain.slug,
              });
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const result = await withWorking((signal) =>
                app.chat.sendMessage({
                  sessionId: activeTask ? activeTask.orchestratorSessionId : chatSession.id,
                  input: wrappedInput,
                  displayInput: `$orc ${parsedOrc.prompt}`,
                  disableAutoTaskCreate: true,
                  processControl: buildReplProcessControl(),
                  ...(acpMcpServers ? { mcpServers: acpMcpServers } : {}),
                  ...(acpEnvOverrides ? { extraEnvOverrides: acpEnvOverrides } : {}),
                  ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                  permissionMode,
                  reasoningEffort,
                  outputMode,
                  injectWorkspaceContext,
                  signal,
                  onEvent: renderer.onEvent,
                  onAskPermission,
                }),
              );
              renderer.flush();
              syncReplPrefsFromApp();
              if (!activeTask) chatSession = result.session;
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

        // Direct @council / @explorer / @oracle / @designer / @fixer invocations
        const roleInvocation = parseRoleInvocation(trimmed);
        if (roleInvocation && roleInvocation.roleId !== 'orchestrator' && roleInvocation.prompt) {
          const renderer = createStreamRenderer({
            ...(options.showThinking ? { showThinking: true } : {}),
          });
          const targetSessionId = activeTask ? activeTask.orchestratorSessionId : chatSession.id;
          if (roleInvocation.roleId === 'council') {
            const res = await withWorking((signal) =>
              app.delegations.runCouncil(roleInvocation.prompt, {
                domainSlug: domain.slug,
                cwd: currentCwd(),
                parentSessionId: targetSessionId,
                persistToSessionId: targetSessionId,
                displayInput: trimmed,
                ...(activeTask ? { taskId: activeTask.id } : {}),
                reasoningEffort,
                outputMode,
                injectWorkspaceContext,
                isWorkspaceReadOnly: isActiveTaskWriteGated,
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
            for (const w of res.warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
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
                ...(activeTask ? { taskId: activeTask.id } : {}),
                mode: 'direct',
                permissionMode,
                reasoningEffort,
                outputMode,
                injectWorkspaceContext,
                isWorkspaceReadOnly: isActiveTaskWriteGated,
                signal,
                onEvent: renderer.onEvent,
                onAskPermission,
              }),
            );
            renderer.flush();
            if (!renderer.hasWrittenText() && res.content) {
              process.stdout.write(`${res.content}\n`);
            }
            for (const w of res.warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
            process.stdout.write(
              `${fmt.dim(`[@${roleInvocation.roleId} | ${res.bindingLabel}]`)}\n\n`,
            );
          }
          continue;
        }

        // Regular chat message routed to attached subtask, task orchestrator, or general chat
        await runChatTurn(trimmed);
      } catch (err) {
        process.stdout.write(`${fmt.red(err instanceof Error ? err.message : String(err))}\n\n`);
      }
    }
  } finally {
    rl.off('SIGINT', handleSigint);
    process.off('SIGINT', handleSigint);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
    rl.close();
    if (replIpcServer) {
      await replIpcServer.close();
    }
    await herdr.release();
  }
}

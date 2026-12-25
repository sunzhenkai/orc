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
  formatWorkspaceInitGitignorePrompt,
  formatWorkspaceInitReport,
  parseOrcCommandArgs,
  wrapOrcPromptForTurn,
} from '../domain/orc-command.js';
import {
  formatOutputModeDescription,
  parseOutputMode,
  toggleOutputMode,
} from '../domain/output-mode.js';
import {
  parseReviewCommandArgs,
  renderReviewFullMarkdown,
  renderReviewSummaryMarkdown,
  type ReviewScopeMode,
} from '../domain/review.js';
import { parseRoleInvocation } from '../domain/role-mentions.js';
import { parseRoleAssignReference } from '../domain/roles.js';
import {
  formatAgentPresetSpec,
  formatBinding,
  formatTaskPolicyCompact,
  formatTaskPresetBadge,
  getNextAgentPreset,
  getTaskLaunchPreset,
  isTaskLaunchPresetCommand,
  parseBindingSpec,
  parseExecutionModeStrict,
  parsePermissionModeStrict,
  parsePlanModeStrict,
  parsePresetLaunchArgs,
  parseReasoningEffortStrict,
  parseTaskStatusStrict,
  parseTaskTierStrict,
  parseVerificationModeStrict,
  PERMISSION_MODES,
  type AgentBinding,
  type OutputMode,
  type PermissionMode,
  type ReasoningEffort,
  type Subtask,
  type Task,
  type TaskArchiveFilter,
  type TaskExecutionPolicyPatch,
  type TaskPreset,
} from '../domain/types.js';
import {
  formatOrcConfigSummary,
  isReadOnlyOrcSlashCommand,
} from '../plugins/orc-control-plugin.js';
import type { LiveOrcStateSnapshot, OrcProcessControlPort } from '../plugins/types.js';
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
  readonly cwd?: string;
  readonly showThinking?: boolean;
  readonly herdrReporter?: HerdrAgentReporter;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
}

export function createTerminalPermissionPrompt(
  rl: readline.Interface,
  herdr?: HerdrAgentReporter,
): InteractivePermissionPrompt {
  return async (request: PermissionRequest, inferredKind: string) => {
    const preview =
      request.input !== undefined ? JSON.stringify(request.input).slice(0, 180) : '';
    process.stdout.write(
      `\n${fmt.yellow('[Approval Required]')} tool=${fmt.bold(request.toolName)} kind=${inferredKind}` +
        `${request.title ? ` (${request.title})` : ''}` +
        `${preview ? `\n  input: ${fmt.dim(preview)}` : ''}\n`,
    );
    const blockedMessage = request.title
      ? `${request.toolName} (${inferredKind}): ${request.title}`
      : `Approve ${request.toolName} (${inferredKind})`;
    const releaseBlocked = herdr?.enterBlocked(blockedMessage);
    try {
      const answer = (
        await rl.question(
          fmt.yellow('  Allow? [y] once / [a] allow kind in session / [n] deny (default n): '),
        )
      )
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
  if (subtasks.length === 0) return fmt.dim('(No subtasks yet — run $split)');
  return renderTable(
    ['Key', 'Status', 'Depends', 'Agent + Model', 'Title'],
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
  let permissionMode: PermissionMode =
    options.permissionMode ?? app.getUiPreferences().permissionMode;
  let reasoningEffort: ReasoningEffort =
    options.binding?.reasoningEffort ?? app.getUiPreferences().reasoningEffort;
  let outputMode: OutputMode = options.outputMode ?? app.getUiPreferences().outputMode;

  const out = options.output ?? process.stdout;
  const rl = readline.createInterface({
    input: options.input ?? process.stdin,
    output: out,
    terminal: options.input ? false : Boolean(process.stdin.isTTY),
  });

  let replIpcServer: OrcIpcServer | undefined;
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
      return {
        workMode: activeTask ? 'orchestrator' : 'chat',
        conversationMode: activeTask ? 'orchestrator' : 'chat',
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
          mode: activeTask ? 'orchestrator' : 'chat',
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
      });
    }
    if (!replIpcServer.url) {
      await replIpcServer.start();
    }
    return replIpcServer;
  };

  const herdr = options.herdrReporter ?? createHerdrAgentReporter();
  const currentSessionId = () =>
    attachedSubtask?.sessionId ?? activeTask?.orchestratorSessionId ?? chatSession.id;
  const syncHerdrSession = () => {
    herdr.updateSession({
      sessionId: currentSessionId(),
      domainSlug: domain.slug,
      plain: true,
    });
  };
  const withWorking = async <T>(fn: () => Promise<T>): Promise<T> => {
    const releaseWorking = herdr.enterWorking();
    try {
      return await fn();
    } finally {
      releaseWorking();
    }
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
        return '(unconfigured — run $agents or orc provider add)';
      }
    })();

    const modeTag = attachedSubtask && activeTask
      ? `subtask=${fmt.magenta(`${activeTask.code}/${attachedSubtask.key}`)}`
      : activeTask
        ? `task=${fmt.yellow(activeTask.code)}`
        : `session=${fmt.dim(chatSession.id)}`;

    process.stdout.write(
      `${fmt.bold('orc')} ${fmt.dim('v0.1.0')}  ` +
        `domain=${fmt.cyan(domain.slug)}  ` +
        `${modeTag}  ` +
        `agent=${fmt.green(resolvedPreview)}  ` +
        `output=${outputMode === 'minimal' ? fmt.yellow(outputMode) : fmt.dim(outputMode)}\n` +
        `${fmt.dim('Chat naturally, or use $help for task, plan, subtask & agent commands. $exit to quit.')}\n\n`,
    );
  };

  printBanner();

  const printHelp = () => {
    process.stdout.write(
      [
        fmt.bold('Domain & General Chat:'),
        '  $domain [list|use <slug>|new <slug> <name>]   Manage & switch domains',
        '  $new [title]                                  New general chat session',
        '  $sessions                                     List chat sessions in current domain',
        '  $use <session-id>                             Resume a chat session',
        '  $promote [title]                              Promote current chat into a structured task',
        '',
        fmt.bold('Task & Structured Planning:'),
        '  $ship <goal>                                  Quick launch: clear lightweight task (direct ship)',
        '  $shape <idea>                                 Quick launch: clarify intent & options first (write-gated)',
        '  $fix <symptom>                                Quick launch: root-cause diagnosis before fix + strict verify',
        '  $epic <goal>                                  Quick launch: formal 4-section plan approval + DAG workers',
        '  $research <topic>                             Quick launch: read-only investigation & findings report',
        '  $task [list|show|use|exit|new|run|pause|resume|reply|complete|ack|inbox|digest|cancel|rm|prune|rename|policy|status|auto]',
        '  $archive|$pause|$resume|$complete|$cancel|$rename|$show|$policy|$status|$ack  Current-task shorthands (active task context)',
        '  $inbox                                        List pending human-readable background task reports',
        '  $digest [code|all] [:: <note>]                Digest pending task reports into Main Orchestrator session',
        '  $plan                                         Generate 4-section structured plan',
        '  $revise <feedback>                            Revise current plan into next version',
        '  $approve                                      Approve current plan version',
        '  $split                                        Split approved plan into DAG subtasks',
        '',
        fmt.bold('Heterogeneous Subtasks & Takeover:'),
        '  $subtasks                                     List subtasks with dependencies & bindings',
        '  $assign <key> <kind:id[@model]>               Bind distinct agent + model to a subtask',
        '  $run [concurrency]                            Run DAG subtasks with handoff & approval',
        '  $attach <key>                                 Attach directly to a subtask agent session',
        '  $back                                         Return from subtask to task / chat',
        '  $done [summary]                               Mark attached subtask completed',
        '  $retry <key> [kind:id[@model]]                Retry a failed subtask (optionally new agent)',
        '  $logs [key]                                   Show recent runs & events',
        '',
        fmt.bold('Harness, Roles & Agents:'),
        '  $preset [list|use <id>|save <id>|add <id> <spec> [--effort <lvl>]|remove <id>|move <id> <pos>|next]  Manage agent+model+effort presets',
        '  $role [list|set <role> <preset|spec|inherit>|reset <role|all>|council ...]  Configure 6 specialist roles & Council seats',
        '  $council <question> | @council <question>     Parallel multi-model consensus synthesis',
        '  $review [uncommitted|branch|commit <sha>|range <a..b>|inspect|probe|prefs] [--engine builtin|acp] [--agent <spec>] [--save]  Read-only code review',
        '  @explorer / @oracle / @designer / @fixer <q>  Invoke a bound specialist role directly',
        '  $agent <preset|kind:id[@model]>               Override agent+model (or apply preset) in this REPL',
        '  $permission [readonly|ask|auto]               Switch tool permission mode (inherited by tasks)',
        '  $output [standard|minimal]                    Switch reply output mode (default: standard)',
        '  $agents                                       Show harnix engines, providers & ACP agents',
        '  $probe [native|pi|acp]                        Probe harness health',
        '  $orc <prompt> | init [--no-gitignore] | config  Init workspace (.tmp/.worktrees) or manage orc via internal MCP',
        '  $help | $exit                                 Help / Quit',
        '',
      ].join('\n'),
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

      if (trimmed === '$exit' || trimmed === '$quit') break;
      if (trimmed === '$help') {
        printHelp();
        continue;
      }

      try {
        if (trimmed.startsWith('$domain')) {
          const parts = trimmed.split(/\s+/u);
          const sub = parts[1] ?? 'list';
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
          } else if (sub === 'use' && parts[2]) {
            domain = app.domains.use(parts[2]);
            activeTask = undefined;
            attachedSubtask = undefined;
            chatSession = app.chat.getOrCreateLatestChatSession(domain, options.cwd);
            process.stdout.write(
              `${fmt.green(`Switched to domain '${domain.slug}'`)} (session ${chatSession.id})\n\n`,
            );
          } else if (sub === 'new' && parts[2]) {
            const slug = parts[2];
            const name = parts.slice(3).join(' ') || slug;
            const created = app.domains.create({ slug, name });
            process.stdout.write(`${fmt.green(`Created domain '${created.slug}'`)} (${created.name})\n\n`);
          } else {
            process.stdout.write(`${fmt.yellow('Usage: $domain [list | use <slug> | new <slug> <name>]')}\n\n`);
          }
          continue;
        }

        if (trimmed.startsWith('$new')) {
          const title = trimmed.slice(4).trim() || undefined;
          activeTask = undefined;
          attachedSubtask = undefined;
          chatSession = app.chat.createChatSession({
            domainSlug: domain.slug,
            ...(title ? { title } : {}),
            ...(bindingOverride ? { binding: bindingOverride } : {}),
            ...(options.cwd ? { cwd: options.cwd } : {}),
          });
          process.stdout.write(`${fmt.green(`Started new chat session ${chatSession.id}`)}\n\n`);
          continue;
        }

        if (trimmed === '$sessions') {
          const sessions = app.chat.listChatSessions(domain.slug);
          process.stdout.write(
            `${renderTable(
              ['Current', 'ID', 'Title', 'Agent', 'Updated'],
              sessions.map((s) => [
                !activeTask && s.id === chatSession.id ? '*' : '',
                s.id,
                s.title.slice(0, 42),
                formatBinding(s.binding),
                s.updatedAt.slice(0, 19),
              ]),
            )}\n\n`,
          );
          continue;
        }

        if (trimmed.startsWith('$use ')) {
          const targetId = trimmed.slice(5).trim();
          chatSession = app.chat.getSession(targetId);
          activeTask = undefined;
          attachedSubtask = undefined;
          process.stdout.write(`${fmt.green(`Resumed session ${chatSession.id}`)} (${chatSession.title})\n\n`);
          continue;
        }

        if (
          trimmed === '$permission' ||
          trimmed.startsWith('$permission ') ||
          trimmed === '$perm' ||
          trimmed.startsWith('$perm ')
        ) {
          const arg = trimmed.replace(/^\$(?:permission|perm)\b/u, '').trim();
          if (!arg) {
            const nextIdx = (PERMISSION_MODES.indexOf(permissionMode) + 1) % PERMISSION_MODES.length;
            permissionMode = PERMISSION_MODES[nextIdx]!;
          } else {
            permissionMode = parsePermissionModeStrict(arg);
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

        if (trimmed.startsWith('$promote')) {
          const title = trimmed.slice(8).trim() || undefined;
          activeTask = app.planner.promoteSessionToTask(chatSession.id, {
            ...(title ? { title } : {}),
            permissionMode,
            ...(bindingOverride ? { binding: bindingOverride } : {}),
          });
          attachedSubtask = undefined;
          process.stdout.write(
            `${fmt.green(`Promoted chat to task ${activeTask.code}`)}: ${activeTask.title}\n` +
              `${fmt.dim('Next: run $plan to generate a structured 4-section plan.')}\n\n`,
          );
          continue;
        }

        if (trimmed.startsWith('$task')) {
          const rest = trimmed.slice(5).trim();
          if (!rest || rest === 'list' || rest.startsWith('list ')) {
            const listFlags = rest.startsWith('list ') ? rest.slice(5).trim().toLowerCase() : '';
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
          } else if (rest === 'archive' || rest.startsWith('archive ')) {
            const arg = rest.slice(7).trim();
            let target: Task | undefined;
            let reason: string | undefined;
            if (!arg) {
              target = activeTask;
            } else {
              const sp = arg.indexOf(' ');
              const firstTok = sp >= 0 ? arg.slice(0, sp) : arg;
              const tail = sp >= 0 ? arg.slice(sp + 1).trim() : undefined;
              const exact = app.store.getTaskByRef(firstTok);
              if (exact) {
                target = exact;
                reason = tail || undefined;
              } else {
                target = app.planner.resolveTaskOrThrow(arg, { domainSlug: domain.slug });
              }
            }
            if (!target) {
              process.stdout.write(`${fmt.yellow('No active task. Usage: $task archive [code|query] [reason]')}\n\n`);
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
          } else if (rest === 'unarchive' || rest.startsWith('unarchive ')) {
            const query = rest.slice(9).trim();
            if (!query) {
              process.stdout.write(`${fmt.yellow('Usage: $task unarchive <code|query>')}\n\n`);
            } else {
              const target = app.planner.resolveTaskOrThrow(query, {
                domainSlug: domain.slug,
                archived: 'only',
              });
              const restored = app.backgroundTasks.unarchiveTask(target.id);
              process.stdout.write(
                `${fmt.green(`Unarchived task ${restored.code}`)}: ${restored.title}\n\n`,
              );
            }
          } else if (rest === 'archives' || rest === 'archived') {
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
          } else if (rest === 'exit') {
            activeTask = undefined;
            attachedSubtask = undefined;
            process.stdout.write(`${fmt.green(`Returned to general chat (${chatSession.id})`)}\n\n`);
          } else if (rest === 'show' || rest.startsWith('show ')) {
            const targetQuery = rest.slice(4).trim();
            const target = targetQuery
              ? app.planner.resolveTaskOrThrow(targetQuery, {
                  domainSlug: domain.slug,
                  archived: 'all',
                })
              : activeTask;
            if (!target) {
              process.stdout.write(`${fmt.yellow('No active task selected. Use $task use <code|query>.')}\n\n`);
            } else {
              const ov = app.orchestrator.getOverview(target.id);
              if (activeTask?.id === ov.task.id) {
                activeTask = ov.task;
              }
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
            }
          } else if (rest === 'auto' || rest.startsWith('auto ')) {
            const arg = rest.slice(4).trim().toLowerCase();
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
          } else if (rest.startsWith('policy ')) {
            if (!activeTask) {
              process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            } else {
              const tokens = rest.slice(7).trim().split(/\s+/u).filter(Boolean);
              const patch: Record<string, unknown> = {};
              const reasonParts: string[] = [];
              for (const tok of tokens) {
                if (tok === 'simple' || tok === 'medium' || tok === 'complex') {
                  patch['tier'] = parseTaskTierStrict(tok);
                } else if (tok.startsWith('tier=')) {
                  patch['tier'] = parseTaskTierStrict(tok.slice(5));
                } else if (tok.startsWith('plan=')) {
                  patch['planMode'] = parsePlanModeStrict(tok.slice(5));
                } else if (tok.startsWith('exec=')) {
                  patch['executionMode'] = parseExecutionModeStrict(tok.slice(5));
                } else if (tok.startsWith('verify=')) {
                  patch['verificationMode'] = parseVerificationModeStrict(tok.slice(7));
                } else {
                  reasonParts.push(tok);
                }
              }
              activeTask = app.planner.updateTaskPolicy(
                activeTask.id,
                patch as TaskExecutionPolicyPatch,
                {
                  ...(reasonParts.length > 0 ? { reason: reasonParts.join(' ') } : {}),
                  actor: 'user',
                },
              );
              process.stdout.write(
                `${fmt.green(`Updated ${activeTask.code}`)}: tier=${activeTask.tier} policy=${formatTaskPolicyCompact(activeTask.policy)}\n\n`,
              );
            }
          } else if (rest.startsWith('status ') || rest.startsWith('transition ')) {
            if (!activeTask) {
              process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            } else {
              const body = rest.replace(/^(?:status|transition)\s+/u, '').trim();
              const sp = body.indexOf(' ');
              const targetRaw = sp >= 0 ? body.slice(0, sp) : body;
              const reason = sp >= 0 ? body.slice(sp + 1).trim() : undefined;
              const res = app.planner.transitionTask(activeTask.id, parseTaskStatusStrict(targetRaw), {
                ...(reason ? { reason } : {}),
                actor: 'user',
              });
              activeTask = res.task;
              process.stdout.write(`${fmt.green(`Task ${activeTask.code} -> ${activeTask.status}`)}\n\n`);
            }
          } else if (rest === 'inbox') {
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
          } else if (rest === 'ack' || rest.startsWith('ack ')) {
            const arg = rest.slice(3).trim();
            const refs = arg ? arg.split(/[\s,]+/u).filter(Boolean) : [];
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
          } else if (rest === 'reply' || rest.startsWith('reply ')) {
            const body = rest.slice(5).trim();
            const sepIdx = body.indexOf('::');
            const sp = body.indexOf(' ');
            const targetQuery = sepIdx >= 0 ? body.slice(0, sepIdx).trim() : sp >= 0 ? body.slice(0, sp).trim() : '';
            const followUpPrompt = sepIdx >= 0 ? body.slice(sepIdx + 2).trim() : sp >= 0 ? body.slice(sp + 1).trim() : '';
            if (!targetQuery || !followUpPrompt) {
              process.stdout.write(`${fmt.yellow('Usage: $task reply <code|query> [::] <follow-up prompt>')}\n\n`);
            } else {
              const target = app.planner.resolveTaskOrThrow(targetQuery, { domainSlug: domain.slug });
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const handle = app.backgroundTasks.dispatchTaskTurn({
                taskRef: target.id,
                input: followUpPrompt,
                displayInput: followUpPrompt,
                permissionMode,
                outputMode,
                ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                onEvent: (ev) => renderer.onEvent(ev),
                onAskPermission,
              });
              const finished = await withWorking(() => handle.promise);
              renderer.flush();
              process.stdout.write(
                `\n${fmt.green(`Replied to ${finished.code}`)} -> ${finished.status}\n\n`,
              );
            }
          } else if (rest === 'complete' || rest.startsWith('complete ')) {
            const rawArg = rest.slice(8).trim();
            let target: Task | undefined = activeTask;
            let summary: string | undefined;
            if (rawArg) {
              const sepIdx = rawArg.indexOf('::');
              const headPart = (sepIdx >= 0 ? rawArg.slice(0, sepIdx) : rawArg).trim();
              const sepSummary = sepIdx >= 0 ? rawArg.slice(sepIdx + 2).trim() || undefined : undefined;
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
                summary = rawArg;
              } else {
                target = app.planner.resolveTaskOrThrow(rawArg, { domainSlug: domain.slug });
              }
            }
            if (!target) {
              process.stdout.write(`${fmt.yellow('No active task. Usage: $task complete [code|query] [:: <summary>]')}\n\n`);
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
          } else if (rest === 'pause' || rest.startsWith('pause ')) {
            const arg = rest.slice(5).trim();
            let target: Task | undefined;
            let reason: string | undefined;
            if (!arg) {
              target = activeTask;
            } else {
              const sp = arg.indexOf(' ');
              const firstTok = sp >= 0 ? arg.slice(0, sp) : arg;
              const tail = sp >= 0 ? arg.slice(sp + 1).trim() : undefined;
              const exact = app.store.getTaskByRef(firstTok);
              if (exact) {
                target = exact;
                reason = tail || undefined;
              } else if (activeTask) {
                target = activeTask;
                reason = arg;
              } else {
                target = app.planner.resolveTaskOrThrow(arg, { domainSlug: domain.slug });
              }
            }
            if (!target) {
              process.stdout.write(`${fmt.yellow('No active task. Usage: $task pause [code|query] [reason]')}\n\n`);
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
          } else if (rest === 'resume' || rest.startsWith('resume ')) {
            const rawArg = rest.slice(6).trim();
            const sepIdx = rawArg.indexOf('::');
            let head = (sepIdx >= 0 ? rawArg.slice(0, sepIdx) : rawArg).trim();
            const resumePrompt = sepIdx >= 0 ? rawArg.slice(sepIdx + 2).trim() || undefined : undefined;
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
              process.stdout.write(`${fmt.yellow('No active task. Usage: $task resume [code|query] [:: <note>]')}\n\n`);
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
              const finalTask = await withWorking(() => resumed.handle.promise);
              renderer.flush();
              activeTask = finalTask;
              process.stdout.write(
                `\n${fmt.bold(`Resumed ${finalTask.code} (${resumed.mode}) -> ${finalTask.status}`)}\n\n`,
              );
            }
          } else if (rest === 'run' || rest.startsWith('run ')) {
            const rawArg = rest.slice(3).trim();
            const tokens = rawArg ? rawArg.split(/\s+/u).filter(Boolean) : [];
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
              process.stdout.write(`${fmt.yellow('No active task. Usage: $task run [code|query] [concurrency]')}\n\n`);
            } else {
              activeTask = target;
              attachedSubtask = undefined;
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const res = await withWorking(() =>
                app.orchestrator.runTask(target.id, {
                  concurrency,
                  permissionMode,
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
            }
          } else if (/^(?:rm|delete|del|abort)(?:\s+.*)?$/iu.test(rest)) {
            const targetQuery = rest.replace(/^(?:rm|delete|del|abort)\s*/iu, '').trim();
            const target = targetQuery
              ? app.planner.resolveTaskOrThrow(targetQuery, {
                  domainSlug: domain.slug,
                  archived: 'all',
                })
              : activeTask;
            if (!target) {
              process.stdout.write(`${fmt.yellow('No active task. Usage: $task rm <archived code|query>')}\n\n`);
            } else {
              const res = app.backgroundTasks.abortTask(target.id);
              if (activeTask?.id === res.task.id) {
                activeTask = undefined;
                attachedSubtask = undefined;
              }
              process.stdout.write(
                `${fmt.green(`Deleted task ${res.task.code}`)}: ${res.task.title}\n\n`,
              );
            }
          } else if (rest === 'cancel' || rest.startsWith('cancel ')) {
            const arg = rest.slice(6).trim();
            let target: Task | undefined;
            let reason: string | undefined;
            if (!arg) {
              target = activeTask;
            } else {
              const sp = arg.indexOf(' ');
              const firstTok = sp >= 0 ? arg.slice(0, sp) : arg;
              const tail = sp >= 0 ? arg.slice(sp + 1).trim() : undefined;
              const exact = app.store.getTaskByRef(firstTok);
              if (exact) {
                target = exact;
                reason = tail || undefined;
              } else {
                target = app.planner.resolveTaskOrThrow(arg, { domainSlug: domain.slug });
              }
            }
            if (!target) {
              process.stdout.write(`${fmt.yellow('No active task. Usage: $task cancel <code|query> [reason]')}\n\n`);
            } else {
              const res = app.backgroundTasks.cancelTask(target.id, reason);
              if (activeTask?.id === res.task.id) {
                activeTask = res.task;
              }
              process.stdout.write(
                `${fmt.green(`Cancelled task ${res.task.code}`)}: ${res.task.title}\n\n`,
              );
            }
          } else if (/^(?:prune|clean)(?:\s+.*)?$/iu.test(rest)) {
            const flags = rest.replace(/^(?:prune|clean)\s*/iu, '').trim().toLowerCase();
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
          } else if (rest === 'rename' || rest.startsWith('rename ')) {
            const body = rest.slice(6).trim();
            if (!body) {
              process.stdout.write(`${fmt.yellow('Usage: $task rename [code] <new title>')}\n\n`);
            } else {
              const sp = body.indexOf(' ');
              const firstTok = sp >= 0 ? body.slice(0, sp) : body;
              const tail = sp >= 0 ? body.slice(sp + 1).trim() : '';
              const exact = tail ? app.store.getTaskByRef(firstTok) : undefined;
              const target = exact ?? activeTask;
              const nextTitle = exact ? tail : body;
              if (!target) {
                process.stdout.write(`${fmt.yellow('No active task. Usage: $task rename <code> <new title>')}\n\n`);
              } else {
                const renamed = app.planner.renameTask(target.id, nextTitle);
                if (activeTask?.id === renamed.id) activeTask = renamed;
                process.stdout.write(
                  `${fmt.green(`Renamed ${renamed.code}`)} -> ${renamed.title}\n\n`,
                );
              }
            }
          } else if (rest === 'use' || rest.startsWith('use ')) {
            const query = rest.slice(3).trim();
            if (!query) {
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
              const resolved = app.planner.resolveTaskQuery(query, { domainSlug: domain.slug });
              if (resolved.kind === 'exact' || resolved.kind === 'unique') {
                activeTask = resolved.task;
                attachedSubtask = undefined;
                process.stdout.write(
                  `${fmt.green(`Switched to task ${activeTask.code}`)} [${activeTask.tier}] (${activeTask.title} | ${activeTask.status})\n\n`,
                );
              } else if (resolved.kind === 'ambiguous') {
                process.stdout.write(
                  `${fmt.yellow(`Multiple tasks match '${query}':`)}\n` +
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
                  `${fmt.yellow(`No task matching '${query}' in domain '${domain.slug}'.`)}\n\n`,
                );
              }
            }
          } else if (rest.startsWith('new ')) {
            let body = rest.slice(4).trim();
            let tier: ReturnType<typeof parseTaskTierStrict> | undefined;
            const tierFlagMatch = /^--tier\s+(\S+)\s+/u.exec(body);
            if (tierFlagMatch?.[1]) {
              tier = parseTaskTierStrict(tierFlagMatch[1]);
              body = body.slice(tierFlagMatch[0].length).trim();
            }
            const sepIdx = body.indexOf('::');
            const title = (sepIdx >= 0 ? body.slice(0, sepIdx) : body).trim();
            const problem = (sepIdx >= 0 ? body.slice(sepIdx + 2) : body).trim();
            activeTask = app.planner.createTask({
              domainSlug: domain.slug,
              title,
              problem,
              ...(tier ? { tier } : {}),
              permissionMode,
              ...(options.cwd ? { cwd: options.cwd } : {}),
              ...(bindingOverride ? { binding: bindingOverride } : {}),
            });
            attachedSubtask = undefined;
            process.stdout.write(
              `${fmt.green(`Created task ${activeTask.code}`)} [${activeTask.tier} · ${formatTaskPolicyCompact(activeTask.policy)}]: ${activeTask.title}\n\n`,
            );
          } else {
            process.stdout.write(
              `${fmt.yellow('Usage: $task [list | show [query] | use <code|query> | exit | new [--tier ...] <title> [:: <problem>] | run [query] [c] | pause [query] [reason] | resume [query] [:: <note>] | reply <code|query> <prompt> | complete [code|query] [summary] | ack [code|all] | inbox | cancel [query] | rm [query] | prune [--all] | rename [code] <title> | policy <...> | status <next> | auto [on|off]]')}\n\n`,
            );
          }
          continue;
        }

        if (trimmed === '$inbox') {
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

        if (trimmed.startsWith('$')) {
          const shSpace = trimmed.indexOf(' ');
          const shCmd = (shSpace >= 0 ? trimmed.slice(1, shSpace) : trimmed.slice(1)).toLowerCase();
          const shRest = shSpace >= 0 ? trimmed.slice(shSpace + 1).trim() : '';
          if (isTaskLaunchPresetCommand(shCmd)) {
            const preset: TaskPreset = shCmd;
            const spec = getTaskLaunchPreset(preset);
            const parsed = parsePresetLaunchArgs(shRest);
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
              permissionMode,
              outputMode,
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
            const finalTask = await withWorking(() => handle.promise);
            renderer.flush();
            activeTask = finalTask;
            process.stdout.write(
              `\n${fmt.dim(`Task ${finalTask.code} -> ${finalTask.status}`)}\n\n`,
            );
            continue;
          }
          if (isTaskContextShorthandCommand(shCmd)) {
            if (!activeTask) {
              process.stdout.write(
                `${fmt.yellow(`'$${shCmd}' requires an active task context. Use '$task use <code|query>' or '$task ${shCmd}'.`)}\n\n`,
              );
              continue;
            }
            if (shCmd === 'archive') {
              const res = app.backgroundTasks.archiveTask(activeTask.id, shRest || undefined);
              if (activeTask.id === res.task.id) {
                activeTask = undefined;
                attachedSubtask = undefined;
              }
              process.stdout.write(
                `${fmt.green(`Archived task ${res.task.code}`)}: ${res.task.title}\n\n`,
              );
              continue;
            }
            if (shCmd === 'pause') {
              const res = app.backgroundTasks.pauseOrCancelTask(activeTask.id, shRest || undefined);
              activeTask = res.task;
              const chk = app.checkpoints.getLatest(res.task.id);
              process.stdout.write(
                `${fmt.green(`Paused task ${res.task.code}`)}${chk ? ` (checkpoint v${chk.version} saved)` : ''}\n\n`,
              );
              continue;
            }
            if (shCmd === 'resume') {
              const parsed = parseTaskContextResumeArgs(shRest);
              attachedSubtask = undefined;
              const renderer = createStreamRenderer({
                ...(options.showThinking ? { showThinking: true } : {}),
              });
              const resumed = app.backgroundTasks.dispatchResumeTask({
                taskRef: activeTask.id,
                ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
                ...(parsed.resetFailed ? { resetFailed: true } : {}),
                permissionMode,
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
              const finalTask = await withWorking(() => resumed.handle.promise);
              renderer.flush();
              activeTask = finalTask;
              process.stdout.write(
                `\n${fmt.bold(`Resumed ${finalTask.code} (${resumed.mode}) -> ${finalTask.status}`)}\n\n`,
              );
              continue;
            }
            if (shCmd === 'complete') {
              const summary = stripOptionalLeadingSeparator(shRest);
              const completed = app.handoffs.completeTaskFromMain(activeTask.id, {
                ...(summary ? { verificationSummary: summary } : {}),
                actor: 'user',
              });
              activeTask = completed;
              process.stdout.write(`${fmt.green(`Completed task ${completed.code}`)}\n\n`);
              continue;
            }
            if (shCmd === 'cancel') {
              const res = app.backgroundTasks.cancelTask(activeTask.id, shRest || undefined);
              activeTask = res.task;
              process.stdout.write(
                `${fmt.green(`Cancelled task ${res.task.code}`)}: ${res.task.title}\n\n`,
              );
              continue;
            }
            if (shCmd === 'rename') {
              if (!shRest) {
                process.stdout.write(`${fmt.yellow('Usage: $rename <new title>')}\n\n`);
                continue;
              }
              const renamed = app.planner.renameTask(activeTask.id, shRest);
              activeTask = renamed;
              process.stdout.write(`${fmt.green(`Renamed ${renamed.code}`)} -> ${renamed.title}\n\n`);
              continue;
            }
            if (shCmd === 'show') {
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
            if (shCmd === 'policy') {
              if (!shRest) {
                process.stdout.write(
                  `${fmt.yellow('Usage: $policy <simple|medium|complex|tier=...|plan=...|exec=...|verify=...> [reason]')}\n\n`,
                );
                continue;
              }
              const { patch, reason } = parseTaskPolicyArguments(shRest);
              activeTask = app.planner.updateTaskPolicy(activeTask.id, patch, {
                ...(reason ? { reason } : {}),
                actor: 'user',
              });
              process.stdout.write(
                `${fmt.green(`Updated ${activeTask.code}`)}: tier=${activeTask.tier} policy=${formatTaskPolicyCompact(activeTask.policy)}\n\n`,
              );
              continue;
            }
            if (shCmd === 'status') {
              if (!shRest) {
                process.stdout.write(`${fmt.yellow('Usage: $status <nextStatus> [reason]')}\n\n`);
                continue;
              }
              const sp = shRest.indexOf(' ');
              const targetRaw = sp >= 0 ? shRest.slice(0, sp) : shRest;
              const reason = sp >= 0 ? shRest.slice(sp + 1).trim() : undefined;
              const res = app.planner.transitionTask(activeTask.id, parseTaskStatusStrict(targetRaw), {
                ...(reason ? { reason } : {}),
                actor: 'user',
              });
              activeTask = res.task;
              process.stdout.write(`${fmt.green(`Task ${activeTask.code} -> ${activeTask.status}`)}\n\n`);
              continue;
            }
            if (shCmd === 'ack') {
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
        }

        if (trimmed === '$digest' || trimmed.startsWith('$digest ')) {
          const rawArg = trimmed.slice(7).trim();
          const sepIdx = rawArg.indexOf('::');
          const head = (sepIdx >= 0 ? rawArg.slice(0, sepIdx) : rawArg).trim();
          const userNote = sepIdx >= 0 ? rawArg.slice(sepIdx + 2).trim() || undefined : undefined;
          const refs = head ? head.split(/[\s,]+/u).filter(Boolean) : [];
          const targets = app.handoffs.resolveHandoffsForAction(
            domain.slug,
            refs.length === 0 || refs.some((r) => r.toLowerCase() === 'all') ? undefined : refs,
            { includeNonPendingForExplicitRef: refs.length > 0 && !refs.some((r) => r.toLowerCase() === 'all') },
          );
          if (targets.length === 0) {
            process.stdout.write(`${fmt.dim('(No pending task handoffs to digest)')}\n\n`);
            continue;
          }
          const orchSes = app.chat.getOrCreateOrchestratorSession(domain, options.cwd);
          const packet = app.handoffs.buildMainSessionDigestPrompt(targets, {
            ...(userNote ? { userNote } : {}),
          });
          const renderer = createStreamRenderer({
            ...(options.showThinking ? { showThinking: true } : {}),
          });
          const res = await withWorking(() =>
            app.chat.sendMessage({
              sessionId: orchSes.id,
              input: packet.input,
              displayInput: packet.displayInput,
              agentMode: 'orchestrator',
              disableAutoTaskCreate: true,
              permissionMode,
              outputMode,
              ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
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
          continue;
        }

        if (trimmed === '$plan') {
          if (!activeTask) {
            process.stdout.write(`${fmt.yellow('Select or create a task first ($task new or $promote).')}\n\n`);
            continue;
          }
          const renderer = createStreamRenderer({
            ...(options.showThinking ? { showThinking: true } : {}),
          });
          const res = await withWorking(() =>
            app.planner.generatePlan(activeTask!.id, {
              ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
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

        if (trimmed.startsWith('$revise ')) {
          if (!activeTask) {
            process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            continue;
          }
          const feedback = trimmed.slice(8).trim();
          const renderer = createStreamRenderer({
            ...(options.showThinking ? { showThinking: true } : {}),
          });
          const res = await withWorking(() =>
            app.planner.revisePlan(activeTask!.id, feedback, {
              ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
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

        if (trimmed === '$approve') {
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

        if (trimmed === '$split') {
          if (!activeTask) {
            process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            continue;
          }
          const res = await withWorking(() =>
            app.orchestrator.splitTaskWithAgent(activeTask!.id, {
              ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
            }),
          );
          process.stdout.write(
            `${fmt.green(`Split ${activeTask.code} into ${res.subtasks.length} subtask(s):`)}\n` +
              `${renderSubtaskTable(res.subtasks)}\n` +
              `${fmt.dim('Use $assign <key> <kind:id[@model]> to customize per-subtask agent+model, then $run.')}\n\n`,
          );
          continue;
        }

        if (trimmed === '$subtasks') {
          if (!activeTask) {
            process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            continue;
          }
          const subs = app.orchestrator.listSubtasks(activeTask.id);
          process.stdout.write(`${renderSubtaskTable(subs)}\n\n`);
          continue;
        }

        if (trimmed.startsWith('$assign ')) {
          if (!activeTask) {
            process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            continue;
          }
          const parts = trimmed.split(/\s+/u);
          const key = parts[1];
          const spec = parts[2];
          if (!key || !spec) {
            process.stdout.write(`${fmt.yellow('Usage: $assign <subtask-key> <kind:id[@model]|inherit>')}\n\n`);
            continue;
          }
          const parsedRole = parseRoleAssignReference(spec);
          if (parsedRole) {
            const updated = app.orchestrator.assignSubtaskRole(activeTask.id, key, parsedRole);
            process.stdout.write(
              `${fmt.green(`Assigned ${updated.key}`)} -> role:${parsedRole}\n\n`,
            );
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

        if (trimmed.startsWith('$run')) {
          if (!activeTask) {
            process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            continue;
          }
          const concArg = Number.parseInt(trimmed.split(/\s+/u)[1] ?? '1', 10);
          const concurrency = Number.isNaN(concArg) || concArg < 1 ? 1 : concArg;
          const renderer = createStreamRenderer({
            ...(options.showThinking ? { showThinking: true } : {}),
          });
          const res = await withWorking(() =>
            app.orchestrator.runTask(activeTask!.id, {
              concurrency,
              permissionMode,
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

        if (trimmed.startsWith('$attach ')) {
          if (!activeTask) {
            process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            continue;
          }
          const key = trimmed.slice(8).trim();
          const sub = app.store.getSubtaskByKey(activeTask.id, key);
          if (!sub) {
            process.stdout.write(`${fmt.red(`Subtask '${key}' not found in ${activeTask.code}`)}\n\n`);
            continue;
          }
          attachedSubtask = sub;
          process.stdout.write(
            `${fmt.magenta(`Attached to ${activeTask.code}/${sub.key}`)} (${sub.title} | ${formatBinding(sub.binding)})\n` +
              `${fmt.dim('Messages now go directly to this subtask agent. Use $done [summary] or $back to exit.')}\n\n`,
          );
          continue;
        }

        if (trimmed === '$back') {
          if (attachedSubtask) {
            attachedSubtask = undefined;
            process.stdout.write(`${fmt.green(`Returned to task ${activeTask?.code}`)}\n\n`);
          } else if (activeTask) {
            activeTask = undefined;
            process.stdout.write(`${fmt.green(`Returned to general chat (${chatSession.id})`)}\n\n`);
          }
          continue;
        }

        if (trimmed.startsWith('$done')) {
          if (!activeTask || !attachedSubtask) {
            process.stdout.write(`${fmt.yellow('Use $done while attached to a subtask ($attach <key>).')}\n\n`);
            continue;
          }
          const summary = trimmed.slice(5).trim() || 'Completed interactively via $attach.';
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

        if (trimmed.startsWith('$retry ')) {
          if (!activeTask) {
            process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            continue;
          }
          const parts = trimmed.split(/\s+/u);
          const key = parts[1];
          const newSpec = parts[2];
          if (!key) {
            process.stdout.write(`${fmt.yellow('Usage: $retry <subtask-key> [kind:id[@model]]')}\n\n`);
            continue;
          }
          const renderer = createStreamRenderer({
            ...(options.showThinking ? { showThinking: true } : {}),
          });
          const res = await withWorking(() =>
            app.orchestrator.retrySubtask(activeTask!.id, key, {
              ...(newSpec ? { newBinding: parseBindingSpec(newSpec) } : {}),
              permissionMode,
              callbacks: {
                onSubtaskEvent: (_s, ev) => renderer.onEvent(ev),
                onAskPermission,
              },
            }),
          );
          renderer.flush();
          process.stdout.write(`${fmt.green(`✓ [${res.subtask.key}] retry completed`)}\n\n`);
          continue;
        }

        if (trimmed.startsWith('$logs')) {
          if (!activeTask) {
            process.stdout.write(`${fmt.yellow('Select a task first.')}\n\n`);
            continue;
          }
          const key = trimmed.split(/\s+/u)[1];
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

        if (trimmed === '$preset' || trimmed === '$presets' || trimmed.startsWith('$preset ')) {
          const tokens = trimmed.split(/\s+/u).slice(1);
          const sub = (tokens[0] ?? 'list').toLowerCase();
          if (sub === 'list' || sub === 'ls') {
            const presets = app.agents.listAgentPresets();
            const activeId = app.agents.getActiveAgentPresetId();
            if (presets.length === 0) {
              process.stdout.write(`${fmt.dim('(No presets saved — use $preset save <name> or $preset add <name> <spec> --effort <level>)')}\n\n`);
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
                ...(next.binding.harnessKind !== 'acp' ? { llmHarnessKind: next.binding.harnessKind } : {}),
              });
              process.stdout.write(
                `${fmt.green(`Active preset -> ${next.id}`)} (${formatAgentPresetSpec(next)})\n\n`,
              );
            }
          } else if (sub === 'use' && tokens[1]) {
            const activated = app.agents.activateAgentPreset(tokens[1], { domain, permissionMode });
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
            const updated = app.agents.moveAgentPreset(tokens[1], Number.parseInt(tokens[2], 10));
            process.stdout.write(
              `${fmt.green(`Reordered presets -> ${updated.presets.map((p, idx) => `${idx + 1}.${p.id}`).join('  ')}`)}\n\n`,
            );
          } else {
            const direct = app.agents.getAgentPreset(sub);
            if (direct && tokens.length === 1) {
              const activated = app.agents.activateAgentPreset(direct.id, { domain, permissionMode });
              bindingOverride = activated.binding;
              reasoningEffort = direct.reasoningEffort;
              app.updateUiPreferences({
                reasoningEffort,
                ...(direct.binding.harnessKind !== 'acp' ? { llmHarnessKind: direct.binding.harnessKind } : {}),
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

        if (trimmed.startsWith('$agent ')) {
          const spec = trimmed.slice(7).trim();
          const resolved = app.agents.resolveBindingOrPresetSpec(spec, { permissionMode });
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
            process.stdout.write(`${fmt.green(`Agent override set to ${formatBinding(bindingOverride)}`)}\n\n`);
          }
          continue;
        }

        if (trimmed === '$output' || trimmed.startsWith('$output ')) {
          const arg = trimmed.slice(7).trim();
          if (!arg) {
            outputMode = toggleOutputMode(outputMode);
          } else {
            const parsed = parseOutputMode(arg);
            if (!parsed) {
              process.stdout.write(`${fmt.yellow('Usage: $output [standard | minimal]')}\n\n`);
              continue;
            }
            outputMode = parsed;
          }
          app.updateUiPreferences({ outputMode });
          process.stdout.write(
            `${fmt.green(`Output mode -> ${formatOutputModeDescription(outputMode)}`)}\n\n`,
          );
          continue;
        }

        if (trimmed === '$agents') {
          const settings = app.agents.getHarnixSettings();
          const providers = app.agents.listProviders();
          const acpEntries = Object.values(settings.acp.agents);
          process.stdout.write(`${fmt.bold('Default Harness:')} ${settings.defaultKind}\n`);
          process.stdout.write(
            `${fmt.bold('Providers (native/pi):')} ${providers.map((p) => `${p.id}(${p.defaultModel})`).join(', ') || '(none)'}\n`,
          );
          process.stdout.write(
            `${fmt.bold('ACP Agents:')} ${acpEntries.map((a) => `${a.id}${a.id === settings.acp.defaultAgentId ? '*' : ''}`).join(', ') || '(none — run orc agent discover --sync)'}\n\n`,
          );
          continue;
        }

        if (trimmed.startsWith('$probe')) {
          const kindArg = trimmed.split(/\s+/u)[1] as 'native' | 'pi' | 'acp' | undefined;
          const res = await withWorking(() =>
            app.agents.probe({
              ...(kindArg ? { kind: kindArg } : {}),
              cwd: activeTask?.cwd ?? chatSession.cwd,
            }),
          );
          process.stdout.write(
            `${res.ok ? fmt.green('OK') : fmt.red('FAIL')} [${res.kind}] ${res.message}\n\n`,
          );
          continue;
        }

        if (trimmed.startsWith('$role') || trimmed === '$roles') {
          const tokens = trimmed.split(/\s+/u).slice(1);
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
            process.stdout.write(`${fmt.green(`Role @${updated.id} -> ${updated.effectiveLabel}`)}\n\n`);
          } else if (sub === 'reset' && tokens[1]) {
            if (tokens[1].toLowerCase() === 'all') {
              app.roles.resetAllRoles(domain);
              process.stdout.write(`${fmt.green('Reset all roles to defaults')}\n\n`);
            } else {
              const updated = app.roles.resetRole(tokens[1], domain);
              process.stdout.write(`${fmt.green(`Reset @${updated.id} -> ${updated.effectiveLabel}`)}\n\n`);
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

        if (trimmed === '$review' || trimmed.startsWith('$review ')) {
          const rest = trimmed.slice(7).trim();
          const parsed = parseReviewCommandArgs(rest);
          const baseCwd = activeTask?.cwd ?? chatSession.cwd;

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
              process.stdout.write(`${fmt.dim('No ACP agents configured. Run "$agent discover" first.')}\n\n`);
            } else {
              process.stdout.write(
                `${renderTable(
                  ['ACP Agent', 'Native Review', 'Commands', 'Source', 'Detail'],
                  caps.map((c) => [
                    c.acpAgentId,
                    c.supported ? 'yes' : 'no',
                    c.supportedCommands.join(', ') || '-',
                    c.discoverySource,
                    c.error ?? c.note ?? (c.advertisedCommands.length > 0 ? `advertised: ${c.advertisedCommands.join(', ')}` : '-'),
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
                ...(parsed.defaultEngine !== undefined ? { defaultEngine: parsed.defaultEngine } : {}),
                ...(parsed.saveByDefault !== undefined ? { saveByDefault: parsed.saveByDefault } : {}),
              });
              process.stdout.write(
                `${fmt.green(`Updated review prefs: defaultEngine=${updated.defaultEngine ?? 'builtin (default)'} saveByDefault=${updated.saveByDefault ? 'on' : 'off'}`)}\n\n`,
              );
            } else {
              const prefs = app.review.getPreferences();
              process.stdout.write(
                `Review prefs: defaultEngine=${prefs.defaultEngine ?? 'builtin (default)'}  saveByDefault=${prefs.saveByDefault ? 'on' : 'off'}\n\n`,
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
            const report = await withWorking(() =>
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
                  fmt.yellow('  Choose scope: [1] uncommitted / [2] default-branch / [q] cancel: '),
                )
              )
                .trim()
                .toLowerCase();
              if (answer === '1' || answer === 'u' || answer === 'uncommitted') {
                chosenMode = 'uncommitted';
                await runOnce(chosenMode);
              } else if (answer === '2' || answer === 'b' || answer === 'branch' || answer === 'default-branch') {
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

        if (trimmed === '$orc' || trimmed.startsWith('$orc ')) {
          const rest = trimmed.slice(4).trim();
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
          const result = await withWorking(() =>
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

        if (trimmed.startsWith('$council ')) {
          const q = trimmed.slice(9).trim();
          const renderer = createStreamRenderer({
            ...(options.showThinking ? { showThinking: true } : {}),
          });
          const res = await withWorking(() =>
            app.delegations.runCouncil(q, {
              domainSlug: domain.slug,
              cwd: activeTask?.cwd ?? chatSession.cwd,
              parentSessionId: activeTask ? activeTask.orchestratorSessionId : chatSession.id,
              persistToSessionId: activeTask ? activeTask.orchestratorSessionId : chatSession.id,
              displayInput: trimmed,
              outputMode,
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

        // Direct @council / @explorer / @oracle / @designer / @fixer invocations
        const roleInvocation = parseRoleInvocation(trimmed);
        if (roleInvocation && roleInvocation.roleId !== 'orchestrator' && roleInvocation.prompt) {
          const renderer = createStreamRenderer({
            ...(options.showThinking ? { showThinking: true } : {}),
          });
          const targetSessionId = activeTask ? activeTask.orchestratorSessionId : chatSession.id;
          if (roleInvocation.roleId === 'council') {
            const res = await withWorking(() =>
              app.delegations.runCouncil(roleInvocation.prompt, {
                domainSlug: domain.slug,
                cwd: activeTask?.cwd ?? chatSession.cwd,
                parentSessionId: targetSessionId,
                persistToSessionId: targetSessionId,
                displayInput: trimmed,
                outputMode,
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
            const res = await withWorking(() =>
              app.delegations.runSpecialist(roleInvocation.roleId, roleInvocation.prompt, {
                domainSlug: domain.slug,
                cwd: activeTask?.cwd ?? chatSession.cwd,
                parentSessionId: targetSessionId,
                persistToSessionId: targetSessionId,
                displayInput: trimmed,
                mode: 'direct',
                permissionMode,
                outputMode,
                onEvent: renderer.onEvent,
                onAskPermission,
              }),
            );
            renderer.flush();
            if (!renderer.hasWrittenText() && res.content) {
              process.stdout.write(`${res.content}\n`);
            }
            for (const w of res.warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
            process.stdout.write(`${fmt.dim(`[@${roleInvocation.roleId} | ${res.bindingLabel}]`)}\n\n`);
          }
          continue;
        }

        // Regular chat message routed to attached subtask, task orchestrator, or general chat
        const renderer = createStreamRenderer({
          ...(options.showThinking ? { showThinking: true } : {}),
        });
        const result = await withWorking(() =>
          attachedSubtask && activeTask
            ? app.orchestrator.chatWithSubtask(activeTask.id, attachedSubtask.key, trimmed, {
                ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                permissionMode,
                reasoningEffort,
                outputMode,
                onEvent: renderer.onEvent,
                onAskPermission,
              })
            : app.chat.sendMessage({
                sessionId: activeTask ? activeTask.orchestratorSessionId : chatSession.id,
                input: trimmed,
                ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
                permissionMode,
                reasoningEffort,
                outputMode,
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
      } catch (err) {
        process.stdout.write(`${fmt.red(err instanceof Error ? err.message : String(err))}\n\n`);
      }
    }
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
    rl.close();
    if (replIpcServer) {
      await replIpcServer.close();
    }
    await herdr.release();
  }
}

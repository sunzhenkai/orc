#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import type { HarnessKind } from 'harnix';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import type { IpcContextScope, OrcIpcServer } from '../adapters/ipc/orc-ipc-server.js';
import type { DiagnosticsReport, DoctorEvolutionMode } from '../app/diagnostics-service.js';
import {
  formatMutationScope,
  formatMutationScopeTag,
  type MutationScopeOptions,
} from '../app/mutation-scope.js';
import type { OrcApp } from '../app/orc-app.js';
import type { ConfigAuditFilter } from '../domain/config-audit.js';
import { resolveCliLazyLoadEnabled } from '../domain/efficiency-flags.js';
import type { ExternalMcpTransportKind } from '../domain/external-mcp.js';
import type { SyncConflictResolution } from '../domain/sync.js';
import {
  normalizeLanguagePreference,
  requireLanguagePreference,
  resolveEffectiveLocale,
  setActiveLocale,
  type LanguagePreference,
} from '../domain/i18n.js';
import type { LifecycleHookTransportKind } from '../domain/lifecycle-hooks.js';
import type { ReviewEngine, ReviewScopeMode } from '../domain/review.js';
import type { CouncilSeat, SpecialistRoleId } from '../domain/roles.js';
import type {
  AgentBinding,
  DomainDecisionPolicyPatch,
  DomainDeliveryPolicyPatch,
  DomainKnowledgeRetrievalPolicyPatch,
  DomainPolicy,
  DomainPolicyPatch,
  DomainReviewPolicyPatch,
  DomainRoleOverridePatch,
  DomainRolesPolicyPatch,
  DomainSafetyPolicyPatch,
  DomainSessionPolicyPatch,
  OutputMode,
  PermissionMode,
  ProviderKind,
  ReasoningEffort,
  SessionArchiveFilter,
  WorkSession,
  WorkSessionPolicyPatch,
} from '../domain/types.js';
import { formatLanguageStatus, formatLocaleName, t } from '../i18n/index.js';
import type { AgentMode, AgentPluginContext } from '../plugins/types.js';
import { fmt, printJson } from './cli-format.js';
import {
  ConfigConfirmError,
  confirmConfigChange,
  type ConfigChangeItem,
  type ConfigChangePreview,
  type ConfigConfirmRuntime,
} from './config-confirm.js';
import type { ReplOptions } from './repl.js';

const DEFAULT_LEDGER_CONTRACT = 'ledger/v1';
const DEFAULT_LEDGER_HISTORY_LIMIT = 50;
const DEFAULT_PROMPT_OVERRIDE_MODE = 'append';

import { resolveRegistryScopeGuard } from './setting-command-helpers.js';

function buildCliScopeOptions(opts: {
  readonly domain?: unknown;
  readonly global?: unknown;
}): MutationScopeOptions {
  return {
    ...(typeof opts.domain === 'string' && opts.domain.trim()
      ? { domain: opts.domain.trim() }
      : {}),
    ...(opts.global === true ? { global: true } : {}),
  };
}

export type CliAppFactory = () => OrcApp | Promise<OrcApp>;

export interface BuildCliOptions {
  readonly confirmRuntime?: ConfigConfirmRuntime;
}

let orcAppModulePromise: Promise<typeof import('../app/orc-app.js')> | undefined;
const loadOrcApp = () => (orcAppModulePromise ??= import('../app/orc-app.js'));

let tuiModulePromise: Promise<typeof import('./tui/app.js')> | undefined;
const loadTui = () => (tuiModulePromise ??= import('./tui/app.js'));

let replModulePromise: Promise<typeof import('./repl.js')> | undefined;
const loadRepl = () => (replModulePromise ??= import('./repl.js'));

let renderModulePromise: Promise<typeof import('./render.js')> | undefined;
const loadRender = () => (renderModulePromise ??= import('./render.js'));

let mcpBridgeModulePromise: Promise<typeof import('../adapters/ipc/mcp-bridge.js')> | undefined;
const loadMcpBridge = () => (mcpBridgeModulePromise ??= import('../adapters/ipc/mcp-bridge.js'));

let domainTypesModulePromise: Promise<typeof import('../domain/types.js')> | undefined;
const loadDomainTypes = () => (domainTypesModulePromise ??= import('../domain/types.js'));

let decisionServiceModulePromise: Promise<typeof import('../app/decision-service.js')> | undefined;
const loadDecisionService = () => (decisionServiceModulePromise ??= import('../app/decision-service.js'));

let diagnosticsServiceModulePromise: Promise<typeof import('../app/diagnostics-service.js')> | undefined;
const loadDiagnosticsService = () =>
  (diagnosticsServiceModulePromise ??= import('../app/diagnostics-service.js'));

let issueLogServiceModulePromise: Promise<typeof import('../app/issue-log-service.js')> | undefined;
const loadIssueLogService = () => (issueLogServiceModulePromise ??= import('../app/issue-log-service.js'));

let updateServiceModulePromise: Promise<typeof import('../app/update-service.js')> | undefined;
const loadUpdateService = () => (updateServiceModulePromise ??= import('../app/update-service.js'));

let worktreeServiceModulePromise: Promise<typeof import('../app/worktree-service.js')> | undefined;
const loadWorktreeService = () => (worktreeServiceModulePromise ??= import('../app/worktree-service.js'));

let archiveGuardModulePromise: Promise<typeof import('../app/archive-guard.js')> | undefined;
const loadArchiveGuard = () => (archiveGuardModulePromise ??= import('../app/archive-guard.js'));

let capabilityServiceModulePromise: Promise<typeof import('../app/capability-service.js')> | undefined;
const loadCapabilityService = () =>
  (capabilityServiceModulePromise ??= import('../app/capability-service.js'));

let capabilityContractsModulePromise:
  | Promise<typeof import('../domain/capability-contracts.js')>
  | undefined;
const loadCapabilityContracts = () =>
  (capabilityContractsModulePromise ??= import('../domain/capability-contracts.js'));

let capabilityLedgerModulePromise: Promise<typeof import('../domain/capability-ledger.js')> | undefined;
const loadCapabilityLedger = () =>
  (capabilityLedgerModulePromise ??= import('../domain/capability-ledger.js'));

let capabilityTrackerModulePromise:
  | Promise<typeof import('../domain/capability-tracker.js')>
  | undefined;
const loadCapabilityTracker = () =>
  (capabilityTrackerModulePromise ??= import('../domain/capability-tracker.js'));

let externalMcpModulePromise: Promise<typeof import('../domain/external-mcp.js')> | undefined;
const loadExternalMcp = () => (externalMcpModulePromise ??= import('../domain/external-mcp.js'));

let lifecycleHooksModulePromise: Promise<typeof import('../domain/lifecycle-hooks.js')> | undefined;
const loadLifecycleHooks = () => (lifecycleHooksModulePromise ??= import('../domain/lifecycle-hooks.js'));

let skillPolicyModulePromise: Promise<typeof import('../domain/skill-policy.js')> | undefined;
const loadSkillPolicy = () => (skillPolicyModulePromise ??= import('../domain/skill-policy.js'));

let reviewServiceModulePromise: Promise<typeof import('../app/review-service.js')> | undefined;
const loadReviewService = () => (reviewServiceModulePromise ??= import('../app/review-service.js'));

let reviewDomainModulePromise: Promise<typeof import('../domain/review.js')> | undefined;
const loadReviewDomain = () => (reviewDomainModulePromise ??= import('../domain/review.js'));

let orcCommandModulePromise: Promise<typeof import('../domain/orc-command.js')> | undefined;
const loadOrcCommand = () => (orcCommandModulePromise ??= import('../domain/orc-command.js'));

let kbWrapCommandsModulePromise: Promise<typeof import('./kb-wrap-commands.js')> | undefined;
const loadKbWrapCommands = () => (kbWrapCommandsModulePromise ??= import('./kb-wrap-commands.js'));

let promptCommandsModulePromise: Promise<typeof import('./prompt-commands.js')> | undefined;
const loadPromptCommands = () => (promptCommandsModulePromise ??= import('./prompt-commands.js'));

let outputModeModulePromise: Promise<typeof import('../domain/output-mode.js')> | undefined;
const loadOutputMode = () => (outputModeModulePromise ??= import('../domain/output-mode.js'));

let rolesModulePromise: Promise<typeof import('../domain/roles.js')> | undefined;
const loadRoles = () => (rolesModulePromise ??= import('../domain/roles.js'));

let usageCommandModulePromise: Promise<typeof import('../domain/usage-command.js')> | undefined;
const loadUsageCommand = () => (usageCommandModulePromise ??= import('../domain/usage-command.js'));

/**
 * Eagerly preloads lazy-loaded CLI command and runtime modules.
 * Used when `ORC_EXP_CLI_LAZY_LOAD=0` rollback switch is active.
 */
export async function preloadCliModules(): Promise<void> {
  await Promise.all([
    loadOrcApp(),
    loadTui(),
    loadRepl(),
    loadRender(),
    loadMcpBridge(),
    loadDomainTypes(),
    loadDecisionService(),
    loadDiagnosticsService(),
    loadIssueLogService(),
    loadUpdateService(),
    loadWorktreeService(),
    loadArchiveGuard(),
    loadCapabilityService(),
    loadCapabilityContracts(),
    loadCapabilityLedger(),
    loadCapabilityTracker(),
    loadExternalMcp(),
    loadLifecycleHooks(),
    loadSkillPolicy(),
    loadReviewService(),
    loadReviewDomain(),
    loadOrcCommand(),
    loadKbWrapCommands(),
    loadPromptCommands(),
    loadOutputMode(),
    loadRoles(),
    loadUsageCommand(),
  ]);
}

function resolveLocalOrcBinPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'bin.js'),
    path.resolve(here, '../../dist/cli/bin.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

function resolveCliBinding(
  app: OrcApp,
  opts: { readonly domain?: string; readonly agent?: string; readonly model?: string },
  permissionMode?: PermissionMode,
): AgentBinding | undefined {
  if (opts.agent) {
    const domain = app.domains.resolve(opts.domain);
    return app.agents.resolveBindingOrPresetSpec(opts.agent, {
      ...(opts.model ? { model: opts.model } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      domain,
    }).binding;
  }
  if (opts.model) {
    const domain = app.domains.resolve(opts.domain);
    const resolved = app.agents.resolveBinding({
      domain,
      ...(permissionMode ? { permissionModeOverride: permissionMode } : {}),
    });
    return {
      ...resolved.binding,
      model: String(opts.model).trim(),
    };
  }
  return undefined;
}

async function withCliPermissionPrompt<T>(
  permissionMode: PermissionMode | undefined,
  isJson: boolean,
  fn: (
    onAskPermission: InteractivePermissionPrompt | undefined,
    nonTtyWarning?: string,
  ) => Promise<T>,
): Promise<T> {
  if (permissionMode !== 'ask') {
    return fn(undefined);
  }
  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !isJson;
  if (!isInteractive) {
    const warn =
      "Non-interactive execution with permissionMode='ask': write/exec tools require '--permission auto' or '--permission readonly'.";
    if (!isJson) {
      process.stderr.write(`${fmt.yellow(`Warning: ${warn}`)}\n`);
    }
    return fn(undefined, warn);
  }
  const [readline, { createTerminalPermissionPrompt }] = await Promise.all([
    import('node:readline/promises'),
    loadRepl(),
  ]);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  try {
    return await fn(createTerminalPermissionPrompt(rl));
  } finally {
    rl.close();
  }
}

interface CliIpcServerOptions {
  readonly domainSlug?: string;
  readonly workSessionId?: string;
  readonly sessionCode?: string;
  readonly taskKey?: string;
  readonly permissionMode?: PermissionMode;
  readonly outputMode?: OutputMode;
  readonly onAskPermission?: InteractivePermissionPrompt;
}

export async function withCliIpcServer<T>(
  app: OrcApp,
  options: CliIpcServerOptions,
  fn: (ipc: OrcIpcServer) => Promise<T>,
): Promise<T> {
  const [
    { OrcIpcServer: OrcIpcServerCtor },
    {
      createIpcGreyZoneDangerAssessor,
      isReadOnlyTaskRunInvocation,
      isWorkSessionWriteGated,
      resolveScopedWorkSessionPermissionMode,
    },
    { resolveScopedActiveMcpProfiles },
  ] = await Promise.all([
    import('../adapters/ipc/orc-ipc-server.js'),
    import('../adapters/ipc/ipc-scope-policy.js'),
    import('../app/active-turn-hooks.js'),
  ]);

  const fallbackDomain = app.domains.resolve(options.domainSlug);
  const defaultPermissionMode = options.permissionMode ?? app.getUiPreferences().permissionMode;

  const isWorkSessionWriteGatedById = (workSessionId: string | undefined): boolean =>
    isWorkSessionWriteGated(app, workSessionId);

  const ipc = new OrcIpcServerCtor({
    registry: app.plugins,
    getContext: (scope?: IpcContextScope): AgentPluginContext => {
      const wsId = scope?.workSessionId ?? options.workSessionId;
      const wsCode = scope?.sessionCode ?? options.sessionCode;
      if (wsId || wsCode) {
        const scopedWs = wsId
          ? app.store.getWorkSessionById(wsId)
          : app.store.getWorkSessionByRef(wsCode!);
        if (scopedWs) {
          const scopedDomain = app.store.getDomainById(scopedWs.domainId) ?? fallbackDomain;
          const scopedSessionId = scope?.sessionId ?? scopedWs.transcriptSessionId;
          const hook = app.turnHooks.get(scopedSessionId);
          const taskKey = scope?.taskKey ?? options.taskKey;
          const wsMode: AgentMode = taskKey ? 'task_worker' : 'work_session';
          const activeMcpProfiles = resolveScopedActiveMcpProfiles(
            app.getSkillPoliciesConfig(),
            { domainSlug: scopedDomain.slug, mode: wsMode },
            hook,
          );
          return {
            mode: wsMode,
            domainId: scopedDomain.id,
            domainSlug: scopedDomain.slug,
            sessionId: scopedSessionId,
            workSessionId: scopedWs.id,
            sessionCode: scopedWs.code,
            ...(taskKey ? { taskKey } : {}),
            cwd: scopedWs.cwd,
            permissionMode: resolveScopedWorkSessionPermissionMode(
              app,
              scopedWs,
              {
                ...(scope ?? {}),
                ...(taskKey ? { taskKey } : {}),
                sessionId: scopedSessionId,
              },
              defaultPermissionMode,
              options.permissionMode,
            ),
            ...(options.outputMode ? { outputMode: options.outputMode } : {}),
            ...(activeMcpProfiles ? { activeMcpProfiles } : {}),
            ...(hook?.includeDeferredTools ? { includeDeferredTools: true } : {}),
            ...(hook?.mainReadonlyGuard ? { mainReadonlyGuard: hook.mainReadonlyGuard } : {}),
            ...(hook?.onWorkSessionDispatched
              ? { onWorkSessionDispatched: hook.onWorkSessionDispatched }
              : {}),
            ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
          };
        }
      }
      if (scope?.sessionId) {
        const scopedSession = app.store.getSession(scope.sessionId);
        if (scopedSession) {
          const scopedDomain = app.store.getDomainById(scopedSession.domainId) ?? fallbackDomain;
          const scopedMode: AgentMode =
            scopedSession.kind === 'main'
              ? 'main'
              : scopedSession.kind === 'task_worker'
                ? 'task_worker'
                : 'work_session';
          const linkedWs = scopedSession.workSessionId
            ? app.store.getWorkSessionById(scopedSession.workSessionId)
            : undefined;
          const hook = app.turnHooks.get(scopedSession.id);
          const activeMcpProfiles = resolveScopedActiveMcpProfiles(
            app.getSkillPoliciesConfig(),
            { domainSlug: scopedDomain.slug, mode: scopedMode },
            hook,
          );
          return {
            mode: scopedMode,
            domainId: scopedDomain.id,
            domainSlug: scopedDomain.slug,
            sessionId: scopedSession.id,
            ...(linkedWs ? { workSessionId: linkedWs.id, sessionCode: linkedWs.code } : {}),
            ...(scope.taskKey ? { taskKey: scope.taskKey } : {}),
            cwd: scopedSession.cwd,
            permissionMode: linkedWs
              ? resolveScopedWorkSessionPermissionMode(
                  app,
                  linkedWs,
                  scope,
                  scopedSession.binding?.permissionMode ?? defaultPermissionMode,
                  options.permissionMode,
                )
              : options.permissionMode ??
                scopedSession.binding?.permissionMode ??
                defaultPermissionMode,
            ...(options.outputMode ? { outputMode: options.outputMode } : {}),
            ...(activeMcpProfiles ? { activeMcpProfiles } : {}),
            ...(hook?.includeDeferredTools ? { includeDeferredTools: true } : {}),
            ...(hook?.mainReadonlyGuard ? { mainReadonlyGuard: hook.mainReadonlyGuard } : {}),
            ...(hook?.onWorkSessionDispatched
              ? { onWorkSessionDispatched: hook.onWorkSessionDispatched }
              : {}),
            ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
          };
        }
      }
      const fallbackMode: AgentMode = options.taskKey ? 'task_worker' : 'work_session';
      const fallbackHook = scope?.sessionId ? app.turnHooks.get(scope.sessionId) : undefined;
      const fallbackActiveMcpProfiles = resolveScopedActiveMcpProfiles(
        app.getSkillPoliciesConfig(),
        { domainSlug: fallbackDomain.slug, mode: fallbackMode },
        fallbackHook,
      );
      return {
        mode: fallbackMode,
        domainId: fallbackDomain.id,
        domainSlug: fallbackDomain.slug,
        sessionId: scope?.sessionId ?? '',
        ...(options.taskKey ? { taskKey: options.taskKey } : {}),
        cwd: fallbackDomain.defaultCwd ?? process.cwd(),
        permissionMode: defaultPermissionMode,
        ...(options.outputMode ? { outputMode: options.outputMode } : {}),
        ...(fallbackActiveMcpProfiles ? { activeMcpProfiles: fallbackActiveMcpProfiles } : {}),
        ...(fallbackHook?.includeDeferredTools ? { includeDeferredTools: true } : {}),
        ...(fallbackHook?.mainReadonlyGuard
          ? { mainReadonlyGuard: fallbackHook.mainReadonlyGuard }
          : {}),
        ...(fallbackHook?.onWorkSessionDispatched
          ? { onWorkSessionDispatched: fallbackHook.onWorkSessionDispatched }
          : {}),
        ...(options.onAskPermission ? { onAskPermission: options.onAskPermission } : {}),
      };
    },
    onAskPermission: () => options.onAskPermission,
    isWorkspaceReadOnly: (scope?: IpcContextScope) => {
      if (scope?.sessionId) {
        const s = app.store.getSession(scope.sessionId);
        if (s?.kind === 'main') return true;
      }
      const targetId =
        scope?.workSessionId ??
        (scope?.sessionCode ? app.store.getWorkSessionByRef(scope.sessionCode)?.id : undefined) ??
        options.workSessionId ??
        (options.sessionCode ? app.store.getWorkSessionByRef(options.sessionCode)?.id : undefined);
      if (targetId) {
        return isWorkSessionWriteGatedById(targetId);
      }
      return false;
    },
    isReadOnlyPluginInvocation: (toolName, args, scope) => {
      const targetId =
        scope?.workSessionId ??
        (scope?.sessionCode ? app.store.getWorkSessionByRef(scope.sessionCode)?.id : undefined) ??
        options.workSessionId ??
        (options.sessionCode
          ? app.store.getWorkSessionByRef(options.sessionCode)?.id
          : undefined);
      return isReadOnlyTaskRunInvocation(app, targetId, toolName, args);
    },
    getDangerGuard: () => app.getUiPreferences().dangerGuard,
    assessGreyZoneDanger: createIpcGreyZoneDangerAssessor(app, () => ({
      domainId: fallbackDomain.id,
      cwd: fallbackDomain.defaultCwd ?? process.cwd(),
    })),
    approvalStore: app.permissionApprovals,
    turnDangerGrants: app.turnDangerGrants,
    issueLog: app.issueLog,
  });

  const buildWorkSessionMcpBridge = (ws: WorkSession) => {
    if (!ipc.url || !ipc.configPath) return undefined;
    const scope: IpcContextScope = {
      sessionId: ws.transcriptSessionId,
      workSessionId: ws.id,
      sessionCode: ws.code,
    };
    return {
      mcpServers: [ipc.buildMcpServerConfig(resolveLocalOrcBinPath(), scope)],
      extraEnvOverrides: ipc.buildEnvOverrides(scope),
    };
  };

  try {
    await ipc.start();
    app.workSessionRunner.setDefaultRuntimeProviders({
      buildMcpBridge: buildWorkSessionMcpBridge,
      ...(options.onAskPermission ? { onAskPermission: () => options.onAskPermission } : {}),
    });
    app.sessionTasks.setDefaultTaskMcpBridgeProvider((ws, task) => {
      if (!ipc.url || !ipc.configPath) return undefined;
      const scope: IpcContextScope = {
        ...(task.workerSessionId ? { sessionId: task.workerSessionId } : {}),
        workSessionId: ws.id,
        sessionCode: ws.code,
        taskKey: task.key ?? task.id,
      };
      return {
        mcpServers: [ipc.buildMcpServerConfig(resolveLocalOrcBinPath(), scope)],
        extraEnvOverrides: ipc.buildEnvOverrides(scope),
      };
    });
    app.sessionTasks.setDefaultWorkSessionMcpBridgeProvider(buildWorkSessionMcpBridge);
    return await fn(ipc);
  } finally {
    app.workSessionRunner.setDefaultRuntimeProviders({});
    app.sessionTasks.setDefaultTaskMcpBridgeProvider(undefined);
    app.sessionTasks.setDefaultWorkSessionMcpBridgeProvider(undefined);
    await ipc.close().catch(() => {});
  }
}

async function startInteractiveConsole(
  app: OrcApp,
  options: ReplOptions & { readonly plain?: boolean },
): Promise<void> {
  app.recoverStaleRuns();
  const useTui =
    !options.plain &&
    process.env['ORC_PLAIN_REPL'] !== '1' &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (useTui) {
    const { startMissionDeckTui } = await loadTui();
    await startMissionDeckTui(app, options);
    return;
  }
  const { startChatRepl } = await loadRepl();
  await startChatRepl(app, options);
}

function extractCliLangArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') break;
    if (token === '--lang' && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (token.startsWith('--lang=')) {
      return token.slice('--lang='.length);
    }
  }
  return undefined;
}

function peekPersistedLanguagePreference(env: NodeJS.ProcessEnv = process.env): LanguagePreference | undefined {
  try {
    const orcHome = env['ORC_HOME'] || path.join(os.homedir(), '.orc');
    const dbPath = path.join(orcHome, 'orc.db');
    if (!fs.existsSync(dbPath)) return undefined;
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db
        .prepare('SELECT value_json FROM settings WHERE key = ?')
        .get('ui_preferences') as { value_json?: string } | undefined;
      if (!row?.value_json) return undefined;
      const parsed = JSON.parse(row.value_json) as { language?: unknown };
      return normalizeLanguagePreference(parsed.language);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export function initCliLocale(argv: readonly string[] = process.argv.slice(2)): void {
  const cliLang = extractCliLangArg(argv);
  const preference =
    cliLang === undefined && !process.env['ORC_LANG']
      ? peekPersistedLanguagePreference()
      : undefined;
  const info = resolveEffectiveLocale({
    ...(cliLang !== undefined ? { cliLang } : {}),
    ...(preference !== undefined ? { preference } : {}),
  });
  setActiveLocale(info.locale);
}

export function buildCli(appFactory?: CliAppFactory, cliOptions?: BuildCliOptions): Command {
  const program = new Command();
  program
    .name('orc')
    .description(t('cli.program.desc'))
    .version('0.1.0')
    .enablePositionalOptions();

  const isYesConfirmed = (opts?: { readonly yes?: boolean }): boolean =>
    Boolean(opts?.yes || program.opts<{ readonly yes?: boolean }>().yes);

  const confirmConfig = (
    preview: ConfigChangePreview,
    opts?: { readonly yes?: boolean; readonly json?: boolean },
  ): Promise<boolean> =>
    confirmConfigChange(preview, {
      yes: isYesConfirmed(opts),
      json: Boolean(opts?.json),
      ...(cliOptions?.confirmRuntime ? { runtime: cliOptions.confirmRuntime } : {}),
    });

  async function withApp<T>(
    fn: (app: OrcApp) => Promise<T>,
    options: { readonly handleSignals?: boolean } = {},
  ): Promise<T> {
    const app = appFactory ? await appFactory() : (await loadOrcApp()).createOrcApp();
    const handleSignals = options.handleSignals !== false;
    let shuttingDown = false;
    const onSignal = (sig: NodeJS.Signals) => {
      if (shuttingDown) return;
      shuttingDown = true;
      const code = sig === 'SIGINT' ? 130 : 143;
      void app
        .close()
        .catch(() => {})
        .finally(() => {
          process.exit(code);
        });
    };
    if (handleSignals) {
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
    }
    try {
      const { runWithConfigAuditContext } = await import('../domain/config-audit.js');
      return await runWithConfigAuditContext({ source: 'cli' }, () => fn(app));
    } catch (err) {
      if (!(err instanceof ConfigConfirmError)) {
        app.issueLog.recordRuntimeError({
          source: 'cli',
          code: 'CLI_COMMAND_FAILED',
          error: err,
          metadata: { argv: process.argv.slice(2, 6) },
        });
      }
      throw err;
    } finally {
      if (handleSignals) {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
      }
      if (!shuttingDown) {
        await app.close();
      }
    }
  }

  // Default command: interactive Mission Deck TUI (falls back to plain REPL when non-TTY or --plain)
  program
    .option('-y, --yes', t('cli.opt.yes'))
    .option('-d, --domain <slug>', t('cli.opt.domain'))
    .option('-s, --session <id>', t('cli.opt.session'))
    .option('-a, --agent <spec>', t('cli.opt.agent'))
    .option('-m, --model <model>', t('cli.opt.model'))
    .option('-p, --permission <mode>', t('cli.opt.permission'))
    .option('--output-mode <mode>', t('cli.opt.outputMode'))
    .option('--lang <lang>', t('lang.cli.option'))
    .option('--cwd <dir>', t('cli.opt.cwd'))
    .option('--thinking', t('cli.opt.thinking'))
    .option('--plain', t('cli.opt.plain'))
    .action(async (opts) => {
      const { parsePermissionModeStrict } = await loadDomainTypes();
      const { requireOutputMode } = await loadOutputMode();
      await withApp(async (app) => {
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const outputMode = opts.outputMode ? requireOutputMode(String(opts.outputMode)) : undefined;
        const language = opts.lang ? requireLanguagePreference(String(opts.lang)) : undefined;
        if (language) app.syncActiveLocale(language);
        const binding = resolveCliBinding(app, opts, permissionMode);
        await startInteractiveConsole(app, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          ...(opts.session ? { sessionId: opts.session } : {}),
          ...(binding ? { binding } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(outputMode ? { outputMode } : {}),
          ...(language ? { language } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.thinking ? { showThinking: true } : {}),
          ...(opts.plain ? { plain: true } : {}),
        });
      }, { handleSignals: false });
    });

  // ---- chat ----
  program
    .command('chat [message]')
    .description(t('cli.cmd.chat'))
    .option('-d, --domain <slug>', t('cli.opt.domain'))
    .option('-s, --session <id>', t('cli.opt.session'))
    .option('-a, --agent <spec>', t('cli.opt.agent'))
    .option('-m, --model <model>', t('cli.opt.model'))
    .option('-p, --permission <mode>', t('cli.opt.permission'))
    .option('--output-mode <mode>', t('cli.opt.outputMode'))
    .option('--lang <lang>', t('lang.cli.option'))
    .option('--cwd <dir>', t('cli.opt.cwd'))
    .option('--thinking', t('cli.opt.thinking'))
    .option('--plain', t('cli.opt.plain'))
    .option('--json', t('cli.opt.json'))
    .action(async (message: string | undefined, opts) => {
      const { parsePermissionModeStrict } = await loadDomainTypes();
      const { requireOutputMode } = await loadOutputMode();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const explicitPermission = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const outputMode = opts.outputMode ? requireOutputMode(String(opts.outputMode)) : undefined;
        const language = opts.lang ? requireLanguagePreference(String(opts.lang)) : undefined;
        if (language) app.syncActiveLocale(language);
        const binding = resolveCliBinding(app, opts, explicitPermission);

        if (!message) {
          await startInteractiveConsole(app, {
            ...(opts.domain ? { domainSlug: opts.domain } : {}),
            ...(opts.session ? { sessionId: opts.session } : {}),
            ...(binding ? { binding } : {}),
            ...(explicitPermission ? { permissionMode: explicitPermission } : {}),
            ...(outputMode ? { outputMode } : {}),
            ...(language ? { language } : {}),
            ...(opts.cwd ? { cwd: opts.cwd } : {}),
            ...(opts.thinking ? { showThinking: true } : {}),
            ...(opts.plain ? { plain: true } : {}),
          });
          return;
        }

        const domain = app.domains.resolve(opts.domain);
        const effectivePolicy = app.domains.resolveEffectivePolicy(domain);
        app.syncActiveLocale(language, domain);
        const permissionMode = explicitPermission ?? effectivePolicy.safety.permissionMode;
        const session = opts.session
          ? app.chat.getSession(opts.session)
          : app.chat.getOrCreateMainSession(domain, opts.cwd);

        const renderer = opts.json
          ? undefined
          : createStreamRenderer({ ...(opts.thinking ? { showThinking: true } : {}) });

        const result = await withCliPermissionPrompt(
          permissionMode,
          Boolean(opts.json),
          (onAskPermission) =>
            app.chat.sendMessage({
              sessionId: session.id,
              input: message,
              ...(binding ? { overrideBinding: binding } : {}),
              permissionMode,
              ...(outputMode ? { outputMode } : {}),
              ...(renderer ? { onEvent: renderer.onEvent } : {}),
              ...(onAskPermission ? { onAskPermission } : {}),
            }),
        );
        renderer?.flush();

        if (opts.json) {
          printJson({
            domain: domain.slug,
            sessionId: result.session.id,
            runId: result.runId,
            agentRef: result.agentRef,
            model: result.model,
            text: result.reply.content,
            usage: result.usage,
            warnings: result.warnings,
            ...(result.deniedPermissions && result.deniedPermissions.length > 0
              ? { deniedPermissions: result.deniedPermissions }
              : {}),
          });
        } else if (result.deniedPermissions && result.deniedPermissions.length > 0) {
          process.stderr.write(
            `${fmt.yellow(`Denied ${result.deniedPermissions.length} permission request(s). Pass '--permission auto' to allow tool execution.`)}\n`,
          );
        }
      });
    });

  // ---- domain ----
  const parseCsvList = (raw: string): string[] =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const parseTriStateBoolFlag = (raw: string, flagName: string): boolean | null => {
    const cleaned = raw.trim().toLowerCase();
    if (cleaned === '' || cleaned === 'clear' || cleaned === 'inherit' || cleaned === 'unset') {
      return null;
    }
    if (cleaned === 'true' || cleaned === 'on' || cleaned === '1' || cleaned === 'yes') {
      return true;
    }
    if (cleaned === 'false' || cleaned === 'off' || cleaned === '0' || cleaned === 'no') {
      return false;
    }
    throw new Error(
      `Invalid value '${raw}' for ${flagName}. Expected true/false (or on/off/clear).`,
    );
  };

  const promptCmd = program
    .command('prompt')
    .description('Manage global and per-domain custom prompt overrides');

  promptCmd
    .command('list')
    .description('List global, domain, or effective custom prompt overrides')
    .option('--domain <ref>', 'Resolve domain by id, slug, or name')
    .option('--effective', 'Show effective merged overrides (global + domain)')
    .option('--json', 'Output JSON')
    .action(async (opts: { domain?: string; effective?: boolean; json?: boolean }) => {
      const { runPromptListCommand } = await loadPromptCommands();
      await runPromptListCommand(withApp, opts);
    });

  promptCmd
    .command('get <target>')
    .description(
      'Inspect a custom prompt override (scenario:<id> | role:<id> | council:seat | council:master | plan)',
    )
    .option('--domain <ref>', 'Resolve domain by id, slug, or name')
    .option('--effective', 'Show effective merged override (global + domain)')
    .option('--json', 'Output JSON')
    .action(
      async (
        target: string,
        opts: { domain?: string; effective?: boolean; json?: boolean },
      ) => {
        const { runPromptGetCommand } = await loadPromptCommands();
        await runPromptGetCommand(withApp, target, opts);
      },
    );

  promptCmd
    .command('set <target>')
    .description('Set a per-domain (default: active domain) or global custom prompt override')
    .option('--content <text>', 'Prompt override text')
    .option('--file <path>', 'Read prompt override text from a UTF-8 file')
    .option('--mode <mode>', 'Override mode: append | prepend | replace', DEFAULT_PROMPT_OVERRIDE_MODE)
    .option('-d, --domain <ref>', 'Target domain by id, slug, or name (default: active domain)')
    .option('--global', 'Apply to global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(
      async (
        target: string,
        opts: {
          content?: string;
          file?: string;
          mode?: string;
          domain?: string;
          global?: boolean;
          yes?: boolean;
          json?: boolean;
        },
      ) => {
        const { runPromptSetCommand } = await loadPromptCommands();
        await runPromptSetCommand(withApp, target, {
          ...opts,
          confirm: (preview) => confirmConfig(preview, opts),
        });
      },
    );

  promptCmd
    .command('unset <target>')
    .description('Remove a per-domain (default: active domain) or global custom prompt override')
    .option('-d, --domain <ref>', 'Target domain by id, slug, or name (default: active domain)')
    .option('--global', 'Remove from global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (target: string, opts: { domain?: string; global?: boolean; yes?: boolean; json?: boolean }) => {
      const { runPromptUnsetCommand } = await loadPromptCommands();
      await runPromptUnsetCommand(withApp, target, {
        ...opts,
        confirm: (preview) => confirmConfig(preview, opts),
      });
    });

  const qpCmd = program
    .command('qp')
    .alias('quick-prompt')
    .description('Manage custom quick prompts triggered via %<name>');

  qpCmd
    .command('list')
    .description('List built-in and custom quick prompts')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const items = app.quickPrompts.list();
        if (opts.json) {
          printJson({ count: items.length, items });
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Trigger', 'Source', 'Description', 'Content'],
            items.map((item) => [
              `%${item.name}`,
              item.overridesBuiltin ? 'custom*' : item.source,
              item.description || '-',
              item.content.length > 64 ? `${item.content.slice(0, 63)}…` : item.content,
            ]),
          )}\n`,
        );
      });
    });

  qpCmd
    .command('get <name>')
    .description('Inspect a built-in or custom quick prompt')
    .option('--json', 'Output JSON')
    .action(async (name: string, opts: { json?: boolean }) => {
      await withApp(async (app) => {
        const item = app.quickPrompts.get(name);
        if (opts.json) {
          printJson({ found: Boolean(item), item: item ?? null });
          return;
        }
        if (!item) {
          throw new Error(`未知快捷提示词 '%${name.replace(/^%/u, '')}'，输入 orc qp list 查看可用项`);
        }
        const sourceLabel = item.overridesBuiltin ? 'custom (overrides builtin)' : item.source;
        const lines = [
          `Trigger: %${item.name}`,
          `Source: ${sourceLabel}`,
          ...(item.description ? [`Description: ${item.description}`] : []),
          '',
          item.content,
        ];
        process.stdout.write(`${lines.join('\n')}\n`);
      });
    });

  qpCmd
    .command('set <name> <content>')
    .description('Create or update a custom quick prompt (can override built-in)')
    .option('-d, --desc <text>', 'Short description for the quick prompt')
    .option('--json', 'Output JSON')
    .action(async (name: string, content: string, opts: { desc?: string; json?: boolean }) => {
      await withApp(async (app) => {
        const saved = app.quickPrompts.upsert({
          name,
          content,
          ...(opts.desc ? { description: opts.desc } : {}),
        });
        if (opts.json) {
          printJson({ ok: true, item: saved });
          return;
        }
        const verb = saved.overridesBuiltin ? 'Overrode built-in' : 'Saved';
        process.stdout.write(`${fmt.green(`${verb} quick prompt '%${saved.name}'`)}\n`);
      });
    });

  qpCmd
    .command('unset <name>')
    .alias('rm')
    .description('Remove a custom quick prompt (or restore built-in default if overridden)')
    .option('--json', 'Output JSON')
    .action(async (name: string, opts: { json?: boolean }) => {
      await withApp(async (app) => {
        const res = app.quickPrompts.remove(name);
        if (opts.json) {
          printJson({ ok: true, ...res });
          return;
        }
        if (res.restoredBuiltin) {
          process.stdout.write(
            `${fmt.green(`Reset '%${res.name}' to built-in default`)}\n`,
          );
        } else {
          process.stdout.write(
            `${fmt.green(`Removed custom quick prompt '%${res.name}'`)}\n`,
          );
        }
      });
    });

  const domainCmd = program.command('domain').description(t('cli.cmd.domain'));

  domainCmd
    .command('list')
    .description('List all domains')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      const { formatBinding, formatDomainPolicySummary } = await loadDomainTypes();
      await withApp(async (app) => {
        const domains = app.domains.list();
        if (opts.json) {
          printJson({ domains });
          return;
        }
        process.stdout.write(
          `${renderTable(
            [
              t('cli.col.active'),
              t('cli.col.slug'),
              t('cli.col.name'),
              t('cli.col.defaultAgent'),
              t('cli.col.policy'),
              t('cli.col.allowedProviders'),
              t('cli.col.defaultCwd'),
            ],
            domains.map((d) => [
              d.isActive ? '*' : '',
              d.slug,
              d.name,
              formatBinding(d.defaultBinding),
              formatDomainPolicySummary(d.policy),
              d.allowedProviders?.join(',') ?? '*',
              d.defaultCwd ?? '-',
            ]),
          )}\n`,
        );
      });
    });

  domainCmd
    .command('show <slug>')
    .description('Inspect domain configuration, linked counts, and effective policy')
    .option('--json', t('cli.opt.json'))
    .action(async (slug: string, opts) => {
      const { formatDomainDetailLines } = await import('../app/domain-service.js');
      await withApp(async (app) => {
        const domain = app.domains.resolve(slug);
        const linkedCounts = app.domains.getLinkedCounts(domain.slug);
        const effectivePolicy = app.domains.resolveEffectivePolicy(domain);
        if (opts.json) {
          printJson({ domain, linkedCounts, effectivePolicy });
          return;
        }
        process.stdout.write(
          `${formatDomainDetailLines(domain, effectivePolicy, linkedCounts).join('\n')}\n`,
        );
      });
    });

  domainCmd
    .command('create <slug>')
    .description('Create a new domain')
    .requiredOption('-n, --name <name>', 'Display name')
    .option('--description <text>', 'Description')
    .option('--cwd <dir>', 'Default working directory')
    .option('--system-prompt <text>', 'Domain-level system prompt')
    .option('--agent <spec>', 'Default agent binding (<native|pi|acp>:<id>[@model])')
    .option('--allowed-providers <ids>', 'Comma-separated allowed provider ids')
    .option('--env-passthrough <vars>', 'Comma-separated environment variable names to pass through')
    .option('--policy-json <json>', 'Initial DomainPolicy as JSON object')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (slug: string, opts) => {
      const { parseBindingSpec, validateDomainPolicy } = await loadDomainTypes();
      await withApp(async (app) => {
        let initialPolicy: DomainPolicy | undefined;
        if (opts.policyJson !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(String(opts.policyJson));
          } catch (err) {
            throw new Error(
              `Invalid --policy-json: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          initialPolicy = validateDomainPolicy(parsed);
        }
        const defaultBinding = opts.agent ? parseBindingSpec(opts.agent) : undefined;
        const allowedProviders = opts.allowedProviders
          ? parseCsvList(String(opts.allowedProviders))
          : undefined;
        const envPassthrough = opts.envPassthrough
          ? parseCsvList(String(opts.envPassthrough))
          : undefined;
        const changes: ConfigChangeItem[] = [{ field: 'name', after: String(opts.name) }];
        if (opts.description) changes.push({ field: 'description', after: String(opts.description) });
        if (opts.cwd) changes.push({ field: 'defaultCwd', after: String(opts.cwd) });
        if (opts.agent) changes.push({ field: 'defaultAgent', after: String(opts.agent) });
        if (allowedProviders) {
          changes.push({ field: 'allowedProviders', after: allowedProviders.join(', ') });
        }
        if (envPassthrough) {
          changes.push({ field: 'envPassthrough', after: envPassthrough.join(', ') });
        }
        if (initialPolicy) changes.push({ field: 'policy', after: '(custom JSON)' });
        if (!(await confirmConfig({ action: 'domain create', target: slug, changes }, opts))) {
          return;
        }
        const created = app.domains.create({
          slug,
          name: opts.name,
          ...(opts.description ? { description: opts.description } : {}),
          ...(opts.cwd ? { defaultCwd: opts.cwd } : {}),
          ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
          ...(defaultBinding ? { defaultBinding } : {}),
          ...(allowedProviders ? { allowedProviders } : {}),
          ...(envPassthrough ? { envPassthrough } : {}),
          ...(initialPolicy ? { policy: initialPolicy } : {}),
        });
        if (opts.json) {
          printJson(created);
          return;
        }
        process.stdout.write(`${fmt.green(`Created domain '${created.slug}'`)} (${created.name})\n`);
      });
    });

  domainCmd
    .command('use <slug>')
    .description('Set the active domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (slug: string, opts) => {
      await withApp(async (app) => {
        const current = app.domains.getActive();
        const target = app.domains.resolve(slug);
        if (
          !(await confirmConfig(
            {
              action: 'domain use',
              target: target.slug,
              changes: [{ field: 'activeDomain', before: current.slug, after: target.slug }],
            },
            opts,
          ))
        ) {
          return;
        }
        const active = app.domains.use(slug);
        if (opts.json) {
          printJson(active);
          return;
        }
        process.stdout.write(`${fmt.green(`Active domain set to '${active.slug}'`)}\n`);
      });
    });

  domainCmd
    .command('rename <oldSlug> <newSlug>')
    .description(t('cli.domain.renameDesc'))
    .option('-n, --name <name>', 'Optional new display name')
    .option('--json', t('cli.opt.json'))
    .action(async (oldSlug: string, newSlug: string, opts) => {
      await withApp(async (app) => {
        const result = app.domains.rename(oldSlug, newSlug, {
          ...(opts.name ? { name: String(opts.name) } : {}),
        });
        if (opts.json) {
          printJson(result);
          return;
        }
        process.stdout.write(
          `${fmt.green(
            t('cli.domain.renamed', {
              oldSlug: result.oldSlug,
              newSlug: result.newSlug,
              name: result.domain.name,
            }),
          )}\n`,
        );
      });
    });

  domainCmd
    .command('delete <slug>')
    .description('Delete a domain (guards last/active domain and linked sessions)')
    .option('--reassign-to <slug>', 'Reassign linked sessions and records to another domain')
    .option('--force', 'Cascade delete linked sessions without reassigning')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', t('cli.opt.json'))
    .action(async (slug: string, opts) => {
      await withApp(async (app) => {
        const changes: ConfigChangeItem[] = [{ field: 'domain', before: slug, after: '(deleted)' }];
        if (opts.reassignTo) {
          changes.push({ field: 'reassignTo', after: String(opts.reassignTo) });
        }
        if (opts.force) {
          changes.push({ field: 'force', detail: 'cascade delete linked sessions' });
        }
        if (
          !(await confirmConfig(
            { action: 'domain delete', target: slug, danger: true, changes },
            opts,
          ))
        ) {
          return;
        }
        const result = app.domains.delete(slug, {
          ...(opts.reassignTo ? { reassignTo: String(opts.reassignTo) } : {}),
          ...(opts.force ? { force: true } : {}),
        });
        if (opts.json) {
          printJson(result);
          return;
        }
        const msg = result.reassignedToSlug
          ? t('cli.domain.deletedReassigned', {
              slug: result.deletedSlug,
              workSessions: result.reassignedWorkSessions,
              sessions: result.reassignedSessions,
              target: result.reassignedToSlug,
            })
          : t('cli.domain.deleted', { slug: result.deletedSlug });
        process.stdout.write(`${fmt.green(msg)}\n`);
      });
    });

  domainCmd
    .command('config <slug>')
    .description('Update domain-specific defaults, env passthrough, and per-domain policy overrides')
    .option('--name <name>', 'Display name')
    .option('--description <text>', 'Description')
    .option('--cwd <dir>', 'Default working directory')
    .option('--system-prompt <text>', 'Domain-level system prompt')
    .option('--agent <spec>', 'Default agent binding (<native|pi|acp>:<id>[@model])')
    .option('--allowed-providers <ids>', 'Comma-separated allowed provider ids (empty to allow all)')
    .option('--env-passthrough <vars>', 'Comma-separated env var names (empty to clear)')
    .option('--policy-json <json>', 'Replace DomainPolicy from JSON object')
    .option('--clear-policy', 'Clear all per-domain policy overrides (inherit global defaults)')
    .option(
      '--delivery-mode <mode>',
      'Delivery mode: confirm_all | auto_local_confirm_remote | auto_all | mr_required (empty to clear)',
    )
    .option(
      '--merge-strategy <strategy>',
      'Merge strategy: direct_merge | mr_only | squash_mr (empty to clear)',
    )
    .option(
      '--protect-default-branch <on|off|clear>',
      'Protect default branch from direct merge/push (on|off|clear)',
    )
    .option('--release-stages <csv>', 'Comma-separated release stages (empty to clear)')
    .option('--approval-stages <csv>', 'Comma-separated approval-required stages (empty to clear)')
    .option('--permission-mode <mode>', 'Permission mode: readonly | ask | auto (empty to clear)')
    .option('--danger-guard <mode>', 'Danger guard: strict | standard | off (empty to clear)')
    .option('--use-worktree <on|off|clear>', 'Auto Git worktree isolation (on|off|clear)')
    .option(
      '--safe-readonly-scripts <csv>',
      'Comma-separated readonly script names/paths allowed in this domain (empty/clear to inherit)',
    )
    .option('--review-required <on|off|clear>', 'Require code review before delivery (on|off|clear)')
    .option('--review-engine <engine>', 'Preferred review engine (e.g. builtin, acp; empty to clear)')
    .option('--main-binding <spec>', 'Main session agent binding (<native|pi|acp>:<id>[@model]; empty/clear to inherit)')
    .option('--main-effort <level>', 'Main reasoning effort: off|minimal|low|medium|high|xhigh|max|inherit (empty/clear to inherit)')
    .option('--effort <level>', 'Default reasoning effort: off|minimal|low|medium|high|xhigh|max (empty/clear to inherit)')
    .option('--session-style <style>', 'Default WorkSession style: sage | orchestrator (empty/clear to inherit)')
    .option('--output-mode <mode>', 'Default output mode: standard | minimal (empty/clear to inherit)')
    .option('--language <lang>', 'Preferred language: auto | zh-CN | en-US (empty/clear to inherit)')
    .option('--inject-workspace-context <on|off|clear>', 'Inject workspace context (on|off|clear)')
    .option('--main-offload-steps <n>', 'Main readonly offload step threshold (integer or clear)')
    .option('--main-offload-ms <ms>', 'Main readonly offload elapsed ms threshold (integer or clear)')
    .option(
      '--role-override <roleId=spec>',
      'Override role binding for this domain (repeatable, e.g. fixer=native:openai@gpt-5)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option(
      '--clear-role-override <roleId>',
      'Clear per-domain override for a role (repeatable)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option('--decision-enabled <on|off|clear>', 'Enable/disable decision engine (on|off|clear)')
    .option('--decision-mode <mode>', 'Decision mode: auto | dedicated | inherit (empty/clear to inherit)')
    .option('--decision-binding <spec>', 'Dedicated decision agent binding (empty/clear to inherit)')
    .option('--decision-min-confidence <level>', 'Decision min confidence: low | medium | high (empty/clear to inherit)')
    .option('--kr-enabled <on|off|clear>', 'Enable/disable knowledge retrieval (on|off|clear)')
    .option('--kr-timeout-ms <ms>', 'Knowledge retrieval timeout in ms (integer or clear)')
    .option('--kr-max-wrapup-hits <n>', 'Max wrap-up hits for knowledge retrieval (integer or clear)')
    .option('--kr-max-kb-hits <n>', 'Max external KB hits for knowledge retrieval (integer or clear)')
    .option('--guidelines <text>', 'Domain-specific behavioral guidelines (empty to clear)')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (slug: string, opts) => {
      const [
        {
          isSingleBindingRoleId,
          mergeDomainPolicy,
          parseBindingSpec,
          parseDecisionConfidenceStrict,
          parseDecisionModeStrict,
          parseDomainDangerGuardModeStrict,
          parseDomainDeliveryModeStrict,
          parseDomainMergeStrategyStrict,
          parseMainReasoningEffortStrict,
          parsePermissionModeStrict,
          parseReasoningEffortStrict,
          parseSessionStyleStrict,
          validateDomainPolicy,
        },
        { requireOutputMode },
        { parseRoleOverrideArg },
      ] = await Promise.all([
        loadDomainTypes(),
        import('../domain/output-mode.js'),
        import('./domain-config-command.js'),
      ]);
      await withApp(async (app) => {
        const existing = app.domains.resolve(slug);
        const isClearVal = (raw: string): boolean => {
          const lower = raw.trim().toLowerCase();
          return lower === '' || lower === 'clear' || lower === 'null' || lower === 'reset';
        };
        const parseIntFlag = (raw: string, flagName: string): number | null => {
          if (isClearVal(raw)) return null;
          const n = Number(raw.trim());
          if (!Number.isFinite(n) || !Number.isInteger(n)) {
            throw new Error(`Invalid value '${raw}' for ${flagName}. Expected an integer or 'clear'.`);
          }
          return n;
        };

        let policyTouched = false;
        let policyBase: DomainPolicy | undefined = existing.policy;

        if (opts.clearPolicy) {
          policyTouched = true;
          policyBase = undefined;
        }
        if (opts.policyJson !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(String(opts.policyJson));
          } catch (err) {
            throw new Error(
              `Invalid --policy-json: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          policyTouched = true;
          policyBase = validateDomainPolicy(parsed);
        }

        const deliveryPatch: Record<string, unknown> = {};
        if (opts.deliveryMode !== undefined) {
          const raw = String(opts.deliveryMode).trim();
          deliveryPatch['mode'] = raw ? parseDomainDeliveryModeStrict(raw) : null;
        }
        if (opts.mergeStrategy !== undefined) {
          const raw = String(opts.mergeStrategy).trim();
          deliveryPatch['mergeStrategy'] = raw ? parseDomainMergeStrategyStrict(raw) : null;
        }
        if (opts.protectDefaultBranch !== undefined) {
          deliveryPatch['protectDefaultBranch'] = parseTriStateBoolFlag(
            String(opts.protectDefaultBranch),
            '--protect-default-branch',
          );
        }
        if (opts.releaseStages !== undefined) {
          const raw = String(opts.releaseStages).trim();
          deliveryPatch['releaseStages'] = raw ? parseCsvList(raw) : null;
        }
        if (opts.approvalStages !== undefined) {
          const raw = String(opts.approvalStages).trim();
          deliveryPatch['approvalRequiredStages'] = raw ? parseCsvList(raw) : null;
        }

        const safetyPatch: Record<string, unknown> = {};
        if (opts.permissionMode !== undefined) {
          const raw = String(opts.permissionMode).trim();
          safetyPatch['permissionMode'] = raw ? parsePermissionModeStrict(raw) : null;
        }
        if (opts.dangerGuard !== undefined) {
          const raw = String(opts.dangerGuard).trim();
          safetyPatch['dangerGuard'] = raw ? parseDomainDangerGuardModeStrict(raw) : null;
        }
        if (opts.useWorktree !== undefined) {
          safetyPatch['useWorktree'] = parseTriStateBoolFlag(
            String(opts.useWorktree),
            '--use-worktree',
          );
        }
        if (opts.safeReadonlyScripts !== undefined) {
          const raw = String(opts.safeReadonlyScripts).trim();
          safetyPatch['safeReadonlyScripts'] = isClearVal(raw) ? null : parseCsvList(raw);
        }

        const reviewPatch: Record<string, unknown> = {};
        if (opts.reviewRequired !== undefined) {
          reviewPatch['requiredBeforeDelivery'] = parseTriStateBoolFlag(
            String(opts.reviewRequired),
            '--review-required',
          );
        }
        if (opts.reviewEngine !== undefined) {
          const raw = String(opts.reviewEngine).trim();
          reviewPatch['engine'] = raw || null;
        }

        const sessionPatch: Record<string, unknown> = {};
        if (opts.mainBinding !== undefined) {
          const raw = String(opts.mainBinding).trim();
          sessionPatch['mainBinding'] = isClearVal(raw) ? null : parseBindingSpec(raw);
        }
        if (opts.mainEffort !== undefined) {
          const raw = String(opts.mainEffort).trim();
          sessionPatch['mainReasoningEffort'] = isClearVal(raw)
            ? null
            : parseMainReasoningEffortStrict(raw);
        }
        if (opts.effort !== undefined) {
          const raw = String(opts.effort).trim();
          sessionPatch['reasoningEffort'] = isClearVal(raw) ? null : parseReasoningEffortStrict(raw);
        }
        if (opts.sessionStyle !== undefined) {
          const raw = String(opts.sessionStyle).trim();
          sessionPatch['defaultSessionStyle'] = isClearVal(raw)
            ? null
            : parseSessionStyleStrict(raw);
        }
        if (opts.outputMode !== undefined) {
          const raw = String(opts.outputMode).trim();
          sessionPatch['outputMode'] = isClearVal(raw) ? null : requireOutputMode(raw);
        }
        if (opts.language !== undefined) {
          const raw = String(opts.language).trim();
          sessionPatch['language'] = isClearVal(raw) ? null : requireLanguagePreference(raw);
        }
        if (opts.injectWorkspaceContext !== undefined) {
          sessionPatch['injectWorkspaceContext'] = parseTriStateBoolFlag(
            String(opts.injectWorkspaceContext),
            '--inject-workspace-context',
          );
        }
        if (opts.mainOffloadSteps !== undefined) {
          sessionPatch['mainOffloadMaxReadonlySteps'] = parseIntFlag(
            String(opts.mainOffloadSteps),
            '--main-offload-steps',
          );
        }
        if (opts.mainOffloadMs !== undefined) {
          sessionPatch['mainOffloadMaxElapsedMs'] = parseIntFlag(
            String(opts.mainOffloadMs),
            '--main-offload-ms',
          );
        }

        const rolesPatch: Record<string, DomainRoleOverridePatch | null> = {};
        for (const rawOverride of (opts.roleOverride as string[] | undefined) ?? []) {
          const { roleId, spec } = parseRoleOverrideArg(String(rawOverride));
          rolesPatch[roleId] = isClearVal(spec) ? null : { binding: parseBindingSpec(spec) };
        }
        for (const rawClearRole of (opts.clearRoleOverride as string[] | undefined) ?? []) {
          const roleId = String(rawClearRole).trim().toLowerCase();
          if (!isSingleBindingRoleId(roleId)) {
            throw new Error(
              `Unknown or non-single-binding role '${rawClearRole}' for --clear-role-override.`,
            );
          }
          rolesPatch[roleId] = null;
        }

        const decisionPatch: Record<string, unknown> = {};
        if (opts.decisionEnabled !== undefined) {
          decisionPatch['enabled'] = parseTriStateBoolFlag(
            String(opts.decisionEnabled),
            '--decision-enabled',
          );
        }
        if (opts.decisionMode !== undefined) {
          const raw = String(opts.decisionMode).trim();
          decisionPatch['mode'] = isClearVal(raw) ? null : parseDecisionModeStrict(raw);
        }
        if (opts.decisionBinding !== undefined) {
          const raw = String(opts.decisionBinding).trim();
          decisionPatch['binding'] = isClearVal(raw) ? null : parseBindingSpec(raw);
        }
        if (opts.decisionMinConfidence !== undefined) {
          const raw = String(opts.decisionMinConfidence).trim();
          decisionPatch['minConfidence'] = isClearVal(raw)
            ? null
            : parseDecisionConfidenceStrict(raw);
        }

        const krPatch: Record<string, unknown> = {};
        if (opts.krEnabled !== undefined) {
          krPatch['enabled'] = parseTriStateBoolFlag(String(opts.krEnabled), '--kr-enabled');
        }
        if (opts.krTimeoutMs !== undefined) {
          krPatch['timeoutMs'] = parseIntFlag(String(opts.krTimeoutMs), '--kr-timeout-ms');
        }
        if (opts.krMaxWrapupHits !== undefined) {
          krPatch['maxWrapupHits'] = parseIntFlag(
            String(opts.krMaxWrapupHits),
            '--kr-max-wrapup-hits',
          );
        }
        if (opts.krMaxKbHits !== undefined) {
          krPatch['maxKbHits'] = parseIntFlag(String(opts.krMaxKbHits), '--kr-max-kb-hits');
        }

        const hasFlagPatch =
          Object.keys(deliveryPatch).length > 0 ||
          Object.keys(safetyPatch).length > 0 ||
          Object.keys(reviewPatch).length > 0 ||
          Object.keys(sessionPatch).length > 0 ||
          Object.keys(rolesPatch).length > 0 ||
          Object.keys(decisionPatch).length > 0 ||
          Object.keys(krPatch).length > 0 ||
          opts.guidelines !== undefined;

        let nextPolicy: DomainPolicy | null | undefined;
        if (hasFlagPatch) {
          policyTouched = true;
          const flagPatch: DomainPolicyPatch = {
            ...(Object.keys(deliveryPatch).length > 0
              ? { delivery: deliveryPatch as DomainDeliveryPolicyPatch }
              : {}),
            ...(Object.keys(safetyPatch).length > 0
              ? { safety: safetyPatch as DomainSafetyPolicyPatch }
              : {}),
            ...(Object.keys(reviewPatch).length > 0
              ? { review: reviewPatch as DomainReviewPolicyPatch }
              : {}),
            ...(Object.keys(sessionPatch).length > 0
              ? { session: sessionPatch as DomainSessionPolicyPatch }
              : {}),
            ...(Object.keys(rolesPatch).length > 0
              ? { roles: rolesPatch as DomainRolesPolicyPatch }
              : {}),
            ...(Object.keys(decisionPatch).length > 0
              ? { decision: decisionPatch as DomainDecisionPolicyPatch }
              : {}),
            ...(Object.keys(krPatch).length > 0
              ? { knowledgeRetrieval: krPatch as DomainKnowledgeRetrievalPolicyPatch }
              : {}),
            ...(opts.guidelines !== undefined
              ? { guidelines: String(opts.guidelines).trim() || null }
              : {}),
          };
          nextPolicy = mergeDomainPolicy(policyBase, flagPatch) ?? null;
        } else if (policyTouched) {
          nextPolicy = policyBase ?? null;
        }

        const configChanges: ConfigChangeItem[] = [];
        if (opts.name) configChanges.push({ field: 'name', before: existing.name, after: String(opts.name) });
        if (opts.description !== undefined) {
          configChanges.push({
            field: 'description',
            before: existing.description ?? '(none)',
            after: String(opts.description) || '(empty)',
          });
        }
        if (opts.cwd) {
          configChanges.push({
            field: 'defaultCwd',
            before: existing.defaultCwd ?? '(none)',
            after: String(opts.cwd),
          });
        }
        if (opts.systemPrompt !== undefined) {
          configChanges.push({
            field: 'systemPrompt',
            before: existing.systemPrompt ? '(set)' : '(none)',
            after: String(opts.systemPrompt) ? '(updated)' : '(cleared)',
          });
        }
        if (opts.agent) {
          configChanges.push({ field: 'defaultAgent', after: String(opts.agent) });
        }
        if (opts.allowedProviders !== undefined) {
          configChanges.push({
            field: 'allowedProviders',
            before: existing.allowedProviders?.join(', ') ?? '(all)',
            after: String(opts.allowedProviders).trim() || '(all)',
          });
        }
        if (opts.envPassthrough !== undefined) {
          configChanges.push({
            field: 'envPassthrough',
            before: existing.envPassthrough?.join(', ') ?? '(none)',
            after: String(opts.envPassthrough).trim() || '(cleared)',
          });
        }
        if (opts.clearPolicy) {
          configChanges.push({ field: 'policy', before: existing.policy ? '(custom)' : '(none)', after: '(cleared)' });
        } else if (opts.policyJson !== undefined) {
          configChanges.push({ field: 'policy', after: '(replaced via --policy-json)' });
        }
        if (hasFlagPatch) {
          const patchSections = [
            ...(Object.keys(deliveryPatch).length > 0 ? [`delivery(${Object.keys(deliveryPatch).join(',')})`] : []),
            ...(Object.keys(safetyPatch).length > 0 ? [`safety(${Object.keys(safetyPatch).join(',')})`] : []),
            ...(Object.keys(reviewPatch).length > 0 ? [`review(${Object.keys(reviewPatch).join(',')})`] : []),
            ...(Object.keys(sessionPatch).length > 0 ? [`session(${Object.keys(sessionPatch).join(',')})`] : []),
            ...(Object.keys(rolesPatch).length > 0 ? [`roles(${Object.keys(rolesPatch).join(',')})`] : []),
            ...(Object.keys(decisionPatch).length > 0 ? [`decision(${Object.keys(decisionPatch).join(',')})`] : []),
            ...(Object.keys(krPatch).length > 0 ? [`knowledgeRetrieval(${Object.keys(krPatch).join(',')})`] : []),
            ...(opts.guidelines !== undefined ? ['guidelines'] : []),
          ];
          configChanges.push({ field: 'policy', after: patchSections.join(', ') });
        }
        if (
          configChanges.length > 0 &&
          !(await confirmConfig(
            {
              action: 'domain config',
              target: existing.slug,
              ...(opts.clearPolicy ? { danger: true } : {}),
              changes: configChanges,
            },
            opts,
          ))
        ) {
          return;
        }

        const updated = app.domains.update(existing.slug, {
          ...(opts.name ? { name: opts.name } : {}),
          ...(opts.description !== undefined ? { description: opts.description } : {}),
          ...(opts.cwd ? { defaultCwd: opts.cwd } : {}),
          ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
          ...(opts.agent ? { defaultBinding: parseBindingSpec(opts.agent) } : {}),
          ...(opts.allowedProviders !== undefined
            ? {
                allowedProviders:
                  String(opts.allowedProviders).trim() === ''
                    ? null
                    : parseCsvList(String(opts.allowedProviders)),
              }
            : {}),
          ...(opts.envPassthrough !== undefined
            ? {
                envPassthrough:
                  String(opts.envPassthrough).trim() === ''
                    ? null
                    : parseCsvList(String(opts.envPassthrough)),
              }
            : {}),
          ...(policyTouched ? { policy: nextPolicy ?? null } : {}),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green(`Updated domain '${updated.slug}'`)}\n`);
      });
    });

  // ---- kb (Knowledge Base Abstraction Layer) ----
  const kbCmd = program
    .command('kb')
    .description('Manage configured knowledge base sources (LLMWiki, local Markdown, etc.)');

  kbCmd
    .command('list')
    .description('List configured knowledge sources (sanitized, never exposes secrets)')
    .option('-d, --domain <slug>', 'Filter/annotate for domain slug')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { executeKbSlashCommand } = await loadKbWrapCommands();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const res = await executeKbSlashCommand(app, {
          domainSlug: domain.slug,
          cwd: domain.defaultCwd ?? process.cwd(),
          rest: 'list',
        });
        if (opts.json) {
          printJson(res.data);
          return;
        }
        process.stdout.write(`${res.body}\n`);
      });
    });

  kbCmd
    .command('add <id>')
    .description('Register a knowledge base source (stored locally in ~/.orc/orc.db)')
    .requiredOption('-k, --kind <kind>', 'Adapter kind: llmwiki | local-markdown | http-kb | mcp-kb | <custom>')
    .option('--name <name>', 'Display name')
    .option('--url <baseUrl>', 'Base URL (for llmwiki or http-kb, e.g. https://wiki.example.com)')
    .option('--dir <rootDir>', 'Root directory (for local-markdown, e.g. ./docs/wiki)')
    .option('--server-id <id>', 'MCP server ID (for mcp-kb)')
    .option('--config-json <json>', 'Adapter-specific declarative JSON configuration object')
    .option('--api-key-env <envVar>', 'Environment variable holding API key')
    .option('--secret-ref <ref>', 'Secret reference (e.g. senv:env:<group>/<key> or local ref)')
    .option('--api-key <key>', 'Store API key in local 0600 ~/.orc/secrets.json')
    .option('--ca-cert <path>', 'Custom root CA PEM file path (keeps TLS verification enabled)')
    .option('--ca-cert-env <envVar>', 'Env var holding custom root CA PEM file path')
    .option('--space <spaceId>', 'Default space ID (for multi-space backends)')
    .option(
      '--domain-space <mapping>',
      'Map orc domain to KB space (<domain>=<space>, repeatable)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option(
      '-d, --domain <slug>',
      'Restrict source to domain slug(s) (repeatable/csv)',
      (val: string, prev: string[]) => [...prev, ...parseCsvList(val)],
      [] as string[],
    )
    .option('--domains <csv>', 'Comma-separated orc domain slugs allowed to use this source')
    .option('--global', 'Expose this knowledge source to all domains')
    .option('--visibility <level>', 'private | shared | public', 'private')
    .option('--write-mode <mode>', 'Default write mode: create | append | patch | ingest')
    .option('--readonly', 'Mark knowledge source read-only')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      const { executeKbSlashCommand } = await loadKbWrapCommands();
      await withApp(async (app) => {
        const mergedDomains: string[] = [
          ...(Array.isArray(opts.domain) ? (opts.domain as string[]) : []),
          ...(typeof opts.domains === 'string' ? parseCsvList(opts.domains) : []),
        ];
        const registryScope = resolveRegistryScopeGuard({
          domains: mergedDomains,
          global: Boolean(opts.global),
        });
        const existing = app.knowledge.getSource(id);
        const kbChanges: ConfigChangeItem[] = [
          { field: 'kind', before: existing?.kind ?? '(new)', after: String(opts.kind) },
          { field: 'scope', after: registryScope.scopeLabel },
        ];
        if (opts.name) kbChanges.push({ field: 'name', before: existing?.name ?? '(none)', after: String(opts.name) });
        if (opts.url) kbChanges.push({ field: 'url', after: String(opts.url) });
        if (opts.dir) kbChanges.push({ field: 'dir', after: String(opts.dir) });
        if (opts.serverId) kbChanges.push({ field: 'serverId', after: String(opts.serverId) });
        if (opts.space) kbChanges.push({ field: 'space', after: String(opts.space) });
        if (registryScope.domains && registryScope.domains.length > 0) {
          kbChanges.push({ field: 'domains', after: registryScope.domains.join(',') });
        }
        if (opts.visibility) kbChanges.push({ field: 'visibility', after: String(opts.visibility) });
        if (opts.writeMode) kbChanges.push({ field: 'writeMode', after: String(opts.writeMode) });
        if (opts.readonly) kbChanges.push({ field: 'readonly', after: 'true' });
        if (opts.apiKey) kbChanges.push({ field: 'apiKey', after: '(stored in local secrets)' });
        if (!(await confirmConfig({ action: 'kb add', target: id, changes: kbChanges }, opts))) {
          return;
        }
        const parts: string[] = ['add', id, '--kind', String(opts.kind)];
        if (opts.name) parts.push('--name', String(opts.name));
        if (opts.url) parts.push('--url', String(opts.url));
        if (opts.dir) parts.push('--dir', String(opts.dir));
        if (opts.serverId) parts.push('--server-id', String(opts.serverId));
        if (opts.configJson) parts.push('--config-json', String(opts.configJson));
        if (opts.apiKeyEnv) parts.push('--api-key-env', String(opts.apiKeyEnv));
        if (opts.secretRef) parts.push('--secret-ref', String(opts.secretRef));
        if (opts.apiKey) parts.push('--api-key', String(opts.apiKey));
        if (opts.caCert) parts.push('--ca-cert', String(opts.caCert));
        if (opts.caCertEnv) parts.push('--ca-cert-env', String(opts.caCertEnv));
        if (opts.space) parts.push('--space', String(opts.space));
        for (const ds of (opts.domainSpace as string[]) ?? []) {
          parts.push('--domain-space', ds);
        }
        if (registryScope.domains && registryScope.domains.length > 0) {
          parts.push('--domains', registryScope.domains.join(','));
        } else if (opts.global) {
          parts.push('--global');
        }
        if (opts.visibility) parts.push('--visibility', String(opts.visibility));
        if (opts.writeMode) parts.push('--write-mode', String(opts.writeMode));
        if (opts.readonly) parts.push('--readonly');

        const domain = app.domains.getActive();
        const quoted = parts.map((p) => (/\s|["'\\]/u.test(p) ? JSON.stringify(p) : p)).join(' ');
        const res = await executeKbSlashCommand(app, {
          domainSlug: domain.slug,
          cwd: domain.defaultCwd ?? process.cwd(),
          rest: quoted,
        });
        if (opts.json) {
          const payload =
            res.data && typeof res.data === 'object' && !Array.isArray(res.data)
              ? { ...(res.data as Record<string, unknown>), scope: registryScope.scopeLabel }
              : { data: res.data, scope: registryScope.scopeLabel };
          printJson(payload);
          return;
        }
        process.stdout.write(`${fmt.green(res.title)}\n${res.body}\n`);
      });
    });

  kbCmd
    .command('remove <id>')
    .alias('rm')
    .description('Remove a configured knowledge source')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const existing = app.knowledge.getSource(id);
        if (
          !(await confirmConfig(
            {
              action: 'kb remove',
              target: id,
              danger: true,
              changes: [
                {
                  field: 'knowledgeSource',
                  before: existing ? `${existing.kind} (${existing.name})` : '(not found)',
                  after: '(removed)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const removed = app.knowledge.removeSource(id);
        if (opts.json) {
          printJson({ removed, id });
          return;
        }
        process.stdout.write(
          removed
            ? `${fmt.green(`Removed knowledge source '${id}'`)}\n`
            : `${fmt.yellow(`Knowledge source '${id}' not found.`)}\n`,
        );
      });
    });

  kbCmd
    .command('probe [id]')
    .alias('check')
    .description('Check connectivity and credentials for configured knowledge source(s)')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--json', 'Output JSON')
    .action(async (id: string | undefined, opts) => {
      const { executeKbSlashCommand } = await loadKbWrapCommands();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const res = await executeKbSlashCommand(app, {
          domainSlug: domain.slug,
          cwd: domain.defaultCwd ?? process.cwd(),
          rest: id ? `probe ${id}` : 'probe',
        });
        if (opts.json) {
          printJson(res.data);
          return;
        }
        process.stdout.write(`${res.ok ? fmt.green(res.title) : fmt.yellow(res.title)}\n${res.body}\n`);
        if (!res.ok) process.exitCode = 1;
      });
    });

  kbCmd
    .command('spaces [id]')
    .description('List spaces for a multi-space knowledge source (e.g. LLMWiki)')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--writable', 'Only list writable spaces')
    .option('--json', 'Output JSON')
    .action(async (id: string | undefined, opts) => {
      const { executeKbSlashCommand } = await loadKbWrapCommands();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const rest = ['spaces', ...(id ? [id] : []), ...(opts.writable ? ['--writable'] : [])].join(' ');
        const res = await executeKbSlashCommand(app, {
          domainSlug: domain.slug,
          cwd: domain.defaultCwd ?? process.cwd(),
          rest,
        });
        if (opts.json) {
          printJson(res.data);
          return;
        }
        process.stdout.write(`${fmt.bold(res.title)}\n${res.body}\n`);
      });
    });

  kbCmd
    .command('search <query>')
    .description('Search configured knowledge source(s)')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('-s, --source <id>', 'Target knowledge source ID')
    .option('--mode <mode>', 'hybrid | keyword | semantic')
    .option('--space <spaceId>', 'Target space ID')
    .option('--limit <n>', 'Max hits', '10')
    .option('--json', 'Output JSON')
    .action(async (query: string, opts) => {
      const { executeKbSlashCommand } = await loadKbWrapCommands();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const parts = ['search', JSON.stringify(query)];
        if (opts.source) parts.push('--source', String(opts.source));
        if (opts.mode) parts.push('--mode', String(opts.mode));
        if (opts.space) parts.push('--space', String(opts.space));
        if (opts.limit) parts.push('--limit', String(opts.limit));
        const res = await executeKbSlashCommand(app, {
          domainSlug: domain.slug,
          cwd: domain.defaultCwd ?? process.cwd(),
          rest: parts.join(' '),
        });
        if (opts.json) {
          printJson(res.data);
          return;
        }
        process.stdout.write(`${fmt.bold(res.title)}\n${res.body}\n`);
      });
    });

  const wrapCmd = program
    .command('wrap')
    .description('Inspect or configure optional post-completion workflows (wrap / memory / better)');

  wrapCmd
    .command('config')
    .description('Show post-completion workflow configuration')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { formatPostCompletionConfigSummary } = await loadKbWrapCommands();
      await withApp(async (app) => {
        const cfg = app.postCompletion.getConfig();
        if (opts.json) {
          printJson(cfg);
          return;
        }
        process.stdout.write(`${formatPostCompletionConfigSummary(cfg)}\n`);
      });
    });

  // ---- provider ----
  const providerCmd = program.command('provider').description(t('cli.cmd.provider'));

  providerCmd
    .command('list')
    .description('List configured LLM providers')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      const { isExternalSecretRef } = await loadDomainTypes();
      await withApp(async (app) => {
        const providers = app.agents.listProviders();
        const activeProviderId = app.agents.getActiveProviderId();
        if (opts.json) {
          printJson({ activeProviderId, providers });
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Active', 'ID', 'Kind', 'Default Model', 'Models', 'Key Source', 'Enabled'],
            providers.map((p) => [
              p.id === activeProviderId ? '*' : '',
              p.id,
              p.kind,
              p.defaultModel,
              String(p.models.length),
              p.apiKeyEnv
                ? `env:${p.apiKeyEnv}`
                : p.secretRef && isExternalSecretRef(p.secretRef)
                  ? p.secretRef
                  : p.secretRef
                    ? 'local-secret'
                    : '(none)',
              p.enabled ? 'yes' : 'no',
            ]),
          )}\n`,
        );
      });
    });

  providerCmd
    .command('use <id>')
    .description('Set the global default LLM provider (affects all domains inheriting global defaults; requires --global)')
    .option('--global', 'Confirm updating the global default LLM provider')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        if (!opts.global) {
          throw new Error(
            "Refusing to switch the global default LLM provider without --global (this affects all domains inheriting the global default). Pass --global to update the global default, or use 'orc role set <role> <spec>' / 'orc main agent <spec>' for the active domain.",
          );
        }
        const settings = app.agents.getHarnixSettings();
        const prevProvider = settings.native.providerInstanceId ?? '(none)';
        if (
          !(await confirmConfig(
            {
              action: 'provider use',
              target: id,
              changes: [{ field: 'activeProvider', before: prevProvider, after: id }],
            },
            opts,
          ))
        ) {
          return;
        }
        const active = app.agents.useProvider(id);
        if (opts.json) {
          printJson({ ...active, scope: 'global' });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Active provider set to '${active.id}'`)} (${active.defaultModel}, ${active.models.length} models) [scope: global]\n`,
        );
      });
    });

  providerCmd
    .command('enable <id>')
    .description('Enable a configured provider')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const existing = app.agents.listProviders().find((p) => p.id === id);
        if (
          !(await confirmConfig(
            {
              action: 'provider enable',
              target: id,
              changes: [
                {
                  field: 'enabled',
                  before: existing ? String(existing.enabled) : '(unknown)',
                  after: 'true',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.agents.setProviderEnabled(id, true);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green(`Enabled provider '${updated.id}'`)}\n`);
      });
    });

  providerCmd
    .command('disable <id>')
    .description('Disable a configured provider without deleting it')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const existing = app.agents.listProviders().find((p) => p.id === id);
        if (
          !(await confirmConfig(
            {
              action: 'provider disable',
              target: id,
              changes: [
                {
                  field: 'enabled',
                  before: existing ? String(existing.enabled) : '(unknown)',
                  after: 'false',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.agents.setProviderEnabled(id, false);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green(`Disabled provider '${updated.id}'`)}\n`);
      });
    });

  const catalogCmd = providerCmd
    .command('catalog')
    .description('Inspect or refresh the local models.dev provider & model catalog cache');

  catalogCmd
    .command('refresh')
    .description('Fetch latest catalog from https://models.dev/api.json and update local cache')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        if (
          !(await confirmConfig(
            {
              action: 'provider catalog refresh',
              target: 'models.dev cache',
              changes: [
                {
                  field: 'catalogCache',
                  detail: 'Fetch https://models.dev/api.json and update local cache',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const status = await app.agents.refreshCatalog();
        if (opts.json) {
          printJson(status);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Cached models.dev catalog:`)} ${status.providerCount} providers, ${status.modelCount} models (${status.cachePath})\n`,
        );
      });
    });

  catalogCmd
    .command('list [query]')
    .description('List available 3rd-party providers from models.dev catalog')
    .option('--refresh', 'Force refresh from models.dev first')
    .option('--json', 'Output JSON')
    .action(async (query: string | undefined, opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        if (opts.refresh) {
          await app.agents.refreshCatalog();
        } else {
          await app.agents.ensureCatalogLoaded(true);
        }
        const providers = app.agents.listCatalogProviders({
          ...(query ? { query } : {}),
          requireBaseUrl: true,
        });
        const status = app.agents.getCatalogStatus();
        if (opts.json) {
          printJson({ status, providers });
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Catalog ID', 'Name', 'Kind', 'Models', 'Env Key', 'Base URL'],
            providers.slice(0, 40).map((p) => [
              p.id,
              p.name.slice(0, 22),
              p.kind,
              String(p.models.length),
              p.env[0] ?? '-',
              p.defaultBaseUrl,
            ]),
          )}\n`,
        );
        if (providers.length > 40) {
          process.stdout.write(
            `${fmt.dim(`Showing 40 of ${providers.length} providers. Pass a search query to narrow results.`)}\n`,
          );
        }
      });
    });

  catalogCmd
    .command('show <catalogId>')
    .description('Show models & metadata for a provider in the models.dev catalog')
    .option('--json', 'Output JSON')
    .action(async (catalogId: string, opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        await app.agents.ensureCatalogLoaded(true);
        const entry = app.agents.getCatalogProvider(catalogId);
        if (!entry) {
          throw new Error(`Catalog provider '${catalogId}' not found.`);
        }
        if (opts.json) {
          printJson(entry);
          return;
        }
        process.stdout.write(
          `${fmt.bold(`${entry.id} (${entry.name})`)}  kind=${entry.kind}  env=${entry.env.join(',') || '-'}\n` +
            `baseUrl: ${entry.defaultBaseUrl || '(custom required)'}\n\n` +
            `${renderTable(
              ['Model ID', 'Context', 'Output', 'Reasoning', 'Name'],
              entry.models.slice(0, 40).map((m) => [
                m.id,
                m.contextWindow ? String(m.contextWindow) : '-',
                m.outputLimit ? String(m.outputLimit) : '-',
                m.reasoning ? 'yes' : 'no',
                m.name.slice(0, 32),
              ]),
            )}\n`,
        );
      });
    });

  providerCmd
    .command('add-catalog <catalogId>')
    .description('Add a 3rd-party provider directly from models.dev catalog (auto-fills URL, env & models)')
    .option('--id <id>', 'Custom local provider id')
    .option('-u, --base-url <url>', 'Override provider base URL')
    .option('-k, --kind <kind>', 'Override protocol kind: openai-compatible | anthropic')
    .option('--api-key-env <var>', 'Override API key environment variable')
    .option('--api-key <key>', 'Store API key in local 0600 secrets file')
    .option('-m, --model <model>', 'Override default model id')
    .option('--models <list>', 'Comma-separated subset of model ids')
    .option('--activate', 'Also switch the global default active provider (requires --global)')
    .option('--global', 'Confirm activating the newly added provider as the global default')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (catalogId: string, opts) => {
      await withApp(async (app) => {
        if (opts.activate && !opts.global) {
          throw new Error(
            "Refusing to activate the global default LLM provider without --global (this affects all domains inheriting the global default). Pass --activate --global (or --global) to activate globally, or omit --activate to only register the provider.",
          );
        }
        const shouldActivate = Boolean(opts.global);
        const targetId = opts.id ? String(opts.id) : catalogId;
        const changes: ConfigChangeItem[] = [{ field: 'catalogId', after: catalogId }];
        if (opts.kind) changes.push({ field: 'kind', after: String(opts.kind) });
        if (opts.baseUrl) changes.push({ field: 'baseUrl', after: String(opts.baseUrl) });
        if (opts.model) changes.push({ field: 'defaultModel', after: String(opts.model) });
        if (opts.apiKeyEnv) changes.push({ field: 'apiKeyEnv', after: String(opts.apiKeyEnv) });
        if (opts.apiKey) changes.push({ field: 'apiKey', after: '(stored in local secrets)' });
        changes.push({ field: 'activate', after: String(shouldActivate) });
        if (
          !(await confirmConfig({ action: 'provider add-catalog', target: targetId, changes }, opts))
        ) {
          return;
        }
        await app.agents.ensureCatalogLoaded(true);
        const saved = app.agents.addProviderFromCatalog(catalogId, {
          ...(opts.id ? { id: opts.id } : {}),
          ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
          ...(opts.kind ? { kind: opts.kind as ProviderKind } : {}),
          ...(opts.apiKeyEnv ? { apiKeyEnv: opts.apiKeyEnv } : {}),
          ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
          ...(opts.model ? { defaultModel: opts.model } : {}),
          ...(opts.models
            ? {
                models: String(opts.models)
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
              }
            : {}),
          activate: shouldActivate,
        });
        if (opts.json) {
          printJson(shouldActivate ? { ...saved, scope: 'global' } : saved);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Added provider '${saved.id}' from models.dev`)} (${saved.models.length} models, default ${saved.defaultModel}, key=${saved.apiKeyEnv ? `env:${saved.apiKeyEnv}` : 'local-secret'})${shouldActivate ? ' [scope: global]' : ''}\n`,
        );
      });
    });

  providerCmd
    .command('add <id>')
    .description('Add or update a provider instance')
    .requiredOption('-k, --kind <kind>', 'openai-compatible | anthropic')
    .requiredOption('-u, --base-url <url>', 'Provider API base URL')
    .requiredOption('-m, --model <model>', 'Default model id')
    .option('-n, --name <name>', 'Display name')
    .option('--api-key-env <var>', 'Environment variable holding API key (recommended)')
    .option('--api-key <key>', 'Store API key in local 0600 secrets file')
    .option('--models <list>', 'Comma-separated model ids')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        if (opts.kind !== 'openai-compatible' && opts.kind !== 'anthropic') {
          throw new Error(
            `Invalid provider kind '${String(opts.kind)}'. Expected 'openai-compatible' or 'anthropic'.`,
          );
        }
        const existing = app.agents.listProviders().find((p) => p.id === id);
        const changes: ConfigChangeItem[] = [
          { field: 'kind', before: existing?.kind ?? '(new)', after: String(opts.kind) },
          { field: 'baseUrl', before: existing?.baseUrl ?? '(none)', after: String(opts.baseUrl) },
          {
            field: 'defaultModel',
            before: existing?.defaultModel ?? '(none)',
            after: String(opts.model),
          },
        ];
        if (opts.apiKeyEnv) changes.push({ field: 'apiKeyEnv', after: String(opts.apiKeyEnv) });
        if (opts.apiKey) changes.push({ field: 'apiKey', after: '(stored in local secrets)' });
        if (opts.models) changes.push({ field: 'models', after: String(opts.models) });
        if (!(await confirmConfig({ action: 'provider add', target: id, changes }, opts))) {
          return;
        }
        const provider = app.agents.addProvider({
          id,
          name: opts.name ?? id,
          kind: opts.kind as ProviderKind,
          baseUrl: opts.baseUrl,
          defaultModel: opts.model,
          ...(opts.apiKeyEnv ? { apiKeyEnv: opts.apiKeyEnv } : {}),
          ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
          ...(opts.models
            ? {
                models: String(opts.models)
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
              }
            : {}),
        });
        if (opts.json) {
          printJson(provider);
          return;
        }
        process.stdout.write(`${fmt.green(`Saved provider '${provider.id}'`)} (${provider.kind} / ${provider.defaultModel})\n`);
      });
    });

  providerCmd
    .command('sync-senv [aliases...]')
    .description('Import LLM providers from `senv ai provider` (resolves credentials on demand via senv, never writes plaintext keys)')
    .option('-k, --kind <kind>', 'Override protocol kind: openai-compatible | anthropic')
    .option('--no-prefix', 'Store provider ids as <alias> instead of senv-<alias>')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (aliases: string[], opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const kind = opts.kind as ProviderKind | undefined;
        if (kind && kind !== 'openai-compatible' && kind !== 'anthropic') {
          throw new Error(`Invalid kind '${kind}'. Expected 'openai-compatible' or 'anthropic'.`);
        }
        const changes: ConfigChangeItem[] = [
          { field: 'aliases', after: aliases.length > 0 ? aliases.join(', ') : '(all senv providers)' },
          { field: 'prefix', after: opts.prefix === false ? '(none)' : 'senv-' },
        ];
        if (kind) changes.push({ field: 'kind', after: kind });
        if (
          !(await confirmConfig(
            {
              action: 'provider sync-senv',
              target: aliases.length > 0 ? aliases.join(', ') : 'senv ai providers',
              changes,
            },
            opts,
          ))
        ) {
          return;
        }
        const res = await app.agents.syncProvidersFromSenv({
          ...(aliases.length > 0 ? { aliases } : {}),
          ...(kind ? { kind } : {}),
          ...(opts.prefix === false ? { noPrefix: true } : {}),
        });
        if (opts.json) {
          printJson({ synced: res.synced });
          return;
        }
        if (res.synced.length === 0) {
          process.stdout.write(`${fmt.yellow('No providers found in `senv ai provider`.')}\n`);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['ID', 'Kind', 'Default Model', 'Models', 'Key Source', 'Base URL'],
            res.synced.map((p) => [
              p.id,
              p.kind,
              p.defaultModel,
              String(p.models.length),
              p.secretRef ?? '(none)',
              p.baseUrl,
            ]),
          )}\n\n${fmt.green(`Synced ${res.synced.length} provider(s) from senv.`)}\n`,
        );
      });
    });

  providerCmd
    .command('remove <id>')
    .description('Remove a provider instance')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const existing = app.agents.listProviders().find((p) => p.id === id);
        if (
          !(await confirmConfig(
            {
              action: 'provider remove',
              target: id,
              danger: true,
              changes: [
                {
                  field: 'provider',
                  before: existing ? `${existing.kind} (${existing.defaultModel})` : '(not found)',
                  after: '(removed)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const removed = app.agents.removeProvider(id);
        if (!removed) {
          process.exitCode = 1;
          if (opts.json) {
            printJson({ ok: false, id, removed: false, error: `Provider '${id}' not found` });
            return;
          }
          process.stderr.write(`${fmt.yellow(`Provider '${id}' not found`)}\n`);
          return;
        }
        if (opts.json) {
          printJson({ ok: true, id, removed: true });
          return;
        }
        process.stdout.write(`${fmt.green(`Removed provider '${id}'`)}\n`);
      });
    });

  // ---- agent ----
  const agentCmd = program.command('agent').description(t('cli.cmd.agent'));

  agentCmd
    .command('list')
    .description('List harness descriptors and configured agents')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const descriptors = app.agents.listDescriptors();
        const settings = app.agents.getHarnixSettings();
        const providers = app.agents.listProviders();
        if (opts.json) {
          printJson({
            defaultKind: settings.defaultKind,
            descriptors,
            settings,
            providers,
          });
          return;
        }
        process.stdout.write(`${fmt.bold('Default Harness:')} ${settings.defaultKind}\n\n`);
        process.stdout.write(
          `${renderTable(
            ['Harness', 'Label', 'Requires Provider', 'Capabilities'],
            descriptors.map((d) => [
              d.id === settings.defaultKind ? `* ${d.id}` : d.id,
              d.name,
              d.requiresProvider ? 'yes' : 'no',
              d.capabilities.join(', '),
            ]),
          )}\n\n`,
        );
        const acpRows = Object.values(settings.acp.agents).map((a) => [
          a.id === settings.acp.defaultAgentId ? `* ${a.id}` : a.id,
          a.name,
          `${a.command} ${a.args.join(' ')}`.trim(),
          a.enabled ? 'yes' : 'no',
          'via permissionMode',
          `prompt=${a.promptTimeoutMs === 0 ? 'off' : `${Math.round(a.promptTimeoutMs / 1000)}s`} idle=${Math.round(a.idleTimeoutMs / 1000)}s(${a.idleTimeoutAction ?? 'warn'})`,
        ]);
        process.stdout.write(`${fmt.bold('Configured ACP Agents:')}\n`);
        process.stdout.write(
          acpRows.length > 0
            ? `${renderTable(['ID', 'Name', 'Command', 'Enabled', 'Permission', 'Timeout'], acpRows)}\n`
            : `${fmt.dim('(none — run `orc agent discover --sync`)')}\n`,
        );
      });
    });

  agentCmd
    .command('discover')
    .description('Scan local machine for mature ACP-compatible coding agents')
    .option('--sync', 'Save discovered usable agents into orc settings')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        if (
          opts.sync &&
          !(await confirmConfig(
            {
              action: 'agent discover --sync',
              target: 'acp agents',
              changes: [
                {
                  field: 'sync',
                  detail: 'Save discovered usable ACP agents into orc settings',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = await app.agents.discoverLocalAgents({ sync: Boolean(opts.sync) });
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['ID', 'Name', 'Status', 'Command'],
            res.discovered.map((d) => [
              d.id,
              d.name,
              d.status,
              `${d.suggestedEntry.command} ${d.suggestedEntry.args.join(' ')}`.trim(),
            ]),
          )}\n`,
        );
        if (opts.sync) {
          process.stdout.write(
            `\n${fmt.green(`Synced ${res.syncedIds.length} ACP agent(s):`)} ${res.syncedIds.join(', ') || '(none)'}\n`,
          );
        }
      });
    });

  agentCmd
    .command('use <kind>')
    .description('Set global default harness kind (native | pi | acp; affects all inheriting domains; requires --global)')
    .option('--provider <id>', 'Bind provider instance id (for native/pi)')
    .option('--model <model>', 'Bind model id (for native/pi)')
    .option('--acp-agent <id>', 'Set default ACP agent id (for acp)')
    .option('--global', 'Confirm updating the global default harness')
    .option('--readonly-only [bool]', '[Deprecated] Use --permission readonly or $permission readonly instead')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (kind: string, opts) => {
      await withApp(async (app) => {
        if (kind !== 'native' && kind !== 'pi' && kind !== 'acp') {
          throw new Error(`Invalid harness kind '${kind}'. Expected native, pi, or acp.`);
        }
        if (opts.readonlyOnly !== undefined) {
          throw new Error(
            "Option '--readonly-only' has been removed because ACP permissions are controlled uniformly by permissionMode. Use '--permission readonly' (CLI) or '$permission readonly' (TUI/REPL).",
          );
        }
        if (!opts.global) {
          throw new Error(
            "Refusing to switch the global default harness without --global (this affects all domains inheriting the global default). Pass --global to update the global default, or use 'orc role set <role> <spec>' / 'orc main agent <spec>' for the active domain.",
          );
        }
        const current = app.agents.getHarnixSettings();
        const changes: ConfigChangeItem[] = [
          { field: 'defaultKind', before: current.defaultKind, after: kind },
        ];
        if (opts.provider) changes.push({ field: 'provider', after: String(opts.provider) });
        if (opts.model) changes.push({ field: 'model', after: String(opts.model) });
        if (opts.acpAgent) {
          changes.push({
            field: 'acp.defaultAgentId',
            before: current.acp.defaultAgentId ?? '(none)',
            after: String(opts.acpAgent),
          });
        }
        if (!(await confirmConfig({ action: 'agent use', target: kind, changes }, opts))) {
          return;
        }
        let updated = app.agents.setDefaultHarnessKind(kind as HarnessKind);
        if (kind === 'native' && (opts.provider || opts.model)) {
          if (opts.provider) {
            app.agents.useProvider(opts.provider);
          }
          updated = app.agents.updateHarnixSettings({
            native: {
              ...(opts.provider ? { providerInstanceId: opts.provider } : {}),
              ...(opts.model ? { model: opts.model } : {}),
            },
          });
        } else if (kind === 'pi' && (opts.provider || opts.model)) {
          if (opts.provider) {
            app.agents.useProvider(opts.provider);
          }
          updated = app.agents.updateHarnixSettings({
            pi: {
              ...(opts.provider ? { providerInstanceId: opts.provider } : {}),
              ...(opts.model ? { model: opts.model } : {}),
            },
          });
        } else if (kind === 'acp') {
          if (opts.acpAgent) {
            updated = app.agents.updateHarnixSettings({
              acp: { defaultAgentId: opts.acpAgent },
            });
          }
          if (opts.readonlyOnly !== undefined) {
            updated = app.agents.setAcpReadonlyOnly(String(opts.readonlyOnly) === 'true');
          }
        }
        if (opts.json) {
          printJson({ ...updated, scope: 'global' });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Default harness set to '${updated.defaultKind}'`)} [scope: global]\n`,
        );
      });
    });

  agentCmd
    .command('timeout <acpAgentId>')
    .description('Configure ACP agent prompt/idle timeout and idle timeout action (warn | abort)')
    .option('--prompt-ms <ms>', 'Total wall-clock timeout in ms (0 disables hard cutoff; or 5000..86400000)')
    .option('--idle-ms <ms>', 'Silent probe threshold in ms (5000..3600000)')
    .option('--init-ms <ms>', 'ACP initialization timeout in ms (1000..120000)')
    .option('--idle-action <mode>', 'Action on suspected stuck idle: warn (default, non-destructive) or abort')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (acpAgentId: string, opts) => {
      await withApp(async (app) => {
        const parseOptMs = (raw: unknown, flag: string): number | undefined => {
          if (raw === undefined) return undefined;
          const n = Number(raw);
          if (!Number.isFinite(n)) throw new Error(`Invalid ${flag}: '${String(raw)}'`);
          return Math.round(n);
        };
        const idleActionRaw = opts.idleAction !== undefined ? String(opts.idleAction).trim().toLowerCase() : undefined;
        if (idleActionRaw !== undefined && idleActionRaw !== 'warn' && idleActionRaw !== 'abort') {
          throw new Error(`Invalid --idle-action '${idleActionRaw}'. Expected 'warn' or 'abort'.`);
        }
        const promptTimeoutMs = parseOptMs(opts.promptMs, '--prompt-ms');
        const idleTimeoutMs = parseOptMs(opts.idleMs, '--idle-ms');
        const initTimeoutMs = parseOptMs(opts.initMs, '--init-ms');
        const existing = app.agents.getHarnixSettings().acp.agents[acpAgentId];
        const changes: ConfigChangeItem[] = [];
        if (promptTimeoutMs !== undefined) {
          changes.push({
            field: 'promptTimeoutMs',
            before: existing ? String(existing.promptTimeoutMs ?? '(default)') : '(unknown)',
            after: String(promptTimeoutMs),
          });
        }
        if (idleTimeoutMs !== undefined) {
          changes.push({
            field: 'idleTimeoutMs',
            before: existing ? String(existing.idleTimeoutMs ?? '(default)') : '(unknown)',
            after: String(idleTimeoutMs),
          });
        }
        if (initTimeoutMs !== undefined) {
          changes.push({
            field: 'initTimeoutMs',
            before: existing ? String(existing.initTimeoutMs ?? '(default)') : '(unknown)',
            after: String(initTimeoutMs),
          });
        }
        if (idleActionRaw !== undefined) {
          changes.push({
            field: 'idleTimeoutAction',
            before: existing ? String(existing.idleTimeoutAction ?? 'warn') : '(unknown)',
            after: idleActionRaw,
          });
        }
        if (!(await confirmConfig({ action: 'agent timeout', target: acpAgentId, changes }, opts))) {
          return;
        }
        const entry = app.agents.updateAcpAgentTimeouts(acpAgentId, {
          ...(promptTimeoutMs !== undefined ? { promptTimeoutMs } : {}),
          ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
          ...(initTimeoutMs !== undefined ? { initTimeoutMs } : {}),
          ...(idleActionRaw !== undefined ? { idleTimeoutAction: idleActionRaw as 'warn' | 'abort' } : {}),
        });
        if (opts.json) {
          printJson(entry);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Updated ACP timeouts for '${entry.id}':`)} prompt=${entry.promptTimeoutMs === 0 ? 'off' : `${entry.promptTimeoutMs}ms`}, idle=${entry.idleTimeoutMs}ms (${entry.idleTimeoutAction ?? 'warn'}), init=${entry.initTimeoutMs}ms\n`,
        );
      });
    });

  agentCmd
    .command('probe [kind]')
    .description('Check connectivity and configuration health for a harness or ACP agent')
    .option('--provider <id>', 'Provider instance id')
    .option('--acp-agent <id>', 'Specific ACP agent id')
    .option('--json', 'Output JSON')
    .action(async (kind: string | undefined, opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        if (kind !== undefined && kind !== 'native' && kind !== 'pi' && kind !== 'acp') {
          throw new Error(`Invalid harness kind '${kind}'. Expected native, pi, or acp.`);
        }
        const res = await app.agents.probe({
          ...(kind ? { kind: kind as HarnessKind } : {}),
          ...(opts.provider ? { providerId: opts.provider } : {}),
          ...(opts.acpAgent ? { acpAgentId: opts.acpAgent } : {}),
        });
        if (!res.ok) process.exitCode = 1;
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${res.ok ? fmt.green('OK') : fmt.red('FAIL')} [${res.kind}] ${res.message}\n`,
        );
        if (res.details && res.details.length > 0) {
          process.stdout.write(
            `${renderTable(
              ['ID', 'Status', 'Agent', 'Message'],
              res.details.map((d) => [
                d.id,
                d.status,
                d.agentName ? `${d.agentName}${d.agentVersion ? ` ${d.agentVersion}` : ''}` : d.name,
                d.message,
              ]),
            )}\n`,
          );
        }
      });
    });

  agentCmd
    .command('models <acpAgentId>')
    .description('List selectable models for an ACP agent (reads local config/cache in <2ms, or --live to probe ACP)')
    .option('--live', 'Force spawning a live ACP probe process and merge with local models')
    .option('--json', 'Output JSON')
    .action(async (acpAgentId: string, opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const state = await app.agents.listAcpModels(acpAgentId, undefined, {
          forceLiveProbe: Boolean(opts.live),
        });
        if (opts.json) {
          printJson(state);
          return;
        }
        process.stdout.write(
          `${fmt.bold('ACP Agent:')} ${acpAgentId}  ${fmt.bold('Current:')} ${state.currentModelId ?? '(default)'}  ${fmt.bold('Source:')} ${state.source}${state.detail ? ` (${state.detail})` : ''}\n`,
        );
        if (state.availableModels.length > 0) {
          process.stdout.write(
            `${renderTable(
              ['Model ID', 'Name', 'Description'],
              state.availableModels.map((m) => [m.id, m.name ?? '-', m.description ?? '-']),
            )}\n`,
          );
        } else {
          process.stdout.write(`${fmt.dim('(No explicit model list advertised by this ACP agent)')}\n`);
        }
      });
    });

  // ---- preset (Agent + Model + Effort Presets) ----
  const presetCmd = program
    .command('preset')
    .description(t('cli.cmd.preset'));

  presetCmd
    .command('list')
    .description('List saved agent+model+effort presets in Shift+Tab cycle order')
    .option('-d, --domain <slug>', 'Filter presets allowed in the specified domain')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      const { formatAgentPresetSpec } = await loadDomainTypes();
      await withApp(async (app) => {
        const config = app.agents.getAgentPresetsConfig();
        const filterDomainSlug = opts.domain
          ? app.domains.resolve(String(opts.domain)).slug
          : undefined;
        const presets = filterDomainSlug
          ? app.agents.listAgentPresets({ domainSlug: filterDomainSlug })
          : config.presets;
        if (opts.json) {
          printJson(
            filterDomainSlug ? { ...config, presets, domainSlug: filterDomainSlug } : config,
          );
          return;
        }
        if (presets.length === 0) {
          process.stdout.write(
            `${fmt.dim(
              filterDomainSlug
                ? `(No presets available for domain '${filterDomainSlug}')`
                : '(No presets configured — add one via `orc preset add <id> <spec> --effort <off|minimal|low|medium|high|xhigh|max>`)',
            )}\n`,
          );
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['#', 'Preset', 'Binding + Effort', 'Domains', 'Label', 'Description'],
            presets.map((p, idx) => [
              String(idx + 1),
              `${p.id === config.activePresetId ? '* ' : '  '}${p.id}`,
              formatAgentPresetSpec(p),
              p.domains && p.domains.length > 0 ? p.domains.join(', ') : '* (all)',
              p.label ?? '-',
              p.description ?? '-',
            ]),
          )}\n`,
        );
      });
    });

  presetCmd
    .command('add <id> <spec>')
    .description('Add or update an agent+model+effort preset (`<native|pi|acp>:<id>[@model]`)')
    .option('-m, --model <model>', 'Model id override')
    .option('-e, --effort <level>', 'Reasoning effort: off | minimal | low | medium | high | xhigh | max', 'medium')
    .option('--label <text>', 'Optional display label')
    .option('--desc <text>', 'Optional description')
    .option('--domains <csv>', 'Comma-separated domain slugs allowed to use this preset (empty to allow all)')
    .option('-d, --domain <slug>', 'Target domain for validation / --activate (default: active domain)')
    .option('--global', 'When combined with --activate, activate globally instead of for a single domain')
    .option('--activate', 'Immediately activate this preset (default: active domain; pass --global for global)')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, spec: string, opts) => {
      const { formatAgentPresetSpec, formatBinding, parseBindingSpec, parseReasoningEffortStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const activationScope = opts.activate
          ? app.resolveMutationScope(buildCliScopeOptions(opts))
          : undefined;
        const domain =
          activationScope?.kind === 'domain'
            ? activationScope.domain
            : app.domains.resolve(opts.domain);
        const effort = parseReasoningEffortStrict(String(opts.effort));
        const binding = parseBindingSpec(spec, {
          ...(opts.model ? { model: String(opts.model) } : {}),
        });
        const domainsOpt =
          opts.domains !== undefined
            ? (() => {
                const raw = String(opts.domains).trim();
                if (!raw || raw.toLowerCase() === 'all' || raw.toLowerCase() === 'clear') {
                  return null;
                }
                return parseCsvList(raw);
              })()
            : undefined;
        const existing = app.agents.getAgentPreset(id);
        const effectiveDomains =
          domainsOpt === null
            ? undefined
            : domainsOpt !== undefined
              ? domainsOpt
              : existing?.domains;
        const changes: ConfigChangeItem[] = [
          {
            field: 'binding',
            before: existing ? formatBinding(existing.binding) : '(new)',
            after: formatBinding(binding),
          },
          {
            field: 'effort',
            before: existing?.reasoningEffort ?? '(none)',
            after: effort,
          },
        ];
        if (domainsOpt !== undefined) {
          changes.push({
            field: 'domains',
            before: existing?.domains?.join(', ') ?? '(all)',
            after: domainsOpt === null ? '(all)' : domainsOpt.join(', '),
          });
        }
        if (opts.activate) changes.push({ field: 'activate', after: 'true' });
        if (!(await confirmConfig({ action: 'preset add', target: id, changes }, opts))) {
          return;
        }
        const allowedInValidationDomain =
          !effectiveDomains ||
          effectiveDomains.length === 0 ||
          effectiveDomains.some((d) => d.toLowerCase() === domain.slug.toLowerCase());
        const saved = app.agents.saveAgentPreset({
          id,
          ...(opts.label ? { label: String(opts.label) } : {}),
          binding,
          reasoningEffort: effort,
          ...(opts.desc ? { description: String(opts.desc) } : {}),
          ...(domainsOpt !== undefined ? { domains: domainsOpt } : {}),
          ...(allowedInValidationDomain ? { domain } : {}),
        });
        let activatedScopeStr: string | undefined;
        let activatedScopeTag = '';
        if (opts.activate) {
          const activated = app.agents.activateAgentPreset(
            saved.id,
            buildCliScopeOptions(opts),
          );
          if (activated.scope.kind === 'global') {
            app.updateUiPreferences({
              reasoningEffort: saved.reasoningEffort,
              ...(saved.binding.harnessKind !== 'acp'
                ? { llmHarnessKind: saved.binding.harnessKind }
                : {}),
            });
          }
          activatedScopeStr = formatMutationScope(activated.scope);
          activatedScopeTag = ` ${formatMutationScopeTag(activated.scope)}`;
        }
        if (opts.json) {
          printJson(activatedScopeStr ? { ...saved, scope: activatedScopeStr } : saved);
          return;
        }
        const scopeTag =
          saved.domains && saved.domains.length > 0 ? ` [domains: ${saved.domains.join(', ')}]` : '';
        process.stdout.write(
          `${fmt.green(`Saved preset '${saved.id}'`)} -> ${formatAgentPresetSpec(saved)}${scopeTag}${activatedScopeTag}\n`,
        );
      });
    });

  presetCmd
    .command('use <id>')
    .description('Activate a saved preset for the active domain (or globally with --global)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Activate preset as the global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      const { formatAgentPresetSpec } = await loadDomainTypes();
      await withApp(async (app) => {
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const currentCfg = app.agents.getAgentPresetsConfig();
        if (
          !(await confirmConfig(
            {
              action: 'preset use',
              target: `${id} (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'activePreset',
                  before: currentCfg.activePresetId ?? '(none)',
                  after: id,
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const activated = app.agents.activateAgentPreset(id, scopeOpts);
        if (activated.scope.kind === 'global') {
          app.updateUiPreferences({
            reasoningEffort: activated.preset.reasoningEffort,
            ...(activated.preset.binding.harnessKind !== 'acp'
              ? { llmHarnessKind: activated.preset.binding.harnessKind }
              : {}),
          });
        }
        const scopeStr = formatMutationScope(activated.scope);
        const scopeTag = formatMutationScopeTag(activated.scope);
        if (opts.json) {
          printJson({ ...activated, scope: scopeStr });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Active preset -> '${activated.preset.id}'`)} (${formatAgentPresetSpec(activated.preset)}) ${scopeTag}\n`,
        );
      });
    });

  presetCmd
    .command('remove <id>')
    .alias('rm')
    .description('Delete a saved preset')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      const { formatAgentPresetSpec } = await loadDomainTypes();
      await withApp(async (app) => {
        const existing = app.agents.getAgentPreset(id);
        if (
          !(await confirmConfig(
            {
              action: 'preset remove',
              target: id,
              danger: true,
              changes: [
                {
                  field: 'preset',
                  before: existing ? formatAgentPresetSpec(existing) : '(not found)',
                  after: '(removed)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.agents.removeAgentPreset(id);
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${res.removed ? fmt.green(`Removed preset '${id}'`) : fmt.yellow(`Preset '${id}' not found`)}\n`,
        );
      });
    });

  presetCmd
    .command('move <id> <position>')
    .description('Reorder a saved preset (1-based position in Shift+Tab cycle)')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, positionRaw: string, opts) => {
      await withApp(async (app) => {
        const pos = Number.parseInt(positionRaw, 10);
        const currentCfg = app.agents.getAgentPresetsConfig();
        const prevIdx = currentCfg.presets.findIndex((p) => p.id === id);
        if (
          !(await confirmConfig(
            {
              action: 'preset move',
              target: id,
              changes: [
                {
                  field: 'position',
                  before: prevIdx >= 0 ? String(prevIdx + 1) : '(unknown)',
                  after: String(pos),
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.agents.moveAgentPreset(id, pos);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Reordered presets -> ${updated.presets.map((p, idx) => `${idx + 1}.${p.id}`).join('  ')}`)}\n`,
        );
      });
    });

  // ---- main ----
  const mainCmd = program.command('main').description(t('cli.cmd.main'));

  mainCmd
    .command('show')
    .description('Show active Main session configuration & budgets')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { formatBinding } = await loadDomainTypes();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const mainSession = app.chat.getOrCreateMainSession(domain);
        const effectivePolicy = app.domains.resolveEffectivePolicy(domain);
        const mainScenario = app.roles.getScenarioView('main_chat', domain);
        const effectiveMainBinding =
          mainScenario.targetKind === 'preset' && !mainScenario.presetMissing
            ? (() => {
                const preset = mainScenario.presetId
                  ? app.agents.getAgentPreset(mainScenario.presetId)
                  : undefined;
                return preset
                  ? { ...preset.binding, reasoningEffort: preset.reasoningEffort }
                  : (app.roles.getRoleBinding('main', domain) ?? effectivePolicy.session.mainBinding);
              })()
            : mainScenario.targetKind === 'binding' && mainScenario.directBinding
              ? mainScenario.directBinding
              : (mainScenario.effectiveRole !== 'council'
                  ? app.roles.getRoleBinding(mainScenario.effectiveRole, domain)
                  : undefined) ?? effectivePolicy.session.mainBinding;
        const mainTargetDisplay =
          mainScenario.targetKind === 'preset'
            ? `preset:${mainScenario.presetId}${mainScenario.presetMissing ? ' (MISSING)' : ''} (${mainScenario.bindingLabel})`
            : mainScenario.targetKind === 'binding'
              ? `binding ${mainScenario.bindingLabel}`
              : mainScenario.targetKind === 'role'
                ? `@${mainScenario.effectiveRole} (${mainScenario.bindingLabel})`
                : effectiveMainBinding
                  ? formatBinding(effectiveMainBinding)
                  : '(inherit domain default)';
        if (opts.json) {
          printJson({
            domain: domain.slug,
            mainSession,
            mainReasoningEffort: effectivePolicy.session.mainReasoningEffort,
            defaultSessionStyle: effectivePolicy.session.defaultSessionStyle,
            mainBinding: effectiveMainBinding ?? null,
            mainScenario: {
              targetKind: mainScenario.targetKind,
              effectiveRole: mainScenario.effectiveRole,
              ...(mainScenario.presetId ? { presetId: mainScenario.presetId } : {}),
              ...(mainScenario.presetMissing !== undefined
                ? { presetMissing: mainScenario.presetMissing }
                : {}),
              bindingLabel: mainScenario.bindingLabel,
            },
            mainOffloadMaxReadonlySteps: effectivePolicy.session.mainOffloadMaxReadonlySteps,
            mainOffloadMaxElapsedMs: effectivePolicy.session.mainOffloadMaxElapsedMs,
          });
          return;
        }
        process.stdout.write(
          `${fmt.bold('Main Session')} id=${mainSession.id} domain=${domain.slug} cwd=${mainSession.cwd}\n` +
            `  workspace: readonly (auto-offloads writes & long work to WorkSession)\n` +
            `  think: ${effectivePolicy.session.mainReasoningEffort}\n` +
            `  default session style: ${effectivePolicy.session.defaultSessionStyle}\n` +
            `  agent: ${mainTargetDisplay}\n` +
            `  budgets: maxReadonlySteps=${effectivePolicy.session.mainOffloadMaxReadonlySteps}, maxElapsedMs=${effectivePolicy.session.mainOffloadMaxElapsedMs}\n`,
        );
      });
    });

  mainCmd
    .command('think <level>')
    .description('Set Main session reasoning effort (off | minimal | low | medium | high | xhigh | max | inherit)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (level: string, opts) => {
      const { parseMainReasoningEffortStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const mainReasoningEffort = parseMainReasoningEffortStrict(level);
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.getEffectiveUiPreferences(scope.domain)
            : app.getUiPreferences();
        if (
          !(await confirmConfig(
            {
              action: 'main think',
              target: `main session (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'mainReasoningEffort',
                  before: current.mainReasoningEffort ?? 'inherit',
                  after: mainReasoningEffort,
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.updateScopedPreferences({ mainReasoningEffort }, scopeOpts);
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({
            scope: scopeStr,
            mainReasoningEffort: res.preferences.mainReasoningEffort,
          });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Main reasoning effort set to ${res.preferences.mainReasoningEffort}`)} ${scopeTag}\n`,
        );
      });
    });

  mainCmd
    .command('style <style>')
    .description('Set default WorkSession style created from Main (sage | orchestrator)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (styleRaw: string, opts) => {
      const { parseSessionStyleStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const defaultSessionStyle = parseSessionStyleStrict(styleRaw);
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.getEffectiveUiPreferences(scope.domain)
            : app.getUiPreferences();
        if (
          !(await confirmConfig(
            {
              action: 'main style',
              target: `main session (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'defaultSessionStyle',
                  before: current.defaultSessionStyle ?? 'sage',
                  after: defaultSessionStyle,
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.updateScopedPreferences({ defaultSessionStyle }, scopeOpts);
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({
            scope: scopeStr,
            defaultSessionStyle: res.preferences.defaultSessionStyle,
          });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Default WorkSession style set to ${res.preferences.defaultSessionStyle}`)} ${scopeTag}\n`,
        );
      });
    });

  mainCmd
    .command('agent <spec>')
    .description('Set dedicated Main session agent binding (<preset|kind:id[@model]> or "inherit")')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (spec: string, opts) => {
      const { formatBinding, stripBindingPermission } = await loadDomainTypes();
      await withApp(async (app) => {
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const lower = spec.trim().toLowerCase();
        const current =
          scope.kind === 'domain'
            ? app.getEffectiveUiPreferences(scope.domain)
            : app.getUiPreferences();
        const beforeLabel = current.mainBinding ? formatBinding(current.mainBinding) : 'inherit';
        if (lower === 'inherit' || lower === 'clear') {
          if (
            !(await confirmConfig(
              {
                action: 'main agent',
                target: `main session (${formatMutationScope(scope)})`,
                changes: [{ field: 'mainBinding', before: beforeLabel, after: 'inherit' }],
              },
              opts,
            ))
          ) {
            return;
          }
          const res = app.updateScopedPreferences({ mainBinding: undefined }, scopeOpts);
          const scopeStr = formatMutationScope(res.scope);
          const scopeTag = formatMutationScopeTag(res.scope);
          if (opts.json) {
            printJson({ scope: scopeStr, mainBinding: res.preferences.mainBinding ?? null });
            return;
          }
          process.stdout.write(
            `${fmt.green('Main agent reset to inherited domain default')} ${scopeTag}\n`,
          );
          return;
        }
        const resolved = app.agents.resolveBindingOrPresetSpec(spec, {
          ...(scope.kind === 'domain' ? { domain: scope.domain } : {}),
        });
        const nextBinding = stripBindingPermission(resolved.binding);
        if (
          !(await confirmConfig(
            {
              action: 'main agent',
              target: `main session (${formatMutationScope(scope)})`,
              changes: [
                { field: 'mainBinding', before: beforeLabel, after: formatBinding(nextBinding) },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.updateScopedPreferences(
          { mainBinding: nextBinding },
          scopeOpts,
        );
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({ scope: scopeStr, mainBinding: res.preferences.mainBinding ?? null });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Main agent set to ${formatBinding(res.preferences.mainBinding)}`)} ${scopeTag}\n`,
        );
      });
    });

  // ---- decision (Unified Decision LLM / Inherited Agent Engine) ----
  const decisionCmd = program.command('decision').description(t('cli.cmd.decision'));

  decisionCmd
    .command('show')
    .description('Show Decision engine configuration, effective model, and audit summary')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { formatDecisionStatusReport } = await loadDecisionService();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const status = app.decisions.getEffectiveStatus(domain.slug);
        const stats = app.decisions.getStats({ domainSlug: domain.slug });
        if (opts.json) {
          printJson({ domain: domain.slug, ...status, stats });
          return;
        }
        process.stdout.write(`${formatDecisionStatusReport(status, stats)}\n`);
      });
    });

  decisionCmd
    .command('on')
    .description('Enable Decision engine')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.decisions.getEffectiveConfig(scope.domain.slug)
            : app.decisions.getConfig();
        if (
          !(await confirmConfig(
            {
              action: 'decision on',
              target: `decision engine (${formatMutationScope(scope)})`,
              changes: [{ field: 'enabled', before: String(current.enabled), after: 'true' }],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.decisions.updateScopedConfig({ enabled: true }, scopeOpts);
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({ ...res.config, scope: scopeStr });
          return;
        }
        process.stdout.write(`${fmt.green('Decision engine enabled')} ${scopeTag}\n`);
      });
    });

  decisionCmd
    .command('off')
    .description('Disable Decision LLM calls (fast-path & heuristic fallback only)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.decisions.getEffectiveConfig(scope.domain.slug)
            : app.decisions.getConfig();
        if (
          !(await confirmConfig(
            {
              action: 'decision off',
              target: `decision engine (${formatMutationScope(scope)})`,
              changes: [{ field: 'enabled', before: String(current.enabled), after: 'false' }],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.decisions.updateScopedConfig({ enabled: false }, scopeOpts);
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({ ...res.config, scope: scopeStr });
          return;
        }
        process.stdout.write(
          `${fmt.yellow('Decision engine disabled (fast-path & heuristic only)')} ${scopeTag}\n`,
        );
      });
    });

  decisionCmd
    .command('agent <spec>')
    .description('Bind dedicated Decision LLM (<preset|kind:id[@model]>), "inherit", or "auto"')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (spec: string, opts) => {
      await withApp(async (app) => {
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const statusDomain = scope.kind === 'domain' ? scope.domain : app.domains.getActive();
        const beforeStatus = app.decisions.getEffectiveStatus(statusDomain.slug);
        if (
          !(await confirmConfig(
            {
              action: 'decision agent',
              target: `decision engine (${formatMutationScope(scope)})`,
              changes: [{ field: 'agent', before: beforeStatus.effectiveLabel, after: spec }],
            },
            opts,
          ))
        ) {
          return;
        }
        const config = app.decisions.setAgentBinding(spec, scopeOpts);
        const status = app.decisions.getEffectiveStatus(statusDomain.slug);
        const scopeStr = formatMutationScope(scope);
        const scopeTag = formatMutationScopeTag(scope);
        if (opts.json) {
          printJson({ scope: scopeStr, config, effective: status });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Decision agent set to ${status.effectiveLabel}`)} ${scopeTag}\n`,
        );
      });
    });

  decisionCmd
    .command('think <level>')
    .description('Set Decision reasoning effort (off | minimal | low | medium | high | xhigh | max)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (level: string, opts) => {
      const { parseReasoningEffortStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const reasoningEffort = parseReasoningEffortStrict(level);
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.decisions.getEffectiveConfig(scope.domain.slug)
            : app.decisions.getConfig();
        if (
          !(await confirmConfig(
            {
              action: 'decision think',
              target: `decision engine (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'reasoningEffort',
                  before: current.reasoningEffort,
                  after: reasoningEffort,
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.decisions.updateScopedConfig({ reasoningEffort }, scopeOpts);
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({ ...res.config, scope: scopeStr });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Decision reasoning effort set to ${res.config.reasoningEffort}`)} ${scopeTag}\n`,
        );
      });
    });

  decisionCmd
    .command('timeout <ms>')
    .description('Set Decision timeout in milliseconds (500..60000)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (msRaw: string, opts) => {
      await withApp(async (app) => {
        const ms = Number.parseInt(msRaw, 10);
        if (!Number.isFinite(ms) || ms <= 0) {
          throw new Error(`Invalid timeout '${msRaw}'. Expected a positive integer in ms.`);
        }
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.decisions.getEffectiveConfig(scope.domain.slug)
            : app.decisions.getConfig();
        if (
          !(await confirmConfig(
            {
              action: 'decision timeout',
              target: `decision engine (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'timeoutMs',
                  before: `${current.timeoutMs}ms`,
                  after: `${ms}ms`,
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.decisions.updateScopedConfig({ timeoutMs: ms }, scopeOpts);
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({ ...res.config, scope: scopeStr });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Decision timeout set to ${res.config.timeoutMs}ms`)} ${scopeTag}\n`,
        );
      });
    });

  decisionCmd
    .command('confidence <level>')
    .description('Set minimum Decision confidence threshold (low | medium | high)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (level: string, opts) => {
      const { parseDecisionConfidenceStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const minConfidence = parseDecisionConfidenceStrict(level);
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.decisions.getEffectiveConfig(scope.domain.slug)
            : app.decisions.getConfig();
        if (
          !(await confirmConfig(
            {
              action: 'decision confidence',
              target: `decision engine (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'minConfidence',
                  before: current.minConfidence,
                  after: minConfidence,
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.decisions.updateScopedConfig({ minConfidence }, scopeOpts);
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({ ...res.config, scope: scopeStr });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Decision minConfidence set to ${res.config.minConfidence}`)} ${scopeTag}\n`,
        );
      });
    });

  decisionCmd
    .command('scenario <name> <state>')
    .description(
      'Toggle a Decision scenario (main_route|main_offload|handoff_distill|task_health|danger_guard|session_title) on or off',
    )
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (nameRaw: string, stateRaw: string, opts) => {
      const { parseDecisionScenarioStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const scenario = parseDecisionScenarioStrict(nameRaw);
        const cleaned = stateRaw.trim().toLowerCase();
        if (cleaned !== 'on' && cleaned !== 'off' && cleaned !== 'true' && cleaned !== 'false') {
          throw new Error(`Invalid state '${stateRaw}'. Expected 'on' or 'off'.`);
        }
        const enabled = cleaned === 'on' || cleaned === 'true';
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.decisions.getEffectiveConfig(scope.domain.slug)
            : app.decisions.getConfig();
        const prevState = current.scenarios[scenario] !== false;
        if (
          !(await confirmConfig(
            {
              action: 'decision scenario',
              target: `${scenario} (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'enabled',
                  before: prevState ? 'on' : 'off',
                  after: enabled ? 'on' : 'off',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.decisions.updateScopedConfig(
          { scenarios: { [scenario]: enabled } },
          scopeOpts,
        );
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({ ...res.config, scope: scopeStr });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Decision scenario '${scenario}' set to ${enabled ? 'on' : 'off'}`)} ${scopeTag}\n`,
        );
      });
    });

  decisionCmd
    .command('stats')
    .description('Show Decision audit statistics and accuracy feedback')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('-s, --scenario <name>', 'Filter by scenario')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { parseDecisionScenarioStrict } = await loadDomainTypes();
      const { formatDecisionStatusReport } = await loadDecisionService();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const scenario = opts.scenario ? parseDecisionScenarioStrict(opts.scenario) : undefined;
        const stats = app.decisions.getStats({
          domainSlug: domain.slug,
          ...(scenario ? { scenario } : {}),
        });
        if (opts.json) {
          printJson(stats);
          return;
        }
        const status = app.decisions.getEffectiveStatus(domain.slug);
        process.stdout.write(`${formatDecisionStatusReport(status, stats)}\n`);
      });
    });

  decisionCmd
    .command('history')
    .description('List recent Decision audit log entries')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('-s, --scenario <name>', 'Filter by scenario')
    .option('-n, --limit <count>', 'Max records to show', '20')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { parseDecisionScenarioStrict } = await loadDomainTypes();
      const { formatDecisionLogsReport } = await loadDecisionService();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const scenario = opts.scenario ? parseDecisionScenarioStrict(opts.scenario) : undefined;
        const limit = Number.parseInt(String(opts.limit ?? '20'), 10);
        const logs = app.decisions.listLogs({
          domainSlug: domain.slug,
          ...(scenario ? { scenario } : {}),
          limit: Number.isFinite(limit) && limit > 0 ? limit : 20,
        });
        if (opts.json) {
          printJson(logs);
          return;
        }
        process.stdout.write(`${formatDecisionLogsReport(logs)}\n`);
      });
    });

  decisionCmd
    .command('test <scenario> <input...>')
    .description('Dry-run a Decision scenario (main_route | main_offload | danger_guard | session_title)')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--json', 'Output JSON')
    .action(async (scenarioRaw: string, inputParts: string[], opts) => {
      const { parseDecisionScenarioStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const scenario = parseDecisionScenarioStrict(scenarioRaw);
        const input = inputParts.join(' ').trim();
        const cwd = app.domains.resolveCwd(domain);
        let outcome: unknown;
        if (scenario === 'main_route') {
          const activeSessions = app.store
            .listWorkSessions(domain.id, { archived: 'exclude' })
            .slice(0, 8)
            .map((s) => ({
              code: s.code,
              title: s.title,
              status: s.status,
              ...(s.policy.preset ? { preset: s.policy.preset } : {}),
            }));
          const pendingHandoffs = app.store
            .listSessionHandoffs({ domainId: domain.id, deliveryState: 'pending', limit: 5 })
            .map((h) => ({
              sessionCode: h.sessionCode,
              sessionTitle: h.sessionTitle,
              outcome: h.outcome,
              headline: h.headline,
            }));
          outcome = await app.decisions.decideMainRoute(
            { userInput: input, activeSessions, pendingHandoffs, cwd },
            { domainId: domain.id, cwd, skipAudit: true, forceLlm: true },
          );
        } else if (scenario === 'main_offload') {
          outcome = await app.decisions.decideMainOffload(
            { originalInput: input, reason: 'manual_offload', toolNotes: [] },
            { domainId: domain.id, cwd, skipAudit: true },
          );
        } else if (scenario === 'danger_guard') {
          outcome = await app.decisions.decideDangerGuard(
            {
              request: {
                toolName: 'run_command',
                toolKind: 'execute',
                input: { command: input },
              },
              commandText: input,
            },
            { domainId: domain.id, cwd, skipAudit: true },
          );
        } else if (scenario === 'session_title') {
          outcome = await app.decisions.decideSessionTitle(
            { goal: input, cwd },
            { domainId: domain.id, cwd, skipAudit: true },
          );
        } else {
          throw new Error(
            `Dry-run CLI test supports main_route, main_offload, danger_guard, or session_title (got '${scenario}').`,
          );
        }
        printJson(outcome);
      });
    });

  // ---- session (Layer 2: WorkSession) ----
  const sessionCmd = program.command('session').description(t('cli.cmd.session'));

  sessionCmd
    .command('list')
    .description('List work sessions in current (or specified / all) domain')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('-q, --query <query>', 'Fuzzy filter by code, title, goal, status, or style')
    .option('--all', 'List sessions across all domains')
    .option('--archived', 'List archived sessions only')
    .option('--include-archived', 'Include both active and archived sessions')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { EMPTY_TOKEN_USAGE_STATS, formatTokenUsageCompact, formatWorkSessionPolicyCompact } = await loadDomainTypes();
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const archived: SessionArchiveFilter = opts.archived
          ? 'only'
          : opts.includeArchived
            ? 'all'
            : 'exclude';
        const sessions = opts.query
          ? app.workSessions
              .searchWorkSessions(String(opts.query), {
                ...(opts.domain ? { domainSlug: opts.domain } : {}),
                allDomains: Boolean(opts.all),
                archived,
              })
              .map((m) => m.item)
          : app.workSessions.listWorkSessions(opts.domain, Boolean(opts.all), { archived });
        const usageMap = app.workSessions.getWorkSessionsTokenUsageMap(sessions.map((s) => s.id));
        if (opts.json) {
          printJson({
            sessions: sessions.map((s) => ({
              ...s,
              tokenUsage: usageMap.get(s.id) ?? EMPTY_TOKEN_USAGE_STATS,
            })),
          });
          return;
        }
        process.stdout.write(
          sessions.length > 0
            ? `${renderTable(
                ['Code', 'Style', 'Status', 'Archived', 'Permission', 'Policy', 'Plan', t('cli.col.tokens'), 'Title', 'CWD'],
                sessions.map((s) => {
                  const tok = usageMap.get(s.id) ?? EMPTY_TOKEN_USAGE_STATS;
                  const tokCell =
                    tok.totalTokens > 0
                      ? formatTokenUsageCompact(tok, { ultraCompact: true })
                      : '-';
                  return [
                    s.autoCreated ? `${s.code}*` : s.code,
                    s.policy.style,
                    s.status,
                    s.archivedAt ? s.archivedAt.slice(0, 16).replace('T', ' ') : '-',
                    s.permissionMode ?? '-',
                    formatWorkSessionPolicyCompact(s.policy),
                    s.activePlanVersion ? `v${s.activePlanVersion}` : '-',
                    tokCell,
                    s.title.slice(0, 40),
                    s.cwd,
                  ];
                }),
              )}\n`
            : `${fmt.dim('(No work sessions found)')}\n`,
        );
      });
    });

  sessionCmd
    .command('new <title>')
    .description('Create a new work session')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('-g, --goal <text>', 'Detailed goal statement (defaults to title)')
    .option('--preset <preset>', 'Launch preset: ship | shape | fix | epic | research | quick')
    .option('--complexity <level>', 'Task complexity: simple | medium | complex')
    .option('--style <style>', 'WorkSession style: sage | orchestrator')
    .option('--verify-mode <mode>', 'Verification mode: quick | strict')
    .option('--require-plan', 'Require formal 4-section plan approval')
    .option('--phase-gate <gate>', 'Workspace write gate: none | plan_approval | readonly_only')
    .option('--permission <mode>', 'Permission mode: readonly | ask | auto')
    .option('--cwd <dir>', 'Working directory')
    .option('--worktree', 'Force creating an isolated Git worktree for this session')
    .option('--no-worktree', 'Disable Git worktree isolation for this session')
    .option('--base <ref>', 'Base Git ref when creating the worktree (defaults to HEAD)')
    .option('-a, --agent <spec>', 'Session agent binding (<native|pi|acp>:<id>[@model])')
    .option('-m, --model <model>', 'Model override')
    .option('--json', 'Output JSON')
    .action(async (title: string, opts, cmd) => {
      const { formatWorkSessionPolicyCompact, parseBindingSpec, parsePermissionModeStrict, parseSessionStyleStrict, parseTaskComplexityStrict, parseWorkSessionPhaseGateStrict, parseWorkSessionPresetStrict, parseWorkSessionVerificationModeStrict } = await loadDomainTypes();
      const { formatSessionWorktreeLine } = await loadWorktreeService();
      await withApp(async (app) => {
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const binding = opts.agent
          ? parseBindingSpec(opts.agent, { ...(opts.model ? { model: opts.model } : {}) })
          : undefined;
        const preset = opts.preset ? parseWorkSessionPresetStrict(String(opts.preset)) : undefined;
        const complexity = opts.complexity
          ? parseTaskComplexityStrict(String(opts.complexity))
          : undefined;
        const style = opts.style ? parseSessionStyleStrict(String(opts.style)) : undefined;
        const wtSource = cmd.getOptionValueSource?.('worktree');
        const useWorktree: boolean | undefined =
          wtSource === 'cli' ? Boolean(opts.worktree) : undefined;
        const baseRef = typeof opts.base === 'string' && opts.base.trim() ? opts.base.trim() : undefined;
        const policyPatch: WorkSessionPolicyPatch = {
          ...(style ? { style } : {}),
          ...(complexity ? { complexity } : {}),
          ...(opts.verifyMode
            ? { verificationMode: parseWorkSessionVerificationModeStrict(String(opts.verifyMode)) }
            : {}),
          ...(opts.requirePlan ? { phaseGate: 'plan_approval' } : {}),
          ...(opts.phaseGate
            ? { phaseGate: parseWorkSessionPhaseGateStrict(String(opts.phaseGate)) }
            : {}),
        };
        const hasPolicy = Object.keys(policyPatch).length > 0;
        let session = app.workSessions.createWorkSession({
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          title,
          goal: opts.goal ?? title,
          ...(preset ? { preset } : {}),
          ...(style ? { style } : {}),
          ...(hasPolicy ? { policy: policyPatch } : {}),
          ...(useWorktree !== undefined ? { useWorktree } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(binding ? { binding } : {}),
        });
        if (useWorktree || (preset && preset !== 'research' && preset !== 'quick')) {
          const wtRes = await app.worktrees
            .ensureSessionWorktree(session.id, {
              ...(useWorktree !== undefined ? { useWorktree } : {}),
              ...(baseRef ? { baseRef } : {}),
            })
            .catch(() => undefined);
          if (wtRes?.session) {
            session = wtRes.session;
          }
        }
        if (opts.json) {
          printJson(session);
          return;
        }
        const wtLine = formatSessionWorktreeLine(session.worktree);
        process.stdout.write(
          `${fmt.green(`Created session ${session.code}`)} [${session.policy.style} · ${formatWorkSessionPolicyCompact(session.policy)}]: ${session.title}\n` +
            (wtLine ? `  worktree: ${fmt.cyan(wtLine)}\n` : ''),
        );
      });
    });

  sessionCmd
    .command('promote <mainSessionId>')
    .description('Promote an existing Main session thread into a WorkSession')
    .option('-t, --title <title>', 'Session title override')
    .option('-g, --goal <text>', 'Goal statement override')
    .option('--no-worktree', 'Disable Git worktree isolation for the promoted session')
    .option('--json', 'Output JSON')
    .action(async (mainSessionId: string, opts, cmd) => {
      const { formatSessionWorktreeLine } = await loadWorktreeService();
      await withApp(async (app) => {
        const wtSource = cmd.getOptionValueSource?.('worktree');
        const useWorktree: boolean | undefined =
          wtSource === 'cli' ? Boolean(opts.worktree) : undefined;
        let session = app.workSessions.promoteMainToWorkSession(mainSessionId, {
          ...(opts.title ? { title: opts.title } : {}),
          ...(opts.goal ? { goal: opts.goal } : {}),
          ...(useWorktree === false ? { policy: { noWorktree: true } } : {}),
        });
        if (useWorktree) {
          const wtRes = await app.worktrees
            .ensureSessionWorktree(session.id, { useWorktree: true })
            .catch(() => undefined);
          if (wtRes?.session) {
            session = wtRes.session;
          }
        }
        if (opts.json) {
          printJson(session);
          return;
        }
        const wtLine = formatSessionWorktreeLine(session.worktree);
        process.stdout.write(
          `${fmt.green(`Promoted Main ${mainSessionId} -> session ${session.code}`)}\n` +
            (wtLine ? `  worktree: ${fmt.cyan(wtLine)}\n` : ''),
        );
      });
    });

  sessionCmd
    .command('show <sessionRef>')
    .description('Show session overview, active plan, tasks, and transition history')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      const { formatSessionWorktreeLine } = await loadWorktreeService();
      const { formatSessionOrcVersionSummary } = await import('../app/orc-version.js');
      const { formatBinding, formatTokenUsageCompact, formatTokenUsageDetailed, formatWorkSessionPolicyCompact, formatWorkSessionUsageBreakdown } = await loadDomainTypes();
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'all',
        });
        const overview = app.sessionTasks.getOverview(resolved.id);
        const allowedNextStatuses = app.workSessions.getAllowedNextStatuses(resolved.id);
        const transitions = app.workSessions.listTransitions(resolved.id, 10);
        if (opts.json) {
          printJson({ ...overview, allowedNextStatuses, transitions });
          return;
        }
        const wtShowLine = formatSessionWorktreeLine(overview.session.worktree);
        const orcVersionLine = formatSessionOrcVersionSummary(overview.session);
        const showTokens = overview.tokenUsage;
        const showBreakdown =
          showTokens.tasks.totalTokens > 0 || showTokens.delegations.totalTokens > 0
            ? formatWorkSessionUsageBreakdown(showTokens)
            : '';
        process.stdout.write(
          `${fmt.bold(`${overview.session.code}: ${overview.session.title}`)}  style=${fmt.cyan(overview.session.policy.style)}  status=${fmt.yellow(overview.session.status)}${overview.session.archivedAt ? `  archived=${overview.session.archivedAt}` : ''}  permission=${overview.session.permissionMode ?? app.getUiPreferences().permissionMode}  policy=${formatWorkSessionPolicyCompact(overview.session.policy)}${overview.session.autoCreated ? '  [auto]' : ''}\n` +
            `allowed-next: ${allowedNextStatuses.join(', ') || '(none)'}\n` +
            `cwd: ${overview.session.cwd}\n` +
            (orcVersionLine ? `Orc Version: ${orcVersionLine}\n` : '') +
            (wtShowLine ? `worktree: ${fmt.cyan(wtShowLine)}\n` : '') +
            (showTokens.total.totalTokens > 0
              ? `Tokens: ${formatTokenUsageDetailed(showTokens.total)}\n`
              : '') +
            (showBreakdown ? `Breakdown: ${showBreakdown}\n` : '') +
            `goal: ${overview.session.goal}\n` +
            (overview.session.routeReason ? `route-reason: ${overview.session.routeReason}\n` : '') +
            (overview.session.verificationSummary
              ? `verification: ${overview.session.verificationSummary}\n`
              : '') +
            '\n',
        );
        if (overview.activePlan) {
          process.stdout.write(
            `${fmt.bold(`Plan v${overview.activePlan.version} (${overview.activePlan.status}):`)}\n${overview.activePlan.markdown}\n\n`,
          );
        }
        if (overview.tasks.length > 0) {
          process.stdout.write(
            `${renderTable(
              ['Key', 'Status', 'Depends', 'Agent + Model', 'Attempts', t('cli.col.tokens'), 'Title'],
              overview.tasks.map((task) => {
                const tok =
                  showTokens.byTaskId[task.id] ??
                  (task.workerSessionId ? app.sessionTasks.getTaskTokenUsage(task.id) : undefined);
                const tokCell = tok && tok.totalTokens > 0 ? formatTokenUsageCompact(tok) : '-';
                return [
                  task.key ?? task.id.slice(0, 8),
                  task.status,
                  task.dependsOn.join(',') || '-',
                  task.binding ? formatBinding(task.binding) : task.roleId ? `role:${task.roleId}` : '-',
                  String(task.attempts),
                  tokCell,
                  task.title.slice(0, 40),
                ];
              }),
            )}\n\n`,
          );
        }
        if (transitions.length > 0) {
          process.stdout.write(
            `${fmt.bold('State & Policy History:')}\n${renderTable(
              ['Time', 'From -> To', 'Actor', 'Reason'],
              transitions.slice(-10).map((tr) => [
                tr.createdAt.slice(0, 19),
                `${tr.fromStatus} -> ${tr.toStatus}`,
                tr.actor,
                (tr.reason ?? '-').slice(0, 56),
              ]),
            )}\n`,
          );
        }
      });
    });

  sessionCmd
    .command('policy <sessionRef>')
    .description('Dynamically adjust a WorkSession style or policy dimensions mid-flight')
    .option('--preset <preset>', 'Launch preset: ship | shape | fix | epic | research | quick')
    .option('--complexity <level>', 'Task complexity: simple | medium | complex')
    .option('--style <style>', 'Style: sage | orchestrator')
    .option('--verify-mode <mode>', 'Verification mode: quick | strict')
    .option('--require-plan', 'Require formal plan approval')
    .option('--no-require-plan', 'Do not require formal plan approval')
    .option('--phase-gate <gate>', 'Workspace write gate: none | plan_approval | readonly_only')
    .option('-r, --reason <text>', 'Reason for adjusting policy')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      const { formatWorkSessionPolicyCompact, parseSessionStyleStrict, parseTaskComplexityStrict, parseWorkSessionPhaseGateStrict, parseWorkSessionPresetStrict, parseWorkSessionVerificationModeStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const patch: WorkSessionPolicyPatch = {
          ...(opts.preset ? { preset: parseWorkSessionPresetStrict(String(opts.preset)) } : {}),
          ...(opts.complexity
            ? { complexity: parseTaskComplexityStrict(String(opts.complexity)) }
            : {}),
          ...(opts.style ? { style: parseSessionStyleStrict(String(opts.style)) } : {}),
          ...(opts.verifyMode
            ? { verificationMode: parseWorkSessionVerificationModeStrict(String(opts.verifyMode)) }
            : {}),
          ...(opts.requirePlan !== undefined
            ? { phaseGate: opts.requirePlan ? 'plan_approval' : 'none' }
            : {}),
          ...(opts.phaseGate
            ? { phaseGate: parseWorkSessionPhaseGateStrict(String(opts.phaseGate)) }
            : {}),
        };
        if (Object.keys(patch).length > 0) {
          const existing = app.workSessions.resolveWorkSessionOrThrow(sessionRef);
          const changes: ConfigChangeItem[] = [];
          if (patch.preset !== undefined) {
            changes.push({
              field: 'preset',
              before: existing.policy.preset ?? '(none)',
              after: patch.preset ?? '(none)',
            });
          }
          if (patch.complexity !== undefined) {
            changes.push({
              field: 'complexity',
              before: existing.policy.complexity,
              after: patch.complexity ?? '(none)',
            });
          }
          if (patch.style !== undefined) {
            changes.push({ field: 'style', before: existing.policy.style, after: patch.style });
          }
          if (patch.verificationMode !== undefined) {
            changes.push({
              field: 'verificationMode',
              before: existing.policy.verificationMode,
              after: patch.verificationMode,
            });
          }
          if (patch.phaseGate !== undefined) {
            changes.push({ field: 'phaseGate', before: existing.policy.phaseGate, after: patch.phaseGate });
          }
          if (
            !(await confirmConfig(
              { action: 'session policy', target: existing.code, changes },
              opts,
            ))
          ) {
            return;
          }
        }
        const updated = app.workSessions.updateWorkSessionPolicy(sessionRef, patch, {
          ...(opts.reason ? { reason: String(opts.reason) } : {}),
          actor: 'user',
        });
        const allowedNextStatuses = app.workSessions.getAllowedNextStatuses(updated.id);
        if (opts.json) {
          printJson({ session: updated, allowedNextStatuses });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Updated policy for ${updated.code}`)}: style=${updated.policy.style} policy=${formatWorkSessionPolicyCompact(updated.policy)} (next: ${allowedNextStatuses.join(', ')})\n`,
        );
      });
    });

  sessionCmd
    .command('transition <sessionRef> <toStatus>')
    .alias('status')
    .description('Transition a work session through the 7-state machine')
    .option('-r, --reason <text>', 'Reason for transition')
    .option('--verification <summary>', 'Verification summary when completing')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, toStatusRaw: string, opts) => {
      const { parseWorkSessionStatusStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const toStatus = parseWorkSessionStatusStrict(toStatusRaw);
        const res = app.workSessions.transitionWorkSession(sessionRef, toStatus, {
          ...(opts.reason ? { reason: String(opts.reason) } : {}),
          ...(opts.verification ? { verificationSummary: String(opts.verification) } : {}),
          actor: 'user',
        });
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(`${fmt.green(`Session ${res.session.code} -> ${res.session.status}`)}\n`);
      });
    });

  sessionCmd
    .command('complete <sessionRef>')
    .description('Complete a work session (auto-fills verification summary from latest handoff if omitted)')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--verification <summary>', 'Verification evidence / test summary')
    .option('-r, --reason <text>', 'Completion reason')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const completed = app.handoffs.completeSessionFromMain(resolved.id, {
          ...(opts.verification ? { verificationSummary: String(opts.verification) } : {}),
          ...(opts.reason ? { reason: String(opts.reason) } : {}),
          actor: 'user',
        });
        if (opts.json) {
          printJson(completed);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Completed session ${completed.code}`)}${completed.verificationSummary ? `: ${completed.verificationSummary}` : ''}\n`,
        );
      });
    });

  sessionCmd
    .command('inbox')
    .description('List pending (or recent) human-readable WorkSession handoff reports')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--all', 'Include already digested/dismissed handoffs')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const handoffs = opts.all
          ? app.handoffs.listRecent(opts.domain, 50)
          : app.handoffs.listPending(opts.domain, 50);
        if (opts.json) {
          printJson({ handoffs, count: handoffs.length });
          return;
        }
        if (handoffs.length === 0) {
          process.stdout.write(`${fmt.dim('(No session handoffs in inbox)')}\n`);
          return;
        }
        for (const h of handoffs) {
          process.stdout.write(
            `${fmt.bold(`${h.sessionCode}`)} [${h.currentSessionStatus} · ${h.deliveryState} · ${h.summarySource}] ${h.sessionTitle}\n${h.summaryMarkdown}\n\n`,
          );
        }
      });
    });

  sessionCmd
    .command('ack [sessionRef]')
    .description('Acknowledge pending session handoff report(s) as read/dismissed (code, query, or all)')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string | undefined, opts) => {
      await withApp(async (app) => {
        const refs = sessionRef && sessionRef.toLowerCase() !== 'all' ? [sessionRef] : undefined;
        const targets = app.handoffs.resolveHandoffsForAction(opts.domain, refs);
        const count = app.handoffs.markDismissed(
          targets.map((h) => h.id),
          opts.domain,
        );
        if (opts.json) {
          printJson({ updatedCount: count, sessionCodes: targets.map((h) => h.sessionCode) });
          return;
        }
        if (count === 0) {
          process.stdout.write(`${fmt.dim('(No pending session handoffs to acknowledge)')}\n`);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Acknowledged ${count} session handoff(s):`)} ${targets.map((h) => h.sessionCode).join(', ')}\n`,
        );
      });
    });

  sessionCmd
    .command('reply <sessionRef> <prompt>')
    .description('Send a follow-up turn to an existing work session and await its updated result')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--permission <mode>', 'Permission mode: readonly | ask | auto')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, prompt: string, opts) => {
      const { parsePermissionModeStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const finished = await withCliIpcServer(
          app,
          {
            ...(opts.domain ? { domainSlug: opts.domain } : {}),
            workSessionId: resolved.id,
            sessionCode: resolved.code,
            ...(permissionMode ? { permissionMode } : {}),
          },
          async () => {
            const handle = app.workSessionRunner.dispatchTurn({
              sessionRef: resolved.id,
              input: prompt,
              displayInput: prompt,
              ...(permissionMode ? { permissionMode } : {}),
            });
            return handle.promise;
          },
        );
        const latestHandoff = app.handoffs.getLatestForSession(finished.session.id);
        if (opts.json) {
          printJson({ session: finished.session, handoff: latestHandoff ?? null });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Replied to ${finished.session.code}`)} -> ${finished.session.status}\n${latestHandoff ? `${latestHandoff.summaryMarkdown}\n` : ''}`,
        );
      });
    });

  sessionCmd
    .command('archive <sessionRef>')
    .description('Archive a work session (stops running work, preserves history, moves out of active list)')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('-r, --reason <text>', 'Archive reason')
    .option('-y, --yes', 'Confirm archiving without interactive prompt')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      const { formatWorkSessionRunningSummary, inspectWorkSessionRunningState } = await loadArchiveGuard();
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        if (!resolved.archivedAt && !isYesConfirmed(opts)) {
          const running = inspectWorkSessionRunningState(app, resolved, {
            includePersistedLease: true,
          });
          const summary = running.isRunning ? formatWorkSessionRunningSummary(running) : '';
          const detail = summary ? ` (${summary})` : '';
          if (process.stdin.isTTY && process.stdout.isTTY && !opts.json) {
            const readline = await import('node:readline/promises');
            const rl = readline.createInterface({
              input: process.stdin,
              output: process.stdout,
              terminal: true,
            });
            try {
              if (running.isRunning) {
                process.stdout.write(
                  `${fmt.red(fmt.bold(t('cli.archive.runningWarning', { code: resolved.code, title: resolved.title, detail })))}\n`,
                );
              }
              const prompt = running.isRunning
                ? fmt.red(t('cli.archive.confirmRunningPrompt', { code: resolved.code }))
                : fmt.yellow(
                    t('cli.archive.confirmPrompt', {
                      code: resolved.code,
                      title: resolved.title,
                    }),
                  );
              const answer = (await rl.question(prompt)).trim().toLowerCase();
              if (answer !== 'y' && answer !== 'yes') {
                process.stdout.write(`${fmt.dim(t('cli.archive.cancelled'))}\n`);
                return;
              }
            } finally {
              rl.close();
            }
          } else if (running.isRunning) {
            throw new Error(
              t('cli.archive.runningRequiresYes', { code: resolved.code, detail }),
            );
          }
        }
        const archived = app.workSessionRunner.archiveSession(
          resolved.id,
          opts.reason ? { reason: String(opts.reason) } : undefined,
        );
        if (opts.json) {
          printJson(archived);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Archived session ${archived.code}`)}: ${archived.title}\n`,
        );
      });
    });

  sessionCmd
    .command('unarchive <sessionRef>')
    .description('Restore an archived work session back to active list')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'only',
        });
        const session = app.workSessionRunner.unarchiveSession(resolved.id);
        if (opts.json) {
          printJson(session);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Unarchived session ${session.code}`)}: ${session.title}\n`,
        );
      });
    });

  sessionCmd
    .command('rm <sessionRef>')
    .aliases(['delete', 'del'])
    .description('Permanently delete an archived work session by exact code (requires archiving first and --yes in non-TTY)')
    .option('-y, --yes', 'Confirm permanent deletion without interactive prompt')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      await withApp(async (app) => {
        const cleaned = sessionRef.trim();
        const exact = app.store.getWorkSessionByRef(cleaned);
        if (!exact) {
          throw new Error(
            `Exact session code '${sessionRef}' not found. Permanent deletion requires an exact code (e.g. S-1 or P-1), not a fuzzy title query.`,
          );
        }
        if (!exact.archivedAt) {
          throw new Error(
            `Cannot permanently delete active session '${exact.code}'. Archive it first via 'orc session archive ${exact.code}'.`,
          );
        }
        if (!isYesConfirmed(opts)) {
          if (!process.stdin.isTTY || !process.stdout.isTTY || opts.json) {
            throw new Error(
              `Permanent deletion of archived session '${exact.code}' requires '--yes' in non-interactive or JSON mode.`,
            );
          }
          const readline = await import('node:readline/promises');
          const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
            terminal: true,
          });
          try {
            const answer = (
              await rl.question(
                fmt.yellow(`Permanently delete archived session ${exact.code} (${exact.title})? [y/N]: `),
              )
            )
              .trim()
              .toLowerCase();
            if (answer !== 'y' && answer !== 'yes') {
              process.stdout.write(`${fmt.dim('Deletion cancelled.')}\n`);
              return;
            }
          } finally {
            rl.close();
          }
        }
        const res = app.workSessionRunner.abortSession(exact.id);
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Deleted session ${res.session.code}`)}: ${res.session.title}\n`,
        );
      });
    });

  sessionCmd
    .command('cancel <sessionRef>')
    .description('Mark a work session cancelled while keeping its history')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('-r, --reason <text>', 'Cancellation reason')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const cancelled = app.workSessionRunner.cancelSession(
          resolved.id,
          opts.reason ? String(opts.reason) : undefined,
        );
        if (opts.json) {
          printJson(cancelled);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Cancelled session ${cancelled.code}`)}: ${cancelled.title}\n`,
        );
      });
    });

  sessionCmd
    .command('rename <sessionRef> <title>')
    .description('Rename a work session title')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, title: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const updated = app.workSessions.renameWorkSession(resolved.id, title);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Renamed session ${updated.code}`)} -> ${updated.title}\n`,
        );
      });
    });

  sessionCmd
    .command('prune')
    .alias('clean')
    .description('Delete archived done and cancelled work sessions in the current (or specified) domain')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--all', 'Also delete archived failed sessions')
    .option('--failed', 'Alias of --all: also delete archived failed sessions')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const deleted = app.workSessionRunner.pruneClosedSessions({
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          includeFailed: Boolean(opts.all || opts.failed),
        });
        if (opts.json) {
          printJson({ deleted, count: deleted.length });
          return;
        }
        if (deleted.length === 0) {
          process.stdout.write(`${fmt.dim('(No closed work sessions to prune)')}\n`);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Pruned ${deleted.length} session(s):`)} ${deleted.map((s) => s.code).join(', ')}\n`,
        );
      });
    });

  sessionCmd
    .command('plan <sessionRef>')
    .description('Generate a structured 4-section implementation plan for a work session')
    .option('-a, --agent <spec>', 'Agent binding override')
    .option('-m, --model <model>', 'Model override')
    .option('--permission <mode>', 'Permission mode: readonly | ask | auto', 'readonly')
    .option('--thinking', 'Show thinking stream')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      const { parseBindingSpec } = await loadDomainTypes();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const permissionMode = opts.permission as PermissionMode;
        const overrideBinding = opts.agent
          ? parseBindingSpec(opts.agent, {
              ...(opts.model ? { model: opts.model } : {}),
              permissionMode,
            })
          : undefined;
        const renderer = opts.json
          ? undefined
          : createStreamRenderer({ ...(opts.thinking ? { showThinking: true } : {}) });
        const res = await app.workSessions.generatePlan(sessionRef, {
          ...(overrideBinding ? { overrideBinding } : {}),
          permissionMode,
          ...(renderer ? { onEvent: renderer.onEvent } : {}),
        });
        renderer?.flush();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `\n${fmt.green(`Plan v${res.plan.version} generated for ${res.session.code}`)} (status: ${res.session.status})\n`,
        );
      });
    });

  sessionCmd
    .command('revise <sessionRef> <feedback>')
    .description('Revise the active plan into a new version')
    .option('-a, --agent <spec>', 'Agent binding override')
    .option('-m, --model <model>', 'Model override')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, feedback: string, opts) => {
      const { parseBindingSpec } = await loadDomainTypes();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const overrideBinding = opts.agent
          ? parseBindingSpec(opts.agent, { ...(opts.model ? { model: opts.model } : {}) })
          : undefined;
        const renderer = opts.json ? undefined : createStreamRenderer();
        const res = await app.workSessions.revisePlan(sessionRef, feedback, {
          ...(overrideBinding ? { overrideBinding } : {}),
          ...(renderer ? { onEvent: renderer.onEvent } : {}),
        });
        renderer?.flush();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `\n${fmt.green(`Plan v${res.plan.version} revised for ${res.session.code}`)}\n`,
        );
      });
    });

  sessionCmd
    .command('approve <sessionRef>')
    .description('Approve the active (or specific) plan version')
    .option('--version <n>', 'Specific plan version number')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      await withApp(async (app) => {
        const ver = opts.version ? Number.parseInt(String(opts.version), 10) : undefined;
        const res = app.workSessions.approvePlan(sessionRef, ver);
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Approved Plan v${res.plan.version} for ${res.session.code}`)}\n`,
        );
      });
    });

  sessionCmd
    .command('split <sessionRef>')
    .description('Decompose the session plan into a validated DAG of executable tasks')
    .option('-a, --agent <spec>', 'Agent binding override')
    .option('-m, --model <model>', 'Model override')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      const { formatBinding, parseBindingSpec } = await loadDomainTypes();
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const overrideBinding = opts.agent
          ? parseBindingSpec(opts.agent, { ...(opts.model ? { model: opts.model } : {}) })
          : undefined;
        const wsForSplit = app.store.getWorkSessionByRef(sessionRef);
        const res = await withCliIpcServer(
          app,
          {
            ...(wsForSplit
              ? { workSessionId: wsForSplit.id, sessionCode: wsForSplit.code }
              : {}),
          },
          () =>
            app.sessionTasks.splitSessionWithAgent(sessionRef, {
              ...(overrideBinding ? { overrideBinding } : {}),
            }),
        );
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Key', 'Depends', 'Agent + Model', 'Title'],
            res.tasks.map((task) => [
              task.key ?? task.id.slice(0, 8),
              task.dependsOn.join(',') || '-',
              task.binding ? formatBinding(task.binding) : task.roleId ? `role:${task.roleId}` : '-',
              task.title,
            ]),
          )}\n`,
        );
      });
    });

  sessionCmd
    .command('run <sessionRef>')
    .description('Execute executable task DAG inside a work session')
    .option('-c, --concurrency <n>', 'Max parallel tasks', '1')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--continue-on-error', 'Continue independent branches if a task fails')
    .option('--wait-gate', 'Stop in waiting status instead of auto-completing')
    .option('--thinking', 'Render thinking stream')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      const { parsePermissionModeStrict } = await loadDomainTypes();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const concurrency = Math.max(1, Number.parseInt(String(opts.concurrency), 10) || 1);
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const renderer = opts.json
          ? undefined
          : createStreamRenderer({ ...(opts.thinking ? { showThinking: true } : {}) });

        const wsForPerm = app.store.getWorkSessionByRef(sessionRef);
        const effectivePermissionMode: PermissionMode =
          permissionMode ?? wsForPerm?.permissionMode ?? app.getUiPreferences().permissionMode;
        const res = await withCliPermissionPrompt(
          effectivePermissionMode,
          Boolean(opts.json),
          (onAskPermission) =>
            withCliIpcServer(
              app,
              {
                ...(wsForPerm
                  ? { workSessionId: wsForPerm.id, sessionCode: wsForPerm.code }
                  : {}),
                permissionMode: effectivePermissionMode,
                ...(onAskPermission ? { onAskPermission } : {}),
              },
              () =>
                app.sessionTasks.runSessionTasks(sessionRef, {
                  concurrency,
                  ...(permissionMode ? { permissionMode } : {}),
                  ...(onAskPermission ? { onAskPermission } : {}),
                  continueOnError: Boolean(opts.continueOnError),
                  enterWaiting: Boolean(opts.waitGate),
                  ...(renderer ? { onDirectEvent: (_ws, ev) => renderer.onEvent(ev) } : {}),
                  onTaskStart: (task, agentRef, model) => {
                    if (!opts.json) {
                      process.stdout.write(
                        `\n${fmt.bold(`==> [${task.key ?? task.id.slice(0, 8)}] ${task.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                      );
                    }
                  },
                  ...(renderer ? { onTaskEvent: (_task, ev) => renderer.onEvent(ev) } : {}),
                  onTaskFinish: (task, warnings) => {
                    if (!opts.json) {
                      renderer?.flush();
                      for (const w of warnings)
                        process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                      process.stdout.write(
                        `${fmt.green(`✓ [${task.key ?? task.id.slice(0, 8)}] completed`)}\n`,
                      );
                    }
                  },
                  onTaskError: (task, err) => {
                    if (!opts.json) {
                      renderer?.flush();
                      process.stdout.write(
                        `${fmt.red(`✗ [${task.key ?? task.id.slice(0, 8)}] failed: ${err}`)}\n`,
                      );
                    }
                  },
                }),
            ),
        );
        renderer?.flush();

        if (res.failedKeys.length > 0 || res.session.status === 'failed') {
          process.exitCode = 1;
        }
        if (opts.json) {
          printJson(res);
          return;
        }
        if (!renderer?.hasWrittenText() && res.directReply) {
          process.stdout.write(`${res.directReply.trimEnd()}\n`);
        }
        process.stdout.write(`\n${fmt.bold(`Session ${res.session.code} -> ${res.session.status}`)}\n`);
      });
    });

  sessionCmd
    .command('pause <sessionRef>')
    .description('Pause a work session and persist a breakpoint checkpoint')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('-r, --reason <text>', 'Reason for pausing')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const res = app.workSessionRunner.pauseOrCancelSession(
          resolved.id,
          'pause',
          opts.reason ? String(opts.reason) : undefined,
        );
        const checkpoint = app.checkpoints.getLatest(res.session.id);
        if (opts.json) {
          printJson({ ...res, checkpoint: checkpoint ?? null });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Paused session ${res.session.code}`)}${checkpoint ? ` (checkpoint v${checkpoint.version} saved)` : ''}\n`,
        );
      });
    });

  sessionCmd
    .command('resume <sessionRef>')
    .description('Resume an active, paused, or archived work session')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--prompt <text>', 'Optional follow-up instruction when resuming')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      const { parsePermissionModeStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'all',
        });
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const effectivePermissionMode: PermissionMode =
          permissionMode ?? resolved.permissionMode ?? app.getUiPreferences().permissionMode;
        const { resumed, finished } = await withCliPermissionPrompt(
          effectivePermissionMode,
          Boolean(opts.json),
          (onAskPermission) =>
            withCliIpcServer(
              app,
              {
                ...(opts.domain ? { domainSlug: opts.domain } : {}),
                workSessionId: resolved.id,
                sessionCode: resolved.code,
                permissionMode: effectivePermissionMode,
                ...(onAskPermission ? { onAskPermission } : {}),
              },
              async () => {
                const dispatched = app.workSessionRunner.dispatchResume({
                  sessionRef: resolved.id,
                  ...(opts.prompt ? { userNote: String(opts.prompt) } : {}),
                  ...(permissionMode ? { permissionMode } : {}),
                  ...(onAskPermission ? { onAskPermission: () => onAskPermission } : {}),
                });
                const done = await dispatched.handle.promise;
                return { resumed: dispatched, finished: done };
              },
            ),
        );
        const finalTasks = app.sessionTasks.listTasks(finished.session.id);
        if (finished.session.status === 'failed') process.exitCode = 1;
        if (opts.json) {
          printJson({
            snapshot: resumed.snapshot,
            session: finished.session,
            tasks: finalTasks,
          });
          return;
        }
        if (finished.summary) {
          process.stdout.write(`${finished.summary.trimEnd()}\n`);
        }
        process.stdout.write(
          `\n${fmt.bold(`Resumed ${finished.session.code} -> ${finished.session.status}`)}\n`,
        );
      });
    });

  sessionCmd
    .command('logs <sessionRef> [taskKey]')
    .description('Inspect run history for a work session or specific task')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, taskKey: string | undefined, opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const logs = app.sessionTasks.getLogs(sessionRef, taskKey);
        if (opts.json) {
          printJson(logs);
          return;
        }
        process.stdout.write(
          logs.runs.length > 0
            ? `${renderTable(
                ['Run', 'Status', 'Agent', 'Model', 'Started', 'Error'],
                logs.runs.map((r) => [
                  r.id,
                  r.status,
                  r.agentRef,
                  r.model ?? '-',
                  r.startedAt.slice(0, 19),
                  r.error?.slice(0, 36) ?? '',
                ]),
              )}\n`
            : `${fmt.dim('(No runs recorded)')}\n`,
        );
      });
    });

  // ---- task (Layer 3: Unified SessionTask checklist + DAG workers) ----
  const taskCmd = program.command('task').description(t('cli.cmd.task'));

  taskCmd
    .command('list <sessionRef>')
    .description('List tasks inside a work session')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      const { EMPTY_TOKEN_USAGE_STATS, formatBinding, formatTokenUsageCompact } = await loadDomainTypes();
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const ws = app.workSessions.getWorkSession(sessionRef);
        const tasks = app.sessionTasks.listTasks(ws.id);
        const sessionTokenUsage = app.workSessions.getWorkSessionTokenUsage(ws.id);
        const resolveTaskUsage = (task: (typeof tasks)[number]) =>
          sessionTokenUsage.byTaskId[task.id] ??
          (task.workerSessionId
            ? app.sessionTasks.getTaskTokenUsage(task.id)
            : EMPTY_TOKEN_USAGE_STATS);
        if (opts.json) {
          printJson({
            sessionTokenUsage,
            tasks: tasks.map((task) => {
              const tokenUsage = resolveTaskUsage(task);
              return tokenUsage.totalTokens > 0 ? { ...task, tokenUsage } : task;
            }),
          });
          return;
        }
        process.stdout.write(
          tasks.length > 0
            ? `${renderTable(
                ['Key', 'Status', 'Depends', 'Agent + Model', 'Attempts', t('cli.col.tokens'), 'Title'],
                tasks.map((task) => {
                  const tok = resolveTaskUsage(task);
                  const tokCell = tok.totalTokens > 0 ? formatTokenUsageCompact(tok) : '-';
                  return [
                    task.key ?? task.id.slice(0, 8),
                    task.status,
                    task.dependsOn.join(',') || '-',
                    task.binding
                      ? formatBinding(task.binding)
                      : task.roleId
                        ? `role:${task.roleId}`
                        : '-',
                    String(task.attempts),
                    tokCell,
                    task.title,
                  ];
                }),
              )}\n`
            : `${fmt.dim('(No tasks in this work session)')}\n`,
        );
      });
    });

  taskCmd
    .command('add <sessionRef> <title>')
    .description('Add an executable subtask (or --checklist item) to a work session')
    .option('-k, --key <key>', 'Optional stable task key (default auto T1/T2...)')
    .option('-o, --objective <text>', 'Detailed execution objective (defaults to title)')
    .option('--acceptance <text>', 'Acceptance criteria', '')
    .option('--depends <keys>', 'Comma-separated upstream task keys')
    .option('--parent <key>', 'Parent task key or id for nested subtasks')
    .option('-r, --role <role>', 'Bind specialist role (fixer/explorer/reviewer/...)')
    .option('-a, --agent <spec>', 'Worker agent binding or preset (<native|pi|acp>:<id>[@model]|<preset>)')
    .option('-m, --model <model>', 'Model override')
    .option('-p, --permission <mode>', 'Permission mode: readonly | ask | auto')
    .option('--checklist', 'Create lightweight non-executable checklist item instead')
    .option('--run', 'Immediately run the newly created subtask')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, title: string, opts) => {
      const { parsePermissionModeStrict } = await loadDomainTypes();
      const { isSpecialistRoleId } = await loadRoles();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const ws = app.workSessions.getWorkSession(sessionRef);
        if (opts.checklist && opts.run) {
          throw new Error('Cannot combine --checklist with --run.');
        }
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        let roleId: SpecialistRoleId | undefined;
        if (opts.role) {
          const rawRole = String(opts.role).trim().replace(/^@/u, '').replace(/^role:/iu, '').toLowerCase();
          if (!isSpecialistRoleId(rawRole)) {
            throw new Error(`Unknown specialist role '${rawRole}'.`);
          }
          roleId = rawRole;
        }
        const wsDomain = app.store.getDomainById(ws.domainId) ?? app.domains.getActive();
        const binding = opts.agent
          ? app.agents.resolveBindingOrPresetSpec(String(opts.agent), {
              ...(opts.model ? { model: String(opts.model) } : {}),
              ...(permissionMode ? { permissionMode } : {}),
              domain: wsDomain,
            }).binding
          : undefined;
        const dependsOn = opts.depends
          ? String(opts.depends)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
        const created = opts.checklist
          ? app.sessionTasks.upsertTask('work_session', ws.id, { title })
          : app.sessionTasks.addExecutableTask(ws.id, {
              ...(opts.key ? { key: String(opts.key) } : {}),
              ...(opts.parent ? { parentId: String(opts.parent) } : {}),
              title,
              objective: opts.objective ? String(opts.objective) : title,
              acceptance: opts.acceptance ? String(opts.acceptance) : '',
              dependsOn,
              ...(roleId ? { roleId } : {}),
              ...(binding ? { binding } : {}),
              origin: 'dynamic',
            });
        if (!opts.run) {
          if (opts.json) {
            printJson(created);
            return;
          }
          process.stdout.write(
            `${fmt.green(`Added subtask ${created.key ?? created.id.slice(0, 8)}`)}: ${created.title}\n`,
          );
          return;
        }
        const renderer = opts.json ? undefined : createStreamRenderer();
        const runRes = await withCliIpcServer(
          app,
          {
            workSessionId: ws.id,
            sessionCode: ws.code,
            taskKey: created.key ?? created.id,
            ...(permissionMode ? { permissionMode } : {}),
          },
          () =>
            app.sessionTasks.runTask(ws.id, created.id, {
              ...(permissionMode ? { permissionMode } : {}),
              ...(renderer
                ? {
                    callbacks: {
                      onTaskEvent: (_t, ev) => renderer.onEvent(ev),
                    },
                  }
                : {}),
            }),
        );
        renderer?.flush();
        if (opts.json) {
          printJson(runRes);
          return;
        }
        process.stdout.write(
          `${fmt.green(`✓ [${runRes.task.key ?? runRes.task.id.slice(0, 8)}] completed`)}\n`,
        );
      });
    });

  taskCmd
    .command('insert <sessionRef> <title>')
    .description('Dynamically insert a task into a work session DAG with automatic dependency rewiring')
    .option('-k, --key <key>', 'Optional explicit task key')
    .option('-o, --objective <text>', 'Detailed execution objective')
    .option('--after <keys>', 'Comma-separated upstream task keys')
    .option('--before <keys>', 'Comma-separated downstream task keys to rewire')
    .option('--step <stepId>', 'Preset workflow step id')
    .option('--priority <n>', 'Execution priority within a wave', '0')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, title: string, opts) => {
      await withApp(async (app) => {
        const afterTaskKeys = opts.after
          ? String(opts.after).split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const beforeTaskKeys = opts.before
          ? String(opts.before).split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const priority = Number.parseInt(String(opts.priority ?? '0'), 10);
        const res = app.sessionTasks.insertDynamicTask(sessionRef, {
          ...(opts.key ? { key: String(opts.key) } : {}),
          title,
          ...(opts.objective ? { objective: String(opts.objective) } : {}),
          ...(afterTaskKeys ? { afterTaskKeys } : {}),
          ...(beforeTaskKeys ? { beforeTaskKeys } : {}),
          ...(opts.step ? { stepId: String(opts.step) } : {}),
          ...(Number.isFinite(priority) ? { priority } : {}),
        });
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Inserted dynamic task ${res.task.key}`)}: ${res.task.title}${res.rewiredTasks.length > 0 ? ` (rewired: ${res.rewiredTasks.map((t) => t.key).join(', ')})` : ''}\n`,
        );
      });
    });

  taskCmd
    .command('skip <sessionRef> <taskRef>')
    .description('Dynamically skip an unneeded task in a work session DAG')
    .option('-r, --reason <text>', 'Reason for skipping')
    .option('--cascade', 'Also skip transitive downstream dependent tasks')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, taskRef: string, opts) => {
      await withApp(async (app) => {
        const res = app.sessionTasks.skipTask(
          sessionRef,
          taskRef,
          opts.reason ? String(opts.reason) : undefined,
          { cascade: Boolean(opts.cascade) },
        );
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Skipped task ${res.task.key ?? res.task.id}`)}${res.cascadedKeys.length > 0 ? ` (cascaded: ${res.cascadedKeys.join(', ')})` : ''}\n`,
        );
      });
    });

  taskCmd
    .command('assign <sessionRef> <taskKey> <agentSpec>')
    .description('Bind a preset, agent + model, or specialist role (`role:<id>`) to a task (or "inherit" to reset)')
    .option('-m, --model <model>', 'Model id override')
    .option('-p, --permission <mode>', 'Permission mode: readonly | ask | auto')
    .option('--effort <level>', 'Reasoning effort: off | minimal | low | medium | high | xhigh | max')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, taskKey: string, agentSpec: string, opts) => {
      const { parseRoleAssignReference } = await loadRoles();
      const { formatBinding, parseReasoningEffortStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const ws = app.workSessions.getWorkSession(sessionRef);
        const wsDomain = app.store.getDomainById(ws.domainId) ?? app.domains.getActive();
        const parsedRole = parseRoleAssignReference(agentSpec);
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const updated = parsedRole
          ? app.sessionTasks.assignTaskRole(sessionRef, taskKey, parsedRole)
          : app.sessionTasks.assignTaskWorker(
              sessionRef,
              taskKey,
              agentSpec.toLowerCase() === 'inherit'
                ? null
                : app.agents.resolveBindingOrPresetSpec(agentSpec, {
                    ...(opts.model ? { model: opts.model } : {}),
                    ...(opts.permission ? { permissionMode: opts.permission as PermissionMode } : {}),
                    ...(effort ? { reasoningEffort: effort } : {}),
                    domain: wsDomain,
                  }).binding,
              ...(agentSpec.toLowerCase() === 'inherit' ? [{ roleId: null }] : []),
            );
        if (opts.json) {
          printJson(updated);
          return;
        }
        const label = updated.roleId ? `role:${updated.roleId}` : formatBinding(updated.binding);
        process.stdout.write(
          `${fmt.green(`Assigned ${updated.key ?? updated.id.slice(0, 8)}`)} -> ${label}\n`,
        );
      });
    });

  taskCmd
    .command('run <sessionRef> <taskKey>')
    .description('Run a single task worker directly')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, taskKey: string, opts) => {
      const { parsePermissionModeStrict } = await loadDomainTypes();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const renderer = opts.json ? undefined : createStreamRenderer();
        const wsForTaskRun = app.store.getWorkSessionByRef(sessionRef);
        const res = await withCliIpcServer(
          app,
          {
            ...(wsForTaskRun
              ? { workSessionId: wsForTaskRun.id, sessionCode: wsForTaskRun.code }
              : {}),
            taskKey,
            ...(permissionMode ? { permissionMode } : {}),
          },
          () =>
            app.sessionTasks.runTask(sessionRef, taskKey, {
              ...(permissionMode ? { permissionMode } : {}),
              ...(renderer
                ? {
                    callbacks: {
                      onTaskEvent: (_t, ev) => renderer.onEvent(ev),
                    },
                  }
                : {}),
            }),
        );
        renderer?.flush();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`✓ [${res.task.key ?? res.task.id.slice(0, 8)}] completed`)}\n`,
        );
      });
    });

  taskCmd
    .command('retry <sessionRef> <taskKey>')
    .description('Retry a task worker, optionally switching to another agent + model')
    .option('-a, --agent <spec>', 'New agent binding (<native|pi|acp>:<id>[@model])')
    .option('-m, --model <model>', 'New model override')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, taskKey: string, opts) => {
      const { parseBindingSpec, parsePermissionModeStrict } = await loadDomainTypes();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const newBinding = opts.agent
          ? parseBindingSpec(opts.agent, {
              ...(opts.model ? { model: opts.model } : {}),
              ...(permissionMode ? { permissionMode } : {}),
            })
          : undefined;
        const renderer = opts.json ? undefined : createStreamRenderer();
        const wsForTaskRetry = app.store.getWorkSessionByRef(sessionRef);
        const res = await withCliIpcServer(
          app,
          {
            ...(wsForTaskRetry
              ? { workSessionId: wsForTaskRetry.id, sessionCode: wsForTaskRetry.code }
              : {}),
            taskKey,
            ...(permissionMode ? { permissionMode } : {}),
          },
          () =>
            app.sessionTasks.retryTask(sessionRef, taskKey, {
              ...(newBinding ? { newBinding } : {}),
              ...(permissionMode ? { permissionMode } : {}),
              ...(renderer
                ? {
                    callbacks: {
                      onTaskEvent: (_t, ev) => renderer.onEvent(ev),
                    },
                  }
                : {}),
            }),
        );
        renderer?.flush();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`✓ [${res.task.key ?? res.task.id.slice(0, 8)}] retry completed`)}\n`,
        );
      });
    });

  taskCmd
    .command('attach <sessionRef> <taskKey> [message]')
    .description('Attach interactively to a task worker session, or send a one-shot follow-up')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--output-mode <mode>', 'Reply output mode: standard | minimal')
    .option('--plain', 'Use plain readline REPL instead of interactive TUI')
    .option('--json', 'Output JSON (one-shot mode)')
    .action(async (sessionRef: string, taskKey: string, message: string | undefined, opts) => {
      const { parsePermissionModeStrict } = await loadDomainTypes();
      const { requireOutputMode } = await loadOutputMode();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const outputMode = opts.outputMode ? requireOutputMode(String(opts.outputMode)) : undefined;
        if (!message) {
          await startInteractiveConsole(app, {
            workSessionRef: sessionRef,
            taskKey,
            permissionMode: permissionMode ?? app.workSessions.resolvePermissionMode(sessionRef),
            ...(outputMode ? { outputMode } : {}),
            ...(opts.plain ? { plain: true } : {}),
          });
          return;
        }
        const renderer = opts.json ? undefined : createStreamRenderer();
        const wsForTaskChat = app.store.getWorkSessionByRef(sessionRef);
        const res = await withCliIpcServer(
          app,
          {
            ...(wsForTaskChat
              ? { workSessionId: wsForTaskChat.id, sessionCode: wsForTaskChat.code }
              : {}),
            taskKey,
            ...(permissionMode ? { permissionMode } : {}),
            ...(outputMode ? { outputMode } : {}),
          },
          () =>
            app.sessionTasks.chatWithTaskWorker(sessionRef, taskKey, message, {
              ...(permissionMode ? { permissionMode } : {}),
              ...(renderer ? { onEvent: renderer.onEvent } : {}),
            }),
        );
        renderer?.flush();
        if (opts.json) {
          printJson(res);
          return;
        }
      });
    });

  taskCmd
    .command('done <sessionRef> <taskKey>')
    .alias('complete')
    .description('Manually mark a task completed')
    .option('-s, --summary <text>', 'Completion summary for downstream handoff')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, taskKey: string, opts) => {
      await withApp(async (app) => {
        const completed = app.sessionTasks.completeTask(
          sessionRef,
          taskKey,
          opts.summary ? String(opts.summary) : undefined,
        );
        if (opts.json) {
          printJson(completed);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Marked ${completed.key ?? completed.id.slice(0, 8)} completed`)}\n`,
        );
      });
    });

  taskCmd
    .command('rm <sessionRef> <taskKey>')
    .description('Remove a task from a work session')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, taskKey: string, opts) => {
      await withApp(async (app) => {
        const ws = app.workSessions.getWorkSession(sessionRef);
        const removed = app.sessionTasks.removeTask('work_session', ws.id, taskKey);
        if (opts.json) {
          printJson({ removed, sessionCode: ws.code, taskKey });
          return;
        }
        process.stdout.write(
          `${removed ? fmt.green(`Removed task '${taskKey}' from ${ws.code}`) : fmt.yellow(`Task '${taskKey}' not found in ${ws.code}`)}\n`,
        );
      });
    });

  // ---- role (10-Role Unified Base, Scenario Mappings & Council) ----
  const roleCmd = program
    .command('role')
    .description(t('cli.cmd.role'));

  roleCmd
    .command('list')
    .description('List all 10 built-in roles and their harness+model bindings')
    .option('-d, --domain <slug>', 'Domain context for inherited binding preview')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      const { formatBinding } = await loadDomainTypes();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const roles = app.roles.listRoles(domain);
        if (opts.json) {
          printJson({ domain: domain.slug, roles });
          return;
        }
        process.stdout.write(
          `${renderTable(
            [
              t('cli.col.role'),
              t('cli.col.name'),
              t('cli.col.policy'),
              t('cli.col.bindingSeats'),
              t('cli.col.summary'),
            ],
            roles.map((r) => [
              `@${r.id}`,
              `${r.spec.name} (${r.spec.titleZh})`,
              r.permissionPolicy,
              r.configuredFallbacks.length > 0
                ? `${r.effectiveLabel} -> ${r.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')}`
                : r.effectiveLabel,
              r.spec.summary.slice(0, 46),
            ]),
          )}\n`,
        );
      });
    });

  roleCmd
    .command('show <role>')
    .description('Show detailed configuration for a single role')
    .option('-d, --domain <slug>', 'Domain context for inherited binding preview')
    .option('--json', 'Output JSON')
    .action(async (roleArg: string, opts) => {
      const { formatBinding } = await loadDomainTypes();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const roleId = app.roles.requireRoleId(roleArg);
        const view = app.roles.getRoleView(roleId, domain);
        if (opts.json) {
          printJson(view);
          return;
        }
        const bindingChain =
          view.configuredFallbacks.length > 0
            ? `${view.effectiveLabel} -> ${view.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')}`
            : view.effectiveLabel;
        process.stdout.write(`${fmt.bold(`@${view.id}`)} — ${view.spec.name} (${view.spec.titleZh})\n`);
        process.stdout.write(`  Policy:    ${view.permissionPolicy}\n`);
        process.stdout.write(`  Binding:   ${bindingChain}\n`);
        if (view.configuredFallbacks.length > 0) {
          process.stdout.write(
            `  Fallbacks: ${view.configuredFallbacks.map((fb, idx) => `#${idx + 1} ${formatBinding(fb)}`).join(' -> ')}\n`,
          );
        }
        if (view.council) {
          process.stdout.write(`  Preset:  ${view.council.activePreset} (all: ${view.council.presetNames.join(', ')})\n`);
          process.stdout.write(`  Master:  ${view.council.effectiveMasterLabel}\n`);
          for (const seat of view.council.seats) {
            process.stdout.write(
              `  Seat [${seat.name}]: ${formatBinding(seat.binding)}${seat.focus ? ` (${seat.focus})` : ''}\n`,
            );
          }
        }
      });
    });

  roleCmd
    .command('set <role> <spec>')
    .description('Bind a role to a saved preset (`<preset>` / `preset:<id>`), `<native|pi|acp>:<id>[@model]`, or `inherit`')
    .option('-m, --model <model>', 'Model id override')
    .option('-p, --permission <mode>', 'Permission mode: readonly | ask | auto')
    .option('--effort <level>', 'Reasoning effort: off | minimal | low | medium | high | xhigh | max')
    .option(
      '-f, --fallback <spec>',
      'Ordered fallback agent+model spec (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option('--prompt <text>', 'Optional custom role guidance')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (roleArg: string, spec: string, opts) => {
      const { formatBinding, parseReasoningEffortStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const targetDomain = scope.kind === 'domain' ? scope.domain : undefined;
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const binding: AgentBinding | null =
          spec.toLowerCase() === 'inherit'
            ? null
            : app.agents.resolveBindingOrPresetSpec(spec, {
                ...(targetDomain ? { domain: targetDomain } : {}),
                ...(opts.model ? { model: opts.model } : {}),
                ...(opts.permission ? { permissionMode: opts.permission as PermissionMode } : {}),
                ...(effort ? { reasoningEffort: effort } : {}),
              }).binding;
        const fallbackSpecs: string[] = Array.isArray(opts.fallback)
          ? opts.fallback.map((v: unknown) => String(v).trim()).filter(Boolean)
          : [];
        const fallbacks =
          fallbackSpecs.length > 0
            ? fallbackSpecs.map(
                (fbSpec) =>
                  app.agents.resolveBindingOrPresetSpec(fbSpec, {
                    ...(targetDomain ? { domain: targetDomain } : {}),
                  }).binding,
              )
            : undefined;
        const roleId = app.roles.requireRoleId(roleArg);
        const currentView = app.roles.getRoleView(roleId, targetDomain);
        const changes: ConfigChangeItem[] = [
          {
            field: 'binding',
            before: currentView.effectiveLabel,
            after: binding ? formatBinding(binding) : 'inherit',
          },
        ];
        if (fallbacks !== undefined) {
          changes.push({
            field: 'fallbacks',
            before:
              currentView.configuredFallbacks.length > 0
                ? currentView.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')
                : '(none)',
            after: fallbacks.map((fb) => formatBinding(fb)).join(' -> '),
          });
        }
        if (opts.prompt !== undefined) {
          changes.push({ field: 'systemPromptOverride', after: String(opts.prompt) || '(cleared)' });
        }
        if (!(await confirmConfig({ action: 'role set', target: `@${roleId}`, changes }, opts))) {
          return;
        }
        const updated = app.roles.setRoleBinding(roleArg, binding, {
          ...(scope.kind === 'domain' ? { domain: scope.domain } : { global: true }),
          ...(fallbacks !== undefined ? { fallbacks } : {}),
          ...(opts.prompt !== undefined ? { systemPromptOverride: String(opts.prompt) } : {}),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        const label =
          updated.configuredFallbacks.length > 0
            ? `${updated.effectiveLabel} -> ${updated.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')}`
            : updated.effectiveLabel;
        process.stdout.write(
          `${fmt.green(`Updated @${updated.id}`)} -> ${label} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  const roleFallbackCmd = roleCmd
    .command('fallback')
    .description('Manage ordered fallback agent+model candidates for a specialist role');

  roleFallbackCmd
    .command('add <role> <spec>')
    .description('Append an ordered fallback candidate to a specialist role')
    .option('--effort <level>', 'Reasoning effort: off | minimal | low | medium | high | xhigh | max')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (roleArg: string, spec: string, opts) => {
      const { formatBinding, parseReasoningEffortStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const targetDomain = scope.kind === 'domain' ? scope.domain : undefined;
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const binding = app.agents.resolveBindingOrPresetSpec(spec, {
          ...(targetDomain ? { domain: targetDomain } : {}),
          ...(effort ? { reasoningEffort: effort } : {}),
        }).binding;
        const roleId = app.roles.requireRoleId(roleArg);
        const currentView = app.roles.getRoleView(roleId, targetDomain);
        if (
          !(await confirmConfig(
            {
              action: 'role fallback add',
              target: `@${roleId} (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'fallbacks',
                  before:
                    currentView.configuredFallbacks.length > 0
                      ? currentView.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')
                      : '(none)',
                  after: [...currentView.configuredFallbacks, binding]
                    .map((fb) => formatBinding(fb))
                    .join(' -> '),
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.addRoleFallback(
          roleArg,
          binding,
          scope.kind === 'domain' ? { domain: scope.domain } : { global: true },
        );
        if (opts.json) {
          printJson(updated);
          return;
        }
        const chain =
          updated.configuredFallbacks.length > 0
            ? `${updated.effectiveLabel} -> ${updated.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')}`
            : updated.effectiveLabel;
        process.stdout.write(
          `${fmt.green(`Added fallback to @${updated.id}`)} -> ${chain} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  roleFallbackCmd
    .command('remove <role> <indexOrSpec>')
    .alias('rm')
    .description('Remove a configured fallback by 0-based index (or #1-based) or binding spec')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (roleArg: string, indexOrSpec: string, opts) => {
      const { formatBinding } = await loadDomainTypes();
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const roleId = app.roles.requireRoleId(roleArg);
        if (
          !(await confirmConfig(
            {
              action: 'role fallback remove',
              target: `@${roleId} (${formatMutationScope(scope)})`,
              danger: true,
              changes: [{ field: 'fallback', before: indexOrSpec, after: '(removed)' }],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.roles.removeRoleFallback(
          roleArg,
          indexOrSpec,
          scope.kind === 'domain' ? { domain: scope.domain } : { global: true },
        );
        if (opts.json) {
          printJson({ ...res, scope: formatMutationScope(scope) });
          return;
        }
        const chain =
          res.view.configuredFallbacks.length > 0
            ? `${res.view.effectiveLabel} -> ${res.view.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')}`
            : res.view.effectiveLabel;
        if (res.removed) {
          process.stdout.write(
            `${fmt.green(`Removed fallback from @${res.view.id}`)} -> ${chain} ${formatMutationScopeTag(scope)}\n`,
          );
        } else {
          process.stdout.write(
            `${fmt.yellow(`Fallback '${indexOrSpec}' not found on @${res.view.id}`)} ${formatMutationScopeTag(scope)}\n`,
          );
        }
      });
    });

  roleFallbackCmd
    .command('clear <role>')
    .description('Clear all configured fallbacks for a specialist role (keeps primary binding)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (roleArg: string, opts) => {
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const targetDomain = scope.kind === 'domain' ? scope.domain : undefined;
        const roleId = app.roles.requireRoleId(roleArg);
        const currentView = app.roles.getRoleView(roleId, targetDomain);
        if (
          !(await confirmConfig(
            {
              action: 'role fallback clear',
              target: `@${roleId} (${formatMutationScope(scope)})`,
              danger: true,
              changes: [
                {
                  field: 'fallbacks',
                  before: `${currentView.configuredFallbacks.length} fallback(s)`,
                  after: '(cleared)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.clearRoleFallbacks(
          roleArg,
          scope.kind === 'domain' ? { domain: scope.domain } : { global: true },
        );
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Cleared fallbacks on @${updated.id}`)} -> ${updated.effectiveLabel} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  roleFallbackCmd
    .command('set <role> <specs...>')
    .description('Replace the ordered fallback list for a specialist role')
    .option('--effort <level>', 'Reasoning effort applied to each fallback: off | minimal | low | medium | high | xhigh | max')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (roleArg: string, specs: string[], opts) => {
      const { formatBinding, parseReasoningEffortStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const targetDomain = scope.kind === 'domain' ? scope.domain : undefined;
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const bindings =
          specs.length === 1 && (specs[0]!.toLowerCase() === 'none' || specs[0]!.toLowerCase() === 'clear')
            ? []
            : specs.map(
                (spec) =>
                  app.agents.resolveBindingOrPresetSpec(spec, {
                    ...(targetDomain ? { domain: targetDomain } : {}),
                    ...(effort ? { reasoningEffort: effort } : {}),
                  }).binding,
              );
        const roleId = app.roles.requireRoleId(roleArg);
        const currentView = app.roles.getRoleView(roleId, targetDomain);
        if (
          !(await confirmConfig(
            {
              action: 'role fallback set',
              target: `@${roleId} (${formatMutationScope(scope)})`,
              ...(bindings.length === 0 ? { danger: true } : {}),
              changes: [
                {
                  field: 'fallbacks',
                  before:
                    currentView.configuredFallbacks.length > 0
                      ? currentView.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')
                      : '(none)',
                  after:
                    bindings.length > 0
                      ? bindings.map((fb) => formatBinding(fb)).join(' -> ')
                      : '(cleared)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.setRoleFallbacks(
          roleArg,
          bindings,
          scope.kind === 'domain' ? { domain: scope.domain } : { global: true },
        );
        if (opts.json) {
          printJson(updated);
          return;
        }
        const chain =
          updated.configuredFallbacks.length > 0
            ? `${updated.effectiveLabel} -> ${updated.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')}`
            : updated.effectiveLabel;
        process.stdout.write(
          `${fmt.green(`Updated fallbacks for @${updated.id}`)} -> ${chain} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  const formatScenarioTableRows = (
    scenarios: ReturnType<OrcApp['roles']['listScenarios']>,
  ): string[][] =>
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
      return [s.id, target, effective, status, s.readonlyRequired ? 'RO' : 'RW', s.spec.titleZh];
    });

  const formatScenarioTargetLabel = (
    updated: ReturnType<OrcApp['roles']['getScenarioView']>,
  ): string => {
    if (updated.targetKind === 'preset') {
      return `preset:${updated.presetId}${updated.presetMissing ? ' (MISSING)' : ''} (${updated.bindingLabel})`;
    }
    if (updated.targetKind === 'binding') {
      return `binding ${updated.bindingLabel}`;
    }
    return `@${updated.effectiveRole}${updated.overridden ? ` (override; default @${updated.defaultRole})` : ' (default)'}`;
  };

  roleCmd
    .command('scenarios')
    .description('List all LLM scenarios with target kind (default|role|preset|binding), effective binding, and status')
    .option('-d, --domain <slug>', 'Domain context for inherited binding preview')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const scenarios = app.roles.listScenarios(domain);
        if (opts.json) {
          printJson({ scenarios });
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Scenario', 'Target', 'Effective', 'Status', 'Policy', 'Summary'],
            formatScenarioTableRows(scenarios),
          )}\n`,
        );
      });
    });

  const roleScenarioCmd = roleCmd
    .command('scenario')
    .description('Inspect, override (role | preset | binding), or reset LLM scenario targets');

  roleScenarioCmd
    .command('list')
    .description('List all LLM scenario targets')
    .option('-d, --domain <slug>', 'Domain context for inherited binding preview')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const scenarios = app.roles.listScenarios(domain);
        if (opts.json) {
          printJson({ scenarios });
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Scenario', 'Target', 'Effective', 'Status', 'Policy', 'Summary'],
            formatScenarioTableRows(scenarios),
          )}\n`,
        );
      });
    });

  roleScenarioCmd
    .command('set <scenario> [spec]')
    .description(
      'Set an LLM scenario target: role (@role|role:<id>), preset (preset:<id>|--preset <id>), or direct binding (<native|pi|acp>:<target>[@model])',
    )
    .option('--preset <id>', 'Bind scenario to a saved agent preset id')
    .option('--effort <level>', 'Reasoning effort for direct binding targets (off|minimal|low|medium|high|xhigh|max)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (scenarioArg: string, specArg: string | undefined, opts) => {
      const { BUILT_IN_SCENARIO_SPECS, parseLlmScenarioIdStrict, parseReasoningEffortStrict } =
        await loadDomainTypes();
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const validationDomain = scope.kind === 'domain' ? scope.domain : app.domains.getActive();
        const scenarioId = parseLlmScenarioIdStrict(scenarioArg);
        const presetOpt = typeof opts.preset === 'string' ? opts.preset.trim() : '';
        if (presetOpt && specArg?.trim()) {
          throw new Error('Specify either a positional <spec> or --preset <id>, not both.');
        }
        const rawSpec = presetOpt ? `preset:${presetOpt}` : (specArg ?? '').trim();
        if (!rawSpec) {
          throw new Error(
            "Missing scenario target. Usage: orc role scenario set <scenario> <role|preset:<id>|<native|pi|acp>:<target>[@model]> [--effort <level>] OR --preset <id>",
          );
        }
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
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
            domain: validationDomain,
            overrideBinding: target.binding,
            ...(BUILT_IN_SCENARIO_SPECS[scenarioId].readonlyRequired
              ? { permissionModeOverride: 'readonly' as const }
              : {}),
          });
        }
        const currentView = app.roles.getScenarioView(
          scenarioId,
          scope.kind === 'domain' ? scope.domain : undefined,
        );
        if (
          !(await confirmConfig(
            {
              action: 'role scenario set',
              target: `${scenarioId} (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'target',
                  before: formatScenarioTargetLabel(currentView),
                  after: rawSpec,
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.setScenarioTarget(
          scenarioId,
          target,
          scope.kind === 'domain' ? { domain: scope.domain } : { global: true },
        );
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Scenario ${updated.id}`)} -> ${formatScenarioTargetLabel(updated)} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  roleScenarioCmd
    .command('reset <scenario>')
    .description('Reset a scenario target override (or `all`) back to its built-in default role')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Reset global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (scenarioArg: string, opts) => {
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const roleScopeArg = scope.kind === 'domain' ? { domain: scope.domain } : { global: true };
        if (scenarioArg.trim().toLowerCase() === 'all') {
          if (
            !(await confirmConfig(
              {
                action: 'role scenario reset',
                target: `all scenarios (${formatMutationScope(scope)})`,
                danger: true,
                changes: [{ field: 'scenarioOverrides', after: '(reset all to defaults)' }],
              },
              opts,
            ))
          ) {
            return;
          }
          const scenarios = app.roles.resetAllScenarioTargets(roleScopeArg);
          if (opts.json) {
            printJson({ scope: formatMutationScope(scope), scenarios });
            return;
          }
          process.stdout.write(
            `${fmt.green('Reset all scenario target overrides to defaults.')} ${formatMutationScopeTag(scope)}\n`,
          );
          return;
        }
        const currentView = app.roles.getScenarioView(
          scenarioArg,
          scope.kind === 'domain' ? scope.domain : undefined,
        );
        if (
          !(await confirmConfig(
            {
              action: 'role scenario reset',
              target: `${currentView.id} (${formatMutationScope(scope)})`,
              danger: true,
              changes: [
                {
                  field: 'target',
                  before: formatScenarioTargetLabel(currentView),
                  after: `@${currentView.defaultRole} (default)`,
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.resetScenarioTarget(scenarioArg, roleScopeArg);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Reset scenario ${updated.id}`)} -> @${updated.effectiveRole} (default) ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  roleCmd
    .command('reset <role>')
    .description('Reset a role (or `all`) back to default inheritance')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Reset global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (roleArg: string, opts) => {
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const roleScopeArg = scope.kind === 'domain' ? { domain: scope.domain } : { global: true };
        if (roleArg.toLowerCase() === 'all') {
          if (
            !(await confirmConfig(
              {
                action: 'role reset',
                target: `all roles (${formatMutationScope(scope)})`,
                danger: true,
                changes: [
                  {
                    field: 'roles',
                    detail: 'Reset all built-in roles, scenario overrides, and Council seats to defaults',
                  },
                ],
              },
              opts,
            ))
          ) {
            return;
          }
          const roles = app.roles.resetAllRoles(roleScopeArg);
          if (opts.json) {
            printJson({ scope: formatMutationScope(scope), roles });
            return;
          }
          process.stdout.write(
            `${fmt.green('Reset all 10 built-in roles, scenario overrides, and Council seats.')} ${formatMutationScopeTag(scope)}\n`,
          );
          return;
        }
        const roleId = app.roles.requireRoleId(roleArg);
        const currentView = app.roles.getRoleView(
          roleId,
          scope.kind === 'domain' ? scope.domain : undefined,
        );
        if (
          !(await confirmConfig(
            {
              action: 'role reset',
              target: `@${roleId} (${formatMutationScope(scope)})`,
              danger: true,
              changes: [
                {
                  field: 'binding',
                  before: currentView.effectiveLabel,
                  after: '(default inheritance)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.resetRole(roleArg, roleScopeArg);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Reset @${updated.id}`)} -> ${updated.effectiveLabel} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  roleCmd
    .command('run <role> <prompt...>')
    .description('Invoke a specialist role one-shot with its configured harness+model & permission cap')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Working directory override')
    .option('-p, --permission <mode>', 'Caller permission mode override: readonly | ask | auto')
    .option('--effort <level>', 'Reasoning effort override: off | minimal | low | medium | high | xhigh | max')
    .option('--output-mode <mode>', 'Reply output mode: standard | minimal')
    .option('--thinking', 'Stream thinking tokens')
    .option('--json', 'Output structured JSON')
    .action(async (roleArg: string, promptParts: string[], opts) => {
      const { parsePermissionModeStrict, parseReasoningEffortStrict } = await loadDomainTypes();
      const { requireOutputMode } = await loadOutputMode();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const roleId = app.roles.requireRoleId(roleArg);
        const prompt = promptParts.join(' ').trim();
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : app.getUiPreferences().permissionMode;
        const reasoningEffort = opts.effort
          ? parseReasoningEffortStrict(String(opts.effort))
          : undefined;
        const outputMode = opts.outputMode ? requireOutputMode(String(opts.outputMode)) : undefined;
        const renderer = opts.json
          ? undefined
          : createStreamRenderer({ ...(opts.thinking ? { showThinking: true } : {}) });
        const res = await withCliPermissionPrompt(
          permissionMode,
          Boolean(opts.json),
          (onAskPermission) =>
            app.delegations.runSpecialist(roleId, prompt, {
              ...(opts.domain ? { domainSlug: opts.domain } : {}),
              ...(opts.cwd ? { cwd: opts.cwd } : {}),
              mode: 'direct',
              permissionMode,
              ...(reasoningEffort ? { reasoningEffort } : {}),
              ...(outputMode ? { outputMode } : {}),
              ...(renderer ? { onEvent: renderer.onEvent } : {}),
              ...(onAskPermission ? { onAskPermission } : {}),
            }),
        );
        renderer?.flush();
        if (!opts.json && renderer && !renderer.hasWrittenText() && res.content) {
          process.stdout.write(`${res.content}\n`);
        }
        if (opts.json) {
          printJson({
            role: roleId,
            delegationId: res.delegation.id,
            binding: res.bindingLabel,
            agentRef: res.agentRef,
            model: res.model,
            durationMs: res.durationMs,
            text: res.content,
            usage: res.usage,
            warnings: res.warnings,
          });
          return;
        }
        for (const w of res.warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
      });
    });

  const roleCouncilCmd = roleCmd
    .command('council')
    .description('Configure multi-model Council master, councillor seats & presets');

  roleCouncilCmd
    .command('show')
    .description('Show Council master, presets & seats')
    .option('-d, --domain <slug>', 'Domain context')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { formatBinding } = await loadDomainTypes();
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const view = app.roles.getRoleView('council', domain);
        const presets = app.roles.listCouncilPresets(domain);
        if (opts.json) {
          printJson({ council: view.council, presets });
          return;
        }
        process.stdout.write(`${fmt.bold('Council Master:')} ${view.council?.effectiveMasterLabel}\n`);
        for (const p of presets) {
          process.stdout.write(`\n${p.isActive ? '*' : ' '} Preset '${p.name}' (${p.seats.length} seats)\n`);
          for (const seat of p.seats) {
            process.stdout.write(
              `    [${seat.name}] ${formatBinding(seat.binding)}${seat.focus ? ` (${seat.focus})` : ''}\n`,
            );
          }
        }
      });
    });

  roleCouncilCmd
    .command('master <spec>')
    .description('Set Council synthesis Master binding (preset, `<native|pi|acp>:<id>[@model]`, or `inherit`)')
    .option('-m, --model <model>', 'Model override')
    .option('--effort <level>', 'Reasoning effort: off | minimal | low | medium | high | xhigh | max')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (spec: string, opts) => {
      const { formatBinding, parseReasoningEffortStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const targetDomain = scope.kind === 'domain' ? scope.domain : undefined;
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const binding: AgentBinding | null =
          spec.toLowerCase() === 'inherit'
            ? null
            : app.agents.resolveBindingOrPresetSpec(spec, {
                ...(targetDomain ? { domain: targetDomain } : {}),
                ...(opts.model ? { model: opts.model } : {}),
                ...(effort ? { reasoningEffort: effort } : {}),
              }).binding;
        const currentView = app.roles.getRoleView('council', targetDomain);
        if (
          !(await confirmConfig(
            {
              action: 'role council master',
              target: `@council (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'master',
                  before: currentView.council?.effectiveMasterLabel ?? '(default)',
                  after: binding ? formatBinding(binding) : 'inherit',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.setCouncilMaster(
          binding,
          scope.kind === 'domain' ? { domain: scope.domain } : { global: true },
        );
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Council master -> ${updated.council?.effectiveMasterLabel}`)} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  roleCouncilCmd
    .command('add-seat <name> <spec>')
    .description('Add or update a councillor seat (preset or `<native|pi|acp>:<id>[@model]`)')
    .option('-m, --model <model>', 'Model override')
    .option('--effort <level>', 'Reasoning effort: off | minimal | low | medium | high | xhigh | max')
    .option('--focus <text>', 'Optional councillor focus perspective')
    .option('--preset <name>', 'Target preset name (defaults to active preset)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (name: string, spec: string, opts) => {
      const { formatBinding, parseReasoningEffortStrict } = await loadDomainTypes();
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const targetDomain = scope.kind === 'domain' ? scope.domain : undefined;
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const binding: AgentBinding = app.agents.resolveBindingOrPresetSpec(spec, {
          ...(targetDomain ? { domain: targetDomain } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          ...(effort ? { reasoningEffort: effort } : {}),
        }).binding;
        const changes: ConfigChangeItem[] = [
          { field: `seat[${name}]`, after: formatBinding(binding) },
        ];
        if (opts.preset) changes.push({ field: 'preset', after: String(opts.preset) });
        if (opts.focus) changes.push({ field: 'focus', after: String(opts.focus) });
        if (
          !(await confirmConfig(
            { action: 'role council add-seat', target: `@council (${name})`, changes },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.setCouncilSeat(name, binding, {
          ...(scope.kind === 'domain' ? { domain: scope.domain } : { global: true }),
          ...(opts.preset ? { preset: opts.preset } : {}),
          ...(opts.focus ? { focus: opts.focus } : {}),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Added Council seat [${name}] -> ${formatBinding(binding)}`)} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  roleCouncilCmd
    .command('remove-seat <name>')
    .description('Remove a councillor seat by name')
    .option('--preset <name>', 'Target preset name')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (name: string, opts) => {
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        if (
          !(await confirmConfig(
            {
              action: 'role council remove-seat',
              target: `@council (${name}, ${formatMutationScope(scope)})`,
              danger: true,
              changes: [
                { field: `seat[${name}]`, before: name, after: '(removed)' },
                ...(opts.preset ? [{ field: 'preset', after: String(opts.preset) }] : []),
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.roles.removeCouncilSeat(name, {
          ...(scope.kind === 'domain' ? { domain: scope.domain } : { global: true }),
          ...(opts.preset ? { preset: opts.preset } : {}),
        });
        if (opts.json) {
          printJson({ ...res, scope: formatMutationScope(scope) });
          return;
        }
        process.stdout.write(
          `${res.removed ? fmt.green(`Removed Council seat '${name}'`) : fmt.yellow(`Seat '${name}' not found`)} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  roleCouncilCmd
    .command('clear-seats')
    .description('Remove all councillor seats in a preset')
    .option('--preset <name>', 'Target preset name')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const currentView = app.roles.getRoleView(
          'council',
          scope.kind === 'domain' ? scope.domain : undefined,
        );
        const presetLabel = opts.preset ? String(opts.preset) : (currentView.council?.activePreset ?? 'default');
        if (
          !(await confirmConfig(
            {
              action: 'role council clear-seats',
              target: `@council (preset: ${presetLabel}, ${formatMutationScope(scope)})`,
              danger: true,
              changes: [{ field: 'seats', after: '(cleared)' }],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.clearCouncilSeats({
          ...(scope.kind === 'domain' ? { domain: scope.domain } : { global: true }),
          ...(opts.preset ? { preset: opts.preset } : {}),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green('Cleared Council seats.')} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  roleCouncilCmd
    .command('use-preset <name>')
    .description('Switch (or create with --create) the active Council preset')
    .option('--create', 'Create the preset if it does not exist')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (name: string, opts) => {
      await withApp(async (app) => {
        const scope = app.resolveMutationScope(buildCliScopeOptions(opts));
        const currentView = app.roles.getRoleView(
          'council',
          scope.kind === 'domain' ? scope.domain : undefined,
        );
        if (
          !(await confirmConfig(
            {
              action: 'role council use-preset',
              target: `@council (${formatMutationScope(scope)})`,
              changes: [
                {
                  field: 'activePreset',
                  before: currentView.council?.activePreset ?? '(none)',
                  after: name,
                },
                ...(opts.create ? [{ field: 'createIfMissing', after: 'true' }] : []),
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.roles.useCouncilPreset(name, {
          ...(scope.kind === 'domain' ? { domain: scope.domain } : { global: true }),
          create: Boolean(opts.create),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Active Council preset -> '${updated.council?.activePreset}'`)} ${formatMutationScopeTag(scope)}\n`,
        );
      });
    });

  // ---- council (Multi-model parallel consensus one-shot) ----
  program
    .command('council <prompt...>')
    .description('Ask multiple models in parallel and synthesize a unified consensus answer (@council)')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Working directory override')
    .option('--preset <name>', 'Council preset name')
    .option('--seats <specs>', 'Comma-separated inline seat specs (e.g. native:openai@gpt-5,acp:opencode)')
    .option('--master <spec>', 'Override Council Master binding')
    .option('--effort <level>', 'Reasoning effort override: off | minimal | low | medium | high | xhigh | max')
    .option('--output-mode <mode>', 'Reply output mode: standard | minimal')
    .option('--thinking', 'Stream master thinking tokens')
    .option('--json', 'Output structured JSON including per-seat responses and master synthesis')
    .action(async (promptParts: string[], opts) => {
      const { parseBindingSpec, parseReasoningEffortStrict } = await loadDomainTypes();
      const { requireOutputMode } = await loadOutputMode();
      const { createStreamRenderer } = await loadRender();
      await withApp(async (app) => {
        const prompt = promptParts.join(' ').trim();
        const reasoningEffort = opts.effort
          ? parseReasoningEffortStrict(String(opts.effort))
          : undefined;
        const outputMode = opts.outputMode ? requireOutputMode(String(opts.outputMode)) : undefined;
        let seatOverrides: CouncilSeat[] | undefined;
        if (opts.seats) {
          const rawSpecs = String(opts.seats)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const defaultNames = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
          seatOverrides = rawSpecs.map((spec, idx) => ({
            name: defaultNames[idx] ?? `seat${idx + 1}`,
            binding: parseBindingSpec(spec),
            enabled: true,
          }));
        }
        const masterOverride = opts.master ? parseBindingSpec(String(opts.master)) : undefined;
        const renderer = opts.json
          ? undefined
          : createStreamRenderer({ ...(opts.thinking ? { showThinking: true } : {}) });

        const res = await app.delegations.runCouncil(prompt, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.preset ? { preset: opts.preset } : {}),
          ...(seatOverrides ? { seatOverrides } : {}),
          ...(masterOverride ? { masterOverride } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(outputMode ? { outputMode } : {}),
          ...(!opts.json
            ? {
                onSeatFinish: (s) => {
                  process.stdout.write(
                    `${fmt.dim(`[seat:${s.name} ${s.status} ${s.bindingLabel} ${s.durationMs}ms]`)}\n`,
                  );
                },
                ...(renderer ? { onMasterEvent: renderer.onEvent } : {}),
              }
            : {}),
        });
        renderer?.flush();
        if (!opts.json && renderer && !renderer.hasWrittenText() && res.content) {
          process.stdout.write(`${res.content}\n`);
        }

        if (opts.json) {
          printJson({
            delegationId: res.delegation.id,
            preset: res.payload.preset,
            master: res.payload.masterLabel,
            masterStatus: res.payload.masterStatus,
            seats: res.payload.seats,
            text: res.content,
            usage: res.usage,
            durationMs: res.durationMs,
            warnings: res.warnings,
          });
          return;
        }
        for (const w of res.warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
      });
    });

  // ---- review (Read-only code review: builtin way2cr + ACP native review) ----
  const reviewCmd = program
    .command('review [scope]')
    .description(t('cli.cmd.review'))
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Target git repository or directory override')
    .option('-e, --engine <engine>', 'Review engine: builtin | acp')
    .option('-a, --agent <spec>', 'Override reviewer binding (<preset|native:id|pi:id|acp:id[@model]|role:id>)')
    .option('-m, --model <model>', 'Override model id')
    .option('--effort <level>', 'Reasoning effort override: off | minimal | low | medium | high | xhigh | max')
    .option('-u, --uncommitted', 'Review uncommitted working tree changes (including untracked)')
    .option('--branch', 'Review commits ahead of default branch')
    .option('--default-branch', 'Alias for --branch')
    .option('-c, --commit <sha>', 'Review a single commit')
    .option('--from <ref>', 'Range start ref (requires --to or defaults to HEAD)')
    .option('--to <ref>', 'Range end ref (default HEAD)')
    .option('--exclude <patterns>', 'Comma-separated extra glob patterns to exclude')
    .option('-b, --context <text>', 'Optional business background or focus instructions')
    .option('--save [dir]', 'Persist review artifacts (raw.json, review.md, summary.md, INDEX.md)')
    .option('--no-save', 'Do not persist review artifacts even if saveByDefault is enabled')
    .option('--full', 'Output full markdown review instead of compact summary')
    .option('--thinking', 'Stream reviewer thinking tokens')
    .option('--json', 'Output structured JSON report')
    .action(async (scopeArg: string | undefined, opts) => {
      const { parseReviewEngineStrict, parseReviewScopeModeStrict, renderReviewFullMarkdown, renderReviewSummaryMarkdown } = await loadReviewDomain();
      const { parseReasoningEffortStrict } = await loadDomainTypes();
      const { createStreamRenderer } = await loadRender();
      const { ReviewDisambiguationError, ReviewEmptyScopeError } = await loadReviewService();
      await withApp(async (app) => {
        let mode: ReviewScopeMode | undefined;
        let fromRef: string | undefined = opts.from ? String(opts.from) : undefined;
        let toRef: string | undefined = opts.to ? String(opts.to) : undefined;
        const commit: string | undefined = opts.commit ? String(opts.commit) : undefined;

        if (opts.uncommitted) mode = 'uncommitted';
        else if (opts.branch || opts.defaultBranch) mode = 'default-branch';
        else if (commit) mode = 'commit';
        else if (fromRef || toRef) mode = 'range';
        else if (scopeArg) {
          const trimmedScope = scopeArg.trim();
          if (trimmedScope.includes('..') && !trimmedScope.startsWith('..') && !trimmedScope.endsWith('..')) {
            const dotsIdx = trimmedScope.indexOf('..');
            mode = 'range';
            fromRef = trimmedScope.slice(0, dotsIdx).trim();
            toRef = trimmedScope.slice(dotsIdx + 2).replace(/^\./u, '').trim() || 'HEAD';
          } else {
            mode = parseReviewScopeModeStrict(trimmedScope);
          }
        }

        const engine: ReviewEngine | undefined = opts.engine
          ? parseReviewEngineStrict(String(opts.engine))
          : undefined;
        const reasoningEffort = opts.effort
          ? parseReasoningEffortStrict(String(opts.effort))
          : undefined;
        const exclude = opts.exclude
          ? String(opts.exclude)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;

        let save: boolean | undefined;
        let saveDir: string | undefined;
        if (typeof opts.save === 'string') {
          save = true;
          saveDir = opts.save;
        } else if (typeof opts.save === 'boolean') {
          save = opts.save;
        }

        const renderer = opts.json
          ? undefined
          : createStreamRenderer({ ...(opts.thinking ? { showThinking: true } : {}) });

        try {
          const report = await app.review.runReview({
            ...(opts.domain ? { domainSlug: String(opts.domain) } : {}),
            ...(opts.cwd ? { cwd: String(opts.cwd) } : {}),
            ...(mode ? { mode } : {}),
            ...(commit ? { commit } : {}),
            ...(fromRef ? { fromRef } : {}),
            ...(toRef ? { toRef } : {}),
            ...(exclude ? { exclude } : {}),
            ...(engine ? { engine } : {}),
            ...(opts.agent ? { agentSpec: String(opts.agent) } : {}),
            ...(opts.model ? { model: String(opts.model) } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(opts.context ? { contextNote: String(opts.context) } : {}),
            ...(save !== undefined ? { save } : {}),
            ...(saveDir ? { saveDir } : {}),
            ...(renderer ? { onEvent: renderer.onEvent } : {}),
          });
          renderer?.flush();

          const summaryMarkdown = renderReviewSummaryMarkdown(report);
          const fullMarkdown = renderReviewFullMarkdown(report);
          const reviewOk = report.status !== 'empty' && report.status !== 'error';
          if (!reviewOk) {
            process.exitCode = 1;
          }

          if (opts.json) {
            printJson({
              ok: reviewOk,
              report,
              summaryMarkdown,
              fullMarkdown,
            });
            return;
          }

          if (renderer?.hasWrittenText()) {
            process.stdout.write('\n');
          }
          process.stdout.write(opts.full ? fullMarkdown : summaryMarkdown);
          if (report.savedFiles) {
            process.stdout.write(
              `${fmt.green(`Saved review artifacts -> ${report.savedFiles.outDir}`)}\n`,
            );
          }
          if (report.findings.length > 0) {
            process.stdout.write(
              `${fmt.dim('Read-only review complete. Use "$fix ..." or "orc task new" to address findings.')}\n`,
            );
          }
        } catch (err) {
          if (err instanceof ReviewDisambiguationError) {
            if (opts.json) {
              printJson({
                ok: false,
                code: err.code,
                needsDisambiguation: true,
                message: err.message,
                inspection: err.inspection,
              });
            } else {
              process.stderr.write(`${fmt.yellow(err.message)}\n`);
            }
            process.exitCode = 2;
            return;
          }
          if (err instanceof ReviewEmptyScopeError) {
            if (opts.json) {
              printJson({
                ok: false,
                code: err.code,
                message: err.message,
                ...(err.inspection ? { inspection: err.inspection } : {}),
                ...(err.preview ? { preview: err.preview } : {}),
              });
            } else {
              process.stderr.write(`${fmt.yellow(err.message)}\n`);
            }
            process.exitCode = 1;
            return;
          }
          throw err;
        }
      });
    });

  reviewCmd
    .command('inspect')
    .description('Inspect git working tree, branch status, guidelines, and recommended review scope')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Target git repository or directory override')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const inspection = await app.review.inspect({
          ...(opts.domain ? { domainSlug: String(opts.domain) } : {}),
          ...(opts.cwd ? { cwd: String(opts.cwd) } : {}),
        });
        if (opts.json) {
          printJson(inspection);
          return;
        }
        process.stdout.write(
          [
            `${fmt.bold(`Review Inspect · ${inspection.repoName}`)} (${inspection.gitRoot})`,
            `  branch: ${inspection.branch} (default: ${inspection.defaultBranch}, compare: ${inspection.comparisonRef})`,
            `  dirty: ${inspection.dirty ? `yes (${inspection.dirtyPaths.length} item(s))` : 'no'}`,
            `  ahead: ${inspection.aheadOfDefault} commit(s)`,
            `  guidelines: ${inspection.guidelines.length > 0 ? inspection.guidelines.join(', ') : '(none)'}`,
            `  recommendation: ${fmt.cyan(inspection.recommendation)} — ${inspection.reason}`,
          ].join('\n') + '\n',
        );
      });
    });

  reviewCmd
    .command('probe')
    .description('Probe configured ACP agents for built-in native review slash commands')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Target working directory')
    .option('-a, --agent <acpId>', 'Probe a specific ACP agent id')
    .option('--no-cache', 'Bypass cached ACP command results')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const rawAgent = opts.agent ? String(opts.agent).trim() : undefined;
        const acpAgentId = rawAgent?.startsWith('acp:') ? rawAgent.slice(4) : rawAgent;
        const capabilities = await app.review.probeAcpCapabilities({
          ...(opts.domain ? { domainSlug: String(opts.domain) } : {}),
          ...(opts.cwd ? { cwd: String(opts.cwd) } : {}),
          ...(acpAgentId ? { acpAgentId } : {}),
          ...(opts.cache === false ? { skipCache: true } : {}),
        });
        if (opts.json) {
          printJson({ capabilities });
          return;
        }
        if (capabilities.length === 0) {
          process.stdout.write(`${fmt.dim('No ACP agents configured. Run "orc agent discover --sync".')}\n`);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['ACP Agent', 'Native Review', 'Commands', 'Source', 'Detail'],
            capabilities.map((c) => [
              c.acpAgentId,
              c.supported ? 'yes' : 'no',
              c.supportedCommands.join(', ') || '-',
              c.discoverySource,
              c.error ?? c.note ?? (c.advertisedCommands.length > 0 ? `advertised: ${c.advertisedCommands.join(', ')}` : '-'),
            ]),
          )}\n`,
        );
      });
    });

  const reviewPrefsCmd = reviewCmd
    .command('prefs')
    .description('Inspect or update persisted review preferences (default engine & saveByDefault)');

  reviewPrefsCmd
    .command('show', { isDefault: true })
    .description('Show current review preferences')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const prefs = app.review.getPreferences();
        if (opts.json) {
          printJson(prefs);
          return;
        }
        process.stdout.write(
          `defaultEngine=${prefs.defaultEngine ?? 'builtin (default)'}  saveByDefault=${prefs.saveByDefault ? 'on' : 'off'}\n`,
        );
      });
    });

  reviewPrefsCmd
    .command('set')
    .description('Update persisted review preferences')
    .option('-e, --engine <engine>', 'Default engine: builtin | acp | clear')
    .option('--save <bool>', 'Save reports by default: on | off | true | false')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { parseReviewEngineStrict } = await loadReviewDomain();
      await withApp(async (app) => {
        let defaultEngine: ReviewEngine | null | undefined;
        if (opts.engine !== undefined) {
          const val = String(opts.engine).trim().toLowerCase();
          defaultEngine =
            val === 'clear' || val === 'auto' || val === 'none'
              ? null
              : parseReviewEngineStrict(val);
        }
        let saveByDefault: boolean | undefined;
        if (opts.save !== undefined) {
          const val = String(opts.save).trim().toLowerCase();
          if (val === 'on' || val === 'yes' || val === 'true') saveByDefault = true;
          else if (val === 'off' || val === 'no' || val === 'false') saveByDefault = false;
          else throw new Error(`Invalid --save value '${opts.save}'. Expected on|off or true|false.`);
        }
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.review.getEffectivePreferences(scope.domain)
            : app.review.getPreferences();
        const changes: ConfigChangeItem[] = [];
        if (defaultEngine !== undefined) {
          changes.push({
            field: 'defaultEngine',
            before: current.defaultEngine ?? 'builtin (default)',
            after: defaultEngine ?? 'builtin (default)',
          });
        }
        if (saveByDefault !== undefined) {
          changes.push({
            field: 'saveByDefault',
            before: current.saveByDefault ? 'on' : 'off',
            after: saveByDefault ? 'on' : 'off',
          });
        }
        if (
          changes.length > 0 &&
          !(await confirmConfig(
            {
              action: 'review prefs set',
              target: `review preferences (${formatMutationScope(scope)})`,
              changes,
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.review.updateScopedPreferences(
          {
            ...(defaultEngine !== undefined ? { defaultEngine } : {}),
            ...(saveByDefault !== undefined ? { saveByDefault } : {}),
          },
          scopeOpts,
        );
        const updated = res.preferences;
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({ ...updated, scope: scopeStr });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Updated review prefs: defaultEngine=${updated.defaultEngine ?? 'builtin (default)'} saveByDefault=${updated.saveByDefault ? 'on' : 'off'}`)} ${scopeTag}\n`,
        );
      });
    });

  reviewPrefsCmd
    .command('reset')
    .description('Reset review preferences to defaults')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Reset global defaults instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const scopeOpts = buildCliScopeOptions(opts);
        const scope = app.resolveMutationScope(scopeOpts);
        const current =
          scope.kind === 'domain'
            ? app.review.getEffectivePreferences(scope.domain)
            : app.review.getPreferences();
        if (
          !(await confirmConfig(
            {
              action: 'review prefs reset',
              target: `review preferences (${formatMutationScope(scope)})`,
              danger: true,
              changes: [
                {
                  field: 'defaultEngine',
                  before: current.defaultEngine ?? 'builtin (default)',
                  after: 'builtin (default)',
                },
                {
                  field: 'saveByDefault',
                  before: current.saveByDefault ? 'on' : 'off',
                  after: 'off',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const res = app.review.resetScopedPreferences(scopeOpts);
        const scopeStr = formatMutationScope(res.scope);
        const scopeTag = formatMutationScopeTag(res.scope);
        if (opts.json) {
          printJson({ ...res.preferences, scope: scopeStr });
          return;
        }
        process.stdout.write(
          `${fmt.green('Reset review preferences to defaults.')} ${scopeTag}\n`,
        );
      });
    });

  // ---- lang ----
  program
    .command('lang [preference]')
    .description(t('lang.cli.description'))
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default language instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', t('cli.opt.json'))
    .action(async (preference: string | undefined, opts) => {
      await withApp(async (app) => {
        if (preference !== undefined) {
          const parsed = requireLanguagePreference(preference);
          const scopeOpts = buildCliScopeOptions(opts);
          const scope = app.resolveMutationScope(scopeOpts);
          const beforeInfo = app.getLocaleInfo(
            undefined,
            scope.kind === 'domain' ? scope.domain : undefined,
          );
          if (
            !(await confirmConfig(
              {
                action: 'lang',
                target: `ui language (${formatMutationScope(scope)})`,
                changes: [{ field: 'language', before: beforeInfo.preference, after: parsed }],
              },
              opts,
            ))
          ) {
            return;
          }
          const res = app.updateScopedPreferences({ language: parsed }, scopeOpts);
          const info = app.getLocaleInfo(undefined, res.domain);
          const scopeStr = formatMutationScope(res.scope);
          const scopeTag = formatMutationScopeTag(res.scope);
          if (opts.json) {
            printJson({ ...info, scope: scopeStr });
            return;
          }
          process.stdout.write(
            `${fmt.green(
              t('lang.updated', {
                localeName: formatLocaleName(info.locale, info.locale),
                pref: parsed,
              }),
            )} ${scopeTag}\n`,
          );
          return;
        }
        const info = app.getLocaleInfo(undefined, opts.domain);
        if (opts.json) {
          printJson(info);
          return;
        }
        process.stdout.write(`${formatLanguageStatus(info)}\n`);
      });
    });

  // ---- doctor ----
  const doctorCmd = program
    .command('doctor')
    .description('Run workspace, credentials, ACP binary & skill diagnostics, or context-based self-evolution exploration')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Working directory override')
    .option('--evolve', 'Also run context-based orc self-evolution exploration and write report to file')
    .option('--offline', 'Use deterministic local heuristic mode for self-evolution (no LLM call)')
    .option('--focus <topic>', 'Optional focus topic for self-evolution exploration')
    .option('-o, --out <file>', 'Custom output Markdown file path for self-evolution report')
    .option('-a, --agent <spec>', 'Override agent spec for self-evolution exploration')
    .option('-m, --model <model>', 'Override model for self-evolution exploration')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const cwd = app.domains.resolveCwd(domain, opts.cwd);
        let workspace: Awaited<ReturnType<typeof app.workspace.inspect>> | undefined;
        let report: DiagnosticsReport;
        try {
          workspace = await app.workspace.inspect(cwd);
          report = app.diagnostics.inspect({ domain, workspace });
        } catch (err) {
          report = {
            items: [
              {
                severity: 'error',
                category: 'workspace',
                title: 'Diagnostics inspection failed',
                detail: err instanceof Error ? err.message : String(err),
              },
            ],
            readyAcpCount: 0,
            readyProviderCount: 0,
          };
        }

        if (opts.evolve) {
          const overrideBinding = resolveCliBinding(app, opts, 'readonly');
          const mode: DoctorEvolutionMode = opts.offline ? 'heuristic' : 'auto';
          const evo = await app.diagnostics.exploreSelfEvolution({
            domain,
            cwd,
            mode,
            ...(opts.focus ? { focus: String(opts.focus) } : {}),
            ...(opts.out ? { outPath: String(opts.out) } : {}),
            ...(overrideBinding ? { overrideBinding } : {}),
            ...(workspace ? { workspace } : {}),
          });
          const hasErrors = report.items.some((i) => i.severity === 'error');
          if (hasErrors) process.exitCode = 1;
          if (opts.json) {
            printJson({
              ok: !hasErrors,
              domain: domain.slug,
              cwd,
              ...report,
              evolution: {
                id: evo.id,
                mode: evo.mode,
                ...(evo.fallbackReason ? { fallbackReason: evo.fallbackReason } : {}),
                reportPath: evo.reportPath,
                historyPath: evo.historyPath,
                summary: evo.summary,
                stats: evo.stats,
              },
            });
            return;
          }
          process.stdout.write(
            `${fmt.green(`Saved doctor self-evolution report -> ${evo.reportPath}`)}\n${fmt.dim(evo.summary)}\n\n${evo.markdown}\n`,
          );
          return;
        }

        const hasErrors = report.items.some((i) => i.severity === 'error');
        if (hasErrors) process.exitCode = 1;
        if (opts.json) {
          printJson({
            ok: !hasErrors,
            domain: domain.slug,
            cwd,
            ...report,
          });
          return;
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
            `${fmt.dim(`Logs: ${report.logSummary.totalIssues} issue(s), ${report.logSummary.totalRuntimeErrors} runtime error(s) — run \`orc doctor evolve\` to analyze and write an evolution report.`)}\n`,
          );
        }
      });
    });

  doctorCmd
    .command('evolve [focus...]')
    .description('Run context-based orc self-evolution exploration and write Markdown report to file')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Working directory override')
    .option('--offline', 'Use deterministic local heuristic analysis without LLM call')
    .option('-o, --out <file>', 'Custom output Markdown file path')
    .option('-a, --agent <spec>', 'Override agent spec')
    .option('-m, --model <model>', 'Override model')
    .option('--json', t('cli.opt.json'))
    .action(async (focusParts: string[], opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const cwd = app.domains.resolveCwd(domain, opts.cwd);
        const workspace = await app.workspace.inspect(cwd).catch(() => undefined);
        const overrideBinding = resolveCliBinding(app, opts, 'readonly');
        const focus = focusParts.join(' ').trim() || undefined;
        const mode: DoctorEvolutionMode = opts.offline ? 'heuristic' : 'auto';
        const evo = await app.diagnostics.exploreSelfEvolution({
          domain,
          cwd,
          mode,
          ...(focus ? { focus } : {}),
          ...(opts.out ? { outPath: String(opts.out) } : {}),
          ...(overrideBinding ? { overrideBinding } : {}),
          ...(workspace ? { workspace } : {}),
        });
        if (opts.json) {
          printJson({
            ok: true,
            id: evo.id,
            mode: evo.mode,
            ...(evo.fallbackReason ? { fallbackReason: evo.fallbackReason } : {}),
            domain: evo.domainSlug,
            cwd: evo.cwd,
            reportPath: evo.reportPath,
            historyPath: evo.historyPath,
            summary: evo.summary,
            stats: evo.stats,
          });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved doctor self-evolution report -> ${evo.reportPath}`)}\n${fmt.dim(evo.summary)}\n\n${evo.markdown}\n`,
        );
      });
    });

  doctorCmd
    .command('history')
    .description('List saved doctor self-evolution exploration reports')
    .option('-n, --limit <count>', 'Maximum entries to list', '20')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      const { formatEvolutionHistory } = await loadDiagnosticsService();
      await withApp(async (app) => {
        const limit = Number.parseInt(String(opts.limit ?? '20'), 10);
        const entries = app.diagnostics.listEvolutionReports(Number.isFinite(limit) ? limit : 20);
        if (opts.json) {
          printJson(entries);
          return;
        }
        process.stdout.write(`${formatEvolutionHistory(entries)}\n`);
      });
    });

  doctorCmd
    .command('show [target]')
    .description('Show a saved doctor self-evolution report (1 = latest, or report id)')
    .option('--json', t('cli.opt.json'))
    .action(async (target: string | undefined, opts) => {
      await withApp(async (app) => {
        const found = app.diagnostics.getEvolutionReport(target ?? '1');
        if (!found) {
          throw new Error(`Doctor evolution report '${target ?? '1'}' not found.`);
        }
        if (opts.json) {
          printJson(found);
          return;
        }
        process.stdout.write(
          `${fmt.dim(`File: ${found.entry.reportPath}`)}\n${found.markdown ?? '(Report file missing)'}\n`,
        );
      });
    });

  // ---- issue ----
  const issueCmd = program
    .command('issue [description...]')
    .alias('bug')
    .description('Record a problem or unexpected behavior snapshot to ~/.orc/logs/ or inspect issue & runtime error logs')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Working directory override')
    .option('-c, --category <category>', 'Category: bug | unexpected | ux | performance | improvement | other')
    .option('-s, --severity <severity>', 'Severity: low | medium | high | critical')
    .option('--title <title>', 'Optional concise title')
    .option('-e, --expected <text>', 'Expected behavior')
    .option('-a, --actual <text>', 'Actual observed behavior')
    .option('-t, --tag <tag...>', 'Tag(s) for grouping')
    .option('--json', t('cli.opt.json'))
    .action(async (descParts: string[], opts) => {
      const { formatIssueList, formatIssuePathsReport, parseIssueCategoryStrict, parseIssueSeverityStrict } = await loadIssueLogService();
      await withApp(async (app) => {
        const description = descParts.join(' ').trim();
        if (!description) {
          const paths = app.issueLog.getLogPaths();
          const stats = app.issueLog.summarizeLogStats();
          const issues = app.issueLog.listIssues({ limit: 5 });
          if (opts.json) {
            printJson({ paths, stats, recentIssues: issues });
            return;
          }
          process.stdout.write(`${formatIssuePathsReport(paths, stats)}\n\n${formatIssueList(issues)}\n`);
          return;
        }
        const domain = app.domains.resolve(opts.domain);
        const cwd = app.domains.resolveCwd(domain, opts.cwd);
        const category = opts.category ? parseIssueCategoryStrict(String(opts.category)) : undefined;
        const severity = opts.severity ? parseIssueSeverityStrict(String(opts.severity)) : undefined;
        const tags = Array.isArray(opts.tag)
          ? opts.tag.map((t: unknown) => String(t))
          : typeof opts.tag === 'string'
            ? [opts.tag]
            : [];
        const record = app.issueLog.recordIssue({
          description,
          ...(opts.title ? { title: String(opts.title) } : {}),
          ...(category ? { category } : {}),
          ...(severity ? { severity } : {}),
          ...(opts.expected ? { expected: String(opts.expected) } : {}),
          ...(opts.actual ? { actual: String(opts.actual) } : {}),
          tags,
          source: 'user',
          domain,
          cwd,
          viewMode: 'cli',
        });
        if (opts.json) {
          printJson(record);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved issue ${record.id} -> ${record.markdownPath}`)}\n` +
            `${fmt.dim(`category=${record.category} severity=${record.severity} · ${record.contextSummary} · relatedErrors=${record.relatedErrorIds.length}`)}\n`,
        );
      });
    });

  issueCmd
    .command('list')
    .description('List recent recorded issue snapshots')
    .option('-n, --limit <count>', 'Maximum issues to display', '20')
    .option('-c, --category <category>', 'Filter by category')
    .option('-s, --severity <severity>', 'Filter by severity')
    .option('-d, --domain <slug>', 'Filter by domain slug')
    .option('-q, --query <text>', 'Filter by keyword')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      const { formatIssueList, parseIssueCategoryStrict, parseIssueSeverityStrict } = await loadIssueLogService();
      await withApp(async (app) => {
        const limit = Number.parseInt(String(opts.limit ?? '20'), 10);
        const issues = app.issueLog.listIssues({
          limit: Number.isFinite(limit) ? limit : 20,
          ...(opts.category ? { category: parseIssueCategoryStrict(String(opts.category)) } : {}),
          ...(opts.severity ? { severity: parseIssueSeverityStrict(String(opts.severity)) } : {}),
          ...(opts.domain ? { domainSlug: String(opts.domain) } : {}),
          ...(opts.query ? { query: String(opts.query) } : {}),
        });
        if (opts.json) {
          printJson(issues);
          return;
        }
        process.stdout.write(`${formatIssueList(issues)}\n`);
      });
    });

  issueCmd
    .command('show [target]')
    .description('Show a recorded issue snapshot (1 = latest, or issue id)')
    .option('--json', t('cli.opt.json'))
    .action(async (target: string | undefined, opts) => {
      await withApp(async (app) => {
        const found = app.issueLog.getIssue(target ?? '1');
        if (!found) {
          throw new Error(`Issue '${target ?? '1'}' not found.`);
        }
        if (opts.json) {
          printJson(found);
          return;
        }
        process.stdout.write(
          `${fmt.dim(`File: ${found.record.markdownPath}`)}\n${found.markdown ?? JSON.stringify(found.record, null, 2)}\n`,
        );
      });
    });

  issueCmd
    .command('errors')
    .description('List recent auto-captured runtime errors')
    .option('-n, --limit <count>', 'Maximum entries to display', '30')
    .option('-d, --domain <slug>', 'Filter by domain slug')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      const { formatRuntimeErrorList } = await loadIssueLogService();
      await withApp(async (app) => {
        const limit = Number.parseInt(String(opts.limit ?? '30'), 10);
        const errors = app.issueLog.listRuntimeErrors({
          limit: Number.isFinite(limit) ? limit : 30,
          ...(opts.domain ? { domainSlug: String(opts.domain) } : {}),
        });
        if (opts.json) {
          printJson(errors);
          return;
        }
        process.stdout.write(`${formatRuntimeErrorList(errors)}\n`);
      });
    });

  issueCmd
    .command('path')
    .description('Print issue & runtime error log file paths')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      const { formatIssuePathsReport } = await loadIssueLogService();
      await withApp(async (app) => {
        const paths = app.issueLog.getLogPaths();
        const stats = app.issueLog.summarizeLogStats();
        if (opts.json) {
          printJson({ paths, stats });
          return;
        }
        process.stdout.write(`${formatIssuePathsReport(paths, stats)}\n`);
      });
    });

  // ---- worktree ----
  const wtCmd = program
    .command('worktree')
    .alias('wt')
    .description('Inspect, create, clean, prune, or toggle default Git worktree isolation for work sessions');

  wtCmd
    .command('list')
    .description('List Git worktrees in the workspace and all WorkSession worktree bindings')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Repository directory (default: domain/current cwd)')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const overview = await app.worktrees.listDomainWorktrees({
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
        });
        if (opts.json) {
          printJson(overview);
          return;
        }
        const envNote = overview.envOverride !== undefined ? ' (ORC_WORKTREE env)' : '';
        process.stdout.write(
          `Default auto-worktree: ${overview.autoWorktreeEnabled ? fmt.green('on') : fmt.yellow('off')}${envNote}\n`,
        );
        if (overview.sessionWorktrees.length > 0) {
          process.stdout.write(
            `\n${fmt.bold('Session Worktrees:')}\n${renderTable(
              ['Session', 'Status', 'Branch', 'WT State', 'Dirty', 'Unmerged', 'Path'],
              overview.sessionWorktrees.map((item) => [
                item.sessionCode,
                item.sessionStatus,
                item.worktree.branch,
                item.worktree.status,
                item.live ? String(item.live.dirtyCount + item.live.untrackedCount) : '-',
                item.live ? String(item.live.unmergedIntoDefault) : '-',
                item.worktree.worktreePath,
              ]),
            )}\n`,
          );
        } else {
          process.stdout.write(`${fmt.dim('(No session worktrees recorded in this domain)')}\n`);
        }
        if (overview.repoWorktrees.length > 0) {
          process.stdout.write(
            `\n${fmt.bold('Git Worktrees:')}\n${overview.repoWorktrees
              .map(
                (w) =>
                  `  ${w.isMain ? '*' : '-'} ${w.path}  [${w.branch ?? (w.detached ? 'detached' : 'bare')}]${w.prunable ? ' (prunable)' : ''}`,
              )
              .join('\n')}\n`,
          );
        }
      });
    });

  wtCmd
    .command('status <sessionRef>')
    .description('Inspect live Git worktree status for a specific work session')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'all',
        });
        const inspected = await app.worktrees.inspectSessionWorktree(resolved.id);
        if (opts.json) {
          printJson(inspected);
          return;
        }
        if (!inspected.worktree) {
          process.stdout.write(
            `${fmt.dim(`Session ${inspected.session.code} has no bound worktree (cwd: ${inspected.session.cwd})`)}\n`,
          );
          return;
        }
        const live = inspected.live;
        process.stdout.write(
          `${fmt.bold(`${inspected.session.code} worktree`)}: ${inspected.worktree.branch} (${inspected.worktree.status})\n` +
            `  path: ${inspected.worktree.worktreePath}\n` +
            `  main: ${inspected.worktree.repoRoot}\n` +
            `  base: ${inspected.worktree.baseBranch}${inspected.worktree.baseCommit ? `@${inspected.worktree.baseCommit.slice(0, 7)}` : ''}\n` +
            (live
              ? `  live: exists=${live.existsOnDisk} clean=${live.isClean} dirty=${live.dirtyCount} untracked=${live.untrackedCount} ahead=${live.commitsAheadOfBase} unmerged=${live.unmergedIntoDefault}\n`
              : ''),
        );
      });
    });

  wtCmd
    .command('create <sessionRef>')
    .description('Create or reuse an isolated Git worktree for an existing work session')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--repo <dir>', 'Target Git repository path (for multi-repo workspaces)')
    .option('--base <ref>', 'Base Git ref (defaults to HEAD)')
    .option('--branch <name>', 'Custom branch name')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const res = await app.worktrees.ensureSessionWorktree(resolved.id, {
          useWorktree: true,
          recreateIfCleaned: true,
          ...(opts.repo ? { targetRepoCwd: String(opts.repo) } : {}),
          ...(opts.base ? { baseRef: String(opts.base) } : {}),
          ...(opts.branch ? { branchName: String(opts.branch) } : {}),
        });
        if (res.status === 'failed') process.exitCode = 1;
        if (opts.json) {
          printJson(res);
          return;
        }
        if (res.worktree && (res.status === 'created' || res.status === 'reused')) {
          process.stdout.write(
            `${fmt.green(`${res.status === 'created' ? 'Created' : 'Reused'} worktree for ${res.session.code}`)}: ${res.worktree.branch} (${res.worktree.worktreePath})\n`,
          );
        } else {
          process.stdout.write(
            `${fmt.yellow(`Worktree ${res.status} for ${res.session.code}`)}${res.reason ? `: ${res.reason}` : ''}\n`,
          );
        }
      });
    });

  wtCmd
    .command('clean <sessionRef>')
    .description('Safely remove a session Git worktree and merged/untouched branch (refuses dirty/unmerged unless --force)')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--keep-branch', 'Keep the Git branch after removing the worktree')
    .option('-f, --force', 'Force remove even if dirty or unmerged')
    .option('--json', 'Output JSON')
    .action(async (sessionRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.workSessions.resolveWorkSessionOrThrow(sessionRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'all',
        });
        const res = await app.worktrees.cleanupSessionWorktree(resolved.id, {
          deleteBranch: !opts.keepBranch,
          force: Boolean(opts.force),
        });
        if (!res.result.ok) process.exitCode = 1;
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${res.result.ok ? fmt.green(res.result.message) : fmt.red(res.result.message)}\n`,
        );
      });
    });

  wtCmd
    .command('prune')
    .description('Prune stale Git worktree registrations and reconcile session worktree records')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Repository directory')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const res = await app.worktrees.prune(opts.cwd, opts.domain);
        if (!res.ok) process.exitCode = 1;
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${res.ok ? fmt.green(res.message) : fmt.yellow(res.message)}${res.reconciledSessionCodes.length > 0 ? ` (reconciled: ${res.reconciledSessionCodes.join(', ')})` : ''}\n`,
        );
      });
    });

  wtCmd
    .command('mode [state]')
    .description('Inspect or toggle default automatic Git worktree isolation (on | off)')
    .option('-d, --domain <slug>', 'Target domain slug (default: active domain)')
    .option('--global', 'Update global default instead of a single domain')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (state: string | undefined, opts) => {
      await withApp(async (app) => {
        let scopeStr: string | undefined;
        let scopeTag = '';
        let targetDomain = opts.domain ? app.domains.resolve(opts.domain) : app.domains.getActive();
        if (state) {
          const lower = state.trim().toLowerCase();
          if (lower !== 'on' && lower !== 'off' && lower !== 'true' && lower !== 'false') {
            throw new Error(`Invalid worktree mode '${state}'. Expected 'on' or 'off'.`);
          }
          const nextEnabled = lower === 'on' || lower === 'true';
          const scopeOpts = buildCliScopeOptions(opts);
          const scope = app.resolveMutationScope(scopeOpts);
          const prevEnabled =
            scope.kind === 'domain'
              ? app.worktrees.isAutoWorktreeEnabled(scope.domain)
              : app.worktrees.getPreferenceEnabled();
          if (
            !(await confirmConfig(
              {
                action: 'worktree mode',
                target: `auto-worktree (${formatMutationScope(scope)})`,
                changes: [
                  {
                    field: 'useWorktree',
                    before: prevEnabled ? 'on' : 'off',
                    after: nextEnabled ? 'on' : 'off',
                  },
                ],
              },
              opts,
            ))
          ) {
            return;
          }
          const res = app.worktrees.setScopedPreferenceEnabled(nextEnabled, scopeOpts);
          scopeStr = formatMutationScope(res.scope);
          scopeTag = ` ${formatMutationScopeTag(res.scope)}`;
          if (res.domain) targetDomain = res.domain;
        }
        const effective = app.worktrees.isAutoWorktreeEnabled(targetDomain);
        const pref = app.worktrees.getPreferenceEnabled();
        const envOverride = app.worktrees.getEnvOverride();
        if (opts.json) {
          printJson({
            ...(scopeStr ? { scope: scopeStr } : {}),
            useWorktree: state ? effective : pref,
            effective,
            ...(envOverride !== undefined ? { envOverride } : {}),
          });
          return;
        }
        process.stdout.write(
          `Default auto-worktree: ${effective ? fmt.green('on') : fmt.yellow('off')} (saved=${(state ? effective : pref) ? 'on' : 'off'}${envOverride !== undefined ? `, ORC_WORKTREE=${envOverride ? 'on' : 'off'}` : ''})${scopeTag}\n`,
        );
      });
    });

  // ---- init ----
  program
    .command('init')
    .description('Initialize workspace temporary directories (.tmp/ & .worktrees/) and configure .gitignore')
    .option('--cwd <dir>', 'Target workspace directory (default: current directory)')
    .option('--gitignore', 'Automatically add .tmp/ & .worktrees/ to .gitignore when inside a git repo')
    .option('--no-gitignore', 'Do not modify .gitignore')
    .option('-y, --yes', 'Skip interactive prompts and accept defaults (adds to .gitignore)')
    .option('--dry-run', 'Preview planned changes without creating directories or editing .gitignore')
    .option('--json', 'Output structured JSON result')
    .action(async (opts, cmd) => {
      const { formatWorkspaceInitGitignorePrompt, formatWorkspaceInitReport } = await loadOrcCommand();
      await withApp(async (app) => {
        const targetCwd = opts.cwd ? String(opts.cwd) : process.cwd();
        const dryRun = Boolean(opts.dryRun);
        const gitignoreSource = cmd.getOptionValueSource?.('gitignore');
        const explicitGitignore = gitignoreSource === 'cli';
        let addToGitignore = explicitGitignore ? Boolean(opts.gitignore) : true;

        if (
          !dryRun &&
          !explicitGitignore &&
          !isYesConfirmed(opts) &&
          !opts.json &&
          Boolean(process.stdin.isTTY && process.stdout.isTTY)
        ) {
          const inspection = await app.workspace.inspectWorkspaceInit(targetCwd);
          if (inspection.isGitRepo && inspection.missingGitignoreEntries.length > 0) {
            const readline = await import('node:readline/promises');
            const rl = readline.createInterface({
              input: process.stdin,
              output: process.stdout,
              terminal: true,
            });
            try {
              const answer = (
                await rl.question(
                  `${fmt.yellow(formatWorkspaceInitGitignorePrompt(inspection))} [Y/n]: `,
                )
              )
                .trim()
                .toLowerCase();
              addToGitignore = !(answer === 'n' || answer === 'no');
            } finally {
              rl.close();
            }
          }
        }

        const result = await app.workspace.initWorkspace(targetCwd, {
          addToGitignore,
          dryRun,
        });
        if (opts.json) {
          printJson(result);
          return;
        }
        process.stdout.write(`${fmt.green(formatWorkspaceInitReport(result))}\n`);
      });
    });

  // ---- update ----
  program
    .command('update')
    .description(t('cli.cmd.update'))
    .option('--check', 'Check whether an update is available without applying changes')
    .option('--ref <ref>', 'Target git branch, tag, or commit SHA (latest resolves to main)')
    .option('--repo <repo>', 'Override source repository (owner/name or full git URL)')
    .option('-f, --force', 'Force reinstall and rebuild even if already up to date')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      const { formatUpdateResult, runOrcUpdate } = await loadUpdateService();
      const isJson = Boolean(opts.json);
      const result = await runOrcUpdate({
        ...(opts.check ? { check: true } : {}),
        ...(opts.ref ? { ref: String(opts.ref) } : {}),
        ...(opts.repo ? { repo: String(opts.repo) } : {}),
        ...(opts.force ? { force: true } : {}),
        ...(!isJson
          ? {
              onProgress: (msg) => {
                process.stdout.write(`${fmt.dim(msg)}\n`);
              },
            }
          : {}),
      });
      if (!result.ok) {
        process.exitCode = 1;
      }
      if (isJson) {
        printJson(result);
        return;
      }
      const rendered = formatUpdateResult(result);
      if (!result.ok) {
        process.stderr.write(`${fmt.red(rendered)}\n`);
      } else if (result.status === 'update-available' || result.status === 'check-only') {
        process.stdout.write(`${fmt.yellow(rendered)}\n`);
      } else {
        process.stdout.write(`${fmt.green(rendered)}\n`);
      }
    });

  // ---- secret ----
  const secretCmd = program
    .command('secret')
    .description('Manage external credential helpers and secret resolution');

  const secretHelperCmd = secretCmd
    .command('helper')
    .description('Configure shell-free exec credential helpers (scheme -> exec)');

  const parseStrictIntegerFlag = (raw: string, flagName: string): number => {
    const trimmed = raw.trim();
    if (!/^-?\d+$/u.test(trimmed)) {
      throw new Error(`Invalid value '${raw}' for ${flagName}: expected an integer.`);
    }
    return Number.parseInt(trimmed, 10);
  };

  secretHelperCmd
    .command('list')
    .description('List registered external credential helpers')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const helpers = app.listCredentialHelpers();
        const senvOverridden = helpers.some((h) => h.scheme === 'senv');
        if (opts.json) {
          printJson({
            helpers,
            builtInDefaults: [
              {
                scheme: 'senv',
                active: !senvOverridden,
                status: senvOverridden ? 'overridden' : 'built-in',
              },
            ],
          });
          return;
        }
        if (helpers.length > 0) {
          process.stdout.write(
            `${renderTable(
              ['Scheme', 'Command', 'Args', 'Timeout', 'TTL', 'Neg TTL', 'Enabled'],
              helpers.map((h) => [
                h.scheme,
                h.command,
                h.args.join(' '),
                `${h.timeoutMs}ms`,
                h.ttlMs === 0 ? 'off' : `${h.ttlMs}ms`,
                h.negativeTtlMs === 0 ? 'off' : `${h.negativeTtlMs}ms`,
                h.enabled ? 'yes' : 'no',
              ]),
            )}\n`,
          );
        } else {
          process.stdout.write(
            `${fmt.dim('(No custom credential helpers configured — add one via `orc secret helper add <scheme> --command <bin> -- <args...>`)')}\n`,
          );
        }
        process.stdout.write(
          `${fmt.dim(
            senvOverridden
              ? "Built-in default 'senv:' resolver: overridden by registered 'senv' helper."
              : "Built-in default 'senv:' resolver: active (async, TTL 300000ms, negative cache 15000ms).",
          )}\n`,
        );
      });
    });

  secretHelperCmd
    .command('add <scheme> [passthroughArgs...]')
    .description('Add or update an external exec credential helper for <scheme>:<payload>')
    .requiredOption('--command <bin>', 'Executable name or path (invoked directly with shell: false)')
    .option(
      '--arg <value>',
      'Repeatable argument template (supports {ref}, {scheme}, {payload}, {group}, {key})',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option('--args-json <json>', 'JSON array of argument templates (mutually exclusive with --arg / --)')
    .option('--timeout-ms <ms>', 'Execution timeout in milliseconds (500..30000, default 5000)')
    .option('--ttl-ms <ms>', 'Positive cache TTL in milliseconds (0 to disable, or 1000..3600000, default 300000)')
    .option(
      '--negative-ttl-ms <ms>',
      'Negative circuit-breaker TTL in milliseconds (0 to disable, or 1000..300000, default 15000)',
    )
    .option('--disabled', 'Register helper in disabled state (blocks fallback to local secrets.json)')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (scheme: string, passthroughArgs: string[], opts) => {
      await withApp(async (app) => {
        const repeatedArgs: string[] = Array.isArray(opts.arg) ? opts.arg : [];
        const trailingArgs: string[] = Array.isArray(passthroughArgs) ? passthroughArgs : [];

        let args: string[];
        if (opts.argsJson !== undefined) {
          if (repeatedArgs.length > 0 || trailingArgs.length > 0) {
            throw new Error(
              "Cannot combine '--args-json' with '--arg' or trailing '-- <args...>' arguments.",
            );
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(String(opts.argsJson));
          } catch (err) {
            throw new Error(
              `Invalid JSON for '--args-json': ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
            throw new Error("'--args-json' must be a JSON array of strings.");
          }
          args = parsed;
        } else {
          args = [...repeatedArgs, ...trailingArgs];
        }

        const timeoutMs =
          opts.timeoutMs !== undefined
            ? parseStrictIntegerFlag(String(opts.timeoutMs), '--timeout-ms')
            : undefined;
        const ttlMs =
          opts.ttlMs !== undefined
            ? parseStrictIntegerFlag(String(opts.ttlMs), '--ttl-ms')
            : undefined;
        const negativeTtlMs =
          opts.negativeTtlMs !== undefined
            ? parseStrictIntegerFlag(String(opts.negativeTtlMs), '--negative-ttl-ms')
            : undefined;

        const existing = app
          .listCredentialHelpers()
          .find((h) => h.scheme === scheme.trim().toLowerCase());
        const changes: ConfigChangeItem[] = [
          { field: 'command', before: existing?.command ?? '(new)', after: String(opts.command) },
          { field: 'args', after: args.length > 0 ? args.join(' ') : '(none)' },
          { field: 'enabled', before: existing ? String(existing.enabled) : '(new)', after: String(!opts.disabled) },
        ];
        if (timeoutMs !== undefined) changes.push({ field: 'timeoutMs', after: String(timeoutMs) });
        if (ttlMs !== undefined) changes.push({ field: 'ttlMs', after: String(ttlMs) });
        if (negativeTtlMs !== undefined) {
          changes.push({ field: 'negativeTtlMs', after: String(negativeTtlMs) });
        }
        if (!(await confirmConfig({ action: 'secret helper add', target: scheme, changes }, opts))) {
          return;
        }

        const saved = app.upsertCredentialHelper({
          scheme,
          command: String(opts.command),
          args,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(ttlMs !== undefined ? { ttlMs } : {}),
          ...(negativeTtlMs !== undefined ? { negativeTtlMs } : {}),
          enabled: !opts.disabled,
        });

        if (opts.json) {
          printJson(saved);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved credential helper '${saved.scheme}'`)} -> ${saved.command}${saved.args.length > 0 ? ` ${saved.args.join(' ')}` : ''} (timeout=${saved.timeoutMs}ms, ttl=${saved.ttlMs}ms, negTtl=${saved.negativeTtlMs}ms, enabled=${saved.enabled ? 'yes' : 'no'})\n`,
        );
      });
    });

  secretHelperCmd
    .command('remove <scheme>')
    .alias('rm')
    .description('Remove a registered credential helper')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (scheme: string, opts) => {
      await withApp(async (app) => {
        const normalized = scheme.trim().toLowerCase();
        const existing = app.listCredentialHelpers().find((h) => h.scheme === normalized);
        if (
          !(await confirmConfig(
            {
              action: 'secret helper remove',
              target: normalized,
              danger: true,
              changes: [
                {
                  field: 'credentialHelper',
                  before: existing ? existing.command : '(not found)',
                  after: '(removed)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const removed = app.removeCredentialHelper(normalized);
        if (opts.json) {
          printJson({ scheme: normalized, removed });
          return;
        }
        process.stdout.write(
          `${removed ? fmt.green(`Removed credential helper '${normalized}'`) : fmt.yellow(`Credential helper '${normalized}' not found`)}\n`,
        );
      });
    });

  secretHelperCmd
    .command('test <secretRef>')
    .description('Test resolving <scheme>:<payload> without printing plaintext secret values')
    .option('--json', 'Output JSON')
    .action(async (secretRef: string, opts) => {
      await withApp(async (app) => {
        const result = await app.testCredentialHelper(secretRef);
        if (!result.ok) {
          process.exitCode = 1;
        }
        if (opts.json) {
          printJson(result);
          return;
        }
        if (result.ok) {
          process.stdout.write(
            `${fmt.green('OK')} scheme=${result.scheme} length=${result.length ?? 0} latency=${result.latencyMs}ms\n`,
          );
        } else {
          process.stdout.write(
            `${fmt.red('FAIL')} scheme=${result.scheme || '(none)'} latency=${result.latencyMs}ms error=${result.error ?? 'Unknown error'}\n`,
          );
        }
      });
    });

  // ---- capability ----
  const capabilityCmd = program
    .command('capability')
    .description('Manage capability bindings and inspect or append local ledger events');

  const capabilityBindingsCmd = capabilityCmd
    .command('bindings')
    .description('Inspect or manage per-domain capability bindings');

  const collectCsvOrRepeated = (val: string, prev: string[]): string[] => {
    const parts = val
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    return [...prev, ...parts];
  };

  capabilityBindingsCmd
    .command('list')
    .description('List configured capability bindings')
    .option('-d, --domain <slug>', 'Filter by domain slug')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const items = app.capabilities.listDomainBindings(
          opts.domain ? String(opts.domain) : undefined,
        );
        if (opts.json) {
          printJson({
            version: app.capabilities.getBindingsConfig().version,
            adapters: app.capabilities.listLedgerAdapters(),
            items,
          });
          return;
        }
        if (items.length === 0) {
          process.stdout.write(
            `${fmt.dim('(No capability bindings configured — add one via `orc capability bindings set --domain <slug> --entity <entity>`)')}\n`,
          );
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Domain', 'Slot', 'Contract', 'Target', 'Enabled', 'Entities', 'Operations', 'Version'],
            items.flatMap((entry) => {
              const rows: string[][] = [];
              if (entry.bindings.ledger) {
                const b = entry.bindings.ledger;
                const ops =
                  b.operations ?? (b.tools ? Object.keys(b.tools) : []);
                rows.push([
                  entry.domain,
                  'ledger',
                  b.contract,
                  b.provider ?? (b.profileId ? `profile:${b.profileId}` : '-'),
                  b.enabled === false ? 'no' : 'yes',
                  b.entities.join(', ') || '-',
                  ops.join(', ') || '-',
                  entry.ledgerBindingVersion ?? '-',
                ]);
              }
              if (entry.bindings.knowledge) {
                const kb = entry.bindings.knowledge;
                rows.push([
                  entry.domain,
                  'knowledge',
                  'knowledge',
                  kb.sourceId,
                  kb.enabled === false ? 'no' : 'yes',
                  `read=[${kb.readSpaces.join(',')}] write=[${kb.writeSpaces.join(',')}]`,
                  kb.writeSpaces.length > 0 ? 'read,write' : 'read',
                  entry.knowledgeBindingVersion ?? '-',
                ]);
              }
              if (entry.bindings.tracker) {
                const tr = entry.bindings.tracker;
                const ops = tr.operations ?? (tr.tools ? Object.keys(tr.tools) : []);
                rows.push([
                  entry.domain,
                  'tracker',
                  tr.contract,
                  tr.provider ?? (tr.profileId ? `profile:${tr.profileId}` : '-'),
                  tr.enabled === false ? 'no' : 'yes',
                  tr.projects.join(', ') || '-',
                  ops.join(', ') || '-',
                  entry.trackerBindingVersion ?? '-',
                ]);
              }
              return rows;
            }),
          )}\n`,
        );
      });
    });

  capabilityBindingsCmd
    .command('set')
    .description('Create or update a domain ledger capability binding')
    .option('-d, --domain <slug>', 'Target domain slug (defaults to active domain)')
    .option(
      '-e, --entity <name>',
      'Allowlisted ledger entity (repeatable or comma-separated)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--provider <id>', 'Ledger provider ID (defaults to local-sqlite when --profile-id is omitted)')
    .option('--profile-id <id>', 'Trusted external MCP profile ID')
    .option(
      '--tool <mapping>',
      'Operation-to-tool mapping <op=toolName> for MCP profile bindings (repeatable)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--contract <id>', 'Capability contract identifier', DEFAULT_LEDGER_CONTRACT)
    .option(
      '--op <operation>',
      'Allowed ledger operation (repeatable or comma-separated; defaults to ledger.get,ledger.history,ledger.append or mapped tools)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--disabled', 'Save binding in disabled state')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { LOCAL_SQLITE_LEDGER_PROVIDER_ID } = await loadCapabilityService();
      const { LEDGER_V1_OPERATIONS } = await loadCapabilityLedger();
      const { LEDGER_V1_CONTRACT } = await loadCapabilityContracts();
      await withApp(async (app) => {
        const domainSlug = opts.domain
          ? String(opts.domain).trim()
          : app.domains.resolve().slug;
        const entities: string[] = Array.isArray(opts.entity) ? opts.entity : [];
        const rawOps: string[] = Array.isArray(opts.op) ? opts.op : [];
        const rawTools: string[] = Array.isArray(opts.tool) ? opts.tool : [];
        const tools: Record<string, string> = {};
        for (const item of rawTools) {
          const idx = item.indexOf('=');
          if (idx <= 0) {
            throw new Error(`Invalid --tool mapping '${item}'. Expected '<op>=<toolName>'.`);
          }
          tools[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
        }
        const hasTools = Object.keys(tools).length > 0;
        const profileId = opts.profileId ? String(opts.profileId).trim() : undefined;
        const provider = opts.provider
          ? String(opts.provider).trim()
          : profileId
            ? undefined
            : LOCAL_SQLITE_LEDGER_PROVIDER_ID;
        const operations =
          rawOps.length > 0 ? rawOps : hasTools ? undefined : [...LEDGER_V1_OPERATIONS];

        if (
          !(await confirmConfig(
            {
              action: 'capability bindings set',
              target: `${domainSlug} (ledger)`,
              changes: [
                { field: 'contract', after: String(opts.contract ?? LEDGER_V1_CONTRACT) },
                { field: 'target', after: provider ?? `profile:${profileId ?? '-'}` },
                { field: 'entities', after: entities.join(', ') || '(none)' },
                ...(operations ? [{ field: 'operations', after: operations.join(', ') }] : []),
                { field: 'enabled', after: String(!opts.disabled) },
              ],
            },
            opts,
          ))
        ) {
          return;
        }

        const saved = app.capabilities.setLedgerBinding(domainSlug, {
          contract: String(opts.contract ?? LEDGER_V1_CONTRACT),
          ...(provider ? { provider } : {}),
          ...(profileId ? { profileId } : {}),
          ...(opts.disabled ? { enabled: false } : { enabled: true }),
          entities,
          ...(operations ? { operations } : {}),
          ...(hasTools ? { tools } : {}),
        });

        if (opts.json) {
          printJson(saved);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved ledger binding for domain '${saved.domain}'`)} (${saved.binding.contract} · target=${saved.binding.provider ?? `profile:${saved.binding.profileId ?? '-'}`} · entities=[${saved.binding.entities.join(', ')}] · version=${saved.bindingVersion})\n`,
        );
      });
    });

  capabilityBindingsCmd
    .command('set-knowledge')
    .description('Create or update a domain knowledge capability binding (sourceId, readSpaces, writeSpaces)')
    .option('-d, --domain <slug>', 'Target domain slug (defaults to active domain)')
    .requiredOption('--source <id>', 'Bound knowledge source ID')
    .option(
      '--read-space <space>',
      'Allowed readable space (repeatable or comma-separated)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option(
      '--write-space <space>',
      'Allowed writable space (repeatable or comma-separated; omit for read-only)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--disabled', 'Save binding in disabled state')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const domainSlug = opts.domain
          ? String(opts.domain).trim()
          : app.domains.resolve().slug;
        const readSpaces: string[] = Array.isArray(opts.readSpace) ? opts.readSpace : [];
        const writeSpaces: string[] = Array.isArray(opts.writeSpace) ? opts.writeSpace : [];
        if (
          !(await confirmConfig(
            {
              action: 'capability bindings set-knowledge',
              target: `${domainSlug} (knowledge)`,
              changes: [
                { field: 'sourceId', after: String(opts.source) },
                { field: 'readSpaces', after: readSpaces.join(', ') || '(none)' },
                { field: 'writeSpaces', after: writeSpaces.join(', ') || '(read-only)' },
                { field: 'enabled', after: String(!opts.disabled) },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const saved = app.capabilities.setKnowledgeBinding(domainSlug, {
          sourceId: String(opts.source),
          readSpaces,
          writeSpaces,
          enabled: !opts.disabled,
        });
        if (opts.json) {
          printJson(saved);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved knowledge binding for domain '${saved.domain}'`)} (source=${saved.binding.sourceId} · readSpaces=[${saved.binding.readSpaces.join(', ')}] · writeSpaces=[${saved.binding.writeSpaces.join(', ')}] · version=${saved.bindingVersion})\n`,
        );
      });
    });

  capabilityBindingsCmd
    .command('set-tracker')
    .description('Create or update a domain tracker/v1 capability binding')
    .option('-d, --domain <slug>', 'Target domain slug (defaults to active domain)')
    .option(
      '-p, --project <name>',
      'Allowlisted tracker project (repeatable or comma-separated)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--provider <id>', 'Tracker provider ID')
    .option('--profile-id <id>', 'Trusted external MCP profile ID')
    .option(
      '--tool <mapping>',
      'Operation-to-tool mapping <op=toolName> for MCP profile bindings (repeatable)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option(
      '--op <operation>',
      'Allowed tracker operation (repeatable or comma-separated)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--conditional-update', 'Declare backend supports conditional updates for tracker.update')
    .option('--disabled', 'Save binding in disabled state')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { TRACKER_V1_OPERATIONS } = await loadCapabilityTracker();
      const { TRACKER_V1_CONTRACT } = await loadCapabilityContracts();
      await withApp(async (app) => {
        const domainSlug = opts.domain
          ? String(opts.domain).trim()
          : app.domains.resolve().slug;
        const projects: string[] = Array.isArray(opts.project) ? opts.project : [];
        const rawOps: string[] = Array.isArray(opts.op) ? opts.op : [];
        const rawTools: string[] = Array.isArray(opts.tool) ? opts.tool : [];
        const tools: Record<string, string> = {};
        for (const item of rawTools) {
          const idx = item.indexOf('=');
          if (idx <= 0) {
            throw new Error(`Invalid --tool mapping '${item}'. Expected '<op>=<toolName>'.`);
          }
          tools[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
        }
        const hasTools = Object.keys(tools).length > 0;
        const operations =
          rawOps.length > 0
            ? rawOps
            : hasTools
              ? undefined
              : opts.conditionalUpdate
                ? [...TRACKER_V1_OPERATIONS]
                : ['tracker.get', 'tracker.create'];
        if (
          !(await confirmConfig(
            {
              action: 'capability bindings set-tracker',
              target: `${domainSlug} (tracker)`,
              changes: [
                { field: 'contract', after: TRACKER_V1_CONTRACT },
                {
                  field: 'target',
                  after: opts.provider
                    ? String(opts.provider).trim()
                    : `profile:${opts.profileId ? String(opts.profileId).trim() : '-'}`,
                },
                { field: 'projects', after: projects.join(', ') || '(none)' },
                ...(operations ? [{ field: 'operations', after: operations.join(', ') }] : []),
                { field: 'enabled', after: String(!opts.disabled) },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const saved = app.capabilities.setTrackerBinding(domainSlug, {
          contract: TRACKER_V1_CONTRACT,
          ...(opts.provider ? { provider: String(opts.provider).trim() } : {}),
          ...(opts.profileId ? { profileId: String(opts.profileId).trim() } : {}),
          enabled: !opts.disabled,
          projects,
          ...(operations ? { operations } : {}),
          ...(hasTools ? { tools } : {}),
          ...(opts.conditionalUpdate ? { supportsConditionalUpdate: true } : {}),
        });
        if (opts.json) {
          printJson(saved);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved tracker binding for domain '${saved.domain}'`)} (${saved.binding.contract} · target=${saved.binding.provider ?? `profile:${saved.binding.profileId ?? '-'}`} · projects=[${saved.binding.projects.join(', ')}] · version=${saved.bindingVersion})\n`,
        );
      });
    });

  capabilityBindingsCmd
    .command('remove')
    .alias('rm')
    .description('Remove the ledger capability binding for a domain (preserves other slots)')
    .option('-d, --domain <slug>', 'Target domain slug (defaults to active domain)')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const domainSlug = opts.domain
          ? String(opts.domain).trim().toLowerCase()
          : app.domains.resolve().slug;
        if (
          !(await confirmConfig(
            {
              action: 'capability bindings remove',
              target: `${domainSlug} (ledger)`,
              danger: true,
              changes: [{ field: 'ledgerBinding', after: '(removed)' }],
            },
            opts,
          ))
        ) {
          return;
        }
        const removed = app.capabilities.removeLedgerBinding(domainSlug);
        if (opts.json) {
          printJson({ domain: domainSlug, removed });
          return;
        }
        process.stdout.write(
          `${removed ? fmt.green(`Removed ledger binding for domain '${domainSlug}'`) : fmt.yellow(`No ledger binding found for domain '${domainSlug}'`)}\n`,
        );
      });
    });

  const capabilityLedgerCmd = capabilityCmd
    .command('ledger')
    .description('Query or append events in a bound ledger/v1 capability');

  const capabilityTrackerCmd = capabilityCmd
    .command('tracker')
    .description('Inspect external tracker/v1 issues, many-to-one links, and cross-machine resume');

  capabilityTrackerCmd
    .command('get <ref>')
    .description('Read a bound external tracker issue by external ref or scoped ref (trk1_...)')
    .option('-d, --domain <slug>', 'Target domain slug (defaults to active domain)')
    .option('--json', 'Output JSON')
    .action(async (ref: string, opts) => {
      await withApp(async (app) => {
        const isScoped = ref.trim().startsWith('trk1_');
        const domainSlug = opts.domain
          ? String(opts.domain).trim()
          : isScoped
            ? undefined
            : app.domains.resolve().slug;
        const result = await app.capabilities.trackerGet({
          ...(domainSlug ? { domain: domainSlug } : {}),
          ...(isScoped ? { scopedRef: ref } : { ref }),
          role: 'operator',
        });
        if (!result.ok) process.exitCode = 1;
        if (opts.json) {
          printJson(result);
          return;
        }
        if (!result.ok) {
          process.stderr.write(
            `${fmt.yellow(`tracker.get [${result.reason}]`)} ref=${result.ref}${result.detail ? ` — ${result.detail}` : ''}\n`,
          );
          return;
        }
        const i = result.issue;
        process.stdout.write(
          `${fmt.bold(i.ref)} [${i.project}] status=${i.status} rev=${i.revision}\n` +
            `  title: ${i.title}\n` +
            `  scopedRef: ${i.scopedRef}\n`,
        );
      });
    });

  capabilityTrackerCmd
    .command('links')
    .description('List local execution attempts linked to external tracker references')
    .option('-d, --domain <slug>', 'Filter by domain slug')
    .option('--session <workSessionId>', 'Filter by WorkSession ID')
    .option('--scoped-ref <ref>', 'Filter by scoped tracker reference (trk1_...)')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const links = app.capabilities.listTrackerLinks({
          ...(opts.domain ? { domain: String(opts.domain) } : {}),
          ...(opts.session ? { workSessionId: String(opts.session) } : {}),
          ...(opts.scopedRef ? { scopedRef: String(opts.scopedRef) } : {}),
        });
        if (opts.json) {
          printJson({ links });
          return;
        }
        if (links.length === 0) {
          process.stdout.write(`${fmt.dim('(No tracker links found)')}\n`);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Ref', 'Project', 'Session', 'Attempt', 'Machine', 'Status', 'Rev'],
            links.map((l) => [
              l.externalRef,
              l.project,
              l.sessionCode ?? l.workSessionId,
              l.attemptId,
              l.machineId ?? '-',
              l.lastKnownStatus ?? '-',
              l.lastKnownRevision ?? '-',
            ]),
          )}\n`,
        );
      });
    });

  capabilityTrackerCmd
    .command('resume <scopedRef>')
    .description('Resume/link a local WorkSession from a portable scoped tracker reference (trk1_...)')
    .requiredOption('--session <workSessionId>', 'Local WorkSession ID to link')
    .option('--attempt <id>', 'Execution attempt identifier')
    .option('--machine <id>', 'Machine identifier')
    .option('--json', 'Output JSON')
    .action(async (scopedRef: string, opts) => {
      await withApp(async (app) => {
        const res = await app.capabilities.resumeFromScopedTrackerRef({
          scopedRef,
          workSessionId: String(opts.session),
          ...(opts.attempt ? { attemptId: String(opts.attempt) } : {}),
          ...(opts.machine ? { machineId: String(opts.machine) } : {}),
        });
        if (!res.ok) process.exitCode = 1;
        if (opts.json) {
          printJson(res);
          return;
        }
        if (!res.ok) {
          process.stderr.write(`${fmt.yellow(`tracker.resume [${res.reason}]`)} ${res.detail}\n`);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Linked ${res.issue.ref}`)} (status=${res.issue.status} rev=${res.issue.revision}) -> session=${res.link.workSessionId} attempt=${res.link.attemptId}\n`,
        );
      });
    });

  const capabilityIntentsCmd = capabilityCmd
    .command('intents')
    .description('Inspect or reconcile durable capability write intents');

  capabilityIntentsCmd
    .command('list')
    .description('List durable capability write intents and their delivery/reconciliation state')
    .option('-d, --domain <slug>', 'Filter by domain slug')
    .option('--session <workSessionId>', 'Filter by WorkSession ID')
    .option('--status <status>', 'Filter by status (prepared|approved|dispatched|pending|applied|conflict|unresolved|rejected|cancelled)')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const items = app.capabilities.listWriteIntents({
          ...(opts.domain ? { domain: String(opts.domain) } : {}),
          ...(opts.session ? { workSessionId: String(opts.session) } : {}),
          ...(opts.status ? { status: String(opts.status) as never } : {}),
        });
        if (opts.json) {
          printJson({ items });
          return;
        }
        if (items.length === 0) {
          process.stdout.write(`${fmt.dim('(No capability write intents found)')}\n`);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Intent', 'Domain', 'Target', 'OperationId', 'Status', 'Receipt / Job', 'Required', 'Error'],
            items.map((item) => [
              item.intentId,
              item.domain,
              item.destination,
              item.operationId,
              item.status,
              item.receipt ?? (item.jobRef ? `job:${item.jobRef}` : '-'),
              item.requiredForCloseout ? 'yes' : 'no',
              item.lastError ? item.lastError.slice(0, 60) : '-',
            ]),
          )}\n`,
        );
      });
    });

  capabilityIntentsCmd
    .command('reconcile')
    .description('Reconcile approved, dispatched, or pending durable capability write intents')
    .option('-d, --domain <slug>', 'Filter by domain slug')
    .option('--session <workSessionId>', 'Filter by WorkSession ID')
    .option('--intent <intentId>', 'Reconcile a specific write intent ID')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const res = await app.capabilities.reconcilePendingIntents({
          ...(opts.domain ? { domain: String(opts.domain) } : {}),
          ...(opts.session ? { workSessionId: String(opts.session) } : {}),
          ...(opts.intent ? { intentId: String(opts.intent) } : {}),
        });
        if (opts.json) {
          printJson(res);
          return;
        }
        if (res.checked === 0) {
          process.stdout.write(`${fmt.dim('No pending or uncertain capability write intents to reconcile.')}\n`);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Intent', 'From', 'To', 'Action', 'Receipt / Job', 'Detail'],
            res.results.map((r) => [
              r.intentId,
              r.previousStatus,
              r.finalStatus,
              r.action,
              r.intent.receipt ?? (r.intent.jobRef ? `job:${r.intent.jobRef}` : '-'),
              r.detail ? r.detail.slice(0, 70) : '-',
            ]),
          )}\n`,
        );
      });
    });

  capabilityLedgerCmd
    .command('get <entity>')
    .description('Read the current bounded view of a bound ledger entity')
    .option('-d, --domain <slug>', 'Target domain slug (defaults to active domain)')
    .option('--json', 'Output JSON')
    .action(async (entity: string, opts) => {
      await withApp(async (app) => {
        const domainSlug = opts.domain
          ? String(opts.domain).trim()
          : app.domains.resolve().slug;
        const result = await app.capabilities.ledgerGet({
          domain: domainSlug,
          entity,
          role: 'operator',
        });
        if (!result.ok) {
          process.exitCode = 1;
        }
        if (opts.json) {
          printJson(result);
          return;
        }
        if (!result.ok) {
          process.stderr.write(
            `${fmt.yellow(`ledger.get [${result.reason}]`)} entity=${result.entity}${result.detail ? ` — ${result.detail}` : ''}\n`,
          );
          return;
        }
        const e = result.entity;
        process.stdout.write(
          [
            `${fmt.green(e.entity)} (rev=${e.revision}, events=${e.eventCount}, provider=${e.scope.provider})`,
            `  latestReceipt:  ${e.latestReceipt}`,
            `  latestEventId:  ${e.latestEventId}`,
            `  occurredAt:     ${e.latestOccurredAt}`,
            `  evidenceRef:    ${e.latestEvidenceRef}`,
            ...(e.latestCorrects ? [`  corrects:       ${e.latestCorrects}`] : []),
            `  summary:        ${e.latestSummary}`,
          ].join('\n') + '\n',
        );
      });
    });

  capabilityLedgerCmd
    .command('history <entity>')
    .description('Page through append-only events for a bound ledger entity')
    .option('-d, --domain <slug>', 'Target domain slug (defaults to active domain)')
    .option('--cursor <cursor>', 'Opaque pagination cursor from a previous history call')
    .option('--limit <n>', 'Maximum events to return (1..200)', String(DEFAULT_LEDGER_HISTORY_LIMIT))
    .option('--json', 'Output JSON')
    .action(async (entity: string, opts) => {
      const { LEDGER_DEFAULT_HISTORY_LIMIT } = await loadCapabilityLedger();
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const domainSlug = opts.domain
          ? String(opts.domain).trim()
          : app.domains.resolve().slug;
        const limit = parseStrictIntegerFlag(
          String(opts.limit ?? LEDGER_DEFAULT_HISTORY_LIMIT),
          '--limit',
        );
        const result = await app.capabilities.ledgerHistory({
          domain: domainSlug,
          entity,
          limit,
          ...(opts.cursor ? { cursor: String(opts.cursor) } : {}),
          role: 'operator',
        });
        if (!result.ok) {
          process.exitCode = 1;
        }
        if (opts.json) {
          printJson(result);
          return;
        }
        if (!result.ok) {
          process.stderr.write(
            `${fmt.yellow(`ledger.history [${result.reason}]`)} entity=${result.entity}${result.detail ? ` — ${result.detail}` : ''}\n`,
          );
          return;
        }
        if (result.events.length === 0) {
          process.stdout.write(`${fmt.dim(`(No events recorded for '${result.entity}')`)}\n`);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Seq', 'Receipt', 'Event ID', 'Occurred At', 'Corrects', 'Evidence', 'Summary'],
            result.events.map((ev) => [
              String(ev.seq),
              ev.receipt,
              ev.eventId,
              ev.occurredAt,
              ev.corrects ?? '-',
              ev.evidenceRef,
              ev.summary,
            ]),
          )}\n`,
        );
        if (result.hasMore && result.nextCursor) {
          process.stdout.write(`${fmt.dim(`nextCursor: ${result.nextCursor}`)}\n`);
        }
      });
    });

  capabilityLedgerCmd
    .command('append <entity>')
    .description('Append a verified event (or correction) to a bound ledger entity')
    .option('-d, --domain <slug>', 'Target domain slug (defaults to active domain)')
    .requiredOption('--event-id <id>', 'Unique event identifier within domain + binding')
    .requiredOption('--summary <text>', 'Concise event summary (redacted, no secrets)')
    .requiredOption('--evidence-ref <ref>', 'Opaque evidence reference')
    .option('--occurred-at <iso>', 'ISO-8601 UTC/offset timestamp (defaults to now)')
    .option('--corrects <receipt>', 'Optional earlier receipt this event corrects')
    .option('--operation-id <id>', 'Optional stable idempotency key across retries')
    .option('--json', 'Output JSON')
    .action(async (entity: string, opts) => {
      await withApp(async (app) => {
        const domainSlug = opts.domain
          ? String(opts.domain).trim()
          : app.domains.resolve().slug;
        const occurredAt = opts.occurredAt
          ? String(opts.occurredAt)
          : new Date().toISOString();
        const result = await app.capabilities.ledgerAppend({
          domain: domainSlug,
          entity,
          eventId: String(opts.eventId),
          occurredAt,
          summary: String(opts.summary),
          evidenceRef: String(opts.evidenceRef),
          ...(opts.corrects ? { corrects: String(opts.corrects) } : {}),
          ...(opts.operationId ? { operationId: String(opts.operationId) } : {}),
          role: 'operator',
        });
        if (result.state !== 'applied' && result.state !== 'pending') {
          process.exitCode = 1;
        }
        if (opts.json) {
          printJson(result);
          return;
        }
        if (result.state === 'applied') {
          process.stdout.write(
            `${fmt.green('APPLIED')} receipt=${result.receipt}${result.revision ? ` revision=${result.revision}` : ''}\n`,
          );
        } else if (result.state === 'conflict') {
          process.stderr.write(
            `${fmt.red('CONFLICT')}${result.currentRevision ? ` currentRevision=${result.currentRevision}` : ''}${result.detail ? ` — ${result.detail}` : ''}\n`,
          );
        } else if (result.state === 'rejected') {
          process.stderr.write(
            `${fmt.red(`REJECTED [${result.reason}]`)}${result.detail ? ` — ${result.detail}` : ''}\n`,
          );
        } else if (result.state === 'pending') {
          process.stdout.write(`${fmt.yellow('PENDING')} jobRef=${result.jobRef}\n`);
        } else {
          process.stderr.write(
            `${fmt.yellow('UNKNOWN')} correlationId=${result.correlationId}${result.detail ? ` — ${result.detail}` : ''}\n`,
          );
        }
      });
    });

  // ---- mcp (External MCP Client Proxy) ----
  const mcpCmd = program
    .command('mcp')
    .description('Manage external MCP client proxy servers, tool allowlists, and curated profiles');

  mcpCmd
    .command('list')
    .description('List configured external MCP servers and profiles')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const cfg = app.getExternalMcpConfig();
        if (opts.json) {
          printJson(cfg);
          return;
        }
        if (cfg.servers.length === 0) {
          process.stdout.write(
            `${fmt.dim('(No external MCP servers configured — add one via `orc mcp add <id> --transport stdio|http ...`)')}\n`,
          );
        } else {
          process.stdout.write(
            `${renderTable(
              ['ID', 'Transport', 'Target', 'Enabled', 'Allowlist', 'Domains', 'Timeout'],
              cfg.servers.map((s) => [
                s.id,
                s.transport,
                s.transport === 'stdio' ? `${s.command ?? ''} ${(s.args ?? []).join(' ')}`.trim() : (s.url ?? '-'),
                s.enabled ? 'yes' : 'no',
                s.allowTools.length > 0 ? s.allowTools.join(', ') : '(none: deny-by-default)',
                s.domains?.join(', ') || '*',
                `${s.timeoutMs}ms`,
              ]),
            )}\n`,
          );
        }
        if (cfg.profiles.length > 0) {
          process.stdout.write(
            `\n${renderTable(
              ['Profile', 'Enabled', 'Servers / Tools', 'Domains'],
              cfg.profiles.map((p) => [
                p.id,
                p.enabled ? 'yes' : 'no',
                Object.entries(p.serverTools)
                  .map(([sid, tools]) => `${sid}:[${tools.join(',')}]`)
                  .join('; ') || '-',
                p.domains?.join(', ') || '*',
              ]),
            )}\n`,
          );
        }
      });
    });

  mcpCmd
    .command('add <id> [passthroughArgs...]')
    .description('Add or update an external MCP server (stored in user-global ~/.orc/orc.db)')
    .requiredOption('--transport <kind>', 'Transport kind: stdio | http')
    .option('--command <bin>', 'Executable path/name for stdio transport (shell: false)')
    .option(
      '--arg <value>',
      'Repeatable stdio argument',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option('--url <url>', 'Endpoint URL for Streamable HTTP transport')
    .option('--api-key-env <var>', 'Environment variable holding bearer/API token (http)')
    .option('--secret-ref <ref>', 'Secret reference resolved via async SecretStore (http)')
    .option('--auth-header <name>', 'HTTP auth header name (default Authorization)')
    .option('--auth-scheme <scheme>', 'HTTP auth scheme prefix (default Bearer)')
    .option('--ca-cert <path>', 'Custom Root CA PEM path (merged with tls.rootCertificates)')
    .option('--ca-cert-env <var>', 'Env var holding custom Root CA PEM path')
    .option(
      '--allow-tool <name>',
      'Explicitly allowlisted tool name (repeatable/csv; empty = 0 tools exposed)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option(
      '--deny-tool <name>',
      'Explicitly denied tool name (repeatable/csv)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option(
      '--force-destructive <name>',
      'Force tool to require per-call dangerGuard confirmation (repeatable/csv)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--no-allow-readonly', 'Treat even readOnlyHint tools as side_effect')
    .option(
      '-d, --domain <slug>',
      'Restrict server to domain slug(s) (repeatable/csv)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--global', 'Expose this MCP server to all domains')
    .option('--timeout-ms <ms>', 'Request timeout in ms (500..120000, default 15000)')
    .option('--disabled', 'Save server in disabled state')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, passthroughArgs: string[], opts) => {
      await withApp(async (app) => {
        const registryScope = resolveRegistryScopeGuard({
          domains: Array.isArray(opts.domain) ? (opts.domain as string[]) : [],
          global: Boolean(opts.global),
        });
        const transportRaw = String(opts.transport).trim().toLowerCase();
        if (transportRaw !== 'stdio' && transportRaw !== 'http') {
          throw new Error(`Invalid transport '${opts.transport}'. Expected 'stdio' or 'http'.`);
        }
        const transport: ExternalMcpTransportKind = transportRaw;
        const args = [
          ...(Array.isArray(opts.arg) ? (opts.arg as string[]) : []),
          ...(Array.isArray(passthroughArgs) ? passthroughArgs : []),
        ];
        const timeoutMs =
          opts.timeoutMs !== undefined
            ? parseStrictIntegerFlag(String(opts.timeoutMs), '--timeout-ms')
            : undefined;
        const existing = app
          .getExternalMcpConfig()
          .servers.find((s) => s.id === id.trim().toLowerCase());
        const allowTools: string[] = Array.isArray(opts.allowTool) ? (opts.allowTool as string[]) : [];
        const changes: ConfigChangeItem[] = [
          { field: 'transport', before: existing?.transport ?? '(new)', after: transport },
          ...(opts.command ? [{ field: 'command', after: String(opts.command) }] : []),
          ...(opts.url ? [{ field: 'url', after: String(opts.url) }] : []),
          { field: 'allowTools', after: allowTools.length > 0 ? allowTools.join(', ') : '(none)' },
          {
            field: 'enabled',
            before: existing ? String(existing.enabled) : '(new)',
            after: String(!opts.disabled),
          },
        ];
        if (!(await confirmConfig({ action: 'mcp add', target: id, changes }, opts))) {
          return;
        }

        const saved = await app.upsertExternalMcpServer({
          id,
          transport,
          enabled: !opts.disabled,
          ...(opts.command ? { command: String(opts.command) } : {}),
          ...(transport === 'stdio' ? { args } : {}),
          ...(opts.url ? { url: String(opts.url) } : {}),
          ...(opts.apiKeyEnv ? { apiKeyEnv: String(opts.apiKeyEnv) } : {}),
          ...(opts.secretRef ? { secretRef: String(opts.secretRef) } : {}),
          ...(opts.authHeader ? { authHeader: String(opts.authHeader) } : {}),
          ...(opts.authScheme !== undefined ? { authScheme: String(opts.authScheme) } : {}),
          ...(opts.caCert ? { caCertPath: String(opts.caCert) } : {}),
          ...(opts.caCertEnv ? { caCertEnv: String(opts.caCertEnv) } : {}),
          allowTools: Array.isArray(opts.allowTool) ? (opts.allowTool as string[]) : [],
          ...(Array.isArray(opts.denyTool) && opts.denyTool.length > 0
            ? { denyTools: opts.denyTool as string[] }
            : {}),
          ...(Array.isArray(opts.forceDestructive) && opts.forceDestructive.length > 0
            ? { forceDestructiveTools: opts.forceDestructive as string[] }
            : {}),
          ...(opts.allowReadonly === false ? { allowReadonlyTools: false } : {}),
          ...(registryScope.domains && registryScope.domains.length > 0
            ? { domains: [...registryScope.domains] }
            : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });

        if (opts.json) {
          printJson({ ...saved, scope: registryScope.scopeLabel });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved external MCP server '${saved.id}'`)} (${saved.transport}, allowTools=${saved.allowTools.length}, enabled=${saved.enabled ? 'yes' : 'no'}) ${registryScope.scopeTag}\n`,
        );
      });
    });

  mcpCmd
    .command('remove <id>')
    .alias('rm')
    .description('Remove an external MCP server configuration')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const normalized = id.trim().toLowerCase();
        const existing = app.getExternalMcpConfig().servers.find((s) => s.id === normalized);
        if (
          !(await confirmConfig(
            {
              action: 'mcp remove',
              target: normalized,
              danger: true,
              changes: [
                {
                  field: 'mcpServer',
                  before: existing ? `${existing.transport} (${existing.command ?? existing.url ?? '-'})` : '(not found)',
                  after: '(removed)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const removed = await app.removeExternalMcpServer(normalized);
        if (opts.json) {
          printJson({ id: normalized, removed });
          return;
        }
        process.stdout.write(
          `${removed ? fmt.green(`Removed external MCP server '${normalized}'`) : fmt.yellow(`External MCP server '${normalized}' not found`)}\n`,
        );
      });
    });

  mcpCmd
    .command('probe <id>')
    .description('Connect to an external MCP server and refresh its discovered tool snapshot')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const res = await app.mcpClients.probeServer(id);
        if (!res.ok) process.exitCode = 1;
        if (opts.json) {
          printJson(res);
          return;
        }
        if (res.ok) {
          process.stdout.write(
            `${fmt.green('OK')} ${res.serverId} (${res.transport}) tools=${res.toolCount} latency=${res.latencyMs}ms\n`,
          );
        } else {
          process.stderr.write(
            `${fmt.red('FAIL')} ${res.serverId} (${res.transport}) latency=${res.latencyMs}ms error=${res.error ?? 'Unknown error'}\n`,
          );
        }
      });
    });

  mcpCmd
    .command('tools [id]')
    .description('Probe and inspect discovered vs allowlisted external MCP tools and effective tiers')
    .option('-d, --domain <slug>', 'Evaluate exposure under domain slug')
    .option('--profile <id>', 'Activate profile(s) for preview', collectCsvOrRepeated, [] as string[])
    .option('--json', 'Output JSON')
    .action(async (id: string | undefined, opts) => {
      const { isSensitiveExternalReadTool, mapExternalMcpToolPolicy, resolveExposedExternalMcpTools } = await loadExternalMcp();
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const cfg = app.getExternalMcpConfig();
        const targets = id
          ? cfg.servers.filter((s) => s.id === id.trim().toLowerCase())
          : cfg.servers.filter((s) => s.enabled);

        const probes = await Promise.all(
          targets.map((s) => app.mcpClients.probeServer(s.id)),
        );
        const snapshots = app.mcpClients.getAllSnapshots();
        const domainSlug = opts.domain ? String(opts.domain).trim().toLowerCase() : undefined;
        const activeProfiles: string[] = Array.isArray(opts.profile) ? opts.profile : [];
        const exposed = resolveExposedExternalMcpTools({
          config: cfg,
          snapshotsByServer: snapshots,
          ...(domainSlug ? { domainSlug } : {}),
          ...(activeProfiles.length > 0 ? { activeProfileIds: activeProfiles } : {}),
        });
        const exposedSet = new Set(exposed.tools.map((t) => `${t.serverId}:${t.descriptor.name}`));

        if (opts.json) {
          printJson({
            probes,
            exposed: exposed.tools.map((t) => ({
              namespacedName: t.namespacedName,
              serverId: t.serverId,
              toolName: t.descriptor.name,
              tier: t.tier,
              destructive: t.destructive,
              approvalKind: t.approvalKind,
            })),
            truncatedCount: exposed.truncatedCount,
            blockedSensitiveTools: exposed.blockedSensitiveTools,
          });
          return;
        }

        const rows: string[][] = [];
        for (const p of probes) {
          const srv = cfg.servers.find((s) => s.id === p.serverId);
          for (const tool of p.tools) {
            const sensitive = isSensitiveExternalReadTool(tool.name, tool.description);
            const isExposed = exposedSet.has(`${p.serverId}:${tool.name}`);
            const policy = srv ? mapExternalMcpToolPolicy(tool, srv) : undefined;
            rows.push([
              p.serverId,
              tool.name,
              sensitive ? 'blocked-sensitive' : isExposed ? 'exposed' : 'hidden',
              policy?.tier ?? 'side_effect',
              policy?.destructive ? 'yes' : 'no',
              policy?.approvalKind ?? '-',
            ]);
          }
        }
        if (rows.length === 0) {
          process.stdout.write(`${fmt.dim('(No external MCP tools discovered)')}\n`);
          return;
        }
        process.stdout.write(
          `${renderTable(['Server', 'Tool', 'Status', 'Tier', 'Destructive', 'Approval Key'], rows)}\n`,
        );
      });
    });

  const mcpProfileCmd = mcpCmd
    .command('profile')
    .description('Manage curated external MCP tool profiles');

  mcpProfileCmd
    .command('list')
    .description('List external MCP profiles')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const profiles = app.listExternalMcpProfiles();
        if (opts.json) {
          printJson({ profiles });
          return;
        }
        if (profiles.length === 0) {
          process.stdout.write(`${fmt.dim('(No external MCP profiles configured)')}\n`);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Profile', 'Enabled', 'Server Tools', 'Domains', 'Description'],
            profiles.map((p) => [
              p.id,
              p.enabled ? 'yes' : 'no',
              Object.entries(p.serverTools)
                .map(([sid, tools]) => `${sid}:[${tools.join(',')}]`)
                .join('; ') || '-',
              p.domains?.join(', ') || '*',
              p.description ?? '-',
            ]),
          )}\n`,
        );
      });
    });

  mcpProfileCmd
    .command('set <id>')
    .description('Create or update a curated external MCP tool profile')
    .requiredOption(
      '--server-tool <spec>',
      'Server tool binding in <serverId>:<tool1,tool2> format (repeatable)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option('--description <text>', 'Optional profile description')
    .option('-d, --domain <slug>', 'Restrict profile to domain slug(s)', collectCsvOrRepeated, [] as string[])
    .option('--global', 'Expose this MCP profile to all domains')
    .option('--disabled', 'Save profile in disabled state')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const registryScope = resolveRegistryScopeGuard({
          domains: Array.isArray(opts.domain) ? (opts.domain as string[]) : [],
          global: Boolean(opts.global),
        });
        const specs: string[] = Array.isArray(opts.serverTool) ? opts.serverTool : [];
        const serverTools: Record<string, string[]> = {};
        for (const spec of specs) {
          const idx = spec.indexOf(':');
          if (idx <= 0 || idx === spec.length - 1) {
            throw new Error(`Invalid --server-tool '${spec}'. Expected '<serverId>:<tool1,tool2>'.`);
          }
          const sid = spec.slice(0, idx).trim().toLowerCase();
          const tools = spec
            .slice(idx + 1)
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
          if (tools.length === 0) continue;
          serverTools[sid] = [...new Set([...(serverTools[sid] ?? []), ...tools])];
        }
        const existing = app.listExternalMcpProfiles().find((p) => p.id === id.trim().toLowerCase());
        const changes: ConfigChangeItem[] = [
          {
            field: 'serverTools',
            after:
              Object.entries(serverTools)
                .map(([sid, tools]) => `${sid}:[${tools.join(',')}]`)
                .join('; ') || '(none)',
          },
          {
            field: 'enabled',
            before: existing ? String(existing.enabled) : '(new)',
            after: String(!opts.disabled),
          },
        ];
        if (Array.isArray(opts.domain) && opts.domain.length > 0) {
          changes.push({ field: 'domains', after: (opts.domain as string[]).join(', ') });
        }
        if (!(await confirmConfig({ action: 'mcp profile set', target: id, changes }, opts))) {
          return;
        }
        const saved = app.upsertExternalMcpProfile({
          id,
          ...(opts.description ? { description: String(opts.description) } : {}),
          serverTools,
          ...(registryScope.domains && registryScope.domains.length > 0
            ? { domains: [...registryScope.domains] }
            : {}),
          enabled: !opts.disabled,
        });
        if (opts.json) {
          printJson({ ...saved, scope: registryScope.scopeLabel });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved external MCP profile '${saved.id}'`)} (${Object.keys(saved.serverTools).length} server(s)) ${registryScope.scopeTag}\n`,
        );
      });
    });

  mcpProfileCmd
    .command('remove <id>')
    .alias('rm')
    .description('Remove an external MCP profile')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const normalized = id.trim().toLowerCase();
        const existing = app.listExternalMcpProfiles().find((p) => p.id === normalized);
        if (
          !(await confirmConfig(
            {
              action: 'mcp profile remove',
              target: normalized,
              danger: true,
              changes: [
                {
                  field: 'mcpProfile',
                  before: existing ? `${Object.keys(existing.serverTools).length} server(s)` : '(not found)',
                  after: '(removed)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const removed = app.removeExternalMcpProfile(normalized);
        if (opts.json) {
          printJson({ id: normalized, removed });
          return;
        }
        process.stdout.write(
          `${removed ? fmt.green(`Removed external MCP profile '${normalized}'`) : fmt.yellow(`External MCP profile '${normalized}' not found`)}\n`,
        );
      });
    });

  // ---- hook (Declarative Lifecycle Hooks) ----
  const hookCmd = program
    .command('hook')
    .description('Manage declarative lifecycle hooks (Webhook & Exec notifications)');

  hookCmd
    .command('list')
    .description('List configured lifecycle hooks')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const hooks = app.lifecycleHooks.listHooks();
        if (opts.json) {
          printJson({ hooks });
          return;
        }
        if (hooks.length === 0) {
          process.stdout.write(
            `${fmt.dim('(No lifecycle hooks configured — add one via `orc hook add <id> --transport webhook|exec --event handoff.created ...`)')}\n`,
          );
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['ID', 'Transport', 'Events', 'Target', 'Enabled', 'Domains', 'Timeout'],
            hooks.map((h) => [
              h.id,
              h.transport,
              h.events.join(', '),
              h.transport === 'webhook'
                ? (h.url ?? '-')
                : `${h.command ?? ''} ${(h.args ?? []).join(' ')}`.trim(),
              h.enabled ? 'yes' : 'no',
              h.domains?.join(', ') || '*',
              `${h.timeoutMs}ms`,
            ]),
          )}\n`,
        );
      });
    });

  hookCmd
    .command('add <id> [passthroughArgs...]')
    .description('Add or update a declarative lifecycle hook (stored in user-global ~/.orc/orc.db)')
    .requiredOption('--transport <kind>', 'Transport kind: webhook | exec')
    .option(
      '-e, --event <event>',
      'Lifecycle event: handoff.created | session.finished | session.waiting | permission.waiting (repeatable/csv)',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--url <url>', 'Webhook endpoint URL (http or https)')
    .option('--api-key-env <var>', 'Environment variable holding bearer/API token (webhook)')
    .option('--secret-ref <ref>', 'Secret reference resolved via async SecretStore (webhook)')
    .option('--auth-header <name>', 'HTTP auth header name (default Authorization)')
    .option('--auth-scheme <scheme>', 'HTTP auth scheme prefix (default Bearer)')
    .option('--ca-cert <path>', 'Custom Root CA PEM path (merged with tls.rootCertificates)')
    .option('--ca-cert-env <var>', 'Env var holding custom Root CA PEM path')
    .option('--command <bin>', 'Executable path/name for exec transport (shell: false)')
    .option(
      '--arg <value>',
      'Repeatable exec argument',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option('-d, --domain <slug>', 'Restrict hook to domain slug(s)', collectCsvOrRepeated, [] as string[])
    .option('--global', 'Expose this lifecycle hook to all domains')
    .option('--timeout-ms <ms>', 'Per-hook timeout in ms (100..30000, default 5000)')
    .option('--disabled', 'Register hook in disabled state')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, passthroughArgs: string[], opts) => {
      await withApp(async (app) => {
        const registryScope = resolveRegistryScopeGuard({
          domains: Array.isArray(opts.domain) ? (opts.domain as string[]) : [],
          global: Boolean(opts.global),
        });
        const transportRaw = String(opts.transport).trim().toLowerCase();
        if (transportRaw !== 'webhook' && transportRaw !== 'exec') {
          throw new Error(`Invalid transport '${opts.transport}'. Expected 'webhook' or 'exec'.`);
        }
        const transport: LifecycleHookTransportKind = transportRaw;
        const events: string[] = Array.isArray(opts.event) ? opts.event : [];
        const args = [
          ...(Array.isArray(opts.arg) ? (opts.arg as string[]) : []),
          ...(Array.isArray(passthroughArgs) ? passthroughArgs : []),
        ];
        const timeoutMs =
          opts.timeoutMs !== undefined
            ? parseStrictIntegerFlag(String(opts.timeoutMs), '--timeout-ms')
            : undefined;
        const existing = app.lifecycleHooks.getHook(id);
        const changes: ConfigChangeItem[] = [
          { field: 'transport', before: existing?.transport ?? '(new)', after: transport },
          { field: 'events', after: events.join(', ') || '(none)' },
          ...(opts.url ? [{ field: 'url', after: String(opts.url) }] : []),
          ...(opts.command ? [{ field: 'command', after: String(opts.command) }] : []),
          {
            field: 'enabled',
            before: existing ? String(existing.enabled) : '(new)',
            after: String(!opts.disabled),
          },
        ];
        if (!(await confirmConfig({ action: 'hook add', target: id, changes }, opts))) {
          return;
        }

        const saved = app.lifecycleHooks.upsertHook({
          id,
          transport,
          events,
          enabled: !opts.disabled,
          ...(opts.url ? { url: String(opts.url) } : {}),
          ...(opts.apiKeyEnv ? { apiKeyEnv: String(opts.apiKeyEnv) } : {}),
          ...(opts.secretRef ? { secretRef: String(opts.secretRef) } : {}),
          ...(opts.authHeader ? { authHeader: String(opts.authHeader) } : {}),
          ...(opts.authScheme !== undefined ? { authScheme: String(opts.authScheme) } : {}),
          ...(opts.caCert ? { caCertPath: String(opts.caCert) } : {}),
          ...(opts.caCertEnv ? { caCertEnv: String(opts.caCertEnv) } : {}),
          ...(opts.command ? { command: String(opts.command) } : {}),
          ...(transport === 'exec' ? { args } : {}),
          ...(registryScope.domains && registryScope.domains.length > 0
            ? { domains: [...registryScope.domains] }
            : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });

        if (opts.json) {
          printJson({ ...saved, scope: registryScope.scopeLabel });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved lifecycle hook '${saved.id}'`)} (${saved.transport}, events=[${saved.events.join(', ')}], enabled=${saved.enabled ? 'yes' : 'no'}) ${registryScope.scopeTag}\n`,
        );
      });
    });

  hookCmd
    .command('remove <id>')
    .alias('rm')
    .description('Remove a configured lifecycle hook')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const normalized = id.trim().toLowerCase();
        const existing = app.lifecycleHooks.getHook(normalized);
        if (
          !(await confirmConfig(
            {
              action: 'hook remove',
              target: normalized,
              danger: true,
              changes: [
                {
                  field: 'hook',
                  before: existing ? `${existing.transport} [${existing.events.join(', ')}]` : '(not found)',
                  after: '(removed)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const removed = app.lifecycleHooks.removeHook(normalized);
        if (opts.json) {
          printJson({ id: normalized, removed });
          return;
        }
        process.stdout.write(
          `${removed ? fmt.green(`Removed lifecycle hook '${normalized}'`) : fmt.yellow(`Lifecycle hook '${normalized}' not found`)}\n`,
        );
      });
    });

  hookCmd
    .command('enable <id>')
    .description('Enable a configured lifecycle hook')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const existing = app.lifecycleHooks.getHook(id);
        if (
          !(await confirmConfig(
            {
              action: 'hook enable',
              target: id,
              changes: [
                {
                  field: 'enabled',
                  before: existing ? String(existing.enabled) : '(unknown)',
                  after: 'true',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.lifecycleHooks.setHookEnabled(id, true);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green(`Enabled lifecycle hook '${updated.id}'`)}\n`);
      });
    });

  hookCmd
    .command('disable <id>')
    .description('Disable a configured lifecycle hook')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const existing = app.lifecycleHooks.getHook(id);
        if (
          !(await confirmConfig(
            {
              action: 'hook disable',
              target: id,
              changes: [
                {
                  field: 'enabled',
                  before: existing ? String(existing.enabled) : '(unknown)',
                  after: 'false',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const updated = app.lifecycleHooks.setHookEnabled(id, false);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.yellow(`Disabled lifecycle hook '${updated.id}'`)}\n`);
      });
    });

  hookCmd
    .command('test <id>')
    .description('Send a synthetic redacted test event to a configured lifecycle hook')
    .option('-e, --event <event>', 'Event to simulate (defaults to hook first configured event)')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      const { parseLifecycleHookEventStrict } = await loadLifecycleHooks();
      await withApp(async (app) => {
        const ev = opts.event ? parseLifecycleHookEventStrict(String(opts.event)) : undefined;
        const result = await app.lifecycleHooks.testHook(id, ev);
        if (!result.ok) process.exitCode = 1;
        if (opts.json) {
          printJson(result);
          return;
        }
        if (result.ok) {
          process.stdout.write(
            `${fmt.green('OK')} hook=${result.hookId} transport=${result.transport} event=${result.event} latency=${result.latencyMs}ms\n`,
          );
        } else {
          process.stderr.write(
            `${fmt.red('FAIL')} hook=${result.hookId} transport=${result.transport} event=${result.event} latency=${result.latencyMs}ms error=${result.error ?? 'Unknown error'}\n`,
          );
        }
      });
    });

  // ---- skill (Progressive Skill Activation Policies) ----
  const skillCmd = program
    .command('skill')
    .description('Manage progressive skill activation policies and MCP profile bindings');

  const skillPolicyCmd = skillCmd
    .command('policy')
    .description('Inspect or configure global skill activation policies (stored in ~/.orc/orc.db)');

  skillPolicyCmd
    .command('list')
    .description('List configured global skill activation policies')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const policies = app.listSkillPolicies();
        if (opts.json) {
          printJson({ policies });
          return;
        }
        if (policies.length === 0) {
          process.stdout.write(
            `${fmt.dim('(No global skill policies configured — skills default to on-demand)')}\n`,
          );
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Skill', 'Load Mode', 'Enabled', 'Domains', 'Modes', 'MCP Profile'],
            policies.map((p) => [
              p.skillName,
              p.loadMode,
              p.enabled ? 'yes' : 'no',
              p.domains?.join(', ') || '*',
              p.modes?.join(', ') || '*',
              p.mcpProfile ?? '-',
            ]),
          )}\n`,
        );
      });
    });

  skillPolicyCmd
    .command('set <skillName>')
    .description('Create or update a skill activation policy')
    .option('--load-mode <mode>', 'Activation mode: on-demand | eager', 'on-demand')
    .option('-d, --domain <slug>', 'Restrict policy to domain slug(s)', collectCsvOrRepeated, [] as string[])
    .option('--global', 'Expose this skill activation policy to all domains')
    .option(
      '--mode <agentMode>',
      'Restrict policy to agent mode(s): main | work_session | task_worker',
      collectCsvOrRepeated,
      [] as string[],
    )
    .option('--mcp-profile <id>', 'Bind a trusted external MCP profile ID (use "none" to clear)')
    .option('--disabled', 'Save policy in disabled state')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (skillName: string, opts) => {
      const { parseSkillLoadModeStrict } = await loadSkillPolicy();
      await withApp(async (app) => {
        const registryScope = resolveRegistryScopeGuard({
          domains: Array.isArray(opts.domain) ? (opts.domain as string[]) : [],
          global: Boolean(opts.global),
        });
        const loadMode = parseSkillLoadModeStrict(String(opts.loadMode ?? 'on-demand'));
        const rawProfile = opts.mcpProfile !== undefined ? String(opts.mcpProfile).trim() : undefined;
        const mcpProfile =
          rawProfile && rawProfile.toLowerCase() !== 'none' && rawProfile !== '-'
            ? rawProfile
            : undefined;
        const existing = app.listSkillPolicies().find((p) => p.skillName === skillName.trim());
        const changes: ConfigChangeItem[] = [
          { field: 'loadMode', before: existing?.loadMode ?? '(default)', after: loadMode },
          {
            field: 'mcpProfile',
            before: existing?.mcpProfile ?? '(none)',
            after: mcpProfile ?? '(none)',
          },
          {
            field: 'enabled',
            before: existing ? String(existing.enabled) : '(new)',
            after: String(!opts.disabled),
          },
        ];
        if (Array.isArray(opts.domain) && opts.domain.length > 0) {
          changes.push({ field: 'domains', after: (opts.domain as string[]).join(', ') });
        }
        if (Array.isArray(opts.mode) && opts.mode.length > 0) {
          changes.push({ field: 'modes', after: (opts.mode as string[]).join(', ') });
        }
        if (!(await confirmConfig({ action: 'skill policy set', target: skillName, changes }, opts))) {
          return;
        }
        const saved = app.upsertSkillPolicy({
          skillName,
          loadMode,
          ...(registryScope.domains && registryScope.domains.length > 0
            ? { domains: [...registryScope.domains] }
            : {}),
          ...(Array.isArray(opts.mode) && opts.mode.length > 0
            ? { modes: opts.mode as string[] }
            : {}),
          ...(mcpProfile ? { mcpProfile } : {}),
          enabled: !opts.disabled,
        });
        if (opts.json) {
          printJson({ ...saved, scope: registryScope.scopeLabel });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved skill policy '${saved.skillName}'`)} (loadMode=${saved.loadMode}, mcpProfile=${saved.mcpProfile ?? '-'}, enabled=${saved.enabled ? 'yes' : 'no'}) ${registryScope.scopeTag}\n`,
        );
      });
    });

  skillPolicyCmd
    .command('remove <skillName>')
    .alias('rm')
    .description('Remove a global skill activation policy')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', 'Output JSON')
    .action(async (skillName: string, opts) => {
      await withApp(async (app) => {
        const trimmed = skillName.trim();
        const existing = app.listSkillPolicies().find((p) => p.skillName === trimmed);
        if (
          !(await confirmConfig(
            {
              action: 'skill policy remove',
              target: trimmed,
              danger: true,
              changes: [
                {
                  field: 'skillPolicy',
                  before: existing ? `${existing.loadMode} (enabled=${existing.enabled})` : '(not found)',
                  after: '(removed)',
                },
              ],
            },
            opts,
          ))
        ) {
          return;
        }
        const removed = app.removeSkillPolicy(trimmed);
        if (opts.json) {
          printJson({ skillName: trimmed, removed });
          return;
        }
        process.stdout.write(
          `${removed ? fmt.green(`Removed skill policy '${trimmed}'`) : fmt.yellow(`Skill policy '${trimmed}' not found`)}\n`,
        );
      });
    });

  // ---- Usage & quota inspection ----
  program
    .command('usage [target]')
    .description(t('cli.cmd.usage'))
    .option('--all', 'Include unsupported and disabled targets (or all-time for local)')
    .option('--used', 'Show only ACP agents and providers currently in use')
    .option('--days <days>', 'Number of days for local token usage or opencode stats')
    .option('-s, --session <ref>', 'Filter local usage by WorkSession code or ID')
    .option('-t, --task <ref>', 'Filter local usage by task key or ID')
    .option('--since <isoOrDuration>', 'Filter local usage from start ISO timestamp or relative duration (e.g. 24h, 7d)')
    .option('--until <iso>', 'Filter local usage up to end ISO timestamp')
    .option('-w, --window <duration>', 'Relative time window for local usage (e.g. 1h, 24h, 7d)')
    .option('--budget <usd>', 'Optional advisory USD budget threshold for once-only session warning')
    .option('--refresh', 'Bypass cache and fetch live quota/usage')
    .option('--json', t('cli.opt.json'))
    .action(
      async (
        target: string | undefined,
        opts: {
          readonly all?: boolean;
          readonly used?: boolean;
          readonly days?: string;
          readonly session?: string;
          readonly task?: string;
          readonly since?: string;
          readonly until?: string;
          readonly window?: string;
          readonly budget?: string;
          readonly refresh?: boolean;
          readonly json?: boolean;
        },
      ) => {
        const { formatUsageReport, parseUsageCommandArgs } = await loadUsageCommand();
        const flagParts: string[] = [];
        if (opts.all) flagParts.push('--all');
        if (opts.used) flagParts.push('--used');
        if (opts.refresh) flagParts.push('--refresh');
        if (opts.days !== undefined) {
          flagParts.push('--days', String(opts.days));
        }
        if (opts.session !== undefined) {
          flagParts.push('--session', JSON.stringify(String(opts.session)));
        }
        if (opts.task !== undefined) {
          flagParts.push('--task', JSON.stringify(String(opts.task)));
        }
        if (opts.since !== undefined) {
          flagParts.push('--since', JSON.stringify(String(opts.since)));
        }
        if (opts.until !== undefined) {
          flagParts.push('--until', JSON.stringify(String(opts.until)));
        }
        if (opts.window !== undefined) {
          flagParts.push('--window', JSON.stringify(String(opts.window)));
        }
        if (opts.budget !== undefined) {
          flagParts.push('--budget', String(opts.budget));
        }
        const parsedFlags = parseUsageCommandArgs(flagParts.join(' '));
        const trimmedTarget = target?.trim();
        const lowerTarget = trimmedTarget?.toLowerCase();
        let scope = parsedFlags.scope;
        let includeAll = parsedFlags.includeAll;
        let targetId: string | undefined;
        if (trimmedTarget) {
          if (lowerTarget === 'all') {
            scope = 'all';
            includeAll = true;
          } else if (lowerTarget === 'agents' || lowerTarget === 'agent' || lowerTarget === 'acp') {
            scope = 'agents';
          } else if (lowerTarget === 'providers' || lowerTarget === 'provider') {
            scope = 'providers';
          } else if (lowerTarget === 'local') {
            scope = 'local';
          } else {
            scope = 'target';
            targetId = trimmedTarget;
          }
        }
        await withApp(async (app) => {
          const report = await app.usage.queryUsage({
            scope,
            ...(targetId !== undefined ? { targetId } : {}),
            includeAll,
            onlyUsed: parsedFlags.onlyUsed,
            forceRefresh: parsedFlags.forceRefresh,
            ...(parsedFlags.days !== undefined ? { days: parsedFlags.days } : {}),
            ...(parsedFlags.sessionRef !== undefined ? { sessionRef: parsedFlags.sessionRef } : {}),
            ...(parsedFlags.taskRef !== undefined ? { taskRef: parsedFlags.taskRef } : {}),
            ...(parsedFlags.since !== undefined ? { since: parsedFlags.since } : {}),
            ...(parsedFlags.until !== undefined ? { until: parsedFlags.until } : {}),
            ...(parsedFlags.window !== undefined ? { window: parsedFlags.window } : {}),
            ...(parsedFlags.budgetUsd !== undefined ? { budgetUsd: parsedFlags.budgetUsd } : {}),
          });
          if (opts.json) {
            printJson(report);
            return;
          }
          process.stdout.write(`${formatUsageReport(report)}\n`);
        });
      },
    );

  // ---- Built-in HTTP+SQLite Sync Server & Multi-Device Sync ----
  program
    .command('serve')
    .description(t('cli.cmd.serve'))
    .option('--host <host>', 'Bind host', '127.0.0.1')
    .option('--port <port>', 'Bind port', '8787')
    .option(
      '--db-url <url>',
      'Database URL (sqlite://, file:, :memory:, postgres://, postgresql://, mysql://); overrides --data-dir',
    )
    .option('--data-dir <dir>', 'Data directory for orc-sync.db (default: ~/.orc-server)')
    .option('--bootstrap-token <token>', 'Operator bootstrap token for device registration')
    .option(
      '--bootstrap-token-env <envVar>',
      'Environment variable holding the bootstrap token',
      'ORC_SYNC_BOOTSTRAP_TOKEN',
    )
    .option(
      '--ui-token <token>',
      'Optional dedicated read-only Web UI access token (defaults to bootstrap/device token auth)',
    )
    .option(
      '--ui-token-env <envVar>',
      'Environment variable holding the Web UI token',
      'ORC_SYNC_UI_TOKEN',
    )
    .option('--no-ui', 'Disable the built-in read-only Web UI and /api/v1/ui/* routes')
    .option('--json', t('cli.opt.json'))
    .action(
      async (opts: {
        readonly host?: string;
        readonly port?: string;
        readonly dbUrl?: string;
        readonly dataDir?: string;
        readonly bootstrapToken?: string;
        readonly bootstrapTokenEnv?: string;
        readonly uiToken?: string;
        readonly uiTokenEnv?: string;
        readonly ui?: boolean;
        readonly json?: boolean;
      }) => {
        const {
          createOrcSyncServer,
          DEFAULT_SYNC_SERVER_HOST,
          DEFAULT_SYNC_SERVER_PORT,
        } = await import('../server/sync-server.js');
        const host = opts.host?.trim() || DEFAULT_SYNC_SERVER_HOST;
        const port = Number.parseInt(String(opts.port ?? DEFAULT_SYNC_SERVER_PORT), 10);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          throw new Error(`Invalid --port '${String(opts.port)}'. Expected an integer in 0..65535.`);
        }
        const envVarName = opts.bootstrapTokenEnv?.trim() || 'ORC_SYNC_BOOTSTRAP_TOKEN';
        const bootstrapToken = (
          opts.bootstrapToken?.trim() ||
          process.env[envVarName]?.trim() ||
          ''
        ).trim();
        if (!bootstrapToken) {
          throw new Error(
            `Bootstrap token is required. Pass --bootstrap-token <token> or set environment variable '${envVarName}'.`,
          );
        }
        const uiTokenEnvVar = opts.uiTokenEnv?.trim() || 'ORC_SYNC_UI_TOKEN';
        const uiToken =
          (opts.uiToken?.trim() || process.env[uiTokenEnvVar]?.trim() || '').trim() || undefined;
        const enableWebUi = opts.ui !== false;
        const dbUrl =
          opts.dbUrl?.trim() || process.env['ORC_SYNC_DB_URL']?.trim() || undefined;
        const dataDir =
          opts.dataDir?.trim() || process.env['ORC_SYNC_DATA_DIR']?.trim() || undefined;

        const handle = await createOrcSyncServer({
          host,
          port,
          ...(dbUrl ? { dbUrl } : {}),
          ...(dataDir ? { dataDir } : {}),
          bootstrapToken,
          ...(uiToken ? { uiToken } : {}),
          enableWebUi,
          logger: (msg) => {
            process.stderr.write(`${msg}\n`);
          },
        });

        if (opts.json) {
          printJson({
            status: 'listening',
            host: handle.host,
            port: handle.port,
            url: handle.url,
            driver: handle.driver,
            db: handle.targetDisplay,
            ...(handle.dbPath !== undefined ? { dbPath: handle.dbPath } : {}),
            webUiEnabled: handle.webUiEnabled,
            webUiUrl: handle.webUiUrl,
            uiAuthMode: handle.uiAuthMode,
          });
        } else {
          process.stdout.write(
            `${fmt.green('orc sync server listening')} ${fmt.cyan(handle.url)}\n`,
          );
          process.stdout.write(`  db: ${handle.targetDisplay} (${handle.driver})\n`);
          process.stdout.write(`  health: ${handle.url}/api/v1/healthz\n`);
          if (handle.webUiEnabled && handle.webUiUrl) {
            process.stdout.write(`  ui: ${handle.webUiUrl} (auth: ${handle.uiAuthMode})\n`);
          } else {
            process.stdout.write(`  ui: disabled\n`);
          }
        }

        await new Promise<void>((resolve) => {
          let shuttingDown = false;
          const shutdown = (): void => {
            if (shuttingDown) return;
            shuttingDown = true;
            process.off('SIGINT', shutdown);
            process.off('SIGTERM', shutdown);
            void handle.close().finally(() => resolve());
          };
          process.once('SIGINT', shutdown);
          process.once('SIGTERM', shutdown);
        });
      },
    );

  const syncCmd = program.command('sync').description(t('cli.cmd.sync'));

  syncCmd
    .command('bootstrap')
    .description(t('cli.sync.bootstrapDesc'))
    .requiredOption('--server <url>', 'Sync server base URL (e.g. https://orc-sync.example.com)')
    .option('--token <bootstrapToken>', 'Operator bootstrap token for device registration')
    .option(
      '--token-env <envVar>',
      'Environment variable holding the bootstrap token',
      'ORC_SYNC_BOOTSTRAP_TOKEN',
    )
    .option('--device <name>', 'Human-readable device name (defaults to hostname)')
    .option('--device-id <id>', 'Optional explicit device ID')
    .option('--token-secret-ref <ref>', 'SecretStore reference for storing device token')
    .option('--conflict-strategy <strategy>', 'Conflict strategy: lww | manual', 'lww')
    .option('--exclude-domains <csv>', 'Comma-separated domain slugs excluded from sync')
    .option('--include-domains <csv>', 'Comma-separated domain slug allowlist')
    .option('--no-tasks', 'Disable Tier 2 work-session task synchronization')
    .option('--no-auto', 'Disable background non-blocking auto-sync')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', t('cli.opt.json'))
    .action(
      async (opts: {
        readonly server: string;
        readonly token?: string;
        readonly tokenEnv?: string;
        readonly device?: string;
        readonly deviceId?: string;
        readonly tokenSecretRef?: string;
        readonly conflictStrategy?: string;
        readonly excludeDomains?: string;
        readonly includeDomains?: string;
        readonly tasks?: boolean;
        readonly auto?: boolean;
        readonly yes?: boolean;
        readonly json?: boolean;
      }) => {
        const envVar = opts.tokenEnv?.trim() || 'ORC_SYNC_BOOTSTRAP_TOKEN';
        const bootstrapToken = (opts.token?.trim() || process.env[envVar]?.trim() || '').trim();
        if (!bootstrapToken) {
          throw new Error(
            `Bootstrap token is required. Pass --token <bootstrap-token> or set '${envVar}'.`,
          );
        }
        const { normalizeSyncDomainScopeList, parseSyncConflictStrategyStrict } =
          await import('../domain/sync.js');
        const conflictStrategy = opts.conflictStrategy
          ? parseSyncConflictStrategyStrict(opts.conflictStrategy)
          : 'lww';
        const excludeDomains = opts.excludeDomains
          ? normalizeSyncDomainScopeList(opts.excludeDomains.split(','))
          : [];
        const includeDomains = opts.includeDomains
          ? normalizeSyncDomainScopeList(opts.includeDomains.split(','))
          : undefined;

        await withApp(async (app) => {
          const existing = app.sync.getConfig();
          const changes: ConfigChangeItem[] = [
            { field: 'serverUrl', before: existing?.serverUrl ?? '(unconfigured)', after: opts.server },
            { field: 'conflictStrategy', after: conflictStrategy },
            { field: 'syncTasks', after: String(opts.tasks !== false) },
            { field: 'autoSync', after: String(opts.auto !== false) },
          ];
          if (opts.device?.trim()) changes.push({ field: 'deviceName', after: opts.device.trim() });
          if (excludeDomains.length > 0) {
            changes.push({ field: 'excludeDomains', after: excludeDomains.join(', ') });
          }
          if (includeDomains && includeDomains.length > 0) {
            changes.push({ field: 'includeDomains', after: includeDomains.join(', ') });
          }
          if (!(await confirmConfig({ action: 'sync bootstrap', target: opts.server, changes }, opts))) {
            return;
          }
          const result = await app.sync.bootstrap({
            serverUrl: opts.server,
            bootstrapToken,
            ...(opts.device?.trim() ? { deviceName: opts.device.trim() } : {}),
            ...(opts.deviceId?.trim() ? { deviceId: opts.deviceId.trim() } : {}),
            ...(opts.tokenSecretRef?.trim() ? { tokenSecretRef: opts.tokenSecretRef.trim() } : {}),
            conflictStrategy,
            excludeDomains,
            ...(includeDomains && includeDomains.length > 0 ? { includeDomains } : {}),
            ...(opts.tasks !== undefined ? { syncTasks: opts.tasks } : {}),
            ...(opts.auto !== undefined ? { autoSync: opts.auto } : {}),
          });
          if (opts.json) {
            printJson(result);
            return;
          }
          process.stdout.write(
            `${fmt.green('Bootstrapped sync device')} ${fmt.bold(result.deviceId)} (${result.deviceName})\n`,
          );
          process.stdout.write(`  server: ${result.config.serverUrl}\n`);
          process.stdout.write(`  token ref: ${result.tokenSecretRef} (stored in SecretStore)\n`);
          process.stdout.write(
            `  initial pull: applied=${result.pull.applied} skipped=${result.pull.skipped} seq=${result.pull.lastSeq}\n`,
          );
          if (result.missingDomainCwds.length > 0) {
            process.stdout.write(
              `${fmt.yellow('Domains missing local defaultCwd:')} ${result.missingDomainCwds.map((d) => d.slug).join(', ')}\n`,
            );
          }
          if (result.missingProviderCredentials.length > 0) {
            process.stdout.write(`${fmt.yellow('Providers missing local credentials:')}\n`);
            for (const item of result.missingProviderCredentials) {
              process.stdout.write(`  - ${item.providerId}: ${item.reason}\n`);
            }
          }
        });
      },
    );

  syncCmd
    .command('status')
    .description(t('cli.sync.statusDesc'))
    .option('--offline', 'Skip probing remote /api/v1/healthz')
    .option('--json', t('cli.opt.json'))
    .action(async (opts: { readonly offline?: boolean; readonly json?: boolean }) => {
      await withApp(async (app) => {
        const report = await app.sync.status({ checkServer: !opts.offline });
        if (opts.json) {
          printJson(report);
          return;
        }
        if (!report.configured || !report.config) {
          process.stdout.write(
            `${fmt.dim("Sync is not configured. Run 'orc sync bootstrap --server <url> --token <bootstrap-token>'.")}\n`,
          );
          return;
        }
        process.stdout.write(`${fmt.bold('Sync Status')}\n`);
        process.stdout.write(`  server: ${report.config.serverUrl}\n`);
        process.stdout.write(`  device: ${report.config.deviceId} (${report.config.deviceName})\n`);
        process.stdout.write(
          `  token: ${report.tokenConfigured ? fmt.green('configured') : fmt.red('missing')} (${report.config.tokenSecretRef})\n`,
        );
        process.stdout.write(`  strategy: ${report.config.conflictStrategy}\n`);
        process.stdout.write(
          `  tasks: ${report.config.syncTasks !== false ? fmt.green('on') : fmt.yellow('off')} · autoSync: ${report.config.autoSync !== false ? fmt.green('on') : fmt.yellow('off')} · runtime: ${report.runtime.state}\n`,
        );
        if (report.config.excludeDomains.length > 0) {
          process.stdout.write(`  excludeDomains: ${report.config.excludeDomains.join(', ')}\n`);
        }
        if (report.config.includeDomains && report.config.includeDomains.length > 0) {
          process.stdout.write(`  includeDomains: ${report.config.includeDomains.join(', ')}\n`);
        }
        process.stdout.write(
          `  cursor: seq=${report.config.lastSeq}${report.serverLatestSeq !== undefined ? ` / server=${report.serverLatestSeq}` : ''}\n`,
        );
        if (report.serverReachable !== undefined) {
          process.stdout.write(
            `  server health: ${report.serverReachable ? fmt.green('reachable') : fmt.yellow(`unreachable (${report.serverError ?? 'unknown'})`)}\n`,
          );
        }
        process.stdout.write(
          `  tracked=${report.trackedEntities} pending=${report.pendingLocalChanges} conflicts=${report.unresolvedConflicts} (tasks: tracked=${report.countsByType.work_session.tracked}, pending=${report.countsByType.work_session.pending})\n`,
        );
      });
    });

  syncCmd
    .command('config')
    .description(t('cli.sync.configDesc'))
    .option('--tasks <on|off>', 'Enable or disable Tier 2 work-session task sync')
    .option('--auto <on|off>', 'Enable or disable background non-blocking auto-sync')
    .option('--conflict-strategy <strategy>', 'Conflict strategy: lww | manual')
    .option('--exclude-domains <csv>', 'Comma-separated domain slugs excluded from sync (empty to clear)')
    .option('--include-domains <csv>', 'Comma-separated domain allowlist (empty to clear)')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', t('cli.opt.json'))
    .action(
      async (opts: {
        readonly tasks?: string;
        readonly auto?: string;
        readonly conflictStrategy?: string;
        readonly excludeDomains?: string;
        readonly includeDomains?: string;
        readonly yes?: boolean;
        readonly json?: boolean;
      }) => {
        const parseOnOff = (raw: string, flag: string): boolean => {
          const cleaned = raw.trim().toLowerCase();
          if (cleaned === 'on' || cleaned === 'true' || cleaned === '1') return true;
          if (cleaned === 'off' || cleaned === 'false' || cleaned === '0') return false;
          throw new Error(`Invalid value '${raw}' for ${flag}. Expected 'on' or 'off'.`);
        };
        const { normalizeSyncDomainScopeList, parseSyncConflictStrategyStrict } =
          await import('../domain/sync.js');
        await withApp(async (app) => {
          const hasPatch =
            opts.tasks !== undefined ||
            opts.auto !== undefined ||
            opts.conflictStrategy !== undefined ||
            opts.excludeDomains !== undefined ||
            opts.includeDomains !== undefined;
          let config = app.sync.getConfig();
          if (hasPatch) {
            const nextTasks = opts.tasks !== undefined ? parseOnOff(opts.tasks, '--tasks') : undefined;
            const nextAuto = opts.auto !== undefined ? parseOnOff(opts.auto, '--auto') : undefined;
            const nextStrategy =
              opts.conflictStrategy !== undefined
                ? parseSyncConflictStrategyStrict(opts.conflictStrategy)
                : undefined;
            const nextExclude =
              opts.excludeDomains !== undefined
                ? opts.excludeDomains.trim()
                  ? normalizeSyncDomainScopeList(opts.excludeDomains.split(','))
                  : []
                : undefined;
            const nextInclude =
              opts.includeDomains !== undefined
                ? opts.includeDomains.trim()
                  ? normalizeSyncDomainScopeList(opts.includeDomains.split(','))
                  : null
                : undefined;
            const changes: ConfigChangeItem[] = [];
            if (nextTasks !== undefined) {
              changes.push({
                field: 'syncTasks',
                before: config ? (config.syncTasks !== false ? 'on' : 'off') : '(unconfigured)',
                after: nextTasks ? 'on' : 'off',
              });
            }
            if (nextAuto !== undefined) {
              changes.push({
                field: 'autoSync',
                before: config ? (config.autoSync !== false ? 'on' : 'off') : '(unconfigured)',
                after: nextAuto ? 'on' : 'off',
              });
            }
            if (nextStrategy !== undefined) {
              changes.push({
                field: 'conflictStrategy',
                before: config?.conflictStrategy ?? '(unconfigured)',
                after: nextStrategy,
              });
            }
            if (nextExclude !== undefined) {
              changes.push({
                field: 'excludeDomains',
                before: config && config.excludeDomains.length > 0 ? config.excludeDomains.join(', ') : '(none)',
                after: nextExclude.length > 0 ? nextExclude.join(', ') : '(none)',
              });
            }
            if (nextInclude !== undefined) {
              changes.push({
                field: 'includeDomains',
                before:
                  config && config.includeDomains && config.includeDomains.length > 0
                    ? config.includeDomains.join(', ')
                    : '(all)',
                after: nextInclude && nextInclude.length > 0 ? nextInclude.join(', ') : '(all)',
              });
            }
            if (!(await confirmConfig({ action: 'sync config', target: 'sync settings', changes }, opts))) {
              return;
            }
            config = app.sync.updateConfig({
              ...(nextTasks !== undefined ? { syncTasks: nextTasks } : {}),
              ...(nextAuto !== undefined ? { autoSync: nextAuto } : {}),
              ...(nextStrategy !== undefined ? { conflictStrategy: nextStrategy } : {}),
              ...(nextExclude !== undefined ? { excludeDomains: nextExclude } : {}),
              ...(nextInclude !== undefined ? { includeDomains: nextInclude } : {}),
            });
          }
          if (!config) {
            throw new Error(
              "Sync is not configured on this machine. Run 'orc sync bootstrap --server <url> --token <bootstrap-token>' first.",
            );
          }
          if (opts.json) {
            printJson(config);
            return;
          }
          process.stdout.write(`${fmt.green('Sync config updated')}\n`);
          process.stdout.write(`  tasks: ${config.syncTasks !== false ? 'on' : 'off'}\n`);
          process.stdout.write(`  autoSync: ${config.autoSync !== false ? 'on' : 'off'}\n`);
          process.stdout.write(`  strategy: ${config.conflictStrategy}\n`);
          process.stdout.write(
            `  excludeDomains: ${config.excludeDomains.length > 0 ? config.excludeDomains.join(', ') : '(none)'}\n`,
          );
          process.stdout.write(
            `  includeDomains: ${config.includeDomains && config.includeDomains.length > 0 ? config.includeDomains.join(', ') : '(all)'}\n`,
          );
        });
      },
    );

  syncCmd
    .command('pull')
    .description(t('cli.sync.pullDesc'))
    .option('--json', t('cli.opt.json'))
    .action(async (opts: { readonly json?: boolean }) => {
      await withApp(async (app) => {
        const res = await app.sync.pull();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green('Sync pull complete:')} applied=${res.applied} skipped=${res.skipped} conflicts=${res.conflicts.length} backups=${res.lwwBackups.length} seq=${res.lastSeq}\n`,
        );
        for (const warning of res.warnings) {
          process.stdout.write(`  ${fmt.yellow('warn:')} ${warning}\n`);
        }
      });
    });

  syncCmd
    .command('push')
    .description(t('cli.sync.pushDesc'))
    .option('--json', t('cli.opt.json'))
    .action(async (opts: { readonly json?: boolean }) => {
      await withApp(async (app) => {
        const res = await app.sync.push();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green('Sync push complete:')} pushed=${res.pushed} accepted=${res.accepted.length} conflicts=${res.conflicts.length} backups=${res.lwwBackups.length} latestSeq=${res.latestSeq}\n`,
        );
        for (const warning of res.warnings) {
          process.stdout.write(`  ${fmt.yellow('warn:')} ${warning}\n`);
        }
      });
    });

  syncCmd
    .command('now')
    .description(t('cli.sync.nowDesc'))
    .option('--json', t('cli.opt.json'))
    .action(async (opts: { readonly json?: boolean }) => {
      await withApp(async (app) => {
        const res = await app.sync.sync();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green('Sync complete:')} pull(applied=${res.pull.applied}, conflicts=${res.pull.conflicts.length}) push(accepted=${res.push.accepted.length}, conflicts=${res.push.conflicts.length}) seq=${res.config.lastSeq}\n`,
        );
      });
    });

  syncCmd
    .command('conflicts')
    .description(t('cli.sync.conflictsDesc'))
    .option('--all', 'Include resolved conflicts')
    .option('--json', t('cli.opt.json'))
    .action(async (opts: { readonly all?: boolean; readonly json?: boolean }) => {
      const { renderTable } = await loadRender();
      await withApp(async (app) => {
        const items = app.sync.listConflicts({ includeResolved: Boolean(opts.all) });
        if (opts.json) {
          printJson({ conflicts: items });
          return;
        }
        if (items.length === 0) {
          process.stdout.write(`${fmt.dim('(No sync conflicts)')}\n`);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['ID', 'Entity', 'Base -> Remote', 'Reason', 'Status'],
            items.map((c) => [
              c.id,
              `${c.entityType}:${c.entityId}`,
              `v${c.baseVersion} -> v${c.remoteVersion} (${c.remoteOp})`,
              c.reason,
              c.resolvedAt ? `resolved:${c.resolution ?? '?'}` : 'unresolved',
            ]),
          )}\n`,
        );
      });
    });

  syncCmd
    .command('resolve <conflictId> [choice]')
    .description(t('cli.sync.resolveDesc'))
    .option('--choose <choice>', 'Resolution choice: local | remote')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', t('cli.opt.json'))
    .action(
      async (
        conflictId: string,
        choiceArg: string | undefined,
        opts: { readonly choose?: string; readonly yes?: boolean; readonly json?: boolean },
      ) => {
        const rawChoice = (opts.choose ?? choiceArg ?? '').trim().toLowerCase();
        if (rawChoice !== 'local' && rawChoice !== 'remote') {
          throw new Error(
            "Resolution choice is required. Pass '--choose local' or '--choose remote' (or positional 'local'/'remote').",
          );
        }
        await withApp(async (app) => {
          if (
            !(await confirmConfig(
              {
                action: 'sync resolve',
                target: conflictId.trim(),
                danger: true,
                changes: [{ field: 'resolution', after: rawChoice }],
              },
              opts,
            ))
          ) {
            return;
          }
          const res = await app.sync.resolveConflict(
            conflictId.trim(),
            rawChoice as SyncConflictResolution,
          );
          if (opts.json) {
            printJson(res);
            return;
          }
          process.stdout.write(
            `${fmt.green(`Resolved conflict ${res.conflict.id}`)} (${res.conflict.entityType}:${res.conflict.entityId}) -> ${res.resolution} (v${res.newVersion})\n`,
          );
        });
      },
    );

  // ---- Config Audit & Rollback ----
  const auditCmd = program
    .command('audit')
    .description('Inspect configuration audit history, diffs, and rollback changes');

  auditCmd
    .command('list')
    .description('List recorded configuration audit logs')
    .option('-e, --entity <type>', 'Filter by entity type (domain|local_domain_override|provider|setting)')
    .option('-k, --key <key>', 'Filter by entity key')
    .option('-s, --source <src>', 'Filter by source (cli|repl|tui|mcp|sync|rollback|system)')
    .option('-b, --batch <id>', 'Filter by batch ID')
    .option('-n, --limit <n>', 'Maximum number of entries to return', '20')
    .option('--json', t('cli.opt.json'))
    .action(
      async (opts: {
        readonly entity?: string;
        readonly key?: string;
        readonly source?: string;
        readonly batch?: string;
        readonly limit?: string;
        readonly json?: boolean;
      }) => {
        await withApp(async (app) => {
          const auditCli = await import('./audit-command.js');
          const parsedLimit = opts.limit !== undefined ? Number.parseInt(opts.limit, 10) : 20;
          if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
            throw new Error(`Invalid --limit value '${opts.limit}'. Expected a positive integer.`);
          }
          const filter: ConfigAuditFilter = {
            ...(opts.entity ? { entityType: auditCli.parseConfigAuditEntityType(opts.entity) } : {}),
            ...(opts.key ? { entityKey: opts.key } : {}),
            ...(opts.source ? { source: auditCli.parseConfigAuditSource(opts.source) } : {}),
            ...(opts.batch ? { batchId: opts.batch } : {}),
            limit: parsedLimit,
          };
          const entries = app.configAudit.list(filter);
          if (opts.json) {
            printJson(
              entries.map((e) => ({
                id: e.id,
                seq: e.seq,
                createdAt: e.createdAt,
                entityType: e.entityType,
                entityKey: e.entityKey,
                action: e.action,
                source: e.source,
                ...(e.actor !== undefined ? { actor: e.actor } : {}),
                ...(e.reason !== undefined ? { reason: e.reason } : {}),
                ...(e.batchId !== undefined ? { batchId: e.batchId } : {}),
                ...(e.rollbackOfId !== undefined ? { rollbackOfId: e.rollbackOfId } : {}),
                ...(e.summary !== undefined ? { summary: e.summary } : {}),
              })),
            );
            return;
          }
          process.stdout.write(`${auditCli.formatConfigAuditList(entries)}\n`);
        });
      },
    );

  auditCmd
    .command('show <id>')
    .description('Show details of a configuration audit entry (masks sensitive values by default)')
    .option('--raw', 'Show raw unmasked JSON snapshots')
    .option('--json', t('cli.opt.json'))
    .action(async (id: string, opts: { readonly raw?: boolean; readonly json?: boolean }) => {
      await withApp(async (app) => {
        const auditCli = await import('./audit-command.js');
        const entry = app.configAudit.get(id.trim());
        if (!entry) {
          throw new Error(`Config audit entry '${id}' not found`);
        }
        if (opts.json) {
          printJson(auditCli.buildConfigAuditShowPayload(entry, { raw: Boolean(opts.raw) }));
          return;
        }
        process.stdout.write(`${auditCli.formatConfigAuditEntry(entry, { raw: Boolean(opts.raw) })}\n`);
      });
    });

  auditCmd
    .command('diff <id>')
    .description('Show field-level diff for a configuration audit entry (sensitive values masked)')
    .option('--json', t('cli.opt.json'))
    .action(async (id: string, opts: { readonly json?: boolean }) => {
      await withApp(async (app) => {
        const auditCli = await import('./audit-command.js');
        const diff = app.configAudit.diff(id.trim());
        if (!diff) {
          throw new Error(`Config audit entry '${id}' not found`);
        }
        if (opts.json) {
          const { beforeJson: _b, afterJson: _a, ...entryMeta } = diff.entry;
          printJson({
            entry: entryMeta,
            before: diff.before,
            after: diff.after,
            changes: diff.changes,
          });
          return;
        }
        process.stdout.write(`${auditCli.formatConfigAuditDiff(diff)}\n`);
      });
    });

  auditCmd
    .command('rollback <id>')
    .description('Rollback a configuration audit entry or batch (--batch)')
    .option('--batch', 'Treat <id> as a batch ID and roll back the entire batch in reverse order')
    .option('--dry-run', 'Preview rollback operations and drift checks without modifying state')
    .option('--force', 'Override drift conflict checks and force rollback')
    .option('--reason <text>', 'Reason recorded on the rollback audit entry')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', t('cli.opt.json'))
    .action(
      async (
        id: string,
        opts: {
          readonly batch?: boolean;
          readonly dryRun?: boolean;
          readonly force?: boolean;
          readonly reason?: string;
          readonly yes?: boolean;
          readonly json?: boolean;
        },
      ) => {
        await withApp(async (app) => {
          const auditCli = await import('./audit-command.js');
          const targetId = id.trim();
          const rollbackOpts = {
            ...(opts.dryRun ? { dryRun: true } : {}),
            ...(opts.force ? { force: true } : {}),
            ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
          };
          if (!opts.dryRun) {
            const previewRes = opts.batch
              ? app.configAudit.rollbackBatch(targetId, { ...rollbackOpts, dryRun: true })
              : app.configAudit.rollback(targetId, { ...rollbackOpts, dryRun: true });
            const confirmed = await confirmConfig(
              {
                action: opts.batch ? 'Rollback config audit batch' : 'Rollback config audit entry',
                target: targetId,
                changes: previewRes.items.map((item) => ({
                  field: `${item.entityType}:${item.entityKey}`,
                  detail: `${item.operation} (undo ${item.originalAction} ${item.targetAuditId})${item.drifted ? ' [drifted]' : ''}`,
                })),
                danger: Boolean(opts.force),
              },
              opts,
            );
            if (!confirmed) return;
          }
          const res = opts.batch
            ? app.configAudit.rollbackBatch(targetId, rollbackOpts)
            : app.configAudit.rollback(targetId, rollbackOpts);
          if (opts.json) {
            printJson(res);
            return;
          }
          process.stdout.write(`${auditCli.formatConfigAuditRollbackResult(res)}\n`);
        });
      },
    );

  auditCmd
    .command('prune')
    .description('Prune old configuration audit logs by age and/or max count')
    .option('--keep-days <n>', 'Delete entries older than N days')
    .option('--keep-count <n>', 'Retain at most N newest entries')
    .option('-y, --yes', t('cli.opt.yes'))
    .option('--json', t('cli.opt.json'))
    .action(
      async (opts: {
        readonly keepDays?: string;
        readonly keepCount?: string;
        readonly yes?: boolean;
        readonly json?: boolean;
      }) => {
        await withApp(async (app) => {
          const auditCli = await import('./audit-command.js');
          if (opts.keepDays === undefined && opts.keepCount === undefined) {
            throw new Error('Specify at least one of --keep-days <n> or --keep-count <n>.');
          }
          if (opts.keepDays !== undefined && !/^\d+$/u.test(opts.keepDays)) {
            throw new Error(
              `Invalid --keep-days value '${opts.keepDays}'. Expected a non-negative integer.`,
            );
          }
          if (opts.keepCount !== undefined && !/^\d+$/u.test(opts.keepCount)) {
            throw new Error(
              `Invalid --keep-count value '${opts.keepCount}'. Expected a non-negative integer.`,
            );
          }
          const keepDays =
            opts.keepDays !== undefined ? Number.parseInt(opts.keepDays, 10) : undefined;
          const keepCount =
            opts.keepCount !== undefined ? Number.parseInt(opts.keepCount, 10) : undefined;
          const confirmed = await confirmConfig(
            {
              action: 'Prune config audit logs',
              target: 'config_audit_logs',
              changes: [
                ...(keepDays !== undefined
                  ? [{ field: 'keepDays', after: String(keepDays) }]
                  : []),
                ...(keepCount !== undefined
                  ? [{ field: 'keepCount', after: String(keepCount) }]
                  : []),
              ],
              danger: true,
            },
            opts,
          );
          if (!confirmed) return;
          const res = app.configAudit.prune({
            ...(keepDays !== undefined ? { keepDays } : {}),
            ...(keepCount !== undefined ? { keepCount } : {}),
          });
          if (opts.json) {
            printJson(res);
            return;
          }
          process.stdout.write(`${auditCli.formatConfigAuditPruneResult(res)}\n`);
        });
      },
    );

  // ---- Internal MCP bridge & live process ctl fallback ----
  program
    .command('mcp-bridge', { hidden: true })
    .description('Internal stdio MCP bridge forwarding ACP tool calls to the parent live orc process')
    .action(async () => {
      const { runOrcMcpBridge } = await loadMcpBridge();
      await runOrcMcpBridge();
    });

  program
    .command('ctl <command...>')
    .description(t('cli.cmd.ctl'))
    .option('--json', t('cli.opt.json'))
    .action(async (parts: string[], opts) => {
      const { callLiveOrcCommand } = await loadMcpBridge();
      const cmd = parts.join(' ').trim();
      const res = await callLiveOrcCommand(cmd);
      if (!res.ok) process.exitCode = 1;
      if (opts.json) {
        printJson(res);
        return;
      }
      process.stdout.write(`${res.content}\n`);
    });

  return program;
}

export function isDirectCliEntrypoint(argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return argv1.endsWith('/bin.js') || argv1.endsWith('/bin.ts');
  }
}

export async function runCliEntrypoint(
  argv: readonly string[] = process.argv,
  appFactory?: CliAppFactory,
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly confirmRuntime?: ConfigConfirmRuntime;
  },
): Promise<void> {
  if (!resolveCliLazyLoadEnabled({ ...(options?.env ? { env: options.env } : {}) })) {
    await preloadCliModules();
  }
  initCliLocale(argv.slice(2));
  const cli = buildCli(
    appFactory,
    options?.confirmRuntime ? { confirmRuntime: options.confirmRuntime } : undefined,
  );
  try {
    await cli.parseAsync([...argv]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : 'CLI_ERROR';
    process.exitCode = 1;
    if (argv.includes('--json')) {
      printJson({ ok: false, error: { code, message } });
    } else {
      process.stderr.write(`${fmt.red(message)}\n`);
    }
  }
}

if (isDirectCliEntrypoint(process.argv[1])) {
  void runCliEntrypoint(process.argv);
}

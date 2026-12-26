#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import type { HarnessKind } from 'harnix';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import { callLiveOrcCommand, runOrcMcpBridge } from '../adapters/ipc/mcp-bridge.js';
import type { DiagnosticsReport } from '../app/diagnostics-service.js';
import {
  formatTaskWorktreeLine,
} from '../app/worktree-service.js';
import { createOrcApp, type OrcApp } from '../app/orc-app.js';
import {
  ReviewDisambiguationError,
  ReviewEmptyScopeError,
} from '../app/review-service.js';
import {
  normalizeLanguagePreference,
  requireLanguagePreference,
  resolveEffectiveLocale,
  setActiveLocale,
  type LanguagePreference,
} from '../domain/i18n.js';
import {
  formatWorkspaceInitGitignorePrompt,
  formatWorkspaceInitReport,
} from '../domain/orc-command.js';
import { requireOutputMode } from '../domain/output-mode.js';
import { formatLanguageStatus, formatLocaleName, t } from '../i18n/index.js';
import {
  parseReviewEngineStrict,
  parseReviewScopeModeStrict,
  renderReviewFullMarkdown,
  renderReviewSummaryMarkdown,
  type ReviewEngine,
  type ReviewScopeMode,
} from '../domain/review.js';
import { parseRoleAssignReference, type CouncilSeat } from '../domain/roles.js';
import {
  formatAgentPresetSpec,
  formatBinding,
  formatTaskPolicyCompact,
  parseBindingSpec,
  parseExecutionModeStrict,
  parsePermissionModeStrict,
  parsePlanModeStrict,
  parseReasoningEffortStrict,
  parseTaskPhaseGateStrict,
  parseTaskPresetStrict,
  parseTaskStatusStrict,
  parseTaskTierStrict,
  parseTaskWorkflowStrict,
  parseVerificationModeStrict,
  type AgentBinding,
  type PermissionMode,
  type ProviderKind,
  type ReasoningEffort,
  type TaskArchiveFilter,
  type TaskExecutionPolicy,
  type TaskExecutionPolicyPatch,
} from '../domain/types.js';
import { createStreamRenderer, fmt, printJson, renderTable } from './render.js';
import { createTerminalPermissionPrompt, startChatRepl, type ReplOptions } from './repl.js';
import { startMissionDeckTui } from './tui/app.js';

function resolveCliBinding(
  app: OrcApp,
  opts: { readonly domain?: string; readonly agent?: string; readonly model?: string },
  permissionMode?: PermissionMode,
): AgentBinding | undefined {
  if (opts.agent) {
    return app.agents.resolveBindingOrPresetSpec(opts.agent, {
      ...(opts.model ? { model: opts.model } : {}),
      ...(permissionMode ? { permissionMode } : {}),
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
    await startMissionDeckTui(app, options);
    return;
  }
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

export function buildCli(appFactory: () => OrcApp = () => createOrcApp()): Command {
  const program = new Command();
  program
    .name('orc')
    .description(t('cli.program.desc'))
    .version('0.1.0')
    .enablePositionalOptions();

  async function withApp<T>(
    fn: (app: OrcApp) => Promise<T>,
    options: { readonly handleSignals?: boolean } = {},
  ): Promise<T> {
    const app = appFactory();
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
      return await fn(app);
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

        const permissionMode = explicitPermission ?? app.getUiPreferences().permissionMode;

        const domain = app.domains.resolve(opts.domain);
        const session = opts.session
          ? app.chat.getSession(opts.session)
          : app.chat.createChatSession({
              domainSlug: domain.slug,
              ...(binding ? { binding } : {}),
              ...(opts.cwd ? { cwd: opts.cwd } : {}),
            });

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
            ...(result.autoCreatedTask ? { autoCreatedTask: result.autoCreatedTask } : {}),
          });
        } else if (result.deniedPermissions && result.deniedPermissions.length > 0) {
          process.stderr.write(
            `${fmt.yellow(`Denied ${result.deniedPermissions.length} permission request(s). Pass '--permission auto' to allow tool execution.`)}\n`,
          );
        }
      });
    });

  // ---- domain ----
  const domainCmd = program.command('domain').description(t('cli.cmd.domain'));

  domainCmd
    .command('list')
    .description('List all domains')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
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
              t('cli.col.allowedProviders'),
              t('cli.col.defaultCwd'),
            ],
            domains.map((d) => [
              d.isActive ? '*' : '',
              d.slug,
              d.name,
              formatBinding(d.defaultBinding),
              d.allowedProviders?.join(',') ?? '*',
              d.defaultCwd ?? '-',
            ]),
          )}\n`,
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
    .option('--json', 'Output JSON')
    .action(async (slug: string, opts) => {
      await withApp(async (app) => {
        const created = app.domains.create({
          slug,
          name: opts.name,
          ...(opts.description ? { description: opts.description } : {}),
          ...(opts.cwd ? { defaultCwd: opts.cwd } : {}),
          ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
          ...(opts.agent ? { defaultBinding: parseBindingSpec(opts.agent) } : {}),
          ...(opts.allowedProviders
            ? {
                allowedProviders: String(opts.allowedProviders)
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
              }
            : {}),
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
    .option('--json', 'Output JSON')
    .action(async (slug: string, opts) => {
      await withApp(async (app) => {
        const active = app.domains.use(slug);
        if (opts.json) {
          printJson(active);
          return;
        }
        process.stdout.write(`${fmt.green(`Active domain set to '${active.slug}'`)}\n`);
      });
    });

  domainCmd
    .command('config <slug>')
    .description('Update domain-specific defaults and overrides')
    .option('--name <name>', 'Display name')
    .option('--description <text>', 'Description')
    .option('--cwd <dir>', 'Default working directory')
    .option('--system-prompt <text>', 'Domain-level system prompt')
    .option('--agent <spec>', 'Default agent binding (<native|pi|acp>:<id>[@model])')
    .option('--allowed-providers <ids>', 'Comma-separated allowed provider ids (empty to allow all)')
    .option('--json', 'Output JSON')
    .action(async (slug: string, opts) => {
      await withApp(async (app) => {
        const updated = app.domains.update(slug, {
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
                    : String(opts.allowedProviders)
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
              }
            : {}),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green(`Updated domain '${updated.slug}'`)}\n`);
      });
    });

  // ---- provider ----
  const providerCmd = program.command('provider').description(t('cli.cmd.provider'));

  providerCmd
    .command('list')
    .description('List configured LLM providers')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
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
                : p.secretRef?.startsWith('senv:')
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
    .description('Set the active LLM provider (focuses Ctrl+L model picker and default native/pi binding)')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const active = app.agents.useProvider(id);
        if (opts.json) {
          printJson(active);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Active provider set to '${active.id}'`)} (${active.defaultModel}, ${active.models.length} models)\n`,
        );
      });
    });

  providerCmd
    .command('enable <id>')
    .description('Enable a configured provider')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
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
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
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
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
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
    .option('--no-activate', 'Do not switch active provider to the newly added one')
    .option('--json', 'Output JSON')
    .action(async (catalogId: string, opts) => {
      await withApp(async (app) => {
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
          activate: opts.activate !== false,
        });
        if (opts.json) {
          printJson(saved);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Added provider '${saved.id}' from models.dev`)} (${saved.models.length} models, default ${saved.defaultModel}, key=${saved.apiKeyEnv ? `env:${saved.apiKeyEnv}` : 'local-secret'})\n`,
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
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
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
    .option('--json', 'Output JSON')
    .action(async (aliases: string[], opts) => {
      await withApp(async (app) => {
        const kind = opts.kind as ProviderKind | undefined;
        if (kind && kind !== 'openai-compatible' && kind !== 'anthropic') {
          throw new Error(`Invalid kind '${kind}'. Expected 'openai-compatible' or 'anthropic'.`);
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
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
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
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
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
    .description('Set default harness kind (native | pi | acp) while preserving other engine configs')
    .option('--provider <id>', 'Bind provider instance id (for native/pi)')
    .option('--model <model>', 'Bind model id (for native/pi)')
    .option('--acp-agent <id>', 'Set default ACP agent id (for acp)')
    .option('--readonly-only [bool]', '[Deprecated] Use --permission readonly or $permission readonly instead')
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
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green(`Default harness set to '${updated.defaultKind}'`)}\n`);
      });
    });

  agentCmd
    .command('timeout <acpAgentId>')
    .description('Configure ACP agent prompt/idle timeout and idle timeout action (warn | abort)')
    .option('--prompt-ms <ms>', 'Total wall-clock timeout in ms (0 disables hard cutoff; or 5000..86400000)')
    .option('--idle-ms <ms>', 'Silent probe threshold in ms (5000..3600000)')
    .option('--init-ms <ms>', 'ACP initialization timeout in ms (1000..120000)')
    .option('--idle-action <mode>', 'Action on suspected stuck idle: warn (default, non-destructive) or abort')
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
        const entry = app.agents.updateAcpAgentTimeouts(acpAgentId, {
          ...(opts.promptMs !== undefined ? { promptTimeoutMs: parseOptMs(opts.promptMs, '--prompt-ms')! } : {}),
          ...(opts.idleMs !== undefined ? { idleTimeoutMs: parseOptMs(opts.idleMs, '--idle-ms')! } : {}),
          ...(opts.initMs !== undefined ? { initTimeoutMs: parseOptMs(opts.initMs, '--init-ms')! } : {}),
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
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const config = app.agents.getAgentPresetsConfig();
        if (opts.json) {
          printJson(config);
          return;
        }
        if (config.presets.length === 0) {
          process.stdout.write(
            `${fmt.dim('(No presets configured — add one via `orc preset add <id> <spec> --effort <off|low|medium|high>`)')}\n`,
          );
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['#', 'Preset', 'Binding + Effort', 'Label', 'Description'],
            config.presets.map((p, idx) => [
              String(idx + 1),
              `${p.id === config.activePresetId ? '* ' : '  '}${p.id}`,
              formatAgentPresetSpec(p),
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
    .option('-e, --effort <level>', 'Reasoning effort: off | low | medium | high', 'medium')
    .option('--label <text>', 'Optional display label')
    .option('--desc <text>', 'Optional description')
    .option('-d, --domain <slug>', 'Domain context for validation')
    .option('--activate', 'Immediately activate this preset')
    .option('--json', 'Output JSON')
    .action(async (id: string, spec: string, opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const effort = parseReasoningEffortStrict(String(opts.effort));
        const binding = parseBindingSpec(spec, {
          ...(opts.model ? { model: String(opts.model) } : {}),
        });
        const saved = app.agents.saveAgentPreset({
          id,
          ...(opts.label ? { label: String(opts.label) } : {}),
          binding,
          reasoningEffort: effort,
          ...(opts.desc ? { description: String(opts.desc) } : {}),
          domain,
        });
        if (opts.activate) {
          app.agents.activateAgentPreset(saved.id, { domain });
          app.updateUiPreferences({
            reasoningEffort: saved.reasoningEffort,
            ...(saved.binding.harnessKind !== 'acp' ? { llmHarnessKind: saved.binding.harnessKind } : {}),
          });
        }
        if (opts.json) {
          printJson(saved);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Saved preset '${saved.id}'`)} -> ${formatAgentPresetSpec(saved)}\n`,
        );
      });
    });

  presetCmd
    .command('use <id>')
    .description('Activate a saved preset as the default agent + model + reasoning effort')
    .option('-d, --domain <slug>', 'Domain context')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const activated = app.agents.activateAgentPreset(id, { domain });
        app.updateUiPreferences({
          reasoningEffort: activated.preset.reasoningEffort,
          ...(activated.preset.binding.harnessKind !== 'acp'
            ? { llmHarnessKind: activated.preset.binding.harnessKind }
            : {}),
        });
        if (opts.json) {
          printJson(activated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Active preset -> '${activated.preset.id}'`)} (${formatAgentPresetSpec(activated.preset)})\n`,
        );
      });
    });

  presetCmd
    .command('remove <id>')
    .alias('rm')
    .description('Delete a saved preset')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts) => {
      await withApp(async (app) => {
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
    .option('--json', 'Output JSON')
    .action(async (id: string, positionRaw: string, opts) => {
      await withApp(async (app) => {
        const pos = Number.parseInt(positionRaw, 10);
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

  // ---- task ----
  const taskCmd = program.command('task').description(t('cli.cmd.task'));

  taskCmd
    .command('list')
    .description('List tasks in current (or specified / all) domain')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('-q, --query <query>', 'Fuzzy filter by code, title, problem, status, or tier')
    .option('--all', 'List tasks across all domains')
    .option('--archived', 'List archived tasks only')
    .option('--include-archived', 'Include both active and archived tasks')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const archived: TaskArchiveFilter = opts.archived
          ? 'only'
          : opts.includeArchived
            ? 'all'
            : 'exclude';
        const tasks = opts.query
          ? app.planner
              .searchTasks(String(opts.query), {
                ...(opts.domain ? { domainSlug: opts.domain } : {}),
                allDomains: Boolean(opts.all),
                archived,
              })
              .map((m) => m.item)
          : app.planner.listTasks(opts.domain, Boolean(opts.all), { archived });
        if (opts.json) {
          printJson({ tasks });
          return;
        }
        process.stdout.write(
          tasks.length > 0
            ? `${renderTable(
                ['Code', 'Tier', 'Status', 'Archived', 'Permission', 'Policy', 'Plan', 'Title', 'CWD'],
                tasks.map((t) => [
                  t.autoCreated ? `${t.code}*` : t.code,
                  t.tier,
                  t.status,
                  t.archivedAt ? t.archivedAt.slice(0, 16).replace('T', ' ') : '-',
                  t.permissionMode ?? '-',
                  formatTaskPolicyCompact(t.policy),
                  t.activePlanVersion ? `v${t.activePlanVersion}` : '-',
                  t.title.slice(0, 40),
                  t.cwd,
                ]),
              )}\n`
            : `${fmt.dim('(No tasks found)')}\n`,
        );
      });
    });

  taskCmd
    .command('new <title>')
    .description('Create a new structured task')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('-p, --problem <text>', 'Detailed problem statement (defaults to title)')
    .option('--preset <preset>', 'Task launch preset: ship | shape | fix | epic | research')
    .option('--workflow <workflow>', 'Task workflow override: orchestrator | sage')
    .option('--tier <tier>', 'Preset tier label & default policy: simple | medium | complex')
    .option('--plan-mode <mode>', 'Plan policy override: none | light | formal')
    .option('--exec-mode <mode>', 'Execution policy override: direct | dag')
    .option('--verify-mode <mode>', 'Verification policy override: quick | strict')
    .option('--require-explore', 'Require/enable reconnaissance phase')
    .option('--phase-gate <gate>', 'Workspace write gate: none | plan_approval | readonly_only')
    .option('--permission <mode>', 'Permission mode: readonly | ask | auto (defaults to current preference)')
    .option('--cwd <dir>', 'Working directory')
    .option('--worktree', 'Force creating an isolated Git worktree for this task')
    .option('--no-worktree', 'Disable Git worktree isolation for this task')
    .option('--base <ref>', 'Base Git ref when creating the task worktree (defaults to HEAD)')
    .option('-a, --agent <spec>', 'Orchestrator agent binding (<native|pi|acp>:<id>[@model])')
    .option('-m, --model <model>', 'Model override')
    .option('--json', 'Output JSON')
    .action(async (title: string, opts, cmd) => {
      await withApp(async (app) => {
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const binding = opts.agent
          ? parseBindingSpec(opts.agent, { ...(opts.model ? { model: opts.model } : {}) })
          : undefined;
        const preset = opts.preset ? parseTaskPresetStrict(String(opts.preset)) : undefined;
        const workflow = opts.workflow ? parseTaskWorkflowStrict(String(opts.workflow)) : undefined;
        const tier = opts.tier ? parseTaskTierStrict(String(opts.tier)) : undefined;
        const wtSource = cmd.getOptionValueSource?.('worktree');
        const useWorktree: boolean | undefined =
          wtSource === 'cli' ? Boolean(opts.worktree) : undefined;
        const baseRef = typeof opts.base === 'string' && opts.base.trim() ? opts.base.trim() : undefined;
        const policyPatch: Partial<TaskExecutionPolicy> = {
          ...(workflow ? { workflow } : {}),
          ...(workflow === 'sage' && opts.requireExplore === undefined
            ? { requireExplore: true }
            : {}),
          ...(opts.planMode ? { planMode: parsePlanModeStrict(String(opts.planMode)) } : {}),
          ...(opts.execMode ? { executionMode: parseExecutionModeStrict(String(opts.execMode)) } : {}),
          ...(opts.verifyMode
            ? { verificationMode: parseVerificationModeStrict(String(opts.verifyMode)) }
            : {}),
          ...(opts.requireExplore ? { requireExplore: true } : {}),
          ...(opts.phaseGate ? { phaseGate: parseTaskPhaseGateStrict(String(opts.phaseGate)) } : {}),
        };
        const hasPolicy = Object.keys(policyPatch).length > 0;
        let task = app.planner.createTask({
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          title,
          problem: opts.problem ?? title,
          ...(preset ? { preset } : {}),
          ...(tier ? { tier } : {}),
          ...(hasPolicy ? { policy: policyPatch } : {}),
          ...(useWorktree !== undefined ? { useWorktree } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(binding ? { binding } : {}),
        });
        const wtRes = await app.worktrees
          .ensureTaskWorktree(task.id, {
            ...(useWorktree !== undefined ? { useWorktree } : {}),
            ...(baseRef ? { baseRef } : {}),
          })
          .catch(() => undefined);
        if (wtRes?.task) {
          task = wtRes.task;
        }
        if (opts.json) {
          printJson(task);
          return;
        }
        const wtLine = formatTaskWorktreeLine(task.worktree);
        process.stdout.write(
          `${fmt.green(`Created task ${task.code}`)} [${task.tier} · ${formatTaskPolicyCompact(task.policy)}]: ${task.title}\n` +
            (wtLine ? `  worktree: ${fmt.cyan(wtLine)}\n` : ''),
        );
      });
    });

  taskCmd
    .command('promote <sessionId>')
    .description('Promote an existing general chat session into a structured task')
    .option('-t, --title <title>', 'Task title override')
    .option('-p, --problem <text>', 'Problem statement override')
    .option('--no-worktree', 'Disable Git worktree isolation for the promoted task')
    .option('--json', 'Output JSON')
    .action(async (sessionId: string, opts, cmd) => {
      await withApp(async (app) => {
        const wtSource = cmd.getOptionValueSource?.('worktree');
        const useWorktree: boolean | undefined =
          wtSource === 'cli' ? Boolean(opts.worktree) : undefined;
        let task = app.planner.promoteSessionToTask(sessionId, {
          ...(opts.title ? { title: opts.title } : {}),
          ...(opts.problem ? { problem: opts.problem } : {}),
          ...(useWorktree === false ? { policy: { noWorktree: true } } : {}),
        });
        const wtRes = await app.worktrees
          .ensureTaskWorktree(task.id, {
            ...(useWorktree !== undefined ? { useWorktree } : {}),
          })
          .catch(() => undefined);
        if (wtRes?.task) {
          task = wtRes.task;
        }
        if (opts.json) {
          printJson(task);
          return;
        }
        const wtLine = formatTaskWorktreeLine(task.worktree);
        process.stdout.write(
          `${fmt.green(`Promoted session ${sessionId} -> task ${task.code}`)}\n` +
            (wtLine ? `  worktree: ${fmt.cyan(wtLine)}\n` : ''),
        );
      });
    });

  taskCmd
    .command('show <taskRef>')
    .description('Show task overview, active plan, and subtasks (supports exact code or unique fuzzy query, including archived)')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'all',
        });
        const overview = app.orchestrator.getOverview(resolved.id);
        if (opts.json) {
          printJson(overview);
          return;
        }
        const wtShowLine = formatTaskWorktreeLine(overview.task.worktree);
        process.stdout.write(
          `${fmt.bold(`${overview.task.code}: ${overview.task.title}`)}  tier=${fmt.cyan(overview.task.tier)}  status=${fmt.yellow(overview.task.status)}${overview.task.archivedAt ? `  archived=${overview.task.archivedAt}` : ''}  permission=${overview.task.permissionMode ?? app.getUiPreferences().permissionMode}  policy=${formatTaskPolicyCompact(overview.task.policy)}${overview.task.autoCreated ? '  [auto]' : ''}\n` +
            `allowed-next: ${overview.allowedNextStatuses.join(', ') || '(none)'}\n` +
            `cwd: ${overview.task.cwd}\n` +
            (wtShowLine ? `worktree: ${fmt.cyan(wtShowLine)}\n` : '') +
            `problem: ${overview.task.problem}\n` +
            (overview.task.routeReason ? `route-reason: ${overview.task.routeReason}\n` : '') +
            (overview.task.verificationSummary
              ? `verification: ${overview.task.verificationSummary}\n`
              : '') +
            '\n',
        );
        if (overview.plan) {
          process.stdout.write(
            `${fmt.bold(`Plan v${overview.plan.version} (${overview.plan.status}):`)}\n${overview.plan.markdown}\n\n`,
          );
        }
        if (overview.subtasks.length > 0) {
          process.stdout.write(
            `${renderTable(
              ['Key', 'Status', 'Depends', 'Agent + Model', 'Attempts', 'Title'],
              overview.subtasks.map((s) => [
                s.key,
                s.status,
                s.dependsOn.join(',') || '-',
                formatBinding(s.binding),
                String(s.attempts),
                s.title.slice(0, 40),
              ]),
            )}\n\n`,
          );
        }
        if (overview.transitions.length > 0) {
          process.stdout.write(
            `${fmt.bold('State & Policy History:')}\n${renderTable(
              ['Time', 'From -> To', 'Tier', 'Actor', 'Reason'],
              overview.transitions.slice(-10).map((tr) => [
                tr.createdAt.slice(0, 19),
                `${tr.fromStatus} -> ${tr.toStatus}`,
                tr.fromTier === tr.toTier ? tr.toTier : `${tr.fromTier} -> ${tr.toTier}`,
                tr.actor,
                (tr.reason ?? '-').slice(0, 56),
              ]),
            )}\n`,
          );
        }
      });
    });

  taskCmd
    .command('policy <taskRef>')
    .description('Dynamically adjust a task tier preset or execution policy dimensions mid-flight')
    .option('--preset <preset>', 'Task launch preset: ship | shape | fix | epic | research')
    .option('--tier <tier>', 'Preset tier: simple | medium | complex')
    .option('--plan-mode <mode>', 'Plan mode: none | light | formal')
    .option('--exec-mode <mode>', 'Execution mode: direct | dag')
    .option('--verify-mode <mode>', 'Verification mode: quick | strict')
    .option('--require-explore', 'Enable reconnaissance phase')
    .option('--no-require-explore', 'Disable reconnaissance phase')
    .option('--phase-gate <gate>', 'Workspace write gate: none | plan_approval | readonly_only')
    .option('-r, --reason <text>', 'Reason for adjusting policy')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const patch: TaskExecutionPolicyPatch = {
          ...(opts.preset ? { preset: parseTaskPresetStrict(String(opts.preset)) } : {}),
          ...(opts.tier ? { tier: parseTaskTierStrict(String(opts.tier)) } : {}),
          ...(opts.planMode ? { planMode: parsePlanModeStrict(String(opts.planMode)) } : {}),
          ...(opts.execMode ? { executionMode: parseExecutionModeStrict(String(opts.execMode)) } : {}),
          ...(opts.verifyMode
            ? { verificationMode: parseVerificationModeStrict(String(opts.verifyMode)) }
            : {}),
          ...(opts.requireExplore !== undefined
            ? { requireExplore: Boolean(opts.requireExplore) }
            : {}),
          ...(opts.phaseGate ? { phaseGate: parseTaskPhaseGateStrict(String(opts.phaseGate)) } : {}),
        };
        const updated = app.planner.updateTaskPolicy(taskRef, patch, {
          ...(opts.reason ? { reason: String(opts.reason) } : {}),
          actor: 'user',
        });
        const allowedNextStatuses = app.planner.getAllowedNextStatuses(updated.id);
        if (opts.json) {
          printJson({ task: updated, allowedNextStatuses });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Updated policy for ${updated.code}`)}: tier=${updated.tier} policy=${formatTaskPolicyCompact(updated.policy)} (next: ${allowedNextStatuses.join(', ')})\n`,
        );
      });
    });

  taskCmd
    .command('transition <taskRef> <toStatus>')
    .alias('status')
    .description('Transition a task through the unified state machine (enforcing policy gates)')
    .option('-r, --reason <text>', 'Reason for transition')
    .option('--verification <summary>', 'Verification summary when moving to verifying/completed')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, toStatusRaw: string, opts) => {
      await withApp(async (app) => {
        const toStatus = parseTaskStatusStrict(toStatusRaw);
        const res = app.planner.transitionTask(taskRef, toStatus, {
          ...(opts.reason ? { reason: String(opts.reason) } : {}),
          ...(opts.verification ? { verificationSummary: String(opts.verification) } : {}),
          actor: 'user',
        });
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Task ${res.task.code} -> ${res.task.status}`)}\n`,
        );
      });
    });

  taskCmd
    .command('complete <taskRef>')
    .description('Complete a task (auto-fills verification summary from latest handoff if omitted)')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--verification <summary>', 'Verification evidence / test summary')
    .option('-r, --reason <text>', 'Completion reason')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const completed = opts.verification
          ? app.handoffs.completeTaskFromMain(resolved.id, {
              verificationSummary: String(opts.verification),
              ...(opts.reason ? { reason: String(opts.reason) } : {}),
              actor: 'user',
            })
          : app.handoffs.completeTaskFromMain(resolved.id, {
              ...(opts.reason ? { reason: String(opts.reason) } : {}),
              actor: 'user',
            });
        if (opts.json) {
          printJson(completed);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Completed task ${completed.code}`)}${completed.verificationSummary ? `: ${completed.verificationSummary}` : ''}\n`,
        );
      });
    });

  taskCmd
    .command('inbox')
    .description('List pending (or recent) human-readable background task handoff reports')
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
          process.stdout.write(`${fmt.dim('(No task handoffs in inbox)')}\n`);
          return;
        }
        for (const h of handoffs) {
          process.stdout.write(
            `${fmt.bold(`${h.taskCode}`)} [${h.currentTaskStatus} · ${h.deliveryState} · ${h.summarySource}] ${h.taskTitle}\n${h.summaryMarkdown}\n\n`,
          );
        }
      });
    });

  taskCmd
    .command('ack [taskRef]')
    .description('Acknowledge pending task handoff report(s) as read/dismissed (code, query, or all)')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string | undefined, opts) => {
      await withApp(async (app) => {
        const refs = taskRef && taskRef.toLowerCase() !== 'all' ? [taskRef] : undefined;
        const targets = app.handoffs.resolveHandoffsForAction(opts.domain, refs);
        const count = app.handoffs.markDismissed(
          targets.map((h) => h.id),
          opts.domain,
        );
        if (opts.json) {
          printJson({ updatedCount: count, taskCodes: targets.map((h) => h.taskCode) });
          return;
        }
        if (count === 0) {
          process.stdout.write(`${fmt.dim('(No pending task handoffs to acknowledge)')}\n`);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Acknowledged ${count} task handoff(s):`)} ${targets.map((h) => h.taskCode).join(', ')}\n`,
        );
      });
    });

  taskCmd
    .command('reply <taskRef> <prompt>')
    .description('Send a follow-up turn to an existing task in background and await its updated result')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--permission <mode>', 'Permission mode: readonly | ask | auto')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, prompt: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const handle = app.backgroundTasks.dispatchTaskTurn({
          taskRef: resolved.id,
          input: prompt,
          displayInput: prompt,
          ...(permissionMode ? { permissionMode } : {}),
        });
        const finished = await handle.promise;
        const latestHandoff = app.handoffs.getLatestForTask(finished.id);
        if (opts.json) {
          printJson({ task: finished, handoff: latestHandoff ?? null });
          return;
        }
        process.stdout.write(
          `${fmt.green(`Replied to ${finished.code}`)} -> ${finished.status}\n${latestHandoff ? `${latestHandoff.summaryMarkdown}\n` : ''}`,
        );
      });
    });

  taskCmd
    .command('archive <taskRef>')
    .description('Archive a task (stops running background work, preserves history, moves out of active list)')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('-r, --reason <text>', 'Archive reason')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const res = app.backgroundTasks.archiveTask(
          resolved.id,
          opts.reason ? String(opts.reason) : undefined,
        );
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Archived task ${res.task.code}`)}: ${res.task.title}\n`,
        );
      });
    });

  taskCmd
    .command('unarchive <taskRef>')
    .description('Restore an archived task back to active task list')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'only',
        });
        const task = app.backgroundTasks.unarchiveTask(resolved.id);
        if (opts.json) {
          printJson(task);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Unarchived task ${task.code}`)}: ${task.title}\n`,
        );
      });
    });

  taskCmd
    .command('rm <taskRef>')
    .aliases(['delete', 'del'])
    .description('Permanently delete an archived task by exact task code (requires archiving first and --yes in non-TTY)')
    .option('-y, --yes', 'Confirm permanent deletion without interactive prompt')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const cleaned = taskRef.trim();
        const exact = app.store.getTaskByRef(cleaned);
        if (!exact) {
          throw new Error(
            `Exact task code '${taskRef}' not found. Permanent deletion requires an exact task code (e.g. P-1), not a fuzzy title query.`,
          );
        }
        if (!exact.archivedAt) {
          throw new Error(
            `Cannot permanently delete active task '${exact.code}'. Archive it first via 'orc task archive ${exact.code}'.`,
          );
        }
        if (!opts.yes) {
          if (!process.stdin.isTTY || !process.stdout.isTTY || opts.json) {
            throw new Error(
              `Permanent deletion of archived task '${exact.code}' requires '--yes' in non-interactive or JSON mode.`,
            );
          }
          const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
            terminal: true,
          });
          try {
            const answer = (
              await rl.question(
                fmt.yellow(`Permanently delete archived task ${exact.code} (${exact.title})? [y/N]: `),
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
        const res = app.backgroundTasks.abortTask(exact.id);
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Deleted task ${res.task.code}`)}: ${res.task.title}\n`,
        );
      });
    });

  taskCmd
    .command('cancel <taskRef>')
    .description('Mark a task cancelled while keeping its history')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('-r, --reason <text>', 'Cancellation reason')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const res = app.backgroundTasks.cancelTask(
          resolved.id,
          opts.reason ? String(opts.reason) : undefined,
        );
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Cancelled task ${res.task.code}`)}: ${res.task.title}\n`,
        );
      });
    });

  taskCmd
    .command('rename <taskRef> <title>')
    .description('Rename a task title')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, title: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const updated = app.planner.renameTask(resolved.id, title);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Renamed task ${updated.code}`)} -> ${updated.title}\n`,
        );
      });
    });

  taskCmd
    .command('prune')
    .alias('clean')
    .description('Delete archived completed and cancelled tasks in the current (or specified) domain')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--all', 'Also delete archived failed tasks')
    .option('--failed', 'Alias of --all: also delete archived failed tasks')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const deleted = app.backgroundTasks.pruneClosedTasks({
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          includeFailed: Boolean(opts.all || opts.failed),
        });
        if (opts.json) {
          printJson({ deleted, count: deleted.length });
          return;
        }
        if (deleted.length === 0) {
          process.stdout.write(`${fmt.dim('(No closed tasks to prune)')}\n`);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Pruned ${deleted.length} task(s):`)} ${deleted.map((t) => t.code).join(', ')}\n`,
        );
      });
    });

  taskCmd
    .command('plan <taskRef>')
    .description('Generate a structured 4-section implementation plan via mature agent')
    .option('-a, --agent <spec>', 'Agent binding override')
    .option('-m, --model <model>', 'Model override')
    .option('--permission <mode>', 'Permission mode: readonly | ask | auto', 'readonly')
    .option('--thinking', 'Show thinking stream')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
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
        const res = await app.planner.generatePlan(taskRef, {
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
          `\n${fmt.green(`Plan v${res.plan.version} generated for ${res.task.code}`)} (status: ${res.task.status})\n`,
        );
      });
    });

  taskCmd
    .command('revise <taskRef> <feedback>')
    .description('Revise the active plan into a new version')
    .option('-a, --agent <spec>', 'Agent binding override')
    .option('-m, --model <model>', 'Model override')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, feedback: string, opts) => {
      await withApp(async (app) => {
        const overrideBinding = opts.agent
          ? parseBindingSpec(opts.agent, { ...(opts.model ? { model: opts.model } : {}) })
          : undefined;
        const renderer = opts.json ? undefined : createStreamRenderer();
        const res = await app.planner.revisePlan(taskRef, feedback, {
          ...(overrideBinding ? { overrideBinding } : {}),
          ...(renderer ? { onEvent: renderer.onEvent } : {}),
        });
        renderer?.flush();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(`\n${fmt.green(`Plan v${res.plan.version} revised for ${res.task.code}`)}\n`);
      });
    });

  taskCmd
    .command('approve <taskRef>')
    .description('Approve the active (or specific) plan version')
    .option('--version <n>', 'Specific plan version number')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const ver = opts.version ? Number.parseInt(String(opts.version), 10) : undefined;
        const res = app.planner.approvePlan(taskRef, ver);
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(`${fmt.green(`Approved Plan v${res.plan.version} for ${res.task.code}`)}\n`);
      });
    });

  taskCmd
    .command('split <taskRef>')
    .description('Decompose the task plan into a validated DAG of subtasks using the orchestrator agent')
    .option('-a, --agent <spec>', 'Agent binding override')
    .option('-m, --model <model>', 'Model override')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const overrideBinding = opts.agent
          ? parseBindingSpec(opts.agent, { ...(opts.model ? { model: opts.model } : {}) })
          : undefined;
        const res = await app.orchestrator.splitTaskWithAgent(taskRef, {
          ...(overrideBinding ? { overrideBinding } : {}),
        });
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Key', 'Depends', 'Agent + Model', 'Title'],
            res.subtasks.map((s) => [
              s.key,
              s.dependsOn.join(',') || '-',
              formatBinding(s.binding),
              s.title,
            ]),
          )}\n`,
        );
      });
    });

  taskCmd
    .command('run <taskRef>')
    .description('Execute task (direct execution for direct policy with no subtasks, or subtask DAG)')
    .option('-c, --concurrency <n>', 'Max parallel subtasks', '1')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--continue-on-error', 'Continue independent branches if a subtask fails')
    .option('--verify-gate', 'Stop in verifying status instead of auto-completing')
    .option('--thinking', 'Render thinking stream')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const concurrency = Math.max(1, Number.parseInt(String(opts.concurrency), 10) || 1);
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const renderer = opts.json
          ? undefined
          : createStreamRenderer({ ...(opts.thinking ? { showThinking: true } : {}) });

        const taskForPerm = app.store.getTaskByRef(taskRef);
        const effectivePermissionMode: PermissionMode =
          permissionMode ?? taskForPerm?.permissionMode ?? app.getUiPreferences().permissionMode;
        const res = await withCliPermissionPrompt(
          effectivePermissionMode,
          Boolean(opts.json),
          (onAskPermission) =>
            app.orchestrator.runTask(taskRef, {
              concurrency,
              ...(permissionMode ? { permissionMode } : {}),
              ...(onAskPermission ? { onAskPermission } : {}),
              continueOnError: Boolean(opts.continueOnError),
              enterVerifying: Boolean(opts.verifyGate),
              ...(renderer ? { onDirectEvent: (ev) => renderer.onEvent(ev) } : {}),
              onSubtaskStart: (sub, agentRef, model) => {
                if (!opts.json) {
                  process.stdout.write(
                    `\n${fmt.bold(`==> [${sub.key}] ${sub.title}`)} ${fmt.dim(`(${agentRef}${model ? `@${model}` : ''})`)}\n`,
                  );
                }
              },
              ...(renderer ? { onSubtaskEvent: (_sub, ev) => renderer.onEvent(ev) } : {}),
              onSubtaskFinish: (sub, warnings) => {
                if (!opts.json) {
                  renderer?.flush();
                  for (const w of warnings) process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
                  process.stdout.write(`${fmt.green(`✓ [${sub.key}] completed`)}\n`);
                }
              },
              onSubtaskError: (sub, err) => {
                if (!opts.json) {
                  renderer?.flush();
                  process.stdout.write(`${fmt.red(`✗ [${sub.key}] failed: ${err}`)}\n`);
                }
              },
            }),
        );
        renderer?.flush();

        if (res.failedKeys.length > 0 || res.task.status === 'failed') {
          process.exitCode = 1;
        }
        if (opts.json) {
          printJson(res);
          return;
        }
        if (!renderer?.hasWrittenText() && res.directReply) {
          process.stdout.write(`${res.directReply.trimEnd()}\n`);
        } else if (!res.directReply && res.directSummary) {
          process.stdout.write(`\n${res.directSummary}\n`);
        }
        process.stdout.write(
          `\n${fmt.bold(`Task ${res.task.code} -> ${res.task.status}`)}\n`,
        );
      });
    });

  taskCmd
    .command('pause <taskRef>')
    .description('Pause a task and persist a breakpoint checkpoint')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('-r, --reason <text>', 'Reason for pausing')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const res = app.orchestrator.pauseTask(
          resolved.id,
          opts.reason ? String(opts.reason) : undefined,
        );
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Paused task ${res.task.code}`)}${res.checkpoint ? ` (checkpoint v${res.checkpoint.version} saved)` : ''}\n`,
        );
      });
    });

  taskCmd
    .command('resume <taskRef>')
    .description('Recover an active or archived task from its breakpoint and automatically continue execution (pass --no-run for snapshot only)')
    .option('-d, --domain <slug>', 'Target domain slug for fuzzy matching')
    .option('--no-run', 'Only recover interrupted subtasks and print breakpoint snapshot without executing')
    .option('--retry-failed', 'Reset failed subtasks back to ready before resuming')
    .option('--prompt <text>', 'Optional follow-up instruction when resuming')
    .option('-c, --concurrency <n>', 'Max parallel subtasks (for DAG tasks)', '1')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--continue-on-error', 'Continue independent branches if a subtask fails')
    .option('--verify-gate', 'Stop in verifying status instead of auto-completing')
    .option('--thinking', 'Render thinking stream')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'all',
        });
        const resetFailed = opts.retryFailed
          ? true
          : resolved.status === 'failed';

        if (opts.run === false) {
          const snap = app.orchestrator.resumeTask(resolved.id, { resetFailed });
          if (opts.json) {
            printJson({ mode: 'snapshot_only', ...snap });
            return;
          }
          process.stdout.write(
            `${fmt.green(`Recovered breakpoint for ${snap.task.code}`)} (${snap.task.status})\n` +
              (snap.checkpoint
                ? `Checkpoint v${snap.checkpoint.version} (${snap.checkpoint.stage}) -> ${snap.checkpoint.nextAction}\n`
                : '') +
              (snap.recoveredSubtaskKeys.length > 0
                ? `Recovered subtasks: ${snap.recoveredSubtaskKeys.join(', ')}\n`
                : '') +
              (snap.subtasks.length > 0
                ? `Subtasks: ${snap.completedSubtasks.length}/${snap.subtasks.length} completed (${snap.remainingSubtasks.length} remaining)\n`
                : ''),
          );
          return;
        }

        const concurrency = Math.max(1, Number.parseInt(String(opts.concurrency), 10) || 1);
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const renderer = opts.json
          ? undefined
          : createStreamRenderer({ ...(opts.thinking ? { showThinking: true } : {}) });

        const effectivePermissionMode: PermissionMode =
          permissionMode ?? resolved.permissionMode ?? app.getUiPreferences().permissionMode;
        const { resumed, finalTask } = await withCliPermissionPrompt(
          effectivePermissionMode,
          Boolean(opts.json),
          async (onAskPermission) => {
            const dispatched = app.backgroundTasks.dispatchResumeTask({
              taskRef: resolved.id,
              resetFailed,
              ...(opts.prompt ? { prompt: String(opts.prompt) } : {}),
              concurrency,
              ...(permissionMode ? { permissionMode } : {}),
              ...(onAskPermission ? { onAskPermission } : {}),
              continueOnError: Boolean(opts.continueOnError),
              enterVerifying: Boolean(opts.verifyGate),
              ...(renderer
                ? {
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
                  }
                : {}),
            });
            const doneTask = await dispatched.handle.promise;
            return { resumed: dispatched, finalTask: doneTask };
          },
        );

        renderer?.flush();
        const finalSubtasks = app.store.listSubtasks(finalTask.id);

        if (finalTask.status === 'failed') process.exitCode = 1;
        if (opts.json) {
          printJson({
            mode: resumed.mode,
            task: finalTask,
            recoveredSubtaskKeys: resumed.snapshot?.recoveredSubtaskKeys ?? [],
            subtasks: finalSubtasks,
          });
          return;
        }
        process.stdout.write(
          `\n${fmt.bold(`Resumed ${finalTask.code} (${resumed.mode}) -> ${finalTask.status}`)}\n`,
        );
      });
    });

  taskCmd
    .command('logs <taskRef> [subtaskKey]')
    .description('Inspect run history and events for a task or specific subtask')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, subtaskKey: string | undefined, opts) => {
      await withApp(async (app) => {
        const logs = app.orchestrator.getLogs(taskRef, subtaskKey);
        if (opts.json) {
          printJson({ logs });
          return;
        }
        process.stdout.write(
          logs.length > 0
            ? `${renderTable(
                ['Run', 'Status', 'Agent', 'Model', 'Events', 'Started', 'Error'],
                logs.map((l) => [
                  l.run.id,
                  l.run.status,
                  l.run.agentRef,
                  l.run.model ?? '-',
                  String(l.events.length),
                  l.run.startedAt.slice(0, 19),
                  l.run.error?.slice(0, 36) ?? '',
                ]),
              )}\n`
            : `${fmt.dim('(No runs recorded)')}\n`,
        );
      });
    });

  // ---- subtask ----
  const subtaskCmd = program.command('subtask').description(t('cli.cmd.subtask'));

  subtaskCmd
    .command('list <taskRef>')
    .description('List subtasks for a task')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const subtasks = app.orchestrator.listSubtasks(taskRef);
        if (opts.json) {
          printJson({ subtasks });
          return;
        }
        process.stdout.write(
          `${renderTable(
            ['Key', 'Status', 'Depends', 'Agent + Model', 'Attempts', 'Title'],
            subtasks.map((s) => [
              s.key,
              s.status,
              s.dependsOn.join(',') || '-',
              formatBinding(s.binding),
              String(s.attempts),
              s.title,
            ]),
          )}\n`,
        );
      });
    });

  subtaskCmd
    .command('add <taskRef> <key> <title>')
    .description('Manually add a subtask to a task')
    .requiredOption('-o, --objective <text>', 'Executable objective')
    .option('--acceptance <text>', 'Acceptance criteria', '')
    .option('--depends <keys>', 'Comma-separated upstream subtask keys')
    .option('-a, --agent <spec>', 'Agent binding (<native|pi|acp>:<id>[@model])')
    .option('-m, --model <model>', 'Model override')
    .option('-p, --permission <mode>', 'Permission mode: readonly | ask | auto')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, key: string, title: string, opts) => {
      await withApp(async (app) => {
        const binding = opts.agent
          ? parseBindingSpec(opts.agent, {
              ...(opts.model ? { model: opts.model } : {}),
              ...(opts.permission ? { permissionMode: opts.permission as PermissionMode } : {}),
            })
          : undefined;
        const sub = app.orchestrator.addSubtask(taskRef, {
          key,
          title,
          objective: opts.objective,
          acceptance: opts.acceptance,
          dependsOn: opts.depends
            ? String(opts.depends)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : [],
          ...(binding ? { binding } : {}),
        });
        if (opts.json) {
          printJson(sub);
          return;
        }
        process.stdout.write(`${fmt.green(`Added subtask ${sub.key}`)} (${formatBinding(sub.binding)})\n`);
      });
    });

  subtaskCmd
    .command('assign <taskRef> <subtaskKey> <agentSpec>')
    .description('Bind a preset, agent + model, or specialist role (`role:<id>`) to a subtask (or "inherit" to reset)')
    .option('-m, --model <model>', 'Model id override')
    .option('-p, --permission <mode>', 'Permission mode: readonly | ask | auto')
    .option('--effort <level>', 'Reasoning effort: off | low | medium | high')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, subtaskKey: string, agentSpec: string, opts) => {
      await withApp(async (app) => {
        const parsedRole = parseRoleAssignReference(agentSpec);
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const updated = parsedRole
          ? app.orchestrator.assignSubtaskRole(taskRef, subtaskKey, parsedRole)
          : app.orchestrator.assignSubtask(
              taskRef,
              subtaskKey,
              agentSpec.toLowerCase() === 'inherit'
                ? null
                : app.agents.resolveBindingOrPresetSpec(agentSpec, {
                    ...(opts.model ? { model: opts.model } : {}),
                    ...(opts.permission ? { permissionMode: opts.permission as PermissionMode } : {}),
                    ...(effort ? { reasoningEffort: effort } : {}),
                  }).binding,
              ...(agentSpec.toLowerCase() === 'inherit' ? [{ roleId: null }] : []),
            );
        if (opts.json) {
          printJson(updated);
          return;
        }
        const label = updated.roleId ? `role:${updated.roleId}` : formatBinding(updated.binding);
        process.stdout.write(`${fmt.green(`Assigned ${updated.key}`)} -> ${label}\n`);
      });
    });

  subtaskCmd
    .command('run <taskRef> <subtaskKey>')
    .description('Run a single subtask directly')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, subtaskKey: string, opts) => {
      await withApp(async (app) => {
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const renderer = opts.json ? undefined : createStreamRenderer();
        const res = await app.orchestrator.runSubtask(taskRef, subtaskKey, {
          ...(permissionMode ? { permissionMode } : {}),
          ...(renderer
            ? {
                callbacks: {
                  onSubtaskEvent: (_s, ev) => renderer.onEvent(ev),
                },
              }
            : {}),
        });
        renderer?.flush();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(`${fmt.green(`✓ [${res.subtask.key}] completed`)}\n`);
      });
    });

  subtaskCmd
    .command('retry <taskRef> <subtaskKey>')
    .description('Retry a subtask, optionally switching to another agent + model')
    .option('-a, --agent <spec>', 'New agent binding (<native|pi|acp>:<id>[@model])')
    .option('-m, --model <model>', 'New model override')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, subtaskKey: string, opts) => {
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
        const res = await app.orchestrator.retrySubtask(taskRef, subtaskKey, {
          ...(newBinding ? { newBinding } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(renderer
            ? {
                callbacks: {
                  onSubtaskEvent: (_s, ev) => renderer.onEvent(ev),
                },
              }
            : {}),
        });
        renderer?.flush();
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(`${fmt.green(`✓ [${res.subtask.key}] retry completed`)}\n`);
      });
    });

  subtaskCmd
    .command('attach <taskRef> <subtaskKey> [message]')
    .description('Attach interactively to a subtask agent session, or send a one-shot follow-up')
    .option('-p, --permission <mode>', 'Permission mode override: readonly | ask | auto')
    .option('--output-mode <mode>', 'Reply output mode: standard | minimal')
    .option('--plain', 'Use plain readline REPL instead of interactive TUI')
    .option('--json', 'Output JSON (one-shot mode)')
    .action(async (taskRef: string, subtaskKey: string, message: string | undefined, opts) => {
      await withApp(async (app) => {
        const permissionMode = opts.permission
          ? parsePermissionModeStrict(String(opts.permission))
          : undefined;
        const outputMode = opts.outputMode ? requireOutputMode(String(opts.outputMode)) : undefined;
        if (!message) {
          await startInteractiveConsole(app, {
            taskRef,
            subtaskKey,
            permissionMode: permissionMode ?? app.planner.resolveTaskPermissionMode(taskRef),
            ...(outputMode ? { outputMode } : {}),
            ...(opts.plain ? { plain: true } : {}),
          });
          return;
        }
        const renderer = opts.json ? undefined : createStreamRenderer();
        const res = await app.orchestrator.chatWithSubtask(taskRef, subtaskKey, message, {
          ...(permissionMode ? { permissionMode } : {}),
          ...(outputMode ? { outputMode } : {}),
          ...(renderer ? { onEvent: renderer.onEvent } : {}),
        });
        renderer?.flush();
        if (opts.json) {
          printJson(res);
          return;
        }
      });
    });

  subtaskCmd
    .command('complete <taskRef> <subtaskKey>')
    .description('Manually mark a subtask completed after interactive takeover')
    .requiredOption('-s, --summary <text>', 'Completion summary for downstream handoff')
    .option('--artifacts <files>', 'Comma-separated artifact paths')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, subtaskKey: string, opts) => {
      await withApp(async (app) => {
        const artifacts = opts.artifacts
          ? String(opts.artifacts)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
        const sub = app.orchestrator.markSubtaskCompleted(taskRef, subtaskKey, opts.summary, artifacts);
        if (opts.json) {
          printJson(sub);
          return;
        }
        process.stdout.write(`${fmt.green(`Marked ${sub.key} completed`)}\n`);
      });
    });

  // ---- role (6-Role Pantheon & Council Configuration) ----
  const roleCmd = program
    .command('role')
    .description(t('cli.cmd.role'));

  roleCmd
    .command('list')
    .description('List all 6 specialist roles and their harness+model bindings')
    .option('-d, --domain <slug>', 'Domain context for inherited binding preview')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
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
              r.effectiveLabel,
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
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const roleId = app.roles.requireRoleId(roleArg);
        const view = app.roles.getRoleView(roleId, domain);
        if (opts.json) {
          printJson(view);
          return;
        }
        process.stdout.write(`${fmt.bold(`@${view.id}`)} — ${view.spec.name} (${view.spec.titleZh})\n`);
        process.stdout.write(`  Policy:  ${view.permissionPolicy}\n`);
        process.stdout.write(`  Binding: ${view.effectiveLabel}\n`);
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
    .option('--effort <level>', 'Reasoning effort: off | low | medium | high')
    .option('--prompt <text>', 'Optional custom role guidance')
    .option('-d, --domain <slug>', 'Domain context for validation')
    .option('--json', 'Output JSON')
    .action(async (roleArg: string, spec: string, opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const binding: AgentBinding | null =
          spec.toLowerCase() === 'inherit'
            ? null
            : app.agents.resolveBindingOrPresetSpec(spec, {
                ...(opts.model ? { model: opts.model } : {}),
                ...(opts.permission ? { permissionMode: opts.permission as PermissionMode } : {}),
                ...(effort ? { reasoningEffort: effort } : {}),
              }).binding;
        const updated = app.roles.setRoleBinding(roleArg, binding, {
          domain,
          ...(opts.prompt !== undefined ? { systemPromptOverride: String(opts.prompt) } : {}),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green(`Updated @${updated.id}`)} -> ${updated.effectiveLabel}\n`);
      });
    });

  roleCmd
    .command('reset <role>')
    .description('Reset a role (or `all`) back to default inheritance')
    .option('-d, --domain <slug>', 'Domain context')
    .option('--json', 'Output JSON')
    .action(async (roleArg: string, opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        if (roleArg.toLowerCase() === 'all') {
          const roles = app.roles.resetAllRoles(domain);
          if (opts.json) {
            printJson({ roles });
            return;
          }
          process.stdout.write(`${fmt.green('Reset all 6 specialist roles and Council seats.')}\n`);
          return;
        }
        const updated = app.roles.resetRole(roleArg, domain);
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green(`Reset @${updated.id}`)} -> ${updated.effectiveLabel}\n`);
      });
    });

  roleCmd
    .command('run <role> <prompt...>')
    .description('Invoke a specialist role one-shot with its configured harness+model & permission cap')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Working directory override')
    .option('-p, --permission <mode>', 'Caller permission mode override: readonly | ask | auto')
    .option('--effort <level>', 'Reasoning effort override: off | low | medium | high')
    .option('--output-mode <mode>', 'Reply output mode: standard | minimal')
    .option('--thinking', 'Stream thinking tokens')
    .option('--json', 'Output structured JSON')
    .action(async (roleArg: string, promptParts: string[], opts) => {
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
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const view = app.roles.getRoleView('council', domain);
        const presets = app.roles.listCouncilPresets();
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
    .option('--effort <level>', 'Reasoning effort: off | low | medium | high')
    .option('-d, --domain <slug>', 'Domain context')
    .option('--json', 'Output JSON')
    .action(async (spec: string, opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const binding: AgentBinding | null =
          spec.toLowerCase() === 'inherit'
            ? null
            : app.agents.resolveBindingOrPresetSpec(spec, {
                ...(opts.model ? { model: opts.model } : {}),
                ...(effort ? { reasoningEffort: effort } : {}),
              }).binding;
        const updated = app.roles.setCouncilMaster(binding, { domain });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Council master -> ${updated.council?.effectiveMasterLabel}`)}\n`,
        );
      });
    });

  roleCouncilCmd
    .command('add-seat <name> <spec>')
    .description('Add or update a councillor seat (preset or `<native|pi|acp>:<id>[@model]`)')
    .option('-m, --model <model>', 'Model override')
    .option('--effort <level>', 'Reasoning effort: off | low | medium | high')
    .option('--focus <text>', 'Optional councillor focus perspective')
    .option('--preset <name>', 'Target preset name (defaults to active preset)')
    .option('-d, --domain <slug>', 'Domain context')
    .option('--json', 'Output JSON')
    .action(async (name: string, spec: string, opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const effort = opts.effort ? parseReasoningEffortStrict(String(opts.effort)) : undefined;
        const binding: AgentBinding = app.agents.resolveBindingOrPresetSpec(spec, {
          ...(opts.model ? { model: opts.model } : {}),
          ...(effort ? { reasoningEffort: effort } : {}),
        }).binding;
        const updated = app.roles.setCouncilSeat(name, binding, {
          domain,
          ...(opts.preset ? { preset: opts.preset } : {}),
          ...(opts.focus ? { focus: opts.focus } : {}),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Added Council seat [${name}] -> ${formatBinding(binding)}`)}\n`,
        );
      });
    });

  roleCouncilCmd
    .command('remove-seat <name>')
    .description('Remove a councillor seat by name')
    .option('--preset <name>', 'Target preset name')
    .option('-d, --domain <slug>', 'Domain context')
    .option('--json', 'Output JSON')
    .action(async (name: string, opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const res = app.roles.removeCouncilSeat(name, {
          domain,
          ...(opts.preset ? { preset: opts.preset } : {}),
        });
        if (opts.json) {
          printJson(res);
          return;
        }
        process.stdout.write(
          `${res.removed ? fmt.green(`Removed Council seat '${name}'`) : fmt.yellow(`Seat '${name}' not found`)}\n`,
        );
      });
    });

  roleCouncilCmd
    .command('clear-seats')
    .description('Remove all councillor seats in a preset')
    .option('--preset <name>', 'Target preset name')
    .option('-d, --domain <slug>', 'Domain context')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const updated = app.roles.clearCouncilSeats({
          domain,
          ...(opts.preset ? { preset: opts.preset } : {}),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green('Cleared Council seats.')}\n`);
      });
    });

  roleCouncilCmd
    .command('use-preset <name>')
    .description('Switch (or create with --create) the active Council preset')
    .option('--create', 'Create the preset if it does not exist')
    .option('-d, --domain <slug>', 'Domain context')
    .option('--json', 'Output JSON')
    .action(async (name: string, opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const updated = app.roles.useCouncilPreset(name, domain, {
          create: Boolean(opts.create),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Active Council preset -> '${updated.council?.activePreset}'`)}\n`,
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
    .option('--effort <level>', 'Reasoning effort override: off | low | medium | high')
    .option('--output-mode <mode>', 'Reply output mode: standard | minimal')
    .option('--thinking', 'Stream master thinking tokens')
    .option('--json', 'Output structured JSON including per-seat responses and master synthesis')
    .action(async (promptParts: string[], opts) => {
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
    .option('--effort <level>', 'Reasoning effort override: off | low | medium | high')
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
    .option('--json', 'Output JSON')
    .action(async (opts) => {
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
        const updated = app.review.updatePreferences({
          ...(defaultEngine !== undefined ? { defaultEngine } : {}),
          ...(saveByDefault !== undefined ? { saveByDefault } : {}),
        });
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(
          `${fmt.green(`Updated review prefs: defaultEngine=${updated.defaultEngine ?? 'builtin (default)'} saveByDefault=${updated.saveByDefault ? 'on' : 'off'}`)}\n`,
        );
      });
    });

  reviewPrefsCmd
    .command('reset')
    .description('Reset review preferences to defaults')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
      await withApp(async (app) => {
        const updated = app.review.resetPreferences();
        if (opts.json) {
          printJson(updated);
          return;
        }
        process.stdout.write(`${fmt.green('Reset review preferences to defaults.')}\n`);
      });
    });

  // ---- lang ----
  program
    .command('lang [preference]')
    .description(t('lang.cli.description'))
    .option('--json', t('cli.opt.json'))
    .action(async (preference: string | undefined, opts) => {
      await withApp(async (app) => {
        if (preference !== undefined) {
          const parsed = requireLanguagePreference(preference);
          app.updateUiPreferences({ language: parsed });
          const info = app.getLocaleInfo();
          if (opts.json) {
            printJson(info);
            return;
          }
          process.stdout.write(
            `${fmt.green(
              t('lang.updated', {
                localeName: formatLocaleName(info.locale, info.locale),
                pref: parsed,
              }),
            )}\n`,
          );
          return;
        }
        const info = app.getLocaleInfo();
        if (opts.json) {
          printJson(info);
          return;
        }
        process.stdout.write(`${formatLanguageStatus(info)}\n`);
      });
    });

  // ---- doctor ----
  program
    .command('doctor')
    .description('Run workspace, credentials, ACP binary & skill collision diagnostics')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Working directory override')
    .option('--json', t('cli.opt.json'))
    .action(async (opts) => {
      await withApp(async (app) => {
        const domain = app.domains.resolve(opts.domain);
        const cwd = app.domains.resolveCwd(domain, opts.cwd);
        let report: DiagnosticsReport;
        try {
          const workspace = await app.workspace.inspect(cwd);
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
          return;
        }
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
      });
    });

  // ---- worktree ----
  const wtCmd = program
    .command('worktree')
    .alias('wt')
    .description('Inspect, create, clean, prune, or toggle default Git worktree isolation for tasks');

  wtCmd
    .command('list')
    .description('List Git worktrees in the workspace and all task worktree bindings')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--cwd <dir>', 'Repository directory (default: domain/current cwd)')
    .option('--json', 'Output JSON')
    .action(async (opts) => {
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
        if (overview.taskWorktrees.length > 0) {
          process.stdout.write(
            `\n${fmt.bold('Task Worktrees:')}\n${renderTable(
              ['Task', 'Status', 'Branch', 'WT State', 'Dirty', 'Unmerged', 'Path'],
              overview.taskWorktrees.map((item) => [
                item.taskCode,
                item.taskStatus,
                item.worktree.branch,
                item.worktree.status,
                item.live ? String(item.live.dirtyCount + item.live.untrackedCount) : '-',
                item.live ? String(item.live.unmergedIntoDefault) : '-',
                item.worktree.worktreePath,
              ]),
            )}\n`,
          );
        } else {
          process.stdout.write(`${fmt.dim('(No task worktrees recorded in this domain)')}\n`);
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
    .command('status <taskRef>')
    .description('Inspect live Git worktree status for a specific task')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'all',
        });
        const inspected = await app.worktrees.inspectTaskWorktree(resolved.id);
        if (opts.json) {
          printJson(inspected);
          return;
        }
        if (!inspected.worktree) {
          process.stdout.write(
            `${fmt.dim(`Task ${inspected.task.code} has no bound worktree (cwd: ${inspected.task.cwd})`)}\n`,
          );
          return;
        }
        const live = inspected.live;
        process.stdout.write(
          `${fmt.bold(`${inspected.task.code} worktree`)}: ${inspected.worktree.branch} (${inspected.worktree.status})\n` +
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
    .command('create <taskRef>')
    .description('Create or reuse an isolated Git worktree for an existing task')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--repo <dir>', 'Target Git repository path (for multi-repo workspaces)')
    .option('--base <ref>', 'Base Git ref (defaults to HEAD)')
    .option('--branch <name>', 'Custom branch name')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
        });
        const res = await app.worktrees.ensureTaskWorktree(resolved.id, {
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
            `${fmt.green(`${res.status === 'created' ? 'Created' : 'Reused'} worktree for ${res.task.code}`)}: ${res.worktree.branch} (${res.worktree.worktreePath})\n`,
          );
        } else {
          process.stdout.write(
            `${fmt.yellow(`Worktree ${res.status} for ${res.task.code}`)}${res.reason ? `: ${res.reason}` : ''}\n`,
          );
        }
      });
    });

  wtCmd
    .command('clean <taskRef>')
    .description('Safely remove a task Git worktree and merged/untouched branch (refuses dirty/unmerged unless --force)')
    .option('-d, --domain <slug>', 'Target domain slug')
    .option('--keep-branch', 'Keep the Git branch after removing the worktree')
    .option('-f, --force', 'Force remove even if dirty or unmerged')
    .option('--json', 'Output JSON')
    .action(async (taskRef: string, opts) => {
      await withApp(async (app) => {
        const resolved = app.planner.resolveTaskOrThrow(taskRef, {
          ...(opts.domain ? { domainSlug: opts.domain } : {}),
          archived: 'all',
        });
        const res = await app.worktrees.cleanupTaskWorktree(resolved.id, {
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
    .description('Prune stale Git worktree registrations and reconcile task worktree records')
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
          `${res.ok ? fmt.green(res.message) : fmt.yellow(res.message)}${res.reconciledTaskCodes.length > 0 ? ` (reconciled: ${res.reconciledTaskCodes.join(', ')})` : ''}\n`,
        );
      });
    });

  wtCmd
    .command('mode [state]')
    .description('Inspect or toggle default automatic Git worktree isolation (on | off)')
    .option('--json', 'Output JSON')
    .action(async (state: string | undefined, opts) => {
      await withApp(async (app) => {
        if (state) {
          const lower = state.trim().toLowerCase();
          if (lower !== 'on' && lower !== 'off' && lower !== 'true' && lower !== 'false') {
            throw new Error(`Invalid worktree mode '${state}'. Expected 'on' or 'off'.`);
          }
          app.worktrees.setPreferenceEnabled(lower === 'on' || lower === 'true');
        }
        const effective = app.worktrees.isAutoWorktreeEnabled();
        const pref = app.worktrees.getPreferenceEnabled();
        const envOverride = app.worktrees.getEnvOverride();
        if (opts.json) {
          printJson({
            useWorktree: pref,
            effective,
            ...(envOverride !== undefined ? { envOverride } : {}),
          });
          return;
        }
        process.stdout.write(
          `Default auto-worktree: ${effective ? fmt.green('on') : fmt.yellow('off')} (saved=${pref ? 'on' : 'off'}${envOverride !== undefined ? `, ORC_WORKTREE=${envOverride ? 'on' : 'off'}` : ''})\n`,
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
      await withApp(async (app) => {
        const targetCwd = opts.cwd ? String(opts.cwd) : process.cwd();
        const dryRun = Boolean(opts.dryRun);
        const gitignoreSource = cmd.getOptionValueSource?.('gitignore');
        const explicitGitignore = gitignoreSource === 'cli';
        let addToGitignore = explicitGitignore ? Boolean(opts.gitignore) : true;

        if (
          !dryRun &&
          !explicitGitignore &&
          !opts.yes &&
          !opts.json &&
          Boolean(process.stdin.isTTY && process.stdout.isTTY)
        ) {
          const inspection = await app.workspace.inspectWorkspaceInit(targetCwd);
          if (inspection.isGitRepo && inspection.missingGitignoreEntries.length > 0) {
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

  // ---- Internal MCP bridge & live process ctl fallback ----
  program
    .command('mcp-bridge', { hidden: true })
    .description('Internal stdio MCP bridge forwarding ACP tool calls to the parent live orc process')
    .action(async () => {
      await runOrcMcpBridge();
    });

  program
    .command('ctl <command...>')
    .description(t('cli.cmd.ctl'))
    .option('--json', t('cli.opt.json'))
    .action(async (parts: string[], opts) => {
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
  appFactory: () => OrcApp = () => createOrcApp(),
): Promise<void> {
  initCliLocale(argv.slice(2));
  const cli = buildCli(appFactory);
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

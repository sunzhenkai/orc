import crypto from 'node:crypto';
import path from 'node:path';
import type { HarnessKind } from 'harnix';
import {
  formatMutationScope,
  type MutationScopeOptions,
} from '../app/mutation-scope.js';
import type { OrcApp } from '../app/orc-app.js';
import {
  ISSUE_CATEGORIES,
  ISSUE_SEVERITIES,
  parseIssueCategoryStrict,
  parseIssueSeverityStrict,
} from '../app/issue-log-service.js';
import {
  computeConfigAuditDiff,
  CONFIG_AUDIT_ACTIONS,
  CONFIG_AUDIT_ENTITY_TYPES,
  CONFIG_AUDIT_SOURCES,
  parseConfigAuditJson,
  runWithConfigAuditContext,
  type ConfigAuditAction,
  type ConfigAuditEntityType,
  type ConfigAuditFilter,
  type ConfigAuditSource,
} from '../domain/config-audit.js';
import { assessDangerousAction } from '../domain/dangerous-actions.js';
import {
  formatWorkspaceInitReport,
  isOrcConfigSection,
  isReadOnlyOrcPluginInvocation,
  isReadOnlyOrcSlashCommand,
  normalizeOrcCommand,
  ORC_CONFIG_SECTIONS,
  parseOrcCommandArgs,
  type OrcConfigSection,
} from '../domain/orc-command.js';
import { requireOutputMode } from '../domain/output-mode.js';
import {
  ALL_PROMPT_TARGET_KEYS,
  DEFAULT_PROMPT_OVERRIDE_MODE,
  parsePromptOverrideModeStrict,
  parsePromptTarget,
  PROMPT_OVERRIDE_MODES,
} from '../domain/prompt-overrides.js';
import { parseReviewEngineStrict } from '../domain/review.js';
import {
  clampDecisionTimeoutMs,
  clampMainOffloadElapsedMs,
  clampMainOffloadSteps,
  DECISION_SCENARIOS,
  formatAgentPresetSpec,
  formatBinding,
  formatDomainPolicySummary,
  isExternalSecretRef,
  isMainReasoningEffort,
  normalizeSafeReadonlyScripts,
  parseBindingSpec,
  parseDecisionConfidenceStrict,
  parseDecisionModeStrict,
  parseDecisionScenarioStrict,
  parseDeliveryModeStrict,
  parseKnowledgeProviderKindStrict,
  parseKnowledgeVisibilityStrict,
  parseKnowledgeWriteModeStrict,
  parsePermissionModeStrict,
  parsePostCompletionActionStrict,
  parseReasoningEffortStrict,
  parseSessionStyleStrict,
  validateDomainPolicy,
  type AgentBinding,
  type DecisionConfigPatch,
  type DecisionScenario,
  type DomainPolicy,
  type KnowledgeRetrievalConfigPatch,
  type ReasoningEffort,
  type UiPreferences,
} from '../domain/types.js';
import {
  resolvePromptSlimEnabled,
  resolveTieredToolsEnabled,
  resolveToolSchemaSlimEnabled,
} from '../domain/efficiency-flags.js';
import {
  WORK_SESSION_DEFERRED_TOOLS,
  slimToolSchema,
  type SlimToolSchemaOverride,
} from './registry.js';
import type { AgentPlugin, RegisteredPluginTool } from './types.js';

const ORC_CONTROL_SLIM_SCHEMAS: Readonly<Record<string, SlimToolSchemaOverride>> = {
  orc_get_state: {
    description: 'Read live orc process state (domain, session, active task, agent/model, modes).',
  },
  orc_get_config: {
    description: 'Read sanitized orc configuration snapshot (never exposes secrets).',
    paramDescriptions: { section: 'Config section (default: "all")', cwd: null },
  },
  orc_update_config: {
    description: 'Update orc config (domain-default; pass scope:"global" for global defaults).',
    paramDescriptions: {
      scope: '"domain"|"global"',
      preferences: 'defaultSessionStyle, mainReasoningEffort, showSessionSidebar, outputMode, useWorktree, permissionMode, reasoningEffort',
      defaultHarness: 'Default harness (global)',
      activeProviderId: 'Active provider (global)',
      providerEnabled: '{ id, enabled }',
      acpDefaultAgentId: 'Default ACP agent (global)',
      acpReadonlyOnly: 'ACP readonlyOnly guard',
      acpTimeouts: '{ agentId, promptTimeoutMs?, idleTimeoutMs?, initTimeoutMs?, idleTimeoutAction? }',
      reviewPreferences: '{ defaultEngine?, saveByDefault? }',
      domain: 'Domain slug or { action, slug, ... }',
      preset: '{ action: use|save|remove, id, ... }',
      role: '{ action: set|reset|reset_all, roleId?, spec?: harness:id[@model]|null, fallbacks?, reasoningEffort? }',
      decision: '{ enabled?, mode?, agentSpec?, reasoningEffort?, timeoutMs?, minConfidence?, scenarios? }',
      knowledge: '{ action: add|update|remove|default, id, ... }',
      knowledgeRetrieval: '{ enabled?, timeoutMs?, maxWrapupHits?, maxKbHits?, maxContextChars?, maxWorkerBriefChars? }',
      postCompletion: '{ enabled?, requireTrackerUpdate? | showDoneQuickActions?, issueRepo?, hook?, hooks? }',
      wrap: 'Alias for postCompletion',
      prompt: '{ action: set|unset, target, content?, mode?, domain?, domainId? }',
    },
  },
  orc_prompt: {
    description: 'List, inspect, set, or unset global and per-domain custom prompt overrides (domain-default).',
    paramDescriptions: {
      action: 'prompt_list | prompt_get | prompt_set | prompt_unset',
      scope: '"domain"|"global"',
      target: 'Prompt target (scenario:<id>, role:<id>, council:seat, council:master, plan)',
      content: 'Prompt override text for prompt_set',
      mode: 'append | prepend | replace',
      domain: 'Optional domain ref (id, slug, or name)',
      domainId: 'Optional domain id/ref alias',
      effective: 'When true, show merged global + domain effective overrides',
    },
  },
  orc_audit_list: {
    description: 'List recent configuration audit logs (domains, providers, settings).',
    paramDescriptions: {
      entityType: 'Filter by entity type (domain|local_domain_override|provider|setting)',
      entityKey: 'Filter by entity key',
      action: 'Filter by action (create|update|delete|rollback)',
      source: 'Filter by source (cli|repl|tui|mcp|sync|rollback|system)',
      batchId: 'Filter by batch ID',
      limit: 'Max entries to return (default: 20)',
    },
  },
  orc_audit_show: {
    description: 'Show a masked configuration audit entry and its field-level diff.',
    paramDescriptions: {
      id: 'Config audit entry ID',
    },
  },
  orc_audit_rollback: {
    description: 'Rollback a configuration audit entry or batch (supports dryRun/force).',
    paramDescriptions: {
      auditId: 'Single config audit entry ID to rollback',
      batchId: 'Batch ID to rollback in reverse seq order',
      dryRun: 'Preview rollback without mutating state',
      force: 'Override drift conflict checks',
      reason: 'Reason recorded on the rollback audit entry',
    },
  },
  orc_init_workspace: {
    description: 'Initialize .tmp/ and .worktrees/ in workspace (optional .gitignore update).',
    paramDescriptions: { cwd: null, addToGitignore: null, dryRun: null },
  },
  orc_record_issue: {
    description: 'Record redacted orc diagnostic issue snapshot to ~/.orc/logs/.',
    paramDescriptions: {
      title: null,
      summary: null,
      severity: null,
      category: null,
      reproSteps: null,
      expected: null,
      actual: null,
      suggestedFix: null,
      tags: null,
    },
  },
  orc_github_issue: {
    description: 'Check gh status, search open orc issues, preview (dryRun), or create redacted issue.',
    paramDescriptions: {
      action: null,
      query: null,
      title: null,
      body: null,
      labels: null,
      dryRun: null,
      limit: null,
      fallbackLocal: null,
    },
  },
  orc_list_issues: {
    description: 'List recent recorded orc issues, runtime errors, and doctor reports.',
    paramDescriptions: { limit: null, kind: null },
  },
  orc_doctor_evolve: {
    description: 'Run orc self-evolution diagnostics and save Markdown report.',
    paramDescriptions: { mode: null, focus: null, cwd: null },
  },
  orc_exec_command: {
    description: 'Execute a built-in orc command (e.g. $board, $session list, $setting show).',
    paramDescriptions: { command: 'Built-in $command string' },
  },
};

export { isReadOnlyOrcPluginInvocation, isReadOnlyOrcSlashCommand, normalizeOrcCommand };

const FORBIDDEN_LIVE_COMMANDS = new Set(['exit', 'quit']);

export async function buildOrcConfigSnapshot(
  app: OrcApp,
  cwd: string,
  section: OrcConfigSection = 'all',
): Promise<Record<string, unknown>> {
  const include = (name: Exclude<OrcConfigSection, 'all'>): boolean =>
    section === 'all' || section === name;

  const out: Record<string, unknown> = {
    section,
    cwd: path.resolve(cwd),
  };

  const activeDomain = app.domains.getActive();
  if (include('preferences')) {
    out['preferences'] = app.getEffectiveUiPreferences(activeDomain);
  }

  if (include('agents')) {
    const settings = app.agents.getHarnixSettings();
    out['agents'] = {
      defaultKind: settings.defaultKind,
      native: settings.native,
      pi: settings.pi,
      acp: {
        defaultAgentId: settings.acp.defaultAgentId,
        readonlyOnly: settings.acp.defaults.readonlyOnly,
        agents: Object.values(settings.acp.agents).map((a) => ({
          id: a.id,
          name: a.name,
          command: a.command,
          args: a.args,
          enabled: a.enabled,
          allowWrite: a.permission.allowWrite,
          promptTimeoutMs: a.promptTimeoutMs,
          idleTimeoutMs: a.idleTimeoutMs,
          idleTimeoutAction: a.idleTimeoutAction ?? 'warn',
          initTimeoutMs: a.initTimeoutMs,
        })),
      },
    };
  }

  if (include('providers')) {
    const activeProviderId = app.agents.getActiveProviderId();
    out['providers'] = {
      activeProviderId: activeProviderId ?? null,
      items: app.agents.listProviders().map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        baseUrl: p.baseUrl,
        defaultModel: p.defaultModel,
        modelsCount: p.models.length,
        models: p.models.slice(0, 20),
        enabled: p.enabled,
        keySource: p.apiKeyEnv
          ? `env:${p.apiKeyEnv}`
          : p.secretRef && isExternalSecretRef(p.secretRef)
            ? p.secretRef
            : p.secretRef
              ? 'local-secret'
              : 'none',
      })),
    };
  }

  if (include('presets')) {
    const presetCfg = app.agents.getAgentPresetsConfig();
    out['presets'] = {
      activePresetId: presetCfg.activePresetId ?? null,
      items: presetCfg.presets.map((p) => ({
        id: p.id,
        label: p.label,
        spec: formatAgentPresetSpec(p),
        binding: p.binding,
        reasoningEffort: p.reasoningEffort,
        description: p.description,
        domains: p.domains ?? null,
      })),
    };
  }

  if (include('roles')) {
    const domain = app.domains.getActive();
    out['roles'] = {
      items: app.roles.listRoles(domain).map((r) => ({
        id: r.id,
        name: r.spec.name,
        inherited: r.inherited,
        effectiveLabel: r.effectiveLabel,
        configuredBinding: r.configuredBinding ? formatBinding(r.configuredBinding) : null,
        configuredFallbacks: r.configuredFallbacks.map((fb) => formatBinding(fb)),
        candidateBindings: r.candidateBindings.map((cb) => formatBinding(cb)),
        reasoningEffort: r.configuredBinding?.reasoningEffort ?? null,
        systemPromptOverride: r.systemPromptOverride ?? null,
      })),
      council: app.roles.getCouncilConfig(domain),
    };
  }

  if (include('decision')) {
    const domain = app.domains.getActive();
    const status = app.decisions.getEffectiveStatus(domain.slug);
    const effectiveDeciderBinding =
      app.roles.getRoleBinding('decider', domain) ?? status.config.binding;
    out['decision'] = {
      enabled: status.config.enabled,
      mode: status.config.mode,
      configuredBinding: effectiveDeciderBinding
        ? formatBinding(effectiveDeciderBinding)
        : null,
      effectiveSource: status.effectiveSource,
      effectiveLabel: status.effectiveLabel,
      effectiveModel: status.effectiveModel ?? null,
      reasoningEffort: status.config.reasoningEffort,
      timeoutMs: status.config.timeoutMs,
      minConfidence: status.config.minConfidence,
      auditEnabled: status.config.auditEnabled,
      scenarios: status.config.scenarios,
      safeHttpGetHosts: status.config.safeHttpGetHosts ?? [],
      ...(status.config.scenarioTimeouts
        ? { scenarioTimeouts: status.config.scenarioTimeouts }
        : {}),
      stats: app.decisions.getStats({ domainSlug: domain.slug }),
      recentLogs: app.decisions.listLogs({ domainSlug: domain.slug, limit: 10 }),
    };
  }

  if (include('domains')) {
    out['domains'] = app.domains.list().map((d) => ({
      slug: d.slug,
      name: d.name,
      description: d.description,
      isActive: d.isActive,
      defaultCwd: d.defaultCwd ?? null,
      defaultBinding: d.defaultBinding ? formatBinding(d.defaultBinding) : null,
      allowedProviders: d.allowedProviders ?? null,
      envPassthrough: d.envPassthrough ?? null,
      hasSystemPrompt: Boolean(d.systemPrompt?.trim()),
      policy: d.policy ?? null,
      effectivePolicy: app.domains.resolveEffectivePolicy(d),
    }));
  }

  if (include('prompts')) {
    const activeDomain = app.domains.getActive();
    out['prompts'] = {
      global: app.prompts.getGlobalOverrides(),
      activeDomainSlug: activeDomain.slug,
      activeDomain: app.prompts.getDomainOverrides(activeDomain),
      effectiveActiveDomain: app.prompts.listOverrides({
        domain: activeDomain,
        effective: true,
      }),
    };
  }

  if (include('review')) {
    out['review'] = app.review.getEffectivePreferences(activeDomain);
  }

  if (include('knowledge')) {
    out['knowledge'] = {
      ...app.knowledge.getSanitizedConfigSnapshot(activeDomain.slug),
      retrieval: app.knowledgeRetrieval.getSanitizedConfigSnapshot(activeDomain.slug),
    };
  }

  if (include('wrap')) {
    out['wrap'] = app.postCompletion.getSanitizedConfigSnapshot();
  }

  if (include('workspace')) {
    out['workspace'] = await app.workspace.inspectWorkspaceInit(cwd);
  }

  return out;
}

export async function formatOrcConfigSummary(
  app: OrcApp,
  cwd: string,
  section: OrcConfigSection = 'all',
): Promise<string> {
  const snap = await buildOrcConfigSnapshot(app, cwd, section);
  if (section !== 'all') {
    return JSON.stringify(snap, null, 2);
  }

  const activeDomain = app.domains.getActive();
  const prefs = app.getEffectiveUiPreferences(activeDomain);
  const settings = app.agents.getHarnixSettings();
  const domains = app.domains.list();
  const providers = app.agents.listProviders();
  const presets = app.agents.getAgentPresetsConfig();
  const roles = app.roles.listRoles(activeDomain);
  const decisionStatus = app.decisions.getEffectiveStatus(activeDomain.slug);
  const reviewPrefs = app.review.getEffectivePreferences(activeDomain);
  const kbCfg = app.knowledge.getRegistryConfig();
  const krCfg = app.knowledgeRetrieval.getConfig(activeDomain.slug);
  const wrapCfg = app.postCompletion.getConfig();
  const ws = await app.workspace.inspectWorkspaceInit(cwd);

  const dirStatus = ws.directories
    .map((d) => `${d.name}/${d.exists ? '✓' : '✗'}`)
    .join('  ');
  const gitSummary = ws.isGitRepo
    ? ws.missingGitignoreEntries.length === 0
      ? `git (.gitignore ✓)`
      : `git (.gitignore missing: ${ws.missingGitignoreEntries.join(', ')})`
    : 'not a git repo';

  const envWt = app.worktrees.getEnvOverride();
  const wtEffective = app.worktrees.isAutoWorktreeEnabled(activeDomain);
  const wtLabel = `${wtEffective ? 'on' : 'off'}${envWt !== undefined ? ' (env)' : ''}`;
  const roleLines =
    roles.length > 0
      ? roles.map((r) => {
          const chain =
            r.configuredFallbacks.length > 0
              ? `${r.effectiveLabel} -> ${r.configuredFallbacks.map((fb) => formatBinding(fb)).join(' -> ')}`
              : r.effectiveLabel;
          return `  ${r.id}=${chain}`;
        })
      : ['  (none)'];
  const lines: string[] = [
    'Preferences:',
    `  defaultStyle=${prefs.defaultSessionStyle}  permission=${prefs.permissionMode}  delivery=${prefs.deliveryMode}  dangerGuard=${prefs.dangerGuard ? 'on' : 'off'}`,
    `  worktree=${wtLabel}  effort=${prefs.reasoningEffort}  mainEffort=${prefs.mainReasoningEffort}  mainOffload=${prefs.mainOffloadMaxReadonlySteps}steps/${Math.round(prefs.mainOffloadMaxElapsedMs / 1000)}s`,
    `  output=${prefs.outputMode}  context=${prefs.injectWorkspaceContext ? 'on' : 'off'}  sidebar=${prefs.showSessionSidebar ? 'on' : 'off'}`,
    '',
    'Agents & Harness:',
    `  harness=${settings.defaultKind}  activeProvider=${app.agents.getActiveProviderId() ?? '-'}  acpDefault=${settings.acp.defaultAgentId ?? '-'}  acpReadonlyOnly=${settings.acp.defaults.readonlyOnly ? 'yes' : 'no'}`,
    `  presets (${presets.presets.length}): active=${presets.activePresetId ?? '-'}  [${presets.presets.map((p) => p.id).join(', ')}]`,
    `  providers (${providers.length}): ${providers.map((p) => `${p.id}${p.enabled ? '' : '(off)'}`).join(', ') || '(none)'}`,
    '',
    `Roles (${roles.length}):`,
    ...roleLines,
    '',
    'Workflows:',
    `  decision: ${decisionStatus.config.enabled ? 'on' : 'off'}  mode=${decisionStatus.config.mode}  think=${decisionStatus.config.reasoningEffort}  minConf=${decisionStatus.config.minConfidence}`,
    `    effective=${decisionStatus.effectiveLabel}`,
    `  review: engine=${reviewPrefs.defaultEngine ?? 'builtin'}  saveByDefault=${reviewPrefs.saveByDefault ? 'on' : 'off'}`,
    `  post-completion: doneQuickActions=${wrapCfg.showDoneQuickActions ? 'on' : 'off'}  issueRepo=${wrapCfg.issueRepo ?? 'off'}  hooks=[${Object.keys(wrapCfg.hooks).join(', ') || 'none'}]`,
    '',
    'Knowledge:',
    `  sources (${kbCfg.sources.length}): default=${kbCfg.defaultSourceId ?? '-'}  [${kbCfg.sources.map((s) => `${s.id}:${s.kind}${s.enabled ? '' : '(off)'}`).join(', ') || 'none'}]`,
    `  retrieval: ${krCfg.enabled ? 'on' : 'off'}  timeout=${krCfg.timeoutMs}ms  hits=${krCfg.maxWrapupHits}w/${krCfg.maxKbHits}kb  budget=${krCfg.maxContextChars}/${krCfg.maxWorkerBriefChars}chars  decisionQuery=${krCfg.useDecisionQuery ? 'on' : 'off'}  quickExternalKb=${krCfg.includeQuickExternalKb ? 'on' : 'off'}`,
    '',
    'Domains & Workspace:',
    `  domains (${domains.length}): ${domains.map((d) => `${d.isActive ? '*' : ''}${d.slug}`).join(', ')}  (cwd: ${activeDomain.defaultCwd ?? cwd}, policy: ${formatDomainPolicySummary(activeDomain.policy)})`,
    `  workspace (${ws.cwd}): ${dirStatus}  ${gitSummary}`,
  ];
  return lines.join('\n');
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * Built-in Live Process Control & Configuration Agent Plugin (`orc-control`):
 * empowers agents in Chat, Orchestrator, and Sage modes to inspect and manage
 * orc configuration, workspace initialization, and live process commands via internal MCP.
 */
export function createOrcControlPlugin(app?: OrcApp): AgentPlugin {
  return {
    id: 'orc-control',
    name: 'Live orc Process & Config Control',
    description:
      'Inspect live orc state, read/update orc configuration, initialize workspaces, and invoke live orc commands',
    modes: ['main', 'work_session'],

    buildSystemPrompt(ctx) {
      if (!ctx.processControl && !app) return undefined;
      const tieredTools = app ? app.isTieredToolsEnabled() : resolveTieredToolsEnabled();
      if (tieredTools && !ctx.includeDeferredTools && ctx.mode === 'work_session') {
        return [
          '## Live orc Control',
          '- Global orc configuration/admin commands (global harness/provider/preset/role bindings are blocked in WorkSessions) belong in Layer 1 Main.',
        ].join('\n');
      }
      const slimPrompt = app ? app.isPromptSlimEnabled() : resolvePromptSlimEnabled();
      if (slimPrompt && ctx.mode === 'work_session') {
        const lines = ['## Live orc Control (Internal MCP)'];
        if (ctx.processControl) {
          lines.push(
            '- `orc_get_state` / `orc_exec_command` (read-only/session-safe `$` commands; global `$role`/`$agent`/`$model`/`$provider`/`$preset` blocked in WorkSessions).',
          );
        }
        if (app) {
          lines.push(
            '- `orc_get_config` / `orc_update_config` (non-binding settings only when requested; global harness/provider/preset/role bindings are blocked in WorkSessions).',
            '- `orc_init_workspace`, `orc_record_issue`, `orc_github_issue`, `orc_list_issues` for workspace init & redacted diagnostics.',
          );
        }
        return lines.join('\n');
      }
      const lines = [
        '## Live orc Process & Configuration Control (Internal MCP)',
        'You can inspect and manage the currently running `orc` process and configuration directly:',
      ];
      if (ctx.processControl) {
        lines.push(
          '- Call `orc_get_state` to inspect active view, domain, active work session, agent/model, and task progress.',
        );
      }
      if (app) {
        lines.push(
          '- Call `orc_get_config` to read sanitized orc configuration (preferences, agents, providers, presets, roles, decision, domains, review, workspace).',
          ...(ctx.mode === 'main'
            ? [
                '- Call `orc_update_config` to update orc preferences (including `mainReasoningEffort`, `defaultSessionStyle`, `mainOffloadMaxReadonlySteps`, `mainOffloadMaxElapsedMs`), default harness, providers, presets, roles, decision engine (`decision`: dedicated Decision LLM or `inherit` default agent, scenarios, timeout, minConfidence), domains, ACP timeouts, or review preferences.',
              ]
            : [
                '- Call `orc_update_config` ONLY for permitted non-binding settings (e.g. `preferences` such as `outputMode`/`useWorktree`, `reviewPreferences`, `decision`, `knowledge`, `postCompletion`) when explicitly requested by the user; global harness/provider/preset/role bindings are blocked inside WorkSessions and must be changed from Main.',
              ]),
          '- Call `orc_init_workspace` to initialize `.tmp/` and `.worktrees/` in a workspace and optionally add them to `.gitignore` (default: true in git repos).',
          '- Call `orc_record_issue` whenever you encounter an orc bug, anomaly, or unexpected behavior to persist a redacted diagnostic snapshot to `~/.orc/logs/`.',
          '- Call `orc_github_issue` to check GitHub CLI availability (`action="status"`), deduplicate open orc issues read-only (`action="search"`), preview (`dryRun: true`), or submit a redacted orc improvement issue (`action="create"`, auto-falling back to `orc_record_issue` when `gh` is unavailable or remote repo is disabled).',
          '- Call `orc_list_issues` to inspect recent recorded issues, runtime errors, and doctor self-evolution reports.',
          ...(ctx.mode === 'main'
            ? [
                '- Call `orc_doctor_evolve` to run context-based orc self-evolution exploration and persist the Markdown report to disk.',
              ]
            : []),
        );
      }
      if (ctx.processControl) {
        lines.push(
          ctx.mode === 'main'
            ? '- Call `orc_exec_command` with an `orc` built-in command (e.g. `$setting main think low`, `$setting main style sage`, `$setting output minimal`, `$setting lang zh`, `$setting show`, `$board`, `$domain use work`, `$agent opencode`, `$model <id>`, `$think high`, `$session list`, `$doctor`) whenever the user asks you to operate `orc` itself.'
            : '- Call `orc_exec_command` with read-only or session-safe `orc` built-in commands (e.g. `$setting show`, `$board`, `$session list`, `$doctor`) when inspecting `orc` state; global `$role`/`$agent`/`$model`/`$provider`/`$preset` mutations are blocked inside WorkSessions.',
        );
      }
      return lines.join('\n');
    },

    createTools(ctx): readonly RegisteredPluginTool[] {
      const tools: RegisteredPluginTool[] = [];

      const getStateTool: RegisteredPluginTool = {
        pluginId: 'orc-control',
        tier: 'readonly',
        name: 'orc_get_state',
        description:
          'Read live state of the current running orc process (work mode, domain, session, active task & checkpoint, active agent/model, permission/effort/output mode, todos summary).',
        parameters: {
          type: 'object',
          properties: {},
        },
        execute() {
          if (!ctx.processControl) {
            return { content: 'No live orc process controller attached.', isError: true };
          }
          try {
            return {
              content: JSON.stringify(ctx.processControl.getState(), null, 2),
              isError: false,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };
      tools.push(getStateTool);

      if (app) {
        const getConfigTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'readonly',
          name: 'orc_get_config',
          description:
            'Read sanitized orc configuration snapshot (never exposes secret values). Sections: all, preferences, agents, providers, presets, roles, domains, review, workspace.',
          parameters: {
            type: 'object',
            properties: {
              section: {
                type: 'string',
                enum: [...ORC_CONFIG_SECTIONS],
                description: 'Configuration section to inspect (default: "all")',
              },
              cwd: {
                type: 'string',
                description: 'Optional workspace directory for workspace section (default: current cwd)',
              },
            },
          },
          async execute(args) {
            try {
              const rawSection =
                typeof args['section'] === 'string' && args['section'].trim()
                  ? args['section'].trim().toLowerCase()
                  : 'all';
              if (!isOrcConfigSection(rawSection)) {
                return {
                  content: `Invalid section '${rawSection}'. Expected one of: ${ORC_CONFIG_SECTIONS.join(', ')}.`,
                  isError: true,
                };
              }
              const targetCwd =
                typeof args['cwd'] === 'string' && args['cwd'].trim()
                  ? args['cwd'].trim()
                  : ctx.cwd;
              const snapshot = await buildOrcConfigSnapshot(app, targetCwd, rawSection);
              return {
                content: JSON.stringify(snapshot, null, 2),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        };
        tools.push(getConfigTool);

        const updateConfigTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'side_effect',
          name: 'orc_update_config',
          description:
            'Update orc configuration cleanly and notify the live orc process. Supports preferences, defaultHarness, activeProviderId, providerEnabled, acpDefaultAgentId, acpReadonlyOnly, acpTimeouts, reviewPreferences, domain (use/create/update/rename/delete), preset (use/save/remove), and role (set/reset/council).',
          parameters: {
            type: 'object',
            properties: {
              scope: {
                type: 'string',
                enum: ['domain', 'global'],
                description:
                  'Target mutation scope: "domain" (default, writes to active or specified domain policy) or "global" (mutates global defaults; required for defaultHarness, activeProviderId, acpDefaultAgentId).',
              },
              preferences: {
                type: 'object',
                description:
                  'UI & runtime preferences patch: { defaultSessionStyle, mainReasoningEffort, mainBindingSpec, mainOffloadMaxReadonlySteps, mainOffloadMaxElapsedMs, permissionMode, deliveryMode, dangerGuard, useWorktree, reasoningEffort, outputMode, injectWorkspaceContext, expandDetails, showSessionSidebar, llmHarnessKind, safeReadonlyScripts }',
              },
              defaultHarness: {
                type: 'string',
                enum: ['native', 'pi', 'acp'],
                description: 'Switch default harness kind (requires scope: "global")',
              },
              activeProviderId: {
                type: 'string',
                description: 'Switch active LLM provider id (requires scope: "global")',
              },
              providerEnabled: {
                type: 'object',
                description: 'Enable or disable a provider: { id: string, enabled: boolean }',
              },
              acpDefaultAgentId: {
                type: 'string',
                description: 'Set default ACP agent id (requires scope: "global")',
              },
              acpReadonlyOnly: {
                type: 'boolean',
                description: 'Toggle ACP readonlyOnly guard',
              },
              acpTimeouts: {
                type: 'object',
                description:
                  'Update ACP agent timeout settings: { agentId, promptTimeoutMs?, idleTimeoutMs?, initTimeoutMs?, idleTimeoutAction?: "warn"|"abort" }',
              },
              reviewPreferences: {
                type: 'object',
                description:
                  'Update code review defaults: { defaultEngine?: "builtin"|"acp"|null, saveByDefault?: boolean }',
              },
              domain: {
                type: ['string', 'object'],
                description:
                  'Target domain slug (string) when scoping domain-overridable updates, OR manage domains: { action: "use"|"create"|"update"|"rename"|"delete", slug, newSlug?, name?, description?, defaultCwd?, systemPrompt?, defaultBindingSpec?, allowedProviders?, envPassthrough?, policy?: DomainPolicy|null, reassignTo?, force? }',
              },
              preset: {
                type: 'object',
                description:
                  'Manage agent presets: { action: "use"|"save"|"remove", id, spec?, reasoningEffort?, label?, description?, domains?: string[]|null, activate? }',
              },
              role: {
                type: 'object',
                description:
                  'Manage specialist roles: { action: "set"|"reset"|"reset_all", roleId?, spec?: string|null, fallbacks?: string[]|null, reasoningEffort?: "off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max"|null, systemPromptOverride?: string|null }',
              },
              decision: {
                type: 'object',
                description:
                  'Configure Decision engine: { enabled?, mode?: "auto"|"dedicated"|"inherit", agentSpec?: string|null ("inherit"|"auto"|<preset|harness:id[@model]>), reasoningEffort?: "off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max", timeoutMs?: number, minConfidence?: "low"|"medium"|"high", auditEnabled?: boolean, scenarios?: { main_route?, main_offload?, handoff_distill?, task_health?, danger_guard?, session_title?, knowledge_query? }, safeHttpGetHosts?: string[]|null, scenarioTimeouts?: Record<string, number|null>|null }',
              },
              knowledge: {
                type: 'object',
                description:
                  'Manage knowledge base sources: { action: "add"|"update"|"remove"|"default", id, kind?: "llmwiki"|"local-markdown", name?, baseUrl?, rootDir?, apiKeyEnv?, secretRef?, caCertPath?, caCertEnv?, defaultSpace?, domainSpaces?, domains?, visibility?: "private"|"shared"|"public", readonly?, enabled?, defaultWriteMode? }',
              },
              knowledgeRetrieval: {
                type: 'object',
                description:
                  'Configure Turn 1 automatic knowledge & experience retrieval: { enabled?: boolean, timeoutMs?: number (500..15000), maxWrapupHits?: number (0..12), maxKbHits?: number (0..12), maxContextChars?: number (300..4000), maxWorkerBriefChars?: number (0..1500), useDecisionQuery?: boolean, includeQuickExternalKb?: boolean }',
              },
              postCompletion: {
                type: 'object',
                description:
                  'Configure post-completion workflows (unified/wrap/memory/better/skill/orc): { showDoneQuickActions?: boolean, issueRepo?: string|null, hook?: { action: "unified"|"wrap"|"memory"|"better"|"skill"|"orc", skillName?: string|null, extraInstructions?: string|null }, hooks?: Record<string, { skillName?: string|null, extraInstructions?: string|null }|null> }',
              },
              wrap: {
                type: 'object',
                description:
                  'Alias for postCompletion config: { showDoneQuickActions?: boolean, issueRepo?: string|null, hook?: ..., hooks?: ... }',
              },
              prompt: {
                type: 'object',
                description:
                  'Manage custom prompt overrides: { action: "set"|"unset", target: "scenario:<id>"|"role:<id>"|"council:seat"|"council:master"|"plan", content?: string, mode?: "append"|"prepend"|"replace", domain?: string, domainId?: string }',
              },
            },
          },
          execute(args) {
            if (ctx.permissionMode === 'readonly') {
              return {
                content: 'Blocked orc_update_config in readonly permission mode.',
                isError: true,
              };
            }
            if (ctx.mode === 'work_session') {
              const prefsCheck = asPlainObject(args['preferences']);
              const domainCheck = asPlainObject(args['domain']);
              const promptCheck = asPlainObject(args['prompt']);
              const blockedKeys: string[] = [];
              if (args['defaultHarness'] !== undefined) blockedKeys.push('defaultHarness');
              if (args['activeProviderId'] !== undefined) blockedKeys.push('activeProviderId');
              if (args['providerEnabled'] !== undefined) blockedKeys.push('providerEnabled');
              if (args['acpDefaultAgentId'] !== undefined) blockedKeys.push('acpDefaultAgentId');
              if (args['preset'] !== undefined) blockedKeys.push('preset');
              if (args['role'] !== undefined) blockedKeys.push('role');
              if (domainCheck?.['defaultBindingSpec'] !== undefined) {
                blockedKeys.push('domain.defaultBindingSpec');
              }
              if (prefsCheck?.['mainBindingSpec'] !== undefined) {
                blockedKeys.push('preferences.mainBindingSpec');
              }
              if (prefsCheck?.['llmHarnessKind'] !== undefined) {
                blockedKeys.push('preferences.llmHarnessKind');
              }
              if (promptCheck) {
                const rawDomainRef =
                  (typeof promptCheck['domain'] === 'string' && promptCheck['domain'].trim()) ||
                  (typeof promptCheck['domainId'] === 'string' && promptCheck['domainId'].trim());
                if (!rawDomainRef) {
                  blockedKeys.push('prompt (global)');
                }
              }
              if (blockedKeys.length > 0) {
                return {
                  content: `WorkSession agents cannot modify global model/provider/role bindings (${blockedKeys.join(', ')}) to prevent unauthorized provider billing. Keep each role's configured model and pause/report to the user if a model or quota issue occurs.`,
                  isError: true,
                };
              }
            }
            const mcpBatchId = `mcp_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
            return runWithConfigAuditContext(
              {
                source: 'mcp',
                actor: ctx.mode === 'main' ? 'main' : ctx.mode,
                batchId: mcpBatchId,
              },
              () => {
            try {
              const applied: string[] = [];

              let explicitScope: 'domain' | 'global' | undefined;
              if (args['scope'] !== undefined) {
                const rawScope =
                  typeof args['scope'] === 'string' ? args['scope'].trim().toLowerCase() : '';
                if (rawScope !== 'domain' && rawScope !== 'global') {
                  throw new Error(
                    `Invalid scope '${String(args['scope'])}'. Expected 'domain' or 'global'.`,
                  );
                }
                explicitScope = rawScope;
              }

              let targetDomainSlug: string | undefined;
              if (typeof args['domain'] === 'string') {
                targetDomainSlug = args['domain'].trim();
                if (!targetDomainSlug) {
                  throw new Error("Invalid domain ''. Expected a non-empty domain slug.");
                }
              }

              if (explicitScope === 'global' && targetDomainSlug) {
                throw new Error(
                  `Cannot combine scope='global' with domain='${targetDomainSlug}'.`,
                );
              }

              const mutationScope = app.resolveMutationScope({
                ...(explicitScope === 'global' ? { global: true } : {}),
                ...(targetDomainSlug ? { domain: targetDomainSlug } : {}),
                defaultScope: 'domain',
              });
              const scopeOpts: MutationScopeOptions =
                mutationScope.kind === 'global'
                  ? { global: true }
                  : { domain: mutationScope.domain };
              const scopeLabel = formatMutationScope(mutationScope);

              const globalOnlyTargets: string[] = [];
              if (typeof args['defaultHarness'] === 'string' && args['defaultHarness'].trim()) {
                globalOnlyTargets.push('defaultHarness');
              }
              if (typeof args['activeProviderId'] === 'string' && args['activeProviderId'].trim()) {
                globalOnlyTargets.push('activeProviderId');
              }
              if (
                typeof args['acpDefaultAgentId'] === 'string' &&
                args['acpDefaultAgentId'].trim()
              ) {
                globalOnlyTargets.push('acpDefaultAgentId');
              }
              if (typeof args['acpReadonlyOnly'] === 'boolean') {
                globalOnlyTargets.push('acpReadonlyOnly');
              }
              if (asPlainObject(args['acpTimeouts'])) {
                globalOnlyTargets.push('acpTimeouts');
              }
              if (asPlainObject(args['providerEnabled'])) {
                globalOnlyTargets.push('providerEnabled');
              }
              const kbGuardArg = asPlainObject(args['knowledge']);
              if (kbGuardArg) {
                const kbAction = String(kbGuardArg['action'] ?? '').trim().toLowerCase();
                if (kbAction === 'default' || kbAction === 'update' || kbAction === 'remove') {
                  globalOnlyTargets.push(`knowledge.${kbAction}`);
                } else if (kbAction === 'add') {
                  const kbDomains = Array.isArray(kbGuardArg['domains'])
                    ? kbGuardArg['domains'].map((d) => String(d).trim()).filter(Boolean)
                    : [];
                  if (kbDomains.length === 0) {
                    globalOnlyTargets.push('knowledge.add (without domains)');
                  }
                }
              }
              if (globalOnlyTargets.length > 0 && explicitScope !== 'global') {
                return {
                  content: `Mutating global defaults (${globalOnlyTargets.join(', ')}) requires explicit scope: "global".`,
                  isError: true,
                };
              }

              const prefsArg = asPlainObject(args['preferences']);
              if (prefsArg && mutationScope.kind === 'domain') {
                const globalOnlyPrefKeys: string[] = [];
                if (prefsArg['expandDetails'] !== undefined) {
                  globalOnlyPrefKeys.push('expandDetails');
                }
                if (prefsArg['showSessionSidebar'] !== undefined) {
                  globalOnlyPrefKeys.push('showSessionSidebar');
                }
                if (prefsArg['llmHarnessKind'] !== undefined) {
                  globalOnlyPrefKeys.push('llmHarnessKind');
                }
                if (globalOnlyPrefKeys.length > 0) {
                  return {
                    content: `Mutating global-only preferences (${globalOnlyPrefKeys.join(', ')}) requires explicit scope: "global".`,
                    isError: true,
                  };
                }
              }
              if (prefsArg) {
                const patch: Partial<Omit<UiPreferences, 'mainBinding'>> & {
                  mainBinding?: AgentBinding | null | undefined;
                } = {};
                if (prefsArg['defaultSessionStyle'] !== undefined) {
                  (patch as Record<string, unknown>)['defaultSessionStyle'] =
                    parseSessionStyleStrict(String(prefsArg['defaultSessionStyle']));
                }
                if (prefsArg['mainReasoningEffort'] !== undefined) {
                  const eff = String(prefsArg['mainReasoningEffort']).trim().toLowerCase();
                  if (!isMainReasoningEffort(eff)) {
                    throw new Error(
                      `Invalid mainReasoningEffort '${eff}'. Expected 'none', 'low', or 'medium'.`,
                    );
                  }
                  (patch as Record<string, unknown>)['mainReasoningEffort'] = eff;
                }
                if (prefsArg['mainBindingSpec'] !== undefined) {
                  const spec = prefsArg['mainBindingSpec'];
                  (patch as Record<string, unknown>)['mainBinding'] =
                    spec === null || String(spec).trim() === ''
                      ? null
                      : parseBindingSpec(String(spec));
                }
                if (prefsArg['mainOffloadMaxReadonlySteps'] !== undefined) {
                  (patch as Record<string, unknown>)['mainOffloadMaxReadonlySteps'] =
                    clampMainOffloadSteps(prefsArg['mainOffloadMaxReadonlySteps']);
                }
                if (prefsArg['mainOffloadMaxElapsedMs'] !== undefined) {
                  (patch as Record<string, unknown>)['mainOffloadMaxElapsedMs'] =
                    clampMainOffloadElapsedMs(prefsArg['mainOffloadMaxElapsedMs']);
                }
                if (prefsArg['permissionMode'] !== undefined) {
                  (patch as Record<string, unknown>)['permissionMode'] =
                    parsePermissionModeStrict(String(prefsArg['permissionMode']));
                }
                if (prefsArg['deliveryMode'] !== undefined) {
                  (patch as Record<string, unknown>)['deliveryMode'] =
                    parseDeliveryModeStrict(String(prefsArg['deliveryMode']));
                }
                if (typeof prefsArg['dangerGuard'] === 'boolean') {
                  (patch as Record<string, unknown>)['dangerGuard'] = prefsArg['dangerGuard'];
                }
                if (typeof prefsArg['useWorktree'] === 'boolean') {
                  (patch as Record<string, unknown>)['useWorktree'] = prefsArg['useWorktree'];
                }
                if (prefsArg['reasoningEffort'] !== undefined) {
                  (patch as Record<string, unknown>)['reasoningEffort'] =
                    parseReasoningEffortStrict(String(prefsArg['reasoningEffort']));
                }
                if (prefsArg['outputMode'] !== undefined) {
                  (patch as Record<string, unknown>)['outputMode'] = requireOutputMode(
                    String(prefsArg['outputMode']),
                  );
                }
                if (typeof prefsArg['injectWorkspaceContext'] === 'boolean') {
                  (patch as Record<string, unknown>)['injectWorkspaceContext'] =
                    prefsArg['injectWorkspaceContext'];
                }
                if (typeof prefsArg['expandDetails'] === 'boolean') {
                  (patch as Record<string, unknown>)['expandDetails'] = prefsArg['expandDetails'];
                }
                if (typeof prefsArg['showSessionSidebar'] === 'boolean') {
                  (patch as Record<string, unknown>)['showSessionSidebar'] =
                    prefsArg['showSessionSidebar'];
                }
                if (prefsArg['llmHarnessKind'] !== undefined) {
                  const hk = String(prefsArg['llmHarnessKind']).trim().toLowerCase();
                  if (hk !== 'native' && hk !== 'pi') {
                    throw new Error(`Invalid llmHarnessKind '${hk}'. Expected 'native' or 'pi'.`);
                  }
                  (patch as Record<string, unknown>)['llmHarnessKind'] = hk;
                }
                if (prefsArg['safeReadonlyScripts'] !== undefined) {
                  const rawScripts = prefsArg['safeReadonlyScripts'];
                  if (!Array.isArray(rawScripts) || rawScripts.some((item) => typeof item !== 'string')) {
                    throw new Error(
                      'Invalid preferences.safeReadonlyScripts. Expected string[].',
                    );
                  }
                  (patch as Record<string, unknown>)['safeReadonlyScripts'] =
                    normalizeSafeReadonlyScripts(rawScripts);
                }
                if (Object.keys(patch).length > 0) {
                  app.updateScopedPreferences(patch, scopeOpts);
                  applied.push(`preferences(${Object.keys(patch).join(',')})`);
                }
              }

              if (typeof args['defaultHarness'] === 'string' && args['defaultHarness'].trim()) {
                const kind = args['defaultHarness'].trim().toLowerCase();
                if (kind !== 'native' && kind !== 'pi' && kind !== 'acp') {
                  throw new Error(`Invalid defaultHarness '${kind}'. Expected native, pi, or acp.`);
                }
                app.agents.setDefaultHarnessKind(kind as HarnessKind);
                applied.push(`defaultHarness=${kind}`);
              }

              if (typeof args['activeProviderId'] === 'string' && args['activeProviderId'].trim()) {
                const active = app.agents.useProvider(args['activeProviderId'].trim());
                applied.push(`activeProviderId=${active.id}`);
              }

              const provEnableArg = asPlainObject(args['providerEnabled']);
              if (provEnableArg) {
                const id = typeof provEnableArg['id'] === 'string' ? provEnableArg['id'].trim() : '';
                if (!id || typeof provEnableArg['enabled'] !== 'boolean') {
                  throw new Error('providerEnabled requires { id: string, enabled: boolean }.');
                }
                const updated = app.agents.setProviderEnabled(id, provEnableArg['enabled']);
                applied.push(`providerEnabled(${updated.id}=${updated.enabled})`);
              }

              if (
                typeof args['acpDefaultAgentId'] === 'string' &&
                args['acpDefaultAgentId'].trim()
              ) {
                const id = args['acpDefaultAgentId'].trim();
                app.agents.updateHarnixSettings({ acp: { defaultAgentId: id } });
                applied.push(`acpDefaultAgentId=${id}`);
              }

              if (typeof args['acpReadonlyOnly'] === 'boolean') {
                app.agents.setAcpReadonlyOnly(args['acpReadonlyOnly']);
                applied.push(`acpReadonlyOnly=${args['acpReadonlyOnly']}`);
              }

              const acpTimeoutArg = asPlainObject(args['acpTimeouts']);
              if (acpTimeoutArg) {
                const agentId =
                  typeof acpTimeoutArg['agentId'] === 'string'
                    ? acpTimeoutArg['agentId'].trim()
                    : '';
                if (!agentId) {
                  throw new Error('acpTimeouts requires agentId.');
                }
                const patch: {
                  promptTimeoutMs?: number;
                  idleTimeoutMs?: number;
                  initTimeoutMs?: number;
                  idleTimeoutAction?: 'warn' | 'abort';
                } = {};
                if (typeof acpTimeoutArg['promptTimeoutMs'] === 'number') {
                  patch.promptTimeoutMs = acpTimeoutArg['promptTimeoutMs'];
                }
                if (typeof acpTimeoutArg['idleTimeoutMs'] === 'number') {
                  patch.idleTimeoutMs = acpTimeoutArg['idleTimeoutMs'];
                }
                if (typeof acpTimeoutArg['initTimeoutMs'] === 'number') {
                  patch.initTimeoutMs = acpTimeoutArg['initTimeoutMs'];
                }
                if (
                  acpTimeoutArg['idleTimeoutAction'] === 'warn' ||
                  acpTimeoutArg['idleTimeoutAction'] === 'abort'
                ) {
                  patch.idleTimeoutAction = acpTimeoutArg['idleTimeoutAction'];
                }
                app.agents.updateAcpAgentTimeouts(agentId, patch);
                applied.push(`acpTimeouts(${agentId})`);
              }

              const reviewArg = asPlainObject(args['reviewPreferences']);
              if (reviewArg) {
                const defaultEngine =
                  reviewArg['defaultEngine'] === null
                    ? null
                    : typeof reviewArg['defaultEngine'] === 'string'
                      ? parseReviewEngineStrict(reviewArg['defaultEngine'])
                      : undefined;
                const saveByDefault =
                  typeof reviewArg['saveByDefault'] === 'boolean'
                    ? reviewArg['saveByDefault']
                    : undefined;
                app.review.updateScopedPreferences(
                  {
                    ...(defaultEngine !== undefined ? { defaultEngine } : {}),
                    ...(saveByDefault !== undefined ? { saveByDefault } : {}),
                  },
                  scopeOpts,
                );
                applied.push('reviewPreferences');
              }

              const domainArg = asPlainObject(args['domain']);
              if (domainArg) {
                const action = String(domainArg['action'] ?? '').trim().toLowerCase();
                const slug = typeof domainArg['slug'] === 'string' ? domainArg['slug'].trim() : '';
                if (!slug) throw new Error('domain operation requires slug.');
                if (action === 'use') {
                  const active = app.domains.use(slug);
                  applied.push(`domain.use(${active.slug})`);
                } else if (action === 'create') {
                  const initialPolicy =
                    domainArg['policy'] !== undefined && domainArg['policy'] !== null
                      ? validateDomainPolicy(domainArg['policy'])
                      : undefined;
                  const created = app.domains.create({
                    slug,
                    name:
                      typeof domainArg['name'] === 'string' && domainArg['name'].trim()
                        ? domainArg['name'].trim()
                        : slug,
                    ...(typeof domainArg['description'] === 'string'
                      ? { description: domainArg['description'] }
                      : {}),
                    ...(typeof domainArg['defaultCwd'] === 'string' && domainArg['defaultCwd'].trim()
                      ? { defaultCwd: domainArg['defaultCwd'].trim() }
                      : {}),
                    ...(typeof domainArg['systemPrompt'] === 'string'
                      ? { systemPrompt: domainArg['systemPrompt'] }
                      : {}),
                    ...(typeof domainArg['defaultBindingSpec'] === 'string' &&
                    domainArg['defaultBindingSpec'].trim()
                      ? { defaultBinding: parseBindingSpec(domainArg['defaultBindingSpec']) }
                      : {}),
                    ...(Array.isArray(domainArg['allowedProviders'])
                      ? {
                          allowedProviders: domainArg['allowedProviders']
                            .map((v) => String(v).trim())
                            .filter(Boolean),
                        }
                      : {}),
                    ...(Array.isArray(domainArg['envPassthrough'])
                      ? {
                          envPassthrough: domainArg['envPassthrough']
                            .map((v) => String(v).trim())
                            .filter(Boolean),
                        }
                      : {}),
                    ...(initialPolicy ? { policy: initialPolicy } : {}),
                  });
                  applied.push(`domain.create(${created.slug})`);
                } else if (action === 'update') {
                  const validatedPolicy =
                    domainArg['policy'] === null
                      ? null
                      : domainArg['policy'] !== undefined
                        ? (validateDomainPolicy(domainArg['policy']) ?? null)
                        : undefined;
                  const updated = app.domains.update(slug, {
                    ...(typeof domainArg['name'] === 'string' && domainArg['name'].trim()
                      ? { name: domainArg['name'].trim() }
                      : {}),
                    ...(typeof domainArg['description'] === 'string'
                      ? { description: domainArg['description'] }
                      : {}),
                    ...(domainArg['defaultCwd'] === null
                      ? { defaultCwd: null }
                      : typeof domainArg['defaultCwd'] === 'string' && domainArg['defaultCwd'].trim()
                        ? { defaultCwd: domainArg['defaultCwd'].trim() }
                        : {}),
                    ...(typeof domainArg['systemPrompt'] === 'string'
                      ? { systemPrompt: domainArg['systemPrompt'] }
                      : {}),
                    ...(domainArg['defaultBindingSpec'] === null
                      ? { defaultBinding: null }
                      : typeof domainArg['defaultBindingSpec'] === 'string' &&
                          domainArg['defaultBindingSpec'].trim()
                        ? { defaultBinding: parseBindingSpec(domainArg['defaultBindingSpec']) }
                        : {}),
                    ...(domainArg['allowedProviders'] === null
                      ? { allowedProviders: null }
                      : Array.isArray(domainArg['allowedProviders'])
                        ? {
                            allowedProviders: domainArg['allowedProviders']
                              .map((v) => String(v).trim())
                              .filter(Boolean),
                          }
                        : {}),
                    ...(domainArg['envPassthrough'] === null
                      ? { envPassthrough: null }
                      : Array.isArray(domainArg['envPassthrough'])
                        ? {
                            envPassthrough: domainArg['envPassthrough']
                              .map((v) => String(v).trim())
                              .filter(Boolean),
                          }
                        : {}),
                    ...(validatedPolicy !== undefined ? { policy: validatedPolicy } : {}),
                  });
                  applied.push(`domain.update(${updated.slug})`);
                } else if (action === 'rename') {
                  const newSlug =
                    typeof domainArg['newSlug'] === 'string' ? domainArg['newSlug'].trim() : '';
                  if (!newSlug) throw new Error('domain rename requires newSlug.');
                  const renamed = app.domains.rename(slug, newSlug, {
                    ...(typeof domainArg['name'] === 'string' && domainArg['name'].trim()
                      ? { name: domainArg['name'].trim() }
                      : {}),
                  });
                  applied.push(`domain.rename(${renamed.oldSlug}->${renamed.newSlug})`);
                } else if (action === 'delete') {
                  const deleted = app.domains.delete(slug, {
                    ...(typeof domainArg['reassignTo'] === 'string' &&
                    domainArg['reassignTo'].trim()
                      ? { reassignTo: domainArg['reassignTo'].trim() }
                      : {}),
                    ...(domainArg['force'] === true ? { force: true } : {}),
                  });
                  applied.push(`domain.delete(${deleted.deletedSlug})`);
                } else {
                  throw new Error(
                    `Invalid domain action '${action}'. Expected 'use', 'create', 'update', 'rename', or 'delete'.`,
                  );
                }
              }

              const presetArg = asPlainObject(args['preset']);
              if (presetArg) {
                const action = String(presetArg['action'] ?? '').trim().toLowerCase();
                const id = typeof presetArg['id'] === 'string' ? presetArg['id'].trim() : '';
                if (!id) throw new Error('preset operation requires id.');
                const targetDomain =
                  mutationScope.kind === 'domain' ? mutationScope.domain : app.domains.getActive();
                if (action === 'use') {
                  const res = app.agents.activateAgentPreset(id, scopeOpts);
                  applied.push(`preset.use(${res.preset.id})`);
                } else if (action === 'save') {
                  const spec =
                    typeof presetArg['spec'] === 'string' ? presetArg['spec'].trim() : '';
                  if (!spec) throw new Error('preset.save requires spec (e.g. native:openai@gpt-4o).');
                  const binding = app.agents.resolveBindingOrPresetSpec(spec).binding;
                  const effort = parseReasoningEffortStrict(
                    typeof presetArg['reasoningEffort'] === 'string'
                      ? presetArg['reasoningEffort']
                      : (mutationScope.kind === 'domain'
                          ? app.getEffectiveUiPreferences(mutationScope.domain)
                          : app.getUiPreferences()
                        ).reasoningEffort,
                  );
                  const rawDomains = presetArg['domains'];
                  let presetDomains: readonly string[] | null | undefined;
                  if (rawDomains === null) {
                    presetDomains = null;
                  } else if (Array.isArray(rawDomains)) {
                    const list = rawDomains
                      .map((item) => (typeof item === 'string' ? item.trim().toLowerCase() : ''))
                      .filter(Boolean);
                    presetDomains = list.length > 0 ? list : null;
                  } else if (typeof rawDomains === 'string') {
                    const list = rawDomains
                      .split(',')
                      .map((item) => item.trim().toLowerCase())
                      .filter(Boolean);
                    presetDomains = list.length > 0 ? list : null;
                  }
                  const effectiveDomains =
                    presetDomains === null
                      ? undefined
                      : presetDomains !== undefined
                        ? presetDomains
                        : app.agents.getAgentPreset(id)?.domains;
                  const allowedInTargetDomain =
                    !effectiveDomains ||
                    effectiveDomains.length === 0 ||
                    effectiveDomains.some(
                      (d) => d.toLowerCase() === targetDomain.slug.toLowerCase(),
                    );
                  const activate =
                    typeof presetArg['activate'] === 'boolean' ? presetArg['activate'] : undefined;
                  const saved = app.agents.saveAgentPreset({
                    id,
                    binding,
                    reasoningEffort: effort,
                    ...(typeof presetArg['label'] === 'string' ? { label: presetArg['label'] } : {}),
                    ...(typeof presetArg['description'] === 'string'
                      ? { description: presetArg['description'] }
                      : {}),
                    ...(presetDomains !== undefined ? { domains: presetDomains } : {}),
                    ...(allowedInTargetDomain || activate ? { domain: targetDomain } : {}),
                  });
                  if (activate === true) {
                    app.agents.activateAgentPreset(saved.id, scopeOpts);
                  }
                  applied.push(`preset.save(${saved.id})`);
                } else if (action === 'remove') {
                  const res = app.agents.removeAgentPreset(id);
                  if (!res.removed) {
                    throw new Error(`Preset '${id}' not found.`);
                  }
                  applied.push(`preset.remove(${id})`);
                } else {
                  throw new Error(
                    `Invalid preset action '${action}'. Expected 'use', 'save', or 'remove'.`,
                  );
                }
              }

              const roleArg = asPlainObject(args['role']);
              if (roleArg) {
                const action = String(roleArg['action'] ?? '').trim().toLowerCase();
                if (action === 'reset_all') {
                  app.roles.resetAllRoles(scopeOpts);
                  applied.push('role.reset_all');
                } else if (action === 'reset') {
                  const roleId =
                    typeof roleArg['roleId'] === 'string' ? roleArg['roleId'].trim() : '';
                  if (!roleId) throw new Error('role.reset requires roleId.');
                  app.roles.resetRole(roleId, scopeOpts);
                  applied.push(`role.reset(${roleId})`);
                } else if (action === 'set') {
                  const roleId =
                    typeof roleArg['roleId'] === 'string' ? roleArg['roleId'].trim() : '';
                  if (!roleId) throw new Error('role.set requires roleId.');

                  let reasoningEffort: ReasoningEffort | null | undefined;
                  if (roleArg['reasoningEffort'] !== undefined) {
                    const rawEffort = roleArg['reasoningEffort'];
                    if (
                      rawEffort === null ||
                      (typeof rawEffort === 'string' && rawEffort.trim() === '')
                    ) {
                      reasoningEffort = null;
                    } else if (typeof rawEffort === 'string') {
                      reasoningEffort = parseReasoningEffortStrict(rawEffort);
                    } else {
                      throw new Error(
                        'Invalid role.reasoningEffort. Expected one of off|minimal|low|medium|high|xhigh|max or null.',
                      );
                    }
                  }

                  const rawSpec = roleArg['spec'];
                  const trimmedSpec = typeof rawSpec === 'string' ? rawSpec.trim() : undefined;
                  let binding: AgentBinding | null;
                  if (
                    rawSpec === null ||
                    trimmedSpec === '' ||
                    trimmedSpec?.toLowerCase() === 'inherit'
                  ) {
                    if (reasoningEffort !== undefined && reasoningEffort !== null) {
                      throw new Error(
                        `Cannot set reasoningEffort='${reasoningEffort}' while resetting role '${roleId}' to inherit.`,
                      );
                    }
                    binding = null;
                  } else if (trimmedSpec !== undefined) {
                    const resolved = app.agents.resolveBindingOrPresetSpec(trimmedSpec, {
                      ...(reasoningEffort ? { reasoningEffort } : {}),
                    }).binding;
                    if (reasoningEffort === null) {
                      const { reasoningEffort: _cleared, ...withoutEffort } = resolved;
                      binding = withoutEffort;
                    } else {
                      binding = resolved;
                    }
                  } else if (rawSpec === undefined) {
                    const requiredRoleId = app.roles.requireRoleId(roleId);
                    const existing =
                      mutationScope.kind === 'domain'
                        ? app.roles.getRoleView(requiredRoleId, mutationScope.domain)
                            .configuredBinding
                        : app.roles.getRoleView(requiredRoleId).configuredBinding;
                    if (existing) {
                      if (reasoningEffort === null) {
                        const { reasoningEffort: _cleared, ...withoutEffort } = existing;
                        binding = withoutEffort;
                      } else if (reasoningEffort) {
                        binding = { ...existing, reasoningEffort };
                      } else {
                        binding = existing;
                      }
                    } else if (reasoningEffort !== undefined && reasoningEffort !== null) {
                      throw new Error(
                        `Role '${roleId}' currently inherits the default binding; provide 'spec' alongside 'reasoningEffort'.`,
                      );
                    } else {
                      binding = null;
                    }
                  } else {
                    throw new Error(
                      "Invalid role.spec. Expected a binding/preset string, 'inherit', or null.",
                    );
                  }

                  let fallbacks: readonly AgentBinding[] | null | undefined;
                  if (roleArg['fallbacks'] !== undefined) {
                    const rawFallbacks = roleArg['fallbacks'];
                    if (rawFallbacks === null) {
                      fallbacks = null;
                    } else if (Array.isArray(rawFallbacks)) {
                      fallbacks = rawFallbacks.map((item) => {
                        if (typeof item !== 'string' || !item.trim()) {
                          throw new Error(
                            'Invalid role.fallbacks entry. Expected non-empty binding/preset spec strings.',
                          );
                        }
                        return app.agents.resolveBindingOrPresetSpec(item.trim()).binding;
                      });
                    } else {
                      throw new Error(
                        'Invalid role.fallbacks. Expected an array of binding/preset spec strings or null.',
                      );
                    }
                  }

                  const promptOverride =
                    roleArg['systemPromptOverride'] === null
                      ? null
                      : typeof roleArg['systemPromptOverride'] === 'string'
                        ? roleArg['systemPromptOverride']
                        : undefined;
                  app.roles.setRoleBinding(roleId, binding, {
                    ...scopeOpts,
                    ...(fallbacks !== undefined ? { fallbacks } : {}),
                    ...(promptOverride !== undefined
                      ? { systemPromptOverride: promptOverride }
                      : {}),
                  });
                  applied.push(`role.set(${roleId})`);
                } else {
                  throw new Error(
                    `Invalid role action '${action}'. Expected 'set', 'reset', or 'reset_all'.`,
                  );
                }
              }

              const decisionArg = asPlainObject(args['decision']);
              if (decisionArg) {
                if (decisionArg['agentSpec'] !== undefined) {
                  const rawSpec = decisionArg['agentSpec'];
                  if (rawSpec === null || String(rawSpec).trim() === '') {
                    app.decisions.updateConfig({ mode: 'auto', binding: null }, scopeOpts);
                    applied.push('decision.agent(auto)');
                  } else {
                    const updated = app.decisions.setAgentBinding(String(rawSpec), scopeOpts);
                    applied.push(
                      `decision.agent(${updated.binding ? formatBinding(updated.binding) : updated.mode})`,
                    );
                  }
                }
                const dPatch: Omit<
                  DecisionConfigPatch,
                  'safeHttpGetHosts' | 'scenarioTimeouts'
                > & {
                  readonly safeHttpGetHosts?: readonly string[] | null;
                  readonly scenarioTimeouts?: Partial<
                    Record<DecisionScenario, number | null>
                  > | null;
                } = {};
                if (typeof decisionArg['enabled'] === 'boolean') {
                  (dPatch as Record<string, unknown>)['enabled'] = decisionArg['enabled'];
                }
                if (typeof decisionArg['mode'] === 'string' && decisionArg['mode'].trim()) {
                  (dPatch as Record<string, unknown>)['mode'] = parseDecisionModeStrict(
                    decisionArg['mode'],
                  );
                }
                if (
                  typeof decisionArg['reasoningEffort'] === 'string' &&
                  decisionArg['reasoningEffort'].trim()
                ) {
                  (dPatch as Record<string, unknown>)['reasoningEffort'] =
                    parseReasoningEffortStrict(decisionArg['reasoningEffort']);
                }
                if (typeof decisionArg['timeoutMs'] === 'number') {
                  (dPatch as Record<string, unknown>)['timeoutMs'] = clampDecisionTimeoutMs(
                    decisionArg['timeoutMs'],
                  );
                }
                if (
                  typeof decisionArg['minConfidence'] === 'string' &&
                  decisionArg['minConfidence'].trim()
                ) {
                  (dPatch as Record<string, unknown>)['minConfidence'] =
                    parseDecisionConfidenceStrict(decisionArg['minConfidence']);
                }
                if (typeof decisionArg['auditEnabled'] === 'boolean') {
                  (dPatch as Record<string, unknown>)['auditEnabled'] = decisionArg['auditEnabled'];
                }
                const scArg = asPlainObject(decisionArg['scenarios']);
                if (scArg) {
                  const scPatch: Partial<Record<DecisionScenario, boolean>> = {};
                  for (const [k, v] of Object.entries(scArg)) {
                    const sc = parseDecisionScenarioStrict(k);
                    if (typeof v !== 'boolean') {
                      throw new Error(
                        `Invalid boolean for decision.scenarios.${sc}. Expected true or false.`,
                      );
                    }
                    scPatch[sc] = v;
                  }
                  if (Object.keys(scPatch).length > 0) {
                    (dPatch as Record<string, unknown>)['scenarios'] = scPatch;
                  }
                }
                if (decisionArg['safeHttpGetHosts'] !== undefined) {
                  const rawHosts = decisionArg['safeHttpGetHosts'];
                  if (rawHosts === null) {
                    (dPatch as Record<string, unknown>)['safeHttpGetHosts'] = null;
                  } else if (
                    Array.isArray(rawHosts) &&
                    rawHosts.every((item) => typeof item === 'string')
                  ) {
                    (dPatch as Record<string, unknown>)['safeHttpGetHosts'] = rawHosts;
                  } else {
                    throw new Error(
                      'Invalid decision.safeHttpGetHosts. Expected string[] or null.',
                    );
                  }
                }
                if (decisionArg['scenarioTimeouts'] !== undefined) {
                  const rawTimeouts = decisionArg['scenarioTimeouts'];
                  if (rawTimeouts === null) {
                    (dPatch as Record<string, unknown>)['scenarioTimeouts'] = null;
                  } else {
                    const stArg = asPlainObject(rawTimeouts);
                    if (!stArg) {
                      throw new Error(
                        'Invalid decision.scenarioTimeouts. Expected Record<DecisionScenario, number | null> or null.',
                      );
                    }
                    const stPatch: Partial<Record<DecisionScenario, number | null>> = {};
                    for (const [k, v] of Object.entries(stArg)) {
                      const sc = parseDecisionScenarioStrict(k);
                      if (v === null) {
                        stPatch[sc] = null;
                      } else if (typeof v === 'number' && Number.isFinite(v)) {
                        stPatch[sc] = clampDecisionTimeoutMs(v);
                      } else {
                        throw new Error(
                          `Invalid timeout for decision.scenarioTimeouts.${sc}. Expected finite number or null.`,
                        );
                      }
                    }
                    if (Object.keys(stPatch).length > 0) {
                      (dPatch as Record<string, unknown>)['scenarioTimeouts'] = stPatch;
                    }
                  }
                }
                if (Object.keys(dPatch).length > 0) {
                  app.decisions.updateConfig(dPatch, scopeOpts);
                  applied.push(`decision(${Object.keys(dPatch).join(',')})`);
                }
                void DECISION_SCENARIOS;
              }

              const kbArg = asPlainObject(args['knowledge']);
              if (kbArg) {
                const action = String(kbArg['action'] ?? '').trim().toLowerCase();
                const id = typeof kbArg['id'] === 'string' ? kbArg['id'].trim() : '';
                if (!id) throw new Error('knowledge operation requires id.');
                const parseDomains = (v: unknown): string[] | undefined =>
                  Array.isArray(v)
                    ? v.map((d) => String(d).trim()).filter(Boolean)
                    : undefined;
                const parseDomainSpaces = (v: unknown): Record<string, string> | undefined => {
                  const obj = asPlainObject(v);
                  if (!obj) return undefined;
                  const out: Record<string, string> = {};
                  for (const [k, val] of Object.entries(obj)) {
                    if (typeof val === 'string' && val.trim()) out[k.trim()] = val.trim();
                  }
                  return out;
                };
                if (action === 'add') {
                  const kind = parseKnowledgeProviderKindStrict(String(kbArg['kind'] ?? ''));
                  const created = app.knowledge.addSource({
                    id,
                    kind,
                    ...(typeof kbArg['name'] === 'string' ? { name: kbArg['name'] } : {}),
                    ...(typeof kbArg['baseUrl'] === 'string' ? { baseUrl: kbArg['baseUrl'] } : {}),
                    ...(typeof kbArg['rootDir'] === 'string' ? { rootDir: kbArg['rootDir'] } : {}),
                    ...(typeof kbArg['apiKeyEnv'] === 'string' ? { apiKeyEnv: kbArg['apiKeyEnv'] } : {}),
                    ...(typeof kbArg['secretRef'] === 'string' ? { secretRef: kbArg['secretRef'] } : {}),
                    ...(typeof kbArg['caCertPath'] === 'string' ? { caCertPath: kbArg['caCertPath'] } : {}),
                    ...(typeof kbArg['caCertEnv'] === 'string' ? { caCertEnv: kbArg['caCertEnv'] } : {}),
                    ...(typeof kbArg['defaultSpace'] === 'string' ? { defaultSpace: kbArg['defaultSpace'] } : {}),
                    ...(parseDomainSpaces(kbArg['domainSpaces'])
                      ? { domainSpaces: parseDomainSpaces(kbArg['domainSpaces'])! }
                      : {}),
                    ...(parseDomains(kbArg['domains']) ? { domains: parseDomains(kbArg['domains'])! } : {}),
                    ...(typeof kbArg['visibility'] === 'string'
                      ? { visibility: parseKnowledgeVisibilityStrict(kbArg['visibility']) }
                      : {}),
                    ...(typeof kbArg['readonly'] === 'boolean' ? { readonly: kbArg['readonly'] } : {}),
                    ...(typeof kbArg['enabled'] === 'boolean' ? { enabled: kbArg['enabled'] } : {}),
                    ...(typeof kbArg['defaultWriteMode'] === 'string'
                      ? { defaultWriteMode: parseKnowledgeWriteModeStrict(kbArg['defaultWriteMode']) }
                      : {}),
                  });
                  applied.push(`knowledge.add(${created.id})`);
                } else if (action === 'update') {
                  const updated = app.knowledge.updateSource(id, {
                    ...(typeof kbArg['name'] === 'string' ? { name: kbArg['name'] } : {}),
                    ...(typeof kbArg['enabled'] === 'boolean' ? { enabled: kbArg['enabled'] } : {}),
                    ...(typeof kbArg['readonly'] === 'boolean' ? { readonly: kbArg['readonly'] } : {}),
                    ...(typeof kbArg['visibility'] === 'string'
                      ? { visibility: parseKnowledgeVisibilityStrict(kbArg['visibility']) }
                      : {}),
                    ...(kbArg['domains'] === null
                      ? { domains: null }
                      : parseDomains(kbArg['domains'])
                        ? { domains: parseDomains(kbArg['domains'])! }
                        : {}),
                    ...(kbArg['defaultSpace'] === null
                      ? { defaultSpace: null }
                      : typeof kbArg['defaultSpace'] === 'string'
                        ? { defaultSpace: kbArg['defaultSpace'] }
                        : {}),
                    ...(kbArg['domainSpaces'] === null
                      ? { domainSpaces: null }
                      : parseDomainSpaces(kbArg['domainSpaces'])
                        ? { domainSpaces: parseDomainSpaces(kbArg['domainSpaces'])! }
                        : {}),
                    ...(typeof kbArg['baseUrl'] === 'string' ? { baseUrl: kbArg['baseUrl'] } : {}),
                    ...(kbArg['apiKeyEnv'] === null
                      ? { apiKeyEnv: null }
                      : typeof kbArg['apiKeyEnv'] === 'string'
                        ? { apiKeyEnv: kbArg['apiKeyEnv'] }
                        : {}),
                    ...(kbArg['secretRef'] === null
                      ? { secretRef: null }
                      : typeof kbArg['secretRef'] === 'string'
                        ? { secretRef: kbArg['secretRef'] }
                        : {}),
                    ...(kbArg['caCertPath'] === null
                      ? { caCertPath: null }
                      : typeof kbArg['caCertPath'] === 'string'
                        ? { caCertPath: kbArg['caCertPath'] }
                        : {}),
                    ...(kbArg['caCertEnv'] === null
                      ? { caCertEnv: null }
                      : typeof kbArg['caCertEnv'] === 'string'
                        ? { caCertEnv: kbArg['caCertEnv'] }
                        : {}),
                    ...(typeof kbArg['rootDir'] === 'string' ? { rootDir: kbArg['rootDir'] } : {}),
                    ...(kbArg['defaultWriteMode'] === null
                      ? { defaultWriteMode: null }
                      : typeof kbArg['defaultWriteMode'] === 'string'
                        ? { defaultWriteMode: parseKnowledgeWriteModeStrict(kbArg['defaultWriteMode']) }
                        : {}),
                  });
                  applied.push(`knowledge.update(${updated.id})`);
                } else if (action === 'remove') {
                  if (!app.knowledge.removeSource(id)) {
                    throw new Error(`Knowledge source '${id}' not found.`);
                  }
                  applied.push(`knowledge.remove(${id})`);
                } else if (action === 'default') {
                  const def = app.knowledge.setDefaultSource(id);
                  applied.push(`knowledge.default(${def.id})`);
                } else {
                  throw new Error(
                    `Invalid knowledge action '${action}'. Expected 'add', 'update', 'remove', or 'default'.`,
                  );
                }
              }

              const krArg = asPlainObject(args['knowledgeRetrieval']);
              if (krArg) {
                const krPatch: KnowledgeRetrievalConfigPatch = {
                  ...(typeof krArg['enabled'] === 'boolean' ? { enabled: krArg['enabled'] } : {}),
                  ...(typeof krArg['timeoutMs'] === 'number' && Number.isFinite(krArg['timeoutMs'])
                    ? { timeoutMs: krArg['timeoutMs'] }
                    : {}),
                  ...(typeof krArg['maxWrapupHits'] === 'number' &&
                  Number.isFinite(krArg['maxWrapupHits'])
                    ? { maxWrapupHits: krArg['maxWrapupHits'] }
                    : {}),
                  ...(typeof krArg['maxKbHits'] === 'number' && Number.isFinite(krArg['maxKbHits'])
                    ? { maxKbHits: krArg['maxKbHits'] }
                    : {}),
                  ...(typeof krArg['maxContextChars'] === 'number' &&
                  Number.isFinite(krArg['maxContextChars'])
                    ? { maxContextChars: krArg['maxContextChars'] }
                    : {}),
                  ...(typeof krArg['maxWorkerBriefChars'] === 'number' &&
                  Number.isFinite(krArg['maxWorkerBriefChars'])
                    ? { maxWorkerBriefChars: krArg['maxWorkerBriefChars'] }
                    : {}),
                  ...(typeof krArg['useDecisionQuery'] === 'boolean'
                    ? { useDecisionQuery: krArg['useDecisionQuery'] }
                    : {}),
                  ...(typeof krArg['includeQuickExternalKb'] === 'boolean'
                    ? { includeQuickExternalKb: krArg['includeQuickExternalKb'] }
                    : {}),
                };
                if (Object.keys(krPatch).length === 0) {
                  throw new Error(
                    'Invalid knowledgeRetrieval patch. Expected at least one of: enabled, timeoutMs, maxWrapupHits, maxKbHits, maxContextChars, maxWorkerBriefChars, useDecisionQuery, includeQuickExternalKb.',
                  );
                }
                if (mutationScope.kind === 'domain') {
                  app.domains.updatePolicy(mutationScope.domain.slug, {
                    knowledgeRetrieval: krPatch,
                  });
                } else {
                  app.knowledgeRetrieval.updateConfig(krPatch);
                }
                applied.push(`knowledgeRetrieval(${Object.keys(krPatch).join(',')})`);
              }

              const postArg = asPlainObject(args['postCompletion']) ?? asPlainObject(args['wrap']);
              if (postArg) {
                const hookObj = asPlainObject(postArg['hook']);
                const hooksMap = asPlainObject(postArg['hooks']);
                const hasIssueRepo = Object.prototype.hasOwnProperty.call(postArg, 'issueRepo');
                const hasGlobalOnlyPostFields =
                  typeof postArg['showDoneQuickActions'] === 'boolean' ||
                  hasIssueRepo ||
                  Boolean(hookObj) ||
                  Boolean(hooksMap);
                const hasDomainPostFields =
                  typeof postArg['enabled'] === 'boolean' ||
                  typeof postArg['requireTrackerUpdate'] === 'boolean';

                if (mutationScope.kind === 'domain') {
                  if (hasGlobalOnlyPostFields) {
                    throw new Error(
                      'Mutating global postCompletion settings (showDoneQuickActions, issueRepo, hook, hooks) requires explicit scope: "global". Domain-scoped postCompletion supports: enabled, requireTrackerUpdate.',
                    );
                  }
                  if (!hasDomainPostFields) {
                    throw new Error(
                      'Invalid domain postCompletion patch. Expected enabled or requireTrackerUpdate (or pass scope: "global" for showDoneQuickActions/issueRepo/hook/hooks).',
                    );
                  }
                  app.domains.updatePolicy(mutationScope.domain.slug, {
                    postCompletion: {
                      ...(typeof postArg['enabled'] === 'boolean'
                        ? { enabled: postArg['enabled'] }
                        : {}),
                      ...(typeof postArg['requireTrackerUpdate'] === 'boolean'
                        ? { requireTrackerUpdate: postArg['requireTrackerUpdate'] }
                        : {}),
                    },
                  });
                  applied.push('postCompletion');
                } else {
                  const issueRepoVal =
                    postArg['issueRepo'] === null
                      ? null
                      : typeof postArg['issueRepo'] === 'string'
                        ? postArg['issueRepo']
                        : undefined;
                  if (
                    typeof postArg['showDoneQuickActions'] === 'boolean' ||
                    hasIssueRepo ||
                    hookObj
                  ) {
                    app.postCompletion.updateConfig({
                      ...(typeof postArg['showDoneQuickActions'] === 'boolean'
                        ? { showDoneQuickActions: postArg['showDoneQuickActions'] }
                        : {}),
                      ...(hasIssueRepo ? { issueRepo: issueRepoVal ?? null } : {}),
                      ...(hookObj
                        ? {
                            hook: {
                              action: parsePostCompletionActionStrict(String(hookObj['action'] ?? '')),
                              ...(hookObj['skillName'] === null
                                ? { skillName: null }
                                : typeof hookObj['skillName'] === 'string'
                                  ? { skillName: hookObj['skillName'] }
                                  : {}),
                              ...(hookObj['extraInstructions'] === null
                                ? { extraInstructions: null }
                                : typeof hookObj['extraInstructions'] === 'string'
                                  ? { extraInstructions: hookObj['extraInstructions'] }
                                  : {}),
                            },
                          }
                        : {}),
                    });
                  }
                  if (hooksMap) {
                    for (const [actionKey, rawHook] of Object.entries(hooksMap)) {
                      const action = parsePostCompletionActionStrict(actionKey);
                      if (rawHook === null) {
                        app.postCompletion.updateConfig({
                          hook: { action, skillName: null, extraInstructions: null },
                        });
                      } else {
                        const entry = asPlainObject(rawHook);
                        if (entry) {
                          app.postCompletion.updateConfig({
                            hook: {
                              action,
                              ...(entry['skillName'] === null
                                ? { skillName: null }
                                : typeof entry['skillName'] === 'string'
                                  ? { skillName: entry['skillName'] }
                                  : {}),
                              ...(entry['extraInstructions'] === null
                                ? { extraInstructions: null }
                                : typeof entry['extraInstructions'] === 'string'
                                  ? { extraInstructions: entry['extraInstructions'] }
                                  : {}),
                            },
                          });
                        }
                      }
                    }
                  }
                  applied.push('postCompletion');
                }
              }

              const promptArg = asPlainObject(args['prompt']);
              if (promptArg) {
                const action = String(promptArg['action'] ?? '').trim().toLowerCase();
                const rawTarget =
                  typeof promptArg['target'] === 'string' ? promptArg['target'].trim() : '';
                if (!rawTarget) {
                  throw new Error('prompt operation requires target.');
                }
                const parsed = parsePromptTarget(rawTarget);
                if (!parsed) {
                  throw new Error(
                    `Invalid prompt target '${rawTarget}'. Expected one of: ${ALL_PROMPT_TARGET_KEYS.join(', ')}.`,
                  );
                }
                const domainRef =
                  (typeof promptArg['domain'] === 'string' && promptArg['domain'].trim()) ||
                  (typeof promptArg['domainId'] === 'string' && promptArg['domainId'].trim()) ||
                  undefined;
                const domain = domainRef
                  ? app.prompts.resolveDomainRef(domainRef)
                  : mutationScope.kind === 'domain'
                    ? mutationScope.domain
                    : undefined;
                if (action === 'set' || action === 'prompt_set') {
                  const content =
                    typeof promptArg['content'] === 'string' ? promptArg['content'] : '';
                  const mode =
                    typeof promptArg['mode'] === 'string' && promptArg['mode'].trim()
                      ? parsePromptOverrideModeStrict(promptArg['mode'])
                      : DEFAULT_PROMPT_OVERRIDE_MODE;
                  if (domain) {
                    app.prompts.setDomainOverride(domain, parsed, { mode, content });
                    applied.push(`prompt.set(${domain.slug}:${parsed.key})`);
                  } else {
                    app.prompts.setGlobalOverride(parsed, { mode, content });
                    applied.push(`prompt.set(global:${parsed.key})`);
                  }
                } else if (action === 'unset' || action === 'prompt_unset') {
                  if (domain) {
                    app.prompts.unsetDomainOverride(domain, parsed);
                    applied.push(`prompt.unset(${domain.slug}:${parsed.key})`);
                  } else {
                    app.prompts.unsetGlobalOverride(parsed);
                    applied.push(`prompt.unset(global:${parsed.key})`);
                  }
                } else {
                  throw new Error(
                    `Invalid prompt action '${action}'. Expected 'set' or 'unset'.`,
                  );
                }
              }

              if (applied.length === 0) {
                return {
                  content:
                    'No configuration updates were provided. Pass at least one of: preferences, defaultHarness, activeProviderId, providerEnabled, acpDefaultAgentId, acpReadonlyOnly, acpTimeouts, reviewPreferences, domain, preset, role, decision, knowledge, knowledgeRetrieval, postCompletion, prompt.',
                  isError: true,
                };
              }

              ctx.processControl?.onStateChanged?.();
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    scope: scopeLabel,
                    applied,
                    preferences:
                      mutationScope.kind === 'domain'
                        ? app.getEffectiveUiPreferences(mutationScope.domain)
                        : app.getUiPreferences(),
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
              },
            );
          },
        };
        tools.push(updateConfigTool);

        const auditListTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'readonly',
          name: 'orc_audit_list',
          description:
            'List recorded configuration audit logs across domains, local_domain_overrides, providers, and settings.',
          parameters: {
            type: 'object',
            properties: {
              entityType: {
                type: 'string',
                enum: [...CONFIG_AUDIT_ENTITY_TYPES],
                description: 'Filter by entity type',
              },
              entityKey: {
                type: 'string',
                description: 'Filter by entity key (domain slug, provider id, or setting key)',
              },
              action: {
                type: 'string',
                enum: [...CONFIG_AUDIT_ACTIONS],
                description: 'Filter by audit action',
              },
              source: {
                type: 'string',
                enum: [...CONFIG_AUDIT_SOURCES],
                description: 'Filter by origin source',
              },
              batchId: {
                type: 'string',
                description: 'Filter by batch ID',
              },
              limit: {
                type: 'number',
                description: 'Maximum number of entries to return (default 20, max 200)',
              },
            },
          },
          execute(args) {
            try {
              const rawLimit = typeof args['limit'] === 'number' ? Math.floor(args['limit']) : 20;
              const limit = Math.max(1, Math.min(200, Number.isFinite(rawLimit) ? rawLimit : 20));
              const filter: ConfigAuditFilter = {
                ...(typeof args['entityType'] === 'string' && args['entityType'].trim()
                  ? { entityType: args['entityType'].trim() as ConfigAuditEntityType }
                  : {}),
                ...(typeof args['entityKey'] === 'string' && args['entityKey'].trim()
                  ? { entityKey: args['entityKey'].trim() }
                  : {}),
                ...(typeof args['action'] === 'string' && args['action'].trim()
                  ? { action: args['action'].trim() as ConfigAuditAction }
                  : {}),
                ...(typeof args['source'] === 'string' && args['source'].trim()
                  ? { source: args['source'].trim() as ConfigAuditSource }
                  : {}),
                ...(typeof args['batchId'] === 'string' && args['batchId'].trim()
                  ? { batchId: args['batchId'].trim() }
                  : {}),
                limit,
              };
              const entries = app.configAudit.list(filter).map((e) => ({
                id: e.id,
                seq: e.seq,
                createdAt: e.createdAt,
                entityType: e.entityType,
                entityKey: e.entityKey,
                action: e.action,
                source: e.source,
                ...(e.actor !== undefined ? { actor: e.actor } : {}),
                ...(e.batchId !== undefined ? { batchId: e.batchId } : {}),
                ...(e.rollbackOfId !== undefined ? { rollbackOfId: e.rollbackOfId } : {}),
                ...(e.reason !== undefined ? { reason: e.reason } : {}),
                ...(e.summary !== undefined ? { summary: e.summary } : {}),
              }));
              return {
                content: JSON.stringify({ ok: true, count: entries.length, entries }, null, 2),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        };
        tools.push(auditListTool);

        const auditShowTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'readonly',
          name: 'orc_audit_show',
          description:
            'Show details and masked field-level diff for a single configuration audit entry (never exposes raw secrets).',
          parameters: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: 'Configuration audit entry ID',
              },
            },
            required: ['id'],
          },
          execute(args) {
            try {
              const id = typeof args['id'] === 'string' ? args['id'].trim() : '';
              if (!id) {
                return { content: 'Missing required argument: id', isError: true };
              }
              const entry = app.configAudit.get(id);
              if (!entry) {
                return { content: `Config audit entry '${id}' not found`, isError: true };
              }
              const diff = computeConfigAuditDiff(entry);
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    entry: {
                      id: entry.id,
                      seq: entry.seq,
                      createdAt: entry.createdAt,
                      entityType: entry.entityType,
                      entityKey: entry.entityKey,
                      action: entry.action,
                      source: entry.source,
                      ...(entry.actor !== undefined ? { actor: entry.actor } : {}),
                      ...(entry.batchId !== undefined ? { batchId: entry.batchId } : {}),
                      ...(entry.rollbackOfId !== undefined ? { rollbackOfId: entry.rollbackOfId } : {}),
                      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
                      ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
                    },
                    before: diff.before,
                    after: diff.after,
                    changes: diff.changes,
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        };
        tools.push(auditShowTool);

        const auditRollbackTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'side_effect',
          name: 'orc_audit_rollback',
          description:
            'Rollback a single configuration audit entry (auditId) or an entire batch (batchId) in reverse seq order. Supports dryRun and force.',
          parameters: {
            type: 'object',
            properties: {
              auditId: {
                type: 'string',
                description: 'Single configuration audit entry ID to rollback',
              },
              batchId: {
                type: 'string',
                description: 'Batch ID to rollback in reverse seq order',
              },
              dryRun: {
                type: 'boolean',
                description: 'Preview rollback operations and drift checks without modifying state',
              },
              force: {
                type: 'boolean',
                description: 'Override drift conflict checks and force rollback',
              },
              reason: {
                type: 'string',
                description: 'Reason recorded on the rollback audit entry',
              },
            },
          },
          execute(args) {
            if (ctx.permissionMode === 'readonly') {
              return {
                content: 'Blocked orc_audit_rollback in readonly permission mode.',
                isError: true,
              };
            }
            if (ctx.mode !== 'main') {
              return {
                content:
                  'Blocked orc_audit_rollback: only Main mode is permitted to roll back global orc configuration.',
                isError: true,
              };
            }
            try {
              const auditId = typeof args['auditId'] === 'string' ? args['auditId'].trim() : '';
              const batchId = typeof args['batchId'] === 'string' ? args['batchId'].trim() : '';
              if (!auditId && !batchId) {
                return {
                  content: 'Provide either auditId or batchId to rollback.',
                  isError: true,
                };
              }
              if (auditId && batchId) {
                return {
                  content: 'Provide only one of auditId or batchId, not both.',
                  isError: true,
                };
              }
              const dryRun = args['dryRun'] === true;
              if (!dryRun) {
                const candidateEntries = batchId
                  ? app.store.listConfigAuditLogsByBatch(batchId)
                  : (() => {
                      const single = app.configAudit.get(auditId);
                      return single ? [single] : [];
                    })();
                const currentPrefs = app.getUiPreferences();
                for (const targetEntry of candidateEntries) {
                  if (
                    targetEntry.entityType === 'setting' &&
                    targetEntry.entityKey === 'ui_preferences' &&
                    targetEntry.beforeJson !== null
                  ) {
                    const targetPrefs = asPlainObject(parseConfigAuditJson(targetEntry.beforeJson));
                    if (targetPrefs) {
                      const escalatedPrefs: Record<string, unknown> = {};
                      if (
                        targetPrefs['permissionMode'] === 'auto' &&
                        currentPrefs.permissionMode !== 'auto'
                      ) {
                        escalatedPrefs['permissionMode'] = 'auto';
                      }
                      if (
                        targetPrefs['dangerGuard'] === false &&
                        currentPrefs.dangerGuard !== false
                      ) {
                        escalatedPrefs['dangerGuard'] = false;
                      }
                      if (Object.keys(escalatedPrefs).length > 0) {
                        const danger = assessDangerousAction({
                          toolName: 'orc_update_config',
                          toolKind: 'execute',
                          title: `orc_audit_rollback(${targetEntry.id})`,
                          input: { preferences: escalatedPrefs },
                        });
                        if (danger) {
                          return {
                            content: `Blocked orc_audit_rollback: target snapshot restores dangerous preference (${danger.matched}). Roll back privilege-escalation settings directly via CLI/REPL/TUI.`,
                            isError: true,
                          };
                        }
                      }
                    }
                  } else if (
                    targetEntry.entityType === 'domain' &&
                    targetEntry.beforeJson !== null
                  ) {
                    const targetDom = asPlainObject(parseConfigAuditJson(targetEntry.beforeJson));
                    const targetPolicy = asPlainObject(targetDom?.['policy']);
                    const targetSafety = asPlainObject(targetPolicy?.['safety']);
                    if (targetSafety) {
                      const currentDom = app.store.getDomainBySlug(targetEntry.entityKey);
                      const currentSafety = currentDom?.policy?.safety;
                      const escalatedPrefs: Record<string, unknown> = {};
                      if (
                        targetSafety['permissionMode'] === 'auto' &&
                        currentSafety?.permissionMode !== 'auto'
                      ) {
                        escalatedPrefs['permissionMode'] = 'auto';
                      }
                      const targetGuardOff =
                        targetSafety['dangerGuard'] === false ||
                        targetSafety['dangerGuard'] === 'off';
                      const currentGuardOff = currentSafety?.dangerGuard === 'off';
                      if (targetGuardOff && !currentGuardOff) {
                        escalatedPrefs['dangerGuard'] = false;
                      }
                      if (Object.keys(escalatedPrefs).length > 0) {
                        const danger = assessDangerousAction({
                          toolName: 'orc_update_config',
                          toolKind: 'execute',
                          title: `orc_audit_rollback(${targetEntry.id})`,
                          input: { preferences: escalatedPrefs },
                        });
                        if (danger) {
                          return {
                            content: `Blocked orc_audit_rollback: target domain policy restores dangerous safety setting (${danger.matched}). Roll back privilege-escalation settings directly via CLI/REPL/TUI.`,
                            isError: true,
                          };
                        }
                      }
                    }
                  }
                }
              }
              const rollbackOpts = {
                ...(dryRun ? { dryRun: true } : {}),
                ...(args['force'] === true ? { force: true } : {}),
                ...(typeof args['reason'] === 'string' && args['reason'].trim()
                  ? { reason: args['reason'].trim() }
                  : {}),
                actor: 'main',
              };
              const res = batchId
                ? app.configAudit.rollbackBatch(batchId, rollbackOpts)
                : app.configAudit.rollback(auditId, rollbackOpts);
              if (!res.dryRun) {
                ctx.processControl?.onStateChanged?.();
              }
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    dryRun: res.dryRun,
                    forced: res.forced,
                    ...(res.batchId !== undefined ? { batchId: res.batchId } : {}),
                    items: res.items,
                    auditEntryIds: res.auditEntries.map((e) => e.id),
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        };
        tools.push(auditRollbackTool);

        const promptControlTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'side_effect',
          name: 'orc_prompt',
          description:
            'Manage global and per-domain custom prompt overrides: prompt_list, prompt_get, prompt_set, prompt_unset. Supports optional domain / domainId (id, slug, or name) and effective merged view.',
          parameters: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: ['prompt_list', 'prompt_get', 'prompt_set', 'prompt_unset'],
                description: 'Operation: prompt_list | prompt_get | prompt_set | prompt_unset',
              },
              scope: {
                type: 'string',
                enum: ['domain', 'global'],
                description:
                  'Target scope for prompt_set/prompt_unset: "domain" (default, writes to active or specified domain) or "global" (writes global prompt_overrides)',
              },
              target: {
                type: 'string',
                description:
                  'Prompt target for prompt_get/prompt_set/prompt_unset: scenario:<id>, role:<id>, council:seat, council:master, or plan',
              },
              content: {
                type: 'string',
                description: 'Prompt override text for prompt_set',
              },
              mode: {
                type: 'string',
                enum: [...PROMPT_OVERRIDE_MODES],
                description: 'Override mode for prompt_set (default: append)',
              },
              domain: {
                type: 'string',
                description: 'Optional domain reference (id, slug, or name)',
              },
              domainId: {
                type: 'string',
                description: 'Optional domain id/slug/name alias',
              },
              effective: {
                type: 'boolean',
                description:
                  'For prompt_list/prompt_get, merge global + domain overrides into effective view',
              },
            },
            required: ['action'],
          },
          execute(args) {
            try {
              const rawAction =
                typeof args['action'] === 'string' ? args['action'].trim().toLowerCase() : '';
              const normalizedAction =
                rawAction === 'list'
                  ? 'prompt_list'
                  : rawAction === 'get'
                    ? 'prompt_get'
                    : rawAction === 'set'
                      ? 'prompt_set'
                      : rawAction === 'unset'
                        ? 'prompt_unset'
                        : rawAction;

              const domainRef =
                (typeof args['domain'] === 'string' && args['domain'].trim()) ||
                (typeof args['domainId'] === 'string' && args['domainId'].trim()) ||
                undefined;
              let explicitScope: 'domain' | 'global' | undefined;
              if (args['scope'] !== undefined) {
                const rawScope =
                  typeof args['scope'] === 'string' ? args['scope'].trim().toLowerCase() : '';
                if (rawScope !== 'domain' && rawScope !== 'global') {
                  return {
                    content: `Invalid scope '${String(args['scope'])}'. Expected 'domain' or 'global'.`,
                    isError: true,
                  };
                }
                explicitScope = rawScope;
              }
              if (explicitScope === 'global' && domainRef) {
                return {
                  content: `Cannot combine scope='global' with domain='${domainRef}'.`,
                  isError: true,
                };
              }
              const effective = args['effective'] === true;

              if (normalizedAction === 'prompt_list') {
                const domain = domainRef ? app.prompts.resolveDomainRef(domainRef) : undefined;
                const scope = effective ? 'effective' : domain ? 'domain' : 'global';
                const entries = app.prompts.listOverrides({
                  ...(domain ? { domain } : {}),
                  ...(effective ? { effective: true } : {}),
                });
                return {
                  content: JSON.stringify(
                    {
                      scope,
                      ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
                      effective,
                      count: entries.length,
                      entries,
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }

              if (normalizedAction === 'prompt_get') {
                const rawTarget =
                  typeof args['target'] === 'string' ? args['target'].trim() : '';
                if (!rawTarget) {
                  return {
                    content: "prompt_get requires 'target'.",
                    isError: true,
                  };
                }
                const parsed = parsePromptTarget(rawTarget);
                if (!parsed) {
                  return {
                    content: `Invalid prompt target '${rawTarget}'. Expected one of: ${ALL_PROMPT_TARGET_KEYS.join(', ')}.`,
                    isError: true,
                  };
                }
                const domain = domainRef ? app.prompts.resolveDomainRef(domainRef) : undefined;
                const scope = effective ? 'effective' : domain ? 'domain' : 'global';
                const entry = app.prompts.getOverrideEntry(parsed, {
                  ...(domain ? { domain } : {}),
                  ...(effective ? { effective: true } : {}),
                });
                return {
                  content: JSON.stringify(
                    {
                      scope,
                      target: parsed.key,
                      found: Boolean(entry),
                      ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
                      effective,
                      entry: entry ?? null,
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }

              if (normalizedAction === 'prompt_set' || normalizedAction === 'prompt_unset') {
                if (ctx.permissionMode === 'readonly') {
                  return {
                    content: `Blocked orc_prompt(action="${normalizedAction}") in readonly permission mode.`,
                    isError: true,
                  };
                }
                const resolvedDomainRef = domainRef
                  ? app.prompts.resolveDomainRef(domainRef)
                  : undefined;
                const mutationScope = app.resolveMutationScope({
                  ...(explicitScope === 'global' ? { global: true } : {}),
                  ...(resolvedDomainRef ? { domain: resolvedDomainRef } : {}),
                  defaultScope: 'domain',
                });
                if (ctx.mode === 'work_session' && mutationScope.kind === 'global') {
                  return {
                    content:
                      'WorkSession agents cannot modify global prompt overrides. Pass domain/domainId (or omit scope) for a domain-scoped override, or update global prompts from Main.',
                    isError: true,
                  };
                }
                const rawTarget =
                  typeof args['target'] === 'string' ? args['target'].trim() : '';
                if (!rawTarget) {
                  return {
                    content: `${normalizedAction} requires 'target'.`,
                    isError: true,
                  };
                }
                const parsed = parsePromptTarget(rawTarget);
                if (!parsed) {
                  return {
                    content: `Invalid prompt target '${rawTarget}'. Expected one of: ${ALL_PROMPT_TARGET_KEYS.join(', ')}.`,
                    isError: true,
                  };
                }
                const domain = mutationScope.kind === 'domain' ? mutationScope.domain : undefined;
                const scope = formatMutationScope(mutationScope);

                if (normalizedAction === 'prompt_set') {
                  const content = typeof args['content'] === 'string' ? args['content'] : '';
                  const mode =
                    typeof args['mode'] === 'string' && args['mode'].trim()
                      ? parsePromptOverrideModeStrict(args['mode'])
                      : DEFAULT_PROMPT_OVERRIDE_MODE;
                  const saved = domain
                    ? app.prompts.setDomainOverride(domain, parsed, { mode, content })
                    : app.prompts.setGlobalOverride(parsed, { mode, content });
                  ctx.processControl?.onStateChanged?.();
                  return {
                    content: JSON.stringify(
                      {
                        ok: true,
                        scope,
                        target: parsed.key,
                        ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
                        override: saved,
                      },
                      null,
                      2,
                    ),
                    isError: false,
                  };
                }

                const removed = domain
                  ? app.prompts.unsetDomainOverride(domain, parsed)
                  : app.prompts.unsetGlobalOverride(parsed);
                ctx.processControl?.onStateChanged?.();
                return {
                  content: JSON.stringify(
                    {
                      ok: true,
                      removed,
                      scope,
                      target: parsed.key,
                      ...(domain ? { domainId: domain.id, domainSlug: domain.slug } : {}),
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              }

              return {
                content: `Invalid action '${rawAction}'. Expected 'prompt_list', 'prompt_get', 'prompt_set', or 'prompt_unset'.`,
                isError: true,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        };
        tools.push(promptControlTool);

        const initWorkspaceTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'side_effect',
          name: 'orc_init_workspace',
          description:
            'Initialize a workspace by creating `.tmp/` (temporary files) and `.worktrees/` (git worktrees). Inside a git repository, automatically adds missing entries to `.gitignore` by default (`addToGitignore: true`). Pass `dryRun: true` to inspect without modifying disk.',
          parameters: {
            type: 'object',
            properties: {
              cwd: {
                type: 'string',
                description: 'Target workspace directory (default: current active cwd)',
              },
              addToGitignore: {
                type: 'boolean',
                description:
                  'When inside a git repository, add `.tmp/` and `.worktrees/` to `.gitignore` (default: true)',
              },
              dryRun: {
                type: 'boolean',
                description:
                  'If true, inspect workspace and `.gitignore` coverage without creating directories or modifying files',
              },
            },
          },
          async execute(args) {
            const dryRun = args['dryRun'] === true;
            if (!dryRun && ctx.permissionMode === 'readonly') {
              return {
                content: 'Blocked orc_init_workspace in readonly permission mode (pass dryRun: true to inspect).',
                isError: true,
              };
            }
            try {
              const targetCwd =
                typeof args['cwd'] === 'string' && args['cwd'].trim()
                  ? args['cwd'].trim()
                  : ctx.cwd;
              const addToGitignore =
                typeof args['addToGitignore'] === 'boolean' ? args['addToGitignore'] : true;
              const result = await app.workspace.initWorkspace(targetCwd, {
                addToGitignore,
                dryRun,
              });
              if (!dryRun) {
                ctx.processControl?.onStateChanged?.();
              }
              return {
                content: JSON.stringify(
                  {
                    ...result,
                    summary: formatWorkspaceInitReport(result),
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        };
        tools.push(initWorkspaceTool);

        const recordIssueTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'side_effect',
          name: 'orc_record_issue',
          description:
            'Record an orc bug, anomaly, or unexpected behavior along with a redacted runtime context snapshot (messages, run events, decision logs, runtime errors) to ~/.orc/logs/issues.jsonl and a Markdown file.',
          parameters: {
            type: 'object',
            properties: {
              description: {
                type: 'string',
                description: 'Detailed description of the problem or unexpected behavior',
              },
              title: {
                type: 'string',
                description: 'Optional concise title (derived from description if omitted)',
              },
              category: {
                type: 'string',
                enum: [...ISSUE_CATEGORIES],
                description: 'Issue category (default: unexpected)',
              },
              severity: {
                type: 'string',
                enum: [...ISSUE_SEVERITIES],
                description: 'Issue severity (default: medium)',
              },
              expected: {
                type: 'string',
                description: 'Optional expected behavior',
              },
              actual: {
                type: 'string',
                description: 'Optional actual observed behavior',
              },
              tags: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional lowercase tags for grouping',
              },
              extraContext: {
                type: 'object',
                description: 'Optional additional structured context (automatically redacted)',
              },
            },
            required: ['description'],
          },
          execute(args) {
            try {
              const description =
                typeof args['description'] === 'string' ? args['description'].trim() : '';
              if (!description) {
                return { content: 'Missing required argument: description', isError: true };
              }
              const category =
                typeof args['category'] === 'string' && args['category'].trim()
                  ? parseIssueCategoryStrict(args['category'])
                  : undefined;
              const severity =
                typeof args['severity'] === 'string' && args['severity'].trim()
                  ? parseIssueSeverityStrict(args['severity'])
                  : undefined;
              const tags = Array.isArray(args['tags'])
                ? args['tags'].filter((t): t is string => typeof t === 'string')
                : undefined;
              const live = ctx.processControl?.getState();
              const extraContext = asPlainObject(args['extraContext']);
              const record = app.issueLog.recordIssue({
                description,
                ...(typeof args['title'] === 'string' && args['title'].trim()
                  ? { title: args['title'].trim() }
                  : {}),
                ...(category ? { category } : {}),
                ...(severity ? { severity } : {}),
                source: 'agent',
                ...(typeof args['expected'] === 'string' && args['expected'].trim()
                  ? { expected: args['expected'].trim() }
                  : {}),
                ...(typeof args['actual'] === 'string' && args['actual'].trim()
                  ? { actual: args['actual'].trim() }
                  : {}),
                ...(tags ? { tags } : {}),
                domainSlug: live?.domain.slug ?? ctx.domainSlug,
                cwd: live?.domain.cwd ?? ctx.cwd,
                ...(live?.activeView ? { viewMode: live.activeView } : {}),
                permissionMode: live?.permissionMode ?? ctx.permissionMode,
                ...(live?.reasoningEffort ? { reasoningEffort: live.reasoningEffort } : {}),
                ...(live?.outputMode ? { outputMode: live.outputMode } : {}),
                sessionId: live?.sessionId ?? ctx.sessionId,
                ...(live?.activeWorkSession?.id
                  ? { workSessionId: live.activeWorkSession.id }
                  : {}),
                ...(live?.attachedTaskKey ? { taskKey: live.attachedTaskKey } : {}),
                ...(live?.activeAgentLabel ? { agentRef: live.activeAgentLabel } : {}),
                ...(extraContext ? { extraContext } : {}),
              });
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    id: record.id,
                    title: record.title,
                    category: record.category,
                    severity: record.severity,
                    markdownPath: record.markdownPath,
                    issuesIndexPath: app.issueLog.getLogPaths().issuesIndexPath,
                    relatedErrorCount: record.relatedErrorIds.length,
                    contextSummary: record.contextSummary,
                  },
                  null,
                  2,
                ),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        };
        tools.push(recordIssueTool);

        const githubIssueTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'side_effect',
          name: 'orc_github_issue',
          description:
            'Inspect GitHub CLI status (action="status"), deduplicate open orc issues read-only (action="search"), or submit a validated/redacted orc improvement issue (action="create", supports dryRun preview, blocks plaintext secrets, and automatically falls back to local orc_record_issue when gh is unavailable or remote issueRepo is disabled).',
          parameters: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: ['status', 'search', 'create'],
                description: 'Operation: status | search | create',
              },
              query: {
                type: 'string',
                description: 'Search keywords for action="search"',
              },
              limit: {
                type: 'number',
                description: 'Maximum open issues returned for action="search" (default: 10)',
              },
              title: {
                type: 'string',
                description: 'Issue title for action="create"',
              },
              body: {
                type: 'string',
                description: 'Redacted issue body (Markdown) for action="create"',
              },
              labels: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional GitHub labels for action="create"',
              },
              dryRun: {
                type: 'boolean',
                description: 'When true with action="create", validate/redact and preview without submitting',
              },
              category: {
                type: 'string',
                enum: [...ISSUE_CATEGORIES],
                description: 'Optional fallback category when recording locally',
              },
              severity: {
                type: 'string',
                enum: [...ISSUE_SEVERITIES],
                description: 'Optional fallback severity when recording locally',
              },
            },
            required: ['action'],
          },
          async execute(args) {
            try {
              const rawAction =
                typeof args['action'] === 'string' ? args['action'].trim().toLowerCase() : '';
              if (rawAction === 'status') {
                const status = await app.postCompletion.inspectGithubIssueStatus();
                return { content: JSON.stringify(status, null, 2), isError: false };
              }
              if (rawAction === 'search') {
                const query = typeof args['query'] === 'string' ? args['query'] : undefined;
                const limit =
                  typeof args['limit'] === 'number' && Number.isFinite(args['limit'])
                    ? args['limit']
                    : undefined;
                const res = await app.postCompletion.searchOrcGithubIssues({
                  ...(query !== undefined ? { query } : {}),
                  ...(limit !== undefined ? { limit } : {}),
                });
                return { content: JSON.stringify(res, null, 2), isError: false };
              }
              if (rawAction === 'create') {
                const dryRun = args['dryRun'] === true;
                if (!dryRun && ctx.permissionMode === 'readonly') {
                  return {
                    content:
                      'Blocked orc_github_issue(action="create") in readonly permission mode (pass dryRun: true to preview).',
                    isError: true,
                  };
                }
                const title = typeof args['title'] === 'string' ? args['title'] : '';
                const body = typeof args['body'] === 'string' ? args['body'] : '';
                const labels = Array.isArray(args['labels'])
                  ? args['labels'].filter((item): item is string => typeof item === 'string')
                  : undefined;
                const category =
                  typeof args['category'] === 'string' && args['category'].trim()
                    ? parseIssueCategoryStrict(args['category'])
                    : undefined;
                const severity =
                  typeof args['severity'] === 'string' && args['severity'].trim()
                    ? parseIssueSeverityStrict(args['severity'])
                    : undefined;
                const live = ctx.processControl?.getState();
                const workSessionId =
                  ctx.getActiveWorkSessionId?.() ??
                  ctx.workSessionId ??
                  live?.activeWorkSession?.id;
                const result = await app.postCompletion.createOrcGithubIssue({
                  title,
                  body,
                  ...(labels ? { labels } : {}),
                  dryRun,
                  ...(workSessionId ? { workSessionId } : {}),
                  domainSlug: live?.domain.slug ?? ctx.domainSlug,
                  ...(category ? { category } : {}),
                  ...(severity ? { severity } : {}),
                });
                return {
                  content: JSON.stringify(result, null, 2),
                  isError: !result.ok,
                };
              }
              return {
                content: `Invalid action '${rawAction}'. Expected 'status', 'search', or 'create'.`,
                isError: true,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        };
        tools.push(githubIssueTool);

        const listIssuesTool: RegisteredPluginTool = {
          pluginId: 'orc-control',
          tier: 'readonly',
          name: 'orc_list_issues',
          description:
            'Inspect recorded orc issues, recent auto-captured runtime errors, log file paths, and saved doctor self-evolution reports.',
          parameters: {
            type: 'object',
            properties: {
              limit: {
                type: 'number',
                description: 'Maximum items per section (default: 10)',
              },
              includeErrors: {
                type: 'boolean',
                description: 'Include recent auto-captured runtime errors (default: true)',
              },
              includeEvolutionHistory: {
                type: 'boolean',
                description: 'Include recent doctor self-evolution reports (default: true)',
              },
            },
          },
          execute(args) {
            try {
              const limit =
                typeof args['limit'] === 'number' && Number.isFinite(args['limit'])
                  ? Math.max(1, Math.min(50, Math.floor(args['limit'])))
                  : 10;
              const includeErrors = args['includeErrors'] !== false;
              const includeEvolutionHistory = args['includeEvolutionHistory'] !== false;
              const issues = app.issueLog.listIssues({ limit }).map((i) => ({
                id: i.id,
                timestamp: i.timestamp,
                source: i.source,
                category: i.category,
                severity: i.severity,
                title: i.title,
                contextSummary: i.contextSummary,
                markdownPath: i.markdownPath,
              }));
              const payload: Record<string, unknown> = {
                paths: app.issueLog.getLogPaths(),
                stats: app.issueLog.summarizeLogStats(),
                issues,
              };
              if (includeErrors) {
                payload['runtimeErrors'] = app.issueLog.listRuntimeErrors({ limit });
              }
              if (includeEvolutionHistory) {
                payload['evolutionReports'] = app.diagnostics.listEvolutionReports(limit);
              }
              return {
                content: JSON.stringify(payload, null, 2),
                isError: false,
              };
            } catch (err) {
              return { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          },
        };
        tools.push(listIssuesTool);

        if (ctx.mode === 'main') {
          const doctorEvolveTool: RegisteredPluginTool = {
            pluginId: 'orc-control',
            tier: 'side_effect',
            name: 'orc_doctor_evolve',
            description:
              'Run context-based orc self-evolution exploration using recorded issues, runtime errors, decision logs, work session outcomes, and static diagnostics, and write the Markdown report to disk.',
            parameters: {
              type: 'object',
              properties: {
                focus: {
                  type: 'string',
                  description: 'Optional focus topic or symptom to explore',
                },
                mode: {
                  type: 'string',
                  enum: ['auto', 'llm', 'heuristic'],
                  description: 'Exploration mode: auto (default), llm, or heuristic (offline/local)',
                },
                outPath: {
                  type: 'string',
                  description: 'Optional output Markdown file path (default: ~/.orc/logs/doctor/evolution-*.md)',
                },
              },
            },
            async execute(args) {
              try {
                const domain = app.domains.resolve(ctx.domainSlug);
                const cwd = ctx.cwd;
                const rawMode =
                  typeof args['mode'] === 'string' ? args['mode'].trim().toLowerCase() : 'auto';
                const mode =
                  rawMode === 'heuristic' || rawMode === 'llm' || rawMode === 'auto'
                    ? rawMode
                    : 'auto';
                const ws = await app.workspace.inspect(cwd).catch(() => undefined);
                const report = await app.diagnostics.exploreSelfEvolution({
                  domain,
                  cwd,
                  ...(typeof args['focus'] === 'string' && args['focus'].trim()
                    ? { focus: args['focus'].trim() }
                    : {}),
                  mode,
                  ...(typeof args['outPath'] === 'string' && args['outPath'].trim()
                    ? { outPath: args['outPath'].trim() }
                    : {}),
                  ...(ws ? { workspace: ws } : {}),
                });
                return {
                  content: JSON.stringify(
                    {
                      ok: true,
                      id: report.id,
                      mode: report.mode,
                      ...(report.fallbackReason ? { fallbackReason: report.fallbackReason } : {}),
                      reportPath: report.reportPath,
                      historyPath: report.historyPath,
                      summary: report.summary,
                      stats: report.stats,
                    },
                    null,
                    2,
                  ),
                  isError: false,
                };
              } catch (err) {
                return { content: err instanceof Error ? err.message : String(err), isError: true };
              }
            },
          };
          tools.push(doctorEvolveTool);
        }
      }

      const execCommandTool: RegisteredPluginTool = {
        pluginId: 'orc-control',
        tier: 'side_effect',
        name: 'orc_exec_command',
        description:
          'Execute an orc built-in command directly in the current running orc process (updates live TUI state immediately). Examples: "$setting main think low", "$setting output minimal", "$setting lang zh", "$setting show", "$switch sage", "$board workers", "$domain use work", "$agent opencode", "$model gpt-4o", "$think high", "$session list", "$task list", "$doctor", "$orc init --gitignore".',
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: 'Built-in command to execute in the live orc process (must start with "$")',
            },
          },
          required: ['command'],
        },
        async execute(args) {
          if (!ctx.processControl) {
            return { content: 'No live orc process controller attached.', isError: true };
          }
          const raw = typeof args['command'] === 'string' ? args['command'].trim() : '';
          if (!raw) {
            return { content: 'Missing required argument: command', isError: true };
          }
          const normalized = normalizeOrcCommand(raw);
          const spaceIdx = normalized.indexOf(' ');
          const head = (spaceIdx >= 0 ? normalized.slice(1, spaceIdx) : normalized.slice(1)).toLowerCase();
          const rest = spaceIdx >= 0 ? normalized.slice(spaceIdx + 1).trim() : '';
          if (!head || FORBIDDEN_LIVE_COMMANDS.has(head)) {
            return {
              content: `Command '${normalized}' is blocked from agent invocation to protect the live orc process.`,
              isError: true,
            };
          }
          if (head === 'orc') {
            const parsedOrc = parseOrcCommandArgs(rest);
            if (parsedOrc.kind === 'prompt' || parsedOrc.kind === 'menu') {
              return {
                content:
                  "Recursive '$orc <prompt>' is blocked inside orc_exec_command. Call orc_get_config, orc_update_config, orc_init_workspace, or a specific '$' command directly.",
                isError: true,
              };
            }
          }
          if (head === 'audit') {
            const auditTokens = rest
              .split(/\s+/u)
              .filter(Boolean)
              .map((t) => t.toLowerCase());
            const auditSub = auditTokens[0] ?? 'list';
            if (auditSub === 'show' && auditTokens.includes('--raw')) {
              return {
                content: `Command '${normalized}' is blocked from agent invocation: '--raw' cannot be used via orc_exec_command to prevent exposing unmasked secrets. Use 'orc_audit_show' instead.`,
                isError: true,
              };
            }
            if (auditSub === 'rollback' && !auditTokens.includes('--dry-run')) {
              return {
                content: `Command '${normalized}' is blocked via orc_exec_command. Use the dedicated 'orc_audit_rollback' tool so permission and safety checks are enforced.`,
                isError: true,
              };
            }
            if (ctx.mode === 'work_session' && !isReadOnlyOrcSlashCommand(normalized)) {
              return {
                content: `Command '${normalized}' is blocked inside a WorkSession: only read-only $audit commands (list, show, diff, rollback --dry-run) are allowed.`,
                isError: true,
              };
            }
          }
          const isReadOnly =
            ctx.processControl.isReadOnlyCommand?.(normalized) ??
            isReadOnlyOrcSlashCommand(normalized);
          if (ctx.mode === 'work_session' && !isReadOnly) {
            const isModelConfigMutation =
              head === 'role' ||
              head === 'agent' ||
              head === 'model' ||
              head === 'provider' ||
              head === 'preset' ||
              (head === 'main' && /^agent(?:\s|$)/iu.test(rest));
            if (isModelConfigMutation) {
              return {
                content: `Command '${normalized}' is blocked inside a WorkSession to prevent unauthorized model/provider/role switching. Configure roles/models from Main ($orc) or CLI/TUI instead.`,
                isError: true,
              };
            }
          }
          if (ctx.permissionMode === 'readonly' && !isReadOnly) {
            return {
              content: `Blocked mutating command '${normalized}' in readonly permission mode.`,
              isError: true,
            };
          }
          try {
            const res = await ctx.processControl.executeCommand(normalized);
            return {
              content: JSON.stringify(res, null, 2),
              isError: !res.ok,
            };
          } catch (err) {
            return { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      };
      tools.push(execCommandTool);

      const taggedTools = tools.map((tool) =>
        tool.exposureTier
          ? tool
          : {
              ...tool,
              exposureTier: WORK_SESSION_DEFERRED_TOOLS.has(tool.name.toLowerCase())
                ? ('deferred' as const)
                : ('core' as const),
            },
      );
      const slimSchema = app ? app.isToolSchemaSlimEnabled() : resolveToolSchemaSlimEnabled();
      if (!slimSchema) {
        return taggedTools;
      }
      return taggedTools.map((tool) => slimToolSchema(tool, ORC_CONTROL_SLIM_SCHEMAS[tool.name]));
    },
  };
}

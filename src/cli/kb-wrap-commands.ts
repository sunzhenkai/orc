import { assertValidGithubRepoSlug } from '../adapters/github/github-issue-client.js';
import { formatMutationScope } from '../app/mutation-scope.js';
import type { OrcApp } from '../app/orc-app.js';
import { formatKnowledgeSourcesList } from '../app/knowledge-service.js';
import {
  formatKnowledgeKeySource,
  parseKnowledgeProviderKindStrict,
  parseKnowledgeSearchModeStrict,
  parseKnowledgeVisibilityStrict,
  parseKnowledgeWriteModeStrict,
  type KnowledgeSearchMode,
} from '../domain/knowledge.js';
import type { KnowledgeRetrievalConfigPatch } from '../domain/types.js';
import {
  extractMutationScopeFromTokens,
  resolveInteractiveMutationScope,
  resolveRegistryScopeGuard,
} from './setting-command-helpers.js';
import {
  normalizePostCompletionActions,
  parsePostCompletionAction,
  parsePostCompletionActions,
  parsePostCompletionActionStrict,
  POST_COMPLETION_ACTION_SPECS,
  type PostCompletionActionKind,
  type PostCompletionConfig,
} from '../domain/post-completion.js';

export function tokenizeCommandArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export interface KbCommandExecutionResult {
  readonly ok: boolean;
  readonly title: string;
  readonly body: string;
  readonly stateChanged?: boolean;
  readonly data?: unknown;
}

function parseDomainSpaceEntry(raw: string): readonly [string, string] {
  const idx = raw.indexOf('=');
  if (idx <= 0 || idx === raw.length - 1) {
    throw new Error(`Invalid --domain-space '${raw}'. Expected '<domainSlug>=<spaceId>'.`);
  }
  return [raw.slice(0, idx).trim(), raw.slice(idx + 1).trim()];
}

export async function executeKbSlashCommand(
  app: OrcApp,
  options: {
    readonly domainSlug: string;
    readonly cwd: string;
    readonly rest: string;
  },
): Promise<KbCommandExecutionResult> {
  const tokens = tokenizeCommandArgs(options.rest.trim());
  const sub = (tokens[0] ?? 'list').toLowerCase();

  if (sub === 'list' || sub === 'ls') {
    const cfg = app.knowledge.getRegistryConfig();
    return {
      ok: true,
      title: `Knowledge Sources (${cfg.sources.length})`,
      body: formatKnowledgeSourcesList(cfg.sources, {
        ...(cfg.defaultSourceId ? { defaultSourceId: cfg.defaultSourceId } : {}),
        domainSlug: options.domainSlug,
        registeredKinds: app.knowledge.listRegisteredKinds(),
      }),
      data: app.knowledge.getSanitizedConfigSnapshot(options.domainSlug),
    };
  }

  if (sub === 'add') {
    const id = tokens[1]?.trim();
    if (!id || id.startsWith('--')) {
      return {
        ok: false,
        title: 'Usage: $kb add',
        body: [
          'Usage:',
          '  $kb add <id> --kind llmwiki --url <https://wiki.example.com> (--domain <slug> | --domains <a,b> | --global) [--api-key-env LLMWIKI_API_KEY | --secret-ref senv:env:<group>/<key>] [--ca-cert <pem>] [--space <id>] [--domain-space <domain>=<space>] [--visibility private|shared|public]',
          '  $kb add <id> --kind local-markdown --dir <./docs/wiki> (--domain <slug> | --domains <a,b> | --global) [--visibility private|shared|public]',
          '  $kb add <id> --kind http-kb --url <https://kb.example.com/api> (--domain <slug> | --domains <a,b> | --global) [--config-json <json>] [--ca-cert <pem>] [--api-key-env <VAR> | --secret-ref <ref>]',
          '  $kb add <id> --kind mcp-kb --server-id <mcpServerId> (--domain <slug> | --domains <a,b> | --global) [--config-json <json>]',
        ].join('\n'),
      };
    }

    let kindRaw = '';
    let name: string | undefined;
    let baseUrl: string | undefined;
    let rootDir: string | undefined;
    let apiKeyEnv: string | undefined;
    let secretRef: string | undefined;
    let apiKey: string | undefined;
    let caCertPath: string | undefined;
    let caCertEnv: string | undefined;
    let defaultSpace: string | undefined;
    const domainSpaces: Record<string, string> = {};
    const domains: string[] = [];
    let globalFlag = false;
    let visibilityRaw: string | undefined;
    let writeModeRaw: string | undefined;
    let serverId: string | undefined;
    let configJsonRaw: string | undefined;
    let readonlyFlag = false;

    for (let i = 2; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      const next = (): string => {
        const val = tokens[i + 1];
        if (val === undefined) throw new Error(`Missing value after '${tok}'.`);
        i += 1;
        return val;
      };
      switch (tok) {
        case '--kind':
        case '-k':
          kindRaw = next();
          break;
        case '--name':
          name = next();
          break;
        case '--url':
        case '--base-url':
          baseUrl = next();
          break;
        case '--dir':
        case '--root-dir':
          rootDir = next();
          break;
        case '--api-key-env':
          apiKeyEnv = next();
          break;
        case '--secret-ref':
          secretRef = next();
          break;
        case '--api-key':
          apiKey = next();
          break;
        case '--ca-cert':
          caCertPath = next();
          break;
        case '--ca-cert-env':
          caCertEnv = next();
          break;
        case '--space':
        case '--default-space':
          defaultSpace = next();
          break;
        case '--domain-space': {
          const [dom, sp] = parseDomainSpaceEntry(next());
          domainSpaces[dom] = sp;
          break;
        }
        case '-d':
        case '--domain':
        case '--domains':
          domains.push(
            ...next()
              .split(',')
              .map((d) => d.trim())
              .filter(Boolean),
          );
          break;
        case '--global':
          globalFlag = true;
          break;
        case '--visibility':
          visibilityRaw = next();
          break;
        case '--write-mode':
          writeModeRaw = next();
          break;
        case '--server-id':
          serverId = next();
          break;
        case '--config-json':
          configJsonRaw = next();
          break;
        case '--readonly':
          readonlyFlag = true;
          break;
        default:
          throw new Error(`Unknown option '${tok}' for $kb add.`);
      }
    }

    const registryScope = resolveRegistryScopeGuard({
      domains,
      global: globalFlag,
    });

    let parsedConfig: Record<string, unknown> | undefined;
    if (configJsonRaw !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(configJsonRaw);
      } catch (err) {
        throw new Error(
          `Invalid JSON for '--config-json': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error("'--config-json' must be a JSON object.");
      }
      parsedConfig = { ...(parsed as Record<string, unknown>) };
    }
    if (serverId?.trim()) {
      parsedConfig = {
        ...(parsedConfig ?? {}),
        serverId: serverId.trim(),
      };
    }

    if (!kindRaw) {
      kindRaw = serverId ? 'mcp-kb' : rootDir ? 'local-markdown' : 'llmwiki';
    }
    const kind = parseKnowledgeProviderKindStrict(kindRaw);
    const created = app.knowledge.addSource({
      id,
      kind,
      ...(name ? { name } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(rootDir ? { rootDir } : {}),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(secretRef ? { secretRef } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(caCertPath ? { caCertPath } : {}),
      ...(caCertEnv ? { caCertEnv } : {}),
      ...(defaultSpace ? { defaultSpace } : {}),
      ...(Object.keys(domainSpaces).length > 0 ? { domainSpaces } : {}),
      ...(registryScope.domains && registryScope.domains.length > 0
        ? { domains: [...registryScope.domains] }
        : {}),
      ...(visibilityRaw ? { visibility: parseKnowledgeVisibilityStrict(visibilityRaw) } : {}),
      ...(writeModeRaw ? { defaultWriteMode: parseKnowledgeWriteModeStrict(writeModeRaw) } : {}),
      ...(parsedConfig ? { config: parsedConfig } : {}),
      ...(readonlyFlag ? { readonly: true } : {}),
    });

    const target =
      created.baseUrl ??
      created.rootDir ??
      (created.config && typeof created.config['serverId'] === 'string'
        ? `mcp:${created.config['serverId']}`
        : '-');
    return {
      ok: true,
      stateChanged: true,
      title: `Added knowledge source '${created.id}' (${created.kind}) ${registryScope.scopeTag}`,
      body: `target=${target}  visibility=${created.visibility}  auth=${formatKnowledgeKeySource(created)}`,
      data: created,
    };
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const id = tokens[1]?.trim();
    if (!id) {
      return { ok: false, title: 'Usage', body: 'Usage: $kb remove <id>' };
    }
    const removed = app.knowledge.removeSource(id);
    return {
      ok: removed,
      stateChanged: removed,
      title: removed ? `Removed knowledge source '${id}'` : `Knowledge source '${id}' not found`,
      body: removed
        ? 'Configuration and any locally stored secret for this source have been deleted.'
        : 'Run `$kb list` to view configured source IDs.',
    };
  }

  if (sub === 'enable' || sub === 'disable') {
    const id = tokens[1]?.trim();
    if (!id) {
      return { ok: false, title: 'Usage', body: `Usage: $kb ${sub} <id>` };
    }
    const updated = app.knowledge.updateSource(id, { enabled: sub === 'enable' });
    return {
      ok: true,
      stateChanged: true,
      title: `Knowledge source '${updated.id}' ${updated.enabled ? 'enabled' : 'disabled'}`,
      body: `kind=${updated.kind}  visibility=${updated.visibility}`,
      data: updated,
    };
  }

  if (sub === 'default' || sub === 'use') {
    const extracted = extractMutationScopeFromTokens(tokens.slice(1));
    const id = extracted.tokens[0]?.trim();
    if (!id) {
      return { ok: false, title: 'Usage', body: 'Usage: $kb default <id> --global' };
    }
    if (extracted.scopeOpts.domain !== undefined) {
      throw new Error(
        '$kb default sets the global default knowledge source and cannot be combined with --domain. Pass --global to update the global default.',
      );
    }
    if (extracted.scopeOpts.global !== true) {
      throw new Error(
        'Refusing to change the global default knowledge source without --global (this affects all domains). Pass --global to update the global default.',
      );
    }
    const def = app.knowledge.setDefaultSource(id);
    return {
      ok: true,
      stateChanged: true,
      title: `Default knowledge source set to '${def.id}' [scope: global]`,
      body: `kind=${def.kind}  target=${def.baseUrl ?? def.rootDir ?? '-'}`,
      data: def,
    };
  }

  if (sub === 'probe' || sub === 'health' || sub === 'check') {
    const targetId = tokens[1]?.trim();
    const results = await app.knowledge.healthCheck({
      ...(targetId ? { sourceId: targetId } : {}),
      domainSlug: options.domainSlug,
      cwd: options.cwd,
    });
    if (results.length === 0) {
      return {
        ok: true,
        title: 'Knowledge Probe',
        body: '(No knowledge sources configured.)',
        data: [],
      };
    }
    const lines = results.map(
      (r) =>
        `${r.ok ? '✓' : '✗'} ${r.sourceId} (${r.kind}): ${r.detail}${r.error ? ` — ${r.error}` : ''}`,
    );
    return {
      ok: results.every((r) => r.ok),
      title: `Knowledge Probe (${results.filter((r) => r.ok).length}/${results.length} ok)`,
      body: lines.join('\n'),
      data: results,
    };
  }

  if (sub === 'spaces') {
    let targetId: string | undefined;
    let writableOnly = false;
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok === '--writable') {
        writableOnly = true;
      } else if (!targetId) {
        targetId = tok;
      }
    }
    const res = await app.knowledge.listSpaces({
      ...(targetId ? { sourceId: targetId } : {}),
      domainSlug: options.domainSlug,
      writableOnly,
      cwd: options.cwd,
    });
    const body =
      res.spaces.length === 0
        ? `(${res.source.id} has no spaces or does not use multi-space partitioning)`
        : res.spaces
            .map(
              (sp) =>
                `- ${sp.id} (${sp.name}${sp.role ? `, role=${sp.role}` : ''}, ${sp.writable ? 'rw' : 'ro'})${sp.description ? ` — ${sp.description}` : ''}`,
            )
            .join('\n');
    return {
      ok: true,
      title: `Spaces · ${res.source.id}`,
      body,
      data: res,
    };
  }

  if (sub === 'search') {
    const queryParts: string[] = [];
    let sourceId: string | undefined;
    let mode: KnowledgeSearchMode | undefined;
    let space: string | undefined;
    let limit = 8;

    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if ((tok === '--source' || tok === '-s') && tokens[i + 1]) {
        sourceId = tokens[++i];
      } else if (tok === '--mode' && tokens[i + 1]) {
        mode = parseKnowledgeSearchModeStrict(tokens[++i]!);
      } else if (tok === '--space' && tokens[i + 1]) {
        space = tokens[++i];
      } else if (tok === '--limit' && tokens[i + 1]) {
        limit = Math.max(1, Math.min(30, Number.parseInt(tokens[++i]!, 10) || 8));
      } else {
        queryParts.push(tok);
      }
    }
    const queryText = queryParts.join(' ').trim();
    if (!queryText) {
      return {
        ok: false,
        title: 'Usage',
        body: 'Usage: $kb search <query> [--source <id>] [--mode hybrid|keyword|semantic] [--space <space>] [--limit <n>]',
      };
    }

    const res = await app.knowledge.search({
      ...(sourceId ? { sourceId } : {}),
      domainSlug: options.domainSlug,
      cwd: options.cwd,
      query: {
        query: queryText,
        ...(mode ? { mode } : {}),
        ...(space ? { space } : {}),
        limit,
      },
    });
    const body =
      res.hits.length === 0
        ? '(No matching entries)'
        : res.hits
            .map((h) => {
              const loc = [h.sourceId, h.space].filter(Boolean).join(':');
              const score = typeof h.score === 'number' ? ` (${h.score.toFixed(2)})` : '';
              return `- [${loc}] ${h.title} (${h.path || h.docId})${score}${h.snippet ? `\n  ${h.snippet.slice(0, 140)}` : ''}`;
            })
            .join('\n');
    return {
      ok: true,
      title: `Knowledge Search (${res.hits.length} hit(s))`,
      body,
      data: res,
    };
  }

  if (sub === 'retrieval' || sub === 'preflight') {
    const extracted = extractMutationScopeFromTokens(tokens.slice(1));
    const activeDomain = app.domains.resolve(options.domainSlug);
    const resolvedScope = resolveInteractiveMutationScope(app, extracted.scopeOpts, activeDomain);
    const targetDomainSlug =
      resolvedScope.scope.kind === 'domain' ? resolvedScope.scope.domain.slug : undefined;
    const action = (extracted.tokens[0] ?? 'show').toLowerCase();
    const val = (extracted.tokens[1] ?? '').trim().toLowerCase();
    const formatCfg = () => {
      const cfg = app.knowledgeRetrieval.getConfig(targetDomainSlug);
      return [
        `enabled=${cfg.enabled ? 'on' : 'off'}  timeout=${cfg.timeoutMs}ms  decisionQuery=${cfg.useDecisionQuery ? 'on' : 'off'}  quickExternalKb=${cfg.includeQuickExternalKb ? 'on' : 'off'}`,
        `maxWrapupHits=${cfg.maxWrapupHits}  maxKbHits=${cfg.maxKbHits}  maxContextChars=${cfg.maxContextChars}  maxWorkerBriefChars=${cfg.maxWorkerBriefChars}`,
      ].join('\n');
    };
    const applyRetrievalPatch = (patch: KnowledgeRetrievalConfigPatch) => {
      if (resolvedScope.scope.kind === 'domain') {
        app.domains.updatePolicy(resolvedScope.scope.domain.slug, {
          knowledgeRetrieval: patch,
        });
        return app.knowledgeRetrieval.getConfig(resolvedScope.scope.domain.slug);
      }
      return app.knowledgeRetrieval.updateConfig(patch);
    };
    const scopeLabel = formatMutationScope(resolvedScope.scope);

    if (action === 'show' || action === 'status') {
      return {
        ok: true,
        title: `Knowledge Retrieval Configuration ${resolvedScope.scopeTag}`,
        body: formatCfg(),
        data: app.knowledgeRetrieval.getSanitizedConfigSnapshot(targetDomainSlug),
      };
    }
    if (action === 'on' || action === 'enable' || action === 'off' || action === 'disable') {
      const enabled = action === 'on' || action === 'enable';
      const updated = applyRetrievalPatch({ enabled });
      return {
        ok: true,
        stateChanged: true,
        title: `Knowledge retrieval → ${updated.enabled ? 'on' : 'off'} ${resolvedScope.scopeTag}`,
        body: formatCfg(),
        data: { ...updated, scope: scopeLabel },
      };
    }
    if (action === 'timeout') {
      const ms = Number.parseInt(val, 10);
      if (!/^\d+$/u.test(val) || !Number.isFinite(ms) || ms <= 0) {
        return {
          ok: false,
          title: 'Usage',
          body: 'Usage: $kb retrieval timeout <ms> [--global | --domain <slug>] (clamped 500..15000)',
        };
      }
      const updated = applyRetrievalPatch({ timeoutMs: ms });
      return {
        ok: true,
        stateChanged: true,
        title: `Knowledge retrieval timeout → ${updated.timeoutMs}ms ${resolvedScope.scopeTag}`,
        body: formatCfg(),
        data: { ...updated, scope: scopeLabel },
      };
    }
    if (action === 'decision' || action === 'decision-query' || action === 'decision_query') {
      if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
        return {
          ok: false,
          title: 'Usage',
          body: 'Usage: $kb retrieval decision <on|off> [--global | --domain <slug>]',
        };
      }
      const updated = applyRetrievalPatch({
        useDecisionQuery: val === 'on' || val === 'true',
      });
      return {
        ok: true,
        stateChanged: true,
        title: `Knowledge retrieval decision query → ${updated.useDecisionQuery ? 'on' : 'off'} ${resolvedScope.scopeTag}`,
        body: formatCfg(),
        data: { ...updated, scope: scopeLabel },
      };
    }
    if (action === 'quick-kb' || action === 'quick_kb' || action === 'quick-external-kb') {
      if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
        return {
          ok: false,
          title: 'Usage',
          body: 'Usage: $kb retrieval quick-kb <on|off> [--global | --domain <slug>]',
        };
      }
      const updated = applyRetrievalPatch({
        includeQuickExternalKb: val === 'on' || val === 'true',
      });
      return {
        ok: true,
        stateChanged: true,
        title: `Knowledge retrieval $quick external KB → ${updated.includeQuickExternalKb ? 'on' : 'off'} ${resolvedScope.scopeTag}`,
        body: formatCfg(),
        data: { ...updated, scope: scopeLabel },
      };
    }
    if (
      action === 'max-wrapups' ||
      action === 'max-kb' ||
      action === 'max-context' ||
      action === 'max-worker'
    ) {
      const n = Number.parseInt(val, 10);
      if (!/^\d+$/u.test(val) || !Number.isFinite(n)) {
        return {
          ok: false,
          title: 'Usage',
          body: `Usage: $kb retrieval ${action} <number> [--global | --domain <slug>]`,
        };
      }
      const patch =
        action === 'max-wrapups'
          ? { maxWrapupHits: n }
          : action === 'max-kb'
            ? { maxKbHits: n }
            : action === 'max-context'
              ? { maxContextChars: n }
              : { maxWorkerBriefChars: n };
      const updated = applyRetrievalPatch(patch);
      return {
        ok: true,
        stateChanged: true,
        title: `Updated knowledge retrieval ${action} ${resolvedScope.scopeTag}`,
        body: formatCfg(),
        data: { ...updated, scope: scopeLabel },
      };
    }
    return {
      ok: false,
      title: 'Usage: $kb retrieval',
      body: 'Usage: $kb retrieval [show | on | off | timeout <ms> | decision <on|off> | quick-kb <on|off> | max-wrapups <n> | max-kb <n> | max-context <n> | max-worker <n>] [--global | --domain <slug>]',
    };
  }

  return {
    ok: false,
    title: 'Unknown $kb subcommand',
    body: 'Usage: $kb [list | add <id> ... | remove <id> | enable <id> | disable <id> | default <id> | probe|check [id] | spaces [id] [--writable] | search <query> | retrieval [show|on|off|timeout <ms>|decision <on|off>|quick-kb <on|off>]]',
  };
}

export type ParsedPostCompletionCommand =
  | { readonly kind: 'help' }
  | { readonly kind: 'config_show' }
  | { readonly kind: 'toggle_quick_actions'; readonly enabled: boolean }
  | { readonly kind: 'set_issue_repo'; readonly issueRepo: string | null }
  | {
      readonly kind: 'set_hook';
      readonly action: PostCompletionActionKind;
      readonly skillName?: string | null;
      readonly extraInstructions?: string | null;
    }
  | {
      readonly kind: 'dispatch';
      readonly action: PostCompletionActionKind;
      readonly actions?: readonly PostCompletionActionKind[];
      readonly sessionQuery?: string;
      readonly userNote?: string;
    };

export function resolveParsedPostCompletionActions(
  parsed: Extract<ParsedPostCompletionCommand, { readonly kind: 'dispatch' }>,
): readonly PostCompletionActionKind[] {
  return normalizePostCompletionActions(parsed.actions ?? parsed.action);
}

export function parsePostCompletionCommand(rawRest: string): ParsedPostCompletionCommand {
  const trimmed = rawRest.trim();
  const tokens = tokenizeCommandArgs(trimmed);
  const head = (tokens[0] ?? '').toLowerCase();
  if (tokens.length === 1 && (head === 'help' || head === '--help' || head === '-h')) {
    return { kind: 'help' };
  }
  if (head === 'config' || head === 'status') {
    return { kind: 'config_show' };
  }
  if (head === 'quick') {
    const flag = (tokens[1] ?? '').toLowerCase();
    if (flag === 'on' || flag === 'true' || flag === '1') {
      return { kind: 'toggle_quick_actions', enabled: true };
    }
    if (flag === 'off' || flag === 'false' || flag === '0') {
      return { kind: 'toggle_quick_actions', enabled: false };
    }
    throw new Error('Usage: $wrap quick <on|off>');
  }
  if (head === 'repo') {
    const rawRepo = tokens[1]?.trim();
    if (!rawRepo || rawRepo.toLowerCase() === 'show' || rawRepo.toLowerCase() === 'status') {
      return { kind: 'config_show' };
    }
    if (/^(?:none|off|disable|disabled|clear|-)$/iu.test(rawRepo)) {
      return { kind: 'set_issue_repo', issueRepo: null };
    }
    return { kind: 'set_issue_repo', issueRepo: assertValidGithubRepoSlug(rawRepo) };
  }
  if (head === 'hook') {
    const actionRaw = tokens[1];
    if (!actionRaw) {
      throw new Error(
        'Usage: $wrap hook <unified|wrap|memory|better|skill|orc> [--skill <localSkillName|none>] [--extra <instructions|none>]',
      );
    }
    const action = parsePostCompletionActionStrict(actionRaw);
    let skillName: string | null | undefined;
    let extraInstructions: string | null | undefined;
    for (let i = 2; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok === '--skill' && tokens[i + 1] !== undefined) {
        const val = tokens[++i]!.trim();
        skillName = val === 'none' || val === 'clear' || val === '-' ? null : val;
      } else if (tok === '--extra' && tokens[i + 1] !== undefined) {
        const val = tokens[++i]!.trim();
        extraInstructions = val === 'none' || val === 'clear' || val === '-' ? null : val;
      } else {
        throw new Error(`Unknown option '${tok}' for $wrap hook.`);
      }
    }
    if (skillName === undefined && extraInstructions === undefined) {
      throw new Error(
        'Provide --skill <name|none> and/or --extra <instructions|none>.',
      );
    }
    return {
      kind: 'set_hook',
      action,
      ...(skillName !== undefined ? { skillName } : {}),
      ...(extraInstructions !== undefined ? { extraInstructions } : {}),
    };
  }

  // `$wrap [check|memory|better|mb|memory+better|...] [sessionQuery] [:: <note>]`
  const comboChainMatch =
    /^([^\s,+、，&]+(?:\s*[,+、，&]\s*[^\s,+、，&]+)+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
  if (comboChainMatch?.[1]) {
    const parsedChain = parsePostCompletionActions(comboChainMatch[1]);
    if (parsedChain && parsedChain.length >= 1) {
      return parseSessionAndNote(parsedChain, (comboChainMatch[2] ?? '').trim());
    }
  }

  let actions: readonly PostCompletionActionKind[] = ['unified'];
  let remaining = trimmed;
  if (
    head === 'mb' ||
    head === 'bm' ||
    head === 'sb' ||
    head === 'bs' ||
    head === 'all' ||
    head === 'wmb' ||
    head === 'wsb' ||
    head === 'wm' ||
    head === 'ws' ||
    head === 'wb' ||
    head === 'so' ||
    head === 'skill-orc' ||
    head === 'skill_orc' ||
    head === 'memory-better' ||
    head === 'memory_better'
  ) {
    const parsedCombo = parsePostCompletionActions(head);
    if (parsedCombo) {
      actions = parsedCombo;
      remaining = trimmed.slice(tokens[0]!.length).trim();
    }
  } else {
    const maybeSubAction = parsePostCompletionAction(head);
    if (
      maybeSubAction &&
      (head === 'unified' ||
        head === 'check' ||
        head === 'wrap' ||
        head === 'memory' ||
        head === 'mem' ||
        head === 'better' ||
        head === 'retro' ||
        head === 'skill' ||
        head === 'skills' ||
        head === 'orc' ||
        head === 'issue')
    ) {
      actions = [maybeSubAction];
      remaining = trimmed.slice(tokens[0]!.length).trim();
    }
  }
  return parseSessionAndNote(actions, remaining);
}

function parseSessionAndNote(
  actions: readonly PostCompletionActionKind[],
  raw: string,
): ParsedPostCompletionCommand {
  const normalized = normalizePostCompletionActions(actions);
  const base =
    normalized.length > 1
      ? ({ kind: 'dispatch', action: normalized[0]!, actions: normalized } as const)
      : ({ kind: 'dispatch', action: normalized[0]! } as const);
  if (!raw) {
    return base;
  }
  const sepIdx = raw.indexOf('::');
  if (sepIdx >= 0) {
    const head = raw.slice(0, sepIdx).trim();
    const note = raw.slice(sepIdx + 2).trim();
    return {
      ...base,
      ...(head ? { sessionQuery: head } : {}),
      ...(note ? { userNote: note } : {}),
    };
  }
  const spaceIdx = raw.search(/\s/u);
  if (spaceIdx === -1) {
    return { ...base, sessionQuery: raw };
  }
  const first = raw.slice(0, spaceIdx).trim();
  const rest = raw.slice(spaceIdx).trim();
  if (/^[SP]-\d+$/iu.test(first)) {
    return {
      ...base,
      sessionQuery: first,
      ...(rest ? { userNote: rest } : {}),
    };
  }
  return { ...base, sessionQuery: raw };
}

export function formatPostCompletionConfigSummary(config: PostCompletionConfig): string {
  const lines: string[] = [
    `Done Quick Actions (Inbox / $do): ${config.showDoneQuickActions ? 'on' : 'off'}`,
    `orc GitHub Issue Repo: ${config.issueRepo ?? 'off (local issue log only)'}`,
    'Available Workflows:',
    ...(['unified', 'wrap', 'memory', 'skill', 'orc', 'better'] as const).map((k) => {
      const spec = POST_COMPLETION_ACTION_SPECS[k];
      const hook = config.hooks[k];
      const hookDesc = hook
        ? ` [local hook: ${[hook.skillName ? `skill=/${hook.skillName}` : '', hook.extraInstructions ? 'extra=set' : ''].filter(Boolean).join(', ')}]`
        : '';
      return `  - $${spec.command} (${spec.keyHint}:${spec.labelZh}) — ${spec.descriptionZh}${hookDesc}`;
    }),
    '  - $wrap mb / $wrap all — 兼容历史多轨组合（memory+better / check+memory+better）',
    '',
    'Configure: $wrap quick on|off  |  $wrap repo <owner/repo|none>  |  $wrap hook <unified|wrap|memory|better|skill|orc> --skill <name|none> --extra <text|none>',
  ];
  return lines.join('\n');
}

export function formatDonePostCompletionHint(sessionCode: string): string {
  return `可选收尾：$wrap ${sessionCode}（统一收尾：知识总结 + Skill 优化 + orc 优化） | 子项：$wrap check / memory / skill / orc / better ${sessionCode}`;
}

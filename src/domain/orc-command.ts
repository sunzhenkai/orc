import type {
  WorkspaceInitInspection,
  WorkspaceInitResult,
} from '../adapters/workspace/workspace-inspector.js';
import { resolveSettingCommand } from './setting-command.js';

export const ORC_CONFIG_SECTIONS = [
  'all',
  'preferences',
  'agents',
  'providers',
  'presets',
  'roles',
  'decision',
  'domains',
  'prompts',
  'review',
  'knowledge',
  'wrap',
  'workspace',
] as const;

export type OrcConfigSection = (typeof ORC_CONFIG_SECTIONS)[number];

export function isOrcConfigSection(value: string): value is OrcConfigSection {
  return (ORC_CONFIG_SECTIONS as readonly string[]).includes(value);
}

export type ParsedOrcCommand =
  | { readonly kind: 'menu' }
  | { readonly kind: 'help' }
  | {
      readonly kind: 'init';
      /** Explicit user override: true = add, false = skip, undefined = prompt if git repo has missing entries (default add). */
      readonly addToGitignore?: boolean;
      readonly dryRun?: boolean;
    }
  | {
      readonly kind: 'config';
      readonly section: OrcConfigSection;
    }
  | {
      readonly kind: 'prompt';
      readonly prompt: string;
    };

export function isHelpFlagToken(token: string | undefined): boolean {
  if (!token) return false;
  const lower = token.trim().toLowerCase();
  return lower === 'help' || lower === '--help' || lower === '-h';
}

/**
 * Parses `$orc <rest>` arguments.
 * - Empty -> interactive menu / usage
 * - `init [--gitignore | --no-gitignore | --yes | -y | --dry-run]` -> direct workspace init
 * - `config [section]` / `status` -> fast local config snapshot (no LLM call)
 * - Anything else (including natural-language sentences starting with `init` or `config`) -> `$orc {prompt}`
 */
export function parseOrcCommandArgs(rawRest: string): ParsedOrcCommand {
  const trimmed = rawRest.trim();
  if (!trimmed) {
    return { kind: 'menu' };
  }

  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  const head = (tokens[0] ?? '').toLowerCase();

  if (head === 'init') {
    let addToGitignore: boolean | undefined;
    let dryRun = false;
    let allKnownFlags = true;
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!.toLowerCase();
      if (tok === '--gitignore' || tok === '--yes' || tok === '-y') {
        addToGitignore = true;
      } else if (tok === '--no-gitignore') {
        addToGitignore = false;
      } else if (tok === '--dry-run') {
        dryRun = true;
      } else {
        allKnownFlags = false;
        break;
      }
    }
    if (allKnownFlags) {
      return {
        kind: 'init',
        ...(addToGitignore !== undefined ? { addToGitignore } : {}),
        ...(dryRun ? { dryRun: true } : {}),
      };
    }
  }

  if (tokens.length === 1 && isHelpFlagToken(head)) {
    return { kind: 'help' };
  }

  if (head === 'status' && tokens.length === 1) {
    return { kind: 'config', section: 'all' };
  }

  if (head === 'config') {
    if (tokens.length === 1) {
      return { kind: 'config', section: 'all' };
    }
    const maybeSection = (tokens[1] ?? '').toLowerCase();
    if (tokens.length === 2 && isOrcConfigSection(maybeSection)) {
      return { kind: 'config', section: maybeSection };
    }
  }

  return { kind: 'prompt', prompt: trimmed };
}

export function formatWorkspaceInitReport(result: WorkspaceInitResult): string {
  const lines: string[] = [];
  const prefix = result.dryRun ? '[Dry Run] ' : '';
  lines.push(`${prefix}Workspace: ${result.cwd}`);

  for (const dir of result.directories) {
    const statusLabel =
      dir.status === 'created'
        ? 'created'
        : dir.status === 'would_create'
          ? 'would create'
          : 'exists';
    lines.push(`  • ${dir.name}/ (${statusLabel}) — ${dir.purpose}`);
  }

  if (!result.isGitRepo) {
    lines.push('  • Git: not inside a git repository (.gitignore skipped)');
  } else if (result.gitignoreStatus === 'updated') {
    lines.push(
      `  • .gitignore: added ${result.addedGitignoreEntries.join(', ')} -> ${result.gitignorePath}`,
    );
  } else if (result.gitignoreStatus === 'already_ignored') {
    lines.push(`  • .gitignore: already ignores .tmp/ and .worktrees/ (${result.gitignorePath})`);
  } else if (result.gitignoreStatus === 'skipped') {
    lines.push(
      `  • .gitignore: skipped by choice (missing: ${result.missingGitignoreEntries.join(', ')})`,
    );
  } else if (result.gitignoreStatus === 'would_update') {
    lines.push(
      `  • .gitignore: would add ${result.missingGitignoreEntries.join(', ')} -> ${result.gitignorePath}`,
    );
  }

  return lines.join('\n');
}

export function formatWorkspaceInitGitignorePrompt(
  inspection: WorkspaceInitInspection,
): string {
  const entries = inspection.missingGitignoreEntries.join(', ');
  return `Detected Git repository (${inspection.gitRoot ?? inspection.cwd}). Add ${entries} to .gitignore? (default: yes)`;
}

export function buildOrcAssistantDirective(options: {
  readonly cwd: string;
  readonly domainSlug: string;
}): string {
  return [
    '## `$orc` Main Session Direct Mode',
    `You were invoked explicitly via \`$orc\` to converse directly in the **Main** session (cwd \`${options.cwd}\`, domain \`${options.domainSlug}\`) without automatic offloading.`,
    'Guidelines for this turn:',
    '- Answer general questions, discuss architecture/ideas, summarize or coordinate background WorkSessions, or inspect workspace/knowledge directly in Main.',
    '- When the user asks to inspect or manage **orc itself** (workspace initialization, configuration, preferences, agents/models/providers/presets/roles/domains, or live runtime commands), use orc\'s built-in internal MCP / plugin tools directly:',
    '  1. `orc_get_state` — inspect live view, domain, main/work session, active tasks, agent/model, permission/effort/output mode.',
    '  2. `orc_get_config` — read sanitized orc configuration (`preferences`, `agents`, `providers`, `presets`, `roles`, `domains`, `review`, `workspace`, or `all`).',
    '  3. `orc_update_config` — update orc configuration cleanly (preferences, defaultHarness, activeProviderId, providerEnabled, acpDefaultAgentId, acpReadonlyOnly, acpTimeouts, reviewPreferences, domain, preset, role).',
    '  4. `orc_init_workspace` — initialize a workspace by creating `.tmp/` (temporary files) and `.worktrees/` (git worktrees); inside a git repo, `addToGitignore` defaults to `true` (pass `dryRun: true` first only if the user explicitly asked to preview or be prompted before touching `.gitignore`).',
    '  5. `orc_exec_command` — execute any orc `$` built-in command in the live process (e.g. `$setting`, `$main`, `$domain`, `$agent`, `$model`, `$preset`, `$role`, `$provider`, `$think`, `$permission`, `$output`, `$doctor`).',
    '- Never expose plaintext API keys or secrets.',
    '- Keep your reply concise and report concrete results when tools are called.',
  ].join('\n');
}

export function extractRawOrcPrompt(input: string): string {
  const marker = '[User $orc Request]\n';
  const idx = input.indexOf(marker);
  if (idx >= 0) {
    return input.slice(idx + marker.length).trim();
  }
  return input.trim();
}

export function wrapOrcPromptForTurn(
  prompt: string,
  options: { readonly cwd: string; readonly domainSlug: string },
): string {
  return `${buildOrcAssistantDirective(options)}\n\n[User $orc Request]\n${prompt.trim()}`;
}

const READONLY_ORC_COMMAND_PREFIXES: readonly string[] = [
  '$help',
  '$orc config',
  '$orc status',
  '$context list',
  '$domain list',
  '$session list',
  '$session show',
  '$session archives',
  '$session archived',
  '$sessions',
  '$show',
  '$task list',
  '$tasks',
  '$inbox',
  '$digest',
  '$logs',
  '$agent list',
  '$agents',
  '$preset list',
  '$preset ls',
  '$role list',
  '$role show',
  '$role council list',
  '$role council show',
  '$roles',
  '$provider list',
  '$usage',
  '$review inspect',
  '$review probe',
  '$kb list',
  '$kb probe',
  '$kb spaces',
  '$kb search',
  '$wrap config',
  '$wrap status',
  '$board',
];

const AUTO_ROUTED_SLASH_EXIT_RE = /^\/exit(?:\s+(--force|-f))?$/iu;

/**
 * Automatically routes bare `/exit` (and `/exit --force` / `/exit -f`, case-insensitive)
 * to orc's built-in `$exit` command, while leaving `/exit <prose>`, `/exit-*`, `/exit/*`,
 * inline `/exit`, `/quit`, and all other `/` tokens untouched.
 */
export function normalizeAutoRoutedSlashCommand(raw: string): string {
  const trimmed = raw.trim();
  const match = AUTO_ROUTED_SLASH_EXIT_RE.exec(trimmed);
  if (!match) {
    return trimmed;
  }
  const flag = match[1]?.toLowerCase();
  return flag ? `$exit ${flag}` : '$exit';
}

export function normalizeOrcCommand(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('$')) return trimmed;
  if (trimmed.startsWith('/')) return `$${trimmed.slice(1)}`;
  return `$${trimmed}`;
}

const HELP_CAPABLE_ORC_COMMANDS: ReadonlySet<string> = new Set([
  'orc',
  'role',
  'roles',
  'preset',
  'presets',
  'agent',
  'model',
  'provider',
  'engine',
  'domain',
  'session',
  'task',
  'main',
  'decision',
  'setting',
  'settings',
  'review',
  'kb',
  'mcp',
  'hook',
  'skill',
  'wrap',
  'doctor',
  'issue',
  'bug',
  'worktree',
  'prompt',
  'context',
  'think',
  'permission',
  'perm',
  'output',
  'lang',
  'delivery',
  'board',
  'sidebar',
  'usage',
]);

export function isReadOnlyOrcSlashCommand(raw: string): boolean {
  const normalized = normalizeOrcCommand(raw).replace(/\s+/gu, ' ').toLowerCase();
  if (!normalized.startsWith('$')) return false;
  const tokens = normalized.slice(1).split(' ').filter(Boolean);
  const cmdHead = tokens[0] ?? '';
  if (tokens.length === 2 && HELP_CAPABLE_ORC_COMMANDS.has(cmdHead) && isHelpFlagToken(tokens[1])) {
    return true;
  }
  if (
    (cmdHead === 'role' || cmdHead === 'roles') &&
    tokens.length === 3 &&
    (tokens[1] === 'fallback' || tokens[1] === 'fallbacks' || tokens[1] === 'council') &&
    isHelpFlagToken(tokens[2])
  ) {
    return true;
  }
  if (
    normalized === '$setting' ||
    normalized === '$settings' ||
    normalized.startsWith('$setting ') ||
    normalized.startsWith('$settings ')
  ) {
    const spaceIdx = normalized.indexOf(' ');
    const rest = spaceIdx >= 0 ? normalized.slice(spaceIdx + 1) : '';
    const resolved = resolveSettingCommand(rest);
    if (
      resolved.kind === 'hub' ||
      resolved.kind === 'help' ||
      resolved.kind === 'about' ||
      resolved.kind === 'snapshot'
    ) {
      return true;
    }
    if (resolved.kind === 'delegate') {
      const delegated = resolved.targetRest
        ? `$${resolved.targetCommand} ${resolved.targetRest}`
        : `$${resolved.targetCommand}`;
      return isReadOnlyOrcSlashCommand(delegated);
    }
    return false;
  }
  if (normalized === '$context') return true;
  if (
    normalized === '$review prefs' ||
    normalized === '$review prefs show' ||
    normalized === '$review pref' ||
    normalized === '$review pref show'
  ) {
    return true;
  }
  if (normalized.startsWith('$review prefs ') || normalized.startsWith('$review pref ')) {
    return false;
  }
  if (normalized === '$lang' || normalized === '$lang show') return true;
  if (normalized.startsWith('$lang ')) return false;
  if (
    normalized === '$delivery' ||
    normalized === '$delivery show' ||
    normalized === '$delivery status'
  ) {
    return true;
  }
  if (normalized.startsWith('$delivery ')) return false;
  if (
    normalized === '$wrap repo' ||
    normalized === '$wrap repo show' ||
    normalized === '$wrap repo status'
  ) {
    return true;
  }
  if (normalized.startsWith('$wrap repo ')) return false;
  if (
    normalized === '$kb retrieval' ||
    normalized === '$kb retrieval show' ||
    normalized === '$kb retrieval status'
  ) {
    return true;
  }
  if (normalized.startsWith('$kb retrieval ')) return false;
  if (
    normalized === '$mcp' ||
    normalized === '$mcp list' ||
    normalized === '$mcp ls' ||
    normalized === '$mcp probe' ||
    normalized.startsWith('$mcp probe ') ||
    normalized === '$mcp check' ||
    normalized.startsWith('$mcp check ') ||
    normalized === '$mcp tools' ||
    normalized.startsWith('$mcp tools ') ||
    normalized === '$mcp profile' ||
    normalized === '$mcp profile list' ||
    normalized === '$mcp profile ls'
  ) {
    return true;
  }
  if (normalized.startsWith('$mcp ')) return false;
  if (normalized === '$hook' || normalized === '$hook list' || normalized === '$hook ls') {
    return true;
  }
  if (normalized.startsWith('$hook ')) return false;
  if (
    normalized === '$skill' ||
    normalized === '$skill list' ||
    normalized === '$skill ls' ||
    normalized === '$skill policy' ||
    normalized === '$skill policy list' ||
    normalized === '$skill policy ls'
  ) {
    return true;
  }
  if (normalized.startsWith('$skill ')) return false;
  if (normalized === '$main' || normalized === '$main show' || normalized === '$main status') {
    return true;
  }
  if (normalized.startsWith('$main ')) return false;
  if (
    normalized === '$decision' ||
    normalized === '$decision show' ||
    normalized === '$decision status' ||
    normalized === '$decision stats' ||
    normalized.startsWith('$decision stats ') ||
    normalized === '$decision history' ||
    normalized.startsWith('$decision history ') ||
    normalized === '$decision logs' ||
    normalized.startsWith('$decision logs ') ||
    normalized.startsWith('$decision test ')
  ) {
    return true;
  }
  if (normalized.startsWith('$decision ')) return false;
  if (
    normalized === '$doctor' ||
    normalized === '$doctor history' ||
    normalized.startsWith('$doctor history ') ||
    normalized === '$doctor list' ||
    normalized.startsWith('$doctor list ') ||
    normalized === '$doctor show' ||
    normalized.startsWith('$doctor show ')
  ) {
    return true;
  }
  if (normalized.startsWith('$doctor ')) return false;
  if (
    normalized === '$issue' ||
    normalized === '$bug' ||
    normalized === '$issue list' ||
    normalized.startsWith('$issue list ') ||
    normalized === '$issue show' ||
    normalized.startsWith('$issue show ') ||
    normalized === '$issue errors' ||
    normalized.startsWith('$issue errors ') ||
    normalized === '$issue path' ||
    normalized === '$issue paths' ||
    normalized === '$bug list' ||
    normalized.startsWith('$bug list ') ||
    normalized === '$bug show' ||
    normalized.startsWith('$bug show ') ||
    normalized === '$bug errors' ||
    normalized.startsWith('$bug errors ') ||
    normalized === '$bug path' ||
    normalized === '$bug paths'
  ) {
    return true;
  }
  if (normalized.startsWith('$issue ') || normalized.startsWith('$bug ')) return false;
  if (
    normalized === '$worktree' ||
    normalized === '$worktree status' ||
    normalized.startsWith('$worktree status ') ||
    normalized === '$worktree list'
  ) {
    return true;
  }
  if (normalized === '$audit' || normalized.startsWith('$audit ')) {
    const sub = tokens[1] ?? 'list';
    if (sub === 'show') {
      return !tokens.includes('--raw');
    }
    if (sub === 'list' || sub === 'ls' || sub === 'diff' || sub === 'help') {
      return true;
    }
    if (sub === 'rollback' && tokens.includes('--dry-run')) {
      return true;
    }
    return false;
  }
  if (normalized.startsWith('$worktree ')) return false;
  return READONLY_ORC_COMMAND_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix} `),
  );
}

export const MAIN_ALLOWED_CONTROL_PLUGINS: ReadonlySet<string> = new Set([
  'orc_update_config',
  'orc_audit_list',
  'orc_audit_show',
  'orc_audit_rollback',
  'orc_prompt',
  'orc_init_workspace',
  'orc_exec_command',
  'orc_record_issue',
  'orc_doctor_evolve',
]);

export function isReadOnlyOrcPluginInvocation(
  toolName: string,
  args?: Record<string, unknown>,
): boolean {
  const lower = toolName.toLowerCase();
  if (lower.endsWith('orc_audit_list') || lower.endsWith('orc_audit_show')) {
    return true;
  }
  if (lower.endsWith('orc_audit_rollback')) {
    return args?.['dryRun'] === true;
  }
  if (lower.endsWith('orc_exec_command')) {
    return typeof args?.['command'] === 'string' && isReadOnlyOrcSlashCommand(args['command']);
  }
  if (lower.endsWith('orc_init_workspace')) {
    return args?.['dryRun'] === true;
  }
  if (lower.endsWith('orc_prompt')) {
    const action = typeof args?.['action'] === 'string' ? args['action'].trim().toLowerCase() : '';
    return action === 'prompt_list' || action === 'prompt_get' || action === 'list' || action === 'get';
  }
  if (lower.endsWith('orc_github_issue')) {
    const action = typeof args?.['action'] === 'string' ? args['action'].trim().toLowerCase() : '';
    if (action === 'status' || action === 'search') return true;
    if (action === 'create' && args?.['dryRun'] === true) return true;
    return false;
  }
  return false;
}

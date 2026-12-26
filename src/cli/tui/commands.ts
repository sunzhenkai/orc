import fs from 'node:fs';
import path from 'node:path';
import {
  CombinedAutocompleteProvider,
  visibleWidth,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
} from '@mariozechner/pi-tui';
import type { HarnessSlashCommand } from 'harnix';
import {
  SKILL_INVOKE_PREFIX,
  type DiscoveredSkill,
  type PromptTemplate,
} from '../../adapters/workspace/workspace-inspector.js';
import {
  BUILT_IN_ROLE_SPECS,
  ROLE_IDS,
  SPECIALIST_ROLE_IDS,
  type RoleId,
} from '../../domain/roles.js';
import { searchTaskCandidates, type TaskSearchCandidate } from '../../domain/task-search.js';
import {
  parseExecutionModeStrict,
  parsePlanModeStrict,
  parseTaskPhaseGateStrict,
  parseTaskPresetStrict,
  parseTaskTierStrict,
  parseTaskWorkflowStrict,
  parseVerificationModeStrict,
  TASK_LAUNCH_PRESETS,
  TASK_STATUSES,
  type TaskExecutionPolicyPatch,
  type TaskQuickAction,
} from '../../domain/types.js';
import type { AgentMode } from '../../plugins/types.js';
import { getLocalizedTaskPresetDescription, isTaskLaunchPresetCommand } from '../../domain/task-presets.js';
import { hasMessageKey, t } from '../../i18n/index.js';

export function localizeCommandGroup(group: OrcCommandMeta['group']): string {
  const key = `cmd.group.${group}`;
  return hasMessageKey(key) ? t(key) : group;
}

export function localizeOrcCommandDescription(cmd: OrcCommandMeta): string {
  if (isTaskLaunchPresetCommand(cmd.name)) {
    return getLocalizedTaskPresetDescription(cmd.name);
  }
  const key = `cmd.desc.${cmd.name}`;
  return hasMessageKey(key) ? t(key) : cmd.description;
}

export function localizeTaskShorthandDescription(cmd: TaskContextShorthandMeta): string {
  const key = `cmd.short.${cmd.name}`;
  return hasMessageKey(key) ? t(key) : cmd.description;
}

export const COMMAND_INVOKE_PREFIX = '$';

export interface OrcCommandMeta {
  readonly name: string;
  readonly group: 'Mode' | 'Workspace' | 'Task' | 'Agent' | 'System';
  readonly argumentHint?: string;
  readonly description: string;
  /** When set, command only appears in `$` autocomplete in these modes (still callable directly). */
  readonly contextualModes?: readonly AgentMode[];
}

export interface OrcAutocompleteItem extends AutocompleteItem {
  readonly kind?: 'command' | 'prompt' | 'acp' | 'skill' | 'role';
  readonly skillName?: string;
  readonly roleId?: RoleId;
  /** When true, pressing Enter on this completion applies and immediately submits the line. */
  readonly autoSubmitOnConfirm?: boolean;
}

export function shouldAutoSubmitAutocompleteItem(
  item: AutocompleteItem | null | undefined,
): boolean {
  return Boolean(item && 'autoSubmitOnConfirm' in item && (item as OrcAutocompleteItem).autoSubmitOnConfirm === true);
}

export function isCommandAutocompleteItem(
  item: AutocompleteItem | null | undefined,
): item is OrcAutocompleteItem & { readonly kind: 'command' | 'prompt' | 'acp' } {
  if (!item || !('kind' in item)) return false;
  const kind = (item as OrcAutocompleteItem).kind;
  return kind === 'command' || kind === 'prompt' || kind === 'acp';
}

export function isSkillAutocompleteItem(
  item: AutocompleteItem | null | undefined,
): item is OrcAutocompleteItem & { readonly kind: 'skill'; readonly skillName: string } {
  return Boolean(
    item &&
      'kind' in item &&
      (item as OrcAutocompleteItem).kind === 'skill' &&
      typeof (item as OrcAutocompleteItem).skillName === 'string',
  );
}

export function isRoleAutocompleteItem(
  item: AutocompleteItem | null | undefined,
): item is OrcAutocompleteItem & { readonly kind: 'role'; readonly roleId: RoleId } {
  return Boolean(
    item &&
      'kind' in item &&
      (item as OrcAutocompleteItem).kind === 'role' &&
      typeof (item as OrcAutocompleteItem).roleId === 'string',
  );
}

export interface AtRoleTriggerContext {
  readonly prefix: string; // includes leading '@', e.g. '@co'
  readonly query: string; // text after '@', e.g. 'co'
}

export function extractAtRoleTriggerContext(textBeforeCursor: string): AtRoleTriggerContext | null {
  const match = /(?:^|[\s(（])(@[A-Za-z0-9_-]*)$/u.exec(textBeforeCursor);
  if (!match?.[1]) return null;
  const prefix = match[1];
  return {
    prefix,
    query: prefix.slice(1),
  };
}

const FILE_PATH_DELIMITERS = new Set([' ', '\t', '"', "'", '=']);
const URL_SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u;

/**
 * Extracts an explicit `@file` completion prefix matching pi-tui's `CombinedAutocompleteProvider`:
 * either an unclosed `@"..."` quoted path or an `@...` token starting at a delimiter boundary.
 */
export function extractAtFileTriggerContext(textBeforeCursor: string): string | null {
  let inQuotes = false;
  let quoteStart = -1;
  for (let i = 0; i < textBeforeCursor.length; i += 1) {
    if (textBeforeCursor[i] === '"') {
      inQuotes = !inQuotes;
      if (inQuotes) {
        quoteStart = i;
      }
    }
  }
  if (inQuotes && quoteStart > 0 && textBeforeCursor[quoteStart - 1] === '@') {
    const beforeAt = quoteStart - 2;
    if (beforeAt < 0 || FILE_PATH_DELIMITERS.has(textBeforeCursor[beforeAt] ?? '')) {
      return textBeforeCursor.slice(quoteStart - 1);
    }
  }

  let lastDelimiter = -1;
  for (let i = textBeforeCursor.length - 1; i >= 0; i -= 1) {
    if (FILE_PATH_DELIMITERS.has(textBeforeCursor[i] ?? '')) {
      lastDelimiter = i;
      break;
    }
  }
  const tokenStart = lastDelimiter === -1 ? 0 : lastDelimiter + 1;
  if (textBeforeCursor[tokenStart] === '@') {
    return textBeforeCursor.slice(tokenStart);
  }
  return null;
}

function isExplicitPathPrefix(rawToken: string): boolean {
  if (!rawToken) return false;
  if (
    rawToken.startsWith('@') ||
    rawToken.startsWith('#') ||
    rawToken.startsWith('$') ||
    rawToken.startsWith('//') ||
    URL_SCHEME_PREFIX_RE.test(rawToken)
  ) {
    return false;
  }
  if (
    rawToken === '~' ||
    rawToken.startsWith('~/') ||
    rawToken.startsWith('./') ||
    rawToken.startsWith('../')
  ) {
    return true;
  }
  if (rawToken.startsWith('/')) {
    // Single-slash `/...` is reserved for skill invocation; require a nested `/` (e.g. `/tmp/`)
    // for explicit absolute filesystem paths so unknown `/skill` tokens never list OS root `/`.
    return rawToken.indexOf('/', 1) !== -1;
  }
  return rawToken.includes('/');
}

/**
 * Extracts an explicit filesystem path prefix eligible for Tab-forced path completion
 * (`./...`, `../...`, `~/...`, `~`, nested `/abs/...`, or relative `dir/...`, including
 * unclosed double-quoted paths). Rejects empty/trailing-space tokens, bare words, `#`/`$`
 * tokens, single-slash `/skill` prefixes, and URLs.
 */
export function extractExplicitPathTriggerContext(textBeforeCursor: string): string | null {
  let inQuotes = false;
  let quoteStart = -1;
  for (let i = 0; i < textBeforeCursor.length; i += 1) {
    if (textBeforeCursor[i] === '"') {
      inQuotes = !inQuotes;
      if (inQuotes) {
        quoteStart = i;
      }
    }
  }
  if (inQuotes) {
    if (quoteStart > 0 && textBeforeCursor[quoteStart - 1] === '@') {
      return null;
    }
    if (quoteStart === 0 || FILE_PATH_DELIMITERS.has(textBeforeCursor[quoteStart - 1] ?? '')) {
      const rawPrefix = textBeforeCursor.slice(quoteStart + 1);
      return isExplicitPathPrefix(rawPrefix) ? textBeforeCursor.slice(quoteStart) : null;
    }
    return null;
  }

  let lastDelimiter = -1;
  for (let i = textBeforeCursor.length - 1; i >= 0; i -= 1) {
    if (FILE_PATH_DELIMITERS.has(textBeforeCursor[i] ?? '')) {
      lastDelimiter = i;
      break;
    }
  }
  const tokenStart = lastDelimiter === -1 ? 0 : lastDelimiter + 1;
  const token = textBeforeCursor.slice(tokenStart);
  return isExplicitPathPrefix(token) ? token : null;
}

let cachedDefaultFdPath: string | null | undefined;

function resolveDefaultFdPath(): string | null {
  if (cachedDefaultFdPath !== undefined) {
    return cachedDefaultFdPath;
  }
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const candidates = process.platform === 'win32' ? ['fd.exe', 'fd.cmd', 'fd'] : ['fd', 'fdfind'];
  for (const dir of dirs) {
    for (const bin of candidates) {
      const fullPath = path.join(dir, bin);
      try {
        fs.accessSync(fullPath, fs.constants.X_OK);
        cachedDefaultFdPath = fullPath;
        return fullPath;
      } catch {
        // continue searching PATH
      }
    }
  }
  cachedDefaultFdPath = null;
  return null;
}

export interface SkillTriggerContext {
  readonly prefix: string; // includes leading '/', e.g. '/flow' or '/'
  readonly query: string; // text after '/', e.g. 'flow' or ''
}

/**
 * Extracts a `/` skill completion trigger right before cursor.
 * Matches at start-of-line or immediately after whitespace / `(` / `（`,
 * and rejects nested paths containing a second `/` (e.g. `/usr/bin`, `//comment`, `src/app`).
 */
export function extractSkillTriggerContext(textBeforeCursor: string): SkillTriggerContext | null {
  const match = /(?:^|[\s(（])(\/[^\s/()（）]*)$/u.exec(textBeforeCursor);
  if (!match?.[1]) return null;
  const prefix = match[1];
  return {
    prefix,
    query: prefix.slice(1),
  };
}

export interface CommandTriggerContext {
  readonly prefix: string; // includes leading '$', e.g. '$task' or '$'
  readonly query: string; // text after '$', e.g. 'task' or ''
  readonly atLineStart: boolean;
}

/**
 * Extracts a `$` built-in command completion trigger right before cursor.
 * Matches at start-of-line or immediately after whitespace / `(` / `（`,
 * and rejects repeated `$` or path separators (e.g. `$$`, `$foo/bar`, `price$100`).
 */
export function extractCommandTriggerContext(
  cursorLine: number,
  textBeforeCursor: string,
): CommandTriggerContext | null {
  const match = /(?:^|[\s(（])(\$[^\s$/()（）]*)$/u.exec(textBeforeCursor);
  if (!match?.[1]) return null;
  const prefix = match[1];
  const tokenStart = textBeforeCursor.length - prefix.length;
  const beforeToken = textBeforeCursor.slice(0, tokenStart);
  const atLineStart = cursorLine === 0 && beforeToken.trim() === '';
  return {
    prefix,
    query: prefix.slice(1),
    atLineStart,
  };
}

export interface CommandArgumentContext {
  readonly commandName: string;
  readonly argumentText: string;
}

/**
 * Extracts `$command <argText>` context on the first editor line for built-in command argument completion.
 */
export function extractCommandArgumentContext(
  cursorLine: number,
  textBeforeCursor: string,
): CommandArgumentContext | null {
  if (cursorLine !== 0) return null;
  const trimmedStart = textBeforeCursor.trimStart();
  if (!trimmedStart.startsWith(COMMAND_INVOKE_PREFIX)) return null;
  const spaceIdx = trimmedStart.indexOf(' ');
  if (spaceIdx === -1) return null;
  const commandName = trimmedStart.slice(1, spaceIdx).toLowerCase();
  if (!commandName) return null;
  return {
    commandName,
    argumentText: trimmedStart.slice(spaceIdx + 1),
  };
}

/**
 * Single-responsibility built-in command catalog (triggered via `$` at line start):
 * - Mode: $switch (modes only), $board (Tasks / Todos / Workers)
 * - Workspace: $domain, $session (merges $sessions + $use), $new, $task, $back
 * - Agent: $agent (converges $engine + $agents + $discover + $probe), $model (pure), $provider, $think, $permission
 * - System: $context, $prompt, $doctor, $expand, $clear, $help, $exit
 * - Contextual Task/DAG power overrides: only shown in `$` autocomplete while in orchestrator/subtask mode
 */
export const ORC_SLASH_COMMANDS: readonly OrcCommandMeta[] = [
  // Mode & Boards
  { name: 'switch', group: 'Mode', argumentHint: '[chat|orchestrator|sage]', description: 'Switch work mode: Chat, Orchestrator, or Sage (Ctrl+K)' },
  { name: 'board', group: 'Mode', argumentHint: '[tasks|todos|workers|archive]', description: 'Open interactive Tasks / Todos / Workers / Archive board (Ctrl+B)' },
  { name: 'sidebar', group: 'Mode', argumentHint: '[show|hide|toggle|focus]', description: 'Show, hide, or focus the right Task Sidebar (Ctrl+T / Ctrl+R)' },

  // Workspace & Navigation
  { name: 'domain', group: 'Workspace', argumentHint: '[list|use <slug>|new <slug> <name>]', description: 'Switch or create isolated domains' },
  { name: 'session', group: 'Workspace', argumentHint: '[list|all|use <id>|new [title]]', description: 'Browse, resume, or create conversation sessions' },
  { name: 'new', group: 'Workspace', argumentHint: '[title]', description: 'Start a fresh session in the current mode' },
  { name: 'task', group: 'Workspace', argumentHint: '[list|show|wrapup [query]|use [query]|exit|new|bg|run|pause|resume|reply|complete|ack|inbox|digest|archive|unarchive|archives|cancel|rename|policy|status|auto]', description: 'Manage, switch, run, reply, complete, digest, archive, pause, resume, inspect wrapups, or cancel tasks' },
  { name: 'worktree', group: 'Workspace', argumentHint: '[status [task]|list|create [task] [--base <ref>]|clean [task] [--force]|prune|on|off]', description: 'Inspect, create, clean, prune, or toggle default Git worktree isolation for tasks' },
  { name: 'do', group: 'Workspace', argumentHint: '[<taskCode>] [<actionId|1,2|prompt>]', description: 'Quickly dispose of a pending task report from Main Session (supports multi-select 1,2 & picker)' },
  { name: 'inbox', group: 'Workspace', description: 'Open Task Inbox to review human summaries & dispose of finished background tasks (Ctrl+N)' },
  { name: 'digest', group: 'Workspace', argumentHint: '[<taskCode|all>] [:: <note>]', description: 'Digest pending background task summary report(s) into Main Orchestrator session (queues if busy)' },
  { name: 'back', group: 'Workspace', description: 'Exit subtask takeover or return to Main Orchestrator session (Ctrl+X)' },

  // Agent & Runtime
  { name: 'agent', group: 'Agent', argumentHint: '[<preset>|native|pi|<acpId>|list|discover|probe]', description: 'Switch active agent or preset, list harnesses, discover ACP or probe health (Ctrl+G)' },
  { name: 'model', group: 'Agent', argumentHint: '[all|refresh|<modelId>]', description: 'Select model & reasoning effort for the active agent (Ctrl+L)' },
  { name: 'preset', group: 'Agent', argumentHint: '[list|use <id>|save <id>|add <id> <spec> [--effort <level>]|remove <id>|move <id> <pos>|next]', description: 'Manage or cycle agent+model+effort presets (Shift+Tab)' },
  { name: 'role', group: 'Agent', argumentHint: '[list|set <role> <preset|spec|inherit>|reset <role|all>|council ...]', description: 'Inspect or configure the 6 specialist roles & Council seats (presets or harness+model)' },
  { name: 'council', group: 'Agent', argumentHint: '<question>', description: 'Ask all Council seats in parallel and synthesize one consensus verdict (@council)' },
  { name: 'review', group: 'Task', argumentHint: '[uncommitted|branch|commit <sha>|range <a..b>|inspect|probe|prefs] [--engine builtin|acp] [--agent <spec>] [--save]', description: 'Run read-only code review (builtin way2cr or ACP native review)' },
  { name: 'provider', group: 'Agent', argumentHint: '[list|use <id>|catalog [q]|add <id>|senv [alias]|refresh|enable|disable|remove <id>]', description: 'Manage LLM providers (models.dev catalog & senv import)' },
  { name: 'think', group: 'Agent', argumentHint: '[off|low|medium|high]', description: 'Set or cycle reasoning effort' },
  { name: 'permission', group: 'Agent', argumentHint: '[readonly|ask|auto|guard [on|off]]', description: 'Switch tool execution permission mode or dangerous-action guard' },
  { name: 'output', group: 'Agent', argumentHint: '[standard|minimal]', description: 'Switch reply output mode: standard (default) or minimal (key facts, decisions, questions & choices)' },
  { name: 'lang', group: 'System', argumentHint: '[auto|zh|en|toggle]', description: 'Switch UI language: auto, zh-CN (zh), or en-US (en)' },

  // Quick Task Launch Presets (all modes — non-blocking background dispatch)
  ...TASK_LAUNCH_PRESETS.map(
    (preset): OrcCommandMeta => ({
      name: preset.command,
      group: 'Task',
      argumentHint: preset.argumentHint,
      description: preset.description,
    }),
  ),

  // Contextual Task / DAG manual overrides (surfaced in Orchestrator / Sage / Subtask mode)
  { name: 'promote', group: 'Task', argumentHint: '[title]', description: 'Promote current chat into a structured task & enter Orchestrator', contextualModes: ['chat', 'orchestrator', 'sage'] },
  { name: 'plan', group: 'Task', argumentHint: '[show]', description: 'Generate or review 4-section plan (Ctrl+P)', contextualModes: ['orchestrator', 'sage'] },
  { name: 'revise', group: 'Task', argumentHint: '<feedback>', description: 'Revise current plan into next version', contextualModes: ['orchestrator', 'sage'] },
  { name: 'approve', group: 'Task', description: 'Approve active plan version', contextualModes: ['orchestrator', 'sage'] },
  { name: 'split', group: 'Task', description: 'Split approved plan into a validated subtask DAG', contextualModes: ['orchestrator', 'sage'] },
  { name: 'subtasks', group: 'Task', description: 'Inspect subtask DAG status, dependencies & Worker bindings', contextualModes: ['orchestrator', 'sage', 'subtask'] },
  { name: 'assign', group: 'Task', argumentHint: '[<key> <kind:id[@model]|inherit>]', description: 'Bind distinct Agent + Model Worker to a subtask', contextualModes: ['orchestrator', 'sage'] },
  { name: 'run', group: 'Task', argumentHint: '[--bg] [concurrency]', description: 'Execute remaining runnable subtask DAG or direct task (--bg for background)', contextualModes: ['orchestrator', 'sage'] },
  { name: 'attach', group: 'Task', argumentHint: '[<key>]', description: 'Take over a subtask agent session directly', contextualModes: ['orchestrator', 'sage', 'subtask'] },
  { name: 'done', group: 'Task', argumentHint: '[summary]', description: 'Mark attached subtask completed and return', contextualModes: ['subtask'] },
  { name: 'retry', group: 'Task', argumentHint: '<key> [kind:id[@model]]', description: 'Retry a failed subtask (optionally switching Worker)', contextualModes: ['orchestrator', 'sage'] },
  { name: 'logs', group: 'Task', argumentHint: '[key]', description: 'Inspect run logs and recorded events', contextualModes: ['orchestrator', 'sage', 'subtask'] },

  // Workspace & System
  { name: 'orc', group: 'System', argumentHint: '<prompt> | init [--no-gitignore] | config', description: 'Init workspace (.tmp/.worktrees) or manage orc config & runtime via internal MCP' },
  { name: 'context', group: 'System', argumentHint: '[list|on|off]', description: 'Inspect or toggle auto-loaded workspace context files & skills' },
  { name: 'prompt', group: 'System', argumentHint: '[template] [args]', description: 'Expand a custom prompt template from .orc/prompts/' },
  { name: 'doctor', group: 'System', description: 'Run workspace, credentials, ACP binary & skill collision diagnostics' },
  { name: 'expand', group: 'System', description: 'Toggle collapsed thinking, tool cards & multi-level Todo tree (Ctrl+O)' },
  { name: 'clear', group: 'System', description: 'Clear visible message feed (keeps persisted history)' },
  { name: 'help', group: 'System', description: 'Show keyboard shortcuts & command reference' },
  { name: 'exit', group: 'System', description: 'Quit orc' },
];

export type TaskContextShorthandName =
  | 'archive'
  | 'pause'
  | 'resume'
  | 'complete'
  | 'cancel'
  | 'rename'
  | 'show'
  | 'policy'
  | 'status'
  | 'ack';

export interface TaskContextShorthandMeta extends OrcCommandMeta {
  readonly name: TaskContextShorthandName;
  readonly group: 'Task';
}

/**
 * Current-task shorthand commands surfaced directly as `$<command>` (omitting `$task`)
 * ONLY inside a task context (focused `activeTask` in TUI/REPL or selected task in Task Inbox).
 *
 * Intentionally excludes domain-wide, task-creation, cross-task, unsafe, or conflicting
 * `$task` subcommands (`list`, `new`, `bg`, `use`, `exit`, `unarchive`, `archives`, `auto`,
 * `reply`, `rm`/`delete`/`del`/`abort`/`prune`/`clean`).
 */
export const TASK_CONTEXT_SHORTHAND_COMMANDS: readonly TaskContextShorthandMeta[] = [
  { name: 'archive', group: 'Task', argumentHint: '[reason]', description: 'Archive current task (move to 4.Archive)' },
  { name: 'pause', group: 'Task', argumentHint: '[reason]', description: 'Pause current task and save checkpoint' },
  { name: 'resume', group: 'Task', argumentHint: '[--retry-failed] [:: <note>]', description: 'Resume current task from breakpoint' },
  { name: 'complete', group: 'Task', argumentHint: '[summary]', description: 'Complete current task directly' },
  { name: 'cancel', group: 'Task', argumentHint: '[reason]', description: 'Cancel current task (keep history)' },
  { name: 'rename', group: 'Task', argumentHint: '<new title>', description: 'Rename current task' },
  { name: 'show', group: 'Task', description: 'Show current task overview & history' },
  { name: 'policy', group: 'Task', argumentHint: '<tier|workflow=...|plan=...|exec=...|verify=...> [reason]', description: 'Adjust current task tier/policy mid-flight' },
  { name: 'status', group: 'Task', argumentHint: '<nextStatus> [reason]', description: 'Transition current task through state machine' },
  { name: 'ack', group: 'Task', description: 'Mark current task pending handoff read/dismissed' },
];

export const TASK_CONTEXT_SHORTHAND_NAME_SET: ReadonlySet<string> = new Set(
  TASK_CONTEXT_SHORTHAND_COMMANDS.map((c) => c.name),
);

export function isTaskContextShorthandCommand(name: string): name is TaskContextShorthandName {
  return TASK_CONTEXT_SHORTHAND_NAME_SET.has(name);
}

export interface ParsedTaskContextResumeArgs {
  readonly resetFailed: boolean;
  readonly prompt?: string;
}

/**
 * Parses current-task `$resume [--retry-failed] [::] [note]` arguments without treating
 * the first token as a cross-task target query.
 */
export function parseTaskContextResumeArgs(rawArg: string): ParsedTaskContextResumeArgs {
  const trimmed = rawArg.trim();
  if (!trimmed) return { resetFailed: false };

  const sepIdx = trimmed.indexOf('::');
  if (sepIdx >= 0) {
    let head = trimmed.slice(0, sepIdx).trim();
    const tail = trimmed.slice(sepIdx + 2).trim();
    const resetFailed = /(?:^|\s)--retry-failed(?:\s|$)/u.test(head);
    if (resetFailed) {
      head = head.replace(/(?:^|\s)--retry-failed(?:\s|$)/gu, ' ').trim();
    }
    const prompt = [head, tail].filter(Boolean).join(' ').trim() || undefined;
    return { resetFailed, ...(prompt ? { prompt } : {}) };
  }

  let rest = trimmed;
  const resetFailed = /(?:^|\s)--retry-failed(?:\s|$)/u.test(rest);
  if (resetFailed) {
    rest = rest.replace(/(?:^|\s)--retry-failed(?:\s|$)/gu, ' ').trim();
  }
  return { resetFailed, ...(rest ? { prompt: rest } : {}) };
}

export function stripOptionalLeadingSeparator(rawArg: string): string | undefined {
  const trimmed = rawArg.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.startsWith('::') ? trimmed.slice(2).trim() : trimmed;
  return stripped || undefined;
}

export function parseTaskPolicyArguments(rawArg: string): {
  readonly patch: TaskExecutionPolicyPatch;
  readonly reason?: string;
} {
  const tokens = rawArg.trim().split(/\s+/u).filter(Boolean);
  const patch: Record<string, unknown> = {};
  const reasonParts: string[] = [];
  for (const tok of tokens) {
    if (tok === 'simple' || tok === 'medium' || tok === 'complex') {
      patch['tier'] = parseTaskTierStrict(tok);
    } else if (tok.startsWith('tier=')) {
      patch['tier'] = parseTaskTierStrict(tok.slice(5));
    } else if (tok.startsWith('preset=')) {
      const val = tok.slice(7).trim().toLowerCase();
      patch['preset'] = val === 'none' || val === 'clear' ? null : parseTaskPresetStrict(val);
    } else if (tok.startsWith('plan=')) {
      patch['planMode'] = parsePlanModeStrict(tok.slice(5));
    } else if (tok.startsWith('exec=')) {
      patch['executionMode'] = parseExecutionModeStrict(tok.slice(5));
    } else if (tok.startsWith('verify=')) {
      patch['verificationMode'] = parseVerificationModeStrict(tok.slice(7));
    } else if (tok.startsWith('gate=')) {
      patch['phaseGate'] = parseTaskPhaseGateStrict(tok.slice(5));
    } else if (tok.startsWith('workflow=')) {
      patch['workflow'] = parseTaskWorkflowStrict(tok.slice(9));
    } else if (tok.startsWith('explore=')) {
      const val = tok.slice(8).trim().toLowerCase();
      if (val === 'true' || val === 'on' || val === '1') patch['requireExplore'] = true;
      else if (val === 'false' || val === 'off' || val === '0') patch['requireExplore'] = false;
      else throw new Error(`Invalid explore value '${val}'. Expected true or false.`);
    } else {
      reasonParts.push(tok);
    }
  }
  const reason = reasonParts.join(' ').trim() || undefined;
  return {
    patch: patch as TaskExecutionPolicyPatch,
    ...(reason ? { reason } : {}),
  };
}

export interface TaskCompletionMeta extends TaskSearchCandidate {
  readonly code: string;
  readonly title: string;
  readonly status: string;
  readonly tier?: string;
  readonly problem?: string;
  readonly isActive?: boolean;
  readonly isRunningBg?: boolean;
  readonly isArchived?: boolean;
}

export interface PendingQuickDispositionSource {
  readonly handoffId: string;
  readonly taskCode: string;
  readonly taskTitle: string;
  readonly actions: readonly TaskQuickAction[];
}

export interface ActiveTaskCompletionContext {
  readonly code: string;
  readonly title: string;
  readonly status?: string;
  readonly allowedNextStatuses?: readonly string[];
}

export interface DynamicCompletionSources {
  readonly cwd: string;
  readonly fdPath?: string | null;
  readonly scope?: 'main' | 'inbox';
  readonly activeMode?: AgentMode;
  readonly activeTask?: ActiveTaskCompletionContext;
  readonly promptTemplates: readonly PromptTemplate[];
  readonly acpCommands: readonly HarnessSlashCommand[];
  readonly skills?: readonly DiscoveredSkill[];
  readonly roleCompletions?: readonly {
    readonly id: RoleId;
    readonly bindingSummary: string;
  }[];
  readonly agentPresets?: readonly {
    readonly id: string;
    readonly summary: string;
    readonly active?: boolean;
  }[];
  readonly domainSlugs: readonly string[];
  readonly taskCodes: readonly string[];
  readonly tasks?: readonly TaskCompletionMeta[];
  readonly archivedTasks?: readonly TaskCompletionMeta[];
  readonly pendingQuickDispositions?: readonly PendingQuickDispositionSource[];
  readonly inboxSelectedHandoff?: PendingQuickDispositionSource;
  readonly subtaskKeys: readonly string[];
  readonly providerIds: readonly string[];
  readonly sessionIds?: readonly string[];
}

const INBOX_ALLOWED_GLOBAL_COMMANDS = new Set([
  'orc',
  'task',
  'board',
  'sidebar',
  'digest',
  'permission',
  'think',
  'output',
  'model',
  'agent',
  'preset',
  'context',
  'prompt',
  'help',
]);

/**
 * Filters out ACP-advertised slash commands whose normalized name matches a discovered
 * universal skill, so skills are surfaced and triggered strictly via `/` while genuine
 * non-skill ACP agent commands remain available under `$`.
 */
export function filterNonSkillAcpCommands(
  acpCommands: readonly HarnessSlashCommand[],
  skills?: readonly Pick<DiscoveredSkill, 'name'>[],
): readonly HarnessSlashCommand[] {
  if (acpCommands.length === 0) return acpCommands;
  const skillNames = new Set(
    (skills ?? [])
      .map((s) => s.name.trim().replace(/^\/+/u, '').trim().toLowerCase())
      .filter(Boolean),
  );
  return acpCommands.filter((cmd) => {
    const cleanName = cmd.name.trim().replace(/^\/+/u, '').trim().toLowerCase();
    return Boolean(cleanName) && !skillNames.has(cleanName);
  });
}

function scoreSubsequence(text: string, query: string): number {
  let qi = 0;
  let consecutive = 0;
  let score = 0;
  for (let ti = 0; ti < text.length && qi < query.length; ti += 1) {
    if (text[ti] === query[qi]) {
      qi += 1;
      consecutive += 1;
      score += consecutive * 4;
    } else {
      consecutive = 0;
    }
  }
  return qi === query.length ? score : -1;
}

function scoreSlashEntry(
  name: string,
  description: string,
  query: string,
  priorityBoost = 0,
): number {
  if (!query) return 100 + priorityBoost;
  const q = query.toLowerCase();
  const n = name.toLowerCase();
  const d = description.toLowerCase();

  if (n === q) return 1000 + priorityBoost;
  if (n.startsWith(q)) return 800 - (n.length - q.length) + priorityBoost;
  const idx = n.indexOf(q);
  if (idx >= 0) return 600 - idx * 2 + priorityBoost;
  const subseq = scoreSubsequence(n, q);
  if (subseq >= 0) return 400 + Math.min(150, subseq) + priorityBoost;
  if (d.includes(q)) return 200 + priorityBoost;
  return -1;
}

/**
 * Dynamic autocomplete provider combining orc's mode-aware built-in commands,
 * workspace prompt templates, and ACP-advertised commands (triggered via `$` at line start),
 * universal skills (triggered via `/` at line start or inline, applied as `/skill-name`),
 * specialist roles (`@role`), and `@file` path lookup.
 */
export class OrcAutocompleteProvider implements AutocompleteProvider {
  private inner: CombinedAutocompleteProvider;
  private sources: DynamicCompletionSources;
  private commandItems: OrcAutocompleteItem[] = [];
  private skillItems: OrcAutocompleteItem[] = [];
  private roleItems: OrcAutocompleteItem[] = [];

  constructor(initial: DynamicCompletionSources) {
    this.sources = initial;
    this.inner = this.buildProvider(initial);
  }

  update(sources: DynamicCompletionSources): void {
    this.sources = sources;
    this.inner = this.buildProvider(sources);
  }

  private buildProvider(sources: DynamicCompletionSources): CombinedAutocompleteProvider {
    const mode = sources.activeMode ?? 'orchestrator';
    const isInbox = sources.scope === 'inbox';
    const slashItems: OrcAutocompleteItem[] = [];
    const seenNames = new Set<string>();

    if (isInbox) {
      const selected = sources.inboxSelectedHandoff;
      if (selected) {
        for (const action of selected.actions) {
          const cmdValue = action.id;
          if (seenNames.has(cmdValue)) continue;
          seenNames.add(cmdValue);
          const star = action.recommended ? '★ ' : '';
          const descText = action.description ?? action.label;
          slashItems.push({
            value: cmdValue,
            label: `${cmdValue}  ${star}${action.label}`,
            description: t('cmd.inbox.quickPrefix', { code: selected.taskCode, desc: descText }),
            kind: 'command',
            autoSubmitOnConfirm: true,
          });
        }
      }

      const inboxViewCommands: readonly {
        readonly value: string;
        readonly label: string;
        readonly description: string;
      }[] = [
        {
          value: 'view',
          label: t('cmd.inbox.viewLabel'),
          description: t('cmd.inbox.viewDesc'),
        },
        {
          value: 'full',
          label: t('cmd.inbox.fullLabel'),
          description: t('cmd.inbox.fullDesc'),
        },
        {
          value: 'summary',
          label: t('cmd.inbox.summaryLabel'),
          description: t('cmd.inbox.summaryDesc'),
        },
        {
          value: 'ctx',
          label: t('cmd.inbox.ctxLabel'),
          description: t('cmd.inbox.ctxDesc'),
        },
      ];
      for (const vc of inboxViewCommands) {
        if (seenNames.has(vc.value)) continue;
        seenNames.add(vc.value);
        slashItems.push({
          value: vc.value,
          label: vc.label,
          description: vc.description,
          kind: 'command',
          autoSubmitOnConfirm: true,
        });
      }

      if (selected) {
        for (const cmd of TASK_CONTEXT_SHORTHAND_COMMANDS) {
          if (seenNames.has(cmd.name)) continue;
          seenNames.add(cmd.name);
          const desc = t('cmd.inbox.currentTaskPrefix', {
            code: selected.taskCode,
            desc: localizeTaskShorthandDescription(cmd),
          });
          const fullDesc = cmd.argumentHint ? `${cmd.argumentHint} — ${desc}` : desc;
          slashItems.push({
            value: cmd.name,
            label: cmd.name,
            description: fullDesc,
            kind: 'command',
          });
        }
      }

      const visibleCommands = ORC_SLASH_COMMANDS.filter(
        (cmd) =>
          INBOX_ALLOWED_GLOBAL_COMMANDS.has(cmd.name) &&
          !seenNames.has(cmd.name) &&
          (!cmd.contextualModes || cmd.contextualModes.includes(mode)),
      );
      for (const cmd of visibleCommands) {
        seenNames.add(cmd.name);
        const desc = `[${localizeCommandGroup(cmd.group)}] ${localizeOrcCommandDescription(cmd)}`;
        const fullDesc = cmd.argumentHint ? `${cmd.argumentHint} — ${desc}` : desc;
        slashItems.push({
          value: cmd.name,
          label: cmd.name,
          description: fullDesc,
          kind: 'command',
        });
      }
    } else {
      if (sources.activeTask) {
        const activeCode = sources.activeTask.code;
        for (const cmd of TASK_CONTEXT_SHORTHAND_COMMANDS) {
          if (seenNames.has(cmd.name)) continue;
          seenNames.add(cmd.name);
          const desc = t('cmd.inbox.currentTaskPrefix', {
            code: activeCode,
            desc: localizeTaskShorthandDescription(cmd),
          });
          const fullDesc = cmd.argumentHint ? `${cmd.argumentHint} — ${desc}` : desc;
          slashItems.push({
            value: cmd.name,
            label: cmd.name,
            description: fullDesc,
            kind: 'command',
          });
        }
      }

      const visibleCommands = ORC_SLASH_COMMANDS.filter(
        (cmd) => !cmd.contextualModes || cmd.contextualModes.includes(mode),
      );

      for (const cmd of visibleCommands) {
        if (seenNames.has(cmd.name)) continue;
        seenNames.add(cmd.name);
        const desc = `[${localizeCommandGroup(cmd.group)}] ${localizeOrcCommandDescription(cmd)}`;
        const fullDesc = cmd.argumentHint ? `${cmd.argumentHint} — ${desc}` : desc;
        slashItems.push({
          value: cmd.name,
          label: cmd.name,
          description: fullDesc,
          kind: 'command',
        });
      }
    }

    // Add prompt templates as `$tpl:<name>` shortcuts
    for (const tpl of sources.promptTemplates) {
      const tplName = `tpl:${tpl.name}`;
      if (seenNames.has(tplName)) continue;
      seenNames.add(tplName);
      const desc = `[Prompt:${tpl.scope}] ${tpl.description}`;
      slashItems.push({
        value: tplName,
        label: tplName,
        description: `[args] — ${desc}`,
        kind: 'prompt',
      });
    }

    // Merge ACP agent advertised commands (avoid duplicating built-in orc names and discovered skills)
    const builtInNames = new Set([
      ...ORC_SLASH_COMMANDS.map((c) => c.name.toLowerCase()),
      ...[...seenNames].map((n) => n.toLowerCase()),
    ]);
    for (const acpCmd of filterNonSkillAcpCommands(sources.acpCommands, sources.skills)) {
      const cleanName = acpCmd.name.trim().replace(/^\/+/u, '').trim();
      const lowerName = cleanName.toLowerCase();
      if (!cleanName || builtInNames.has(lowerName)) continue;
      builtInNames.add(lowerName);
      const desc = `[ACP] ${acpCmd.description ?? 'Agent slash command'}`;
      slashItems.push({
        value: cleanName,
        label: cleanName,
        description: acpCmd.inputHint ? `${acpCmd.inputHint} — ${desc}` : desc,
        kind: 'acp',
      });
    }

    // Universal skills
    const skills = [...(sources.skills ?? [])].sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    this.skillItems = skills.map((skill) => {
      const cleanDesc = skill.description.replace(/\s+/gu, ' ').trim();
      return {
        value: skill.name,
        label: `${SKILL_INVOKE_PREFIX}${skill.name}`,
        description: `[Skill:${skill.scope}] ${cleanDesc || skill.displayPath}`,
        kind: 'skill',
        skillName: skill.name,
      };
    });

    // Specialist roles (`@council`, `@explorer`, `@oracle`, `@designer`, `@fixer`, `@orchestrator`)
    const summaryByRole = new Map(
      (sources.roleCompletions ?? []).map((r) => [r.id, r.bindingSummary]),
    );
    this.roleItems = ROLE_IDS.map((roleId) => {
      const spec = BUILT_IN_ROLE_SPECS[roleId];
      const binding = summaryByRole.get(roleId);
      const tag = spec.permissionPolicy === 'readonly' ? 'ro' : 'rw';
      return {
        value: roleId,
        label: `@${roleId}`,
        description: `[Role:${tag}] ${spec.titleZh} — ${binding ?? spec.summary}`,
        kind: 'role',
        roleId,
      };
    });

    this.commandItems = slashItems;
    // Pass empty command list to CombinedAutocompleteProvider so pi-tui does not hijack `/`
    // for built-in commands; inner provider is reserved exclusively for `@file` and explicit Tab path lookup.
    const fdPath = sources.fdPath !== undefined ? sources.fdPath : resolveDefaultFdPath();
    return new CombinedAutocompleteProvider([], sources.cwd, fdPath);
  }

  private filterSlashEntries(
    entries: readonly OrcAutocompleteItem[],
    query: string,
  ): OrcAutocompleteItem[] {
    if (!query) return [...entries];
    const scored: Array<{ item: OrcAutocompleteItem; score: number; order: number }> = [];
    entries.forEach((item, idx) => {
      const boost = item.kind === 'skill' && item.description?.startsWith('[Skill:project]') ? 5 : 0;
      const score = scoreSlashEntry(item.value, item.description ?? '', query, boost);
      if (score >= 0) {
        scored.push({ item, score, order: idx });
      }
    });
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    return scored.map((s) => s.item);
  }

  private getArgumentCompletions(
    cmdName: string,
    argPrefix: string,
    sources: DynamicCompletionSources,
  ): AutocompleteItem[] | null {
    const lower = argPrefix.toLowerCase();
    const filterItems = (items: AutocompleteItem[]): AutocompleteItem[] | null => {
      const matched = lower
        ? items.filter(
            (i) =>
              i.value.toLowerCase().includes(lower) ||
              i.label.toLowerCase().includes(lower),
          )
        : items;
      return matched.length > 0 ? matched : null;
    };

    if (cmdName === 'switch') {
      return filterItems([
        { value: 'chat', label: 'chat', description: t('cmd.arg.switchChat') },
        { value: 'orchestrator', label: 'orchestrator', description: t('cmd.arg.switchOrchestrator') },
        { value: 'sage', label: 'sage', description: t('cmd.arg.switchSage') },
      ]);
    }
    if (cmdName === 'board') {
      return filterItems([
        { value: 'tasks', label: 'tasks', description: 'Tasks lifecycle & breakpoint resume board', autoSubmitOnConfirm: true } as OrcAutocompleteItem,
        { value: 'todos', label: 'todos', description: 'Multi-level task steps (Todos plugin) board', autoSubmitOnConfirm: true } as OrcAutocompleteItem,
        { value: 'workers', label: 'workers', description: 'Task/Subtask ↔ Agent+Model Workers board', autoSubmitOnConfirm: true } as OrcAutocompleteItem,
        { value: 'archive', label: 'archive', description: 'Archived tasks (time-sorted, foldable, resume & safe delete)', autoSubmitOnConfirm: true } as OrcAutocompleteItem,
      ]);
    }
    if (cmdName === 'sidebar') {
      return filterItems([
        { value: 'toggle', label: 'toggle', description: 'Toggle the right Task Sidebar (Ctrl+T)' },
        { value: 'show', label: 'show', description: 'Show the right Task Sidebar' },
        { value: 'hide', label: 'hide', description: 'Hide the right Task Sidebar' },
        { value: 'focus', label: 'focus', description: 'Focus the right Task Sidebar to switch tasks (Ctrl+R)' },
      ]);
    }
    if (cmdName === 'session') {
      return filterItems([
        { value: 'all', label: 'all', description: 'Browse running & recent sessions across all modes' },
        { value: 'list', label: 'list', description: 'List sessions in current domain' },
        { value: 'new', label: 'new', description: 'Start a fresh session' },
        ...(sources.sessionIds ?? []).slice(0, 8).map((id) => ({
          value: `use ${id}`,
          label: `use ${id}`,
          description: `Resume session ${id}`,
        })),
      ]);
    }
    if (cmdName === 'think') {
      return filterItems([
        { value: 'off', label: 'off', description: t('cmd.arg.thinkOff') },
        { value: 'low', label: 'low', description: t('cmd.arg.thinkLow') },
        { value: 'medium', label: 'medium', description: t('cmd.arg.thinkMedium') },
        { value: 'high', label: 'high', description: t('cmd.arg.thinkHigh') },
      ]);
    }
    if (cmdName === 'permission' || cmdName === 'perm') {
      return filterItems([
        { value: 'readonly', label: 'readonly', description: t('cmd.arg.permReadonly') },
        { value: 'ask', label: 'ask', description: t('cmd.arg.permAsk') },
        { value: 'auto', label: 'auto', description: t('cmd.arg.permAuto') },
        { value: 'guard', label: 'guard', description: t('cmd.arg.permGuard') },
        { value: 'guard on', label: 'guard on', description: t('cmd.arg.permGuardOn') },
        { value: 'guard off', label: 'guard off', description: t('cmd.arg.permGuardOff') },
      ]);
    }
    if (cmdName === 'output') {
      return filterItems([
        { value: 'standard', label: 'standard', description: t('cmd.arg.outputStandard') },
        { value: 'minimal', label: 'minimal', description: t('cmd.arg.outputMinimal') },
      ]);
    }
    if (cmdName === 'lang') {
      return filterItems([
        { value: 'auto', label: 'auto', description: t('lang.cmd.argAuto') },
        { value: 'zh-CN', label: 'zh-CN', description: t('lang.cmd.argZh') },
        { value: 'en-US', label: 'en-US', description: t('lang.cmd.argEn') },
        { value: 'toggle', label: 'toggle', description: t('lang.cmd.argToggle') },
      ]);
    }
    if (cmdName === 'orc') {
      return filterItems([
        {
          value: 'init',
          label: 'init',
          description: 'Initialize workspace (.tmp/ & .worktrees/, prompt for .gitignore in git repo)',
          autoSubmitOnConfirm: true,
        } as OrcAutocompleteItem,
        {
          value: 'init --gitignore',
          label: 'init --gitignore',
          description: 'Initialize workspace and add .tmp/ & .worktrees/ to .gitignore',
          autoSubmitOnConfirm: true,
        } as OrcAutocompleteItem,
        {
          value: 'init --no-gitignore',
          label: 'init --no-gitignore',
          description: 'Initialize workspace without modifying .gitignore',
          autoSubmitOnConfirm: true,
        } as OrcAutocompleteItem,
        {
          value: 'config',
          label: 'config',
          description: 'Show current orc configuration snapshot',
          autoSubmitOnConfirm: true,
        } as OrcAutocompleteItem,
      ]);
    }
    if (cmdName === 'worktree') {
      return filterItems([
        { value: 'status', label: 'status', description: t('cmd.arg.wtStatus') },
        { value: 'list', label: 'list', description: t('cmd.arg.wtList') },
        { value: 'create', label: 'create', description: t('cmd.arg.wtCreate') },
        { value: 'clean', label: 'clean', description: t('cmd.arg.wtClean') },
        { value: 'prune', label: 'prune', description: t('cmd.arg.wtPrune') },
        { value: 'on', label: 'on', description: t('cmd.arg.wtOn') },
        { value: 'off', label: 'off', description: t('cmd.arg.wtOff') },
      ]);
    }
    if (cmdName === 'context') {
      return filterItems([
        { value: 'list', label: 'list', description: t('cmd.arg.ctxList') },
        { value: 'on', label: 'on', description: t('cmd.arg.ctxOn') },
        { value: 'off', label: 'off', description: t('cmd.arg.ctxOff') },
      ]);
    }
    if (cmdName === 'provider') {
      return filterItems([
        { value: 'list', label: 'list', description: 'List configured providers & active selection' },
        { value: 'catalog', label: 'catalog', description: 'Browse & add 3rd-party providers from models.dev' },
        { value: 'senv', label: 'senv', description: 'Import provider(s) from senv ai provider' },
        { value: 'refresh', label: 'refresh', description: 'Refresh local models.dev catalog cache' },
        ...sources.providerIds.map((id) => ({
          value: `use ${id}`,
          label: `use ${id}`,
          description: `Set '${id}' as active provider`,
        })),
      ]);
    }
    if (cmdName === 'model') {
      return filterItems([
        { value: 'all', label: 'all', description: 'Show models across all enabled providers' },
        { value: 'refresh', label: 'refresh', description: 'Re-probe models advertised by active ACP agent' },
      ]);
    }
    if (cmdName === 'preset') {
      const presets = sources.agentPresets ?? [];
      return filterItems([
        ...presets.map((p) => ({
          value: `use ${p.id}`,
          label: `use ${p.id}`,
          description: `${p.active ? '★ ' : ''}${p.summary}`,
        })),
        { value: 'list', label: 'list', description: 'List saved agent+model+effort presets' },
        { value: 'save ', label: 'save <name>', description: 'Save current agent+model+effort as a preset' },
        { value: 'add ', label: 'add <name> <spec> --effort <level>', description: 'Add or update a preset explicitly' },
        { value: 'next', label: 'next', description: 'Cycle to next preset (same as Shift+Tab)' },
        ...presets.map((p) => ({
          value: `remove ${p.id}`,
          label: `remove ${p.id}`,
          description: `Delete preset '${p.id}'`,
        })),
        ...presets.map((p) => ({
          value: `move ${p.id} `,
          label: `move ${p.id} <pos>`,
          description: `Reorder preset '${p.id}' in Shift+Tab cycle`,
        })),
      ]);
    }
    if (cmdName === 'role') {
      const presets = sources.agentPresets ?? [];
      const setRoleMatch = /^set\s+([a-z]+)\s+(.*)$/iu.exec(argPrefix);
      if (setRoleMatch?.[1]) {
        const targetRole = setRoleMatch[1].toLowerCase();
        return filterItems([
          ...presets.map((p) => ({
            value: `set ${targetRole} ${p.id}`,
            label: `set ${targetRole} ${p.id}`,
            description: `Preset: ${p.summary}`,
          })),
          {
            value: `set ${targetRole} inherit`,
            label: `set ${targetRole} inherit`,
            description: `Reset @${targetRole} to inherited default`,
          },
        ]);
      }
      return filterItems([
        { value: 'list', label: 'list', description: 'List all 6 specialist roles & harness+model bindings' },
        { value: 'council', label: 'council', description: 'Manage Council master, seats & presets' },
        ...ROLE_IDS.filter((r) => r !== 'council').map((r) => ({
          value: `set ${r}`,
          label: `set ${r}`,
          description: `Bind ${BUILT_IN_ROLE_SPECS[r].name} (${BUILT_IN_ROLE_SPECS[r].titleZh}) to preset or harness:id@model`,
        })),
        { value: 'reset all', label: 'reset all', description: 'Reset all role bindings to inherited defaults' },
      ]);
    }
    if (cmdName === 'agent') {
      const presets = sources.agentPresets ?? [];
      return filterItems([
        ...presets.map((p) => ({
          value: p.id,
          label: p.id,
          description: `${p.active ? '★ ' : ''}Preset: ${p.summary}`,
        })),
        { value: 'native', label: 'native', description: 'Switch to built-in native harness' },
        { value: 'pi', label: 'pi', description: 'Switch to pi-agent-core harness' },
        { value: 'list', label: 'list', description: 'Show configured harnesses, providers & ACP agents' },
        { value: 'discover', label: 'discover', description: 'Scan and sync locally installed ACP coding agents' },
        { value: 'probe', label: 'probe', description: 'Probe harness connectivity & health' },
      ]);
    }
    if (cmdName === 'prompt') {
      return filterItems(
        sources.promptTemplates.map((t) => ({
          value: t.name,
          label: t.name,
          description: `[${t.scope}] ${t.description}`,
        })),
      );
    }
    if (cmdName === 'domain') {
      return filterItems([
        { value: 'list', label: 'list', description: 'List all domains' },
        ...sources.domainSlugs.map((slug) => ({
          value: `use ${slug}`,
          label: `use ${slug}`,
          description: `Switch to domain '${slug}'`,
        })),
      ]);
    }
    if (cmdName === 'task') {
      const activeTaskEntries: readonly TaskCompletionMeta[] =
        sources.tasks && sources.tasks.length > 0
          ? sources.tasks
          : sources.taskCodes.map((code) => ({ code, title: '', status: '' }));
      const archivedTaskEntries: readonly TaskCompletionMeta[] = sources.archivedTasks ?? [];
      const allTaskEntries: readonly TaskCompletionMeta[] = [
        ...activeTaskEntries,
        ...archivedTaskEntries,
      ];

      const formatTaskTargetItems = (
        sub: string,
        query: string,
        options?: {
          readonly autoSubmit?: boolean;
          readonly trailingSpace?: boolean;
          readonly pool?: readonly TaskCompletionMeta[];
        },
      ): OrcAutocompleteItem[] => {
        const pool = options?.pool ?? activeTaskEntries;
        if (pool.length === 0) return [];
        const matches = searchTaskCandidates(pool, query);
        return matches.map(({ item: t }) => {
          const cleanTitle = t.title.replace(/\s+/gu, ' ').trim();
          const tierTag = t.tier ? ` · ${t.tier.slice(0, 1).toUpperCase()}` : '';
          const liveTag = t.isArchived
            ? '📦 archived · '
            : t.isRunningBg
              ? '▶ bg · '
              : t.isActive
                ? '● '
                : '';
          const metaBadge = t.status ? `${liveTag}[${t.status}${tierTag}]` : liveTag.trim();
          const label = cleanTitle ? `${sub} ${t.code}  ${cleanTitle}` : `${sub} ${t.code}`;
          const needsFullTitleInDesc = cleanTitle.length > 0 && visibleWidth(label) > 28;
          const description = needsFullTitleInDesc
            ? [metaBadge, cleanTitle].filter(Boolean).join(' ')
            : metaBadge || `Task ${t.code}`;
          const value = options?.trailingSpace ? `${sub} ${t.code} ` : `${sub} ${t.code}`;
          return {
            value,
            label,
            description,
            ...(options?.autoSubmit ? { autoSubmitOnConfirm: true } : {}),
          };
        });
      };

      const poolForSub = (sub: string): readonly TaskCompletionMeta[] => {
        if (sub === 'unarchive') return archivedTaskEntries;
        if (sub === 'resume' || sub === 'show' || sub === 'wrapup') return allTaskEntries;
        return activeTaskEntries;
      };

      const targetSubMatch = /^(use|run|archive|unarchive|cancel|pause|resume|show|wrapup|rename|reply|complete|ack|digest)\s+(.*)$/iu.exec(
        argPrefix,
      );
      if (targetSubMatch?.[1]) {
        const sub = targetSubMatch[1].toLowerCase();
        const query = targetSubMatch[2] ?? '';
        const autoSubmit =
          sub === 'use' ||
          sub === 'show' ||
          sub === 'wrapup' ||
          sub === 'resume' ||
          sub === 'pause' ||
          sub === 'archive' ||
          sub === 'unarchive' ||
          sub === 'ack' ||
          sub === 'digest';
        const items = formatTaskTargetItems(sub, query, {
          autoSubmit,
          trailingSpace: sub === 'rename' || sub === 'reply' || sub === 'complete',
          pool: poolForSub(sub),
        });
        return items.length > 0 ? items : null;
      }

      const inboxCode = sources.scope === 'inbox' ? sources.inboxSelectedHandoff?.taskCode : undefined;
      const archiveDesc = inboxCode
        ? `归档当前任务 ${inboxCode}（或指定任务编号，移至 4.Archive 归档页）`
        : 'Archive active or specified task (move to 4.Archive)';
      const subCommands: OrcAutocompleteItem[] = [
        ...(inboxCode
          ? [{ value: 'archive', label: 'archive', description: archiveDesc, autoSubmitOnConfirm: true }]
          : []),
        { value: 'use ', label: 'use', description: 'Switch focus to a task to inspect (does not run)' },
        ...(!inboxCode
          ? [{ value: 'archive', label: 'archive', description: archiveDesc, autoSubmitOnConfirm: true }]
          : []),
        { value: 'archives', label: 'archives', description: 'Open Task Archive page (Ctrl+B → 4.Archive)', autoSubmitOnConfirm: true },
        { value: 'unarchive ', label: 'unarchive', description: 'Restore an archived task back to active list' },
        { value: 'resume', label: 'resume', description: 'Resume active or archived task from breakpoint', autoSubmitOnConfirm: true },
        { value: 'pause', label: 'pause', description: 'Pause active or specified task and save checkpoint', autoSubmitOnConfirm: true },
        { value: 'run ', label: 'run', description: 'Run active or specified task (supports --bg)' },
        { value: 'reply ', label: 'reply', description: 'Send a background follow-up to a task without leaving Main Session' },
        { value: 'complete ', label: 'complete', description: 'Complete active or specified task directly' },
        { value: 'new ', label: 'new', description: 'Create a new task (<title> [:: <problem>])' },
        { value: 'bg ', label: 'bg', description: 'Create and run a non-blocking background task' },
        { value: 'inbox', label: 'inbox', description: 'Open Task Inbox to review & dispose of finished tasks (Ctrl+N)', autoSubmitOnConfirm: true },
        { value: 'digest', label: 'digest', description: 'Digest pending background task summaries into Main Orchestrator session', autoSubmitOnConfirm: true },
        { value: 'ack ', label: 'ack', description: 'Mark pending task handoff(s) read/dismissed (code or all)' },
        { value: 'cancel ', label: 'cancel', description: 'Mark a task cancelled (keep history)' },
        { value: 'rename ', label: 'rename', description: 'Rename active or specified task' },
        { value: 'list', label: 'list', description: 'List tasks with tier, status & policy (--archived / --all)', autoSubmitOnConfirm: true },
        { value: 'show', label: 'show', description: 'Show active or specified task overview & history', autoSubmitOnConfirm: true },
        { value: 'wrapup', label: 'wrapup', description: 'Inspect or clear task wrap-up knowledge & follow-up notes (<query> [clear])', autoSubmitOnConfirm: true },
        { value: 'policy ', label: 'policy', description: 'Adjust tier preset or plan/exec/verify policy mid-flight' },
        { value: 'status ', label: 'status', description: 'Transition active task through state machine' },
        { value: 'auto ', label: 'auto', description: 'Toggle Orchestrator long-horizon auto task tracking (on|off)' },
        { value: 'exit', label: 'exit', description: 'Return to Main Orchestrator session (Ctrl+X)', autoSubmitOnConfirm: true },
      ];

      const trimmedLower = lower.trim();
      if (!trimmedLower) {
        return subCommands;
      }

      // Once a non-task-target subcommand (e.g. `$task bg `, `$task new `, `$task list `) is
      // already completed with trailing whitespace, stop re-suggesting that subcommand name.
      if (/\s$/u.test(lower) && subCommands.some((i) => i.label.toLowerCase() === trimmedLower)) {
        return null;
      }

      const matchedSubs = subCommands.filter(
        (i) =>
          i.label.toLowerCase().includes(trimmedLower) ||
          i.value.toLowerCase().includes(trimmedLower),
      );
      if (
        trimmedLower === 'use' ||
        trimmedLower === 'run' ||
        trimmedLower === 'archive' ||
        trimmedLower === 'unarchive' ||
        trimmedLower === 'cancel' ||
        trimmedLower === 'pause' ||
        trimmedLower === 'resume' ||
        trimmedLower === 'show' ||
        trimmedLower === 'wrapup' ||
        trimmedLower === 'complete' ||
        trimmedLower === 'reply' ||
        trimmedLower === 'ack' ||
        trimmedLower === 'digest'
      ) {
        const directTasks = formatTaskTargetItems(trimmedLower, '', {
          autoSubmit:
            trimmedLower === 'use' ||
            trimmedLower === 'show' ||
            trimmedLower === 'wrapup' ||
            trimmedLower === 'resume' ||
            trimmedLower === 'pause' ||
            trimmedLower === 'archive' ||
            trimmedLower === 'unarchive' ||
            trimmedLower === 'ack' ||
            trimmedLower === 'digest',
          trailingSpace: trimmedLower === 'reply' || trimmedLower === 'complete',
          pool: poolForSub(trimmedLower),
        });
        return [...matchedSubs, ...directTasks];
      }

      if (matchedSubs.length > 0) {
        return matchedSubs;
      }

      // If user typed a task code or fuzzy title directly after `$task `, suggest `use <code>`
      const fuzzyUse = formatTaskTargetItems('use', argPrefix, { autoSubmit: true });
      return fuzzyUse.length > 0 ? fuzzyUse : null;
    }
    if (cmdName === 'do') {
      const pending = sources.pendingQuickDispositions ?? [];
      if (pending.length === 0) return null;
      const items: OrcAutocompleteItem[] = [];
      for (const entry of pending) {
        const shortTitle = entry.taskTitle.replace(/\s+/gu, ' ').trim();
        for (const action of entry.actions) {
          const star = action.recommended ? '★ ' : '';
          const desc = action.description
            ? `${action.description}${shortTitle ? ` · ${shortTitle}` : ''}`
            : shortTitle || action.label;
          items.push({
            value: `${entry.taskCode} ${action.id}`,
            label: `${entry.taskCode} ${action.id}  ${star}${action.label}`,
            description: desc,
            autoSubmitOnConfirm: true,
          });
        }
      }
      const tokens = lower.split(/\s+/u).filter(Boolean);
      if (tokens.length === 0) return items;
      const matched = items.filter((item) => {
        const haystack = `${item.value} ${item.label} ${item.description ?? ''}`.toLowerCase();
        return tokens.every((tok) => haystack.includes(tok));
      });
      return matched.length > 0 ? matched : null;
    }
    if (cmdName === 'digest') {
      const taskEntries: readonly TaskCompletionMeta[] =
        sources.tasks && sources.tasks.length > 0
          ? sources.tasks
          : sources.taskCodes.map((code) => ({ code, title: '', status: '' }));
      const items: AutocompleteItem[] = [
        { value: 'all', label: 'all', description: 'Digest all pending background task summaries into Main Session' },
        ...taskEntries.map((t) => ({
          value: t.code,
          label: t.title ? `${t.code}  ${t.title}` : t.code,
          description: `[${t.status}] Digest ${t.code} report into Main Session`,
        })),
      ];
      return filterItems(items);
    }
    if (cmdName === 'review') {
      const lastSpace = argPrefix.lastIndexOf(' ');
      const leading = lastSpace >= 0 ? argPrefix.slice(0, lastSpace + 1) : '';
      const tokenQuery = (lastSpace >= 0 ? argPrefix.slice(lastSpace + 1) : argPrefix).toLowerCase();
      const prevTokens = leading.trim().split(/\s+/u).filter(Boolean);
      const prevTok = prevTokens[prevTokens.length - 1]?.toLowerCase();

      if (prevTok === '--engine' || prevTok === '-e') {
        const opts: OrcAutocompleteItem[] = [
          { value: `${leading}builtin`, label: 'builtin', description: 'Built-in way2cr review (isolated readonly, P0-P3)' },
          { value: `${leading}acp`, label: 'acp', description: 'ACP agent native review (/review, /review-branch, /code-review)' },
        ];
        const matched = opts.filter((i) => !tokenQuery || i.label.toLowerCase().includes(tokenQuery));
        return matched.length > 0 ? matched : null;
      }

      if (prevTok === '--agent' || prevTok === '-a') {
        const presetItems: OrcAutocompleteItem[] = (sources.agentPresets ?? []).map((p) => ({
          value: `${leading}${p.id}`,
          label: p.id,
          description: `[Preset] ${p.summary}`,
        }));
        const roleItems: OrcAutocompleteItem[] = SPECIALIST_ROLE_IDS.map((r) => ({
          value: `${leading}role:${r}`,
          label: `role:${r}`,
          description: `[Role] ${BUILT_IN_ROLE_SPECS[r].titleZh}`,
        }));
        const all = [...presetItems, ...roleItems];
        const matched = all.filter(
          (i) => !tokenQuery || i.label.toLowerCase().includes(tokenQuery),
        );
        return matched.length > 0 ? matched : null;
      }

      if (prevTokens[0]?.toLowerCase() === 'prefs') {
        const prefsItems: OrcAutocompleteItem[] = [
          { value: 'prefs show', label: 'show', description: 'Show current review preferences', autoSubmitOnConfirm: true },
          { value: 'prefs engine builtin', label: 'engine builtin', description: 'Set default review engine to builtin', autoSubmitOnConfirm: true },
          { value: 'prefs engine acp', label: 'engine acp', description: 'Set default review engine to acp', autoSubmitOnConfirm: true },
          { value: 'prefs engine clear', label: 'engine clear', description: 'Clear persisted default review engine', autoSubmitOnConfirm: true },
          { value: 'prefs save on', label: 'save on', description: 'Save review reports to docs/reviews/ by default', autoSubmitOnConfirm: true },
          { value: 'prefs save off', label: 'save off', description: 'Do not persist review reports by default', autoSubmitOnConfirm: true },
          { value: 'prefs reset', label: 'reset', description: 'Reset review preferences to defaults', autoSubmitOnConfirm: true },
        ];
        const subQuery = argPrefix.slice(5).trim().toLowerCase();
        const matched = prefsItems.filter(
          (i) => !subQuery || i.label.toLowerCase().includes(subQuery),
        );
        return matched.length > 0 ? matched : null;
      }

      const baseItems: OrcAutocompleteItem[] = [
        ...(prevTokens.length === 0
          ? [
              { value: 'uncommitted', label: 'uncommitted', description: 'Review staged, unstaged & untracked changes' },
              { value: 'branch', label: 'branch', description: 'Review commits ahead of default branch' },
              { value: 'commit ', label: 'commit', description: 'Review a single commit (<sha>)' },
              { value: 'range ', label: 'range', description: 'Review an explicit ref range (<from>..<to>)' },
              { value: 'inspect', label: 'inspect', description: 'Inspect git scope, guidelines & recommendation', autoSubmitOnConfirm: true },
              { value: 'probe', label: 'probe', description: 'Probe configured ACP agents for native review commands', autoSubmitOnConfirm: true },
              { value: 'prefs ', label: 'prefs', description: 'Inspect or persist default engine / save preference' },
            ]
          : []),
        { value: `${leading}--engine `, label: '--engine', description: 'Choose review engine: builtin | acp' },
        { value: `${leading}--agent `, label: '--agent', description: 'Override reviewer binding (preset, spec, or role:oracle)' },
        { value: `${leading}--save`, label: '--save', description: 'Save review.md, summary.md, raw.json & update INDEX.md' },
        { value: `${leading}--full`, label: '--full', description: 'Render full detailed markdown report' },
        { value: `${leading}-b `, label: '-b', description: 'Provide business context or review focus note' },
      ];
      const matched = baseItems.filter(
        (i) => !tokenQuery || i.label.toLowerCase().includes(tokenQuery),
      );
      return matched.length > 0 ? matched : null;
    }
    if (cmdName === 'assign') {
      return filterItems([
        ...sources.subtaskKeys.map((k) => ({
          value: k,
          label: k,
          description: `Subtask ${k}`,
        })),
        ...SPECIALIST_ROLE_IDS.map((r) => ({
          value: `role:${r}`,
          label: `role:${r}`,
          description: `Bind subtask to ${BUILT_IN_ROLE_SPECS[r].name} role`,
        })),
      ]);
    }
    if (cmdName === 'attach' || cmdName === 'retry' || cmdName === 'logs') {
      return filterItems(
        sources.subtaskKeys.map((k) => ({
          value: k,
          label: k,
          description: `Subtask ${k}`,
        })),
      );
    }
    const hasTaskContext = Boolean(
      sources.activeTask || (sources.scope === 'inbox' && sources.inboxSelectedHandoff),
    );
    if (hasTaskContext && cmdName === 'policy') {
      const policyOptions: readonly { readonly token: string; readonly desc: string; readonly axis: string }[] = [
        { token: 'simple', desc: 'Preset: plan=none, exec=direct, verify=quick', axis: 'tier' },
        { token: 'medium', desc: 'Preset: plan=light, exec=direct, verify=strict', axis: 'tier' },
        { token: 'complex', desc: 'Preset: plan=formal, exec=dag, verify=strict', axis: 'tier' },
        { token: 'gate=none', desc: 'Unlock workspace write phase gate', axis: 'gate' },
        { token: 'gate=plan_approval', desc: 'Lock workspace writes until plan approved', axis: 'gate' },
        { token: 'gate=readonly_only', desc: 'Keep workspace permanently read-only', axis: 'gate' },
        { token: 'workflow=orchestrator', desc: 'Human-driven Orchestrator workflow', axis: 'workflow' },
        { token: 'workflow=sage', desc: 'Agent-driven Sage workflow (reconnaissance + wrap-up)', axis: 'workflow' },
        { token: 'preset=ship', desc: 'Switch to $ship fast-delivery preset', axis: 'preset' },
        { token: 'preset=shape', desc: 'Switch to $shape intent-alignment preset', axis: 'preset' },
        { token: 'preset=fix', desc: 'Switch to $fix root-cause fix preset', axis: 'preset' },
        { token: 'preset=epic', desc: 'Switch to $epic formal-plan + DAG preset', axis: 'preset' },
        { token: 'preset=research', desc: 'Switch to $research read-only preset', axis: 'preset' },
        { token: 'plan=none', desc: 'Skip planning phase', axis: 'plan' },
        { token: 'plan=light', desc: 'Lightweight plan before execution', axis: 'plan' },
        { token: 'plan=formal', desc: 'Formal 4-section plan & approval', axis: 'plan' },
        { token: 'exec=direct', desc: 'Direct execution without subtask DAG', axis: 'exec' },
        { token: 'exec=dag', desc: 'Multi-subtask DAG execution', axis: 'exec' },
        { token: 'verify=quick', desc: 'Lightweight completion verification', axis: 'verify' },
        { token: 'verify=strict', desc: 'Strict verification before completion', axis: 'verify' },
      ];
      const lastSpace = argPrefix.lastIndexOf(' ');
      const leading = lastSpace >= 0 ? argPrefix.slice(0, lastSpace + 1) : '';
      const tokenQuery = (lastSpace >= 0 ? argPrefix.slice(lastSpace + 1) : argPrefix).toLowerCase();
      const usedTokens = leading
        .trim()
        .split(/\s+/u)
        .filter(Boolean)
        .map((t) => t.toLowerCase());
      const usedAxes = new Set<string>();
      for (const tok of usedTokens) {
        if (tok === 'simple' || tok === 'medium' || tok === 'complex' || tok.startsWith('tier=')) {
          usedAxes.add('tier');
        } else if (tok.startsWith('gate=')) {
          usedAxes.add('gate');
        } else if (tok.startsWith('workflow=')) {
          usedAxes.add('workflow');
        } else if (tok.startsWith('preset=')) {
          usedAxes.add('preset');
        } else if (tok.startsWith('plan=')) {
          usedAxes.add('plan');
        } else if (tok.startsWith('exec=')) {
          usedAxes.add('exec');
        } else if (tok.startsWith('verify=')) {
          usedAxes.add('verify');
        }
      }
      const candidates = policyOptions
        .filter((opt) => !usedAxes.has(opt.axis))
        .filter((opt) => !tokenQuery || opt.token.includes(tokenQuery))
        .map((opt) => ({
          value: `${leading}${opt.token}`,
          label: opt.token,
          description: opt.desc,
        }));
      return candidates.length > 0 ? candidates : null;
    }
    if (hasTaskContext && cmdName === 'status') {
      if (argPrefix.includes(' ')) return null;
      const statuses =
        sources.activeTask?.allowedNextStatuses && sources.activeTask.allowedNextStatuses.length > 0
          ? sources.activeTask.allowedNextStatuses
          : TASK_STATUSES;
      const targetCode = sources.activeTask?.code ?? sources.inboxSelectedHandoff?.taskCode;
      return filterItems(
        statuses.map((st) => ({
          value: st,
          label: st,
          description: targetCode ? `Transition ${targetCode} → ${st}` : `Transition current task → ${st}`,
        })),
      );
    }
    if (hasTaskContext && cmdName === 'resume') {
      if (argPrefix.includes(' ')) return null;
      return filterItems([
        {
          value: '--retry-failed',
          label: '--retry-failed',
          description: 'Reset failed subtasks and continue from breakpoint',
        },
      ]);
    }
    return null;
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const currentLine = lines[cursorLine] ?? '';
    const textBeforeCursor = currentLine.slice(0, cursorCol);

    const cmdCtx = extractCommandTriggerContext(cursorLine, textBeforeCursor);
    if (cmdCtx) {
      if (cmdCtx.atLineStart) {
        const filtered = this.filterSlashEntries(this.commandItems, cmdCtx.query);
        if (filtered.length === 0) return null;
        return { items: filtered, prefix: cmdCtx.prefix };
      }
      return null;
    }

    const cmdArgCtx = extractCommandArgumentContext(cursorLine, textBeforeCursor);
    if (cmdArgCtx) {
      const argItems = this.getArgumentCompletions(
        cmdArgCtx.commandName,
        cmdArgCtx.argumentText,
        this.sources,
      );
      if (argItems && argItems.length > 0) {
        return { items: argItems, prefix: cmdArgCtx.argumentText };
      }
    }

    const skillCtx = extractSkillTriggerContext(textBeforeCursor);
    if (skillCtx) {
      if (this.skillItems.length > 0) {
        const filtered = this.filterSlashEntries(this.skillItems, skillCtx.query);
        if (filtered.length > 0) {
          return { items: filtered, prefix: skillCtx.prefix };
        }
      }
      return null;
    }

    const atFilePrefix = extractAtFileTriggerContext(textBeforeCursor);
    const atRoleCtx = extractAtRoleTriggerContext(textBeforeCursor);
    if (atRoleCtx) {
      const matchedRoles = this.filterSlashEntries(this.roleItems, atRoleCtx.query);
      const innerRes = atFilePrefix
        ? await this.inner.getSuggestions(lines, cursorLine, cursorCol, options)
        : null;
      if (matchedRoles.length > 0) {
        const fileItems = innerRes?.prefix === atRoleCtx.prefix ? innerRes.items : [];
        return {
          items: [...matchedRoles, ...fileItems],
          prefix: atRoleCtx.prefix,
        };
      }
      return innerRes;
    }

    if (atFilePrefix) {
      return this.inner.getSuggestions(lines, cursorLine, cursorCol, options);
    }

    if (!options.force) {
      return null;
    }

    if (!extractExplicitPathTriggerContext(textBeforeCursor)) {
      return null;
    }

    return this.inner.getSuggestions(lines, cursorLine, cursorCol, options);
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    if (isCommandAutocompleteItem(item)) {
      const currentLine = lines[cursorLine] ?? '';
      const startCol = Math.max(0, cursorCol - prefix.length);
      const beforePrefix = currentLine.slice(0, startCol);
      const afterCursor = currentLine.slice(cursorCol);
      const token = `${COMMAND_INVOKE_PREFIX}${item.value}`;
      const hasFollowingSpace = afterCursor.startsWith(' ');
      const inserted = hasFollowingSpace ? token : `${token} `;
      const newLine = `${beforePrefix}${inserted}${afterCursor}`;
      const newLines = [...lines];
      newLines[cursorLine] = newLine;
      return {
        lines: newLines,
        cursorLine,
        cursorCol: beforePrefix.length + token.length + 1,
      };
    }

    if (isSkillAutocompleteItem(item)) {
      const currentLine = lines[cursorLine] ?? '';
      const startCol = Math.max(0, cursorCol - prefix.length);
      const beforePrefix = currentLine.slice(0, startCol);
      const afterCursor = currentLine.slice(cursorCol);
      const token = `${SKILL_INVOKE_PREFIX}${item.skillName}`;
      const hasFollowingSpace = afterCursor.startsWith(' ');
      const inserted = hasFollowingSpace ? token : `${token} `;
      const newLine = `${beforePrefix}${inserted}${afterCursor}`;
      const newLines = [...lines];
      newLines[cursorLine] = newLine;
      return {
        lines: newLines,
        cursorLine,
        cursorCol: beforePrefix.length + token.length + 1,
      };
    }

    if (isRoleAutocompleteItem(item)) {
      const currentLine = lines[cursorLine] ?? '';
      const startCol = Math.max(0, cursorCol - prefix.length);
      const beforePrefix = currentLine.slice(0, startCol);
      const afterCursor = currentLine.slice(cursorCol);
      const token = `@${item.roleId}`;
      const hasFollowingSpace = afterCursor.startsWith(' ');
      const inserted = hasFollowingSpace ? token : `${token} `;
      const newLine = `${beforePrefix}${inserted}${afterCursor}`;
      const newLines = [...lines];
      newLines[cursorLine] = newLine;
      return {
        lines: newLines,
        cursorLine,
        cursorCol: beforePrefix.length + token.length + 1,
      };
    }

    const currentLine = lines[cursorLine] ?? '';
    const textBeforeCursor = currentLine.slice(0, cursorCol);
    const cmdArgCtx = extractCommandArgumentContext(cursorLine, textBeforeCursor);
    if (cmdArgCtx && prefix === cmdArgCtx.argumentText && !prefix.startsWith('@')) {
      const startCol = Math.max(0, cursorCol - prefix.length);
      const beforePrefix = currentLine.slice(0, startCol);
      const afterCursor = currentLine.slice(cursorCol);
      const newLine = `${beforePrefix}${item.value}${afterCursor}`;
      const newLines = [...lines];
      newLines[cursorLine] = newLine;
      return {
        lines: newLines,
        cursorLine,
        cursorCol: beforePrefix.length + item.value.length,
      };
    }

    return this.inner.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
  }

  shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
    const currentLine = lines[cursorLine] ?? '';
    const textBeforeCursor = currentLine.slice(0, cursorCol);
    const cmdCtx = extractCommandTriggerContext(cursorLine, textBeforeCursor);
    if (cmdCtx) {
      return cmdCtx.atLineStart && this.filterSlashEntries(this.commandItems, cmdCtx.query).length > 0;
    }
    const cmdArgCtx = extractCommandArgumentContext(cursorLine, textBeforeCursor);
    if (cmdArgCtx) {
      const argItems = this.getArgumentCompletions(
        cmdArgCtx.commandName,
        cmdArgCtx.argumentText,
        this.sources,
      );
      if (argItems && argItems.length > 0) {
        return true;
      }
    }
    const skillCtx = extractSkillTriggerContext(textBeforeCursor);
    if (skillCtx) {
      return (
        this.skillItems.length > 0 &&
        this.filterSlashEntries(this.skillItems, skillCtx.query).length > 0
      );
    }
    if (extractAtRoleTriggerContext(textBeforeCursor)) {
      return true;
    }
    if (extractAtFileTriggerContext(textBeforeCursor)) {
      return true;
    }
    return extractExplicitPathTriggerContext(textBeforeCursor) !== null;
  }

  getSkillCount(): number {
    return this.sources.skills?.length ?? 0;
  }
}

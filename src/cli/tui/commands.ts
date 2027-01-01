import fs from 'node:fs';
import os from 'node:os';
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
import {
  filterByWeightedFields,
  scoreWeightedFields,
} from '../../domain/fuzzy-search.js';
import {
  searchWorkSessionCandidates,
  type WorkSessionSearchCandidate,
} from '../../domain/work-session-search.js';
import {
  formatPostCompletionActionsCommand,
  parsePostCompletionActions,
  parseSessionStyleStrict,
  parseTaskComplexityStrict,
  parseWorkSessionPhaseGateStrict,
  parseWorkSessionPresetStrict,
  parseWorkSessionVerificationModeStrict,
  WORK_SESSION_LAUNCH_PRESETS,
  WORK_SESSION_STATUSES,
  type SessionQuickAction,
  type WorkSessionPolicyPatch,
} from '../../domain/types.js';
import type { AgentMode } from '../../plugins/types.js';
import {
  getLocalizedWorkSessionPresetDescription,
  isWorkSessionLaunchPresetCommand,
} from '../../domain/work-session-presets.js';
import {
  normalizeAutoRoutedSlashCommand,
  ORC_CONFIG_SECTIONS,
} from '../../domain/orc-command.js';
import {
  QUICK_PROMPT_PREFIX,
  type QuickPromptItem,
} from '../../domain/quick-prompts.js';
import {
  SETTING_CONVERGED_COMMANDS,
  SETTING_SUBCOMMANDS,
} from '../../domain/setting-command.js';
import { hasMessageKey, t } from '../../i18n/index.js';

export function localizeCommandGroup(group: OrcCommandMeta['group']): string {
  const key = `cmd.group.${group}`;
  return hasMessageKey(key) ? t(key) : group;
}

export function localizeOrcCommandDescription(cmd: OrcCommandMeta): string {
  if (isWorkSessionLaunchPresetCommand(cmd.name)) {
    return getLocalizedWorkSessionPresetDescription(cmd.name);
  }
  const key = `cmd.desc.${cmd.name}`;
  return hasMessageKey(key) ? t(key) : cmd.description;
}

export function localizeSessionShorthandDescription(cmd: SessionContextShorthandMeta): string {
  const key = `cmd.short.${cmd.name}`;
  return hasMessageKey(key) ? t(key) : cmd.description;
}

export const COMMAND_INVOKE_PREFIX = '$';
export { QUICK_PROMPT_PREFIX };

export interface OrcCommandMeta {
  readonly name: string;
  readonly group: 'Mode' | 'Workspace' | 'Task' | 'Agent' | 'System';
  readonly argumentHint?: string;
  readonly description: string;
  /** When set, command only appears in `$` autocomplete in these modes (still callable directly). */
  readonly contextualModes?: readonly AgentMode[];
}

export interface OrcAutocompleteItem extends AutocompleteItem {
  readonly kind?: 'command' | 'prompt' | 'acp' | 'skill' | 'role' | 'quick-prompt';
  readonly skillName?: string;
  readonly roleId?: RoleId;
  readonly searchText?: string;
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

export function isQuickPromptAutocompleteItem(
  item: AutocompleteItem | null | undefined,
): item is OrcAutocompleteItem & { readonly kind: 'quick-prompt' } {
  return Boolean(
    item &&
      'kind' in item &&
      (item as OrcAutocompleteItem).kind === 'quick-prompt',
  );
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

const AT_FILE_FALLBACK_MAX_WALK = 400;
const AT_FILE_FALLBACK_MAX_RESULTS = 20;
const AT_FILE_FALLBACK_SKIP_DIRS = new Set(['.git', 'node_modules']);

function toPosixPath(value: string): string {
  return value.replace(/\\/gu, '/');
}

function scoreAtFileEntry(filePath: string, query: string, isDirectory: boolean): number {
  const fileName = path.basename(filePath);
  const lowerFileName = fileName.toLowerCase();
  const lowerQuery = query.toLowerCase();
  let score = 0;
  if (!query) {
    score = 1;
  } else if (lowerFileName === lowerQuery) {
    score = 100;
  } else if (lowerFileName.startsWith(lowerQuery)) {
    score = 80;
  } else if (lowerFileName.includes(lowerQuery)) {
    score = 50;
  } else if (filePath.toLowerCase().includes(lowerQuery)) {
    score = 30;
  }
  if (isDirectory && score > 0) score += 10;
  return score;
}

function buildAtFileCompletionValue(
  displayPath: string,
  isDirectory: boolean,
  isQuotedPrefix: boolean,
): string {
  const pathValue = isDirectory ? `${displayPath}/` : displayPath;
  if (isQuotedPrefix || pathValue.includes(' ')) {
    return `@"${pathValue}"`;
  }
  return `@${pathValue}`;
}

function parseAtFilePrefix(atPrefix: string): { rawQuery: string; isQuotedPrefix: boolean } {
  if (atPrefix.startsWith('@"')) {
    return { rawQuery: atPrefix.slice(2), isQuotedPrefix: true };
  }
  if (atPrefix.startsWith('@')) {
    return { rawQuery: atPrefix.slice(1), isQuotedPrefix: false };
  }
  return { rawQuery: atPrefix, isQuotedPrefix: false };
}

function expandHomePath(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) {
    const expanded = path.join(os.homedir(), input.slice(2));
    return input.endsWith('/') && !expanded.endsWith('/') ? `${expanded}/` : expanded;
  }
  return input;
}

function resolveAtFileWalkRoot(
  cwd: string,
  rawQuery: string,
): { baseDir: string; query: string; displayBase: string } | null {
  const normalizedQuery = toPosixPath(rawQuery);
  const slashIndex = normalizedQuery.lastIndexOf('/');
  if (slashIndex === -1) {
    return { baseDir: cwd, query: rawQuery, displayBase: '' };
  }

  const displayBase = normalizedQuery.slice(0, slashIndex + 1);
  const query = normalizedQuery.slice(slashIndex + 1);
  let baseDir: string;
  if (displayBase.startsWith('~/')) {
    baseDir = expandHomePath(displayBase);
  } else if (displayBase.startsWith('/')) {
    baseDir = displayBase;
  } else {
    baseDir = path.join(cwd, displayBase);
  }

  try {
    if (!fs.statSync(baseDir).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }
  return { baseDir, query, displayBase };
}

async function walkAtFileEntries(
  baseDir: string,
  signal: AbortSignal,
): Promise<Array<{ path: string; isDirectory: boolean }>> {
  const results: Array<{ path: string; isDirectory: boolean }> = [];
  const queue: string[] = [''];

  while (queue.length > 0 && results.length < AT_FILE_FALLBACK_MAX_WALK) {
    if (signal.aborted) return results;
    const rel = queue.shift() ?? '';
    const abs = rel ? path.join(baseDir, rel) : baseDir;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(abs, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (signal.aborted) return results;
      if (entry.name === '.git') continue;

      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      let isDirectory = entry.isDirectory();
      if (!isDirectory && entry.isSymbolicLink()) {
        try {
          isDirectory = (await fs.promises.stat(path.join(abs, entry.name))).isDirectory();
        } catch {
          isDirectory = false;
        }
      }

      results.push({ path: toPosixPath(childRel), isDirectory });
      if (entry.isDirectory() && !AT_FILE_FALLBACK_SKIP_DIRS.has(entry.name)) {
        queue.push(childRel);
      }
      if (results.length >= AT_FILE_FALLBACK_MAX_WALK) break;
    }
  }

  return results;
}

/**
 * pi-tui 的 `@file` 模糊搜索依赖可选的 `fd`/`fdfind`。
 * CI 与多数用户环境没有该二进制时，回退到 Node 目录遍历，保证 `@README` / `@src/` 仍可用。
 */
async function listAtFileSuggestionsFallback(
  cwd: string,
  atPrefix: string,
  signal: AbortSignal,
): Promise<AutocompleteSuggestions | null> {
  if (signal.aborted) return null;
  const { rawQuery, isQuotedPrefix } = parseAtFilePrefix(atPrefix);
  const scoped = resolveAtFileWalkRoot(cwd, rawQuery);
  if (!scoped) return null;

  const entries = await walkAtFileEntries(scoped.baseDir, signal);
  if (signal.aborted) return null;

  const scored = entries
    .map((entry) => ({
      ...entry,
      score: scoreAtFileEntry(entry.path, scoped.query, entry.isDirectory),
    }))
    .filter((entry) => entry.score > 0);
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  const items: AutocompleteItem[] = [];
  for (const entry of scored.slice(0, AT_FILE_FALLBACK_MAX_RESULTS)) {
    const displayPath = scoped.displayBase
      ? `${toPosixPath(scoped.displayBase)}${entry.path}`
      : entry.path;
    const entryName = path.basename(entry.path);
    items.push({
      value: buildAtFileCompletionValue(displayPath, entry.isDirectory, isQuotedPrefix),
      label: `${entryName}${entry.isDirectory ? '/' : ''}`,
      description: displayPath,
    });
  }

  if (items.length === 0) return null;
  return { items, prefix: atPrefix };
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

export interface QuickPromptTriggerContext {
  readonly prefix: string; // includes leading '%', e.g. '%why' or '%'
  readonly query: string; // text after '%', e.g. 'why' or ''
  readonly atLineStart: boolean;
}

/**
 * Extracts a `%` quick prompt completion trigger right before cursor.
 * Matches at start-of-line (aligned with `$`), excluding `%%` and `%<digit>` (e.g. `%100`).
 */
export function extractQuickPromptTriggerContext(
  cursorLine: number,
  textBeforeCursor: string,
): QuickPromptTriggerContext | null {
  const match = /(?:^|[\s(（])(%[^\s%/()（）]*)$/u.exec(textBeforeCursor);
  if (!match?.[1]) return null;
  const prefix = match[1];
  const query = prefix.slice(QUICK_PROMPT_PREFIX.length);
  if (query.length > 0 && /^\d/u.test(query)) return null;
  const tokenStart = textBeforeCursor.length - prefix.length;
  const beforeToken = textBeforeCursor.slice(0, tokenStart);
  if (beforeToken.endsWith(QUICK_PROMPT_PREFIX)) return null;
  const atLineStart = cursorLine === 0 && beforeToken.trim() === '';
  return {
    prefix,
    query,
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
 * Single-responsibility v0.2 built-in command catalog (triggered via `$` at line start):
 * - Layer 1 (Main): $orc <prompt> (direct Main chat), $main, $new, $back
 * - Layer 2 (Session): plain input (default background WorkSession), $session, $ship/$fix/$shape/$epic/$research, $inbox, $do, $digest, $worktree, $board, $sidebar
 * - Layer 3 (Task): $task (checklist & DAG workers), plus contextual $plan/$revise/$approve/$split/$assign/$run/$attach/$done/$retry/$logs
 * - Agent & System: $agent, $model, $preset, $role, $council, $review, $provider, $think, $permission, $output, $lang, $orc, $context, $prompt, $doctor, $expand, $clear, $help, $exit
 */
export const ORC_SLASH_COMMANDS: readonly OrcCommandMeta[] = [
  // Layer 1 Main & Boards
  { name: 'board', group: 'Mode', argumentHint: '[sessions|tasks|archive]', description: 'Open interactive Sessions / Tasks & Workers / Archive board' },
  { name: 'sidebar', group: 'Mode', argumentHint: '[show|hide|toggle|focus|search|clear]', description: 'Show, hide, focus, or search the right Sessions Sidebar (Ctrl+T / Ctrl+R / /)' },

  // Workspace, Layer 2 Sessions & Layer 3 Tasks
  { name: 'domain', group: 'Workspace', argumentHint: '[list|show [slug]|use <slug>|new <slug> [name]|rename <oldSlug> <newSlug> [--name <name>]|delete <slug>]', description: 'Switch, inspect, create, rename, or delete isolated domains and their policies' },
  { name: 'session', group: 'Workspace', argumentHint: '[list|show|wrapup [query]|use [query]|exit|new|run|pause|resume|reply|complete|ack|inbox|digest|archive|unarchive|archives|cancel|rename|policy|status]', description: 'Manage, switch, run, reply, complete, digest, archive, pause, resume, inspect wrapups, or cancel work sessions' },
  { name: 'new', group: 'Workspace', argumentHint: '[title]', description: 'Start a fresh single-active Main conversation history' },
  { name: 'task', group: 'Workspace', argumentHint: '[list|add|new|start [--bg] <title> [:: <objective>]|run [<key>] [--bg]|insert|skip|wave|done <key>|assign <key> <spec>|retry <key>|attach <key>|rm <key>]', description: 'Manage hierarchical tasks & executable DAG subtasks inside the active work session' },
  { name: 'worktree', group: 'Workspace', argumentHint: '[status [session]|list|create [session] [--base <ref>]|clean [session] [--force]|prune|on|off]', description: 'Inspect, create, clean, prune, or toggle default Git worktree isolation for work sessions' },
  { name: 'do', group: 'Workspace', argumentHint: '[<sessionCode>] [<actionId|1,2|prompt>]', description: 'Quickly dispose of a pending work session report from Main (supports multi-select 1,2 & picker)' },
  { name: 'inbox', group: 'Workspace', description: 'Open Session Inbox to review structured summaries & dispose of finished background sessions (Ctrl+N)' },
  { name: 'digest', group: 'Workspace', argumentHint: '[<sessionCode|all>] [:: <note>]', description: 'Digest pending background work session report(s) into Main (queues if busy)' },
  { name: 'back', group: 'Workspace', description: 'Exit task-worker takeover or return to single-active Main session (Ctrl+X)' },

  // Agent & Runtime
  { name: 'agent', group: 'Agent', argumentHint: '[<preset>|native|pi|<acpId>|list|discover|probe]', description: 'Switch active agent or preset, list harnesses, discover ACP or probe health' },
  { name: 'model', group: 'Agent', argumentHint: '[all|refresh|<modelId>]', description: 'Select model & reasoning effort for the active agent' },
  { name: 'preset', group: 'Agent', argumentHint: '[list|use <id>|save <id>|add <id> <spec> [--effort <level>]|remove <id>|move <id> <pos>|next]', description: 'Manage or cycle agent+model+effort presets (Shift+Tab)' },
  { name: 'role', group: 'Agent', argumentHint: '[list|set <role> <preset|spec|inherit>|reset <role|all>|council ...]', description: 'Inspect or configure the 8 specialist roles & Council seats (presets or harness+model)' },
  { name: 'usage', group: 'Agent', argumentHint: '[all|agents|providers|local|<id>] [--all] [--used] [--refresh]', description: 'Inspect provider & ACP agent quota/usage and local token stats' },
  { name: 'council', group: 'Agent', argumentHint: '<question>', description: 'Ask all Council seats in parallel and synthesize one consensus verdict (@council)' },
  { name: 'review', group: 'Task', argumentHint: '[uncommitted|branch|commit <sha>|range <a..b>|inspect|probe|prefs] [--engine builtin|acp] [--agent <spec>] [--save]', description: 'Run read-only code review (builtin way2cr or ACP native review)' },
  { name: 'wrap', group: 'Task', argumentHint: '[check|memory|skill|orc|better|mb|all|config|quick <on|off>|repo <owner/repo|none>|hook ...] [<sessionCode>] [:: <note>]', description: 'Run unified 3-in-1 closeout (knowledge + skill + orc GitHub issue), sub-tracks, or configure wrap settings' },
  { name: 'think', group: 'Agent', argumentHint: '[off|minimal|low|medium|high|xhigh|max]', description: 'Set or cycle reasoning effort' },

  // Quick WorkSession Launch Presets (all modes — non-blocking background dispatch)
  ...WORK_SESSION_LAUNCH_PRESETS.map(
    (preset): OrcCommandMeta => ({
      name: preset.command,
      group: 'Task',
      argumentHint: preset.argumentHint,
      description: preset.description,
    }),
  ),

  // Contextual WorkSession / TaskWorker overrides
  { name: 'subtask', group: 'Task', argumentHint: '[--bg|--no-run] [--role <r>|--agent <spec>] [--after <keys>] [--parent <key>] <title> [:: <objective>]', description: 'Manually create an executable subtask in the active work session and run it immediately', contextualModes: ['work_session'] },
  { name: 'plan', group: 'Task', argumentHint: '[show]', description: 'Generate or review 4-section plan (Ctrl+P)', contextualModes: ['work_session'] },
  { name: 'revise', group: 'Task', argumentHint: '<feedback>', description: 'Revise current plan into next version', contextualModes: ['work_session'] },
  { name: 'approve', group: 'Task', description: 'Approve active plan version', contextualModes: ['work_session'] },
  { name: 'split', group: 'Task', description: 'Split approved plan into a validated session task DAG', contextualModes: ['work_session'] },
  { name: 'assign', group: 'Task', argumentHint: '[<key> <kind:id[@model]|role:<r>|inherit>]', description: 'Bind distinct Agent + Model Worker to a session task', contextualModes: ['work_session'] },
  { name: 'run', group: 'Task', argumentHint: '[<key>] [--bg] [concurrency]', description: 'Execute a specific subtask or remaining runnable subtask DAG (--bg for background)', contextualModes: ['work_session'] },
  { name: 'attach', group: 'Task', argumentHint: '[<key>]', description: 'Take over a session task worker directly', contextualModes: ['work_session', 'task_worker'] },
  { name: 'done', group: 'Task', argumentHint: '[summary]', description: 'Mark attached session task completed and return', contextualModes: ['task_worker'] },
  { name: 'retry', group: 'Task', argumentHint: '<key> [kind:id[@model]]', description: 'Retry a failed session task (optionally switching Worker)', contextualModes: ['work_session'] },
  { name: 'logs', group: 'Task', argumentHint: '[key]', description: 'Inspect run logs and recorded events', contextualModes: ['work_session', 'task_worker'] },

  // Workspace & System
  { name: 'setting', group: 'System', argumentHint: '[show|about|main|role|preset|provider|decision|kb|mcp|hook|skill|permission|delivery|output|lang|context|worktree|review|wrap]', description: 'Open Settings Hub or configure Main, roles, presets, providers, decision, KB, MCP, hooks, skills, permissions, delivery, output, language & context' },
  { name: 'orc', group: 'System', argumentHint: '<prompt> | init [--no-gitignore] | config', description: 'Chat directly in Main session, init workspace (.tmp/.worktrees), or inspect/manage orc config' },
  { name: 'prompt', group: 'System', argumentHint: '[template] [args]', description: 'Expand a custom prompt template from .orc/prompts/' },
  { name: 'qp', group: 'System', argumentHint: '[list|show <name>|add|set <name> [--desc "..."] <content>|rm|reset <name>]', description: 'Manage custom quick prompts triggered via %<name>' },
  { name: 'doctor', group: 'System', argumentHint: '[evolve [--offline] [--out <file>] [focus] | history | show [1|id]]', description: 'Run static health diagnostics or context-based self-evolution exploration saved to file' },
  { name: 'audit', group: 'System', argumentHint: '[list|show <id> [--raw]|diff <id>|rollback <id> [--batch] [--dry-run] [--force]|prune]', description: 'Inspect configuration audit history, diffs, and rollback changes' },
  { name: 'issue', group: 'System', argumentHint: '<description> | list | show [1|id] | errors | path', description: 'Record a problem or unexpected behavior snapshot to ~/.orc/logs/ or inspect issue & runtime error logs' },
  { name: 'expand', group: 'System', description: 'Toggle collapsed thinking, tool cards & session task tree (Ctrl+O)' },
  { name: 'clear', group: 'System', description: 'Clear visible message feed (keeps persisted history)' },
  { name: 'help', group: 'System', description: 'Show keyboard shortcuts & command reference' },
  { name: 'exit', group: 'System', description: 'Quit orc' },
];

export const BUILT_IN_COMMAND_ALIASES: readonly string[] = [
  'quit',
  'settings',
  ...SETTING_CONVERGED_COMMANDS,
  'mcp',
  'hook',
  'skill',
  'roles',
  'presets',
  'perm',
  'bug',
  'discover',
  'senv',
  'engine',
  'agents',
  'probe',
  'quick-prompt',
];

export const BUILT_IN_COMMAND_NAME_SET: ReadonlySet<string> = new Set([
  ...ORC_SLASH_COMMANDS.map((c) => c.name.toLowerCase()),
  ...BUILT_IN_COMMAND_ALIASES,
]);

export type SessionContextShorthandName =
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

export interface SessionContextShorthandMeta extends OrcCommandMeta {
  readonly name: SessionContextShorthandName;
  readonly group: 'Task';
}

/**
 * Current-session shorthand commands surfaced directly as `$<command>` (omitting `$session`)
 * ONLY inside a WorkSession context (focused `activeWorkSession` in TUI/REPL or selected
 * handoff in Session Inbox).
 */
export const SESSION_CONTEXT_SHORTHAND_COMMANDS: readonly SessionContextShorthandMeta[] = [
  { name: 'archive', group: 'Task', argumentHint: '[reason]', description: 'Archive current work session (move to 3.Archive)' },
  { name: 'pause', group: 'Task', argumentHint: '[reason]', description: 'Pause current work session and save checkpoint' },
  { name: 'resume', group: 'Task', argumentHint: '[--retry-failed] [:: <note>]', description: 'Resume current work session from breakpoint' },
  { name: 'complete', group: 'Task', argumentHint: '[summary]', description: 'Complete current work session directly' },
  { name: 'cancel', group: 'Task', argumentHint: '[reason]', description: 'Cancel current work session (keep history)' },
  { name: 'rename', group: 'Task', argumentHint: '<new title>', description: 'Rename current work session' },
  { name: 'show', group: 'Task', description: 'Show current work session overview & history' },
  { name: 'policy', group: 'Task', argumentHint: '<style=...|preset=...|gate=...|verify=...|worktree=...> [reason]', description: 'Adjust current work session policy mid-flight' },
  { name: 'status', group: 'Task', argumentHint: '<nextStatus> [reason]', description: 'Transition current work session through 7-state machine' },
  { name: 'ack', group: 'Task', description: 'Mark current work session pending handoff read/dismissed' },
];

export const SESSION_CONTEXT_SHORTHAND_NAME_SET: ReadonlySet<string> = new Set(
  SESSION_CONTEXT_SHORTHAND_COMMANDS.map((c) => c.name),
);

export function isSessionContextShorthandCommand(name: string): name is SessionContextShorthandName {
  return SESSION_CONTEXT_SHORTHAND_NAME_SET.has(name);
}

export interface ParsedSessionContextResumeArgs {
  readonly resetFailed: boolean;
  readonly prompt?: string;
}

export function parseSessionContextResumeArgs(rawArg: string): ParsedSessionContextResumeArgs {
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

export function parseWorkSessionPolicyArguments(rawArg: string): {
  readonly patch: WorkSessionPolicyPatch;
  readonly reason?: string;
} {
  const tokens = rawArg.trim().split(/\s+/u).filter(Boolean);
  const patch: Record<string, unknown> = {};
  const reasonParts: string[] = [];
  for (const tok of tokens) {
    if (tok === 'sage' || tok === 'orchestrator') {
      patch['style'] = parseSessionStyleStrict(tok);
    } else if (tok.startsWith('style=')) {
      patch['style'] = parseSessionStyleStrict(tok.slice(6));
    } else if (tok.startsWith('preset=')) {
      const val = tok.slice(7).trim().toLowerCase();
      patch['preset'] = val === 'none' || val === 'clear' ? null : parseWorkSessionPresetStrict(val);
    } else if (tok.startsWith('complexity=')) {
      const val = tok.slice(11).trim().toLowerCase();
      patch['complexity'] =
        val === 'none' || val === 'clear' ? null : parseTaskComplexityStrict(val);
    } else if (tok.startsWith('gate=')) {
      patch['phaseGate'] = parseWorkSessionPhaseGateStrict(tok.slice(5));
    } else if (tok.startsWith('verify=')) {
      patch['verificationMode'] = parseWorkSessionVerificationModeStrict(tok.slice(7));
    } else if (tok.startsWith('worktree=')) {
      const val = tok.slice(9).trim().toLowerCase();
      if (val === 'off' || val === 'false' || val === '0') patch['noWorktree'] = true;
      else if (val === 'on' || val === 'true' || val === '1') patch['noWorktree'] = false;
      else throw new Error(`Invalid worktree value '${val}'. Expected on or off.`);
    } else {
      reasonParts.push(tok);
    }
  }
  const reason = reasonParts.join(' ').trim() || undefined;
  return {
    patch: patch as WorkSessionPolicyPatch,
    ...(reason ? { reason } : {}),
  };
}

export interface WorkSessionCompletionMeta extends WorkSessionSearchCandidate {
  readonly code: string;
  readonly title: string;
  readonly status: string;
  readonly style?: string;
  readonly goal?: string;
  readonly isActive?: boolean;
  readonly isRunningBg?: boolean;
  readonly isArchived?: boolean;
}

export interface PendingQuickDispositionSource {
  readonly handoffId: string;
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly actions: readonly SessionQuickAction[];
}

export interface ActiveWorkSessionCompletionContext {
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
  readonly activeWorkSession?: ActiveWorkSessionCompletionContext;
  readonly promptTemplates: readonly PromptTemplate[];
  readonly quickPrompts?: readonly QuickPromptItem[];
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
  readonly sessionCodes: readonly string[];
  readonly workSessions?: readonly WorkSessionCompletionMeta[];
  readonly archivedWorkSessions?: readonly WorkSessionCompletionMeta[];
  readonly pendingQuickDispositions?: readonly PendingQuickDispositionSource[];
  readonly inboxSelectedHandoff?: PendingQuickDispositionSource;
  readonly taskKeys: readonly string[];
  readonly providerIds: readonly string[];
  readonly acpAgentIds?: readonly string[];
}

const INBOX_ALLOWED_GLOBAL_COMMANDS = new Set([
  'orc',
  'setting',
  'session',
  'board',
  'sidebar',
  'digest',
  'wrap',
  'think',
  'model',
  'agent',
  'usage',
  'prompt',
  'qp',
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

function scoreSlashEntry(
  name: string,
  description: string,
  query: string,
  priorityBoost = 0,
): number {
  const trimmed = query.trim();
  if (!trimmed) return 100 + priorityBoost;
  const score = scoreWeightedFields(
    [
      { text: name, weight: 1.0, allowBoundaryAcronym: true },
      { text: description, weight: 0.55, allowBoundaryAcronym: false },
    ],
    trimmed,
  );
  return score === null ? -1 : score + priorityBoost;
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
  private fdPath: string | null = null;
  private commandItems: OrcAutocompleteItem[] = [];
  private commandNameSet = new Set<string>();
  private quickPromptItems: OrcAutocompleteItem[] = [];
  private quickPromptNameSet = new Set<string>();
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

  setQuickPrompts(items: readonly QuickPromptItem[]): void {
    this.sources = {
      ...this.sources,
      quickPrompts: items,
    };
    this.applyQuickPrompts(items);
  }

  private applyQuickPrompts(items: readonly QuickPromptItem[]): void {
    const built: OrcAutocompleteItem[] = [];
    const names = new Set<string>();
    for (const item of items) {
      const normalized = item.name.trim().toLowerCase();
      if (!normalized || names.has(normalized)) continue;
      names.add(normalized);
      const tag = item.overridesBuiltin
        ? '[Custom*]'
        : item.source === 'custom'
          ? '[Custom]'
          : '[Builtin]';
      const compactContent = item.content.replace(/\s+/gu, ' ').trim();
      const preview =
        compactContent.length > 48 ? `${compactContent.slice(0, 47)}…` : compactContent;
      const descPart = item.description?.trim();
      const description = descPart ? `${tag} ${descPart} — ${preview}` : `${tag} ${preview}`;
      built.push({
        value: normalized,
        label: `${QUICK_PROMPT_PREFIX}${normalized}`,
        description,
        searchText: compactContent,
        kind: 'quick-prompt',
        autoSubmitOnConfirm: true,
      });
    }
    this.quickPromptItems = built;
    this.quickPromptNameSet = names;
  }

  private buildProvider(sources: DynamicCompletionSources): CombinedAutocompleteProvider {
    const mode: AgentMode = sources.activeMode ?? 'main';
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
            description: t('cmd.inbox.quickPrefix', { code: selected.sessionCode, desc: descText }),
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
        for (const cmd of SESSION_CONTEXT_SHORTHAND_COMMANDS) {
          if (seenNames.has(cmd.name)) continue;
          seenNames.add(cmd.name);
          const desc = t('cmd.inbox.currentTaskPrefix', {
            code: selected.sessionCode,
            desc: localizeSessionShorthandDescription(cmd),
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
      if (sources.activeWorkSession) {
        const activeCode = sources.activeWorkSession.code;
        for (const cmd of SESSION_CONTEXT_SHORTHAND_COMMANDS) {
          if (seenNames.has(cmd.name)) continue;
          seenNames.add(cmd.name);
          const desc = t('cmd.inbox.currentTaskPrefix', {
            code: activeCode,
            desc: localizeSessionShorthandDescription(cmd),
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

    // Specialist roles (`@council`, `@explorer`, `@oracle`, `@reviewer`, `@designer`, `@fixer`, `@helper`, `@orchestrator`)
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
    const nextCommandNames = new Set(slashItems.map((item) => item.value.toLowerCase()));
    if (!isInbox) {
      for (const name of BUILT_IN_COMMAND_NAME_SET) {
        nextCommandNames.add(name);
      }
    }
    this.commandNameSet = nextCommandNames;
    this.applyQuickPrompts(sources.quickPrompts ?? []);
    // Pass empty command list to CombinedAutocompleteProvider so pi-tui does not hijack `/`
    // for built-in commands; inner provider is reserved exclusively for `@file` and explicit Tab path lookup.
    this.fdPath = sources.fdPath !== undefined ? sources.fdPath : resolveDefaultFdPath();
    return new CombinedAutocompleteProvider([], sources.cwd, this.fdPath);
  }

  private async getAtFileSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
    atFilePrefix: string,
  ): Promise<AutocompleteSuggestions | null> {
    if (this.fdPath) {
      return this.inner.getSuggestions(lines, cursorLine, cursorCol, options);
    }
    return listAtFileSuggestionsFallback(this.sources.cwd, atFilePrefix, options.signal);
  }

  private filterSlashEntries(
    entries: readonly OrcAutocompleteItem[],
    query: string,
  ): OrcAutocompleteItem[] {
    if (!query) return [...entries];
    const scored: Array<{ item: OrcAutocompleteItem; score: number; order: number }> = [];
    entries.forEach((item, idx) => {
      const boost = item.kind === 'skill' && item.description?.startsWith('[Skill:project]') ? 50 : 0;
      const combinedDesc = item.searchText
        ? `${item.description ?? ''} ${item.searchText}`
        : (item.description ?? '');
      const score = scoreSlashEntry(item.value, combinedDesc, query, boost);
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
    const filterItems = <T extends AutocompleteItem>(
      items: readonly T[],
      options?: {
        readonly searchDescription?: boolean;
        readonly query?: string;
        readonly singleToken?: boolean;
      },
    ): T[] | null => {
      const rawQuery = options?.query ?? argPrefix;
      const q = rawQuery.trim();
      if (!q) return items.length > 0 ? [...items] : null;
      const hasTrailingSpace = /\s$/u.test(rawQuery);
      if (hasTrailingSpace && options?.singleToken) {
        return null;
      }
      const qTokenCount = q.split(/\s+/u).filter(Boolean).length;
      // When the user types a trailing space after completing a candidate token, only keep
      // multi-segment items with remaining arguments (e.g. `think ` -> `think low`,
      // `evolve ` -> `evolve --offline`, `s1 ` -> `S-1 1`) so completed args dismiss the popup.
      const pool = hasTrailingSpace
        ? items.filter((item) => item.value.trim().split(/\s+/u).filter(Boolean).length > qTokenCount)
        : items;
      if (pool.length === 0) return null;
      const matched = filterByWeightedFields(pool, q, (item) => [
        { text: item.value, weight: 1.0, allowBoundaryAcronym: true },
        { text: item.label, weight: 0.98, allowBoundaryAcronym: true },
        ...(options?.searchDescription && item.description
          ? [{ text: item.description, weight: 0.55, allowBoundaryAcronym: false }]
          : []),
      ]);
      return matched.length > 0 ? matched : null;
    };

    if (cmdName === 'qp' || cmdName === 'quick-prompt') {
      const qpItems = sources.quickPrompts ?? [];
      const subMatch = /^([a-z-]+)\s+(.*)$/iu.exec(argPrefix);
      if (subMatch?.[1]) {
        const typedSub = subMatch[1].toLowerCase();
        const tail = subMatch[2] ?? '';
        if (typedSub === 'show' || typedSub === 'get') {
          return filterItems(
            qpItems.map(
              (item) =>
                ({
                  value: `${typedSub} ${item.name}`,
                  label: `${typedSub} ${item.name}`,
                  description: item.description ?? item.content.slice(0, 48),
                  autoSubmitOnConfirm: true,
                }) as OrcAutocompleteItem,
            ),
            { query: tail, searchDescription: true, singleToken: true },
          );
        }
        if (typedSub === 'add' || typedSub === 'set') {
          if (tail.includes(' ')) return null;
          return filterItems(
            qpItems.map((item) => ({
              value: `${typedSub} ${item.name} `,
              label: `${typedSub} ${item.name}`,
              description: item.description ?? item.content.slice(0, 48),
            })),
            { query: tail, searchDescription: true },
          );
        }
        if (
          typedSub === 'rm' ||
          typedSub === 'del' ||
          typedSub === 'delete' ||
          typedSub === 'unset' ||
          typedSub === 'reset'
        ) {
          const removable = qpItems.filter((item) => item.source === 'custom');
          return filterItems(
            removable.map(
              (item) =>
                ({
                  value: `${typedSub} ${item.name}`,
                  label: `${typedSub} ${item.name}`,
                  description: item.overridesBuiltin
                    ? 'Restore built-in default'
                    : (item.description ?? 'Remove custom quick prompt'),
                  autoSubmitOnConfirm: true,
                }) as OrcAutocompleteItem,
            ),
            { query: tail, searchDescription: true, singleToken: true },
          );
        }
        return null;
      }

      return filterItems(
        [
          {
            value: 'list',
            label: 'list',
            description: 'List all built-in and custom quick prompts',
            autoSubmitOnConfirm: true,
          },
          {
            value: 'show ',
            label: 'show <name>',
            description: 'Inspect full content of a quick prompt',
          },
          {
            value: 'add ',
            label: 'add <name> [--desc "..."] <content>',
            description: 'Add a new custom quick prompt',
          },
          {
            value: 'set ',
            label: 'set <name> [--desc "..."] <content>',
            description: 'Add or update a custom quick prompt (can override built-in)',
          },
          {
            value: 'rm ',
            label: 'rm <name>',
            description: 'Remove a custom quick prompt',
          },
          {
            value: 'reset ',
            label: 'reset <name>',
            description: 'Restore a customized built-in quick prompt to default',
          },
        ] as OrcAutocompleteItem[],
        { searchDescription: true },
      );
    }

    if (cmdName === 'setting' || cmdName === 'settings') {
      const subMatch = /^([a-z-]+)\s+(.*)$/iu.exec(argPrefix);
      if (subMatch?.[1]) {
        const typedSub = subMatch[1].toLowerCase();
        const tail = subMatch[2] ?? '';

        if (typedSub === 'show' || typedSub === 'status' || typedSub === 'config') {
          return filterItems(
            ORC_CONFIG_SECTIONS.map(
              (sec) =>
                ({
                  value: `${typedSub} ${sec}`,
                  label: `${typedSub} ${sec}`,
                  description: `Inspect orc ${sec} configuration`,
                  autoSubmitOnConfirm: true,
                }) as OrcAutocompleteItem,
            ),
            { query: tail, singleToken: true },
          );
        }

        if (typedSub === 'delivery') {
          return filterItems(
            [
              { value: `${typedSub} auto_local_confirm_remote`, label: `${typedSub} auto_local_confirm_remote`, description: t('cmd.arg.deliveryAutoLocal'), autoSubmitOnConfirm: true },
              { value: `${typedSub} confirm_all`, label: `${typedSub} confirm_all`, description: t('cmd.arg.deliveryConfirmAll'), autoSubmitOnConfirm: true },
            ],
            { query: tail, singleToken: true },
          );
        }

        if (typedSub === 'worktree') {
          return filterItems(
            [
              { value: `${typedSub} status`, label: `${typedSub} status`, description: t('cmd.arg.wtStatus') },
              { value: `${typedSub} on`, label: `${typedSub} on`, description: t('cmd.arg.wtOn') },
              { value: `${typedSub} off`, label: `${typedSub} off`, description: t('cmd.arg.wtOff') },
            ],
            { query: tail, singleToken: true },
          );
        }

        if (typedSub === 'review') {
          return filterItems(
            [
              { value: `${typedSub} show`, label: `${typedSub} show`, description: 'Show default code review preferences' },
              { value: `${typedSub} engine builtin`, label: `${typedSub} engine builtin`, description: 'Use built-in way2cr review engine by default' },
              { value: `${typedSub} engine acp`, label: `${typedSub} engine acp`, description: 'Use ACP native review engine by default' },
              { value: `${typedSub} engine clear`, label: `${typedSub} engine clear`, description: 'Reset default review engine to automatic selection' },
              { value: `${typedSub} save on`, label: `${typedSub} save on`, description: 'Auto-save code review reports by default' },
              { value: `${typedSub} save off`, label: `${typedSub} save off`, description: 'Do not auto-save code review reports by default' },
              { value: `${typedSub} reset`, label: `${typedSub} reset`, description: 'Reset all code review preferences to defaults' },
            ],
            { query: tail, searchDescription: true },
          );
        }

        if (typedSub === 'wrap') {
          const quickMatch = /^quick\s+(.*)$/iu.exec(tail);
          if (quickMatch) {
            return filterItems(
              [
                { value: `${typedSub} quick on`, label: `${typedSub} quick on`, description: 'Show post-completion wrap shortcuts in Done quick actions' },
                { value: `${typedSub} quick off`, label: `${typedSub} quick off`, description: 'Hide post-completion wrap shortcuts from Done quick actions' },
              ],
              { query: quickMatch[1] ?? '', singleToken: true },
            );
          }

          const repoMatch = /^repo\s+(.*)$/iu.exec(tail);
          if (repoMatch) {
            return filterItems(
              [
                { value: `${typedSub} repo sunzhenkai/orc`, label: `${typedSub} repo sunzhenkai/orc`, description: 'Submit orc improvement issues to sunzhenkai/orc' },
                { value: `${typedSub} repo none`, label: `${typedSub} repo none`, description: 'Disable remote GitHub submission (local issue log only)' },
              ],
              { query: repoMatch[1] ?? '', searchDescription: true },
            );
          }

          const hookTargetMatch = /^hook\s+(unified|wrap|memory|better|skill|orc)\s+(.*)$/iu.exec(tail);
          if (hookTargetMatch?.[1]) {
            const target = hookTargetMatch[1].toLowerCase();
            return filterItems(
              [
                { value: `${typedSub} hook ${target} --skill `, label: `${typedSub} hook ${target} --skill <name>`, description: `Bind local skill for wrap ${target} hook` },
                { value: `${typedSub} hook ${target} --extra `, label: `${typedSub} hook ${target} --extra "<text>"`, description: `Append extra instructions for wrap ${target} hook` },
              ],
              { query: hookTargetMatch[2] ?? '', searchDescription: true },
            );
          }

          const hookMatch = /^hook\s+(.*)$/iu.exec(tail);
          if (hookMatch) {
            return filterItems(
              [
                { value: `${typedSub} hook unified `, label: `${typedSub} hook unified`, description: 'Configure local hook for unified 3-in-1 wrap workflow' },
                { value: `${typedSub} hook wrap `, label: `${typedSub} hook wrap`, description: 'Configure local hook for session-wrap workflow' },
                { value: `${typedSub} hook memory `, label: `${typedSub} hook memory`, description: 'Configure local hook for memory-wrap workflow' },
                { value: `${typedSub} hook skill `, label: `${typedSub} hook skill`, description: 'Configure local hook for skill optimization workflow' },
                { value: `${typedSub} hook orc `, label: `${typedSub} hook orc`, description: 'Configure local hook for orc improvement workflow' },
                { value: `${typedSub} hook better `, label: `${typedSub} hook better`, description: 'Configure local hook for way2better workflow' },
              ],
              { query: hookMatch[1] ?? '', searchDescription: true },
            );
          }

          return filterItems(
            [
              { value: `${typedSub} config`, label: `${typedSub} config`, description: 'Inspect post-completion wrap shortcuts, issue repo & local hooks' },
              { value: `${typedSub} quick on`, label: `${typedSub} quick on`, description: 'Show unified wrap shortcut in Done quick actions' },
              { value: `${typedSub} quick off`, label: `${typedSub} quick off`, description: 'Hide unified wrap shortcut from Done quick actions' },
              { value: `${typedSub} repo `, label: `${typedSub} repo <owner/repo|none>`, description: 'Configure GitHub repository for orc improvement issues' },
              { value: `${typedSub} hook `, label: `${typedSub} hook <unified|wrap|memory|better|skill|orc>`, description: 'Configure local post-completion hooks' },
            ],
            { query: tail, searchDescription: true },
          );
        }

        if (typedSub === 'mcp') {
          return filterItems(
            [
              { value: `${typedSub} list`, label: `${typedSub} list`, description: 'List configured external MCP servers & profiles' },
              { value: `${typedSub} probe `, label: `${typedSub} probe <id>`, description: 'Connect and probe an external MCP server' },
              { value: `${typedSub} tools`, label: `${typedSub} tools [id]`, description: 'Inspect discovered & allowlisted external MCP tools' },
              { value: `${typedSub} profile`, label: `${typedSub} profile`, description: 'List curated external MCP tool profiles' },
            ],
            { query: tail, searchDescription: true },
          );
        }

        if (typedSub === 'hook') {
          return filterItems(
            [
              { value: `${typedSub} list`, label: `${typedSub} list`, description: 'List configured lifecycle hooks (Webhook & Exec)' },
              { value: `${typedSub} enable `, label: `${typedSub} enable <id>`, description: 'Enable a lifecycle hook' },
              { value: `${typedSub} disable `, label: `${typedSub} disable <id>`, description: 'Disable a lifecycle hook' },
              { value: `${typedSub} test `, label: `${typedSub} test <id>`, description: 'Send a synthetic redacted test event to a hook' },
            ],
            { query: tail, searchDescription: true },
          );
        }

        if (typedSub === 'skill') {
          return filterItems(
            [
              { value: `${typedSub} policy list`, label: `${typedSub} policy list`, description: 'List global skill activation policies' },
              { value: `${typedSub} policy set `, label: `${typedSub} policy set <skill>`, description: 'Configure eager/on-demand loadMode & MCP profile binding' },
              { value: `${typedSub} policy remove `, label: `${typedSub} policy remove <skill>`, description: 'Remove a global skill activation policy' },
            ],
            { query: tail, searchDescription: true },
          );
        }

        const canonicalMap: Record<string, string> = {
          main: 'main',
          role: 'role',
          roles: 'role',
          preset: 'preset',
          presets: 'preset',
          provider: 'provider',
          decision: 'decision',
          kb: 'kb',
          permission: 'permission',
          perm: 'permission',
          output: 'output',
          lang: 'lang',
          context: 'context',
        };
        const canonical = canonicalMap[typedSub];
        if (canonical) {
          const inner = this.getArgumentCompletions(canonical, tail, sources);
          return inner ? inner.map((it) => ({ ...it, value: `${typedSub} ${it.value}` })) : null;
        }

        return null;
      }

      return filterItems(
        SETTING_SUBCOMMANDS.map(
          (s) =>
            ({
              value: s.id === 'show' || s.id === 'about' ? s.id : `${s.id} `,
              label: s.id,
              description: `[${s.group}] ${s.argumentHint ? s.argumentHint + ' — ' : ''}${s.description}`,
              ...(s.id === 'show' || s.id === 'about' ? { autoSubmitOnConfirm: true } : {}),
            }) as OrcAutocompleteItem,
        ),
        { searchDescription: true },
      );
    }

    if (cmdName === 'kb') {
      return filterItems(
        [
          { value: 'list', label: 'list', description: 'List configured knowledge bases' },
          { value: 'probe', label: 'probe', description: 'Probe knowledge base connectivity & health' },
          { value: 'spaces', label: 'spaces', description: 'List available knowledge base spaces' },
          { value: 'search ', label: 'search <query>', description: 'Search configured knowledge base(s)' },
          { value: 'retrieval', label: 'retrieval', description: 'Show automatic knowledge/experience retrieval config' },
          { value: 'retrieval on', label: 'retrieval on', description: 'Enable Turn 1 automatic knowledge retrieval' },
          { value: 'retrieval off', label: 'retrieval off', description: 'Disable Turn 1 automatic knowledge retrieval' },
          { value: 'retrieval timeout ', label: 'retrieval timeout <ms>', description: 'Set external KB search timeout (500..15000ms)' },
          { value: 'retrieval decision ', label: 'retrieval decision <on|off>', description: 'Toggle Decision LLM query refinement' },
          { value: 'retrieval quick-kb ', label: 'retrieval quick-kb <on|off>', description: 'Toggle external KB search for $quick sessions' },
          { value: 'add ', label: 'add <id> --kind llmwiki|local-markdown ...', description: 'Add a knowledge base' },
          { value: 'default ', label: 'default <id>', description: 'Set default knowledge base' },
          { value: 'enable ', label: 'enable <id>', description: 'Enable a knowledge base' },
          { value: 'disable ', label: 'disable <id>', description: 'Disable a knowledge base' },
          { value: 'remove ', label: 'remove <id>', description: 'Remove a knowledge base' },
        ],
        { searchDescription: true },
      );
    }

    if (cmdName === 'main') {
      return filterItems(
        [
          { value: 'show', label: 'show', description: 'Show single-active Main configuration', autoSubmitOnConfirm: true } as OrcAutocompleteItem,
          { value: 'think low', label: 'think low', description: 'Fast minimal reasoning for Main (default)' },
          { value: 'think off', label: 'think off', description: 'Disable extended reasoning in Main' },
          { value: 'think minimal', label: 'think minimal', description: 'Minimal reasoning overhead in Main' },
          { value: 'think medium', label: 'think medium', description: 'Balanced reasoning in Main' },
          { value: 'think high', label: 'think high', description: 'Deep reasoning in Main' },
          { value: 'think xhigh', label: 'think xhigh', description: 'Extra-high reasoning in Main' },
          { value: 'think max', label: 'think max', description: 'Maximum reasoning in Main' },
          { value: 'think inherit', label: 'think inherit', description: 'Inherit domain reasoning effort in Main' },
          { value: 'style sage', label: 'style sage', description: t('cmd.arg.switchSage') },
          { value: 'style orchestrator', label: 'style orchestrator', description: t('cmd.arg.switchOrchestrator') },
          { value: 'agent inherit', label: 'agent inherit', description: 'Use domain default agent for Main' },
          ...(sources.agentPresets ?? []).map((p) => ({
            value: `agent ${p.id}`,
            label: `agent ${p.id}`,
            description: `Dedicated Main preset: ${p.summary}`,
          })),
        ],
        { searchDescription: true },
      );
    }
    if (cmdName === 'board') {
      return filterItems([
        { value: 'sessions', label: 'sessions', description: 'WorkSessions lifecycle & breakpoint resume board', autoSubmitOnConfirm: true } as OrcAutocompleteItem,
        { value: 'tasks', label: 'tasks', description: 'Session Tasks checklist & DAG Workers board', autoSubmitOnConfirm: true } as OrcAutocompleteItem,
        { value: 'archive', label: 'archive', description: 'Archived work sessions (time-sorted, foldable, resume & safe delete)', autoSubmitOnConfirm: true } as OrcAutocompleteItem,
      ]);
    }
    if (cmdName === 'sidebar') {
      return filterItems([
        { value: 'toggle', label: 'toggle', description: 'Toggle the right Sessions Sidebar (Ctrl+T)' },
        { value: 'show', label: 'show', description: 'Show the right Sessions Sidebar' },
        { value: 'hide', label: 'hide', description: 'Hide the right Sessions Sidebar' },
        { value: 'focus', label: 'focus', description: 'Focus the right Sessions Sidebar to switch sessions (Ctrl+R)' },
        { value: 'search', label: 'search', description: 'Search/filter sessions in the right Sessions Sidebar (/)' },
        { value: 'clear', label: 'clear', description: 'Clear active search filter in the right Sessions Sidebar' },
      ]);
    }
    if (cmdName === 'think') {
      return filterItems([
        { value: 'off', label: 'off', description: t('cmd.arg.thinkOff') },
        { value: 'minimal', label: 'minimal', description: t('cmd.arg.thinkMinimal') },
        { value: 'low', label: 'low', description: t('cmd.arg.thinkLow') },
        { value: 'medium', label: 'medium', description: t('cmd.arg.thinkMedium') },
        { value: 'high', label: 'high', description: t('cmd.arg.thinkHigh') },
        { value: 'xhigh', label: 'xhigh', description: t('cmd.arg.thinkXhigh') },
        { value: 'max', label: 'max', description: t('cmd.arg.thinkMax') },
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
    if (cmdName === 'decision') {
      return filterItems(
        [
          { value: 'show', label: 'show', description: 'Show Decision engine config, effective model & stats' },
          { value: 'on', label: 'on', description: 'Enable Decision LLM/agent engine' },
          { value: 'off', label: 'off', description: 'Disable Decision LLM calls (fast-path & heuristic only)' },
          { value: 'agent inherit', label: 'agent inherit', description: 'Inherit domain/session default agent for decisions' },
          { value: 'agent auto', label: 'agent auto', description: 'Auto-select active fast LLM provider or inherit default agent' },
          { value: 'think low', label: 'think low', description: 'Set Decision reasoning effort (off|minimal|low|medium|high|xhigh|max)' },
          { value: 'confidence medium', label: 'confidence medium', description: 'Set minimum confidence threshold (low|medium|high)' },
          { value: 'scenario main_route', label: 'scenario main_route', description: 'Toggle Main pre-turn routing (on|off)' },
          { value: 'scenario main_offload', label: 'scenario main_offload', description: 'Toggle Main offload classification (on|off)' },
          { value: 'scenario handoff_distill', label: 'scenario handoff_distill', description: 'Toggle Handoff summary distillation (on|off)' },
          { value: 'scenario task_health', label: 'scenario task_health', description: 'Toggle Task health observer (on|off)' },
          { value: 'scenario danger_guard', label: 'scenario danger_guard', description: 'Toggle DangerGuard grey-zone audit (on|off)' },
          { value: 'scenario session_title', label: 'scenario session_title', description: 'Toggle async WorkSession intent title generation (on|off)' },
          { value: 'scenario knowledge_query', label: 'scenario knowledge_query', description: 'Toggle Turn 1 knowledge retrieval query refinement (on|off)' },
          { value: 'stats', label: 'stats', description: 'Show Decision audit & accuracy statistics' },
          { value: 'history', label: 'history', description: 'Show recent Decision audit logs' },
          { value: 'test main_route ', label: 'test main_route <input>', description: 'Dry-run Main routing decision' },
          { value: 'test session_title ', label: 'test session_title <input>', description: 'Dry-run WorkSession title generation' },
          { value: 'test knowledge_query ', label: 'test knowledge_query <input>', description: 'Dry-run knowledge retrieval query extraction' },
        ],
        { searchDescription: true },
      );
    }
    if (cmdName === 'context') {
      return filterItems([
        { value: 'list', label: 'list', description: t('cmd.arg.ctxList') },
        { value: 'on', label: 'on', description: t('cmd.arg.ctxOn') },
        { value: 'off', label: 'off', description: t('cmd.arg.ctxOff') },
      ]);
    }
    if (cmdName === 'provider') {
      return filterItems(
        [
          { value: 'list', label: 'list', description: 'List configured providers & active selection' },
          { value: 'catalog', label: 'catalog', description: 'Browse & add 3rd-party providers from models.dev' },
          { value: 'senv', label: 'senv', description: 'Import provider(s) from senv ai provider' },
          { value: 'refresh', label: 'refresh', description: 'Refresh local models.dev catalog cache' },
          ...sources.providerIds.map((id) => ({
            value: `use ${id}`,
            label: `use ${id}`,
            description: `Set '${id}' as active provider`,
          })),
        ],
        { searchDescription: true },
      );
    }
    if (cmdName === 'model') {
      return filterItems([
        { value: 'all', label: 'all', description: 'Show models across all enabled providers' },
        { value: 'refresh', label: 'refresh', description: 'Re-probe models advertised by active ACP agent' },
      ]);
    }
    if (cmdName === 'preset' || cmdName === 'presets') {
      const presets = sources.agentPresets ?? [];
      return filterItems(
        [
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
        ],
        { searchDescription: true },
      );
    }
    if (cmdName === 'role' || cmdName === 'roles') {
      const presets = sources.agentPresets ?? [];
      const setRoleMatch = /^set\s+([a-z]+)\s+(.*)$/iu.exec(argPrefix);
      if (setRoleMatch?.[1]) {
        const targetRole = setRoleMatch[1].toLowerCase();
        const bindingQuery = setRoleMatch[2] ?? '';
        return filterItems(
          [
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
          ],
          { searchDescription: true, query: bindingQuery, singleToken: true },
        );
      }
      return filterItems(
        [
          { value: 'list', label: 'list', description: 'List all 10 built-in roles & harness+model bindings' },
          { value: 'scenarios', label: 'scenarios', description: 'List LLM scenario-to-role mappings & overrides' },
          { value: 'scenario set', label: 'scenario set', description: 'Override role for a scenario (e.g. diagnostics_analyze oracle)' },
          { value: 'scenario reset', label: 'scenario reset', description: 'Reset a scenario override (or all) to default role' },
          { value: 'council', label: 'council', description: 'Manage Council master, seats & presets' },
          ...ROLE_IDS.filter((r) => r !== 'council').map((r) => ({
            value: `set ${r}`,
            label: `set ${r}`,
            description: `Bind ${BUILT_IN_ROLE_SPECS[r].name} (${BUILT_IN_ROLE_SPECS[r].titleZh}) to preset or harness:id@model`,
          })),
          { value: 'reset all', label: 'reset all', description: 'Reset all role bindings to inherited defaults' },
        ],
        { searchDescription: true },
      );
    }
    if (cmdName === 'agent') {
      const presets = sources.agentPresets ?? [];
      return filterItems(
        [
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
        ],
        { searchDescription: true },
      );
    }
    if (cmdName === 'prompt') {
      return filterItems(
        sources.promptTemplates.map((t) => ({
          value: t.name,
          label: t.name,
          description: `[${t.scope}] ${t.description}`,
        })),
        { searchDescription: true },
      );
    }
    if (cmdName === 'domain') {
      return filterItems([
        { value: 'list', label: 'list', description: 'List all domains & policy summaries' },
        { value: 'show', label: 'show', description: 'Show active domain config & effective policy' },
        ...sources.domainSlugs.map((slug) => ({
          value: `show ${slug}`,
          label: `show ${slug}`,
          description: `Inspect domain '${slug}' & effective policy`,
        })),
        ...sources.domainSlugs.map((slug) => ({
          value: `use ${slug}`,
          label: `use ${slug}`,
          description: `Switch to domain '${slug}'`,
        })),
        ...sources.domainSlugs.map((slug) => ({
          value: `rename ${slug} `,
          label: `rename ${slug}`,
          description: `Rename domain '${slug}' to a new slug (supports --name)`,
        })),
        ...sources.domainSlugs.map((slug) => ({
          value: `delete ${slug}`,
          label: `delete ${slug}`,
          description: `Delete domain '${slug}' (supports --reassign-to / --force)`,
        })),
      ]);
    }
    if (cmdName === 'session') {
      const activeEntries: readonly WorkSessionCompletionMeta[] =
        sources.workSessions && sources.workSessions.length > 0
          ? sources.workSessions
          : sources.sessionCodes.map((code) => ({ code, title: '', status: '' }));
      const archivedEntries: readonly WorkSessionCompletionMeta[] = sources.archivedWorkSessions ?? [];
      const allEntries: readonly WorkSessionCompletionMeta[] = [...activeEntries, ...archivedEntries];

      const formatTargetItems = (
        sub: string,
        query: string,
        options?: {
          readonly autoSubmit?: boolean;
          readonly trailingSpace?: boolean;
          readonly pool?: readonly WorkSessionCompletionMeta[];
        },
      ): OrcAutocompleteItem[] => {
        const pool = options?.pool ?? activeEntries;
        if (pool.length === 0) return [];
        const matches = searchWorkSessionCandidates(pool, query);
        return matches.map(({ item: s }) => {
          const cleanTitle = s.title.replace(/\s+/gu, ' ').trim();
          const styleTag = s.style ? ` · ${s.style === 'sage' ? 'SG' : 'OR'}` : '';
          const liveTag = s.isArchived
            ? '📦 archived · '
            : s.isRunningBg
              ? '▶ bg · '
              : s.isActive
                ? '● '
                : '';
          const metaBadge = s.status ? `${liveTag}[${s.status}${styleTag}]` : liveTag.trim();
          const label = cleanTitle ? `${sub} ${s.code}  ${cleanTitle}` : `${sub} ${s.code}`;
          const needsFullTitleInDesc = cleanTitle.length > 0 && visibleWidth(label) > 28;
          const description = needsFullTitleInDesc
            ? [metaBadge, cleanTitle].filter(Boolean).join(' ')
            : metaBadge || `WorkSession ${s.code}`;
          const value = options?.trailingSpace ? `${sub} ${s.code} ` : `${sub} ${s.code}`;
          return {
            value,
            label,
            description,
            ...(options?.autoSubmit ? { autoSubmitOnConfirm: true } : {}),
          };
        });
      };

      const poolForSub = (sub: string): readonly WorkSessionCompletionMeta[] => {
        if (sub === 'unarchive') return archivedEntries;
        if (sub === 'resume' || sub === 'show' || sub === 'history' || sub === 'wrapup') return allEntries;
        return activeEntries;
      };

      const targetSubMatch = /^(use|run|archive|unarchive|cancel|pause|resume|show|history|wrapup|rename|reply|complete|ack|digest)\s+(.*)$/iu.exec(
        argPrefix,
      );
      if (targetSubMatch?.[1]) {
        const sub = targetSubMatch[1].toLowerCase();
        const query = targetSubMatch[2] ?? '';
        const autoSubmit =
          sub === 'use' ||
          sub === 'show' ||
          sub === 'history' ||
          sub === 'wrapup' ||
          sub === 'resume' ||
          sub === 'pause' ||
          sub === 'archive' ||
          sub === 'unarchive' ||
          sub === 'ack' ||
          sub === 'digest';
        const items = formatTargetItems(sub, query, {
          autoSubmit,
          trailingSpace: sub === 'rename' || sub === 'reply' || sub === 'complete',
          pool: poolForSub(sub),
        });
        return items.length > 0 ? items : null;
      }

      const inboxCode = sources.scope === 'inbox' ? sources.inboxSelectedHandoff?.sessionCode : undefined;
      const archiveDesc = inboxCode
        ? `归档当前工作会话 ${inboxCode}（移至 3.Archive 归档页）`
        : 'Archive active or specified work session (move to 3.Archive)';
      const subCommands: OrcAutocompleteItem[] = [
        ...(inboxCode
          ? [{ value: 'archive', label: 'archive', description: archiveDesc, autoSubmitOnConfirm: true }]
          : []),
        { value: 'use ', label: 'use', description: 'Switch focus to a work session to inspect' },
        ...(!inboxCode
          ? [{ value: 'archive', label: 'archive', description: archiveDesc, autoSubmitOnConfirm: true }]
          : []),
        { value: 'archives', label: 'archives', description: 'Open Session Archive page ($board archive)', autoSubmitOnConfirm: true },
        { value: 'unarchive ', label: 'unarchive', description: 'Restore an archived work session back to active list' },
        { value: 'resume', label: 'resume', description: 'Resume active or archived work session from breakpoint', autoSubmitOnConfirm: true },
        { value: 'pause', label: 'pause', description: 'Pause active or specified work session and save checkpoint', autoSubmitOnConfirm: true },
        { value: 'run ', label: 'run', description: 'Run active or specified work session' },
        { value: 'reply ', label: 'reply', description: 'Send a background follow-up to a work session without leaving Main' },
        { value: 'complete ', label: 'complete', description: 'Complete active or specified work session directly' },
        { value: 'new ', label: 'new', description: 'Create a new work session (<title> [:: <goal>])' },
        { value: 'inbox', label: 'inbox', description: 'Open Session Inbox to review & dispose of finished sessions (Ctrl+N)', autoSubmitOnConfirm: true },
        { value: 'digest', label: 'digest', description: 'Digest pending background work session summaries into Main', autoSubmitOnConfirm: true },
        { value: 'ack ', label: 'ack', description: 'Mark pending handoff(s) read/dismissed (code or all)' },
        { value: 'cancel ', label: 'cancel', description: 'Mark a work session cancelled (keep history)' },
        { value: 'rename ', label: 'rename', description: 'Rename active or specified work session' },
        { value: 'list', label: 'list', description: 'List work sessions (--archived / --all)', autoSubmitOnConfirm: true },
        { value: 'show', label: 'show', description: 'Show active or specified work session overview & history', autoSubmitOnConfirm: true },
        { value: 'history', label: 'history', description: 'Open disposition history overlay for active or specified work session', autoSubmitOnConfirm: true },
        { value: 'wrapup', label: 'wrapup', description: 'Inspect or clear wrap-up knowledge & follow-up notes (<query> [clear])', autoSubmitOnConfirm: true },
        { value: 'policy ', label: 'policy', description: 'Adjust style/preset/gate/verify policy mid-flight' },
        { value: 'status ', label: 'status', description: 'Transition active work session through 7-state machine' },
        { value: 'exit', label: 'exit', description: 'Return to single-active Main session (Ctrl+X)', autoSubmitOnConfirm: true },
      ];

      const trimmedLower = lower.trim();
      if (!trimmedLower) {
        return subCommands;
      }

      if (/\s$/u.test(lower) && subCommands.some((i) => i.label.toLowerCase() === trimmedLower)) {
        return null;
      }

      const matchedSubs = filterItems(subCommands, { query: trimmedLower }) ?? [];
      if (
        trimmedLower === 'use' ||
        trimmedLower === 'run' ||
        trimmedLower === 'archive' ||
        trimmedLower === 'unarchive' ||
        trimmedLower === 'cancel' ||
        trimmedLower === 'pause' ||
        trimmedLower === 'resume' ||
        trimmedLower === 'show' ||
        trimmedLower === 'history' ||
        trimmedLower === 'wrapup' ||
        trimmedLower === 'complete' ||
        trimmedLower === 'reply' ||
        trimmedLower === 'ack' ||
        trimmedLower === 'digest'
      ) {
        const directSessions = formatTargetItems(trimmedLower, '', {
          autoSubmit:
            trimmedLower === 'use' ||
            trimmedLower === 'show' ||
            trimmedLower === 'history' ||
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
        return [...matchedSubs, ...directSessions];
      }

      if (matchedSubs.length > 0) {
        return matchedSubs;
      }

      const fuzzyUse = formatTargetItems('use', argPrefix, { autoSubmit: true });
      return fuzzyUse.length > 0 ? fuzzyUse : null;
    }
    if (cmdName === 'subtask') {
      const lastSpace = argPrefix.lastIndexOf(' ');
      const leading = lastSpace >= 0 ? argPrefix.slice(0, lastSpace + 1) : '';
      const tokenQuery = (lastSpace >= 0 ? argPrefix.slice(lastSpace + 1) : argPrefix).toLowerCase();
      const prevTokens = leading.trim().split(/\s+/u).filter(Boolean);
      const prevTok = prevTokens[prevTokens.length - 1]?.toLowerCase();
      if (prevTok === '--role' || prevTok === '-r') {
        const items: OrcAutocompleteItem[] = SPECIALIST_ROLE_IDS.map((r) => ({
          value: `${leading}${r} `,
          label: r,
          description: `${BUILT_IN_ROLE_SPECS[r].name} (${BUILT_IN_ROLE_SPECS[r].titleZh})`,
        }));
        const matched = items.filter((i) => !tokenQuery || i.label.toLowerCase().includes(tokenQuery));
        return matched.length > 0 ? matched : null;
      }
      if (prevTok === '--after' || prevTok === '--depends' || prevTok === '--parent' || prevTok === '-p') {
        const items: OrcAutocompleteItem[] = sources.taskKeys.map((k) => ({
          value: `${leading}${k} `,
          label: k,
          description: `Session task ${k}`,
        }));
        const matched = items.filter((i) => !tokenQuery || i.label.toLowerCase().includes(tokenQuery));
        return matched.length > 0 ? matched : null;
      }
      if (!tokenQuery || tokenQuery.startsWith('-')) {
        const flags: OrcAutocompleteItem[] = [
          { value: `${leading}--bg `, label: '--bg', description: 'Create and run subtask in background (non-blocking)' },
          { value: `${leading}--no-run `, label: '--no-run', description: 'Create executable subtask without running immediately' },
          { value: `${leading}--role `, label: '--role <role>', description: 'Bind specialist role (fixer/explorer/reviewer/...)' },
          { value: `${leading}--agent `, label: '--agent <spec>', description: 'Bind custom preset or agent+model' },
          { value: `${leading}--after `, label: '--after <keys>', description: 'Depend on upstream task key(s), e.g. T1,T2' },
          { value: `${leading}--parent `, label: '--parent <key>', description: 'Nest under an existing parent task' },
          { value: `${leading}--key `, label: '--key <key>', description: 'Assign explicit task key (default auto T1/T2...)' },
        ];
        const matched = flags.filter((i) => !tokenQuery || i.label.toLowerCase().includes(tokenQuery));
        return matched.length > 0 ? matched : null;
      }
      return null;
    }
    if (cmdName === 'task') {
      const inWorkSession = Boolean(sources.activeWorkSession);
      const subItems: OrcAutocompleteItem[] = [
        { value: 'list', label: 'list', description: 'List hierarchical tasks & DAG workers in current session', autoSubmitOnConfirm: true },
        {
          value: 'add ',
          label: 'add',
          description: inWorkSession
            ? 'Add an executable subtask ([--run|--bg] [--role <r>] [--after <keys>] <title> [:: <objective>])'
            : 'Add a checklist task (<title>)',
        },
        ...(inWorkSession
          ? [
              { value: 'start ', label: 'start', description: 'Create an executable subtask and run it immediately ([--bg] <title> [:: <objective>])' },
              { value: 'new ', label: 'new', description: 'Alias of add: create an executable subtask in current work session' },
            ]
          : []),
        { value: 'run', label: 'run', description: 'Run a specific subtask (<key> [--bg]) or all runnable DAG tasks ([--bg] [concurrency])' },
        { value: 'done ', label: 'done', description: 'Mark a task done (<key> [summary])' },
        { value: 'assign ', label: 'assign', description: 'Upgrade/assign a task to a worker (<key> <spec|role:r|inherit>)' },
        ...(inWorkSession
          ? [
              { value: 'insert ', label: 'insert', description: 'Splice a dynamic subtask ([--after T1] [--before T2] <title>)' },
              { value: 'skip ', label: 'skip', description: 'Skip an unneeded task (<key> [reason])' },
              { value: 'wave', label: 'wave', description: 'Run the next runnable wave of subtasks', autoSubmitOnConfirm: true },
            ]
          : []),
        { value: 'retry ', label: 'retry', description: 'Retry a failed worker task (<key> [spec])' },
        { value: 'attach ', label: 'attach', description: 'Take over a task worker session (<key>)' },
        { value: 'rm ', label: 'rm', description: 'Remove a task (<key>)' },
      ];
      const createSub = /^(add|new|start)\s+(.*)$/iu.exec(argPrefix);
      if (createSub?.[1] && inWorkSession) {
        const sub = createSub[1].toLowerCase();
        const tail = createSub[2] ?? '';
        const lastSpace = tail.lastIndexOf(' ');
        const leading = `${sub} ${lastSpace >= 0 ? tail.slice(0, lastSpace + 1) : ''}`;
        const tokenQuery = (lastSpace >= 0 ? tail.slice(lastSpace + 1) : tail).toLowerCase();
        const prevTokens = tail.slice(0, lastSpace >= 0 ? lastSpace : 0).trim().split(/\s+/u).filter(Boolean);
        const prevTok = prevTokens[prevTokens.length - 1]?.toLowerCase();
        if (prevTok === '--role' || prevTok === '-r') {
          const items: OrcAutocompleteItem[] = SPECIALIST_ROLE_IDS.map((r) => ({
            value: `${leading}${r} `,
            label: r,
            description: `${BUILT_IN_ROLE_SPECS[r].name} (${BUILT_IN_ROLE_SPECS[r].titleZh})`,
          }));
          const matched = items.filter((i) => !tokenQuery || i.label.toLowerCase().includes(tokenQuery));
          return matched.length > 0 ? matched : null;
        }
        if (prevTok === '--after' || prevTok === '--depends' || prevTok === '--parent' || prevTok === '-p') {
          const items: OrcAutocompleteItem[] = sources.taskKeys.map((k) => ({
            value: `${leading}${k} `,
            label: k,
            description: `Session task ${k}`,
          }));
          const matched = items.filter((i) => !tokenQuery || i.label.toLowerCase().includes(tokenQuery));
          return matched.length > 0 ? matched : null;
        }
        if (tokenQuery.startsWith('-')) {
          const flags: OrcAutocompleteItem[] = [
            ...(sub !== 'start'
              ? [{ value: `${leading}--run `, label: '--run', description: 'Create and run subtask immediately' }]
              : []),
            { value: `${leading}--bg `, label: '--bg', description: 'Create and run subtask in background' },
            { value: `${leading}--role `, label: '--role <role>', description: 'Bind specialist role' },
            { value: `${leading}--agent `, label: '--agent <spec>', description: 'Bind custom preset or agent+model' },
            { value: `${leading}--after `, label: '--after <keys>', description: 'Depend on upstream task key(s)' },
            { value: `${leading}--parent `, label: '--parent <key>', description: 'Nest under an existing task' },
            { value: `${leading}--key `, label: '--key <key>', description: 'Assign explicit task key' },
            ...(sub !== 'start'
              ? [{ value: `${leading}--checklist `, label: '--checklist', description: 'Create lightweight non-executable checklist item' }]
              : []),
          ];
          const matched = flags.filter((i) => i.label.toLowerCase().includes(tokenQuery));
          return matched.length > 0 ? matched : null;
        }
        return null;
      }
      const keySub = /^(run|done|skip|assign|retry|attach|rm)\s+(.*)$/iu.exec(argPrefix);
      if (keySub?.[1]) {
        const sub = keySub[1].toLowerCase();
        const q = (keySub[2] ?? '').toLowerCase();
        const matchedKeys: OrcAutocompleteItem[] = sources.taskKeys
          .filter((k) => !q || k.toLowerCase().includes(q))
          .map((k) => ({ value: `${sub} ${k}`, label: `${sub} ${k}`, description: `Session task ${k}` }));
        if (sub === 'run' && (!q || '--bg'.includes(q))) {
          matchedKeys.push({
            value: 'run --bg',
            label: 'run --bg',
            description: 'Run runnable tasks in background',
          });
        }
        return matchedKeys.length > 0 ? matchedKeys : null;
      }
      return filterItems(subItems);
    }
    if (cmdName === 'do') {
      const pending = sources.pendingQuickDispositions ?? [];
      if (pending.length === 0) return null;
      const items: OrcAutocompleteItem[] = [];
      for (const entry of pending) {
        const shortTitle = entry.sessionTitle.replace(/\s+/gu, ' ').trim();
        for (const action of entry.actions) {
          const star = action.recommended ? '★ ' : '';
          const desc = action.description
            ? `${action.description}${shortTitle ? ` · ${shortTitle}` : ''}`
            : shortTitle || action.label;
          items.push({
            value: `${entry.sessionCode} ${action.id}`,
            label: `${entry.sessionCode} ${action.id}  ${star}${action.label}`,
            description: desc,
            autoSubmitOnConfirm: true,
          });
        }
      }
      return filterItems(items, { searchDescription: true });
    }
    if (cmdName === 'digest') {
      const entries: readonly WorkSessionCompletionMeta[] =
        sources.workSessions && sources.workSessions.length > 0
          ? sources.workSessions
          : sources.sessionCodes.map((code) => ({ code, title: '', status: '' }));
      const items: AutocompleteItem[] = [
        { value: 'all', label: 'all', description: 'Digest all pending background work session summaries into Main' },
        ...entries.map((s) => ({
          value: s.code,
          label: s.title ? `${s.code}  ${s.title}` : s.code,
          description: `[${s.status}] Digest ${s.code} report into Main`,
        })),
      ];
      return filterItems(items);
    }
    if (cmdName === 'wrap') {
      const activeEntries: readonly WorkSessionCompletionMeta[] =
        sources.workSessions && sources.workSessions.length > 0
          ? sources.workSessions
          : sources.sessionCodes.map((code) => ({ code, title: '', status: '' }));
      const allEntries: readonly WorkSessionCompletionMeta[] = [
        ...activeEntries,
        ...(sources.archivedWorkSessions ?? []),
      ];

      const formatSessionTargets = (
        prefixToken: string,
        query: string,
      ): OrcAutocompleteItem[] => {
        if (allEntries.length === 0) return [];
        const matches = searchWorkSessionCandidates(allEntries, query);
        const ordered = !query.trim()
          ? [
              ...matches.filter((m) => m.item.status === 'done'),
              ...matches.filter((m) => m.item.status !== 'done'),
            ]
          : matches;
        return ordered.map(({ item: s }) => {
          const cleanTitle = s.title.replace(/\s+/gu, ' ').trim();
          const metaBadge = s.status ? `[${s.status}]` : '';
          const value = prefixToken ? `${prefixToken} ${s.code}` : s.code;
          const label = cleanTitle ? `${value}  ${cleanTitle}` : value;
          return {
            value,
            label,
            description: metaBadge || `WorkSession ${s.code}`,
          };
        });
      };

      const quickMatch = /^quick\s+(.*)$/iu.exec(argPrefix);
      if (quickMatch) {
        return filterItems([
          {
            value: 'quick on',
            label: 'quick on',
            description: 'Show optional w/s/b post-completion shortcuts on done handoffs',
            autoSubmitOnConfirm: true,
          } as OrcAutocompleteItem,
          {
            value: 'quick off',
            label: 'quick off',
            description: 'Hide optional w/s/b post-completion shortcuts on done handoffs',
            autoSubmitOnConfirm: true,
          } as OrcAutocompleteItem,
        ]);
      }

      const repoMatch = /^repo\s+(.*)$/iu.exec(argPrefix);
      if (repoMatch) {
        return filterItems([
          {
            value: 'repo sunzhenkai/orc',
            label: 'repo sunzhenkai/orc',
            description: 'Set target GitHub repository for orc improvement issues',
            autoSubmitOnConfirm: true,
          } as OrcAutocompleteItem,
          {
            value: 'repo none',
            label: 'repo none',
            description: 'Disable remote GitHub issue submission (record locally only)',
            autoSubmitOnConfirm: true,
          } as OrcAutocompleteItem,
        ]);
      }

      const hookActionMatch = /^hook\s+(unified|wrap|memory|better|skill|orc)\s+(.*)$/iu.exec(argPrefix);
      if (hookActionMatch?.[1]) {
        const hookAct = hookActionMatch[1].toLowerCase();
        const restFlags = hookActionMatch[2] ?? '';
        const lastSpace = restFlags.lastIndexOf(' ');
        const leading = lastSpace >= 0 ? restFlags.slice(0, lastSpace + 1) : '';
        const tokenQuery = (lastSpace >= 0 ? restFlags.slice(lastSpace + 1) : restFlags).toLowerCase();
        const base = `hook ${hookAct} ${leading}`;
        const flagItems: OrcAutocompleteItem[] = [
          { value: `${base}--skill `, label: '--skill <name>', description: 'Attach a local skill to this workflow' },
          { value: `${base}--skill none`, label: '--skill none', description: 'Clear attached local skill', autoSubmitOnConfirm: true },
          { value: `${base}--extra `, label: '--extra "<text>"', description: 'Attach local extra instructions' },
          { value: `${base}--extra none`, label: '--extra none', description: 'Clear local extra instructions', autoSubmitOnConfirm: true },
        ];
        const matched = flagItems.filter(
          (i) => !tokenQuery || i.label.toLowerCase().includes(tokenQuery),
        );
        return matched.length > 0 ? matched : null;
      }

      const hookSubMatch = /^hook\s+(.*)$/iu.exec(argPrefix);
      if (hookSubMatch) {
        return filterItems([
          { value: 'hook unified ', label: 'hook unified', description: 'Configure local skill / extra hook for $wrap unified' },
          { value: 'hook wrap ', label: 'hook wrap', description: 'Configure local skill / extra hook for $wrap check' },
          { value: 'hook memory ', label: 'hook memory', description: 'Configure local skill / extra hook for $wrap memory' },
          { value: 'hook skill ', label: 'hook skill', description: 'Configure local skill / extra hook for $wrap skill' },
          { value: 'hook orc ', label: 'hook orc', description: 'Configure local skill / extra hook for $wrap orc' },
          { value: 'hook better ', label: 'hook better', description: 'Configure local skill / extra hook for $wrap better' },
        ]);
      }

      const actionSessionMatch = /^([^\s]+)\s+(.*)$/iu.exec(argPrefix);
      if (actionSessionMatch?.[1]) {
        const rawSub = actionSessionMatch[1].toLowerCase();
        const isKnownWrapAction =
          rawSub === 'unified' ||
          rawSub === 'check' ||
          rawSub === 'wrap' ||
          rawSub === 'memory' ||
          rawSub === 'mem' ||
          rawSub === 'skill' ||
          rawSub === 'skills' ||
          rawSub === 'orc' ||
          rawSub === 'issue' ||
          rawSub === 'better' ||
          rawSub === 'retro' ||
          rawSub === 'mb' ||
          rawSub === 'bm' ||
          rawSub === 'so' ||
          rawSub === 'all' ||
          rawSub === 'wmb' ||
          rawSub === 'wm' ||
          rawSub === 'wb' ||
          /[,+、，&]/u.test(rawSub);
        const parsedActions = isKnownWrapAction ? parsePostCompletionActions(rawSub) : undefined;
        if (parsedActions) {
          const canonicalSub =
            parsedActions.length === 1
              ? parsedActions[0] === 'wrap'
                ? 'check'
                : parsedActions[0]!
              : formatPostCompletionActionsCommand(parsedActions).replace(/^wrap\s+/u, '');
          const query = actionSessionMatch[2] ?? '';
          if (query.includes('::')) return null;
          const targets = formatSessionTargets(canonicalSub, query);
          return targets.length > 0 ? targets : null;
        }
      }

      const subItems: OrcAutocompleteItem[] = [
        { value: 'unified', label: 'unified', description: '统一收尾（默认）：知识总结 + Skill 优化 + orc 优化（GitHub 提 Issue）' },
        { value: 'check', label: 'check', description: '收尾核验：完成度、验收时效、Git/worktree 交付与放手结论' },
        { value: 'memory', label: 'memory', description: '沉淀知识：提炼踩坑、套路、决策与纠偏，查重后入 wrapup/KB' },
        { value: 'skill', label: 'skill', description: 'Skill 优化：聚焦本轮用到的 Skill / AGENTS.md / 规则摩擦与盲点' },
        { value: 'orc', label: 'orc', description: 'orc 优化：汇总报错/回退/门禁摩擦，脱敏查重后提 GitHub Issue' },
        { value: 'better', label: 'better', description: '复盘提效：四维摩擦根因诊断 + L1–L6 ROI 改进方案' },
        { value: 'mb', label: 'mb', description: '沉淀+提效（memory+better）：单次 2 轮同时沉淀知识并复盘提效' },
        { value: 'config', label: 'config', description: 'Show post-completion workflow configuration, issueRepo & local hooks', autoSubmitOnConfirm: true },
        { value: 'quick on', label: 'quick on', description: 'Show unified wrap shortcut on done handoffs', autoSubmitOnConfirm: true },
        { value: 'quick off', label: 'quick off', description: 'Hide unified wrap shortcut on done handoffs', autoSubmitOnConfirm: true },
        { value: 'repo ', label: 'repo', description: 'Configure target GitHub repository (<owner/repo|none>) for orc issues' },
        { value: 'hook ', label: 'hook', description: 'Configure local skill / extra instructions (<unified|wrap|memory|better|skill|orc> --skill ... --extra ...)' },
      ];
      const matchedSubs = filterItems(subItems);
      if (matchedSubs) return matchedSubs;

      const directSessions = formatSessionTargets('', argPrefix);
      return directSessions.length > 0 ? directSessions : null;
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
        return filterItems(all, { searchDescription: true, query: tokenQuery, singleToken: true });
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
      return filterItems(
        [
          ...sources.taskKeys.map((k) => ({
            value: k,
            label: k,
            description: `Session task ${k}`,
          })),
          ...SPECIALIST_ROLE_IDS.map((r) => ({
            value: `role:${r}`,
            label: `role:${r}`,
            description: `Bind task to ${BUILT_IN_ROLE_SPECS[r].name} (${BUILT_IN_ROLE_SPECS[r].titleZh}) role`,
          })),
        ],
        { searchDescription: true },
      );
    }
    if (cmdName === 'usage') {
      const seenIds = new Set<string>();
      const acpItems: AutocompleteItem[] = [];
      for (const id of sources.acpAgentIds ?? []) {
        const key = id.toLowerCase();
        if (seenIds.has(key)) continue;
        seenIds.add(key);
        acpItems.push({
          value: id,
          label: id,
          description: `Query usage for ACP agent '${id}'`,
        });
      }
      const providerItems: AutocompleteItem[] = [];
      for (const id of sources.providerIds) {
        const key = id.toLowerCase();
        if (seenIds.has(key)) continue;
        seenIds.add(key);
        providerItems.push({
          value: id,
          label: id,
          description: `Query usage for provider '${id}'`,
        });
      }
      return filterItems(
        [
          { value: 'all', label: 'all', description: 'Show all ACP agents & providers including unsupported and disabled' },
          { value: 'agents', label: 'agents', description: 'Show quota/usage for ACP agents only' },
          { value: 'providers', label: 'providers', description: 'Show quota/usage for configured providers only' },
          { value: 'local', label: 'local', description: 'Show local SQLite token usage breakdown (default 7d)' },
          { value: '--all', label: '--all', description: 'Include unsupported and disabled targets (or all-time for local)' },
          { value: '--used', label: '--used', description: 'Only targets currently in use (default, roles, presets, decision)' },
          { value: '--refresh', label: '--refresh', description: 'Bypass 60s cache and fetch live quota/usage' },
          { value: '--days ', label: '--days <N>', description: 'Number of days for local token usage or opencode stats' },
          ...acpItems,
          ...providerItems,
        ],
        { searchDescription: true },
      );
    }
    if (cmdName === 'doctor') {
      return filterItems([
        { value: 'evolve', label: 'evolve', description: 'Run context-based orc self-evolution exploration & save Markdown report' },
        { value: 'evolve --offline', label: 'evolve --offline', description: 'Run local heuristic self-evolution report without LLM call' },
        { value: 'history', label: 'history', description: 'List previously saved doctor self-evolution reports' },
        { value: 'show 1', label: 'show 1', description: 'Show the latest saved doctor self-evolution report' },
      ]);
    }
    if (cmdName === 'audit') {
      return filterItems([
        { value: 'list', label: 'list', description: 'List recent configuration audit logs' },
        { value: 'show ', label: 'show <id>', description: 'Show audit entry details (add --raw for unmasked snapshot)' },
        { value: 'diff ', label: 'diff <id>', description: 'Show masked field-level diff for an audit entry' },
        { value: 'rollback ', label: 'rollback <id>', description: 'Rollback an audit entry or batch (--batch --dry-run --force)' },
        { value: 'prune --keep-days 90', label: 'prune', description: 'Prune old configuration audit logs (--keep-days / --keep-count)' },
      ]);
    }
    if (cmdName === 'issue' || cmdName === 'bug') {
      return filterItems([
        { value: 'list', label: 'list', description: 'List recent recorded issue snapshots' },
        { value: 'show 1', label: 'show 1', description: 'Show the latest recorded issue Markdown snapshot' },
        { value: 'errors', label: 'errors', description: 'List recent auto-captured runtime errors' },
        { value: 'path', label: 'path', description: 'Show ~/.orc/logs/ file paths & summary' },
        { value: '--category bug ', label: '--category bug', description: 'Record an issue categorized as bug' },
        { value: '--category unexpected ', label: '--category unexpected', description: 'Record unexpected behavior' },
        { value: '--severity high ', label: '--severity high', description: 'Record a high-severity issue' },
      ]);
    }
    if (cmdName === 'run') {
      return filterItems([
        ...sources.taskKeys.map((k) => ({
          value: k,
          label: k,
          description: `Run single subtask ${k}`,
        })),
        { value: '--bg', label: '--bg', description: 'Run runnable tasks in background' },
      ]);
    }
    if (cmdName === 'attach' || cmdName === 'retry' || cmdName === 'logs') {
      return filterItems(
        sources.taskKeys.map((k) => ({
          value: k,
          label: k,
          description: `Session task ${k}`,
        })),
      );
    }
    const hasSessionContext = Boolean(
      sources.activeWorkSession || (sources.scope === 'inbox' && sources.inboxSelectedHandoff),
    );
    if (hasSessionContext && cmdName === 'policy') {
      const policyOptions: readonly { readonly token: string; readonly desc: string; readonly axis: string }[] = [
        { token: 'style=sage', desc: 'Agent-driven Sage workflow (reconnaissance + wrap-up)', axis: 'style' },
        { token: 'style=orchestrator', desc: 'Human-driven Orchestrator workflow', axis: 'style' },
        { token: 'gate=none', desc: 'Unlock workspace write phase gate', axis: 'gate' },
        { token: 'gate=plan_approval', desc: 'Lock workspace writes until plan approved', axis: 'gate' },
        { token: 'gate=readonly_only', desc: 'Keep workspace permanently read-only', axis: 'gate' },
        { token: 'preset=ship', desc: 'Switch to $ship fast-delivery preset', axis: 'preset' },
        { token: 'preset=shape', desc: 'Switch to $shape intent-alignment preset', axis: 'preset' },
        { token: 'preset=fix', desc: 'Switch to $fix root-cause fix preset', axis: 'preset' },
        { token: 'preset=epic', desc: 'Switch to $epic formal-plan + DAG preset', axis: 'preset' },
        { token: 'preset=research', desc: 'Switch to $research read-only preset', axis: 'preset' },
        { token: 'verify=quick', desc: 'Lightweight completion verification', axis: 'verify' },
        { token: 'verify=strict', desc: 'Strict verification before completion', axis: 'verify' },
        { token: 'worktree=on', desc: 'Enable isolated Git worktree for this session', axis: 'worktree' },
        { token: 'worktree=off', desc: 'Disable Git worktree isolation for this session', axis: 'worktree' },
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
        if (tok === 'sage' || tok === 'orchestrator' || tok.startsWith('style=')) {
          usedAxes.add('style');
        } else if (tok.startsWith('gate=')) {
          usedAxes.add('gate');
        } else if (tok.startsWith('preset=')) {
          usedAxes.add('preset');
        } else if (tok.startsWith('verify=')) {
          usedAxes.add('verify');
        } else if (tok.startsWith('worktree=')) {
          usedAxes.add('worktree');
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
    if (hasSessionContext && cmdName === 'status') {
      if (argPrefix.includes(' ')) return null;
      const statuses =
        sources.activeWorkSession?.allowedNextStatuses &&
        sources.activeWorkSession.allowedNextStatuses.length > 0
          ? sources.activeWorkSession.allowedNextStatuses
          : WORK_SESSION_STATUSES;
      const targetCode = sources.activeWorkSession?.code ?? sources.inboxSelectedHandoff?.sessionCode;
      return filterItems(
        statuses.map((st) => ({
          value: st,
          label: st,
          description: targetCode
            ? `Transition ${targetCode} → ${st}`
            : `Transition current work session → ${st}`,
        })),
      );
    }
    if (hasSessionContext && cmdName === 'resume') {
      if (argPrefix.includes(' ')) return null;
      return filterItems([
        {
          value: '--retry-failed',
          label: '--retry-failed',
          description: 'Reset failed worker tasks and continue from breakpoint',
        },
      ]);
    }
    return null;
  }

  private getAutoRoutedSlashCommandSuggestion(
    cursorLine: number,
    textBeforeCursor: string,
    skillCtx: SkillTriggerContext,
  ): OrcAutocompleteItem | null {
    if (cursorLine !== 0 || this.sources.scope === 'inbox') return null;
    const tokenStart = textBeforeCursor.length - skillCtx.prefix.length;
    if (textBeforeCursor.slice(0, tokenStart).trim() !== '') return null;
    const rewritten = normalizeAutoRoutedSlashCommand(skillCtx.prefix);
    if (!rewritten.startsWith(COMMAND_INVOKE_PREFIX)) return null;
    const cmdName = rewritten
      .slice(COMMAND_INVOKE_PREFIX.length)
      .split(/\s+/u)[0]
      ?.toLowerCase();
    if (!cmdName) return null;
    const baseCmd = this.commandItems.find(
      (item) => item.kind === 'command' && item.value.toLowerCase() === cmdName,
    );
    if (!baseCmd) return null;
    return {
      ...baseCmd,
      label: `${skillCtx.prefix} -> ${COMMAND_INVOKE_PREFIX}${baseCmd.value}`,
      autoSubmitOnConfirm: true,
    };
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

    const qpCtx = extractQuickPromptTriggerContext(cursorLine, textBeforeCursor);
    if (qpCtx) {
      if (qpCtx.atLineStart) {
        const filtered = this.filterSlashEntries(this.quickPromptItems, qpCtx.query);
        if (filtered.length === 0) return null;
        return { items: filtered, prefix: qpCtx.prefix };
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
      const autoRoutedCmd = this.getAutoRoutedSlashCommandSuggestion(
        cursorLine,
        textBeforeCursor,
        skillCtx,
      );
      const filteredSkills =
        this.skillItems.length > 0
          ? this.filterSlashEntries(this.skillItems, skillCtx.query)
          : [];
      const items = autoRoutedCmd ? [autoRoutedCmd, ...filteredSkills] : filteredSkills;
      if (items.length > 0) {
        return { items, prefix: skillCtx.prefix };
      }
      return null;
    }

    const atFilePrefix = extractAtFileTriggerContext(textBeforeCursor);
    const atRoleCtx = extractAtRoleTriggerContext(textBeforeCursor);
    if (atRoleCtx) {
      const matchedRoles = this.filterSlashEntries(this.roleItems, atRoleCtx.query);
      const fileRes = atFilePrefix
        ? await this.getAtFileSuggestions(lines, cursorLine, cursorCol, options, atFilePrefix)
        : null;
      if (matchedRoles.length > 0) {
        const fileItems = fileRes?.prefix === atRoleCtx.prefix ? fileRes.items : [];
        return {
          items: [...matchedRoles, ...fileItems],
          prefix: atRoleCtx.prefix,
        };
      }
      return fileRes;
    }

    if (atFilePrefix) {
      return this.getAtFileSuggestions(lines, cursorLine, cursorCol, options, atFilePrefix);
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

    if (isQuickPromptAutocompleteItem(item)) {
      const currentLine = lines[cursorLine] ?? '';
      const startCol = Math.max(0, cursorCol - prefix.length);
      const beforePrefix = currentLine.slice(0, startCol);
      const afterCursor = currentLine.slice(cursorCol);
      const token = `${QUICK_PROMPT_PREFIX}${item.value}`;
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
    const qpCtx = extractQuickPromptTriggerContext(cursorLine, textBeforeCursor);
    if (qpCtx) {
      return (
        qpCtx.atLineStart &&
        this.filterSlashEntries(this.quickPromptItems, qpCtx.query).length > 0
      );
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
      if (this.getAutoRoutedSlashCommandSuggestion(cursorLine, textBeforeCursor, skillCtx)) {
        return true;
      }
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

  getCommandNames(): ReadonlySet<string> {
    return this.commandNameSet;
  }

  getQuickPromptNames(): ReadonlySet<string> {
    return this.quickPromptNameSet;
  }

  getSkillCount(): number {
    return this.sources.skills?.length ?? 0;
  }
}

import { normalizeAutoRoutedSlashCommand } from '../domain/orc-command.js';
import { WORK_SESSION_LAUNCH_PRESETS } from '../domain/types.js';
import {
  ORC_SLASH_COMMANDS,
  SESSION_CONTEXT_SHORTHAND_COMMANDS,
} from './tui/commands.js';

export { normalizeAutoRoutedSlashCommand };

export interface ParsedDollarCommand {
  readonly raw: string;
  readonly name: string;
  readonly rest: string;
}

/**
 * Parses a `$command [args]` line strictly at a whitespace boundary so prefixes like
 * `$session-foo` or `$runnable` never collide with `$session` or `$run`, while currency literals
 * (`$100`, `$$`) remain ordinary chat text. Also routes standalone `/exit` (`--force` / `-f`)
 * through `normalizeAutoRoutedSlashCommand`.
 */
export function parseDollarCommand(raw: string): ParsedDollarCommand | null {
  const trimmed = normalizeAutoRoutedSlashCommand(raw);
  if (!trimmed.startsWith('$') || trimmed.startsWith('$$')) {
    return null;
  }
  const match = /^\$([A-Za-z][A-Za-z0-9:_-]*)(?:\s+([\s\S]*))?$/u.exec(trimmed);
  if (!match?.[1]) {
    return null;
  }
  return {
    raw: trimmed,
    name: match[1].toLowerCase(),
    rest: (match[2] ?? '').trim(),
  };
}

export type CommandSurfaceSupport = 'tui_and_repl' | 'tui_only';

export interface CommandParityEntry {
  readonly name: string;
  readonly surface: CommandSurfaceSupport;
  readonly aliases?: readonly string[];
  readonly tuiOnlyAlternative?: string;
}

export const TUI_ONLY_COMMAND_ALTERNATIVES: Readonly<Record<string, string>> = {
  board:
    'Interactive Mission Board overlay is TUI-only. In plain REPL, use `$session list`, `$session archives`, `$task list`, or `$logs`.',
  sidebar:
    'Sessions Sidebar layout is TUI-only. In plain REPL, use `$session list`, `$session use <code|query>`, and `$main`.',
  clear:
    'Interactive feed clearing is TUI-only (your terminal scrollback is unaffected in plain REPL).',
  expand:
    'Detail card expansion is TUI-only. Start plain REPL with `--thinking` to print reasoning output.',
};

export const TUI_ONLY_COMMAND_SET: ReadonlySet<string> = new Set(
  Object.keys(TUI_ONLY_COMMAND_ALTERNATIVES),
);

/**
 * Canonical compatibility aliases shared by TUI and plain REPL.
 */
export const COMMAND_ALIASES: Readonly<Record<string, string>> = {
  quit: 'exit',
  settings: 'setting',
  main: 'setting',
  role: 'setting',
  roles: 'setting',
  preset: 'setting',
  presets: 'setting',
  provider: 'setting',
  senv: 'setting',
  decision: 'setting',
  kb: 'setting',
  mcp: 'setting',
  hook: 'setting',
  skill: 'setting',
  permission: 'setting',
  perm: 'setting',
  output: 'setting',
  lang: 'setting',
  context: 'setting',
  sessions: 'session',
  use: 'session',
  tasks: 'task',
  agents: 'agent',
  discover: 'agent',
  probe: 'agent',
  bug: 'issue',
};

/**
 * Canonical parity table derived from `ORC_SLASH_COMMANDS`, explicitly classifying
 * every top-level `$` command as either supported in both TUI & plain REPL or TUI-only.
 */
export const COMMAND_PARITY_TABLE: readonly CommandParityEntry[] = ORC_SLASH_COMMANDS.map((cmd) => {
  const aliases = Object.entries(COMMAND_ALIASES)
    .filter(([, target]) => target === cmd.name)
    .map(([alias]) => alias);
  const tuiOnlyAlternative = TUI_ONLY_COMMAND_ALTERNATIVES[cmd.name];
  return {
    name: cmd.name,
    surface: tuiOnlyAlternative ? 'tui_only' : 'tui_and_repl',
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(tuiOnlyAlternative ? { tuiOnlyAlternative } : {}),
  };
});

export const WORK_SESSION_LAUNCH_PRESET_COMMAND_SET: ReadonlySet<string> = new Set(
  WORK_SESSION_LAUNCH_PRESETS.map((p) => p.command),
);

export const SESSION_SHORTHAND_COMMAND_SET: ReadonlySet<string> = new Set(
  SESSION_CONTEXT_SHORTHAND_COMMANDS.map((c) => c.name),
);

export const KNOWN_DOLLAR_COMMAND_SET: ReadonlySet<string> = new Set([
  ...COMMAND_PARITY_TABLE.map((c) => c.name),
  ...Object.keys(COMMAND_ALIASES),
  ...WORK_SESSION_LAUNCH_PRESET_COMMAND_SET,
  ...SESSION_SHORTHAND_COMMAND_SET,
]);

export function getTuiOnlyCommandHint(name: string): string | undefined {
  return TUI_ONLY_COMMAND_ALTERNATIVES[name.trim().toLowerCase()];
}

export function isKnownDollarCommand(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  if (lower.startsWith('tpl:') && lower.length > 4) return true;
  return KNOWN_DOLLAR_COMMAND_SET.has(lower);
}

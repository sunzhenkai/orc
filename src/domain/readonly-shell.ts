import type { PermissionRequest } from 'harnix';

const MAX_READONLY_COMMAND_LENGTH = 2048;
const MAX_READONLY_COMMAND_SEGMENTS = 16;

const SIMPLE_READONLY_COMMANDS = new Set([
  'ls',
  'pwd',
  'which',
  'type',
  'whoami',
  'uname',
  'realpath',
  'readlink',
  'stat',
  'file',
  'wc',
  'cat',
  'nl',
  'du',
  'df',
  'basename',
  'dirname',
  'true',
  'echo',
  'cut',
  'tr',
  'grep',
  'egrep',
  'fgrep',
  'jq',
  'diff',
  'cmp',
  'comm',
  'paste',
  'rev',
  'fold',
  'expand',
  'column',
]);

const GIT_PURE_READONLY_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'grep',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'describe',
  'shortlog',
  'blame',
  'cat-file',
  'merge-base',
  'rev-list',
  'diff-tree',
  'for-each-ref',
  'name-rev',
  'check-ignore',
]);

const FIND_FORBIDDEN_TOKENS = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

const GIT_BRANCH_FORBIDDEN_FLAGS = new Set([
  '-d',
  '-D',
  '-m',
  '-M',
  '-c',
  '-C',
  '-f',
  '-u',
  '-t',
  '--delete',
  '--move',
  '--copy',
  '--force',
  '--create-reflog',
  '--edit-description',
  '--set-upstream-to',
  '--unset-upstream',
  '--track',
  '--no-track',
]);

const GIT_BRANCH_VALUE_FLAGS = new Set([
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
  '--color',
  '--abbrev',
  '--column',
]);

const GIT_TAG_FORBIDDEN_FLAGS = new Set([
  '-d',
  '--delete',
  '-a',
  '--annotate',
  '-s',
  '--sign',
  '-u',
  '--local-user',
  '-f',
  '--force',
  '-m',
  '--message',
  '-F',
  '--file',
]);

const GIT_CONFIG_READ_FLAGS = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l']);
const GIT_CONFIG_FORBIDDEN_FLAGS = new Set([
  '--add',
  '--unset',
  '--unset-all',
  '--replace-all',
  '--rename-section',
  '--remove-section',
  '--edit',
  '-e',
  '--file',
  '-f',
  '--blob',
]);

const STDERR_DEVNULL_RE = /^2>\s*\/dev\/null(?=$|[\s;|&])/u;
const STDERR_TO_STDOUT_RE = /^2>&1(?=$|[\s;|&])/u;
const SAFE_COMMAND_NAME_RE = /^[a-z0-9._-]+$/iu;
const SAFE_SED_PRINT_EXPR_RE =
  /^(?:\d+|\$)(?:,(?:\d+|\$|\+\d+))?p(?:\s*;\s*(?:\d+|\$)(?:,(?:\d+|\$|\+\d+))?p)*(?:\s*;\s*(?:\d+|\$)q)?$/u;

/**
 * Extracts a raw shell command string from structured PermissionRequest inputs
 * across ACP agents (e.g. Antigravity `CommandLine`, Claude/Codex/OpenCode/native `command`/`cmd`).
 * Returns `undefined` when no structured command field is present (fail-closed).
 */
export function extractShellCommandFromRequest(
  request: Pick<PermissionRequest, 'input'>,
  strict = false,
): string | undefined {
  const input = request.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  const rec = input as Record<string, unknown>;
  const fields = ['CommandLine', 'command', 'cmd', 'script'];
  if (strict) {
    if ('args' in rec || 'argv' in rec || 'arguments' in rec) return undefined;
    let command: string | undefined;
    for (const key of fields) {
      if (!Object.hasOwn(rec, key)) continue;
      const value = rec[key];
      if (typeof value !== 'string' || !value.trim()) return undefined;
      if (command !== undefined && command !== value) return undefined;
      command = value;
    }
    return command;
  }
  for (const key of fields) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (
      Array.isArray(val) &&
      val.length > 0 &&
      val.every((item): item is string => typeof item === 'string')
    ) {
      const joined = val
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .join(' ');
      if (joined.length > 0) {
        return joined;
      }
    }
  }
  return undefined;
}

function hasShortFlagChar(token: string, flagChars: string): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) {
    return false;
  }
  for (let i = 1; i < token.length; i += 1) {
    if (flagChars.includes(token[i]!)) {
      return true;
    }
  }
  return false;
}

/**
 * Splits a shell command into pipeline/sequence segments while strictly rejecting
 * any shell syntax capable of writes, substitution, variable smuggling, subshells,
 * background execution, or unclosed quotes. Only standalone `2>/dev/null` is tolerated.
 */
function tokenizeSafeReadOnlySegments(raw: string, strict = false): string[][] | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_READONLY_COMMAND_LENGTH) return null;
  if (/[\r\n\0]/u.test(trimmed)) return null;

  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let currentToken = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const flushToken = (): void => {
    if (hasToken) {
      currentSegment.push(currentToken);
      currentToken = '';
      hasToken = false;
    }
  };

  const flushSegment = (): boolean => {
    flushToken();
    if (currentSegment.length === 0) return false;
    segments.push(currentSegment);
    if (segments.length > MAX_READONLY_COMMAND_SEGMENTS) return false;
    currentSegment = [];
    return true;
  };

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        currentToken += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      // Reject command substitution, backticks, and variable expansion inside double quotes
      if (ch === '$' || ch === '`') {
        return null;
      }
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) return null;
        currentToken += trimmed[i + 1]!;
        i += 1;
        continue;
      }
      currentToken += ch;
      continue;
    }

    // Globs and brace expansion can turn ordinary operands into options.
    if (strict && /[\\*?\[\]#!~;&]/u.test(ch)) return null;
    if (strict && ch === '|' && trimmed[i + 1] === '|') return null;

    // Outside quotes
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      flushToken();
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= trimmed.length) return null;
      currentToken += trimmed[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }

    // Allow standalone `2>/dev/null`, `2> /dev/null`, or `2>&1` stderr redirections only
    if (!hasToken && ch === '2' && trimmed[i + 1] === '>') {
      const m =
        STDERR_DEVNULL_RE.exec(trimmed.slice(i)) ?? STDERR_TO_STDOUT_RE.exec(trimmed.slice(i));
      if (m) {
        i += m[0].length - 1;
        continue;
      }
      return null;
    }

    // Hard-reject shell metacharacters that enable expansion, redirection, subshells, or backgrounding
    if (
      ch === '$' ||
      ch === '`' ||
      ch === '<' ||
      ch === '>' ||
      ch === '(' ||
      ch === ')' ||
      ch === '{' ||
      ch === '}'
    ) {
      return null;
    }

    if (ch === ';') {
      if (!flushSegment()) return null;
      continue;
    }
    if (ch === '|') {
      if (trimmed[i + 1] === '|') {
        i += 1;
      }
      if (!flushSegment()) return null;
      continue;
    }
    if (ch === '&') {
      if (trimmed[i + 1] === '&') {
        i += 1;
        if (!flushSegment()) return null;
        continue;
      }
      // Single '&' (background execution) is rejected
      return null;
    }

    currentToken += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) return null;
  if (!flushSegment()) return null;
  return segments;
}

function isSafeGitSegment(args: readonly string[]): boolean {
  let idx = 0;
  // Allow only safe read-only leading global options (`-C <dir>`, `--no-pager`)
  while (idx < args.length && args[idx]!.startsWith('-')) {
    const flag = args[idx]!;
    if (flag === '-C') {
      if (idx + 1 >= args.length || !args[idx + 1]!.trim()) return false;
      idx += 2;
      continue;
    }
    if (flag === '--no-pager') {
      idx += 1;
      continue;
    }
    // Reject `-c`, `--config-env`, `--exec-path`, `--git-dir`, etc.
    return false;
  }

  const sub = args[idx];
  if (!sub) return false;
  const subArgs = args.slice(idx + 1);

  if (GIT_PURE_READONLY_SUBCOMMANDS.has(sub)) {
    for (const a of subArgs) {
      if (
        a === '-o' ||
        a === '--output' ||
        a.startsWith('--output=') ||
        a === '--ext-diff' ||
        (sub === 'grep' &&
          (a === '-O' ||
            a === '--open-files-in-pager' ||
            a.startsWith('--open-files-in-pager=') ||
            hasShortFlagChar(a, 'O')))
      ) {
        return false;
      }
    }
    return true;
  }

  if (sub === 'branch') {
    let sawListMode = false;
    let positionalCount = 0;
    for (let i = 0; i < subArgs.length; i += 1) {
      const a = subArgs[i]!;
      if (a === '--') {
        positionalCount += subArgs.length - i - 1;
        break;
      }
      if (a.startsWith('-')) {
        const eqIdx = a.indexOf('=');
        const flagName = eqIdx >= 0 ? a.slice(0, eqIdx) : a;
        if (GIT_BRANCH_FORBIDDEN_FLAGS.has(flagName)) return false;
        if (hasShortFlagChar(flagName, 'dDmMcCfut')) return false;
        if (flagName === '-l' || flagName === '--list') {
          sawListMode = true;
        }
        if (GIT_BRANCH_VALUE_FLAGS.has(flagName) && eqIdx < 0) {
          if (i + 1 >= subArgs.length) return false;
          i += 1;
        }
      } else {
        positionalCount += 1;
      }
    }
    // Only `-l` / `--list` accepts positional glob patterns; otherwise positional args create a branch
    if (positionalCount > 0 && !sawListMode) return false;
    return true;
  }

  if (sub === 'tag') {
    let sawList = false;
    let positionalCount = 0;
    for (const a of subArgs) {
      if (a.startsWith('-')) {
        const flagName = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (GIT_TAG_FORBIDDEN_FLAGS.has(flagName)) return false;
        if (hasShortFlagChar(flagName, 'dasufmF')) return false;
        if (flagName === '-l' || flagName === '--list') sawList = true;
      } else {
        positionalCount += 1;
      }
    }
    if (positionalCount > 0 && !sawList) return false;
    return true;
  }

  if (sub === 'remote') {
    if (subArgs.length === 0) return true;
    if (subArgs.length === 1 && (subArgs[0] === '-v' || subArgs[0] === '--verbose')) return true;
    if (subArgs[0] === 'show' && subArgs.length <= 2) return true;
    if (subArgs[0] === 'get-url' && subArgs.length >= 2 && subArgs.length <= 3) return true;
    return false;
  }

  if (sub === 'config') {
    let sawReadFlag = false;
    let sawList = false;
    let positionalCount = 0;
    for (const a of subArgs) {
      if (a.startsWith('-')) {
        const flagName = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (GIT_CONFIG_FORBIDDEN_FLAGS.has(flagName)) return false;
        if (hasShortFlagChar(flagName, 'ef')) return false;
        if (GIT_CONFIG_READ_FLAGS.has(flagName)) {
          sawReadFlag = true;
          if (flagName === '-l' || flagName === '--list') sawList = true;
        }
      } else {
        positionalCount += 1;
      }
    }
    if (!sawReadFlag) return false;
    if (sawList && positionalCount > 0) return false;
    if (!sawList && positionalCount !== 1) return false;
    return true;
  }

  return false;
}

function isSafeCdSegment(args: readonly string[]): boolean {
  let idx = 0;
  while (idx < args.length && args[idx]!.startsWith('-')) {
    const flag = args[idx]!;
    if (flag === '--') {
      idx += 1;
      break;
    }
    if (flag === '-L' || flag === '-P') {
      idx += 1;
      continue;
    }
    return false;
  }
  return args.length - idx <= 1;
}

function isSafeReadOnlySedSegment(args: readonly string[]): boolean {
  let sawQuiet = false;
  const expressions: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (afterDoubleDash) {
      positionals.push(a);
      continue;
    }
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (a === '-n' || a === '--quiet' || a === '--silent') {
      sawQuiet = true;
      continue;
    }
    if (a === '-e' || a === '--expression') {
      if (i + 1 >= args.length) return false;
      expressions.push(args[i + 1]!);
      i += 1;
      continue;
    }
    if (a.startsWith('--expression=')) {
      expressions.push(a.slice('--expression='.length));
      continue;
    }
    if (a.startsWith('-')) {
      // Fail closed on any other flag (-i, -f, -r/-E combined with unknown chars, etc.)
      return false;
    }
    positionals.push(a);
  }

  if (!sawQuiet) return false;
  if (expressions.length === 0) {
    if (positionals.length === 0) return false;
    expressions.push(positionals[0]!);
  }
  return expressions.every((expr) => SAFE_SED_PRINT_EXPR_RE.test(expr.trim()));
}

function isSafeReadOnlySegment(tokens: readonly string[]): boolean {
  const cmd = tokens[0];
  if (!cmd || cmd.includes('=') || cmd.includes('/') || !SAFE_COMMAND_NAME_RE.test(cmd)) {
    return false;
  }
  const args = tokens.slice(1);

  if (SIMPLE_READONLY_COMMANDS.has(cmd)) {
    return true;
  }

  if (cmd === 'cd') {
    return isSafeCdSegment(args);
  }

  if (cmd === 'sed') {
    return isSafeReadOnlySedSegment(args);
  }

  if (cmd === 'date') {
    return !args.some(
      (a) => a === '-s' || a === '--set' || a.startsWith('--set=') || hasShortFlagChar(a, 's'),
    );
  }

  if (cmd === 'printf') {
    return !args.some((a) => a === '-v' || hasShortFlagChar(a, 'v'));
  }

  if (cmd === 'tree') {
    return !args.some(
      (a) => a === '-o' || a === '--output' || a.startsWith('--output=') || hasShortFlagChar(a, 'o'),
    );
  }

  if (cmd === 'uniq') {
    // `uniq input output` writes to the second positional file; permit at most 1 positional path
    let positional = 0;
    for (const a of args) {
      if (!a.startsWith('-') || a === '-') positional += 1;
    }
    return positional <= 1;
  }

  if (cmd === 'head' || cmd === 'tail') {
    return !args.some(
      (a) =>
        a === '-f' ||
        a === '-F' ||
        a === '--follow' ||
        a.startsWith('--follow=') ||
        hasShortFlagChar(a, 'fF'),
    );
  }

  if (cmd === 'sort') {
    return !args.some(
      (a) => a === '-o' || a === '--output' || a.startsWith('--output=') || hasShortFlagChar(a, 'o'),
    );
  }

  if (cmd === 'rg' || cmd === 'ag') {
    return !args.some(
      (a) =>
        a === '--pre' ||
        a.startsWith('--pre=') ||
        a === '--pre-glob' ||
        a.startsWith('--pre-glob='),
    );
  }

  if (cmd === 'fd') {
    return !args.some(
      (a) =>
        a === '-x' ||
        a === '-X' ||
        a === '--exec' ||
        a.startsWith('--exec=') ||
        a === '--exec-batch' ||
        a.startsWith('--exec-batch=') ||
        hasShortFlagChar(a, 'xX'),
    );
  }

  if (cmd === 'find') {
    return !args.some((a) => FIND_FORBIDDEN_TOKENS.has(a));
  }

  if (cmd === 'git') {
    return isSafeGitSegment(args);
  }

  return false;
}

/**
 * Fail-closed classifier returning `true` ONLY when `rawCommand` is provably a simple
 * read-only workspace inspection command (no writes, redirections, command substitutions,
 * variable expansion, subshells, interpreters, or mutating flags).
 */
export function isSafeReadOnlyShellCommand(rawCommand: string): boolean {
  const segments = tokenizeSafeReadOnlySegments(rawCommand);
  if (!segments) return false;
  return segments.every((seg) => isSafeReadOnlySegment(seg));
}

const STRICT_OPTIONS = new Map<string, RegExp>([
  ['rg', /^-(?:[niwslLHFUouSv]+|[ABCm]\d*|[get]|-(?:files|hidden|no-ignore|line-number|glob|type|fixed-strings|smart-case|no-heading|no-config|count|json))$/u],
  ['grep', /^-(?:[rinREFlLHwsvocIh]+|[ABCm]\d*|e|-(?:recursive|line-number|fixed-strings|ignore-case|include|exclude|exclude-dir))$/u],
  ['ls', /^-(?:[alhAdRtrSFip1]+|-all|-almost-all|-human-readable)$/u],
  ['pwd', /^-[LP]$/u],
  ['cat', /^-[nbsvET]+$/u],
  ['head', /^-(?:[nc]?\d+|[nc]|-lines|-bytes)$/u],
  ['tail', /^-(?:[nc]?\d+|[nc]|-lines|-bytes)$/u],
  ['wc', /^-[clmwL]+$/u],
  ['stat', /^-[Lftc]$/u],
  ['file', /^-[biL]+$/u],
  ['realpath', /^-[ems]+$/u],
  ['dirname', /^-z$/u],
  ['basename', /^-[asz]$/u],
  ['which', /^-a$/u],
]);

function isStrictGitQuery(args: string[]): boolean {
  while (args[0] === '-C' || args[0] === '--no-pager') {
    if (args.shift() === '-C' && !args.shift()?.trim()) return false;
  }
  const sub = args.shift();
  if (sub === 'remote') return args.length === 1 && args[0] === '-v';
  if (sub === 'worktree') return args.shift() === 'list' && args.every(a => a === '--porcelain' || a === '-v');
  if (sub === 'branch' || sub === 'tag') {
    const list = args[0] === '-l' || args[0] === '--list';
    if (sub === 'tag' && !list) return false;
    const query = ['--contains', '--merged', '--no-merged', '--points-at'].includes(args[0] ?? '');
    return args.every((a, i) => a.startsWith('-')
      ? a === '-l' || a === '--list' || (sub === 'branch' &&
        (/^-[arv]+$/u.test(a) || ['--all', '--remotes', '--show-current', '--verbose'].includes(a) || (query && i === 0)))
      : list || (query && i === 1));
  }
  if (!sub || ![
    'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree',
    'blame', 'shortlog', 'describe',
  ].includes(sub)) return false;
  return args.every(a => !a.startsWith('-') ||
    /^-(?:[0-9]+|n\d*|[sbprzv]|U\d+|-(?:|short|branch|porcelain(?:=v[12])?|oneline|graph|decorate|all|stat|numstat|name-only|name-status|cached|staged|summary|no-color|no-patch|no-ext-diff|show-toplevel|git-dir|abbrev-ref|verify|tags|always|long|full-tree|max-count=\d+))$/u.test(a));
}

export function isStrictReadOnlyShellCommand(command: string): boolean {
  if (/[<>\r\n\x60]|\$\(/u.test(command)) return false;
  const segments = tokenizeSafeReadOnlySegments(command, true);
  return !!segments && segments.every(([cmd, ...args]) => {
    if (cmd === 'git') return isStrictGitQuery(args);
    if (cmd === 'sed') return args[0] === '-n' && isSafeReadOnlySedSegment(args);
    const options = STRICT_OPTIONS.get(cmd ?? '');
    return !!options && args.every(a => !a.startsWith('-') || a === '-' || a === '--' || options.test(a));
  });
}

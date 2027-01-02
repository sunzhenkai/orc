import fs from 'node:fs';
import path from 'node:path';
import type { PermissionRequest } from 'harnix';

const MAX_READONLY_COMMAND_LENGTH = 2048;
const MAX_READONLY_COMMAND_SEGMENTS = 32;

const STDERR_DEVNULL_RE = /^2>\s*\/dev\/null(?=$|[\s;|&])/u;
const STDERR_TO_STDOUT_RE = /^2>&1(?=$|[\s;|&])/u;
const SAFE_COMMAND_NAME_RE = /^[a-z0-9._-]+$/iu;
const SAFE_TMP_REDIRECT_SEGMENT_RE = /^[A-Za-z0-9._:@+-]+$/u;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;
const SAFE_SCRIPT_INTERPRETERS = new Set(['bash', 'sh', 'python3', 'python', 'node']);
const SAFE_SED_PRINT_EXPR_RE =
  /^(?:\d+|\$)(?:,(?:\d+|\$|\+\d+))?p(?:\s*;\s*(?:\d+|\$)(?:,(?:\d+|\$|\+\d+))?p)*(?:\s*;\s*(?:\d+|\$)q)?$/u;

/**
 * Validates that a stdout redirection target is strictly contained inside `.tmp/` or `/tmp/`
 * with no parent traversal (`..`), no current-dir dot segments, no leading/double/trailing slashes,
 * and no variable/command expansion or shell metacharacters.
 */
export function isSafeTmpRedirectPath(rawPath: string): boolean {
  if (!rawPath || CONTROL_CHAR_RE.test(rawPath)) return false;
  let rel: string;
  if (rawPath.startsWith('/tmp/')) {
    rel = rawPath.slice('/tmp/'.length);
  } else if (rawPath.startsWith('.tmp/')) {
    rel = rawPath.slice('.tmp/'.length);
  } else if (rawPath.startsWith('./.tmp/')) {
    rel = rawPath.slice('./.tmp/'.length);
  } else {
    return false;
  }
  if (!rel || rel.startsWith('/') || rel.endsWith('/')) return false;
  const segments = rel.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (!SAFE_TMP_REDIRECT_SEGMENT_RE.test(seg)) return false;
  }
  return true;
}

export interface SafeTmpRedirectMatch {
  readonly endIdx: number;
  readonly isRelative: boolean;
}

/**
 * Matches a standalone stdout redirection to a safe `.tmp/<rel>` or `/tmp/<rel>` target
 * starting at `startIdx` (`>`, `>>`, `1>`, `1>>`). Returns `{ endIdx, isRelative }` on match,
 * or `null` if the syntax or target path is unsafe.
 */
export function matchSafeTmpStdoutRedirectInfo(
  input: string,
  startIdx: number,
): SafeTmpRedirectMatch | null {
  let j = startIdx;
  if (input[j] === '1' && input[j + 1] === '>') {
    j += 1;
  }
  if (input[j] !== '>') return null;
  j += 1;
  if (input[j] === '>') {
    j += 1;
  }
  const afterOp = input[j];
  if (afterOp === '&' || afterOp === '|' || afterOp === '<' || afterOp === '>') {
    return null;
  }
  while (j < input.length && (input[j] === ' ' || input[j] === '\t')) {
    j += 1;
  }
  if (j >= input.length) return null;

  let target = '';
  const quote = input[j]!;
  if (quote === "'" || quote === '"') {
    const closeIdx = input.indexOf(quote, j + 1);
    if (closeIdx < 0) return null;
    target = input.slice(j + 1, closeIdx);
    j = closeIdx + 1;
  } else {
    const start = j;
    while (j < input.length) {
      const c = input[j]!;
      if (c === ' ' || c === '\t' || c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r') {
        break;
      }
      j += 1;
    }
    target = input.slice(start, j);
  }

  if (j < input.length) {
    const boundary = input[j]!;
    if (
      boundary !== ' ' &&
      boundary !== '\t' &&
      boundary !== ';' &&
      boundary !== '|' &&
      boundary !== '&' &&
      boundary !== '\n' &&
      boundary !== '\r'
    ) {
      return null;
    }
  }

  if (!isSafeTmpRedirectPath(target)) return null;
  return { endIdx: j, isRelative: !target.startsWith('/tmp/') };
}

/**
 * Matches a standalone stdout redirection to a safe `.tmp/<rel>` or `/tmp/<rel>` target
 * starting at `startIdx` (`>`, `>>`, `1>`, `1>>`). Returns the exclusive end index on match,
 * or `null` if the syntax or target path is unsafe.
 */
export function matchSafeTmpStdoutRedirect(input: string, startIdx: number): number | null {
  return matchSafeTmpStdoutRedirectInfo(input, startIdx)?.endIdx ?? null;
}

export interface ReadOnlyShellOptions {
  readonly cwd?: string;
  readonly safeReadonlyScripts?: readonly string[];
}

export type ReadOnlyShellRejectCode =
  | 'empty_or_too_long'
  | 'control_char'
  | 'forbidden_metachar'
  | 'unsafe_glob'
  | 'unclosed_quote'
  | 'empty_segment'
  | 'too_many_segments'
  | 'invalid_command_name'
  | 'command_not_allowed'
  | 'option_not_allowed'
  | 'unsafe_arguments';

export interface ReadOnlyShellCheckResult {
  readonly allowed: boolean;
  readonly reasonCode?: ReadOnlyShellRejectCode;
  readonly detail?: string;
}

interface ShellToken {
  readonly value: string;
  readonly hasUnquotedGlob: boolean;
  readonly isEscapedParen: boolean;
}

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
      command = value.trim();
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

interface ParsedReadOnlySegment {
  readonly tokens: ShellToken[];
  readonly hasRelativeTmpRedirect: boolean;
}

type TokenizeResult =
  | { readonly ok: true; readonly segments: ParsedReadOnlySegment[] }
  | { readonly ok: false; readonly reasonCode: ReadOnlyShellRejectCode; readonly detail: string };

/**
 * Splits a shell command into pipeline/sequence segments while strictly rejecting
 * any shell syntax capable of writes, substitution, variable smuggling, subshells,
 * background execution, comments, tilde expansion, or unclosed quotes.
 * Only standalone `2>/dev/null` and `2>&1` stderr redirections are tolerated.
 */
function tokenizeReadOnlySegments(raw: string): TokenizeResult {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_READONLY_COMMAND_LENGTH) {
    return {
      ok: false,
      reasonCode: 'empty_or_too_long',
      detail: `命令为空或超过最大长度 ${MAX_READONLY_COMMAND_LENGTH}`,
    };
  }
  if (/[\r\n\0]/u.test(trimmed)) {
    return {
      ok: false,
      reasonCode: 'control_char',
      detail: '命令包含换行或控制字符',
    };
  }

  const segments: ParsedReadOnlySegment[] = [];
  let currentSegment: ShellToken[] = [];
  let segmentHasRelativeTmpRedirect = false;
  let currentToken = '';
  let hasToken = false;
  let hasUnquotedGlob = false;
  let isEscapedParen = false;
  let inSingle = false;
  let inDouble = false;

  const flushToken = (): void => {
    if (hasToken) {
      currentSegment.push({
        value: currentToken,
        hasUnquotedGlob,
        isEscapedParen: isEscapedParen && (currentToken === '(' || currentToken === ')'),
      });
      currentToken = '';
      hasToken = false;
      hasUnquotedGlob = false;
      isEscapedParen = false;
    }
  };

  const flushSegment = (): TokenizeResult | null => {
    flushToken();
    if (currentSegment.length === 0) {
      return {
        ok: false,
        reasonCode: 'empty_segment',
        detail: '存在空的命令片段',
      };
    }
    segments.push({
      tokens: currentSegment,
      hasRelativeTmpRedirect: segmentHasRelativeTmpRedirect,
    });
    if (segments.length > MAX_READONLY_COMMAND_SEGMENTS) {
      return {
        ok: false,
        reasonCode: 'too_many_segments',
        detail: `命令段数超过上限 (${MAX_READONLY_COMMAND_SEGMENTS})`,
      };
    }
    currentSegment = [];
    segmentHasRelativeTmpRedirect = false;
    return null;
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
        return {
          ok: false,
          reasonCode: 'forbidden_metachar',
          detail: `双引号内禁止变量/命令替换字符 '${ch}'`,
        };
      }
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) {
          return { ok: false, reasonCode: 'unclosed_quote', detail: '双引号内存在悬空转义符' };
        }
        const next = trimmed[i + 1]!;
        // POSIX double-quote semantics: backslash only escapes `"`, `\`, `$`, `` ` ``.
        // For all other characters (e.g. `\-`, `\s`, `\d`), the backslash is preserved literally.
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          currentToken += next;
        } else {
          currentToken += `\\${next}`;
        }
        i += 1;
        continue;
      }
      currentToken += ch;
      continue;
    }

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

    // Outside quotes, only permit escaped parentheses `\(` / `\)` for `find` grouping
    if (ch === '\\') {
      const next = trimmed[i + 1];
      if (!hasToken && (next === '(' || next === ')')) {
        currentToken = next;
        hasToken = true;
        isEscapedParen = true;
        i += 1;
        continue;
      }
      return {
        ok: false,
        reasonCode: 'forbidden_metachar',
        detail:
          '禁止未加引号的反斜杠转义（仅允许 find 的 \\( \\) 分组；搜索带短横线模式请用引号包裹或置于 -- 之后）',
      };
    }

    // Allow standalone `2>/dev/null`, `2> /dev/null`, or `2>&1` stderr redirections only
    if (!hasToken && ch === '2' && trimmed[i + 1] === '>') {
      const m =
        STDERR_DEVNULL_RE.exec(trimmed.slice(i)) ?? STDERR_TO_STDOUT_RE.exec(trimmed.slice(i));
      if (m) {
        i += m[0].length - 1;
        continue;
      }
      return {
        ok: false,
        reasonCode: 'forbidden_metachar',
        detail: '仅允许独立的 2>/dev/null 或 2>&1 重定向',
      };
    }

    // Allow standalone stdout redirection strictly targeting `.tmp/<rel>` or `/tmp/<rel>`
    if (!hasToken && (ch === '>' || (ch === '1' && trimmed[i + 1] === '>'))) {
      const redir = matchSafeTmpStdoutRedirectInfo(trimmed, i);
      if (redir !== null) {
        if (redir.isRelative) {
          segmentHasRelativeTmpRedirect = true;
        }
        i = redir.endIdx - 1;
        continue;
      }
      return {
        ok: false,
        reasonCode: 'forbidden_metachar',
        detail: '仅允许将 stdout 重定向到安全临时路径 (.tmp/<rel> 或 /tmp/<rel>)',
      };
    }

    // Hard-reject tilde expansion at start of unquoted token (allows git refs like HEAD~1)
    if (!hasToken && ch === '~') {
      return {
        ok: false,
        reasonCode: 'forbidden_metachar',
        detail: "禁止未加引号的波浪号展开 '~'",
      };
    }

    // Hard-reject shell metacharacters that enable expansion, redirection, subshells, comments, or backgrounding
    if (
      ch === '$' ||
      ch === '`' ||
      ch === '<' ||
      ch === '>' ||
      ch === '(' ||
      ch === ')' ||
      ch === '{' ||
      ch === '}' ||
      ch === '#'
    ) {
      return {
        ok: false,
        reasonCode: 'forbidden_metachar',
        detail: `禁止 shell 元字符 '${ch}'`,
      };
    }

    if (ch === ';') {
      const err = flushSegment();
      if (err) return err;
      continue;
    }
    if (ch === '|') {
      if (trimmed[i + 1] === '|') {
        i += 1;
      }
      const err = flushSegment();
      if (err) return err;
      continue;
    }
    if (ch === '&') {
      if (trimmed[i + 1] === '&') {
        i += 1;
        const err = flushSegment();
        if (err) return err;
        continue;
      }
      return {
        ok: false,
        reasonCode: 'forbidden_metachar',
        detail: '禁止后台执行符 &',
      };
    }

    if (ch === '*' || ch === '?' || ch === '[') {
      hasUnquotedGlob = true;
    }

    currentToken += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    return {
      ok: false,
      reasonCode: 'unclosed_quote',
      detail: '命令存在未闭合的引号',
    };
  }
  const err = flushSegment();
  if (err) return err;
  return { ok: true, segments };
}

/**
 * Unquoted globs can turn an operand into a leading-dash option (`-rf`, `--pre=...`) if the
 * match occurs in the current working directory. Only allow unquoted globs when they are either:
 * 1) after `--` (end of options), OR
 * 2) path-prefixed with a literal non-dash prefix containing `/` before the first glob char
 *    (e.g. `/abs/dir/*.py`, `./*.ts`, `src/**\/*.ts`), which POSIX pathname expansion guarantees
 *    can never expand to a token starting with `-`, OR
 * 3) prefixed with a safe non-empty literal prefix starting with `[A-Za-z0-9._]` before the first
 *    glob char (e.g. `vitest*`, `tsconfig*.json`, `package*.json`), which likewise cannot expand
 *    to a leading-dash option (while still rejecting leading wildcards like `*`, `*.ts`, `?foo`,
 *    `[a-z]*`, leading `-` globs like `-a*`, and leading `+` globs like `+foo*`).
 */
function hasSafeGlobPlacement(tokens: readonly ShellToken[]): ReadOnlyShellCheckResult | null {
  let afterDoubleDash = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!afterDoubleDash && tok.value === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!tok.hasUnquotedGlob) continue;
    if (afterDoubleDash) continue;
    const firstGlobIdx = tok.value.search(/[*?\[]/u);
    const literalPrefix = firstGlobIdx >= 0 ? tok.value.slice(0, firstGlobIdx) : tok.value;
    const hasSafeLiteralPrefix =
      firstGlobIdx > 0 &&
      !tok.value.startsWith('-') &&
      !tok.value.startsWith('+') &&
      (literalPrefix.includes('/') || /^[A-Za-z0-9._]/u.test(literalPrefix));
    if (!hasSafeLiteralPrefix) {
      return {
        allowed: false,
        reasonCode: 'unsafe_glob',
        detail: `禁止当前目录裸通配符 '${tok.value}'（请加路径前缀如 ./ 或置于 -- 之后）`,
      };
    }
  }
  return null;
}

interface CommandOptionSpec {
  readonly flagPattern: RegExp;
  /** Flags that consume the immediately following token as a non-option value (e.g. `-e`, `-C`, `-n`). */
  readonly valueFlags?: ReadonlySet<string>;
  /** Short boolean flags allowed in combined short-option clusters (e.g. `-rl`, `-rnE`). */
  readonly shortBoolFlags?: string;
  /** Short flags taking a numeric value, allowed at end of cluster with separate or attached digits (e.g. `-nC 2`, `-rnA3`). */
  readonly shortNumericValueFlags?: string;
  /** Short flags taking a string/pattern value, allowed at end of cluster with separate or attached value (e.g. `-ne "--yes"`, `-e"--yes"`). */
  readonly shortStringValueFlags?: string;
  /** Whether this command is a text search tool (`rg`/`grep`/`egrep`/`fgrep`) for targeted rewrite hints. */
  readonly isSearchCommand?: boolean;
  readonly maxPositionals?: number;
}

const COMMAND_SPECS = new Map<string, CommandOptionSpec>([
  [
    'rg',
    {
      flagPattern:
        /^-(?:[niwslLHFUouSvqczI0pNxabPVh.]+|[ABCmdM]\d*|[getT]|-(?:files|hidden|no-ignore|no-ignore-vcs|line-number|no-line-number|glob|iglob|type|type-not|fixed-strings|smart-case|ignore-case|case-sensitive|no-heading|no-config|no-filename|with-filename|count|count-matches|files-with-matches|files-without-match|json|max-count|max-depth|max-columns|context|before-context|after-context|only-matching|invert-match|word-regexp|line-regexp|multiline|pretty|text|byte-offset|pcre2|sort|color|regexp)(?:=.*)?)$/u,
      valueFlags: new Set([
        '-A',
        '-B',
        '-C',
        '-m',
        '-d',
        '-M',
        '-g',
        '-e',
        '-t',
        '-T',
        '--glob',
        '--iglob',
        '--type',
        '--type-not',
        '--max-count',
        '--max-depth',
        '--max-columns',
        '--context',
        '--before-context',
        '--after-context',
        '--sort',
        '--color',
        '--regexp',
      ]),
      shortBoolFlags: 'niwslLHFUouSvqczI0pNxabPVh.',
      shortNumericValueFlags: 'ABCmdM',
      shortStringValueFlags: 'getT',
      isSearchCommand: true,
    },
  ],
  [
    'grep',
    {
      flagPattern:
        /^-(?:[rinREFlLHwsvocIhxquPzabGZTU]+|[ABCm]\d*|e|-(?:recursive|dereference-recursive|line-number|fixed-strings|extended-regexp|basic-regexp|perl-regexp|ignore-case|invert-match|word-regexp|line-regexp|only-matching|count|files-with-matches|files-without-match|with-filename|no-filename|quiet|silent|no-messages|byte-offset|null|initial-tab|binary|text|max-count|context|before-context|after-context|include|exclude|exclude-dir|regexp|color)(?:=.*)?)$/u,
      valueFlags: new Set([
        '-A',
        '-B',
        '-C',
        '-m',
        '-e',
        '--max-count',
        '--context',
        '--before-context',
        '--after-context',
        '--include',
        '--exclude',
        '--exclude-dir',
        '--regexp',
        '--color',
      ]),
      shortBoolFlags: 'rinREFlLHwsvocIhxquPzabGZTU',
      shortNumericValueFlags: 'ABCm',
      shortStringValueFlags: 'e',
      isSearchCommand: true,
    },
  ],
  [
    'egrep',
    {
      flagPattern:
        /^-(?:[rinRFlLHwsvocIhxquzabGZTU]+|[ABCm]\d*|e|-(?:recursive|dereference-recursive|line-number|ignore-case|invert-match|word-regexp|line-regexp|only-matching|count|files-with-matches|files-without-match|with-filename|no-filename|quiet|silent|no-messages|byte-offset|null|initial-tab|binary|text|max-count|context|before-context|after-context|include|exclude|exclude-dir|regexp|color)(?:=.*)?)$/u,
      valueFlags: new Set([
        '-A',
        '-B',
        '-C',
        '-m',
        '-e',
        '--max-count',
        '--context',
        '--before-context',
        '--after-context',
        '--include',
        '--exclude',
        '--exclude-dir',
        '--regexp',
        '--color',
      ]),
      shortBoolFlags: 'rinRFlLHwsvocIhxquzabGZTU',
      shortNumericValueFlags: 'ABCm',
      shortStringValueFlags: 'e',
      isSearchCommand: true,
    },
  ],
  [
    'fgrep',
    {
      flagPattern:
        /^-(?:[rinRlLHwsvocIhxquzabGZTU]+|[ABCm]\d*|e|-(?:recursive|dereference-recursive|line-number|ignore-case|invert-match|word-regexp|line-regexp|only-matching|count|files-with-matches|files-without-match|with-filename|no-filename|quiet|silent|no-messages|byte-offset|null|initial-tab|binary|text|max-count|context|before-context|after-context|include|exclude|exclude-dir|regexp|color)(?:=.*)?)$/u,
      valueFlags: new Set([
        '-A',
        '-B',
        '-C',
        '-m',
        '-e',
        '--max-count',
        '--context',
        '--before-context',
        '--after-context',
        '--include',
        '--exclude',
        '--exclude-dir',
        '--regexp',
        '--color',
      ]),
      shortBoolFlags: 'rinRlLHwsvocIhxquzabGZTU',
      shortNumericValueFlags: 'ABCm',
      shortStringValueFlags: 'e',
      isSearchCommand: true,
    },
  ],
  [
    'fd',
    {
      flagPattern:
        /^-(?:[HIhiLlpua01]+|d\d*|t[fdlxspe]?|[eEc]|-(?:hidden|no-ignore|no-ignore-vcs|ignore-case|case-sensitive|fixed-strings|glob|regex|full-path|absolute-path|follow|list-details|max-depth|min-depth|type|extension|exclude|color|print0|strip-cwd-prefix|base-directory)(?:=.+)?)$/u,
      valueFlags: new Set([
        '-d',
        '-t',
        '-e',
        '-E',
        '-c',
        '--max-depth',
        '--min-depth',
        '--type',
        '--extension',
        '--exclude',
        '--color',
        '--base-directory',
      ]),
    },
  ],
  [
    'ls',
    {
      flagPattern:
        /^-(?:[alhAdRtrSFip1LgnmoxUC]+|-(?:all|almost-all|human-readable|classify|directory|reverse|recursive|no-group|numeric-uid-gid|sort|time-style|color)(?:=.+)?)$/u,
    },
  ],
  ['pwd', { flagPattern: /^-[LP]$/u }],
  ['cat', { flagPattern: /^-[nbsvETuAet]+$/u }],
  [
    'nl',
    {
      flagPattern: /^-(?:[bpnws]|b[atnp]|n[lr][nz]|w\d+|-(?:body-numbering|number-format|number-width|number-separator)(?:=.+)?)$/u,
      valueFlags: new Set(['-b', '-n', '-w', '-s']),
    },
  ],
  [
    'head',
    {
      flagPattern: /^-(?:[nc]?\d+|[ncqv]|-(?:lines|bytes|quiet|silent|verbose)(?:=.+)?)$/u,
      valueFlags: new Set(['-n', '-c', '--lines', '--bytes']),
    },
  ],
  [
    'tail',
    {
      flagPattern: /^-(?:[nc]?\+?\d+|[ncqv]|-(?:lines|bytes|quiet|silent|verbose)(?:=.+)?)$/u,
      valueFlags: new Set(['-n', '-c', '--lines', '--bytes']),
    },
  ],
  ['wc', { flagPattern: /^-(?:[clmwL]+|-(?:bytes|chars|lines|words|max-line-length))$/u }],
  [
    'stat',
    {
      flagPattern: /^-(?:[Lftc]|-(?:dereference|file-system|terse|format|printf)(?:=.+)?)$/u,
      valueFlags: new Set(['-c', '--format', '--printf']),
    },
  ],
  ['file', { flagPattern: /^-(?:[biLsz]+|-(?:brief|mime|mime-type|dereference))$/u }],
  ['realpath', { flagPattern: /^-(?:[emsqLPE]+|-(?:canonicalize-existing|canonicalize-missing|no-symlinks|relative-to|relative-base)(?:=.+)?)$/u, valueFlags: new Set(['--relative-to', '--relative-base']) }],
  ['readlink', { flagPattern: /^-(?:[femnqsvz]+|-(?:canonicalize|canonicalize-existing|canonicalize-missing|no-newline|quiet|silent|verbose))$/u }],
  ['dirname', { flagPattern: /^-(?:z|-zero)$/u }],
  ['basename', { flagPattern: /^-(?:[asz]+|-(?:multiple|suffix|zero)(?:=.+)?)$/u, valueFlags: new Set(['-s', '--suffix']) }],
  ['which', { flagPattern: /^-[as]+$/u }],
  ['type', { flagPattern: /^-[aftpP]+$/u }],
  ['whoami', { flagPattern: /^--version$/u, maxPositionals: 0 }],
  ['uname', { flagPattern: /^-[asnrvmopio]+$/u, maxPositionals: 0 }],
  ['true', { flagPattern: /^$/u, maxPositionals: 0 }],
  [
    'sort',
    {
      flagPattern:
        /^-(?:[bcdfghikMnRrsuVz]+|t.+|k.+|-(?:reverse|numeric-sort|general-numeric-sort|human-numeric-sort|version-sort|unique|ignore-case|dictionary-order|ignore-leading-blanks|stable|check|field-separator|key)(?:=.+)?)$/u,
      valueFlags: new Set(['-t', '-k', '--field-separator', '--key']),
    },
  ],
  [
    'uniq',
    {
      flagPattern:
        /^-(?:[cdiuwz]+|[fsw]\d*|-(?:count|repeated|unique|ignore-case|all-repeated|skip-fields|skip-chars|check-chars)(?:=.+)?)$/u,
      valueFlags: new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']),
      maxPositionals: 1,
    },
  ],
  [
    'tree',
    {
      flagPattern:
        /^-(?:[aCdDfFghilnpqrsStuvx]+|[LPI]|-(?:dirsfirst|noreport|gitignore|prune|filelimit|charset|sort)(?:=.+)?)$/u,
      valueFlags: new Set(['-L', '-P', '-I', '--filelimit', '--charset', '--sort']),
    },
  ],
  [
    'du',
    {
      flagPattern:
        /^-(?:[abchklmsxDLH]+|d\d*|-(?:all|apparent-size|bytes|total|summarize|human-readable|one-file-system|max-depth|exclude)(?:=.+)?)$/u,
      valueFlags: new Set(['-d', '--max-depth', '--exclude']),
    },
  ],
  [
    'df',
    {
      flagPattern: /^-(?:[ahHiIkPlPT]+|-(?:all|human-readable|inodes|local|portability|print-type|total))$/u,
    },
  ],
  [
    'cut',
    {
      flagPattern: /^-(?:[bcfds]|(?:[bcf]\S+)|(?:d.)|-(?:bytes|characters|fields|delimiter|only-delimited|complement|output-delimiter)(?:=.+)?)$/u,
      valueFlags: new Set(['-b', '-c', '-f', '-d', '--bytes', '--characters', '--fields', '--delimiter', '--output-delimiter']),
    },
  ],
  ['tr', { flagPattern: /^-(?:[cCdst]+|-(?:complement|delete|squeeze-repeats|truncate-set1))$/u }],
  [
    'diff',
    {
      flagPattern:
        /^-(?:[uUcrNqbiwBEdys]+|U\d+|-(?:unified|context|recursive|new-file|brief|ignore-case|ignore-space-change|ignore-all-space|ignore-blank-lines|side-by-side|suppress-common-lines|color)(?:=.+)?)$/u,
      valueFlags: new Set(['-U', '--unified', '--color']),
    },
  ],
  ['cmp', { flagPattern: /^-(?:[blsq]+|-(?:print-bytes|verbose|quiet|silent))$/u }],
  ['comm', { flagPattern: /^-(?:[123i]+|-(?:nocheck-order|check-order|total))$/u }],
  [
    'paste',
    {
      flagPattern: /^-(?:[sdz]+|d.+|-(?:serial|delimiters|zero-terminated)(?:=.+)?)$/u,
      valueFlags: new Set(['-d', '--delimiters']),
    },
  ],
  ['rev', { flagPattern: /^$/u }],
  [
    'fold',
    {
      flagPattern: /^-(?:[bsw]+|w\d+|-(?:bytes|spaces|width)(?:=.+)?)$/u,
      valueFlags: new Set(['-w', '--width']),
    },
  ],
  [
    'expand',
    {
      flagPattern: /^-(?:[it]+|t\S+|-(?:initial|tabs)(?:=.+)?)$/u,
      valueFlags: new Set(['-t', '--tabs']),
    },
  ],
  [
    'column',
    {
      flagPattern: /^-(?:[txens]+|s.+|-(?:table|separator|output-separator)(?:=.+)?)$/u,
      valueFlags: new Set(['-s', '--separator', '--output-separator']),
    },
  ],
  [
    'jq',
    {
      flagPattern:
        /^-(?:[rcesSMnRa]+|-(?:raw-output|compact-output|exit-status|slurp|sort-keys|monochrome-output|null-input|raw-input|ascii-output|tab|indent)(?:=.+)?)$/u,
      valueFlags: new Set(['--indent']),
    },
  ],
  [
    'date',
    {
      flagPattern: /^-(?:[uRIr]|-(?:utc|universal|iso-8601|rfc-email|rfc-3339|date|reference)(?:=.+)?)$/u,
      valueFlags: new Set(['-d', '-r', '--date', '--reference']),
    },
  ],
  ['printf', { flagPattern: /^$/u }],
]);

const FIND_ZERO_ARG_PREDICATES = new Set([
  '-not',
  '!',
  '-a',
  '-and',
  '-o',
  '-or',
  '-prune',
  '-print',
  '-print0',
  '-empty',
  '-readable',
  '-xdev',
  '-mount',
  '-depth',
  '-daystart',
  '-L',
  '-P',
  '-H',
]);

const FIND_ONE_ARG_PREDICATES = new Set([
  '-maxdepth',
  '-mindepth',
  '-type',
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-wholename',
  '-iwholename',
  '-regex',
  '-iregex',
  '-regextype',
  '-size',
  '-perm',
  '-mtime',
  '-mmin',
  '-newer',
]);

function validateFindSegment(argTokens: readonly ShellToken[]): ReadOnlyShellCheckResult {
  let parenDepth = 0;
  let inPredicates = false;

  for (let i = 0; i < argTokens.length; i += 1) {
    const tok = argTokens[i]!;
    const a = tok.value;

    if (tok.isEscapedParen) {
      inPredicates = true;
      if (a === '(') {
        parenDepth += 1;
      } else {
        parenDepth -= 1;
        if (parenDepth < 0) {
          return {
            allowed: false,
            reasonCode: 'unsafe_arguments',
            detail: 'find 括号分组不匹配',
          };
        }
      }
      continue;
    }

    if (!inPredicates && !a.startsWith('-') && a !== '!') {
      continue;
    }

    inPredicates = true;
    if (FIND_ZERO_ARG_PREDICATES.has(a)) {
      continue;
    }
    if (FIND_ONE_ARG_PREDICATES.has(a)) {
      if (i + 1 >= argTokens.length || argTokens[i + 1]!.isEscapedParen) {
        return {
          allowed: false,
          reasonCode: 'unsafe_arguments',
          detail: `find 参数 '${a}' 缺少取值`,
        };
      }
      i += 1;
      continue;
    }

    return {
      allowed: false,
      reasonCode: 'option_not_allowed',
      detail: `find 不允许参数 '${a}'`,
    };
  }

  if (parenDepth !== 0) {
    return {
      allowed: false,
      reasonCode: 'unsafe_arguments',
      detail: 'find 括号分组未闭合',
    };
  }
  return { allowed: true };
}

function validateCdSegment(args: readonly string[]): ReadOnlyShellCheckResult {
  let idx = 0;
  let afterDoubleDash = false;
  while (idx < args.length && args[idx]!.startsWith('-')) {
    const flag = args[idx]!;
    if (flag === '--') {
      afterDoubleDash = true;
      idx += 1;
      break;
    }
    if (flag === '-L' || flag === '-P') {
      idx += 1;
      continue;
    }
    return {
      allowed: false,
      reasonCode: 'option_not_allowed',
      detail: `cd 不允许参数 '${flag}'`,
    };
  }
  const rest = args.slice(idx);
  if (rest.length > 1) {
    return {
      allowed: false,
      reasonCode: 'unsafe_arguments',
      detail: 'cd 仅允许单个目录参数',
    };
  }
  if (rest.length === 1) {
    const target = rest[0]!;
    if (target === '-' || (!afterDoubleDash && target.startsWith('-'))) {
      return {
        allowed: false,
        reasonCode: 'unsafe_arguments',
        detail: `cd 不允许目录参数 '${target}'`,
      };
    }
  }
  return { allowed: true };
}

function validateReadOnlySedSegment(args: readonly string[]): ReadOnlyShellCheckResult {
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
      if (i + 1 >= args.length) {
        return { allowed: false, reasonCode: 'unsafe_arguments', detail: `sed '${a}' 缺少表达式` };
      }
      expressions.push(args[i + 1]!);
      i += 1;
      continue;
    }
    if (a.startsWith('--expression=')) {
      expressions.push(a.slice('--expression='.length));
      continue;
    }
    if (a.startsWith('-')) {
      return { allowed: false, reasonCode: 'option_not_allowed', detail: `sed 不允许选项 '${a}'` };
    }
    positionals.push(a);
  }

  if (!sawQuiet) {
    return { allowed: false, reasonCode: 'unsafe_arguments', detail: 'sed 只读模式必须带 -n' };
  }
  if (expressions.length === 0) {
    if (positionals.length === 0) {
      return { allowed: false, reasonCode: 'unsafe_arguments', detail: 'sed 缺少打印表达式' };
    }
    expressions.push(positionals[0]!);
  }
  if (!expressions.every((expr) => SAFE_SED_PRINT_EXPR_RE.test(expr.trim()))) {
    return {
      allowed: false,
      reasonCode: 'unsafe_arguments',
      detail: 'sed 仅允许纯行范围打印表达式（如 1,80p）',
    };
  }
  return { allowed: true };
}

const GIT_READ_QUERY_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'blame',
  'shortlog',
  'describe',
  'merge-base',
  'rev-list',
  'diff-tree',
  'for-each-ref',
  'name-rev',
  'cat-file',
  'check-ignore',
]);

const GIT_READ_QUERY_FLAG_RE =
  /^-(?:[0-9]+|n\d*|U\d*|[SG].*|M(?:\d*%?)?|C(?:\d*%?)?|[sbprzvuwtlMeLiEFqcmW]+|-(?:short|branch|porcelain(?:=v?[12])?|oneline|graph|decorate(?:=.+)?|no-decorate|all|stat|shortstat|numstat|dirstat|name-only|name-status|cached|staged|summary|compact-summary|no-color|color(?:=.+)?|patch|no-patch|raw|root|no-commit-id|no-ext-diff|no-textconv|no-merges|merges|first-parent|show-toplevel|git-dir|is-inside-work-tree|abbrev-ref|verify|branches(?:=.+)?|remotes(?:=.+)?|tags(?:=.+)?|glob(?:=.+)?|exclude(?:=.+)?|always|long|full-tree|max-count(?:=\d+)?|skip(?:=\d+)?|sort(?:=.+)?|since(?:=.+)?|until(?:=.+)?|after(?:=.+)?|before(?:=.+)?|author(?:=.+)?|committer(?:=.+)?|grep(?:=.+)?|pickaxe-regex|pickaxe-all|regexp-ignore-case|extended-regexp|fixed-strings|basic-regexp|perl-regexp|all-match|invert-grep|format(?:=.+)?|pretty(?:=.+)?|date(?:=.+)?|follow|quiet|cc|function-context|ignore-space-change|ignore-all-space|ignore-blank-lines|ignore-space-at-eol|word-diff(?:=.+)?|unified(?:=\d+)?|reverse|count|left-right|left-only|right-only|boundary|cherry-pick|no-walk|no-abbrev|abbrev(?:=\d+)?|full-index|ignored|others|exclude-standard|untracked-files(?:=.+)?|no-renames|find-renames(?:=.+)?|find-copies(?:=.+)?|find-copies-harder|break-rewrites(?:=.+)?|diff-filter(?:=[A-Za-z*]+)?|no-index|full-history|ancestry-path|simplify-by-decoration|dense|sparse|topo-order|date-order|author-date-order|parents|children|source|check|exit-code|relative(?:=.+)?|is-ancestor|objects|show-name|show-number|line-porcelain))$/u;

const GIT_READ_QUERY_VALUE_FLAGS = new Set([
  '-n',
  '-L',
  '-U',
  '-S',
  '-G',
  '--max-count',
  '--skip',
  '--sort',
  '--since',
  '--until',
  '--after',
  '--before',
  '--author',
  '--committer',
  '--grep',
  '--diff-filter',
  '--format',
  '--pretty',
  '--date',
  '--color',
  '--decorate',
  '--unified',
]);

const GIT_GREP_FLAG_RE =
  /^-(?:[nilcHhwvEFPIqse]+|[ABCm]\d*|-(?:line-number|ignore-case|files-with-matches|files-without-match|count|name-only|no-color|color(?:=.+)?|heading|break|cached|untracked|no-index|extended-regexp|fixed-strings|perl-regexp|word-regexp|invert-match|max-count(?:=\d+)?|context(?:=\d+)?|before-context(?:=\d+)?|after-context(?:=\d+)?))$/u;

const GIT_GREP_VALUE_FLAGS = new Set([
  '-e',
  '-A',
  '-B',
  '-C',
  '-m',
  '--max-count',
  '--context',
  '--before-context',
  '--after-context',
  '--color',
]);

function validateGitSegment(rawTokens: readonly ShellToken[]): ReadOnlyShellCheckResult {
  const tokens = [...rawTokens];
  while (tokens[0]?.value === '-C' || tokens[0]?.value === '--no-pager') {
    const flagTok = tokens.shift()!;
    if (flagTok.value === '-C') {
      const dirTok = tokens.shift();
      if (!dirTok?.value.trim() || dirTok.value.startsWith('-')) {
        return { allowed: false, reasonCode: 'unsafe_arguments', detail: 'git -C 缺少有效目录' };
      }
      if (dirTok.hasUnquotedGlob) {
        return {
          allowed: false,
          reasonCode: 'unsafe_glob',
          detail: `git -C 目录参数禁止未加引号的通配符 '${dirTok.value}'`,
        };
      }
    }
  }
  if (tokens[0]?.value.startsWith('-')) {
    return {
      allowed: false,
      reasonCode: 'option_not_allowed',
      detail: `git 不允许全局选项 '${tokens[0].value}'`,
    };
  }

  const subTok = tokens.shift();
  if (!subTok) {
    return { allowed: false, reasonCode: 'unsafe_arguments', detail: 'git 缺少只读子命令' };
  }
  if (subTok.hasUnquotedGlob) {
    return {
      allowed: false,
      reasonCode: 'unsafe_glob',
      detail: `git 子命令禁止未加引号的通配符 '${subTok.value}'`,
    };
  }
  const sub = subTok.value;
  const args = tokens.map((t) => t.value);

  if (sub === 'remote') {
    if (tokens.some((t) => t.hasUnquotedGlob)) {
      return {
        allowed: false,
        reasonCode: 'unsafe_glob',
        detail: 'git remote 参数禁止未加引号的通配符',
      };
    }
    if (args.length === 0) return { allowed: true };
    if (args.length === 1 && (args[0] === '-v' || args[0] === '--verbose')) return { allowed: true };
    if (args[0] === 'show' && args.length <= 2 && (!args[1] || !args[1].startsWith('-'))) {
      return { allowed: true };
    }
    if (args[0] === 'get-url' && args.length >= 2 && args.length <= 3) {
      const valid = args.slice(1).every((a) => a === '--push' || a === '--all' || !a.startsWith('-'));
      if (valid) return { allowed: true };
    }
    return { allowed: false, reasonCode: 'unsafe_arguments', detail: 'git remote 仅允许只读查询' };
  }

  if (sub === 'worktree') {
    if (tokens.some((t) => t.hasUnquotedGlob)) {
      return {
        allowed: false,
        reasonCode: 'unsafe_glob',
        detail: 'git worktree 参数禁止未加引号的通配符',
      };
    }
    if (
      args[0] === 'list' &&
      args
        .slice(1)
        .every((a) => a === '--porcelain' || a === '-v' || a === '--verbose' || a === '-z')
    ) {
      return { allowed: true };
    }
    return { allowed: false, reasonCode: 'unsafe_arguments', detail: 'git worktree 仅允许 list' };
  }

  if (sub === 'submodule') {
    if (tokens.some((t) => t.hasUnquotedGlob)) {
      return {
        allowed: false,
        reasonCode: 'unsafe_glob',
        detail: 'git submodule 参数禁止未加引号的通配符',
      };
    }
    if (
      args[0] === 'status' &&
      args
        .slice(1)
        .every((a) => a === '--recursive' || a === '--cached' || !a.startsWith('-'))
    ) {
      return { allowed: true };
    }
    return { allowed: false, reasonCode: 'unsafe_arguments', detail: 'git submodule 仅允许 status' };
  }

  if (sub === 'branch' || sub === 'tag') {
    let sawList = false;
    let positionalCount = 0;
    let hasUnquotedGlobPositional = false;
    let afterDoubleDash = false;
    const valueFlags = new Set([
      '--contains',
      '--no-contains',
      '--merged',
      '--no-merged',
      '--points-at',
      '--sort',
      '--format',
      '--color',
      '--abbrev',
    ]);
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      const a = tok.value;
      if (afterDoubleDash) {
        positionalCount += 1;
        if (tok.hasUnquotedGlob) hasUnquotedGlobPositional = true;
        continue;
      }
      if (a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (a.startsWith('-')) {
        if (a === '-l' || a === '--list') {
          sawList = true;
          continue;
        }
        const eqIdx = a.indexOf('=');
        const flagName = eqIdx >= 0 ? a.slice(0, eqIdx) : a;
        if (valueFlags.has(flagName)) {
          if (eqIdx >= 0) {
            if (tok.hasUnquotedGlob) {
              return {
                allowed: false,
                reasonCode: 'unsafe_glob',
                detail: `git ${sub} 选项 '${flagName}' 禁止未加引号的通配符`,
              };
            }
            continue;
          }
          if (i + 1 >= tokens.length) {
            return { allowed: false, reasonCode: 'unsafe_arguments', detail: `git ${sub} '${a}' 缺少参数` };
          }
          const valTok = tokens[i + 1]!;
          if (valTok.hasUnquotedGlob) {
            return {
              allowed: false,
              reasonCode: 'unsafe_glob',
              detail: `git ${sub} 选项 '${a}' 参数禁止未加引号的通配符 '${valTok.value}'`,
            };
          }
          i += 1;
          continue;
        }
        if (
          sub === 'branch' &&
          (/^-[arv]+$/u.test(a) ||
            a === '--all' ||
            a === '--remotes' ||
            a === '--show-current' ||
            a === '--verbose' ||
            a === '--no-color')
        ) {
          continue;
        }
        if (sub === 'tag' && (/^-n\d*$/u.test(a) || a === '--no-color')) {
          continue;
        }
        return {
          allowed: false,
          reasonCode: 'option_not_allowed',
          detail: `git ${sub} 不允许选项 '${a}'`,
        };
      }
      positionalCount += 1;
      if (tok.hasUnquotedGlob) hasUnquotedGlobPositional = true;
    }
    if ((positionalCount > 0 || hasUnquotedGlobPositional) && !sawList) {
      return {
        allowed: false,
        reasonCode: hasUnquotedGlobPositional ? 'unsafe_glob' : 'unsafe_arguments',
        detail: `git ${sub} 带位置参数时必须显式指定 -l/--list`,
      };
    }
    return { allowed: true };
  }

  if (sub === 'config') {
    if (tokens.some((t) => t.hasUnquotedGlob)) {
      return {
        allowed: false,
        reasonCode: 'unsafe_glob',
        detail: 'git config 参数禁止未加引号的通配符',
      };
    }
    let sawReadFlag = false;
    let sawList = false;
    let positionalCount = 0;
    const allowedReadFlags = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l']);
    const allowedExtraFlags = new Set([
      '--show-origin',
      '--show-scope',
      '--null',
      '-z',
      '--local',
      '--global',
      '--system',
    ]);
    for (const a of args) {
      if (a.startsWith('-')) {
        if (allowedReadFlags.has(a)) {
          sawReadFlag = true;
          if (a === '-l' || a === '--list') sawList = true;
          continue;
        }
        if (allowedExtraFlags.has(a)) continue;
        return {
          allowed: false,
          reasonCode: 'option_not_allowed',
          detail: `git config 不允许选项 '${a}'`,
        };
      }
      positionalCount += 1;
    }
    if (!sawReadFlag || (sawList && positionalCount > 0) || (!sawList && positionalCount !== 1)) {
      return {
        allowed: false,
        reasonCode: 'unsafe_arguments',
        detail: 'git config 仅允许 --get/--get-all/--get-regexp/--list 只读查询',
      };
    }
    return { allowed: true };
  }

  if (sub === 'grep') {
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (afterDoubleDash) continue;
      if (a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (a.startsWith('-')) {
        if (!GIT_GREP_FLAG_RE.test(a)) {
          return {
            allowed: false,
            reasonCode: 'option_not_allowed',
            detail: `git grep 不允许选项 '${a}'`,
          };
        }
        if (GIT_GREP_VALUE_FLAGS.has(a)) {
          if (i + 1 >= args.length) {
            return { allowed: false, reasonCode: 'unsafe_arguments', detail: `git grep '${a}' 缺少参数` };
          }
          i += 1;
        }
      }
    }
    return { allowed: true };
  }

  if (!GIT_READ_QUERY_SUBCOMMANDS.has(sub)) {
    return {
      allowed: false,
      reasonCode: 'command_not_allowed',
      detail: `git 子命令 '${sub}' 不在只读白名单中`,
    };
  }

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (afterDoubleDash) continue;
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (a.startsWith('-')) {
      if (!GIT_READ_QUERY_FLAG_RE.test(a)) {
        return {
          allowed: false,
          reasonCode: 'option_not_allowed',
          detail: `git ${sub} 不允许选项 '${a}'`,
        };
      }
      if (GIT_READ_QUERY_VALUE_FLAGS.has(a)) {
        if (i + 1 >= args.length) {
          return { allowed: false, reasonCode: 'unsafe_arguments', detail: `git ${sub} '${a}' 缺少参数` };
        }
        i += 1;
      }
    }
  }
  return { allowed: true };
}

function matchShortFlagCluster(
  arg: string,
  spec: CommandOptionSpec,
): { readonly matched: boolean; readonly consumesNext: boolean } {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) {
    return { matched: false, consumesNext: false };
  }
  const bools = spec.shortBoolFlags ?? '';
  const numVals = spec.shortNumericValueFlags ?? '';
  const strVals = spec.shortStringValueFlags ?? '';
  if (!bools && !numVals && !strVals) {
    return { matched: false, consumesNext: false };
  }
  for (let j = 1; j < arg.length; j += 1) {
    const c = arg[j]!;
    if (bools.includes(c)) continue;
    if (strVals.includes(c)) {
      return { matched: true, consumesNext: j === arg.length - 1 };
    }
    if (numVals.includes(c)) {
      if (j === arg.length - 1) {
        return { matched: true, consumesNext: true };
      }
      const rest = arg.slice(j + 1);
      return { matched: /^\d+$/u.test(rest), consumesNext: false };
    }
    return { matched: false, consumesNext: false };
  }
  return { matched: true, consumesNext: false };
}

function buildSpecOptionRejectDetail(
  cmd: string,
  option: string,
  spec: CommandOptionSpec,
): string {
  if (spec.isSearchCommand) {
    return `${cmd} 不允许选项 '${option}'（若 '${option}' 是搜索模式，请改用 ${cmd} -- '${option}' 或 ${cmd} -e '${option}'；也可改用 read_file / code_outline）`;
  }
  return `${cmd} 不允许选项 '${option}'（请移除该选项或改用 read_file / code_outline 等只读工具）`;
}

function validateSpecCommandSegment(
  cmd: string,
  argTokens: readonly ShellToken[],
  spec: CommandOptionSpec,
): ReadOnlyShellCheckResult {
  if (spec.maxPositionals !== undefined && argTokens.some((t) => t.hasUnquotedGlob)) {
    return {
      allowed: false,
      reasonCode: 'unsafe_glob',
      detail: `${cmd} 限制位置参数数量，禁止未加引号的通配符展开`,
    };
  }
  const args = argTokens.map((t) => t.value);
  let afterDoubleDash = false;
  let positionalCount = 0;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (afterDoubleDash) {
      positionalCount += 1;
      continue;
    }
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (a === '-') {
      positionalCount += 1;
      continue;
    }
    if (a.startsWith('-')) {
      const cluster = matchShortFlagCluster(a, spec);
      if (cluster.matched) {
        if (cluster.consumesNext) {
          if (i + 1 >= args.length) {
            return {
              allowed: false,
              reasonCode: 'unsafe_arguments',
              detail: `${cmd} 选项 '${a}' 缺少参数`,
            };
          }
          i += 1;
        }
        continue;
      }
      if (!spec.flagPattern.test(a)) {
        return {
          allowed: false,
          reasonCode: 'option_not_allowed',
          detail: buildSpecOptionRejectDetail(cmd, a, spec),
        };
      }
      if (spec.valueFlags?.has(a)) {
        if (i + 1 >= args.length) {
          return {
            allowed: false,
            reasonCode: 'unsafe_arguments',
            detail: `${cmd} 选项 '${a}' 缺少参数`,
          };
        }
        i += 1;
      }
      continue;
    }
    positionalCount += 1;
  }

  if (spec.maxPositionals !== undefined && positionalCount > spec.maxPositionals) {
    return {
      allowed: false,
      reasonCode: 'unsafe_arguments',
      detail: `${cmd} 位置参数超出上限 (${spec.maxPositionals})`,
    };
  }
  return { allowed: true };
}

function hasParentTraversalSegment(filePath: string): boolean {
  return filePath.split(/[\\/]/u).includes('..');
}

function tryRealpathSync(filePath: string): string | undefined {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return undefined;
  }
}

function isRegisteredSafeReadonlyScript(
  scriptToken: ShellToken,
  options: ReadOnlyShellOptions | undefined,
  allowRelativePath: boolean,
): boolean {
  const registered = options?.safeReadonlyScripts;
  if (!registered || registered.length === 0) return false;

  const rawScript = scriptToken.value;
  if (
    !rawScript ||
    scriptToken.hasUnquotedGlob ||
    scriptToken.isEscapedParen ||
    rawScript.startsWith('-') ||
    rawScript.includes('=') ||
    CONTROL_CHAR_RE.test(rawScript) ||
    hasParentTraversalSegment(rawScript)
  ) {
    return false;
  }

  if (!allowRelativePath && !path.isAbsolute(rawScript)) {
    return false;
  }

  const baseCwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const resolvedCandidate = path.resolve(baseCwd, rawScript);

  // If the target exists on disk, inspect lstat and realpath to block symlink escapes and directories.
  let candidateExists = false;
  let candidateRealpath: string | undefined;
  try {
    const stat = fs.lstatSync(resolvedCandidate);
    candidateExists = true;
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      return false;
    }
    candidateRealpath = tryRealpathSync(resolvedCandidate);
    if (!candidateRealpath) {
      return false;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return false;
    }
  }

  for (const rawEntry of registered) {
    const entry = rawEntry.trim();
    if (!entry || CONTROL_CHAR_RE.test(entry)) continue;
    const resolvedEntry = path.resolve(baseCwd, entry);
    if (resolvedCandidate !== resolvedEntry) continue;

    if (candidateExists) {
      const entryRealpath = tryRealpathSync(resolvedEntry);
      if (!entryRealpath || entryRealpath !== candidateRealpath) {
        return false;
      }
    }
    return true;
  }

  return false;
}

function validateSafeReadonlyScriptSegment(
  tokens: readonly ShellToken[],
  options: ReadOnlyShellOptions | undefined,
  allowRelativePath: boolean,
): ReadOnlyShellCheckResult | null {
  if (!options?.safeReadonlyScripts || options.safeReadonlyScripts.length === 0) {
    return null;
  }
  const cmdTok = tokens[0];
  if (!cmdTok) return null;

  let scriptTok: ShellToken | undefined;
  let scriptArgTokens: readonly ShellToken[] = [];

  if (
    !cmdTok.hasUnquotedGlob &&
    !cmdTok.isEscapedParen &&
    !cmdTok.value.includes('/') &&
    !cmdTok.value.includes('=') &&
    SAFE_SCRIPT_INTERPRETERS.has(cmdTok.value)
  ) {
    // Interpreter form: `<interpreter> <registered-script-path> [args...]`
    // Strictly reject any interpreter option before the script path (e.g. -c, -e, --eval, -i, -m).
    const candidate = tokens[1];
    if (!candidate || candidate.value.startsWith('-')) {
      return null;
    }
    scriptTok = candidate;
    scriptArgTokens = tokens.slice(2);
  } else if (cmdTok.value.includes('/')) {
    // Direct execution form: `./scripts/foo.sh [args...]` or `/abs/path/foo.sh [args...]`
    scriptTok = cmdTok;
    scriptArgTokens = tokens.slice(1);
  } else {
    return null;
  }

  if (!isRegisteredSafeReadonlyScript(scriptTok, options, allowRelativePath)) {
    return null;
  }

  const globError = hasSafeGlobPlacement(tokens);
  if (globError) return globError;

  for (const arg of scriptArgTokens) {
    if (arg.isEscapedParen) {
      return {
        allowed: false,
        reasonCode: 'forbidden_metachar',
        detail: '安全只读脚本不允许转义括号参数',
      };
    }
    if (CONTROL_CHAR_RE.test(arg.value)) {
      return {
        allowed: false,
        reasonCode: 'control_char',
        detail: '安全只读脚本参数包含控制字符',
      };
    }
  }

  return { allowed: true };
}

const SENV_SHARED_BOOL_FLAGS = new Set(['-h', '--help', '--refresh', '--strict-sync']);
const SENV_GET_BOOL_FLAGS = new Set(['-d', '--decode', '--loose']);
const SENV_EXPORT_BOOL_FLAGS = new Set(['--if-session']);
const SENV_SHARED_VALUE_FLAGS = new Set(['-g', '--group']);

/**
 * Validates read-only `senv` subcommands: `senv env get`, `senv text get`, and `senv env export`.
 * Rejects mutating subcommands (`set`, `del`, `delete`, `rm`, `append`, etc.) and file/clipboard
 * output flags (`-o`, `--output`, `--mode`, `--copy`).
 */
export function validateReadOnlySenvArgs(args: readonly string[]): ReadOnlyShellCheckResult {
  const positionals: string[] = [];
  let afterDoubleDash = false;
  let sawHelp = false;
  let sawGetOnlyFlag = false;
  let sawExportOnlyFlag = false;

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
    if (a.startsWith('-')) {
      if (SENV_SHARED_BOOL_FLAGS.has(a)) {
        if (a === '-h' || a === '--help') sawHelp = true;
        continue;
      }
      if (SENV_GET_BOOL_FLAGS.has(a)) {
        sawGetOnlyFlag = true;
        continue;
      }
      if (SENV_EXPORT_BOOL_FLAGS.has(a)) {
        sawExportOnlyFlag = true;
        continue;
      }
      if (SENV_SHARED_VALUE_FLAGS.has(a)) {
        if (i + 1 >= args.length || !args[i + 1]!.trim() || args[i + 1]!.startsWith('-')) {
          return {
            allowed: false,
            reasonCode: 'unsafe_arguments',
            detail: `senv 选项 '${a}' 缺少参数`,
          };
        }
        i += 1;
        continue;
      }
      if (a.startsWith('--group=')) {
        const val = a.slice(a.indexOf('=') + 1);
        if (!val.trim()) {
          return {
            allowed: false,
            reasonCode: 'unsafe_arguments',
            detail: `senv 选项 '${a}' 参数为空`,
          };
        }
        continue;
      }
      return {
        allowed: false,
        reasonCode: 'option_not_allowed',
        detail: `senv 不允许选项 '${a}'`,
      };
    }
    positionals.push(a);
  }

  const groupCmd = positionals[0];
  const actionCmd = positionals[1];

  if ((groupCmd === 'env' || groupCmd === 'text') && actionCmd === 'get') {
    if (sawExportOnlyFlag) {
      return {
        allowed: false,
        reasonCode: 'option_not_allowed',
        detail: `senv ${groupCmd} get 不允许 --if-session`,
      };
    }
    if (!sawHelp && (positionals.length !== 3 || !positionals[2]!.trim())) {
      return {
        allowed: false,
        reasonCode: 'unsafe_arguments',
        detail: `senv ${groupCmd} get 需要单个键名参数`,
      };
    }
    return { allowed: true };
  }

  if (groupCmd === 'env' && actionCmd === 'export') {
    if (sawGetOnlyFlag) {
      return {
        allowed: false,
        reasonCode: 'option_not_allowed',
        detail: 'senv env export 不允许 -d/--decode/--loose',
      };
    }
    if (positionals.length > 3) {
      return {
        allowed: false,
        reasonCode: 'unsafe_arguments',
        detail: 'senv env export 参数过多',
      };
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    reasonCode: 'command_not_allowed',
    detail: `senv 仅允许 env get / text get / env export 只读子命令`,
  };
}

/**
 * Returns `true` only when `args` (after `senv`) represent a valid read-only `senv env export` call.
 */
export function isSafeSenvEnvExportArgs(args: readonly string[]): boolean {
  const res = validateReadOnlySenvArgs(args);
  if (!res.allowed) return false;
  let sawEnv = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') break;
    if (SENV_SHARED_VALUE_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    if (!sawEnv) {
      if (a !== 'env') return false;
      sawEnv = true;
    } else {
      return a === 'export';
    }
  }
  return false;
}

const GREPOM_READONLY_BOOL_FLAGS = new Set([
  '--changed',
  '--history',
  '--strict',
  '--show-ignored',
]);

function validateReadOnlyGrepomArgs(argTokens: readonly ShellToken[]): ReadOnlyShellCheckResult {
  const subTok = argTokens[0];
  if (!subTok) {
    return {
      allowed: false,
      reasonCode: 'unsafe_arguments',
      detail: 'grepom 缺少只读子命令',
    };
  }
  if (subTok.hasUnquotedGlob || subTok.value !== 'scan') {
    return {
      allowed: false,
      reasonCode: 'unsafe_arguments',
      detail: `grepom 子命令 '${subTok.value}' 不在只读白名单中（仅允许 scan）`,
    };
  }

  for (let i = 1; i < argTokens.length; i += 1) {
    const tok = argTokens[i]!;
    const a = tok.value;
    if (tok.hasUnquotedGlob) {
      return {
        allowed: false,
        reasonCode: 'unsafe_arguments',
        detail: `grepom scan 参数 '${a}' 禁止未加引号的通配符`,
      };
    }
    if (GREPOM_READONLY_BOOL_FLAGS.has(a)) continue;
    if (a === '--format=table' || a === '--format=json') continue;
    if (a === '-f' || a === '--format') {
      const valTok = argTokens[i + 1];
      if (!valTok || valTok.hasUnquotedGlob || (valTok.value !== 'table' && valTok.value !== 'json')) {
        return {
          allowed: false,
          reasonCode: 'unsafe_arguments',
          detail: `grepom scan '${a}' 仅允许 table 或 json`,
        };
      }
      i += 1;
      continue;
    }
    if (a === '-p' || a === '--path' || a === '--files') {
      const valTok = argTokens[i + 1];
      if (!valTok || valTok.hasUnquotedGlob || !valTok.value || valTok.value.startsWith('-')) {
        return {
          allowed: false,
          reasonCode: 'unsafe_arguments',
          detail: `grepom scan '${a}' 缺少有效路径参数`,
        };
      }
      i += 1;
      continue;
    }
    if (a.startsWith('-')) {
      return {
        allowed: false,
        reasonCode: 'unsafe_arguments',
        detail: `grepom scan 不允许选项 '${a}'`,
      };
    }
  }
  return { allowed: true };
}

function validateReadOnlySegment(
  tokens: readonly ShellToken[],
  options?: ReadOnlyShellOptions,
  allowRelativeScriptPath = true,
): ReadOnlyShellCheckResult {
  const registeredScriptResult = validateSafeReadonlyScriptSegment(
    tokens,
    options,
    allowRelativeScriptPath,
  );
  if (registeredScriptResult) return registeredScriptResult;

  const cmdTok = tokens[0];
  if (
    !cmdTok ||
    cmdTok.hasUnquotedGlob ||
    cmdTok.isEscapedParen ||
    cmdTok.value.includes('=') ||
    cmdTok.value.includes('/') ||
    !SAFE_COMMAND_NAME_RE.test(cmdTok.value)
  ) {
    return {
      allowed: false,
      reasonCode: 'invalid_command_name',
      detail: `非法命令名 '${cmdTok?.value ?? ''}'`,
    };
  }

  const cmd = cmdTok.value;
  const argTokens = tokens.slice(1);

  const globError = hasSafeGlobPlacement(tokens);
  if (globError) return globError;

  if (cmd === 'find') {
    return validateFindSegment(argTokens);
  }

  // Only `find` permits escaped parentheses `\(` / `\)`
  if (argTokens.some((t) => t.isEscapedParen)) {
    return {
      allowed: false,
      reasonCode: 'forbidden_metachar',
      detail: `${cmd} 不允许转义括号参数`,
    };
  }

  const args = argTokens.map((t) => t.value);

  // `echo` only writes to stdout (all redirections/substitutions already rejected above)
  if (cmd === 'echo') {
    return { allowed: true };
  }

  if (cmd === 'cd') {
    return validateCdSegment(args);
  }

  if (cmd === 'sed') {
    return validateReadOnlySedSegment(args);
  }

  if (cmd === 'git') {
    return validateGitSegment(argTokens);
  }

  if (cmd === 'senv') {
    return validateReadOnlySenvArgs(args);
  }

  if (cmd === 'grepom') {
    return validateReadOnlyGrepomArgs(argTokens);
  }

  const spec = COMMAND_SPECS.get(cmd);
  if (!spec) {
    return {
      allowed: false,
      reasonCode: 'command_not_allowed',
      detail: `命令 '${cmd}' 不在只读白名单中`,
    };
  }

  return validateSpecCommandSegment(cmd, argTokens, spec);
}

/**
 * Validates an already-tokenized single command segment directly without re-tokenizing
 * (prevents shell quote-smuggling via `tokens.join(' ')`).
 */
export function isSafeReadOnlyCommandTokens(
  tokens: readonly {
    readonly value: string;
    readonly hasUnquotedGlob?: boolean;
    readonly isEscapedParen?: boolean;
  }[],
  options?: ReadOnlyShellOptions,
): boolean {
  if (tokens.length === 0) return false;
  const shellTokens: ShellToken[] = [];
  for (const tok of tokens) {
    if (/[\r\n\0]/u.test(tok.value) || CONTROL_CHAR_RE.test(tok.value)) {
      return false;
    }
    shellTokens.push({
      value: tok.value,
      hasUnquotedGlob: Boolean(tok.hasUnquotedGlob),
      isEscapedParen: Boolean(tok.isEscapedParen),
    });
  }
  return validateReadOnlySegment(shellTokens, options, false).allowed;
}

/**
 * Single authoritative fail-closed read-only shell classifier shared across
 * `readonly` roles, `phaseGate`, `MainReadonlyGuard`, `OrchestrationOnlyGuard`,
 * `assessDangerousAction`, and `DecisionService`.
 */
export function classifyReadOnlyShellCommand(
  rawCommand: string,
  options?: ReadOnlyShellOptions,
): ReadOnlyShellCheckResult {
  const tokenized = tokenizeReadOnlySegments(rawCommand);
  if (!tokenized.ok) {
    return {
      allowed: false,
      reasonCode: tokenized.reasonCode,
      detail: tokenized.detail,
    };
  }
  let sawCd = false;
  for (const seg of tokenized.segments) {
    if ((sawCd || seg.tokens[0]?.value === 'cd') && seg.hasRelativeTmpRedirect) {
      return {
        allowed: false,
        reasonCode: 'unsafe_arguments',
        detail: 'cd 之后禁止重定向到相对路径 .tmp/（请改用绝对路径 /tmp/<rel>）',
      };
    }
    const res = validateReadOnlySegment(seg.tokens, options, !sawCd);
    if (!res.allowed) return res;
    if (seg.tokens[0]?.value === 'cd') {
      sawCd = true;
    }
  }
  return { allowed: true };
}

/**
 * Returns `true` ONLY when `rawCommand` is provably a read-only workspace inspection
 * command (strict command + option allowlist; no writes, redirections except standalone
 * `2>/dev/null` / `2>&1`, command substitutions, variable expansion, subshells, or bare globs).
 */
export function isSafeReadOnlyShellCommand(
  rawCommand: string,
  options?: ReadOnlyShellOptions,
): boolean {
  return classifyReadOnlyShellCommand(rawCommand, options).allowed;
}

/**
 * Alias kept for backward compatibility; unified onto `classifyReadOnlyShellCommand`
 * so `readonly` roles and read-only gates enforce one consistent allowlist boundary.
 */
export function isStrictReadOnlyShellCommand(
  command: string,
  options?: ReadOnlyShellOptions,
): boolean {
  return classifyReadOnlyShellCommand(command, options).allowed;
}

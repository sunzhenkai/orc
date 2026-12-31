/**
 * Zero-dependency, fail-closed shell statement AST parser for security/permission auditing.
 *
 * Parses single- or multi-line shell scripts into an ordered list of simple statements
 * (`assignment` | `command`) while resolving ONLY safe script-local static variable
 * assignments (`MAIN=/path` -> `"$MAIN"` / `${MAIN}`).
 *
 * Any dynamic or non-statically-verifiable shell construct fails closed (`{ ok: false }`):
 * - command substitution (`$(...)`, backticks)
 * - process substitution (`<(...)`, `>(...)`)
 * - subshells/groups (`(...)`, `{ ... }`)
 * - input/output redirections (except harmless `2>&1` and `2>/dev/null`)
 * - background operator (`&`)
 * - shell control flow / dynamic builtins (`if`/`for`/`while`/`eval`/`exec`/`source`/`export`/...)
 * - undefined or complex variable expansions (`$UNSET`, `${VAR:-x}`, `$1`, etc.)
 * - sensitive environment variable names (`GIT_*`, `LD_*`, `SSH_*`, `PATH`, `IFS`, etc.)
 */

export type ShellOperator = '&&' | '||' | ';' | '\n' | '|';

export interface ParsedShellCommand {
  readonly kind: 'command';
  readonly argv: readonly string[];
  readonly inlineEnv?: Readonly<Record<string, string>>;
  readonly precededBy?: ShellOperator;
  readonly negated?: boolean;
}

export interface ParsedShellAssignment {
  readonly kind: 'assignment';
  readonly name: string;
  readonly value: string;
  readonly precededBy?: ShellOperator;
}

export type ParsedShellStatement = ParsedShellCommand | ParsedShellAssignment;

export type ShellParseResult =
  | { readonly ok: true; readonly statements: readonly ParsedShellStatement[] }
  | { readonly ok: false; readonly reason: string };

const MAX_SHELL_SCRIPT_LENGTH = 8192;
const MAX_SHELL_STATEMENTS = 48;
const FORBIDDEN_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;
const VALID_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const FORBIDDEN_VAR_NAME_RE =
  /^(?:GIT_|LD_|DYLD_|SSH_|NODE_|PYTHON|RUBY|PERL|BASH_|ZDOTDIR$|ENV$|IFS$|PATH$|HOME$|SHELL$|TMPDIR$|HTTPS?_PROXY$|ALL_PROXY$|NO_PROXY$|GH_|GLAB_|GITLAB_|GITHUB_|NPM_|PNPM_|CARGO_|AWS_|GOOGLE_|AZURE_)/iu;
const UNQUOTED_VAR_UNSAFE_VALUE_RE = /[\s*?[\]{}<>|&;`$()'"\\]/u;

const FORBIDDEN_SHELL_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'select',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'function',
  'eval',
  'exec',
  'source',
  '.',
  'trap',
  'alias',
  'unalias',
  'command',
  'builtin',
  'export',
  'declare',
  'typeset',
  'readonly',
  'local',
  'unset',
  'shift',
  'return',
  'exit',
  'coproc',
  'time',
]);

interface RawWordToken {
  readonly value: string;
  readonly wasQuoted: boolean;
  /** True if this token had an unquoted `NAME=` prefix (eligible as a shell assignment). */
  readonly assignmentSplitIndex?: number;
}

function tryConsumeHarmlessStderrRedirect(input: string, index: number): number | undefined {
  const rest = input.slice(index);
  const m1 = /^2>&1(?=$|[\s;|&])/u.exec(rest);
  if (m1) return index + m1[0].length;
  const m2 = /^2>\s*\/dev\/null(?=$|[\s;|&])/u.exec(rest);
  if (m2) return index + m2[0].length;
  return undefined;
}

function resolveSimpleVarExpansion(
  input: string,
  dollarIndex: number,
  vars: ReadonlyMap<string, string>,
  inDoubleQuotes: boolean,
): { readonly ok: true; readonly value: string; readonly nextIndex: number } | { readonly ok: false; readonly reason: string } {
  const next = input[dollarIndex + 1];
  if (!next) {
    return { ok: false, reason: 'unresolved_or_dynamic_variable' };
  }
  if (next === '(') {
    return { ok: false, reason: 'command_substitution' };
  }
  if (next === '{') {
    const closeIdx = input.indexOf('}', dollarIndex + 2);
    if (closeIdx < 0) {
      return { ok: false, reason: 'unclosed_variable_expansion' };
    }
    const name = input.slice(dollarIndex + 2, closeIdx);
    if (!VALID_VAR_NAME_RE.test(name) || !vars.has(name)) {
      return { ok: false, reason: 'unresolved_or_dynamic_variable' };
    }
    const val = vars.get(name)!;
    if (!inDoubleQuotes && (!val || val.startsWith('-') || UNQUOTED_VAR_UNSAFE_VALUE_RE.test(val))) {
      return { ok: false, reason: 'unsafe_unquoted_variable_value' };
    }
    return { ok: true, value: val, nextIndex: closeIdx + 1 };
  }

  // Bare `$NAME`
  let end = dollarIndex + 1;
  if (!/[A-Za-z_]/u.test(next)) {
    return { ok: false, reason: 'unresolved_or_dynamic_variable' };
  }
  while (end < input.length && /[A-Za-z0-9_]/u.test(input[end]!)) {
    end += 1;
  }
  const name = input.slice(dollarIndex + 1, end);
  if (!vars.has(name)) {
    return { ok: false, reason: 'unresolved_or_dynamic_variable' };
  }
  const val = vars.get(name)!;
  if (!inDoubleQuotes && (!val || val.startsWith('-') || UNQUOTED_VAR_UNSAFE_VALUE_RE.test(val))) {
    return { ok: false, reason: 'unsafe_unquoted_variable_value' };
  }
  return { ok: true, value: val, nextIndex: end };
}

export function parseShellCommandAst(rawScript: string): ShellParseResult {
  if (typeof rawScript !== 'string') {
    return { ok: false, reason: 'empty' };
  }
  if (rawScript.length > MAX_SHELL_SCRIPT_LENGTH) {
    return { ok: false, reason: 'too_long' };
  }
  if (FORBIDDEN_CONTROL_CHAR_RE.test(rawScript)) {
    return { ok: false, reason: 'control_char' };
  }

  const input = rawScript.replace(/\r\n?/gu, '\n');
  if (!input.trim()) {
    return { ok: false, reason: 'empty' };
  }

  const statements: ParsedShellStatement[] = [];
  const vars = new Map<string, string>();

  let currentTokens: RawWordToken[] = [];
  let currentWord = '';
  let hasWord = false;
  let wordWasQuoted = false;
  let wordAssignmentSplitIndex: number | undefined;
  let pendingOp: ShellOperator | undefined;
  let awaitingOperandAfterBinaryOp = false;

  const flushWord = (): void => {
    if (!hasWord) return;
    currentTokens.push({
      value: currentWord,
      wasQuoted: wordWasQuoted,
      ...(wordAssignmentSplitIndex !== undefined
        ? { assignmentSplitIndex: wordAssignmentSplitIndex }
        : {}),
    });
    currentWord = '';
    hasWord = false;
    wordWasQuoted = false;
    wordAssignmentSplitIndex = undefined;
  };

  const finalizeStatement = (nextOp?: ShellOperator): string | undefined => {
    flushWord();
    if (currentTokens.length === 0) {
      if (
        awaitingOperandAfterBinaryOp &&
        (nextOp === undefined || nextOp === '&&' || nextOp === '||' || nextOp === '|' || nextOp === ';')
      ) {
        return 'empty_operand_after_operator';
      }
      if (nextOp === '&&' || nextOp === '||' || nextOp === '|') {
        return 'leading_binary_operator';
      }
      return undefined;
    }

    if (statements.length >= MAX_SHELL_STATEMENTS) {
      return 'too_many_statements';
    }

    for (const tok of currentTokens) {
      if (!tok.wasQuoted && (tok.value === '{' || tok.value === '}')) {
        return 'group_syntax';
      }
    }

    // Check pure static variable assignment (`NAME=VALUE`)
    if (
      currentTokens.length === 1 &&
      currentTokens[0]!.assignmentSplitIndex !== undefined &&
      pendingOp !== '|'
    ) {
      const tok = currentTokens[0]!;
      const eqIdx = tok.assignmentSplitIndex!;
      const name = tok.value.slice(0, eqIdx);
      const value = tok.value.slice(eqIdx + 1);
      if (VALID_VAR_NAME_RE.test(name)) {
        if (FORBIDDEN_VAR_NAME_RE.test(name)) {
          return 'forbidden_variable_name';
        }
        vars.set(name, value);
        statements.push({
          kind: 'assignment',
          name,
          value,
          ...(pendingOp ? { precededBy: pendingOp } : {}),
        });
        currentTokens = [];
        pendingOp = nextOp;
        awaitingOperandAfterBinaryOp = nextOp === '&&' || nextOp === '||' || nextOp === '|';
        return undefined;
      }
    }

    // Optional leading `!` negation before a command/pipeline
    let idx = 0;
    let negated = false;
    if (!currentTokens[0]!.wasQuoted && currentTokens[0]!.value === '!') {
      negated = true;
      idx = 1;
      if (idx >= currentTokens.length) {
        return 'dangling_negation';
      }
    }

    // Collect leading inline env assignments (`FOO=bar cmd ...`)
    const inlineEnv: Record<string, string> = {};
    let hasInlineEnv = false;
    while (idx < currentTokens.length && currentTokens[idx]!.assignmentSplitIndex !== undefined) {
      const tok = currentTokens[idx]!;
      const eqIdx = tok.assignmentSplitIndex!;
      const name = tok.value.slice(0, eqIdx);
      const value = tok.value.slice(eqIdx + 1);
      if (!VALID_VAR_NAME_RE.test(name)) break;
      if (FORBIDDEN_VAR_NAME_RE.test(name)) {
        return 'forbidden_variable_name';
      }
      inlineEnv[name] = value;
      hasInlineEnv = true;
      idx += 1;
    }

    if (idx >= currentTokens.length) {
      // Multiple assignments on one line (`A=1 B=2`): reject to keep semantics simple & unambiguous
      return 'multiple_assignments_in_statement';
    }

    const headToken = currentTokens[idx]!;
    if (!headToken.wasQuoted && FORBIDDEN_SHELL_KEYWORDS.has(headToken.value)) {
      return `forbidden_shell_keyword:${headToken.value}`;
    }

    const argv = currentTokens.slice(idx).map((t) => t.value);
    if (!argv[0]) {
      return 'empty_command_name';
    }

    statements.push({
      kind: 'command',
      argv,
      ...(hasInlineEnv ? { inlineEnv } : {}),
      ...(pendingOp ? { precededBy: pendingOp } : {}),
      ...(negated ? { negated: true } : {}),
    });

    currentTokens = [];
    pendingOp = nextOp;
    awaitingOperandAfterBinaryOp = nextOp === '&&' || nextOp === '||' || nextOp === '|';
    return undefined;
  };

  let i = 0;
  let quote: null | "'" | '"' = null;

  while (i < input.length) {
    const ch = input[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        i += 1;
        continue;
      }
      currentWord += ch;
      hasWord = true;
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        i += 1;
        continue;
      }
      if (ch === '`') {
        return { ok: false, reason: 'command_substitution' };
      }
      if (ch === '\\') {
        const next = input[i + 1];
        if (next === undefined) {
          return { ok: false, reason: 'unclosed_quote' };
        }
        if (next === '\n') {
          i += 2;
          continue;
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          currentWord += next;
          hasWord = true;
          i += 2;
          continue;
        }
        currentWord += ch + next;
        hasWord = true;
        i += 2;
        continue;
      }
      if (ch === '$') {
        const expanded = resolveSimpleVarExpansion(input, i, vars, true);
        if (!expanded.ok) return expanded;
        currentWord += expanded.value;
        hasWord = true;
        i = expanded.nextIndex;
        continue;
      }
      currentWord += ch;
      hasWord = true;
      i += 1;
      continue;
    }

    // Outside quotes
    if (ch === ' ' || ch === '\t') {
      flushWord();
      i += 1;
      continue;
    }

    // Line continuation `\` + `\n`
    if (ch === '\\' && input[i + 1] === '\n') {
      i += 2;
      continue;
    }

    // Comment `#` at word boundary
    if (ch === '#' && !hasWord) {
      while (i < input.length && input[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Statement separators
    if (ch === '\n') {
      // Allow newline immediately after `&&`, `||`, `|` as multiline continuation
      flushWord();
      if (currentTokens.length === 0 && awaitingOperandAfterBinaryOp) {
        i += 1;
        continue;
      }
      const err = finalizeStatement('\n');
      if (err) return { ok: false, reason: err };
      i += 1;
      continue;
    }

    if (ch === ';') {
      const err = finalizeStatement(';');
      if (err) return { ok: false, reason: err };
      i += 1;
      continue;
    }

    if (ch === '&') {
      if (input[i + 1] === '&') {
        const err = finalizeStatement('&&');
        if (err) return { ok: false, reason: err };
        i += 2;
        continue;
      }
      return { ok: false, reason: 'background_operator' };
    }

    if (ch === '|') {
      if (input[i + 1] === '|') {
        const err = finalizeStatement('||');
        if (err) return { ok: false, reason: err };
        i += 2;
        continue;
      }
      const err = finalizeStatement('|');
      if (err) return { ok: false, reason: err };
      i += 1;
      continue;
    }

    // Forbidden shell metacharacters outside quotes
    if (ch === '`') {
      return { ok: false, reason: 'command_substitution' };
    }
    if (ch === '(' || ch === ')') {
      return { ok: false, reason: 'subshell_or_group' };
    }
    if (ch === '<') {
      if (input[i + 1] === '(') {
        return { ok: false, reason: 'process_substitution' };
      }
      return { ok: false, reason: 'input_redirect' };
    }
    if (ch === '>') {
      if (input[i + 1] === '(') {
        return { ok: false, reason: 'process_substitution' };
      }
      // Harmless `2>&1` / `2>/dev/null` when `2` was accumulated as the entire current word
      if (hasWord && !wordWasQuoted && currentWord === '2') {
        const endIdx = tryConsumeHarmlessStderrRedirect(input, i - 1);
        if (endIdx !== undefined) {
          currentWord = '';
          hasWord = false;
          i = endIdx;
          continue;
        }
      }
      return { ok: false, reason: 'output_redirect' };
    }

    // Harmless `2>&1` / `2>/dev/null` at start of token
    if (ch === '2' && !hasWord && input[i + 1] === '>') {
      const endIdx = tryConsumeHarmlessStderrRedirect(input, i);
      if (endIdx !== undefined) {
        i = endIdx;
        continue;
      }
      return { ok: false, reason: 'output_redirect' };
    }

    if (ch === "'") {
      quote = "'";
      hasWord = true;
      wordWasQuoted = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      hasWord = true;
      wordWasQuoted = true;
      i += 1;
      continue;
    }

    if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined) {
        return { ok: false, reason: 'dangling_escape' };
      }
      currentWord += next;
      hasWord = true;
      i += 2;
      continue;
    }

    if (ch === '$') {
      const expanded = resolveSimpleVarExpansion(input, i, vars, false);
      if (!expanded.ok) return expanded;
      currentWord += expanded.value;
      hasWord = true;
      i = expanded.nextIndex;
      continue;
    }

    // Record first unquoted `=` position if prefix is a valid variable name
    if (
      ch === '=' &&
      wordAssignmentSplitIndex === undefined &&
      !wordWasQuoted &&
      hasWord &&
      VALID_VAR_NAME_RE.test(currentWord)
    ) {
      wordAssignmentSplitIndex = currentWord.length;
    }

    currentWord += ch;
    hasWord = true;
    i += 1;
  }

  if (quote !== null) {
    return { ok: false, reason: 'unclosed_quote' };
  }

  const endErr = finalizeStatement(undefined);
  if (endErr) return { ok: false, reason: endErr };
  if (statements.length === 0) {
    return { ok: false, reason: 'empty' };
  }

  return { ok: true, statements };
}

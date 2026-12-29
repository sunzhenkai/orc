import { normalizeSafeHttpGetHosts } from './decision.js';
import {
  extractKubectlExecInnerTokens,
  isSafeReadOnlyCommandTokens,
  isSafeReadOnlyShellCommand,
  isSafeSenvEnvExportArgs,
  matchSafeTmpStdoutRedirectInfo,
  validateReadOnlySenvArgs,
} from './readonly-shell.js';

const MAX_COMMAND_LENGTH = 8192;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=[\s\S]*$/u;
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD']);
const SAFE_OUTPUT_TARGETS = new Set(['/dev/null', '-']);

const SAFE_PIPE_FILTER_CMDS = new Set([
  'jq',
  'head',
  'tail',
  'wc',
  'rg',
  'grep',
  'cut',
  'sort',
  'tr',
  'cat',
  'uniq',
]);

const SAFE_LOCAL_BUILD_PIPE_CMDS = new Set([
  'head',
  'tail',
  'rg',
  'grep',
  'wc',
  'cat',
  'sort',
  'uniq',
]);

const SAFE_PKG_SCRIPTS = new Set([
  'build',
  'test',
  'typecheck',
  'lint',
  'check',
  'tsc',
  'vitest',
]);

const SAFE_GO_SUBCMDS = new Set(['test', 'build', 'vet', 'list']);
const SAFE_CARGO_SUBCMDS = new Set(['test', 'build', 'check']);
const SAFE_BUF_SUBCMDS = new Set(['generate', 'lint']);

const CURL_VALUE_FLAGS = new Set([
  '-H', '--header', '-A', '--user-agent', '-u', '--user', '-e', '--referer',
  '-b', '--cookie', '-w', '--write-out', '-m', '--max-time', '--connect-timeout',
  '--retry', '--retry-delay', '--retry-max-time', '--resolve', '--proxy', '-x',
  '--cacert', '--cert', '--key', '--interface', '--limit-rate', '-r', '--range',
  '--proto', '--proto-redir', '--max-redirs', '--max-filesize',
]);

const CURL_FORBIDDEN_LONG_FLAGS = new Set([
  '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii',
  '--form', '--form-string', '--upload-file', '--json', '--remote-name',
  '--remote-name-all', '--output-dir', '--remote-header-name', '--dump-header',
  '--cookie-jar', '--config', '--trace', '--trace-ascii', '--next',
]);

const WGET_FORBIDDEN_LONG_FLAGS = new Set([
  '--post-data', '--post-file', '--body-data', '--body-file',
  '--directory-prefix', '--input-file', '--append-output',
  '--save-cookies', '--save-headers', '--mirror', '--recursive',
  '--convert-links', '--page-requisites',
]);

const WGET_VALUE_FLAGS = new Set([
  '--header', '-U', '--user-agent', '-T', '--timeout', '-t', '--tries',
  '--wait', '--referer', '--user', '--password', '--http-user', '--http-password',
  '--ca-certificate', '--certificate', '--private-key', '--max-redirect',
]);

const SAFE_PYTHON_IMPORTS = new Set([
  'json', 'sys', 're', 'math', 'datetime', 'collections', 'itertools',
  'functools', 'operator', 'statistics', 'textwrap', 'pprint', 'csv',
  'base64', 'decimal', 'typing',
]);

const FORBIDDEN_PYTHON_RE =
  /\b(?:shutil|subprocess|popen|pathlib|requests|httpx|aiohttp|urllib|socket|ftplib|smtplib|paramiko|ctypes|sqlite3|psycopg\w*|pymysql|redis|pickle|marshal|importlib|builtins|__import__|__subclasses__|__builtins__|__class__|__globals__|__loader__|__spec__)\b|\bhttp\s*\.\s*client\b|\bos\s*\.\s*(?:remove|unlink|system|popen|rmdir|removedirs|rename|replace|chmod|chown|kill|exec\w*|spawn\w*|fork|mkdir|makedirs|truncate|write|open)\b|\b(?:exec|eval|compile|getattr|setattr|delattr|globals|locals)\s*\(|\.(?:unlink|rmtree|rmdir|write_text|write_bytes)\s*\(|\bfs\s*\.\s*(?:rm|unlink|write)\w*\b/iu;

const FORBIDDEN_NODE_RE =
  /\b(?:child_process|execSync|execFile|execFileSync|spawn|spawnSync|fork|worker_threads|cluster|vm|dgram|tls|dns|http2|XMLHttpRequest|WebSocket|shutil|subprocess|popen|urllib|__import__|rmSync|rmdirSync|unlinkSync|writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|renameSync|copyFileSync|cpSync|chmodSync|chownSync|truncateSync|openSync|createWriteStream)\b|\b(?:http|https|net)\s*\.\s*(?:request|get|createServer|connect)\b|\bhttp\s*\.\s*client\b|\brequests\s*\.\s*(?:post|put|delete|patch|request)\b|\bfetch\s*\(|\b(?:eval|exec|Function)\s*\(|\bimport\s*\(|\bprocess\s*\.\s*(?:kill|chdir|dlopen|binding)\b|\bfs\s*\.\s*(?:rm|rmdir|unlink|write|append|mkdir|mkdtemp|rename|copyFile|cp|chmod|chown|lchmod|lchown|truncate|ftruncate|open|createWriteStream|link|symlink|utimes|lutimes|promises)\w*\b/iu;

interface ParsedToken {
  readonly value: string;
  readonly commandSubs: readonly string[];
  readonly hasUnquotedGlob: boolean;
  readonly doubleQuotedOnly: boolean;
}

interface ParsedStatement {
  readonly raw: string;
  readonly stages: readonly ParsedToken[][];
  readonly hasRedirect: boolean;
  readonly hasRelativeTmpRedirect: boolean;
}

function parseShellStatements(
  rawCmd: string,
  allowCommandSub: boolean,
  allowTmpRedirect = true,
): readonly ParsedStatement[] | null {
  const normalized = rawCmd.replace(/\r\n/gu, '\n').trim();
  if (!normalized || normalized.length > MAX_COMMAND_LENGTH || CONTROL_CHAR_RE.test(normalized)) {
    return null;
  }

  const statements: ParsedStatement[] = [];
  let stages: ParsedToken[][] = [];
  let tokens: ParsedToken[] = [];
  let buf = '';
  let hasToken = false;
  let tokenSubs: string[] = [];
  let tokenHasUnquotedGlob = false;
  let tokenDoubleQuotedSegments = 0;
  let tokenHasNonDoubleQuotedPart = false;
  let stmtStart = 0;
  let pendingAnd = false;
  let pendingPipe = false;
  let stmtHasRedirect = false;
  let stmtHasRelativeTmpRedirect = false;

  const beginToken = (): void => {
    hasToken = true;
    pendingPipe = false;
  };

  const flushToken = (): void => {
    if (!hasToken) return;
    tokens.push({
      value: buf,
      commandSubs: tokenSubs,
      hasUnquotedGlob: tokenHasUnquotedGlob,
      doubleQuotedOnly: tokenDoubleQuotedSegments === 1 && !tokenHasNonDoubleQuotedPart,
    });
    buf = '';
    hasToken = false;
    tokenSubs = [];
    tokenHasUnquotedGlob = false;
    tokenDoubleQuotedSegments = 0;
    tokenHasNonDoubleQuotedPart = false;
  };

  const flushStage = (): boolean => {
    flushToken();
    if (tokens.length === 0) return false;
    stages.push(tokens);
    tokens = [];
    return true;
  };

  const flushStatement = (endIdx: number): boolean => {
    flushToken();
    if (tokens.length > 0) {
      stages.push(tokens);
      tokens = [];
    } else if (pendingPipe) {
      return false;
    }
    if (stages.length === 0) return !pendingAnd && !stmtHasRedirect;
    statements.push({
      raw: normalized.slice(stmtStart, endIdx).trim(),
      stages,
      hasRedirect: stmtHasRedirect,
      hasRelativeTmpRedirect: stmtHasRelativeTmpRedirect,
    });
    stages = [];
    pendingAnd = false;
    pendingPipe = false;
    stmtHasRedirect = false;
    stmtHasRelativeTmpRedirect = false;
    return true;
  };

  const readCommandSub = (startIdx: number): { readonly endIdx: number; readonly inner: string } | null => {
    let depth = 1;
    let j = startIdx;
    let q: "'" | '"' | null = null;
    while (j < normalized.length) {
      const c = normalized[j]!;
      if (q === "'") {
        if (c === "'") q = null;
        j += 1;
        continue;
      }
      if (q === '"') {
        if (c === '\\') {
          if (j + 1 >= normalized.length) return null;
          j += 2;
          continue;
        }
        if (c === '`' || (c === '$' && normalized[j + 1] === '(')) return null;
        if (c === '"') q = null;
        j += 1;
        continue;
      }
      if (c === '\\') {
        if (j + 1 >= normalized.length) return null;
        j += 2;
        continue;
      }
      if (c === "'" || c === '"') {
        q = c;
        j += 1;
        continue;
      }
      if (c === '`' || (c === '$' && normalized[j + 1] === '(')) return null;
      if (c === '(') depth += 1;
      else if (c === ')') {
        depth -= 1;
        if (depth === 0) {
          return { endIdx: j + 1, inner: normalized.slice(startIdx, j).trim() };
        }
      }
      j += 1;
    }
    return null;
  };

  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;

    if (ch === ' ' || ch === '\t') {
      flushToken();
      i += 1;
      continue;
    }

    if (ch === ';' || ch === '\n') {
      if (pendingPipe) return null;
      if (!flushStatement(i)) return null;
      i += 1;
      stmtStart = i;
      continue;
    }

    if (ch === '&') {
      if (normalized[i + 1] !== '&' || pendingPipe) return null;
      if (!flushStatement(i)) return null;
      pendingAnd = true;
      i += 2;
      stmtStart = i;
      continue;
    }

    if (ch === '|') {
      if (normalized[i + 1] === '|') return null;
      if (!flushStage()) return null;
      pendingPipe = true;
      i += 1;
      continue;
    }

    if (!hasToken) {
      const rest = normalized.slice(i);
      const stderrRedir = /^(?:2>&1|2>\s*\/dev\/null)(?=$|[\s;|&])/u.exec(rest);
      if (stderrRedir) {
        i += stderrRedir[0].length;
        continue;
      }
      if (ch === '>' || (ch === '1' && normalized[i + 1] === '>')) {
        if (!allowTmpRedirect) return null;
        const redir = matchSafeTmpStdoutRedirectInfo(normalized, i);
        if (redir === null) return null;
        stmtHasRedirect = true;
        if (redir.isRelative) {
          stmtHasRelativeTmpRedirect = true;
        }
        i = redir.endIdx;
        continue;
      }
      if (ch === '#') return null;
    }

    if (ch === '>' || ch === '<' || ch === '`' || ch === '(' || ch === ')') {
      return null;
    }

    if (ch === '$' && normalized[i + 1] === '(') {
      if (!allowCommandSub) return null;
      const sub = readCommandSub(i + 2);
      if (!sub || !sub.inner) return null;
      beginToken();
      tokenHasNonDoubleQuotedPart = true;
      buf += `$(${sub.inner})`;
      tokenSubs.push(sub.inner);
      i = sub.endIdx;
      continue;
    }

    if (ch === "'") {
      const end = normalized.indexOf("'", i + 1);
      if (end < 0) return null;
      beginToken();
      tokenHasNonDoubleQuotedPart = true;
      buf += normalized.slice(i + 1, end);
      i = end + 1;
      continue;
    }

    if (ch === '"') {
      beginToken();
      tokenDoubleQuotedSegments += 1;
      i += 1;
      let closed = false;
      while (i < normalized.length) {
        const dc = normalized[i]!;
        if (dc === '\\') {
          if (i + 1 >= normalized.length) return null;
          const next = normalized[i + 1]!;
          if (next === '\n') {
            i += 2;
            continue;
          }
          buf += next === '"' || next === '\\' || next === '$' || next === '`' ? next : `\\${next}`;
          i += 2;
          continue;
        }
        if (dc === '`') return null;
        if (dc === '$' && normalized[i + 1] === '(') {
          if (!allowCommandSub) return null;
          const sub = readCommandSub(i + 2);
          if (!sub || !sub.inner) return null;
          buf += `$(${sub.inner})`;
          tokenSubs.push(sub.inner);
          i = sub.endIdx;
          continue;
        }
        if (dc === '"') {
          closed = true;
          i += 1;
          break;
        }
        buf += dc;
        i += 1;
      }
      if (!closed) return null;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= normalized.length) return null;
      beginToken();
      tokenHasNonDoubleQuotedPart = true;
      buf += normalized[i + 1]!;
      i += 2;
      continue;
    }

    beginToken();
    tokenHasNonDoubleQuotedPart = true;
    if (ch === '*' || ch === '?' || ch === '[') {
      tokenHasUnquotedGlob = true;
    }
    buf += ch;
    i += 1;
  }

  if (pendingPipe || !flushStatement(normalized.length)) return null;
  if (statements.length === 0) return null;
  for (const stmt of statements) {
    for (const stage of stmt.stages) {
      if (stage.some((t) => t.value === '{' || t.value === '}')) return null;
    }
  }
  return statements;
}

function isSafeCommandSubInner(inner: string): boolean {
  const parsed = parseShellStatements(inner, false, false);
  if (!parsed || parsed.length !== 1 || parsed[0]!.stages.length !== 1 || parsed[0]!.hasRedirect) {
    return false;
  }
  return isSafeReadOnlyShellCommand(inner);
}

function isSafeSenvEnvExportSub(inner: string): boolean {
  const parsed = parseShellStatements(inner, false, false);
  if (!parsed || parsed.length !== 1 || parsed[0]!.stages.length !== 1 || parsed[0]!.hasRedirect) {
    return false;
  }
  const tokens = parsed[0]!.stages[0]!.map((t) => t.value);
  return tokens.length >= 3 && tokens[0] === 'senv' && isSafeSenvEnvExportArgs(tokens.slice(1));
}

function isHarmlessAssignmentToken(tok: ParsedToken, allowSafeSub: boolean): boolean {
  if (!ENV_ASSIGN_RE.test(tok.value)) return false;
  if (tok.commandSubs.length === 0) return true;
  if (!allowSafeSub) return false;
  return tok.commandSubs.every(isSafeCommandSubInner);
}

function isHarmlessAssignmentStatement(stmt: ParsedStatement): boolean {
  if (stmt.hasRedirect || stmt.stages.length !== 1) return false;
  const stage = stmt.stages[0]!;
  if (stage.length === 0) return false;
  const startIdx = stage[0]!.value === 'export' && stage[0]!.commandSubs.length === 0 ? 1 : 0;
  if (startIdx >= stage.length) return false;
  return stage.slice(startIdx).every((t) => isHarmlessAssignmentToken(t, true));
}

function isSafeSenvPrefixStatement(stmt: ParsedStatement): boolean {
  if (stmt.hasRedirect || stmt.stages.length !== 1) return false;
  const stage = stmt.stages[0]!;
  if (stage.length === 0) return false;

  // Direct read-only `senv env get | text get | env export` prefix statement
  if (stage[0]!.value === 'senv' && stage.every((t) => t.commandSubs.length === 0)) {
    return validateReadOnlySenvArgs(stage.slice(1).map((t) => t.value)).allowed;
  }

  // Exact double-quoted `eval "$(senv env export ...)"` idiom only (reject unquoted word-splitting form)
  if (
    stage.length === 2 &&
    stage[0]!.value === 'eval' &&
    stage[0]!.commandSubs.length === 0 &&
    stage[1]!.doubleQuotedOnly &&
    stage[1]!.commandSubs.length === 1 &&
    stage[1]!.value === `$(${stage[1]!.commandSubs[0]!})`
  ) {
    return isSafeSenvEnvExportSub(stage[1]!.commandSubs[0]!);
  }

  return false;
}

function isSafeSedReadOnly(args: readonly string[]): boolean {
  let hasQuiet = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place=')) {
      return false;
    }
    if (a === '-n' || a === '--quiet' || a === '--silent') {
      hasQuiet = true;
      continue;
    }
    if (a.startsWith('-') && !a.startsWith('--') && a.length > 1) {
      if (a.includes('i') || a.includes('f')) return false;
      if (a.includes('n')) hasQuiet = true;
      continue;
    }
    if (a === '-f' || a === '--file' || a.startsWith('--file=')) return false;
    if (/(?:^|[;\s\d$,])(?:w|W|e)\b/u.test(a)) return false;
  }
  return hasQuiet;
}

function isSafeReadOnlyFilterStage(
  tokens: readonly string[],
  allowedBaseCmds: ReadonlySet<string>,
): boolean {
  if (tokens.length === 0) return false;
  const cmd = tokens[0]!;
  const args = tokens.slice(1);
  if (cmd === 'sed') return isSafeSedReadOnly(args);
  if (!allowedBaseCmds.has(cmd)) return false;
  if (cmd === 'sort') {
    for (const a of args) {
      if (a === '-o' || a.startsWith('-o') || a === '--output' || a.startsWith('--output=')) {
        return false;
      }
    }
  }
  return true;
}

function isSafeStdinJsonPythonCode(code: string): boolean {
  const trimmed = code.trim();
  if (!trimmed || FORBIDDEN_PYTHON_RE.test(trimmed)) return false;
  if (/\bopen\s*\(/u.test(trimmed)) return false;

  const importRe = /(?:^|[;:\n])\s*(?:from\s+([A-Za-z_][\w.]*)\s+import\b|import\s+([^;\n]+))/gu;
  for (const match of trimmed.matchAll(importRe)) {
    if (match[1]) {
      const rootMod = match[1].split('.')[0]!;
      if (!SAFE_PYTHON_IMPORTS.has(rootMod)) return false;
    } else if (match[2]) {
      for (const part of match[2].split(',')) {
        const mod = part.trim().split(/\s+/u)[0]?.split('.')[0];
        if (!mod || !SAFE_PYTHON_IMPORTS.has(mod)) return false;
      }
    }
  }

  return /\bsys\s*\.\s*stdin\b/u.test(trimmed);
}

function isSafeStdinJsonNodeCode(code: string): boolean {
  const trimmed = code.trim();
  if (!trimmed || FORBIDDEN_NODE_RE.test(trimmed)) return false;

  for (const match of trimmed.matchAll(/\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/gu)) {
    const mod = match[2]!;
    if (mod !== 'fs' && mod !== 'node:fs') return false;
  }
  if (/\brequire\s*\((?!\s*['"](?:node:)?fs['"]\s*\))/u.test(trimmed)) return false;

  for (const match of trimmed.matchAll(/\breadFileSync\s*\(([^)]*)\)/gu)) {
    const firstArg = match[1]!.split(',')[0]?.trim() ?? '';
    if (firstArg !== '0' && firstArg !== "'/dev/stdin'" && firstArg !== '"/dev/stdin"') {
      return false;
    }
  }

  const readsStdin =
    /\bprocess\s*\.\s*stdin\b/u.test(trimmed) ||
    /\breadFileSync\s*\(\s*(?:0|['"]\/dev\/stdin['"])/u.test(trimmed);
  return readsStdin;
}

function isSafeReadOnlyHttpPostStage(stage: readonly ParsedToken[]): boolean {
  if (stage.length === 0 || stage.some((t) => t.commandSubs.length > 0)) return false;
  const tokens = stage.map((t) => t.value);
  const cmd = tokens[0]!;
  if (isSafeReadOnlyFilterStage(tokens, SAFE_PIPE_FILTER_CMDS)) return true;

  if (cmd === 'python3' || cmd === 'python') {
    if (tokens.length === 3 && tokens[1] === '-m' && tokens[2] === 'json.tool') return true;
    const cIdx = tokens[1] === '-u' ? 2 : 1;
    if (tokens.length === cIdx + 2 && tokens[cIdx] === '-c') {
      return isSafeStdinJsonPythonCode(tokens[cIdx + 1]!);
    }
    return false;
  }

  if (cmd === 'node') {
    if (tokens.length === 3 && (tokens[1] === '-e' || tokens[1] === '--eval')) {
      return isSafeStdinJsonNodeCode(tokens[2]!);
    }
    return false;
  }

  return false;
}

function extractExplicitHttpHost(rawTarget: string): {
  readonly hasScheme: boolean;
  readonly allowedScheme: boolean;
  readonly host?: string;
} {
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//u.exec(rawTarget);
  if (!schemeMatch) return { hasScheme: false, allowedScheme: true };
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    return { hasScheme: true, allowedScheme: false };
  }
  const afterScheme = rawTarget.slice(schemeMatch[0].length);
  const authority = afterScheme.split(/[/?#]/u, 1)[0] ?? '';
  if (!authority || authority.includes('$')) {
    return { hasScheme: true, allowedScheme: true };
  }
  const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const host = hostPort.startsWith('[')
    ? hostPort.slice(1, hostPort.indexOf(']') > 0 ? hostPort.indexOf(']') : hostPort.length)
    : hostPort.split(':', 1)[0] ?? '';
  const cleaned = host.trim().toLowerCase();
  return cleaned
    ? { hasScheme: true, allowedScheme: true, host: cleaned }
    : { hasScheme: true, allowedScheme: true };
}

function hostMatchesSafeList(host: string, normalizedHosts: readonly string[]): boolean {
  for (const pattern of normalizedHosts) {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

function validateCurlStage(args: readonly string[]): readonly string[] | null {
  const targets: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (a === '-X' || a === '--request') {
      const method = args[i + 1]?.toUpperCase();
      if (!method || !SAFE_HTTP_METHODS.has(method)) return null;
      i += 1;
      continue;
    }
    if (a.startsWith('--request=')) {
      if (!SAFE_HTTP_METHODS.has(a.slice('--request='.length).toUpperCase())) return null;
      continue;
    }
    if (a === '-o' || a === '--output') {
      const target = args[i + 1];
      if (!target || !SAFE_OUTPUT_TARGETS.has(target)) return null;
      i += 1;
      continue;
    }
    if (a.startsWith('--output=')) {
      if (!SAFE_OUTPUT_TARGETS.has(a.slice('--output='.length))) return null;
      continue;
    }
    if (a === '--url') {
      const target = args[i + 1];
      if (!target) return null;
      targets.push(target);
      i += 1;
      continue;
    }
    if (a.startsWith('--url=')) {
      targets.push(a.slice('--url='.length));
      continue;
    }
    if (a.startsWith('--')) {
      const flagName = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
      if (CURL_FORBIDDEN_LONG_FLAGS.has(flagName)) return null;
      if (!a.includes('=') && CURL_VALUE_FLAGS.has(flagName)) i += 1;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      if (CURL_VALUE_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      for (let k = 1; k < a.length; k += 1) {
        const flag = a[k]!;
        if ('dFTOJcDK:'.includes(flag)) return null;
        if (flag === 'X') {
          const rest = a.slice(k + 1) || args[i + 1];
          if (!rest || !SAFE_HTTP_METHODS.has(rest.toUpperCase())) return null;
          if (!a.slice(k + 1)) i += 1;
          break;
        }
        if (flag === 'o') {
          const rest = a.slice(k + 1) || args[i + 1];
          if (!rest || !SAFE_OUTPUT_TARGETS.has(rest)) return null;
          if (!a.slice(k + 1)) i += 1;
          break;
        }
        if ('HAuebwmxr'.includes(flag)) {
          if (!a.slice(k + 1)) i += 1;
          break;
        }
      }
      continue;
    }
    targets.push(a);
  }
  return targets.length > 0 ? targets : null;
}

function validateWgetStage(args: readonly string[]): readonly string[] | null {
  const targets: string[] = [];
  let hasReadOnlyOutputMode = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (a === '--spider') {
      hasReadOnlyOutputMode = true;
      continue;
    }
    if (a === '--method') {
      const method = args[i + 1]?.toUpperCase();
      if (!method || !SAFE_HTTP_METHODS.has(method)) return null;
      i += 1;
      continue;
    }
    if (a.startsWith('--method=')) {
      if (!SAFE_HTTP_METHODS.has(a.slice('--method='.length).toUpperCase())) return null;
      continue;
    }
    if (a === '-O' || a === '--output-document') {
      const target = args[i + 1];
      if (!target || !SAFE_OUTPUT_TARGETS.has(target)) return null;
      hasReadOnlyOutputMode = true;
      i += 1;
      continue;
    }
    if (a.startsWith('--output-document=')) {
      if (!SAFE_OUTPUT_TARGETS.has(a.slice('--output-document='.length))) return null;
      hasReadOnlyOutputMode = true;
      continue;
    }
    if (a === '-o' || a === '--output-file') {
      const target = args[i + 1];
      if (!target || !SAFE_OUTPUT_TARGETS.has(target)) return null;
      i += 1;
      continue;
    }
    if (a.startsWith('--output-file=')) {
      if (!SAFE_OUTPUT_TARGETS.has(a.slice('--output-file='.length))) return null;
      continue;
    }
    if (a.startsWith('--')) {
      const flagName = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
      if (WGET_FORBIDDEN_LONG_FLAGS.has(flagName)) return null;
      if (!a.includes('=') && WGET_VALUE_FLAGS.has(flagName)) i += 1;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      if (WGET_VALUE_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      for (let k = 1; k < a.length; k += 1) {
        const flag = a[k]!;
        if ('Piamrkp'.includes(flag)) return null;
        if (flag === 'O') {
          const rest = a.slice(k + 1) || args[i + 1];
          if (!rest || !SAFE_OUTPUT_TARGETS.has(rest)) return null;
          hasReadOnlyOutputMode = true;
          if (!a.slice(k + 1)) i += 1;
          break;
        }
        if (flag === 'o') {
          const rest = a.slice(k + 1) || args[i + 1];
          if (!rest || !SAFE_OUTPUT_TARGETS.has(rest)) return null;
          if (!a.slice(k + 1)) i += 1;
          break;
        }
        if ('UTt'.includes(flag)) {
          if (!a.slice(k + 1)) i += 1;
          break;
        }
      }
      continue;
    }
    targets.push(a);
  }

  return hasReadOnlyOutputMode && targets.length > 0 ? targets : null;
}

export function isSafeReadOnlyHttpGetCommand(
  rawCmd: string,
  safeHttpGetHosts?: readonly string[],
): boolean {
  const statements = parseShellStatements(rawCmd, true, true);
  if (!statements || statements.length === 0) return false;

  for (let i = 0; i < statements.length - 1; i += 1) {
    const prefixStmt = statements[i]!;
    if (!isHarmlessAssignmentStatement(prefixStmt) && !isSafeSenvPrefixStatement(prefixStmt)) {
      return false;
    }
  }

  const httpStmt = statements[statements.length - 1]!;
  const primaryStage = httpStmt.stages[0]!;
  let cmdIdx = 0;
  while (
    cmdIdx < primaryStage.length &&
    isHarmlessAssignmentToken(primaryStage[cmdIdx]!, true)
  ) {
    cmdIdx += 1;
  }
  let cmdTokens = primaryStage.slice(cmdIdx);
  if (cmdTokens.length < 2 || cmdTokens.some((t) => t.commandSubs.length > 0)) return false;

  if (cmdTokens[0]!.value === 'kubectl') {
    const extracted = extractKubectlExecInnerTokens(cmdTokens.slice(1));
    if (!extracted.ok) return false;
    cmdTokens = [...extracted.innerTokens];
    if (cmdTokens.length < 2) return false;
  }

  const cmd = cmdTokens[0]!.value;
  const args = cmdTokens.slice(1).map((t) => t.value);
  const targets =
    cmd === 'curl'
      ? validateCurlStage(args)
      : cmd === 'wget'
        ? validateWgetStage(args)
        : null;
  if (!targets) return false;

  const normalizedHosts = normalizeSafeHttpGetHosts(safeHttpGetHosts);
  for (const target of targets) {
    const parsed = extractExplicitHttpHost(target);
    if (!parsed.allowedScheme) return false;
    if (parsed.host && normalizedHosts.length > 0 && !hostMatchesSafeList(parsed.host, normalizedHosts)) {
      return false;
    }
  }

  for (const postStage of httpStmt.stages.slice(1)) {
    if (!isSafeReadOnlyHttpPostStage(postStage)) return false;
  }

  return true;
}

function isSafeCoreBuildOrTestCommand(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const [cmd, sub, sub2] = tokens;
  if (!cmd) return false;

  if (cmd === 'go') {
    if (!sub || !SAFE_GO_SUBCMDS.has(sub)) return false;
    return !tokens.slice(2).some((a) => a === '-exec' || a.startsWith('-exec=') || a === '-toolexec' || a.startsWith('-toolexec='));
  }
  if (cmd === 'tsc' || cmd === 'vitest' || cmd === 'pytest' || cmd === 'protoc') {
    return true;
  }
  if (cmd === 'npx') {
    let idx = 1;
    while (idx < tokens.length && (tokens[idx] === '-y' || tokens[idx] === '--yes' || tokens[idx] === '--no' || tokens[idx] === '--no-install')) {
      idx += 1;
    }
    const tool = tokens[idx];
    return tool === 'tsc' || tool === 'vitest';
  }
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') {
    if (!sub) return false;
    const script = sub === 'run' || sub === 'exec' ? sub2 : sub;
    return Boolean(script && SAFE_PKG_SCRIPTS.has(script));
  }
  if (cmd === 'cargo') {
    return Boolean(sub && SAFE_CARGO_SUBCMDS.has(sub));
  }
  if (cmd === 'buf') {
    return Boolean(sub && SAFE_BUF_SUBCMDS.has(sub));
  }
  return false;
}

export function isSafeLocalBuildOrTestCommand(rawCmd: string): boolean {
  if (!rawCmd || rawCmd.includes('`')) return false;
  const statements = parseShellStatements(rawCmd, true, true);
  if (!statements || statements.length === 0) return false;

  let hasCoreCommand = false;
  let sawCd = false;
  for (const stmt of statements) {
    if (sawCd && stmt.hasRelativeTmpRedirect) {
      return false;
    }

    if (isSafeReadOnlyShellCommand(stmt.raw)) {
      if (stmt.stages.some((st) => st[0]?.value === 'cd')) {
        sawCd = true;
      }
      hasCoreCommand = true;
      continue;
    }

    if (isHarmlessAssignmentStatement(stmt) || isSafeSenvPrefixStatement(stmt)) {
      continue;
    }

    const primaryStage = stmt.stages[0]!;
    let cmdIdx = 0;
    while (
      cmdIdx < primaryStage.length &&
      isHarmlessAssignmentToken(primaryStage[cmdIdx]!, false)
    ) {
      cmdIdx += 1;
    }
    const primaryCmdTokens = primaryStage.slice(cmdIdx);
    if (primaryCmdTokens.length === 0 || primaryCmdTokens.some((t) => t.commandSubs.length > 0)) {
      return false;
    }
    const cmdTokens = primaryCmdTokens.map((t) => t.value);

    if (cmdTokens[0] === 'cd') {
      if (cmdTokens.length !== 2 || stmt.stages.length !== 1 || stmt.hasRedirect) return false;
      sawCd = true;
      continue;
    }

    if (
      !isSafeCoreBuildOrTestCommand(cmdTokens) &&
      !isSafeReadOnlyCommandTokens(primaryCmdTokens)
    ) {
      return false;
    }

    for (const postStage of stmt.stages.slice(1)) {
      if (
        postStage.some((t) => t.commandSubs.length > 0) ||
        !isSafeReadOnlyFilterStage(postStage.map((t) => t.value), SAFE_LOCAL_BUILD_PIPE_CMDS)
      ) {
        return false;
      }
    }
    hasCoreCommand = true;
  }

  return hasCoreCommand;
}

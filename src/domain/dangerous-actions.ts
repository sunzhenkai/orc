import fs from 'node:fs';
import path from 'node:path';
import { extractInternalOrcMcpToolName, isInternalOrcMcpServerName } from './internal-mcp.js';
import { inferToolKind, type PermissionRequest } from 'harnix';
import {
  extractShellCommandFromRequest,
  isSafeReadOnlyShellCommand,
} from './readonly-shell.js';

export const DANGEROUS_ACTION_CATEGORIES = [
  'remote_publish',
  'git_destructive',
  'fs_destructive',
  'data_destructive',
  'infra_change',
  'privilege_escalation',
] as const;

export type DangerousActionCategory = (typeof DANGEROUS_ACTION_CATEGORIES)[number];

export const DANGEROUS_INFERRED_KIND_PREFIX = 'danger:';

export interface DangerousActionAssessment {
  readonly category: DangerousActionCategory;
  readonly reasonKey: string;
  readonly matched: string;
}

export type TurnDangerGrantMatcherId = 'git_push' | 'grepom_push' | 'orc_github_issue_create';

export interface DetailedDangerousActionAssessment extends DangerousActionAssessment {
  readonly matcherId?: TurnDangerGrantMatcherId;
}

export interface AssessDangerousActionOptions {
  readonly cwd?: string;
}

export function formatDangerousInferredKind(category: DangerousActionCategory): string {
  return `${DANGEROUS_INFERRED_KIND_PREFIX}${category}`;
}

export function parseDangerousCategoryFromKind(
  kind: string,
): DangerousActionCategory | undefined {
  if (!kind.startsWith(DANGEROUS_INFERRED_KIND_PREFIX)) return undefined;
  const raw = kind.slice(DANGEROUS_INFERRED_KIND_PREFIX.length);
  return (DANGEROUS_ACTION_CATEGORIES as readonly string[]).includes(raw)
    ? (raw as DangerousActionCategory)
    : undefined;
}

export function isDangerousInferredKind(kind: string): boolean {
  return parseDangerousCategoryFromKind(kind) !== undefined;
}

const GENERIC_MCP_WRAPPER_TOOLS = new Set(['call_mcp_tool', 'mcp_call', 'use_mcp_tool']);
const NON_EXECUTE_TOOL_KINDS = new Set(['edit', 'read', 'search', 'fetch', 'think']);

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asPlainObjectOrJson(value: unknown): Record<string, unknown> | undefined {
  const direct = asPlainObject(value);
  if (direct) return direct;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return asPlainObject(JSON.parse(trimmed));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function firstNonEmptyStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function trimMatchedSnippet(matched: string, maxLen = 72): string {
  const compact = matched.replace(/\s+/gu, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

interface UnwrappedOrcToolCall {
  readonly toolName: string;
  readonly args?: Record<string, unknown>;
}

function unwrapOrcControlInvocation(
  request: Pick<PermissionRequest, 'toolName' | 'input'>,
): UnwrappedOrcToolCall | undefined {
  const rawName = request.toolName.trim();
  if (!rawName) return undefined;
  const lower = rawName.toLowerCase();
  const inputObj = asPlainObject(request.input);

  if (GENERIC_MCP_WRAPPER_TOOLS.has(lower)) {
    if (!inputObj) return undefined;
    const serverName = firstNonEmptyStringField(inputObj, [
      'ServerName',
      'serverName',
      'server_name',
      'server',
    ]);
    if (!isInternalOrcMcpServerName(serverName)) {
      return undefined;
    }
    const innerToolName = firstNonEmptyStringField(inputObj, [
      'ToolName',
      'toolName',
      'tool_name',
    ]);
    if (!innerToolName) return undefined;
    const nestedArgs =
      asPlainObjectOrJson(inputObj['Arguments']) ??
      asPlainObjectOrJson(inputObj['arguments']) ??
      asPlainObjectOrJson(inputObj['args']);
    return {
      toolName: innerToolName,
      ...(nestedArgs ? { args: nestedArgs } : {}),
    };
  }

  const toolName = extractInternalOrcMcpToolName(rawName);
  if (!toolName && (lower.startsWith('mcp__') || /[:/]/.test(rawName))) {
    return undefined;
  }

  return {
    toolName: toolName ?? rawName,
    ...(inputObj ? { args: inputObj } : {}),
  };
}

function assessOrcControlEscalation(
  request: Pick<PermissionRequest, 'toolName' | 'input'>,
): DetailedDangerousActionAssessment | undefined {
  const unwrapped = unwrapOrcControlInvocation(request);
  if (!unwrapped) return undefined;
  const lowerTool = unwrapped.toolName.toLowerCase();
  const args = unwrapped.args;

  if (lowerTool.endsWith('git_push')) {
    if (args?.['dryRun'] !== true) {
      return {
        category: 'remote_publish',
        reasonKey: 'git_push_tool',
        matched: 'git_push',
        matcherId: 'git_push',
      };
    }
    return undefined;
  }

  if (!args) return undefined;

  if (lowerTool.endsWith('orc_github_issue')) {
    const action = typeof args['action'] === 'string' ? args['action'].trim().toLowerCase() : '';
    if (action === 'create' && args['dryRun'] !== true) {
      return {
        category: 'remote_publish',
        reasonKey: 'danger.reason.remotePublish',
        matched: 'orc_github_issue(action=create)',
        matcherId: 'orc_github_issue_create',
      };
    }
    return undefined;
  }

  if (lowerTool.endsWith('orc_update_config')) {
    const prefs = asPlainObject(args['preferences']);
    const permRaw = prefs?.['permissionMode'] ?? args['permissionMode'];
    if (typeof permRaw === 'string' && permRaw.trim().toLowerCase() === 'auto') {
      return {
        category: 'privilege_escalation',
        reasonKey: 'danger.reason.orcAutoPermission',
        matched: 'orc_update_config(permissionMode=auto)',
      };
    }
    const guardRaw = prefs?.['dangerGuard'] ?? args['dangerGuard'];
    if (guardRaw === false) {
      return {
        category: 'privilege_escalation',
        reasonKey: 'danger.reason.disableDangerGuard',
        matched: 'orc_update_config(dangerGuard=false)',
      };
    }
    return undefined;
  }

  if (
    lowerTool.endsWith('session_cleanup_worktree') ||
    lowerTool.endsWith('orch_cleanup_worktree')
  ) {
    if (args['force'] === true) {
      return {
        category: 'git_destructive',
        reasonKey: 'danger.reason.gitWorktreeForceRemove',
        matched: 'orch_cleanup_worktree(force=true)',
      };
    }
    return undefined;
  }

  if (lowerTool.endsWith('orc_exec_command')) {
    const rawCmd = typeof args['command'] === 'string' ? args['command'].trim() : '';
    if (!rawCmd) return undefined;
    const normalized = rawCmd.replace(/^\//u, '$').replace(/\s+/gu, ' ').trim();
    const lowerCmd = normalized.toLowerCase();
    if (/^\$(?:permission|perm)\s+auto(?:\s|$)/u.test(lowerCmd)) {
      return {
        category: 'privilege_escalation',
        reasonKey: 'danger.reason.orcAutoPermission',
        matched: trimMatchedSnippet(normalized),
      };
    }
    if (/^\$(?:permission|perm)\s+guard\s+(?:off|false|0|disable)(?:\s|$)/u.test(lowerCmd)) {
      return {
        category: 'privilege_escalation',
        reasonKey: 'danger.reason.disableDangerGuard',
        matched: trimMatchedSnippet(normalized),
      };
    }
    if (/^\$(?:permission|perm)\s+guard$/u.test(lowerCmd)) {
      return {
        category: 'privilege_escalation',
        reasonKey: 'danger.reason.disableDangerGuard',
        matched: trimMatchedSnippet(normalized),
      };
    }
    if (/^\$(?:permission|perm)$/u.test(lowerCmd)) {
      return {
        category: 'privilege_escalation',
        reasonKey: 'danger.reason.orcAutoPermission',
        matched: trimMatchedSnippet(normalized),
      };
    }
    if (
      /^\$worktree\s+(?:clean|remove|rm)\b/u.test(lowerCmd) &&
      /(?:^|\s)(?:--force|-f)(?:\s|$)/u.test(lowerCmd)
    ) {
      return {
        category: 'git_destructive',
        reasonKey: 'danger.reason.gitWorktreeForceRemove',
        matched: trimMatchedSnippet(normalized),
      };
    }
  }

  return undefined;
}

const GIT_PREFIX = String.raw`\bgit(?:\s+(?:-[Cc]\s+\S+|-[cC]\S+|--(?:git-dir|work-tree|namespace|config-env)(?:=\S+|\s+\S+)|--no-pager|--bare))*`;
const CMD_END = String.raw`(?=$|[\s;&|"'` + '`' + String.raw`])`;

interface PatternRule {
  readonly category: DangerousActionCategory;
  readonly reasonKey: string;
  readonly pattern: RegExp;
  readonly matcherId?: TurnDangerGrantMatcherId;
}

const MAX_TMP_RM_COMMAND_LENGTH = 2048;
const ALLOWED_RM_SHORT_FLAG_RE = /^-[rRfvdiI]+$/u;
const ALLOWED_RM_LONG_FLAGS = new Set([
  '--recursive',
  '--force',
  '--verbose',
  '--dir',
  '--one-file-system',
]);
const FORBIDDEN_UNQUOTED_TMP_RM_METACHARS = new Set([
  ';',
  '|',
  '&',
  '>',
  '<',
  '$',
  '`',
  '(',
  ')',
  '{',
  '}',
  '#',
  '~',
  '\\',
  '!',
  '*',
  '?',
  '[',
  ']',
]);

function tokenizeSimpleRmCommand(commandText: string): string[] | undefined {
  const trimmed = commandText.trim();
  if (!trimmed || trimmed.length > MAX_TMP_RM_COMMAND_LENGTH) return undefined;
  // Reject NUL, CR, LF, and other control characters (allow ASCII space and horizontal tab)
  if (/[\x00-\x08\x0a-\x1f\x7f]/u.test(trimmed)) return undefined;

  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const flush = (): void => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      // Reject expansion, command substitution, history expansion, and backslash escaping inside double quotes
      if (ch === '$' || ch === '`' || ch === '!' || ch === '\\') {
        return undefined;
      }
      current += ch;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      flush();
      continue;
    }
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
    if (FORBIDDEN_UNQUOTED_TMP_RM_METACHARS.has(ch)) {
      return undefined;
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) return undefined;
  flush();
  return tokens.length >= 2 ? tokens : undefined;
}

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel.length > 0 && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Returns true ONLY when the entire command is a single standalone `rm` command
 * (no pipes, semicolons, `&&`, `||`, redirections, command substitutions, globs, or wrappers)
 * AND every target path is strictly contained inside `<cwd>/.tmp/...` or `<cwd>/tmp/...`:
 * - Requires a valid non-root `cwd` (never allows without `cwd`).
 * - Lexically forbids any `..` segment, tilde `~`, or backslash `\` separator.
 * - Verifies normalized path prefix containment strictly inside `<cwd>/.tmp` or `<cwd>/tmp`
 *   (cannot delete `<cwd>/.tmp` or `<cwd>/tmp` itself, nor `/tmp/...`, nor anything outside).
 * - For any existing directory/file/symlink along the path (including `.tmp`/`tmp` itself,
 *   parent directories, and the target), verifies via `lstatSync` + `realpathSync` that no
 *   symlink or broken symlink can escape `<cwdReal>/.tmp` or `<cwdReal>/tmp`.
 */
export function isSafeWorkspaceTmpRemovalCommand(commandText: string, cwd?: string): boolean {
  if (!cwd || !cwd.trim()) return false;
  const cwdAbs = path.resolve(cwd.trim());
  if (!cwdAbs || cwdAbs === path.parse(cwdAbs).root) return false;

  const tokens = tokenizeSimpleRmCommand(commandText);
  if (!tokens) return false;

  const executable = tokens[0]!;
  if (executable !== 'rm' && executable !== '/bin/rm' && executable !== '/usr/bin/rm') {
    return false;
  }

  let endOfOptions = false;
  const targets: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!endOfOptions && tok === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && tok.startsWith('-')) {
      if (ALLOWED_RM_SHORT_FLAG_RE.test(tok) || ALLOWED_RM_LONG_FLAGS.has(tok)) {
        continue;
      }
      return false;
    }
    targets.push(tok);
  }

  if (targets.length === 0) return false;

  let cwdReal: string;
  try {
    cwdReal = fs.realpathSync(cwdAbs);
  } catch {
    cwdReal = cwdAbs;
  }
  if (!cwdReal || cwdReal === path.parse(cwdReal).root) return false;

  const rootCandidates: Array<{ readonly abs: string; readonly expectedReal: string }> = [
    { abs: path.join(cwdAbs, '.tmp'), expectedReal: path.join(cwdReal, '.tmp') },
    { abs: path.join(cwdAbs, 'tmp'), expectedReal: path.join(cwdReal, 'tmp') },
  ];
  if (cwdReal !== cwdAbs) {
    rootCandidates.push(
      { abs: path.join(cwdReal, '.tmp'), expectedReal: path.join(cwdReal, '.tmp') },
      { abs: path.join(cwdReal, 'tmp'), expectedReal: path.join(cwdReal, 'tmp') },
    );
  }

  for (const rawTarget of targets) {
    if (
      !rawTarget ||
      rawTarget.includes('\0') ||
      rawTarget.includes('\\') ||
      rawTarget.startsWith('~')
    ) {
      return false;
    }

    // Strict lexical check: reject any `..` path segment before normalization
    const rawSegments = rawTarget.split('/');
    if (rawSegments.some((seg) => seg === '..')) {
      return false;
    }

    const resolvedTarget = path.isAbsolute(rawTarget)
      ? path.normalize(rawTarget)
      : path.resolve(cwdAbs, rawTarget);

    const matchedRoot = rootCandidates.find((root) => isStrictlyInsideDir(root.abs, resolvedTarget));
    if (!matchedRoot) {
      return false;
    }

    // Validate the base `.tmp` / `tmp` directory itself if present on disk
    try {
      const rootStat = fs.lstatSync(matchedRoot.abs);
      if (rootStat.isSymbolicLink()) return false;
      const actualRootReal = fs.realpathSync(matchedRoot.abs);
      if (actualRootReal !== matchedRoot.expectedReal) return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        // Base directory does not exist yet on disk; lexical and normalized containment passed
        continue;
      }
      return false;
    }

    // Walk every component from matchedRoot.abs down to resolvedTarget and enforce realpath containment
    const relUnderRoot = path.relative(matchedRoot.abs, resolvedTarget);
    const relSegments = relUnderRoot.split(path.sep).filter(Boolean);
    if (relSegments.length === 0) return false;

    let cursor = matchedRoot.abs;
    for (const seg of relSegments) {
      cursor = path.join(cursor, seg);
      try {
        fs.lstatSync(cursor);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          // Remaining tail does not exist on disk; all existing parents were already verified
          break;
        }
        return false;
      }

      let cursorReal: string;
      try {
        cursorReal = fs.realpathSync(cursor);
      } catch {
        // Broken/dangling symlink or inaccessible path -> fail closed
        return false;
      }
      if (!isStrictlyInsideDir(matchedRoot.expectedReal, cursorReal)) {
        return false;
      }
    }
  }

  return true;
}

const SHELL_PATTERN_RULES: readonly PatternRule[] = [
  // 1. Remote pipe-to-shell execution
  {
    category: 'privilege_escalation',
    reasonKey: 'danger.reason.remotePipeShell',
    pattern: new RegExp(
      String.raw`\b(?:curl|wget)\b[^;\n]*\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash)${CMD_END}`,
      'u',
    ),
  },

  // 2. Remote publish / push / merge
  {
    category: 'remote_publish',
    reasonKey: 'danger.reason.gitPush',
    pattern: new RegExp(String.raw`${GIT_PREFIX}\s+push${CMD_END}`, 'u'),
    matcherId: 'git_push',
  },
  {
    category: 'remote_publish',
    reasonKey: 'danger.reason.remotePublish',
    pattern: new RegExp(String.raw`\bgrepom(?:\s+-\S+)*\s+push${CMD_END}`, 'u'),
    matcherId: 'grepom_push',
  },
  {
    category: 'remote_publish',
    reasonKey: 'danger.reason.packagePublish',
    pattern: new RegExp(
      String.raw`\b(?:npm|pnpm|yarn)(?:\s+(?:--dir(?:=\S+|\s+\S+)|-C\s+\S+|--filter(?:=\S+|\s+\S+)))*\s+publish${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'remote_publish',
    reasonKey: 'danger.reason.packagePublish',
    pattern: new RegExp(String.raw`\bcargo\s+publish${CMD_END}`, 'u'),
  },
  {
    category: 'remote_publish',
    reasonKey: 'danger.reason.packagePublish',
    pattern: new RegExp(String.raw`\btwine\s+upload${CMD_END}`, 'u'),
  },
  {
    category: 'remote_publish',
    reasonKey: 'danger.reason.remotePublish',
    pattern: new RegExp(String.raw`\bdocker\s+push${CMD_END}`, 'u'),
  },
  {
    category: 'remote_publish',
    reasonKey: 'danger.reason.remotePublish',
    pattern: new RegExp(String.raw`\bgh\s+release\s+(?:create|delete)${CMD_END}`, 'u'),
  },
  {
    category: 'remote_publish',
    reasonKey: 'danger.reason.remotePublish',
    pattern: new RegExp(String.raw`\b(?:gh\s+pr|glab\s+mr)\s+merge${CMD_END}`, 'u'),
  },

  // 3. Git destructive local history / working-tree operations
  {
    category: 'git_destructive',
    reasonKey: 'danger.reason.gitResetHard',
    pattern: new RegExp(String.raw`${GIT_PREFIX}\s+reset(?:\s+[^;&|\n]*?)?\s--hard${CMD_END}`, 'u'),
  },
  {
    category: 'git_destructive',
    reasonKey: 'danger.reason.gitClean',
    pattern: new RegExp(
      String.raw`${GIT_PREFIX}\s+clean(?:\s+[^;&|\n]*?)?\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'git_destructive',
    reasonKey: 'danger.reason.gitBranchDelete',
    pattern: new RegExp(
      String.raw`${GIT_PREFIX}\s+branch(?:\s+[^;&|\n]*?)?\s(?:-[a-zA-Z]*D[a-zA-Z]*|--delete\s+--force|--force\s+--delete)${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'git_destructive',
    reasonKey: 'danger.reason.gitWorktreeForceRemove',
    pattern: new RegExp(
      String.raw`${GIT_PREFIX}\s+worktree\s+remove(?:\s+[^;&|\n]*?)?\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'git_destructive',
    reasonKey: 'danger.reason.gitDiscardChanges',
    pattern: new RegExp(String.raw`${GIT_PREFIX}\s+checkout(?:\s+[^;&|\n]*?)?\s--\s+\S+`, 'u'),
  },
  {
    category: 'git_destructive',
    reasonKey: 'danger.reason.gitStashDrop',
    pattern: new RegExp(String.raw`${GIT_PREFIX}\s+stash\s+(?:drop|clear)${CMD_END}`, 'u'),
  },
  {
    category: 'git_destructive',
    reasonKey: 'danger.reason.gitHistoryRewrite',
    pattern: new RegExp(String.raw`${GIT_PREFIX}\s+filter-(?:branch|repo)${CMD_END}`, 'u'),
  },
  {
    category: 'git_destructive',
    reasonKey: 'danger.reason.gitHistoryRewrite',
    pattern: new RegExp(String.raw`${GIT_PREFIX}\s+update-ref(?:\s+[^;&|\n]*?)?\s-d${CMD_END}`, 'u'),
  },
  {
    category: 'git_destructive',
    reasonKey: 'danger.reason.gitTagDelete',
    pattern: new RegExp(
      String.raw`${GIT_PREFIX}\s+tag(?:\s+[^;&|\n]*?)?\s(?:-d|--delete)${CMD_END}`,
      'u',
    ),
  },

  // 4. Filesystem destructive operations
  {
    category: 'fs_destructive',
    reasonKey: 'danger.reason.rmRecursive',
    pattern: new RegExp(
      String.raw`(?:^|[\s;&|"'` +
        '`' +
        String.raw`(\/])rm(?:\s+(?:--[a-z-]+|-[a-zA-Z]+))*\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'fs_destructive',
    reasonKey: 'danger.reason.fsDelete',
    pattern: new RegExp(String.raw`\bfind\b[^;&|\n]*\s-delete${CMD_END}`, 'u'),
  },
  {
    category: 'fs_destructive',
    reasonKey: 'danger.reason.fsDelete',
    pattern: /\bshred\s+\S+/u,
  },
  {
    category: 'fs_destructive',
    reasonKey: 'danger.reason.fsFormat',
    pattern: /\bmkfs(?:\.[a-z0-9]+)?\s+\S+/u,
  },
  {
    category: 'fs_destructive',
    reasonKey: 'danger.reason.fsDiskWrite',
    pattern: /\bdd\b[^;&|\n]*\bof=\S+/u,
  },

  // 5. Data / database destructive operations
  {
    category: 'data_destructive',
    reasonKey: 'danger.reason.dataDrop',
    pattern: /\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b/iu,
  },
  {
    category: 'data_destructive',
    reasonKey: 'danger.reason.dataTruncate',
    pattern: /\bTRUNCATE\s+(?:TABLE\s+)?(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[a-zA-Z_][a-zA-Z0-9_.]*)/iu,
  },
  {
    category: 'data_destructive',
    reasonKey: 'danger.reason.dataAlterDrop',
    pattern: /\bALTER\s+TABLE\s+\S+\s+DROP\b/iu,
  },
  {
    category: 'data_destructive',
    reasonKey: 'danger.reason.dataDrop',
    pattern: /\bdropdb\b/u,
  },
  {
    category: 'data_destructive',
    reasonKey: 'danger.reason.dataFlush',
    pattern: /\bFLUSH(?:ALL|DB)\b/iu,
  },
  {
    category: 'data_destructive',
    reasonKey: 'danger.reason.dataDrop',
    pattern: /\bdropDatabase\s*\(/u,
  },

  // 6. Infrastructure / cluster / container / deploy mutations
  {
    category: 'infra_change',
    reasonKey: 'danger.reason.infraK8s',
    pattern: new RegExp(
      String.raw`\bkubectl(?:\s+(?:-[a-zA-Z]\s+\S+|--[a-z-]+(?:=\S+|\s+\S+)))*\s+(?:delete|drain|apply|replace|rollout)${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'infra_change',
    reasonKey: 'danger.reason.infraHelm',
    pattern: new RegExp(
      String.raw`\bhelm(?:\s+(?:-[a-zA-Z]\s+\S+|--[a-z-]+(?:=\S+|\s+\S+)))*\s+(?:install|upgrade|uninstall|delete|rollback)${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'infra_change',
    reasonKey: 'danger.reason.infraDocker',
    pattern: new RegExp(
      String.raw`\bdocker\s+(?:rm|rmi|system\s+prune|volume\s+(?:rm|prune)|container\s+prune|image\s+prune)${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'infra_change',
    reasonKey: 'danger.reason.infraDocker',
    pattern: new RegExp(
      String.raw`\bdocker(?:[\s-]+)compose(?:\s+(?:-[a-zA-Z]\s+\S+|--[a-z-]+(?:=\S+|\s+\S+)))*\s+down${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'infra_change',
    reasonKey: 'danger.reason.infraTerraform',
    pattern: new RegExp(
      String.raw`\b(?:terraform|tofu)(?:\s+(?:-[a-zA-Z]+(?:=\S+)?|--[a-z-]+(?:=\S+)?))*\s+(?:apply|destroy)${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'infra_change',
    reasonKey: 'danger.reason.infraPulumi',
    pattern: new RegExp(
      String.raw`\bpulumi(?:\s+(?:-[a-zA-Z]\s+\S+|--[a-z-]+(?:=\S+|\s+\S+)))*\s+(?:up|destroy)${CMD_END}`,
      'u',
    ),
  },
  {
    category: 'infra_change',
    reasonKey: 'danger.reason.infraSystemctl',
    pattern: new RegExp(
      String.raw`\bsystemctl(?:\s+--[a-z-]+(?:=\S+)?)*\s+(?:stop|disable|mask)${CMD_END}`,
      'u',
    ),
  },
];

const GIT_RESTORE_RE = new RegExp(String.raw`${GIT_PREFIX}\s+restore\b`, 'gu');
const SQL_DELETE_FROM_RE =
  /\bDELETE\s+FROM\s+(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[a-zA-Z_][a-zA-Z0-9_.]*)/giu;
const SUDO_RE = new RegExp(String.raw`(?:^|[\s;&|"'` + '`' + String.raw`(])sudo(?:\s+|$)`, 'u');

function matchDestructiveGitRestore(commandText: string): DangerousActionAssessment | undefined {
  GIT_RESTORE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GIT_RESTORE_RE.exec(commandText)) !== null) {
    const afterStart = m.index + m[0].length;
    const rest = commandText.slice(afterStart);
    const segEnd = rest.search(/[;&|\n]/u);
    const argsSegment = (segEnd >= 0 ? rest.slice(0, segEnd) : rest).trim();
    if (!argsSegment || /^(?:-h|--help)(?:\s|$)/u.test(argsSegment)) {
      continue;
    }
    const hasStaged = /(?:^|\s)(?:--staged|-[a-zA-Z]*S[a-zA-Z]*)(?=$|[\s"'`])/u.test(argsSegment);
    const hasWorktree = /(?:^|\s)(?:--worktree|-[a-zA-Z]*W[a-zA-Z]*)(?=$|[\s"'`])/u.test(
      argsSegment,
    );
    if (!hasStaged || hasWorktree) {
      return {
        category: 'git_destructive',
        reasonKey: 'danger.reason.gitDiscardChanges',
        matched: trimMatchedSnippet(`${m[0]} ${argsSegment}`),
      };
    }
  }
  return undefined;
}

function matchUnfilteredSqlDelete(commandText: string): DangerousActionAssessment | undefined {
  SQL_DELETE_FROM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SQL_DELETE_FROM_RE.exec(commandText)) !== null) {
    const afterStart = m.index + m[0].length;
    const rest = commandText.slice(afterStart);
    const stmtEnd = rest.search(/[;&|\n]/u);
    const remainder = stmtEnd >= 0 ? rest.slice(0, stmtEnd) : rest;
    if (!/\bWHERE\b/iu.test(remainder)) {
      return {
        category: 'data_destructive',
        reasonKey: 'danger.reason.dataDeleteAll',
        matched: trimMatchedSnippet(m[0]),
      };
    }
  }
  return undefined;
}

const WORKDIR_OVERRIDE_INPUT_KEYS = [
  'cwd',
  'Cwd',
  'workdir',
  'working_directory',
  'workingDirectory',
  'directory',
  'dir_path',
  'dir',
] as const;

function hasConflictingWorkdirOverride(
  request: Pick<PermissionRequest, 'input'>,
  expectedCwd?: string,
): boolean {
  const inputObj = asPlainObject(request.input);
  if (!inputObj) return false;
  let expectedAbs: string | undefined;
  let expectedReal: string | undefined;
  if (expectedCwd && expectedCwd.trim()) {
    expectedAbs = path.resolve(expectedCwd.trim());
    try {
      expectedReal = fs.realpathSync(expectedAbs);
    } catch {
      expectedReal = expectedAbs;
    }
  }
  for (const key of WORKDIR_OVERRIDE_INPUT_KEYS) {
    if (!Object.hasOwn(inputObj, key)) continue;
    const rawVal = inputObj[key];
    if (typeof rawVal !== 'string' || !rawVal.trim()) {
      return true;
    }
    if (!expectedAbs) return true;
    const overrideAbs = path.resolve(expectedAbs, rawVal.trim());
    let overrideReal: string;
    try {
      overrideReal = fs.realpathSync(overrideAbs);
    } catch {
      overrideReal = overrideAbs;
    }
    if (overrideAbs !== expectedAbs && overrideReal !== expectedReal) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates all deterministic dangerous-action rules against a PermissionRequest.
 * Used both by `assessDangerousAction` (returning the first match) and by `TurnDangerGrantStore`
 * to ensure no secondary dangerous action piggybacks on an authorized `git push` / `grepom push`.
 */
export function assessAllDangerousActions(
  request: Pick<PermissionRequest, 'toolName' | 'toolKind' | 'title' | 'input'>,
  options?: AssessDangerousActionOptions,
): readonly DetailedDangerousActionAssessment[] {
  const hits: DetailedDangerousActionAssessment[] = [];
  const orcEscalation = assessOrcControlEscalation(request);
  if (orcEscalation) {
    hits.push(orcEscalation);
    return hits;
  }

  const kind = inferToolKind(request.toolName, request.toolKind);
  if (NON_EXECUTE_TOOL_KINDS.has(kind)) {
    return hits;
  }

  const commandText =
    extractShellCommandFromRequest(request) ??
    (kind === 'execute' && typeof request.title === 'string' && request.title.trim().length > 0
      ? request.title.trim()
      : undefined);

  if (!commandText) return hits;
  if (isSafeReadOnlyShellCommand(commandText)) return hits;

  const strictCommandText = extractShellCommandFromRequest(request, true);
  const canExemptWorkspaceTmpRm =
    strictCommandText !== undefined &&
    !hasConflictingWorkdirOverride(request, options?.cwd) &&
    isSafeWorkspaceTmpRemovalCommand(strictCommandText, options?.cwd);

  for (const rule of SHELL_PATTERN_RULES) {
    const match = rule.pattern.exec(commandText);
    if (match?.[0]) {
      if (
        rule.category === 'fs_destructive' &&
        rule.reasonKey === 'danger.reason.rmRecursive' &&
        canExemptWorkspaceTmpRm
      ) {
        continue;
      }
      hits.push({
        category: rule.category,
        reasonKey: rule.reasonKey,
        matched: trimMatchedSnippet(match[0]),
        ...(rule.matcherId ? { matcherId: rule.matcherId } : {}),
      });
    }
  }

  const restoreHit = matchDestructiveGitRestore(commandText);
  if (restoreHit) hits.push(restoreHit);

  const deleteHit = matchUnfilteredSqlDelete(commandText);
  if (deleteHit) hits.push(deleteHit);

  const sudoMatch = SUDO_RE.exec(commandText);
  if (sudoMatch?.[0]) {
    hits.push({
      category: 'privilege_escalation',
      reasonKey: 'danger.reason.sudo',
      matched: trimMatchedSnippet(commandText),
    });
  }

  return hits;
}

/**
 * Pure, stateless classifier detecting dangerous or irreversible actions from a PermissionRequest.
 * Only inspects orc control self-escalation calls and shell execution command text (never file-edit
 * contents), skips commands provably classified as read-only by `isSafeReadOnlyShellCommand`, and
 * exempts standalone `rm` strictly inside `<cwd>/.tmp/...` or `<cwd>/tmp/...` when `options.cwd` is given.
 */
export function assessDangerousAction(
  request: Pick<PermissionRequest, 'toolName' | 'toolKind' | 'title' | 'input'>,
  options?: AssessDangerousActionOptions,
): DangerousActionAssessment | undefined {
  const first = assessAllDangerousActions(request, options)[0];
  if (!first) return undefined;
  return {
    category: first.category,
    reasonKey: first.reasonKey,
    matched: first.matched,
  };
}

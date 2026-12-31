import crypto from 'node:crypto';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

function inline(text: string): string {
  return stripVTControlCharacters(text).replace(/[\s\p{Cc}]+/gu, ' ').trim();
}

export function formatCompactTaskError(error: string, maxChars?: number): string {
  return inline(error)
    .replace(/^Execution turn returned empty output after permission denial\b/i, 'permission denied')
    .slice(0, maxChars);
}

export function extractCollapsedToolErrorLine(output: string | undefined, maxChars = 120): string {
  for (const line of output?.split(/\r?\n|\r/) ?? []) {
    const text = inline(line);
    if (/[\p{L}\p{N}]/u.test(text) && !/^[\da-f-]+",?$/i.test(text)) {
      return text.slice(0, maxChars);
    }
  }
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function summarizeWave(result: Record<string, unknown>): string | undefined {
  const failures = new Map<string, string>();
  if (Array.isArray(result.failedKeys)) {
    for (const key of result.failedKeys) {
      if (typeof key === 'string') failures.set(key, '');
    }
  }
  if (Array.isArray(result.executed)) {
    for (const task of result.executed) {
      if (!isRecord(task)) continue;
      const key = String(task.key ?? task.id ?? task.title ?? '?');
      if (task.status !== 'failed' && !failures.has(key)) continue;
      const reason = task.error ?? task.summary;
      failures.set(key, typeof reason === 'string' ? formatCompactTaskError(reason, 80).replace(/\.$/, '') : '');
    }
  }
  if (!failures.size) return;
  const details = [...failures].map(([key, reason]) => reason ? `${key}: ${reason}` : key);
  return `task_run: ${failures.size} failed — ${details.join('; ')}`;
}

export function formatToolCompletedOutput(
  rawContent: string,
  { isError, toolName, maxChars = 600 }: { isError?: boolean | undefined; toolName?: string; maxChars?: number } = {},
): string {
  if (maxChars <= 0) return '';
  const text = rawContent.trim();
  if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A tool can emit plain text enclosed in brackets.
    }
    if (isRecord(parsed)) {
      if (!toolName || toolName.endsWith('task_run') || Array.isArray(parsed.failedKeys)) {
        const wave = summarizeWave(parsed);
        if (wave) return wave.slice(0, maxChars);
      }
      for (const field of ['error', 'message', 'reason', 'detail']) {
        const value = parsed[field];
        const reason = isRecord(value) ? value.message : value;
        if (typeof reason === 'string' && reason.trim()) {
          const summary = formatCompactTaskError(reason, maxChars);
          return summary.length + 1 + text.length <= maxChars ? `${summary}\n${text}` : summary;
        }
      }
    }
  }
  if (rawContent.length <= maxChars) return rawContent;
  if (isError) {
    const head = text.slice(0, maxChars);
    const end = head.lastIndexOf('\n');
    return end > 0 && text[maxChars] !== '\n' ? head.slice(0, end).trimEnd() : head;
  }
  const start = rawContent.length - maxChars;
  const boundary = rawContent.indexOf('\n', start - 1);
  return boundary >= 0 && boundary < rawContent.length - 1
    ? rawContent.slice(boundary + 1)
    : rawContent.slice(-maxChars);
}

export type FailureFramework =
  | 'vitest'
  | 'jest'
  | 'node_test'
  | 'go_test'
  | 'tsc'
  | 'eslint'
  | 'node_syntax'
  | 'unknown';

export interface FailingCaseEvidence {
  readonly file?: string;
  readonly testName?: string;
  readonly line?: number;
  readonly column?: number;
  readonly message?: string;
}

export interface FailureLogReference {
  readonly refId: string;
  readonly logPath?: string;
  readonly totalLines: number;
  readonly excerpt: string;
}

export interface ExternalSideEffectCheckResult {
  readonly hasSideEffect: boolean;
  readonly reason?: string;
}

export interface StructuredFailureEvidence {
  readonly parsed: boolean;
  readonly framework: FailureFramework;
  readonly summary: string;
  readonly failingCases: readonly FailingCaseEvidence[];
  readonly failingFiles: readonly string[];
  readonly keyStackTrace: readonly string[];
  readonly relatedDiffHint: readonly string[];
  readonly targetedReproCommand?: string;
  readonly logRef: FailureLogReference;
  readonly hasExternalSideEffect: boolean;
  readonly sideEffectReason?: string;
}

export interface ExtractFailureEvidenceOptions {
  readonly command?: string;
  readonly taskObjective?: string;
  readonly isReadOnly?: boolean;
  readonly workspaceRoot?: string;
  readonly diffFiles?: readonly string[];
  readonly logRefId?: string;
  readonly logPath?: string;
  readonly maxStackLines?: number;
  readonly maxExcerptChars?: number;
}

const COMMAND_SIDE_EFFECT_RULES: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> = [
  {
    pattern: /\bgit\s+(?:push|commit|tag|merge|rebase|reset|clean|cherry-pick)\b/iu,
    reason: 'Git mutation/remote push command cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:curl|wget)\b/iu,
    reason: 'External HTTP network command (curl/wget) cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:POST|PUT|DELETE|PATCH)\s+https?:\/\//iu,
    reason: 'Mutating external HTTP request cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:ssh|scp|rsync)\b/iu,
    reason: 'Remote host command (ssh/scp/rsync) cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:npm|pnpm|yarn|bun)\s+(?:publish|deploy|release)\b/iu,
    reason: 'Package publish/deploy command cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:docker\s+push|kubectl\s+(?:apply|delete|patch|rollout)|terraform\s+(?:apply|destroy)|helm\s+(?:install|upgrade|uninstall))\b/iu,
    reason: 'Infrastructure/container deployment command cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:prisma\s+migrate\s+deploy|db:push|db:migrate|psql|mysql|redis-cli)\b/iu,
    reason: 'External database mutation command cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:vitest|jest)\b[^\n]*(?:\s-u\b|\s--update(?:\b|-snapshots\b))/iu,
    reason: 'Snapshot-updating test command has write side effects and cannot be auto-replayed.',
  },
  {
    pattern: /\beslint\b[^\n]*\s--fix\b|\bprettier\b[^\n]*\s--write\b/iu,
    reason: 'Auto-fixing lint/format command has write side effects and cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:send|trigger|dispatch|post)\s+(?:a\s+)?(?:webhook|email|sms|slack|notification)\b/iu,
    reason: 'External notification/webhook side effect cannot be auto-replayed.',
  },
  {
    pattern: /(?:^|[\s"'`])(?:deploy|publish)\s+(?:to\s+)?(?:prod|production|staging|service|app|package|release|registry)\b/iu,
    reason: 'Deployment/publish action has external side effects and cannot be auto-replayed.',
  },
];

const OUTPUT_SIDE_EFFECT_RULES: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> = [
  {
    pattern: /\b(?:HTTP\s+)?(?:POST|PUT|DELETE|PATCH)\s+https?:\/\/[^\s]+/iu,
    reason: 'Failure log shows a mutating external HTTP request; refusing automatic replay.',
  },
  {
    pattern: /\b(?:Sent|Sending|Triggered|Dispatched)\s+(?:a\s+)?(?:webhook|email|SMS|Slack|notification)\b/iu,
    reason: 'Failure log shows an external notification/webhook dispatch; refusing automatic replay.',
  },
  {
    pattern: /\b(?:Published|Publishing|Deployed|Deploying)\s+(?:package|release|service|artifact|to\s+(?:prod|production|staging))\b/iu,
    reason: 'Failure log shows a publish/deployment operation; refusing automatic replay.',
  },
  {
    pattern: /\bTo\s+(?:git@|https?:\/\/)[^\s]+\.git\b/iu,
    reason: 'Failure log shows a remote git push; refusing automatic replay.',
  },
  {
    pattern: /\bEXTERNAL_SIDE_EFFECT\b/u,
    reason: 'Failure output explicitly flagged an external side effect; refusing automatic replay.',
  },
];

const OBJECTIVE_SIDE_EFFECT_RULES: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> = [
  {
    pattern:
      /\bgit\s+(?:push|commit|tag|merge|rebase|reset|clean|cherry-pick)\b(?!\s+(?:parser|hook|message|format|history|log|check|test|logic|handler|rule|policy|validation)\b)/iu,
    reason: 'Task objective requests a git mutation/remote push that cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:curl|wget)\s+(?:-X\s+(?:POST|PUT|DELETE|PATCH)|--data(?:-raw|-binary)?|-d\b|https?:\/\/)/iu,
    reason: 'Task objective invokes an external HTTP command that cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:POST|PUT|DELETE|PATCH)\s+https?:\/\/[^\s]+/iu,
    reason: 'Task objective performs a mutating external HTTP request that cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:npm|pnpm|yarn|bun)\s+(?:publish|deploy|release)\b/iu,
    reason: 'Task objective requests package publish/deploy that cannot be auto-replayed.',
  },
  {
    pattern:
      /\b(?:docker\s+push|kubectl\s+(?:apply|delete|patch|rollout)|terraform\s+(?:apply|destroy)|helm\s+(?:install|upgrade|uninstall))\b/iu,
    reason: 'Task objective requests infrastructure/container deployment that cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:prisma\s+migrate\s+deploy|db:push|db:migrate)\b/iu,
    reason: 'Task objective requests an external database migration that cannot be auto-replayed.',
  },
  {
    pattern: /\b(?:send|trigger|dispatch|post)\s+(?:a\s+)?(?:webhook|email|sms|slack|notification)\b/iu,
    reason: 'Task objective triggers an external notification/webhook that cannot be auto-replayed.',
  },
  {
    pattern:
      /(?:^|[\s"'`])(?:deploy|publish)\s+(?:to\s+)?(?:prod|production|staging|service|app|package|release|registry)\b(?!\s+(?:parser|config|doc|docs|guide|test|tests|review|audit|check)\b)/iu,
    reason: 'Task objective requests deployment/publish with external side effects that cannot be auto-replayed.',
  },
];

const PROSE_NEGATION_PREFIX_RE =
  /(?:\b(?:do\s+not|don't|never|avoid|forbid(?:den)?|prohibit(?:ed)?|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|not\s+to|without|skip|no)\b|禁止|不要|不得|严禁|切勿|勿|不可|不能|避免|跳过|不执行|未执行|不进行)\s*$/iu;

const PROSE_CLAUSE_NEGATION_RE =
  /\b(?:do\s+not|don't|never|avoid|forbid(?:den)?|prohibit(?:ed)?|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|not\s+to|without|skip|no\s+(?:git|deploy|publish|push|commit))\b|禁止|不要|不得|严禁|切勿|勿|不可|不能|避免|跳过|不执行|未执行|不进行/iu;

function isNegatedInProseClause(clause: string, matchIndex: number): boolean {
  const before = clause.slice(0, matchIndex);
  if (PROSE_NEGATION_PREFIX_RE.test(before)) return true;
  // Check the immediate local window before the match (up to 48 chars within the same sub-clause)
  const localBefore = before.slice(Math.max(0, before.length - 48));
  return PROSE_CLAUSE_NEGATION_RE.test(localBefore);
}

/**
 * Detects whether an executable command, prose task objective, or runtime failure output involves
 * external side effects (network mutations, deploys, publishes, remote git pushes, DB writes,
 * webhooks, snapshot updates) that MUST NEVER be automatically replayed.
 *
 * Separates executable `command` matching from natural-language `taskObjective` matching so
 * negated prohibitions ("Do NOT git commit", "禁止 git push"), read-only tasks, and prose topic
 * nouns ("Fix ssh config parser") do not false-positive.
 */
export function detectExternalSideEffect(input: {
  readonly command?: string;
  readonly rawOutput?: string;
  readonly taskObjective?: string;
  readonly isReadOnly?: boolean;
}): ExternalSideEffectCheckResult {
  if (input.command && input.command.trim()) {
    const cleanCmd = stripVTControlCharacters(input.command);
    for (const rule of COMMAND_SIDE_EFFECT_RULES) {
      if (rule.pattern.test(cleanCmd)) {
        return { hasSideEffect: true, reason: rule.reason };
      }
    }
  }

  if (input.taskObjective && input.taskObjective.trim() && !input.isReadOnly) {
    const cleanObj = stripVTControlCharacters(input.taskObjective);
    // Split into clauses so negation in one clause ("Do NOT git commit") does not bleed across unrelated clauses
    const clauses = cleanObj.split(/[\r\n.;!。；！]+/u);
    for (const clause of clauses) {
      const trimmedClause = clause.trim();
      if (!trimmedClause) continue;
      // Further split by coordinating separators while retaining negation right before verbs
      const subClauses = trimmedClause.split(/(?:[,，]|\band\b|\bbut\b)/iu);
      for (const sub of subClauses) {
        const segment = sub.trim();
        if (!segment) continue;
        for (const rule of OBJECTIVE_SIDE_EFFECT_RULES) {
          const match = rule.pattern.exec(segment);
          if (match && !isNegatedInProseClause(segment, match.index)) {
            return { hasSideEffect: true, reason: rule.reason };
          }
        }
      }
    }
  }

  if (input.rawOutput && input.rawOutput.trim()) {
    const cleanOut = stripVTControlCharacters(input.rawOutput);
    for (const rule of OUTPUT_SIDE_EFFECT_RULES) {
      if (rule.pattern.test(cleanOut)) {
        return { hasSideEffect: true, reason: rule.reason };
      }
    }
  }

  return { hasSideEffect: false };
}

function normalizeWorkspaceFilePath(rawPath: string, workspaceRoot?: string): string | undefined {
  let cleaned = rawPath.trim().replace(/^['"`(]+|['"`),:;]+$/gu, '');
  if (!cleaned) return undefined;
  if (cleaned.startsWith('file://')) {
    cleaned = cleaned.slice('file://'.length);
  }
  // Ignore node internal or node_modules frames
  if (
    cleaned.startsWith('node:') ||
    cleaned.includes('/node_modules/') ||
    cleaned.includes('\\node_modules\\') ||
    cleaned.startsWith('node_modules/')
  ) {
    return undefined;
  }

  const normalizedPosix = cleaned.replace(/\\/gu, '/');
  if (workspaceRoot && path.isAbsolute(normalizedPosix)) {
    const rootPosix = path.resolve(workspaceRoot).replace(/\\/gu, '/');
    const rel = path.posix.relative(rootPosix, normalizedPosix);
    if (!rel || rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) {
      return undefined;
    }
    return rel.replace(/^\.\//u, '');
  }

  if (path.isAbsolute(normalizedPosix)) {
    return undefined;
  }

  const stripped = normalizedPosix.replace(/^\.\//u, '');
  if (!stripped || stripped === '..' || stripped.startsWith('../') || stripped.includes('/../')) {
    return undefined;
  }
  if (!/\.[A-Za-z0-9]{1,8}$/u.test(stripped)) {
    return undefined;
  }
  return stripped;
}

const SAFE_SINGLE_REPRO_TOKEN_RE = /^[A-Za-z0-9 ._:/@()+-]+$/u;

function extractLeafTestName(rawName: string): string {
  const withoutDuration = rawName
    .replace(/\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\)\s*$/iu, '')
    .replace(/\s+\d+(?:\.\d+)?\s*(?:ms|s)\s*$/iu, '')
    .trim();
  const parts = withoutDuration
    .split(/\s*(?:>|›)\s*/u)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : withoutDuration;
}

function sanitizeSafeTestPattern(name: string): string | undefined {
  const leaf = extractLeafTestName(name).replace(/\s+/gu, ' ').trim();
  if (!leaf || leaf.length > 120) return undefined;
  if (!SAFE_SINGLE_REPRO_TOKEN_RE.test(leaf)) return undefined;
  return leaf;
}

function detectLogPathFromOutput(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const m =
      /(?:log(?:s)?\s+(?:saved|written)\s+to|full\s+log\s*:|see\s+log\s*:?)\s+['"`]?([^\s'"`]+(?:\.log|\.txt))['"`]?/iu.exec(
        line,
      );
    if (m?.[1]) return m[1];
  }
  return undefined;
}

function inferFrameworkFromCommand(command?: string): FailureFramework {
  if (!command) return 'unknown';
  const lower = command.toLowerCase();
  if (/\bvitest\b/u.test(lower)) return 'vitest';
  if (/\bjest\b/u.test(lower)) return 'jest';
  if (/\bgo\s+test\b/u.test(lower)) return 'go_test';
  if (/\btsc\b/u.test(lower)) return 'tsc';
  if (/\beslint\b/u.test(lower)) return 'eslint';
  if (/\bnode\s+--check\b/u.test(lower)) return 'node_syntax';
  if (/\bnode\s+--test\b/u.test(lower)) return 'node_test';
  return 'unknown';
}

function buildTargetedReproCommand(params: {
  readonly framework: FailureFramework;
  readonly failingFiles: readonly string[];
  readonly failingCases: readonly FailingCaseEvidence[];
  readonly goPackages: readonly string[];
}): string | undefined {
  const { framework, failingFiles, failingCases, goPackages } = params;
  switch (framework) {
    case 'vitest': {
      if (failingFiles.length === 0) return undefined;
      const files = failingFiles.slice(0, 5);
      const uniqueTestNames = Array.from(
        new Set(
          failingCases
            .map((c) => (c.testName ? sanitizeSafeTestPattern(c.testName) : undefined))
            .filter((v): v is string => Boolean(v)),
        ),
      );
      if (uniqueTestNames.length === 1) {
        return `vitest run ${files.join(' ')} -t "${uniqueTestNames[0]!}"`;
      }
      return `vitest run ${files.join(' ')}`;
    }
    case 'jest': {
      if (failingFiles.length === 0) return undefined;
      const files = failingFiles.slice(0, 5);
      const uniqueTestNames = Array.from(
        new Set(
          failingCases
            .map((c) => (c.testName ? sanitizeSafeTestPattern(c.testName) : undefined))
            .filter((v): v is string => Boolean(v)),
        ),
      );
      if (uniqueTestNames.length === 1) {
        return `jest ${files.join(' ')} -t "${uniqueTestNames[0]!}"`;
      }
      return `jest ${files.join(' ')}`;
    }
    case 'go_test': {
      const testNames = Array.from(
        new Set(
          failingCases
            .map((c) => c.testName?.trim())
            .filter((v): v is string => Boolean(v) && /^[A-Za-z0-9_./-]+$/u.test(v!)),
        ),
      );
      const pkg = goPackages[0] ?? './...';
      if (testNames.length === 1) {
        return `go test -count=1 -run ${testNames[0]!} ${pkg}`;
      }
      if (testNames.length > 1 || goPackages.length > 0) {
        return `go test -count=1 ${pkg}`;
      }
      return undefined;
    }
    case 'tsc':
      return failingFiles.length > 0 ? 'tsc --noEmit' : undefined;
    case 'eslint':
      return failingFiles.length > 0
        ? `eslint --no-cache ${failingFiles.slice(0, 8).join(' ')}`
        : undefined;
    case 'node_syntax':
      return failingFiles[0] ? `node --check ${failingFiles[0]}` : undefined;
    case 'node_test':
      return failingFiles.length > 0 ? `node --test ${failingFiles.slice(0, 5).join(' ')}` : undefined;
    default:
      return undefined;
  }
}

/**
 * Extracts structured failure evidence (failing cases/files, key stack trace, related diff hint,
 * targeted repro command, log reference, and side-effect safety flag) from tool/check output.
 * When the output cannot be parsed into structured failing cases/files, `parsed` is `false`
 * so callers fall back cleanly to the original full check.
 */
export function extractStructuredFailureEvidence(
  rawOutput: string,
  options: ExtractFailureEvidenceOptions = {},
): StructuredFailureEvidence {
  const maxStackLines = Math.max(1, options.maxStackLines ?? 8);
  const maxExcerptChars = Math.max(80, options.maxExcerptChars ?? 600);
  const cleanOutput = stripVTControlCharacters(rawOutput ?? '');
  const lines = cleanOutput.split(/\r?\n/u);

  const sideEffect = detectExternalSideEffect({
    ...(options.command ? { command: options.command } : {}),
    ...(options.taskObjective ? { taskObjective: options.taskObjective } : {}),
    ...(options.isReadOnly !== undefined ? { isReadOnly: options.isReadOnly } : {}),
    rawOutput: cleanOutput,
  });

  let framework: FailureFramework = inferFrameworkFromCommand(options.command);
  const failingCases: FailingCaseEvidence[] = [];
  const failingFilesSet = new Set<string>();
  const stackLines: string[] = [];
  const stackSeen = new Set<string>();
  const diffHintsSet = new Set<string>();
  const goPackagesSet = new Set<string>();

  for (const df of options.diffFiles ?? []) {
    const norm = normalizeWorkspaceFilePath(df, options.workspaceRoot);
    if (norm) diffHintsSet.add(norm);
  }

  const pushCase = (entry: FailingCaseEvidence): void => {
    const entryLeaf = entry.testName ? extractLeafTestName(entry.testName) : undefined;
    const existingIdx = failingCases.findIndex((c) => {
      if (c.file !== entry.file) return false;
      if (c.testName === entry.testName && c.line === entry.line && c.column === entry.column) {
        return true;
      }
      if (
        entryLeaf &&
        c.testName &&
        extractLeafTestName(c.testName) === entryLeaf &&
        (c.line === undefined || entry.line === undefined || c.line === entry.line)
      ) {
        return true;
      }
      return false;
    });
    if (existingIdx >= 0) {
      const prev = failingCases[existingIdx]!;
      failingCases[existingIdx] = {
        ...(prev.file ?? entry.file ? { file: prev.file ?? entry.file } : {}),
        ...(entry.testName && (!prev.testName || entry.testName.length > prev.testName.length)
          ? { testName: entry.testName }
          : prev.testName
            ? { testName: prev.testName }
            : {}),
        ...(prev.line !== undefined
          ? { line: prev.line }
          : entry.line !== undefined
            ? { line: entry.line }
            : {}),
        ...(prev.column !== undefined
          ? { column: prev.column }
          : entry.column !== undefined
            ? { column: entry.column }
            : {}),
        ...(prev.message ?? entry.message ? { message: prev.message ?? entry.message } : {}),
      };
    } else {
      failingCases.push(entry);
    }
    if (entry.file) {
      failingFilesSet.add(entry.file);
    }
  };

  const pushStack = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed || stackSeen.has(trimmed) || stackLines.length >= maxStackLines) return;
    stackSeen.add(trimmed);
    stackLines.push(trimmed.slice(0, 220));
  };

  let activeFileHeader: string | undefined;
  let pendingSyntaxFile: { readonly file: string; readonly line: number } | undefined;
  let lastErrorMessage: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Diff hints embedded in output
    const diffGitMatch = /^diff --git a\/\S+\s+b\/(\S+)$/u.exec(trimmed);
    if (diffGitMatch?.[1]) {
      const norm = normalizeWorkspaceFilePath(diffGitMatch[1], options.workspaceRoot);
      if (norm) diffHintsSet.add(norm);
      continue;
    }
    const plusDiffMatch = /^\+\+\+ b\/(\S+)$/u.exec(trimmed);
    if (plusDiffMatch?.[1]) {
      const norm = normalizeWorkspaceFilePath(plusDiffMatch[1], options.workspaceRoot);
      if (norm) diffHintsSet.add(norm);
      continue;
    }

    // 1. TypeScript compiler diagnostic:
    //    src/foo.ts(42,15): error TS2345: ...
    //    src/foo.ts:42:15 - error TS2345: ...
    const tscParen = /^([^\s:(]+?\.[cm]?tsx?)\((\d+),(\d+)\):\s*error\s+(TS\d+:\s*.+)$/u.exec(
      trimmed,
    );
    const tscColon = /^([^\s:(]+?\.[cm]?tsx?):(\d+):(\d+)\s*-\s*error\s+(TS\d+:\s*.+)$/u.exec(
      trimmed,
    );
    const tscMatch = tscParen ?? tscColon;
    if (tscMatch) {
      framework = 'tsc';
      const file = normalizeWorkspaceFilePath(tscMatch[1]!, options.workspaceRoot);
      const line = Number.parseInt(tscMatch[2]!, 10);
      const column = Number.parseInt(tscMatch[3]!, 10);
      const message = tscMatch[4]!.trim();
      if (file) {
        pushCase({ file, line, column, message });
        diffHintsSet.add(file);
        pushStack(`${file}:${line}:${column} error ${message}`);
      }
      continue;
    }

    // 2. Vitest / Jest FAIL header:
    //    FAIL  tests/foo.test.ts > suite > test case
    //    FAIL  tests/foo.test.ts [ tests/foo.test.ts ]
    //    FAIL  tests/foo.test.ts
    const vitestFail = /^FAIL\s+([^\s[\]]+?\.(?:[cm]?[jt]sx?))(?:\s*>\s*(.+?))?(?:\s+\[[^\]]+\])?\s*$/u.exec(
      trimmed,
    );
    if (vitestFail) {
      if (framework === 'unknown') {
        framework = trimmed.includes('>') || trimmed.includes('[') ? 'vitest' : 'vitest';
      }
      const file = normalizeWorkspaceFilePath(vitestFail[1]!, options.workspaceRoot);
      const testName = vitestFail[2]?.trim();
      if (file) {
        activeFileHeader = file;
        failingFilesSet.add(file);
        if (testName) {
          pushCase({ file, testName });
        }
      }
      continue;
    }

    // Vitest file header line: `❯ tests/foo.test.ts (2 tests | 1 failed)` or `× tests/foo.test.ts`
    const vitestSuiteHeader = /^[❯×✕✖]\s+([^\s()]+\.(?:[cm]?[jt]sx?))(?:\s+\([^)]*\))?(?:\s+\d+(?:\.\d+)?\s*m?s)?$/u.exec(
      trimmed,
    );
    if (vitestSuiteHeader?.[1]) {
      const file = normalizeWorkspaceFilePath(vitestSuiteHeader[1], options.workspaceRoot);
      if (file) {
        if (framework === 'unknown') framework = 'vitest';
        activeFileHeader = file;
        if (trimmed.includes('failed') || /^[×✕✖]/u.test(trimmed)) {
          failingFilesSet.add(file);
        }
      }
      continue;
    }

    // Vitest / Jest / Node failing case bullet:
    //   × suite > test name 12ms
    //   ● suite › test name
    //   ✖ test name (2.3ms)
    const caseBullet = /^(?:[×✕✖]|●)\s+(.+)$/u.exec(trimmed);
    if (caseBullet?.[1]) {
      const rawName = caseBullet[1].trim();
      // Skip Vitest summary line like "× 1 failed"
      if (!/^\d+\s+failed\b/iu.test(rawName)) {
        if (trimmed.startsWith('●') && framework === 'unknown') {
          framework = 'jest';
        } else if (trimmed.startsWith('✖') && framework === 'unknown') {
          framework = 'node_test';
        } else if (framework === 'unknown') {
          framework = 'vitest';
        }
        const cleanedName = rawName
          .replace(/\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\)\s*$/iu, '')
          .replace(/\s+\d+(?:\.\d+)?\s*(?:ms|s)\s*$/iu, '')
          .trim();
        if (cleanedName) {
          pushCase({
            ...(activeFileHeader ? { file: activeFileHeader } : {}),
            testName: cleanedName,
          });
        }
      }
      continue;
    }

    // 3. Go test failures:
    //    --- FAIL: TestFoo/sub (0.01s)
    //        foo_test.go:42: expected 1, got 2
    //    FAIL\texample.com/pkg\t0.123s
    const goFailCase = /^---\s+FAIL:\s+([A-Za-z0-9_./-]+)\s+\([^)]+\)$/u.exec(trimmed);
    if (goFailCase?.[1]) {
      framework = 'go_test';
      const testName = goFailCase[1];
      let file: string | undefined;
      let lineNum: number | undefined;
      let message: string | undefined;
      const nextLine = lines[i + 1]?.trim() ?? '';
      const goDetail = /^([^\s:]+\.go):(\d+):\s*(.+)$/u.exec(nextLine);
      if (goDetail) {
        file = normalizeWorkspaceFilePath(goDetail[1]!, options.workspaceRoot);
        lineNum = Number.parseInt(goDetail[2]!, 10);
        message = goDetail[3]!.trim();
        pushStack(`${file ?? goDetail[1]!}:${lineNum}: ${message}`);
      }
      pushCase({
        ...(file ? { file } : {}),
        testName,
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        ...(message ? { message } : {}),
      });
      continue;
    }

    const goFailPkg = /^FAIL\s+([^\s]+)\s+\d+(?:\.\d+)?s$/u.exec(trimmed);
    if (goFailPkg?.[1]) {
      framework = 'go_test';
      const pkg = goFailPkg[1];
      if (pkg.startsWith('./')) {
        goPackagesSet.add(pkg);
      }
      continue;
    }

    // 4. ESLint header + indented error line OR unix format:
    const eslintUnix = /^([^\s:]+\.(?:[cm]?[jt]sx?)):(\d+):(\d+):\s+(.+?)\s+\[(?:Error|Warning)\/[^\]]+\]$/u.exec(
      trimmed,
    );
    if (eslintUnix) {
      framework = 'eslint';
      const file = normalizeWorkspaceFilePath(eslintUnix[1]!, options.workspaceRoot);
      const lineNum = Number.parseInt(eslintUnix[2]!, 10);
      const colNum = Number.parseInt(eslintUnix[3]!, 10);
      const msg = eslintUnix[4]!.trim();
      if (file) {
        pushCase({ file, line: lineNum, column: colNum, message: msg });
        diffHintsSet.add(file);
        pushStack(`${file}:${lineNum}:${colNum} ${msg}`);
      }
      continue;
    }

    const eslintLine = /^(\d+):(\d+)\s+error\s+(.+?)(?:\s{2,}([@A-Za-z0-9/_-]+))?$/u.exec(trimmed);
    if (eslintLine && activeFileHeader) {
      framework = 'eslint';
      const lineNum = Number.parseInt(eslintLine[1]!, 10);
      const colNum = Number.parseInt(eslintLine[2]!, 10);
      const rule = eslintLine[4] ? ` (${eslintLine[4]})` : '';
      const msg = `${eslintLine[3]!.trim()}${rule}`;
      pushCase({ file: activeFileHeader, line: lineNum, column: colNum, message: msg });
      diffHintsSet.add(activeFileHeader);
      pushStack(`${activeFileHeader}:${lineNum}:${colNum} error ${msg}`);
      continue;
    }

    // Standalone file path line (used by ESLint stylish formatter)
    if (
      /^(?:\/|[A-Za-z]:\\|\.{0,2}\/|src\/|tests?\/|packages?\/)[^\s]+\.(?:[cm]?[jt]sx?)$/u.test(
        trimmed,
      )
    ) {
      const norm = normalizeWorkspaceFilePath(trimmed, options.workspaceRoot);
      if (norm) {
        activeFileHeader = norm;
      }
      continue;
    }

    // 5. Node --check syntax error header: `<file>:<line>` followed later by `SyntaxError: ...`
    const syntaxLoc = /^([^\s:]+\.(?:[cm]?js)):(\d+)$/u.exec(trimmed);
    if (syntaxLoc?.[1] && syntaxLoc[2]) {
      const norm = normalizeWorkspaceFilePath(syntaxLoc[1], options.workspaceRoot);
      if (norm) {
        pendingSyntaxFile = { file: norm, line: Number.parseInt(syntaxLoc[2], 10) };
      }
      continue;
    }

    // 6. Error headline & stack frames
    if (
      /^(?:AssertionError|TypeError|ReferenceError|RangeError|SyntaxError|Error|Expected|Received)\s*:/u.test(
        trimmed,
      )
    ) {
      lastErrorMessage = trimmed;
      pushStack(trimmed);
      if (trimmed.startsWith('SyntaxError:') && pendingSyntaxFile) {
        framework = 'node_syntax';
        pushCase({
          file: pendingSyntaxFile.file,
          line: pendingSyntaxFile.line,
          message: trimmed,
        });
        diffHintsSet.add(pendingSyntaxFile.file);
        pendingSyntaxFile = undefined;
      }
      continue;
    }

    // Vitest pointer frame: `❯ tests/foo.test.ts:14:22` or JS stack frame: `at fn (src/foo.ts:19:11)`
    const stackFileMatch =
      /^(?:❯\s+|at\s+(?:[^\s(]+\s+\()?)(.+?\.(?:[cm]?[jt]sx?|go|py)):(\d+)(?::(\d+))?\)?/u.exec(
        trimmed,
      );
    if (stackFileMatch?.[1]) {
      const norm = normalizeWorkspaceFilePath(stackFileMatch[1], options.workspaceRoot);
      if (norm) {
        const lineNum = Number.parseInt(stackFileMatch[2]!, 10);
        const colNum = stackFileMatch[3] ? Number.parseInt(stackFileMatch[3], 10) : undefined;
        pushStack(trimmed.replace(stackFileMatch[1], norm));

        const isTestFile = /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$/iu.test(norm);
        if (!isTestFile) {
          diffHintsSet.add(norm);
        } else {
          // Enrich most recent failing case missing line/file
          const targetCase = failingCases.find((c) => !c.file || (c.file === norm && c.line === undefined));
          if (targetCase) {
            const idx = failingCases.indexOf(targetCase);
            failingCases[idx] = {
              ...targetCase,
              file: targetCase.file ?? norm,
              ...(targetCase.line === undefined ? { line: lineNum } : {}),
              ...(targetCase.column === undefined && colNum !== undefined ? { column: colNum } : {}),
              ...(targetCase.message === undefined && lastErrorMessage
                ? { message: lastErrorMessage }
                : {}),
            };
            failingFilesSet.add(norm);
          }
        }
      }
    }
  }

  // Ensure FAIL <file> without testName still produces a failingCase entry
  for (const file of failingFilesSet) {
    if (!failingCases.some((c) => c.file === file)) {
      failingCases.push({
        file,
        ...(lastErrorMessage ? { message: lastErrorMessage } : {}),
      });
    }
  }

  // Attach lastErrorMessage to first failing case if it has no message
  if (lastErrorMessage && failingCases.length > 0 && !failingCases[0]!.message) {
    failingCases[0] = { ...failingCases[0]!, message: lastErrorMessage };
  }

  const failingFiles = Array.from(failingFilesSet);
  const parsed = failingCases.length > 0 || failingFiles.length > 0;
  const relatedDiffHint = Array.from(diffHintsSet).slice(0, 20);

  const targetedReproCommand =
    parsed && !sideEffect.hasSideEffect
      ? buildTargetedReproCommand({
          framework,
          failingFiles,
          failingCases,
          goPackages: Array.from(goPackagesSet),
        })
      : undefined;

  const detectedLogPath = options.logPath ?? detectLogPathFromOutput(lines);
  const refId =
    options.logRefId ??
    `log:${crypto.createHash('sha256').update(cleanOutput, 'utf8').digest('hex').slice(0, 12)}`;
  const excerpt = formatToolCompletedOutput(cleanOutput, {
    isError: true,
    maxChars: maxExcerptChars,
  });

  const summary = parsed
    ? `${framework}: ${failingCases.length} failing case(s) in ${failingFiles.length || 1} file(s)${lastErrorMessage ? ` — ${formatCompactTaskError(lastErrorMessage, 140)}` : ''}`
    : extractCollapsedToolErrorLine(cleanOutput, 160) || 'Unparseable failure output';

  return {
    parsed,
    framework,
    summary,
    failingCases,
    failingFiles,
    keyStackTrace: stackLines,
    relatedDiffHint,
    ...(targetedReproCommand ? { targetedReproCommand } : {}),
    logRef: {
      refId,
      ...(detectedLogPath ? { logPath: detectedLogPath } : {}),
      totalLines: cleanOutput ? lines.length : 0,
      excerpt,
    },
    hasExternalSideEffect: sideEffect.hasSideEffect,
    ...(sideEffect.reason ? { sideEffectReason: sideEffect.reason } : {}),
  };
}

/**
 * Formats structured failure evidence as a concise markdown block for worker retry briefs.
 */
export function formatFailureEvidenceForBrief(evidence: StructuredFailureEvidence): string {
  const lines: string[] = [
    `- Summary: ${evidence.summary}`,
    `- Parsed: ${evidence.parsed ? `yes (${evidence.framework})` : 'no (fallback to full check required)'}`,
  ];
  if (evidence.failingCases.length > 0) {
    lines.push('- Failing Cases:');
    for (const c of evidence.failingCases.slice(0, 8)) {
      const loc = c.file
        ? `${c.file}${c.line !== undefined ? `:${c.line}${c.column !== undefined ? `:${c.column}` : ''}` : ''}`
        : '(unknown file)';
      const name = c.testName ? ` — ${c.testName}` : '';
      const msg = c.message ? ` (${formatCompactTaskError(c.message, 120)})` : '';
      lines.push(`  - ${loc}${name}${msg}`);
    }
  }
  if (evidence.keyStackTrace.length > 0) {
    lines.push('- Key Stack Trace:');
    for (const frame of evidence.keyStackTrace.slice(0, 6)) {
      lines.push(`  - ${frame}`);
    }
  }
  if (evidence.relatedDiffHint.length > 0) {
    lines.push(`- Related Diff / Source Files: ${evidence.relatedDiffHint.slice(0, 10).join(', ')}`);
  }
  if (evidence.hasExternalSideEffect) {
    lines.push(
      `- Side-Effect Guard: BLOCKED auto-replay (${evidence.sideEffectReason ?? 'external side effects detected'})`,
    );
  } else if (evidence.targetedReproCommand) {
    lines.push(`- Targeted Repro Command: \`${evidence.targetedReproCommand}\``);
    lines.push(
      '- Rerun Order: verify failing case(s) first -> related test set -> mandatory full check.',
    );
  }
  lines.push(
    `- Log Reference: ${evidence.logRef.refId}${evidence.logRef.logPath ? ` (${evidence.logRef.logPath})` : ''} (${evidence.logRef.totalLines} lines)`,
  );
  return lines.join('\n');
}

/**
 * Formats a concise, ANSI-free error summary for standard-check task failures and runtime logs.
 * Prioritizes parsed failing cases/summary over noisy head banners (e.g. vitest `RUN v3.2.7 ...`),
 * and falls back to the cleaned tail of the log when unparseable.
 */
export function formatStandardCheckFailureDetail(input: {
  readonly failureMsg?: string;
  readonly evidence?: StructuredFailureEvidence;
  readonly rawLog?: string;
  readonly maxChars?: number;
}): string {
  const maxChars = Math.max(120, input.maxChars ?? 600);
  const prefix = input.failureMsg ? inline(input.failureMsg) : '';
  const evidence = input.evidence;

  if (evidence?.parsed) {
    const headline = prefix ? `${prefix} ${evidence.summary}` : evidence.summary;
    const caseLines: string[] = [];
    for (const c of evidence.failingCases.slice(0, 4)) {
      const loc = c.file
        ? `${c.file}${c.line !== undefined ? `:${c.line}` : ''}`
        : '(unknown file)';
      const name = c.testName ? ` — ${formatCompactTaskError(c.testName, 90)}` : '';
      const msg = c.message ? ` (${formatCompactTaskError(c.message, 120)})` : '';
      caseLines.push(`- ${loc}${name}${msg}`);
    }
    const combined = caseLines.length > 0 ? `${headline}\n${caseLines.join('\n')}` : headline;
    return combined.length <= maxChars ? combined : `${combined.slice(0, maxChars - 1).trimEnd()}…`;
  }

  const cleanLog = stripVTControlCharacters(input.rawLog ?? '').trim();
  if (!cleanLog) return prefix;

  const budget = prefix ? Math.max(60, maxChars - prefix.length - 1) : maxChars;
  let excerpt = cleanLog;
  if (excerpt.length > budget) {
    const start = excerpt.length - budget;
    const boundary = excerpt.indexOf('\n', start);
    excerpt =
      boundary >= 0 && boundary < excerpt.length - 1
        ? excerpt.slice(boundary + 1).trimStart()
        : excerpt.slice(-budget).trimStart();
  }
  return prefix ? `${prefix}\n${excerpt}` : excerpt;
}

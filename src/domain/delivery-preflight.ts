import fs from 'node:fs';
import path from 'node:path';

export type TruncationReason = 'max_tokens' | 'unclosed_code_fence';

export interface TruncationDetectionResult {
  readonly truncated: boolean;
  readonly reason?: TruncationReason;
  readonly detail?: string;
}

export interface DeliveryPreflightCheckInput {
  readonly cwd: string;
  readonly replyText: string;
  readonly declaredArtifacts: readonly string[];
  readonly stopReason?: string;
  /** Whether to check declaredArtifacts on disk (default: true; set false for strict readonly roles). */
  readonly checkFilesystem?: boolean;
}

export interface DeliveryPreflightCheckResult {
  readonly truncated: boolean;
  readonly truncationReason?: TruncationReason;
  readonly missingArtifacts: readonly string[];
  readonly placeholderHits: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * Head-and-tail clipping preserving both the opening context and closing constraints
 * while guaranteeing output length <= `maxChars`.
 */
export function clipHeadTail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (maxChars <= 0) return '';
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 12) return trimmed.slice(0, maxChars);

  const estimatedOmitted = trimmed.length - maxChars;
  const probeMarker = `\n... [omitted ${estimatedOmitted} chars] ...\n`;
  if (maxChars <= probeMarker.length + 12) {
    const sep = '…';
    const avail = Math.max(0, maxChars - sep.length);
    const headLen = Math.ceil(avail * 0.6);
    const tailLen = avail - headLen;
    return `${trimmed.slice(0, headLen)}${sep}${tailLen > 0 ? trimmed.slice(trimmed.length - tailLen) : ''}`;
  }

  const avail = maxChars - probeMarker.length;
  const headLen = Math.floor(avail * 0.65);
  const tailLen = avail - headLen;
  let head = trimmed.slice(0, headLen).trimEnd();
  const tail = trimmed.slice(trimmed.length - tailLen).trimStart();
  const actualOmitted = Math.max(0, trimmed.length - head.length - tail.length);
  const marker = `\n... [omitted ${actualOmitted} chars] ...\n`;
  const combined = `${head}${marker}${tail}`;
  if (combined.length <= maxChars) {
    return combined;
  }
  const overflow = combined.length - maxChars;
  head = head.slice(0, Math.max(0, head.length - overflow));
  return `${head}${marker}${tail}`.slice(0, maxChars);
}

/**
 * Detects deterministic output truncation signals:
 * - Explicit model token-limit stop reason (`max_tokens` / `length`)
 * - Unclosed CommonMark fenced code block (``` or ~~~) at end of output
 */
export function detectTruncatedOutput(
  text: string,
  stopReason?: string,
): TruncationDetectionResult {
  const normalizedStop = stopReason?.trim().toLowerCase();
  if (normalizedStop === 'max_tokens' || normalizedStop === 'length') {
    return {
      truncated: true,
      reason: 'max_tokens',
      detail: `Model stopped at output token limit (stopReason=${stopReason}).`,
    };
  }

  if (!text || !text.trim()) {
    return { truncated: false };
  }

  let openFenceChar: '`' | '~' | null = null;
  let openFenceLen = 0;

  for (const line of text.split(/\r?\n/u)) {
    if (openFenceChar === null) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (openMatch) {
        const fence = openMatch[1]!;
        const info = openMatch[2] ?? '';
        const ch = fence[0] as '`' | '~';
        // CommonMark: backtick info strings cannot contain backticks (prevents inline ```foo``` false positives).
        if (ch === '`' && info.includes('`')) {
          continue;
        }
        openFenceChar = ch;
        openFenceLen = fence.length;
      }
    } else {
      const closeRe =
        openFenceChar === '`'
          ? new RegExp(`^ {0,3}\`{${openFenceLen},}[ \\t]*$`, 'u')
          : new RegExp(`^ {0,3}~{${openFenceLen},}[ \\t]*$`, 'u');
      if (closeRe.test(line)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
    }
  }

  if (openFenceChar !== null) {
    return {
      truncated: true,
      reason: 'unclosed_code_fence',
      detail: 'Output ends inside an unclosed fenced code block.',
    };
  }

  return { truncated: false };
}

const URL_RE = /^(?:https?|file|ssh|git|ftp|mailto):/iu;
const GLOB_RE = /[*?{}[\]]/u;
const DELETION_MARKER_RE =
  /(?:\((?:deleted|removed|已删除|已移除|删除)\)|\[(?:deleted|removed|已删除|已移除)\]|^(?:deleted|removed|rm|已删除|已移除)\s*[:：-]|\s+(?:—|–|-)\s*(?:deleted|removed|已删除|已移除)\b|\b(?:deleted|removed)\s*$)/iu;
const NON_ARTIFACT_PLACEHOLDER_RE = /^(?:none|n\/a|\(none\)|无|-|—)$/iu;
const FILE_EXTENSION_RE = /\.[a-z0-9]{1,8}$/iu;

function extractCheckableArtifactPath(rawEntry: string): string | null {
  const trimmed = rawEntry.trim();
  if (!trimmed || NON_ARTIFACT_PLACEHOLDER_RE.test(trimmed)) return null;
  if (URL_RE.test(trimmed)) return null;
  if (DELETION_MARKER_RE.test(trimmed)) return null;

  let candidate = trimmed;

  // Unwrap markdown links like `[label](path)` or `[label](file:///abs/path#L10)`
  const mdLink = /^\[[^\]]+\]\(([^)]+)\)$/u.exec(candidate);
  if (mdLink?.[1]) {
    candidate = mdLink[1].trim();
    if (candidate.startsWith('file://')) {
      candidate = candidate.slice('file://'.length);
    } else if (URL_RE.test(candidate)) {
      return null;
    }
  }

  candidate = candidate.replace(/^['"`]+|['"`]+$/gu, '').trim();

  // Strip trailing parenthetical annotations like `src/a.ts (updated)` or `src/a.ts （新增）`
  candidate = candidate.replace(/\s+(?:\([^)]*\)|（[^）]*）)\s*$/u, '').trim();

  // Strip trailing description suffixes like `src/a.ts — added helper` or `src/a.ts - updated`
  candidate = candidate.replace(/\s+(?:—|–|-|:)\s+.*$/u, '').trim();

  // Strip line/column anchors like `src/a.ts:12`, `src/a.ts:12-30`, `src/a.ts#L10-L20`
  candidate = candidate
    .replace(/#L\d+(?:-L?\d+)?$/iu, '')
    .replace(/:\d+(?::\d+)?(?:-\d+)?$/u, '')
    .trim();

  if (!candidate || NON_ARTIFACT_PLACEHOLDER_RE.test(candidate)) return null;
  if (URL_RE.test(candidate)) return null;
  if (GLOB_RE.test(candidate)) return null;

  // Skip prose sentences that do not look like file paths (contain whitespace and no path separators)
  if (/\s/u.test(candidate) && !candidate.includes('/') && !candidate.includes('\\')) {
    return null;
  }

  // Require either a path separator or a file extension so bare words aren't misread as files
  if (!candidate.includes('/') && !candidate.includes('\\') && !FILE_EXTENSION_RE.test(candidate)) {
    return null;
  }

  return candidate;
}

const STRONG_TRUNCATION_PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  // `// ... existing code ...`, `// ... rest of file ...`, `// ... omitted ...`
  /\/\/\s*(?:\.\.\.|…)\s*(?:existing|rest\s+of|remaining|unchanged|omitted|more\s+(?:code|lines|methods)|same\s+as|previous\s+(?:code|implementation)|code\s+(?:above|below))[^\n]{0,60}/giu,
  // `// existing code ...`, `// rest of file ...`
  /\/\/\s*(?:existing\s+(?:code|implementation|logic|methods?|imports?|lines?)|rest\s+of\s+(?:the\s+)?(?:file|code|implementation|class|function|module)|remaining\s+(?:code|methods?|implementation|lines?)|unchanged\s+(?:code|lines?|methods?))\s*(?:\.\.\.|…)/giu,
  // `/* ... existing code ... */`, `/* ... rest of ... */`
  /\/\*\s*(?:\.\.\.|…)\s*(?:existing|rest\s+of|remaining|unchanged|omitted|same\s+as)[^*\n]{0,60}\*\//giu,
  // `/* existing code ... */`, `/* rest of file ... */`
  /\/\*\s*(?:existing\s+(?:code|implementation|logic)|rest\s+of\s+(?:the\s+)?(?:file|code|implementation)|remaining\s+(?:code|implementation)|omitted)\s*(?:\.\.\.|…)\s*\*\//giu,
  // `# ... rest of ...`, `# ... existing code ...` (Python/Shell/YAML comments at line start)
  /(?:^|\n)[ \t]*(#\s*(?:\.\.\.|…)\s*(?:existing|rest\s+of|remaining|unchanged|omitted|same\s+as)[^\n]{0,60})/giu,
  // `# rest of file ...`, `# existing code ...`
  /(?:^|\n)[ \t]*(#\s*(?:existing\s+(?:code|implementation|logic)|rest\s+of\s+(?:the\s+)?(?:file|code|implementation)|remaining\s+(?:code|implementation))\s*(?:\.\.\.|…))/giu,
  // `<!-- ... existing code ... -->`
  /<!--\s*(?:\.\.\.|…)\s*(?:existing|rest\s+of|remaining|unchanged|omitted)[^>\n]{0,60}-->/giu,
];

function detectStrongPlaceholders(replyText: string): string[] {
  if (!replyText) return [];
  const hits = new Set<string>();
  for (const pattern of STRONG_TRUNCATION_PLACEHOLDER_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(replyText)) !== null) {
      const captured = (match[1] ?? match[0]).trim();
      if (captured) {
        hits.add(captured);
      }
      if (hits.size >= 10) {
        return [...hits];
      }
    }
  }
  return [...hits];
}

/**
 * Zero-token deterministic delivery preflight check run right after a worker finishes:
 * 1. Truncation signal check (`stopReason === 'max_tokens'` or unclosed fenced code block)
 * 2. Synchronous filesystem existence check for repo-local `declaredArtifacts` (skipped when `checkFilesystem === false`)
 * 3. Strong truncation placeholder check (`// ... existing code ...`, `/* ... rest of ... *\/`, `# ... rest of ...`)
 */
export function runDeliveryPreflightCheck(
  input: DeliveryPreflightCheckInput,
): DeliveryPreflightCheckResult {
  const warnings: string[] = [];
  const truncation = detectTruncatedOutput(input.replyText, input.stopReason);
  if (truncation.truncated) {
    warnings.push(
      `Possible truncated output (${truncation.detail ?? truncation.reason ?? 'truncated'}).`,
    );
  }

  const missingSet = new Set<string>();
  const shouldCheckFs = input.checkFilesystem !== false && input.cwd.trim().length > 0;
  if (shouldCheckFs && input.declaredArtifacts.length > 0) {
    const resolvedCwd = path.resolve(input.cwd);
    for (const rawEntry of input.declaredArtifacts) {
      const candidate = extractCheckableArtifactPath(rawEntry);
      if (!candidate) continue;
      const targetPath = path.isAbsolute(candidate)
        ? path.resolve(candidate)
        : path.resolve(resolvedCwd, candidate);
      const rel = path.relative(resolvedCwd, targetPath);
      // Only check paths inside the workspace cwd; skip external paths.
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        continue;
      }
      if (!fs.existsSync(targetPath)) {
        missingSet.add(candidate);
      }
    }
  }
  const missingArtifacts = [...missingSet];
  if (missingArtifacts.length > 0) {
    warnings.push(`Declared artifact(s) not found on disk: ${missingArtifacts.join(', ')}`);
  }

  const placeholderHits = detectStrongPlaceholders(input.replyText);
  if (placeholderHits.length > 0) {
    warnings.push(
      `Output contains truncation placeholder(s): ${placeholderHits.slice(0, 3).join('; ')}`,
    );
  }

  return {
    truncated: truncation.truncated,
    ...(truncation.reason ? { truncationReason: truncation.reason } : {}),
    missingArtifacts,
    placeholderHits,
    warnings,
  };
}

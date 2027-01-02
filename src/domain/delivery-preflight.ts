import fs from 'node:fs';
import path from 'node:path';

export type TruncationReason = 'max_tokens' | 'unclosed_code_fence';

export interface TruncationDetectionResult {
  readonly truncated: boolean;
  readonly reason?: TruncationReason;
  readonly detail?: string;
}

export interface PrematureProgressDetectionOptions {
  readonly roleId?: string;
  readonly maxCheckChars?: number;
}

export interface PrematureProgressDetectionResult {
  readonly isPremature: boolean;
  readonly reason?: string;
  readonly matchedCue?: string;
}

const DEFAULT_PREMATURE_PROGRESS_MAX_CHARS = 900;

const SUBSTANTIVE_CONCLUSION_HEADER_RE =
  /(?:^|\n)\s*(?:#{1,4}\s*(?:Summary|Conclusion|Findings|Review|Verdict|Root\s*Cause|Report|Artifacts?|总结|摘要|结论|审查结论|审查报告|问题清单|根因|放行结论|验证结果|产出)\b|\*\*(?:结论|总结|审查结论|放行结论|问题清单|Conclusion|Summary|Verdict|Findings)\*\*\s*[:：]?)/iu;

const TERMINAL_VERDICT_CUE_RE =
  /(?:无问题|没有问题|未发现(?:P[0-3]|阻断|严重|明显)?问题|无需修改|不需要修改|可以放行|建议放行|放行结论|审查通过|审核通过|校验通过|验证通过|测试全绿|全部通过|已完成(?:全部|所有)?(?:核查|审查|排查|调研|修改|验证)|结论如下|\blgtm\b|\bno\s+(?:blocking\s+)?issues?\s+found\b|\bapproved?\b|\bready\s+to\s+merge\b|\bverified\b|\bno\s+changes?\s+(?:needed|required)\b)/iu;

const PREMATURE_PROGRESS_CUE_PATTERNS: readonly RegExp[] = [
  // Chinese explicit forward-looking / in-progress announcements
  /(?:接下来|下面|随后|下一步|现在开始|先|马上)(?:我)?(?:将|会|去|来|先|开始)?(?:核查|检查|排查|查看|审阅|审查|分析|验证|对比|阅读|定位|梳理|跑一下|运行|执行|确认)/u,
  /(?:正在|正准备|准备|即将)(?:核查|检查|排查|查看|审阅|审查|分析|验证|阅读|读取|定位|执行|运行|梳理|等待)/u,
  /(?:让我|我先|我将先|先去|先来|我这就)(?:查看|检查|核查|阅读|审阅|审查|分析|定位|跑一下|运行|确认)/u,
  /(?:等待(?:远程)?(?:审批|确认)|稍后(?:汇报|报告|返回|继续))[^。！？!?\n]{0,36}(?:[:：]|…|\.{3}|中)?\s*$/u,
  /(?:核查|检查|审阅|审查|查看|分析|验证|排查)[^。！？!?\n]{0,48}(?:[:：]|…|\.{3})\s*$/u,
  // English explicit forward-looking / in-progress announcements
  /\b(?:let\s+me|i['’]?ll|i\s+will|i\s+am\s+going\s+to|i['’]?m\s+going\s+to|next,?\s+i(?:\s+will|['’]ll)?|now\s+(?:checking|inspecting|reviewing|reading|verifying|running|analyzing|examining))\s+(?:inspect|check|review|read|examine|verify|run|analyze|investigate|look\s+at|audit|trace|test|diff|open|search)\b/iu,
  /\b(?:proceeding\s+to|starting\s+to|about\s+to)\s+(?:inspect|check|review|read|verify|run|analyze|audit|examine|investigate)\b/iu,
  /\b(?:next\s+step\s+is\s+to|moving\s+on\s+to)\s+(?:inspect|check|review|read|verify|run|analyze|audit)\b/iu,
  /\b(?:currently\s+(?:running|verifying|waiting)|still\s+(?:running|waiting)|in\s+progress\b[^.!?\n]{0,40}\b(?:will\s+report|waiting\s+for))\b/iu,
];

/**
 * Deterministically detects when a worker ends its turn prematurely with only a forward-looking
 * progress announcement (e.g. "接下来我将核查 git diff..." or "Let me inspect the diff next...")
 * instead of delivering a final conclusion.
 *
 * Strictly avoids false positives on:
 * - Normal short final conclusions (e.g. "已确认无问题", "无需修改", "LGTM")
 * - Reports containing explicit conclusion/summary/findings headers or structured tables/code/lists
 */
export function detectPrematureProgressReply(
  text: string,
  options: PrematureProgressDetectionOptions = {},
): PrematureProgressDetectionResult {
  const trimmed = (text ?? '').replace(/\r\n/gu, '\n').trim();
  if (!trimmed) return { isPremature: false };

  const maxChars = options.maxCheckChars ?? DEFAULT_PREMATURE_PROGRESS_MAX_CHARS;
  if (trimmed.length > maxChars) return { isPremature: false };

  // Never flag replies that already contain an explicit conclusion/summary/findings heading
  if (SUBSTANTIVE_CONCLUSION_HEADER_RE.test(trimmed)) {
    return { isPremature: false };
  }

  // Never flag structured technical outputs (fenced code blocks, structured quick-action comments,
  // markdown tables, or substantial multi-item lists)
  const hasCodeFence = /```/u.test(trimmed);
  const hasStructuredBlockComment = /<!--\s*orc-(?:quick-actions|review-result):/iu.test(trimmed);
  const hasTable = /(?:^|\n)\s*\|[^\n]+\|\s*\n\s*\|[\s:|-]+\|/u.test(trimmed);
  const bulletCount = trimmed.match(/^\s*(?:[-*•]|\d+[.)、])\s+/gmu)?.length ?? 0;
  if (hasCodeFence || hasStructuredBlockComment || hasTable || (bulletCount >= 3 && trimmed.length >= 260)) {
    return { isPremature: false };
  }

  // Extract trailing non-empty segment to distinguish a pure progress trailer from a final verdict
  const nonEmptyLines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const tailText = nonEmptyLines.slice(-2).join(' ');

  let matchedCue: string | undefined;
  for (const pattern of PREMATURE_PROGRESS_CUE_PATTERNS) {
    const tailMatch = pattern.exec(tailText);
    if (tailMatch?.[0]) {
      matchedCue = tailMatch[0].trim();
      break;
    }
    const fullMatch = pattern.exec(trimmed);
    if (fullMatch?.[0] && trimmed.length <= 280) {
      matchedCue = fullMatch[0].trim();
      break;
    }
  }

  if (!matchedCue) {
    return { isPremature: false };
  }

  // If the reply already states a terminal verdict AND the final line is NOT a forward-looking trailer, do not flag
  if (TERMINAL_VERDICT_CUE_RE.test(trimmed)) {
    const lastLine = nonEmptyLines[nonEmptyLines.length - 1] ?? '';
    const tailIsStillProgress = PREMATURE_PROGRESS_CUE_PATTERNS.some((p) => p.test(lastLine));
    if (!tailIsStillProgress) {
      return { isPremature: false };
    }
  }

  return {
    isPremature: true,
    reason: 'premature_progress_reply',
    matchedCue,
  };
}

export interface DeliveryPreflightCheckInput {
  readonly cwd: string;
  /** Optional fallback workspace/worktree roots (e.g. task-level cwd or sub-repo worktrees) for resolving relative artifacts. */
  readonly fallbackCwds?: readonly string[];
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
const NO_LOCAL_CHANGES_PROSE_RE =
  /^(?:[（(]\s*)?(?:(?:(?:本次|本任务|当前)?(?:无|没有)(?:任何)?(?:本地|仓库|代码)?(?:文件)?(?:修改|改动|变更|新增|产出|产物)|未(?:修改|改动|变更|新增|产出)(?:任何)?(?:本地|仓库|代码)?(?:文件|代码|产物)?)(?:$|[\s（(）)【】\[：:，,。.;；—–-]|(?:或|及|与))|no\s+(?:local\s+|repo(?:sitory)?\s+)?(?:files?\s+)?(?:modified|changed|changes|created|added|updated|generated|produced|artifacts?|local\s+(?:changes?|modifications?|edits?))\b)/iu;
const CJK_PROSE_PUNCT_RE = /[（）【】《》「」『』。，；：！？、]/u;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const FILE_EXTENSION_RE = /\.[a-z0-9]{1,8}$/iu;

export function extractCheckableArtifactPath(rawEntry: string): string | null {
  const trimmed = rawEntry.trim();
  if (!trimmed || NON_ARTIFACT_PLACEHOLDER_RE.test(trimmed)) return null;
  if (URL_RE.test(trimmed)) return null;
  if (DELETION_MARKER_RE.test(trimmed)) return null;
  if (NO_LOCAL_CHANGES_PROSE_RE.test(trimmed)) return null;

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

  // Strip trailing description suffixes like `src/a.ts — added helper` or `src/a.ts - updated`
  candidate = candidate.replace(/\s+(?:—|–|-|:)\s+.*$/u, '').trim();

  // Strip trailing parenthetical annotations like `src/a.ts (updated)`, `src/a.ts（新增）`, or `None (pushed origin/main).`
  candidate = candidate.replace(/(?:\s+\([^)]*\)|\s*（[^）]*）)[\s.。;；]*$/u, '').trim();

  // Re-strip surrounding quotes/backticks in case annotations followed a quoted path
  candidate = candidate.replace(/^['"`]+|['"`]+$/gu, '').trim();

  // Strip line/column anchors like `src/a.ts:12`, `src/a.ts:12-30`, `src/a.ts#L10-L20`
  candidate = candidate
    .replace(/#L\d+(?:-L?\d+)?$/iu, '')
    .replace(/:\d+(?::\d+)?(?:-\d+)?$/u, '')
    .trim();

  if (!candidate || NON_ARTIFACT_PLACEHOLDER_RE.test(candidate)) return null;
  if (NO_LOCAL_CHANGES_PROSE_RE.test(candidate)) return null;
  if (URL_RE.test(candidate)) return null;
  if (GLOB_RE.test(candidate)) return null;

  // Skip non-path prose sentences containing CJK sentence punctuation or brackets
  if (CJK_PROSE_PUNCT_RE.test(candidate)) {
    return null;
  }

  // Skip prose sentences that do not look like file paths (contain whitespace and no path separators)
  if (/\s/u.test(candidate) && !candidate.includes('/') && !candidate.includes('\\')) {
    return null;
  }

  // Skip CJK prose containing whitespace and an embedded slash (e.g. `已推送 origin/main`) without a file extension
  if (/\s/u.test(candidate) && CJK_CHAR_RE.test(candidate) && !FILE_EXTENSION_RE.test(candidate)) {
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
    const searchRoots: string[] = [resolvedCwd];
    for (const extra of input.fallbackCwds ?? []) {
      const trimmedExtra = extra.trim();
      if (!trimmedExtra) continue;
      const normExtra = path.resolve(trimmedExtra);
      if (!searchRoots.includes(normExtra)) {
        searchRoots.push(normExtra);
      }
    }
    const isInsideRoot = (root: string, target: string): boolean => {
      const rel = path.relative(root, target);
      return !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    for (const rawEntry of input.declaredArtifacts) {
      const candidate = extractCheckableArtifactPath(rawEntry);
      if (!candidate) continue;
      if (path.isAbsolute(candidate)) {
        const targetPath = path.resolve(candidate);
        // Only check paths inside one of the known workspace roots; skip external paths.
        if (!searchRoots.some((root) => isInsideRoot(root, targetPath))) {
          continue;
        }
        if (!fs.existsSync(targetPath)) {
          missingSet.add(candidate);
        }
        continue;
      }
      let checkedAnyRoot = false;
      let foundInAnyRoot = false;
      for (const root of searchRoots) {
        const targetPath = path.resolve(root, candidate);
        if (!isInsideRoot(root, targetPath)) {
          continue;
        }
        checkedAnyRoot = true;
        if (fs.existsSync(targetPath)) {
          foundInAnyRoot = true;
          break;
        }
      }
      if (checkedAnyRoot && !foundInAnyRoot) {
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

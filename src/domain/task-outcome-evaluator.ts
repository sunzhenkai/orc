import {
  MAX_REVIEW_FINDINGS_PER_REVIEW,
  resolveTaskAcceptanceRequirements,
} from './acceptance-spec.js';
import {
  detectPrematureProgressReply,
  type DeliveryPreflightCheckResult,
} from './delivery-preflight.js';
import { classifyReviewPriority } from './review.js';
import { isReadOnlyRole } from './roles.js';
import { tokenizeQuotedArgs } from './shell-lexer.js';
import { detectExternalSideEffect } from './tool-error-summary.js';
import type {
  ReviewFindingSeverity,
  SpecialistRoleId,
  TaskAcceptanceSpec,
} from './types.js';

export type WorkerOutcomeStatus = 'done' | 'failed' | 'blocked' | 'waiting_approval';

export type WorkerOutcomeErrorCategory =
  | 'provider_error_envelope'
  | 'permission_denied'
  | 'git_push_rejected'
  | 'remote_mismatch'
  | 'tool_execution_failed'
  | 'premature_progress'
  | 'active_command_pending'
  | 'pending_approval'
  | 'missing_verification_evidence'
  | 'missing_check_spec'
  | 'acceptance_check_failed';

export type ReviewVerdict = 'PASS' | 'FAIL' | 'WARN';

export interface ParsedReviewFinding {
  readonly localId: string;
  readonly severity: ReviewFindingSeverity;
  readonly summary: string;
  readonly targetKeys?: readonly string[];
  readonly caseIds?: readonly string[];
  readonly evidenceRef?: string;
}

export interface EvaluatedStandardCheckEvidence {
  readonly checkId: string;
  readonly templateId?: string;
  readonly status: 'passed' | 'failed' | 'denied' | 'unknown' | 'disabled';
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly snapshotMatch: boolean;
  readonly taskIdMatch?: boolean;
  readonly reason?: string;
}

export interface WorkerToolExecutionRecord {
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly title?: string;
  readonly command?: string;
  readonly started: boolean;
  readonly completed: boolean;
  readonly isError?: boolean;
  readonly exitCode?: number | null;
  readonly output?: string;
}

export interface WorkerDeniedPermissionInput {
  readonly toolName?: string | undefined;
  readonly title?: string | undefined;
  readonly reason?: string | undefined;
  readonly commandSummary?: string | undefined;
}

export type MissingEvidenceCause =
  | 'stale_after_write'
  | 'masked_exit_code'
  | 'failed_last_run'
  | 'never_run';

export interface MissingEvidenceDiagnostic {
  readonly checkId: string;
  readonly family: string;
  readonly cause: MissingEvidenceCause;
}

export interface EvaluateWorkerOutcomeInput {
  readonly taskKey: string;
  readonly taskTitle?: string;
  readonly taskObjective?: string;
  readonly taskAcceptance?: string;
  readonly acceptanceSpec?: TaskAcceptanceSpec;
  readonly roleId?: SpecialistRoleId;
  readonly stepId?: string;
  readonly replyText: string;
  readonly stopReason?: string;
  readonly toolExecutions?: readonly WorkerToolExecutionRecord[];
  readonly verifiedStandardCheckResults?: readonly EvaluatedStandardCheckEvidence[];
  readonly deniedPermissions?: readonly WorkerDeniedPermissionInput[];
  readonly hasPendingApproval?: boolean;
  readonly prematureProgressContinuationAttempted?: boolean;
  readonly verificationContinuationAttempted?: boolean;
  readonly declaredArtifacts?: readonly string[];
  readonly preflight?: DeliveryPreflightCheckResult;
}

export interface WorkerOutcomeDecision {
  readonly outcome: WorkerOutcomeStatus;
  readonly errorCategory?: WorkerOutcomeErrorCategory;
  readonly reason?: string;
  readonly missingItems?: readonly string[];
  readonly missingEvidenceDiagnostics?: readonly MissingEvidenceDiagnostic[];
  readonly hasExternalSideEffect: boolean;
  readonly sideEffectReason?: string;
  readonly reviewVerdict?: ReviewVerdict;
  readonly verdictConflict?: boolean;
  readonly blockingFindings?: readonly string[];
  readonly structuredFindings?: readonly ParsedReviewFinding[];
  readonly eligibleForReadOnlyContinuation?: boolean;
  readonly eligibleForVerificationContinuation?: boolean;
}

export interface StandaloneErrorEnvelopeMatch {
  readonly matched: boolean;
  readonly code?: string;
  readonly status?: string;
  readonly message?: string;
}

const SUBSTANTIVE_HEADING_RE =
  /(?:^|\n)\s*#{1,4}\s*(?:Summary|Conclusion|Findings|Review|Verdict|Root\s*Cause|Report|Artifacts?|Evidence|总结|摘要|结论|审查结论|审查报告|问题清单|根因|放行结论|验证结果|产出)\b/iu;

const SINGLE_LINE_PROVIDER_ERROR_RE =
  /^(?:(?:Error|APIError|ProviderError|HttpError|RequestError|UpstreamError|RPCError|FetchError)\s*[:：]\s*)?(?:HTTP\s+)?(?:(?:40[0-9]|50[0-9])\s*(?:[A-Z_]+|Not\s+Found|Bad\s+Request|Unauthorized|Forbidden|Too\s+Many\s+Requests|Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)|(?:NOT_FOUND|PERMISSION_DENIED|UNAUTHENTICATED|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL)\s*(?:\(\s*(?:40[0-9]|50[0-9])\s*\)|[:：\s]+(?:40[0-9]|50[0-9])?))/iu;

const DELIVERABLE_JSON_KEYS = new Set([
  'summary',
  'artifacts',
  'files',
  'result',
  'results',
  'findings',
  'verdict',
  'passed',
  'ok',
  'data',
  'tasks',
]);

/**
 * Compatibility recognizer for a complete, standalone provider/HTTP error envelope returned
 * as plain assistant text (for example, a bare `{"error":{"code":404,"status":"NOT_FOUND",...}}`).
 *
 * Strictly avoids false positives on prose, documentation, or reports that merely quote
 * error codes or sample JSON snippets alongside a substantive deliverable.
 */
export function detectStandaloneErrorEnvelope(replyText: string): StandaloneErrorEnvelopeMatch {
  const trimmed = (replyText ?? '').trim();
  if (!trimmed) return { matched: false };

  // Strip a single outer code fence ONLY if the entire reply is that single fence.
  let candidate = trimmed;
  const singleFenceMatch = /^```(?:json|text|txt)?\s*\n([\s\S]*?)\n```$/iu.exec(trimmed);
  if (singleFenceMatch?.[1]) {
    candidate = singleFenceMatch[1].trim();
  }

  // 1) Pure standalone JSON error object
  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const keys = Object.keys(obj);
        const hasDeliverableKey = keys.some((k) => DELIVERABLE_JSON_KEYS.has(k.toLowerCase()));
        if (!hasDeliverableKey) {
          const errVal = obj['error'];
          if (errVal && typeof errVal === 'object' && !Array.isArray(errVal)) {
            const errObj = errVal as Record<string, unknown>;
            const rawCode = errObj['code'] ?? errObj['statusCode'];
            const rawStatus = errObj['status'] ?? errObj['type'];
            const rawMsg = errObj['message'] ?? errObj['detail'];
            if (rawCode !== undefined || rawStatus !== undefined || rawMsg !== undefined) {
              return {
                matched: true,
                ...(rawCode !== undefined ? { code: String(rawCode) } : {}),
                ...(rawStatus !== undefined ? { status: String(rawStatus) } : {}),
                ...(rawMsg !== undefined ? { message: String(rawMsg) } : {}),
              };
            }
          }
          if (typeof errVal === 'string' && errVal.trim().length > 0 && keys.length <= 4) {
            return {
              matched: true,
              ...(obj['code'] !== undefined ? { code: String(obj['code']) } : {}),
              ...(obj['status'] !== undefined ? { status: String(obj['status']) } : {}),
              message: errVal.trim(),
            };
          }
          const topCode = obj['code'] ?? obj['statusCode'];
          const numericCode =
            typeof topCode === 'number'
              ? topCode
              : typeof topCode === 'string' && /^\d{3}$/u.test(topCode.trim())
                ? Number.parseInt(topCode.trim(), 10)
                : NaN;
          if (
            Number.isFinite(numericCode) &&
            numericCode >= 400 &&
            numericCode < 600 &&
            keys.length <= 6 &&
            (typeof obj['status'] === 'string' || typeof obj['message'] === 'string')
          ) {
            return {
              matched: true,
              code: String(numericCode),
              ...(typeof obj['status'] === 'string' ? { status: obj['status'] } : {}),
              ...(typeof obj['message'] === 'string' ? { message: obj['message'] } : {}),
            };
          }
        }
      }
    } catch {
      // Not valid JSON; continue to single-line envelope check
    }
  }

  // 2) Short standalone error line with no deliverable headings
  if (candidate.length <= 400 && !SUBSTANTIVE_HEADING_RE.test(candidate)) {
    const lines = candidate
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length >= 1 && lines.length <= 3) {
      const joined = lines.join(' ');
      if (SINGLE_LINE_PROVIDER_ERROR_RE.test(joined)) {
        const codeMatch = /\b(40\d|50\d)\b/u.exec(joined);
        const statusMatch =
          /\b(NOT_FOUND|PERMISSION_DENIED|UNAUTHENTICATED|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL)\b/u.exec(
            joined,
          );
        return {
          matched: true,
          ...(codeMatch?.[1] ? { code: codeMatch[1] } : {}),
          ...(statusMatch?.[1] ? { status: statusMatch[1] } : {}),
          message: joined.slice(0, 240),
        };
      }
    }
  }

  return { matched: false };
}

// Split English (word-boundary) and Chinese (CJK-safe trailing boundary) verdict tokens,
// allowing optional bold/backticks/quotes around verdicts and Chinese/ASCII parenthetical notes
// (e.g. `**评审结论：通过（原 5 项 P1 已闭环）**`, `Verdict: PASS(all green)`, `评审结论：\`FAIL\``).
const VERDICT_LINE_PREFIX = String.raw`(?:^|\n)\s*(?:#{1,4}\s*)?(?:\*\*)?`;
const VERDICT_HEADERS_FULL = String.raw`Verdict|Review\s+Verdict|Conclusion|Decision|审查结论|评审结论|放行结论|结论`;
const VERDICT_HEADERS_WARN = String.raw`Verdict|Review\s+Verdict|审查结论|评审结论`;
const VERDICT_WRAP = '(?:(?:\\*\\*)|[`"\'])*';
const VERDICT_TRAILING_BOUNDARY = '(?=$|[\\s*`"\'（(）)【[\\]】。，、；！？:：·/—-])';
const STANDALONE_VERDICT_PREFIX = String.raw`(?:^|\n)[ \t]*(?:#{1,4}[ \t]+)?(?:[✅❌⚠️🟢🔴🟡✔✗][ \t]*)?${VERDICT_WRAP}`;
// Require an explicit clause/line delimiter after standalone uppercase English verdicts so prose
// like "PASS values into ..." or "FAIL fast when ..." never triggers a false verdict.
const STANDALONE_EN_TRAILING = String.raw`${VERDICT_WRAP}(?=$|[ \t]*(?:\n|$|[—–:：|]|-[ \t]+|[（(\[【。，、；！？!.,]))`;

function buildReviewVerdictRegex(options: {
  readonly headers: string;
  readonly enTokens: string;
  readonly zhTokens: string;
  readonly allowEqualsToken?: string;
}): RegExp {
  const tokenAlt = `(?:(?:${options.enTokens})${VERDICT_TRAILING_BOUNDARY}|(?:${options.zhTokens})${VERDICT_TRAILING_BOUNDARY})`;
  const headerPattern = `${VERDICT_LINE_PREFIX}(?:${options.headers})(?:\\*\\*)?\\s*(?:[:：]|[—–]|-(?=\\s))\\s*${VERDICT_WRAP}${tokenAlt}${VERDICT_WRAP}`;
  if (!options.allowEqualsToken) {
    return new RegExp(headerPattern, 'iu');
  }
  const eqPattern = `${VERDICT_LINE_PREFIX}verdict\\s*=\\s*\`?${options.allowEqualsToken}\`?(?=$|[\\s*\`"'（(）)])`;
  return new RegExp(`(?:${headerPattern}|${eqPattern})`, 'iu');
}

function buildStandaloneReviewVerdictRegex(options: {
  readonly enTokens: string;
  readonly zhTokens: string;
}): RegExp {
  // Case-sensitive for English standalone verdicts (must be ALL-CAPS like `**PASS / LGTM** — ...`,
  // `**FAIL**`, `APPROVED`, `REQUEST CHANGES`) to prevent matching ordinary sentence openers.
  const enPattern = `${STANDALONE_VERDICT_PREFIX}(?:${options.enTokens})${STANDALONE_EN_TRAILING}`;
  const zhPattern = `${STANDALONE_VERDICT_PREFIX}(?:${options.zhTokens})${VERDICT_WRAP}${VERDICT_TRAILING_BOUNDARY}`;
  return new RegExp(`(?:${enPattern}|${zhPattern})`, 'u');
}

const REVIEW_FAIL_VERDICT_RE = buildReviewVerdictRegex({
  headers: VERDICT_HEADERS_FULL,
  enTokens: String.raw`FAIL(?:ED)?|NO[- ]?GO|REJECT(?:ED)?|REQUEST[- ]?CHANGES`,
  zhTokens: String.raw`不通过|拒绝放行|打回`,
  allowEqualsToken: 'fail',
});

const REVIEW_FAIL_STANDALONE_VERDICT_RE = buildStandaloneReviewVerdictRegex({
  enTokens: String.raw`FAIL(?:ED)?|NO[- ]?GO|REJECT(?:ED)?|REQUEST[- ]?CHANGES`,
  zhTokens: String.raw`审查不通过|评审不通过|复核不通过|复审不通过|拒绝放行`,
});

const REVIEW_PASS_VERDICT_RE = buildReviewVerdictRegex({
  headers: VERDICT_HEADERS_FULL,
  enTokens: String.raw`PASS(?:\s*\/\s*LGTM)?(?!\s+WITH\s+WARNINGS\b)|PASSED|APPROVE(?:D)?|GO|LGTM`,
  zhTokens: String.raw`审查通过|评审通过|复核通过|复审通过|建议放行|可以放行|通过`,
  allowEqualsToken: 'pass',
});

const REVIEW_PASS_STANDALONE_VERDICT_RE = buildStandaloneReviewVerdictRegex({
  enTokens: String.raw`PASS(?:\s*\/\s*LGTM)?(?!\s+WITH\s+WARNINGS\b)|PASSED|LGTM|APPROVE(?:D)?`,
  zhTokens: String.raw`审查通过|评审通过|复核通过|复审通过|建议放行|可以放行`,
});

const REVIEW_WARN_VERDICT_RE = buildReviewVerdictRegex({
  headers: VERDICT_HEADERS_WARN,
  enTokens: String.raw`PASS\s+WITH\s+WARNINGS|WARN(?:ING)?`,
  zhTokens: String.raw`有条件通过`,
});

const REVIEW_WARN_STANDALONE_VERDICT_RE = buildStandaloneReviewVerdictRegex({
  enTokens: String.raw`PASS\s+WITH\s+WARNINGS|WARN(?:ING)?`,
  zhTokens: String.raw`有条件通过`,
});

const BLOCKING_FINDING_LINE_RE =
  /^\s*(?:(?:[-*•]|\d+[.)、]|#{2,5})\s*(?:\*\*\[?(?:P[01](?:-\d+)?|BLOCKER|CRITICAL|FAIL|阻断|严重)\]?\*\*|\[(?:P[01](?:-\d+)?|BLOCKER|CRITICAL|FAIL|阻断|严重)\]|(?:P[01](?:-\d+)?(?![\d-])|BLOCKER|CRITICAL|FAIL|阻断|严重)(?!\s*[、,，/]\s*P[0-3](?:-\d+)?\b))[\s:：—-]*(.+)|\|\s*(?:[^|\n]{1,32}\|\s*)?(?:(?:\*\*|`)*\[?(?:P[01](?:-\d+)?|BLOCKER|CRITICAL|FAIL|阻断|严重)\]?(?:\*\*|`)*)\s*\|(.+))$/iu;

const P2_FINDING_LINE_RE =
  /^\s*(?:(?:[-*•]|\d+[.)、]|#{2,5})\s*(?:\*\*\[?P2(?:-\d+)?\]?\*\*|\[P2(?:-\d+)?\]|P2(?:-\d+)?(?![\d-])(?!\s*[、,，/]\s*P[0-3](?:-\d+)?\b))[\s:：—-]*(.+)|\|\s*(?:[^|\n]{1,32}\|\s*)?(?:(?:\*\*|`)*\[?P2(?:-\d+)?\]?(?:\*\*|`)*)\s*\|(.+))$/iu;

const FINDINGS_SECTION_HEADER_RE =
  /^#{1,4}\s*(?:Blocking\s+Findings|Findings|Issues|Defects|Review\s+Findings|阻塞发现|问题清单|审查发现)\b/iu;

const NON_FINDINGS_SECTION_HEADER_RE =
  /^#{1,4}\s*(?:Summary|Artifacts|Changed\s+Files|Resolved(?:\s+Findings)?|Fixed(?:\s+Findings)?|Verified(?:\s+Findings)?|Closed\s+Findings|Remediated|总结|摘要|产物|制品|变更文件|已修复(?:项|清单|问题)?|已解决(?:项|清单|问题)?|已闭环(?:项|清单|问题)?|复核通过(?:项|清单)?|复核清单|复核明细)\b/iu;

const NESTED_METADATA_BULLET_RE =
  /^(?:\*\*)?(?:位置|文件|行号|根因|原因|影响|证据|建议|修复建议|整改建议|复现|说明|location|file|line|root\s*cause|cause|impact|evidence|suggestion|recommendation|fix|repro)(?:\*\*)?\s*[:：]/iu;

const TABLE_SEPARATOR_ROW_RE = /^\|\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/u;

function stripFencedCodeBlocks(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

function inferFindingSeverity(text: string): ReviewFindingSeverity {
  if (/(?:\bP0(?:-\d+)?\b|\bBLOCKER\b|\bCRITICAL\b|阻断)/iu.test(text)) return 'P0';
  if (/(?:\bP2(?:-\d+)?\b)/iu.test(text)) return 'P2';
  const classified = classifyReviewPriority(text);
  if (classified === 'P0') return 'P0';
  if (classified === 'P2') return 'P2';
  return 'P1';
}

const STRUCTURED_REVIEW_RESULT_FENCE_RE = /```orc-review-result\s*\n([\s\S]*?)```/giu;
const STRUCTURED_REVIEW_RESULT_COMMENT_RE = /<!--\s*orc-review-result:\s*(\{[\s\S]*?\})\s*-->/giu;

/**
 * Parses an explicit machine-readable Reviewer verdict & findings payload from either
 * a fenced ```` ```orc-review-result ```` JSON block or an HTML comment
 * `<!-- orc-review-result: {...} -->`. Preferred over Markdown prose regex scraping.
 */
export function extractStructuredReviewResultBlock(replyText?: string):
  | {
      readonly reviewVerdict?: ReviewVerdict;
      readonly blockingFindings: readonly string[];
      readonly structuredFindings: readonly ParsedReviewFinding[];
    }
  | undefined {
  if (!replyText || !replyText.trim()) return undefined;
  const payloads: string[] = [];
  for (const re of [STRUCTURED_REVIEW_RESULT_FENCE_RE, STRUCTURED_REVIEW_RESULT_COMMENT_RE]) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(replyText)) !== null) {
      if (match[1]?.trim()) payloads.push(match[1].trim());
    }
  }
  for (let i = payloads.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(payloads[i]!) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      const rawVerdict =
        typeof rec['verdict'] === 'string' ? rec['verdict'].trim().toUpperCase() : '';
      const reviewVerdict: ReviewVerdict | undefined =
        rawVerdict === 'PASS' || rawVerdict === 'FAIL' || rawVerdict === 'WARN'
          ? rawVerdict
          : undefined;
      const rawFindings = Array.isArray(rec['findings']) ? rec['findings'] : [];
      const blockingFindings: string[] = [];
      const structuredFindings: ParsedReviewFinding[] = [];
      let seq = 0;
      for (const item of rawFindings) {
        if (structuredFindings.length >= MAX_REVIEW_FINDINGS_PER_REVIEW) break;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const f = item as Record<string, unknown>;
        const summary =
          typeof f['summary'] === 'string' ? f['summary'].trim().replace(/\s+/gu, ' ').slice(0, 240) : '';
        if (!summary) continue;
        seq += 1;
        const rawSev =
          typeof f['severity'] === 'string' ? f['severity'].trim().toUpperCase() : '';
        const severity: ReviewFindingSeverity =
          rawSev === 'P0' || rawSev === 'P1' || rawSev === 'P2'
            ? rawSev
            : rawSev === 'BLOCKER' || rawSev === 'CRITICAL'
              ? 'P0'
              : rawSev === 'P3' || rawSev === 'LOW' || rawSev === 'MINOR'
                ? 'P2'
                : inferFindingSeverity(summary);
        const rawId = typeof f['id'] === 'string' && f['id'].trim() ? f['id'].trim() : `F-${seq}`;
        const targetKeys = Array.isArray(f['targetKeys'])
          ? f['targetKeys']
              .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
              .map((k) => k.trim().toUpperCase())
              .slice(0, 32)
          : [];
        structuredFindings.push({
          localId: rawId,
          severity,
          summary,
          ...(targetKeys.length > 0 ? { targetKeys } : {}),
        });
        if (severity === 'P0' || severity === 'P1') {
          blockingFindings.push(summary);
        }
      }
      if (reviewVerdict || structuredFindings.length > 0) {
        return {
          ...(reviewVerdict ? { reviewVerdict } : {}),
          blockingFindings,
          structuredFindings,
        };
      }
    } catch {
      // Ignore malformed JSON blocks and continue
    }
  }
  return undefined;
}

function extractTargetKeysFromFinding(text: string): string[] {
  const targets = new Set<string>();
  const targetMatch =
    /(?:Target|目标|针对)\s*[:：]?\s*([A-Z][A-Z0-9_-]{1,24}(?:\s*[,，/、]\s*[A-Z][A-Z0-9_-]{1,24})*)/gu;
  for (const m of text.matchAll(targetMatch)) {
    const rawList = m[1] ?? '';
    for (const part of rawList.split(/[,，/、\s]+/u)) {
      const k = part.trim().toUpperCase();
      if (k && !/^P[012]$/.test(k)) targets.add(k);
    }
  }
  return [...targets].slice(0, 32);
}

/**
 * Extracts structured review verdict (`PASS` / `FAIL` / `WARN`) and blocking/P2 findings from
 * a reviewer task's output so review tasks can finish as `done` while keeping blocking
 * findings traceable for Q2 verification gates and remediation follow-ups.
 *
 * Hardened for S2/F2:
 * - Ignores fenced code examples
 * - Supports EN/ZH verdicts, backticks, bold, and parenthetical notes (`PASS(...)`, `通过（...）`)
 * - Detects conflicting top-level PASS + FAIL verdicts (fails closed with conflict finding)
 * - Supports Markdown headings, bullets, and 1st/2nd-column severity tables
 * - Never double-counts nested sub-bullets or metadata lines (`位置`/`根因`/`修复建议`)
 */
export function extractReviewVerdictAndFindings(replyText: string): {
  readonly reviewVerdict?: ReviewVerdict;
  readonly verdictConflict?: boolean;
  readonly blockingFindings: readonly string[];
  readonly structuredFindings: readonly ParsedReviewFinding[];
} {
  const normalized = (replyText ?? '').replace(/\r\n/gu, '\n').trim();
  if (!normalized) return { blockingFindings: [], structuredFindings: [] };

  // Prefer explicit structured ```orc-review-result / <!-- orc-review-result: {...} --> payloads
  // over prose regex scraping so code examples or prose discussions never cause verdict conflicts.
  const structuredBlock = extractStructuredReviewResultBlock(normalized);
  if (structuredBlock) {
    return structuredBlock;
  }

  const unscopedText = stripFencedCodeBlocks(normalized);
  const hasFail =
    REVIEW_FAIL_VERDICT_RE.test(unscopedText) ||
    REVIEW_FAIL_STANDALONE_VERDICT_RE.test(unscopedText);
  const hasPass =
    REVIEW_PASS_VERDICT_RE.test(unscopedText) ||
    REVIEW_PASS_STANDALONE_VERDICT_RE.test(unscopedText);
  const hasWarn =
    REVIEW_WARN_VERDICT_RE.test(unscopedText) ||
    REVIEW_WARN_STANDALONE_VERDICT_RE.test(unscopedText);

  let reviewVerdict: ReviewVerdict | undefined;
  let verdictConflict = false;
  if (hasFail && hasPass) {
    reviewVerdict = 'FAIL';
    verdictConflict = true;
  } else if (hasFail) {
    reviewVerdict = 'FAIL';
  } else if (hasWarn) {
    reviewVerdict = 'WARN';
  } else if (hasPass) {
    reviewVerdict = 'PASS';
  }

  const findings: string[] = [];
  const structuredFindings: ParsedReviewFinding[] = [];
  const seen = new Set<string>();
  let findingSeq = 0;

  const addFinding = (raw: string, explicitSeverity?: ReviewFindingSeverity): void => {
    if (structuredFindings.length >= MAX_REVIEW_FINDINGS_PER_REVIEW) return;
    const cleaned = raw.trim().replace(/\s+/gu, ' ').slice(0, 240);
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    findingSeq += 1;
    const severity = explicitSeverity ?? inferFindingSeverity(cleaned);
    const localIdMatch = /\b((?:P[012]|RF|F|D|S)-?\d+)\b/u.exec(cleaned);
    const localId = localIdMatch?.[1] ?? `F-${findingSeq}`;
    const targetKeys = extractTargetKeysFromFinding(cleaned);
    structuredFindings.push({
      localId: `${localId}-${findingSeq}`,
      severity,
      summary: cleaned,
      ...(targetKeys.length > 0 ? { targetKeys } : {}),
    });
    if (severity === 'P0' || severity === 'P1') {
      findings.push(cleaned);
    }
  };

  if (verdictConflict) {
    addFinding(
      '[P1] Conflicting review verdicts detected (both PASS and FAIL present); explicit structured re-review required.',
      'P1',
    );
  }

  const lines = unscopedText.split('\n');
  let sectionKind: 'neutral' | 'findings' | 'non_findings' = 'neutral';
  const isCleanPassReport = reviewVerdict === 'PASS' && !verdictConflict;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (TABLE_SEPARATOR_ROW_RE.test(trimmed)) continue;

    // Ignore indented nested sub-bullets (2+ leading spaces or tab) to avoid double-counting sub-items
    const leadingIndent = /^([ \t]*)/u.exec(line)?.[1] ?? '';
    const isNestedSubBullet =
      (leadingIndent.includes('\t') || leadingIndent.length >= 2) &&
      /^(?:[-*•]|\d+[.)、])\s+/u.test(trimmed);
    if (isNestedSubBullet) continue;

    const blockingMatch = BLOCKING_FINDING_LINE_RE.exec(line);
    const p2Match = !blockingMatch ? P2_FINDING_LINE_RE.exec(line) : null;

    // Track Markdown section headers first unless the heading itself is a severity-tagged finding
    // (e.g. `### [P1] Missing guard`) outside non-finding sections.
    if (/^#{1,4}\s+/u.test(trimmed) && !blockingMatch && !p2Match) {
      if (FINDINGS_SECTION_HEADER_RE.test(trimmed)) {
        sectionKind = 'findings';
      } else if (NON_FINDINGS_SECTION_HEADER_RE.test(trimmed)) {
        sectionKind = 'non_findings';
      } else {
        sectionKind = 'neutral';
      }
      continue;
    }

    // Never scrape new open findings from Summary / Artifacts / Resolved sections.
    if (sectionKind === 'non_findings') continue;

    // In an unambiguous PASS re-review report, numbered/bulleted itemizations outside an explicit
    // Findings section recap previously remediated IDs (e.g. `1. **[P1-1]** ...`, `2. **[P1-2]** ...`)
    // rather than reporting new blocking defects.
    if (isCleanPassReport && sectionKind !== 'findings') continue;

    if (blockingMatch) {
      const cleaned = trimmed
        .replace(/^(?:[-*•]|\d+[.)、]|#{2,5})\s*/u, '')
        .replace(/^\|\s*|\s*\|$/gu, '')
        .replace(/\s*\|\s*/gu, ' · ');
      addFinding(cleaned, inferFindingSeverity(cleaned) === 'P0' ? 'P0' : 'P1');
      continue;
    }

    if (p2Match) {
      const cleaned = trimmed
        .replace(/^(?:[-*•]|\d+[.)、]|#{2,5})\s*/u, '')
        .replace(/^\|\s*|\s*\|$/gu, '')
        .replace(/\s*\|\s*/gu, ' · ');
      addFinding(cleaned, 'P2');
      continue;
    }

    if (sectionKind === 'findings' && reviewVerdict === 'FAIL') {
      const bullet = /^(?:[-*•]|\d+[.)、])\s+(.+)$/u.exec(trimmed);
      if (
        bullet?.[1] &&
        !/^(?:none|无|no\s+issues?)$/iu.test(bullet[1].trim()) &&
        !NESTED_METADATA_BULLET_RE.test(bullet[1].trim())
      ) {
        addFinding(bullet[1], 'P1');
      }
    }
  }

  // If explicit P0/P1 findings were present even without a formal "Verdict:" header, infer FAIL.
  if (!reviewVerdict && findings.length > 0) {
    reviewVerdict = 'FAIL';
  }

  return {
    ...(reviewVerdict ? { reviewVerdict } : {}),
    ...(verdictConflict ? { verdictConflict: true } : {}),
    blockingFindings: findings.slice(0, MAX_REVIEW_FINDINGS_PER_REVIEW),
    structuredFindings,
  };
}

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'delete_file',
  'remove_file',
  'create_file',
]);

const MUTATING_SHELL_CMD_RE =
  /(?:\b(?:git\s+(?:push|commit|merge|rebase|reset|checkout|cherry-pick|tag|clean)|rm\s+|mv\s+|cp\s+|chmod\s+|chown\s+|sudo\s+|sed\s+(?:[^\n]*\s)?(?:-[^\s]*i|--in-place\b)|tee\b|sqlite3\b|docker\s+(?:push|compose\s+up|rm)|kubectl\s+(?:apply|delete|rollout)|pnpm\s+publish|npm\s+publish|curl\s+[^|\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--data|-d\s))|(?:^|[^-=<>])(?:[0-9]?>|>>)\s*[^\s=>])/iu;

const HARMLESS_FD_OR_DEVNULL_REDIR_RE =
  /(^|[\s;|&])(?:[0-9]?>&[0-9-]+|&>[0-9-]+|(?:[0-9]?>|>>|&>)\s*\/dev\/null)(?=$|[\s;|&>])/gu;

const TMP_LOG_REDIR_RE =
  /(^|[\s;|&])(?:[0-9]?>|>>|&>)\s*((?:\/tmp\/|\.tmp\/)[^\s;|&><]+)(?=$|[\s;|&>])/gu;

/**
 * Strips harmless fd duplications (`2>&1`, `1>&2`, `>&2`, `2>&-`) and `/dev/null`
 * redirections so read-only / verification commands are never misclassified as file writes.
 */
function stripHarmlessRedirections(command: string): string {
  return command.replace(HARMLESS_FD_OR_DEVNULL_REDIR_RE, '$1');
}

/**
 * Strips redirections targeting `/tmp/...` or `.tmp/...` (without `..` traversal) so
 * writing verification logs to temp files does not invalidate workspace freshness (`lastWriteIdx`).
 */
function stripTempLogRedirections(command: string): string {
  return command.replace(TMP_LOG_REDIR_RE, (full, prefix: string, targetPath: string) => {
    if (targetPath.includes('..')) return full;
    return prefix;
  });
}

const GIT_PUSH_CMD_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*push\b/iu;

const GIT_PUSH_REJECTION_RE =
  /(?:!\s*\[rejected\][^\n]*(?:non-fast-forward|fetch\s+first|stale\s+info|rejected)|error:\s*failed\s+to\s+push\s+some\s+refs\b|updates\s+were\s+rejected\s+because\s+the\s+(?:tip\s+of\s+your\s+current\s+branch\s+is\s+behind|remote\s+contains\s+work))/iu;

const GIT_PUSH_RECOVERED_RE =
  /(?:(?:re-?pushed|push(?:ed)?\s+successfully|everything\s+up-to-date|fast-forward\s+push\s+succeeded|推送成功|已成功推送|重新推送成功))/iu;

const REMOTE_MISMATCH_FAILED_RE =
  /(?:remote\s+(?:sha|tip|head|ref|state|commit)\s+(?:mismatch|does\s+not\s+match|diverged)|expected\s+remote\s+\S+[^.\n]{0,60}got\s+\S+|远端(?:结果|SHA|提交|分支|状态)与期望不符)/iu;

const REMOTE_STATE_UNKNOWN_RE =
  /(?:remote\s+(?:state|result|push|outcome)\s+(?:is\s+)?(?:unknown|unconfirmed|indeterminate)|unable\s+to\s+verify\s+remote\s+(?:state|sha|tip|result)|远端(?:状态|结果|提交)(?:未知|未确认|无法确认))/iu;

const DOC_OR_PROSE_ONLY_OBJECTIVE_RE =
  /(?:(?:write|update|edit|document|draft|explain|summarize)\s+(?:docs?|documentation|readme|guide|changelog|troubleshooting|runbook|notes?)|更新文档|编写文档|补充文档|说明文档|记录错误码)/iu;

const EXPECTED_FAILURE_OBJECTIVE_RE =
  /(?:expected\s+fail(?:ure)?|failing\s+(?:test|repro|reproducer|baseline)|confirm\s+(?:the\s+)?test\s+fails|tdd\s+red|预期失败|复现失败用例|红灯复现)/iu;

function splitTopLevelShellClauses(
  command: string,
  delimiter: ';' | '&&' | '||' | '|',
): string[] {
  const parts: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        buf += ch + command[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      buf += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      buf += ch + command[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (delimiter === ';' && (ch === ';' || ch === '\n' || ch === '\r')) {
      parts.push(buf);
      buf = '';
      continue;
    }
    if (delimiter === '&&' && ch === '&' && command[i + 1] === '&') {
      parts.push(buf);
      buf = '';
      i += 1;
      continue;
    }
    if (delimiter === '||' && ch === '|' && command[i + 1] === '|') {
      parts.push(buf);
      buf = '';
      i += 1;
      continue;
    }
    if (delimiter === '|' && ch === '|') {
      if (command[i + 1] === '|') {
        buf += '||';
        i += 1;
        continue;
      }
      parts.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  parts.push(buf);
  return parts;
}

function tokenizeShellSegment(segment: string): string[] {
  return tokenizeQuotedArgs(segment, {
    whitespace: 'horizontal',
    keepEmptyQuotes: true,
    doubleQuoteEscape: 'any',
    singleQuoteEscape: 'none',
    unquotedEscape: true,
    failOnUnclosedQuote: false,
  });
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const RUNNER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set(['-C', '--dir', '--filter', '-F', '--config', '--reporter', '--loglevel', '--prefix']),
  npm: new Set(['-C', '--prefix', '--workspace', '-w', '--loglevel']),
  yarn: new Set(['--cwd', '--workspace']),
  bun: new Set(['--cwd', '--config', '-c']),
  npx: new Set(['-p', '--package']),
  pnpx: new Set(['-p', '--package']),
  bunx: new Set(['-p', '--package']),
  go: new Set(['-C']),
  cargo: new Set(['--manifest-path', '-p', '--package', '--target-dir', '--color']),
};

const NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--conditions',
  '-C',
]);

function executableBaseName(token: string): string {
  const norm = token.replace(/\\/gu, '/');
  const slashIdx = norm.lastIndexOf('/');
  return (slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm).toLowerCase();
}

function classifyDirectCheckBinary(bin: string): string | undefined {
  if (
    bin === 'vitest' ||
    bin === 'jest' ||
    bin === 'pytest' ||
    bin === 'py.test' ||
    bin === 'mocha' ||
    bin === 'ava' ||
    bin === 'tap'
  ) {
    return 'test';
  }
  if (bin === 'tsc') return 'typecheck';
  if (bin === 'eslint' || bin === 'biome' || bin === 'ruff' || bin === 'golangci-lint') {
    return 'lint';
  }
  return undefined;
}

function classifyScriptName(script: string): string | undefined {
  const s = script.toLowerCase();
  if (s === 'test' || s.startsWith('test:')) return 'test';
  if (s === 'typecheck' || s === 'type-check' || s.startsWith('typecheck:')) return 'typecheck';
  if (s === 'build' || s.startsWith('build:')) return 'build';
  if (s === 'lint' || s.startsWith('lint:')) return 'lint';
  return undefined;
}

function skipLeadingFlags(
  tokens: readonly string[],
  startIndex: number,
  valueFlags: ReadonlySet<string>,
): number {
  let i = startIndex;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === '--') {
      i += 1;
      break;
    }
    if (!tok.startsWith('-') || tok === '-') break;
    if (tok.includes('=')) {
      i += 1;
      continue;
    }
    if (valueFlags.has(tok)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return i;
}

function classifyCheckTokens(tokens: readonly string[], depth: number): readonly string[] {
  if (depth > 4 || tokens.length === 0) return [];

  let i = 0;
  // Strip leading VAR=val assignments and bare `env` wrapper
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (ENV_ASSIGN_RE.test(tok)) {
      i += 1;
      continue;
    }
    if (executableBaseName(tok) === 'env') {
      i += 1;
      while (i < tokens.length) {
        const envTok = tokens[i]!;
        if (ENV_ASSIGN_RE.test(envTok)) {
          i += 1;
          continue;
        }
        if (envTok === '-u' || envTok === '--unset') {
          i += 2;
          continue;
        }
        if (envTok.startsWith('--unset=')) {
          i += 1;
          continue;
        }
        if (envTok.startsWith('-')) return [];
        break;
      }
      continue;
    }
    break;
  }

  if (i >= tokens.length) return [];
  const bin = executableBaseName(tokens[i]!);

  // Unwrap `sh -c <cmd>` / `bash -lc <cmd>` / `zsh -c <cmd>` (preserving `-o pipefail`)
  if (bin === 'sh' || bin === 'bash' || bin === 'zsh') {
    let j = i + 1;
    let shellPipefail = false;
    while (j < tokens.length && tokens[j]!.startsWith('-')) {
      const flag = tokens[j]!;
      if (/^-[a-z]*o$/u.test(flag)) {
        if (tokens[j + 1]?.toLowerCase() === 'pipefail') {
          shellPipefail = true;
        }
        j += 2;
        continue;
      }
      if (/^-[a-z]*c[a-z]*$/u.test(flag)) {
        const inner = tokens[j + 1];
        return inner ? classifyCheckFamilies(inner, depth + 1, shellPipefail) : [];
      }
      j += 1;
    }
    return [];
  }

  const direct = classifyDirectCheckBinary(bin);
  if (direct) return [direct];

  if (bin === 'node') {
    let j = i + 1;
    while (j < tokens.length) {
      const tok = tokens[j]!;
      if (tok === '--test') return ['test'];
      if (tok === '-e' || tok === '--eval' || tok === '-p' || tok === '--print' || tok === '--') {
        return [];
      }
      if (!tok.startsWith('-')) return [];
      if (!tok.includes('=') && NODE_VALUE_FLAGS.has(tok)) {
        j += 2;
        continue;
      }
      j += 1;
    }
    return [];
  }

  if (bin === 'python' || bin === 'python3') {
    if (tokens[i + 1] === '-m' && tokens[i + 2]) {
      const mod = tokens[i + 2]!.toLowerCase();
      if (mod === 'pytest' || mod === 'py.test') return ['test'];
      if (mod === 'ruff') return ['lint'];
    }
    return [];
  }

  if (bin === 'go') {
    const nextIdx = skipLeadingFlags(tokens, i + 1, RUNNER_VALUE_FLAGS['go']!);
    const sub = tokens[nextIdx]?.toLowerCase();
    if (sub === 'test') return ['test'];
    if (sub === 'build') return ['build'];
    if (sub === 'vet') return ['lint'];
    return [];
  }

  if (bin === 'cargo') {
    const nextIdx = skipLeadingFlags(tokens, i + 1, RUNNER_VALUE_FLAGS['cargo']!);
    const sub = tokens[nextIdx]?.toLowerCase();
    if (sub === 'test') return ['test'];
    if (sub === 'build') return ['build'];
    return [];
  }

  if (bin === 'npx' || bin === 'pnpx' || bin === 'bunx') {
    let j = i + 1;
    const valueFlags = RUNNER_VALUE_FLAGS[bin]!;
    while (j < tokens.length) {
      const tok = tokens[j]!;
      if (tok === '--') {
        j += 1;
        break;
      }
      if (tok === '-c' || tok === '--call') return [];
      if (!tok.startsWith('-')) break;
      if (!tok.includes('=') && valueFlags.has(tok)) {
        j += 2;
        continue;
      }
      j += 1;
    }
    return classifyCheckTokens(tokens.slice(j), depth + 1);
  }

  if (bin === 'pnpm' || bin === 'npm' || bin === 'yarn' || bin === 'bun') {
    const subIdx = skipLeadingFlags(tokens, i + 1, RUNNER_VALUE_FLAGS[bin]!);
    const subRaw = tokens[subIdx];
    if (!subRaw) return [];
    const sub = subRaw.toLowerCase();

    if (sub === 'exec' || sub === 'dlx' || (bin === 'bun' && sub === 'x')) {
      const restIdx = skipLeadingFlags(tokens, subIdx + 1, new Set());
      return classifyCheckTokens(tokens.slice(restIdx), depth + 1);
    }
    if (sub === 'run' || sub === 'run-script') {
      const scriptIdx = skipLeadingFlags(tokens, subIdx + 1, new Set());
      const script = tokens[scriptIdx];
      const family = script ? classifyScriptName(script) : undefined;
      return family ? [family] : [];
    }
    if (sub === 't') return ['test'];

    const scriptFamily = classifyScriptName(sub);
    if (scriptFamily) return [scriptFamily];
    if (bin === 'pnpm' || bin === 'yarn') {
      const directRunner = classifyDirectCheckBinary(executableBaseName(subRaw));
      return directRunner ? [directRunner] : [];
    }
    return [];
  }

  return [];
}

function detectPipefailToggle(segment: string): 'on' | 'off' | undefined {
  const tokens = tokenizeShellSegment(segment.trim());
  if (tokens.length < 3 || executableBaseName(tokens[0]!) !== 'set') {
    return undefined;
  }
  let state: 'on' | 'off' | undefined;
  for (let i = 1; i < tokens.length - 1; i += 1) {
    const tok = tokens[i]!;
    const next = tokens[i + 1]?.toLowerCase();
    if (next !== 'pipefail') continue;
    if (/^-[a-z]*o$/u.test(tok)) {
      state = 'on';
      i += 1;
    } else if (/^\+[a-z]*o$/u.test(tok)) {
      state = 'off';
      i += 1;
    }
  }
  return state;
}

/**
 * Classifies all verification check families whose pass is proven by an exit-0 shell command.
 * - For `;` / newline chains, only the final non-empty clause's exit status determines exit 0.
 * - For `&&` chains, every segment must exit 0 for the whole clause to exit 0.
 * - Any segment containing top-level `||` (e.g. `tsc --noEmit || true`) is excluded because
 *   a fallback can mask a failing check.
 * - For `|` pipes, unless `set -o pipefail` (or `bash -o pipefail -c`) is active, only the
 *   final pipe stage determines exit status — earlier stages like `vitest | grep FAIL` or
 *   `vitest | tail -n 20` can mask a non-zero test exit code and are excluded.
 * - Each stage is matched by executable/runner token(s), never by arguments of
 *   non-check commands such as `echo`, `rg`, `grep`, `cat`, or `git`.
 */
export function classifyCheckFamilies(
  command: string | undefined,
  depth = 0,
  pipefailInherited = false,
): readonly string[] {
  if (!command || depth > 4) return [];
  const trimmed = command.trim();
  if (!trimmed) return [];
  const seqClauses = splitTopLevelShellClauses(trimmed, ';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (seqClauses.length === 0) return [];

  let pipefailActive = pipefailInherited;
  for (let idx = 0; idx < seqClauses.length - 1; idx += 1) {
    for (const seg of splitTopLevelShellClauses(seqClauses[idx]!, '&&')) {
      const toggled = detectPipefailToggle(seg);
      if (toggled === 'on') pipefailActive = true;
      else if (toggled === 'off') pipefailActive = false;
    }
  }

  const finalClause = seqClauses[seqClauses.length - 1]!;
  const families = new Set<string>();
  const andSegments = splitTopLevelShellClauses(finalClause, '&&');
  for (const rawSeg of andSegments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const toggled = detectPipefailToggle(seg);
    if (toggled === 'on') {
      pipefailActive = true;
      continue;
    }
    if (toggled === 'off') {
      pipefailActive = false;
      continue;
    }
    // Top-level `||` can swallow a non-zero exit code (e.g. `tsc --noEmit || true`)
    if (splitTopLevelShellClauses(seg, '||').length > 1) continue;
    const stages = splitTopLevelShellClauses(seg, '|')
      .map((s) => s.trim())
      .filter(Boolean);
    if (stages.length === 0) continue;
    // Without `pipefail`, only the final stage determines exit status of a pipeline.
    const effectiveStages =
      stages.length > 1 && !pipefailActive ? [stages[stages.length - 1]!] : stages;
    for (const stage of effectiveStages) {
      const tokens = tokenizeShellSegment(stage);
      for (const fam of classifyCheckTokens(tokens, depth)) {
        families.add(fam);
      }
    }
  }
  return [...families];
}

/**
 * Diagnostic-only classifier: finds check families invoked anywhere in a shell command
 * (including masked `;`, `||`, or non-pipefail `|` segments) so `missing_verification_evidence`
 * can explain whether a check was masked, stale, failed, or never run.
 */
function classifyCheckFamiliesDiagnostic(
  command: string | undefined,
  depth = 0,
): readonly string[] {
  if (!command || depth > 4) return [];
  const trimmed = command.trim();
  if (!trimmed) return [];
  const families = new Set<string>();
  for (const seq of splitTopLevelShellClauses(trimmed, ';')) {
    for (const andSeg of splitTopLevelShellClauses(seq, '&&')) {
      for (const orSeg of splitTopLevelShellClauses(andSeg, '||')) {
        for (const stage of splitTopLevelShellClauses(orSeg, '|')) {
          const tokens = tokenizeShellSegment(stage.trim());
          if (tokens.length === 0) continue;
          const bin = executableBaseName(tokens[0]!);
          if (bin === 'sh' || bin === 'bash' || bin === 'zsh') {
            let j = 1;
            while (j < tokens.length && tokens[j]!.startsWith('-')) {
              const flag = tokens[j]!;
              if (/^-[a-z]*o$/u.test(flag)) {
                j += 2;
                continue;
              }
              if (/^-[a-z]*c[a-z]*$/u.test(flag)) {
                const inner = tokens[j + 1];
                if (inner) {
                  for (const f of classifyCheckFamiliesDiagnostic(inner, depth + 1)) {
                    families.add(f);
                  }
                }
                break;
              }
              j += 1;
            }
            continue;
          }
          for (const fam of classifyCheckTokens(tokens, depth)) {
            families.add(fam);
          }
        }
      }
    }
  }
  return [...families];
}

function isToolWriteOrSideEffect(
  exec: WorkerToolExecutionRecord,
  options?: { readonly ignoreTmpLogRedir?: boolean },
): {
  readonly isWrite: boolean;
  readonly isExternalSideEffect: boolean;
  readonly reason?: string;
} {
  const name = exec.toolName.trim().toLowerCase();
  if (WRITE_TOOL_NAMES.has(name)) {
    return { isWrite: true, isExternalSideEffect: false };
  }
  const cmd = exec.command?.trim() || exec.title?.trim() || '';
  if (cmd) {
    const ext = detectExternalSideEffect({ command: cmd });
    if (ext.hasSideEffect) {
      return {
        isWrite: true,
        isExternalSideEffect: true,
        ...(ext.reason ? { reason: ext.reason } : {}),
      };
    }
    const sanitizedForMutation = options?.ignoreTmpLogRedir
      ? stripTempLogRedirections(stripHarmlessRedirections(cmd))
      : stripHarmlessRedirections(cmd);
    if (MUTATING_SHELL_CMD_RE.test(sanitizedForMutation)) {
      return { isWrite: true, isExternalSideEffect: GIT_PUSH_CMD_RE.test(cmd) };
    }
  }
  if (exec.output) {
    const extOut = detectExternalSideEffect({ rawOutput: exec.output });
    if (extOut.hasSideEffect) {
      return {
        isWrite: true,
        isExternalSideEffect: true,
        ...(extOut.reason ? { reason: extOut.reason } : {}),
      };
    }
  }
  return { isWrite: false, isExternalSideEffect: false };
}

function hasExplicitPushOrRemoteContext(
  replyText: string,
  taskObjective?: string,
  taskTitle?: string,
): boolean {
  const scopeText = `${taskTitle ?? ''}\n${taskObjective ?? ''}`;
  if (/\b(?:git\s+push|push\b|remote\b|deploy\b|publish\b|release\b)|推送|远端|发布|部署/iu.test(scopeText)) {
    return true;
  }
  return /\bgit\s+push\b|^To\s+\S+\.git\b/imu.test(replyText);
}

/**
 * Determines whether a denied permission corresponds to a mutating, destructive,
 * remote/external, or privileged action (as opposed to a benign read-only shell restriction).
 */
export function isMutatingDeniedPermission(denial: WorkerDeniedPermissionInput): boolean {
  const toolLower = (denial.toolName ?? '').trim().toLowerCase();
  if (WRITE_TOOL_NAMES.has(toolLower)) return true;
  const summary = `${denial.commandSummary ?? ''} ${denial.title ?? ''} ${denial.reason ?? ''}`;
  return (
    MUTATING_SHELL_CMD_RE.test(stripHarmlessRedirections(summary)) ||
    detectExternalSideEffect({ command: summary }).hasSideEffect ||
    /write|mutat|push|deploy|danger|privilege/iu.test(summary)
  );
}

/**
 * Unified, single-entry Worker outcome evaluator run before writing a task's terminal state.
 *
 * Priority order:
 * 1. Pending human approval -> preserve `waiting_approval`
 * 2. Run/provider structured errors (`stopReason === 'error'` or standalone error envelope) -> `failed`
 * 3. Reviewer verdict & blocking findings (`roleId === 'reviewer'` -> `done` with `reviewVerdict` & `blockingFindings` preserved)
 * 4. Structured permission denials, tool results (with red-then-green superseding), and explicit push/remote failures -> `failed` or `blocked` (never auto-replay external side effects)
 * 5. Active uncompleted commands or premature intermediate-progress replies -> `blocked` (or eligible for 1 read-only continuation)
 * 6. Otherwise -> `done`
 */
export function evaluateWorkerOutcome(input: EvaluateWorkerOutcomeInput): WorkerOutcomeDecision {
  const taskKey = input.taskKey;
  const replyText = (input.replyText ?? '').trim();
  const toolExecutions = input.toolExecutions ?? [];
  const deniedPermissions = input.deniedPermissions ?? [];
  const isReadOnlyTask = Boolean(input.roleId && isReadOnlyRole(input.roleId));
  const isReviewer = input.roleId === 'reviewer';

  // Inspect tool executions for active commands, writes, external side effects, push rejections, and red-then-green checks.
  let hasActiveCommands = false;
  let hasAnyWriteTool = false;
  let hasExternalSideEffect = false;
  let sideEffectReason: string | undefined;

  let unresolvedPushRejection: string | undefined;

  for (const exec of toolExecutions) {
    if (exec.started && !exec.completed) {
      hasActiveCommands = true;
    }
    const writeInfo = isToolWriteOrSideEffect(exec);
    if (writeInfo.isWrite) hasAnyWriteTool = true;
    if (writeInfo.isExternalSideEffect) {
      hasExternalSideEffect = true;
      sideEffectReason = sideEffectReason ?? writeInfo.reason;
    }

    const cmdText = exec.command?.trim() || exec.title?.trim() || '';
    const outText = exec.output ?? '';
    const execFailed =
      exec.completed &&
      (exec.isError === true ||
        (exec.exitCode !== undefined && exec.exitCode !== null && exec.exitCode !== 0));

    // Track git push failure vs later successful push (red-then-green)
    if (GIT_PUSH_CMD_RE.test(cmdText) || GIT_PUSH_REJECTION_RE.test(outText)) {
      const explicitRejection = GIT_PUSH_REJECTION_RE.test(outText);
      const isCompoundCmd = /(?:&&|\|\||;|\n)/u.test(cmdText);
      const pushSucceededBeforeLaterFailure =
        !explicitRejection &&
        isCompoundCmd &&
        (/\bEverything up-to-date\b/iu.test(outText) ||
          /^\s*(?:[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}|\*\s+\[new branch\])\s+\S+\s*->\s*\S+/imu.test(
            outText,
          )) &&
        !/\b(?:fatal:\s*(?:could not read|repository\b[^\n]*not found|the remote end hung up|unable to access|authentication failed)|error:\s*failed to push|permission denied \(publickey\))/iu.test(
          outText,
        );
      if (pushSucceededBeforeLaterFailure) {
        unresolvedPushRejection = undefined;
      } else if (execFailed || explicitRejection) {
        hasExternalSideEffect = true;
        sideEffectReason = sideEffectReason ?? 'Git push rejected (external remote mutation)';
        unresolvedPushRejection =
          outText.trim().slice(0, 240) ||
          `Git push command failed (${cmdText || exec.toolName}).`;
      } else if (exec.completed && !execFailed && GIT_PUSH_CMD_RE.test(cmdText)) {
        unresolvedPushRejection = undefined;
      }
    }
  }

  // Objective-level external side effect detection (for non-read-only tasks)
  const objectiveSideEffect = detectExternalSideEffect({
    ...(input.taskObjective ? { taskObjective: input.taskObjective } : {}),
    isReadOnly: isReadOnlyTask,
  });
  if (objectiveSideEffect.hasSideEffect) {
    hasExternalSideEffect = true;
    sideEffectReason = sideEffectReason ?? objectiveSideEffect.reason;
  }

  // 1) Active pending human approval MUST preserve `waiting_approval`
  if (input.hasPendingApproval) {
    return {
      outcome: 'waiting_approval',
      errorCategory: 'pending_approval',
      reason: `[pending_approval] Task '${taskKey}' still has a pending approval request; preserving waiting_approval.`,
      hasExternalSideEffect,
      ...(sideEffectReason ? { sideEffectReason } : {}),
    };
  }

  // 2) Explicit backend error stopReason or standalone provider error envelope (e.g. bare 404 JSON)
  if (input.stopReason?.trim().toLowerCase() === 'error') {
    const snippet = replyText.slice(0, 240) || 'Worker run ended with stopReason=error';
    return {
      outcome: 'failed',
      errorCategory: 'provider_error_envelope',
      reason: `[provider_error_envelope] Task '${taskKey}' ended with stopReason=error: ${snippet}`,
      hasExternalSideEffect,
      ...(sideEffectReason ? { sideEffectReason } : {}),
    };
  }

  const envelope = detectStandaloneErrorEnvelope(replyText);
  if (envelope.matched) {
    const codeLabel = [envelope.code, envelope.status].filter(Boolean).join(' ') || 'ERROR';
    const msg = envelope.message || replyText.slice(0, 200);
    return {
      outcome: 'failed',
      errorCategory: 'provider_error_envelope',
      reason: `[provider_error_envelope] Task '${taskKey}' returned standalone provider error (${codeLabel}): ${msg}`,
      hasExternalSideEffect,
      ...(sideEffectReason ? { sideEffectReason } : {}),
    };
  }

  // 3) Reviewer tasks: extract PASS/FAIL verdict & blocking findings.
  //    A reviewer reporting FAIL with findings completes the review task (`done`) while
  //    preserving blocking findings for Q2 acceptance gates & remediation proposals.
  if (isReviewer) {
    const review = extractReviewVerdictAndFindings(replyText);
    const premature = detectPrematureProgressReply(replyText, { roleId: input.roleId });
    if (premature.isPremature && !review.reviewVerdict && review.blockingFindings.length === 0) {
      if (hasActiveCommands) {
        return {
          outcome: 'blocked',
          errorCategory: 'active_command_pending',
          reason: `[active_command_pending] Reviewer task '${taskKey}' returned intermediate progress while tool execution is still active.`,
          missingItems: ['terminal_review_verdict'],
          hasExternalSideEffect: false,
        };
      }
      return {
        outcome: 'blocked',
        errorCategory: 'premature_progress',
        reason: `[premature_progress] Reviewer task '${taskKey}' stopped with only intermediate progress (${premature.matchedCue ?? 'progress_only'}) and no final verdict/findings. Inspect task_get_output before continuing.`,
        missingItems: ['terminal_review_verdict'],
        hasExternalSideEffect: false,
        eligibleForReadOnlyContinuation:
          !hasAnyWriteTool &&
          deniedPermissions.length === 0 &&
          !input.prematureProgressContinuationAttempted,
      };
    }

    return {
      outcome: 'done',
      hasExternalSideEffect: false,
      ...(review.reviewVerdict ? { reviewVerdict: review.reviewVerdict } : {}),
      ...(review.verdictConflict ? { verdictConflict: true } : {}),
      ...(review.blockingFindings.length > 0 ? { blockingFindings: review.blockingFindings } : {}),
      ...(review.structuredFindings.length > 0
        ? { structuredFindings: review.structuredFindings }
        : {}),
    };
  }

  // 4) Explicit permission denial (especially write / remote / command denial)
  if (deniedPermissions.length > 0) {
    const hasMutatingDenial = deniedPermissions.some((d) => isMutatingDeniedPermission(d));
    const hasExplicitUserOrTimeoutDenial = deniedPermissions.some((d) => {
      const r = (d.reason ?? '').trim().toLowerCase();
      return (
        r.startsWith('user_denied') ||
        r === 'approval_wait_timeout' ||
        r === 'non_interactive_ask_denied' ||
        /denied\s+by\s+user|user\s+denied/iu.test(r)
      );
    });
    const hasSubstantiveReadOnlyConclusion =
      isReadOnlyTask &&
      SUBSTANTIVE_HEADING_RE.test(replyText) &&
      !hasMutatingDenial &&
      !hasExplicitUserOrTimeoutDenial;

    if (!hasSubstantiveReadOnlyConclusion) {
      const first = deniedPermissions[0]!;
      const deniedDesc = first.commandSummary || first.title || first.toolName || 'action';
      const denialSideEffect = hasExternalSideEffect || hasMutatingDenial;
      const denialSideEffectReason =
        sideEffectReason ??
        (hasMutatingDenial
          ? `Denied write/external action (${deniedDesc}); automatic replay forbidden.`
          : undefined);
      return {
        outcome: 'failed',
        errorCategory: 'permission_denied',
        reason: `[permission_denied] Task '${taskKey}' had action denied (${deniedDesc}${first.reason ? `: ${first.reason}` : ''}); refusing to mark done or auto-replay.`,
        hasExternalSideEffect: denialSideEffect,
        ...(denialSideEffectReason ? { sideEffectReason: denialSideEffectReason } : {}),
      };
    }
  }

  // 5) Structured external side-effect failure (git push rejection).
  //    Intermediate non-zero check commands during development are NOT failed here;
  //    verification requirements are enforced against explicit acceptance criteria in step 7.5
  //    or dedicated final-snapshot check tasks.
  if (unresolvedPushRejection) {
    return {
      outcome: 'failed',
      errorCategory: 'git_push_rejected',
      reason: `[git_push_rejected] Task '${taskKey}' git push was rejected: ${unresolvedPushRejection}`,
      hasExternalSideEffect: true,
      sideEffectReason: sideEffectReason ?? 'Git push rejected; read-only remote inspection required before retry.',
    };
  }

  const isExpectedFailureTask = Boolean(
    input.taskObjective && EXPECTED_FAILURE_OBJECTIVE_RE.test(input.taskObjective),
  );

  // 6) Compatibility check for explicit git push rejection or remote mismatch/unknown in worker text
  //    (strictly guarded against documentation/prose quotes and red-then-green recoveries).
  const isDocOnlyObjective = Boolean(
    input.taskObjective && DOC_OR_PROSE_ONLY_OBJECTIVE_RE.test(input.taskObjective),
  );
  if (!isDocOnlyObjective && !isReadOnlyTask) {
    const pushOrRemoteCtx = hasExplicitPushOrRemoteContext(
      replyText,
      input.taskObjective,
      input.taskTitle,
    );
    if (
      pushOrRemoteCtx &&
      GIT_PUSH_REJECTION_RE.test(replyText) &&
      !GIT_PUSH_RECOVERED_RE.test(replyText)
    ) {
      return {
        outcome: 'failed',
        errorCategory: 'git_push_rejected',
        reason: `[git_push_rejected] Task '${taskKey}' reported non-fast-forward / rejected git push; refusing to mark done or auto-replay.`,
        hasExternalSideEffect: true,
        sideEffectReason:
          sideEffectReason ?? 'Git push non-fast-forward rejection; inspect remote state before acting.',
      };
    }
    if (
      pushOrRemoteCtx &&
      REMOTE_MISMATCH_FAILED_RE.test(replyText) &&
      !GIT_PUSH_RECOVERED_RE.test(replyText)
    ) {
      return {
        outcome: 'failed',
        errorCategory: 'remote_mismatch',
        reason: `[remote_mismatch] Task '${taskKey}' reported remote state/SHA mismatch; refusing to mark done or auto-replay.`,
        hasExternalSideEffect: true,
        sideEffectReason: sideEffectReason ?? 'Remote state mismatch; inspect remote state read-only first.',
      };
    }
    if (
      pushOrRemoteCtx &&
      REMOTE_STATE_UNKNOWN_RE.test(replyText) &&
      !GIT_PUSH_RECOVERED_RE.test(replyText)
    ) {
      return {
        outcome: 'blocked',
        errorCategory: 'remote_mismatch',
        reason: `[remote_mismatch] Task '${taskKey}' left remote write outcome unknown/unconfirmed; marking blocked and forbidding automatic replay.`,
        missingItems: ['verified_remote_state'],
        hasExternalSideEffect: true,
        sideEffectReason: sideEffectReason ?? 'Unknown remote write outcome; inspect remote state read-only first.',
      };
    }
  }

  // 7) Active commands or premature intermediate-progress reply without terminal verification result
  const premature = detectPrematureProgressReply(replyText, {
    ...(input.roleId ? { roleId: input.roleId } : {}),
  });
  if (hasActiveCommands && (premature.isPremature || !SUBSTANTIVE_HEADING_RE.test(replyText))) {
    return {
      outcome: 'blocked',
      errorCategory: 'active_command_pending',
      reason: `[active_command_pending] Task '${taskKey}' returned while command/tool execution is still active without a terminal result.`,
      missingItems: ['active_command_completion', 'terminal_verification_result'],
      hasExternalSideEffect,
      ...(sideEffectReason ? { sideEffectReason } : {}),
    };
  }

  if (premature.isPremature) {
    const canContinueReadOnly =
      !hasAnyWriteTool &&
      !hasExternalSideEffect &&
      !hasActiveCommands &&
      deniedPermissions.length === 0 &&
      !input.prematureProgressContinuationAttempted;
    return {
      outcome: 'blocked',
      errorCategory: 'premature_progress',
      reason: `[premature_progress] Task '${taskKey}' stopped with only intermediate progress (${premature.matchedCue ?? 'progress_only'}) and no terminal verification result. Inspect task_get_output and verify artifacts instead of creating a synonymous replacement task.`,
      missingItems: ['terminal_verification_result'],
      hasExternalSideEffect,
      ...(sideEffectReason ? { sideEffectReason } : {}),
      eligibleForReadOnlyContinuation: canContinueReadOnly,
    };
  }

  // 7.5) P2 A4: Enforce explicit acceptanceSpec / taskAcceptance check evidence on managed write tasks.
  // Never accept text-only "已通过" claims with zero valid execution records.
  if (!isReadOnlyTask && !isDocOnlyObjective && !isExpectedFailureTask) {
    const reqs = resolveTaskAcceptanceRequirements({
      task: {
        title: input.taskTitle ?? '',
        objective: input.taskObjective ?? '',
        acceptance: input.taskAcceptance ?? '',
        ...(input.acceptanceSpec ? { acceptanceSpec: input.acceptanceSpec } : {}),
        ...(input.roleId ? { roleId: input.roleId } : {}),
        ...(input.stepId ? { stepId: input.stepId } : {}),
      },
      replyText,
    });

    if (reqs.missingCheckSpecReason) {
      return {
        outcome: 'blocked',
        errorCategory: 'missing_check_spec',
        reason: `[missing_check_spec] Task '${taskKey}': ${reqs.missingCheckSpecReason}`,
        missingItems:
          reqs.unprovableTextRequirements.length > 0
            ? reqs.unprovableTextRequirements
            : ['acceptance_check_spec'],
        hasExternalSideEffect,
        ...(sideEffectReason ? { sideEffectReason } : {}),
      };
    }

    if (reqs.structuredChecks.length > 0) {
      const checkResults = input.verifiedStandardCheckResults ?? [];
      const byCheckId = new Map(checkResults.map((r) => [r.checkId, r]));
      const failedChecks: string[] = [];
      const missingOrInvalidChecks: string[] = [];

      for (const specCheck of reqs.structuredChecks) {
        const res = byCheckId.get(specCheck.id);
        if (!res) {
          missingOrInvalidChecks.push(specCheck.id);
          continue;
        }
        if (res.status === 'failed' || (res.executed && (res.exitCode !== 0 || res.timedOut))) {
          failedChecks.push(
            `${specCheck.id}(exit=${res.exitCode ?? 'null'}${res.timedOut ? ',timeout' : ''}${res.reason ? `:${res.reason}` : ''})`,
          );
          continue;
        }
        const isStrictlyValid =
          res.executed === true &&
          res.status === 'passed' &&
          res.exitCode === 0 &&
          !res.timedOut &&
          res.snapshotMatch === true &&
          res.taskIdMatch !== false;
        if (!isStrictlyValid) {
          missingOrInvalidChecks.push(
            `${specCheck.id}(${res.status}${!res.snapshotMatch ? ',snapshot_mismatch' : ''}${res.taskIdMatch === false ? ',task_mismatch' : ''}${!res.executed ? ',not_executed' : ''})`,
          );
        }
      }

      if (failedChecks.length > 0) {
        return {
          outcome: 'failed',
          errorCategory: 'acceptance_check_failed',
          reason: `[acceptance_check_failed] Task '${taskKey}' failed required acceptance check(s): ${failedChecks.join('; ')}.`,
          missingItems: failedChecks,
          hasExternalSideEffect,
          ...(sideEffectReason ? { sideEffectReason } : {}),
        };
      }

      if (missingOrInvalidChecks.length > 0) {
        return {
          outcome: 'blocked',
          errorCategory: 'missing_verification_evidence',
          reason: `[missing_verification_evidence] Task '${taskKey}' lacks valid same-snapshot execution evidence for required acceptance check(s): ${missingOrInvalidChecks.join('; ')}. Run check-only verification to recover.`,
          missingItems: missingOrInvalidChecks,
          hasExternalSideEffect,
          ...(sideEffectReason ? { sideEffectReason } : {}),
        };
      }
    } else if (reqs.textCheckRequirements.length > 0) {
      // Find index of last workspace-mutating tool call so checks run BEFORE a later edit do not
      // count as fresh evidence (temp log redirections like `> /tmp/*.log` do not mutate workspace).
      let lastWriteIdx = -1;
      for (let i = 0; i < toolExecutions.length; i += 1) {
        const w = isToolWriteOrSideEffect(toolExecutions[i]!, { ignoreTmpLogRedir: true });
        if (w.isWrite) lastWriteIdx = i;
      }
      const passingFamiliesAfterWrite = new Set<string>();
      for (let i = lastWriteIdx + 1; i < toolExecutions.length; i += 1) {
        const exec = toolExecutions[i]!;
        if (!exec.started || !exec.completed || exec.isError) continue;
        if (exec.exitCode !== undefined && exec.exitCode !== null && exec.exitCode !== 0) continue;
        for (const fam of classifyCheckFamilies(exec.command ?? exec.title)) {
          passingFamiliesAfterWrite.add(fam);
        }
      }
      // Also accept passing verified standard check results matching required families
      for (const sc of input.verifiedStandardCheckResults ?? []) {
        if (
          sc.executed &&
          sc.status === 'passed' &&
          sc.exitCode === 0 &&
          !sc.timedOut &&
          sc.snapshotMatch &&
          sc.taskIdMatch !== false
        ) {
          if (sc.templateId === 'tsc_noemit') passingFamiliesAfterWrite.add('typecheck');
          else if (sc.templateId === 'vitest_run' || sc.templateId === 'go_test_vet') {
            passingFamiliesAfterWrite.add('test');
          } else if (sc.templateId === 'eslint_readonly') {
            passingFamiliesAfterWrite.add('lint');
          }
        }
      }

      const missingReqs = reqs.textCheckRequirements.filter(
        (r) => !passingFamiliesAfterWrite.has(r.family),
      );
      const missingFamilies = missingReqs.map((r) => r.id);
      if (reqs.unprovableTextRequirements.length > 0) {
        missingFamilies.push(...reqs.unprovableTextRequirements);
      }
      if (missingFamilies.length > 0) {
        // Diagnose exact cause for each missing text check requirement so orchestrator/worker
        // know whether to re-run after edits, remove exit-code masking, or fix a failing check.
        const diagnoseMissingFamily = (family: string): MissingEvidenceCause => {
          let sawFailedAfterWrite = false;
          let sawMaskedAfterWrite = false;
          for (let i = lastWriteIdx + 1; i < toolExecutions.length; i += 1) {
            const exec = toolExecutions[i]!;
            if (!exec.started || !exec.completed) continue;
            const cmdText = exec.command ?? exec.title;
            const mentioned = classifyCheckFamiliesDiagnostic(cmdText);
            if (!mentioned.includes(family)) continue;
            const failed =
              exec.isError === true ||
              (exec.exitCode !== undefined && exec.exitCode !== null && exec.exitCode !== 0);
            if (failed) {
              sawFailedAfterWrite = true;
            } else {
              sawMaskedAfterWrite = true;
            }
          }
          if (sawFailedAfterWrite) return 'failed_last_run';
          if (sawMaskedAfterWrite) return 'masked_exit_code';

          let sawPassedBeforeWrite = false;
          let sawMaskedBeforeWrite = false;
          let sawFailedBeforeWrite = false;
          for (let i = 0; i <= lastWriteIdx && i < toolExecutions.length; i += 1) {
            const exec = toolExecutions[i]!;
            if (!exec.started || !exec.completed) continue;
            const cmdText = exec.command ?? exec.title;
            const mentioned = classifyCheckFamiliesDiagnostic(cmdText);
            if (!mentioned.includes(family)) continue;
            const failed =
              exec.isError === true ||
              (exec.exitCode !== undefined && exec.exitCode !== null && exec.exitCode !== 0);
            if (failed) {
              sawFailedBeforeWrite = true;
            } else if (classifyCheckFamilies(cmdText).includes(family)) {
              sawPassedBeforeWrite = true;
            } else {
              sawMaskedBeforeWrite = true;
            }
          }
          if (sawPassedBeforeWrite || (sawMaskedBeforeWrite && lastWriteIdx >= 0)) {
            return 'stale_after_write';
          }
          if (sawFailedBeforeWrite) return 'failed_last_run';
          return 'never_run';
        };

        const missingEvidenceDiagnostics: MissingEvidenceDiagnostic[] = missingReqs.map((r) => ({
          checkId: r.id,
          family: r.family,
          cause: diagnoseMissingFamily(r.family),
        }));

        const detailedItems = [
          ...missingEvidenceDiagnostics.map((d) => `${d.checkId}[${d.cause}]`),
          ...reqs.unprovableTextRequirements,
        ];
        const hasMaskingCause = missingEvidenceDiagnostics.some(
          (d) => d.cause === 'masked_exit_code',
        );
        const hasStaleCause = missingEvidenceDiagnostics.some(
          (d) => d.cause === 'stale_after_write',
        );
        const guidanceParts: string[] = [];
        if (hasStaleCause) {
          guidanceParts.push('re-run verification after the final file edit');
        }
        if (hasMaskingCause) {
          guidanceParts.push(
            "run check commands directly or chained with '&&' (avoid trailing ';', '||', or '|' without 'set -o pipefail')",
          );
        }
        const guidanceSuffix =
          guidanceParts.length > 0 ? ` Remediation: ${guidanceParts.join('; ')}.` : '';

        const hasRecoverableEvidenceGap =
          missingEvidenceDiagnostics.length > 0 &&
          reqs.unprovableTextRequirements.length === 0 &&
          missingEvidenceDiagnostics.every((d) => d.cause !== 'failed_last_run') &&
          (hasAnyWriteTool ||
            missingEvidenceDiagnostics.some(
              (d) => d.cause === 'stale_after_write' || d.cause === 'masked_exit_code',
            ));
        const eligibleForVerificationContinuation =
          hasRecoverableEvidenceGap &&
          !hasExternalSideEffect &&
          !hasActiveCommands &&
          deniedPermissions.length === 0 &&
          !input.verificationContinuationAttempted;

        return {
          outcome: 'blocked',
          errorCategory: 'missing_verification_evidence',
          reason: `[missing_verification_evidence] Task '${taskKey}' declares required verification in acceptance without valid passing execution evidence (${detailedItems.join(', ')}).${guidanceSuffix} Text-only pass claims are rejected.`,
          missingItems: missingFamilies,
          ...(missingEvidenceDiagnostics.length > 0 ? { missingEvidenceDiagnostics } : {}),
          hasExternalSideEffect,
          ...(sideEffectReason ? { sideEffectReason } : {}),
          ...(eligibleForVerificationContinuation
            ? { eligibleForVerificationContinuation: true }
            : {}),
        };
      }
    }
  }

  // 8) Default: substantive deliverable accepted as `done`
  return {
    outcome: 'done',
    hasExternalSideEffect,
    ...(sideEffectReason ? { sideEffectReason } : {}),
  };
}

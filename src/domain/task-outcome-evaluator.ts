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

export interface RemotePushVerificationInput {
  readonly status: 'synced' | 'not_synced' | 'unknown';
  readonly detail?: string;
}

export interface AmbiguousPushOutcome {
  readonly reason: string;
  readonly truncatedOutput: boolean;
  readonly compoundCommand: boolean;
  readonly command?: string;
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
  readonly declaredArtifacts?: readonly string[];
  readonly preflight?: DeliveryPreflightCheckResult;
  readonly remotePushVerification?: RemotePushVerificationInput;
}

export interface WorkerOutcomeDecision {
  readonly outcome: WorkerOutcomeStatus;
  readonly errorCategory?: WorkerOutcomeErrorCategory;
  readonly reason?: string;
  readonly missingItems?: readonly string[];
  readonly hasExternalSideEffect: boolean;
  readonly sideEffectReason?: string;
  readonly ambiguousPushOutcome?: AmbiguousPushOutcome;
  readonly reviewVerdict?: ReviewVerdict;
  readonly blockingFindings?: readonly string[];
  readonly structuredFindings?: readonly ParsedReviewFinding[];
  readonly verifiesFindingIds?: readonly string[];
  readonly advisoryWarnings?: readonly string[];
  readonly eligibleForReadOnlyContinuation?: boolean;
}

/**
 * Shared reviewer task detector used across outcome evaluation, verification gates,
 * and task orchestration services.
 */
export function isReviewerRoleOrStep(task: {
  readonly roleId?: string | undefined;
  readonly stepId?: string | undefined;
}): boolean {
  if (task.roleId === 'reviewer') return true;
  if (task.roleId === 'fixer' || task.roleId === 'designer' || task.roleId === 'helper') {
    return false;
  }
  return task.stepId?.trim().toLowerCase() === 'review';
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
      readonly verifiesFindingIds?: readonly string[];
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
      const verifiesFindingIds = Array.isArray(rec['verifiesFindingIds'])
        ? Array.from(
            new Set(
              rec['verifiesFindingIds']
                .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
                .map((id) => id.trim()),
            ),
          ).slice(0, 64)
        : [];
      if (reviewVerdict || structuredFindings.length > 0 || verifiesFindingIds.length > 0) {
        return {
          ...(reviewVerdict ? { reviewVerdict } : {}),
          blockingFindings,
          structuredFindings,
          ...(verifiesFindingIds.length > 0 ? { verifiesFindingIds } : {}),
        };
      }
    } catch {
      // Ignore malformed JSON blocks and continue
    }
  }
  return undefined;
}

/**
 * Extracts structured review verdict (`PASS` / `FAIL` / `WARN`), findings, and optional
 * `verifiesFindingIds` exclusively from an explicit machine-readable ```` ```orc-review-result ````
 * JSON fence or `<!-- orc-review-result: {...} -->` HTML comment.
 *
 * Legacy Markdown prose regex scraping and verdict-conflict fabrication have been removed.
 */
export function extractReviewVerdictAndFindings(replyText: string): {
  readonly reviewVerdict?: ReviewVerdict;
  readonly blockingFindings: readonly string[];
  readonly structuredFindings: readonly ParsedReviewFinding[];
  readonly verifiesFindingIds?: readonly string[];
} {
  const normalized = (replyText ?? '').replace(/\r\n/gu, '\n').trim();
  if (!normalized) return { blockingFindings: [], structuredFindings: [] };
  return extractStructuredReviewResultBlock(normalized) ?? {
    blockingFindings: [],
    structuredFindings: [],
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

const HARMLESS_FD_OR_DEVNULL_REDIR_RE =
  /(^|[\s;|&])(?:[0-9]?>&[0-9-]+|&>[0-9-]+|(?:[0-9]?>|>>|&>)\s*\/dev\/null)(?=$|[\s;|&>])/gu;

const MUTATING_DENIAL_CMD_RE =
  /(?:\b(?:git\s+(?:push|commit|merge|rebase|reset|checkout|cherry-pick|tag|clean)|rm\s+|mv\s+|cp\s+|touch\s+|mkdir\s+|rmdir\s+|ln\s+|chmod\s+|chown\s+|sudo\s+|sed\s+(?:[^\n]*\s)?(?:-[^\s]*i|--in-place\b)|tee\b|sqlite3\b|docker\s+(?:push|compose\s+up|rm)|kubectl\s+(?:apply|delete|rollout)|pnpm\s+publish|npm\s+publish|curl\s+[^|\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--data|-d\s))|(?:^|[^-=<>])(?:[0-9]?>|>>)\s*[^\s=>])/iu;

function stripHarmlessRedirections(command: string): string {
  return command.replace(HARMLESS_FD_OR_DEVNULL_REDIR_RE, '$1');
}

const GIT_PUSH_CMD_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*push\b/iu;

const GIT_PUSH_REJECTION_RE =
  /(?:!\s*\[rejected\][^\n]*(?:non-fast-forward|fetch\s+first|stale\s+info|rejected)|error:\s*failed\s+to\s+push\s+some\s+refs\b|updates\s+were\s+rejected\s+because\s+the\s+(?:tip\s+of\s+your\s+current\s+branch\s+is\s+behind|remote\s+contains\s+work))/iu;

const GIT_PUSH_SUCCESS_RE =
  /(?:\bEverything up-to-date\b|^\s*(?:\+\s+)?(?:[0-9a-f]{7,40}\.{2,3}[0-9a-f]{7,40}|\*\s+\[new (?:branch|tag)\])\s+\S+\s*->\s*\S+)/imu;

const GIT_PUSH_FATAL_RE =
  /\b(?:fatal:\s*(?:could not read|repository\b[^\n]*not found|the remote end hung up|unable to access|authentication failed)|error:\s*failed to push|permission denied \(publickey\))/iu;

const GIT_FETCH_HEADER_RE = /^\s*From\s+\S+/imu;
const GIT_PUSH_HEADER_RE = /^\s*To\s+\S+/imu;

const TOOL_OUTPUT_TRUNCATED_RE =
  /(?:The tool's output was truncated|output was truncated(?:\s+due to|\s+at)?|<truncated\s+\d+\s+of\s+\d+\s+bytes|\[\s*(?:\.\.\.|…)?\s*truncated\s*(?:\.\.\.|…)?\s*\])/iu;

const COMMAND_TOOL_NAMES = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'run_command',
  'run_shell',
  'run_shell_command',
  'execute_command',
  'exec_command',
  'shell_exec',
  'exec',
  'execute',
  'terminal',
  'cmd',
  'powershell',
]);

const TRUNCATED_JSON_TEXT_FIELD_RE = /"(output|stdout|stderr|text)"\s*:\s*"/gu;

function decodeTruncatedJsonString(encoded: string): string {
  return encoded.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt]|$)/gu, (_m, esc: string) => {
    switch (esc) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case '"':
        return '"';
      case '\\':
        return '\\';
      case '/':
        return '/';
      case '':
        return '';
      default:
        if (esc.startsWith('u') && esc.length === 5) {
          const code = Number.parseInt(esc.slice(1), 16);
          return Number.isFinite(code) ? String.fromCharCode(code) : '';
        }
        return esc;
    }
  });
}

function extractTruncatedJsonTextFields(trimmed: string): string | undefined {
  const parts: string[] = [];
  TRUNCATED_JSON_TEXT_FIELD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TRUNCATED_JSON_TEXT_FIELD_RE.exec(trimmed)) !== null) {
    const start = TRUNCATED_JSON_TEXT_FIELD_RE.lastIndex;
    let i = start;
    let escaped = false;
    while (i < trimmed.length) {
      const ch = trimmed[i]!;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        break;
      }
      i += 1;
    }
    const decoded = decodeTruncatedJsonString(trimmed.slice(start, i));
    if (decoded.length > 0 && !parts.includes(decoded)) {
      parts.push(decoded);
    }
    TRUNCATED_JSON_TEXT_FIELD_RE.lastIndex = i + 1;
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function unwrapToolOutputText(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return raw;
  if (trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
      const rec = parsed as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of ['output', 'stdout', 'stderr', 'text'] as const) {
        const value = rec[key];
        if (typeof value === 'string' && value.length > 0 && !parts.includes(value)) {
          parts.push(value);
        }
      }
      return parts.length > 0 ? parts.join('\n') : raw;
    } catch {
      // Fall through to truncated JSON extraction below.
    }
  }
  return extractTruncatedJsonTextFields(trimmed) ?? raw;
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
    MUTATING_DENIAL_CMD_RE.test(stripHarmlessRedirections(summary)) ||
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
export function hasWriteToolExecution(
  toolExecutions?: readonly WorkerToolExecutionRecord[],
): boolean {
  if (!toolExecutions || toolExecutions.length === 0) return false;
  for (const exec of toolExecutions) {
    const toolNameLower = exec.toolName.trim().toLowerCase();
    if (WRITE_TOOL_NAMES.has(toolNameLower)) {
      return true;
    }
    const cmdText = exec.command?.trim() || exec.title?.trim() || '';
    if (COMMAND_TOOL_NAMES.has(toolNameLower) && cmdText) {
      if (detectExternalSideEffect({ command: cmdText }).hasSideEffect) {
        return true;
      }
    }
  }
  return false;
}

export function evaluateWorkerOutcome(input: EvaluateWorkerOutcomeInput): WorkerOutcomeDecision {
  const taskKey = input.taskKey;
  const replyText = (input.replyText ?? '').trim();
  const toolExecutions = input.toolExecutions ?? [];
  const deniedPermissions = input.deniedPermissions ?? [];
  const isReadOnlyTask = Boolean(input.roleId && isReadOnlyRole(input.roleId));
  const isReviewer = isReviewerRoleOrStep({ roleId: input.roleId, stepId: input.stepId });

  // Inspect tool executions for active commands, writes, external side effects, push rejections, and red-then-green checks.
  let hasActiveCommands = false;
  let hasAnyWriteTool = false;
  let hasExternalSideEffect = false;
  let sideEffectReason: string | undefined;

  let unresolvedPushRejection: string | undefined;
  let ambiguousPushOutcome: AmbiguousPushOutcome | undefined;

  for (const exec of toolExecutions) {
    if (exec.started && !exec.completed) {
      hasActiveCommands = true;
    }
    const toolNameLower = exec.toolName.trim().toLowerCase();
    if (WRITE_TOOL_NAMES.has(toolNameLower)) {
      hasAnyWriteTool = true;
    }
    const rawCommand = exec.command?.trim() || '';
    const hasExplicitCommand = rawCommand.length > 0;
    const cmdText = rawCommand || exec.title?.trim() || '';
    const isCommandTool = COMMAND_TOOL_NAMES.has(toolNameLower);
    if (isCommandTool && cmdText) {
      const ext = detectExternalSideEffect({ command: cmdText });
      if (ext.hasSideEffect) {
        hasAnyWriteTool = true;
        hasExternalSideEffect = true;
        sideEffectReason = sideEffectReason ?? ext.reason;
      }
    }
    const outText = unwrapToolOutputText(exec.output);
    const execFailed =
      exec.completed &&
      (exec.isError === true ||
        (exec.exitCode !== undefined && exec.exitCode !== null && exec.exitCode !== 0));

    // Track structured git push tool failure vs later successful push
    const isPushCmd = isCommandTool && GIT_PUSH_CMD_RE.test(cmdText);
    const isExplicitNonPushCmd = hasExplicitCommand && !isPushCmd;
    const explicitRejection =
      isCommandTool &&
      !isExplicitNonPushCmd &&
      (isPushCmd || (!hasExplicitCommand && execFailed)) &&
      GIT_PUSH_REJECTION_RE.test(outText);
    const hasPushFatal = GIT_PUSH_FATAL_RE.test(outText);
    const isTruncatedOutput =
      TOOL_OUTPUT_TRUNCATED_RE.test(outText) || TOOL_OUTPUT_TRUNCATED_RE.test(exec.output ?? '');
    const isFetchOnlyOutput =
      !isPushCmd &&
      GIT_FETCH_HEADER_RE.test(outText) &&
      !GIT_PUSH_HEADER_RE.test(outText) &&
      !/\bEverything up-to-date\b/iu.test(outText);
    const hasPushSuccessEvidence =
      isCommandTool &&
      !isExplicitNonPushCmd &&
      !explicitRejection &&
      !hasPushFatal &&
      !isFetchOnlyOutput &&
      GIT_PUSH_SUCCESS_RE.test(outText);
    const isSuccessfulPushByOutput = exec.completed && !execFailed && hasPushSuccessEvidence;

    if (isPushCmd || explicitRejection || isSuccessfulPushByOutput) {
      const isCompoundCmd = /(?:&&|\|\||;|\n)/u.test(cmdText);
      const pushSucceededBeforeLaterFailure = isPushCmd && isCompoundCmd && hasPushSuccessEvidence;
      const confirmedPushFailure =
        explicitRejection ||
        (isPushCmd && hasPushFatal) ||
        (isPushCmd && execFailed && !isCompoundCmd && !isTruncatedOutput);

      if (pushSucceededBeforeLaterFailure || isSuccessfulPushByOutput) {
        unresolvedPushRejection = undefined;
        ambiguousPushOutcome = undefined;
      } else if (confirmedPushFailure) {
        hasExternalSideEffect = true;
        sideEffectReason = sideEffectReason ?? 'Git push rejected (external remote mutation)';
        unresolvedPushRejection =
          outText.trim().slice(0, 240) ||
          `Git push command failed (${cmdText || exec.toolName}).`;
        ambiguousPushOutcome = undefined;
      } else if (isPushCmd && execFailed) {
        // Compound command failed on a non-push segment or tool output was truncated
        // without confirmed push rejection/fatal evidence: treat as ambiguous rather
        // than a confirmed git_push_rejected, so delivery/outcome paths can reconcile
        // via read-only git rev-parse / ls-remote.
        ambiguousPushOutcome = {
          reason:
            outText.trim().slice(0, 240) ||
            `Ambiguous git push outcome (${cmdText || exec.toolName}).`,
          truncatedOutput: isTruncatedOutput,
          compoundCommand: isCompoundCmd,
          ...(cmdText ? { command: cmdText } : {}),
        };
      } else if (exec.completed && !execFailed && isPushCmd) {
        unresolvedPushRejection = undefined;
        ambiguousPushOutcome = undefined;
      }
    }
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
    const structured = extractStructuredReviewResultBlock(replyText);
    const review = structured ?? {
      blockingFindings: [] as readonly string[],
      structuredFindings: [] as readonly ParsedReviewFinding[],
    };
    const premature = detectPrematureProgressReply(
      replyText,
      input.roleId ? { roleId: input.roleId } : {},
    );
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

    const advisoryWarnings = !structured
      ? [
          `[advisory:missing_structured_review_result] Reviewer task '${taskKey}' completed without a structured \`orc-review-result\` JSON block; verdict/findings were not parsed.`,
        ]
      : undefined;

    return {
      outcome: 'done',
      hasExternalSideEffect: false,
      ...(review.reviewVerdict ? { reviewVerdict: review.reviewVerdict } : {}),
      ...(review.blockingFindings.length > 0 ? { blockingFindings: review.blockingFindings } : {}),
      ...(review.structuredFindings.length > 0
        ? { structuredFindings: review.structuredFindings }
        : {}),
      ...(review.verifiesFindingIds && review.verifiesFindingIds.length > 0
        ? { verifiesFindingIds: review.verifiesFindingIds }
        : {}),
      ...(advisoryWarnings ? { advisoryWarnings } : {}),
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

  // 5) Structured external side-effect failure (git push rejection or verified remote mismatch).
  //    Intermediate non-zero check commands during development are NOT failed here;
  //    verification requirements are enforced against explicit acceptance criteria in step 7.5
  //    or dedicated final-snapshot check tasks.
  let resolvedAmbiguousPush: AmbiguousPushOutcome | undefined = ambiguousPushOutcome;
  if (resolvedAmbiguousPush && input.remotePushVerification?.status === 'synced') {
    // A subsequent push command (whose output was ambiguous/truncated) was reconciled as synced
    // with the remote ref — clear both the ambiguous flag and any earlier push rejection.
    unresolvedPushRejection = undefined;
    resolvedAmbiguousPush = undefined;
  }

  if (unresolvedPushRejection) {
    return {
      outcome: 'failed',
      errorCategory: 'git_push_rejected',
      reason: `[git_push_rejected] Task '${taskKey}' git push was rejected: ${unresolvedPushRejection}`,
      hasExternalSideEffect: true,
      sideEffectReason: sideEffectReason ?? 'Git push rejected; read-only remote inspection required before retry.',
      ...(resolvedAmbiguousPush ? { ambiguousPushOutcome: resolvedAmbiguousPush } : {}),
    };
  }

  let ambiguousPushAdvisory: string | undefined;
  if (resolvedAmbiguousPush) {
    if (input.remotePushVerification?.status === 'not_synced') {
      const detail = input.remotePushVerification.detail || resolvedAmbiguousPush.reason;
      return {
        outcome: 'failed',
        errorCategory: 'remote_mismatch',
        reason: `[remote_mismatch] Task '${taskKey}' push output was ambiguous and remote ref is not synced: ${detail}`,
        hasExternalSideEffect: true,
        sideEffectReason:
          sideEffectReason ?? 'Remote ref does not match local HEAD after ambiguous push command.',
        ambiguousPushOutcome: resolvedAmbiguousPush,
      };
    } else {
      const kindLabel = resolvedAmbiguousPush.truncatedOutput
        ? 'truncated tool output'
        : 'compound command failure';
      ambiguousPushAdvisory = `[advisory:ambiguous_push_outcome] Task '${taskKey}' had ${kindLabel} without confirmed push rejection; verify remote ref via read-only git rev-parse/ls-remote.`;
    }
  }

  // 6) Active commands or premature intermediate-progress reply without terminal verification result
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

  // 7) Enforce ONLY explicit acceptanceSpec.checks on managed write tasks.
  // Free-text task.acceptance is never parsed or blocked via heuristic regexes.
  if (!isReadOnlyTask) {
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
        missingItems: ['acceptance_check_spec'],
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
    }
  }

  // 8) Default: substantive deliverable accepted as `done`
  return {
    outcome: 'done',
    hasExternalSideEffect,
    ...(sideEffectReason ? { sideEffectReason } : {}),
    ...(resolvedAmbiguousPush ? { ambiguousPushOutcome: resolvedAmbiguousPush } : {}),
    ...(ambiguousPushAdvisory ? { advisoryWarnings: [ambiguousPushAdvisory] } : {}),
  };
}

import {
  detectPrematureProgressReply,
  type DeliveryPreflightCheckResult,
} from './delivery-preflight.js';
import { isReadOnlyRole } from './roles.js';
import { detectExternalSideEffect } from './tool-error-summary.js';
import type { SpecialistRoleId } from './types.js';

export type WorkerOutcomeStatus = 'done' | 'failed' | 'blocked' | 'waiting_approval';

export type WorkerOutcomeErrorCategory =
  | 'provider_error_envelope'
  | 'permission_denied'
  | 'git_push_rejected'
  | 'remote_mismatch'
  | 'tool_execution_failed'
  | 'premature_progress'
  | 'active_command_pending'
  | 'pending_approval';

export type ReviewVerdict = 'PASS' | 'FAIL' | 'WARN';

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

export interface EvaluateWorkerOutcomeInput {
  readonly taskKey: string;
  readonly taskTitle?: string;
  readonly taskObjective?: string;
  readonly taskAcceptance?: string;
  readonly roleId?: SpecialistRoleId;
  readonly replyText: string;
  readonly stopReason?: string;
  readonly toolExecutions?: readonly WorkerToolExecutionRecord[];
  readonly deniedPermissions?: readonly WorkerDeniedPermissionInput[];
  readonly hasPendingApproval?: boolean;
  readonly prematureProgressContinuationAttempted?: boolean;
  readonly declaredArtifacts?: readonly string[];
  readonly preflight?: DeliveryPreflightCheckResult;
}

export interface WorkerOutcomeDecision {
  readonly outcome: WorkerOutcomeStatus;
  readonly errorCategory?: WorkerOutcomeErrorCategory;
  readonly reason?: string;
  readonly missingItems?: readonly string[];
  readonly hasExternalSideEffect: boolean;
  readonly sideEffectReason?: string;
  readonly reviewVerdict?: ReviewVerdict;
  readonly blockingFindings?: readonly string[];
  readonly eligibleForReadOnlyContinuation?: boolean;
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

// Split English (word-boundary `\b`) and Chinese (CJK-safe trailing boundary) verdict tokens,
// allowing optional bold/backticks/quotes around verdicts and Chinese parenthetical notes
// (e.g. `**评审结论：通过（原 5 项 P1 已闭环）**`, `评审结论：\`FAIL\``).
const REVIEW_FAIL_VERDICT_RE =
  /(?:(?:^|\n)\s*(?:#{1,4}\s*)?(?:\*\*)?(?:Verdict|Review\s+Verdict|Conclusion|Decision|审查结论|评审结论|放行结论|结论)(?:\*\*)?\s*[:：]\s*(?:(?:\*\*)|[`"'])*(?:(?:FAIL(?:ED)?|NO[- ]?GO|REJECT(?:ED)?|REQUEST[- ]?CHANGES)\b|(?:不通过|拒绝放行|打回)(?=$|[\s*`"'（(）)【[\]】。，、；！？:：·/—-]))(?:(?:\*\*)|[`"'])*|\bverdict\s*[:=]\s*`?fail`?\b)/iu;

const REVIEW_PASS_VERDICT_RE =
  /(?:(?:^|\n)\s*(?:#{1,4}\s*)?(?:\*\*)?(?:Verdict|Review\s+Verdict|Conclusion|Decision|审查结论|评审结论|放行结论|结论)(?:\*\*)?\s*[:：]\s*(?:(?:\*\*)|[`"'])*(?:(?:PASS(?:ED)?|APPROVE(?:D)?|GO|LGTM)\b|(?:审查通过|建议放行|可以放行|通过)(?=$|[\s*`"'（(）)【[\]】。，、；！？:：·/—-]))(?:(?:\*\*)|[`"'])*|\bverdict\s*[:=]\s*`?pass`?\b)/iu;

const REVIEW_WARN_VERDICT_RE =
  /(?:(?:^|\n)\s*(?:#{1,4}\s*)?(?:\*\*)?(?:Verdict|Review\s+Verdict|审查结论|评审结论)(?:\*\*)?\s*[:：]\s*(?:(?:\*\*)|[`"'])*(?:(?:PASS\s+WITH\s+WARNINGS|WARN(?:ING)?)\b|(?:有条件通过)(?=$|[\s*`"'（(）)【[\]】。，、；！？:：·/—-]))(?:(?:\*\*)|[`"'])*)/iu;

const BLOCKING_FINDING_LINE_RE =
  /^\s*(?:(?:[-*•]|\d+[.)、]|#{2,5})\s*(?:\*\*\[?(?:P[01](?:-\d+)?|BLOCKER|CRITICAL|FAIL|阻断|严重)\]?\*\*|\[?(?:P[01](?:-\d+)?|BLOCKER|CRITICAL|FAIL|阻断|严重)\]?)[\s:：—-]*(.+)|\|\s*(?:[^|\n]{1,32}\|\s*)?(?:(?:\*\*|`)*\[?(?:P[01](?:-\d+)?|BLOCKER|CRITICAL|FAIL|阻断|严重)\]?(?:\*\*|`)*)\s*\|(.+))$/iu;

const FINDINGS_SECTION_HEADER_RE =
  /^#{1,4}\s*(?:Blocking\s+Findings|Findings|Issues|Defects|Review\s+Findings|阻塞发现|问题清单|审查发现)\b/iu;

/**
 * Extracts structured review verdict (`PASS` / `FAIL` / `WARN`) and blocking findings from
 * a reviewer task's output so review tasks can finish as `done` while keeping blocking
 * findings traceable for Q2 verification gates and remediation follow-ups.
 */
export function extractReviewVerdictAndFindings(replyText: string): {
  readonly reviewVerdict?: ReviewVerdict;
  readonly blockingFindings: readonly string[];
} {
  const normalized = (replyText ?? '').replace(/\r\n/gu, '\n').trim();
  if (!normalized) return { blockingFindings: [] };

  let reviewVerdict: ReviewVerdict | undefined;
  if (REVIEW_FAIL_VERDICT_RE.test(normalized)) {
    reviewVerdict = 'FAIL';
  } else if (REVIEW_WARN_VERDICT_RE.test(normalized)) {
    reviewVerdict = 'WARN';
  } else if (REVIEW_PASS_VERDICT_RE.test(normalized)) {
    reviewVerdict = 'PASS';
  }

  const findings: string[] = [];
  const seen = new Set<string>();
  const addFinding = (raw: string): void => {
    const cleaned = raw.trim().replace(/\s+/gu, ' ').slice(0, 240);
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(cleaned);
  };

  const lines = normalized.split('\n');
  let inFindingsSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const blockingMatch = BLOCKING_FINDING_LINE_RE.exec(line);
    if (blockingMatch) {
      const cleaned = trimmed
        .replace(/^(?:[-*•]|\d+[.)、]|#{2,5})\s*/u, '')
        .replace(/^\|\s*|\s*\|$/gu, '')
        .replace(/\s*\|\s*/gu, ' · ');
      addFinding(cleaned);
      continue;
    }
    if (/^#{1,4}\s+/u.test(trimmed)) {
      inFindingsSection = FINDINGS_SECTION_HEADER_RE.test(trimmed);
      continue;
    }
    if (inFindingsSection && reviewVerdict === 'FAIL') {
      const bullet = /^\s*(?:[-*•]|\d+[.)、])\s+(.+)$/u.exec(line);
      if (bullet?.[1] && !/^(?:none|无|no\s+issues?)$/iu.test(bullet[1].trim())) {
        addFinding(bullet[1]);
      }
    }
  }

  // If explicit P0/P1 findings were present even without a formal "Verdict:" header, infer FAIL.
  if (!reviewVerdict && findings.length > 0) {
    reviewVerdict = 'FAIL';
  }

  return {
    ...(reviewVerdict ? { reviewVerdict } : {}),
    blockingFindings: findings.slice(0, 10),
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

function classifyCheckFamily(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const c = command.trim().toLowerCase();
  if (!c) return undefined;
  if (/\b(?:vitest|jest|pytest|go\s+test|cargo\s+test|node\s+--test|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test)\b/u.test(c)) {
    return 'test';
  }
  if (/\b(?:tsc\b|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?typecheck)\b/u.test(c)) {
    return 'typecheck';
  }
  if (/\b(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?build|go\s+build|cargo\s+build)\b/u.test(c)) {
    return 'build';
  }
  if (/\b(?:eslint|biome|ruff|golangci-lint|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?lint)\b/u.test(c)) {
    return 'lint';
  }
  return undefined;
}

function isToolWriteOrSideEffect(exec: WorkerToolExecutionRecord): {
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
    if (MUTATING_SHELL_CMD_RE.test(cmd)) {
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
    MUTATING_SHELL_CMD_RE.test(summary) ||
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
  const lastCheckOutcomeByFamily = new Map<
    string,
    { readonly failed: boolean; readonly command: string; readonly exitCode?: number | null; readonly output?: string }
  >();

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
      if (execFailed || GIT_PUSH_REJECTION_RE.test(outText)) {
        hasExternalSideEffect = true;
        sideEffectReason = sideEffectReason ?? 'Git push rejected (external remote mutation)';
        unresolvedPushRejection =
          outText.trim().slice(0, 240) ||
          `Git push command failed (${cmdText || exec.toolName}).`;
      } else if (exec.completed && !execFailed && GIT_PUSH_CMD_RE.test(cmdText)) {
        unresolvedPushRejection = undefined;
      }
    }

    // Track check family outcomes in chronological order so later green supersedes earlier red
    const checkFamily = classifyCheckFamily(cmdText);
    if (checkFamily && exec.completed) {
      lastCheckOutcomeByFamily.set(checkFamily, {
        failed: execFailed,
        command: cmdText,
        ...(exec.exitCode !== undefined ? { exitCode: exec.exitCode } : {}),
        ...(outText ? { output: outText } : {}),
      });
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
      ...(review.blockingFindings.length > 0 ? { blockingFindings: review.blockingFindings } : {}),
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

  // 5) Structured tool execution failures (git push rejection & unresolved non-zero verification checks)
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
  if (!isExpectedFailureTask) {
    const unresolvedChecks = [...lastCheckOutcomeByFamily.entries()].filter(([, v]) => v.failed);
    if (unresolvedChecks.length > 0) {
      const [family, info] = unresolvedChecks[unresolvedChecks.length - 1]!;
      return {
        outcome: 'failed',
        errorCategory: 'tool_execution_failed',
        reason: `[tool_execution_failed] Task '${taskKey}' final ${family} check failed (${info.command}${info.exitCode !== undefined && info.exitCode !== null ? `, exitCode=${info.exitCode}` : ''}).`,
        hasExternalSideEffect,
        ...(sideEffectReason ? { sideEffectReason } : {}),
      };
    }
  }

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

  // 8) Default: substantive deliverable accepted as `done`
  return {
    outcome: 'done',
    hasExternalSideEffect,
    ...(sideEffectReason ? { sideEffectReason } : {}),
  };
}

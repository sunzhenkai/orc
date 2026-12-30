import type { HarnessMessage, HarnessToolMessage } from 'harnix';

export const DEFAULT_HISTORY_COMPACT_KEEP_RECENT_TURNS = 2;
export const DEFAULT_HISTORY_COMPACT_MAX_TOOL_RESULT_CHARS = 1200;
export const DEFAULT_HISTORY_COMPACT_MAX_ASSISTANT_CHARS = 1200;
export const DEFAULT_HISTORY_COMPACT_HEAD_PREVIEW_CHARS = 160;

export interface CompactHistoryOptions {
  /** Enable/disable compaction (`ORC_EXP_HISTORY_COMPACT=0` passes `false`). Defaults to `true`. */
  readonly enabled?: boolean;
  /** Number of most recent user turns preserved 100% verbatim. Defaults to `2`. */
  readonly keepRecentTurns?: number;
  /** Character threshold above which older non-error tool results are pruned. Defaults to `1200`. */
  readonly maxToolResultChars?: number;
  /** Character threshold above which older non-protected assistant replies are compacted. Defaults to `1200`. */
  readonly maxAssistantChars?: number;
  /** Head preview character limit included in deterministic pruned markers. Defaults to `160`. */
  readonly headPreviewChars?: number;
}

export interface CompactHistoryStats {
  readonly messages: HarnessMessage[];
  readonly prunedToolCount: number;
  readonly prunedAssistantCount: number;
  readonly prunedThinkingCount: number;
  readonly savedBytes: number;
}

const ERROR_OR_DENIAL_CONTENT_PATTERNS: readonly RegExp[] = [
  /\bpermission\s+denied\b/iu,
  /\buser\s+denied\b/iu,
  /\bapproval\s+denied\b/iu,
  /\baccess\s+denied\b/iu,
  /\bdangerGuard\b/iu,
  /\bwork_session_orchestration_only\b/iu,
  /\bphase_gate\b/iu,
  /\bblocked\s+[a-z0-9_.-]+\s+in\s+readonly\b/iu,
  /"isError"\s*:\s*true\b/u,
  /"ok"\s*:\s*false\b/u,
  /^\s*error\s*:/imu,
  /\b(?:TypeError|SyntaxError|ReferenceError|RangeError|AssertionError|HarnixError|ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT)\b/u,
  /Traceback \(most recent call last\):/u,
  /\bcommand\s+exited\s+with\s+code\s+[1-9]\d*\b/iu,
];

/**
 * Returns true when a tool result contains an error, exception, or permission/guard denial
 * that must NEVER be pruned from conversation history.
 */
export function isErrorOrDenialToolContent(content: string): boolean {
  if (!content) return false;
  for (const pattern of ERROR_OR_DENIAL_CONTENT_PATTERNS) {
    if (pattern.test(content)) return true;
  }
  return false;
}

const PROTECTED_ASSISTANT_CONTENT_PATTERNS: readonly RegExp[] = [
  /(?:^|\n)\s*[-*•]?\s*\[\d+\]/u,
  /(?:^|\n)\s*\d+[.)]\s+[^\n]*(?:推荐|Recommended)/iu,
  /\b(?:approval|approve_plan|session_approve_plan|waiting_approval|plan_approval|phaseGate)\b/iu,
  /(?:待确认|待审批|请确认|请拍板|请选择|需要确认)/u,
  /^#{1,3}\s+(?:问题分析|实施步骤|风险与应对|验收标准|Plan\b|Decisions?\b|Blockers?\b)/imu,
];

/**
 * Returns true when an older assistant reply contains errors, permission denials,
 * approval/plan/option prompts, or decision records that must be preserved verbatim.
 */
export function isProtectedOlderAssistantContent(content: string): boolean {
  if (!content) return false;
  if (isErrorOrDenialToolContent(content)) return true;
  for (const pattern of PROTECTED_ASSISTANT_CONTENT_PATTERNS) {
    if (pattern.test(content)) return true;
  }
  return false;
}

function isProtectedToolMessage(msg: HarnessToolMessage): boolean {
  return Boolean(msg.isError) || isErrorOrDenialToolContent(msg.content);
}

/**
 * Formats a deterministic, cache-friendly marker replacing an oversized older tool output.
 */
export function formatPrunedToolOutputMarker(
  toolName: string,
  content: string,
  headPreviewChars = DEFAULT_HISTORY_COMPACT_HEAD_PREVIEW_CHARS,
): string {
  const safeName = toolName.trim() || 'tool';
  const bytes = Buffer.byteLength(content, 'utf8');
  const normalized = content.replace(/\s+/gu, ' ').trim();
  const limit = Math.max(24, headPreviewChars);
  const head =
    normalized.length > limit ? `${normalized.slice(0, limit).trimEnd()}...` : normalized;
  return `[pruned tool output: ${safeName}, ${bytes}B, head: ${head}]`;
}

/**
 * Formats a deterministic, cache-friendly marker replacing an oversized older assistant reply.
 */
export function formatCompactedAssistantMarker(
  content: string,
  headPreviewChars = DEFAULT_HISTORY_COMPACT_HEAD_PREVIEW_CHARS,
): string {
  const bytes = Buffer.byteLength(content, 'utf8');
  const normalized = content.replace(/\s+/gu, ' ').trim();
  const limit = Math.max(24, headPreviewChars);
  const head =
    normalized.length > limit ? `${normalized.slice(0, limit).trimEnd()}...` : normalized;
  return `[compacted assistant reply: ${bytes}B, head: ${head}]`;
}

/**
 * Prunes oversized tool-result payloads (and bulky older assistant `thinking` traces)
 * from turns older than the most recent `keepRecentTurns` turns when building LLM history.
 *
 * Invariants:
 * - Never mutates input message objects or persisted SQLite transcripts.
 * - Always preserves the most recent `keepRecentTurns` turns (default: 2) verbatim.
 * - Always preserves ALL `user` and `system` messages verbatim.
 * - Always preserves error and permission-denial tool results verbatim.
 * - Produces 100% deterministic markers so KV prefix caching remains stable on subsequent turns.
 */
export function compactHistoryWithStats(
  messages: readonly HarnessMessage[],
  options?: CompactHistoryOptions,
): CompactHistoryStats {
  const enabled = options?.enabled ?? true;
  if (!enabled || messages.length === 0) {
    return {
      messages: [...messages],
      prunedToolCount: 0,
      prunedAssistantCount: 0,
      prunedThinkingCount: 0,
      savedBytes: 0,
    };
  }

  const keepRecentTurns = Math.max(
    0,
    options?.keepRecentTurns ?? DEFAULT_HISTORY_COMPACT_KEEP_RECENT_TURNS,
  );
  const maxToolResultChars = Math.max(
    120,
    options?.maxToolResultChars ?? DEFAULT_HISTORY_COMPACT_MAX_TOOL_RESULT_CHARS,
  );
  const maxAssistantChars = Math.max(
    120,
    options?.maxAssistantChars ??
      options?.maxToolResultChars ??
      DEFAULT_HISTORY_COMPACT_MAX_ASSISTANT_CHARS,
  );
  const headPreviewChars =
    options?.headPreviewChars ?? DEFAULT_HISTORY_COMPACT_HEAD_PREVIEW_CHARS;

  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]!.role === 'user') {
      userIndices.push(i);
    }
  }

  if (userIndices.length <= keepRecentTurns) {
    return {
      messages: [...messages],
      prunedToolCount: 0,
      prunedAssistantCount: 0,
      prunedThinkingCount: 0,
      savedBytes: 0,
    };
  }

  const protectedStartIndex =
    keepRecentTurns === 0
      ? messages.length
      : userIndices[userIndices.length - keepRecentTurns]!;

  let prunedToolCount = 0;
  let prunedAssistantCount = 0;
  let prunedThinkingCount = 0;
  let savedBytes = 0;
  const compacted: HarnessMessage[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (i >= protectedStartIndex) {
      compacted.push(msg);
      continue;
    }

    if (msg.role === 'user' || msg.role === 'system') {
      compacted.push(msg);
      continue;
    }

    if (msg.role === 'tool') {
      if (msg.content.length > maxToolResultChars && !isProtectedToolMessage(msg)) {
        const marker = formatPrunedToolOutputMarker(msg.toolName, msg.content, headPreviewChars);
        const origBytes = Buffer.byteLength(msg.content, 'utf8');
        const nextBytes = Buffer.byteLength(marker, 'utf8');
        if (nextBytes < origBytes) {
          prunedToolCount += 1;
          savedBytes += origBytes - nextBytes;
          compacted.push({ ...msg, content: marker });
          continue;
        }
      }
      compacted.push(msg);
      continue;
    }

    // Older assistant message: preserve toolCalls verbatim; compact bulky non-protected content
    // and drop oversized older thinking traces deterministically.
    if (msg.role === 'assistant') {
      let nextContent = msg.content;
      let contentCompacted = false;
      if (
        msg.content.length > maxAssistantChars &&
        !isProtectedOlderAssistantContent(msg.content)
      ) {
        const marker = formatCompactedAssistantMarker(msg.content, headPreviewChars);
        const origBytes = Buffer.byteLength(msg.content, 'utf8');
        const nextBytes = Buffer.byteLength(marker, 'utf8');
        if (nextBytes < origBytes) {
          nextContent = marker;
          contentCompacted = true;
          prunedAssistantCount += 1;
          savedBytes += origBytes - nextBytes;
        }
      }

      const dropThinking = Boolean(msg.thinking && msg.thinking.length > maxToolResultChars);
      if (dropThinking && msg.thinking) {
        prunedThinkingCount += 1;
        savedBytes += Buffer.byteLength(msg.thinking, 'utf8');
      }

      if (contentCompacted || dropThinking) {
        const { thinking: _droppedThinking, ...rest } = msg;
        compacted.push({
          ...rest,
          content: nextContent,
          ...(!dropThinking && msg.thinking ? { thinking: msg.thinking } : {}),
        });
        continue;
      }
    }

    compacted.push(msg);
  }

  return {
    messages: compacted,
    prunedToolCount,
    prunedAssistantCount,
    prunedThinkingCount,
    savedBytes,
  };
}

export function compactHistoryMessages(
  messages: readonly HarnessMessage[],
  options?: CompactHistoryOptions,
): HarnessMessage[] {
  return compactHistoryWithStats(messages, options).messages;
}

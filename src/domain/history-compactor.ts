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

// ---------------------------------------------------------------------------
// Phase 5 C2 (G7): Milestone checkpoint sanitization & recovery packet builder
// ---------------------------------------------------------------------------

const DANGER_GRANT_LINE_PATTERNS: readonly RegExp[] = [
  /\bturnDangerGrants?\b/iu,
  /\bexplicitConfirmationMeta\b/iu,
  /\bgrantForTurn\b/iu,
  /\bdangerGrant(?:Id|s)?\b/iu,
  /\ballowedMatchers\b/iu,
  /\bexpectedRemoteOldSha\b/iu,
  /\bexpectedCandidateSha\b/iu,
  /\b(?:remote_publish|destructive_delete|force_push|privilege_escalation)\b[^\n]*(?:grant|allow|matcher|ttlMs|maxUses|expiresAt)/iu,
  /(?:临时危险授权|危险操作授权|回合授权|已授予.*(?:推送|删除|强制)权限)/u,
];

/**
 * Detects whether a summary/checkpoint string contains serialized turn danger grants or
 * temporary dangerous-action authorizations that must NEVER be written into summaries or
 * inherited across milestone boundaries.
 */
export function containsDangerGrantLeak(text: string): boolean {
  if (!text) return false;
  for (const re of DANGER_GRANT_LINE_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

/**
 * Removes any lines containing temporary turn danger grants or explicit confirmation grant
 * metadata so milestone checkpoints and recovery packets never carry stale dangerous grants.
 */
export function stripDangerGrantsFromSummary(text: string): string {
  if (!text) return '';
  const kept = text
    .split(/\r?\n/u)
    .filter((line) => !containsDangerGrantLeak(line));
  return kept.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
}

export function sanitizeMilestoneSummaryItems(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const cleaned = stripDangerGrantsFromSummary(raw).trim();
    if (!cleaned) continue;
    const norm = cleaned.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(cleaned);
  }
  return out;
}

export interface MilestoneGitBaseline {
  readonly isGitRepo: boolean;
  readonly branch?: string;
  readonly headSha?: string;
  readonly dirtyFiles: readonly string[];
  readonly untrackedFiles: readonly string[];
  readonly parallelCommitsSinceCheckpoint: readonly string[];
  readonly unreadableReason?: string;
}

export interface MilestoneArtifactRef {
  readonly path: string;
  readonly taskKey?: string;
  readonly version?: string;
  readonly readable: boolean;
  readonly stale?: boolean;
  readonly reason?: string;
}

export type MilestoneMissingItemCode =
  | 'missing_milestone_id'
  | 'missing_new_goal'
  | 'missing_checkpoint'
  | 'incomplete_checkpoint'
  | 'unreadable_original_history'
  | 'active_tasks_running'
  | 'pending_approvals_present'
  | 'unreadable_git_baseline'
  | 'unreadable_evidence_artifacts';

export interface MilestoneRecoveryVerification {
  readonly ok: boolean;
  readonly milestoneId: string;
  readonly missingItems: readonly MilestoneMissingItemCode[];
  readonly missingDetails: readonly string[];
  readonly checkpointVersion?: number;
  readonly checkpointCriterion?: string;
  readonly checkpointContextSummary?: string;
  readonly goal: string;
  readonly latestUserRequest: string;
  readonly postCheckpointUserRequests: readonly string[];
  readonly constraints: readonly string[];
  readonly openItems: readonly string[];
  readonly artifactRefs: readonly MilestoneArtifactRef[];
  readonly gitBaseline: MilestoneGitBaseline;
  readonly previousSessionId: string;
  readonly previousAcpSessionId?: string;
  readonly originalHistoryMessageCount: number;
  readonly dangerGrantLinesStripped: number;
  readonly recoveryPrompt: string;
}

export interface BuildMilestoneRecoveryPacketInput {
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly milestoneId: string;
  readonly newGoal: string;
  readonly previousGoal?: string;
  readonly postCheckpointUserRequests?: readonly string[];
  readonly newConstraints?: readonly string[];
  readonly checkpoint?: {
    readonly version: number;
    readonly stage: string;
    readonly confirmedIntent?: string;
    readonly criterion?: string;
    readonly decisions: readonly string[];
    readonly blockers: readonly string[];
    readonly nextAction: string;
    readonly contextSummary: string;
    readonly createdAt: string;
  };
  readonly openItems: readonly string[];
  readonly activeTaskKeys: readonly string[];
  readonly waitingApprovalKeys: readonly string[];
  readonly artifactRefs: readonly MilestoneArtifactRef[];
  readonly gitBaseline: MilestoneGitBaseline;
  readonly previousSessionId: string;
  readonly previousAcpSessionId?: string;
  readonly originalHistoryMessageCount: number;
  readonly completedTaskKeys?: readonly string[];
}

/**
 * Pure C2 (G7) milestone checkpoint verification & recovery packet builder.
 * Validates checkpoint completeness, active-task / pending-approval freedom,
 * live Git baseline readability, and evidence readability while stripping all
 * temporary turn danger grants so old authorizations are NEVER written into
 * milestone handoff summaries.
 */
export function buildMilestoneRecoveryPacket(
  input: BuildMilestoneRecoveryPacketInput,
): MilestoneRecoveryVerification {
  const missingItems: MilestoneMissingItemCode[] = [];
  const missingDetails: string[] = [];
  let dangerGrantLinesStripped = 0;

  const sanitizeTrack = (raw: string): string => {
    if (!raw) return '';
    const beforeLines = raw.split(/\r?\n/u);
    const afterLines = beforeLines.filter((line) => !containsDangerGrantLeak(line));
    dangerGrantLinesStripped += beforeLines.length - afterLines.length;
    return afterLines.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  };

  const milestoneId = input.milestoneId.trim();
  if (!milestoneId) {
    missingItems.push('missing_milestone_id');
    missingDetails.push('Milestone identifier is required before switching main orchestrator context.');
  }

  const sanitizedGoal = sanitizeTrack(input.newGoal);
  if (!sanitizedGoal) {
    missingItems.push('missing_new_goal');
    missingDetails.push('Explicit new milestone goal / user requirement is required.');
  }

  if (!input.checkpoint) {
    missingItems.push('missing_checkpoint');
    missingDetails.push('No persisted SessionCheckpoint exists for milestone recovery.');
  } else {
    const hasCoreContext = Boolean(
      input.checkpoint.contextSummary.trim() ||
        input.checkpoint.confirmedIntent?.trim() ||
        input.checkpoint.nextAction.trim(),
    );
    if (!hasCoreContext) {
      missingItems.push('incomplete_checkpoint');
      missingDetails.push(
        `Checkpoint v${input.checkpoint.version} is missing required contextSummary/confirmedIntent/nextAction fields.`,
      );
    }
  }

  if (input.originalHistoryMessageCount <= 0 && (input.completedTaskKeys?.length ?? 0) === 0) {
    missingItems.push('unreadable_original_history');
    missingDetails.push('Original session transcript/evidence is empty or unreadable.');
  }

  if (input.activeTaskKeys.length > 0) {
    missingItems.push('active_tasks_running');
    missingDetails.push(
      `Cannot switch milestone while task(s) are still active: ${input.activeTaskKeys.join(', ')}.`,
    );
  }

  if (input.waitingApprovalKeys.length > 0) {
    missingItems.push('pending_approvals_present');
    missingDetails.push(
      `Cannot switch milestone while human approval(s) are pending: ${input.waitingApprovalKeys.join(', ')}.`,
    );
  }

  if (input.gitBaseline.isGitRepo && input.gitBaseline.unreadableReason) {
    missingItems.push('unreadable_git_baseline');
    missingDetails.push(`Git baseline unreadable: ${input.gitBaseline.unreadableReason}`);
  }

  const unreadableArtifacts = input.artifactRefs.filter((a) => !a.readable);
  if (unreadableArtifacts.length > 0) {
    missingItems.push('unreadable_evidence_artifacts');
    missingDetails.push(
      `Referenced evidence artifact(s) are unreadable on disk: ${unreadableArtifacts.map((a) => a.path).join(', ')}.`,
    );
  }

  const stripPrefix = (value: string, prefixRe: RegExp): string => value.replace(prefixRe, '').trim();
  const formatTaggedConstraint = (prefix: string, prefixRe: RegExp, rawVal: string): string => {
    const clean = stripPrefix(rawVal, prefixRe);
    return clean ? `${prefix}: ${clean}` : '';
  };

  const rawConstraints: string[] = [];
  if (input.checkpoint?.confirmedIntent?.trim()) {
    rawConstraints.push(
      formatTaggedConstraint(
        'Confirmed Intent',
        /^(?:Confirmed Intent:\s*)+/iu,
        input.checkpoint.confirmedIntent,
      ),
    );
  }
  if (input.checkpoint?.criterion?.trim()) {
    rawConstraints.push(
      formatTaggedConstraint(
        'Acceptance Criterion',
        /^(?:Acceptance Criterion:\s*)+/iu,
        input.checkpoint.criterion,
      ),
    );
  }
  for (const d of input.checkpoint?.decisions ?? []) {
    rawConstraints.push(d);
  }
  for (const b of input.checkpoint?.blockers ?? []) {
    rawConstraints.push(formatTaggedConstraint('Blocker', /^(?:Blocker:\s*)+/iu, b));
  }
  for (const nc of input.newConstraints ?? []) {
    rawConstraints.push(
      formatTaggedConstraint('New Constraint', /^(?:New Constraint:\s*)+/iu, nc),
    );
  }

  const constraints = rawConstraints
    .map((c) => sanitizeTrack(c))
    .filter(Boolean)
    .filter((c, idx, arr) => arr.findIndex((x) => x.toLowerCase() === c.toLowerCase()) === idx);

  const postCheckpointUserRequests = (input.postCheckpointUserRequests ?? [])
    .map((u) => sanitizeTrack(u))
    .filter(Boolean)
    .filter((u, idx, arr) => arr.findIndex((x) => x.toLowerCase() === u.toLowerCase()) === idx);

  const openItems = input.openItems
    .map((o) => sanitizeTrack(o))
    .filter(Boolean)
    .filter((o, idx, arr) => arr.findIndex((x) => x.toLowerCase() === o.toLowerCase()) === idx);

  const sanitizedCriterion = input.checkpoint?.criterion
    ? sanitizeTrack(input.checkpoint.criterion)
    : '';
  const sanitizedSummary = input.checkpoint ? sanitizeTrack(input.checkpoint.contextSummary) : '';
  const sanitizedNextAction = input.checkpoint ? sanitizeTrack(input.checkpoint.nextAction) : '';

  const latestUserRequest =
    postCheckpointUserRequests.length > 0
      ? `${postCheckpointUserRequests.join('\n')}\n${sanitizedGoal}`.trim()
      : sanitizedGoal;

  const lines: string[] = [
    `# Milestone Recovery Packet: ${input.sessionCode} — ${input.sessionTitle} [${milestoneId || 'unspecified'}]`,
    `Original Session History: ${input.previousSessionId}${input.previousAcpSessionId ? ` (priorAcpSessionId=${input.previousAcpSessionId})` : ''} · messages=${input.originalHistoryMessageCount} (preserved & readable)`,
    ...(input.checkpoint
      ? [`Source Checkpoint: v${input.checkpoint.version} (stage=${input.checkpoint.stage}, at ${input.checkpoint.createdAt})`]
      : []),
    '',
    '## New Milestone Goal & Latest User Request',
    ...(postCheckpointUserRequests.length > 0
      ? [
          '### Latest User Instructions Since Checkpoint (Highest Priority)',
          ...postCheckpointUserRequests.map((u) => `- ${u}`),
          '',
          '### Milestone Goal',
        ]
      : []),
    sanitizedGoal || '(missing)',
  ];

  if (constraints.length > 0) {
    lines.push('', '## Confirmed Constraints & Decisions (No Prior Danger Grants)');
    for (const c of constraints) {
      lines.push(`- ${c}`);
    }
  }

  if (sanitizedSummary) {
    lines.push('', '## Prior Milestone Summary', sanitizedSummary);
  }

  if (openItems.length > 0) {
    lines.push('', '## Unresolved / Open Items');
    for (const item of openItems) {
      lines.push(`- ${item}`);
    }
  } else {
    lines.push('', '## Unresolved / Open Items', '- None');
  }

  lines.push('', '## Live Git Baseline');
  if (!input.gitBaseline.isGitRepo) {
    lines.push('- Non-Git workspace (verified by task evidence).');
  } else if (input.gitBaseline.unreadableReason) {
    lines.push(`- Unreadable Git baseline: ${input.gitBaseline.unreadableReason}`);
  } else {
    lines.push(
      `- Branch: ${input.gitBaseline.branch ?? 'detached'} | HEAD: ${input.gitBaseline.headSha ?? 'unknown'}`,
    );
    if (input.gitBaseline.parallelCommitsSinceCheckpoint.length > 0) {
      lines.push(
        `- Parallel Commits Since Checkpoint (${input.gitBaseline.parallelCommitsSinceCheckpoint.length}): ${input.gitBaseline.parallelCommitsSinceCheckpoint.join(' ; ')}`,
      );
    }
    if (input.gitBaseline.dirtyFiles.length > 0) {
      lines.push(`- Dirty Files: ${input.gitBaseline.dirtyFiles.slice(0, 12).join(', ')}`);
    }
    if (input.gitBaseline.untrackedFiles.length > 0) {
      lines.push(`- Untracked Files: ${input.gitBaseline.untrackedFiles.slice(0, 12).join(', ')}`);
    }
  }

  if (input.artifactRefs.length > 0) {
    lines.push('', '## Verified Evidence & Artifact References');
    for (const ref of input.artifactRefs) {
      const taskPart = ref.taskKey ? ` (from ${ref.taskKey} -> task_get_output({ taskRef: "${ref.taskKey}" }))` : '';
      const verPart = ref.readable
        ? `v=${ref.version ?? 'readable'}${ref.stale ? ', stale=true' : ''}`
        : `UNREADABLE: ${ref.reason ?? 'missing'}`;
      lines.push(`- ${ref.path} [${verPart}]${taskPart}`);
    }
  }

  if (sanitizedNextAction) {
    lines.push('', '## Next Action', sanitizedNextAction);
  }

  lines.push(
    '',
    '## Milestone Switch Safety Invariants',
    '- Do NOT automatically replay any tool calls executed before this milestone switch.',
    '- Prior temporary turn danger grants are revoked (0 inherited grants); obtain fresh explicit approval for any dangerous action.',
    '- Original session history remains preserved in SQLite and inspectable via `task_list` / `task_get_output`.',
  );

  return {
    ok: missingItems.length === 0,
    milestoneId,
    missingItems,
    missingDetails,
    ...(input.checkpoint ? { checkpointVersion: input.checkpoint.version } : {}),
    ...(sanitizedCriterion ? { checkpointCriterion: sanitizedCriterion } : {}),
    ...(sanitizedSummary ? { checkpointContextSummary: sanitizedSummary } : {}),
    goal: sanitizedGoal,
    latestUserRequest,
    postCheckpointUserRequests,
    constraints,
    openItems,
    artifactRefs: input.artifactRefs,
    gitBaseline: input.gitBaseline,
    previousSessionId: input.previousSessionId,
    ...(input.previousAcpSessionId ? { previousAcpSessionId: input.previousAcpSessionId } : {}),
    originalHistoryMessageCount: input.originalHistoryMessageCount,
    dangerGrantLinesStripped,
    recoveryPrompt: lines.join('\n'),
  };
}

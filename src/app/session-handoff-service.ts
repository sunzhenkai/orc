import crypto from 'node:crypto';
import {
  buildGitDeliveryQuickActions,
  formatRepoDeliveryLine,
  type GitDeliverySnapshot,
} from '../adapters/git/git-delivery-inspector.js';
import type { AgentExecutionPort } from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  DEFAULT_EFFICIENCY_FLAGS,
  resolveImmediateHandoffEnabled,
  resolveShortTaskFastPathEnabled,
  type EfficiencyFlags,
} from '../domain/efficiency-flags.js';
import {
  clipPreservingDeliverablesAndUsage,
  extractDeliverablesFromText,
  extractUsageSectionFromRawText,
  formatDeliverableBullet,
  isNoiseArtifact,
  mergeDeliverables,
  sanitizeArtifacts,
  splitTopLevelArtifactList,
} from '../domain/handoff-content.js';
import { isSingleBindingRoleId, type RoleId } from '../domain/roles.js';
import {
  buildSessionTaskTree,
  flattenActionableSessionTasks,
  summarizeSessionTasks,
} from '../domain/session-task-tree.js';
import {
  canTransitionWorkSession,
  formatWorkSessionPolicyCompact,
  normalizePostCompletionActions,
  parsePostCompletionActions,
  QUICK_ACTION_TURN_GRANTS,
  type QuickActionTurnGrant,
  type HandoffDistillDeliverable,
  type HandoffInterruptLevel,
  type PostCompletionActionKind,
  type SessionCheckpoint,
  type SessionHandoffDeliveryState,
  type SessionHandoffDispositionInput,
  type SessionHandoffOutcome,
  type SessionHandoffSummarySource,
  type SessionHandoffView,
  type SessionPlanStatus,
  type SessionQuickAction,
  type SessionQuickActionSource,
  type StructuredHandoffSummary,
  type SessionTask,
  type WorkSession,
  type WorkSessionPhaseGate,
  type WorkSessionPolicy,
  type WorkSessionStatus,
  type WorkSessionTransitionActor,
} from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { DeniedPermissionRecord } from './chat-service.js';
import type { CheckpointService } from './checkpoint-service.js';
import type { DecisionService } from './decision-service.js';
import type { PromptService } from './prompt-service.js';
import type { RoleService } from './role-service.js';
import type { DomainService } from './domain-service.js';
import type { WorkSessionService } from './work-session-service.js';
import { t } from '../i18n/index.js';

export const ORC_HANDOFF_SUMMARIZER_MARKER = '[orc:handoff-summarizer]';

const AUTO_SUMMARY_SINGLE_DISPLAY_RE =
  /^(?:自动总结后台会话汇报：|自动总结后台任务汇报：|Auto-summarize background (?:session|task) report:\s*)[A-Za-z0-9]+-\d+\s+\([\s\S]*\)$/u;
const AUTO_SUMMARY_BATCH_DISPLAY_RE =
  /^(?:自动合并总结\s+\d+\s+条后台(?:会话|任务)汇报：|Auto-summarize\s+\d+\s+background (?:session|task) reports:\s*)[A-Za-z0-9]+-\d+(?:,\s*[A-Za-z0-9]+-\d+)+$/u;

/**
 * Returns true when `text` is a synthetic auto-summary display prompt whose task code(s) and
 * title(s) are already displayed on the `You [code · title]` header line in the TUI feed.
 */
export function isAutoSummaryDisplayInput(text: string): boolean {
  const trimmed = text.trim();
  return (
    AUTO_SUMMARY_SINGLE_DISPLAY_RE.test(trimmed) ||
    AUTO_SUMMARY_BATCH_DISPLAY_RE.test(trimmed)
  );
}

const DEFAULT_DISTILL_TIMEOUT_MS = 25_000;
const SHORT_PLAIN_REPLY_LIMIT = 260;
const WAITING_SIMPLE_PLAIN_REPLY_LIMIT = 400;
export const SHORT_TASK_DONE_FASTPATH_REPLY_LIMIT = 1200;
export const SHORT_TASK_DONE_FASTPATH_MAX_TOOL_CALLS = 2;
const HANDOFF_DISTILL_REPLY_MAX_CHARS = 2500;
const HEURISTIC_MARKDOWN_MAX_CHARS = 2400;

const HANDOFF_ERROR_CUE_RE =
  /(?:\berror\b|\bexception\b|\bfailed\b|\bfailure\b|\bstack\s*trace\b|\btraceback\b|\bpanic\b|报错|失败|异常|堆栈)/iu;
const LOG_LINE_RE =
  /^(?:\[?\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}|\d{2}:\d{2}:\d{2}[.,]\d+|\[?(?:INFO|DEBUG|TRACE|WARN|WARNING|LOG|VERBOSE)\]?[\s:\]]|\s*at\s+\S+\s*\([^)]+:\d+:\d+\)|\s*(?:PASS|RUN|STDOUT|STDERR)\s+)/iu;
const LOG_FENCE_LANG_RE = /^(?:log|logs|txt|text|stdout|stderr|console|shell|bash|sh|output|)$/iu;

/**
 * Compresses verbose log blocks and enforces a tight character budget on raw replies
 * passed to handoff_distill so distillation stays fast and low-token while preserving
 * both the opening conclusion and closing options/artifacts.
 */
export function trimReplyForHandoffDistill(
  rawReply: string,
  maxChars = HANDOFF_DISTILL_REPLY_MAX_CHARS,
): string {
  const normalized = rawReply.replace(/\r\n/gu, '\n').trim();
  if (!normalized) return '';

  // 1. Compress verbose fenced log/output blocks
  let pruned = normalized.replace(/```([A-Za-z0-9_-]*)\n([\s\S]*?)```/gu, (full, lang: string, body: string) => {
    const lines = body.split('\n');
    const isLogLikeLang = LOG_FENCE_LANG_RE.test(lang.trim());
    if ((isLogLikeLang && lines.length >= 10) || body.length > 500) {
      const headCount = 3;
      const tailCount = 2;
      if (lines.length > headCount + tailCount + 2) {
        const omitted = lines.length - headCount - tailCount;
        return [
          `\`\`\`${lang}`,
          ...lines.slice(0, headCount),
          `... [已省略 ${omitted} 行冗余日志] ...`,
          ...lines.slice(-tailCount),
          '```',
        ].join('\n');
      }
    }
    return full;
  });

  // 2. Collapse contiguous runs of >= 6 timestamped/level-prefixed log or stack-trace lines
  const lines = pruned.split('\n');
  const outLines: string[] = [];
  let idx = 0;
  while (idx < lines.length) {
    if (LOG_LINE_RE.test(lines[idx]!)) {
      let end = idx + 1;
      while (end < lines.length && LOG_LINE_RE.test(lines[end]!)) {
        end += 1;
      }
      const runLen = end - idx;
      if (runLen >= 6) {
        const omitted = runLen - 4;
        outLines.push(
          lines[idx]!,
          lines[idx + 1]!,
          `... [已省略 ${omitted} 行冗余日志] ...`,
          lines[end - 2]!,
          lines[end - 1]!,
        );
      } else {
        for (let k = idx; k < end; k += 1) outLines.push(lines[k]!);
      }
      idx = end;
      continue;
    }
    outLines.push(lines[idx]!);
    idx += 1;
  }

  pruned = outLines.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  if (pruned.length <= maxChars) return pruned;

  // 3. Enforce budget while preserving opening conclusion, closing options/artifacts,
  //    AND any omitted middle deliverable URLs (MR/PR/Issue/http(s)) or Usage sections.
  return clipPreservingDeliverablesAndUsage(pruned, maxChars);
}

export interface SessionHandoffServiceOptions {
  readonly distillTimeoutMs?: number;
  readonly immediateHandoffGraceMs?: number;
  readonly decisions?: DecisionService;
  readonly roles?: RoleService;
  readonly prompts?: PromptService;
  readonly efficiencyFlags?: EfficiencyFlags;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly immediateHandoffEnabled?: boolean;
  readonly shortTaskFastPathEnabled?: boolean;
}

export type SessionHandoffEvent =
  | { readonly kind: 'created'; readonly handoff: SessionHandoffView }
  | { readonly kind: 'updated'; readonly domainId: string; readonly ids: readonly string[] }
  | {
      readonly kind: 'enriched';
      readonly domainId: string;
      readonly workSessionId: string;
      readonly handoffId: string;
      readonly handoffVersion: number;
      readonly handoff: SessionHandoffView;
    };

export interface RecordBackgroundFinishInput {
  readonly workSessionId: string;
  readonly turnOutcome: 'completed' | 'failed';
  readonly originSessionId?: string;
  readonly replyText?: string;
  readonly partialReplyText?: string;
  readonly progressSummary?: string;
  readonly directSummary?: string;
  readonly directArtifacts?: readonly string[];
  readonly gitDelivery?: GitDeliverySnapshot;
  readonly error?: string;
  readonly interruptedReason?: string;
  readonly deniedPermissions?: readonly DeniedPermissionRecord[];
  readonly toolCallCount?: number;
  readonly durationMs: number;
  readonly deliveryState?: SessionHandoffDeliveryState;
  readonly onDistillingStart?: () => void;
}

interface StructuredSummaryResult {
  readonly headline: string;
  readonly summaryMarkdown: string;
  readonly structuredSummary?: StructuredHandoffSummary;
  readonly artifacts: readonly string[];
  readonly followUpHint: string;
  readonly quickActions: readonly SessionQuickAction[];
  readonly summarySource: SessionHandoffSummarySource;
}

interface DistillAttemptResult {
  readonly result: StructuredSummaryResult | null;
  readonly failureReason?: 'timeout' | 'failed';
}

const MAX_CONTEXTUAL_REPLY_ACTIONS = 5;
const MAX_RAW_LLM_QUICK_ACTIONS = 8;
const QUICK_ACTION_LABEL_MAX_LEN = 22;

const RECOMMENDED_MARKER_RE =
  /(?:^\s*[\[(（]?\s*(?:recommended|推荐)\s*[\])）]?\s*[:：-]?\s*|\s*[\[(（]\s*(?:recommended|推荐)\s*[\])）]\s*$)/iu;
const GENERIC_PLACEHOLDER_LABEL_RE =
  /^(?:其他|自定义|手动输入|自行补充|自行输入|无|暂无|忽略|跳过|不用了|算了|暂不处理|先不处理|稍后再说|无操作|none|other|custom|skip|ignore|later)(?:[（(][^）)]*[）)])?$/iu;
const NUMBERED_FALLBACK_LABEL_RE = /^(?:选项|option)\s*\d+$/iu;
const TEMPLATE_SLOT_RE =
  /(?:[:：]\s*(?:…|\.{2,}|_+|<[^>]*>|\[[^\]]*\])?\s*$|(?:…|\.{3,})\s*$|<[^>\n]{1,24}(?:填写|输入|路径|内容|placeholder|todo)[^>\n]{0,12}>|\[(?:请填写|待填写|在此输入|your\s+[^\]]+)\]|_{3,})/iu;
const PASSIVE_NOOP_RE =
  /(?:暂不|先不|先别|不要|不用|无需|保持现状|保留现状|保留原样|保留本地|保留工作区|保留分支|先不动|先留着|稍后再|直接结束|本轮(?:关闭|结束)|任务结束|标记?已读|直接验收完成|not\s+now|keep\s+as\s+is|do\s+nothing|leave\s+as\s+is|no\s+action)/iu;
const NEGATED_OR_PASSIVE_CLAUSE_RE =
  /(?:(?:暂不|先不|先别|不要|不用|无需|暂缓|暂时不做|不做|不清理|不删除|不提交|不推送)[^，,；;。！？!?\n]*|保留(?:本地|工作区|现状|原样|分支)(?:提交|改动|代码|状态)?|已(?:构建|提交|推送|完成|修改|清理|删除|确认|验证))/gu;
const ACTIONABLE_VERB_RE =
  /(?:commit|push|merge|rebase|build|test|lint|deploy|sync|clean|提交|推送|拉取|清理|删除|修复|修改|重构|实现|落地|落位|执行|运行|构建|发布|发版|部署|测试|重试|继续|批准|授权|创建|合并|回滚|评估|分析|排查|检查|查看|看下|给我看|说明|输出|拆分|规划|处理|操作|添加|新增|补充|补齐|配置|绑定|签发|切换|启用|禁用|手动|手工|人工)/iu;
const STRUCTURED_QUICK_ACTIONS_FENCE_RE =
  /```orc-quick-actions\s*\n([\s\S]*?)```/giu;
const STRUCTURED_QUICK_ACTIONS_COMMENT_RE =
  /<!--\s*orc-quick-actions:\s*(\[[\s\S]*?\])\s*-->/giu;

/**
 * Returns true when a contextual reply action is a low-value placeholder
 * (empty, generic fallback label, fill-in-the-blank template, or pure no-op without
 * any concrete agent action verb).
 */
export function isPlaceholderQuickReplyAction(action: {
  readonly label?: string;
  readonly prompt?: string;
  readonly description?: string;
}): boolean {
  const rawLabel = stripMarkdownNoise(action.label ?? '')
    .replace(RECOMMENDED_MARKER_RE, '')
    .trim();
  const rawPrompt = (action.prompt ?? '')
    .replace(/^\s*(?:\[\d+\]|选\s*\d+\s*[:：]?)\s*/u, '')
    .trim();
  const cleanPrompt = stripMarkdownNoise(rawPrompt);

  if (!rawLabel || !cleanPrompt) return true;
  if (GENERIC_PLACEHOLDER_LABEL_RE.test(rawLabel)) return true;
  if (NUMBERED_FALLBACK_LABEL_RE.test(rawLabel) && NUMBERED_FALLBACK_LABEL_RE.test(cleanPrompt)) {
    return true;
  }
  if (TEMPLATE_SLOT_RE.test(rawPrompt)) return true;
  if (PASSIVE_NOOP_RE.test(cleanPrompt) || PASSIVE_NOOP_RE.test(rawLabel)) {
    const remaining = cleanPrompt.replace(NEGATED_OR_PASSIVE_CLAUSE_RE, ' ').trim();
    if (!remaining || !ACTIONABLE_VERB_RE.test(remaining)) {
      return true;
    }
  }
  return false;
}

const KEEP_LOCAL_COMPLETE_RE =
  /(?:暂不推送|先不推送|不推送|保留本地|仅保留本地|仅结束等待|结束等待|暂不发布|不发布|keep\s+local|don'?t\s+push|do\s+not\s+push|no\s+push)/iu;
const KEEP_LOCAL_STRIP_RE =
  /(?:(?:暂不|先不|先别|不要|不用|无需|暂缓|暂时不做|不做|不清理|不删除|不提交|不推送|不发布)[^，,；;。！？!?\n]*|仅?保留(?:本地|工作区|现状|原样|分支)(?:提交|改动|代码|状态)?|仅?结束(?:等待|本轮|会话)|直接(?:验收)?完成|标记?(?:完成|已读)|keep\s+local(?:ly)?|don'?t\s+push|do\s+not\s+push|no\s+push)/giu;
const GIT_PUSH_INTENT_RE = /(?:推送|push)/iu;
const GIT_PUSH_NEGATED_RE = /(?:暂不推送|先不推送|不推送|不要推送|无需推送|don'?t\s+push|do\s+not\s+push|no\s+push)/iu;

/**
 * Returns true when an action occupies a contextual `$1/$2/$3` disposition slot
 * (`reply`, `local_delivery`, or promoted contextual `complete`).
 */
export function isContextualQuickAction(action: SessionQuickAction): boolean {
  return (
    action.kind === 'reply' ||
    action.kind === 'local_delivery' ||
    Boolean(action.contextual)
  );
}

/**
 * Returns true when a contextual choice represents a pure keep-local / close-without-push
 * action ("暂不推送 / 保留本地 / 不推送 / 仅结束等待") with no remaining actionable agent work,
 * eligible for promotion to zero-LLM `kind: 'complete'` with `contextual: true`.
 */
export function isKeepLocalCompleteChoice(action: {
  readonly label?: string;
  readonly prompt?: string;
  readonly description?: string;
}): boolean {
  const cleanLabel = cleanQuickActionLabelText(action.label ?? '');
  const cleanPrompt = stripMarkdownNoise(
    (action.prompt ?? '').replace(/^\s*(?:\[\d+\]|选\s*\d+\s*[:：]?)\s*/u, '').trim(),
  );
  if (!cleanLabel) return false;
  const combined = `${cleanLabel} ${cleanPrompt}`.trim();
  if (!KEEP_LOCAL_COMPLETE_RE.test(combined)) return false;
  const remainingPrompt = cleanPrompt.replace(KEEP_LOCAL_STRIP_RE, ' ').trim();
  const remainingLabel = cleanLabel.replace(KEEP_LOCAL_STRIP_RE, ' ').trim();
  const inspectOrDiffRe = /(?:先看|展示|\bdiff\b|\bstatus\b)/iu;
  if (
    ACTIONABLE_VERB_RE.test(remainingPrompt) ||
    ACTIONABLE_VERB_RE.test(remainingLabel) ||
    inspectOrDiffRe.test(remainingPrompt) ||
    inspectOrDiffRe.test(remainingLabel)
  ) {
    return false;
  }
  return true;
}

interface SanitizedReplyCandidate {
  readonly kind: 'reply' | 'local_delivery' | 'complete';
  readonly rawLabel: string;
  label: string;
  readonly rawPrompt: string;
  readonly prompt?: string;
  readonly description?: string;
  readonly recommended?: boolean;
  readonly turnGrants?: readonly QuickActionTurnGrant[];
  readonly autoWrap?: boolean;
  readonly source?: SessionQuickActionSource;
  readonly contextual?: boolean;
  readonly directDelivery?: SessionQuickAction['directDelivery'];
}

function cleanQuickActionLabelText(raw: string): string {
  return stripMarkdownNoise(raw)
    .replace(RECOMMENDED_MARKER_RE, '')
    .replace(/^[-:：—–\s]+/u, '')
    .trim();
}

function trimQuickActionLabel(raw: string, maxLen = QUICK_ACTION_LABEL_MAX_LEN): string {
  const clean = cleanQuickActionLabelText(raw);
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  const lead = clean.split(/[（(，；;]|——| — /u)[0]?.trim() || '';
  if (lead.length >= 4 && lead.length <= maxLen) {
    return lead;
  }
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function disambiguateContextualReplyLabels(
  candidates: SanitizedReplyCandidate[],
  maxLen = QUICK_ACTION_LABEL_MAX_LEN,
): void {
  const groups = new Map<string, SanitizedReplyCandidate[]>();
  for (const cand of candidates) {
    const key = cand.label.toLowerCase();
    const list = groups.get(key) ?? [];
    list.push(cand);
    groups.set(key, list);
  }

  for (const group of groups.values()) {
    if (group.length <= 1) continue;
    const rawLabels = group.map((g) => g.rawLabel);
    const allLabelsIdentical = rawLabels.every((s) => s === rawLabels[0]);
    const sources = allLabelsIdentical
      ? group.map((g) =>
          stripMarkdownNoise(g.rawPrompt)
            .replace(/^\s*(?:\[\d+\]|(?:选|选项|方案|Option\s*)\s*\d+\s*[:：.)、-]?)\s*/iu, '')
            .trim(),
        )
      : rawLabels;
    let prefixLen = 0;
    const minLen = Math.min(...sources.map((s) => s.length));
    while (prefixLen < minLen && sources.every((s) => s[prefixLen] === sources[0]![prefixLen])) {
      prefixLen += 1;
    }
    // Preserve meaningful option qualifiers (e.g. `方案 A` / `选项 1` / `Option A`) when
    // stripping a shared leading verb like `按方案 ` would otherwise leave a bare letter `A`.
    const sharedPrefix = sources[0]!.slice(0, prefixLen);
    const keepQualifierMatch = /(方案|选项|路径|策略|方式|版本|Option|Plan|Choice)\s*$/iu.exec(
      sharedPrefix,
    );
    if (keepQualifierMatch && keepQualifierMatch.index !== undefined) {
      prefixLen = keepQualifierMatch.index;
    }

    const used = new Set<string>();
    group.forEach((cand, idx) => {
      const src = sources[idx]!;
      let nextLabel: string;
      if (allLabelsIdentical && src.length <= maxLen && src.length > 0) {
        nextLabel = src;
      } else {
        const tail = src
          .slice(prefixLen)
          .replace(/^[\s，,；;：:。！？!?（(\[—–\-/、·|]+/u, '')
          .trim();
        nextLabel = tail ? trimQuickActionLabel(tail, maxLen) : cand.label;
      }
      if (!nextLabel || used.has(nextLabel.toLowerCase())) {
        const suffix = ` (${idx + 1})`;
        const base = trimQuickActionLabel(cand.label, Math.max(1, maxLen - suffix.length));
        nextLabel = `${base}${suffix}`;
      }
      cand.label = nextLabel;
      used.add(nextLabel.toLowerCase());
    });
  }
}

function sanitizeContextualReplyActions(
  replies: readonly SessionQuickAction[],
  maxCount = MAX_CONTEXTUAL_REPLY_ACTIONS,
  options?: { readonly promoteKeepLocalToComplete?: boolean },
): SessionQuickAction[] {
  const candidates: SanitizedReplyCandidate[] = [];
  const seenKeys = new Set<string>();
  const promoteKeepLocal = Boolean(options?.promoteKeepLocalToComplete);

  for (const item of replies) {
    if (candidates.length >= maxCount) break;
    const rawLabel = cleanQuickActionLabelText(item.label);
    const label = trimQuickActionLabel(rawLabel, QUICK_ACTION_LABEL_MAX_LEN);
    if (!label) continue;

    if (item.kind === 'local_delivery') {
      const repoKey = (item.directDelivery?.repoPaths ?? []).join(',');
      const key = `local_delivery:${label.toLowerCase()}:${Boolean(item.autoWrap ?? item.directDelivery?.autoWrap)}:${repoKey}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const rawPrompt = (item.prompt ?? '').trim();
      candidates.push({
        kind: 'local_delivery',
        rawLabel,
        label,
        rawPrompt,
        ...(rawPrompt ? { prompt: clipText(rawPrompt, 360) } : {}),
        ...(item.description?.trim() ? { description: clipText(item.description.trim(), 88) } : {}),
        ...(item.recommended ? { recommended: true } : {}),
        ...(item.turnGrants && item.turnGrants.length > 0 ? { turnGrants: item.turnGrants } : {}),
        ...(item.autoWrap !== undefined ? { autoWrap: item.autoWrap } : {}),
        ...(item.source ? { source: item.source } : {}),
        contextual: true,
        ...(item.directDelivery ? { directDelivery: item.directDelivery } : {}),
      });
      continue;
    }

    if (item.kind === 'complete' && item.contextual) {
      const key = `complete:${label.toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      candidates.push({
        kind: 'complete',
        rawLabel,
        label,
        rawPrompt: '',
        ...(item.description?.trim() ? { description: clipText(item.description.trim(), 88) } : {}),
        ...(item.recommended ? { recommended: true } : {}),
        ...(item.source ? { source: item.source } : {}),
        contextual: true,
      });
      continue;
    }

    if (item.kind !== 'reply') continue;
    const rawPrompt = (item.prompt ?? '').trim();
    if (!rawPrompt) continue;

    if (
      promoteKeepLocal &&
      isKeepLocalCompleteChoice({
        label,
        prompt: rawPrompt,
        ...(item.description ? { description: item.description } : {}),
      })
    ) {
      const key = `complete:${label.toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      candidates.push({
        kind: 'complete',
        rawLabel,
        label,
        rawPrompt: '',
        description: clipText(
          item.description?.trim() || '直接验收完成并结束等待，本地提交保留不推送（不唤醒 LLM）',
          88,
        ),
        ...(item.recommended ? { recommended: true } : {}),
        ...(item.source ? { source: item.source } : {}),
        contextual: true,
      });
      continue;
    }

    if (
      isPlaceholderQuickReplyAction({
        label,
        prompt: rawPrompt,
        ...(item.description ? { description: item.description } : {}),
      })
    ) {
      continue;
    }
    const key = `reply:${rawPrompt.toLowerCase()}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    candidates.push({
      kind: 'reply',
      rawLabel,
      label,
      rawPrompt,
      prompt: clipText(rawPrompt, 360),
      ...(item.description?.trim() ? { description: clipText(item.description.trim(), 88) } : {}),
      ...(item.recommended ? { recommended: true } : {}),
      ...(item.turnGrants && item.turnGrants.length > 0 ? { turnGrants: item.turnGrants } : {}),
      ...(item.autoWrap !== undefined ? { autoWrap: item.autoWrap } : {}),
      ...(item.source ? { source: item.source } : {}),
    });
  }

  disambiguateContextualReplyLabels(candidates, QUICK_ACTION_LABEL_MAX_LEN);

  return candidates.map((entry, idx) => ({
    id: String(idx + 1),
    label: entry.label,
    kind: entry.kind,
    ...(entry.prompt !== undefined ? { prompt: entry.prompt } : {}),
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.recommended ? { recommended: true } : {}),
    ...(entry.turnGrants && entry.turnGrants.length > 0 ? { turnGrants: entry.turnGrants } : {}),
    ...(entry.autoWrap !== undefined ? { autoWrap: entry.autoWrap } : {}),
    ...(entry.source ? { source: entry.source } : {}),
    ...(entry.contextual ? { contextual: true } : {}),
    ...(entry.directDelivery ? { directDelivery: entry.directDelivery } : {}),
  }));
}

function normalizeContextualReplyActions(
  rawActions: readonly {
    readonly label: string;
    readonly prompt: string;
    readonly description?: string;
    readonly recommended?: boolean;
    readonly turnGrants?: readonly QuickActionTurnGrant[];
    readonly autoWrap?: boolean;
    readonly source?: SessionQuickActionSource;
  }[],
  defaultSource?: SessionQuickActionSource,
  options?: { readonly promoteKeepLocalToComplete?: boolean },
): SessionQuickAction[] {
  const candidates: SessionQuickAction[] = [];
  for (const item of rawActions) {
    const prompt = item.prompt.trim();
    const label = cleanQuickActionLabelText(item.label);
    if (!prompt || !label) continue;
    const source = item.source ?? defaultSource;
    candidates.push({
      id: String(candidates.length + 1),
      label,
      kind: 'reply',
      prompt,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      ...(item.recommended ? { recommended: true } : {}),
      ...(item.turnGrants && item.turnGrants.length > 0 ? { turnGrants: item.turnGrants } : {}),
      ...(item.autoWrap !== undefined ? { autoWrap: item.autoWrap } : {}),
      ...(source ? { source } : {}),
    });
  }
  return sanitizeContextualReplyActions(candidates, MAX_CONTEXTUAL_REPLY_ACTIONS, options);
}

/**
 * Extracts explicit structured quick actions from a fenced ```` ```orc-quick-actions ````
 * JSON block or `<!-- orc-quick-actions: [...] -->` comment. Preferred over free-text parsing.
 */
export function extractStructuredQuickActionsBlock(
  rawText?: string,
  options?: { readonly promoteKeepLocalToComplete?: boolean },
): SessionQuickAction[] {
  if (!rawText || !rawText.trim()) return [];
  const payloads: string[] = [];
  for (const re of [STRUCTURED_QUICK_ACTIONS_FENCE_RE, STRUCTURED_QUICK_ACTIONS_COMMENT_RE]) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(rawText)) !== null) {
      if (match[1]?.trim()) payloads.push(match[1].trim());
    }
  }
  const validGrants = new Set<string>(QUICK_ACTION_TURN_GRANTS);
  for (let i = payloads.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(payloads[i]!) as unknown;
      if (!Array.isArray(parsed)) continue;
      const normalized = parsed
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => {
          const turnGrants = Array.isArray(item['turnGrants'])
            ? item['turnGrants'].filter(
                (g): g is QuickActionTurnGrant => typeof g === 'string' && validGrants.has(g),
              )
            : [];
          return {
            label: typeof item['label'] === 'string' ? item['label'] : '',
            prompt: typeof item['prompt'] === 'string' ? item['prompt'] : '',
            ...(typeof item['description'] === 'string' ? { description: item['description'] } : {}),
            ...(item['recommended'] === true ? { recommended: true } : {}),
            ...(turnGrants.length > 0 ? { turnGrants } : {}),
            ...(typeof item['autoWrap'] === 'boolean' ? { autoWrap: item['autoWrap'] } : {}),
          };
        })
        .filter((item) => item.label.trim() && item.prompt.trim());
      const actions = normalizeContextualReplyActions(normalized, 'structured_block', options);
      if (actions.length > 0) return actions;
    } catch {
      // Ignore malformed JSON blocks and continue
    }
  }
  return [];
}

/**
 * Extracts explicit structured reply quick actions ONLY from a machine-readable
 * ```` ```orc-quick-actions ```` JSON fence or `<!-- orc-quick-actions: [...] -->` comment.
 * Never guesses options from free-text Markdown lists (e.g. `[1]`, `` `[1]` ``, `1.`).
 */
export function extractReplyQuickActionsFromText(rawText?: string): SessionQuickAction[] {
  return extractStructuredQuickActionsBlock(rawText);
}

const GIT_DELIVERY_MENTION_RE =
  /(?:未提交|尚未提交|未\s*commit|尚未\s*commit|未推送|尚未推送|未\s*push|尚未\s*push|未合入|尚未合入|未合并|uncommitted|unpushed|unmerged|dirty|worktree)/iu;
const PENDING_GIT_DELIVERY_INTERRUPT_RE =
  /(?:未提交|尚未提交|未\s*commit|尚未\s*commit|未推送|尚未推送|未\s*push|尚未\s*push|未合入|尚未合入|未合并|待提交|待推送|待合入|uncommitted|unpushed|unmerged|\bdirty\b|Git\s*交付状态（实测）)/iu;
const GIT_DELIVERY_ACTION_RE =
  /(?:commit|push|merge|rebase|diff|提交|推送|合入|合并|发版|发布|部署|清理\s*worktree)/iu;

export const DEFAULT_HANDOFF_LEAD_MAX_CHARS = 450;
const HANDOFF_LEAD_DETAIL_HINT = '（完整详情见 Ctrl+N 或 session_get_result）';
const STRUCTURED_SECTION_HEADER_RE =
  /^\*\*(结论|交付产物|交付物|处置方案|Usage|关键产出|需关注与下一步|Conclusion|Deliverables?|Dispositions?|Key Outputs?|Next(?: Steps?)?)\*\*\s*[：:]/iu;
const DISPOSITION_RECOMMENDED_TAG_RE = /(?:推荐|recommended)/iu;
const DISPOSITION_CHOICE_TAG_RE =
  /(?:推荐|recommended|可选|optional|备选|建议|二选一|三选一|选一|优先|待拍板|待选择|待确认|待决定)/iu;
const GENERIC_DISPOSITION_TARGET_RE =
  /^(?:修复方向|修复方案|处理方向|处理方案|处置方向|处置方案|方案|选项|建议|下一步|option|choice|approach|plan)(?:\s*(?:\[\d+\]|\d+))?$/iu;

/**
 * Converts structured dispositions into contextual `reply` quick actions.
 * Accepts >=2 selectable items with choice/recommendation signals, or 1 explicitly recommended item.
 */
export function extractReplyQuickActionsFromDispositions(
  dispositions: readonly HandoffDispositionItem[],
  options?: { readonly promoteKeepLocalToComplete?: boolean },
): SessionQuickAction[] {
  const validItems = dispositions.filter(
    (d) => d.action.trim().length > 0 && !isPlaceholderSummaryText(d.action),
  );
  if (validItems.length === 0) return [];

  const analyzed = validItems.map((item) => {
    const cleanTag = item.tag?.replace(/^[\[【（(]+|[\]】）)]+$/gu, '').trim() ?? '';
    const recommended =
      Boolean(cleanTag && DISPOSITION_RECOMMENDED_TAG_RE.test(cleanTag)) ||
      RECOMMENDED_MARKER_RE.test(item.action);
    const hasChoiceSignal =
      recommended ||
      Boolean(cleanTag && DISPOSITION_CHOICE_TAG_RE.test(cleanTag)) ||
      /^\[\d\]/u.test(item.action.trim());
    return { item, recommended, hasChoiceSignal };
  });

  const selectable =
    analyzed.length === 1
      ? analyzed[0]!.recommended
        ? analyzed
        : []
      : analyzed.some((a) => a.hasChoiceSignal)
        ? analyzed
        : [];

  if (selectable.length === 0) return [];

  const actions: SessionQuickAction[] = selectable.map((entry, idx) => {
    const cleanAction = stripMarkdownNoise(entry.item.action)
      .replace(RECOMMENDED_MARKER_RE, '')
      .replace(/^\[\d\]\s*/u, '')
      .replace(/^(?:方案|选项|option)\s*\d*\s*[:：]\s*/iu, '')
      .trim();
    const rawTarget = entry.item.target
      ? stripMarkdownNoise(entry.item.target)
          .replace(RECOMMENDED_MARKER_RE, '')
          .replace(/^(?:\[\d+\]|[①②③④⑤⑥⑦⑧⑨⑩])\s*/u, '')
          .trim()
      : '';
    const target = rawTarget && !GENERIC_DISPOSITION_TARGET_RE.test(rawTarget) ? rawTarget : '';
    const label = cleanQuickActionLabelText(target || cleanAction);
    const prompt = target && !cleanAction.includes(target) ? `${target}：${cleanAction}` : cleanAction;
    return {
      id: String(idx + 1),
      label,
      kind: 'reply',
      prompt,
      description: clipText(entry.item.reason?.trim() || cleanAction, 88),
      ...(entry.recommended ? { recommended: true } : {}),
      source: 'llm',
    };
  });

  return sanitizeContextualReplyActions(actions, MAX_CONTEXTUAL_REPLY_ACTIONS, options);
}

/**
 * Legacy export retained for API compatibility: no longer regex-parses free-text Markdown
 * `**处置方案**：` bullets. Only returns explicit structured `orc-quick-actions` blocks if present.
 */
export function extractReplyQuickActionsFromDispositionSection(
  summaryMarkdown?: string,
): SessionQuickAction[] {
  return extractStructuredQuickActionsBlock(summaryMarkdown);
}


/**
 * Classifies a persisted SessionHandoff into Outbox interrupt tiers:
 * - `L0`: internal silent self-heal (never generates a handoff record)
 * - `L1`: passive awareness — pure completed state (`done`) without contextual reply choices
 *   or pending uncommitted/unpushed/unmerged Git delivery clues
 * - `L2`: attention / decision required — failed, blocked, awaiting_action, draft plan,
 *   contextual reply choices, or pending Git delivery clues
 */
export function classifyHandoffInterruptLevel(
  handoff: SessionHandoffView,
): HandoffInterruptLevel {
  if (handoff.outcome === 'failed' || handoff.outcome === 'blocked') {
    return 'L2';
  }
  if (isHandoffDraftPlanPending(handoff) || isHandoffPlanApprovalPending(handoff)) {
    return 'L2';
  }
  const isDone = handoff.outcome === 'done' || handoff.currentSessionStatus === 'done';
  if (!isDone) {
    return 'L2';
  }
  const effectiveActions = resolveEffectiveQuickActions(handoff);
  if (effectiveActions.some((a) => a.kind === 'reply' || a.kind === 'local_delivery')) {
    return 'L2';
  }
  const deliveryCheckText = [
    handoff.headline,
    handoff.summaryMarkdown,
    handoff.followUpHint ?? '',
  ].join('\n');
  if (PENDING_GIT_DELIVERY_INTERRUPT_RE.test(deliveryCheckText)) {
    return 'L2';
  }
  return 'L1';
}

function trimLeadTextAtBoundary(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, Math.max(0, maxChars));

  const slice = trimmed.slice(0, maxChars);
  const minPos = Math.floor(maxChars * 0.45);
  let bestCut = -1;
  for (let i = slice.length - 1; i >= minPos; i -= 1) {
    const ch = slice[i]!;
    if ('。！？!?\n'.includes(ch)) {
      bestCut = i + 1;
      break;
    }
    if (ch === '.' && (i + 1 === slice.length || /\s/u.test(slice[i + 1]!))) {
      bestCut = i + 1;
      break;
    }
  }
  if (bestCut >= minPos) {
    return slice.slice(0, bestCut).trimEnd();
  }
  for (let i = slice.length - 1; i >= minPos; i -= 1) {
    const ch = slice[i]!;
    if ('；;，, '.includes(ch)) {
      bestCut = i;
      break;
    }
  }
  if (bestCut >= minPos) {
    return slice.slice(0, bestCut).trimEnd();
  }
  return slice.trimEnd();
}

function finalizeLeadWithDetailHint(
  body: string,
  maxChars: number,
  truncatedOrOmitted: boolean,
): string {
  const cleanBody = body.trim();
  if (!truncatedOrOmitted) {
    return cleanBody.length <= maxChars ? cleanBody : trimLeadTextAtBoundary(cleanBody, maxChars);
  }
  const ellipsis = cleanBody.endsWith('…') || cleanBody.endsWith('...') ? '' : '…';
  const compactSuffix = `${ellipsis}${HANDOFF_LEAD_DETAIL_HINT}`;
  if (compactSuffix.length >= maxChars) {
    return trimLeadTextAtBoundary(cleanBody, maxChars);
  }
  const cleanJoiner = /[。！？!?]$/u.test(cleanBody)
    ? `\n${HANDOFF_LEAD_DETAIL_HINT}`
    : compactSuffix;
  if (cleanBody.length + cleanJoiner.length <= maxChars) {
    return `${cleanBody}${cleanJoiner}`;
  }
  if (cleanBody.length + compactSuffix.length <= maxChars) {
    return `${cleanBody}${compactSuffix}`;
  }
  const budget = maxChars - compactSuffix.length;
  const clipped = trimLeadTextAtBoundary(cleanBody, budget).replace(/[，,；;、:：\s]+$/u, '');
  const clippedEllipsis = clipped.endsWith('…') || clipped.endsWith('...') ? '' : '…';
  const result = `${clipped}${clippedEllipsis}${HANDOFF_LEAD_DETAIL_HINT}`;
  return result.length <= maxChars ? result : result.slice(0, maxChars);
}

/**
 * Extracts a conclusion-first lead paragraph (default ≤450 chars) for injecting a handoff
 * into Main without bloating tokens, while leaving full `summaryMarkdown` intact on the
 * SessionHandoff record for Ctrl+N inspection and `session_get_result`.
 */
export function extractHandoffLeadParagraph(
  handoff: Pick<SessionHandoffView, 'headline' | 'summaryMarkdown'> & {
    readonly followUpHint?: string;
  },
  maxChars = DEFAULT_HANDOFF_LEAD_MAX_CHARS,
): string {
  const limit = Math.max(20, Math.floor(maxChars));
  const summary = (handoff.summaryMarkdown ?? '').replace(/\r\n/gu, '\n').trim();
  const headline = (handoff.headline ?? '').trim();

  if (!summary) {
    if (!headline) return '';
    return headline.length <= limit
      ? headline
      : finalizeLeadWithDetailHint(headline, limit, true);
  }

  if (summary.length <= limit) {
    return summary;
  }

  // Parse structured sections produced by formatStructuredMarkdown()
  const lines = summary.split('\n');
  const sections: Array<{ readonly key: string; readonly lines: string[] }> = [];
  for (const line of lines) {
    const match = STRUCTURED_SECTION_HEADER_RE.exec(line.trim());
    if (match?.[1]) {
      sections.push({ key: match[1].toLowerCase(), lines: [line] });
    } else if (sections.length > 0) {
      sections[sections.length - 1]!.lines.push(line);
    }
  }

  if (sections.length > 0) {
    const conclusion = sections.find((s) => s.key === '结论')?.lines.join('\n').trim();
    const nextStep = sections.find((s) => s.key === '需关注与下一步')?.lines.join('\n').trim();
    const hasOtherSections = sections.some(
      (s) => s.key !== '结论' && s.key !== '需关注与下一步',
    );

    if (conclusion && nextStep) {
      const combined = `${conclusion}\n\n${nextStep}`;
      if (!hasOtherSections && combined.length <= limit) {
        return combined;
      }
      if (combined.length <= limit) {
        const hintLine = `\n${HANDOFF_LEAD_DETAIL_HINT}`;
        if (combined.length + hintLine.length <= limit) {
          return `${combined}${hintLine}`;
        }
      }
      // Trim conclusion first while preserving nextStep and detail hint within budget
      const hintReserve = HANDOFF_LEAD_DETAIL_HINT.length + 2;
      const available = Math.max(20, limit - hintReserve);
      const maxNextChars = Math.max(24, Math.floor(available * 0.45));
      const trimmedNext =
        nextStep.length <= maxNextChars
          ? nextStep
          : `${trimLeadTextAtBoundary(nextStep, maxNextChars - 1)}…`;
      const conclusionBudget = Math.max(16, available - trimmedNext.length - 3);
      const trimmedConclusion =
        conclusion.length <= conclusionBudget
          ? conclusion
          : `${trimLeadTextAtBoundary(conclusion, conclusionBudget - 1).replace(/[，,；;、:：\s]+$/u, '')}…`;
      const merged = `${trimmedConclusion}\n\n${trimmedNext}\n${HANDOFF_LEAD_DETAIL_HINT}`;
      return merged.length <= limit ? merged : finalizeLeadWithDetailHint(`${trimmedConclusion}\n\n${trimmedNext}`, limit, true);
    }

    const single = conclusion ?? nextStep;
    if (single) {
      if (!hasOtherSections && single.length <= limit) {
        return single;
      }
      return finalizeLeadWithDetailHint(single, limit, hasOtherSections || single.length > limit);
    }
  }

  // Unstructured summary: take first paragraph (or headline fallback)
  const paragraphs = summary
    .split(/\n{2,}/u)
    .map((p) => p.trim())
    .filter(Boolean);
  const firstPara = paragraphs[0] || headline;
  const hasMoreParagraphs = paragraphs.length > 1;
  if (!hasMoreParagraphs && firstPara.length <= limit) {
    return firstPara;
  }
  return finalizeLeadWithDetailHint(firstPara, limit, hasMoreParagraphs || firstPara.length > limit);
}

function mentionsPendingGitDelivery(text?: string): boolean {
  return Boolean(text && GIT_DELIVERY_MENTION_RE.test(text));
}

function mergeGitDeliveryQuickActions(
  existing: readonly SessionQuickAction[],
  gitDelivery?: GitDeliverySnapshot,
  options?: {
    readonly allowAppendWithExistingReplies?: boolean;
    readonly promoteKeepLocalToComplete?: boolean;
  },
): SessionQuickAction[] {
  const sanitizedExisting = sanitizeContextualReplyActions(
    existing,
    MAX_CONTEXTUAL_REPLY_ACTIONS,
    {
      ...(options?.promoteKeepLocalToComplete ? { promoteKeepLocalToComplete: true } : {}),
    },
  );
  if (!gitDelivery?.hasPendingDelivery) {
    return sanitizedExisting;
  }
  const deliveryActions = buildGitDeliveryQuickActions(gitDelivery);
  if (deliveryActions.length === 0) {
    return sanitizedExisting;
  }

  const isGitDeliveryOrKeepLocal = (a: SessionQuickAction): boolean =>
    a.source === 'git_delivery' ||
    a.kind === 'local_delivery' ||
    (a.kind === 'complete' && Boolean(a.contextual)) ||
    GIT_DELIVERY_ACTION_RE.test(`${a.label} ${a.prompt ?? ''} ${a.description ?? ''}`) ||
    isKeepLocalCompleteChoice(a);

  const hasDirectDelivery = deliveryActions.some((a) => a.kind === 'local_delivery');
  const existingAllDeliveryRelated =
    sanitizedExisting.length > 0 && sanitizedExisting.every(isGitDeliveryOrKeepLocal);

  // For clean unpushed repos where authoritative `local_delivery` actions exist,
  // never let LLM distillation downgrade them to plain `kind: 'reply'` actions.
  if (hasDirectDelivery && (sanitizedExisting.length === 0 || existingAllDeliveryRelated)) {
    return sanitizeContextualReplyActions(deliveryActions, MAX_CONTEXTUAL_REPLY_ACTIONS);
  }

  // When non-delivery business choices are already present on a non-done turn, never let
  // Git delivery buttons hijack or pollute the decision slots.
  if (sanitizedExisting.length > 0 && !options?.allowAppendWithExistingReplies) {
    // If existing actions are LLM-distilled git-delivery replies that dropped turnGrants,
    // restore authoritative git_push grant on matching push actions.
    if (
      existingAllDeliveryRelated &&
      deliveryActions.some((a) => a.turnGrants?.includes('git_push'))
    ) {
      return sanitizedExisting.map((a) => {
        if (
          a.kind === 'reply' &&
          a.source === 'llm' &&
          a.turnGrants === undefined &&
          GIT_PUSH_INTENT_RE.test(`${a.label} ${a.prompt ?? ''}`) &&
          !GIT_PUSH_NEGATED_RE.test(`${a.label} ${a.prompt ?? ''}`)
        ) {
          return { ...a, turnGrants: ['git_push'] as const };
        }
        return a;
      });
    }
    return sanitizedExisting;
  }

  const hasDeliveryAction = sanitizedExisting.some((a) =>
    GIT_DELIVERY_ACTION_RE.test(`${a.label} ${a.prompt ?? ''} ${a.description ?? ''}`),
  );
  if (hasDeliveryAction) {
    return sanitizedExisting;
  }
  const existingHasRecommended = sanitizedExisting.some((a) => a.recommended);
  const adjustedDelivery = existingHasRecommended
    ? deliveryActions.map(({ recommended: _rec, ...rest }) => rest)
    : deliveryActions;
  return sanitizeContextualReplyActions(
    [...sanitizedExisting, ...adjustedDelivery],
    MAX_CONTEXTUAL_REPLY_ACTIONS,
  );
}

/**
 * Returns true when a handoff represents a WorkSession with a draft plan awaiting approval
 * (eligible for direct one-click plan approval & auto-continue).
 */
export function isHandoffDraftPlanPending(handoff: SessionHandoffView): boolean {
  return (
    handoff.currentSessionStatus === 'waiting' &&
    handoff.activePlanStatus === 'draft'
  );
}

/**
 * Returns true when a handoff is in the plan-approval stage (either a draft plan is ready
 * to approve, or `$epic` / `plan_approval` gate is still awaiting plan creation/approval).
 */
export function isHandoffPlanApprovalPending(handoff: SessionHandoffView): boolean {
  if (handoff.currentSessionStatus !== 'waiting') return false;
  if (handoff.activePlanStatus === 'draft') return true;
  return (
    handoff.sessionPolicy?.phaseGate === 'plan_approval' &&
    handoff.activePlanStatus !== 'approved'
  );
}

/**
 * Returns true when a handoff is a `$shape` session waiting for user confirmation right after
 * its Turn 1 alignment brief (distinct from `待审方案` and post-implementation review).
 */
export function isHandoffShapeAwaitingConfirm(handoff: SessionHandoffView): boolean {
  if (handoff.currentSessionStatus !== 'waiting') return false;
  if (isHandoffPlanApprovalPending(handoff)) return false;
  if (handoff.sessionPolicy?.preset !== 'shape') return false;
  if (handoff.userTurnCount === undefined || handoff.assistantTurnCount === undefined) {
    return false;
  }
  return handoff.userTurnCount <= 1 && handoff.assistantTurnCount >= 1;
}

const PURE_PLAN_APPROVAL_ZH_RE =
  /^(?:(?:请|直接)?批准(?:(?:当前|该|此|上述|这个)?(?:4\s*段)?(?:正式)?(?:实施)?(?:方案|计划|规划))?(?:并(?:直接|立即|自动)?(?:开始)?(?:执行|实施|推进|开工|继续|落地))?|(?:请|直接)?(?:同意|确认|通过)(?:当前|该|此|上述|这个)?(?:4\s*段)?(?:正式)?(?:实施)?(?:方案|计划|规划)(?:并(?:直接|立即|自动)?(?:开始)?(?:执行|实施|推进|开工|继续|落地))?|(?:请|直接)?按(?:当前|该|此|上述)?(?:正式)?(?:实施)?(?:方案|计划|规划)(?:直接|立即)?(?:开始)?(?:执行|实施|推进|开工|继续|落地))$/u;

const PURE_PLAN_APPROVAL_EN_RE =
  /^(?:\$?approve(?:\s+(?:the\s+|this\s+|current\s+)?plan)?(?:\s+(?:and|&)\s+(?:start\s+)?(?:execute|implement|proceed|run|continue))?|confirm\s+(?:the\s+|this\s+|current\s+)?plan(?:\s+(?:and|&)\s+(?:start\s+)?(?:execute|implement|proceed|run|continue))?)$/iu;

function normalizePurePlanApprovalCandidate(raw?: string): string {
  return stripMarkdownNoise(raw ?? '')
    .replace(RECOMMENDED_MARKER_RE, '')
    .replace(/^\s*(?:\[\d+\]|选\s*\d+\s*[:：]?)\s*/u, '')
    .replace(/[。.!！?？\s]+$/u, '')
    .trim();
}

function isPurePlanApprovalText(raw?: string): boolean {
  const normalized = normalizePurePlanApprovalCandidate(raw);
  if (!normalized) return false;
  if (PURE_PLAN_APPROVAL_EN_RE.test(normalized) || PURE_PLAN_APPROVAL_ZH_RE.test(normalized)) {
    return true;
  }
  const withoutApprovePrefix = normalized.replace(/^\$approve[\s,，:：-]+/iu, '').trim();
  if (withoutApprovePrefix && withoutApprovePrefix !== normalized) {
    return (
      PURE_PLAN_APPROVAL_EN_RE.test(withoutApprovePrefix) ||
      PURE_PLAN_APPROVAL_ZH_RE.test(withoutApprovePrefix)
    );
  }
  return false;
}

/**
 * Returns true ONLY when a contextual reply action is a pure echo of the native `approve_plan`
 * button (both cleaned label and prompt strictly match pure plan approval such as `$approve`,
 * `批准方案并执行`, `同意当前方案并实施`, or `approve plan and execute`).
 * Never matches concrete multi-option choices like `按方案一全量落地 V2.1` or `批准执行 3 波次代码改造`.
 */
export function isPurePlanApprovalEchoReply(action: {
  readonly label?: string;
  readonly prompt?: string;
}): boolean {
  return isPurePlanApprovalText(action.label) && isPurePlanApprovalText(action.prompt);
}

/**
 * Builds the unified, state-adaptive quick disposition list shared by Main Session `$do`,
 * auto-summary digest packets, and `Ctrl+N` Task Inbox.
 */
export function buildQuickActionsForHandoff(args: {
  readonly workSessionStatus: WorkSessionStatus;
  readonly outcome: SessionHandoffOutcome;
  readonly phaseGate?: WorkSessionPhaseGate;
  readonly hasPendingDraftPlan?: boolean;
  readonly hasApprovedPlan?: boolean;
  readonly isShapeAwaitingConfirm?: boolean;
  readonly hasPendingApproval?: boolean;
  readonly contextualReplies?: readonly SessionQuickAction[];
  readonly includeDonePostCompletionActions?: boolean;
}): SessionQuickAction[] {
  const rawContextual = sanitizeContextualReplyActions(
    args.contextualReplies ?? [],
    MAX_CONTEXTUAL_REPLY_ACTIONS,
  );

  if (args.outcome === 'done' || args.workSessionStatus === 'done') {
    const doneContextual = rawContextual.filter((a) => a.kind !== 'complete');
    const hasRecReply = doneContextual.some((r) => r.recommended);
    const postActions: SessionQuickAction[] =
      args.includeDonePostCompletionActions !== false
        ? [
            {
              id: 'wrap',
              label: '统一收尾',
              kind: 'wrap',
              description: '一键三合一收尾：知识总结 + Skill 优化 + orc 优化（GitHub 提 Issue）',
            },
          ]
        : [];
    return [
      ...doneContextual,
      {
        id: 'ack',
        label: '标已读',
        kind: 'dismiss',
        description: '从待处置列表移除（会话已完成）',
        ...(!hasRecReply && doneContextual.length === 0 ? { recommended: true } : {}),
      },
      {
        id: 'archive',
        label: '归档',
        kind: 'archive',
        description: '归档工作会话并移出待处置列表',
      },
      {
        id: 'open',
        label: '进会话',
        kind: 'inspect',
        description: '切入工作会话查看完整详情',
      },
      ...postActions,
    ];
  }

  if (args.workSessionStatus === 'cancelled') {
    return [
      {
        id: 'archive',
        label: '归档',
        kind: 'archive',
        description: '归档已取消会话并移出待处置列表',
        recommended: true,
      },
      {
        id: 'ack',
        label: '标已读',
        kind: 'dismiss',
        description: '从待处置列表移除（会话已取消）',
      },
      {
        id: 'open',
        label: '进会话',
        kind: 'inspect',
        description: '切入工作会话查看详情',
      },
    ];
  }

  const isFailed = args.outcome === 'failed' || args.workSessionStatus === 'failed';
  const isFailedOrPaused =
    isFailed ||
    args.workSessionStatus === 'paused' ||
    args.outcome === 'blocked' ||
    args.workSessionStatus === 'blocked';

  if (isFailedOrPaused) {
    const cappedReplies = rawContextual.slice(0, 2);
    const hasRecReply = cappedReplies.some((r) => r.recommended);
    return [
      ...cappedReplies,
      {
        id: 'retry',
        label: '重试续跑',
        kind: 'resume',
        description: '按断点或原目标重新续跑该工作会话',
        ...(!hasRecReply ? { recommended: true } : {}),
      },
      {
        id: 'open',
        label: '进会话',
        kind: 'inspect',
        description: '切入工作会话查看报错与上下文',
      },
      ...(isFailed
        ? [
            {
              id: 'archive',
              label: '归档',
              kind: 'archive' as const,
              description: '归档失败会话并移出待处置列表',
            },
          ]
        : []),
      {
        id: 'ack',
        label: '标已读',
        kind: 'dismiss',
        description: '移出待处置列表，保留会话原状态',
      },
      {
        id: 'cancel',
        label: '取消',
        kind: 'cancel',
        description: '取消该工作会话',
      },
    ];
  }

  const hasUnapprovedDraftPlan =
    args.workSessionStatus === 'waiting' &&
    Boolean(args.hasPendingDraftPlan) &&
    !args.hasApprovedPlan;
  const contextual =
    hasUnapprovedDraftPlan &&
    rawContextual.length === 1 &&
    isPurePlanApprovalEchoReply(rawContextual[0]!)
      ? []
      : rawContextual;
  const isPlanApprovalPending =
    hasUnapprovedDraftPlan ||
    (args.workSessionStatus === 'waiting' &&
      args.phaseGate === 'plan_approval' &&
      !args.hasApprovedPlan);
  const omitCompleteAction =
    !canTransitionWorkSession(args.workSessionStatus, 'done') ||
    isPlanApprovalPending ||
    Boolean(args.hasPendingApproval);
  const effectiveContextual = omitCompleteAction
    ? contextual.filter((a) => a.kind !== 'complete')
    : contextual;
  const hasRecContextual = effectiveContextual.some((r) => r.recommended);
  const canDirectApprovePlan = hasUnapprovedDraftPlan && effectiveContextual.length === 0;

  return [
    ...(canDirectApprovePlan
      ? [
          {
            id: 'approve',
            label: '批准方案并执行',
            kind: 'approve_plan' as const,
            description: '批准当前方案、解锁写权限并自动派发后台继续实施',
            recommended: true,
          },
        ]
      : []),
    ...effectiveContextual,
    ...(!omitCompleteAction
      ? [
          {
            id: 'done',
            label: '验收完成',
            kind: 'complete' as const,
            description: '确认验收并将工作会话标为 done',
            ...(!hasRecContextual && effectiveContextual.length === 0 && !args.isShapeAwaitingConfirm
              ? { recommended: true }
              : {}),
          },
        ]
      : []),
    {
      id: 'open',
      label: '进会话',
      kind: 'inspect',
      description: hasUnapprovedDraftPlan
        ? '切入工作会话查看或修订方案（Ctrl+P / $revise）'
        : isPlanApprovalPending
          ? '切入工作会话审批 4 段方案（Ctrl+P / $approve）'
          : '切入工作会话查看全貌',
      ...(!canDirectApprovePlan &&
      !hasRecContextual &&
      effectiveContextual.length === 0 &&
      isPlanApprovalPending
        ? { recommended: true }
        : {}),
    },
    {
      id: 'ack',
      label: '标已读',
      kind: 'dismiss',
      description: '仅清出待处置，不完结会话',
    },
    {
      id: 'cancel',
      label: '取消',
      kind: 'cancel',
      description: '取消该工作会话',
    },
  ];
}

function isEndedHandoffState(handoff: SessionHandoffView): boolean {
  return (
    handoff.outcome === 'done' ||
    handoff.currentSessionStatus === 'done' ||
    handoff.outcome === 'failed' ||
    handoff.currentSessionStatus === 'failed' ||
    handoff.currentSessionStatus === 'cancelled'
  );
}

/**
 * Returns the persisted `quickActions` for a handoff, or synthesizes an equivalent list
 * on the fly when absent or outdated relative to the current session status.
 */
export function resolveEffectiveQuickActions(
  handoff: SessionHandoffView,
  options?: {
    readonly includeDonePostCompletionActions?: boolean;
    readonly hasPendingApproval?: boolean;
  },
): readonly SessionQuickAction[] {
  const includeDonePost = options?.includeDonePostCompletionActions !== false;
  const recoverFromStructuredOnly = (): SessionQuickAction[] => {
    if (handoff.structuredSummary?.dispositions?.length) {
      const fromStructuredDisp = extractReplyQuickActionsFromDispositions(
        handoff.structuredSummary.dispositions,
      );
      if (fromStructuredDisp.length > 0) return fromStructuredDisp;
    }
    return extractStructuredQuickActionsBlock(handoff.summaryMarkdown);
  };

  const hasPendingDraftPlan = isHandoffDraftPlanPending(handoff);
  const hasApprovedPlan = handoff.activePlanStatus === 'approved';
  const isShapeAwaitingConfirm = isHandoffShapeAwaitingConfirm(handoff);
  const hasPendingApproval = Boolean(options?.hasPendingApproval);
  const buildLiveActions = (replies: readonly SessionQuickAction[]): SessionQuickAction[] =>
    buildQuickActionsForHandoff({
      workSessionStatus: handoff.currentSessionStatus,
      outcome: handoff.outcome,
      ...(handoff.sessionPolicy?.phaseGate ? { phaseGate: handoff.sessionPolicy.phaseGate } : {}),
      hasPendingDraftPlan,
      hasApprovedPlan,
      isShapeAwaitingConfirm,
      ...(hasPendingApproval ? { hasPendingApproval: true } : {}),
      contextualReplies: replies,
      includeDonePostCompletionActions: includeDonePost,
    });

  if (handoff.quickActions && handoff.quickActions.length > 0) {
    const existingReplies = handoff.quickActions.filter(isContextualQuickAction);
    const filteredReplies = sanitizeContextualReplyActions(
      existingReplies,
      MAX_CONTEXTUAL_REPLY_ACTIONS,
    );
    const effectiveReplies =
      hasPendingDraftPlan &&
      filteredReplies.length === 1 &&
      filteredReplies[0]!.kind === 'reply' &&
      isPurePlanApprovalEchoReply(filteredReplies[0]!)
        ? []
        : filteredReplies;
    const repliesChanged =
      effectiveReplies.length !== existingReplies.length ||
      effectiveReplies.some(
        (a, idx) =>
          a.id !== existingReplies[idx]?.id ||
          a.label !== existingReplies[idx]?.label ||
          a.kind !== existingReplies[idx]?.kind,
      );
    const isDone = handoff.outcome === 'done' || handoff.currentSessionStatus === 'done';
    const hasAuthoritativeDirectDelivery = effectiveReplies.some(
      (a) => a.kind === 'local_delivery' || Boolean(a.directDelivery),
    );
    if (effectiveReplies.length === 0) {
      if (isDone || (!hasPendingDraftPlan && handoff.currentSessionStatus !== 'cancelled')) {
        const recoveredReplies = recoverFromStructuredOnly();
        if (recoveredReplies.length > 0) {
          return buildLiveActions(recoveredReplies);
        }
      }
    } else if (
      !hasPendingDraftPlan &&
      !hasAuthoritativeDirectDelivery &&
      handoff.currentSessionStatus !== 'cancelled' &&
      effectiveReplies.every((a) => a.source === 'git_delivery') &&
      handoff.structuredSummary?.dispositions?.length
    ) {
      const fromStructuredDisp = extractReplyQuickActionsFromDispositions(
        handoff.structuredSummary.dispositions,
      );
      if (fromStructuredDisp.length > 0) {
        return buildLiveActions(fromStructuredDisp);
      }
    }
    const postActions = handoff.quickActions.filter(
      (a) => a.kind === 'wrap' || a.kind === 'memory' || a.kind === 'better',
    );
    const hasPostActions = postActions.length > 0;
    const hasLegacySplitPostActions =
      includeDonePost &&
      postActions.some((a) => a.kind === 'memory' || a.kind === 'better');
    if (isDone && (hasPostActions !== includeDonePost || hasLegacySplitPostActions)) {
      return buildLiveActions(effectiveReplies);
    }
    const hasArchiveAction = handoff.quickActions.some((a) => a.kind === 'archive');
    if (isEndedHandoffState(handoff) && !hasArchiveAction) {
      return buildLiveActions(effectiveReplies);
    }
    const hasApproveAction = handoff.quickActions.some((a) => a.kind === 'approve_plan');
    const shouldOfferDirectApprovePlan =
      hasPendingDraftPlan &&
      handoff.outcome === 'awaiting_action' &&
      effectiveReplies.length === 0;
    if (shouldOfferDirectApprovePlan !== hasApproveAction) {
      return buildLiveActions(effectiveReplies);
    }
    const disallowComplete =
      !canTransitionWorkSession(handoff.currentSessionStatus, 'done') ||
      isHandoffPlanApprovalPending(handoff) ||
      hasPendingApproval;
    if (disallowComplete && handoff.quickActions.some((a) => a.kind === 'complete')) {
      return buildLiveActions(effectiveReplies);
    }
    if (repliesChanged) {
      return buildLiveActions(effectiveReplies);
    }
    return handoff.quickActions;
  }

  return buildLiveActions(recoverFromStructuredOnly());
}

export function resolveQuickActionToken(
  actions: readonly SessionQuickAction[],
  rawToken: string,
  options?: { readonly allowAliases?: boolean },
): SessionQuickAction | undefined {
  const tok = rawToken.trim().toLowerCase();
  if (!tok) return undefined;
  const exact = actions.find((a) => a.id.toLowerCase() === tok);
  if (exact) return exact;
  if (options?.allowAliases === false) return undefined;
  if (tok === 'approve' || tok === 'p' || tok === '批准') {
    return actions.find((a) => a.kind === 'approve_plan');
  }
  if (tok === 'complete' || tok === 'd') {
    return (
      actions.find((a) => a.kind === 'complete' && !a.contextual) ??
      actions.find((a) => a.kind === 'complete')
    );
  }
  if (tok === 'archive' || tok === 'a') return actions.find((a) => a.kind === 'archive');
  if (tok === 'resume' || tok === 'r') return actions.find((a) => a.kind === 'resume');
  if (tok === 'view' || tok === 'inspect' || tok === 'v') {
    return actions.find((a) => a.kind === 'inspect');
  }
  if (tok === 'read' || tok === 'dismiss' || tok === 'm') {
    return actions.find((a) => a.kind === 'dismiss');
  }
  if (tok === 'x') return actions.find((a) => a.kind === 'cancel');
  if (tok === 'w' || tok === 'wrap' || tok === 'unified') {
    return actions.find((a) => a.kind === 'wrap');
  }
  if (tok === 's' || tok === 'k' || tok === 'memory' || tok === 'mem' || tok === 'save') {
    return actions.find((a) => a.kind === 'memory');
  }
  if (tok === 'b' || tok === 'better' || tok === 'retro' || tok === 'improve') {
    return actions.find((a) => a.kind === 'better');
  }
  return undefined;
}

export function isPostCompletionQuickAction(
  action: SessionQuickAction,
): action is SessionQuickAction & { readonly kind: PostCompletionActionKind } {
  return action.kind === 'wrap' || action.kind === 'memory' || action.kind === 'better';
}

export function getQuickActionMultiSelectGroup(
  action: SessionQuickAction,
): 'reply' | 'post_completion' | undefined {
  if (action.kind === 'reply') return 'reply';
  if (isPostCompletionQuickAction(action)) return 'post_completion';
  return undefined;
}

export interface DefaultRecommendedSelection {
  readonly focusIndex: number;
  readonly checkedActionIds: readonly string[];
}

export function resolveDefaultRecommendedSelection(
  actions: readonly SessionQuickAction[],
): DefaultRecommendedSelection {
  if (actions.length === 0) {
    return { focusIndex: 0, checkedActionIds: [] };
  }
  const firstRecIdx = actions.findIndex((a) => a.recommended);
  if (firstRecIdx < 0) {
    return { focusIndex: 0, checkedActionIds: [] };
  }
  const group = getQuickActionMultiSelectGroup(actions[firstRecIdx]!);
  if (!group) {
    return { focusIndex: firstRecIdx, checkedActionIds: [] };
  }
  const checkedActionIds = actions
    .filter((a) => a.recommended && getQuickActionMultiSelectGroup(a) === group)
    .map((a) => a.id);
  return { focusIndex: firstRecIdx, checkedActionIds };
}

export type QuickActionSelectionParseResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'single'; readonly action: SessionQuickAction; readonly rest: string }
  | {
      readonly kind: 'multi_reply';
      readonly actions: readonly SessionQuickAction[];
      readonly extraNote: string;
    }
  | {
      readonly kind: 'multi_post_completion';
      readonly actions: readonly PostCompletionActionKind[];
      readonly quickActions: readonly SessionQuickAction[];
      readonly extraNote: string;
    }
  | { readonly kind: 'error'; readonly message: string };

const MULTI_ACTION_DELIM_LEAD_RE =
  /^([^\s,+、，&]+(?:\s*[,+、，&]\s*[^\s,+、，&]+)+)(?:\s+([\s\S]*))?$/u;
const BARE_DIGIT_TOKEN_RE = /^\d+$/u;
const SPACE_JOINED_POST_TOKENS: Readonly<Record<string, PostCompletionActionKind>> = {
  w: 'wrap',
  s: 'memory',
  b: 'better',
};

/**
 * Parses a quick-disposition selector expression into either:
 * - a single matched action (`1`, `done`, `1 补充说明`, `done 验收结论`),
 * - multiple deduplicated `reply` actions (`1,2`, `1+2`, `1、2`, `1, 2`, `1 2`, `1,2 补充说明`),
 * - multiple deduplicated post-completion actions (`s,b`, `s+b`, `s b`, `memory+better`, `mb`, `w,s,b`),
 * - an explicit validation error (e.g. mixing system actions `1,done`, mixing `1,s`, or unknown reply ID `1,9`),
 * - or `none` when the input is freeform text / non-action command.
 */
export function parseQuickActionSelectionSpec(
  actions: readonly SessionQuickAction[],
  rawInput: string,
  options?: { readonly allowAliases?: boolean },
): QuickActionSelectionParseResult {
  const trimmed = rawInput.trim();
  if (!trimmed) return { kind: 'none' };

  const allowAliases = options?.allowAliases ?? true;
  const replyActions = actions.filter((a) => a.kind === 'reply');
  const replyById = new Map(replyActions.map((a) => [a.id.toLowerCase(), a]));
  const availableReplyIds = replyActions.map((a) => a.id).join('/');
  const postActions = actions.filter(isPostCompletionQuickAction);
  const postByKind = new Map<
    PostCompletionActionKind,
    SessionQuickAction & { readonly kind: PostCompletionActionKind }
  >(postActions.map((a) => [a.kind, a]));
  const hasDonePostSupport = postActions.length > 0;

  const resolvePostKindFromSegment = (seg: string): PostCompletionActionKind | undefined => {
    const resolved = resolveQuickActionToken(actions, seg, { allowAliases: true });
    if (resolved && isPostCompletionQuickAction(resolved)) {
      return resolved.kind;
    }
    if (!hasDonePostSupport) return undefined;
    const lower = seg.trim().toLowerCase();
    if (lower === 's' || lower === 'k' || lower === 'memory' || lower === 'mem' || lower === 'save') {
      return 'memory';
    }
    if (lower === 'b' || lower === 'better' || lower === 'retro' || lower === 'improve') {
      return 'better';
    }
    return undefined;
  };

  const isActionLikeSegment = (seg: string): boolean =>
    Boolean(resolveQuickActionToken(actions, seg, { allowAliases: true })) ||
    Boolean(resolvePostKindFromSegment(seg)) ||
    BARE_DIGIT_TOKEN_RE.test(seg);

  // 1. Delimiter-joined multi-select expressions (`1,2`, `1+2`, `s,b`, `memory+better`, `1,done`, `1,9`)
  const delimMatch = MULTI_ACTION_DELIM_LEAD_RE.exec(trimmed);
  if (delimMatch?.[1]) {
    const rawChain = delimMatch[1];
    const trailingAfterChain = (delimMatch[2] ?? '').trim();
    const segments = rawChain
      .split(/\s*[,+、，&]\s*/u)
      .map((s) => s.trim())
      .filter(Boolean);

    if (segments.length >= 2 && isActionLikeSegment(segments[0]!)) {
      // Distinguish `1，先只改本地` (single reply + Chinese comma + freeform note) from true multi-select
      if (isActionLikeSegment(segments[1]!)) {
        const pickedReplies: SessionQuickAction[] = [];
        const pickedPostKinds: PostCompletionActionKind[] = [];
        const seenReplies = new Set<string>();
        const seenPostKinds = new Set<PostCompletionActionKind>();
        const invalidIds: string[] = [];
        const nonMultiTokens: string[] = [];
        let noteParts: string[] = [];

        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i]!;
          const resolved = resolveQuickActionToken(actions, seg, { allowAliases: true });
          const postKind = resolvePostKindFromSegment(seg);
          if (resolved && resolved.kind === 'reply') {
            if (!seenReplies.has(resolved.id)) {
              seenReplies.add(resolved.id);
              pickedReplies.push(resolved);
            }
          } else if (postKind) {
            if (!seenPostKinds.has(postKind)) {
              seenPostKinds.add(postKind);
              pickedPostKinds.push(postKind);
            }
          } else if (resolved) {
            nonMultiTokens.push(resolved.id);
          } else if (BARE_DIGIT_TOKEN_RE.test(seg)) {
            invalidIds.push(seg);
          } else {
            // Remaining segments after valid action tokens belong to trailing freeform note
            noteParts = segments.slice(i);
            break;
          }
        }

        if (nonMultiTokens.length > 0) {
          const example =
            replyActions.length >= 2
              ? `${replyActions[0]!.id},${replyActions[1]!.id}`
              : hasDonePostSupport
                ? 's,b'
                : '1,2';
          return {
            kind: 'error',
            message: `多选仅支持业务回复选项或收尾动作（如 ${example}），系统动作 [${nonMultiTokens.join('/')}] 请单独执行。`,
          };
        }
        if (pickedReplies.length > 0 && pickedPostKinds.length > 0) {
          return {
            kind: 'error',
            message: '多选仅支持同类快捷选项（业务回复选项之间，或收尾动作 w/s/b 之间），不可混选。',
          };
        }
        if (invalidIds.length > 0) {
          const availHint = availableReplyIds ? `（当前可选：${availableReplyIds}）` : '（当前无业务回复选项）';
          return {
            kind: 'error',
            message: `未找到快捷回复选项：${invalidIds.join(', ')}${availHint}`,
          };
        }
        const extraNote = [...noteParts, trailingAfterChain].filter(Boolean).join(' ').trim();
        if (pickedReplies.length >= 2) {
          return { kind: 'multi_reply', actions: pickedReplies, extraNote };
        }
        if (pickedPostKinds.length >= 2) {
          const orderedKinds = normalizePostCompletionActions(pickedPostKinds);
          const orderedQuickActions = orderedKinds
            .map((k) => postByKind.get(k))
            .filter((a): a is SessionQuickAction & { readonly kind: PostCompletionActionKind } => Boolean(a));
          return {
            kind: 'multi_post_completion',
            actions: orderedKinds,
            quickActions: orderedQuickActions,
            extraNote,
          };
        }
        if (pickedReplies.length === 1) {
          return { kind: 'single', action: pickedReplies[0]!, rest: extraNote };
        }
        if (pickedPostKinds.length === 1) {
          const existingQuick = postByKind.get(pickedPostKinds[0]!);
          if (existingQuick) {
            return { kind: 'single', action: existingQuick, rest: extraNote };
          }
          return {
            kind: 'multi_post_completion',
            actions: pickedPostKinds,
            quickActions: [],
            extraNote,
          };
        }
      } else {
        const firstResolved = resolveQuickActionToken(actions, segments[0]!, { allowAliases });
        if (firstResolved) {
          const rest = [segments.slice(1).join('，'), trailingAfterChain]
            .filter(Boolean)
            .join(' ')
            .trim();
          return { kind: 'single', action: firstResolved, rest };
        }
      }
    }
  }

  // 2. Single token, combo shorthand (`mb`, `all`), or whitespace-separated leading IDs (`1 2`, `s b`)
  const firstSpace = trimmed.search(/\s/u);
  const firstTok = firstSpace >= 0 ? trimmed.slice(0, firstSpace) : trimmed;
  const firstRest = firstSpace >= 0 ? trimmed.slice(firstSpace).trim() : '';

  if (allowAliases && hasDonePostSupport) {
    const comboKinds = parsePostCompletionActions(firstTok);
    if (
      comboKinds &&
      comboKinds.length >= 2 &&
      comboKinds.every((k) => postByKind.has(k) || k === 'memory' || k === 'better' || k === 'wrap')
    ) {
      const orderedQuickActions = comboKinds
        .map((k) => postByKind.get(k))
        .filter((a): a is SessionQuickAction & { readonly kind: PostCompletionActionKind } => Boolean(a));
      return {
        kind: 'multi_post_completion',
        actions: comboKinds,
        quickActions: orderedQuickActions,
        extraNote: firstRest,
      };
    }
  }

  const firstPostSpaceKind = hasDonePostSupport
    ? SPACE_JOINED_POST_TOKENS[firstTok.toLowerCase()]
    : undefined;
  if (firstPostSpaceKind && firstRest) {
    const pickedKinds: PostCompletionActionKind[] = [firstPostSpaceKind];
    const seenKinds = new Set<PostCompletionActionKind>([firstPostSpaceKind]);
    let cursor = firstRest;
    while (cursor.length > 0) {
      const nextSpace = cursor.search(/\s/u);
      const tok = nextSpace >= 0 ? cursor.slice(0, nextSpace) : cursor;
      const mappedKind = SPACE_JOINED_POST_TOKENS[tok.toLowerCase()];
      if (!mappedKind) break;
      if (!seenKinds.has(mappedKind)) {
        seenKinds.add(mappedKind);
        pickedKinds.push(mappedKind);
      }
      cursor = nextSpace >= 0 ? cursor.slice(nextSpace).trim() : '';
    }
    if (pickedKinds.length >= 2) {
      const orderedKinds = normalizePostCompletionActions(pickedKinds);
      const orderedQuickActions = orderedKinds
        .map((k) => postByKind.get(k))
        .filter((a): a is SessionQuickAction & { readonly kind: PostCompletionActionKind } => Boolean(a));
      return {
        kind: 'multi_post_completion',
        actions: orderedKinds,
        quickActions: orderedQuickActions,
        extraNote: cursor,
      };
    }
  }

  const firstAction = resolveQuickActionToken(actions, firstTok, { allowAliases });
  if (!firstAction) {
    return { kind: 'none' };
  }
  if (firstAction.kind !== 'reply' || !firstRest) {
    return { kind: 'single', action: firstAction, rest: firstRest };
  }

  // Consume additional whitespace-separated reply IDs at the start of `firstRest`
  const picked: SessionQuickAction[] = [firstAction];
  const seen = new Set<string>([firstAction.id]);
  let cursor = firstRest;
  while (cursor.length > 0) {
    const nextSpace = cursor.search(/\s/u);
    const tok = nextSpace >= 0 ? cursor.slice(0, nextSpace) : cursor;
    const reply = replyById.get(tok.toLowerCase());
    if (!reply) break;
    if (!seen.has(reply.id)) {
      seen.add(reply.id);
      picked.push(reply);
    }
    cursor = nextSpace >= 0 ? cursor.slice(nextSpace).trim() : '';
  }

  // Guard against bare-digit typos like `$1 9` or `$1 2 9` becoming an accidental note
  if (cursor.length > 0) {
    const remainingTokens = cursor.split(/\s+/u).filter(Boolean);
    if (remainingTokens.length > 0 && remainingTokens.every((t) => BARE_DIGIT_TOKEN_RE.test(t))) {
      const availHint = availableReplyIds ? `（当前可选：${availableReplyIds}）` : '（当前无业务回复选项）';
      return {
        kind: 'error',
        message: `未找到快捷回复选项：${remainingTokens.join(', ')}${availHint}`,
      };
    }
  }

  if (picked.length >= 2) {
    return { kind: 'multi_reply', actions: picked, extraNote: cursor };
  }
  return { kind: 'single', action: firstAction, rest: cursor };
}

export interface ComposedQuickReplySubmission {
  readonly prompt: string;
  readonly actionId: string;
  readonly actionLabel: string;
  readonly turnGrants?: readonly QuickActionTurnGrant[];
  readonly autoWrap?: boolean;
}

/**
 * Formats one or more selected `reply` quick actions (plus optional freeform note)
 * into a single background follow-up prompt and unified disposition metadata (`actionId`/`actionLabel`).
 */
export function composeQuickReplySubmission(
  selectedReplies: readonly SessionQuickAction[],
  extraNote?: string,
): ComposedQuickReplySubmission | undefined {
  const replies = selectedReplies.filter((a) => a.kind === 'reply');
  if (replies.length === 0) return undefined;
  const note = extraNote?.trim();

  const declaredGrants = new Set<QuickActionTurnGrant>();
  let hasExplicitGrants = false;
  let declaredAutoWrap: boolean | undefined;
  for (const action of replies) {
    if (action.turnGrants !== undefined) {
      hasExplicitGrants = true;
      for (const g of action.turnGrants) declaredGrants.add(g);
    }
    if (action.autoWrap === true) {
      declaredAutoWrap = true;
    } else if (action.autoWrap === false && declaredAutoWrap === undefined) {
      declaredAutoWrap = false;
    }
  }
  const grantMeta = hasExplicitGrants ? { turnGrants: [...declaredGrants] } : {};
  const wrapMeta = declaredAutoWrap !== undefined ? { autoWrap: declaredAutoWrap } : {};

  if (replies.length === 1) {
    const only = replies[0]!;
    const basePrompt = (only.prompt ?? only.label).trim();
    if (!basePrompt) return undefined;
    return {
      prompt: note ? `${basePrompt}\n补充要求：${note}` : basePrompt,
      actionId: only.id,
      actionLabel: only.label,
      ...grantMeta,
      ...wrapMeta,
    };
  }

  const lines: string[] = [`合并执行以下 ${replies.length} 项快捷处置：`];
  for (let i = 0; i < replies.length; i += 1) {
    const action = replies[i]!;
    const p = (action.prompt ?? action.label).trim();
    const detail = p && p !== action.label ? `${action.label} — ${p}` : action.label;
    lines.push(`${i + 1}. [${action.id}] ${detail}`);
  }
  if (note) {
    lines.push(`补充要求：${note}`);
  }
  return {
    prompt: lines.join('\n'),
    actionId: replies.map((a) => a.id).join('+'),
    actionLabel: replies.map((a) => a.label).join(' + '),
    ...grantMeta,
    ...wrapMeta,
  };
}

export function formatQuickActionsCompact(actions: readonly SessionQuickAction[]): string {
  return actions
    .map((a) => `[${a.id}] ${a.label}${a.recommended ? '（推荐）' : ''}`)
    .join(' / ');
}

function stripMarkdownNoise(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/^\s*[-*•]\s+/gmu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function clipText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function prepareStructuredMarkdownBody(raw: string, maxChars = HEURISTIC_MARKDOWN_MAX_CHARS): string {
  // Remove standalone ARTIFACTS/FILES/OUTPUTS metadata lines (already extracted to artifacts)
  const withoutArtifacts = raw
    .split(/\r?\n/u)
    .filter(
      (line) =>
        !/^\s*(?:[-*]\s*)?(?:ARTIFACTS?|FILES?|OUTPUTS?|产物|变更文件)\s*[:：]\s*.+$/iu.test(line),
    )
    .join('\n');

  // Collapse oversized fenced code blocks while keeping short snippets intact
  const compactBlocks = withoutArtifacts.replace(
    /```([^\n]*)\n([\s\S]*?)```/gu,
    (_full, lang: string, body: string) => {
      const codeLines = body.replace(/\n$/u, '').split('\n');
      if (codeLines.length <= 12) {
        return `\`\`\`${lang}\n${codeLines.join('\n')}\n\`\`\``;
      }
      return `\`\`\`${lang}\n${codeLines.slice(0, 8).join('\n')}\n…（代码已折叠 ${codeLines.length - 8} 行，按 Ctrl+O 切换完整回复）\n\`\`\``;
    },
  );

  const normalized = compactBlocks
    .replace(/\r\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  if (normalized.length <= maxChars) return normalized;

  const slice = normalized.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf('\n');
  const cutAt = lastNewline >= Math.floor(maxChars * 0.65) ? lastNewline : maxChars;
  return `${slice.slice(0, cutAt).trimEnd()}\n\n…（内容较长已节选，按 Ctrl+O 切换完整回复）`;
}

function extractArtifactsFromText(text?: string): string[] {
  if (!text) return [];
  const raw: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const m = /^\s*(?:[-*]\s*)?(?:ARTIFACTS?|FILES?|OUTPUTS?|产物|变更文件)\s*[:：]\s*(.+)$/iu.exec(
      line,
    );
    if (m?.[1]) {
      raw.push(...splitTopLevelArtifactList(m[1]));
    }
  }
  return sanitizeArtifacts(raw);
}

function classifyHandoffOutcome(
  session: WorkSession,
  turnOutcome: 'completed' | 'failed',
): SessionHandoffOutcome {
  if (session.status === 'blocked') return 'blocked';
  if (turnOutcome === 'failed' || session.status === 'failed') return 'failed';
  if (session.status === 'done') return 'done';
  return 'awaiting_action';
}

const PLACEHOLDER_SUMMARY_LINE_RE =
  /^(?:无|暂无|没有|无变更|无新增|无新增用法|无新用法|无新功能|无待确认(?:项|事项)?|无后续(?:步骤|操作|事项)?|无需(?:操作|处理|处置|确认|额外操作|进一步操作|后续操作|用户操作)?|不适用|略|none|\(none\)|n\/a|na|null|nil|nothing(?:\s+to\s+do)?|no\s+(?:action|further\s+action|changes?|usage|output|outputs|artifacts?|pending\s+confirmations?)(?:\s+(?:needed|required))?|not\s+applicable|-+|—+|–+)$/iu;

function isSingleLinePlaceholderSummary(line: string): boolean {
  const cleaned = line
    .trim()
    .replace(/^\s*[-*•]\s+/u, '')
    .replace(/^\*\*(.+)\*\*$/u, '$1')
    .replace(/^`(.+)`$/u, '$1')
    .trim()
    .replace(/[。.!！;；\s]+$/u, '')
    .trim();
  if (!cleaned) return true;
  return PLACEHOLDER_SUMMARY_LINE_RE.test(cleaned);
}

/**
 * Returns true when a summary section value is blank or contains only no-op placeholder
 * text (e.g. `无`, `暂无`, `无需操作`, `None`, `N/A`, `-`) so the section can be omitted.
 */
export function isPlaceholderSummaryText(text?: string): boolean {
  if (!text) return true;
  const nonEmptyLines = text
    .replace(/\r\n/gu, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (nonEmptyLines.length === 0) return true;
  return nonEmptyLines.every(isSingleLinePlaceholderSummary);
}

/**
 * Extracts an explicit `Usage` / `使用方式` section from raw assistant text so summaries
 * can render it in the dedicated `Usage` block without duplicating it.
 */
export function extractUsageSectionFromText(text?: string): {
  readonly items: readonly string[];
  readonly textWithoutUsage: string;
} {
  return extractUsageSectionFromRawText(text, { maxItems: 8 });
}

function isArtifactAlreadyMentioned(text: string, artifact: string): boolean {
  const clean = artifact.trim();
  if (!clean) return true;
  if (text.includes(clean)) return true;
  const normalized = clean.replace(/\\/gu, '/');
  const base = normalized.split('/').pop() ?? '';
  if (base.length >= 4 && base.includes('.') && text.includes(base)) {
    return true;
  }
  return false;
}

const GENERIC_FOLLOWUP_BOILERPLATE_RE =
  /^(?:执行失败|会话受阻待拍板|任务受阻待拍板|会话已完成|任务已完成|方案已就绪|方案待审批|方案待审|方案草案含待拍板选项|意图与方案待确认|本轮对话已结束)(?:（[^）]*）)?[:：][\s\S]*(?:\$do|Ctrl\+N)/u;

export function isGenericFollowUpBoilerplate(text?: string): boolean {
  const trimmed = text?.trim();
  if (!trimmed) return false;
  return GENERIC_FOLLOWUP_BOILERPLATE_RE.test(trimmed);
}

export function defaultFollowUpHint(
  session: WorkSession,
  outcome: SessionHandoffOutcome,
  ctx?: {
    readonly activePlanStatus?: SessionPlanStatus;
    readonly isShapeAwaitingConfirm?: boolean;
    readonly hasContextualReplies?: boolean;
  },
): string {
  if (outcome === 'failed') {
    return '执行失败：可在主会话用 $do 重试续跑，或按 Ctrl+N 直接对话/查看会话上下文。';
  }
  if (outcome === 'blocked') {
    return '会话受阻待拍板：可在主会话用 $do 快捷处置，或按 Ctrl+N 直接回复补充信息。';
  }
  if (outcome === 'done') {
    return '会话已完成：可在主会话用 $do 标已读/归档，或按 Ctrl+N 查看详情。';
  }
  if (session.status === 'paused') {
    return '会话已暂停：请先处理报错或阻塞原因（如模型配额、认证、网络或角色模型配置），处理完成后在主会话用 $do retry（或 $session resume）继续执行。';
  }
  if (session.status === 'waiting' && ctx?.activePlanStatus === 'draft') {
    if (ctx.hasContextualReplies) {
      return '方案草案含待拍板选项：可在主会话用 $do 选编号选项（如 $do 1）或按 Ctrl+N 直接回复确认，也可进会话 Ctrl+P 审阅方案。';
    }
    const lockSuffix =
      session.policy.phaseGate === 'plan_approval' ? '（审批前工作区已锁定）' : '';
    return `方案待审${lockSuffix}：可在主会话用 $do approve（或 Ctrl+N 按 p）一键批准并自动开始实施，也可切入会话 Ctrl+P 审阅/修订。`;
  }
  if (
    session.status === 'waiting' &&
    session.policy.phaseGate === 'plan_approval' &&
    ctx?.activePlanStatus !== 'approved'
  ) {
    return '方案待审批（审批前工作区已锁定）：可在主会话用 $do 进会话审批，或按 Ctrl+N 补充约束。';
  }
  if (session.status === 'waiting' && ctx?.isShapeAwaitingConfirm) {
    return '意图与方案待对齐（首轮只读护栏）：可在主会话用 $do 选编号选项（如 $do 1）或按 Ctrl+N 直接回复确认，确认后将自动解锁写权限并开始实施。';
  }
  return '本轮对话已结束（等待确认或继续）：可在主会话用 $do 快捷处置，或按 Ctrl+N 直接对话继续。';
}

export function formatOutcomeLabel(
  outcome: SessionHandoffOutcome,
  sessionStatus: WorkSessionStatus,
  policy?: Partial<WorkSessionPolicy>,
  ctx?: {
    readonly activePlanStatus?: SessionPlanStatus;
    readonly isShapeAwaitingConfirm?: boolean;
  },
): string {
  switch (outcome) {
    case 'done':
      return t('task.outcome.completed');
    case 'failed':
      return t('task.outcome.failed');
    case 'blocked':
      return t('task.outcome.blocked');
    default:
      if (sessionStatus === 'waiting' && ctx?.activePlanStatus === 'draft') {
        return t('task.outcome.planReady');
      }
      if (
        sessionStatus === 'waiting' &&
        policy?.phaseGate === 'plan_approval' &&
        ctx?.activePlanStatus !== 'approved'
      ) {
        return t('task.outcome.planApproval');
      }
      if (sessionStatus === 'waiting' && ctx?.isShapeAwaitingConfirm) {
        return t('task.outcome.intentConfirm');
      }
      if (sessionStatus === 'paused') return t('task.outcome.paused');
      if (sessionStatus === 'cancelled') return t('task.outcome.cancelled');
      return t('task.outcome.awaiting');
  }
}

export function formatOutcomeLabelZh(
  outcome: SessionHandoffOutcome,
  sessionStatus: WorkSessionStatus,
  policy?: Partial<WorkSessionPolicy>,
  ctx?: {
    readonly activePlanStatus?: SessionPlanStatus;
    readonly isShapeAwaitingConfirm?: boolean;
  },
): string {
  return formatOutcomeLabel(outcome, sessionStatus, policy, ctx);
}

export function formatHandoffOutcomeLabel(handoff: SessionHandoffView): string {
  return formatOutcomeLabel(handoff.outcome, handoff.currentSessionStatus, handoff.sessionPolicy, {
    ...(handoff.activePlanStatus ? { activePlanStatus: handoff.activePlanStatus } : {}),
    isShapeAwaitingConfirm: isHandoffShapeAwaitingConfirm(handoff),
  });
}

export interface HandoffDispositionItem {
  readonly target?: string;
  readonly tag?: string;
  readonly action: string;
  readonly reason?: string;
}

function formatDispositionBullet(item: HandoffDispositionItem): string {
  const target = item.target?.trim();
  const tag = item.tag?.replace(/^[\[【（(]+|[\]】）)]+$/gu, '').trim();
  const action = item.action.trim();
  const reason = item.reason?.trim();
  const tagSuffix = tag ? ` [${tag}]` : '';
  const reasonSuffix = reason ? ` — 依据：${reason}` : '';
  if (target) {
    return `- **${target}**${tagSuffix}：${action}${reasonSuffix}`;
  }
  return `- ${tag ? `[${tag}] ` : ''}${action}${reasonSuffix}`;
}

function formatStructuredMarkdown(parts: {
  readonly conclusion: string;
  readonly deliverables?: readonly HandoffDistillDeliverable[];
  readonly dispositions?: readonly HandoffDispositionItem[];
  readonly outputs?: readonly string[];
  readonly usage?: readonly string[];
  readonly nextStep?: string;
}): string {
  const conclusion = parts.conclusion.trim();
  const blocks: string[] = [];
  if (conclusion && !isPlaceholderSummaryText(conclusion)) {
    blocks.push(
      conclusion.includes('\n') ? `**结论**：\n\n${conclusion}` : `**结论**：${conclusion}`,
    );
  }
  const deliverables = (parts.deliverables ?? []).filter(
    (d) => d.url.trim().length > 0 && /^https?:\/\//iu.test(d.url.trim()),
  );
  if (deliverables.length > 0) {
    blocks.push(
      ['**交付产物**：', ...deliverables.slice(0, 16).map((d) => formatDeliverableBullet(d))].join(
        '\n',
      ),
    );
  }
  const dispositions = (parts.dispositions ?? []).filter(
    (d) => d.action.trim().length > 0 && !isPlaceholderSummaryText(d.action),
  );
  if (dispositions.length > 0) {
    blocks.push(
      ['**处置方案**：', ...dispositions.slice(0, 10).map((d) => formatDispositionBullet(d))].join(
        '\n',
      ),
    );
  }
  const usage = (parts.usage ?? [])
    .map((u) => u.trim())
    .filter((u) => u.length > 0 && !isPlaceholderSummaryText(u));
  if (usage.length > 0) {
    if (usage.length === 1 && !usage[0]!.includes('\n')) {
      blocks.push(`**Usage**：${usage[0]}`);
    } else if (usage.length === 1 && usage[0]!.includes('\n')) {
      blocks.push(`**Usage**：\n\n${usage[0]}`);
    } else {
      blocks.push(['**Usage**：', ...usage.slice(0, 8).map((u) => `- ${u}`)].join('\n'));
    }
  }
  const outputs = (parts.outputs ?? [])
    .map((o) => o.trim())
    .filter((o) => o.length > 0 && !isPlaceholderSummaryText(o));
  if (outputs.length > 0) {
    if (outputs.length === 1) {
      blocks.push(`**关键产出**：${outputs[0]}`);
    } else {
      blocks.push(['**关键产出**：', ...outputs.slice(0, 10).map((o) => `- ${o}`)].join('\n'));
    }
  }
  const nextStep = parts.nextStep?.trim();
  if (nextStep && !isPlaceholderSummaryText(nextStep)) {
    blocks.push(`**需关注与下一步**：${nextStep}`);
  }
  return blocks.join('\n\n');
}

function shouldUseLlmDistillation(
  outcome: SessionHandoffOutcome,
  rawText: string,
  tasks: readonly SessionTask[],
  hasPriorAssistantTurn = false,
  options?: {
    readonly sessionStatus?: WorkSessionStatus;
    readonly errorText?: string;
    readonly handoffSimpleWaitRule?: boolean;
    readonly hasInterruptedReason?: boolean;
    readonly hasDeniedPermissions?: boolean;
    readonly hasPendingDraftPlan?: boolean;
    readonly isShapeAwaitingConfirm?: boolean;
    readonly planGatePending?: boolean;
    readonly hasPendingGitDelivery?: boolean;
    readonly explicitNextStep?: string;
    readonly shortTaskFastPath?: boolean;
    readonly toolCallCount?: number;
  },
): boolean {
  const trimmed = rawText.trim();
  const hasCodeBlock = /```/u.test(trimmed);
  const hasTable = /\n\|[^\n]+\|/u.test(trimmed) || /^\|[^\n]+\|$/mu.test(trimmed);
  const headings = trimmed.match(/^#{1,4}\s+/gmu);
  const headingCount = headings?.length ?? 0;
  const listItemCount = trimmed.match(/^\s*(?:[-*•]|\d+[.)、])\s+/gmu)?.length ?? 0;
  const hasNestedList = /^[ \t]{2,}(?:[-*•]|\d+[.)、])\s+/mu.test(trimmed);
  const hasErrorSignal =
    Boolean(options?.errorText?.trim()) ||
    Boolean(options?.hasInterruptedReason) ||
    Boolean(options?.hasDeniedPermissions) ||
    HANDOFF_ERROR_CUE_RE.test(trimmed);

  const extractedChoiceCount = extractReplyQuickActionsFromText(trimmed).length;
  const nonEmptyLineCount = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean).length;
  const hasExplicitActionPrompt =
    /[?？]|请选择|请决定|请拍板|请确认|请告知|请指定/u.test(trimmed);

  // Short replies containing explicit multi-alternative user choices where regex found 0 options
  const multiAltChoiceRe =
    /(?:二选一|三选一|选哪个|选哪种|哪一个|which\s+one|还是|或者|\bor\b)/iu;
  const hasUnparsedMultiAltChoice =
    outcome === 'awaiting_action' &&
    trimmed.length >= 24 &&
    hasExplicitActionPrompt &&
    multiAltChoiceRe.test(trimmed) &&
    extractedChoiceCount === 0;

  // Opt-in Stage 4 fast-path (default OFF): evaluate strict ordinary-wait qualification BEFORE
  // the multi-task (>=2 keyed tasks) early LLM return. Any ambiguity routes to existing LLM path.
  if (options?.handoffSimpleWaitRule === true) {
    const hasFailedOrBlockedTask = tasks.some(
      (t) => t.status === 'failed' || t.status === 'blocked',
    );
    const hasPendingApproval = tasks.some((t) => t.status === 'waiting_approval');
    const hasPlanConfirmation = Boolean(
      options?.hasPendingDraftPlan ||
        options?.isShapeAwaitingConfirm ||
        options?.planGatePending,
    );
    const hasPendingGitDelivery = Boolean(options?.hasPendingGitDelivery);
    const hasExplicitNextStep = Boolean(
      options?.explicitNextStep?.trim() && !isPlaceholderSummaryText(options.explicitNextStep),
    );
    if (
      outcome === 'awaiting_action' &&
      options?.sessionStatus === 'waiting' &&
      trimmed.length > 0 &&
      trimmed.length < WAITING_SIMPLE_PLAIN_REPLY_LIMIT &&
      nonEmptyLineCount <= 2 &&
      !hasCodeBlock &&
      !hasTable &&
      headingCount === 0 &&
      listItemCount < 2 &&
      !hasNestedList &&
      extractedChoiceCount === 0 &&
      !hasErrorSignal &&
      !hasFailedOrBlockedTask &&
      !hasPendingApproval &&
      !hasPlanConfirmation &&
      !hasPendingGitDelivery &&
      !hasExplicitActionPrompt &&
      !hasUnparsedMultiAltChoice &&
      hasExplicitNextStep
    ) {
      return false;
    }
  }

  // Phase 4 D7 short-task completed fast-path: skip unnecessary LLM handoff_distill on clean
  // single-turn explicitly completed runs (<=2 tool calls, plain self-contained terminal reply
  // with no headings/lists/code/tables/action offers, no multi-task DAG, no errors/denials/pending
  // plans/approvals/git delivery) for 0ms LLM wait.
  const hasActionableFollowupOffer =
    /(?:如需|建议动作|后续建议|下一步可|请直接|请一并)/u.test(trimmed);
  if (
    options?.shortTaskFastPath === true &&
    outcome === 'done' &&
    options?.sessionStatus === 'done' &&
    !hasPriorAssistantTurn &&
    tasks.filter((t) => Boolean(t.key)).length <= 1 &&
    (options.toolCallCount === undefined ||
      options.toolCallCount <= SHORT_TASK_DONE_FASTPATH_MAX_TOOL_CALLS) &&
    trimmed.length > 0 &&
    trimmed.length <= SHORT_TASK_DONE_FASTPATH_REPLY_LIMIT &&
    headingCount === 0 &&
    listItemCount < 2 &&
    !hasCodeBlock &&
    !hasTable &&
    !hasNestedList &&
    !hasExplicitActionPrompt &&
    !hasUnparsedMultiAltChoice &&
    extractedChoiceCount === 0 &&
    !hasActionableFollowupOffer &&
    !options.errorText?.trim() &&
    !options.hasInterruptedReason &&
    !options.hasDeniedPermissions &&
    !options.hasPendingDraftPlan &&
    !options.isShapeAwaitingConfirm &&
    !options.planGatePending &&
    !options.hasPendingGitDelivery &&
    !tasks.some(
      (t) => t.status === 'failed' || t.status === 'blocked' || t.status === 'waiting_approval',
    )
  ) {
    return false;
  }

  if (tasks.filter((t) => Boolean(t.key)).length >= 2) return true;
  if (!trimmed) return false;
  if (outcome === 'done' && hasPriorAssistantTurn) return true;
  if (outcome === 'failed' && trimmed.length <= SHORT_PLAIN_REPLY_LIMIT) return false;

  // Simple waiting intermediate turn (<400 chars, <=2 lines of plain prose without
  // headings/code/tables/lists/choices/action prompts/errors):
  // skip LLM distillation and use fast heuristic summary directly.
  if (
    outcome === 'awaiting_action' &&
    options?.sessionStatus === 'waiting' &&
    trimmed.length < WAITING_SIMPLE_PLAIN_REPLY_LIMIT &&
    nonEmptyLineCount <= 2 &&
    !hasCodeBlock &&
    !hasTable &&
    headingCount === 0 &&
    listItemCount < 2 &&
    extractedChoiceCount === 0 &&
    !hasErrorSignal &&
    !hasExplicitActionPrompt &&
    !hasUnparsedMultiAltChoice
  ) {
    return false;
  }

  if (trimmed.length > SHORT_PLAIN_REPLY_LIMIT) return true;
  if (hasCodeBlock) return true;
  if (hasTable) return true;
  if (headingCount >= 2) return true;
  if (hasUnparsedMultiAltChoice) return true;
  return false;
}

function parseLlmDistillationResponse(
  rawText: string,
): {
  readonly headline: string;
  readonly conclusion: string;
  readonly deliverables?: readonly HandoffDistillDeliverable[];
  readonly dispositions?: readonly HandoffDispositionItem[];
  readonly outputs?: readonly string[];
  readonly usage?: readonly string[];
  readonly nextStep?: string;
  readonly quickActions?: readonly {
    readonly label: string;
    readonly prompt: string;
    readonly description?: string;
    readonly recommended?: boolean;
  }[];
} | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
      const headline = typeof parsed['headline'] === 'string' ? parsed['headline'].trim() : '';
      const conclusion =
        typeof parsed['conclusion'] === 'string' ? parsed['conclusion'].trim() : '';
      const rawDeliverables = Array.isArray(parsed['deliverables'])
        ? parsed['deliverables']
            .map((entry): HandoffDistillDeliverable | null => {
              if (typeof entry === 'string' && entry.trim()) {
                return extractDeliverablesFromText(entry.trim(), { maxItems: 1 })[0] ?? null;
              }
              if (!entry || typeof entry !== 'object') return null;
              const rec = entry as Record<string, unknown>;
              const rawUrl =
                (typeof rec['url'] === 'string' && rec['url'].trim()) ||
                (typeof rec['href'] === 'string' && rec['href'].trim()) ||
                (typeof rec['link'] === 'string' && rec['link'].trim()) ||
                '';
              const rawLabel =
                (typeof rec['label'] === 'string' && rec['label'].trim()) ||
                (typeof rec['title'] === 'string' && rec['title'].trim()) ||
                (typeof rec['name'] === 'string' && rec['name'].trim()) ||
                '';
              const extracted = extractDeliverablesFromText(rawUrl || rawLabel, { maxItems: 1 })[0];
              if (!extracted) return null;
              const repo = typeof rec['repo'] === 'string' ? rec['repo'].trim() : '';
              const label =
                rawLabel && !/^https?:\/\//iu.test(rawLabel)
                  ? repo && !rawLabel.toLowerCase().includes(repo.toLowerCase())
                    ? `${repo} ${rawLabel}`.slice(0, 72)
                    : rawLabel.slice(0, 72)
                  : extracted.label;
              const rawKind =
                typeof rec['kind'] === 'string'
                  ? rec['kind'].trim().toLowerCase()
                  : typeof rec['type'] === 'string'
                    ? rec['type'].trim().toLowerCase()
                    : '';
              const kind =
                rawKind === 'mr' ||
                rawKind === 'pr' ||
                rawKind === 'issue' ||
                rawKind === 'preview' ||
                rawKind === 'doc' ||
                rawKind === 'link'
                  ? rawKind
                  : extracted.kind;
              const detail =
                (typeof rec['detail'] === 'string' && rec['detail'].trim()) ||
                (typeof rec['status'] === 'string' && rec['status'].trim()) ||
                (typeof rec['description'] === 'string' && rec['description'].trim()) ||
                undefined;
              return {
                label,
                url: extracted.url,
                ...(kind ? { kind } : {}),
                ...(detail ? { detail: clipText(detail, 120) } : {}),
              };
            })
            .filter((x): x is HandoffDistillDeliverable => x !== null)
        : [];
      const rawDispositions = Array.isArray(parsed['dispositions'])
        ? parsed['dispositions']
            .map((entry): HandoffDispositionItem | null => {
              if (typeof entry === 'string' && entry.trim()) {
                return { action: clipText(entry.trim(), 320) };
              }
              if (!entry || typeof entry !== 'object') return null;
              const rec = entry as Record<string, unknown>;
              const action = typeof rec['action'] === 'string' ? rec['action'].trim() : '';
              if (!action) return null;
              const target =
                typeof rec['target'] === 'string' && rec['target'].trim()
                  ? clipText(rec['target'].trim(), 90)
                  : undefined;
              const rawTag =
                typeof rec['tag'] === 'string' && rec['tag'].trim()
                  ? rec['tag'].trim()
                  : typeof rec['stance'] === 'string' && rec['stance'].trim()
                    ? rec['stance'].trim()
                    : undefined;
              const tag = rawTag
                ? clipText(rawTag.replace(/^[\[【（(]+|[\]】）)]+$/gu, '').trim(), 16)
                : undefined;
              const reason =
                typeof rec['reason'] === 'string' && rec['reason'].trim()
                  ? clipText(rec['reason'].trim(), 200)
                  : undefined;
              return {
                ...(target ? { target } : {}),
                ...(tag ? { tag } : {}),
                action: clipText(action, 320),
                ...(reason ? { reason } : {}),
              };
            })
            .filter((x): x is HandoffDispositionItem => x !== null)
        : [];
      const outputs = Array.isArray(parsed['outputs'])
        ? parsed['outputs']
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
            .filter((item) => !isPlaceholderSummaryText(item))
        : typeof parsed['outputs'] === 'string' &&
            parsed['outputs'].trim() &&
            !isPlaceholderSummaryText(parsed['outputs'])
          ? [parsed['outputs'].trim()]
          : [];
      const usage = Array.isArray(parsed['usage'])
        ? parsed['usage']
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
            .filter((item) => !isPlaceholderSummaryText(item))
        : typeof parsed['usage'] === 'string' &&
            parsed['usage'].trim() &&
            !isPlaceholderSummaryText(parsed['usage'])
          ? [parsed['usage'].trim()]
          : [];
      const nextStep =
        typeof parsed['nextStep'] === 'string' &&
        parsed['nextStep'].trim() &&
        !isPlaceholderSummaryText(parsed['nextStep'])
          ? parsed['nextStep'].trim()
          : undefined;
      const rawQuickActions = Array.isArray(parsed['quickActions'])
        ? parsed['quickActions']
            .map((entry) => {
              if (!entry || typeof entry !== 'object') return null;
              const rec = entry as Record<string, unknown>;
              const label = typeof rec['label'] === 'string' ? rec['label'].trim() : '';
              const prompt = typeof rec['prompt'] === 'string' ? rec['prompt'].trim() : '';
              if (!label || !prompt) return null;
              const description =
                typeof rec['description'] === 'string' && rec['description'].trim()
                  ? rec['description'].trim()
                  : undefined;
              const recommended = rec['recommended'] === true;
              return {
                label,
                prompt,
                ...(description ? { description } : {}),
                ...(recommended ? { recommended: true } : {}),
              };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null)
        : [];
      if (headline) {
        return {
          headline: clipText(headline, 110),
          conclusion: conclusion ? clipText(conclusion, 800) : '',
          ...(rawDeliverables.length > 0 ? { deliverables: rawDeliverables.slice(0, 16) } : {}),
          ...(rawDispositions.length > 0 ? { dispositions: rawDispositions.slice(0, 10) } : {}),
          ...(outputs.length > 0 ? { outputs: outputs.slice(0, 10) } : {}),
          ...(usage.length > 0 ? { usage: usage.slice(0, 8) } : {}),
          ...(nextStep ? { nextStep: clipText(nextStep, 500) } : {}),
          ...(rawQuickActions.length > 0 ? { quickActions: rawQuickActions.slice(0, MAX_RAW_LLM_QUICK_ACTIONS) } : {}),
        };
      }
    } catch {
      // Fall through to structured markdown check below
    }
  }

  // Accept clean non-JSON 3-section Chinese markdown if model followed prose form
  if (trimmed.includes('结论') && trimmed.length <= 2400 && !trimmed.includes('```')) {
    const firstLine = stripMarkdownNoise(trimmed.split(/\r?\n/u)[0] ?? trimmed).replace(
      /^结论[:：]\s*/u,
      '',
    );
    if (firstLine.length >= 4) {
      return {
        headline: clipText(firstLine, 110),
        conclusion: prepareStructuredMarkdownBody(trimmed, 1600),
      };
    }
  }

  return null;
}

/**
 * Owns the post-turn / post-run human-readable summary generation, persistent Inbox
 * (`session_handoffs`), non-blocking Main digest packet building, and in-place quick
 * disposition helpers shared across TUI, REPL, CLI, and MCP plugins.
 */
const HANDOFF_DISTILL_DEDUP_TTL_MS = 15 * 60_000;
const HANDOFF_DISTILL_DEDUP_MAX_ENTRIES = 128;

export class SessionHandoffService {
  private readonly listeners = new Set<(event: SessionHandoffEvent) => void>();
  private readonly distillTimeoutMs: number;
  private readonly hasExplicitDistillTimeout: boolean;
  private readonly immediateHandoffGraceMs: number;
  private readonly decisions: DecisionService | undefined;
  private readonly roles: RoleService | undefined;
  private readonly prompts: PromptService | undefined;
  private readonly efficiencyFlags: EfficiencyFlags;
  private readonly envOverride: Readonly<Record<string, string | undefined>> | undefined;
  private readonly immediateHandoffEnabledOverride: boolean | undefined;
  private readonly shortTaskFastPathEnabledOverride: boolean | undefined;
  private readonly handoffVersionBySession = new Map<string, number>();
  private readonly pendingEnrichmentsBySession = new Map<
    string,
    {
      readonly handoffId: string;
      readonly version: number;
      readonly controller: AbortController;
      readonly promise: Promise<void>;
    }
  >();
  private closed = false;
  private discardedLateSummaries = 0;
  private isSessionRunningProvider: ((workSessionId: string) => boolean) | undefined;
  private showDonePostCompletionActionsProvider:
    | ((domainId?: string) => boolean)
    | undefined;
  private readonly distillDedupCache = new Map<
    string,
    { readonly fingerprint: string; readonly result: StructuredSummaryResult; readonly expiresAt: number }
  >();

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    private readonly workSessions: WorkSessionService,
    private readonly checkpoints: CheckpointService,
    options: SessionHandoffServiceOptions = {},
  ) {
    this.hasExplicitDistillTimeout = options.distillTimeoutMs !== undefined;
    this.distillTimeoutMs = options.distillTimeoutMs ?? DEFAULT_DISTILL_TIMEOUT_MS;
    this.immediateHandoffGraceMs =
      options.immediateHandoffGraceMs !== undefined
        ? Math.max(0, Math.trunc(options.immediateHandoffGraceMs))
        : 50;
    this.decisions = options.decisions;
    this.roles = options.roles;
    this.prompts = options.prompts;
    this.efficiencyFlags = options.efficiencyFlags ?? DEFAULT_EFFICIENCY_FLAGS;
    this.envOverride = options.env;
    this.immediateHandoffEnabledOverride = options.immediateHandoffEnabled;
    this.shortTaskFastPathEnabledOverride = options.shortTaskFastPathEnabled;
  }

  isImmediateHandoffEnabled(): boolean {
    return resolveImmediateHandoffEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.immediateHandoffEnabledOverride !== undefined
        ? { override: this.immediateHandoffEnabledOverride }
        : {}),
    });
  }

  isShortTaskFastPathEnabled(): boolean {
    return resolveShortTaskFastPathEnabled({
      ...(this.envOverride ? { env: this.envOverride } : {}),
      ...(this.shortTaskFastPathEnabledOverride !== undefined
        ? { override: this.shortTaskFastPathEnabledOverride }
        : {}),
    });
  }

  setIsSessionRunningProvider(provider: ((workSessionId: string) => boolean) | undefined): void {
    this.isSessionRunningProvider = provider;
  }

  getHandoffVersion(workSessionId: string): number {
    return this.handoffVersionBySession.get(workSessionId) ?? 0;
  }

  getDiscardedLateSummaryCount(): number {
    return this.discardedLateSummaries;
  }

  invalidateSessionHandoffVersion(workSessionId: string): number {
    const next = (this.handoffVersionBySession.get(workSessionId) ?? 0) + 1;
    this.handoffVersionBySession.set(workSessionId, next);
    const pending = this.pendingEnrichmentsBySession.get(workSessionId);
    if (pending && pending.version < next) {
      if (!pending.controller.signal.aborted) {
        pending.controller.abort(new Error('Handoff version invalidated'));
      }
      this.pendingEnrichmentsBySession.delete(workSessionId);
    }
    return next;
  }

  async waitForPendingEnrichments(workSessionId?: string): Promise<void> {
    if (workSessionId) {
      const pending = this.pendingEnrichmentsBySession.get(workSessionId);
      if (pending) {
        await pending.promise.catch(() => {});
      }
      return;
    }
    const all = [...this.pendingEnrichmentsBySession.values()].map((p) => p.promise);
    await Promise.allSettled(all);
  }

  close(): void {
    this.closed = true;
    for (const pending of this.pendingEnrichmentsBySession.values()) {
      if (!pending.controller.signal.aborted) {
        pending.controller.abort(new Error('SessionHandoffService closed'));
      }
    }
    this.pendingEnrichmentsBySession.clear();
  }

  setShowDonePostCompletionActionsProvider(
    provider: ((domainId?: string) => boolean) | undefined,
  ): void {
    this.showDonePostCompletionActionsProvider = provider;
  }

  private shouldIncludeDonePostCompletionActions(domainId?: string): boolean {
    return this.showDonePostCompletionActionsProvider
      ? this.showDonePostCompletionActionsProvider(domainId)
      : true;
  }

  subscribe(listener: (event: SessionHandoffEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: SessionHandoffEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener failures must never disrupt handoff persistence
      }
    }
  }

  private inspectSessionConfirmationContext(session: WorkSession): {
    readonly activePlanStatus?: SessionPlanStatus;
    readonly hasPendingDraftPlan: boolean;
    readonly hasApprovedPlan: boolean;
    readonly isShapeAwaitingConfirm: boolean;
  } {
    const plan = this.store.getSessionPlan(session.id, session.activePlanVersion ?? undefined);
    const activePlanStatus = plan?.status;
    const hasPendingDraftPlan = activePlanStatus === 'draft';
    const hasApprovedPlan = activePlanStatus === 'approved';
    const planGatePending =
      hasPendingDraftPlan ||
      (session.policy.phaseGate === 'plan_approval' && !hasApprovedPlan);
    let isShapeAwaitingConfirm = false;
    if (session.policy.preset === 'shape' && session.status === 'waiting' && !planGatePending) {
      const msgs = this.store.listMessages(session.transcriptSessionId);
      const userCount = msgs.filter((m) => m.role === 'user').length;
      const assistantCount = msgs.filter(
        (m) => m.role === 'assistant' && m.content.trim().length > 0,
      ).length;
      isShapeAwaitingConfirm = userCount <= 1 && assistantCount >= 1;
    }
    return {
      ...(activePlanStatus ? { activePlanStatus } : {}),
      hasPendingDraftPlan,
      hasApprovedPlan,
      isShapeAwaitingConfirm,
    };
  }

  private buildHeuristicSummary(
    session: WorkSession,
    outcome: SessionHandoffOutcome,
    input: RecordBackgroundFinishInput,
    tasks: readonly SessionTask[],
    checkpoint: SessionCheckpoint | undefined,
  ): StructuredSummaryResult {
    const confirmCtx = this.inspectSessionConfirmationContext(session);
    const keyedTasks = tasks.filter((t) => Boolean(t.key));
    const rawArtifacts: string[] = [
      ...(input.directArtifacts ?? []),
      ...extractArtifactsFromText(input.replyText),
      ...extractArtifactsFromText(input.directSummary),
    ];
    for (const item of keyedTasks) {
      for (const a of item.artifacts) {
        if (a.trim()) rawArtifacts.push(a.trim());
      }
    }
    const artifactList = sanitizeArtifacts(rawArtifacts, { maxItems: 12 });
    const heuristicDeliverables = mergeDeliverables(undefined, [
      input.replyText,
      input.directSummary,
      ...artifactList,
    ]);
    const isDoneTurn = outcome === 'done' || session.status === 'done';
    const isShipPreset = session.policy.preset === 'ship';
    const isAwaitingDraftPlanApproval =
      session.status === 'waiting' &&
      confirmCtx.hasPendingDraftPlan &&
      !confirmCtx.hasApprovedPlan;
    const isPlanGatePending =
      isAwaitingDraftPlanApproval ||
      (session.status === 'waiting' &&
        session.policy.phaseGate === 'plan_approval' &&
        !confirmCtx.hasApprovedPlan);
    const canPromoteKeepLocal =
      !isDoneTurn &&
      canTransitionWorkSession(session.status, 'done') &&
      !isPlanGatePending;
    const extractedReplies = (() => {
      const fromReplyText = extractStructuredQuickActionsBlock(input.replyText, {
        promoteKeepLocalToComplete: canPromoteKeepLocal,
      });
      if (fromReplyText.length > 0) return fromReplyText;
      return extractStructuredQuickActionsBlock(input.directSummary, {
        promoteKeepLocalToComplete: canPromoteKeepLocal,
      });
    })();
    const allowGitDeliveryActions =
      (isDoneTurn || isShipPreset) && !isAwaitingDraftPlanApproval;
    const contextualReplies = allowGitDeliveryActions
      ? mergeGitDeliveryQuickActions(extractedReplies, input.gitDelivery, {
          allowAppendWithExistingReplies: isDoneTurn,
          promoteKeepLocalToComplete: canPromoteKeepLocal,
        })
      : sanitizeContextualReplyActions(extractedReplies, MAX_CONTEXTUAL_REPLY_ACTIONS, {
          promoteKeepLocalToComplete: canPromoteKeepLocal,
        });
    const quickActions = buildQuickActionsForHandoff({
      workSessionStatus: session.status,
      outcome,
      ...(session.policy.phaseGate ? { phaseGate: session.policy.phaseGate } : {}),
      hasPendingDraftPlan: confirmCtx.hasPendingDraftPlan,
      hasApprovedPlan: confirmCtx.hasApprovedPlan,
      isShapeAwaitingConfirm: confirmCtx.isShapeAwaitingConfirm,
      contextualReplies,
      includeDonePostCompletionActions: this.shouldIncludeDonePostCompletionActions(
        session.domainId,
      ),
    });
    const followUpHint = defaultFollowUpHint(session, outcome, {
      ...confirmCtx,
      hasContextualReplies: quickActions.some(isContextualQuickAction),
    });

    if (outcome === 'failed') {
      const errMsg = clipText(input.error?.trim() || '后台执行发生未知错误', 220);
      const failedTasks = keyedTasks.filter((t) => t.status === 'failed');
      const outputs: string[] = failedTasks.map(
        (t) => `[${t.key}] ${t.title}：${clipText(t.error ?? '失败', 100)}`,
      );
      const runProgress = input.progressSummary?.trim() || this.summarizeLatestFailedRun(session.id);
      if (runProgress) outputs.push(`中断前进度：${runProgress}`);
      if (input.partialReplyText?.trim()) {
        outputs.push(`中断前部分输出：${clipText(stripMarkdownNoise(input.partialReplyText), 180)}`);
      }
      const wsTranscript = this.store.getSession(session.transcriptSessionId);
      const hasSavedAcpSession = Boolean(wsTranscript?.acpSessionId);
      const nextStep = hasSavedAcpSession
        ? '执行失败（已保留原 ACP 会话与中断前进度）：可在收件箱按 r 原会话续跑、f 补充追问，或 c 交主会话排障。'
        : followUpHint;
      return {
        headline: clipText(`执行失败：${errMsg}`, 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: `${session.code}（${session.title}）执行失败：${errMsg}`,
          ...(outputs.length > 0 ? { outputs } : {}),
          nextStep,
        }),
        artifacts: artifactList,
        followUpHint: nextStep,
        quickActions,
        summarySource: 'heuristic',
      };
    }

    if (outcome === 'blocked') {
      const blocker =
        input.interruptedReason?.trim() ||
        checkpoint?.blockers[0] ||
        stripMarkdownNoise(input.replyText ?? '') ||
        '需要外部决策或补充信息后继续';
      const blockedOutputs: string[] = [];
      if (input.deniedPermissions && input.deniedPermissions.length > 0) {
        const deniedItems = input.deniedPermissions.slice(0, 4).map((d) => {
          const title = d.toolTitle?.replace(/\s+/gu, ' ').trim();
          const clipped = title && title.length > 60 ? `${title.slice(0, 59)}…` : title;
          return `${d.toolName ?? 'tool'}${clipped ? `(${clipped})` : ''}${d.reason ? ` — ${d.reason}` : ''}`;
        });
        blockedOutputs.push(`被拦截工具：${deniedItems.join('；')}`);
      }
      if (artifactList.length > 0) {
        blockedOutputs.push(`产物：${artifactList.join(', ')}`);
      }
      return {
        headline: clipText(`受阻待确认：${blocker}`, 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: `${session.code}（${session.title}）当前受阻：${clipText(blocker, 260)}`,
          ...(blockedOutputs.length > 0 ? { outputs: blockedOutputs } : {}),
          nextStep: checkpoint?.nextAction ? clipText(checkpoint.nextAction, 200) : followUpHint,
        }),
        artifacts: artifactList,
        followUpHint: checkpoint?.nextAction ? clipText(checkpoint.nextAction, 200) : followUpHint,
        quickActions,
        summarySource: 'heuristic',
      };
    }

    if (session.status === 'paused') {
      const pauseReason =
        input.interruptedReason?.trim() ||
        checkpoint?.blockers[0] ||
        input.error?.trim() ||
        stripMarkdownNoise(input.replyText ?? '') ||
        '任务执行受阻已暂停，待处理问题后继续';
      const pausedOutputs: string[] = [];
      for (const item of keyedTasks.slice(0, 10)) {
        if (item.status === 'failed') {
          pausedOutputs.push(
            `[${item.key}] ${item.title} (失败 · 已尝试 ${item.attempts} 次)：${clipText(item.error ?? '失败', 160)}`,
          );
        } else if (item.status === 'done') {
          pausedOutputs.push(
            `[${item.key}] ${item.title} (done)：${clipText(stripMarkdownNoise(item.summary ?? '已完成'), 120)}`,
          );
        }
      }
      if (artifactList.length > 0) {
        pausedOutputs.push(`涉及文件：${artifactList.slice(0, 10).join(', ')}`);
      }
      const nextStep = checkpoint?.nextAction ? clipText(checkpoint.nextAction, 240) : followUpHint;
      return {
        headline: clipText(`任务已暂停：${pauseReason}`, 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: `${session.code}（${session.title}）已暂停：${clipText(pauseReason, 320)}`,
          ...(pausedOutputs.length > 0 ? { outputs: pausedOutputs } : {}),
          nextStep,
        }),
        artifacts: artifactList,
        followUpHint: nextStep,
        quickActions,
        summarySource: 'heuristic',
      };
    }

    const directRawReply = input.replyText?.trim() || input.directSummary?.trim();
    if (directRawReply) {
      const headlineBase =
        stripMarkdownNoise(directRawReply) || `${session.code} 本轮执行已完成。`;
      const hasActionableGitDelivery =
        allowGitDeliveryActions && Boolean(input.gitDelivery?.hasPendingDelivery);
      const deliveryNote =
        hasActionableGitDelivery && input.gitDelivery?.summaryLine
          ? `\n\nGit 交付状态（实测）：${input.gitDelivery.summaryLine}`
          : '';
      const deliveryNextStep = hasActionableGitDelivery
        ? '目标仓库仍有未提交/未合入/未推送改动，请先确认提交、合入或推送方式。'
        : undefined;
      return {
        headline: clipText(headlineBase, 110),
        summaryMarkdown: `${directRawReply}${deliveryNote}`,
        artifacts: artifactList,
        followUpHint: deliveryNextStep ?? followUpHint,
        quickActions,
        summarySource: 'heuristic',
      };
    }

    const outputs: string[] = [];
    if (keyedTasks.length > 0) {
      const taskTree = buildSessionTaskTree(tasks);
      const taskSummary = summarizeSessionTasks(tasks);
      const actionableKeyedTasks = flattenActionableSessionTasks(taskTree).filter((t) =>
        Boolean(t.key),
      );
      const displayKeyedTasks = actionableKeyedTasks.length > 0 ? actionableKeyedTasks : keyedTasks;
      for (const item of displayKeyedTasks.slice(0, 10)) {
        const desc = item.summary
          ? clipText(stripMarkdownNoise(item.summary), 240)
          : item.error
            ? `失败：${clipText(item.error, 160)}`
            : item.status;
        outputs.push(`[${item.key}] ${item.title} (${item.status})：${desc}`);
      }
      if (isDoneTurn && input.gitDelivery?.hasPendingDelivery && input.gitDelivery.summaryLine) {
        outputs.push(`Git 交付状态（实测）：${input.gitDelivery.summaryLine}`);
      }
      if (artifactList.length > 0) {
        outputs.push(`涉及文件：${artifactList.slice(0, 10).join(', ')}`);
      }
      const conclusionSource =
        session.verificationSummary?.trim() ||
        `已完成 ${taskSummary.done}/${taskSummary.total} 个子任务${taskSummary.skipped > 0 ? `（跳过 ${taskSummary.skipped} 个）` : ''}（当前状态：${session.status}）。`;
      const nextStep =
        isDoneTurn && input.gitDelivery?.hasPendingDelivery
          ? '目标仓库仍有未提交/未合入/未推送改动，请先确认提交、合入或推送方式。'
          : checkpoint?.nextAction && outcome !== 'done' && outcome !== 'awaiting_action'
            ? clipText(checkpoint.nextAction, 320)
            : this.efficiencyFlags.handoffSimpleWaitRule &&
                outcome === 'awaiting_action' &&
                session.status === 'waiting'
              ? (checkpoint?.nextAction?.trim()
                  ? clipText(checkpoint.nextAction.trim(), 320)
                  : followUpHint)
              : undefined;
      return {
        headline: clipText(stripMarkdownNoise(conclusionSource), 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: conclusionSource,
          ...(heuristicDeliverables.length > 0 ? { deliverables: heuristicDeliverables } : {}),
          outputs,
          ...(nextStep ? { nextStep } : {}),
        }),
        artifacts: artifactList,
        followUpHint: nextStep ?? followUpHint,
        quickActions,
        summarySource: 'heuristic',
      };
    }

    const usableCheckpointSummary =
      checkpoint?.contextSummary?.trim() &&
      !/^Orchestrator turn synced\b/iu.test(checkpoint.contextSummary.trim())
        ? checkpoint.contextSummary.trim()
        : undefined;

    const rawSource =
      input.interruptedReason?.trim() ||
      session.verificationSummary?.trim() ||
      usableCheckpointSummary ||
      `${session.code} 本轮执行已结束（当前状态：${session.status}）。`;

    const headlineBase = stripMarkdownNoise(rawSource) || `${session.code} 本轮执行已完成。`;
    const deliveryNextStep =
      isDoneTurn && input.gitDelivery?.hasPendingDelivery
        ? '目标仓库仍有未提交/未合入/未推送改动，请先确认提交、合入或推送方式。'
        : undefined;

    return {
      headline: clipText(headlineBase, 110),
      summaryMarkdown: rawSource,
      artifacts: artifactList,
      followUpHint: deliveryNextStep ?? followUpHint,
      quickActions,
      summarySource: 'heuristic',
    };
  }

  private summarizeLatestFailedRun(workSessionId: string): string | undefined {
    const latestRun = this.store.listRuns({ workSessionId, limit: 1 })[0];
    if (!latestRun) return undefined;
    const events = this.store.listRunEvents(latestRun.id);
    let started = 0;
    let completed = 0;
    const recentTitles: string[] = [];
    for (const ev of events) {
      if (ev.type === 'tool.started') {
        started += 1;
        const name = typeof ev.payload['toolName'] === 'string' ? ev.payload['toolName'] : 'tool';
        const title =
          typeof ev.payload['title'] === 'string' && ev.payload['title'].trim()
            ? clipText(ev.payload['title'], 56)
            : '';
        recentTitles.push(title ? `${name}(${title})` : name);
        if (recentTitles.length > 3) recentTitles.shift();
      } else if (ev.type === 'tool.completed') {
        completed += 1;
      }
    }
    if (started === 0) return undefined;
    const tail = recentTitles.length > 0 ? `，最近：${recentTitles.join(' → ')}` : '';
    return `已执行 ${started} 次工具（完成 ${completed} 次${tail}）`;
  }

  private getPriorAssistantContextForDone(
    session: WorkSession,
    latestReply: string | undefined,
  ): string | undefined {
    const messages = this.store.listMessages(session.transcriptSessionId);
    const normalizedLatest = latestReply?.trim() ?? '';
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.role !== 'assistant') continue;
      const body = m.content.trim();
      if (!body) continue;
      if (normalizedLatest && body === normalizedLatest) continue;
      return body.slice(0, 1800);
    }
    return undefined;
  }

  private async tryDistillWithLlm(
    session: WorkSession,
    outcome: SessionHandoffOutcome,
    input: RecordBackgroundFinishInput,
    tasks: readonly SessionTask[],
    checkpoint: SessionCheckpoint | undefined,
    heuristic: StructuredSummaryResult,
    priorAssistantContext?: string,
    enrichmentSignal?: AbortSignal,
  ): Promise<DistillAttemptResult> {
    const confirmCtx = this.inspectSessionConfirmationContext(session);
    const rawReply = input.replyText?.trim() || input.directSummary?.trim();
    const keyedTasks = tasks.filter((t) => Boolean(t.key));

    // Skip expensive LLM distillation when there is no meaningful content beyond heuristic summary
    if (
      !rawReply &&
      !input.error?.trim() &&
      keyedTasks.length === 0 &&
      !(input.gitDelivery && input.gitDelivery.repos.length > 0) &&
      !priorAssistantContext
    ) {
      return { result: null };
    }

    const dedupFingerprint = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          outcome,
          status: session.status,
          hasPendingDraftPlan: confirmCtx.hasPendingDraftPlan,
          hasApprovedPlan: confirmCtx.hasApprovedPlan,
          error: input.error?.trim() ?? '',
          rawReply: rawReply ?? '',
          priorAssistantContext: outcome === 'done' ? (priorAssistantContext ?? '') : '',
          tasks: keyedTasks.slice(0, 8).map((s) => `${s.key}:${s.status}:${s.summary ?? ''}:${s.error ?? ''}`),
          git: input.gitDelivery?.summaryLine ?? '',
          blockers: checkpoint?.blockers ?? [],
        }),
        'utf8',
      )
      .digest('hex');

    const cachedDistill = this.distillDedupCache.get(session.id);
    if (
      cachedDistill &&
      cachedDistill.fingerprint === dedupFingerprint &&
      Date.now() < cachedDistill.expiresAt
    ) {
      return { result: cachedDistill.result };
    }

    const sourceBlocks: string[] = [
      `工作会话：${session.code} — ${session.title}`,
      `原始目标：${clipText(session.goal, 400)}`,
      `当前状态：${session.status}（结局分类：${formatOutcomeLabelZh(outcome, session.status, session.policy, confirmCtx)}）`,
    ];
    if (input.error?.trim()) {
      sourceBlocks.push(`报错信息：${clipText(input.error.trim(), 500)}`);
    }
    if (rawReply) {
      const trimmedReply = trimReplyForHandoffDistill(rawReply, HANDOFF_DISTILL_REPLY_MAX_CHARS);
      sourceBlocks.push(
        `本轮最新回复原文节选（结论、处置方案与快捷项必须以本轮为准）：\n${trimmedReply}`,
      );
    }
    if (keyedTasks.length > 0) {
      sourceBlocks.push(
        '会话内任务列表（仅作背景参考，勿复用已过时的历史处置选项）：',
        ...keyedTasks.slice(0, 8).map((s) => {
          const detail = s.summary
            ? clipText(s.summary, 240)
            : s.error
              ? `错误：${clipText(s.error, 160)}`
              : s.status;
          return `- [${s.key}] (${s.status}) ${s.title}: ${detail}`;
        }),
      );
    }
    if (outcome === 'done' && priorAssistantContext) {
      sourceBlocks.push(
        `前期实现与说明节选（仅用于在最终完成时提炼 Usage，勿把已完成交付步骤当成待确认项）：\n${priorAssistantContext}`,
      );
    }
    if (checkpoint?.blockers.length) {
      sourceBlocks.push(`阻塞项：${checkpoint.blockers.join('；')}`);
    }
    if (heuristic.artifacts.length > 0) {
      sourceBlocks.push(`已识别产物：${heuristic.artifacts.join(', ')}`);
    }
    if (input.gitDelivery && input.gitDelivery.repos.length > 0) {
      sourceBlocks.push(
        [
          '工作区 Git 交付现状（系统实测，优先级高于自由文本）：',
          ...input.gitDelivery.repos.map((r) => `- ${formatRepoDeliveryLine(r)}`),
        ].join('\n'),
      );
    }

    const systemPrompt = [
      ORC_HANDOFF_SUMMARIZER_MARKER,
      '你是 orc 工作会话的快捷操作与元数据提炼器。处置框已直接展示后台会话的完整原回复，你不需要重写正文或总结背景，只需精准提炼一句话标题、可点击交付链接和供用户一键拍板的快捷操作。',
      '严格要求：',
      '1. 只输出一个 JSON 对象，格式为：{"headline":"一句不超过50字的人话结论","deliverables":[{"label":"仓库/文档名与编号如 api-service MR !11","url":"原文中的完整 http(s):// 链接（严禁截断或省略域名）","kind":"mr|pr|issue|preview|doc|link","detail":"状态或简注（可省）"}],"nextStep":"仅在仍需用户拍板/确认时写1句提示，无待确认则空字符串","quickActions":[{"label":"不超过18字的清晰按钮名（如 方案 A：收口到 Release）","prompt":"用户点选后发给该后台会话的明确指令","description":"一句话简述该选项做法与利弊（不超过65字，可省）","recommended":true}]}。',
      '2. 极简隐藏原则（无必要一律置空，禁止凑数）：',
      '   - deliverables：凡原文存在可操作的外部交付链接（MR/PR/Issue/工单/部署预览/文档 URL 等），必须逐条提取并完整保留原始 http(s):// URL，严禁省略或只留 !11/#42 短号；无此类链接时输出 []。',
      '   - nextStep：仅写明确待用户确认/拍板的事项；若会话已 done 且无待确认项，必须输出 ""（严禁把“重启生效/如何使用/可标已读/归档”写进 nextStep）。',
      '3. quickActions 最多 5 项：',
      '   - 仅当原文明确列出待用户抉择的选项/方案（如 [1]/[2]/①/②/方案 A/方案 B/二选一/待拍板/待确认动作）或存在待确认的未提交/未合入/未推送 Git 交付动作时输出；纯陈述性汇报、已完成且无后续抉择时必须输出 []。',
      '   - 严格禁止输出无用占位项、普通实施步骤列表（1. 2. 3.）或与系统按钮（批准方案并执行/验收完成/标已读/归档/取消）重复的项。',
      '   - label 必须简洁直观且各选项互异（直接带方案标识与核心动作，如「方案 A：收口到 Release」「方案 B：保留双写」「先发 moss v2 止血」），严禁多个选项复用同一冗长前缀导致截断；description 用一句话写清差异或依据；保留原文 recommended 标记。若存在未提交/未合入/未推送改动，优先保留完整收尾项为 recommended: true；若明确推荐多项一并执行，可同时将多个对应选项标为 recommended: true。',
      ...(confirmCtx.hasPendingDraftPlan
        ? [
            '   - 当前会话已有待审方案草案：若方案已定稿且无互斥分支需用户拍板，请输出 quickActions: []（系统会自动提供「批准方案并执行」按钮）；若用户仍需在多个具体选项/方案间抉择（如方案一/方案二），则仅输出这些具体选项，切勿再额外添加通用的「批准方案并执行」按钮。',
          ]
        : []),
      '4. 禁止编造原文没有的事实；如果会话处于 waiting/paused/blocked（非 done），headline 必须如实体现“待确认/待继续”而非宣称已彻底完结。若输入包含“工作区 Git 交付现状（系统实测）”且存在未提交/未合入/未推送改动，给出可执行 quickActions。',
      '5. 并发会话隔离约束：如检测到与本会话改动无关的未推送提交，提醒可能是其他并发会话合入的无关提交，建议核对后再决定是否推送，切勿擅自推走无关改动。',
      '6. 多轮会话最新优先：当会话包含历史子任务时，headline、deliverables、nextStep 与 quickActions 必须严格基于「本轮最新回复原文」生成，禁止照搬过往轮次的处置内容。',
    ].join('\n');

    let parsed: ReturnType<typeof parseLlmDistillationResponse> = null;
    let failureReason: 'timeout' | 'failed' = 'failed';

    if (this.decisions) {
      const domainSlug = this.store.getDomainById(session.domainId)?.slug;
      const transcript = this.store.getSession(session.transcriptSessionId);
      const decisionOutcome = await this.decisions.decideHandoffDistill(
        {
          promptBody: sourceBlocks.join('\n\n'),
          systemMarker: ORC_HANDOFF_SUMMARIZER_MARKER,
          systemPrompt,
          parseFallbackProse: (rawText) => {
            const p = parseLlmDistillationResponse(rawText);
            return p ? { ...p, confidence: 'medium' } : null;
          },
        },
        {
          domainId: session.domainId,
          ...(domainSlug ? { domainSlug } : {}),
          workSessionId: session.id,
          sessionId: session.transcriptSessionId,
          ...(transcript?.binding ? { sessionBinding: transcript.binding } : {}),
          cwd: session.cwd,
          ...(this.hasExplicitDistillTimeout
            ? { timeoutMsOverride: this.distillTimeoutMs }
            : {}),
          ...(enrichmentSignal ? { signal: enrichmentSignal } : {}),
        },
      );
      parsed = decisionOutcome.result;
      if (!parsed) {
        failureReason = /timeout/iu.test(decisionOutcome.fallbackReason ?? '')
          ? 'timeout'
          : 'failed';
      }
    } else {
      const domain = this.store.getDomainById(session.domainId) ?? this.domains.resolve();
      const transcript = this.store.getSession(session.transcriptSessionId);

      let resolved: ReturnType<AgentService['resolveBinding']> | undefined;
      let effectiveReasoningEffort: NonNullable<ReturnType<AgentService['resolveBinding']>['binding']['reasoningEffort']> = 'low';
      let effectiveRoleId: RoleId = 'decider';
      try {
        if (this.roles) {
          const scenarioExec = this.roles.resolveScenarioExecution('handoff_distill', {
            domain,
            callerPermissionMode: 'readonly',
            callerReasoningEffort: 'low',
            ...(transcript?.binding ? { sessionBinding: transcript.binding } : {}),
          });
          if (scenarioExec.roleId !== 'council') {
            effectiveRoleId = scenarioExec.roleId;
          }
          if (!scenarioExec.inherited) {
            resolved = scenarioExec;
            effectiveReasoningEffort = scenarioExec.effectiveReasoningEffort;
          }
        }
        if (!resolved) {
          const activeProvider = this.agents.getActiveProvider();
          if (activeProvider && activeProvider.enabled) {
            resolved = this.agents.resolveBinding({
              domain,
              overrideBinding: {
                harnessKind: 'native',
                providerId: activeProvider.id,
                model: activeProvider.defaultModel,
                permissionMode: 'readonly',
              },
              permissionModeOverride: 'readonly',
            });
          } else {
            resolved = this.agents.resolveBinding({
              domain,
              ...(transcript?.binding ? { sessionBinding: transcript.binding } : {}),
              permissionModeOverride: 'readonly',
            });
          }
        }
      } catch {
        return { result: null, failureReason: 'failed' };
      }

      if (enrichmentSignal?.aborted) {
        return { result: null };
      }

      const ephemeralSessionId = `handoff_sum_${session.id}_${Date.now()}`;
      const controller = new AbortController();
      let timedOut = false;
      const onExternalAbort = (): void => controller.abort(enrichmentSignal?.reason);
      enrichmentSignal?.addEventListener('abort', onExternalAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, Math.max(200, this.distillTimeoutMs));
      timer.unref?.();

      const legacyRoleOverride =
        this.roles && isSingleBindingRoleId(effectiveRoleId)
          ? this.roles.getConfig().roles[effectiveRoleId]?.systemPromptOverride?.trim()
          : undefined;
      const effectiveDistillSystemPrompt = this.prompts
        ? (() => {
            const afterRole = this.prompts.resolvePrompt({
              target: `role:${effectiveRoleId}`,
              domain,
              basePrompt: systemPrompt,
              heading: '## Custom Role Guidance',
              ...(legacyRoleOverride ? { legacyRoleOverride } : {}),
            });
            const afterScenario = this.prompts.resolvePrompt({
              target: 'scenario:handoff_distill',
              domain,
              basePrompt: afterRole.prompt,
            });
            const usedReplace =
              afterRole.globalOverride?.mode === 'replace' ||
              afterRole.domainOverride?.mode === 'replace' ||
              afterScenario.globalOverride?.mode === 'replace' ||
              afterScenario.domainOverride?.mode === 'replace';
            if (!usedReplace) return afterScenario.prompt;
            const safetyTail = [
              ORC_HANDOFF_SUMMARIZER_MARKER,
              'Strict read-only & JSON contract: Output ONLY one valid JSON object matching {"headline":"...","deliverables":[...],"nextStep":"...","quickActions":[...]}.',
            ].join('\n');
            return `${afterScenario.prompt}\n\n${safetyTail}`;
          })()
        : legacyRoleOverride
          ? `${systemPrompt}\n\n## Custom Role Guidance\n${legacyRoleOverride}`
          : systemPrompt;

      try {
        const response = await this.bridge.execute({
          sessionId: ephemeralSessionId,
          cwd: session.cwd,
          input: sourceBlocks.join('\n\n'),
          systemPrompt: effectiveDistillSystemPrompt,
          history: [],
          binding: {
            ...resolved.binding,
            permissionMode: 'readonly',
          },
          settings: resolved.settings,
          ...(resolved.provider ? { provider: resolved.provider } : {}),
          reasoningEffort: effectiveReasoningEffort,
          signal: controller.signal,
        });
        parsed = parseLlmDistillationResponse(response.result.text);
      } catch {
        return { result: null, failureReason: timedOut ? 'timeout' : 'failed' };
      } finally {
        clearTimeout(timer);
        enrichmentSignal?.removeEventListener('abort', onExternalAbort);
        if (resolved.binding.harnessKind === 'acp') {
          await this.bridge.closeSession(ephemeralSessionId).catch(() => {});
        }
      }
      if (!parsed && timedOut) {
        failureReason = 'timeout';
      }
    }

    if (!parsed) return { result: null, failureReason };

    const cleanArtifacts = sanitizeArtifacts(heuristic.artifacts, { maxItems: 12 });
    const mergedDeliverables = mergeDeliverables(parsed.deliverables, [
      rawReply,
      input.directSummary,
      ...cleanArtifacts,
    ]);
    const baseOutputs = (parsed.outputs ?? []).filter((o) => !isPlaceholderSummaryText(o));
    const llmUsage = (parsed.usage ?? []).filter((u) => !isPlaceholderSummaryText(u));
    const explicitReplyUsage = extractUsageSectionFromText(rawReply ?? input.directSummary).items;
    const effectiveUsage =
      outcome === 'done' || outcome === 'awaiting_action'
        ? llmUsage.length > 0
          ? llmUsage
          : [...explicitReplyUsage]
        : explicitReplyUsage.length > 0
          ? llmUsage.length > 0
            ? llmUsage
            : [...explicitReplyUsage]
          : [];
    const cleanDispositions = (parsed.dispositions ?? []).filter(
      (d) => d.action.trim().length > 0 && !isPlaceholderSummaryText(d.action),
    );
    const distilledBlob = [
      parsed.headline,
      parsed.conclusion,
      ...effectiveUsage,
      ...baseOutputs,
      parsed.nextStep ?? '',
    ].join('\n');
    if (
      input.gitDelivery?.hasPendingDelivery &&
      input.gitDelivery.summaryLine &&
      !mentionsPendingGitDelivery(distilledBlob)
    ) {
      baseOutputs.push(`Git 交付状态（实测）：${input.gitDelivery.summaryLine}`);
    }
    const outputs = baseOutputs.length > 0 ? baseOutputs : undefined;

    const isDoneTurn = outcome === 'done' || session.status === 'done';
    const isShipPreset = session.policy.preset === 'ship';
    const isAwaitingDraftPlanApproval =
      session.status === 'waiting' &&
      confirmCtx.hasPendingDraftPlan &&
      !confirmCtx.hasApprovedPlan;
    const isPlanGatePending =
      isAwaitingDraftPlanApproval ||
      (session.status === 'waiting' &&
        session.policy.phaseGate === 'plan_approval' &&
        !confirmCtx.hasApprovedPlan);
    const canPromoteKeepLocal =
      !isDoneTurn &&
      canTransitionWorkSession(session.status, 'done') &&
      !isPlanGatePending;
    const llmReplies = parsed.quickActions
      ? normalizeContextualReplyActions(parsed.quickActions, 'llm', {
          promoteKeepLocalToComplete: canPromoteKeepLocal,
        })
      : [];
    const rawContextualReplies =
      llmReplies.length > 0
        ? llmReplies
        : (() => {
            const fromStructuredBlock = extractStructuredQuickActionsBlock(rawReply, {
              promoteKeepLocalToComplete: canPromoteKeepLocal,
            });
            if (fromStructuredBlock.length > 0) return fromStructuredBlock;
            return extractReplyQuickActionsFromDispositions(cleanDispositions, {
              promoteKeepLocalToComplete: canPromoteKeepLocal,
            });
          })();
    const allowGitDeliveryActions =
      (isDoneTurn || isShipPreset) && !isAwaitingDraftPlanApproval;
    const contextualReplies = allowGitDeliveryActions
      ? mergeGitDeliveryQuickActions(rawContextualReplies, input.gitDelivery, {
          allowAppendWithExistingReplies: isDoneTurn,
          promoteKeepLocalToComplete: canPromoteKeepLocal,
        })
      : sanitizeContextualReplyActions(rawContextualReplies, MAX_CONTEXTUAL_REPLY_ACTIONS, {
          promoteKeepLocalToComplete: canPromoteKeepLocal,
        });
    const quickActions = buildQuickActionsForHandoff({
      workSessionStatus: session.status,
      outcome,
      ...(session.policy.phaseGate ? { phaseGate: session.policy.phaseGate } : {}),
      hasPendingDraftPlan: confirmCtx.hasPendingDraftPlan,
      hasApprovedPlan: confirmCtx.hasApprovedPlan,
      isShapeAwaitingConfirm: confirmCtx.isShapeAwaitingConfirm,
      contextualReplies,
      includeDonePostCompletionActions: this.shouldIncludeDonePostCompletionActions(
        session.domainId,
      ),
    });

    const parsedNextStep =
      parsed.nextStep &&
      !isPlaceholderSummaryText(parsed.nextStep) &&
      !isGenericFollowUpBoilerplate(parsed.nextStep)
        ? parsed.nextStep
        : undefined;
    const nextStep =
      outcome === 'done' && contextualReplies.length === 0
        ? undefined
        : parsedNextStep ||
          (input.gitDelivery?.hasPendingDelivery
            ? '目标仓库仍有未提交/未合入/未推送改动，请确认是否提交、合入或推送。'
            : outcome === 'failed' || outcome === 'blocked'
              ? heuristic.followUpHint
              : undefined);

    const fallbackFollowUpHint =
      session.status === 'waiting' && confirmCtx.hasPendingDraftPlan
        ? defaultFollowUpHint(session, outcome, {
            ...confirmCtx,
            hasContextualReplies: quickActions.some((a) => a.kind === 'reply'),
          })
        : heuristic.followUpHint;

    const structuredSummary: StructuredHandoffSummary = {
      conclusion: parsed.conclusion,
      ...(mergedDeliverables.length > 0 ? { deliverables: mergedDeliverables } : {}),
      ...(cleanDispositions.length > 0 ? { dispositions: cleanDispositions } : {}),
      ...(effectiveUsage.length > 0 ? { usage: effectiveUsage } : {}),
      ...(outputs ? { outputs } : {}),
      ...(nextStep ? { nextStep } : {}),
    };
    const cleanedRawReply = rawReply
      ? rawReply
          .replace(/```orc-quick-actions\s*\n[\s\S]*?```/giu, '')
          .replace(/<!--\s*orc-quick-actions:\s*\[[\s\S]*?\]\s*-->/giu, '')
          .trim()
      : '';
    const gitDeliverySuffix =
      allowGitDeliveryActions &&
      input.gitDelivery?.hasPendingDelivery &&
      input.gitDelivery.summaryLine &&
      !mentionsPendingGitDelivery(cleanedRawReply)
        ? `\n\nGit 交付状态（实测）：${input.gitDelivery.summaryLine}`
        : '';
    const summaryMarkdown = cleanedRawReply
      ? `${cleanedRawReply}${gitDeliverySuffix}`
      : parsed.conclusion
        ? formatStructuredMarkdown(structuredSummary)
        : heuristic.summaryMarkdown;
    const distilledResult: StructuredSummaryResult = {
      headline: parsed.headline,
      summaryMarkdown,
      structuredSummary,
      artifacts: cleanArtifacts,
      followUpHint: nextStep ?? fallbackFollowUpHint,
      quickActions,
      summarySource: 'llm',
    };
    if (
      !this.distillDedupCache.has(session.id) &&
      this.distillDedupCache.size >= HANDOFF_DISTILL_DEDUP_MAX_ENTRIES
    ) {
      const oldest = this.distillDedupCache.keys().next().value;
      if (oldest !== undefined) this.distillDedupCache.delete(oldest);
    }
    this.distillDedupCache.set(session.id, {
      fingerprint: dedupFingerprint,
      result: distilledResult,
      expiresAt: Date.now() + HANDOFF_DISTILL_DEDUP_TTL_MS,
    });
    return { result: distilledResult };
  }

  async recordFromBackgroundFinish(
    input: RecordBackgroundFinishInput,
  ): Promise<SessionHandoffView | undefined> {
    if (this.closed) return undefined;
    const session = this.store.getWorkSessionById(input.workSessionId);
    if (!session || session.archivedAt) return undefined;

    const outcome = classifyHandoffOutcome(session, input.turnOutcome);
    const tasks = this.store.listSessionTasks('work_session', session.id);
    const checkpoint = this.store.getLatestSessionCheckpoint(session.id);
    const heuristic = this.buildHeuristicSummary(session, outcome, input, tasks, checkpoint);

    const rawText = input.replyText?.trim() || input.directSummary?.trim() || '';
    const priorAssistantContext =
      outcome === 'done' ? this.getPriorAssistantContextForDone(session, rawText) : undefined;
    const confirmCtx = this.inspectSessionConfirmationContext(session);
    const needsLlmDistill = shouldUseLlmDistillation(
      outcome,
      rawText,
      tasks,
      Boolean(priorAssistantContext),
      {
        sessionStatus: session.status,
        ...(input.error ? { errorText: input.error } : {}),
        handoffSimpleWaitRule: this.efficiencyFlags.handoffSimpleWaitRule,
        hasInterruptedReason: Boolean(input.interruptedReason?.trim()),
        hasDeniedPermissions: (input.deniedPermissions?.length ?? 0) > 0,
        hasPendingDraftPlan: confirmCtx.hasPendingDraftPlan,
        isShapeAwaitingConfirm: confirmCtx.isShapeAwaitingConfirm,
        planGatePending: session.policy.phaseGate === 'plan_approval' && !confirmCtx.hasApprovedPlan,
        hasPendingGitDelivery: Boolean(input.gitDelivery?.hasPendingDelivery),
        explicitNextStep: heuristic.followUpHint,
        shortTaskFastPath: this.isShortTaskFastPathEnabled(),
        ...(input.toolCallCount !== undefined ? { toolCallCount: input.toolCallCount } : {}),
      },
    );

    const handoffVersion = this.invalidateSessionHandoffVersion(session.id);

    if (!needsLlmDistill) {
      const freshSession = this.store.getWorkSessionById(session.id);
      if (!freshSession || freshSession.archivedAt) return undefined;
      const created = this.store.createSessionHandoff({
        domainId: freshSession.domainId,
        workSessionId: freshSession.id,
        ...(input.originSessionId ?? freshSession.originSessionId
          ? { originSessionId: input.originSessionId ?? freshSession.originSessionId }
          : {}),
        workSessionStatus: freshSession.status,
        outcome,
        headline: heuristic.headline,
        summaryMarkdown: heuristic.summaryMarkdown,
        artifacts: heuristic.artifacts,
        followUpHint: heuristic.followUpHint,
        quickActions: heuristic.quickActions,
        summarySource: heuristic.summarySource,
        deliveryState: input.deliveryState ?? 'pending',
        durationMs: input.durationMs,
      });
      this.emit({ kind: 'created', handoff: created });
      return created;
    }

    // Legacy blocking mode when rollback switch ORC_EXP_IMMEDIATE_HANDOFF=0 is set.
    if (!this.isImmediateHandoffEnabled()) {
      input.onDistillingStart?.();
      let chosen = heuristic;
      const attempt = await this.tryDistillWithLlm(
        session,
        outcome,
        input,
        tasks,
        checkpoint,
        heuristic,
        priorAssistantContext,
        undefined,
      );
      if (attempt.result) chosen = attempt.result;

      const freshSession = this.store.getWorkSessionById(session.id);
      if (!freshSession || freshSession.archivedAt) return undefined;

      const created = this.store.createSessionHandoff({
        domainId: freshSession.domainId,
        workSessionId: freshSession.id,
        ...(input.originSessionId ?? freshSession.originSessionId
          ? { originSessionId: input.originSessionId ?? freshSession.originSessionId }
          : {}),
        workSessionStatus: freshSession.status,
        outcome,
        headline: chosen.headline,
        summaryMarkdown: chosen.summaryMarkdown,
        ...(chosen.structuredSummary ? { structuredSummary: chosen.structuredSummary } : {}),
        ...(!attempt.result && attempt.failureReason
          ? { distillFailureReason: attempt.failureReason }
          : {}),
        artifacts: chosen.artifacts,
        followUpHint: chosen.followUpHint,
        quickActions: chosen.quickActions,
        summarySource: chosen.summarySource,
        deliveryState: input.deliveryState ?? 'pending',
        durationMs: input.durationMs,
      });
      this.emit({ kind: 'created', handoff: created });
      return created;
    }

    // Phase 3 A4: Immediate deterministic delivery with version-gated asynchronous LLM enrichment.
    input.onDistillingStart?.();
    const enrichmentController = new AbortController();
    const distillPromise = this.tryDistillWithLlm(
      session,
      outcome,
      input,
      tasks,
      checkpoint,
      heuristic,
      priorAssistantContext,
      enrichmentController.signal,
    ).catch((): DistillAttemptResult => ({ result: null, failureReason: 'failed' }));

    let fastAttempt: DistillAttemptResult | undefined;
    if (this.immediateHandoffGraceMs > 0) {
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const raced = await Promise.race([
        distillPromise.then((res) => ({ kind: 'done' as const, res })),
        new Promise<{ readonly kind: 'grace_expired' }>((resolve) => {
          graceTimer = setTimeout(
            () => resolve({ kind: 'grace_expired' }),
            this.immediateHandoffGraceMs,
          );
          graceTimer.unref?.();
        }),
      ]);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (raced.kind === 'done') {
        fastAttempt = raced.res;
      }
    }

    const freshSession = this.store.getWorkSessionById(session.id);
    if (!freshSession || freshSession.archivedAt) {
      enrichmentController.abort(new Error('Session closed or archived'));
      return undefined;
    }

    const initialChosen = fastAttempt?.result ?? heuristic;
    const hasAuthoritativeApprovePlan = heuristic.quickActions.some(
      (a) => a.kind === 'approve_plan',
    );
    const hasAuthoritativeStructuredReplies = heuristic.quickActions.some(
      (a) => isContextualQuickAction(a) && a.source === 'structured_block',
    );
    const hasAuthoritativeGitDelivery = heuristic.quickActions.some(
      (a) =>
        a.source === 'git_delivery' &&
        (a.kind === 'local_delivery' || Boolean(a.directDelivery)),
    );
    // Preserve authoritative plan-approval, explicit orc-quick-actions replies, and
    // authoritative git_delivery direct-exec metadata consistently across fast-grace and async paths.
    const initialQuickActions =
      hasAuthoritativeApprovePlan ||
      hasAuthoritativeStructuredReplies ||
      hasAuthoritativeGitDelivery
        ? heuristic.quickActions
        : initialChosen.quickActions;
    const created = this.store.createSessionHandoff({
      domainId: freshSession.domainId,
      workSessionId: freshSession.id,
      ...(input.originSessionId ?? freshSession.originSessionId
        ? { originSessionId: input.originSessionId ?? freshSession.originSessionId }
        : {}),
      workSessionStatus: freshSession.status,
      outcome,
      headline: initialChosen.headline,
      summaryMarkdown: initialChosen.summaryMarkdown,
      ...(initialChosen.structuredSummary
        ? { structuredSummary: initialChosen.structuredSummary }
        : {}),
      ...(fastAttempt && !fastAttempt.result && fastAttempt.failureReason
        ? { distillFailureReason: fastAttempt.failureReason }
        : {}),
      artifacts: initialChosen.artifacts,
      followUpHint: initialChosen.followUpHint,
      quickActions: initialQuickActions,
      summarySource: initialChosen.summarySource,
      deliveryState: input.deliveryState ?? 'pending',
      durationMs: input.durationMs,
    });

    this.emit({ kind: 'created', handoff: created });

    // If distillation already finished within the fast grace window, no background enrichment is needed.
    if (fastAttempt !== undefined) {
      return created;
    }

    const expectedStatus = freshSession.status;
    const enrichmentPromise = distillPromise
      .then((attempt) => {
        const isStaleVersion =
          this.closed ||
          enrichmentController.signal.aborted ||
          this.handoffVersionBySession.get(freshSession.id) !== handoffVersion ||
          Boolean(this.isSessionRunningProvider?.(freshSession.id));
        if (isStaleVersion) {
          this.discardedLateSummaries += 1;
          return;
        }
        const liveSession = this.store.getWorkSessionById(freshSession.id);
        const sessionChangedOrClosed =
          !liveSession ||
          Boolean(liveSession.archivedAt) ||
          (liveSession.status !== expectedStatus &&
            (liveSession.status === 'active' ||
              liveSession.status === 'done' ||
              liveSession.status === 'cancelled'));
        if (sessionChangedOrClosed) {
          this.discardedLateSummaries += 1;
          return;
        }
        const liveHandoff = this.store.getSessionHandoffById(created.id);
        if (!liveHandoff || liveHandoff.deliveryState !== 'pending') {
          this.discardedLateSummaries += 1;
          return;
        }
        const distilled = attempt.result;
        if (!distilled) {
          if (attempt.failureReason) {
            const failedUpdated = this.store.markSessionHandoffDistillFailed(
              created.id,
              attempt.failureReason,
            );
            if (failedUpdated) {
              this.emit({
                kind: 'enriched',
                domainId: failedUpdated.domainId,
                workSessionId: failedUpdated.workSessionId,
                handoffId: failedUpdated.id,
                handoffVersion,
                handoff: failedUpdated,
              });
            }
          }
          return;
        }
        // Enrich summary & structured presentation fields; update contextual reply quickActions
        // ONLY when neither authoritative plan-approval nor explicit orc-quick-actions replies exist
        // AND the LLM output is grounded in selectable structured dispositions (preserving S-188's
        // anti-injection invariant for unprompted LLM actions). Always rebuild system actions from
        // the live session state.
        const liveConfirmCtx = this.inspectSessionConfirmationContext(liveSession);
        const liveQuickActions = liveHandoff.quickActions ?? [];
        const liveHasAuthoritativeApprovePlan =
          liveQuickActions.some((a) => a.kind === 'approve_plan') ||
          (liveSession.status === 'waiting' &&
            liveConfirmCtx.hasPendingDraftPlan &&
            !liveConfirmCtx.hasApprovedPlan);
        const liveHasStructuredBlockReplies = liveQuickActions.some(
          (a) => isContextualQuickAction(a) && a.source === 'structured_block',
        );
        const liveHasAuthoritativeGitDelivery = liveQuickActions.some(
          (a) =>
            a.source === 'git_delivery' &&
            (a.kind === 'local_delivery' || Boolean(a.directDelivery)),
        );
        const hasGroundedDispositions =
          extractReplyQuickActionsFromDispositions(
            distilled.structuredSummary?.dispositions ?? [],
          ).length > 0;
        const hasReplyChoiceSignal =
          liveHandoff.outcome === 'awaiting_action' &&
          liveSession.status === 'waiting' &&
          /(?:\[\d\]|[①②③④⑤]|方案\s*[A-Za-z1-9一二三]|选项|二选一|三选一|请选择|请决定|请拍板|请确认|还是|或者|\?|\uff1f)/iu.test(
            rawText,
          );
        const distilledReplies = distilled.quickActions.filter(isContextualQuickAction);
        const enrichedQuickActions =
          !liveHasAuthoritativeApprovePlan &&
          !liveHasStructuredBlockReplies &&
          !liveHasAuthoritativeGitDelivery &&
          (hasGroundedDispositions || hasReplyChoiceSignal) &&
          distilledReplies.length > 0
            ? buildQuickActionsForHandoff({
                workSessionStatus: liveSession.status,
                outcome: liveHandoff.outcome,
                ...(liveSession.policy.phaseGate
                  ? { phaseGate: liveSession.policy.phaseGate }
                  : {}),
                hasPendingDraftPlan: liveConfirmCtx.hasPendingDraftPlan,
                hasApprovedPlan: liveConfirmCtx.hasApprovedPlan,
                isShapeAwaitingConfirm: liveConfirmCtx.isShapeAwaitingConfirm,
                contextualReplies: distilledReplies,
                includeDonePostCompletionActions: this.shouldIncludeDonePostCompletionActions(
                  liveSession.domainId,
                ),
              })
            : undefined;
        const updated = this.store.updateSessionHandoffSummaryEnrichment(created.id, {
          headline: distilled.headline,
          summaryMarkdown: distilled.summaryMarkdown,
          ...(distilled.structuredSummary
            ? { structuredSummary: distilled.structuredSummary }
            : {}),
          followUpHint: distilled.followUpHint,
          ...(enrichedQuickActions ? { quickActions: enrichedQuickActions } : {}),
          summarySource: 'llm',
        });
        if (!updated) {
          this.discardedLateSummaries += 1;
          return;
        }
        this.emit({
          kind: 'enriched',
          domainId: updated.domainId,
          workSessionId: updated.workSessionId,
          handoffId: updated.id,
          handoffVersion,
          handoff: updated,
        });
      })
      .catch(() => {
        // Keep deterministic handoff intact and actionable on summary failure
      })
      .finally(() => {
        const cur = this.pendingEnrichmentsBySession.get(freshSession.id);
        if (cur && cur.version === handoffVersion && cur.handoffId === created.id) {
          this.pendingEnrichmentsBySession.delete(freshSession.id);
        }
      });

    this.pendingEnrichmentsBySession.set(freshSession.id, {
      handoffId: created.id,
      version: handoffVersion,
      controller: enrichmentController,
      promise: enrichmentPromise,
    });

    return created;
  }

  listPending(domainSlug?: string, limit = 30): SessionHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listSessionHandoffs({
      domainId: domain.id,
      deliveryState: 'pending',
      limit,
    });
  }

  listUnsummarizedPending(domainSlug?: string, limit = 30): SessionHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store
      .listSessionHandoffs({
        domainId: domain.id,
        deliveryState: 'pending',
        limit: Math.max(limit * 2, 60),
      })
      .filter((h) => !h.digestedSessionId)
      .slice(0, limit);
  }

  listRecent(domainSlug?: string, limit = 30): SessionHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listSessionHandoffs({
      domainId: domain.id,
      limit,
    });
  }

  getLatestForSession(sessionRef: string): SessionHandoffView | undefined {
    const ws = this.workSessions.getWorkSession(sessionRef);
    return this.store.getLatestSessionHandoff(ws.id);
  }

  listForSession(sessionRef: string, limit = 50): SessionHandoffView[] {
    const ws = this.workSessions.getWorkSession(sessionRef);
    return this.store.listSessionHandoffs({
      workSessionId: ws.id,
      limit,
    });
  }

  listForWorkSessionId(workSessionId: string, limit = 50): SessionHandoffView[] {
    return this.store.listSessionHandoffs({
      workSessionId,
      limit,
    });
  }

  countForWorkSessionId(workSessionId: string): number {
    return this.store.countSessionHandoffs(workSessionId);
  }

  resolveHandoffsForAction(
    domainSlug?: string,
    refs?: readonly string[],
    options?: { readonly includeNonPendingForExplicitRef?: boolean },
  ): SessionHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    const cleaned = (refs ?? []).map((r) => r.trim()).filter(Boolean);
    if (cleaned.length === 0 || cleaned.some((r) => r.toLowerCase() === 'all')) {
      return this.store.listSessionHandoffs({
        domainId: domain.id,
        deliveryState: 'pending',
        limit: 50,
      });
    }

    const found: SessionHandoffView[] = [];
    const seen = new Set<string>();
    for (const ref of cleaned) {
      const byId = this.store.getSessionHandoffById(ref);
      if (byId && !seen.has(byId.id)) {
        seen.add(byId.id);
        found.push(byId);
        continue;
      }
      const ws = this.workSessions.resolveWorkSessionOrThrow(ref, { domainSlug: domain.slug });
      const pendingForWs = this.store.listSessionHandoffs({
        workSessionId: ws.id,
        deliveryState: 'pending',
        limit: 1,
      })[0];
      const target =
        pendingForWs ??
        (options?.includeNonPendingForExplicitRef
          ? this.store.getLatestSessionHandoff(ws.id)
          : undefined);
      if (target && !seen.has(target.id)) {
        seen.add(target.id);
        found.push(target);
      }
    }
    return found;
  }

  markDigested(
    ids: readonly string[],
    meta: { readonly sessionId: string; readonly messageId?: string },
    domainSlug?: string,
    disposition?: SessionHandoffDispositionInput,
  ): number {
    const effectiveDisposition: SessionHandoffDispositionInput = {
      ...disposition,
      kind: disposition?.kind ?? 'digest',
    };
    const updated = this.store.updateSessionHandoffState(ids, 'digested', {
      digestedSessionId: meta.sessionId,
      ...(meta.messageId ? { digestedMessageId: meta.messageId } : {}),
      disposition: effectiveDisposition,
    });
    if (updated > 0) {
      for (const id of ids) {
        const h = this.store.getSessionHandoffById(id);
        if (h) this.invalidateSessionHandoffVersion(h.workSessionId);
      }
      const domain = this.domains.resolve(domainSlug);
      this.emit({ kind: 'updated', domainId: domain.id, ids });
    }
    return updated;
  }

  markAutoSummarized(
    ids: readonly string[],
    meta: { readonly sessionId: string; readonly messageId?: string },
    domainSlug?: string,
  ): number {
    const updated = this.store.markSessionHandoffsSummarized(ids, {
      digestedSessionId: meta.sessionId,
      ...(meta.messageId ? { digestedMessageId: meta.messageId } : {}),
    });
    if (updated > 0) {
      const domain = this.domains.resolve(domainSlug);
      this.emit({ kind: 'updated', domainId: domain.id, ids });
    }
    return updated;
  }

  markDismissed(
    ids: readonly string[],
    domainSlug?: string,
    disposition?: SessionHandoffDispositionInput,
  ): number {
    const effectiveDisposition: SessionHandoffDispositionInput = {
      ...disposition,
      kind: disposition?.kind ?? 'dismiss',
    };
    const updated = this.store.updateSessionHandoffState(ids, 'dismissed', {
      disposition: effectiveDisposition,
    });
    if (updated > 0) {
      for (const id of ids) {
        const h = this.store.getSessionHandoffById(id);
        if (h) this.invalidateSessionHandoffVersion(h.workSessionId);
      }
      const domain = this.domains.resolve(domainSlug);
      this.emit({ kind: 'updated', domainId: domain.id, ids });
    }
    return updated;
  }

  dismissForSession(
    workSessionId: string,
    disposition?: SessionHandoffDispositionInput,
  ): number {
    this.invalidateSessionHandoffVersion(workSessionId);
    const ws = this.store.getWorkSessionById(workSessionId);
    const updated = this.store.dismissPendingHandoffsForWorkSession(workSessionId, disposition);
    if (updated > 0 && ws) {
      this.emit({ kind: 'updated', domainId: ws.domainId, ids: [] });
    }
    return updated;
  }

  completeSessionFromMain(
    sessionRef: string,
    options?: {
      readonly verificationSummary?: string;
      readonly reason?: string;
      readonly actor?: WorkSessionTransitionActor;
      readonly expectedSnapshotFingerprint?: string;
      readonly allowIncompleteClosure?: boolean;
    },
  ): WorkSession {
    const ws = this.workSessions.getWorkSession(sessionRef);
    const latestHandoff = this.store.getLatestSessionHandoff(ws.id);
    const latestCheckpoint = this.store.getLatestSessionCheckpoint(ws.id);
    const effectiveSummary =
      options?.verificationSummary?.trim() ||
      ws.verificationSummary?.trim() ||
      latestHandoff?.headline ||
      latestCheckpoint?.contextSummary ||
      `Confirmed completion of ${ws.code}: ${ws.title}`;

    const completed =
      ws.status === 'done'
        ? ws
        : this.workSessions.completeWorkSession(ws.id, {
            verificationSummary: effectiveSummary,
            reason: options?.reason ?? 'Completed after reviewing session handoff',
            actor: options?.actor ?? 'user',
            ...(options?.expectedSnapshotFingerprint
              ? { expectedSnapshotFingerprint: options.expectedSnapshotFingerprint }
              : {}),
            ...(options?.allowIncompleteClosure !== undefined
              ? { allowIncompleteClosure: options.allowIncompleteClosure }
              : {}),
          });

    const isUnverifiedEarlyClose = Boolean(
      completed.verificationSummary?.includes('[unverified_incomplete_closure]'),
    );

    this.checkpoints.saveCheckpoint(completed.id, {
      stage: completed.status,
      ...(latestCheckpoint?.confirmedIntent
        ? { confirmedIntent: latestCheckpoint.confirmedIntent }
        : {}),
      ...(latestCheckpoint?.criterion ? { criterion: latestCheckpoint.criterion } : {}),
      decisions: latestCheckpoint?.decisions ?? [],
      blockers: isUnverifiedEarlyClose ? [completed.verificationSummary!] : [],
      nextAction: isUnverifiedEarlyClose
        ? 'Work session closed early by user with unresolved items (unverified).'
        : 'Work session completed.',
      contextSummary: completed.verificationSummary ?? effectiveSummary,
    });

    this.dismissForSession(completed.id, {
      kind: isUnverifiedEarlyClose ? 'dismiss' : 'complete',
      label: isUnverifiedEarlyClose ? '手动结束（未完成验收）' : '验收完成',
      ...(completed.verificationSummary || effectiveSummary
        ? { detail: completed.verificationSummary ?? effectiveSummary }
        : {}),
    });
    return completed;
  }

  buildMainSessionDigestPrompt(
    handoffs: readonly SessionHandoffView[],
    options?: { readonly userNote?: string; readonly autoSummary?: boolean },
  ): { readonly input: string; readonly displayInput: string } {
    const codes = handoffs.map((h) => h.sessionCode);
    const prefix = options?.autoSummary ? '自动总结后台会话汇报' : '消化后台会话汇报';
    const batchPrefix = options?.autoSummary ? '自动合并总结' : '合并消化';
    const displayBase =
      codes.length === 1
        ? `${prefix}：${codes[0]} (${handoffs[0]!.sessionTitle})`
        : `${batchPrefix} ${codes.length} 条后台会话汇报：${codes.join(', ')}`;
    const displayInput = options?.userNote?.trim()
      ? `${displayBase} — ${options.userNote.trim()}`
      : displayBase;

    const blocks = handoffs.map((h) => {
      const outcomeZh = formatHandoffOutcomeLabel(h);
      const actions = resolveEffectiveQuickActions(h);
      const interruptLevel = classifyHandoffInterruptLevel(h);
      const cleanedSummaryForLead = h.summaryMarkdown
        .replace(/\r\n/gu, '\n')
        .split('\n')
        .filter((line) => {
          const m = /^\s*(?:\*\*(?:产物|Artifacts?)\*\*\s*[:：]|(?:产物|Artifacts?)\s*[:：])\s*(.+)$/iu.exec(
            line,
          );
          if (!m?.[1]) return true;
          return sanitizeArtifacts(splitTopLevelArtifactList(m[1])).length > 0;
        })
        .join('\n')
        .replace(/\n{3,}/gu, '\n\n')
        .trim();
      const leadSummary = extractHandoffLeadParagraph(
        { ...h, summaryMarkdown: cleanedSummaryForLead },
        DEFAULT_HANDOFF_LEAD_MAX_CHARS,
      );
      const lines = [
        `### ${h.sessionCode}: ${h.sessionTitle}`,
        options?.autoSummary
          ? `- 当前状态：${h.currentSessionStatus}（${outcomeZh} · ${interruptLevel}）`
          : `- 当前状态：${h.currentSessionStatus}（${outcomeZh} · ${interruptLevel}） | 摘要来源：${h.summarySource}`,
        leadSummary,
      ];
      if (actions.length > 0) {
        lines.push(`- 可用快捷处置：${formatQuickActionsCompact(actions)}`);
      }
      const cleanArtifacts = sanitizeArtifacts(h.artifacts);
      if (!options?.autoSummary && cleanArtifacts.length > 0) {
        lines.push(`- 产物：${cleanArtifacts.join(', ')}`);
      }
      return lines.join('\n');
    });

    const instructionLines = options?.autoSummary
      ? [
          '以下是后台工作会话传回主会话的结构化人话简报（注意：单轮结束进入 waiting 不代表已完成，仅 done 代表完结）：',
          '',
          ...blocks,
          '',
          '请作为主会话指挥台给用户一条极简简体中文播报，只说两件事：',
          '1. 什么情况：一句话说明当前结果、进展或卡点/失败原因；',
          '2. 需要用户干嘛：一句话说明需要确认或决定什么（可点出快捷处置编号与动作），并提示可在主会话直接回复、敲 `$do` 快捷处置，或按 `Ctrl+N` 打开收件箱。',
          '严格要求：仅基于上方简报作答，禁止调用任何工具；单会话 2-3 行内，多会话各 1-2 行。',
        ]
      : [
          '以下是后台工作会话传回主会话的结构化人话简报：',
          '',
          ...blocks,
          '',
          '请作为主会话指挥台用简洁简体中文汇报：1) 什么情况；2) 需要用户干嘛（确认/拍板的事项）。仅在简报信息不足时再调用 `session_get_result` 按需拉取。',
        ];
    if (options?.userNote?.trim()) {
      instructionLines.push('', `用户附加要求：${options.userNote.trim()}`);
    }

    return {
      input: instructionLines.join('\n'),
      displayInput,
    };
  }

  buildAmbientPendingContext(handoffs: readonly SessionHandoffView[]): string | undefined {
    if (handoffs.length === 0) return undefined;
    const lines = [
      '## Pending Background Work Session Reports (Auto-injected into Main)',
      '以下后台工作会话产出了简报并等待感知。若用户本轮消息涉及这些会话，直接结合简报回答或调用 `session_complete` / `session_dispatch` / `session_get_result` 处置；若聊无关事项则简短回应主问题即可：',
    ];
    for (const h of handoffs.slice(0, 6)) {
      const actions = resolveEffectiveQuickActions(h);
      lines.push(
        '',
        `- **${h.sessionCode}** (${h.sessionTitle}) [${h.currentSessionStatus} · ${formatHandoffOutcomeLabel(h)}]`,
        `  ${h.summaryMarkdown.replace(/\n/gu, '\n  ')}`,
        ...(actions.length > 0 ? [`  可用快捷处置：${formatQuickActionsCompact(actions)}`] : []),
      );
    }
    return lines.join('\n');
  }

  buildSessionResultPacket(
    sessionRef: string,
    options?: {
      readonly includeTranscript?: boolean;
      readonly maxMessages?: number;
      readonly maxChars?: number;
    },
  ): Record<string, unknown> {
    const session = this.workSessions.getWorkSession(sessionRef);
    const latestHandoff = this.store.getLatestSessionHandoff(session.id);
    const checkpoint = this.store.getLatestSessionCheckpoint(session.id);
    const tasks = this.store.listSessionTasks('work_session', session.id);
    const messages = this.store.listMessages(session.transcriptSessionId);
    const transcriptSession = this.store.getSession(session.transcriptSessionId);
    const latestRun = this.store.listRuns({ workSessionId: session.id, limit: 1 })[0];
    const latestRunProgress =
      latestRun && (latestRun.status === 'failed' || latestRun.status === 'cancelled')
        ? this.summarizeLatestFailedRun(session.id)
        : undefined;

    const packet: Record<string, unknown> = {
      session: {
        code: session.code,
        title: session.title,
        status: session.status,
        policy: formatWorkSessionPolicyCompact(session.policy),
        goal: session.goal,
        ...(session.verificationSummary
          ? { verificationSummary: session.verificationSummary }
          : {}),
        hasSavedAcpSession: Boolean(transcriptSession?.acpSessionId),
      },
      ...(latestRun
        ? {
            latestRun: {
              id: latestRun.id,
              status: latestRun.status,
              agentRef: latestRun.agentRef,
              ...(latestRun.error ? { error: latestRun.error } : {}),
              ...(latestRunProgress ? { progressSummary: latestRunProgress } : {}),
            },
          }
        : {}),
      latestHandoff: latestHandoff
        ? {
            id: latestHandoff.id,
            outcome: latestHandoff.outcome,
            deliveryState: latestHandoff.deliveryState,
            headline: latestHandoff.headline,
            summaryMarkdown: latestHandoff.summaryMarkdown,
            artifacts: sanitizeArtifacts(latestHandoff.artifacts),
            quickActions: resolveEffectiveQuickActions(latestHandoff),
            summarySource: latestHandoff.summarySource,
            createdAt: latestHandoff.createdAt,
          }
        : null,
      latestCheckpoint: checkpoint
        ? {
            version: checkpoint.version,
            stage: checkpoint.stage,
            contextSummary: checkpoint.contextSummary,
            blockers: checkpoint.blockers,
            nextAction: checkpoint.nextAction,
          }
        : null,
      tasks: tasks.map((t) => {
        const cleanTaskArtifacts = sanitizeArtifacts(t.artifacts);
        return {
          id: t.id,
          ...(t.key ? { key: t.key } : {}),
          title: t.title,
          status: t.status,
          ...(t.summary ? { summary: t.summary } : {}),
          ...(cleanTaskArtifacts.length > 0 ? { artifacts: cleanTaskArtifacts } : {}),
          ...(t.error ? { error: t.error } : {}),
        };
      }),
      transcriptMessageCount: messages.length,
    };

    if (options?.includeTranscript) {
      const maxMessages = Math.max(1, Math.min(20, options.maxMessages ?? 8));
      const maxChars = Math.max(500, Math.min(16_000, options.maxChars ?? 6_000));
      const slice = messages.slice(-maxMessages);
      let used = 0;
      const transcript: Array<{ role: string; content: string; createdAt: string }> = [];
      for (const m of slice) {
        const remaining = maxChars - used;
        if (remaining <= 0) break;
        const content =
          m.content.length <= remaining
            ? m.content
            : `${m.content.slice(0, Math.max(1, remaining - 1))}…`;
        used += content.length;
        transcript.push({ role: m.role, content, createdAt: m.createdAt });
      }
      packet['transcript'] = transcript;
    }

    return packet;
  }
}

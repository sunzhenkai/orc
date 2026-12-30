import crypto from 'node:crypto';
import {
  buildGitDeliveryQuickActions,
  formatRepoDeliveryLine,
  type GitDeliverySnapshot,
} from '../adapters/git/git-delivery-inspector.js';
import type { DeliveryActionRegistry } from './delivery-action-registry.js';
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
  readonly deliveryActions?: DeliveryActionRegistry;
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
  readonly artifacts: readonly string[];
  readonly followUpHint: string;
  readonly quickActions: readonly SessionQuickAction[];
  readonly summarySource: SessionHandoffSummarySource;
}

const MAX_CONTEXTUAL_REPLY_ACTIONS = 5;
const MAX_RAW_LLM_QUICK_ACTIONS = 8;
const CHOICE_CONTEXT_CUE_RE =
  /(?:是否|请确认|请选择|请决定|选哪个|选项|方案|建议|回复|确认一下|需要确认|待确认|拍板|请告知|请指定|可选|怎么处理|如何处理|怎么处置|如何处置|choose|select|option|prefer|recommend|which\s+one|[?？])/iu;
const PLAIN_NUMBERED_CHOICE_CUE_RE =
  /(?:请选择|二选一|三选一|选哪个|选哪项|选哪种|请确认选择|请拍板选择|请回复|回复编号|选项|可选|可选项|待选项|choose\s+(?:an?\s+)?option|select\s+(?:an?\s+)?option|which\s+option|which\s+one|\bchoices?\b|\boptions?\b)/iu;
const INLINE_CHOICE_CONNECTOR_ONLY_RE =
  /^(?:至|到|~|-|—|–|和|与|或|或者|还是|or|and)$/iu;
const PURE_URL_RE = /^https?:\/\/\S+$/iu;
const MARKDOWN_REF_LINK_DEF_RE = /^\[\d\]:\s*<?https?:\/\/\S+/iu;
const RECOMMENDED_MARKER_RE =
  /(?:^\s*[\[(（]?\s*(?:recommended|推荐)\s*[\])）]?\s*[:：-]?\s*|\s*[\[(（]\s*(?:recommended|推荐)\s*[\])）]\s*$)/iu;
const COMPLETED_STEP_PREFIX_RE = /^(?:✓|✔|✅|\[x\]|已完成|done\b)/iu;
const QUESTION_OPTION_PREFIX_RE = /^(?:是否(?:现在就?|直接|需要)?|要不要(?:现在就?|直接)?)\s*/u;

const GENERIC_PLACEHOLDER_LABEL_RE =
  /^(?:其他|自定义|手动输入|自行补充|自行输入|自行处理|无|暂无|忽略|跳过|不用了|算了|暂不处理|先不处理|稍后再说|以后再说|无操作|none|other|custom|skip|ignore|later)(?:[（(][^）)]*[）)])?$/iu;
const NUMBERED_FALLBACK_LABEL_RE = /^(?:选项|option)\s*\d+$/iu;
const OPEN_FILL_IN_BLANK_END_RE = /[:：]\s*(?:…|\.{2,}|_+|<[^>]*>|\[[^\]]*\])?\s*$/u;
const SHORT_ELLIPSIS_END_RE = /(?:…|\.{3,})\s*$/u;
const TEMPLATE_SLOT_RE =
  /(?:<[^>\n]{1,24}(?:填写|输入|路径|内容|原因|说明|要求|名称|placeholder|todo)[^>\n]{0,12}>|\[(?:请填写|待填写|填入|在此输入|your\s+[^\]]+)\]|（(?:请填写|请补充|待填写|待补充|填入[^）]*)）|\((?:请填写|请补充|待填写|fill\s+in[^)]*)\)|_{3,})/iu;
const UNPROVIDED_USER_SPEC_RE =
  /(?:按我的(?:新)?(?:要求|想法|偏好|说明|期望)|按以下(?:要求|路径|说明|内容)|(?:具体)?(?:期望|要求|路径|截图路径|修改内容)如下|等我(?:提供|补充|发你|给).{0,12}(?:路径|截图|内容|要求)|我(?:来)?提供.{0,12}(?:路径|截图|内容|信息))/u;
const CONCRETE_PATH_RE = /(?:~\/|\/[\w.-]+\/[\w./-]+|\.(?:png|jpe?g|webp|gif|svg|md|ts|tsx|js|json|yaml|yml)\b)/iu;

const PASSIVE_OR_NOOP_CUE_RE =
  /(?:暂不|先不|先别|不要|不用|不需要|不需|无需|无须|不必|不再|不做|不打算|不准备|暂缓|保持现状|保留现状|保留本地|保留原样|保留工作区|保留(?:该|本地)?分支|先不动|先留着|稍后再|以后再|等我|我先(?:本地|自己|自行)?(?:预览|验证|检查|看看|确认|看下|试下|测试|新开|重启)|我现在(?:新开|重启)|我(?:新开|重启|自行|自己)|如仍有.*我会反馈|本轮(?:关闭|结束)|任务结束|直接结束|直接验收完成|无需(?:额外|再|进一步)?(?:操作|处理)|不用再处理|确认.*无误|已确认.*无误|标记?已读|not\s+now|keep\s+as\s+is|do\s+nothing|leave\s+as\s+is|no\s+action)/iu;
const USER_SELF_CLAUSE_RE =
  /^(?:(?:我|用户)(?:先|现在|自己|自行|稍后|随后|复核后|新开|重启|来)|等我|如仍有.*我会反馈)/u;
const EXPLICIT_AGENT_REQUEST_RE = /(?:请你|请先|请告知|请说明|请输出|请给|给我看|帮我|由你)/u;
const NEGATED_ACTION_FRAGMENT_RE =
  /(?:暂不|先不|先别|不要|不用|不需要|不需|无需|无须|不必|不再|不做|不打算|不准备|暂缓)[^，,；;。！？!?\n]*/gu;
const PURE_CLOSING_OR_PASSIVE_CLAUSE_RE =
  /^(?:(?:仅|只|先|暂时|先只|都先|就先|先别)?(?:保持现状|保留现状|保留本地|保留原样|保留工作区|保留(?:该|本地)?分支|先不动|不动|先留着|暂不处理|先不处理|稍后再|以后再|直接结束|本轮(?:关闭|结束)|任务结束|直接验收完成|标记?已读|确认(?:结果)?(?:无误)?|已确认.*无误|无需(?:额外|再|进一步)?(?:操作|处理)|不用再处理|即可|再说)|.{0,24}(?:都?先?保留(?:在?工作区|本地|现状|原样|(?:该|本地)?分支)|先保留不(?:清理|删除|提交|推送)|都先不动|先不动|先留着)|(?:选\s*\d+\s*[:：]?\s*)?(?:暂不|先不|先别|不要|不用|不需要|不需|无需|无须|不必|不再|不做|不打算|不准备|暂缓)).*$/iu;
const FOLLOW_UP_IMPERATIVE_RE =
  /(?:请|并|且|同时|顺便|额外|先给我|给我)(?:先|再|一并|直接|继续)?(?:提交|推送|清理|删除|修复|修改|调整|执行|输出|说明|展示|检查|查看|评估|分析|拉取|恢复|创建|汇报|告知)/u;
const PAST_PARTICIPLE_VERB_RE =
  /已(?:构建|提交|推送|合入|完成|修改|清理|删除|验证|确认|通过|生效|创建|生成|发布|上线|扫描|核对|定位)/gu;
const CONCRETE_AGENT_ACTION_RE =
  /(?:commit|push|diff|fetch|pull|stash|checkout|reset|revert|merge|rebase|build|test|lint|deploy|sync|scan|prune|clean|\brm\b|i18n|grepom|提交|推送|拉取|清理|删除|丢弃|修复|修改|改写|改一下|改下|调整|重构|实现|落地|落位|执行|运行|构建|发版|发布|上线|部署|测试|复验|压测|重试|继续|续跑|放行|解锁|批准|授权|创建|新建|写入|补充|新增|增加|添加|补齐|隐藏|切换|合并|回滚|评估|分析|排查|诊断|检查|核查|扫描|盘点|调研|列出|展示|输出|给我看|看下|查看|说明|解释|告知|汇报|提供|给出|起草|整理|拆分|规划|设计|撰写|phase\s*\d|阶段\s*\d)/iu;

/**
 * Returns true when a contextual reply action is a low-value placeholder that should not
 * clutter Quick Dispositions:
 * - Empty or generic fallback labels (`其他`, `自定义`, `选项 1` without substance)
 * - Fill-in-the-blank incomplete prompts ending in `:` / `…` or referring to unprovided input
 * - Pure no-op / deferral / keep-as-is / user-only self-actions / system-button duplicates
 *
 * Preserves actionable options that contain a negation clause alongside concrete agent work
 * (e.g. `仅本地 commit，暂不 push`, `先仅输出诊断报告暂不修改代码`, `暂缓发版，请先说明风险点`).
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

  // Incomplete / fill-in-the-blank prompt that cannot be dispatched as-is
  if (OPEN_FILL_IN_BLANK_END_RE.test(rawPrompt)) return true;
  if (rawPrompt.length < 200 && SHORT_ELLIPSIS_END_RE.test(rawPrompt)) return true;
  if (TEMPLATE_SLOT_RE.test(rawPrompt)) return true;
  if (UNPROVIDED_USER_SPEC_RE.test(cleanPrompt) && !CONCRETE_PATH_RE.test(cleanPrompt)) {
    return true;
  }

  // Fast path: if neither prompt nor label contains any passive/deferral/user-self/closing cue, keep
  if (!PASSIVE_OR_NOOP_CUE_RE.test(cleanPrompt) && !PASSIVE_OR_NOOP_CUE_RE.test(rawLabel)) {
    return false;
  }

  // Evaluate clause-by-clause: keep if at least one clause requests concrete agent work
  const clauses = cleanPrompt
    .split(/[，,；;。！？!?\n]+/u)
    .map((c) => c.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    if (USER_SELF_CLAUSE_RE.test(clause) && !EXPLICIT_AGENT_REQUEST_RE.test(clause)) {
      continue;
    }
    if (
      PURE_CLOSING_OR_PASSIVE_CLAUSE_RE.test(clause) &&
      !FOLLOW_UP_IMPERATIVE_RE.test(clause)
    ) {
      continue;
    }
    const withoutNegated = clause
      .replace(NEGATED_ACTION_FRAGMENT_RE, ' ')
      .replace(PAST_PARTICIPLE_VERB_RE, ' ')
      .trim();
    if (!withoutNegated) continue;
    if (
      PURE_CLOSING_OR_PASSIVE_CLAUSE_RE.test(withoutNegated) &&
      !FOLLOW_UP_IMPERATIVE_RE.test(withoutNegated)
    ) {
      continue;
    }
    if (CONCRETE_AGENT_ACTION_RE.test(withoutNegated)) {
      return false;
    }
  }

  return true;
}

const QUICK_ACTION_LABEL_MAX_LEN = 22;
const LABEL_PREFIX_BOUNDARY_RE = /[\s，,；;：:。！？!?（(）)\[\]—–\-/、·|]/u;
const LEADING_DIFF_PUNCT_RE = /^[，,；;：:。！？!?（(\[—–\-\s/、·|]+/u;
const TRAILING_PREFIX_PUNCT_RE = /[，,；;：:。！？!?（(\[—–\-\s/、·|]+$/u;
const PROMPT_OPTION_LEAD_RE =
  /^\s*(?:\[\d+\]|(?:选|选项|方案|Option\s*)\s*\d+\s*[:：.)、-]?|\d+[.)、:：]\s*)\s*/iu;

interface SanitizedReplyCandidate {
  readonly rawLabel: string;
  label: string;
  readonly rawPrompt: string;
  readonly prompt: string;
  readonly description?: string;
  readonly recommended?: boolean;
  readonly deliveryActionId?: string;
}

function cleanQuickActionLabelText(raw: string): string {
  return stripMarkdownNoise(raw)
    .replace(RECOMMENDED_MARKER_RE, '')
    .replace(/^[-:：—–\s]+/u, '')
    .trim();
}

function cleanPromptForLabelSource(prompt: string): string {
  const withoutLead = prompt.trim().replace(PROMPT_OPTION_LEAD_RE, '').trim();
  return cleanQuickActionLabelText(stripQuestionOptionLead(withoutLead || prompt));
}

function clipQuickActionLabelText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function cleanDiffFragment(raw: string): string {
  let cleaned = raw.replace(LEADING_DIFF_PUNCT_RE, '').trim();
  while (
    (cleaned.endsWith('）') && !cleaned.includes('（')) ||
    (cleaned.endsWith(')') && !cleaned.includes('(')) ||
    (cleaned.endsWith(']') && !cleaned.includes('['))
  ) {
    cleaned = cleaned.slice(0, -1).trim();
  }
  return cleanQuickActionLabelText(cleaned);
}

function computeCommonPrefixBoundary(sources: readonly string[], maxLen: number): number {
  if (sources.length < 2) return 0;
  const first = sources[0]!;
  let lcpLen = first.length;
  for (let i = 1; i < sources.length; i += 1) {
    const cur = sources[i]!;
    const limit = Math.min(lcpLen, cur.length);
    let j = 0;
    while (j < limit && first[j]!.toLowerCase() === cur[j]!.toLowerCase()) {
      j += 1;
    }
    lcpLen = j;
    if (lcpLen === 0) return 0;
  }

  const prevChar = first[lcpLen - 1] ?? '';
  const allAtBoundaryAfter = sources.every(
    (s) => lcpLen >= s.length || LABEL_PREFIX_BOUNDARY_RE.test(s[lcpLen]!),
  );
  if (LABEL_PREFIX_BOUNDARY_RE.test(prevChar) || allAtBoundaryAfter) {
    return lcpLen;
  }

  for (let i = lcpLen - 1; i >= 0; i -= 1) {
    if (LABEL_PREFIX_BOUNDARY_RE.test(first[i]!)) {
      return i + 1;
    }
  }

  return lcpLen > maxLen - 6 ? Math.max(0, lcpLen - 2) : 0;
}

function selectDisambiguationSources(
  entries: readonly SanitizedReplyCandidate[],
  indices: readonly number[],
): string[] | undefined {
  const hasDistinctValues = (vals: readonly string[]): boolean =>
    vals.every((v) => v.length > 0) && new Set(vals.map((v) => v.toLowerCase())).size > 1;

  const rawLabels = indices.map((i) => entries[i]!.rawLabel);
  if (hasDistinctValues(rawLabels)) return rawLabels;

  const descriptions = indices.map((i) => cleanQuickActionLabelText(entries[i]!.description ?? ''));
  if (hasDistinctValues(descriptions)) return descriptions;

  const prompts = indices.map((i) => cleanPromptForLabelSource(entries[i]!.rawPrompt));
  if (hasDistinctValues(prompts)) return prompts;

  return undefined;
}

function disambiguateCollisionGroup(
  entries: SanitizedReplyCandidate[],
  indices: readonly number[],
  maxLen: number,
): boolean {
  const sources = selectDisambiguationSources(entries, indices);
  if (!sources) return false;

  // Fast path: if every distinguishing source already fits within maxLen and is unique, use it directly
  if (
    sources.every((s) => s.length <= maxLen) &&
    new Set(sources.map((s) => s.toLowerCase())).size === sources.length
  ) {
    for (let k = 0; k < indices.length; k += 1) {
      entries[indices[k]!]!.label = sources[k]!;
    }
    return true;
  }

  const boundaryLen = computeCommonPrefixBoundary(sources, maxLen);
  const rawPrefix = sources[0]!.slice(0, boundaryLen);
  const prefixStem = cleanQuickActionLabelText(
    rawPrefix.replace(TRAILING_PREFIX_PUNCT_RE, '').trim(),
  );
  const keepShortPrefix = prefixStem.length > 0 && prefixStem.length <= 8;
  const diffBudget = keepShortPrefix ? maxLen - prefixStem.length - 1 : maxLen;

  const formatDiff = (source: string, avoidClauseSplit: boolean): string => {
    if (source.length <= maxLen) return source;
    const diff = cleanDiffFragment(source.slice(boundaryLen));
    if (!diff) {
      return avoidClauseSplit
        ? clipQuickActionLabelText(source, maxLen)
        : trimQuickActionLabel(source, maxLen);
    }
    if (keepShortPrefix) {
      const trimmedDiff = avoidClauseSplit
        ? clipQuickActionLabelText(diff, diffBudget)
        : trimQuickActionLabel(diff, diffBudget);
      return trimmedDiff ? `${prefixStem}：${trimmedDiff}` : clipQuickActionLabelText(source, maxLen);
    }
    if (diff.length < 4 && prefixStem.length > 0) {
      const tailBudget = Math.min(6, Math.max(0, maxLen - diff.length - 1));
      if (tailBudget >= 2) {
        return `${clipQuickActionLabelText(prefixStem, tailBudget)}：${diff}`;
      }
    }
    return avoidClauseSplit
      ? clipQuickActionLabelText(diff, maxLen)
      : trimQuickActionLabel(diff, maxLen);
  };

  let proposed = sources.map((s) => formatDiff(s, false));
  // If clause-splitting inside diff caused another collision, fall back to direct clipping
  if (new Set(proposed.map((p) => p.trim().toLowerCase())).size < proposed.length) {
    const directProposed = sources.map((s) => formatDiff(s, true));
    if (
      new Set(directProposed.map((p) => p.trim().toLowerCase())).size >
      new Set(proposed.map((p) => p.trim().toLowerCase())).size
    ) {
      proposed = directProposed;
    }
  }

  let changed = false;
  for (let k = 0; k < indices.length; k += 1) {
    const idx = indices[k]!;
    const next = proposed[k]!;
    if (next && next !== entries[idx]!.label) {
      entries[idx]!.label = next;
      changed = true;
    }
  }
  return changed;
}

function disambiguateContextualReplyLabels(
  entries: SanitizedReplyCandidate[],
  maxLen = QUICK_ACTION_LABEL_MAX_LEN,
): void {
  if (entries.length < 2) return;

  for (let pass = 0; pass < 3; pass += 1) {
    const groups = new Map<string, number[]>();
    for (let i = 0; i < entries.length; i += 1) {
      const key = entries[i]!.label.trim().toLowerCase();
      const bucket = groups.get(key);
      if (bucket) {
        bucket.push(i);
      } else {
        groups.set(key, [i]);
      }
    }

    let anyChanged = false;
    for (const indices of groups.values()) {
      if (indices.length < 2) continue;
      if (disambiguateCollisionGroup(entries, indices, maxLen)) {
        anyChanged = true;
      }
    }
    if (!anyChanged) break;
  }

  // Hard invariant: never emit duplicate normalized labels among sibling reply options
  const usedLabels = new Set<string>();
  for (const entry of entries) {
    let key = entry.label.trim().toLowerCase();
    if (!usedLabels.has(key)) {
      usedLabels.add(key);
      continue;
    }
    let seq = 2;
    let candidate = entry.label;
    while (usedLabels.has(key)) {
      const suffix = ` (${seq})`;
      const base = clipQuickActionLabelText(entry.label, Math.max(1, maxLen - suffix.length));
      candidate = `${base}${suffix}`;
      key = candidate.trim().toLowerCase();
      seq += 1;
    }
    entry.label = candidate;
    usedLabels.add(key);
  }
}

function sanitizeContextualReplyActions(
  replies: readonly SessionQuickAction[],
  maxCount = MAX_CONTEXTUAL_REPLY_ACTIONS,
): SessionQuickAction[] {
  const candidates: SanitizedReplyCandidate[] = [];
  const seenPrompts = new Set<string>();
  for (const item of replies) {
    if (candidates.length >= maxCount) break;
    if (item.kind !== 'reply') continue;
    const rawPrompt = (item.prompt ?? '').trim();
    const rawLabel = cleanQuickActionLabelText(item.label);
    const label = trimQuickActionLabel(rawLabel, QUICK_ACTION_LABEL_MAX_LEN);
    if (!rawPrompt || !label) continue;
    if (
      isPlaceholderQuickReplyAction({
        label,
        prompt: rawPrompt,
        ...(item.description ? { description: item.description } : {}),
      })
    ) {
      continue;
    }
    const key = rawPrompt.toLowerCase();
    if (seenPrompts.has(key)) continue;
    seenPrompts.add(key);
    candidates.push({
      rawLabel,
      label,
      rawPrompt,
      prompt: clipText(rawPrompt, 360),
      ...(item.description?.trim() ? { description: clipText(item.description.trim(), 88) } : {}),
      ...(item.recommended ? { recommended: true } : {}),
      ...(item.deliveryActionId?.trim() ? { deliveryActionId: item.deliveryActionId.trim() } : {}),
    });
  }

  disambiguateContextualReplyLabels(candidates, QUICK_ACTION_LABEL_MAX_LEN);

  return candidates.map((entry, idx) => ({
    id: String(idx + 1),
    label: entry.label,
    kind: 'reply',
    prompt: entry.prompt,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.recommended ? { recommended: true } : {}),
    ...(entry.deliveryActionId ? { deliveryActionId: entry.deliveryActionId } : {}),
  }));
}

function stripQuestionOptionLead(text: string): string {
  const trimmed = text.trim();
  const stripped = trimmed.replace(QUESTION_OPTION_PREFIX_RE, '').trim();
  return stripped.length >= 3 ? stripped : trimmed;
}

function trimQuickActionLabel(raw: string, maxLen = QUICK_ACTION_LABEL_MAX_LEN): string {
  const clean = cleanQuickActionLabelText(raw);
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  // Only split on parenthetical details, Chinese clause punctuation, or long dashes when exceeding maxLen
  const lead = clean.split(/[（(，；;]|——| — /u)[0]?.trim() || '';
  if (lead.length >= 4 && lead.length <= maxLen) {
    return lead;
  }
  return clipQuickActionLabelText(clean, maxLen);
}

function normalizeWrappedExplicitMarkers(text: string): string {
  return text
    .replace(
      /`(\s*(?:\[\d\]|[①②③④⑤⑥⑦⑧⑨])(?:\s*(?:[\[(（]\s*(?:recommended|推荐)\s*[\])）]|(?:recommended|推荐)))?\s*[:：]?\s*)`/giu,
      '$1',
    )
    .replace(
      /\*\*(\s*(?:\[\d\]|[①②③④⑤⑥⑦⑧⑨])(?:\s*(?:[\[(（]\s*(?:recommended|推荐)\s*[\])）]|(?:recommended|推荐)))?\s*[:：]?\s*)\*\*/giu,
      '$1',
    )
    .replace(
      /__(\s*(?:\[\d\]|[①②③④⑤⑥⑦⑧⑨])(?:\s*(?:[\[(（]\s*(?:recommended|推荐)\s*[\])）]|(?:recommended|推荐)))?\s*[:：]?\s*)__/giu,
      '$1',
    );
}

/**
 * Deterministically extracts user-selectable reply options (e.g. `- [1] (Recommended) ...`,
 * `- [2] ...`, question-cued `1. ...` / `2. ...`, or inline `1) ...；2) ...`) from raw task
 * output or distilled nextStep text so short turns and fallbacks still yield actionable,
 * task-specific quick dispositions.
 */
export function extractReplyQuickActionsFromText(rawText?: string): SessionQuickAction[] {
  if (!rawText || !rawText.trim()) return [];
  const bounded = rawText.replace(/\r\n/gu, '\n').slice(0, 6000);
  // Strip fenced code blocks so code samples never masquerade as choices
  const withoutCode = bounded.replace(/```[\s\S]*?```/gu, '\n');
  const lines = withoutCode.split('\n');

  interface CandidateOption {
    readonly num: number;
    readonly text: string;
    readonly bracketed: boolean;
    readonly recommended: boolean;
    readonly lineIdx: number;
  }

  const unwrapLeadingMarkerWrappers = (withoutBullet: string): string => {
    let normalized = withoutBullet;
    for (let pass = 0; pass < 2; pass += 1) {
      const wrapped =
        /^(?:`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__)\s*(.*)$/u.exec(normalized);
      if (!wrapped) break;
      const inner = (wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? '').trim();
      const outer = (wrapped[4] ?? '').trim();
      if (!/^(?:(?:\*\*|__|`)\s*)?(?:\[\d\]|[①②③④⑤⑥⑦⑧⑨])/u.test(inner)) {
        break;
      }
      const cleanOuter = outer.replace(/^(?:[:：、—–]\s*|-\s+)/u, '');
      normalized = cleanOuter ? `${inner} ${cleanOuter}` : inner;
    }
    return normalized;
  };

  const parseBracketStandaloneLine = (
    line: string,
  ): { readonly num: number; readonly body: string } | null => {
    const withoutBullet = line.replace(/^\s*(?:[-*•]\s+)?/u, '').trim();
    if (!withoutBullet) return null;
    const normalized = unwrapLeadingMarkerWrappers(withoutBullet);
    // Reject Markdown reference-style link definitions like `[1]: https://example.com`
    if (MARKDOWN_REF_LINK_DEF_RE.test(normalized)) return null;

    const m = /^\[(\d)\]\s*(?:[:：、]\s*)?(.+?)\s*$/u.exec(normalized);
    if (!m?.[1] || !m[2]) return null;
    const num = Number.parseInt(m[1], 10);
    if (num < 1 || num > 9) return null;
    const body = m[2].trim();
    if (body.length < 2) return null;
    // Do not misparse markdown links `[1](https://...)` or bare URLs as choices
    if (/^\((?:https?:\/\/|\/|#)/iu.test(body)) return null;
    if (PURE_URL_RE.test(body) || PURE_URL_RE.test(stripMarkdownNoise(body))) return null;
    // Leave single lines containing multiple inline choices (`[1] A [2] B`) to inline splitter
    if (new RegExp(`\\[${num + 1}\\]`, 'u').test(body)) return null;
    return { num, body };
  };

  const parseCircledStandaloneLine = (
    line: string,
  ): { readonly num: number; readonly body: string } | null => {
    const withoutBullet = line.replace(/^\s*(?:[-*•]\s+)?/u, '').trim();
    if (!withoutBullet) return null;
    const normalized = unwrapLeadingMarkerWrappers(withoutBullet);

    const m = /^([①②③④⑤⑥⑦⑧⑨])\s*(?:[:：、]\s*)?(.+?)\s*$/u.exec(normalized);
    if (!m?.[1] || !m[2]) return null;
    const num = DISPOSITION_CIRCLED_OR_ZH_NUM[m[1]];
    if (!num || num < 1 || num > 9) return null;
    const body = m[2].trim();
    if (body.length < 2) return null;
    if (COMPLETED_STEP_PREFIX_RE.test(body)) return null;
    if (PURE_URL_RE.test(body) || PURE_URL_RE.test(stripMarkdownNoise(body))) return null;
    // Leave single lines containing multiple inline choices (`① A ② B`) to inline splitter
    if (/[②③④⑤⑥⑦⑧⑨]/u.test(body)) return null;
    return { num, body };
  };

  const numberedRe =
    /^\s*(?:[-*•]\s+)?(?:选项|方案|Option\s*)?(\d)[.)、:：]\s+(.+?)\s*$/iu;

  type StandaloneCandidateKind = 'bracket' | 'circled' | 'plain';

  const parseStandaloneCandidates = (kind: StandaloneCandidateKind): CandidateOption[] => {
    const found: CandidateOption[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      let num: number;
      let body: string;
      if (kind === 'bracket') {
        const parsed = parseBracketStandaloneLine(line);
        if (!parsed) continue;
        num = parsed.num;
        body = parsed.body;
      } else if (kind === 'circled') {
        const parsed = parseCircledStandaloneLine(line);
        if (!parsed) continue;
        num = parsed.num;
        body = parsed.body;
      } else {
        const m = numberedRe.exec(line);
        if (!m?.[1] || !m[2]) continue;
        num = Number.parseInt(m[1], 10);
        if (num < 1 || num > 9) continue;
        body = m[2].trim();
        if (body.length < 2) continue;
        if (COMPLETED_STEP_PREFIX_RE.test(body)) continue;
        if (PURE_URL_RE.test(body) || PURE_URL_RE.test(stripMarkdownNoise(body))) continue;
      }
      const plainBody = stripMarkdownNoise(body);
      const recommended =
        RECOMMENDED_MARKER_RE.test(plainBody) || /(?:recommended|推荐)/iu.test(plainBody.slice(0, 24));
      found.push({
        num,
        text: body,
        bracketed: kind === 'bracket',
        recommended,
        lineIdx: i,
      });
    }
    return found;
  };

  const selectBestSequence = (candidates: readonly CandidateOption[]): CandidateOption[] => {
    // Prefer the LAST sequential 1..k group (choices usually sit at the end of a reply)
    let best: CandidateOption[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (candidates[i]!.num !== 1) continue;
      const seq: CandidateOption[] = [candidates[i]!];
      let expected = 2;
      for (let j = i + 1; j < candidates.length && seq.length < MAX_RAW_LLM_QUICK_ACTIONS; j += 1) {
        const next = candidates[j]!;
        if (next.lineIdx - seq[seq.length - 1]!.lineIdx > 4) break;
        if (next.num === expected) {
          seq.push(next);
          expected += 1;
        } else if (next.num === 1) {
          break;
        }
      }
      if (seq.length >= 2) {
        best = seq;
      }
    }
    return best;
  };

  const selectBestCuedStandaloneSequence = (
    candidates: readonly CandidateOption[],
  ): CandidateOption[] => {
    const seq = selectBestSequence(candidates);
    if (seq.length < 2) return [];
    const firstLineIdx = seq[0]!.lineIdx;
    const lastLineIdx = seq[seq.length - 1]!.lineIdx;
    const precedingText = lines.slice(Math.max(0, firstLineIdx - 3), firstLineIdx).join('\n');
    const followingText = lines.slice(lastLineIdx + 1, lastLineIdx + 3).join('\n');
    const hasCue =
      seq.some((o) => o.recommended) ||
      PLAIN_NUMBERED_CHOICE_CUE_RE.test(precedingText) ||
      PLAIN_NUMBERED_CHOICE_CUE_RE.test(followingText);
    return hasCue ? seq : [];
  };

  const extractInlineNumberedChoices = (
    mode: 'bracket_only' | 'non_bracket',
  ): CandidateOption[] => {
    const inlineMarkerRe =
      /(?:([①②③④⑤⑥⑦⑧⑨])|(?<![\dA-Za-z_])(?:\[(\d)\]|[(（](\d)[)）]|(\d)[)）]|(\d)[.、](?=\s)))/gu;
    const trailingSentenceEndRe = /[。！？!?]|\.\s+(?=[A-Z\u4e00-\u9fff])/u;
    const validAfterPlainMarkerRe = /^(?:\s+|[\u4e00-\u9fffA-Za-z「『“"‘'【])/u;
    const validAfterExplicitMarkerRe = /^(?:\s+|[\u4e00-\u9fffA-Za-z「『“"‘'【（(`*、.．:：])/u;
    const bulletLineRe = /^\s*[-*•]\s+/u;

    const hasUnclosedParenBefore = (line: string, pos: number): boolean => {
      let depth = 0;
      let lastOpenIdx = -1;
      for (let idx = 0; idx < pos; idx += 1) {
        const ch = line[idx];
        if (ch === '(' || ch === '（') {
          depth += 1;
          lastOpenIdx = idx;
        } else if ((ch === ')' || ch === '）') && depth > 0) {
          depth -= 1;
        }
      }
      if (depth <= 0) return false;
      // Allow inline numbered choices explicitly introduced inside parens like `（待确认：1) ...；2) ...）`
      const between = line.slice(lastOpenIdx + 1, pos).trimEnd();
      return !/[：:；;]$/.test(between);
    };

    type InlineMarkerStyle = 'circled' | 'bracket' | 'paren' | 'plain';

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const rawLine = lines[i]!;
      const line = normalizeWrappedExplicitMarkers(rawLine);
      if (MARKDOWN_REF_LINK_DEF_RE.test(line.trim())) continue;
      const markers: Array<{
        readonly num: number;
        readonly index: number;
        readonly endIndex: number;
        readonly bracketed: boolean;
        readonly style: InlineMarkerStyle;
      }> = [];
      let m: RegExpExecArray | null;
      inlineMarkerRe.lastIndex = 0;
      while ((m = inlineMarkerRe.exec(line)) !== null) {
        const circled = m[1];
        const rawNum = m[2] ?? m[3] ?? m[4] ?? m[5];
        const num = circled
          ? DISPOSITION_CIRCLED_OR_ZH_NUM[circled]
          : rawNum
            ? Number.parseInt(rawNum, 10)
            : undefined;
        if (!num || num < 1 || num > 9) continue;
        const style: InlineMarkerStyle = circled
          ? 'circled'
          : m[2]
            ? 'bracket'
            : m[3] || m[4]
              ? 'paren'
              : 'plain';
        if (mode === 'bracket_only' && style !== 'bracket') continue;
        if (mode === 'non_bracket' && style === 'bracket') continue;
        const endIndex = m.index + m[0].length;
        const after = line.slice(endIndex);
        // Reject closing parens of parenthetical annotations like `(ahead 1)、foo(ahead 2)`
        if (m[4] && hasUnclosedParenBefore(line, m.index)) continue;
        // Reject markdown links `[1](https://...)` and reference links `[1]: https://...`
        if (m[2] && /^(?:\((?:https?:\/\/|\/|#)|:\s*<?https?:\/\/)/iu.test(after)) continue;
        const isExplicitSyntax = Boolean(circled || m[2]);
        // Reject markers immediately followed by list/clause separators like `(ahead 1)、`
        if (!(isExplicitSyntax ? validAfterExplicitMarkerRe : validAfterPlainMarkerRe).test(after)) {
          continue;
        }
        markers.push({
          num,
          index: m.index,
          endIndex,
          // Only bracketed `[1]/[2]` is semantically cue-free; free-text `①②③` still requires a choice cue
          bracketed: Boolean(m[2]),
          style,
        });
      }
      if (markers.length < 2) continue;

      let bestSeq: typeof markers = [];
      for (let a = 0; a < markers.length; a += 1) {
        if (markers[a]!.num !== 1) continue;
        const seq = [markers[a]!];
        let expected = 2;
        for (let b = a + 1; b < markers.length && seq.length < MAX_RAW_LLM_QUICK_ACTIONS; b += 1) {
          const next = markers[b]!;
          if (next.style !== seq[0]!.style) continue;
          if (next.index - seq[seq.length - 1]!.endIndex > 240) break;
          if (next.num === expected) {
            seq.push(next);
            expected += 1;
          } else if (next.num === 1) {
            break;
          }
        }
        if (seq.length >= 2) {
          bestSeq = seq;
        }
      }
      if (bestSeq.length < 2) continue;

      const items: CandidateOption[] = [];
      let valid = true;
      for (let k = 0; k < bestSeq.length; k += 1) {
        const cur = bestSeq[k]!;
        let segment =
          k + 1 < bestSeq.length
            ? line.slice(cur.endIndex, bestSeq[k + 1]!.index)
            : line.slice(cur.endIndex);
        if (k + 1 === bestSeq.length) {
          const endPos = segment.search(trailingSentenceEndRe);
          if (endPos >= 0) {
            segment = segment.slice(0, endPos);
          }
        }
        let cleaned = segment
          .trim()
          .replace(/^[、.．:：\s]+/u, '')
          .replace(/[；;，,、。.\s]+$/u, '');
        if (k + 1 < bestSeq.length) {
          cleaned = cleaned
            .replace(/(?:[；;，,、\s]*(?:或者|还是|或)|[；;，,、\s]+(?:or|and))$/iu, '')
            .replace(/[；;，,、。.\s]+$/u, '');
        }
        cleaned = cleaned.trim();
        const plainCleaned = stripMarkdownNoise(cleaned);
        if (
          cleaned.length < 2 ||
          INLINE_CHOICE_CONNECTOR_ONLY_RE.test(cleaned) ||
          PURE_URL_RE.test(cleaned) ||
          PURE_URL_RE.test(plainCleaned) ||
          (!cur.bracketed && COMPLETED_STEP_PREFIX_RE.test(cleaned))
        ) {
          valid = false;
          break;
        }
        const recommended =
          RECOMMENDED_MARKER_RE.test(plainCleaned) ||
          /(?:recommended|推荐)/iu.test(plainCleaned.slice(0, 24));
        items.push({
          num: cur.num,
          text: cleaned,
          bracketed: cur.bracketed,
          recommended,
          lineIdx: i,
        });
      }
      if (!valid || items.length < 2) continue;

      const prefixOnLine = line.slice(Math.max(0, bestSeq[0]!.index - 80), bestSeq[0]!.index);
      // Do not bleed choice cues across sibling bullet lines (e.g. a prior bullet in `关键产出`)
      const prevLines = bulletLineRe.test(line)
        ? ''
        : lines
            .slice(Math.max(0, i - 2), i)
            .filter((l) => !bulletLineRe.test(l))
            .join('\n');
      const itemsText = items.map((it) => it.text).join(' ');
      const hasCue =
        items.some((it) => it.recommended) ||
        items.every((it) => it.bracketed) ||
        CHOICE_CONTEXT_CUE_RE.test(prefixOnLine) ||
        CHOICE_CONTEXT_CUE_RE.test(prevLines) ||
        CHOICE_CONTEXT_CUE_RE.test(itemsText);
      if (hasCue) {
        return items;
      }
    }
    return [];
  };

  // Tier 1 (unconditional highest priority): explicit bracket `[1]/[2]`
  // (standalone `[1]` first, then inline `style === 'bracket'` `[1]...[2]...`)
  let chosen = selectBestSequence(parseStandaloneCandidates('bracket'));
  if (chosen.length === 0) {
    chosen = extractInlineNumberedChoices('bracket_only');
  }

  // Tier 2 (cued candidates): non-bracket inline (`①②`, `1)/2)`) vs cued standalone (`①②`, `1./2.`),
  // competing by trailing `lineIdx` so choices closer to the end of the reply win.
  if (chosen.length === 0) {
    const tier2Candidates: CandidateOption[][] = [
      selectBestCuedStandaloneSequence(parseStandaloneCandidates('circled')),
      selectBestCuedStandaloneSequence(parseStandaloneCandidates('plain')),
      extractInlineNumberedChoices('non_bracket'),
    ].filter((seq) => seq.length >= 2);
    if (tier2Candidates.length > 0) {
      tier2Candidates.sort(
        (a, b) => b[b.length - 1]!.lineIdx - a[a.length - 1]!.lineIdx,
      );
      chosen = tier2Candidates[0]!;
    }
  }

  const rawExtracted: SessionQuickAction[] = [];
  for (const opt of chosen) {
    const cleanRaw = stripMarkdownNoise(opt.text).replace(RECOMMENDED_MARKER_RE, '').trim();
    const cleanFull = stripQuestionOptionLead(cleanRaw);
    const label = cleanQuickActionLabelText(cleanFull);
    if (!label || PURE_URL_RE.test(label) || PURE_URL_RE.test(cleanFull)) continue;
    rawExtracted.push({
      id: String(opt.num),
      label,
      kind: 'reply',
      prompt: `选 ${opt.num}：${cleanFull || label}`,
      description: clipText(cleanFull || label, 88),
      ...(opt.recommended ? { recommended: true } : {}),
    });
  }
  return sanitizeContextualReplyActions(rawExtracted, MAX_CONTEXTUAL_REPLY_ACTIONS);
}

function normalizeContextualReplyActions(
  rawActions: readonly {
    readonly label: string;
    readonly prompt: string;
    readonly description?: string;
    readonly recommended?: boolean;
  }[],
): SessionQuickAction[] {
  const candidates: SessionQuickAction[] = [];
  for (const item of rawActions) {
    const prompt = item.prompt.trim();
    const label = cleanQuickActionLabelText(item.label);
    if (!prompt || !label) continue;
    candidates.push({
      id: String(candidates.length + 1),
      label,
      kind: 'reply',
      prompt,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      ...(item.recommended ? { recommended: true } : {}),
    });
  }
  return sanitizeContextualReplyActions(candidates, MAX_CONTEXTUAL_REPLY_ACTIONS);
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
const DISPOSITION_TARGET_OPTION_NUM_RE =
  /(?:\[(\d)\]|【(\d)】|(?:方案|选项|option)\s*(\d)(?!\d)|(?:方案|选项)\s*([一二三四五六七八九])|(?:^|\s)([①②③④⑤⑥⑦⑧⑨])(?:\s|$))/iu;
const DISPOSITION_ACTION_OPTION_NUM_RE =
  /^\s*(?:\[(\d)\]|【(\d)】|(?:方案|选项|option)\s*(\d)(?!\d)\s*[:：.)、-]?|(?:方案|选项)\s*([一二三四五六七八九])\s*[:：.)、-]?)/iu;
const DISPOSITION_LEADING_PLAN_BOILERPLATE_RE =
  /^(?:(?:方案|选项|选择|option)\s*(?:\d+|[一二三四五六七八九十A-Za-z])?|处置方案|处理方案|建议方案|建议操作|建议动作|推荐方案|可选方案)\s*[:：—–-]\s*/iu;
const DISPOSITION_GENERIC_TARGET_STEM_RE =
  /^(?:修复方向|修复方案|处理方向|处理方案|处理方式|处置方向|处置方案|处置方式|方案选择|选择方式|决策项|待选项|下一步|方案|选项|建议|option|choice|approach|plan)$/iu;
const DISPOSITION_SECTION_HEADER_RE =
  /^\s*\*\*(?:处置方案|Dispositions?)\*\*\s*[：:]\s*(.*)$/iu;
const DISPOSITION_EXTRA_SECTION_STOP_RE =
  /^\*\*(?:产物|Artifacts?|使用方式|使用方法|使用说明|用法|Pending Confirmation)\*\*\s*[：:]/iu;
const DISPOSITION_REASON_SPLIT_RE =
  /^(.*?)\s*(?:—|--)\s*(?:依据|原因|Reason)\s*[:：]\s*(.+)$/iu;

const DISPOSITION_CIRCLED_OR_ZH_NUM: Readonly<Record<string, number>> = {
  '①': 1,
  '②': 2,
  '③': 3,
  '④': 4,
  '⑤': 5,
  '⑥': 6,
  '⑦': 7,
  '⑧': 8,
  '⑨': 9,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseDispositionOptionNum(raw?: string, fromAction = false): number | undefined {
  if (!raw) return undefined;
  const re = fromAction ? DISPOSITION_ACTION_OPTION_NUM_RE : DISPOSITION_TARGET_OPTION_NUM_RE;
  const m = re.exec(raw);
  if (!m) return undefined;
  const digit = m[1] ?? m[2] ?? m[3];
  if (digit) {
    const n = Number.parseInt(digit, 10);
    return n >= 1 && n <= 9 ? n : undefined;
  }
  const sym = m[4] ?? m[5];
  return sym ? DISPOSITION_CIRCLED_OR_ZH_NUM[sym] : undefined;
}

function normalizeDispositionTargetStem(rawTarget?: string): {
  readonly stem: string;
  readonly shortName: string;
} {
  if (!rawTarget?.trim()) return { stem: '', shortName: '' };
  const plain = stripMarkdownNoise(rawTarget).trim();
  const withoutMeta = plain.replace(/\s*[（(][^()（）]+[)）]\s*$/u, '').trim() || plain;
  const stem = withoutMeta
    .replace(/(?:\[\d\]|【\d】|[①②③④⑤⑥⑦⑧⑨])/gu, ' ')
    .replace(/(?:方案|选项|option)\s*(?:\d+|[一二三四五六七八九])\s*[:：—–-]?/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return { stem, shortName: stem || withoutMeta };
}

function cleanDispositionActionText(rawAction: string): string {
  return stripMarkdownNoise(rawAction)
    .replace(RECOMMENDED_MARKER_RE, '')
    .replace(DISPOSITION_ACTION_OPTION_NUM_RE, '')
    .replace(DISPOSITION_LEADING_PLAN_BOILERPLATE_RE, '')
    .trim();
}

function splitInlineDispositionChoices(
  rawAction: string,
): Array<{ readonly num: number; readonly text: string; readonly recommended: boolean }> {
  const normalized = normalizeWrappedExplicitMarkers(rawAction).trim();
  if (!normalized) return [];

  const extractByPattern = (
    re: RegExp,
    parseNum: (m: RegExpExecArray) => number | undefined,
  ): Array<{ readonly num: number; readonly text: string; readonly recommended: boolean }> => {
    const markers: Array<{ readonly num: number; readonly index: number; readonly endIndex: number }> =
      [];
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(normalized)) !== null) {
      const num = parseNum(m);
      if (!num || num < 1 || num > 9) continue;
      markers.push({ num, index: m.index, endIndex: m.index + m[0].length });
    }
    if (markers.length < 2) return [];

    let bestSeq: typeof markers = [];
    for (let a = 0; a < markers.length; a += 1) {
      if (markers[a]!.num !== 1) continue;
      const seq = [markers[a]!];
      let expected = 2;
      for (let b = a + 1; b < markers.length && seq.length < MAX_RAW_LLM_QUICK_ACTIONS; b += 1) {
        const next = markers[b]!;
        if (next.num === expected) {
          seq.push(next);
          expected += 1;
        } else if (next.num === 1) {
          break;
        }
      }
      if (seq.length >= 2) {
        bestSeq = seq;
      }
    }
    if (bestSeq.length < 2) return [];

    const out: Array<{ readonly num: number; readonly text: string; readonly recommended: boolean }> =
      [];
    for (let k = 0; k < bestSeq.length; k += 1) {
      const cur = bestSeq[k]!;
      const rawSeg =
        k + 1 < bestSeq.length
          ? normalized.slice(cur.endIndex, bestSeq[k + 1]!.index)
          : normalized.slice(cur.endIndex);
      let seg = rawSeg
        .trim()
        .replace(/^[、.．:：\s]+/u, '')
        .replace(/[；;，,、。.\s]+$/u, '');
      if (k + 1 < bestSeq.length) {
        seg = seg
          .replace(/(?:[；;，,、\s]*(?:或者|还是|或)|[；;，,、\s]+(?:or|and))$/iu, '')
          .replace(/[；;，,、。.\s]+$/u, '');
      }
      seg = seg.trim();
      if (seg.length < 2 || INLINE_CHOICE_CONNECTOR_ONLY_RE.test(seg)) {
        return [];
      }
      const plainSeg = stripMarkdownNoise(seg);
      const recommended =
        RECOMMENDED_MARKER_RE.test(plainSeg) ||
        /(?:recommended|推荐)/iu.test(plainSeg.slice(0, 24));
      const cleanText =
        cleanDispositionActionText(seg) || plainSeg.replace(RECOMMENDED_MARKER_RE, '').trim();
      if (!cleanText || cleanText.length < 2) {
        return [];
      }
      out.push({ num: cur.num, text: cleanText, recommended });
    }
    return out.length >= 2 ? out : [];
  };

  const fromCircled = extractByPattern(
    /([①②③④⑤⑥⑦⑧⑨])/gu,
    (m) => DISPOSITION_CIRCLED_OR_ZH_NUM[m[1]!],
  );
  if (fromCircled.length >= 2) return fromCircled;

  return extractByPattern(
    /(?<![\dA-Za-z_])\[(\d)\](?!\((?:https?:\/\/|\/|#))/giu,
    (m) => Number.parseInt(m[1]!, 10),
  );
}

/**
 * Converts selectable structured dispositions into contextual `reply` quick actions.
 * Supports:
 * - single or multi-item dispositions whose `action` contains inline `① ... ② ...` / `[1] ... [2] ...`
 *   sequential choices (even when tag is `待选择`/`待拍板`/`待确认`/`待决定` or missing),
 * - >=2 items with choice/recommendation signals (sequential option numbers or choice/recommendation tags),
 * - a single item explicitly tagged as recommended.
 */
export function extractReplyQuickActionsFromDispositions(
  dispositions: readonly HandoffDispositionItem[],
): SessionQuickAction[] {
  const validItems = dispositions.filter(
    (d) => d.action.trim().length > 0 && !isPlaceholderSummaryText(d.action),
  );
  if (validItems.length === 0) return [];

  const analyzed = validItems.map((item) => {
    const cleanTag = item.tag?.replace(/^[\[【（(]+|[\]】）)]+$/gu, '').trim() ?? '';
    const optionNum =
      parseDispositionOptionNum(item.target, false) ??
      parseDispositionOptionNum(item.action, true);
    const hasExplicitRecTag = Boolean(cleanTag && DISPOSITION_RECOMMENDED_TAG_RE.test(cleanTag));
    const hasChoiceTag = Boolean(cleanTag && DISPOSITION_CHOICE_TAG_RE.test(cleanTag));
    const recommended = hasExplicitRecTag || RECOMMENDED_MARKER_RE.test(item.action);
    const inlineChoices = splitInlineDispositionChoices(item.action);
    const { stem, shortName } = normalizeDispositionTargetStem(item.target);
    return {
      item,
      optionNum,
      hasExplicitRecTag,
      hasChoiceTag,
      recommended,
      inlineChoices,
      targetStem: stem,
      targetShort: shortName,
    };
  });

  const numberedItems = analyzed.filter((entry) => entry.optionNum !== undefined);
  const hasSequentialOptionNums =
    numberedItems.length >= 2 &&
    numberedItems.every((entry, idx) => entry.optionNum === idx + 1);
  const choiceTaggedItems = analyzed.filter(
    (entry) => entry.hasChoiceTag || entry.recommended || entry.inlineChoices.length >= 2,
  );

  let selected: typeof analyzed;
  if (analyzed.length === 1) {
    if (analyzed[0]!.inlineChoices.length >= 2 || analyzed[0]!.hasExplicitRecTag) {
      selected = analyzed;
    } else {
      return [];
    }
  } else if (hasSequentialOptionNums) {
    selected = analyzed.filter(
      (entry) =>
        entry.optionNum !== undefined ||
        entry.hasChoiceTag ||
        entry.recommended ||
        entry.inlineChoices.length >= 2,
    );
  } else if (choiceTaggedItems.length >= 2) {
    selected = choiceTaggedItems;
  } else {
    const inlineOnly = analyzed.filter((entry) => entry.inlineChoices.length >= 2);
    if (inlineOnly.length >= 1) {
      selected = inlineOnly;
    } else {
      return [];
    }
  }

  if (selected.length === 0) return [];

  const anyInlineExpanded = selected.some((entry) => entry.inlineChoices.length >= 2);
  const explicitNums = selected.map((entry) => entry.optionNum);
  const useExplicitNums =
    !anyInlineExpanded &&
    explicitNums.every((n): n is number => n !== undefined) &&
    new Set(explicitNums).size === explicitNums.length &&
    explicitNums.every((n, idx) => n === idx + 1);

  const stems = selected.map((entry) => entry.targetStem.toLowerCase());
  const hasDistinctTargets =
    selected.length === 1
      ? Boolean(
          selected[0]!.targetStem &&
            !DISPOSITION_GENERIC_TARGET_STEM_RE.test(selected[0]!.targetStem),
        )
      : stems.every((s) => s.length > 0) && new Set(stems).size === stems.length;

  const rawExtracted: SessionQuickAction[] = [];
  let seqId = 1;
  for (let idx = 0; idx < selected.length; idx += 1) {
    const entry = selected[idx]!;
    const includeTargetPrefix =
      hasDistinctTargets &&
      Boolean(entry.targetShort) &&
      !DISPOSITION_GENERIC_TARGET_STEM_RE.test(entry.targetStem);

    if (entry.inlineChoices.length >= 2) {
      for (const choice of entry.inlineChoices) {
        const id = String(seqId);
        seqId += 1;
        const targetAlreadyInAction =
          includeTargetPrefix &&
          choice.text.toLowerCase().includes(entry.targetShort.toLowerCase());
        const textBody =
          includeTargetPrefix && !targetAlreadyInAction
            ? `${entry.targetShort}：${choice.text}`
            : choice.text;
        const label = cleanQuickActionLabelText(textBody);
        if (!label) continue;
        rawExtracted.push({
          id,
          label,
          kind: 'reply',
          prompt: `选 ${id}：${textBody}`,
          description: clipText(textBody, 88),
          ...(choice.recommended ? { recommended: true } : {}),
        });
      }
      continue;
    }

    const id = useExplicitNums ? String(entry.optionNum!) : String(seqId);
    seqId += 1;
    const actionClean =
      cleanDispositionActionText(entry.item.action) ||
      stripMarkdownNoise(entry.item.action).replace(RECOMMENDED_MARKER_RE, '').trim();
    if (!actionClean) continue;

    const targetAlreadyInAction =
      includeTargetPrefix &&
      actionClean.toLowerCase().includes(entry.targetShort.toLowerCase());
    const textBody =
      includeTargetPrefix && !targetAlreadyInAction
        ? `${entry.targetShort}：${actionClean}`
        : actionClean;
    const label = cleanQuickActionLabelText(textBody);
    if (!label) continue;

    rawExtracted.push({
      id,
      label,
      kind: 'reply',
      prompt: `选 ${id}：${textBody}`,
      description: clipText(textBody, 88),
      ...(entry.recommended ? { recommended: true } : {}),
    });
  }

  return sanitizeContextualReplyActions(rawExtracted, MAX_CONTEXTUAL_REPLY_ACTIONS);
}

function parseDispositionSectionBullet(rawBullet: string): HandoffDispositionItem | null {
  const trimmed = rawBullet.trim();
  if (!trimmed) return null;

  let head = trimmed;
  let reason: string | undefined;
  const reasonMatch = DISPOSITION_REASON_SPLIT_RE.exec(trimmed);
  if (reasonMatch?.[1] && reasonMatch[2]) {
    head = reasonMatch[1].trim();
    reason = reasonMatch[2].trim();
  }

  const boldTargetMatch =
    /^\*\*([^*]+)\*\*\s*(?:\[([^\]\n]{1,20})\]|【([^】\n]{1,20})】)?\s*[:：]\s*(.+)$/u.exec(head);
  if (boldTargetMatch?.[1] && boldTargetMatch[4]) {
    let target = boldTargetMatch[1].trim();
    let tag = (boldTargetMatch[2] ?? boldTargetMatch[3])?.trim();
    if (!tag) {
      const embeddedTag = /^(.*?)\s*(?:\[([^\]\n]{1,20})\]|【([^】\n]{1,20})】)$/u.exec(target);
      const candidateTag = (embeddedTag?.[2] ?? embeddedTag?.[3])?.trim();
      if (embeddedTag?.[1]?.trim() && candidateTag && DISPOSITION_CHOICE_TAG_RE.test(candidateTag)) {
        target = embeddedTag[1].trim();
        tag = candidateTag;
      }
    }
    return {
      target,
      ...(tag ? { tag } : {}),
      action: boldTargetMatch[4].trim(),
      ...(reason ? { reason } : {}),
    };
  }

  const leadingBracketMatch =
    /^(?:\[([^\]\n]{1,20})\]|【([^】\n]{1,20})】)\s*[:：]?\s*(.+)$/u.exec(head);
  if (leadingBracketMatch?.[3]) {
    const bracket = (leadingBracketMatch[1] ?? leadingBracketMatch[2])?.trim() ?? '';
    const rest = leadingBracketMatch[3].trim();
    if (/^\d$/u.test(bracket)) {
      return {
        target: `[${bracket}]`,
        action: rest,
        ...(reason ? { reason } : {}),
      };
    }
    return {
      ...(bracket ? { tag: bracket } : {}),
      action: rest,
      ...(reason ? { reason } : {}),
    };
  }

  const plainTargetTagMatch =
    /^([^:：\n]{1,64}?)\s*(?:\[([^\]\n]{1,20})\]|【([^】\n]{1,20})】)\s*[:：]\s*(.+)$/u.exec(head);
  if (plainTargetTagMatch?.[1] && plainTargetTagMatch[4]) {
    const candidateTag = (plainTargetTagMatch[2] ?? plainTargetTagMatch[3])?.trim();
    if (candidateTag && DISPOSITION_CHOICE_TAG_RE.test(candidateTag)) {
      return {
        target: plainTargetTagMatch[1].trim(),
        tag: candidateTag,
        action: plainTargetTagMatch[4].trim(),
        ...(reason ? { reason } : {}),
      };
    }
  }

  return {
    action: head,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Extracts selectable `reply` quick actions strictly from the `**处置方案**：` / `**Dispositions**：`
 * section of a structured summary without scanning unrelated sections such as `**关键产出**：`.
 */
export function extractReplyQuickActionsFromDispositionSection(
  summaryMarkdown?: string,
): SessionQuickAction[] {
  if (!summaryMarkdown || !summaryMarkdown.trim()) return [];
  const lines = summaryMarkdown.replace(/\r\n/gu, '\n').split('\n');
  const sectionLines: string[] = [];
  let inSection = false;
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as '`' | '~';
      if (!activeFenceChar) {
        activeFenceChar = ch;
        activeFenceLen = marker.length;
      } else if (
        activeFenceChar === ch &&
        marker.length >= activeFenceLen &&
        /^\s{0,3}(?:`{3,}|~{3,})\s*$/u.test(line)
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
    }

    if (!activeFenceChar) {
      const trimmed = line.trim();
      if (!inSection) {
        const startMatch = DISPOSITION_SECTION_HEADER_RE.exec(line);
        if (startMatch) {
          inSection = true;
          if (startMatch[1]?.trim()) {
            sectionLines.push(startMatch[1].trim());
          }
        }
        continue;
      }
      if (
        STRUCTURED_SECTION_HEADER_RE.test(trimmed) ||
        DISPOSITION_EXTRA_SECTION_STOP_RE.test(trimmed) ||
        /^#{1,4}\s+/u.test(trimmed)
      ) {
        break;
      }
    }

    if (inSection) {
      sectionLines.push(line);
    }
  }

  if (sectionLines.length === 0) return [];

  const rawBullets: string[] = [];
  for (const line of sectionLines) {
    const bulletMatch = /^\s*[-*•]\s+(.+)$/u.exec(line);
    if (bulletMatch?.[1]) {
      rawBullets.push(bulletMatch[1].trim());
    } else if (rawBullets.length > 0 && /^\s+\S/u.test(line)) {
      rawBullets[rawBullets.length - 1] = `${rawBullets[rawBullets.length - 1]!} ${line.trim()}`;
    }
  }

  const parsedDispositions = rawBullets
    .map(parseDispositionSectionBullet)
    .filter((item): item is HandoffDispositionItem => item !== null);
  const fromDispositions = extractReplyQuickActionsFromDispositions(parsedDispositions);
  if (fromDispositions.length > 0) {
    return fromDispositions;
  }

  return extractReplyQuickActionsFromText(sectionLines.join('\n'));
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
  if (effectiveActions.some((a) => a.kind === 'reply')) {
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
    readonly verificationBasis?: string;
    readonly deliveryActionIdsByRepoRoot?: ReadonlyMap<string, string>;
  },
): SessionQuickAction[] {
  const sanitizedExisting = sanitizeContextualReplyActions(
    existing,
    MAX_CONTEXTUAL_REPLY_ACTIONS,
  );
  if (!gitDelivery?.hasPendingDelivery) {
    return sanitizedExisting;
  }
  const hasServerBoundActions = Boolean(
    options?.deliveryActionIdsByRepoRoot && options.deliveryActionIdsByRepoRoot.size > 0,
  );
  const deliveryActions = buildGitDeliveryQuickActions(gitDelivery, options);
  if (deliveryActions.length === 0) {
    return sanitizedExisting;
  }
  if (hasServerBoundActions) {
    // Authoritative server-bound push actions ALWAYS take precedence over model/text push replies
    // so model output can never shadow or forge a deliveryActionId.
    const nonPushExisting = sanitizedExisting.filter(
      (a) => !GIT_DELIVERY_ACTION_RE.test(`${a.label} ${a.prompt ?? ''} ${a.description ?? ''}`),
    );
    return sanitizeContextualReplyActions(
      [...deliveryActions, ...nonPushExisting],
      MAX_CONTEXTUAL_REPLY_ACTIONS,
    );
  }
  const hasDeliveryAction = sanitizedExisting.some((a) =>
    GIT_DELIVERY_ACTION_RE.test(`${a.label} ${a.prompt ?? ''} ${a.description ?? ''}`),
  );
  if (hasDeliveryAction) {
    return sanitizedExisting;
  }
  return sanitizeContextualReplyActions(
    [...sanitizedExisting, ...deliveryActions],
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
  readonly contextualReplies?: readonly SessionQuickAction[];
  readonly includeDonePostCompletionActions?: boolean;
}): SessionQuickAction[] {
  const rawContextual = sanitizeContextualReplyActions(
    args.contextualReplies ?? [],
    MAX_CONTEXTUAL_REPLY_ACTIONS,
  );

  if (args.outcome === 'done' || args.workSessionStatus === 'done') {
    const hasRecReply = rawContextual.some((r) => r.recommended);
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
      ...rawContextual,
      {
        id: 'ack',
        label: '标已读',
        kind: 'dismiss',
        description: '从待处置列表移除（会话已完成）',
        ...(!hasRecReply && rawContextual.length === 0 ? { recommended: true } : {}),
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
  const hasRecReply = contextual.some((r) => r.recommended);
  const canDirectApprovePlan = hasUnapprovedDraftPlan && contextual.length === 0;
  const isPlanApprovalPending =
    hasUnapprovedDraftPlan ||
    (args.workSessionStatus === 'waiting' &&
      args.phaseGate === 'plan_approval' &&
      !args.hasApprovedPlan);
  const omitCompleteAction =
    !canTransitionWorkSession(args.workSessionStatus, 'done') || isPlanApprovalPending;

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
    ...contextual,
    ...(!omitCompleteAction
      ? [
          {
            id: 'done',
            label: '验收完成',
            kind: 'complete' as const,
            description: '确认验收并将工作会话标为 done',
            ...(!hasRecReply && contextual.length === 0 && !args.isShapeAwaitingConfirm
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
      ...(!canDirectApprovePlan && !hasRecReply && contextual.length === 0 && isPlanApprovalPending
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
  options?: { readonly includeDonePostCompletionActions?: boolean },
): readonly SessionQuickAction[] {
  const includeDonePost = options?.includeDonePostCompletionActions !== false;
  const recoverFromSummary = (preferFollowUpOnly: boolean): SessionQuickAction[] => {
    if (handoff.followUpHint?.trim()) {
      const fromHint = extractReplyQuickActionsFromText(handoff.followUpHint);
      if (fromHint.length > 0) return fromHint;
    }
    const fromDispositions = extractReplyQuickActionsFromDispositionSection(
      handoff.summaryMarkdown,
    );
    if (fromDispositions.length > 0) return fromDispositions;
    if (preferFollowUpOnly) return [];
    return extractReplyQuickActionsFromText(handoff.summaryMarkdown);
  };

  const hasPendingDraftPlan = isHandoffDraftPlanPending(handoff);
  const hasApprovedPlan = handoff.activePlanStatus === 'approved';
  const isShapeAwaitingConfirm = isHandoffShapeAwaitingConfirm(handoff);
  const buildLiveActions = (replies: readonly SessionQuickAction[]): SessionQuickAction[] =>
    buildQuickActionsForHandoff({
      workSessionStatus: handoff.currentSessionStatus,
      outcome: handoff.outcome,
      ...(handoff.sessionPolicy?.phaseGate ? { phaseGate: handoff.sessionPolicy.phaseGate } : {}),
      hasPendingDraftPlan,
      hasApprovedPlan,
      isShapeAwaitingConfirm,
      contextualReplies: replies,
      includeDonePostCompletionActions: includeDonePost,
    });

  if (handoff.quickActions && handoff.quickActions.length > 0) {
    const existingReplies = handoff.quickActions.filter((a) => a.kind === 'reply');
    const filteredReplies = sanitizeContextualReplyActions(
      existingReplies,
      MAX_CONTEXTUAL_REPLY_ACTIONS,
    );
    const effectiveReplies =
      hasPendingDraftPlan &&
      filteredReplies.length === 1 &&
      isPurePlanApprovalEchoReply(filteredReplies[0]!)
        ? []
        : filteredReplies;
    const repliesChanged =
      effectiveReplies.length !== existingReplies.length ||
      effectiveReplies.some(
        (a, idx) =>
          a.id !== existingReplies[idx]?.id || a.label !== existingReplies[idx]?.label,
      );
    const isDone = handoff.outcome === 'done' || handoff.currentSessionStatus === 'done';
    if (effectiveReplies.length === 0) {
      if (isDone) {
        const recoveredReplies = recoverFromSummary(true);
        if (recoveredReplies.length > 0) {
          return buildLiveActions(recoveredReplies);
        }
      } else if (!hasPendingDraftPlan && handoff.currentSessionStatus !== 'cancelled') {
        const recoveredReplies = recoverFromSummary(true);
        if (recoveredReplies.length > 0) {
          return buildLiveActions(recoveredReplies);
        }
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
      isHandoffPlanApprovalPending(handoff);
    if (disallowComplete && handoff.quickActions.some((a) => a.kind === 'complete')) {
      return buildLiveActions(effectiveReplies);
    }
    if (repliesChanged) {
      return buildLiveActions(effectiveReplies);
    }
    return handoff.quickActions;
  }

  return buildLiveActions(recoverFromSummary(false));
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
  if (tok === 'complete' || tok === 'd') return actions.find((a) => a.kind === 'complete');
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

  if (replies.length === 1) {
    const only = replies[0]!;
    const basePrompt = (only.prompt ?? only.label).trim();
    if (!basePrompt) return undefined;
    return {
      prompt: note ? `${basePrompt}\n补充要求：${note}` : basePrompt,
      actionId: only.id,
      actionLabel: only.label,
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

function extractSummarySection(text?: string): string | undefined {
  if (!text) return undefined;
  const m =
    /(?:^|\n)##?\s*(?:总结|摘要|结论|Summary|Result|Conclusion)\s*\n+([\s\S]{8,2200}?)(?:\n##?\s|$)/iu.exec(
      text,
    );
  return m?.[1]?.trim() || undefined;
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
      if (headline && conclusion) {
        return {
          headline: clipText(headline, 110),
          conclusion: clipText(conclusion, 800),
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
  private readonly deliveryActions: DeliveryActionRegistry | undefined;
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
    this.deliveryActions = options.deliveryActions;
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

  /**
   * Registers frozen server-side delivery action snapshots ONLY for cleanly verified, pushable repos.
   * Never trusts model text or dirty-tree verification as clean commit verification.
   */
  private registerFrozenDeliveryActions(
    session: WorkSession,
    gitDelivery: GitDeliverySnapshot | undefined,
  ): {
    readonly actionIdsByRepoRoot: Map<string, string>;
    readonly registeredActionIds: string[];
    readonly verificationBasis?: string;
  } {
    const actionIdsByRepoRoot = new Map<string, string>();
    const registeredActionIds: string[] = [];
    if (!this.deliveryActions || !gitDelivery?.hasPendingDelivery) {
      return { actionIdsByRepoRoot, registeredActionIds };
    }

    const steps = session.workflowSteps ?? [];
    const verifySteps = steps.filter(
      (s) => s.id === 'verify' || s.id === 'test' || s.id === 'review',
    );
    const requiredVerifySteps = verifySteps.filter((s) => s.required);
    const completedVerifySteps = verifySteps.filter((s) => s.status === 'done');
    const latestVerifyStep = completedVerifySteps[completedVerifySteps.length - 1];

    // If the session declares required verification step(s) and none are done (or proof is incomplete),
    // do NOT mint executable push actions.
    if (requiredVerifySteps.length > 0 && !latestVerifyStep) {
      return { actionIdsByRepoRoot, registeredActionIds };
    }
    if (latestVerifyStep?.verifiedGitHeadSha?.startsWith('proof_incomplete:')) {
      return { actionIdsByRepoRoot, registeredActionIds };
    }
    if (latestVerifyStep?.verifiedGitHeadSha?.includes(':snap:')) {
      // Dirty working tree verification does NOT verify a clean commit!
      return { actionIdsByRepoRoot, registeredActionIds };
    }

    const basis =
      latestVerifyStep?.evidence?.trim() ||
      latestVerifyStep?.summary?.trim() ||
      session.verificationSummary?.trim();

    const effectiveCwd =
      session.worktree?.status === 'active' ? session.worktree.worktreePath : session.cwd;

    for (const repo of gitDelivery.repos) {
      if (
        !repo.pendingItems.includes('unpushed_commits') ||
        !repo.worktreeMatchesCandidate ||
        repo.hasConflicts ||
        repo.remoteReadable === false ||
        repo.hasMultiplePushUrls ||
        repo.missingBaseline ||
        !repo.deliveryScope
      ) {
        continue;
      }

      const normalizedCwd = effectiveCwd ? effectiveCwd.replace(/\/+$/u, '') : '';
      const normalizedRepoRoot = repo.repoRoot.replace(/\/+$/u, '');
      const isPrimaryWorkspaceRepo =
        Boolean(normalizedCwd) &&
        (normalizedCwd === normalizedRepoRoot ||
          normalizedCwd.startsWith(`${normalizedRepoRoot}/`));

      // When a clean commit SHA was recorded at verification time for the session's primary repo,
      // require exact SHA equality before freezing an executable push action.
      if (
        latestVerifyStep?.verifiedGitHeadSha &&
        isPrimaryWorkspaceRepo &&
        latestVerifyStep.verifiedGitHeadSha !== repo.deliveryScope.candidateSha
      ) {
        continue;
      }

      const frozen = this.deliveryActions.registerAction({
        workSessionId: session.id,
        repoRoot: repo.repoRoot,
        scope: {
          ...repo.deliveryScope,
          ...(basis ? { verificationBasis: basis } : {}),
          ...(latestVerifyStep?.verifiedScopeFingerprint
            ? { verifiedScopeFingerprint: latestVerifyStep.verifiedScopeFingerprint }
            : {}),
        },
        verificationRecord: {
          // Only bind the session's primary-repo verifiedGitHeadSha when this action targets the
          // primary repo; secondary/nested repos still enforce their own frozen candidateSha,
          // candidateTreeSha, clean-worktree, remote-tip, and verifiedScopeFingerprint checks.
          ...(isPrimaryWorkspaceRepo && latestVerifyStep?.verifiedGitHeadSha
            ? { verifiedGitHeadSha: latestVerifyStep.verifiedGitHeadSha }
            : {}),
          ...(latestVerifyStep?.verifiedScopeFingerprint
            ? { verifiedScopeFingerprint: latestVerifyStep.verifiedScopeFingerprint }
            : {}),
          ...(latestVerifyStep?.verifiedAt ? { verifiedAt: latestVerifyStep.verifiedAt } : {}),
          ...(session.verificationSummary
            ? { verificationSummary: session.verificationSummary }
            : {}),
        },
      });
      actionIdsByRepoRoot.set(repo.repoRoot, frozen.actionId);
      registeredActionIds.push(frozen.actionId);
    }

    if (registeredActionIds.length > 0) {
      this.deliveryActions.invalidateForSession(session.id, new Set(registeredActionIds));
    }

    return {
      actionIdsByRepoRoot,
      registeredActionIds,
      ...(basis ? { verificationBasis: basis } : {}),
    };
  }

  private buildHeuristicSummary(
    session: WorkSession,
    outcome: SessionHandoffOutcome,
    input: RecordBackgroundFinishInput,
    tasks: readonly SessionTask[],
    checkpoint: SessionCheckpoint | undefined,
    deliveryBinding?: {
      readonly actionIdsByRepoRoot: ReadonlyMap<string, string>;
      readonly verificationBasis?: string;
    },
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
    const extractedReplies = (() => {
      const fromReplyText = extractReplyQuickActionsFromText(input.replyText);
      if (fromReplyText.length > 0) return fromReplyText;
      const fromReplyDispositions = extractReplyQuickActionsFromDispositionSection(input.replyText);
      if (fromReplyDispositions.length > 0) return fromReplyDispositions;
      const fromDirectText = extractReplyQuickActionsFromText(input.directSummary);
      if (fromDirectText.length > 0) return fromDirectText;
      return extractReplyQuickActionsFromDispositionSection(input.directSummary);
    })();
    const isAwaitingDraftPlanApproval =
      session.status === 'waiting' &&
      confirmCtx.hasPendingDraftPlan &&
      !confirmCtx.hasApprovedPlan;
    const contextualReplies = isAwaitingDraftPlanApproval
      ? sanitizeContextualReplyActions(extractedReplies, MAX_CONTEXTUAL_REPLY_ACTIONS)
      : mergeGitDeliveryQuickActions(extractedReplies, input.gitDelivery, {
          ...(deliveryBinding?.verificationBasis
            ? { verificationBasis: deliveryBinding.verificationBasis }
            : {}),
          ...(deliveryBinding?.actionIdsByRepoRoot
            ? { deliveryActionIdsByRepoRoot: deliveryBinding.actionIdsByRepoRoot }
            : {}),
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
      hasContextualReplies: quickActions.some((a) => a.kind === 'reply'),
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
      if (input.gitDelivery?.hasPendingDelivery && input.gitDelivery.summaryLine) {
        outputs.push(`Git 交付状态（实测）：${input.gitDelivery.summaryLine}`);
      }
      if (artifactList.length > 0) {
        outputs.push(`涉及文件：${artifactList.slice(0, 10).join(', ')}`);
      }
      const rawReplySource =
        extractSummarySection(input.replyText) ||
        input.directSummary?.trim() ||
        input.replyText?.trim();
      const conclusionSource =
        rawReplySource ||
        session.verificationSummary?.trim() ||
        `已完成 ${taskSummary.done}/${taskSummary.total} 个子任务${taskSummary.skipped > 0 ? `（跳过 ${taskSummary.skipped} 个）` : ''}（当前状态：${session.status}）。`;
      const allowHeuristicUsage = outcome === 'done' || outcome === 'awaiting_action';
      const extractedUsage = allowHeuristicUsage
        ? extractUsageSectionFromText(input.replyText ?? input.directSummary ?? conclusionSource)
            .items
        : [];
      const conclusionWithoutUsage =
        allowHeuristicUsage && extractedUsage.length > 0
          ? extractUsageSectionFromText(conclusionSource).textWithoutUsage.trim()
          : '';
      const conclusionForBody = conclusionWithoutUsage || conclusionSource;
      const cleanConclusion = prepareStructuredMarkdownBody(
        conclusionForBody,
        rawReplySource ? HEURISTIC_MARKDOWN_MAX_CHARS : 1200,
      );
      const nextStep = input.gitDelivery?.hasPendingDelivery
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
        headline: clipText(stripMarkdownNoise(conclusionForBody) || stripMarkdownNoise(conclusionSource), 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: cleanConclusion,
          ...(heuristicDeliverables.length > 0 ? { deliverables: heuristicDeliverables } : {}),
          ...(extractedUsage.length > 0 ? { usage: extractedUsage } : {}),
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

    const rawSourceFull =
      input.interruptedReason?.trim() ||
      extractSummarySection(input.replyText) ||
      input.directSummary?.trim() ||
      input.replyText?.trim() ||
      session.verificationSummary?.trim() ||
      usableCheckpointSummary ||
      `${session.code} 本轮执行已结束（当前状态：${session.status}）。`;

    const allowHeuristicUsage = outcome === 'done' || outcome === 'awaiting_action';
    const extractedUsageInfo = allowHeuristicUsage
      ? extractUsageSectionFromText(input.replyText ?? input.directSummary ?? rawSourceFull)
      : { items: [] as readonly string[], textWithoutUsage: rawSourceFull };
    const rawSource =
      allowHeuristicUsage &&
      extractedUsageInfo.items.length > 0 &&
      extractUsageSectionFromText(rawSourceFull).textWithoutUsage.trim()
        ? extractUsageSectionFromText(rawSourceFull).textWithoutUsage
        : rawSourceFull;

    const structuredConclusion = prepareStructuredMarkdownBody(rawSource, HEURISTIC_MARKDOWN_MAX_CHARS);
    const headlineBase = stripMarkdownNoise(rawSource) || `${session.code} 本轮执行已完成。`;
    if (input.gitDelivery?.hasPendingDelivery && input.gitDelivery.summaryLine) {
      outputs.push(`Git 交付状态（实测）：${input.gitDelivery.summaryLine}`);
    }
    const unmentionedArtifacts = artifactList.filter(
      (a) => !isArtifactAlreadyMentioned(rawSource, a),
    );
    if (unmentionedArtifacts.length > 0 && outputs.length > 0) {
      outputs.push(`涉及文件/产物：${unmentionedArtifacts.slice(0, 10).join(', ')}`);
    }
    const deliveryNextStep = input.gitDelivery?.hasPendingDelivery
      ? '目标仓库仍有未提交/未合入/未推送改动，请先确认提交、合入或推送方式。'
      : undefined;

    return {
      headline: clipText(headlineBase, 110),
      summaryMarkdown: formatStructuredMarkdown({
        conclusion: structuredConclusion,
        ...(heuristicDeliverables.length > 0 ? { deliverables: heuristicDeliverables } : {}),
        ...(extractedUsageInfo.items.length > 0 ? { usage: extractedUsageInfo.items } : {}),
        ...(outputs.length > 0 ? { outputs } : {}),
        ...(deliveryNextStep ? { nextStep: deliveryNextStep } : {}),
      }),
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
    deliveryBinding?: {
      readonly actionIdsByRepoRoot: ReadonlyMap<string, string>;
      readonly verificationBasis?: string;
    },
  ): Promise<StructuredSummaryResult | null> {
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
      return null;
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
      return cachedDistill.result;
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
      '你是 orc 工作会话结果的人话简报提炼器。将后台工作会话的原始输出整理成面向主会话用户、一眼能看出结论、交付入口与处置方案的简体中文汇报。',
      '严格要求：',
      '1. 只输出一个 JSON 对象，格式为：{"headline":"一句不超过50字的人话结论","conclusion":"1-2句总览结论：做什么、关键量化结果与整体判定，不展开逐项命令","deliverables":[{"label":"仓库/文档名与编号如 api-service MR !11","url":"原文中的完整 http(s):// 链接（严禁截断或省略域名）","kind":"mr|pr|issue|preview|doc|link","detail":"状态或简注（可省）"}],"dispositions":[{"target":"对象/仓库/选项名（可省）","tag":"2-6字标签如 建议保留/建议丢弃/待二选一/推荐/可选","action":"明确处置动作，命令与路径用反引号包裹；多选时用 ① ② 标清","reason":"一句极简依据（可省）"}],"usage":["当最终完成(done)且有新用法，或原回复/产物中已显式给出 Usage/使用方式/接入步骤（含 awaiting_action/waiting 交付 MR 态）时填写，每条给出具体命令/键名/用法（1-8条）；纯排查/调研或无新用法时必须为空数组 []"],"outputs":["未被 conclusion/deliverables/dispositions/usage 覆盖的实质补充事实、改动明细或验证结果，无展示必要则空数组 []"],"nextStep":"只写仍需用户拍板/确认的点（1-2句），无展示必要则空字符串","quickActions":[{"label":"不超过18字的快捷回复按钮名","prompt":"用户点选后发给该后台会话的明确指令","recommended":true}]}。',
      '2. 极简隐藏原则（无展示必要一律置空，禁止凑数）：',
      '   - deliverables：凡原文存在可操作的外部交付链接（MR/PR/Issue/工单/部署预览/文档 URL 等），必须逐条提取并完整保留原始 http(s):// URL，严禁省略或只留 !11/#42 短号；无此类链接时输出 []。',
      '   - dispositions：仅在存在针对具体对象（如多仓库、多文件、多清理档位）的处理建议或需用户选择的方案时填写；若会话已最终完成（done）且无待选处置，或新增功能/配置的使用/接入步骤，严禁放入 dispositions（使用/接入步骤放 usage，确无处置时输出 []）。',
      '   - usage：当状态为最终完成（done）且新增/修改了功能、命令、快捷键、配置、CLI 参数或接入方式，或原回复中已显式给出 Usage/使用方式/接入说明（包括 awaiting_action/waiting 交付 MR 后等待合入/确认的场景）时，如实提炼保留；纯排查/调研/无新用法时严禁强行编造，必须输出 []。',
      '   - outputs：仅保留有价值的补充细节；若 conclusion/deliverables 已覆盖或仅为无意义占位，输出 []。',
      '   - nextStep：仅写明确待用户确认/拍板的事项；若会话已 done 且无待确认项，必须输出 ""（严禁把“重启生效/如何使用”或“可标已读/归档”写进 nextStep）。',
      '3. quickActions 最多 5 项：只输出点选后能直接驱动后台会话执行实质动作的业务回复项；严格禁止输出无用占位项或与系统按钮（批准方案并执行/验收完成/标已读/归档/取消）重复的项。当 dispositions 包含待用户选择的方案（无论是多条可选项，还是单条内含 ① ② ③ 多选方案，标签如 推荐/可选/备选/待二选一/待选择/待拍板/待确认/待决定）或原文列出 [1]/[2]/①/② 供用户抉择时，无论会话处于 waiting 还是 done，quickActions 都必须逐项同步输出对应的可执行选项并保留 recommended 标记，严禁留空 quickActions: []；同时严禁把普通实施方案/步骤列表（1. 2. 3.）误当成 quickActions。若存在未提交/未合入/未推送改动，优先保留完整收尾项为 recommended: true；若明确推荐多项一并执行，可同时将多个对应选项标为 recommended: true。',
      ...(confirmCtx.hasPendingDraftPlan
        ? [
            '   - 当前会话已有待审方案草案：若方案已定稿且无互斥分支需用户拍板，请输出 quickActions: []（系统会自动提供「批准方案并执行」按钮）；若用户仍需在多个具体选项/方案间抉择（如方案一/方案二），则仅输出这些具体选项，切勿再额外添加通用的「批准方案并执行」按钮。',
          ]
        : []),
      '4. 禁止贴大段代码或工具调用流水账；禁止编造原文没有的事实；如果会话处于 waiting/paused/blocked（非 done），必须如实体现“待确认/待继续”而非宣称已彻底完结。若输入包含“工作区 Git 交付现状（系统实测）”且存在未提交/未合入/未推送改动，必须在 conclusion 或 nextStep 中写清仓库/分支与状态，并给出可执行 quickActions。',
      '5. 并发会话隔离约束：如检测到与本会话改动无关的未推送提交，提醒可能是其他并发会话合入的无关提交，建议核对后再决定是否推送，切勿擅自推走无关改动。',
      '6. 多轮会话最新优先：当会话包含历史子任务时，headline、conclusion、deliverables、dispositions、nextStep 与 quickActions 必须严格基于「本轮最新回复原文」生成，禁止照搬过往轮次的处置内容。',
      '7. 金字塔结构与长度硬约束：严格采用结论前置的金字塔汇报结构（先给核心结论与关键量化结果，再给交付链接与待拍板/下一步，最后才放补充产出）；conclusion、dispositions、usage、outputs 与 nextStep 合并后的总长度严格控制在 450 字以内，但 deliverables 中的完整 URL 不计入 450 字正文预算，严禁为了控字数而丢弃或截断任何交付 URL。',
    ].join('\n');

    let parsed: ReturnType<typeof parseLlmDistillationResponse> = null;

    if (this.decisions) {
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
    } else {
      const domain = this.store.getDomainById(session.domainId) ?? this.domains.resolve();
      const activeProvider = this.agents.getActiveProvider();

      let resolved: ReturnType<AgentService['resolveBinding']>;
      try {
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
          const transcript = this.store.getSession(session.transcriptSessionId);
          resolved = this.agents.resolveBinding({
            domain,
            ...(transcript?.binding ? { sessionBinding: transcript.binding } : {}),
            permissionModeOverride: 'readonly',
          });
        }
      } catch {
        return null;
      }

      if (enrichmentSignal?.aborted) {
        return null;
      }

      const ephemeralSessionId = `handoff_sum_${session.id}_${Date.now()}`;
      const controller = new AbortController();
      const onExternalAbort = (): void => controller.abort(enrichmentSignal?.reason);
      enrichmentSignal?.addEventListener('abort', onExternalAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), Math.max(200, this.distillTimeoutMs));
      timer.unref?.();

      try {
        const response = await this.bridge.execute({
          sessionId: ephemeralSessionId,
          cwd: session.cwd,
          input: sourceBlocks.join('\n\n'),
          systemPrompt,
          history: [],
          binding: {
            ...resolved.binding,
            permissionMode: 'readonly',
          },
          settings: resolved.settings,
          ...(resolved.provider ? { provider: resolved.provider } : {}),
          reasoningEffort: 'low',
          signal: controller.signal,
        });
        parsed = parseLlmDistillationResponse(response.result.text);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        enrichmentSignal?.removeEventListener('abort', onExternalAbort);
        if (resolved.binding.harnessKind === 'acp') {
          await this.bridge.closeSession(ephemeralSessionId).catch(() => {});
        }
      }
    }

    if (!parsed) return null;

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

    const llmReplies = parsed.quickActions
      ? normalizeContextualReplyActions(parsed.quickActions)
      : [];
    const rawContextualReplies =
      llmReplies.length > 0
        ? llmReplies
        : (() => {
            const fromNextStep = extractReplyQuickActionsFromText(parsed.nextStep);
            if (fromNextStep.length > 0) return fromNextStep;
            const fromDispositions = extractReplyQuickActionsFromDispositions(cleanDispositions);
            if (fromDispositions.length > 0) return fromDispositions;
            return extractReplyQuickActionsFromText(rawReply);
          })();
    const isAwaitingDraftPlanApproval =
      session.status === 'waiting' &&
      confirmCtx.hasPendingDraftPlan &&
      !confirmCtx.hasApprovedPlan;
    const contextualReplies = isAwaitingDraftPlanApproval
      ? sanitizeContextualReplyActions(rawContextualReplies, MAX_CONTEXTUAL_REPLY_ACTIONS)
      : mergeGitDeliveryQuickActions(rawContextualReplies, input.gitDelivery, {
          ...(deliveryBinding?.verificationBasis
            ? { verificationBasis: deliveryBinding.verificationBasis }
            : {}),
          ...(deliveryBinding?.actionIdsByRepoRoot
            ? { deliveryActionIdsByRepoRoot: deliveryBinding.actionIdsByRepoRoot }
            : {}),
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

    const distilledResult: StructuredSummaryResult = {
      headline: parsed.headline,
      summaryMarkdown: formatStructuredMarkdown({
        conclusion: parsed.conclusion,
        ...(mergedDeliverables.length > 0 ? { deliverables: mergedDeliverables } : {}),
        ...(cleanDispositions.length > 0 ? { dispositions: cleanDispositions } : {}),
        ...(effectiveUsage.length > 0 ? { usage: effectiveUsage } : {}),
        ...(outputs ? { outputs } : {}),
        ...(nextStep ? { nextStep } : {}),
      }),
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
    return distilledResult;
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
    const frozenDelivery = this.registerFrozenDeliveryActions(session, input.gitDelivery);
    const heuristic = this.buildHeuristicSummary(
      session,
      outcome,
      input,
      tasks,
      checkpoint,
      frozenDelivery,
    );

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
      if (frozenDelivery.registeredActionIds.length > 0) {
        this.deliveryActions?.bindHandoffId(frozenDelivery.registeredActionIds, created.id);
      }
      this.emit({ kind: 'created', handoff: created });
      return created;
    }

    // Legacy blocking mode when rollback switch ORC_EXP_IMMEDIATE_HANDOFF=0 is set.
    if (!this.isImmediateHandoffEnabled()) {
      input.onDistillingStart?.();
      let chosen = heuristic;
      const distilled = await this.tryDistillWithLlm(
        session,
        outcome,
        input,
        tasks,
        checkpoint,
        heuristic,
        priorAssistantContext,
        undefined,
        frozenDelivery,
      );
      if (distilled) chosen = distilled;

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
        artifacts: chosen.artifacts,
        followUpHint: chosen.followUpHint,
        quickActions: chosen.quickActions,
        summarySource: chosen.summarySource,
        deliveryState: input.deliveryState ?? 'pending',
        durationMs: input.durationMs,
      });
      if (frozenDelivery.registeredActionIds.length > 0) {
        this.deliveryActions?.bindHandoffId(frozenDelivery.registeredActionIds, created.id);
      }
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
      frozenDelivery,
    ).catch(() => null);

    let fastDistilled: StructuredSummaryResult | null | undefined;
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
        fastDistilled = raced.res;
      }
    }

    const freshSession = this.store.getWorkSessionById(session.id);
    if (!freshSession || freshSession.archivedAt) {
      enrichmentController.abort(new Error('Session closed or archived'));
      return undefined;
    }

    const initialChosen = fastDistilled ?? heuristic;
    // Preserve authoritative plan-approval quickActions consistently across fast-grace (<50ms) and async (>50ms) paths.
    const initialQuickActions = heuristic.quickActions.some((a) => a.kind === 'approve_plan')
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
      artifacts: initialChosen.artifacts,
      followUpHint: initialChosen.followUpHint,
      quickActions: initialQuickActions,
      summarySource: initialChosen.summarySource,
      deliveryState: input.deliveryState ?? 'pending',
      durationMs: input.durationMs,
    });
    if (frozenDelivery.registeredActionIds.length > 0) {
      this.deliveryActions?.bindHandoffId(frozenDelivery.registeredActionIds, created.id);
    }

    this.emit({ kind: 'created', handoff: created });

    // If distillation already finished within the fast grace window, no background enrichment is needed.
    if (fastDistilled !== undefined) {
      return created;
    }

    const expectedStatus = freshSession.status;
    const enrichmentPromise = distillPromise
      .then((distilled) => {
        if (!distilled) return;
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
        // Only enrich summary text fields; never mutate authoritative status, outcome, or approval actions.
        const updated = this.store.updateSessionHandoffSummaryEnrichment(created.id, {
          headline: distilled.headline,
          summaryMarkdown: distilled.summaryMarkdown,
          followUpHint: distilled.followUpHint,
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
    // Revoke frozen delivery actions on explicit dismiss/cancel/archive (never on 'reply' which immediately consumes it)
    if (
      !disposition?.kind ||
      disposition.kind === 'dismiss' ||
      disposition.kind === 'cancel' ||
      disposition.kind === 'archive'
    ) {
      this.deliveryActions?.invalidateForSession(workSessionId);
    }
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

import {
  buildGitDeliveryQuickActions,
  formatRepoDeliveryLine,
  type GitDeliverySnapshot,
} from '../adapters/git/git-delivery-inspector.js';
import type { AgentExecutionPort } from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { canTransitionTask } from '../domain/task-state-machine.js';
import {
  formatTaskPolicyCompact,
  taskStatusToCheckpointStage,
  type Subtask,
  type Task,
  type TaskCheckpoint,
  type TaskExecutionPolicy,
  type TaskHandoffDeliveryState,
  type TaskHandoffOutcome,
  type TaskHandoffSummarySource,
  type TaskHandoffView,
  type TaskPhaseGate,
  type TaskQuickAction,
  type TaskStatus,
  type TaskTransitionActor,
} from '../domain/types.js';
import type { AgentService } from './agent-service.js';
import type { DeniedPermissionRecord } from './chat-service.js';
import type { CheckpointService } from './checkpoint-service.js';
import type { DomainService } from './domain-service.js';
import type { PlannerService } from './planner-service.js';
import { t } from '../i18n/index.js';

export const ORC_HANDOFF_SUMMARIZER_MARKER = '[orc:handoff-summarizer]';

const AUTO_SUMMARY_SINGLE_DISPLAY_RE =
  /^(?:自动总结后台任务汇报：|Auto-summarize background task report:\s*)[A-Za-z0-9]+-\d+\s+\([\s\S]*\)$/u;
const AUTO_SUMMARY_BATCH_DISPLAY_RE =
  /^(?:自动合并总结\s+\d+\s+条后台任务汇报：|Auto-summarize\s+\d+\s+background task reports:\s*)[A-Za-z0-9]+-\d+(?:,\s*[A-Za-z0-9]+-\d+)+$/u;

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
const HEURISTIC_MARKDOWN_MAX_CHARS = 2400;

export interface TaskHandoffServiceOptions {
  readonly distillTimeoutMs?: number;
}

export type TaskHandoffEvent =
  | { readonly kind: 'created'; readonly handoff: TaskHandoffView }
  | { readonly kind: 'updated'; readonly domainId: string; readonly ids: readonly string[] };

export interface RecordBackgroundFinishInput {
  readonly taskId: string;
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
  readonly durationMs: number;
  readonly deliveryState?: TaskHandoffDeliveryState;
  readonly onDistillingStart?: () => void;
}

interface StructuredSummaryResult {
  readonly headline: string;
  readonly summaryMarkdown: string;
  readonly artifacts: readonly string[];
  readonly followUpHint: string;
  readonly quickActions: readonly TaskQuickAction[];
  readonly summarySource: TaskHandoffSummarySource;
}

const MAX_CONTEXTUAL_REPLY_ACTIONS = 5;
const MAX_RAW_LLM_QUICK_ACTIONS = 8;
const CHOICE_CONTEXT_CUE_RE =
  /(?:是否|请确认|请选择|请决定|选哪个|选项|方案|建议|回复|确认一下|需要确认|待确认|拍板|请告知|请指定|可选|怎么处理|如何处理|怎么处置|如何处置|choose|select|option|prefer|recommend|which\s+one|[?？])/iu;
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

function sanitizeContextualReplyActions(
  replies: readonly TaskQuickAction[],
  maxCount = MAX_CONTEXTUAL_REPLY_ACTIONS,
): TaskQuickAction[] {
  const out: TaskQuickAction[] = [];
  const seenPrompts = new Set<string>();
  for (const item of replies) {
    if (out.length >= maxCount) break;
    if (item.kind !== 'reply') continue;
    const prompt = (item.prompt ?? '').trim();
    const label = trimQuickActionLabel(item.label, 22);
    if (!prompt || !label) continue;
    if (isPlaceholderQuickReplyAction({ label, prompt, ...(item.description ? { description: item.description } : {}) })) {
      continue;
    }
    const key = prompt.toLowerCase();
    if (seenPrompts.has(key)) continue;
    seenPrompts.add(key);
    out.push({
      id: String(out.length + 1),
      label,
      kind: 'reply',
      prompt: clipText(prompt, 360),
      ...(item.description?.trim() ? { description: clipText(item.description.trim(), 88) } : {}),
      ...(item.recommended ? { recommended: true } : {}),
    });
  }
  return out;
}

function stripQuestionOptionLead(text: string): string {
  const trimmed = text.trim();
  const stripped = trimmed.replace(QUESTION_OPTION_PREFIX_RE, '').trim();
  return stripped.length >= 3 ? stripped : trimmed;
}

function trimQuickActionLabel(raw: string, maxLen = 22): string {
  const clean = stripMarkdownNoise(raw)
    .replace(RECOMMENDED_MARKER_RE, '')
    .replace(/^[-:：—–\s]+/u, '')
    .trim();
  if (!clean) return '';
  // Prefer the lead phrase before parenthetical details, Chinese clause punctuation, or long dashes
  const lead = clean.split(/[（(，；;]|——| — /u)[0]?.trim() || clean;
  const target = lead.length >= 4 ? lead : clean;
  if (target.length <= maxLen) return target;
  return `${target.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Deterministically extracts user-selectable reply options (e.g. `- [1] (Recommended) ...`,
 * `- [2] ...`, question-cued `1. ...` / `2. ...`, or inline `1) ...；2) ...`) from raw task
 * output or distilled nextStep text so short turns and fallbacks still yield actionable,
 * task-specific quick dispositions.
 */
export function extractReplyQuickActionsFromText(rawText?: string): TaskQuickAction[] {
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

  const bracketRe =
    /^\s*(?:[-*•]\s+)?(?:\*\*)?\[(\d)\](?:\*\*)?\s*(.+?)\s*$/u;
  const numberedRe =
    /^\s*(?:[-*•]\s+)?(?:选项|方案|Option\s*)?(\d)[.)、:：]\s+(.+?)\s*$/iu;

  const parseCandidates = (useBracket: boolean): CandidateOption[] => {
    const found: CandidateOption[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const m = useBracket ? bracketRe.exec(line) : numberedRe.exec(line);
      if (!m?.[1] || !m[2]) continue;
      const num = Number.parseInt(m[1], 10);
      if (num < 1 || num > 9) continue;
      const body = m[2].trim();
      if (body.length < 2) continue;
      if (!useBracket && COMPLETED_STEP_PREFIX_RE.test(body)) continue;
      const recommended =
        RECOMMENDED_MARKER_RE.test(body) || /(?:recommended|推荐)/iu.test(body.slice(0, 24));
      found.push({
        num,
        text: body,
        bracketed: useBracket,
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

  const extractInlineNumberedChoices = (): CandidateOption[] => {
    const inlineMarkerRe =
      /(?<![\dA-Za-z_])(?:\[(\d)\]|[(（](\d)[)）]|(\d)[)）]|(\d)[.、](?=\s))/gu;
    const trailingSentenceEndRe = /[。！？!?]|\.\s+(?=[A-Z\u4e00-\u9fff])/u;
    const validAfterMarkerRe = /^(?:\s+|[\u4e00-\u9fffA-Za-z「『“"‘'【])/u;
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

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      const markers: Array<{
        readonly num: number;
        readonly index: number;
        readonly endIndex: number;
        readonly bracketed: boolean;
      }> = [];
      let m: RegExpExecArray | null;
      inlineMarkerRe.lastIndex = 0;
      while ((m = inlineMarkerRe.exec(line)) !== null) {
        const rawNum = m[1] ?? m[2] ?? m[3] ?? m[4];
        if (!rawNum) continue;
        const num = Number.parseInt(rawNum, 10);
        if (num < 1 || num > 9) continue;
        const endIndex = m.index + m[0].length;
        // Reject closing parens of parenthetical annotations like `(ahead 1)、foo(ahead 2)`
        if (m[3] && hasUnclosedParenBefore(line, m.index)) continue;
        // Reject markers immediately followed by list/clause separators like `(ahead 1)、`
        if (!validAfterMarkerRe.test(line.slice(endIndex))) continue;
        markers.push({
          num,
          index: m.index,
          endIndex,
          bracketed: Boolean(m[1]),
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
        const cleaned = segment
          .trim()
          .replace(/[；;，,、。.\s]+$/u, '')
          .replace(/(?:[；;，,、\s]+)(?:或|或者|or|and)$/iu, '')
          .trim();
        if (cleaned.length < 2 || (!cur.bracketed && COMPLETED_STEP_PREFIX_RE.test(cleaned))) {
          valid = false;
          break;
        }
        const recommended =
          RECOMMENDED_MARKER_RE.test(cleaned) || /(?:recommended|推荐)/iu.test(cleaned.slice(0, 24));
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

  let chosen = selectBestSequence(parseCandidates(true));
  if (chosen.length === 0) {
    const numberedSeq = selectBestSequence(parseCandidates(false));
    if (numberedSeq.length >= 2) {
      const firstLineIdx = numberedSeq[0]!.lineIdx;
      const precedingText = lines.slice(Math.max(0, firstLineIdx - 6), firstLineIdx).join('\n');
      const hasCue =
        numberedSeq.some((o) => o.recommended) ||
        CHOICE_CONTEXT_CUE_RE.test(precedingText) ||
        CHOICE_CONTEXT_CUE_RE.test(lines.slice(numberedSeq[numberedSeq.length - 1]!.lineIdx + 1).join('\n'));
      if (hasCue) {
        chosen = numberedSeq;
      }
    }
  }
  if (chosen.length === 0) {
    chosen = extractInlineNumberedChoices();
  }

  const rawExtracted: TaskQuickAction[] = [];
  for (const opt of chosen) {
    const cleanRaw = stripMarkdownNoise(opt.text).replace(RECOMMENDED_MARKER_RE, '').trim();
    const cleanFull = stripQuestionOptionLead(cleanRaw);
    const label = trimQuickActionLabel(cleanFull, 22);
    if (!label) continue;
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
): TaskQuickAction[] {
  const candidates: TaskQuickAction[] = [];
  for (const item of rawActions) {
    const prompt = item.prompt.trim();
    const label = trimQuickActionLabel(item.label, 22);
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
const GIT_DELIVERY_ACTION_RE =
  /(?:commit|push|merge|rebase|diff|提交|推送|合入|合并|发版|发布|部署|清理\s*worktree)/iu;

function mentionsPendingGitDelivery(text?: string): boolean {
  return Boolean(text && GIT_DELIVERY_MENTION_RE.test(text));
}

function mergeGitDeliveryQuickActions(
  existing: readonly TaskQuickAction[],
  gitDelivery?: GitDeliverySnapshot,
): TaskQuickAction[] {
  const sanitizedExisting = sanitizeContextualReplyActions(
    existing,
    MAX_CONTEXTUAL_REPLY_ACTIONS,
  );
  if (!gitDelivery?.hasPendingDelivery) {
    return sanitizedExisting;
  }
  const hasDeliveryAction = sanitizedExisting.some((a) =>
    GIT_DELIVERY_ACTION_RE.test(`${a.label} ${a.prompt ?? ''} ${a.description ?? ''}`),
  );
  if (hasDeliveryAction) {
    return sanitizedExisting;
  }
  const deliveryActions = buildGitDeliveryQuickActions(gitDelivery);
  if (deliveryActions.length === 0) {
    return sanitizedExisting;
  }
  return sanitizeContextualReplyActions(
    [...sanitizedExisting, ...deliveryActions],
    MAX_CONTEXTUAL_REPLY_ACTIONS,
  );
}

/**
 * Builds the unified, state-adaptive quick disposition list shared by Main Session `$do`,
 * auto-summary digest packets, and `Ctrl+N` Task Inbox.
 */
export function buildQuickActionsForHandoff(args: {
  readonly taskStatus: TaskStatus;
  readonly outcome: TaskHandoffOutcome;
  readonly phaseGate?: TaskPhaseGate;
  readonly contextualReplies?: readonly TaskQuickAction[];
}): TaskQuickAction[] {
  const contextual = sanitizeContextualReplyActions(
    args.contextualReplies ?? [],
    MAX_CONTEXTUAL_REPLY_ACTIONS,
  );

  if (args.outcome === 'completed' || args.taskStatus === 'completed') {
    const hasRecReply = contextual.some((r) => r.recommended);
    return [
      ...contextual,
      {
        id: 'ack',
        label: '标已读',
        kind: 'dismiss',
        description: '从待处置列表移除（任务已完成）',
        ...(!hasRecReply && contextual.length === 0 ? { recommended: true } : {}),
      },
      {
        id: 'archive',
        label: '归档',
        kind: 'archive',
        description: '归档任务并移出待处置列表',
      },
      {
        id: 'open',
        label: '进任务',
        kind: 'inspect',
        description: '切入任务完整会话查看详情',
      },
    ];
  }

  if (args.taskStatus === 'cancelled') {
    return [
      {
        id: 'archive',
        label: '归档',
        kind: 'archive',
        description: '归档已取消任务并移出待处置列表',
        recommended: true,
      },
      {
        id: 'ack',
        label: '标已读',
        kind: 'dismiss',
        description: '从待处置列表移除（任务已取消）',
      },
      {
        id: 'open',
        label: '进任务',
        kind: 'inspect',
        description: '切入任务完整会话查看详情',
      },
    ];
  }

  const isFailed = args.outcome === 'failed' || args.taskStatus === 'failed';
  const isFailedOrPaused =
    isFailed ||
    args.taskStatus === 'paused' ||
    args.outcome === 'blocked' ||
    args.taskStatus === 'blocked';

  if (isFailedOrPaused) {
    const cappedReplies = contextual.slice(0, 2);
    const hasRecReply = cappedReplies.some((r) => r.recommended);
    return [
      ...cappedReplies,
      {
        id: 'retry',
        label: '重试续跑',
        kind: 'resume',
        description: '按断点或原目标重新续跑该任务',
        ...(!hasRecReply ? { recommended: true } : {}),
      },
      {
        id: 'open',
        label: '进任务',
        kind: 'inspect',
        description: '切入任务完整会话查看报错与上下文',
      },
      ...(isFailed
        ? [
            {
              id: 'archive',
              label: '归档',
              kind: 'archive' as const,
              description: '归档失败任务并移出待处置列表',
            },
          ]
        : []),
      {
        id: 'ack',
        label: '标已读',
        kind: 'dismiss',
        description: '移出待处置列表，保留任务原状态',
      },
      {
        id: 'cancel',
        label: '取消',
        kind: 'cancel',
        description: '取消该任务',
      },
    ];
  }

  const hasRecReply = contextual.some((r) => r.recommended);
  const isPlanReviewStage = args.taskStatus === 'plan_ready';
  const isExploringPlanApproval =
    args.taskStatus === 'exploring' && args.phaseGate === 'plan_approval';
  const isPreExecutionStage =
    args.taskStatus === 'draft' ||
    args.taskStatus === 'exploring' ||
    args.taskStatus === 'planning' ||
    args.taskStatus === 'plan_ready' ||
    args.taskStatus === 'approved';
  const omitCompleteAction =
    !canTransitionTask(args.taskStatus, 'completed') || isExploringPlanApproval;

  return [
    ...contextual,
    ...(!omitCompleteAction
      ? [
          {
            id: 'done',
            label: '验收完成',
            kind: 'complete' as const,
            description: '确认验收并将任务标为 completed',
            ...(!hasRecReply && contextual.length === 0 && !isPreExecutionStage
              ? { recommended: true }
              : {}),
          },
        ]
      : []),
    {
      id: 'open',
      label: '进任务',
      kind: 'inspect',
      description: isPlanReviewStage
        ? '切入任务审批 4 段方案（Ctrl+P / $approve）'
        : '切入任务完整会话查看全貌',
      ...(!hasRecReply && contextual.length === 0 && isPreExecutionStage
        ? { recommended: true }
        : {}),
    },
    {
      id: 'ack',
      label: '标已读',
      kind: 'dismiss',
      description: '仅清出待处置，不完结任务',
    },
    {
      id: 'cancel',
      label: '取消',
      kind: 'cancel',
      description: '取消该任务',
    },
  ];
}

function isEndedHandoffState(handoff: TaskHandoffView): boolean {
  return (
    handoff.outcome === 'completed' ||
    handoff.currentTaskStatus === 'completed' ||
    handoff.outcome === 'failed' ||
    handoff.currentTaskStatus === 'failed' ||
    handoff.currentTaskStatus === 'cancelled'
  );
}

/**
 * Returns the persisted `quickActions` for a handoff, or synthesizes an equivalent list
 * on the fly for pre-v7 SQLite rows, minimal test fixtures, legacy completed handoffs
 * whose persisted actions omitted contextual replies, and ended handoffs lacking `archive`.
 */
export function resolveEffectiveQuickActions(handoff: TaskHandoffView): readonly TaskQuickAction[] {
  if (handoff.taskId.startsWith('session:')) {
    return handoff.quickActions && handoff.quickActions.length > 0
      ? handoff.quickActions
      : [
          { id: 'open', kind: 'inspect', label: '切回会话', recommended: true },
          { id: 'ack', kind: 'dismiss', label: '标已读' },
        ];
  }

  const recoverFromSummary = (preferFollowUpOnly: boolean): TaskQuickAction[] => {
    if (handoff.followUpHint?.trim()) {
      const fromHint = extractReplyQuickActionsFromText(handoff.followUpHint);
      if (fromHint.length > 0 || preferFollowUpOnly) return fromHint;
    }
    return extractReplyQuickActionsFromText(handoff.summaryMarkdown);
  };

  if (handoff.quickActions && handoff.quickActions.length > 0) {
    const existingReplies = handoff.quickActions.filter((a) => a.kind === 'reply');
    const filteredReplies = sanitizeContextualReplyActions(
      existingReplies,
      MAX_CONTEXTUAL_REPLY_ACTIONS,
    );
    const repliesChanged =
      filteredReplies.length !== existingReplies.length ||
      filteredReplies.some(
        (a, idx) =>
          a.id !== existingReplies[idx]?.id || a.label !== existingReplies[idx]?.label,
      );
    const isCompleted =
      handoff.outcome === 'completed' || handoff.currentTaskStatus === 'completed';
    if (filteredReplies.length === 0 && isCompleted) {
      const recoveredReplies = recoverFromSummary(true);
      if (recoveredReplies.length > 0) {
        return buildQuickActionsForHandoff({
          taskStatus: handoff.currentTaskStatus,
          outcome: handoff.outcome,
          ...(handoff.taskPolicy?.phaseGate ? { phaseGate: handoff.taskPolicy.phaseGate } : {}),
          contextualReplies: recoveredReplies,
        });
      }
    }
    const hasArchiveAction = handoff.quickActions.some((a) => a.kind === 'archive');
    if (isEndedHandoffState(handoff) && !hasArchiveAction) {
      return buildQuickActionsForHandoff({
        taskStatus: handoff.currentTaskStatus,
        outcome: handoff.outcome,
        ...(handoff.taskPolicy?.phaseGate ? { phaseGate: handoff.taskPolicy.phaseGate } : {}),
        contextualReplies: filteredReplies,
      });
    }
    const disallowComplete =
      !canTransitionTask(handoff.currentTaskStatus, 'completed') ||
      (handoff.currentTaskStatus === 'exploring' &&
        handoff.taskPolicy?.phaseGate === 'plan_approval');
    if (disallowComplete && handoff.quickActions.some((a) => a.kind === 'complete')) {
      return buildQuickActionsForHandoff({
        taskStatus: handoff.currentTaskStatus,
        outcome: handoff.outcome,
        ...(handoff.taskPolicy?.phaseGate ? { phaseGate: handoff.taskPolicy.phaseGate } : {}),
        contextualReplies: filteredReplies,
      });
    }
    if (repliesChanged) {
      return buildQuickActionsForHandoff({
        taskStatus: handoff.currentTaskStatus,
        outcome: handoff.outcome,
        ...(handoff.taskPolicy?.phaseGate ? { phaseGate: handoff.taskPolicy.phaseGate } : {}),
        contextualReplies: filteredReplies,
      });
    }
    return handoff.quickActions;
  }

  return buildQuickActionsForHandoff({
    taskStatus: handoff.currentTaskStatus,
    outcome: handoff.outcome,
    ...(handoff.taskPolicy?.phaseGate ? { phaseGate: handoff.taskPolicy.phaseGate } : {}),
    contextualReplies: recoverFromSummary(false),
  });
}

export function resolveQuickActionToken(
  actions: readonly TaskQuickAction[],
  rawToken: string,
  options?: { readonly allowAliases?: boolean },
): TaskQuickAction | undefined {
  const tok = rawToken.trim().toLowerCase();
  if (!tok) return undefined;
  const exact = actions.find((a) => a.id.toLowerCase() === tok);
  if (exact) return exact;
  if (options?.allowAliases === false) return undefined;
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
  return undefined;
}

export type QuickActionSelectionParseResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'single'; readonly action: TaskQuickAction; readonly rest: string }
  | {
      readonly kind: 'multi_reply';
      readonly actions: readonly TaskQuickAction[];
      readonly extraNote: string;
    }
  | { readonly kind: 'error'; readonly message: string };

const MULTI_ACTION_DELIM_LEAD_RE =
  /^([^\s,+、，&]+(?:\s*[,+、，&]\s*[^\s,+、，&]+)+)(?:\s+([\s\S]*))?$/u;
const BARE_DIGIT_TOKEN_RE = /^\d+$/u;

/**
 * Parses a quick-disposition selector expression into either:
 * - a single matched action (`1`, `done`, `1 补充说明`, `done 验收结论`),
 * - multiple deduplicated `reply` actions (`1,2`, `1+2`, `1、2`, `1, 2`, `1 2`, `1,2 补充说明`),
 * - an explicit validation error (e.g. mixing system actions `1,done` or unknown reply ID `1,9`),
 * - or `none` when the input is freeform text / non-action command.
 */
export function parseQuickActionSelectionSpec(
  actions: readonly TaskQuickAction[],
  rawInput: string,
  options?: { readonly allowAliases?: boolean },
): QuickActionSelectionParseResult {
  const trimmed = rawInput.trim();
  if (!trimmed) return { kind: 'none' };

  const allowAliases = options?.allowAliases ?? true;
  const replyActions = actions.filter((a) => a.kind === 'reply');
  const replyById = new Map(replyActions.map((a) => [a.id.toLowerCase(), a]));
  const availableReplyIds = replyActions.map((a) => a.id).join('/');

  const isActionLikeSegment = (seg: string): boolean =>
    Boolean(resolveQuickActionToken(actions, seg, { allowAliases: true })) ||
    BARE_DIGIT_TOKEN_RE.test(seg);

  // 1. Delimiter-joined multi-select expressions (`1,2`, `1+2`, `1、2`, `1, 2 补充说明`, `1,done`, `1,9`)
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
        const picked: TaskQuickAction[] = [];
        const seen = new Set<string>();
        const invalidIds: string[] = [];
        const nonReplyTokens: string[] = [];
        let noteParts: string[] = [];

        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i]!;
          const resolved = resolveQuickActionToken(actions, seg, { allowAliases: true });
          if (resolved) {
            if (resolved.kind !== 'reply') {
              nonReplyTokens.push(resolved.id);
            } else if (!seen.has(resolved.id)) {
              seen.add(resolved.id);
              picked.push(resolved);
            }
          } else if (BARE_DIGIT_TOKEN_RE.test(seg)) {
            invalidIds.push(seg);
          } else {
            // Remaining segments after valid action tokens belong to trailing freeform note
            noteParts = segments.slice(i);
            break;
          }
        }

        if (nonReplyTokens.length > 0) {
          const example =
            replyActions.length >= 2 ? `${replyActions[0]!.id},${replyActions[1]!.id}` : '1,2';
          return {
            kind: 'error',
            message: `多选仅支持业务回复选项（如 ${example}），系统动作 [${nonReplyTokens.join('/')}] 请单独执行。`,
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
        if (picked.length >= 2) {
          return { kind: 'multi_reply', actions: picked, extraNote };
        }
        if (picked.length === 1) {
          return { kind: 'single', action: picked[0]!, rest: extraNote };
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

  // 2. Single token or whitespace-separated leading reply IDs (`1`, `1 2`, `1 2 补充说明`, `done 摘要`)
  const firstSpace = trimmed.search(/\s/u);
  const firstTok = firstSpace >= 0 ? trimmed.slice(0, firstSpace) : trimmed;
  const firstRest = firstSpace >= 0 ? trimmed.slice(firstSpace).trim() : '';
  const firstAction = resolveQuickActionToken(actions, firstTok, { allowAliases });
  if (!firstAction) {
    return { kind: 'none' };
  }
  if (firstAction.kind !== 'reply' || !firstRest) {
    return { kind: 'single', action: firstAction, rest: firstRest };
  }

  // Consume additional whitespace-separated reply IDs at the start of `firstRest`
  const picked: TaskQuickAction[] = [firstAction];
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
  selectedReplies: readonly TaskQuickAction[],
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

export function formatQuickActionsCompact(actions: readonly TaskQuickAction[]): string {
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
  const artifacts = new Set<string>();
  for (const line of text.split(/\r?\n/u)) {
    const m = /^\s*(?:[-*]\s*)?(?:ARTIFACTS?|FILES?|OUTPUTS?|产物|变更文件)\s*[:：]\s*(.+)$/iu.exec(
      line,
    );
    if (m?.[1]) {
      for (const piece of m[1].split(/[,;，；]/u)) {
        const cleaned = piece.replace(/[`'"]/gu, '').trim();
        if (cleaned && !/^(?:none|\(none\)|n\/a|null|无|-)$/iu.test(cleaned)) {
          artifacts.add(cleaned);
        }
      }
    }
  }
  return [...artifacts];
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
  task: Task,
  turnOutcome: 'completed' | 'failed',
): TaskHandoffOutcome {
  if (turnOutcome === 'failed' || task.status === 'failed') return 'failed';
  if (task.status === 'blocked') return 'blocked';
  if (task.status === 'completed') return 'completed';
  return 'awaiting_action';
}

const GENERIC_FOLLOWUP_BOILERPLATE_RE =
  /^(?:执行失败|任务受阻待拍板|任务已完成|方案已就绪（任务未结束）|方案探查中（审批前工作区已锁定）|意图与方案待确认|本轮对话已结束（任务尚未完结）)[:：][\s\S]*(?:\$do|Ctrl\+N)/u;

export function isGenericFollowUpBoilerplate(text?: string): boolean {
  const trimmed = text?.trim();
  if (!trimmed) return false;
  return GENERIC_FOLLOWUP_BOILERPLATE_RE.test(trimmed);
}

function defaultFollowUpHint(task: Task, outcome: TaskHandoffOutcome): string {
  if (outcome === 'failed') {
    return '执行失败：可在主会话用 $do 重试续跑，或按 Ctrl+N 直接对话/查看任务上下文。';
  }
  if (outcome === 'blocked') {
    return '任务受阻待拍板：可在主会话用 $do 快捷处置，或按 Ctrl+N 直接回复补充信息。';
  }
  if (outcome === 'completed') {
    return '任务已完成：可在主会话用 $do 标已读/归档，或按 Ctrl+N 查看详情。';
  }
  if (task.status === 'plan_ready') {
    return '方案已就绪（任务未结束）：可在主会话用 $do 进任务审批，或按 Ctrl+N 直接对话。';
  }
  if (task.status === 'exploring' && task.policy.phaseGate === 'plan_approval') {
    return '方案探查中（审批前工作区已锁定）：可在 Ctrl+N 补充约束，或等待 4 段方案就绪后审批。';
  }
  if (
    task.status === 'exploring' &&
    (task.policy.preset === 'shape' || task.policy.workflow === 'sage')
  ) {
    return '意图与方案待确认：可在主会话用 $do 选方案拍板，或按 Ctrl+N 补充背景继续对齐。';
  }
  return '本轮对话已结束（任务尚未完结）：可在主会话用 $do 快捷处置，或按 Ctrl+N 直接对话继续。';
}

export function formatOutcomeLabel(
  outcome: TaskHandoffOutcome,
  taskStatus: Task['status'],
  policy?: Partial<TaskExecutionPolicy>,
): string {
  switch (outcome) {
    case 'completed':
      return t('task.outcome.completed');
    case 'failed':
      return t('task.outcome.failed');
    case 'blocked':
      return t('task.outcome.blocked');
    default:
      if (taskStatus === 'plan_ready') return t('task.outcome.planReady');
      if (taskStatus === 'exploring') {
        if (policy?.phaseGate === 'plan_approval') return t('task.outcome.planApproval');
        if (policy?.preset === 'shape' || policy?.workflow === 'sage') {
          return t('task.outcome.intentConfirm');
        }
        return t('task.outcome.exploringConfirm');
      }
      if (taskStatus === 'paused') return t('task.outcome.paused');
      if (taskStatus === 'cancelled') return t('task.outcome.cancelled');
      return t('task.outcome.awaiting');
  }
}

export function formatOutcomeLabelZh(
  outcome: TaskHandoffOutcome,
  taskStatus: Task['status'],
  policy?: Partial<TaskExecutionPolicy>,
): string {
  return formatOutcomeLabel(outcome, taskStatus, policy);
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
  readonly dispositions?: readonly HandoffDispositionItem[];
  readonly outputs?: readonly string[];
  readonly nextStep?: string;
}): string {
  const conclusion = parts.conclusion.trim();
  const blocks: string[] = [
    conclusion.includes('\n') ? `**结论**：\n\n${conclusion}` : `**结论**：${conclusion}`,
  ];
  const dispositions = (parts.dispositions ?? []).filter((d) => d.action.trim().length > 0);
  if (dispositions.length > 0) {
    blocks.push(
      ['**处置方案**：', ...dispositions.slice(0, 10).map((d) => formatDispositionBullet(d))].join(
        '\n',
      ),
    );
  }
  const outputs = (parts.outputs ?? []).map((o) => o.trim()).filter(Boolean);
  if (outputs.length > 0) {
    if (outputs.length === 1) {
      blocks.push(`**关键产出**：${outputs[0]}`);
    } else {
      blocks.push(['**关键产出**：', ...outputs.slice(0, 10).map((o) => `- ${o}`)].join('\n'));
    }
  }
  if (parts.nextStep?.trim()) {
    blocks.push(`**需关注与下一步**：${parts.nextStep.trim()}`);
  }
  return blocks.join('\n\n');
}

function shouldUseLlmDistillation(
  outcome: TaskHandoffOutcome,
  rawText: string,
  subtasks: readonly Subtask[],
): boolean {
  if (subtasks.length >= 2) return true;
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (outcome === 'failed' && trimmed.length <= SHORT_PLAIN_REPLY_LIMIT) return false;
  if (trimmed.length > SHORT_PLAIN_REPLY_LIMIT) return true;
  if (/```/u.test(trimmed)) return true;
  if (/\n\|[^\n]+\|/u.test(trimmed)) return true;
  const headings = trimmed.match(/^#{1,4}\s+/gmu);
  if (headings && headings.length >= 2) return true;
  return false;
}

function parseLlmDistillationResponse(
  rawText: string,
): {
  readonly headline: string;
  readonly conclusion: string;
  readonly dispositions?: readonly HandoffDispositionItem[];
  readonly outputs?: readonly string[];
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
        : typeof parsed['outputs'] === 'string' && parsed['outputs'].trim()
          ? [parsed['outputs'].trim()]
          : [];
      const nextStep =
        typeof parsed['nextStep'] === 'string' && parsed['nextStep'].trim()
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
          ...(rawDispositions.length > 0 ? { dispositions: rawDispositions.slice(0, 10) } : {}),
          ...(outputs.length > 0 ? { outputs: outputs.slice(0, 10) } : {}),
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
 * Owns the post-turn / post-run human-readable summary generation, persistent Task Inbox
 * (`task_handoffs`), non-blocking main-session digest packet building, and in-place quick
 * disposition helpers shared across TUI, REPL, CLI, and Orchestrator plugin tools.
 */
export class TaskHandoffService {
  private readonly listeners = new Set<(event: TaskHandoffEvent) => void>();
  private readonly distillTimeoutMs: number;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    private readonly planner: PlannerService,
    private readonly checkpoints: CheckpointService,
    options: TaskHandoffServiceOptions = {},
  ) {
    this.distillTimeoutMs = options.distillTimeoutMs ?? DEFAULT_DISTILL_TIMEOUT_MS;
  }

  subscribe(listener: (event: TaskHandoffEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: TaskHandoffEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener failures must never disrupt handoff persistence
      }
    }
  }

  private buildHeuristicSummary(
    task: Task,
    outcome: TaskHandoffOutcome,
    input: RecordBackgroundFinishInput,
    subtasks: readonly Subtask[],
    checkpoint: TaskCheckpoint | undefined,
  ): StructuredSummaryResult {
    const artifacts = new Set<string>([
      ...(input.directArtifacts ?? []),
      ...extractArtifactsFromText(input.replyText),
      ...extractArtifactsFromText(input.directSummary),
    ]);
    for (const sub of subtasks) {
      for (const a of sub.artifacts) {
        if (a.trim()) artifacts.add(a.trim());
      }
    }
    const artifactList = [...artifacts].slice(0, 12);
    const followUpHint = defaultFollowUpHint(task, outcome);
    const extractedReplies = extractReplyQuickActionsFromText(
      input.replyText ?? input.directSummary,
    );
    const contextualReplies = mergeGitDeliveryQuickActions(extractedReplies, input.gitDelivery);
    const quickActions = buildQuickActionsForHandoff({
      taskStatus: task.status,
      outcome,
      ...(task.policy.phaseGate ? { phaseGate: task.policy.phaseGate } : {}),
      contextualReplies,
    });

    if (outcome === 'failed') {
      const errMsg = clipText(input.error?.trim() || '后台执行发生未知错误', 220);
      const failedSubs = subtasks.filter((s) => s.status === 'failed');
      const outputs: string[] = failedSubs.map(
        (s) => `[${s.key}] ${s.title}：${clipText(s.error ?? '失败', 100)}`,
      );
      const runProgress = input.progressSummary?.trim() || this.summarizeLatestFailedRun(task.id);
      if (runProgress) {
        outputs.push(`中断前进度：${runProgress}`);
      }
      if (input.partialReplyText?.trim()) {
        outputs.push(`中断前部分输出：${clipText(stripMarkdownNoise(input.partialReplyText), 180)}`);
      }
      const orchSession = this.store.getSession(task.orchestratorSessionId);
      const hasSavedAcpSession = Boolean(orchSession?.acpSessionId);
      const nextStep = hasSavedAcpSession
        ? '执行失败（已保留原 ACP 会话与中断前进度）：可在收件箱按 r 原会话续跑、f 补充追问，或 c 交主会话排障。'
        : followUpHint;
      return {
        headline: clipText(`执行失败：${errMsg}`, 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: `${task.code}（${task.title}）执行失败：${errMsg}`,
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
          conclusion: `${task.code}（${task.title}）当前受阻：${clipText(blocker, 260)}`,
          ...(blockedOutputs.length > 0 ? { outputs: blockedOutputs } : {}),
          nextStep: checkpoint?.nextAction ? clipText(checkpoint.nextAction, 200) : followUpHint,
        }),
        artifacts: artifactList,
        followUpHint: checkpoint?.nextAction ? clipText(checkpoint.nextAction, 200) : followUpHint,
        quickActions,
        summarySource: 'heuristic',
      };
    }

    // Completed or awaiting_action
    const outputs: string[] = [];
    if (subtasks.length > 0) {
      const doneCount = subtasks.filter(
        (s) => s.status === 'completed' || s.status === 'skipped',
      ).length;
      for (const sub of subtasks.slice(0, 10)) {
        const subDesc = sub.summary
          ? clipText(stripMarkdownNoise(sub.summary), 240)
          : sub.error
            ? `失败：${clipText(sub.error, 160)}`
            : sub.status;
        outputs.push(`[${sub.key}] ${sub.title} (${sub.status})：${subDesc}`);
      }
      if (input.gitDelivery?.hasPendingDelivery && input.gitDelivery.summaryLine) {
        outputs.push(`Git 交付状态（实测）：${input.gitDelivery.summaryLine}`);
      }
      if (artifactList.length > 0) {
        outputs.push(`涉及文件：${artifactList.slice(0, 10).join(', ')}`);
      }
      const conclusion =
        input.directSummary?.trim() ||
        task.verificationSummary?.trim() ||
        `已完成 ${doneCount}/${subtasks.length} 个子任务（当前状态：${task.status}）。`;
      const cleanConclusion = prepareStructuredMarkdownBody(conclusion, 1200);
      const nextStep = input.gitDelivery?.hasPendingDelivery
        ? '目标仓库仍有未提交/未合入/未推送改动，请先确认提交、合入或推送方式。'
        : checkpoint?.nextAction && outcome !== 'completed' && outcome !== 'awaiting_action'
          ? clipText(checkpoint.nextAction, 320)
          : undefined;
      return {
        headline: clipText(stripMarkdownNoise(conclusion), 110),
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: cleanConclusion,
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
      extractSummarySection(input.replyText) ||
      input.directSummary?.trim() ||
      input.replyText?.trim() ||
      task.verificationSummary?.trim() ||
      usableCheckpointSummary ||
      `${task.code} 本轮执行已结束（当前状态：${task.status}）。`;

    const structuredConclusion = prepareStructuredMarkdownBody(rawSource, HEURISTIC_MARKDOWN_MAX_CHARS);
    const headlineBase = stripMarkdownNoise(rawSource) || `${task.code} 本轮执行已完成。`;
    if (input.gitDelivery?.hasPendingDelivery && input.gitDelivery.summaryLine) {
      outputs.push(`Git 交付状态（实测）：${input.gitDelivery.summaryLine}`);
    }
    if (artifactList.length > 0) {
      outputs.push(`涉及文件/产物：${artifactList.slice(0, 10).join(', ')}`);
    }
    const deliveryNextStep = input.gitDelivery?.hasPendingDelivery
      ? '目标仓库仍有未提交/未合入/未推送改动，请先确认提交、合入或推送方式。'
      : undefined;

    return {
      headline: clipText(headlineBase, 110),
      summaryMarkdown: formatStructuredMarkdown({
        conclusion: structuredConclusion,
        ...(outputs.length > 0 ? { outputs } : {}),
        ...(deliveryNextStep ? { nextStep: deliveryNextStep } : {}),
      }),
      artifacts: artifactList,
      followUpHint: deliveryNextStep ?? followUpHint,
      quickActions,
      summarySource: 'heuristic',
    };
  }

  private summarizeLatestFailedRun(taskId: string): string | undefined {
    const latestRun = this.store.listRuns({ taskId, limit: 1 })[0];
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

  private async tryDistillWithLlm(
    task: Task,
    outcome: TaskHandoffOutcome,
    input: RecordBackgroundFinishInput,
    subtasks: readonly Subtask[],
    checkpoint: TaskCheckpoint | undefined,
    heuristic: StructuredSummaryResult,
  ): Promise<StructuredSummaryResult | null> {
    const domain = this.store.getDomainById(task.domainId) ?? this.domains.resolve();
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
        const session = this.store.getSession(task.orchestratorSessionId);
        resolved = this.agents.resolveBinding({
          domain,
          ...(session?.binding ? { sessionBinding: session.binding } : {}),
          permissionModeOverride: 'readonly',
        });
      }
    } catch {
      return null;
    }

    const ephemeralSessionId = `handoff_sum_${task.id}_${Date.now()}`;
    const sourceBlocks: string[] = [
      `任务：${task.code} — ${task.title}`,
      `原始目标：${clipText(task.problem, 400)}`,
      `当前状态：${task.status}（结局分类：${formatOutcomeLabelZh(outcome, task.status, task.policy)}）`,
    ];
    if (input.error?.trim()) {
      sourceBlocks.push(`报错信息：${clipText(input.error.trim(), 500)}`);
    }
    if (subtasks.length > 0) {
      sourceBlocks.push(
        '子任务结果：',
        ...subtasks.slice(0, 8).map((s) => {
          const detail = s.summary
            ? clipText(s.summary, 240)
            : s.error
              ? `错误：${clipText(s.error, 160)}`
              : s.status;
          return `- [${s.key}] (${s.status}) ${s.title}: ${detail}`;
        }),
      );
    }
    const rawReply = input.replyText?.trim() || input.directSummary?.trim();
    if (rawReply) {
      sourceBlocks.push(`原始输出节选：\n${rawReply.slice(0, 4500)}`);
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
      '你是 orc 任务结果的人话简报提炼器。将后台任务的原始输出整理成面向主会话用户、一眼能看出结论与处置方案的简体中文汇报。',
      '严格要求：',
      '1. 只输出一个 JSON 对象，格式为：{"headline":"一句不超过50字的人话结论","conclusion":"1-2句总览结论：做什么、关键量化结果与整体判定，不展开逐项命令","dispositions":[{"target":"对象/仓库/选项名（可省）","tag":"2-6字标签如 建议保留/建议丢弃/待二选一/推荐/可选","action":"明确处置动作，命令与路径用反引号包裹；多选时用 ① ② 标清","reason":"一句极简依据（可省）"}],"outputs":["未被 dispositions 覆盖的补充事实、改动明细或文件路径，无则空数组"],"nextStep":"只写需要用户拍板/确认的点或建议下一步（1-2句），无则空字符串","quickActions":[{"label":"不超过18字的快捷回复按钮名","prompt":"用户点选后发给该后台任务的明确指令","recommended":true}]}。',
      '2. 只要原文包含针对具体对象（如多仓库、多文件、多清理档位）的处理建议或需用户二选一的方案，务必放入 dispositions（按对象逐条拆清 target/tag/action/reason，不要把“诊断+方案+命令”揉进 outputs 长句里）；确无处置动作时 dispositions 为空数组 []。',
      '3. quickActions 最多 5 项：只输出点选后能直接驱动后台任务执行实质动作的业务回复项（即使任务状态为 completed，只要存在具体可执行的后续操作、清理/拉取/提交/修复/核查动作或需拍板的实质方案，也应提炼；支持多选组合时将独立可选方案拆清；确实无可执行动作时输出空数组 []）。严格禁止输出任何无用占位项：不要编造“验收完成/标已读/归档/取消”等通用系统按钮（系统会自动附加）；不要输出“暂不推送/先不提交/保持现状/先不动/保留本地/我先本地预览/我新开会话/确认并结束本轮”等无实质动作或用户自操作项；不要输出需要用户额外填空的残缺项（如“我提供路径：”“具体期望是：…”“按我的新要求调整”）；不要把原文中仅作状态提醒的“其他并发任务合入的无关提交/顺带代推他任务提交”提炼为快捷按钮。若原文给出完整收尾链（提交→合入→构建/清 worktree→扫描推送）与局部降级选项，请保留完整收尾项为 recommended: true、降级项为并列备选，不要人为拆成半截收尾。',
      '4. 禁止贴大段代码或工具调用流水账；禁止编造原文没有的事实；如果任务只是单轮对话结束（状态非 completed），必须如实体现“待确认/待继续”而非宣称已彻底完结。若输入包含“工作区 Git 交付现状（系统实测）”且存在未提交、未合入或未推送改动，必须在 conclusion 或 nextStep 中明确写清仓库/分支与未提交/未推送状态，严禁宣称“任务可视为完成/已彻底完结”，并给出可执行的提交/合入/推送/查看 diff 等 quickActions。',
    ].join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(200, this.distillTimeoutMs));
    timer.unref?.();

    try {
      const response = await this.bridge.execute({
        sessionId: ephemeralSessionId,
        cwd: task.cwd,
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

      const parsed = parseLlmDistillationResponse(response.result.text);
      if (!parsed) return null;

      const baseOutputs =
        parsed.outputs && parsed.outputs.length > 0
          ? [...parsed.outputs]
          : heuristic.artifacts.length > 0
            ? [`涉及文件/产物：${heuristic.artifacts.slice(0, 8).join(', ')}`]
            : [];
      const distilledBlob = [
        parsed.headline,
        parsed.conclusion,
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
      const nextStep =
        parsed.nextStep ||
        (input.gitDelivery?.hasPendingDelivery
          ? '目标仓库仍有未提交/未合入/未推送改动，请确认是否提交、合入或推送。'
          : outcome === 'failed' || outcome === 'blocked'
            ? heuristic.followUpHint
            : undefined);

      const llmReplies = parsed.quickActions
        ? normalizeContextualReplyActions(parsed.quickActions)
        : [];
      const rawContextualReplies =
        llmReplies.length > 0
          ? llmReplies
          : (() => {
              const fromNextStep = extractReplyQuickActionsFromText(parsed.nextStep);
              return fromNextStep.length > 0
                ? fromNextStep
                : extractReplyQuickActionsFromText(rawReply);
            })();
      const contextualReplies = mergeGitDeliveryQuickActions(
        rawContextualReplies,
        input.gitDelivery,
      );
      const quickActions = buildQuickActionsForHandoff({
        taskStatus: task.status,
        outcome,
        ...(task.policy.phaseGate ? { phaseGate: task.policy.phaseGate } : {}),
        contextualReplies,
      });

      return {
        headline: parsed.headline,
        summaryMarkdown: formatStructuredMarkdown({
          conclusion: parsed.conclusion,
          ...(parsed.dispositions ? { dispositions: parsed.dispositions } : {}),
          ...(outputs ? { outputs } : {}),
          ...(nextStep ? { nextStep } : {}),
        }),
        artifacts: heuristic.artifacts,
        followUpHint: nextStep ?? heuristic.followUpHint,
        quickActions,
        summarySource: 'llm',
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (resolved.binding.harnessKind === 'acp') {
        await this.bridge.closeSession(ephemeralSessionId).catch(() => {});
      }
    }
  }

  /**
   * Generates a structured human-readable handoff report for a finished background task turn/run
   * (lightweight LLM distillation for rich/multi-subtask outputs with guaranteed deterministic
   * fallback) and persists it into SQLite `task_handoffs`.
   */
  async recordFromBackgroundFinish(
    input: RecordBackgroundFinishInput,
  ): Promise<TaskHandoffView | undefined> {
    const task = this.store.getTaskById(input.taskId);
    if (!task) return undefined;

    const outcome = classifyHandoffOutcome(task, input.turnOutcome);
    const subtasks = this.store.listSubtasks(task.id);
    const checkpoint = this.store.getLatestTaskCheckpoint(task.id);
    const heuristic = this.buildHeuristicSummary(task, outcome, input, subtasks, checkpoint);

    const rawText = input.replyText?.trim() || input.directSummary?.trim() || '';
    let chosen = heuristic;
    if (shouldUseLlmDistillation(outcome, rawText, subtasks)) {
      input.onDistillingStart?.();
      const distilled = await this.tryDistillWithLlm(
        task,
        outcome,
        input,
        subtasks,
        checkpoint,
        heuristic,
      );
      if (distilled) {
        chosen = distilled;
      }
    }

    // Re-check task still exists and was not archived while summarizing
    const freshTask = this.store.getTaskById(task.id);
    if (!freshTask || freshTask.archivedAt) return undefined;

    const created = this.store.createTaskHandoff({
      domainId: freshTask.domainId,
      taskId: freshTask.id,
      ...(input.originSessionId ?? freshTask.originSessionId
        ? { originSessionId: input.originSessionId ?? freshTask.originSessionId }
        : {}),
      taskStatus: freshTask.status,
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

    this.emit({ kind: 'created', handoff: created });
    return created;
  }

  listPending(domainSlug?: string, limit = 30): TaskHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listTaskHandoffs({
      domainId: domain.id,
      deliveryState: 'pending',
      limit,
    });
  }

  listUnsummarizedPending(domainSlug?: string, limit = 30): TaskHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store
      .listTaskHandoffs({
        domainId: domain.id,
        deliveryState: 'pending',
        limit: Math.max(limit * 2, 60),
      })
      .filter((h) => !h.digestedSessionId)
      .slice(0, limit);
  }

  listRecent(domainSlug?: string, limit = 30): TaskHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    return this.store.listTaskHandoffs({
      domainId: domain.id,
      limit,
    });
  }

  getLatestForTask(taskRef: string): TaskHandoffView | undefined {
    const task = this.planner.getTask(taskRef);
    return this.store.getLatestTaskHandoff(task.id);
  }

  /**
   * Resolves target handoffs for `$digest` / `$task ack` / Inbox actions.
   * - `refs` omitted or `['all']`: returns all pending handoffs in the domain.
   * - Specific refs: matches handoff IDs, exact/fuzzy task codes, or falls back to a task's latest handoff.
   */
  resolveHandoffsForAction(
    domainSlug?: string,
    refs?: readonly string[],
    options?: { readonly includeNonPendingForExplicitRef?: boolean },
  ): TaskHandoffView[] {
    const domain = this.domains.resolve(domainSlug);
    const cleaned = (refs ?? []).map((r) => r.trim()).filter(Boolean);
    if (cleaned.length === 0 || cleaned.some((r) => r.toLowerCase() === 'all')) {
      return this.store.listTaskHandoffs({
        domainId: domain.id,
        deliveryState: 'pending',
        limit: 50,
      });
    }

    const found: TaskHandoffView[] = [];
    const seen = new Set<string>();
    for (const ref of cleaned) {
      const byId = this.store.getTaskHandoffById(ref);
      if (byId && !seen.has(byId.id)) {
        seen.add(byId.id);
        found.push(byId);
        continue;
      }
      const task = this.planner.resolveTaskOrThrow(ref, { domainSlug: domain.slug });
      const pendingForTask = this.store.listTaskHandoffs({
        taskId: task.id,
        deliveryState: 'pending',
        limit: 1,
      })[0];
      const target =
        pendingForTask ??
        (options?.includeNonPendingForExplicitRef
          ? this.store.getLatestTaskHandoff(task.id)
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
  ): number {
    const updated = this.store.updateTaskHandoffState(ids, 'digested', {
      digestedSessionId: meta.sessionId,
      ...(meta.messageId ? { digestedMessageId: meta.messageId } : {}),
    });
    if (updated > 0) {
      const domain = this.domains.resolve(domainSlug);
      this.emit({ kind: 'updated', domainId: domain.id, ids });
    }
    return updated;
  }

  /**
   * Records that pending handoffs have been automatically summarized in the Main Session
   * while intentionally keeping `deliveryState === 'pending'` so they remain available in
   * the `Ctrl+N` Task Inbox until the user explicitly disposes of them (`d`/`f`/`r`/`m`/`x`).
   */
  markAutoSummarized(
    ids: readonly string[],
    meta: { readonly sessionId: string; readonly messageId?: string },
    domainSlug?: string,
  ): number {
    const updated = this.store.markTaskHandoffsSummarized(ids, {
      digestedSessionId: meta.sessionId,
      ...(meta.messageId ? { digestedMessageId: meta.messageId } : {}),
    });
    if (updated > 0) {
      const domain = this.domains.resolve(domainSlug);
      this.emit({ kind: 'updated', domainId: domain.id, ids });
    }
    return updated;
  }

  markDismissed(ids: readonly string[], domainSlug?: string): number {
    const updated = this.store.updateTaskHandoffState(ids, 'dismissed');
    if (updated > 0) {
      const domain = this.domains.resolve(domainSlug);
      this.emit({ kind: 'updated', domainId: domain.id, ids });
    }
    return updated;
  }

  dismissForTask(taskId: string): number {
    const task = this.store.getTaskById(taskId);
    const updated = this.store.dismissPendingHandoffsForTask(taskId);
    if (updated > 0 && task) {
      this.emit({ kind: 'updated', domainId: task.domainId, ids: [] });
    }
    return updated;
  }

  /**
   * Completes a task directly from Main Session / Inbox / Sidebar, automatically populating
   * `verificationSummary` from the latest handoff headline when omitted, and clears its
   * pending inbox handoffs.
   */
  completeTaskFromMain(
    taskRef: string,
    options?: {
      readonly verificationSummary?: string;
      readonly reason?: string;
      readonly actor?: TaskTransitionActor;
    },
  ): Task {
    const task = this.planner.getTask(taskRef);
    const latestHandoff = this.store.getLatestTaskHandoff(task.id);
    const latestCheckpoint = this.store.getLatestTaskCheckpoint(task.id);
    const effectiveSummary =
      options?.verificationSummary?.trim() ||
      task.verificationSummary?.trim() ||
      latestHandoff?.headline ||
      latestCheckpoint?.contextSummary ||
      `Confirmed completion of ${task.code}: ${task.title}`;

    const completed =
      task.status === 'completed'
        ? task
        : this.planner.completeTask(task.id, {
            verificationSummary: effectiveSummary,
            reason: options?.reason ?? 'Completed after reviewing task handoff',
            actor: options?.actor ?? 'user',
          });

    this.checkpoints.saveCheckpoint(completed.id, {
      stage: taskStatusToCheckpointStage(completed.status),
      ...(latestCheckpoint?.confirmedIntent
        ? { confirmedIntent: latestCheckpoint.confirmedIntent }
        : {}),
      ...(latestCheckpoint?.criterion ? { criterion: latestCheckpoint.criterion } : {}),
      decisions: latestCheckpoint?.decisions ?? [],
      blockers: [],
      nextAction: 'Task completed.',
      contextSummary: effectiveSummary,
    });

    this.dismissForTask(completed.id);
    return completed;
  }

  /**
   * Builds a concise, human-readable digest prompt fed into the main Orchestrator session
   * when the user triggers `$digest` / `Ctrl+N` digest / Sidebar `c`, or when finished
   * background tasks are auto-summarized in Main Session.
   */
  buildMainSessionDigestPrompt(
    handoffs: readonly TaskHandoffView[],
    options?: { readonly userNote?: string; readonly autoSummary?: boolean },
  ): { readonly input: string; readonly displayInput: string } {
    const codes = handoffs.map((h) => h.taskCode);
    const prefix = options?.autoSummary ? '自动总结后台任务汇报' : '消化后台任务汇报';
    const batchPrefix = options?.autoSummary ? '自动合并总结' : '合并消化';
    const displayBase =
      codes.length === 1
        ? `${prefix}：${codes[0]} (${handoffs[0]!.taskTitle})`
        : `${batchPrefix} ${codes.length} 条后台任务汇报：${codes.join(', ')}`;
    const displayInput = options?.userNote?.trim()
      ? `${displayBase} — ${options.userNote.trim()}`
      : displayBase;

    const blocks = handoffs.map((h) => {
      const outcomeZh = formatOutcomeLabelZh(h.outcome, h.currentTaskStatus, h.taskPolicy);
      const actions = resolveEffectiveQuickActions(h);
      const lines = [
        `### ${h.taskCode}: ${h.taskTitle}`,
        options?.autoSummary
          ? `- 当前状态：${h.currentTaskStatus}（${outcomeZh}）`
          : `- 当前状态：${h.currentTaskStatus}（${outcomeZh}） | 摘要来源：${h.summarySource}`,
        h.summaryMarkdown,
      ];
      if (actions.length > 0) {
        lines.push(`- 可用快捷处置：${formatQuickActionsCompact(actions)}`);
      }
      if (!options?.autoSummary && h.artifacts.length > 0) {
        lines.push(`- 产物：${h.artifacts.join(', ')}`);
      }
      return lines.join('\n');
    });

    const instructionLines = options?.autoSummary
      ? [
          '以下是后台任务传回主会话的结构化人话简报（注意：单次对话结束进入 verifying/plan_ready 不代表任务已完结，仅 completed 代表完结）：',
          '',
          ...blocks,
          '',
          '请作为主会话 Orchestrator 给用户一条极简简体中文播报，只说两件事：',
          '1. 什么情况：一句话说明当前结果、进展或卡点/失败原因；',
          '2. 需要用户干嘛：一句话说明需要用户确认或决定什么（若有专属快捷处置选项可顺带点出编号与动作），并提示可在主会话直接回复、敲 `$do` 快捷处置，或按 `Ctrl+N` 打开处置弹窗对话/查看详情。',
          '严格要求：',
          '- 仅基于上方简报作答，禁止调用任何工具（不要调用 `orch_get_task_result`、不要跑 git/shell 命令、不要读文件或顺带展开未列出的其他任务）；',
          '- 单任务控制在 2-3 行内，多任务按任务编号各用 1-2 行列出；',
          '- 不要列文件路径、file:// 链接、commit 列表、代码改动明细、长篇方案选项或处置弹窗快捷键教程。',
        ]
      : [
          '以下是后台任务传回主会话的结构化人话简报（注意：任务单次对话结束进入 verifying/plan_ready 等状态并不代表任务已完结，除非状态已明确为 completed）：',
          '',
          ...blocks,
          '',
          '请作为主会话 Orchestrator 用简洁的简体中文向用户汇报两件事：',
          '1. 什么情况：每个任务当前结果/状态或卡点；',
          '2. 需要用户干嘛：需要确认、决策或处理的事项（可提示主会话用 `$do` 快捷处置，或按 `Ctrl+N` 弹窗对话处理，无需展开快捷键教程）。',
          '保持精简，避免堆砌文件路径、代码细节和冗长选项；仅在简报信息不足或用户附加要求明确需要时，再调用 `orch_get_task_result` 按需拉取，不要臆测未核实内容。',
        ];
    if (options?.userNote?.trim()) {
      instructionLines.push('', `用户附加要求：${options.userNote.trim()}`);
    }

    return {
      input: instructionLines.join('\n'),
      displayInput,
    };
  }

  /**
   * Builds a lightweight non-intrusive system context block injected into the main
   * Orchestrator session when the user sends a regular message while pending handoffs exist.
   */
  buildAmbientPendingContext(handoffs: readonly TaskHandoffView[]): string | undefined {
    if (handoffs.length === 0) return undefined;
    const lines = [
      '## Pending Background Task Reports (Auto-injected into Main Session)',
      '以下后台任务刚产出了人话简报并等待主会话感知（单次对话结束进入 verifying 不代表任务已完成）。若用户本轮消息涉及这些任务，请直接结合简报回答或协助调用 `orch_complete_task` / `orch_dispatch_task` / `orch_get_task_result` 处置；若用户本轮聊无关事项，简短响应用户主问题即可，无需强行展开：',
    ];
    for (const h of handoffs.slice(0, 6)) {
      const actions = resolveEffectiveQuickActions(h);
      lines.push(
        '',
        `- **${h.taskCode}** (${h.taskTitle}) [${h.currentTaskStatus} · ${formatOutcomeLabelZh(h.outcome, h.currentTaskStatus, h.taskPolicy)}]`,
        `  ${h.summaryMarkdown.replace(/\n/gu, '\n  ')}`,
        ...(actions.length > 0 ? [`  可用快捷处置：${formatQuickActionsCompact(actions)}`] : []),
      );
    }
    return lines.join('\n');
  }

  /**
   * Returns a structured, context-budgeted task result packet for `orch_get_task_result`.
   */
  buildTaskResultPacket(
    taskRef: string,
    options?: {
      readonly includeTranscript?: boolean;
      readonly maxMessages?: number;
      readonly maxChars?: number;
    },
  ): Record<string, unknown> {
    const task = this.planner.getTask(taskRef);
    const latestHandoff = this.store.getLatestTaskHandoff(task.id);
    const checkpoint = this.store.getLatestTaskCheckpoint(task.id);
    const subtasks = this.store.listSubtasks(task.id);
    const messages = this.store.listMessages(task.orchestratorSessionId);
    const orchSession = this.store.getSession(task.orchestratorSessionId);
    const latestRun = this.store.listRuns({ taskId: task.id, limit: 1 })[0];
    const latestRunProgress =
      latestRun && (latestRun.status === 'failed' || latestRun.status === 'cancelled')
        ? this.summarizeLatestFailedRun(task.id)
        : undefined;

    const packet: Record<string, unknown> = {
      task: {
        code: task.code,
        title: task.title,
        status: task.status,
        tier: task.tier,
        policy: formatTaskPolicyCompact(task.policy),
        problem: task.problem,
        ...(task.verificationSummary ? { verificationSummary: task.verificationSummary } : {}),
        hasSavedAcpSession: Boolean(orchSession?.acpSessionId),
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
            artifacts: latestHandoff.artifacts,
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
      subtasks: subtasks.map((s) => ({
        key: s.key,
        title: s.title,
        status: s.status,
        ...(s.summary ? { summary: s.summary } : {}),
        ...(s.artifacts.length > 0 ? { artifacts: s.artifacts } : {}),
        ...(s.error ? { error: s.error } : {}),
      })),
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

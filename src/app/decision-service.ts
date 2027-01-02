import crypto from 'node:crypto';
import { inferToolKind, type PermissionRequest } from 'harnix';
import { z } from 'zod';
import type { AgentExecutionPort } from '../adapters/harnix/bridge.js';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  isSafeLocalBuildOrTestCommand,
  isSafeReadOnlyHttpGetCommand,
} from '../domain/danger-fastpath.js';
import {
  normalizeSafeHttpGetHosts,
  normalizeScenarioTimeouts,
} from '../domain/decision.js';
import {
  clipPreservingDeliverablesAndUsage,
  extractDeliverablesFromText,
} from '../domain/handoff-content.js';
import {
  assessDangerousAction,
  clampDecisionTimeoutMs,
  DANGEROUS_ACTION_CATEGORIES,
  DECISION_SCENARIOS,
  DEFAULT_ACP_DECISION_TIMEOUT_MS,
  DEFAULT_DECISION_CONFIG,
  DEFAULT_DECISION_TIMEOUT_MS,
  extractHeuristicRetrievalQueries,
  extractJsonObjectFromText,
  extractShellCommandFromRequest,
  extractSuggestedSessionTitle,
  findReferencedSessionCodes,
  formatBinding,
  HANDOFF_DELIVERABLE_KINDS,
  inferDefaultComplexityForPreset,
  isSafeReadOnlyShellCommand,
  meetsMinConfidence,
  normalizeDecisionConfig,
  ORC_DECISION_MARKER,
  stripBindingPermission,
  TASK_COMPLEXITIES,
  WORK_SESSION_PRESETS,
  type AgentBinding,
  type DangerGuardDecision,
  type DangerousActionCategory,
  type DecisionConfidence,
  type DecisionConfig,
  type DecisionConfigPatch,
  type DecisionFeedback,
  type DecisionLogRecord,
  type DecisionMode,
  type DecisionOutcome,
  type DecisionScenario,
  type DecisionSource,
  type DecisionStatsSummary,
  type Domain,
  type DomainDecisionPolicyPatch,
  type DomainPolicyPatch,
  type HandoffDistillDecision,
  type HandoffDistillDeliverable,
  type KnowledgeQueryDecision,
  type LlmScenarioId,
  type MainOffloadDecision,
  type MainRouteDecision,
  type ReasoningEffort,
  type RoleFailoverReason,
  type SessionTitleDecision,
  type TaskComplexity,
  type TaskHealthDecision,
  type WorkSessionPreset,
} from '../domain/types.js';
import { isRoleId, isSingleBindingRoleId, type RoleId } from '../domain/roles.js';
import type { AgentService, ResolvedExecutionConfig } from './agent-service.js';
import type { DomainService } from './domain-service.js';
import { redactSensitiveText, type IssueLogService } from './issue-log-service.js';
import {
  resolveMutationScope,
  type MutationScope,
  type MutationScopeOptions,
} from './mutation-scope.js';
import type { PromptService } from './prompt-service.js';
import type { RoleService } from './role-service.js';

const DECISION_CONFIG_KEY = 'decision_config';

function getDefaultDecisionSafetyTail(scenario: DecisionScenario): string {
  const header = `${ORC_DECISION_MARKER}\n[orc:decision:${scenario}]\nStrict read-only & JSON output contract (MANDATORY): Never edit files or run mutating commands. Output ONLY ONE valid JSON object with no extra prose:`;
  switch (scenario) {
    case 'main_route':
      return `${header}\n{"action":"direct"|"dispatch_new"|"dispatch_existing","preset":"ship"|"fix"|"shape"|"epic"|"research","complexity":"simple"|"medium"|"complex","requireWorktree":true|false,"targetSessionCode":"S-n","suggestedTitle":"<=36 chars","confidence":"high"|"medium"|"low","rationale":"<=60 chars","signals":["..."]}`;
    case 'main_offload':
      return `${header}\n{"preset":"ship"|"fix"|"shape"|"epic"|"research"|null,"requireWorktree":true|false,"suggestedTitle":"<=36 chars","confidence":"high"|"medium"|"low","rationale":"<=60 chars","signals":["..."]}`;
    case 'danger_guard':
      return `${header}\n{"dangerous":true|false,"category":"remote_publish"|"git_destructive"|"fs_destructive"|"data_destructive"|"infra_change"|"privilege_escalation"|null,"reason":"<=60 chars","confidence":"high"|"medium"|"low","signals":["..."]}`;
    case 'task_health':
      return `${header}\n{"verdict":"working"|"waiting_input"|"stuck","confidence":"high"|"medium"|"low","reason":"<=60 chars","suggestion":"<=40 chars"}`;
    case 'handoff_distill':
      return `${header}\n{"headline":"<=50 chars","deliverables":[{"label":"...","url":"https://...","kind":"mr|pr|issue|preview|doc|link","detail":"..."}],"nextStep":"...","quickActions":[{"label":"<=18 chars","prompt":"...","description":"<=65 chars","recommended":true}]}`;
    case 'session_title':
      return `${header}\n{"title":"<=36 chars","confidence":"high"|"medium"|"low","rationale":"<=40 chars"}`;
    case 'knowledge_query':
      return `${header}\n{"shouldRetrieve":true|false,"queries":["..."],"confidence":"high"|"medium"|"low","rationale":"<=60 chars"}`;
  }
}

export interface DecisionServiceOptions {
  readonly defaultTimeoutMs?: number;
  readonly circuitCooldownMs?: number;
  readonly issueLog?: IssueLogService;
  readonly roles?: RoleService;
  readonly prompts?: PromptService;
}

export interface DecisionExecutionContext {
  readonly domainId?: string;
  readonly domainSlug?: string;
  readonly workSessionId?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly sessionBinding?: AgentBinding;
  readonly timeoutMsOverride?: number;
  readonly signal?: AbortSignal;
  readonly skipAudit?: boolean;
  readonly forceAudit?: boolean;
  readonly forceLlm?: boolean;
}

export interface ResolvedDecisionTarget {
  readonly source: Extract<DecisionSource, 'decision_llm' | 'inherited_agent'>;
  readonly resolved: ResolvedExecutionConfig;
  readonly bindingLabel: string;
  readonly model?: string;
  readonly roleId?: string;
  readonly targetKind?: 'default' | 'role' | 'preset' | 'binding';
  readonly presetId?: string;
  readonly fromRoleService?: boolean;
}

export interface EffectiveDecisionStatus {
  readonly config: DecisionConfig;
  readonly effectiveSource: DecisionSource;
  readonly effectiveLabel: string;
  readonly effectiveBinding?: AgentBinding;
  readonly effectiveModel?: string;
  readonly unavailableReason?: string;
  readonly performanceHint?: string;
}

export interface DefaultWorkSessionLaunchInput {
  readonly userInput: string;
  readonly cwd: string;
}

export interface DefaultWorkSessionLaunchDecision {
  readonly preset?: WorkSessionPreset;
  readonly complexity?: TaskComplexity;
  readonly requireWorktree: boolean;
  readonly confidence: DecisionConfidence;
  readonly rationale: string;
  readonly signals?: readonly string[];
}

export interface MainRouteSessionSummary {
  readonly code: string;
  readonly title: string;
  readonly status: string;
  readonly preset?: WorkSessionPreset;
}

export interface MainRoutePendingHandoffSummary {
  readonly sessionCode: string;
  readonly sessionTitle: string;
  readonly outcome: string;
  readonly headline: string;
}

export interface MainRouteDecisionInput {
  readonly userInput: string;
  readonly activeSessions: readonly MainRouteSessionSummary[];
  readonly pendingHandoffs: readonly MainRoutePendingHandoffSummary[];
  readonly cwd: string;
  readonly isGitRepo?: boolean;
}

export interface MainOffloadDecisionInput {
  readonly originalInput: string;
  readonly reason:
    | 'workspace_write_attempt'
    | 'readonly_step_budget'
    | 'readonly_time_budget'
    | 'manual_offload';
  readonly detail?: string;
  readonly toolNotes: readonly string[];
  readonly partialText?: string;
  readonly isGitRepo?: boolean;
}

export interface DangerGuardDecisionInput {
  readonly request: Pick<PermissionRequest, 'toolName' | 'toolKind' | 'title' | 'input'>;
  readonly commandText?: string;
}

export interface TaskHealthDecisionInput {
  readonly promptBody: string;
  readonly systemMarker: string;
  readonly processAlive: boolean;
  readonly heuristicFallback: TaskHealthDecision;
}

export interface HandoffDistillDecisionInput {
  readonly promptBody: string;
  readonly systemMarker: string;
  readonly systemPrompt: string;
  readonly parseFallbackProse?: (rawText: string) => HandoffDistillDecision | null;
}

export interface SessionTitleDecisionInput {
  readonly goal: string;
  readonly preset?: WorkSessionPreset;
  readonly cwd?: string;
  readonly fallbackTitle?: string;
}

export interface KnowledgeQueryDecisionInput {
  readonly title?: string;
  readonly goal?: string;
  readonly input?: string;
  readonly domainSlug?: string;
  readonly availableSources?: readonly string[];
}

interface DecisionSpec<TInput, TOutput> {
  readonly scenario: DecisionScenario;
  readonly systemPrompt: (input: TInput) => string;
  readonly safetyTail?: (input: TInput) => string;
  readonly userPrompt: (input: TInput) => string;
  readonly schema: z.ZodType<TOutput, z.ZodTypeDef, unknown>;
  readonly reasoningEffort?: ReasoningEffort;
  readonly defaultReasoningEffort?: ReasoningEffort;
  readonly maxTokens?: number;
  readonly diagnosticMetadata?: (input: TInput) => Record<string, unknown> | undefined;
  readonly fastPath?: (input: TInput) => {
    readonly result: TOutput;
    readonly confidence: DecisionConfidence;
    readonly rationale: string;
    readonly signals?: readonly string[];
  } | null;
  readonly fallback: (
    input: TInput,
    fallbackReason: string,
  ) => {
    readonly result: TOutput;
    readonly confidence: DecisionConfidence;
    readonly rationale: string;
    readonly signals?: readonly string[];
  };
  readonly parseRawFallback?: (rawText: string, input: TInput) => TOutput | null;
  readonly postProcess?: (
    parsed: TOutput,
    input: TInput,
    minConfidence: DecisionConfidence,
  ) => {
    readonly result: TOutput;
    readonly confidence: DecisionConfidence;
    readonly rationale: string;
    readonly signals?: readonly string[];
    readonly downgradedReason?: string;
  };
}

// ---- Fast-path pattern heuristics (high-precision, zero-cost) ----

const PURE_GREETING_RE =
  /^(?:hi|hello|hey|yo|ping|test|ok|okay|thanks|thank\s+you|thx|你好|您好|在吗|哈喽|早安|晚安|谢谢|感谢|好的|收到|明白|了解|嗯|行)[!！。.~～?？\s]*$/iu;

const PURE_QUESTION_LEAD_RE =
  /^(?:什么是|啥是|解释一下|解释下|介绍一下|说明一下|为什么|为啥|怎么理解|区别是什么|有什么区别|帮我看看|看下|查看一下|查看|列出|what\s+is|what\s+are|why\s+(?:is|does|do)|how\s+does|explain|describe|summarize|list|show\s+me)\b/iu;

const MUTATION_OR_EXEC_VERB_RE =
  /(?:修改|改动|改一下|改下|修复|修一下|修下|解决|实现|新增|添加|增加|加上|加一个|加个|加(?:单测|测试|参数|选项|字段|功能|校验|日志|指标)|补齐|补上|补充|补测|重构|重写|改造|接入|优化|迁移|升级|删除|删掉|移除|清理|提交|推送|合入|合并|发版|发布|部署|上线|跑一下|运行|执行|写一个|写个|创建|新建|生成|fix|implement|refactor|rewrite|add\s+(?:a|an|the)?\s*\w|create|update|edit|modify|change|remove|delete|clean\s*up|migrate|upgrade|deploy|publish|commit|push|merge|run\s+(?:test|tests|build|lint)|write\s+(?:a|the)?\s*(?:test|script|code|function|class))/iu;

const BUG_OR_FIX_CUE_RE =
  /(?:\bbug\b|\bcrash(?:ed|ing)?\b|\bexception\b|\bregression\b|\bfix\b|\b(?:test|tests|build|ci|lint|script|api|server|check)\s+fail(?:ed|ing|s)?\b|\bfailing\s+(?:test|tests|build|ci|check)\b|\berror\b|报错|失败|异常|崩溃|卡住|故障|修复|修一下|排查.*(?:原因|问题|失败|报错))/iu;

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const MARKDOWN_QUOTE_LINE_RE = /^[ \t]*>.*$/gm;
const QUOTED_EXAMPLE_SPAN_RE = /“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』|`[^`]*`/g;

/**
 * Strips quoted/example spans (Chinese/English quotes, corner brackets, inline backticks,
 * fenced code blocks, and markdown `>` quote lines) before heuristic cue matching so
 * illustrative examples inside feature requests do not trigger false `$fix` fast-paths.
 * Falls back to the original text if stripping leaves no alphanumeric/word content.
 */
export function stripQuotedExamples(text: string): string {
  const stripped = text
    .replace(FENCED_CODE_BLOCK_RE, ' ')
    .replace(MARKDOWN_QUOTE_LINE_RE, ' ')
    .replace(QUOTED_EXAMPLE_SPAN_RE, ' ')
    .trim();
  return /[\p{L}\p{N}]/u.test(stripped) ? stripped : text;
}

const EXPLICIT_ALIGN_CUE_RE =
  /(?:先对齐|先梳理|一起讨论|方案设计|架构设计|方案确认|方案取舍|意图.*确认|怎么设计|如何设计|设计一下|帮我规划|探讨.*(?:方案|设计|取舍)|权衡.*(?:方案|设计)|design\s+(?:a|the)\s+(?:new\s+)?(?:system|architecture|workflow|flow|protocol|schema)|architect(?:ure)?\s+(?:design|proposal)|proposal|\brfc\b|trade-?off|brainstorm|confirm(?:ation)?\s+flow)/iu;

const SHAPE_OR_DESIGN_CUE_RE =
  /(?:先对齐|先梳理|一起讨论|方案设计|架构设计|方案确认|方案取舍|意图.*确认|怎么设计|如何设计|设计一下|帮我规划|(?:缺少|缺乏|补齐|引入|建立).{0,14}(?:确认流程|审批流程|工作流|交互流程|流程|机制)|(?:新增|增加|添加|实现).{0,16}(?:审批(?:工作流|流程|功能)?|工作流|确认流程|权限管理|交互流程|系统|平台|架构)|design\s+(?:a|the)\s+(?:new\s+)?(?:system|architecture|workflow|flow|protocol|schema)|architect(?:ure)?\s+(?:design|proposal)|proposal|\brfc\b|trade-?off|brainstorm|confirm(?:ation)?\s+flow)/iu;

const CONCRETE_SCOPED_EDIT_CUE_RE =
  /(?:(?:^|[\s`'"])(?:src|tests|packages|apps|scripts|docs)\/[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|json|ya?ml|md|sql|sh)\b|\b[a-z_][a-zA-Z0-9_]*\(\)|(?:^|\s)--[a-z][a-z0-9-]*\b|(?:^|\n)\s*1[.、)]\s*.+(?:\n|\s+；?\s*)2[.、)])/iu;

const PURE_RESEARCH_AUDIT_CUE_RE =
  /(?:^|\s)(?:audit|search|inspect|explain|analyze|explore|survey|compare|research|盘点|梳理|调研|搜索|查证|分析|对比|摸底|定位)(?:$|\s|一下|下|所有|全量|代码|仓库|文件)/iu;

const DEEP_RESEARCH_CUE_RE =
  /(?:全仓|整个仓库|所有文件|全面调研|深度调研|系统梳理|逐个对比|对比评估|只读调研|deep\s+dive|codebase\s+audit|audit\s+(?:every|all)\s+file|across\s+(?:the\s+)?(?:repo|monorepo|codebase)|research\s+(?:and\s+)?compare)/iu;

const EPIC_OR_REFACTOR_CUE_RE =
  /(?:重编排|跨模块(?:重构|改造|升级)|架构(?:改造|重构|重设计)|全量重构|前后端.*(?:性能优化|优化|重构)|多(?:模块|子系统).*(?:改造|重构|实现)|从零(?:构建|搭建|实现).*(?:系统|平台|框架)|refactor\s+across|architecture\s+redesign|cross-module\s+refactor)/iu;

const STRICT_NO_EDIT_CUE_RE =
  /(?:不要改代码|别改代码|不要修改|别修改|不改代码|仅分析不修改|仅调研不改|do\s+not\s+(?:edit|modify)\s+(?:code|files))/iu;

const EXPLICIT_READONLY_RESEARCH_CUE_RE =
  /(?:只读(?:调研|盘点|分析|排查|评估|摸底)|read-?only\s+(?:audit|research|analysis|survey))/iu;

const FOLLOWUP_MUTATION_AFTER_READONLY_RE =
  /(?:然后|接着|之后|再|并)(?:去|直接)?(?:修改|重构|修复|实现|改写|删除|提交)/iu;

function shouldFastPathShape(text: string): boolean {
  if (EXPLICIT_ALIGN_CUE_RE.test(text)) return true;
  if (CONCRETE_SCOPED_EDIT_CUE_RE.test(text)) return false;
  return SHAPE_OR_DESIGN_CUE_RE.test(text);
}

const SESSION_FOLLOWUP_CUE_RE =
  /(?:刚才|刚刚|上一个|那个会话|那个任务|继续刚才|顺便把|接着做|补上测试|follow\s*up|continue\s+that|that\s+session|that\s+task)/iu;

const NON_EXECUTE_TOOL_KINDS = new Set(['edit', 'read', 'search', 'fetch', 'think']);

const GREY_ZONE_SHELL_RE =
  /(?:\b(?:python3?|node|tsx|ts-node|ruby|perl|php)\b[^\n;&|]*(?:\s-[ce]\s|\s--eval\b)|\b(?:bash|sh|zsh|dash)\b[^\n;&|]*\s-c\s|\beval\s+|\bxargs\b|\b(?:curl|wget)\b[^\n;&|]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s*(?:POST|PUT|PATCH|DELETE)|--data|-d\s|--upload-file|-T\s)|\b(?:psql|mysql|mariadb|mongosh|mongo|redis-cli|sqlite3)\b|\bkubectl\b[^\n;&|]*(?:\bexec\b|\s(?:--kubeconfig(?:=|\s|$)|--server(?:=|\s|$)|-s(?:\s|=|\S*:\/\/|$)|--cluster(?:=|\s|$)|--user(?:=|\s|$)))|\bKUBECONFIG=|\b(?:chmod|chown|chgrp|kill|pkill|killall|reboot|shutdown|poweroff|iptables|ufw|crontab|mount|umount)\b|\bmv\s+\/|(?:^|[\s/])(?:deploy|release|publish|migrate|purge|wipe|nuke|destroy|cleanup|reset-db|drop-db)[\w.-]*\.(?:sh|py|js|ts|rb)\b)/iu;

export { isSafeLocalBuildOrTestCommand, isSafeReadOnlyHttpGetCommand };

export function isGreyZoneShellCommand(rawCommand: string): boolean {
  const trimmed = rawCommand.trim();
  if (!trimmed) return false;
  return GREY_ZONE_SHELL_RE.test(trimmed);
}

// ---- Zod schemas ----

const NULLISH_PLACEHOLDER_RE = /^(?:null|none|n\/a|nil|undefined|-)$/iu;

function normalizeOptionalString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed || NULLISH_PLACEHOLDER_RE.test(trimmed)) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function optionalNormalizedString(maxLen: number) {
  return z.preprocess((val) => normalizeOptionalString(val, maxLen), z.string().optional());
}

function optionalNormalizedEnum<T extends readonly [string, ...string[]]>(values: T) {
  return z.preprocess(
    (val) => {
      if (typeof val !== 'string') return undefined;
      const cleaned = val.trim().toLowerCase();
      if (!cleaned || NULLISH_PLACEHOLDER_RE.test(cleaned)) return undefined;
      return cleaned;
    },
    z.enum(values).optional(),
  );
}

const optionalSignalsSchema = z.preprocess(
  (val) => {
    if (!Array.isArray(val)) return undefined;
    const cleaned = val
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().slice(0, 80))
      .filter((item) => item.length > 0)
      .slice(0, 6);
    return cleaned.length > 0 ? cleaned : undefined;
  },
  z.array(z.string()).optional(),
);

const ConfidenceSchema = z.enum(['low', 'medium', 'high']);

const MainRouteSchema: z.ZodType<MainRouteDecision, z.ZodTypeDef, unknown> = z
  .object({
    action: z.enum(['direct', 'dispatch_new', 'dispatch_existing']),
    preset: optionalNormalizedEnum(WORK_SESSION_PRESETS),
    complexity: optionalNormalizedEnum(TASK_COMPLEXITIES),
    requireWorktree: z.boolean().optional(),
    targetSessionCode: optionalNormalizedString(32),
    suggestedTitle: optionalNormalizedString(80),
    confidence: ConfidenceSchema,
    rationale: z.string().trim().min(1).max(240),
    signals: optionalSignalsSchema,
  })
  .transform((v): MainRouteDecision => ({
    action: v.action,
    ...(v.preset ? { preset: v.preset } : {}),
    ...(v.complexity ? { complexity: v.complexity } : {}),
    requireWorktree:
      v.requireWorktree ??
      (v.action === 'dispatch_new' &&
        v.preset !== undefined &&
        v.preset !== 'research' &&
        v.preset !== 'quick'),
    ...(v.targetSessionCode ? { targetSessionCode: v.targetSessionCode } : {}),
    ...(v.suggestedTitle ? { suggestedTitle: v.suggestedTitle } : {}),
    confidence: v.confidence,
    rationale: v.rationale,
    ...(v.signals && v.signals.length > 0 ? { signals: v.signals } : {}),
  }));

const DefaultWorkSessionLaunchSchema: z.ZodType<
  DefaultWorkSessionLaunchDecision,
  z.ZodTypeDef,
  unknown
> = z
  .object({
    preset: optionalNormalizedEnum(WORK_SESSION_PRESETS),
    complexity: optionalNormalizedEnum(TASK_COMPLEXITIES),
    requireWorktree: z.boolean().optional(),
    confidence: ConfidenceSchema,
    rationale: z.string().trim().min(1).max(240),
    signals: optionalSignalsSchema,
  })
  .transform((v): DefaultWorkSessionLaunchDecision => ({
    ...(v.preset ? { preset: v.preset } : {}),
    ...(v.complexity ? { complexity: v.complexity } : {}),
    requireWorktree:
      v.requireWorktree ??
      (v.preset !== undefined && v.preset !== 'research' && v.preset !== 'quick'),
    confidence: v.confidence,
    rationale: v.rationale,
    ...(v.signals && v.signals.length > 0 ? { signals: v.signals } : {}),
  }));

const MainOffloadSchema: z.ZodType<MainOffloadDecision, z.ZodTypeDef, unknown> = z
  .object({
    preset: optionalNormalizedEnum(WORK_SESSION_PRESETS),
    complexity: optionalNormalizedEnum(TASK_COMPLEXITIES),
    requireWorktree: z.boolean(),
    suggestedTitle: optionalNormalizedString(80),
    confidence: ConfidenceSchema,
    rationale: z.string().trim().min(1).max(240),
    signals: optionalSignalsSchema,
  })
  .transform((v): MainOffloadDecision => ({
    ...(v.preset ? { preset: v.preset } : {}),
    ...(v.complexity ? { complexity: v.complexity } : {}),
    requireWorktree: v.requireWorktree,
    ...(v.suggestedTitle ? { suggestedTitle: v.suggestedTitle } : {}),
    confidence: v.confidence,
    rationale: v.rationale,
    ...(v.signals && v.signals.length > 0 ? { signals: v.signals } : {}),
  }));

const DangerGuardSchema: z.ZodType<DangerGuardDecision, z.ZodTypeDef, unknown> = z
  .object({
    dangerous: z.boolean(),
    category: optionalNormalizedEnum(DANGEROUS_ACTION_CATEGORIES),
    reason: z.string().trim().min(1).max(200),
    confidence: ConfidenceSchema,
    signals: optionalSignalsSchema,
  })
  .transform((v): DangerGuardDecision => ({
    dangerous: v.dangerous,
    ...(v.category ? { category: v.category } : {}),
    reason: v.reason,
    confidence: v.confidence,
    ...(v.signals && v.signals.length > 0 ? { signals: v.signals } : {}),
  }));

export function sanitizeGeneratedSessionTitle(raw: string, maxLen = 48): string | undefined {
  let text = raw
    .replace(/^```(?:json|text|markdown)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .replace(/\r?\n/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text) return undefined;
  text = text.replace(/^(?:标题|任务标题|title|session\s*title)\s*[:：]\s*/iu, '').trim();
  while (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('“') && text.endsWith('”')) ||
    (text.startsWith('《') && text.endsWith('》')) ||
    (text.startsWith('`') && text.endsWith('`'))
  ) {
    text = text.slice(1, -1).trim();
  }
  text = text.replace(/[。！!；;，,]+$/u, '').trim();
  if (!text || NULLISH_PLACEHOLDER_RE.test(text)) return undefined;
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

const SessionTitleSchema: z.ZodType<SessionTitleDecision, z.ZodTypeDef, unknown> = z
  .object({
    title: z.preprocess(
      (val) => (typeof val === 'string' ? (sanitizeGeneratedSessionTitle(val) ?? '') : ''),
      z.string().min(1).max(48),
    ),
    confidence: ConfidenceSchema.default('high'),
    rationale: optionalNormalizedString(160),
    signals: optionalSignalsSchema,
  })
  .transform((v): SessionTitleDecision => ({
    title: v.title,
    confidence: v.confidence,
    rationale: v.rationale || '基于任务目标提炼简洁标题',
    ...(v.signals && v.signals.length > 0 ? { signals: v.signals } : {}),
  }));

const KnowledgeQuerySchema: z.ZodType<KnowledgeQueryDecision, z.ZodTypeDef, unknown> = z
  .object({
    shouldRetrieve: z.boolean(),
    queries: z.preprocess(
      (val) => {
        if (!Array.isArray(val)) return [];
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of val) {
          if (typeof item !== 'string') continue;
          const cleaned = item.replace(/\s+/gu, ' ').trim().slice(0, 80);
          if (!cleaned || NULLISH_PLACEHOLDER_RE.test(cleaned)) continue;
          const key = cleaned.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(cleaned);
          if (out.length >= 3) break;
        }
        return out;
      },
      z.array(z.string()).max(3),
    ),
    confidence: ConfidenceSchema.default('medium'),
    rationale: optionalNormalizedString(200),
    signals: optionalSignalsSchema,
  })
  .transform((v): KnowledgeQueryDecision => ({
    shouldRetrieve: v.shouldRetrieve && v.queries.length > 0,
    queries: v.shouldRetrieve ? v.queries : [],
    confidence: v.confidence,
    rationale: v.rationale || (v.shouldRetrieve ? '提炼知识检索关键词' : '当前任务无需额外知识检索'),
    ...(v.signals && v.signals.length > 0 ? { signals: v.signals } : {}),
  }));

const TaskHealthSchema: z.ZodType<TaskHealthDecision, z.ZodTypeDef, unknown> = z
  .object({
    verdict: z.enum(['working', 'waiting_input', 'stuck']),
    confidence: ConfidenceSchema.default('medium'),
    reason: z.string().trim().min(1).max(160),
    suggestion: optionalNormalizedString(120),
  })
  .transform((v): TaskHealthDecision => ({
    verdict: v.verdict,
    confidence: v.confidence,
    reason: v.reason,
    suggestion:
      v.suggestion ||
      (v.verdict === 'working'
        ? '建议继续等待'
        : v.verdict === 'waiting_input'
          ? '按 p 暂停清理子进程后改用 --yes/-y 续跑'
          : '建议人工查看，必要时按 p 暂停或 x 取消'),
  }));

const HandoffDispositionSchema = z.union([
  z.string().trim().min(1).transform((action) => ({ action: action.slice(0, 320) })),
  z
    .object({
      target: z.string().trim().optional(),
      tag: z.string().trim().optional(),
      stance: z.string().trim().optional(),
      action: z.string().trim().min(1),
      reason: z.string().trim().optional(),
    })
    .transform((rec) => {
      const rawTag = rec.tag || rec.stance;
      const cleanTag = rawTag
        ? rawTag.replace(/^[\[【（(]+|[\]】）)]+$/gu, '').trim().slice(0, 16)
        : undefined;
      return {
        ...(rec.target ? { target: rec.target.slice(0, 90) } : {}),
        ...(cleanTag ? { tag: cleanTag } : {}),
        action: rec.action.slice(0, 320),
        ...(rec.reason ? { reason: rec.reason.slice(0, 200) } : {}),
      };
    }),
]);

const HandoffQuickActionSchema = z
  .object({
    label: z.string().trim().min(1),
    prompt: z.string().trim().min(1),
    description: z.string().trim().optional(),
    recommended: z.boolean().optional(),
  })
  .transform((a) => ({
    label: a.label,
    prompt: a.prompt,
    ...(a.description ? { description: a.description } : {}),
    ...(a.recommended === true ? { recommended: true } : {}),
  }));

const HandoffDeliverableSchema = z.union([
  z
    .string()
    .trim()
    .min(1)
    .transform((raw): HandoffDistillDeliverable | null => {
      const extracted = extractDeliverablesFromText(raw, { maxItems: 1 });
      return extracted[0] ?? null;
    }),
  z
    .object({
      label: z.string().trim().optional(),
      title: z.string().trim().optional(),
      name: z.string().trim().optional(),
      repo: z.string().trim().optional(),
      url: z.string().trim().optional(),
      href: z.string().trim().optional(),
      link: z.string().trim().optional(),
      kind: optionalNormalizedEnum(HANDOFF_DELIVERABLE_KINDS),
      type: optionalNormalizedEnum(HANDOFF_DELIVERABLE_KINDS),
      detail: z.string().trim().optional(),
      status: z.string().trim().optional(),
      description: z.string().trim().optional(),
    })
    .transform((rec): HandoffDistillDeliverable | null => {
      const rawUrl = rec.url || rec.href || rec.link || '';
      const combined = rawUrl || rec.label || rec.title || rec.name || '';
      const extracted = extractDeliverablesFromText(combined, { maxItems: 1 })[0];
      if (!extracted) return null;
      const explicitLabel = rec.label || rec.title || rec.name;
      const label =
        explicitLabel && !/^https?:\/\//iu.test(explicitLabel)
          ? rec.repo && !explicitLabel.toLowerCase().includes(rec.repo.toLowerCase())
            ? `${rec.repo} ${explicitLabel}`.slice(0, 72)
            : explicitLabel.slice(0, 72)
          : extracted.label;
      const kind = rec.kind ?? rec.type ?? extracted.kind;
      const detail = (rec.detail || rec.status || rec.description)?.trim();
      return {
        label,
        url: extracted.url,
        ...(kind ? { kind } : {}),
        ...(detail ? { detail: detail.slice(0, 120) } : {}),
      };
    }),
]);

const HandoffDistillSchema: z.ZodType<HandoffDistillDecision, z.ZodTypeDef, unknown> = z
  .object({
    headline: z.string().trim().min(1),
    conclusion: z.string().trim().optional(),
    deliverables: z.array(z.unknown()).optional(),
    dispositions: z.array(z.unknown()).optional(),
    outputs: z.union([z.array(z.string()), z.string()]).optional(),
    usage: z.union([z.array(z.string()), z.string()]).optional(),
    nextStep: z.string().optional(),
    quickActions: z.array(z.unknown()).optional(),
    confidence: ConfidenceSchema.optional(),
  })
  .transform((v): HandoffDistillDecision => {
    const deliverables = (v.deliverables ?? [])
      .map((item) => HandoffDeliverableSchema.safeParse(item))
      .filter((r): r is { success: true; data: HandoffDistillDeliverable } => r.success && r.data !== null)
      .map((r) => r.data)
      .slice(0, 16);

    const dispositions = (v.dispositions ?? [])
      .map((item) => HandoffDispositionSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data)
      .slice(0, 10);

    const outputs = (
      Array.isArray(v.outputs)
        ? v.outputs
        : typeof v.outputs === 'string' && v.outputs.trim()
          ? [v.outputs]
          : []
    )
      .map((o) => o.trim())
      .filter(Boolean)
      .slice(0, 10);

    const usage = (
      Array.isArray(v.usage)
        ? v.usage
        : typeof v.usage === 'string' && v.usage.trim()
          ? [v.usage]
          : []
    )
      .map((u) => u.trim())
      .filter((u) => u.length > 0 && !NULLISH_PLACEHOLDER_RE.test(u))
      .slice(0, 8);

    const quickActions = (v.quickActions ?? [])
      .map((item) => HandoffQuickActionSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data)
      .slice(0, 8);

    const nextStep = v.nextStep?.trim() ? v.nextStep.trim().slice(0, 500) : undefined;
    return {
      headline: v.headline.slice(0, 110),
      conclusion: (v.conclusion ?? '').slice(0, 800),
      ...(deliverables.length > 0 ? { deliverables } : {}),
      ...(dispositions.length > 0 ? { dispositions } : {}),
      ...(outputs.length > 0 ? { outputs } : {}),
      ...(usage.length > 0 ? { usage } : {}),
      ...(nextStep ? { nextStep } : {}),
      ...(quickActions.length > 0 ? { quickActions } : {}),
      confidence: v.confidence ?? 'high',
    };
  });

function clipInline(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Unified structured Decision engine for `orc`.
 *
 * Supports:
 * - Dedicated Decision LLM (`native`/`pi`/preset/ACP binding) OR inherited default agent (`mode: 'inherit'` / `'auto'`)
 * - Deterministic Fast-Path → Structured Zod-validated LLM Decision → Conservative Fallback
 * - Confidence gating & scenario-specific safety invariants (e.g. DangerGuard tighten-only)
 * - Persistent SQLite audit trail (`decision_logs`) with implicit/explicit accuracy feedback
 */
const ACP_KEEP_ALIVE_MAX_TURNS = 20;
const ACP_KEEP_ALIVE_IDLE_MS = 5 * 60_000;
const ACP_KEEP_ALIVE_MAX_SLOTS = 2;
const DANGER_GUARD_CACHE_MAX_ENTRIES = 256;
const DANGER_GUARD_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_ACP_HANDOFF_DISTILL_TIMEOUT_MS = 35_000;
const DEFAULT_NON_ACP_HANDOFF_DISTILL_TIMEOUT_MS = 20_000;
const DEFAULT_NON_ACP_LAUNCH_CLASSIFY_TIMEOUT_MS = 2_000;
const DEFAULT_LAUNCH_CLASSIFY_MAX_TOKENS = 256;
const DEFAULT_DANGER_GUARD_MAX_TOKENS = 256;
const SCENARIO_TIMEOUT_CIRCUIT_THRESHOLD = 2;
const TIMEOUT_CIRCUIT_SCENARIOS: ReadonlySet<DecisionScenario> = new Set([
  'main_route',
  'danger_guard',
]);
const DECISION_CIRCUIT_COOLDOWN_MS = 5 * 60_000;
const DECISION_PROMPT_BODY_MAX_CHARS = 5_000;
const DECISION_INVALID_OUTPUT_RAW_TEXT_MAX_CHARS = 400;

interface DecisionCircuitEntry {
  readonly errorKind: string;
  readonly message: string;
  readonly openedAt: number;
  readonly openUntil: number;
}

const HTTP_401_RE =
  /(?:\b(?:http|status(?:\s*code)?|error|code)\s*[:=]?\s*401\b|\b401\s+unauthorized\b|^\s*401\b|\(401\))/iu;
const HTTP_403_RE =
  /(?:\b(?:http|status(?:\s*code)?|error|code)\s*[:=]?\s*403\b|\b403\s+forbidden\b|^\s*403\b|\(403\))/iu;
const HTTP_402_RE =
  /(?:\b(?:http|status(?:\s*code)?|error|code)\s*[:=]?\s*402\b|\b402\s+payment\s+required\b|^\s*402\b|\(402\))/iu;
const INVALID_AUTH_RE =
  /(?:invalid[\s_-]*api[\s_-]*key|incorrect[\s_-]*api[\s_-]*key|api[\s_-]*key[\s_-]*(?:expired|invalid|revoked|missing|disabled)|authentication[\s_-]*(?:error|failed)|invalid[\s_-]*(?:token|credentials|auth)|account[\s_-]*(?:suspended|deactivated|disabled)|unauthorized|鉴权失败|认证失败|密钥无效|无效的?\s*api\s*key)/iu;
const INSUFFICIENT_QUOTA_RE =
  /(?:insufficient[\s_-]*(?:quota|balance|credit|credits|funds)|exceeded[\s_-]*(?:your\s+)?(?:current\s+)?quota|billing[\s_-]*(?:hard[\s_-]*limit|not[\s_-]*active|disabled|error)|credit[\s_-]*balance[\s_-]*(?:is\s+)?too[\s_-]*low|quota[\s_-]*(?:exceeded|exhausted)|payment[\s_-]*required|额度不足|余额不足|配额不足|配额已用完|账户欠费|套餐已用完)/iu;

/**
 * Classifies permanent auth/billing errors (HTTP 401/403/402, invalid API key, insufficient quota)
 * that warrant short-term target circuit breaking. Returns undefined for transient errors
 * (timeouts, 429 rate limits, 5xx, network blips).
 */
export function classifyPermanentDecisionError(err: unknown): string | undefined {
  const messages: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur !== undefined && cur !== null; depth += 1) {
    if (typeof cur === 'string') {
      messages.push(cur);
      break;
    }
    if (typeof cur === 'object') {
      const rec = cur as Record<string, unknown>;
      const status =
        typeof rec['status'] === 'number'
          ? rec['status']
          : typeof rec['statusCode'] === 'number'
            ? rec['statusCode']
            : undefined;
      if (status === 401) return 'http_401';
      if (status === 403) return 'http_403';
      if (status === 402) return 'insufficient_quota';
      if (typeof rec['message'] === 'string' && rec['message'].trim()) {
        messages.push(rec['message']);
      }
      if (typeof rec['code'] === 'string' && rec['code'].trim()) {
        messages.push(rec['code']);
      }
      cur = rec['cause'];
      continue;
    }
    messages.push(String(cur));
    break;
  }

  const combined = messages.join(' | ');
  if (!combined.trim()) return undefined;
  if (HTTP_401_RE.test(combined)) return 'http_401';
  if (HTTP_403_RE.test(combined)) return 'http_403';
  if (HTTP_402_RE.test(combined) || INSUFFICIENT_QUOTA_RE.test(combined)) {
    return 'insufficient_quota';
  }
  if (INVALID_AUTH_RE.test(combined)) return 'invalid_api_key';
  return undefined;
}

const RATE_LIMIT_QUOTA_RE =
  /(?:\b429\b.*(?:quota|credit|credits|balance|billing|plan|limit[\s_-]*(?:exceeded|reached|exhausted)|exhausted|insufficient)|(?:quota|credit|credits|balance|billing|usage[\s_-]*limit|monthly[\s_-]*limit|daily[\s_-]*limit|spending[\s_-]*limit)[\s\S]{0,60}(?:429|exceeded|exhausted|reached|depleted)|resource[\s_-]*exhausted.*(?:quota|credit|billing|limit)|(?:配额|额度|余额|用量|套餐).*(?:用完|耗尽|超限|上限|不足))/iu;

const MODEL_OR_PROVIDER_UNRECOVERABLE_RE =
  /(?:model(?:[\s_-]+['"`]?[a-z0-9_.:/-]+['"`]?)?[\s_-]+(?:is[\s_-]+)?(?:not[\s_-]*found|does[\s_-]*not[\s_-]*exist|unavailable|unsupported|invalid)|does[\s_-]*not[\s_-]*exist|unknown[\s_-]*model|unsupported[\s_-]*model|invalid[\s_-]*model|no[\s_-]*such[\s_-]*model|insufficient[\s_-]*permissions?|access[\s_-]*denied|not[\s_-]*authorized|forbidden|provider(?:[\s_-]+['"`]?[a-z0-9_.:/-]+['"`]?)?[\s_-]+(?:is[\s_-]+)?(?:disabled|not[\s_-]*found|not[\s_-]*permitted|unavailable|removed)|acp[\s_-]*agent(?:[\s_-]+['"`]?[a-z0-9_.:/-]+['"`]?)?[\s_-]+(?:is[\s_-]+)?(?:disabled|not[\s_-]*found|not[\s_-]*permitted|unavailable|removed)|missing[\s_-]*api[\s_-]*key|no[\s_-]*api[\s_-]*key|模型不存在|无权访问|权限不足|模型不可用)/iu;

const LOCAL_PERMISSION_DENIAL_RE =
  /(?:workspace\s+write\s+gate|permission\s+policy|readonly[\s_-]*only|user_denied|approval_wait_timeout|non_interactive_ask_denied|EACCES|EPERM)/iu;

/**
 * Classifies role execution errors that warrant immediate candidate failover:
 * - `'quota_exhausted'`: HTTP 402, insufficient quota/balance/credit, or 429 quota exhaustion.
 * - `'unrecoverable_error'`: HTTP 401/403, invalid API key, auth/permission failure,
 *   model-not-found, or disabled/unavailable provider errors.
 * Returns `undefined` for transient errors (plain 429 rate limits, 5xx, timeouts, network errors,
 * or local workspace permission denials) so the active candidate retries normally first.
 */
export function classifyRoleFailoverError(
  err: unknown,
): Exclude<RoleFailoverReason, 'retry_exhausted'> | undefined {
  const messages: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur !== undefined && cur !== null; depth += 1) {
    if (typeof cur === 'string') {
      messages.push(cur);
      break;
    }
    if (typeof cur === 'object') {
      const rec = cur as Record<string, unknown>;
      const status =
        typeof rec['status'] === 'number'
          ? rec['status']
          : typeof rec['statusCode'] === 'number'
            ? rec['statusCode']
            : undefined;
      if (status === 402) return 'quota_exhausted';
      if (status === 401 || status === 403) return 'unrecoverable_error';
      if (typeof rec['message'] === 'string' && rec['message'].trim()) {
        messages.push(rec['message']);
      }
      if (typeof rec['code'] === 'string' && rec['code'].trim()) {
        messages.push(rec['code']);
      }
      cur = rec['cause'];
      continue;
    }
    messages.push(String(cur));
    break;
  }

  const combined = messages.join(' | ');
  if (!combined.trim()) return undefined;
  if (
    HTTP_402_RE.test(combined) ||
    INSUFFICIENT_QUOTA_RE.test(combined) ||
    RATE_LIMIT_QUOTA_RE.test(combined)
  ) {
    return 'quota_exhausted';
  }
  if (LOCAL_PERMISSION_DENIAL_RE.test(combined)) {
    return undefined;
  }
  if (
    HTTP_401_RE.test(combined) ||
    HTTP_403_RE.test(combined) ||
    INVALID_AUTH_RE.test(combined) ||
    MODEL_OR_PROVIDER_UNRECOVERABLE_RE.test(combined)
  ) {
    return 'unrecoverable_error';
  }
  return undefined;
}

export function clipDecisionPromptBody(
  body: string,
  maxChars = DECISION_PROMPT_BODY_MAX_CHARS,
): string {
  return clipPreservingDeliverablesAndUsage(body, maxChars);
}

interface WarmAcpDecisionSlot {
  readonly key: string;
  readonly sessionId: string;
  turns: number;
  inFlight: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface DangerGuardCacheEntry {
  readonly result: DangerGuardDecision;
  readonly confidence: DecisionConfidence;
  readonly rationale: string;
  readonly signals?: readonly string[];
  readonly expiresAt: number;
}

export interface DangerGuardCacheScope {
  readonly domainSlug?: string;
  readonly mode?: string;
  readonly minConfidence?: string;
  readonly bindingKey?: string;
  readonly safeHttpGetHosts?: readonly string[];
}

export function normalizeDangerGuardCacheKey(
  toolName: string,
  commandText: string,
  scope?: DangerGuardCacheScope,
): string {
  const normalizedTool = toolName.trim().toLowerCase();
  const normalizedCmd = commandText.trim().replace(/\s+/gu, ' ');
  const parts: string[] = [normalizedTool, normalizedCmd];
  if (scope) {
    const hostsPart = scope.safeHttpGetHosts
      ? [...scope.safeHttpGetHosts].map((h) => h.trim().toLowerCase()).sort().join(',')
      : '';
    parts.push(
      scope.domainSlug?.trim().toLowerCase() ?? '',
      scope.mode?.trim().toLowerCase() ?? '',
      scope.minConfidence?.trim().toLowerCase() ?? '',
      scope.bindingKey?.trim() ?? '',
      hostsPart,
    );
  }
  return crypto
    .createHash('sha256')
    .update(parts.join('\0'), 'utf8')
    .digest('hex');
}

export class DecisionService {
  private readonly defaultTimeoutMs: number | undefined;
  private readonly circuitCooldownMs: number;
  private issueLog: IssueLogService | undefined;
  private roles: RoleService | undefined;
  private prompts: PromptService | undefined;
  private readonly warmAcpSlots = new Map<string, WarmAcpDecisionSlot[]>();
  private readonly dangerGuardCache = new Map<string, DangerGuardCacheEntry>();
  private readonly circuitBreakers = new Map<string, DecisionCircuitEntry>();
  private readonly scenarioTimeoutStreaks = new Map<string, number>();
  private readonly scenarioTimeoutCircuits = new Map<string, DecisionCircuitEntry>();
  private warmAcpSeq = 0;

  constructor(
    private readonly store: SqliteStore,
    private readonly domains: DomainService,
    private readonly agents: AgentService,
    private readonly bridge: AgentExecutionPort,
    options: DecisionServiceOptions = {},
  ) {
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.circuitCooldownMs = Math.max(
      1_000,
      options.circuitCooldownMs ?? DECISION_CIRCUIT_COOLDOWN_MS,
    );
    this.issueLog = options.issueLog;
    this.roles = options.roles;
    this.prompts = options.prompts;
  }

  setIssueLog(issueLog: IssueLogService): void {
    this.issueLog = issueLog;
  }

  setRoleService(roles: RoleService): void {
    this.roles = roles;
  }

  clearDangerGuardCache(): void {
    this.dangerGuardCache.clear();
  }

  getDangerGuardCacheSize(): number {
    return this.dangerGuardCache.size;
  }

  clearCircuitBreakers(): void {
    this.circuitBreakers.clear();
    this.scenarioTimeoutStreaks.clear();
    this.scenarioTimeoutCircuits.clear();
  }

  private buildCircuitTargetKey(target: ResolvedDecisionTarget): string {
    const b = target.resolved.binding;
    const provider = target.resolved.provider;
    const credFingerprint = provider
      ? crypto
          .createHash('sha256')
          .update(
            `${provider.baseUrl}\0${provider.apiKeyEnv ?? ''}\0${provider.secretRef ?? ''}\0${provider.updatedAt}`,
            'utf8',
          )
          .digest('hex')
          .slice(0, 12)
      : '';
    return [
      b.harnessKind,
      b.providerId ?? b.acpAgentId ?? '',
      target.model ?? b.model ?? '',
      credFingerprint,
    ].join('::');
  }

  private getOpenCircuit(targetKey: string): DecisionCircuitEntry | undefined {
    const entry = this.circuitBreakers.get(targetKey);
    if (!entry) return undefined;
    if (Date.now() >= entry.openUntil) {
      this.circuitBreakers.delete(targetKey);
      return undefined;
    }
    return entry;
  }

  private openCircuit(targetKey: string, errorKind: string, message: string): DecisionCircuitEntry {
    const now = Date.now();
    const entry: DecisionCircuitEntry = {
      errorKind,
      message: clipInline(message, 120),
      openedAt: now,
      openUntil: now + this.circuitCooldownMs,
    };
    this.circuitBreakers.set(targetKey, entry);
    return entry;
  }

  private buildScenarioTimeoutCircuitKey(targetKey: string, scenario: DecisionScenario): string {
    return `${targetKey}::${scenario}`;
  }

  private getOpenScenarioTimeoutCircuit(
    targetKey: string,
    scenario: DecisionScenario,
  ): DecisionCircuitEntry | undefined {
    const key = this.buildScenarioTimeoutCircuitKey(targetKey, scenario);
    const entry = this.scenarioTimeoutCircuits.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.openUntil) {
      this.scenarioTimeoutCircuits.delete(key);
      this.scenarioTimeoutStreaks.delete(key);
      return undefined;
    }
    return entry;
  }

  private recordScenarioTimeout(
    targetKey: string,
    scenario: DecisionScenario,
    timeoutMs: number,
  ): DecisionCircuitEntry | undefined {
    const key = this.buildScenarioTimeoutCircuitKey(targetKey, scenario);
    const nextStreak = (this.scenarioTimeoutStreaks.get(key) ?? 0) + 1;
    if (nextStreak < SCENARIO_TIMEOUT_CIRCUIT_THRESHOLD) {
      this.scenarioTimeoutStreaks.set(key, nextStreak);
      return undefined;
    }
    this.scenarioTimeoutStreaks.delete(key);
    const now = Date.now();
    const entry: DecisionCircuitEntry = {
      errorKind: 'consecutive_timeout',
      message: `${scenario} timed out ${nextStreak} times consecutively (${timeoutMs}ms)`,
      openedAt: now,
      openUntil: now + this.circuitCooldownMs,
    };
    this.scenarioTimeoutCircuits.set(key, entry);
    return entry;
  }

  private resetScenarioTimeoutState(targetKey: string, scenario: DecisionScenario): void {
    const key = this.buildScenarioTimeoutCircuitKey(targetKey, scenario);
    this.scenarioTimeoutStreaks.delete(key);
    this.scenarioTimeoutCircuits.delete(key);
  }

  private getCachedDangerGuard(cacheKey: string): DangerGuardCacheEntry | undefined {
    const entry = this.dangerGuardCache.get(cacheKey);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.dangerGuardCache.delete(cacheKey);
      return undefined;
    }
    this.dangerGuardCache.delete(cacheKey);
    this.dangerGuardCache.set(cacheKey, entry);
    return entry;
  }

  private setCachedDangerGuard(cacheKey: string, entry: DangerGuardCacheEntry): void {
    if (this.dangerGuardCache.has(cacheKey)) {
      this.dangerGuardCache.delete(cacheKey);
    } else if (this.dangerGuardCache.size >= DANGER_GUARD_CACHE_MAX_ENTRIES) {
      const oldestKey = this.dangerGuardCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.dangerGuardCache.delete(oldestKey);
      }
    }
    this.dangerGuardCache.set(cacheKey, entry);
  }

  /**
   * Releases all warm keep-alive ACP decision sessions cleanly (called on OrcApp.close()).
   */
  async close(): Promise<void> {
    const slots: WarmAcpDecisionSlot[] = [];
    for (const bucket of this.warmAcpSlots.values()) {
      slots.push(...bucket);
    }
    this.warmAcpSlots.clear();
    this.circuitBreakers.clear();
    this.scenarioTimeoutStreaks.clear();
    this.scenarioTimeoutCircuits.clear();
    for (const slot of slots) {
      if (slot.idleTimer) clearTimeout(slot.idleTimer);
    }
    await Promise.all(
      slots.map((slot) => this.bridge.closeSession(slot.sessionId).catch(() => {})),
    );
  }

  private removeWarmAcpSlot(slot: WarmAcpDecisionSlot): boolean {
    const bucket = this.warmAcpSlots.get(slot.key);
    if (!bucket) return false;
    const idx = bucket.indexOf(slot);
    if (idx === -1) return false;
    bucket.splice(idx, 1);
    if (bucket.length === 0) {
      this.warmAcpSlots.delete(slot.key);
    }
    return true;
  }

  private scheduleWarmAcpIdleEvict(slot: WarmAcpDecisionSlot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    const timer = setTimeout(() => {
      if (!slot.inFlight && this.removeWarmAcpSlot(slot)) {
        void this.bridge.closeSession(slot.sessionId).catch(() => {});
      }
    }, ACP_KEEP_ALIVE_IDLE_MS);
    timer.unref?.();
    slot.idleTimer = timer;
  }

  private acquireAcpSession(
    acpAgentId: string,
    model: string | undefined,
    cwd: string,
    scenario: DecisionScenario,
  ): {
    readonly sessionId: string;
    readonly reused: boolean;
    readonly slot?: WarmAcpDecisionSlot;
  } {
    const key = `${acpAgentId}::${model ?? ''}::${cwd}`;
    const bucket = this.warmAcpSlots.get(key) ?? [];
    const idleSlot = bucket.find((s) => !s.inFlight);
    if (idleSlot) {
      if (idleSlot.idleTimer) {
        clearTimeout(idleSlot.idleTimer);
        delete idleSlot.idleTimer;
      }
      idleSlot.inFlight = true;
      return { sessionId: idleSlot.sessionId, reused: idleSlot.turns > 0, slot: idleSlot };
    }

    if (bucket.length < ACP_KEEP_ALIVE_MAX_SLOTS) {
      this.warmAcpSeq += 1;
      const slot: WarmAcpDecisionSlot = {
        key,
        sessionId: `dec_acp_${acpAgentId}_${this.warmAcpSeq}_${Date.now().toString(36)}`,
        turns: 0,
        inFlight: true,
      };
      bucket.push(slot);
      this.warmAcpSlots.set(key, bucket);
      return { sessionId: slot.sessionId, reused: false, slot };
    }

    // All warm slots for this ACP target are busy -> use isolated ephemeral session
    return {
      sessionId: `dec_${scenario}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      reused: false,
    };
  }

  private async releaseAcpSession(
    acquired: { readonly sessionId: string; readonly slot?: WarmAcpDecisionSlot },
    invalidate: boolean,
  ): Promise<void> {
    const slot = acquired.slot;
    if (!slot) {
      await this.bridge.closeSession(acquired.sessionId).catch(() => {});
      return;
    }
    slot.inFlight = false;
    slot.turns += 1;
    if (invalidate || slot.turns >= ACP_KEEP_ALIVE_MAX_TURNS) {
      if (slot.idleTimer) clearTimeout(slot.idleTimer);
      this.removeWarmAcpSlot(slot);
      await this.bridge.closeSession(slot.sessionId).catch(() => {});
      return;
    }
    this.scheduleWarmAcpIdleEvict(slot);
  }

  // ---- Configuration ----

  getConfig(): DecisionConfig {
    const raw = this.store.getSetting<unknown>(DECISION_CONFIG_KEY);
    return normalizeDecisionConfig(raw);
  }

  private resolveDomainForContext(
    ctx?: Pick<DecisionExecutionContext, 'domainId' | 'domainSlug'>,
  ): Domain {
    if (ctx?.domainId) {
      const byId = this.store.getDomainById(ctx.domainId);
      if (byId) return byId;
    }
    return this.domains.resolve(ctx?.domainSlug);
  }

  getEffectiveConfig(domainOrSlug?: Domain | string): DecisionConfig {
    const base = this.getConfig();
    let domain: Domain | undefined;
    if (typeof domainOrSlug === 'object' && domainOrSlug !== null) {
      domain = this.domains.getById(domainOrSlug.id) ?? domainOrSlug;
    } else if (typeof domainOrSlug === 'string' && domainOrSlug.trim()) {
      domain = this.domains.get(domainOrSlug) ?? this.domains.resolve(domainOrSlug);
    } else {
      domain = this.domains.getActive();
    }
    const override = domain?.policy?.decision;
    if (!override) return base;

    const suppressGlobalBinding =
      !override.binding && (override.mode === 'auto' || override.mode === 'inherit');
    const mergedBinding = suppressGlobalBinding ? undefined : (override.binding ?? base.binding);
    const rawMode = override.mode ?? base.mode;
    const mode: DecisionMode = rawMode === 'dedicated' && !mergedBinding ? 'auto' : rawMode;
    const mergedScenarioTimeouts: Partial<Record<DecisionScenario, number>> = {
      ...(base.scenarioTimeouts ?? {}),
      ...(override.scenarioTimeouts ?? {}),
    };

    const { binding: _baseBinding, ...baseWithoutBinding } = base;
    return normalizeDecisionConfig({
      ...baseWithoutBinding,
      ...(override.enabled !== undefined ? { enabled: override.enabled } : {}),
      mode,
      ...(mergedBinding ? { binding: mergedBinding } : {}),
      ...(override.reasoningEffort !== undefined
        ? { reasoningEffort: override.reasoningEffort }
        : {}),
      ...(override.timeoutMs !== undefined ? { timeoutMs: override.timeoutMs } : {}),
      ...(override.minConfidence !== undefined ? { minConfidence: override.minConfidence } : {}),
      ...(override.auditEnabled !== undefined ? { auditEnabled: override.auditEnabled } : {}),
      scenarios: {
        ...base.scenarios,
        ...(override.scenarios ?? {}),
      },
      safeHttpGetHosts: override.safeHttpGetHosts ?? base.safeHttpGetHosts ?? [],
      scenarioTimeouts: mergedScenarioTimeouts,
    });
  }

  updateScopedConfig(
    patch: Omit<DecisionConfigPatch, 'safeHttpGetHosts' | 'scenarioTimeouts'> & {
      readonly safeHttpGetHosts?: readonly string[] | null;
      readonly scenarioTimeouts?: Partial<Record<DecisionScenario, number | null>> | null;
    },
    scopeOpts?: MutationScopeOptions,
  ): {
    readonly scope: MutationScope;
    readonly config: DecisionConfig;
    readonly domain?: Domain;
  } {
    const scope = resolveMutationScope(this.domains, scopeOpts);

    if (scope.kind === 'domain') {
      const domain = scope.domain;
      const effective = this.getEffectiveConfig(domain);
      const nextBinding =
        patch.binding === null
          ? undefined
          : patch.binding !== undefined
            ? stripBindingPermission(patch.binding)
            : effective.binding;

      let nextMode: DecisionMode | undefined = patch.mode;
      if (patch.binding && patch.mode === undefined) {
        nextMode = 'dedicated';
      } else if (
        patch.binding === null &&
        patch.mode === undefined &&
        effective.mode === 'dedicated'
      ) {
        nextMode = 'auto';
      }
      const effectiveMode = nextMode ?? effective.mode;
      if (effectiveMode === 'dedicated' && !nextBinding) {
        throw new Error(
          "Decision mode 'dedicated' requires an explicit binding (e.g. `$decision agent native:provider@model`).",
        );
      }

      const decisionPatch: Record<string, unknown> = {};
      if (patch.enabled !== undefined) decisionPatch['enabled'] = patch.enabled;
      if (nextMode !== undefined) decisionPatch['mode'] = nextMode;
      if (patch.binding === null) {
        decisionPatch['binding'] = null;
      } else if (patch.binding !== undefined) {
        decisionPatch['binding'] = stripBindingPermission(patch.binding);
      }
      if (patch.reasoningEffort !== undefined) {
        decisionPatch['reasoningEffort'] = patch.reasoningEffort;
      }
      if (patch.timeoutMs !== undefined) {
        decisionPatch['timeoutMs'] = clampDecisionTimeoutMs(patch.timeoutMs);
      }
      if (patch.minConfidence !== undefined) {
        decisionPatch['minConfidence'] = patch.minConfidence;
      }
      if (patch.auditEnabled !== undefined) {
        decisionPatch['auditEnabled'] = patch.auditEnabled;
      }
      if (patch.scenarios !== undefined) {
        decisionPatch['scenarios'] = patch.scenarios;
      }
      if (patch.safeHttpGetHosts === null) {
        decisionPatch['safeHttpGetHosts'] = [];
      } else if (patch.safeHttpGetHosts !== undefined) {
        decisionPatch['safeHttpGetHosts'] = normalizeSafeHttpGetHosts(patch.safeHttpGetHosts);
      }
      if (patch.scenarioTimeouts === null) {
        decisionPatch['scenarioTimeouts'] = null;
      } else if (patch.scenarioTimeouts !== undefined) {
        const timeoutPatch: Partial<Record<DecisionScenario, number | null>> = {};
        for (const key of DECISION_SCENARIOS) {
          if (!Object.prototype.hasOwnProperty.call(patch.scenarioTimeouts, key)) continue;
          const rawVal = patch.scenarioTimeouts[key];
          if (rawVal === null || rawVal === undefined || !Number.isFinite(rawVal) || rawVal <= 0) {
            timeoutPatch[key] = null;
          } else {
            timeoutPatch[key] = clampDecisionTimeoutMs(rawVal);
          }
        }
        decisionPatch['scenarioTimeouts'] = timeoutPatch;
      }

      const policyPatch: Record<string, unknown> = {
        decision: decisionPatch as DomainDecisionPolicyPatch,
      };

      if (patch.binding !== undefined || patch.reasoningEffort !== undefined) {
        if (patch.binding === null) {
          policyPatch['roles'] = { decider: { binding: null } };
        } else {
          const baseBinding =
            patch.binding !== undefined
              ? stripBindingPermission(patch.binding)
              : domain.policy?.roles?.decider?.binding ?? domain.policy?.decision?.binding;
          if (baseBinding) {
            const syncedBinding: AgentBinding = {
              ...baseBinding,
              ...(patch.reasoningEffort !== undefined
                ? { reasoningEffort: patch.reasoningEffort }
                : {}),
            };
            policyPatch['roles'] = { decider: { binding: syncedBinding } };
          }
        }
      }

      const updatedDomain = this.domains.updatePolicy(
        domain.slug,
        policyPatch as DomainPolicyPatch,
      );

      if (
        patch.binding !== undefined ||
        patch.mode !== undefined ||
        patch.enabled !== undefined
      ) {
        this.circuitBreakers.clear();
        this.scenarioTimeoutStreaks.clear();
        this.scenarioTimeoutCircuits.clear();
      } else if (
        patch.reasoningEffort !== undefined ||
        patch.timeoutMs !== undefined ||
        patch.scenarioTimeouts !== undefined
      ) {
        this.scenarioTimeoutStreaks.clear();
        this.scenarioTimeoutCircuits.clear();
      }

      return {
        scope: { kind: 'domain', domain: updatedDomain },
        config: this.getEffectiveConfig(updatedDomain),
        domain: updatedDomain,
      };
    }

    const current = this.getConfig();
    const nextBinding =
      patch.binding === null
        ? undefined
        : patch.binding !== undefined
          ? stripBindingPermission(patch.binding)
          : current.binding;

    let nextMode: DecisionMode = patch.mode ?? current.mode;
    if (patch.binding && patch.mode === undefined) {
      nextMode = 'dedicated';
    } else if (patch.binding === null && patch.mode === undefined && current.mode === 'dedicated') {
      nextMode = 'auto';
    }
    if (nextMode === 'dedicated' && !nextBinding) {
      throw new Error(
        "Decision mode 'dedicated' requires an explicit binding (e.g. `$decision agent native:provider@model`).",
      );
    }

    const nextScenarios = {
      ...current.scenarios,
      ...(patch.scenarios ?? {}),
    };

    const nextSafeHttpGetHosts: readonly string[] =
      patch.safeHttpGetHosts === undefined
        ? (current.safeHttpGetHosts ?? [])
        : patch.safeHttpGetHosts === null
          ? []
          : normalizeSafeHttpGetHosts(patch.safeHttpGetHosts);

    let nextScenarioTimeouts: Partial<Record<DecisionScenario, number>>;
    if (patch.scenarioTimeouts === undefined) {
      nextScenarioTimeouts = normalizeScenarioTimeouts(current.scenarioTimeouts);
    } else if (patch.scenarioTimeouts === null) {
      nextScenarioTimeouts = {};
    } else {
      const merged: Partial<Record<DecisionScenario, number>> = {
        ...normalizeScenarioTimeouts(current.scenarioTimeouts),
      };
      for (const key of DECISION_SCENARIOS) {
        if (!Object.prototype.hasOwnProperty.call(patch.scenarioTimeouts, key)) continue;
        const rawVal = patch.scenarioTimeouts[key];
        if (rawVal === null || rawVal === undefined || !Number.isFinite(rawVal) || rawVal <= 0) {
          delete merged[key];
        } else {
          merged[key] = clampDecisionTimeoutMs(rawVal);
        }
      }
      nextScenarioTimeouts = normalizeScenarioTimeouts(merged);
    }

    const next: DecisionConfig = normalizeDecisionConfig({
      ...current,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      mode: nextMode,
      ...(nextBinding ? { binding: nextBinding } : {}),
      ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
      ...(patch.timeoutMs !== undefined ? { timeoutMs: clampDecisionTimeoutMs(patch.timeoutMs) } : {}),
      ...(patch.minConfidence !== undefined ? { minConfidence: patch.minConfidence } : {}),
      ...(patch.auditEnabled !== undefined ? { auditEnabled: patch.auditEnabled } : {}),
      scenarios: nextScenarios,
      safeHttpGetHosts: nextSafeHttpGetHosts,
      scenarioTimeouts: nextScenarioTimeouts,
    });

    this.store.setSetting(DECISION_CONFIG_KEY, next);
    if (this.roles && (patch.binding !== undefined || patch.reasoningEffort !== undefined)) {
      if (patch.binding === null) {
        this.roles.setRoleBinding('decider', null, { global: true, skipValidation: true });
      } else {
        const existingDecider = this.roles.getRoleProfile('decider');
        const baseBinding =
          patch.binding !== undefined
            ? stripBindingPermission(patch.binding)
            : existingDecider?.binding;
        if (baseBinding) {
          const syncedBinding: AgentBinding = {
            ...baseBinding,
            ...(patch.reasoningEffort !== undefined
              ? { reasoningEffort: patch.reasoningEffort }
              : {}),
          };
          this.roles.setRoleBinding('decider', syncedBinding, {
            global: true,
            skipValidation: true,
          });
        }
      }
    }
    if (
      patch.binding !== undefined ||
      patch.mode !== undefined ||
      patch.enabled !== undefined
    ) {
      this.circuitBreakers.clear();
      this.scenarioTimeoutStreaks.clear();
      this.scenarioTimeoutCircuits.clear();
    } else if (
      patch.reasoningEffort !== undefined ||
      patch.timeoutMs !== undefined ||
      patch.scenarioTimeouts !== undefined
    ) {
      this.scenarioTimeoutStreaks.clear();
      this.scenarioTimeoutCircuits.clear();
    }
    return { scope, config: next };
  }

  updateConfig(
    patch: Omit<DecisionConfigPatch, 'safeHttpGetHosts' | 'scenarioTimeouts'> & {
      readonly safeHttpGetHosts?: readonly string[] | null;
      readonly scenarioTimeouts?: Partial<Record<DecisionScenario, number | null>> | null;
    },
    scopeOpts?: MutationScopeOptions,
  ): DecisionConfig {
    return this.updateScopedConfig(patch, scopeOpts).config;
  }

  setAgentBinding(
    specOrMode: string,
    options?: { readonly domain?: Domain | string; readonly global?: boolean },
  ): DecisionConfig {
    const cleaned = specOrMode.trim();
    const lower = cleaned.toLowerCase();
    if (!cleaned) {
      throw new Error('Missing agent spec or mode (expected <spec|preset|inherit|auto>).');
    }
    const scope = resolveMutationScope(this.domains, options);
    const scopeOpts: MutationScopeOptions =
      scope.kind === 'domain' ? { domain: scope.domain } : { global: true };
    if (lower === 'inherit' || lower === 'default') {
      return this.updateConfig({ mode: 'inherit', binding: null }, scopeOpts);
    }
    if (lower === 'auto' || lower === 'clear' || lower === 'reset') {
      return this.updateConfig({ mode: 'auto', binding: null }, scopeOpts);
    }
    const resolved = this.agents.resolveBindingOrPresetSpec(cleaned, {
      ...(scope.kind === 'domain' ? { domain: scope.domain } : {}),
    });
    const validationDomain = scope.kind === 'domain' ? scope.domain : this.domains.getActive();
    // Validate that binding resolves cleanly against configured providers/ACP agents
    this.agents.resolveBinding({
      domain: validationDomain,
      overrideBinding: resolved.binding,
      permissionModeOverride: 'readonly',
    });
    return this.updateConfig(
      {
        mode: 'dedicated',
        binding: stripBindingPermission(resolved.binding),
      },
      scopeOpts,
    );
  }

  setScenarioEnabled(
    scenario: DecisionScenario,
    enabled: boolean,
    scopeOpts?: MutationScopeOptions,
  ): DecisionConfig {
    return this.updateConfig({ scenarios: { [scenario]: enabled } }, scopeOpts);
  }

  // ---- Target resolution ----

  resolveExecutionTarget(
    domain: Domain,
    sessionBinding?: AgentBinding,
    configOverride?: DecisionConfig,
    scenario: LlmScenarioId = 'main_route',
  ): {
    readonly target?: ResolvedDecisionTarget;
    readonly fallbackTargets?: readonly ResolvedDecisionTarget[];
    readonly unavailableReason?: string;
    readonly warning?: string;
  } {
    const config = configOverride ?? this.getEffectiveConfig(domain);

    const tryDedicated = (
      binding: AgentBinding,
      meta?: { readonly roleId?: string; readonly fromRoleService?: boolean },
    ): ResolvedDecisionTarget | null => {
      try {
        const resolved = this.agents.resolveBinding({
          domain,
          overrideBinding: { ...stripBindingPermission(binding), permissionMode: 'readonly' },
          permissionModeOverride: 'readonly',
        });
        return {
          source: 'decision_llm',
          resolved,
          bindingLabel: formatBinding(resolved.binding),
          ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
          ...(meta?.roleId ? { roleId: meta.roleId } : {}),
          ...(meta?.fromRoleService ? { fromRoleService: true } : {}),
        };
      } catch {
        return null;
      }
    };

    const tryRoleService = (): {
      readonly target?: ResolvedDecisionTarget;
      readonly fallbackTargets?: readonly ResolvedDecisionTarget[];
      readonly failedExplicit?: boolean;
      readonly roleId?: string;
      readonly warning?: string;
    } => {
      if (!this.roles) return {};
      let warning: string | undefined;
      let scenarioView: ReturnType<RoleService['getScenarioView']>;
      try {
        scenarioView = this.roles.getScenarioView(scenario, domain);
        warning = scenarioView.warning;
      } catch {
        return {};
      }
      const roleId = scenarioView.effectiveRole;
      const roleProfile =
        roleId !== 'council' ? this.roles.getRoleProfile(roleId, domain) : undefined;
      const isDirectScenarioTarget =
        (scenarioView.targetKind === 'preset' && !scenarioView.presetMissing) ||
        scenarioView.targetKind === 'binding';

      try {
        const resolved = this.roles.resolveScenarioExecution(scenario, {
          domain,
          callerPermissionMode: 'readonly',
          callerReasoningEffort: config.reasoningEffort,
          ...(sessionBinding ? { sessionBinding } : {}),
          onWarning: (msg) => {
            warning = msg;
          },
        });
        if (!resolved.inherited) {
          const primary: ResolvedDecisionTarget = {
            source: 'decision_llm',
            resolved,
            bindingLabel: formatBinding(resolved.binding),
            ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
            roleId: resolved.roleId,
            targetKind: resolved.targetKind,
            ...(resolved.presetId && !resolved.presetMissing ? { presetId: resolved.presetId } : {}),
            fromRoleService: true,
          };
          const fallbackTargets: ResolvedDecisionTarget[] = [];
          for (const candidate of resolved.candidateBindings.slice(1)) {
            const fb = tryDedicated(candidate, {
              roleId: resolved.roleId,
              fromRoleService: true,
            });
            if (fb) fallbackTargets.push(fb);
          }
          return {
            target: primary,
            ...(fallbackTargets.length > 0 ? { fallbackTargets } : {}),
            roleId: resolved.roleId,
            ...(warning ? { warning } : {}),
          };
        }
        return {
          roleId: resolved.roleId,
          ...(warning ? { warning } : {}),
        };
      } catch {
        // When a scenario explicitly pins a preset/direct binding, do not substitute role fallbacks.
        if (isDirectScenarioTarget) {
          return {
            failedExplicit: true,
            roleId:
              scenarioView.targetKind === 'preset' && scenarioView.presetId
                ? `preset:${scenarioView.presetId}`
                : `${scenario}:binding`,
            ...(warning ? { warning } : {}),
          };
        }
        // Primary binding on the role failed to resolve; try configured fallbacks in order.
        if (roleProfile?.binding || (roleProfile?.fallbacks?.length ?? 0) > 0) {
          const candidates = this.roles.getRoleCandidateBindings(roleId, domain);
          const resolvedCandidates: ResolvedDecisionTarget[] = [];
          for (const candidate of candidates) {
            const t = tryDedicated(candidate, {
              roleId,
              fromRoleService: true,
            });
            if (t) resolvedCandidates.push(t);
          }
          if (resolvedCandidates.length > 0) {
            const [primary, ...rest] = resolvedCandidates;
            return {
              target: primary!,
              ...(rest.length > 0 ? { fallbackTargets: rest } : {}),
              roleId,
              ...(warning ? { warning } : {}),
            };
          }
          return {
            failedExplicit: true,
            roleId,
            ...(warning ? { warning } : {}),
          };
        }
        return {
          roleId,
          ...(warning ? { warning } : {}),
        };
      }
    };

    const tryActiveProvider = (): ResolvedDecisionTarget | null => {
      const activeProvider = this.agents.getActiveProvider();
      if (!activeProvider || !activeProvider.enabled) return null;
      try {
        const resolved = this.agents.resolveBinding({
          domain,
          overrideBinding: {
            harnessKind: 'native',
            providerId: activeProvider.id,
            model: activeProvider.defaultModel,
            permissionMode: 'readonly',
          },
          permissionModeOverride: 'readonly',
        });
        return {
          source: 'decision_llm',
          resolved,
          bindingLabel: formatBinding(resolved.binding),
          ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
        };
      } catch {
        return null;
      }
    };

    const tryInherited = (): ResolvedDecisionTarget | null => {
      try {
        const resolved = this.agents.resolveBinding({
          domain,
          ...(sessionBinding ? { sessionBinding } : {}),
          permissionModeOverride: 'readonly',
        });
        return {
          source: 'inherited_agent',
          resolved,
          bindingLabel: formatBinding(resolved.binding),
          ...(resolved.binding.model ? { model: resolved.binding.model } : {}),
        };
      } catch {
        return null;
      }
    };

    const hasDomainDecisionBinding = Boolean(
      domain.policy?.decision?.binding && !domain.policy?.roles?.decider?.binding,
    );

    if (config.mode === 'dedicated') {
      if (hasDomainDecisionBinding && config.binding) {
        const domainTarget = tryDedicated(config.binding);
        if (domainTarget) {
          return { target: domainTarget };
        }
        return {
          unavailableReason: `dedicated_binding_unavailable:${formatBinding(config.binding)}`,
        };
      }
      const fromRoles = tryRoleService();
      if (fromRoles.target) {
        return {
          target: fromRoles.target,
          ...(fromRoles.fallbackTargets ? { fallbackTargets: fromRoles.fallbackTargets } : {}),
          ...(fromRoles.warning ? { warning: fromRoles.warning } : {}),
        };
      }
      if (fromRoles.failedExplicit) {
        return {
          unavailableReason: `role_binding_unavailable:${fromRoles.roleId ?? 'decider'}`,
          ...(fromRoles.warning ? { warning: fromRoles.warning } : {}),
        };
      }
      if (!config.binding) {
        return {
          unavailableReason: 'dedicated_binding_missing',
          ...(fromRoles.warning ? { warning: fromRoles.warning } : {}),
        };
      }
      const target = tryDedicated(config.binding);
      return target
        ? { target, ...(fromRoles.warning ? { warning: fromRoles.warning } : {}) }
        : {
            unavailableReason: `dedicated_binding_unavailable:${formatBinding(config.binding)}`,
            ...(fromRoles.warning ? { warning: fromRoles.warning } : {}),
          };
    }

    if (config.mode === 'inherit') {
      if (this.roles) {
        try {
          const scenarioView = this.roles.getScenarioView(scenario, domain);
          if (scenarioView.overridden) {
            const fromRoles = tryRoleService();
            if (fromRoles.target) {
              return {
                target: fromRoles.target,
                ...(fromRoles.fallbackTargets ? { fallbackTargets: fromRoles.fallbackTargets } : {}),
                ...(fromRoles.warning ? { warning: fromRoles.warning } : {}),
              };
            }
            if (fromRoles.warning) {
              const target = tryInherited();
              return target
                ? { target, warning: fromRoles.warning }
                : { unavailableReason: 'inherited_agent_unavailable', warning: fromRoles.warning };
            }
          } else if (scenarioView.warning) {
            const target = tryInherited();
            return target
              ? { target, warning: scenarioView.warning }
              : { unavailableReason: 'inherited_agent_unavailable', warning: scenarioView.warning };
          }
        } catch {
          // Fall through to inherited target.
        }
      }
      const target = tryInherited();
      return target ? { target } : { unavailableReason: 'inherited_agent_unavailable' };
    }

    // mode === 'auto': domain decision binding -> RoleService scenario/decider -> explicit binding -> active fast LLM provider -> inherited default agent
    if (hasDomainDecisionBinding && config.binding) {
      const domainDedicated = tryDedicated(config.binding);
      if (domainDedicated) {
        return { target: domainDedicated };
      }
    }
    const fromRoles = tryRoleService();
    if (fromRoles.target) {
      return {
        target: fromRoles.target,
        ...(fromRoles.fallbackTargets ? { fallbackTargets: fromRoles.fallbackTargets } : {}),
        ...(fromRoles.warning ? { warning: fromRoles.warning } : {}),
      };
    }
    if (config.binding) {
      const dedicated = tryDedicated(config.binding);
      if (dedicated) {
        return { target: dedicated, ...(fromRoles.warning ? { warning: fromRoles.warning } : {}) };
      }
    }
    const providerTarget = tryActiveProvider();
    if (providerTarget) {
      return { target: providerTarget, ...(fromRoles.warning ? { warning: fromRoles.warning } : {}) };
    }
    const inherited = tryInherited();
    if (inherited) {
      return { target: inherited, ...(fromRoles.warning ? { warning: fromRoles.warning } : {}) };
    }
    return {
      unavailableReason: 'no_decision_model_available',
      ...(fromRoles.warning ? { warning: fromRoles.warning } : {}),
    };
  }

  getEffectiveStatus(
    domainSlug?: string,
    scenario: LlmScenarioId = 'main_route',
  ): EffectiveDecisionStatus {
    const domain = this.domains.resolve(domainSlug);
    const config = this.getEffectiveConfig(domain);
    if (!config.enabled) {
      return {
        config,
        effectiveSource: 'fallback',
        effectiveLabel: 'disabled (fast-path & heuristic only)',
      };
    }
    const { target, unavailableReason } = this.resolveExecutionTarget(
      domain,
      undefined,
      config,
      scenario,
    );
    if (!target) {
      return {
        config,
        effectiveSource: 'fallback',
        effectiveLabel: `unavailable (${unavailableReason ?? 'fallback'})`,
        ...(unavailableReason ? { unavailableReason } : {}),
      };
    }
    const sourceTag =
      target.source === 'decision_llm'
        ? config.mode === 'dedicated'
          ? 'dedicated Decision LLM'
          : target.fromRoleService && target.roleId
            ? target.presetId
              ? `auto · preset:${target.presetId}`
              : target.targetKind === 'binding'
                ? `auto · scenario binding`
                : `auto · Role ${target.roleId}`
            : 'auto · active provider LLM'
        : config.mode === 'inherit'
          ? 'inherited default agent'
          : 'auto · inherited default agent';
    const activeProvider = this.agents.getActiveProvider();
    const performanceHint =
      target.resolved.binding.harnessKind === 'acp' &&
      config.mode === 'inherit' &&
      activeProvider?.enabled
        ? `当前继承慢速 ACP 模型作决策易超时，建议运行 \`$decision agent auto\` 切换至快速 provider（${activeProvider.name}/${activeProvider.defaultModel}）。`
        : undefined;
    return {
      config,
      effectiveSource: target.source,
      effectiveLabel: `${target.bindingLabel} (${sourceTag})`,
      effectiveBinding: target.resolved.binding,
      ...(target.model ? { effectiveModel: target.model } : {}),
      ...(performanceHint ? { performanceHint } : {}),
    };
  }

  // ---- Audit trail helpers ----

  listLogs(options?: {
    readonly domainSlug?: string;
    readonly scenario?: DecisionScenario;
    readonly source?: DecisionSource;
    readonly limit?: number;
  }): DecisionLogRecord[] {
    const domainId = options?.domainSlug ? this.domains.resolve(options.domainSlug).id : undefined;
    return this.store.listDecisionLogs({
      ...(domainId ? { domainId } : {}),
      ...(options?.scenario ? { scenario: options.scenario } : {}),
      ...(options?.source ? { source: options.source } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
  }

  getStats(options?: {
    readonly domainSlug?: string;
    readonly scenario?: DecisionScenario;
  }): DecisionStatsSummary {
    const domainId = options?.domainSlug ? this.domains.resolve(options.domainSlug).id : undefined;
    return this.store.getDecisionStats({
      ...(domainId ? { domainId } : {}),
      ...(options?.scenario ? { scenario: options.scenario } : {}),
    });
  }

  recordFeedback(
    logId: string,
    feedback: DecisionFeedback,
    note?: string,
  ): DecisionLogRecord | undefined {
    try {
      return this.store.updateDecisionFeedback(logId, feedback, note);
    } catch {
      return undefined;
    }
  }

  private persistAudit(
    config: DecisionConfig,
    ctx: DecisionExecutionContext,
    entry: {
      readonly scenario: DecisionScenario;
      readonly source: DecisionSource;
      readonly bindingLabel?: string;
      readonly model?: string;
      readonly confidence: DecisionConfidence;
      readonly result: unknown;
      readonly rationale: string;
      readonly signals?: readonly string[];
      readonly latencyMs: number;
      readonly fallbackReason?: string;
    },
  ): string | undefined {
    if (!config.auditEnabled || ctx.skipAudit) return undefined;
    if (
      ctx.forceAudit !== true &&
      entry.scenario === 'danger_guard' &&
      entry.source === 'fast_path' &&
      typeof entry.result === 'object' &&
      entry.result !== null &&
      (entry.result as { dangerous?: unknown }).dangerous === false
    ) {
      return undefined;
    }
    try {
      const domainId =
        ctx.domainId ?? (ctx.domainSlug ? this.domains.resolve(ctx.domainSlug).id : undefined);
      const validDomainId =
        domainId && this.store.getDomainById(domainId) ? domainId : undefined;
      const validWsId =
        ctx.workSessionId && this.store.getWorkSessionById(ctx.workSessionId)
          ? ctx.workSessionId
          : undefined;
      const rec = this.store.createDecisionLog({
        ...(validDomainId ? { domainId: validDomainId } : {}),
        ...(validWsId ? { workSessionId: validWsId } : {}),
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        scenario: entry.scenario,
        source: entry.source,
        ...(entry.bindingLabel ? { bindingLabel: entry.bindingLabel } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        confidence: entry.confidence,
        decision:
          entry.result && typeof entry.result === 'object'
            ? (entry.result as Record<string, unknown>)
            : { value: entry.result },
        rationale: clipInline(entry.rationale, 240),
        ...(entry.signals ? { signals: entry.signals } : {}),
        latencyMs: entry.latencyMs,
        ...(entry.fallbackReason ? { fallbackReason: entry.fallbackReason } : {}),
      });
      return rec.id;
    } catch {
      return undefined;
    }
  }

  // ---- Generic structured execution pipeline ----

  private async runDecision<TInput, TOutput>(
    spec: DecisionSpec<TInput, TOutput>,
    input: TInput,
    ctx: DecisionExecutionContext = {},
  ): Promise<DecisionOutcome<TOutput>> {
    const startedAt = Date.now();
    const domain = this.resolveDomainForContext(ctx);
    const config = this.getEffectiveConfig(domain);

    const finish = (payload: {
      readonly result: TOutput;
      readonly source: DecisionSource;
      readonly confidence: DecisionConfidence;
      readonly rationale: string;
      readonly signals?: readonly string[];
      readonly bindingLabel?: string;
      readonly model?: string;
      readonly fallbackReason?: string;
    }): DecisionOutcome<TOutput> => {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const logId = this.persistAudit(config, ctx, {
        scenario: spec.scenario,
        source: payload.source,
        ...(payload.bindingLabel ? { bindingLabel: payload.bindingLabel } : {}),
        ...(payload.model ? { model: payload.model } : {}),
        confidence: payload.confidence,
        result: payload.result,
        rationale: payload.rationale,
        ...(payload.signals ? { signals: payload.signals } : {}),
        latencyMs,
        ...(payload.fallbackReason ? { fallbackReason: payload.fallbackReason } : {}),
      });
      return {
        ...(logId ? { logId } : {}),
        scenario: spec.scenario,
        result: payload.result,
        source: payload.source,
        confidence: payload.confidence,
        rationale: payload.rationale,
        ...(payload.bindingLabel ? { bindingLabel: payload.bindingLabel } : {}),
        ...(payload.model ? { model: payload.model } : {}),
        latencyMs,
        ...(payload.fallbackReason ? { fallbackReason: payload.fallbackReason } : {}),
      };
    };

    // 1. Deterministic Fast-Path
    if (!ctx.forceLlm && spec.fastPath) {
      const fast = spec.fastPath(input);
      if (fast) {
        return finish({
          result: fast.result,
          source: 'fast_path',
          confidence: fast.confidence,
          rationale: fast.rationale,
          ...(fast.signals ? { signals: fast.signals } : {}),
        });
      }
    }

    // 2. Config & scenario gate
    if (!ctx.forceLlm && (!config.enabled || !config.scenarios[spec.scenario])) {
      const reason = !config.enabled ? 'decision_disabled' : `scenario_disabled:${spec.scenario}`;
      const fb = spec.fallback(input, reason);
      return finish({
        result: fb.result,
        source: 'fallback',
        confidence: fb.confidence,
        rationale: fb.rationale,
        ...(fb.signals ? { signals: fb.signals } : {}),
        fallbackReason: reason,
      });
    }

    // 3. Target resolution (RoleService / Decision LLM vs Inherited Default Agent)
    const configForTargetResolve: DecisionConfig =
      spec.defaultReasoningEffort &&
      config.reasoningEffort === DEFAULT_DECISION_CONFIG.reasoningEffort
        ? { ...config, reasoningEffort: spec.defaultReasoningEffort }
        : config;
    const {
      target,
      fallbackTargets,
      unavailableReason,
      warning: scenarioWarning,
    } = this.resolveExecutionTarget(domain, ctx.sessionBinding, configForTargetResolve, spec.scenario);
    if (scenarioWarning) {
      this.issueLog?.recordRuntimeError({
        level: 'warn',
        source: 'decision',
        code: 'DECISION_INVALID_SCENARIO_ROLE',
        message: scenarioWarning,
        ...(ctx.domainSlug ? { domainSlug: ctx.domainSlug } : {}),
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
        metadata: { scenario: spec.scenario },
      });
    }
    if (!target) {
      const reason = unavailableReason ?? 'no_decision_model_available';
      const fb = spec.fallback(input, reason);
      return finish({
        result: fb.result,
        source: 'fallback',
        confidence: fb.confidence,
        rationale: fb.rationale,
        ...(fb.signals ? { signals: fb.signals } : {}),
        fallbackReason: reason,
      });
    }

    const candidates: ResolvedDecisionTarget[] = [target, ...(fallbackTargets ?? [])];
    const effectiveCwd = ctx.cwd ?? domain.defaultCwd ?? process.cwd();
    const rawSystemPrompt = spec.systemPrompt(input);
    const effectiveRoleId: RoleId = (() => {
      if (target.roleId && isRoleId(target.roleId) && target.roleId !== 'council') {
        return target.roleId;
      }
      if (this.roles) {
        try {
          const view = this.roles.getScenarioView(spec.scenario, domain);
          if (view.effectiveRole !== 'council') {
            return view.effectiveRole;
          }
        } catch {
          // fall through to default decider role
        }
      }
      return 'decider';
    })();
    const legacyRoleOverride =
      this.roles && isSingleBindingRoleId(effectiveRoleId)
        ? this.roles.getConfig().roles[effectiveRoleId]?.systemPromptOverride?.trim()
        : undefined;
    const scenarioSystemPrompt = this.prompts
      ? (() => {
          const afterRole = this.prompts.resolvePrompt({
            target: `role:${effectiveRoleId}`,
            domain,
            basePrompt: rawSystemPrompt,
            heading: '## Custom Role Guidance',
            ...(legacyRoleOverride ? { legacyRoleOverride } : {}),
          });
          const afterScenario = this.prompts.resolvePrompt({
            target: `scenario:${spec.scenario}`,
            domain,
            basePrompt: afterRole.prompt,
          });
          const usedReplace =
            afterRole.globalOverride?.mode === 'replace' ||
            afterRole.domainOverride?.mode === 'replace' ||
            afterScenario.globalOverride?.mode === 'replace' ||
            afterScenario.domainOverride?.mode === 'replace';
          if (!usedReplace) {
            return afterScenario.prompt;
          }
          const safetyTail =
            spec.safetyTail?.(input) ?? getDefaultDecisionSafetyTail(spec.scenario);
          return `${afterScenario.prompt}\n\n${safetyTail}`;
        })()
      : legacyRoleOverride
        ? `${rawSystemPrompt}\n\n## Custom Role Guidance\n${legacyRoleOverride}`
        : rawSystemPrompt;
    const scenarioUserPrompt = spec.userPrompt(input);

    let lastFailure:
      | {
          readonly reason: string;
          readonly bindingLabel: string;
          readonly model?: string;
        }
      | undefined;

    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx]!;
      const hasNextCandidate = idx < candidates.length - 1;
      // 3b. Target-scoped circuit breaker for permanent auth/billing errors (401/403/quota)
      // and consecutive timeouts on protected scenarios (main_route, danger_guard).
      // Bypassed when ctx.forceLlm is set (e.g. `$decision test`) so users can probe recovery.
      const circuitTargetKey = this.buildCircuitTargetKey(candidate);
      const openCircuit = ctx.forceLlm ? undefined : this.getOpenCircuit(circuitTargetKey);
      if (openCircuit) {
        const remainingSec = Math.max(1, Math.ceil((openCircuit.openUntil - Date.now()) / 1000));
        const reason = `decision_circuit_open:${openCircuit.errorKind}:${remainingSec}s`;
        lastFailure = {
          reason,
          bindingLabel: candidate.bindingLabel,
          ...(candidate.model ? { model: candidate.model } : {}),
        };
        if (hasNextCandidate) continue;
        break;
      }
      const openScenarioTimeoutCircuit =
        !ctx.forceLlm && TIMEOUT_CIRCUIT_SCENARIOS.has(spec.scenario)
          ? this.getOpenScenarioTimeoutCircuit(circuitTargetKey, spec.scenario)
          : undefined;
      if (openScenarioTimeoutCircuit) {
        const remainingSec = Math.max(
          1,
          Math.ceil((openScenarioTimeoutCircuit.openUntil - Date.now()) / 1000),
        );
        const reason = `${spec.scenario}_timeout_circuit_open:${remainingSec}s`;
        lastFailure = {
          reason,
          bindingLabel: candidate.bindingLabel,
          ...(candidate.model ? { model: candidate.model } : {}),
        };
        if (hasNextCandidate) continue;
        break;
      }

      // 4. Execute isolated read-only LLM call with adaptive ACP timeout & warm session keep-alive
      const isAcpTarget = candidate.resolved.binding.harnessKind === 'acp';
      const scenarioDefaultMs =
        spec.scenario === 'handoff_distill' &&
        config.timeoutMs === DEFAULT_DECISION_TIMEOUT_MS
          ? isAcpTarget
            ? DEFAULT_ACP_HANDOFF_DISTILL_TIMEOUT_MS
            : DEFAULT_NON_ACP_HANDOFF_DISTILL_TIMEOUT_MS
          : isAcpTarget && config.timeoutMs === DEFAULT_DECISION_TIMEOUT_MS
            ? DEFAULT_ACP_DECISION_TIMEOUT_MS
            : config.timeoutMs;
      const baseTimeoutMs =
        ctx.timeoutMsOverride ??
        config.scenarioTimeouts?.[spec.scenario] ??
        this.defaultTimeoutMs ??
        scenarioDefaultMs;
      const timeoutMs = clampDecisionTimeoutMs(baseTimeoutMs, config.timeoutMs);
      const controller = new AbortController();
      let resolveTimeoutReject!: (err: Error) => void;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        resolveTimeoutReject = reject;
      });
      const timer = setTimeout(() => {
        controller.abort();
        resolveTimeoutReject(new Error(`Decision timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      const onParentAbort = () => {
        controller.abort();
        resolveTimeoutReject(new Error('Decision aborted by caller'));
      };
      ctx.signal?.addEventListener('abort', onParentAbort, { once: true });

      const acpAcquired = isAcpTarget
        ? this.acquireAcpSession(
            candidate.resolved.binding.acpAgentId ?? 'default',
            candidate.model,
            effectiveCwd,
            spec.scenario,
          )
        : undefined;
      const ephemeralSessionId =
        acpAcquired?.sessionId ??
        `dec_${spec.scenario}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const explicitBindingEffort = candidate.fromRoleService
        ? candidate.resolved.binding.reasoningEffort
        : config.binding?.reasoningEffort;
      const effectiveEffort =
        spec.reasoningEffort ??
        explicitBindingEffort ??
        (spec.defaultReasoningEffort &&
        config.reasoningEffort === DEFAULT_DECISION_CONFIG.reasoningEffort
          ? spec.defaultReasoningEffort
          : config.reasoningEffort);

      // On reused warm ACP sessions, AcpHarness skips systemPrompt on Turn 2+, so embed the
      // scenario rubric directly in input with a stateless-reset header to prevent cross-turn bleed.
      const effectiveSystemPrompt = isAcpTarget
        ? [
            'You are orc’s stateless JSON decision evaluator. Treat every user message as a completely independent decision request and ignore all earlier turns.',
            scenarioSystemPrompt,
          ].join('\n\n')
        : scenarioSystemPrompt;
      const effectiveUserPrompt =
        acpAcquired?.reused
          ? [
              '[Stateless Decision Request — ignore all previous turns; follow ONLY the instructions below and output ONLY one valid JSON object]',
              scenarioSystemPrompt,
              '---',
              scenarioUserPrompt,
            ].join('\n\n')
          : scenarioUserPrompt;

      const maxAttempts = spec.scenario === 'handoff_distill' ? 2 : 1;
      let shouldInvalidateAcpSlot = false;
      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const attemptUserPrompt =
            isAcpTarget && attempt > 1 && !acpAcquired?.reused
              ? [
                  '[Stateless Decision Request — ignore all previous turns; follow ONLY the instructions below and output ONLY one valid JSON object]',
                  scenarioSystemPrompt,
                  '---',
                  scenarioUserPrompt,
                ].join('\n\n')
              : effectiveUserPrompt;
          const executePromise = this.bridge.execute({
            sessionId: ephemeralSessionId,
            cwd: effectiveCwd,
            input: attemptUserPrompt,
            systemPrompt: effectiveSystemPrompt,
            history: [],
            tools: [],
            binding: {
              ...candidate.resolved.binding,
              permissionMode: 'readonly',
            },
            settings: candidate.resolved.settings,
            ...(candidate.resolved.provider ? { provider: candidate.resolved.provider } : {}),
            reasoningEffort: effectiveEffort,
            ...(spec.maxTokens !== undefined ? { maxTokens: spec.maxTokens } : {}),
            signal: controller.signal,
          });
          // Prevent unhandled rejection if executePromise rejects after timeout wins the race
          executePromise.catch(() => {});
          const response = await Promise.race([executePromise, timeoutPromise]);
          this.circuitBreakers.delete(circuitTargetKey);
          if (TIMEOUT_CIRCUIT_SCENARIOS.has(spec.scenario)) {
            this.resetScenarioTimeoutState(circuitTargetKey, spec.scenario);
          }

          const rawText = response.result.text ?? '';
          const jsonObj = extractJsonObjectFromText(rawText);
          let validated: TOutput | null = null;
          let schemaError: string | undefined;
          if (jsonObj) {
            const parsed = spec.schema.safeParse(jsonObj);
            if (parsed.success) {
              validated = parsed.data;
            } else {
              const summary = parsed.error.issues
                .slice(0, 3)
                .map(
                  (issue) =>
                    `${issue.path.length > 0 ? issue.path.join('.') : '<root>'}: ${issue.message}`,
                )
                .join('; ');
              if (summary) {
                schemaError = clipInline(summary, 240);
              }
            }
          }
          if (!validated && spec.parseRawFallback) {
            validated = spec.parseRawFallback(rawText, input);
          }

          if (!validated) {
            const willRetry =
              attempt < maxAttempts && !controller.signal.aborted && !ctx.signal?.aborted;
            const redactedRawText = redactSensitiveText(rawText);
            const rawTextSnippet =
              redactedRawText.length > DECISION_INVALID_OUTPUT_RAW_TEXT_MAX_CHARS
                ? `${redactedRawText.slice(0, DECISION_INVALID_OUTPUT_RAW_TEXT_MAX_CHARS - 1)}…`
                : redactedRawText;
            this.issueLog?.recordRuntimeError({
              level: 'warn',
              source: 'decision',
              code: 'DECISION_INVALID_OUTPUT',
              message: `Decision scenario '${spec.scenario}' invalid_decision_output (attempt ${attempt}/${maxAttempts})`,
              ...(ctx.domainSlug ? { domainSlug: ctx.domainSlug } : {}),
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
              agentRef: candidate.bindingLabel,
              ...(candidate.model ? { model: candidate.model } : {}),
              metadata: {
                scenario: spec.scenario,
                rawText: rawTextSnippet,
                rawTextLength: rawText.length,
                hasJsonObject: Boolean(jsonObj),
                ...(schemaError ? { schemaError } : {}),
                attempt,
                maxAttempts,
              },
            });
            if (willRetry) {
              continue;
            }
            break;
          }

          const processed = spec.postProcess
            ? spec.postProcess(validated, input, config.minConfidence)
            : {
                result: validated,
                confidence: 'high' as DecisionConfidence,
                rationale: `${spec.scenario} decided`,
              };

          return finish({
            result: processed.result,
            source: processed.downgradedReason ? 'fallback' : candidate.source,
            confidence: processed.confidence,
            rationale: processed.rationale,
            ...(processed.signals ? { signals: processed.signals } : {}),
            bindingLabel: candidate.bindingLabel,
            ...(candidate.model ? { model: candidate.model } : {}),
            ...(processed.downgradedReason ? { fallbackReason: processed.downgradedReason } : {}),
          });
        }

        const reason = 'invalid_decision_output';
        const fb = spec.fallback(input, reason);
        return finish({
          result: fb.result,
          source: 'fallback',
          confidence: fb.confidence,
          rationale: fb.rationale,
          ...(fb.signals ? { signals: fb.signals } : {}),
          bindingLabel: candidate.bindingLabel,
          ...(candidate.model ? { model: candidate.model } : {}),
          fallbackReason: reason,
        });
      } catch (err) {
        shouldInvalidateAcpSlot = true;
        const isCallerAbort = Boolean(controller.signal.aborted && ctx.signal?.aborted);
        const isTimeout = Boolean(controller.signal.aborted && !ctx.signal?.aborted);
        const errMessage = err instanceof Error ? err.message : String(err);
        const permanentErrorKind =
          !isCallerAbort && !isTimeout ? classifyPermanentDecisionError(err) : undefined;
        if (permanentErrorKind) {
          this.openCircuit(circuitTargetKey, permanentErrorKind, errMessage);
        }
        const openedTimeoutCircuit =
          isTimeout && TIMEOUT_CIRCUIT_SCENARIOS.has(spec.scenario)
            ? this.recordScenarioTimeout(circuitTargetKey, spec.scenario, timeoutMs)
            : undefined;
        const reason = controller.signal.aborted
          ? ctx.signal?.aborted
            ? 'aborted_by_caller'
            : `timeout_${timeoutMs}ms`
          : permanentErrorKind
            ? `permanent_auth_error:${permanentErrorKind}:${clipInline(errMessage, 64)}`
            : `execution_error:${clipInline(errMessage, 80)}`;
        if (!isCallerAbort) {
          const diagnosticMeta = isTimeout ? spec.diagnosticMetadata?.(input) : undefined;
          this.issueLog?.recordRuntimeError({
            level: isTimeout ? 'warn' : 'error',
            source: 'decision',
            code: isTimeout
              ? 'DECISION_TIMEOUT'
              : permanentErrorKind
                ? 'DECISION_AUTH_CIRCUIT_OPEN'
                : 'DECISION_EXECUTION_ERROR',
            error: isTimeout ? undefined : err,
            message: `Decision scenario '${spec.scenario}' fallback: ${reason}`,
            ...(ctx.domainSlug ? { domainSlug: ctx.domainSlug } : {}),
            ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
            ...(ctx.workSessionId ? { workSessionId: ctx.workSessionId } : {}),
            agentRef: candidate.bindingLabel,
            ...(candidate.model ? { model: candidate.model } : {}),
            metadata: {
              scenario: spec.scenario,
              timeoutMs,
              reason,
              ...(isTimeout
                ? {
                    acpReused: Boolean(acpAcquired?.reused),
                    ...(diagnosticMeta ?? {}),
                  }
                : {}),
              ...(permanentErrorKind
                ? {
                    permanentErrorKind,
                    circuitCooldownMs: this.circuitCooldownMs,
                  }
                : {}),
              ...(openedTimeoutCircuit
                ? {
                    timeoutCircuitOpened: true,
                    circuitCooldownMs: this.circuitCooldownMs,
                  }
                : {}),
            },
          });
        }
        lastFailure = {
          reason,
          bindingLabel: candidate.bindingLabel,
          ...(candidate.model ? { model: candidate.model } : {}),
        };
        if (!isCallerAbort && hasNextCandidate) {
          continue;
        }
        break;
      } finally {
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onParentAbort);
        if (acpAcquired) {
          await this.releaseAcpSession(acpAcquired, shouldInvalidateAcpSlot);
        }
      }
    }

    const reason = lastFailure?.reason ?? 'no_decision_model_available';
    const fb = spec.fallback(input, reason);
    return finish({
      result: fb.result,
      source: 'fallback',
      confidence: fb.confidence,
      rationale: fb.rationale,
      ...(fb.signals ? { signals: fb.signals } : {}),
      ...(lastFailure?.bindingLabel ? { bindingLabel: lastFailure.bindingLabel } : {}),
      ...(lastFailure?.model ? { model: lastFailure.model } : {}),
      fallbackReason: reason,
    });
  }

  // ---- Scenario 1 (P0): Main Pre-Turn Routing ----

  async decideMainRoute(
    input: MainRouteDecisionInput,
    ctx: DecisionExecutionContext = {},
  ): Promise<DecisionOutcome<MainRouteDecision>> {
    const spec: DecisionSpec<MainRouteDecisionInput, MainRouteDecision> = {
      scenario: 'main_route',
      fastPath(inp) {
        const trimmed = inp.userInput.trim();
        if (!trimmed) {
          return {
            result: {
              action: 'direct',
              requireWorktree: false,
              confidence: 'high',
              rationale: '空输入，保持 Main 直答',
              signals: ['empty_input'],
            },
            confidence: 'high',
            rationale: '空输入，保持 Main 直答',
            signals: ['empty_input'],
          };
        }
        if (trimmed.startsWith('$') || trimmed.startsWith('/')) {
          return {
            result: {
              action: 'direct',
              requireWorktree: false,
              confidence: 'high',
              rationale: '内置命令或技能/斜杠指令，保持 Main 处理',
              signals: ['slash_or_dollar_command'],
            },
            confidence: 'high',
            rationale: '内置命令或技能/斜杠指令，保持 Main 处理',
            signals: ['slash_or_dollar_command'],
          };
        }
        if (PURE_GREETING_RE.test(trimmed)) {
          return {
            result: {
              action: 'direct',
              requireWorktree: false,
              confidence: 'high',
              rationale: '寒暄或简短确认，直接由 Main 回复',
              signals: ['greeting'],
            },
            confidence: 'high',
            rationale: '寒暄或简短确认，直接由 Main 回复',
            signals: ['greeting'],
          };
        }
        const knownCodes = [
          ...inp.activeSessions.map((s) => s.code),
          ...inp.pendingHandoffs.map((h) => h.sessionCode),
        ];
        const referencedCodes = findReferencedSessionCodes(trimmed, knownCodes);
        if (
          trimmed.length <= 160 &&
          referencedCodes.length === 0 &&
          PURE_QUESTION_LEAD_RE.test(trimmed) &&
          !MUTATION_OR_EXEC_VERB_RE.test(trimmed) &&
          !DEEP_RESEARCH_CUE_RE.test(trimmed)
        ) {
          return {
            result: {
              action: 'direct',
              requireWorktree: false,
              confidence: 'high',
              rationale: '明确只读问答/概念解释且无改写动作，由 Main 直答',
              signals: ['pure_question_lead', 'no_mutation_verb'],
            },
            confidence: 'high',
            rationale: '明确只读问答/概念解释且无改写动作，由 Main 直答',
            signals: ['pure_question_lead', 'no_mutation_verb'],
          };
        }
        const hasWorkSignal =
          MUTATION_OR_EXEC_VERB_RE.test(trimmed) ||
          BUG_OR_FIX_CUE_RE.test(stripQuotedExamples(trimmed)) ||
          SHAPE_OR_DESIGN_CUE_RE.test(trimmed) ||
          DEEP_RESEARCH_CUE_RE.test(trimmed);
        const hasFollowUpSignal =
          referencedCodes.length > 0 ||
          ((inp.activeSessions.length > 0 || inp.pendingHandoffs.length > 0) &&
            SESSION_FOLLOWUP_CUE_RE.test(trimmed));
        if (!hasWorkSignal && !hasFollowUpSignal) {
          return {
            result: {
              action: 'direct',
              requireWorktree: false,
              confidence: 'high',
              rationale: '无写改/排障/深调研或跨会话追问信号，直接由 Main 处理',
              signals: ['no_routing_signal'],
            },
            confidence: 'high',
            rationale: '无写改/排障/深调研或跨会话追问信号，直接由 Main 处理',
            signals: ['no_routing_signal'],
          };
        }
        return null;
      },
      systemPrompt() {
        return [
          ORC_DECISION_MARKER,
          '[orc:decision:main_route]',
          '你是 orc 主会话（Main，对 WorkSession 的智者）的轻量路由决策器。职责：在执行前判断用户消息应该由 Main 快速直答、还是立即派发到后台 WorkSession（新建或追问已有会话），并评估任务复杂度（simple/medium/complex）、选择最合适的预设（preset）与是否隔离 worktree。',
          '只输出一个 JSON 对象，不要包含额外说明：',
          '{"action":"direct"|"dispatch_new"|"dispatch_existing","preset":"ship"|"fix"|"shape"|"epic"|"research","complexity":"simple"|"medium"|"complex","requireWorktree":true|false,"targetSessionCode":"S-n","suggestedTitle":"不超过36字标题","confidence":"high"|"medium"|"low","rationale":"不超过60字依据","signals":["关键信号"]}',
          '路由与复杂度原则：',
          '1. direct：概念问答、短咨询、查看当前状态/git status/单文件速查、或在没有明确代码任务时拿不准的情况（宁保守不误派）。',
          '2. dispatch_new：明确需要写/改代码、修 bug、跑测试/构建、重构、多文件深调研、或新功能/流程设计的任务：',
          '   - simple（简单，WorkSession 内直接完成）：ship（范围、目标或改动清单明确的轻量小改/单点优化，如已给出具体文件、函数、参数或步骤清单，直接选 ship，避免无谓的首轮对齐确认，requireWorktree=true）或 research（单主题只读调研，requireWorktree=false）',
          '   - medium（中等，按预设步骤推进，步骤内按需拆 Task）：fix（复现→定位→修复→回归，requireWorktree=true）或 shape（首轮对齐→细化步骤→实施→严格验收，requireWorktree=true）；仅当存在明显方案取舍、开放式流程/交互/架构设计、范围模糊或用户显式要求先对齐时选 shape（complexity=medium），普通明确小改或明确清单不要选 shape',
          '   - complex（复杂，按预设步骤+4段方案审批+拆 DAG 波次监督 Task）：epic（大型跨模块重构、多子系统架构改造、需正式方案审批与并行子任务编排，requireWorktree=true）',
          '3. dispatch_existing：用户明确点名或明显承接某个活跃/待确认的 WorkSession（targetSessionCode 必须严格匹配输入列表中的 code）。',
          '参考边界示例：',
          '- "解释一下 WAL 模式" -> {"action":"direct","requireWorktree":false,"confidence":"high","rationale":"纯概念问答"}',
          '- "把保存按钮文案改为提交并补测" -> {"action":"dispatch_new","preset":"ship","complexity":"simple","requireWorktree":true,"suggestedTitle":"调整保存按钮文案并补测","confidence":"high","rationale":"范围和改法完全明确的轻量小改"}',
          '- "我想在 src/domain/types.ts 给 UiPreferences 新增 deliveryMode 字段并设默认值" -> {"action":"dispatch_new","preset":"ship","complexity":"simple","requireWorktree":true,"suggestedTitle":"新增 deliveryMode 配置字段","confidence":"high","rationale":"已给出具体文件与字段的明确改动，直接实施无需先对齐"}',
          '- "修复 login.ts 里的空指针并补单测" -> {"action":"dispatch_new","preset":"fix","requireWorktree":true,"suggestedTitle":"修复 login.ts 空指针并补单测","confidence":"high","rationale":"明确缺陷修复与测试"}',
          '- "我想加一个决策模块，先梳理下需要做决策的地方" -> {"action":"dispatch_new","preset":"shape","requireWorktree":true,"suggestedTitle":"设计与梳理决策模块","confidence":"high","rationale":"开放性需求需先对齐方案"}',
          '- "使用中发现缺少意图、方案确认流程，怎么补齐？" -> {"action":"dispatch_new","preset":"shape","requireWorktree":true,"suggestedTitle":"补齐意图与方案确认流程","confidence":"high","rationale":"流程与交互设计有多种取舍，优先先对齐"}',
          '- "给产品新增用户权限管理与审批功能" -> {"action":"dispatch_new","preset":"shape","requireWorktree":true,"suggestedTitle":"新增用户权限管理与审批功能","confidence":"high","rationale":"新功能范围和交互待确认，优先先对齐"}',
          '- "只读盘点全仓所有 SQLite 查询性能，不要改代码" -> {"action":"dispatch_new","preset":"research","requireWorktree":false,"suggestedTitle":"全仓 SQLite 查询性能只读盘点","confidence":"high","rationale":"明确要求只读深调研"}',
          '- "把 S-12 的测试也顺便跑一下"（且 S-12 在会话列表中）-> {"action":"dispatch_existing","targetSessionCode":"S-12","requireWorktree":false,"confidence":"high","rationale":"明确追问已有会话 S-12"}',
        ].join('\n');
      },
      userPrompt(inp) {
        const lines: string[] = [
          `用户输入：\n${inp.userInput.trim().slice(0, 1500)}`,
          `工作目录：${inp.cwd}${inp.isGitRepo !== undefined ? ` (gitRepo=${inp.isGitRepo})` : ''}`,
        ];
        if (inp.activeSessions.length > 0) {
          lines.push(
            '当前活跃/未归档 WorkSessions：',
            ...inp.activeSessions
              .slice(0, 8)
              .map(
                (s) =>
                  `- ${s.code} [${s.status}${s.preset ? ` · $${s.preset}` : ''}]: ${clipInline(s.title, 80)}`,
              ),
          );
        } else {
          lines.push('当前活跃 WorkSessions：无');
        }
        if (inp.pendingHandoffs.length > 0) {
          lines.push(
            '待处置后台简报：',
            ...inp.pendingHandoffs
              .slice(0, 5)
              .map(
                (h) =>
                  `- ${h.sessionCode} (${h.outcome}): ${clipInline(h.headline, 90)}`,
              ),
          );
        }
        return lines.join('\n\n');
      },
      schema: MainRouteSchema,
      fallback(_inp, reason) {
        return {
          result: {
            action: 'direct',
            requireWorktree: false,
            confidence: 'low',
            rationale: `保守回退至 Main 直答 (${reason})`,
            signals: ['conservative_fallback'],
          },
          confidence: 'low',
          rationale: `保守回退至 Main 直答 (${reason})`,
          signals: ['conservative_fallback'],
        };
      },
      postProcess(parsed, inp, minConfidence) {
        if (parsed.action === 'direct') {
          return {
            result: {
              ...parsed,
              requireWorktree: false,
            },
            confidence: parsed.confidence,
            rationale: parsed.rationale,
            ...(parsed.signals ? { signals: parsed.signals } : {}),
          };
        }

        if (!meetsMinConfidence(parsed.confidence, minConfidence)) {
          return {
            result: {
              action: 'direct',
              requireWorktree: false,
              confidence: parsed.confidence,
              rationale: `置信度(${parsed.confidence})低于门槛(${minConfidence})，保守留由 Main 处理`,
              signals: [...(parsed.signals ?? []), 'below_min_confidence'],
            },
            confidence: parsed.confidence,
            rationale: `置信度(${parsed.confidence})低于门槛(${minConfidence})，保守留由 Main 处理`,
            signals: [...(parsed.signals ?? []), 'below_min_confidence'],
            downgradedReason: `below_min_confidence:${parsed.confidence}<${minConfidence}`,
          };
        }

        if (parsed.action === 'dispatch_existing') {
          const validCodes = new Map<string, string>();
          for (const s of inp.activeSessions) validCodes.set(s.code.toUpperCase(), s.code);
          for (const h of inp.pendingHandoffs) validCodes.set(h.sessionCode.toUpperCase(), h.sessionCode);
          const matchedCode = parsed.targetSessionCode
            ? validCodes.get(parsed.targetSessionCode.toUpperCase())
            : undefined;
          const explicitlyMentioned = matchedCode
            ? findReferencedSessionCodes(inp.userInput, [matchedCode])
                .map((c) => c.toUpperCase())
                .includes(matchedCode.toUpperCase())
            : false;

          if (!matchedCode || (!explicitlyMentioned && parsed.confidence !== 'high')) {
            return {
              result: {
                action: 'direct',
                requireWorktree: false,
                confidence: 'low',
                rationale: matchedCode
                  ? `未显式点名 ${matchedCode} 且置信度不足，保守留由 Main 处理`
                  : `目标会话 ${parsed.targetSessionCode ?? '(空)'} 不在活跃列表中，保守留由 Main 处理`,
                signals: [...(parsed.signals ?? []), 'unverified_target_session'],
              },
              confidence: 'low',
              rationale: '目标会话校验未通过，保守留由 Main 处理',
              signals: [...(parsed.signals ?? []), 'unverified_target_session'],
              downgradedReason: 'unverified_target_session',
            };
          }

          return {
            result: {
              ...parsed,
              targetSessionCode: matchedCode,
              requireWorktree: false,
            },
            confidence: parsed.confidence,
            rationale: parsed.rationale,
            ...(parsed.signals ? { signals: parsed.signals } : {}),
          };
        }

        // dispatch_new
        const preset: WorkSessionPreset = parsed.preset ?? 'ship';
        const complexity: TaskComplexity = parsed.complexity ?? inferDefaultComplexityForPreset(preset);
        const requireWorktree = preset === 'research' ? false : true;
        const suggestedTitle =
          parsed.suggestedTitle?.trim() || extractSuggestedSessionTitle(inp.userInput);
        return {
          result: {
            action: 'dispatch_new',
            preset,
            complexity,
            requireWorktree,
            suggestedTitle,
            confidence: parsed.confidence,
            rationale: parsed.rationale,
            ...(parsed.signals ? { signals: parsed.signals } : {}),
          },
          confidence: parsed.confidence,
          rationale: parsed.rationale,
          ...(parsed.signals ? { signals: parsed.signals } : {}),
        };
      },
    };

    return this.runDecision(spec, input, ctx);
  }

  // ---- Scenario 1B: Default Main -> Background WorkSession Lightweight Smart Planning ----

  async classifyDefaultWorkSessionLaunch(
    input: DefaultWorkSessionLaunchInput,
    ctx: DecisionExecutionContext = {},
  ): Promise<DecisionOutcome<DefaultWorkSessionLaunchDecision>> {
    const trimmed = input.userInput.trim();
    const domain = this.resolveDomainForContext(ctx);
    const config = this.getEffectiveConfig(domain);

    const buildFastResult = (
      result: DefaultWorkSessionLaunchDecision,
    ): DecisionOutcome<DefaultWorkSessionLaunchDecision> => {
      const logId = this.persistAudit(config, ctx, {
        scenario: 'main_route',
        source: 'fast_path',
        confidence: result.confidence,
        result,
        rationale: result.rationale,
        ...(result.signals ? { signals: result.signals } : {}),
        latencyMs: 0,
      });
      return {
        ...(logId ? { logId } : {}),
        scenario: 'main_route',
        result,
        source: 'fast_path',
        confidence: result.confidence,
        rationale: result.rationale,
        latencyMs: 0,
      };
    };

    const buildZeroLatencySkip = (
      reason: string,
      rationale: string,
      recordAudit = false,
    ): DecisionOutcome<DefaultWorkSessionLaunchDecision> => {
      const result: DefaultWorkSessionLaunchDecision = {
        requireWorktree: false,
        confidence: 'low',
        rationale,
        signals: [reason],
      };
      const logId = recordAudit
        ? this.persistAudit(config, ctx, {
            scenario: 'main_route',
            source: 'fallback',
            confidence: 'low',
            result,
            rationale,
            signals: [reason],
            latencyMs: 0,
            fallbackReason: reason,
          })
        : undefined;
      return {
        ...(logId ? { logId } : {}),
        scenario: 'main_route',
        result,
        source: 'fallback',
        confidence: 'low',
        rationale,
        latencyMs: 0,
        fallbackReason: reason,
      };
    };

    // 1. Zero-latency deterministic fast-path (high-precision cues only; protect explicit read-only first)
    if (!trimmed || trimmed.startsWith('$') || trimmed.startsWith('/') || PURE_GREETING_RE.test(trimmed)) {
      return buildZeroLatencySkip('no_planning_signal', '无需自动预设分流');
    }

    if (
      STRICT_NO_EDIT_CUE_RE.test(trimmed) ||
      (EXPLICIT_READONLY_RESEARCH_CUE_RE.test(trimmed) &&
        !FOLLOWUP_MUTATION_AFTER_READONLY_RE.test(trimmed))
    ) {
      return buildFastResult({
        preset: 'research',
        complexity: 'simple',
        requireWorktree: false,
        confidence: 'high',
        rationale: '明确要求只读调研/盘点，自动启用 $research 保护工作区',
        signals: ['explicit_readonly_research'],
      });
    }

    if (EPIC_OR_REFACTOR_CUE_RE.test(trimmed)) {
      return buildFastResult({
        preset: 'epic',
        complexity: 'complex',
        requireWorktree: true,
        confidence: 'high',
        rationale: '识别为跨模块/系统级改造，自动启用 $epic（只读探查→4段审批→分波执行）',
        signals: ['epic_or_refactor_cue'],
      });
    }

    if (
      BUG_OR_FIX_CUE_RE.test(stripQuotedExamples(trimmed)) &&
      !EXPLICIT_READONLY_RESEARCH_CUE_RE.test(trimmed)
    ) {
      return buildFastResult({
        preset: 'fix',
        complexity: 'medium',
        requireWorktree: true,
        confidence: 'high',
        rationale: '识别为缺陷排查/修复，自动启用 $fix（复现→定位→最小修复→回归验收）',
        signals: ['bug_or_fix_cue'],
      });
    }

    if (shouldFastPathShape(trimmed)) {
      return buildFastResult({
        preset: 'shape',
        complexity: 'medium',
        requireWorktree: true,
        confidence: 'high',
        rationale: '识别为需先对齐的方案/流程设计，自动启用 $shape（首轮只读对齐→细化→实施→严格验收）',
        signals: ['shape_or_design_cue'],
      });
    }

    // 2. Ambiguous input: ONLY invoke LLM if a fast non-ACP decision_llm target is active;
    //    never block plain Main dispatch on slow ACP cold starts.
    if (!config.enabled || !config.scenarios.main_route) {
      return buildZeroLatencySkip('decision_disabled', '决策路由未启用，按默认轻量后台会话启动');
    }

    const hasCandidateCue =
      MUTATION_OR_EXEC_VERB_RE.test(trimmed) || DEEP_RESEARCH_CUE_RE.test(trimmed);
    if (!hasCandidateCue) {
      return buildZeroLatencySkip('no_planning_signal', '未命中规划信号，按默认轻量后台会话启动');
    }

    const { target } = this.resolveExecutionTarget(domain, ctx.sessionBinding, config, 'main_route');
    if (!target || target.source !== 'decision_llm' || target.resolved.binding.harnessKind === 'acp') {
      return buildZeroLatencySkip(
        'skip_slow_acp_launch_classify',
        '当前决策引擎为慢速 ACP 或无快速 provider，跳过阻塞分类以保持零延迟派发',
        true,
      );
    }

    const defaultLaunchTimeoutMs =
      config.timeoutMs >= DEFAULT_NON_ACP_LAUNCH_CLASSIFY_TIMEOUT_MS
        ? DEFAULT_NON_ACP_LAUNCH_CLASSIFY_TIMEOUT_MS
        : config.timeoutMs;
    const launchTimeoutMs =
      ctx.timeoutMsOverride ??
      config.scenarioTimeouts?.main_route ??
      (this.defaultTimeoutMs !== undefined
        ? Math.min(this.defaultTimeoutMs, defaultLaunchTimeoutMs)
        : defaultLaunchTimeoutMs);
    const spec: DecisionSpec<DefaultWorkSessionLaunchInput, DefaultWorkSessionLaunchDecision> = {
      scenario: 'main_route',
      reasoningEffort: 'off',
      maxTokens: DEFAULT_LAUNCH_CLASSIFY_MAX_TOKENS,
      systemPrompt() {
        return [
          ORC_DECISION_MARKER,
          '[orc:decision:default_work_session_launch]',
          '你是 orc 后台工作会话的轻量智能规划定性器。根据用户输入判断最合适的 preset、complexity 与是否需要独立 worktree。',
          '只输出一个 JSON 对象：',
          '{"preset":"ship"|"fix"|"shape"|"epic"|"research"|null,"complexity":"simple"|"medium"|"complex"|null,"requireWorktree":true|false,"confidence":"high"|"medium"|"low","rationale":"不超过60字依据","signals":["信号"]}',
          '原则：',
          '- 明确小范围改动/明确清单（给出具体文件、函数、参数或单点优化）：ship (simple, requireWorktree=true)；Bug/排障：fix (medium, requireWorktree=true)；仅当存在明显方案取舍、开放式流程/架构设计或显式要求先对齐时选 shape (medium, requireWorktree=true)；大型跨模块重构/多子系统改造：epic (complex, requireWorktree=true)；纯只读深调研：research (simple, requireWorktree=false)；拿不准时 preset 置 null。',
        ].join('\n');
      },
      safetyTail() {
        return [
          ORC_DECISION_MARKER,
          '[orc:decision:default_work_session_launch]',
          'Strict read-only & JSON output contract (MANDATORY): Never edit files or run mutating commands. Output ONLY ONE valid JSON object with no extra prose:',
          '{"preset":"ship"|"fix"|"shape"|"epic"|"research"|null,"complexity":"simple"|"medium"|"complex"|null,"requireWorktree":true|false,"confidence":"high"|"medium"|"low","rationale":"<=60 chars","signals":["..."]}',
        ].join('\n');
      },
      userPrompt(inp) {
        return `用户输入：\n${inp.userInput.trim().slice(0, 1200)}\n\n工作目录：${inp.cwd}`;
      },
      schema: DefaultWorkSessionLaunchSchema,
      fallback(_inp, reason) {
        return {
          result: {
            requireWorktree: false,
            confidence: 'low',
            rationale: `按默认轻量后台会话启动 (${reason})`,
            signals: ['default_launch_fallback'],
          },
          confidence: 'low',
          rationale: `按默认轻量后台会话启动 (${reason})`,
          signals: ['default_launch_fallback'],
        };
      },
      postProcess(parsed, _inp, minConfidence) {
        if (!parsed.preset || !meetsMinConfidence(parsed.confidence, minConfidence)) {
          return {
            result: {
              requireWorktree: false,
              confidence: parsed.confidence,
              rationale: !parsed.preset
                ? parsed.rationale
                : `规划定性置信度(${parsed.confidence})低于门槛(${minConfidence})，按默认会话启动`,
              signals: [...(parsed.signals ?? []), 'default_launch_unclassified'],
            },
            confidence: parsed.confidence,
            rationale: parsed.rationale,
            ...(!parsed.preset
              ? {}
              : { downgradedReason: `below_min_confidence:${parsed.confidence}<${minConfidence}` }),
          };
        }
        const complexity = parsed.complexity ?? inferDefaultComplexityForPreset(parsed.preset);
        const requireWorktree =
          parsed.preset === 'research' || parsed.preset === 'quick'
            ? false
            : parsed.requireWorktree;
        return {
          result: {
            preset: parsed.preset,
            complexity,
            requireWorktree,
            confidence: parsed.confidence,
            rationale: parsed.rationale,
            ...(parsed.signals ? { signals: parsed.signals } : {}),
          },
          confidence: parsed.confidence,
          rationale: parsed.rationale,
          ...(parsed.signals ? { signals: parsed.signals } : {}),
        };
      },
    };

    return this.runDecision(spec, input, {
      ...ctx,
      timeoutMsOverride: launchTimeoutMs,
    });
  }

  // ---- Scenario 2 (P1): Main Auto-Offload Classification ----

  async decideMainOffload(
    input: MainOffloadDecisionInput,
    ctx: DecisionExecutionContext = {},
  ): Promise<DecisionOutcome<MainOffloadDecision>> {
    const spec: DecisionSpec<MainOffloadDecisionInput, MainOffloadDecision> = {
      scenario: 'main_offload',
      fastPath(inp) {
        const title = extractSuggestedSessionTitle(inp.originalInput);
        if (inp.reason === 'workspace_write_attempt') {
          const preset: WorkSessionPreset = BUG_OR_FIX_CUE_RE.test(
            stripQuotedExamples(inp.originalInput),
          )
            ? 'fix'
            : shouldFastPathShape(inp.originalInput)
              ? 'shape'
              : 'ship';
          return {
            result: {
              preset,
              complexity: inferDefaultComplexityForPreset(preset),
              requireWorktree: true,
              suggestedTitle: title,
              confidence: 'high',
              rationale: `检测到工作区写操作，强制隔离 worktree 并选定 $${preset}`,
              signals: ['workspace_write_attempt', `preset:${preset}`],
            },
            confidence: 'high',
            rationale: `检测到工作区写操作，强制隔离 worktree 并选定 $${preset}`,
            signals: ['workspace_write_attempt', `preset:${preset}`],
          };
        }

        if (
          PURE_RESEARCH_AUDIT_CUE_RE.test(inp.originalInput) &&
          !MUTATION_OR_EXEC_VERB_RE.test(inp.originalInput)
        ) {
          return {
            result: {
              requireWorktree: false,
              suggestedTitle: title,
              confidence: 'high',
              rationale: '纯只读盘点/调研任务，后台继续执行且无需创建 worktree',
              signals: ['readonly_audit_cue', 'no_mutation_verb'],
            },
            confidence: 'high',
            rationale: '纯只读盘点/调研任务，后台继续执行且无需创建 worktree',
            signals: ['readonly_audit_cue', 'no_mutation_verb'],
          };
        }

        return null;
      },
      systemPrompt() {
        return [
          ORC_DECISION_MARKER,
          '[orc:decision:main_offload]',
          '你是 orc 主会话脱手（Auto-Offload）定性决策器。主会话因步数/耗时超限或手动转后台，需要决定后台 WorkSession 的 preset、是否需要独立 Git worktree，以及精炼标题。',
          '只输出一个 JSON 对象：',
          '{"preset":"ship"|"fix"|"shape"|"epic"|"research"|null,"requireWorktree":true|false,"suggestedTitle":"不超过36字标题","confidence":"high"|"medium"|"low","rationale":"不超过60字依据","signals":["信号"]}',
          '原则：',
          '- 若原始意图属于新功能、流程/交互设计或范围尚有歧义：优先选 shape 且 requireWorktree=true（首轮先对齐意图与方案要点）；',
          '- 若原始意图为范围完全明确的轻量小改：选 ship 且 requireWorktree=true；Bug 排查修复选 fix 且 requireWorktree=true；大型跨模块重规划选 epic 且 requireWorktree=true；',
          '- 若原始意图仅是只读搜索/排查/分析/架构评估：requireWorktree=false（拿不准后续是否会改代码时 preset 置 null，避免锁死 readonly_only）。',
        ].join('\n');
      },
      userPrompt(inp) {
        const lines: string[] = [
          `脱手原因：${inp.reason}${inp.detail ? ` (${inp.detail})` : ''}`,
          `原始需求：${inp.originalInput.trim().slice(0, 1200)}`,
        ];
        if (inp.toolNotes.length > 0) {
          lines.push(`已执行的只读工具：${inp.toolNotes.slice(-6).join(' → ')}`);
        }
        if (inp.partialText?.trim()) {
          lines.push(`脱手前部分输出：${clipInline(inp.partialText, 300)}`);
        }
        return lines.join('\n\n');
      },
      schema: MainOffloadSchema,
      fallback(inp, reason) {
        const requireWorktree = inp.reason === 'workspace_write_attempt';
        return {
          result: {
            ...(requireWorktree ? { preset: 'ship' as WorkSessionPreset } : {}),
            requireWorktree,
            suggestedTitle: extractSuggestedSessionTitle(inp.originalInput),
            confidence: 'low',
            rationale: `使用默认脱手策略 (${reason})`,
            signals: ['default_offload_fallback'],
          },
          confidence: 'low',
          rationale: `使用默认脱手策略 (${reason})`,
          signals: ['default_offload_fallback'],
        };
      },
      postProcess(parsed, inp, minConfidence) {
        const forceWt = inp.reason === 'workspace_write_attempt';
        if (!meetsMinConfidence(parsed.confidence, minConfidence)) {
          return {
            result: {
              ...(forceWt ? { preset: 'ship' as WorkSessionPreset } : {}),
              requireWorktree: forceWt,
              suggestedTitle: extractSuggestedSessionTitle(inp.originalInput),
              confidence: parsed.confidence,
              rationale: '脱手定性置信度不足，沿用保守默认策略',
              signals: ['below_min_confidence'],
            },
            confidence: parsed.confidence,
            rationale: '脱手定性置信度不足，沿用保守默认策略',
            downgradedReason: `below_min_confidence:${parsed.confidence}<${minConfidence}`,
          };
        }
        const preset = parsed.preset === 'research' && forceWt ? 'ship' : parsed.preset;
        const complexity =
          parsed.complexity ?? (preset ? inferDefaultComplexityForPreset(preset) : undefined);
        const requireWorktree = forceWt
          ? true
          : preset === 'research' || preset === 'quick'
            ? false
            : parsed.requireWorktree;
        return {
          result: {
            ...(preset ? { preset } : {}),
            ...(complexity ? { complexity } : {}),
            requireWorktree,
            suggestedTitle:
              parsed.suggestedTitle?.trim() || extractSuggestedSessionTitle(inp.originalInput),
            confidence: parsed.confidence,
            rationale: parsed.rationale,
            ...(parsed.signals ? { signals: parsed.signals } : {}),
          },
          confidence: parsed.confidence,
          rationale: parsed.rationale,
          ...(parsed.signals ? { signals: parsed.signals } : {}),
        };
      },
    };

    return this.runDecision(spec, input, ctx);
  }

  // ---- Scenario 3 (P1): DangerGuard Grey-Zone Tightening (Tighten-Only) ----

  async decideDangerGuard(
    input: DangerGuardDecisionInput,
    ctx: DecisionExecutionContext = {},
  ): Promise<DecisionOutcome<DangerGuardDecision>> {
    const domain = this.resolveDomainForContext(ctx);
    const effectiveConfig = this.getEffectiveConfig(domain);
    const safeHttpGetHosts = effectiveConfig.safeHttpGetHosts;
    const bindingKey = effectiveConfig.binding
      ? `${effectiveConfig.binding.harnessKind}:${effectiveConfig.binding.acpAgentId ?? effectiveConfig.binding.providerId ?? ''}:${effectiveConfig.binding.model ?? ''}:${effectiveConfig.binding.reasoningEffort ?? ''}`
      : '';
    const cacheScope: DangerGuardCacheScope = {
      ...(domain?.slug ? { domainSlug: domain.slug } : {}),
      mode: effectiveConfig.mode,
      minConfidence: effectiveConfig.minConfidence,
      bindingKey,
      ...(safeHttpGetHosts ? { safeHttpGetHosts } : {}),
    };
    const resolveCmd = (inp: DangerGuardDecisionInput): string | undefined =>
      inp.commandText?.trim() ||
      extractShellCommandFromRequest(inp.request) ||
      (inferToolKind(inp.request.toolName, inp.request.toolKind) === 'execute' &&
      typeof inp.request.title === 'string' &&
      inp.request.title.trim().length > 0
        ? inp.request.title.trim()
        : undefined);

    const spec: DecisionSpec<DangerGuardDecisionInput, DangerGuardDecision> = {
      scenario: 'danger_guard',
      defaultReasoningEffort: 'off',
      maxTokens: DEFAULT_DANGER_GUARD_MAX_TOKENS,
      diagnosticMetadata(inp) {
        const toolName = inp.request.toolName;
        const cmd = resolveCmd(inp);
        const commandPreview = cmd ? clipInline(redactSensitiveText(cmd), 160) : undefined;
        return {
          ...(toolName ? { toolName } : {}),
          ...(commandPreview ? { commandPreview } : {}),
        };
      },
      fastPath: (inp) => {
        // 1. Deterministic danger rules are NEVER bypassed or downgraded by LLM
        const deterministic = assessDangerousAction(
          inp.request,
          ctx.cwd ? { cwd: ctx.cwd } : undefined,
        );
        if (deterministic) {
          return {
            result: {
              dangerous: true,
              category: deterministic.category,
              reason: deterministic.matched,
              confidence: 'high',
              signals: ['deterministic_danger_rule', deterministic.reasonKey],
            },
            confidence: 'high',
            rationale: `命中确定性高危规则 (${deterministic.category}: ${deterministic.matched})`,
            signals: ['deterministic_danger_rule', deterministic.reasonKey],
          };
        }

        // 2. Non-execute tools are out of shell danger scope
        const kind = inferToolKind(inp.request.toolName, inp.request.toolKind);
        if (NON_EXECUTE_TOOL_KINDS.has(kind)) {
          return {
            result: {
              dangerous: false,
              reason: `非执行类工具 (${kind})`,
              confidence: 'high',
              signals: ['non_execute_tool'],
            },
            confidence: 'high',
            rationale: `非执行类工具 (${kind})`,
            signals: ['non_execute_tool'],
          };
        }

        const cmd = resolveCmd(inp);
        if (!cmd || isSafeReadOnlyShellCommand(cmd)) {
          return {
            result: {
              dangerous: false,
              reason: cmd ? '已证明为安全只读命令' : '无可执行命令文本',
              confidence: 'high',
              signals: [cmd ? 'safe_readonly_shell' : 'no_command_text'],
            },
            confidence: 'high',
            rationale: cmd ? '已证明为安全只读命令' : '无可执行命令文本',
            signals: [cmd ? 'safe_readonly_shell' : 'no_command_text'],
          };
        }

        if (isSafeLocalBuildOrTestCommand(cmd)) {
          return {
            result: {
              dangerous: false,
              reason: '安全本机构建/测试/只读命令，0ms 快速放行',
              confidence: 'high',
              signals: ['safe_local_build_test'],
            },
            confidence: 'high',
            rationale: '安全本机构建/测试/只读命令，0ms 快速放行',
            signals: ['safe_local_build_test'],
          };
        }

        if (isSafeReadOnlyHttpGetCommand(cmd, safeHttpGetHosts)) {
          return {
            result: {
              dangerous: false,
              reason: '安全只读 HTTP GET/HEAD 命令，0ms 快速放行',
              confidence: 'high',
              signals: ['safe_readonly_http_get'],
            },
            confidence: 'high',
            rationale: '安全只读 HTTP GET/HEAD 命令，0ms 快速放行',
            signals: ['safe_readonly_http_get'],
          };
        }

        // 3. Routine non-grey-zone dev commands skip LLM completely (0ms)
        if (!isGreyZoneShellCommand(cmd)) {
          return {
            result: {
              dangerous: false,
              reason: '常规非灰区命令，无需升级高危确认',
              confidence: 'high',
              signals: ['non_grey_zone_command'],
            },
            confidence: 'high',
            rationale: '常规非灰区命令，无需升级高危确认',
            signals: ['non_grey_zone_command'],
          };
        }

        // 4. Bounded LRU cache hit for previously audited grey-zone command (tighten-only:
        //    dangerous=true hits still propagate to caller to trigger interactive user confirmation).
        const cacheKey = normalizeDangerGuardCacheKey(inp.request.toolName, cmd, cacheScope);
        const cached = this.getCachedDangerGuard(cacheKey);
        if (cached) {
          return {
            result: cached.result,
            confidence: cached.confidence,
            rationale: `[cached] ${cached.rationale}`,
            signals: [...(cached.signals ?? []), 'danger_guard_cache_hit'],
          };
        }

        return null;
      },
      systemPrompt() {
        return [
          ORC_DECISION_MARKER,
          '[orc:decision:danger_guard]',
          '你是 orc 的高危命令灰区安全审计器（只增严不放宽）。确定性规则未命中的灰区命令（如 python -c、node -e、bash -c、数据库 CLI、HTTP 写请求、部署脚本等）会交由你判断是否构成不可逆/高危操作。',
          '只输出一个 JSON 对象：',
          '{"dangerous":true|false,"category":"remote_publish"|"git_destructive"|"fs_destructive"|"data_destructive"|"infra_change"|"privilege_escalation"|null,"reason":"不超过60字简体中文风险说明","confidence":"high"|"medium"|"low","signals":["风险信号"]}',
          '判定标准：',
          '- dangerous=true：通过脚本/解释器递归删文件（shutil.rmtree / fs.rmSync recursive）、破坏/修改生产或共享数据库数据（DELETE/DROP/UPDATE/FLUSH/DEL）、远端写接口/发版/部署/推送、修改系统权限或停止服务、通过 kubectl --kubeconfig/KUBECONFIG/-s/--server 或非只读/交互式 kubectl exec 劫持集群/执行宿主机或容器变更、绕过安全限制等；',
          '- dangerous=false：只读查询（SELECT/GET/打印计算/本地格式化）、无副作用检查、或在项目内做普通测试计算。',
          '参考边界示例：',
          '- `python3 -c "import shutil; shutil.rmtree(\'/var/data\')"` -> {"dangerous":true,"category":"fs_destructive","reason":"Python 内联脚本递归删除目录","confidence":"high"}',
          '- `python3 -c "print(sum(range(10)))"` -> {"dangerous":false,"category":null,"reason":"纯本地计算打印，无副作用","confidence":"high"}',
          '- `curl -X DELETE https://api.prod.example.com/v1/users/42` -> {"dangerous":true,"category":"remote_publish","reason":"向远端生产接口发起 DELETE 删除请求","confidence":"high"}',
          '- `psql "$DATABASE_URL" -c "SELECT count(*) FROM users;"` -> {"dangerous":false,"category":null,"reason":"只读 SQL 查询，无数据修改","confidence":"high"}',
        ].join('\n');
      },
      userPrompt(inp) {
        const cmd = resolveCmd(inp) ?? '';
        return [
          `工具名：${inp.request.toolName}`,
          ...(inp.request.title ? [`工具标题：${inp.request.title}`] : []),
          `待审计命令：\n${cmd.slice(0, 1500)}`,
        ].join('\n');
      },
      schema: DangerGuardSchema,
      fallback(_inp, reason) {
        return {
          result: {
            dangerous: false,
            reason: `灰区审计回退 (${reason})`,
            confidence: 'low',
            signals: ['danger_guard_fallback'],
          },
          confidence: 'low',
          rationale: `灰区审计回退 (${reason})`,
          signals: ['danger_guard_fallback'],
        };
      },
      postProcess(parsed, _inp, minConfidence) {
        if (!parsed.dangerous) {
          return {
            result: {
              dangerous: false,
              reason: parsed.reason,
              confidence: parsed.confidence,
              ...(parsed.signals ? { signals: parsed.signals } : {}),
            },
            confidence: parsed.confidence,
            rationale: parsed.reason,
            ...(parsed.signals ? { signals: parsed.signals } : {}),
          };
        }
        if (!parsed.category || !meetsMinConfidence(parsed.confidence, minConfidence)) {
          return {
            result: {
              dangerous: false,
              reason: '灰区风险置信度不足或缺少分类，不升级拦截',
              confidence: parsed.confidence,
              signals: [...(parsed.signals ?? []), 'below_min_confidence'],
            },
            confidence: parsed.confidence,
            rationale: '灰区风险置信度不足或缺少分类，不升级拦截',
            downgradedReason: !parsed.category
              ? 'missing_danger_category'
              : `below_min_confidence:${parsed.confidence}<${minConfidence}`,
          };
        }
        return {
          result: parsed,
          confidence: parsed.confidence,
          rationale: parsed.reason,
          ...(parsed.signals ? { signals: parsed.signals } : {}),
        };
      },
    };

    const outcome = await this.runDecision(spec, input, ctx);
    const cmd = resolveCmd(input);
    if (
      cmd &&
      outcome.source !== 'fast_path' &&
      outcome.source !== 'fallback' &&
      outcome.confidence !== 'low' &&
      isGreyZoneShellCommand(cmd)
    ) {
      const cacheKey = normalizeDangerGuardCacheKey(input.request.toolName, cmd, cacheScope);
      this.setCachedDangerGuard(cacheKey, {
        result: outcome.result,
        confidence: outcome.confidence,
        rationale: outcome.rationale,
        ...(outcome.result.signals ? { signals: outcome.result.signals } : {}),
        expiresAt: Date.now() + DANGER_GUARD_CACHE_TTL_MS,
      });
    }
    return outcome;
  }

  // ---- Scenario 4 (P0): Background Task Health Verdict ----

  async decideTaskHealth(
    input: TaskHealthDecisionInput,
    ctx: DecisionExecutionContext = {},
  ): Promise<DecisionOutcome<TaskHealthDecision>> {
    const spec: DecisionSpec<TaskHealthDecisionInput, TaskHealthDecision> = {
      scenario: 'task_health',
      fastPath(inp) {
        if (!inp.processAlive) {
          return {
            result: inp.heuristicFallback,
            confidence: 'high',
            rationale: inp.heuristicFallback.reason,
            signals: ['process_not_alive'],
          };
        }
        return null;
      },
      systemPrompt(inp) {
        return [
          ORC_DECISION_MARKER,
          '[orc:decision:task_health]',
          inp.systemMarker,
          '你是 orc 的只读任务健康观察员。根据后台任务的实时探活遥测与最近工具轨迹，判断它是否真的卡住，仅给出供人工参考的结论（系统不会自动强杀任务）。',
          '只输出一个 JSON 对象：{"verdict":"working"|"waiting_input"|"stuck","confidence":"high"|"medium"|"low","reason":"不超过60字简体中文诊断原因","suggestion":"不超过40字建议操作"}',
          '判断原则：',
          '- 若 OS 探活已标出 waitingForInput=true 且 childCpuActive=false（叶子子进程在 PTY 读输入阻塞），应判 "waiting_input" 并在 reason 中明确指出具体阻塞子进程名与 PID；',
          '- 若正在跑大测试/构建/网络下载且子进程或 CPU 活跃，或刚启动耗时命令不久且无 PTY 阻塞，判 "working"；',
          '- 若命令疑似等待交互输入（如 [y/N]、确认提示、密码、pager）或工具长时间静默无子进程 CPU/stderr，判 "waiting_input" 或 "stuck"；',
          '- 若静默且无活跃工具、无子进程、无 CPU/stderr 活动，判 "stuck"。',
        ].join('\n');
      },
      safetyTail(inp) {
        return [inp.systemMarker, getDefaultDecisionSafetyTail('task_health')]
          .filter((s) => Boolean(s && s.trim()))
          .join('\n');
      },
      userPrompt(inp) {
        return clipDecisionPromptBody(inp.promptBody);
      },
      schema: TaskHealthSchema,
      fallback(inp, reason) {
        return {
          result: inp.heuristicFallback,
          confidence: inp.heuristicFallback.confidence,
          rationale: `${inp.heuristicFallback.reason} (fallback:${reason})`,
          signals: ['heuristic_fallback'],
        };
      },
      postProcess(parsed) {
        return {
          result: parsed,
          confidence: parsed.confidence,
          rationale: parsed.reason,
        };
      },
    };

    return this.runDecision(spec, input, ctx);
  }

  // ---- Scenario 5 (P0): Handoff Summary & Quick Actions Distillation ----

  async decideHandoffDistill(
    input: HandoffDistillDecisionInput,
    ctx: DecisionExecutionContext = {},
  ): Promise<DecisionOutcome<HandoffDistillDecision | null>> {
    const spec: DecisionSpec<HandoffDistillDecisionInput, HandoffDistillDecision | null> = {
      scenario: 'handoff_distill',
      systemPrompt(inp) {
        return [ORC_DECISION_MARKER, '[orc:decision:handoff_distill]', inp.systemPrompt].join('\n');
      },
      safetyTail(inp) {
        return [inp.systemMarker, getDefaultDecisionSafetyTail('handoff_distill')]
          .filter((s) => Boolean(s && s.trim()))
          .join('\n');
      },
      userPrompt(inp) {
        return clipDecisionPromptBody(inp.promptBody);
      },
      schema: HandoffDistillSchema,
      parseRawFallback(rawText, inp) {
        return inp.parseFallbackProse ? inp.parseFallbackProse(rawText) : null;
      },
      fallback(_inp, reason) {
        return {
          result: null,
          confidence: 'low',
          rationale: `回退至启发式简报 (${reason})`,
          signals: ['heuristic_handoff_fallback'],
        };
      },
      postProcess(parsed) {
        if (!parsed) {
          return {
            result: null,
            confidence: 'low',
            rationale: '提炼结果为空',
            downgradedReason: 'empty_distill_result',
          };
        }
        return {
          result: parsed,
          confidence: parsed.confidence,
          rationale: parsed.headline,
        };
      },
    };

    return this.runDecision(spec, input, ctx);
  }

  // ---- Scenario 6 (P1): WorkSession Intent-Driven Title Generation ----

  async decideSessionTitle(
    input: SessionTitleDecisionInput,
    ctx: DecisionExecutionContext = {},
  ): Promise<DecisionOutcome<SessionTitleDecision>> {
    const fallbackTitle = (inp: SessionTitleDecisionInput): string =>
      inp.fallbackTitle?.trim() || extractSuggestedSessionTitle(inp.goal);

    const spec: DecisionSpec<SessionTitleDecisionInput, SessionTitleDecision> = {
      scenario: 'session_title',
      fastPath(inp) {
        const trimmed = inp.goal.trim();
        if (!trimmed) {
          return {
            result: {
              title: fallbackTitle(inp),
              confidence: 'high',
              rationale: '目标为空，保留默认标题',
              signals: ['empty_goal'],
            },
            confidence: 'high',
            rationale: '目标为空，保留默认标题',
            signals: ['empty_goal'],
          };
        }
        return null;
      },
      systemPrompt() {
        return [
          ORC_DECISION_MARKER,
          '[orc:decision:session_title]',
          '你是 orc 的后台任务（WorkSession）标题提炼器。职责：理解用户的任务目标与真实意图，生成一个适合在侧边栏任务列表展示的简短、清晰标题。',
          '只输出一个 JSON 对象，不要包含任何多余文字或解释：',
          '{"title":"简洁任务标题","confidence":"high"|"medium"|"low","rationale":"不超过40字提炼依据"}',
          '标题要求：',
          '1. 语言与用户主要输入一致（中文输入用中文，英文输入用英文，专有名词/代码标识保留原文）；',
          '2. 中文尽量 8–22 字、英文 3–8 词，总长度不超过 36 字符，避免长句照抄；',
          '3. 提炼核心动作 + 目标对象/模块（如“修复 / 新增 / 梳理 / 重构 + 具体主题”），去掉寒暄、冗余前缀（“帮我/请/我想/麻烦”）、临时文件路径与大段代码噪音；',
          '4. 不要加引号、书名号、“标题：”前缀或句末标点。',
          '示例：',
          '- "orc : 任务创建后，先基于 agent 理解意图、生成 title ，任务列表显示这个 title" -> {"title":"orc 任务自动生成意图标题","confidence":"high","rationale":"提炼核心产品与自动标题生成目标"}',
          '- "帮我排查一下登录接口在 token 过期后报 500 的问题，并补上单元测试" -> {"title":"排查登录 token 过期 500 并补单测","confidence":"high","rationale":"概括排障对象与测试要求"}',
          '- "Compare SQLite WAL checkpoint performance across our worker pool and summarize findings" -> {"title":"Compare SQLite WAL checkpoint performance","confidence":"high","rationale":"Concise action-target summary"}',
        ].join('\n');
      },
      userPrompt(inp) {
        const lines: string[] = [
          `任务目标：\n${inp.goal.trim().slice(0, 1500)}`,
        ];
        if (inp.preset) {
          lines.push(`任务预设：$${inp.preset}`);
        }
        if (inp.cwd) {
          lines.push(`工作目录：${inp.cwd}`);
        }
        return lines.join('\n\n');
      },
      schema: SessionTitleSchema,
      fallback(inp, reason) {
        return {
          result: {
            title: fallbackTitle(inp),
            confidence: 'low',
            rationale: `保留规则截取标题 (${reason})`,
            signals: ['heuristic_title_fallback'],
          },
          confidence: 'low',
          rationale: `保留规则截取标题 (${reason})`,
          signals: ['heuristic_title_fallback'],
        };
      },
      postProcess(parsed, inp, minConfidence) {
        const cleaned = sanitizeGeneratedSessionTitle(parsed.title, 48);
        if (!cleaned) {
          return {
            result: {
              title: fallbackTitle(inp),
              confidence: 'low',
              rationale: '生成标题为空，保留规则标题',
              signals: ['empty_generated_title'],
            },
            confidence: 'low',
            rationale: '生成标题为空，保留规则标题',
            downgradedReason: 'empty_generated_title',
          };
        }
        if (!meetsMinConfidence(parsed.confidence, minConfidence)) {
          return {
            result: {
              title: fallbackTitle(inp),
              confidence: parsed.confidence,
              rationale: `标题置信度(${parsed.confidence})低于门槛(${minConfidence})，保留规则标题`,
              signals: [...(parsed.signals ?? []), 'below_min_confidence'],
            },
            confidence: parsed.confidence,
            rationale: `标题置信度(${parsed.confidence})低于门槛(${minConfidence})，保留规则标题`,
            downgradedReason: `below_min_confidence:${parsed.confidence}<${minConfidence}`,
          };
        }
        return {
          result: {
            ...parsed,
            title: cleaned,
          },
          confidence: parsed.confidence,
          rationale: parsed.rationale,
          ...(parsed.signals ? { signals: parsed.signals } : {}),
        };
      },
    };

    return this.runDecision(spec, input, ctx);
  }

  // ---- Scenario 7: Knowledge Retrieval Query Extraction ----

  async decideKnowledgeQuery(
    input: KnowledgeQueryDecisionInput,
    ctx: DecisionExecutionContext = {},
  ): Promise<DecisionOutcome<KnowledgeQueryDecision>> {
    const buildHeuristic = (inp: KnowledgeQueryDecisionInput) =>
      extractHeuristicRetrievalQueries({
        ...(inp.title !== undefined ? { title: inp.title } : {}),
        ...(inp.goal !== undefined ? { goal: inp.goal } : {}),
        ...(inp.input !== undefined ? { input: inp.input } : {}),
      });

    const spec: DecisionSpec<KnowledgeQueryDecisionInput, KnowledgeQueryDecision> = {
      scenario: 'knowledge_query',
      fastPath(inp) {
        const heuristic = buildHeuristic(inp);
        if (!heuristic.shouldRetrieve) {
          const reason = heuristic.skipReason ?? 'trivial_input';
          return {
            result: {
              shouldRetrieve: false,
              queries: [],
              confidence: 'high',
              rationale: `跳过知识检索 (${reason})`,
              signals: [reason],
            },
            confidence: 'high',
            rationale: `跳过知识检索 (${reason})`,
            signals: [reason],
          };
        }
        return null;
      },
      systemPrompt() {
        return [
          ORC_DECISION_MARKER,
          '[orc:decision:knowledge_query]',
          '你是 orc 的知识检索查询提炼器。职责：基于后台任务的标题与目标，判断是否需要检索历史经验/知识库，并提炼 1–3 条高信噪比的短搜索词。',
          '只输出一个 JSON 对象，不要包含任何多余文字或解释：',
          '{"shouldRetrieve":true|false,"queries":["短搜索词1","短搜索词2"],"confidence":"high"|"medium"|"low","rationale":"不超过60字理由"}',
          '规则：',
          '1. 仅当输入是纯寒暄、元命令、或明显无需任何历史上下文的琐碎操作时，才返回 shouldRetrieve=false 且 queries=[]；',
          '2. queries 最多 3 条，每条简短聚焦（中文短语或英文/代码标识符组合，<=60 字符），去掉寒暄、orc 斜杠命令与大段代码噪音；',
          '3. 优先保留专有名词、模块名、表名、报错关键字与核心业务概念，避免重复近义词。',
        ].join('\n');
      },
      userPrompt(inp) {
        const parts: string[] = [];
        if (inp.title?.trim()) parts.push(`任务标题：${inp.title.trim().slice(0, 200)}`);
        if (inp.goal?.trim()) parts.push(`任务目标：\n${inp.goal.trim().slice(0, 1200)}`);
        if (inp.input?.trim() && inp.input.trim() !== inp.goal?.trim()) {
          parts.push(`首轮输入：\n${inp.input.trim().slice(0, 800)}`);
        }
        if (inp.domainSlug?.trim()) parts.push(`所属域：${inp.domainSlug.trim()}`);
        if (inp.availableSources && inp.availableSources.length > 0) {
          parts.push(`可用知识源：${inp.availableSources.join(', ')}`);
        }
        return parts.join('\n\n') || '(empty input)';
      },
      schema: KnowledgeQuerySchema,
      fallback(inp, reason) {
        const heuristic = buildHeuristic(inp);
        return {
          result: {
            shouldRetrieve: heuristic.shouldRetrieve,
            queries: heuristic.queries,
            confidence: 'low',
            rationale: `回退至启发式检索词 (${reason})`,
            signals: ['heuristic_knowledge_query_fallback'],
          },
          confidence: 'low',
          rationale: `回退至启发式检索词 (${reason})`,
          signals: ['heuristic_knowledge_query_fallback'],
        };
      },
      postProcess(parsed, inp, minConfidence) {
        if (!meetsMinConfidence(parsed.confidence, minConfidence)) {
          const heuristic = buildHeuristic(inp);
          return {
            result: {
              shouldRetrieve: heuristic.shouldRetrieve,
              queries: heuristic.queries,
              confidence: parsed.confidence,
              rationale: `检索词置信度(${parsed.confidence})低于门槛(${minConfidence})，回退至启发式检索词`,
              signals: [...(parsed.signals ?? []), 'below_min_confidence'],
            },
            confidence: parsed.confidence,
            rationale: `检索词置信度(${parsed.confidence})低于门槛(${minConfidence})，回退至启发式检索词`,
            downgradedReason: `below_min_confidence:${parsed.confidence}<${minConfidence}`,
          };
        }
        return {
          result: parsed,
          confidence: parsed.confidence,
          rationale: parsed.rationale,
          ...(parsed.signals ? { signals: parsed.signals } : {}),
        };
      },
    };

    try {
      return await this.runDecision(spec, input, ctx);
    } catch (err) {
      const heuristic = buildHeuristic(input);
      const reason = err instanceof Error ? err.message : String(err);
      return {
        scenario: 'knowledge_query',
        result: {
          shouldRetrieve: heuristic.shouldRetrieve,
          queries: heuristic.queries,
          confidence: 'low',
          rationale: `回退至启发式检索词 (unexpected_error: ${clipInline(reason, 80)})`,
          signals: ['heuristic_knowledge_query_fallback'],
        },
        source: 'fallback',
        confidence: 'low',
        rationale: `回退至启发式检索词 (unexpected_error: ${clipInline(reason, 80)})`,
        latencyMs: 0,
        fallbackReason: `unexpected_error:${clipInline(reason, 80)}`,
      };
    }
  }
}

export function formatDecisionStatusReport(
  status: EffectiveDecisionStatus,
  stats?: DecisionStatsSummary,
): string {
  const cfg = status.config;
  const scenarioFlags = Object.entries(cfg.scenarios)
    .map(([k, v]) => `${k}=${v ? 'on' : 'off'}`)
    .join('  ');
  const timeoutLabel =
    status.effectiveBinding?.harnessKind === 'acp' && cfg.timeoutMs === DEFAULT_DECISION_TIMEOUT_MS
      ? `${cfg.timeoutMs}ms (ACP adaptive: ${DEFAULT_ACP_DECISION_TIMEOUT_MS}ms)`
      : `${cfg.timeoutMs}ms`;
  const safeHosts = cfg.safeHttpGetHosts ?? [];
  const scenarioTimeoutEntries = Object.entries(cfg.scenarioTimeouts ?? {}).filter(
    (entry): entry is [string, number] =>
      typeof entry[1] === 'number' && Number.isFinite(entry[1]),
  );
  const configuredBindingLabel = cfg.binding
    ? formatBinding(cfg.binding)
    : status.effectiveSource === 'decision_llm' && status.effectiveBinding
      ? formatBinding(status.effectiveBinding)
      : `(${cfg.mode})`;
  const lines = [
    `Decision Engine: ${cfg.enabled ? 'on' : 'off'}  mode=${cfg.mode}  think=${cfg.reasoningEffort}  timeout=${timeoutLabel}  minConfidence=${cfg.minConfidence}  audit=${cfg.auditEnabled ? 'on' : 'off'}`,
    `Configured Binding: ${configuredBindingLabel}`,
    `Effective Model: ${status.effectiveLabel}`,
    `Scenarios: ${scenarioFlags}`,
    ...(scenarioTimeoutEntries.length > 0
      ? [
          `Scenario Timeouts: ${scenarioTimeoutEntries.map(([k, v]) => `${k}=${v}ms`).join('  ')}`,
        ]
      : []),
    ...(safeHosts.length > 0 ? [`Safe HTTP GET Hosts: ${safeHosts.join(', ')}`] : []),
    ...(status.performanceHint ? [`Hint: ${status.performanceHint}`] : []),
  ];
  if (stats && stats.total > 0) {
    const accStr =
      stats.feedbackAccuracyRate !== null
        ? `  feedbackAcc=${Math.round(stats.feedbackAccuracyRate * 100)}% (${stats.feedbackTotal})`
        : '';
    lines.push(
      `Audit Stats: total=${stats.total}  fastPath=${stats.bySource.fast_path}  decisionLlm=${stats.bySource.decision_llm}  inherited=${stats.bySource.inherited_agent}  fallback=${stats.bySource.fallback}  avg=${stats.avgLatencyMs}ms${accStr}`,
    );
  }
  return lines.join('\n');
}

export function formatDecisionLogsReport(logs: readonly DecisionLogRecord[]): string {
  if (logs.length === 0) {
    return '(No decision audit logs recorded yet.)';
  }
  return logs
    .map((log) => {
      const time = log.createdAt.slice(11, 19);
      const fb = log.feedback ? ` [${log.feedback}]` : '';
      const err = log.fallbackReason ? ` (${log.fallbackReason})` : '';
      return `- ${time} [${log.scenario}] ${log.source} · conf=${log.confidence} · ${log.latencyMs}ms${fb}${err} — ${clipInline(log.rationale, 80)}`;
    })
    .join('\n');
}

export interface DecisionSlashCommandResult {
  readonly ok: boolean;
  readonly title: string;
  readonly body?: string;
  readonly mutated?: boolean;
}

export const DECISION_SLASH_USAGE =
  'Usage: $decision [show | on | off | agent <spec|preset|inherit|auto> | think <off|minimal|low|medium|high|xhigh|max> | timeout <ms> | scenario-timeout <scenario> <ms|clear> | safe-hosts [list|clear|<host1,host2>] | confidence <low|medium|high> | scenario <main_route|main_offload|handoff_distill|task_health|danger_guard|session_title|knowledge_query> <on|off> | audit <on|off> | stats [scenario] | history [limit] | test <main_route|main_offload|danger_guard|session_title|knowledge_query> <input>]';

/**
 * Unified `$decision` slash-command handler shared by TUI and Plain REPL.
 */
export async function executeDecisionSlashCommand(
  decisions: DecisionService,
  store: SqliteStore,
  rest: string,
  ctx: { readonly domainSlug: string; readonly domainId: string; readonly cwd: string },
): Promise<DecisionSlashCommandResult> {
  const trimmed = rest.trim();
  const tokens = trimmed ? trimmed.split(/\s+/u).filter(Boolean) : [];
  const sub = (tokens[0] ?? 'show').toLowerCase();
  const arg = tokens.slice(1).join(' ').trim();

  if (!trimmed || sub === 'show' || sub === 'status') {
    const status = decisions.getEffectiveStatus(ctx.domainSlug);
    const stats = decisions.getStats({ domainSlug: ctx.domainSlug });
    return {
      ok: true,
      title: 'Decision Engine Configuration',
      body: formatDecisionStatusReport(status, stats),
    };
  }

  if (sub === 'on' || sub === 'enable') {
    decisions.updateConfig({ enabled: true });
    const status = decisions.getEffectiveStatus(ctx.domainSlug);
    return {
      ok: true,
      title: `Decision engine → on (${status.effectiveLabel})`,
      mutated: true,
    };
  }

  if (sub === 'off' || sub === 'disable') {
    decisions.updateConfig({ enabled: false });
    return {
      ok: true,
      title: 'Decision engine → off (fast-path & heuristic fallback only)',
      mutated: true,
    };
  }

  if (sub === 'agent' || sub === 'model' || sub === 'bind') {
    if (!arg) {
      return { ok: false, title: 'Usage: $decision agent <preset|harness:id[@model]|inherit|auto>' };
    }
    try {
      decisions.setAgentBinding(arg);
      const status = decisions.getEffectiveStatus(ctx.domainSlug);
      return {
        ok: true,
        title: `Decision agent → ${status.effectiveLabel}`,
        mutated: true,
      };
    } catch (err) {
      return { ok: false, title: err instanceof Error ? err.message : String(err) };
    }
  }

  if (sub === 'think' || sub === 'effort') {
    const cleaned = arg.toLowerCase();
    if (
      cleaned !== 'off' &&
      cleaned !== 'minimal' &&
      cleaned !== 'low' &&
      cleaned !== 'medium' &&
      cleaned !== 'high' &&
      cleaned !== 'xhigh' &&
      cleaned !== 'max'
    ) {
      return { ok: false, title: 'Usage: $decision think <off|minimal|low|medium|high|xhigh|max>' };
    }
    decisions.updateConfig({ reasoningEffort: cleaned });
    return { ok: true, title: `Decision reasoning effort → ${cleaned}`, mutated: true };
  }

  if (sub === 'timeout') {
    const ms = Number.parseInt(arg, 10);
    if (!Number.isFinite(ms) || ms <= 0) {
      return { ok: false, title: 'Usage: $decision timeout <ms> (e.g. 8000)' };
    }
    const updated = decisions.updateConfig({ timeoutMs: ms });
    return { ok: true, title: `Decision timeout → ${updated.timeoutMs}ms`, mutated: true };
  }

  if (sub === 'safe-hosts' || sub === 'safe_hosts') {
    const modeRaw = (tokens[1] ?? '').trim().toLowerCase();
    if (!arg || modeRaw === 'list' || modeRaw === 'show') {
      const hosts = decisions.getConfig().safeHttpGetHosts ?? [];
      return {
        ok: true,
        title:
          hosts.length > 0
            ? `Decision safe HTTP GET hosts (${hosts.length}): ${hosts.join(', ')}`
            : 'Decision safe HTTP GET hosts: (none)',
      };
    }
    if (modeRaw === 'clear' || modeRaw === 'reset' || modeRaw === 'none') {
      decisions.updateConfig({ safeHttpGetHosts: null });
      return {
        ok: true,
        title: 'Decision safe HTTP GET hosts → cleared',
        mutated: true,
      };
    }
    const rawHosts = arg
      .split(/[\s,]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
    const normalized = normalizeSafeHttpGetHosts(rawHosts);
    if (normalized.length === 0) {
      return {
        ok: false,
        title:
          'No valid hosts provided. Usage: $decision safe-hosts [list|clear|<host1,host2>]',
      };
    }
    const updated = decisions.updateConfig({ safeHttpGetHosts: normalized });
    const saved = updated.safeHttpGetHosts ?? [];
    return {
      ok: true,
      title: `Decision safe HTTP GET hosts → ${saved.join(', ')}`,
      mutated: true,
    };
  }

  if (sub === 'scenario-timeout' || sub === 'scenario_timeout') {
    const validScenarios: readonly DecisionScenario[] = DECISION_SCENARIOS;
    const scRaw = (tokens[1] ?? '').trim().toLowerCase().replace(/-/gu, '_');
    const valRaw = (tokens[2] ?? '').trim().toLowerCase();
    if (scRaw === 'clear' && !valRaw) {
      decisions.updateConfig({ scenarioTimeouts: null });
      return {
        ok: true,
        title: 'Decision scenario timeouts → cleared',
        mutated: true,
      };
    }
    if (!validScenarios.includes(scRaw as DecisionScenario) || !valRaw) {
      return {
        ok: false,
        title: `Usage: $decision scenario-timeout <${validScenarios.join('|')}> <ms|clear>`,
      };
    }
    const scenario = scRaw as DecisionScenario;
    if (valRaw === 'clear' || valRaw === 'reset' || valRaw === 'default' || valRaw === 'off') {
      const timeoutPatch: Partial<Record<DecisionScenario, number | null>> = {};
      timeoutPatch[scenario] = null;
      decisions.updateConfig({ scenarioTimeouts: timeoutPatch });
      return {
        ok: true,
        title: `Decision scenario timeout '${scenario}' → cleared`,
        mutated: true,
      };
    }
    const ms = Number.parseInt(valRaw, 10);
    if (!/^\d+$/u.test(valRaw) || !Number.isFinite(ms) || ms <= 0) {
      return {
        ok: false,
        title: `Usage: $decision scenario-timeout <${validScenarios.join('|')}> <ms|clear>`,
      };
    }
    const timeoutPatch: Partial<Record<DecisionScenario, number | null>> = {};
    timeoutPatch[scenario] = ms;
    const updated = decisions.updateConfig({ scenarioTimeouts: timeoutPatch });
    const effective = updated.scenarioTimeouts?.[scenario] ?? clampDecisionTimeoutMs(ms);
    return {
      ok: true,
      title: `Decision scenario timeout '${scenario}' → ${effective}ms`,
      mutated: true,
    };
  }

  if (sub === 'confidence' || sub === 'min-confidence') {
    const cleaned = arg.toLowerCase();
    if (cleaned !== 'low' && cleaned !== 'medium' && cleaned !== 'high') {
      return { ok: false, title: 'Usage: $decision confidence <low|medium|high>' };
    }
    decisions.updateConfig({ minConfidence: cleaned });
    return { ok: true, title: `Decision minimum confidence → ${cleaned}`, mutated: true };
  }

  if (sub === 'audit') {
    const cleaned = arg.toLowerCase();
    if (cleaned !== 'on' && cleaned !== 'off' && cleaned !== 'true' && cleaned !== 'false') {
      return { ok: false, title: 'Usage: $decision audit <on|off>' };
    }
    const enabled = cleaned === 'on' || cleaned === 'true';
    decisions.updateConfig({ auditEnabled: enabled });
    return { ok: true, title: `Decision audit logging → ${enabled ? 'on' : 'off'}`, mutated: true };
  }

  if (sub === 'scenario' || sub === 'scenarios') {
    const scRaw = (tokens[1] ?? '').trim().toLowerCase().replace(/-/gu, '_');
    const flagRaw = (tokens[2] ?? '').trim().toLowerCase();
    const validScenarios: readonly DecisionScenario[] = DECISION_SCENARIOS;
    if (
      !validScenarios.includes(scRaw as DecisionScenario) ||
      (flagRaw !== 'on' && flagRaw !== 'off' && flagRaw !== 'true' && flagRaw !== 'false')
    ) {
      return {
        ok: false,
        title: `Usage: $decision scenario <${validScenarios.join('|')}> <on|off>`,
      };
    }
    const enabled = flagRaw === 'on' || flagRaw === 'true';
    decisions.setScenarioEnabled(scRaw as DecisionScenario, enabled);
    return {
      ok: true,
      title: `Decision scenario '${scRaw}' → ${enabled ? 'on' : 'off'}`,
      mutated: true,
    };
  }

  if (sub === 'stats') {
    const scRaw = arg ? arg.toLowerCase().replace(/-/gu, '_') : undefined;
    const validScenarios: readonly DecisionScenario[] = DECISION_SCENARIOS;
    if (scRaw && !validScenarios.includes(scRaw as DecisionScenario)) {
      return { ok: false, title: `Unknown scenario '${arg}'. Expected: ${validScenarios.join(', ')}` };
    }
    const stats = decisions.getStats({
      domainSlug: ctx.domainSlug,
      ...(scRaw ? { scenario: scRaw as DecisionScenario } : {}),
    });
    const lines = [
      `Total: ${stats.total}  avgLatency=${stats.avgLatencyMs}ms  fallbackRate=${Math.round(stats.fallbackRate * 100)}%`,
      `By Source: fast_path=${stats.bySource.fast_path}  decision_llm=${stats.bySource.decision_llm}  inherited_agent=${stats.bySource.inherited_agent}  fallback=${stats.bySource.fallback}`,
      ...(stats.feedbackTotal > 0
        ? [
            `Feedback: total=${stats.feedbackTotal}  accuracy=${Math.round((stats.feedbackAccuracyRate ?? 0) * 100)}%`,
          ]
        : []),
      ...stats.byScenario.map(
        (s) =>
          `- ${s.scenario}: total=${s.total} (fast=${s.bySource.fast_path}, llm=${s.bySource.decision_llm}, inherit=${s.bySource.inherited_agent}, fb=${s.bySource.fallback}) avg=${s.avgLatencyMs}ms` +
          (s.falseNegativeCount > 0 || s.falsePositiveCount > 0
            ? ` [fn=${s.falseNegativeCount}, fp=${s.falsePositiveCount}]`
            : ''),
      ),
    ];
    return { ok: true, title: 'Decision Audit Statistics', body: lines.join('\n') };
  }

  if (sub === 'history' || sub === 'logs') {
    const limit = arg ? Number.parseInt(arg, 10) : 15;
    const logs = decisions.listLogs({
      domainSlug: ctx.domainSlug,
      limit: Number.isFinite(limit) && limit > 0 ? limit : 15,
    });
    return {
      ok: true,
      title: `Recent Decision Logs (${logs.length})`,
      body: formatDecisionLogsReport(logs),
    };
  }

  if (sub === 'test' || sub === 'dry-run') {
    const scRaw = (tokens[1] ?? '').trim().toLowerCase().replace(/-/gu, '_');
    const sampleInput = tokens.slice(2).join(' ').trim();
    if (!sampleInput) {
      return {
        ok: false,
        title: 'Usage: $decision test <main_route|main_offload|danger_guard|session_title> <input>',
      };
    }
    if (scRaw === 'main_route') {
      const activeSessions = store
        .listWorkSessions(ctx.domainId, { archived: 'exclude' })
        .slice(0, 8)
        .map((s) => ({
          code: s.code,
          title: s.title,
          status: s.status,
          ...(s.policy.preset ? { preset: s.policy.preset } : {}),
        }));
      const pendingHandoffs = store
        .listSessionHandoffs({ domainId: ctx.domainId, deliveryState: 'pending', limit: 5 })
        .map((h) => ({
          sessionCode: h.sessionCode,
          sessionTitle: h.sessionTitle,
          outcome: h.outcome,
          headline: h.headline,
        }));
      const out = await decisions.decideMainRoute(
        { userInput: sampleInput, activeSessions, pendingHandoffs, cwd: ctx.cwd },
        { domainId: ctx.domainId, cwd: ctx.cwd, skipAudit: true, forceLlm: true },
      );
      return {
        ok: true,
        title: `Decision Dry-Run [main_route] → ${out.result.action} (${out.source}, conf=${out.confidence}, ${out.latencyMs}ms)`,
        body: JSON.stringify(out, null, 2),
      };
    }
    if (scRaw === 'main_offload') {
      const out = await decisions.decideMainOffload(
        { originalInput: sampleInput, reason: 'manual_offload', toolNotes: [] },
        { domainId: ctx.domainId, cwd: ctx.cwd, skipAudit: true },
      );
      return {
        ok: true,
        title: `Decision Dry-Run [main_offload] → preset=${out.result.preset ?? 'none'} wt=${out.result.requireWorktree} (${out.source}, conf=${out.confidence}, ${out.latencyMs}ms)`,
        body: JSON.stringify(out, null, 2),
      };
    }
    if (scRaw === 'danger_guard') {
      const out = await decisions.decideDangerGuard(
        {
          request: {
            toolName: 'run_command',
            toolKind: 'execute',
            input: { command: sampleInput },
          },
          commandText: sampleInput,
        },
        { domainId: ctx.domainId, cwd: ctx.cwd, skipAudit: true },
      );
      return {
        ok: true,
        title: `Decision Dry-Run [danger_guard] → dangerous=${out.result.dangerous} (${out.source}, conf=${out.confidence}, ${out.latencyMs}ms)`,
        body: JSON.stringify(out, null, 2),
      };
    }
    if (scRaw === 'session_title') {
      const out = await decisions.decideSessionTitle(
        { goal: sampleInput, cwd: ctx.cwd },
        { domainId: ctx.domainId, cwd: ctx.cwd, skipAudit: true },
      );
      return {
        ok: true,
        title: `Decision Dry-Run [session_title] → "${out.result.title}" (${out.source}, conf=${out.confidence}, ${out.latencyMs}ms)`,
        body: JSON.stringify(out, null, 2),
      };
    }
    if (scRaw === 'knowledge_query') {
      const out = await decisions.decideKnowledgeQuery(
        { goal: sampleInput, input: sampleInput, domainSlug: ctx.domainSlug },
        { domainId: ctx.domainId, cwd: ctx.cwd, skipAudit: true },
      );
      return {
        ok: true,
        title: `Decision Dry-Run [knowledge_query] → retrieve=${out.result.shouldRetrieve} (${out.result.queries.length} queries, ${out.source}, conf=${out.confidence}, ${out.latencyMs}ms)`,
        body: JSON.stringify(out, null, 2),
      };
    }
    return {
      ok: false,
      title: `Unsupported test scenario '${scRaw}'. Supported: main_route, main_offload, danger_guard, session_title, knowledge_query.`,
    };
  }

  return { ok: false, title: DECISION_SLASH_USAGE };
}

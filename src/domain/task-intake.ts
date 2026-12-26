import {
  inferTierFromPolicy,
  resolveTaskPolicy,
  type TaskExecutionPolicy,
  type TaskTier,
} from './task-state-machine.js';

export type TaskIntakeClassification = 'conversation' | 'task_candidate' | 'long_horizon_task';
export type TaskIntakeConfidence = 'low' | 'medium' | 'high';

export interface TaskIntakeAssessment {
  readonly classification: TaskIntakeClassification;
  readonly shouldAutoCreate: boolean;
  readonly shouldDispatchBackground: boolean;
  readonly recommendedTier: TaskTier;
  readonly recommendedPolicy: TaskExecutionPolicy;
  readonly suggestedTitle: string;
  readonly confidence: TaskIntakeConfidence;
  readonly signals: readonly string[];
  readonly routeReason: string;
}

export interface InTurnEscalationObservation {
  readonly todoCount: number;
  readonly writeDelegationCount: number;
  readonly mutatingToolCallCount: number;
  readonly consultRoleCount: number;
  readonly userInput: string;
}

const PURE_CONVERSATION_EXACT = new Set([
  'hi',
  'hello',
  'hey',
  'thanks',
  'thank you',
  'ok',
  'okay',
  'yes',
  'no',
  'sure',
  'continue',
  'go on',
  '你好',
  '您好',
  '谢谢',
  '好的',
  '好',
  '行',
  '确认',
  '继续',
  '收到',
  '明白',
  '嗯',
  '是的',
  '可以',
]);

const READONLY_ROLE_PREFIX = /^@(?:explorer|oracle|council)\b/iu;

const PURE_QA_PATTERNS: readonly RegExp[] = [
  /^(?:解释|说明|介绍|讲讲|讲解|聊聊|总结|什么是|什么叫|为何|为什么|怎么看|如何理解|查看|列出|看看|看下|看一下|检查一下|有没有|是不是|能否解释)/u,
  /^(?:explain|what\s+is|what\s+are|why\s+does|why\s+is|how\s+does|how\s+do|describe|summarize|list|show\s+me|tell\s+me|check\s+if)\b/iu,
  /(?:干嘛的|干什么的|做什么的|是什么意思|怎么工作的|有什么区别|有哪些(?:不合理(?:的地方)?|问题)?|不合理(?:的地方)?|有什么问题|哪里不对|怎么回事)[？?。!！\s]*$/u,
];

const ZH_DELIVERY_ACTION_RE =
  /(?:实现|新增|增加|添加|构建|搭建|开发|重构|改造|迁移|升级|修复|修一下|解决|制定|设计|接入|集成|支持|完善|补齐|补充|优化|重写|拆分|拆解|编写|加上|做成|落盘|自动创建|自动跟踪|梳理|盘点|清理|整理|调研|分析|评估|巡检|核查|审计|部署|发布|同步|备份|导出|生成|汇总|撰写|对比|验证|测试|压测|配置|安装|更新|删除|删掉|移除|合并|提交|推送|初始化|调整|修改|改动|更改|改成|改为|改一下|改下|去掉|隐藏|不展示|不要展示|不显示|不要显示|取消|禁用|启用|开启|关闭|禁止|限制|适配|替换|换成|切换|加宽|变宽|加高|缩窄|调大|调小|处理)/gu;
const EN_DELIVERY_ACTION_RE =
  /\b(?:implement|add|build|create|refactor|migrate|upgrade|fix|resolve|design|integrate|support|optimize|rewrite|split|decompose|write|introduce|enable|automate|track|audit|analyze|analyse|cleanup|clean|organize|inventory|survey|research|inspect|benchmark|deploy|configure|setup|generate|draft|prepare|verify|test|update|remove|delete|merge|publish|sync|backup|export|adjust|hide|disable|toggle|change|modify|resize|widen|narrow|prevent|move|rename|format|align|adapt|replace|switch)\b/giu;

const ZH_UI_TWEAK_RE =
  /(?:再?[宽窄大小高矮长短快慢亮暗]一点|再(?:宽|窄|大|小|高|矮|长|短|快|慢)些)/u;

const DELIVERABLE_ARTIFACT_RE =
  /(?:方案|报告|清单|文档|脚本|计划|策略|提案|指南|手册|台账|架构图|流程图|\b(?:plan|proposal|report|checklist|runbook|script|playbook|migration|guide|spec)\b)/iu;

const DELIVERY_ACTION_PATTERNS: readonly RegExp[] = [
  new RegExp(ZH_DELIVERY_ACTION_RE.source, 'u'),
  new RegExp(EN_DELIVERY_ACTION_RE.source, 'iu'),
];

const COMPLEX_SIGNALS: readonly { readonly id: string; readonly re: RegExp }[] = [
  { id: 'state_machine', re: /(?:状态机|state\s*machine|lifecycle\s+state)/iu },
  { id: 'architecture', re: /(?:架构|系统设计|architecture|subsystem|redesign|重构整个|全面重构|大重构)/iu },
  { id: 'migration', re: /(?:迁移|schema|migration|数据库变更|表结构|兼容旧库|sql\s*迁移)/iu },
  { id: 'multi_surface', re: /(?:全链路|跨模块|前后端|端到端|e2e|multi-?agent|multi-?module|dag|子任务|看板|board|tui.*cli|cli.*tui)/iu },
  { id: 'auto_tracking', re: /(?:长程任务|自动创建.*跟踪|自动建单|断点续跑|long-?horizon|auto-?track)/iu },
];

const MEDIUM_SIGNALS: readonly { readonly id: string; readonly re: RegExp }[] = [
  { id: 'testing', re: /(?:测试|单测|回归|验收|vitest|pytest|test\s+suite|unit\s+test)/iu },
  { id: 'interface', re: /(?:接口|api|cli|tui|repl|插件|plugin|mcp|ipc|协议|契约|contract)/iu },
  { id: 'compat', re: /(?:兼容|向后兼容|回滚|权限|安全|concurrency|并发|幂等)/iu },
];

const EXPLORE_SIGNALS: readonly RegExp[] = [
  /(?:排查|定位|根因|调试|为什么报错|报错|异常|崩溃|flaky|性能瓶颈|慢查询|先摸底|先分析|investigate|diagnose|debug|root\s*cause|troubleshoot|why\s+is.*failing)/iu,
];

const MULTI_STEP_LIST_PATTERNS: readonly RegExp[] = [
  /(?:^|\s|[：:；;])\s*1[.、)\s].{2,}(?:\s|[；;，,])\s*2[.、)\s]/su,
  /①.{2,}②/su,
  /(?:首先|第一).{2,}(?:然后|其次|第二)/su,
  /\b(?:first|step\s*1)\b.{3,}\b(?:then|second|step\s*2)\b/isu,
];

export function extractSuggestedTaskTitle(rawInput: string): string {
  const firstLine = rawInput
    .replace(/\r\n/gu, '\n')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? '';

  const cleaned = firstLine
    .replace(/^(?:帮我|请帮我|麻烦帮我|请|我想让你|我想|需要你|需要|please\s+|can\s+you\s+|could\s+you\s+)/iu, '')
    .replace(/^[\d一二三四五]+[.、):：\s]+/u, '')
    .replace(/\s+/gu, ' ')
    .trim();

  const candidate = cleaned || firstLine || 'Orchestrated Task';
  if (candidate.length <= 60) return candidate;
  return `${candidate.slice(0, 57).trimEnd()}...`;
}

function stripLongQuotedSpans(text: string): string {
  const stripIfLong = (match: string, inner: string): string =>
    inner.length >= 20 || inner.includes('\n') ? ' ' : match;

  return text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/‘([\s\S]*?)’/gu, stripIfLong)
    .replace(/“([\s\S]*?)”/gu, stripIfLong)
    .replace(/「([\s\S]*?)」/gu, stripIfLong)
    .replace(/『([\s\S]*?)』/gu, stripIfLong)
    .replace(/"([^"\n]{20,}|[\s\S]*?\n[\s\S]*?)"/gu, ' ')
    .replace(/(?<![A-Za-z0-9_])'([^'\n]{20,}|[\s\S]*?\n[\s\S]*?)'(?![A-Za-z0-9_])/gu, ' ');
}

function resolveIntakeScoringText(text: string): string {
  const withoutQuotes = stripLongQuotedSpans(text);
  const meaningfulOuter = withoutQuotes.replace(/[：:，,；;。！？!?\s]+/gu, ' ').trim();
  const normalizedFull = text.replace(/[：:，,；;。！？!?\s]+/gu, ' ').trim();
  if (meaningfulOuter.length < 6 || meaningfulOuter === normalizedFull) {
    return text;
  }
  return withoutQuotes.replace(/[ \t]+/gu, ' ').trim();
}

function countDeliveryMatches(text: string): number {
  let count = 0;
  const zhMatches = text.match(ZH_DELIVERY_ACTION_RE);
  const enMatches = text.match(EN_DELIVERY_ACTION_RE);
  if (zhMatches) count += new Set(zhMatches).size;
  if (enMatches) count += new Set(enMatches.map((m) => m.toLowerCase())).size;
  return count;
}

function hasMultiClauseStructure(text: string): boolean {
  if (MULTI_STEP_LIST_PATTERNS.some((re) => re.test(text))) return true;
  const bulletLines = text
    .split(/\r?\n/u)
    .filter((line) => /^\s*(?:[-*•]|\d+[.)、])\s+\S/u.test(line));
  if (bulletLines.length >= 2) return true;
  const clauses = text
    .split(/[;；\n]+/u)
    .map((c) => c.trim())
    .filter((c) => c.length >= 6);
  if (clauses.length >= 2 && clauses.filter((c) => DELIVERY_ACTION_PATTERNS.some((re) => re.test(c))).length >= 2) {
    return true;
  }
  return false;
}

export interface TaskIntakeContext {
  readonly pendingTaskCodes?: readonly string[];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Returns candidate task codes (e.g. `P-2`, `W-1`) explicitly referenced in user input
 * using ASCII token boundaries so codes embedded inside CJK text (`让P-2选1`) match
 * while prefix collisions (`P-20`, `HTTP-2`) are rejected.
 */
export function findReferencedTaskCodes(
  rawInput: string,
  candidateCodes: readonly string[],
): string[] {
  const text = rawInput.trim();
  if (!text || candidateCodes.length === 0) return [];
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const rawCode of candidateCodes) {
    const code = rawCode.trim();
    if (!code) continue;
    const key = code.toLowerCase();
    if (seen.has(key)) continue;
    const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(code)}(?![A-Za-z0-9_-])`, 'iu');
    if (re.test(text)) {
      seen.add(key);
      matched.push(code);
    }
  }
  return matched;
}

/**
 * Deterministic, zero-latency analyzer for Orchestrator mode prompts.
 * Distinguishes pure Q&A / short conversation from multi-step / long-horizon engineering tasks,
 * and proposes an initial Execution Policy + preset tier label (`simple` / `medium` / `complex`).
 */
export function assessOrchestratorInput(
  rawInput: string,
  context?: TaskIntakeContext,
): TaskIntakeAssessment {
  const text = rawInput.trim();
  const title = extractSuggestedTaskTitle(text);

  if (!text || text.startsWith('$') || text.startsWith('!') || READONLY_ROLE_PREFIX.test(text)) {
    return {
      classification: 'conversation',
      shouldAutoCreate: false,
      shouldDispatchBackground: false,
      recommendedTier: 'simple',
      recommendedPolicy: resolveTaskPolicy('simple'),
      suggestedTitle: title,
      confidence: 'high',
      signals: ['command_or_direct_readonly_role'],
      routeReason: '命令或单次只读角色调用，不创建任务。',
    };
  }

  if (context?.pendingTaskCodes && context.pendingTaskCodes.length > 0) {
    const referenced = findReferencedTaskCodes(text, context.pendingTaskCodes);
    if (referenced.length > 0) {
      return {
        classification: 'conversation',
        shouldAutoCreate: false,
        shouldDispatchBackground: false,
        recommendedTier: 'simple',
        recommendedPolicy: resolveTaskPolicy('simple'),
        suggestedTitle: title,
        confidence: 'high',
        signals: ['pending_task_disposition', ...referenced.map((c) => `ref:${c}`)],
        routeReason: `提及已有待处置任务（${referenced.join(', ')}），留在主会话直接处置而不新建任务。`,
      };
    }
  }

  const normalizedLower = text.toLowerCase().replace(/[。！!？?,.，\s]+$/gu, '');
  if (PURE_CONVERSATION_EXACT.has(normalizedLower)) {
    return {
      classification: 'conversation',
      shouldAutoCreate: false,
      shouldDispatchBackground: false,
      recommendedTier: 'simple',
      recommendedPolicy: resolveTaskPolicy('simple'),
      suggestedTitle: title,
      confidence: 'high',
      signals: ['short_conversation'],
      routeReason: '简短对话或确认语，不创建任务。',
    };
  }

  const scoringText = resolveIntakeScoringText(text);
  const actionVerbCount = countDeliveryMatches(scoringText);
  const hasDeliveryAction = actionVerbCount > 0;
  const hasDeliverableArtifact = DELIVERABLE_ARTIFACT_RE.test(scoringText);
  const isPureQa = PURE_QA_PATTERNS.some((re) => re.test(scoringText));
  const needsExplore = EXPLORE_SIGNALS.some((re) => re.test(scoringText));

  if (isPureQa && !hasDeliveryAction) {
    return {
      classification: 'conversation',
      shouldAutoCreate: false,
      shouldDispatchBackground: false,
      recommendedTier: 'simple',
      recommendedPolicy: resolveTaskPolicy('simple'),
      suggestedTitle: title,
      confidence: 'high',
      signals: ['pure_qa_without_delivery_intent'],
      routeReason: '纯问答/代码解释请求，不创建任务。',
    };
  }

  const hasUiTweak = ZH_UI_TWEAK_RE.test(scoringText);

  // Score complexity & long-horizon signals
  const signals: string[] = [];
  let score = 0;

  if (hasDeliveryAction) {
    signals.push(`delivery_actions:${actionVerbCount}`);
    score += actionVerbCount >= 2 ? 3 : 1;
  }

  if (hasUiTweak) {
    signals.push('ui_tweak');
    score += 1;
  }

  if (hasDeliverableArtifact) {
    signals.push('deliverable_artifact');
    score += 1;
  }

  const multiClause = hasMultiClauseStructure(scoringText);
  if (multiClause) {
    signals.push('multi_step_structure');
    score += 3;
  }

  const matchedComplex: string[] = [];
  for (const item of COMPLEX_SIGNALS) {
    if (item.re.test(scoringText)) {
      matchedComplex.push(item.id);
      signals.push(`complex:${item.id}`);
    }
  }
  score += Math.min(6, matchedComplex.length * 2);

  const matchedMedium: string[] = [];
  for (const item of MEDIUM_SIGNALS) {
    if (item.re.test(scoringText)) {
      matchedMedium.push(item.id);
      signals.push(`medium:${item.id}`);
    }
  }
  score += Math.min(3, matchedMedium.length);

  if (needsExplore) {
    signals.push('needs_explore');
    score += 1;
  }

  if (scoringText.length >= 80) {
    signals.push('detailed_spec');
    score += 2;
  } else if (scoringText.length >= 42) {
    signals.push('moderate_detail');
    score += 1;
  }

  // Non-action conversational text with low score
  if (!hasDeliveryAction && !hasUiTweak && !needsExplore && score < 3) {
    return {
      classification: 'conversation',
      shouldAutoCreate: false,
      shouldDispatchBackground: false,
      recommendedTier: 'simple',
      recommendedPolicy: resolveTaskPolicy('simple'),
      suggestedTitle: title,
      confidence: 'medium',
      signals: signals.length > 0 ? signals : ['no_delivery_signal'],
      routeReason: '未检测到明确工程交付或长程执行意图，保持对话模式。',
    };
  }

  // Clear long-horizon / multi-step delivery task -> auto-create before turn
  const isLongHorizon =
    (hasDeliveryAction && (score >= 4 || multiClause || matchedComplex.length >= 1)) ||
    (needsExplore && hasDeliveryAction && score >= 3);

  if (!isLongHorizon) {
    // Concise single-goal task request: in TUI Orchestrator main deck dispatch directly as
    // non-blocking background task; in direct chat.sendMessage fallback to in-turn escalation.
    const candidatePolicy = resolveTaskPolicy('simple', {
      ...(needsExplore ? { requireExplore: true } : {}),
    });
    return {
      classification: 'task_candidate',
      shouldAutoCreate: false,
      shouldDispatchBackground: true,
      recommendedTier: 'simple',
      recommendedPolicy: candidatePolicy,
      suggestedTitle: title,
      confidence: 'medium',
      signals,
      routeReason: '检测到单点任务请求，推荐走轻量直通后台任务路径（可按新证据动态升级）。',
    };
  }

  // Synthesize intelligent dynamic policy + tier preset
  const wantsComplex =
    matchedComplex.length >= 2 ||
    (matchedComplex.length >= 1 && (multiClause || actionVerbCount >= 2 || matchedMedium.length >= 1)) ||
    score >= 8;

  if (wantsComplex) {
    const policy = resolveTaskPolicy('complex', {
      requireExplore: true,
    });
    return {
      classification: 'long_horizon_task',
      shouldAutoCreate: true,
      shouldDispatchBackground: true,
      recommendedTier: 'complex',
      recommendedPolicy: policy,
      suggestedTitle: title,
      confidence: 'high',
      signals,
      routeReason: `检测到复杂/跨模块长程需求（${signals.slice(0, 3).join(', ')}），推荐 formal 方案审批 + DAG 编排 + 严格验收。`,
    };
  }

  const wantsMedium =
    multiClause ||
    matchedMedium.length >= 1 ||
    matchedComplex.length >= 1 ||
    (actionVerbCount >= 2 && scoringText.length >= 24) ||
    score >= 5;

  if (wantsMedium) {
    const policy = resolveTaskPolicy('medium', {
      ...(needsExplore ? { requireExplore: true } : {}),
    });
    return {
      classification: 'long_horizon_task',
      shouldAutoCreate: true,
      shouldDispatchBackground: true,
      recommendedTier: 'medium',
      recommendedPolicy: policy,
      suggestedTitle: title,
      confidence: 'high',
      signals,
      routeReason: `检测到多步工程任务（${signals.slice(0, 3).join(', ')}），推荐轻量步骤规划 + 直接执行 + 严格验收（可随时升级 DAG/审批）。`,
    };
  }

  const simplePolicy = resolveTaskPolicy('simple', {
    ...(needsExplore ? { requireExplore: true } : {}),
  });
  return {
    classification: 'long_horizon_task',
    shouldAutoCreate: true,
    shouldDispatchBackground: true,
    recommendedTier: 'simple',
    recommendedPolicy: simplePolicy,
    suggestedTitle: title,
    confidence: 'medium',
    signals,
    routeReason: '检测到明确单点任务，走轻量直通路径（可按新证据动态升级）。',
  };
}

/**
 * Computes an appropriate initial tier + policy when an initially short/ambiguous
 * Orchestrator prompt escalates into multi-step execution mid-turn.
 */
export function assessInTurnEscalation(
  obs: InTurnEscalationObservation,
): {
  readonly shouldEscalate: boolean;
  readonly tier: TaskTier;
  readonly policy: TaskExecutionPolicy;
  readonly routeReason: string;
} {
  const triggered =
    obs.todoCount >= 2 || obs.writeDelegationCount >= 1 || obs.mutatingToolCallCount >= 2;
  if (!triggered) {
    return {
      shouldEscalate: false,
      tier: 'simple',
      policy: resolveTaskPolicy('simple'),
      routeReason: '',
    };
  }

  const reasons: string[] = [];
  if (obs.todoCount >= 2) reasons.push(`建立 ${obs.todoCount} 项步骤树`);
  if (obs.writeDelegationCount >= 1) reasons.push(`派发 ${obs.writeDelegationCount} 次专家实现`);
  if (obs.mutatingToolCallCount >= 2) reasons.push(`执行 ${obs.mutatingToolCallCount} 次工作区变更/命令`);

  const policy: TaskExecutionPolicy =
    obs.todoCount >= 4 || obs.writeDelegationCount >= 2
      ? resolveTaskPolicy('medium', {
          ...(obs.consultRoleCount > 0 ? { requireExplore: true } : {}),
        })
      : resolveTaskPolicy('simple', {
          verificationMode: obs.writeDelegationCount >= 1 || obs.todoCount >= 3 ? 'strict' : 'quick',
          ...(obs.consultRoleCount > 0 ? { requireExplore: true } : {}),
        });

  const tier = inferTierFromPolicy(policy);
  return {
    shouldEscalate: true,
    tier,
    policy,
    routeReason: `回合内触发长程执行信号（${reasons.join('、')}），已自动创建任务持续跟踪。`,
  };
}

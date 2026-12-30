import type { DangerousActionCategory } from './dangerous-actions.js';
import type { AgentBinding, ReasoningEffort } from './types.js';
import type { TaskComplexity, WorkSessionPreset } from './work-session-state-machine.js';

export const ORC_DECISION_MARKER = '[orc:decision]';

export const DECISION_SCENARIOS = [
  'main_route',
  'main_offload',
  'handoff_distill',
  'task_health',
  'danger_guard',
  'session_title',
  'knowledge_query',
] as const;

export type DecisionScenario = (typeof DECISION_SCENARIOS)[number];

export const DECISION_MODES = ['auto', 'dedicated', 'inherit'] as const;
export type DecisionMode = (typeof DECISION_MODES)[number];

export const DECISION_CONFIDENCES = ['low', 'medium', 'high'] as const;
export type DecisionConfidence = (typeof DECISION_CONFIDENCES)[number];

export const DECISION_SOURCES = [
  'fast_path',
  'decision_llm',
  'inherited_agent',
  'fallback',
] as const;
export type DecisionSource = (typeof DECISION_SOURCES)[number];

export const DECISION_FEEDBACKS = [
  'confirmed',
  'overridden',
  'false_positive',
  'false_negative',
] as const;
export type DecisionFeedback = (typeof DECISION_FEEDBACKS)[number];

export type DecisionScenarioToggles = Readonly<Record<DecisionScenario, boolean>>;

export interface DecisionConfig {
  readonly enabled: boolean;
  readonly mode: DecisionMode;
  readonly binding?: AgentBinding;
  readonly reasoningEffort: ReasoningEffort;
  readonly timeoutMs: number;
  readonly minConfidence: DecisionConfidence;
  readonly auditEnabled: boolean;
  readonly scenarios: DecisionScenarioToggles;
  readonly safeHttpGetHosts?: readonly string[];
  readonly scenarioTimeouts?: Partial<Record<DecisionScenario, number>>;
}

export interface DecisionConfigPatch {
  readonly enabled?: boolean;
  readonly mode?: DecisionMode;
  readonly binding?: AgentBinding | null;
  readonly reasoningEffort?: ReasoningEffort;
  readonly timeoutMs?: number;
  readonly minConfidence?: DecisionConfidence;
  readonly auditEnabled?: boolean;
  readonly scenarios?: Partial<Record<DecisionScenario, boolean>>;
  readonly safeHttpGetHosts?: readonly string[];
  readonly scenarioTimeouts?: Partial<Record<DecisionScenario, number>>;
}

export const DECISION_TIMEOUT_MIN_MS = 500;
export const DECISION_TIMEOUT_MAX_MS = 60_000;
export const DEFAULT_DECISION_TIMEOUT_MS = 8_000;
export const DEFAULT_ACP_DECISION_TIMEOUT_MS = 20_000;

export const DEFAULT_DECISION_SCENARIOS: DecisionScenarioToggles = {
  main_route: true,
  main_offload: true,
  handoff_distill: true,
  task_health: true,
  danger_guard: true,
  session_title: true,
  knowledge_query: true,
};

export const DEFAULT_DECISION_CONFIG: DecisionConfig = {
  enabled: true,
  mode: 'auto',
  reasoningEffort: 'low',
  timeoutMs: DEFAULT_DECISION_TIMEOUT_MS,
  minConfidence: 'medium',
  auditEnabled: true,
  scenarios: { ...DEFAULT_DECISION_SCENARIOS },
  safeHttpGetHosts: [],
};

export const DECISION_SCENARIO_DESCRIPTIONS: Readonly<Record<DecisionScenario, string>> = {
  main_route: 'Main 前台路由：直答 vs 新建/追问后台 WorkSession 与预设选择',
  main_offload: 'Main 自动脱手定性：为步数/耗时/写拦截脱手选择 preset 与 worktree',
  handoff_distill: '后台会话汇报提炼：生成人话结论、处置项与可执行快捷动作',
  task_health: '静默任务健康观察：判定 working / waiting_input / stuck',
  danger_guard: '高危命令灰区判定：确定性底线之上对脚本/解释器等灰区做只增严风险升级',
  session_title: '任务标题生成：创建后台 WorkSession 后基于意图提炼简洁标题',
  knowledge_query: '知识检索查询提炼：为后台任务首轮检索提炼 1-3 条搜索词或判定跳过',
};

export function isDecisionScenario(value: unknown): value is DecisionScenario {
  return (
    typeof value === 'string' && (DECISION_SCENARIOS as readonly string[]).includes(value)
  );
}

export function parseDecisionScenarioStrict(raw: string): DecisionScenario {
  const cleaned = raw.trim().toLowerCase().replace(/-/gu, '_');
  if (!isDecisionScenario(cleaned)) {
    throw new Error(
      `Invalid decision scenario '${raw}'. Expected one of: ${DECISION_SCENARIOS.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isDecisionMode(value: unknown): value is DecisionMode {
  return typeof value === 'string' && (DECISION_MODES as readonly string[]).includes(value);
}

export function parseDecisionModeStrict(raw: string): DecisionMode {
  const cleaned = raw.trim().toLowerCase();
  if (!isDecisionMode(cleaned)) {
    throw new Error(
      `Invalid decision mode '${raw}'. Expected one of: ${DECISION_MODES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isDecisionConfidence(value: unknown): value is DecisionConfidence {
  return (
    typeof value === 'string' && (DECISION_CONFIDENCES as readonly string[]).includes(value)
  );
}

export function parseDecisionConfidenceStrict(raw: string): DecisionConfidence {
  const cleaned = raw.trim().toLowerCase();
  if (!isDecisionConfidence(cleaned)) {
    throw new Error(
      `Invalid decision confidence '${raw}'. Expected one of: ${DECISION_CONFIDENCES.join(', ')}.`,
    );
  }
  return cleaned;
}

export function isDecisionSource(value: unknown): value is DecisionSource {
  return typeof value === 'string' && (DECISION_SOURCES as readonly string[]).includes(value);
}

export function isDecisionFeedback(value: unknown): value is DecisionFeedback {
  return (
    typeof value === 'string' && (DECISION_FEEDBACKS as readonly string[]).includes(value)
  );
}

export function confidenceRank(confidence: DecisionConfidence): number {
  switch (confidence) {
    case 'high':
      return 3;
    case 'medium':
      return 2;
    case 'low':
      return 1;
  }
}

export function meetsMinConfidence(
  actual: DecisionConfidence,
  minimum: DecisionConfidence,
): boolean {
  return confidenceRank(actual) >= confidenceRank(minimum);
}

export function clampDecisionTimeoutMs(
  value: unknown,
  fallback = DEFAULT_DECISION_TIMEOUT_MS,
): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(DECISION_TIMEOUT_MIN_MS, Math.min(DECISION_TIMEOUT_MAX_MS, n));
}

export function normalizeSafeHttpGetHosts(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned) continue;
    if (cleaned.includes('://') || /[\s/\\?#@]/u.test(cleaned)) {
      continue;
    }
    const hostPart = cleaned.startsWith('*.') ? cleaned.slice(2) : cleaned;
    if (
      !hostPart ||
      hostPart.includes('*') ||
      hostPart.startsWith('.') ||
      hostPart.endsWith('.') ||
      hostPart.includes('..') ||
      hostPart.includes(':')
    ) {
      continue;
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      normalized.push(cleaned);
    }
  }
  return normalized;
}

export function normalizeScenarioTimeouts(
  raw: unknown,
): Partial<Record<DecisionScenario, number>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const result: Partial<Record<DecisionScenario, number>> = {};
  for (const key of DECISION_SCENARIOS) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      result[key] = clampDecisionTimeoutMs(value);
    }
  }
  return result;
}

function normalizeBindingObject(raw: unknown): AgentBinding | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const kind = rec['harnessKind'];
  if (kind !== 'native' && kind !== 'pi' && kind !== 'acp') return undefined;
  const providerId =
    typeof rec['providerId'] === 'string' && rec['providerId'].trim()
      ? rec['providerId'].trim()
      : undefined;
  const acpAgentId =
    typeof rec['acpAgentId'] === 'string' && rec['acpAgentId'].trim()
      ? rec['acpAgentId'].trim()
      : undefined;
  const model =
    typeof rec['model'] === 'string' && rec['model'].trim() ? rec['model'].trim() : undefined;
  const effortRaw = rec['reasoningEffort'];
  const reasoningEffort: ReasoningEffort | undefined =
    effortRaw === 'off' ||
    effortRaw === 'minimal' ||
    effortRaw === 'low' ||
    effortRaw === 'medium' ||
    effortRaw === 'high' ||
    effortRaw === 'xhigh' ||
    effortRaw === 'max'
      ? effortRaw
      : undefined;
  return {
    harnessKind: kind,
    ...(providerId ? { providerId } : {}),
    ...(acpAgentId ? { acpAgentId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function normalizeDecisionConfig(raw: unknown): DecisionConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ...DEFAULT_DECISION_CONFIG,
      scenarios: { ...DEFAULT_DECISION_SCENARIOS },
      safeHttpGetHosts: [],
    };
  }
  const obj = raw as Record<string, unknown>;
  const binding = normalizeBindingObject(obj['binding']);
  const rawMode = isDecisionMode(obj['mode']) ? obj['mode'] : DEFAULT_DECISION_CONFIG.mode;
  const mode: DecisionMode = rawMode === 'dedicated' && !binding ? 'auto' : rawMode;
  const effortRaw = obj['reasoningEffort'];
  const reasoningEffort: ReasoningEffort =
    effortRaw === 'off' ||
    effortRaw === 'minimal' ||
    effortRaw === 'low' ||
    effortRaw === 'medium' ||
    effortRaw === 'high' ||
    effortRaw === 'xhigh' ||
    effortRaw === 'max'
      ? effortRaw
      : DEFAULT_DECISION_CONFIG.reasoningEffort;

  const rawScenarios =
    obj['scenarios'] && typeof obj['scenarios'] === 'object' && !Array.isArray(obj['scenarios'])
      ? (obj['scenarios'] as Record<string, unknown>)
      : {};
  const scenarios: Record<DecisionScenario, boolean> = { ...DEFAULT_DECISION_SCENARIOS };
  for (const key of DECISION_SCENARIOS) {
    if (typeof rawScenarios[key] === 'boolean') {
      scenarios[key] = rawScenarios[key] as boolean;
    }
  }

  const safeHttpGetHosts = normalizeSafeHttpGetHosts(obj['safeHttpGetHosts']);
  const scenarioTimeouts = normalizeScenarioTimeouts(obj['scenarioTimeouts']);

  return {
    enabled: typeof obj['enabled'] === 'boolean' ? obj['enabled'] : DEFAULT_DECISION_CONFIG.enabled,
    mode,
    ...(binding ? { binding } : {}),
    reasoningEffort,
    timeoutMs: clampDecisionTimeoutMs(obj['timeoutMs'], DEFAULT_DECISION_CONFIG.timeoutMs),
    minConfidence: isDecisionConfidence(obj['minConfidence'])
      ? obj['minConfidence']
      : DEFAULT_DECISION_CONFIG.minConfidence,
    auditEnabled:
      typeof obj['auditEnabled'] === 'boolean'
        ? obj['auditEnabled']
        : DEFAULT_DECISION_CONFIG.auditEnabled,
    scenarios,
    safeHttpGetHosts,
    ...(Object.keys(scenarioTimeouts).length > 0 ? { scenarioTimeouts } : {}),
  };
}

/**
 * Robustly extracts the first valid JSON object from raw LLM output (handling markdown code
 * fences, leading prose, or trailing commentary via balanced-brace scanning).
 */
export function extractJsonObjectFromText(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to balanced scan
    }
    return null;
  };

  // 1. Direct parse
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const direct = tryParse(trimmed);
    if (direct) return direct;
  }

  // 2. Fenced ```json ... ``` blocks
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/giu;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRe.exec(trimmed)) !== null) {
    const body = fenceMatch[1]?.trim();
    if (!body) continue;
    const parsed = tryParse(body);
    if (parsed) return parsed;
  }

  // 3. Balanced top-level `{ ... }` scan (string-escape aware)
  for (let start = trimmed.indexOf('{'); start >= 0; start = trimmed.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParse(trimmed.slice(start, i + 1));
          if (parsed) return parsed;
          break;
        }
      }
    }
  }

  return null;
}

// ---- Scenario-specific structured decision payloads ----

export type MainRouteAction = 'direct' | 'dispatch_new' | 'dispatch_existing';

export interface MainRouteDecision {
  readonly action: MainRouteAction;
  readonly preset?: WorkSessionPreset;
  readonly complexity?: TaskComplexity;
  readonly requireWorktree: boolean;
  readonly targetSessionCode?: string;
  readonly suggestedTitle?: string;
  readonly confidence: DecisionConfidence;
  readonly rationale: string;
  readonly signals?: readonly string[];
}

export interface MainOffloadDecision {
  readonly preset?: WorkSessionPreset;
  readonly complexity?: TaskComplexity;
  readonly requireWorktree: boolean;
  readonly suggestedTitle?: string;
  readonly confidence: DecisionConfidence;
  readonly rationale: string;
  readonly signals?: readonly string[];
}

export interface DangerGuardDecision {
  readonly dangerous: boolean;
  readonly category?: DangerousActionCategory;
  readonly reason: string;
  readonly confidence: DecisionConfidence;
  readonly signals?: readonly string[];
}

export interface TaskHealthDecision {
  readonly verdict: 'working' | 'waiting_input' | 'stuck';
  readonly confidence: DecisionConfidence;
  readonly reason: string;
  readonly suggestion: string;
}

export interface HandoffDistillDisposition {
  readonly target?: string;
  readonly tag?: string;
  readonly action: string;
  readonly reason?: string;
}

export interface HandoffDistillQuickAction {
  readonly label: string;
  readonly prompt: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

export const HANDOFF_DELIVERABLE_KINDS = [
  'mr',
  'pr',
  'issue',
  'preview',
  'doc',
  'link',
] as const;
export type HandoffDeliverableKind = (typeof HANDOFF_DELIVERABLE_KINDS)[number];

export interface HandoffDistillDeliverable {
  readonly label: string;
  readonly url: string;
  readonly kind?: HandoffDeliverableKind;
  readonly detail?: string;
}

export interface HandoffDistillDecision {
  readonly headline: string;
  readonly conclusion: string;
  readonly deliverables?: readonly HandoffDistillDeliverable[];
  readonly dispositions?: readonly HandoffDistillDisposition[];
  readonly outputs?: readonly string[];
  readonly usage?: readonly string[];
  readonly nextStep?: string;
  readonly quickActions?: readonly HandoffDistillQuickAction[];
  readonly confidence: DecisionConfidence;
}

export interface SessionTitleDecision {
  readonly title: string;
  readonly confidence: DecisionConfidence;
  readonly rationale: string;
  readonly signals?: readonly string[];
}

export interface KnowledgeQueryDecision {
  readonly shouldRetrieve: boolean;
  readonly queries: readonly string[];
  readonly confidence: DecisionConfidence;
  readonly rationale: string;
  readonly signals?: readonly string[];
}

// ---- Audit trail & stats ----

export interface DecisionOutcome<T> {
  readonly logId?: string;
  readonly scenario: DecisionScenario;
  readonly result: T;
  readonly source: DecisionSource;
  readonly confidence: DecisionConfidence;
  readonly rationale: string;
  readonly bindingLabel?: string;
  readonly model?: string;
  readonly latencyMs: number;
  readonly fallbackReason?: string;
}

export interface DecisionLogRecord {
  readonly id: string;
  readonly domainId?: string;
  readonly workSessionId?: string;
  readonly sessionId?: string;
  readonly scenario: DecisionScenario;
  readonly source: DecisionSource;
  readonly bindingLabel?: string;
  readonly model?: string;
  readonly confidence: DecisionConfidence;
  readonly decision: Record<string, unknown>;
  readonly rationale: string;
  readonly signals: readonly string[];
  readonly latencyMs: number;
  readonly fallbackReason?: string;
  readonly feedback?: DecisionFeedback;
  readonly feedbackNote?: string;
  readonly createdAt: string;
}

export interface CreateDecisionLogInput {
  readonly domainId?: string;
  readonly workSessionId?: string;
  readonly sessionId?: string;
  readonly scenario: DecisionScenario;
  readonly source: DecisionSource;
  readonly bindingLabel?: string;
  readonly model?: string;
  readonly confidence: DecisionConfidence;
  readonly decision: Record<string, unknown>;
  readonly rationale: string;
  readonly signals?: readonly string[];
  readonly latencyMs: number;
  readonly fallbackReason?: string;
}

export interface DecisionScenarioStats {
  readonly scenario: DecisionScenario;
  readonly total: number;
  readonly bySource: Readonly<Record<DecisionSource, number>>;
  readonly byConfidence: Readonly<Record<DecisionConfidence, number>>;
  readonly avgLatencyMs: number;
  readonly confirmedCount: number;
  readonly overriddenCount: number;
  readonly falsePositiveCount: number;
  readonly falseNegativeCount: number;
}

export interface DecisionStatsSummary {
  readonly total: number;
  readonly bySource: Readonly<Record<DecisionSource, number>>;
  readonly byScenario: readonly DecisionScenarioStats[];
  readonly avgLatencyMs: number;
  readonly fallbackRate: number;
  readonly feedbackTotal: number;
  readonly feedbackAccuracyRate: number | null;
}

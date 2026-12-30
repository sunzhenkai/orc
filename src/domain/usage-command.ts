import type { HarnessKind } from 'harnix';
import {
  formatTokenUsageCompact,
  formatTokenUsageDetailed,
  type TokenUsageStats,
} from './token-usage.js';

export type UsageTargetKind = 'acp' | 'provider';

export type UsageQueryStatus =
  | 'ok'
  | 'local_only'
  | 'auth_error'
  | 'entitlement_error'
  | 'error'
  | 'unsupported'
  | 'disabled';

export interface UsageWindowMetric {
  readonly label: string;
  readonly window?: string;
  readonly usedPercent?: number;
  readonly remainingPercent?: number;
  readonly usedValue?: number;
  readonly limitValue?: number;
  readonly remainingValue?: number;
  readonly unit?: string;
  readonly resetAt?: string;
}

export interface UsageBalanceMetric {
  readonly currency?: string;
  readonly total?: number;
  readonly used?: number;
  readonly remaining?: number;
  readonly granted?: number;
  readonly toppedUp?: number;
  readonly unlimited?: boolean;
  readonly expiresAt?: string;
}

export interface UsageLocalStatsMetric {
  readonly days?: number;
  readonly sessions?: number;
  readonly prompts?: number;
  readonly steps?: number;
  readonly activeDays?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly cost?: number;
  readonly currency?: string;
}

export interface UsageTargetReport {
  readonly id: string;
  readonly name: string;
  readonly kind: UsageTargetKind;
  readonly enabled: boolean;
  readonly inUse: boolean;
  readonly inUseRoles?: readonly string[];
  readonly adapter: string;
  readonly status: UsageQueryStatus;
  readonly plan?: string;
  readonly summary: string;
  readonly windows?: readonly UsageWindowMetric[];
  readonly balance?: UsageBalanceMetric;
  readonly localStats?: UsageLocalStatsMetric;
  readonly error?: string;
  readonly fetchedAt: string;
  readonly latencyMs?: number;
}

export const PRICING_TABLE_VERSION = 'orc-pricing-2026-12-v1';

export interface ModelPricingRate {
  readonly modelPattern: string;
  /** USD per 1M uncached input tokens. */
  readonly inputPer1M: number;
  /** USD per 1M cached input read tokens. */
  readonly cacheReadPer1M: number;
  /** USD per 1M cache write tokens. */
  readonly cacheWritePer1M: number;
  /** USD per 1M output tokens. */
  readonly outputPer1M: number;
  /** When true (default), outputTokens already includes reasoning tokens and is NOT double-billed. */
  readonly reasoningIncludedInOutput?: boolean;
}

export const DEFAULT_MODEL_PRICING_RATES: readonly ModelPricingRate[] = Object.freeze([
  { modelPattern: 'gpt-5-mini', inputPer1M: 0.25, cacheReadPer1M: 0.025, cacheWritePer1M: 0.25, outputPer1M: 2.0, reasoningIncludedInOutput: true },
  { modelPattern: 'gpt-5', inputPer1M: 1.25, cacheReadPer1M: 0.125, cacheWritePer1M: 1.25, outputPer1M: 10.0, reasoningIncludedInOutput: true },
  { modelPattern: 'gpt-4o-mini', inputPer1M: 0.15, cacheReadPer1M: 0.075, cacheWritePer1M: 0.15, outputPer1M: 0.6, reasoningIncludedInOutput: true },
  { modelPattern: 'gpt-4o', inputPer1M: 2.5, cacheReadPer1M: 1.25, cacheWritePer1M: 2.5, outputPer1M: 10.0, reasoningIncludedInOutput: true },
  { modelPattern: 'o3-mini', inputPer1M: 1.1, cacheReadPer1M: 0.55, cacheWritePer1M: 1.1, outputPer1M: 4.4, reasoningIncludedInOutput: true },
  { modelPattern: 'claude-opus-4', inputPer1M: 15.0, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75, outputPer1M: 75.0, reasoningIncludedInOutput: true },
  { modelPattern: 'claude-sonnet-4', inputPer1M: 3.0, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15.0, reasoningIncludedInOutput: true },
  { modelPattern: 'claude-3-7-sonnet', inputPer1M: 3.0, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15.0, reasoningIncludedInOutput: true },
  { modelPattern: 'claude-3-5-sonnet', inputPer1M: 3.0, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15.0, reasoningIncludedInOutput: true },
  { modelPattern: 'claude-3-5-haiku', inputPer1M: 0.8, cacheReadPer1M: 0.08, cacheWritePer1M: 1.0, outputPer1M: 4.0, reasoningIncludedInOutput: true },
  { modelPattern: 'gemini-2.5-pro', inputPer1M: 1.25, cacheReadPer1M: 0.3125, cacheWritePer1M: 1.25, outputPer1M: 10.0, reasoningIncludedInOutput: true },
  { modelPattern: 'gemini-2.5-flash', inputPer1M: 0.15, cacheReadPer1M: 0.0375, cacheWritePer1M: 0.15, outputPer1M: 0.6, reasoningIncludedInOutput: true },
  { modelPattern: 'deepseek-reasoner', inputPer1M: 0.55, cacheReadPer1M: 0.14, cacheWritePer1M: 0.55, outputPer1M: 2.19, reasoningIncludedInOutput: true },
  { modelPattern: 'deepseek-chat', inputPer1M: 0.27, cacheReadPer1M: 0.07, cacheWritePer1M: 0.27, outputPer1M: 1.1, reasoningIncludedInOutput: true },
]);

export function lookupModelPricingRate(
  model: string | undefined,
  rates: readonly ModelPricingRate[] = DEFAULT_MODEL_PRICING_RATES,
): ModelPricingRate | undefined {
  if (!model?.trim()) return undefined;
  const raw = model.trim().toLowerCase();
  // Strip optional provider prefix like "openai/gpt-5" or "anthropic/claude-sonnet-4-20250514"
  const normalized = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  let bestMatch: ModelPricingRate | undefined;
  for (const rate of rates) {
    const pat = rate.modelPattern.toLowerCase();
    if (
      normalized === pat ||
      normalized.startsWith(`${pat}-`) ||
      normalized.startsWith(`${pat}@`) ||
      normalized.startsWith(`${pat}:`)
    ) {
      if (!bestMatch || pat.length > bestMatch.modelPattern.length) {
        bestMatch = rate;
      }
    }
  }
  return bestMatch;
}

/**
 * Computes verifiable USD cost for a normalized `TokenUsageStats` bucket using an explicit pricing rate.
 * Returns `null` when model pricing is missing (NEVER returns 0 for unpriced models).
 */
export function computeVerifiableModelCostUsd(
  model: string | undefined,
  stats: TokenUsageStats,
  rates: readonly ModelPricingRate[] = DEFAULT_MODEL_PRICING_RATES,
): { readonly status: 'verified' | 'unpriced'; readonly costUsd: number | null; readonly rate?: ModelPricingRate } {
  const rate = lookupModelPricingRate(model, rates);
  if (!rate) {
    return { status: 'unpriced', costUsd: null };
  }
  const uncachedCost = (stats.uncachedInputTokens / 1_000_000) * rate.inputPer1M;
  const cacheReadCost = (stats.cacheReadTokens / 1_000_000) * rate.cacheReadPer1M;
  const cacheWriteCost = (stats.cacheWriteTokens / 1_000_000) * rate.cacheWritePer1M;
  const outputCost = (stats.outputTokens / 1_000_000) * rate.outputPer1M;
  const reasoningExtra =
    rate.reasoningIncludedInOutput === false
      ? (stats.thoughtTokens / 1_000_000) * rate.outputPer1M
      : 0;
  const total = uncachedCost + cacheReadCost + cacheWriteCost + outputCost + reasoningExtra;
  return {
    status: 'verified',
    costUsd: Math.round(total * 1_000_000) / 1_000_000,
    rate,
  };
}

export type CostVerificationStatus = 'verified' | 'partial' | 'unpriced' | 'empty';

export interface LocalUsageRunBreakdown {
  readonly totalRuns: number;
  readonly completedRuns: number;
  readonly failedRuns: number;
  readonly cancelledRuns: number;
  readonly runningRuns: number;
  readonly retryRuns: number;
  readonly waitCalls: number;
  readonly missingUsageRuns: number;
}

export interface LocalUsageCostSummary {
  readonly pricingVersion: string;
  readonly currency: 'USD';
  readonly status: CostVerificationStatus;
  /** Verifiable USD cost across priced rows only; `null` when no rows are priced (NEVER $0 for unpriced!). */
  readonly verifiableCostUsd: number | null;
  readonly pricedRowCount: number;
  readonly unpricedRowCount: number;
  readonly unpricedModels: readonly string[];
}

export interface LocalUsageTopDriver {
  readonly kind: 'task' | 'agent_model';
  readonly label: string;
  readonly taskKey?: string;
  readonly sessionTaskId?: string;
  readonly agentRef: string;
  readonly model?: string;
  readonly totalTokens: number;
  readonly runCount: number;
  readonly failedRuns: number;
  readonly retryRuns: number;
  readonly costStatus: 'verified' | 'unpriced';
  readonly verifiableCostUsd: number | null;
}

export interface SessionBudgetWarning {
  readonly workSessionId: string;
  readonly sessionCode?: string;
  readonly thresholdUsd: number;
  readonly verifiableCostUsd: number;
  readonly pricingVersion: string;
  readonly costStatus: 'verified' | 'partial';
  readonly triggeredAt: string;
  readonly topDrivers: readonly LocalUsageTopDriver[];
  readonly message: string;
}

export interface LocalTokenUsageRow {
  readonly harnessKind: HarnessKind;
  readonly agentRef: string;
  readonly model?: string;
  readonly stats: TokenUsageStats;
  readonly lastUsedAt?: string;
  readonly costStatus?: 'verified' | 'unpriced';
  readonly verifiableCostUsd?: number | null;
}

export interface LocalTokenUsageReport {
  readonly sinceIso?: string;
  readonly untilIso?: string;
  readonly windowLabel?: string;
  readonly days?: number;
  readonly domainId?: string;
  readonly workSessionId?: string;
  readonly sessionCode?: string;
  readonly sessionTaskId?: string;
  readonly taskKey?: string;
  readonly total: TokenUsageStats;
  readonly rows: readonly LocalTokenUsageRow[];
  readonly runBreakdown?: LocalUsageRunBreakdown;
  readonly costSummary?: LocalUsageCostSummary;
  readonly topDrivers?: readonly LocalUsageTopDriver[];
  readonly budgetWarning?: SessionBudgetWarning;
  readonly budgetWarningAlreadyFired?: boolean;
  readonly generatedAt: string;
}

export type FixedWindowUsageCoverage = 'complete' | 'partial' | 'unknown' | 'empty';

export type FixedWindowRunCategory = 'main' | 'orchestrator' | 'task' | 'delegation';

export type FixedWindowContextWarmth = 'cold' | 'warm';

export interface FixedWindowUsageOptions {
  /** Inclusive window start timestamp (ISO-8601). */
  readonly startIso?: string;
  /** Window end timestamp (ISO-8601). Inclusive by default; set `endExclusive: true` for half-open `[start, end)`. */
  readonly endIso?: string;
  /** When true, applies `started_at < endIso` (and `created_at < endIso` for handoffs) instead of `<=`. */
  readonly endExclusive?: boolean;
  readonly domainId?: string;
  readonly workSessionId?: string;
  readonly sessionTaskId?: string;
}

export interface FixedWindowTokenMetrics {
  readonly totalRunCount: number;
  readonly knownUsageRunCount: number;
  readonly unknownUsageRunCount: number;
  readonly usageCoverage: FixedWindowUsageCoverage;
  /** Normalized token stats aggregated strictly over runs with known usage; omitted when `knownUsageRunCount === 0`. */
  readonly knownUsage?: TokenUsageStats;
  /** Summed across known runs; `null` when all runs in the bucket have unknown/missing usage (never 0-filled). */
  readonly inputTokens: number | null;
  readonly uncachedInputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number | null;
  readonly thoughtTokens: number | null;
  readonly totalTokens: number | null;
  readonly cacheHitRate?: number;
}

export interface FixedWindowActivityCounts {
  readonly toolCalls: number;
  readonly waitCalls: number;
  readonly approvalRequests: number;
}

export interface FixedWindowHandoffCounts {
  readonly total: number;
  readonly llm: number;
  readonly heuristic: number;
}

export interface FixedWindowUsageGroup {
  readonly category: FixedWindowRunCategory;
  readonly harnessKind: HarnessKind;
  readonly agentRef: string;
  readonly model?: string;
  readonly contextWarmth: FixedWindowContextWarmth;
  readonly externalContext: boolean;
  readonly metrics: FixedWindowTokenMetrics;
  readonly activity: FixedWindowActivityCounts;
  readonly firstStartedAt?: string;
  readonly lastStartedAt?: string;
}

export interface FixedWindowUsageReport {
  readonly window: {
    readonly startIso?: string;
    readonly endIso?: string;
    readonly endExclusive: boolean;
  };
  readonly filters: {
    readonly domainId?: string;
    readonly workSessionId?: string;
    readonly sessionTaskId?: string;
  };
  /** Non-externalContext runs (main + orchestrator + task). */
  readonly primary: FixedWindowTokenMetrics;
  /** Separated externalContext / council delegation runs. */
  readonly delegations: FixedWindowTokenMetrics;
  /** Combined primary + delegations summary. */
  readonly total: FixedWindowTokenMetrics;
  /** Cold vs warm context breakdown across primary (non-externalContext) runs. */
  readonly byContextWarmth: {
    readonly cold: FixedWindowTokenMetrics;
    readonly warm: FixedWindowTokenMetrics;
  };
  /** Activity counts across primary (non-externalContext) runs. */
  readonly activity: FixedWindowActivityCounts;
  /** Activity counts across separated externalContext / council delegation runs. */
  readonly delegationActivity: FixedWindowActivityCounts;
  /** Handoff counts in the fixed window (session-level; zeroed when filtered to a single `sessionTaskId`). */
  readonly handoffs: FixedWindowHandoffCounts;
  /** Per-group breakdown for primary (non-externalContext) runs. */
  readonly groups: readonly FixedWindowUsageGroup[];
  /** Per-group breakdown for separated externalContext / council delegation runs. */
  readonly delegationGroups: readonly FixedWindowUsageGroup[];
  /** Per-task breakdown for task runs in the window (excludes externalContext delegations). */
  readonly byTaskId: Readonly<Record<string, FixedWindowTokenMetrics>>;
  readonly generatedAt: string;
}

export type UsageCommandScope =
  | 'default'
  | 'all'
  | 'agents'
  | 'providers'
  | 'local'
  | 'target';

export interface ParsedUsageCommand {
  readonly scope: UsageCommandScope;
  readonly targetId?: string;
  readonly includeAll: boolean;
  readonly onlyUsed: boolean;
  readonly forceRefresh: boolean;
  readonly days?: number;
  readonly sessionRef?: string;
  readonly taskRef?: string;
  readonly since?: string;
  readonly until?: string;
  readonly window?: string;
  readonly budgetUsd?: number;
}

export interface UsageReport {
  readonly scope: UsageCommandScope;
  readonly targetId?: string;
  readonly includeAll: boolean;
  readonly onlyUsed: boolean;
  readonly fetchedAt: string;
  readonly cached: boolean;
  readonly targets: readonly UsageTargetReport[];
  readonly hiddenUnsupportedCount: number;
  readonly hiddenDisabledCount: number;
  readonly localUsage?: LocalTokenUsageReport;
}

export interface FormatUsageReportOptions {
  readonly verbose?: boolean;
  readonly now?: Date;
}

function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  return tokens;
}

function parsePositiveInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error(`Invalid value '${raw}' for ${flagName}: expected a positive integer.`);
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < 1) {
    throw new Error(`Invalid value '${raw}' for ${flagName}: expected a positive integer >= 1.`);
  }
  return n;
}

function parsePositiveFloat(raw: string, flagName: string): number {
  const cleaned = raw.trim().replace(/^\$/u, '');
  const n = Number(cleaned);
  if (!cleaned || !Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid value '${raw}' for ${flagName}: expected a positive number.`);
  }
  return n;
}

const RELATIVE_WINDOW_RE = /^(\d+)\s*(m|min|h|hr|d|w)$/iu;

/**
 * Resolves a relative duration (`30m`, `6h`, `7d`, `2w`) or ISO-8601 timestamp into an ISO string.
 */
export function resolveUsageTimeBound(
  raw: string,
  flagName: string,
  nowMs: number = Date.now(),
): string {
  const trimmed = raw.trim();
  const rel = RELATIVE_WINDOW_RE.exec(trimmed);
  if (rel?.[1] && rel[2]) {
    const qty = Number.parseInt(rel[1], 10);
    if (!Number.isFinite(qty) || qty < 1) {
      throw new Error(`Invalid value '${raw}' for ${flagName}: expected positive duration.`);
    }
    const unit = rel[2].toLowerCase();
    const mult =
      unit === 'm' || unit === 'min'
        ? 60_000
        : unit === 'h' || unit === 'hr'
          ? 3_600_000
          : unit === 'd'
            ? 86_400_000
            : 7 * 86_400_000;
    return new Date(nowMs - qty * mult).toISOString();
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(
      `Invalid value '${raw}' for ${flagName}: expected ISO-8601 timestamp or relative window (e.g. 1h, 24h, 7d).`,
    );
  }
  return new Date(ms).toISOString();
}

/**
 * Parses `$usage ...` / `orc usage ...` argument strings.
 *
 * Supported forms:
 * - (empty) -> default (enabled supported ACP agents + providers)
 * - `all` | `--all` | `-a` -> include unsupported & disabled targets (or all-time when combined with `local`)
 * - `agents` | `acp` -> only ACP agents
 * - `providers` | `provider` -> only providers
 * - `local` -> local SQLite token usage breakdown (supports `--days`, `--session`, `--task`, `--since`, `--until`, `--window`, `--budget`, `--all`)
 * - `<targetId>` -> exact or fuzzy query for a single target
 * - `--used` | `--active` -> filter to targets currently in use
 * - `--refresh` | `--no-cache` -> bypass in-memory TTL cache
 * - `--days <N>` -> day window for local token usage / opencode local stats
 * - `--session <ref>` / `-s <ref>` -> filter local usage by WorkSession code or ID
 * - `--task <ref>` / `-t <ref>` -> filter local usage by task key or ID
 * - `--since <iso|duration>` / `--until <iso>` / `--window <duration>` -> time window filter
 * - `--budget <usd>` -> optional session budget threshold (USD) for once-only warning
 */
export function parseUsageCommandArgs(rawRest: string): ParsedUsageCommand {
  const tokens = tokenizeArgs(rawRest.trim());

  let scope: UsageCommandScope | undefined;
  let targetId: string | undefined;
  let includeAll = false;
  let onlyUsed = false;
  let forceRefresh = false;
  let days: number | undefined;
  let sessionRef: string | undefined;
  let taskRef: string | undefined;
  let since: string | undefined;
  let until: string | undefined;
  let windowStr: string | undefined;
  let budgetUsd: number | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const lower = tok.toLowerCase();

    if (lower === '--all' || lower === '-a') {
      includeAll = true;
      continue;
    }
    if (lower === '--used' || lower === '--active') {
      onlyUsed = true;
      continue;
    }
    if (lower === '--refresh' || lower === '--no-cache') {
      forceRefresh = true;
      continue;
    }
    if (lower === '--days' || lower === '-d') {
      const next = tokens[i + 1];
      if (!next) {
        throw new Error('Option --days requires a positive integer value.');
      }
      days = parsePositiveInt(next, '--days');
      i += 1;
      continue;
    }
    if (lower.startsWith('--days=')) {
      const val = tok.slice('--days='.length);
      days = parsePositiveInt(val, '--days');
      continue;
    }
    if (lower === '--session' || lower === '-s') {
      const next = tokens[i + 1];
      if (!next?.trim()) {
        throw new Error('Option --session requires a session code or ID.');
      }
      sessionRef = next.trim();
      i += 1;
      continue;
    }
    if (lower.startsWith('--session=')) {
      const val = tok.slice('--session='.length).trim();
      if (!val) throw new Error('Option --session requires a session code or ID.');
      sessionRef = val;
      continue;
    }
    if (lower === '--task' || lower === '-t') {
      const next = tokens[i + 1];
      if (!next?.trim()) {
        throw new Error('Option --task requires a task key or ID.');
      }
      taskRef = next.trim();
      i += 1;
      continue;
    }
    if (lower.startsWith('--task=')) {
      const val = tok.slice('--task='.length).trim();
      if (!val) throw new Error('Option --task requires a task key or ID.');
      taskRef = val;
      continue;
    }
    if (lower === '--since' || lower === '--from') {
      const next = tokens[i + 1];
      if (!next?.trim()) {
        throw new Error(`Option ${tok} requires an ISO timestamp or duration (e.g. 24h, 7d).`);
      }
      since = next.trim();
      i += 1;
      continue;
    }
    if (lower.startsWith('--since=') || lower.startsWith('--from=')) {
      const val = tok.slice(tok.indexOf('=') + 1).trim();
      if (!val) throw new Error('Option --since requires a value.');
      since = val;
      continue;
    }
    if (lower === '--until' || lower === '--to') {
      const next = tokens[i + 1];
      if (!next?.trim()) {
        throw new Error(`Option ${tok} requires an ISO timestamp.`);
      }
      until = next.trim();
      i += 1;
      continue;
    }
    if (lower.startsWith('--until=') || lower.startsWith('--to=')) {
      const val = tok.slice(tok.indexOf('=') + 1).trim();
      if (!val) throw new Error('Option --until requires a value.');
      until = val;
      continue;
    }
    if (lower === '--window' || lower === '-w') {
      const next = tokens[i + 1];
      if (!next?.trim()) {
        throw new Error('Option --window requires a duration (e.g. 1h, 24h, 7d).');
      }
      resolveUsageTimeBound(next.trim(), '--window');
      windowStr = next.trim();
      i += 1;
      continue;
    }
    if (lower.startsWith('--window=')) {
      const val = tok.slice('--window='.length).trim();
      if (!val) throw new Error('Option --window requires a duration.');
      resolveUsageTimeBound(val, '--window');
      windowStr = val;
      continue;
    }
    if (lower === '--budget') {
      const next = tokens[i + 1];
      if (!next) {
        throw new Error('Option --budget requires a positive USD number.');
      }
      budgetUsd = parsePositiveFloat(next, '--budget');
      i += 1;
      continue;
    }
    if (lower.startsWith('--budget=')) {
      const val = tok.slice('--budget='.length);
      budgetUsd = parsePositiveFloat(val, '--budget');
      continue;
    }
    if (tok.startsWith('-')) {
      throw new Error(
        `Unknown option '${tok}'. Usage: usage [all|agents|providers|local|<id>] [--all] [--used] [--refresh] [--days <N>] [--session <ref>] [--task <ref>] [--since <iso|dur>] [--until <iso>] [--window <dur>] [--budget <usd>]`,
      );
    }

    if (lower === 'all') {
      includeAll = true;
      if (!scope) {
        scope = 'all';
      }
      continue;
    }
    if (lower === 'agents' || lower === 'agent' || lower === 'acp') {
      scope = 'agents';
      targetId = undefined;
      continue;
    }
    if (lower === 'providers' || lower === 'provider') {
      scope = 'providers';
      targetId = undefined;
      continue;
    }
    if (lower === 'local') {
      scope = 'local';
      targetId = undefined;
      continue;
    }

    if (!scope || scope === 'default' || scope === 'all') {
      scope = 'target';
      targetId = tok;
      continue;
    }

    throw new Error(
      `Unexpected argument '${tok}'. Usage: usage [all|agents|providers|local|<id>] [--all] [--used] [--refresh] [--days <N>] [--session <ref>] [--task <ref>] [--since <iso|dur>] [--until <iso>] [--window <dur>] [--budget <usd>]`,
    );
  }

  const hasLocalAnalyticsFilter = Boolean(
    sessionRef !== undefined ||
      taskRef !== undefined ||
      since !== undefined ||
      until !== undefined ||
      windowStr !== undefined ||
      budgetUsd !== undefined,
  );
  const finalScope: UsageCommandScope =
    scope ?? (hasLocalAnalyticsFilter ? 'local' : includeAll ? 'all' : 'default');

  return {
    scope: finalScope,
    ...(targetId !== undefined ? { targetId } : {}),
    includeAll,
    onlyUsed,
    forceRefresh,
    ...(days !== undefined ? { days } : {}),
    ...(sessionRef !== undefined ? { sessionRef } : {}),
    ...(taskRef !== undefined ? { taskRef } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(windowStr !== undefined ? { window: windowStr } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
  };
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function renderRemainingBar(remainingPercent: number, width = 10): string {
  const clamped = clampPercent(remainingPercent);
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  return `[${'█'.repeat(filled)}${'░'.repeat(empty)}]`;
}

export function formatResetCountdown(resetAt: string, now: Date = new Date()): string {
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) {
    return `resets ${resetAt}`;
  }
  const diffMs = targetMs - now.getTime();
  if (diffMs <= 0) {
    return 'resets soon';
  }
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) {
    return `resets in ${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0
      ? `resets in ${totalHours}h ${remMinutes}m`
      : `resets in ${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `resets in ${days}d ${remHours}h` : `resets in ${days}d`;
}

export function formatCurrencyAmount(amount: number, currency?: string): string {
  const code = (currency ?? 'USD').trim().toUpperCase();
  const formatted = Math.abs(amount) >= 1000
    ? amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : amount.toFixed(2);
  if (code === 'USD' || code === '$') return `$${formatted}`;
  if (code === 'CNY' || code === 'RMB' || code === '¥') return `¥${formatted}`;
  if (code === 'EUR' || code === '€') return `€${formatted}`;
  return `${code} ${formatted}`;
}

function formatPercentText(pct: number): string {
  const clamped = clampPercent(pct);
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

function formatCountCompact(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs < 1000) {
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }
  if (abs < 1_000_000) {
    return `${(value / 1000).toFixed(1).replace(/\.0$/u, '')}k`;
  }
  return `${(value / 1_000_000).toFixed(2).replace(/\.00$/u, '').replace(/(\.\d)0$/u, '$1')}M`;
}

export function formatBalanceMetric(balance: UsageBalanceMetric, now: Date = new Date()): string {
  const parts: string[] = [];
  if (balance.unlimited) {
    if (balance.used !== undefined) {
      parts.push(`Unlimited · used ${formatCurrencyAmount(balance.used, balance.currency)}`);
    } else {
      parts.push('Unlimited');
    }
  } else if (balance.remaining !== undefined && balance.total !== undefined && balance.total > 0) {
    parts.push(
      `${formatCurrencyAmount(balance.remaining, balance.currency)} / ${formatCurrencyAmount(balance.total, balance.currency)} left`,
    );
  } else if (balance.remaining !== undefined) {
    parts.push(`${formatCurrencyAmount(balance.remaining, balance.currency)} left`);
  } else if (balance.used !== undefined) {
    parts.push(`used ${formatCurrencyAmount(balance.used, balance.currency)}`);
  }

  const breakdown: string[] = [];
  if (balance.granted !== undefined && balance.toppedUp !== undefined) {
    breakdown.push(
      `granted ${formatCurrencyAmount(balance.granted, balance.currency)}`,
      `topped up ${formatCurrencyAmount(balance.toppedUp, balance.currency)}`,
    );
  } else if (balance.granted !== undefined) {
    breakdown.push(`granted ${formatCurrencyAmount(balance.granted, balance.currency)}`);
  } else if (balance.toppedUp !== undefined) {
    breakdown.push(`topped up ${formatCurrencyAmount(balance.toppedUp, balance.currency)}`);
  }
  if (breakdown.length > 0) {
    parts.push(`(${breakdown.join(', ')})`);
  }

  if (balance.expiresAt) {
    const expiresMs = Date.parse(balance.expiresAt);
    if (Number.isFinite(expiresMs)) {
      const dateStr = balance.expiresAt.slice(0, 10);
      parts.push(expiresMs <= now.getTime() ? `expired ${dateStr}` : `expires ${dateStr}`);
    }
  }

  return parts.join(' ');
}

function formatWindowLine(metric: UsageWindowMetric, now: Date): string {
  const parts: string[] = [];
  const remainingPct =
    metric.remainingPercent !== undefined
      ? clampPercent(metric.remainingPercent)
      : metric.usedPercent !== undefined
        ? clampPercent(100 - metric.usedPercent)
        : undefined;

  if (remainingPct !== undefined) {
    parts.push(`${formatPercentText(remainingPct)} left ${renderRemainingBar(remainingPct)}`);
  }

  if (
    metric.limitValue !== undefined &&
    metric.limitValue > 0 &&
    metric.usedValue !== undefined
  ) {
    const unitSuffix = metric.unit ? ` ${metric.unit}` : '';
    const remPart =
      metric.remainingValue !== undefined
        ? ` (${formatCountCompact(metric.remainingValue)} left)`
        : '';
    parts.push(
      `${formatCountCompact(metric.usedValue)}/${formatCountCompact(metric.limitValue)}${unitSuffix} used${remPart}`,
    );
  } else if (metric.remainingValue !== undefined && remainingPct === undefined) {
    const unitSuffix = metric.unit ? ` ${metric.unit}` : '';
    parts.push(`${formatCountCompact(metric.remainingValue)}${unitSuffix} left`);
  }

  if (metric.resetAt) {
    parts.push(formatResetCountdown(metric.resetAt, now));
  }

  const detail = parts.length > 0 ? parts.join('  ') : 'no data';
  return `      ${metric.label}: ${detail}`;
}

function formatLocalStatsInline(stats: UsageLocalStatsMetric): string {
  const parts: string[] = [];
  if (stats.sessions !== undefined) {
    parts.push(`${stats.sessions} session${stats.sessions === 1 ? '' : 's'}`);
  }
  if (stats.prompts !== undefined) {
    parts.push(`${stats.prompts} prompt${stats.prompts === 1 ? '' : 's'}`);
  }
  if (stats.totalTokens !== undefined && stats.totalTokens > 0) {
    parts.push(`${formatCountCompact(stats.totalTokens)} tok`);
  }
  if (stats.cost !== undefined) {
    parts.push(formatCurrencyAmount(stats.cost, stats.currency ?? 'USD'));
  }
  const windowLabel = stats.days !== undefined ? `${stats.days}d` : 'all';
  return parts.length > 0
    ? `local (${windowLabel}): ${parts.join(' · ')}`
    : `local (${windowLabel}): no activity`;
}

function formatTargetBlock(
  target: UsageTargetReport,
  now: Date,
  verbose: boolean,
): string[] {
  const lines: string[] = [];
  const badge = target.inUse ? '*' : ' ';
  const metaParts: string[] = [target.adapter];
  if (target.plan) {
    metaParts.push(target.plan);
  }
  const meta = `[${metaParts.join(' · ')}]`;
  const rolesPart =
    target.inUseRoles && target.inUseRoles.length > 0
      ? ` (${target.inUseRoles.join(', ')})`
      : '';
  const latencyPart =
    verbose && target.latencyMs !== undefined ? ` [${target.latencyMs}ms]` : '';

  const headerPrefix = `  ${badge} ${target.id}  ${meta}${rolesPart}${latencyPart}`;

  if (target.status === 'auth_error') {
    lines.push(`${headerPrefix}  ✗ auth: ${target.error ?? target.summary}`);
    return lines;
  }
  if (target.status === 'entitlement_error') {
    lines.push(`${headerPrefix}  ✗ entitlement: ${target.error ?? target.summary}`);
    return lines;
  }
  if (target.status === 'error') {
    lines.push(`${headerPrefix}  ✗ error: ${target.error ?? target.summary}`);
    return lines;
  }
  if (target.status === 'unsupported') {
    lines.push(`${headerPrefix}  - unsupported: ${target.summary}`);
    return lines;
  }
  if (target.status === 'disabled') {
    lines.push(`${headerPrefix}  - disabled`);
    return lines;
  }
  if (target.status === 'local_only') {
    const detail = target.localStats ? formatLocalStatsInline(target.localStats) : target.summary;
    lines.push(`${headerPrefix}  ${detail}`);
    return lines;
  }

  const hasWindows = Boolean(target.windows && target.windows.length > 0);
  const balanceText = target.balance ? formatBalanceMetric(target.balance, now) : '';

  if (!hasWindows) {
    const inlineDetail = balanceText || target.summary;
    lines.push(`${headerPrefix}  ${inlineDetail}`);
    return lines;
  }

  lines.push(balanceText ? `${headerPrefix}  ${balanceText}` : headerPrefix);
  for (const w of target.windows!) {
    lines.push(formatWindowLine(w, now));
  }
  return lines;
}

function formatVerifiableUsd(amount: number): string {
  if (amount > 0 && amount < 0.01) {
    return `$${amount.toFixed(4)}`;
  }
  return formatCurrencyAmount(amount, 'USD');
}

function formatLocalUsageSection(localUsage: LocalTokenUsageReport): string[] {
  const lines: string[] = [];
  const periodLabel = localUsage.windowLabel
    ? localUsage.windowLabel
    : localUsage.days !== undefined
      ? `last ${localUsage.days}d`
      : localUsage.sinceIso && localUsage.untilIso
        ? `${localUsage.sinceIso.slice(0, 19)}..${localUsage.untilIso.slice(0, 19)}`
        : localUsage.sinceIso
          ? `since ${localUsage.sinceIso.slice(0, 10)}`
          : 'all time';

  const filterTags: string[] = [periodLabel];
  if (localUsage.sessionCode ?? localUsage.workSessionId) {
    filterTags.push(`session=${localUsage.sessionCode ?? localUsage.workSessionId}`);
  }
  if (localUsage.taskKey ?? localUsage.sessionTaskId) {
    filterTags.push(`task=${localUsage.taskKey ?? localUsage.sessionTaskId}`);
  }
  lines.push(`Local Token Usage (${filterTags.join(' · ')}):`);

  const hasAnyRuns =
    localUsage.total.runCount > 0 ||
    localUsage.rows.length > 0 ||
    (localUsage.runBreakdown?.totalRuns ?? 0) > 0;
  if (!hasAnyRuns) {
    lines.push('  No local token usage recorded in this period.');
    return lines;
  }

  if (localUsage.total.runCount > 0) {
    lines.push(
      `  Total: ${formatTokenUsageDetailed(localUsage.total)} across ${localUsage.total.runCount} run${localUsage.total.runCount === 1 ? '' : 's'}`,
    );
  } else if (localUsage.runBreakdown && localUsage.runBreakdown.totalRuns > 0) {
    lines.push(
      `  Total: usage unknown across ${localUsage.runBreakdown.totalRuns} run${localUsage.runBreakdown.totalRuns === 1 ? '' : 's'}`,
    );
  }

  if (localUsage.runBreakdown) {
    const rb = localUsage.runBreakdown;
    lines.push(
      `  Runs: total=${rb.totalRuns} · failed=${rb.failedRuns} · retries=${rb.retryRuns} · waits=${rb.waitCalls} · missing_usage=${rb.missingUsageRuns}`,
    );
  }

  if (localUsage.costSummary) {
    const cs = localUsage.costSummary;
    if (cs.status === 'verified' && cs.verifiableCostUsd !== null) {
      lines.push(
        `  Cost (${cs.pricingVersion}): ${formatVerifiableUsd(cs.verifiableCostUsd)} (verified)`,
      );
    } else if (cs.status === 'partial' && cs.verifiableCostUsd !== null) {
      const partialReasons: string[] = [];
      if (cs.unpricedRowCount > 0) {
        const missingList = cs.unpricedModels.length > 0 ? `: ${cs.unpricedModels.join(', ')}` : '';
        partialReasons.push(`${cs.unpricedRowCount} unpriced${missingList}`);
      }
      const missingRuns = localUsage.runBreakdown?.missingUsageRuns ?? 0;
      if (missingRuns > 0) {
        partialReasons.push(`${missingRuns} missing usage`);
      }
      const reasonSuffix = partialReasons.length > 0 ? `; ${partialReasons.join(', ')}` : '';
      lines.push(
        `  Cost (${cs.pricingVersion}): ${formatVerifiableUsd(cs.verifiableCostUsd)} verifiable (partial${reasonSuffix})`,
      );
    } else if (cs.status === 'unpriced') {
      const missingList = cs.unpricedModels.length > 0 ? ` (${cs.unpricedModels.join(', ')})` : '';
      const missingRuns = localUsage.runBreakdown?.missingUsageRuns ?? 0;
      const reason =
        cs.unpricedRowCount === 0 && missingRuns > 0
          ? `usage missing for ${missingRuns} run${missingRuns === 1 ? '' : 's'}`
          : `pricing unavailable${missingList}`;
      lines.push(`  Cost (${cs.pricingVersion}): unknown / unpriced — ${reason}`);
    } else {
      lines.push(`  Cost (${cs.pricingVersion}): unknown / no billable usage`);
    }
  }

  for (const row of localUsage.rows) {
    const modelPart = row.model ? ` @ ${row.model}` : '';
    const compact = formatTokenUsageCompact(row.stats, { includeTotal: true }) || '0 tok';
    const costPart =
      row.costStatus === 'verified' && row.verifiableCostUsd !== null && row.verifiableCostUsd !== undefined
        ? ` · ${formatVerifiableUsd(row.verifiableCostUsd)}`
        : row.costStatus === 'unpriced'
          ? ' · unpriced'
          : '';
    lines.push(
      `  - ${row.agentRef}${modelPart}  ${compact}${costPart}  (${row.stats.runCount} run${row.stats.runCount === 1 ? '' : 's'})`,
    );
  }

  if (localUsage.topDrivers && localUsage.topDrivers.length > 0) {
    lines.push('  Top Cost Drivers:');
    for (const d of localUsage.topDrivers.slice(0, 3)) {
      const costStr =
        d.costStatus === 'verified' && d.verifiableCostUsd !== null
          ? formatVerifiableUsd(d.verifiableCostUsd)
          : 'unpriced';
      const extraFlags: string[] = [];
      if (d.failedRuns > 0) extraFlags.push(`failed=${d.failedRuns}`);
      if (d.retryRuns > 0) extraFlags.push(`retries=${d.retryRuns}`);
      const flagsSuffix = extraFlags.length > 0 ? ` [${extraFlags.join(', ')}]` : '';
      lines.push(
        `  * ${d.label}  ${formatCountCompact(d.totalTokens)} tok · ${costStr} (${d.runCount} run${d.runCount === 1 ? '' : 's'})${flagsSuffix}`,
      );
    }
  }

  if (localUsage.budgetWarning) {
    lines.push(`  ⚠ Budget Warning: ${localUsage.budgetWarning.message}`);
  }
  return lines;
}

export function formatUsageReport(
  report: UsageReport,
  opts?: FormatUsageReportOptions,
): string {
  const now = opts?.now ?? new Date();
  const verbose = opts?.verbose ?? false;
  const sections: string[] = [];

  const acpTargets = report.targets.filter((t) => t.kind === 'acp');
  const providerTargets = report.targets.filter((t) => t.kind === 'provider');

  if (report.scope !== 'local') {
    const cacheTag = report.cached ? 'cached' : 'live';
    const filterTag = report.onlyUsed ? ' · in-use only' : '';
    sections.push(`Usage (${cacheTag}${filterTag})`);
  }

  if (acpTargets.length > 0) {
    const lines = ['ACP Agents:'];
    for (const target of acpTargets) {
      lines.push(...formatTargetBlock(target, now, verbose));
    }
    sections.push(lines.join('\n'));
  }

  if (providerTargets.length > 0) {
    const lines = ['Providers:'];
    for (const target of providerTargets) {
      lines.push(...formatTargetBlock(target, now, verbose));
    }
    sections.push(lines.join('\n'));
  }

  if (report.localUsage) {
    sections.push(formatLocalUsageSection(report.localUsage).join('\n'));
  }

  if (report.targets.length === 0 && !report.localUsage) {
    sections.push('No matching usage targets found.');
  }

  const hiddenParts: string[] = [];
  if (report.hiddenUnsupportedCount > 0) {
    hiddenParts.push(`${report.hiddenUnsupportedCount} unsupported`);
  }
  if (report.hiddenDisabledCount > 0) {
    hiddenParts.push(`${report.hiddenDisabledCount} disabled`);
  }
  if (hiddenParts.length > 0) {
    sections.push(`Hidden: ${hiddenParts.join(', ')} (use --all to show all)`);
  }

  return sections.join('\n\n');
}

import type { HarnessUsage } from 'harnix';

export type UsageRecordInput = HarnessUsage & {
  readonly externalContext?: boolean;
};

export interface TokenUsageStats {
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly cacheHitRate?: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly runCount: number;
}

export interface WorkSessionTokenUsageSummary {
  readonly total: TokenUsageStats;
  readonly orchestrator: TokenUsageStats;
  readonly tasks: TokenUsageStats;
  readonly delegations: TokenUsageStats;
  readonly byTaskId: Readonly<Record<string, TokenUsageStats>>;
}

export const EMPTY_TOKEN_USAGE_STATS: TokenUsageStats = Object.freeze({
  inputTokens: 0,
  uncachedInputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  thoughtTokens: 0,
  turns: 0,
  toolCalls: 0,
  runCount: 0,
});

export const EMPTY_WORK_SESSION_TOKEN_USAGE_SUMMARY: WorkSessionTokenUsageSummary = Object.freeze({
  total: EMPTY_TOKEN_USAGE_STATS,
  orchestrator: EMPTY_TOKEN_USAGE_STATS,
  tasks: EMPTY_TOKEN_USAGE_STATS,
  delegations: EMPTY_TOKEN_USAGE_STATS,
  byTaskId: Object.freeze({}),
});

function toNonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function computeCacheHitRate(
  inputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number | undefined {
  if (inputTokens > 0 && (cacheReadTokens > 0 || cacheWriteTokens > 0)) {
    return Math.min(1, Math.max(0, cacheReadTokens / inputTokens));
  }
  return undefined;
}

function isNormalizedTokenUsageStats(
  record: UsageRecordInput | TokenUsageStats,
): record is TokenUsageStats {
  const candidate = record as Partial<TokenUsageStats>;
  return (
    typeof candidate.runCount === 'number' &&
    typeof candidate.uncachedInputTokens === 'number'
  );
}

/**
 * Normalizes a raw `HarnessUsage` / `StoredUsage` record across both provider conventions:
 * - Anthropic / exclusive: `inputTokens` excludes `cacheReadTokens` and `cacheWriteTokens`,
 *   so normalized `inputTokens = rawIn + cacheRead + cacheWrite`, `uncachedInputTokens = rawIn`.
 * - OpenAI / Gemini / inclusive: `inputTokens` already includes cached tokens,
 *   so normalized `inputTokens = rawIn`, `uncachedInputTokens = max(0, rawIn - cacheRead - cacheWrite)`.
 */
export function normalizeUsageRecord(usage: UsageRecordInput | undefined): TokenUsageStats {
  if (!usage) return EMPTY_TOKEN_USAGE_STATS;

  const rawIn = toNonNegativeInt(usage.inputTokens);
  const rawOut = toNonNegativeInt(usage.outputTokens);
  const cacheRead = toNonNegativeInt(usage.cacheReadTokens);
  const cacheWrite = toNonNegativeInt(usage.cacheWriteTokens);
  const thought = toNonNegativeInt(usage.thoughtTokens);
  const rawTotal =
    typeof usage.totalTokens === 'number' &&
    Number.isFinite(usage.totalTokens) &&
    usage.totalTokens > 0
      ? Math.round(usage.totalTokens)
      : undefined;
  const turns = toNonNegativeInt(usage.turns);
  const toolCalls = toNonNegativeInt(usage.toolCalls);

  if (
    rawIn === 0 &&
    rawOut === 0 &&
    cacheRead === 0 &&
    cacheWrite === 0 &&
    thought === 0 &&
    rawTotal === undefined &&
    turns === 0 &&
    toolCalls === 0
  ) {
    return EMPTY_TOKEN_USAGE_STATS;
  }

  let inputTokens = rawIn;
  let uncachedInputTokens = rawIn;

  if (cacheRead > 0 || cacheWrite > 0) {
    let isExclusive: boolean;
    if (rawIn < cacheRead) {
      isExclusive = true;
    } else if (rawTotal !== undefined && rawTotal > 0) {
      const excl = rawIn + cacheRead + cacheWrite + rawOut;
      const incl = rawIn + rawOut;
      const exclDiff = Math.min(Math.abs(rawTotal - excl), Math.abs(rawTotal - (excl + thought)));
      const inclDiff = Math.min(Math.abs(rawTotal - incl), Math.abs(rawTotal - (incl + thought)));
      if (exclDiff !== inclDiff) {
        isExclusive = exclDiff < inclDiff;
      } else {
        isExclusive = cacheWrite > 0;
      }
    } else if (cacheWrite > 0) {
      isExclusive = true;
    } else {
      isExclusive = false;
    }

    if (isExclusive) {
      inputTokens = rawIn + cacheRead + cacheWrite;
      uncachedInputTokens = rawIn;
    } else {
      inputTokens = rawIn;
      uncachedInputTokens = Math.max(0, rawIn - cacheRead - cacheWrite);
    }
  }

  const totalTokens = rawTotal !== undefined ? rawTotal : inputTokens + rawOut + thought;
  const cacheHitRate = computeCacheHitRate(inputTokens, cacheRead, cacheWrite);

  return {
    inputTokens,
    uncachedInputTokens,
    outputTokens: rawOut,
    totalTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    thoughtTokens: thought,
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    turns,
    toolCalls,
    runCount: 1,
  };
}

function isEmptyStats(stats: TokenUsageStats): boolean {
  return (
    stats.runCount === 0 &&
    stats.totalTokens === 0 &&
    stats.inputTokens === 0 &&
    stats.outputTokens === 0 &&
    stats.cacheReadTokens === 0 &&
    stats.cacheWriteTokens === 0 &&
    stats.thoughtTokens === 0 &&
    stats.turns === 0 &&
    stats.toolCalls === 0
  );
}

export function mergeTokenUsageStats(
  a: TokenUsageStats,
  b: TokenUsageStats,
): TokenUsageStats {
  if (isEmptyStats(a)) return b;
  if (isEmptyStats(b)) return a;

  const inputTokens = a.inputTokens + b.inputTokens;
  const uncachedInputTokens = a.uncachedInputTokens + b.uncachedInputTokens;
  const outputTokens = a.outputTokens + b.outputTokens;
  const totalTokens = a.totalTokens + b.totalTokens;
  const cacheReadTokens = a.cacheReadTokens + b.cacheReadTokens;
  const cacheWriteTokens = a.cacheWriteTokens + b.cacheWriteTokens;
  const thoughtTokens = a.thoughtTokens + b.thoughtTokens;
  const turns = a.turns + b.turns;
  const toolCalls = a.toolCalls + b.toolCalls;
  const runCount = a.runCount + b.runCount;
  const cacheHitRate = computeCacheHitRate(inputTokens, cacheReadTokens, cacheWriteTokens);

  return {
    inputTokens,
    uncachedInputTokens,
    outputTokens,
    totalTokens,
    cacheReadTokens,
    cacheWriteTokens,
    thoughtTokens,
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    turns,
    toolCalls,
    runCount,
  };
}

export function aggregateTokenUsage(
  records: readonly (UsageRecordInput | TokenUsageStats | undefined)[],
): TokenUsageStats {
  let acc = EMPTY_TOKEN_USAGE_STATS;
  for (const record of records) {
    if (!record) continue;
    const normalized = isNormalizedTokenUsageStats(record)
      ? record
      : normalizeUsageRecord(record);
    acc = mergeTokenUsageStats(acc, normalized);
  }
  return acc;
}

/**
 * Sums multiple `HarnessUsage` records (e.g. council seats + master) into a single
 * canonical inclusive `HarnessUsage` while preserving `cacheReadTokens`, `cacheWriteTokens`,
 * and `thoughtTokens`.
 */
export function sumHarnessUsages(usages: readonly (HarnessUsage | undefined)[]): HarnessUsage {
  const agg = aggregateTokenUsage(usages);
  return {
    inputTokens: agg.inputTokens,
    outputTokens: agg.outputTokens,
    totalTokens: agg.totalTokens,
    ...(agg.cacheReadTokens > 0 ? { cacheReadTokens: agg.cacheReadTokens } : {}),
    ...(agg.cacheWriteTokens > 0 ? { cacheWriteTokens: agg.cacheWriteTokens } : {}),
    ...(agg.thoughtTokens > 0 ? { thoughtTokens: agg.thoughtTokens } : {}),
    turns: agg.turns,
    toolCalls: agg.toolCalls,
  };
}

function mergePositiveField(
  baseVal: number | undefined,
  patchVal: number | undefined,
): number | undefined {
  if (typeof patchVal === 'number' && Number.isFinite(patchVal)) {
    if (patchVal > 0) return patchVal;
    if (patchVal === 0 && (baseVal === undefined || baseVal <= 0)) return 0;
  }
  return baseVal;
}

/**
 * Merges streaming `usage.updated` frames cleanly without overwriting positive values
 * with `undefined` or placeholder `0`s.
 */
export function mergeLiveHarnessUsage(
  base: UsageRecordInput | undefined,
  patch: UsageRecordInput | undefined,
): UsageRecordInput | undefined {
  if (!patch) return base;
  const turns = mergePositiveField(base?.turns, patch.turns);
  const toolCalls = mergePositiveField(base?.toolCalls, patch.toolCalls);
  const inputTokens = mergePositiveField(base?.inputTokens, patch.inputTokens);
  const outputTokens = mergePositiveField(base?.outputTokens, patch.outputTokens);
  const totalTokens = mergePositiveField(base?.totalTokens, patch.totalTokens);
  const cacheReadTokens = mergePositiveField(base?.cacheReadTokens, patch.cacheReadTokens);
  const cacheWriteTokens = mergePositiveField(base?.cacheWriteTokens, patch.cacheWriteTokens);
  const thoughtTokens = mergePositiveField(base?.thoughtTokens, patch.thoughtTokens);
  const contextTokens = mergePositiveField(base?.contextTokens, patch.contextTokens);
  const contextWindow = mergePositiveField(base?.contextWindow, patch.contextWindow);
  const externalContext =
    patch.externalContext === true || base?.externalContext === true ? true : undefined;

  if (
    turns === undefined &&
    toolCalls === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    thoughtTokens === undefined &&
    contextTokens === undefined &&
    contextWindow === undefined &&
    externalContext === undefined
  ) {
    return base;
  }

  return {
    ...(turns !== undefined ? { turns } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(externalContext !== undefined ? { externalContext } : {}),
  };
}

function formatCompactCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  const rounded = Math.round(tokens);
  if (rounded < 1000) return String(rounded);
  if (rounded < 100_000) {
    return `${(rounded / 1000).toFixed(1).replace(/\.0$/u, '')}k`;
  }
  if (rounded < 999_500) {
    return `${Math.round(rounded / 1000)}k`;
  }
  const millions = rounded / 1_000_000;
  const fixed = millions >= 10 ? millions.toFixed(1) : millions.toFixed(2);
  return `${fixed.replace(/\.0+$/u, '').replace(/(\.\d)0$/u, '$1')}M`;
}

function formatDetailedCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  const rounded = Math.round(tokens);
  if (rounded < 1000) return String(rounded);
  if (rounded < 1_000_000) return `${(rounded / 1000).toFixed(1)}k`;
  return `${(rounded / 1_000_000).toFixed(2)}M`;
}

export interface FormatTokenUsageCompactOptions {
  readonly style?: 'arrows' | 'labels';
  readonly includeTotal?: boolean;
  readonly ultraCompact?: boolean;
}

/**
 * Formats compact token usage strings for status bars, sidebars, and tables:
 * - `{ includeTotal: true }` → `Σ142k (↑120k ↓22k · 79% hit)`
 * - default (`{ style: 'arrows' }`) → `↑10.2k ↓2.1k · 78%`
 * - `{ ultraCompact: true }` → `Σ142k · 79%` (or `142k` when `includeTotal: false`)
 * - fallback when only `totalTokens > 0` → `142k tok`
 */
export function formatTokenUsageCompact(
  stats: TokenUsageStats,
  opts?: FormatTokenUsageCompactOptions,
): string {
  const effectiveTotal =
    stats.totalTokens > 0
      ? stats.totalTokens
      : stats.inputTokens + stats.outputTokens + stats.thoughtTokens;
  if (effectiveTotal <= 0) return '';

  const style = opts?.style ?? 'arrows';
  const ultraCompact = opts?.ultraCompact ?? false;
  const totalStr = formatCompactCount(effectiveTotal);
  const hitPct =
    stats.cacheHitRate !== undefined ? `${Math.round(stats.cacheHitRate * 100)}%` : undefined;

  if (ultraCompact) {
    if (opts?.includeTotal === false) {
      return totalStr;
    }
    return hitPct ? `Σ${totalStr} · ${hitPct}` : `Σ${totalStr}`;
  }

  const hasIo = stats.inputTokens > 0 || stats.outputTokens > 0;
  if (!hasIo) {
    return `${totalStr} tok`;
  }

  const includeTotal = opts?.includeTotal ?? false;
  const inStr = formatCompactCount(stats.inputTokens);
  const outStr = formatCompactCount(stats.outputTokens);
  const ioPart = style === 'labels' ? `in ${inStr} · out ${outStr}` : `↑${inStr} ↓${outStr}`;

  if (includeTotal) {
    const hitSuffix = hitPct ? (style === 'labels' ? ` · hit ${hitPct}` : ` · ${hitPct} hit`) : '';
    return style === 'labels'
      ? `${totalStr} tok (${ioPart}${hitSuffix})`
      : `Σ${totalStr} (${ioPart}${hitSuffix})`;
  }

  const hitSuffix = hitPct ? (style === 'labels' ? ` · hit ${hitPct}` : ` · ${hitPct}`) : '';
  return `${ioPart}${hitSuffix}`;
}

/**
 * Formats detailed multi-metric token usage:
 * e.g. `142.3k total (in 120.1k · out 22.2k · cache hit 95.0k [79.1%] · cache write 1.2k · thought 4.5k)`
 */
export function formatTokenUsageDetailed(stats: TokenUsageStats): string {
  const effectiveTotal =
    stats.totalTokens > 0
      ? stats.totalTokens
      : stats.inputTokens + stats.outputTokens + stats.thoughtTokens;
  if (effectiveTotal <= 0) return '0';

  const parts: string[] = [];
  if (stats.inputTokens > 0 || stats.outputTokens > 0) {
    parts.push(`in ${formatDetailedCount(stats.inputTokens)}`);
    parts.push(`out ${formatDetailedCount(stats.outputTokens)}`);
  }
  if (stats.cacheReadTokens > 0) {
    const pct =
      stats.cacheHitRate !== undefined ? ` [${(stats.cacheHitRate * 100).toFixed(1)}%]` : '';
    parts.push(`cache hit ${formatDetailedCount(stats.cacheReadTokens)}${pct}`);
  }
  if (stats.cacheWriteTokens > 0) {
    parts.push(`cache write ${formatDetailedCount(stats.cacheWriteTokens)}`);
  }
  if (stats.thoughtTokens > 0) {
    parts.push(`thought ${formatDetailedCount(stats.thoughtTokens)}`);
  }

  const totalLabel = `${formatDetailedCount(effectiveTotal)} total`;
  return parts.length > 0 ? `${totalLabel} (${parts.join(' · ')})` : totalLabel;
}

/**
 * Formats WorkSession breakdown across orchestrator, tasks, and delegations:
 * e.g. `orchestrator 42.1k · tasks 100.2k` (adding `delegations ...` when > 0)
 */
export function formatWorkSessionUsageBreakdown(
  summary: WorkSessionTokenUsageSummary,
): string {
  const parts: string[] = [];
  if (summary.orchestrator.totalTokens > 0) {
    parts.push(`orchestrator ${formatDetailedCount(summary.orchestrator.totalTokens)}`);
  }
  if (summary.tasks.totalTokens > 0) {
    parts.push(`tasks ${formatDetailedCount(summary.tasks.totalTokens)}`);
  }
  if (summary.delegations.totalTokens > 0) {
    parts.push(`delegations ${formatDetailedCount(summary.delegations.totalTokens)}`);
  }
  return parts.join(' · ');
}

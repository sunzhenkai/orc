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

export interface LocalTokenUsageRow {
  readonly harnessKind: HarnessKind;
  readonly agentRef: string;
  readonly model?: string;
  readonly stats: TokenUsageStats;
  readonly lastUsedAt?: string;
}

export interface LocalTokenUsageReport {
  readonly sinceIso?: string;
  readonly days?: number;
  readonly domainId?: string;
  readonly total: TokenUsageStats;
  readonly rows: readonly LocalTokenUsageRow[];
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

/**
 * Parses `$usage ...` / `orc usage ...` argument strings.
 *
 * Supported forms:
 * - (empty) -> default (enabled supported ACP agents + providers)
 * - `all` | `--all` | `-a` -> include unsupported & disabled targets (or all-time when combined with `local`)
 * - `agents` | `acp` -> only ACP agents
 * - `providers` | `provider` -> only providers
 * - `local` -> local SQLite token usage breakdown (supports `--days <N>` or `--all`)
 * - `<targetId>` -> exact or fuzzy query for a single target
 * - `--used` | `--active` -> filter to targets currently in use
 * - `--refresh` | `--no-cache` -> bypass in-memory TTL cache
 * - `--days <N>` -> day window for local token usage / opencode local stats
 */
export function parseUsageCommandArgs(rawRest: string): ParsedUsageCommand {
  const tokens = tokenizeArgs(rawRest.trim());

  let scope: UsageCommandScope | undefined;
  let targetId: string | undefined;
  let includeAll = false;
  let onlyUsed = false;
  let forceRefresh = false;
  let days: number | undefined;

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
    if (tok.startsWith('-')) {
      throw new Error(
        `Unknown option '${tok}'. Usage: usage [all|agents|providers|local|<id>] [--all] [--used] [--refresh] [--days <N>]`,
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
      `Unexpected argument '${tok}'. Usage: usage [all|agents|providers|local|<id>] [--all] [--used] [--refresh] [--days <N>]`,
    );
  }

  const finalScope: UsageCommandScope = scope ?? (includeAll ? 'all' : 'default');

  return {
    scope: finalScope,
    ...(targetId !== undefined ? { targetId } : {}),
    includeAll,
    onlyUsed,
    forceRefresh,
    ...(days !== undefined ? { days } : {}),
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

function formatLocalUsageSection(localUsage: LocalTokenUsageReport): string[] {
  const lines: string[] = [];
  const periodLabel =
    localUsage.days !== undefined
      ? `last ${localUsage.days}d`
      : localUsage.sinceIso
        ? `since ${localUsage.sinceIso.slice(0, 10)}`
        : 'all time';
  lines.push(`Local Token Usage (${periodLabel}):`);

  if (localUsage.total.runCount === 0 && localUsage.rows.length === 0) {
    lines.push('  No local token usage recorded in this period.');
    return lines;
  }

  lines.push(
    `  Total: ${formatTokenUsageDetailed(localUsage.total)} across ${localUsage.total.runCount} run${localUsage.total.runCount === 1 ? '' : 's'}`,
  );

  for (const row of localUsage.rows) {
    const modelPart = row.model ? ` @ ${row.model}` : '';
    const compact = formatTokenUsageCompact(row.stats, { includeTotal: true }) || '0 tok';
    lines.push(
      `  - ${row.agentRef}${modelPart}  ${compact}  (${row.stats.runCount} run${row.stats.runCount === 1 ? '' : 's'})`,
    );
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

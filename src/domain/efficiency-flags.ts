export const DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS = 200_000;

export interface EfficiencyFlags {
  /** Stage 2: opt-in event-driven `yieldToRunner` in `task_wait` + `WorkSessionRunner`. Default OFF. */
  readonly waitYield: boolean;
  /** Stage 2: opt-in compact JSON result payload in `task_wait`. Default OFF. */
  readonly waitCompactResult: boolean;
  /** Stage 3: opt-in auto-reuse `contextTokens` soft threshold rotation. Default OFF. */
  readonly contextAutoReuseThreshold: boolean;
  /** Stage 3: configurable soft threshold in tokens when `contextAutoReuseThreshold` is ON (default 200000). */
  readonly contextAutoReuseThresholdTokens: number;
  /** Stage 3: opt-in scoped range-reading guidance in worker briefs / prompts. Default OFF. */
  readonly contextScopedReadHint: boolean;
  /** Stage 4: opt-in rule fast-path for simple ordinary-wait handoffs before multi-task LLM branch. Default OFF. */
  readonly handoffSimpleWaitRule: boolean;
}

export interface EfficiencyFlagsOverride {
  readonly waitYield?: boolean;
  readonly waitCompactResult?: boolean;
  readonly contextAutoReuseThreshold?: boolean;
  readonly contextAutoReuseThresholdTokens?: number;
  readonly contextScopedReadHint?: boolean;
  readonly handoffSimpleWaitRule?: boolean;
}

export const DEFAULT_EFFICIENCY_FLAGS: EfficiencyFlags = Object.freeze({
  waitYield: false,
  waitCompactResult: false,
  contextAutoReuseThreshold: false,
  contextAutoReuseThresholdTokens: DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS,
  contextScopedReadHint: false,
  handoffSimpleWaitRule: false,
});

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return undefined;
  if (cleaned === '1' || cleaned === 'true' || cleaned === 'yes' || cleaned === 'on') {
    return true;
  }
  if (cleaned === '0' || cleaned === 'false' || cleaned === 'no' || cleaned === 'off') {
    return false;
  }
  return undefined;
}

function parsePositiveTokenThreshold(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.trim();
  if (!/^\d+$/u.test(cleaned)) return undefined;
  const n = Number.parseInt(cleaned, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Resolves process/runtime efficiency experiment flags from environment variables and optional
 * explicit runtime overrides. All experiment flags default strictly to OFF and never mutate
 * shared config or SQLite state.
 *
 * Supported environment variables:
 * - `ORC_EXP_WAIT_YIELD` (`1`/`true`/`on`)
 * - `ORC_EXP_WAIT_COMPACT_RESULT` (`1`/`true`/`on`)
 * - `ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD` (`1`/`true`/`on` or positive integer token threshold, e.g. `200000`)
 * - `ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS` (positive integer token threshold, default `200000`)
 * - `ORC_EXP_CONTEXT_SCOPED_READ_HINT` (`1`/`true`/`on`)
 * - `ORC_EXP_HANDOFF_SIMPLE_WAIT_RULE` (`1`/`true`/`on`)
 */
export function resolveEfficiencyFlags(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly overrides?: EfficiencyFlagsOverride;
}): EfficiencyFlags {
  const env = options?.env ?? process.env;
  const overrides = options?.overrides;

  const rawContextThresholdEnv = env['ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD'];
  const parsedContextThresholdNum = parsePositiveTokenThreshold(rawContextThresholdEnv);
  const parsedContextThresholdBool = parseEnvBoolean(rawContextThresholdEnv);
  const explicitTokensEnv = parsePositiveTokenThreshold(
    env['ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS'],
  );

  const waitYield =
    overrides?.waitYield ?? parseEnvBoolean(env['ORC_EXP_WAIT_YIELD']) ?? false;
  const waitCompactResult =
    overrides?.waitCompactResult ?? parseEnvBoolean(env['ORC_EXP_WAIT_COMPACT_RESULT']) ?? false;
  const contextAutoReuseThreshold =
    overrides?.contextAutoReuseThreshold ??
    (parsedContextThresholdNum !== undefined
      ? true
      : (parsedContextThresholdBool ?? false));

  const overrideTokens =
    overrides?.contextAutoReuseThresholdTokens !== undefined &&
    Number.isFinite(overrides.contextAutoReuseThresholdTokens) &&
    overrides.contextAutoReuseThresholdTokens > 0
      ? Math.trunc(overrides.contextAutoReuseThresholdTokens)
      : undefined;

  const contextAutoReuseThresholdTokens =
    overrideTokens ??
    explicitTokensEnv ??
    parsedContextThresholdNum ??
    DEFAULT_CONTEXT_AUTO_REUSE_THRESHOLD_TOKENS;

  const contextScopedReadHint =
    overrides?.contextScopedReadHint ??
    parseEnvBoolean(env['ORC_EXP_CONTEXT_SCOPED_READ_HINT']) ??
    false;
  const handoffSimpleWaitRule =
    overrides?.handoffSimpleWaitRule ??
    parseEnvBoolean(env['ORC_EXP_HANDOFF_SIMPLE_WAIT_RULE']) ??
    false;

  return Object.freeze({
    waitYield,
    waitCompactResult,
    contextAutoReuseThreshold,
    contextAutoReuseThresholdTokens,
    contextScopedReadHint,
    handoffSimpleWaitRule,
  });
}

/**
 * Phase 3 A1 rollback/disable switch for async `task_retry({ async: true })`.
 * Enabled by default (opt-in at call site via `async: true`); set `ORC_EXP_ASYNC_RETRY=0`
 * (or `false`/`no`/`off`) to disable and roll back to synchronous retry behavior.
 */
export function resolveAsyncRetryEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_ASYNC_RETRY']) ?? true;
}

/**
 * Phase 3 A2 rollback/disable switch for compact `task_list(view="summary"|"full", taskRef, cursor, limit)`
 * and optional `compact: true` write/status tool responses.
 * Enabled by default (opt-in at call site); set `ORC_EXP_COMPACT_TOOLS=0` (or `false`/`no`/`off`)
 * to disable and roll back to legacy full responses.
 */
export function resolveCompactToolsEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_COMPACT_TOOLS']) ?? true;
}

/**
 * Phase 3 A4 rollback/disable switch for immediate deterministic handoff delivery
 * with version-gated asynchronous LLM summary enrichment.
 * Enabled by default; set `ORC_EXP_IMMEDIATE_HANDOFF=0` (or `false`/`no`/`off`)
 * to revert to legacy blocking distillation before finish.
 */
export function resolveImmediateHandoffEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_IMMEDIATE_HANDOFF']) ?? true;
}

/**
 * Phase 3 B1 rollback/disable switch for read-only symbol tools (`code_outline`, `read_symbol`).
 * Enabled by default; set `ORC_EXP_SYMBOL_READ=0` (or `false`/`no`/`off`) to disable registration
 * and revert to legacy file-reading tools only.
 */
export function resolveSymbolReadEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_SYMBOL_READ']) ?? true;
}

/**
 * Phase 3 B2 rollback/disable switch for structured upstream artifact/evidence handoff
 * with disk `contentVersion` staleness checks in `buildWorkerBrief`.
 * Enabled by default; set `ORC_EXP_ARTIFACT_HANDOFF=0` (or `false`/`no`/`off`) to disable
 * and revert to legacy flat `## Upstream Results` formatting.
 */
export function resolveArtifactHandoffEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_ARTIFACT_HANDOFF']) ?? true;
}

/**
 * Phase 3 B3 rollback/disable switch for direct controlled execution of whitelisted
 * read-only standard checks without spawning an LLM model worker.
 * Enabled by default; set `ORC_EXP_STANDARD_CHECK=0` (or `false`/`no`/`off`) to route
 * all tasks back to normal model workers.
 */
export function resolveStandardCheckEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_STANDARD_CHECK']) ?? true;
}

/**
 * Phase 3 B4 rollback/disable switch for incremental verification (in-flight check dedupe
 * and session-scoped result reuse with complete input-proof fingerprinting).
 * Enabled by default; set `ORC_EXP_INCREMENTAL_VERIFY=0` (or `false`/`no`/`off`) to always
 * execute checks fresh without deduplication or session reuse.
 */
export function resolveIncrementalVerifyEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_INCREMENTAL_VERIFY']) ?? true;
}

/**
 * Phase 3 B5 rollback/disable switch for structured failure evidence extraction and
 * targeted partial rerun planning (failing cases -> related set -> mandatory final full check).
 * Enabled by default; set `ORC_EXP_PARTIAL_RERUN=0` (or `false`/`no`/`off`) to disable
 * partial reruns and always run the original full check directly.
 */
export function resolvePartialRerunEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_PARTIAL_RERUN']) ?? true;
}

/**
 * Phase 3 B6 rollback/disable switch for dynamic backfill scheduling in `runTaskWave`
 * and `TaskDispatchManager` (recompute ready independent read-only tasks within the same
 * approved batch as individual slots free up, instead of waiting for whole-chunk barriers).
 * Enabled by default; set `ORC_EXP_DYNAMIC_BACKFILL=0` (or `false`/`no`/`off`) to disable
 * dynamic backfill and revert strictly to legacy whole-chunk barrier scheduling.
 */
export function resolveDynamicBackfillEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_DYNAMIC_BACKFILL']) ?? true;
}

/**
 * Phase 3 C1 rollback/disable switch for smart worker context reuse selection
 * (direct-dependency & file-overlap ranking combined with trusted `contextTokens` and remaining
 * context window to select `continue` / `compact_handoff` / `fresh`).
 * Enabled by default; set `ORC_EXP_SMART_CONTEXT_REUSE=0` (or `false`/`no`/`off`) to revert
 * strictly to legacy MRU / Phase 2 threshold reuse selection.
 */
export function resolveSmartContextReuseEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_SMART_CONTEXT_REUSE']) ?? true;
}

export interface CrossBatchContextPolicy {
  readonly smartContextReuseEnabled: boolean;
  readonly crossBatchThresholdEnabled: boolean;
  readonly crossBatchThresholdTokens: number;
}

/**
 * Phase 5 C1 helper resolving the effective cross-batch context reuse policy without mutating
 * legacy `EfficiencyFlags` defaults. `ORC_EXP_CONTEXT_AUTO_REUSE_THRESHOLD` stays OFF by default
 * and acts as the opt-in threshold gate (default 200,000 trusted `contextTokens`); when enabled
 * alongside smart C1 selection, same-batch direct-dependency/file-overlap tasks with ample
 * remaining window continue warmly while cross-batch tasks at or above threshold rotate to
 * `compact_handoff` (with dependencies) or `fresh` (unrelated).
 */
export function resolveCrossBatchContextPolicy(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly efficiencyFlags?: EfficiencyFlags;
  readonly smartContextReuseOverride?: boolean;
}): CrossBatchContextPolicy {
  const flags =
    options?.efficiencyFlags ??
    resolveEfficiencyFlags(options?.env ? { env: options.env } : undefined);
  const smartContextReuseEnabled = resolveSmartContextReuseEnabled({
    ...(options?.env ? { env: options.env } : {}),
    ...(options?.smartContextReuseOverride !== undefined
      ? { override: options.smartContextReuseOverride }
      : {}),
  });
  return Object.freeze({
    smartContextReuseEnabled,
    crossBatchThresholdEnabled: flags.contextAutoReuseThreshold,
    crossBatchThresholdTokens: flags.contextAutoReuseThresholdTokens,
  });
}

/**
 * Phase 3 C2 rollback/disable switch for session/task/time-window local usage analytics,
 * verifiable model-priced cost estimation, and once-per-session budget threshold warnings.
 * Enabled by default; set `ORC_EXP_BUDGET_ANALYTICS=0` (or `false`/`no`/`off`) to disable
 * C2 analytics/budget warnings and revert to legacy local token usage breakdown.
 */
export function resolveBudgetAnalyticsEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_BUDGET_ANALYTICS']) ?? true;
}

/**
 * Phase 3 C3 rollback/disable switch for repo/error-signature/freshness experience re-ranking,
 * provenance/applicability enrichment, and stale/conflict live-verification flagging in
 * `KnowledgeRetrievalService`.
 * Enabled by default; set `ORC_EXP_EXPERIENCE_REUSE=0` (or `false`/`no`/`off`) to disable
 * C3 re-ranking and revert to legacy retrieval ordering & formatting.
 */
export function resolveExperienceReuseEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_EXPERIENCE_REUSE']) ?? true;
}

/**
 * Phase 3 C4 rollback/disable switch for CLI subcommand & heavy-runtime lazy loading.
 * Enabled by default; set `ORC_EXP_CLI_LAZY_LOAD=0` (or `false`/`no`/`off`) to eagerly
 * preload CLI runtime/command modules at startup (rollback to pre-C4 eager loading).
 */
export function resolveCliLazyLoadEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_CLI_LAZY_LOAD']) ?? true;
}

/**
 * Phase 4 D1 rollback/disable switch for deduplicated & compressed `work_session` system prompts.
 * Enabled by default; set `ORC_EXP_PROMPT_SLIM=0` (or `false`/`no`/`off`) to restore the exact
 * legacy multi-plugin system prompts.
 */
export function resolvePromptSlimEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_PROMPT_SLIM']) ?? true;
}

/**
 * Phase 4 D2 rollback/disable switch for slimmed tool/parameter descriptions and safe
 * mode-based tool exposure filtering.
 * Enabled by default; set `ORC_EXP_TOOL_SCHEMA_SLIM=0` (or `false`/`no`/`off`) to restore
 * exact legacy tool schemas and exposure lists.
 */
export function resolveToolSchemaSlimEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_TOOL_SCHEMA_SLIM']) ?? true;
}

/**
 * Phase 4 D3 rollback/disable switch for static/dynamic system prompt prefix separation
 * (keeping invariant rules/anchors in a byte-stable prefix and placing volatile per-turn
 * state in a trailing `## Dynamic Session State` block).
 * Enabled by default; set `ORC_EXP_STABLE_PROMPT_PREFIX=0` (or `false`/`no`/`off`) to
 * restore exact legacy inline prompt ordering.
 */
export function resolveStablePromptPrefixEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_STABLE_PROMPT_PREFIX']) ?? true;
}

/**
 * Phase 4 D4 rollback/disable switch for deterministic context & worker brief budgets
 * (`sage-context.ts`, `buildWorkerBrief`, and `chat-service.ts` workspace/AGENTS.md capping).
 * Enabled by default; set `ORC_EXP_CONTEXT_BUDGET=0` (or `false`/`no`/`off`) to restore
 * legacy unbudgeted context injection.
 */
export function resolveContextBudgetEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_CONTEXT_BUDGET']) ?? true;
}

/**
 * Phase 4 Batch 2 D5 rollback/disable switch for tiered tool exposure (omitting rarely-used
 * administrative/diagnostic tools from routine `work_session` / `task_worker` wire tool schemas
 * while preserving direct callability and permission metadata).
 * Enabled by default; set `ORC_EXP_TIERED_TOOLS=0` (or `false`/`no`/`off`) to restore full
 * wire tool exposure.
 */
export function resolveTieredToolsEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_TIERED_TOOLS']) ?? true;
}

/**
 * Phase 4 Batch 2 D6 rollback/disable switch for multi-turn history & old tool-result compaction
 * (pruning oversized non-error tool outputs from turns older than the most recent 2 turns
 * without mutating persisted SQLite transcripts).
 * Enabled by default; set `ORC_EXP_HISTORY_COMPACT=0` (or `false`/`no`/`off`) to disable pruning.
 */
export function resolveHistoryCompactEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_HISTORY_COMPACT']) ?? true;
}

/**
 * Phase 4 Batch 2 D7 rollback/disable switch for short-task & direct-check low-latency
 * fast-path (parallelizing independent read-only Turn 1 preflight lookups with tight optional
 * timeout budgets and skipping unnecessary LLM `handoff_distill` on short deterministic
 * completed runs while preserving all permission, dangerGuard, and verification gates).
 * Enabled by default; set `ORC_EXP_SHORT_TASK_FASTPATH=0` (or `false`/`no`/`off`) to restore
 * legacy sequential preflight and legacy handoff distillation thresholds.
 */
export function resolveShortTaskFastPathEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_SHORT_TASK_FASTPATH']) ?? true;
}

/**
 * Rollback/disable switch for explicit event-driven continuous DAG scheduling (`mode="continuous"`).
 * Enabled by default (still requires explicit `mode: "continuous"` at call site);
 * set `ORC_EXP_CONTINUOUS_DAG=0` (or `false`/`no`/`off`) to reject `mode="continuous"` cleanly
 * while keeping atomic dynamic DAG transactions and execution protections active.
 */
export function resolveContinuousDagEnabled(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly override?: boolean;
}): boolean {
  if (options?.override !== undefined) return options.override;
  const env = options?.env ?? process.env;
  return parseEnvBoolean(env['ORC_EXP_CONTINUOUS_DAG']) ?? true;
}

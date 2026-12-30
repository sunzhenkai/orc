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

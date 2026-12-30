import type { SessionTask } from './types.js';

export type ContextReuseMode = 'continue' | 'compact_handoff' | 'fresh';

export type ContextReusePolicyBasis =
  | 'explicit_reuse'
  | 'same_task_retry'
  | 'smart_rank_continue'
  | 'smart_rank_compact_handoff'
  | 'smart_rank_fresh'
  | 'stale_artifact_rotate'
  | 'missing_metrics_fallback_mru'
  | 'phase2_threshold_rotate'
  | 'legacy_mru'
  | 'no_eligible_candidate';

export interface ContextReuseCandidateInput {
  readonly workerSessionId: string;
  readonly representativeTask: SessionTask;
  readonly historyTaskKeys: readonly string[];
  readonly touchedFiles: readonly string[];
  /** Latest completed non-externalContext run's explicit `contextTokens` (undefined if missing/untrusted). */
  readonly trustedContextTokens?: number;
  /** Latest completed run's explicit `contextWindow` (undefined if unknown). */
  readonly contextWindow?: number;
  /** Dispatch batch/wave id when this worker most recently ran (for same-batch vs cross-batch boundary). */
  readonly batchId?: string;
  /** Workflow stepId of the candidate's representative task (for phase boundary detection). */
  readonly stepId?: string;
  /** Captured artifact files belonging to this worker that changed or were deleted on disk after capture. */
  readonly staleArtifactFiles?: readonly string[];
  readonly lastFinishedAtMs: number;
  readonly lastPosition: number;
}

export interface RankedContextCandidate {
  readonly workerSessionId: string;
  readonly representativeTaskKey: string;
  readonly directDepMatches: number;
  readonly fileOverlapCount: number;
  readonly overlapRatio: number;
  readonly relevanceScore: number;
  readonly sameBatch: boolean;
  readonly hasStaleArtifacts: boolean;
  readonly staleArtifactFiles?: readonly string[];
  readonly trustedContextTokens?: number;
  readonly contextWindow?: number;
  readonly remainingWindowTokens?: number;
  readonly remainingWindowRatio?: number;
  readonly windowPressure: 'low' | 'tight' | 'over_threshold' | 'unknown';
  readonly recommendedMode: ContextReuseMode;
  readonly estimatedColdStartTokens: number;
  readonly estimatedCacheReadTokens: number;
}

export interface ContextReuseDecision {
  readonly mode: ContextReuseMode;
  readonly basis: ContextReusePolicyBasis;
  readonly selectedWorkerSessionId?: string;
  readonly selectedFromTaskKey?: string;
  readonly reusedFromKeys: readonly string[];
  readonly useCompactHandoff: boolean;
  readonly rankedCandidates: readonly RankedContextCandidate[];
  readonly metricsMissing: boolean;
  readonly reorderedOverMru: boolean;
  readonly staleArtifactAvoided?: boolean;
  readonly crossBatchThresholdTriggered?: boolean;
  readonly estimatedColdStartCostTokens: number;
  readonly estimatedWarmCacheReadTokens: number;
  readonly reason: string;
}

export interface SelectContextReuseOptions {
  readonly task: Pick<
    SessionTask,
    'id' | 'key' | 'title' | 'objective' | 'acceptance' | 'note' | 'dependsOn' | 'artifacts'
  > & {
    readonly stepId?: string;
    readonly parentId?: string;
  };
  readonly candidates: readonly ContextReuseCandidateInput[];
  readonly phase2ThresholdEnabled: boolean;
  readonly phase2ThresholdTokens: number;
  readonly hasStructuredUpstreamHandoff?: boolean;
  readonly currentBatchId?: string;
  readonly currentStepId?: string;
  readonly minRemainingWindowTokens?: number;
  readonly minRemainingWindowRatio?: number;
  readonly unrelatedWarmAvoidTokens?: number;
}

export interface ContextReuseStrategyComparison {
  readonly mru: {
    readonly mode: ContextReuseMode;
    readonly selectedWorkerSessionId?: string;
    readonly estimatedColdStartCostTokens: number;
    readonly estimatedWarmCacheReadTokens: number;
  };
  readonly phase2Threshold: {
    readonly mode: ContextReuseMode;
    readonly selectedWorkerSessionId?: string;
    readonly estimatedColdStartCostTokens: number;
    readonly estimatedWarmCacheReadTokens: number;
  };
  readonly smartC1: ContextReuseDecision;
}

export const DEFAULT_MIN_REMAINING_WINDOW_TOKENS = 32_000;
export const DEFAULT_MIN_REMAINING_WINDOW_RATIO = 0.2;
export const DEFAULT_UNRELATED_WARM_AVOID_TOKENS = 80_000;
const BASE_COLD_START_TOKENS = 4_000;
const COMPACT_HANDOFF_COLD_START_TOKENS = 2_200;

const CONTEXT_FILE_PATH_RE =
  /(?:^|[\s"'`(\[,;:])(\.?\/?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._*-]*|[A-Za-z0-9._-]+\.(?:[cm]?[jt]sx?|json|ya?ml|md|go|py|rs|css|scss|html|sql|sh|toml))(?=$|[\s"'`)\],;:])/gu;

export function extractContextFilePathsFromTask(
  task: Pick<SessionTask, 'title' | 'objective' | 'acceptance' | 'note' | 'artifacts'>,
): string[] {
  const found = new Set<string>();
  const addPath = (raw: string): void => {
    const cleaned = raw
      .trim()
      .replace(/^file:\/\//u, '')
      .replace(/(?:(?:#|:)L?\d+(?:-L?\d+)?)$/u, '')
      .replace(/\\/gu, '/')
      .replace(/^\.\//u, '')
      .replace(/\/+$/u, '');
    if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.startsWith('../')) return;
    if (/^v?\d+(?:\.\d+)+$/iu.test(cleaned)) return;
    found.add(cleaned);
  };

  for (const art of task.artifacts) {
    if (art.trim()) addPath(art);
  }

  const text = [task.objective, task.acceptance, task.note ?? '', task.title]
    .filter(Boolean)
    .join('\n')
    .replace(/https?:\/\/[^\s"'`)\]]+/giu, ' ');
  CONTEXT_FILE_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CONTEXT_FILE_PATH_RE.exec(text)) !== null) {
    if (match[1]) addPath(match[1]);
  }
  return Array.from(found).sort();
}

function filesOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function estimateColdStart(mode: ContextReuseMode, targetFileCount: number): number {
  if (mode === 'continue') return 0;
  const base = mode === 'compact_handoff' ? COMPACT_HANDOFF_COLD_START_TOKENS : BASE_COLD_START_TOKENS;
  return base + Math.min(targetFileCount, 8) * 1_200;
}

/**
 * Pure C1 smart context reuse selector:
 * - Ranks eligible (already filtered by role/binding/worktree/active) worker candidates by:
 *   1. Direct dependency (`dependsOn`) match
 *   2. Workspace file overlap
 *   3. MRU (`lastFinishedAtMs`, then `lastPosition`)
 * - Combines ranking with trusted `contextTokens` and remaining `contextWindow` to pick
 *   `continue` (warm reuse), `compact_handoff` (fresh worker + B2 structured handoff), or `fresh`.
 * - Falls back cleanly to existing MRU / Phase 2 threshold rules when metrics are missing/untrusted.
 */
export function selectWorkerContextStrategy(
  options: SelectContextReuseOptions,
): ContextReuseDecision {
  if (options.candidates.length === 0) {
    const hasDeps = options.task.dependsOn.length > 0 || Boolean(options.hasStructuredUpstreamHandoff);
    const mode: ContextReuseMode = hasDeps ? 'compact_handoff' : 'fresh';
    const targetFiles = extractContextFilePathsFromTask(options.task);
    return {
      mode,
      basis: 'no_eligible_candidate',
      reusedFromKeys: [],
      useCompactHandoff: mode === 'compact_handoff',
      rankedCandidates: [],
      metricsMissing: false,
      reorderedOverMru: false,
      estimatedColdStartCostTokens: estimateColdStart(mode, targetFiles.length),
      estimatedWarmCacheReadTokens: 0,
      reason: 'No eligible completed worker sessions match role/binding/worktree/active filters.',
    };
  }

  const minRemainingTokens =
    options.minRemainingWindowTokens ?? DEFAULT_MIN_REMAINING_WINDOW_TOKENS;
  const minRemainingRatio = options.minRemainingWindowRatio ?? DEFAULT_MIN_REMAINING_WINDOW_RATIO;
  const unrelatedWarmAvoidTokens =
    options.unrelatedWarmAvoidTokens ?? DEFAULT_UNRELATED_WARM_AVOID_TOKENS;

  const directDepsLower = new Set(
    options.task.dependsOn.map((k) => k.trim().toLowerCase()).filter(Boolean),
  );
  const targetFiles = extractContextFilePathsFromTask(options.task);
  const taskStepLower = (options.currentStepId ?? options.task.stepId)?.trim().toLowerCase();

  const mruSorted = [...options.candidates].sort((a, b) =>
    b.lastFinishedAtMs !== a.lastFinishedAtMs
      ? b.lastFinishedAtMs - a.lastFinishedAtMs
      : b.lastPosition - a.lastPosition,
  );
  const mruTopSid = mruSorted[0]?.workerSessionId;

  const rankedEntries: Array<{
    readonly raw: ContextReuseCandidateInput;
    readonly ranked: RankedContextCandidate;
  }> = options.candidates.map((cand) => {
    const historyLower = new Set(
      cand.historyTaskKeys.map((k) => k.trim().toLowerCase()).filter(Boolean),
    );
    const repKey = cand.representativeTask.key ?? cand.representativeTask.id;
    historyLower.add(repKey.trim().toLowerCase());

    let directDepMatches = 0;
    for (const dep of directDepsLower) {
      if (historyLower.has(dep)) directDepMatches += 1;
    }

    let fileOverlapCount = 0;
    for (const tf of targetFiles) {
      if (cand.touchedFiles.some((cf) => filesOverlap(tf, cf))) {
        fileOverlapCount += 1;
      }
    }
    const overlapRatio = targetFiles.length > 0 ? fileOverlapCount / targetFiles.length : 0;
    const relevanceScore =
      directDepMatches * 100 + fileOverlapCount * 25 + Math.round(overlapRatio * 20);

    const candStepLower = (cand.stepId ?? cand.representativeTask.stepId)?.trim().toLowerCase();
    const differentStep = Boolean(taskStepLower && candStepLower && taskStepLower !== candStepLower);
    const sameBatch =
      !differentStep &&
      Boolean(options.currentBatchId && cand.batchId && options.currentBatchId === cand.batchId);

    const staleArtifactFiles = cand.staleArtifactFiles ?? [];
    const hasStaleArtifacts = staleArtifactFiles.length > 0;

    const trusted = cand.trustedContextTokens;
    const win = cand.contextWindow;
    const hasTrustedTokens = typeof trusted === 'number' && Number.isFinite(trusted) && trusted > 0;
    const hasWindow = typeof win === 'number' && Number.isFinite(win) && win > 0;

    let remainingWindowTokens: number | undefined;
    let remainingWindowRatio: number | undefined;
    let windowTight = false;
    if (hasTrustedTokens && hasWindow) {
      remainingWindowTokens = Math.max(0, win! - trusted!);
      remainingWindowRatio = remainingWindowTokens / win!;
      windowTight =
        remainingWindowTokens < minRemainingTokens || remainingWindowRatio < minRemainingRatio;
    }

    let windowPressure: RankedContextCandidate['windowPressure'] = 'unknown';
    const isAtOrOverThreshold =
      options.phase2ThresholdEnabled &&
      hasTrustedTokens &&
      trusted! >= options.phase2ThresholdTokens;

    // Phase 5 C1: Same-batch direct-dependency / file-overlap tasks with genuinely ample remaining
    // context window continue warmly to avoid mid-batch cold starts; cross-batch (or unrelated /
    // tight-window) tasks at or above threshold rotate cleanly.
    const sameBatchAmpleKeepWarm =
      sameBatch && (directDepMatches > 0 || fileOverlapCount > 0) && hasWindow && !windowTight;

    if (isAtOrOverThreshold && !sameBatchAmpleKeepWarm) {
      windowPressure = 'over_threshold';
    } else if (hasTrustedTokens && hasWindow) {
      windowPressure = windowTight ? 'tight' : 'low';
    } else if (hasTrustedTokens) {
      windowPressure = 'low';
    } else {
      windowPressure = 'unknown';
    }

    const isDisjointHeavyUnrelated =
      directDepMatches === 0 &&
      fileOverlapCount === 0 &&
      targetFiles.length > 0 &&
      cand.touchedFiles.length > 0 &&
      hasTrustedTokens &&
      trusted! >= unrelatedWarmAvoidTokens;

    const prefersCompactHandoff =
      directDepMatches > 0 ||
      fileOverlapCount > 0 ||
      options.task.dependsOn.length > 0 ||
      Boolean(options.hasStructuredUpstreamHandoff);

    let recommendedMode: ContextReuseMode;
    if (hasStaleArtifacts) {
      recommendedMode = prefersCompactHandoff ? 'compact_handoff' : 'fresh';
    } else if (windowPressure === 'over_threshold' || windowPressure === 'tight') {
      recommendedMode = prefersCompactHandoff ? 'compact_handoff' : 'fresh';
    } else if (isDisjointHeavyUnrelated) {
      recommendedMode = prefersCompactHandoff ? 'compact_handoff' : 'fresh';
    } else {
      recommendedMode = 'continue';
    }

    const estimatedCacheReadTokens =
      recommendedMode === 'continue' && hasTrustedTokens ? trusted! : 0;
    const estimatedColdStartTokens = estimateColdStart(recommendedMode, targetFiles.length);

    return {
      raw: cand,
      ranked: {
        workerSessionId: cand.workerSessionId,
        representativeTaskKey: repKey,
        directDepMatches,
        fileOverlapCount,
        overlapRatio,
        relevanceScore,
        sameBatch,
        hasStaleArtifacts,
        ...(staleArtifactFiles.length > 0 ? { staleArtifactFiles } : {}),
        ...(hasTrustedTokens ? { trustedContextTokens: trusted } : {}),
        ...(hasWindow ? { contextWindow: win } : {}),
        ...(remainingWindowTokens !== undefined ? { remainingWindowTokens } : {}),
        ...(remainingWindowRatio !== undefined ? { remainingWindowRatio } : {}),
        windowPressure,
        recommendedMode,
        estimatedColdStartTokens,
        estimatedCacheReadTokens,
      },
    };
  });

  rankedEntries.sort((a, b) => {
    if (b.ranked.relevanceScore !== a.ranked.relevanceScore) {
      return b.ranked.relevanceScore - a.ranked.relevanceScore;
    }
    if (b.raw.lastFinishedAtMs !== a.raw.lastFinishedAtMs) {
      return b.raw.lastFinishedAtMs - a.raw.lastFinishedAtMs;
    }
    return b.raw.lastPosition - a.raw.lastPosition;
  });

  const rankedCandidates = rankedEntries.map((e) => e.ranked);
  const topEntry = rankedEntries[0]!;
  let highestSkippedRelevantScore = 0;
  let skippedRelevantBecauseStale = false;
  let skippedRelevantCrossBatchThreshold = false;

  for (const entry of rankedEntries) {
    if (entry.ranked.recommendedMode === 'continue') {
      // Do not fall back from a stale/tight/over-threshold relevant candidate to a completely unrelated worker;
      // prefer compact_handoff so the fresh worker starts clean with structured B2 handoff instead of unrelated context.
      if (highestSkippedRelevantScore > 0 && entry.ranked.relevanceScore === 0) {
        const coldCost = estimateColdStart('compact_handoff', targetFiles.length);
        return {
          mode: 'compact_handoff',
          basis: skippedRelevantBecauseStale
            ? 'stale_artifact_rotate'
            : skippedRelevantCrossBatchThreshold
              ? 'phase2_threshold_rotate'
              : 'smart_rank_compact_handoff',
          reusedFromKeys: [],
          useCompactHandoff: true,
          rankedCandidates,
          metricsMissing: false,
          reorderedOverMru: true,
          ...(skippedRelevantBecauseStale ? { staleArtifactAvoided: true } : {}),
          ...(skippedRelevantCrossBatchThreshold ? { crossBatchThresholdTriggered: true } : {}),
          estimatedColdStartCostTokens: coldCost,
          estimatedWarmCacheReadTokens: 0,
          reason: skippedRelevantBecauseStale
            ? `Top relevant worker (${topEntry.ranked.representativeTaskKey}) has stale captured artifacts (${topEntry.ranked.staleArtifactFiles?.join(', ') ?? 'modified'}); allocating fresh worker with compact handoff rather than reusing stale context.`
            : `Top relevant worker (${topEntry.ranked.representativeTaskKey}) has ${topEntry.ranked.windowPressure} context window; allocating fresh worker with compact B2 handoff rather than unrelated worker.`,
        };
      }

      const metricsMissing = entry.ranked.trustedContextTokens === undefined;
      const reorderedOverMru = Boolean(mruTopSid && entry.raw.workerSessionId !== mruTopSid);
      const history =
        entry.raw.historyTaskKeys.length > 0
          ? [...entry.raw.historyTaskKeys]
          : [entry.ranked.representativeTaskKey];

      return {
        mode: 'continue',
        basis:
          metricsMissing && entry.ranked.relevanceScore === 0
            ? 'missing_metrics_fallback_mru'
            : 'smart_rank_continue',
        selectedWorkerSessionId: entry.raw.workerSessionId,
        selectedFromTaskKey: entry.ranked.representativeTaskKey,
        reusedFromKeys: history,
        useCompactHandoff: false,
        rankedCandidates,
        metricsMissing,
        reorderedOverMru,
        estimatedColdStartCostTokens: 0,
        estimatedWarmCacheReadTokens: entry.ranked.estimatedCacheReadTokens,
        reason: metricsMissing
          ? `Selected worker ${entry.ranked.representativeTaskKey} (relevance=${entry.ranked.relevanceScore}; trusted context metrics missing, falling back to continue).`
          : `Selected warm worker ${entry.ranked.representativeTaskKey} (sameBatch=${String(entry.ranked.sameBatch)}, deps=${entry.ranked.directDepMatches}, fileOverlap=${entry.ranked.fileOverlapCount}, remaining=${entry.ranked.remainingWindowTokens ?? 'n/a'}).`,
      };
    }

    if (entry.ranked.relevanceScore > highestSkippedRelevantScore) {
      highestSkippedRelevantScore = entry.ranked.relevanceScore;
      skippedRelevantBecauseStale = entry.ranked.hasStaleArtifacts;
      skippedRelevantCrossBatchThreshold =
        entry.ranked.windowPressure === 'over_threshold' && !entry.ranked.sameBatch;
    }
  }

  // No candidate is suitable for warm `continue` -> decide between `compact_handoff` and `fresh`
  const wantsCompactHandoff =
    topEntry.ranked.recommendedMode === 'compact_handoff' ||
    options.task.dependsOn.length > 0 ||
    Boolean(options.hasStructuredUpstreamHandoff);
  const finalMode: ContextReuseMode = wantsCompactHandoff ? 'compact_handoff' : 'fresh';
  const staleAvoided = topEntry.ranked.hasStaleArtifacts;
  const crossBatchThreshold =
    topEntry.ranked.windowPressure === 'over_threshold' && !topEntry.ranked.sameBatch;
  const finalBasis: ContextReusePolicyBasis = staleAvoided
    ? 'stale_artifact_rotate'
    : topEntry.ranked.windowPressure === 'over_threshold'
      ? 'phase2_threshold_rotate'
      : finalMode === 'compact_handoff'
        ? 'smart_rank_compact_handoff'
        : 'smart_rank_fresh';

  return {
    mode: finalMode,
    basis: finalBasis,
    reusedFromKeys: [],
    useCompactHandoff: finalMode === 'compact_handoff',
    rankedCandidates,
    metricsMissing: false,
    reorderedOverMru: true,
    ...(staleAvoided ? { staleArtifactAvoided: true } : {}),
    ...(crossBatchThreshold ? { crossBatchThresholdTriggered: true } : {}),
    estimatedColdStartCostTokens: estimateColdStart(finalMode, targetFiles.length),
    estimatedWarmCacheReadTokens: 0,
    reason: staleAvoided
      ? `Allocated fresh worker (${finalMode}) because candidate ${topEntry.ranked.representativeTaskKey} has stale captured artifacts (${topEntry.ranked.staleArtifactFiles?.join(', ') ?? 'modified'}).`
      : `Allocated fresh worker (${finalMode}) because top candidate ${topEntry.ranked.representativeTaskKey} is ${topEntry.ranked.windowPressure === 'low' ? 'disjoint heavy context' : topEntry.ranked.windowPressure}.`,
  };
}

/**
 * Compares legacy MRU, Phase 2 threshold rotation, and Phase 3 C1 smart selection on the same
 * candidate pool, reporting estimated cold-start vs warm cache-read token costs.
 */
export function compareContextReuseStrategies(
  options: SelectContextReuseOptions,
): ContextReuseStrategyComparison {
  const targetFiles = extractContextFilePathsFromTask(options.task);
  const mruSorted = [...options.candidates].sort((a, b) =>
    b.lastFinishedAtMs !== a.lastFinishedAtMs
      ? b.lastFinishedAtMs - a.lastFinishedAtMs
      : b.lastPosition - a.lastPosition,
  );
  const mruTop = mruSorted[0];
  const mru = mruTop
    ? {
        mode: 'continue' as const,
        selectedWorkerSessionId: mruTop.workerSessionId,
        estimatedColdStartCostTokens: 0,
        estimatedWarmCacheReadTokens: mruTop.trustedContextTokens ?? 0,
      }
    : {
        mode: 'fresh' as const,
        estimatedColdStartCostTokens: estimateColdStart('fresh', targetFiles.length),
        estimatedWarmCacheReadTokens: 0,
      };

  let p2Selected: ContextReuseCandidateInput | undefined;
  for (const cand of mruSorted) {
    if (
      options.phase2ThresholdEnabled &&
      cand.trustedContextTokens !== undefined &&
      cand.trustedContextTokens >= options.phase2ThresholdTokens
    ) {
      continue;
    }
    p2Selected = cand;
    break;
  }
  const phase2Threshold = p2Selected
    ? {
        mode: 'continue' as const,
        selectedWorkerSessionId: p2Selected.workerSessionId,
        estimatedColdStartCostTokens: 0,
        estimatedWarmCacheReadTokens: p2Selected.trustedContextTokens ?? 0,
      }
    : {
        mode: 'fresh' as const,
        estimatedColdStartCostTokens: estimateColdStart('fresh', targetFiles.length),
        estimatedWarmCacheReadTokens: 0,
      };

  const smartC1 = selectWorkerContextStrategy(options);
  return { mru, phase2Threshold, smartC1 };
}

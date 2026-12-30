export interface DurationInterval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface WorkSessionDurationSummary {
  readonly finishedIntervals: readonly DurationInterval[];
  readonly fallbackCompletedDurationMs: number;
}

export const EMPTY_WORK_SESSION_DURATION_SUMMARY: WorkSessionDurationSummary = {
  finishedIntervals: [],
  fallbackCompletedDurationMs: 0,
};

export function mergeDurationIntervals(
  intervals: readonly DurationInterval[],
): DurationInterval[] {
  const valid: DurationInterval[] = [];
  for (const interval of intervals) {
    if (
      Number.isFinite(interval.startMs) &&
      Number.isFinite(interval.endMs) &&
      interval.endMs > interval.startMs
    ) {
      valid.push({ startMs: interval.startMs, endMs: interval.endMs });
    }
  }
  if (valid.length <= 1) return valid;

  valid.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : a.endMs - b.endMs));

  const merged: DurationInterval[] = [];
  for (const cur of valid) {
    const prev = merged[merged.length - 1];
    if (!prev || cur.startMs > prev.endMs) {
      merged.push(cur);
    } else if (cur.endMs > prev.endMs) {
      merged[merged.length - 1] = { startMs: prev.startMs, endMs: cur.endMs };
    }
  }
  return merged;
}

export function sumDurationIntervalsMs(intervals: readonly DurationInterval[]): number {
  const merged = mergeDurationIntervals(intervals);
  let total = 0;
  for (const interval of merged) {
    total += interval.endMs - interval.startMs;
  }
  return total;
}

export function extractFinishedRunIntervals(
  records: readonly { readonly startedAt?: string | undefined; readonly finishedAt?: string | undefined }[],
): DurationInterval[] {
  const intervals: DurationInterval[] = [];
  for (const record of records) {
    if (!record.startedAt || !record.finishedAt) continue;
    const startMs = Date.parse(record.startedAt);
    const endMs = Date.parse(record.finishedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      intervals.push({ startMs, endMs });
    }
  }
  return mergeDurationIntervals(intervals);
}

export function computeWorkSessionTotalDurationMs(input: {
  readonly finishedIntervals: readonly DurationInterval[];
  readonly activeStartedAtMs?: readonly number[] | undefined;
  readonly fallbackCompletedDurationMs?: number | undefined;
  readonly nowMs?: number | undefined;
}): number {
  const nowMs = input.nowMs ?? Date.now();
  const liveIntervals: DurationInterval[] = [];
  if (input.activeStartedAtMs && Number.isFinite(nowMs)) {
    for (const startedAt of input.activeStartedAtMs) {
      if (Number.isFinite(startedAt) && startedAt < nowMs) {
        liveIntervals.push({ startMs: startedAt, endMs: nowMs });
      }
    }
  }

  if (
    input.finishedIntervals.length === 0 &&
    input.fallbackCompletedDurationMs !== undefined &&
    Number.isFinite(input.fallbackCompletedDurationMs) &&
    input.fallbackCompletedDurationMs > 0
  ) {
    return Math.round(input.fallbackCompletedDurationMs + sumDurationIntervalsMs(liveIntervals));
  }

  return Math.round(sumDurationIntervalsMs([...input.finishedIntervals, ...liveIntervals]));
}

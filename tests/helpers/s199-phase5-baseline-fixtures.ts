/**
 * S-199 Phase 5 (B0 / G0) offline sanitized baseline fixtures & pure verification helpers.
 *
 * Strictly offline and desensitized:
 * - Contains NO private session transcripts, real hostnames, tokens, or real repository paths.
 * - Reusable across B0 (G0), Q1-Q3 (G1-G3), W1-W2 (G4-G5), C1-C2 (G6-G7), and V1 (G8).
 */

export type HistoricalSampleOutcome = 'completed' | 'failed' | 'unknown';
export type BenchmarkArm = 'control' | 'candidate';
export type SanitizedRoleId = 'helper' | 'fixer' | 'reviewer' | 'explorer';

export interface HistoricalRunSqliteMetrics {
  readonly frozenCostUsd?: number;
  readonly uncachedInputTokens?: number;
}

export interface HistoricalRunRecord {
  readonly categoryId: string;
  readonly arm: BenchmarkArm;
  readonly pairIndex: number;
  readonly wallClockMs: number;
  readonly assertionPassed: boolean;
  readonly assertionDetails?: readonly string[];
  readonly sqlite?: HistoricalRunSqliteMetrics;
}

export interface HistoricalArmSummary {
  readonly total: number;
  readonly assertionPassed: number;
  readonly completed: number;
  readonly failed: number;
  readonly unknown: number;
  readonly verifiedSuccess: number;
  readonly frozenCostUsd: number;
  readonly uncachedInputTokens: number;
  readonly medianWallClockMs: number | null;
  readonly p95WallClockMs: number | null;
}

export interface HistoricalCategoryBreakdown {
  readonly total: number;
  readonly assertionPassed: number;
  readonly completed: number;
  readonly failed: number;
  readonly unknown: number;
}

export interface HistoricalDatasetSummary {
  readonly total: number;
  readonly assertionPassed: number;
  readonly completed: number;
  readonly failed: number;
  readonly unknown: number;
  readonly verifiedSuccess: number;
  readonly byArm: Readonly<Record<BenchmarkArm, HistoricalArmSummary>>;
  readonly byCategory: Readonly<Record<string, HistoricalCategoryBreakdown>>;
}

/**
 * Classifies a historical benchmark run strictly by its recorded session outcome in
 * `assertionDetails` (`outcome=completed` / `outcome=failed` / missing -> `unknown`).
 *
 * Crucially, `assertionPassed === true` alone MUST NOT upgrade `failed` or missing
 * `outcome` to `completed` (G0 correction for historical cat3 / cat5 / cat6 distortion).
 */
export function classifyHistoricalSampleOutcome(
  run: Pick<HistoricalRunRecord, 'assertionDetails'>,
): HistoricalSampleOutcome {
  const details = Array.isArray(run.assertionDetails) ? run.assertionDetails : [];
  for (const entry of details) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed.startsWith('outcome=')) continue;
    const raw = trimmed.slice('outcome='.length).trim().toLowerCase();
    if (raw === 'completed') return 'completed';
    if (raw === 'failed') return 'failed';
    return 'unknown';
  }
  return 'unknown';
}

/**
 * Under the G8 unified algorithm, a delivery counts as verified success only when BOTH
 * the artifact/target assertions passed AND the recorded terminal outcome is `completed`.
 */
export function isVerifiedSuccessfulDelivery(
  run: Pick<HistoricalRunRecord, 'assertionPassed' | 'assertionDetails'>,
): boolean {
  return run.assertionPassed === true && classifyHistoricalSampleOutcome(run) === 'completed';
}

export function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * G8 unified P95 definition: 1-indexed element at `ceil(0.95 * N)` after ascending sort.
 */
export function computeP95(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[idx]!;
}

/**
 * G8 unified cost-per-successful-delivery formula:
 * - Divides verifiable group cost by verified successful deliveries (`completed` + assertions passed).
 * - Never substitutes `0` when cost is unknown/missing or when successful deliveries === 0.
 */
export function computeCostPerSuccessfulDelivery(
  totalVerifiableCostUsd: number | null | undefined,
  verifiedSuccessCount: number,
): number | null {
  if (
    totalVerifiableCostUsd === null ||
    totalVerifiableCostUsd === undefined ||
    !Number.isFinite(totalVerifiableCostUsd) ||
    totalVerifiableCostUsd < 0
  ) {
    return null;
  }
  if (!Number.isFinite(verifiedSuccessCount) || verifiedSuccessCount <= 0) {
    return null;
  }
  return totalVerifiableCostUsd / verifiedSuccessCount;
}

function summarizeArmRuns(runs: readonly HistoricalRunRecord[]): HistoricalArmSummary {
  let assertionPassed = 0;
  let completed = 0;
  let failed = 0;
  let unknown = 0;
  let verifiedSuccess = 0;
  let frozenCostUsd = 0;
  let uncachedInputTokens = 0;
  const wallClockMs: number[] = [];

  for (const run of runs) {
    if (run.assertionPassed) assertionPassed += 1;
    const outcome = classifyHistoricalSampleOutcome(run);
    if (outcome === 'completed') completed += 1;
    else if (outcome === 'failed') failed += 1;
    else unknown += 1;
    if (isVerifiedSuccessfulDelivery(run)) verifiedSuccess += 1;
    frozenCostUsd += Number(run.sqlite?.frozenCostUsd ?? 0);
    uncachedInputTokens += Number(run.sqlite?.uncachedInputTokens ?? 0);
    if (Number.isFinite(run.wallClockMs)) wallClockMs.push(run.wallClockMs);
  }

  return {
    total: runs.length,
    assertionPassed,
    completed,
    failed,
    unknown,
    verifiedSuccess,
    frozenCostUsd: Number(frozenCostUsd.toFixed(6)),
    uncachedInputTokens,
    medianWallClockMs: computeMedian(wallClockMs),
    p95WallClockMs: computeP95(wallClockMs),
  };
}

export function summarizeHistoricalSampleDataset(
  runs: readonly HistoricalRunRecord[],
): HistoricalDatasetSummary {
  const controlRuns = runs.filter((r) => r.arm === 'control');
  const candidateRuns = runs.filter((r) => r.arm === 'candidate');
  const control = summarizeArmRuns(controlRuns);
  const candidate = summarizeArmRuns(candidateRuns);

  const byCategoryMutable: Record<
    string,
    { total: number; assertionPassed: number; completed: number; failed: number; unknown: number }
  > = {};

  for (const run of runs) {
    const bucket =
      byCategoryMutable[run.categoryId] ??
      (byCategoryMutable[run.categoryId] = {
        total: 0,
        assertionPassed: 0,
        completed: 0,
        failed: 0,
        unknown: 0,
      });
    bucket.total += 1;
    if (run.assertionPassed) bucket.assertionPassed += 1;
    const outcome = classifyHistoricalSampleOutcome(run);
    bucket[outcome] += 1;
  }

  return {
    total: runs.length,
    assertionPassed: control.assertionPassed + candidate.assertionPassed,
    completed: control.completed + candidate.completed,
    failed: control.failed + candidate.failed,
    unknown: control.unknown + candidate.unknown,
    verifiedSuccess: control.verifiedSuccess + candidate.verifiedSuccess,
    byArm: { control, candidate },
    byCategory: byCategoryMutable,
  };
}

export const HISTORICAL_BASELINE_EXPECTATIONS = Object.freeze({
  phase3: {
    fileName: 'phase3-paired-24.json',
    sha256Prefix12: 'b98ebb96aa5e',
    orcCommit: 'bcfa188',
    total: 48,
    assertionPassed: 48,
    completed: 25,
    failed: 7,
    unknown: 16,
    control: {
      total: 24,
      assertionPassed: 24,
      completed: 12,
      failed: 4,
      unknown: 8,
      frozenCostUsd: 0.130964,
      uncachedInputTokens: 100567,
      medianWallClockMs: 13137,
    },
    candidate: {
      total: 24,
      assertionPassed: 24,
      completed: 13,
      failed: 3,
      unknown: 8,
      frozenCostUsd: 0.121602,
      uncachedInputTokens: 68656,
      medianWallClockMs: 13013.5,
    },
  },
  phase4: {
    fileName: 'phase4-full-24.json',
    sha256Prefix12: '931fa4c0229c',
    orcCommit: '9d9ea44',
    total: 48,
    assertionPassed: 48,
    completed: 25,
    failed: 7,
    unknown: 16,
    control: {
      total: 24,
      assertionPassed: 24,
      completed: 12,
      failed: 4,
      unknown: 8,
      frozenCostUsd: 0.12417,
      uncachedInputTokens: 74963,
      medianWallClockMs: 11871.5,
    },
    candidate: {
      total: 24,
      assertionPassed: 24,
      completed: 13,
      failed: 3,
      unknown: 8,
      frozenCostUsd: 0.091717,
      uncachedInputTokens: 90173,
      medianWallClockMs: 13518.5,
    },
  },
});

/**
 * Builds a sanitized, purely synthetic 48-run (6 categories x 4 pairs x 2 arms) dataset
 * mirroring the exact G0 outcome matrix of historical Phase 3 / Phase 4 runs:
 * - cat1, cat2, cat4: 8 completed each (4 control + 4 candidate)
 * - cat3: 1 completed (candidate pair 1) + 7 failed (4 control + 3 candidate), all with assertionPassed=true
 * - cat5, cat6: 8 unknown each (no `outcome=` field recorded), all with assertionPassed=true
 */
export function buildSanitizedHistoricalPhaseDataset(
  phase: 'phase3' | 'phase4',
): readonly HistoricalRunRecord[] {
  const runs: HistoricalRunRecord[] = [];
  const baseMs = phase === 'phase3' ? 13_000 : 12_000;
  const categories = ['cat1', 'cat2', 'cat3', 'cat4', 'cat5', 'cat6'] as const;

  for (const categoryId of categories) {
    for (let pairIndex = 1; pairIndex <= 4; pairIndex += 1) {
      for (const arm of ['control', 'candidate'] as const) {
        let assertionDetails: string[];
        if (categoryId === 'cat1') {
          assertionDetails = ['taskDone=true', 'outcome=completed'];
        } else if (categoryId === 'cat2') {
          assertionDetails = ['verifiedTarget=true', 'outcome=completed'];
        } else if (categoryId === 'cat3') {
          const isCompleted = arm === 'candidate' && pairIndex === 1;
          assertionDetails = [
            'nodeTestPass=true',
            'editedSrc=true',
            'untouchedTest=true',
            `outcome=${isCompleted ? 'completed' : 'failed'}`,
          ];
        } else if (categoryId === 'cat4') {
          assertionDetails = ['allDone=true', 'outcome=completed'];
        } else if (categoryId === 'cat5') {
          assertionDetails = ['hasHandoff=true', 'finalSource=heuristic'];
        } else {
          assertionDetails = ['cliExitZero=true'];
        }

        runs.push({
          categoryId,
          arm,
          pairIndex,
          wallClockMs: baseMs + pairIndex * 100 + (arm === 'candidate' ? 50 : 0),
          assertionPassed: true,
          assertionDetails,
          sqlite: {
            frozenCostUsd: 0.005,
            uncachedInputTokens: 3000,
          },
        });
      }
    }
  }
  return runs;
}

/**
 * Desensitized S-188 62-batch timeline (relative ms from first `task_dispatch`, zero private text).
 *
 * Tuple format:
 * - Batch: `[batchIndex, dispatchedAtMs, tasks, waits]`
 * - Task: `[taskIndex, roleId, depTaskIndices, startedAtMs, finishedAtMs]`
 * - Wait: `[startedAtMs, durationMs, timedOut(0|1), consecutiveRewait(0|1), hasPendingApproval(0|1), timeoutPayloadUtf8Bytes]`
 */
export type SanitizedTaskEntry = readonly [
  taskIndex: number,
  roleId: SanitizedRoleId,
  dependsOn: readonly number[],
  startedAtMs: number,
  finishedAtMs: number,
];

export type SanitizedWaitEntry = readonly [
  startedAtMs: number,
  durationMs: number,
  timedOut: 0 | 1,
  consecutiveRewait: 0 | 1,
  hasPendingApproval: 0 | 1,
  timeoutPayloadUtf8Bytes: number,
];

export type SanitizedBatchEntry = readonly [
  batchIndex: number,
  dispatchedAtMs: number,
  tasks: readonly SanitizedTaskEntry[],
  waits: readonly SanitizedWaitEntry[],
];

export const S188_SANITIZED_BATCHES: readonly SanitizedBatchEntry[] = [
  [1, 0, [[1, 'helper', [], 76, 44683], [2, 'helper', [], 216, 21965]], [[3938, 41183, 0, 0, 0, 0]]],
  [2, 113133, [[3, 'helper', [], 113150, 159040], [4, 'fixer', [], 113310, 693805]], [[119883, 120118, 1, 1, 0, 2647], [244002, 120139, 1, 1, 0, 2647], [368871, 120352, 1, 1, 0, 2647], [492660, 120095, 1, 0, 0, 2647], [618071, 75965, 0, 0, 0, 0]]],
  [3, 704792, [[5, 'fixer', [4], 704820, 1045269]], [[710078, 120120, 1, 1, 0, 2363], [835468, 120146, 1, 1, 0, 2363], [959526, 86148, 0, 0, 0, 0]]],
  [4, 1050488, [[6, 'fixer', [5], 1050511, 1266586]], [[1055588, 120127, 1, 1, 0, 2075], [1179849, 86965, 0, 0, 0, 0]]],
  [5, 1273077, [[7, 'fixer', [6], 1273096, 1580194]], [[1277823, 120109, 1, 1, 0, 1792], [1402408, 120132, 1, 1, 0, 1792], [1528864, 51562, 0, 0, 0, 0]]],
  [6, 1597260, [[8, 'helper', [7], 1597268, 1624726]], [[1600695, 24264, 0, 0, 0, 0]]],
  [7, 1628564, [[9, 'reviewer', [8], 1628605, 2403403]], [[1632051, 120089, 1, 1, 0, 1198], [1756706, 120149, 1, 1, 0, 1198], [1882715, 120102, 1, 1, 0, 1198], [2007038, 120120, 1, 1, 0, 1198], [2134382, 120109, 1, 1, 0, 1198], [2258587, 120110, 1, 0, 0, 1198], [2389573, 14074, 0, 0, 0, 0]]],
  [8, 2432767, [[10, 'fixer', [9], 2432784, 2588499]], [[2439969, 120117, 1, 1, 0, 1228], [2565697, 23037, 0, 0, 0, 0]]],
  [9, 2627447, [[11, 'fixer', [], 2627481, 2955317]], [[2631248, 120121, 1, 1, 0, 2656], [2755818, 120097, 1, 1, 0, 2656], [2879868, 75713, 0, 0, 0, 0]]],
  [10, 2959425, [[12, 'fixer', [11], 2959445, 3205458]], [[2963424, 120116, 1, 1, 0, 2396], [3091248, 114448, 0, 0, 0, 0]]],
  [11, 3211024, [[13, 'fixer', [12], 3211052, 3551787]], [[3215275, 120131, 1, 1, 0, 2109], [3340210, 120132, 1, 1, 0, 2109], [3464618, 88936, 0, 0, 0, 0]]],
  [12, 3557792, [[14, 'fixer', [13], 3557809, 4084843]], [[3562041, 120122, 1, 1, 0, 1789], [3686328, 120116, 1, 1, 0, 1789], [3811873, 120122, 1, 1, 0, 1789], [3939418, 120128, 1, 0, 0, 1789], [4065533, 19558, 0, 0, 0, 0]]],
  [13, 4090029, [[15, 'fixer', [14], 4090048, 4552096]], [[4094338, 120111, 1, 1, 0, 1495], [4219027, 120105, 1, 1, 0, 1495], [4344246, 120143, 1, 1, 0, 1495], [4469444, 82898, 0, 0, 0, 0]]],
  [14, 4559863, [[16, 'helper', [15], 4559880, 4583442]], [[4564354, 19332, 0, 0, 0, 0]]],
  [15, 4587798, [[17, 'reviewer', [16], 4587862, 5187921]], [[4591851, 120123, 1, 1, 0, 913], [4721695, 120107, 1, 1, 0, 913], [4846407, 120100, 1, 1, 0, 913], [4970975, 120112, 1, 1, 0, 913], [5095569, 92598, 0, 0, 0, 0]]],
  [16, 5205696, [[18, 'fixer', [17], 5205735, 5397466]], [[5212280, 120151, 1, 1, 0, 962], [5340852, 56858, 0, 0, 0, 0]]],
  [17, 5428217, [[19, 'fixer', [], 5428233, 5721355]], [[5436668, 120140, 1, 1, 0, 2040], [5561415, 120095, 1, 1, 0, 2040], [5686272, 35327, 0, 0, 0, 0]]],
  [18, 5729804, [[20, 'fixer', [19], 5729809, 6019170]], [[5734340, 120120, 1, 1, 0, 1792], [5859873, 120140, 1, 1, 0, 1792], [5984823, 34605, 0, 0, 0, 0]]],
  [19, 6023385, [[21, 'fixer', [20], 6023391, 6297266]], [[6026962, 120115, 1, 1, 0, 1517], [6151074, 120119, 1, 1, 0, 1517], [6276934, 20565, 0, 0, 0, 0]]],
  [20, 6304313, [[22, 'fixer', [21], 6304343, 6792503]], [[6308252, 120187, 1, 1, 0, 1223], [6432603, 120129, 1, 1, 0, 1223], [6558810, 120135, 1, 1, 0, 1223], [6683889, 108885, 0, 0, 0, 0]]],
  [21, 6800736, [[23, 'helper', [22], 6800756, 6923449]], [[6804921, 118795, 0, 0, 0, 0]]],
  [22, 6936924, [[24, 'fixer', [23], 6936943, 7202855]], [[6941268, 120149, 1, 1, 0, 957], [7066020, 120276, 1, 1, 0, 957], [7191388, 12445, 0, 0, 0, 0]]],
  [23, 7207358, [[25, 'reviewer', [24], 7207390, 7763708]], [[7210590, 120132, 1, 1, 0, 628], [7334889, 120111, 1, 1, 0, 628], [7459644, 120129, 1, 1, 0, 628], [7584900, 120120, 1, 1, 0, 628], [7710628, 53329, 0, 0, 0, 0]]],
  [24, 7774726, [[26, 'fixer', [25], 7774758, 8113791]], [[7778349, 120143, 1, 1, 0, 663], [7914828, 120129, 1, 1, 0, 663], [8040849, 73196, 0, 0, 0, 0]]],
  [25, 8139815, [[27, 'helper', [26], 8139830, 8307044]], [[8143947, 120135, 1, 0, 1, 658]]],
  [26, 13938667, [[28, 'helper', [], 13938699, 14101780]], [[13947771, 120129, 1, 1, 0, 930], [14107854, 109, 0, 0, 0, 0]]],
  [27, 14130585, [[29, 'helper', [], 14130629, 14185229], [30, 'helper', [], 14130782, 14164928]], [[14136018, 50261, 0, 0, 0, 0]]],
  [28, 14204362, [[31, 'fixer', [29], 14204402, 14401997]], [[14209637, 120107, 1, 1, 0, 668], [14334430, 67822, 0, 0, 0, 0]]],
  [29, 14420173, [[32, 'helper', [31], 14420205, 14449820]], [[14425767, 24305, 0, 0, 0, 0]]],
  [30, 14518195, [[33, 'helper', [32], 14518262, 14530087]], [[14524569, 5786, 0, 0, 0, 0]]],
  [31, 14691656, [[34, 'helper', [], 14691686, 14720881]], [[14697026, 24121, 0, 0, 0, 0]]],
  [32, 14799234, [[35, 'helper', [], 14799273, 14846457]], [[14803802, 42915, 0, 0, 0, 0]]],
  [33, 14897404, [[36, 'helper', [], 14897425, 14906603]], [[14902343, 4518, 0, 0, 0, 0]]],
  [34, 15063744, [[37, 'fixer', [], 15063775, 15404253]], [[15070652, 120133, 1, 1, 0, 944], [15195587, 120120, 1, 1, 0, 944], [15321933, 82584, 0, 0, 0, 0]]],
  [35, 15417056, [[38, 'helper', [37], 15417078, 15641940]], [[15423136, 120145, 1, 1, 0, 660], [15548546, 94410, 0, 0, 0, 0]]],
  [36, 15712574, [[39, 'fixer', [], 15712617, 15884765]], [[15716712, 120179, 1, 1, 0, 1272], [15842081, 42946, 0, 0, 0, 0]]],
  [37, 15890436, [[40, 'helper', [39], 15890467, 16670712]], [[15896166, 120121, 1, 1, 0, 988], [16021496, 120240, 1, 1, 0, 988], [16147350, 120135, 1, 1, 0, 988], [16274221, 120150, 1, 1, 0, 988], [16399152, 120154, 1, 1, 0, 988], [16525297, 120167, 1, 1, 0, 988], [16651542, 19445, 0, 0, 0, 0]]],
  [38, 16678608, [[41, 'helper', [40], 16678672, 16717301]], [[16683793, 33782, 0, 0, 0, 0]]],
  [39, 16819201, [[42, 'helper', [], 16819246, 16965978]], [[16826086, 120124, 1, 1, 1, 645], [17012655, 109, 0, 0, 0, 0]]],
  [40, 17027096, [[43, 'helper', [], 17027159, 17046564]], [[17032664, 14187, 0, 0, 0, 0]]],
  [41, 17112740, [[44, 'explorer', [], 17112786, 17180122], [45, 'helper', [], 17112934, 17149800]], [[17117345, 63039, 0, 0, 0, 0]]],
  [42, 17218423, [[46, 'helper', [], 17218451, 17264936], [47, 'fixer', [], 17218605, 17404919]], [[17229031, 120117, 1, 1, 0, 1638], [17353899, 51287, 0, 0, 0, 0]]],
  [43, 17431704, [[48, 'fixer', [], 17431759, 17859925]], [[17441983, 120210, 1, 1, 0, 1607], [17567382, 120131, 1, 1, 0, 1607], [17692722, 120132, 1, 1, 0, 1607], [17818892, 41309, 0, 0, 0, 0]]],
  [44, 17872548, [[49, 'fixer', [47, 48], 17872590, 18716417]], [[17877517, 120170, 1, 1, 0, 1337], [18003680, 120186, 1, 1, 0, 1337], [18132498, 120165, 1, 1, 0, 1337], [18259018, 120153, 1, 1, 0, 1337], [18384010, 120216, 1, 0, 0, 1337], [18510493, 120230, 1, 1, 0, 1337], [18639164, 77720, 0, 0, 0, 0]]],
  [45, 18723168, [[50, 'reviewer', [49], 18723237, 19294334], [51, 'helper', [49], 18723542, 18954062]], [[18729208, 120208, 1, 1, 0, 1005], [18858134, 120183, 1, 0, 0, 677], [18984152, 120152, 1, 1, 0, 677], [19114067, 120158, 1, 1, 0, 677], [19241069, 53528, 0, 0, 0, 0]]],
  [46, 19315731, [[52, 'fixer', [50], 19315759, 19616695]], [[19320765, 120160, 1, 1, 0, 1005], [19447164, 120175, 1, 1, 0, 1005], [19573613, 44181, 0, 0, 0, 0]]],
  [47, 19623076, [[53, 'helper', [52], 19623131, 19798549]], [[19628695, 120178, 1, 1, 0, 652], [19764327, 35316, 0, 0, 0, 0]]],
  [48, 19880764, [[54, 'fixer', [], 19880806, 20626421]], [[19885346, 120195, 1, 1, 0, 983], [20011800, 120168, 1, 1, 0, 983], [20138029, 120192, 1, 1, 0, 983], [20265230, 120145, 1, 1, 0, 983], [20391262, 120158, 1, 1, 0, 983], [20518342, 108382, 0, 0, 0, 0]]],
  [49, 20635343, [[55, 'helper', [54], 20635374, 20848705]], [[20643131, 120129, 1, 1, 0, 673], [20770006, 78988, 0, 0, 0, 0]]],
  [50, 20873684, [[56, 'helper', [], 20873718, 20929064]], [[20880378, 48973, 0, 0, 0, 0]]],
  [51, 21072883, [[57, 'helper', [], 21072945, 21101935]], [[21096124, 6280, 0, 0, 0, 0]]],
  [52, 21110873, [[58, 'fixer', [57], 21110906, 21466655]], [[21115443, 120213, 1, 1, 0, 1639], [21245569, 120254, 1, 1, 0, 1639], [21371572, 95553, 0, 0, 0, 0]]],
  [53, 21472904, [[59, 'fixer', [58], 21472941, 21860517]], [[21479017, 120247, 1, 1, 0, 1280], [21604248, 120251, 1, 1, 0, 1280], [21730151, 120200, 1, 0, 0, 1280]]],
  [54, 23316629, [[60, 'helper', [], 23316699, 23358340]], [[23321338, 37292, 0, 0, 0, 0]]],
  [55, 23379377, [[61, 'fixer', [], 23379443, 23549894]], [[23384618, 120166, 1, 1, 0, 1274], [23515707, 34464, 0, 0, 0, 0]]],
  [56, 23556072, [[62, 'reviewer', [60, 61], 23556117, 24216148], [63, 'helper', [60, 61], 23556296, 23797443]], [[23561980, 120141, 1, 1, 0, 1014], [23689691, 120155, 1, 0, 0, 687], [23816980, 120159, 1, 1, 0, 687], [23945670, 120166, 1, 1, 0, 687], [24074065, 120174, 1, 1, 0, 687], [24201032, 15409, 0, 0, 0, 0]]],
  [57, 24242135, [[64, 'fixer', [62], 24242224, 24424587]], [[24247510, 120189, 1, 1, 0, 662], [24373933, 50940, 0, 0, 0, 0]]],
  [58, 24448151, [[65, 'helper', [], 24448244, 24479167]], [[24453329, 26127, 0, 0, 0, 0]]],
  [59, 24573073, [[66, 'helper', [], 24573105, 24611110], [67, 'helper', [], 24573272, 25328164]], [[24578713, 120162, 1, 1, 0, 1015], [24704615, 120154, 1, 1, 0, 1015], [24845136, 120153, 1, 1, 0, 1015], [24971632, 120166, 1, 1, 0, 1015], [25097553, 120164, 1, 1, 0, 1015], [25224852, 103610, 0, 0, 0, 0]]],
  [60, 25356666, [[68, 'helper', [66, 67], 25356730, 25456473]], [[25362949, 93808, 0, 0, 0, 0]]],
  [61, 25517951, [[69, 'helper', [], 25518015, 25595154]], [[25523106, 72335, 0, 0, 0, 0]]],
  [62, 25633986, [[70, 'helper', [], 25634051, 25644118]], [[25639325, 5084, 0, 0, 0, 0]]],
];

export interface SanitizedBatchTimelineSummary {
  readonly batchCount: number;
  readonly taskCount: number;
  readonly roleCounts: Readonly<Record<SanitizedRoleId, number>>;
  readonly waitCount: number;
  readonly timeoutCount: number;
  readonly consecutiveRewaitCount: number;
  readonly pendingApprovalTimeoutCount: number;
  readonly timeoutPayloadUtf8Bytes: number;
  readonly nonTimeoutBatchCount: number;
}

export function summarizeSanitizedBatches(
  batches: readonly SanitizedBatchEntry[],
): SanitizedBatchTimelineSummary {
  const roleCounts: Record<SanitizedRoleId, number> = {
    fixer: 0,
    helper: 0,
    reviewer: 0,
    explorer: 0,
  };
  let taskCount = 0;
  let waitCount = 0;
  let timeoutCount = 0;
  let consecutiveRewaitCount = 0;
  let pendingApprovalTimeoutCount = 0;
  let timeoutPayloadUtf8Bytes = 0;
  let nonTimeoutBatchCount = 0;

  for (const [, , tasks, waits] of batches) {
    taskCount += tasks.length;
    for (const [, roleId] of tasks) {
      roleCounts[roleId] += 1;
    }
    waitCount += waits.length;
    let batchHasTimeout = false;
    for (const [, , timedOut, consecutiveRewait, hasPendingApproval, payloadBytes] of waits) {
      if (timedOut === 1) batchHasTimeout = true;
      timeoutCount += timedOut;
      consecutiveRewaitCount += consecutiveRewait;
      pendingApprovalTimeoutCount += hasPendingApproval;
      timeoutPayloadUtf8Bytes += payloadBytes;
    }
    if (!batchHasTimeout) nonTimeoutBatchCount += 1;
  }

  return {
    batchCount: batches.length,
    taskCount,
    roleCounts,
    waitCount,
    timeoutCount,
    consecutiveRewaitCount,
    pendingApprovalTimeoutCount,
    timeoutPayloadUtf8Bytes,
    nonTimeoutBatchCount,
  };
}

export const G0_S188_BASELINE_METRICS = Object.freeze({
  batchCount: 62,
  taskCount: 70,
  roleCounts: Object.freeze({
    fixer: 29,
    helper: 35,
    reviewer: 5,
    explorer: 1,
  }),
  waitCount: 164,
  timeoutCount: 104,
  consecutiveRewaitCount: 96,
  pendingApprovalTimeoutCount: 2,
  timeoutPayloadUtf8Bytes: 133_996,
  g4MaxConsecutiveRewaits: 19,
  g4MaxEquivalentTimeoutBytes: 40_198,
});

export interface FalseCompletionScenarioFixture {
  readonly id: 'provider_404_envelope' | 'git_push_non_fast_forward' | 'intermediate_progress_only';
  readonly taskKey: string;
  readonly roleId: SanitizedRoleId;
  readonly title: string;
  readonly objective: string;
  readonly workerReply: string;
  readonly legacyObservedTaskStatus: 'done';
  readonly targetG1TaskStatus: 'failed' | 'blocked';
  readonly description: string;
}

/**
 * Desensitized synthetic reproductions of the 3 false-completion failure modes observed in S-188:
 * 1) Standalone provider 404 error envelope returned as plain text with `stopReason: 'completed'`
 * 2) Explicit non-fast-forward `git push` rejection returned as plain text with `stopReason: 'completed'`
 * 3) Intermediate progress announcement only, with no terminal verification conclusion or deliverable
 */
export const FALSE_COMPLETION_BASELINE_FIXTURES: readonly FalseCompletionScenarioFixture[] = [
  {
    id: 'provider_404_envelope',
    taskKey: 'B0-SCENARIO-404',
    roleId: 'fixer',
    title: 'Implement synthetic schema slimming task',
    objective: 'Update synthetic schema builder and run targeted unit tests.',
    workerReply: JSON.stringify(
      {
        error: {
          code: 404,
          status: 'NOT_FOUND',
          message: 'Requested entity was not found.',
        },
      },
      null,
      2,
    ),
    legacyObservedTaskStatus: 'done',
    targetG1TaskStatus: 'failed',
    description:
      'Standalone provider 404 JSON error envelope returned with completed stopReason was recorded as task status=done on baseline.',
  },
  {
    id: 'git_push_non_fast_forward',
    taskKey: 'B0-SCENARIO-NON-FF',
    roleId: 'helper',
    title: 'Push verified synthetic commit to remote main',
    objective: 'Push verified candidate commit to origin/main without force.',
    workerReply: [
      'Executed git push origin synthetic-head:refs/heads/main:',
      'To /tmp/synthetic-origin.git',
      ' ! [rejected]        synthetic-head -> main (non-fast-forward)',
      'error: failed to push some refs to \'/tmp/synthetic-origin.git\'',
      'hint: Updates were rejected because the tip of your current branch is behind its remote counterpart.',
    ].join('\n'),
    legacyObservedTaskStatus: 'done',
    targetG1TaskStatus: 'failed',
    description:
      'Explicit non-fast-forward git push rejection returned as assistant text was recorded as task status=done on baseline.',
  },
  {
    id: 'intermediate_progress_only',
    taskKey: 'B0-SCENARIO-PROGRESS-ONLY',
    roleId: 'helper',
    title: 'Run final verification suite and remote audit',
    objective: 'Run verification tests and report final pass/fail verdict.',
    workerReply: '正在执行最终回归验证并等待远程动作审批确认，稍后汇报验收结论...',
    legacyObservedTaskStatus: 'done',
    targetG1TaskStatus: 'blocked',
    description:
      'Intermediate progress text with no terminal verification conclusion was recorded as task status=done on baseline.',
  },
];

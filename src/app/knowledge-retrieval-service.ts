import path from 'node:path';
import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { resolveExperienceReuseEnabled } from '../domain/efficiency-flags.js';
import {
  sanitizeRetrievedExperienceText,
  type ExperienceTrustStatus,
} from '../domain/knowledge-retrieval.js';
import {
  extractHeuristicRetrievalQueries,
  normalizeKnowledgeRetrievalConfig,
  scoreWrapupRelevance,
  type KnowledgeRetrievalConfig,
  type KnowledgeRetrievalConfigPatch,
  type KnowledgeRetrievalHit,
  type KnowledgeRetrievalQuerySource,
  type KnowledgeSearchHit,
  type KnowledgeSourceObservation,
  type WorkSession,
  type WorkSessionKnowledgeRetrievalSnapshot,
} from '../domain/types.js';
import type { KnowledgeBindingSummary } from './capability-service.js';
import type { DecisionService } from './decision-service.js';
import type { KnowledgeService } from './knowledge-service.js';

export const KNOWLEDGE_RETRIEVAL_CONFIG_KEY = 'knowledge_retrieval_config';
export const DEFAULT_EXPERIENCE_STALE_DAYS = 60;

const WRAPUP_SCAN_LIMIT = 60;
const KB_SNIPPET_MAX_CHARS = 260;

export interface KnowledgeRetrievalServiceOptions {
  readonly getConfig?: (domainSlug?: string) => Partial<KnowledgeRetrievalConfig> | undefined;
  readonly getDomainKnowledgeRetrievalPolicy?: (
    domainSlug?: string,
  ) => Partial<KnowledgeRetrievalConfig> | undefined;
  readonly getKnowledgeBindingSummary?: (domainSlug: string) => KnowledgeBindingSummary | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly experienceReuseEnabled?: boolean;
  readonly now?: () => number;
  readonly staleThresholdDays?: number;
}

export interface RetrieveForWorkSessionOptions {
  readonly domainSlug?: string;
  readonly cwd: string;
  readonly input?: string;
  readonly signal?: AbortSignal;
  readonly force?: boolean;
  /** Optional explicit repository name hint for C3 repo-match re-ranking (defaults to basename of cwd/repoRoot). */
  readonly repoName?: string;
}

const ERROR_SIGNATURE_PATTERNS: readonly RegExp[] = [
  /\bTS\d{4}\b/gu,
  /\b(?:ECONNREFUSED|ECONNRESET|ENOENT|EACCES|EPERM|ETIMEDOUT|EADDRINUSE|ENOTFOUND|EISDIR|EMFILE)\b/gu,
  /\bSQLITE_[A-Z0-9_]+\b/gu,
  /\bERR_[A-Z0-9_]{3,}\b/gu,
  /\bORA-\d{4,5}\b/gu,
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|AssertionError|AbortError|TimeoutError|ForeignKeyError|OOMKilled)\b/gu,
  /\b(?:foreign key constraint failed|cannot find module|permission denied|heap out of memory|deadlock detected|segmentation fault|exit code \d+)\b/giu,
];

const VERSION_TOKEN_RE = /\b(?:v\d+(?:\.\d+){0,2}|migration\s+v\d+|node\s*v?\d+)\b/iu;
const EXPLICIT_STALE_RE = /\b(?:deprecated|obsolete|retired|superseded|expired)\b|已废弃|已过期|已下线|旧版/iu;
const POSITIVE_POLARITY_RE =
  /\b(?:must\s+(?:enable|set\s+true|use|keep)|always\s+(?:enable|use))\b|必须开启|必须启用|始终使用/iu;
const NEGATIVE_POLARITY_RE =
  /\b(?:must\s+(?:disable|set\s+false|not\s+use)|never\s+(?:enable|use)|do\s+not\s+use|forbid(?:den)?)\b|必须关闭|必须禁用|禁止使用|不要使用/iu;

export function extractErrorSignatures(text: string): string[] {
  const found = new Set<string>();
  for (const re of ERROR_SIGNATURE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const sig = m[0]?.trim().toLowerCase();
      if (sig) found.add(sig);
    }
  }
  return Array.from(found).sort();
}

export function deriveRepoNameFromPath(rawPath: string | undefined): string | undefined {
  if (!rawPath?.trim()) return undefined;
  const cleaned = path.resolve(rawPath.trim());
  const base = path.basename(cleaned).trim();
  if (!base || base === '/' || base === '.') return undefined;
  return base.toLowerCase();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function textMentionsRepo(text: string, repoName: string): boolean {
  if (!repoName || repoName.length < 2) return false;
  const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(repoName)}(?=$|[^A-Za-z0-9_-])`, 'iu');
  return re.test(text);
}

function extractTopicTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}|[\u4e00-\u9fff]{2,4}/gu) ?? [];
  for (const t of matches) {
    tokens.add(t);
  }
  return tokens;
}

function hasHighTopicOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  let shared = 0;
  for (const tok of a) {
    if (b.has(tok)) shared += 1;
    if (shared >= 2) return true;
  }
  return false;
}

export interface RerankExperienceHitsOptions {
  readonly hits: readonly KnowledgeRetrievalHit[];
  readonly queryText: string;
  readonly repoName?: string;
  /** Optional map from hit `refId` (or `sessionCode`) to its originating repository name. */
  readonly hitRepoHintByRefId?: ReadonlyMap<string, string>;
  readonly maxHits: number;
  readonly nowMs?: number;
  readonly staleThresholdDays?: number;
}

/**
 * Re-ranks authorized in-domain wrapup or KB hits by repository match, error-signature similarity,
 * and version/freshness; attaches compact provenance & applicability metadata, neutralizes
 * instruction-like framing, and flags stale, conflicting, or unverified items for live verification.
 */
export function rerankExperienceHits(
  options: RerankExperienceHitsOptions,
): readonly KnowledgeRetrievalHit[] {
  if (options.maxHits <= 0 || options.hits.length === 0) return [];

  const nowMs = options.nowMs ?? Date.now();
  const staleThresholdDays = Math.max(1, options.staleThresholdDays ?? DEFAULT_EXPERIENCE_STALE_DAYS);
  const currentRepo = options.repoName?.trim().toLowerCase() || undefined;
  const queryErrorSigs = extractErrorSignatures(options.queryText);

  interface EnrichedCandidate {
    hit: KnowledgeRetrievalHit;
    score: number;
    trustStatus: ExperienceTrustStatus;
    verificationNote?: string;
    version: string;
    repoHint?: string;
    repoMatched: boolean;
    errorSignatureMatched: boolean;
    matchedErrors: string[];
    topicTokens: Set<string>;
    polarity: 'positive' | 'negative' | 'neutral';
    updatedAtMs: number;
  }

  const enriched: EnrichedCandidate[] = options.hits.map((rawHit) => {
    const safeSnippet = sanitizeRetrievedExperienceText(rawHit.snippet);
    const combinedText = `${rawHit.title} ${safeSnippet} ${rawHit.path ?? ''} ${rawHit.space ?? ''}`;
    const hitErrorSigs = extractErrorSignatures(combinedText);
    const matchedErrors = queryErrorSigs.filter((sig) => hitErrorSigs.includes(sig));
    const errorSignatureMatched = matchedErrors.length > 0;

    const explicitRepoHint =
      options.hitRepoHintByRefId?.get(rawHit.refId)?.trim().toLowerCase() ??
      (rawHit.sessionCode
        ? options.hitRepoHintByRefId?.get(rawHit.sessionCode)?.trim().toLowerCase()
        : undefined) ??
      rawHit.repoHint?.trim().toLowerCase();

    let repoMatched = false;
    let repoMismatch = false;
    if (currentRepo) {
      if (explicitRepoHint) {
        if (explicitRepoHint === currentRepo) {
          repoMatched = true;
        } else if (textMentionsRepo(combinedText, currentRepo)) {
          repoMatched = true;
        } else {
          repoMismatch = true;
        }
      } else if (textMentionsRepo(combinedText, currentRepo)) {
        repoMatched = true;
      }
    }

    const versionMatch = VERSION_TOKEN_RE.exec(combinedText);
    const dateStamp = rawHit.updatedAt?.slice(0, 10);
    const version =
      rawHit.version ??
      (versionMatch?.[0]
        ? versionMatch[0].replace(/\s+/gu, '-')
        : dateStamp
          ? `date:${dateStamp}`
          : rawHit.sessionCode
            ? `session:${rawHit.sessionCode}`
            : 'unversioned');

    const updatedAtMs = rawHit.updatedAt ? Date.parse(rawHit.updatedAt) : Number.NaN;
    const ageDays = Number.isFinite(updatedAtMs)
      ? Math.max(0, (nowMs - updatedAtMs) / 86_400_000)
      : undefined;

    let trustStatus: ExperienceTrustStatus = 'fresh';
    let verificationNote: string | undefined;
    let freshnessMultiplier = 1.0;

    if (EXPLICIT_STALE_RE.test(combinedText) || (ageDays !== undefined && ageDays > staleThresholdDays)) {
      trustStatus = 'stale';
      freshnessMultiplier = 0.55;
      verificationNote =
        ageDays !== undefined && ageDays > staleThresholdDays
          ? `Expired/stale (${Math.floor(ageDays)}d old > ${staleThresholdDays}d) — verify live before use.`
          : 'Marked deprecated/obsolete — verify live against current code/docs.';
    } else if (ageDays === undefined && !versionMatch?.[0] && !rawHit.version && rawHit.kind === 'kb') {
      trustStatus = 'unverified';
      freshnessMultiplier = 0.85;
      verificationNote = 'Missing version/timestamp metadata — verify live against current source.';
    } else if (ageDays !== undefined && ageDays <= 14) {
      freshnessMultiplier = 1.15;
    } else if (ageDays !== undefined && ageDays <= staleThresholdDays) {
      freshnessMultiplier = 1.03;
    }

    const repoBoost = repoMatched ? 0.35 : repoMismatch ? -0.2 : 0;
    const errorBoost = errorSignatureMatched
      ? Math.min(0.7, 0.45 + (matchedErrors.length - 1) * 0.15)
      : 0;
    const newScore = roundScore(Math.max(0.01, (rawHit.score + repoBoost + errorBoost) * freshnessMultiplier));

    const hasPos = POSITIVE_POLARITY_RE.test(combinedText);
    const hasNeg = NEGATIVE_POLARITY_RE.test(combinedText);
    const polarity: 'positive' | 'negative' | 'neutral' =
      hasPos && !hasNeg ? 'positive' : hasNeg && !hasPos ? 'negative' : 'neutral';

    return {
      hit: {
        ...rawHit,
        snippet: safeSnippet,
      },
      score: newScore,
      trustStatus,
      ...(verificationNote ? { verificationNote } : {}),
      version,
      ...(explicitRepoHint ? { repoHint: explicitRepoHint } : repoMatched && currentRepo ? { repoHint: currentRepo } : {}),
      repoMatched,
      errorSignatureMatched,
      matchedErrors,
      topicTokens: extractTopicTokens(`${rawHit.title} ${safeSnippet}`),
      polarity,
      updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
    };
  });

  // Detect conflicts across retrieved candidates (correction superseding older entry, or opposing polarity on same topic)
  for (let i = 0; i < enriched.length; i += 1) {
    for (let j = i + 1; j < enriched.length; j += 1) {
      const a = enriched[i]!;
      const b = enriched[j]!;
      if (!hasHighTopicOverlap(a.topicTokens, b.topicTokens)) continue;

      const opposingPolarity =
        (a.polarity === 'positive' && b.polarity === 'negative') ||
        (a.polarity === 'negative' && b.polarity === 'positive');
      const correctionSupersedes =
        (a.hit.category === 'correction' && b.hit.category !== 'correction') ||
        (b.hit.category === 'correction' && a.hit.category !== 'correction');

      if (opposingPolarity || correctionSupersedes) {
        if (correctionSupersedes) {
          const older = a.hit.category === 'correction' ? b : a;
          const newer = a.hit.category === 'correction' ? a : b;
          if (older.trustStatus !== 'stale') {
            older.trustStatus = 'conflicting';
            older.verificationNote = `Conflicting with correction '${newer.hit.refId}' — verify live against source.`;
            older.score = roundScore(older.score * 0.7);
          } else {
            older.verificationNote = `${older.verificationNote ?? 'Stale entry.'} Also superseded by correction '${newer.hit.refId}'.`;
          }
          if (opposingPolarity && newer.trustStatus === 'fresh') {
            newer.trustStatus = 'conflicting';
            newer.verificationNote = `Conflicting guidance with '${older.hit.refId}' — verify live against source.`;
          }
        } else {
          if (a.trustStatus !== 'stale') {
            a.trustStatus = 'conflicting';
            a.verificationNote = `Conflicting guidance with '${b.hit.refId}' — verify live against source.`;
          }
          if (b.trustStatus !== 'stale') {
            b.trustStatus = 'conflicting';
            b.verificationNote = `Conflicting guidance with '${a.hit.refId}' — verify live against source.`;
          }
        }
      }
    }
  }

  enriched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.updatedAtMs - a.updatedAtMs;
  });

  return enriched.slice(0, options.maxHits).map((item) => {
    const appliesParts: string[] = [];
    if (item.repoMatched && currentRepo) {
      appliesParts.push(`repo=${currentRepo}`);
    } else if (item.repoHint && currentRepo && item.repoHint !== currentRepo) {
      appliesParts.push(`repo=${item.repoHint} (differs from ${currentRepo})`);
    } else if (item.repoHint) {
      appliesParts.push(`repo=${item.repoHint}`);
    }
    if (item.matchedErrors.length > 0) {
      appliesParts.push(`error=${item.matchedErrors.slice(0, 2).join(',')}`);
    }
    if (item.trustStatus !== 'fresh') {
      appliesParts.push('verify live');
    }
    const applicability =
      appliesParts.length > 0 ? clipInline(appliesParts.join('; '), 90) : 'in-domain reference';

    return {
      ...item.hit,
      score: item.score,
      version: item.version,
      ...(item.repoHint ? { repoHint: item.repoHint } : {}),
      applicability,
      trustStatus: item.trustStatus,
      ...(item.verificationNote ? { verificationNote: item.verificationNote } : {}),
      repoMatched: item.repoMatched,
      errorSignatureMatched: item.errorSignatureMatched,
    };
  });
}

function clipInline(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function roundScore(value: number): number {
  return Math.round(value * 1000) / 1000;
}

interface RawKbCandidate {
  readonly hit: KnowledgeSearchHit;
  readonly rankIndex: number;
}

function mergeAndRankKbHits(
  candidates: readonly RawKbCandidate[],
  maxHits: number,
): readonly KnowledgeRetrievalHit[] {
  if (maxHits <= 0 || candidates.length === 0) return [];

  const dedup = new Map<
    string,
    {
      hit: KnowledgeSearchHit;
      bestScore: number;
      matchCount: number;
    }
  >();

  for (const { hit, rankIndex } of candidates) {
    const refId = (hit.docId || hit.path || '').trim();
    if (!refId) continue;
    const dedupKey = `${hit.sourceId}::${refId.toLowerCase()}`;
    const rawScore =
      typeof hit.score === 'number' && Number.isFinite(hit.score) && hit.score > 0
        ? hit.score
        : 1 / (1 + rankIndex * 0.15);

    const existing = dedup.get(dedupKey);
    if (!existing) {
      dedup.set(dedupKey, { hit, bestScore: rawScore, matchCount: 1 });
    } else {
      existing.matchCount += 1;
      if (rawScore > existing.bestScore) {
        existing.bestScore = rawScore;
        existing.hit = hit;
      } else if (!existing.hit.snippet && hit.snippet) {
        existing.hit = hit;
      }
    }
  }

  const ranked: KnowledgeRetrievalHit[] = [];
  for (const entry of dedup.values()) {
    const multiQueryBoost = entry.matchCount > 1 ? Math.min(0.15, (entry.matchCount - 1) * 0.05) : 0;
    const finalScore = roundScore(entry.bestScore + multiQueryBoost);
    const refId = (entry.hit.docId || entry.hit.path).trim();
    ranked.push({
      kind: 'kb',
      sourceId: entry.hit.sourceId,
      refId,
      title: entry.hit.title?.trim() || entry.hit.path?.trim() || refId,
      snippet: clipInline(entry.hit.snippet ?? '', KB_SNIPPET_MAX_CHARS),
      score: finalScore,
      category: 'doc',
      ...(entry.hit.path?.trim() ? { path: entry.hit.path.trim() } : {}),
      ...(entry.hit.space?.trim() ? { space: entry.hit.space.trim() } : {}),
      ...(typeof entry.hit.version === 'number' && Number.isFinite(entry.hit.version)
        ? { version: `v${entry.hit.version}` }
        : {}),
    });
  }

  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, maxHits);
}

/**
 * Dual-source WorkSession preflight knowledge & experience retrieval service.
 *
 * Combines:
 * 1. Local SQLite domain wrap-up relevance scoring (0ms synchronous)
 * 2. Parallel external KnowledgeService search with hard timeout & graceful degradation
 *
 * Idempotent per WorkSession (persists snapshot onto `work_sessions.knowledge_retrieval_json`)
 * and guaranteed never to throw or block Turn 1.
 */
export class KnowledgeRetrievalService {
  private readonly nowFn: () => number;

  constructor(
    private readonly store: SqliteStore,
    private readonly knowledge: KnowledgeService,
    private readonly decisions?: DecisionService,
    private readonly options: KnowledgeRetrievalServiceOptions = {},
  ) {
    this.nowFn = options.now ?? (() => Date.now());
  }

  isExperienceReuseEnabled(): boolean {
    return resolveExperienceReuseEnabled({
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.experienceReuseEnabled !== undefined
        ? { override: this.options.experienceReuseEnabled }
        : {}),
    });
  }

  getConfig(domainSlug?: string): KnowledgeRetrievalConfig {
    const stored = this.store.getSetting<unknown>(KNOWLEDGE_RETRIEVAL_CONFIG_KEY);
    const base = normalizeKnowledgeRetrievalConfig(stored);
    const domainOverride = this.options.getDomainKnowledgeRetrievalPolicy
      ? this.options.getDomainKnowledgeRetrievalPolicy(domainSlug)
      : (domainSlug?.trim()
          ? this.store.getDomainBySlug(domainSlug.trim().toLowerCase())
          : this.store.getActiveDomain()
        )?.policy?.knowledgeRetrieval;
    const override = this.options.getConfig?.(domainSlug);
    if (!domainOverride && !override) {
      return base;
    }
    return normalizeKnowledgeRetrievalConfig({
      ...base,
      ...(domainOverride ?? {}),
      ...(override ?? {}),
    });
  }

  updateConfig(patch: KnowledgeRetrievalConfigPatch): KnowledgeRetrievalConfig {
    const current = normalizeKnowledgeRetrievalConfig(
      this.store.getSetting<unknown>(KNOWLEDGE_RETRIEVAL_CONFIG_KEY),
    );
    const next = normalizeKnowledgeRetrievalConfig({
      ...current,
      ...patch,
    });
    this.store.setSetting(KNOWLEDGE_RETRIEVAL_CONFIG_KEY, next);
    return next;
  }

  getSanitizedConfigSnapshot(domainSlug?: string): Record<string, unknown> {
    const cfg = this.getConfig(domainSlug);
    return {
      enabled: cfg.enabled,
      timeoutMs: cfg.timeoutMs,
      maxWrapupHits: cfg.maxWrapupHits,
      maxKbHits: cfg.maxKbHits,
      maxContextChars: cfg.maxContextChars,
      maxWorkerBriefChars: cfg.maxWorkerBriefChars,
      useDecisionQuery: cfg.useDecisionQuery,
      includeQuickExternalKb: cfg.includeQuickExternalKb,
    };
  }

  private persistSnapshotSafely(
    workSessionId: string,
    snapshot: WorkSessionKnowledgeRetrievalSnapshot,
  ): void {
    try {
      this.store.updateWorkSession(workSessionId, { knowledgeRetrieval: snapshot });
    } catch {
      // Non-fatal: never block Turn 1 if session was removed or transient storage issue occurred
    }
  }

  private async runExternalKbSearch(options: {
    readonly queries: readonly string[];
    readonly domainSlug?: string;
    readonly bindingSummary?: KnowledgeBindingSummary;
    readonly cwd: string;
    readonly maxKbHits: number;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly hits: readonly KnowledgeRetrievalHit[];
    readonly warnings: readonly string[];
    readonly sourcesQueried: readonly string[];
    readonly observations: readonly KnowledgeSourceObservation[];
  }> {
    const warnings: string[] = [];
    const sourcesQueried: string[] = [];
    const observations: KnowledgeSourceObservation[] = [];

    if (options.maxKbHits <= 0 || options.queries.length === 0) {
      return { hits: [], warnings, sourcesQueried, observations };
    }
    if (options.signal?.aborted) {
      return { hits: [], warnings: ['知识检索已取消'], sourcesQueried, observations };
    }

    // Respect restricted domain knowledge binding (ADR 0024 Stage 2)
    if (options.bindingSummary) {
      const binding = options.bindingSummary.binding;
      if (binding.enabled === false) {
        observations.push({
          sourceId: binding.sourceId,
          status: 'disabled',
          detail: 'Knowledge capability binding is disabled for this domain.',
        });
        return { hits: [], warnings, sourcesQueried, observations };
      }
      if (binding.readSpaces.length === 0) {
        observations.push({
          sourceId: binding.sourceId,
          status: 'skipped',
          detail: 'Knowledge capability binding has no readable spaces.',
        });
        return { hits: [], warnings, sourcesQueried, observations };
      }
    }

    // Observe disabled or unregistered sources before issuing queries
    const allRegistered = this.knowledge.listSources({ includeDisabled: true });
    const enabledForDomain = this.knowledge.listSources(
      options.domainSlug ? { domainSlug: options.domainSlug } : undefined,
    );
    const enabledIds = new Set(enabledForDomain.map((s) => s.id));
    for (const src of allRegistered) {
      if (enabledIds.has(src.id)) continue;
      if (options.bindingSummary && src.id.toLowerCase() !== options.bindingSummary.binding.sourceId.toLowerCase()) {
        observations.push({
          sourceId: src.id,
          status: 'skipped',
          detail: 'Excluded by domain knowledge capability binding.',
        });
      } else if (!src.enabled) {
        observations.push({
          sourceId: src.id,
          status: 'disabled',
          detail: 'Knowledge source is disabled.',
        });
      } else {
        observations.push({
          sourceId: src.id,
          status: 'skipped',
          detail: 'Knowledge source is outside this domain scope.',
        });
      }
    }

    const runnableSources = enabledForDomain.filter((src) => {
      if (!this.knowledge.hasAdapter(src.kind)) {
        observations.push({
          sourceId: src.id,
          status: 'unavailable',
          detail: `No adapter registered for kind '${src.kind}'.`,
        });
        return false;
      }
      return true;
    });

    if (runnableSources.length === 0) {
      if (
        options.bindingSummary &&
        !observations.some(
          (o) => o.sourceId.toLowerCase() === options.bindingSummary!.binding.sourceId.toLowerCase(),
        )
      ) {
        observations.push({
          sourceId: options.bindingSummary.binding.sourceId,
          status: 'unavailable',
          detail: `Bound knowledge source '${options.bindingSummary.binding.sourceId}' is not configured or disabled.`,
        });
      }
      return { hits: [], warnings, sourcesQueried, observations };
    }

    for (const src of runnableSources) {
      sourcesQueried.push(src.id);
    }

    const collected: RawKbCandidate[] = [];
    const seenErrors = new Set<string>();
    const perQueryLimit = Math.max(options.maxKbHits, 5);

    interface SourceTracker {
      succeeded: boolean;
      failed: boolean;
      completedCount: number;
      expectedCount: number;
      hitCount: number;
      errorDetail?: string;
    }
    const trackerBySource = new Map<string, SourceTracker>();
    for (const src of runnableSources) {
      trackerBySource.set(src.id, {
        succeeded: false,
        failed: false,
        completedCount: 0,
        expectedCount: options.queries.length,
        hitCount: 0,
      });
    }

    const tasks: Promise<void>[] = [];
    for (const src of runnableSources) {
      const tracker = trackerBySource.get(src.id)!;
      for (const query of options.queries) {
        const task = this.knowledge
          .search({
            sourceId: src.id,
            ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
            cwd: options.cwd,
            query: {
              query,
              limit: perQueryLimit,
            },
          })
          .then((res) => {
            tracker.completedCount += 1;
            tracker.succeeded = true;
            tracker.hitCount += res.hits.length;
            for (const resp of res.responses) {
              if (resp.degradedReason) {
                const msg = `知识源 '${resp.sourceId}' 降级：${clipInline(resp.degradedReason, 80)}`;
                if (!seenErrors.has(msg)) {
                  seenErrors.add(msg);
                  warnings.push(msg);
                }
              }
            }
            res.hits.forEach((hit, idx) => {
              collected.push({ hit, rankIndex: idx });
            });
          })
          .catch((err) => {
            tracker.completedCount += 1;
            tracker.failed = true;
            const detail = err instanceof Error ? err.message : String(err);
            tracker.errorDetail = clipInline(detail, 100);
            const msg = `知识源 '${src.id}' 检索失败：${tracker.errorDetail}`;
            if (!seenErrors.has(msg)) {
              seenErrors.add(msg);
              warnings.push(msg);
            }
          });
        tasks.push(task);
      }
    }

    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const allSettled = Promise.allSettled(tasks);
    const guardPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, Math.max(50, options.timeoutMs));
      timer.unref?.();

      if (options.signal) {
        if (options.signal.aborted) {
          aborted = true;
          resolve();
          return;
        }
        onAbort = () => {
          aborted = true;
          resolve();
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    try {
      await Promise.race([allSettled, guardPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    }

    if (aborted) {
      warnings.push('外部知识库检索已中止，保留已返回结果');
    } else if (timedOut) {
      warnings.push(`外部知识库检索超时（>${options.timeoutMs}ms），已跳过未完成源`);
    }

    for (const src of runnableSources) {
      const tracker = trackerBySource.get(src.id)!;
      const spaces =
        options.bindingSummary &&
        src.id.toLowerCase() === options.bindingSummary.binding.sourceId.toLowerCase()
          ? options.bindingSummary.binding.readSpaces
          : undefined;

      if (!tracker.succeeded && (tracker.failed || timedOut || aborted)) {
        observations.push({
          sourceId: src.id,
          status: 'unavailable',
          ...(spaces && spaces.length > 0 ? { spaces } : {}),
          ...(tracker.errorDetail
            ? { detail: tracker.errorDetail }
            : timedOut
              ? { detail: `Timed out after ${options.timeoutMs}ms` }
              : { detail: 'Aborted' }),
        });
      } else if (tracker.hitCount === 0) {
        observations.push({
          sourceId: src.id,
          status: 'empty',
          ...(spaces && spaces.length > 0 ? { spaces } : {}),
          hitCount: 0,
        });
      } else {
        observations.push({
          sourceId: src.id,
          status: 'queried',
          ...(spaces && spaces.length > 0 ? { spaces } : {}),
          hitCount: tracker.hitCount,
        });
      }
    }

    const rawRanked = mergeAndRankKbHits(collected, Math.max(options.maxKbHits * 2, options.maxKbHits));
    const allowedSpacesLower = options.bindingSummary
      ? new Set(options.bindingSummary.binding.readSpaces.map((s) => s.trim().toLowerCase()))
      : undefined;
    const authorizedHits = rawRanked.filter((hit) => {
      if (!enabledIds.has(hit.sourceId)) {
        warnings.push(`已拦截越权知识源 '${hit.sourceId}' 的返回结果`);
        return false;
      }
      if (allowedSpacesLower && hit.space && !allowedSpacesLower.has(hit.space.trim().toLowerCase())) {
        warnings.push(`已拦截越域空间 '${hit.space}' 的知识返回结果`);
        return false;
      }
      return true;
    });
    return {
      hits: authorizedHits.slice(0, options.maxKbHits),
      warnings,
      sourcesQueried,
      observations,
    };
  }

  private canReuseCachedSnapshot(
    cached: WorkSessionKnowledgeRetrievalSnapshot,
    expected: {
      readonly domainSlug?: string;
      readonly sessionDomainSlug?: string;
      readonly bindingVersion?: string;
    },
  ): boolean {
    const requestedDomain = expected.domainSlug?.trim().toLowerCase();
    const cachedDomain = cached.domainSlug?.trim().toLowerCase();
    const sessionDomain = expected.sessionDomainSlug?.trim().toLowerCase();

    // Prevent cross-domain cache reuse under any circumstance (ADR 0024 Stage 2).
    if (requestedDomain) {
      if (cachedDomain && cachedDomain !== requestedDomain) {
        return false;
      }
      if (!cachedDomain && sessionDomain && sessionDomain !== requestedDomain) {
        return false;
      }
    }
    if ((cached.bindingVersion ?? undefined) !== (expected.bindingVersion ?? undefined)) {
      return false;
    }
    return true;
  }

  async retrieveForWorkSession(
    session: WorkSession,
    options: RetrieveForWorkSessionOptions,
  ): Promise<WorkSessionKnowledgeRetrievalSnapshot | undefined> {
    let isSameDomain = false;
    try {
      const sessionDomainSlug = this.store.getDomainById(session.domainId)?.slug;
      const requestedDomainSlug = options.domainSlug?.trim().toLowerCase();
      const normalizedSessionDomainSlug = sessionDomainSlug?.trim().toLowerCase();
      const requestedDomain = requestedDomainSlug
        ? this.store.getDomainBySlug(requestedDomainSlug)
        : undefined;

      // Strictly block retrieval for unknown/unregistered foreign domain slugs.
      if (requestedDomainSlug && !requestedDomain) {
        return {
          version: 1,
          retrievedAt: new Date(this.nowFn()).toISOString(),
          domainSlug: requestedDomainSlug,
          queries: [],
          querySource: 'skipped',
          skipReason: 'cross_domain_blocked',
          durationMs: 0,
          wrapupHits: [],
          kbHits: [],
          warnings: [
            `Cross-domain retrieval blocked (unknown domain '${requestedDomainSlug}'); verify live in an authorized domain.`,
          ],
          sourcesQueried: [],
        };
      }

      const effectiveDomainSlug = (requestedDomainSlug || normalizedSessionDomainSlug)?.toLowerCase();
      const targetDomainId = requestedDomain?.id ?? session.domainId;
      isSameDomain = targetDomainId === session.domainId;
      const bindingSummary =
        effectiveDomainSlug && this.options.getKnowledgeBindingSummary
          ? this.options.getKnowledgeBindingSummary(effectiveDomainSlug)
          : undefined;
      const currentBindingVersion = bindingSummary?.bindingVersion;
      const experienceReuseEnabled = this.isExperienceReuseEnabled();
      const currentRepoName =
        options.repoName?.trim().toLowerCase() ??
        deriveRepoNameFromPath(session.worktree?.repoRoot ?? options.cwd);
      const queryContextText = [session.title, session.goal, options.input ?? '']
        .filter(Boolean)
        .join('\n');

      // 1. Idempotency with strict cross-domain & binding-version cache isolation
      if (!options.force) {
        const cached =
          session.knowledgeRetrieval ?? this.store.getWorkSessionById(session.id)?.knowledgeRetrieval;
        if (
          cached &&
          this.canReuseCachedSnapshot(cached, {
            ...(effectiveDomainSlug ? { domainSlug: effectiveDomainSlug } : {}),
            ...(sessionDomainSlug ? { sessionDomainSlug } : {}),
            ...(currentBindingVersion ? { bindingVersion: currentBindingVersion } : {}),
          })
        ) {
          return cached;
        }
      }

      const config = this.getConfig(effectiveDomainSlug);
      if (!config.enabled) {
        return undefined;
      }
      if (options.signal?.aborted) {
        return undefined;
      }

      const startedAt = Date.now();
      const warnings: string[] = [];
      const sourcesQueried: string[] = [];
      const sourceObservations: KnowledgeSourceObservation[] = [];

      // 2. Determine search queries (heuristic zero-latency default; optional Decision LLM)
      const heuristic = extractHeuristicRetrievalQueries({
        title: session.title,
        goal: session.goal,
        ...(options.input !== undefined ? { input: options.input } : {}),
      });

      let queries: readonly string[] = heuristic.queries;
      let querySource: KnowledgeRetrievalQuerySource = heuristic.shouldRetrieve
        ? 'heuristic'
        : 'skipped';
      let skipReason: string | undefined = heuristic.skipReason;

      if (config.useDecisionQuery && this.decisions && heuristic.shouldRetrieve) {
        try {
          const decCfg = this.decisions.getEffectiveConfig(effectiveDomainSlug);
          if (decCfg.enabled && decCfg.scenarios.knowledge_query) {
            const availableSources = this.knowledge
              .listSources(effectiveDomainSlug ? { domainSlug: effectiveDomainSlug } : undefined)
              .map((s) => s.id);
            const decisionBudgetMs = Math.min(
              Math.max(800, Math.floor(config.timeoutMs * 0.45)),
              3_000,
            );
            const outcome = await this.decisions.decideKnowledgeQuery(
              {
                title: session.title,
                goal: session.goal,
                ...(options.input !== undefined ? { input: options.input } : {}),
                ...(effectiveDomainSlug ? { domainSlug: effectiveDomainSlug } : {}),
                ...(availableSources.length > 0 ? { availableSources } : {}),
              },
              {
                domainId: session.domainId,
                ...(effectiveDomainSlug ? { domainSlug: effectiveDomainSlug } : {}),
                workSessionId: session.id,
                cwd: options.cwd,
                timeoutMsOverride: decisionBudgetMs,
                ...(options.signal ? { signal: options.signal } : {}),
              },
            );

            if (outcome.source === 'decision_llm' || outcome.source === 'inherited_agent') {
              if (!outcome.result.shouldRetrieve) {
                queries = [];
                querySource = 'skipped';
                skipReason = outcome.result.rationale || 'decision_skipped';
              } else if (outcome.result.queries.length > 0) {
                queries = outcome.result.queries;
                querySource = 'decision_llm';
              }
            }
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          warnings.push(`检索词决策降级至启发式：${clipInline(detail, 80)}`);
        }
      }

      if (querySource === 'skipped' || queries.length === 0) {
        sourceObservations.push({
          sourceId: 'session_wrapups',
          status: 'skipped',
          ...(skipReason ? { detail: skipReason } : {}),
        });
        for (const src of this.knowledge.listSources(
          effectiveDomainSlug ? { domainSlug: effectiveDomainSlug } : undefined,
        )) {
          sourceObservations.push({
            sourceId: src.id,
            status: 'skipped',
            ...(skipReason ? { detail: skipReason } : {}),
          });
        }
        const snapshot: WorkSessionKnowledgeRetrievalSnapshot = {
          version: 1,
          retrievedAt: new Date().toISOString(),
          ...(effectiveDomainSlug ? { domainSlug: effectiveDomainSlug } : {}),
          ...(currentBindingVersion ? { bindingVersion: currentBindingVersion } : {}),
          queries: [],
          querySource: 'skipped',
          ...(skipReason ? { skipReason } : {}),
          durationMs: Math.max(0, Date.now() - startedAt),
          wrapupHits: [],
          kbHits: [],
          warnings,
          sourcesQueried,
          sourceObservations,
        };
        if (options.signal?.aborted) {
          return undefined;
        }
        if (isSameDomain) {
          this.persistSnapshotSafely(session.id, snapshot);
        }
        return snapshot;
      }

      // 3. Local SQLite wrap-up relevance scoring (0ms synchronous, strictly scoped to targetDomainId)
      let wrapupHits: readonly KnowledgeRetrievalHit[] = [];
      if (config.maxWrapupHits > 0) {
        try {
          const rawWrapups = this.store.listDomainSessionWrapups(targetDomainId, {
            limit: WRAPUP_SCAN_LIMIT,
          });
          // Defense-in-depth strict domain filter
          const wrapups = rawWrapups.filter((w) => w.domainId === targetDomainId);
          sourcesQueried.push('session_wrapups');
          const initialMax = experienceReuseEnabled
            ? Math.min(12, Math.max(config.maxWrapupHits * 2, config.maxWrapupHits))
            : config.maxWrapupHits;
          const initialHits = scoreWrapupRelevance(wrapups, queries, {
            maxHits: initialMax,
            excludeWorkSessionId: session.id,
            nowMs: this.nowFn(),
          });
          if (experienceReuseEnabled && initialHits.length > 0) {
            const hitRepoHintByRefId = new Map<string, string>();
            for (const w of wrapups) {
              const wsRecord = this.store.getWorkSessionById(w.workSessionId);
              const wsRepo = deriveRepoNameFromPath(wsRecord?.worktree?.repoRoot ?? wsRecord?.cwd);
              if (wsRepo) {
                if (w.sessionCode) hitRepoHintByRefId.set(w.sessionCode, wsRepo);
                for (const h of initialHits) {
                  if (h.refId.startsWith(`${w.workSessionId}:`)) {
                    hitRepoHintByRefId.set(h.refId, wsRepo);
                  }
                }
              }
            }
            wrapupHits = rerankExperienceHits({
              hits: initialHits,
              queryText: `${queryContextText}\n${queries.join(' ')}`,
              ...(currentRepoName ? { repoName: currentRepoName } : {}),
              hitRepoHintByRefId,
              maxHits: config.maxWrapupHits,
              nowMs: this.nowFn(),
              ...(this.options.staleThresholdDays !== undefined
                ? { staleThresholdDays: this.options.staleThresholdDays }
                : {}),
            });
          } else {
            wrapupHits = initialHits.slice(0, config.maxWrapupHits);
          }
          sourceObservations.push({
            sourceId: 'session_wrapups',
            status: wrapupHits.length > 0 ? 'queried' : 'empty',
            hitCount: wrapupHits.length,
          });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          warnings.push(`历史经验检索失败：${clipInline(detail, 80)}`);
          sourceObservations.push({
            sourceId: 'session_wrapups',
            status: 'unavailable',
            detail: clipInline(detail, 80),
          });
        }
      } else {
        sourceObservations.push({
          sourceId: 'session_wrapups',
          status: 'skipped',
          detail: 'maxWrapupHits=0',
        });
      }

      // 4. External KB parallel search (skipped for $quick unless includeQuickExternalKb=true)
      const isQuickPreset = session.policy.preset === 'quick';
      const shouldQueryExternalKb =
        config.maxKbHits > 0 && (!isQuickPreset || config.includeQuickExternalKb);

      let kbHits: readonly KnowledgeRetrievalHit[] = [];
      if (shouldQueryExternalKb) {
        const elapsedMs = Date.now() - startedAt;
        const remainingTimeoutMs = Math.max(250, config.timeoutMs - elapsedMs);
        const kbResult = await this.runExternalKbSearch({
          queries,
          ...(effectiveDomainSlug ? { domainSlug: effectiveDomainSlug } : {}),
          ...(bindingSummary ? { bindingSummary } : {}),
          cwd: options.cwd,
          maxKbHits: experienceReuseEnabled
            ? Math.min(12, Math.max(config.maxKbHits * 2, config.maxKbHits))
            : config.maxKbHits,
          timeoutMs: remainingTimeoutMs,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        kbHits =
          experienceReuseEnabled && kbResult.hits.length > 0
            ? rerankExperienceHits({
                hits: kbResult.hits,
                queryText: `${queryContextText}\n${queries.join(' ')}`,
                ...(currentRepoName ? { repoName: currentRepoName } : {}),
                maxHits: config.maxKbHits,
                nowMs: this.nowFn(),
                ...(this.options.staleThresholdDays !== undefined
                  ? { staleThresholdDays: this.options.staleThresholdDays }
                  : {}),
              })
            : kbResult.hits.slice(0, config.maxKbHits);
        warnings.push(...kbResult.warnings);
        sourcesQueried.push(...kbResult.sourcesQueried);
        sourceObservations.push(...kbResult.observations);
      } else {
        const skipDetail = isQuickPreset ? 'quick_preset' : 'maxKbHits=0';
        for (const src of this.knowledge.listSources(
          effectiveDomainSlug ? { domainSlug: effectiveDomainSlug } : undefined,
        )) {
          sourceObservations.push({
            sourceId: src.id,
            status: 'skipped',
            detail: skipDetail,
          });
        }
      }

      const snapshot: WorkSessionKnowledgeRetrievalSnapshot = {
        version: 1,
        retrievedAt: new Date().toISOString(),
        ...(effectiveDomainSlug ? { domainSlug: effectiveDomainSlug } : {}),
        ...(currentBindingVersion ? { bindingVersion: currentBindingVersion } : {}),
        queries,
        querySource,
        durationMs: Math.max(0, Date.now() - startedAt),
        wrapupHits,
        kbHits,
        warnings,
        sourcesQueried,
        sourceObservations,
      };
      if (options.signal?.aborted) {
        return undefined;
      }
      if (isSameDomain) {
        this.persistSnapshotSafely(session.id, snapshot);
      }
      return snapshot;
    } catch (err) {
      if (options.signal?.aborted) {
        return undefined;
      }
      const detail = err instanceof Error ? err.message : String(err);
      const fallbackSnapshot: WorkSessionKnowledgeRetrievalSnapshot = {
        version: 1,
        retrievedAt: new Date().toISOString(),
        ...(options.domainSlug ? { domainSlug: options.domainSlug.trim().toLowerCase() } : {}),
        queries: [],
        querySource: 'skipped',
        skipReason: 'retrieval_error',
        durationMs: 0,
        wrapupHits: [],
        kbHits: [],
        warnings: [`知识检索异常降级：${clipInline(detail, 100)}`],
        sourcesQueried: [],
      };
      if (options.signal?.aborted) {
        return undefined;
      }
      if (isSameDomain) {
        this.persistSnapshotSafely(session.id, fallbackSnapshot);
      }
      return fallbackSnapshot;
    }
  }
}

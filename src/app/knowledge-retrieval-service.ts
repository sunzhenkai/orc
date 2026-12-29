import type { SqliteStore } from '../adapters/storage/sqlite-store.js';
import {
  extractHeuristicRetrievalQueries,
  normalizeKnowledgeRetrievalConfig,
  scoreWrapupRelevance,
  type KnowledgeRetrievalConfig,
  type KnowledgeRetrievalConfigPatch,
  type KnowledgeRetrievalHit,
  type KnowledgeRetrievalQuerySource,
  type KnowledgeSearchHit,
  type WorkSession,
  type WorkSessionKnowledgeRetrievalSnapshot,
} from '../domain/types.js';
import type { DecisionService } from './decision-service.js';
import type { KnowledgeService } from './knowledge-service.js';

export const KNOWLEDGE_RETRIEVAL_CONFIG_KEY = 'knowledge_retrieval_config';

const WRAPUP_SCAN_LIMIT = 60;
const KB_SNIPPET_MAX_CHARS = 260;

export interface KnowledgeRetrievalServiceOptions {
  readonly getConfig?: () => Partial<KnowledgeRetrievalConfig> | undefined;
}

export interface RetrieveForWorkSessionOptions {
  readonly domainSlug?: string;
  readonly cwd: string;
  readonly input?: string;
  readonly signal?: AbortSignal;
  readonly force?: boolean;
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
  constructor(
    private readonly store: SqliteStore,
    private readonly knowledge: KnowledgeService,
    private readonly decisions?: DecisionService,
    private readonly options: KnowledgeRetrievalServiceOptions = {},
  ) {}

  getConfig(): KnowledgeRetrievalConfig {
    const stored = this.store.getSetting<unknown>(KNOWLEDGE_RETRIEVAL_CONFIG_KEY);
    const override = this.options.getConfig?.();
    if (!override) {
      return normalizeKnowledgeRetrievalConfig(stored);
    }
    const base = normalizeKnowledgeRetrievalConfig(stored);
    return normalizeKnowledgeRetrievalConfig({ ...base, ...override });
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

  getSanitizedConfigSnapshot(): Record<string, unknown> {
    const cfg = this.getConfig();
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
    readonly cwd: string;
    readonly maxKbHits: number;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly hits: readonly KnowledgeRetrievalHit[];
    readonly warnings: readonly string[];
    readonly sourcesQueried: readonly string[];
  }> {
    const warnings: string[] = [];
    const sourcesQueried: string[] = [];

    if (options.maxKbHits <= 0 || options.queries.length === 0) {
      return { hits: [], warnings, sourcesQueried };
    }
    if (options.signal?.aborted) {
      return { hits: [], warnings: ['知识检索已取消'], sourcesQueried };
    }

    const sources = this.knowledge.listSources(
      options.domainSlug ? { domainSlug: options.domainSlug } : undefined,
    );
    if (sources.length === 0) {
      return { hits: [], warnings, sourcesQueried };
    }

    for (const src of sources) {
      sourcesQueried.push(src.id);
    }

    const collected: RawKbCandidate[] = [];
    const seenErrors = new Set<string>();
    const perQueryLimit = Math.max(options.maxKbHits, 5);

    const tasks: Promise<void>[] = [];
    for (const src of sources) {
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
            const detail = err instanceof Error ? err.message : String(err);
            const msg = `知识源 '${src.id}' 检索失败：${clipInline(detail, 100)}`;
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

    return {
      hits: mergeAndRankKbHits(collected, options.maxKbHits),
      warnings,
      sourcesQueried,
    };
  }

  async retrieveForWorkSession(
    session: WorkSession,
    options: RetrieveForWorkSessionOptions,
  ): Promise<WorkSessionKnowledgeRetrievalSnapshot | undefined> {
    try {
      // 1. Idempotency: return persisted snapshot without re-running
      if (!options.force) {
        if (session.knowledgeRetrieval) {
          return session.knowledgeRetrieval;
        }
        const storedSession = this.store.getWorkSessionById(session.id);
        if (storedSession?.knowledgeRetrieval) {
          return storedSession.knowledgeRetrieval;
        }
      }

      const config = this.getConfig();
      if (!config.enabled) {
        return undefined;
      }
      if (options.signal?.aborted) {
        return undefined;
      }

      const startedAt = Date.now();
      const warnings: string[] = [];
      const sourcesQueried: string[] = [];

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
          const decCfg = this.decisions.getConfig();
          if (decCfg.enabled && decCfg.scenarios.knowledge_query) {
            const availableSources = this.knowledge
              .listSources(options.domainSlug ? { domainSlug: options.domainSlug } : undefined)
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
                ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
                ...(availableSources.length > 0 ? { availableSources } : {}),
              },
              {
                domainId: session.domainId,
                ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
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
        const snapshot: WorkSessionKnowledgeRetrievalSnapshot = {
          version: 1,
          retrievedAt: new Date().toISOString(),
          queries: [],
          querySource: 'skipped',
          ...(skipReason ? { skipReason } : {}),
          durationMs: Math.max(0, Date.now() - startedAt),
          wrapupHits: [],
          kbHits: [],
          warnings,
          sourcesQueried,
        };
        if (options.signal?.aborted) {
          return undefined;
        }
        this.persistSnapshotSafely(session.id, snapshot);
        return snapshot;
      }

      // 3. Local SQLite wrap-up relevance scoring (0ms synchronous)
      let wrapupHits: readonly KnowledgeRetrievalHit[] = [];
      if (config.maxWrapupHits > 0) {
        try {
          const wrapups = this.store.listDomainSessionWrapups(session.domainId, {
            limit: WRAPUP_SCAN_LIMIT,
          });
          sourcesQueried.push('session_wrapups');
          wrapupHits = scoreWrapupRelevance(wrapups, queries, {
            maxHits: config.maxWrapupHits,
            excludeWorkSessionId: session.id,
          });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          warnings.push(`历史经验检索失败：${clipInline(detail, 80)}`);
        }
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
          ...(options.domainSlug ? { domainSlug: options.domainSlug } : {}),
          cwd: options.cwd,
          maxKbHits: config.maxKbHits,
          timeoutMs: remainingTimeoutMs,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        kbHits = kbResult.hits;
        warnings.push(...kbResult.warnings);
        sourcesQueried.push(...kbResult.sourcesQueried);
      }

      const snapshot: WorkSessionKnowledgeRetrievalSnapshot = {
        version: 1,
        retrievedAt: new Date().toISOString(),
        queries,
        querySource,
        durationMs: Math.max(0, Date.now() - startedAt),
        wrapupHits,
        kbHits,
        warnings,
        sourcesQueried,
      };
      if (options.signal?.aborted) {
        return undefined;
      }
      this.persistSnapshotSafely(session.id, snapshot);
      return snapshot;
    } catch (err) {
      if (options.signal?.aborted) {
        return undefined;
      }
      const detail = err instanceof Error ? err.message : String(err);
      const fallbackSnapshot: WorkSessionKnowledgeRetrievalSnapshot = {
        version: 1,
        retrievedAt: new Date().toISOString(),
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
      this.persistSnapshotSafely(session.id, fallbackSnapshot);
      return fallbackSnapshot;
    }
  }
}

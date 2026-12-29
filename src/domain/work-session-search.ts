import { scoreTextToken, type ScoredTextMatch } from './fuzzy-search.js';
import type { WorkSession } from './types.js';

export interface WorkSessionSearchCandidate {
  readonly id?: string;
  readonly code: string;
  readonly title: string;
  readonly goal?: string;
  readonly status?: string;
  readonly style?: string;
}

export interface WorkSessionSearchMatch<
  T extends WorkSessionSearchCandidate = WorkSession,
> {
  readonly item: T;
  readonly score: number;
  readonly exact: boolean;
}

export type WorkSessionQueryResolution =
  | { readonly kind: 'exact'; readonly session: WorkSession }
  | {
      readonly kind: 'unique';
      readonly session: WorkSession;
      readonly matches: readonly WorkSessionSearchMatch<WorkSession>[];
    }
  | {
      readonly kind: 'ambiguous';
      readonly query: string;
      readonly matches: readonly WorkSessionSearchMatch<WorkSession>[];
    }
  | { readonly kind: 'none'; readonly query: string };

function isClosedStatus(status?: string): boolean {
  return status === 'done' || status === 'cancelled';
}

function compactNormalized(text: string): string {
  return text.toLowerCase().replace(/[-\s_]+/gu, '');
}

function mapTitleMatchScore(match: ScoredTextMatch, openBonus: number): number {
  switch (match.tier) {
    case 'exact':
      return 7800 + openBonus;
    case 'leading_word':
      return 7300 - Math.max(0, 9200 - match.score) + openBonus;
    case 'prefix':
      return 7000 - Math.max(0, 8600 - match.score) + openBonus;
    case 'exact_word':
      return 6600 - Math.max(0, 8200 - match.score) + openBonus;
    case 'word_prefix':
      return 6300 - Math.max(0, 7400 - match.score) + openBonus;
    case 'substring':
      return 6000 - Math.max(0, 6200 - match.score) + openBonus;
    case 'compact_substring':
      return 5500 + Math.min(300, Math.max(0, match.score - 5500)) + openBonus;
    case 'boundary_acronym':
      return 2000 + Math.round((Math.max(0, match.score - 3200) / 1200) * 500) + openBonus;
  }
}

function scoreWorkSessionMultiToken(
  candidate: WorkSessionSearchCandidate,
  tokens: readonly string[],
  codeLower: string,
  codeCompact: string,
  openBonus: number,
): { readonly score: number; readonly exact: boolean } | null {
  let allInPrimary = true;
  let usedAcronym = false;
  let scoreSum = 0;

  for (const tok of tokens) {
    const tokCompact = compactNormalized(tok);

    let codeScore = -1;
    if (codeLower === tok || (tokCompact && codeCompact === tokCompact)) {
      codeScore = 9500;
    } else if (codeLower.startsWith(tok) || (tokCompact && codeCompact.startsWith(tokCompact))) {
      codeScore = 8200;
    } else if (codeLower.includes(tok)) {
      codeScore = 6500;
    }

    const titleMatch = scoreTextToken(candidate.title, tok, { allowBoundaryAcronym: true });
    const titleScore = titleMatch ? titleMatch.score : -1;
    const primaryBest = Math.max(codeScore, titleScore);
    const primaryIsAcronymOnly = codeScore < 0 && titleMatch?.tier === 'boundary_acronym';

    const goalMatch = candidate.goal
      ? scoreTextToken(candidate.goal, tok, { allowBoundaryAcronym: false })
      : null;
    const statusMatch = candidate.status
      ? scoreTextToken(candidate.status, tok, { allowBoundaryAcronym: false })
      : null;
    const styleMatch = candidate.style
      ? scoreTextToken(candidate.style, tok, { allowBoundaryAcronym: false })
      : null;

    const secondaryBest = Math.max(
      goalMatch ? goalMatch.score * 0.72 : -1,
      statusMatch ? statusMatch.score * 0.55 : -1,
      styleMatch ? styleMatch.score * 0.55 : -1,
    );

    if (primaryBest >= 0 && !primaryIsAcronymOnly) {
      scoreSum += primaryBest;
    } else if (secondaryBest >= 0) {
      allInPrimary = false;
      scoreSum += secondaryBest;
    } else if (primaryBest >= 0) {
      usedAcronym = true;
      scoreSum += primaryBest;
    } else {
      return null;
    }
  }

  const avg = scoreSum / tokens.length;
  const avgNorm = Math.min(600, Math.round((avg / 10000) * 600));
  if (allInPrimary && !usedAcronym) {
    return { score: 5200 + avgNorm + openBonus, exact: false };
  }
  if (!usedAcronym) {
    return { score: 4400 + avgNorm + openBonus, exact: false };
  }
  return { score: 3600 + avgNorm + openBonus, exact: false };
}

/**
 * Extracts a concise single-line title from a user prompt (stripping clipboard image paths and
 * leading boilerplate).
 */
export function extractSuggestedSessionTitle(rawInput: string, maxLen = 64): string {
  const cleaned = rawInput
    .replace(/\/tmp\/[^\s]+/gu, ' ')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/[ \t\f\v]+/gu, ' ')
    .trim();
  const firstClause =
    cleaned
      .split(/\r?\n|[。！？;；]/u)
      .map((s) => s.trim())
      .find((s) => s.length > 0) ??
    cleaned ??
    'New Session';
  const stripped = firstClause
    .replace(/^(?:请帮我|帮我|麻烦|请你|please\s+|can you\s+|help me\s+)/iu, '')
    .trim();
  const base = stripped || firstClause || 'New Session';
  if (base.length <= maxLen) return base;
  return `${base.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Finds work session codes (e.g. `S-35`, `P-12`, `W-3`) referenced inside arbitrary text,
 * using ASCII boundaries so codes embedded inside CJK sentences match accurately.
 */
export function findReferencedSessionCodes(
  text: string,
  candidateCodes: readonly string[],
): string[] {
  if (!text || candidateCodes.length === 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const code of candidateCodes) {
    const clean = code.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'iu');
    if (re.test(text)) {
      seen.add(key);
      found.push(clean);
    }
  }
  return found;
}

/**
 * Scores a single work session candidate against a user fuzzy search query.
 * Supports exact code/id (`S-35`, `P-12`), compact code (`s35` -> `S-35`, `p2` -> `P-2`),
 * title/goal substring, multi-token CJK/English queries, and fuzzy subsequence matching.
 */
export function scoreWorkSessionCandidate(
  candidate: WorkSessionSearchCandidate,
  rawQuery: string,
): { readonly score: number; readonly exact: boolean } | null {
  const query = rawQuery.trim();
  if (!query) {
    return { score: isClosedStatus(candidate.status) ? 50 : 100, exact: false };
  }

  const q = query.toLowerCase();
  const qCompact = compactNormalized(q);
  const codeLower = candidate.code.toLowerCase();
  const codeCompact = compactNormalized(codeLower);
  const idLower = candidate.id?.toLowerCase() ?? '';
  const statusLower = candidate.status?.toLowerCase() ?? '';
  const styleLower = candidate.style?.toLowerCase() ?? '';

  const openBonus = isClosedStatus(candidate.status) ? 0 : 40;

  // 1. Exact code or id match
  if (codeLower === q || (idLower && idLower === q)) {
    return { score: 10000, exact: true };
  }

  // 2. Compact code exact match (`s35` -> `S-35`, `p2` -> `P-2`)
  if (qCompact && codeCompact === qCompact) {
    return { score: 9000 + openBonus, exact: false };
  }

  // 3. Code prefix match
  if (codeLower.startsWith(q) || (qCompact && codeCompact.startsWith(qCompact))) {
    const lengthPenalty = Math.min(200, Math.abs(codeCompact.length - qCompact.length) * 15);
    return { score: 8000 - lengthPenalty + openBonus, exact: false };
  }

  // 4. Title exact / word / prefix / substring / compact-substring match
  const titleMatch = scoreTextToken(candidate.title, query, { allowBoundaryAcronym: true });
  if (titleMatch && titleMatch.tier !== 'boundary_acronym') {
    return { score: mapTitleMatchScore(titleMatch, openBonus), exact: false };
  }

  // 5. Multi-token match across discrete fields (no cross-field char stitching; no acronym on goal/status/style)
  const tokens = q.split(/\s+/u).filter(Boolean);
  if (tokens.length > 1) {
    const multi = scoreWorkSessionMultiToken(candidate, tokens, codeLower, codeCompact, openBonus);
    if (multi) {
      return multi;
    }
  }

  // 6. Goal substring / compact-substring match (never scattered subsequence)
  if (candidate.goal) {
    const goalMatch = scoreTextToken(candidate.goal, query, { allowBoundaryAcronym: false });
    if (goalMatch) {
      return {
        score: 3000 + Math.round((goalMatch.score / 10000) * 500) + openBonus,
        exact: false,
      };
    }
  }

  // 7. Boundary-anchored acronym/chunk match on title only (e.g. `oa2` -> `OAuth2`; never merges code + title)
  if (titleMatch && titleMatch.tier === 'boundary_acronym') {
    return { score: mapTitleMatchScore(titleMatch, openBonus), exact: false };
  }

  // 8. Status or style match
  if ((statusLower && statusLower.includes(q)) || (styleLower && styleLower.includes(q))) {
    return { score: 1000 + openBonus, exact: false };
  }

  return null;
}

export function searchWorkSessionCandidates<T extends WorkSessionSearchCandidate>(
  candidates: readonly T[],
  rawQuery: string,
): WorkSessionSearchMatch<T>[] {
  const scored: Array<{ readonly match: WorkSessionSearchMatch<T>; readonly order: number }> = [];
  candidates.forEach((item, order) => {
    const res = scoreWorkSessionCandidate(item, rawQuery);
    if (res) {
      scored.push({
        match: { item, score: res.score, exact: res.exact },
        order,
      });
    }
  });
  scored.sort((a, b) => b.match.score - a.match.score || a.order - b.order);
  return scored.map((entry) => entry.match);
}

export function resolveWorkSessionQueryFromList(
  sessions: readonly WorkSession[],
  rawQuery: string,
): WorkSessionQueryResolution {
  const query = rawQuery.trim();
  if (!query) {
    return { kind: 'none', query };
  }
  const matches = searchWorkSessionCandidates(sessions, query);
  if (matches.length === 0) {
    return { kind: 'none', query };
  }
  const top = matches[0]!;
  if (top.exact) {
    return { kind: 'exact', session: top.item };
  }
  if (top.score >= 9000 && (matches.length === 1 || matches[1]!.score < 9000)) {
    return { kind: 'unique', session: top.item, matches: [top] };
  }
  if (matches.length === 1) {
    return { kind: 'unique', session: top.item, matches };
  }
  return { kind: 'ambiguous', query, matches };
}

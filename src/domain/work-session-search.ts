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

function scoreSubsequence(haystack: string, needle: string): number {
  if (!needle) return 0;
  if (needle.length > haystack.length) return -1;
  let qi = 0;
  let consecutive = 0;
  let score = 0;
  for (let hi = 0; hi < haystack.length && qi < needle.length; hi += 1) {
    if (haystack[hi] === needle[qi]) {
      qi += 1;
      consecutive += 1;
      score += consecutive * 6;
      if (hi === 0 || /[\s\-_./:()[\]（）]/u.test(haystack[hi - 1]!)) {
        score += 8;
      }
    } else {
      consecutive = 0;
    }
  }
  return qi === needle.length ? score : -1;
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
  const titleLower = candidate.title.toLowerCase();
  const goalLower = candidate.goal?.toLowerCase() ?? '';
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

  // 4. Title exact / prefix / substring
  if (titleLower === q) {
    return { score: 7500 + openBonus, exact: false };
  }
  if (titleLower.startsWith(q)) {
    return { score: 7000 - Math.min(200, titleLower.length - q.length) + openBonus, exact: false };
  }
  const titleIdx = titleLower.indexOf(q);
  if (titleIdx >= 0) {
    return { score: 6000 - Math.min(400, titleIdx * 3) + openBonus, exact: false };
  }

  // 5. Multi-token match
  const tokens = q.split(/\s+/u).filter(Boolean);
  if (tokens.length > 1) {
    const primaryText = `${codeLower} ${codeCompact} ${titleLower}`;
    const fullText = `${primaryText} ${goalLower} ${statusLower} ${styleLower}`;
    const allInPrimary = tokens.every((tok) => {
      const tokCompact = compactNormalized(tok);
      return (
        primaryText.includes(tok) ||
        (tokCompact.length > 0 && codeCompact === tokCompact) ||
        scoreSubsequence(primaryText, tok) >= 0
      );
    });
    if (allInPrimary) {
      const exactTokenHits = tokens.filter((tok) => primaryText.includes(tok)).length;
      return { score: 5000 + exactTokenHits * 80 + openBonus, exact: false };
    }
    const allInFull = tokens.every((tok) => {
      const tokCompact = compactNormalized(tok);
      return (
        fullText.includes(tok) ||
        (tokCompact.length > 0 && codeCompact === tokCompact) ||
        scoreSubsequence(fullText, tok) >= 0
      );
    });
    if (allInFull) {
      const exactTokenHits = tokens.filter((tok) => fullText.includes(tok)).length;
      return { score: 4000 + exactTokenHits * 60 + openBonus, exact: false };
    }
  }

  // 6. Goal substring match
  const goalIdx = goalLower.indexOf(q);
  if (goalIdx >= 0) {
    return { score: 3500 - Math.min(400, goalIdx) + openBonus, exact: false };
  }

  // 7. Subsequence fuzzy match on code + title
  if (qCompact) {
    const codeTitleCompact = compactNormalized(`${codeLower}${titleLower}`);
    const subseq = scoreSubsequence(codeTitleCompact, qCompact);
    if (subseq >= 0) {
      return { score: 2000 + Math.min(500, subseq) + openBonus, exact: false };
    }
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

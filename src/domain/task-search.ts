import type { Task } from './types.js';

export interface TaskSearchCandidate {
  readonly id?: string;
  readonly code: string;
  readonly title: string;
  readonly problem?: string;
  readonly status?: string;
  readonly tier?: string;
}

export interface TaskSearchMatch<T extends TaskSearchCandidate = Task> {
  readonly item: T;
  readonly score: number;
  readonly exact: boolean;
}

export type TaskQueryResolution =
  | { readonly kind: 'exact'; readonly task: Task }
  | { readonly kind: 'unique'; readonly task: Task; readonly matches: readonly TaskSearchMatch<Task>[] }
  | { readonly kind: 'ambiguous'; readonly query: string; readonly matches: readonly TaskSearchMatch<Task>[] }
  | { readonly kind: 'none'; readonly query: string };

function isClosedStatus(status?: string): boolean {
  return status === 'completed' || status === 'cancelled';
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
 * Scores a single task candidate against a user fuzzy search query.
 * Supports exact code/id, compact code (`p2` -> `P-2`), title/problem substring,
 * multi-token CJK/English queries (`host-a 磁盘`), and fuzzy subsequence matching.
 * Returns `null` when the candidate does not match.
 */
export function scoreTaskCandidate(
  candidate: TaskSearchCandidate,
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
  const problemLower = candidate.problem?.toLowerCase() ?? '';
  const statusLower = candidate.status?.toLowerCase() ?? '';
  const tierLower = candidate.tier?.toLowerCase() ?? '';

  const openBonus = isClosedStatus(candidate.status) ? 0 : 40;

  // 1. Exact code or id match
  if (codeLower === q || (idLower && idLower === q)) {
    return { score: 10000, exact: true };
  }

  // 2. Compact code exact match (e.g. `p2` -> `P-2`)
  if (qCompact && codeCompact === qCompact) {
    return { score: 9000 + openBonus, exact: false };
  }

  // 3. Code prefix match (e.g. `p-1` or `p1` matching `P-10`)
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

  // 5. Multi-token match (space-separated tokens, all must match across metadata)
  const tokens = q.split(/\s+/u).filter(Boolean);
  if (tokens.length > 1) {
    const primaryText = `${codeLower} ${codeCompact} ${titleLower}`;
    const fullText = `${primaryText} ${problemLower} ${statusLower} ${tierLower}`;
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

  // 6. Problem substring match
  const probIdx = problemLower.indexOf(q);
  if (probIdx >= 0) {
    return { score: 3500 - Math.min(400, probIdx) + openBonus, exact: false };
  }

  // 7. Subsequence fuzzy match on code + title (e.g. `host-b清理` or `oa2`)
  if (qCompact) {
    const codeTitleCompact = compactNormalized(`${codeLower}${titleLower}`);
    const subseq = scoreSubsequence(codeTitleCompact, qCompact);
    if (subseq >= 0) {
      return { score: 2000 + Math.min(500, subseq) + openBonus, exact: false };
    }
  }

  // 8. Status or tier match (e.g. `paused`, `running`, `complex`)
  if ((statusLower && statusLower.includes(q)) || (tierLower && tierLower.includes(q))) {
    return { score: 1000 + openBonus, exact: false };
  }

  return null;
}

/**
 * Filters and ranks task candidates by fuzzy relevance (open tasks prioritized on ties).
 */
export function searchTaskCandidates<T extends TaskSearchCandidate>(
  candidates: readonly T[],
  rawQuery: string,
): TaskSearchMatch<T>[] {
  const scored: Array<{ readonly match: TaskSearchMatch<T>; readonly order: number }> = [];
  candidates.forEach((item, order) => {
    const res = scoreTaskCandidate(item, rawQuery);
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

/**
 * Resolves a user query against a list of tasks into exact / unique / ambiguous / none.
 */
export function resolveTaskQueryFromList(
  tasks: readonly Task[],
  rawQuery: string,
): TaskQueryResolution {
  const query = rawQuery.trim();
  if (!query) {
    return { kind: 'none', query };
  }
  const matches = searchTaskCandidates(tasks, query);
  if (matches.length === 0) {
    return { kind: 'none', query };
  }
  const top = matches[0]!;
  if (top.exact) {
    return { kind: 'exact', task: top.item };
  }
  // Unique compact code match (e.g. `p2` matching `P-2` even if another task mentions `p2` in problem)
  if (
    top.score >= 9000 &&
    (matches.length === 1 || matches[1]!.score < 9000)
  ) {
    return { kind: 'unique', task: top.item, matches: [top] };
  }
  if (matches.length === 1) {
    return { kind: 'unique', task: top.item, matches };
  }
  return { kind: 'ambiguous', query, matches };
}

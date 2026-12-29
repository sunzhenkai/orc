/**
 * Unified, high-precision fuzzy & multi-token search primitives shared across orc
 * (FuzzyPickerModal, WorkSession search / sidebar, TUI autocomplete, catalog & logs).
 *
 * Design principles:
 * 1. Never greedy left-to-right subsequence: scan all contiguous occurrences first so
 *    exact / leading-word / prefix / exact-word / word-prefix / substring matches always win.
 * 2. Field isolation: each query token matches within an individual weighted field — never
 *    stitching characters across `group + label + description + path`.
 * 3. Disciplined fuzzy matching: non-contiguous matching is restricted to boundary-anchored
 *    acronyms/chunks (word separators, camelCase, alpha<->digit boundaries) with bounded
 *    segment skips, and enabled ONLY on concise primary identifier fields.
 */

export type MatchTier =
  | 'exact'
  | 'leading_word'
  | 'prefix'
  | 'exact_word'
  | 'word_prefix'
  | 'substring'
  | 'compact_substring'
  | 'boundary_acronym';

export interface ScoredTextMatch {
  readonly score: number;
  readonly tier: MatchTier;
}

export interface WeightedSearchField {
  readonly text: string;
  /** Relative importance multiplier (e.g. label=1.0, group=0.72, badge=0.65, description=0.55). */
  readonly weight: number;
  /**
   * Permit boundary-anchored acronym/chunk matches (e.g. `oa2` -> `OAuth2`, `w2f` -> `way2fix`,
   * `cc` -> `claude-code`, `gn` -> `Gemini Neon`). Keep true ONLY on concise primary identifiers.
   */
  readonly allowBoundaryAcronym?: boolean;
}

const WORD_SEP_RE = /[\s\-_./:@()[\]{}<>（）【】·|,;+!?'"`~\\=]/u;
const COMPACT_STRIP_RE = /[-_.\s/:]+/gu;
const ASCII_ALNUM_RE = /^[a-z0-9]+$/u;
const MAX_ACRONYM_QUERY_LEN = 24;
const MAX_ACRONYM_SEGMENTS = 64;
const MAX_ACRONYM_SKIPPED_SEGMENTS = 1;

function isAsciiLower(ch: string): boolean {
  return ch >= 'a' && ch <= 'z';
}

function isAsciiUpper(ch: string): boolean {
  return ch >= 'A' && ch <= 'Z';
}

function isAsciiDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isAsciiLetter(ch: string): boolean {
  return isAsciiLower(ch) || isAsciiUpper(ch);
}

function isAsciiAlnum(ch: string): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch);
}

export function isWordStart(rawText: string, index: number): boolean {
  if (index <= 0) return true;
  if (index >= rawText.length) return false;
  const prev = rawText[index - 1]!;
  const curr = rawText[index]!;
  if (WORD_SEP_RE.test(prev)) return true;
  // CamelCase boundary: `openCode` -> `C`, `DeepSeek` -> `S`
  if (isAsciiLower(prev) && isAsciiUpper(curr)) return true;
  // Acronym-to-word camelCase boundary: `OAuth` -> `A`, `HTMLParser` -> `P`
  if (
    isAsciiUpper(prev) &&
    isAsciiUpper(curr) &&
    index + 1 < rawText.length &&
    isAsciiLower(rawText[index + 1]!)
  ) {
    return true;
  }
  // Alpha <-> Digit boundary: `OAuth2` -> `2`, `way2fix` -> `2` and `f`, `v4` -> `4`
  if ((isAsciiLetter(prev) && isAsciiDigit(curr)) || (isAsciiDigit(prev) && isAsciiLetter(curr))) {
    return true;
  }
  return false;
}

export function isWordEnd(rawText: string, endExclusive: number): boolean {
  if (endExclusive >= rawText.length) return true;
  const next = rawText[endExclusive]!;
  if (WORD_SEP_RE.test(next)) return true;
  return isWordStart(rawText, endExclusive);
}

interface TextSegment {
  readonly start: number;
  readonly end: number;
}

function extractAlnumSegments(rawText: string, textLower: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let i = 0;
  const n = textLower.length;
  while (i < n && segments.length < MAX_ACRONYM_SEGMENTS) {
    if (!isAsciiAlnum(textLower[i]!)) {
      i += 1;
      continue;
    }
    const start = i;
    i += 1;
    while (i < n && isAsciiAlnum(textLower[i]!) && !isWordStart(rawText, i)) {
      i += 1;
    }
    segments.push({ start, end: i });
  }
  return segments;
}

/**
 * Optimal boundary-anchored acronym/chunk matcher (DP, never greedy).
 * Partitions `token` into chunks matching prefixes of ascending alphanumeric word segments,
 * skipping at most `MAX_ACRONYM_SKIPPED_SEGMENTS` intervening segments across the entire match.
 */
function scoreBoundaryAcronym(rawText: string, textLower: string, token: string): number | null {
  const segments = extractAlnumSegments(rawText, textLower);
  if (segments.length < 2) return null;

  const qLen = token.length;
  const segCount = segments.length;

  // Memoize best suffix score for (qi, nextMinSeg, skippedUsed, chunksSoFar)
  // State space is tiny: qLen <= 24, segCount <= 64, skippedUsed <= 1.
  let bestScore = -1;

  const dfs = (
    qi: number,
    prevSeg: number,
    startSeg: number,
    skippedUsed: number,
    chunks: number,
  ): void => {
    if (qi === qLen) {
      if (chunks < 2) return;
      const candidate =
        4200 +
        (startSeg === 0 ? 150 : 0) -
        Math.min(400, startSeg * 40) -
        skippedUsed * 250 -
        Math.min(240, (chunks - 2) * 30);
      if (candidate > bestScore) {
        bestScore = candidate;
      }
      return;
    }

    // Upper bound pruning: even with zero further penalties, cannot beat bestScore
    const upperBound =
      4200 +
      (startSeg === 0 ? 150 : 0) -
      Math.min(400, startSeg * 40) -
      skippedUsed * 250 -
      Math.min(240, Math.max(0, chunks - 1) * 30);
    if (upperBound <= bestScore) return;

    const minSeg = prevSeg + 1;
    const maxSeg = Math.min(segCount - 1, minSeg + (MAX_ACRONYM_SKIPPED_SEGMENTS - skippedUsed));
    const targetCh = token[qi]!;

    for (let si = minSeg; si <= maxSeg; si += 1) {
      const seg = segments[si]!;
      if (textLower[seg.start] !== targetCh) continue;

      const addedSkip = si - minSeg;
      const segLen = seg.end - seg.start;
      const maxMatchLen = Math.min(segLen, qLen - qi);

      // Compute longest prefix of this segment matching token[qi..]
      let matchedLen = 1;
      while (matchedLen < maxMatchLen && textLower[seg.start + matchedLen] === token[qi + matchedLen]) {
        matchedLen += 1;
      }

      // Prefer longer contiguous chunks first for fast branch-and-bound pruning
      for (let len = matchedLen; len >= 1; len -= 1) {
        dfs(qi + len, si, startSeg, skippedUsed + addedSkip, chunks + 1);
      }
    }
  };

  const firstCh = token[0]!;
  for (let s0 = 0; s0 < segCount; s0 += 1) {
    const seg = segments[s0]!;
    if (textLower[seg.start] !== firstCh) continue;

    const segLen = seg.end - seg.start;
    const maxMatchLen = Math.min(segLen, qLen - 1); // Leave >= 1 char for a subsequent segment
    let matchedLen = 1;
    while (matchedLen < maxMatchLen && textLower[seg.start + matchedLen] === token[matchedLen]) {
      matchedLen += 1;
    }

    for (let len = matchedLen; len >= 1; len -= 1) {
      dfs(len, s0, s0, 0, 1);
    }
  }

  return bestScore >= 0 ? Math.max(3200, Math.min(4400, bestScore)) : null;
}

/**
 * Scores a single search token against a single text field.
 * Returns `null` when no high-precision match exists.
 */
export function scoreTextToken(
  rawText: string,
  rawToken: string,
  options?: { readonly allowBoundaryAcronym?: boolean },
): ScoredTextMatch | null {
  const token = rawToken.trim().toLowerCase();
  if (!token || !rawText) return null;
  const textLower = rawText.toLowerCase();

  // Tier 1: Exact whole-field match
  if (textLower === token) {
    return { score: 10000, tier: 'exact' };
  }

  // Only apply ASCII word-boundary promotion for ASCII alphanumeric tokens.
  // CJK words are not space-delimited, so a space before a CJK substring must not
  // artificially create a +1200 tier gap over an embedded CJK substring.
  const asciiStart = isAsciiAlnum(token[0]!);
  const asciiEnd = isAsciiAlnum(token[token.length - 1]!);

  // Tiers 2-5: Scan ALL contiguous substring occurrences (never greedy left-to-right).
  let bestContiguous: ScoredTextMatch | null = null;
  let searchFrom = 0;
  while (searchFrom <= textLower.length - token.length) {
    const idx = textLower.indexOf(token, searchFrom);
    if (idx === -1) break;
    searchFrom = idx + 1;

    const atStart = idx === 0;
    const wordStart = asciiStart && isWordStart(rawText, idx);
    const wordEnd = asciiEnd && isWordEnd(rawText, idx + token.length);

    let candidate: ScoredTextMatch;
    if (atStart && wordEnd) {
      candidate = {
        score: 9200 - Math.min(200, rawText.length - token.length),
        tier: 'leading_word',
      };
    } else if (atStart) {
      candidate = {
        score: 8600 - Math.min(200, rawText.length - token.length),
        tier: 'prefix',
      };
    } else if (wordStart && wordEnd) {
      candidate = {
        score: 8200 - Math.min(300, idx * 2),
        tier: 'exact_word',
      };
    } else if (wordStart) {
      candidate = {
        score: 7400 - Math.min(300, idx * 2),
        tier: 'word_prefix',
      };
    } else {
      candidate = {
        score: 6200 - Math.min(400, idx * 2),
        tier: 'substring',
      };
    }

    if (!bestContiguous || candidate.score > bestContiguous.score) {
      bestContiguous = candidate;
    }
  }
  if (bestContiguous) {
    return bestContiguous;
  }

  // Tier 5.5: Compact separator-stripped substring match
  // Matches `gpt4o` -> `gpt-4o`, `s35` -> `S-35`, `v41` -> `v4.1`, `55` -> `5.5`/`5-5`.
  const compactToken = token.replace(COMPACT_STRIP_RE, '');
  if (compactToken.length >= 2) {
    let compactText = '';
    const origIndexMap: number[] = [];
    for (let i = 0; i < textLower.length; i += 1) {
      const ch = textLower[i]!;
      if (ch === '-' || ch === '_' || ch === '.' || ch === '/' || ch === ':' || /\s/u.test(ch)) {
        continue;
      }
      compactText += ch;
      origIndexMap.push(i);
    }

    let bestCompact: ScoredTextMatch | null = null;
    let cFrom = 0;
    while (cFrom <= compactText.length - compactToken.length) {
      const cIdx = compactText.indexOf(compactToken, cFrom);
      if (cIdx === -1) break;
      cFrom = cIdx + 1;

      const origStart = origIndexMap[cIdx]!;
      const origEnd = origIndexMap[cIdx + compactToken.length - 1]! + 1;
      const wordStart = asciiStart && isWordStart(rawText, origStart);
      const wordEnd = asciiEnd && isWordEnd(rawText, origEnd);
      const score =
        5500 +
        (origStart === 0 ? 300 : wordStart ? 200 : 0) +
        (wordEnd ? 100 : 0) -
        Math.min(200, origStart);
      if (!bestCompact || score > bestCompact.score) {
        bestCompact = { score, tier: 'compact_substring' };
      }
    }
    if (bestCompact) {
      return bestCompact;
    }
  }

  // Tier 6: Disciplined boundary-anchored acronym/chunk match (primary fields only)
  if (
    options?.allowBoundaryAcronym &&
    token.length >= 2 &&
    token.length <= MAX_ACRONYM_QUERY_LEN &&
    ASCII_ALNUM_RE.test(token)
  ) {
    const acronymScore = scoreBoundaryAcronym(rawText, textLower, token);
    if (acronymScore !== null) {
      return { score: acronymScore, tier: 'boundary_acronym' };
    }
  }

  return null;
}

/**
 * Scores an item represented as weighted fields against a single- or multi-token query.
 * Every whitespace-separated token must match at least one field; tokens are never
 * matched by stitching characters across separate fields.
 */
export function scoreWeightedFields(
  fields: readonly WeightedSearchField[],
  rawQuery: string,
): number | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return 0;

  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return 0;

  let tokenScoreSum = 0;
  for (const token of tokens) {
    let bestTokenWeighted = -1;
    let corroboratingHits = 0;

    for (const field of fields) {
      if (!field.text) continue;
      const match = scoreTextToken(field.text, token, {
        allowBoundaryAcronym: Boolean(field.allowBoundaryAcronym),
      });
      if (!match) continue;
      const weighted = match.score * field.weight;
      if (weighted > bestTokenWeighted) {
        if (bestTokenWeighted >= 0) corroboratingHits += 1;
        bestTokenWeighted = weighted;
      } else {
        corroboratingHits += 1;
      }
    }

    if (bestTokenWeighted < 0) {
      return null;
    }
    tokenScoreSum += bestTokenWeighted + Math.min(2, corroboratingHits) * 25;
  }

  let total = tokenScoreSum / tokens.length;

  // Reward verbatim multi-word phrase matches inside a single field
  if (tokens.length > 1) {
    const normalizedPhrase = tokens.join(' ');
    let bestPhraseBonus = 0;
    for (const field of fields) {
      if (!field.text) continue;
      const phraseMatch = scoreTextToken(field.text, normalizedPhrase, {
        allowBoundaryAcronym: false,
      });
      if (!phraseMatch) continue;
      const bonus = phraseMatch.score * field.weight * 0.25;
      if (bonus > bestPhraseBonus) {
        bestPhraseBonus = bonus;
      }
    }
    total += bestPhraseBonus;
  }

  return Math.round(total);
}

/**
 * Filters and ranks items by weighted field match quality (highest score first,
 * preserving original order on ties).
 */
export function filterByWeightedFields<T>(
  items: readonly T[],
  rawQuery: string,
  getFields: (item: T) => readonly WeightedSearchField[],
): T[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return [...items];
  }

  const scored: Array<{ readonly item: T; readonly score: number; readonly order: number }> = [];
  items.forEach((item, order) => {
    const score = scoreWeightedFields(getFields(item), trimmed);
    if (score !== null) {
      scored.push({ item, score, order });
    }
  });

  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.map((entry) => entry.item);
}

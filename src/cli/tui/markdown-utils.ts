const WORD_LIKE_RE = /[\p{L}\p{N}]/u;
const PUNCT_OR_SYMBOL_RE = /[\p{P}\p{S}]/u;
const WHITESPACE_RE = /\s/u;

interface CodeSpanRange {
  readonly start: number;
  readonly end: number;
}

function collectInlineCodeSpans(line: string): CodeSpanRange[] {
  const spans: CodeSpanRange[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === '`') {
      ticks += 1;
    }
    const contentStart = i + ticks;
    let j = contentStart;
    let foundEnd = -1;
    while (j < line.length) {
      if (line[j] === '`') {
        let closeTicks = 0;
        while (j + closeTicks < line.length && line[j + closeTicks] === '`') {
          closeTicks += 1;
        }
        if (closeTicks === ticks) {
          foundEnd = j + closeTicks;
          break;
        }
        j += closeTicks;
        continue;
      }
      j += 1;
    }
    if (foundEnd > 0) {
      spans.push({ start: i, end: foundEnd });
      i = foundEnd;
    } else {
      i = contentStart;
    }
  }
  return spans;
}

function isInsideCodeSpan(pos: number, spans: readonly CodeSpanRange[]): boolean {
  for (const s of spans) {
    if (pos >= s.start && pos < s.end) return true;
    if (pos < s.start) return false;
  }
  return false;
}

function normalizeStrongDelimitersOnLine(line: string): string {
  if (!line.includes('**')) return line;

  const codeSpans = collectInlineCodeSpans(line);
  const starPositions: number[] = [];
  let i = 0;
  while (i < line.length - 1) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] === '*' && line[i + 1] === '*' && !isInsideCodeSpan(i, codeSpans)) {
      // Skip 3+ star runs (e.g. ***bold italic*** or horizontal rules ***)
      const prevStar = i > 0 && line[i - 1] === '*';
      const nextStar = i + 2 < line.length && line[i + 2] === '*';
      if (!prevStar && !nextStar) {
        starPositions.push(i);
        i += 2;
        continue;
      }
      while (i < line.length && line[i] === '*') i += 1;
      continue;
    }
    i += 1;
  }

  if (starPositions.length < 2) return line;

  const insertSpaceBefore = new Set<number>();
  let idx = 0;
  while (idx + 1 < starPositions.length) {
    const openPos = starPositions[idx]!;
    const closePos = starPositions[idx + 1]!;
    const inner = line.slice(openPos + 2, closePos);
    if (!inner) {
      idx += 1;
      continue;
    }
    const firstInner = Array.from(inner)[0]!;
    const lastInner = Array.from(inner).at(-1)!;
    if (WHITESPACE_RE.test(firstInner) || WHITESPACE_RE.test(lastInner)) {
      idx += 1;
      continue;
    }

    const prevChar = openPos > 0 ? Array.from(line.slice(0, openPos)).at(-1) : undefined;
    const nextChar = closePos + 2 < line.length ? Array.from(line.slice(closePos + 2))[0] : undefined;

    // CommonMark §6.2 left-flanking failure: word/CJK char + ** + punctuation (e.g. 推进**「T1」**)
    if (prevChar && WORD_LIKE_RE.test(prevChar) && PUNCT_OR_SYMBOL_RE.test(firstInner)) {
      insertSpaceBefore.add(openPos);
    }
    // CommonMark §6.2 right-flanking failure: punctuation + ** + word/CJK char (e.g. **结论：**内容 / **「T1」**方案)
    if (nextChar && PUNCT_OR_SYMBOL_RE.test(lastInner) && WORD_LIKE_RE.test(nextChar)) {
      insertSpaceBefore.add(closePos + 2);
    }

    idx += 2;
  }

  if (insertSpaceBefore.size === 0) return line;

  const positions = [...insertSpaceBefore].sort((a, b) => a - b);
  let out = '';
  let cursor = 0;
  for (const pos of positions) {
    out += line.slice(cursor, pos) + ' ';
    cursor = pos;
  }
  out += line.slice(cursor);
  return out;
}

const FILE_LINK_RE = /(!?)\[([^\]\n]+)\]\((file:\/\/[^)\s]+)\)/gu;

function simplifyFileLinksOnLine(line: string): string {
  if (!line.includes('](file://')) return line;
  const codeSpans = collectInlineCodeSpans(line);
  return line.replace(
    FILE_LINK_RE,
    (full: string, bang: string, rawLabel: string, url: string, offset: number) => {
      if (bang || isInsideCodeSpan(offset, codeSpans)) {
        return full;
      }
      const label = rawLabel.trim();
      if (!label) return full;
      const anchorMatch = /#(L\d+(?:-L?\d+)?)$/iu.exec(url);
      if (anchorMatch?.[1]) {
        const anchor = anchorMatch[1];
        const digits = anchor.replace(/^L/iu, '').replace(/-L/iu, '-');
        if (!label.includes('#L') && !label.includes(`:${digits}`)) {
          if (label.startsWith('`') && label.endsWith('`') && label.length >= 2) {
            return `\`${label.slice(1, -1)}#${anchor}\``;
          }
          return `${label}#${anchor}`;
        }
      }
      return label;
    },
  );
}

/**
 * Preprocesses Markdown before handing it to `pi-tui`'s CommonMark `Markdown` renderer:
 * 1. Simplifies noisy local `[label](file:///...)` links (outside code spans/blocks) to clean
 *    readable labels (preserving `#L...` line anchors when present).
 * 2. Inserts spaces around CJK + fullwidth punctuation adjacent to `**bold**` so CommonMark
 *    left/right-flanking delimiter rules succeed instead of leaking raw `**`.
 * Fenced code blocks and inline backtick code spans are preserved untouched.
 */
export function normalizeMarkdownForTerminal(markdown: string): string {
  if (!markdown || (!markdown.includes('**') && !markdown.includes('](file://'))) return markdown;

  const lines = markdown.split('\n');
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  const out = lines.map((line) => {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const char = marker[0] as '`' | '~';
      if (!activeFenceChar) {
        activeFenceChar = char;
        activeFenceLen = marker.length;
        return line;
      }
      if (activeFenceChar === char && marker.length >= activeFenceLen && /^\s{0,3}(?:`{3,}|~{3,})\s*$/u.test(line)) {
        activeFenceChar = null;
        activeFenceLen = 0;
        return line;
      }
    }
    if (activeFenceChar) {
      return line;
    }
    return normalizeStrongDelimitersOnLine(simplifyFileLinksOnLine(line));
  });

  return out.join('\n');
}

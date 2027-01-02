import { Markdown, visibleWidth, wrapTextWithAnsi, type MarkdownTheme } from '@mariozechner/pi-tui';
import {
  isContextualQuickAction,
  isGenericFollowUpBoilerplate,
  isPlaceholderSummaryText,
} from '../../app/session-handoff-service.js';
import {
  extractDeliverablesFromText,
  extractUsageBulletsFromText,
  isNoiseArtifact,
  mergeDeliverables,
  sanitizeArtifacts,
  splitTopLevelArtifactList,
} from '../../domain/handoff-content.js';
import type {
  HandoffDistillDeliverable,
  SessionHandoffOutcome,
  SessionHandoffSummarySource,
  SessionQuickAction,
  StructuredHandoffSummary,
  WorkSessionStatus,
} from '../../domain/types.js';
import { normalizeMarkdownForTerminal } from './markdown-utils.js';
import { hasMessageKey, t } from '../../i18n/index.js';
import { buildMarkdownTheme, palette, sanitizeInlineText } from './theme.js';

export interface InboxPendingApprovalInfo {
  readonly requestId: string;
  readonly toolName: string;
  readonly dangerCategory?: string;
  readonly dangerReason?: string;
  readonly targetSummary: string;
  readonly taskKey?: string;
  readonly expiresAtMs?: number;
  readonly isLive: boolean;
}

type SummarySectionKind =
  | 'conclusion'
  | 'deliverables'
  | 'dispositions'
  | 'outputs'
  | 'usage'
  | 'nextStep'
  | 'artifacts';

interface ParsedSection {
  readonly kind: SummarySectionKind;
  readonly lines: string[];
}

export interface ParsedDispositionCard {
  readonly targetName?: string;
  readonly targetMeta?: string;
  readonly tag?: string;
  readonly action: string;
  readonly reason?: string;
}

const SECTION_HEADER_RE =
  /^\s*(?:\*\*(结论|交付产物|交付物|处置方案|关键产出|Usage|使用方式|使用方法|使用说明|用法|需关注与下一步|产物|Conclusion|Deliverables?|Dispositions?|Key Outputs?|Next(?: Steps?)?|Pending Confirmation|Artifacts?)\*\*\s*[:：]\s*(.*)|#{1,4}\s+(结论|交付产物|交付物|处置方案|关键产出|Usage|使用方式|使用方法|使用说明|用法|需关注与下一步|产物|Conclusion|Deliverables?|Dispositions?|Key Outputs?|Next(?: Steps?)?|Pending Confirmation|Artifacts?)\s*[:：]?\s*$|(结论|交付产物|交付物|处置方案|关键产出|Usage|使用方式|使用方法|使用说明|用法|需关注与下一步|产物|Conclusion|Deliverables?|Dispositions?|Key Outputs?|Next(?: Steps?)?|Pending Confirmation|Artifacts?)\s*[:：]\s*(.*))$/iu;

const BULLET_LINE_RE = /^\s*[-*•]\s+(.+)$/u;

const INLINE_PLAN_SPLIT_RE =
  /^(.*?)[\s]*[；;。]\s*(处置方案|处理方案|方案二选一|方案三选一|方案可选|方案|建议方案|建议操作|建议动作|建议处理|建议处置|处理建议|处置建议|建议)\s*[:：]\s*(.+)$/u;

const EXPLICIT_REASON_SPLIT_RE = /^(.*?)\s*(?:—|--)\s*(?:依据|原因|Reason)\s*[:：]\s*(.+)$/iu;

const DISPOSITION_TAG_PREFIX_RE = /^(?:\[([^\]\n]{1,20})\]|【([^】\n]{1,20})】)\s*[:：]?\s*(.*)$/u;

const CIRCLED_CHOICE_RE = /([①②③④⑤⑥⑦⑧⑨⑩])/gu;

function isNoColorMode(): boolean {
  return Boolean(process.env['NO_COLOR']) || process.env['TERM'] === 'dumb';
}

/**
 * Formats an OSC 8 terminal hyperlink wrapping visible text (defaulting to the full URL so
 * users always see the complete URL while OSC 8 terminals make it directly clickable).
 * Falls back to plain text under `NO_COLOR` or `TERM=dumb`.
 */
export function formatOsc8Hyperlink(url: string, visibleText = url): string {
  const cleanUrl = url.trim();
  if (!cleanUrl || isNoColorMode()) {
    return visibleText;
  }
  return `\x1b]8;;${cleanUrl}\x07${palette.info(visibleText)}\x1b]8;;\x07`;
}

function wrapUrlWithPerLineOsc8(
  url: string,
  firstPrefix: string,
  contPrefix: string,
  width: number,
): string[] {
  const cleanUrl = url.trim();
  const prefixW = visibleWidth(firstPrefix);
  const contW = visibleWidth(contPrefix);
  const avail = Math.max(12, width - Math.max(prefixW, contW));
  const chunks: string[] = [];
  for (let i = 0; i < cleanUrl.length; i += avail) {
    chunks.push(cleanUrl.slice(i, i + avail));
  }
  if (chunks.length === 0) return [];
  return chunks.map((chunk, idx) => {
    const prefix = idx === 0 ? firstPrefix : contPrefix;
    return `${prefix}${formatOsc8Hyperlink(cleanUrl, chunk)}`;
  });
}

function renderDeliverableItemLines(item: HandoffDistillDeliverable, width: number): string[] {
  const label = item.label.trim() || item.url;
  const detail = item.detail?.trim();
  const url = item.url.trim();
  const detailSuffix = detail ? ` ${palette.muted(`(${detail})`)}` : '';
  const leadPrefix = `  ${palette.info('▸')} `;
  const styledLabel = `${palette.bold(palette.brightInk(label))}${detailSuffix}`;

  // Place label + full visible URL on one line when it fits comfortably; otherwise stack cleanly
  const singleLinePrefix = `${leadPrefix}${styledLabel}  `;
  if (visibleWidth(singleLinePrefix) + visibleWidth(url) <= width) {
    return [`${singleLinePrefix}${formatOsc8Hyperlink(url, url)}`];
  }

  const out: string[] = [];
  out.push(...wrapPrefixedLines(leadPrefix, '    ', styledLabel, width));
  out.push(...wrapUrlWithPerLineOsc8(url, '    ', '    ', width));
  return out;
}

/**
 * Splits dense inline multi-step lists inside `Next / Pending Confirmation` (e.g.
 * `① ... ② ... ③ ...` or `1) ... 2) ... 3) ...` / `(1) ... (2) ...` / `1. ... 2. ...`)
 * into an optional lead sentence followed by clean indented step lines.
 */
export function splitInlineMultiStepText(text: string): {
  readonly lead?: string;
  readonly steps: readonly string[];
} | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n')) return null;

  // 1. Inline circled numerals: ① ... ② ... (require at least 2 distinct circled markers)
  const circledMatches: Array<{ readonly marker: string; readonly index: number }> = [];
  const circledRe = /[①②③④⑤⑥⑦⑧⑨⑩]/gu;
  let cm: RegExpExecArray | null;
  while ((cm = circledRe.exec(trimmed)) !== null) {
    circledMatches.push({ marker: cm[0]!, index: cm.index });
  }
  if (circledMatches.length >= 2) {
    // Reject range expressions like `第 ① 至 ⑤ 项` where consecutive markers have <= 3 chars between them
    const validMarkers = circledMatches.filter((m, idx) => {
      const next = circledMatches[idx + 1];
      if (!next) return true;
      const between = trimmed.slice(m.index + m.marker.length, next.index).trim();
      return between.length >= 3 && !/^(?:至|到|~|-|—|–|和|与)$/u.test(between);
    });
    if (validMarkers.length >= 2 && validMarkers.length === circledMatches.length) {
      const lead = trimmed
        .slice(0, validMarkers[0]!.index)
        .replace(/[\s,，;；]+$/u, '')
        .trim();
      const steps: string[] = [];
      for (let i = 0; i < validMarkers.length; i += 1) {
        const cur = validMarkers[i]!;
        const end = i + 1 < validMarkers.length ? validMarkers[i + 1]!.index : trimmed.length;
        const body = trimmed
          .slice(cur.index + cur.marker.length, end)
          .replace(/^[、.．:：\s]+/u, '')
          .replace(/[;；,，、\s]+$/u, '')
          .trim();
        if (body) {
          steps.push(`${cur.marker} ${body}`);
        }
      }
      if (steps.length >= 2) {
        return { ...(lead ? { lead } : {}), steps };
      }
    }
  }

  // 2. Inline sequential numbered steps: `1) ... 2) ...`, `(1) ... (2) ...`, `1. ... 2. ...`
  const numRe = /(?<![\dA-Za-z_./])(?:\((\d)\)|（(\d)）|(\d)[)）]|(\d)\.(?=\s+[^\d]))/gu;
  const numMatches: Array<{
    readonly num: number;
    readonly token: string;
    readonly index: number;
    readonly end: number;
  }> = [];
  let nm: RegExpExecArray | null;
  while ((nm = numRe.exec(trimmed)) !== null) {
    const rawNum = nm[1] ?? nm[2] ?? nm[3] ?? nm[4];
    if (!rawNum) continue;
    const num = Number.parseInt(rawNum, 10);
    if (num < 1 || num > 9) continue;
    numMatches.push({
      num,
      token: nm[0]!,
      index: nm.index,
      end: nm.index + nm[0]!.length,
    });
  }
  const firstOneIdx = numMatches.findIndex((m) => m.num === 1);
  if (firstOneIdx >= 0) {
    const seq = [numMatches[firstOneIdx]!];
    let expected = 2;
    for (let i = firstOneIdx + 1; i < numMatches.length; i += 1) {
      if (numMatches[i]!.num === expected) {
        seq.push(numMatches[i]!);
        expected += 1;
      }
    }
    if (seq.length >= 2) {
      const lead = trimmed
        .slice(0, seq[0]!.index)
        .replace(/[\s,，;；]+$/u, '')
        .trim();
      const steps: string[] = [];
      for (let i = 0; i < seq.length; i += 1) {
        const cur = seq[i]!;
        const end = i + 1 < seq.length ? seq[i + 1]!.index : trimmed.length;
        const body = trimmed
          .slice(cur.end, end)
          .replace(/^[\s:：、]+/u, '')
          .replace(/[;；,，、\s]+$/u, '')
          .trim();
        if (body.length >= 2) {
          steps.push(`${cur.token} ${body}`);
        }
      }
      if (steps.length >= 2) {
        return { ...(lead ? { lead } : {}), steps };
      }
    }
  }

  return null;
}

function countBulletOrContentItems(rawLines: readonly string[], fallbackText: string): number {
  const { bullets, nonBullets } = collectBulletItems(rawLines);
  const validBullets = bullets.filter((b) => !isPlaceholderSummaryText(b));
  if (validBullets.length > 0) return validBullets.length;
  const nonEmpty = nonBullets
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !isPlaceholderSummaryText(l));
  if (nonEmpty.length > 0) return nonEmpty.length;
  return fallbackText.trim() ? 1 : 0;
}

function countArtifactEntries(
  rawArtifactLines: readonly string[],
  unmentionedArtifacts: readonly string[],
): number {
  if (rawArtifactLines.length > 0) {
    let count = 0;
    for (const rawLine of rawArtifactLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const bulletMatch = BULLET_LINE_RE.exec(rawLine);
      if (bulletMatch?.[1]) {
        if (!isNoiseArtifact(bulletMatch[1]) && !isPlaceholderSummaryText(bulletMatch[1])) {
          count += 1;
        }
      } else {
        count += sanitizeArtifacts(splitTopLevelArtifactList(trimmed)).length;
      }
    }
    if (count > 0) return count;
  }
  return unmentionedArtifacts.length;
}

export function buildInboxMarkdownTheme(): MarkdownTheme {
  return {
    ...buildMarkdownTheme(),
    heading: (t) => palette.bold(palette.chat(t)),
  };
}

function mapSectionName(name: string): SummarySectionKind {
  const lower = name.trim().toLowerCase();
  if (lower === '结论' || lower === 'conclusion') return 'conclusion';
  if (lower === '交付产物' || lower === '交付物' || lower.startsWith('deliverable')) {
    return 'deliverables';
  }
  if (lower === '处置方案' || lower.startsWith('disposition')) return 'dispositions';
  if (
    lower === 'usage' ||
    lower === '使用方式' ||
    lower === '使用方法' ||
    lower === '使用说明' ||
    lower === '用法'
  ) {
    return 'usage';
  }
  if (lower === '关键产出' || lower.startsWith('key output')) return 'outputs';
  if (lower === '需关注与下一步' || lower.startsWith('next') || lower.startsWith('pending')) {
    return 'nextStep';
  }
  return 'artifacts';
}

function parseSummarySections(markdown: string): {
  readonly preamble: string[];
  readonly sections: ParsedSection[];
} {
  const lines = markdown.replace(/\r\n/gu, '\n').split('\n');
  const preamble: string[] = [];
  const sections: ParsedSection[] = [];
  let current: ParsedSection | undefined;
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const char = marker[0] as '`' | '~';
      if (!activeFenceChar) {
        activeFenceChar = char;
        activeFenceLen = marker.length;
      } else if (
        activeFenceChar === char &&
        marker.length >= activeFenceLen &&
        /^\s{0,3}(?:`{3,}|~{3,})\s*$/u.test(line)
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
    }

    if (!activeFenceChar) {
      const headerMatch = SECTION_HEADER_RE.exec(line);
      if (headerMatch) {
        const rawName = (headerMatch[1] ?? headerMatch[3] ?? headerMatch[4] ?? '').trim();
        const inlineRest = (headerMatch[2] ?? headerMatch[5] ?? '').trim();
        const kind = mapSectionName(rawName);
        current = { kind, lines: inlineRest ? [inlineRest] : [] };
        sections.push(current);
        continue;
      }
    }

    if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }

  return { preamble, sections };
}

function splitTargetAndMeta(rawTarget: string): {
  readonly targetName: string;
  readonly targetMeta?: string;
} {
  const clean = rawTarget
    .trim()
    .replace(/^\*\*(.+)\*\*$/u, '$1')
    .replace(/^`(.+)`$/u, '$1')
    .trim();
  const metaMatch = /^(.+?)\s*([（(][^()（）]+[)）])$/u.exec(clean);
  if (metaMatch?.[1] && metaMatch[2]) {
    return {
      targetName: metaMatch[1].trim(),
      targetMeta: metaMatch[2].trim(),
    };
  }
  return { targetName: clean };
}

function findTopLevelColon(text: string): number {
  let depth = 0;
  let inCode = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '`') {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
      depth += 1;
      continue;
    }
    if ((ch === ')' || ch === '）' || ch === ']' || ch === '】') && depth > 0) {
      depth -= 1;
      continue;
    }
    if (depth === 0 && (ch === '：' || ch === ':')) {
      // Skip URL schemes (http://) or timestamps (00:59)
      if (ch === ':') {
        const prev = i > 0 ? text[i - 1] ?? '' : '';
        const next = text[i + 1] ?? '';
        const next2 = text[i + 2] ?? '';
        if (next === '/' && next2 === '/') continue;
        if (/\d/u.test(prev) && /\d/u.test(next)) continue;
      }
      return i;
    }
  }
  return -1;
}

function inferTagFromLegacyPlan(planLabel: string, action: string): string | undefined {
  if (/二选一|三选一|选一/u.test(planLabel) || (action.includes('①') && action.includes('②'))) {
    return '待二选一';
  }
  if (/推荐/u.test(planLabel) || /推荐/u.test(action.slice(0, 16))) {
    return '推荐';
  }
  const hasDiscard = /(?:直接\s*rm\b|直接丢弃|git\s+checkout\s+--|丢弃|删除)/iu.test(action);
  const hasKeep = /(?:保留|提交|推送|commit|push|git\s+stash)/iu.test(action);
  if (hasDiscard && hasKeep) {
    return '待二选一';
  }
  if (hasDiscard) {
    return '建议丢弃';
  }
  if (/清理|prune|clean/iu.test(action) && !hasKeep) {
    return '建议清理';
  }
  if (hasKeep) {
    return /提交|推送|commit|push/iu.test(action) ? '建议保留提交' : '建议保留';
  }
  return undefined;
}

/**
 * Parses a structured disposition bullet emitted by `formatStructuredMarkdown`:
 * `- **target (meta)** [tag]：action — 依据：reason`
 * or `- [tag] action — 依据：reason`
 */
export function parseStructuredDispositionBullet(rawBullet: string): ParsedDispositionCard {
  const trimmed = rawBullet.trim();
  let head = trimmed;
  let reason: string | undefined;

  const reasonMatch = EXPLICIT_REASON_SPLIT_RE.exec(trimmed);
  if (reasonMatch?.[1] && reasonMatch[2]) {
    head = reasonMatch[1].trim();
    reason = reasonMatch[2].trim();
  }

  // Case 1: Leading `**target** [tag]?：action`
  const boldTargetMatch =
    /^\*\*([^*]+)\*\*\s*(?:\[([^\]\n]{1,20})\]|【([^】\n]{1,20})】)?\s*[:：]\s*(.+)$/u.exec(head);
  if (boldTargetMatch?.[1] && boldTargetMatch[4]) {
    const { targetName, targetMeta } = splitTargetAndMeta(boldTargetMatch[1]);
    const tag = (boldTargetMatch[2] ?? boldTargetMatch[3])?.trim();
    return {
      targetName,
      ...(targetMeta ? { targetMeta } : {}),
      ...(tag ? { tag } : {}),
      action: boldTargetMatch[4].trim(),
      ...(reason ? { reason } : {}),
    };
  }

  // Case 2: Leading `[tag] action` without a separate target
  const leadingTagMatch = DISPOSITION_TAG_PREFIX_RE.exec(head);
  if (leadingTagMatch?.[3]) {
    const tag = (leadingTagMatch[1] ?? leadingTagMatch[2])?.trim();
    return {
      ...(tag ? { tag } : {}),
      action: leadingTagMatch[3].trim(),
      ...(reason ? { reason } : {}),
    };
  }

  // Case 3: Plain `target [tag]?：action` (only when prefix before colon is short enough to be a target)
  const colonIdx = findTopLevelColon(head);
  if (colonIdx > 0 && colonIdx <= 64) {
    const left = head.slice(0, colonIdx).trim();
    const right = head.slice(colonIdx + 1).trim();
    if (left && right) {
      const tagTailMatch = /^(.*?)\s*(?:\[([^\]\n]{1,20})\]|【([^】\n]{1,20})】)$/u.exec(left);
      const rawTarget = (tagTailMatch?.[1] ?? left).trim();
      const tag = (tagTailMatch?.[2] ?? tagTailMatch?.[3])?.trim();
      const { targetName, targetMeta } = splitTargetAndMeta(rawTarget);
      return {
        targetName,
        ...(targetMeta ? { targetMeta } : {}),
        ...(tag ? { tag } : {}),
        action: right,
        ...(reason ? { reason } : {}),
      };
    }
  }

  return {
    action: head,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Extracts a scannable disposition card from a legacy `关键产出` bullet that embeds an
 * inline action clause such as `；方案：...`, `；方案二选一：...`, or `；建议：...`.
 * Returns `null` for plain factual bullets so they remain untouched in `关键产出`.
 */
export function tryExtractLegacyDispositionBullet(rawBullet: string): ParsedDispositionCard | null {
  const m = INLINE_PLAN_SPLIT_RE.exec(rawBullet.trim());
  if (!m?.[1] || !m[2] || !m[3]) return null;

  const beforePlan = m[1].trim();
  const planLabel = m[2].trim();
  const action = m[3].trim();
  if (!action) return null;

  const tag = inferTagFromLegacyPlan(planLabel, action);
  const colonIdx = findTopLevelColon(beforePlan);
  if (colonIdx > 0 && colonIdx <= 68) {
    const rawTarget = beforePlan.slice(0, colonIdx).trim();
    const detail = beforePlan.slice(colonIdx + 1).trim();
    const { targetName, targetMeta } = splitTargetAndMeta(rawTarget);
    return {
      targetName,
      ...(targetMeta ? { targetMeta } : {}),
      ...(tag ? { tag } : {}),
      action,
      ...(detail ? { reason: detail } : {}),
    };
  }

  return {
    ...(tag ? { tag } : {}),
    action,
    ...(beforePlan ? { reason: beforePlan } : {}),
  };
}

function styleDispositionBadge(tag: string): string {
  const clean = tag.trim();
  if (!clean) return '';
  if (Boolean(process.env['NO_COLOR']) || process.env['TERM'] === 'dumb') {
    return `[${clean}]`;
  }
  if (/二选一|三选一|待确认|待拍板|待定|需确认|decide/iu.test(clean)) {
    return palette.amberPill(` ${clean} `);
  }
  if (/推荐|建议保留|保留|提交|推送|建议执行|安全|recommend|keep/iu.test(clean)) {
    return palette.emeraldPill(` ${clean} `);
  }
  if (/风险|禁止|勿|阻塞|失败|warn|risk|danger/iu.test(clean)) {
    return palette.dangerPill(` ${clean} `);
  }
  if (/丢弃|删除|清理|回滚|重置|discard|drop|clean/iu.test(clean)) {
    return palette.surfacePill(` ${clean} `);
  }
  return palette.activePill(` ${clean} `);
}

function styleInlineFormattedText(
  text: string,
  baseColor: (s: string) => string,
  options?: { readonly highlightChoices?: boolean },
): string {
  const normalized = normalizeMarkdownForTerminal(text);
  // Split inline code spans first so code never gets bold/choice formatting inside
  const parts = normalized.split(/(`[^`\n]+`)/gu);
  return parts
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return palette.code(part.slice(1, -1));
      }
      // Render **bold** spans without leaving raw `**`
      const boldParts = part.split(/(\*\*[^*\n]+\*\*)/gu);
      return boldParts
        .map((seg) => {
          if (seg.startsWith('**') && seg.endsWith('**') && seg.length > 4) {
            return palette.bold(palette.brightInk(seg.slice(2, -2)));
          }
          if (options?.highlightChoices) {
            return seg
              .split(CIRCLED_CHOICE_RE)
              .map((chunk, idx) =>
                idx % 2 === 1 ? palette.bold(palette.task(chunk)) : baseColor(chunk),
              )
              .join('');
          }
          return baseColor(seg);
        })
        .join('');
    })
    .join('');
}

function wrapPrefixedLines(
  firstPrefix: string,
  contPrefix: string,
  styledContent: string,
  width: number,
): string[] {
  const prefixW = visibleWidth(firstPrefix);
  const contW = visibleWidth(contPrefix);
  const avail = Math.max(8, width - Math.max(prefixW, contW));
  const rawLines = styledContent.replace(/\r\n/gu, '\n').split('\n');
  const out: string[] = [];
  for (let r = 0; r < rawLines.length; r += 1) {
    const wrapped = wrapTextWithAnsi(rawLines[r]!, avail);
    if (wrapped.length === 0) {
      out.push(out.length === 0 ? firstPrefix.trimEnd() : '');
      continue;
    }
    for (const line of wrapped) {
      out.push(`${out.length === 0 ? firstPrefix : contPrefix}${line}`);
    }
  }
  return out;
}

function renderMarkdownBlock(
  markdown: string,
  width: number,
  indentSpaces: number,
  mdTheme: MarkdownTheme,
): string[] {
  const trimmed = markdown.trim();
  if (!trimmed) return [];
  const indent = ' '.repeat(indentSpaces);
  const contentWidth = Math.max(12, width - indentSpaces);
  const normalized = normalizeMarkdownForTerminal(trimmed);
  const md = new Markdown(normalized, 0, 0, mdTheme, { color: palette.ink });
  const raw = md.render(contentWidth);
  while (raw.length > 0 && visibleWidth(raw[raw.length - 1]!.trim()) === 0) {
    raw.pop();
  }
  return raw.map((line) => (visibleWidth(line.trim()) === 0 ? '' : `${indent}${line}`));
}

function renderSectionHeader(
  title: string,
  accent: (s: string) => string,
  meta?: string,
): string {
  const suffix = meta ? ` ${palette.subtle(meta)}` : '';
  return `${accent('▌')} ${palette.bold(accent(title))}${suffix}`;
}

function renderDispositionCardLines(card: ParsedDispositionCard, width: number): string[] {
  const out: string[] = [];
  const badge = card.tag ? ` ${styleDispositionBadge(card.tag)}` : '';

  if (card.targetName) {
    const meta = card.targetMeta ? ` ${palette.muted(card.targetMeta)}` : '';
    const headerContent = `${palette.bold(palette.brightInk(card.targetName))}${meta}${badge}`;
    out.push(...wrapPrefixedLines(`  ${palette.task('▸')} `, '    ', headerContent, width));
    const actionStyled = styleInlineFormattedText(card.action, palette.ink, {
      highlightChoices: true,
    });
    out.push(
      ...wrapPrefixedLines(
        `    ${palette.bold(palette.task('↳ 方案：'))}`,
        '      ',
        actionStyled,
        width,
      ),
    );
  } else {
    const actionStyled = styleInlineFormattedText(card.action, palette.brightInk, {
      highlightChoices: true,
    });
    const lead = badge ? `${badge.trimStart()} ` : '';
    out.push(
      ...wrapPrefixedLines(`  ${palette.bold(palette.task('↳'))} `, '    ', `${lead}${actionStyled}`, width),
    );
  }

  if (card.reason) {
    const reasonStyled = styleInlineFormattedText(card.reason, palette.muted);
    out.push(
      ...wrapPrefixedLines(
        `    ${palette.subtle(t('tui.inboxFmt.reasonPrefix'))}`,
        '      ',
        reasonStyled,
        width,
      ),
    );
  }

  return out;
}

function collectBulletItems(lines: readonly string[]): {
  readonly bullets: string[];
  readonly nonBullets: string[];
} {
  const bullets: string[] = [];
  const nonBullets: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const m = BULLET_LINE_RE.exec(rawLine);
    if (m?.[1]) {
      bullets.push(m[1].trim());
    } else if (bullets.length > 0 && /^\s{2,}/u.test(rawLine)) {
      bullets[bullets.length - 1] = `${bullets[bullets.length - 1]!} ${trimmed}`;
    } else {
      nonBullets.push(rawLine);
    }
  }
  return { bullets, nonBullets };
}

const EXPLICIT_CHOICE_HEADER_RE =
  /^\s*(?:#{1,6}\s*|\*\*)?(?:Choices?|Options?|可选方案|可选操作|处置方案|处置选项|选项|请选择(?:下一步)?|请确认(?:下一步|推送方式)?)(?:\*\*)?\s*[：:]?\s*$/iu;
const BRACKETED_CHOICE_ITEM_RE = /^\s*(?:[-*•]\s*)?(?:`?\[\d+\]`?|[①②③④⑤])\s+\S/u;
const GENERIC_LIST_ITEM_RE = /^\s*(?:[-*•]|\d+[.)、])\s+\S/u;

/**
 * Returns true when `rawBody` already contains an explicit structured choice list
 * (e.g., `Choices:` / `选项：` followed by items, or 2+ numbered `- [1]` / `- [2]` choice lines)
 * outside fenced code blocks, so Reply view can omit the duplicate Quick Actions section.
 */
export function hasExplicitChoicesInReplyBody(rawBody: string): boolean {
  if (!rawBody.trim()) return false;
  const lines = rawBody.replace(/\r\n/gu, '\n').split('\n');
  let inFence = false;
  let bracketedChoiceCount = 0;
  let sawChoiceHeader = false;
  let itemsAfterChoiceHeader = 0;

  for (const rawLine of lines) {
    if (/^\s{0,3}(?:`{3,}|~{3,})/u.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (BRACKETED_CHOICE_ITEM_RE.test(rawLine)) {
      bracketedChoiceCount += 1;
      if (bracketedChoiceCount >= 2) return true;
      if (sawChoiceHeader) {
        itemsAfterChoiceHeader += 1;
        if (itemsAfterChoiceHeader >= 1) return true;
      }
      continue;
    }

    if (EXPLICIT_CHOICE_HEADER_RE.test(rawLine)) {
      sawChoiceHeader = true;
      itemsAfterChoiceHeader = 0;
      continue;
    }

    if (sawChoiceHeader) {
      if (GENERIC_LIST_ITEM_RE.test(rawLine)) {
        itemsAfterChoiceHeader += 1;
        if (itemsAfterChoiceHeader >= 2) return true;
      } else if (/^#{1,6}\s+/u.test(trimmed)) {
        sawChoiceHeader = false;
        itemsAfterChoiceHeader = 0;
      }
    }
  }
  return false;
}

function isDirectExecQuickAction(action: SessionQuickAction): boolean {
  return (
    action.kind === 'local_delivery' ||
    action.kind === 'approve_plan' ||
    (action.kind === 'complete' && Boolean(action.contextual))
  );
}

function formatContextualActionBadges(action: SessionQuickAction): string {
  const tags: string[] = [];
  if (isDirectExecQuickAction(action)) {
    tags.push(palette.ok(`[${t('tui.inbox.badgeDirectExec')}]`));
  } else if (action.kind === 'reply') {
    tags.push(palette.info(`[${t('tui.inbox.badgeAgentReply')}]`));
  }
  if (action.turnGrants?.includes('git_push')) {
    tags.push(palette.warn(`[${t('tui.inbox.badgeGrantGitPush')}]`));
  }
  if (action.turnGrants?.includes('github_issue')) {
    tags.push(palette.warn(`[${t('tui.inbox.badgeGrantGithubIssue')}]`));
  }
  if (action.autoWrap || action.directDelivery?.autoWrap) {
    tags.push(palette.task(`[${t('tui.inbox.badgeAutoWrap')}]`));
  }
  return tags.join(' ');
}

function renderContextualQuickActionsSection(
  replyActions: readonly SessionQuickAction[],
  width: number,
): string[] {
  if (replyActions.length === 0) return [];
  const out: string[] = [];
  const hint = replyActions.map((a) => `$${a.id}`).join('/');
  const multiReplies = replyActions.filter((a) => a.kind === 'reply');
  const headerMeta =
    multiReplies.length >= 2
      ? t('tui.inboxFmt.secQuickActionsMultiHint', {
          hint,
          first: multiReplies[0]!.id,
          second: multiReplies[1]!.id,
        })
      : t('tui.inboxFmt.secQuickActionsHint', { hint });
  out.push(renderSectionHeader(t('tui.inboxFmt.secQuickActions'), palette.task, headerMeta));
  for (const action of replyActions) {
    const token = palette.bold(palette.task(`$${action.id}`));
    const star = action.recommended ? `${palette.ok('★')} ` : '  ';
    const label = palette.bold(palette.brightInk(action.label));
    const desc = action.description?.trim();
    const showDesc = Boolean(desc && desc !== action.label && !action.label.includes(desc));
    const badges = formatContextualActionBadges(action);
    const coreBody = showDesc
      ? `${label} ${palette.subtle('—')} ${palette.ink(desc!)}`
      : label;
    const lineBody = badges ? `${coreBody} ${badges}` : coreBody;
    out.push(...wrapPrefixedLines(`  ${token} ${star}`, '        ', lineBody, width));
  }
  return out;
}

function stripPlaceholderSectionLines(lines: readonly string[]): string {
  const kept: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s{0,3}(?:`{3,}|~{3,})/u.test(line)) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (!inFence && line.trim() && isPlaceholderSummaryText(line)) {
      continue;
    }
    kept.push(line);
  }
  const joined = kept.join('\n').trim();
  return isPlaceholderSummaryText(joined) ? '' : joined;
}

function normalizeForDuplicateCheck(text: string): string {
  return text
    .replace(/\r\n/gu, '\n')
    .replace(/^\s*[-*•]\s+/gmu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function filterUnmentionedArtifacts(
  artifacts: readonly string[] | undefined,
  summaryMarkdown: string,
): string[] {
  const cleanedArtifacts = sanitizeArtifacts(artifacts);
  if (cleanedArtifacts.length === 0) return [];
  const out: string[] = [];
  for (const clean of cleanedArtifacts) {
    if (isPlaceholderSummaryText(clean)) continue;
    if (summaryMarkdown.includes(clean)) continue;
    const base = clean.replace(/\\/gu, '/').split('/').pop() ?? '';
    if (base.length >= 4 && base.includes('.') && summaryMarkdown.includes(base)) continue;
    out.push(clean);
  }
  return out;
}

function sanitizeArtifactsSectionLines(lines: readonly string[]): string {
  const kept: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const bulletMatch = BULLET_LINE_RE.exec(rawLine);
    if (bulletMatch?.[1]) {
      const content = bulletMatch[1].trim();
      if (!isNoiseArtifact(content) && !isPlaceholderSummaryText(content)) {
        kept.push(`- ${content}`);
      }
      continue;
    }
    const tokens = splitTopLevelArtifactList(trimmed);
    const cleanedTokens = sanitizeArtifacts(tokens);
    if (cleanedTokens.length > 0) {
      kept.push(cleanedTokens.map((tok) => (tok.startsWith('`') ? tok : `\`${tok}\``)).join(', '));
    }
  }
  return kept.join('\n').trim();
}

/**
 * Renders a Task Inbox handoff summary into visually structured, scannable terminal lines:
 * - First-screen pyramid order: `▌ 结论` → `▌ 交付产物` (OSC 8 + visible full URL) → `▌ 处置方案`
 *   → `▌ 快捷处置` → `▌ 待确认 / 下一步` (auto-splits multi-step lists) → `▌ Usage`
 *   → Secondary sections (`▌ 关键产出` / `▌ 产物`, collapsible via `Ctrl+E`)
 * - Automatically hides any section that has no necessary display content (empty, placeholder,
 *   boilerplate, duplicate of conclusion, or read-only artifact noise)
 * - Preserves `Usage` whenever non-empty (both `done` and `awaiting_action`/`waiting`)
 * - Automatic extraction & highlighting for BOTH new `**处置方案**：` summaries and legacy persisted
 *   summaries whose `关键产出` bullets embed inline `；方案：...` / `；方案二选一：...` / `；建议：...`
 * - Untruncated contextual quick-action (`$1`/`$2`/`$3`) descriptions when available
 */
export function renderInboxSummaryLines(options: {
  readonly summaryMarkdown: string;
  readonly structuredSummary?: StructuredHandoffSummary;
  readonly summarySource?: SessionHandoffSummarySource;
  readonly distillFailureReason?: string;
  readonly artifacts?: readonly string[];
  readonly fallbackReplyText?: string;
  readonly quickActions?: readonly SessionQuickAction[];
  readonly outcome?: SessionHandoffOutcome;
  readonly workSessionStatus?: WorkSessionStatus;
  readonly collapseSecondary?: boolean;
  readonly showCollapseHint?: boolean;
  readonly width: number;
  readonly markdownTheme?: MarkdownTheme;
}): string[] {
  const width = Math.max(24, options.width);
  const mdTheme = options.markdownTheme ?? buildInboxMarkdownTheme();
  const replyActions = (options.quickActions ?? []).filter(isContextualQuickAction);
  const isExplicitlyDone = options.outcome === 'done' || options.workSessionStatus === 'done';

  // Direct structured summary path: render typed JSON fields directly without regex re-parsing Markdown
  if (options.structuredSummary) {
    const s = options.structuredSummary;
    const blocks: string[][] = [];

    const conclusionText = s.conclusion.trim();
    const normConclusion = normalizeForDuplicateCheck(conclusionText);
    if (conclusionText && !isPlaceholderSummaryText(conclusionText)) {
      blocks.push([
        renderSectionHeader(t('tui.inboxFmt.secConclusion'), palette.chat),
        ...renderMarkdownBlock(conclusionText, width, 2, mdTheme),
      ]);
    }

    const deliverables = (s.deliverables ?? []).filter((d) => d.url.trim().length > 0);
    if (deliverables.length > 0) {
      const delivBlock: string[] = [
        renderSectionHeader(
          t('tui.inboxFmt.secDeliverables'),
          palette.info,
          deliverables.length > 1
            ? t('tui.inboxFmt.countItems', { count: deliverables.length })
            : undefined,
        ),
      ];
      for (const item of deliverables) {
        delivBlock.push(
          ...renderDeliverableItemLines(
            {
              label: item.label,
              url: item.url,
              kind: item.kind ?? 'link',
              ...(item.detail ? { detail: item.detail } : {}),
            },
            width,
          ),
        );
      }
      blocks.push(delivBlock);
    }

    const dispositions = (s.dispositions ?? []).filter(
      (d) => d.action.trim().length > 0 && !isPlaceholderSummaryText(d.action),
    );
    if (dispositions.length > 0) {
      const dispBlock: string[] = [
        renderSectionHeader(
          t('tui.inboxFmt.secDispositions'),
          palette.task,
          dispositions.length > 1
            ? t('tui.inboxFmt.countItems', { count: dispositions.length })
            : undefined,
        ),
      ];
      for (const d of dispositions) {
        const targetInfo = d.target ? splitTargetAndMeta(d.target) : undefined;
        dispBlock.push(
          ...renderDispositionCardLines(
            {
              ...(targetInfo?.targetName ? { targetName: targetInfo.targetName } : {}),
              ...(targetInfo?.targetMeta ? { targetMeta: targetInfo.targetMeta } : {}),
              ...(d.tag ? { tag: d.tag } : {}),
              action: d.action,
              ...(d.reason ? { reason: d.reason } : {}),
            },
            width,
          ),
        );
      }
      blocks.push(dispBlock);
    }

    if (replyActions.length > 0) {
      blocks.push(renderContextualQuickActionsSection(replyActions, width));
    }

    const nextStepText = s.nextStep?.trim() ?? '';
    const normNextStep = normalizeForDuplicateCheck(nextStepText);
    const hideNextStepForDone = isExplicitlyDone && replyActions.length === 0;
    const isDuplicateNextStep =
      Boolean(normNextStep) && Boolean(normConclusion) && normConclusion.includes(normNextStep);
    if (
      nextStepText &&
      !isPlaceholderSummaryText(nextStepText) &&
      !hideNextStepForDone &&
      !isGenericFollowUpBoilerplate(nextStepText) &&
      !isDuplicateNextStep
    ) {
      const hasBlockMd = /(?:^|\n)\s*(?:[-*•]|\d+[.)]|```)/u.test(nextStepText);
      const bodyLines = hasBlockMd
        ? renderMarkdownBlock(nextStepText, width, 2, mdTheme)
        : wrapPrefixedLines(
            '  ',
            '  ',
            styleInlineFormattedText(nextStepText, palette.brightInk, { highlightChoices: true }),
            width,
          );
      blocks.push([renderSectionHeader(t('tui.inboxFmt.secNextStep'), palette.stuck), ...bodyLines]);
    }

    const usageItems = (s.usage ?? []).filter((u) => u.trim() && !isPlaceholderSummaryText(u));
    if (usageItems.length > 0) {
      const usageMd =
        usageItems.length === 1 && usageItems[0]!.includes('\n')
          ? usageItems[0]!
          : usageItems.map((u) => `- ${u}`).join('\n');
      blocks.push([
        renderSectionHeader(t('tui.inboxFmt.secUsage'), palette.ok),
        ...renderMarkdownBlock(usageMd, width, 2, mdTheme),
      ]);
    }

    const outputItems = (s.outputs ?? []).filter((o) => o.trim() && !isPlaceholderSummaryText(o));
    const outputMd = outputItems.map((o) => `- ${o}`).join('\n');
    const normOutputs = normalizeForDuplicateCheck(outputMd);
    const hasVisibleOutputs = Boolean(
      outputItems.length > 0 && !(normConclusion && normConclusion.includes(normOutputs)),
    );
    const unmentionedArtifacts = filterUnmentionedArtifacts(
      options.artifacts,
      options.summaryMarkdown,
    );
    const hasVisibleArtifacts = unmentionedArtifacts.length > 0;

    if (options.collapseSecondary && (hasVisibleOutputs || hasVisibleArtifacts)) {
      const collapsedParts: string[] = [];
      if (hasVisibleOutputs) {
        collapsedParts.push(
          t('tui.inboxFmt.collapsedOutputsCount', { count: outputItems.length }),
        );
      }
      if (hasVisibleArtifacts) {
        collapsedParts.push(
          t('tui.inboxFmt.collapsedArtifactsCount', { count: unmentionedArtifacts.length }),
        );
      }
      blocks.push([
        `${palette.muted('▸')} ${palette.bold(palette.muted(collapsedParts.join(' · ')))} ${palette.subtle(t('tui.inboxFmt.secondaryExpandHint'))}`,
      ]);
    } else {
      const collapseHintMeta = options.showCollapseHint
        ? t('tui.inboxFmt.secondaryCollapseHint')
        : undefined;
      if (hasVisibleOutputs) {
        blocks.push([
          renderSectionHeader(t('tui.inboxFmt.secOutputs'), palette.info, collapseHintMeta),
          ...renderMarkdownBlock(outputMd, width, 2, mdTheme),
        ]);
      }
      if (hasVisibleArtifacts) {
        const artifactLinks = unmentionedArtifacts
          .slice(0, 8)
          .map((a) => `\`${a}\``)
          .join(', ');
        blocks.push([
          renderSectionHeader(
            t('tui.inboxFmt.secArtifacts'),
            palette.muted,
            !hasVisibleOutputs ? collapseHintMeta : undefined,
          ),
          ...renderMarkdownBlock(artifactLinks, width, 2, mdTheme),
        ]);
      }
    }

    const out: string[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
      if (i > 0) out.push('');
      out.push(...blocks[i]!);
    }
    return out;
  }

  // Raw / timeout fallback path: display the full session output directly without regex section splitting
  if (
    options.distillFailureReason ||
    (options.summarySource === 'heuristic' &&
      !SECTION_HEADER_RE.test(options.summaryMarkdown.split('\n', 1)[0] ?? ''))
  ) {
    const rawBody = (options.fallbackReplyText?.trim() || options.summaryMarkdown)
      .replace(/```orc-quick-actions\s*\n[\s\S]*?```/giu, '')
      .replace(/<!--\s*orc-quick-actions:\s*\[[\s\S]*?\]\s*-->/giu, '')
      .trim();
    const lines: string[] = [];
    if (options.distillFailureReason) {
      const noticeText =
        options.distillFailureReason === 'timeout'
          ? '⚠ 摘要提炼超时，当前显示本轮原始回复，请直接在下方输入框回复处理'
          : '⚠ 摘要提炼未完成，当前显示本轮原始回复，请直接在下方输入框回复处理';
      lines.push(...wrapPrefixedLines('', '', palette.warn(noticeText), width));
      if (rawBody) lines.push('');
    }
    if (rawBody) {
      lines.push(...renderMarkdownBlock(rawBody, width, 0, mdTheme));
    }
    if (replyActions.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push(...renderContextualQuickActionsSection(replyActions, width));
    }
    return lines;
  }

  const { preamble, sections } = parseSummarySections(options.summaryMarkdown);

  // Free-form non-structured summary: preserve clean Markdown rendering + optional deliverables/quick actions
  if (sections.length === 0) {
    const lines = renderMarkdownBlock(options.summaryMarkdown, width, 0, mdTheme);
    if (options.fallbackReplyText) {
      const fallbackDeliverables = extractDeliverablesFromText(options.fallbackReplyText).filter(
        (d) => !options.summaryMarkdown.includes(d.url),
      );
      if (fallbackDeliverables.length > 0) {
        if (lines.length > 0) lines.push('');
        lines.push(renderSectionHeader(t('tui.inboxFmt.secDeliverables'), palette.info));
        for (const item of fallbackDeliverables) {
          lines.push(...renderDeliverableItemLines(item, width));
        }
      }
    }
    if (replyActions.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push(...renderContextualQuickActionsSection(replyActions, width));
    }
    if (
      options.fallbackReplyText &&
      extractUsageBulletsFromText(options.summaryMarkdown).length === 0
    ) {
      const fallbackUsage = extractUsageBulletsFromText(options.fallbackReplyText);
      if (fallbackUsage.length > 0) {
        const usageMarkdown =
          fallbackUsage.length === 1 && fallbackUsage[0]!.includes('\n')
            ? fallbackUsage[0]!
            : fallbackUsage.map((item) => `- ${item}`).join('\n');
        if (lines.length > 0) lines.push('');
        lines.push(renderSectionHeader(t('tui.inboxFmt.secUsage'), palette.ok));
        lines.push(...renderMarkdownBlock(usageMarkdown, width, 2, mdTheme));
      }
    }
    const unmentionedArtifacts = filterUnmentionedArtifacts(
      options.artifacts,
      options.summaryMarkdown,
    );
    if (unmentionedArtifacts.length > 0) {
      if (lines.length > 0) lines.push('');
      if (options.collapseSecondary) {
        const collapsedSummary = `${palette.muted('▸')} ${palette.bold(palette.muted(t('tui.inboxFmt.collapsedArtifactsCount', { count: unmentionedArtifacts.length })))} ${palette.subtle(t('tui.inboxFmt.secondaryExpandHint'))}`;
        lines.push(collapsedSummary);
      } else {
        const artifactLinks = unmentionedArtifacts
          .slice(0, 8)
          .map((a) => `\`${a}\``)
          .join(', ');
        lines.push(
          renderSectionHeader(
            t('tui.inboxFmt.secArtifacts'),
            palette.muted,
            options.showCollapseHint ? t('tui.inboxFmt.secondaryCollapseHint') : undefined,
          ),
        );
        lines.push(...renderMarkdownBlock(artifactLinks, width, 2, mdTheme));
      }
    }
    return lines;
  }

  const byKind = new Map<SummarySectionKind, string[]>();
  for (const sec of sections) {
    const existing = byKind.get(sec.kind) ?? [];
    existing.push(...sec.lines);
    byKind.set(sec.kind, existing);
  }

  const dispositionCards: ParsedDispositionCard[] = [];
  const dispositionFallbackLines: string[] = [];

  const rawDispositions = byKind.get('dispositions');
  if (rawDispositions && rawDispositions.length > 0) {
    const { bullets, nonBullets } = collectBulletItems(rawDispositions);
    for (const b of bullets) {
      const card = parseStructuredDispositionBullet(b);
      if (!isPlaceholderSummaryText(card.action)) {
        dispositionCards.push(card);
      }
    }
    for (const line of nonBullets) {
      if (!isPlaceholderSummaryText(line)) {
        dispositionFallbackLines.push(line);
      }
    }
  }

  // Promote legacy `关键产出` bullets that carry inline `；方案：...` / `；方案二选一：...` / `；建议：...`
  const remainingOutputLines: string[] = [];
  const rawOutputs = byKind.get('outputs');
  if (rawOutputs && rawOutputs.length > 0) {
    const { bullets, nonBullets } = collectBulletItems(rawOutputs);
    if (dispositionCards.length === 0 && bullets.length > 0) {
      const unmatchedBullets: string[] = [];
      for (const b of bullets) {
        if (isPlaceholderSummaryText(b)) continue;
        const promoted = tryExtractLegacyDispositionBullet(b);
        if (promoted && !isPlaceholderSummaryText(promoted.action)) {
          dispositionCards.push(promoted);
        } else {
          unmatchedBullets.push(b);
        }
      }
      if (dispositionCards.length > 0) {
        for (const b of unmatchedBullets) {
          remainingOutputLines.push(`- ${b}`);
        }
        remainingOutputLines.push(...nonBullets);
      } else {
        remainingOutputLines.push(...rawOutputs);
      }
    } else {
      remainingOutputLines.push(...rawOutputs);
    }
  }

  const blocks: string[][] = [];

  const preambleText = stripPlaceholderSectionLines(preamble);
  if (preambleText) {
    blocks.push(renderMarkdownBlock(preambleText, width, 0, mdTheme));
  }

  const conclusionText = stripPlaceholderSectionLines(byKind.get('conclusion') ?? []);
  const normConclusion = normalizeForDuplicateCheck(conclusionText);
  if (conclusionText) {
    blocks.push([
      renderSectionHeader(t('tui.inboxFmt.secConclusion'), palette.chat),
      ...renderMarkdownBlock(conclusionText, width, 2, mdTheme),
    ]);
  }

  const explicitDeliverablesText = stripPlaceholderSectionLines(byKind.get('deliverables') ?? []);
  if (explicitDeliverablesText) {
    const parsedDeliverables = extractDeliverablesFromText(explicitDeliverablesText);
    if (parsedDeliverables.length > 0) {
      const delivBlock: string[] = [
        renderSectionHeader(
          t('tui.inboxFmt.secDeliverables'),
          palette.info,
          parsedDeliverables.length > 1
            ? t('tui.inboxFmt.countItems', { count: parsedDeliverables.length })
            : undefined,
        ),
      ];
      for (const item of parsedDeliverables) {
        delivBlock.push(...renderDeliverableItemLines(item, width));
      }
      blocks.push(delivBlock);
    } else {
      blocks.push([
        renderSectionHeader(t('tui.inboxFmt.secDeliverables'), palette.info),
        ...renderMarkdownBlock(explicitDeliverablesText, width, 2, mdTheme),
      ]);
    }
  } else {
    const legacyDeliverables = mergeDeliverables(
      undefined,
      options.fallbackReplyText
        ? [options.fallbackReplyText, options.summaryMarkdown]
        : [options.summaryMarkdown],
    );
    if (legacyDeliverables.length > 0) {
      const delivBlock: string[] = [
        renderSectionHeader(
          t('tui.inboxFmt.secDeliverables'),
          palette.info,
          legacyDeliverables.length > 1
            ? t('tui.inboxFmt.countItems', { count: legacyDeliverables.length })
            : undefined,
        ),
      ];
      for (const item of legacyDeliverables) {
        delivBlock.push(...renderDeliverableItemLines(item, width));
      }
      blocks.push(delivBlock);
    }
  }

  if (dispositionCards.length > 0 || dispositionFallbackLines.length > 0) {
    const dispBlock: string[] = [
      renderSectionHeader(
        t('tui.inboxFmt.secDispositions'),
        palette.task,
        dispositionCards.length > 1
          ? t('tui.inboxFmt.countItems', { count: dispositionCards.length })
          : undefined,
      ),
    ];
    for (const card of dispositionCards) {
      dispBlock.push(...renderDispositionCardLines(card, width));
    }
    const fallbackText = stripPlaceholderSectionLines(dispositionFallbackLines);
    if (fallbackText) {
      dispBlock.push(...renderMarkdownBlock(fallbackText, width, 2, mdTheme));
    }
    if (dispBlock.length > 1) {
      blocks.push(dispBlock);
    }
  }

  if (replyActions.length > 0) {
    blocks.push(renderContextualQuickActionsSection(replyActions, width));
  }

  // Pyramid P1 order: Next / Pending Confirmation sits immediately after Quick Actions, before Usage
  const nextStepText = stripPlaceholderSectionLines(byKind.get('nextStep') ?? []);
  const normNextStep = normalizeForDuplicateCheck(nextStepText);
  const hideNextStepForDone = isExplicitlyDone && replyActions.length === 0;
  const isDuplicateNextStep =
    Boolean(normNextStep) && Boolean(normConclusion) && normConclusion.includes(normNextStep);
  if (
    nextStepText &&
    !hideNextStepForDone &&
    !isGenericFollowUpBoilerplate(nextStepText) &&
    !isDuplicateNextStep
  ) {
    const hasBlockMd = /(?:^|\n)\s*(?:[-*•]|\d+[.)]|```)/u.test(nextStepText);
    let bodyLines: string[];
    if (hasBlockMd) {
      bodyLines = renderMarkdownBlock(nextStepText, width, 2, mdTheme);
    } else {
      const splitMulti = splitInlineMultiStepText(nextStepText);
      if (splitMulti) {
        bodyLines = [];
        if (splitMulti.lead) {
          bodyLines.push(
            ...wrapPrefixedLines(
              '  ',
              '  ',
              styleInlineFormattedText(splitMulti.lead, palette.brightInk, { highlightChoices: true }),
              width,
            ),
          );
        }
        for (const step of splitMulti.steps) {
          bodyLines.push(
            ...wrapPrefixedLines(
              '    ',
              '      ',
              styleInlineFormattedText(step, palette.ink, { highlightChoices: true }),
              width,
            ),
          );
        }
      } else {
        bodyLines = wrapPrefixedLines(
          '  ',
          '  ',
          styleInlineFormattedText(nextStepText, palette.brightInk, { highlightChoices: true }),
          width,
        );
      }
    }
    blocks.push([renderSectionHeader(t('tui.inboxFmt.secNextStep'), palette.stuck), ...bodyLines]);
  }

  const explicitUsageText = stripPlaceholderSectionLines(byKind.get('usage') ?? []);
  const fallbackUsageBullets =
    !explicitUsageText && options.fallbackReplyText
      ? extractUsageBulletsFromText(options.fallbackReplyText)
      : [];
  const usageText =
    explicitUsageText ||
    (fallbackUsageBullets.length === 1 && fallbackUsageBullets[0]!.includes('\n')
      ? fallbackUsageBullets[0]!
      : fallbackUsageBullets.map((item) => `- ${item}`).join('\n'));
  if (usageText) {
    blocks.push([
      renderSectionHeader(t('tui.inboxFmt.secUsage'), palette.ok),
      ...renderMarkdownBlock(usageText, width, 2, mdTheme),
    ]);
  }

  // Secondary sections (Key Outputs & Artifacts): collapsible via Ctrl+E
  const outputText = stripPlaceholderSectionLines(remainingOutputLines);
  const normOutputs = normalizeForDuplicateCheck(outputText);
  const isDuplicateOutputs =
    Boolean(normOutputs) && Boolean(normConclusion) && normConclusion.includes(normOutputs);
  const hasVisibleOutputs = Boolean(outputText && !isDuplicateOutputs);

  const rawArtifactLines = byKind.get('artifacts') ?? [];
  const artifactsText = sanitizeArtifactsSectionLines(rawArtifactLines);
  const unmentionedArtifacts = artifactsText
    ? []
    : filterUnmentionedArtifacts(options.artifacts, options.summaryMarkdown);
  const hasVisibleArtifacts = Boolean(artifactsText || unmentionedArtifacts.length > 0);

  if (options.collapseSecondary && (hasVisibleOutputs || hasVisibleArtifacts)) {
    const collapsedParts: string[] = [];
    if (hasVisibleOutputs) {
      const outCount = countBulletOrContentItems(remainingOutputLines, outputText);
      collapsedParts.push(t('tui.inboxFmt.collapsedOutputsCount', { count: outCount }));
    }
    if (hasVisibleArtifacts) {
      const artCount = countArtifactEntries(rawArtifactLines, unmentionedArtifacts);
      collapsedParts.push(t('tui.inboxFmt.collapsedArtifactsCount', { count: artCount }));
    }
    blocks.push([
      `${palette.muted('▸')} ${palette.bold(palette.muted(collapsedParts.join(' · ')))} ${palette.subtle(t('tui.inboxFmt.secondaryExpandHint'))}`,
    ]);
  } else {
    const collapseHintMeta = options.showCollapseHint
      ? t('tui.inboxFmt.secondaryCollapseHint')
      : undefined;
    if (hasVisibleOutputs) {
      blocks.push([
        renderSectionHeader(t('tui.inboxFmt.secOutputs'), palette.info, collapseHintMeta),
        ...renderMarkdownBlock(outputText, width, 2, mdTheme),
      ]);
    }

    if (artifactsText) {
      blocks.push([
        renderSectionHeader(
          t('tui.inboxFmt.secArtifacts'),
          palette.muted,
          !hasVisibleOutputs ? collapseHintMeta : undefined,
        ),
        ...renderMarkdownBlock(artifactsText, width, 2, mdTheme),
      ]);
    } else if (unmentionedArtifacts.length > 0) {
      const artifactLinks = unmentionedArtifacts
        .slice(0, 8)
        .map((a) => `\`${a}\``)
        .join(', ');
      blocks.push([
        renderSectionHeader(
          t('tui.inboxFmt.secArtifacts'),
          palette.muted,
          !hasVisibleOutputs ? collapseHintMeta : undefined,
        ),
        ...renderMarkdownBlock(artifactLinks, width, 2, mdTheme),
      ]);
    }
  }

  const out: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    if (i > 0) out.push('');
    out.push(...blocks[i]!);
  }
  return out;
}

function resolveDangerCategoryLabel(category: string | undefined): string | undefined {
  const raw = category?.trim();
  if (!raw) return undefined;
  const key = raw.startsWith('danger.cat.') ? raw : `danger.cat.${raw}`;
  if (hasMessageKey(key)) return t(key);
  if (raw.startsWith('danger.cat.')) return undefined;
  return raw;
}

function resolveDangerReasonLabel(reason: string | undefined): string | undefined {
  const raw = reason?.trim();
  if (!raw) return undefined;
  if (hasMessageKey(raw)) return t(raw);
  if (!raw.includes('.')) {
    const prefixed = `danger.reason.${raw}`;
    if (hasMessageKey(prefixed)) return t(prefixed);
  }
  // Never expose raw i18n keys to the user
  if (/^danger\.(?:cat|reason)\./u.test(raw)) return undefined;
  return raw;
}

function renderPendingApprovalCardLines(
  pendingApproval: InboxPendingApprovalInfo,
  width: number,
): string[] {
  const out: string[] = [];
  const catLabel = resolveDangerCategoryLabel(pendingApproval.dangerCategory);
  const reasonLabel = resolveDangerReasonLabel(pendingApproval.dangerReason);
  const noColor = isNoColorMode();
  const catBadge = catLabel
    ? noColor
      ? `[${catLabel}]`
      : palette.dangerPill(` ${catLabel} `)
    : '';
  const readonlySuffix = !pendingApproval.isLive
    ? ` ${palette.muted(`(${t('tui.inboxFmt.approvalReadonlyTag')})`)}`
    : '';
  const headerLine = `${palette.bold(palette.stuck('▌'))} ${palette.bold(palette.stuck(t('tui.inboxFmt.secPendingApproval')))}${catBadge ? ` ${catBadge}` : ''}${readonlySuffix}`;
  out.push(...wrapPrefixedLines('', '  ', headerLine, width));

  if (reasonLabel) {
    out.push(
      ...wrapPrefixedLines(
        `  ${palette.subtle(t('tui.inboxFmt.approvalReasonLabel'))}`,
        '    ',
        palette.brightInk(sanitizeInlineText(reasonLabel)),
        width,
      ),
    );
  }

  const targetClean = sanitizeInlineText(pendingApproval.targetSummary || pendingApproval.toolName);
  out.push(
    ...wrapPrefixedLines(
      `  ${palette.subtle(t('tui.inboxFmt.approvalTargetLabel'))}`,
      '    ',
      palette.code(targetClean),
      width,
    ),
  );

  const metaParts: string[] = [];
  if (pendingApproval.toolName) {
    metaParts.push(
      `${palette.subtle(t('tui.inboxFmt.approvalToolLabel'))}${palette.ink(sanitizeInlineText(pendingApproval.toolName))}`,
    );
  }
  if (pendingApproval.taskKey) {
    metaParts.push(
      `${palette.subtle(t('tui.inboxFmt.approvalTaskLabel'))}${palette.bold(palette.task(sanitizeInlineText(pendingApproval.taskKey)))}`,
    );
  }
  if (pendingApproval.requestId) {
    metaParts.push(
      `${palette.subtle(t('tui.inboxFmt.approvalReqLabel'))}${palette.muted(sanitizeInlineText(pendingApproval.requestId))}`,
    );
  }
  if (metaParts.length > 0) {
    out.push(...wrapPrefixedLines('  ', '  ', metaParts.join(` ${palette.subtle('·')} `), width));
  }

  if (pendingApproval.isLive) {
    const hints = [
      `${palette.bold(palette.ok('[y]'))} ${palette.ink(t('tui.inboxFmt.approvalHintApprove'))}`,
      `${palette.bold(palette.err('[n]'))} ${palette.ink(t('tui.inboxFmt.approvalHintDeny'))}`,
      `${palette.bold(palette.stuck('[o]'))} ${palette.ink(t('tui.inboxFmt.approvalHintCard'))}`,
      palette.subtle(t('tui.inboxFmt.approvalHintFocus')),
    ].join('  ');
    out.push(...wrapPrefixedLines(`  ${palette.bold(palette.stuck('↳'))} `, '    ', hints, width));
  } else {
    out.push(
      ...wrapPrefixedLines(
        `  ${palette.muted('↳')} `,
        '    ',
        palette.muted(t('tui.inboxFmt.approvalReadonlyHint')),
        width,
      ),
    );
  }

  return out;
}

/**
 * Renders the direct Task Inbox Reply view:
 * - Optional highlighted Pending Approval summary card (pinned at top when awaiting approval)
 * - Optional compact Deliverables bar (OSC 8 clickable full URLs)
 * - Untruncated raw reply Markdown (stripping machine-readable `orc-quick-actions` blocks)
 * - Compact Quick Actions list (`$1/$2/$3`) when contextual reply actions exist
 */
export function renderInboxReplyLines(options: {
  readonly replyMarkdown: string;
  readonly structuredSummary?: StructuredHandoffSummary;
  readonly fallbackSummaryMarkdown?: string;
  readonly artifacts?: readonly string[];
  readonly quickActions?: readonly SessionQuickAction[];
  readonly pendingApproval?: InboxPendingApprovalInfo;
  readonly width: number;
  readonly markdownTheme?: MarkdownTheme;
}): string[] {
  const width = Math.max(24, options.width);
  const mdTheme = options.markdownTheme ?? buildInboxMarkdownTheme();
  const replyActions = (options.quickActions ?? []).filter(isContextualQuickAction);
  const rawBody = (options.replyMarkdown.trim() || options.fallbackSummaryMarkdown?.trim() || '')
    .replace(/```orc-quick-actions\s*\n[\s\S]*?```/giu, '')
    .replace(/<!--\s*orc-quick-actions:\s*\[[\s\S]*?\]\s*-->/giu, '')
    .trim();

  const blocks: string[][] = [];

  if (options.pendingApproval) {
    blocks.push(renderPendingApprovalCardLines(options.pendingApproval, width));
  }

  const structuredDeliverables = (options.structuredSummary?.deliverables ?? [])
    .filter((d) => d.url.trim().length > 0)
    .map((d) => ({
      label: d.label,
      url: d.url,
      kind: d.kind ?? 'link',
      ...(d.detail ? { detail: d.detail } : {}),
    }));
  const deliverables =
    structuredDeliverables.length > 0
      ? structuredDeliverables
      : mergeDeliverables(undefined, [rawBody, ...(options.artifacts ?? [])]);
  if (deliverables.length > 0) {
    const delivBlock: string[] = [
      renderSectionHeader(
        t('tui.inboxFmt.secDeliverables'),
        palette.info,
        deliverables.length > 1
          ? t('tui.inboxFmt.countItems', { count: deliverables.length })
          : undefined,
      ),
    ];
    for (const item of deliverables) {
      delivBlock.push(...renderDeliverableItemLines(item, width));
    }
    blocks.push(delivBlock);
  }

  if (rawBody) {
    blocks.push(renderMarkdownBlock(rawBody, width, 0, mdTheme));
  }

  if (replyActions.length > 0 && !hasExplicitChoicesInReplyBody(rawBody)) {
    blocks.push(renderContextualQuickActionsSection(replyActions, width));
  }

  const out: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    if (i > 0) out.push('');
    out.push(...blocks[i]!);
  }
  return out;
}

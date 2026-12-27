import { Markdown, visibleWidth, wrapTextWithAnsi, type MarkdownTheme } from '@mariozechner/pi-tui';
import {
  isGenericFollowUpBoilerplate,
  isPlaceholderSummaryText,
} from '../../app/session-handoff-service.js';
import type {
  SessionHandoffOutcome,
  SessionQuickAction,
  WorkSessionStatus,
} from '../../domain/types.js';
import { normalizeMarkdownForTerminal } from './markdown-utils.js';
import { t } from '../../i18n/index.js';
import { buildMarkdownTheme, palette } from './theme.js';

type SummarySectionKind =
  | 'conclusion'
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
  /^\s*(?:\*\*(结论|处置方案|关键产出|Usage|使用方式|使用方法|使用说明|用法|需关注与下一步|产物|Conclusion|Dispositions?|Key Outputs?|Next(?: Steps?)?|Pending Confirmation|Artifacts?)\*\*\s*[:：]?|#{1,4}\s+(结论|处置方案|关键产出|Usage|使用方式|使用方法|使用说明|用法|需关注与下一步|产物|Conclusion|Dispositions?|Key Outputs?|Next(?: Steps?)?|Pending Confirmation|Artifacts?)\s*[:：]?|(结论|处置方案|关键产出|Usage|使用方式|使用方法|使用说明|用法|需关注与下一步|产物|Conclusion|Dispositions?|Key Outputs?|Next(?: Steps?)?|Pending Confirmation|Artifacts?)\s*[:：])\s*(.*)$/iu;

const BULLET_LINE_RE = /^\s*[-*•]\s+(.+)$/u;

const INLINE_PLAN_SPLIT_RE =
  /^(.*?)[\s]*[；;。]\s*(处置方案|处理方案|方案二选一|方案三选一|方案可选|方案|建议方案|建议操作|建议动作|建议处理|建议处置|处理建议|处置建议|建议)\s*[:：]\s*(.+)$/u;

const EXPLICIT_REASON_SPLIT_RE = /^(.*?)\s*(?:—|--)\s*(?:依据|原因|Reason)\s*[:：]\s*(.+)$/iu;

const DISPOSITION_TAG_PREFIX_RE = /^(?:\[([^\]\n]{1,20})\]|【([^】\n]{1,20})】)\s*[:：]?\s*(.*)$/u;

const CIRCLED_CHOICE_RE = /([①②③④⑤])/gu;

export function buildInboxMarkdownTheme(): MarkdownTheme {
  return {
    ...buildMarkdownTheme(),
    heading: (t) => palette.bold(palette.chat(t)),
  };
}

function mapSectionName(name: string): SummarySectionKind {
  const lower = name.trim().toLowerCase();
  if (lower === '结论' || lower === 'conclusion') return 'conclusion';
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
        const rawName = (headerMatch[1] ?? headerMatch[2] ?? headerMatch[3] ?? '').trim();
        const inlineRest = (headerMatch[4] ?? '').trim();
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

function renderContextualQuickActionsSection(
  replyActions: readonly SessionQuickAction[],
  width: number,
): string[] {
  if (replyActions.length === 0) return [];
  const out: string[] = [];
  const hint = replyActions.map((a) => `$${a.id}`).join('/');
  const headerMeta =
    replyActions.length >= 2
      ? t('tui.inboxFmt.secQuickActionsMultiHint', {
          hint,
          first: replyActions[0]!.id,
          second: replyActions[1]!.id,
        })
      : t('tui.inboxFmt.secQuickActionsHint', { hint });
  out.push(renderSectionHeader(t('tui.inboxFmt.secQuickActions'), palette.task, headerMeta));
  for (const action of replyActions) {
    const token = palette.bold(palette.task(`$${action.id}`));
    const star = action.recommended ? `${palette.ok('★')} ` : '  ';
    const label = palette.bold(palette.brightInk(action.label));
    const desc = action.description?.trim();
    const showDesc = Boolean(desc && desc !== action.label && !action.label.includes(desc));
    const lineBody = showDesc
      ? `${label} ${palette.subtle('—')} ${palette.ink(desc!)}`
      : label;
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
  if (!artifacts || artifacts.length === 0) return [];
  const out: string[] = [];
  for (const raw of artifacts) {
    const clean = raw.trim();
    if (!clean || isPlaceholderSummaryText(clean)) continue;
    if (summaryMarkdown.includes(clean)) continue;
    const base = clean.replace(/\\/gu, '/').split('/').pop() ?? '';
    if (base.length >= 4 && base.includes('.') && summaryMarkdown.includes(base)) continue;
    out.push(clean);
  }
  return out;
}

/**
 * Renders a Task Inbox handoff summary into visually structured, scannable terminal lines:
 * - Distinct semantic section headers (`▌ 结论`, `▌ 处置方案`, `▌ Usage`, `▌ 快捷处置`, `▌ 待确认 / 下一步`, `▌ 关键产出`, `▌ 产物`)
 * - Automatically hides any section that has no necessary display content (empty, placeholder,
 *   boilerplate, duplicate of conclusion, or `Usage` before final completion)
 * - Action-first ordering so disposition plans & pending user decisions sit above long factual lists
 * - Automatic extraction & highlighting for BOTH new `**处置方案**：` summaries and legacy persisted
 *   summaries whose `关键产出` bullets embed inline `；方案：...` / `；方案二选一：...` / `；建议：...`
 * - Untruncated contextual quick-action (`$1`/`$2`/`$3`) descriptions when available
 */
export function renderInboxSummaryLines(options: {
  readonly summaryMarkdown: string;
  readonly artifacts?: readonly string[];
  readonly quickActions?: readonly SessionQuickAction[];
  readonly outcome?: SessionHandoffOutcome;
  readonly workSessionStatus?: WorkSessionStatus;
  readonly width: number;
  readonly markdownTheme?: MarkdownTheme;
}): string[] {
  const width = Math.max(24, options.width);
  const mdTheme = options.markdownTheme ?? buildInboxMarkdownTheme();
  const replyActions = (options.quickActions ?? []).filter((a) => a.kind === 'reply');
  const isExplicitlyDone = options.outcome === 'done' || options.workSessionStatus === 'done';
  const isExplicitlyNotDone =
    (options.outcome !== undefined && options.outcome !== 'done') ||
    (options.outcome === undefined &&
      options.workSessionStatus !== undefined &&
      options.workSessionStatus !== 'done');
  const allowUsage = !isExplicitlyNotDone;

  const { preamble, sections } = parseSummarySections(options.summaryMarkdown);

  // Free-form non-structured summary: preserve clean Markdown rendering + optional contextual quick actions
  if (sections.length === 0) {
    const lines = renderMarkdownBlock(options.summaryMarkdown, width, 0, mdTheme);
    if (replyActions.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push(...renderContextualQuickActionsSection(replyActions, width));
    }
    const unmentionedArtifacts = filterUnmentionedArtifacts(
      options.artifacts,
      options.summaryMarkdown,
    );
    if (unmentionedArtifacts.length > 0) {
      const artifactLinks = unmentionedArtifacts
        .slice(0, 8)
        .map((a) => `\`${a}\``)
        .join(', ');
      if (lines.length > 0) lines.push('');
      lines.push(renderSectionHeader(t('tui.inboxFmt.secArtifacts'), palette.muted));
      lines.push(...renderMarkdownBlock(artifactLinks, width, 2, mdTheme));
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

  const usageText = allowUsage ? stripPlaceholderSectionLines(byKind.get('usage') ?? []) : '';
  if (usageText) {
    blocks.push([
      renderSectionHeader(t('tui.inboxFmt.secUsage'), palette.ok),
      ...renderMarkdownBlock(usageText, width, 2, mdTheme),
    ]);
  }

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

  const outputText = stripPlaceholderSectionLines(remainingOutputLines);
  const normOutputs = normalizeForDuplicateCheck(outputText);
  const isDuplicateOutputs =
    Boolean(normOutputs) && Boolean(normConclusion) && normConclusion.includes(normOutputs);
  if (outputText && !isDuplicateOutputs) {
    blocks.push([
      renderSectionHeader(t('tui.inboxFmt.secOutputs'), palette.info),
      ...renderMarkdownBlock(outputText, width, 2, mdTheme),
    ]);
  }

  const artifactsText = stripPlaceholderSectionLines(byKind.get('artifacts') ?? []);
  if (artifactsText) {
    blocks.push([
      renderSectionHeader(t('tui.inboxFmt.secArtifacts'), palette.muted),
      ...renderMarkdownBlock(artifactsText, width, 2, mdTheme),
    ]);
  } else {
    const unmentionedArtifacts = filterUnmentionedArtifacts(
      options.artifacts,
      options.summaryMarkdown,
    );
    if (unmentionedArtifacts.length > 0) {
      const artifactLinks = unmentionedArtifacts
        .slice(0, 8)
        .map((a) => `\`${a}\``)
        .join(', ');
      blocks.push([
        renderSectionHeader(t('tui.inboxFmt.secArtifacts'), palette.muted),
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

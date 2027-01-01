import type { HandoffDeliverableKind, HandoffDistillDeliverable } from './decision.js';

// ---- Artifact sanitization (shared across task extraction, git delivery, handoff & TUI replay) ----

const PURE_URL_RE = /^https?:\/\/\S+$/iu;
const PURE_PATH_RE = /^(?:~\/|\/|\.\.?\/|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.@+/-]+)$/u;

const PLACEHOLDER_ARTIFACT_RE =
  /^(?:none|\(none\)|n\/a|na|null|nil|nothing|undefined|empty|\[\]|-+|—+|–+|无|暂无|没有|无产物|无产出|暂无产物|无改动|无变更|无修改|无新增|无文件|不适用|略)$/iu;

const LEADING_ZH_NOISE_ARTIFACT_RE =
  /^(?:无|暂无|没有|未)(?:[（(\s:：—–-]|受跟踪|任何|文件|代码|修改|改动|变更|产物|产出|新增|可提交|实际|实质)/u;

const LEADING_EN_NOISE_ARTIFACT_RE =
  /^(?:\(\s*)?(?:none|n\/a|na|null|nil|nothing|no\s+(?:files?|changes?|modifications?|artifacts?|outputs?|tracked\s+files?|workspace\s+files?|code\s+changes?))\b/iu;

const INLINE_NOISE_ARTIFACT_RE =
  /(?:(?:未修改|未改动|未变更|没有修改|没有改动)(?:任何)?(?:受跟踪|工作区|代码|本地|仓库)?(?:文件|代码)?|无(?:任何)?(?:受跟踪)?(?:文件|代码)(?:修改|改动|变更)|未产生(?:任何)?(?:文件|代码)(?:修改|改动|变更)|(?:只读|纯只读|仅只读)\s*(?:Explorer|Oracle|Reviewer|角色|调研|勘察|探索|分析|审查|排查|模式|任务)|(?:仅向|只在|仅在|仅写入)\s*\S*\.tmp\b|\bno\s+(?:tracked\s+|workspace\s+|code\s+|repo(?:sitory)?\s+)?files?\s+(?:were\s+)?(?:modified|changed|edited|touched|created|updated)\b|\bno\s+(?:file\s+|code\s+|tracked\s+)?(?:changes?|modifications?)\b|\bread[- ]?only\s+(?:role|exploration|research|analysis|review|inspection|audit|mode|task|check)\b|^\(?\s*read[- ]?only\s*\)?$)/iu;

const TRAILING_ARTIFACT_STATUS_RE =
  /\s+\((?:updated|modified|added|created|deleted|removed|edited|changed|new|fixed|renamed|refactored|tested|verified|passed|clean|untracked|staged)\)$/iu;
const LEADING_ARTIFACT_BULLET_RE = /^(?:[-*•]|\d+[.)、])\s+/u;
const MARKDOWN_LINK_INLINE_RE =
  /\[([^\]\n]+)\]\(\s*(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+"[^"]*")?\s*\)/u;

function stripWrappingQuotesAndCode(raw: string): string {
  let cleaned = raw.trim();
  while (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('`') && cleaned.endsWith('`')) ||
      (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
      (cleaned.startsWith('<') && cleaned.endsWith('>')))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

/**
 * Extracts the target URL/path from a Markdown link `[label](target)` (including entries
 * with leading bullets/prefixes, wrapping quotes/backticks, or trailing prose annotations).
 * Returns `undefined` when the string does not contain a clean single Markdown link or is
 * already a path-prefixed corrupted link such as `/repo/[a](file:/b)`.
 */
export function extractMarkdownLinkTarget(raw: string): string | undefined {
  let cleaned = stripWrappingQuotesAndCode(raw);
  if (!cleaned) return undefined;
  cleaned = cleaned.replace(LEADING_ARTIFACT_BULLET_RE, '').trim();
  cleaned = stripWrappingQuotesAndCode(cleaned);
  if (!cleaned) return undefined;

  const match = MARKDOWN_LINK_INLINE_RE.exec(cleaned);
  if (!match) return undefined;
  const target = (match[2] ?? match[3] ?? '').trim();
  if (!target) return undefined;

  const prefix = cleaned.slice(0, match.index);
  const suffix = cleaned.slice(match.index + match[0].length);
  // Reject path-prefixed corrupted strings like `/repo/[src/a.ts](file:/wt/src/a.ts)`
  if (/[\\/]\s*$/u.test(prefix)) return undefined;
  // Reject multi-link or leftover Markdown link fragments outside the matched link
  const rest = `${prefix} ${suffix}`;
  if (/\]\(/u.test(rest) || /https?:\/\/|file:\/\//iu.test(rest)) return undefined;

  return stripWrappingQuotesAndCode(target);
}

function unwrapArtifactToken(
  raw: string,
  options?: { readonly unwrapMarkdownLinks?: boolean },
): string {
  let cleaned = raw.trim();
  while (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('`') && cleaned.endsWith('`')) ||
      (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (options?.unwrapMarkdownLinks !== false) {
    const stripped = cleaned
      .replace(/\s+(?:—|–)\s+.*$/u, '')
      .replace(/\s*（[^）]*）$/u, '')
      .replace(TRAILING_ARTIFACT_STATUS_RE, '')
      .trim();
    const mdTarget = extractMarkdownLinkTarget(stripped);
    if (mdTarget) {
      return mdTarget;
    }
  }
  return cleaned;
}

/**
 * Returns true when an artifact entry is a placeholder or read-only/no-modification natural
 * language declaration (e.g. `无（只读 Explorer 角色，未修改任何文件）`,
 * `无受跟踪文件修改（仅向 .tmp/...）`, `(none — read-only exploration)`, `no files modified`).
 * Real file paths and URLs are always preserved.
 */
export function isNoiseArtifact(raw?: string): boolean {
  if (!raw) return true;
  const cleaned = unwrapArtifactToken(raw, { unwrapMarkdownLinks: true });
  if (!cleaned) return true;

  const withoutTrailingPunct = cleaned.replace(/[。.!！;；\s]+$/u, '').trim();
  if (!withoutTrailingPunct) return true;
  if (PLACEHOLDER_ARTIFACT_RE.test(withoutTrailingPunct)) return true;

  // Fast-allow pure URLs and clean whitespace-free paths (after rejecting placeholders like N/A)
  if (!/\s/u.test(cleaned) && (PURE_URL_RE.test(cleaned) || PURE_PATH_RE.test(cleaned))) {
    return false;
  }

  if (LEADING_ZH_NOISE_ARTIFACT_RE.test(withoutTrailingPunct)) return true;
  if (LEADING_EN_NOISE_ARTIFACT_RE.test(withoutTrailingPunct)) return true;
  if (INLINE_NOISE_ARTIFACT_RE.test(withoutTrailingPunct)) return true;

  return false;
}

/**
 * Splits an inline artifact list (e.g. `ARTIFACTS: a.ts, b.ts`) on top-level separators
 * without breaking parenthesized annotations or natural-language noise declarations.
 */
export function splitTopLevelArtifactList(rawLine: string): string[] {
  const trimmed = rawLine.trim();
  if (!trimmed || isNoiseArtifact(trimmed)) return [];

  const parts: string[] = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let inCode = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (!inCode) {
      if (ch === '(' || ch === '（') {
        parenDepth += 1;
      } else if ((ch === ')' || ch === '）') && parenDepth > 0) {
        parenDepth -= 1;
      } else if (ch === '[' || ch === '【') {
        bracketDepth += 1;
      } else if ((ch === ']' || ch === '】') && bracketDepth > 0) {
        bracketDepth -= 1;
      } else if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        (ch === ',' || ch === '，' || ch === ';' || ch === '；')
      ) {
        const piece = current.trim();
        if (piece) parts.push(piece);
        current = '';
        continue;
      }
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Cleans, filters out read-only/placeholder noise, and deduplicates an artifact list while
 * preserving real file paths and URLs. Set `unwrapMarkdownLinks: true` to strip `[label](url)`
 * wrappers to their link target (default `false` preserves Markdown file links for display).
 */
export function sanitizeArtifacts(
  rawItems: readonly string[] | undefined,
  options?: {
    readonly maxItems?: number;
    readonly maxItemLength?: number;
    readonly unwrapMarkdownLinks?: boolean;
  },
): string[] {
  if (!rawItems || rawItems.length === 0) return [];
  const maxItems = options?.maxItems;
  const maxItemLength = options?.maxItemLength ?? 240;
  const unwrapMarkdownLinks = options?.unwrapMarkdownLinks === true;
  const seen = new Set<string>();
  const out: string[] = [];

  for (const item of rawItems) {
    if (typeof item !== 'string') continue;
    const cleaned = unwrapArtifactToken(item, { unwrapMarkdownLinks });
    if (!cleaned || cleaned.length > maxItemLength) continue;
    if (isNoiseArtifact(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (maxItems !== undefined && out.length >= maxItems) break;
  }
  return out;
}

// ---- Deliverables extraction, normalization & deterministic backfill ----

const MARKDOWN_HTTP_LINK_RE = /\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)<>]+)\)/gu;
const BARE_HTTP_URL_RE = /https?:\/\/[^\s<>()[\]{}"'`\u3000\u3001\u3002\uff0c\uff1b\uff1a\uff08\uff09\u3010\u3011]+/gu;
const URL_TEMPLATE_PLACEHOLDER_RE = /(?:\.\.\.|…|<[^>\s]+>|\$\{[^}\s]+\}|\{[A-Za-z_][\w.-]*\})/u;
const SHELL_HTTP_CMD_LINE_RE = /^\s*(?:[-*•]\s+)?(?:`?\s*)?(?:\$\s*)?(?:curl|wget|httpie|http)\s+/iu;
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

const MR_URL_RE = /\/(?:-\/)?(?:merge_requests|mr|change)\/(\d+)/iu;
const PR_URL_RE = /\/(?:pull|pulls|pull-requests)\/(\d+)/iu;
const ISSUE_URL_RE = /\/(?:issues|tickets?|bugs?)\/(\d+)/iu;
const JIRA_BROWSE_RE = /\/browse\/([A-Z][A-Z0-9]+-\d+)/u;
const PREVIEW_URL_RE = /(?:preview|staging|demo|vercel\.app|netlify\.app|pages\.dev)/iu;
const DOC_URL_RE =
  /(?:wiki|confluence|notion\.so|feishu\.cn\/(?:docx|wiki|docs)|yuque\.com|(?:^|\.)docs?\.|\/docs?\/|\.md(?:$|[?#]))/iu;

const PREVIEW_CONTEXT_RE = /(?:预览|preview|部署地址|访问地址|体验地址|staging|测试环境)/iu;
const DOC_CONTEXT_RE = /(?:文档|设计文档|方案文档|说明文档|wiki|技术方案|报告)/iu;
const GENERIC_LINK_LABEL_RE =
  /^(?:链接|查看|点击|详情|这里|地址|url|link|here|click|view|open|mr|pr|issue|![0-9]+|#[0-9]+)$/iu;

function cleanExtractedUrl(raw: string): string | undefined {
  let url = raw.trim();
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (last === ')') {
      const opens = (url.match(/\(/gu) ?? []).length;
      const closes = (url.match(/\)/gu) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
      break;
    }
    if (',.;:!?`\'"]}>，。；：！？）】」』'.includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }

  if (!url || !/^https?:\/\//iu.test(url)) return undefined;
  if (URL_TEMPLATE_PLACEHOLDER_RE.test(url)) return undefined;

  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (!host || LOCALHOST_HOSTS.has(host)) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

export function normalizeDeliverableUrlKey(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const pathname = parsed.pathname.replace(/\/+$/u, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url.trim().replace(/\/+$/u, '').toLowerCase();
  }
}

export function classifyDeliverableKind(
  url: string,
  contextText = '',
): HandoffDeliverableKind {
  if (MR_URL_RE.test(url)) return 'mr';
  if (PR_URL_RE.test(url)) return 'pr';
  if (ISSUE_URL_RE.test(url) || JIRA_BROWSE_RE.test(url) || /\/workitem\//iu.test(url)) {
    return 'issue';
  }
  if (PREVIEW_URL_RE.test(url) || PREVIEW_CONTEXT_RE.test(contextText)) return 'preview';
  if (DOC_URL_RE.test(url) || DOC_CONTEXT_RE.test(contextText)) return 'doc';
  return 'link';
}

function extractRepoNameFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const markerIdx = segments.findIndex(
      (s) =>
        s === '-' ||
        s === 'merge_requests' ||
        s === 'pull' ||
        s === 'pulls' ||
        s === 'pull-requests' ||
        s === 'issues' ||
        s === 'change',
    );
    if (markerIdx >= 1) {
      return segments[markerIdx - 1];
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function inferDeliverableLabelFromUrl(url: string, kind: HandoffDeliverableKind): string {
  const repo = extractRepoNameFromUrl(url);
  const mrMatch = MR_URL_RE.exec(url);
  if (mrMatch?.[1]) {
    return repo ? `${repo} MR !${mrMatch[1]}` : `MR !${mrMatch[1]}`;
  }
  const prMatch = PR_URL_RE.exec(url);
  if (prMatch?.[1]) {
    return repo ? `${repo} PR #${prMatch[1]}` : `PR #${prMatch[1]}`;
  }
  const issueMatch = ISSUE_URL_RE.exec(url);
  if (issueMatch?.[1]) {
    return repo ? `${repo} Issue #${issueMatch[1]}` : `Issue #${issueMatch[1]}`;
  }
  const jiraMatch = JIRA_BROWSE_RE.exec(url);
  if (jiraMatch?.[1]) {
    return jiraMatch[1];
  }
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const tail = segments.slice(-2).join('/');
    const base = tail ? `${parsed.host}/${tail}` : parsed.host;
    if (kind === 'preview') return `预览：${base.slice(0, 56)}`;
    if (kind === 'doc') return `文档：${base.slice(0, 56)}`;
    return base.slice(0, 64);
  } catch {
    return url.slice(0, 64);
  }
}

function cleanInlineCellOrLabel(raw: string): string {
  return raw
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

function buildTableRowDeliverableLabel(
  line: string,
  linkText: string | undefined,
  url: string,
  kind: HandoffDeliverableKind,
): string {
  const cells = line
    .trim()
    .replace(/^\|/u, '')
    .replace(/\|$/u, '')
    .split('|')
    .map((c) => c.trim());

  const subjectCell = cells
    .map((c) => ({ raw: c, clean: cleanInlineCellOrLabel(c) }))
    .find(
      ({ raw, clean }) =>
        clean.length > 0 &&
        clean.length <= 48 &&
        !raw.includes('http://') &&
        !raw.includes('https://') &&
        !/^[-:]+$/u.test(clean) &&
        !/^(?:open|opened|merged|closed|draft|ready|review|待合入|已创建|进行中)$/iu.test(clean),
    )?.clean;

  const cleanLinkText = linkText ? cleanInlineCellOrLabel(linkText) : '';
  const urlDefault = inferDeliverableLabelFromUrl(url, kind);

  if (cleanLinkText && !GENERIC_LINK_LABEL_RE.test(cleanLinkText) && !/^https?:\/\//iu.test(cleanLinkText)) {
    if (subjectCell && !cleanLinkText.toLowerCase().includes(subjectCell.toLowerCase())) {
      return `${subjectCell} ${cleanLinkText}`.slice(0, 72);
    }
    return cleanLinkText.slice(0, 72);
  }

  if (subjectCell) {
    if (urlDefault.toLowerCase().startsWith(subjectCell.toLowerCase())) {
      return urlDefault.slice(0, 72);
    }
    const mrMatch = MR_URL_RE.exec(url);
    if (mrMatch?.[1]) return `${subjectCell} MR !${mrMatch[1]}`.slice(0, 72);
    const prMatch = PR_URL_RE.exec(url);
    if (prMatch?.[1]) return `${subjectCell} PR #${prMatch[1]}`.slice(0, 72);
    const issueMatch = ISSUE_URL_RE.exec(url);
    if (issueMatch?.[1]) return `${subjectCell} Issue #${issueMatch[1]}`.slice(0, 72);
    if (cleanLinkText && /^[!#]\d+$/u.test(cleanLinkText)) {
      const tag = kind === 'mr' ? 'MR ' : kind === 'pr' ? 'PR ' : kind === 'issue' ? 'Issue ' : '';
      return `${subjectCell} ${tag}${cleanLinkText}`.slice(0, 72);
    }
    return `${subjectCell} (${urlDefault})`.slice(0, 72);
  }

  return urlDefault.slice(0, 72);
}

function buildLineDeliverableLabel(
  line: string,
  matchIndex: number,
  linkText: string | undefined,
  url: string,
  kind: HandoffDeliverableKind,
): string {
  const trimmed = line.trim();
  if (trimmed.startsWith('|') && trimmed.includes('|')) {
    return buildTableRowDeliverableLabel(trimmed, linkText, url, kind);
  }

  const cleanLinkText = linkText ? cleanInlineCellOrLabel(linkText) : '';
  const urlDefault = inferDeliverableLabelFromUrl(url, kind);
  if (cleanLinkText && !GENERIC_LINK_LABEL_RE.test(cleanLinkText) && !/^https?:\/\//iu.test(cleanLinkText)) {
    return cleanLinkText.slice(0, 72);
  }

  const prefixRaw = line
    .slice(0, matchIndex)
    .replace(/^\s*(?:[-*•]|\d+[.)、])\s*/u, '')
    .replace(/[\s:：—–\-（([]+$/u, '')
    .trim();
  const prefixClean = cleanInlineCellOrLabel(prefixRaw);
  if (
    prefixClean.length >= 2 &&
    prefixClean.length <= 56 &&
    !prefixClean.includes('http://') &&
    !prefixClean.includes('https://') &&
    !GENERIC_LINK_LABEL_RE.test(prefixClean)
  ) {
    if (
      (kind === 'mr' || kind === 'pr' || kind === 'issue') &&
      !/[!#]\d+/u.test(prefixClean)
    ) {
      const numMatch = MR_URL_RE.exec(url) ?? PR_URL_RE.exec(url) ?? ISSUE_URL_RE.exec(url);
      if (numMatch?.[1]) {
        const sigil = kind === 'mr' ? 'MR !' : kind === 'pr' ? 'PR #' : 'Issue #';
        return `${prefixClean} ${sigil}${numMatch[1]}`.slice(0, 72);
      }
    }
    return prefixClean.slice(0, 72);
  }

  return urlDefault.slice(0, 72);
}

/**
 * Deterministically extracts actionable http(s) deliverables (MR/PR/Issue/Preview/Doc/Link)
 * with semantic labels from raw Markdown/text while ignoring fenced code blocks, curl commands,
 * localhost URLs, and template placeholders.
 */
export function extractDeliverablesFromText(
  rawText?: string,
  options?: { readonly maxItems?: number },
): HandoffDistillDeliverable[] {
  if (!rawText || !rawText.trim()) return [];
  const maxItems = options?.maxItems ?? 16;
  const lines = rawText.replace(/\r\n/gu, '\n').split('\n');
  const byKey = new Map<string, HandoffDistillDeliverable>();
  const order: string[] = [];
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  const upsert = (item: HandoffDistillDeliverable): void => {
    const key = normalizeDeliverableUrlKey(item.url);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, item);
      order.push(key);
      return;
    }
    // Prefer richer label / more specific kind
    const existingGeneric = existing.label === existing.url || existing.label.startsWith('http');
    const nextBetterLabel = existingGeneric && !item.label.startsWith('http');
    const nextBetterKind = existing.kind === 'link' && item.kind && item.kind !== 'link';
    if (nextBetterLabel || nextBetterKind) {
      byKey.set(key, {
        label: nextBetterLabel ? item.label : existing.label,
        url: existing.url,
        ...(nextBetterKind ? { kind: item.kind } : existing.kind ? { kind: existing.kind } : {}),
        ...(existing.detail ? { detail: existing.detail } : item.detail ? { detail: item.detail } : {}),
      });
    }
  };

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
      continue;
    }
    if (activeFenceChar) continue;
    if (!line.includes('http://') && !line.includes('https://')) continue;
    if (SHELL_HTTP_CMD_LINE_RE.test(line)) continue;

    const coveredRanges: Array<{ readonly start: number; readonly end: number }> = [];
    MARKDOWN_HTTP_LINK_RE.lastIndex = 0;
    let mdMatch: RegExpExecArray | null;
    while ((mdMatch = MARKDOWN_HTTP_LINK_RE.exec(line)) !== null) {
      coveredRanges.push({ start: mdMatch.index, end: mdMatch.index + mdMatch[0].length });
      const cleanedUrl = cleanExtractedUrl(mdMatch[2] ?? '');
      if (!cleanedUrl) continue;
      const kind = classifyDeliverableKind(cleanedUrl, line);
      const label = buildLineDeliverableLabel(line, mdMatch.index, mdMatch[1], cleanedUrl, kind);
      upsert({ label, url: cleanedUrl, kind });
    }

    BARE_HTTP_URL_RE.lastIndex = 0;
    let bareMatch: RegExpExecArray | null;
    while ((bareMatch = BARE_HTTP_URL_RE.exec(line)) !== null) {
      const idx = bareMatch.index;
      if (coveredRanges.some((r) => idx >= r.start && idx < r.end)) continue;
      // Skip template URLs like https://gitlab.example.com/<group>/<repo> or https://host/${id}
      const nextChar = line[idx + bareMatch[0].length] ?? '';
      const nextTwo = line.slice(idx + bareMatch[0].length, idx + bareMatch[0].length + 2);
      if (nextChar === '<' || nextChar === '{' || nextTwo === '${') continue;
      const cleanedUrl = cleanExtractedUrl(bareMatch[0]);
      if (!cleanedUrl) continue;
      const kind = classifyDeliverableKind(cleanedUrl, line);
      const label = buildLineDeliverableLabel(line, idx, undefined, cleanedUrl, kind);
      upsert({ label, url: cleanedUrl, kind });
    }
  }

  return order
    .slice(0, maxItems)
    .map((key) => byKey.get(key)!)
    .filter(Boolean);
}

/**
 * Validates LLM-emitted deliverables and deterministically backfills any actionable URLs
 * extracted from the original reply/sources so full URLs are 100% preserved.
 */
export function mergeDeliverables(
  primary: readonly HandoffDistillDeliverable[] | undefined,
  fallbackSources: readonly (string | undefined)[],
  options?: { readonly maxItems?: number },
): HandoffDistillDeliverable[] {
  const maxItems = options?.maxItems ?? 16;
  const byKey = new Map<string, HandoffDistillDeliverable>();
  const order: string[] = [];

  const add = (item: HandoffDistillDeliverable): void => {
    const cleanedUrl = cleanExtractedUrl(item.url);
    if (!cleanedUrl) return;
    const key = normalizeDeliverableUrlKey(cleanedUrl);
    const kind = item.kind ?? classifyDeliverableKind(cleanedUrl, item.label);
    const cleanLabel = cleanInlineCellOrLabel(item.label) || inferDeliverableLabelFromUrl(cleanedUrl, kind);
    const detail = item.detail?.trim() ? cleanInlineCellOrLabel(item.detail).slice(0, 120) : undefined;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        label: cleanLabel.slice(0, 72),
        url: cleanedUrl,
        kind,
        ...(detail ? { detail } : {}),
      });
      order.push(key);
    } else if (existing.label.startsWith('http') && !cleanLabel.startsWith('http')) {
      byKey.set(key, {
        ...existing,
        label: cleanLabel.slice(0, 72),
      });
    }
  };

  for (const item of primary ?? []) {
    if (!item || typeof item.url !== 'string') continue;
    add(item);
  }

  for (const src of fallbackSources) {
    if (!src || !src.trim()) continue;
    for (const extracted of extractDeliverablesFromText(src, { maxItems: maxItems * 2 })) {
      add(extracted);
    }
  }

  return order
    .slice(0, maxItems)
    .map((key) => byKey.get(key)!)
    .filter(Boolean);
}

export function formatDeliverableBullet(item: HandoffDistillDeliverable): string {
  const label = cleanInlineCellOrLabel(item.label) || item.url;
  const detail = item.detail?.trim() ? ` — ${item.detail.trim()}` : '';
  return `- **${label}**：${item.url}${detail}`;
}

// ---- Actionable links & Usage commands extraction (for Ctrl+L panel & click actions) ----

export type InboxActionableItemKind = 'url' | 'command';

export interface InboxActionableItem {
  readonly id: string;
  readonly kind: InboxActionableItemKind;
  readonly label: string;
  readonly value: string;
  readonly category: HandoffDeliverableKind | 'usage_cmd';
  readonly detail?: string;
}

const RUNNABLE_COMMAND_LEAD_RE =
  /^(?:(?:[A-Z_][A-Z0-9_]*=\S+\s+)*)(?:python3?|node|tsx|ts-node|npm|npx|pnpm|yarn|bun|uv|pip3?|pytest|vitest|go|cargo|make|just|mise|git|gh|glab|grepom|docker|docker-compose|kubectl|helm|kustomize|terraform|sops|curl|wget|bash|sh|zsh|orc|dotf|senv|systemctl|journalctl|ssh|scp|rsync|\.\/[\w./-]+|\$[a-z][a-z0-9_-]*)(?:\s|$)/iu;

const PLAIN_RUNNABLE_COMMAND_RE =
  /(?:^|[\s:：])((?:python3?|node|tsx|ts-node|npm|npx|pnpm|yarn|bun|uv|pip3?|pytest|vitest|go|cargo|make|just|mise|git|gh|glab|grepom|docker|docker-compose|kubectl|helm|kustomize|terraform|sops|orc|dotf|senv|\.\/[\w./-]+)\s+[^\n`（()）;；。，,]+)/gu;

const PLACEHOLDER_USAGE_LINE_RE =
  /^(?:无|暂无|没有|无变更|无新增|无新增用法|无新用法|无新功能|不适用|略|none|\(none\)|n\/a|na|null|nil|no\s+(?:usage|changes?)|not\s+applicable|-+|—+|–+)$/iu;

function isPlaceholderUsageLine(line: string): boolean {
  const cleaned = line
    .trim()
    .replace(/^\s*[-*•]\s+/u, '')
    .replace(/^\*\*(.+)\*\*$/u, '$1')
    .replace(/^`(.+)`$/u, '$1')
    .trim()
    .replace(/[。.!！;；\s]+$/u, '')
    .trim();
  if (!cleaned) return true;
  return PLACEHOLDER_USAGE_LINE_RE.test(cleaned);
}

function isPlaceholderUsageBlock(text?: string): boolean {
  if (!text) return true;
  const nonEmpty = text
    .replace(/\r\n/gu, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (nonEmpty.length === 0) return true;
  return nonEmpty.every(isPlaceholderUsageLine);
}

function looksLikeRunnableCommand(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 4 || trimmed.length > 260) return false;
  if (/^https?:\/\//iu.test(trimmed)) return false;
  if (trimmed.startsWith('--') || trimmed.startsWith('-')) return false;
  // Require at least one argument/subcommand OR an explicit `$cmd` / `./script` invocation
  if (/^\$[a-z][a-z0-9_-]*(?:\s+\S+)?/iu.test(trimmed)) return true;
  if (/^\.\/[\w./-]+/u.test(trimmed)) return true;
  if (!/\s/u.test(trimmed)) return false;
  return RUNNABLE_COMMAND_LEAD_RE.test(trimmed);
}

/**
 * Extracts an explicit `Usage` / `使用方式` section (supporting `Usage：`, `**Usage**：`,
 * `## Usage`, etc.) from raw assistant text along with the remaining text outside Usage.
 * Returns empty `items` when no explicit Usage section exists or it is only a placeholder.
 */
export function extractUsageSectionFromRawText(
  rawText?: string,
  options?: { readonly maxItems?: number },
): {
  readonly items: readonly string[];
  readonly textWithoutUsage: string;
} {
  if (!rawText || !rawText.trim()) {
    return { items: [], textWithoutUsage: rawText ?? '' };
  }
  const maxItems = options?.maxItems ?? 8;
  const lines = rawText.replace(/\r\n/gu, '\n').split('\n');
  const keptLines: string[] = [];
  const usageLines: string[] = [];
  let inUsage = false;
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
      if (inUsage) usageLines.push(line);
      else keptLines.push(line);
      continue;
    }

    if (!activeFenceChar) {
      const usageMatch = USAGE_SECTION_HEADER_RE.exec(line);
      if (usageMatch) {
        inUsage = true;
        const inlineRest = (usageMatch[1] ?? '').trim();
        if (inlineRest) usageLines.push(inlineRest);
        continue;
      }
      if (inUsage && USAGE_SECTION_STOP_RE.test(line)) {
        inUsage = false;
      }
    }

    if (inUsage) {
      usageLines.push(line);
    } else {
      keptLines.push(line);
    }
  }

  if (usageLines.length === 0) {
    return { items: [], textWithoutUsage: rawText };
  }

  const rawBody = usageLines.join('\n').trim();
  if (isPlaceholderUsageBlock(rawBody)) {
    return { items: [], textWithoutUsage: keptLines.join('\n').trim() };
  }

  // Keep fenced code blocks intact as a single block; otherwise split clean bullets
  if (/```/u.test(rawBody)) {
    return { items: [rawBody], textWithoutUsage: keptLines.join('\n').trim() };
  }

  const items: string[] = [];
  for (const rawLine of usageLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const bullet = /^\s*[-*•]\s+(.+)$/u.exec(rawLine);
    if (bullet?.[1]) {
      const content = bullet[1].trim();
      if (!isPlaceholderUsageLine(content)) items.push(content);
    } else if (items.length > 0 && /^\s{2,}/u.test(rawLine)) {
      items[items.length - 1] = `${items[items.length - 1]!} ${trimmed}`;
    } else if (!isPlaceholderUsageLine(trimmed)) {
      items.push(trimmed);
    }
  }

  return {
    items: items.slice(0, maxItems),
    textWithoutUsage: keptLines.join('\n').trim(),
  };
}

/**
 * Shared helper to extract explicit Usage bullet items from raw text (`Usage：`, `**Usage**：`,
 * `## Usage`, etc.). Returns an empty array for pure investigation / non-Usage text.
 */
export function extractUsageBulletsFromText(
  rawText?: string,
  options?: { readonly maxItems?: number },
): string[] {
  return [...extractUsageSectionFromRawText(rawText, options).items];
}

function extractUsageLinesFromRawText(rawText?: string): string[] {
  if (!rawText || !rawText.trim()) return [];
  const lines = rawText.replace(/\r\n/gu, '\n').split('\n');
  const out: string[] = [];
  let inUsage = false;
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
      if (inUsage) out.push(line);
      continue;
    }

    if (!activeFenceChar) {
      const usageMatch = USAGE_SECTION_HEADER_RE.exec(line);
      if (usageMatch) {
        inUsage = true;
        const inlineRest = (usageMatch[1] ?? '').trim();
        if (inlineRest) out.push(inlineRest);
        continue;
      }
      if (inUsage && USAGE_SECTION_STOP_RE.test(line)) {
        inUsage = false;
      }
    }

    if (inUsage) {
      out.push(line);
    }
  }
  return out;
}

function extractUsageCommandsFromSources(sources: readonly (string | undefined)[]): Array<{
  readonly label: string;
  readonly command: string;
}> {
  const seen = new Set<string>();
  const out: Array<{ readonly label: string; readonly command: string }> = [];

  const pushCmd = (cmdRaw: string, contextLabel?: string): boolean => {
    const cmd = cmdRaw
      .replace(/^\$\s+/u, '')
      .replace(/[。，,；;:：\s]+$/u, '')
      .trim();
    if (!looksLikeRunnableCommand(cmd)) return false;
    const key = cmd.toLowerCase();
    if (seen.has(key)) return true;
    seen.add(key);
    const label = contextLabel && contextLabel.length >= 2
      ? contextLabel.slice(0, 48)
      : `Usage 命令 ${out.length + 1}`;
    out.push({ label, command: cmd });
    return true;
  };

  for (const src of sources) {
    const usageLines = extractUsageLinesFromRawText(src);
    if (usageLines.length === 0) continue;

    let inFence = false;
    for (const line of usageLines) {
      if (/^\s{0,3}(?:`{3,}|~{3,})/u.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          pushCmd(trimmed);
        }
        continue;
      }
      const leadLabel = line
        .replace(/^\s*[-*•]\s*/u, '')
        .split(/[:：]/u)[0]
        ?.replace(/[`*]/gu, '')
        .trim();
      const contextLabel =
        leadLabel && leadLabel.length <= 36 && !leadLabel.includes(' ')
          ? leadLabel
          : leadLabel && leadLabel.length <= 36 && !looksLikeRunnableCommand(leadLabel)
            ? leadLabel
            : undefined;
      let matchedBacktickCmd = false;
      const inlineCodeRe = /`([^`\n]{4,260})`/gu;
      let m: RegExpExecArray | null;
      while ((m = inlineCodeRe.exec(line)) !== null) {
        if (m[1] && pushCmd(m[1], contextLabel)) {
          matchedBacktickCmd = true;
        }
      }
      // Fallback for un-backticked commands inside explicit Usage bullets (e.g. `执行 python3 scripts/sync_menu.py ...`)
      if (!matchedBacktickCmd) {
        PLAIN_RUNNABLE_COMMAND_RE.lastIndex = 0;
        let pm: RegExpExecArray | null;
        while ((pm = PLAIN_RUNNABLE_COMMAND_RE.exec(line)) !== null) {
          if (pm[1]) {
            pushCmd(pm[1], contextLabel);
          }
        }
      }
    }
  }

  return out.slice(0, 12);
}

/**
 * Aggregates all actionable links (Deliverables + body URLs + fallback full reply URLs) and
 * runnable Usage commands for the Task Inbox `Ctrl+L` Links & Commands panel.
 * Falls back to `fallbackReplyText`'s explicit Usage section when `summaryMarkdown` yields no Usage commands.
 */
export function extractInboxActionableItems(options: {
  readonly summaryMarkdown: string;
  readonly fallbackReplyText?: string;
  readonly artifacts?: readonly string[];
}): InboxActionableItem[] {
  const deliverables = mergeDeliverables(
    undefined,
    [options.summaryMarkdown, options.fallbackReplyText, ...(options.artifacts ?? [])],
    { maxItems: 20 },
  );
  const summaryCommands = extractUsageCommandsFromSources([options.summaryMarkdown]);
  const commands =
    summaryCommands.length > 0
      ? summaryCommands
      : extractUsageCommandsFromSources([options.fallbackReplyText]);

  const items: InboxActionableItem[] = [];
  for (const d of deliverables) {
    items.push({
      id: String(items.length + 1),
      kind: 'url',
      label: d.label,
      value: d.url,
      category: d.kind ?? 'link',
      ...(d.detail ? { detail: d.detail } : {}),
    });
  }
  for (const cmd of commands) {
    items.push({
      id: String(items.length + 1),
      kind: 'command',
      label: cmd.label,
      value: cmd.command,
      category: 'usage_cmd',
    });
  }
  return items;
}

// ---- Protected-middle clipping for handoff_distill & DecisionService prompt bodies ----

const USAGE_HEADING_KEYWORDS =
  '(?:Usage|使用方式|使用方法|使用说明|用法|如何启用|启用方式|验证与使用)';

export const USAGE_SECTION_HEADER_RE = new RegExp(
  `^\\s*(?:\\*\\*${USAGE_HEADING_KEYWORDS}(?:[\\s/／（(][^*\\n]{0,24})?\\*\\*\\s*[:：]?|#{1,4}\\s+(?:(?:\\d+[.)、.]|[一二三四五六七八九十]+[、.])\\s*)?${USAGE_HEADING_KEYWORDS}(?:[\\s/／（(][^\\n]{0,30})?\\s*[:：]?|${USAGE_HEADING_KEYWORDS}\\s*[:：])\\s*(.*)$`,
  'iu',
);

export const USAGE_SECTION_STOP_RE =
  /^\s*(?:\*\*(?:结论|交付产物|交付物|处置方案|关键产出|需关注与下一步|产物|Conclusion|Deliverables?|Dispositions?|Key Outputs?|Next(?: Steps?)?|Pending Confirmation|Artifacts?)\*\*\s*[:：]?|#{1,4}\s+\S)/iu;

const PROTECTED_DELIVERABLE_LINE_RE =
  /(?:https?:\/\/[^\s<>()[\]{}"'`]+|^\s*\|[^\n]*(?:merge_requests|pull|issues|!\d+|#\d+)[^\n]*\|)/iu;

interface ProtectedLineMask {
  readonly isDeliverable: boolean[];
  readonly isUsage: boolean[];
}

function classifyProtectedLines(lines: readonly string[]): ProtectedLineMask {
  const isDeliverable = new Array<boolean>(lines.length).fill(false);
  const isUsage = new Array<boolean>(lines.length).fill(false);

  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;
  let inUsage = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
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
      if (inUsage) isUsage[i] = true;
      continue;
    }

    if (!activeFenceChar) {
      if (USAGE_SECTION_HEADER_RE.test(line)) {
        inUsage = true;
        isUsage[i] = true;
        continue;
      }
      if (inUsage && USAGE_SECTION_STOP_RE.test(line)) {
        inUsage = false;
      }
    }

    if (inUsage) {
      isUsage[i] = true;
    }

    if (!activeFenceChar && !SHELL_HTTP_CMD_LINE_RE.test(line)) {
      if (PROTECTED_DELIVERABLE_LINE_RE.test(line)) {
        // Ignore pure localhost URL lines outside Usage
        const urls = line.match(BARE_HTTP_URL_RE) ?? [];
        const hasActionableUrl =
          urls.length === 0 || urls.some((u) => cleanExtractedUrl(u) !== undefined);
        if (hasActionableUrl) {
          isDeliverable[i] = true;
        }
      }
    }
  }

  return { isDeliverable, isUsage };
}

function sliceHeadAtLineBoundary(lines: readonly string[], maxChars: number): {
  readonly endLine: number;
  readonly text: string;
} {
  let len = 0;
  let endLine = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const add = (i > 0 ? 1 : 0) + lines[i]!.length;
    if (len + add > maxChars) break;
    len += add;
    endLine = i + 1;
  }
  if (endLine === 0 && lines.length > 0) {
    // First line itself exceeds budget: keep a safe prefix (never bisecting an http URL)
    const first = lines[0]!;
    if (first.includes('http://') || first.includes('https://')) {
      return { endLine: 1, text: first };
    }
    return { endLine: 0, text: first.slice(0, maxChars).trimEnd() };
  }
  return { endLine, text: lines.slice(0, endLine).join('\n').trimEnd() };
}

function sliceTailAtLineBoundary(
  lines: readonly string[],
  minStartLine: number,
  maxChars: number,
): {
  readonly startLine: number;
  readonly text: string;
} {
  let len = 0;
  let startLine = lines.length;
  for (let i = lines.length - 1; i >= minStartLine; i -= 1) {
    const add = (startLine < lines.length ? 1 : 0) + lines[i]!.length;
    if (len + add > maxChars) break;
    len += add;
    startLine = i;
  }
  if (startLine === lines.length && lines.length > minStartLine) {
    const last = lines[lines.length - 1]!;
    if (last.includes('http://') || last.includes('https://')) {
      return { startLine: lines.length - 1, text: last };
    }
    return { startLine: lines.length, text: last.slice(-maxChars).trimStart() };
  }
  return { startLine, text: lines.slice(startLine).join('\n').trimStart() };
}

/**
 * Clips long prompt/reply text with 72/28 head/tail retention while extracting and protecting
 * any omitted middle deliverable/URL lines (MR/PR/Issue/http(s) table or list rows) and Usage
 * sections so neither deliverable URLs nor Usage instructions are amputated.
 */
export function clipPreservingDeliverablesAndUsage(
  text: string,
  maxChars: number,
): string {
  const normalized = text.replace(/\r\n/gu, '\n');
  if (normalized.length <= maxChars) return normalized;

  const lines = normalized.split('\n');
  const { isDeliverable, isUsage } = classifyProtectedLines(lines);

  const hasAnyProtected = isDeliverable.some(Boolean) || isUsage.some(Boolean);
  if (!hasAnyProtected) {
    const markerReserve = 48;
    const usable = Math.max(200, maxChars - markerReserve);
    const headChars = Math.floor(usable * 0.72);
    const tailChars = Math.max(120, usable - headChars);
    const omitted = Math.max(0, normalized.length - headChars - tailChars);
    const marker = `\n...[已裁剪中间 ${omitted} 字符]...\n`;
    const combined = `${normalized.slice(0, headChars).trimEnd()}${marker}${normalized.slice(-tailChars).trimStart()}`;
    return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
  }

  // Initial 72/28 line-aligned split to check whether any protected lines fall in the middle
  const baseUsable = Math.max(200, maxChars - 56);
  const initHead = sliceHeadAtLineBoundary(lines, Math.floor(baseUsable * 0.72));
  const initTail = sliceTailAtLineBoundary(lines, initHead.endLine, Math.max(120, baseUsable - Math.floor(baseUsable * 0.72)));

  const collectMiddleProtected = (headEnd: number, tailStart: number): {
    readonly deliverableLines: string[];
    readonly usageLines: string[];
  } => {
    const deliverableLines: string[] = [];
    const usageLines: string[] = [];
    const seenDeliverable = new Set<string>();

    // Check if headEnd or tailStart sliced an active Usage section in half
    let usageStart = headEnd;
    if (tailStart < lines.length && isUsage[tailStart] && tailStart > 0 && isUsage[tailStart - 1]) {
      // Usage continues into tail; include the opening lines of that Usage section if omitted
      let back = tailStart - 1;
      while (back > 0 && isUsage[back - 1]) back -= 1;
      if (back >= headEnd) {
        usageStart = Math.min(usageStart, back);
      }
    }

    for (let i = Math.min(headEnd, usageStart); i < tailStart; i += 1) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (isUsage[i]) {
        usageLines.push(line);
      }
      if (isDeliverable[i] && !isUsage[i]) {
        if (!seenDeliverable.has(trimmed)) {
          seenDeliverable.add(trimmed);
          deliverableLines.push(line);
        }
      }
    }
    return { deliverableLines, usageLines };
  };

  const initialMiddle = collectMiddleProtected(initHead.endLine, initTail.startLine);
  if (initialMiddle.deliverableLines.length === 0 && initialMiddle.usageLines.length === 0) {
    // All protected lines are already preserved inside head or tail!
    const omitted = Math.max(0, normalized.length - initHead.text.length - initTail.text.length);
    const marker = `\n...[已裁剪中间 ${omitted} 字符]...\n`;
    const combined = `${initHead.text}${marker}${initTail.text}`;
    return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
  }

  // Reserve budget for protected middle lines (never truncating any deliverable URL line)
  const buildProtectedBlock = (
    deliverableLines: readonly string[],
    usageLines: readonly string[],
    usageCharCap: number,
  ): string => {
    const sections: string[] = [];
    if (deliverableLines.length > 0) {
      sections.push('[已保留中段交付链接]', ...deliverableLines);
    }
    if (usageLines.length > 0) {
      const keptUsage: string[] = [];
      let usageChars = 0;
      for (const uLine of usageLines) {
        const nextLen = usageChars + (keptUsage.length > 0 ? 1 : 0) + uLine.length;
        if (keptUsage.length >= 2 && nextLen > usageCharCap) {
          keptUsage.push('...[Usage 节选]...');
          break;
        }
        keptUsage.push(uLine);
        usageChars = nextLen;
      }
      sections.push('[已保留中段 Usage]', ...keptUsage);
    }
    return sections.join('\n');
  };

  const usageBudget = Math.max(450, Math.floor(maxChars * 0.36));
  const initialProtectedBlock = buildProtectedBlock(
    initialMiddle.deliverableLines,
    initialMiddle.usageLines,
    usageBudget,
  );

  const markerReserve = 96;
  const remainingForHeadTail = Math.max(360, maxChars - initialProtectedBlock.length - markerReserve);
  const adjHeadBudget = Math.max(220, Math.floor(remainingForHeadTail * 0.68));
  const adjTailBudget = Math.max(140, remainingForHeadTail - adjHeadBudget);

  const finalHead = sliceHeadAtLineBoundary(lines, adjHeadBudget);
  const finalTail = sliceTailAtLineBoundary(lines, finalHead.endLine, adjTailBudget);
  const finalMiddle = collectMiddleProtected(finalHead.endLine, finalTail.startLine);
  const protectedBlock = buildProtectedBlock(
    finalMiddle.deliverableLines,
    finalMiddle.usageLines,
    usageBudget,
  );

  const omittedTotal = Math.max(
    0,
    normalized.length - finalHead.text.length - finalTail.text.length - protectedBlock.length,
  );
  const parts: string[] = [];
  if (finalHead.text) parts.push(finalHead.text);
  parts.push(`...[已裁剪中间约 ${omittedTotal} 字符，以下保留关键链接/Usage]...`);
  if (protectedBlock) parts.push(protectedBlock);
  if (finalTail.text) {
    parts.push('...[尾部原文]...');
    parts.push(finalTail.text);
  }
  return parts.join('\n');
}

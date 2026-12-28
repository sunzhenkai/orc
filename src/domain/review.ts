import type { ReasoningEffort } from './types.js';

export const REVIEW_ENGINES = ['builtin', 'acp'] as const;
export type ReviewEngine = (typeof REVIEW_ENGINES)[number];

export const REVIEW_SCOPE_MODES = ['uncommitted', 'default-branch', 'commit', 'range'] as const;
export type ReviewScopeMode = (typeof REVIEW_SCOPE_MODES)[number];

export const REVIEW_PRIORITIES = ['P0', 'P1', 'P2', 'P3', 'P4'] as const;
export type ReviewPriority = (typeof REVIEW_PRIORITIES)[number];

export const REVIEW_EVIDENCE_LEVELS = ['reproduced', 'traced', 'unconfirmed'] as const;
export type ReviewEvidenceLevel = (typeof REVIEW_EVIDENCE_LEVELS)[number];

export type ReviewRecommendation = 'uncommitted' | 'default-branch' | 'ask' | 'nothing';

export interface ReviewPreferences {
  readonly defaultEngine?: ReviewEngine;
  readonly saveByDefault?: boolean;
}

export const DEFAULT_REVIEW_PREFERENCES: ReviewPreferences = {
  saveByDefault: false,
};

export interface ReviewFileEntry {
  readonly path: string;
  readonly status: string;
  readonly insertions: number;
  readonly deletions: number;
}

export interface ReviewExcludedFileEntry extends ReviewFileEntry {
  readonly reason: string;
}

export interface GitReviewInspection {
  readonly gitRoot: string;
  readonly repoName: string;
  readonly branch: string;
  readonly defaultBranch: string;
  readonly comparisonRef: string;
  readonly onDefaultBranch: boolean;
  readonly hasCommits: boolean;
  readonly dirty: boolean;
  readonly dirtyPaths: readonly string[];
  readonly aheadOfDefault: number;
  readonly guidelines: readonly string[];
  readonly recommendation: ReviewRecommendation;
  readonly reason: string;
}

export interface GitReviewPreview {
  readonly gitRoot: string;
  readonly repoName: string;
  readonly mode: ReviewScopeMode;
  readonly branch: string;
  readonly defaultBranch: string;
  readonly comparisonRef: string;
  readonly fromRef?: string;
  readonly toRef?: string;
  readonly mergeBase?: string;
  readonly commit?: string;
  readonly guidelines: readonly string[];
  readonly reviewableFiles: readonly ReviewFileEntry[];
  readonly excludedFiles: readonly ReviewExcludedFileEntry[];
  readonly summary: {
    readonly reviewable: number;
    readonly excluded: number;
    readonly insertions: number;
    readonly deletions: number;
  };
}

export interface ReviewGuidelineFile {
  readonly path: string;
  readonly content: string;
  readonly truncated: boolean;
}

export interface ReviewDiffSnapshot {
  readonly preview: GitReviewPreview;
  readonly guidelines: readonly ReviewGuidelineFile[];
  readonly diffText: string;
  readonly diffTruncated: boolean;
  readonly diffTotalBytes: number;
}

export interface ReviewEvidence {
  readonly level: ReviewEvidenceLevel;
  readonly detail: string;
}

export interface ReviewFinding {
  readonly path: string;
  readonly start_line?: number;
  readonly end_line?: number;
  readonly priority: ReviewPriority;
  readonly category?: string;
  readonly title?: string;
  readonly content: string;
  readonly evidence?: ReviewEvidence;
  readonly existing_code?: string;
  readonly suggestion_code?: string;
}

export type AcpReviewDiscoverySource =
  | 'live_commands'
  | 'probed_commands'
  | 'known_adapter'
  | 'none';

export interface AcpReviewCommandResolution {
  readonly supported: boolean;
  readonly acpAgentId: string;
  readonly commandName?: string;
  readonly invocation?: string;
  readonly discoverySource: AcpReviewDiscoverySource;
  readonly advertisedCommands: readonly string[];
  readonly reason?: string;
  readonly note?: string;
}

export interface ReviewReportMeta {
  readonly repo: string;
  readonly gitRoot: string;
  readonly mode: ReviewScopeMode;
  readonly date: string;
  readonly changeName: string;
  readonly branch: string;
  readonly defaultBranch: string;
  readonly comparisonRef?: string;
  readonly from?: string;
  readonly to?: string;
  readonly mergeBase?: string;
  readonly commit?: string;
  readonly guidelines: readonly string[];
  readonly reviewableFiles: number;
  readonly excludedFiles: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly contextNote?: string;
}

export interface ReviewSavedFiles {
  readonly outDir: string;
  readonly reviewPath: string;
  readonly summaryPath: string;
  readonly rawPath: string;
  readonly indexPath: string;
}

export interface ReviewReport {
  readonly engine: ReviewEngine;
  readonly acpCommand?: string;
  readonly acpDiscoverySource?: AcpReviewDiscoverySource;
  readonly status: 'complete' | 'partial' | 'empty' | 'error';
  readonly sessionId: string;
  readonly agentRef: string;
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly meta: ReviewReportMeta;
  readonly summary: {
    readonly filesReviewed: number;
    readonly findings: number;
    readonly counts: Record<ReviewPriority, number>;
    readonly missingEvidence: readonly string[];
    readonly durationMs: number;
  };
  readonly findings: readonly ReviewFinding[];
  readonly warnings: readonly string[];
  readonly message: string;
  readonly rawOutput: string;
  readonly structuredParsed: boolean;
  readonly explicitNoFindings: boolean;
  readonly savedFiles?: ReviewSavedFiles;
}

export type ParsedReviewCommand =
  | {
      readonly action: 'inspect';
      readonly cwd?: string;
    }
  | {
      readonly action: 'probe';
      readonly agentSpec?: string;
      readonly cwd?: string;
    }
  | {
      readonly action: 'prefs';
      readonly subAction: 'show' | 'set' | 'reset';
      readonly defaultEngine?: ReviewEngine | null;
      readonly saveByDefault?: boolean;
    }
  | {
      readonly action: 'run';
      readonly interactive: boolean;
      readonly mode?: ReviewScopeMode;
      readonly commit?: string;
      readonly fromRef?: string;
      readonly toRef?: string;
      readonly engine?: ReviewEngine;
      readonly agentSpec?: string;
      readonly model?: string;
      readonly effort?: ReasoningEffort;
      readonly exclude?: readonly string[];
      readonly contextNote?: string;
      readonly save?: boolean;
      readonly saveDir?: string;
      readonly full?: boolean;
      readonly cwd?: string;
    };

const EVIDENCE_LABELS: Readonly<Record<ReviewEvidenceLevel, string>> = {
  reproduced: '已复现',
  traced: '已追踪',
  unconfirmed: '待确认',
};

const SEVERITY_TO_PRIORITY: Readonly<Record<string, ReviewPriority>> = {
  critical: 'P0',
  blocker: 'P0',
  high: 'P1',
  major: 'P1',
  medium: 'P2',
  moderate: 'P2',
  minor: 'P2',
  low: 'P3',
  info: 'P3',
  nit: 'P3',
  nitpick: 'P3',
};

const P0_RE =
  /(sql\s*injection|xss|rce|auth(?:entication)?\s*bypass|越权|数据丢失|secret|凭证泄露|任意文件|路径穿越|panic\b|segfault|生产事故|\bP0\b)/iu;
const P1_RE =
  /(race|deadlock|nil\s*deref|npe|空指针|正确性|逻辑错误|并发安全|数据竞争|丢事件|broken\s*api|崩溃|crash|\bP1\b)/iu;
const P2_RE =
  /(error\s*handling|missing\s*test|缺少测试|可维护|资源泄露|timeout|重试|\bP2\b)/iu;

const EXPLICIT_NO_FINDINGS_RE =
  /(?:^|\n)\s*(?:#+\s*)?(?:no\s+(?:issues?|findings?|bugs?|problems?)\s*(?:found|detected|identified)?\.?|no\s+findings\.?|lgtm\b[^\n]*(?:no\s+issues?|clean)|未发现(?:明显)?(?:问题|缺陷|风险)|无\s*findings?)\s*(?:\n|$)/iu;

export function isReviewEngine(value: unknown): value is ReviewEngine {
  return typeof value === 'string' && (REVIEW_ENGINES as readonly string[]).includes(value);
}

export function parseReviewEngineStrict(raw: string): ReviewEngine {
  const cleaned = raw.trim().toLowerCase();
  if (isReviewEngine(cleaned)) return cleaned;
  throw new Error(
    `Invalid review engine '${raw}'. Expected one of: ${REVIEW_ENGINES.join(', ')}.`,
  );
}

export function isReviewScopeMode(value: unknown): value is ReviewScopeMode {
  return typeof value === 'string' && (REVIEW_SCOPE_MODES as readonly string[]).includes(value);
}

export function parseReviewScopeModeStrict(raw: string): ReviewScopeMode {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'branch') return 'default-branch';
  if (isReviewScopeMode(cleaned)) return cleaned;
  throw new Error(
    `Invalid review scope '${raw}'. Expected one of: uncommitted, default-branch (branch), commit, range.`,
  );
}

export function normalizeReviewPreferences(raw: unknown): ReviewPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_REVIEW_PREFERENCES };
  }
  const obj = raw as Record<string, unknown>;
  const defaultEngine = isReviewEngine(obj['defaultEngine']) ? obj['defaultEngine'] : undefined;
  const saveByDefault =
    typeof obj['saveByDefault'] === 'boolean' ? obj['saveByDefault'] : false;
  return {
    ...(defaultEngine ? { defaultEngine } : {}),
    saveByDefault,
  };
}

export function slugifyReviewPart(text: string, maxLen = 48): string {
  const out = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return (out || 'change').slice(0, maxLen).replace(/-+$/gu, '') || 'change';
}

export function buildReviewChangeName(input: {
  readonly repoName: string;
  readonly mode: ReviewScopeMode;
  readonly branch?: string;
  readonly commit?: string;
  readonly fromRef?: string;
  readonly toRef?: string;
}): string {
  const base = slugifyReviewPart(input.repoName, 32);
  if (input.mode === 'commit' && input.commit) {
    return `${base}-commit-${slugifyReviewPart(input.commit, 12)}`;
  }
  if (input.mode === 'uncommitted') {
    return `${base}-${slugifyReviewPart(input.branch || 'wip', 24)}-uncommitted`;
  }
  if (input.mode === 'default-branch') {
    return `${base}-${slugifyReviewPart(input.branch || 'branch', 24)}`;
  }
  const rangeTag = [input.fromRef, input.toRef].filter(Boolean).join('-to-');
  return `${base}-${slugifyReviewPart(rangeTag || 'range', 24)}`;
}

export function classifyReviewPriority(content: string): ReviewPriority {
  if (P0_RE.test(content)) return 'P0';
  if (P1_RE.test(content)) return 'P1';
  if (P2_RE.test(content)) return 'P2';
  return 'P3';
}

function normalizePriorityValue(
  rawPriority: unknown,
  rawSeverity: unknown,
  content: string,
): ReviewPriority {
  if (typeof rawPriority === 'string') {
    const upper = rawPriority.trim().toUpperCase();
    if ((REVIEW_PRIORITIES as readonly string[]).includes(upper)) {
      return upper as ReviewPriority;
    }
  }
  if (typeof rawSeverity === 'string') {
    const lower = rawSeverity.trim().toLowerCase();
    const mapped = SEVERITY_TO_PRIORITY[lower];
    if (mapped) return mapped;
  }
  return classifyReviewPriority(content);
}

function normalizeEvidence(raw: unknown): ReviewEvidence | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const levelRaw = typeof obj['level'] === 'string' ? obj['level'].trim().toLowerCase() : '';
  if (!(REVIEW_EVIDENCE_LEVELS as readonly string[]).includes(levelRaw)) return undefined;
  const detail = typeof obj['detail'] === 'string' ? obj['detail'].trim() : '';
  return {
    level: levelRaw as ReviewEvidenceLevel,
    detail,
  };
}

function toOptionalPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && /^\d+$/u.test(value.trim())) {
    const n = Number.parseInt(value.trim(), 10);
    return n > 0 ? n : undefined;
  }
  return undefined;
}

export function normalizeReviewFindings(rawItems: readonly unknown[]): ReviewFinding[] {
  const out: ReviewFinding[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const content =
      typeof obj['content'] === 'string'
        ? obj['content'].trim()
        : typeof obj['body'] === 'string'
          ? obj['body'].trim()
          : typeof obj['description'] === 'string'
            ? obj['description'].trim()
            : '';
    const title = typeof obj['title'] === 'string' && obj['title'].trim() ? obj['title'].trim() : undefined;
    if (!content && !title) continue;
    const effectiveContent = content || title!;
    const pathVal =
      typeof obj['path'] === 'string' && obj['path'].trim()
        ? obj['path'].trim()
        : typeof obj['file'] === 'string' && obj['file'].trim()
          ? obj['file'].trim()
          : 'unknown';
    const startLine = toOptionalPositiveInt(obj['start_line'] ?? obj['line'] ?? obj['startLine']);
    const endLine = toOptionalPositiveInt(obj['end_line'] ?? obj['endLine']);
    const priority = normalizePriorityValue(obj['priority'], obj['severity'], `${title ?? ''}\n${effectiveContent}`);
    const category =
      typeof obj['category'] === 'string' && obj['category'].trim()
        ? obj['category'].trim()
        : undefined;
    const evidence = normalizeEvidence(obj['evidence']);
    const existingCode =
      typeof obj['existing_code'] === 'string' && obj['existing_code'].trim()
        ? obj['existing_code']
        : undefined;
    const suggestionCode =
      typeof obj['suggestion_code'] === 'string' && obj['suggestion_code'].trim()
        ? obj['suggestion_code']
        : undefined;

    out.push({
      path: pathVal,
      ...(startLine !== undefined ? { start_line: startLine } : {}),
      ...(endLine !== undefined ? { end_line: endLine } : {}),
      priority,
      ...(category ? { category } : {}),
      ...(title ? { title } : {}),
      content: effectiveContent,
      ...(evidence ? { evidence } : {}),
      ...(existingCode ? { existing_code: existingCode } : {}),
      ...(suggestionCode ? { suggestion_code: suggestionCode } : {}),
    });
  }

  out.sort((a, b) => {
    const pi = REVIEW_PRIORITIES.indexOf(a.priority) - REVIEW_PRIORITIES.indexOf(b.priority);
    if (pi !== 0) return pi;
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) return pathCmp;
    return (a.start_line ?? 0) - (b.start_line ?? 0);
  });

  return out;
}

export function countReviewPriorities(
  findings: readonly ReviewFinding[],
): Record<ReviewPriority, number> {
  const counts: Record<ReviewPriority, number> = { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 };
  for (const f of findings) {
    counts[f.priority] += 1;
  }
  return counts;
}

export function formatFindingLineRef(finding: Pick<ReviewFinding, 'path' | 'start_line' | 'end_line'>): string {
  const start = finding.start_line ?? 0;
  const end = finding.end_line ?? 0;
  const p = finding.path || 'unknown';
  if (start <= 0 && end <= 0) return p;
  if (end > start && start > 0) return `${p}:${start}-${end}`;
  return `${p}:${start || end}`;
}

export function formatFindingTitle(finding: Pick<ReviewFinding, 'title' | 'content'>): string {
  const explicit = finding.title?.trim().split(/\r?\n/u)[0]?.trim();
  if (explicit) {
    return explicit.length > 120 ? `${explicit.slice(0, 120)}…` : explicit;
  }
  const first = finding.content.trim().split(/\r?\n/u)[0]?.trim() || 'Untitled finding';
  return first.length > 120 ? `${first.slice(0, 120)}…` : first;
}

export function findMissingReviewEvidence(findings: readonly ReviewFinding[]): string[] {
  const out: string[] = [];
  for (const f of findings) {
    if (f.priority !== 'P0' && f.priority !== 'P1') continue;
    if (!f.evidence || !f.evidence.level || !f.evidence.detail.trim()) {
      out.push(`[${f.priority}] ${formatFindingTitle(f)} — ${formatFindingLineRef(f)}`);
    }
  }
  return out;
}

export interface ParsedReviewModelOutput {
  readonly findings: readonly ReviewFinding[];
  readonly warnings: readonly string[];
  readonly message?: string;
  readonly structuredParsed: boolean;
  readonly explicitNoFindings: boolean;
}

function tryExtractStructuredJsonPayload(rawOutput: string): Record<string, unknown> | undefined {
  const fencedMatches: string[] = [];
  const fenceRegex = /```(?:json)?\s*\n([\s\S]*?)```/giu;
  for (const match of rawOutput.matchAll(fenceRegex)) {
    if (match[1]) fencedMatches.push(match[1].trim());
  }

  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fencedMatches[i]!;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        ('comments' in parsed || 'findings' in parsed)
      ) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // continue checking earlier blocks
    }
  }

  const trimmed = rawOutput.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        ('comments' in parsed || 'findings' in parsed)
      ) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
  }

  return undefined;
}

function tryParseTaggedMarkdownFindings(rawOutput: string): ReviewFinding[] {
  const items: Array<Record<string, unknown>> = [];
  // Match lines like: - [P1] Title — `src/foo.ts:12-20` or 1. **[P0]** Title (`src/foo.ts:42`)
  const bulletRegex =
    /^\s*(?:[-*]|\d+\.)\s+(?:\*\*)?\[(P[0-4])\](?:\*\*)?\s+([^\n]+)$/gmu;
  for (const match of rawOutput.matchAll(bulletRegex)) {
    const priority = match[1]!;
    const rest = match[2]!.trim();
    const locMatch =
      /(?:—|--|\(|at\s+)\s*`?([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?::(\d+)(?:-(\d+))?)?`?\)?\s*$/u.exec(
        rest,
      );
    const filePath = locMatch?.[1] ?? 'unknown';
    const startLine = locMatch?.[2] ? Number.parseInt(locMatch[2], 10) : undefined;
    const endLine = locMatch?.[3] ? Number.parseInt(locMatch[3], 10) : undefined;
    const title = locMatch ? rest.slice(0, locMatch.index).replace(/[—\-\s(]+$/u, '').trim() : rest;
    if (!title) continue;
    items.push({
      priority,
      path: filePath,
      ...(startLine !== undefined ? { start_line: startLine } : {}),
      ...(endLine !== undefined ? { end_line: endLine } : {}),
      title,
      content: rest,
    });
  }
  return normalizeReviewFindings(items);
}

/**
 * Parses model output from either `builtin` or `acp` review runs into normalized findings.
 * Never misreports unparsed prose findings as `No findings.`.
 */
export function parseReviewModelOutput(
  rawOutput: string,
  engine: ReviewEngine,
): ParsedReviewModelOutput {
  const payload = tryExtractStructuredJsonPayload(rawOutput);
  if (payload) {
    const rawComments = Array.isArray(payload['comments'])
      ? payload['comments']
      : Array.isArray(payload['findings'])
        ? payload['findings']
        : [];
    const findings = normalizeReviewFindings(rawComments);
    const warnings = Array.isArray(payload['warnings'])
      ? payload['warnings']
          .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
          .map((w) => w.trim())
      : [];
    const message =
      typeof payload['message'] === 'string' && payload['message'].trim()
        ? payload['message'].trim()
        : undefined;
    return {
      findings,
      warnings,
      ...(message ? { message } : {}),
      structuredParsed: true,
      explicitNoFindings: findings.length === 0,
    };
  }

  const mdFindings = tryParseTaggedMarkdownFindings(rawOutput);
  if (mdFindings.length > 0) {
    return {
      findings: mdFindings,
      warnings: [],
      structuredParsed: true,
      explicitNoFindings: false,
    };
  }

  const trimmed = rawOutput.trim();
  const explicitNoFindings = trimmed.length > 0 && EXPLICIT_NO_FINDINGS_RE.test(trimmed);
  const warnings: string[] = [];
  if (!explicitNoFindings && trimmed.length > 0) {
    warnings.push(
      engine === 'acp'
        ? 'ACP native review returned free-form output; full output is preserved verbatim below.'
        : 'Structured JSON block not found in builtin review output; raw output is preserved verbatim below.',
    );
  }
  return {
    findings: [],
    warnings,
    structuredParsed: false,
    explicitNoFindings,
  };
}

export function formatReviewScopeLabel(meta: Pick<ReviewReportMeta, 'mode' | 'from' | 'to' | 'commit'>): string {
  if (meta.from || meta.to) {
    return `\`${meta.mode}\` \`${meta.from ?? ''}\` → \`${meta.to ?? ''}\``;
  }
  if (meta.commit) {
    return `\`${meta.mode}\` \`${meta.commit.slice(0, 12)}\``;
  }
  return `\`${meta.mode}\``;
}

function formatEvidenceLine(finding: ReviewFinding): string {
  if (!finding.evidence) return '';
  const label = EVIDENCE_LABELS[finding.evidence.level];
  return `依据：${label}${finding.evidence.detail ? ` — ${finding.evidence.detail}` : ''}`;
}

function formatEvidenceFlag(finding: ReviewFinding): string {
  if (finding.evidence?.level === 'unconfirmed') return '（待确认）';
  if (
    (finding.priority === 'P0' || finding.priority === 'P1') &&
    (!finding.evidence || !finding.evidence.detail.trim())
  ) {
    return '（未标依据）';
  }
  return '';
}

export function renderReviewSummaryMarkdown(
  report: ReviewReport,
  docPath?: string,
): string {
  const counts = report.summary.counts;
  const tallyLine = REVIEW_PRIORITIES.filter(
    (k) => counts[k] > 0 || k === 'P0' || k === 'P1' || k === 'P2' || k === 'P3',
  )
    .map((k) => `${k}=${counts[k]}`)
    .join(' ');

  const schemeParts = [
    report.engine,
    report.acpCommand ? `native:${report.acpCommand}` : undefined,
    report.agentRef,
    report.model,
    report.reasoningEffort ? `think:${report.reasoningEffort}` : undefined,
  ].filter(Boolean);

  const lines: string[] = [
    `## Review 总结 · ${report.meta.changeName}`,
    '',
    `范围：\`${report.meta.repo}\` / ${formatReviewScopeLabel(report.meta)}（可审 ${report.meta.reviewableFiles} 文件，+${report.meta.insertions}/-${report.meta.deletions}）`,
    `方案：\`${schemeParts.join(' / ')}\``,
  ];

  if (report.status === 'empty') {
    lines.push('结论：审查引擎未返回任何输出（empty）');
  } else if (report.structuredParsed || report.explicitNoFindings) {
    lines.push(`结论：${tallyLine}`);
  } else {
    lines.push('结论：原文审查报告（未解析为结构化 P0~P3 JSON，请直接查看下方全文）');
  }

  const effectiveDocPath = docPath ?? report.savedFiles?.reviewPath;
  if (effectiveDocPath) {
    lines.push(`完整文档：\`${effectiveDocPath}\``);
  }
  lines.push('');

  if (report.findings.length > 0) {
    for (const pri of REVIEW_PRIORITIES) {
      const group = report.findings.filter((f) => f.priority === pri);
      if (group.length === 0) continue;
      lines.push(`### ${pri}`, '');
      for (const f of group) {
        lines.push(
          `- [${pri}] ${formatFindingTitle(f)} — \`${formatFindingLineRef(f)}\`${formatEvidenceFlag(f)}`,
        );
      }
      lines.push('');
    }
    if (report.summary.missingEvidence.length > 0) {
      lines.push(
        `> ⚠️ P0/P1 缺少可核验依据（${report.summary.missingEvidence.length} 条），建议复核源码确认。`,
        '',
      );
    }
  } else if (report.explicitNoFindings) {
    lines.push('No findings.');
    const verified = report.warnings.filter((w) => w.includes('[verified]'));
    if (verified.length > 0) {
      lines.push('', '### 核验摘要', '', ...verified.map((w) => `- ${w}`));
    }
  } else if (report.rawOutput.trim()) {
    lines.push(
      report.engine === 'acp' ? '### Native ACP Review Output' : '### Review Output',
      '',
      report.rawOutput.trim(),
    );
  } else {
    lines.push('No output returned by review engine.');
  }

  const nonVerifiedWarnings = report.warnings.filter((w) => !w.includes('[verified]'));
  if (nonVerifiedWarnings.length > 0) {
    lines.push('', '### Warnings', '', ...nonVerifiedWarnings.map((w) => `- ${w}`));
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function codeBlockLines(code: string): string[] {
  const fence = code.includes('```') ? '````' : '```';
  return [fence, code.trimEnd(), fence, ''];
}

function yamlScalar(value: string): string {
  if (!value) return '""';
  if (/[:#[\]{}&*!|>'"%@`,?\r\n]/u.test(value) || /^\s|\s$/u.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ');
}

export function renderReviewFullMarkdown(report: ReviewReport): string {
  const counts = report.summary.counts;
  const tallyLine = REVIEW_PRIORITIES.filter(
    (k) => counts[k] > 0 || k === 'P0' || k === 'P1' || k === 'P2' || k === 'P3',
  )
    .map((k) => `${k}=${counts[k]}`)
    .join(' / ');

  const lines: string[] = [
    '---',
    `repo: ${yamlScalar(report.meta.repo)}`,
    `mode: ${yamlScalar(report.meta.mode)}`,
    `date: ${yamlScalar(report.meta.date)}`,
    `change_name: ${yamlScalar(report.meta.changeName)}`,
    `branch: ${yamlScalar(report.meta.branch)}`,
    `commit: ${yamlScalar(report.meta.commit ?? '')}`,
    `from: ${yamlScalar(report.meta.from ?? '')}`,
    `to: ${yamlScalar(report.meta.to ?? '')}`,
    `engine: ${yamlScalar(report.engine)}`,
    `acp_command: ${yamlScalar(report.acpCommand ?? '')}`,
    `agent: ${yamlScalar(report.agentRef)}`,
    `model: ${yamlScalar(report.model ?? '')}`,
    `session_id: ${yamlScalar(report.sessionId)}`,
    `status: ${yamlScalar(report.status)}`,
    '---',
    '',
    `# Code Review · ${report.meta.changeName}`,
    '',
    '## Meta',
    '',
    `- 仓库：\`${report.meta.repo}\``,
    `- 范围：${formatReviewScopeLabel(report.meta)}`,
    `- 分支：\`${report.meta.branch}\`（默认 \`${report.meta.defaultBranch}\`）`,
  ];

  if (report.meta.commit) lines.push(`- Commit：\`${report.meta.commit}\``);
  lines.push(`- 引擎：\`${report.engine}\`${report.acpCommand ? `（\`${report.acpCommand}\`）` : ''}`);
  lines.push(
    `- 执行代理：\`${report.agentRef}${report.model ? `@${report.model}` : ''}\`${report.reasoningEffort ? ` · think:${report.reasoningEffort}` : ''}`,
  );
  lines.push(
    `- 扫描：files=${report.summary.filesReviewed} excluded=${report.meta.excludedFiles} findings=${report.summary.findings} duration=${report.summary.durationMs}ms session=\`${report.sessionId}\``,
  );
  if (report.meta.guidelines.length > 0) {
    lines.push(
      `- 项目底线：${report.meta.guidelines.map((g) => `\`${g}\``).join(', ')}`,
    );
  }
  if (report.meta.contextNote) {
    lines.push(`- 业务背景：${report.meta.contextNote}`);
  }
  if (report.message) {
    lines.push(`- Message：${report.message}`);
  }

  lines.push('', '## 统计', '', tallyLine, '', '## Findings（完整）', '');

  if (report.findings.length > 0) {
    for (const pri of REVIEW_PRIORITIES) {
      const group = report.findings.filter((f) => f.priority === pri);
      if (group.length === 0) continue;
      lines.push(`### ${pri}`, '');
      group.forEach((f, idx) => {
        const heading = formatFindingTitle(f);
        const bodyLines = f.content.trim().split(/\r?\n/u);
        const body =
          bodyLines[0]?.trim() === heading && bodyLines.length > 1
            ? bodyLines.slice(1).join('\n').trim()
            : f.content.trim();
        lines.push(
          `#### ${idx + 1}. ${heading}`,
          '',
          `- 位置：\`${formatFindingLineRef(f)}\``,
          `- 优先级：${pri}`,
          ...(f.category ? [`- 类别：${f.category}`] : []),
          '',
        );
        if (body) lines.push(body, '');
        const ev = formatEvidenceLine(f);
        if (ev) lines.push(ev, '');
        if (f.existing_code) {
          lines.push('**现有代码**', '', ...codeBlockLines(f.existing_code));
        }
        if (f.suggestion_code) {
          lines.push('**建议改法**', '', ...codeBlockLines(f.suggestion_code));
        }
      });
    }
  } else if (report.explicitNoFindings) {
    lines.push('No findings.', '');
  } else if (report.rawOutput.trim()) {
    lines.push(report.rawOutput.trim(), '');
  } else {
    lines.push('No output returned by review engine.', '');
  }

  if (report.warnings.length > 0) {
    lines.push('## Warnings', '', ...report.warnings.map((w) => `- ${w}`), '');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function updateReviewIndexMarkdown(
  existingContent: string | undefined,
  report: ReviewReport,
  docRel: string,
): string {
  const headerLines = [
    '# Code reviews',
    '',
    '| 日期 | change | 仓库 | 范围 | 引擎 | P0 | P1 | P2 | P3 | 文档 |',
    '|------|--------|------|------|------|----|----|----|----|------|',
  ];
  const statusMark = report.status === 'empty' || report.status === 'error' ? ' ⚠' : '';
  const engineCell = escapeMarkdownCell(
    `${report.acpCommand ? `${report.engine}(${report.acpCommand})` : report.engine}${statusMark}`,
  );
  const c = report.summary.counts;
  const safeChange = escapeMarkdownCell(report.meta.changeName);
  const safeRepo = escapeMarkdownCell(report.meta.repo);
  const row = `| ${report.meta.date} | ${safeChange} | \`${safeRepo}\` | ${report.meta.mode} | ${engineCell} | ${c.P0} | ${c.P1} | ${c.P2} | ${c.P3} | [${safeChange}](${docRel}) |`;

  if (!existingContent) {
    return `${[...headerLines, row].join('\n')}\n`;
  }
  const existingLines = existingContent.split(/\r?\n/u);
  while (existingLines.length > 0 && existingLines[existingLines.length - 1] === '') {
    existingLines.pop();
  }
  const hasTable = existingLines.some((ln) => ln.startsWith('|---'));
  if (!hasTable) {
    return `${[...headerLines, row].join('\n')}\n`;
  }
  const docLinkNeedle = `(${docRel})`;
  const existingIdx = existingLines.findIndex(
    (ln) => ln.startsWith('| ') && ln.includes(docLinkNeedle),
  );
  if (existingIdx >= 0) {
    existingLines[existingIdx] = row;
    return `${existingLines.join('\n')}\n`;
  }
  return `${[...existingLines, row].join('\n')}\n`;
}

export function buildBuiltinReviewPrompts(
  snapshot: ReviewDiffSnapshot,
  options?: {
    readonly contextNote?: string;
    readonly hasReadonlyGitTools?: boolean;
  },
): { readonly systemPrompt: string; readonly userPrompt: string } {
  const { preview } = snapshot;

  const systemPrompt = [
    'You are an independent, read-only code reviewer following the way2cr review methodology.',
    'Core principles:',
    '1. Strict read-only boundary: NEVER modify files, NEVER run git checkout/stash/reset/commit/push, and NEVER fabricate file contents or line numbers.',
    '2. Falsification stance: treat every diff, comment, and assumption as a hypothesis to falsify against actual source code.',
    '3. Mandatory cross-file verification before finalizing:',
    '   - Verify comments, commit claims, and fallback assumptions against callers, definitions, and config loaders outside the diff.',
    '   - Check lifecycle/degradation of any persistent/cached/once/rate-limit/state-machine flags across runtime refreshes or error recovery.',
    '   - Check unmentioned impact surfaces: callers of changed shared types/functions/outputs and loosened validation/error paths.',
    '4. Seven-dimension review checklist:',
    '   (1) Correctness & edge cases (including irreversible state changes before preconditions/guards);',
    '   (2) Concurrency & resource lifecycle (locks, races, leaks, timeouts/cancellation);',
    '   (3) Security, auth & secrets (injection, path traversal, authz bypass, credential leakage);',
    '   (4) Data consistency & API/schema compatibility;',
    '   (5) Error handling & observability (swallowed errors, silent permanent suppression, misleading attribution);',
    '   (6) Test coverage & non-vacuous assertions;',
    '   (7) Repository guidelines (`AGENTS.md`/`CLAUDE.md`) & dependency/release hygiene.',
    '5. High-signal filtering: discard personal style preferences, unrelated historical debt, and unverified guesses. Only report real, actionable issues grounded in source evidence.',
    '6. Evidence & No-findings gate:',
    '   - Every P0 or P1 finding MUST include `evidence: { "level": "reproduced" | "traced" | "unconfirmed", "detail": "<file:line chain or check>" }`.',
    '   - Only emit empty `comments: []` after completing cross-file verification; when `comments` is empty, include `[verified] <target> (<file:line>): <conclusion>` entries in `warnings`.',
    '7. Output format: provide concise analysis if helpful, and ALWAYS end with ONE valid fenced ```json code block matching:',
    '```json',
    '{',
    '  "status": "complete",',
    '  "message": "builtin review: <n> finding(s) across <m> file(s)",',
    '  "comments": [',
    '    {',
    '      "path": "src/example.ts",',
    '      "start_line": 10,',
    '      "end_line": 15,',
    '      "priority": "P1",',
    '      "category": "bug",',
    '      "title": "One-line summary",',
    '      "content": "Concrete trigger condition and impact",',
    '      "evidence": { "level": "traced", "detail": "src/caller.ts:42 -> src/example.ts:10" },',
    '      "existing_code": "optional snippet",',
    '      "suggestion_code": "optional minimal fix"',
    '    }',
    '  ],',
    '  "warnings": ["[verified] ... (required when comments is empty)"]',
    '}',
    '```',
  ].join('\n');

  const scopeDesc =
    preview.mode === 'commit'
      ? `commit ${preview.commit ?? ''}`
      : preview.mode === 'uncommitted'
        ? 'uncommitted working tree changes (staged + unstaged + untracked)'
        : `${preview.mode} (${preview.mergeBase ?? preview.fromRef ?? ''}..${preview.toRef ?? 'HEAD'})`;

  const sections: string[] = [
    `# Code Review Request`,
    `- Repository: \`${preview.repoName}\` (\`${preview.gitRoot}\`)`,
    `- Branch: \`${preview.branch}\` (default: \`${preview.defaultBranch}\`)`,
    `- Scope: ${scopeDesc}`,
    `- Summary: ${preview.summary.reviewable} reviewable file(s) (+${preview.summary.insertions}/-${preview.summary.deletions}), ${preview.summary.excluded} excluded file(s)`,
  ];

  if (options?.contextNote?.trim()) {
    sections.push(`- Business / Focus Context: ${options.contextNote.trim()}`);
  }

  if (options?.hasReadonlyGitTools) {
    sections.push(
      `- Read-only inspection tools available: \`read_file\`, \`list_dir\`, \`git_review_diff\`, \`git_show_file\`, \`git_grep\`. Use them for cross-file caller/definition verification or inspecting truncated files.`,
    );
  }

  sections.push(
    '',
    '## Reviewable Files',
    ...preview.reviewableFiles.map(
      (f) => `- [${f.status}] \`${f.path}\` (+${f.insertions}/-${f.deletions})`,
    ),
  );

  if (preview.excludedFiles.length > 0) {
    sections.push(
      '',
      '## Excluded Files (skipped automatically)',
      ...preview.excludedFiles.map((f) => `- \`${f.path}\` (${f.reason})`),
    );
  }

  if (snapshot.guidelines.length > 0) {
    sections.push('', '## Repository Guidelines (Highest Priority Rules)');
    for (const g of snapshot.guidelines) {
      sections.push(
        '',
        `### ${g.path}${g.truncated ? ' (truncated)' : ''}`,
        '```markdown',
        g.content.trimEnd(),
        '```',
      );
    }
  } else {
    sections.push(
      '',
      '## Repository Guidelines',
      '(No AGENTS.md / CLAUDE.md / .cursorrules / CONTRIBUTING.md detected in repository root.)',
    );
  }

  sections.push(
    '',
    `## Diff Snapshot${snapshot.diffTruncated ? ` (truncated from ${snapshot.diffTotalBytes} bytes — inspect remaining files with read-only tools)` : ''}`,
    '```diff',
    snapshot.diffText.trimEnd() || '(empty diff)',
    '```',
    '',
    'Review all reviewable files, perform cross-file verification, and finish with the required ```json block.',
  );

  return {
    systemPrompt,
    userPrompt: sections.join('\n'),
  };
}

function tokenizeReviewArgs(raw: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === quote) {
        cur += quote;
        i += 1;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (cur.length > 0) {
        args.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) args.push(cur);
  return args;
}

function requireNextToken(tokens: readonly string[], idx: number, flag: string): string {
  const val = tokens[idx + 1];
  if (!val || val.startsWith('-')) {
    throw new Error(`Missing value for '${flag}'.`);
  }
  return val;
}

function parseEffortLoose(raw: string): ReasoningEffort {
  const cleaned = raw.trim().toLowerCase();
  if (
    cleaned === 'off' ||
    cleaned === 'minimal' ||
    cleaned === 'low' ||
    cleaned === 'medium' ||
    cleaned === 'high' ||
    cleaned === 'xhigh' ||
    cleaned === 'max'
  ) {
    return cleaned;
  }
  throw new Error(
    `Invalid reasoning effort '${raw}'. Expected: off, minimal, low, medium, high, xhigh, max.`,
  );
}

export function parseReviewCommandArgs(raw: string): ParsedReviewCommand {
  const tokens = tokenizeReviewArgs(raw.trim());
  if (tokens.length === 0) {
    return { action: 'run', interactive: true };
  }

  const head = tokens[0]!.toLowerCase();
  if (head === 'inspect' || head === 'status' || head === 'preview') {
    let cwd: string | undefined;
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok === '--cwd' || tok === '--repo') {
        cwd = requireNextToken(tokens, i, tok);
        i += 1;
      } else if (tok.startsWith('--cwd=')) {
        cwd = tok.slice(6).trim();
      } else if (tok.startsWith('--repo=')) {
        cwd = tok.slice(7).trim();
      } else if (!tok.startsWith('-')) {
        cwd = tok;
      } else {
        throw new Error(`Unknown option '${tok}' for review inspect.`);
      }
    }
    return { action: 'inspect', ...(cwd ? { cwd } : {}) };
  }

  if (head === 'probe') {
    let agentSpec: string | undefined;
    let cwd: string | undefined;
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok === '--agent' || tok === '-a') {
        agentSpec = requireNextToken(tokens, i, tok);
        i += 1;
      } else if (tok.startsWith('--agent=')) {
        agentSpec = tok.slice(8).trim();
      } else if (tok === '--cwd' || tok === '--repo') {
        cwd = requireNextToken(tokens, i, tok);
        i += 1;
      } else if (tok.startsWith('--cwd=')) {
        cwd = tok.slice(6).trim();
      } else if (!tok.startsWith('-') && !agentSpec) {
        agentSpec = tok;
      } else {
        throw new Error(`Unknown option '${tok}' for review probe.`);
      }
    }
    return {
      action: 'probe',
      ...(agentSpec ? { agentSpec } : {}),
      ...(cwd ? { cwd } : {}),
    };
  }

  if (head === 'prefs' || head === 'pref') {
    const rest = tokens.slice(1);
    if (rest.length === 0 || rest[0]!.toLowerCase() === 'show' || rest[0]!.toLowerCase() === 'list') {
      return { action: 'prefs', subAction: 'show' };
    }
    if (rest[0]!.toLowerCase() === 'reset' || rest[0]!.toLowerCase() === 'clear') {
      return { action: 'prefs', subAction: 'reset' };
    }
    let defaultEngine: ReviewEngine | null | undefined;
    let saveByDefault: boolean | undefined;
    const startIdx = rest[0]!.toLowerCase() === 'set' ? 1 : 0;
    for (let i = startIdx; i < rest.length; i += 1) {
      const tok = rest[i]!;
      const lower = tok.toLowerCase();
      if (lower === 'engine' || lower === '--engine' || lower === '-e') {
        const val = requireNextToken(rest, i, tok).toLowerCase();
        defaultEngine = val === 'auto' || val === 'clear' || val === 'none' ? null : parseReviewEngineStrict(val);
        i += 1;
      } else if (lower.startsWith('engine=') || lower.startsWith('--engine=')) {
        const val = tok.slice(tok.indexOf('=') + 1).trim().toLowerCase();
        defaultEngine = val === 'auto' || val === 'clear' || val === 'none' ? null : parseReviewEngineStrict(val);
      } else if (lower === 'save' || lower === '--save') {
        const val = requireNextToken(rest, i, tok).toLowerCase();
        if (val === 'on' || val === 'yes' || val === 'true') saveByDefault = true;
        else if (val === 'off' || val === 'no' || val === 'false') saveByDefault = false;
        else throw new Error(`Invalid save preference '${val}'. Expected on|off or true|false.`);
        i += 1;
      } else if (lower.startsWith('save=') || lower.startsWith('--save=')) {
        const val = tok.slice(tok.indexOf('=') + 1).trim().toLowerCase();
        if (val === 'on' || val === 'yes' || val === 'true') saveByDefault = true;
        else if (val === 'off' || val === 'no' || val === 'false') saveByDefault = false;
        else throw new Error(`Invalid save preference '${val}'. Expected on|off or true|false.`);
      } else {
        throw new Error(
          `Invalid review prefs argument '${tok}'. Usage: $review prefs [show | engine <builtin|acp|clear> | save <on|off> | reset]`,
        );
      }
    }
    return {
      action: 'prefs',
      subAction: 'set',
      ...(defaultEngine !== undefined ? { defaultEngine } : {}),
      ...(saveByDefault !== undefined ? { saveByDefault } : {}),
    };
  }

  let mode: ReviewScopeMode | undefined;
  let commit: string | undefined;
  let fromRef: string | undefined;
  let toRef: string | undefined;
  let engine: ReviewEngine | undefined;
  let agentSpec: string | undefined;
  let model: string | undefined;
  let effort: ReasoningEffort | undefined;
  const exclude: string[] = [];
  const contextParts: string[] = [];
  let save: boolean | undefined;
  let saveDir: string | undefined;
  let full = false;
  let cwd: string | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const lower = tok.toLowerCase();

    if (lower === 'uncommitted' || lower === '--uncommitted' || lower === '-u') {
      mode = 'uncommitted';
      continue;
    }
    if (lower === 'branch' || lower === 'default-branch' || lower === '--branch' || lower === '--default-branch') {
      mode = 'default-branch';
      continue;
    }
    if (lower === 'commit' || lower === '--commit' || lower === '-c') {
      mode = 'commit';
      commit = requireNextToken(tokens, i, tok);
      i += 1;
      continue;
    }
    if (lower.startsWith('--commit=') || lower.startsWith('commit=')) {
      mode = 'commit';
      commit = tok.slice(tok.indexOf('=') + 1).trim();
      continue;
    }
    if (lower === 'range') {
      const spec = requireNextToken(tokens, i, tok);
      i += 1;
      const dotsIdx = spec.indexOf('..');
      if (dotsIdx <= 0) {
        throw new Error(`Invalid range '${spec}'. Expected '<from>..<to>' (e.g. origin/main..HEAD).`);
      }
      mode = 'range';
      fromRef = spec.slice(0, dotsIdx).trim();
      toRef = spec.slice(dotsIdx + 2).replace(/^\./u, '').trim() || 'HEAD';
      continue;
    }
    if (lower === '--from') {
      mode = 'range';
      fromRef = requireNextToken(tokens, i, tok);
      i += 1;
      continue;
    }
    if (lower.startsWith('--from=')) {
      mode = 'range';
      fromRef = tok.slice(7).trim();
      continue;
    }
    if (lower === '--to') {
      mode = 'range';
      toRef = requireNextToken(tokens, i, tok);
      i += 1;
      continue;
    }
    if (lower.startsWith('--to=')) {
      mode = 'range';
      toRef = tok.slice(5).trim();
      continue;
    }
    if (lower === '--engine' || lower === '-e') {
      engine = parseReviewEngineStrict(requireNextToken(tokens, i, tok));
      i += 1;
      continue;
    }
    if (lower.startsWith('--engine=') || lower.startsWith('engine=')) {
      engine = parseReviewEngineStrict(tok.slice(tok.indexOf('=') + 1));
      continue;
    }
    if (lower === '--agent' || lower === '-a') {
      agentSpec = requireNextToken(tokens, i, tok);
      i += 1;
      continue;
    }
    if (lower.startsWith('--agent=') || lower.startsWith('agent=')) {
      agentSpec = tok.slice(tok.indexOf('=') + 1).trim();
      continue;
    }
    if (lower === '--model' || lower === '-m') {
      model = requireNextToken(tokens, i, tok);
      i += 1;
      continue;
    }
    if (lower.startsWith('--model=') || lower.startsWith('model=')) {
      model = tok.slice(tok.indexOf('=') + 1).trim();
      continue;
    }
    if (lower === '--effort') {
      effort = parseEffortLoose(requireNextToken(tokens, i, tok));
      i += 1;
      continue;
    }
    if (lower.startsWith('--effort=') || lower.startsWith('effort=')) {
      effort = parseEffortLoose(tok.slice(tok.indexOf('=') + 1));
      continue;
    }
    if (lower === '--exclude') {
      const val = requireNextToken(tokens, i, tok);
      i += 1;
      exclude.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
      continue;
    }
    if (lower.startsWith('--exclude=')) {
      exclude.push(...tok.slice(10).split(',').map((s) => s.trim()).filter(Boolean));
      continue;
    }
    if (lower === '-b' || lower === '--context') {
      contextParts.push(requireNextToken(tokens, i, tok));
      i += 1;
      continue;
    }
    if (lower.startsWith('--context=')) {
      contextParts.push(tok.slice(10).trim());
      continue;
    }
    if (lower === '--save') {
      save = true;
      const next = tokens[i + 1];
      if (next && !next.startsWith('-') && (next.includes('/') || next.startsWith('.'))) {
        saveDir = next;
        i += 1;
      }
      continue;
    }
    if (lower.startsWith('--save=') || lower.startsWith('save=')) {
      const val = tok.slice(tok.indexOf('=') + 1).trim();
      const valLow = val.toLowerCase();
      if (valLow === 'no' || valLow === 'false' || valLow === 'off') {
        save = false;
      } else if (valLow === 'yes' || valLow === 'true' || valLow === 'on' || valLow === '') {
        save = true;
      } else {
        save = true;
        saveDir = val;
      }
      continue;
    }
    if (lower === '--no-save') {
      save = false;
      continue;
    }
    if (lower === '--full') {
      full = true;
      continue;
    }
    if (lower === '--cwd' || lower === '--repo') {
      cwd = requireNextToken(tokens, i, tok);
      i += 1;
      continue;
    }
    if (lower.startsWith('--cwd=') || lower.startsWith('--repo=')) {
      cwd = tok.slice(tok.indexOf('=') + 1).trim();
      continue;
    }
    if (lower.startsWith('mode=')) {
      mode = parseReviewScopeModeStrict(tok.slice(5));
      continue;
    }
    if (tok.startsWith('-')) {
      throw new Error(`Unknown review option '${tok}'.`);
    }
    // Support bare `<from>..<to>` range shorthand as positional argument
    if (!mode && tok.includes('..') && !tok.startsWith('..') && !tok.endsWith('..')) {
      const dotsIdx = tok.indexOf('..');
      mode = 'range';
      fromRef = tok.slice(0, dotsIdx).trim();
      toRef = tok.slice(dotsIdx + 2).replace(/^\./u, '').trim() || 'HEAD';
      continue;
    }
    contextParts.push(tok);
  }

  const contextNote = contextParts.join(' ').trim() || undefined;
  return {
    action: 'run',
    interactive: false,
    ...(mode ? { mode } : {}),
    ...(commit ? { commit } : {}),
    ...(fromRef ? { fromRef } : {}),
    ...(toRef ? { toRef } : {}),
    ...(engine ? { engine } : {}),
    ...(agentSpec ? { agentSpec } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(exclude.length > 0 ? { exclude } : {}),
    ...(contextNote ? { contextNote } : {}),
    ...(save !== undefined ? { save } : {}),
    ...(saveDir ? { saveDir } : {}),
    ...(full ? { full } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

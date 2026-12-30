import path from 'node:path';
import { clipHeadTail } from './delivery-preflight.js';
import { isPendingWorkerProposal } from './session-task-tree.js';
import { inspectWorkspaceFileVersion } from './symbol-reader.js';
import type { SessionTask, SessionTaskStatus, SpecialistRoleId } from './types.js';

export interface FileEvidenceRef {
  readonly relativePath: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly symbol?: string;
  readonly capturedVersion?: string;
  readonly currentVersion?: string;
  readonly stale: boolean;
  readonly staleReason?: 'modified' | 'deleted' | 'unverified';
}

export interface CapturedTaskHandoff {
  readonly workSessionId: string;
  readonly domainId: string;
  readonly workspaceRoot: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly title: string;
  readonly status: SessionTaskStatus;
  readonly conclusion: string;
  readonly files: readonly FileEvidenceRef[];
  readonly evidenceRefs: readonly string[];
  readonly unresolvedItems: readonly string[];
  readonly capturedAt: string;
}

export interface EvaluatedUpstreamHandoff {
  readonly taskKey: string;
  readonly title: string;
  readonly status: SessionTaskStatus;
  readonly conclusion: string;
  readonly files: readonly FileEvidenceRef[];
  readonly evidenceRefs: readonly string[];
  readonly unresolvedItems: readonly string[];
  readonly hasStaleFiles: boolean;
  readonly staleFiles: readonly string[];
}

export interface CaptureTaskHandoffInput {
  readonly workSessionId: string;
  readonly domainId: string;
  readonly workspaceRoot: string;
  readonly task: SessionTask;
  readonly rawOutput?: string;
  readonly preflightWarnings?: readonly string[];
  readonly blockingFindings?: readonly string[];
  readonly capturedAt?: string;
}

export interface EvaluateUpstreamHandoffsInput {
  readonly workSessionId: string;
  readonly domainId: string;
  readonly workspaceRoot: string;
  readonly task: SessionTask;
  readonly allTasks: readonly SessionTask[];
  readonly capturedByTaskId?: ReadonlyMap<string, CapturedTaskHandoff>;
}

const MAX_FILES_PER_UPSTREAM = 8;
const MAX_EVIDENCE_REFS_PER_UPSTREAM = 5;
const MAX_UNRESOLVED_PER_UPSTREAM = 5;
const MAX_CONCLUSION_CHARS = 240;

const INDEPENDENT_REVIEW_ROLES = new Set<SpecialistRoleId>(['reviewer', 'oracle']);

export function isIndependentReviewTask(
  task: SessionTask,
  effectiveRoleId?: SpecialistRoleId,
): boolean {
  const role = effectiveRoleId ?? task.roleId;
  if (role && INDEPENDENT_REVIEW_ROLES.has(role)) return true;
  if (task.stepId?.trim().toLowerCase() === 'review') return true;
  return false;
}

interface ParsedFilePointer {
  readonly rawPath: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly symbol?: string;
}

function stripMarkdownFileLink(raw: string): string {
  const trimmed = raw.trim();
  const mdLink = /^\[[^\]]+\]\(file:\/\/([^)]+)\)$/u.exec(trimmed);
  if (mdLink?.[1]) {
    return mdLink[1];
  }
  if (trimmed.startsWith('file://')) {
    return trimmed.slice('file://'.length);
  }
  return trimmed;
}

function parseFilePointer(rawEntry: string): ParsedFilePointer | undefined {
  let cleaned = stripMarkdownFileLink(rawEntry)
    .replace(/^[`'"(\[]+/u, '')
    .replace(/[`'")\],;]+$/u, '')
    .trim();
  if (!cleaned || cleaned.length > 260) return undefined;

  // Optional trailing symbol hint like "src/a.ts:L10-L20 (OrderProcessor.run)"
  let symbol: string | undefined;
  const symMatch = /\s+\(([A-Za-z_$][\w$.]*)\)\s*$/u.exec(cleaned);
  if (symMatch?.[1]) {
    symbol = symMatch[1];
    cleaned = cleaned.slice(0, symMatch.index).trim();
  }

  // Match #L10-L20, :L10-L20, :10-20, :10, #L10
  let startLine: number | undefined;
  let endLine: number | undefined;
  const rangeRe = /(?:(?:#|:)L?(\d+)(?:-L?(\d+))?)$/u;
  const m = rangeRe.exec(cleaned);
  if (m?.[1]) {
    const s = Number.parseInt(m[1], 10);
    const e = m[2] ? Number.parseInt(m[2], 10) : s;
    if (Number.isFinite(s) && s >= 1) {
      startLine = s;
      endLine = Number.isFinite(e) && e >= s ? e : s;
      cleaned = cleaned.slice(0, m.index).trim();
    }
  }

  // Must look like a file path (has a slash or a file extension)
  if (!cleaned || (!cleaned.includes('/') && !/\.[a-zA-Z0-9]{1,8}$/u.test(cleaned))) {
    return undefined;
  }
  // Ignore URLs
  if (/^https?:\/\//iu.test(cleaned)) return undefined;

  return {
    rawPath: cleaned,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(symbol ? { symbol } : {}),
  };
}

function extractInlineFilePointers(text: string): ParsedFilePointer[] {
  const results: ParsedFilePointer[] = [];
  // Match file links [name](file:///path#L1-L2)
  const mdRe = /\[[^\]]+\]\((file:\/\/[^)\s]+)\)/gu;
  for (const m of text.matchAll(mdRe)) {
    const parsed = parseFilePointer(m[1]!);
    if (parsed) results.push(parsed);
  }
  // Match path:L10-L20, path#L10-L20, path:10-20, path:10
  const pathRangeRe =
    /(?:^|[\s(`'"])((?:\/|[A-Za-z0-9._-]+\/)[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,8}(?::L?\d+(?:-L?\d+)?|#L\d+(?:-L?\d+)?))/gu;
  for (const m of text.matchAll(pathRangeRe)) {
    const parsed = parseFilePointer(m[1]!);
    if (parsed) results.push(parsed);
  }
  return results;
}

function extractSectionBullets(text: string, headingRegex: RegExp): string[] {
  const lines = text.split(/\r?\n/u);
  const items: string[] = [];
  let inSection = false;
  for (const rawLine of lines) {
    if (/^##\s+/u.test(rawLine)) {
      if (inSection) break;
      if (headingRegex.test(rawLine)) {
        inSection = true;
      }
      continue;
    }
    if (!inSection) continue;
    const cleaned = rawLine.replace(/^\s*[-*•]\s*/u, '').trim();
    if (!cleaned) continue;
    if (/^(?:none|n\/a|无|-|\(none\))$/iu.test(cleaned)) continue;
    items.push(clipHeadTail(cleaned, 180));
  }
  return items;
}

function extractEvidenceRefsFromText(text: string): string[] {
  const refs = new Set<string>();
  const sectionItems = extractSectionBullets(
    text,
    /^##\s*(?:Evidence|Verification|验证|证据)\s*$/iu,
  );
  for (const item of sectionItems) {
    refs.add(item);
  }
  // Also scan concise verification/evidence lines (test runs, exit codes, typecheck, file:line refs)
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/^\s*[-*•]\s*/u, '').trim();
    if (!line || line.startsWith('#') || line.length > 220) continue;
    if (
      /^(?:evidence|verified|verification|test|check|证据|验证)\s*[:：]/iu.test(line) ||
      (/\b(?:vitest|jest|pytest|typecheck|tsc|eslint|go test|cargo test)\b/iu.test(line) &&
        /\b(?:pass(?:ed)?|ok|0 errors?|通过)\b/iu.test(line))
    ) {
      refs.add(clipHeadTail(line, 180));
    }
  }
  return [...refs].slice(0, MAX_EVIDENCE_REFS_PER_UPSTREAM);
}

function extractUnresolvedFromText(text: string): string[] {
  const items = new Set<string>();
  const sectionItems = extractSectionBullets(
    text,
    /^##\s*(?:Unresolved|Open Questions|Open Items|Blockers|Risks|未决|待确认|遗留|风险)\s*$/iu,
  );
  for (const item of sectionItems) {
    items.add(item);
  }
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/^\s*[-*•]\s*/u, '').trim();
    if (!line || line.startsWith('#') || line.length > 220) continue;
    if (/^(?:unresolved|todo|fixme|blocker|open question|pending|未决|待确认|遗留)\s*[:：]/iu.test(line)) {
      items.add(clipHeadTail(line, 180));
    }
  }
  return [...items].slice(0, MAX_UNRESOLVED_PER_UPSTREAM);
}

function normalizeRelativeCandidate(workspaceRoot: string, rawPath: string): string | undefined {
  const resolvedRoot = path.resolve(workspaceRoot);
  const candidate = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(resolvedRoot, rawPath);
  const rel = path.relative(resolvedRoot, candidate);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return undefined;
  }
  return rel.split(path.sep).join('/');
}

function mergeAndInspectFilePointers(
  workspaceRoot: string,
  pointers: readonly ParsedFilePointer[],
): FileEvidenceRef[] {
  const byKey = new Map<string, ParsedFilePointer>();
  const hasRangedForPath = new Set<string>();

  const normalized: Array<ParsedFilePointer & { readonly relPath: string }> = [];
  for (const p of pointers) {
    const inspected = inspectWorkspaceFileVersion(workspaceRoot, p.rawPath);
    if (inspected.reason === 'path_escape' || inspected.reason === 'invalid_path') {
      continue;
    }
    const relPath = inspected.relativePath ?? normalizeRelativeCandidate(workspaceRoot, p.rawPath);
    if (!relPath) continue;
    if (p.startLine !== undefined) {
      hasRangedForPath.add(relPath);
    }
    normalized.push({ ...p, relPath });
  }

  for (const p of normalized) {
    // If we already have a ranged pointer for the same file, skip redundant bare path-only entry
    if (p.startLine === undefined && hasRangedForPath.has(p.relPath)) {
      continue;
    }
    const key = `${p.relPath}:${p.startLine ?? ''}-${p.endLine ?? ''}`;
    if (!byKey.has(key)) {
      byKey.set(key, { ...p, rawPath: p.relPath });
    }
  }

  const refs: FileEvidenceRef[] = [];
  for (const p of byKey.values()) {
    if (refs.length >= MAX_FILES_PER_UPSTREAM) break;
    const info = inspectWorkspaceFileVersion(workspaceRoot, p.rawPath);
    if (info.reason === 'path_escape' || info.reason === 'invalid_path') {
      continue;
    }
    const relativePath = info.relativePath ?? p.rawPath;
    const isUnverified = info.reason === 'too_large';
    const isDeleted = !info.exists && !isUnverified;
    refs.push({
      relativePath,
      ...(p.startLine !== undefined ? { startLine: p.startLine } : {}),
      ...(p.endLine !== undefined ? { endLine: p.endLine } : {}),
      ...(p.symbol ? { symbol: p.symbol } : {}),
      ...(info.contentVersion ? { capturedVersion: info.contentVersion } : {}),
      ...(info.contentVersion ? { currentVersion: info.contentVersion } : {}),
      stale: isDeleted || isUnverified,
      ...(isDeleted
        ? { staleReason: 'deleted' as const }
        : isUnverified
          ? { staleReason: 'unverified' as const }
          : {}),
    });
  }
  return refs;
}

/**
 * Captures structured in-session handoff evidence immediately after a task finishes,
 * recording normalized file paths, line ranges, disk `contentVersion` hashes at capture time,
 * concise conclusion, evidence references, and unresolved items.
 */
export function captureTaskHandoffEvidence(
  input: CaptureTaskHandoffInput,
): CapturedTaskHandoff {
  const pointers: ParsedFilePointer[] = [];
  for (const art of input.task.artifacts) {
    const parsed = parseFilePointer(art);
    if (parsed) pointers.push(parsed);
  }
  if (input.rawOutput) {
    for (const artLine of extractSectionBullets(
      input.rawOutput,
      /^##\s*(?:Artifacts|Files|产出|改动文件)\s*$/iu,
    )) {
      const parsed = parseFilePointer(artLine);
      if (parsed) pointers.push(parsed);
    }
  }
  const combinedText = [input.rawOutput ?? '', input.task.summary ?? ''].filter(Boolean).join('\n');
  pointers.push(...extractInlineFilePointers(combinedText));

  const files = mergeAndInspectFilePointers(input.workspaceRoot, pointers);
  const evidenceRefs = extractEvidenceRefsFromText(combinedText);
  const unresolvedSet = new Set<string>(extractUnresolvedFromText(combinedText));
  if (input.task.error?.trim()) {
    unresolvedSet.add(`task error: ${clipHeadTail(input.task.error.trim(), 160)}`);
  }
  for (const w of input.preflightWarnings ?? []) {
    if (w.trim()) {
      unresolvedSet.add(`preflight: ${clipHeadTail(w.trim(), 160)}`);
    }
  }
  for (const finding of input.blockingFindings ?? []) {
    if (finding.trim()) {
      unresolvedSet.add(`review finding: ${clipHeadTail(finding.trim(), 180)}`);
    }
  }

  const rawSummary = (input.task.summary ?? '').replace(/\n?\[preflight\][\s\S]*$/u, '').trim();
  const conclusion = rawSummary ? clipHeadTail(rawSummary, MAX_CONCLUSION_CHARS) : '';

  return {
    workSessionId: input.workSessionId,
    domainId: input.domainId,
    workspaceRoot: path.resolve(input.workspaceRoot),
    taskId: input.task.id,
    taskKey: input.task.key ?? input.task.id,
    title: input.task.title,
    status: input.task.status,
    conclusion,
    files,
    evidenceRefs,
    unresolvedItems: [...unresolvedSet].slice(0, MAX_UNRESOLVED_PER_UPSTREAM),
    capturedAt: input.capturedAt ?? new Date().toISOString(),
  };
}

/**
 * Evaluates direct `dependsOn` upstream tasks for a downstream task brief:
 * - Enforces same-session and same-domain isolation (forbids cross-domain evidence reuse).
 * - Verifies every referenced file's `contentVersion` against current disk state,
 *   marking modified or deleted files `stale=true` so the worker re-reads fresh source.
 */
export function evaluateUpstreamHandoffs(
  input: EvaluateUpstreamHandoffsInput,
): readonly EvaluatedUpstreamHandoff[] {
  if (input.task.dependsOn.length === 0) return [];

  const byKey = new Map(
    input.allTasks
      .filter((t) => t.key && t.scopeType === 'work_session' && t.scopeId === input.workSessionId)
      .map((t) => [t.key!, t]),
  );

  const results: EvaluatedUpstreamHandoff[] = [];
  const seenDeps = new Set<string>();

  for (const depKey of input.task.dependsOn) {
    if (seenDeps.has(depKey)) continue;
    seenDeps.add(depKey);
    const up = byKey.get(depKey);
    if (!up) continue;

    // Look up in-session captured evidence ONLY if domainId AND workSessionId match strictly.
    const rawCaptured = input.capturedByTaskId?.get(up.id);
    const captured =
      rawCaptured &&
      rawCaptured.domainId === input.domainId &&
      rawCaptured.workSessionId === input.workSessionId
        ? rawCaptured
        : undefined;

    // Fall back to live extraction from the same-session SessionTask record when no in-memory capture exists.
    const base: CapturedTaskHandoff =
      captured ??
      captureTaskHandoffEvidence({
        workSessionId: input.workSessionId,
        domainId: input.domainId,
        workspaceRoot: input.workspaceRoot,
        task: up,
        ...(up.finishedAt ? { capturedAt: up.finishedAt } : {}),
      });

    const capturedAtMs = Date.parse(base.capturedAt);
    const evaluatedFiles: FileEvidenceRef[] = [];
    const staleFiles: string[] = [];

    for (const f of base.files) {
      const live = inspectWorkspaceFileVersion(input.workspaceRoot, f.relativePath);
      if (live.reason === 'path_escape' || live.reason === 'invalid_path') {
        continue;
      }

      let stale = false;
      let staleReason: FileEvidenceRef['staleReason'];
      if (live.reason === 'too_large') {
        stale = true;
        staleReason = 'unverified';
      } else if (!live.exists) {
        stale = true;
        staleReason = 'deleted';
      } else if (f.capturedVersion) {
        if (live.contentVersion !== f.capturedVersion) {
          stale = true;
          staleReason = 'modified';
        }
      } else if (
        Number.isFinite(capturedAtMs) &&
        live.mtimeMs !== undefined &&
        live.mtimeMs > capturedAtMs + 5
      ) {
        stale = true;
        staleReason = 'modified';
      }

      if (stale) {
        staleFiles.push(f.relativePath);
      }

      evaluatedFiles.push({
        relativePath: live.relativePath ?? f.relativePath,
        ...(f.startLine !== undefined ? { startLine: f.startLine } : {}),
        ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
        ...(f.symbol ? { symbol: f.symbol } : {}),
        ...(f.capturedVersion ? { capturedVersion: f.capturedVersion } : {}),
        ...(live.contentVersion ? { currentVersion: live.contentVersion } : {}),
        stale,
        ...(staleReason ? { staleReason } : {}),
      });
    }

    // Collect any pending worker proposals raised by this upstream task in the same session
    const unresolvedSet = new Set<string>(base.unresolvedItems);
    for (const t of input.allTasks) {
      if (
        isPendingWorkerProposal(t) &&
        (t.proposedByTaskId === up.id || (up.key !== undefined && t.proposedByTaskId === up.key))
      ) {
        unresolvedSet.add(
          `pending proposal ${t.key ?? t.id}: ${clipHeadTail(t.title, 120)}`,
        );
      }
    }
    if (up.error?.trim()) {
      unresolvedSet.add(`error: ${clipHeadTail(up.error.trim(), 160)}`);
    }

    results.push({
      taskKey: up.key ?? up.id,
      title: up.title,
      status: up.status,
      conclusion: base.conclusion,
      files: evaluatedFiles,
      evidenceRefs: base.evidenceRefs,
      unresolvedItems: [...unresolvedSet].slice(0, MAX_UNRESOLVED_PER_UPSTREAM),
      hasStaleFiles: staleFiles.length > 0,
      staleFiles,
    });
  }

  return results;
}

function formatFileRef(ref: FileEvidenceRef): string {
  const loc =
    ref.startLine !== undefined
      ? ref.endLine !== undefined && ref.endLine !== ref.startLine
        ? `${ref.relativePath}:L${ref.startLine}-L${ref.endLine}`
        : `${ref.relativePath}:L${ref.startLine}`
      : ref.relativePath;
  const symPart = ref.symbol ? `(${ref.symbol})` : '';
  const versionPart = ref.stale
    ? ref.staleReason === 'deleted'
      ? `v=${ref.capturedVersion ?? 'unknown'}, stale=true [deleted — re-check workspace]`
      : ref.staleReason === 'unverified'
        ? `v=${ref.capturedVersion ?? 'unverified'}, stale=true [unverified — file exceeds version hash cap; re-read target range]`
        : `v=${ref.capturedVersion ?? 'unknown'}->${ref.currentVersion ?? 'changed'}, stale=true [modified — re-read source]`
    : `v=${ref.currentVersion ?? ref.capturedVersion ?? 'unknown'}, stale=false`;
  return `${loc}${symPart} [${versionPart}]`;
}

export function formatUpstreamHandoffLines(
  handoffs: readonly EvaluatedUpstreamHandoff[],
  options: {
    readonly independentReview?: boolean;
    readonly compact?: boolean;
  } = {},
): string[] {
  if (handoffs.length === 0) return [];
  const lines: string[] = [];

  if (options.independentReview) {
    lines.push(
      '- Independent Review Isolation: Upstream entries below are unverified location pointers only. Independently read source/diff on disk and verify every claim before approving.',
    );
  } else if (handoffs.some((h) => h.files.length > 0)) {
    lines.push(
      '- Structured Upstream Handoff (same-session): Prefer `code_outline` / `read_symbol` with the listed `v=` contentVersion and line ranges. Any file marked `stale=true` changed on disk — re-read fresh source before relying on upstream notes.',
    );
  }

  for (const h of handoffs) {
    const summaryMax = options.compact ? 180 : MAX_CONCLUSION_CHARS;
    const conclusionText = h.conclusion ? clipHeadTail(h.conclusion, summaryMax) : '';
    const header = `- [${h.taskKey}] ${h.title} (${h.status})${
      conclusionText
        ? options.independentReview
          ? ` | upstreamClaim(unverified): ${conclusionText}`
          : `: ${conclusionText}`
        : ''
    }`;
    lines.push(header);

    if (h.files.length > 0) {
      lines.push(`  - files: ${h.files.map(formatFileRef).join('; ')}`);
    }
    if (h.evidenceRefs.length > 0) {
      const shownEvidence = options.compact ? h.evidenceRefs.slice(0, 2) : h.evidenceRefs;
      lines.push(`  - evidence: ${shownEvidence.join(' | ')}`);
    }
    if (h.unresolvedItems.length > 0) {
      const shownUnresolved = options.compact ? h.unresolvedItems.slice(0, 2) : h.unresolvedItems;
      lines.push(`  - unresolved: ${shownUnresolved.join(' | ')}`);
    }
  }

  return lines;
}

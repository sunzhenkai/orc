import path from 'node:path';
import { resolveGitCommonRepoRoot } from '../adapters/git/git-delivery-inspector.js';
import { sanitizeArtifacts, splitTopLevelArtifactList } from '../domain/handoff-content.js';
import { isReadOnlyRole } from '../domain/roles.js';
import {
  isPendingWorkerProposal,
  resolveTaskNodeDisplayStatus,
} from '../domain/session-task-tree.js';
import {
  formatBinding,
  inferDefaultSpecialistRole,
  type SessionTask,
  type SessionTaskKind,
  type SessionTaskStatus,
  type SessionTaskTreeNode,
  type SpecialistRoleId,
} from '../domain/types.js';
import { parseStandardCheckFromTask } from './standard-check-executor.js';

export interface TaskConcurrencyProfile {
  readonly isReadOnly: boolean;
  readonly unclearScope: boolean;
  readonly touchedPaths: readonly string[];
  readonly writePaths: readonly string[];
}

const UNCLEAR_SCOPE_RE =
  /\b(?:unknown\s+scope|unclear\s+scope|tbd|to\s+be\s+determined|whole\s+repo(?:sitory)?|entire\s+codebase)\b|范围不明|范围未定|待定|全仓改动/iu;

const TASK_SCOPE_PATH_RE =
  /(?:^|[\s"'`(\[,;:])(\.?\/?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._*-]*|[A-Za-z0-9._-]+\.(?:[cm]?[jt]sx?|json|ya?ml|md|go|py|rs|css|scss|html|sql|sh|toml))(?=$|[\s"'`)\],;:])/gu;

function extractTaskScopePaths(
  task: Pick<SessionTask, 'title' | 'objective' | 'acceptance' | 'note'>,
): string[] {
  const text = [task.objective, task.acceptance, task.note ?? '', task.title]
    .filter(Boolean)
    .join('\n');
  // Strip URLs so host/path segments aren't misread as workspace paths
  const withoutUrls = text.replace(/https?:\/\/[^\s"'`)\]]+/giu, ' ');
  const found = new Set<string>();
  TASK_SCOPE_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TASK_SCOPE_PATH_RE.exec(withoutUrls)) !== null) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    if (/^v?\d+(?:\.\d+)+$/iu.test(raw)) continue;
    const normalized = raw
      .replace(/\\/gu, '/')
      .replace(/^\.\//u, '')
      .replace(/\/+$/u, '');
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
      continue;
    }
    found.add(normalized);
  }
  return Array.from(found).sort();
}

function pathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Classifies a SessionTask's concurrency & dynamic-backfill safety profile (Phase 3 B6):
 * - Identifies whether the task is strictly read-only.
 * - Extracts referenced workspace paths for write-conflict detection.
 * - Flags unclear scope (empty/TBD/unknown-scope objective or write-capable task with no target paths).
 */
export function classifyTaskForDynamicBackfill(
  task: Pick<SessionTask, 'title' | 'objective' | 'acceptance' | 'note' | 'roleId' | 'binding' | 'taskKind' | 'stepId'>,
): TaskConcurrencyProfile {
  const effectiveRoleId: SpecialistRoleId | undefined =
    task.roleId ??
    (!task.binding
      ? inferDefaultSpecialistRole({
          title: task.title,
          objective: task.objective,
          ...(task.taskKind ? { taskKind: task.taskKind } : {}),
          ...(task.stepId ? { stepId: task.stepId } : {}),
        })
      : undefined);

  const isReadOnly = Boolean(
    (effectiveRoleId && isReadOnlyRole(effectiveRoleId)) ||
      task.binding?.permissionMode === 'readonly' ||
      parseStandardCheckFromTask(task).kind === 'matched',
  );

  const touchedPaths = extractTaskScopePaths(task);
  const scopeText = `${task.title ?? ''} ${task.objective ?? ''} ${task.note ?? ''}`;
  const hasExplicitUnclearMarker = !task.objective.trim() || UNCLEAR_SCOPE_RE.test(scopeText);
  const unclearScope = hasExplicitUnclearMarker || (!isReadOnly && touchedPaths.length === 0);

  return {
    isReadOnly,
    unclearScope,
    touchedPaths,
    writePaths: isReadOnly ? [] : touchedPaths,
  };
}

/**
 * Returns true if starting `candidate` while `activeProfiles` are owned/in-flight would violate
 * B6 concurrency safety invariants (shared write path or unclear scope serialization).
 */
export function hasConcurrencyConflictWithActive(
  candidate: TaskConcurrencyProfile,
  activeProfiles: readonly TaskConcurrencyProfile[],
): boolean {
  if (activeProfiles.length === 0) return false;
  if (candidate.unclearScope) return true;
  for (const active of activeProfiles) {
    if (active.unclearScope) return true;
    if (!candidate.isReadOnly) {
      // Candidate writes: conflict if active touches overlapping path or active has unknown read/write scope
      if (active.touchedPaths.length === 0) return true;
      for (const wp of candidate.writePaths) {
        if (active.touchedPaths.some((ap) => pathsOverlap(wp, ap))) {
          return true;
        }
      }
    } else if (!active.isReadOnly) {
      // Active writes while candidate reads: conflict if candidate paths are unspecified or overlap active write paths
      if (candidate.touchedPaths.length === 0) return true;
      for (const ap of active.writePaths) {
        if (candidate.touchedPaths.some((cp) => pathsOverlap(ap, cp))) {
          return true;
        }
      }
    }
  }
  return false;
}

export function sessionTaskStatusIcon(
  status: SessionTaskStatus,
  taskKind?: SessionTaskKind,
): string {
  if (isPendingWorkerProposal({ status, taskKind })) {
    return '◇';
  }
  switch (status) {
    case 'done':
      return '✓';
    case 'in_progress':
      return '▶';
    case 'waiting_approval':
      return '◷';
    case 'failed':
    case 'blocked':
      return '✗';
    case 'cancelled':
    case 'skipped':
      return '⊘';
    default:
      return '○';
  }
}

export function formatSessionTaskTreeLines(
  roots: readonly SessionTaskTreeNode[],
  options?: {
    readonly collapsedIds?: ReadonlySet<string>;
    readonly maxLines?: number;
    readonly showIds?: boolean;
  },
): string[] {
  const out: string[] = [];
  const collapsed = options?.collapsedIds;
  const maxLines = options?.maxLines;
  const showIds = options?.showIds ?? false;

  const visit = (nodes: readonly SessionTaskTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length; i += 1) {
      if (maxLines !== undefined && out.length >= maxLines) return;
      const node = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const connector = node.depth === 0 ? '' : isLast ? '└─ ' : '├─ ';
      const isCollapsed = collapsed?.has(node.id) ?? false;
      const foldMark =
        node.children.length > 0 ? (isCollapsed ? `[+${node.children.length}] ` : '') : '';
      const keyTag = node.key ? `[${node.key}] ` : '';
      const roleTag = node.roleId ? ` @${node.roleId}` : '';
      const workerTag = node.binding ? ` · ${formatBinding(node.binding)}` : '';
      const depsTag = node.dependsOn.length > 0 ? ` ←${node.dependsOn.join(',')}` : '';
      const idTag = showIds ? ` (${node.id})` : '';
      const noteTag = node.note ? ` — ${node.note}` : '';
      out.push(
        `${prefix}${connector}${sessionTaskStatusIcon(resolveTaskNodeDisplayStatus(node), node.taskKind)} ${foldMark}${keyTag}${node.title}${roleTag}${workerTag}${depsTag}${idTag}${noteTag}`,
      );
      if (node.children.length > 0 && !isCollapsed) {
        const nextPrefix = node.depth === 0 ? '  ' : `${prefix}${isLast ? '   ' : '│  '}`;
        visit(node.children, nextPrefix);
      }
    }
  };

  visit(roots, '');
  return out;
}

export function extractJsonArrayFromText(raw: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(raw);
  const candidate = fenced?.[1]?.trim() ?? raw.trim();
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start < 0 || end <= start) {
    throw new Error('Could not find a JSON array in agent output.');
  }
  return JSON.parse(candidate.slice(start, end + 1)) as unknown;
}

export function extractSummaryFromOutput(text: string): string {
  const cleaned = text.replace(/\n\s*ARTIFACTS\s*:\s*[^\n]*$/imu, '').trim();
  const match = /^##\s*(?:Summary|总结|结果)\s*\n+([\s\S]*?)(?=\n##\s|$)/imu.exec(cleaned);
  const raw = (match?.[1] ?? cleaned).replace(/\n\s*ARTIFACTS\s*:\s*[^\n]*$/imu, '').trim();
  if (raw.length <= 500) return raw;
  return `${raw.slice(0, 497).trimEnd()}...`;
}

export function extractArtifactsFromOutput(text: string): string[] {
  const raw: string[] = [];
  const headerRe = /^##\s*(?:Artifacts|Files|产出|改动文件)[ \t]*$/imu;
  const headerMatch = headerRe.exec(text);
  if (headerMatch) {
    const afterHeader = text.slice(headerMatch.index + headerMatch[0].length);
    for (const line of afterHeader.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^#{1,6}\s/u.test(trimmed) || /^\s*ARTIFACTS\s*:/iu.test(trimmed)) {
        break;
      }
      const cleaned = trimmed
        .replace(/^\s*[-*•]\s*/u, '')
        .replace(/`/gu, '')
        .trim();
      if (cleaned && cleaned.length < 512) {
        raw.push(cleaned);
      }
    }
  }
  const inline = /^\s*ARTIFACTS\s*:\s*(.+)$/imu.exec(text);
  if (inline?.[1]) {
    raw.push(...splitTopLevelArtifactList(inline[1]));
  }
  return sanitizeArtifacts(raw, { maxItems: 20, maxItemLength: 512 });
}

/**
 * Preserves the main/common repository root for any artifact located inside an active nested
 * sub-repo worktree before a later delivery step cleans up that worktree.
 */
export async function enrichArtifactsWithWorktreeCommonRoots(
  artifacts: readonly string[],
  cwd: string,
  sessionRepoRoot?: string,
): Promise<string[]> {
  if (artifacts.length === 0) return [];
  const resolvedSessionRoot = sessionRepoRoot ? path.resolve(sessionRepoRoot) : undefined;
  const extraRoots: string[] = [];
  const seenRoots = new Set<string>();
  for (const entry of artifacts) {
    const commonRoot = await resolveGitCommonRepoRoot(entry, cwd).catch(() => undefined);
    if (!commonRoot) continue;
    const norm = path.resolve(commonRoot);
    if (resolvedSessionRoot && norm === resolvedSessionRoot) continue;
    if (seenRoots.has(norm)) continue;
    seenRoots.add(norm);
    extraRoots.push(norm);
  }
  if (extraRoots.length === 0) return [...artifacts];
  return sanitizeArtifacts([...artifacts, ...extraRoots], { maxItems: 24, maxItemLength: 512 });
}

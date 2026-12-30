import fs from 'node:fs';
import path from 'node:path';
import { codeOutline } from './symbol-reader.js';
import type { SessionTask } from './types.js';

const TEST_WRITING_TASK_RE =
  /(?:\b(?:write|add|create|update|implement|expand|author)\b[^.\n]{0,48}\b(?:unit\s+|integration\s+|regression\s+|e2e\s+)?tests?\b|\b(?:tests?|__tests__)\/[A-Za-z0-9._/-]+\.(?:test|spec)\.[cm]?[jt]sx?\b|\b[A-Za-z0-9._/-]+\.(?:test|spec)\.[cm]?[jt]sx?\b|写(?:单测|测试|用例)|补(?:充|齐)?(?:单测|回归测试|回归单测|测试用例)|新增(?:单测|测试)|测试套件)/iu;

const WORKSPACE_FILE_REF_RE =
  /(?:^|[\s`"'([,])((?:src|tests|lib|packages)\/[A-Za-z0-9._/-]+\.[cm]?[jt]sx?)(?=$|[\s`"'.,;:)\]])/gu;

const MAX_SOURCE_FILES_FOR_SIGNATURES = 4;
const MAX_SIGNATURES_PER_FILE = 12;
const MAX_ADJACENT_TEST_PATHS = 5;
const MAX_TOTAL_BLOCK_CHARS = 3200;

export function isTestWritingTask(
  task: Pick<SessionTask, 'title' | 'objective' | 'acceptance' | 'note'>,
): boolean {
  const combined = [task.title, task.objective, task.acceptance ?? '', task.note ?? ''].join('\n');
  return TEST_WRITING_TASK_RE.test(combined);
}

function normalizeRelPath(workspaceRoot: string, rawPath: string): string | undefined {
  const cleaned = rawPath.trim().replace(/^['"`]|['"`]$/gu, '').replace(/#L\d+(?:-L?\d+)?$/iu, '').replace(/:\d+(?::\d+)?$/u, '');
  if (!cleaned || cleaned.includes('..')) return undefined;
  const resolvedRoot = path.resolve(workspaceRoot);
  const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(resolvedRoot, cleaned);
  const rel = path.relative(resolvedRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join('/');
}

function isTestFilePath(relPath: string): boolean {
  return /(?:^|\/)(?:tests?|__tests__)\//iu.test(relPath) || /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(relPath);
}

function isTsJsSourcePath(relPath: string): boolean {
  return /\.[cm]?[jt]sx?$/iu.test(relPath) && !isTestFilePath(relPath) && !relPath.endsWith('.d.ts');
}

function stemTokens(relPath: string): string[] {
  const base = path.posix
    .basename(relPath)
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/iu, '')
    .replace(/\.[cm]?[jt]sx?$/iu, '')
    .toLowerCase();
  return base
    .split(/[-_.]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);
}

function discoverAdjacentTestFiles(
  workspaceRoot: string,
  sourceRelPaths: readonly string[],
  explicitTestPaths: readonly string[],
): string[] {
  const resolvedRoot = path.resolve(workspaceRoot);
  const results: string[] = [];
  const seen = new Set<string>();

  const pushIfExists = (relPath: string): void => {
    if (seen.has(relPath) || results.length >= MAX_ADJACENT_TEST_PATHS) return;
    const abs = path.resolve(resolvedRoot, relPath);
    try {
      if (fs.statSync(abs).isFile()) {
        seen.add(relPath);
        results.push(relPath);
      }
    } catch {
      // ignore missing file
    }
  };

  // 1) Explicit test paths mentioned in task or upstream artifacts (if already on disk)
  for (const tp of explicitTestPaths) {
    pushIfExists(tp);
  }

  // 2) Co-located sibling test files next to source files
  for (const src of sourceRelPaths) {
    const ext = path.posix.extname(src);
    const baseNoExt = src.slice(0, -ext.length);
    for (const suffix of [`.test${ext}`, `.spec${ext}`]) {
      pushIfExists(`${baseNoExt}${suffix}`);
    }
  }

  // 3) Matching files in top-level `tests/` directory ranked by stem token overlap
  const testsDir = path.join(resolvedRoot, 'tests');
  const wantedTokens = new Set<string>();
  for (const src of sourceRelPaths) {
    for (const tok of stemTokens(src)) wantedTokens.add(tok);
  }

  if (results.length < MAX_ADJACENT_TEST_PATHS && wantedTokens.size > 0) {
    try {
      const entries = fs.readdirSync(testsDir, { withFileTypes: true });
      const scored: Array<{ readonly rel: string; readonly score: number }> = [];
      for (const ent of entries) {
        if (!ent.isFile() || !/\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(ent.name)) continue;
        const rel = `tests/${ent.name}`;
        if (seen.has(rel)) continue;
        const lower = ent.name.toLowerCase();
        let score = 0;
        for (const tok of wantedTokens) {
          if (lower.includes(tok)) score += 1;
        }
        if (score > 0) {
          scored.push({ rel, score });
        }
      }
      scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
      for (const item of scored) {
        if (results.length >= MAX_ADJACENT_TEST_PATHS) break;
        seen.add(item.rel);
        results.push(item.rel);
      }
    } catch {
      // tests/ directory not present
    }
  }

  return results;
}

export interface BuildTestWritingContextInput {
  readonly workspaceRoot: string;
  readonly task: Pick<SessionTask, 'key' | 'title' | 'objective' | 'acceptance' | 'note' | 'dependsOn'>;
  readonly allTasks: readonly SessionTask[];
}

/**
 * Phase 5 W2 (G5): Builds a compact, grounded test-writing context section for non-reviewer
 * test-writing tasks containing:
 * 1. Known adjacent existing test file paths (for style & helper reuse)
 * 2. Real exported function/class/type signatures extracted directly from disk via `codeOutline`
 * 3. Upstream completed task evidence references (`task_get_output` pointers)
 *
 * Strictly read-only, bounded, and NEVER applied to independent reviewer tasks.
 */
export function buildTestWritingContextBlock(
  input: BuildTestWritingContextInput,
): string | undefined {
  if (!isTestWritingTask(input.task)) return undefined;

  const sourceSet = new Set<string>();
  const explicitTestSet = new Set<string>();
  const upstreamRefs: string[] = [];

  const collectPath = (raw: string): void => {
    const rel = normalizeRelPath(input.workspaceRoot, raw);
    if (!rel) return;
    if (isTestFilePath(rel)) {
      explicitTestSet.add(rel);
    } else if (isTsJsSourcePath(rel)) {
      sourceSet.add(rel);
    }
  };

  // Extract file paths from task text
  const taskText = [
    input.task.title,
    input.task.objective,
    input.task.acceptance ?? '',
    input.task.note ?? '',
  ].join('\n');
  for (const m of taskText.matchAll(WORKSPACE_FILE_REF_RE)) {
    if (m[1]) collectPath(m[1]);
  }

  // Extract artifacts & evidence references from completed upstream dependencies (or recent done tasks)
  const byKey = new Map(input.allTasks.filter((t) => t.key).map((t) => [t.key!, t]));
  const upstreamTasks: SessionTask[] = [];
  for (const depKey of input.task.dependsOn) {
    const up = byKey.get(depKey);
    if (up && up.status === 'done') upstreamTasks.push(up);
  }
  if (upstreamTasks.length === 0) {
    for (const t of input.allTasks) {
      if (t.status === 'done' && t.artifacts.length > 0 && t.taskKind !== 'proposal') {
        upstreamTasks.push(t);
      }
    }
  }
  for (const up of upstreamTasks.slice(-6)) {
    const cleanArts = up.artifacts
      .map((a) => normalizeRelPath(input.workspaceRoot, a))
      .filter((a): a is string => Boolean(a));
    for (const art of cleanArts) collectPath(art);
    if (up.key) {
      const artSummary = cleanArts.length > 0 ? ` (${cleanArts.slice(0, 4).join(', ')})` : '';
      upstreamRefs.push(`- [${up.key}]${artSummary} -> \`task_get_output({ taskRef: "${up.key}" })\``);
    }
  }

  const sourceFiles = Array.from(sourceSet).slice(0, MAX_SOURCE_FILES_FOR_SIGNATURES);
  const adjacentTests = discoverAdjacentTestFiles(
    input.workspaceRoot,
    sourceFiles,
    Array.from(explicitTestSet),
  );

  // Extract real exported signatures from source files using `codeOutline`
  const signatureLines: string[] = [];
  for (const srcRel of sourceFiles) {
    try {
      const outline = codeOutline({
        workspaceRoot: input.workspaceRoot,
        filePath: srcRel,
        exportedOnly: true,
        limit: MAX_SIGNATURES_PER_FILE,
      });
      if (outline.symbols.length === 0) continue;
      signatureLines.push(`- \`${outline.relativePath}\` (v=${outline.contentVersion}, L1-L${outline.totalLines}):`);
      for (const sym of outline.symbols) {
        const compactSig = sym.signature.replace(/\s+/gu, ' ').trim().slice(0, 140);
        signatureLines.push(`  - L${sym.startLine}-L${sym.endLine} [${sym.kind}] \`${compactSig}\``);
      }
    } catch {
      // Skip unreadable or non-existent paths gracefully
    }
  }

  if (adjacentTests.length === 0 && signatureLines.length === 0 && upstreamRefs.length === 0) {
    return undefined;
  }

  const lines: string[] = [
    '## Test-Writing Reference (Adjacent Tests & Real Signatures)',
    '- Prefer `code_outline` / `read_symbol` with the listed `v=` version before full-file reads; expand freely whenever full context is needed.',
  ];
  if (adjacentTests.length > 0) {
    lines.push(`- **Adjacent Test Files**: ${adjacentTests.map((p) => `\`${p}\``).join(', ')}`);
  }
  if (signatureLines.length > 0) {
    lines.push('- **Exported Target Signatures (Verified on Disk)**:', ...signatureLines);
  }
  if (upstreamRefs.length > 0) {
    lines.push('- **Upstream Evidence References**:', ...upstreamRefs);
  }

  const joined = lines.join('\n');
  if (joined.length <= MAX_TOTAL_BLOCK_CHARS) return joined;
  return `${joined.slice(0, MAX_TOTAL_BLOCK_CHARS - 32)}\n- *(Test reference trimmed)*`;
}

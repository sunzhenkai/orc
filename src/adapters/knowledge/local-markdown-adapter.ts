import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  KnowledgeAdapter,
  KnowledgeAdapterRuntimeContext,
  KnowledgeCapabilities,
  KnowledgeDocRef,
  KnowledgeDocument,
  KnowledgeHealthResult,
  KnowledgeSearchHit,
  KnowledgeSearchQuery,
  KnowledgeSearchResponse,
  KnowledgeSourceConfig,
  KnowledgeWriteInput,
  KnowledgeWriteResult,
} from '../../domain/knowledge.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.tmp', '.worktrees']);
const MAX_WALK_FILES = 500;

function expandHomeAndResolve(rawDir: string, cwd: string): string {
  const trimmed = rawDir.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith(`~${path.sep}`)) {
    return path.resolve(path.join(os.homedir(), trimmed.slice(2)));
  }
  return path.resolve(cwd, trimmed);
}

function requireRootDir(source: KnowledgeSourceConfig, cwd: string): string {
  const raw = source.rootDir?.trim();
  if (!raw) {
    throw new Error(`local-markdown knowledge source '${source.id}' is missing required rootDir.`);
  }
  return expandHomeAndResolve(raw, cwd);
}

function assertInsideRoot(rootDir: string, candidate: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, candidate);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path '${candidate}' escapes knowledge root '${resolvedRoot}'.`);
  }
  return resolvedTarget;
}

function toPosixRel(rootDir: string, fullPath: string): string {
  return path.relative(rootDir, fullPath).split(path.sep).join('/');
}

async function walkMarkdownFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [];
  const queue: string[] = [rootDir];
  while (queue.length > 0 && files.length < MAX_WALK_FILES) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= MAX_WALK_FILES) break;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          queue.push(path.join(dir, entry.name));
        }
        continue;
      }
      if (entry.isFile() && /\.(?:md|mdx|markdown)$/iu.test(entry.name)) {
        files.push(path.join(dir, entry.name));
      }
    }
  }
  return files;
}

function extractTitle(content: string, fallbackName: string): string {
  const fmTitle = /^---\s*\n[\s\S]*?^title\s*:\s*["']?(.+?)["']?\s*$/mu.exec(content);
  if (fmTitle?.[1]?.trim()) return fmTitle[1].trim();
  const h1 = /^#\s+(.+?)\s*$/mu.exec(content);
  if (h1?.[1]?.trim()) return h1[1].trim();
  return fallbackName.replace(/\.(?:md|mdx|markdown)$/iu, '');
}

function extractOutline(content: string): string[] {
  const out: string[] = [];
  let inFence = false;
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*$/u.exec(line);
    if (m?.[1] && m[2]) {
      out.push(`L${i + 1}: ${m[1]} ${m[2]}`);
    }
  }
  return out;
}

function extractSection(content: string, heading: string): string {
  const needle = heading.trim().replace(/^#+/u, '').trim().toLowerCase();
  if (!needle) return content;
  const lines = content.split(/\r?\n/u);
  let inFence = false;
  let startIdx = -1;
  let startLevel = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*$/u.exec(line);
    if (!m?.[1] || !m[2]) continue;
    const level = m[1].length;
    const text = m[2].trim().toLowerCase();
    if (startIdx === -1) {
      if (text === needle || text.includes(needle)) {
        startIdx = i;
        startLevel = level;
      }
    } else if (level <= startLevel) {
      return lines.slice(startIdx, i).join('\n').trimEnd();
    }
  }
  if (startIdx === -1) return '';
  return lines.slice(startIdx).join('\n').trimEnd();
}

function sanitizeSlugFilename(raw: string): string {
  const base = raw.trim().replace(/\.md$/iu, '');
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64);
  return `${slug || 'note'}.md`;
}

function buildFrontmatterContent(input: KnowledgeWriteInput): string {
  const body = (input.content ?? '').trim();
  if (body.startsWith('---\n') || body.startsWith('---\r\n')) {
    return `${body}\n`;
  }
  const title = (input.title?.trim() || 'Untitled Note').replace(/"/gu, '\\"');
  const date = new Date().toISOString().slice(0, 10);
  const tagsLine =
    input.tags && input.tags.length > 0
      ? `tags: [${input.tags.map((t) => `"${t.replace(/"/gu, '\\"')}"`).join(', ')}]\n`
      : '';
  return `---\ntitle: "${title}"\ndate: ${date}\n${tagsLine}---\n\n${body}\n`;
}

export class LocalMarkdownKnowledgeAdapter implements KnowledgeAdapter {
  readonly kind = 'local-markdown' as const;
  readonly capabilities: KnowledgeCapabilities = {
    searchModes: ['keyword'],
    read: true,
    writeModes: ['create', 'append', 'patch', 'ingest'],
    spaces: false,
    optimisticLocking: false,
  };

  async healthCheck(
    source: KnowledgeSourceConfig,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeHealthResult> {
    try {
      const rootDir = requireRootDir(source, ctx.cwd);
      const stat = await fs.stat(rootDir).catch(() => undefined);
      if (!stat) {
        return {
          ok: false,
          sourceId: source.id,
          kind: this.kind,
          detail: `Directory does not exist: ${rootDir}`,
          error: `Create '${rootDir}' or update rootDir.`,
        };
      }
      if (!stat.isDirectory()) {
        return {
          ok: false,
          sourceId: source.id,
          kind: this.kind,
          detail: `Path is not a directory: ${rootDir}`,
          error: 'Expected a directory path for local-markdown knowledge source.',
        };
      }
      const files = await walkMarkdownFiles(rootDir);
      return {
        ok: true,
        sourceId: source.id,
        kind: this.kind,
        detail: `Local Markdown directory ready (${rootDir}) · ${files.length} markdown file(s)`,
      };
    } catch (err) {
      return {
        ok: false,
        sourceId: source.id,
        kind: this.kind,
        detail: 'Health check error',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async search(
    source: KnowledgeSourceConfig,
    query: KnowledgeSearchQuery,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeSearchResponse> {
    const rootDir = requireRootDir(source, ctx.cwd);
    const files = await walkMarkdownFiles(rootDir);
    const terms = query.query
      .trim()
      .toLowerCase()
      .split(/\s+/u)
      .filter(Boolean);
    const folderPrefix = query.folder?.trim().replace(/^\/+|\/+$/gu, '').toLowerCase();
    const limit = Math.max(1, Math.min(50, query.limit ?? 10));

    const scored: Array<{ readonly score: number; readonly hit: KnowledgeSearchHit }> = [];
    for (const fullPath of files) {
      const rel = toPosixRel(rootDir, fullPath);
      if (folderPrefix && !rel.toLowerCase().startsWith(`${folderPrefix}/`) && rel.toLowerCase() !== folderPrefix) {
        continue;
      }
      let content: string;
      try {
        content = await fs.readFile(fullPath, 'utf8');
      } catch {
        continue;
      }
      const title = extractTitle(content, path.basename(fullPath));
      const lowerTitle = title.toLowerCase();
      const lowerRel = rel.toLowerCase();
      const lowerContent = content.toLowerCase();

      let score = 0;
      let matchedTerms = 0;
      let firstMatchIdx = -1;
      for (const term of terms) {
        let termMatched = false;
        if (lowerTitle.includes(term)) {
          score += 10;
          termMatched = true;
        }
        if (lowerRel.includes(term)) {
          score += 6;
          termMatched = true;
        }
        const idx = lowerContent.indexOf(term);
        if (idx >= 0) {
          score += 3;
          termMatched = true;
          if (firstMatchIdx === -1 || idx < firstMatchIdx) firstMatchIdx = idx;
        }
        if (termMatched) matchedTerms += 1;
      }
      if (terms.length > 0 && score === 0) continue;
      if (terms.length > 1 && matchedTerms === terms.length) {
        score += 20;
      }
      if (terms.length === 0) score = 1;

      const snippetStart = firstMatchIdx >= 0 ? Math.max(0, firstMatchIdx - 60) : 0;
      const snippet = content
        .slice(snippetStart, snippetStart + 180)
        .replace(/\s+/gu, ' ')
        .trim();

      scored.push({
        score,
        hit: {
          sourceId: source.id,
          docId: rel,
          title,
          path: rel,
          score,
          matchType: 'keyword',
          ...(snippet ? { snippet } : {}),
        },
      });
    }

    scored.sort((a, b) => b.score - a.score || a.hit.path.localeCompare(b.hit.path));
    return {
      sourceId: source.id,
      effectiveMode: 'keyword',
      hits: scored.slice(0, limit).map((s) => s.hit),
    };
  }

  async read(
    source: KnowledgeSourceConfig,
    ref: KnowledgeDocRef,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeDocument> {
    const rootDir = requireRootDir(source, ctx.cwd);
    const relInput = (ref.path ?? ref.docId ?? '').trim().replace(/^\/+/u, '');
    if (!relInput) {
      throw new Error('local-markdown read requires path or docId.');
    }
    const fullPath = assertInsideRoot(rootDir, relInput);
    const content = await fs.readFile(fullPath, 'utf8');
    const rel = toPosixRel(rootDir, fullPath);
    const title = extractTitle(content, path.basename(fullPath));

    if (ref.outlineOnly) {
      return {
        sourceId: source.id,
        docId: rel,
        title,
        path: rel,
        outline: extractOutline(content),
      };
    }

    const body = ref.heading?.trim() ? extractSection(content, ref.heading) : content;
    return {
      sourceId: source.id,
      docId: rel,
      title,
      path: rel,
      ...(ref.metaOnly ? {} : { content: body }),
    };
  }

  async write(
    source: KnowledgeSourceConfig,
    input: KnowledgeWriteInput,
    ctx: KnowledgeAdapterRuntimeContext,
  ): Promise<KnowledgeWriteResult> {
    const rootDir = requireRootDir(source, ctx.cwd);

    if (input.mode === 'create' || input.mode === 'ingest') {
      const content = input.content?.trim() ?? '';
      if (!content) {
        throw new Error(`local-markdown ${input.mode} requires non-empty content.`);
      }
      const filename =
        input.filename?.trim() || sanitizeSlugFilename(input.title?.trim() || 'note');
      const folder = (input.path ?? input.archiveFolder ?? '').trim().replace(/^\/+|\/+$/gu, '');
      const relTarget = folder ? `${folder}/${filename}` : filename;
      const fullPath = assertInsideRoot(rootDir, relTarget);
      const normalizedRel = toPosixRel(rootDir, fullPath);

      if (input.dryRun) {
        return {
          ok: true,
          sourceId: source.id,
          mode: input.mode,
          dryRun: true,
          docId: normalizedRel,
          path: normalizedRel,
          detail: `Dry-run: would write ${fullPath}`,
        };
      }

      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, buildFrontmatterContent(input), 'utf8');
      return {
        ok: true,
        sourceId: source.id,
        mode: input.mode,
        docId: normalizedRel,
        path: normalizedRel,
      };
    }

    // append or patch
    const relInput = (input.path ?? input.docId ?? '').trim().replace(/^\/+/u, '');
    if (!relInput) {
      throw new Error(`local-markdown ${input.mode} requires path or docId.`);
    }
    const fullPath = assertInsideRoot(rootDir, relInput);
    const existing = await fs.readFile(fullPath, 'utf8');
    let nextContent: string;

    if (input.replaceOld !== undefined && input.replaceNew !== undefined) {
      if (!existing.includes(input.replaceOld)) {
        throw new Error(`Target text not found in '${relInput}'.`);
      }
      nextContent = existing.replace(input.replaceOld, input.replaceNew);
    } else {
      const addition = (input.content ?? '').trim();
      if (!addition) {
        throw new Error(`local-markdown ${input.mode} requires non-empty content.`);
      }
      const cleanHeading = input.heading?.trim().replace(/^#+/u, '').trim();
      const suffix = cleanHeading
        ? `\n\n## ${cleanHeading}\n\n${addition}\n`
        : `\n\n${addition}\n`;
      nextContent = `${existing.trimEnd()}${suffix}`;
    }

    const normalizedRel = toPosixRel(rootDir, fullPath);
    if (input.dryRun) {
      return {
        ok: true,
        sourceId: source.id,
        mode: input.mode,
        dryRun: true,
        docId: normalizedRel,
        path: normalizedRel,
        detail: `Dry-run: would update ${fullPath}`,
      };
    }

    await fs.writeFile(fullPath, nextContent, 'utf8');
    return {
      ok: true,
      sourceId: source.id,
      mode: input.mode,
      docId: normalizedRel,
      path: normalizedRel,
    };
  }
}

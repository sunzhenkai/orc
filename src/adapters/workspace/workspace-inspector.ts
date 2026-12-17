import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CONTEXT_FILE_NAMES = ['AGENTS.md', 'CLAUDE.md', path.join('.orc', 'context.md')] as const;
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.tmp',
  'tmp',
  '.next',
  '.turbo',
  '.cache',
  'worktrees',
]);

const MAX_AT_FILE_BYTES = 32 * 1024;
const MAX_AT_TOTAL_BYTES = 64 * 1024;

export interface GitWorkspaceStatus {
  readonly branch: string;
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly rootDir: string;
}

export interface DiscoveredContextFile {
  readonly path: string;
  readonly displayPath: string;
  readonly bytes: number;
  readonly estimatedTokens: number;
}

export interface DiscoveredSkill {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly scope: 'project' | 'global';
}

export interface SkillCollision {
  readonly name: string;
  readonly activePath: string;
  readonly activeScope: 'project' | 'global';
  readonly skippedPath: string;
  readonly skippedScope: 'project' | 'global';
}

export interface PromptTemplate {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly scope: 'project' | 'global';
  readonly content: string;
}

export interface WorkspaceSnapshot {
  readonly cwd: string;
  readonly displayCwd: string;
  readonly git?: GitWorkspaceStatus;
  readonly contextFiles: readonly DiscoveredContextFile[];
  readonly skills: readonly DiscoveredSkill[];
  readonly skillCollisions: readonly SkillCollision[];
  readonly promptTemplates: readonly PromptTemplate[];
  readonly estimatedContextTokens: number;
}

export interface ResolvedAtReference {
  readonly rawToken: string;
  readonly relPath: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly content: string;
}

export interface ResolveAtReferencesResult {
  readonly references: readonly ResolvedAtReference[];
  readonly warnings: readonly string[];
  readonly augmentedInput: string;
}

export function formatDisplayPath(targetPath: string, homeDir: string = os.homedir()): string {
  const resolved = path.resolve(targetPath);
  const resolvedHome = path.resolve(homeDir);
  if (resolved === resolvedHome) return '~';
  if (resolved.startsWith(`${resolvedHome}${path.sep}`)) {
    return `~${resolved.slice(resolvedHome.length)}`;
  }
  return resolved;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function inspectGitStatus(cwd: string): Promise<GitWorkspaceStatus | undefined> {
  try {
    const [{ stdout: rootOut }, { stdout: branchOut }, { stdout: statusOut }] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd, timeout: 1500 }),
      execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeout: 1500 }),
      execFileAsync('git', ['status', '--porcelain=v1'], { cwd, timeout: 1500 }),
    ]);

    const rootDir = rootOut.trim();
    const branch = branchOut.trim() || 'HEAD';
    let dirtyCount = 0;
    let untrackedCount = 0;
    for (const rawLine of statusOut.split(/\r?\n/u)) {
      if (!rawLine || rawLine.length < 2) continue;
      if (rawLine.startsWith('??')) {
        untrackedCount += 1;
      } else {
        dirtyCount += 1;
      }
    }
    return { branch, dirtyCount, untrackedCount, rootDir };
  } catch {
    return undefined;
  }
}

export async function discoverContextFiles(
  cwd: string,
  options?: { readonly stopDir?: string; readonly homeDir?: string },
): Promise<DiscoveredContextFile[]> {
  const homeDir = options?.homeDir ?? os.homedir();
  const resolvedCwd = path.resolve(cwd);
  const stopDir = options?.stopDir ? path.resolve(options.stopDir) : resolvedCwd;

  const dirsToCheck: string[] = [];
  let cursor = resolvedCwd;
  for (let depth = 0; depth < 6; depth += 1) {
    dirsToCheck.push(cursor);
    if (cursor === stopDir) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const seen = new Set<string>();
  const found: DiscoveredContextFile[] = [];

  for (const dir of dirsToCheck) {
    for (const relName of CONTEXT_FILE_NAMES) {
      const fullPath = path.join(dir, relName);
      if (seen.has(fullPath)) continue;
      try {
        const stat = await fs.stat(fullPath);
        if (!stat.isFile()) continue;
        seen.add(fullPath);
        const content = await fs.readFile(fullPath, 'utf8');
        found.push({
          path: fullPath,
          displayPath: formatDisplayPath(fullPath, homeDir),
          bytes: stat.size,
          estimatedTokens: estimateTokens(content),
        });
      } catch {
        // Ignore absent or unreadable files
      }
    }
  }

  return found;
}

function parseSkillFrontmatter(markdown: string, fallbackName: string): { name: string; description: string } {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(markdown);
  if (!fmMatch?.[1]) {
    return { name: fallbackName, description: '' };
  }
  const block = fmMatch[1];
  const nameMatch = /^name\s*:\s*(.+)$/mu.exec(block);
  const descMatch = /^description\s*:\s*(.+)$/mu.exec(block);
  const clean = (raw?: string) => (raw ? raw.trim().replace(/^['"]|['"]$/gu, '') : '');
  return {
    name: clean(nameMatch?.[1]) || fallbackName,
    description: clean(descMatch?.[1]),
  };
}

async function scanSkillsDir(
  dir: string,
  scope: 'project' | 'global',
): Promise<DiscoveredSkill[]> {
  const results: DiscoveredSkill[] = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillFile = path.join(dir, entry.name, 'SKILL.md');
      if (!(await fileExists(skillFile))) continue;
      try {
        const raw = await fs.readFile(skillFile, 'utf8');
        const meta = parseSkillFrontmatter(raw.slice(0, 4096), entry.name);
        results.push({
          name: meta.name,
          description: meta.description,
          path: skillFile,
          scope,
        });
      } catch {
        // Ignore broken symlink or unreadable skill
      }
    }
  } catch {
    // Directory does not exist
  }
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export async function discoverSkills(
  cwd: string,
  options?: { readonly homeDir?: string },
): Promise<{ readonly skills: readonly DiscoveredSkill[]; readonly collisions: readonly SkillCollision[] }> {
  const homeDir = options?.homeDir ?? os.homedir();
  const projectDir = path.join(path.resolve(cwd), '.agents', 'skills');
  const globalDir = path.join(path.resolve(homeDir), '.agents', 'skills');

  const sameDir = path.resolve(projectDir) === path.resolve(globalDir);
  const projectSkills = await scanSkillsDir(projectDir, 'project');
  const globalSkills = sameDir ? [] : await scanSkillsDir(globalDir, 'global');

  const activeByName = new Map<string, DiscoveredSkill>();
  const collisions: SkillCollision[] = [];

  for (const skill of [...projectSkills, ...globalSkills]) {
    const existing = activeByName.get(skill.name);
    if (!existing) {
      activeByName.set(skill.name, skill);
    } else if (existing.path !== skill.path) {
      collisions.push({
        name: skill.name,
        activePath: existing.path,
        activeScope: existing.scope,
        skippedPath: skill.path,
        skippedScope: skill.scope,
      });
    }
  }

  return {
    skills: [...activeByName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    collisions,
  };
}

async function scanPromptDir(
  dir: string,
  scope: 'project' | 'global',
): Promise<PromptTemplate[]> {
  const results: PromptTemplate[] = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const content = await fs.readFile(fullPath, 'utf8');
        const name = entry.name.slice(0, -3);
        const firstLine = content
          .split(/\r?\n/u)
          .map((l) => l.trim())
          .find((l) => l.length > 0 && !l.startsWith('---'));
        const description = firstLine ? firstLine.replace(/^#+\s*/u, '').slice(0, 72) : name;
        results.push({ name, description, path: fullPath, scope, content: content.trim() });
      } catch {
        // Ignore unreadable prompt template
      }
    }
  } catch {
    // Directory does not exist
  }
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export async function discoverPromptTemplates(
  cwd: string,
  options?: { readonly homeDir?: string },
): Promise<PromptTemplate[]> {
  const homeDir = options?.homeDir ?? os.homedir();
  const projectDir = path.join(path.resolve(cwd), '.orc', 'prompts');
  const globalDir = path.join(path.resolve(homeDir), '.orc', 'prompts');

  const sameDir = path.resolve(projectDir) === path.resolve(globalDir);
  const projectPrompts = await scanPromptDir(projectDir, 'project');
  const globalPrompts = sameDir ? [] : await scanPromptDir(globalDir, 'global');

  const byName = new Map<string, PromptTemplate>();
  for (const item of [...projectPrompts, ...globalPrompts]) {
    if (!byName.has(item.name)) {
      byName.set(item.name, item);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function inspectWorkspace(
  cwd: string,
  options?: { readonly homeDir?: string },
): Promise<WorkspaceSnapshot> {
  const homeDir = options?.homeDir ?? os.homedir();
  const resolvedCwd = path.resolve(cwd);
  const git = await inspectGitStatus(resolvedCwd);
  const [contextFiles, skillResult, promptTemplates] = await Promise.all([
    discoverContextFiles(resolvedCwd, {
      ...(git?.rootDir ? { stopDir: git.rootDir } : {}),
      homeDir,
    }),
    discoverSkills(resolvedCwd, { homeDir }),
    discoverPromptTemplates(resolvedCwd, { homeDir }),
  ]);

  const estimatedContextTokens = contextFiles.reduce((acc, f) => acc + f.estimatedTokens, 0);

  return {
    cwd: resolvedCwd,
    displayCwd: formatDisplayPath(resolvedCwd, homeDir),
    ...(git ? { git } : {}),
    contextFiles,
    skills: skillResult.skills,
    skillCollisions: skillResult.collisions,
    promptTemplates,
    estimatedContextTokens,
  };
}

export async function listWorkspaceFiles(cwd: string, limit = 400): Promise<string[]> {
  const root = path.resolve(cwd);
  const files: string[] = [];

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (files.length >= limit || depth > 5) return;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= limit) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(root, fullPath).split(path.sep).join('/');
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        files.push(relPath);
      }
    }
  }

  await walk(root, 0);
  return files;
}

function resolveScopedFile(cwd: string, rel: string): string {
  const root = path.resolve(cwd);
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path '${rel}' escapes workspace root`);
  }
  return target;
}

/**
 * Resolves @relative/path file mentions in user input inside the workspace boundary.
 * Only matches '@' preceded by start-of-line or whitespace so email addresses and
 * agent specs (e.g. acp:kimi@k3) are never treated as file paths.
 */
export async function resolveAtFileReferences(
  cwd: string,
  input: string,
): Promise<ResolveAtReferencesResult> {
  const tokenRegex = /(?:^|[\s(])@([A-Za-z0-9_./-]+)/gu;
  const candidates: Array<{ rawToken: string; relPath: string }> = [];
  const seen = new Set<string>();

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(input)) !== null) {
    const rawRel = match[1]?.replace(/[),.:;!?]+$/u, '');
    if (!rawRel || seen.has(rawRel)) continue;
    seen.add(rawRel);
    candidates.push({ rawToken: `@${rawRel}`, relPath: rawRel });
  }

  if (candidates.length === 0) {
    return { references: [], warnings: [], augmentedInput: input };
  }

  const references: ResolvedAtReference[] = [];
  const warnings: string[] = [];
  let totalBytes = 0;

  for (const cand of candidates) {
    let fullPath: string;
    try {
      fullPath = resolveScopedFile(cwd, cand.relPath);
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) {
        // Silently ignore non-file tokens like @mentions that don't look like paths
        if (cand.relPath.includes('/') || cand.relPath.includes('.')) {
          warnings.push(`@${cand.relPath} is not a file`);
        }
        continue;
      }

      if (totalBytes >= MAX_AT_TOTAL_BYTES) {
        warnings.push(`Skipped @${cand.relPath}: total attached file budget (${MAX_AT_TOTAL_BYTES} bytes) reached`);
        continue;
      }

      const buf = await fs.readFile(fullPath);
      const allowedBytes = Math.min(MAX_AT_FILE_BYTES, MAX_AT_TOTAL_BYTES - totalBytes);
      const truncated = buf.byteLength > allowedBytes;
      const slice = buf.subarray(0, allowedBytes);
      const content = slice.toString('utf8');
      totalBytes += slice.byteLength;

      references.push({
        rawToken: cand.rawToken,
        relPath: cand.relPath,
        bytes: buf.byteLength,
        truncated,
        content,
      });
    } catch {
      if (cand.relPath.includes('/') || cand.relPath.includes('.')) {
        warnings.push(`File not found for @${cand.relPath}`);
      }
    }
  }

  if (references.length === 0) {
    return { references, warnings, augmentedInput: input };
  }

  const attachmentBlocks = references.map((ref) => {
    const note = ref.truncated ? ` (truncated from ${ref.bytes} bytes)` : '';
    return `<referenced_file path="${ref.relPath}"${note}>\n${ref.content}\n</referenced_file>`;
  });

  const augmentedInput = `${input}\n\n${attachmentBlocks.join('\n\n')}`;
  return { references, warnings, augmentedInput };
}

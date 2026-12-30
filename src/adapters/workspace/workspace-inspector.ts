import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROJECT_CONTEXT_FILE_NAMES = ['AGENTS.md', 'CLAUDE.md', path.join('.orc', 'context.md')] as const;
const GLOBAL_CONTEXT_REL_PATHS = [
  path.join('.agents', 'AGENTS.md'),
  path.join('.claude', 'CLAUDE.md'),
  path.join('.orc', 'AGENTS.md'),
  path.join('.orc', 'context.md'),
] as const;

const PROJECT_SKILL_REL_DIRS = [
  path.join('.agents', 'skills'),
  path.join('.claude', 'skills'),
  path.join('.orc', 'skills'),
] as const;

const GLOBAL_SKILL_REL_DIRS = [
  path.join('.agents', 'skills'),
  path.join('.claude', 'skills'),
  path.join('.codex', 'skills'),
  path.join('.orc', 'skills'),
] as const;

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
  '.worktrees',
  'worktrees',
]);

const MAX_AT_FILE_BYTES = 32 * 1024;
const MAX_AT_TOTAL_BYTES = 64 * 1024;
export const MAX_SKILL_FILE_BYTES = 32 * 1024;
export const MAX_SKILL_TOTAL_BYTES = 64 * 1024;
const MAX_SKILLS_INDEX_BYTES = 12 * 1024;
const MAX_ANCESTOR_DEPTH = 6;

export const SKILL_INVOKE_PREFIX = '/';

export interface GitWorkspaceStatus {
  readonly branch: string;
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly rootDir: string;
}

export interface DiscoveredContextFile {
  readonly path: string;
  readonly displayPath: string;
  readonly scope: 'project' | 'global';
  readonly bytes: number;
  readonly estimatedTokens: number;
}

export interface DiscoveredSkill {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly dir: string;
  readonly displayPath: string;
  readonly scope: 'project' | 'global';
  readonly source: string;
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

export interface ResolvedSkillReference {
  readonly rawToken: string;
  readonly skill: DiscoveredSkill;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly content: string;
}

export interface ResolveSkillReferencesResult {
  readonly references: readonly ResolvedSkillReference[];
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

function sha256Normalized(content: string): string {
  return crypto.createHash('sha256').update(content.replace(/\r\n/gu, '\n').trim(), 'utf8').digest('hex');
}

async function safeRealpath(targetPath: string): Promise<string> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Lightweight filesystem walk to locate the nearest enclosing git root (.git dir or worktree file)
 * without spawning a subprocess.
 */
export async function findEnclosingGitRoot(cwd: string): Promise<string | undefined> {
  const tmpRoots = new Set<string>([
    path.resolve(os.tmpdir()),
    await safeRealpath(os.tmpdir()),
  ]);
  let cursor = path.resolve(cwd);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const gitPath = path.join(cursor, '.git');
    try {
      const stat = await fs.stat(gitPath);
      if (tmpRoots.has(cursor) && stat.isDirectory()) {
        // Guard against stray empty `.git/` directories in OS temp root (e.g. `/tmp/.git`)
        // while still recognizing an actual initialized repository that has `.git/HEAD`.
        await fs.stat(path.join(gitPath, 'HEAD'));
      }
      return cursor;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

function collectAncestorDirs(cwd: string, stopDir?: string): string[] {
  const resolvedCwd = path.resolve(cwd);
  const resolvedStop = stopDir ? path.resolve(stopDir) : resolvedCwd;
  const dirs: string[] = [];
  let cursor = resolvedCwd;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    dirs.push(cursor);
    if (cursor === resolvedStop) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return dirs;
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
  options?: {
    readonly stopDir?: string;
    readonly homeDir?: string;
    readonly includeGlobal?: boolean;
  },
): Promise<DiscoveredContextFile[]> {
  const homeDir = path.resolve(options?.homeDir ?? os.homedir());
  const resolvedCwd = path.resolve(cwd);
  const stopDir = options?.stopDir
    ? path.resolve(options.stopDir)
    : (await findEnclosingGitRoot(resolvedCwd)) ?? resolvedCwd;

  const seenRealPaths = new Set<string>();
  const seenContentHashes = new Set<string>();
  const found: DiscoveredContextFile[] = [];

  const tryAdd = async (fullPath: string, scope: 'project' | 'global'): Promise<void> => {
    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) return;
      const real = await safeRealpath(fullPath);
      if (seenRealPaths.has(real)) return;
      seenRealPaths.add(real);
      const content = await fs.readFile(fullPath, 'utf8');
      const contentHash = sha256Normalized(content);
      if (seenContentHashes.has(contentHash)) return;
      seenContentHashes.add(contentHash);
      found.push({
        path: fullPath,
        displayPath: formatDisplayPath(fullPath, homeDir),
        scope,
        bytes: stat.size,
        estimatedTokens: estimateTokens(content),
      });
    } catch {
      // Ignore absent or unreadable files
    }
  };

  // Global instructions first (more general), then project instructions from root -> cwd (more specific)
  if (options?.includeGlobal !== false) {
    for (const rel of GLOBAL_CONTEXT_REL_PATHS) {
      await tryAdd(path.join(homeDir, rel), 'global');
    }
  }

  const projectDirs = collectAncestorDirs(resolvedCwd, stopDir).reverse();
  for (const dir of projectDirs) {
    for (const relName of PROJECT_CONTEXT_FILE_NAMES) {
      await tryAdd(path.join(dir, relName), 'project');
    }
  }

  return found;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractYamlField(block: string, fieldName: string): string {
  const lines = block.split(/\r?\n/u);
  const keyPattern = new RegExp(`^${fieldName}\\s*:(.*)$`, 'u');
  for (let i = 0; i < lines.length; i += 1) {
    const match = keyPattern.exec(lines[i]!);
    if (!match) continue;
    const inlineVal = (match[1] ?? '').trim();
    if (inlineVal && !/^[>|][+-]?$/u.test(inlineVal)) {
      return unquoteYamlScalar(inlineVal);
    }
    // Block scalar (`|`, `>`, `|-`, `>-`) or multi-line indented continuation
    const collected: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextLine = lines[j]!;
      if (nextLine.trim() === '') {
        collected.push('');
        continue;
      }
      if (/^\s+/u.test(nextLine)) {
        collected.push(nextLine.trim());
      } else {
        break;
      }
    }
    return collected.join(' ').replace(/\s+/gu, ' ').trim();
  }
  return '';
}

function parseSkillFrontmatter(
  markdown: string,
  fallbackName: string,
): { name: string; description: string } {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(markdown);
  if (!fmMatch?.[1]) {
    return { name: fallbackName, description: '' };
  }
  const block = fmMatch[1];
  const name = extractYamlField(block, 'name') || fallbackName;
  const description = extractYamlField(block, 'description');
  return { name, description };
}

interface ScannedSkillCandidate {
  readonly skill: DiscoveredSkill;
  readonly realPath: string;
  readonly contentHash: string;
}

async function scanSkillsDir(
  dir: string,
  scope: 'project' | 'global',
  source: string,
  homeDir: string,
  seenDirs: Set<string>,
): Promise<ScannedSkillCandidate[]> {
  const results: ScannedSkillCandidate[] = [];
  let dirReal: string;
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) return results;
    dirReal = await safeRealpath(dir);
  } catch {
    return results;
  }

  // Skip symlinked mirror directories (e.g. .claude/skills -> .agents/skills) cleanly
  if (seenDirs.has(dirReal)) return results;
  seenDirs.add(dirReal);

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillDir = path.join(dir, entry.name);
      const skillFile = path.join(skillDir, 'SKILL.md');
      if (!(await fileExists(skillFile))) continue;
      try {
        const raw = await fs.readFile(skillFile, 'utf8');
        const meta = parseSkillFrontmatter(raw.slice(0, 8192), entry.name);
        const realPath = await safeRealpath(skillFile);
        results.push({
          realPath,
          contentHash: sha256Normalized(raw),
          skill: {
            name: meta.name,
            description: meta.description,
            path: skillFile,
            dir: skillDir,
            displayPath: formatDisplayPath(skillFile, homeDir),
            scope,
            source,
          },
        });
      } catch {
        // Ignore broken symlink or unreadable skill
      }
    }
  } catch {
    // Directory unreadable
  }
  return results.sort((a, b) => a.skill.name.localeCompare(b.skill.name));
}

export async function discoverSkills(
  cwd: string,
  options?: { readonly stopDir?: string; readonly homeDir?: string },
): Promise<{
  readonly skills: readonly DiscoveredSkill[];
  readonly collisions: readonly SkillCollision[];
}> {
  const homeDir = path.resolve(options?.homeDir ?? os.homedir());
  const resolvedCwd = path.resolve(cwd);
  const stopDir = options?.stopDir
    ? path.resolve(options.stopDir)
    : (await findEnclosingGitRoot(resolvedCwd)) ?? resolvedCwd;

  const seenDirs = new Set<string>();
  const orderedCandidates: ScannedSkillCandidate[] = [];

  // Project skills: closest directory to cwd has highest priority, up to git root
  const projectDirs = collectAncestorDirs(resolvedCwd, stopDir);
  for (const baseDir of projectDirs) {
    for (const relDir of PROJECT_SKILL_REL_DIRS) {
      const fullDir = path.join(baseDir, relDir);
      const source = formatDisplayPath(fullDir, homeDir);
      const found = await scanSkillsDir(fullDir, 'project', source, homeDir, seenDirs);
      orderedCandidates.push(...found);
    }
  }

  // Global skills
  for (const relDir of GLOBAL_SKILL_REL_DIRS) {
    const fullDir = path.join(homeDir, relDir);
    const source = formatDisplayPath(fullDir, homeDir);
    const found = await scanSkillsDir(fullDir, 'global', source, homeDir, seenDirs);
    orderedCandidates.push(...found);
  }

  const activeByName = new Map<string, ScannedSkillCandidate>();
  const collisions: SkillCollision[] = [];
  const seenCollisionKeys = new Set<string>();

  for (const cand of orderedCandidates) {
    const existing = activeByName.get(cand.skill.name);
    if (!existing) {
      activeByName.set(cand.skill.name, cand);
    } else if (
      existing.realPath !== cand.realPath &&
      existing.contentHash !== cand.contentHash
    ) {
      const colKey = `${cand.skill.name}::${cand.contentHash}`;
      if (!seenCollisionKeys.has(colKey)) {
        seenCollisionKeys.add(colKey);
        collisions.push({
          name: cand.skill.name,
          activePath: existing.skill.path,
          activeScope: existing.skill.scope,
          skippedPath: cand.skill.path,
          skippedScope: cand.skill.scope,
        });
      }
    }
  }

  return {
    skills: [...activeByName.values()]
      .map((c) => c.skill)
      .sort((a, b) => a.name.localeCompare(b.name)),
    collisions,
  };
}

/**
 * Formats a compact progressive-disclosure skill index for system prompt injection.
 */
export function formatAvailableSkillsPrompt(
  skills: readonly DiscoveredSkill[],
  options: { readonly forAcp: boolean },
): string | undefined {
  if (skills.length === 0) return undefined;

  const sorted = [...skills].sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const header = options.forAcp
    ? [
        'Universal Agent Skills (discovered by orc; if your runtime has not already loaded these skills, read the corresponding SKILL.md when relevant):',
        '<available_skills>',
      ].join('\n')
    : [
        'Available Agent Skills (progressive disclosure — when a task matches a skill, read its SKILL.md via read_file before acting; resolve relative paths inside a skill against its directory):',
        '<available_skills>',
      ].join('\n');

  const lines: string[] = [header];
  let usedBytes = Buffer.byteLength(header, 'utf8');
  let omitted = 0;

  for (const skill of sorted) {
    const cleanDesc = skill.description.replace(/\s+/gu, ' ').trim();
    const shortDesc = cleanDesc.length > 180 ? `${cleanDesc.slice(0, 179)}…` : cleanDesc;
    const entryLine = shortDesc
      ? `- ${skill.name} (${skill.scope}): ${shortDesc} [path: ${skill.path}]`
      : `- ${skill.name} (${skill.scope}) [path: ${skill.path}]`;
    const entryBytes = Buffer.byteLength(entryLine, 'utf8') + 1;
    if (usedBytes + entryBytes > MAX_SKILLS_INDEX_BYTES) {
      omitted += 1;
      continue;
    }
    lines.push(entryLine);
    usedBytes += entryBytes;
  }

  if (omitted > 0) {
    lines.push(
      `- ... (${omitted} more skill(s) omitted due to index budget; invoke explicitly with ${SKILL_INVOKE_PREFIX}<skill-name>)`,
    );
  }
  lines.push('</available_skills>');
  return lines.join('\n');
}

/**
 * Extracts deduplicated `/skill-name` tokens from user text (optionally restricted to known skill names).
 * Only matches `/` at start-of-line or preceded by whitespace / `(` / `（`, and rejects path segments
 * immediately followed by another `/` (e.g. `/usr/bin`).
 */
export function extractSkillMentionNames(
  input: string,
  knownSkillNames?: ReadonlySet<string>,
): string[] {
  const tokenRegex = /(?:^|[\s(（])\/([A-Za-z0-9][A-Za-z0-9_.:-]*)(?!\/)/gu;
  const names: string[] = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(input)) !== null) {
    const cleaned = match[1]?.replace(/[),.:;!?]+$/u, '');
    if (!cleaned || seen.has(cleaned)) continue;
    if (knownSkillNames && !knownSkillNames.has(cleaned)) continue;
    seen.add(cleaned);
    names.push(cleaned);
  }
  return names;
}

/**
 * Resolves explicit `/skill-name` invocations in user input against discovered universal skills.
 * Only tokens matching a discovered skill name are expanded, so file paths like `/usr/bin` or
 * unknown `/tokens` are untouched.
 */
export async function resolveSkillReferences(
  cwd: string,
  input: string,
  options?: {
    readonly homeDir?: string;
    readonly stopDir?: string;
    readonly skills?: readonly DiscoveredSkill[];
  },
): Promise<ResolveSkillReferencesResult> {
  if (!input.includes(SKILL_INVOKE_PREFIX)) {
    return { references: [], warnings: [], augmentedInput: input };
  }

  const skills =
    options?.skills ??
    (
      await discoverSkills(cwd, {
        ...(options?.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options?.stopDir ? { stopDir: options.stopDir } : {}),
      })
    ).skills;

  if (skills.length === 0) {
    return { references: [], warnings: [], augmentedInput: input };
  }

  const byName = new Map(skills.map((s) => [s.name, s]));
  const mentioned = extractSkillMentionNames(input, new Set(byName.keys()));
  if (mentioned.length === 0) {
    return { references: [], warnings: [], augmentedInput: input };
  }

  const references: ResolvedSkillReference[] = [];
  const warnings: string[] = [];
  let totalBytes = 0;

  for (const name of mentioned) {
    const skill = byName.get(name);
    if (!skill) continue;

    if (totalBytes >= MAX_SKILL_TOTAL_BYTES) {
      warnings.push(
        `Skipped ${SKILL_INVOKE_PREFIX}${skill.name}: total activated skill budget (${MAX_SKILL_TOTAL_BYTES} bytes) reached`,
      );
      continue;
    }

    try {
      const buf = await fs.readFile(skill.path);
      const allowedBytes = Math.min(MAX_SKILL_FILE_BYTES, MAX_SKILL_TOTAL_BYTES - totalBytes);
      const truncated = buf.byteLength > allowedBytes;
      const slice = buf.subarray(0, allowedBytes);
      const content = slice.toString('utf8');
      totalBytes += slice.byteLength;
      if (truncated) {
        warnings.push(
          `Skill ${SKILL_INVOKE_PREFIX}${skill.name} truncated from ${buf.byteLength} to ${allowedBytes} bytes`,
        );
      }
      references.push({
        rawToken: `${SKILL_INVOKE_PREFIX}${skill.name}`,
        skill,
        bytes: buf.byteLength,
        truncated,
        content,
      });
    } catch (err) {
      warnings.push(
        `Failed to load skill ${SKILL_INVOKE_PREFIX}${skill.name} (${skill.displayPath}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  if (references.length === 0) {
    return { references, warnings, augmentedInput: input };
  }

  const skillBlocks = references.map((ref) => {
    const truncAttr = ref.truncated ? ` truncated="true" original_bytes="${ref.bytes}"` : '';
    return `<activated_skill name="${ref.skill.name}" path="${ref.skill.path}" base_dir="${ref.skill.dir}"${truncAttr}>\n${ref.content.trim()}\n</activated_skill>`;
  });

  const guidance =
    'The user explicitly invoked the following skill(s). Follow their instructions strictly and resolve relative references inside each skill against its base_dir:';
  const augmentedInput = `${input}\n\n${guidance}\n\n${skillBlocks.join('\n\n')}`;
  return { references, warnings, augmentedInput };
}

export interface LoadEagerSkillsResult {
  readonly references: readonly ResolvedSkillReference[];
  readonly warnings: readonly string[];
  readonly prompt?: string;
}

/**
 * Loads bounded full SKILL.md content for skills promoted to `loadMode: 'eager'` by
 * trusted user-global `skill_policies`, strictly honoring `MAX_SKILL_FILE_BYTES` and
 * `MAX_SKILL_TOTAL_BYTES`.
 */
export async function loadEagerSkillsPrompt(
  skills: readonly DiscoveredSkill[],
  eagerSkillNames: readonly string[],
  options?: {
    readonly maxFileBytes?: number;
    readonly maxTotalBytes?: number;
  },
): Promise<LoadEagerSkillsResult> {
  if (skills.length === 0 || eagerSkillNames.length === 0) {
    return { references: [], warnings: [] };
  }

  const maxFileBytes = Math.max(
    256,
    Math.min(MAX_SKILL_FILE_BYTES, options?.maxFileBytes ?? MAX_SKILL_FILE_BYTES),
  );
  const maxTotalBytes = Math.max(
    maxFileBytes,
    Math.min(MAX_SKILL_TOTAL_BYTES, options?.maxTotalBytes ?? MAX_SKILL_TOTAL_BYTES),
  );

  const byName = new Map(skills.map((s) => [s.name, s]));
  const orderedNames = [...new Set(eagerSkillNames)].sort((a, b) => a.localeCompare(b));
  const references: ResolvedSkillReference[] = [];
  const warnings: string[] = [];
  let totalBytes = 0;

  for (const name of orderedNames) {
    const skill = byName.get(name);
    if (!skill) continue;

    if (totalBytes >= maxTotalBytes) {
      warnings.push(
        `Skipped eager skill ${skill.name}: total eager skill budget (${maxTotalBytes} bytes) reached`,
      );
      continue;
    }

    try {
      const buf = await fs.readFile(skill.path);
      const allowedBytes = Math.min(maxFileBytes, maxTotalBytes - totalBytes);
      const truncated = buf.byteLength > allowedBytes;
      const slice = buf.subarray(0, allowedBytes);
      const content = slice.toString('utf8');
      totalBytes += slice.byteLength;
      if (truncated) {
        warnings.push(
          `Eager skill ${skill.name} truncated from ${buf.byteLength} to ${allowedBytes} bytes`,
        );
      }
      references.push({
        rawToken: `${SKILL_INVOKE_PREFIX}${skill.name}`,
        skill,
        bytes: buf.byteLength,
        truncated,
        content,
      });
    } catch (err) {
      warnings.push(
        `Failed to load eager skill ${skill.name} (${skill.displayPath}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  if (references.length === 0) {
    return { references, warnings };
  }

  const blocks = references.map((ref) => {
    const truncAttr = ref.truncated ? ` truncated="true" original_bytes="${ref.bytes}"` : '';
    return `<eager_skill name="${ref.skill.name}" path="${ref.skill.path}" base_dir="${ref.skill.dir}"${truncAttr}>\n${ref.content.trim()}\n</eager_skill>`;
  });

  const prompt = [
    'Eagerly Activated Agent Skills (configured in user-global skill policies; resolve relative paths inside each skill against its base_dir):',
    ...blocks,
  ].join('\n\n');

  return { references, warnings, prompt };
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
  const stopDir = git?.rootDir;
  const [contextFiles, skillResult, promptTemplates] = await Promise.all([
    discoverContextFiles(resolvedCwd, {
      ...(stopDir ? { stopDir } : {}),
      homeDir,
    }),
    discoverSkills(resolvedCwd, {
      ...(stopDir ? { stopDir } : {}),
      homeDir,
    }),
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
  options?: { readonly ignoredTokens?: ReadonlySet<string> },
): Promise<ResolveAtReferencesResult> {
  const tokenRegex = /(?:^|[\s(（])@([A-Za-z0-9_./:-]+)/gu;
  const candidates: Array<{ rawToken: string; relPath: string }> = [];
  const seen = new Set<string>();
  const ignored = options?.ignoredTokens;

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(input)) !== null) {
    const rawRel = match[1]?.replace(/[),.:;!?]+$/u, '');
    if (!rawRel || seen.has(rawRel)) continue;
    const lower = rawRel.toLowerCase();
    const head = lower.split(':')[0] ?? lower;
    if (ignored && (ignored.has(lower) || (rawRel.includes(':') && ignored.has(head)))) {
      continue;
    }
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
        warnings.push(
          `Skipped @${cand.relPath}: total attached file budget (${MAX_AT_TOTAL_BYTES} bytes) reached`,
        );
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

export const WORKSPACE_INIT_DIRS = [
  { name: '.tmp', purpose: 'temporary files & scratch outputs' },
  { name: '.worktrees', purpose: 'isolated git worktrees' },
] as const;

export interface WorkspaceInitDirInspection {
  readonly name: '.tmp' | '.worktrees';
  readonly purpose: string;
  readonly fullPath: string;
  readonly gitignoreEntry: string;
  readonly exists: boolean;
  readonly isFileConflict: boolean;
}

export interface WorkspaceInitInspection {
  readonly cwd: string;
  readonly isGitRepo: boolean;
  readonly gitRoot?: string;
  readonly gitignorePath?: string;
  readonly directories: readonly WorkspaceInitDirInspection[];
  readonly missingGitignoreEntries: readonly string[];
}

export interface WorkspaceInitDirOutcome {
  readonly name: '.tmp' | '.worktrees';
  readonly purpose: string;
  readonly fullPath: string;
  readonly status: 'created' | 'already_exists' | 'would_create';
}

export interface WorkspaceInitResult {
  readonly cwd: string;
  readonly dryRun: boolean;
  readonly isGitRepo: boolean;
  readonly gitRoot?: string;
  readonly gitignorePath?: string;
  readonly directories: readonly WorkspaceInitDirOutcome[];
  readonly gitignoreStatus:
    | 'not_git_repo'
    | 'already_ignored'
    | 'updated'
    | 'skipped'
    | 'would_update';
  readonly addedGitignoreEntries: readonly string[];
  readonly missingGitignoreEntries: readonly string[];
}

function toPosixRelative(fromDir: string, toDir: string): string {
  const rel = path.relative(fromDir, toDir).split(path.sep).join('/');
  return rel.replace(/^\.\/+/u, '').replace(/\/+$/u, '');
}

function normalizeGitignoreLine(rawLine: string): string | undefined {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) return undefined;
  return trimmed;
}

function isDirIgnoredByGitignore(
  gitignoreLines: ReadonlySet<string>,
  dirName: string,
  relEntryWithoutSlash: string,
): boolean {
  const candidates = new Set<string>([
    dirName,
    `${dirName}/`,
    `/${dirName}`,
    `/${dirName}/`,
    `**/${dirName}`,
    `**/${dirName}/`,
    relEntryWithoutSlash,
    `${relEntryWithoutSlash}/`,
    `/${relEntryWithoutSlash}`,
    `/${relEntryWithoutSlash}/`,
  ]);
  for (const cand of candidates) {
    if (gitignoreLines.has(cand)) return true;
  }
  return false;
}

async function readGitignoreLineSet(gitignorePath: string): Promise<{
  readonly exists: boolean;
  readonly raw: string;
  readonly lines: Set<string>;
}> {
  try {
    const raw = await fs.readFile(gitignorePath, 'utf8');
    const lines = new Set<string>();
    for (const line of raw.split(/\r?\n/u)) {
      const normalized = normalizeGitignoreLine(line);
      if (normalized) lines.add(normalized);
    }
    return { exists: true, raw, lines };
  } catch {
    return { exists: false, raw: '', lines: new Set<string>() };
  }
}

/**
 * Inspects `.tmp` / `.worktrees` readiness and enclosing git `.gitignore` coverage without mutating disk.
 */
export async function inspectWorkspaceInit(cwd: string): Promise<WorkspaceInitInspection> {
  const resolvedCwd = path.resolve(cwd);
  const gitRoot = await findEnclosingGitRoot(resolvedCwd);
  const isGitRepo = Boolean(gitRoot);
  const gitignorePath = gitRoot ? path.join(gitRoot, '.gitignore') : undefined;
  const gitignoreData = gitignorePath ? await readGitignoreLineSet(gitignorePath) : undefined;

  const directories: WorkspaceInitDirInspection[] = [];
  const missingGitignoreEntries: string[] = [];

  for (const spec of WORKSPACE_INIT_DIRS) {
    const fullPath = path.join(resolvedCwd, spec.name);
    let exists = false;
    let isFileConflict = false;
    try {
      const stat = await fs.stat(fullPath);
      exists = stat.isDirectory();
      isFileConflict = !stat.isDirectory();
    } catch {
      exists = false;
    }

    const relFromGitRoot = gitRoot ? toPosixRelative(gitRoot, fullPath) : spec.name;
    const relNormalized = relFromGitRoot || spec.name;
    const gitignoreEntry = `${relNormalized}/`;

    if (
      isGitRepo &&
      gitignoreData &&
      !isDirIgnoredByGitignore(gitignoreData.lines, spec.name, relNormalized)
    ) {
      missingGitignoreEntries.push(gitignoreEntry);
    }

    directories.push({
      name: spec.name,
      purpose: spec.purpose,
      fullPath,
      gitignoreEntry,
      exists,
      isFileConflict,
    });
  }

  return {
    cwd: resolvedCwd,
    isGitRepo,
    ...(gitRoot ? { gitRoot } : {}),
    ...(gitignorePath ? { gitignorePath } : {}),
    directories,
    missingGitignoreEntries,
  };
}

/**
 * Initializes a workspace by creating `.tmp/` and `.worktrees/` directories, and (when inside
 * a git repository and `addToGitignore !== false`) idempotently adding them to `.gitignore`.
 */
export async function initWorkspace(
  cwd: string,
  options?: {
    /** Whether to append missing `.tmp/` / `.worktrees/` entries into `.gitignore` when inside a git repo (default: true). */
    readonly addToGitignore?: boolean;
    /** Inspect and report planned changes without creating directories or modifying `.gitignore`. */
    readonly dryRun?: boolean;
  },
): Promise<WorkspaceInitResult> {
  const dryRun = Boolean(options?.dryRun);
  const addToGitignore = options?.addToGitignore !== false;
  const inspection = await inspectWorkspaceInit(cwd);

  for (const dir of inspection.directories) {
    if (dir.isFileConflict) {
      throw new Error(
        `Cannot initialize workspace: '${dir.fullPath}' already exists and is not a directory.`,
      );
    }
  }

  const directories: WorkspaceInitDirOutcome[] = [];
  for (const dir of inspection.directories) {
    if (dir.exists) {
      directories.push({
        name: dir.name,
        purpose: dir.purpose,
        fullPath: dir.fullPath,
        status: 'already_exists',
      });
    } else if (dryRun) {
      directories.push({
        name: dir.name,
        purpose: dir.purpose,
        fullPath: dir.fullPath,
        status: 'would_create',
      });
    } else {
      await fs.mkdir(dir.fullPath, { recursive: true });
      directories.push({
        name: dir.name,
        purpose: dir.purpose,
        fullPath: dir.fullPath,
        status: 'created',
      });
    }
  }

  if (!inspection.isGitRepo || !inspection.gitignorePath) {
    return {
      cwd: inspection.cwd,
      dryRun,
      isGitRepo: false,
      directories,
      gitignoreStatus: 'not_git_repo',
      addedGitignoreEntries: [],
      missingGitignoreEntries: [],
    };
  }

  if (inspection.missingGitignoreEntries.length === 0) {
    return {
      cwd: inspection.cwd,
      dryRun,
      isGitRepo: true,
      ...(inspection.gitRoot ? { gitRoot: inspection.gitRoot } : {}),
      gitignorePath: inspection.gitignorePath,
      directories,
      gitignoreStatus: 'already_ignored',
      addedGitignoreEntries: [],
      missingGitignoreEntries: [],
    };
  }

  if (!addToGitignore) {
    return {
      cwd: inspection.cwd,
      dryRun,
      isGitRepo: true,
      ...(inspection.gitRoot ? { gitRoot: inspection.gitRoot } : {}),
      gitignorePath: inspection.gitignorePath,
      directories,
      gitignoreStatus: 'skipped',
      addedGitignoreEntries: [],
      missingGitignoreEntries: inspection.missingGitignoreEntries,
    };
  }

  if (dryRun) {
    return {
      cwd: inspection.cwd,
      dryRun: true,
      isGitRepo: true,
      ...(inspection.gitRoot ? { gitRoot: inspection.gitRoot } : {}),
      gitignorePath: inspection.gitignorePath,
      directories,
      gitignoreStatus: 'would_update',
      addedGitignoreEntries: [],
      missingGitignoreEntries: inspection.missingGitignoreEntries,
    };
  }

  const existing = await readGitignoreLineSet(inspection.gitignorePath);
  const eol = existing.raw.includes('\r\n') ? '\r\n' : '\n';
  const blockLines = [
    '# orc workspace temporary directories',
    ...inspection.missingGitignoreEntries,
  ];
  const block = blockLines.join(eol);
  let nextContent: string;
  if (!existing.exists || existing.raw.length === 0) {
    nextContent = `${block}${eol}`;
  } else {
    const needsLeadingNewline = !existing.raw.endsWith('\n') && !existing.raw.endsWith('\r');
    const separator = needsLeadingNewline ? `${eol}${eol}` : existing.raw.endsWith(`${eol}${eol}`) ? '' : eol;
    nextContent = `${existing.raw}${separator}${block}${eol}`;
  }
  await fs.writeFile(inspection.gitignorePath, nextContent, 'utf8');

  return {
    cwd: inspection.cwd,
    dryRun: false,
    isGitRepo: true,
    ...(inspection.gitRoot ? { gitRoot: inspection.gitRoot } : {}),
    gitignorePath: inspection.gitignorePath,
    directories,
    gitignoreStatus: 'updated',
    addedGitignoreEntries: inspection.missingGitignoreEntries,
    missingGitignoreEntries: [],
  };
}

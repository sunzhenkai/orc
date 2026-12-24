import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { HarnessTool } from 'harnix';
import { stripHerdrEnv } from '../herdr/herdr-reporter.js';

const execFileAsync = promisify(execFile);
const MAX_READ_BYTES = 128 * 1024;
const MAX_CMD_OUTPUT_BYTES = 64 * 1024;

function expandTilde(target: string, homeDir: string): string {
  if (target === '~') return homeDir;
  if (target.startsWith('~/') || target.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, target.slice(2));
  }
  return target;
}

function isWithinRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

async function safeRealpath(targetPath: string): Promise<string> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function resolveWriteScopedPath(cwd: string, target: string): string {
  const root = path.resolve(cwd);
  const resolved = path.resolve(root, target);
  if (!isWithinRoot(resolved, root)) {
    throw new Error(`Path '${target}' escapes workspace root '${root}'`);
  }
  return resolved;
}

async function resolveReadScopedPath(
  cwd: string,
  target: string,
  readonlyAllowedRoots: readonly string[],
  homeDir: string,
): Promise<string> {
  const root = path.resolve(cwd);
  const expanded = expandTilde(target.trim(), homeDir);
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(root, expanded);

  const logicalRoots = [root, ...readonlyAllowedRoots.map((r) => path.resolve(r))];
  const realRoots = await Promise.all(logicalRoots.map((r) => safeRealpath(r)));
  const allAllowedRoots = [...new Set([...logicalRoots, ...realRoots])];

  const logicalOk = allAllowedRoots.some((allowed) => isWithinRoot(resolved, allowed));
  if (!logicalOk) {
    throw new Error(`Path '${target}' escapes workspace root '${root}'`);
  }

  // Also verify realpath so symlinks inside allowed directories cannot escape to arbitrary system files
  const resolvedReal = await safeRealpath(resolved);
  const realOk = allAllowedRoots.some((allowed) => isWithinRoot(resolvedReal, allowed));
  if (!realOk) {
    throw new Error(`Path '${target}' escapes allowed roots via symlink`);
  }

  return resolved;
}

export interface LocalToolsOptions {
  readonly cwd: string;
  readonly allowWriteAndExec?: boolean;
  readonly readonlyAllowedRoots?: readonly string[];
  readonly homeDir?: string;
}

/**
 * Built-in local workspace tools for native/pi harnesses.
 * Tool names follow harnix inferToolKind conventions so PermissionHandler
 * classifies read_file/list_dir as read, write_file as edit, and run_command as execute.
 */
export function createLocalWorkspaceTools(options: LocalToolsOptions): HarnessTool[] {
  const root = path.resolve(options.cwd);
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const readonlyAllowedRoots = options.readonlyAllowedRoots ?? [];

  const readFileTool: HarnessTool = {
    name: 'read_file',
    description:
      'Read a UTF-8 text file inside the task workspace directory or any discovered agent skill directory (read-only).',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path inside workspace, or absolute/~/ path to a discovered skill file',
        },
      },
      required: ['path'],
    },
    async execute(args) {
      const rel = typeof args['path'] === 'string' ? args['path'] : '';
      if (!rel.trim()) return { content: 'Missing required argument: path', isError: true };
      try {
        const full = await resolveReadScopedPath(root, rel, readonlyAllowedRoots, homeDir);
        const stat = await fs.stat(full);
        if (!stat.isFile()) return { content: `Not a file: ${rel}`, isError: true };
        const buf = await fs.readFile(full);
        const truncated = buf.byteLength > MAX_READ_BYTES;
        const text = buf.subarray(0, MAX_READ_BYTES).toString('utf8');
        return {
          content: truncated ? `${text}\n\n[truncated at ${MAX_READ_BYTES} bytes]` : text,
          isError: false,
        };
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  };

  const listDirTool: HarnessTool = {
    name: 'list_dir',
    description:
      'List files and subdirectories inside the task workspace directory or a discovered agent skill directory (read-only).',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative directory path (defaults to "."), or path inside a discovered skill directory',
        },
      },
    },
    async execute(args) {
      const rel = typeof args['path'] === 'string' && args['path'].trim() ? args['path'] : '.';
      try {
        const full = await resolveReadScopedPath(root, rel, readonlyAllowedRoots, homeDir);
        const entries = await fs.readdir(full, { withFileTypes: true });
        const lines = entries
          .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        return { content: lines.join('\n') || '(empty directory)', isError: false };
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  };

  const tools: HarnessTool[] = [readFileTool, listDirTool];

  if (options.allowWriteAndExec !== false) {
    const writeFileTool: HarnessTool = {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 text file inside the task workspace directory.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside workspace' },
          content: { type: 'string', description: 'Full UTF-8 file contents to write' },
        },
        required: ['path', 'content'],
      },
      async execute(args) {
        const rel = typeof args['path'] === 'string' ? args['path'] : '';
        const content = typeof args['content'] === 'string' ? args['content'] : undefined;
        if (!rel.trim() || content === undefined) {
          return { content: 'Missing required arguments: path, content', isError: true };
        }
        try {
          const full = resolveWriteScopedPath(root, rel);
          await fs.mkdir(path.dirname(full), { recursive: true });
          await fs.writeFile(full, content, 'utf8');
          return { content: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${rel}`, isError: false };
        } catch (err) {
          return { content: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    };

    const runCommandTool: HarnessTool = {
      name: 'run_command',
      description: 'Run a shell command inside the task workspace directory with a timeout.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute via sh -c' },
          timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds (max 60000)' },
        },
        required: ['command'],
      },
      async execute(args, ctx) {
        const command = typeof args['command'] === 'string' ? args['command'].trim() : '';
        if (!command) return { content: 'Missing required argument: command', isError: true };
        const timeoutMs =
          typeof args['timeoutMs'] === 'number' && args['timeoutMs'] > 0
            ? Math.min(args['timeoutMs'], 60_000)
            : 30_000;
        try {
          const { stdout, stderr } = await execFileAsync('sh', ['-c', command], {
            cwd: root,
            env: stripHerdrEnv(process.env),
            timeout: timeoutMs,
            maxBuffer: MAX_CMD_OUTPUT_BYTES * 2,
            signal: ctx.signal,
          });
          const combined = [stdout, stderr ? `[stderr]\n${stderr}` : '']
            .filter(Boolean)
            .join('\n')
            .slice(0, MAX_CMD_OUTPUT_BYTES);
          return { content: combined || '(exit 0, no output)', isError: false };
        } catch (err) {
          const e = err as { message?: string; stdout?: string; stderr?: string; code?: number };
          const parts = [
            `Command failed (exit ${e.code ?? 'error'}): ${e.message ?? String(err)}`,
            e.stdout ? `[stdout]\n${e.stdout}` : '',
            e.stderr ? `[stderr]\n${e.stderr}` : '',
          ].filter(Boolean);
          return { content: parts.join('\n').slice(0, MAX_CMD_OUTPUT_BYTES), isError: true };
        }
      },
    };

    tools.push(writeFileTool, runCommandTool);
  }

  return tools;
}

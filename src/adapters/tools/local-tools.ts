import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HarnessTool } from 'harnix';
import type { RuntimeErrorLogger } from '../../app/issue-log-service.js';
import { buildToolErrorDedupeKey, redactSensitiveText } from '../../app/issue-log-service.js';
import { redactPermissionSummary } from '../../domain/permission-policy.js';
import { classifyReadOnlyShellCommand } from '../../domain/readonly-shell.js';
import { stripHerdrEnv } from '../herdr/herdr-reporter.js';

const MAX_READ_BYTES = 128 * 1024;
const MAX_CMD_OUTPUT_BYTES = 64 * 1024;

interface NonInteractiveExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
}

function runNonInteractiveShell(
  command: string,
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly maxBufferBytes: number;
    readonly signal?: AbortSignal;
  },
): Promise<NonInteractiveExecResult> {
  return new Promise((resolve, reject) => {
    // Close stdin ('ignore' -> /dev/null) so commands reading stdin hit EOF immediately
    // instead of blocking until timeout in headless agent turns.
    const child = spawn('sh', ['-c', command], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const hardTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 300);
      hardTimer.unref?.();
    };

    const finish = (res: NonInteractiveExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs);
    timer.unref?.();

    const appendChunk = (target: Buffer[], chunk: Buffer) => {
      if (totalBytes >= options.maxBufferBytes) return;
      const remaining = options.maxBufferBytes - totalBytes;
      target.push(chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk);
      totalBytes += Math.min(chunk.byteLength, remaining);
    };

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(stderrChunks, chunk));

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.once('close', (code, sig) => {
      finish({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: code,
        signal: sig,
        timedOut,
        aborted,
      });
    });
  });
}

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

async function resolveRealpathForWrite(candidate: string, depth = 0): Promise<string> {
  if (depth > 16) {
    throw new Error(`Too many levels of symbolic links while resolving '${candidate}'`);
  }
  try {
    return await fs.realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') throw err;
  }

  // Distinguish a dangling symlink from a non-existent path
  try {
    const lstat = await fs.lstat(candidate);
    if (lstat.isSymbolicLink()) {
      const linkTarget = await fs.readlink(candidate);
      const next = path.resolve(path.dirname(candidate), linkTarget);
      return resolveRealpathForWrite(next, depth + 1);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') throw err;
  }

  const parent = path.dirname(candidate);
  if (parent === candidate) return candidate;
  const realParent = await resolveRealpathForWrite(parent, depth + 1);
  return path.join(realParent, path.basename(candidate));
}

async function resolveWriteScopedPath(cwd: string, target: string): Promise<string> {
  const root = path.resolve(cwd);
  const resolved = path.resolve(root, target);
  if (!isWithinRoot(resolved, root)) {
    throw new Error(`Path '${target}' escapes workspace root '${root}'`);
  }
  const realRoot = await safeRealpath(root);
  const realTarget = await resolveRealpathForWrite(resolved);
  if (!isWithinRoot(realTarget, realRoot)) {
    throw new Error(`Path '${target}' escapes workspace root '${root}' via symlink`);
  }
  return realTarget;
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

export interface LocalToolsLogContext {
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly workSessionId?: string;
  readonly workSessionCode?: string;
  readonly taskKey?: string;
  readonly agentRef?: string;
  readonly model?: string;
}

export interface LocalToolsOptions {
  readonly cwd: string;
  readonly allowWriteAndExec?: boolean;
  readonly allowWrite?: boolean;
  readonly shellMode?: 'full' | 'readonly' | 'none';
  readonly readonlyAllowedRoots?: readonly string[];
  readonly homeDir?: string;
  readonly issueLog?: RuntimeErrorLogger;
  readonly logContext?: LocalToolsLogContext;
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

  const allowWrite = options.allowWrite ?? options.allowWriteAndExec !== false;
  const shellMode: 'full' | 'readonly' | 'none' =
    options.shellMode ?? (options.allowWriteAndExec === false ? 'none' : 'full');

  if (allowWrite) {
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
          const full = await resolveWriteScopedPath(root, rel);
          await fs.mkdir(path.dirname(full), { recursive: true });
          await fs.writeFile(full, content, 'utf8');
          return { content: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${rel}`, isError: false };
        } catch (err) {
          return { content: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    };
    tools.push(writeFileTool);
  }

  if (shellMode !== 'none') {
    const runCommandTool: HarnessTool = {
      name: 'run_command',
      description:
        shellMode === 'readonly'
          ? 'Run a strictly read-only shell inspection command (e.g. find, rg/grep, ls, git status/log/diff/show, wc, head, tail, sort) inside the workspace directory.'
          : 'Run a shell command inside the task workspace directory with a timeout.',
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
        const commandSummary = redactPermissionSummary(command);
        const logCtx = options.logContext;
        if (shellMode === 'readonly') {
          const check = classifyReadOnlyShellCommand(command);
          if (!check.allowed) {
            const detail = check.detail ?? check.reasonCode ?? 'readonly_shell_denied';
            options.issueLog?.recordRuntimeError({
              level: 'warn',
              source: 'permission',
              code: 'READONLY_SHELL_BLOCKED',
              message: `Blocked non-readonly command in readonly mode: ${detail}`,
              ...(logCtx?.domainSlug ? { domainSlug: logCtx.domainSlug } : {}),
              ...(logCtx?.sessionId ? { sessionId: logCtx.sessionId } : {}),
              ...(logCtx?.workSessionId ? { workSessionId: logCtx.workSessionId } : {}),
              ...(logCtx?.workSessionCode ? { workSessionCode: logCtx.workSessionCode } : {}),
              ...(logCtx?.taskKey ? { taskKey: logCtx.taskKey } : {}),
              ...(logCtx?.agentRef ? { agentRef: logCtx.agentRef } : {}),
              ...(logCtx?.model ? { model: logCtx.model } : {}),
              dedupeKey: buildToolErrorDedupeKey(logCtx?.sessionId, 'run_command', commandSummary || detail),
              metadata: {
                toolName: 'run_command',
                command: commandSummary,
                reason: check.reasonCode ?? 'readonly_shell_denied',
                detail,
              },
            });
            return {
              content: `Blocked non-readonly command in readonly mode: ${detail}`,
              isError: true,
            };
          }
        }
        const timeoutMs =
          typeof args['timeoutMs'] === 'number' && args['timeoutMs'] > 0
            ? Math.min(args['timeoutMs'], 60_000)
            : 30_000;
        try {
          const res = await runNonInteractiveShell(command, {
            cwd: root,
            env: stripHerdrEnv(process.env),
            timeoutMs,
            maxBufferBytes: MAX_CMD_OUTPUT_BYTES * 2,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
          if (res.exitCode === 0 && !res.timedOut && !res.aborted) {
            const combined = [res.stdout, res.stderr ? `[stderr]\n${res.stderr}` : '']
              .filter(Boolean)
              .join('\n')
              .slice(0, MAX_CMD_OUTPUT_BYTES);
            return { content: combined || '(exit 0, no output)', isError: false };
          }
          const reason = res.timedOut
            ? `Command timed out after ${timeoutMs}ms`
            : res.aborted
              ? 'Command aborted'
              : `Command failed (exit ${res.exitCode ?? res.signal ?? 'error'})`;
          if (!res.aborted) {
            options.issueLog?.recordRuntimeError({
              level: 'error',
              source: 'command',
              code: res.timedOut ? 'COMMAND_TIMEOUT' : 'COMMAND_FAILED',
              message: commandSummary ? `${reason}: ${commandSummary}` : reason,
              ...(logCtx?.domainSlug ? { domainSlug: logCtx.domainSlug } : {}),
              ...(logCtx?.sessionId ? { sessionId: logCtx.sessionId } : {}),
              ...(logCtx?.workSessionId ? { workSessionId: logCtx.workSessionId } : {}),
              ...(logCtx?.workSessionCode ? { workSessionCode: logCtx.workSessionCode } : {}),
              ...(logCtx?.taskKey ? { taskKey: logCtx.taskKey } : {}),
              ...(logCtx?.agentRef ? { agentRef: logCtx.agentRef } : {}),
              ...(logCtx?.model ? { model: logCtx.model } : {}),
              dedupeKey: buildToolErrorDedupeKey(logCtx?.sessionId, 'run_command', commandSummary || reason),
              metadata: {
                toolName: 'run_command',
                command: commandSummary,
                exitCode: res.exitCode,
                ...(res.signal ? { signal: res.signal } : {}),
                timedOut: res.timedOut,
                timeoutMs,
                ...(res.stderr.trim()
                  ? { stderr: redactSensitiveText(res.stderr.trim()).slice(0, 400) }
                  : {}),
              },
            });
          }
          const parts = [
            reason,
            res.stdout ? `[stdout]\n${res.stdout}` : '',
            res.stderr ? `[stderr]\n${res.stderr}` : '',
          ].filter(Boolean);
          return { content: parts.join('\n').slice(0, MAX_CMD_OUTPUT_BYTES), isError: true };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          options.issueLog?.recordRuntimeError({
            level: 'error',
            source: 'command',
            code: 'COMMAND_FAILED',
            error: err,
            message: commandSummary ? `Command failed (${commandSummary}): ${message}` : `Command failed: ${message}`,
            ...(logCtx?.domainSlug ? { domainSlug: logCtx.domainSlug } : {}),
            ...(logCtx?.sessionId ? { sessionId: logCtx.sessionId } : {}),
            ...(logCtx?.workSessionId ? { workSessionId: logCtx.workSessionId } : {}),
            ...(logCtx?.workSessionCode ? { workSessionCode: logCtx.workSessionCode } : {}),
            ...(logCtx?.taskKey ? { taskKey: logCtx.taskKey } : {}),
            ...(logCtx?.agentRef ? { agentRef: logCtx.agentRef } : {}),
            ...(logCtx?.model ? { model: logCtx.model } : {}),
            dedupeKey: buildToolErrorDedupeKey(logCtx?.sessionId, 'run_command', commandSummary || message),
            metadata: {
              toolName: 'run_command',
              command: commandSummary,
            },
          });
          return {
            content: `Command failed: ${message}`.slice(0, MAX_CMD_OUTPUT_BYTES),
            isError: true,
          };
        }
      },
    };

    tools.push(runCommandTool);
  }

  return tools;
}

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  discoverContextFiles,
  discoverPromptTemplates,
  inspectWorkspace,
  listWorkspaceFiles,
  resolveAtFileReferences,
  type PromptTemplate,
  type ResolveAtReferencesResult,
  type WorkspaceSnapshot,
} from '../adapters/workspace/workspace-inspector.js';

const MAX_SHELL_OUTPUT_BYTES = 48 * 1024;
const MAX_CONTEXT_PROMPT_BYTES = 32 * 1024;

export interface LocalShellResult {
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number;
  readonly output: string;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly cancelled: boolean;
}

export interface RunLocalShellOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onOutput?: (chunk: string) => void;
}

export class WorkspaceService {
  constructor(private readonly options?: { readonly homeDir?: string }) {}

  async inspect(cwd: string): Promise<WorkspaceSnapshot> {
    return inspectWorkspace(cwd, this.options);
  }

  async listFiles(cwd: string, limit = 400): Promise<string[]> {
    return listWorkspaceFiles(cwd, limit);
  }

  async listPromptTemplates(cwd: string): Promise<PromptTemplate[]> {
    return discoverPromptTemplates(cwd, this.options);
  }

  async expandPromptTemplate(
    cwd: string,
    name: string,
    argsText = '',
  ): Promise<{ readonly template: PromptTemplate; readonly prompt: string }> {
    const templates = await this.listPromptTemplates(cwd);
    const target = templates.find((t) => t.name === name);
    if (!target) {
      throw new Error(
        `Prompt template '${name}' not found in .orc/prompts/ or ~/.orc/prompts/.`,
      );
    }
    const trimmedArgs = argsText.trim();
    const prompt = target.content.includes('$ARGUMENTS')
      ? target.content.replace(/\$ARGUMENTS/gu, trimmedArgs)
      : trimmedArgs
        ? `${target.content}\n\n${trimmedArgs}`
        : target.content;
    return { template: target, prompt };
  }

  async buildContextSystemPrompt(cwd: string): Promise<string | undefined> {
    const files = await discoverContextFiles(cwd, this.options);
    if (files.length === 0) return undefined;

    const parts: string[] = [];
    let usedBytes = 0;
    for (const file of files) {
      if (usedBytes >= MAX_CONTEXT_PROMPT_BYTES) break;
      try {
        const raw = await fs.readFile(file.path, 'utf8');
        const remaining = MAX_CONTEXT_PROMPT_BYTES - usedBytes;
        const snippet = raw.length > remaining ? `${raw.slice(0, remaining)}\n...[truncated]` : raw;
        usedBytes += snippet.length;
        parts.push(`# Context File: ${file.displayPath}\n${snippet.trim()}`);
      } catch {
        // Ignore unreadable file
      }
    }
    if (parts.length === 0) return undefined;
    return `Workspace Context Files (auto-loaded):\n\n${parts.join('\n\n')}`;
  }

  async resolveAtReferences(cwd: string, input: string): Promise<ResolveAtReferencesResult> {
    return resolveAtFileReferences(cwd, input);
  }

  async runLocalShell(
    cwd: string,
    command: string,
    options: RunLocalShellOptions = {},
  ): Promise<LocalShellResult> {
    const trimmed = command.trim();
    if (!trimmed) {
      throw new Error('Command cannot be empty.');
    }

    const resolvedCwd = path.resolve(cwd);
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 30_000, 500), 120_000);
    const startedAt = Date.now();

    return new Promise<LocalShellResult>((resolve) => {
      const child = spawn('sh', ['-c', trimmed], {
        cwd: resolvedCwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let output = '';
      let truncated = false;
      let cancelled = false;
      let settled = false;

      const appendChunk = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        options.onOutput?.(text);
        if (output.length >= MAX_SHELL_OUTPUT_BYTES) {
          truncated = true;
          return;
        }
        const remaining = MAX_SHELL_OUTPUT_BYTES - output.length;
        if (text.length > remaining) {
          output += text.slice(0, remaining);
          truncated = true;
        } else {
          output += text;
        }
      };

      child.stdout.on('data', appendChunk);
      child.stderr.on('data', appendChunk);

      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        resolve({
          command: trimmed,
          cwd: resolvedCwd,
          exitCode,
          output: output.trimEnd(),
          durationMs: Date.now() - startedAt,
          truncated,
          cancelled,
        });
      };

      const onAbort = () => {
        cancelled = true;
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!settled) child.kill('SIGKILL');
        }, 500).unref();
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        truncated = true;
        output += `\n[timed out after ${timeoutMs}ms]`;
        child.kill('SIGTERM');
      }, timeoutMs);
      timer.unref();

      child.on('error', (err) => {
        output += (output ? '\n' : '') + err.message;
        finish(1);
      });

      child.on('close', (code) => {
        finish(cancelled ? 130 : (code ?? 1));
      });
    });
  }
}

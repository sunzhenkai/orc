import { isSpecialistRoleId, type SpecialistRoleId } from './roles.js';

export interface ParsedManualTaskCreateArgs {
  readonly title: string;
  readonly objective?: string;
  readonly key?: string;
  readonly parentRef?: string;
  readonly dependsOn: readonly string[];
  readonly roleId?: SpecialistRoleId;
  readonly agentSpec?: string;
  readonly checklist: boolean;
  readonly run: boolean;
  readonly bg: boolean;
}

export interface ParsedTaskRunArgs {
  readonly taskRef?: string;
  readonly bg: boolean;
  readonly concurrency: number;
}

function splitLeadingFlagTokens(head: string): {
  readonly tokens: string[];
} {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < head.length; i += 1) {
    const ch = head[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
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
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  return { tokens };
}

/**
 * Parses manual subtask creation arguments shared across TUI and Plain REPL:
 *   `[--run|--no-run] [--bg] [--checklist] [--key <K>] [--after|--depends <K1,K2>]`
 *   `[--parent <K>] [--role <roleId> | @<roleId>] [--agent <spec>] <title> [:: <objective>]`
 */
export function parseManualTaskCreateArgs(
  rawArg: string,
  options?: { readonly defaultRun?: boolean },
): ParsedManualTaskCreateArgs {
  const trimmed = rawArg.trim();
  if (!trimmed) {
    throw new Error('Task title is required.');
  }

  const sepIdx = trimmed.indexOf('::');
  const head = (sepIdx >= 0 ? trimmed.slice(0, sepIdx) : trimmed).trim();
  const explicitObjective = sepIdx >= 0 ? trimmed.slice(sepIdx + 2).trim() || undefined : undefined;

  const { tokens } = splitLeadingFlagTokens(head);

  let run = options?.defaultRun ?? false;
  let explicitRun = false;
  let explicitNoRun = false;
  let bg = false;
  let checklist = false;
  let key: string | undefined;
  let parentRef: string | undefined;
  let roleId: SpecialistRoleId | undefined;
  let agentSpec: string | undefined;
  const dependsOn: string[] = [];
  const titleParts: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const lower = tok.toLowerCase();

    if (lower === '--run') {
      run = true;
      explicitRun = true;
      continue;
    }
    if (lower === '--no-run') {
      run = false;
      bg = false;
      explicitNoRun = true;
      continue;
    }
    if (lower === '--bg' || lower === '--background') {
      bg = true;
      run = true;
      explicitRun = true;
      continue;
    }
    if (lower === '--checklist') {
      checklist = true;
      continue;
    }
    if ((lower === '--key' || lower === '-k') && tokens[i + 1]) {
      key = tokens[++i]!.trim().toUpperCase();
      continue;
    }
    if (lower.startsWith('--key=')) {
      key = tok.slice(6).trim().toUpperCase() || undefined;
      continue;
    }
    if ((lower === '--after' || lower === '--depends' || lower === '-d') && tokens[i + 1]) {
      dependsOn.push(
        ...tokens[++i]!
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      );
      continue;
    }
    if (lower.startsWith('--after=') || lower.startsWith('--depends=')) {
      const val = tok.slice(tok.indexOf('=') + 1);
      dependsOn.push(
        ...val
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      );
      continue;
    }
    if ((lower === '--parent' || lower === '-p') && tokens[i + 1]) {
      parentRef = tokens[++i]!.trim();
      continue;
    }
    if (lower.startsWith('--parent=')) {
      parentRef = tok.slice(9).trim() || undefined;
      continue;
    }
    if ((lower === '--role' || lower === '-r') && tokens[i + 1]) {
      const rawRole = tokens[++i]!.trim().replace(/^@/u, '').replace(/^role:/iu, '').toLowerCase();
      if (!isSpecialistRoleId(rawRole)) {
        throw new Error(`Unknown specialist role '${rawRole}'.`);
      }
      roleId = rawRole;
      continue;
    }
    if (lower.startsWith('--role=')) {
      const rawRole = tok.slice(7).trim().replace(/^@/u, '').replace(/^role:/iu, '').toLowerCase();
      if (!isSpecialistRoleId(rawRole)) {
        throw new Error(`Unknown specialist role '${rawRole}'.`);
      }
      roleId = rawRole;
      continue;
    }
    if ((lower === '--agent' || lower === '-a') && tokens[i + 1]) {
      agentSpec = tokens[++i]!.trim();
      continue;
    }
    if (lower.startsWith('--agent=')) {
      agentSpec = tok.slice(8).trim() || undefined;
      continue;
    }

    // Inline @role shorthand before title starts (e.g. `$subtask @fixer 修复超时`)
    if (titleParts.length === 0 && !roleId && tok.startsWith('@') && tok.length > 1) {
      const candidate = tok.slice(1).toLowerCase();
      if (isSpecialistRoleId(candidate)) {
        roleId = candidate;
        continue;
      }
    }

    titleParts.push(tok);
  }

  if (checklist && (explicitRun || bg || (options?.defaultRun && !explicitNoRun))) {
    throw new Error('Cannot combine --checklist with --run or --bg.');
  }
  if (explicitRun && explicitNoRun) {
    throw new Error('Cannot combine --run/--bg with --no-run.');
  }

  const title = titleParts.join(' ').trim();
  if (!title) {
    throw new Error('Task title is required.');
  }

  return {
    title,
    ...(explicitObjective ? { objective: explicitObjective } : {}),
    ...(key ? { key } : {}),
    ...(parentRef ? { parentRef } : {}),
    dependsOn: [...new Set(dependsOn)],
    ...(roleId ? { roleId } : {}),
    ...(agentSpec ? { agentSpec } : {}),
    checklist,
    run,
    bg,
  };
}

export function hasExecutableTaskCreateOptions(parsed: ParsedManualTaskCreateArgs): boolean {
  return Boolean(
    parsed.run ||
      parsed.bg ||
      parsed.key ||
      parsed.parentRef ||
      parsed.dependsOn.length > 0 ||
      parsed.roleId ||
      parsed.agentSpec ||
      parsed.objective,
  );
}

/**
 * Parses `$task run [<key>] [--bg] [-c <n> | <concurrency>]`.
 */
export function parseTaskRunArgs(rawArg: string): ParsedTaskRunArgs {
  const tokens = rawArg.trim() ? rawArg.trim().split(/\s+/u).filter(Boolean) : [];
  let bg = false;
  let concurrency = 1;
  let explicitConcurrency = false;
  let taskRef: string | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const lower = tok.toLowerCase();
    if (lower === '--bg' || lower === '--background') {
      bg = true;
      continue;
    }
    if ((lower === '-c' || lower === '--concurrency') && tokens[i + 1]) {
      const parsed = Number.parseInt(tokens[++i]!, 10);
      if (Number.isNaN(parsed) || parsed < 1) {
        throw new Error(`Invalid concurrency '${tokens[i]}'. Expected a positive integer.`);
      }
      concurrency = parsed;
      explicitConcurrency = true;
      continue;
    }
    if (lower.startsWith('--concurrency=')) {
      const val = tok.slice(14);
      const parsed = Number.parseInt(val, 10);
      if (Number.isNaN(parsed) || parsed < 1) {
        throw new Error(`Invalid concurrency '${val}'. Expected a positive integer.`);
      }
      concurrency = parsed;
      explicitConcurrency = true;
      continue;
    }
    if (!taskRef && !explicitConcurrency && /^\d+$/u.test(tok)) {
      const parsed = Number.parseInt(tok, 10);
      if (parsed >= 1) {
        concurrency = parsed;
        explicitConcurrency = true;
        continue;
      }
    }
    if (!taskRef) {
      taskRef = tok;
      continue;
    }
    throw new Error(`Unexpected extra argument '${tok}' for $task run.`);
  }

  return {
    ...(taskRef ? { taskRef } : {}),
    bg,
    concurrency,
  };
}

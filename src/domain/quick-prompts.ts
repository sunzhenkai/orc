export const QUICK_PROMPT_PREFIX = '%';
export const QUICK_PROMPTS_SETTING_KEY = 'quick_prompts';

const QUICK_PROMPT_NAME_REGEX = /^[a-z][a-z0-9_-]{0,47}$/u;

export type QuickPromptSource = 'builtin' | 'custom';

export interface StoredQuickPrompt {
  readonly name: string;
  readonly content: string;
  readonly description?: string;
}

export interface QuickPromptItem {
  readonly name: string;
  readonly content: string;
  readonly description?: string;
  readonly source: QuickPromptSource;
  readonly overridesBuiltin?: boolean;
}

export interface ParsedQuickPromptInput {
  readonly raw: string;
  readonly name: string;
  readonly rest: string;
}

export const BUILTIN_QUICK_PROMPTS: readonly QuickPromptItem[] = [
  {
    name: 'why',
    content: '根因是什么？是否有过度设计? 是否可从设计层面优化修复？',
    description: '问题排查与设计层修复方案',
    source: 'builtin',
  },
  {
    name: 'simplify',
    content: '当前方案有没有过度设计或冗余抽象？请给出更简单、最小改动的替代方案。',
    description: '精简方案与去过度设计',
    source: 'builtin',
  },
  {
    name: 'impact',
    content: '这个改动会影响哪些调用方、边界场景或存量数据？有哪些潜在回归风险和需要补充的验证？',
    description: '变更影响面与回归风险排查',
    source: 'builtin',
  },
  {
    name: 'review',
    content: '请从正确性、边界条件、并发/安全风险与可维护性审查当前改动，按严重程度列出问题并给出修复建议。',
    description: '快速代码审查',
    source: 'builtin',
  },
  {
    name: 'explain',
    content: '请简明解释这段代码或问题的核心流程、关键数据结构与设计意图，不要泛泛而谈。',
    description: '快速解释原理与流程',
    source: 'builtin',
  },
  {
    name: 'verify',
    content: '请给出针对该改动的可复现验证方案（边界用例、回归点与实际执行结果），不要只给口头结论。',
    description: '验证方案与回归检查',
    source: 'builtin',
  },
  {
    name: 'next',
    content: '基于当前进展，给出最直接的下一步行动（最多 3 条），明确优先级和阻塞点。',
    description: '梳理下一步行动',
    source: 'builtin',
  },
];

export const BUILTIN_QUICK_PROMPT_NAME_SET: ReadonlySet<string> = new Set(
  BUILTIN_QUICK_PROMPTS.map((item) => item.name),
);

export function normalizeQuickPromptName(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.startsWith(QUICK_PROMPT_PREFIX)
    ? trimmed.slice(QUICK_PROMPT_PREFIX.length)
    : trimmed;
  return stripped.trim().toLowerCase();
}

export function isValidQuickPromptName(raw: string): boolean {
  const normalized = normalizeQuickPromptName(raw);
  return QUICK_PROMPT_NAME_REGEX.test(normalized);
}

export function normalizeStoredQuickPrompts(raw: unknown): StoredQuickPrompt[] {
  if (!Array.isArray(raw)) return [];
  const byName = new Map<string, StoredQuickPrompt>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec['name'] !== 'string' || typeof rec['content'] !== 'string') continue;
    const name = normalizeQuickPromptName(rec['name']);
    if (!QUICK_PROMPT_NAME_REGEX.test(name)) continue;
    const content = rec['content'].trim();
    if (!content) continue;
    const rawDesc = typeof rec['description'] === 'string' ? rec['description'].trim() : '';
    byName.set(name, {
      name,
      content,
      ...(rawDesc ? { description: rawDesc } : {}),
    });
  }
  return Array.from(byName.values());
}

export function resolveQuickPrompts(
  customItems: readonly StoredQuickPrompt[],
): QuickPromptItem[] {
  const customMap = new Map<string, StoredQuickPrompt>();
  for (const item of customItems) {
    const name = normalizeQuickPromptName(item.name);
    if (!QUICK_PROMPT_NAME_REGEX.test(name)) continue;
    const content = item.content.trim();
    if (!content) continue;
    const desc = item.description?.trim();
    customMap.set(name, {
      name,
      content,
      ...(desc ? { description: desc } : {}),
    });
  }

  const resolved: QuickPromptItem[] = [];
  for (const builtin of BUILTIN_QUICK_PROMPTS) {
    const custom = customMap.get(builtin.name);
    if (custom) {
      resolved.push({
        name: builtin.name,
        content: custom.content,
        ...(custom.description ? { description: custom.description } : {}),
        source: 'custom',
        overridesBuiltin: true,
      });
      customMap.delete(builtin.name);
    } else {
      resolved.push(builtin);
    }
  }

  for (const custom of customMap.values()) {
    resolved.push({
      name: custom.name,
      content: custom.content,
      ...(custom.description ? { description: custom.description } : {}),
      source: 'custom',
    });
  }

  return resolved;
}

/**
 * Parses a line-start `%<name> [rest]` quick prompt invocation at a whitespace boundary.
 * Ignores escaped `%%` and numeric literals like `%100`.
 */
export function parseQuickPromptInput(raw: string): ParsedQuickPromptInput | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(QUICK_PROMPT_PREFIX) || trimmed.startsWith('%%')) {
    return null;
  }
  const match = /^%([A-Za-z][A-Za-z0-9_-]{0,47})(?:\s+([\s\S]*))?$/u.exec(trimmed);
  if (!match?.[1]) {
    return null;
  }
  return {
    raw: trimmed,
    name: match[1].toLowerCase(),
    rest: (match[2] ?? '').trim(),
  };
}

export function expandQuickPromptContent(content: string, argsText = ''): string {
  const trimmedArgs = argsText.trim();
  if (content.includes('$ARGUMENTS')) {
    return content.replace(/\$ARGUMENTS/gu, () => trimmedArgs);
  }
  return trimmedArgs ? `${content}\n\n${trimmedArgs}` : content;
}

export type ParsedQuickPromptCommand =
  | { readonly kind: 'list' }
  | { readonly kind: 'help' }
  | { readonly kind: 'show'; readonly name: string }
  | {
      readonly kind: 'set';
      readonly name: string;
      readonly content: string;
      readonly description?: string;
    }
  | { readonly kind: 'remove'; readonly name: string }
  | { readonly kind: 'error'; readonly message: string };

function readNextToken(
  input: string,
  startIdx: number,
): { readonly value: string; readonly nextIdx: number } | null {
  let i = startIdx;
  while (i < input.length && /\s/u.test(input[i]!)) i += 1;
  if (i >= input.length) return null;

  const first = input[i]!;
  if (first === '"' || first === "'") {
    const quote = first;
    i += 1;
    let out = '';
    let closed = false;
    while (i < input.length) {
      const ch = input[i]!;
      if (ch === '\\' && i + 1 < input.length && (input[i + 1] === quote || input[i + 1] === '\\')) {
        out += input[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) {
        closed = true;
        i += 1;
        break;
      }
      out += ch;
      i += 1;
    }
    if (!closed) {
      return { value: out, nextIdx: input.length };
    }
    return { value: out, nextIdx: i };
  }

  let end = i;
  while (end < input.length && !/\s/u.test(input[end]!)) end += 1;
  return { value: input.slice(i, end), nextIdx: end };
}

function stripWrappingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return trimmed;
  const quote = trimmed[0]!;
  if ((quote !== '"' && quote !== "'") || trimmed[trimmed.length - 1] !== quote) {
    return trimmed;
  }
  let out = '';
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && i + 1 < trimmed.length - 1) {
      const next = trimmed[i + 1]!;
      if (next === quote || next === '\\') {
        out += next;
        i += 1;
        continue;
      }
    }
    if (ch === quote) {
      return trimmed;
    }
    out += ch;
  }
  return out;
}

/**
 * Parses `$qp` / `$quick-prompt` subcommand arguments for TUI and REPL:
 * - (empty) | list | ls
 * - show | get <name>
 * - add | set <name> [--desc|-d "<desc>"] <content>
 * - rm | del | delete | unset | reset <name>
 * - help | -h | --help
 */
export function parseQuickPromptCommandArgs(rest: string): ParsedQuickPromptCommand {
  const trimmed = rest.trim();
  if (!trimmed) return { kind: 'list' };

  const firstTok = readNextToken(trimmed, 0);
  if (!firstTok) return { kind: 'list' };
  const sub = firstTok.value.toLowerCase();
  const tail = trimmed.slice(firstTok.nextIdx).trim();

  if (sub === 'help' || sub === '-h' || sub === '--help') {
    return { kind: 'help' };
  }
  if (sub === 'list' || sub === 'ls') {
    return { kind: 'list' };
  }
  if (sub === 'show' || sub === 'get') {
    const nameTok = readNextToken(tail, 0);
    if (!nameTok?.value) {
      return { kind: 'error', message: 'Usage: $qp show <name>' };
    }
    return { kind: 'show', name: normalizeQuickPromptName(nameTok.value) };
  }
  if (sub === 'rm' || sub === 'del' || sub === 'delete' || sub === 'unset' || sub === 'reset') {
    const nameTok = readNextToken(tail, 0);
    if (!nameTok?.value) {
      return { kind: 'error', message: `Usage: $qp ${sub} <name>` };
    }
    return { kind: 'remove', name: normalizeQuickPromptName(nameTok.value) };
  }
  if (sub === 'add' || sub === 'set') {
    const nameTok = readNextToken(tail, 0);
    if (!nameTok?.value) {
      return {
        kind: 'error',
        message: 'Usage: $qp set <name> [--desc "<description>"] <content>',
      };
    }
    const name = normalizeQuickPromptName(nameTok.value);
    let cursor = nameTok.nextIdx;
    let description: string | undefined;

    while (cursor < tail.length) {
      while (cursor < tail.length && /\s/u.test(tail[cursor]!)) cursor += 1;
      const remaining = tail.slice(cursor);
      const inlineDescMatch = /^(?:--desc|--description|-d)=/u.exec(remaining);
      if (inlineDescMatch) {
        const valStart = cursor + inlineDescMatch[0].length;
        const descTok = readNextToken(tail, valStart);
        if (!descTok) {
          return { kind: 'error', message: `Missing value after ${inlineDescMatch[0]}` };
        }
        description = descTok.value.trim();
        cursor = descTok.nextIdx;
        continue;
      }
      const next = readNextToken(tail, cursor);
      if (!next) break;
      if (next.value === '--desc' || next.value === '--description' || next.value === '-d') {
        const descTok = readNextToken(tail, next.nextIdx);
        if (!descTok) {
          return { kind: 'error', message: `Missing value after ${next.value}.` };
        }
        description = descTok.value.trim();
        cursor = descTok.nextIdx;
        continue;
      }
      break;
    }

    const rawContent = tail.slice(cursor).trim();
    const content = stripWrappingQuotes(rawContent);
    if (!content) {
      return {
        kind: 'error',
        message: 'Usage: $qp set <name> [--desc "<description>"] <content>',
      };
    }
    return {
      kind: 'set',
      name,
      content,
      ...(description ? { description } : {}),
    };
  }

  return {
    kind: 'error',
    message: `Unknown $qp subcommand '${sub}'. Use: list | show <name> | add|set <name> [--desc "..."] <content> | rm|reset <name>.`,
  };
}

import { stripVTControlCharacters } from 'node:util';

function inline(text: string): string {
  return stripVTControlCharacters(text).replace(/[\s\p{Cc}]+/gu, ' ').trim();
}

export function formatCompactTaskError(error: string, maxChars?: number): string {
  return inline(error)
    .replace(/^Execution turn returned empty output after permission denial\b/i, 'permission denied')
    .slice(0, maxChars);
}

export function extractCollapsedToolErrorLine(output: string | undefined, maxChars = 120): string {
  for (const line of output?.split(/\r?\n|\r/) ?? []) {
    const text = inline(line);
    if (/[\p{L}\p{N}]/u.test(text) && !/^[\da-f-]+",?$/i.test(text)) {
      return text.slice(0, maxChars);
    }
  }
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function summarizeWave(result: Record<string, unknown>): string | undefined {
  const failures = new Map<string, string>();
  if (Array.isArray(result.failedKeys)) {
    for (const key of result.failedKeys) {
      if (typeof key === 'string') failures.set(key, '');
    }
  }
  if (Array.isArray(result.executed)) {
    for (const task of result.executed) {
      if (!isRecord(task)) continue;
      const key = String(task.key ?? task.id ?? task.title ?? '?');
      if (task.status !== 'failed' && !failures.has(key)) continue;
      const reason = task.error ?? task.summary;
      failures.set(key, typeof reason === 'string' ? formatCompactTaskError(reason, 80).replace(/\.$/, '') : '');
    }
  }
  if (!failures.size) return;
  const details = [...failures].map(([key, reason]) => reason ? `${key}: ${reason}` : key);
  return `task_run: ${failures.size} failed — ${details.join('; ')}`;
}

export function formatToolCompletedOutput(
  rawContent: string,
  { isError, toolName, maxChars = 600 }: { isError?: boolean | undefined; toolName?: string; maxChars?: number } = {},
): string {
  if (maxChars <= 0) return '';
  const text = rawContent.trim();
  if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A tool can emit plain text enclosed in brackets.
    }
    if (isRecord(parsed)) {
      if (!toolName || toolName.endsWith('task_run') || Array.isArray(parsed.failedKeys)) {
        const wave = summarizeWave(parsed);
        if (wave) return wave.slice(0, maxChars);
      }
      for (const field of ['error', 'message', 'reason', 'detail']) {
        const value = parsed[field];
        const reason = isRecord(value) ? value.message : value;
        if (typeof reason === 'string' && reason.trim()) {
          const summary = formatCompactTaskError(reason, maxChars);
          return summary.length + 1 + text.length <= maxChars ? `${summary}\n${text}` : summary;
        }
      }
    }
  }
  if (rawContent.length <= maxChars) return rawContent;
  if (isError) {
    const head = text.slice(0, maxChars);
    const end = head.lastIndexOf('\n');
    return end > 0 && text[maxChars] !== '\n' ? head.slice(0, end).trimEnd() : head;
  }
  const start = rawContent.length - maxChars;
  const boundary = rawContent.indexOf('\n', start - 1);
  return boundary >= 0 && boundary < rawContent.length - 1
    ? rawContent.slice(boundary + 1)
    : rawContent.slice(-maxChars);
}

import { redactSensitiveText, redactSensitiveValue } from './issue-log-service.js';

export const DEFAULT_MAX_RUN_EVENT_CONTENT_BYTES = 4 * 1024;
export const DEFAULT_MAX_RUN_EVENT_FIELD_BYTES = 2 * 1024;

const PRESERVED_PATH_KEYS = new Set([
  'path',
  'file_path',
  'filepath',
  'absolutepath',
  'targetfile',
  'file',
  'dir',
  'cwd',
  'root',
  'directory',
]);

export interface SanitizeRunEventOptions {
  readonly maxCompletedContentBytes?: number;
  readonly maxStartedFieldBytes?: number;
}

/**
 * Clips a string safely by UTF-8 byte budget without splitting UTF-16 surrogate pairs,
 * preserving head (~75%) and tail (~25%) so both start context and trailing errors remain visible.
 */
export function clipUtf8HeadTail(
  input: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean; readonly originalBytes: number } {
  const originalBytes = Buffer.byteLength(input, 'utf8');
  if (maxBytes <= 0 || originalBytes <= maxBytes) {
    return { text: input, truncated: false, originalBytes };
  }

  const headTarget = Math.max(64, Math.floor(maxBytes * 0.72));
  const tailTarget = Math.max(32, Math.floor(maxBytes * 0.22));

  let headEnd = 0;
  let headBytes = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (headBytes + chBytes > headTarget) break;
    headBytes += chBytes;
    headEnd += ch.length;
  }

  const codePoints = [...input];
  let tailBytes = 0;
  let tailChars = 0;
  for (let i = codePoints.length - 1; i >= 0; i -= 1) {
    const ch = codePoints[i]!;
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (tailBytes + chBytes > tailTarget) break;
    tailBytes += chBytes;
    tailChars += ch.length;
  }

  const head = input.slice(0, headEnd);
  const tail = tailChars > 0 ? input.slice(Math.max(headEnd, input.length - tailChars)) : '';
  const omittedBytes = Math.max(0, originalBytes - headBytes - tailBytes);
  const marker = `\n...[truncated ${omittedBytes} bytes]...\n`;
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    originalBytes,
  };
}

function sanitizeInputValue(
  value: unknown,
  maxFieldBytes: number,
  depth = 0,
  keyName?: string,
): unknown {
  if (depth > 5) return '[MAX_DEPTH]';
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const redacted = redactSensitiveText(value);
    const isPathKey = keyName ? PRESERVED_PATH_KEYS.has(keyName.toLowerCase()) : false;
    const budget = isPathKey ? Math.max(1024, maxFieldBytes) : maxFieldBytes;
    return clipUtf8HeadTail(redacted, budget).text;
  }
  if (Array.isArray(value)) {
    const limited = value.slice(0, 40).map((item) => sanitizeInputValue(item, maxFieldBytes, depth + 1));
    if (value.length > 40) {
      limited.push(`...[${value.length - 40} more items]`);
    }
    return limited;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [k, v] of entries.slice(0, 60)) {
      if (
        /^(?:api[_-]?key|secret|password|passwd|token|authorization|private[_-]?key|access[_-]?token|refresh[_-]?token)$/iu.test(
          k,
        ) &&
        typeof v === 'string' &&
        v.trim().length > 0
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeInputValue(v, maxFieldBytes, depth + 1, k);
      }
    }
    return out;
  }
  return clipUtf8HeadTail(redactSensitiveText(String(value)), maxFieldBytes).text;
}

/**
 * Sanitizes and bounds a `run_events` payload before SQLite persistence:
 * - Redacts secrets across tool inputs, tool outputs, titles, and errors
 * - Caps `tool.completed.content` to 4 KB (head+tail) and large `tool.started.input` fields to 2 KB
 * - Preserves `toolCallId`, `toolName`, `title`, `isError`, and file-path keys required by
 *   `extractTouchedPathsFromRunEvents`, `IssueLogService`, and `SessionHandoffService`.
 */
export function sanitizeRunEventPayload(
  type: string,
  payload: Record<string, unknown>,
  options?: SanitizeRunEventOptions,
): Record<string, unknown> {
  const maxCompletedBytes = options?.maxCompletedContentBytes ?? DEFAULT_MAX_RUN_EVENT_CONTENT_BYTES;
  const maxStartedBytes = options?.maxStartedFieldBytes ?? DEFAULT_MAX_RUN_EVENT_FIELD_BYTES;

  if (type === 'tool.completed') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(payload)) {
      if (k === 'content') {
        const rawStr = typeof v === 'string' ? v : v !== undefined ? JSON.stringify(v) : '';
        const redacted = redactSensitiveText(rawStr);
        const clipped = clipUtf8HeadTail(redacted, maxCompletedBytes);
        out['content'] = clipped.text;
        if (clipped.truncated) {
          out['contentTruncated'] = true;
          out['contentOriginalBytes'] = clipped.originalBytes;
        }
      } else if (k === 'title' && typeof v === 'string') {
        out['title'] = clipUtf8HeadTail(redactSensitiveText(v), 512).text;
      } else if (typeof v === 'string') {
        out[k] = clipUtf8HeadTail(redactSensitiveText(v), maxStartedBytes).text;
      } else {
        out[k] = redactSensitiveValue(v);
      }
    }
    return out;
  }

  if (type === 'tool.started') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(payload)) {
      if (k === 'input') {
        out['input'] = sanitizeInputValue(v, maxStartedBytes);
      } else if (k === 'title' && typeof v === 'string') {
        out['title'] = clipUtf8HeadTail(redactSensitiveText(v), 512).text;
      } else if (typeof v === 'string') {
        out[k] = clipUtf8HeadTail(redactSensitiveText(v), maxStartedBytes).text;
      } else {
        out[k] = redactSensitiveValue(v);
      }
    }
    return out;
  }

  if (type === 'run.error' || type === 'run.failed') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(payload)) {
      if (typeof v === 'string') {
        out[k] = clipUtf8HeadTail(redactSensitiveText(v), maxCompletedBytes).text;
      } else {
        out[k] = redactSensitiveValue(v);
      }
    }
    return out;
  }

  return payload;
}

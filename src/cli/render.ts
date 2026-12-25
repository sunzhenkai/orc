import type { HarnessEvent } from 'harnix';

const USE_COLOR = Boolean(process.stdout.isTTY && !process.env['NO_COLOR']);

function ansi(code: string, text: string): string {
  return USE_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const fmt = {
  bold: (s: string) => ansi('1', s),
  dim: (s: string) => ansi('2', s),
  cyan: (s: string) => ansi('36', s),
  green: (s: string) => ansi('32', s),
  yellow: (s: string) => ansi('33', s),
  red: (s: string) => ansi('31', s),
  magenta: (s: string) => ansi('35', s),
};

export function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, idx) => {
    let max = h.length;
    for (const row of rows) {
      const cell = row[idx] ?? '';
      if (cell.length > max) max = cell.length;
    }
    return max;
  });

  const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - text.length));
  const headerLine = headers.map((h, i) => fmt.bold(pad(h, widths[i]!))).join('  ');
  const sepLine = widths.map((w) => '-'.repeat(w)).join('  ');
  const bodyLines = rows.map((row) =>
    headers.map((_, i) => pad(row[i] ?? '', widths[i]!)).join('  '),
  );
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

export function createStreamRenderer(options?: {
  readonly showThinking?: boolean;
  readonly writer?: (chunk: string) => void;
}): {
  readonly onEvent: (event: HarnessEvent) => void;
  readonly flush: () => void;
  readonly hasWrittenText: () => boolean;
} {
  const write = options?.writer ?? ((chunk: string) => process.stdout.write(chunk));
  let wroteText = false;
  let wroteAnyText = false;
  let wroteThinking = false;

  return {
    onEvent(event: HarnessEvent) {
      switch (event.type) {
        case 'thought.delta':
          if (options?.showThinking) {
            if (!wroteThinking) {
              write(fmt.dim('[thinking] '));
              wroteThinking = true;
            }
            write(fmt.dim(event.text));
          }
          break;
        case 'text.delta':
          if (wroteThinking && !wroteText) {
            write('\n');
          }
          wroteText = true;
          wroteAnyText = true;
          write(event.text);
          break;
        case 'tool.started':
          if (wroteText) {
            write('\n');
            wroteText = false;
          }
          write(fmt.dim(`  -> tool ${event.toolName}${event.title ? `: ${event.title}` : ''}\n`));
          break;
        case 'tool.completed':
          write(
            fmt.dim(
              `  <- tool ${event.toolName} ${event.isError ? fmt.red('error') : fmt.green('ok')}\n`,
            ),
          );
          break;
        case 'permission.resolved':
          write(
            fmt.dim(
              `  [permission] ${event.requestId}: ${event.decision.outcome}${event.decision.reason ? ` (${event.decision.reason})` : ''}\n`,
            ),
          );
          break;
        case 'run.failed':
          write(`\n${fmt.red(`Error: ${event.error.message}`)}\n`);
          break;
        default:
          break;
      }
    },
    flush() {
      if (wroteText || wroteThinking) {
        write('\n');
        wroteText = false;
        wroteThinking = false;
      }
    },
    hasWrittenText() {
      return wroteAnyText;
    },
  };
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

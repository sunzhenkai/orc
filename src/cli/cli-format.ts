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

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

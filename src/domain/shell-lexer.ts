export interface TokenizeQuotedArgsOptions {
  /** Whitespace delimiter mode: `'horizontal'` (`' '` / `'\t'`) or `'any'` (`/\s/u`). */
  readonly whitespace?: 'horizontal' | 'any';
  /** Keep empty quoted tokens like `""` or `''` (default: `false`). */
  readonly keepEmptyQuotes?: boolean;
  /** Backslash escaping behavior inside double quotes (default: `'none'`). */
  readonly doubleQuoteEscape?: 'none' | 'quote' | 'any';
  /** Backslash escaping behavior inside single quotes (default: `'none'`). */
  readonly singleQuoteEscape?: 'none' | 'quote';
  /** Whether unquoted backslashes escape the next character (default: `false`). */
  readonly unquotedEscape?: boolean;
  /** Return `undefined` when quotes remain unclosed at end of input (default: `false`). */
  readonly failOnUnclosedQuote?: boolean;
}

export function tokenizeQuotedArgs(
  input: string,
  options: TokenizeQuotedArgsOptions & { readonly failOnUnclosedQuote: true },
): string[] | undefined;
export function tokenizeQuotedArgs(
  input: string,
  options?: TokenizeQuotedArgsOptions & { readonly failOnUnclosedQuote?: false },
): string[];
export function tokenizeQuotedArgs(
  input: string,
  options: TokenizeQuotedArgsOptions = {},
): string[] | undefined {
  const whitespace = options.whitespace ?? 'any';
  const keepEmptyQuotes = options.keepEmptyQuotes ?? false;
  const doubleQuoteEscape = options.doubleQuoteEscape ?? 'none';
  const singleQuoteEscape = options.singleQuoteEscape ?? 'none';
  const unquotedEscape = options.unquotedEscape ?? false;
  const failOnUnclosedQuote = options.failOnUnclosedQuote ?? false;

  const isWhitespace = (ch: string): boolean =>
    whitespace === 'horizontal' ? ch === ' ' || ch === '\t' : /\s/u.test(ch);

  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  const flush = (): void => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (ch === '\\' && i + 1 < input.length) {
        const mode = quote === '"' ? doubleQuoteEscape : singleQuoteEscape;
        if (mode === 'any' || (mode === 'quote' && input[i + 1] === quote)) {
          current += input[i + 1]!;
          hasToken = true;
          i += 1;
          continue;
        }
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (isWhitespace(ch)) {
      flush();
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (keepEmptyQuotes) hasToken = true;
      continue;
    }
    if (unquotedEscape && ch === '\\' && i + 1 < input.length) {
      current += input[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (failOnUnclosedQuote && quote !== null) return undefined;
  flush();
  return tokens;
}

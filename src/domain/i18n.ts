export const SUPPORTED_LOCALES = ['zh-CN', 'en-US'] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const LANGUAGE_PREFERENCES = ['auto', 'zh-CN', 'en-US'] as const;
export type LanguagePreference = (typeof LANGUAGE_PREFERENCES)[number];

export const DEFAULT_LANGUAGE_PREFERENCE: LanguagePreference = 'auto';
export const DEFAULT_FALLBACK_LOCALE: Locale = 'en-US';

export type LocaleResolutionSource = 'cli' | 'env' | 'preference' | 'system' | 'fallback';

export interface ResolvedLocaleInfo {
  readonly locale: Locale;
  readonly preference: LanguagePreference;
  readonly source: LocaleResolutionSource;
}

export function isLocale(value: unknown): value is Locale {
  return value === 'zh-CN' || value === 'en-US';
}

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === 'auto' || isLocale(value);
}

/**
 * Parses common user/env locale inputs into a supported `Locale`.
 * Accepts forms such as `zh`, `zh-CN`, `zh_CN.UTF-8`, `cn`, `中文`, `en`, `en-US`, `en_GB.UTF-8`, `英文`.
 */
export function parseLocale(raw: unknown): Locale | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (
    lower === 'zh' ||
    lower === 'cn' ||
    lower === 'chinese' ||
    lower === '中文' ||
    lower === '简体中文' ||
    lower === '简中' ||
    lower.startsWith('zh-') ||
    lower.startsWith('zh_')
  ) {
    return 'zh-CN';
  }
  if (
    lower === 'en' ||
    lower === 'us' ||
    lower === 'english' ||
    lower === '英文' ||
    lower === '英语' ||
    lower.startsWith('en-') ||
    lower.startsWith('en_')
  ) {
    return 'en-US';
  }
  return undefined;
}

export function parseLanguagePreference(raw: unknown): LanguagePreference | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (
    lower === 'auto' ||
    lower === 'system' ||
    lower === 'default' ||
    lower === '自动' ||
    lower === '跟随系统'
  ) {
    return 'auto';
  }
  return parseLocale(raw);
}

export function normalizeLanguagePreference(value: unknown): LanguagePreference {
  return parseLanguagePreference(value) ?? DEFAULT_LANGUAGE_PREFERENCE;
}

export function requireLanguagePreference(raw: string): LanguagePreference {
  const parsed = parseLanguagePreference(raw);
  if (!parsed) {
    throw new Error(
      `Invalid language '${raw}'. Expected 'auto', 'zh-CN' (zh), or 'en-US' (en).`,
    );
  }
  return parsed;
}

export function toggleLocale(current: Locale): Locale {
  return current === 'zh-CN' ? 'en-US' : 'zh-CN';
}

export function detectSystemLocale(env: NodeJS.ProcessEnv = process.env): Locale | undefined {
  const candidates = [env['LC_ALL'], env['LC_MESSAGES'], env['LANG']];
  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const upper = trimmed.toUpperCase();
    if (upper === 'C' || upper === 'POSIX' || upper === 'C.UTF-8' || upper === 'C.UTF8') {
      continue;
    }
    const parsed = parseLocale(trimmed);
    if (parsed) return parsed;
  }
  return undefined;
}

export interface ResolveLocaleOptions {
  readonly cliLang?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly preference?: LanguagePreference;
  readonly fallback?: Locale;
}

/**
 * Resolves the effective UI locale using deterministic precedence:
 *   1. CLI `--lang`
 *   2. Env `ORC_LANG`
 *   3. Persisted `UiPreferences.language`
 *   4. System locale (`LC_ALL` / `LC_MESSAGES` / `LANG`)
 *   5. Fallback (`en-US`)
 */
export function resolveEffectiveLocale(options: ResolveLocaleOptions = {}): ResolvedLocaleInfo {
  const env = options.env ?? process.env;
  const fallback = options.fallback ?? DEFAULT_FALLBACK_LOCALE;
  const storedPref = normalizeLanguagePreference(options.preference);

  if (options.cliLang !== undefined) {
    const cliPref = parseLanguagePreference(options.cliLang);
    if (cliPref && cliPref !== 'auto') {
      return { locale: cliPref, preference: cliPref, source: 'cli' };
    }
    if (cliPref === 'auto') {
      const sys = detectSystemLocale(env);
      return sys
        ? { locale: sys, preference: 'auto', source: 'system' }
        : { locale: fallback, preference: 'auto', source: 'fallback' };
    }
  }

  const envRaw = env['ORC_LANG'];
  if (envRaw !== undefined && envRaw.trim() !== '') {
    const envPref = parseLanguagePreference(envRaw);
    if (envPref && envPref !== 'auto') {
      return { locale: envPref, preference: envPref, source: 'env' };
    }
    if (envPref === 'auto') {
      const sys = detectSystemLocale(env);
      return sys
        ? { locale: sys, preference: 'auto', source: 'system' }
        : { locale: fallback, preference: 'auto', source: 'fallback' };
    }
  }

  if (storedPref !== 'auto') {
    return { locale: storedPref, preference: storedPref, source: 'preference' };
  }

  const sys = detectSystemLocale(env);
  if (sys) {
    return { locale: sys, preference: 'auto', source: 'system' };
  }

  return { locale: fallback, preference: 'auto', source: 'fallback' };
}

type LocaleChangeListener = (locale: Locale) => void;

let activeLocale: Locale = resolveEffectiveLocale().locale;
const localeListeners = new Set<LocaleChangeListener>();

export function getActiveLocale(): Locale {
  return activeLocale;
}

export function setActiveLocale(next: Locale): Locale {
  if (activeLocale === next) return activeLocale;
  activeLocale = next;
  for (const listener of localeListeners) {
    try {
      listener(next);
    } catch {
      // Keep locale switching resilient to listener errors
    }
  }
  return activeLocale;
}

export function onLocaleChange(listener: LocaleChangeListener): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

export function withLocale<T>(locale: Locale, fn: () => T): T {
  const prev = activeLocale;
  activeLocale = locale;
  try {
    return fn();
  } finally {
    activeLocale = prev;
  }
}

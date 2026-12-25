import {
  getActiveLocale,
  type LanguagePreference,
  type Locale,
  type LocaleResolutionSource,
  type ResolvedLocaleInfo,
} from '../domain/i18n.js';
import { CLI_EN, CLI_ZH } from './messages/cli.js';
import { COMMANDS_EN, COMMANDS_ZH } from './messages/commands.js';
import { COMMON_EN, COMMON_ZH } from './messages/common.js';
import { PROMPTS_EN, PROMPTS_ZH } from './messages/prompts.js';
import { TASKS_EN, TASKS_ZH } from './messages/tasks.js';
import { TUI_EN, TUI_ZH } from './messages/tui.js';

export const EN_MESSAGES = {
  ...COMMON_EN,
  ...COMMANDS_EN,
  ...TUI_EN,
  ...CLI_EN,
  ...TASKS_EN,
  ...PROMPTS_EN,
} as const;

export type MessageKey = keyof typeof EN_MESSAGES;

export const ZH_MESSAGES: Record<MessageKey, string> = {
  ...COMMON_ZH,
  ...COMMANDS_ZH,
  ...TUI_ZH,
  ...CLI_ZH,
  ...TASKS_ZH,
  ...PROMPTS_ZH,
};

export const MESSAGE_CATALOGS: Readonly<Record<Locale, Readonly<Record<MessageKey, string>>>> = {
  'en-US': EN_MESSAGES,
  'zh-CN': ZH_MESSAGES,
};

export type MessageParams = Readonly<Record<string, string | number>>;

function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/gu, (full, key: string) => {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return String(params[key]);
    }
    return full;
  });
}

export function hasMessageKey(key: string): key is MessageKey {
  return Object.prototype.hasOwnProperty.call(EN_MESSAGES, key);
}

export function tFor(locale: Locale, key: MessageKey, params?: MessageParams): string {
  const catalog = MESSAGE_CATALOGS[locale] ?? EN_MESSAGES;
  const template = catalog[key] ?? EN_MESSAGES[key] ?? String(key);
  return interpolate(template, params);
}

export function t(key: MessageKey, params?: MessageParams): string {
  return tFor(getActiveLocale(), key, params);
}

export function formatLocaleName(
  locale: Locale | LanguagePreference,
  displayLocale: Locale = getActiveLocale(),
): string {
  switch (locale) {
    case 'zh-CN':
      return tFor(displayLocale, 'lang.name.zh-CN');
    case 'en-US':
      return tFor(displayLocale, 'lang.name.en-US');
    default:
      return tFor(displayLocale, 'lang.name.auto');
  }
}

export function formatLocaleSource(
  source: LocaleResolutionSource,
  displayLocale: Locale = getActiveLocale(),
): string {
  switch (source) {
    case 'cli':
      return tFor(displayLocale, 'lang.source.cli');
    case 'env':
      return tFor(displayLocale, 'lang.source.env');
    case 'preference':
      return tFor(displayLocale, 'lang.source.preference');
    case 'system':
      return tFor(displayLocale, 'lang.source.system');
    default:
      return tFor(displayLocale, 'lang.source.fallback');
  }
}

export function formatLanguageStatus(
  info: ResolvedLocaleInfo,
  displayLocale: Locale = info.locale,
): string {
  return tFor(displayLocale, 'lang.current', {
    localeName: formatLocaleName(info.locale, displayLocale),
    pref: info.preference,
    source: formatLocaleSource(info.source, displayLocale),
  });
}

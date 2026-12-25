// The language of the interface. The texts are in src/i18n/en.json and sv.json, with a
// description of each key in _context.json. English is the source: the keys are typed from
// en.json, and a key missing in another file shows the English text.
//
// The language is module state, not React state, so that plain modules under src/lib/ can
// translate too. App sets it before its children are drawn, and a change redraws
// everything. Always translate while rendering or in an event, never when a module loads.
//
// Before anything has set it the language is Swedish, which the tests in Node rely on.
import { createElement, Fragment, type ReactNode } from 'react';
import en from '../i18n/en.json' with { type: 'json' };
import sv from '../i18n/sv.json' with { type: 'json' };

export type Language = 'en' | 'sv';
export type LanguageSetting = 'system' | Language;
export const LANGUAGE_SETTINGS: LanguageSetting[] = ['system', 'en', 'sv'];

type Plural = { one: string; other: string };
// Dotted paths to the values in en.json of the form Want.
type Paths<T, Want> = {
  [K in keyof T & string]: T[K] extends Want ? K : T[K] extends string | Plural ? never : `${K}.${Paths<T[K], Want>}`
}[keyof T & string];
export type Key = Paths<typeof en, string>;
export type PluralKey = Paths<typeof en, Plural>;

const TEXTS: Record<Language, unknown> = { en, sv };

let current: Language = 'sv';

export function getLanguage(): Language { return current; }

export function setLanguage(language: Language) {
  current = language;
  if (typeof document !== 'undefined') document.documentElement.lang = language;
}

// A missing or unknown value follows the browser.
export function normalizeLanguageSetting(value: unknown): LanguageSetting {
  return LANGUAGE_SETTINGS.includes(value as LanguageSetting) ? value as LanguageSetting : 'system';
}

// Swedish for a Swedish browser, English for all others. index.html has a copy of this rule
// for <html lang>, since it runs before the app loads: change both.
export function resolveLanguage(setting: unknown, browserLanguages: readonly string[]): Language {
  const s = normalizeLanguageSetting(setting);
  if (s !== 'system') return s;
  return /^sv\b/i.test(browserLanguages[0] || '') ? 'sv' : 'en';
}

// For dates, times, numbers and plurals.
export function locale(): string {
  if (current === 'sv') return 'sv-SE';
  const tags = typeof navigator !== 'undefined' ? navigator.languages || [] : [];
  return tags.find(tag => /^en\b/i.test(tag)) || 'en-US';
}

type Params = Record<string, string | number>;

function lookup(language: Language, key: string): unknown {
  return key.split('.').reduce<any>((node, part) => node?.[part], TEXTS[language]);
}

function format(value: unknown): string {
  // min2: four-digit numbers have no separator, like a counter.
  return typeof value === 'number'
    ? new Intl.NumberFormat(locale(), { useGrouping: 'min2' }).format(value)
    : String(value);
}

const PLACEHOLDER = /\{(\w+)\}/g;

function fill(text: string, params: Params): string {
  return text.replace(PLACEHOLDER, (match, name) => (name in params ? format(params[name]) : match));
}

function template(key: string): string {
  const text = lookup(current, key) ?? lookup('en', key);
  return typeof text === 'string' ? text : key;
}

export function t(key: Key, params: Params = {}): string {
  return fill(template(key), params);
}

// {count} is filled in with the number.
export function tn(key: PluralKey, count: number, params: Params = {}): string {
  const forms = (lookup(current, key) ?? lookup('en', key)) as Plural | undefined;
  if (!forms) return key;
  const form = new Intl.PluralRules(locale()).select(count) === 'one' ? forms.one : forms.other;
  return fill(form, { count, ...params });
}

// A sentence with elements in it (bold, icon): the whole sentence is in the language file,
// and the elements go in at their placeholders.
export function rich(key: Key, values: Record<string, ReactNode>): ReactNode {
  const parts = template(key).split(PLACEHOLDER).map((part, i) => {
    if (i % 2 === 0) return part;
    if (!(part in values)) return `{${part}}`;
    const value = values[part];
    return typeof value === 'number' ? format(value) : value;
  });
  return createElement(Fragment, null, ...parts);
}

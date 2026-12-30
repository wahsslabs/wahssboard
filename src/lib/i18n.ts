// The language of the interface. The texts are in src/i18n/, one file per language, with a
// description of each key in _context.json. English is the source: the keys are typed from
// en.json, and a key missing in another file shows the English text.
//
// WHICH LANGUAGES THERE ARE is written in one place, `language` in en.json: the code and the
// name in the language itself. A file that is not listed there is not offered, so an
// unfinished translation can wait in the folder. src/i18n/README.md says how to add one.
//
// English is part of the app. The others are files of their own, and only the one that is
// used is fetched (lib/useLanguage.ts, which draws nothing until it is here).
//
// The language is module state, not React state, so that plain modules under src/lib/ can
// translate too. App sets it before its children are drawn, and a change redraws
// everything. Always translate while rendering or in an event, never when a module loads.
//
// Before anything has set it the language is Swedish, which the tests in Node rely on.
import { createElement, Fragment, type ReactNode } from 'react';
import en from '../i18n/en.json' with { type: 'json' };

export type LanguageSetting = keyof typeof en.language;
export type Language = Exclude<LanguageSetting, 'system'>;
export const LANGUAGE_SETTINGS = Object.keys(en.language) as LanguageSetting[];
export const LANGUAGES = LANGUAGE_SETTINGS.filter((s): s is Language => s !== 'system');

// English has one and other. Another language can have more, or only other as Japanese has
// (Intl.PluralRules).
type EnglishPlural = { one: string; other: string };
type Plural = { other: string; zero?: string; one?: string; two?: string; few?: string; many?: string };
// en.json decides which texts are plural.
type Translation<T> = T extends string ? string : T extends EnglishPlural ? Plural : { [K in keyof T]: Translation<T[K]> };
// Dotted paths to the values in en.json of the form Want.
type Paths<T, Want> = {
  [K in keyof T & string]: T[K] extends Want ? K : T[K] extends string | EnglishPlural ? never : `${K}.${Paths<T[K], Want>}`
}[keyof T & string];
export type Key = Paths<typeof en, string>;
export type PluralKey = Paths<typeof en, EnglishPlural>;

// Written out, so that Vite makes a file of each. The types require one for every language
// in the list, with every key.
type Texts = Record<keyof typeof en, unknown>;
const FILES: Record<Exclude<Language, 'en'>, () => Promise<{ default: Translation<typeof en> }>> = {
  sv: () => import('../i18n/sv.json', { with: { type: 'json' } }),
  de: () => import('../i18n/de.json', { with: { type: 'json' } }),
  fr: () => import('../i18n/fr.json', { with: { type: 'json' } }),
  es: () => import('../i18n/es.json', { with: { type: 'json' } }),
};

const texts: Partial<Record<Language, Texts>> = { en };

export function isLoaded(language: Language): boolean { return language in texts; }

export async function loadLanguage(language: Language): Promise<void> {
  if (language === 'en' || isLoaded(language)) return;
  texts[language] = (await FILES[language]()).default;
}

// The tests in Node change the language without waiting.
if (typeof document === 'undefined') await Promise.all(LANGUAGES.map(loadLanguage));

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

// The choices in Settings. Every language has its own name, whatever the language is now.
export function languageOptions(): { value: LanguageSetting; label: string; lang?: string }[] {
  return LANGUAGE_SETTINGS.map(value => value === 'system'
    ? { value, label: t('language.system') }
    : { value, label: en.language[value], lang: value });
}

// "de" in "de-AT".
const primary = (tag: string) => tag.split('-')[0].toLowerCase();

// The browser's first language in any region, and English when there is no such file.
// index.html has a copy of this rule for <html lang>, since it runs before the app loads:
// change both.
export function matchLanguage<L extends string>(browserLanguages: readonly string[], languages: readonly L[]): L | 'en' {
  const first = primary(browserLanguages[0] || '');
  return languages.find(language => language === first) ?? 'en';
}

export function resolveLanguage(setting: unknown, browserLanguages: readonly string[]): Language {
  const s = normalizeLanguageSetting(setting);
  if (s !== 'system') return s;
  return matchLanguage(browserLanguages, LANGUAGES);
}

// For dates, times, numbers, plurals and sorting: the browser's region of the language
// (de-AT), or else the usual one.
export function localeOf(language: string, browserLanguages: readonly string[]): string {
  return browserLanguages.find(tag => primary(tag) === language) || language;
}

export function locale(): string {
  return localeOf(current, typeof navigator !== 'undefined' ? navigator.languages || [] : []);
}

type Params = Record<string, string | number>;

function lookup(language: Language, key: string): unknown {
  return key.split('.').reduce<any>((node, part) => node?.[part], texts[language]);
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

// Which numbers a form is for differs: in French 0 has the form one. A form that the file
// does not have is replaced by other.
export function pluralForm(forms: Plural, count: number, localeTag: string): string {
  return forms[new Intl.PluralRules(localeTag).select(count)] ?? forms.other;
}

// {count} is filled in with the number.
export function tn(key: PluralKey, count: number, params: Params = {}): string {
  const forms = (lookup(current, key) ?? lookup('en', key)) as Plural | undefined;
  if (!forms) return key;
  return fill(pluralForm(forms, count, locale()), { count, ...params });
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

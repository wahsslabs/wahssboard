// The setting is "system", "light" or "dark". What the CSS reads is always the RESOLVED
// value, as `data-theme` on <html>. No CSS asks `prefers-color-scheme` itself, because
// every dark rule would then have to be written twice for a forced choice.
//
// index.html sets the attribute before the first render, so that the page does not flash in
// the wrong theme. That script cannot import this module and has a copy of the rule in
// resolveTheme: change both.

import type { Key } from './i18n.ts';

export const THEME_OPTIONS: { value: string; labelKey: Key }[] = [
  { value: 'system', labelKey: 'theme.system' },
  { value: 'light',  labelKey: 'theme.light' },
  { value: 'dark',   labelKey: 'theme.dark' }
];

const THEME_VALUES = THEME_OPTIONS.map(o => o.value);

// A missing or unknown value follows the system.
export function normalizeTheme(value: unknown): string {
  return THEME_VALUES.includes(value as string) ? value as string : 'system';
}

export function resolveTheme(setting: unknown, systemDark: boolean): string {
  const s = normalizeTheme(setting);
  if (s === 'system') return systemDark ? 'dark' : 'light';
  return s;
}

export const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';

// Returns the value that was set.
export function applyTheme(setting: unknown): string {
  const systemDark = typeof window !== 'undefined' && !!window.matchMedia
    && window.matchMedia(SYSTEM_DARK_QUERY).matches;
  const resolved = resolveTheme(setting, systemDark);
  document.documentElement.dataset.theme = resolved;
  return resolved;
}

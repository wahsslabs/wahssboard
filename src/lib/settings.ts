// Settings that follow the user between devices. The values are in the server's ui-state.
// localStorage is only a cache for the first render and for when the server does not
// answer. This module reads and validates, App.tsx fetches and writes.
import { ASSIGNED_VALUES } from './assigned.ts';
import { englishValue } from './fieldValues.ts';
import { normalizeTheme } from './theme.ts';
import { normalizeLanguageSetting, type LanguageSetting } from './i18n.ts';

export const SETTINGS_CACHE_KEY = 'wahss.settings';

// New cards are assigned to the coding agent until the user has chosen something else.
const FALLBACK_ASSIGNED = 'code';

// An empty string is a CHOICE ("None"), not a missing value.
export function normalizeDefaultAssigned(value: unknown): string {
  if (value === '') return '';
  const v = typeof value === 'string' ? englishValue(value) : '';
  return ASSIGNED_VALUES.includes(v) ? v : FALLBACK_ASSIGNED;
}

export function settingsFromUiState(state: any) {
  return {
    defaultAssigned: normalizeDefaultAssigned(state?.defaultAssigned),
    theme: normalizeTheme(state?.theme)
  };
}

// The settings must never stop the app: a missing key, broken JSON or storage that throws
// gives the defaults. `storage` is null when even reading `localStorage` threw.
export function readCachedSettings(storage: { getItem(key: string): unknown } | null) {
  try {
    const raw = storage!.getItem(SETTINGS_CACHE_KEY);
    return settingsFromUiState(raw ? JSON.parse(raw as string) : null);
  } catch {
    return settingsFromUiState(null);
  }
}

// Writes only the fields that this module knows.
export function writeCachedSettings(storage: { setItem(key: string, value: string): void } | null, settings: any) {
  try {
    storage!.setItem(SETTINGS_CACHE_KEY, JSON.stringify(settingsFromUiState(settings)));
  } catch { /* private mode or a full disk: the server has the value */ }
}

// The language is stored like the other settings, but with a cache key of its own, which
// index.html reads before the app starts.
export const LANGUAGE_CACHE_KEY = 'wahss.language';

// null: nothing cached on this device. App then waits for the server's choice before it
// draws anything.
export function readCachedLanguage(storage: { getItem(key: string): unknown } | null): LanguageSetting | null {
  try {
    const raw = storage!.getItem(LANGUAGE_CACHE_KEY);
    return raw === null || raw === undefined ? null : normalizeLanguageSetting(raw);
  } catch {
    return null;
  }
}

export function writeCachedLanguage(storage: { setItem(key: string, value: string): void } | null, setting: LanguageSetting) {
  try {
    storage!.setItem(LANGUAGE_CACHE_KEY, setting);
  } catch { /* private mode or a full disk: the server has the value */ }
}

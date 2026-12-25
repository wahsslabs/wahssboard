// The words used as field values. The server sends the English ones, but the Swedish ones
// are always READ: they can be in a draft or a setting in localStorage, or come from an
// older server.
//
// `englishValue` is the only place where the client translates a value. An unknown value is
// only trimmed and made lower case.
//
// The words must be the same as in server/fields.ts. server/client-state-test.ts compares
// them.
export const SWEDISH_VALUE_WORDS: Record<string, string> = {
  'hög': 'high',
  'medel': 'medium',
  'låg': 'low',
  'människa': 'human',
};

export function englishValue(value: string | null | undefined): string {
  const v = (value || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SWEDISH_VALUE_WORDS, v) ? SWEDISH_VALUE_WORDS[v] : v;
}

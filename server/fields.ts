// The names and value words of a card's fields. ONE table, with no imports, so that
// every module can read it.
//
// The file has English: `- **Value:** high`. The Swedish names and words are from
// earlier versions and are READ FOREVER: a file that was never rewritten must open,
// and a script that sends `hög` must go on working. So removing one from the table
// is never a cleanup.

// The order in which `newCardRaw` writes the fields on a new card, and in which
// `ensureMetadataInRaw` places a new field.
const FIELD_DEFS: ReadonlyArray<{ key: string; sv: string; }> = [
  { key: 'Value', sv: 'Värde' },
  { key: 'Size', sv: 'Storlek' },
  { key: 'Type', sv: 'Typ' },
  { key: 'Assigned', sv: 'Tilldelad' },
  { key: 'Added', sv: 'Tillagd' },
  { key: 'Planned', sv: 'Planerad' },
  { key: 'Started', sv: 'Startad' },
  { key: 'Completed', sv: 'Klar' },
];

export const FIELD_ORDER: string[] = FIELD_DEFS.map(d => d.key);

// An old name of Value. Read as the value when `Value` is missing, and replaced only
// when the value changes (patch-core.ts). `translateFieldLine` does NOT translate
// it: a `Value` could not be translated back to the right one of two Swedish names.
export const LEGACY_VALUE_KEY = 'Prioritet';

// The identity of the card ("Card identity" in parser.ts). The same name in every file.
export const ID_KEY = 'Id';

// Names for fields that a later version may get. Nothing reads or writes their values yet, but
// the lines already count as fields: kept when the text of a card is replaced, refused in a new
// Markdown text, and not shown as text. If they were text until then, the version that starts to use them
// would change what the cards of old files say.
export const RESERVED_KEYS: readonly string[] = ['Parent', 'Blocked by', 'Related', 'Labels'];

const SV_TO_EN = new Map(FIELD_DEFS.map(d => [d.sv, d.key]));
const EN_KEYS = new Set(FIELD_ORDER);

// The value words. Only Value and Assigned have words that differ between the
// languages.
//
// A Map, not an object: the word that is looked up comes from a file or a request,
// and an object also answers to `constructor` and `__proto__`. `constructor` as a
// value would give a FUNCTION as its English word, which breaks the reading of the
// whole file. The same goes for every lookup in this file on something from outside:
// Map or `includes`, never `obj[x]`.
const VALUE_WORDS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ['Value', new Map([['hög', 'high'], ['medel', 'medium'], ['låg', 'low']])],
  ['Assigned', new Map([['människa', 'human']])],
]);

// The valid values as they are stored. Lower case, since the comparison is.
export const VALID_TYPES = ['story', 'task', 'bug', 'discuss', 'design'];
export const VALID_PRIORITIES = ['high', 'medium', 'low'];
export const VALID_SIZES = ['xs', 's', 'm', 'l', 'xl'];
// Who IS TO do the card. Optional: no value means that nobody is assigned. These two are always
// there. Everybody else is added in config.json (team.ts).
export const VALID_ASSIGNED = ['human', 'code'];

const VALID_BY_KEY: Record<'Value' | 'Assigned', string[]> = { Value: VALID_PRIORITIES, Assigned: VALID_ASSIGNED };
const wordsFor = (key: string): ReadonlyMap<string, string> | undefined => VALUE_WORDS.get(key);

// Everything a write accepts for the field: the valid values and the Swedish words.
// For a schema that refuses BEFORE the server (the zod enum in the MCP server). The
// server itself asks `canonicalFieldValue`.
export function acceptedFieldValues(key: 'Value' | 'Assigned'): string[] {
  return [...VALID_BY_KEY[key], ...(wordsFor(key)?.keys() ?? [])];
}

// The value as the English word, or null when it is not known. Takes both languages
// in any case. Space around it is NOT trimmed: the value from a file is already
// trimmed, and in a request it is refused.
export function canonicalFieldValue(key: 'Value' | 'Assigned', value: string): string | null {
  const v = value.toLowerCase();
  if (VALID_BY_KEY[key].includes(v)) return v;
  const en = wordsFor(key)?.get(v);
  return en === undefined ? null : en;
}

// The parts of a field line. The ONLY regex for "is this a field line?": the parser's
// `parseMetadataLine` and `translateFieldLine` below both use it, so the line that is
// translated is the line that is read as a field.
//
// `rawKey` is not trimmed (`- **Type :**` gives `Type `), `rawValue` has no leading
// space but can have trailing.
export function splitFieldLine(line: string): { prefix: string; rawKey: string; sep: string; rawValue: string; } | null {
  const m = line.match(/^(\s*-\s+\*\*)([^:*]+)(:\*\*\s*)(?!\s)(.*)$/);
  if (!m) return null;
  return { prefix: m[1], rawKey: m[2], sep: m[3], rawValue: m[4] };
}

// The value as it is written: a Swedish word in EXACTLY lower case becomes the
// English one. Everything else (`Hög`, `hög (se nedan)`, an unknown word) stays,
// since it cannot be translated without changing somebody's text.
export function translateFieldValue(key: string, value: string): string {
  return wordsFor(key)?.get(value) ?? value;
}

// A field line with a Swedish name gets the English one, and on a Value or Assigned
// line also the value (translateFieldValue). Everything else on the line stays byte
// for byte, also the space. Any other line is left alone.
//
// The caller decides WHICH lines may be translated: the function does not know
// whether the line is in an HTML comment (`buildCardFromBlock` skips those).
export function translateFieldLine(line: string): string {
  const parts = splitFieldLine(line);
  if (!parts) return line;
  const key = parts.rawKey.trim();
  const en = SV_TO_EN.get(key) ?? (EN_KEYS.has(key) ? key : null);
  if (en === null) return line;
  // `rawKey` is the key with any space around it, so the first match IS the key.
  const rawKey = en === key ? parts.rawKey : parts.rawKey.replace(key, en);
  const value = parts.rawValue.trim();
  const translated = translateFieldValue(en, value);
  const rawValue = translated === value ? parts.rawValue : parts.rawValue.replace(value, translated);
  return `${parts.prefix}${rawKey}${parts.sep}${rawValue}`;
}

// Which field does a key mean, apart from case and language? `exact` = it is spelled
// right in one of the languages, so it is the list mark of the line that is wrong.
// null for a key that is not a field, as in the prose `- **Delivered:** …`.
const KEY_BY_LOWER = new Map<string, string>([
  ...FIELD_DEFS.map(d => [d.key.toLowerCase(), d.key] as [string, string]),
  ...FIELD_DEFS.map(d => [d.sv.toLowerCase(), d.key] as [string, string]),
  [LEGACY_VALUE_KEY.toLowerCase(), LEGACY_VALUE_KEY],
  [ID_KEY.toLowerCase(), ID_KEY],
]);

export function fieldKeyFor(key: string): { key: string; exact: boolean; } | null {
  const canonical = KEY_BY_LOWER.get(key.toLowerCase());
  if (canonical === undefined) return null;
  return { key: canonical, exact: key === canonical || SV_TO_EN.get(key) === canonical };
}

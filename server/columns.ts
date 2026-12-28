// The columns. ONE definition, with no imports from server/, so that every module can
// read it.
//
// Every line `## Something` in PLAN.md is a column, in the order of the file. The
// BUILT-IN names below have effects: Doing stamps Started, Done stamps Completed and
// is what the archive takes from. Every other name is a column of the user's OWN,
// with no effects and an id made from the text of the heading (`deriveColumnId`).
//
// The id depends on the heading line only. Nothing is stored beside the file, so the
// same file gives the same ids on every computer.

// ── The built-in columns ──
//
// The server only writes the bare form, `## Doing` (`columnHeadingLine`). The form
// with an emoji, `## 🚀 Doing`, and every alias are from earlier versions and are READ
// FOREVER: such a file must open and be written back byte for byte. So removing an
// alias is never a cleanup, it makes the column one of the user's own, without stamps
// and archiving.
//
// The order is the default order: a built-in column that is added goes before the
// first one in the file that comes after it here (column-ops.ts).
const COLUMN_DEFS = [
  // Optional: for ideas that are not ready for the order of Backlog.
  { id: 'discovery', emoji: '💡', name: 'Discovery', writable: true, aliases: ['Discovery'] },
  { id: 'backlog', emoji: '📋', name: 'Backlog', writable: true, aliases: ['Backlog'] },
  { id: 'doing', emoji: '🚀', name: 'Doing', writable: true, aliases: ['Doing'] },
  { id: 'review', emoji: '👀', name: 'Review', writable: true, aliases: ['Review'] },
  { id: 'done', emoji: '✅', name: 'Done', writable: true, aliases: ['Done'] },
  // Waiting: blocked by something outside. Later: put aside on purpose.
  { id: 'waiting', emoji: '⏸️', name: 'Waiting', writable: true, aliases: ['Waiting', 'Pausat', 'Pausat / under utredning'] },
  { id: 'later', emoji: '🚀', name: 'Later', writable: true, aliases: ['Later', 'Framtid', 'Framtid (väntar på beslut/data)'] }
];

const COLUMN_DEF_BY_ID = new Map(COLUMN_DEFS.map(d => [d.id, d]));

// The default order as ids, for adding a built-in column.
export const COLUMN_DEFAULT_ORDER: readonly string[] = COLUMN_DEFS.map(d => d.id);

// For the answers of the API. `emoji` is still there for older clients but is never
// written to disk. null for an id that is not built in.
export function columnDef(id: string) {
  const def = COLUMN_DEF_BY_ID.get(id);
  return def ? { id: def.id, emoji: def.emoji, name: def.name } : null;
}

// The heading line of a BUILT-IN column. Throws for any other id: the heading of an
// own column is made from its NAME, by `customColumnHeadingLine`.
export function columnHeadingLine(id: string) {
  const def = COLUMN_DEF_BY_ID.get(id);
  if (!def) throw new Error(`unknown column id: ${id}`);
  return `## ${def.name}`;
}

// The heading line of the user's OWN column. These two functions are the only ones
// that write a column heading. The name must have passed `columnNameError`
// (column-ops.ts).
export function customColumnHeadingLine(name: string) {
  return `## ${name.trim()}`;
}

export function isColumnHeading(line: string) {
  return /^##\s+\S/.test(line);
}

// The text of the heading, after `## `. Everybody uses this, so that the line is never
// cut in two ways.
export function columnHeadingText(line: string) {
  return line.replace(/^##\s+/, '');
}

function detectColumn(headingText: string) {
  const trimmed = headingText.trim();
  // 1. The form with an emoji, followed by the name or an alias as a PREFIX in any case:
  // `## 📋 Backlog (prio)` is Backlog, and has always been.
  for (const def of COLUMN_DEFS) {
    if (!trimmed.startsWith(def.emoji)) continue;
    const rest = trimmed.slice(def.emoji.length).trim();
    // The emoji alone is not enough: `## 💡 Ideas` would be a second Discovery column, and
    // two columns with the same id duplicate and lose cards.
    const names = def.aliases || [def.name];
    if (names.some(n => rest.toLowerCase().startsWith(n.toLowerCase()))) return def;
  }
  // 2. The bare form: the whole text must be EXACTLY the name or an alias, in any case.
  // Not a prefix, unlike above: without the emoji as a mark, `## Done criteria` would
  // become Done, with stamps and archiving. The wrong emoji before a name is not the
  // built-in column in any form.
  const lower = trimmed.toLowerCase();
  for (const def of COLUMN_DEFS) {
    if ([def.name, ...def.aliases].some(n => lower === n.toLowerCase())) return def;
  }
  return null;
}

// ── The id of an own column ──
//
// 1. Lower case, then NFC. The order matters: `İ` becomes `i` and a combining mark, and
//    the normalization must see the result.
// 2. The WORDS of the text joined with hyphens. A word starts with a letter or digit
//    and goes on with letters, digits and combining marks, in any script: `Klar för
//    test` becomes `klar-för-test`. Everything else separates words.
//    A combining mark only counts AFTER a letter or digit, and variation selectors
//    (U+FE0F, after many emoji) and enclosing marks never count. Otherwise `## ⏸️`
//    would get an id of one invisible character.
// 3. Without any word (only emoji or punctuation): `col-` and the code points in hex.
//
// An id is its own id, so the same function can be used on input: `ready-for-deploy`
// and `"Ready for deploy"` both mean the column `## Ready for deploy`.
//
// This is the RAW derivation. The id of the column is `customColumnId`. An empty text
// gives an empty string.
const COLUMN_ID_WORD_RE = /[\p{L}\p{N}](?:[\p{L}\p{N}]|(?!\p{Variation_Selector})[\p{Mn}\p{Mc}])*/gu;
export function deriveColumnId(headingText: string): string {
  const text = headingText.trim();
  const words = text.toLowerCase().normalize('NFC').match(COLUMN_ID_WORD_RE);
  if (words) return words.join('-');
  return text ? `col-${[...text].map(ch => (ch.codePointAt(0) as number).toString(16)).join('-')}` : '';
}

// Ids that an own column never gets:
//
//   - The built-in ones: the effects depend on the id, so `## Done.` would become a
//     second Done.
//   - `pausat` and `framtid`: old ids that `normalizeColumnId` translates at every
//     request, so a column with such an id could never be reached.
//   - `archive`: search results from the archive have it (bin/lib/search.ts).
//
// Such a heading gets the id with a suffix: `## Done.` becomes `done-column`. An error
// instead would stop the whole board because of a heading written by hand. The suffix
// is a word and not a number, since `done-2` does not say why the column is not Done.
//
// Two headings that get the same id, such as `## Archive` and `## Archive column`, are
// an error when the file is read, like any other pair (parser.ts).
const RESERVED_COLUMN_IDS: ReadonlySet<string> = new Set([...COLUMN_DEFS.map(d => d.id), 'pausat', 'framtid', 'archive']);
export const RESERVED_ID_SUFFIX = '-column';

export function isReservedColumnId(id: string): boolean {
  return RESERVED_COLUMN_IDS.has(id);
}

// The id of an OWN column with this heading: the derived id, with the suffix if it is
// taken. `done-column` is its own id. An empty text gives an empty string.
export function customColumnId(headingText: string): string {
  const id = deriveColumnId(headingText);
  return RESERVED_COLUMN_IDS.has(id) ? `${id}${RESERVED_ID_SUFFIX}` : id;
}

// The column that a heading gives. `custom: false` means built in.
export type ResolvedColumn = { id: string; emoji: string; name: string; writable: boolean; custom: boolean; };
export function resolveColumn(headingText: string): ResolvedColumn {
  const def = detectColumn(headingText);
  if (def) return { id: def.id, emoji: def.emoji, name: def.name, writable: def.writable, custom: false };
  return { id: customColumnId(headingText), emoji: '', name: headingText.trim(), writable: true, custom: true };
}

// ── The sets ──
//
// All of them are built-in ids, so an own column is never in any of them.

// Columns where a new or moved card goes FIRST, latest activity at the top. For all
// others see defaultInsertPos in board-rules.ts.
export const TOP_INSERT_COLUMNS: ReadonlySet<string> = new Set(['doing', 'review', 'done']);

// Columns whose cards are never due: the planned date of a finished card is history,
// not a task. `waiting` and `later` count on purpose, since a date there can still
// mean something. Clearing the date when a card moves to Done was considered, but
// that cannot be undone if the card was moved by mistake.
//
// The set excludes instead of includes, so that every other column counts until
// somebody decides otherwise.
export const DUE_EXCLUDED_COLUMNS: ReadonlySet<string> = new Set(['done']);

// Optional built-in columns, which can be added and removed by `columnId`. The other
// built-in ones are added by name, and the server never removes them.
export const TOGGLABLE_COLUMNS: ReadonlySet<string> = new Set(['discovery', 'waiting', 'later']);

// ── Input: name or id → id ──
//
// The old ids are accepted FOREVER in every request, so that saved scripts and old
// clients go on working. They are translated here and exist nowhere else.
//
// A Map, not an object: the value comes from a request, and an object also answers to
// `constructor`.
export const LEGACY_COLUMN_IDS: ReadonlyMap<string, string> = new Map([['pausat', 'waiting'], ['framtid', 'later']]);
export function normalizeColumnId(id: string): string;
export function normalizeColumnId(id: any): any;
export function normalizeColumnId(id: unknown) {
  // Any case is accepted. That is done here and not by the callers, since every request
  // passes this function and a caller that forgot it would not be noticed.
  //
  // Anything but a string passes untouched: callers send `undefined` when the field is
  // missing, and their own check gives a better error.
  if (typeof id !== 'string') return id;
  const lower = id.toLowerCase();
  const legacy = LEGACY_COLUMN_IDS.get(lower);
  if (legacy) return legacy;
  if (COLUMN_DEF_BY_ID.has(lower)) return lower;
  // The same way as the parser takes for a heading: a name means its column, and an id is
  // its own id. `Done.` gives `done-column`, the column `## Done.`. For every column in a
  // file, both `name` and `id` give the id. A text without characters is returned as it
  // is, so that the caller's check for an empty field answers.
  const def = detectColumn(id);
  if (def) return def.id;
  return customColumnId(id) || lower;
}

export const __testing__ = { detectColumn, COLUMN_DEFS };

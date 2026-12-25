// PLAN.md → model → PLAN.md.
//
// The model keeps the raw text of every card and of what is around the cards, so that the
// file is written back byte for byte when nothing is edited. Moving a card to another column
// adds Started or Completed.
//
// One exception: field lines with Swedish names (`- **Typ:**`) become English when they are
// read (`buildCardFromBlock`), so the model only has English names, and every write writes
// them. The table is in fields.ts.

import { findDisallowedTagsDetailed, sanitizeHtml } from './html-sanitize.ts';
// Shared with the write path, so that a file edited by hand is judged by the SAME rule.
import { isValidPlannedDate, localDateString } from './board-rules.ts';
import {
  FIELD_ORDER, ID_KEY, LEGACY_VALUE_KEY, VALID_ASSIGNED, VALID_PRIORITIES, VALID_SIZES, VALID_TYPES,
  acceptedFieldValues, canonicalFieldValue, fieldKeyFor, splitFieldLine, translateFieldLine,
} from './fields.ts';
import { columnHeadingText, isColumnHeading, resolveColumn, __testing__ as columnsTesting } from './columns.ts';
import { parseCommentLine, readComment } from './card-comments.ts';
import { randomUUID } from 'node:crypto';
import type { CardComment } from './card-comments.ts';
import { fenceMask, parseItemLine } from './checklist-line.ts';
import { readChecklist, textKey } from './card-checklist.ts';
import type { ChecklistItem } from './card-checklist.ts';
import { message } from './messages.ts';
import type { Code, Message, Params } from './messages.ts';

// ── The model ──
//
// The types are beside the literals that build the objects, and those are annotated, so a
// field that is added without its type does not compile.

/** A card or a section heading, as the parser reads it. */
export interface Card {
  id: string;
  columnId: string;
  headingLevel: number;
  title: string;
  description: string;
  rawDescription: string;
  /**
   * The raw text of the body when the model cannot give it back as ONE line: several lines, a
   * list, a code block, text on the same line as a comment, or a line that the sanitizing would
   * change. `null` when the body is empty or one line that `description` gives back exactly,
   * with or without a checklist below it (`checklist`). A card with `markdown` never has its
   * text replaced through `description` (patch-core.ts).
   */
  markdown: string | null;
  /**
   * The key of the text of the card, with its checklist, as it was read. Sent along with a new
   * `markdown`. null on a section heading.
   */
  markdownKey: string | null;
  /**
   * The items `- [ ]` in the text, in the order of the file. On a card with `markdown` they are
   * in the raw text too, otherwise only here and in `raw`.
   */
  checklist: ChecklistItem[];
  /**
   * The comments in the order of the file, newest first. They are neither text nor fields, and
   * are only here and in `raw`.
   */
  comments: CardComment[];
  metadata: Record<string, string>;
  priority: string | null;
  size: string | null;
  type: string | null;
  assigned: string | null;
  added: string | null;
  planned: string | null;
  started: string | null;
  done: string | null;
  isHeader: boolean;
  raw: string;
  warnings: string[];
  /** Code and values for each line in `warnings`, in the same order (messages.ts). */
  warningCodes: { code: Code; params?: Params; }[];
}
/** A card before `assignStableCardIds` has given it an id. */
export type CardDraft = Omit<Card, 'id'> & { id: string | null; };
export interface Column {
  id: string;
  emoji: string;
  name: string;
  writable: boolean;
  /** An own column: the name is not one of the built-in ones (columns.ts). */
  custom: boolean;
  headingLine: string;
  preamble: string | null;
  tail: string | null;
  cards: Card[];
}
export type ColumnDraft = Omit<Column, 'cards'> & { cards: CardDraft[]; };
/**
 * `header` is the text before the first column heading. `null` when the file STARTS with one,
 * which is not the same as `''`, a file whose first line is empty.
 */
export type Plan = { header: string | null; columns: Column[]; };
/** The new order that `serializePlan` writes: only ids, for each column. */
export type ColumnOrder = { id: string; cards: { id: string; }[]; };

// The file cannot be read as a plan, and the message says why and what to do. A class of its
// own, so that the server can pass the message on to whoever asked (the error handler in
// index.ts).
export class PlanParseError extends Error {
  /** The text with its code, as it is in the answer (messages.ts). */
  readonly coded: Message;
  constructor(coded: Message) {
    super(coded.error);
    this.coded = coded;
    this.name = 'PlanParseError';
  }
}

// ── Card identity: `- **Id:**` ──
//
// The id of a card is STORED in PLAN.md and never changes. If it were derived from the title
// or the date it would change with them, and a free id could be given to another card, which a
// repeated write would then hit (server/stable-id-test.ts).
//
// The value is OPAQUE. New cards get a UUID, and older ones can have an id that was once
// derived and then stored (`2026-08-07:fix-bug`, `h:ideas`). No code reads the format, it is
// only compared.
//
// The Id line is identity and not content: it does NOT count as a field when a heading is told
// from a card (`hasContentMetadata`), or every heading with an id would become a card.
export { ID_KEY };

export function mintCardId() {
  return randomUUID();
}

// Does the card have fields BESIDES its id? This decides what is a heading. The check in
// patch-core.ts needs the list of names for its error, and leaves out ID_KEY by itself.
export function hasContentMetadata(metadata: Record<string, string> | null | undefined) {
  return Object.keys(metadata || {}).some(k => k !== ID_KEY);
}

// The stored id, or null. An empty `- **Id:**` line is no id.
export function storedCardId(card: { metadata?: Record<string, string>; } | null | undefined): string | null {
  const v = card && card.metadata ? card.metadata[ID_KEY] : undefined;
  return typeof v === 'string' && v !== '' ? v : null;
}

// The valid values are `VALID_*` in fields.ts. validateCard() warns about others.
const VALUE_WORD_PREFIX_RE = new RegExp(`^(${acceptedFieldValues('Value').join('|')})\\b`);
// Status emoji that do not belong in a title, since the board shows the value already. Others,
// as in "💡 Ideas", are fine.
const FORBIDDEN_TITLE_EMOJIS = /^\s*([🟡🔴🟢🟠⚪🔵🟣✅❗]|⚠\uFE0F?)/u;

// Passed on for the modules that import them from the parser.
export { columnDef, columnHeadingLine } from './columns.ts';

function parseMetadataLine(line: string) {
  // - **Name:** value. The regex is in fields.ts and shared with the translation, so that both
  // agree on what a field line is.
  const parts = splitFieldLine(line);
  if (!parts) return null;
  return { key: parts.rawKey.trim(), value: parts.rawValue.trim() };
}

// Looser than parseMetadataLine: any list mark. ONLY for finding lines that look like fields
// but are not read as such, `* **Planned:** …` (the wrong mark) and `- **planned:** …` (the
// wrong case). Without a warning the card has the right data in the file, and nobody sees that
// it is not used.
const LOOSE_METADATA_RE = /^\s*[-*+]\s+\*\*([^:*]+):\*\*\s*(?!\s)(.*)$/;

function isBlankLine(line: string) {
  return line.trim() === '';
}

function isHorizontalRule(line: string) {
  return /^---+\s*$/.test(line);
}

function isCardHeading(line: string) {
  // Both ### and #### are cards.
  return /^#{3,4}\s+\S/.test(line);
}

// ── The text of a card must never be read as structure ──
//
// The server writes a text on ONE line below the title. If it starts like structure it would be
// lost as text: `### x` would split the card in two, `## Review` would start a column, a second
// `## Doing` would make the whole file unreadable, `- **Type:** x` would become a field, and
// `---` would disappear.
//
// This asks the functions that recognize the lines when the file is read, and has no regex of
// its own. When the format gets a new kind of line, add its function HERE.
//
// Any field line counts, whatever its name. An ordinary list item (`- text`) does NOT: it is
// read as text. A line that would be read as a COMMENT counts, or a text could make one with an
// author and time that never were. So does a CHECKLIST ITEM: the text would become an item, and
// the card would have no text.
export function readsAsStructure(line: string): boolean {
  return isColumnHeading(line) || isCardHeading(line) || isHorizontalRule(line)
    || parseMetadataLine(line) !== null || parseCommentLine(line) !== null || parseItemLine(line) !== null;
}

// When writing: the first character becomes a numeric entity (`#` → `&#35;`, `-` → `&#45;`).
// HTML shows the same character, and no kind of line starts with `&`. Any other line is left
// alone, so an existing card does not change and nothing is encoded twice.
export function encodeStructuralStart(line: string): string {
  if (!readsAsStructure(line)) return line;
  const codePoint = line.codePointAt(0) as number;
  return `&#${codePoint};${line.slice(String.fromCodePoint(codePoint).length)}`;
}

// When reading: gives back what was written, so that everybody sees the text and not the entity.
//
// Decoded only when the result IS structure, that is exactly the lines that
// `encodeStructuralStart` writes. An entity that somebody wrote by hand stays: decoded it would
// be written back without encoding, and the card would change for no reason.
//
// The limit is that of Unicode: `String.fromCodePoint` throws above it, and a `&#9999999;` in
// the file would make all of it unreadable.
function decodeStructuralStart(line: string): string {
  const m = line.match(/^&#(\d{1,7});/);
  if (!m) return line;
  const codePoint = Number(m[1]);
  if (codePoint > 0x10FFFF) return line;
  const decoded = String.fromCodePoint(codePoint) + line.slice(m[0].length);
  return readsAsStructure(decoded) ? decoded : line;
}

// The order of the fields. `newCardRaw` writes a new card in this order, and
// `ensureMetadataInRaw` puts a NEW field in its place in it. Unknown names come last, in the
// order they had.
const META_ORDER = FIELD_ORDER;

function metaRank(key: string) {
  const i = META_ORDER.indexOf(key);
  return i === -1 ? META_ORDER.length : i;
}

// The only definition of what happens to line endings. Exported since index.ts works on the
// lines of the same text beside the parsed plan (`withPlan`): if only one of them normalized,
// their line numbers would not match, and a cut in the wrong place can duplicate the file.
//
// ONLY `\r\n`, never a lone `\r`. In the middle of a line it does not end the line, and
// splitting there would turn text into a new card or column. It is kept byte for byte. The
// price is that a file with only CR as line endings is one long line, and is shown as an empty
// board. It is still written back unchanged.
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

// Which lines of a card are inside an HTML comment. The only definition: reading and writing
// must agree. Otherwise a field can be written BEHIND a `<!--` that is never closed, where it
// is on disk but never read, and the answer says that it worked.
//
// A line that CONTAINS `<!--` opens the comment and is part of it. A line that contains `-->`
// closes it and is part of it too.
//
// `unclosed` = the comment was never closed in the block, so everything from its first line on
// is hidden.
export function commentMask(lines: string[]): { mask: boolean[]; unclosed: boolean; } {
  const mask = new Array(lines.length).fill(false);
  let inComment = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.includes('<!--')) inComment = true;
    mask[i] = inComment;
    if (trimmed.includes('-->')) inComment = false;
  }
  return { mask, unclosed: inComment };
}

// The mask for a WHOLE card, with `### Title` on line 0. The heading line is always outside
// comments: it is read before the body, so a `<!--` there is text in the title. Everybody must
// use this for a whole card. With `commentMask` directly, such a title would hide the card from
// the write path only, and a field could be written above the heading.
function cardCommentMask(lines: string[]) {
  if (!lines.length || !isCardHeading(lines[0])) return commentMask(lines);
  const { mask, unclosed } = commentMask(lines.slice(1));
  return { mask: [false, ...mask], unclosed };
}

// ── Which lines of a card are TEXT ──
//
// ONE definition of the kinds of lines, for everybody who asks "is there text here?": the
// parser (card or heading, `description` or `markdown`), card-raw.ts (which line is the text,
// where does an addition go) and column-ops.ts (may the column be deleted). With separate
// answers, text that one of them does not see is overwritten or deleted.
//
//   blank    an empty line
//   rule     `---`
//   comment  in an HTML comment, with no text outside it
//   field    `- **Name:**` with a name that the format knows
//   free     `- **Name:**` with any other name (`- **Files:** a.ts`)
//   note     a comment on the card (card-comments.ts), called `note` since `comment` is an
//            HTML comment. Below a column heading there is no card that it belongs to, so
//            `firstTextLine` counts it as text and it is not deleted with the column
//   text     everything else, also a line that it shares with an HTML comment
//            (`Fix it <!-- soon --> now`)
//
// A field line in an HTML comment is commented out. `inside[i]` says whether line i STARTS
// inside a comment: a line inserted there would be hidden.
//
// `lines` is a whole card with the heading line first, which is only ever `heading`.
export type RowKind = 'heading' | 'blank' | 'rule' | 'comment' | 'field' | 'free' | 'note' | 'text';
const KNOWN_KEYS = new Set([...META_ORDER, ID_KEY, LEGACY_VALUE_KEY]);

// The text of the line OUTSIDE HTML comments. `inside` = the line starts in one.
function outsideComment(line: string, inside: boolean): string {
  let rest = line;
  let out = '';
  if (inside) {
    const end = rest.indexOf('-->');
    if (end < 0) return '';
    rest = rest.slice(end + 3);
  }
  for (;;) {
    const start = rest.indexOf('<!--');
    if (start < 0) return out + rest;
    out += rest.slice(0, start);
    const end = rest.indexOf('-->', start + 4);
    if (end < 0) return out;
    rest = rest.slice(end + 3);
  }
}

export function rowKinds(lines: string[]): { kinds: RowKind[]; inside: boolean[]; } {
  const { mask } = cardCommentMask(lines);
  const kinds: RowKind[] = [];
  const inside: boolean[] = [];
  for (let i = 0; i < lines.length; i++) {
    // The rule of the mask: the comment is open after a masked line without `-->`.
    inside[i] = i > 0 && mask[i - 1] && !lines[i - 1].includes('-->');
    if (i === 0 && isCardHeading(lines[0])) { kinds[i] = 'heading'; continue; }
    if (mask[i]) {
      kinds[i] = outsideComment(lines[i], inside[i]).trim() === '' ? 'comment' : 'text';
      continue;
    }
    if (isBlankLine(lines[i])) { kinds[i] = 'blank'; continue; }
    if (isHorizontalRule(lines[i])) { kinds[i] = 'rule'; continue; }
    if (parseCommentLine(lines[i])) { kinds[i] = 'note'; continue; }
    const meta = parseMetadataLine(lines[i]);
    kinds[i] = meta ? (KNOWN_KEYS.has(meta.key) ? 'field' : 'free') : 'text';
  }
  return { kinds, inside };
}

// The lines of the body, as indexes in `lines`.
//   text     the lines with text. They decide whether a `###` is a card.
//   shown    text and free names: what is shown as the card's Markdown. The body is between the
//            first and the last of them. So a free name is shown, but does not make a card with
//            ONE line of text impossible to edit.
//   own      all lines of the body, except fields and comments on the card. These are the lines
//            of `markdown`.
//   items    the text lines that are checklist items. In a code block or an HTML comment such a
//            line is text.
//   prose    the other text lines.
//   oneLine  the body is at most ONE line of text and can be replaced. Items do not count: a card
//            with a checklist below its line is still one. Text AFTER an item belongs to the
//            list, and the body is then Markdown.
export interface BodyRows { text: number[]; shown: number[]; own: number[]; items: number[]; prose: number[]; oneLine: boolean; kinds: RowKind[]; inside: boolean[]; }
export function bodyRows(lines: string[]): BodyRows {
  const { kinds, inside } = rowKinds(lines);
  const text: number[] = [];
  const shown: number[] = [];
  kinds.forEach((kind, i) => {
    if (kind === 'text') text.push(i);
    if (kind === 'text' || kind === 'free') shown.push(i);
  });
  const own: number[] = [];
  for (let i = shown[0]; i <= shown[shown.length - 1]; i++) if (kinds[i] !== 'field' && kinds[i] !== 'note') own.push(i);
  // A fence in an HTML comment does not open a code block.
  const fenced = fenceMask(lines.map((line, i) => (kinds[i] === 'comment' ? '' : line)));
  const items: number[] = [];
  const prose: number[] = [];
  for (const i of text) (!fenced[i] && !inside[i] && parseItemLine(lines[i]) ? items : prose).push(i);
  const oneLine = prose.length === 0
    ? shown.length === items.length
    : prose.length === 1 && !inside[prose[0]] && (items.length === 0 || prose[0] < items[0]);
  return { text, shown, own, items, prose, oneLine, kinds, inside };
}

/** Where in `own` each item is. Both are in the order of the file. */
export function itemPlaces({ own, items }: Pick<BodyRows, 'own' | 'items'>): number[] {
  let at = 0;
  return items.map(i => {
    while (own[at] !== i) at++;
    return at;
  });
}

function buildCardFromBlock(block: { rawLines: string[]; bodyStart?: number; }, columnId: string, fileLineOffset = 0): CardDraft {
  // `(?!\s)` changes nothing in what matches. It stops a long run of spaces from being tried at
  // every length when the rest does not match.
  const headingMatch = block.rawLines[0].match(/^(#{3,4})\s+(?!\s)(.*)$/);
  // The `.` of the regex does not match a line ending, so a U+2028 or U+2029 in the heading,
  // which can come along when somebody pastes, gives null here. Say which line it is, instead
  // of a TypeError.
  if (!headingMatch) {
    const lineNumber = fileLineOffset + (block.bodyStart ?? 0) + 1;
    const shownLine = JSON.stringify(block.rawLines[0]);
    throw new PlanParseError(message('plan-heading-unreadable', { line: lineNumber, column: columnId, heading: shownLine }));
  }
  const level = headingMatch[1].length;
  const title = headingMatch[2].trim();

  // Field lines become English HERE, before anything is read from them. After this `raw` and
  // `metadata` only have English names, so no other code has to know the Swedish ones, and
  // `ensureMetadataInRaw` cannot put a `Type` line beside a `Typ` line. A line in an HTML
  // comment is not touched.
  const rawLines = translateFieldLines(block.rawLines);
  const bodyLines = rawLines.slice(1);
  const metadata: Record<string, string> = {};
  const { mask: commentLines, unclosed: unclosedComment } = commentMask(bodyLines);
  // Lines that LOOK like fields, for the warnings after the loop.
  const looseMetaLines = [];
  // When a name is on several lines the last one is READ, while `ensureMetadataInRaw` writes
  // the FIRST. That must not be silent.
  let idLines = 0;

  for (let li = 0; li < bodyLines.length; li++) {
    const line = bodyLines[li];
    if (commentLines[li]) continue;
    if (isBlankLine(line)) continue;
    if (isHorizontalRule(line)) continue;

    const meta = parseMetadataLine(line);
    const loose = line.match(LOOSE_METADATA_RE);
    if (loose) looseMetaLines.push({ key: loose[1].trim(), strict: meta !== null });
    if (meta) {
      if (meta.key === ID_KEY) idLines++;
      metadata[meta.key] = meta.value;
    }
  }

  // The Id line does not count, see hasContentMetadata.
  const hasMetadata = hasContentMetadata(metadata);
  const rows = bodyRows(rawLines);
  // Three versions of the body:
  //   - description: what the clients render as HTML, always sanitized.
  //   - rawDescription: what is in the file, for the warning about HTML that is not allowed.
  //   - markdown: the raw text, when `description` does not give it back (see `Card`).
  //
  // The server's own form is ONE line below the title. It is decoded BEFORE it is sanitized, so
  // that the decoded character is sanitized too. If the model writes back exactly the same
  // line, the text can be edited and `markdown` is null. A line that the sanitizing would
  // change (`Map<K,V>`, or a comment on the line) cannot be given back, so it becomes Markdown
  // instead of being overwritten. So does a line that STARTS inside a comment, since it has the
  // end of it.
  //
  // Everything else is Markdown: the raw text from the first to the last shown line, without
  // fields and comments on the card. `description` is then the same text sanitized, for a
  // preview.
  let description = '';
  let markdown: string | null = null;
  const only = rows.oneLine && rows.prose.length === 1 ? rawLines[rows.prose[0]].trim() : null;
  if (only !== null) description = sanitizeHtml(decodeStructuralStart(only)).trim();
  const body = rows.own.map(i => rawLines[i]);
  if (!rows.oneLine || (only !== null && encodeStructuralStart(description) !== only)) {
    markdown = body.join('\n');
    if (rows.text.length !== 1 || only === null) description = sanitizeHtml(markdown).trim();
  }
  // The text of an item is shown whole also with a tag that is not allowed (card-checklist.ts),
  // so there is nothing to warn about.
  const rawDescription = only ?? (rows.oneLine ? ''
    : rows.text.filter(i => !rows.inside[i] && !rawLines[i].includes('<!--')).map(i => rawLines[i].trim()).join(' '));
  const checklist = readChecklist(body, itemPlaces(rows), markdown !== null);

  // A `###` is a section heading only without text below it and without fields. Items are text,
  // an HTML comment is not. A `###` with comments on it is a card, since a heading cannot have
  // any.
  //
  // A `####` is ALWAYS a card, also with only a title. Otherwise short cards under a `###`
  // would become headings.
  const isHeaderCandidate = level === 3 && !hasMetadata && rows.text.length === 0 && !rows.kinds.includes('note');

  const card: CardDraft = {
    id: null, // set later
    columnId,
    headingLevel: level,
    title,
    description,
    rawDescription, // not sanitized, for the warning about HTML
    markdown,
    markdownKey: isHeaderCandidate ? null : textKey(body),
    checklist,
    comments: rawLines.flatMap((line, i) => (rows.kinds[i] === 'note' ? readComment(line) ?? [] : [])),
    metadata,
    // The old field Prioritet is read when Value is missing. Both this and `assigned` have the
    // ENGLISH word for every value that is known in either language, in any case, so that the
    // API and the clients only need one vocabulary. An unknown value stays, and validateCard
    // warns.
    priority: modelFieldValue('Value', metadata['Value'] || metadata[LEGACY_VALUE_KEY]),
    size: metadata['Size'] || null,
    type: metadata['Type'] || null,
    assigned: modelFieldValue('Assigned', metadata['Assigned']), // who IS TO do the card
    added: metadata['Added'] || null,
    planned: metadata['Planned'] || null,
    started: metadata['Started'] || null,
    done: metadata['Completed'] || null,
    isHeader: isHeaderCandidate,
    raw: rawLines.join('\n'),
    warnings: [],
    warningCodes: [],
  };
  // The warnings about the structure do not depend on whether this is a heading, unlike
  // validateCard. A comment that is never closed can hide the fields and turn a card into a
  // heading, which is when the warning is needed most.
  const warnings: Message[] = [
    ...structuralWarnings(unclosedComment, looseMetaLines),
    ...(idLines > 1 ? [message('warn-id-lines', { count: idLines })] : []),
    // Only the fields of the format: any other name on two lines is prose.
    ...duplicatedKeys(rawLines).filter(({ key }) => META_ORDER.includes(key) || key === LEGACY_VALUE_KEY).map(({ key, count }) => message(key === LEGACY_VALUE_KEY ? 'warn-old-field-lines' : 'warn-field-lines', { field: key, count })),
    ...(ID_KEY in metadata && metadata[ID_KEY] === '' ? [message('warn-id-empty')] : []),
    ...validateCard(card),
  ];
  for (const w of warnings) addWarning(card, w);
  return card;
}

// Returns the SAME array when no line changed.
function translateFieldLines(lines: string[]): string[] {
  const { mask } = cardCommentMask(lines);
  let out = lines;
  for (let i = 0; i < lines.length; i++) {
    if (mask[i]) continue;
    const translated = translateFieldLine(lines[i]);
    if (translated === lines[i]) continue;
    if (out === lines) out = lines.slice();
    out[i] = translated;
  }
  return out;
}

// The English word when the value is known, otherwise the value as it is. null for a field that
// is missing or empty.
function modelFieldValue(key: 'Value' | 'Assigned', raw: string | undefined): string | null {
  if (!raw) return null;
  return canonicalFieldValue(key, raw) ?? raw;
}

// The names that are on more than one `- **Name:**` line in a card (translated lines, the
// heading line first). EVERY name counts, also prose and Id.
//
// Reading takes the last line and `ensureMetadataInRaw` writes the first, so a change of such a
// field would not be seen. The parser warns, and patch-core.ts refuses the change.
export function duplicatedKeys(rawLines: string[]): { key: string; count: number; }[] {
  const { mask } = cardCommentMask(rawLines);
  const counts = new Map<string, number>();
  for (let i = 0; i < rawLines.length; i++) {
    if (mask[i]) continue;
    const meta = parseMetadataLine(rawLines[i]);
    if (!meta) continue;
    counts.set(meta.key, (counts.get(meta.key) || 0) + 1);
  }
  return [...counts].filter(([, count]) => count > 1).map(([key, count]) => ({ key, count }));
}

// The text and its code always go in together, since the client reads them at the same index.
function addWarning(card: CardDraft, { error, code, params }: Message) {
  card.warnings.push(error);
  card.warningCodes.push(params ? { code, params } : { code });
}

// Warnings about the STRUCTURE of the card. Never errors: the file must be written back byte
// for byte whatever is found here.
function structuralWarnings(unclosedComment: boolean, looseMetaLines: { key: string; strict: boolean; }[]): Message[] {
  const warnings: Message[] = [];
  if (unclosedComment) {
    // The texts are shown as PLAIN TEXT, so describe HTML marks in words.
    warnings.push(message('warn-comment-open'));
  }
  // Only NEAR MISSES: a name in the wrong case, or a known name with the wrong list mark. An
  // unknown name is prose, and a warning for each would make all warnings useless. Each
  // misspelling is reported once: two different ones of the same field are two errors.
  const seen = new Set();
  for (const { key, strict } of looseMetaLines) {
    // `exact` = spelled right in either language. A line with a Swedish name that is read never
    // gets here, since it has already been translated.
    const field = fieldKeyFor(key);
    if (!field) continue;
    if (strict && key === field.key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    // If the spelling is right, it is the list mark that is wrong.
    warnings.push(message(field.exact ? 'warn-field-bullet' : 'warn-field-spelling', { key, field: field.key }));
  }
  return warnings;
}

// Checks the values of a card. An empty list means that all is well. Headings have no fields.
function validateCard(card: CardDraft): Message[] {
  const warnings: Message[] = [];
  if (card.isHeader) return warnings;

  if (FORBIDDEN_TITLE_EMOJIS.test(card.title)) {
    warnings.push(message('warn-title-emoji'));
  }

  if (card.priority) {
    const norm = card.priority.toLowerCase().trim();
    // EXACTLY one of the words. A known value is already English in the model.
    if (!VALID_PRIORITIES.includes(norm)) {
      // Does it start with one of the words, in either language (`hög (see below)`)?
      const first = norm.match(VALUE_WORD_PREFIX_RE);
      const base = first ? canonicalFieldValue('Value', first[1]) : null;
      if (base) {
        warnings.push(message('warn-value-extra', { value: card.priority, word: base }));
      } else {
        warnings.push(message('warn-value', { value: card.priority, allowed: VALID_PRIORITIES.join(', ') }));
      }
    }
  }

  if (card.type) {
    const norm = card.type.toLowerCase().trim();
    if (!VALID_TYPES.includes(norm)) {
      warnings.push(message('warn-type', { value: card.type, allowed: VALID_TYPES.join(', ') }));
    }
  }

  if (card.assigned) {
    const norm = card.assigned.toLowerCase().trim();
    if (!VALID_ASSIGNED.includes(norm)) {
      warnings.push(message('warn-assigned', { value: card.assigned, allowed: VALID_ASSIGNED.join(', ') }));
    }
  }

  if (card.size) {
    const norm = card.size.toLowerCase().trim();
    if (!VALID_SIZES.includes(norm)) {
      warnings.push(message('warn-size', { value: card.size, allowed: VALID_SIZES.map(s => s.toUpperCase()).join(', ') }));
    }
  }

  // The same rule as in the write path. This warning is the only sign for a file edited by hand.
  if (card.planned) {
    if (!isValidPlannedDate(card.planned)) {
      warnings.push(message('warn-planned', { value: card.planned }));
    }
  }

  // On the text BEFORE it is sanitized, or whoever wrote it would not notice what the board
  // leaves out. Not for a text of several lines: it is shown as it is, and code such as
  // `Array<object>` is no error there.
  const descToValidate = card.rawDescription || card.description;
  if (descToValidate && !card.markdown?.includes('\n')) {
    const disallowed = findDisallowedTagsDetailed(descToValidate);
    if (disallowed.length > 0) {
      const detail = disallowed
        .map(d => `<${d.tag}> at "${d.snippet}"`)
        .join('; ');
      warnings.push(message('warn-html', { found: detail }));
    }
  }

  return warnings;
}

// Where does the tail of the column start in the lines of its last card? The tail is only blank
// lines, HTML comments and `---`. It belongs to the COLUMN and is always written last,
// whichever card happens to be last.
function findColumnTailStart(rawLines: string[]) {
  // The comments are found from the top, by the same definition as everywhere else. Going
  // backwards from a `-->`, a line such as `### Arrow --> here` would look like the end of a
  // comment.
  const { unclosed } = cardCommentMask(rawLines);

  // The heading line ALWAYS belongs to the card. It is never blank, `---` or a comment, so the
  // loop below stops there.

  // A comment that is never closed belongs to the card. As part of the tail it would stay in
  // the OLD column when the card is moved.
  //
  // `rowKinds` decides what is a comment. A line that also has text, `Fix it <!-- soon -->
  // now`, is text and belongs to the card.
  //
  // A comment is taken WHOLE or not at all: with text on any of its lines (`Tail <!-- a` … `b
  // -->`) all of it belongs to the card. Otherwise the card would keep `<!-- a` and the column
  // get `b -->`.
  const { kinds, inside } = rowKinds(rawLines);
  let i = rawLines.length;
  while (i > 0) {
    const last = i - 1;
    if (isBlankLine(rawLines[last]) || isHorizontalRule(rawLines[last])) { i--; continue; }
    if (kinds[last] !== 'comment' || unclosed) break;
    // Go back to the line where the comment starts.
    let start = last;
    while (inside[start]) start--;
    if (kinds.slice(start, last).some(kind => kind !== 'comment')) break;
    i = start;
  }
  return i;
}

// Splits a column into {preamble, cards, tail}. A card starts at ### or #### and goes on to the
// next one, with its blank lines and rules. Everything before the first card is the preamble.
// After the LAST card, a tail is separated (findColumnTailStart).
function splitColumnBody(bodyLines: string[]) {
  const cardStartIdxs = [];
  for (let i = 0; i < bodyLines.length; i++) {
    if (isCardHeading(bodyLines[i])) cardStartIdxs.push(i);
  }

  if (cardStartIdxs.length === 0) {
    return {
      preamble: bodyLines.length === 0 ? null : bodyLines.join('\n'),
      cardBlocks: [],
      tail: null
    };
  }

  const preambleLines = bodyLines.slice(0, cardStartIdxs[0]);
  const cardBlocks = [];
  for (let k = 0; k < cardStartIdxs.length; k++) {
    const start = cardStartIdxs[k];
    const end = k + 1 < cardStartIdxs.length ? cardStartIdxs[k + 1] : bodyLines.length;
    // `bodyStart` is only for the error in buildCardFromBlock, so that it can name the LINE.
    cardBlocks.push({ rawLines: bodyLines.slice(start, end), bodyStart: start });
  }

  let tail = null;
  const lastBlock = cardBlocks[cardBlocks.length - 1];
  let tailStart = findColumnTailStart(lastBlock.rawLines);
  // Blank lines first in the tail belong to the CARD. Otherwise a card that is moved loses the
  // blank line before the next one.
  while (tailStart < lastBlock.rawLines.length && isBlankLine(lastBlock.rawLines[tailStart])) {
    tailStart++;
  }
  if (tailStart < lastBlock.rawLines.length) {
    const tailLines = lastBlock.rawLines.slice(tailStart);
    // Only blank lines are no tail: they stay with the card.
    const hasRealTailContent = tailLines.some(l => l.trim() !== '');
    if (hasRealTailContent) {
      tail = tailLines.join('\n');
      lastBlock.rawLines = lastBlock.rawLines.slice(0, tailStart);
    }
  }

  return {
    preamble: preambleLines.length === 0 ? null : preambleLines.join('\n'),
    cardBlocks,
    tail
  };
}

// Is the line a column heading AS THE PARSER SEES IT? For those who find the lines themselves,
// beside the parsed plan (column-ops.ts, repair-ids.ts). Never use a regex there: if the two
// disagree, the line numbers do not match the columns, and a cut in the wrong place can
// duplicate the file.
export function isColumnHeadingLine(line: string): boolean {
  return isColumnHeading(line);
}

export function parsePlan(raw: string): Plan {
  // CRLF becomes LF, so the next write changes the line endings of the file. The other choice
  // would be not to read it at all, and nothing here writes CRLF.
  const text = normalizeLineEndings(raw);
  const lines = text.split('\n');

  // EVERY `## Something`, in the order of the file, also in a code block or an HTML comment.
  // With a mask over the whole file, a `<!--` that is never closed in one card would hide every
  // column after it. The write path cannot make such a line (`readsAsStructure`), and the
  // repair reports them.
  const colHeaderIdxs = [];
  for (let i = 0; i < lines.length; i++) {
    if (isColumnHeading(lines[i])) {
      colHeaderIdxs.push({ idx: i, def: resolveColumn(columnHeadingText(lines[i])) });
    }
  }

  // Two headings for the same column are an ERROR. serializePlan looks up the cards by the id
  // of the column, so both would be written with the cards of the FIRST, and those of the
  // second would be lost. The same for own columns: `## Ready` and `## 🎯 Ready` have the same
  // id.
  const firstLineOf = new Map();
  for (const ch of colHeaderIdxs) {
    const earlier = firstLineOf.get(ch.def.id);
    if (earlier !== undefined) {
      if (ch.def.custom) {
        throw new PlanParseError(message('plan-column-same-id', { first: earlier + 1, second: ch.idx + 1, id: ch.def.id, firstHeading: JSON.stringify(lines[earlier]), secondHeading: JSON.stringify(lines[ch.idx]) }));
      }
      throw new PlanParseError(message('plan-column-twice', { first: earlier + 1, second: ch.idx + 1, name: ch.def.name, firstHeading: JSON.stringify(lines[earlier]), secondHeading: JSON.stringify(lines[ch.idx]) }));
    }
    firstLineOf.set(ch.def.id, ch.idx);
  }

  const columns: ColumnDraft[] = [];

  if (colHeaderIdxs.length === 0) {
    // Normalized, like everything else that is written back.
    return { header: text, columns: [] };
  }

  // `null` when the file starts with a column heading: an empty string would be written as a
  // blank line.
  const header = colHeaderIdxs[0].idx === 0 ? null : lines.slice(0, colHeaderIdxs[0].idx).join('\n');

  for (let c = 0; c < colHeaderIdxs.length; c++) {
    const ch = colHeaderIdxs[c];
    const start = ch.idx;
    const end = c + 1 < colHeaderIdxs.length ? colHeaderIdxs[c + 1].idx : lines.length;
    const bodyLines = lines.slice(start + 1, end);

    const split = splitColumnBody(bodyLines);
    const cardBlocks = split.cardBlocks || [];
    // ch.idx is the line of the column heading, from 0. The body starts on the next.
    const cards = cardBlocks.map(b => buildCardFromBlock(b, ch.def.id, ch.idx + 1));

    columns.push({
      id: ch.def.id,
      emoji: ch.def.emoji,
      name: ch.def.name,
      writable: ch.def.writable,
      custom: ch.def.custom,
      headingLine: lines[start],
      preamble: split.preamble,
      tail: split.tail,
      cards
    });
  }

  // After all columns, since the ids must be unique in the whole file.
  assignStableCardIds(columns);

  return { header, columns };
}

// Gives every card and heading its id.
//
// A STORED id (`- **Id:**`) always wins and is reserved first, before any other is made.
// Otherwise a card written by hand further UP, whose derived id happens to be the same, would
// take it.
//
// A card WITHOUT a stored id gets a derived one:
//   - heading: `h:<title>`
//   - card with a date in Added: `<YYYY-MM-DD>:<title>`
//   - card without: `<column>:legacy:<index>:<title>`
// Collisions get a number: `…:fix-x`, `…:fix-x-2`. The counter skips every id that is taken.
//
// A REPEATED stored id is kept by the first card. The others get a number and a warning.
function assignStableCardIds(columns: ColumnDraft[]): asserts columns is Column[] {
  // Every id that is taken: the stored ones, and then each derived one.
  const reserved = new Set();
  for (const col of columns) {
    for (const card of col.cards) {
      const stored = storedCardId(card);
      if (stored !== null && !reserved.has(stored)) {
        reserved.add(stored);
        card.id = stored;
      }
    }
  }

  const seen = new Map(); // base id → count
  for (const col of columns) {
    col.cards.forEach((card, idx) => {
      if (card.id !== null) return;
      const base = baseStableId(card, col.id, idx);
      if (storedCardId(card) !== null) {
        addWarning(card, message('warn-id-duplicate', { id: base }));
      }
      let count = seen.get(base) || 0;
      let candidate;
      do {
        count++;
        candidate = count === 1 ? base : `${base}-${count}`;
      } while (reserved.has(candidate));
      seen.set(base, count);
      // A DERIVED id is taken too. Two bases can give the same id: the second card "Fix x" gets
      // `…:fix-x-2`, and so does the card "Fix x 2". With the same id, serializePlan would
      // write the text of one of them twice and lose the other.
      reserved.add(candidate);
      card.id = candidate;
    });
  }
}

// The stored id if there is one, otherwise the derived.
function baseStableId(card: CardDraft, columnId: string, index: number) {
  const stored = storedCardId(card);
  if (stored !== null) return stored;
  const titleSlug = slugifyTitle(card.title) || 'untitled';
  if (card.isHeader) return `h:${titleSlug}`;
  if (card.added) return `${card.added}:${titleSlug}`;
  return `${columnId}:legacy:${index}:${titleSlug}`;
}

export function slugifyTitle(title: string | null | undefined): string {
  if (!title) return '';
  return title
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '') // å → a and so on
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

// ── Writing ──

// The raw text of a NEW card: the heading line, the text on one line, the items of its
// checklist, the fields in order and a blank line. Never for an existing card: a change writes
// only its own lines (card-raw.ts), since the model does not have everything that is in the
// file.
export function newCardRaw(card: { headingLevel?: number; title: string; description?: string; items?: string[]; metadata?: Record<string, string>; }): string {
  const lines = [`${'#'.repeat(card.headingLevel || 3)} ${card.title}`];
  const description = (card.description || '').trim();
  // The text must never be read as structure, see `readsAsStructure`.
  if (description) lines.push(encodeStructuralStart(description));
  lines.push(...(card.items ?? []));

  const meta = card.metadata || {};
  const seenKeys = new Set();
  for (const key of META_ORDER) {
    if (key in meta) {
      lines.push(`- **${key}:** ${meta[key]}`);
      seenKeys.add(key);
    }
  }
  // Other names (Id), in the order they were given.
  for (const key of Object.keys(meta)) {
    if (seenKeys.has(key)) continue;
    lines.push(`- **${key}:** ${meta[key]}`);
  }

  // A blank line before the next card.
  lines.push('');
  return lines.join('\n');
}

export function ensureMetadataInRaw(rawCard: string, key: string, value: string): string {
  // Sets "- **Key:** value": replaces the value if the field is there, otherwise adds the line.
  //
  // Lines in an HTML comment are skipped everywhere: a field written there is never read again.
  // That is done here and not by the callers, since a caller that forgot it would not be
  // noticed.
  const lines = rawCard.split('\n');
  const { mask, unclosed } = cardCommentMask(lines);
  // Found in the same way as when the file is read. A stricter regex would miss `- **Type :**
  // bug` and add a second Type line. The spelling of the name is not changed.
  for (let i = 0; i < lines.length; i++) {
    if (mask[i]) continue;
    const parts = splitFieldLine(lines[i]);
    if (parts && parts.rawKey.trim() === key) {
      lines[i] = `${parts.prefix}${parts.rawKey}:** ${value}`;
      return lines.join('\n');
    }
  }
  // The field is not there. Put it before the first field that comes after it in META_ORDER,
  // otherwise after the last one. Only the new line is placed: the existing ones are never
  // sorted, since the rest of the card must stay byte for byte.
  const rank = metaRank(key);
  let lastMetaIdx = -1;
  let insertBefore = -1;
  for (let i = 0; i < lines.length; i++) {
    if (mask[i]) continue;
    const meta = parseMetadataLine(lines[i]);
    if (!meta) continue;
    lastMetaIdx = i;
    // An UNKNOWN name never decides the place. `metaRank` puts it last, so one early in the
    // card would look like a field that comes after ours, and the new field would end up above
    // everything.
    //
    // The Id line does: it comes after every field.
    const r = metaRank(meta.key);
    const isIdBarrier = meta.key === ID_KEY && rank < META_ORDER.length;
    if (insertBefore === -1 && (isIdBarrier || (r < META_ORDER.length && r > rank))) insertBefore = i;
  }
  if (insertBefore >= 0) {
    lines.splice(insertBefore, 0, `- **${key}:** ${value}`);
    return lines.join('\n');
  }
  if (lastMetaIdx >= 0) {
    lines.splice(lastMetaIdx + 1, 0, `- **${key}:** ${value}`);
    return lines.join('\n');
  }
  // No fields: put it after the text, before the blank lines at the end.
  let end = lines.length;
  // A comment that is never closed hides everything to the end. Go back past it first.
  if (unclosed) {
    while (end > 0 && mask[end - 1]) end--;
  }
  // Comments on the card come last, after the fields. So before them, unless there is text
  // below them.
  const { kinds } = rowKinds(lines);
  const thread = kinds.indexOf('note');
  if (thread > 0 && !kinds.includes('text', thread)) end = thread;
  while (end > 0 && lines[end - 1].trim() === '') end--;
  const head = lines.slice(0, end);
  const tail = lines.slice(end);
  head.push(`- **${key}:** ${value}`);
  return [...head, ...tail].join('\n');
}

export function removeMetadataInRaw(rawCard: string, key: string): string {
  const lines = rawCard.split('\n');
  // The same mask as in ensureMetadataInRaw: a field in an HTML comment is commented out, and
  // is not removed.
  const { mask } = cardCommentMask(lines);
  const filtered = lines.filter((l, i) => mask[i] || parseMetadataLine(l)?.key !== key);
  return filtered.join('\n');
}

// Sets the dates when a card has changed column. originalColumnId is where it was when the file
// was read.
function applyMoveSideEffects(card: Card, originalColumnId: string, newColumnId: string): Card {
  if (originalColumnId === newColumnId) return card;
  // A heading gets no fields: it would be read as a card the next time.
  if (card.isHeader) {
    return { ...card, columnId: newColumnId };
  }
  let raw = card.raw;
  const today = localDateString();

  if (newColumnId === 'doing' && !card.metadata['Started']) {
    raw = ensureMetadataInRaw(raw, 'Started', today);
  }
  if (newColumnId === 'done' && !card.metadata['Completed']) {
    raw = ensureMetadataInRaw(raw, 'Completed', today);
  }
  if (originalColumnId === 'done' && newColumnId !== 'done') {
    raw = removeMetadataInRaw(raw, 'Completed');
  }
  return { ...card, raw, columnId: newColumnId };
}

// Writes the plan with the cards in the order of `newColumnsState`. A card that is not in it is
// left out: that is how a card is deleted. A column that is not in it keeps its cards.
export function serializePlan(originalParsed: Plan, newColumnsState: ColumnOrder[]): string {
  const cardNewCol = new Map();
  for (const col of newColumnsState) {
    for (const card of col.cards) {
      cardNewCol.set(card.id, col.id);
    }
  }
  const originalCardMap = new Map();
  for (const col of originalParsed.columns) {
    for (const card of col.cards) {
      originalCardMap.set(card.id, { ...card, originalColumnId: col.id });
    }
  }

  // Everything around the cards is written back UNCHANGED.
  const parts = [originalParsed.header];

  for (const origCol of originalParsed.columns) {
    parts.push(origCol.headingLine);
    if (origCol.preamble !== null && origCol.preamble !== undefined) {
      parts.push(origCol.preamble);
    }
    const newCol = newColumnsState.find(c => c.id === origCol.id);
    const orderedCards = newCol ? newCol.cards : origCol.cards;
    const cardChunks = [];
    // A `####` card belongs under a `###` heading. One that is MOVED to a place without a
    // heading above it becomes `###`. A card that stays is never changed.
    let sectionSeen = false;
    for (const c of orderedCards) {
      const orig = originalCardMap.get(c.id);
      if (!orig) continue;
      let updated = applyMoveSideEffects(orig, orig.originalColumnId, origCol.id);

      const moved = orig.originalColumnId !== origCol.id;
      if (moved && updated.headingLevel === 4 && !sectionSeen) {
        updated = {
          ...updated,
          raw: updated.raw.replace(/^####(\s)/, '###$1'),
          headingLevel: 3
        };
      }

      if (updated.headingLevel === 3 && updated.isHeader) {
        sectionSeen = true;
      }

      cardChunks.push(updated.raw);
    }
    if (cardChunks.length) {
      parts.push(cardChunks.join('\n'));
    }
    // Always last in the column, see findColumnTailStart.
    if (origCol.tail !== null && origCol.tail !== undefined) {
      parts.push(origCol.tail);
    }
  }

  let out = parts.filter(p => p !== null && p !== undefined).join('\n');
  if (!out.endsWith('\n')) out += '\n';
  return out;
}

export const __testing__ = {
  parseMetadataLine,
  slugifyTitle,
  isCardHeading,
  isColumnHeading,
  detectColumn: columnsTesting.detectColumn,
  ensureMetadataInRaw,
  COLUMN_DEFS: columnsTesting.COLUMN_DEFS
};

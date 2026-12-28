// Rules for where cards go and what is archived, as pure functions. Shared with the CLI.

// Only a type: parser.ts imports this file, and a real import would be a cycle.
import type { Card } from './parser.ts';

import { TOP_INSERT_COLUMNS, DUE_EXCLUDED_COLUMNS, normalizeColumnId } from './columns.ts';
import { message } from './messages.ts';
import type { Message } from './messages.ts';
export { TOP_INSERT_COLUMNS, DUE_EXCLUDED_COLUMNS, TOGGLABLE_COLUMNS, normalizeColumnId } from './columns.ts';

// How many cards Done keeps before the oldest are archived, unless the user has chosen
// another number (`doneKeep` in ui-state.ts).
export const DONE_ARCHIVE_LIMIT = 10;
export const DONE_KEEP_CHOICES: readonly number[] = [5, 10, 20, 50];

// Anything but one of the choices gives the default, so a broken settings file can never
// archive more than the choices allow.
export function normalizeDoneKeep(value: unknown): number {
  return typeof value === 'number' && DONE_KEEP_CHOICES.includes(value) ? value : DONE_ARCHIVE_LIMIT;
}

// The check in PUT /api/ui-state. An invalid value is refused, not corrected silently.
export function doneKeepError(patch: Record<string, unknown>): Message | null {
  if (!Object.prototype.hasOwnProperty.call(patch, 'doneKeep')) return null;
  const v = patch.doneKeep;
  if (typeof v === 'number' && DONE_KEEP_CHOICES.includes(v)) return null;
  return message('done-keep-invalid', { choices: DONE_KEEP_CHOICES.join(', '), value: String(JSON.stringify(v)) });
}

// The values as they are STORED. Input in Swedish is accepted through
// `canonicalFieldValue`. The error messages must name every valid value.
export { VALID_TYPES, VALID_PRIORITIES, VALID_SIZES, VALID_ASSIGNED } from './fields.ts';

// Status emoji that a title may not have. The board shows the status in other ways, so
// every title is cleaned before it is written.
const STATUS_EMOJI_RE = /🔴|🟡|🟢|🟠|🔵|🟣|⚪|⚠️|✅|❗/g;

// The result can be an empty string, so check for an empty title AFTER this.
export function stripStatusEmojiFromTitle(title: string): string;
export function stripStatusEmojiFromTitle(title: any): any;
export function stripStatusEmojiFromTitle(title: unknown) {
  if (typeof title !== 'string') return title;
  return title.replace(STATUS_EMOJI_RE, '').replace(/\s+/g, ' ').trim();
}

// Not exported on purpose: it only checks the digits, so `2026-02-30` passes. Use
// `isValidPlannedDate`.
const PLANNED_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// The digits AND the calendar. `new Date(y, m-1, d)` silently rolls over (2026-02-30
// becomes March 2), so the parts must come back unchanged. The years 0-99 become 19xx,
// and are refused by that.
//
// Any two of the comparisons are enough, since a date that rolls over always changes at
// least two parts. A test can therefore never show that one of them is needed.
export function isValidPlannedDate(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const m = PLANNED_DATE_RE.exec(value.trim());
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(year, month - 1, day);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day;
}

// ── Cards that are due ──
//
// The server only says WHICH cards are due. What to do about it is up to the reader.

// Today in LOCAL time. `toISOString()` is UTC, and gives the wrong day around midnight.
export function localDateString(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Date and time in local time, for a comment. The fields of a card are dates and use
// `localDateString`.
export function localMinuteString(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${localDateString(d)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Due = the date is today or has passed. Dates in this format sort as text, which avoids
// `new Date('2026-08-05')`, read as midnight UTC.
//
// A missing or invalid date is never due. The write path refuses invalid ones, but the
// file can be edited by hand.
export function isDue(planned: unknown, today: string = localDateString()): boolean {
  if (typeof planned !== 'string' || !isValidPlannedDate(planned)) return false;
  return planned.trim() <= today;
}

// All cards that are due, except in DUE_EXCLUDED_COLUMNS. Never a heading.
/** Takes both the parser's columns and those of the API, so only the fields it reads. */
export function dueCards(columns: { id: string; cards?: Pick<Card, 'id' | 'isHeader' | 'planned' | 'title'>[]; }[] | null | undefined, today: string = localDateString()): { id: string; column: string; planned: string; title: string; }[] {
  const out = [];
  for (const col of columns || []) {
    if (DUE_EXCLUDED_COLUMNS.has(col.id)) continue;
    for (const card of col.cards || []) {
      if (card.isHeader) continue;
      if (typeof card.planned === 'string' && isDue(card.planned, today)) {
        out.push({ id: card.id, column: col.id, planned: card.planned.trim(), title: card.title });
      }
    }
  }
  return out;
}

// ── PUT /api/board: the layout is checked before it is written ──
//
// The layout is the client's picture of the whole board. `serializePlan` writes the cards
// in that order and skips what it does not know: a card that is not in the layout is how a
// card is deleted. An unknown column or a missing card would therefore remove cards from
// the file, and a card that is there twice would be duplicated.
//
// So every card in the file must be there EXACTLY once, and every column in the layout
// must be in the file, at most once.
//
// A column that the layout does not mention is left alone, and its cards count as still
// being there. A client that sends fewer columns must neither lose cards nor be refused. A
// card moved to or from such a column is caught by the same count: it is there twice, or
// nowhere.
//
// The result has the old column ids translated, and is what the route writes.
export type BoardLayout = { id: string; cards: { id: string; }[]; }[];
export function checkBoardLayout(
  fileColumns: { id: string; cards: { id: string; title: string; }[]; }[],
  columns: unknown,
): { ok: true; layout: BoardLayout; } | { ok: false; error: string; } {
  const fail = (reason: string | Message) => ({ ok: false as const, ...(typeof reason === 'string' ? { error: reason } : reason) });
  if (!Array.isArray(columns)) return fail('columns must be a list');

  const fileIds = new Set(fileColumns.map(c => c.id));
  const listed = new Set<string>();
  const layout: BoardLayout = [];
  for (let i = 0; i < columns.length; i++) {
    const col: unknown = columns[i];
    if (!isRecord(col) || typeof col.id !== 'string' || !Array.isArray(col.cards)) {
      return fail(`columns[${i}] must be { id, cards: [{ id }] }. Nothing was saved`);
    }
    const id = normalizeColumnId(col.id);
    if (!fileIds.has(id)) {
      return fail(message('layout-column-unknown', { column: col.id, columns: [...fileIds].join(', ') }));
    }
    if (listed.has(id)) return fail(`the column "${id}" is in the layout twice. Nothing was saved`);
    listed.add(id);
    const cards: { id: string; }[] = [];
    for (const card of col.cards as unknown[]) {
      if (!isRecord(card) || typeof card.id !== 'string') {
        return fail(`columns[${i}].cards must be a list of { id }. Nothing was saved`);
      }
      cards.push({ id: card.id });
    }
    layout.push({ id, cards });
  }

  // How many times each card is there after the write: in the columns of the layout, and
  // where it was in the columns that the layout does not mention.
  const count = new Map<string, number>();
  const place = (cardId: string) => count.set(cardId, (count.get(cardId) || 0) + 1);
  for (const col of layout) for (const card of col.cards) place(card.id);
  for (const col of fileColumns) {
    if (!listed.has(col.id)) for (const card of col.cards) place(card.id);
  }
  const fileCards = fileColumns.flatMap(c => c.cards);
  const known = new Set(fileCards.map(c => c.id));
  for (const cardId of count.keys()) {
    if (!known.has(cardId)) return fail(message('card-unknown', { id: cardId }));
  }
  for (const card of fileCards) {
    const n = count.get(card.id) || 0;
    if (n === 0) {
      return fail(message('layout-card-missing', { title: card.title, id: card.id }));
    }
    if (n > 1) {
      return fail(message('layout-card-twice', { title: card.title, id: card.id, count: n }));
    }
  }
  return { ok: true, layout };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

// Where a new or moved card goes when the caller did not say. The server decides, so that
// no caller has to remember a flag:
//
//   - TOP_INSERT_COLUMNS: first. Done is archived from the bottom, so the OLDEST card goes
//     and not the one that was just added.
//   - all others, own columns too: before the first section heading, or last. Backlog is a
//     queue in the user's order.
export function defaultInsertPos(columnId: string, cards: { isHeader: boolean; }[]): number {
  if (TOP_INSERT_COLUMNS.has(columnId)) return 0;
  const firstHeaderIdx = cards.findIndex(c => c.isHeader);
  return firstHeaderIdx >= 0 ? firstHeaderIdx : cards.length;
}

// Where `wahss add` puts a card when no column was given. `top` means first in the column,
// otherwise defaultInsertPos decides. Bugs and tasks go first so that they are seen, a
// story goes last in the queue. Anything else, such as an unfinished idea for Discovery or
// an urgent bug for Doing, is the caller's choice.
export function defaultAddPlacement(type: unknown, _hasDiscovery?: unknown): { column: string; top: boolean; } {
  switch (type) {
    case 'bug':
    case 'task':
      return { column: 'backlog', top: true };
    case 'story':
    default:
      return { column: 'backlog', top: false };
  }
}

// The column for a card when the caller did not choose: the wanted one if the file has it,
// otherwise the FIRST column, since a file can have only own columns. A file without
// columns gives the wanted one back, and the caller says that it does not exist.
export function defaultTargetColumn(wanted: string, fileColumnIds: string[]): string {
  if (fileColumnIds.includes(wanted) || fileColumnIds.length === 0) return wanted;
  return fileColumnIds[0];
}

// ── Placing in a section (`--section "Title"`) ──
//
// The caller says what it MEANS and the server counts. A number (`--position N`) is
// shifted by every move before it.

// Any case and any amount of space. Emoji stay, since they are part of the name of a
// heading.
function normalizeSectionTitle(title: unknown) {
  return String(title || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

// For the error when the section is not found, so that the caller sees what there is.
export function listSectionTitles(cards: { isHeader: boolean; title: string; }[] | null | undefined): string[] {
  return (cards || []).filter(c => c.isHeader).map(c => c.title);
}

// LAST in the section, since a section is a queue like Backlog. null when there is no
// such heading.
export function sectionInsertPos(cards: { isHeader: boolean; title: string; }[], sectionTitle: unknown): number | null {
  const want = normalizeSectionTitle(sectionTitle);
  if (!want) return null;
  const start = (cards || []).findIndex(c => c.isHeader && normalizeSectionTitle(c.title) === want);
  if (start < 0) return null;
  let i = start + 1;
  while (i < cards.length && !cards[i].isHeader) i++;
  return i;
}

// The new order when a card moves within its column. The index counts in the list WITHOUT
// the card, otherwise "move to last" ends up one place wrong.
export function reorderWithinColumn(cardIds: string[], cardId: string, position: number): string[] {
  const remaining = cardIds.filter(id => id !== cardId);
  const idx = Math.max(0, Math.min(position, remaining.length));
  remaining.splice(idx, 0, cardId);
  return remaining;
}

// Everything below the limit. With the newest first that is the oldest cards.
export function cardsToArchive<T>(doneCards: T[], limit = DONE_ARCHIVE_LIMIT): T[] {
  return doneCards.slice(limit);
}

// The same, but never the cards that were just written: with an explicit position a new
// card can be last in a full Done. They are removed BEFORE the limit is counted, so that
// they do not take the place of others either. A batch protects ALL cards it touched.
export function cardsToArchiveProtected<T extends { id: string }>(doneCards: T[], protectedCardId: string | Set<string> | string[] | null | undefined, limit = DONE_ARCHIVE_LIMIT): T[] {
  const protectedSet = protectedCardId instanceof Set ? protectedCardId
    : Array.isArray(protectedCardId) ? new Set(protectedCardId)
      : protectedCardId ? new Set([protectedCardId]) : null;
  const candidates = protectedSet
    ? doneCards.filter(c => !protectedSet.has(c.id))
    : doneCards;
  return cardsToArchive(candidates, limit);
}

// The months (`##`) and the titles of the cards (`###`, `####`) in the archive, for a list.
export function parseArchiveHeadings(md: string | null | undefined): { type: 'section' | 'card'; text: string; }[] {
  const out: { type: 'section' | 'card'; text: string; }[] = [];
  // `\r\n` too: with the `\r` left no heading matches, and the list was empty.
  for (const line of (md || '').split(/\r?\n/)) {
    const sec = line.match(/^##\s+(?:(?!\s)|(?=.$))(.+)$/);
    if (sec) { out.push({ type: 'section', text: sec[1].trim() }); continue; }
    const card = line.match(/^#{3,4}\s+(?:(?!\s)|(?=.$))(.+)$/);
    if (card) out.push({ type: 'card', text: card[1].trim() });
  }
  return out;
}

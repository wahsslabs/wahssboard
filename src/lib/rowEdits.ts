// The texts in the panel's row fields: a new or changed comment, a new or changed checklist
// item. Each text is an entry of its own.
//
// The `slot` is the field the text belongs to: a new row, or the key of an existing one. An
// entry whose id IS the slot is a field that the user writes in. When it is sent the text
// moves to an id of its own and the field is empty at once, so a slot never holds two
// texts. That a text is on its way is not stored but read from the queue
// (pendingSaves.pendingTexts).
//
// An entry goes away in two ways: its write landed (cardSave.ts), or the user threw it
// away. A text that neither has a field nor is on its way is shown in a box (`looseTexts`,
// LooseTexts.tsx).
import type { ItemChange } from './pendingSaves.ts';
import { findRejectableTags, linksToText, sanitizeHtml } from '../../server/html-sanitize.ts';

export type Kind = 'comment' | 'item';
export type Slot = string; // 'comment:new' | 'item:new' | `comment:${key}` | `item:${key}`
// `from` is the text of the row when the change began. Only a change has it.
export type RowEntry = { slot: Slot; text: string; from?: string };
export type Rows = Record<string, RowEntry>;

export const slotKind = (slot: Slot): Kind => (slot.startsWith('comment:') ? 'comment' : 'item');
// The key of the row, or null for a new row.
export const slotKey = (slot: Slot): string | null => (slot.endsWith(':new') ? null : slot.slice(slot.indexOf(':') + 1));

export const drop = (rows: Rows, id: string): Rows => (id in rows ? Object.fromEntries(Object.entries(rows).filter(([i]) => i !== id)) : rows);
// An emptied field for a NEW row is no entry. A field that changes a row stays open also
// when it is empty, until the user saves or leaves it.
export function write(rows: Rows, id: string, text: string): Rows {
  const e = rows[id] ?? { slot: id, text: '' };
  if (id === 'comment:new' || id === 'item:new') { if (text === '') return drop(rows, id); }
  return { ...rows, [id]: { ...e, text } };
}
// The change starts from the text of the row as it is now. A field that is already open is
// left alone.
export const open = (rows: Rows, slot: Slot, from: string): Rows => (rows[slot] ? rows : { ...rows, [slot]: { slot, text: from, from } });
// The text is sent to `slot` (its own place, or a new row) under a new id.
export function send(rows: Rows, id: string, sentId: string, slot: Slot): Rows {
  const e = rows[id];
  if (!e) return rows;
  return { ...drop(rows, id), [sentId]: { slot, text: e.text, ...(e.from !== undefined && slotKey(slot) !== null && { from: e.from }) } };
}
let sentCount = 0;
export const newTextId = (): string => `sent:${Date.now().toString(36)}-${++sentCount}-${Math.random().toString(36).slice(2, 8)}`;

// One line in the file.
export const oneLine = (text: string) => text.trim().replace(/\r?\n/g, '<br>');
export function toChange(slot: Slot, text: string): ItemChange {
  const key = slotKey(slot);
  if (slotKind(slot) === 'comment') return { ...(key !== null && { commentKey: key }), comment: oneLine(text) };
  return { ...(key !== null && { itemKey: key }), item: text.trim() };
}

type Row = { key: string; pending?: boolean; text?: string };
export type RowCard = { comments?: ReadonlyArray<Row> | null; checklist?: ReadonlyArray<Row> | null } | null | undefined;
// The row that a slot points at, as the card shows it now. A locked row has `pending`.
export function rowOf(slot: Slot, card: RowCard): Row | undefined {
  const list = slotKind(slot) === 'comment' ? card?.comments : card?.checklist;
  return Array.isArray(list) ? list.find(r => r.key === slotKey(slot)) : undefined;
}
// Can the text be sent now: a new row, or one that exists and is not locked.
export function sendable(slot: Slot, card: RowCard): boolean {
  const row = rowOf(slot, card);
  return slotKey(slot) === null || (!!row && !row.pending);
}

// Whether the file already has the same text in a row of its own. A write can land without
// its answer: the page is reloaded in between, or the connection breaks. The text is then
// both in the file and stored here. But it can also be another row with the same text, so
// the text is never dropped: the box tells it, and the user decides.
//
// The text is compared as the server writes and shows it, with the same functions. One that
// the server refuses has not been saved.
const listOf = (slot: Slot, card: RowCard) => (slotKind(slot) === 'comment' ? card?.comments : card?.checklist) ?? [];
export function inFile(slot: Slot, text: string, card: RowCard): boolean {
  const sent = linksToText(text.trim());
  if (sent === '' || findRejectableTags(sent).length > 0) return false;
  const shown = sanitizeHtml(sent);
  return listOf(slot, card).some(r => !r.pending && r.text === shown);
}

// Unsaved: every text that is not on its way. A field that was opened but not changed does
// not count.
const isUnsent = (id: string, e: RowEntry, onWay: ReadonlySet<string>) => !onWay.has(id)
  && (id !== e.slot || (e.from !== undefined ? e.text !== e.from : e.text.trim() !== ''));
export const hasUnsent = (rows: Rows, onWay: ReadonlySet<string>): boolean => Object.entries(rows).some(([id, e]) => isUnsent(id, e, onWay));
// What is left when the user throws away what is unsaved.
export const onlyOnWay = (rows: Rows, onWay: ReadonlySet<string>): Rows => Object.fromEntries(Object.entries(rows).filter(([id]) => onWay.has(id)));

// What is left when a card has been archived or deleted: everything except what looked the
// same when the user said yes (`seen`). Both text and id are compared, since a field keeps
// its id when a new text is written in it.
export const onlyUnseen = (rows: Rows, seen: Rows): Rows => Object.fromEntries(Object.entries(rows).filter(([id, e]) => seen[id]?.text !== e.text));

// Unsaved texts without a field. `fields` is the kinds whose fields are shown and can be
// written in. `why`: the write failed or the page was reloaded (`unsaved`), the row is gone
// (`rowGone`), or the card has become a Markdown card (`markdown`). `to` is where the text
// can be sent, or null when it can only be thrown away. `same`: the text would be a new row,
// and the card already has one with it, see `inFile`. A change of a row that is still there
// has not landed: the row would have a new key.
export type LooseText = RowEntry & { id: string; why: 'unsaved' | 'rowGone' | 'markdown'; to: Slot | null; same: boolean };
export function looseTexts(rows: Rows, onWay: ReadonlySet<string>, card: RowCard, { fields, markdown = false, gone = false }: { fields: ReadonlyArray<Kind>; markdown?: boolean; gone?: boolean }): LooseText[] {
  return Object.entries(rows).flatMap(([id, e]) => {
    if (!isUnsent(id, e, onWay)) return [];
    const kind = slotKind(e.slot), shown = fields.includes(kind);
    const rowGone = slotKey(e.slot) !== null && !rowOf(e.slot, card);
    if (id === e.slot && shown && !rowGone) return [];
    return [{
      ...e, id,
      why: kind === 'item' && markdown ? 'markdown' : id === e.slot && rowGone ? 'rowGone' : 'unsaved',
      to: !shown || gone ? null : rowGone ? `${kind}:new` : e.slot,
      same: (slotKey(e.slot) === null || rowGone) && inFile(e.slot, e.text, card),
    }];
  });
}

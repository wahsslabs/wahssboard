// The groups in the move menu (MoveMenu.tsx): one per column that can be written to, with
// the places to choose there. The menu has two steps, first the column and then the place,
// and skips the second when there is nothing to choose (`menuStep`).
//
// The places of a section come from `computeSectionMoveDestinations`
// (server/section-move.ts). Only the rule for a column without other headings is added
// here.
import { computeSectionMoveDestinations } from '../../server/section-move.ts';
import { t, tn } from './i18n.ts';
import type { SectionCard, SectionSlot } from '../../server/section-move.ts';

// A column from GET /api/board.
type MoveColumn = { id: string; name: string; writable: boolean; cards: SectionCard[]; [k: string]: any };
export type CardSlot = { columnId: string; kind: string; headerId?: string; headerTitle?: string };
export type MoveGroup<S> = { columnId: string; columnName: string; isSource: boolean; slots: S[] };

// The same list that the destinations were counted in.
function cardsWithoutSection(cards: SectionCard[], srcHeaderId: string): SectionCard[] {
  const start = cards.findIndex(c => c.id === srcHeaderId);
  if (start < 0) return cards;
  let end = cards.length;
  for (let i = start + 1; i < cards.length; i++) {
    if (cards[i].isHeader) { end = i; break; }
  }
  return cards.filter((_, i) => i < start || i >= end);
}

export function buildSectionMoveLayout(columns: MoveColumn[] | null | undefined, srcHeaderId: string): MoveGroup<SectionSlot>[] {
  if (!columns) return [];
  if (!columns.some(c => c.cards.some(k => k.id === srcHeaderId))) return [];
  const destinations = computeSectionMoveDestinations(columns, srcHeaderId);

  const layout: MoveGroup<SectionSlot>[] = [];
  for (const col of columns) {
    if (!col.writable) continue;
    const isSource = col.cards.some(c => c.id === srcHeaderId);
    let slots = destinations.filter(d => d.columnId === col.id);
    // A column without other headings has no sections to choose between: the section goes
    // last, under the loose cards. If it is already last, only the top is left. That place
    // concerns the loose cards and is never chosen with a single press (`menuStep`).
    const hasHeaders = cardsWithoutSection(col.cards, srcHeaderId).some(c => c.isHeader);
    if (!hasHeaders) {
      const last = slots.find(s => s.labelKind === 'last');
      if (last) slots = [last];
    }
    layout.push({ columnId: col.id, columnName: col.name, isSource, slots });
  }
  return layout;
}

// What step 1 does with a group:
//   'disabled' there is nowhere to move
//   'direct'   one place, with no loose cards below it: one press moves
//   'choose'   step 2 shows the places
// The place above loose cards (`adopts > 0`) always goes through step 2, where the row says what
// happens to them.
export function menuStep(group: { slots: Array<SectionSlot | CardSlot> }): 'disabled' | 'direct' | 'choose' {
  if (group.slots.length === 0) return 'disabled';
  // A place for a card has no `adopts`.
  if (group.slots.length === 1 && !(group.slots[0] as { adopts?: number }).adopts) return 'direct';
  return 'choose';
}

// The top says what happens to the loose cards there. A heading without cards takes them, and a
// section with cards asks for a heading for them first (lib/looseCards.ts).
export function sectionSlotLabel(slot: { labelKind: string; adopts?: number; insertBeforeTitle?: string | null }, hasCards = false): string {
  switch (slot.labelKind) {
    case 'first': return slot.adopts! > 0 ? tn(hasCards ? 'move.topNaming' : 'move.topTaking', slot.adopts!) : t('move.top');
    case 'beforeFirst': return t('move.before', { title: slot.insertBeforeTitle || '' });
    case 'after': return t('move.after', { title: slot.insertBeforeTitle || '' });
    default: return t('move.bottom');
  }
}

// The heading that the cards under a heading end up under when it is deleted, or null: then they
// are at the top without one.
export function headingAbove(columns: MoveColumn[], headerId: string): string | null {
  const cards = columns.find(c => c.cards.some(k => k.id === headerId))?.cards ?? [];
  return cards.slice(0, cards.findIndex(k => k.id === headerId)).findLast(k => k.isHeader)?.title ?? null;
}

// ── Moving a card ── The same menu and groups as for a section, with other places:
//   { columnId, kind: 'top' }
//   { columnId, kind: 'under', headerId, headerTitle }  last in that section
//   { columnId, kind: 'bottom' }  only in a column with cards but no headings
// An empty column has only the top, so one press moves. The place where the card already is
// is left out. The places are symbolic: the position is counted on a fresh board when the
// user chooses (`cardMovePosition`), so a move in another tab never gives the wrong place,
// only "the place is gone".

// The index in the column's cards WITHOUT the card, as `position` in PATCH /api/cards. Null
// when the column cannot be written to or the place is gone.
export function cardMovePosition(columns: MoveColumn[] | null | undefined, cardId: string, dest: CardSlot | null | undefined): number | null {
  if (!columns || !dest) return null;
  const col = columns.find(c => c.id === dest.columnId);
  if (!col || !col.writable) return null;
  const cards = col.cards.filter(c => c.id !== cardId);
  if (dest.kind === 'top') return 0;
  if (dest.kind === 'bottom') return cards.length;
  if (dest.kind === 'under') {
    const i = cards.findIndex(c => c.id === dest.headerId && c.isHeader);
    if (i < 0) return null;
    for (let j = i + 1; j < cards.length; j++) {
      if (cards[j].isHeader) return j;
    }
    return cards.length;
  }
  return null;
}

export function buildCardMoveLayout(columns: MoveColumn[] | null | undefined, cardId: string): MoveGroup<CardSlot>[] {
  if (!columns) return [];
  const src = columns.find(c => c.cards.some(k => k.id === cardId));
  if (!src) return [];
  const srcIdx = src.cards.findIndex(k => k.id === cardId);
  const layout: MoveGroup<CardSlot>[] = [];
  for (const col of columns) {
    if (!col.writable) continue;
    const isSource = col.id === src.id;
    const cards = col.cards.filter(c => c.id !== cardId);
    const headers = cards.filter(c => c.isHeader);
    const candidates: CardSlot[] = [{ columnId: col.id, kind: 'top' }];
    for (const h of headers) {
      candidates.push({ columnId: col.id, kind: 'under', headerId: h.id, headerTitle: h.title });
    }
    if (headers.length === 0 && cards.length > 0) candidates.push({ columnId: col.id, kind: 'bottom' });
    const slots = isSource
      ? candidates.filter(s => cardMovePosition(columns, cardId, s) !== srcIdx)
      : candidates;
    layout.push({ columnId: col.id, columnName: col.name, isSource, slots });
  }
  return layout;
}

export function cardSlotLabel(slot: { kind: string; headerTitle?: string }): string {
  if (slot.kind === 'top') return t('move.top');
  if (slot.kind === 'under') return t('move.under', { title: slot.headerTitle || '' });
  return t('move.bottom');
}

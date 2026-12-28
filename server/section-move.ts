// Moving a section: a heading and all cards under it, up to the next heading or the
// end of the column. Pure functions, shared by the server, the CLI and the board, so
// that they agree on what a section is.

/** What a move reads from a card. Fits both the parser's `Card` and the form in the API. */
export type SectionCard = { id: string; isHeader: boolean; title: string; };
/** A valid place for a section in a list of cards. The fields are described at `sectionSlots`. */
export interface SectionSlot {
  index: number;
  labelKind: 'first' | 'beforeFirst' | 'after' | 'last';
  adopts: number;
  insertBeforeId: string | null;
  insertBeforeTitle: string | null;
}

// The ids of the heading and the cards under it. An empty Set when there is no such
// heading. patch-core.ts uses it to compute a place in the list WITHOUT the section,
// as `computeSectionMove` does.
export function sectionCardIds(columns: { cards: SectionCard[]; }[], headerId: string): Set<string> {
  for (const col of columns) {
    const idx = col.cards.findIndex(c => c.id === headerId);
    if (idx < 0) continue;
    let end = col.cards.length;
    for (let i = idx + 1; i < col.cards.length; i++) {
      if (col.cards[i].isHeader) { end = i; break; }
    }
    return new Set(col.cards.slice(idx, end).map(c => c.id));
  }
  return new Set();
}

// The columns after the section with `headerId` has moved to `dest`, or `null` when
// there is no such heading. `insertBeforeId` is '__first__' (first), the id of a card
// (before it) or null/undefined (last).
export function computeSectionMove<C extends { id: string, cards: SectionCard[] }>(columns: C[], headerId: string, dest: { columnId: string; insertBeforeId?: string | null; }): C[] | null {
  let srcColId: string | null = null, srcStart = -1, srcEnd = -1;
  for (const col of columns) {
    const idx = col.cards.findIndex(c => c.id === headerId);
    if (idx < 0) continue;
    srcColId = col.id;
    srcStart = idx;
    srcEnd = col.cards.length;
    for (let i = idx + 1; i < col.cards.length; i++) {
      if (col.cards[i].isHeader) { srcEnd = i; break; }
    }
    break;
  }
  if (srcColId === null) return null;

  const srcCol = columns.find(c => c.id === srcColId);
  if (!srcCol) return null;
  const sectionCards = srcCol.cards.slice(srcStart, srcEnd);

  // Within one column the section is removed first, and the place is found in the rest.
  function resolveInsertIdx(targetCards: SectionCard[], insertBeforeId: string | null | undefined) {
    if (insertBeforeId === '__first__') return 0;
    if (insertBeforeId === null || insertBeforeId === undefined) return targetCards.length;
    const i = targetCards.findIndex(c => c.id === insertBeforeId);
    return i >= 0 ? i : targetCards.length;
  }

  return columns.map(col => {
    if (col.id === srcColId && col.id === dest.columnId) {
      const without = col.cards.filter((_, i) => i < srcStart || i >= srcEnd);
      const insertIdx = resolveInsertIdx(without, dest.insertBeforeId);
      return {
        ...col,
        cards: [...without.slice(0, insertIdx), ...sectionCards, ...without.slice(insertIdx)]
      };
    }
    if (col.id === srcColId) {
      return { ...col, cards: col.cards.filter((_, i) => i < srcStart || i >= srcEnd) };
    }
    if (col.id === dest.columnId) {
      const insertIdx = resolveInsertIdx(col.cards, dest.insertBeforeId);
      return {
        ...col,
        cards: [...col.cards.slice(0, insertIdx), ...sectionCards, ...col.cards.slice(insertIdx)]
      };
    }
    return col;
  });
}

// The cards that a heading has taken over: under it in `after`, but not in `before`. The only
// definition, read by the server and the board. For a heading that has just been created every card
// under it counts.
export function cardsTaken(before: { cards: SectionCard[]; }[], after: { cards: SectionCard[]; }[], headerId: string): string[] {
  const had = sectionCardIds(before, headerId);
  return [...sectionCardIds(after, headerId)].filter(id => id !== headerId && !had.has(id));
}

// Where a section can go: the slots of every writable column, except where the
// section is now. The places themselves are defined by `sectionSlots`.
export function computeSectionMoveDestinations<C extends { id: string, name: string, writable: boolean, cards: SectionCard[] }>(columns: C[] | null | undefined, srcHeaderId: string): Array<SectionSlot & { columnId: string; columnName: string; }> {
  if (!columns) return [];
  let srcCol: C | null = null, srcStart = -1, srcEnd = -1;
  for (const col of columns) {
    const idx = col.cards.findIndex(c => c.id === srcHeaderId);
    if (idx < 0) continue;
    srcCol = col; srcStart = idx; srcEnd = col.cards.length;
    for (let i = idx + 1; i < col.cards.length; i++) {
      if (col.cards[i].isHeader) { srcEnd = i; break; }
    }
    break;
  }
  if (!srcCol) return [];

  const dest = [];
  for (const col of columns) {
    if (!col.writable) continue;
    const isSourceCol = col.id === srcCol.id;
    // The places are counted without the section itself.
    const effectiveCards = isSourceCol
      ? col.cards.filter((_, i) => i < srcStart || i >= srcEnd)
      : col.cards;
    // Without the section its own place is where it started. -1 in another column.
    const sourceCurrentPos = isSourceCol ? srcStart : -1;
    for (const slot of sectionSlots(effectiveCards)) {
      if (slot.index === sourceCurrentPos) continue;
      dest.push({ columnId: col.id, columnName: col.name, ...slot });
    }
  }
  return dest;
}

// The valid places for a section in ONE list of cards. The only definition: the
// destinations in the board, the snapping of an explicit `--position` and the default
// place all read it.
//
// A valid place does not split another section: the start of the column, the start of
// each heading and the end of the column. A slot has
//   index             where to insert in `cards`
//   labelKind         'first' (index 0), 'beforeFirst' (the first heading, when
//                     there are loose cards above it), 'after' (after a section, that
//                     is before the next heading), 'last' (the end of the column)
//   adopts            how many loose cards the moved heading takes over. Only
//                     'first' can take any, the loose cards at the top
//   insertBeforeId    '__first__', the id of a card or null (last), as in
//                     `computeSectionMove`
//   insertBeforeTitle the heading that the place is described by ('beforeFirst': the
//                     one it goes before, 'after': the section it goes after)
// The slots are sorted by index and unique. An empty list only has 'first'.
export function sectionSlots(cards: SectionCard[]): SectionSlot[] {
  const headerIdxs: number[] = [];
  cards.forEach((c, i) => { if (c.isHeader) headerIdxs.push(i); });
  const loose = headerIdxs.length > 0 ? headerIdxs[0] : cards.length;
  const slots: SectionSlot[] = [{
    index: 0, labelKind: 'first', adopts: loose,
    insertBeforeId: '__first__', insertBeforeTitle: null,
  }];
  if (loose > 0 && headerIdxs.length > 0) {
    const first = cards[headerIdxs[0]];
    slots.push({
      index: headerIdxs[0], labelKind: 'beforeFirst', adopts: 0,
      insertBeforeId: first.id, insertBeforeTitle: first.title,
    });
  }
  for (let h = 0; h < headerIdxs.length - 1; h++) {
    const next = cards[headerIdxs[h + 1]];
    slots.push({
      index: headerIdxs[h + 1], labelKind: 'after', adopts: 0,
      insertBeforeId: next.id, insertBeforeTitle: cards[headerIdxs[h]].title,
    });
  }
  if (cards.length > 0) {
    slots.push({
      index: cards.length, labelKind: 'last', adopts: 0,
      insertBeforeId: null, insertBeforeTitle: null,
    });
  }
  return slots;
}

// Snaps `idx` DOWN to the nearest valid slot, never past what the caller asked for.
// In the middle of a section the insertion would split it, and the cards after that
// point would silently end up in the moved section.
//
// `cards` must be the list WITHOUT the section that moves, the same list that `idx`
// was counted in.
export function snapToSectionSlot(cards: SectionCard[], idx: number): number {
  const slots = sectionSlots(cards);
  let best = slots[0].index;
  for (const s of slots) {
    if (s.index <= idx) best = s.index;
    else break;
  }
  return best;
}

// The place for a section when none was asked for: the first slot at or after
// `rawIdx`, the place that the rules of the column give, that takes over no loose
// cards. In a column that starts with loose cards the section goes before the first
// heading, or last when there is none. A heading without cards uses it too.
//
// `cards` is the same list as for `snapToSectionSlot`.
export function defaultSectionSlot(cards: SectionCard[], rawIdx: number): number {
  const slot = sectionSlots(cards).find(s => s.index >= rawIdx && s.adopts === 0);
  return slot ? slot.index : cards.length;
}

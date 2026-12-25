// Dragging a section: a heading with the cards under it. During the drag Board.tsx holds
// which section is dragged and where it would land (`preview = { columnId, slotIndex }`).
// The board itself is NOT changed until the drop.
//
// `slotIndex` counts in the target column's cards WITHOUT the dragged section. Which places
// are allowed is decided by `sectionSlots` (server/section-move.ts), which the move menu
// and the command line also use: first, right before a heading, or last, never inside
// another section.
import { sectionCardIds, sectionSlots } from '../../server/section-move.ts';
import type { SectionCard } from '../../server/section-move.ts';

type DragColumn = { id: string; cards: SectionCard[]; [k: string]: any };
export type DragPreview = { columnId: string; slotIndex: number };

export function cardsWithout(cards: SectionCard[], ids: Set<string>): SectionCard[] {
  return cards.filter(c => !ids.has(c.id));
}

// The nearest allowed place. The top is allowed when the pointer is there. Further down it
// only counts if the section would not take loose cards (cards above the first heading)
// under its heading, which would otherwise happen without the user noticing. On equal
// distance the lower place wins.
export function sectionDragSlot(cards: SectionCard[], rawIdx: number): number {
  if (rawIdx <= 0) return 0;
  const slots = sectionSlots(cards).filter(s => !(s.index === 0 && s.adopts > 0));
  let best = slots[0].index;
  for (const s of slots) {
    if (Math.abs(s.index - rawIdx) < Math.abs(best - rawIdx)) best = s.index;
  }
  return best;
}

// Where the section is when the drag starts, or null when the heading is gone.
export function initialPreview(columns: DragColumn[], headerId: string): DragPreview | null {
  for (const col of columns) {
    const idx = col.cards.findIndex(c => c.id === headerId);
    if (idx >= 0) return { columnId: col.id, slotIndex: idx };
  }
  return null;
}

// The columns as they are drawn during the drag: the cards under the heading are taken
// away, and the heading, the placeholder, is at the preview place. The caller sends the
// columns it draws anyway (filtered, with waiting saves).
export function dragDisplayColumns(columns: DragColumn[], headerId: string, preview: DragPreview | null): DragColumn[] {
  if (!preview) return columns;
  const ids = sectionCardIds(columns, headerId);
  if (ids.size === 0) return columns;
  const header = columns.flatMap(c => c.cards).find(c => c.id === headerId)!;
  return columns.map(col => {
    const cards = cardsWithout(col.cards, ids);
    if (col.id !== preview.columnId) {
      return cards.length === col.cards.length ? col : { ...col, cards };
    }
    const at = Math.max(0, Math.min(preview.slotIndex, cards.length));
    return { ...col, cards: [...cards.slice(0, at), header, ...cards.slice(at)] };
  });
}

// Where the drop goes, in the terms of `computeSectionMove`, or null when it moves nothing.
// `columns` must be the WHOLE board, never the filtered columns: the server refuses a
// layout where cards are missing.
export function dropDest(columns: DragColumn[], headerId: string, preview: DragPreview | null): { columnId: string; insertBeforeId: string | null } | null {
  if (!preview) return null;
  const ids = sectionCardIds(columns, headerId);
  if (ids.size === 0) return null;
  const col = columns.find(c => c.id === preview.columnId);
  if (!col) return null;
  const start = col.cards.findIndex(c => c.id === headerId);
  if (start >= 0 && start === preview.slotIndex) return null;
  const slot = sectionSlots(cardsWithout(col.cards, ids)).find(s => s.index === preview.slotIndex);
  if (!slot) return null;
  return { columnId: col.id, insertBeforeId: slot.insertBeforeId };
}

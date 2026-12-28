// A drop that got a 409, because the file has changed since the board was read. Only what the
// user dragged is put on the fresh board, so every other move in the file stays. The place is
// a neighbour and not an index: the card above it, otherwise the one below.
//
// Null when it cannot be told for sure. Nothing is then written, and the user drags again.
import { sectionCardIds } from '../../server/section-move.ts';
import type { SectionCard } from '../../server/section-move.ts';
import { cardsWithout } from './sectionDrag.ts';

type DropColumn = { id: string; writable: boolean; cards: SectionCard[] };

// The length of the longest part that is in rising order.
function longestRising(order: number[]): number {
  const best: number[] = [];
  order.forEach((n, i) => { best[i] = 1 + Math.max(0, ...best.filter((_, j) => order[j] < n)); });
  return Math.max(0, ...best);
}

// False when the card has left the list, or may be one that was moved within it. The fewest
// moves that explain the new order are assumed: a card has stayed if more cards keep their
// order with it than without it. When two cards have changed places neither has.
function stayed(id: string, before: SectionCard[], now: SectionCard[]): boolean {
  const order = now.map(c => before.findIndex(b => b.id === c.id)).filter(i => i >= 0);
  const mine = before.findIndex(c => c.id === id);
  return order.includes(mine) && longestRising(order) > longestRising(order.filter(i => i !== mine));
}

function find<C extends DropColumn>(columns: C[], id: string) {
  const col = columns.find(c => c.cards.some(card => card.id === id));
  if (!col) return null;
  const at = col.cards.findIndex(c => c.id === id);
  return { col, at, isHeader: col.cards[at].isHeader, heading: col.cards.slice(0, at).findLast(c => c.isHeader)?.id };
}

// `id` is the card, or the heading of a section. `before` is the board when the drag started,
// `after` the board as it was dropped, `fresh` the file now. Gives the columns to write.
export function dropAgain<C extends DropColumn>(id: string, before: C[], after: C[], fresh: C[]): C[] | null {
  const from = find(before, id), to = find(after, id), now = find(fresh, id);
  if (!from || !to || !now || now.col.id !== from.col.id || now.isHeader !== from.isHeader) return null;
  const dragged = (columns: C[]) => (from.isHeader ? sectionCardIds(columns, id) : new Set([id]));
  const old = dragged(before), moving = dragged(fresh);
  // Somebody else has moved it within its column. A section counts as one card.
  const asOne = (cards: SectionCard[]) => cards.filter(c => c.id === id || !old.has(c.id));
  if (!stayed(id, asOne(from.col.cards), asOne(now.col.cards))) return null;

  const target = fresh.find(c => c.id === to.col.id);
  if (!target?.writable) return null;
  const drawn = cardsWithout(to.col.cards, old), cards = cardsWithout(target.cards, moving);
  const [above, below] = [drawn[to.at - 1], drawn[to.at]].map(c => c && { at: cards.findIndex(k => k.id === c.id), stayed: stayed(c.id, drawn, cards) });
  if (drawn.length > 0 && !above?.stayed && !below?.stayed) return null;
  const places: number[] = [];
  if (!above) places.push(0); else if (above.stayed) places.push(above.at + 1);
  if (!below) places.push(cards.length); else if (below.stayed) places.push(below.at);

  const block = now.col.cards.filter(c => moving.has(c.id));
  for (const at of places) {
    const columns = fresh.map(col => (col.id === target.id
      ? { ...col, cards: [...cards.slice(0, at), ...block, ...cards.slice(at)] }
      : { ...col, cards: cardsWithout(col.cards, moving) }));
    // A new card or heading may be next to the neighbour. A card must be under the heading
    // where it was dropped, and a section must not take over cards, there or where it was.
    const sound = from.isHeader
      ? [...sectionCardIds(columns, id)].every(c => sectionCardIds(after, id).has(c))
      : find(columns, id)!.heading === to.heading;
    if (sound) return columns;
  }
  return null;
}

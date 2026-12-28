// Where a card from another column goes in an open Review or Done, when the pointer is on the
// column and not on a card. Below the cards, above them, or on the heading or the foot of the
// column, no place has been chosen and the card goes first: further down in Done it would be
// archived before older cards. Between two cards it goes there.
//
// `below` is the bottom of the last card. When the card is drawn at the top, the others move
// down and the last one ends up under a pointer that has not moved. So the place is held, by
// passing it back as `held`, until the pointer is above that bottom, or moves up towards the
// last card where it is now. `lowest` is how far down the pointer has been.
export type DropPlace = { before: string | null; below?: number; lowest?: number };
const UPWARDS_PX = 6; // more than a hand that shakes

// `box` is the part of the column that shows the cards. In a long column there are cards behind
// the heading and the foot too.
export function dropPlace(y: number, box: { top: number; bottom: number }, cards: { id: string; top: number; bottom: number }[], activeId: string, held: DropPlace | null): DropPlace | null {
  if (y < box.top || y > box.bottom) return { before: null };
  if (held?.below !== undefined && held.lowest !== undefined && y > held.below && y > held.lowest - UPWARDS_PX) {
    return { before: null, below: held.below, lowest: Math.max(y, held.lowest) };
  }
  if (cards.length === 0 || y < Math.min(...cards.map(c => c.top))) return { before: null };
  const below = Math.max(...cards.map(c => c.bottom));
  if (y > below) return { before: null, below, lowest: y };
  // On a card: the card decides.
  if (cards.some(c => y >= c.top && y <= c.bottom)) return null;
  const next = cards.filter(c => c.id !== activeId && c.top > y).sort((a, b) => a.top - b.top)[0];
  // Only the dragged card itself is below: it is last already.
  return next ? { before: next.id } : null;
}

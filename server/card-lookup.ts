// Finds a card by id, for the server.
//
// A card without a stored id gets one from its title, its date and its place
// (assignStableCardIds in parser.ts). When several cards share a title, the id moves
// to the next card when the first one disappears, and a repeated write would then
// hit the wrong card. Every write to such an id is therefore refused. Reading works.
import { slugifyTitle, storedCardId } from './parser.ts';
import type { Card, Plan } from './parser.ts';
import { message } from './messages.ts';
import type { Message } from './messages.ts';

// Only exact ids. The id of a card is stored in PLAN.md and never changes, so there
// are no old ids to translate, and following old ids is how a reused one would reach
// the wrong card (server/stable-id-test.ts).
export function findCard(parsed: Plan, rawId: string): { cardId: string; foundCard: Card | null; } {
  for (const col of parsed.columns) {
    const c = col.cards.find(x => x.id === rawId);
    if (c) return { cardId: rawId, foundCard: c };
  }
  return { cardId: rawId, foundCard: null };
}

const slug = (card: Card) => slugifyTitle(card.title) || 'untitled';

// Did the card get the counter's suffix because another card had the id? Then the id
// without the suffix, otherwise null. A derived id otherwise ends with the title.
function takenId(card: Card): string | null {
  const stored = storedCardId(card);
  const own = stored === null ? card.id.endsWith(`:${slug(card)}`) : card.id === stored;
  return own ? null : card.id.replace(/-\d+$/, '');
}

/** The cards whose id may come to point at another card. */
export function sharedIds(parsed: Plan): Set<string> {
  const cards = parsed.columns.flatMap(c => c.cards);
  const taken = new Set(cards.map(takenId).filter(id => id !== null));
  const twice = (keys: (string | null)[]) => {
    const seen = new Set<string | null>();
    return new Set(keys.filter(k => k !== null && (seen.has(k) || !seen.add(k))));
  };
  // The title as it reads, not as it is in the id: there every title without a-z and
  // 0-9 is the same.
  const title = (card: Card) => `${card.isHeader}:${card.title.normalize('NFC').toLowerCase()}`;
  // Without a date the place is in the id, and it changes when a card above disappears.
  const place = (card: Card) => (storedCardId(card) !== null || card.isHeader || card.added ? null : `${card.columnId}:${slug(card)}`);
  const [titles, places] = [twice(cards.map(title)), twice(cards.map(place))];
  return new Set(cards
    .filter(card => (storedCardId(card) === null && titles.has(title(card))) || places.has(place(card))
      || taken.has(card.id) || taken.has(card.id.replace(/-\d+$/, '')))
    .map(card => card.id));
}

export const sharedIdError = (card: Card): Message => message('card-id-shared', { title: card.title });

/** The error for a write to the card, or null when the id can only be this card's. */
export function refuseSharedId(parsed: Plan, card: Card): Message | null {
  return sharedIds(parsed).has(card.id) ? sharedIdError(card) : null;
}

/**
 * The same check for a whole layout (PUT /api/board): such a card may not change
 * column, or change places with another one. Other cards may be moved past it.
 */
export function refuseSharedMove(parsed: Plan, layout: { id: string; cards: { id: string; }[]; }[]): Message | null {
  const shared = sharedIds(parsed);
  if (!shared.size) return null;
  for (const col of parsed.columns) {
    const before = col.cards.filter(c => shared.has(c.id));
    const after = (layout.find(c => c.id === col.id) ?? col).cards.filter(c => shared.has(c.id));
    const moved = before.find((c, i) => c.id !== after[i]?.id);
    if (moved) return sharedIdError(moved);
  }
  return null;
}

/**
 * If such a card were archived when Done is full, the next card would inherit its
 * id. It stays in Done instead, and the answer says so.
 */
export function withoutShared(parsed: Plan, overflow: Card[]): { cards: Card[]; notices: string[]; } {
  const shared = sharedIds(parsed);
  const kept = overflow.filter(c => shared.has(c.id)).map(c => `"${c.title}"`);
  if (!kept.length) return { cards: overflow, notices: [] };
  return {
    cards: overflow.filter(c => !shared.has(c.id)),
    notices: [`Done is full, but these cards share their title or their id with another card in PLAN.md and were not archived: ${kept.join(', ')}. Give each card its own id with wahss repair --write`],
  };
}

// Pure functions for the filters. What the filters are, whether one is active and how many
// the Filter button counts is decided HERE only. The board, the toolbar and saving
// (skipAutoArchive) all ask these functions.
import { ASSIGNED_NONE_FILTER } from './assigned.ts';
import { englishValue } from './fieldValues.ts';

// An empty string means that the filter is off.
export interface FilterCard {
  id: string; isHeader?: boolean; headingLevel?: number; title?: string;
  priority?: string; type?: string; assigned?: string; description?: string;
  checklist?: { text: string }[];
  comments?: { text: string }[];
}
export interface BoardFilters { searchTerm: string; priorityFilter: string; typeFilter: string; assignedFilter: string }

export const EMPTY_FILTERS = Object.freeze({
  searchTerm: '', priorityFilter: '', typeFilter: '', assignedFilter: ''
});

// Does something hide cards now? The search counts.
export function isFilterActive(f: BoardFilters): boolean {
  return !!(f.searchTerm || f.priorityFilter || f.typeFilter || f.assignedFilter);
}

// The number on the Filter button. The search has its own field and is not counted.
export function activeFilterCount(f: BoardFilters): number {
  return [f.priorityFilter, f.typeFilter, f.assignedFilter].filter(Boolean).length;
}

// Section headings are not counted.
export function countCards(columns: { cards: { isHeader?: boolean; [k: string]: unknown }[]; [k: string]: unknown }[]): number {
  return columns.reduce((n, c) => n + c.cards.filter(x => !x.isHeader).length, 0);
}

// A section heading has no fields, so only the search can match it directly. Otherwise it
// is shown only when a card under it matches (filterCardsKeepingParentHeaders).
export function cardMatchesFilters(card: FilterCard, { searchTerm, priorityFilter, typeFilter, assignedFilter }: BoardFilters): boolean {
  if (card.isHeader) {
    if (!searchTerm) return false;
    const t = searchTerm.toLowerCase();
    return (card.title || '').toLowerCase().includes(t);
  }
  if (priorityFilter && englishValue(card.priority) !== englishValue(priorityFilter)) return false;
  if (typeFilter && (card.type || '').toLowerCase() !== typeFilter) return false;
  if (assignedFilter) {
    const who = englishValue(card.assigned);
    if (assignedFilter === ASSIGNED_NONE_FILTER ? !!who : who !== englishValue(assignedFilter)) return false;
  }
  if (searchTerm) {
    const t = searchTerm.toLowerCase();
    const titleHit = (card.title || '').toLowerCase().includes(t);
    const descHit = (card.description || '').toLowerCase().includes(t);
    // The checklist of a card with its text on one line is not part of `description`.
    const itemHit = (card.checklist || []).some(i => i.text.toLowerCase().includes(t));
    // Nor are the comments.
    const commentHit = (card.comments || []).some(c => c.text.toLowerCase().includes(t));
    if (!titleHit && !descHit && !itemHit && !commentHit) return false;
  }
  return true;
}

// Keeps the section heading above a matching card, so that the card is seen in its context.
export function filterCardsKeepingParentHeaders<C extends FilterCard>(cards: C[], filters: BoardFilters): C[] {
  const matchedIds = new Set<string>();
  for (const c of cards) {
    if (cardMatchesFilters(c, filters)) matchedIds.add(c.id);
  }
  let lastHeader: C | null = null;
  for (const c of cards) {
    if (c.isHeader && c.headingLevel === 3) {
      lastHeader = c;
    } else if (!c.isHeader && matchedIds.has(c.id) && lastHeader) {
      matchedIds.add(lastHeader.id);
    }
  }
  return cards.filter(c => matchedIds.has(c.id));
}

// A place in the column as it is drawn, as a place among ALL its cards: right after the drawn card
// above. A filter hides cards, and the same number would then be somewhere else.
export function placeAmongAll(shown: { id: string }[], all: { id: string }[], position: number): number {
  const above = shown[position - 1];
  return above ? all.findIndex(c => c.id === above.id) + 1 || all.length : 0;
}

// Waiting and Later are shown to the LEFT of Backlog: cards from there are usually dragged
// to Backlog or Doing. This is only the display. The order in the file, which saving and
// dragging use, is not changed.
export const isShownBeforeBacklog = (columnId: string) => columnId === 'waiting' || columnId === 'later';
export function reorderForDisplay<C extends { id: string }>(cols: C[]): C[] {
  const left = cols.filter(c => isShownBeforeBacklog(c.id));
  if (left.length === 0) return cols;
  const rest = cols.filter(c => !isShownBeforeBacklog(c.id));
  const backlogIdx = rest.findIndex(c => c.id === 'backlog');
  const at = backlogIdx >= 0 ? backlogIdx : 0;
  return [...rest.slice(0, at), ...left, ...rest.slice(at)];
}

// A column that has cards must not be hidden: a card that ends up there (`wahss move`,
// another tab) would disappear without anybody seeing it.
//
// All cards count, whatever the filters show, and so does a section heading.
export function columnCardCount(column: { cards?: unknown; [k: string]: unknown } | null | undefined): number {
  return column && Array.isArray(column.cards) ? column.cards.length : 0;
}

// The hidden ids to show again: the columns that exist and have cards. An id that is not on
// the board is left alone, since the column can come back.
export function colsToUnhide(columns: { id: string; cards?: unknown }[], hiddenIds: Set<string> | null | undefined): string[] {
  if (!Array.isArray(columns) || !hiddenIds || hiddenIds.size === 0) return [];
  return columns
    .filter(c => hiddenIds!.has(c.id) && columnCardCount(c) > 0)
    .map(c => c.id);
}

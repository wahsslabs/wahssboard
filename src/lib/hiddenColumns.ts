import { tn, t } from './i18n.ts';

// A column that has cards must not be hidden: a card that ends up there (`wahss move`,
// another tab) would disappear without anybody seeing it.
//
// All cards count, whatever the filters show, and so does a section heading.
export function columnCardCount(column: { cards?: unknown; [k: string]: unknown } | null | undefined): number {
  return column && Array.isArray(column.cards) ? column.cards.length : 0;
}

// What the column menus say about a column that cannot be hidden or deleted, null when it can
// be. The texts count the cards only, and a column with only headings says that instead of
// "0 cards".
export type ColumnHolds = { count: string; hint: string; removeBlocked: string };
export function columnHolds(column: { cards?: unknown; [k: string]: unknown } | null | undefined): ColumnHolds | null {
  const all = columnCardCount(column);
  if (all === 0) return null;
  const cards = (column!.cards as { isHeader?: boolean }[]).filter(c => !c.isHeader).length;
  return cards > 0
    ? { count: tn('settings.cardCount', cards), hint: tn('settings.columnHasCards', cards), removeBlocked: t('column.removeBlocked') }
    : { count: tn('settings.headerCount', all), hint: tn('settings.columnHasHeaders', all), removeBlocked: tn('column.removeBlockedHeaders', all) };
}

// The hidden ids to show again: the columns that exist and have cards. An id that is not on
// the board is left alone, since the column can come back.
export function colsToUnhide(columns: { id: string; cards?: unknown }[], hiddenIds: Set<string> | null | undefined): string[] {
  if (!Array.isArray(columns) || !hiddenIds || hiddenIds.size === 0) return [];
  return columns
    .filter(c => hiddenIds!.has(c.id) && columnCardCount(c) > 0)
    .map(c => c.id);
}

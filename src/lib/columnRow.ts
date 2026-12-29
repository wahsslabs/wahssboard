// The row of columns: which can be collapsed, and where a collapsed one goes.
import { columnActions, type ColumnRef } from './columnForm.ts';

// The end of the flow. They can be collapsed but never hidden or deleted.
export const isReviewOrDone = (columnId: string) => columnId === 'review' || columnId === 'done';

// The columns that are collapsed to the right: those after Doing, also the user's own.
export function rightIds(columns: ColumnRef[]): Set<string> {
  const doing = columns.findIndex(c => c.id === 'doing');
  return new Set(columns.filter((c, i) => (doing < 0 ? isReviewOrDone(c.id) : i > doing)).map(c => c.id));
}

// How far to scroll sideways so that a column is in full view, 0 when it already is. `gap` is
// the space to leave at the edges. A column wider than the row is shown from its start.
export function scrollToShow(column: { left: number; right: number }, row: { left: number; right: number }, gap: number): number {
  const toStart = column.left - gap - row.left;
  const toEnd = column.right + gap - row.right;
  if (toStart < 0) return toStart;
  return toEnd > 0 ? Math.min(toStart, toEnd) : 0;
}

export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

// Every column but Doing. `optionalIds` are the togglableColumns of the server.
export function canCollapse(column: ColumnRef, optionalIds: Set<string>): boolean {
  return column.id === 'backlog' || isReviewOrDone(column.id) || columnActions(column, optionalIds).remove;
}

// The columns that hold a lot of cards and can be opened as a list. The others are steps that
// a card passes through.
const LIST_IDS = ['discovery', 'backlog', 'waiting', 'later'];
export const hasListView = (id: string): boolean => LIST_IDS.includes(id);

// The hidden columns, without those that cannot be hidden. The stored list is not checked by
// the server, and an empty Done must not disappear because its id is there.
export function hiddenOnBoard(columns: ColumnRef[], storedIds: Set<string>, optionalIds: Set<string>): Set<string> {
  const always = new Set(columns.filter(c => !columnActions(c, optionalIds).remove).map(c => c.id));
  return new Set([...storedIds].filter(id => !always.has(id)));
}

// A place in the row: a column, the list view, one collapsed column or several together.
export type RowItem<C> = { kind: 'column' | 'list' | 'spine' | 'rail'; columns: C[] };

// Collapsed columns go to the edges and the open ones between them. If a collapsed column
// stayed among the others, the board would jump each time one is opened.
//
// In the list view one column is open, and all the others are collapsed for as long as it
// lasts: Discovery, Waiting and Later to the left and the rest to the right.
const LIST_LEFT_IDS = ['discovery', 'waiting', 'later'];
export function columnRow<C extends ColumnRef>(columns: C[], { collapsedIds, optionalIds, listId }: {
  collapsedIds: Set<string>; optionalIds: Set<string>; listId: string | null;
}): RowItem<C>[] {
  const isOpen = (c: C) => (listId !== null ? c.id === listId : !(collapsedIds.has(c.id) && canCollapse(c, optionalIds)));
  const right = rightIds(columns);
  const isLeft = (c: C) => (listId !== null ? LIST_LEFT_IDS.includes(c.id) : !right.has(c.id));
  // Collapsed columns on the same side share one strip.
  const strip = (cols: C[]): RowItem<C>[] => (cols.length === 0 ? [] : [{ kind: cols.length === 1 ? 'spine' : 'rail', columns: cols }]);
  const collapsed = columns.filter(c => !isOpen(c));
  return [
    ...strip(collapsed.filter(isLeft)),
    ...columns.filter(isOpen).map((c): RowItem<C> => ({ kind: listId !== null ? 'list' : 'column', columns: [c] })),
    ...strip(collapsed.filter(c => !isLeft(c))),
  ];
}

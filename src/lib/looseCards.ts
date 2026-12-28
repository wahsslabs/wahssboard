// A section moved to the top of a column, over cards that have no heading. They would end up under
// its heading, and nobody could tell them from its own cards afterwards. The board therefore asks
// for a heading for them first (components/LooseCardsDialog.tsx). Nothing is written, or moved on
// the board, before the user has answered. The server refuses the same move (patch-core.ts).
//
// The heading and the move are one batch, and both places are "first". That is right also when the
// file has changed in the meantime.
import { cardsTaken, computeSectionMove, sectionCardIds, type SectionCard } from '../../server/section-move.ts';
import { t } from './i18n.ts';
import { serverError } from './serverText.ts';

type Column = { id: string; name: string; writable: boolean; cards: SectionCard[] };
/** `count` is the number of loose cards. `columnId` is where the section goes. */
export type LooseMove = { headerId: string; title: string; fromColumnId: string; columnId: string; columnName: string; count: number };

/** The question to ask, or null when the move can be made at once. A heading without cards may take them. */
export function looseMove(columns: Column[], headerId: string, dest: { columnId: string; insertBeforeId?: string | null }): LooseMove | null {
  const from = columns.find(c => c.cards.some(k => k.id === headerId));
  const to = columns.find(c => c.id === dest.columnId);
  if (!from || !to || sectionCardIds(columns, headerId).size < 2) return null;
  const count = cardsTaken(columns, computeSectionMove(columns, headerId, dest) ?? columns, headerId).length;
  if (count === 0) return null;
  const { title } = from.cards.find(k => k.id === headerId)!;
  return { headerId, title, fromColumnId: from.id, columnId: to.id, columnName: to.name, count };
}

/** The operations, worked out on the board as it is now. Null when the heading or the column is not
    where it was: then nothing is written. */
export function looseOps(columns: Column[], move: LooseMove, title: string): Record<string, unknown>[] | null {
  const from = columns.find(c => c.cards.some(k => k.id === move.headerId && k.isHeader));
  const to = columns.find(c => c.id === move.columnId);
  if (from?.id !== move.fromColumnId || !to?.writable) return null;
  const { columnId: column } = move;
  // The loose cards can be gone, and then a heading for them would be empty.
  const own = sectionCardIds(columns, move.headerId);
  const first = to.cards.find(k => !own.has(k.id));
  return [
    ...(first && !first.isHeader ? [{ op: 'header', title, column, position: 'first' }] : []),
    { op: 'move', id: move.headerId, column, position: 'first', withCards: true },
  ];
}

/** `gone`: looseOps gave null on the board that was read after the error. */
export function looseErrorText(err: { status?: number; body?: any; message?: string }, gone: boolean): string {
  if (gone) return t('looseCards.gone');
  if (err.status === undefined) return t('columnForm.noServer');
  if (err.body?.pause) return t('columnForm.stillPaused');
  if (err.status === 409 && err.body && 'diskMtime' in err.body) return t('columnForm.fileChanged');
  const text = serverError(err.body);
  if (typeof err.body?.code !== 'string' || !text) return t('error.withContext', { context: t('columnForm.failed'), message: text || err.message || String(err.status) });
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

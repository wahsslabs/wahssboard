// The rules behind adding, renaming and deleting a column (components/ColumnDialog.tsx and
// SettingsMenu.tsx).
//
// The server decides what is allowed (server/column-ops.ts), but its errors are written for
// the command line and have no code. The reason is worked out here instead, from the status
// and a board read after the error, so that the text can come from the language files.
import { resolveColumn } from '../../server/columns.ts';
import { isShownBeforeBacklog } from './boardFilter.ts';
import { columnCardCount } from './hiddenColumns.ts';
import { t, tn } from './i18n.ts';

export type ColumnRef = { id: string; name: string; custom?: boolean; cards?: unknown };
// `before` is the column that the new one goes before. Null leaves the place to the server:
// just before Done, or the usual place of a built-in column.
export type ColumnOp =
  | { action: 'add'; name: string; before: string | null }
  | { action: 'rename'; column: ColumnRef; name: string }
  | { action: 'delete'; column: ColumnRef };

// A built-in column is never renamed, and only the optional ones (togglableColumns) can be
// deleted.
export function columnActions(column: ColumnRef, togglableIds: Set<string>): { rename: boolean; remove: boolean } {
  return { rename: column.custom === true, remove: column.custom === true || togglableIds.has(column.id) };
}

// The columns a new one can be placed before. Waiting and Later are always drawn to the
// left of Backlog, wherever they are in the file, so "before Later" would not be seen.
// Done is the last step: nothing is added after it (server/column-ops.ts).
export function columnPlaces<C extends ColumnRef>(columns: C[]): C[] {
  const done = columns.findIndex(c => c.id === 'done');
  return columns.filter((c, i) => !isShownBeforeBacklog(c.id) && (done < 0 || i <= done));
}

// Why the name cannot be used, or null. Checked before the write, and again when the server
// has refused. The server reads headings with the same function, so "Ready!" and "ready"
// are the same column on both sides.
export function columnNameProblem(name: string, columns: ColumnRef[], renaming: ColumnRef | null = null): string | null {
  if (!name.trim()) return t('columnForm.nameEmpty');
  const next = resolveColumn(name);
  if (renaming && !next.custom) return t('columnForm.nameBuiltIn', { name: next.name });
  const taken = columns.find(c => c.id === next.id && c.id !== renaming?.id);
  return taken ? t('columnForm.nameTaken', { name: taken.name }) : null;
}

// `columns` is the board read again AFTER the error.
export function columnErrorText(op: ColumnOp, err: { status?: number; body?: any; message?: string }, columns: ColumnRef[]): string {
  if (err.status === undefined) return t('columnForm.noServer');
  if (err.status === 423) return t('columnForm.stillPaused');
  if (op.action !== 'add' && !columns.some(c => c.id === op.column.id)) return t('columnForm.gone', { name: op.column.name });
  if (err.status === 409 && err.body && 'diskMtime' in err.body) return t('columnForm.fileChanged');
  if (op.action === 'delete') {
    if (err.status === 409) {
      const column = columns.find(c => c.id === op.column.id);
      const count = columnCardCount(column);
      if (count === 0) return t('columnForm.hasText');
      // Headings are not counted as cards, and a column with only headings says so.
      const cards = (column!.cards as { isHeader?: boolean }[]).filter(c => !c.isHeader).length;
      return cards > 0 ? tn('columnForm.hasCards', cards) : tn('columnForm.hasHeaders', count);
    }
  } else if (err.status === 400 || err.status === 409) {
    return columnNameProblem(op.name, columns, op.action === 'rename' ? op.column : null) ?? t('columnForm.nameInvalid');
  }
  return t('error.withContext', { context: t('columnForm.failed'), message: err.message || String(err.status) });
}

// Adds or renames a column, or confirms that an empty one is deleted. The dialog itself is
// FormDialog.tsx.
import { useState } from 'react';
import FormDialog, { NameInput, FIELD_CLASS } from './FormDialog.tsx';
import { columnNameProblem, columnPlaces, type ColumnOp, type ColumnRef } from '../lib/columnForm.ts';
import { t } from '../lib/i18n.ts';

export type ColumnDialogTarget = { action: 'add' } | { action: 'rename' | 'delete'; column: ColumnRef };

export default function ColumnDialog({ target, columns, waiting, onSubmit, onDone, onCancel }: {
  target: ColumnDialogTarget; columns: ColumnRef[]; waiting: boolean;
  // Rejected with an Error whose message is shown as it is.
  onSubmit: (op: ColumnOp, signal: AbortSignal) => Promise<string | null>;
  onDone: (columnId: string | null) => void; onCancel: () => void;
}) {
  const { action } = target;
  const startName = target.action === 'rename' ? target.column.name : '';
  const [name, setName] = useState(startName);
  const [before, setBefore] = useState('');

  const places = columnPlaces(columns);
  // The chosen column may be gone since the dialog was opened.
  const place = places.some(c => c.id === before) ? before : '';
  // Shown as chosen until the user chooses. Nothing is sent then: a built-in name has a
  // place of its own.
  const hasDone = places.some(c => c.id === 'done');

  async function submit(signal: AbortSignal) {
    let op: ColumnOp;
    if (target.action === 'delete') {
      op = { action: 'delete', column: target.column };
    } else {
      const renaming = target.action === 'rename' ? target.column : null;
      const problem = columnNameProblem(name, columns, renaming);
      if (problem) throw new Error(problem);
      if (renaming && name.trim() === renaming.name) { onCancel(); return; }
      op = renaming ? { action: 'rename', column: renaming, name: name.trim() } : { action: 'add', name: name.trim(), before: place || null };
    }
    const id = await onSubmit(op, signal);
    if (!signal.aborted) onDone(id);
  }

  return (
    <FormDialog
      kind="column"
      heading={target.action === 'add' ? t('columnForm.addHeading')
        : t(target.action === 'rename' ? 'columnForm.renameHeading' : 'columnForm.deleteHeading', { name: target.column.name })}
      confirm={action === 'add' ? t('columnForm.add') : action === 'rename' ? t('columnForm.rename') : t('columnForm.remove')}
      deleting={action === 'delete'}
      touched={action !== 'delete' && name !== startName}
      waiting={waiting}
      onSubmit={submit}
      onCancel={onCancel}
    >
      {form => (
        <>
          {action === 'delete'
            ? <div className="text-[13px] ink-muted">{t('columnForm.deleteBody')}</div>
            : <NameInput kind="column" value={name} form={form} onChange={setName} />}
          {action === 'add' && (
            <div>
              <label htmlFor="column-place" className="block text-xs ink-muted mb-1">{t('columnForm.place')}</label>
              <select
                id="column-place"
                value={place || (hasDone ? 'done' : '')}
                disabled={form.saving}
                onChange={e => setBefore(e.target.value)}
                className={FIELD_CLASS}
              >
                {places.map(c => <option key={c.id} value={c.id}>{t('columnForm.placeBefore', { name: c.name })}</option>)}
                {!hasDone && <option value="">{t('columnForm.placeLast')}</option>}
              </select>
            </div>
          )}
        </>
      )}
    </FormDialog>
  );
}

// Adds or renames a column, or confirms that an empty one is deleted.
//
// What has been written is never lost by an error: the dialog only closes when the server
// has written, and the error is shown under the field. A click outside does not close it
// either once something has been written.
//
// During a commit hook the write waits, like all others. The dialog says so, and Cancel
// takes it back.
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import Sheet from './Sheet.tsx';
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
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    if (!inputRef.current) confirmRef.current?.focus();
  }, []);

  function cancel() {
    abortRef.current?.abort();
    onCancel();
  }
  // Esc belongs to the dialog, not to what is under it.
  const cancelRef = useRef(cancel);
  useEffect(() => { cancelRef.current = cancel; });
  useEffect(() => {
    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key === 'Escape') { e.stopPropagation(); cancelRef.current(); }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // Tab stays in the dialog.
  function trapTab(e: KeyboardEvent) {
    if (e.key !== 'Tab') return;
    const els = [...(formRef.current?.elements || [])].filter(el => !(el as HTMLInputElement).disabled) as HTMLElement[];
    const [first, last] = [els[0], els[els.length - 1]];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  const places = columnPlaces(columns);
  // The chosen column may be gone since the dialog was opened.
  const place = places.some(c => c.id === before) ? before : '';

  function fail(message: string) {
    setError(message);
    (inputRef.current ?? confirmRef.current)?.focus();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    let op: ColumnOp;
    if (target.action === 'delete') {
      op = { action: 'delete', column: target.column };
    } else {
      const renaming = target.action === 'rename' ? target.column : null;
      const problem = columnNameProblem(name, columns, renaming);
      if (problem) { fail(problem); return; }
      if (renaming && name.trim() === renaming.name) { onCancel(); return; }
      op = renaming ? { action: 'rename', column: renaming, name: name.trim() } : { action: 'add', name: name.trim(), before: place || null };
    }
    setError('');
    setSaving(true);
    const abort = new AbortController();
    abortRef.current = abort;
    try {
      const id = await onSubmit(op, abort.signal);
      if (!abort.signal.aborted) onDone(id);
    } catch (err: any) {
      if (abort.signal.aborted) return;
      setSaving(false);
      fail(err.message);
    }
  }

  const heading = target.action === 'add' ? t('columnForm.addHeading')
    : t(target.action === 'rename' ? 'columnForm.renameHeading' : 'columnForm.deleteHeading', { name: target.column.name });
  const confirm = action === 'add' ? t('columnForm.add') : action === 'rename' ? t('columnForm.rename') : t('columnForm.remove');
  const touched = action !== 'delete' && name !== startName;

  return (
    <Sheet
      role={action === 'delete' ? 'alertdialog' : 'dialog'}
      label={heading}
      maxWidth={460}
      onClose={() => { if (!touched && !saving) cancel(); }}
      fidelity="column-dialog"
    >
      <form ref={formRef} onSubmit={submit} onKeyDown={trapTab} noValidate>
        <div className="px-3.5 py-2.5 text-[13px] font-semibold border-b border-soft wrap-anywhere">{heading}</div>
        <div className="px-3.5 pt-3.5 pb-1 flex flex-col gap-3">
          {action === 'delete' ? (
            <div className="text-[13px] ink-muted">{t('columnForm.deleteBody')}</div>
          ) : (
            <div>
              <label htmlFor="column-name" className="block text-xs ink-muted mb-1">{t('columnForm.name')}</label>
              <input
                ref={inputRef}
                id="column-name"
                type="text"
                autoComplete="off"
                value={name}
                readOnly={saving}
                onChange={e => { setName(e.target.value); setError(''); }}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? 'column-error' : undefined}
                className="w-full h-9 px-2 surface-2 border border-soft rounded-sm text-base"
              />
            </div>
          )}
          {action === 'add' && (
            <div>
              <label htmlFor="column-place" className="block text-xs ink-muted mb-1">{t('columnForm.place')}</label>
              <select
                id="column-place"
                value={place}
                disabled={saving}
                onChange={e => setBefore(e.target.value)}
                className="w-full h-9 px-2 surface-2 border border-soft rounded-sm text-base"
              >
                {places.map(c => <option key={c.id} value={c.id}>{t('columnForm.placeBefore', { name: c.name })}</option>)}
                <option value="">{t('columnForm.placeLast')}</option>
              </select>
            </div>
          )}
          {error && <div id="column-error" role="alert" data-fidelity="column-error" className="text-[13px] text-(--prio-high)">{error}</div>}
          <div role="status" data-fidelity="column-waiting" className="text-[13px] ink-muted empty:hidden">{saving && waiting ? t('columnForm.waiting') : ''}</div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 px-3.5 pt-3 pb-3.5">
          <button type="button" onClick={cancel} className="px-3 py-1.5 text-sm rounded-md surface-2 border border-soft hover:opacity-80">
            {t('common.cancel')}
          </button>
          <button
            ref={confirmRef}
            type="submit"
            aria-disabled={saving || undefined}
            className="px-4 py-1.5 text-sm rounded-sm font-medium bg-(--accent) text-white hover:brightness-95 aria-disabled:opacity-60"
          >
            {confirm}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

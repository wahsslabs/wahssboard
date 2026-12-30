// The dialog of a small change in PLAN.md: a column (ColumnDialog.tsx), somebody in the list of
// people and agents (TeamDialog.tsx) or a heading for loose cards (LooseCardsDialog.tsx).
//
// What has been written is never lost by an error: the dialog only closes when the server
// has written, and the error is shown under the field. A click outside does not close it
// either once something has been written.
//
// During a commit hook the write waits, like all others. The dialog says so, and Cancel
// takes it back.
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import Sheet from './Sheet.tsx';
import { t } from '../lib/i18n.ts';

export const FIELD_CLASS = 'w-full h-9 px-2 surface-2 border border-soft rounded-sm text-base';
export type FormState = { error: string; saving: boolean; clearError: () => void; inputRef: RefObject<HTMLInputElement | null>; selectRef: RefObject<HTMLSelectElement | null>; errorId: string };

// Enter and Esc belong to the input method while a character is being composed. Safari has
// finished composing when the key arrives, and only the code 229 tells.
export const composing = (e: globalThis.KeyboardEvent) => e.isComposing || e.keyCode === 229;

export default function FormDialog({ kind, heading, confirm, deleting = false, touched, waiting, held = false, onSubmit, onCancel, children }: {
  // Names the parts: `team` gives the ids `team-error` and so on.
  kind: string; heading: string; confirm: string; deleting?: boolean; touched: boolean; waiting: boolean;
  // The dialog cannot be closed while it saves: what has been sent is done, whatever is pressed.
  held?: boolean;
  // Rejected with an Error whose message is shown as it is.
  onSubmit: (signal: AbortSignal) => Promise<void>;
  onCancel: () => void; children: (form: FormState) => ReactNode;
}) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    if (!inputRef.current) confirmRef.current?.focus();
    // When the dialog opens on a drop, dnd-kit clears every selection for another 50 ms, and what
    // is written would end up before the name instead of replacing it.
    const started = inputRef.current?.value;
    const again = setTimeout(() => {
      const el = inputRef.current;
      if (el && el === document.activeElement && el.value === started) el.select();
    }, 80);
    return () => clearTimeout(again);
  }, []);

  function cancel() {
    if (held && saving) return;
    abortRef.current?.abort();
    onCancel();
  }
  // Esc belongs to the dialog, not to what is under it.
  const cancelRef = useRef(cancel);
  useEffect(() => { cancelRef.current = cancel; });
  useEffect(() => {
    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (!composing(e)) cancelRef.current();
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // Tab stays in the dialog.
  function onFormKey(e: KeyboardEvent) {
    if (e.key === 'Enter' && composing(e.nativeEvent)) e.preventDefault();
    if (e.key !== 'Tab') return;
    const els = [...(formRef.current?.elements || [])].filter(el => !(el as HTMLInputElement).disabled) as HTMLElement[];
    const [first, last] = [els[0], els[els.length - 1]];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError('');
    setSaving(true);
    const abort = new AbortController();
    abortRef.current = abort;
    try {
      await onSubmit(abort.signal);
    } catch (err: any) {
      if (abort.signal.aborted) return;
      setSaving(false);
      setError(err.message);
      if (inputRef.current) inputRef.current.focus();
      // A list may be on its way in, and it cannot have the focus while the dialog saves.
      else setTimeout(() => (selectRef.current?.value === '' ? selectRef : confirmRef).current?.focus());
    }
  }
  // On a low screen the text above the buttons scrolls, and the error comes last in it.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  const errorId = `${kind}-error`;
  return (
    <Sheet
      role={deleting ? 'alertdialog' : 'dialog'}
      label={heading}
      maxWidth={460}
      typing={!deleting}
      onClose={() => { if (!touched && !saving) cancel(); }}
      fidelity={`${kind}-dialog`}
    >
      <form ref={formRef} onSubmit={submit} onKeyDown={onFormKey} noValidate className="flex flex-col min-h-0">
        <div className="px-3.5 py-2.5 text-[13px] font-semibold border-b border-soft wrap-anywhere">{heading}</div>
        <div className="px-3.5 pt-3.5 pb-1 flex flex-col gap-3 min-h-0 overflow-y-auto">
          {children({ error, saving, clearError: () => setError(''), inputRef, selectRef, errorId })}
          {error && <div ref={errorRef} id={errorId} role="alert" data-fidelity={errorId} className="text-[13px] text-(--prio-high) wrap-anywhere whitespace-pre-line">{error}</div>}
          <div role="status" data-fidelity={`${kind}-waiting`} className="text-[13px] ink-muted empty:hidden">{saving && waiting ? t('columnForm.waiting') : ''}</div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 px-3.5 pt-3 pb-3.5">
          <button type="button" onClick={cancel} disabled={held && saving} className="px-3 py-1.5 text-sm rounded-md surface-2 border border-soft hover:opacity-80 disabled:opacity-60">
            {t('common.cancel')}
          </button>
          <button
            ref={confirmRef}
            type="submit"
            aria-disabled={saving || undefined}
            className="px-4 py-1.5 text-sm rounded-sm font-medium bg-(--accent-strong) text-(--accent-fg) hover:brightness-95 aria-disabled:opacity-60"
          >
            {confirm}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/** The field for the name, the first one in the dialog. */
export function NameInput({ kind, value, form, onChange }: {
  kind: string; value: string; form: FormState; onChange: (value: string) => void;
}) {
  return (
    <div>
      <label htmlFor={`${kind}-name`} className="block text-xs ink-muted mb-1">{t('columnForm.name')}</label>
      <input
        ref={form.inputRef}
        id={`${kind}-name`}
        type="text"
        autoComplete="off"
        value={value}
        readOnly={form.saving}
        onChange={e => { onChange(e.target.value); form.clearError(); }}
        aria-invalid={form.error ? true : undefined}
        aria-describedby={form.error ? form.errorId : undefined}
        className={FIELD_CLASS}
      />
    </div>
  );
}

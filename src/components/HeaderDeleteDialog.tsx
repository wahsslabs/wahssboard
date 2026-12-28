// Confirms that a section heading with cards under it is deleted. Only the heading goes
// away. The dialog says that the cards stay, and which heading they end up under. Esc and a
// click outside cancel. The delete button has focus, so Enter confirms.
import { useEffect, useRef } from 'react';
import Sheet from './Sheet.tsx';
import { t, tn } from '../lib/i18n.ts';

export default function HeaderDeleteDialog({ title, count, above, onConfirm, onCancel }: {
  title: string; count: number;
  // The heading above, or null when there is none.
  above: string | null; onConfirm: () => void; onCancel: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { confirmRef.current?.focus(); }, []);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') { e.stopPropagation(); onCancel(); }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onCancel]);

  const heading = t('headerDelete.heading', { title });
  return (
    <Sheet role="alertdialog" label={heading} maxWidth={460} onClose={onCancel} fidelity="header-delete-dialog">
      <div className="px-3.5 py-2.5 text-[13px] font-semibold border-b border-soft">{heading}</div>
      <div className="px-3.5 pt-3.5 pb-1 text-[13px] ink-muted wrap-anywhere">
        <span data-fidelity="header-delete-text">{tn('headerDelete.body', count)}</span>{' '}
        <span data-fidelity="header-delete-where">{above === null ? tn('headerDelete.toTop', count) : tn('headerDelete.toHeader', count, { header: above })}</span>
      </div>
      <div className="flex flex-wrap justify-end gap-2 px-3.5 pt-3 pb-3.5">
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-1.5 text-sm rounded-md surface-2 border border-soft hover:opacity-80"
        >
          {t('common.cancel')}
        </button>
        <button
          ref={confirmRef}
          type="button"
          onClick={onConfirm}
          className="px-4 py-1.5 text-sm rounded-sm font-medium bg-(--accent-strong) text-(--accent-fg) hover:brightness-95"
        >
          {t('headerDelete.confirm')}
        </button>
      </div>
    </Sheet>
  );
}

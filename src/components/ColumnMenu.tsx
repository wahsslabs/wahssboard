import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon.tsx';
import { stepMenuFocus, useAnchoredPopover } from '../lib/useAnchoredPopover.ts';
import { t } from '../lib/i18n.ts';
import type { ColumnHolds } from '../lib/hiddenColumns.ts';

const MENU_WIDTH = 220;

// Rename and delete a column. Not drawn for the built-in columns that always exist. A
// column with cards or headings cannot be deleted: the row is off and the menu says why.
// `holds` is about the whole column, whatever a filter hides.
export default function ColumnMenu({ column, holds, onRename, onDelete }: {
  column: { id: string; name: string }; holds: ColumnHolds | null;
  onRename: (() => void) | null; onDelete: (() => void) | null;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { menuRef, pos } = useAnchoredPopover({
    open, onClose: () => close(), anchorRef: buttonRef, align: 'right', width: MENU_WIDTH, flip: true, escCapture: true
  });
  const label = t('column.menu', { name: column.name });

  // Focus goes back to the button if it was in the menu. A click outside has already moved
  // it.
  function close() {
    if (menuRef.current?.contains(document.activeElement)) buttonRef.current?.focus({ preventScroll: true });
    setOpen(false);
  }

  const ready = open && !!pos;
  useEffect(() => {
    if (!ready) return;
    // If nothing can be chosen the menu itself takes focus, so that a screen reader reads
    // it.
    (menuRef.current?.querySelector<HTMLElement>('button:not(:disabled)') ?? menuRef.current)?.focus();
  }, [ready]);

  const stop = (e: SyntheticEvent) => e.stopPropagation();
  const blockedId = `column-menu-blocked-${column.id}`;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-column-menu={column.id}
        onClick={() => (open ? close() : setOpen(true))}
        className="w-[26px] h-[26px] rounded-md surface border border-soft ink-muted hover:bg-(--surface-2) hover:text-(--ink) leading-none inline-flex items-center justify-center"
        aria-haspopup="menu"
        aria-expanded={open}
        title={label}
        aria-label={label}
      >
        <Icon name="ellipsis" size={13} />
      </button>
      {ready && createPortal(
        <div
          ref={menuRef}
          role="menu"
          tabIndex={-1}
          data-fidelity="column-menu"
          className="section-move-menu outline-hidden"
          aria-label={label}
          style={{ left: pos.left, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight, width: MENU_WIDTH }}
          onKeyDown={e => { if (stepMenuFocus(e.key, menuRef.current)) e.preventDefault(); }}
          onMouseDown={stop}
          onTouchStart={stop}
          onPointerDown={stop}
        >
          <div className="section-move-head" aria-hidden="true">{column.name}</div>
          {onRename && (
            <button type="button" role="menuitem" data-column-rename="" className="section-move-item" onClick={() => { close(); onRename(); }}>
              <Icon name="pencil" size={14} className="icon" />
              <span className="section-move-item-name">{t('column.rename')}</span>
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              role="menuitem"
              data-column-delete=""
              className="section-move-item"
              disabled={!!holds}
              aria-describedby={holds ? blockedId : undefined}
              onClick={() => { close(); onDelete(); }}
            >
              <Icon name="trash" size={14} className="icon" />
              <span className="section-move-item-name">{t('column.remove')}</span>
              {holds && <span className="toolbar-menu-count">{holds.count}</span>}
            </button>
          )}
          {onDelete && holds && <div id={blockedId} className="column-menu-note">{holds.removeBlocked}</div>}
        </div>,
        document.body
      )}
    </>
  );
}

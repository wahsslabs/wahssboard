// The shell of the dialogs: a sheet from below on a narrow screen, centred on a wide one.
// The caller handles content, Escape and focus.
//
// With `typing` it lies high up on a touch screen instead. The keyboard of a phone covers the lower
// half without changing the size of the page, and when a field is behind it iOS moves the whole
// page and may draw the caret in the wrong place.
//
// In a portal, because `position: fixed` inside a dragged element is counted from that
// element. Events still pass through the portal in React, so clicks, presses and keys are
// stopped here: they must not open the card below or start a drag. Except Esc, which must
// reach the caller's listener on window.
import type { ReactNode, SyntheticEvent, KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';

const stop = (e: SyntheticEvent) => e.stopPropagation();
const stopExceptEsc = (e: KeyboardEvent) => { if (e.key !== 'Escape') e.stopPropagation(); };

export default function Sheet({ role = 'dialog', label, maxWidth = 560, onClose, typing = false, overlayFidelity = undefined, fidelity = undefined, children }: {
  role?: string; label: string; maxWidth?: number; onClose: () => void; typing?: boolean; overlayFidelity?: string; fidelity?: string; children?: ReactNode;
}) {
  return createPortal(
    <div
      data-fidelity={overlayFidelity}
      className={`sheet-backdrop${typing ? ' typing' : ''} fixed inset-0 z-[110] flex items-end sm:items-center justify-center bg-[rgba(0,0,0,0.3)] dark:bg-[rgba(0,0,0,0.5)]`}
      onClick={e => { e.stopPropagation(); onClose(); }}
      onPointerDown={stop}
      onMouseDown={stop}
      onTouchStart={stop}
      onKeyDown={stopExceptEsc}
    >
      <div
        data-fidelity={fidelity}
        role={role}
        aria-modal="true"
        aria-label={label}
        className="sheet surface w-full sm:rounded-xl rounded-t-2xl shadow-xl flex flex-col max-h-[85vh]"
        style={{ maxWidth }}
        onClick={stop}
      >
        <div className="sheet-handle sm:hidden w-9 h-1 rounded-full bg-(--border-strong) mx-auto mt-2" aria-hidden="true" />
        {children}
      </div>
    </div>,
    document.body
  );
}

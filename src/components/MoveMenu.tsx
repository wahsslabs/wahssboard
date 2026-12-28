import { useEffect, useState, type KeyboardEvent, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import Icon, { columnIconName } from './Icon.tsx';
import { stepMenuFocus, useAnchoredPopover } from '../lib/useAnchoredPopover.ts';
import { menuStep } from '../lib/sectionMoveLayout.ts';
import { t, tn } from '../lib/i18n.ts';

const MENU_WIDTH = 248;

// The menu to move a card or a section, in two steps: first the column, then the place in
// it. `menuStep` decides which columns need the second step. The menu only draws; the
// places and their labels come from the caller:
//   groups     [{ columnId, columnName, isSource, slots }] (lib/sectionMoveLayout.ts)
//   slotLabel  (slot) => the text of a place
//   onSelect   (group, slot) => void; the menu does not close itself
//
// Esc is caught first, so that only the menu closes and not the panel under it. Tab closes it
// too. Focus goes
// to the first row when the menu opens and at each step, and back to the button when it
// closes, if it was in the menu.
export default function MoveMenu({ anchorRef, align = 'right', title, count = 0, ariaLabel, groups, slotLabel, onSelect, onClose }: {
    anchorRef: { current: any; }; align?: 'left' | 'right'; title: string;
    count?: number; ariaLabel: string; groups: any[];
    slotLabel: (slot: any) => string;
    onSelect: (group: any, slot: any) => void; onClose: () => void;
  }) {
  const [stepColumnId, setStepColumnId] = useState<string | null>(null);
  // Focus lands on the column that the user went back from.
  const [backFrom, setBackFrom] = useState<string | null>(null);
  const width = Math.min(MENU_WIDTH, window.innerWidth - 16);
  const { menuRef, pos } = useAnchoredPopover({
    open: true, onClose, anchorRef, align, width, flip: true, escCapture: true,
  });
  const stepGroup = stepColumnId ? groups.find(g => g.columnId === stepColumnId) || null : null;

  useEffect(() => {
    if (!pos || !menuRef.current) return;
    const from = stepColumnId === null && backFrom
      ? menuRef.current.querySelector<HTMLElement>(`[data-move-column="${backFrom}"]`)
      : null;
    const target = from || menuRef.current.querySelector<HTMLElement>('button:not(:disabled)');
    if (target) target.focus();
    // `pos` also changes when the window is resized, and focus must not jump then.
  }, [!!pos, stepColumnId]);

  // Focus back to the button if it disappeared with the menu. At cleanup the menu is
  // already gone, so a focus that was in it is on <body>. A focus that has been moved
  // elsewhere is left alone.
  useEffect(() => {
    const anchor = anchorRef.current;
    return () => {
      const active = document.activeElement;
      if ((!active || active === document.body) && anchor && anchor.isConnected) anchor.focus();
    };
  }, []);

  function onKeyDown(e: KeyboardEvent) {
    // The menu is last in the page, so Tab would leave for what is behind the panel.
    if (e.key === 'Tab') { e.preventDefault(); onClose(); return; }
    if (stepMenuFocus(e.key, menuRef.current)) e.preventDefault();
  }

  if (!pos) return null;

  // React events pass through the portal to the heading, and a press in the menu must not
  // start a drag.
  const stop = (e: SyntheticEvent) => e.stopPropagation();

  return createPortal(
    <div
      ref={menuRef}
      className="section-move-menu"
      role="menu"
      aria-label={ariaLabel}
      style={{
        left: pos.left,
        top: pos.top,
        bottom: pos.bottom,
        maxHeight: pos.maxHeight,
      }}
      onKeyDown={onKeyDown}
      onMouseDown={stop}
      onTouchStart={stop}
      onPointerDown={stop}
      onClick={stop}
    >
      {stepGroup === null ? (
        <>
          <div className="section-move-head">
            {t('move.title', { title })}
            {count > 0 && <span className="section-move-count">{tn('move.count', count)}</span>}
          </div>
          {groups.map(group => {
            const step = menuStep(group);
            return (
              <button
                key={group.columnId}
                type="button"
                role="menuitem"
                className="section-move-item"
                data-move-column={group.columnId}
                data-move-step={step}
                disabled={step === 'disabled'}
                onClick={() => {
                  if (step === 'direct') onSelect(group, group.slots[0]);
                  else if (step === 'choose') setStepColumnId(group.columnId);
                }}
              >
                <Icon name={columnIconName(group.columnId)} size={14} className="icon" />
                <span className="section-move-item-name">{group.columnName}</span>
                {group.isSource && <span className="section-move-item-hint">{t('move.here')}</span>}
                {step === 'choose' && <span><Icon name="chevron-right" size={14} className="icon" /></span>}
              </button>
            );
          })}
        </>
      ) : (
        <>
          <button
            type="button"
            role="menuitem"
            className="section-move-item back"
            data-move-back=""
            aria-label={t('move.back', { name: stepGroup.columnName })}
            onClick={() => { setBackFrom(stepGroup.columnId); setStepColumnId(null); }}
          >
            <span><Icon name="chevron-left" size={14} className="icon" /></span>
            <Icon name={columnIconName(stepGroup.columnId)} size={14} className="icon" />
            <span className="section-move-item-name">{stepGroup.columnName}</span>
          </button>
          {stepGroup.slots.map((slot: any, i: number) => (
            <button
              key={i}
              type="button"
              role="menuitem"
              className="section-move-item pos"
              data-move-slot={slot.labelKind || slot.kind}
              onClick={() => onSelect(stepGroup, slot)}
            >
              <span className="section-move-item-name">{slotLabel(slot)}</span>
            </button>
          ))}
        </>
      )}
    </div>,
    document.body,
  );
}

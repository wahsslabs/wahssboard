import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon.tsx';
import { groupProjects, isPinned, searchProjects, sortProjects, SEARCH_FROM } from '../lib/projectTabs.ts';
import { useAnchoredPopover } from '../lib/useAnchoredPopover.ts';
import { useMobileUx } from '../lib/useMobileUx.ts';
import { t, rich, locale } from '../lib/i18n.ts';

const MENU_WIDTH = 300;

// The pinned projects are a group of their own, first, and the others come after in alphabetical
// order. With a mouse the pinned ones have the order of the tabs. On a touch screen, where there
// is no tab row, the one pinned last is at the end, next to the others, so a row moves a short way
// when it is pinned.
// The search has one list, and with only one of the groups there are no headings.
//
// - A click on the row opens the project. One without a tab is then shown in the plus tab.
// - The pin says whether the project has a tab, and changes it. The menu stays open.
//
// With SEARCH_FROM projects or more there is a search field. With a single project there
// are no tabs, so the pins are left out and the foot tells how to add another.
//
// App.tsx owns whether it is open, since several buttons open it. With a mouse it is a
// popover at the button, on a touch screen a sheet from below.
export default function ProjectMenu({ open, onClose, anchorRef, align, projects, current, hiddenProjects, onSelect, onPin, onUnpin }: {
    open: boolean; onClose: () => void; anchorRef: { current: any; }; align: string;
    projects: any[]; current: string; hiddenProjects: Set<string>;
    onSelect: (name: string) => void; onPin: (name: string) => void; onUnpin: (name: string) => void;
  }) {
  const isMobile = useMobileUx();
  const { menuRef, pos } = useAnchoredPopover({
    open, onClose, anchorRef, align, width: MENU_WIDTH, enabled: !isMobile,
    // Pinning can scroll the tab row, but the button that the menu belongs to does not
    // move.
    ignoreScroll: '.tabs-scroll'
  });

  // Stops the page from scrolling behind the sheet. `overflow: hidden` is not enough in iOS
  // Safari.
  useEffect(() => {
    if (!open || !isMobile) return;
    const scrollY = window.scrollY;
    const s = document.body.style;
    const prev = { position: s.position, top: s.top, left: s.left, right: s.right, width: s.width, overflow: s.overflow };
    s.position = 'fixed';
    s.top = `-${scrollY}px`;
    s.left = '0';
    s.right = '0';
    s.width = '100%';
    s.overflow = 'hidden';
    return () => {
      Object.assign(s, prev);
      window.scrollTo(0, scrollY);
    };
  }, [open, isMobile]);

  const single = projects.length === 1;
  const searchable = projects.length >= SEARCH_FROM;
  const [typed, setTyped] = useState('');
  // If the field disappears while the menu is open, its text must not go on hiding
  // projects.
  const query = searchable ? typed : '';
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!open) setTyped(''); }, [open]);
  useLayoutEffect(() => { if (query && scrollRef.current) scrollRef.current.scrollTop = 0; }, [query]);

  const found = searchProjects(sortProjects(projects, locale()), query);
  const groups = !query.trim() && !single ? groupProjects(found, projects.map(p => p.name), hiddenProjects, isMobile) : null;
  const rows = groups ? [...groups.pinned, ...groups.others] : found;
  // Enter in the search field opens the first hit that can be opened.
  const firstHit = query.trim() ? rows.find(p => p.exists) : undefined;

  function clearSearch() {
    setTyped('');
    inputRef.current?.focus();
  }
  // Esc clears the field first. Without text the key reaches useAnchoredPopover, which
  // closes the menu.
  useEffect(() => {
    if (!open || !query) return;
    function onEsc(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      clearSearch();
    }
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [open, query]);

  // The sheet covers the page and says so (aria-modal), so the focus is kept in it. It
  // starts on the sheet itself: in the search field the keyboard would cover the list.
  useEffect(() => {
    if (!open || !isMobile) return;
    const button = anchorRef.current;
    menuRef.current?.focus({ preventScroll: true });
    function onTab(e: KeyboardEvent) {
      const sheet = menuRef.current;
      if (e.key !== 'Tab' || !sheet) return;
      const els = [...sheet.querySelectorAll<HTMLElement>('button:not(:disabled), input')];
      const first = els[0] ?? sheet, last = els[els.length - 1] ?? sheet;
      const active = document.activeElement;
      const inside = els.includes(active as HTMLElement);
      if (e.shiftKey ? !inside || active === first : !inside || active === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
    document.addEventListener('keydown', onTab);
    return () => {
      document.removeEventListener('keydown', onTab);
      // App moves the focus back when it was in the menu. A press on the backdrop has
      // already taken it out.
      if (document.activeElement === document.body) button?.focus();
    };
  }, [open, isMobile, anchorRef, menuRef]);

  // Arrow keys move between the rows. Enter and space are NOT handled here: the focus is on
  // real buttons, and an Enter of our own would change project when the focus is on a pin.
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const popoverReady = open && !isMobile && !!pos;
  // Focus goes to the search field, otherwise to the row of the open project. Not on a
  // touch screen, where the keyboard would cover the list.
  useEffect(() => {
    if (!popoverReady) return;
    const i = rows.findIndex(p => p.name === current);
    const el = rowRefs.current[i >= 0 ? i : 0];
    if (inputRef.current) {
      el?.scrollIntoView({ block: 'nearest' });
      inputRef.current.focus({ preventScroll: true });
    } else if (el) el.focus();
    // Only when it opens: pinning a project must not take the focus from its pin.
  }, [popoverReady]);
  useEffect(() => {
    if (!popoverReady) return;
    function onKey(e: KeyboardEvent) {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      // Only rows that can have focus: a project whose PLAN.md is missing has its button
      // turned off, and the arrow key would get stuck there.
      const els = rowRefs.current.filter(el => el && !el.disabled) as HTMLButtonElement[];
      if (els.length === 0) return;
      const inField = document.activeElement === inputRef.current && !!inputRef.current;
      // In the field, Home, End and arrow up belong to the text. Arrow down goes to the
      // list.
      if (inField && (e.key !== 'ArrowDown' || e.isComposing)) return;
      e.preventDefault();
      // The focus is on the row or on its pin.
      const active = document.activeElement;
      const at = els.findIndex(el => el === active || el.parentElement?.contains(active));
      if (e.key === 'ArrowUp' && at === 0 && inputRef.current) { inputRef.current.focus(); return; }
      let next = at;
      if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = els.length - 1;
      else if (e.key === 'ArrowDown') next = Math.min(els.length - 1, at + 1);
      else next = at < 0 ? 0 : Math.max(0, at - 1);
      els[next].focus();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [popoverReady]);

  if (!open) return null;

  const list = (
    <>
      {rows.length === 0 && (
        <div className="pm-empty" role="status">
          {query.trim() ? t('projects.noMatch', { query: query.trim() }) : t('projects.none')}
        </div>
      )}
      {rows.map((p, i) => {
        const isCurrent = p.name === current;
        const pinned = isPinned(hiddenProjects, p.name);
        const heading = !groups?.pinned.length || !groups.others.length ? null : i === 0 ? t('projects.pinnedGroup') : i === groups.pinned.length ? t('projects.othersGroup') : null;
        return (
          <Fragment key={p.name}>
          {heading && <h2 data-fidelity="pm-group" className="pm-group">{heading}</h2>}
          <div className={`pm-row${isCurrent ? ' current' : ''}${p === firstHit ? ' focused' : ''}`}>
            <button
              type="button"
              ref={el => { rowRefs.current[i] = el; }}
              className="pm-row-main"
              onClick={() => { onSelect(p.name); onClose(); }}
              disabled={!p.exists}
              title={p.exists ? t('projects.open', { name: p.name }) : t('projects.missing')}
            >
              <span data-fidelity="pm-dot" className="pm-dot" style={{ background: p.color || '#888' }} />
              {/* A name of its own for the open project, so that the tests can tell
                  the rows apart. */}
              <span data-fidelity={isCurrent ? 'pm-name-current' : 'pm-name'} className="pm-name">{p.name}</span>
            </button>
            {!single && (
              <button
                type="button"
                data-fidelity={pinned ? 'pm-pin-on' : 'pm-pin'}
                className={`pm-pin${pinned ? ' on' : ''}`}
                aria-pressed={pinned}
                onClick={() => (pinned ? onUnpin(p.name) : onPin(p.name))}
                title={t(pinned ? 'projects.unpin' : 'projects.pin', { name: p.name })}
                aria-label={t(pinned ? 'projects.unpin' : 'projects.pin', { name: p.name })}
              >
                <Icon name="pin" size={isMobile ? 18 : 14} />
              </button>
            )}
          </div>
          </Fragment>
        );
      })}
    </>
  );

  const iconSize = isMobile ? 16 : 13;
  const search = searchable && (
    <div className="pm-search">
      <div className="toolbar-search flex">
        <Icon name="search" size={iconSize} />
        <input
          ref={inputRef}
          type="search"
          enterKeyHint="go"
          autoComplete="off"
          value={typed}
          onChange={e => setTyped(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing || !firstHit) return;
            e.preventDefault();
            onSelect(firstHit.name);
            onClose();
          }}
          placeholder={t('projects.search')}
          aria-label={t('projects.search')}
          className="toolbar-input"
        />
        {typed && (
          <button
            type="button"
            className="toolbar-search-clear"
            onClick={clearSearch}
            title={t('toolbar.clearSearch')}
            aria-label={t('toolbar.clearSearch')}
          >
            <Icon name="x" size={isMobile ? 16 : 12} />
          </button>
        )}
      </div>
    </div>
  );
  const addFoot = single && (
    <div data-fidelity="pm-add" className="pm-add">
      <strong>{t('projects.addTitle')}</strong>
      {rich('projects.addHow', { command: <code>wahss init</code> })}
    </div>
  );

  if (isMobile) {
    return createPortal(
      <div className="pm-overlay" role="dialog" aria-modal="true" aria-label={t('projects.all')}>
        {/* Press to close. */}
        <div className="pm-backdrop" onClick={onClose} aria-hidden="true" />
        <div ref={menuRef} tabIndex={-1} data-fidelity="pm-panel" className={`outline-hidden pm-panel pm-sheet${searchable ? ' searchable' : ''}`}>
          <div data-fidelity="pm-handle" className="pm-handle" aria-hidden="true" />
          {search}
          <div ref={scrollRef} className="pm-scroll">{list}</div>
          {addFoot}
        </div>
      </div>,
      document.body
    );
  }

  // Not before the button has been measured, otherwise it flashes in the corner of the
  // window.
  if (!pos) return null;
  return createPortal(
    <div
      ref={menuRef}
      role="dialog"
      aria-label={t('projects.all')}
      data-fidelity="pm-panel"
      className="pm-panel pm-popover"
      style={{ left: pos.left, top: pos.top }}
    >
      {search}
      <div ref={scrollRef} className="pm-scroll">{list}</div>
      {addFoot || (
        <div data-fidelity="pm-foot" className="pm-foot">
          {rich('projects.menuFoot', { pin: <Icon name="pin" size={11} className="pm-foot-pin" /> })}
          <div>{t('projects.tabsHint')}</div>
        </div>
      )}
    </div>,
    document.body
  );
}

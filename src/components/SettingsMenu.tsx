import { useCallback, useEffect, useRef, useState, type FocusEvent } from 'react';
import { createPortal } from 'react-dom';
import Icon, { columnIconName } from './Icon.tsx';
import { columnHolds } from '../lib/hiddenColumns.ts';
import { columnActions } from '../lib/columnForm.ts';
import AboutDialog from './AboutDialog.tsx';
import type { ColumnDialogTarget } from './ColumnDialog.tsx';
import TeamSettings from './TeamSettings.tsx';
import type { TeamDialogTarget } from './TeamDialog.tsx';
import type { TeamOp } from '../lib/team.ts';
import { assignedDefaultOptions, assignedForNew } from '../lib/assigned.ts';
import { useTeam } from '../lib/useTeam.ts';
import { THEME_OPTIONS } from '../lib/theme.ts';
import { useAnchoredPopover } from '../lib/useAnchoredPopover.ts';
import { DONE_KEEP_CHOICES } from '../lib/doneKeep.ts';
import { BOARD_NAME_MAX, normalizeBoardName } from '../lib/settings.ts';
import { useMobileUx } from '../lib/useMobileUx.ts';
import { t, tn, languageOptions } from '../lib/i18n.ts';

const MENU_WIDTH = 264;
// What is seen of the menu below a field that is typed in.
const FIELD_ROOM = 64;

// The short name of a column that is not in PLAN.md: the menu has little room.
const shortLabel = (name: string) => name.split(' / ')[0].split(' (')[0];

// The header follows what is typed. The field has the text as typed, since a space at the end is
// not part of the name.
function BoardNameRow({ name, onChange }: { name: string; onChange: (name: string) => void }) {
  const [typed, setTyped] = useState(name);
  const shown = normalizeBoardName(typed) === name ? typed : name;
  return (
    <label className="settings-row">
      <span>{t('settings.boardName')}</span>
      <input
        type="text"
        data-fidelity="settings-board-name"
        className="toolbar-select settings-board-name"
        value={shown}
        maxLength={BOARD_NAME_MAX}
        autoComplete="off"
        placeholder={t('settings.boardNameNone')}
        onChange={e => { setTyped(e.target.value); onChange(normalizeBoardName(e.target.value)); }}
      />
    </label>
  );
}

// The settings: who a new card is assigned to, theme and language, how many cards Done
// keeps, the names (TeamSettings.tsx), and for the project the columns. Two headings say what is
// for all projects and what is only for the one that is open.
//
// TWO PORTALS, each for a reason:
// 1. Board draws this component INTO the header (`headerActionsEl` in App.tsx), because the
//   button belongs there and the columns are in Board.
// 2. The menu goes on to <body>. The header and the tab row have the same z-index and the
//   tab row comes later, so a menu inside the header would end up UNDER it.
//
// Notes:
// - The default assignee only fills in the form for a new card. Cards from the command line
//   or MCP are not affected.
// - Done applies to all projects and decides what the server archives, so the choice is
//   saved at once, and a refused value is shown here.
// - A column with cards cannot be hidden. This is the only place where a column is
//   renamed or deleted.
// - `board` is null until it has loaded, and the columns are not shown until then.
export default function SettingsMenu({ settings, onSettingsChange, doneKeep, onDoneKeepChange, board, hiddenColIds, onToggleColHidden, onAddColumn, onColumnDialog, projectName, onTeamOp, onTeamDialog, onLateError }: {
  settings: { defaultAssigned: string; theme: string; language: string; boardName: string };
  onSettingsChange: (patch: { defaultAssigned?: string; theme?: string; language?: string; boardName?: string }) => void;
  doneKeep: number; onDoneKeepChange: (value: number) => Promise<void>;
  board: { columns: { id: string; name: string; custom?: boolean; cards?: unknown }[]; togglableColumns?: { id: string; name: string }[] } | null;
  hiddenColIds: Set<string>; onToggleColHidden: (columnId: string) => void; onAddColumn: (columnId: string) => void;
  onColumnDialog: (target: ColumnDialogTarget) => void;
  projectName: string; onTeamOp: (op: TeamOp) => Promise<void>; onTeamDialog: (target: TeamDialogTarget) => void;
  // For an error that comes after the menu has been closed.
  onLateError: (message: string) => void;
}) {
  const team = useTeam();
  const mobileUx = useMobileUx();
  const [open, setOpen] = useState(false);
  const [doneKeepError, setDoneKeepError] = useState('');
  function chooseDoneKeep(value: number) {
    setDoneKeepError('');
    onDoneKeepChange(value).catch(e => setDoneKeepError(e.message || t('error.save')));
  }
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { menuRef, pos } = useAnchoredPopover({
    open,
    onClose: () => close(),
    anchorRef: buttonRef,
    align: 'right',
    width: MENU_WIDTH
  });
  // The menu is last in the document, so without moving the focus the keyboard would reach
  // it after the whole board. Focus goes back to the button if it was in the menu.
  function close() {
    if (menuRef.current?.contains(document.activeElement)) buttonRef.current?.focus({ preventScroll: true });
    setOpen(false);
  }
  // On a touch screen the menu is short from the first field that is typed in (index.css), so that
  // the field can be scrolled up from under the keyboard. It stays short until it closes: if it
  // grew when the field is left, a tap on a button would miss, since the button moves. The field
  // moves no more than it has to, with room for the text below it.
  function onFieldFocus(e: FocusEvent) {
    const field = e.target, menu = menuRef.current;
    if (!mobileUx || !menu || !(field instanceof HTMLInputElement) || field.type !== 'text') return;
    menu.classList.add('typed-in');
    const f = field.getBoundingClientRect(), m = menu.getBoundingClientRect();
    menu.scrollTop += Math.max(0, f.bottom + FIELD_ROOM - m.bottom) || Math.min(0, f.top - 8 - m.top);
  }
  const ready = open && !!pos;
  useEffect(() => { if (ready) menuRef.current?.focus({ preventScroll: true }); }, [ready]);
  const [about, setAbout] = useState(false);
  const closeAbout = useCallback(() => {
    setAbout(false);
    buttonRef.current?.focus({ preventScroll: true });
  }, []);
  function openTeamDialog(target: TeamDialogTarget) {
    setOpen(false);
    onTeamDialog(target);
  }
  function openDialog(target: ColumnDialogTarget) {
    setOpen(false);
    onColumnDialog(target);
  }

  // The server decides which columns are optional. The list here is for an older server
  // that does not send it.
  const togglableDefs = board
    ? (board.togglableColumns || [
        { id: 'discovery', name: 'Discovery' },
        { id: 'waiting', name: 'Waiting' },
        { id: 'later', name: 'Later' }
      ])
    : [];
  const togglableIds = new Set(togglableDefs.map(d => d.id));
  // A custom column can be hidden like the optional ones.
  const togglableColumns = board ? board.columns.filter(c => togglableIds.has(c.id) || c.custom === true) : [];
  const missingColumns = board ? togglableDefs.filter(d => !board.columns.find(c => c.id === d.id)) : [];

  return (
    <>
      <button
        type="button"
        ref={buttonRef}
        data-fidelity="settings-button"
        className="header-btn"
        onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('settings.title')}
        title={t('settings.title')}
      >
        <Icon name="settings" size={15} />
        <span className="header-btn-label">{t('settings.title')}</span>
      </button>
      {open && pos && createPortal(
        <div
          ref={menuRef}
          data-fidelity="settings-menu"
          role="dialog"
          aria-label={t('settings.title')}
          tabIndex={-1}
          onFocus={onFieldFocus}
          className="toolbar-menu settings-menu outline-hidden"
          style={{ position: 'fixed', left: pos.left, top: pos.top, right: 'auto', zIndex: 80 }}
        >
          <div role="group" aria-labelledby="settings-all">
            <div id="settings-all" className="settings-scope">{t('settings.allProjects')}</div>
            <div className="toolbar-menu-head">{t('settings.newCards')}</div>
            <label className="settings-row" data-fidelity="settings-row">
              <span>{t('settings.defaultAssigned')}</span>
              <select
                data-fidelity="settings-default-assigned"
                className="toolbar-select"
                value={assignedForNew(settings.defaultAssigned, team)}
                onChange={e => onSettingsChange({ defaultAssigned: e.target.value })}
              >
                {assignedDefaultOptions(team).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
            <div className="toolbar-menu-head divided">Done</div>
            <label className="settings-row">
              <span>{t('settings.keepInDone')}</span>
              <select
                data-fidelity="settings-done-keep"
                className="toolbar-select"
                value={doneKeep}
                onChange={e => chooseDoneKeep(Number(e.target.value))}
              >
                {DONE_KEEP_CHOICES.map(n => <option key={n} value={n}>{tn('settings.cardCount', n)}</option>)}
              </select>
            </label>
            <div className="settings-hint">{t('settings.doneHint')}</div>
            {doneKeepError && <div data-fidelity="settings-done-keep-error" className="settings-hint text-(--prio-high)">{doneKeepError}</div>}
            <div className="toolbar-menu-head divided">{t('settings.appearance')}</div>
            <label className="settings-row">
              <span>{t('settings.theme')}</span>
              <select
                data-fidelity="settings-theme"
                className="toolbar-select"
                value={settings.theme}
                onChange={e => onSettingsChange({ theme: e.target.value })}
              >
                {THEME_OPTIONS.map(o => <option key={o.value} value={o.value}>{t(o.labelKey)}</option>)}
              </select>
            </label>
            <label className="settings-row">
              <span>{t('settings.language')}</span>
              <select
                data-fidelity="settings-language"
                className="toolbar-select"
                value={settings.language}
                onChange={e => onSettingsChange({ language: e.target.value })}
              >
                {languageOptions().map(o => <option key={o.value} value={o.value} lang={o.lang}>{o.label}</option>)}
              </select>
            </label>
            <BoardNameRow name={settings.boardName} onChange={boardName => onSettingsChange({ boardName })} />
            {/* The header of a touch screen has no room for the name. */}
            {mobileUx && <div className="settings-hint">{t('settings.boardNameHint')}</div>}
            {board && <TeamSettings team={team} onSave={onTeamOp} onLateError={onLateError} onDialog={openTeamDialog} />}
          </div>
          {board && (
            <div role="group" aria-labelledby="settings-project">
              <div id="settings-project" className="settings-scope">{t('settings.onlyProject', { project: projectName })}</div>
              <div className="toolbar-menu-head">{t('settings.extraColumns')}</div>
              <div className="settings-hint">{t('settings.columnsHint')}</div>
              {togglableColumns.map(col => {
                // Counted as in colsToUnhide: a column that is always shown again must not have
                // a box that can be unticked.
                const holds = columnHolds(col);
                const can = columnActions(col, togglableIds);
                return (
                  <div key={col.id} className="toolbar-menu-row" data-fidelity="settings-col-row">
                    <label
                      className={`toolbar-menu-check${holds ? ' forced' : ''}`}
                      title={holds?.hint}
                    >
                      <input
                        type="checkbox"
                        checked={!!holds || !hiddenColIds.has(col.id)}
                        disabled={!!holds}
                        onChange={() => onToggleColHidden(col.id)}
                      />
                      <Icon name={columnIconName(col.id)} size={13} />
                      <span className="toolbar-menu-name" title={col.name}>{col.name}</span>
                      {holds && <span className="toolbar-menu-count">{holds.count}</span>}
                    </label>
                    {can.rename && (
                      <button
                        type="button"
                        data-column-rename=""
                        className="settings-col-btn"
                        onClick={() => openDialog({ action: 'rename', column: col })}
                        title={t('column.renameNamed', { name: col.name })}
                        aria-label={t('column.renameNamed', { name: col.name })}
                      >
                        <Icon name="pencil" size={13} />
                      </button>
                    )}
                    {can.remove && !holds && (
                      <button
                        type="button"
                        data-column-delete=""
                        className="settings-col-btn"
                        onClick={() => openDialog({ action: 'delete', column: col })}
                        title={t('column.removeNamed', { name: col.name })}
                        aria-label={t('column.removeNamed', { name: col.name })}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    )}
                  </div>
                );
              })}
              {missingColumns.map(def => (
                <button
                  key={def.id}
                  type="button"
                  data-fidelity="settings-col-add"
                  className="toolbar-menu-row add-col"
                  onClick={() => onAddColumn(def.id)}
                  title={t('settings.addColumnTitle', { name: shortLabel(def.name) })}
                >
                  <Icon name="plus" size={13} className="add-col-plus" />
                  <Icon name={columnIconName(def.id)} size={13} />
                  <span>{shortLabel(def.name)}</span>
                  <span className="toolbar-menu-count">{t('settings.addColumn')}</span>
                </button>
              ))}
              <button
                type="button"
                data-fidelity="settings-col-new"
                className="toolbar-menu-row add-col"
                onClick={() => openDialog({ action: 'add' })}
              >
                <Icon name="plus" size={13} className="add-col-plus" />
                <span>{t('settings.newColumn')}</span>
              </button>
              <div className="toolbar-menu-foot">
                {t('settings.footnote')}
              </div>
            </div>
          )}
          <button
            type="button"
            data-fidelity="settings-about"
            className="toolbar-menu-row add-col settings-about"
            onClick={() => { setOpen(false); setAbout(true); }}
          >
            {t('about.title')}
          </button>
        </div>,
        document.body
      )}
      {about && <AboutDialog onClose={closeAbout} />}
    </>
  );
}

// The names in the settings menu. First the two that most projects need, the user's own and the
// agent's, as fields. Under them, folded away until somebody has been added, the list where more
// people and agents are added, renamed and removed (TeamDialog.tsx).
//
// The names belong to the project and are saved in its PLAN.md, so the section says both.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import Icon from './Icon.tsx';
import type { TeamDialogTarget } from './TeamDialog.tsx';
import { nameOf, renameOp, usualName, type Team, type TeamMember, type TeamOp } from '../lib/team.ts';
import { t } from '../lib/i18n.ts';

const KINDS = ['person', 'agent'] as const;
type Save = (op: TeamOp) => Promise<void>;

// Saved with Enter and when the field is left, also by closing the menu. An empty field is the usual
// name, so the line in PLAN.md is removed. An error that comes when the menu is closed goes to
// `onLateError`: the text is gone, and it must not look saved. The project may have been changed
// by then, so App shows it, with the name of the project.
function NameField({ label, member, onSave, onLateError }: { label: string; member: TeamMember; onSave: Save; onLateError: (message: string) => void }) {
  // null: not changed, and the field shows the name in the file.
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const shown = useRef(true);
  const busy = useRef(false);

  // A text that was refused is only sent again with Enter.
  async function save({ again = false } = {}) {
    if (busy.current || text === null || (error && !again)) return;
    const op = renameOp(member, text);
    if (!op) { setText(null); return; }
    busy.current = true;
    setError('');
    setSaving(true);
    try {
      await onSave(op);
      if (shown.current) setText(null);
    } catch (e: any) {
      if (shown.current) setError(e.message); else onLateError(e.message);
    }
    busy.current = false;
    setSaving(false);
  }
  const saveRef = useRef(save);
  useEffect(() => { saveRef.current = save; });
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; void saveRef.current(); };
  }, []);

  function onKeyDown(e: KeyboardEvent) {
    // Enter and Escape belong to the input method while a character is being composed.
    if (e.nativeEvent.isComposing) {
      if (e.key === 'Escape') { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); }
      return;
    }
    if (e.key === 'Enter') { e.preventDefault(); void save({ again: true }); }
    // The first Escape takes the text back, the next one closes the menu.
    if (e.key === 'Escape' && text !== null && !saving) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); setText(null); setError(''); }
  }
  const id = `settings-name-${member.id}`;
  return (
    <>
      <div className="settings-row">
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          type="text"
          autoComplete="off"
          className="toolbar-select settings-name"
          placeholder={usualName(member.id)}
          value={text ?? member.name ?? ''}
          readOnly={saving}
          onChange={e => { setText(e.target.value); setError(''); }}
          onKeyDown={onKeyDown}
          onBlur={() => void save()}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${error ? `${id}-error ` : ''}settings-names-hint`}
        />
      </div>
      {error && <div id={`${id}-error`} role="alert" className="settings-hint text-(--prio-high) wrap-anywhere">{error}</div>}
    </>
  );
}

export default function TeamSettings({ project, team, onSave, onLateError, onDialog }: {
  project: string; team: Team; onSave: Save; onLateError: (message: string) => void; onDialog: (target: TeamDialogTarget) => void;
}) {
  const others = [...team.values()].filter(m => m.id !== 'human' && m.id !== 'code');
  const [open, setOpen] = useState(others.some(m => m.name));
  return (
    <>
      <div className="toolbar-menu-head divided wrap-anywhere">{t('team.heading', { project })}</div>
      <NameField label={t('team.yourName')} member={team.get('human')!} onSave={onSave} onLateError={onLateError} />
      <NameField label={t('team.agentName')} member={team.get('code')!} onSave={onSave} onLateError={onLateError} />
      <div id="settings-names-hint" className="settings-hint">{t('team.hint')}</div>
      <button type="button" data-fidelity="settings-team-more" className="toolbar-menu-row add-col" aria-expanded={open} aria-controls="settings-team" onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
        <span>{t('team.more')}</span>
      </button>
      <div id="settings-team" hidden={!open}>
        {others.map(m => (
          <div key={m.id} className="toolbar-menu-row" data-fidelity="settings-team-row">
            <Icon name={m.icon} size={13} />
            <span className="toolbar-menu-name flex-1" title={nameOf(m)}>{nameOf(m)}</span>
            <button type="button" className="settings-col-btn" onClick={() => onDialog({ action: 'rename', member: m })} title={t('column.renameNamed', { name: nameOf(m) })} aria-label={t('column.renameNamed', { name: nameOf(m) })}>
              <Icon name="pencil" size={13} />
            </button>
            {m.name && (
              <button type="button" className="settings-col-btn" onClick={() => onDialog({ action: 'delete', member: m })} title={t(m.builtIn ? 'team.removeNameNamed' : 'column.removeNamed', { name: nameOf(m) })} aria-label={t(m.builtIn ? 'team.removeNameNamed' : 'column.removeNamed', { name: nameOf(m) })}>
                <Icon name="trash" size={13} />
              </button>
            )}
          </div>
        ))}
        {KINDS.map(kind => (
          <button key={kind} type="button" data-fidelity={`settings-team-new-${kind}`} className="toolbar-menu-row add-col" onClick={() => onDialog({ action: 'add', kind })}>
            <Icon name="plus" size={13} className="add-col-plus" />
            <span>{t(kind === 'person' ? 'team.newPersonButton' : 'team.newAgentButton')}</span>
          </button>
        ))}
      </div>
    </>
  );
}

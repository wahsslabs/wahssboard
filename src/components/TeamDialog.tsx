// Adds, renames or removes somebody in the list of people and agents. The dialog itself is
// FormDialog.tsx.
//
// The server makes the id from the name. The field for it is only shown when the server says that
// one must be written, for example for a name that is not in the letters a to z.
import { useState } from 'react';
import FormDialog, { NameInput, FIELD_CLASS } from './FormDialog.tsx';
import { nameOf, renameOp, usualName, type TeamMember, type TeamOp } from '../lib/team.ts';
import { t } from '../lib/i18n.ts';

export type TeamDialogTarget = { action: 'add'; kind: 'person' | 'agent' } | { action: 'rename' | 'delete'; member: TeamMember };
const NEEDS_ID = ['team-id-needed', 'team-id-signs', 'team-id-taken', 'team-id-on-cards'];

export default function TeamDialog({ target, waiting, onSubmit, onDone }: {
  target: TeamDialogTarget; waiting: boolean;
  // Rejected with an Error whose message is shown as it is, and the server's `code`.
  onSubmit: (op: TeamOp, signal: AbortSignal) => Promise<void>;
  onDone: () => void;
}) {
  const member = target.action === 'add' ? null : target.member;
  const startName = target.action === 'rename' ? target.member.name ?? '' : '';
  const [name, setName] = useState(startName);
  const [id, setId] = useState('');
  const [askId, setAskId] = useState(false);

  function opFor(): TeamOp | null {
    if (target.action === 'add') return { action: 'add', kind: target.kind, name, ...(id.trim() && { id: id.trim() }) };
    if (target.action === 'delete') return { action: 'delete', member: target.member };
    return renameOp(target.member, name);
  }
  async function submit(signal: AbortSignal) {
    const op = opFor();
    try {
      if (op) await onSubmit(op, signal);
    } catch (e: any) {
      if (NEEDS_ID.includes(e.code)) setAskId(true);
      throw e;
    }
    if (!signal.aborted) onDone();
  }

  const heading = target.action === 'add' ? t(target.kind === 'person' ? 'team.newPerson' : 'team.newAgent')
    : target.action === 'rename' ? t('columnForm.renameHeading', { name: nameOf(target.member) })
      : t(target.member.builtIn ? 'team.removeNameHeading' : 'team.removeHeading', { name: nameOf(target.member) });
  return (
    <FormDialog
      kind="team"
      heading={heading}
      confirm={target.action === 'add' ? t('team.add') : target.action === 'rename' ? t('columnForm.rename') : t(target.member.builtIn ? 'team.removeName' : 'team.remove')}
      deleting={target.action === 'delete'}
      touched={name !== startName || id !== ''}
      waiting={waiting}
      onSubmit={submit}
      onCancel={onDone}
    >
      {form => target.action === 'delete' ? (
        <div className="text-[13px] ink-muted wrap-anywhere">
          {member!.builtIn ? t('team.removeNameBody', { name: usualName(member!.id) }) : t('team.removeBody', { id: member!.id })}
        </div>
      ) : (
        <>
          <NameInput kind="team" value={name} placeholder={member?.builtIn ? usualName(member.id) : undefined} form={form} onChange={setName} />
          {askId && (
            <div>
              <label htmlFor="team-id" className="block text-xs ink-muted mb-1">{t('team.id')}</label>
              <input
                id="team-id"
                type="text"
                autoFocus
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={id}
                readOnly={form.saving}
                onChange={e => { setId(e.target.value); form.clearError(); }}
                aria-describedby={form.error ? form.errorId : undefined}
                className={FIELD_CLASS}
              />
            </div>
          )}
        </>
      )}
    </FormDialog>
  );
}

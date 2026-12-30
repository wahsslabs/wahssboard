// Adds, renames or removes somebody in the list of people and agents. The dialog itself is
// FormDialog.tsx.
//
// The server makes the id from the name. The field for it is only shown when the server says that
// one must be written, for example for a name that is not in the letters a to z.
//
// Somebody who has cards outside Done is only removed when somebody else gets them. Nobody is chosen
// from the start: a slip would move every card, and there is no undo.
//
// The built-in ones are not here: they have a field each in the settings (TeamSettings.tsx).
import { useEffect, useState } from 'react';
import FormDialog, { NameInput, FIELD_CLASS } from './FormDialog.tsx';
import { getTeam } from '../lib/api.ts';
import { nameOf, openCardsOf, renameOp, type OpenCards, type TeamMember, type TeamOp } from '../lib/team.ts';
import { useTeam } from '../lib/useTeam.ts';
import { t, tn } from '../lib/i18n.ts';

export type TeamDialogTarget = { action: 'add'; kind: 'person' | 'agent' } | { action: 'rename' | 'delete'; member: TeamMember };
// How long the dialog is held for an answer. The server moved 330 cards in 0.13 s.
const ANSWER_LIMIT_MS = 60_000;
const NEEDS_ID = ['team-id-needed', 'team-id-signs', 'team-id-taken', 'team-id-on-cards'];

export default function TeamDialog({ target, onSubmit, onDone }: {
  target: TeamDialogTarget;
  // Rejected with an Error whose message is shown as it is, the server's `code` and `counts`, the list
  // with how many cards everybody has.
  onSubmit: (op: TeamOp, signal: AbortSignal) => Promise<void>;
  onDone: () => void;
}) {
  const startName = target.action === 'rename' ? target.member.name ?? '' : '';
  const [name, setName] = useState(startName);
  const [id, setId] = useState('');
  const [askId, setAskId] = useState(false);

  // null until somebody is to get the cards. It is never null again: after a try that moved some of
  // them no card may be seen, when the project that is left is committing.
  const [open, setOpen] = useState<OpenCards | null>(null);
  const [giveTo, setGiveTo] = useState('');
  const team = useTeam();
  const removed = target.action === 'delete' ? target.member.id : null;
  function countCards(list: unknown) {
    const now = openCardsOf(list, removed ?? '');
    if (now) setOpen(before => (now.cards > 0 || before ? now : null));
  }
  useEffect(() => {
    if (removed === null) return;
    let shown = true;
    // Without an answer the dialog asks as if there were no cards, and the server refuses if there are.
    getTeam().then(answer => { if (shown) countCards(answer.team); }, () => {});
    return () => { shown = false; };
  }, []);

  function opFor(): TeamOp | null {
    if (target.action === 'add') return { action: 'add', kind: target.kind, name, ...(id.trim() && { id: id.trim() }) };
    if (target.action === 'delete') return { action: 'delete', member: target.member, ...(open && { giveTo }) };
    return renameOp(target.member, name);
  }
  async function submit(signal: AbortSignal) {
    if (open && !giveTo) throw new Error(t('team.chooseFirst'));
    const op = opFor();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (op) {
        const sent = onSubmit(op, signal);
        await (open ? Promise.race([sent, new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(t('team.noAnswer'))), ANSWER_LIMIT_MS); })]) : sent);
      }
    } catch (e: any) {
      if (NEEDS_ID.includes(e.code)) setAskId(true);
      countCards(e.counts);
      throw e;
    } finally { clearTimeout(timer); }
    if (!signal.aborted) onDone();
  }

  const heading = target.action === 'add' ? t(target.kind === 'person' ? 'team.newPerson' : 'team.newAgent')
    : target.action === 'rename' ? t('columnForm.renameHeading', { name: nameOf(target.member) })
      : t('team.removeHeading', { name: nameOf(target.member) });
  return (
    <FormDialog
      kind="team"
      heading={heading}
      confirm={target.action === 'add' ? t('team.add') : target.action === 'rename' ? t('columnForm.rename') : open ? t('team.giveAndRemove') : t('team.remove')}
      deleting={target.action === 'delete'}
      touched={name !== startName || id !== '' || giveTo !== ''}
      waiting={false}
      held={giveTo !== ''}
      onSubmit={submit}
      onCancel={onDone}
    >
      {form => target.action === 'delete' && open ? (
        <>
          {open.cards > 0 && (
            <div data-fidelity="team-cards" className="text-[13px] ink-muted wrap-anywhere">
              {t('team.giveBody', { name: nameOf(target.member), cards: tn('team.openCards', open.cards), projects: tn('team.projectCount', open.projects) })}
            </div>
          )}
          <div>
            <label htmlFor="team-give-to" className="block text-xs ink-muted mb-1">{t('team.giveTo')}</label>
            <select
              ref={form.selectRef}
              id="team-give-to"
              value={giveTo}
              disabled={form.saving}
              onChange={e => { setGiveTo(e.target.value); form.clearError(); }}
              aria-invalid={form.error && !giveTo ? true : undefined}
              aria-describedby={form.error ? form.errorId : undefined}
              className={FIELD_CLASS}
            >
              <option value="">{t('team.choose')}</option>
              {[...team.values()].filter(m => m.id !== removed).map(m => <option key={m.id} value={m.id}>{nameOf(m)}</option>)}
            </select>
          </div>
        </>
      ) : target.action === 'delete' ? (
        // The error says why it cannot be done, and what happens when it can is then only in the way.
        !form.error && <div className="text-[13px] ink-muted wrap-anywhere">{target.member.id === target.member.name?.toLowerCase() ? t('team.removeBodySame') : t('team.removeBody', { id: target.member.id })}</div>
      ) : (
        <>
          <NameInput kind="team" value={name} form={form} onChange={setName} />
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

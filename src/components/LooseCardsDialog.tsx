// Asks for a heading for the cards at the top of a column, before a section is moved there
// (lib/looseCards.ts). The dialog itself is FormDialog.tsx.
import { useState } from 'react';
import FormDialog, { NameInput } from './FormDialog.tsx';
import type { LooseMove } from '../lib/looseCards.ts';
import { t, tn } from '../lib/i18n.ts';

export default function LooseCardsDialog({ move, waiting, onSubmit, onDone }: {
  move: LooseMove; waiting: boolean;
  // Rejected with an Error whose message is shown as it is.
  onSubmit: (move: LooseMove, title: string, signal: AbortSignal) => Promise<void>;
  // Also when it was cancelled.
  onDone: () => void;
}) {
  // A name from the start, so that Enter is enough, also when the keyboard of a phone does not
  // open by itself.
  const [startName] = useState(() => t('looseCards.defaultName'));
  const [name, setName] = useState(startName);

  async function submit(signal: AbortSignal) {
    const title = name.trim();
    if (!title) throw new Error(t('looseCards.nameEmpty'));
    await onSubmit(move, title, signal);
    if (!signal.aborted) onDone();
  }

  return (
    <FormDialog
      kind="loose-cards"
      heading={tn('looseCards.heading', move.count)}
      confirm={t('looseCards.move')}
      touched={name !== startName}
      waiting={waiting}
      onSubmit={submit}
      onCancel={onDone}
    >
      {form => (
        <>
          <div data-fidelity="loose-cards-text" className="text-[13px] ink-muted wrap-anywhere">
            {tn('looseCards.body', move.count, { column: move.columnName, title: move.title })}
          </div>
          <NameInput kind="loose-cards" value={name} form={form} onChange={setName} />
        </>
      )}
    </FormDialog>
  );
}

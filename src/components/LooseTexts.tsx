import { t } from '../lib/i18n.ts';
import { grow } from './CardComments.tsx';
import { slotKind, slotKey, type LooseText, type Slot } from '../lib/rowEdits.ts';

// Text from a row field that is not saved and has no field to be in: the write failed, the
// page was reloaded while it was on its way, or the row is gone.
export default function LooseTexts({ texts, canSend, onWrite, onDiscard, onSend }: {
  texts: ReadonlyArray<LooseText>;
  // The row can be locked by another write right now.
  canSend: (slot: Slot) => boolean;
  onWrite: (id: string, text: string) => void;
  onDiscard: (id: string) => void;
  onSend: (id: string, slot: Slot) => void;
}) {
  if (texts.length === 0) return null;
  return (
    <section className="panel-section" data-testid="loose-texts">
      {texts.map(e => {
        const comment = slotKind(e.slot) === 'comment';
        const { to } = e;
        const blocked = !to || e.text.trim() === '' || !canSend(to);
        const go = () => { if (to && !blocked) onSend(e.id, to); };
        const props = {
          className: 'panel-input',
          'aria-label': t(comment ? 'comments.text' : 'panel.checklistItemText'),
          value: e.text,
          onChange: (ev: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onWrite(e.id, ev.target.value),
          // The event stops here, otherwise the panel would save or close.
          onKeyDown: (ev: React.KeyboardEvent) => {
            const enter = ev.key === 'Enter' && (!comment || ev.metaKey || ev.ctrlKey);
            if (!enter && ev.key !== 'Escape') return;
            ev.preventDefault(); ev.stopPropagation(); ev.nativeEvent.stopImmediatePropagation();
            if (enter) go();
          },
        };
        return (
          <div key={e.id} className="row-orphan" data-testid="row-orphan">
            <div className="panel-section-note" role="status">
              {t(e.same ? 'panel.looseSame' : e.why === 'markdown' ? 'panel.checklistStranded' : e.why === 'unsaved' ? 'panel.looseText' : comment ? 'comments.orphan' : 'panel.checklistOrphan')}
            </div>
            {e.from !== undefined && <div className="panel-section-note">{t('panel.looseFrom', { text: e.from })}</div>}
            {comment ? <textarea {...props} ref={grow} onInput={ev => grow(ev.currentTarget)} /> : <input type="text" {...props} />}
            <div className="comment-edit-actions">
              <button type="button" className="btn" data-testid="row-orphan-discard" onClick={() => onDiscard(e.id)}>{t('panel.discard')}</button>
              {to && (
                <button type="button" className="btn" data-testid="row-orphan-save" disabled={blocked} onClick={go}>
                  {t(e.same ? 'panel.saveAnyway' : slotKey(e.slot) !== null && slotKey(to) === null ? 'panel.saveAsNew' : 'common.retry')}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}

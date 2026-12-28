import { useRef, useState } from 'react';
import Icon from './Icon.tsx';
import { t } from '../lib/i18n.ts';
import { NEWEST, shortTime, authorOf, editableComment, type Comment } from '../lib/comments.ts';
import type { Team } from '../lib/team.ts';
import { safeHtml } from '../lib/safeHtml.ts';
import type { Rows, Slot } from '../lib/rowEdits.ts';
import type { ItemChange } from '../lib/pendingSaves.ts';

// The comments of the card, newest first as in the file, with the field for a new one on
// top.
//
// Each change is a write of its own of ONE line in the file, as for a checklist item. The
// server sets author and time. A new comment passes the card's lock, a change and a
// deletion obey it.
//
// What is in the fields is stored in lib/rowStore.ts, not in the component. A row whose
// text is on its way is locked (`pending`, lib/pendingSaves.ts) and has no pencil and no
// bin.
export type RowProps = {
  rows: Rows;
  // A commit hook has paused the writes: a locked row says that it waits.
  waiting: boolean;
  onWrite: (id: string, text: string) => void;
  onOpen: (slot: Slot, from: string) => void;
  onDiscard: (id: string) => void;
  onSend: (id: string) => void;
};

// The fields grow with their text, in browsers without `field-sizing: content` through the
// height set here.
export const grow = (el: HTMLTextAreaElement | null) => {
  if (!el || (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content'))) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight + 2}px`;
};

export default function CardComments({ comments, team, disabled, rows, waiting, onWrite, onOpen, onDiscard, onSend, onChange }: RowProps & {
  comments: ReadonlyArray<Comment>;
  team: Team;
  // Read only: the comments are shown but cannot be changed.
  disabled?: boolean;
  // Deleting, a write without a text.
  onChange: (change: ItemChange) => Promise<unknown>;
}) {
  const [all, setAll] = useState(false);
  const section = useRef<HTMLElement>(null);
  const newText = rows['comment:new']?.text ?? '';
  const editOf = (c: Comment) => (disabled ? undefined : rows[`comment:${c.key}`]);

  // Focus goes back to the pencil of the row.
  const leave = (key: string) => {
    onDiscard(`comment:${key}`);
    setTimeout(() => section.current?.querySelector<HTMLElement>(`[data-row="${key}"] .row-action`)?.focus(), 0);
  };
  const saveEdit = (c: Comment) => {
    const e = editOf(c);
    if (!e) return;
    if (e.text.trim() === '' || e.text === e.from) leave(c.key);
    else if (!c.pending) onSend(`comment:${c.key}`);
  };
  function remove(c: Comment) {
    if (!window.confirm(t('comments.confirmDelete'))) return;
    onChange({ deleteComment: c.key }).catch(() => {});
  }
  // Cmd/Ctrl+Enter sends from the field. The event stops here, otherwise the panel would
  // save the card too.
  const send = (e: React.KeyboardEvent, go: () => void) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopImmediatePropagation();
    go();
  };

  if (disabled && comments.length === 0) return null;
  // An older comment that is being changed is shown too.
  const shownList = all ? comments : comments.filter((c, i) => i < NEWEST || editOf(c));
  const older = comments.length - shownList.length;
  return (
    <section className="panel-section" data-testid="panel-comments" ref={section}>
      <div className="panel-section-head">
        <h3>{t('comments.heading')}</h3>
        {comments.length > 0 && <span className="count">{comments.length}</span>}
      </div>
      {!disabled && (
        <div className="panel-add stacked">
          <textarea
            ref={grow}
            className="panel-input"
            data-testid="panel-comment-new"
            placeholder={t('comments.placeholder')}
            aria-label={t('comments.new')}
            value={newText}
            onChange={e => { onWrite('comment:new', e.target.value); grow(e.target); }}
            onKeyDown={e => send(e, () => onSend('comment:new'))}
          />
          <button type="button" className="btn" data-testid="panel-comment-add" disabled={newText.trim() === ''} onClick={() => onSend('comment:new')}>{t('comments.add')}</button>
        </div>
      )}
      {comments.length === 0 ? (
        <div className="panel-section-note">{t('comments.empty')}</div>
      ) : (
        <ol className="comments" aria-label={t('comments.heading')}>
          {shownList.map(c => {
            const { icon, name } = authorOf(team, c.author);
            const edit = editOf(c);
            return (
              <li key={c.key} className="comment" data-testid="panel-comment" data-row={c.key}>
                <div className="comment-head">
                  {icon && <Icon name={icon} size={13} />}
                  <span className="author">{name}</span>
                  {c.at && <span>{shortTime(c.at)}</span>}
                  {c.edited && (
                    <span title={t('comments.editedTitle', { time: shortTime(c.edited.at), name: authorOf(team, c.edited.author).name })}>· {t('comments.edited')}</span>
                  )}
                  {c.pending && waiting && <span className="row-wait">{t('status.waitingForCommit')}</span>}
                  {!disabled && !c.pending && !edit && (
                    <span className="row-actions">
                      <button type="button" className="row-action" aria-label={t('comments.edit')} onClick={() => onOpen(`comment:${c.key}`, editableComment(c.text))}>
                        <Icon name="pencil" size={13} />
                      </button>
                      <button type="button" className="row-action" aria-label={t('comments.delete')} onClick={() => remove(c)}>
                        <Icon name="trash" size={13} />
                      </button>
                    </span>
                  )}
                </div>
                {edit ? (
                  <div className="panel-add stacked">
                    <textarea
                      ref={grow}
                      className="panel-input"
                      data-testid="panel-comment-edit"
                      aria-label={t('comments.text')}
                      value={edit.text}
                      autoFocus
                      onChange={e => { onWrite(`comment:${c.key}`, e.target.value); grow(e.target); }}
                      onKeyDown={e => {
                        send(e, () => saveEdit(c));
                        // Escape leaves the text as it was and does not close the panel.
                        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); leave(c.key); }
                      }}
                    />
                    <div className="comment-edit-actions">
                      <button type="button" className="btn" onClick={() => leave(c.key)}>{t('common.cancel')}</button>
                      <button type="button" className="btn" data-testid="panel-comment-save" disabled={edit.text.trim() === '' || c.pending} onClick={() => saveEdit(c)}>{t('panel.save')}</button>
                    </div>
                  </div>
                ) : (
                  <div className="comment-text" dangerouslySetInnerHTML={{ __html: safeHtml(c.text) }} />
                )}
              </li>
            );
          })}
        </ol>
      )}
      {older > 0 && (
        <button type="button" className="btn self-start" data-testid="panel-comments-older" onClick={() => setAll(true)}>
          <Icon name="chevron-down" size={13} /> {t('comments.showOlder', { count: older })}
        </button>
      )}
    </section>
  );
}

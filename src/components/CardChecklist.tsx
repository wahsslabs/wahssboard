import { useRef, useState } from 'react';
import Icon from './Icon.tsx';
import { t } from '../lib/i18n.ts';
import type { ItemChange } from '../lib/pendingSaves.ts';
import { editableText, safeHtml } from '../lib/safeHtml.ts';
import type { RowProps } from './CardComments.tsx';

// The checklist of a card with its text on one line. On a Markdown card the boxes are in
// their place in the text (MarkdownText.tsx).
//
// Each change is a write of its own of ONE line in the file: it does not wait for Save and
// does not touch the rest of the card. The item is found by its key, which stays the same
// when it is ticked, so two quick clicks, or a click while an agent ticks another item, do
// not collide.
export type ChecklistItem = { key: string; text: string; done: boolean; depth: number; row: number | null; pending?: boolean };

const depthClass = (depth: number) => (depth > 0 ? ` depth-${Math.min(depth, 2)}` : '');

export default function CardChecklist({ items, disabled, rows, waiting, onWrite, onOpen, onDiscard, onSend, onChange }: RowProps & {
  items: ReadonlyArray<ChecklistItem>;
  disabled?: boolean;
  // Ticking and deleting. The panel shows the error.
  onChange: (change: ItemChange) => Promise<unknown>;
}) {
  // What is in the fields is stored in lib/rowStore.ts, one field per row.
  const [started, setStarted] = useState(false);
  const section = useRef<HTMLElement>(null);
  const addRef = useRef<HTMLInputElement>(null);
  const newText = rows['item:new']?.text ?? '';
  const editOf = (item: ChecklistItem) => (disabled ? undefined : rows[`item:${item.key}`]);
  const adding = started || newText !== '';

  function add() {
    if (!newText.trim()) return;
    onSend('item:new');
    addRef.current?.focus();
  }
  // Focus goes back to the pencil of the row.
  const leave = (key: string) => {
    onDiscard(`item:${key}`);
    setTimeout(() => section.current?.querySelector<HTMLElement>(`[data-row="${key}"] .row-action`)?.focus(), 0);
  };
  function saveEdit(item: ChecklistItem) {
    const e = editOf(item);
    if (!e) return;
    if (e.text.trim() === '' || e.text === e.from) leave(item.key);
    else if (!item.pending) onSend(`item:${item.key}`);
  }
  function remove(item: ChecklistItem) {
    if (!window.confirm(t('panel.checklistConfirmDelete', { text: editableText(item.text) }))) return;
    onChange({ deleteItem: item.key }).catch(() => {});
  }

  if (items.length === 0 && !adding) {
    if (disabled) return null;
    return (
      <section className="panel-section" data-testid="panel-checklist">
        <button
          type="button"
          className="btn self-start"
          data-testid="panel-checklist-start"
          onClick={() => { setStarted(true); setTimeout(() => addRef.current?.focus(), 0); }}
        >
          <Icon name="check-square" size={13} /> {t('panel.checklistStart')}
        </button>
      </section>
    );
  }

  const done = items.filter(i => i.done).length;
  return (
    <section className="panel-section" data-testid="panel-checklist" ref={section}>
      <div className="panel-section-head">
        <h3>{t('panel.checklistHeading')}</h3>
        {items.length > 0 && <span className="count">{done}/{items.length}</span>}
      </div>
      {items.length > 0 && (
        <ul className="checklist" aria-label={t('panel.checklistLabel', { done, total: items.length })}>
          {items.map(item => (
            <li key={item.key} data-row={item.key} className={`check-row${item.done ? ' done' : ''}${item.pending ? ' locked' : ''}${depthClass(item.depth)}`}>
              {editOf(item) ? (
                <input
                  className="panel-input"
                  type="text"
                  data-testid="panel-checklist-edit"
                  aria-label={t('panel.checklistItemText')}
                  value={editOf(item)!.text}
                  autoFocus
                  onChange={e => onWrite(`item:${item.key}`, e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); e.stopPropagation(); saveEdit(item); }
                    // Escape leaves the text as it was and does not close the panel.
                    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); leave(item.key); }
                  }}
                />
              ) : (
                <>
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={item.done}
                      disabled={disabled || item.pending}
                      onChange={e => { onChange({ itemKey: item.key, itemDone: e.target.checked }).catch(() => {}); }}
                    />
                    <span dangerouslySetInnerHTML={{ __html: safeHtml(item.text) }} />
                  </label>
                  {!disabled && !item.pending && (
                    <span className="row-actions">
                      <button type="button" className="row-action" aria-label={t('panel.checklistEdit')} onClick={() => onOpen(`item:${item.key}`, editableText(item.text))}>
                        <Icon name="pencil" size={13} />
                      </button>
                      <button type="button" className="row-action" aria-label={t('panel.checklistDelete')} onClick={() => remove(item)}>
                        <Icon name="trash" size={13} />
                      </button>
                    </span>
                  )}
                </>
              )}
              {item.pending && waiting && <span className="row-wait">{t('status.waitingForCommit')}</span>}
            </li>
          ))}
        </ul>
      )}
      {!disabled && (
        <div className="panel-add">
          <input
            ref={addRef}
            className="panel-input"
            type="text"
            data-testid="panel-checklist-new"
            placeholder={t('panel.checklistNew')}
            aria-label={t('panel.checklistNew')}
            value={newText}
            onChange={e => onWrite('item:new', e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); e.stopPropagation(); add(); } }}
          />
          <button type="button" className="btn" data-testid="panel-checklist-add" disabled={newText.trim() === ''} onClick={add}>{t('panel.checklistAdd')}</button>
        </div>
      )}
    </section>
  );
}

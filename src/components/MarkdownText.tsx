import { useLayoutEffect, useRef } from 'react';
import Icon from './Icon.tsx';
import { t } from '../lib/i18n.ts';
import { safeHtml } from '../lib/safeHtml.ts';
import { indentOf } from '../../server/checklist-line.ts';

// The text of a Markdown card, as it is in the file. Two modes, separate on purpose:
//
//   read  the text line by line, characters as they are. A checklist item is a box in its place,
//         and a click writes only that line.
//   edit  the whole text in a field. The boxes cannot be ticked here: the click would rewrite a
//         line in the text that is being edited, and clash with it.
//
// The server says which lines are items (`checklist[].row`): a line in a code block looks
// like one but is text.
export type MarkdownItem = { key: string; text: string; done: boolean; depth: number; row: number | null; pending?: boolean };

// There are three levels, and a deeper item is drawn on the last.
const depthClass = (depth: number) => (depth > 0 ? ` depth-${Math.min(depth, 2)}` : '');

// The lines between two items. A last empty line needs a line break of its own, otherwise
// the block swallows it.
function linesText(lines: string[]): string {
  return lines.join('\n') + (lines[lines.length - 1] === '' ? '\n' : '');
}

export default function MarkdownText({ text, value, items, editing, disabled, ticksDisabled, onStart, onCancel, onChange, onTick }: {
  // The file's text (reading) and the value of the field (editing).
  text: string; value: string;
  items: ReadonlyArray<MarkdownItem>;
  editing: boolean;
  // The panel is read only; the boxes wait for a save of the text.
  disabled?: boolean; ticksDisabled?: boolean;
  onStart: () => void; onCancel: () => void;
  onChange: (value: string) => void;
  onTick: (key: string, done: boolean) => void;
}) {
  // The field grows with its text, in browsers without `field-sizing: content` through the
  // height set here.
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (!el || (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content'))) return;
    const fit = () => {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight + 2}px`;
    };
    fit();
    // The width changes when the panel is made larger or smaller.
    let width = el.clientWidth;
    const watch = new ResizeObserver(() => { if (el.clientWidth !== width) { width = el.clientWidth; fit(); } });
    watch.observe(el);
    return () => watch.disconnect();
  }, [editing, value]);

  const head = (
    <div className="panel-section-head">
      <span>{t('panel.text')}</span>
      {!disabled && (editing ? (
        <button type="button" className="btn micro" data-testid="panel-markdown-cancel" onClick={onCancel}>{t('panel.cancelEditText')}</button>
      ) : (
        <button type="button" className="btn micro" data-testid="panel-markdown-edit" onClick={onStart}>
          <Icon name="pencil" size={11} /> {t('panel.editText')}
        </button>
      ))}
    </div>
  );

  if (editing) {
    return (
      <div className="flex flex-col gap-1.5">
        {head}
        <textarea
          ref={fieldRef}
          className="panel-input markdown-edit"
          data-testid="panel-markdown-field"
          aria-label={t('panel.markdownLabel')}
          value={value}
          onChange={e => onChange(e.target.value)}
          spellCheck={false}
        />
        <div className="panel-section-note">{t('panel.ticksAfterSave')}</div>
      </div>
    );
  }

  const byRow = new Map(items.filter(i => typeof i.row === 'number').map(i => [i.row as number, i]));
  const lines = text.split('\n');
  const parts: React.ReactNode[] = [];
  let run: string[] = [];
  const flush = (at: number) => {
    if (run.length === 0) return;
    parts.push(<div key={`t${at}`}>{linesText(run)}</div>);
    run = [];
  };
  lines.forEach((line, i) => {
    const item = byRow.get(i);
    if (!item) { run.push(line); return; }
    flush(i);
    parts.push(
      <div key={item.key} className={`check-row${item.done ? ' done' : ''}${item.pending ? ' locked' : ''}${depthClass(item.depth)}`} data-indent={indentOf(line)}>
        <label className="check-label">
          <input
            type="checkbox"
            checked={item.done}
            disabled={disabled || ticksDisabled || item.pending}
            onChange={e => onTick(item.key, e.target.checked)}
          />
          <span dangerouslySetInnerHTML={{ __html: safeHtml(item.text) }} />
        </label>
      </div>
    );
  });
  flush(lines.length);

  return (
    <div className="flex flex-col gap-1.5">
      {head}
      <div className="markdown-text" data-testid="panel-markdown" role="group" aria-label={t('panel.markdownLabel')}>{parts}</div>
    </div>
  );
}

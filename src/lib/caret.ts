// Where the caret goes when a text is rewritten under it.
//
// The panel's editor rewrites its content when the text changes from outside, and the
// browser then puts the caret first. Counted in characters of the plain text:
//
// - if the text BEFORE the caret is the same, the caret stays;
// - otherwise, if the text AFTER it is the same, the place is counted from the end;
// - otherwise it goes last.
export function caretAfterRewrite(before: string, after: string, offset: number): number {
  if (before.slice(0, offset) === after.slice(0, offset)) return offset;
  const tail = before.slice(offset);
  if (after.endsWith(tail)) return after.length - tail.length;
  return after.length;
}

// Where on the screen the caret is in `field`. For a field without a caret, the field.
export function caretBox(field: HTMLElement): DOMRect {
  if (field instanceof HTMLTextAreaElement) return textareaCaretBox(field);
  const selection = window.getSelection();
  if (!field.isContentEditable || !selection?.rangeCount) return field.getBoundingClientRect();
  const range = selection.getRangeAt(0);
  const own = range.getClientRects()[0];
  if (own) return own;
  // An empty line gives no box: take the one of the node at the caret, usually a <br>.
  const { startContainer: at, startOffset } = range;
  const node = at.childNodes[startOffset] ?? at.childNodes[startOffset - 1] ?? at;
  const around = document.createRange();
  around.selectNode(node);
  return node instanceof Element ? node.getBoundingClientRect() : around.getBoundingClientRect();
}

// The browser does not tell where the caret of a <textarea> is, so the text is laid out in a
// copy of the field with a mark at the caret.
function textareaCaretBox(field: HTMLTextAreaElement): DOMRect {
  const box = field.getBoundingClientRect(), style = getComputedStyle(field);
  const copy = document.createElement('div'), mark = document.createElement('span');
  for (const p of ['font', 'letter-spacing', 'padding', 'border', 'overflow-wrap', 'word-break', 'tab-size']) copy.style.setProperty(p, style.getPropertyValue(p));
  Object.assign(copy.style, { position: 'fixed', top: '0', left: '0', width: `${box.width}px`, boxSizing: 'border-box', whiteSpace: 'pre-wrap', visibility: 'hidden' });
  const caret = field.selectionDirection === 'backward' ? field.selectionStart : field.selectionEnd;
  mark.textContent = '\u200b';
  copy.append(field.value.slice(0, caret), mark, field.value.slice(caret));
  document.body.append(copy);
  const at = mark.getBoundingClientRect(), from = copy.getBoundingClientRect();
  copy.remove();
  return new DOMRect(box.left + at.left - from.left, box.top + at.top - from.top - field.scrollTop, 0, at.height);
}

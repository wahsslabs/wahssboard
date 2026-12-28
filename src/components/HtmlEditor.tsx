import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ClipboardEvent } from 'react';
import { sanitizeHtml, linksToText } from '../../server/html-sanitize.ts';
import { t } from '../lib/i18n.ts';
import { caretAfterRewrite } from '../lib/caret.ts';
import { safeHtml } from '../lib/safeHtml.ts';

// Edits the text of a card with contentEditable and execCommand. They are old, but enough
// for the few tags of the format, without a large library.
//
// execCommand does NOT give the tags of the format: `bold` gives <b>, `italic` <i> and
// `strikeThrough` <strike>. The server changes them when the card is saved
// (server/html-sanitize.ts).
//
// The editor owns its DOM and React never draws it. The content is only rewritten when the
// text from OUTSIDE (`html`) differs from what the editor last sent with onChange. While
// the user writes, `html` is exactly that, and the DOM is left alone. Otherwise the caret
// would be lost.
//
// The browser rewrites the text it gets (`A & B` becomes `A &amp; B`). The editor therefore
// compares with the browser's OWN form of the loaded text, and answers with the loaded text
// when nothing has changed. A click into the text and out again is then not a change.

function ToolbarButton({ onClick, children, label, extraClass }: { onClick: () => void; children: any; label: string; extraClass?: string; }) {
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()} // keeps the caret in the editor
      onClick={onClick}
      title={label}
      aria-label={label}
      className={`px-2.5 py-1 surface-2 border border-soft rounded-sm text-sm hover:opacity-80 leading-none ${extraClass || ''}`}
    >
      {children}
    </button>
  );
}

// The plain text of the editor piece by piece, with the place right AFTER each piece. A new
// line counts as one character: otherwise the end of a line and the start of the next are
// the same number, and the caret ends up on the line before when the text is rewritten.
const BLOCK = new Set(['DIV', 'P', 'UL', 'OL', 'LI']);
type Bit = { text: string; node: Node; offset: number };
function textBits(root: Node): Bit[] {
  const out: Bit[] = [];
  let afterBlock = false;
  (function walk(el: Node) {
    el.childNodes.forEach((n, i) => {
      const block = BLOCK.has(n.nodeName);
      if (afterBlock && !block) out.push({ text: '\n', node: el, offset: i });
      afterBlock = false;
      if (n.nodeType === Node.TEXT_NODE) {
        const text = n.textContent || '';
        out.push({ text, node: n, offset: text.length });
      } else if (n.nodeName === 'BR' || n.nodeName === 'HR') out.push({ text: '\n', node: el, offset: i + 1 });
      else {
        if (block) out.push({ text: '\n', node: n, offset: 0 });
        walk(n);
        if (block) afterBlock = true;
      }
    });
  })(root);
  return out;
}
const plainText = (root: Node) => textBits(root).map(b => b.text).join('');

// The caret in characters of the plain text, or null when it is not in the editor.
function caretOffset(el: HTMLElement): number | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !el.contains(sel.anchorNode)) return null;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.setEnd(sel.anchorNode, sel.anchorOffset);
  return plainText(range.cloneContents()).length;
}

function placeCaret(el: HTMLElement, offset: number) {
  const sel = window.getSelection();
  if (!sel) return;
  let left = offset;
  let place: { node: Node; offset: number } = { node: el, offset: 0 };
  for (const bit of textBits(el)) {
    if (bit.node.nodeType === Node.TEXT_NODE && left <= bit.text.length) {
      place = { node: bit.node, offset: left };
      break;
    }
    if (left === 0) break;
    left -= bit.text.length;
    place = bit;
  }
  const range = document.createRange();
  range.setStart(place.node, place.offset);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

export default function HtmlEditor({ html, onChange, disabled }: {
  html: string; onChange: (html: string) => void; disabled?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // The text from outside that was last put in, and the browser's form of it.
  const loaded = useRef<{ raw: string; canon: string } | null>(null);
  const lastEmitted = useRef(html || '');

  // A layout effect, so that the content is there before the first paint. For the caret,
  // see lib/caret.ts.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const raw = html || '';
    if (loaded.current && raw === lastEmitted.current) return;
    const caret = loaded.current ? caretOffset(el) : null;
    const before = plainText(el);
    el.innerHTML = safeHtml(raw);
    loaded.current = { raw, canon: el.innerHTML };
    lastEmitted.current = raw;
    if (caret !== null) placeCaret(el, caretAfterRewrite(before, plainText(el), caret));
  }, [html]);

  useEffect(() => {
    // Enter gives <br> and not <div>, which is not in the format.
    try {
      document.execCommand('defaultParagraphSeparator', false, 'br');
    } catch { /* old API, may be missing */ }
    // A try of its own: the two settings do not depend on each other.
    try {
      // Bold as a tag and not as a <span> with a style, which the format cannot express.
      // That is the default in the standard, but not in every browser.
      document.execCommand('styleWithCSS', false, 'false');
    } catch { /* old API, may be missing */ }
  }, []);

  function emitChange() {
    if (!ref.current) return;
    const dom = ref.current.innerHTML;
    // Untouched content is the loaded text, not the browser's version of it. The browser
    // adds <span> on its own when text is pasted. The format does not have that tag, and it
    // says nothing about the text, so it is not sent.
    const value = loaded.current && dom === loaded.current.canon ? loaded.current.raw : dom.replace(/<\/?span\b[^>]*>/g, '');
    if (value !== lastEmitted.current) {
      lastEmitted.current = value;
      onChange(value);
    }
  }

  function exec(cmd: string) {
    if (disabled) return;
    if (ref.current) ref.current.focus();
    try {
      document.execCommand(cmd, false);
    } catch { /* ignored */ }
    emitChange();
  }

  // execCommand has nothing for code, so the selection is wrapped here.
  function toggleCode() {
    if (disabled) return;
    if (ref.current) ref.current.focus();
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    // Already in a <code>: take it away.
    let node: Node | null = range.startContainer;
    while (node && node !== ref.current) {
      if (node.nodeType === 1 && (node as Element).tagName === 'CODE') {
        const text = document.createTextNode(node.textContent || '');
        node.parentNode!.replaceChild(text, node);
        emitChange();
        return;
      }
      node = node.parentNode;
    }
    const text = range.toString();
    if (text) {
      document.execCommand('insertHTML', false, safeHtml(`<code>${text.replace(/[<>&]/g, c => ({ '<':'&lt;','>':'&gt;','&':'&amp;'} as Record<string, string>)[c])}</code>`));
    } else {
      // Nothing selected: an empty <code> with the caret in it.
      document.execCommand('insertHTML', false, safeHtml('<code>​</code>'));
    }
    emitChange();
  }

  // The browser does not handle Cmd+S as strikethrough but opens its own dialog, so all
  // four are handled here.
  const SHORTCUT_CMDS: Record<string, string> = { b: 'bold', i: 'italic', u: 'underline', s: 'strikeThrough' };
  function handleKeyDown(e: KeyboardEvent) {
    // Cmd/Ctrl+Enter saves, and the panel handles it. A plain Enter is left to the browser.
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') return;
    // Not with Alt, which other shortcuts use.
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const cmd = SHORTCUT_CMDS[e.key.toLowerCase()];
      if (cmd) {
        e.preventDefault();
        exec(cmd);
      }
    }
  }

  function handlePaste(e: ClipboardEvent) {
    // Cleaned at once when pasting, with the same rules as the server, so that the user
    // sees what will be saved.
    if (disabled) return;
    e.preventDefault();
    const cd = e.clipboardData;
    const html = cd.getData('text/html');
    const text = cd.getData('text/plain');
    let cleaned;
    if (html) {
      // A link keeps its address as text. Otherwise only the text of the link would be
      // left.
      cleaned = sanitizeHtml(linksToText(html));
    } else {
      // Line breaks become <br>.
      cleaned = sanitizeHtml(text);
    }
    if (cleaned) {
      document.execCommand('insertHTML', false, safeHtml(cleaned));
      emitChange();
    }
  }

  return (
    // Space above the toolbar, also when iOS scrolls the editor into view.
    <div className="flex-1 flex flex-col min-h-0 mt-2.5">
      <div className="html-editor-toolbar flex flex-wrap gap-1 mb-1 shrink-0" role="toolbar" aria-label={t('editor.toolbar')}>
        <ToolbarButton onClick={() => exec('bold')} label={t('editor.bold')} extraClass="font-bold">B</ToolbarButton>
        <ToolbarButton onClick={() => exec('italic')} label={t('editor.italic')} extraClass="italic">I</ToolbarButton>
        <ToolbarButton onClick={() => exec('underline')} label={t('editor.underline')} extraClass="underline">U</ToolbarButton>
        <ToolbarButton onClick={() => exec('strikeThrough')} label={t('editor.strike')} extraClass="line-through">S</ToolbarButton>
        <ToolbarButton onClick={toggleCode} label={t('editor.code')} extraClass="font-mono text-xs">{'</>'}</ToolbarButton>
        <span className="w-px h-5 bg-neutral-300 dark:bg-neutral-700 mx-0.5 self-center" aria-hidden="true" />
        <ToolbarButton onClick={() => exec('insertUnorderedList')} label={t('editor.bullets')}>•</ToolbarButton>
        <ToolbarButton onClick={() => exec('insertOrderedList')} label={t('editor.numbered')}>1.</ToolbarButton>
        <ToolbarButton onClick={() => exec('insertHorizontalRule')} label={t('editor.divider')}>–</ToolbarButton>
      </div>
      <div
        ref={ref}
        data-fidelity="panel-body-editor"
        role="textbox"
        aria-multiline="true"
        aria-label={t('panel.text')}
        aria-readonly={disabled || undefined}
        contentEditable={!disabled}
        onInput={emitChange}
        onBlur={emitChange}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        suppressContentEditableWarning
        className="html-editor flex-1 w-full px-3 py-2 surface-2 border border-soft rounded-sm text-base leading-relaxed min-h-20 max-h-[55vh] sm:max-h-none outline-hidden focus:ring-2 focus:ring-blue-400/40 overflow-y-auto overflow-x-hidden"
        spellCheck={false}
      />
    </div>
  );
}

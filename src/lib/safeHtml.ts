// The only way from a string to HTML on the page. A card can come from a file that no
// server has written (a cloned repo), so no text counts as clean because it was fetched.
// server/client-state-test.ts fails when a new place does not use safeHtml.
//
// The string is parsed in a document without a window, where no image is loaded and no
// event handler runs. In an element made by the page's own document, `onerror` runs as soon
// as the string is put in, before anything can be removed, even if the element is never
// added to the page.
//
// The result is built again from nothing: only bare tags from the list, and encoded text.
// Nothing of the parsed tree is serialized, so the string cannot mean something else when
// the browser reads it a second time.
import { ALLOWED_HTML_TAGS, STRIP_CONTENT_TAGS } from '../../server/html-sanitize.ts';

// The tags of the format, and those that the browser's own editor writes in a draft. The
// server changes them to the format's when the card is saved.
const KEEP = new Set([...ALLOWED_HTML_TAGS, 'b', 'i', 'strike', 'div', 'p']);
const VOID = new Set(['br', 'hr']);
// Tags whose content is not text for the reader.
const DROP = new Set(STRIP_CONTENT_TAGS);

const CODES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function rebuild(parent: Node): string {
  let out = '';
  parent.childNodes.forEach(node => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.nodeValue || '').replace(/[&<>]/g, c => CODES[c]);
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = node.nodeName.toLowerCase();
      if (DROP.has(tag)) return;
      if (!KEEP.has(tag)) out += rebuild(node);
      else out += VOID.has(tag) ? `<${tag}>` : `<${tag}>${rebuild(node)}</${tag}>`;
    }
  });
  return out;
}

let inert: Document | null = null;
export function safeHtml(html: string | null | undefined): string {
  if (!html) return '';
  inert ??= document.implementation.createHTMLDocument('');
  const box = inert.createElement('div');
  box.innerHTML = html;
  return rebuild(box);
}

// The text for a text field: without tags the characters are decoded (`a &lt; b` becomes `a
// < b`), and a text with formatting is edited as HTML.
export function editableText(html: string): string {
  return /<[a-z/]/i.test(html) || typeof document === 'undefined' ? html : plainText(html);
}

// Without formatting, characters decoded.
export function plainText(html: string | null | undefined): string {
  return safeHtml(html).replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

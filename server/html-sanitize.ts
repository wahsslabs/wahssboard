// A small HTML sanitizer for the text of a card: a few inline tags, no attributes and no
// URLs.

import { message } from './messages.ts';

const ALLOWED_TAGS = new Set(['br', 'strong', 'em', 'ul', 'ol', 'li', 's', 'u', 'code', 'hr']);

// What the browser's own formatting commands produce → the tag that is allowed. Translated
// instead of allowed, so that the file has ONE way to write bold, italic and strikethrough.
// Without this the formatting buttons of the board could not be saved.
const LEGACY_TAG_MAP = new Map([['b', 'strong'], ['i', 'em'], ['strike', 's']]);

// Tags whose content must go too, or JS and CSS would be left as text.
export const STRIP_CONTENT_TAGS = ['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'noscript', 'template'];

// The names that are HTML elements, the only ones that count as an attempt at a tag. Any
// other name, as in `brew_<name>_cups`, is text: it is escaped, not removed or refused. That is
// safe, since an escaped `&lt;foo onclick=…>` never becomes an element.
//
// From the index of elements in the WHATWG HTML standard, with the obsolete ones and the roots
// of SVG and MathML. One name too many gives an error too many. One too few is still escaped.
const KNOWN_HTML_ELEMENTS = new Set([
  'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo',
  'blockquote', 'body', 'br', 'button', 'canvas', 'caption', 'cite', 'code', 'col', 'colgroup',
  'data', 'datalist', 'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'embed',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head',
  'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label', 'legend',
  'li', 'link', 'main', 'map', 'mark', 'menu', 'meta', 'meter', 'nav', 'noscript', 'object', 'ol',
  'optgroup', 'option', 'output', 'p', 'param', 'picture', 'pre', 'progress', 'q', 'rp', 'rt',
  'ruby', 's', 'samp', 'script', 'search', 'section', 'select', 'slot', 'small', 'source', 'span',
  'strong', 'style', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'template', 'textarea',
  'tfoot', 'th', 'thead', 'time', 'title', 'tr', 'track', 'u', 'ul', 'var', 'video', 'wbr',
  // Obsolete, but browsers still read them.
  'acronym', 'applet', 'basefont', 'bgsound', 'big', 'blink', 'center', 'dir', 'font', 'frame',
  'frameset', 'image', 'isindex', 'keygen', 'listing', 'marquee', 'menuitem', 'multicol', 'nextid',
  'nobr', 'noembed', 'noframes', 'plaintext', 'rb', 'rtc', 'spacer', 'strike', 'tt', 'xmp',
  // Embedded languages.
  'svg', 'math',
]);
const isKnownHtmlElement = (name: string) => KNOWN_HTML_ELEMENTS.has(name);

/**
 * A tag that is refused, with the text around it for the error. `malformed` is only set by
 * findMalformedCloseTagsDetailed.
 */
export type TagFinding = { tag: string; snippet: string; malformed?: boolean; };

// ── Finding tags and marks ──
//
// The text comes from a file that somebody else may have written, so everything here takes time in
// proportion to its length. A regex such as `<script[^>]*>` does not: in a text of only `<script `
// it searches to the end from every one of them.

/** A part of the text that was found. `name` is in lower case, '' for a mark. */
type Found = { index: number; end: number; text: string; name: string; close: boolean; };

// Where `what` comes next at or after a place. The places that are asked about may only move
// forward, so the text is gone through once.
function nextOf(text: string, what: string | RegExp): (from: number) => number {
  let at = -2;
  return from => {
    if (at !== -1 && at < from) {
      if (typeof what === 'string') at = text.indexOf(what, from);
      else { what.lastIndex = from; at = what.exec(text)?.index ?? -1; }
    }
    return at;
  };
}

// From which places the head of a tag reaches its '>'. The head is everything between the name
// and the '>'.
//
// It may not contain an UNQUOTED '<'. Otherwise a '<' in ordinary text would run on to a later
// '>', and everything in between would be one tag. A '<' inside a QUOTED value is valid HTML
// (`<script src="a<b">`), so quoted strings are taken whole.
//
// A quote only counts directly after '=', and may then not contain '>'. Otherwise a single `'`
// in one tag would pair up with a quote in a LATER one, and swallow the text between them.
//
// A stashed code span (\x03) must never be swallowed. `stashed: 'allowed'` lets one be in the
// head, for whoever handles that. Read from the end, since what a place reaches is decided by
// the text after it.
function headsThatEnd(text: string, stashed: 'allowed' | 'refused'): Uint8Array {
  const reaches = new Uint8Array(text.length + 1);
  // The next quote of each kind with no '>' before it, and the one after that. A quote sets both.
  let double = -1, doubleAfter = -1, single = -1, singleAfter = -1;
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text[i];
    if (c === '>' || (c === '\x03' && stashed === 'refused')) {
      reaches[i] = c === '>' ? 1 : 0;
      double = single = -1;
      continue;
    }
    if (c === '<') continue;
    reaches[i] = reaches[i + 1];
    if (c === '"') { doubleAfter = double; double = i; }
    else if (c === "'") { singleAfter = single; single = i; }
    else if (c === '=') {
      const end = double === i + 1 ? doubleAfter : single === i + 1 ? singleAfter : i;
      reaches[i] = end < 0 ? 0 : reaches[end + 1];
    }
  }
  return reaches;
}

// ALL tags that are wanted. The sanitizing and the check both use it, or they would see
// different strings.
function findTags(text: string, wanted: (name: string, close: boolean) => boolean = () => true, stashed: 'allowed' | 'refused' = 'allowed'): Found[] {
  const found: Found[] = [];
  const start = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b/g;
  let reaches: Uint8Array | null = null;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const name = m[2].toLowerCase();
    const close = m[1] === '/';
    if (!wanted(name, close)) continue;
    reaches ??= headsThatEnd(text, stashed);
    if (!reaches[start.lastIndex]) continue;
    const end = text.indexOf('>', start.lastIndex) + 1;
    found.push({ index: m.index, end, text: text.slice(m.index, end), name, close });
    start.lastIndex = end;
  }
  return found;
}

// Comments, DOCTYPE and Word's `<![if …]>` marks, which findTags does not see. The kind is in
// `name`. One with a stashed code span in it is not found.
const MARK_START = /<!(?:(--)|(doctype)|\[(?:(if)|endif\]>))/gi;
type MarkKind = 'html-comment' | 'doctype' | 'word-conditional';
function findMarks(text: string, only?: MarkKind): Found[] {
  const found: Found[] = [];
  const stash = nextOf(text, '\x03'), commentEnd = nextOf(text, '-->'), tagEnd = nextOf(text, '>'), bracket = nextOf(text, ']');
  const start = new RegExp(MARK_START);
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const kind = m[1] ? 'html-comment' : m[2] ? 'doctype' : 'word-conditional';
    if (only && kind !== only) continue;
    const after = start.lastIndex;
    let end = after;
    if (m[1] || m[2] || m[3]) {
      const last = m[1] ? '-->' : m[2] ? '>' : ']>';
      const at = m[1] ? commentEnd(after) : m[2] ? tagEnd(after) : bracket(after);
      const stashAt = stash(after);
      if (at < 0 || (stashAt >= 0 && stashAt < at) || !text.startsWith(last, at)) continue;
      end = at + last.length;
    }
    found.push({ index: m.index, end, text: text.slice(m.index, end), name: kind, close: false });
    start.lastIndex = end;
  }
  return found;
}

// From `<name` to the FIRST '>', whatever is in between, for the tags in STRIP_CONTENT_TAGS (see
// step 1). With `content` from an opening tag to the end of its closing one.
function findGreedy(text: string, name: string, content: boolean): Found[] {
  const found: Found[] = [];
  const stash = nextOf(text, '\x03'), tagEnd = nextOf(text, '>'), closing = nextOf(text, new RegExp(`</${name}>`, 'gi'));
  const start = new RegExp(content ? `<${name}\\b` : `</?${name}\\b`, 'gi');
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const after = start.lastIndex;
    const gt = tagEnd(after);
    if (gt < 0) break;
    const last = content ? closing(gt + 1) : gt;
    if (last < 0) break;
    const stashAt = stash(after);
    if (stashAt >= 0 && stashAt < last) continue;
    const end = content ? last + name.length + 3 : gt + 1;
    found.push({ index: m.index, end, text: text.slice(m.index, end), name, close: false });
    start.lastIndex = end;
  }
  return found;
}

// The text with every part that was found replaced.
function replaceFound(text: string, found: Found[], by: (part: Found) => string): string {
  let out = '', rest = 0;
  for (const part of found) {
    out += text.slice(rest, part.index) + by(part);
    rest = part.end;
  }
  return rest === 0 ? text : out + text.slice(rest);
}

/** The text with `by` in the place of every `<…>`, whatever is in it. */
export function replaceTags(text: string, by: string): string {
  // Without a '>' after it no '<' starts anything.
  const end = text.lastIndexOf('>') + 1;
  return text.slice(0, end).replace(/<[^>]*>/g, () => by) + text.slice(end);
}

// Is there nothing but space and slashes between the name of a closing tag and its '>'
// (`</code />`)? Anything else is text that would be lost. Used by both the sanitizing and the
// check, so that they draw the line in the same place.
function isBenignCloseTagGap(gap: string | undefined) {
  return !gap || gap.replace(/[/\s]/g, '') === '';
}

const isBlock = (name: string) => name === 'div' || name === 'p';

// An empty block from Safari: `<div><br></div>`, with any attributes and space between the tags.
function findEmptyBlocks(text: string): Found[] {
  const found: Found[] = [];
  let reaches: Uint8Array | null = null;
  const tagEnd = nextOf(text, '>');
  const start = /<(div|p)\b/gi, line = /\s*<br\b/iy, close = /\s*<\/(div|p)>/iy;
  // What comes after the last '>' that was looked at, since several places can lead to the same.
  let last = -1, closing: RegExpExecArray | null = null;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    reaches ??= headsThatEnd(text, 'refused');
    if (!reaches[start.lastIndex]) continue;
    const gt = tagEnd(start.lastIndex);
    if (gt !== last) {
      last = gt;
      closing = null;
      line.lastIndex = gt + 1;
      if (line.test(text) && reaches[line.lastIndex]) {
        close.lastIndex = text.indexOf('>', line.lastIndex) + 1;
        closing = close.exec(text);
      }
    }
    if (closing?.[1].toLowerCase() !== m[1].toLowerCase()) continue;
    const end = close.lastIndex;
    found.push({ index: m.index, end, text: text.slice(m.index, end), name: m[1].toLowerCase(), close: false });
    start.lastIndex = end;
  }
  return found;
}

// Removes every tag that is not allowed and all attributes, and keeps the text. The result is
// one line, since the text of a card is one line in the file: a line break becomes <br>.
export function sanitizeHtml(html: any): string {
  if (!html || typeof html !== 'string') return '';

  // Step -1: \x01-\x03 are used below to mark what has been stashed, so they may not be in the
  // input.
  let cleaned = html.replace(/[\x01-\x03]/g, '');

  // Step -0.5: stash the code spans (``` first, since those can contain backticks). `<table>`
  // in backticks is about a tag and is not one, and the check says the same.
  //
  // Inside a span line breaks become <br>, allowed tags stay as tags, and every other "<" is
  // escaped. That way sanitizing the result again changes nothing, and the board sanitizes at
  // every save. The space inside a span is kept.
  const codeSpans: string[] = [];
  cleaned = cleaned.replace(/```[\s\S]*?```|`[^`]*`/g, (span) => {
    let s = span.replace(/\r\n|\r|\n/g, '<br>');
    const savedAllowed: string[] = [];
    s = replaceFound(s, findTags(s), ({ text: m, name: tag, close }) => {
      if (!ALLOWED_TAGS.has(tag)) return m.replace(/</g, '&lt;');
      // As in step 2: a broken closing tag must not swallow text here either.
      if (close && !isBenignCloseTagGap(m.slice(2 + tag.length, -1))) {
        return m.replace(/</g, '&lt;');
      }
      savedAllowed.push(close ? `</${tag}>` : `<${tag}>`);
      return '\x02';
    });
    s = s.replace(/</g, '&lt;');
    let ai = 0;
    s = s.replace(/\x02/g, () => savedAllowed[ai++]);
    codeSpans.push(s);
    return '\x03';
  });

  // Step -0.3: remove DOCTYPE, HTML comments and Word's `<![if …]>` marks. They come along when
  // somebody pastes from a browser or from Word, and are never visible content, so they are
  // removed and not escaped. findTags needs a letter after "<" and does not see them.
  //
  // Not one with a stashed span in it: a span must not disappear, or step 4 would put the
  // spans back in the wrong places. Such a comment is escaped in step 2.5 instead.
  //
  // After the code spans, so that `` `<!-- example -->` `` in a text stays.
  for (const kind of ['html-comment', 'doctype', 'word-conditional'] as const) {
    cleaned = replaceFound(cleaned, findMarks(cleaned, kind), () => '');
  }

  // Step 0: line breaks become <br>.
  cleaned = cleaned.replace(/\r\n|\r|\n/g, '<br>');

  // Step 0.5: Safari puts lines in <div> or <p>, although it is told to use <br>. If they were
  // only removed, the line breaks would disappear.
  //
  //   One Enter:    text<div>more</div>
  //   Two Enters:   text<div><br></div><div>more</div>
  //
  // So an empty block becomes one <br>, and the start of every other block another. A
  // head with a stashed span in it is left alone here too, and is escaped below.
  cleaned = replaceFound(cleaned, findEmptyBlocks(cleaned), () => '\x01EMPTYBLOCK\x01');
  cleaned = cleaned.replace(/<\/(div|p)>/gi, '');
  cleaned = replaceFound(cleaned, findTags(cleaned, (name, close) => isBlock(name) && !close, 'refused'), () => '<br>');
  cleaned = cleaned.replace(/\x01EMPTYBLOCK\x01/g, '<br>');
  // Trimming <br> at the edges comes AFTER step 2, see there.

  // Step 1: remove dangerous tags with their content, before the content could be left as text.
  //
  // No stashed span in the head OR the content, for the same reason as above. The content of
  // such a block is then left as text, but the tags are gone and every "<" is escaped.
  //
  // The head here ON PURPOSE goes to the first '>' and is not that of findTags, which misses a block
  // with a broken quote (`<script x='>alert(1)</script>`) and leaves its content as text. For
  // these tags removing too much is the safe way. A loose `<style …` in a text can swallow what
  // follows, but only when a file is read: the check refuses it in every write.
  for (const tag of STRIP_CONTENT_TAGS) {
    cleaned = replaceFound(cleaned, findGreedy(cleaned, tag, true), () => '');
    cleaned = replaceFound(cleaned, findGreedy(cleaned, tag, false), () => '');
  }

  // Step 2: every other tag. All attributes are removed.
  const filtered = replaceFound(cleaned, findTags(cleaned), ({ text: match, name: raw, close }) => {
    // A "tag" with a stashed span in it must not be removed, or the spans would be put back in
    // the wrong places. It is escaped in step 2.5.
    if (match.includes('\x03')) return match;
    const tag = LEGACY_TAG_MAP.get(raw) || raw;
    // An unknown name is text: step 2.5 escapes its '<'.
    if (!ALLOWED_TAGS.has(tag)) return isKnownHtmlElement(raw) ? '' : match;
    if (close) {
      // A CLOSING tag never has attributes. Text before the '>' means that the '>' of the tag
      // was forgotten and that this one belongs to something further on, so everything in
      // between would be lost. The whole match is escaped. The check refuses this in a write,
      // but the parser also sanitizes what is already in the file.
      const gap = match.slice(2 + raw.length, -1);
      if (!isBenignCloseTagGap(gap)) return match.replace(/</g, '&lt;');
      return `</${tag}>`;
    }
    // Tags without a closing tag.
    if (tag === 'br') return '<br>';
    if (tag === 'hr') return '<hr>';
    return `<${tag}>`;
  });

  // Step 2.2: trim <br> at the edges, and make three or more into two. HERE and not in step
  // 0.5: a tag that is removed in step 1 or 2 can uncover a <br> at the edge, and the next
  // sanitizing would then change the text again. The board sanitizes at every save.
  let trimmed = filtered.replace(/^\s*(<br>\s*)+/, '');
  for (let end = trimmed.trimEnd(); end.endsWith('<br>'); end = trimmed.trimEnd()) trimmed = end.slice(0, -4);
  trimmed = trimmed.replace(/(<br>\s*){3,}/g, '<br><br>');

  // Step 2.5: escape every "<" that is not part of an allowed tag. A loose "<word" without ">"
  // is not a tag to findTags, but can be one to other tools that read the file. The allowed
  // tags are stashed meanwhile.
  const allowedTagRe = new RegExp(`</?(?:${ALLOWED_HTML_TAGS.join('|')})>`, 'g');
  const savedTags: string[] = [];
  let escaped = trimmed.replace(allowedTagRe, (m) => {
    savedTags.push(m);
    return '\x02';
  });
  escaped = escaped.replace(/</g, '&lt;');
  let tagIdx = 0;
  escaped = escaped.replace(/\x02/g, () => savedTags[tagIdx++]);

  // Step 3: collapse spaces and tabs. The code spans are stashed and keep theirs.
  let result = escaped.replace(/[ \t]+/g, ' ').trim();

  // Step 4: put the code spans back. They are already escaped and on one line.
  let spanIdx = 0;
  result = result.replace(/\x03/g, () => codeSpans[spanIdx++]);
  return result;
}

// Removes the code spans before tags are looked for: `<title>` in backticks is about a tag and
// is not one. Fenced blocks first, since they can contain backticks.
function stripMarkdownCode(text: string) {
  let cleaned = text;
  cleaned = cleaned.replace(/```[\s\S]*?```/g, '');
  cleaned = cleaned.replace(/`[^`]*`/g, '');
  return cleaned;
}

// The names of the tags in a text that are not allowed, for the warnings on a card.
export function findDisallowedTags(html: any): string[] {
  if (!html || typeof html !== 'string') return [];
  const seen = new Set<string>();
  const cleaned = stripMarkdownCode(html);
  for (const { name: tag } of findTags(cleaned)) {
    if (!ALLOWED_TAGS.has(tag) && isKnownHtmlElement(tag)) seen.add(tag);
  }
  return Array.from(seen);
}

// Removes the tags in the text around a finding, so that the error is easy to read.
function stripTags(s: string) {
  return replaceTags(s, '').replace(/\s+/g, ' ').trim();
}

// The text around a tag, for the error.
function snippetAround(cleaned: string, found: Pick<Found, 'index' | 'text'>) {
  const idx = found.index, foundEnd = idx + found.text.length;
  const start = Math.max(0, idx - 25);
  const end = Math.min(cleaned.length, foundEnd + 25);
  const before = stripTags(cleaned.slice(start, idx));
  const after = stripTags(cleaned.slice(foundEnd, end));
  return `${start > 0 ? '…' : ''}${before}${found.text}${after}${end < cleaned.length ? '…' : ''}`;
}

// As findDisallowedTags, with the text around each tag so that somebody can find it.
export function findDisallowedTagsDetailed(html: any): TagFinding[] {
  if (!html || typeof html !== 'string') return [];
  const results: TagFinding[] = [];
  const seen = new Map();
  const cleaned = stripMarkdownCode(html);
  for (const m of findTags(cleaned)) {
    const tag = m.name;
    if (ALLOWED_TAGS.has(tag)) continue;
    // An unknown name is text and is escaped, so there is nothing to refuse.
    if (!isKnownHtmlElement(tag)) continue;
    if (seen.has(tag)) continue;
    const entry = { tag, snippet: snippetAround(cleaned, m) };
    seen.set(tag, entry);
    results.push(entry);
  }
  return results;
}

export const ALLOWED_HTML_TAGS = Array.from(ALLOWED_TAGS);

// The check before a write: tags that sanitizeHtml would DESTROY are refused, instead of
// silently joining or losing the text around them. What it handles without losing a character
// is not refused:
//
//   1. Code spans, which are escaped.
//   2. <div> and <p>, which Safari produces. Refusing them would break saving on the board.
//   3. The tags in LEGACY_TAG_MAP, which the formatting buttons produce.
//   4. A loose "<" without ">", which is escaped.
//
// KNOWN LIMIT: words in an OPENING tag disappear (`<code some words>`). By the HTML standard
// they are attributes, and a browser reads them in the same way. Guessing that they are text
// would be wrong about what the HTML means. Write `&lt;` to show the text as it is.
const isLossless = (name: string) => isBlock(name) || LEGACY_TAG_MAP.has(name);

// A CLOSING tag of an allowed tag with text before its '>': the '>' was forgotten. sanitizeHtml
// would escape it, but an error that points at the broken tag is better than a silent change.
//
// The gap is taken whole and judged by `isBenignCloseTagGap`. A regex that looks for the
// content itself gets `</li >` and `</code/text>` wrong.
const CLOSE_TAG_WITH_CONTENT_RE = new RegExp(
  `<\\/(${[...ALLOWED_TAGS, ...LEGACY_TAG_MAP.keys()].join('|')})\\b([^<>]*)>`, 'gi');

// The code spans are NOT removed here, unlike in findDisallowedTagsDetailed: sanitizeHtml keeps
// allowed tags inside them, so a broken one could swallow text there too.
//
// This makes the check stricter than needed for <b>, <i> and <strike> inside backticks, which
// are escaped anyway. Making it exact would need a second definition of "inside backticks".
function findMalformedCloseTagsDetailed(html: string): TagFinding[] {
  const results: TagFinding[] = [];
  const seen = new Set();
  for (const m of html.matchAll(CLOSE_TAG_WITH_CONTENT_RE)) {
    if (isBenignCloseTagGap(m[2])) continue;
    const raw = m[1].toLowerCase();
    const tag = LEGACY_TAG_MAP.get(raw) || raw;
    if (seen.has(tag)) continue;
    seen.add(tag);
    results.push({ tag, snippet: snippetAround(html, { index: m.index, text: m[0] }), malformed: true });
  }
  return results;
}

// The marks in findMarks. sanitizeHtml removes them silently, which is right when somebody pastes,
// but a write must never lose something without saying so. `probe` has no code spans.
function findCommentLikeDetailed(probe: string): TagFinding[] {
  const results: TagFinding[] = [];
  const seen = new Set();
  for (const m of findMarks(probe)) {
    if (seen.has(m.name)) continue;
    seen.add(m.name);
    results.push({ tag: m.name, snippet: snippetAround(probe, m) });
  }
  return results;
}

export function findRejectableTags(html: any): TagFinding[] {
  if (!html || typeof html !== 'string') return [];
  const stripped = html.replace(/[\x01-\x03]/g, '');
  // On the text WITH its code spans, see findMalformedCloseTagsDetailed.
  const malformed = findMalformedCloseTagsDetailed(stripped);
  // A span becomes a SPACE, not nothing: removing it could join what is around it to a new tag
  // (`<b` + `r>`) that the sanitizing never sees.
  let probe = stripped.replace(/```[\s\S]*?```|`[^`]*`/g, ' ');
  const commentLike = findCommentLikeDetailed(probe);
  probe = replaceFound(probe, findTags(probe, isLossless), () => '');
  const disallowed = findDisallowedTagsDetailed(probe);
  // Step 1 of the sanitizing uses a greedier head than findTags. The check must see the same,
  // or a loose `<style …` would pass and then swallow the text after it.
  const already = new Set(disallowed.map(d => d.tag));
  const dangerous = [];
  for (const tag of STRIP_CONTENT_TAGS) {
    if (already.has(tag)) continue;
    const m = findGreedy(probe, tag, false)[0];
    if (m) dangerous.push({ tag, snippet: snippetAround(probe, m) });
  }
  return [...malformed, ...commentLike, ...disallowed, ...dangerous];
}

// A link becomes text: `<a href="URL">TEXT</a>` → `TEXT (URL)`, or only the URL when the text
// is empty or the same. The format has no `<a>`, and without this the address would disappear
// when somebody pastes a link.
//
// Only `http:` and `https:`. Any other `<a>` is left as it is, so that the check refuses it. A
// link in a code span is not touched.
//
// Used on the way into the file, NOT in sanitizeHtml, which the parser runs at every reading.
// `href` as an attribute of its own, not the end of `data-href`.
const HREF_RE = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
function decodeAttr(v: string) {
  return v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
function escapeText(v: string) {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function linksToTextOutsideCode(html: string) {
  const found: Found[] = [];
  const tagEnd = nextOf(html, '>'), closing = nextOf(html, /<\/a\s*>/gi);
  const start = /<a\b/gi;
  for (let m = start.exec(html); m; m = start.exec(html)) {
    const gt = tagEnd(start.lastIndex);
    const last = gt < 0 ? -1 : closing(gt + 1);
    if (last < 0) break;
    const end = html.indexOf('>', last) + 1;
    found.push({ index: m.index, end, text: html.slice(m.index, end), name: 'a', close: false });
    start.lastIndex = end;
  }
  return replaceFound(html, found, ({ text: whole }) => {
    const headEnd = whole.indexOf('>');
    const attrs = whole.slice(2, headEnd), inner = whole.slice(headEnd + 1, whole.lastIndexOf('</'));
    const h = attrs.match(HREF_RE);
    if (!h) return whole;
    const url = decodeAttr(h[1] ?? h[2] ?? h[3]).trim();
    if (!/^https?:\/\/\S+$/i.test(url)) return whole;
    const text = decodeAttr(replaceTags(inner, '')).trim();
    // A text with tags in it is kept, so that the check sees them: an <img> or a comment inside
    // the link must give an error and not disappear.
    if (!inner.includes('<') && (!text || text === url)) return escapeText(url);
    return `${inner} (${escapeText(url)})`;
  });
}
export function linksToText(html: string): string {
  if (typeof html !== 'string' || !/<a\b/i.test(html)) return html;
  const out = [];
  let rest = 0;
  for (const m of html.matchAll(/```[\s\S]*?```|`[^`]*`/g)) {
    out.push(linksToTextOutsideCode(html.slice(rest, m.index)), m[0]);
    rest = m.index + m[0].length;
  }
  out.push(linksToTextOutsideCode(html.slice(rest)));
  return out.join('');
}

// Tags in a title. A title is PLAIN TEXT and no tag in it is ever rendered, so allowed tags are
// refused too. A tag in backticks is fine, and so is a loose `<`.
export function findTitleTags(title: any): string[] {
  if (!title || typeof title !== 'string') return [];
  let probe = title.replace(/[\x01-\x03]/g, '');
  probe = probe.replace(/```[\s\S]*?```|`[^`]*`/g, ' ');
  const seen = new Set<string>();
  // An unknown name is text here too.
  for (const { name } of findTags(probe)) {
    if (isKnownHtmlElement(name)) seen.add(name);
  }
  return Array.from(seen);
}

export function titleTagsMessage(tags: string[]) {
  return message('title-html', { tags: tags.map(t => `<${t}>`).join(', ') });
}

// The error for tags that were refused. A broken tag has its own: "`<code>` is not allowed"
// would be wrong, since it is.
export function disallowedTagsMessage(found: TagFinding[]) {
  if (found[0]?.malformed) {
    // Only the BROKEN tags are named. Another one that is not allowed is reported at the next try.
    const malformedTags = found.filter(f => f.malformed).map(f => `<${f.tag}>`).join(', ');
    return message('html-broken', { tags: malformedTags, snippet: found[0].snippet });
  }
  // What is not a tag has its own sentence, and is also reported before the tags.
  if (found[0]?.tag === 'html-comment') return message('html-comment', { snippet: found[0].snippet });
  if (found[0]?.tag === 'word-conditional') return message('html-word-marks', { snippet: found[0].snippet });
  const tags = found.map(f => `<${f.tag}>`).join(', ');
  return message('html-not-allowed', { tags, snippet: found[0].snippet, allowed: ALLOWED_HTML_TAGS.map(t => `<${t}>`).join(', ') });
}

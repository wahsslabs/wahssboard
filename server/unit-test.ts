// Unit tests for the server's pure functions and the modules around them. roundtrip-test.ts
// covers the byte-exact cycle through parser and writer; this file holds the narrower tests.
// Plain node without a test framework, run by `npm test`.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parsePlan, newCardRaw, isColumnHeadingLine } from './parser.ts';
import { readTeam } from './team.ts';
import { setTitleInRaw } from './card-raw.ts';
import { createHeaderCore } from './create-card.ts';
import { looseMove, looseOps, looseErrorText } from '../src/lib/looseCards.ts';
import { headingAbove } from '../src/lib/sectionMoveLayout.ts';
import { placeAmongAll } from '../src/lib/boardFilter.ts';
import { patchCardCore, takenNotice } from './patch-core.ts';
import {
  computeSectionMove, computeSectionMoveDestinations, defaultSectionSlot, sectionSlots, snapToSectionSlot,
} from './section-move.ts';
import { relatedCards, emptySections, emptiedSections, cardTokens } from './board-hints.ts';
import { fingerprintDir, runtimeSourceFiles, isRuntimeSource, SERVER_DIR as FRESHNESS_SERVER_DIR } from './code-freshness.ts';
import { mergeWriteResponse } from '../src/lib/boardMerge.ts';
import { filterArchive, paginateArchive } from '../src/lib/archiveView.ts';
import {
  sanitizeHtml, findDisallowedTags, findDisallowedTagsDetailed, ALLOWED_HTML_TAGS,
  findRejectableTags, disallowedTagsMessage,
  findTitleTags, titleTagsMessage, STRIP_CONTENT_TAGS,
} from './html-sanitize.ts';

let failed = 0;
let passed = 0;

function eq(got, expected, label) {
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  if (ok) {
    passed++;
  } else {
    failed++;
    console.log(`FAIL  ${label}`);
    console.log(`  expected: ${JSON.stringify(expected)}`);
    console.log(`  got:      ${JSON.stringify(got)}`);
  }
}

function truthy(v, label) {
  if (v) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`);
  }
}

function contains(arr, predicate, label) {
  const ok = Array.isArray(arr) && arr.some(predicate);
  if (ok) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}  (no element matched in ${JSON.stringify(arr)})`);
  }
}

// HTML sanitizer: allowed tags and edge cases beyond roundtrip-test.ts.

eq(sanitizeHtml('<code>x</code>'), '<code>x</code>', 'sanitize: the code tag is allowed');
eq(findDisallowedTags('<code>x</code>'), [], 'findDisallowed: code-tag not flagged');

eq(sanitizeHtml('<hr>'), '<hr>', 'sanitize: hr emits as <hr>');
eq(sanitizeHtml('<hr/>'), '<hr>', 'sanitize: hr/ is normalised to <hr>');
eq(sanitizeHtml('<hr />'), '<hr>', 'sanitize: hr space-slash is normalised');
eq(findDisallowedTags('<hr>'), [], 'findDisallowed: hr not flagged');

eq(
  sanitizeHtml('<strong>bold</strong> and <a href="x">link</a>'),
  '<strong>bold</strong> and link',
  'sanitize: <a> is stripped but its text kept'
);

const detailed = findDisallowedTagsDetailed('Before <iframe>bad</iframe> after');
contains(detailed, d => d.tag === 'iframe', 'findDisallowedDetailed: the iframe tag is in the result');
contains(detailed, d => d.snippet.includes('<iframe>') && d.snippet.includes('bad'),
  'findDisallowedDetailed: the snippet holds the tag and its context');

// A tag in backticks is documentation, as in Markdown, and is not flagged.
eq(findDisallowedTags('Use `<script>` in head'), [],
  'backticks: an inline code span with <script> is accepted');
eq(findDisallowedTags('See `<title>` in source'), [],
  'backticks: an inline code span with <title> is accepted');
eq(findDisallowedTags('Try `<link rel="canonical">`'), [],
  'backticks: an inline code span with an attribute is accepted');
eq(findDisallowedTags('Inside ```<iframe>``` block'), [],
  'backticks: a fenced code block with <iframe> is accepted');

eq(findDisallowedTags('Use <strong>bold</strong>'), [],
  'allowed: <strong> in text is accepted');
eq(findDisallowedTags('Line<br>break'), [],
  'allowed: <br> in text is accepted');

// Raw HTML outside backticks is still caught.
eq(findDisallowedTags('Use <script> in head'), ['script'],
  'without backticks: a raw <script> is caught');
eq(findDisallowedTags('Bad <iframe>'), ['iframe'],
  'without backticks: a raw <iframe> is caught');

eq(findDisallowedTags('Raw <script> and safe `<title>`'), ['script'],
  'mixed: a raw <script> is caught, a <title> in backticks is ignored');

eq(findDisallowedTagsDetailed('See `<title>` in source'), [],
  'detailed: a tag in backticks gives an empty list');
eq(findDisallowedTagsDetailed('Raw <script> and safe `<title>`').map(d => d.tag), ['script'],
  'detailed: a mix gives only the raw tag');

truthy(ALLOWED_HTML_TAGS.includes('code'), 'ALLOWED_HTML_TAGS contains code');
truthy(ALLOWED_HTML_TAGS.includes('hr'), 'ALLOWED_HTML_TAGS contains hr');
truthy(ALLOWED_HTML_TAGS.includes('br'), 'ALLOWED_HTML_TAGS contains br');
truthy(!ALLOWED_HTML_TAGS.includes('script'), 'ALLOWED_HTML_TAGS does not contain script');

// The content of STRIP_CONTENT_TAGS must disappear, not leak out as text.
eq(sanitizeHtml('<style>body{display:none}</style>safe'), 'safe',
  'sanitize: the content of style is removed');
eq(sanitizeHtml('<iframe src="evil">x</iframe>left'), 'left',
  'sanitize: the content of iframe is removed');

// A raw "<word" without a ">" must be escaped. The tag regex does not match it, and on disk it
// would read as a disallowed tag.
eq(sanitizeHtml('cups<cups_per_day'), 'cups&lt;cups_per_day',
  'sanitize: a loose <word without > is escaped to &lt;');
eq(sanitizeHtml('om a < b'), 'om a &lt; b',
  'sanitize: a loose < in a comparison is escaped');
eq(sanitizeHtml('<foam and cups<foam'), '&lt;foam and cups&lt;foam',
  'sanitize: several loose <words are escaped');
eq(sanitizeHtml('<strong>bold</strong> and c<d without gt'),
  '<strong>bold</strong> and c&lt;d without gt',
  'sanitize: allowed tags survive when a loose < is escaped');
// Sanitised text never triggers findDisallowedTags.
eq(findDisallowedTags(sanitizeHtml('cups<cups_per_day')), [],
  'sanitize→findDisallowed: no disallowed tag left after escaping');

// Content in backticks is kept with "<" escaped. The sanitiser and the validator must agree
// that `<tag>` is documentation, or one strips what the other allows.

eq(sanitizeHtml('see `<title>` in the source'), 'see `&lt;title>` in the source',
  'span: a disallowed tag in backticks is kept escaped');
eq(sanitizeHtml('check `<table border=1>` here'), 'check `&lt;table border=1>` here',
  'span: a tag with an attribute in backticks is kept escaped with its attribute');
eq(sanitizeHtml('dangerous `<script>` as doc'), 'dangerous `&lt;script>` as doc',
  'span: a STRIP_CONTENT tag in backticks is kept as text (not stripped)');
eq(sanitizeHtml('```\n<table>\nline\n```'), '```<br>&lt;table><br>line<br>```',
  'span: in a fenced block tags are escaped and line breaks become <br>');
eq(sanitizeHtml('`a  <  b`'), '`a  &lt;  b`',
  'span: a loose < is escaped, inner whitespace is kept');
eq(sanitizeHtml('lone ` backtick <table>x</table> without closer'),
  'lone ` backtick x without closer',
  'span: an unbalanced backtick is no span, the tag is stripped as usual');
eq(sanitizeHtml('`<br>`'), '`<br>`',
  'span: an allowed tag in backticks stays a tag (normalised)');
eq(sanitizeHtml('`<BR/>`'), '`<br>`',
  'span: an allowed tag in a span is normalised (BR/ → br)');
// Idempotent: the panel runs every save through the sanitiser, so a second pass must not
// change anything.
{
  const cases = [
    'see `<title>` in the source', '`line1\nline2`', 'text <table><tr><td>a</td></tr></table> end',
    '`a  <  b`', '<strong>bold</strong> and c<d', '```\n<x>\n```',
  ];
  for (const c of cases) {
    const once = sanitizeHtml(c);
    eq(sanitizeHtml(once), once, `sanitize idempotent: ${JSON.stringify(c)}`);
  }
}
// A literal control character in the input must not corrupt how stashed spans are restored.
eq(sanitizeHtml('a\x03b `<x>` c'), 'ab `&lt;x>` c',
  'span: a literal \\x03 in the input is stripped, no phantom placeholder');

// The tag regexes must not swallow the \\x03 placeholder: spans would be lost and others put
// back in the wrong place.
eq(sanitizeHtml('check <ul `a`><li>x</li></ul> and `b` end'),
  'check &lt;ul `a`><li>x</li></ul> and `b` end',
  'span-stash: a span in a tag\'s head is not swallowed, `b` is intact');
eq(sanitizeHtml('x <b`hello`r> y and `code` z'),
  'x &lt;b`hello`r> y and `code` z',
  'span-stash: a tag split around a span is escaped, `code` is intact');
eq(sanitizeHtml('a <script>`x`</script> b and `y` end'),
  'a `x` b and `y` end',
  'span-stash: a span in a script body is not deleted with the block, `y` is intact');
eq(sanitizeHtml('line <div `a`>x</div> and `b`'),
  'line &lt;div `a`>x and `b`',
  'span-stash: a span in a div\'s head is not swallowed');
eq(sanitizeHtml('`one` `two` `three`'), '`one` `two` `three`',
  'span-stash: several spans are restored in the right order');
// Idempotent on those results too.
for (const c of ['check <ul `a`><li>x</li></ul> and `b` end',
                 'x <b`hello`r> y and `code` z',
                 'a <script>`x`</script> b and `y` end']) {
  const once = sanitizeHtml(c);
  eq(sanitizeHtml(once), once, `span-stash idempotent: ${JSON.stringify(c)}`);
}
// The check must see the same string as the sanitiser: a span becomes a space, not nothing, or
// `<b` + span + `r>` joins into a tag it never sees. The probe has to be a real element that
// is not allowed: `<del foo>` is rejected, while the joined `<delfoo>` is an unknown name and
// passes.
eq(findRejectableTags('x <del`hello`foo> y').map(f => f.tag), ['del'],
  'reject: a tag split around a span does not hide the tag from the check');
// The opposite: a split around a legacy tag is not rejected, since the sanitiser escapes it
// without loss.
eq(findRejectableTags('x <b`hello`r> y'), [],
  'reject: a legacy tag in a split is not rejected, the sanitiser escapes it without loss');
eq(findRejectableTags('check <ul `a`><li>x</li></ul>'), [],
  'reject: a span in the head of an allowed tag passes (sanitised without loss)');

// Trimming leading <br> must tolerate whitespace before them. Otherwise the first pass leaves
// the lines and the second one removes them.
eq(sanitizeHtml(' \n\nHello'), 'Hello',
  'br-trim: whitespace before leading blank lines does not block the trimming');
eq(sanitizeHtml('  <br> <br>Hello'), 'Hello',
  'br-trim: mixed whitespace and <br> are trimmed in one pass');
for (const c of [' \n\nHello', ' <br>Hello', '<br onerror="x">', ' \n<brscript\n']) {
  const once = sanitizeHtml(c);
  eq(sanitizeHtml(once), once, `br-trim idempotent: ${JSON.stringify(c)}`);
}
// A span in the head of a STRIP_CONTENT tag must not take the block's content with it.
eq(sanitizeHtml('x <script `s`>evil</script> y'), 'x &lt;script `s`>evil y',
  'strip-content: a span in a script\'s head does not delete the block\'s text');
eq(findRejectableTags('x <script `s`>evil</script> y').map(f => f.tag), ['script'],
  'strip-content: the same input is rejected where writes are checked');
// The fenced-block regex must not be greedy: it would swallow everything from the first ``` to
// the last and hide a disallowed tag in between.
eq(findRejectableTags('a ```c1``` <table>x</table> ```c2``` b').map(f => f.tag), ['table'],
  'reject: a disallowed tag between two fenced blocks is found (non-greedy regex)');
eq(sanitizeHtml('a ```c1``` `d` ```c2``` b'), 'a ```c1``` `d` ```c2``` b',
  'span-stash: several fenced blocks and an inline span in one string are kept');
eq(findDisallowedTags(sanitizeHtml('see `<title>` and `<table>`')), [],
  'span→findDisallowed: an escaped span has nothing to flag');

// findRejectableTags is the check behind the 400 on writes.
eq(findRejectableTags('before <table><tr><td>x</td></tr></table> after').map(f => f.tag),
  ['table', 'tr', 'td'],
  'reject: block tags that are not allowed are rejected and named');
truthy(findRejectableTags('x <table>y</table>')[0].snippet.includes('<table>'),
  'reject: the snippet shows where the tag is');
eq(findRejectableTags('<script>alert(1)</script>').map(f => f.tag), ['script'],
  'reject: STRIP_CONTENT_TAGS are rejected too (raw, outside backticks)');
eq(findRejectableTags('webkit <div>wrap</div> and <p>paragraph</p>'), [],
  'reject: div and p are exempt, contentEditable produces them and they are normalised');
eq(findRejectableTags('doc-syntax `<table>` in backticks'), [],
  'reject: a span in backticks is exempt, the sanitiser keeps it escaped');
eq(findRejectableTags('```\n<table>\n```'), [],
  'reject: a fenced block is exempt');
eq(findRejectableTags('loose cups<cups_per_day and a < b'), [],
  'reject: a loose < without > is exempt, it is escaped without loss');
eq(findRejectableTags('already escaped &lt;table&gt;'), [],
  'reject: a tag escaped with &lt; is text, not rejected');
eq(findRejectableTags('<strong>bold</strong> with <ul><li>x</li></ul>'), [],
  'reject: only allowed tags pass');
eq(findRejectableTags(''), [], 'reject: an empty string gives an empty list');

// A malformed closing tag. The sanitiser handles it without loss, but writes still reject it:
// a 400 that points to the mistake is better than a silent rewrite.
{
  const bug = 'text before</code more text with a > somewhere later';
  const found = findRejectableTags(bug);
  eq(found.map(f => f.tag), ['code'],
    'reject: a malformed </code (text before >) is flagged although code is allowed');
  truthy(found[0].malformed === true, 'reject: the hit is marked malformed:true');
  truthy(found[0].snippet.includes('more text with a'),
    'reject: the snippet shows the text that would have been swallowed');
}
// Mapping </b> to <strong> does not exempt it.
eq(findRejectableTags('x</b malformed text>y').map(f => f.tag), ['strong'],
  'reject: a malformed </b (legacy) is flagged as strong, not b');
// Counter-check: a plain closing tag and one with a trailing space are fine.
eq(findRejectableTags('a<code>x</code>b'), [],
  'reject: a plain closing tag without content passes');
eq(findRejectableTags('a<code>x</code >b'), [],
  'reject: a trailing space alone in the closing tag is not rejected');
// The message must not call an allowed tag disallowed: the same sentence lists it as allowed.
{
  const msg = disallowedTagsMessage(findRejectableTags('text before</code more text with a > somewhere later'));
  eq([msg.code, msg.params?.tags], ['html-broken', '<code>'], 'malformed-msg: an allowed tag is broken, not disallowed');
}
// The input may hold both a malformed closing tag and a disallowed one. The message about
// malformed tags names only the malformed.
{
  const msg = disallowedTagsMessage(findRejectableTags('a</code swallowed > b <table>x</table>'));
  eq([msg.code, msg.params?.tags], ['html-broken', '<code>'], 'malformed-msg (mixed): only the malformed tag, not the disallowed one');
}

// The gap after the tag name is judged as a whole. A pattern that expects whitespace first
// misses "/" and ":".
{
  const bug = 'before </code/malformed secret>after';
  eq(findRejectableTags(bug).map(f => f.tag), ['code'],
    'reject: </code/text (no whitespace between) is flagged');
  eq(findRejectableTags('before </code:malformed secret>after').map(f => f.tag), ['code'],
    'reject: </code:text (a colon between) is flagged too');
}
// And one that looks for any character after whitespace takes the '>' of a harmless `</li >`
// as content and runs on to a later '>'.
{
  const benign = 'a<ul><li>x</li ><li>y</li></ul> and 5 > 3 unrelated';
  eq(sanitizeHtml(benign), 'a<ul><li>x</li><li>y</li></ul> and 5 > 3 unrelated',
    'sanitize: </li > followed by an unrelated > is sanitised without loss (expected value for the next line)');
  eq(findRejectableTags(benign), [],
    'reject: </li > followed by an unrelated > is not rejected');
}
// A malformed tag hidden in backticks: allowed tags are normalised there too, so the same text
// could be swallowed.
{
  const inline = 'Note: `</strong CRITICAL SECRET 12345>` end of note.';
  eq(findRejectableTags(inline).map(f => f.tag), ['strong'],
    'reject: a malformed tag in inline backticks is flagged');
  const fenced = '```\n</code secret leak here>\n```';
  eq(findRejectableTags(fenced).map(f => f.tag), ['code'],
    'reject: a malformed tag in a fenced block is flagged too');
  // Control: a disallowed tag in backticks is still documentation and is not flagged.
  eq(findRejectableTags('doc-syntax `<table extra>` in backticks'), [],
    'reject: a disallowed tag (table) with extra text in backticks is still documentation');
}

// Angle brackets in text: a name that is not an HTML element is text and is escaped without
// loss. Real elements that are not allowed are rejected as before.
{
  for (const t of ['B<A', 'x<y', 'brew_<name>_cups', 'the column <Name> and </name>', '<my-el>x</my-el>']) {
    eq(findRejectableTags(t), [], `angle: ${JSON.stringify(t)} is not rejected`);
    truthy(!sanitizeHtml(t).includes('<'), `angle: ${JSON.stringify(t)} reaches the disk without a raw '<'`);
  }
  eq(sanitizeHtml('brew_<name>_cups'), 'brew_&lt;name>_cups', 'angle: an unknown name is escaped, the text kept character by character');
  // The tag regexes stop at the next '<'. Otherwise a '<' followed by a letter runs on to a
  // later '>', and everything between them counts as one tag.
  {
    const formula = 'the formula B<A, x<y and the column brew_<name>_cups';
    eq(findRejectableTags(formula), [], 'angle: a formula followed by tag-like text is not rejected');
    eq(sanitizeHtml(formula), 'the formula B&lt;A, x&lt;y and the column brew_&lt;name>_cups',
      'angle: nothing is swallowed between a loose < and a later >');
    eq(sanitizeHtml('x <p and then <strong>y</strong>'), 'x &lt;p and then <strong>y</strong>',
      'angle: a loose <p does not swallow the text up to the next tag (div/p normalisation)');
    eq(sanitizeHtml('a <style is nice, x<y> z'), 'a z',
      'angle: a loose <style is stripped aggressively (a deliberate cost, only when reading)');
    eq(findRejectableTags('a <style is nice, x<y> z').map(f => f.tag), ['style'],
      'angle: ...and where writes are checked it is rejected instead');
    // The check's own regexes stop there too, or a loose <p would hide a real <table> from it.
    eq(findRejectableTags('x <p and <table> y').map(f => f.tag), ['table'],
      'angle: a loose <p does not hide a later real tag from the check');
    eq(findRejectableTags('see </code text <strong>bold</strong> end'), [],
      'angle: a loose </code followed by a later tag is not a malformed closing tag');
    eq(sanitizeHtml('see </code text <strong>bold</strong> end'), 'see &lt;/code text <strong>bold</strong> end',
      'angle: ...and is sanitised without loss');
    // A '<' inside a quoted attribute is valid HTML and must not break the tag, or the content
    // of a script leaks out as text.
    eq(sanitizeHtml('<script src="a<b">alert(1)</script>'), '',
      'angle: <script> with < in a quoted attribute is stripped with its content');
    eq(sanitizeHtml('<code title="a<b">x</code>'), '<code>x</code>',
      'angle: an allowed tag with < in a quoted attribute stays a tag');
    // A lone quote must not pair up with one in a later tag and swallow the text between them.
    // Quotes only count right after '='.
    eq(sanitizeHtml("<li' attr=1> text <ul'>"), '<li> text <ul>',
      'angle: a lone quote in a tag swallows no text up to the next tag');
    eq(sanitizeHtml("Data<li's property> shown <ul'>in the list</ul>"), 'Data<li> shown <ul>in the list</ul>',
      'angle: an apostrophe in tag-like text swallows nothing');
    eq(findRejectableTags("<code'><img src=x onerror=alert(1)>'>text").map(f => f.tag), ['img'],
      'angle: a real tag after a lone quote is not hidden from the check');
    // The sibling regexes (empty div and p blocks, content stripping) follow the same limit.
    eq(sanitizeHtml('text <div x<y><br></div> more'), 'text &lt;div x&lt;y><br> more',
      'angle: an empty div block with an unquoted < in its head swallows no text');
    // Content stripping is deliberately aggressive: better to strip too much of a dangerous
    // tag than to let its content leak.
    eq(sanitizeHtml("<script x='>alert(1)</script>"), '',
      'angle: <script> with an unfinished quote is stripped with its content (does not leak as text)');
    eq(sanitizeHtml('notes <style x<y>secret text</style> tail'), 'notes tail',
      'angle: a style block is stripped aggressively with < in its head too');
    // Titles use the same definition.
    eq(findTitleTags('The column brew_<name>_cups missing'), [], 'angle: an unknown name in a title is text');
    eq(findTitleTags('Fix <table> the bug'), ['table'], 'angle: a real element in a title is still flagged');
  }
  eq(sanitizeHtml('<foo onclick=alert(1)>x</foo>'), '&lt;foo onclick=alert(1)>x&lt;/foo>',
    'angle: an unknown name with an attribute becomes text, never an element with an event handler');
  // Real elements are still rejected, also when they look like prose.
  eq(findRejectableTags('brew_<span>_cups').map(f => f.tag), ['span'], 'angle: a real element (span) is still rejected');
  eq(findRejectableTags('<A href=x>l</A>').map(f => f.tag), ['a'], 'angle: <A> is an element (a) and is rejected');
  eq(findDisallowedTags('unknown <name> and <table>'), ['table'], 'angle: the validator flags only real elements');
  // Every tag whose content is stripped must count as an element, or the check would let
  // <script> through as text. The list is read from the sanitiser.
  for (const t of STRIP_CONTENT_TAGS) {
    eq(findRejectableTags(`<${t}>x</${t}>`).map(f => f.tag), [t], `angle: <${t}> is still rejected`);
  }
}

// sanitizeHtml itself loses nothing on a malformed closing tag. It has to: parsePlan runs it
// when reading, without the check that rejects writes.
eq(sanitizeHtml('text before</code more text with a > somewhere later'),
  'text before&lt;/code more text with a > somewhere later',
  'sanitize: a malformed </code is escaped without loss');
eq(sanitizeHtml('x</b malformed text>y'), 'x&lt;/b malformed text>y',
  'sanitize: a malformed legacy </b is escaped without loss too');
eq(sanitizeHtml('Note: `</strong SECRET TEXT 123>` end.'),
  'Note: `&lt;/strong SECRET TEXT 123>` end.',
  'sanitize: a malformed tag in backticks is escaped without loss');
// Line breaks become <br> before the tags are handled, and both stay live here.
eq(sanitizeHtml('```\n</code secret text\n```'), '```<br>&lt;/code secret text<br>```',
  'sanitize: a malformed tag in a fenced block is escaped without loss, the <br> beside it stays live');
// A closing tag with only slashes (`</code/>`) carries no text and is normalised, not escaped.
eq(sanitizeHtml('a<code>x</code/>b'), 'a<code>x</code>b',
  'sanitize: </code/> (looks self-closing) is normalised, not escaped');
eq(sanitizeHtml('a<code>x</code />b'), 'a<code>x</code>b',
  'sanitize: </code /> is normalised');
eq(sanitizeHtml('a<code>x</code//>b'), 'a<code>x</code>b',
  'sanitize: </code//> (double slash) is normalised');
eq(findRejectableTags('a<code>x</code/>b'), [],
  'reject: </code/> (looks self-closing) is not flagged, the same limit as sanitizeHtml');

// An opening tag with loose words before '>' is valid HTML: each word is a boolean attribute,
// and every parser reads it so. Do not add a heuristic for it, the result would differ from
// what the HTML means.
eq(sanitizeHtml('text before<code text that is real prose >more text after'),
  'text before<code>more text after',
  'opening tag: the words are stripped as attributes (correct per the spec)');
eq(findRejectableTags('text before<code text that is real prose >more text after'), [],
  'opening tag: not flagged, the same attribute grammar as <b class="x">');
// Backticks do not help here: allowed tags are handled inside them too. Escaping by hand does.
eq(sanitizeHtml('`<code text that is real prose >`'), '`<code>`',
  'opening tag: backticks do not protect it');
eq(sanitizeHtml('&lt;code text that is real prose &gt;'),
  '&lt;code text that is real prose &gt;',
  'opening tag: escaping with &lt; and &gt; by hand works');

// Legacy presentational tags: execCommand gives <b>/<i>/<strike> for Cmd+B/I/S, while the
// allowed ones are <strong>/<em>/<s>. They are normalised, not rejected. The assertions
// compare the exact result: "contains no <b>" would also hold if the tag were deleted.
eq(sanitizeHtml('make <b>this</b> now'), 'make <strong>this</strong> now',
  'legacy: <b> → <strong>, content intact');
eq(sanitizeHtml('make <i>this</i> now'), 'make <em>this</em> now',
  'legacy: <i> → <em>, content intact');
eq(sanitizeHtml('make <strike>this</strike> now'), 'make <s>this</s> now',
  'legacy: <strike> → <s>, content intact');
eq(sanitizeHtml('<b>bold <i>and italic</i></b>'),
  '<strong>bold <em>and italic</em></strong>',
  'legacy: nested tags are mapped at both ends');
eq(sanitizeHtml('<b class="x" onclick="evil()">bold</b>'), '<strong>bold</strong>',
  'legacy: attributes are stripped in the mapping');
// The check lets through exactly what the sanitiser handles without loss.
eq(findRejectableTags('<b>bold</b> <i>italic</i> <strike>away</strike>'), [],
  'reject: legacy tags are exempt, normalised without loss');
// ...and no more: a tag whose name only starts like a legacy one must not slip through.
eq(findRejectableTags('<img src="x"> and <bdo>x</bdo>').map(f => f.tag),
  ['img', 'bdo'],
  'reject: <img> and <bdo> are still rejected, no prefix match on <i> and <b>');
// Idempotent: a second pass gives the same string.
for (const c of ['<b>bold</b>', '<i>x</i><strike>y</strike>', '<b><i>both</i></b>']) {
  const once = sanitizeHtml(c);
  eq(sanitizeHtml(once), once, `legacy idempotent: ${JSON.stringify(c)}`);
}
eq(findDisallowedTags(sanitizeHtml('<b>bold</b> <i>italic</i> <strike>away</strike>')), [],
  'legacy: sanitised output has nothing to flag (only allowed tags left)');
// `<b>` in backticks means the tag as text and must not become live markup.
eq(sanitizeHtml('the tag `<b>` is legacy'), 'the tag `&lt;b>` is legacy',
  'legacy: <b> in backticks is kept escaped, does not become <strong>');
eq(findTitleTags('Fix <b>bold</b> in the title'), ['b'],
  'title: a legacy tag is still flagged, titles are never rendered as HTML');
{
  const msg = disallowedTagsMessage(findRejectableTags('x <table>y</table>')).error;
  truthy(msg.includes('<table>'), 'reject-msg: names the tag');

  truthy(msg.includes('backticks'), 'reject-msg: points to backticks as the way out');

}

// DOCTYPE and comments: a browser or Word puts both around pasted HTML, and the tag regex
// never matches "<!".
eq(sanitizeHtml('<!DOCTYPE html><html><head></head><body><!--StartFragment--><p>Pasted text</p><!--EndFragment--></body></html>'),
  'Pasted text',
  'doctype: a full clipboard document is reduced to the pasted text');
eq(sanitizeHtml('<!DOCTYPE html>Pasted text'), 'Pasted text',
  'doctype: a DOCTYPE followed by text, the text is kept and nothing of the DOCTYPE');
eq(sanitizeHtml('a <!-- comment --> b'), 'a b',
  'comment: an HTML comment is removed, not kept escaped');
eq(sanitizeHtml('<!doctype HTML>x'), 'x',
  'doctype: case-insensitive, any attributes after DOCTYPE');
// In backticks it is documentation, like any other tag there.
eq(sanitizeHtml('see `<!-- example -->` as doc'), 'see `&lt;!-- example -->` as doc',
  'comment: a comment in backticks is documentation and is kept');
// A comment that holds a stashed code span must not be removed: the span's placeholder would
// go with it, and every later span would be restored with the wrong content. Both spans are
// compared.
eq(sanitizeHtml('remove <!-- see `code` here --> and keep `real`'),
  'remove &lt;!-- see `code` here --> and keep `real`',
  '\\x03 exclusion: a comment with a code span in it is not removed, or the restoring of spans would shift');
eq(sanitizeHtml('before <!doctype `x`> after `real`'),
  'before &lt;!doctype `x`> after `real`',
  '\\x03 exclusion: a DOCTYPE with a code span in it is not removed, for the same reason');
// Word's conditional markers (<![if ...]>, <![endif]>) come with bullet lists on the
// clipboard, and also start with "<!".
eq(sanitizeHtml('A paragraph:<br><![if !supportLists]>&middot;&nbsp;&nbsp;<![endif]>Item one<br><![if !supportLists]>&middot;<![endif]>Item two'),
  'A paragraph:<br>&middot;&nbsp;&nbsp;Item one<br>&middot;Item two',
  'word-conditional: <![if]> and <![endif]> are removed, the list content kept');
for (const c of ['<!DOCTYPE html>x', 'a <!-- c --> b', '<!doctype html><p>y</p>',
  '<![if !supportLists]>x<![endif]>y']) {
  const once = sanitizeHtml(c);
  eq(sanitizeHtml(once), once, `doctype/comment idempotent: ${JSON.stringify(c)}`);
}

// Where writes are checked these are rejected, so nothing disappears silently.
eq(findRejectableTags('See <!-- TODO: fix this --> the line').map(f => f.tag),
  ['html-comment'], 'reject: an HTML comment is rejected where writes are checked');
eq(findRejectableTags('<!DOCTYPE html>x').map(f => f.tag),
  ['doctype'], 'reject: a DOCTYPE is rejected where writes are checked');
eq(findRejectableTags('list <![if !supportLists]>x<![endif]>').map(f => f.tag),
  ['word-conditional'], 'reject: a Word conditional is rejected where writes are checked');
eq(findRejectableTags('see `<!-- example -->` here'), [],
  'reject: a comment in backticks is documentation and is not flagged');
truthy(disallowedTagsMessage(findRejectableTags('x <!-- c --> y')).error.includes('backticks'),
  'reject-msg: a rejected comment points to backticks as the way out');
// What is not a tag gets its own sentence: there is no "tag <word-conditional>".
eq(['x <!-- c --> y', 'x <![if !supportLists]>y<![endif]>', '<!DOCTYPE html>x', 'x <table>y</table>'].map(t => disallowedTagsMessage(findRejectableTags(t)).code),
  ['html-comment', 'html-word-marks', 'html-not-allowed', 'html-not-allowed'], 'reject-msg: a comment and Word\'s markers are no tags');
eq(disallowedTagsMessage(findRejectableTags('x <!-- c --> y')).params?.snippet, 'x<!-- c -->y', 'reject-msg: the place in the text is in the error');

// Titles are plain text and tags in them are never rendered, so allowed tags are flagged too.
// Backticks are the way out.

eq(findTitleTags('Fix <table> the bug'), ['table'],
  'title: a raw tag is flagged');
eq(findTitleTags('strips `<table>` silently'), [],
  'title: a tag in backticks is documentation and passes');
eq(findTitleTags('line break with <br> in title'), ['br'],
  'title: an allowed tag is flagged too (never rendered in titles)');
eq(findTitleTags('about a < b and cups<cups_foam'), [],
  'title: a loose < without > is harmless in a title and not flagged');
eq(findTitleTags('<script>alert(1)</script>'), ['script'],
  'title: script is flagged (once for opening and closing)');
eq(findTitleTags(''), [], 'title: an empty string gives an empty list');
truthy(titleTagsMessage(['table']).error.includes('<table>')
  && titleTagsMessage(['table']).error.includes('backticks'),
  'title-msg: names the tag and points to backticks');

// parsePlan: what is a card, the size field, Value before Prioritet.

const sample = `# Test – Plan

Last updated: 2026-05-12 00:00

---

## 📋 Backlog

### My card
Description here.
- **Value:** high
- **Size:** xs
- **Type:** bug
- **Added:** 2026-05-12

### Legacy-card
Other description.
- **Prioritet:** medel
- **Type:** story
- **Added:** 2026-05-01

### 💡 Ideas / wishes

#### Idea-card
- **Type:** story

## ✅ Done
`;

const parsed = parsePlan(sample);
const backlog = parsed.columns.find(c => c.id === 'backlog');
truthy(backlog, 'parsePlan: backlog column found');
const cards = backlog.cards;

// Value wins over Prioritet
const middle = cards.find(c => c.title === 'My card');
truthy(middle, 'parse: finds "My card"');
eq(middle.priority, 'high', 'parse: Value:high is read as priority');
eq(middle.size, 'xs', 'parse: Storlek:xs is read as size');
eq(middle.type, 'bug', 'parse: Typ:bug is read');
eq(middle.isHeader, false, 'parse: a card with fields is not a heading');

// Prioritet (legacy) as a fallback
const legacy = cards.find(c => c.title === 'Legacy-card');
eq(legacy.priority, 'medium', 'parse: the legacy Prioritet is read as priority, with the English word');

// ### without fields or description is a heading
const ideas = cards.find(c => c.title === '💡 Ideas / wishes');
truthy(ideas, 'parse: the idea heading is found');
eq(ideas.isHeader, true, 'parse: ### without fields → isHeader=true');

// #### is never a heading, always a card
const ideaCard = cards.find(c => c.title === 'Idea-card');
truthy(ideaCard, 'parse: the #### card is found');
eq(ideaCard.isHeader, false, 'parse: #### is always a card, also without a description');
eq(ideaCard.headingLevel, 4, 'parse: headingLevel=4 for ####');

// Validator warnings

// The parser sanitises the description for display but keeps rawDescription, so the validator
// can still warn: whoever wrote the disallowed tag should see it on the board. Outside
// STRIP_CONTENT_TAGS the text inside the tag survives.
const cardWithBadHtml = parsePlan(`## 📋 Backlog

### Card with a mistake
Description with <p>a paragraph</p> in a disallowed p tag.
- **Value:** high
- **Type:** bug
- **Added:** 2026-05-12
`).columns[0].cards[0];
truthy(!cardWithBadHtml.description.includes('<p>'),
  'parse: a <p> that is not allowed is stripped from description (the version for display)');
truthy(cardWithBadHtml.description.includes('paragraph'),
  'parse: the text inside a disallowed tag is kept');
truthy(cardWithBadHtml.rawDescription.includes('<p>'),
  'parse: card.rawDescription keeps the original for the validator');
contains(cardWithBadHtml.warningCodes, w => w.code === 'warn-html' && String(w.params?.found).includes('<p>'),
  'validator: the HTML warning is shown on the board');
truthy(cardWithBadHtml.raw.includes('<p>'),
  'parse: card.raw keeps the original byte for byte');

// Text on several lines is Markdown and shown as it stands, so code like `Array<object>` is no
// error there. The control is the same tag in a one-line text.
{
  const warnings = (text: string) => parsePlan(`## Backlog\n\n### K\n${text}\n- **Type:** bug\n`).columns[0].cards[0].warnings;
  eq(warnings('The first line.\n\n    const a: Array<object> = [];'), [], 'validator: no HTML warning for text on several lines');
  eq(warnings('- Array<object> in a list\n- the second item'), [], 'validator: no HTML warning for a bullet list');
  eq(warnings('Array<object> on one line').length, 1, 'CONTROL: the same tag in a one-line text gives a warning');
}

// STRIP_CONTENT_TAGS: the whole block goes, content included. XSS protection.
const cardWithDangerous = parsePlan(`## 📋 Backlog

### Dangerous card
Before <iframe>alert</iframe> after.
- **Value:** high
- **Type:** bug
- **Added:** 2026-05-12
`).columns[0].cards[0];
truthy(!cardWithDangerous.description.includes('<iframe>'),
  'parse: the iframe tag is stripped');
truthy(!cardWithDangerous.description.includes('alert'),
  'parse: STRIP_CONTENT_TAGS removes the whole block with its text');

const cardBadSize = parsePlan(`## 📋 Backlog

### Big task
Bla bla.
- **Value:** high
- **Size:** XXL
- **Type:** bug
- **Added:** 2026-05-12
`).columns[0].cards[0];
contains(cardBadSize.warningCodes, w => w.code === 'warn-size',
  'validator: an unknown Size (XXL) is flagged');
contains(cardBadSize.warnings, w => w.includes('XS'),
  'validator: the size message mentions XS');

const cardBadPrio = parsePlan(`## 📋 Backlog

### X
Blah.
- **Value:** snack
- **Type:** bug
- **Added:** 2026-05-12
`).columns[0].cards[0];
contains(cardBadPrio.warningCodes, w => w.code === 'warn-value',
  'validator: an invalid priority value is flagged');

const cardOk = parsePlan(`## 📋 Backlog

### X
Blah.
- **Value:** low
- **Size:** s
- **Type:** task
- **Added:** 2026-05-12
`).columns[0].cards[0];
eq(cardOk.warnings, [], 'validator: a clean card gives no warnings');

// The warning sign is two code points (U+26A0 and VS16). In a character class they become
// separate alternatives, and a lone VS16 first in the title would count as a status emoji. The
// warning is for the sign with or without VS16, never for VS16 alone.
{
  const titleWarnings = title => parsePlan(`## Backlog\n\n### ${title}\n- **Type:** task\n`).columns[0].cards[0].warningCodes;
  const emojiWarning = w => w.code === 'warn-title-emoji';
  contains(titleWarnings('\u26A0\uFE0F Warning with VS16'), emojiWarning, 'validator: ⚠️ (with VS16) first in the title is flagged');
  contains(titleWarnings('\u26A0 Warning without VS16'), emojiWarning, 'validator: ⚠ (without VS16) first in the title is flagged');
  eq(titleWarnings('\uFE0F Lone VS16').filter(emojiWarning), [], 'validator: a lone VS16 first in the title is not flagged');
}

const cardXs = parsePlan(`## 📋 Backlog

### Tiny
Tiny.
- **Value:** low
- **Size:** xs
- **Type:** bug
- **Added:** 2026-05-12
`).columns[0].cards[0];
eq(cardXs.warnings, [], 'validator: Storlek:xs is accepted');

// Planned, the planned start date, is independent of Started. Strictly YYYY-MM-DD.
const cardPlanned = parsePlan(`## 📋 Backlog

### Waiting
Blah.
- **Type:** task
- **Added:** 2026-07-01
- **Planned:** 2026-08-15
`).columns[0].cards[0];
eq(cardPlanned.planned, '2026-08-15', 'planned: parsed to card.planned');
eq(cardPlanned.warnings, [], 'planned: a valid YYYY-MM-DD gives no warnings');

const cardPlannedBad = parsePlan(`## 📋 Backlog

### Wrong
Blah.
- **Planned:** tomorrow
`).columns[0].cards[0];
truthy(cardPlannedBad.warningCodes.some(w => w.code === 'warn-planned'),
  'planned: an invalid date is flagged');
truthy(cardPlannedBad.warnings.some(w => w.includes('YYYY-MM-DD')),
  'planned: the warning mentions the right format');

// Dates that do not exist in the calendar are warned about too. They can only come from a hand
// edit, which no server has checked.
for (const bad of ['2026-02-30', '0000-00-00', '2026-13-45', '2027-02-29']) {
  const card = parsePlan(`## 📋 Backlog

### Wrong
Blah.
- **Planned:** ${bad}
`).columns[0].cards[0];
  truthy(card.warningCodes.some(w => w.code === 'warn-planned'),
    `planned: a hand-edited ${bad} gives a warning from the parser`);
}
// Control: a leap day gives no warning, or the lines above could pass because everything does.
{
  const surplus = parsePlan(`## 📋 Backlog

### OK
Blah.
- **Planned:** 2028-02-29
`).columns[0].cards[0];
  eq(surplus.warnings, [], 'planned: control, the leap day 2028-02-29 gives no warning');
}

// ── Fields lost silently in a hand edit ──
// In two ways a card can have the right data in the file and still be invisible to the board
// and the overdue sweep. The server always writes fields before the description, so both take
// a hand edit.
{
  // (a) An unfinished HTML comment swallows the rest of the card.
  const broken = parsePlan(`## 📋 Backlog

### Card with broken comment
Text that makes it a real card.
- **Added:** 2026-08-01
<!-- note that nobody closed
- **Planned:** 2020-01-02
`).columns[0].cards[0];
  eq(broken.planned, null, 'comment: fields after an unfinished <!-- are not read');
  truthy(broken.warningCodes.some(w => w.code === 'warn-comment-open'),
    'comment: an unfinished <!-- gives a warning');

  // The nastier variant: with no fields before the comment the card counts as a heading, and
  // dueCards skips headings. validateCard returns nothing for headings, so the warning must
  // come from outside it.
  const doublyHidden = parsePlan(`## 📋 Backlog

### Card without metadata before the comment
<!-- forgotten comment
- **Planned:** 2020-01-02
`).columns[0].cards[0];
  eq(doublyHidden.isHeader, true, 'comment: the card is degraded to isHeader');
  truthy(doublyHidden.warningCodes.some(w => w.code === 'warn-comment-open'),
    'comment: the warning survives the degradation to isHeader, where it is needed most');

  // CONTROL: a comment that is closed gives no warning.
  const closed = parsePlan(`## 📋 Backlog

### Card with closed comment
Text.
<!-- a quite ordinary note -->
- **Planned:** 2020-01-02
`).columns[0].cards[0];
  eq(closed.planned, '2020-01-02', 'comment: control, a closed comment does not disturb the fields after it');
  truthy(!closed.warnings.some(w => w.includes('comment')),
    'comment: control, a closed comment gives no warning');
  const multiLine = parsePlan(`## 📋 Backlog

### Card with multi-line comment
Text.
<!-- line one
     line two -->
- **Planned:** 2020-01-02
`).columns[0].cards[0];
  eq(multiLine.planned, '2020-01-02', 'comment: control, a closed comment on several lines lets the fields through');
  truthy(!multiLine.warnings.some(w => w.includes('comment')),
    'comment: control, a closed comment on several lines gives no warning');
}

{
  // (b) Field names are sensitive to case and to the bullet.
  const lowerCase = parsePlan(`## 📋 Backlog

### Lowercase key
Text.
- **planerad:** 2020-01-03
`).columns[0].cards[0];
  eq(lowerCase.planned, null, 'key form: a lower-case key gives planned: null');
  truthy(lowerCase.warnings.some(w => w.includes('- **Planned:**')),
    'key form: a lower-case key gives a warning with the canonical spelling');

  const asterisk = parsePlan(`## 📋 Backlog

### Asterisk-bullet
Text.
* **Planned:** 2020-01-04
`).columns[0].cards[0];
  eq(asterisk.planned, null, 'key form: an asterisk bullet gives planned: null');
  truthy(asterisk.warnings.some(w => w.includes('- **Planned:**')),
    'key form: an asterisk bullet gives a warning');

  // Every field, not only Planned. Near misses in both languages count, and the warning points
  // to the English name, the one that belongs in the file.
  for (const [error, right] of [
    ['typ', 'Type'], ['STORLEK', 'Size'], ['värde', 'Value'], ['tillagd', 'Added'], ['klar', 'Completed'],
    ['tilldelad', 'Assigned'], ['planerad', 'Planned'], ['startad', 'Started'],
    ['type', 'Type'], ['SIZE', 'Size'], ['value', 'Value'], ['added', 'Added'], ['completed', 'Completed'],
    ['assigned', 'Assigned'], ['planned', 'Planned'], ['started', 'Started'],
  ]) {
    const k = parsePlan(`## 📋 Backlog

### Wrong form on ${right}
Text.
- **${error}:** x
`).columns[0].cards[0];
    truthy(k.warnings.some(w => w.includes(`- **${right}:**`)), `key form: ${error} gives a warning that points to ${right}`);
  }

  // CONTROLS, without which the lines above prove nothing.
  const correct = parsePlan(`## 📋 Backlog

### Quite correct card
Text.
- **Type:** story
- **Added:** 2026-08-01
- **Planned:** 2026-08-02
`).columns[0].cards[0];
  eq(correct.warnings, [], 'key form: control, correctly spelled keys give no warning');
  // Bullets in free wording are ordinary prose. A warning for each would drown the rest.
  const prose = parsePlan(`## 📋 Backlog

### Card with prose-bullets
Text.
- **Delivered:** one thing
- **Verified (by Claude):** another
- **Part 3 (commit abc123):** third
- **Type:** story
`).columns[0].cards[0];
  eq(prose.warnings, [], 'key form: control, freely worded keys are silent (no flood of false alarms)');
  const legacy = parsePlan(`## 📋 Backlog

### English key
Text.
- **Type:** story
`).columns[0].cards[0];
  eq(legacy.type, 'story', 'key form: Type is read as the type');
  eq(legacy.warnings, [], 'key form: control, Type gives no warning');

  // `+` is a valid Markdown bullet too.
  const plusBullet = parsePlan(`## 📋 Backlog

### Plus-bullet
Text.
+ **Planned:** 2020-01-04
`).columns[0].cards[0];
  eq(plusBullet.planned, null, 'key form: a plus bullet gives planned: null');
  truthy(plusBullet.warnings.some(w => w.includes('- **Planned:**')),
    'key form: a plus bullet gives a warning (Markdown allows -, * and +)');

  // Duplicates are removed on the key as written. Two different misspellings of one field are
  // two mistakes and need a warning each.
  const twoErrors = parsePlan(`## 📋 Backlog

### Two different misspellings of the same field
Text.
* **Planned:** 2020-01-04
- **planerad:** 2020-01-03
`).columns[0].cards[0];
  eq(twoErrors.warnings.length, 2,
    'dedup: two different misspellings of the same field give two warnings');

  // The same wrong line twice gives one warning.
  const sameErrorTwice = parsePlan(`## 📋 Backlog

### Same misspelling repeated
Text.
* **planerad:** 2020-01-04
* **planerad:** 2020-01-03
`).columns[0].cards[0];
  eq(sameErrorTwice.warnings.length, 1,
    'dedup: the same misspelling repeated gives one warning');

  // The two mistakes are described differently: "Planned is not read as Planned" would look
  // like a fault in the tool.
  const wrongMarker = parsePlan(`## 📋 Backlog

### Right spelling, wrong marker
Text.
* **Planned:** 2020-01-04
`).columns[0].cards[0];
  truthy(wrongMarker.warningCodes.some(w => w.code === 'warn-field-bullet'),
    'key form: right spelling with the wrong marker is described as a marker mistake');
  truthy(lowerCase.warningCodes.some(w => w.code === 'warn-field-spelling'),
    'key form: wrong case is described as a spelling mistake');
}

// Planned goes after Added on a new card, whatever order the fields are given in.
const cardPlannedRegen = newCardRaw({ title: 'Planned', metadata: { Planned: cardPlanned.planned!, Added: '2026-07-01' } });
{
  const iAdded = cardPlannedRegen.indexOf('**Added:**');
  const iPlanned = cardPlannedRegen.indexOf('**Planned:**');
  truthy(iAdded >= 0 && iPlanned > iAdded, 'planned: canonical order (after Added)');
}

// Assigned, who should do the card: human, code, or the id of somebody else.
const cardAssigned = parsePlan(`## 📋 Backlog

### Task
Blah.
- **Type:** task
- **Assigned:** human
- **Added:** 2026-07-03
`).columns[0].cards[0];
eq(cardAssigned.assigned, 'human', 'assigned: parsed to card.assigned');
eq(cardAssigned.warnings, [], 'assigned: a valid value gives no warnings');

// Every id is accepted, and the Swedish word for the first one is always read.
for (const choice of ['human', 'människa', 'code', 'chat', 'design']) {
  const c = parsePlan(`## 📋 Backlog

### X
Blah.
- **Assigned:** ${choice}
`).columns[0].cards[0];
  eq(c.warnings, [], `assigned: "${choice}" is accepted without a warning`);
}

const cardAssignedBad = parsePlan(`## 📋 Backlog

### Wrong
Blah.
- **Assigned:** Kim Berg
`).columns[0].cards[0];
contains(cardAssignedBad.warningCodes, w => w.code === 'warn-assigned',
  'assigned: a value that cannot be an id is flagged');
contains(cardAssignedBad.warnings, w => w.includes('"Kim Berg" is not an id') && w.includes('human'),
  'assigned: the message says what is wrong and gives an example');

// The field is optional
const cardNoAssigned = parsePlan(`## 📋 Backlog

### Without
Blah.
- **Type:** task
`).columns[0].cards[0];
eq(cardNoAssigned.assigned, null, 'assigned: missing → card.assigned = null');
eq(cardNoAssigned.warnings, [], 'assigned: a missing field gives no warning');

// Assigned goes between Type and Added on a new card.
const cardAssignedRegen = newCardRaw({ title: 'Assigned', metadata: { Added: '2026-07-01', Assigned: cardAssigned.assigned!, Type: 'task' } });
{
  const iType = cardAssignedRegen.indexOf('**Type:**');
  const iAssigned = cardAssignedRegen.indexOf('**Assigned:**');
  const iAdded = cardAssignedRegen.indexOf('**Added:**');
  truthy(iType >= 0 && iAssigned > iType && iAdded > iAssigned,
    'assigned: canonical order (after Type, before Added)');
}

// Unknown field names are accepted without a warning, and survive a change of title.
const cardUnknownMeta = parsePlan(`## 📋 Backlog

### Coffee timer
Blah.
- **Type:** bug
- **Assigned:** code
- **Verification:** no jammed grinder for 5 days in a row
- **Timer-key:** grinder_jammed
`).columns[0].cards[0];
eq(cardUnknownMeta.warnings, [], 'unknown field names give no validator warnings');
eq(cardUnknownMeta.metadata['Verification'], 'no jammed grinder for 5 days in a row',
  'an unknown field name is kept in card.metadata');
{
  const regen = setTitleInRaw(cardUnknownMeta.raw, 'Coffee timer 2');
  truthy(regen.includes('**Verification:** no jammed grinder for 5 days in a row'),
    'an unknown field name survives a change of title');
  truthy(regen.includes('**Timer-key:** grinder_jammed'),
    'the second unknown field name survives a change of title');
}

// The legacy name Prioritet stays when only the text changes; it is replaced when the value
// does (create-card-test.ts).

function freshLegacyCard() {
  return parsePlan(`## 📋 Backlog

### Legacy
Blah.
- **Prioritet:** hög
- **Type:** story
- **Added:** 2026-05-01
`).columns[0].cards[0];
}

const before = freshLegacyCard();
truthy(before.raw.includes('**Prioritet:**'), 'title change, before: raw contains Prioritet:');
const after = setTitleInRaw(before.raw, 'Legacy 2');
eq(after, before.raw.replace('### Legacy', '### Legacy 2'), 'title change: only the heading line changes, the Prioritet line stays');

// ── Stable card ids ──
// An id must follow the card, not its position: position-based ids changed at every parse and
// left drag transforms on the wrong card. The derived id is the Added date plus a slug of the
// title.

const stableSeed = `# Test
## 📋 Backlog
### First card
Description A.
- **Type:** story
- **Added:** 2026-06-24

### Second card
Description B.
- **Type:** bug
- **Added:** 2026-06-24

## 🚀 Doing
### Third card
Description C.
- **Type:** task
- **Added:** 2026-06-23

## ✅ Done
`;

const a = parsePlan(stableSeed);
const idsBacklogA = a.columns[0].cards.map(c => c.id);
const idsDoingA = a.columns[1].cards.map(c => c.id);
eq(idsBacklogA[0], '2026-06-24:first-card', 'stable-id: slug + Added for the first card');
eq(idsBacklogA[1], '2026-06-24:second-card', 'stable-id: slug + Added for the second card');
eq(idsDoingA[0], '2026-06-23:third-card', 'stable-id: another day = another id');

// Simulate a drop: the second card goes above the first
const reorderedSeed = `# Test
## 📋 Backlog
### Second card
Description B.
- **Type:** bug
- **Added:** 2026-06-24

### First card
Description A.
- **Type:** story
- **Added:** 2026-06-24

## 🚀 Doing
### Third card
Description C.
- **Type:** task
- **Added:** 2026-06-23

## ✅ Done
`;
const b = parsePlan(reorderedSeed);
const idsBacklogB = b.columns[0].cards.map(c => c.id);
eq(idsBacklogB[0], '2026-06-24:second-card', 'stable-id: the id follows the card when reordered (position 0 changed)');
eq(idsBacklogB[1], '2026-06-24:first-card', 'stable-id: the id follows the card when reordered (position 1 changed)');
eq(b.columns[1].cards[0].id, idsDoingA[0], 'stable-id: untouched cards keep exactly the same id');

// Across columns: move the third card from Doing to Backlog.
const crossSeed = `# Test
## 📋 Backlog
### First card
Description A.
- **Type:** story
- **Added:** 2026-06-24

### Third card
Description C.
- **Type:** task
- **Added:** 2026-06-23

## 🚀 Doing
### Second card
Description B.
- **Type:** bug
- **Added:** 2026-06-24

## ✅ Done
`;
const cParsed = parsePlan(crossSeed);
eq(cParsed.columns[0].cards[1].id, '2026-06-23:third-card', 'stable-id: the id follows the card across columns (does not depend on columnId)');

// Collision: two cards with the same Added and the same title
const collisionSeed = `# Test
## 📋 Backlog
### Duplicate
A.
- **Added:** 2026-06-24

### Duplicate
B.
- **Added:** 2026-06-24
`;
const coll = parsePlan(collisionSeed);
eq(coll.columns[0].cards[0].id, '2026-06-24:duplicate', 'stable-id: the first in a collision gets the base id');
eq(coll.columns[0].cards[1].id, '2026-06-24:duplicate-2', 'stable-id: the second gets the suffix -2');

// Headings use the prefix `h:` (they have no Added)
const headerSeed = `# Test
## 📋 Backlog
### Section heading

#### Sub-card under section
A.
- **Added:** 2026-06-24
`;
const hdr = parsePlan(headerSeed);
eq(hdr.columns[0].cards[0].id, 'h:section-heading', 'stable-id: a heading has the prefix h:');
eq(hdr.columns[0].cards[0].isHeader, true, 'stable-id: the heading is still detected');

// Diacritics are stripped in the slug (å→a, ö→o)
const diacSeed = `# Test
## 📋 Backlog
### Återställ förlorad data
A.
- **Added:** 2026-06-24
`;
const diac = parsePlan(diacSeed);
eq(diac.columns[0].cards[0].id, '2026-06-24:aterstall-forlorad-data', 'stable-id: diacritics are stripped (å/ö → a/o)');

// Renaming a card without a stored id changes its derived id. The updated card must therefore
// be looked up by position, or the caller gets null and the card drops out of the client's
// state.
const renameSeed = `# Test
## 📋 Backlog
### Original title
Description.
- **Type:** story
- **Added:** 2026-06-24
`;
const rn1 = parsePlan(renameSeed);
const cardBefore = rn1.columns[0].cards[0];
const idBefore = cardBefore.id;
eq(idBefore, '2026-06-24:original-title', 'stable-id rename: before, the id comes from the title');

// Simulate a PATCH: change the title in the card's raw text
const newRaw = setTitleInRaw(cardBefore.raw, 'New title');
// Write it back in memory: raw replaced at its position
const seedAfterRaw = renameSeed.replace(cardBefore.raw, newRaw);
const rn2 = parsePlan(seedAfterRaw);
const cardAfter = rn2.columns[0].cards[0]; // the same position
truthy(cardAfter, 'stable-id rename: a lookup by position finds the updated card after a rename');
eq(cardAfter.title, 'New title', 'stable-id rename: the new title is read');
eq(cardAfter.id, '2026-06-24:new-title', 'stable-id rename: a new id from the new title');
// Look it up by the old id, the one the PATCH handler got in the URL
const lookupByOldId = rn2.columns[0].cards.find(c => c.id === idBefore);
eq(lookupByOldId, undefined, 'stable-id rename: a lookup by the old id gives undefined, the position is needed');

// A move to another column through serializePlan, Backlog to Doing: Started is added, the card
// is in the target and gone from the source, and the heading in Backlog is untouched.

import { serializePlan } from './parser.ts';

const moveSeed = `# Test

Last updated: 2026-06-26

---

## 📋 Backlog

### Move me to Doing
Description that must not be lost.
- **Type:** story
- **Added:** 2026-06-26

### 💡 Ideas

#### Idea that must stay
Bullet.
- **Added:** 2026-06-26

## 🚀 Doing

## 👀 Review

## ✅ Done
`;

const mv = parsePlan(moveSeed);
const backlogCol = mv.columns.find(c => c.id === 'backlog');
const cardToMove = backlogCol.cards.find(c => c.title === 'Move me to Doing');
truthy(cardToMove, 'move: found the card in Backlog');

// stateColumns with the card moved last in Doing, as PATCH does
const movedState = mv.columns.map(c => {
  if (c.id === 'backlog') {
    return { id: c.id, cards: c.cards.filter(x => x.id !== cardToMove.id).map(x => ({ id: x.id })) };
  }
  if (c.id === 'doing') {
    return { id: c.id, cards: [{ id: cardToMove.id }] };
  }
  return { id: c.id, cards: c.cards.map(x => ({ id: x.id })) };
});

const movedOutput = serializePlan(mv, movedState);
const mv2 = parsePlan(movedOutput);
const backlogAfter = mv2.columns.find(c => c.id === 'backlog');
const doingAfter = mv2.columns.find(c => c.id === 'doing');
eq(backlogAfter.cards.filter(c => c.title === 'Move me to Doing').length, 0, 'move: the card is gone from Backlog');
const moved = doingAfter.cards.find(c => c.title === 'Move me to Doing');
truthy(moved, 'move: the card is in Doing after the move');
eq(moved.metadata['Started'], localDateString(), 'move: Started is added automatically');
eq(moved.metadata['Type'], 'story', 'move: Type is kept');
// The heading and the card under it in Backlog are untouched
const header = backlogAfter.cards.find(c => c.title === '💡 Ideas');
truthy(header && header.isHeader, 'move: the heading stays and is still a heading');
const subcard = backlogAfter.cards.find(c => c.title === 'Idea that must stay');
truthy(subcard, 'move: the card under the heading stays in Backlog');

// Back from Doing to Backlog: Started stays, as a trace of what was begun.
const backState = mv2.columns.map(c => {
  if (c.id === 'doing') {
    return { id: c.id, cards: [] };
  }
  if (c.id === 'backlog') {
    return { id: c.id, cards: [{ id: moved.id }, ...backlogAfter.cards.map(x => ({ id: x.id }))] };
  }
  return { id: c.id, cards: c.cards.map(x => ({ id: x.id })) };
});
const backOutput = serializePlan(mv2, backState);
const mv3 = parsePlan(backOutput);
const backCard = mv3.columns.find(c => c.id === 'backlog').cards.find(c => c.title === 'Move me to Doing');
truthy(backCard, 'move-back: the card is back in Backlog');
truthy(backCard.metadata['Started'], 'move-back: Started is kept as a trace');

// Repositioning within a column. reorderWithinColumn is the logic PATCH uses; body.position is
// 0-based (the CLI turns 1 into 0).
import { reorderWithinColumn, sectionInsertPos, listSectionTitles } from './board-rules.ts';

const ids = ['a', 'b', 'c', 'd'];
eq(reorderWithinColumn(ids, 'd', 0), ['d', 'a', 'b', 'c'], 'reorder: move the last to position 0 (top)');
eq(reorderWithinColumn(ids, 'a', 2), ['b', 'c', 'a', 'd'], 'reorder: move the first to the middle, index 2');
eq(reorderWithinColumn(ids, 'b', 1), ['a', 'b', 'c', 'd'], 'reorder: a move to its own index leaves the order as it is');
eq(reorderWithinColumn(ids, 'a', 99), ['b', 'c', 'd', 'a'], 'reorder: clamped to the list after removal → last (not off by one)');
eq(reorderWithinColumn(ids, 'c', 3), ['a', 'b', 'd', 'c'], 'reorder: position = the last index after removal');
eq(ids, ['a', 'b', 'c', 'd'], 'reorder: does not touch the original array');

// Through serializePlan: the last card in Backlog to position 0, the others keep their order.
const reorderSeed = `# Test

Last updated: 2026-06-29

---

## 📋 Backlog

### Card Alpha
- **Type:** story
- **Added:** 2026-06-29

### Card Beta
- **Type:** story
- **Added:** 2026-06-29

### Card Gamma
- **Type:** story
- **Added:** 2026-06-29

## ✅ Done
`;
const rc = parsePlan(reorderSeed);
const rcBacklog = rc.columns.find(c => c.id === 'backlog');
const gamma = rcBacklog.cards.find(c => c.title === 'Card Gamma');
truthy(gamma, 'reorder-e2e: found Card Gamma (read)');
const reordered = reorderWithinColumn(rcBacklog.cards.map(x => x.id), gamma.id, 0);
const rcState = rc.columns.map(c =>
  c.id === 'backlog' ? { id: c.id, cards: reordered.map(id => ({ id })) }
                     : { id: c.id, cards: c.cards.map(x => ({ id: x.id })) });
const rcAfter = parsePlan(serializePlan(rc, rcState)).columns.find(c => c.id === 'backlog');
eq(rcAfter.cards.map(c => c.title), ['Card Gamma', 'Card Alpha', 'Card Beta'], 'reorder-e2e: Gamma on top, the others keep their order');

// The optional Discovery column: its heading is detected, and a move there adds no Started or
// Completed, since it holds ideas and not work begun.

const discoverySeed = `# Test

Last updated: 2026-06-27

---

## 💡 Discovery

### Unripe idea to be promoted
Only a thought.
- **Added:** 2026-06-27

## 📋 Backlog

### Prio-card
- **Value:** high
- **Type:** story
- **Added:** 2026-06-27

## 🚀 Doing

## 👀 Review

## ✅ Done
`;

const ds = parsePlan(discoverySeed);
const discoveryCol = ds.columns.find(c => c.id === 'discovery');
truthy(discoveryCol, 'discovery: the column is detected');
eq(discoveryCol?.name, 'Discovery', 'discovery: the name is "Discovery"');
eq(discoveryCol?.emoji, '💡', 'discovery: the emoji is 💡');
eq(discoveryCol?.writable, true, 'discovery: writable=true');
const idea = discoveryCol?.cards.find(c => c.title === 'Unripe idea to be promoted');
truthy(idea, 'discovery: the card in Discovery is found');
eq(idea?.metadata['Started'], undefined, 'discovery: a card there has no Started');

// Discovery to Backlog adds no Started either.
const promoteState = ds.columns.map(c => {
  if (c.id === 'discovery') {
    return { id: c.id, cards: c.cards.filter(x => x.id !== idea.id).map(x => ({ id: x.id })) };
  }
  if (c.id === 'backlog') {
    return { id: c.id, cards: [{ id: idea.id }, ...c.cards.map(x => ({ id: x.id }))] };
  }
  return { id: c.id, cards: c.cards.map(x => ({ id: x.id })) };
});
const promotedOut = serializePlan(ds, promoteState);
const ds2 = parsePlan(promotedOut);
const promoted = ds2.columns.find(c => c.id === 'backlog').cards.find(c => c.title === 'Unripe idea to be promoted');
truthy(promoted, 'discovery → backlog: the card moved');
eq(promoted.metadata['Started'], undefined, 'discovery → backlog: no Started (still before Doing)');

// ── Advisory locks ──
// The lock map in memory: a second taker gets a conflict, exemptLockId lets the holder
// through, release is idempotent, and expired locks do not count.

import { acquireLock, releaseLock, refreshLock, getLock, listLocksForProject, _resetForTests } from './lock.ts';

_resetForTests();
const lockA: any = acquireLock({ project: 'P', cardId: 'C1', locker: 'cli@1' });
truthy(lockA.ok, 'lock: the first acquire is OK');
truthy(lockA.lock?.lockId, 'lock: lockId is returned');

const lockB: any = acquireLock({ project: 'P', cardId: 'C1', locker: 'cli@2' });
eq(lockB.ok, false, 'lock: another locker → conflict');
truthy(lockB.conflict?.lockId, 'lock: the conflict has the details');

// The same locker refreshes and gets the same lockId
const lockARefresh: any = acquireLock({ project: 'P', cardId: 'C1', locker: 'cli@1' });
truthy(lockARefresh.ok, 'lock: the same locker refreshes OK');
eq(lockARefresh.lock.lockId, lockA.lock.lockId, 'lock: a refresh keeps the lockId');

const lockGet1 = getLock({ project: 'P', cardId: 'C1', exemptLockId: lockA.lock.lockId });
eq(lockGet1, null, 'lock: exemptLockId lets the holder through');
const lockGet2 = getLock({ project: 'P', cardId: 'C1', exemptLockId: 'wrong' });
truthy(lockGet2, 'lock: the wrong exemptLockId blocks');

const lockC = acquireLock({ project: 'P', cardId: 'C2', locker: 'cli@2' });
truthy(lockC.ok, 'lock: another cardId is not affected');

const lockList = listLocksForProject('P');
eq(lockList.length, 2, 'lock: both locks are listed');

const lockRel1 = releaseLock({ lockId: lockA.lock.lockId });
truthy(lockRel1.released, 'lock: release succeeds');
const lockRel2 = releaseLock({ lockId: lockA.lock.lockId });
eq(lockRel2.released, false, 'lock: releasing a lock that is gone is idempotent');

_resetForTests();
const lockExp = acquireLock({ project: 'P', cardId: 'C3', locker: 'cli@1', ttlSeconds: 0.001 });
truthy(lockExp.ok, 'lock: created with a short TTL');
await new Promise<void>(r => setTimeout(r, 20));
const lockGetExp = getLock({ project: 'P', cardId: 'C3' });
eq(lockGetExp, null, 'lock: an expired one is released automatically by getLock');

// refreshLock extends a lock without changing its lockId, for `wahss begin`, which keeps it
// alive with a heartbeat. An expired lock is not extended.

_resetForTests();
const refA: any = acquireLock({ project: 'P', cardId: 'C-refresh', locker: 'cli@1', ttlSeconds: 5 });
truthy(refA.ok, 'refresh, before: lock created');
const expiresBefore = refA.lock.expiresAt;
await new Promise<void>(r => setTimeout(r, 30));
const refB: any = refreshLock({ lockId: refA.lock.lockId, ttlSeconds: 10 });
truthy(refB.ok, 'refresh: existing lock refresh OK');
truthy(refB.lock.expiresAt > expiresBefore, 'refresh: expiresAt is measurably later');
eq(refB.lock.lockId, refA.lock.lockId, 'refresh: the lockId is unchanged');

const afterRefresh = getLock({ project: 'P', cardId: 'C-refresh' });
truthy(afterRefresh, 'refresh: getLock finds the lock after a refresh');
truthy(afterRefresh.expiresAt > expiresBefore, 'refresh: getLock returns the updated expiresAt');

const refUnknown: any = refreshLock({ lockId: 'lock_does_not_exist', ttlSeconds: 5 });
eq(refUnknown.ok, false, 'refresh: an unknown lockId → ok:false');
eq(refUnknown.reason, 'no-such-lock', 'refresh: an unknown lockId → no-such-lock');

_resetForTests();
const refExp: any = acquireLock({ project: 'P', cardId: 'C-exp', locker: 'cli@1', ttlSeconds: 0.001 });
truthy(refExp.ok, 'refresh-expired, before: a lock with a short TTL is created');
await new Promise<void>(r => setTimeout(r, 20));
const refExpResult: any = refreshLock({ lockId: refExp.lock.lockId, ttlSeconds: 10 });
eq(refExpResult.ok, false, 'refresh: expired lock → ok:false');
eq(refExpResult.reason, 'no-such-lock', 'refresh: an expired lock → no-such-lock (cleaned up)');
const expGone = getLock({ project: 'P', cardId: 'C-exp' });
eq(expGone, null, 'refresh-expired: the lock is cleaned up after an attempt to refresh an expired one');

// The automatic lock taken for the length of one request
_resetForTests();
const autoLock: any = acquireLock({ project: 'P', cardId: 'C-auto', locker: 'cli-auto', reason: 'PATCH /api/cards/P/C-auto', ttlSeconds: 5 });
truthy(autoLock.ok, 'auto-lock: cli-auto acquire OK');
eq(autoLock.lock.locker, 'cli-auto', 'auto-lock: the locker is cli-auto');
truthy(autoLock.lock.reason.includes('PATCH'), 'auto-lock: the reason holds the HTTP method');
const autoConflict = acquireLock({ project: 'P', cardId: 'C-auto', locker: 'cli@1', ttlSeconds: 5 });
eq(autoConflict.ok, false, 'auto-lock: another locker gets a conflict while it is active');
const autoRel = releaseLock({ lockId: autoLock.lock.lockId });
truthy(autoRel.released, 'auto-lock: release after the request succeeds');
const afterRelease = acquireLock({ project: 'P', cardId: 'C-auto', locker: 'cli@1', ttlSeconds: 5 });
truthy(afterRelease.ok, 'auto-lock: a new acquire is possible after release');

// The default position per column. Last in Done would let auto-archiving take the card that
// was just added.

import { defaultInsertPos, cardsToArchive, cardsToArchiveProtected, parseArchiveHeadings, DONE_ARCHIVE_LIMIT, DONE_KEEP_CHOICES, normalizeDoneKeep, doneKeepError } from './board-rules.ts';

const tenCards = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, isHeader: false }));

// doing, review, done: the top (index 0)
eq(defaultInsertPos('doing', tenCards), 0, 'defaultPos: doing → top (0)');
eq(defaultInsertPos('review', tenCards), 0, 'defaultPos: review → top (0)');
eq(defaultInsertPos('done', tenCards), 0, 'defaultPos: done → top (0)');

// backlog without a heading: last, since it is a queue in priority order
eq(defaultInsertPos('backlog', tenCards), 10, 'defaultPos: backlog without a heading → last (length)');

// backlog with a heading: before the first one, among the decided cards
const backlogWithHeader = [
  { id: 'a', isHeader: false },
  { id: 'b', isHeader: false },
  { id: 'h', isHeader: true },   // 💡 Idéer
  { id: 'i1', isHeader: false },
];
eq(defaultInsertPos('backlog', backlogWithHeader), 2, 'defaultPos: backlog → before the first heading (idx 2)');

// waiting and later: the same as backlog
eq(defaultInsertPos('waiting', tenCards), 10, 'defaultPos: waiting → last');
eq(defaultInsertPos('later', tenCards), 10, 'defaultPos: later → last');

// An empty column: 0, whichever it is
eq(defaultInsertPos('done', []), 0, 'defaultPos: empty done → 0');
eq(defaultInsertPos('backlog', []), 0, 'defaultPos: empty backlog → 0');

// "Last" never lands in or after a group under a heading: the first heading decides, however
// many groups follow.

// A column that starts with a heading and has no loose cards: the card goes first, not into
// the group.
const startsWithHeader = [
  { id: 'h', isHeader: true },
  { id: 'g1', isHeader: false },
  { id: 'g2', isHeader: false },
];
eq(defaultInsertPos('backlog', startsWithHeader), 0,
  'defaultPos: the column starts with a heading → the card goes first (idx 0), not into the group');

// Several groups: before the first heading, never between or after them.
const multiHeaderGroups = [
  { id: 'a', isHeader: false },
  { id: 'h1', isHeader: true },
  { id: 'g1a', isHeader: false },
  { id: 'h2', isHeader: true },
  { id: 'g2a', isHeader: false },
];
eq(defaultInsertPos('backlog', multiHeaderGroups), 1,
  'defaultPos: several groups → before the first heading (idx 1), not between or after them');

// Loose cards followed by one group at the end: after the last loose card, before the heading.
const trailingHeaderGroup = [
  { id: 'u1', isHeader: false },
  { id: 'u2', isHeader: false },
  { id: 'h', isHeader: true },
  { id: 'g1', isHeader: false },
  { id: 'g2', isHeader: false },
];
eq(defaultInsertPos('backlog', trailingHeaderGroup), 2,
  'defaultPos: a group at the end → the card goes after the last loose card (idx 2), before the heading');

// Headings do not change the default for doing, review and done.
eq(defaultInsertPos('doing', trailingHeaderGroup), 0,
  'defaultPos: doing with a group → still the top (0)');
eq(defaultInsertPos('review', trailingHeaderGroup), 0,
  'defaultPos: review with a group → still the top (0)');
eq(defaultInsertPos('done', trailingHeaderGroup), 0,
  'defaultPos: done with a group → still the top (0)');

// ── Default placement by card type for `wahss add` ──
// One test per type: the column, and top (index 0) or defaultInsertPos.
import { defaultAddPlacement, normalizeColumnId, stripStatusEmojiFromTitle } from './board-rules.ts';

// Status emojis are stripped from titles when written, so the file follows the format's own
// rule. In board-rules.ts.
eq(stripStatusEmojiFromTitle('✅ Finished now'), 'Finished now',
  'stripEmoji: a leading ✅ is stripped, then trimmed');
eq(stripStatusEmojiFromTitle('Fix 🔴 urgent thing'), 'Fix urgent thing',
  'stripEmoji: a 🔴 inside is stripped, whitespace collapsed');
eq(stripStatusEmojiFromTitle('🟡🟢🟠🔵🟣⚪⚠️❗ everything'), 'everything',
  'stripEmoji: the whole list is stripped');
eq(stripStatusEmojiFromTitle('Normal title without emoji'), 'Normal title without emoji',
  'stripEmoji: a title without a status emoji is untouched');
eq(stripStatusEmojiFromTitle('Deploy 🚀 now'), 'Deploy 🚀 now',
  'stripEmoji: another emoji (🚀) is kept');
eq(stripStatusEmojiFromTitle('✅'), '',
  'stripEmoji: only emojis → an empty string (the caller\'s check for empty titles catches it)');

// Turns a placement into a 0-based index among the target column's cards.
function placementIndex(placement, cards) {
  return placement.top ? 0 : defaultInsertPos(placement.column, cards);
}
// A column without headings: defaultInsertPos = length (last).
const sampleCol = Array.from({ length: 3 }, (_, i) => ({ id: `s${i}`, isHeader: false }));

// bug: top of backlog, it should be seen right away
const pBug = defaultAddPlacement('bug', true);
eq(pBug.column, 'backlog', 'addPlacement: bug → backlog');
eq(placementIndex(pBug, sampleCol), 0, 'addPlacement: bug → top (index 0)');

// task: top of backlog
const pTask = defaultAddPlacement('task', true);
eq(pTask.column, 'backlog', 'addPlacement: task → backlog');
eq(placementIndex(pTask, sampleCol), 0, 'addPlacement: task → top (index 0)');

// story: last in backlog, also when there is a Discovery column. A rough idea goes to
// Discovery with an explicit --column.
const pStoryDisc = defaultAddPlacement('story', true);
eq(pStoryDisc.column, 'backlog', 'addPlacement: story (with discovery too) → backlog');
eq(placementIndex(pStoryDisc, sampleCol), 3, 'addPlacement: story → last (length)');

const pStoryNo = defaultAddPlacement('story', false);
eq(pStoryNo.column, 'backlog', 'addPlacement: story without discovery → backlog');
eq(placementIndex(pStoryNo, sampleCol), 3, 'addPlacement: story without discovery → last (length)');

// no type: last in backlog, whether there is a Discovery or not
const pNone = defaultAddPlacement(null, true);
eq(pNone.column, 'backlog', 'addPlacement: no type → backlog (with discovery too)');
eq(placementIndex(pNone, sampleCol), 3, 'addPlacement: no type → last (length)');
truthy(!pNone.top, 'addPlacement: no type, top=false');
eq(defaultAddPlacement(undefined, false).column, 'backlog', 'addPlacement: undefined type → backlog');

// "Last" goes through defaultInsertPos, so a new card does not end up in or after a group at
// the end.
const trailingHeaderCol = [
  { id: 'd1', isHeader: false },
  { id: 'h', isHeader: true },
  { id: 'dg1', isHeader: false },
];
eq(placementIndex(pStoryDisc, trailingHeaderCol), 1,
  'addPlacement: story with a group at the end → before the heading (idx 1), not in the group');

// Adding to a full Done archives the oldest card, not the new one: ten cards, the newest on
// top, and a new one at defaultInsertPos('done').
const doneBefore = Array.from({ length: 10 }, (_, i) => ({ id: `done${i}`, isHeader: false }));
const insertAt = defaultInsertPos('done', doneBefore);
const doneAfterAdd = [...doneBefore];
doneAfterAdd.splice(insertAt, 0, { id: 'NEW', isHeader: false });
eq(doneAfterAdd.length, 11, 'archive-roundtrip: Done has 11 after the add');
eq(doneAfterAdd[0].id, 'NEW', 'archive-roundtrip: the new card is on top');
const archived = cardsToArchive(doneAfterAdd);
eq(archived.length, 1, 'archive-roundtrip: exactly one card is archived');
eq(archived[0].id, 'done9', 'archive-roundtrip: the oldest (at the bottom) is archived');
truthy(!archived.some(c => c.id === 'NEW'), 'archive-roundtrip: the new card is not archived');
eq(DONE_ARCHIVE_LIMIT, 10, 'DONE_ARCHIVE_LIMIT = 10');

// ── The Done limit from Settings ──
// 5, 10, 20 or 50. Anything else gives the default 10, a broken state file included, so the
// limit is always one of them.
{
  eq([...DONE_KEEP_CHOICES], [5, 10, 20, 50], 'doneKeep: the choices');
  eq([5, 10, 20, 50].map(normalizeDoneKeep), [5, 10, 20, 50], 'doneKeep: every choice applies as it is');
  eq([undefined, null, 0, 1, 7, 11, 100, '5', -5, NaN, 5.5, {}].map(normalizeDoneKeep),
    [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10], 'doneKeep: anything else gives the default 10');
  eq(doneKeepError({}), null, 'doneKeepError: the field is missing, no error');
  eq(doneKeepError({ theme: 'dark' }), null, 'doneKeepError: other keys, no error');
  eq([5, 10, 20, 50].map(v => doneKeepError({ doneKeep: v })), [null, null, null, null], 'doneKeepError: the choices are accepted');
  for (const bad of [7, '5', null, 0, 100]) {
    eq([doneKeepError({ doneKeep: bad })?.code, doneKeepError({ doneKeep: bad })?.params], ['done-keep-invalid', { choices: '5, 10, 20, 50', value: JSON.stringify(bad) }],
      `doneKeepError: ${JSON.stringify(bad)} is rejected with the choices in the message`);
  }
  // Limit 5 with protection: six old cards and a protected new one. The oldest goes; the
  // protected one stays and takes no place.
  const seven = [{ id: 'NEW', isHeader: false }, ...Array.from({ length: 6 }, (_, i) => ({ id: `g${i}`, isHeader: false }))];
  eq(cardsToArchiveProtected(seven, 'NEW', 5).map(c => c.id), ['g5'], 'limit 5: six old and one protected → the oldest is archived');
  eq(cardsToArchiveProtected(seven.slice(0, 6), 'NEW', 5).map(c => c.id), [], 'limit 5: five old and one protected → nothing is archived');
}

// With an explicit --position last the new card lands at the bottom of a full Done, right
// where cardsToArchive takes its candidates, and would be archived in the request that created
// it.
{
  // Eleven cards, already over the limit, and the new one last.
  const doneFull = Array.from({ length: 11 }, (_, i) => ({ id: `done${i}`, isHeader: false }));
  const doneWithExplicitLast = [...doneFull, { id: 'NEW-LAST', isHeader: false }];
  eq(doneWithExplicitLast.length, 12, 'explicit-last: Done has 12 after the insert');
  eq(doneWithExplicitLast[11].id, 'NEW-LAST', 'explicit-last: the new card is last (as requested)');

  // Without protection the bottom one is trimmed, which is the card just created.
  const unprotected = cardsToArchive(doneWithExplicitLast);
  eq(unprotected.length, 2, 'explicit-last (unprotected): two cards would be archived (12-10)');
  eq(unprotected[unprotected.length - 1].id, 'NEW-LAST',
    'explicit-last (unprotected): the card just created would be archived');

  // With protection it is left out before the limit is counted, and the oldest of the others
  // goes instead.
  const protectedResult = cardsToArchiveProtected(doneWithExplicitLast, 'NEW-LAST');
  eq(protectedResult.length, 1, 'explicit-last (protected): one card is archived in total (11 others - limit 10)');
  eq(protectedResult[0].id, 'done10', 'explicit-last (protected): the oldest of the others is archived, not the new one');
  truthy(!protectedResult.some(c => c.id === 'NEW-LAST'),
    'explicit-last (protected): the card just created is not archived');

  const doneNotFull = Array.from({ length: 9 }, (_, i) => ({ id: `d${i}`, isHeader: false }));
  const doneNotFullPlusNew = [...doneNotFull, { id: 'NEW-OK', isHeader: false }];
  eq(cardsToArchiveProtected(doneNotFullPlusNew, 'NEW-OK').length, 0,
    'explicit-last: nothing is archived when Done with the new card is within the limit');
}

// parseArchiveHeadings: list --archive mirrors PLAN-ARCHIVE.md
const archiveMd = `# Wahssboard – Archive

Last updated: 2026-06-28

## 2026-06

### Fixed bug one
Description.
- **Completed:** 2026-06-28

#### Sub-card under section
- **Completed:** 2026-06-27

## 2026-05

### Older card
`;
const heads = parseArchiveHeadings(archiveMd);
contains(heads, h => h.type === 'section' && h.text === '2026-06', 'archive: 2026-06 section');
contains(heads, h => h.type === 'section' && h.text === '2026-05', 'archive: 2026-05 section');
contains(heads, h => h.type === 'card' && h.text === 'Fixed bug one', 'archive: ### card title');
contains(heads, h => h.type === 'card' && h.text === 'Sub-card under section', 'archive: #### card title');
contains(heads, h => h.type === 'card' && h.text === 'Older card', 'archive: a card in the second section');
truthy(!heads.some(h => h.text.includes('Wahssboard – Archive')), 'archive: the top heading (# ) is ignored');
eq(parseArchiveHeadings('').length, 0, 'archive: empty text → no headings');

// ── API client: the lock header on writes ──
// The panel holds a lock on the card while it is open. Without X-Wahss-Lock-Id on the write,
// the server sees the panel's own lock and answers 423 on every card one tries to save.

import { patchCard, archiveCard, deleteCard, saveBoard, subscribePauseWait, isWaitingForPause, __setPauseTimingForTest, __pauseTimingForTest } from '../src/lib/api.ts';

async function captureFetch(fn) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    calls.push({ url, opts: opts || {} });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}) } as any);
  };
  try { await fn(); } finally { globalThis.fetch = orig; }
  return calls;
}

// ── Write pause in the client ──
// A paused write waits: it is retried for as long as the server answers 423 with `pause`, not
// for a fixed time. A card lock (423 without pause), 409 and server errors go straight
// through. Two writes during one pause are queued, and the second carries the mtime of the
// first, or it would get 409 for our own write.
{
  const answer = (status, body) => {
    const r: any = { ok: status < 400, status, statusText: String(status), json: async () => body };
    r.clone = () => r;
    return r;
  };
  const paused = () => answer(423, { error: 'pausat', pause: { project: 'P' } });
  const orig = globalThis.fetch;
  // The client's limit may never be shorter than the longest pause the server allows, or it
  // gives up while the pause is still legitimate.
  truthy(__pauseTimingForTest().capMs >= 1800 * 1000, 'api: the client\'s limit covers the longest pause the server allows');
  try {
    // The default interval is measured once in real time: the retry comes after about one
    // interval, not at once.
    let call = 0;
    globalThis.fetch = async () => (++call === 1 ? paused() : answer(200, { card: { id: 'C1' } }));
    const t0 = Date.now();
    let res = null;
    try { res = await patchCard('P', 'C1', { title: 'x' }); } catch { /* counted below */ }
    eq(res?.card?.id, 'C1', 'api: a paused response is retried and succeeds');
    truthy(Date.now() - t0 >= 1800, `api: the retry waits one polling interval (${Date.now() - t0} ms)`);

    __setPauseTimingForTest({ pollMs: 5 });
    // The wait is bounded by the limit: with a long one the whole pause is waited out, with a
    // short one it gives up.
    call = 0;
    globalThis.fetch = async () => (++call <= 40 ? paused() : answer(200, { card: { id: 'C1' } }));
    res = null;
    try { res = await patchCard('P', 'C1', { title: 'x' }); } catch { /* */ }
    eq(res?.card?.id, 'C1', 'api: a long pause is waited out for as long as it lasts');
    eq(call, 41, 'api: ...with one attempt per interval until the pause ends');

    // Listeners are told when the waiting starts and ends.
    const events = [];
    const endPause = subscribePauseWait((proj, waiting) => events.push(`${proj}:${waiting}`));
    call = 0;
    globalThis.fetch = async () => (++call <= 2 ? paused() : answer(200, { card: { id: 'C1' } }));
    const running = patchCard('P', 'C1', { title: 'x' });
    await new Promise<void>(r => setTimeout(r, 2));
    const meanwhile = isWaitingForPause('P');
    await running;
    endPause();
    truthy(meanwhile, 'api: isWaitingForPause is true while the write waits');
    eq(events, ['P:true', 'P:false'], 'api: listeners are told that waiting starts and ends');
    eq(isWaitingForPause('P'), false, 'api: ...and no waiting is left afterwards');

    // Two drags during one pause: queued in order, and the second carries the mtime of the
    // first instead of its own old one.
    const sent = [];
    let released = false;
    globalThis.fetch = async (url, o) => {
      if (!released) return paused();
      const b = JSON.parse(o.body);
      sent.push(b);
      return answer(200, { mtime: 1000 + sent.length, columns: [] });
    };
    const first = saveBoard('P', { mtime: 500, columns: [{ id: 'a' }] });
    const other = saveBoard('P', { mtime: 500, columns: [{ id: 'b' }] });
    await new Promise<void>(r => setTimeout(r, 20));
    released = true;
    await Promise.all([first, other]);
    eq(sent.map(b => b.columns[0].id), ['a', 'b'], 'api: writes during a pause reach the server in order');
    eq(sent.map(b => b.mtime), [500, 1001], 'api: the queued write carries the mtime of the first');

    // Without a pause the mtime is never touched.
    sent.length = 0;
    await saveBoard('P', { mtime: 700, columns: [{ id: 'c' }] });
    eq(sent[0]?.mtime, 700, 'api: without a pause the caller\'s mtime is sent untouched');

    // The limit: a server that never releases gives the error in the end.
    __setPauseTimingForTest({ pollMs: 5, capMs: 30 });
    globalThis.fetch = async () => paused();
    let error = null;
    try { await patchCard('P', 'C1', { title: 'x' }); } catch (e) { error = e; }
    eq(error?.status, 423, 'api: a pause that is never released gives 423 as an error in the end');

    // A card lock and a 409 go straight through. The limit stays short, so code that wrongly
    // retries a lock fails instead of hanging.
    for (const [status, body, name] of [[423, { error: 'locked', lock: { lockId: 'L' } }, 'card-lock'], [409, { error: 'mtime' }, '409']]) {
      call = 0;
      globalThis.fetch = async () => { call++; return answer(status, body); };
      error = null;
      try { await patchCard('P', 'C1', { title: 'x' }); } catch (e) { error = e; }
      eq(error?.status, status, `api: ${name} is thrown as before`);
      eq(call, 1, `api: ...${name} without a retry`);
    }
  } finally {
    globalThis.fetch = orig;
    __setPauseTimingForTest({ pollMs: 2000, capMs: 31 * 60 * 1000 });
  }
}

{
  const calls = await captureFetch(() => patchCard('P', 'C1', { title: 'x' }, 'lock_42'));
  eq(calls[0].opts.headers['X-Wahss-Lock-Id'], 'lock_42', 'api: patchCard sends X-Wahss-Lock-Id when lockId is given');
}
{
  const calls = await captureFetch(() => patchCard('P', 'C1', { title: 'x' }));
  eq('X-Wahss-Lock-Id' in calls[0].opts.headers, false, 'api: patchCard without lockId sets no lock header');
}
{
  const calls = await captureFetch(() => archiveCard('P', 'C1', 'lock_7'));
  eq(calls[0].opts.headers['X-Wahss-Lock-Id'], 'lock_7', 'api: archiveCard sends X-Wahss-Lock-Id');
}
{
  const calls = await captureFetch(() => deleteCard('P', 'C1', 'lock_9'));
  eq(calls[0].opts.headers['X-Wahss-Lock-Id'], 'lock_9', 'api: deleteCard sends X-Wahss-Lock-Id');
}

// The force header, for the panel's Force button: set only when force is true, and never at
// the cost of the mtime check.

{
  const calls = await captureFetch(() => patchCard('P', 'C1', { title: 'x', mtime: 111 }, 'lock_1', true));
  eq(calls[0].opts.headers['X-Wahss-Force'], '1', 'api: patchCard with force=true sends X-Wahss-Force');
  eq(calls[0].opts.headers['X-Wahss-Lock-Id'], 'lock_1', 'api: force does not turn off the lock header');
  eq(JSON.parse(calls[0].opts.body).mtime, 111, 'api: force keeps the mtime in the body (the 409 check applies to a forced write too)');
}
{
  const calls = await captureFetch(() => patchCard('P', 'C1', { title: 'x', mtime: 222 }, 'lock_1', false));
  eq('X-Wahss-Force' in calls[0].opts.headers, false, 'api: patchCard with force=false sets no force header');
  eq(JSON.parse(calls[0].opts.body).mtime, 222, 'api: the mtime is sent without force too');
}
{
  const calls = await captureFetch(() => patchCard('P', 'C1', { title: 'x', mtime: 333 }));
  eq('X-Wahss-Force' in calls[0].opts.headers, false, 'api: patchCard without a force argument sets no force header');
  eq(JSON.parse(calls[0].opts.body).mtime, 333, 'api: the mtime is sent with neither lock nor force');
}

// notePendingWriter: a write stopped by a locked card (423) leaves a mark on the lock, so the
// panel can show that someone wants to write.

import { acquireLock as _acq, releaseLock as _rel, notePendingWriter, listLocksForProject as _list, _resetForTests as _reset } from './lock.ts';

_reset();
{
  const { ok } = _acq({ project: 'P', cardId: 'C1', locker: 'ui-abc', reason: 'Panel öppen' });
  truthy(ok, 'pendingWriter: a lock taken by the panel');
  // `wahss show` prints the reason. A tab opened before the switch to English sends the old
  // Swedish word.
  eq(_list('P')[0].reason, 'open on the board', 'lock reason: an older tab gives the English reason');
  eq(['panel', 'edit text', undefined].map((reason, i) => (_acq({ project: 'REASON', cardId: `S${i}`, locker: 'ui-abc', reason }) as any).lock.reason),
    ['open on the board', 'edit text', ''], 'lock reason: the board\'s own word is printed out, other reasons stand as they are');

  // `by` comes from the request, so the callers cannot get it wrong.
  const cliReq = { headers: { 'x-wahss-client': 'cli' } };
  const noted = notePendingWriter({ project: 'P', cardId: 'C1', req: cliReq, reason: 'PATCH' });
  truthy(noted, 'pendingWriter: notePendingWriter returns true for a locked card');

  const locks = _list('P');
  eq(locks.length, 1, 'pendingWriter: one lock in the list');
  eq(locks[0].pendingWriter?.by, 'code', 'pendingWriter: by comes from the request (cli → code)');
  eq(locks[0].pendingWriter?.reason, 'PATCH', 'pendingWriter: the reason is kept');

  // Every kind of writer, not only code. No header means the user's own other device.
  for (const [client, expected] of [['cowork', 'cowork'], ['chat', 'chat'], [undefined, 'me']]) {
    notePendingWriter({ project: 'P', cardId: 'C1', req: { headers: client ? { 'x-wahss-client': client } : {} }, reason: 'PATCH' });
    eq(_list('P')[0].pendingWriter?.by, expected, `pendingWriter: ${client || 'without header'} → ${expected}`);
  }

  eq(notePendingWriter({ project: 'P', cardId: 'UNKNOWN', req: cliReq }), false, 'pendingWriter: false for a card that is not locked');

  _rel({ lockId: locks[0].lockId });
  eq(_list('P').length, 0, 'pendingWriter: a released lock → the list is empty and the mark gone');
}
_reset();

// isUnknownCard: the CLI is always the latest code, the server only after a restart. Both
// kinds of answer must be recognised, or the id lookup fails.
import { isUnknownCard } from '../bin/lib/client-rules.ts';
eq([[404, { error: 'x', code: 'card-unknown' }], [404, { error: 'okänt card-id: k' }]].map(([s, d]) => isUnknownCard(s as number, d)), [true, true],
  'unknown card: an answer with a code and one from an older server');
eq([[404, { error: 'x', code: 'project-unknown' }], [404, {}], [404, null], [400, { code: 'card-unknown' }]].map(([s, d]) => isUnknownCard(s as number, d)), [false, false, false, false],
  'unknown card: CONTROL other answers are not');

// An agent's sandbox refuses the connection before anything is sent. The error is on `cause`.
import { neverSent, connectForbidden } from '../bin/lib/client-rules.ts';
{
  const err = (code: string, syscall: string) => ({ message: 'fetch failed', cause: { code, syscall } });
  const several = (...codes: string[]) => ({ message: 'fetch failed', cause: { code: codes[0], errors: codes.map(code => ({ code, syscall: 'connect' })) } });
  const both = (e: any) => [neverSent(e), connectForbidden(e)];
  eq([err('EPERM', 'connect'), err('EACCES', 'connect'), several('EPERM', 'EPERM')].map(both), [[true, true], [true, true], [true, true]],
    'sandbox: a forbidden connection was never sent, also to a name with two addresses');
  eq([err('EPERM', 'write'), err('ECONNRESET', 'read'), several('EPERM', 'ECONNRESET')].map(both), [[false, false], [false, false], [false, false]],
    'sandbox: any other error may have been sent');
  eq(both(err('ECONNREFUSED', 'connect')), [true, false], 'sandbox: CONTROL a closed port is not forbidden');
}

// matchCardRef: which card a title points out. A write takes the whole title
// and no beginning of it: when the card with that title is gone, the same text would hit the next.
import { matchCardRef, wholeTitleSlug } from '../bin/lib/client-rules.ts';
import { slugifyTitle as cutSlug } from './parser.ts';
{
  const START = 'The export keeps the order of the columns';
  const cards = [
    { id: 'in-list', title: `${START} in the list` },
    { id: 'on-board', title: `${START} on the board` },
    { id: 'other', title: 'A long title that no other card shares any part of' },
    { id: 'twin-1', title: 'Twin' }, { id: 'twin-2', title: 'Twin' },
    { id: 'long-twin-1', title: 'Two cards that have the very same long title in the file' },
    { id: 'long-twin-2', title: 'Two cards that have the very same long title in the file' },
    { id: 'exactly-40', title: 'Exactly forty characters in this title.x' },
    { id: 'over-40', title: 'Exactly forty characters in this title.x and more' },
  ];
  const found = (raw: string, write: boolean) => { const r = matchCardRef(cards, raw, { write }); return [r.id, r.matches.length]; };
  const cut = 'the-export-keeps-the-order-of-the-column';
  eq([cut.length, cutSlug(cards[0].title), cutSlug(cards[1].title)], [40, cut, cut], 'card by title: CONTROL two titles have the same first 40 characters');
  for (const [raw, write, want, label] of [
    ['a-long-title-that-no-other-card-shares-any-part-of', true, ['other', 1], 'write: the whole title, longer than 40 characters'],
    ['a-long-title-that-no-other-card-shares-a', true, [null, 0], 'write: its first 40 characters, as in an old id'],
    ['a-long-title-that-no-other-card-shares-an', true, [null, 0], 'write: 41 characters'],
    ['a-long-title-that-no-other-card-shares', true, [null, 0], 'write: 38 characters'],
    ['a-long-title-that-no-other-card-shares-any-part-of-it', true, [null, 0], 'write: more than the whole title'],
    [`${cut}s-in-the-list`, true, ['in-list', 1], 'write: the whole title tells two with the same beginning apart, the first'],
    [`${cut}s-on-the-board`, true, ['on-board', 1], 'write: and the second'],
    [cut, true, [null, 0], 'write: the 40 characters that two cards share'],
    ['twin', true, [null, 2], 'write: two cards with the same title give no card'],
    ['two-cards-that-have-the-very-same-long-title-in-the-file', true, [null, 2], 'write: two with the same long title give no card'],
    ['exactly-forty-characters-in-this-title-x', true, ['exactly-40', 1], 'write: a whole title wins over the beginning of another'],
    ['exactly-forty-characters-in-this-title-x-and-more', true, ['over-40', 1], 'write: CONTROL the longer one is found by its whole title'],
    ['on-boar', true, [null, 0], 'write: the beginning of an id gives no card'],
    [`${cut}s-in-the-list`, false, ['in-list', 1], 'read: the whole title'],
    ['a-long-title-that-no-other-card-shares-an', false, ['other', 1], 'read: any beginning, also over 40 characters'],
    ['exactly-forty-characters-in-this-title-x', false, ['exactly-40', 1], 'read: a whole title wins over the beginning of another'],
    ['the-export', false, [null, 2], 'read: a beginning that two cards share gives no card'],
    ['on-boar', false, ['on-board', 1], 'read: the beginning of an id'],
  ] as [string, boolean, [string | null, number], string][]) eq(found(raw, write), want, `card by title, ${label}`);
  // The cards that a refused write lists: they begin so, or have the text as their old id.
  const near = (raw: string, write = true) => matchCardRef([...cards, { id: '2026-08-01:old-title', title: 'New title' }], raw, { write }).near?.map(k => k.id);
  for (const [raw, want] of [[cut, ['in-list', 'on-board']], ['on-boar', ['on-board']], ['old-title', ['2026-08-01:old-title']], ['old-titl', []], ['twin', []], ['nothing-like-it', []]] as [string, string[]][]) {
    eq(near(raw), want, `card by title, write: the cards close to ${raw}`);
  }
  eq(near(cut, false), [], 'card by title, read: nothing is only close');
  // The card with the title disappears or gets another one. The same text never finds the next.
  const [gone, next] = cards.slice(-2);
  const text = wholeTitleSlug(gone.title);
  eq(matchCardRef([gone, next], text, { write: true }).id, gone.id, 'card by title: CONTROL the text finds the first card');
  for (const [now, label] of [[[next], 'gone'], [[{ ...gone, title: 'Another title' }, next], 'renamed']] as [typeof cards, string][]) {
    eq(matchCardRef(now, text, { write: true }).id, null, `card by title: the first card is ${label}, and a write with its title finds nothing`);
  }
  // The rule is written in two places, so that ids never change. The first 40 characters must
  // be the same in both.
  for (const title of ['Åäö é ñ in a title that goes on for more than forty characters', '--- A "quoted" -- title! ---', 'ﬁne ligature and ① a number in a circle, both long enough', '日本語', '', 'x'.repeat(39) + ' y z', `${START} in the list`]) {
    eq(wholeTitleSlug(title).slice(0, 40), cutSlug(title), `card by title: the whole title begins as the id does (${title})`);
  }
  eq(wholeTitleSlug('Räksmörgås och kaffe till alla som kommer på mötet'), 'raksmorgas-och-kaffe-till-alla-som-kommer-pa-motet', 'card by title: the whole title is not cut');
}

// forceRefusedMessage: the advice depends on the holder. `cli-auto` is a lock for one request,
// with no session to end.

import { forceRefusedMessage } from './lock.ts';

{
  const panel = forceRefusedMessage('ui-abc123');
  eq(panel.code, 'lock-held-by-panel', 'force advice: panel lock');
  truthy(!/wahss end/.test(panel.error), 'force advice: a panel lock does not get the CLI advice');

  const auto = forceRefusedMessage('cli-auto');
  eq(auto.code, 'lock-held-by-write', 'force advice: cli-auto is a write in progress');
  truthy(!/wahss end/.test(auto.error), 'force advice: cli-auto is not told to run wahss end');

  const cli = forceRefusedMessage('cli@4711');
  eq([cli.code, cli.params], ['lock-held', { holder: 'cli@4711' }], 'force advice: a long-lived CLI lock names the holder');
  truthy(/cli@4711/.test(cli.error) && /wahss end/.test(cli.error), 'force advice: a long-lived CLI lock keeps the advice about wahss end');

  // An unknown or empty holder is treated like cli@, the only remaining kind.
  eq(forceRefusedMessage('').code, 'lock-held', 'force advice: an empty holder gets the CLI advice');
}

// ── Board state: merge and persistence ──
// Top-level keys are replaced. The maps per project (hiddenCols, collapsedCols) are merged per
// project, so a PUT from one project's board does not delete the others' columns.

import { mergeUiState, loadUiState, applyUiPatch, getUiState, emptyState } from './ui-state.ts';

eq(mergeUiState({ hiddenProjects: ['a'] }, { hiddenProjects: ['b'] }).hiddenProjects,
  ['b'], 'uiState: a top-level key is replaced (last write wins)');

{
  const m = mergeUiState({ hiddenCols: { P1: ['x'] } }, { hiddenCols: { P2: ['y'] } });
  eq(m.hiddenCols, { P1: ['x'], P2: ['y'] }, 'uiState: the deep merge of hiddenCols keeps other projects');
}
{
  const m = mergeUiState({ hiddenCols: { P1: ['x'] } }, { hiddenCols: { P1: ['z'] } });
  eq(m.hiddenCols, { P1: ['z'] }, 'uiState: hiddenCols for the same project is replaced');
}
eq(mergeUiState({}, {}), emptyState(), 'uiState: an empty base → the defaults of emptyState');
{
  const m = mergeUiState({ collapsedCols: { A: ['1'] } }, { collapsedCols: { B: ['2'] } });
  eq(m.collapsedCols, { A: ['1'], B: ['2'] }, 'uiState: collapsedCols deep-merge');
}

// Round trip: applyUiPatch writes atomically, loadUiState reads.
{
  const tmp = resolve(tmpdir(), `wahss-uistate-test-${process.pid}.json`);
  try { unlinkSync(tmp); } catch {}
  loadUiState(tmp);
  applyUiPatch({ hiddenProjects: ['orchard'] }, tmp);
  applyUiPatch({ hiddenCols: { orchard: ['pausat'] } }, tmp);
  const onDisk = JSON.parse(readFileSync(tmp, 'utf8'));
  eq(onDisk.hiddenProjects, ['orchard'], 'uiState: hiddenProjects is persisted');
  eq(onDisk.hiddenCols, { orchard: ['pausat'] }, 'uiState: hiddenCols is persisted');
  // Reload from disk. Old column ids are migrated when loading.
  loadUiState(tmp);
  eq(getUiState().hiddenCols.orchard, ['waiting'], 'uiState: reload migrates pausat → waiting');
  try { unlinkSync(tmp); } catch {}
}

// ── Three ways to lose data ──

// 1. Changing the title must leave plain bullets alone.
{
  const plan = `# T\n\nLast updated: 2026-07-02\n\n## 📋 Backlog\n\n### Card with bullets\nA description.\n- item 1\n- item 2\n- **Type:** story\n\n## ✅ Done\n`;
  const parsed = parsePlan(plan);
  const card = parsed.columns.find(c => c.id === 'backlog').cards[0];
  // The bullets are part of the card's text, in `markdown`.
  eq(card.markdown, 'A description.\n- item 1\n- item 2', 'title-bullets: the parser reads the bullets as the card\'s text');
  const regen = setTitleInRaw(card.raw, 'New title');
  truthy(regen.includes('- item 1') && regen.includes('- item 2'),
    'title-bullets: the bullets survive a change of title');
  const reparsed = parsePlan(plan.replace(card.raw, regen));
  eq(reparsed.columns.find(c => c.id === 'backlog').cards[0].markdown,
    'A description.\n- item 1\n- item 2', 'title-bullets: the bullets are read back after the change of title');
}

// 2. detectColumn requires the name to match: '## 💡 Ideas' is a column of its own, not a
// second Discovery, which would duplicate cards when written.
{
  const plan = `# T\n\nLast updated: 2026-07-02\n\n## 💡 Discovery\n\n### Disco-card\nText.\n- **Type:** story\n\n## 📋 Backlog\n\n### Backlog-card\nText.\n- **Type:** story\n\n## ✅ Done\n\n## 💡 Ideas\n\n### Idea-card A\nText.\n- **Type:** story\n`;
  const parsed = parsePlan(plan);
  eq(parsed.columns.map(c => [c.id, c.custom, c.cards.map(k => k.title)]),
    [['discovery', false, ['Disco-card']], ['backlog', false, ['Backlog-card']], ['done', false, []], ['ideas', true, ['Idea-card A']]],
    'detectColumn: an emoji with another name is a column of its own, never a second Discovery');
  // Writing it back unchanged is byte-exact.
  const state = parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));
  const out = serializePlan(parsed, state);
  const outNoStamp = out;
  const inNoStamp = plan;
  eq(outNoStamp, inNoStamp, 'detectColumn: a round trip with an unknown ## heading is byte-exact');
  // Structure warnings are only warnings: a file with an unfinished comment or a misspelled
  // key must still be written back byte for byte.
  const brokenPlan = `# T\n\nLast updated: 2026-07-02\n\n## 📋 Backlog\n\n### Broken comment\nText.\n- **Added:** 2026-08-01\n<!-- forgotten comment\n- **Planned:** 2020-01-02\n\n### Wrong key form\nText.\n* **Planned:** 2020-01-04\n- **planerad:** 2020-01-03\n`;
  const brokenParsed = parsePlan(brokenPlan);
  const brokenCards = brokenParsed.columns.find(c => c.id === 'backlog').cards;
  truthy(brokenCards.every(k => k.warnings.length > 0),
    'structure warning: control, both fixtures really are flagged');
  const brokenState = brokenParsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));
  const brokenOut = serializePlan(brokenParsed, brokenState);
  eq(brokenOut, brokenPlan,
    'structure warning: a flagged file still makes a byte-exact round trip');

  // Known headings match, aliases and other case included.
  truthy(isColumnHeadingLine('## ⏸️ Pausat / under utredning'), 'isColumnHeadingLine: the alias pausat');
  truthy(isColumnHeadingLine('## 🚀 Framtid (väntar på beslut/data)'), 'isColumnHeadingLine: the alias framtid');
  truthy(isColumnHeadingLine('## 🚀 Doing'), 'isColumnHeadingLine: doing');
  // Every `## Something` is a column line.
  eq(isColumnHeadingLine('## 💡 Ideas'), true, 'isColumnHeadingLine: a heading of one\'s own is a column line');
  eq(isColumnHeadingLine('## ✅ Checklist'), true, 'isColumnHeadingLine: an emoji with another name is a column line');
  eq(['## ', '##Text', '### Card', '# Title', ' ## Indented', 'text ## halfway'].map(isColumnHeadingLine), [false, false, false, false, false, false],
    'isColumnHeadingLine: an empty heading, one without a space, other levels and an indented line are not column lines');
}

// 3. HTML comments and `---` after the last card belong to the column, not to the card that
// happens to be last. Otherwise they go with it when it is moved or deleted.
{
  const plan = `# T\n\nLast updated: 2026-07-02\n\n## 📋 Backlog\n\n### Card A\nText A.\n- **Type:** story\n\n### Card B\nText B.\n- **Type:** story\n\n<!-- column-comment -->\n\n## ✅ Done\n`;
  const parsed = parsePlan(plan);
  const backlog = parsed.columns.find(c => c.id === 'backlog');
  eq(backlog.cards.length, 2, 'tail: the number of cards is not affected (2 cards in backlog)');
  eq(backlog.tail, '<!-- column-comment -->\n', 'tail: the comment is taken out as column.tail (without the leading blank line, which stays in the card\'s raw)');
  truthy(!backlog.cards[1].raw.includes('column-comment'),
    'tail: the comment is not left in the last card\'s raw');

  // Move the last card (Card B) to Done: the comment stays in Backlog.
  const state1 = parsed.columns.map(c => {
    if (c.id === 'backlog') return { id: c.id, cards: [{ id: c.cards[0].id }] };
    if (c.id === 'done') return { id: c.id, cards: [{ id: backlog.cards[1].id }] };
    return { id: c.id, cards: c.cards.map(x => ({ id: x.id })) };
  });
  const out1 = serializePlan(parsed, state1);
  const reparsed1 = parsePlan(out1);
  const backlog1 = reparsed1.columns.find(c => c.id === 'backlog');
  const done1 = reparsed1.columns.find(c => c.id === 'done');
  truthy(backlog1.cards.every(c => !c.raw.includes('column-comment')),
    'tail when moving: the comment does not follow the card to Done');
  truthy(done1.cards.every(c => !c.raw.includes('column-comment')),
    'tail when moving: Done does not contain the comment');
  truthy(out1.includes('<!-- column-comment -->'),
    'tail when moving: the comment is still in the file');
  eq(backlog1.tail, '<!-- column-comment -->\n',
    'tail when moving: the comment is still Backlog\'s column.tail');

  // Delete the last card (Card B): the comment survives.
  const state2 = parsed.columns.map(c => {
    if (c.id === 'backlog') return { id: c.id, cards: [{ id: backlog.cards[0].id }] };
    return { id: c.id, cards: c.cards.map(x => ({ id: x.id })) };
  });
  const out2 = serializePlan(parsed, state2);
  truthy(out2.includes('<!-- column-comment -->'),
    'tail when deleting: the comment is still in the file although the last card is gone');
  const reparsed2 = parsePlan(out2);
  const backlog2 = reparsed2.columns.find(c => c.id === 'backlog');
  eq(backlog2.cards.length, 1, 'tail when deleting: only 1 card left in backlog');
  eq(backlog2.tail, '<!-- column-comment -->\n',
    'tail when deleting: the comment is now Backlog\'s column.tail (after the last remaining card)');

  const noopState = parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));
  const noopOut = serializePlan(parsed, noopState);
  const noopNoStamp = noopOut;
  const inNoStamp = plan;
  eq(noopNoStamp, inNoStamp, 'tail: an unchanged round trip with a comment at the end is byte-exact');
}

// A comment inside a card, before its fields, follows the card and is not taken out.
{
  const plan = `# T\n\nLast updated: 2026-07-02\n\n## 📋 Backlog\n\n### Card with internal comment\nText.\n<!-- internal comment -->\n- **Type:** story\n\n## ✅ Done\n`;
  const parsed = parsePlan(plan);
  const backlog = parsed.columns.find(c => c.id === 'backlog');
  eq(backlog.tail, null, 'tail: no column.tail when the comment is inside the card');
  truthy(backlog.cards[0].raw.includes('internal comment'),
    'tail: a comment inside follows with the card\'s raw');

  const noopState = parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));
  const noopOut = serializePlan(parsed, noopState);
  const noopNoStamp = noopOut;
  const inNoStamp = plan;
  eq(noopNoStamp, inNoStamp, 'tail: an unchanged round trip with a comment inside is byte-exact');
}

// A `---` at the end, without a comment.
{
  const plan = `# T\n\nLast updated: 2026-07-02\n\n## 👀 Review\n\n### Last card\nText.\n- **Type:** story\n\n---\n\n## ✅ Done\n`;
  const parsed = parsePlan(plan);
  const review = parsed.columns.find(c => c.id === 'review');
  eq(review.tail, '---\n', 'tail: a --- at the end is taken out as column.tail (without the leading blank line)');

  const noopState = parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));
  const noopOut = serializePlan(parsed, noopState);
  const noopNoStamp = noopOut;
  const inNoStamp = plan;
  eq(noopNoStamp, inNoStamp, 'tail: an unchanged round trip with a --- at the end is byte-exact');
}

// Taking out the tail must not eat the card's final blank line: a moved card keeps its blank
// line to the next, and the source column gets no double one before the tail.
{
  const plan = `# T\n\nLast updated: 2026-07-02\n\n## 📋 Backlog\n\n### Card A\nText A.\n- **Type:** story\n\n### Card B\nText B.\n- **Type:** story\n\n<!-- column-comment -->\n\n## ✅ Done\n\n### Card C\nText C.\n- **Type:** story\n`;
  const parsed = parsePlan(plan);
  const backlog = parsed.columns.find(c => c.id === 'backlog');
  const done = parsed.columns.find(c => c.id === 'done');
  const cardB = backlog.cards[1];
  // Move B to Done above C.
  const state = [
    { id: 'backlog', cards: [{ id: backlog.cards[0].id }] },
    { id: 'done', cards: [{ id: cardB.id }, { id: done.cards[0].id }] }
  ];
  const out = serializePlan(parsed, state);
  truthy(/\n\n### Card C/.test(out), 'tail-blank: a blank line between the moved card and the next');
  // The source column has exactly one blank line between the last card and the comment.
  truthy(out.includes('\n\n<!-- column-comment -->'), 'tail-blank: one blank line before the tail in the source column');
  truthy(!out.includes('\n\n\n<!-- column-comment -->'), 'tail-blank: no double blank line before the tail');
}

// ── Older column names: Pausat is Waiting, Framtid is Later ──
{
  // Old names are parsed to the new ids, and the heading line is written back as it stands.
  const oldPlan = `# T\n\nLast updated: 2026-07-03\n\n## 📋 Backlog\n\n### K\nText.\n- **Type:** story\n\n## ✅ Done\n\n## ⏸️ Pausat / under utredning\n\n### P-card\nText.\n- **Type:** story\n\n## 🚀 Framtid (väntar på beslut/data)\n`;
  const parsed = parsePlan(oldPlan);
  eq(parsed.columns.map(c => c.id), ['backlog', 'done', 'waiting', 'later'],
    'column names: old headings → new ids');
  const state = parsed.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));
  const out = serializePlan(parsed, state);
  eq(out, oldPlan,
    'column names: a round trip with old headings is byte-exact');
  const newPlan = oldPlan.replace('Pausat / under utredning', 'Waiting').replace('Framtid (väntar på beslut/data)', 'Later');
  eq(parsePlan(newPlan).columns.map(c => c.id), ['backlog', 'done', 'waiting', 'later'],
    'column names: new headings → the same ids');
  // Old ids are normalised at the request boundary.
  eq(normalizeColumnId('pausat'), 'waiting', 'column names: normalizeColumnId pausat → waiting');
  eq(normalizeColumnId('framtid'), 'later', 'column names: normalizeColumnId framtid → later');
  eq(normalizeColumnId('backlog'), 'backlog', 'column names: normalizeColumnId leaves the others alone');
  // Capitals are accepted in the function every request passes, so reads and writes agree.
  eq(normalizeColumnId('Review'), 'review', 'column names: a capitalised column is lower-cased');
  eq(normalizeColumnId('DONE'), 'done', 'column names: all capitals are lower-cased');
  eq(normalizeColumnId('Pausat'), 'waiting', 'column names: a capitalised legacy alias is both normalised and lower-cased');
  // CONTROL: anything but a string passes untouched. Callers send undefined when the field is
  // missing, and the validation after this gives the clearer error.
  eq(normalizeColumnId(undefined), undefined, 'column names: CONTROL undefined passes untouched');
  eq(normalizeColumnId(true), true, 'column names: CONTROL a boolean passes untouched');
}

// ── The checks in roundtrip-test.ts itself ──
// That test guards the write path, so its own error and warning branches need tests: merging
// the two into a warning would pass unnoticed. It runs as a child process on made-up configs
// (WAHSS_ROUNDTRIP_CONFIG), and the exit code is asserted.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = resolve(fileURLToPath(import.meta.url), '..');

function runRoundtrip(projects, extraEnv = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), 'wahss-gate-'));
  const cfg = resolve(dir, 'config.json');
  writeFileSync(cfg, JSON.stringify({ projects }));
  const r = spawnSync(process.execPath, [resolve(SERVER_DIR, 'roundtrip-test.ts')], {
    env: { ...process.env, WAHSS_ROUNDTRIP_CONFIG: cfg, ...extraEnv },
    encoding: 'utf8'
  });
  rmSync(dir, { recursive: true, force: true });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

{
  // (1) The project folder is missing, as when the repository is not checked out here: a
  // warning, exit 0. A missing path below a fresh temp folder, since a fixed name might exist.
  const gone = mkdtempSync(resolve(tmpdir(), 'wahss-gone-'));
  const r = runRoundtrip([{ name: 'Notcheckedout', path: resolve(gone, 'missing', 'PLAN.md') }]);
  rmSync(gone, { recursive: true, force: true });
  eq(r.code, 0, 'gate: a project that is not checked out does not fail the test');
  truthy(/WARNING/.test(r.out), 'gate: a project that is not checked out is reported as a warning');

  // (2) The folder is there but PLAN.md is missing, so the config is wrong: fail, exit 1.
  const rootDir = mkdtempSync(resolve(tmpdir(), 'wahss-rot-'));
  const r2 = runRoundtrip([{ name: 'Rota', path: resolve(rootDir, 'PLAN.md') }]);
  rmSync(rootDir, { recursive: true, force: true });
  eq(r2.code, 1, 'gate: a wrong config (folder there, file missing) fails the test');
  truthy(/ERROR/.test(r2.out), 'gate: a wrong config is reported as an error');

  // (3) The coverage line never claims more than was measured.
  truthy(/0 of 1/.test(r.out), 'gate: the coverage line counts a file that was not measured in the total');

  // (4) A wrong config must not hide a sanitiser error in the same run. The proof has to be an
  // error that both blocks really report: a marker line could be moved along with an early
  // exit.
  const rootDir2 = mkdtempSync(resolve(tmpdir(), 'wahss-rot2-'));
  const r3 = runRoundtrip([{ name: 'Rota', path: resolve(rootDir2, 'PLAN.md') }],
    { WAHSS_FORCE_SAN_FAIL: '1' });
  rmSync(rootDir2, { recursive: true, force: true });
  eq(r3.code, 1, 'gate: a wrong config and a sanitiser error fail the test');
  truthy(/missing although the project folder exists/.test(r3.out),
    'gate: a wrong config is reported when the sanitiser fails too');
  truthy(/SAN {2}DIFF/.test(r3.out),
    'gate: the sanitiser block ran although the config had already failed (an observed error, not a marker line)');
  truthy(/1 sanitizer test\(s\) failed/.test(r3.out),
    'gate: the sanitiser error is counted and reported');
  // Counter-check: no sanitiser error without the injected one.
  eq(/SAN {2}DIFF/.test(r2.out), false, 'gate: no sanitiser error is reported when the sanitiser is whole');
}

// ── WRITE_FIELDS against a fixed list ──
// The server rejects fields it does not know, so a field missing here takes out a whole CLI
// command. The copy is deliberate: it does not prove the list right, it makes every change a
// conscious one. That the fields work is shown by the sweep of CLI flags in e2e-write-test.ts.
import { WRITE_FIELDS, LEGACY_SERVER_FIELDS, REMOVED_ENDPOINTS, unknownWriteFields, stringTypeError, assertMtimeMode } from './write-fields.ts';
{
  const GOLDEN_WRITE_FIELDS = {
    'board.put': ['columns', 'mtime', 'skipAutoArchive'],
    'cards.create': ['title', 'description', 'column', 'position', 'section', 'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime'],
    'cards.patch': ['title', 'description', 'column', 'position', 'section', 'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime', 'withCards', 'appendBody', 'prependBody', 'comment', 'commentKey', 'deleteComment', 'item', 'itemKey', 'itemDone', 'deleteItem', 'markdown', 'markdownKey'],
    'cards.archive': ['mtime'],
    'headers.create': ['column', 'title', 'position', 'mtime'],
    'columns.create': ['columnId', 'name', 'before', 'mtime'],
    'columns.rename': ['name', 'mtime'],
    'team.create': ['kind', 'name', 'id'],
    'team.rename': ['name'],
    'team.delete': ['giveTo'],
    'pause.create': ['ttlSeconds', 'holder'],
    'doc.title': ['title', 'file', 'mtime'],
    'plan.create': [],
    // projects = register a folder (`wahss init`).
    'projects.create': ['dir', 'name'],
    // apply = an atomic batch. Narrow on purpose at the top level: the fields of each
    // operation are validated by validateOps in apply.ts. `check` = a dry run.
    'apply': ['ops', 'mtime', 'check'],
    // repair, a dry run without write:true.
    'repair': ['write', 'mtime'],
    'prune': [],
    'lock.create': ['project', 'cardId', 'locker', 'reason', 'ttlSeconds'],
    'lock.refresh': ['ttlSeconds'],
    'ui-state.put': ['patch'],
  };
  eq(WRITE_FIELDS, GOLDEN_WRITE_FIELDS, 'write-fields: the list matches the expected one exactly (no field added or removed)');

  // LEGACY_SERVER_FIELDS describes what the server accepted before it began to announce its
  // fields; the CLI falls back on it against such a server. Two things must hold:
  //
  // (1) Every field there is also in WRITE_FIELDS, or an old server takes what the new one
  // rejects.
  // (2) The list never grows. A new field there makes the CLI send it to an old server, which
  // ignores it, and the write reports success without effect.
  {
    const violations = [];
    for (const [ep, fields] of Object.entries(LEGACY_SERVER_FIELDS)) {
      if (!WRITE_FIELDS[ep]) {
        if (!REMOVED_ENDPOINTS.has(ep)) violations.push(`${ep} (endpoint missing in WRITE_FIELDS)`);
        continue;
      }
      for (const f of fields) {
        if (!WRITE_FIELDS[ep].includes(f)) violations.push(`${ep}.${f}`);
      }
    }
    eq(violations, [], 'legacy-fields: every field in LEGACY_SERVER_FIELDS is also in WRITE_FIELDS');
    // The exemption only holds for an endpoint that is really gone. One that is still in
    // WRITE_FIELDS would hide a legacy field the server no longer accepts.
    eq([...REMOVED_ENDPOINTS].filter(ep => WRITE_FIELDS[ep]), [],
      'legacy-fields: REMOVED_ENDPOINTS are no longer in WRITE_FIELDS');
    eq([...REMOVED_ENDPOINTS].filter(ep => !LEGACY_SERVER_FIELDS[ep]), [],
      'legacy-fields: REMOVED_ENDPOINTS are legacy endpoints (nothing else may be exempt)');
  }
  // The frozen list. Do not fix a failure here by updating it: growth is wrong by definition.
  // Remove a field only if the history turns out to be recorded wrong.
  eq(LEGACY_SERVER_FIELDS, {
    'board.put': ['columns', 'mtime', 'skipAutoArchive'],
    'cards.create': ['title', 'description', 'column', 'position', 'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime'],
    'cards.patch': ['title', 'description', 'column', 'position', 'type', 'value', 'priority', 'size', 'planned', 'assigned', 'mtime'],
    'cards.archive': ['mtime'],
    'capture.create': ['text', 'column', 'position'],
    'headers.create': ['column', 'title', 'position'],
    'columns.create': ['columnId'],
    'lock.create': ['project', 'cardId', 'locker', 'reason', 'ttlSeconds'],
    'lock.refresh': ['ttlSeconds'],
  }, 'legacy-fields: the frozen history is unchanged (the list may never grow)');

  // ── validateOps, the check of a batch before anything changes ──
  // Operation types, unknown keys and the order of refs. Errors point out the operation's
  // index, so the caller finds the line.
  const { validateOps, MAX_APPLY_OPS } = await import('./apply.ts');
  truthy(validateOps([
    { op: 'add', ref: 'a', title: 'New', type: 'bug' },
    { op: 'edit', id: '$a', size: 'S' },
    { op: 'move', id: '2026-01-01:x', column: 'doing' },
    { op: 'archive', id: '2026-01-01:y' },
    { op: 'delete', id: '$a' },
  ]).ok, 'apply-validate: a mixed valid list passes');
  truthy(!validateOps([]).ok, 'apply-validate: an empty list is rejected');
  truthy(!validateOps('x').ok, 'apply-validate: something other than a list is rejected');
  truthy(!validateOps(Array.from({ length: MAX_APPLY_OPS + 1 }, () => ({ op: 'archive', id: 'x' }))).ok,
    'apply-validate: more than MAX_APPLY_OPS are rejected');
  {
    const r: any = validateOps([{ op: 'add', title: 'ok' }, { op: 'change', id: 'x' }]);
    truthy(!r.ok && /op 1/.test(r.error), 'apply-validate: an unknown operation type names the operation\'s index');
  }
  {
    const r: any = validateOps([{ op: 'edit', id: 'x', wrongfield: 1 }]);
    truthy(!r.ok && /wrongfield/.test(r.error) && /op 0/.test(r.error),
      'apply-validate: an unknown field is named with the operation\'s index (fails closed, like write-fields)');
  }
  {
    // The fields of an operation are English only. A Swedish flag name in an ops file must
    // give an error that echoes the field and lists the ones there are.
    const r: any = validateOps([{ op: 'edit', id: 'x', tilldelad: 'code' }]);
    truthy(!r.ok, 'apply-validate: a Swedish flag name as a field is rejected');
    truthy(/tilldelad/.test(r.error), 'apply-validate: the rejected field is echoed in the message');

    truthy(/\bassigned\b/.test(r.error),
      'apply-validate: the message lists the English field to use instead');
  }
  {
    const r: any = validateOps([{ op: 'archive', id: 'x', title: 'sneak' }]);
    truthy(!r.ok && /title/.test(r.error), 'apply-validate: archive allows no edit fields');
  }
  truthy(!validateOps([{ op: 'add' }]).ok, 'apply-validate: add without a title is rejected');
  truthy(!validateOps([{ op: 'edit', id: '' }]).ok, 'apply-validate: an empty id is rejected');
  {
    const r: any = validateOps([{ op: 'edit', id: '$x' }, { op: 'add', ref: 'x', title: 't' }]);
    truthy(!r.ok && /\$x/.test(r.error),
      'apply-validate: $ref before the add that defines it is rejected (order matters)');
  }
  truthy(!validateOps([
    { op: 'add', ref: 'a', title: 't1' }, { op: 'add', ref: 'a', title: 't2' },
  ]).ok, 'apply-validate: a ref defined twice is rejected');
  // The header operation creates like add (title required, ref defined, no id) and takes only
  // a heading's fields.
  truthy(validateOps([
    { op: 'header', ref: 'h', title: 'Section', column: 'backlog', index: 2 },
    { op: 'move', id: '$h', column: 'doing', withCards: true },
  ]).ok, 'apply-validate: header with a ref, and $ref to it in a later operation');
  truthy(!validateOps([{ op: 'header', column: 'backlog' }]).ok, 'apply-validate: header without a title is rejected');
  truthy(!validateOps([{ op: 'header', title: '  ', column: 'backlog' }]).ok, 'apply-validate: header with a blank title is rejected');
  {
    const r: any = validateOps([{ op: 'header', title: 'S', column: 'backlog', section: 'X' }]);
    truthy(!r.ok && /unknown field 'section'/.test(r.error), 'apply-validate: header does not take section (a heading is not in a section)');
    const r2: any = validateOps([{ op: 'header', id: 'x', title: 'S', column: 'backlog' }]);
    truthy(!r2.ok && /unknown field 'id'/.test(r2.error), 'apply-validate: header takes no id');
    const r3: any = validateOps([{ op: 'header', title: 'S', column: 'backlog', type: 'task' }]);
    truthy(!r3.ok && /unknown field 'type'/.test(r3.error), 'apply-validate: header takes no card fields');
    const r4: any = validateOps([{ op: 'header', ref: 'a', title: 'S', column: 'backlog' }, { op: 'add', ref: 'a', title: 't' }]);
    truthy(!r4.ok && /^op 1 \(add\).*'a'/.test(r4.error), 'apply-validate: header and add share the names of refs');
    const r5: any = validateOps([{ op: 'header', title: 'S', column: 'backlog', position: 'först' }]);
    truthy(!r5.ok, 'apply-validate: header has the same placement check as the other operations');
    const r6: any = validateOps([{ op: 'change', id: 'x' }]);
    truthy(!r6.ok && /add, edit, move, archive, delete or header/.test(r6.error), 'apply-validate: the error lists every operation type, header included');
  }
  truthy(!validateOps([{ op: 'add', ref: 'å å', title: 't' }]).ok,
    'apply-validate: an invalid ref name is rejected');
  // Placement is checked here, since the core would ignore an invalid value and still report
  // success. `position` takes the words and `index` the numbers; mixing them must be a hard
  // error, never a silent reinterpretation.
  for (const bad of [-5, 1.5, null, '2', 'först', 'sist', 'FIRST', ' first', true]) {
    const r: any = validateOps([{ op: 'move', id: 'x', column: 'backlog', position: bad }]);
    truthy(!r.ok && /position/.test(r.error) && /op 0/.test(r.error),
      `apply-validate: invalid position ${JSON.stringify(bad)} is rejected with the operation's index`);
  }
  for (const word of ['first', 'last']) {
    truthy(validateOps([{ op: 'move', id: 'x', column: 'backlog', position: word }]).ok,
      `apply-validate: position "${word}" passes`);
  }
  // A number in `position` was 0-based once. The error must work out the replacement, not only
  // say no.
  {
    const r: any = validateOps([{ op: 'move', id: 'x', column: 'backlog', position: 2 }]);
    truthy(!r.ok, 'apply-validate: a bare number in position is rejected');
    truthy(/"index": 3/.test(r.error),
      'apply-validate: ...and the message works out the replacement (0-based 2 → 1-based 3)');
  }
  truthy(/"index": 1/.test((validateOps([{ op: 'move', id: 'x', position: 0 }]) as any).error),
    'apply-validate: 0 (the old "top") points to index 1, not to 0');
  for (const bad of [0, -1, 1.5, null, '1', true, undefined]) {
    const r: any = validateOps([{ op: 'move', id: 'x', column: 'backlog', index: bad }]);
    truthy(!r.ok && /index/.test(r.error) && /op 0/.test(r.error),
      `apply-validate: invalid index ${JSON.stringify(bad)} is rejected with the operation's index`);
  }
  truthy(validateOps([{ op: 'move', id: 'x', column: 'backlog', index: 1 }]).ok,
    'apply-validate: index 1 (1-based, the top) passes');
  {
    const r: any = validateOps([{ op: 'move', id: 'x', column: 'backlog', position: 'first', index: 1 }]);
    truthy(!r.ok && /position/.test(r.error) && /index/.test(r.error),
      'apply-validate: position and index together are rejected (the same thing in two ways)');
  }

  // ── The "did you mean" suggestion for a wrong field name ──
  // Still a hard 400, the suggestion is only text. The assertions match the exact phrase of
  // the suggestion: the field name alone is also in the list of allowed fields and would match
  // without one.
  {
    const suggestionFor = (op, key) => {
      const r: any = validateOps([{ op, ...(op === 'add' ? { title: 't' } : { id: 'x' }), [key]: 'v' }]);
      const m = /Did you mean '([^']+)'\?/.exec(r.error || '');
      return { ok: r.ok, error: r.error, suggestion: m ? m[1] : null };
    };
    // snake_case to camelCase, on an edit.
    const pb = suggestionFor('edit', 'prepend_body');
    eq([pb.ok, pb.suggestion], [false, 'prependBody'], 'apply-suggest: prepend_body on edit → 400 that names prependBody');
    // An alias, on an add.
    eq(suggestionFor('add', 'tilldelad').suggestion, 'assigned', 'apply-suggest: tilldelad on add → 400 that names assigned');
    // kebab-case to camelCase, and an alias to a flag name followed by camelCase.
    eq(suggestionFor('move', 'with-cards').suggestion, 'withCards', 'apply-suggest: with-cards → withCards');
    eq(suggestionFor('edit', 'med-kort').suggestion, 'withCards', 'apply-suggest: med-kort → with-cards → withCards (alias, then camel)');
    eq(suggestionFor('edit', 'append-body').suggestion, 'appendBody', 'apply-suggest: append-body → appendBody');
    // An alias whose target is already an operation field.
    eq(suggestionFor('edit', 'description').suggestion, 'body', 'apply-suggest: description on edit → body');
    // Only the case differs.
    eq(suggestionFor('edit', 'PrependBody').suggestion, 'prependBody', 'apply-suggest: matches regardless of case (PrependBody → prependBody)');
    // An alias with a capital.
    eq(suggestionFor('add', 'Tilldelad').suggestion, 'assigned', 'apply-suggest: the alias lookup ignores case (Tilldelad → assigned)');
    // add has no appendBody, so there is no suggestion.
    const ab = suggestionFor('add', 'append_body');
    eq([ab.ok, ab.suggestion], [false, null], 'apply-suggest: append_body on add → 400 without a suggestion (add does not have the field)');
    truthy(/^op 0 \(add\): unknown field 'append_body'\. Allowed: /.test(ab.error || ''),
      'apply-suggest: ...and the error lists the fields');
    // An alias whose target is not an operation field gives nothing.
    eq(suggestionFor('edit', 'projekt').suggestion, null, 'apply-suggest: projekt (its target is not an operation field) gives no suggestion');
    // Prototype keys: a plain lookup in the alias map would return a function or an object and
    // throw. JSON.parse makes `__proto__` an ordinary key, just like an ops file from disk.
    for (const key of ['constructor', 'toString', '__proto__']) {
      const op = JSON.parse(`{"op":"edit","id":"x","${key}":1}`);
      let r = null, thrown = null;
      try { r = validateOps([op]); } catch (e) { thrown = e.message; }
      eq([thrown, r && r.ok, /did you mean/i.test(r?.error || '')], [null, false, false],
        `apply-suggest: the key ${key} gives 400 without a suggestion and does not throw`);
    }
  }

  // The regex behind the suggestion is quadratic on a long row of dashes, so there is a length
  // limit. It is tested by its result, not by time: `prepend`, many underscores and `body` is
  // fast either way, but gives a suggestion only without the limit. The slow case runs only
  // once the limit is known to be there, or it would take hours.
  {
    const long: any = validateOps([{ op: 'edit', id: 'x', [`prepend${'_'.repeat(200000)}body`]: 'v' }]);
    eq([long.ok, /did you mean/i.test(long.error || '')], [false, false],
      'apply-suggest: a key longer than any field name gives 400 without a suggestion (prepend + 200,000 _ + body)');
    if (!/did you mean/i.test(long.error || '')) {
      const r: any = validateOps([{ op: 'edit', id: 'x', ['_'.repeat(200000)]: 'v' }]);
      eq([r.ok, /did you mean/i.test(r.error || '')], [false, false],
        'apply-suggest: 200,000 underscores give 400 without a suggestion (and do not block the server)');
    }
  }

  // ── The dry run's response (applyCheckResponse) ──
  // The expected value is written out, not derived: no id made up during the dry run may leave
  // the server, and archiving is called `wouldArchive`, never `archived`.
  {
    const { applyCheckResponse } = await import('./apply.ts');
    const PRETEND = '6f1d2c3b-0a9e-4f8d-8c7b-6a5f4e3d2c1b';
    const ops = [
      { op: 'add', ref: 'x', title: 'New' },
      { op: 'edit', id: '$x', size: 'S' },
      { op: 'move', id: '2026-01-01:exists', column: 'doing' },
      { op: 'add', title: 'Without ref' },
      // Every operation type that takes an id, against `$x`, not only edit.
      { op: 'move', id: '$x', column: 'review' },
      { op: 'archive', id: '$x' },
      { op: 'delete', id: '$x' },
      { op: 'header', ref: 'h', title: 'Section', column: 'backlog' },
    ];
    const dry: any = {
      ok: true, dryRun: true,
      results: [
        { index: 0, op: 'add', id: PRETEND, title: 'New', column: 'backlog' },
        { index: 1, op: 'edit', id: PRETEND, title: 'New', column: 'backlog' },
        { index: 2, op: 'move', id: '2026-01-01:exists', title: 'Exists', column: 'doing' },
        { index: 3, op: 'add', id: PRETEND, title: 'Without ref', column: 'backlog' },
        { index: 4, op: 'move', id: PRETEND, title: 'New', column: 'review' },
        { index: 5, op: 'archive', id: PRETEND, title: 'New', column: 'review' },
        { index: 6, op: 'delete', id: PRETEND, title: 'New', column: 'review' },
        { index: 7, op: 'header', id: PRETEND, title: 'Section', column: 'backlog' },
      ],
      archived: [{ id: '2026-01-01:old', title: 'Old' }],
      notices: [],
    };
    eq(applyCheckResponse({ project: 'P', ops, result: dry }), {
      project: 'P',
      check: true,
      results: [
        { index: 0, op: 'add', id: null, title: 'New', column: 'backlog', ref: 'x' },
        { index: 1, op: 'edit', id: '$x', title: 'New', column: 'backlog' },
        { index: 2, op: 'move', id: '2026-01-01:exists', title: 'Exists', column: 'doing' },
        { index: 3, op: 'add', id: null, title: 'Without ref', column: 'backlog', ref: null },
        { index: 4, op: 'move', id: '$x', title: 'New', column: 'review' },
        { index: 5, op: 'archive', id: '$x', title: 'New', column: 'review' },
        { index: 6, op: 'delete', id: '$x', title: 'New', column: 'review' },
        { index: 7, op: 'header', id: null, title: 'Section', column: 'backlog', ref: 'h' },
      ],
      wouldArchive: [{ id: '2026-01-01:old', title: 'Old' }],
    }, 'apply-check: the response has no made-up ids, ref/$name in their place, and wouldArchive instead of archived');
    eq(applyCheckResponse({ project: 'P', ops: [ops[2]], result: { ...dry, results: [{ ...dry.results[2], index: 0 }], archived: [], notices: ['the card body shrank'] } }).notices,
      ['the card body shrank'], 'apply-check: the dry run\'s notices come along when there are any');
  }

  // Every endpoint key that index.ts passes to rejectUnknownFields must be in the list:
  // unknownWriteFields lets an unknown key through, so a misspelling would silently switch the
  // guard off. Reading the source is the only way to see the registrations without starting
  // the server.
  const idxSrc = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const usedKeys = [...idxSrc.matchAll(/rejectUnknownFields\(req, res, '([^']+)'\)/g)].map(m => m[1]);
  truthy(usedKeys.length >= 9, `write-fields: found endpoint registrations in index.ts (${usedKeys.length})`);
  eq(usedKeys.filter(k => !(k in WRITE_FIELDS)), [],
    'write-fields: every key index.ts registers is in the list (a misspelling would switch the guard off)');

  // The other way round: an entry no endpoint uses looks like protection.
  eq(Object.keys(WRITE_FIELDS).filter(k => !usedKeys.includes(k)), [],
    'write-fields: no entry lacks an endpoint (a dead entry looks like protection)');

  // Letting an unknown key through is deliberate, hence a test.
  eq(unknownWriteFields('no.such', { vadsomhelst: 1 }), [],
    'write-fields: an unknown endpoint key is let through (a documented choice)');
  eq(unknownWriteFields('cards.patch', { title: 'x', junkfield: 1 }), ['junkfield'],
    'write-fields: a known key reports exactly the unknown fields');
  eq(unknownWriteFields('cards.patch', null), [], 'write-fields: accepts a missing body');
}

// ── Placement in a section (--section) ──
// Last in the named section: right before the next heading, or last in the column. Raw
// positions shift with every earlier move, a section does not.
{
  const H = t => ({ id: `h-${t}`, title: t, isHeader: true });
  const C = t => ({ id: `c-${t}`, title: t, isHeader: false });
  // [0]=card  [1]=Heading A  [2]=a1  [3]=a2  [4]=Heading B  [5]=b1
  const cards = [C('free'), H('Heading A'), C('a1'), C('a2'), H('💡 Ideas'), C('b1')];

  eq(sectionInsertPos(cards, 'Heading A'), 4, 'section: last in section A = the index before the next heading');
  eq(sectionInsertPos(cards, '💡 Ideas'), 6, 'section: the last section → last in the column');
  eq(sectionInsertPos(cards, '  heading   a  '), 4, 'section: matching trims, collapses spaces and ignores case');
  eq(sectionInsertPos(cards, 'No such'), null, 'section: an unknown heading → null (the caller answers 400)');
  // An empty search must give null also when a heading's title normalises to an empty string.
  // The fixture above has no such heading.
  const blankHeader = [C('a'), { id: 'h-blank', title: '   ', isHeader: true }, C('b')];
  eq(sectionInsertPos(blankHeader, ''), null, 'section: an empty string → null also when there is a blank heading');
  eq(sectionInsertPos(blankHeader, '   '), null, 'section: a search of only spaces does not match a blank heading');
  eq(sectionInsertPos(cards, ''), null, 'section: an empty string → null');
  eq(sectionInsertPos([C('only'), C('card')], 'Heading A'), null, 'section: a column without headings → null');
  // The emoji is part of a heading's name, unlike status emojis in card titles.
  eq(sectionInsertPos(cards, 'Ideas'), null, 'section: the emoji is part of the heading\'s name, a partial match does not count');

  eq(listSectionTitles(cards), ['Heading A', '💡 Ideas'], 'section: listSectionTitles gives the headings in order');
  eq(listSectionTitles([C('x')]), [], 'section: listSectionTitles for a column without headings = empty');
  eq(listSectionTitles(undefined), [], 'section: listSectionTitles accepts undefined');

  // A heading right before the next one, an empty section: insert between them.
  const empty = [H('Empty'), H('Next'), C('x')];
  eq(sectionInsertPos(empty, 'Empty'), 1, 'section: an empty section → right after the heading');
}

// ── Overdue cards: localDateString, isDue, dueCards ──

import { localDateString, isDue, dueCards, DUE_EXCLUDED_COLUMNS, isValidPlannedDate } from './board-rules.ts';
import { bodyShrinkNotice, BODY_SHRINK_MIN_CHARS, BODY_SHRINK_KEEP_RATIO } from './patch-core.ts';

{
  // Local time, not UTC: `toISOString().slice(0,10)` gives the day before in the hours after
  // midnight east of Greenwich, and a card due today would be missed.
  const justAfterMidnight = new Date(2026, 6, 15, 0, 30, 0); // 15 July 2026, 00:30 local time
  eq(localDateString(justAfterMidnight), '2026-07-15',
    'due: localDateString gives the local date just after midnight (not yesterday in UTC)');
  eq(localDateString(new Date(2026, 0, 5)), '2026-01-05',
    'due: localDateString pads month and day with zeros');
  eq(localDateString(new Date(2026, 11, 31, 23, 59)), '2026-12-31',
    'due: localDateString stays on the right day just before midnight');

  // The limit is today, inclusive.
  const TODAY = '2026-08-05';
  eq(isDue('2026-08-04', TODAY), true, 'due: yesterday is overdue');
  eq(isDue(TODAY, TODAY), true, 'due: today counts as overdue (same day)');
  eq(isDue('2026-08-06', TODAY), false, 'due: tomorrow is not overdue');
  // A new year: comparing strings must still be right in time.
  eq(isDue('2025-12-31', TODAY), true, 'due: the year before is overdue');
  eq(isDue('2027-01-01', TODAY), false, 'due: next year is not overdue');
  // What is not a date is never overdue.
  eq(isDue(null, TODAY), false, 'due: null is not overdue');
  eq(isDue(undefined, TODAY), false, 'due: undefined is not overdue');
  eq(isDue('', TODAY), false, 'due: an empty string is not overdue');
  eq(isDue('tomorrow', TODAY), false, 'due: free text is not overdue');
  eq(isDue('2026-8-5', TODAY), false, 'due: a date without zero padding is rejected (would sort wrong)');
  eq(isDue(20260804, TODAY), false, 'due: a number is not overdue');
  eq(isDue('  2026-08-04  ', TODAY), true, 'due: surrounding spaces are trimmed');

  // dueCards: every column except done, never headings.
  const col = (id, cards) => ({ id, cards });
  const card = (id, planned, extra = {}) => ({ id, title: `T-${id}`, planned, isHeader: false, ...extra });
  const board = [
    col('backlog', [
      { id: 'h1', title: 'Heading', planned: '2020-01-01', isHeader: true },
      card('b1', '2026-08-01'),
      card('b2', '2026-12-01'),
      card('b3', null),
    ]),
    col('review', [card('r1', '2026-08-05')]),
    col('done', [card('d1', '2026-01-01')]),
  ];
  const hits = dueCards(board, '2026-08-05');
  eq(hits.map(d => d.id), ['b1', 'r1'], 'due: dueCards finds overdue cards in every column except done');
  // A heading cannot carry Planned. h1 has an old date in the fixture on purpose: the guard is
  // on isHeader, not on the date.
  eq(hits.some(d => d.id === 'h1'), false, 'due: headings never count as overdue');
  eq(hits[0].column, 'backlog', 'due: the row has the column id');
  eq(hits[0].planned, '2026-08-01', 'due: the row has the date');
  eq(hits[0].title, 'T-b1', 'due: the row has the title');
  // The endpoint calls this on every /api/projects.
  eq(dueCards(undefined, '2026-08-05'), [], 'due: dueCards accepts undefined');
  eq(dueCards([{ id: 'empty' }], '2026-08-05'), [], 'due: dueCards accepts a column without cards');
  eq(dueCards(board, '2020-01-01'), [], 'due: nothing is overdue before every date');

  // The Planned of a finished card is history, not a task.
  eq(hits.some(d => d.column === 'done'), false,
    'due: an overdue card in done is not listed');
  // Control: the same card in another column must be listed, or the fixture might hold no
  // overdue card at all.
  const dReplace = dueCards([col('waiting', [card('d1', '2026-01-01')])], '2026-08-05');
  eq(dReplace.map(d => d.id), ['d1'],
    'due: the same overdue card is listed when it is in waiting, the exclusion is about the column, not the card');

  // Each of the other columns on its own, so a too wide exclusion shows.
  for (const column of ['backlog', 'doing', 'review', 'waiting', 'later', 'discovery']) {
    eq(dueCards([col(column, [card('x', '2026-08-01')])], '2026-08-05').length, 1,
      `due: an overdue card in ${column} is listed`);
  }
  eq(dueCards([col('done', [card('x', '2026-08-01')])], '2026-08-05').length, 0,
    'due: an overdue card in done is not listed, with done as the only column');

  // New columns count until someone decides otherwise: the list excludes, it does not include.
  eq(dueCards([col('newcolumn', [card('n1', '2026-08-01')])], '2026-08-05').length, 1,
    'due: an unknown column counts (a list of exclusions)');

  eq([...DUE_EXCLUDED_COLUMNS], ['done'],
    'due: DUE_EXCLUDED_COLUMNS holds exactly done');
}

// ── A card body that disappears or shrinks drastically ──
// Clearing with an empty string is right, but it has to show. A notice, never an error.
{
  const long = 'x'.repeat(4000);
  // The whole body is deleted.
  const deleted = bodyShrinkNotice(long, '', 'A card');
  eq(deleted.length, 1, 'shrink: a deleted body gives a notice');
  // Match " 4000 " with spaces: a reversed subtraction gives "-4000", which contains "4000".
  truthy(deleted[0].includes(' 4000 '), 'shrink: the notice says exactly how much disappeared');
  truthy(deleted[0].includes('(4000 → 0'), 'shrink: the notice shows before → after');
  truthy(deleted[0].includes('EMPTY'), 'shrink: the notice says that the body is empty');
  truthy(deleted[0].includes('A card'), 'shrink: the notice names the card');

  // CONTROLS that must be silent, or the notice is noise.
  eq(bodyShrinkNotice(long, long, 'K'), [], 'shrink: an unchanged body is silent');
  eq(bodyShrinkNotice(long, long + 'mer', 'K'), [], 'shrink: a growing body is silent');
  eq(bodyShrinkNotice('card text', '', 'K'), [],
    'shrink: clearing a short body is silent (cheap to write again)');
  eq(bodyShrinkNotice(long, 'x'.repeat(3000), 'K'), [],
    'shrink: an ordinary edit that removes a quarter is silent');

  // The thresholds are asserted against the constants, so they can be recalibrated.
  const limit = BODY_SHRINK_MIN_CHARS;
  eq(bodyShrinkNotice('x'.repeat(limit - 1), '', 'K'), [],
    'shrink: just below the minimum length is silent');
  eq(bodyShrinkNotice('x'.repeat(limit), '', 'K').length, 1,
    'shrink: exactly at the minimum length gives a notice');

  const n = 1000;
  const keep = Math.round(n * BODY_SHRINK_KEEP_RATIO);
  eq(bodyShrinkNotice('x'.repeat(n), 'x'.repeat(keep), 'K'), [],
    'shrink: exactly at the ratio is silent');
  eq(bodyShrinkNotice('x'.repeat(n), 'x'.repeat(keep - 1), 'K').length, 1,
    'shrink: one character below the ratio gives a notice');

  // A move or a field edit sends no description, so `after` is undefined.
  eq(bodyShrinkNotice(long, undefined, 'K'), [],
    'shrink: a write without a body (move, field edit) never triggers the notice');
  eq(bodyShrinkNotice(undefined, '', 'K'), [], 'shrink: a missing body before is silent');
}

// ── isValidPlannedDate: digits and calendar ──
// With only the digits checked, 2026-02-30 counted as overdue and 2026-13-45 did not, by the
// accident of how strings sort.
{
  // Valid ones first, or a check that rejects everything would pass.
  for (const d of ['2026-08-05', '2026-01-01', '2026-12-31', '2028-02-29', '2024-02-29', '2400-02-29']) {
    eq(isValidPlannedDate(d), true, `planned: ${d} is a valid date`);
  }
  // Leap years both ways, not only "divisible by 4".
  eq(isValidPlannedDate('2027-02-29'), false, 'planned: 2027-02-29 is rejected (not a leap year)');
  eq(isValidPlannedDate('2100-02-29'), false, 'planned: 2100-02-29 is rejected (a century that is not a leap year)');

  eq(isValidPlannedDate('2026-02-30'), false, 'planned: 2026-02-30 is rejected (February does not have 30 days)');
  eq(isValidPlannedDate('2026-00-00'), false, 'planned: 2026-00-00 is rejected');
  eq(isValidPlannedDate('0000-00-00'), false, 'planned: 0000-00-00 is rejected');
  eq(isValidPlannedDate('2026-13-45'), false, 'planned: 2026-13-45 is rejected');
  eq(isValidPlannedDate('9999-99-99'), false, 'planned: 9999-99-99 is rejected');

  // Month lengths: checking only 1 to 12 and 1 to 31 misses these.
  eq(isValidPlannedDate('2026-04-31'), false, 'planned: 2026-04-31 is rejected (April has 30 days)');
  eq(isValidPlannedDate('2026-06-31'), false, 'planned: 2026-06-31 is rejected (June has 30 days)');
  eq(isValidPlannedDate('2026-01-32'), false, 'planned: 2026-01-32 is rejected');
  eq(isValidPlannedDate('2026-01-00'), false, 'planned: day 00 is rejected');
  eq(isValidPlannedDate('2026-00-15'), false, 'planned: month 00 is rejected');

  // The form of the digits still applies.
  eq(isValidPlannedDate('2026-8-5'), false, 'planned: a date without zero padding is rejected (would sort wrong)');
  eq(isValidPlannedDate('26-08-05'), false, 'planned: a two-digit year is rejected');
  eq(isValidPlannedDate('2026/08/05'), false, 'planned: slashes are rejected');
  eq(isValidPlannedDate('2026-08-05T00:00'), false, 'planned: a time of day is rejected');
  eq(isValidPlannedDate('tomorrow'), false, 'planned: free text is rejected');
  eq(isValidPlannedDate(''), false, 'planned: an empty string is rejected');
  eq(isValidPlannedDate(null), false, 'planned: null is rejected');
  eq(isValidPlannedDate(undefined), false, 'planned: undefined is rejected');
  eq(isValidPlannedDate(20260805), false, 'planned: a number is rejected');
  eq(isValidPlannedDate('  2026-08-05  '), true, 'planned: surrounding spaces are trimmed');

  // isDue inherits the calendar check.
  eq(isDue('2026-02-30', '2026-08-05'), false, 'due: 2026-02-30 is not overdue');
  eq(isDue('0000-00-00', '2026-08-05'), false, 'due: 0000-00-00 is not overdue');
  // Control: a real old date is still overdue.
  eq(isDue('2026-02-28', '2026-08-05'), true, 'due: control, a real date in February is overdue');
  eq(isDue('2028-02-29', '2028-08-05'), true, 'due: control, a leap day is overdue once it has passed');
}

// ── --force may override a stale lock, never a live session ──
// Otherwise it could write over what someone is editing in an open panel.

import {
  acquireLock as acqLock, refreshLock as refLock, _resetForTests as resetLocks,
  isActivelyRefreshed, ACTIVE_REFRESH_WINDOW_MS, PANEL_LOCK_TTL_SECONDS,
} from './lock.ts';

{
  resetLocks();

  // The relation, not the number: a window shorter than the holder's TTL would count a lock
  // that is still alive as abandoned.
  eq(ACTIVE_REFRESH_WINDOW_MS, PANEL_LOCK_TTL_SECONDS * 1000,
    'force: the window is exactly the holder\'s TTL, a live lock can never look abandoned');
  truthy(ACTIVE_REFRESH_WINDOW_MS >= PANEL_LOCK_TTL_SECONDS * 1000,
    'force: the window is never shorter than the holder\'s TTL');

  // The panel has its TTL hard-coded in the client, so read the client's file and require the
  // same number.
  {
    const panelSrc = readFileSync(resolve(import.meta.dirname, '../src/components/CardDetailPanel.tsx'), 'utf8');
    const ttlar = [...panelSrc.matchAll(/ttlSeconds:\s*(\d+)/g)].map(m => Number(m[1]));
    truthy(ttlar.length > 0, 'force: the panel sends ttlSeconds (or the locking has changed)');
    truthy(ttlar.every(t => t <= PANEL_LOCK_TTL_SECONDS),
      `force: the panel's ttlSeconds (${ttlar.join(', ')}) does not exceed PANEL_LOCK_TTL_SECONDS`);
  }

  const a: any = acqLock({ project: 'P', cardId: 'C', locker: 'panel', ttlSeconds: 90 });
  truthy(a.ok, 'force: the lock was taken');
  eq(typeof a.lock.lastRefreshAt, 'number', 'force: acquire stamps lastRefreshAt');

  const t0 = a.lock.lastRefreshAt;
  eq(isActivelyRefreshed(a.lock, t0), true, 'force: a lock just taken is active');
  eq(isActivelyRefreshed(a.lock, t0 + ACTIVE_REFRESH_WINDOW_MS - 1), true, 'force: 1 ms before the threshold is still active');
  // The threshold is exclusive: exactly there the lock is old.
  eq(isActivelyRefreshed(a.lock, t0 + ACTIVE_REFRESH_WINDOW_MS), false, 'force: exactly at the threshold the lock is no longer active');
  eq(isActivelyRefreshed(a.lock, t0 + ACTIVE_REFRESH_WINDOW_MS + 1), false, 'force: past the threshold the lock is abandoned (can be forced)');

  // refreshLock moves the stamp, and nothing else makes the panel's heartbeat visible to the
  // guard. Without it an open panel looks abandoned after a while, and `--force` writes over
  // the user's edit. The lock has to be aged first: inside the window the assertions would
  // hold even if the stamp never moved. acquireLock returns the live object, so it can be aged
  // directly.
  const living = a.lock;
  living.lastRefreshAt = Date.now() - 120_000;
  eq(isActivelyRefreshed(living), false, 'force: an aged lock is not active (precondition)');
  const r: any = refLock({ lockId: living.lockId, ttlSeconds: 90 });
  truthy(r.ok, 'force: the refresh succeeded');
  eq(isActivelyRefreshed(r.lock), true, 'force: a refresh makes an aged lock active again');
  eq(isActivelyRefreshed(living), true, 'force: ...and the stamp moved in the live entry, not only in the copy');

  // A lock without a stamp counts as not active, so it can be forced.
  eq(isActivelyRefreshed({ lockId: 'x' } as any, Date.now()), false, 'force: a lock without lastRefreshAt is not active');
  eq(isActivelyRefreshed(null, Date.now()), false, 'force: null is not active');
  eq(isActivelyRefreshed(undefined, Date.now()), false, 'force: undefined is not active');

  // `wahss begin` has no heartbeat, so its lock ages and can be forced. That is what --force
  // is for.
  resetLocks();
  const cli: any = acqLock({ project: 'P', cardId: 'C2', locker: 'cli@123', ttlSeconds: 3600 });
  eq(isActivelyRefreshed(cli.lock, cli.lock.lastRefreshAt + ACTIVE_REFRESH_WINDOW_MS + 1_000), false,
    'force: a CLI lock without a heartbeat can be forced past the threshold');
  resetLocks();
}

// ── Dates are written in local time, not UTC ──
// Otherwise a card created just after midnight gets yesterday's date in Added, Started and its
// id. The test has to be in the window where the two differ, so the clock is faked to such a
// time, built from the machine's own offset.
{
  const offsetMin = -new Date(2026, 6, 15).getTimezoneOffset(); // minutes east of UTC
  // East of UTC, just after local midnight is still yesterday in UTC. West of it, just before
  // local midnight is already tomorrow.
  const fake = offsetMin > 0
    ? new Date(2026, 6, 15, 0, 30, 0)
    : new Date(2026, 6, 15, 23, 30, 0);
  const localDate = localDateString(fake);
  const utcDate = fake.toISOString().slice(0, 10);

  if (offsetMin === 0) {
    // In UTC the window does not exist and no fixture can tell right from wrong. Say so
    // instead of passing silently.
    console.log('  ⓘ TZ=UTC: there is no window between local time and UTC, so this cannot be measured here');
  } else {
    truthy(localDate !== utcDate,
      'date: CONTROL the fixture is in the window where local time and UTC differ');

    const RealDate = Date;
    const stable = fake.getTime();
    // eslint-disable-next-line no-global-assign
    Date = class extends RealDate {
      constructor(...a) { super(); return a.length ? new (RealDate as any)(...a) : new RealDate(stable); }
      static now() { return stable; }
    } as any;
    try {
      const src = [
        '# P', '', `Last updated: 2020-01-01 00:00`, '', '---', '',
        '## 📋 Backlog', '### Card', 'text', '- **Type:** story', '',
        '## 🚀 Doing', '',
      ].join('\n');
      const p = parsePlan(src);
      const cardId = p.columns[0].cards[0].id;
      const out = serializePlan(p, [
        { id: 'backlog', cards: [] },
        { id: 'doing', cards: [{ id: cardId }] },
      ]);
      const moved = parsePlan(out).columns.find(c => c.id === 'doing').cards[0];

      eq(moved.started, localDate,
        'date: Started at a column move is the local date, not yesterday in UTC');
      // The header must pass unchanged. The fixture's date, 2020-01-01, is one the faked clock
      // cannot produce, so this can only pass if the line was left alone.
      truthy(out.includes('Last updated: 2020-01-01 00:00'),
        'date: the header is written back unchanged, no write path stamps it');
      // Started and Completed do get a date. The zero padding is checked against a known
      // answer, so that swapping month and day cannot pass.
      eq(localDateString(new Date(2026, 6, 5)), '2026-07-05',
        'date: localDateString pads month and day in the right order');
      eq(localDateString(new Date(2026, 4, 15)), '2026-05-15',
        'date: CONTROL localDateString does not swap month and day');
    } finally {
      // eslint-disable-next-line no-global-assign
      Date = RealDate;
    }
  }

  // Sweeps the write path, so that new code that takes a date from UTC fails here. The files
  // are scanned, not listed: a list would be blind to a new file, which is just the case this
  // is for.
  //
  // Exempt are test files, `ui-state.ts`, which never writes to a plan, and instants: a
  // timestamp in the history log or a rolling window of hours is unambiguous in UTC. A
  // calendar day is not.
  //
  // The pattern should catch the kind of mistake, not one spelling, so toJSON, Date.UTC and a
  // UTC time zone count too. A dynamic property name gets past it; that is the limit of
  // reading source text.
  const UTC_DERIVED = /toISOString|toJSON|getUTC|Date\.UTC|timeZone\s*:\s*['"]UTC['"]/;
  // The bin/lib entries are instants (when a lock expires, when a log line was written), never
  // a date written to a plan.
  const UTC_ALLOWLIST = new Map([['server/card-history.ts', 2], ['bin/lib/mcp-http.ts', 1], ['bin/lib/mcp-tools.ts', 1], ['bin/wahss-mcp-http.ts', 1], ['bin/lib/remote-audit.ts', 1]]);
  // isRuntimeSource already drops the test files.
  const EXCEPTIONS = /^server\/ui-state\.(js|ts)$/;
  const repoRoot = resolve(SERVER_DIR, '..');
  const writeRouteFiles = [];
  // Recursive, so that a new folder under server/ is not missed.
  const walk = (folder) => {
    for (const name of readdirSync(resolve(repoRoot, folder))) {
      const rel = `${folder}/${name}`;
      if (statSync(resolve(repoRoot, rel)).isDirectory()) {
        if (name === 'node_modules' || name.startsWith('.')) continue;
        walk(rel);
        continue;
      }
      // The same test of what is source as in code-freshness.ts. `bin/wahss` is the entry
      // point without an extension and is counted explicitly.
      if (rel !== 'bin/wahss' && !isRuntimeSource(name)) continue;
      if (EXCEPTIONS.test(rel)) continue;
      writeRouteFiles.push(rel);
    }
  };
  for (const root of ['server', 'bin']) walk(root);
  // CONTROL: a scan that finds nothing would make every assertion below pass. The number is a
  // lower bound, since an exact one would fail with every new file.
  truthy(writeRouteFiles.length >= 10,
    `date: CONTROL the scan found files on the write path (${writeRouteFiles.length} of them)`);
  // And the number does not say which files. A folder that drops out of the scan would not
  // show, so require one from each place.
  for (const must of ['server/parser.ts', 'server/create-card.ts', 'bin/wahss.ts', 'bin/lib/mcp-tools.ts']) {
    truthy(writeRouteFiles.includes(must),
      `date: CONTROL the sweep covers ${must}`);
  }
  for (const rel of writeRouteFiles) {
    const text = readFileSync(resolve(repoRoot, rel), 'utf8');
    // Count lines of code only, since comments mention these calls.
    const hits = text.split('\n')
      .filter(line => !/^\s*(\/\/|\*|\/\*|#)/.test(line))
      .filter(line => UTC_DERIVED.test(line)).length;
    eq(hits, UTC_ALLOWLIST.get(rel) ?? 0,
      `date: ${rel} takes no date from UTC (allowlist: ${UTC_ALLOWLIST.get(rel) ?? 0})`);
  }
}

// ── Shared error messages and mtime modes ──

{
  // `stringTypeError`: one wording for both write cores, without a prefix that would have to
  // agree with the field's name, and with null mentioned where it is accepted.
  truthy(!/^invalid /.test(stringTypeError('column', 5)),
    'type error: the prefix does not depend on the field');
  truthy(/or null/.test(stringTypeError('description', 5)),
    'type error: the message says that null is accepted');
  // The same question gives the same string.
  eq(stringTypeError('column', 5), stringTypeError('column', 5),
    'type error: the same for the same input');
  eq(stringTypeError('section', ['x']).endsWith('(got array)'), true,
    'type error: an array is reported as an array, not an object');
  eq(stringTypeError('type', { a: 1 }).endsWith('(got object)'), true,
    'type error: an object is reported as an object');
  // CONTROL: the field's name must be in the message, or the assertions above only check a
  // constant.
  truthy(stringTypeError('planned date', 5).includes('planned date'),
    'type error: CONTROL the field\'s name is in the message');

  // `assertMtimeMode` fails closed: an unknown mode in some caller must throw, not silently
  // skip the mtime check.
  eq(assertMtimeMode('cli-exempt'), undefined, 'mtime mode: cli-exempt is accepted');
  eq(assertMtimeMode('none'), undefined, 'mtime mode: none is accepted');
  for (const bad of ['strict', 'strictly', 'cli_exempt', '', undefined, null, 5]) {
    let didThrow = false;
    let message = '';
    try { assertMtimeMode(bad); } catch (e) { didThrow = true; message = e.message; }
    truthy(didThrow, `mtime mode: ${JSON.stringify(bad)} throws instead of skipping the check`);
    // The message lists the valid modes.
    truthy(/cli-exempt/.test(message) && /none/.test(message),
      `mtime mode: the error for ${JSON.stringify(bad)} lists the valid modes`);
  }
}


// ── Moving a section: `computeSectionMove` ──
// The fixture has the shape of the parsed model: a heading is a card with `isHeader: true`,
// and its section runs to the next heading or the end of the column.
{
  const col = (id, ...ids) => ({
    id,
    writable: true,
    cards: ids.map(x => (typeof x === 'string' ? { id: x, isHeader: false } : x)),
  });
  const H = (id, title) => ({ id, isHeader: true, title });
  const ids = (columns, colId) => columns.find(c => c.id === colId).cards.map(c => c.id);

  // The heading and its two cards move, the card after the next heading stays. The whole
  // sequence of ids is compared: "the target contains the heading" would hold with the cards
  // left behind.
  {
    const before = [
      col('backlog', 'a', H('h:x', 'X'), 'x1', 'x2', H('h:y', 'Y'), 'y1'),
      col('waiting'),
    ];
    const after = computeSectionMove(before, 'h:x', { columnId: 'waiting', insertBeforeId: '__first__' });
    eq(ids(after, 'backlog'), ['a', 'h:y', 'y1'],
      'section move: the source column keeps exactly what was not part of the section');
    eq(ids(after, 'waiting'), ['h:x', 'x1', 'x2'],
      'section move: the heading and its cards land in the target column, in order');
  }

  // The last section in a column runs to its end.
  {
    const before = [col('backlog', H('h:a', 'A'), 'a1', H('h:b', 'B'), 'b1', 'b2'), col('later')];
    const after = computeSectionMove(before, 'h:b', { columnId: 'later', insertBeforeId: null });
    eq(ids(after, 'backlog'), ['h:a', 'a1'], 'section move: the last section takes everything to the end of the column');
    eq(ids(after, 'later'), ['h:b', 'b1', 'b2'], 'section move: ...and nothing more');
  }

  // A heading without cards is an empty section, not a special case.
  {
    const before = [col('backlog', 'a', H('h:empty', 'Empty')), col('waiting', 'w1')];
    const after = computeSectionMove(before, 'h:empty', { columnId: 'waiting', insertBeforeId: 'w1' });
    eq(ids(after, 'backlog'), ['a'], 'section move: an empty section leaves the source column');
    eq(ids(after, 'waiting'), ['h:empty', 'w1'], 'section move: an empty section is inserted before the given card');
  }

  {
    const before = [col('backlog', H('h:x', 'X'), 'x1'), col('doing', 'd1', 'd2')];
    const after = computeSectionMove(before, 'h:x', { columnId: 'doing', insertBeforeId: 'd2' });
    eq(ids(after, 'doing'), ['d1', 'h:x', 'x1', 'd2'],
      'section move: insertBeforeId puts the section before that card');
  }

  // An unknown insertBeforeId means last, as the module documents.
  {
    const before = [col('backlog', H('h:x', 'X'), 'x1'), col('doing', 'd1')];
    const after = computeSectionMove(before, 'h:x', { columnId: 'doing', insertBeforeId: 'no-such' });
    eq(ids(after, 'doing'), ['d1', 'h:x', 'x1'],
      'section move: an unknown insertBeforeId falls back to last');
  }

  // Within a column the place counts against the list without the section, or a move down
  // lands one place off.
  {
    // The fixture needs a heading after the section, or 'b' and 'c' would belong to X and the
    // move would do nothing.
    const before = [col('backlog', 'a', H('h:x', 'X'), 'x1', H('h:y', 'Y'), 'y1')];
    const after = computeSectionMove(before, 'h:x', { columnId: 'backlog', insertBeforeId: null });
    eq(ids(after, 'backlog'), ['a', 'h:y', 'y1', 'h:x', 'x1'],
      'section move: within a column to last counts against the list without the section');
  }
  {
    const before = [col('backlog', 'a', 'b', H('h:x', 'X'), 'x1')];
    const after = computeSectionMove(before, 'h:x', { columnId: 'backlog', insertBeforeId: '__first__' });
    eq(ids(after, 'backlog'), ['h:x', 'x1', 'a', 'b'],
      'section move: within a column to first');
  }
  // A target after the section, the only case that tells "against the list without the
  // section" from "against the whole list": first and last give the same answer either way.
  {
    const before = [col('backlog', 'a', H('h:x', 'X'), 'x1', H('h:y', 'Y'), 'y1', H('h:z', 'Z'), 'z1')];
    const after = computeSectionMove(before, 'h:x', { columnId: 'backlog', insertBeforeId: 'h:z' });
    eq(ids(after, 'backlog'), ['a', 'h:y', 'y1', 'h:x', 'x1', 'h:z', 'z1'],
      'section move: within a column, before a card after the section, counts against the list without the section');
  }

  eq(computeSectionMove([col('backlog', 'a')], 'h:no-such', { columnId: 'backlog', insertBeforeId: null }),
    null, 'section move: an unknown heading gives null (the caller does nothing)');

  // CONTROL: no card may disappear or double. Counted in total, since a card in both columns
  // would pass a check per column.
  {
    const before = [
      col('backlog', 'a', H('h:x', 'X'), 'x1', 'x2', H('h:y', 'Y'), 'y1'),
      col('waiting', 'w1'),
    ];
    const countBefore = before.reduce((n, c) => n + c.cards.length, 0);
    const after = computeSectionMove(before, 'h:x', { columnId: 'waiting', insertBeforeId: '__first__' });
    const all = after.flatMap(c => c.cards.map(x => x.id));
    eq(all.length, countBefore, 'section move: CONTROL as many cards after as before');
    eq(new Set(all).size, countBefore, 'section move: CONTROL no duplicates');
  }
}

// ── Where a section may land: `snapToSectionSlot` ──
// A raw index can point into the middle of a section in the target column and split it,
// silently giving its last cards to another heading. This snaps down to the nearest valid
// slot. The slots come from `sectionSlots`, which the web interface reads too: the start of
// the column, the start of each heading, and the end. The place before the first heading,
// below loose cards, is a slot of its own; without it a section could only land above the
// loose cards and take them over.
{
  const H = (id, title) => ({ id, isHeader: true, title });
  const c = (id): any => ({ id, isHeader: false });

  // [A, H:Y, y1, y2], one heading. Slots {0, 1, 4}.
  {
    const list = [c('a'), H('h:y', 'Y'), c('y1'), c('y2')];
    eq(snapToSectionSlot(list, 4), 4,
      'snap: the end of the column is already valid');
    eq(snapToSectionSlot(list, 0), 0, 'snap: index 0 is already valid');
    // Index 3 is between y1 and y2, inside Y. The nearest slot at or below it is before Y.
    eq(snapToSectionSlot(list, 3), 1,
      'snap: an index inside the section does not split it, it snaps down to before the first heading');
    // Index 1 is where Y starts, after the loose card.
    eq(snapToSectionSlot(list, 1), 1,
      'snap: the place before the first heading (after the loose cards) is a valid slot');
  }

  // Two sections from index 0: [H:X, x1, H:Y, y1, y2]. Slots {0, 2, 5}, where the start of X
  // is the same as first.
  {
    const list = [H('h:x', 'X'), c('x1'), H('h:y', 'Y'), c('y1'), c('y2')];
    eq(snapToSectionSlot(list, 3), 2,
      'snap: inside Y it snaps down to the nearest valid slot (after X, before Y), not all the way to 0');
    eq(snapToSectionSlot(list, 0), 0, 'snap: index 0 (first) is always valid');
    eq(snapToSectionSlot(list, 2), 2, 'snap: "after X" is already valid');
    eq(snapToSectionSlot(list, 5), 5, 'snap: the end of the column is always valid');
    eq(snapToSectionSlot(list, 1), 0, 'snap: inside the first section it snaps down to 0');
  }

  // No headings: only first and last. An index among the loose cards snaps to 0.
  {
    const list = [c('a'), c('b'), c('c')];
    eq(snapToSectionSlot(list, 2), 0, 'snap: without headings, first and last are the only slots');
    eq(snapToSectionSlot(list, 3), 3, 'snap: the end of the column is valid without headings too');
  }

  // Among the loose cards above the first heading it snaps to 0, not to before the heading,
  // which is past the requested index.
  eq(snapToSectionSlot([c('a'), c('b'), H('h:y', 'Y'), c('y1')], 1), 0,
    'snap: an index among the loose cards snaps down to the start of the column');

  eq(snapToSectionSlot([], 0), 0, 'snap: an empty list, index 0');
}

// ── `sectionSlots`, the destinations and the default place ──
// One definition of the slots, three readers. The tests compare order and fields, not only
// that a place exists.
{
  const H = (id, title) => ({ id, isHeader: true, title });
  const c = (id): any => ({ id, isHeader: false });
  const col = (id, ...cards) => ({ id, name: id.toUpperCase(), writable: true, cards });
  const card = d => [d.labelKind, d.adopts, d.insertBeforeId, d.insertBeforeTitle];

  // Two loose cards on top and two headings.
  {
    const list = [c('a'), c('b'), H('h:x', 'X'), c('x1'), H('h:y', 'Y'), c('y1')];
    eq(sectionSlots(list).map(s => [s.index, ...card(s)]), [
      [0, 'first', 2, '__first__', null],
      [2, 'beforeFirst', 0, 'h:x', 'X'],
      [4, 'after', 0, 'h:y', 'X'],
      [6, 'last', 0, null, null],
    ], 'slots: loose cards on top → first (takes 2 along), before the first heading, after X, last, in that order');

    const dest = computeSectionMoveDestinations(
      [col('backlog', H('h:s', 'S'), c('s1')), col('doing', ...list)], 'h:s');
    eq(dest.filter(d => d.columnId === 'doing').map(card), [
      ['first', 2, '__first__', null],
      ['beforeFirst', 0, 'h:x', 'X'],
      ['after', 0, 'h:y', 'X'],
      ['last', 0, null, null],
    ], 'destinations: the target column offers exactly the places of sectionSlots, in order');
    // In the source column the section is alone, so "first" is its own place and is left out.
    eq(dest.filter(d => d.columnId === 'backlog').map(card), [],
      'destinations: the section\'s current place is not offered');
    eq(dest.filter(d => d.columnId === 'doing').map(d => d.columnName), ['DOING', 'DOING', 'DOING', 'DOING'],
      'destinations: CONTROL the column name comes along');
  }

  // The section is the first heading below loose cards: the place before the first heading is
  // its own and is left out.
  {
    const dest = computeSectionMoveDestinations(
      [col('backlog', c('a'), H('h:x', 'X'), c('x1'), H('h:y', 'Y'), c('y1'))], 'h:x');
    eq(dest.map(card), [
      ['first', 1, '__first__', null],
      ['last', 0, null, null],
    ], 'destinations: the section\'s own place before the first heading does nothing and is left out');
  }

  // Without headings: first takes all of them along, and last.
  eq(sectionSlots([c('a'), c('b'), c('c')]).map(s => [s.index, ...card(s)]), [
    [0, 'first', 3, '__first__', null],
    [3, 'last', 0, null, null],
  ], 'slots: without headings, first (takes all along) and last');

  eq(sectionSlots([H('h:x', 'X'), c('x1')]).map(s => [s.index, ...card(s)]), [
    [0, 'first', 0, '__first__', null],
    [2, 'last', 0, null, null],
  ], 'slots: a column that starts with a heading, first takes nothing along');

  eq(sectionSlots([]).map(s => [s.index, ...card(s)]), [[0, 'first', 0, '__first__', null]],
    'slots: an empty column, only first, takes nothing along');

  // defaultSectionSlot moves the column rule's index (0 for doing) past the loose cards, never
  // past a heading.
  {
    const looseAndHeading = [c('a'), c('b'), H('h:x', 'X'), c('x1')];
    eq(defaultSectionSlot(looseAndHeading, 0), 2,
      'default: the top rule in a column with loose cards → before the first heading');
    eq(defaultSectionSlot([c('a'), c('b')], 0), 2,
      'default: the top rule without headings → last');
    eq(defaultSectionSlot([H('h:x', 'X'), c('x1')], 0), 0,
      'default: the top rule when the column starts with a heading → the top (nothing to take along)');
    eq(defaultSectionSlot([], 0), 0, 'default: an empty column → 0');
    eq(defaultSectionSlot(looseAndHeading, 2), 2,
      'default: the rule "before the first heading" (backlog) is already a slot that takes nothing along, unchanged');
  }
}

// ── No card changes heading unless it was asked for, or the answer says so ──
// Random plans through the cores of PATCH, POST /api/headers and the batch. Who a card belongs to
// is worked out here, not with `cardsTaken`, and the commands in the texts are carried out.
{
  type K = { id: string; title: string; isHeader: boolean; };
  type Cols = { id: string; cards: K[]; }[];
  const owners = (columns: Cols) => new Map(columns.flatMap(c => {
    let above: string | null = null;
    return c.cards.flatMap((k): [string, string | null][] => {
      if (k.isHeader) { above = k.id; return []; }
      return [[k.id, above]];
    });
  }));
  let seed = 20261226;
  const rnd = (n: number) => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) % n; };
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const deps = { columnNotFoundMsg: () => ({ error: 'no column' }), sectionNotFoundMsg: () => 'no section' };
  const wrong: string[] = [];
  const seen = { refused: 0, refusedAlone: 0, aloneLoose: 0, aloneUnder: 0, aloneOther: 0, still: 0, moved: 0, took: 0, tookFromHeading: 0, noPlace: 0, created: 0, asked: 0 };
  const COMMAND = /wahss header add "TITLE" --column (\S+) --position (first|\d+)/;
  // Carries out the command in a text. `asked` is the number that people write, from 1.
  const obey = (text: string, why: string) => {
    const [, column, asked] = COMMAND.exec(why)!;
    const core: any = createHeaderCore({ parsed: parsePlan(text), projectName: 'P', body: { title: 'TITLE', column, position: asked === 'first' ? 0 : Number(asked) - 1 }, columnNotFoundMsg: deps.columnNotFoundMsg });
    if (!core.ok) throw new Error(core.error);
    return { text: core.out, id: core.headerId };
  };
  // The command in a notice puts exactly `taken` under the new heading. All others stay.
  const frees = (text: string, notice: string, taken: string[]) => {
    const next = obey(text, notice);
    const expected = new Map([...owners(parsePlan(text).columns as Cols), ...taken.map((id): [string, string] => [id, next.id])]);
    return JSON.stringify([...owners(parsePlan(next.text).columns as Cols)].sort()) === JSON.stringify([...expected].sort());
  };
  const patch = (text: string, id: string, body: Record<string, unknown>): any => {
    const parsed = parsePlan(text);
    return patchCardCore({ team: readTeam(), parsed, cardId: id, foundCard: parsed.columns.flatMap(c => c.cards).find(k => k.id === id)!, body, projectName: 'P', deps });
  };
  for (let round = 0; round < 8000; round++) {
    let n = 0;
    const text = `# P\n${['backlog', 'doing', 'review'].map(c => `\n## ${c[0].toUpperCase()}${c.slice(1)}\n\n${Array.from({ length: rnd(7) }, () => {
      const heading = rnd(100) < 35;
      return `### ${heading ? 'H' : 'c'}${++n}\n${heading ? '' : '- **Type:** task\n'}- **Id:** ${uuid(n)}\n`;
    }).join('\n')}`).join('')}\n`;
    const before = parsePlan(text).columns as Cols;
    const headings = before.flatMap(c => c.cards).filter(k => k.isHeader);
    const heading = headings[rnd(headings.length)];
    // Every third one is a heading that moves up in its own column without its cards: a forgotten flag.
    const forgot = headings.length > 0 && rnd(3) === 0;
    const home = before.find(c => c.cards.includes(heading));
    const source = home?.id;
    const column = forgot ? source! : ['backlog', 'doing', 'review'][rnd(3)];
    const position = forgot ? rnd(home!.cards.indexOf(heading) + 1) : rnd(4) === 0 ? undefined : rnd(9);
    const place = position === undefined ? {} : { position };
    const note = `round ${round}`;
    const count = (notices: string[], pattern: RegExp) => notices.reduce((sum, s) => sum + Number(pattern.exec(s)?.[1] ?? 0), 0);
    const NOW_UNDER = /^(\d+) cards? that .* now under "/;
    // The heading that the cards were under before, by its title.
    const cameFrom = (notice: string, id: string | null | undefined) => notice.includes(id ? ` under "${headings.find(k => k.id === id)!.title}" ` : ' had no heading ');
    const LEFT = /^(\d+) cards? (?:was|were) under the heading and did NOT move/;

    if (headings.length === 0 || (!forgot && rnd(4) === 0)) {
      const made: any = createHeaderCore({ parsed: parsePlan(text), projectName: 'P', body: { title: 'NEW', column, ...place }, columnNotFoundMsg: deps.columnNotFoundMsg });
      if (!made.ok) { wrong.push(`${note}: ${made.error}`); continue; }
      const after = parsePlan(made.out).columns;
      const was = owners(before);
      const changed = [...owners(after)].filter(([id, o]) => was.get(id) !== o).length;
      const notices = takenNotice(after, made.taken);
      if (count(notices, NOW_UNDER) !== changed) wrong.push(`${note}: a new heading took ${changed}, the notice says ${notices}`);
      if (position === undefined && changed) wrong.push(`${note}: a new heading without a place took cards`);
      if (changed) {
        if (!cameFrom(notices[0], was.get([...owners(after)].find(([, o]) => o === made.headerId)![0]))) wrong.push(`${note}: not where they were: ${notices[0]}`);
        if (!frees(made.out, notices[0], [...owners(after)].filter(([, o]) => o === made.headerId).map(([id]) => id))) wrong.push(`${note}: the command does not move exactly the cards that were taken: ${notices[0]}`);
      }
      seen.created++;
      continue;
    }

    // The board asks before exactly the moves that the server refuses.
    for (const dest of computeSectionMoveDestinations(before.map(c => ({ ...c, name: c.id, writable: true })), heading.id)) {
      const asks = looseMove(before.map(c => ({ ...c, name: c.id, writable: true })), heading.id, dest);
      const sent = patch(text, heading.id, { column: dest.columnId, position: dest.index, withCards: true });
      if ((asks === null) !== sent.ok) wrong.push(`${note}: the board asks ${JSON.stringify(asks)}, the server says ${sent.ok || sent.error}`);
      if (asks) seen.asked++;
      if (!sent.ok && !sent.error.startsWith(asks?.count === 1 ? 'the card at' : `the ${asks?.count} cards at`)) wrong.push(`${note}: ${asks?.count} on the board, ${sent.error}`);
    }
    const withCards = !forgot && rnd(2) === 0;
    const was = owners(before);
    const own = [...was].filter(([, o]) => o === heading.id).length;
    // Where it is already: never refused, and nothing changes.
    for (const flag of [false, true]) {
      const same = patch(text, heading.id, { column: source, position: home!.cards.indexOf(heading), withCards: flag });
      if (!same.ok || same.out !== text || same.taken || same.notices.length) wrong.push(`${note}: a move to the same place: ${same.error ?? same.notices}`);
      seen.still++;
    }
    const r = patch(text, heading.id, { column, ...place, ...(withCards ? { withCards } : {}) });
    if (!r.ok && !withCards) {
      // The heading alone. The cards that it would have taken are the ones below its new place.
      seen.refusedAlone++;
      const cards = before.find(c => c.id === column)!.cards;
      const rest = cards.filter(k => k !== heading).slice(position);
      const next0 = rest.findIndex(k => k.isHeader);
      const between = (next0 < 0 ? rest : rest.slice(0, next0)).filter(k => was.get(k.id) !== heading.id);
      const from = was.get(between[0]?.id) ?? null;
      if (own === 0 || position === undefined || between.length === 0) wrong.push(`${note}: refused for nothing: ${r.error}`);
      if (column !== source) seen.aloneOther++;
      const what = `"${heading.title}" has cards of its own, and would take over ${between.length === 1 ? '1 card' : `${between.length} cards`} that ${from === null ? 'had no heading' : `${between.length === 1 ? 'was' : 'were'} under "${headings.find(k => k.id === from)!.title}"`}. Nothing was saved. `;
      if (r.status !== 400 || !r.error.startsWith(what)) wrong.push(`${note}: ${r.status} ${r.error}, expected ${what}`);
      // The advice as it stands: the same move with the cards, after a heading for the loose ones.
      seen[from === null ? 'aloneLoose' : 'aloneUnder']++;
      // Not the flag, when the section would stay where it is.
      const stays = from !== null && patch(text, heading.id, { column, position, withCards: true }).out === text;
      if (r.error.includes('--with-cards') === stays) wrong.push(`${note}: the section ${stays ? 'would stay' : 'would move'}: ${r.error}`);
      if (stays) continue;
      if (COMMAND.test(r.error) !== (from === null) || !r.error.includes('--with-cards (withCards)')) { wrong.push(`${note}: the wrong advice: ${r.error}`); continue; }
      const next = from === null ? obey(text, r.error) : { text, id: null };
      const again = patch(next.text, heading.id, { column, position, withCards: true });
      const kept = again.ok ? owners(parsePlan(again.out).columns) : new Map();
      const at = again.ok ? parsePlan(again.out).columns.find(c => c.id === column)!.cards.findIndex(k => k.id === heading.id) : -1;
      if (at < 0 || at > position! || [...was].some(([id, o]) => kept.get(id) !== (o === null && cards.some(k => k.id === id) ? next.id : o))) wrong.push(`${note}: the advice does not work: ${again.error}`);
      continue;
    }
    if (!r.ok) {
      seen.refused++;
      // Only a section with cards is refused, only at the top, and only where there are loose cards.
      const loose = before.find(c => c.id === column)!.cards.filter(k => !k.isHeader && was.get(k.id) === null).length;
      if (own === 0 || loose === 0 || position === undefined || position >= loose) wrong.push(`${note}: refused for nothing: ${r.error}`);
      if (r.status !== 400 || !r.error.includes(`"${heading.title}"`)) wrong.push(`${note}: ${r.status} ${r.error}`);
      // The first advice: a heading for them, and the same move again, now to the top.
      const next = obey(text, r.error);
      const again = patch(next.text, heading.id, { column, position: 0, withCards });
      const kept = again.ok ? owners(parsePlan(again.out).columns) : new Map();
      if ([...was].some(([id, o]) => o === null && before.find(c => c.id === column)!.cards.some(k => k.id === id) ? kept.get(id) !== next.id : kept.get(id) !== o)) wrong.push(`${note}: the first advice does not work`);
      // The second: below them.
      const below = Number(/with --position (\d+) \(index \1\)$/.exec(r.error)?.[1]);
      const under = patch(text, heading.id, { column, position: below - 1, withCards });
      if (!under.ok || JSON.stringify([...owners(parsePlan(under.out).columns)].sort()) !== JSON.stringify([...was].sort())) wrong.push(`${note}: the second advice does not work`);
      continue;
    }
    seen.moved++;
    const after = parsePlan(r.out).columns;
    const now = owners(after);
    const took = [...now].filter(([id, o]) => o === heading.id && was.get(id) !== o).length;
    const left = [...was].filter(([id, o]) => o === heading.id && now.get(id) !== o).length;
    const others = [...now].filter(([id, o]) => was.get(id) !== o).length - took - left;
    const notices = [...r.notices, ...takenNotice(after, r.taken)];
    if (withCards && left) wrong.push(`${note}: a section changed its cards`);
    if (took && own) wrong.push(`${note}: a heading with ${own} cards took ${took}`);
    if (others) wrong.push(`${note}: ${others} other cards changed heading`);
    if (count(notices, NOW_UNDER) !== took || count(notices, LEFT) !== left) wrong.push(`${note}: took ${took}, left ${left}, the answer says ${JSON.stringify(notices)}`);
    if (position === undefined) {
      if (column !== source) seen.noPlace++;
      if (took) wrong.push(`${note}: a heading without a place took ${took}`);
    }
    if (took) {
      seen.took++;
      const notice = notices.find(s => NOW_UNDER.test(s))!;
      if (!cameFrom(notice, was.get([...now].find(([id, o]) => o === heading.id && was.get(id) !== o)![0]))) wrong.push(`${note}: not where they were: ${notice}`);
      if (/were? under|was under/.test(notice)) seen.tookFromHeading++;
      if (!frees(r.out, notice, [...now].filter(([id, o]) => o === heading.id && was.get(id) !== o).map(([id]) => id))) wrong.push(`${note}: the command does not move exactly the cards that were taken: ${notice}`);
    }
    // What moved is what the history and the protection in Done are told about.
    const expected = withCards && own > 0 && (column !== source || position !== undefined) ? own + 1 : 1;
    if (r.movedIds.length !== expected || r.movedIds[0] !== heading.id) wrong.push(`${note}: movedIds ${r.movedIds.length}, expected ${expected}`);
  }
  // Down among the cards of the next section: with its cards the section would stay where it is.
  const section = (k: number, cards: number) => `### S${k}\n- **Id:** ${uuid(k * 10)}\n\n${Array.from({ length: cards }, (_, i) => `### c${k}${i}\n- **Type:** task\n- **Id:** ${uuid(k * 10 + i + 1)}\n\n`).join('')}`;
  const down = patch(`# P\n\n## Backlog\n\n${section(1, 1)}${section(2, 3)}`, uuid(10), { position: 3 });
  eq([down.status, down.error], [400, '"S1" has cards of its own, and would take over 2 cards that were under "S2". Nothing was saved. To put another card under "S1", move that card, not the heading'], 'headings: no advice about --with-cards when it would change nothing');
  eq(wrong.slice(0, 5), [], 'headings: no card changes heading without a word about it');
  truthy(Object.values(seen).every(k => k > 50), `headings: CONTROL every kind of move was tried (${JSON.stringify(seen)})`);
}

// ── The board: a heading for loose cards (src/lib/looseCards.ts) ──
{
  const H = (id: string) => ({ id, isHeader: true, title: id });
  const c = (id: string) => ({ id, isHeader: false, title: id });
  const col = (id: string, ...cards: ReturnType<typeof c>[]) => ({ id, name: id.toUpperCase(), writable: true, cards });
  const first = { columnId: 'b', insertBeforeId: '__first__' };
  const start = [col('a', c('a1'), H('X'), c('x1')), col('b', c('b1'), c('b2'), H('Y'))];
  const move = looseMove(start, 'X', first)!;
  eq(move, { headerId: 'X', title: 'X', fromColumnId: 'a', columnId: 'b', columnName: 'B', count: 2 }, 'loose: a section over two loose cards');
  eq([looseMove(start, 'X', { columnId: 'b', insertBeforeId: 'Y' }), looseMove(start, 'Y', { columnId: 'a', insertBeforeId: '__first__' }), looseMove(start, 'gone', first), looseMove(start, 'X', { columnId: 'gone' })],
    [null, null, null, null], 'loose: nothing to ask below them, for a heading without cards, or when something is gone');
  const heading = { op: 'header', title: 'Rest', column: 'b', position: 'first' };
  const section = { op: 'move', id: 'X', column: 'b', position: 'first', withCards: true };
  eq(looseOps(start, move, 'Rest'), [heading, section], 'loose: the heading first, then the section above it');
  // The file as somebody else left it.
  eq(looseOps([start[0], col('b', c('new'), c('b1'), H('Y'))], move, 'Rest'), [heading, section], 'loose: other loose cards get the heading too');
  eq(looseOps([start[0], col('b', H('Y'), c('b1'))], move, 'Rest'), [section], 'loose: no heading when there are no loose cards left');
  eq(looseOps([start[0], col('b')], move, 'Rest'), [section], 'loose: nor in an empty column');
  eq(looseOps([col('b', H('X'), c('x1'), H('Y'))], { ...move, fromColumnId: 'b' }, 'Rest'), [section], 'loose: the section itself is not counted');
  eq([looseOps([col('a'), col('b', H('X'), c('x1'))], move, 'Rest'), looseOps([start[0]], move, 'Rest'), looseOps([col('a', c('X')), start[1]], move, 'Rest'), looseOps([start[0], { ...start[1], writable: false }], move, 'Rest')],
    [null, null, null, null], 'loose: nothing is written when the heading or the column is not where it was');
  const texts = [looseErrorText({ status: 400, body: { error: 'op 0 (header): x', code: 'title-html', params: { tags: '<b>' } } }, false), looseErrorText({ status: 423, body: { pause: {} } }, false),
    looseErrorText({ status: 423, body: { error: 'locked', code: 'cards-locked', params: { cards: 'X' } } }, false), looseErrorText({ status: 409, body: { diskMtime: 1 } }, false), looseErrorText({}, false), looseErrorText({ status: 409 }, true), looseErrorText({ status: 500, body: { error: 'disk' } }, false)];
  eq(new Set(texts).size, texts.length, `loose: every error has a text of its own (${JSON.stringify(texts)})`);
  truthy(texts.every(s => !/op \d/.test(s)) && texts[0].includes('<b>') && texts[2].includes('X'), 'loose: without the number of the operation, and with what the server found');

  eq([headingAbove(start, 'X'), headingAbove([col('a', H('X'), c('x1'), H('Y'))], 'Y'), headingAbove(start, 'gone')], [null, 'X', null], 'the heading above one that is deleted');

  const all = ['h', 'one', 'two', 'g', 'three'].map(c);
  const shown = [all[0], all[2], all[4]];
  eq([0, 1, 2, 3].map(p => placeAmongAll(shown, all, p)), [0, 1, 3, 5], 'a place with a filter is right after the card that is seen above it');
  eq([0, 1, 5].map(p => placeAmongAll(all, all, p)), [0, 1, 5], 'and the same place without one');
}

// ── code-freshness.ts: is the running server older than the code on disk? ──
// The fingerprint is based on content and covers what runs, not the tests. In a temp folder,
// so the assertions do not depend on server/.
{
  const dir = resolve(tmpdir(), `cf-test-${process.pid}-${Date.now()}`);
  mkdirSync(resolve(dir, 'sub'), { recursive: true });
  writeFileSync(resolve(dir, 'a.js'), 'export const a = 1;\n');
  writeFileSync(resolve(dir, 'sub', 'b.js'), 'export const b = 2;\n');
  writeFileSync(resolve(dir, 'c-test.js'), 'export const c = 3;\n'); // test file
  // .ts and .mjs modules are source that runs; a .ts test file and other files are not.
  writeFileSync(resolve(dir, 'sub', 'e.ts'), 'export const e: number = 6;\n');
  writeFileSync(resolve(dir, 'f.mjs'), 'export const f = 7;\n');
  writeFileSync(resolve(dir, 'g-test.ts'), 'export const g = 8;\n'); // test file
  writeFileSync(resolve(dir, 'config.json'), '{}\n');
  writeFileSync(resolve(dir, 'h.d.ts.map'), '{}\n');

  const rel = runtimeSourceFiles(dir).map((p) => p.slice(dir.length + 1));
  eq(rel, ['a.js', 'f.mjs', 'sub/b.js', 'sub/e.ts'], 'code-freshness: runtimeSourceFiles lists .js, .mjs and .ts recursively, without test files');

  // The predicate itself, compared as a whole set over a generous list of candidates.
  const candidates = ['a.js', 'a.mjs', 'a.ts', 'a.tsx', 'a.cjs', 'a.jsx', 'a.json', 'a.md', 'a-test.js', 'a-test.mjs', 'a-test.ts', 'a.js.map', 'test.ts'];
  eq(candidates.filter(isRuntimeSource), ['a.js', 'a.mjs', 'a.ts', 'test.ts'],
    'code-freshness: isRuntimeSource accepts exactly .js, .mjs and .ts except -test.*');

  // CONTROL against the real tree: with an empty set the fingerprint is a hash of nothing, and
  // the warning goes silent.
  const serverCopy = runtimeSourceFiles(FRESHNESS_SERVER_DIR).map((p) => p.slice(FRESHNESS_SERVER_DIR.length + 1));
  for (const stem of ['parser', 'index']) {
    truthy(serverCopy.some((f) => f.replace(/\.[^.]+$/, '') === stem),
      `code-freshness: CONTROL runtimeSourceFiles(server/) includes ${stem}.*`);
  }
  truthy(!serverCopy.some((f) => /-test\./.test(f)), 'code-freshness: CONTROL no test files in the server\'s fingerprint');

  const fp1 = fingerprintDir(dir);

  truthy(fp1 === fingerprintDir(dir), 'code-freshness: the fingerprint is the same for unchanged content');

  writeFileSync(resolve(dir, 'a.js'), 'export const a = 999;\n');
  truthy(fingerprintDir(dir) !== fp1, 'code-freshness: a change of content in a runtime file changes the fingerprint');

  writeFileSync(resolve(dir, 'a.js'), 'export const a = 1;\n');
  truthy(fingerprintDir(dir) === fp1, 'code-freshness: restored content gives the same fingerprint (content, not mtime)');

  // A changed test does not change what the server does.
  writeFileSync(resolve(dir, 'c-test.js'), 'export const c = 4;\n');
  truthy(fingerprintDir(dir) === fp1, 'code-freshness: a change in -test.js does not affect the fingerprint');

  writeFileSync(resolve(dir, 'd.js'), 'export const d = 5;\n');
  const fp2 = fingerprintDir(dir);
  truthy(fp2 !== fp1, 'code-freshness: an added runtime file changes the fingerprint');

  writeFileSync(resolve(dir, 'sub', 'e.ts'), 'export const e: number = 60;\n');
  const fp3 = fingerprintDir(dir);
  truthy(fp3 !== fp2, 'code-freshness: a change of content in a .ts module changes the fingerprint');
  writeFileSync(resolve(dir, 'g-test.ts'), 'export const g = 80;\n');
  truthy(fingerprintDir(dir) === fp3, 'code-freshness: a change in -test.ts does not affect the fingerprint');

  rmSync(dir, { recursive: true, force: true });
}

// ── restart.ts: the restart button on the board ──
// It may only start committed code. The decision is a pure function, tested branch by branch;
// the git check runs on a real temp repository, since git's output is what it has to read
// right.
import { isLaunchdJob, uncommittedRuntimeFiles, restartDecision, checkRestart, serverStatus, requestRestart, scheduleKickstart, restartCommand, __resetRestartStateForTest, LAUNCHD_LABEL, RESTART_COOLDOWN_MS } from './restart.ts';
{
  eq(isLaunchdJob({ XPC_SERVICE_NAME: LAUNCHD_LABEL }), true, 'restart: the launchd job is recognised by XPC_SERVICE_NAME');
  eq(isLaunchdJob({ XPC_SERVICE_NAME: 'application.com.anthropic.claude' }), false, 'restart: another launchd service is not Wahssboard');
  eq(isLaunchdJob({ XPC_SERVICE_NAME: 'wahssboard' }), true, 'restart: the service in docs/autostart.md is recognised too');
  eq(isLaunchdJob({ XPC_SERVICE_NAME: 'wahssboard.backup' }), false, 'restart: a name that only starts like a service is not Wahssboard');
  eq(isLaunchdJob({}), false, 'restart: without XPC_SERVICE_NAME the server is not the launchd job');

  // The command shown depends on how the server runs.
  eq(restartCommand({ XPC_SERVICE_NAME: LAUNCHD_LABEL }), 'launchctl kickstart -k gui/$(id -u)/se.wahssboard.webapp', 'restart: the launchd job\'s command');
  eq(restartCommand({ XPC_SERVICE_NAME: 'wahssboard' }), 'launchctl kickstart -k gui/$(id -u)/wahssboard', 'restart: the command names the service that runs');
  eq([restartCommand({}), restartCommand({ XPC_SERVICE_NAME: 'application.com.apple.Terminal' })], ['wahss start', 'wahss start'], 'restart: otherwise wahss start, never launchctl');

  const ok = { launchd: true, stale: true, dirty: [], sinceLastMs: null };
  eq(restartDecision(ok), { ok: true, status: 202 }, 'restart: stale, committed code and launchd give a restart');
  eq(restartDecision({ ...ok, launchd: false }).reason, 'not-launchd', 'restart: refused when the server is not the launchd job');
  eq(restartDecision({ ...ok, stale: false }).reason, 'fresh', 'restart: refused when the server already runs the code on disk');
  eq(restartDecision({ ...ok, dirty: null }).reason, 'git-unknown', 'restart: refused when git cannot answer (fails closed)');
  const dirty = restartDecision({ ...ok, dirty: ['server/index.ts'] });
  eq([dirty.ok, dirty.status, dirty.reason], [false, 409, 'uncommitted'], 'restart: refused with uncommitted server code');
  truthy(dirty.error.includes('server/index.ts'), 'restart: the error names the uncommitted files');
  eq(restartDecision({ ...ok, sinceLastMs: RESTART_COOLDOWN_MS - 1 }).status, 429, 'restart: a second request within the blocking time gives 429');
  eq(restartDecision({ ...ok, sinceLastMs: RESTART_COOLDOWN_MS }).ok, true, 'restart: after the blocking time it works again');
  // launchd is checked first, so a test server never gets as far as git.
  eq(restartDecision({ launchd: false, stale: true, dirty: null, sinceLastMs: 0 }).reason, 'not-launchd',
    'restart: the launchd requirement is checked first');

  const repo = resolve(tmpdir(), `restart-test-${process.pid}-${Date.now()}`);
  mkdirSync(resolve(repo, 'server', 'sub'), { recursive: true });
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  writeFileSync(resolve(repo, 'server', 'a.js'), 'export const a = 1;\n');
  writeFileSync(resolve(repo, 'server', 'sub', 'b.js'), 'export const b = 1;\n');
  writeFileSync(resolve(repo, 'server', 'a-test.js'), 'export const t = 1;\n');
  writeFileSync(resolve(repo, 'server', 'config.json'), '{}\n');
  writeFileSync(resolve(repo, 'README.md'), 'x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');

  eq(uncommittedRuntimeFiles(repo), [], 'restart: a clean tree gives no uncommitted files');

  // The chain the endpoint and the board response run, with launchd's environment and the
  // stale state stubbed. It shows that git really is asked.
  const launchdEnv = { XPC_SERVICE_NAME: LAUNCHD_LABEL };
  const stale = (): any => ({ stale: true, bootedAtMs: 1 });
  const fresh = (): any => ({ stale: false, bootedAtMs: 1 });
  eq(checkRestart({ env: launchdEnv, repoRoot: repo, freshness: stale }).ok, true,
    'restart chain: stale, a clean tree and launchd give a restart');
  eq(checkRestart({ env: launchdEnv, repoRoot: repo, freshness: fresh }).reason, 'fresh',
    'restart chain: up-to-date code is refused (the stale state really is read)');
  eq((serverStatus({ env: launchdEnv, repoRoot: repo, freshness: stale }) as any).restart,
    { allowed: true, reason: null, error: null }, 'restart chain: the board field says allowed when the tree is clean');
  eq([launchdEnv, {}].map(env => (serverStatus({ env, repoRoot: repo, freshness: stale }) as any).restartCommand),
    ['launchctl kickstart -k gui/$(id -u)/se.wahssboard.webapp', 'wahss start'], 'restart chain: the board field carries the server\'s own command');
  eq('restart' in serverStatus({ env: launchdEnv, repoRoot: repo, freshness: fresh }), false,
    'restart chain: an up-to-date server carries no restart field');

  // With a fake spawn: nothing may really start here, not even if a guard is broken, or the
  // test would restart a live service.
  const spawned = [];
  const fakeSpawn = (...args): any => { spawned.push(args); return { unref() {} }; };
  const t0 = 1_000_000;
  const order = (now) => requestRestart({ env: launchdEnv, repoRoot: repo, freshness: stale, now, spawnFn: fakeSpawn });
  __resetRestartStateForTest();
  const b1 = order(t0);
  eq([b1.ok, spawned.length], [true, 1], 'restart request: an allowed request restarts once');
  truthy(/launchctl kickstart -k gui\/\d+\/se\.wahssboard\.webapp$/.test(spawned[0][1][1]),
    'restart request: the restart is for the Wahssboard service');
  const b2 = order(t0 + RESTART_COOLDOWN_MS - 1);
  eq([b2.status, b2.reason, spawned.length], [429, 'cooldown', 1],
    'restart request: a second request within the blocking time is refused and starts nothing');
  eq((serverStatus({ env: launchdEnv, repoRoot: repo, freshness: stale, now: t0 + 1 }) as any).restart.reason, 'cooldown',
    'restart request: the board field says that the restart is requested');
  const b3 = order(t0 + RESTART_COOLDOWN_MS);
  eq([b3.ok, spawned.length], [true, 2], 'restart request: after the blocking time it works again');
  __resetRestartStateForTest();

  // The service in docs/autostart.md: the restart is for the service that asked, not for the first
  // one in the list.
  const own: any[] = [];
  const ownEnv = { XPC_SERVICE_NAME: 'wahssboard' };
  const c1 = requestRestart({ env: ownEnv, repoRoot: repo, freshness: stale, now: t0, spawnFn: (...args): any => { own.push(args); return { unref() {} }; } });
  eq([c1.ok, own.length], [true, 1], 'restart request: the service in docs/autostart.md may restart');
  truthy(/launchctl kickstart -k gui\/\d+\/wahssboard$/.test(own[0]?.[1][1]), 'restart request: the restart is for the service that asked');
  __resetRestartStateForTest();

  // The restart itself checks the launchd requirement too and does not trust its caller.
  for (const [env, name] of [[{}, 'without XPC_SERVICE_NAME'], [{ XPC_SERVICE_NAME: 'application.com.anthropic.claude' }, 'with another service']] as const) {
    let didThrow = false;
    try { scheduleKickstart({ env, spawnFn: fakeSpawn }); } catch { didThrow = true; }
    eq([didThrow, spawned.length], [true, 2], `restart itself: refused ${name}, nothing is started`);
  }

  writeFileSync(resolve(repo, 'server', 'a-test.js'), 'export const t = 2;\n');
  writeFileSync(resolve(repo, 'server', 'config.json'), '{"x":1}\n');
  writeFileSync(resolve(repo, 'README.md'), 'y\n');
  eq(uncommittedRuntimeFiles(repo), [], 'restart: a test file, something other than .js and files outside server/ do not block');

  writeFileSync(resolve(repo, 'server', 'sub', 'b.js'), 'export const b = 2;\n');
  eq(uncommittedRuntimeFiles(repo), ['server/sub/b.js'], 'restart: a changed runtime file in a subfolder counts');

  git('add', 'server/sub/b.js');
  eq(uncommittedRuntimeFiles(repo), ['server/sub/b.js'], 'restart: a staged but uncommitted change counts');
  git('commit', '-q', '-m', 'b');

  writeFileSync(resolve(repo, 'server', 'new.js'), 'export const n = 1;\n');
  eq(uncommittedRuntimeFiles(repo), ['server/new.js'], 'restart: an untracked runtime file counts');
  rmSync(resolve(repo, 'server', 'new.js'));
  // A .ts module blocks like .js, a .ts test file does not.
  writeFileSync(resolve(repo, 'server', 'new.ts'), 'export const n: number = 1;\n');
  writeFileSync(resolve(repo, 'server', 'new-test.ts'), 'export const t = 1;\n');
  eq(uncommittedRuntimeFiles(repo), ['server/new.ts'], 'restart: an untracked .ts module counts, a .ts test file does not');
  rmSync(resolve(repo, 'server', 'new.ts'));
  rmSync(resolve(repo, 'server', 'new-test.ts'));

  git('mv', 'server/a.js', 'server/c.js');
  eq(uncommittedRuntimeFiles(repo).sort(), ['server/a.js', 'server/c.js'], 'restart: a renamed file counts with both names');

  // The same chain on a dirty tree, which is what it all is for.
  eq(checkRestart({ env: launchdEnv, repoRoot: repo, freshness: stale }).reason, 'uncommitted',
    'restart chain: uncommitted server code is refused through git, not through a handwritten dirty');
  const field = (serverStatus({ env: launchdEnv, repoRoot: repo, freshness: stale }) as any).restart;
  eq([field.allowed, field.reason], [false, 'uncommitted'], 'restart chain: the board field says uncommitted');
  eq(checkRestart({ env: {}, repoRoot: repo, freshness: stale }).reason, 'not-launchd',
    'restart chain: without launchd\'s environment it stops before git');

  rmSync(repo, { recursive: true, force: true });
  eq(uncommittedRuntimeFiles(resolve(tmpdir(), `no-such-${process.pid}`)), null, 'restart: a git that cannot answer gives null');
}

// ── bootstrap-plan.ts: `wahss init` ──
// The skeleton is parsed to the four basic columns without cards. createPlanFile never
// overwrites an existing file, a dangling symlink included, and creates no folder.
import { bootstrapPlanText, createPlanFile } from './bootstrap-plan.ts';
import { symlinkSync, lstatSync } from 'node:fs';
{
  const text = bootstrapPlanText('New Project');
  const p = parsePlan(text);
  eq(p.columns.map(c => [c.id, c.cards.length]), [['backlog', 0], ['doing', 0], ['review', 0], ['done', 0]],
    'bootstrap: the skeleton gives the four basic columns without cards');
  const noChange = p.columns.map(c => ({ id: c.id, cards: c.cards.map(k => ({ id: k.id })) }));
  eq(serializePlan(p, noChange) === text, true, 'bootstrap: the skeleton makes a byte-exact round trip');
  eq(text.split('\n')[0], '# New Project – Plan', 'bootstrap: the H1 carries the project\'s name');
  // Written out as a literal: otherwise the file would only be compared with what the function
  // says.
  eq(bootstrapPlanText('X'),
    '# X – Plan\n\n## Backlog\n\n## Doing\n\n## Review\n\n## Done\n',
    'bootstrap: the skeleton is word for word the plain form without separators');

  const dir = resolve(tmpdir(), `bootstrap-test-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const plan = resolve(dir, 'PLAN.md');
  // A throw becomes a named FAIL instead of a crash that takes the rest of the suite with it.
  const create = (...args: Parameters<typeof createPlanFile>): any => {
    try { return createPlanFile(...args); } catch (e) { return { ok: false, status: `threw ${e.code || e.message}` }; }
  };

  eq(create(plan, 'New Project'), { ok: true, status: 201 }, 'bootstrap: a missing file is created');
  eq(readFileSync(plan, 'utf8'), text, 'bootstrap: the created file is exactly the skeleton');

  writeFileSync(plan, '# New Project – Plan\n\nwith content that must not be touched\n');
  const before = readFileSync(plan, 'utf8');
  const again = create(plan, 'New Project');
  eq([again.ok, again.status], [false, 409], 'bootstrap: an existing file gives 409');
  truthy(String(again.error).includes(plan), 'bootstrap: the 409 names the file that exists');
  eq(readFileSync(plan, 'utf8'), before, 'bootstrap: an existing file is byte-identical afterwards');

  // A dangling symlink: existsSync says the file is missing, but 'wx' refuses to follow the
  // link. Without that flag the file would be created where it points.
  const linkTarget = resolve(dir, 'someone-elsewhere.md');
  const linkDir = resolve(dir, 'linked');
  mkdirSync(linkDir);
  symlinkSync(linkTarget, resolve(linkDir, 'PLAN.md'));
  const link = create(resolve(linkDir, 'PLAN.md'), 'New Project');
  eq([link.ok, link.status], [false, 409], 'bootstrap: a dangling symlink gives 409');
  eq(existsSync(linkTarget), false, 'bootstrap: the link\'s target is not created');
  eq(lstatSync(resolve(linkDir, 'PLAN.md')).isSymbolicLink(), true, 'bootstrap: the link itself is untouched');

  const withoutFolder = resolve(dir, 'no-such', 'PLAN.md');
  eq(create(withoutFolder, 'New Project').status, 404, 'bootstrap: a missing project folder gives 404');
  eq(existsSync(resolve(dir, 'no-such')), false, 'bootstrap: no folder is created');
  writeFileSync(resolve(dir, 'is-a-file'), 'x');
  eq(create(resolve(dir, 'is-a-file', 'PLAN.md'), 'New Project').status, 404,
    'bootstrap: a file where the project folder should be gives 404');

  const wrongName = resolve(dir, 'NOTES.md');
  eq(create(wrongName, 'New Project').status, 409, 'bootstrap: a path that does not end in PLAN.md is refused');
  eq(existsSync(wrongName), false, 'bootstrap: nothing is written when the path is not a PLAN.md');

  const multiLine = resolve(dir, 'multiline');
  mkdirSync(multiLine);
  eq(create(resolve(multiLine, 'PLAN.md'), 'Two\nlines').status, 400, 'bootstrap: a name with a line break is refused');
  eq(existsSync(resolve(multiLine, 'PLAN.md')), false, 'bootstrap: nothing is written for a name with a line break');
  // A lone CR is no line break to the parser, so such a name is not refused.
  const crDir = resolve(dir, 'cr');
  mkdirSync(crDir);
  eq(create(resolve(crDir, 'PLAN.md'), 'a\rb').status, 201, 'bootstrap: a name with a lone CR is not refused');
  eq(parsePlan(readFileSync(resolve(crDir, 'PLAN.md'), 'utf8')).columns.map(c => c.cards.length), [0, 0, 0, 0],
    'bootstrap: a name with a lone CR still gives four empty columns');

  rmSync(dir, { recursive: true, force: true });
}

// ── csrf.ts ──
// The types a browser may send without a preflight, or no type at all, are all refused. JSON
// goes through, with or without parameters and in any case.
import { isJsonContentType } from './csrf.ts';
{
  for (const ct of ['application/json', 'application/json; charset=utf-8', 'Application/JSON', ' application/json ']) {
    eq(isJsonContentType(ct), true, `csrf: ${JSON.stringify(ct)} counts as JSON`);
  }
  for (const ct of [undefined, '', 'text/plain', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded',
    'multipart/form-data; boundary=x', 'text/plain; application/json', 'application/json-patch+json']) {
    eq(isJsonContentType(ct), false, `csrf: ${JSON.stringify(ct)} does not count as JSON`);
  }
}

// ── host-guard.ts: DNS rebinding ──
// Loopback and tailnet names are accepted with any port. Whatever a hostile page can have as
// Host is refused: its own name, or something a careless parser reads as localhost.
import { isAllowedHost } from './host-guard.ts';
{
  for (const h of ['127.0.0.1:5004', 'localhost:5004', 'LOCALHOST:5004', '127.0.0.1', 'localhost:3000', '[::1]:5004',
    'host.example.ts.net', 'host.example.ts.net:443']) {
    eq(isAllowedHost(h), true, `host-guard: ${JSON.stringify(h)} is accepted`);
  }
  for (const h of [undefined, '', 'attacker.example:5004', '127.0.0.1.attacker.example', 'attacker.ts.net.evil.example',
    'evil-ts.net', 'ts.net', '.ts.net', 'localhost.', 'foo.localhost:5004', 'evil.example@localhost:5004',
    'localhost:5004#x', 'localhost:5004/x', ' 127.0.0.1']) {
    eq(isAllowedHost(h), false, `host-guard: ${JSON.stringify(h)} is refused`);
  }
}

// ── mergeWriteResponse: a write must not turn off the stale warning ──
// Only GET /api/board carries `server`. The client keeps the one it has when a write response
// replaces the board, or the warning disappears at every drag.
{
  const prev = { mtime: 1, columns: [], server: { stale: true, bootedAtMs: 42 } };

  const writeResp = { mtime: 2, columns: [{ id: 'doing', cards: [] }] };
  const merged = mergeWriteResponse(prev, writeResp);
  eq(merged.server, prev.server, 'mergeWriteResponse: server is kept when the write response lacks it');
  eq(merged.mtime, 2, 'mergeWriteResponse: other fields come from the write response');

  const freshResp = { mtime: 3, columns: [], server: { stale: false, bootedAtMs: 99 } };
  eq(mergeWriteResponse(prev, freshResp).server, freshResp.server,
    'mergeWriteResponse: a response with its own server field wins (the fresh value)');

  eq(mergeWriteResponse(null, writeResp).server, undefined,
    'mergeWriteResponse: without prev and without a server field, server is undefined');
  eq(mergeWriteResponse(undefined, freshResp).server, freshResp.server,
    'mergeWriteResponse: without prev but with a server field, the response\'s server is kept');

  // `repair` is kept the same way: only GET carries it.
  const prevR = { ...prev, repair: { idIssues: 3 } };
  eq(mergeWriteResponse(prevR, writeResp).repair, { idIssues: 3 },
    'mergeWriteResponse: repair is kept when the write response lacks it');
  eq(mergeWriteResponse(prevR, { ...freshResp, repair: { idIssues: 0 } }).repair, { idIssues: 0 },
    'mergeWriteResponse: a response with its own repair field wins');
}

// ── The archive view: a search must not lose a hit ──
// Shortening to two lines is pure CSS; the search runs on the full stripped text. `strip` is
// injected, here as the identity, since the real one needs a DOM.
{
  const strip = (s) => s; // already plain text in this test
  // The search word is far into the body, past the lines that are cut away.
  const tail = 'x'.repeat(300) + ' NEEDLEINHAYSTACK end';
  const months = [
    { heading: '2026-09', cards: [
      { title: 'Card A', body: 'card body' },
      { title: 'Card B', body: tail },
    ] },
    { heading: '2026-08', cards: [
      { title: 'NEEDLEINHAYSTACK in the title', body: 'other text' },
    ] },
  ];

  const hit = filterArchive(months, 'needleinhaystack', strip);
  const hitCards = hit.flatMap(m => m.cards.map(c => c.title));
  eq(hitCards.sort(), ['Card B', 'NEEDLEINHAYSTACK in the title'],
    'filterArchive: finds a hit in the cut-away part of the body and in the title');

  eq(filterArchive(months, '', strip).length, 2,
    'filterArchive: an empty search gives every month unchanged');
  eq(filterArchive(months, 'nosuch', strip).length, 0,
    'filterArchive: no hit gives no months');

  // Paging: limited to `limit` without a search, everything with one.
  const many = [{ heading: '2026-09', cards: Array.from({ length: 30 }, (_, i) => ({ title: `K${i}`, body: 'b' })) }];
  const paged = paginateArchive(many, 20, false);
  eq(paged.reduce((s, m) => s + m.cards.length, 0), 20,
    'paginateArchive: limited without a search (20 of 30)');
  const searched = paginateArchive(many, 20, true);
  eq(searched.reduce((s, m) => s + m.cards.length, 0), 30,
    'paginateArchive: with a search every hit is shown (paging hides none)');
}

// ── board-hints: the hints after a write ──
// Run on the parser's columns, the shape the API sends. The expected values come from the
// definitions, not from what the function happens to return.
{
  const plan = [
    '# Test',
    '',
    '## 📋 Backlog',
    '',
    '### The coffee timer does not ring after a restart',
    'Touches <code>recipes/timer.yaml</code>.',
    '- **Added:** 2026-10-01',
    '',
    '### Album pages do not turn after a restart',
    'Only some of the pages.',
    '- **Added:** 2026-10-02',
    '',
    '### Photo frames need dusting',
    'Nothing in common.',
    '- **Added:** 2026-10-03',
    '',
    '### Empty heading',
    '',
    '### Heading with note',
    '<!-- Code does not touch them unless asked -->',
    '',
    '### Heading with item',
    '- a rule',
    '',
    '### Heading with card',
    '',
    '### Slideshow runs far too long',
    'Slow.',
    '- **Added:** 2026-10-04',
    '',
    // Filler: the weight measures how rare a word is, and on a board with five cards nothing
    // is rare.
    ...['alfa', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliett']
      .flatMap(w => [`### Filler ${w}the card`, 'Text.', '- **Added:** 2026-10-05', '']),
    '## ✅ Done',
    '',
    '### The coffee timer does not ring after a restart, old',
    'Finished.',
    '- **Added:** 2026-09-01',
    '',
  ].join('\n');
  const { columns } = parsePlan(plan);
  const byTitle = t => columns.flatMap(c => c.cards).find(c => c.title === t);
  const newCard = { id: 'new', title: 'The coffee timer is silent after a restart', description: '' };

  const hits = relatedCards(columns, newCard, { minScore: 0, minShared: 1 }).map(h => h.title);
  eq(hits.includes('The coffee timer does not ring after a restart'), true,
    'relatedCards: cards that share words in the title give a hit');
  eq(hits.includes('Photo frames need dusting'), false,
    'relatedCards: cards without a shared word give no hit');
  eq(hits.some(t => t.endsWith('old')), false,
    'relatedCards: Done does not count as open');
  eq(hits.some(t => t.startsWith('Heading') || t === 'Empty heading'), false,
    'relatedCards: headings are not candidates');
  const itself = byTitle('Album pages do not turn after a restart');
  eq(relatedCards(columns, itself, { minScore: 0, minShared: 1 }).some(h => h.id === itself.id), false,
    'relatedCards: the card itself is no hit');

  // A shared path is enough by itself, also below minShared.
  const path = { id: 'x', title: 'Something else entirely', description: 'See <code>recipes/timer.yaml</code>' };
  eq(relatedCards(columns, path, { minScore: 0, minShared: 5 }).map(h => h.title),
    ['The coffee timer does not ring after a restart'],
    'relatedCards: a shared path in <code> is enough despite minShared');
  const oneWord = { id: 'y', title: 'Slides', description: '' };
  eq(relatedCards(columns, { ...oneWord, title: 'Slideshow' }, { minScore: 0, minShared: 2 }), [],
    'relatedCards: one shared word below minShared gives no hit');
  eq(relatedCards(columns, newCard, { minScore: 99, minShared: 1 }), [],
    'relatedCards: below minScore gives no hit');
  eq(relatedCards(columns, newCard, { minScore: 0, minShared: 1, max: 1 }).length, 1,
    'relatedCards: max limits the number of hits');
  // The default thresholds give a hit in the obvious case.
  eq(relatedCards(columns, newCard).map(h => h.title).includes('The coffee timer does not ring after a restart'), true,
    'relatedCards: the default thresholds let two rare shared words through');
  eq(relatedCards([], newCard), [], 'relatedCards: an empty board gives nothing');

  const empty = emptySections(columns).map(h => h.title);
  eq(empty, ['Empty heading'],
    'emptySections: only the heading without cards and without content of its own (a comment or bullet counts as content)');
  // An Id line is the heading's identity, not content.
  {
    const idPlan = ['# P', '', '## 📋 Backlog', '',
      '### Empty with id', '- **Id:** h:empty-with-id', '',
      '### Note with id', '<!-- rule -->', '- **Id:** h:note', '',
      '### Next', '- **Id:** h:next', '', '### Card', 'text', '- **Id:** k', '',
      '## ✅ Done', ''].join('\n');
    eq(emptySections(parsePlan(idPlan).columns).map(h => h.title), ['Empty with id'],
      'emptySections: a heading with only an Id line is empty, one with a note is not');
  }
  // Normalised by log n, so a pair weighs about the same on a small and a large board. Without
  // it a small board never reaches the threshold.
  const pairsOf = count => {
    const cols = [{ id: 'backlog', cards: [
      { id: 'a', title: 'Coffee timer restart', description: '', isHeader: false },
      ...Array.from({ length: count }, (_, i) => ({ id: `f${i}`, title: `Filler ${'x'.repeat(4)}${i}`, description: '', isHeader: false })),
    ] }];
    return relatedCards(cols, { id: 'q', title: 'Coffee timer restart', description: '' }, { minScore: 0, minShared: 1 })[0].score;
  };
  const ratio = pairsOf(200) / pairsOf(10);
  eq(ratio < 1.3, true, `relatedCards: the score hardly depends on the board's size (ratio 200/10 cards: ${ratio.toFixed(2)})`);
  eq(cardTokens({ title: 'Headings', description: '' }).has('w:headin'), true,
    'cardTokens: an inflected form shares its stem with the base form');
}

// ── emptiedSections: only headings that the write emptied ──
// Before and after are two plan texts through the parser. "Empty before and after" is the case
// that tells this from emptySections(after).
{
  const plan = (...lines) => parsePlan(['# P', '', '## Backlog', '', ...lines, '## Done', ''].join('\n')).columns;
  const card = (t) => [`### ${t}`, 'text', `- **Id:** ${t.toLowerCase().replace(/\s+/g, '-')}`, ''];
  const heading = (t, ...content) => [`### ${t}`, ...content, `- **Id:** h:${t.toLowerCase().replace(/\s+/g, '-')}`, ''];
  const titles = (before, after) => emptiedSections(before, after).map(h => h.title);

  // The last card leaves A, but Empty was already empty.
  const before = plan(...heading('Empty'), ...heading('A'), ...card('K1'), ...heading('End'));
  const after = plan(...heading('Empty'), ...heading('A'), ...heading('End'), ...card('K1'));
  eq(titles(before, after), ['A'], 'emptiedSections: the last card out gives the heading, but not one that was empty before');
  eq(titles(plan(...heading('Empty'), ...heading('End'), ...card('K1')), plan(...heading('Empty'), ...heading('End'), ...card('K1'))), [],
    'emptiedSections: a new write does not mention a heading that was already empty (warns once)');
  eq(titles(plan(...heading('End'), ...card('K1')), plan(...heading('End'), ...card('K1'), ...heading('New'))), [],
    'emptiedSections: a heading that was not there before is not included');
  eq(titles(plan(...heading('A'), ...card('K1'), ...card('K2')), plan(...heading('A'), ...card('K2'))), [],
    'emptiedSections: one of two cards out gives nothing');
  eq(titles(plan(...heading('A'), ...card('K1')), plan(...card('K1'))), [],
    'emptiedSections: a deleted heading gives nothing');
  eq(titles(plan(...heading('Not', '<!-- note -->'), ...heading('End'), ...card('K1')),
    plan(...heading('Not', '<!-- note -->'), ...heading('End'), ...card('K1'))), [],
    'emptiedSections: a heading with content of its own is not empty, before or after');
  // A heading moved alone to the end: its cards stay under the heading above.
  eq(titles(plan(...heading('A'), ...card('K1'), ...heading('B'), ...card('K2')),
    plan(...heading('A'), ...card('K1'), ...card('K2'), ...heading('B'))), ['B'],
    'emptiedSections: a heading moved alone to the end becomes empty');
  eq(emptiedSections(before, after)[0], { id: 'h:a', title: 'A', column: 'backlog' },
    'emptiedSections: the entry has id, title and column');
}

// ── The layout of the move menu (src/lib/sectionMoveLayout.ts) ──
// One group per writable column with its places, and `menuStep`, which decides if step 1 moves
// right away or opens step 2. The places must be the destinations, not a definition of their
// own; the only rule here is the column without headings.
import { buildSectionMoveLayout, menuStep, sectionSlotLabel } from '../src/lib/sectionMoveLayout.ts';
{
  const k = (id, extra = {}) => ({ id, title: id, isHeader: false, ...extra });
  const h = (id) => ({ id: `h:${id}`, title: id, isHeader: true });
  const cols = [
    { id: 'backlog', name: 'Backlog', writable: true, cards: [k('l1'), k('l2'), h('X'), k('x1'), k('x2'), h('Y'), k('y1')] },
    { id: 'doing', name: 'Doing', writable: true, cards: [k('d1'), h('Z')] },
    { id: 'done', name: 'Done', writable: false, cards: [k('dn')] },
    { id: 'later', name: 'Later', writable: true, cards: [] },
    { id: 'review', name: 'Review', writable: true, cards: [k('r1'), k('r2')] },
  ];
  const kinds = (g) => g.slots.map(s => s.labelKind);

  const lay = buildSectionMoveLayout(cols, 'h:X');
  eq(lay.map(g => g.columnId), ['backlog', 'doing', 'later', 'review'], 'sectionMoveLayout: only writable columns, in column order');
  eq(lay.map(g => g.isSource), [true, false, false, false], 'sectionMoveLayout: the source column is marked');
  // Backlog, the source: without X it is [l1 l2 Y y1], and the section's own place (index 2)
  // is left out.
  eq(kinds(lay[0]), ['first', 'last'], 'sectionMoveLayout: source column, its own place is missing');
  eq(lay[0].slots[0].adopts, 2, 'sectionMoveLayout: Top carries the number of loose cards it takes along');
  eq(menuStep(lay[0]), 'choose', 'menuStep: loose cards and headings → step 2');
  // Doing: [d1 Z] → first (takes 1), beforeFirst, last
  eq(kinds(lay[1]), ['first', 'beforeFirst', 'last'], 'sectionMoveLayout: another column with a heading, every place');
  eq(lay[1].slots[1].insertBeforeId, 'h:Z', 'sectionMoveLayout: beforeFirst points to the first heading');
  // Later is empty: one place, nothing taken along, so one tap.
  eq(kinds(lay[2]), ['first'], 'sectionMoveLayout: an empty column has only Top');
  eq(menuStep(lay[2]), 'direct', 'menuStep: an empty column moves with one tap');
  // Review has only loose cards: last, one tap. Step 2 is only for a target with sections.
  eq(kinds(lay[3]), ['last'], 'sectionMoveLayout: a column without headings, only Last');
  eq(menuStep(lay[3]), 'direct', 'menuStep: a column without headings moves with one tap');

  // Where nothing is reduced, the places are exactly the destinations.
  const destinations = computeSectionMoveDestinations(cols, 'h:X');
  eq([lay[0], lay[1], lay[2]].flatMap(g => g.slots),
    destinations.filter(d => ['backlog', 'doing', 'later'].includes(d.columnId)),
    'sectionMoveLayout: the places are computeSectionMoveDestinations, in the same order');

  // The source column has only loose cards and the section last: Last does nothing and Top
  // takes the loose cards over, so step 2, never one tap.
  const looseAndSection = buildSectionMoveLayout([{ id: 'backlog', name: 'Backlog', writable: true, cards: [k('a'), k('b'), h('S'), k('s1')] }], 'h:S');
  eq(kinds(looseAndSection[0]), ['first'], 'sectionMoveLayout: source last among loose cards, only Top left');
  eq(menuStep(looseAndSection[0]), 'choose', 'menuStep: a place that takes over loose cards goes through step 2');
  const alone = buildSectionMoveLayout([{ id: 'backlog', name: 'Backlog', writable: true, cards: [h('S'), k('s1')] }], 'h:S');
  eq(alone[0].slots, [], 'sectionMoveLayout: a source column with only the section has no places');
  eq(menuStep(alone[0]), 'disabled', 'menuStep: no places → a disabled row');
  // Source [A a1, S (moving)]: Last does nothing, Top takes nothing along, so one tap.
  const afterHeading = buildSectionMoveLayout([{ id: 'backlog', name: 'Backlog', writable: true, cards: [h('A'), k('a1'), h('S')] }], 'h:S');
  eq(kinds(afterHeading[0]), ['first'], 'sectionMoveLayout: source last after a heading, only Top');
  eq(menuStep(afterHeading[0]), 'direct', 'menuStep: Top without loose cards moves with one tap');
  const first = buildSectionMoveLayout([{ id: 'backlog', name: 'Backlog', writable: true, cards: [h('A'), k('a1'), h('B')] }], 'h:A');
  eq(kinds(first[0]), ['last'], 'sectionMoveLayout: source first, Top is missing and Last is left');

  eq(buildSectionMoveLayout(cols, 'no-such'), [], 'sectionMoveLayout: an unknown heading gives an empty layout');
  eq(buildSectionMoveLayout(null, 'h:X'), [], 'sectionMoveLayout: a missing board gives an empty layout');

  // The labels in step 2.
  eq(sectionSlotLabel(lay[0].slots[0]), 'Överst – tar med 2 lösa kort', 'sectionSlotLabel: Top that takes over loose cards says so');
  eq(sectionSlotLabel({ labelKind: 'first', adopts: 1 }), 'Överst – tar med 1 löst kort', 'sectionSlotLabel: singular');
  eq(sectionSlotLabel(lay[2].slots[0]), 'Överst', 'sectionSlotLabel: Top without loose cards');
  eq(sectionSlotLabel(lay[1].slots[1]), 'Före ”Z”', 'sectionSlotLabel: before the first heading');
  eq(sectionSlotLabel({ labelKind: 'after', insertBeforeTitle: 'Y' }), 'Efter ”Y”', 'sectionSlotLabel: after a section');
  eq(sectionSlotLabel(lay[1].slots[2]), 'Sist', 'sectionSlotLabel: last');
}

// ── Dragging a section (src/lib/sectionDrag.ts) ──
// The preview snaps to a section boundary, the view during the drag, and the drop. Computed
// over the whole board, the drop must keep every card id, since PUT /api/board rejects a
// layout with a card missing.
import { sectionDragSlot, dragDisplayColumns, dropDest, initialPreview } from '../src/lib/sectionDrag.ts';
{
  const k = (id) => ({ id, title: id, isHeader: false });
  const h = (id) => ({ id: `h:${id}`, title: id, isHeader: true });
  // [l1 l2 A a1 a2 B b1] → places 0 (takes over 2), 2 (before A), 5 (after A), 7 (last)
  const list = [k('l1'), k('l2'), h('A'), k('a1'), k('a2'), h('B'), k('b1')];
  const table = [[0, 0], [1, 2], [2, 2], [3, 2], [4, 5], [5, 5], [6, 5], [7, 7], [9, 7]];
  for (const [raw, expected] of table) {
    eq(sectionDragSlot(list, raw), expected, `sectionDragSlot: raw index ${raw} → place ${expected}`);
  }
  eq(sectionDragSlot([k('l1'), k('l2')], 1), 2, 'sectionDragSlot: among loose cards without headings → read, never Top, which would take them over');
  eq(sectionDragSlot([k('l1'), k('l2')], 0), 0, 'sectionDragSlot: the pointer at the top → Top');
  eq(sectionDragSlot([], 3), 0, 'sectionDragSlot: an empty column → the only place');
  eq(sectionDragSlot([h('A'), k('a1')], 1), 0, 'sectionDragSlot: Top without loose cards counts further down too');

  const cols = [
    { id: 'backlog', name: 'Backlog', writable: true, cards: [k('l1'), h('X'), k('x1'), k('x2'), h('Y'), k('y1')] },
    { id: 'doing', name: 'Doing', writable: true, cards: [h('D'), k('d1')] },
    { id: 'review', name: 'Review', writable: true, cards: [] },
  ];
  const all = (c) => c.flatMap(col => col.cards.map(x => x.id)).sort();
  const ids = (col) => col.cards.map(x => x.id);

  eq(initialPreview(cols, 'h:X'), { columnId: 'backlog', slotIndex: 1 }, 'initialPreview: the source column and the section\'s start');
  eq(initialPreview(cols, 'missing'), null, 'initialPreview: an unknown heading → null');

  // The view: the cards of X are gone, the heading is at the preview.
  const view = dragDisplayColumns(cols, 'h:X', { columnId: 'doing', slotIndex: 2 });
  eq(ids(view[0]), ['l1', 'h:Y', 'y1'], 'dragDisplayColumns: the source without the section');
  eq(ids(view[1]), ['h:D', 'd1', 'h:X'], 'dragDisplayColumns: the heading at the preview in the target, without its cards');
  eq(view[2], cols[2], 'dragDisplayColumns: an untouched column is the same object');
  const viewSource = dragDisplayColumns(cols, 'h:X', initialPreview(cols, 'h:X'));
  eq(ids(viewSource[0]), ['l1', 'h:X', 'h:Y', 'y1'], 'dragDisplayColumns: at the start the heading stays in its place');
  eq(dragDisplayColumns(cols, 'h:X', null), cols, 'dragDisplayColumns: without a preview → unchanged');

  // The drop: the destination and computeSectionMove over the whole board.
  const dest = dropDest(cols, 'h:X', { columnId: 'doing', slotIndex: 2 });
  eq(dest, { columnId: 'doing', insertBeforeId: null }, 'dropDest: last in Doing');
  const after = computeSectionMove(cols, 'h:X', dest);
  eq(all(after), all(cols), 'dropDest + computeSectionMove: exactly the same card ids before and after');
  eq(ids(after[1]), ['h:D', 'd1', 'h:X', 'x1', 'x2'], 'dropDest + computeSectionMove: the section with its cards last in Doing');
  eq(ids(after[0]), ['l1', 'h:Y', 'y1'], 'dropDest + computeSectionMove: gone from the source');

  const within = dropDest(cols, 'h:Y', { columnId: 'backlog', slotIndex: 1 });
  eq(within, { columnId: 'backlog', insertBeforeId: 'h:X' }, 'dropDest: within the column, before X');
  eq(all(computeSectionMove(cols, 'h:Y', within)), all(cols), 'dropDest within the column: the same card ids');
  eq(ids(computeSectionMove(cols, 'h:Y', within)[0]), ['l1', 'h:Y', 'y1', 'h:X', 'x1', 'x2'], 'dropDest within the column: Y before X');

  eq(dropDest(cols, 'h:X', initialPreview(cols, 'h:X')), null, 'dropDest: dropped on its own place → null, no write');
  eq(dropDest(cols, 'h:X', { columnId: 'doing', slotIndex: 1 }), null, 'dropDest: an index that is no section boundary → null');
  eq(dropDest(cols, 'h:X', { columnId: 'missing', slotIndex: 0 }), null, 'dropDest: an unknown column → null');
  eq(dropDest(cols, 'h:X', null), null, 'dropDest: without a preview → null');
  eq(dropDest(cols, 'h:X', { columnId: 'review', slotIndex: 0 }), { columnId: 'review', insertBeforeId: '__first__' }, 'dropDest: an empty column → top');
}

// ── Moving a card (src/lib/sectionMoveLayout.ts) ──
// The places Top, Under "X" and Last, and the position each gives PATCH: 0-based, in the
// target column without the card.
import { buildCardMoveLayout, cardMovePosition, cardSlotLabel } from '../src/lib/sectionMoveLayout.ts';
{
  const k = (id) => ({ id, title: id, isHeader: false });
  const h = (id) => ({ id: `h:${id}`, title: id, isHeader: true });
  const cols = [
    { id: 'backlog', name: 'Backlog', writable: true, cards: [k('l1'), k('x'), h('A'), k('a1'), h('B'), k('b1')] },
    { id: 'doing', name: 'Doing', writable: true, cards: [k('d1'), k('d2')] },
    { id: 'review', name: 'Review', writable: true, cards: [] },
    { id: 'done', name: 'Done', writable: false, cards: [k('dn')] },
  ];
  const lay = buildCardMoveLayout(cols, 'x');
  const kinds = (g) => g.slots.map(s => s.kind === 'under' ? `under:${s.headerTitle}` : s.kind);
  eq(lay.map(g => g.columnId), ['backlog', 'doing', 'review'], 'cardMoveLayout: only writable columns');
  eq(lay.map(g => g.isSource), [true, false, false], 'cardMoveLayout: the source column is marked');
  eq(kinds(lay[0]), ['top', 'under:A', 'under:B'], 'cardMoveLayout: Top and one Under per heading, no Last when the column has headings');
  eq(kinds(lay[1]), ['top', 'bottom'], 'cardMoveLayout: a column without headings, Top and Last');
  eq(kinds(lay[2]), ['top'], 'cardMoveLayout: an empty column, only Top');
  eq(menuStep(lay[2]), 'direct', 'cardMoveLayout: an empty column moves with one tap');
  eq(menuStep(lay[1]), 'choose', 'cardMoveLayout: Doing has two places → step 2');

  const topmost = buildCardMoveLayout(cols, 'l1');
  eq(kinds(topmost[0]), ['under:A', 'under:B'], 'cardMoveLayout: the card\'s own place is missing (Top)');
  eq(kinds(buildCardMoveLayout(cols, 'b1')[0]), ['top', 'under:A'], 'cardMoveLayout: last in the section, Under "B" is missing');
  const alone = buildCardMoveLayout([{ id: 'doing', name: 'Doing', writable: true, cards: [k('e')] }], 'e');
  eq(alone[0].slots, [], 'cardMoveLayout: a lone card, no places in its own column');
  eq(menuStep(alone[0]), 'disabled', 'cardMoveLayout: a lone card, a disabled row');
  eq(buildCardMoveLayout(cols, 'missing'), [], 'cardMoveLayout: an unknown card → an empty layout');

  // The position, in the list without the card.
  eq(cardMovePosition(cols, 'x', { columnId: 'doing', kind: 'top' }), 0, 'cardMovePosition: Top = 0');
  eq(cardMovePosition(cols, 'x', { columnId: 'doing', kind: 'bottom' }), 2, 'cardMovePosition: Last = the length');
  // Backlog without x: [l1 A a1 B b1]. Under A = before B = 3, Under B = last = 5.
  eq(cardMovePosition(cols, 'x', { columnId: 'backlog', kind: 'under', headerId: 'h:A' }), 3, 'cardMovePosition: Under "A" = before the next heading, without the card');
  eq(cardMovePosition(cols, 'x', { columnId: 'backlog', kind: 'under', headerId: 'h:B' }), 5, 'cardMovePosition: Under the last heading = last');
  eq(cardMovePosition(cols, 'l1', { columnId: 'backlog', kind: 'under', headerId: 'h:A' }), 3, 'cardMovePosition: a move within the column counts without the card');
  eq(cardMovePosition(cols, 'x', { columnId: 'backlog', kind: 'under', headerId: 'h:Gone' }), null, 'cardMovePosition: the heading is gone → null');
  eq(cardMovePosition(cols, 'x', { columnId: 'done', kind: 'top' }), null, 'cardMovePosition: a read-only column → null');
  eq(cardMovePosition(cols, 'x', { columnId: 'missing', kind: 'top' }), null, 'cardMovePosition: an unknown column → null');

  eq(cardSlotLabel({ kind: 'top' }), 'Överst', 'cardSlotLabel: Top');
  eq(cardSlotLabel({ kind: 'under', headerTitle: 'A' }), 'Under ”A”', 'cardSlotLabel: Under');
  eq(cardSlotLabel({ kind: 'bottom' }), 'Sist', 'cardSlotLabel: Last');
}

// ── Hidden columns that hold cards (src/lib/hiddenColumns.ts) ──
// Which hidden columns to show again. A heading counts as a card.
import { colsToUnhide, columnCardCount, columnHolds } from '../src/lib/hiddenColumns.ts';
import { tn as holdsTn } from '../src/lib/i18n.ts';
{
  const k = (id, extra = {}) => ({ id, title: id, isHeader: false, ...extra });
  const cols = [
    { id: 'backlog', cards: [k('a')] },
    { id: 'discovery', cards: [k('d1'), k('d2')] },
    { id: 'waiting', cards: [] },
    { id: 'later', cards: [{ id: 'h:r', title: 'Only a heading', isHeader: true }] },
  ];
  eq(colsToUnhide(cols, new Set(['discovery', 'waiting', 'later'])), ['discovery', 'later'],
    'colsToUnhide: hidden columns with cards are shown, an empty one stays hidden');
  eq(colsToUnhide(cols, new Set(['later'])), ['later'],
    'colsToUnhide: a column with only a heading counts as having cards');
  eq(colsToUnhide(cols, new Set(['waiting'])), [],
    'colsToUnhide: an empty hidden column is left alone');
  eq(colsToUnhide(cols, new Set(['discovery'])).length, 1,
    'colsToUnhide: only hidden columns are affected, not visible ones with cards (backlog)');
  eq(colsToUnhide(cols, new Set(['no-such'])), [],
    'colsToUnhide: a hidden id that is not on the board is left alone');
  eq(colsToUnhide(cols, new Set()), [], 'colsToUnhide: nothing hidden gives nothing to show');
  eq(colsToUnhide(null, new Set(['discovery'])), [], 'colsToUnhide: a missing board gives nothing');
  eq(columnCardCount(cols[1]), 2, 'columnCardCount: counts the column\'s cards');
  eq(columnCardCount({ id: 'x' }), 0, 'columnCardCount: a column without a list of cards has 0');

  const h = (id: string) => ({ id, title: id, isHeader: true });
  eq(columnHolds({ cards: [] }), null, 'columnHolds: an empty column holds nothing');
  eq(columnHolds({ cards: [h('h1'), k('a'), h('h2'), k('b')] })?.count, holdsTn('settings.cardCount', 2), 'columnHolds: headings are not counted as cards');
  eq(columnHolds({ cards: [h('h1'), k('a')] }), { count: holdsTn('settings.cardCount', 1), hint: holdsTn('settings.columnHasCards', 1) },
    'columnHolds: a card and a heading is told as one card');
  eq(columnHolds({ cards: [h('h1')] }), { count: holdsTn('settings.headerCount', 1), hint: holdsTn('settings.columnHasHeaders', 1) },
    'columnHolds: a column with only a heading says so, not 0 cards');
  eq(columnHolds({ cards: [h('h1'), h('h2')] })?.count, holdsTn('settings.headerCount', 2), 'columnHolds: several headings');
}


// ── PUT /api/board: the layout is checked before it is written ──
// serializePlan writes the cards in the order the layout gives and skips what it does not
// recognise, so a layout with an unknown column id or a missing card would remove cards from
// the file, and one with a card twice would double it. The CONTROLS run the same layouts
// through serializePlan to show the damage the guard stops.
import { checkBoardLayout } from './board-rules.ts';
import { serializePlan as serializePlanForLayout } from './parser.ts';
{
  const FILE = [
    '# P', '', '## Backlog', '',
    '### A', 'ta', '- **Id:** a:1', '',
    '### B', 'tb', '- **Id:** b:1', '',
    '## Doing', '',
    '### C', 'tc', '- **Id:** c:1', '',
    '## Waiting', '', '## Done', '',
  ].join('\n');
  const k = (id: string, ...card: string[]) => ({ id, cards: card.map(x => ({ id: x })) });
  const WHOLE_TEXT = [k('backlog', 'a:1', 'b:1'), k('doing', 'c:1'), k('waiting'), k('done')];
  const tryLock = (layout: unknown): any => checkBoardLayout(parsePlan(FILE).columns, layout);
  // What the file holds if the layout is written: titles per column, read by the parser.
  const written = (layout: any) => parsePlan(serializePlanForLayout(parsePlan(FILE), layout)).columns
    .map(c => `${c.id}[${c.cards.map(x => x.title).join(',')}]`).join(' ');
  const UNTOUCHED = 'backlog[A,B] doing[C] waiting[] done[]';
  // What the route would write: the checked layout, or the message if it was rejected.
  const afterTrial = (layout: unknown) => { const r = tryLock(layout); return r.ok ? written(r.layout) : `rejected: ${r.error}`; };

  eq(tryLock(WHOLE_TEXT), { ok: true, layout: WHOLE_TEXT }, 'layout: the whole board unchanged is accepted and returned as it is');
  const moved = [k('backlog', 'b:1'), k('doing', 'a:1', 'c:1'), k('waiting'), k('done')];
  eq(afterTrial(moved), 'backlog[B] doing[A,C] waiting[] done[]', 'layout: a move between columns is accepted');

  // Rejected: [name, layout, the id the error must point out, what the file becomes without
  // the guard]
  const isRejected: [string, unknown, string, string][] = [
    ['an unknown column id with a card', [k('backlog', 'b:1'), k('no-such', 'a:1'), k('doing', 'c:1'), k('waiting'), k('done')],
      'no-such', 'backlog[B] doing[C] waiting[] done[]'],
    ['an unknown column id without cards', [...WHOLE_TEXT, k('no-such')], 'no-such', UNTOUCHED],
    ['a card is missing', [k('backlog', 'a:1'), k('doing', 'c:1'), k('waiting'), k('done')], 'b:1', 'backlog[A] doing[C] waiting[] done[]'],
    ['a card twice in the same column', [k('backlog', 'a:1', 'a:1', 'b:1'), k('doing', 'c:1'), k('waiting'), k('done')],
      'a:1', 'backlog[A,A,B] doing[C] waiting[] done[]'],
    ['a card in two columns', [k('backlog', 'a:1', 'b:1'), k('doing', 'c:1', 'a:1'), k('waiting'), k('done')],
      'a:1', 'backlog[A,B] doing[C,A] waiting[] done[]'],
    ['the same column twice', [k('backlog', 'a:1'), k('backlog', 'b:1'), k('doing', 'c:1'), k('waiting'), k('done')],
      'backlog', 'backlog[A] doing[C] waiting[] done[]'],
    ['a card moved out of a column the layout leaves out', [k('backlog', 'a:1', 'b:1', 'c:1'), k('waiting'), k('done')],
      'c:1', 'backlog[A,B,C] doing[C] waiting[] done[]'],
    ['a card moved to a column the layout leaves out (it is nowhere)', [k('backlog', 'b:1'), k('waiting'), k('done')],
      'a:1', 'backlog[B] doing[C] waiting[] done[]'],
    ['the old and the new id for the same column', [...WHOLE_TEXT, k('pausat')], 'waiting', UNTOUCHED],
  ];
  for (const [name, layout, pointsTo, damage] of isRejected) {
    const r = tryLock(layout);
    eq([r.ok, typeof r.error === 'string' && r.error.includes(pointsTo)], [false, true],
      `layout: ${name} is rejected, and the error points out ${pointsTo} (${r.error})`);
    if (damage !== UNTOUCHED) truthy(written(layout) === damage && damage !== UNTOUCHED, `layout: CONTROL ${name}, without the guard the file becomes ${damage} (got ${written(layout)})`);
  }
  // A heading is a card in the layout and must not disappear either.
  {
    const withHeading = parsePlan(FILE.replace('### B', '### Heading\n- **Id:** h:r\n\n### B')).columns;
    truthy(withHeading[0].cards.some(c => c.id === 'h:r' && c.isHeader), 'layout: CONTROL the fixture has a heading');
    const r: any = checkBoardLayout(withHeading, WHOLE_TEXT);
    eq([r.ok, String(r.error).includes('h:r')], [false, true], `layout: a missing heading is rejected (${r.error})`);
  }
  {
    const r = tryLock([k('backlog', 'a:1', 'b:1', 'x:9'), k('doing', 'c:1'), k('waiting'), k('done')]);
    eq([r.ok, typeof r.error === 'string' && r.error.includes('x:9')], [false, true],
      `layout: a card id that is not in the file is rejected, and the error points it out (${r.error})`);
  }

  // Allowed, and must stay so: a column the layout does not mention is left alone, and an old
  // column id is an alias.
  const partly = [k('backlog', 'b:1', 'a:1')];
  eq(afterTrial(partly), 'backlog[B,A] doing[C] waiting[] done[]', 'layout: a column left out is left alone, no cards disappear');
  const alias = [k('backlog', 'b:1'), k('doing', 'c:1'), k('pausat', 'a:1'), k('done')];
  eq(afterTrial(alias), 'backlog[B] doing[C] waiting[A] done[]', 'layout: the old column id pausat is read as waiting');
  truthy(written(alias) === 'backlog[B] doing[C] waiting[] done[]', `layout: CONTROL without normalisation the card under the old id disappears (got ${written(alias)})`);

  // The wrong shape gives 400 with a message, not a TypeError from the handler.
  const wrongForm: [string, unknown][] = [
    ['not a list', { backlog: [] }], ['null as a column', [null]], ['a column without cards', [{ id: 'backlog' }]],
    ['a number as a column id', [{ id: 7, cards: [] }]], ['cards that is not a list', [{ id: 'backlog', cards: 'a:1' }]],
    ['a string as a card', [{ id: 'backlog', cards: ['a:1'] }]], ['a number as a card id', [{ id: 'backlog', cards: [{ id: 1 }] }]],
    ['null as a card', [{ id: 'backlog', cards: [null] }]],
  ];
  for (const [name, layout] of wrongForm) {
    let r: any;
    try { r = tryLock(layout); } catch (e) { r = { ok: true, error: `THROWN: ${e.message}` }; }
    eq([r.ok, typeof r.error], [false, 'string'], `layout: ${name} is rejected with an error, without throwing (${r.error})`);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);

// Stops a block that ends up after this line, where it is easy to append one. Its assertions
// would run but be counted after the total is printed, so a failure would look green with exit
// code 0.
const countedAtSummary = passed + failed;
process.on('exit', () => {
  if (passed + failed !== countedAtSummary) {
    console.log(
      `\nERROR  ${passed + failed - countedAtSummary} assertion(s) ran after the summary`
      + ' and were never counted. Move the block above the line that prints the total.',
    );
    process.exitCode = 1;
  }
});
if (failed) process.exit(1);

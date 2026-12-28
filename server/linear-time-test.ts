// The time for a text from a plan grows with its length and not with the square of it. A plan can
// come from somebody else, and one long line must not lock the server.
//
// Each case is one text in two lengths, the second four times the first. Linear time gives four
// times as much, quadratic sixteen. The limit is in between, and it is the best of several tries
// that counts, so a slow or busy computer does not matter.
import { archiveCards, searchCards } from '../bin/lib/search.ts';
import { begin, overlayCard } from '../src/lib/pendingSaves.ts';
import { addToArchive, hasMonth } from './archive-file.ts';
import { archiveSections } from './archive-prune.ts';
import { cardTokens, htmlToPlain } from './board-hints.ts';
import { parseArchiveHeadings } from './board-rules.ts';
import { setItemInRaw } from './card-raw.ts';
import { fenceMask } from './checklist-line.ts';
import { addColumn } from './column-ops.ts';
import { splitFieldLine } from './fields.ts';
import { findRejectableTags, findTitleTags, linksToText, replaceTags, sanitizeHtml } from './html-sanitize.ts';
import { parsePlan } from './parser.ts';
import { teamProblems } from './team.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const TIMES = 4, LIMIT = 9, TRIES = 6;
// Below this a time is mostly noise.
const NOISE_MS = 1;
const time = (f: () => unknown) => { const start = performance.now(); try { f(); } catch { /* refused */ } return performance.now() - start; };
function linear(label: string, length: number, use: (text: string) => unknown, make: (n: number) => string) {
  let small = Infinity, large = Infinity;
  // A short time on a busy computer can be noise in every try, so the text then grows. A time
  // that is quadratic stays so, and soon gets long.
  for (const size of [length, length * 3, length * 9]) {
    const short = make(size), long = make(size * TIMES);
    small = large = Infinity;
    for (let i = 0; i < TRIES && (i < 2 || large <= 500); i++) {
      small = Math.min(small, time(() => use(short)));
      large = Math.min(large, time(() => use(long)));
      if (large <= LIMIT * Math.max(small, NOISE_MS)) { passed++; return; }
    }
    if (large > 500) break;
  }
  failed++;
  console.log(`FAIL  ${label}: ${TIMES} times the text took ${(large / small).toFixed(1)} times as long (${small.toFixed(1)} and ${large.toFixed(1)} ms)`);
}
const fill = (part: string, before = '', after = '') => (n: number) => before + part.repeat(Math.ceil(n / part.length)) + after;
const card = (line: string) => parsePlan(`## Backlog\n### Card\n${line}\n`);

// ── Tags and marks ──
for (const [name, make] of [
  ['tags without an end', fill('<script ')], ['closing tags without an end', fill('</style ')], ['script without a closing tag', fill('<script>')],
  ['tags in quotes', fill('="<b "', '<b ')], ['tags in quotes, with an end that is in a quote', fill('="<b "', '<b ', '=">')],
  ['blocks in quotes, with an end', fill('="<div "', '<div ', '>')], ['blocks', fill('<div><br')],
  ['comments', fill('<!--')], ['doctypes', fill('<!doctype')], ['marks from Word', fill('<![if')],
  ['line breaks in the middle', fill('<br> ', 'x', 'x')],
] as const) {
  linear(`sanitizing, ${name}`, 20_000, sanitizeHtml, make);
  linear(`the check before a write, ${name}`, 20_000, findRejectableTags, make);
}
linear('a card', 20_000, card, fill('<script <script '));
linear('tags in a title', 20_000, findTitleTags, fill('="<b "', '<b '));
linear('links without an end', 20_000, linksToText, fill('<a '));
linear('links without a closing tag', 20_000, linksToText, fill('<a href=x>'));
linear('a link with a text of <', 8_000, linksToText, fill('<', '<a href="https://example.org">', '</a>'));
linear('the text without tags', 8_000, htmlToPlain, fill('<'));
linear('the search', 8_000, text => searchCards([{ project: 'P', columns: [{ id: 'a', cards: [{ title: 'T', description: text }] }] }], 'word'), fill('<'));

// ── Lines ──
// A line separator (U+2028) is a space to a regex, but does not match `.`.
const spaces = (before: string) => fill(' ', before, 'x\u2028x');
linear('a heading with spaces', 6_000, text => parsePlan(`## Backlog\n${text}\n`), spaces('### '));
linear('a field with spaces', 6_000, splitFieldLine, spaces('- **Type:** '));
linear('a field with the wrong mark, with spaces', 6_000, card, spaces('* **Type:** '));
linear('a heading in the archive with spaces', 6_000, parseArchiveHeadings, spaces('### '));
linear('a month in the archive with spaces', 6_000, parseArchiveHeadings, spaces('## '));
linear('a month to prune with spaces', 6_000, archiveSections, spaces('## 2030-01 '));
linear('a month in an ARCHIVE.md with spaces', 6_000, text => hasMonth(Buffer.from(text)), spaces('## 2030-01 '));
linear('the search, a heading in the archive with spaces', 6_000, archiveCards, spaces('### '));
linear('the search, a month in the archive with spaces', 6_000, archiveCards, spaces('## '));
linear('a person or an agent with spaces', 6_000, text => parsePlan(`${text}\n\n## Backlog\n`), spaces('- **Agent codex:** '));
linear('almost a person or an agent, with spaces', 6_000, teamProblems, spaces('- **Agent '));
linear('backticks', 8_000, text => fenceMask([text]), fill('`', '', 'x`'));

// ── Many lines ──
const numbered = (line: (i: number) => string) => (n: number) => Array.from({ length: Math.ceil(n / 30) }, (_, i) => line(i)).join('\n');
linear('many people and agents, and many cards', 60_000, parsePlan, n => `${numbered(i => `- **Agent a${i}:** Name ${i}`)(n)}\n\n## Backlog\n${numbered(i => `### Card\n- **Assigned:** Name ${i % 2 ? i : -i}`)(n)}\n`);
linear('many people and agents with the same id', 60_000, teamProblems, fill('- **Agent codex:** Codex\n'));
linear('the same item many times', 60_000, card, fill('- [ ] a\n'));
linear('many items between other lines', 40_000, card, fill('- [ ] a\nb\n', 'c\n'));
linear('an item among many', 160_000, text => setItemInRaw(`### Card\n${text}`, 'none', { done: true }), fill('- [ ] a\nb\n', 'c\n'));
linear('blank lines in a card that is archived', 8_000, text => addToArchive(null, 'P', text), fill('\n', '### Card\nx', 'x'));
linear('notes in the archive', 20_000, text => addToArchive(text, 'P', '### Card\n'), fill('(arkiverat utan åtgärd från ', '# P – Archive\n\n### '));
linear('blank lines above a new column', 8_000, text => addColumn(parsePlan(text), text, { name: 'Own' }), fill('\n', '## Backlog\nx', 'x\n\n## Done\n'));

// ── Hints and texts that wait ──
linear('code without an end', 20_000, text => cardTokens({ title: 'T', description: text }), fill('<code>'));
// A text on the board that waits for the server locks the items that have the same text.
begin('P', 'c', { item: { item: 'New' } });
const waiting = (texts: string[]) => overlayCard({ id: 'c', checklist: texts.map((text, i) => ({ key: String(i), text, done: false })) } as { id: string; checklist: { text: string; pending?: boolean; }[]; }, 'P').checklist;
linear('an item with a text of <', 8_000, text => waiting([text]), fill('&lt;a'));
linear('many items while a text waits', 20_000, text => waiting(text.split('\n')), fill('a\nb\n'));
eq(waiting(['a <b>b</b>', 'a <i>b</i>', '&lt;a', 'c']).map(i => i.pending === true), [true, true, false, false, true], 'items with the same text are locked, and the one that waits');
linear('a path with punctuation', 8_000, text => cardTokens({ title: 'T', description: text }), fill(')', '`x', 'x`'));

// ── What is found is the same as before ──
eq(replaceTags('a <b> c < d > e <f', '|'), 'a | c | e <f', 'the text without tags: a < without a > stays');
eq(sanitizeHtml('<b title="<i>">x</b> <b title="<i ">y</b>'), '&lt;b title="<em>">x</strong> <strong>y</strong>', 'a quoted value may have a < and not a >');
eq(sanitizeHtml(`<b title='<i '>x</b> <b title='"'>y</b> <b title="'">z</b>`), '<strong>x</strong> <strong>y</strong> <strong>z</strong>', 'the same with single quotes, and one kind of quote in the other');
eq(sanitizeHtml(`it's <b>bold</b> isn't <u x='>`), `it's <strong>bold</strong> isn't &lt;u x='>`, 'a quote that is not closed before the > makes no tag');
eq(sanitizeHtml('a<DIV class="x"> <br/> </div><p>b</p>`<p>`<p `x`>c'), 'a<br><br>b`&lt;p>`&lt;p `x`>c', 'empty blocks, and a block with code in its head');
eq(sanitizeHtml('x<div><br></p>y'), 'x<br><br>y', 'a block that is closed by another tag');
eq(sanitizeHtml('<br> a<br> <br>'), 'a', 'line breaks at the edges');
eq(sanitizeHtml('<SCRIPT x=\'>a</Script >b</script>c<!--x--><!DOCTYPE html><![if !vml]>d<![endif]>'), 'cd', 'marks and dangerous tags in any case');
eq(sanitizeHtml('<!-- `a` --> <script>`b`</script>'), '&lt;!-- `a` --> `b`', 'a mark or a block with code in it stays');
eq(linksToText('<a href="https://example.org">x</a ><a href="https://example.org/b"><b>y</b></A>'), 'x (https://example.org)<b>y</b> (https://example.org/b)', 'links');
eq(parseArchiveHeadings('##  \n###  x \n### y\u2028z\n## \u2028 a\n###\n### '), [{ type: 'section', text: '' }, { type: 'card', text: 'x' }, { type: 'section', text: 'a' }], 'headings in the archive with only spaces, and with a line separator');
eq(archiveCards('##  \n###  x \n### y\u2028z\n###  ').map(c => c.title), ['x', ''], 'the same in the search');
eq([...cardTokens({ title: '', description: '`a</code>/b` <code>c/d</code> <code>(e.ts),</code> `"f.ts")` <code>g/h' })], ['path:a</code>/b', 'path:c/d', 'path:e.ts', 'path:f.ts'], 'paths in code');
eq(addToArchive(null, 'P', '### Card\na\n---\n\n---  \n\n').endsWith('\n\n### Card\na\n---\n\n'), true, 'only the last line of the card is left out');
eq(addToArchive(null, 'P', '### Card\na ---\n').endsWith('\n\n### Card\na ---\n\n'), true, 'a --- in a line stays');

console.log(`\nlinear-time-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);

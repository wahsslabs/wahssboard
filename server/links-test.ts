// linksToText (server/html-sanitize.ts): an http(s) link becomes plain text before saving
// instead of disappearing (paste) or giving 400 (CLI, MCP). Plain node: `node
// server/links-test.ts`. mcp-test.ts tests the same on a real server.

import { linksToText, findRejectableTags, sanitizeHtml } from './html-sanitize.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  if (ok) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

eq(linksToText('See <a href="https://example.com/a">The article</a> here'), 'See The article (https://example.com/a) here', 'text and address');
eq(linksToText('<a href="https://x.example/page">https://x.example/page</a>'), 'https://x.example/page', 'text equal to the address gives only the address');
eq(linksToText('<a href="https://x.example/">  </a>'), 'https://x.example/', 'an empty text gives only the address');
eq(linksToText('<a href="http://x.example">X</a>'), 'X (http://x.example)', 'http is enough');
eq(linksToText('<a href="https://x.example/?a=1&amp;b=2">X</a>'), 'X (https://x.example/?a=1&amp;b=2)', '&amp; in the attribute is decoded and escaped again as text');
eq(linksToText('<a href="https://x.example/?a=1&b=2">X</a>'), 'X (https://x.example/?a=1&amp;b=2)', 'a raw & is escaped');
eq(linksToText("<A HREF='https://z.example' target=_blank><strong>Z</strong></A>"), '<strong>Z</strong> (https://z.example)', 'capitals, single quotes, other attributes; the formatting in the text stays');
eq(linksToText('<a href=https://y.example>Y</a>'), 'Y (https://y.example)', 'an attribute without quotes');
eq(linksToText('<a href="https://a.example">A</a> and <a href="https://b.example">B</a>'), 'A (https://a.example) and B (https://b.example)', 'two links in one body');
eq(linksToText('<meta charset="utf-8"><a href="https://example.com/a">Heading</a>'), '<meta charset="utf-8">Heading (https://example.com/a)', 'the form a browser puts on the clipboard');

// Left untouched, and still rejected afterwards.
for (const [html, label] of [
  ['<a href="javascript:alert(1)">x</a>', 'javascript:'],
  ['<a href="data:text/html,x">x</a>', 'data:'],
  ['<a href="mailto:a@b.example">x</a>', 'mailto:'],
  ['<a href="https://x.example/ y">x</a>', 'an address with a space'],
  ['<a name="anchor">x</a>', 'without href'],
  ['<a href="https://x.example">x', 'without an end tag'],
  ['<a data-href="https://x.example" href="javascript:alert(1)">t</a>', 'data-href is not href'],
]) {
  eq(linksToText(html), html, `${label}: untouched`);
  eq(findRejectableTags(linksToText(html)).some(f => f.tag === 'a'), true, `${label}: <a> is still rejected`);
}

// Tags in the link's text stay also when the text without tags is empty or the address: they
// must be seen and rejected, not thrown away.
for (const [html, tag, label] of [
  ['<a href="https://x.example"><img src=x onerror=alert(1)>https://x.example</a>', 'img', 'img in a link whose text is the address'],
  ['<a href="https://x.example"><img src=x></a>', 'img', 'img as the only content'],
  ['<a href="https://x.example"><script></script>https://x.example</a>', 'script', 'script in the link'],
  ['<a href="https://x.example"><!-- c -->https://x.example</a>', 'html-comment', 'a comment in the link'],
]) {
  eq(findRejectableTags(linksToText(html)).some(f => f.tag === tag), true, `${label}: ${tag} is rejected`);
}
eq(linksToText('<a href="https://x.example"><strong>https://x.example</strong></a>'), '<strong>https://x.example</strong> (https://x.example)', 'allowed formatting in the link\'s text stays, with the address');

// Text in backticks is documentation here too.
eq(linksToText('`<a href="https://x.example">doc</a>` and <a href="https://y.example">Y</a>'), '`<a href="https://x.example">doc</a>` and Y (https://y.example)', 'text in backticks is not touched');
eq(linksToText('No link & nothing else'), 'No link & nothing else', 'without <a> the text is untouched');

// The result is accepted, and sanitising does not change it.
const out = linksToText('See <a href="https://example.com/a?b=1&amp;c=2">The article</a>');
eq([findRejectableTags(out).length, sanitizeHtml(out)], [0, out], 'the result is accepted and not changed by sanitising');

console.log(`\nlinks-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);

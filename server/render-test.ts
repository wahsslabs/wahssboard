// The board shows the server's texts in the language of the interface: the warnings of a
// card, the error of a queued write and the error from api.ts. The translation itself is
// tested in i18n-test.ts, here that it is connected.
//
// The components are drawn to HTML with react-dom/server, without a browser. Node does not
// read JSX, so a loader translates .tsx with TypeScript. What it looks like is tested by
// tools/browser-e2e.
//
// Run by `npm run test:fast`.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getLanguage, setLanguage } from '../src/lib/i18n.ts';
import { failureReason } from '../src/lib/queueBanner.ts';
import { message } from './messages.ts';
import en from '../src/i18n/en.json' with { type: 'json' };
import sv from '../src/i18n/sv.json' with { type: 'json' };

registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) { passed++; return; }
  failed++;
  console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
}

const component = async (name: string) => (await import(new URL(`../src/components/${name}.tsx`, import.meta.url).href)).default;
const Card = await component('Card');
const QueueBanner = await component('QueueBanner');
const ColumnListView = await component('ColumnListView');
const MarkdownText = await component('MarkdownText');
const { patchCard } = await import('../src/lib/api.ts');

// A server that always answers with an error that has a code, in the form index.ts sends
// it.
const LOCKED = message('card-unknown', { id: 'k-1' });
const server = createServer((_req, res) => {
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(LOCKED));
});
await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
const realFetch = globalThis.fetch;
globalThis.fetch = ((url: string, opts?: RequestInit) => realFetch(new URL(url, base), opts)) as typeof fetch;

const before = getLanguage();
const WARNING = message('warn-id-empty');
const card = (isHeader: boolean) => ({
  id: 'k-1', title: 'T', description: '', markdown: null, isHeader, headingLevel: 3, comments: [], metadata: {},
  warnings: [WARNING.error], warningCodes: [{ code: WARNING.code }],
});
const entry = { queueId: 'q1', status: 'failed', writer: 'chat', finishedAt: 1, ops: [], error: LOCKED };
for (const [language, dict] of [['en', en], ['sv', sv]] as const) {
  setLanguage(language);
  const text = dict.serverText['card-unknown'].replace('{id}', 'k-1');
  const html = (s: string) => s.replace(/"/g, '&quot;');
  for (const isHeader of [false, true]) {
    const drawn = renderToStaticMarkup(createElement(Card, { card: card(isHeader), columnId: 'backlog' }));
    eq(drawn.includes(html(dict.serverText['warn-id-empty'])), true, `${language}: the warning on ${isHeader ? 'a heading' : 'a card'}`);
  }
  const banner = renderToStaticMarkup(createElement(QueueBanner, { queue: { failed: [entry] }, columns: [] }));
  eq(banner.includes(`title="${html(text)}"`), true, `${language}: the error of the queue in the title of the banner`);
  eq(failureReason(entry).includes(text), true, `${language}: the error of the queue in the text of the banner`);
  // The counter of the checklist: only on a card with items, on the card and in the list
  // view. A card with nothing else in the row under the title has no such row at all.
  const item = (done: boolean) => ({ key: 'k', text: 'a', done, depth: 0, row: null });
  const plain = { ...card(false), warnings: [], warningCodes: [] };
  for (const [checklist, count] of [[undefined, null], [[], null], [[item(true), item(false)], '1/2']] as const) {
    const title = dict.card.checklistTitle.replace('{done}', '1').replace('{total}', '2');
    const drawn = renderToStaticMarkup(createElement(Card, { card: { ...plain, checklist }, columnId: 'backlog' }));
    const row = renderToStaticMarkup(createElement(ColumnListView, { column: { id: 'backlog', name: 'Backlog', cards: [{ ...plain, checklist }] } }));
    for (const [where, markup] of [['card', drawn], ['list view', row]]) {
      eq([markup.includes('card-checklist'), markup.includes(`title="${title}"`), markup.includes('</svg> 1/2</span>')], Array(3).fill(count !== null), `${language}: the counter in the ${where}, ${count ?? 'no checklist'}`);
    }
    if (!count) eq(drawn.includes('mt-1.5'), false, `${language}: a card without a checklist has no empty row`);
  }
  const thrown: any = await patchCard('P', 'k-1', { title: 'x' }).then(() => null, (e: unknown) => e);
  eq([thrown?.message, thrown?.status], [text, 404], `${language}: the error from api.ts`);
}
// An item in a Markdown text whose write is on its way: the row is locked and its box off.
for (const pending of [true, false]) {
  const item = { key: 'k', text: '', done: false, depth: 0, row: 0, pending }; // without a text: safeHtml needs a browser
  const nothing = () => {};
  const drawn = renderToStaticMarkup(createElement(MarkdownText, { text: '- [ ] ', value: '', items: [item], editing: false, onStart: nothing, onCancel: nothing, onChange: nothing, onTick: nothing }));
  eq([/class="check-row[^"]* locked/.test(drawn), /<input[^>]* disabled/.test(drawn)], [pending, pending], `Markdown text: an item ${pending ? 'on its way is locked' : 'at rest is not locked'}`);
}
setLanguage(before);
globalThis.fetch = realFetch;
server.close();

console.log(`\nrender-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);

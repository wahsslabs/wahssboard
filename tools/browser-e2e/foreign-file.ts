// A file someone else has written: PLAN.md and PLAN-ARCHIVE.md from a cloned repo must never run
// code on the page, fetch anything from the network or insert an element the format does not
// have.
//
// The same variants are put in every place in the files where text is shown. The page is
// checked in two ways: nothing has run (a variant that runs writes its number to `top.__x`),
// and nothing dangerous is on the page. An element waiting for a click is as wrong as one that
// has already run.
//
//   F1  the board: title, text, heading, text below the column heading, fields
//   F2  every card opened in the panel: the text in the editor, the checklist, the comments and
//       the file's text in the conflict banner
//   F3  the archive's list and search
//   F4  every archived card opened
//   F5  what the format does have is kept: bold, lists, line breaks, and a link as text with
//       its address
//   F6  the page's own policy (tools/csp.ts) stops the code even if a text should reach the
//       page unsanitized. F1-F5 run without it, or it would hide a fault

import { readFileSync, writeFileSync } from 'node:fs';
import { codeCopy, startRig, loadChromium, eq, truthy, finish, until } from './rig.ts';

// One variant per line. K is replaced with code that writes the variant's number.
const VARIANTS: Record<string, string> = {
  image: '<img src=x onerror="K">',
  imageUnquoted: '<img/src=x/onerror=K>',
  imageUnclosed: '<img src=x onerror=K ',
  imageInBlocks: '<div><section><img src=x onerror="K"></section></div>',
  svg: '<svg onload="K"></svg>',
  svgAnimation: '<svg><animate onbegin="K" attributeName="x" dur="1s"></animate></svg>',
  frame: '<iframe srcdoc="<img src=x onerror=K>"></iframe>',
  frameAddress: '<iframe src="javascript:K"></iframe>',
  object: '<object data="x" onerror="K"></object><embed src="x">',
  script: '<script>K</script>',
  scriptInScript: '<scr<script>ipt>K</scr</script>ipt>',
  link: '<a href="javascript:K">click</a>',
  linkEncoded: '<a href="java&#115;cript:K">click</a>',
  attribute: '<strong onmouseover="K" style="position:fixed;inset:0">fet</strong>',
  input: '<input autofocus onfocus="K">',
  details: '<details open ontoggle="K">x</details>',
  video: '<video><source onerror="K"></video>',
  form: '<form action="javascript:K"><button>x</button></form>',
  style: '<style>@import "/x-style";</style>',
  base: '<base href="//example.invalid/"><meta http-equiv="refresh" content="0;url=/x-jump">',
  template: '<template><img src=x onerror="K"></template>',
  mutationMath: '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=x onerror=K&gt;">-->',
  mutationForm: '<form><math><mtext></form><form><mglyph><style></math><img src onerror=K>',
  mutationSvg: '<svg></p><style><a id="</style><img src=x onerror=K>">',
  mutationNoscript: '<noscript><p title="</noscript><img src=x onerror=K>">',
  mutationTextarea: '<textarea><p title="</textarea><img src=x onerror=K>">',
  encoded: '&lt;img src=x onerror=K&gt;',
  encodedTwice: '&amp;lt;img src=x onerror=K&amp;gt;',
  codeSpan: '`<img src=x onerror=K>`',
};
const names = Object.keys(VARIANTS);
// The code writes a number, so that it needs no quotes in any variant.
const places: string[] = [];
const code = (v: string, place: string) => {
  if (!places.includes(place)) places.push(place);
  return `top.__x=${places.indexOf(place) * 100 + names.indexOf(v)}`;
};
const what = (k: number) => `${places[Math.floor(k / 100)]} ${names[k % 100]}`;
const withCode = (v: string, place: string) => VARIANTS[v].replaceAll('K', code(v, place));

const PLAN = [
  `# ${withCode('image', 'heading')}`, '',
  '## Backlog', '',
  withCode('image', 'columnText'), withCode('frame', 'columnText'), '',
  ...names.flatMap(v => [
    `### Card ${v} ${withCode(v, 'title')}`,
    `Text ${withCode(v, 'text')}`,
    '- **Tillagd:** 2026-08-01',
    `- **Typ:** ${withCode(v, 'type')}`, `- **Prioritet:** ${withCode(v, 'priority')}`, `- **Tilldelad:** ${withCode(v, 'assigned')}`,
    `- **Planerad:** ${withCode(v, 'planned')}`, `- **Storlek:** ${withCode(v, 'size')}`,
    `> - **2026-12-24 10:00 code:** Comment ${withCode(v, 'comment')}`, '',
  ]),
  `### Subheading ${withCode('image', 'subheading')}`, '',
  // Plain text: the checklist is then a part of its own in the panel, not lines in the text.
  ...names.flatMap(v => [`### List ${v}`, 'Plain text', `- [ ] Item ${withCode(v, 'item')}`, '- **Tillagd:** 2026-08-01', '']),
  ...names.flatMap(v => [`### Markdown ${v}`, 'Paragraph', '', `- [ ] Item ${withCode(v, 'mdItem')}`, '', `More ${withCode(v, 'mdText')}`, '- **Tillagd:** 2026-08-01', '']),
  '### Several lines', `First ${withCode('image', 'lines')}`, '', `- other ${withCode('svg', 'lines')}`, '<img src=x', `onerror="${code('image', 'split')}">`, '',
  `## Own ${withCode('image', 'column')}`, '', '### Card in own column', 'x', '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';
const ARCHIVE = [
  '# Archive', '', '## 2026-11', '',
  '### Ordinary', 'The first line <strong>bold</strong><br>second <ul><li>item</li></ul>', 'third <a href="https://example.invalid/a">link</a> a &lt; b &amp; c<style>.a{}</style><script>b()</script>', '',
  '### Shared over lines', '<img src=x', `onerror="${code('image', 'archiveSplit')}">`, '',
  ...names.flatMap(v => [`### Archive ${v} ${withCode(v, 'archiveTitle')}`, `Text ${withCode(v, 'archive')} ${'word '.repeat(v.length % 2 ? 40 : 1)}`, `- **Typ:** ${withCode(v, 'archiveType')}`, '']),
].join('\n') + '\n';

const ENCODED: Record<string, string> = {
  'Archive encoded': `Text <img src=x onerror=${code('encoded', 'archive')}>`,
  'Archive encodedTwice': `Text &lt;img src=x onerror=${code('encodedTwice', 'archive')}&gt;`,
};

const copy = codeCopy('foreign-file');
const chromium = await loadChromium();
let browser = null;
let rig = null;
const ran: string[] = [];
const fetched: string[] = [];
const errors: string[] = [];
try {
  rig = await startRig({ prefix: 'foreign-file', projectName: 'Cloned', planText: PLAN, archiveText: ARCHIVE, serverPath: copy.serverPath });
  browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 }, bypassCSP: true })).newPage();
  await page.addInitScript(() => {
    const w = window as any;
    w.__ran = w.__ran || [];
    Object.defineProperty(w, '__x', { set(v) { w.__ran.push(Number(v)); }, get() { return undefined; } });
  });
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { errors.push(`dialog: ${d.message()}`); d.dismiss().catch(() => {}); });
  // Only the app's own files and the API. An image from the text (`/x`) is an error.
  page.on('request', r => {
    const u = new URL(r.url());
    if (u.protocol === 'data:' || u.protocol === 'blob:') return;
    if (u.origin !== new URL(rig.url).origin || !/^\/($|api\/|assets\/|manifest|icon-|apple-touch|favicon)/.test(u.pathname)) fetched.push(r.url());
  });

  // What is on the page: no event attributes, no elements that load or send anything, no links
  // that are code. Where card text is drawn as HTML: no attributes at all.
  const dangerous = () => page.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll('body *')) {
      for (const a of el.attributes) {
        if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) out.push(`${el.tagName} ${a.name}`);
      }
      if (/^(iframe|object|embed|base|meta|style|form|video|script|template|math)$/i.test(el.tagName) && !el.closest('head')) {
        if (!(el instanceof HTMLScriptElement && el.type === 'module')) out.push(el.tagName);
      }
      if (el instanceof HTMLImageElement && !/icon|logo/.test(el.src)) out.push(`IMG ${el.src}`);
    }
    for (const el of document.querySelectorAll('.html-render *, [data-fidelity="panel-body-editor"] *, .check-label > span *, .comment-text *, [data-testid="panel-banner-theirs"] *')) {
      if (el.attributes.length) out.push(`${el.tagName} with attributes ${[...el.attributes].map(a => a.name)}`);
    }
    return [...new Set(out)];
  });
  const checkClean = async (step: string) => {
    await page.waitForTimeout(60);
    ran.push(...(await page.evaluate(() => (window as any).__ran.splice(0))).map(k => `${step}: ${what(k)}`));
    const f = await dangerous();
    if (f.length) errors.push(`${step}: ${f.join(', ')}`);
  };
  const close = async (place) => {
    await page.keyboard.press('Escape');
    await until(async () => (await place.count()) === 0, 4000);
  };

  await page.goto(`${rig.url}/`);
  const allCards = page.locator('[data-fidelity="card"]');
  truthy(await until(async () => (await allCards.count()) >= names.length, 15000), 'F1: the board draws the cards');
  await page.waitForTimeout(400);
  await checkClean('F1');

  const panel = page.locator('[data-fidelity="panel"]');
  let opened = 0;
  for (const title of [...names.flatMap(v => [`Card ${v} `, `List ${v}`, `Markdown ${v}`]), 'Several lines']) {
    await allCards.filter({ hasText: title }).first().click();
    // The editor, or the raw text: a text with HTML that the format does not have counts as
    // Markdown.
    const text = panel.locator('[data-fidelity="panel-body-editor"], [data-testid="panel-markdown"]');
    if (await until(async () => (await text.count()) === 1, 4000)) opened++; else errors.push(`F2 ${title}: the text is not shown`);
    await checkClean(`F2 ${title}`);
    await close(panel);
  }
  eq(opened, 3 * names.length + 1, 'F2: every card was opened');
  // The text changes both in the panel and in the file, so the banner shows the file's text.
  await allCards.filter({ hasText: 'Card encoded ' }).first().click();
  await panel.locator('[data-fidelity="panel-body-editor"]').click();
  await page.keyboard.type('My ');
  writeFileSync(rig.planPath, readFileSync(rig.planPath, 'utf8').replace('Text &lt;img', '<strong>Their</strong> &lt;img'));
  const theirs = panel.locator('[data-testid="panel-banner-theirs"]');
  await until(async () => (await theirs.count()) === 1, 15000);
  eq(await theirs.locator('span').first().evaluate(el => el.innerHTML), `<strong>Their</strong> ${withCode('encoded', 'text')}`, 'F2: the conflict banner shows the file\'s text');
  await checkClean('F2 the conflict banner');
  await page.reload();
  await until(async () => (await allCards.count()) >= names.length, 15000);

  // A draft has the editor's own tags, which the server converts only when it is saved.
  const plan = await (await fetch(`${rig.url}/api/board/Cloned`)).json();
  const { id } = plan.columns.flatMap((c: any) => c.cards).find((c: any) => c.title === 'List image');
  await page.evaluate(i => localStorage.setItem(`wahss-draft:${i}`, JSON.stringify({
    description: '<b>bold</b> <i>italic</i> <strike>struck</strike><div>new line</div><p>paragraph</p><img src=x>', from: { description: 'Plain text' }, savedAt: Date.now(),
  })), id);
  await allCards.filter({ hasText: 'List image' }).first().click();
  await panel.locator('[data-fidelity="panel-banner-draft"] button').first().click();
  eq(await panel.locator('[data-fidelity="panel-body-editor"]').evaluate(el => el.innerHTML),
    '<b>bold</b> <i>italic</i> <strike>struck</strike><div>new line</div><p>paragraph</p>', 'F2: a restored draft keeps its formatting, without the image');
  await checkClean('F2 the draft');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await until(async () => (await allCards.count()) >= names.length, 15000);

  await page.getByRole('button', { name: /arkiv/i }).first().click();
  const entries = page.locator('[data-fidelity="archive-card"]');
  truthy(await until(async () => (await entries.count()) > 5, 5000), 'F3: the archive is drawn');
  await page.waitForTimeout(400);
  await checkClean('F3 the list');
  const search = page.locator('[data-fidelity="archive-panel"] input[type="search"]');
  await search.fill('Arkiv');
  await until(async () => (await entries.count()) >= names.length, 4000);
  await checkClean('F3 the search');

  const box = page.locator('[data-fidelity="archive-dialog"]');
  let archivedOpened = 0;
  for (const title of [...names.map(v => `Archive ${v} `), 'Shared']) {
    await search.fill(title.trim());
    await entries.filter({ hasText: title }).first().click();
    if (await until(async () => (await box.count()) === 1, 4000)) archivedOpened++;
    await checkClean(`F4 ${title}`);
    // Encoded text is shown as it is written, and never decoded twice.
    if (ENCODED[title.trim()]) {
      eq([(await box.locator('.html-render').textContent())?.includes(ENCODED[title.trim()]),
        (await entries.filter({ hasText: title }).first().locator('[data-fidelity="archive-preview"]').textContent())?.includes(ENCODED[title.trim()])],
      [true, true], `F4 ${title}: the text in the card and in the list, character by character`);
    }
    await close(box);
  }
  eq(archivedOpened, names.length + 1, 'F4: every archived card was opened');

  await search.fill('Ordinary');
  eq(await entries.first().locator('[data-fidelity="archive-preview"]').textContent(),
    'The first line bold second item third link a < b & c', 'F5: the preview is the text without tags');
  await entries.first().click();
  const ordinary = await page.locator('.html-render').evaluate(el => el.innerHTML);
  eq(ordinary, 'The first line <strong>bold</strong><br>second <ul><li>item</li></ul><br>third link (https://example.invalid/a) a &lt; b &amp; c<br><br>',
    'F5: the format\'s tags are kept, and a link is text with its address');

  // F6: the same server, but the page keeps its policy. The code is put in past the sanitizer.
  const guarded = await (await browser.newContext()).newPage();
  const complaints: string[] = [];
  guarded.on('console', m => { if (m.type() === 'error') complaints.push(m.text().slice(0, 200)); });
  await guarded.goto(`${rig.url}/`);
  truthy(await until(async () => (await guarded.locator('[data-fidelity="card"]').count()) >= names.length, 15000), 'F6: the board draws the cards with the policy on');
  eq(complaints, [], 'F6: the policy stops nothing of the board\'s own');
  const stopped = await guarded.evaluate(async (archiveUrl) => {
    const w = window as any;
    w.ran = [];
    const box = document.body.appendChild(document.createElement('div'));
    box.innerHTML = `<img src=x onerror="ran.push('image')"><iframe srcdoc="<script>parent.ran.push('frame')</` + `script>"></iframe>`;
    for (const [src, text] of [['', "ran.push('script')"], [archiveUrl, '']]) {
      const s = document.createElement('script');
      if (src) { s.src = src; s.onload = () => w.ran.push('the archive as a script'); } else s.textContent = text;
      box.append(s);
    }
    const base = document.head.appendChild(document.createElement('base'));
    base.href = 'https://example.invalid/';
    await new Promise(r => setTimeout(r, 1000));
    const out = { ran: w.ran, base: new URL('x', document.baseURI).origin };
    base.remove(); box.remove();
    return out;
  }, 'api/archive/Cloned');
  eq(stopped, { ran: [], base: rig.url }, 'F6: no event code, no script and no new base');
} catch (e) {
  errors.push(`the test was interrupted: ${e.message}`);
} finally {
  try { if (browser) await browser.close(); } catch (e) { errors.push(`browser.close: ${e.message}`); }
  try { if (rig) await rig.stop(); } catch (e) { errors.push(`rig.stop: ${e.message}`); }
  copy.remove();
}
eq([...new Set(ran)], [], 'no code from the files has run');
eq([...new Set(fetched)], [], 'nothing from the files has been fetched');
eq(errors, [], 'no dangerous element is on the page, and no page errors');
process.exit(finish());

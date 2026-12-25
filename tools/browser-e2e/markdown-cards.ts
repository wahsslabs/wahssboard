// Cards whose text is Markdown: paragraphs, checkboxes and code blocks. Every scenario runs on
// desktop and phone, in English and Swedish. The texts are compared with the language files, so
// no wording is repeated here.
//
// The panel shows the text as it is in the file, with the boxes in their places. "Edit the
// text" switches to a text field with the raw text, and a save writes only the changed lines.
// If the text turns into or out of Markdown in the file while the user has unsaved text, that
// is a conflict.
//
//   K1  the Markdown card: no editor, a click in a box changes exactly that item's line, and
//       editing the raw text changes exactly the edited line
//   K2  a changed title on the Markdown card changes exactly one line
//   K3  an ordinary card has the editor, and new text changes exactly the body's line
//   K4  an old draft on a card that has since become Markdown: restoring gives a conflict.
//       Taking the file's text throws the draft away and writes nothing
//   K5  the card becomes Markdown while the panel is open with unsaved text: the conflict shows
//       before any save, and "Keep mine" writes the user's text as the whole text
//   K6  the opposite: a Markdown card becomes an ordinary one while the panel is open
//   K7  the card is moved in the file meanwhile: the save lands in the card's new place,
//       without a banner
//   K8  the card is deleted from the file meanwhile: the panel stays and says so, the text can
//       be copied, Save is disabled, and nothing is written
//
// WAHSS_SCREENSHOTS=<folder> saves a screenshot per step.

/* global localStorage */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRig, loadChromium, eq, truthy, finish, until } from './rig.ts';
import en from '../../src/i18n/en.json' with { type: 'json' };
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (!existsSync(resolve(REPO, 'dist/index.html'))) {
  console.error('markdown-cards: dist/ is missing, run npm run build first');
  process.exit(1);
}
const copy = mkdtempSync(resolve(tmpdir(), 'wahss-markdown-cards-code-'));
for (const d of ['server', 'bin', 'dist', 'package.json']) cpSync(resolve(REPO, d), resolve(copy, d), { recursive: true });
symlinkSync(resolve(REPO, 'node_modules'), resolve(copy, 'node_modules'));

const SCREENSHOTS = process.env.WAHSS_SCREENSHOTS || '';
if (SCREENSHOTS) mkdirSync(SCREENSHOTS, { recursive: true });

const MARKDOWN = [
  'First *paragraph* with `Map<K,V>`.', '',
  '- [ ] one', '- [x] two', '  - nested', '',
  '```js', 'const x = a < b;', '```', '',
  '<!-- a note -->', '',
  'Last paragraph.',
];
const PLAN = [
  '# MarkdownCards', '', '## Backlog', '',
  '### Rich card', ...MARKDOWN, '- **Type:** Bug', '- **Value:** high', '- **Id:** rich-1', '',
  '### Plain card', 'One line of text.', '- **Type:** task', '- **Id:** plain-1', '',
  '### Draft card', 'Intro.', '', '- a list', '- **Id:** draft-1', '',
  '### Live card', 'Live line.', '- **Id:** live-1', '',
  '### Back card', 'Back intro.', '', '- back list', '- **Id:** back-1', '',
  '### Moved card', 'Moved line.', '- **Id:** moved-1', '',
  '### Gone card', 'Gone line.', '- **Id:** gone-1', '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n');

const PROJECT = 'MarkdownCards';
const panel = page => page.locator('[data-fidelity="panel"]');
const cardEl = (page, t) => page.locator('[data-fidelity="card"]', { hasText: t }).first();
const titleField = page => panel(page).locator('[data-fidelity="panel-field-input"]').first();
const save = page => page.locator('[data-fidelity="btn-primary"]').click();
const closed = page => until(async () => (await panel(page).count()) === 0, 10000);

const DEVICES = [
  { name: 'desktop', ctx: { viewport: { width: 1280, height: 800 } } },
  { name: 'phone', ctx: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
];
const LANGUAGES = [{ code: 'en', locale: 'en-US', texts: en }, { code: 'sv', locale: 'sv-SE', texts: sv }];

const chromium = await loadChromium();
let browser = null;
const rigs: { stop: () => Promise<void>; }[] = [];
try {
  browser = await chromium.launch();
  for (const device of DEVICES) for (const language of LANGUAGES) {
    const what = `${device.name}/${language.code}`;
    // A file of its own per round, so that every scenario measures its change against a known
    // file.
    const rig = await startRig({ prefix: 'markdown-cards', projectName: PROJECT, planText: PLAN, serverPath: resolve(copy, 'server/index.ts') });
    rigs.push(rig);
    const lines = () => readFileSync(rig.planPath, 'utf8').split('\n');
    const changedLines = (a: string[], b: string[]) => (a.length === b.length ? a.map((r, i) => (r === b[i] ? -1 : i)).filter(i => i >= 0) : null);
    const screenshot = async (page, step: string) => { if (SCREENSHOTS) await page.screenshot({ path: resolve(SCREENSHOTS, `${device.name}-${language.code}-${step}.png`) }); };

    const errors: string[] = [];
    const ctx = await browser.newContext({ ...device.ctx, locale: language.locale });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(String(e)));
    // Questions (window.confirm) are counted, and answered yes unless told otherwise.
    const dialogs: string[] = [];
    const answer = { accept: true };
    page.on('dialog', d => { dialogs.push(d.message()); if (answer.accept) d.accept(); else d.dismiss(); answer.accept = true; });
    await page.goto(`${rig.url}/#project=${PROJECT}`);
    truthy(await until(async () => (await page.locator('[data-fidelity="card"]').count()) === 7, 15000), `${what}: the board draws the cards`);

    await cardEl(page, 'Rich card').click();
    await panel(page).waitFor({ state: 'visible', timeout: 5000 });
    const raw = panel(page).locator('[data-testid="panel-markdown"]');
    // The lines as they are, and the two items as boxes in their places: the characters `- [ ]
    // ` are the box itself.
    eq(await raw.evaluate(el => [...el.children].map(c => (c.classList.contains('check-row') ? `[${c.querySelector('input')!.checked ? 'x' : ' '}] ${c.textContent}` : c.textContent))),
      ['First *paragraph* with `Map<K,V>`.\n\n', '[ ] one', '[x] two', '  - nested\n\n```js\nconst x = a < b;\n```\n\n<!-- a note -->\n\nLast paragraph.'],
      `${what} K1: the panel shows the text as it is in the file, with the items as boxes`);
    eq(await panel(page).locator('[data-fidelity="panel-body-editor"]').count(), 0, `${what} K1: no editor for a Markdown card`);
    eq(await panel(page).locator('[data-testid="panel-checklist"]').count(), 0, `${what} K1: no separate checklist, the boxes are in the text`);
    eq(await raw.getAttribute('aria-label'), language.texts.panel.markdownLabel, `${what} K1: the text has a name for screen readers`);
    eq(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${what} K1: the page does not scroll sideways`);
    if (device.name === 'phone') {
      truthy(await raw.locator('.check-label').first().evaluate(el => el.getBoundingClientRect().height >= 44), `${what} K1: an item's target is at least 44 px on a phone`);
    }
    await screenshot(page, 'k1-markdown');
    const before1 = lines();
    await raw.locator('.check-row input').first().click();
    truthy(await until(() => lines().includes('- [x] one'), 5000), `${what} K1: the click is in the file`);
    eq(changedLines(before1, lines()), [before1.indexOf('- [ ] one')], `${what} K1: exactly the item's line changed`);
    truthy(await until(async () => raw.locator('.check-row input').first().isChecked(), 5000), `${what} K1: the box is checked`);
    eq(await panel(page).count(), 1, `${what} K1: the panel stays after the click`);
    await panel(page).locator('[data-testid="panel-markdown-edit"]').click();
    const fields = panel(page).locator('[data-testid="panel-markdown-field"]');
    eq(await fields.inputValue(), lines().slice(lines().indexOf('### Rich card') + 1, lines().indexOf('- **Type:** Bug')).join('\n'), `${what} K1: the text field has the raw text, with the click`);
    eq(await raw.count(), 0, `${what} K1: the reading view is gone while the text is edited`);
    truthy((await panel(page).innerText()).includes(language.texts.panel.ticksAfterSave), `${what} K1: the note about the boxes shows`);
    if (device.name === 'phone') eq(await fields.evaluate(el => getComputedStyle(el).fontSize), '16px', `${what} K1: the text field has 16 px text on a phone (or iOS zooms in)`);
    truthy(await fields.evaluate(el => el.scrollHeight <= el.clientHeight + 2), `${what} K1: the text field grows with the text and does not scroll on its own`);
    await screenshot(page, 'k1-edit');
    dialogs.length = 0;
    await panel(page).locator('[data-testid="panel-markdown-cancel"]').click();
    eq([dialogs.length, await raw.count()], [0, 1], `${what} K1: Cancel without a change goes back to the reading view without a question`);
    await panel(page).locator('[data-testid="panel-markdown-edit"]').click();
    await fields.fill((await fields.inputValue()).replace('Last paragraph.', 'Last paragraph, changed.'));
    answer.accept = false;
    await panel(page).locator('[data-testid="panel-markdown-cancel"]').click();
    eq([dialogs.length, await fields.count()], [1, 1], `${what} K1: Cancel with a change asks, and no keeps the text field`);
    const before1b = lines();
    await save(page);
    truthy(await closed(page), `${what} K1: the panel closes after the save`);
    truthy(await until(() => lines().includes('Last paragraph, changed.'), 5000), `${what} K1: the edited line is in the file`);
    eq(changedLines(before1b, lines()), [before1b.indexOf('Last paragraph.')], `${what} K1: exactly the edited line was written, the code block, the comment and the fields are untouched`);
    dialogs.length = 0;
    await cardEl(page, 'Rich card').click();
    await panel(page).waitFor({ state: 'visible', timeout: 5000 });
    truthy(await until(async () => (await raw.count()) === 1 && (await raw.textContent())!.includes('Last paragraph, changed.'), 5000), `${what} K1: the reading view shows the saved text`);

    const before2 = lines();
    await titleField(page).fill('Rich card renamed');
    await save(page);
    truthy(await closed(page), `${what} K2: the panel closes after the save`);
    truthy(await until(() => lines().includes('### Rich card renamed'), 5000), `${what} K2: the new title is in the file`);
    eq(changedLines(before2, lines()), [before2.indexOf('### Rich card')], `${what} K2: exactly the heading line changed (value and type were not rewritten)`);
    await screenshot(page, 'k2-after-title');

    const before3 = lines();
    await cardEl(page, 'Plain card').click();
    await panel(page).waitFor({ state: 'visible', timeout: 5000 });
    const editor = panel(page).locator('[data-fidelity="panel-body-editor"]');
    eq(await editor.count(), 1, `${what} K3: an ordinary card has the editor`);
    eq(await panel(page).locator('[data-testid="panel-markdown"]').count(), 0, `${what} K3: ...and no read-only box`);
    await screenshot(page, 'k3-ordinary');
    await editor.click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.type('Rewritten text.');
    await save(page);
    truthy(await closed(page), `${what} K3: the panel closes after the save`);
    truthy(await until(() => lines().includes('Rewritten text.'), 5000), `${what} K3: the new text is in the file`);
    eq(changedLines(before3, lines()), [before3.indexOf('One line of text.')], `${what} K3: exactly the body's line changed`);

    // K4. The draft was written when the card's text was one line. Since then the file has got
    // paragraphs and a list.
    await page.evaluate(() => localStorage.setItem('wahss-draft:draft-1', JSON.stringify({
      savedAt: Date.now() - 60000, title: 'Draft card', description: 'My unsaved sentence.', priority: '', type: '', assigned: '', size: '', planned: '',
    })));
    const before4 = lines();
    await cardEl(page, 'Draft card').click();
    await panel(page).waitFor({ state: 'visible', timeout: 5000 });
    const banner = panel(page).locator('[data-fidelity="panel-banner-draft"]');
    const conflict = panel(page).locator('[data-fidelity="panel-banner-conflict"]');
    const theirs = panel(page).locator('[data-testid="panel-banner-theirs"]');
    const editorBox = panel(page).locator('[data-fidelity="panel-body-editor"]');
    truthy(await until(async () => (await banner.count()) === 1, 3000), `${what} K4: the draft is offered`);
    await screenshot(page, 'k4-draft-banner');
    await banner.getByRole('button', { name: language.texts.panel.restore }).click();
    truthy(await until(async () => (await conflict.count()) === 1, 3000), `${what} K4: restoring gives a conflict, the text in the file is of another kind now`);
    eq((await conflict.locator('[data-fidelity="panel-banner-conflict-fields"]').innerText()).trim(), language.texts.panel.conflictTitle.replace('{fields}', language.texts.panel.text), `${what} K4: the conflict is about the text`);
    eq(await theirs.textContent(), 'Intro.\n\n- a list', `${what} K4: the banner shows the file's text as it is`);
    eq((await editorBox.innerText()).trim(), 'My unsaved sentence.', `${what} K4: the user's text is in the editor`);
    await screenshot(page, 'k4-conflict');
    // The other button throws the user's text away and shows the file's. Nothing is written.
    await conflict.getByRole('button').nth(1).click();
    truthy(await until(async () => (await panel(page).locator('[data-testid="panel-markdown"]').count()) === 1, 3000), `${what} K4: after the other button the card's own text shows`);
    eq([await conflict.count(), await editorBox.count(), lines().join('\n') === before4.join('\n')], [0, 0, true], `${what} K4: no conflict, no editor, and the file is untouched`);
    await titleField(page).fill('Draft card renamed');
    await save(page);
    truthy(await closed(page), `${what} K4: the panel closes after the save`);
    truthy(await until(() => lines().includes('### Draft card renamed'), 5000), `${what} K4: the new title is in the file`);
    eq(changedLines(before4, lines()), [before4.indexOf('### Draft card')], `${what} K4: exactly the heading line changed, the draft's text was not written over the card's`);
    truthy(!readFileSync(rig.planPath, 'utf8').includes('My unsaved sentence.'), `${what} K4: the draft's text is not in the file`);
    eq(await page.evaluate(() => localStorage.getItem('wahss-draft:MarkdownCards:draft-1')), null, `${what} K4: the draft is gone`);

    const editFile = (f: (text: string) => string) => writeFileSync(rig.planPath, f(readFileSync(rig.planPath, 'utf8')), 'utf8');
    const draft = (id: string) => page.evaluate(i => localStorage.getItem(`wahss-draft:MarkdownCards:${i}`), id);
    const typeInEditor = async (text: string) => {
      await panel(page).locator('[data-fidelity="panel-body-editor"]').click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.type(text);
    };
    dialogs.length = 0;
    await cardEl(page, 'Live card').click();
    await panel(page).waitFor({ state: 'visible', timeout: 5000 });
    await typeInEditor('MY UNSAVED TEXT');
    truthy(await until(async () => (await draft('live-1') ?? '').includes('MY UNSAVED TEXT'), 3000), `${what} K5: the draft has the unsaved text`);
    // The card gets a list in the file, so its text is now Markdown.
    editFile(text => text.replace('Live line.', 'Live line.\n\n- a new list'));
    truthy(await until(async () => (await conflict.count()) === 1, 12000), `${what} K5: the conflict shows when the file has been read again, before any save`);
    eq(await theirs.textContent(), 'Live line.\n\n- a new list', `${what} K5: the banner shows the card's new text`);
    eq((await editorBox.innerText()).trim(), 'MY UNSAVED TEXT', `${what} K5: the user's text is still in the editor`);
    truthy(await theirs.evaluate(el => el.getBoundingClientRect().height <= 162), `${what} K5: the box with the other text is at most 160 px high`);
    await screenshot(page, 'k5-became-markdown');
    answer.accept = false;
    await page.keyboard.press('Escape');
    truthy(await until(() => dialogs.length === 1, 3000), `${what} K5: Escape asks before the unsaved text is thrown away`);
    eq(await panel(page).count(), 1, `${what} K5: the panel stays after no`);
    const before5 = lines();
    await save(page);
    await page.waitForTimeout(600);
    eq([await panel(page).count(), lines().join('\n') === before5.join('\n')], [1, true], `${what} K5: Save with the banner up writes nothing`);
    await conflict.getByRole('button', { name: language.texts.panel.keepMine }).click();
    truthy(await closed(page), `${what} K5: Keep mine saves and closes`);
    truthy(await until(() => lines().includes('MY UNSAVED TEXT'), 5000), `${what} K5: the user's text is in the file`);
    const after5 = lines();
    eq([after5[after5.indexOf('### Live card') + 1], after5[after5.indexOf('### Live card') + 2], after5.includes('- a new list')], ['MY UNSAVED TEXT', '- **Id:** live-1', false],
      `${what} K5: the text replaced the card's text, and the id line is right below it`);
    eq(await draft('live-1'), null, `${what} K5: the draft is cleaned up`);

    await cardEl(page, 'Back card').click();
    await panel(page).waitFor({ state: 'visible', timeout: 5000 });
    eq(await panel(page).locator('[data-testid="panel-markdown"]').count(), 1, `${what} K6: the card opens as Markdown`);
    editFile(text => text.replace('Back intro.\n\n- back list', 'Back as one line.'));
    const editor6 = panel(page).locator('[data-fidelity="panel-body-editor"]');
    truthy(await until(async () => (await editor6.count()) === 1 && (await editor6.innerText()).trim() === 'Back as one line.', 15000), `${what} K6: the editor shows the file's new text, not the old preview`);
    const before6 = lines();
    await titleField(page).fill('Back card renamed');
    await save(page);
    truthy(await closed(page), `${what} K6: the panel closes after the save`);
    truthy(await until(() => lines().includes('### Back card renamed'), 5000), `${what} K6: the new title is in the file`);
    eq(changedLines(before6, lines()), [before6.indexOf('### Back card')], `${what} K6: exactly the heading line changed, the preview was not written over the text`);

    await cardEl(page, 'Moved card').click();
    await panel(page).waitFor({ state: 'visible', timeout: 5000 });
    await typeInEditor('TEXT FOR THE MOVED CARD');
    truthy(await until(async () => (await draft('moved-1') ?? '').includes('TEXT FOR THE MOVED CARD'), 3000), `${what} K7: the draft has the text`);
    const CARD7 = ['### Moved card', 'Moved line.', '- **Id:** moved-1', ''].join('\n');
    editFile(text => text.replace(`${CARD7}\n`, '').replace('## Review\n', `## Review\n\n${CARD7}`));
    await save(page);
    truthy(await until(() => lines().includes('TEXT FOR THE MOVED CARD'), 8000), `${what} K7: the save lands. The card's fields are untouched in the file, so it is retried without a banner`);
    const r7 = lines();
    truthy(r7.indexOf('TEXT FOR THE MOVED CARD') > r7.indexOf('## Review') && r7[r7.indexOf('TEXT FOR THE MOVED CARD') - 1] === '### Moved card', `${what} K7: ...on the card, in its new place (Review)`);
    truthy(await closed(page), `${what} K7: the panel closes`);

    await cardEl(page, 'Gone card').click();
    await panel(page).waitFor({ state: 'visible', timeout: 5000 });
    await typeInEditor('TEXT FOR THE GONE CARD');
    truthy(await until(async () => (await draft('gone-1') ?? '').includes('TEXT FOR THE GONE CARD'), 3000), `${what} K8: the draft has the text`);
    editFile(text => text.replace(['### Gone card', 'Gone line.', '- **Id:** gone-1', '', ''].join('\n'), ''));
    const gone = panel(page).locator('[data-testid="panel-banner-gone"]');
    truthy(await until(async () => (await gone.count()) === 1, 12000), `${what} K8: the panel stays and says the card is gone from the file`);
    truthy((await gone.innerText()).includes(language.texts.panel.goneTitle) && (await gone.innerText()).includes(language.texts.panel.goneBody), `${what} K8: the message says what happened and what the user can do`);
    eq((await editorBox.innerText()).trim(), 'TEXT FOR THE GONE CARD', `${what} K8: the text is still there to read and copy`);
    eq([await page.locator('[data-fidelity="btn-primary"]').isDisabled(), await panel(page).getByRole('button', { name: language.texts.panel.archive }).count()], [true, 0], `${what} K8: Save is disabled, and there is no Archive`);
    await screenshot(page, 'k8-gone');
    dialogs.length = 0;
    answer.accept = false;
    await page.keyboard.press('Escape');
    truthy(await until(() => dialogs.length === 1, 3000), `${what} K8: Escape asks before the text is thrown away`);
    eq(await panel(page).count(), 1, `${what} K8: the panel stays after no`);
    await page.keyboard.press('Escape');                 // yes
    truthy(await closed(page), `${what} K8: the panel closes after yes`);
    eq(await draft('gone-1'), null, `${what} K8: the draft is thrown away with the text`);
    truthy(!readFileSync(rig.planPath, 'utf8').includes('TEXT FOR THE GONE CARD'), `${what} K8: the text was not written to another card in the file`);

    eq(errors, [], `${what}: no page errors`);
    await ctx.close();
  }
} finally {
  // One step at a time: if browser.close() throws, the servers and the copy are still cleaned
  // up.
  try { if (browser) await browser.close(); } catch { /* already closed */ }
  for (const rig of rigs) await rig.stop();
  rmSync(copy, { recursive: true, force: true });
}

process.exit(finish());

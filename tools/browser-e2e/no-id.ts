// Cards written by hand, without an id of their own. A new title would give such a card another
// id, so the server refuses it. The panel then offers the repair, and goes on with what was
// typed.
//
// On a computer and on a phone, in both languages:
//   N1  a new title: the error names the card and shows no id, and the typed text is kept
//   N2  the repair from the error, without closing the panel: the title and an unsent comment
//       are still there
//   N3  Save writes the title
//   N4  closing the panel afterwards leaves no draft under the old id
//   N5  the other actions in the panel on such a card: none of them shows an id
//   N6  nor does the error when the id has come to mean nothing, since a card above was removed
//   N7  an older draft that was offered and not answered: the repair keeps it out of the form, and
//       it is still offered
//   N8  two cards with the same id and the same title: the repair from the panel of either one goes
//       on with that card, and Save changes only it
import { readFileSync, writeFileSync } from 'node:fs';
import { startRig, loadChromium, eq, truthy, finish, until, codeCopy } from './rig.ts';

const PLAN = ['# Test – Plan', '', '## Backlog', '', '### Target', '- **Id:** target', 'x', '', '## Doing', '',
  '### By hand', 'one', '', '- [ ] step', '', '### Second', 'two', '', '### Third', 'three', '', '## Review', '', '## Done', ''].join('\n');
// `doing:legacy:0:by-hand`
const INTERNAL = /legacy|:\d+:|[0-9a-f]{8}-[0-9a-f]{4}/;
const VIEWS = [
  { name: 'computer sv', viewport: { width: 1280, height: 800 }, locale: 'sv-SE', show: 'Visa lagning', fix: /^Laga \d+ Id$/, save: 'Spara', archive: 'Arkivera' },
  { name: 'computer en', viewport: { width: 1280, height: 800 }, locale: 'en-GB', show: 'Preview repair', fix: /^Repair \d+ IDs?$/, save: 'Save', archive: 'Archive' },
  { name: 'phone sv', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'sv-SE', show: 'Visa lagning', fix: /^Laga \d+ Id$/, save: 'Spara', archive: 'Arkivera' },
];
const copy = codeCopy('no-id');
const chromium = await loadChromium();
const browser = await chromium.launch();
try {
  for (const { name, show, fix, save, archive, ...options } of VIEWS) {
    const rig = await startRig({ prefix: 'no-id', projectName: 'Test', planText: PLAN, serverPath: copy.serverPath });
    const disk = () => readFileSync(rig.planPath, 'utf8');
    try {
      const page = await (await browser.newContext(options)).newPage();
      page.on('dialog', d => { void d.accept(); });
      await page.goto(`${rig.url}/`);
      const panel = page.locator('[data-fidelity="panel"]');
      const title = panel.locator('[data-fidelity="panel-field-input"]');
      const error = panel.locator('[data-fidelity="panel-banner-error"]');
      const button = (label: string | RegExp) => panel.getByRole('button', { name: label, exact: true });
      const open = (text: string) => page.locator('[data-fidelity="card"]').filter({ hasText: text }).first().click();

      // N5 first, while no card has an id.
      const seen: string[] = [];
      const look = async (what: string) => {
        await page.waitForTimeout(400);
        const text = await page.locator('body').innerText();
        if (INTERNAL.test(text)) seen.push(`${what}: ${text.split('\n').find(l => INTERNAL.test(l))}`);
      };
      const close = async () => { await page.keyboard.press('Escape'); await until(async () => (await panel.count()) === 0, 5000); };
      await open('By hand');
      await look('open');
      await panel.locator('select').first().selectOption({ index: 1 });
      await button(save).click();
      truthy(await until(() => disk().includes('**Value:**'), 5000), `${name}: N5 a field is saved`);
      await until(async () => (await panel.count()) === 0, 5000);
      await open('By hand');
      await panel.locator('[contenteditable="true"]').first().fill('one more');
      await button(save).click();
      truthy(await until(() => disk().includes('one more'), 5000), `${name}: N5 a text is saved`);
      await until(async () => (await panel.count()) === 0, 5000);
      await open('By hand');
      await panel.locator('.check-row input, .check-row [role="checkbox"]').first().click();
      truthy(await until(() => disk().includes('- [x] step'), 5000), `${name}: N5 an item is ticked`);
      await panel.locator('[data-testid="panel-comment-new"]').fill('A comment');
      await panel.locator('[data-testid="panel-comment-add"]').click();
      truthy(await until(() => disk().includes('A comment'), 5000), `${name}: N5 a comment is saved`);
      await look('item and comment');
      await close();

      // A move gives such a card another id, since the id is made from the column.
      await open('Second');
      await panel.locator('[data-fidelity="panel-move"]').click();
      await page.locator('[data-move-column="backlog"]').click();
      const slot = page.locator('[data-move-slot]').first();
      if (await slot.count()) await slot.click();
      truthy(await until(async () => (await error.count()) === 1, 5000), `${name}: N5 a move is refused with an error`);
      truthy((await error.innerText()).includes('Second') && await button(show).count(), `${name}: N5 and the same button`);
      await look('move');
      await close();
      await open('Third');
      await button(archive).click();
      truthy(await until(() => !disk().includes('Third'), 5000), `${name}: N5 a card is archived`);
      await until(async () => (await panel.count()) === 0, 5000);
      await look('archive');

      await open('By hand');
      await title.fill('New title');
      await button(save).click();
      truthy(await until(async () => (await error.count()) === 1, 5000), `${name}: N1 the error is shown`);
      const message = await error.innerText();
      truthy(message.includes('By hand') && message.includes(show), `${name}: N1 it names the card and the button (${message})`);
      await look('title');
      eq([await title.inputValue(), disk().includes('New title')], ['New title', false], `${name}: N1 the typed title is kept, and nothing is saved`);

      // Something unsent in a row field follows too.
      const comment = panel.locator('[data-testid="panel-comment-new"]');
      await comment.fill('Not sent yet');
      await button(show).click();
      truthy(await until(async () => (await button(fix).count()) === 1, 5000), `${name}: N2 the preview is in the panel`);
      const box = await button(fix).boundingBox();
      truthy(box && box.x >= 0 && box.x + box.width <= options.viewport.width, `${name}: N2 the button is on the screen`);
      await look('preview');
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name.replace(' ', '-')}.png` });
      await button(fix).click();
      truthy(await until(() => (disk().match(/- \*\*Id:\*\*/g) ?? []).length === 3, 5000), `${name}: N2 every card has an id`);
      await until(async () => (await error.count()) === 0, 5000);
      eq([await panel.count(), await title.inputValue(), await comment.inputValue()], [1, 'New title', 'Not sent yet'], `${name}: N2 the panel is open with what was typed`);
      eq(await panel.locator('[data-fidelity="panel-banner-draft"]').count(), 0, `${name}: N2 nothing has to be restored`);
      await comment.fill('');

      await button(save).click();
      truthy(await until(() => disk().includes('### New title\n'), 5000), `${name}: N3 the title is saved`);
      eq(disk().includes('By hand'), false, `${name}: N3 in place of the old one`);
      truthy(await until(async () => (await panel.count()) === 0, 5000), `${name}: N3 the panel closes`);
      eq(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('wahss-draft:') || k.startsWith('wahss-rows:'))), [], `${name}: N4 no draft is left`);

      const back = '\n### Above\nx\n';
      writeFileSync(rig.planPath, disk().replace('## Doing\n', `## Doing\n${back}\n### Below\ny\n`), 'utf8');
      await page.reload();
      await open('Below');
      writeFileSync(rig.planPath, disk().replace(back, ''), 'utf8');
      await button(archive).click();
      truthy(await until(async () => (await error.count()) === 1, 5000), `${name}: N6 the error is shown`);
      await look('a card that has another id now');
      eq(seen, [], `${name}: N5, N6 no internal id is shown`);
    } finally {
      await rig.stop();
    }
  }

  // A whole id, so that the first card keeps it and only the second gets a new one.
  const ID = '- **Id:** 77777777-7777-4777-8777-777777777777';
  const SHARED = ['# Test – Plan', '', '## Doing', '', '### Same', 'one', ID, '', '### Same', 'two', ID, '', '## Done', ''].join('\n');
  for (const [label, planText, nth, drafted] of [['N7', PLAN, 0, true], ['N8 the first', SHARED, 0, false], ['N8 the second', SHARED, 1, false]] as [string, string, number, boolean][]) {
    const rig = await startRig({ prefix: 'no-id', projectName: 'Test', planText, serverPath: copy.serverPath });
    const disk = () => readFileSync(rig.planPath, 'utf8');
    try {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-GB' })).newPage();
      await page.goto(`${rig.url}/`);
      if (drafted) {
        const [byHand] = (await (await fetch(`${rig.url}/api/board/Test`)).json() as any).columns.find((c: any) => c.id === 'doing').cards;
        await page.evaluate(id => localStorage.setItem(`wahss-draft:Test:${id}`, JSON.stringify({ savedAt: 1, description: 'Older text', from: { description: 'one' } })), byHand.id);
      }
      const panel = page.locator('[data-fidelity="panel"]');
      const title = panel.locator('[data-fidelity="panel-field-input"]');
      const comment = panel.locator('[data-testid="panel-comment-new"]');
      const error = panel.locator('[data-fidelity="panel-banner-error"]');
      const offered = panel.locator('[data-fidelity="panel-banner-draft"]');
      const button = (name: string | RegExp) => panel.getByRole('button', { name, exact: true });
      const drafts = () => page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('wahss-draft:')).map(([, v]) => v));
      await page.locator('[data-fidelity="card"]').filter({ hasText: drafted ? 'By hand' : 'Same' }).nth(nth).click();
      await title.fill('New title');
      await comment.fill('Not sent yet');
      eq(await offered.count(), drafted ? 1 : 0, `${label}: an older draft is offered`);
      await button('Save').click();
      truthy(await until(async () => (await error.count()) === 1, 5000), `${label}: the error is shown`);
      await button('Preview repair').click();
      await button(/^Repair \d+ IDs?$/).click();
      truthy(await until(async () => (await error.count()) === 0, 5000), `${label}: the error goes away`);
      const ids = disk().match(/- \*\*Id:\*\* .*/g) ?? [];
      eq([ids.length, new Set(ids).size], [drafted ? 4 : 2, ids.length], `${label}: every card has an id of its own`);
      if (!drafted) eq(ids[0], ID, `${label}: the first card keeps its id`);
      eq([await title.inputValue(), await comment.inputValue(), await offered.count()], ['New title', 'Not sent yet', drafted ? 1 : 0], `${label}: the panel goes on with what was typed, and nothing else`);
      const text = panel.locator('[contenteditable="true"]').first();
      truthy(!(await text.innerText()).includes('Older'), `${label}: the older text is not in the form`);

      // What is typed from now on is kept too.
      await title.fill('Newer title');
      truthy(await until(async () => (await drafts()).some(d => d.includes('Newer title')), 3000), `${label}: the draft is written`);
      if (drafted) truthy((await drafts()).some(d => d.includes('Older text')), `${label}: the older draft is kept`);
      eq((await drafts()).length, 1, `${label}: only one draft`);
      await comment.fill('');
      await button('Save').click();
      truthy(await until(() => disk().includes('### Newer title\n'), 5000), `${label}: the title is saved`);
      eq(disk().includes('Older text'), false, `${label}: without the older text`);
      if (!drafted) eq(disk().match(/^### .*\n\w+/gm), nth === 0 ? ['### Newer title\none', '### Same\ntwo'] : ['### Same\none', '### Newer title\ntwo'], `${label}: on the card that was open, and only there`);
    } finally {
      await rig.stop();
    }
  }
} finally {
  await browser.close();
  copy.remove();
}
process.exit(finish());

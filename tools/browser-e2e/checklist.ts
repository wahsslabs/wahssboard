// The checklist in the card panel.
//
// A card written on single lines has its checklist as a part of its own below the text.
// Checking, adding, editing and deleting are each a write of one line in the file: they do not
// wait for Save and do not touch the card's other fields. On a card written in Markdown the
// boxes are in the text (markdown-cards.ts K1).
//
// WAHSS_E2E_WIDTH=390 runs the test at phone width with a touch screen.
// WAHSS_SCREENSHOTS=<folder> saves a screenshot per state.
//
//   C0  the counter on the board's cards
//   C1  the panel, and one click: exactly the item's line changes and nothing counts as unsaved
//   C2  two clicks in a row on the same box
//   C3  a click while the title has unsaved text
//   C4  a click while writing is paused lands when the pause ends, also with the panel closed
//   C5  another device and an agent check items on the card while it is open and locked here
//   C6  keyboard only
//   C7  edit and delete an item
//   C8  a card without a checklist; unsent text in the field counts as unsaved
//   C9  a change the server refuses is shown in the panel's error line
//   Y   a long text: the panel is one scrolling area, with the formatting bar kept at the top
//   M   sizes: compact with a mouse, at least 44 px targets and 16 px text on a touch screen

/* global document, window -- page.evaluate callbacks run in the browser */
import { mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { startRig, loadChromium, eq, truthy, ok, finish, sleep, until } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const NAMES = ['List', 'Double', 'Title', 'Pause', 'Tab', 'Key', 'Pencil', 'Empty', 'Long'];
const ID = Object.fromEntries(NAMES.map(n => [n, randomUUID()]));
const items = (n: string) => (n === 'Empty' ? [] : n === 'List' ? ['- [ ] one', '- [x] two', '  - [ ] under two'] : ['- [ ] a', '- [ ] b']);
const LONG_TEXT = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} of a text that is longer than the panel.`).join('<br><br>');
const PLAN_START = [
  '# E2E-Checklist – Plan', '', '## Backlog', '',
  ...NAMES.flatMap(n => [`### Card-${n}`, n === 'Long' ? LONG_TEXT : `Text ${n}.`, ...items(n), '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${ID[n]}`, '']),
  // Without text, fields or id, the last item is all that makes this a card.
  '### Card-Bare', '- [ ] sole', '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n');

const rig = await startRig({ prefix: 'checklist', projectName: 'E2EChecklist', planText: PLAN_START });
const chromium = await loadChromium();
let browser = null;
const disk = () => readFileSync(rig.planPath, 'utf8');
const lines = () => disk().split('\n');
const changedLines = (a: string[], b: string[]) => (a.length === b.length ? a.map((r, i) => (r === b[i] ? -1 : i)).filter(i => i >= 0) : null);
const cardOnDisk = (n: string) => disk().split(/^(?=### |## )/m).find(b => b.includes(n === 'Bare' ? '### Card-Bare' : ID[n])) || '';
const WIDTH = Number(process.env.WAHSS_E2E_WIDTH || 1400);
const PHONE = WIDTH < 640;
const SCREENSHOTS = process.env.WAHSS_SCREENSHOTS || '';
if (SCREENSHOTS) mkdirSync(SCREENSHOTS, { recursive: true });

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext(PHONE ? { viewport: { width: WIDTH, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: WIDTH, height: 900 } });
  const page = await ctx.newPage();
  const dialogs: string[] = [];
  const answer = { accept: true };
  page.on('dialog', d => { dialogs.push(d.message()); if (answer.accept) d.accept(); else d.dismiss(); answer.accept = true; });
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(String(e)));
  // Every PATCH that reached the server (423 is a pause): status and fields.
  let patches: { status: number; fields: string[] }[] = [];
  page.on('response', r => {
    if (r.request().method() !== 'PATCH' || r.status() === 423) return;
    let fields: string[] = [];
    try { fields = Object.keys(JSON.parse(r.request().postData() || '{}')).sort(); } catch { /* no body */ }
    patches.push({ status: r.status(), fields });
  });
  const panel = page.locator('[data-fidelity="panel"]');
  const list = panel.locator('[data-testid="panel-checklist"]');
  const boxes = list.locator('.check-row input[type="checkbox"]');
  const newField = list.locator('[data-testid="panel-checklist-new"]');
  const title = panel.locator('[data-fidelity="panel-field-input"]').first();
  const cardEl = (t: string) => page.locator('[data-fidelity="card"]').filter({ hasText: t });
  const screenshot = async (step: string) => { if (SCREENSHOTS) await page.screenshot({ path: resolve(SCREENSHOTS, `checklist-${PHONE ? 'phone' : 'desktop'}-${step}.png`) }); };
  const load = async () => { await page.goto(rig.url, { waitUntil: 'domcontentloaded' }); await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 }); };
  async function open(n: string, { reload = true } = {}) {
    if (reload) await load();
    patches = [];
    dialogs.length = 0;
    await cardEl(`Card-${n}`).first().click();
    await panel.waitFor({ timeout: 10000 });
    await sleep(500); // the card's lock is taken asynchronously when it opens
  }
  const closed = () => panel.waitFor({ state: 'detached', timeout: 10000 }).then(() => true, () => false);
  const checkedBoxes = () => boxes.evaluateAll(els => els.map(e => (e as HTMLInputElement).checked));

  await load();
  eq((await cardEl('Card-List').locator('[data-fidelity="card-checklist"]').innerText()).trim(), '1/3', 'C0: the card shows the counter 1/3');
  eq(await cardEl('Card-Empty').locator('[data-fidelity="card-checklist"]').count(), 0, 'C0: a card without items has no counter');

  await open('List');
  eq([(await list.locator('h3').innerText()).trim(), (await list.locator('.count').innerText()).trim()], [sv.panel.checklistHeading, '1/3'], 'C1: the heading and the counter');
  eq(await list.locator('ul.checklist').getAttribute('aria-label'), sv.panel.checklistLabel.replace('{done}', '1').replace('{total}', '3'), 'C1: the list\'s name says how many are done');
  eq(await list.locator('.check-row').evaluateAll(els => els.map(e => [e.textContent, e.className])),
    [['one', 'check-row'], ['two', 'check-row done'], ['under two', 'check-row depth-1']], 'C1: the items in file order, the done one dimmed and the indented one on its level');
  eq(await list.locator('.check-row.done .check-label').evaluate(el => getComputedStyle(el).textDecorationLine), 'none', 'C1: a done item is not struck through');
  eq(await panel.locator('.html-editor').count(), 1, 'C1: a single-line card still has its editor');
  await screenshot('list');
  const before1 = lines();
  await boxes.first().click();
  truthy(await until(() => cardOnDisk('List').includes('- [x] one'), 5000), 'C1: the click is in the file');
  eq(changedLines(before1, lines()), [before1.indexOf('- [ ] one')], 'C1: exactly the item\'s line changed');
  await until(() => patches.length > 0, 3000);
  eq(patches, [{ status: 200, fields: ['itemDone', 'itemKey'] }], 'C1: one PATCH with the item\'s key and state, no mtime and no fields');
  truthy(await until(async () => (await list.locator('.count').innerText()).trim() === '2/3', 5000), 'C1: the counter follows');
  eq(await checkedBoxes(), [true, true, false], 'C1: the box is checked');
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  truthy(await closed(), 'C1: the panel closes');
  eq(dialogs, [], 'C1: the click is saved, so no question about discarding');
  truthy(await until(async () => (await cardEl('Card-List').locator('[data-fidelity="card-checklist"]').innerText()).trim() === '2/3', 8000), 'C1: the board\'s counter shows 2/3');

  await open('List');
  const size = await list.evaluate(el => {
    const r = (s: string) => el.querySelector(s)!.getBoundingClientRect();
    const style = (s: string) => getComputedStyle(el.querySelector(s)!);
    return {
      row: Math.round(r('.check-label').height), box: [Math.round(r('.check-label input').width), Math.round(r('.check-label input').height)],
      button: [Math.round(r('.row-action').width), Math.round(r('.row-action').height)], buttonsShown: style('.row-actions').opacity,
      field: Math.round(r('.panel-input').height), fieldText: style('.panel-input').fontSize,
      indent: Math.round(el.querySelectorAll('.check-label')[2].getBoundingClientRect().left - r('.check-label').left),
    };
  });
  if (PHONE) {
    truthy(size.row >= 44 && size.button[0] >= 44 && size.button[1] >= 44 && size.field >= 44, `M: targets are at least 44 px on a touch screen (row ${size.row}, button ${size.button}, field ${size.field})`);
    eq([size.buttonsShown, size.fieldText], ['1', '16px'], 'M: edit and delete always show on a touch screen, and the field has 16 px text');
  } else {
    eq([size.row, size.box, size.button, size.field, size.fieldText, size.indent], [31, [16, 16], [26, 26], 36, '16px', 26], 'M: row 31 px, box 16 px, button 26 px, field 36 px with 16 px text, indent 26 px');
    eq(size.buttonsShown, '0', 'M: edit and delete are hidden until the row is hovered');
    await list.locator('.check-row').first().hover();
    truthy(await until(async () => (await list.locator('.row-actions').first().evaluate(el => getComputedStyle(el).opacity)) === '1', 2000), 'M: ...and show on hover');
  }
  eq(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'M: the page does not scroll sideways');
  await page.keyboard.press('Escape');
  await closed();

  await open('Long');
  const area = panel.locator('.body.flow');
  const editorBox = panel.locator('.html-editor');
  truthy(await editorBox.evaluate(el => el.scrollHeight - el.clientHeight <= 1), 'Y: the editor grows with the text and does not scroll on its own');
  truthy(await area.evaluate(el => el.scrollHeight > el.clientHeight + 200), 'Y: the panel\'s area scrolls');
  await area.evaluate(el => { el.scrollTop = 500; });
  await sleep(150);
  const bar = await panel.evaluate(el => {
    const y = el.querySelector('.body.flow')!.getBoundingClientRect(), t = el.querySelector('.html-editor-toolbar')!.getBoundingClientRect();
    return { topEdge: Math.round(t.top - y.top), height: Math.round(t.height) };
  });
  truthy(bar.topEdge >= -1 && bar.topEdge <= 2 && bar.height > 20, `Y: the formatting bar stays at the top while the text scrolls (${bar.topEdge} px from the top of the area)`);
  await screenshot('long-scrolled');
  await area.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await sleep(150);
  truthy(await newField.evaluate(el => { const r = el.getBoundingClientRect(); return r.top > 0 && r.bottom < window.innerHeight; }), 'Y: the checklist is reached by scrolling the panel');
  await page.keyboard.press('Escape');
  await closed();

  await open('Double');
  await boxes.first().click();
  await boxes.first().click();
  truthy(await until(() => patches.length === 2, 5000), 'C2: two writes');
  await sleep(400);
  eq([patches.map(p => p.status), cardOnDisk('Double').includes('- [ ] a'), await checkedBoxes()], [[200, 200], true, [false, false]], 'C2: both land, and the box is as after the last click');
  await page.keyboard.press('Escape');
  await closed();

  await open('Title');
  await title.fill('My title');
  const before3 = lines();
  await boxes.nth(1).click();
  truthy(await until(() => cardOnDisk('Title').includes('- [x] b'), 5000), 'C3: the click is in the file');
  await until(() => patches.length > 0, 3000);
  eq([changedLines(before3, lines()), patches], [[before3.indexOf('- [ ] b', before3.indexOf('### Card-Title'))], [{ status: 200, fields: ['itemDone', 'itemKey'] }]], 'C3: only the item\'s line was written, the title did not follow');
  eq([await title.inputValue(), await page.locator('[data-fidelity="panel-banner-conflict"]').count()], ['My title', 0], 'C3: the title is still unsaved, without a banner');
  await page.keyboard.press('ControlOrMeta+Enter');
  truthy(await closed(), 'C3: saving the title closes the panel');
  truthy(await until(() => cardOnDisk('Title').startsWith('### My title\n'), 5000) && cardOnDisk('Title').includes('- [x] b'), 'C3: the title lands, and the click is still there');

  await open('Pause');
  await rig.pause(300);
  await boxes.first().click();
  truthy(await until(async () => (await checkedBoxes())[0] === true, 3000), 'C4: the box shows the click at once');
  await sleep(2500);
  eq([cardOnDisk('Pause').includes('- [ ] a'), patches], [true, []], 'C4: the file waits during the pause');
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  truthy(await closed(), 'C4: the panel can be closed while the click is waiting');
  eq(dialogs, [], 'C4: ...without a question');
  await rig.resume();
  truthy(await until(() => cardOnDisk('Pause').includes('- [x] a'), 8000), 'C4: the click lands when the pause ends, with the panel closed');
  await open('Pause', { reload: false });
  eq(await checkedBoxes(), [true, false], 'C4: and is still there when the card is opened again');
  await page.keyboard.press('Escape');
  await closed();

  await open('Tab');
  // Another device cannot open the card, which is locked here, but checking an item does not
  // need the lock.
  truthy((await rig.locks()).locks.some((l: any) => l.cardId === ID.Tab), 'C5: the card is locked by the panel');
  const card = (await rig.board()).columns.flatMap((c: any) => c.cards).find((c: any) => c.id === ID.Tab);
  const otherDevice = await fetch(`${rig.url}/api/cards/E2EChecklist/${ID.Tab}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemKey: card.checklist[1].key, itemDone: true }),
  });
  eq(otherDevice.status, 200, 'C5: another device checks an item on the locked card');
  await boxes.first().click();
  truthy(await until(() => cardOnDisk('Tab').includes('- [x] a') && cardOnDisk('Tab').includes('- [x] b'), 8000), 'C5: both clicks are in the file');
  truthy(await until(async () => (await checkedBoxes()).join() === 'true,true', 12000), 'C5: the panel shows the other device\'s click');
  const agentReply = await fetch(`${rig.url}/api/cards/E2EChecklist/${ID.Tab}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
    body: JSON.stringify({ itemKey: card.checklist[0].key, itemDone: false }),
  });
  eq(agentReply.status, 200, 'C5: an agent unchecks an item on the open, locked card');
  truthy(await until(async () => (await checkedBoxes()).join() === 'false,true', 12000), 'C5: the agent\'s click shows in the panel');
  eq([await page.locator('[data-fidelity="panel-banner-conflict"]').count(), await page.locator('[data-fidelity="pending-update"]').count()], [0, 0], 'C5: ...without a banner');
  await page.keyboard.press('Escape');
  await closed();

  await load();
  patches = [];
  await cardEl('Card-Key').first().focus();
  await page.keyboard.press('Enter');
  await panel.waitFor({ timeout: 10000 });
  await sleep(500);
  const focus = () => page.evaluate(() => { const a = document.activeElement as HTMLElement | null; return a ? (a.getAttribute('data-testid') || `${a.tagName.toLowerCase()}:${(a as HTMLInputElement).type || ''}`) : ''; });
  let step = 0;
  while ((await focus()) !== 'input:checkbox' && step++ < 60) await page.keyboard.press('Tab');
  eq(await focus(), 'input:checkbox', 'C6: Tab reaches the first box');
  await page.keyboard.press('Space');
  truthy(await until(() => cardOnDisk('Key').includes('- [x] a'), 5000), 'C6: Space checks it');
  await sleep(600);
  eq([await focus(), (await checkedBoxes())[0]], ['input:checkbox', true], 'C6: focus stays on the box after the click');
  step = 0;
  while ((await focus()) !== 'panel-checklist-new' && step++ < 30) await page.keyboard.press('Tab');
  eq(await focus(), 'panel-checklist-new', 'C6: Tab reaches the field for a new item');
  await page.keyboard.type('new item');
  await page.keyboard.press('Enter');
  truthy(await until(() => cardOnDisk('Key').includes('- [ ] new item'), 5000), 'C6: Enter adds the item');
  const k6 = cardOnDisk('Key').split('\n');
  eq(k6.slice(2, 5), ['- [x] a', '- [ ] b', '- [ ] new item'], 'C6: the new item is last in the list');
  eq([await focus(), await newField.inputValue(), await panel.count()], ['panel-checklist-new', '', 1], 'C6: focus stays in the field, which is empty, and the panel is open');
  truthy(await until(async () => (await boxes.count()) === 3, 5000), 'C6: the item shows in the list');
  await page.keyboard.press('Escape');
  await closed();

  await open('Pencil');
  const editButton = list.locator('.check-row').first().getByRole('button', { name: sv.panel.checklistEdit });
  await editButton.click({ force: true });
  const rowField = list.locator('.check-row input.panel-input');
  eq(await rowField.inputValue(), 'a', 'C7: the field has the item\'s text');
  await rowField.fill('a changed & <finished>');
  await page.keyboard.press('Escape');
  eq([await rowField.count(), await panel.count(), cardOnDisk('Pencil').includes('- [ ] a\n')], [0, 1, true], 'C7: Escape leaves the text as it was, and the panel stays');
  await editButton.click({ force: true });
  await rowField.fill('a < b & finished');
  await screenshot('edit-item');
  const before7 = lines();
  await page.keyboard.press('Enter');
  truthy(await until(() => cardOnDisk('Pencil').includes('- [ ] a &lt; b & finished'), 5000), 'C7: Enter saves the new text; the server writes < as &lt; in the file');
  eq(changedLines(before7, lines()), [before7.indexOf('- [ ] a', before7.indexOf('### Card-Pencil'))], 'C7: exactly the item\'s line changed');
  truthy(await until(async () => (await list.locator('.check-row').first().textContent()) === 'a < b & finished', 5000), 'C7: the list shows the new text');
  await list.locator('.check-row').first().getByRole('button', { name: sv.panel.checklistEdit }).click({ force: true });
  eq(await rowField.inputValue(), 'a < b & finished', 'C7: the field shows < and & as characters, not as HTML');
  await page.keyboard.press('Escape');
  dialogs.length = 0;
  await list.locator('.check-row').nth(1).getByRole('button', { name: sv.panel.checklistDelete }).click({ force: true });
  truthy(await until(() => !cardOnDisk('Pencil').includes('- [ ] b'), 5000), 'C7: the bin deletes the item');
  eq([dialogs.length, cardOnDisk('Pencil').split('\n').slice(0, 4)], [1, ['### Card-Pencil', 'Text Pencil.', '- [ ] a &lt; b & finished', '- **Type:** task']], 'C7: deleting asks first, and only the item\'s line is gone');
  await page.keyboard.press('Escape');
  await closed();

  await open('Empty');
  eq([await list.locator('h3').count(), await list.locator('ul.checklist').count(), await newField.count()], [0, 0, 0], 'C8: no heading, list or field on a card without items');
  const start = list.locator('[data-testid="panel-checklist-start"]');
  eq((await start.innerText()).trim(), sv.panel.checklistStart, 'C8: only the button that adds a checklist');
  await screenshot('empty');
  await start.click();
  truthy(await until(async () => (await focus()) === 'panel-checklist-new', 2000), 'C8: the button opens the field and gives it focus');
  await page.keyboard.type('first');
  await page.keyboard.press('Enter');
  truthy(await until(() => cardOnDisk('Empty').includes('- [ ] first'), 5000), 'C8: the first item is in the file');
  eq(cardOnDisk('Empty').split('\n').slice(0, 3), ['### Card-Empty', 'Text Empty.', '- [ ] first'], 'C8: ...right below the text');
  await page.keyboard.type('half-written');
  dialogs.length = 0;
  answer.accept = false;
  await page.keyboard.press('Escape');
  eq([dialogs.length, await panel.count(), await newField.inputValue()], [1, 1, 'half-written'], 'C8: unsent text in the field counts as unsaved: closing asks, and no keeps it');
  answer.accept = false;
  await page.keyboard.press('ControlOrMeta+Enter');
  await sleep(400);
  eq([await panel.count(), cardOnDisk('Empty').includes('half-written')], [1, false], 'C8: Save does not close the panel over unsent text without asking either, and does not send it');
  await page.keyboard.press('Escape');
  truthy(await closed(), 'C8: yes closes');

  await open('Bare');
  dialogs.length = 0;
  await list.locator('.check-row').first().getByRole('button', { name: sv.panel.checklistDelete }).click({ force: true });
  await until(() => patches.length > 0, 5000);
  eq([dialogs.length, patches], [1, [{ status: 400, fields: ['deleteItem'] }]], 'C9: the server refuses the deletion');
  const errorLine = page.locator('[data-fidelity="panel-banner-error"]');
  truthy(await errorLine.waitFor({ timeout: 8000 }).then(() => true, () => false), 'C9: the error is in the panel\'s error line');
  eq((await errorLine.innerText()).trim(), sv.serverText['card-to-heading'], 'C9: ...in the interface\'s language, from the server\'s code');
  eq([cardOnDisk('Bare').includes('- [ ] sole'), await boxes.count()], [true, 1], 'C9: the item is still in the file and in the list');
  await screenshot('refused');
  await page.keyboard.press('Escape');
  await closed();

  eq(pageErrors, [], 'no page errors');
  ok(`the checklist (${WIDTH} px)`);
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

// The text in the panel's row fields: a new or edited comment, a new or edited checklist item.
//
// Each text is an entry of its own (src/lib/rowEdits.ts, src/lib/rowStore.ts). It is removed
// when its write has landed or when the user discards it. A text that has neither a field nor a
// write on its way is shown in a box. A row whose text is on its way is locked.
//
//   P1  a refused write (500): the box shows the text and what it was about, the error is in
//       the error line, and Try again lands
//   P2  the row changes or is deleted by someone else while the user writes: the box shows the
//       text, and it can be saved as new
//   P3  unsent text counts as unsaved: Save neither closes the panel nor sends it, Archive
//       asks, and it is kept if the card disappears or becomes Markdown
//   P4  a reload during a pause: the comment that was on its way shows in the box, and is not
//       sent twice
//       sent twice. A write that landed without an answer: the text is kept, the box tells
//       that the card has the same one, and the user discards it or saves it anyway
//   P5  during a pause the edited row is locked and says it is waiting. The other rows can be
//       edited
//   P6  a menu closes when its anchor leaves the view sideways
//   P7  the field shows the comment's text decoded, and Escape returns focus to the row's edit
//       button
//   P8  the ways out. Move does not ask. Archive and Delete ask one question that mentions the
//       text, and discard it only when they have landed. Archive waits for a text on its way
//       and is cancelled if that fails
//   P9  while an archiving or a deletion waits the card is closed: every field and button is
//       disabled, also when it is opened again. If it fails the card opens with its texts
//   P10 a text that looks like another row, in all but a tag or in every letter, stays until its
//       own write is confirmed or the user discards it
//
// WAHSS_E2E_WIDTH=390 runs the test at phone width with a touch screen.
// WAHSS_SCREENSHOTS=<folder> saves screenshots, light and dark.

/* global document -- page.evaluate callbacks run in the browser */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, ok, finish, sleep, until } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const WIDTH = Number(process.env.WAHSS_E2E_WIDTH || 1000);
const PHONE = WIDTH < 640;
const SCREENSHOTS = process.env.WAHSS_SCREENSHOTS || '';
if (SCREENSHOTS) mkdirSync(SCREENSHOTS, { recursive: true });
const K = ['K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7', 'K8', 'K9', 'K10'], P = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10', 'P11'], A = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'B1', 'B2', 'B3', 'B4'];
const ID = Object.fromEntries([...K, ...P, ...A].map(n => [n, randomUUID()]));
const PLAN_START = [
  '# E2E-Field-edits – Plan', '', '## Backlog', '',
  ...K.flatMap(n => [`### Card-${n}`, `Text ${n}.`, '- **Type:** task', `- **Id:** ${ID[n]}`, `> - **2026-12-24 09:00 human:** a &lt; b &amp; c ${n}`, '> - **2026-12-23 09:00 code:** the first line', '']),
  ...A.flatMap(n => [`### Card-${n}`, `Text ${n}.`, '- **Type:** task', `- **Id:** ${ID[n]}`, '']),
  ...P.flatMap(n => [`### Card-${n}`, `Text ${n}.`, '- [ ] the first', '- [ ] the second', '- **Type:** task', `- **Id:** ${ID[n]}`, '']),
  '## Doing', '', '## Review', '', '## Later', '', '### Next year', '', '## Waiting', '', '## Done', '',
].join('\n');
const rig = await startRig({ prefix: 'field-edits', projectName: 'E2EFields', planText: PLAN_START });
const chromium = await loadChromium();
let browser = null;
const disk = () => readFileSync(rig.planPath, 'utf8');
const cardOnDisk = (n: string) => disk().split(/^(?=### |## )/m).find(b => b.includes(ID[n])) || '';
const thread = (n: string) => cardOnDisk(n).split('\n').filter(r => r.startsWith('> - **')).map(r => r.replace(/^> - \*\*[^*]*\*\* /, ''));
const items = (n: string) => cardOnDisk(n).split('\n').filter(r => r.startsWith('- ['));

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext(PHONE ? { viewport: { width: WIDTH, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: WIDTH, height: 900 } });
  const page = await ctx.newPage();
  const dialogs: string[] = [];
  const answer = { accept: true };
  page.on('dialog', d => { dialogs.push(d.message()); if (answer.accept) d.accept(); else d.dismiss(); answer.accept = true; });
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(String(e)));
  const panel = page.locator('[data-fidelity="panel"]');
  const C = panel.locator('[data-testid="panel-comments"]');
  const L = panel.locator('[data-testid="panel-checklist"]');
  const newComment = C.locator('[data-testid="panel-comment-new"]');
  const newItem = L.locator('[data-testid="panel-checklist-new"]');
  const commentField = C.locator('textarea[data-testid="panel-comment-edit"]');
  const itemField = L.locator('input[data-testid="panel-checklist-edit"]');
  const box = panel.locator('[data-testid="row-orphan"]');
  const screenshot = async (step: string) => {
    if (!SCREENSHOTS) return;
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await sleep(200);
      await page.screenshot({ path: resolve(SCREENSHOTS, `${step}-${PHONE ? 'phone' : 'desktop'}-${theme === 'dark' ? 'dark' : 'light'}.png`) });
    }
    await page.emulateMedia({ colorScheme: 'light' });
  };
  const errorLine = panel.locator('[data-fidelity="panel-banner-error"]');
  const title = panel.locator('[data-fidelity="panel-field-input"]').first();
  const load = async () => { await page.goto(rig.url, { waitUntil: 'domcontentloaded' }); await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 }); };
  async function open(n: string) {
    await load();
    dialogs.length = 0;
    await page.locator('[data-fidelity="card"]').filter({ hasText: `Card-${n}` }).first().click();
    await panel.waitFor({ timeout: 10000 });
    await sleep(500);
  }
  const closed = () => panel.waitFor({ state: 'detached', timeout: 6000 }).then(() => true, () => false);
  const close = async () => { answer.accept = true; await page.keyboard.press('Escape'); await closed(); };
  const refuseAll = () => page.route('**/api/cards/**', r => (r.request().method() === 'PATCH' ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }) : r.continue()));
  const release = () => page.unroute('**/api/cards/**');
  const editComment = async (text: string) => { await C.getByRole('button', { name: sv.comments.edit }).first().click({ force: true }); await commentField.fill(text); };
  const editItem = async (index: number, text: string) => { await L.getByRole('button', { name: sv.panel.checklistEdit }).nth(index).click({ force: true }); await itemField.fill(text); };
  const cardFromApi = async (n: string) => (await rig.board()).columns.flatMap((c: any) => c.cards).find((c: any) => c.id === ID[n]);
  const patchAsPanel = async (n: string, body: any) => {
    const lock = (await rig.locks()).locks.find((l: any) => l.cardId === ID[n])?.lockId;
    return (await fetch(`${rig.url}/api/cards/E2EFields/${ID[n]}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli', ...(lock && { 'X-Wahss-Lock-Id': lock }) }, body: JSON.stringify(body) })).status;
  };

  // P7. A decoded text, and focus.
  await open('K1');
  await C.getByRole('button', { name: sv.comments.edit }).first().click({ force: true });
  eq(await commentField.inputValue(), 'a < b & c K1', 'P7: the field shows the comment\'s text decoded');
  await page.keyboard.press('Escape');
  await sleep(200); // focus moves once the field is gone
  eq([await commentField.count(), await panel.count(), await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))], [0, 1, sv.comments.edit], 'P7: Escape leaves the field, the panel stays and focus returns to the comment\'s edit button');
  await close();
  await open('P1');
  await L.getByRole('button', { name: sv.panel.checklistEdit }).nth(1).click({ force: true });
  await page.keyboard.press('Escape');
  await sleep(200);
  eq([await itemField.count(), await page.evaluate(() => [document.activeElement?.getAttribute('aria-label'), document.activeElement?.closest('li')?.textContent])], [0, [sv.panel.checklistEdit, 'the second']], 'P7: Escape in the item\'s field returns focus to the same row\'s edit button');
  await close();

  await open('K1');
  await editComment('MY REWRITE');
  await refuseAll();
  await C.locator('[data-testid="panel-comment-save"]').click();
  truthy(await errorLine.waitFor({ timeout: 5000 }).then(() => true, () => false), 'P1 edited comment: the error is in the error line');
  eq([await box.count(), await commentField.count(), thread('K1')[0]], [1, 0, 'a &lt; b &amp; c K1'], 'P1 edited comment: the box shows, the field is closed and the file is untouched');
  eq([await box.locator('textarea').inputValue(), await box.locator('.panel-section-note').allInnerTexts()], ['MY REWRITE', [sv.panel.looseText, sv.panel.looseFrom.replace('{text}', 'a < b & c K1')]], 'P1 edited comment: the box has the text, and says what it was about');
  await newComment.fill('NEW ONE REFUSED');
  await C.locator('[data-testid="panel-comment-add"]').click();
  truthy(await until(async () => (await box.count()) === 2, 5000), 'P1 new comment: it is shown in a box too');
  eq([await newComment.inputValue(), await box.nth(1).locator('textarea').inputValue(), await box.nth(1).getByRole('button').allInnerTexts()], ['', 'NEW ONE REFUSED', [sv.panel.discard, sv.common.retry]], 'P1 new comment: with Discard and Try again, and the field is empty');
  dialogs.length = 0; answer.accept = false;
  await box.first().locator('textarea').focus();
  await page.keyboard.press('Escape');
  await sleep(200);
  eq([dialogs.length, await panel.count(), await box.count()], [0, 1, 2], 'P1: Escape in the box\'s field stays there');
  answer.accept = true;
  if (PHONE) {
    await C.getByRole('button', { name: sv.comments.edit }).first().click({ force: true });
    const heights = await panel.locator('.row-orphan .btn, .comment-edit-actions .btn').evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().height)));
    truthy(heights.length === 6 && heights.every(h => h >= 44), `P1: the buttons in the box and below an edit field are at least 44 px on a touch screen (${heights})`);
    await page.keyboard.press('Escape');
  }
  await box.first().scrollIntoViewIfNeeded();
  await screenshot('box');
  await release();
  await box.first().locator('textarea').focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  truthy(await until(() => thread('K1')[0] === 'MY REWRITE', 5000), 'P1 edited comment: Try again (Cmd/Ctrl+Enter) lands on the same row');
  eq([await panel.count(), thread('K1').length], [1, 2], 'P1 edited comment: the panel stays, and no row was added');
  truthy(await until(async () => (await box.count()) === 1, 5000), 'P1 edited comment: the box is gone when the write has landed');
  await box.locator('[data-testid="row-orphan-discard"]').click();
  eq([await box.count(), thread('K1').length], [0, 2], 'P1 new comment: Discard removes the text, and nothing is sent');
  await close();
  await open('P1');
  await editItem(0, 'the first corrected');
  await refuseAll();
  await page.keyboard.press('Enter');
  truthy(await errorLine.waitFor({ timeout: 5000 }).then(() => true, () => false), 'P1 edited item: the error is in the error line');
  eq([await box.locator('input').inputValue(), items('P1')], ['the first corrected', ['- [ ] the first', '- [ ] the second']], 'P1 edited item: the box has the text, and the file is untouched');
  await newItem.fill('new item refused');
  await L.locator('[data-testid="panel-checklist-add"]').click();
  truthy(await until(async () => (await box.count()) === 2, 5000), 'P1 new item: it is shown in a box too');
  await release();
  await box.nth(1).locator('[data-testid="row-orphan-save"]').click();
  truthy(await until(() => items('P1').join() === '- [ ] the first,- [ ] the second,- [ ] new item refused', 5000), 'P1 new item: Try again lands');
  truthy(await until(async () => (await box.count()) === 1, 5000), 'P1 new item: the box is gone');
  await box.locator('[data-testid="row-orphan-save"]').click();
  truthy(await until(() => items('P1')[0] === '- [ ] the first corrected', 5000), 'P1 edited item: Try again lands on the same row');
  await close();

  await open('K2');
  await editComment('MY TEXT ON A LINE THAT CHANGES');
  eq(await patchAsPanel('K2', { commentKey: (await cardFromApi('K2')).comments[0].key, comment: 'the other one\'s version' }), 200, 'P2: someone else changes the row while the user writes');
  await newComment.fill('HALF-WRITTEN NEW');
  truthy(await box.waitFor({ timeout: 12000 }).then(() => true, () => false), 'P2 comment: a message says the row was changed or deleted');
  eq(await box.locator('textarea').inputValue(), 'MY TEXT ON A LINE THAT CHANGES', 'P2 comment: the user\'s text is still there');
  dialogs.length = 0; answer.accept = false;
  await page.keyboard.press('Escape');
  eq([dialogs.length, await panel.count()], [1, 1], 'P2 comment: the text counts as unsaved');
  await box.locator('[data-testid="row-orphan-save"]').click();
  truthy(await until(() => thread('K2').length === 3 && thread('K2')[0] === 'MY TEXT ON A LINE THAT CHANGES', 5000), 'P2 comment: Save as new puts it first in the thread');
  eq(await newComment.inputValue(), 'HALF-WRITTEN NEW', 'P2 comment: the field for a new comment is untouched');
  eq([thread('K2')[1], await until(async () => (await box.count()) === 0, 5000)], ['the other one\'s version', true], 'P2 comment: the other row is still there, and the message is gone');
  await close();
  await open('P2');
  await editItem(1, 'MY ITEM TEXT');
  eq(await patchAsPanel('P2', { deleteItem: (await cardFromApi('P2')).checklist[1].key }), 200, 'P2: someone else deletes the item while the user writes');
  truthy(await box.waitFor({ timeout: 12000 }).then(() => true, () => false), 'P2 item: the message shows');
  eq(await box.locator('input').inputValue(), 'MY ITEM TEXT', 'P2 item: the user\'s text is still there');
  await box.locator('[data-testid="row-orphan-save"]').click();
  truthy(await until(() => items('P2').join() === '- [ ] the first,- [ ] MY ITEM TEXT', 5000), 'P2 item: Save as new puts it last');
  await close();

  await open('P3');
  await title.fill('Card-P3 new title');
  await newItem.fill('ITEM NOT ADDED');
  await rig.pause(60);
  await page.keyboard.press('ControlOrMeta+Enter');
  await sleep(1500);
  eq([await panel.count(), await newItem.inputValue()], [1, 'ITEM NOT ADDED'], 'P3 Save during a pause: the panel does not close over unsent text');
  await rig.resume();
  truthy(await until(() => cardOnDisk('P3').startsWith('### Card-P3 new title\n'), 8000), 'P3 Save during a pause: the title lands');
  eq([items('P3').length, await panel.count(), await newItem.inputValue()], [2, 1, 'ITEM NOT ADDED'], 'P3 Save: the unsent item was not sent, and is still in the open panel');
  await close();
  await open('K3');
  await newComment.fill('NOT SENT AT ARCHIVING');
  dialogs.length = 0; answer.accept = false;
  await panel.getByRole('button', { name: sv.panel.archive }).click();
  await sleep(800);
  eq([dialogs, cardOnDisk('K3') !== '', await newComment.inputValue()], [[`${sv.panel.confirmArchive.replace('{title}', 'Card-K3')}\n\n${sv.panel.unsentLost}`], true, 'NOT SENT AT ARCHIVING'], 'P3 Archive: the question mentions the unsent text, and no does not archive');
  writeFileSync(rig.planPath, disk().replace(cardOnDisk('K3'), ''), 'utf8');
  truthy(await panel.locator('[data-testid="panel-banner-gone"]').waitFor({ timeout: 12000 }).then(() => true, () => false), 'P3 card gone: the panel stays with the message');
  eq(await newComment.inputValue(), 'NOT SENT AT ARCHIVING', 'P3 card gone: the unsent comment can be copied');
  await close();
  await open('P4');
  await newItem.fill('ITEM WHEN THE CARD BECOMES MARKDOWN');
  writeFileSync(rig.planPath, disk().replace('Text P4.', 'Text P4.\n\nOne more paragraph.'), 'utf8');
  truthy(await panel.locator('[data-testid="panel-markdown"]').waitFor({ timeout: 12000 }).then(() => true, () => false), 'P3 became Markdown: the panel shows the Markdown text');
  dialogs.length = 0; answer.accept = false;
  await page.keyboard.press('Escape');
  eq([dialogs.length, await panel.count()], [1, 1], 'P3 became Markdown: the unsent item still counts as unsaved');
  eq((await box.innerText()).includes(sv.panel.checklistStranded), true, 'P3 became Markdown: the box says why');
  eq([await box.locator('input').inputValue(), await box.getByRole('button').allInnerTexts()], ['ITEM WHEN THE CARD BECOMES MARKDOWN', [sv.panel.discard]], 'P3 became Markdown: the text shows so that it can be copied, and can only be discarded');
  await close();

  await open('K4');
  await rig.pause(60);
  await newComment.fill('NEW DURING THE PAUSE');
  await C.locator('[data-testid="panel-comment-add"]').click();
  await sleep(1000);
  await page.reload();
  await sleep(1200);
  await rig.resume();
  await sleep(3500);
  eq(thread('K4').filter(r => r === 'NEW DURING THE PAUSE').length, 0, 'P4: the page that was reloaded never sent the comment');
  await open('K4');
  eq([await box.locator('textarea').inputValue(), await newComment.inputValue()], ['NEW DURING THE PAUSE', ''], 'P4: the text shows in the box after the reload');
  await box.locator('[data-testid="row-orphan-save"]').click();
  truthy(await until(() => thread('K4')[0] === 'NEW DURING THE PAUSE', 5000), 'P4: and can be sent');
  // The file has the comment before the page has the answer, and a reload would lose it.
  await until(async () => (await box.count()) === 0, 20000);
  await close();
  await open('K4');
  eq([await box.count(), thread('K4').filter(r => r === 'NEW DURING THE PAUSE').length], [0, 1], 'P4: once it has landed the box is gone, and the comment is in the file once');
  await close();

  // The write lands, but the page is reloaded before the answer. The text is kept, the box
  // tells that the card has the same one, and the user decides.
  const boxTexts = () => box.locator('textarea, input').evaluateAll(els => els.map(e => (e as HTMLInputElement).value));
  const wait = async (count: number) => { await until(async () => (await box.count()) === count, 8000); return boxTexts(); };
  for (const [kind, n] of [['comment', 'K9'], ['item', 'P8']] as const) {
    const field = kind === 'comment' ? newComment : newItem, addButton = panel.locator(`[data-testid="panel-${kind === 'comment' ? 'comment' : 'checklist'}-add"]`);
    const inTheFile = (text: string) => cardOnDisk(n).split('\n').filter(r => r.endsWith(text)).length;
    const landWithoutAnswer = async (text: string) => {
      await open(n);
      let held = 0;
      await page.route('**/api/cards/**', async r => { if (r.request().method() !== 'PATCH') return r.continue(); await r.fetch(); held++; });
      await field.fill(text); await addButton.click();
      truthy(await until(() => held === 1 && inTheFile(text) === 1, 8000), `P4 ${kind}: setup, the text is in the file and the page has no answer`);
      // Reloaded first: `release` would send the held write once more.
      await open(n);
      await release();
    };
    await landWithoutAnswer('LANDED ONE');
    eq([await wait(1), await box.locator('[role="status"]').innerText(), await box.getByRole('button').allInnerTexts(), inTheFile('LANDED ONE')],
      [['LANDED ONE'], sv.panel.looseSame, [sv.panel.discard, sv.panel.saveAnyway], 1], `P4 ${kind}: landed without an answer, it is kept, the box tells that the card has the same text, and it is in the file once`);
    await box.scrollIntoViewIfNeeded(); await screenshot(`same-text-${kind}`);
    await box.locator('[data-testid="row-orphan-discard"]').click();
    eq([await wait(0), inTheFile('LANDED ONE')], [[], 1], `P4 ${kind}: Discard removes it, and the file is untouched`);
    await close();
    await landWithoutAnswer('LANDED TWO');
    await wait(1);
    await box.locator('[data-testid="row-orphan-save"]').click();
    eq([await wait(0), await until(() => inTheFile('LANDED TWO') === 2, 8000)], [[], true], `P4 ${kind}: Save anyway gives one more row`);
    await close();
  }

  // P10. Texts that look like another row are never dropped without the user.
  const add = async (text: string) => { await newItem.fill(text); await L.locator('[data-testid="panel-checklist-add"]').click(); };
  const refused = async (count: number, act: () => Promise<unknown>) => { await refuseAll(); await act(); await wait(count); await release(); };
  const retryFirst = async () => { await box.first().locator('[data-testid="row-orphan-save"]').click(); await wait(1); await sleep(800); return boxTexts(); };
  await open('K10');
  await refused(1, async () => { await newComment.fill('Fix `<title>`'); await C.locator('[data-testid="panel-comment-add"]').click(); });
  await refused(2, async () => { await newComment.fill('Fix `<head>`'); await C.locator('[data-testid="panel-comment-add"]').click(); });
  eq([await retryFirst(), thread('K10')[0]], [['Fix `<head>`'], 'Fix `&lt;title>`'], 'P10: a comment is saved, and the one that only differs in its tag is still there');
  eq(await box.locator('[role="status"]').innerText(), sv.panel.looseText, 'P10: … and is not said to be on the card');
  await patchAsPanel('K10', { comment: 'Fix `<body>`' });
  await open('K10');
  eq(await wait(1), ['Fix `<head>`'], 'P10: … also after a reload, and when somebody else has written one like it');
  await close();
  // The new item is the text the first row had before the change that is on its way.
  await open('P9');
  await page.route('**/api/cards/**', async r => { if (r.request().method() !== 'PATCH') return r.continue(); await sleep(800); return r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }); });
  await editItem(0, 'the first, on Monday'); await page.keyboard.press('Enter');
  await add('the first');
  eq((await wait(2)).sort(), ['the first', 'the first, on Monday'], 'P10: a refused change and a new item with the old text of its row: both are there');
  await release();
  eq([await retryFirst(), items('P9').length], [['the first'], 2], 'P10: … and the new one is still there when the change has landed');
  await close();
  await open('P10');
  await refused(1, () => add('same')); await refused(2, () => add('same'));
  eq([await retryFirst(), items('P10').filter(x => x === '- [ ] same').length, await box.locator('[role="status"]').innerText()], [['same'], 1, sv.panel.looseSame], 'P10: two texts that are the same: one is saved, the other is kept and told of');
  await close();
  // A removal lands without its answer, and a new item with the same text is refused.
  await open('P11');
  let sentWrites = 0;
  await page.route('**/api/cards/**', async r => { if (r.request().method() !== 'PATCH') return r.continue(); if (sentWrites++ === 0) await r.fetch(); return r.abort(); });
  await L.getByRole('button', { name: sv.panel.checklistDelete }).first().click({ force: true });
  await add('the first');
  eq([await wait(1), await until(() => items('P11').length === 1, 5000)], [['the first'], true], 'P10: the row is removed, and the new item with its text is kept');
  await release(); await close();

  await open('K5');
  await rig.pause(60);
  await editComment('THE FIRST CORRECTION');
  await C.locator('[data-testid="panel-comment-save"]').click();
  await sleep(1200);
  const commentRow = C.locator('[data-testid="panel-comment"]');
  eq([await commentRow.first().locator('.row-action').count(), (await commentRow.first().locator('.row-wait').innerText()).trim(), await commentRow.nth(1).locator('.row-action').count(), await commentRow.nth(1).locator('.row-wait').count()], [0, sv.status.waitingForCommit, 2, 0], 'P5 comment: the row is locked with the label, the other one can be edited');
  await commentRow.first().scrollIntoViewIfNeeded();
  await screenshot('locked-comment');
  await rig.resume();
  truthy(await until(() => thread('K5')[0] === 'THE FIRST CORRECTION', 8000), 'P5 comment: the edit lands');
  truthy(await until(async () => (await commentRow.first().locator('.row-action').count()) === 2 && (await commentRow.first().locator('.row-wait').count()) === 0, 5000), 'P5 comment: the row is unlocked');
  await editComment('THE SECOND CORRECTION');
  await C.locator('[data-testid="panel-comment-save"]').click();
  truthy(await until(() => thread('K5')[0] === 'THE SECOND CORRECTION', 5000), 'P5 comment: and can be edited again');
  eq([thread('K5').length, await errorLine.count()], [2, 0], 'P5 comment: the row was changed in place, without an error');
  await close();
  await open('P5');
  await rig.pause(60);
  await editItem(0, 'the first corrected');
  await page.keyboard.press('Enter');
  await sleep(1200);
  const itemRow = L.locator('.check-row');
  eq([await itemRow.first().locator('input[type="checkbox"]').isDisabled(), await itemRow.first().locator('.row-action').count(), (await itemRow.first().locator('.row-wait').innerText()).trim()], [true, 0, sv.status.waitingForCommit], 'P5 item: the row is locked with the label');
  await itemRow.first().scrollIntoViewIfNeeded();
  await screenshot('locked-item');
  await itemRow.nth(1).locator('input[type="checkbox"]').click();
  await sleep(300);
  await rig.resume();
  truthy(await until(() => items('P5').join() === '- [ ] the first corrected,- [x] the second', 8000), 'P5 item: the edit and a check on another row land');
  truthy(await until(async () => itemRow.first().locator('input[type="checkbox"]').isEnabled(), 5000), 'P5 item: the row is unlocked');
  await itemRow.first().locator('input[type="checkbox"]').click();
  truthy(await until(() => items('P5')[0] === '- [x] the first corrected', 5000), 'P5 item: and can be checked');
  eq(await errorLine.count(), 0, 'P5 item: without an error');
  await close();

  const archive = panel.getByRole('button', { name: sv.panel.archive });
  const sendComment = C.locator('[data-testid="panel-comment-add"]');
  await open('A1');
  await newComment.fill('TEXT AT A MOVE');
  await panel.locator('[data-fidelity="panel-move"]').click();
  await page.locator('.section-move-menu button:not(:disabled)').last().click();
  const columnOf = async (n: string) => (await rig.board()).columns.find((c: any) => c.cards.some((k: any) => k.id === ID[n]))?.id;
  truthy(await until(async () => (await columnOf('A1')) !== 'backlog', 6000), 'P8 Move: the card is moved');
  await sleep(500);
  eq([dialogs, await newComment.inputValue()], [[], 'TEXT AT A MOVE'], 'P8 Move: does not ask, and the text is still there');
  await close();

  // What the browser has stored for the card: the unsent texts, or null.
  const storedRows = (n: string) => page.evaluate(id => localStorage.getItem(`wahss-rows:E2EFields:${id}`), ID[n]);
  await open('A2');
  await newComment.fill('TEXT AT ARCHIVING');
  truthy((await storedRows('A2'))?.includes('TEXT AT ARCHIVING'), 'P8 Archive: setup, the unsent text is stored');
  await refuseAll();
  await page.route('**/api/cards/**/archive', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }));
  dialogs.length = 0;
  await archive.click();
  truthy(await errorLine.waitFor({ timeout: 5000 }).then(() => true, () => false), 'P8 Archive fails: the error is in the error line');
  eq([dialogs, await newComment.inputValue(), cardOnDisk('A2') !== ''], [[`${sv.panel.confirmArchive.replace('{title}', 'Card-A2')}\n\n${sv.panel.unsentLost}`], 'TEXT AT ARCHIVING', true], 'P8 Archive fails: one question that mentions the text, and the text is still there');
  await page.unroute('**/api/cards/**/archive');
  await release();
  await archive.click();
  truthy(await closed(), 'P8 Archive: the panel closes when the archiving has landed');
  eq([cardOnDisk('A2'), await storedRows('A2')], ['', null], 'P8 Archive: the card is archived, and the text discarded');

  await open('A3');
  await rig.pause(60);
  await newComment.fill('ON ITS WAY AT ARCHIVING');
  await sendComment.click();
  await sleep(500);
  dialogs.length = 0;
  await archive.click();
  await refuseAll();
  await sleep(500);
  await rig.resume();
  truthy(await until(async () => (await errorLine.count()) > 0 && (await errorLine.innerText()).includes(sv.error.archiveTextFailed), 8000), 'P8 Archive with a text on its way that fails: the message says the card was not archived');
  eq([dialogs, cardOnDisk('A3') !== '', await box.locator('textarea').inputValue()], [[sv.panel.confirmArchive.replace('{title}', 'Card-A3')], true, 'ON ITS WAY AT ARCHIVING'], 'P8 ...the card is still in the file and the text in the box');
  await release();
  await close();

  await open('A4');
  await newComment.fill('TEXT AT DELETION');
  truthy((await storedRows('A4'))?.includes('TEXT AT DELETION'), 'P8 Delete: setup, the unsent text is stored');
  dialogs.length = 0;
  await panel.getByRole('button', { name: sv.panel.delete }).click();
  truthy(await closed(), 'P8 Delete: the panel closes');
  eq([dialogs, cardOnDisk('A4'), await storedRows('A4')], [[`${sv.panel.confirmDelete.replace('{title}', 'Card-A4')}\n\n${sv.panel.unsentLost}`], '', null], 'P8 Delete: one question that mentions the text, the card is gone and the text discarded');

  await open('A5');
  await rig.pause(60);
  await newComment.fill('ON ITS WAY WHEN THE CARD VANISHES');
  await sendComment.click();
  await sleep(500);
  writeFileSync(rig.planPath, disk().replace(cardOnDisk('A5'), ''), 'utf8');
  // The board is not read again while a write is waiting, so the message comes with the reply.
  await rig.resume();
  truthy(await panel.locator('[data-testid="panel-banner-gone"]').waitFor({ timeout: 15000 }).then(() => true, () => false), 'P8 card gone with a text on its way: the panel stays');
  truthy(await until(async () => (await box.count()) === 1, 8000), 'P8 card gone: the text shows in the box when the write has failed');
  eq([await box.locator('textarea').inputValue(), await box.getByRole('button').allInnerTexts()], ['ON ITS WAY WHEN THE CARD VANISHES', [sv.panel.discard]], 'P8 card gone: it can be copied, and only discarded');
  await close();

  // The board is read again while a second text is on its way: the panel stays until it has
  // failed.
  await open('B2');
  await page.route('**/api/cards/**', async r => {
    if ((r.request().postData() || '').includes('SECOND ON ITS WAY')) { writeFileSync(rig.planPath, disk().replace(cardOnDisk('B2'), ''), 'utf8'); await sleep(8000); }
    await r.continue();
  });
  await rig.pause(60);
  await newComment.fill('FIRST ON ITS WAY');
  await sendComment.click();
  await newComment.fill('SECOND ON ITS WAY');
  await sendComment.click();
  await rig.resume();
  truthy(await panel.locator('[data-testid="panel-banner-gone"]').waitFor({ timeout: 9000 }).then(() => true, () => false), 'P8 card gone while the text is on its way: the panel stays with the message');
  truthy(await until(async () => (await box.count()) === 1, 12000), 'P8 ...and shows the text when the write has failed');
  await release();
  await close();

  const message = panel.locator('[data-testid="panel-closing"]');
  // Everything in the panel's area that can be written in or pressed right now.
  const enabled = () => panel.locator('.body.flow').evaluate(el => [...el.querySelectorAll('input, textarea, select, button, [contenteditable="true"]')].filter(x => !x.matches(':disabled')).map(x => x.getAttribute('aria-label') || x.getAttribute('data-testid') || x.textContent || x.tagName));
  const checkClosedCard = async (what: string, text: string) => {
    eq([await enabled(), await panel.locator('[data-fidelity="btn-primary"]').isDisabled(), await panel.locator('[data-fidelity="panel-banner-pause"]').count()], [[], true, 0], `P9 ${what}: every field and button is disabled`);
    // The message is in the footer, so it shows however far the panel is scrolled.
    for (const edge of ['top', 'bottom']) {
      await panel.locator('.body.flow').evaluate((el, down) => { el.scrollTop = down ? el.scrollHeight : 0; }, edge === 'bottom');
      eq([await message.allInnerTexts(), await message.evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return document.elementFromPoint(r.x + 5, r.y + r.height / 2) === el; }))], [[text], [true]], `P9 ${what}: the message shows, scrolled to the ${edge}`);
    }
    eq(await Promise.all([title, newComment, panel.locator('[data-fidelity="panel-body-editor"]'), panel.locator('select').first()].map(x => x.evaluate(el => getComputedStyle(el).opacity))), ['0.5', '0.5', '0.5', '0.5'], `P9 ${what}: the fields are dimmed`);
  };
  await open('A6');
  truthy((await enabled()).length > 15, 'P9 CONTROL: fields and buttons are enabled before');
  await rig.pause(90);
  await newComment.fill('ON ITS WAY');
  await sendComment.click();
  await newComment.fill('SEEN AT THE ANSWER');
  await sleep(400);
  await archive.click();
  await sleep(800);
  await checkClosedCard('Archive waits', sv.panel.archivingAfterCommit);
  await panel.locator('.body.flow').evaluate(el => { el.scrollTop = 0; });
  await screenshot('closed-card');
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  truthy(await closed(), 'P9: the panel can be closed');
  await page.locator('[data-fidelity="card"]').filter({ hasText: 'Card-A6' }).first().click();
  await panel.waitFor({ timeout: 10000 });
  await sleep(500);
  await checkClosedCard('opened again', sv.panel.archivingAfterCommit);
  eq(await newComment.inputValue(), 'SEEN AT THE ANSWER', 'P9 opened again: the text is still in the field');
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.keyboard.press('Escape');
  truthy(await closed(), 'P9 opened again: it can be closed');
  eq(dialogs, [], 'P9 opened again: without a question');
  await page.locator('[data-fidelity="card"]').filter({ hasText: 'Card-A6' }).first().click();
  await panel.waitFor({ timeout: 10000 });
  await rig.resume();
  truthy(await until(() => cardOnDisk('A6') === '', 8000), 'P9: the archiving lands');
  truthy(await closed(), 'P9: the panel closes with the card');
  eq([await storedRows('A6'), dialogs], [null, []], 'P9: what the user saw when answering is discarded');

  await open('A7');
  await title.fill('Card-A7 new title');
  await newComment.fill('LEFT IF IT FAILS');
  await rig.pause(90);
  await page.route('**/api/cards/**/archive', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }));
  await archive.click();
  await sleep(800);
  await checkClosedCard('Archive waits in the save step', sv.panel.archivingAfterCommit);
  await page.keyboard.press('Escape');
  await closed();
  await page.locator('[data-fidelity="card"]').filter({ hasText: 'Card-A7' }).first().click();
  await panel.waitFor({ timeout: 10000 });
  await rig.resume();
  truthy(await until(async () => (await errorLine.count()) > 0 && (await errorLine.innerText()).includes('disk full'), 10000), 'P9 fails: the panel that was opened again says so');
  eq([await newComment.isEnabled(), await newComment.inputValue(), await title.inputValue(), cardOnDisk('A7').split('\n')[0]], [true, 'LEFT IF IT FAILS', 'Card-A7 new title', '### Card-A7 new title'], 'P9 fails: the card is open again with its text');
  await page.unroute('**/api/cards/**/archive');
  await close();

  await open('A8');
  await rig.pause(90);
  await panel.getByRole('button', { name: sv.panel.delete }).click();
  await sleep(800);
  await checkClosedCard('Delete waits', sv.panel.deletingAfterCommit);
  await rig.resume();
  truthy(await closed(), 'P9 Delete: the panel closes when it has landed');
  eq(cardOnDisk('A8'), '', 'P9 Delete: the card is gone');

  await open('A9');
  await rig.pause(90);
  await title.fill('Card-A9 MY TITLE');
  await page.keyboard.press('ControlOrMeta+Enter');
  await closed();
  await page.locator('[data-fidelity="card"]').filter({ hasText: 'Card-A9' }).first().click();
  await panel.waitFor({ timeout: 10000 });
  await sleep(400);
  await archive.click();
  await sleep(500);
  writeFileSync(rig.planPath, disk().replace('### Card-A9', '### Card-A9 THE AGENT TITLE'), 'utf8');
  await rig.resume();
  truthy(await until(async () => (await errorLine.count()) > 0 && (await errorLine.innerText()).includes(sv.error.archiveSaveFailed), 10000), 'P9 a waiting title conflicts: the card was not archived, and the message says so');
  eq([cardOnDisk('A9').split('\n')[0], await title.inputValue(), await panel.locator('[data-fidelity="panel-banner-conflict"]').count()], ['### Card-A9 THE AGENT TITLE', 'Card-A9 MY TITLE', 1], 'P9 ...the agent\'s title is still in the file, and the user\'s in the panel with the conflict');
  await close();

  // The user answers yes, the title conflicts, and they write a comment before Keep mine.
  await open('B1');
  await title.fill('Card-B1 MY TITLE');
  await rig.pause(90);
  await archive.click();
  await sleep(500);
  writeFileSync(rig.planPath, disk().replace('### Card-B1', '### Card-B1 THE AGENT'), 'utf8');
  await rig.resume();
  truthy(await panel.locator('[data-fidelity="panel-banner-conflict"]').waitFor({ timeout: 10000 }).then(() => true, () => false), 'P9 conflict in the save step: the banner');
  await newComment.fill('WRITTEN AFTER THE ANSWER');
  dialogs.length = 0; answer.accept = false;
  await panel.getByRole('button', { name: sv.panel.keepMine }).click();
  await sleep(1200);
  eq([dialogs, cardOnDisk('B1') !== '', await newComment.inputValue()], [[`${sv.panel.confirmArchive.replace('{title}', 'Card-B1 MY TITLE')}\n\n${sv.panel.unsentLost}`], true, 'WRITTEN AFTER THE ANSWER'], 'P9 Keep mine: asks about what was written since the answer, and no does not archive');
  await close();

  // The user answers no to the new question: the intent to archive is gone, and the next Keep
  // mine only saves.
  await open('B3');
  await title.fill('Card-B3 MINE');
  await rig.pause(90);
  await archive.click();
  await sleep(500);
  writeFileSync(rig.planPath, disk().replace('### Card-B3', '### Card-B3 AGENT'), 'utf8');
  await rig.resume();
  const conflict = panel.locator('[data-fidelity="panel-banner-conflict"]');
  await conflict.waitFor({ timeout: 10000 });
  await newComment.fill('NEW TEXT');
  answer.accept = false;
  await panel.getByRole('button', { name: sv.panel.keepMine }).click();
  await sleep(800);
  await newComment.fill('');
  writeFileSync(rig.planPath, disk().replace('### Card-B3 AGENT', '### Card-B3 AGENT AGAIN'), 'utf8');
  await conflict.waitFor({ timeout: 10000 });
  dialogs.length = 0;
  await panel.getByRole('button', { name: sv.panel.keepMine }).click();
  truthy(await until(() => cardOnDisk('B3').startsWith('### Card-B3 MINE\n'), 6000), 'P9 no, a new conflict and Keep mine: the title is saved');
  await sleep(800);
  eq([dialogs, cardOnDisk('B3') !== ''], [[], true], 'P9 no, a new conflict and Keep mine: the card is not archived');
  if (await panel.count()) await close();

  // Without a pause the message says what is happening while the server answers.
  await open('B4');
  await page.route('**/api/cards/**', async r => { await sleep(2500); await r.continue(); });
  await archive.click();
  await sleep(400);
  await checkClosedCard('Archive without a pause', sv.panel.archiving);
  truthy(await closed(), 'P9 Archive without a pause: lands');
  await release();

  // An invalid character reference in the file does not bring the page down while a text is on
  // its way.
  writeFileSync(rig.planPath, disk().replace(cardOnDisk('P6'), cardOnDisk('P6').replace('- [ ] the first', '- [ ] the first &#99999999;')), 'utf8');
  await open('P6');
  await rig.pause(60);
  await newItem.fill('one more');
  await L.locator('[data-testid="panel-checklist-add"]').click();
  await sleep(900);
  eq([await panel.count(), await L.locator('.check-row').count()], [1, 3], 'P9 invalid character reference: the panel stays with its items');
  await rig.resume();
  truthy(await until(() => items('P6').length === 3, 8000), 'P9 invalid character reference: the item lands');
  await close();

  // A locked row with its field open says it is waiting.
  await open('P7');
  await rig.pause(60);
  await editItem(1, 'my two');
  await L.getByRole('button', { name: sv.panel.checklistEdit }).first().click({ force: true });
  await itemField.first().fill('the second');
  await itemField.first().press('Enter');
  await sleep(1200);
  await itemField.first().press('Enter');
  eq([await L.locator('.check-row').nth(1).locator('.row-wait').allInnerTexts(), await itemField.inputValue()], [[sv.status.waitingForCommit], 'my two'], 'P9 locked row with an open field: the label shows, and the text is still there');
  await screenshot('locked-open-field');
  await rig.resume();
  await sleep(1500);
  await close();

  await load();
  const menuButton = page.getByRole('button', { name: sv.section.move, exact: true }).first();
  await menuButton.click();
  truthy(await page.locator('.section-move-menu').waitFor({ timeout: 3000 }).then(() => true, () => false), 'P6: the menu of a heading is open');
  const scrolled = await menuButton.evaluate(el => {
    let n: HTMLElement | null = el.parentElement;
    while (n && n.scrollWidth <= n.clientWidth + 50) n = n.parentElement;
    if (!n) return false;
    n.scrollLeft = n.scrollWidth;
    return true;
  });
  truthy(scrolled, 'P6: the board scrolls sideways');
  truthy(await until(async () => (await page.locator('.section-move-menu').count()) === 0, 2000), 'P6: the menu closes when its anchor has been scrolled out of view sideways');

  eq(pageErrors, [], 'no page errors');
  ok('the texts in the row fields');
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

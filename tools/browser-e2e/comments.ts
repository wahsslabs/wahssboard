// The comments in the card panel.
//
// They come last in the panel, newest first, on single-line and Markdown cards alike. Adding,
// editing and deleting are each a write of one line in the file: they do not wait for Save and
// do not touch the card's fields. The server sets the author and the time.
//
// WAHSS_E2E_WIDTH=390 runs the test at phone width with a touch screen.
// WAHSS_SCREENSHOTS=<folder> saves a screenshot per state.
//
//   T0   the board's card shows the number of comments
//   T1   the panel: count, order, the authors' names, the time without seconds and zone, and
//        who edited when
//   T2   a new comment: one line, first, by `human`, without mtime and fields. Nothing counts
//        as unsaved
//   T3   Cmd/Ctrl+Enter in the field sends the comment and does not save the card. A line break
//        becomes <br>
//   T4   edit: Escape leaves the text, Save changes exactly that line and marks it as edited
//   T5   delete: asks first, and only that line goes
//   T6   unsent text counts as unsaved and has a draft of its own: it is still in the field
//        after a reload
//   T7   more than five: the newest five, and a button for the older ones
//   T7b  the Move menu stays when the click scrolls its button into view in a long panel
//   T8   an agent comments on the open, locked card: the comment shows without a banner, and an
//        unsaved title stays
//   T9   a card written in Markdown
//   T10  a comment while writing is paused shows at once and lands when the pause ends
//   M    sizes on a touch screen: at least 44 px targets and 16 px text in the field

/* global document, window -- page.evaluate callbacks run in the browser */
import { mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { startRig, loadChromium, eq, truthy, ok, finish, sleep, until, boxOf } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const NAMES = ['Thread', 'New', 'Quick', 'Change', 'Away', 'Draft', 'Long', 'Agent', 'Pause', 'Without'];
const ID = Object.fromEntries([...NAMES, 'Markdown'].map(n => [n, randomUUID()]));
const commentLine = (time: string, who: string, text: string) => `> - **${time} ${who}:** ${text}`;
const thread = (n: string) => (n === 'Thread' ? [
  '> - **2026-12-24 09:00:30+01:00 human (edited 2026-12-24 09:12 code):** Newest, <strong>changed</strong>',
  commentLine('2026-12-23 16:05', 'code', 'From the agent'),
  commentLine('2026-12-23 11:32', 'terminal', 'From the terminal'),
  commentLine('2026-12-22 08:00', 'anna', 'From an unknown id'),
] : n === 'Long' ? Array.from({ length: 8 }, (_, i) => commentLine(`2026-12-${String(20 - i).padStart(2, '0')} 10:00`, 'code', `Comment ${8 - i}`))
  : n === 'Change' ? [commentLine('2026-12-24 09:00', 'human', 'the second line'), commentLine('2026-12-23 09:00', 'code', 'the first line')]
    : n === 'Away' ? [commentLine('2026-12-24 09:00', 'human', 'the line that stays'), commentLine('2026-12-23 09:00', 'code', 'the line that goes')]
    : []);
const PLAN_START = [
  '# E2E-Comments – Plan', '', '## Backlog', '',
  ...NAMES.flatMap(n => [`### Card-${n}`, `Text ${n}.`, '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${ID[n]}`, ...thread(n), '']),
  '### Card-Markdown', 'line one', '', '- [ ] an item', 'line four', '- **Type:** task', `- **Id:** ${ID.Markdown}`, commentLine('2026-12-24 09:00', 'code', 'On a Markdown card'), '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n');

const rig = await startRig({ team: [{ id: 'code', kind: 'agent', name: 'Robin' }], prefix: 'comments', projectName: 'E2EComments', planText: PLAN_START });
const chromium = await loadChromium();
let browser = null;
const disk = () => readFileSync(rig.planPath, 'utf8');
const lines = () => disk().split('\n');
const cardOnDisk = (n: string) => disk().split(/^(?=### |## )/m).find(b => b.includes(ID[n])) || '';
const threadOnDisk = (n: string) => cardOnDisk(n).split('\n').filter(r => r.startsWith('> - **'));
const WIDTH = Number(process.env.WAHSS_E2E_WIDTH || 1400);
const PHONE = WIDTH < 640;
const SCREENSHOTS = process.env.WAHSS_SCREENSHOTS || '';
if (SCREENSHOTS) mkdirSync(SCREENSHOTS, { recursive: true });
const LINE = /^> - \*\*\d{4}-\d{2}-\d{2} \d{2}:\d{2} human:\*\* /;

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext(PHONE ? { viewport: { width: WIDTH, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: WIDTH, height: 900 } });
  const page = await ctx.newPage();
  const dialogs: string[] = [];
  const answer = { accept: true };
  page.on('dialog', d => { dialogs.push(d.message()); if (answer.accept) d.accept(); else d.dismiss(); answer.accept = true; });
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(String(e)));
  let patches: { status: number; fields: string[] }[] = [];
  page.on('response', r => {
    if (r.request().method() !== 'PATCH' || r.status() === 423) return;
    let fields: string[] = [];
    try { fields = Object.keys(JSON.parse(r.request().postData() || '{}')).sort(); } catch { /* no body */ }
    patches.push({ status: r.status(), fields });
  });
  const panel = page.locator('[data-fidelity="panel"]');
  const section = panel.locator('[data-testid="panel-comments"]');
  const comments = section.locator('[data-testid="panel-comment"]');
  const field = section.locator('[data-testid="panel-comment-new"]');
  const send = section.locator('[data-testid="panel-comment-add"]');
  const title = panel.locator('[data-fidelity="panel-field-input"]').first();
  const cardEl = (t: string) => page.locator('[data-fidelity="card"]').filter({ hasText: t });
  const screenshot = async (step: string) => { if (SCREENSHOTS) await page.screenshot({ path: resolve(SCREENSHOTS, `comments-${PHONE ? 'phone' : 'desktop'}-${step}.png`) }); };
  const load = async () => { await page.goto(rig.url, { waitUntil: 'domcontentloaded' }); await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 }); };
  async function open(n: string) {
    await load();
    patches = [];
    dialogs.length = 0;
    await cardEl(`Card-${n}`).first().click();
    await panel.waitFor({ timeout: 10000 });
    await section.scrollIntoViewIfNeeded();
  }
  const closed = () => panel.waitFor({ state: 'detached', timeout: 10000 }).then(() => true, () => false);
  const texts = () => comments.locator('.comment-text').evaluateAll(els => els.map(e => e.textContent));
  const heads = () => comments.locator('.comment-head').evaluateAll(els => els.map(e => [...e.querySelectorAll(':scope > span:not(.row-actions)')].map(s => s.textContent).join(' ')));

  await load();
  eq((await cardEl('Card-Thread').locator('[data-fidelity="card-comments"]').innerText()).trim(), '4', 'T0: the card shows the number of comments');
  eq(await cardEl('Card-Thread').locator('[data-fidelity="card-comments"]').getAttribute('title'), sv.card.commentsTitle.other.replace('{count}', '4'), 'T0: ...with the number in words in the tooltip');
  eq(await cardEl('Card-Without').locator('[data-fidelity="card-comments"]').count(), 0, 'T0: a card without comments has no counter');

  await open('Thread');
  eq([(await section.locator('h3').innerText()).trim(), (await section.locator('.count').innerText()).trim()], [sv.comments.heading, '4'], 'T1: the heading and the number');
  eq(await texts(), ['Newest, changed', 'From the agent', 'From the terminal', 'From an unknown id'], 'T1: newest first, as in the file');
  eq(await heads(), [`${sv.comments.you} 2026-12-24 09:00 · ${sv.comments.edited}`, 'Robin 2026-12-23 16:05', 'Terminal 2026-12-23 11:32', 'anna 2026-12-22 08:00'],
    'T1: "you", the agent\'s name, the terminal, and an unknown id as it is, with the time without seconds and zone');
  eq(await comments.first().locator('.comment-head span[title]').getAttribute('title'), sv.comments.editedTitle.replace('{time}', '2026-12-24 09:12').replace('{name}', 'Robin'), 'T1: the tooltip says when it was edited and by whom');
  eq(await comments.locator('.comment-head').evaluateAll(els => els.map(e => !!e.querySelector(':scope > svg'))), [true, true, true, false], 'T1: an icon for each known author, none for an unknown id');
  eq(await comments.first().locator('.comment-text strong').count(), 1, 'T1: the text\'s formatting shows');
  eq(await send.isDisabled(), true, 'T1: the button is disabled while the field is empty');
  await screenshot('thread');
  await page.keyboard.press('Escape');
  await closed();

  await open('Thread');
  const size = await section.evaluate(el => {
    const r = (s: string) => el.querySelector(s)!.getBoundingClientRect();
    const style = (s: string) => getComputedStyle(el.querySelector(s)!);
    return { head: Math.round(r('.comment-head').height), button: [Math.round(r('.row-action').width), Math.round(r('.row-action').height)], visible: style('.row-actions').opacity, field: Math.round(r('textarea.panel-input').height), fieldText: style('textarea.panel-input').fontSize, send: Math.round(r('.panel-add .btn').height) };
  });
  if (PHONE) {
    truthy(size.head >= 44 && size.button[0] >= 44 && size.button[1] >= 44 && size.field >= 60 && size.send >= 44, `M: targets are at least 44 px on a touch screen (head ${size.head}, button ${size.button}, field ${size.field}, send ${size.send})`);
    eq([size.visible, size.fieldText], ['1', '16px'], 'M: edit and delete always show on a touch screen, and the field has 16 px text');
  } else {
    eq([size.head, size.button, size.field, size.fieldText, size.visible], [30, [26, 26], 60, '16px', '0'], 'M: head 30 px, button 26 px, field 60 px with 16 px text, and the buttons hidden until the row is hovered');
  }
  eq(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'M: the page does not scroll sideways');
  await page.keyboard.press('Escape');
  await closed();

  await open('New');
  eq([(await section.locator('.panel-section-note').innerText()).trim(), await section.locator('.count').count()], [sv.comments.empty, 0], 'T2: an empty thread says so, without a number');
  await screenshot('empty');
  const before2 = lines();
  await field.fill('My first comment');
  await send.click();
  truthy(await until(() => threadOnDisk('New').length === 1, 5000), 'T2: the comment is in the file');
  await until(() => patches.length > 0, 3000);
  eq([LINE.test(threadOnDisk('New')[0]), threadOnDisk('New')[0].replace(LINE, ''), lines().length - before2.length], [true, 'My first comment', 1], 'T2: one line, by human, with the server\'s time, and nothing else in the file changed');
  eq(lines().filter(r => !r.startsWith('> - **')), before2.filter(r => !r.startsWith('> - **')), 'T2: every other line is untouched');
  eq(patches, [{ status: 200, fields: ['comment'] }], 'T2: one PATCH with only the comment, no mtime and no fields');
  truthy(await until(async () => (await texts()).join() === 'My first comment' && (await heads())[0].startsWith(`${sv.comments.you} 20`), 6000), 'T2: the thread shows it as the user\'s own, with a time');
  eq([await field.inputValue(), (await section.locator('.count').innerText()).trim()], ['', '1'], 'T2: the field is empty and the number is 1');
  await page.keyboard.press('Escape');
  truthy(await closed(), 'T2: the panel closes');
  eq(dialogs, [], 'T2: the comment is saved, so no question about discarding');
  truthy(await until(async () => (await cardEl('Card-New').locator('[data-fidelity="card-comments"]').count()) === 1, 8000), 'T2: the board\'s card has got its counter');

  await open('Quick');
  await title.fill('Unsaved title');
  await field.click();
  await page.keyboard.type('line one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('line two');
  await page.keyboard.press('ControlOrMeta+Enter');
  truthy(await until(() => threadOnDisk('Quick').length === 1, 5000), 'T3: Cmd/Ctrl+Enter sends the comment');
  await sleep(500);
  eq([threadOnDisk('Quick')[0].replace(LINE, ''), cardOnDisk('Quick').startsWith('### Card-Quick\n'), await panel.count(), await title.inputValue()], ['line one<br>line two', true, 1, 'Unsaved title'],
    'T3: the line break is <br> on the same line, and the card was not saved: the title is still unsaved in the open panel');
  eq(patches, [{ status: 200, fields: ['comment'] }], 'T3: only the comment was sent');
  answer.accept = true;
  await page.keyboard.press('Escape');
  await closed();

  await open('Change');
  const editButton = () => comments.first().getByRole('button', { name: sv.comments.edit });
  await editButton().click({ force: true });
  const rowField = comments.first().locator('textarea.panel-input');
  eq(await rowField.inputValue(), 'the second line', 'T4: the field has the comment\'s text');
  await rowField.fill('something other');
  await page.keyboard.press('Escape');
  eq([await rowField.count(), await panel.count(), threadOnDisk('Change')[0].endsWith('the second line')], [0, 1, true], 'T4: Escape leaves the text as it was, and the panel stays');
  await editButton().click({ force: true });
  await rowField.fill('the second line, corrected');
  await screenshot('edit');
  const before4 = lines();
  await comments.first().locator('[data-testid="panel-comment-save"]').click();
  truthy(await until(() => threadOnDisk('Change')[0].endsWith('the second line, corrected'), 5000), 'T4: Save changes the text in the file');
  const after4 = lines();
  eq([after4.length, after4.filter((r, i) => r !== before4[i]).length, /^> - \*\*2026-12-24 09:00 human \(edited \d{4}-\d{2}-\d{2} \d{2}:\d{2} human\):\*\* the second line, corrected$/.test(threadOnDisk('Change')[0])], [before4.length, 1, true],
    'T4: exactly that line changed. Author and time are kept, and the line is marked as edited');
  truthy(await until(async () => (await heads())[0].endsWith(`· ${sv.comments.edited}`) && (await texts())[0] === 'the second line, corrected', 6000), 'T4: the thread shows the new text, marked as edited');
  await page.keyboard.press('Escape');
  await closed();

  await open('Away');
  const before5 = lines();
  answer.accept = false;
  await comments.nth(1).getByRole('button', { name: sv.comments.delete }).click({ force: true });
  await sleep(400);
  eq([dialogs, threadOnDisk('Away').length], [[sv.comments.confirmDelete], 2], 'T5: deleting asks first, and no deletes nothing');
  await comments.nth(1).getByRole('button', { name: sv.comments.delete }).click({ force: true });
  truthy(await until(() => threadOnDisk('Away').length === 1, 5000), 'T5: yes deletes the comment');
  eq(lines(), before5.filter(r => !r.endsWith('the line that goes')), 'T5: only that line is gone');
  truthy(await until(async () => (await texts()).join() === 'the line that stays', 6000), 'T5: the thread shows the one that is left');
  await page.keyboard.press('Escape');
  await closed();

  await open('Draft');
  await field.fill('half-written thought');
  dialogs.length = 0;
  answer.accept = false;
  await page.keyboard.press('Escape');
  eq([dialogs.length, await panel.count(), await field.inputValue()], [1, 1, 'half-written thought'], 'T6: unsent text counts as unsaved: closing asks, and no keeps it');
  await open('Draft');
  eq(await field.inputValue(), 'half-written thought', 'T6: after a reload the text is still in the field');
  eq([await panel.locator('[data-fidelity="panel-banner-draft"]').count(), threadOnDisk('Draft').length], [0, 0], 'T6: ...without a question about restoring, and nothing was sent');
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  truthy(await closed(), 'T6: yes closes');
  await open('Draft');
  eq([dialogs.length, await field.inputValue()], [0, ''], 'T6: what was discarded does not come back');
  await page.keyboard.press('Escape');
  await closed();

  await open('Long');
  const older = section.locator('[data-testid="panel-comments-older"]');
  eq([await texts(), (await older.innerText()).trim(), (await section.locator('.count').innerText()).trim()], [['Comment 8', 'Comment 7', 'Comment 6', 'Comment 5', 'Comment 4'], sv.comments.showOlder.replace('{count}', '3'), '8'],
    'T7: the newest five, the button says how many are older, and the number counts all');
  await screenshot('long');
  await older.click();
  eq([(await texts()).length, await older.count()], [8, 0], 'T7: the button shows the rest and disappears');
  await page.keyboard.press('Escape');
  await closed();

  // T7b. With the comments the panel is taller than the window. The click on Move scrolls the
  // button into view, and the scroll event comes after the click: the menu must stay.
  await open('Long');
  truthy(await panel.locator('.body.flow').evaluate(el => el.scrollHeight > el.clientHeight), 'T7b: the panel scrolls');
  await panel.locator('.body.flow').evaluate(el => { el.scrollTop = 0; });
  await panel.locator('[data-fidelity="panel-move"]').click();
  await sleep(600);
  eq(await page.locator('.section-move-menu').count(), 1, 'T7b: the Move menu stays when the click has scrolled its button into view');
  const button = await boxOf(panel.locator('[data-fidelity="panel-move"]'));
  const menu = await boxOf(page.locator('.section-move-menu'));
  truthy(!!button && !!menu && Math.min(Math.abs(menu.y - (button.y + button.height)), Math.abs(menu.y + menu.height - button.y)) < 12, 'T7b: ...next to the button where it is now');
  await panel.locator('.body.flow').evaluate(el => { el.scrollTop = 0; });
  truthy(await until(async () => (await page.locator('.section-move-menu').count()) === 0, 2000), 'T7b: scrolling the button out of sight closes the menu');
  await page.keyboard.press('Escape');
  await closed();

  await open('Agent');
  await title.fill('My unsaved title');
  truthy(await until(async () => (await rig.locks()).locks.some((l: any) => l.cardId === ID.Agent), 5000), 'T8: the card is locked by the panel');
  const agent = await fetch(`${rig.url}/api/cards/E2EComments/${ID.Agent}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' }, body: JSON.stringify({ comment: 'Status from the agent' }) });
  eq(agent.status, 200, 'T8: the agent\'s comment does not need the card\'s lock');
  truthy(await until(async () => (await texts()).join() === 'Status from the agent', 12000), 'T8: the comment shows in the open panel');
  eq([(await heads())[0].startsWith('Robin 20'), await title.inputValue(), await page.locator('[data-fidelity="panel-banner-conflict"]').count(), await page.locator('[data-fidelity="pending-update"]').count()], [true, 'My unsaved title', 0, 0],
    'T8: as the agent\'s, with the user\'s title kept and without a banner');
  await page.keyboard.press('ControlOrMeta+Enter');
  truthy(await closed(), 'T8: the title is saved');
  truthy(await until(() => cardOnDisk('Agent').startsWith('### My unsaved title\n'), 5000) && threadOnDisk('Agent').length === 1, 'T8: both the title and the agent\'s comment are in the file');

  await open('Markdown');
  eq([await panel.locator('[data-testid="panel-markdown"]').count(), await texts()], [1, ['On a Markdown card']], 'T9: the Markdown card has its comments below the text');
  const before9 = lines();
  await field.fill('One more');
  await send.click();
  truthy(await until(() => threadOnDisk('Markdown').length === 2, 5000), 'T9: the comment is in the file');
  eq([lines().filter(r => !r.startsWith('> - **')), threadOnDisk('Markdown')[0].replace(LINE, '')], [before9.filter(r => !r.startsWith('> - **')), 'One more'], 'T9: first in the thread, and the card\'s text is untouched');
  await page.keyboard.press('Escape');
  await closed();

  await open('Pause');
  await rig.pause(300);
  await field.fill('Written during a commit');
  await send.click();
  truthy(await until(async () => (await texts()).join() === 'Written during a commit', 3000), 'T10: the comment shows in the thread at once');
  eq([await comments.first().locator('.row-action').count(), await field.inputValue()], [0, ''], 'T10: ...without edit and delete while it waits, and the field is empty');
  await sleep(2500);
  eq(threadOnDisk('Pause').length, 0, 'T10: the file waits during the pause');
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  truthy(await closed(), 'T10: the panel can be closed while it waits');
  eq(dialogs, [], 'T10: ...without a question');
  await rig.resume();
  truthy(await until(() => threadOnDisk('Pause').length === 1, 8000), 'T10: the comment lands when the pause ends');

  eq(pageErrors, [], 'no page errors');
  ok(`the comments (${WIDTH} px)`);
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

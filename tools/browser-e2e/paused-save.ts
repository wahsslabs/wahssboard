// Saves that wait while writing is paused.
//
// While a commit is under way the project's hook pauses writing, and the server answers 423
// with `pause`. A save from the panel then waits instead of failing: the panel closes, the card
// shows the new values and a note that it is waiting, and the PATCH is sent when the pause
// ends.
//
// A commit hook may rewrite PLAN.md during the commit. The waiting PATCH carries the mtime from
// before the pause and gets a 409, so the board must tell "the same content written again" from
// "someone else changed something".
//
//   S1     save during a pause; at 375 px nothing overflows
//   S3     the lock's heartbeat follows the save, not the panel
//   S2     the card opened again while waiting: the waiting values, no draft banner, no dialogs
//   S4     the pause ends: the text is on disk, and the note, the draft and the lock are gone
//   S5     the card opened after the landing: no banner, no dialog
//   S9     a double Cmd+Enter gives exactly one PATCH
//   S8     bold text while waiting: the landing syncs the form, so closing asks nothing
//   S4b    the file rewritten with the same content: a 409, and the retry lands
//   S6a    a change to another card: the retry lands, and the other change is kept
//   S6b    a change to the same field: not saved, a draft is kept, the disk is untouched
//   S6b2   a change to another field of the same card: the save lands and both changes are kept
//   S6c    the card deleted on disk is never brought back
//   S10a   two saves on different cards in the same pause: both land
//   S10b   two saves on the same card in the same pause: the last one wins
//   S10c   the save fails while the card is open again: the conflict banner, and Keep mine
//          lands
//   S10c2  the file changes another field while the card is open again: the panel shows the
//          file's text, nothing counts as changed, and the next save does not send that text
//   S10c3  the file changes both title and text: a conflict in the title only
//   S12    title and text wait in separate saves and the file changes the title: the text
//          lands, the title stays in the draft
//   S11    a newer draft survives the landing of the first save
//   S7     Cmd+Enter and Escape within 100 ms, then a reload: the draft banner has the text

/* global document, window, KeyboardEvent -- page.evaluate callbacks run in the browser */
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, ok, finish, sleep, until, boxOf } from './rig.ts';

// Every card has a stored id. Without one the server refuses a changed title, since an id
// derived from the title would change with it.
const cardLines = (name, text) => [
  `### ${name}`, text, '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, '',
];
const NAMES = ['Alfa', 'Bravo', 'Charlie', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'Juliett', 'Kilo',
  'Lima', 'Mike', 'November', 'Oscar', 'Papa', 'Quebec', 'Romeo', 'Sierra', 'Tango'];
const PLAN_START = [
  '# E2E-Pause – Plan', '', 'Last updated: 2026-08-05 09:00', '', '---', '',
  '## 📋 Backlog', '',
  ...NAMES.flatMap(n => cardLines(n, `Description ${n}.`)),
  '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
].join('\n') + '\n';

const rig = await startRig({ prefix: 'paused-save', projectName: 'E2EPause', planText: PLAN_START });
const chromium = await loadChromium();
let browser = null;

const disk = () => readFileSync(rig.planPath, 'utf8');
// An external write straight to disk: new content and a new mtime, without touching the
// server's lock or pause.
async function writeExternally(text) { await sleep(40); writeFileSync(rig.planPath, text, 'utf8'); }
const idOf = async (title) => (await rig.board()).columns.flatMap(c => c.cards).find(c => c.title === title)?.id;

try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const consoleErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push(String(e)));
  const dialogs = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  const patches = []; // { status, t, fields } per PATCH reply
  page.on('response', r => {
    if (r.request().method() !== 'PATCH') return;
    let fields = [];
    try { fields = Object.keys(JSON.parse(r.request().postData() || '{}')).filter(k => k !== 'mtime').sort(); } catch { /* no body */ }
    patches.push({ status: r.status(), t: Date.now(), fields });
  });
  const conflict = page.locator('[data-fidelity="panel-banner-conflict"]');
  const editorText = async () => (await page.locator('.html-editor').innerText()).trim();
  // Waits for an element without throwing, so that one failure does not hide the rest.
  const visible = (loc, ms) => loc.waitFor({ timeout: ms }).then(() => true, () => false);
  const conflictFields = async () => ((await conflict.count()) ? (await page.locator('[data-fidelity="panel-banner-conflict-fields"]').innerText()).trim() : '');

  const panel = page.locator('[data-fidelity="panel"]');
  const cardEl = (title) => page.locator('[data-fidelity="card"]').filter({ hasText: title });
  const titleField = page.locator('[data-fidelity="panel-field-input"]');
  const hasDraft = (id) => page.evaluate(i => localStorage.getItem(`wahss-draft:E2EPause:${i}`) !== null, id);
  const draftBanner = page.locator('[data-fidelity="panel-banner-draft"]');

  async function load() {
    await page.goto(rig.url, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });
  }
  async function open(title) {
    await cardEl(title).first().click();
    await panel.waitFor({ timeout: 10000 });
    await sleep(600); // the card's lock is taken asynchronously when it opens
  }
  async function closed() { await panel.waitFor({ state: 'detached', timeout: 10000 }); }
  async function saveDuringPause(title, newTitle) {
    await open(title);
    await titleField.fill(newTitle);
    await rig.pause(300);
    await page.keyboard.press('ControlOrMeta+Enter');
    await closed();
    await sleep(2600); // at least one round of 423 (the client retries every 2 s)
  }
  async function endPause() { await rig.resume(); }

  await load();
  const aId = await idOf('Alfa');

  await open('Alfa');
  await titleField.fill('Alfa NEW');
  await page.locator('.html-editor').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Bold text');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+b');
  await sleep(150);
  await rig.pause(300);
  await page.keyboard.press('ControlOrMeta+Enter');
  await closed();
  const t0 = Date.now(); // from here the save goes on without the panel
  await cardEl('Alfa NEW').first().waitFor({ timeout: 5000 });
  ok('S1: the panel closed itself and the card shows the new title');
  await cardEl('Alfa NEW').locator('[data-fidelity="card-pending"]').waitFor({ timeout: 8000 });
  eq(await cardEl('Alfa NEW').locator('[data-fidelity="card-pending"]').count(), 1, 'S1: the card has the note that it is saved after the commit');
  eq(await page.locator('[data-fidelity="pause-wait"]').count(), 0, 'S1: no pause banner on the board');
  eq(await page.locator('[data-fidelity="panel-banner-pause"]').count(), 0, 'S1: no pause line in the panel');
  eq((await page.locator('[data-fidelity="toolbar-pause-wait"]').innerText()).trim(), 'väntar på commit',
    'S1: the toolbar says it is waiting for the commit, not that it is saving');
  truthy(disk().includes('### Alfa\n') && !disk().includes('Alfa NEW'), 'S1: the disk is untouched during the pause');
  truthy((await rig.locks()).locks.some(l => l.cardId === aId), 'S1: the save keeps the card\'s lock');
  truthy(await hasDraft(aId), 'S1: the draft was written when the save started');

  // Phone width: the note fits in the card and the page does not overflow.
  await page.setViewportSize({ width: 375, height: 812 });
  await sleep(400);
  const chip = cardEl('Alfa NEW').locator('[data-fidelity="card-pending"]');
  await chip.scrollIntoViewIfNeeded();
  const cb = await boxOf(chip);
  const kb = await boxOf(cardEl('Alfa NEW').first());
  truthy(cb && kb && cb.x >= kb.x - 0.5 && cb.x + cb.width <= kb.x + kb.width + 0.5, `S1/375: the note fits within the card's width (note ${JSON.stringify(cb)}, card ${JSON.stringify(kb)})`);
  eq(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, 'S1/375: no horizontal overflow of the page');
  await page.setViewportSize({ width: 1400, height: 900 });
  await sleep(300);

  // S3. The panel's own heartbeat ended with the panel. Without one that follows the save, the
  // lock would keep its old expiry, at most 90 s after the last renewal. With it, the lock is
  // renewed 30 s after the panel closed and expires about 120 s after that. Measure this before
  // S2, since opening the card again takes the lock anew and would hide a fault.
  const wait = t0 + 34000 - Date.now();
  if (wait > 0) await sleep(wait);
  const lock = (await rig.locks()).locks.find(l => l.cardId === aId);
  truthy(lock && lock.expiresAt > t0 + 100000,
    `S3: the save renewed the lock after the panel closed (expiresAt - closing = ${lock ? Math.round((lock.expiresAt - t0) / 1000) : '?'} s, should be > 100)`);

  dialogs.length = 0;
  await open('Alfa NEW');
  eq(await titleField.inputValue(), 'Alfa NEW', 'S2: the panel shows the waiting values');
  truthy((await page.locator('.html-editor').innerHTML()).includes('Bold text'), 'S2: the description is the waiting one');
  await sleep(800); // longer than the autosave's debounce
  eq(await draftBanner.count(), 0, 'S2: no draft banner for the user\'s own waiting save');
  truthy(await hasDraft(aId), 'S2: the draft is still there after the autosave\'s debounce (the safety net)');
  await page.keyboard.press('Escape');
  await closed();
  eq(dialogs, [], 'S2: closing gives no dialogs');
  truthy(await hasDraft(aId), 'S2: the draft survives a clean close while the save is waiting');

  await endPause();
  truthy(await until(() => disk().includes('### Alfa NEW'), 5000), 'S4: the disk has the new title within 5 s');
  truthy(disk().includes('<b>Bold text</b>') || disk().includes('<strong>Bold text</strong>'), 'S4: the disk has the new description');
  eq(await rig.pauseState().then(p => p.paused), false, 'S4: the pause has ended');
  truthy(await until(async () => (await cardEl('Alfa NEW').locator('[data-fidelity="card-pending"]').count()) === 0, 4000), 'S4: the note is gone');
  truthy(await until(async () => !(await hasDraft(aId)), 3000), 'S4: the draft is gone from localStorage');
  truthy(await until(async () => !(await rig.locks()).locks.some(l => l.cardId === aId), 4000), 'S4: the card\'s lock is released');
  truthy(await until(async () => (await page.locator('[data-fidelity="toolbar-pause-wait"]').count()) === 0, 4000), 'S4: the toolbar\'s text about waiting is gone');

  // S5. The server turns <b> into <strong>, so a draft left behind with <b> would differ from
  // the landed card and give a draft banner.
  dialogs.length = 0;
  await open('Alfa NEW');
  await sleep(700);
  eq(await draftBanner.count(), 0, 'S5: no draft banner after the landing');
  await page.keyboard.press('Escape');
  await closed();
  eq(dialogs, [], 'S5: no dialog');

  // S9. Both key presses in the same tick, before the next render, as when a key repeats. In a
  // later tick the second save would have seen that nothing had changed; here only the guard
  // against double saves stops it.
  await open('Juliett');
  await titleField.fill('Juliett NEW');
  await rig.pause(300);
  patches.length = 0;
  await page.evaluate(() => {
    const ev = () => new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(ev());
    window.dispatchEvent(ev());
  });
  await closed();
  await sleep(2600);
  await endPause();
  truthy(await until(() => disk().includes('### Juliett NEW'), 6000), 'S9: the save landed');
  await sleep(1500);
  eq(patches.filter(p => p.status === 200).length, 1, 'S9: exactly one successful PATCH despite the double Cmd+Enter');

  dialogs.length = 0;
  await open('Kilo');
  await page.locator('.html-editor').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Kilo text');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+b');
  await sleep(150);
  await rig.pause(300);
  await page.keyboard.press('ControlOrMeta+Enter');
  await closed();
  await sleep(2600);
  await open('Kilo'); // while waiting: shows the waiting values (<b>)
  eq(await draftBanner.count(), 0, 'S8: no draft banner when opened again while waiting');
  await endPause();
  truthy(await until(() => disk().includes('<strong>Kilo text</strong>'), 6000), 'S8: landed, and the server turned <b> into <strong>');
  await sleep(900); // the landing syncs the form, and the autosave's debounce has passed
  await page.keyboard.press('Escape');
  await closed();
  eq(dialogs, [], 'S8: closing after the landing asks nothing, the form was synced with the landed card');

  // S4b. The client reads again after the 409, sees that the card is unchanged and sends the
  // PATCH once more with the new mtime.
  dialogs.length = 0;
  await saveDuringPause('Golf', 'Golf NEW');
  patches.length = 0;
  await writeExternally(disk());
  await endPause();
  truthy(await until(() => disk().includes('### Golf NEW'), 8000), 'S4b: the save landed although the file was rewritten');
  await sleep(700); // the reply to the last PATCH arrives after the disk was written
  eq(patches.map(p => p.status).filter(s => s !== 423), [409, 200], 'S4b: a 409 after the pause, then a retry that lands');
  eq(await page.locator('[data-fidelity="card-pending-failed"]').count(), 0, 'S4b: no note about a failed save');
  eq(await cardEl('Golf NEW').locator('[data-fidelity="card-pending"]').count(), 0, 'S4b: the waiting note is gone');

  await saveDuringPause('Bravo', 'Bravo NEW');
  await writeExternally(disk().replace('Description Charlie.', 'Charlie OUTSIDE.'));
  truthy(disk().includes('Charlie OUTSIDE.'), 'S6a: the external write changed the file');
  await endPause();
  truthy(await until(() => disk().includes('### Bravo NEW'), 8000), 'S6a: the save landed despite a change to another card');
  truthy(disk().includes('Charlie OUTSIDE.'), 'S6a: the other change is still on disk');
  await sleep(800);
  eq(await page.locator('[data-fidelity="card-pending-failed"]').count(), 0, 'S6a: no note about a failed save');
  // The board must have read again after the retry, so the other card's change shows in the
  // panel.
  await open('Charlie');
  truthy((await page.locator('.html-editor').innerText()).includes('Charlie OUTSIDE.'), 'S6a: the board read again and the other card shows the external text');
  await page.keyboard.press('Escape');
  await closed();

  dialogs.length = 0;
  const eId = await idOf('Echo');
  await saveDuringPause('Echo', 'Echo NEW');
  // The same field, not only the same card. Another field is no conflict; that case is S6b2.
  await writeExternally(disk().replace('### Echo', '### Echo OUTSIDE'));
  await endPause();
  await sleep(6000);
  truthy(!disk().includes('Echo NEW'), 'S6b: the save was not written over someone else\'s change');
  truthy(disk().includes('### Echo OUTSIDE'), 'S6b: the external change is still there');
  eq(await cardEl('Echo').locator('[data-fidelity="card-pending-failed"]').count(), 1, 'S6b: the card has the note that it was not saved');
  truthy(await hasDraft(eId), 'S6b: the draft is still there');
  await open('Echo');
  eq(await page.locator('[data-fidelity="card-pending-failed"]').count(), 0, 'S6b: the note goes away when the card is opened');
  await draftBanner.waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Återställ' }).click();
  eq(await titleField.inputValue(), 'Echo NEW', 'S6b: the draft banner has the saved text');
  truthy(await visible(conflict, 3000), 'S6b: the restored field conflicts with the file\'s, and the banner shows at once');
  await page.keyboard.press('Escape');
  await closed(); // the question about discarding is accepted

  // S6b2. The save carries only the title, so the retry lands and the other text is kept.
  dialogs.length = 0;
  const qId = await idOf('Quebec');
  await saveDuringPause('Quebec', 'Quebec NEW');
  patches.length = 0;
  await writeExternally(disk().replace('Description Quebec.', 'Quebec OUTSIDE.'));
  await endPause();
  truthy(await until(() => disk().includes('### Quebec NEW'), 8000), 'S6b2: the save landed although another field had changed in the file');
  truthy(disk().includes('Quebec OUTSIDE.'), 'S6b2: the other change is still there');
  await sleep(800);
  eq(patches.filter(p => p.status !== 423).map(p => [p.status, p.fields]), [[409, ['title']], [200, ['title']]], 'S6b2: a 409, then a retry with only the title');
  eq(await page.locator('[data-fidelity="card-pending-failed"]').count(), 0, 'S6b2: no note about a failed save');
  truthy(await until(async () => !(await hasDraft(qId)), 3000), 'S6b2: the draft is cleaned up');
  await open('Quebec NEW');
  eq([await draftBanner.count(), await conflict.count(), await editorText()], [0, 0, 'Quebec OUTSIDE.'], 'S6b2: no banner, and the panel shows the other text');
  await page.keyboard.press('Escape');
  await closed();
  eq(dialogs, [], 'S6b2: no question');

  await saveDuringPause('Foxtrot', 'Foxtrot NEW');
  await writeExternally(disk().replace(/### Foxtrot\n[^#]*?(?=### )/, ''));
  truthy(!disk().includes('Foxtrot'), 'S6c: the card was deleted on disk');
  await endPause();
  await sleep(6000);
  truthy(!disk().includes('Foxtrot'), 'S6c: the card was not brought back on disk');
  eq(await page.locator('[data-fidelity="card"]').filter({ hasText: 'Foxtrot' }).count(), 0, 'S6c: the card is no longer on the board');

  // S10a. The second save is queued behind the first and has never seen a 423 itself, but it
  // carries the mtime from before the pause all the same. Each gets its own 409 and compares
  // its own fields with the file before it is sent again: after a retry a save does not borrow
  // the previous one's mtime (src/lib/api.ts).
  await saveDuringPause('Lima', 'Lima NEW');
  await open('Mike');
  await titleField.fill('Mike NEW');
  await page.keyboard.press('ControlOrMeta+Enter');
  await closed();
  await sleep(2600);
  patches.length = 0;
  await writeExternally(disk());
  await endPause();
  truthy(await until(() => disk().includes('### Lima NEW') && disk().includes('### Mike NEW'), 10000),
    'S10a: both saves landed although the file was rewritten');
  await sleep(700);
  eq(patches.map(p => p.status).filter(s => s !== 423), [409, 200, 409, 200], 'S10a: each gets its 409 and its retry, and both land');
  eq(await page.locator('[data-fidelity="card-pending-failed"]').count(), 0, 'S10a: no note about a failed save');

  await saveDuringPause('November', 'November ONE');
  await open('November ONE');
  await titleField.fill('November TWO');
  await page.keyboard.press('ControlOrMeta+Enter');
  await closed();
  await sleep(2600);
  patches.length = 0;
  await writeExternally(disk());
  await endPause();
  truthy(await until(() => disk().includes('### November TWO'), 10000), 'S10b: the last save won on disk');
  await sleep(700);
  eq(patches.map(p => p.status).filter(s => s !== 423), [409, 200, 409, 200], 'S10b: each gets its 409 and its retry, and both land');
  eq(await page.locator('[data-fidelity="card-pending-failed"]').count(), 0, 'S10b: no note about a failed save when no one else changed the card');

  // S10c. The save no longer belongs to the panel, so the panel's ordinary error handling never
  // runs. Without a message the form would show the new text as if nothing had happened, and
  // closing would ask about discarding, where a yes deletes the draft.
  dialogs.length = 0;
  const oId = await idOf('Oscar');
  await saveDuringPause('Oscar', 'Oscar NEW');
  await open('Oscar NEW');
  await sleep(500);
  await writeExternally(disk().replace('### Oscar', '### Oscar OUTSIDE'));
  await endPause();
  await page.locator('[data-fidelity="panel-banner-conflict"]').waitFor({ timeout: 10000 });
  ok('S10c: the conflict banner shows in the reopened panel when the save fails');
  eq(await titleField.inputValue(), 'Oscar NEW', 'S10c: the form keeps the saved text');
  truthy(await hasDraft(oId), 'S10c: the draft is still there');
  eq(await cardEl('Oscar').locator('[data-fidelity="card-pending-failed"]').count(), 0, 'S10c: no second note behind an open panel');
  truthy(!disk().includes('Oscar NEW') && disk().includes('### Oscar OUTSIDE'), 'S10c: the disk is untouched until the user chooses');
  await page.getByRole('button', { name: 'Behåll min, skriv över' }).click();
  await closed();
  // "Keep mine, overwrite" means just that: the user's title wins over the other one.
  truthy(await until(() => disk().includes('### Oscar NEW'), 6000), 'S10c: Keep mine lands');
  eq(dialogs, [], 'S10c: no dialogs');

  // S10c2. The title waits, the card is open again, and someone else changes the text. After
  // the landing the panel must show that text and count nothing as changed, or the next save
  // would write the old text back.
  dialogs.length = 0;
  await saveDuringPause('Romeo', 'Romeo NEW');
  await open('Romeo NEW');
  await writeExternally(disk().replace('Description Romeo.', 'Romeo OUTSIDE.'));
  await endPause();
  truthy(await until(() => disk().includes('### Romeo NEW'), 8000), 'S10c2: the save landed');
  truthy(await until(async () => (await editorText()) === 'Romeo OUTSIDE.', 8000), 'S10c2 (c1): the reopened panel shows the other text');
  eq([await conflict.count(), await titleField.inputValue()], [0, 'Romeo NEW'], 'S10c2: no banner, the title is as it was saved');
  // c1: a new value in a third field, and Save. Only that field is sent.
  patches.length = 0;
  await panel.locator('select').first().selectOption('high');
  await page.keyboard.press('ControlOrMeta+Enter');
  await closed();
  truthy(await until(() => disk().includes('- **Value:** high') && disk().includes('### Romeo NEW\nRomeo OUTSIDE.'), 5000), 'S10c2 (c1): the value lands, and the other text is not overwritten');
  await sleep(400);
  eq(patches.filter(p => p.status !== 423).map(p => [p.status, p.fields]), [[200, ['priority']]], 'S10c2 (c1): only the value is sent');
  eq(dialogs, [], 'S10c2: no dialogs');
  // c2: the same state, but only Escape after the landing.
  await saveDuringPause('Sierra', 'Sierra NEW');
  await open('Sierra NEW');
  await writeExternally(disk().replace('Description Sierra.', 'Sierra OUTSIDE.'));
  await endPause();
  truthy(await until(() => disk().includes('### Sierra NEW'), 8000), 'S10c2 (c2): the save landed');
  truthy(await until(async () => (await editorText()) === 'Sierra OUTSIDE.', 8000), 'S10c2 (c2): the panel shows the other text');
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  await closed();
  eq(dialogs, [], 'S10c2 (c2): nothing counts as changed, so no question about discarding');
  truthy(disk().includes('Sierra OUTSIDE.'), 'S10c2 (c2): the other text is still there');

  dialogs.length = 0;
  await saveDuringPause('Tango', 'Tango NEW');
  await open('Tango NEW');
  await writeExternally(disk().replace('### Tango\nDescription Tango.', '### Tango OUTSIDE\nTango OUTSIDE TEXT.'));
  await endPause();
  truthy(await visible(conflict, 10000), 'S10c3: the conflict banner shows');
  truthy(await until(async () => (await editorText()) === 'Tango OUTSIDE TEXT.', 5000), 'S10c3: the untouched field shows the other text while the banner is up');
  eq(await conflictFields(), 'Ändrat på båda sidor: Titel', 'S10c3: the banner says it is about the title');
  patches.length = 0;
  await page.getByRole('button', { name: 'Behåll min, skriv över' }).click();
  await closed();
  truthy(await until(() => disk().includes('### Tango NEW\nTango OUTSIDE TEXT.'), 6000), 'S10c3: Keep mine writes only the title, the other text is kept');
  await sleep(400);
  eq(patches.filter(p => p.status !== 423).map(p => [p.status, p.fields]), [[200, ['title']]], 'S10c3: only the title is sent');
  eq(dialogs, [], 'S10c3: no dialogs');

  // S11. The card is open again with new text, and the autosave writes a draft after the save
  // started. A landing clears only what was written before its own start.
  dialogs.length = 0;
  const pId = await idOf('Papa');
  await saveDuringPause('Papa', 'Papa ONE');
  await open('Papa ONE');
  await titleField.fill('Papa TWO');
  await sleep(800); // the autosave's debounce
  const draftTitle = () => page.evaluate(i => JSON.parse(localStorage.getItem(`wahss-draft:E2EPause:${i}`) || 'null')?.title ?? null, pId);
  eq(await draftTitle(), 'Papa TWO', 'S11: the newer draft is written (otherwise this measures nothing)');
  await endPause();
  truthy(await until(() => disk().includes('### Papa ONE'), 6000), 'S11: the first save landed');
  await sleep(600);
  eq(await draftTitle(), 'Papa TWO', 'S11: the newer draft is still there after the landing');
  await page.keyboard.press('Escape');
  await closed(); // the question about discarding is accepted

  dialogs.length = 0;
  const cId = await idOf('Charlie');
  await saveDuringPause('Charlie', 'Charlie NEW');
  await open('Charlie NEW');
  await page.locator('.html-editor').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('MY TEXT');
  await page.keyboard.press('ControlOrMeta+Enter');
  await closed();
  await sleep(1000);
  patches.length = 0;
  await writeExternally(disk().replace('### Charlie\n', '### Charlie OUTSIDE\n'));
  await endPause();
  truthy(await until(() => disk().includes('### Charlie OUTSIDE\nMY TEXT'), 8000), 'S12: the text lands, the other title is kept');
  await sleep(800);
  eq(patches.filter(p => p.status !== 423).map(p => [p.status, p.fields]), [[409, ['title']], [409, ['description']], [200, ['description']]], 'S12: the title fails, the text is retried on its own and lands');
  eq(await cardEl('Charlie OUTSIDE').locator('[data-fidelity="card-pending-failed"]').count(), 1, 'S12: the card has the note that it was not saved');
  const draftC = await page.evaluate(i => JSON.parse(localStorage.getItem(`wahss-draft:E2EPause:${i}`) || 'null'), cId);
  eq([draftC?.title, draftC?.from], ['Charlie NEW', { title: 'Charlie' }], 'S12: the title is still in the draft with its original value, the text is cleared from it');
  await open('Charlie OUTSIDE');
  truthy(await visible(draftBanner, 5000), 'S12: the draft is offered');
  if (await draftBanner.count()) await page.getByRole('button', { name: 'Återställ' }).click();
  truthy(await visible(conflict, 3000), 'S12: the restored title is a conflict');
  eq([await titleField.inputValue(), await editorText()], ['Charlie NEW', 'MY TEXT'], 'S12: restoring gives the title back; the text is the one that landed');
  await page.keyboard.press('Escape');
  await closed(); // the question about discarding is accepted

  // S7. The autosave's debounce (400 ms) does not get to write anything, so the draft must be
  // written when the save starts, or none of the text is left after the reload.
  dialogs.length = 0;
  const hId = await idOf('Hotel');
  await open('Hotel');
  await rig.pause(300);
  await titleField.fill('Hotel NEW');
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.keyboard.press('Escape');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });
  await endPause();
  truthy(await hasDraft(hId), 'S7: the draft is there after the reload');
  truthy(!disk().includes('Hotel NEW'), 'S7: the save was never sent (the tab died while waiting)');
  await open('Hotel');
  await draftBanner.waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Återställ' }).click();
  eq(await titleField.inputValue(), 'Hotel NEW', 'S7: the draft banner has the saved text');
  await page.keyboard.press('Escape');
  await closed();

  const unexpected = consoleErrors.filter(t => !/status of (409|423)/.test(t));
  eq(unexpected, [], 'no console errors besides the provoked 423 and 409 replies');
} finally {
  if (browser) await browser.close().catch(() => {});
  await rig.stop();
}

process.exit(finish());

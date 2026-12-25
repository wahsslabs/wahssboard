// Conflicts in the card panel: the same field changed by the user and in the file, and the
// editor's part in it (src/lib/cardEdits.ts).
//
// The panel stores only what the user has changed, with the file's value from when they began.
// If the file now has another value in the same field it is a conflict: the banner shows as
// soon as the file's version reaches the panel, it says which fields it is about, and a save
// with the banner up sends nothing.
//
//   B4      a click in the text and out again is no change, although the browser rewrites the
//           characters (&, <, >)
//   F1      the caret stays when the text changes under it
//   B4B     A waits for a pause, B is open with unsaved text, and an agent changes B's text:
//           the conflict shows on B, and the other button discards only the field in conflict
//   B3      Save with the banner up sends nothing, and the banner gets focus
//   B2      the field changes once more after "Keep mine": a new conflict
//   D1      restoring a draft that changed only the title sends only the title
//   G1      restoring an old draft with no record of what it started from: a conflict in every
//           field, and nothing is written before the user has chosen
//   T1      a forced write against an abandoned lock follows the same rules
//   B5      text written while a save is on its way survives closing the panel
//   ERR     a save whose panel was closed fails with something other than a conflict while the
//           card is open again: the error shows there, and the change is unsaved again
//   GONE    the card disappears from the file while the user has unsaved text: the panel stays,
//           and the text can be copied
//   ARCH    archiving a card with a draft on offer removes the draft too
//   BEHIND  a card is archived or deleted during a pause, and another card's text is saved
//           behind it while the agent changes the same text. The archiving carries no mtime,
//           and the save must not borrow the one in its reply
//   HEAD    the same for a heading renamed behind an archiving
//   BACK    the original value is typed back while the field is on its way in a save
//   LOCK    Save before the reply about the lock has come: the save waits for the lock, also
//           when the panel is closed meanwhile, and the lock is then released. The same for
//           Archive, Delete and Move
//   SILENT  the reply about the lock never comes: Save goes through without it. If the server
//           did give out the lock the write is refused (423), the lock is asked for again and
//           the write lands
//   TWICE   the card is closed and opened again while both replies are on their way: the new
//           panel keeps the lock
//   F4      the caret at the start of a line stays on that line when the text is rewritten
//           under it
//   F5      a change to another card is taken in under an open panel, without a line about an
//           external change
//   F6      text pasted after bold text and a new line can be saved
//   TAB     an untouched tab that is opened and closed leaves the other tab's draft alone
//   NET     the network goes down while the panel has unsaved text: the board and the panel
//           stay
//   KEY     changing card with the keyboard, without closing the panel: unsaved text does not
//           follow to the other card
//
// WAHSS_E2E_WIDTH=390 runs the test at phone width with a touch screen.

/* global document, window, localStorage -- page.evaluate callbacks run in the browser */
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, ok, finish, sleep, until } from './rig.ts';

const NAMES = ['B4', 'B4x', 'F1', 'B4A', 'B4B', 'B3', 'B2', 'D1', 'G1', 'T1', 'T1x', 'B5', 'Neighbour', 'KEYa', 'KEYb', 'Gone', 'Gone2', 'Wrong', 'Archive', 'Borrow', 'LoanB', 'LoanC', 'LoanD', 'HeadingA', 'Heading-b', 'Back', 'Lock1', 'Lock2', 'Lock3', 'LockSheet', 'LockRow', 'LockMove', 'Silent', 'SilentSave', 'Silentarchive', 'Silentrow', 'Silentmove', 'Two', 'Net', 'Line', 'List', 'Ext', 'Paste', 'Tab'];
const HEADING = randomUUID();
const ID: Record<string, string> = Object.fromEntries(NAMES.map(n => [n, randomUUID()]));
const text = (n: string) => (n === 'B4' || n === 'B4x' ? 'A & B -> C' : n === 'Line' ? 'line one<br>line two<br>line three' : n === 'List' ? 'before<ul><li>item one</li><li>item two</li></ul>after' : `Text ${n}.`);
const PLAN_START = [
  '# E2E-Collision – Plan', '', '## Backlog', '',
  ...NAMES.flatMap(n => [`### Card-${n}`, text(n), '- **Value:** medium', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${ID[n]}`, '']),
  '## Doing', '', '### The heading', `- **Id:** ${HEADING}`, '', '## Review', '', '## Done', '',
].join('\n');

// A lock is abandoned when it has not been renewed within this window. Lowered here so the test
// does not have to wait 90 s.
process.env.WAHSS_LOCK_ACTIVE_WINDOW_MS = '400';
const rig = await startRig({ prefix: 'conflict', projectName: 'E2EConflict', planText: PLAN_START });
const chromium = await loadChromium();
let browser = null;
const disk = () => readFileSync(rig.planPath, 'utf8');
const cardOnDisk = (n: string) => disk().split(/^(?=### |## )/m).find(b => b.includes(ID[n])) || '';
function changeInFile(n: string, from: string, to: string) {
  const block = cardOnDisk(n);
  truthy(block.includes(from), `${n}: the fixture has "${from}"`);
  writeFileSync(rig.planPath, disk().replace(block, block.replace(from, to)), 'utf8');
}
const ONE_POLL_MS = 6500;
const WIDTH = Number(process.env.WAHSS_E2E_WIDTH || 1400);
const PHONE = WIDTH < 640;

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext(PHONE ? { viewport: { width: WIDTH, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: WIDTH, height: 900 } });
  const page = await ctx.newPage();
  const dialogs: string[] = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(String(e)));
  // Every PATCH that reached the server (423 is a pause or a lock): status, fields and whether
  // it was forced.
  let patches: { status: number; fields: string[]; force: boolean }[] = [];
  page.on('response', r => {
    if (r.request().method() !== 'PATCH' || r.status() === 423) return;
    let fields: string[] = [];
    try { fields = Object.keys(JSON.parse(r.request().postData() || '{}')).filter(k => k !== 'mtime').sort(); } catch { /* no body */ }
    patches.push({ status: r.status(), fields, force: r.request().headers()['x-wahss-force'] === '1' });
  });
  const panel = page.locator('[data-fidelity="panel"]');
  const editor = page.locator('.html-editor');
  const title = panel.locator('[data-fidelity="panel-field-input"]').first();
  const conflict = page.locator('[data-fidelity="panel-banner-conflict"]');
  const conflictFields = page.locator('[data-fidelity="panel-banner-conflict-fields"]');
  const draftBanner = page.locator('[data-fidelity="panel-banner-draft"]');
  const cardEl = (t: string) => page.locator('[data-fidelity="card"]').filter({ hasText: t });
  const ed = async () => (await editor.innerText()).trim();
  const load = async () => { await page.goto(rig.url, { waitUntil: 'domcontentloaded' }); await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 }); };
  async function open(t: string, { reload = true, lock = true } = {}) {
    if (reload) await load();
    patches = [];
    dialogs.length = 0;
    await cardEl(t).first().click({ force: !lock });
    await panel.waitFor({ timeout: 10000 });
    await sleep(700); // the card's lock is taken asynchronously when it opens
  }
  const save = () => page.keyboard.press('ControlOrMeta+Enter');
  const closed = () => panel.waitFor({ state: 'detached', timeout: 10000 }).then(() => true, () => false);
  async function typeText(t: string) { await editor.click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type(t); }
  const draft = (n: string) => page.evaluate(i => JSON.parse(localStorage.getItem(`wahss-draft:E2EConflict:${i}`) || 'null'), ID[n]);
  const focusInBanner = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.fidelity === 'panel-banner-conflict');
  const takeTheirs = () => conflict.getByRole('button').nth(1).click();
  const keepMine = () => conflict.getByRole('button', { name: /Behåll min/ }).click();

  // B4. The browser rewrites `A & B -> C` as `A &amp; B -&gt; C`. A `<` in the text would have
  // made this a Markdown card, which does not have the editor.
  await open('Card-B4');
  await editor.click();
  await title.click();
  await sleep(300);
  await page.keyboard.press('Escape');
  truthy(await closed(), 'B4: the panel closes');
  eq(dialogs, [], 'B4: a click in the text and out again is no change, so no question about discarding');
  eq(await draft('B4'), null, 'B4: no draft');
  // The same click, then a new title while the agent changes the text: only the title is sent.
  await open('Card-B4x');
  await editor.click();
  await title.fill('My title B4x');
  changeInFile('B4x', 'A & B -> C', 'THE AGENT TEXT B4x');
  await save();
  truthy(await closed(), 'B4x: the panel closes without a conflict banner');
  truthy(await until(() => cardOnDisk('B4x').includes('### My title B4x'), 5000), 'B4x: the title is in the file');
  truthy(cardOnDisk('B4x').includes('THE AGENT TEXT B4x'), 'B4x: the agent\'s text is not overwritten');
  await sleep(400);
  eq(patches, [{ status: 409, fields: ['title'], force: false }, { status: 200, fields: ['title'], force: false }], 'B4x: only the title is sent, the text never counted as changed');
  ok('B4: a click in the text does not make it the user\'s change');

  // Text that is typed and then removed is undone, also with characters the browser rewrites.
  await open('Card-B4');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('x');
  await page.keyboard.press('Backspace');
  await sleep(200);
  await page.keyboard.press('Escape');
  truthy(await closed(), 'B4: the panel closes after typing and undoing');
  eq(dialogs, [], 'B4: a change that is typed back counts as undone');

  await open('Card-F1');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  changeInFile('F1', 'Text F1.', 'A LONG TEXT BY THE AGENT');
  truthy(await until(async () => (await ed()) === 'A LONG TEXT BY THE AGENT', ONE_POLL_MS + 5000), 'F1: the editor shows the file\'s text');
  await page.keyboard.type('zz');
  eq(await ed(), 'A LONG TEXT BY THE AGENTzz', 'F1: the caret stayed last, so what is typed comes after the text');
  await save();
  truthy(await closed(), 'F1: the panel closes');
  truthy(await until(() => cardOnDisk('F1').includes('A LONG TEXT BY THE AGENTzz'), 5000), 'F1: the text is saved as it is');
  eq(dialogs, [], 'F1: no dialogs');

  await open('Card-B4A');
  await title.fill('A NEW');
  await rig.pause(300);
  await save();
  truthy(await closed(), 'B4B: A\'s panel closes during the pause');
  await open('Card-B4B', { reload: false });
  await title.fill('My title B4B');
  await typeText('MY TEXT');
  await sleep(2500); // A has seen the pause
  changeInFile('B4B', 'Text B4B.', 'THE AGENT TEXT');
  await rig.resume();
  truthy(await until(() => disk().includes('### A NEW'), 9000), 'B4B: A lands');
  truthy(await conflict.waitFor({ timeout: 8000 }).then(() => true, () => false), 'B4B: the conflict shows on B as soon as the board has been read again');
  eq((await conflictFields.innerText()).trim(), 'Ändrat på båda sidor: Text', 'B4B: the banner names the field, and not the title, which only the user has changed');
  // The banner and its two buttons fit in the panel, also at phone width.
  const fits = await page.evaluate(() => {
    const p = document.querySelector('[data-fidelity="panel"]')!.getBoundingClientRect();
    const buttons = [...document.querySelectorAll('[data-fidelity="panel-banner-conflict"] button')].map(b => b.getBoundingClientRect());
    return buttons.length === 2 && buttons.every(k => k.left >= p.left - 0.5 && k.right <= p.right + 0.5 && k.width > 0) && document.documentElement.scrollWidth <= window.innerWidth + 1;
  });
  truthy(fits, `B4B: the banner's buttons fit in the panel at ${WIDTH} px, without sideways overflow`);
  patches = [];
  await save();
  await sleep(1200);
  eq([patches, await panel.count()], [[], 1], 'B4B: Save with the banner up sends nothing, and the panel stays');
  truthy(await focusInBanner(), 'B4B: the banner gets focus');
  truthy(cardOnDisk('B4B').includes('THE AGENT TEXT'), 'B4B: the agent\'s text is not overwritten');
  await takeTheirs();
  eq([await ed(), await title.inputValue(), await conflict.count()], ['THE AGENT TEXT', 'My title B4B', 0], 'B4B: the other button discards only the field in conflict, the title stays');
  await save();
  truthy(await closed(), 'B4B: the panel closes');
  truthy(await until(() => cardOnDisk('B4B').startsWith('### My title B4B\nTHE AGENT TEXT\n'), 5000), 'B4B: the title lands, the agent\'s text is still there');
  await sleep(300);
  eq(patches.map(p => p.fields), [['title']], 'B4B: only the title is sent');
  eq(dialogs, [], 'B4B: no dialogs');

  await open('Card-B3');
  await typeText('MY TEXT');
  changeInFile('B3', 'Text B3.', 'THE AGENT TEXT');
  await save();
  truthy(await conflict.waitFor({ timeout: 8000 }).then(() => true, () => false), 'B3: the conflict banner shows');
  truthy(await until(focusInBanner, 3000), 'B3: the banner gets focus when the save is stopped');
  eq(patches.map(p => p.status), [409], 'B3: one 409, no retry');
  await editor.click();
  await save();
  await sleep(1200);
  eq([patches.map(p => p.status), await panel.count()], [[409], 1], 'B3: Save again with the banner up sends nothing');
  truthy(await focusInBanner(), 'B3: the banner gets focus again');
  truthy(cardOnDisk('B3').includes('THE AGENT TEXT'), 'B3: the agent\'s text is not overwritten');
  eq(await ed(), 'MY TEXT', 'B3: the user\'s text is still in the panel');
  await keepMine();
  truthy(await closed(), 'B3: Keep mine closes the panel');
  truthy(await until(() => cardOnDisk('B3').includes('MY TEXT'), 5000), 'B3: only Keep mine gets past');

  await open('Card-B2');
  await typeText('MY TEXT');
  changeInFile('B2', 'Text B2.', 'AGENT ONE');
  await save();
  await conflict.waitFor({ timeout: 8000 });
  await sleep(600);
  changeInFile('B2', 'AGENT ONE', 'AGENT TWO');
  await keepMine();
  await sleep(2000);
  eq([await conflict.count(), await panel.count()], [1, 1], 'B2: the field changed again, so a new conflict, and the panel stays');
  truthy(cardOnDisk('B2').includes('AGENT TWO'), 'B2: the agent\'s second text is not overwritten');
  eq(patches.map(p => p.status), [409, 409], 'B2: two 409s, nothing was written');
  await keepMine();
  truthy(await closed(), 'B2: Keep mine against what the user has now seen lands');
  truthy(await until(() => cardOnDisk('B2').includes('MY TEXT'), 5000), 'B2: the text is in the file');

  await open('Card-D1');
  await title.fill('My title D1');
  await sleep(900); // the autosave's debounce
  eq((await draft('D1'))?.from, { title: 'Card-D1' }, 'D1: the draft has only the title as changed, with its original value');
  await load(); // a reload: the panel and its lock are gone
  await until(async () => !(await rig.locks()).locks.some((l: any) => l.cardId === ID.D1), 4000);
  changeInFile('D1', 'Text D1.', 'THE AGENT TEXT D1');
  await open('Card-D1');
  await draftBanner.waitFor({ timeout: 5000 });
  // Something new in another field before the draft is restored: it is kept.
  await panel.locator('select').first().selectOption('high');
  await page.getByRole('button', { name: 'Återställ' }).click();
  eq([await title.inputValue(), await ed(), await conflict.count()], ['My title D1', 'THE AGENT TEXT D1', 0], 'D1: restoring puts the title back, the text is the file\'s, no conflict');
  await save();
  truthy(await closed(), 'D1: the panel closes');
  truthy(await until(() => cardOnDisk('D1').startsWith('### My title D1\nTHE AGENT TEXT D1\n'), 5000), 'D1: the title lands and the agent\'s text is still there');
  await sleep(300);
  eq(patches.map(p => [p.status, p.fields]), [[200, ['priority', 'title']]], 'D1: the title from the draft and the value just chosen are sent, not the text');
  truthy(cardOnDisk('D1').includes('- **Value:** high'), 'D1: what was changed before restoring is kept');
  eq(await draft('D1'), null, 'D1: the draft is cleaned up');

  await load();
  await page.evaluate(([id]) => localStorage.setItem(`wahss-draft:${id}`, JSON.stringify({
    savedAt: Date.now() - 60000, title: 'My title G1', description: 'Text G1.', priority: 'medium', type: 'task', assigned: '', size: '', planned: '',
  })), [ID.G1]);
  changeInFile('G1', 'Text G1.', 'THE AGENT TEXT G1');
  await open('Card-G1');
  await draftBanner.waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Återställ' }).click();
  await conflict.waitFor({ timeout: 3000 });
  eq((await conflictFields.innerText()).trim(), 'Ändrat på båda sidor: Titel, Text', 'G1: a draft without original values conflicts in every field it has');
  await save();
  await sleep(1000);
  eq([patches, cardOnDisk('G1').includes('THE AGENT TEXT G1')], [[], true], 'G1: nothing is written before the user has chosen');
  await takeTheirs();
  eq([await title.inputValue(), await ed()], ['Card-G1', 'THE AGENT TEXT G1'], 'G1: the other button shows the file\'s values');
  await page.keyboard.press('Escape');
  truthy(await closed(), 'G1: the panel closes');
  eq(dialogs, [], 'G1: nothing unsaved is left');

  const H = { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' };
  for (const [n, sameField] of [['T1', false], ['T1x', true]] as const) {
    const lock = await (await fetch(`${rig.url}/api/lock`, { method: 'POST', headers: H, body: JSON.stringify({ project: rig.projectName, cardId: ID[n], locker: 'cli', reason: 'working', ttlSeconds: 90 }) })).json();
    const lockId = lock.lockId || lock.lock?.lockId;
    truthy(Boolean(lockId), `${n}: the agent holds the card's lock`);
    await open(`Card-${n}`, { lock: false });
    await page.locator('[data-fidelity="panel-banner-locked"]').waitFor({ timeout: 5000 });
    await page.locator('[data-fidelity="panel-banner-locked"]').getByRole('button').click();
    await title.fill(`My title ${n}`);
    changeInFile(n, sameField ? `### Card-${n}` : `Text ${n}.`, sameField ? `### The agent title ${n}` : `THE AGENT TEXT ${n}`);
    await sleep(600); // the lock has not been renewed within the window, so it is abandoned
    await save();
    if (sameField) {
      truthy(await conflict.waitFor({ timeout: 8000 }).then(() => true, () => false), 'T1x: the same field changed is a conflict, also for a forced write');
      await sleep(400);
      eq(patches, [{ status: 409, fields: ['title'], force: true }], 'T1x: one 409 and no retry');
      truthy(cardOnDisk(n).includes(`### The agent title ${n}`), 'T1x: the agent\'s title is not overwritten');
      await takeTheirs();
      await page.keyboard.press('Escape');
      truthy(await closed(), 'T1x: the panel closes');
    } else {
      truthy(await closed(), 'T1: the panel closes');
      truthy(await until(() => cardOnDisk(n).startsWith(`### My title ${n}\nTHE AGENT TEXT ${n}\n`), 5000), 'T1: the title lands past the lock, the agent\'s text is still there');
      await sleep(300);
      eq(patches, [{ status: 409, fields: ['title'], force: true }, { status: 200, fields: ['title'], force: true }], 'T1: the retry is forced too, and has only the title');
    }
    await fetch(`${rig.url}/api/lock/${lockId}`, { method: 'DELETE' });
  }

  // B5. The save is held back on its way, while the user writes on and closes within the
  // autosave's 400 ms.
  await open('Card-B5');
  let releasePatch: () => void = () => {};
  const held = new Promise<void>(r => { releasePatch = r; });
  await page.route('**/api/cards/**', async route => { if (route.request().method() === 'PATCH') await held; await route.continue(); });
  await title.fill('My title B5');
  await save();
  // The draft is written when the save starts, not after the autosave's 400 ms: if the tab dies
  // now the title is nowhere else.
  eq((await draft('B5'))?.title, 'My title B5', 'B5: the draft is written when the save starts');
  await typeText('WRITTEN DURING THE SAVE');
  await page.keyboard.press('Escape');
  truthy(await closed(), 'B5: the panel closes while the save is on its way');
  eq(dialogs, [], 'B5: no question, the save goes on without the panel');
  eq((await draft('B5'))?.description, 'WRITTEN DURING THE SAVE', 'B5: the text written during the save is in the draft');
  releasePatch();
  truthy(await until(() => cardOnDisk('B5').includes('### My title B5'), 5000), 'B5: the save lands');
  await page.unroute('**/api/cards/**');
  await sleep(500);
  eq([(await draft('B5'))?.description, Object.keys((await draft('B5'))?.from || {})], ['WRITTEN DURING THE SAVE', ['description']], 'B5: the landing clears the title from the draft, the text is kept');
  await open('My title B5', { reload: false });
  await draftBanner.waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Återställ' }).click();
  eq([await ed(), await conflict.count()], ['WRITTEN DURING THE SAVE', 0], 'B5: restoring gives the text back, without a conflict');
  await page.keyboard.press('Escape');
  truthy(await closed(), 'B5: the panel closes');

  // A saved form with newly written text is not closed.
  await open('Card-Neighbour');
  let release2: () => void = () => {};
  const held2 = new Promise<void>(r => { release2 = r; });
  await page.route('**/api/cards/**', async route => { if (route.request().method() === 'PATCH') await held2; await route.continue(); });
  await title.fill('Neighbour saved');
  await save();
  await title.fill('Neighbour saved, and more');
  release2();
  truthy(await until(() => cardOnDisk('Neighbour').includes('### Neighbour saved'), 5000), 'writing on: the save lands');
  await page.unroute('**/api/cards/**');
  await sleep(800);
  eq([await panel.count(), await title.inputValue(), await conflict.count()], [1, 'Neighbour saved, and more', 0], 'writing on: the panel stays with the new text, and the user\'s own save is no conflict');
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  truthy(await closed(), 'writing on: the panel closes');
  eq(dialogs.length, 1, 'writing on: the new text is unsaved, so closing asks');

  // ERR. The title is saved during a pause, the card is opened again, and the server answers
  // 500 when the pause ends. The save no longer belongs to the panel, but that is where the
  // user finds out.
  await open('Card-Wrong');
  await title.fill('My title Wrong');
  await rig.pause(300);
  await save();
  truthy(await closed(), 'ERR: the panel closes during the pause');
  await sleep(2500);
  await open('My title Wrong', { reload: false });
  await page.route('**/api/cards/**', route => (route.request().method() === 'PATCH'
    ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'planted server error' }) })
    : route.continue()));
  await rig.resume();
  const errorLine = page.locator('[data-fidelity="panel-banner-error"]');
  truthy(await errorLine.waitFor({ timeout: 8000 }).then(() => true, () => false), 'ERR: the error is in the panel\'s error line');
  await page.unroute('**/api/cards/**');
  eq([await errorLine.count() ? (await errorLine.innerText()).trim() : '', await conflict.count(), await title.inputValue()], ['planted server error', 0, 'My title Wrong'], 'ERR: the server\'s message, no conflict banner, and the title is still in the field');
  eq(await cardEl('Card-Wrong').locator('[data-fidelity="card-pending-failed"]').count(), 0, 'ERR: no second message behind the open panel');
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  truthy(await closed(), 'ERR: the panel closes');
  eq(dialogs.length, 1, 'ERR: the title is unsaved again, so closing asks');
  truthy(cardOnDisk('Wrong').startsWith('### Card-Wrong\n'), 'ERR: nothing was written');

  // GONE. The save gets a 409 and the card is no longer in the file. The panel stays with the
  // last known card and says what happened, so the text can be copied.
  await open('Card-Gone');
  await typeText('TEXT FOR A CARD THAT VANISHES');
  await sleep(700);
  writeFileSync(rig.planPath, disk().replace(cardOnDisk('Gone'), ''), 'utf8');
  truthy(!disk().includes(ID.Gone), 'GONE: the card is gone from the file');
  await save();
  const gone = page.locator('[data-testid="panel-banner-gone"]');
  truthy(await gone.waitFor({ timeout: 8000 }).then(() => true, () => false), 'GONE: the panel stays and says the card is gone from the file');
  await sleep(600);
  eq(patches.map(p => p.status), [409], 'GONE: one 409 and no retry');
  eq([await ed(), await conflict.count(), await page.locator('[data-fidelity="btn-primary"]').isDisabled()], ['TEXT FOR A CARD THAT VANISHES', 0, true], 'GONE: the text is there to copy, no conflict banner, and Save is disabled');
  eq([(await draft('Gone'))?.description, (await draft('Gone'))?.from], ['TEXT FOR A CARD THAT VANISHES', { description: 'Text Gone.' }], 'GONE: the text is also in the draft, with its original value');
  truthy(!disk().includes('TEXT FOR A CARD'), 'GONE: nothing was written');
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  truthy(await closed(), 'GONE: the panel closes when the user discards the text');
  eq([dialogs.length, await draft('Gone')], [1, null], 'GONE: closing asks first, and yes discards the draft too');

  // A panel without changes has nothing to show when the card disappears, so it closes on its
  // own.
  await open('Card-Gone2');
  writeFileSync(rig.planPath, disk().replace(cardOnDisk('Gone2'), ''), 'utf8');
  truthy(await panel.waitFor({ state: 'detached', timeout: 12000 }).then(() => true, () => false), 'GONE: an untouched panel closes when the card disappears from the file');
  eq([dialogs, await draft('Gone2')], [[], null], 'GONE: ...without a question and without a draft');

  await load();
  await page.evaluate(([id]) => localStorage.setItem(`wahss-draft:${id}`, JSON.stringify({
    savedAt: Date.now() - 60000, title: 'The draft title', description: 'Text Ark.', priority: 'medium', type: 'task', assigned: '', size: '', planned: '', from: { title: 'Card-Archive' },
  })), [ID.Archive]);
  await open('Card-Archive');
  await draftBanner.waitFor({ timeout: 5000 });
  await panel.getByRole('button', { name: /Arkivera/ }).click(); // the dialog is accepted
  truthy(await closed(), 'ARCH: the panel closes');
  truthy(await until(() => !disk().includes(ID.Archive), 5000), 'ARCH: the card is archived');
  eq(await draft('Archive'), null, 'ARCH: the draft on offer is gone with the card');

  // BEHIND. The agent changes the text during the pause (LoanB), or before it but before the
  // board has been read again (LoanD).
  for (const [first, second, button, before] of [['Borrow', 'LoanB', /Arkivera/, false], ['LoanC', 'LoanD', /Radera/, true]] as const) {
    await open(`Card-${first}`);
    if (before) changeInFile(second, `Text ${second}.`, 'THE AGENT TEXT');
    await rig.pause(300);
    await panel.getByRole('button', { name: button }).click(); // the dialog is accepted
    await sleep(600);
    await page.keyboard.press('Escape');
    truthy(await closed(), `${second}: the panel closes while the write is waiting`);
    await open(`Card-${second}`, { reload: false });
    await typeText('MY TEXT');
    await save();
    truthy(await closed(), `${second}: the panel closes during the pause`);
    if (!before) changeInFile(second, `Text ${second}.`, 'THE AGENT TEXT');
    await rig.resume();
    truthy(await until(() => !disk().includes(ID[first]), 9000), `${second}: the first card is gone from the plan`);
    truthy(await until(async () => await cardEl(`Card-${second}`).locator('[data-fidelity="card-pending-failed"]').count() === 1, 9000), `${second}: the card says the save did not go through`);
    truthy(cardOnDisk(second).includes('THE AGENT TEXT') && !cardOnDisk(second).includes('MY TEXT'), `${second}: the agent's text is not overwritten`);
    eq((await draft(second))?.description, 'MY TEXT', `${second}: the user's text is in the draft`);
  }

  // HEAD. A heading is a card and follows the same rule: untouched in the file the new name is
  // retried and lands, but a name the agent has given it is not overwritten.
  for (const [first, from, to, agent] of [['HeadingA', 'The heading', 'The heading NEW', null], ['Heading-b', 'The heading NEW', 'The heading MINE', 'The heading AGENT']] as const) {
    await open(`Card-${first}`);
    await rig.pause(300);
    await panel.getByRole('button', { name: /Arkivera/ }).click();
    await sleep(600);
    await page.keyboard.press('Escape');
    await closed();
    const heading = page.locator('[data-fidelity="header-card-title"]').filter({ hasText: from }).first();
    await heading.locator('xpath=..').locator('button').first().click({ force: true });
    const field = page.locator('input').filter({ visible: true }).last();
    eq(await field.inputValue(), from, `HEAD: the heading's field is open (${from})`);
    await field.fill(to);
    await field.press('Enter');
    await sleep(300);
    if (agent) writeFileSync(rig.planPath, disk().replace(`### ${from}\n`, `### ${agent}\n`), 'utf8');
    await rig.resume();
    truthy(await until(() => !disk().includes(ID[first]), 9000), `HEAD: ${first} is archived`);
    await sleep(1500);
    truthy(disk().includes(`### ${agent || to}\n`), agent ? 'HEAD: the agent\'s name for the heading is not overwritten' : 'HEAD: the heading\'s new name lands behind the archiving');
  }

  await open('Card-Back');
  let release3: () => void = () => {};
  const held3 = new Promise<void>(r => { release3 = r; });
  await page.route('**/api/cards/**', async route => { if (route.request().method() === 'PATCH') await held3; await route.continue(); });
  await title.fill('New title Back');
  await save();
  await title.fill('Card-Back');
  await sleep(200);
  eq([await title.inputValue(), await conflict.count()], ['Card-Back', 0], 'BACK: the original title stays in the field while the save is on its way');
  release3();
  truthy(await until(() => cardOnDisk('Back').includes('### New title Back'), 5000), 'BACK: the save lands');
  await page.unroute('**/api/cards/**');
  await sleep(600);
  eq([await panel.count(), await panel.count() ? await title.inputValue() : ''], [1, 'Card-Back'], 'BACK: the panel stays with what was typed last');
  if (await panel.count()) { await save(); await closed(); }
  truthy(await until(() => cardOnDisk('Back').startsWith('### Card-Back\n'), 5000), 'BACK: and it can be saved');

  for (const [n, closeMeanwhile] of [['Lock1', false], ['Lock2', true]] as const) {
    await load();
    await page.route('**/api/lock', async route => { const reply = await route.fetch(); await sleep(2500); await route.fulfill({ response: reply }); });
    const reply: string[] = [];
    const listen = (r: any) => { if (r.request().method() === 'PATCH') reply.push(`${r.status()} ${r.request().headers()['x-wahss-lock-id'] ? 'with lock' : 'without lock'}`); };
    page.on('response', listen);
    await cardEl(`Card-${n}`).first().click({ force: true });
    await panel.waitFor({ timeout: 10000 });
    await title.fill(`My title ${n}`);
    changeInFile(n, `Text ${n}.`, 'THE AGENT TEXT'); // adds a 409 and a retry
    await save();
    if (closeMeanwhile) { await sleep(300); await page.keyboard.press('Escape'); }
    truthy(await closed(), `${n}: the panel closes`);
    truthy(await until(() => cardOnDisk(n).startsWith(`### My title ${n}\nTHE AGENT TEXT\n`), 8000), `${n}: the title lands, the agent's text is still there`);
    await sleep(400);
    eq(reply, ['409 with lock', '200 with lock'], `${n}: the save carries the panel's lock and is never refused by it`);
    truthy(await until(async () => !(await rig.locks()).locks.some((l: any) => l.cardId === ID[n]), 5000), `${n}: the lock is released`);
    page.off('response', listen);
    await page.unroute('**/api/lock');
  }

  // A save that is stopped by the banner before the reply about the lock has come must not keep
  // hold of the lock: it is released when the panel closes.
  const delayLock = (ms: number) => page.route('**/api/lock', async route => { const reply = await route.fetch(); await sleep(ms); await route.fulfill({ response: reply }); });
  const isLocked = async (n: string) => (await rig.locks()).locks.some((l: any) => l.cardId === ID[n]);
  await load();
  await page.evaluate(([id]) => localStorage.setItem(`wahss-draft:${id}`, JSON.stringify({ savedAt: 1, title: 'Old draft', description: 'Text Lock3.' })), [ID.Lock3]);
  await delayLock(2500);
  await cardEl('Card-Lock3').first().click({ force: true });
  await draftBanner.waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Återställ' }).click();
  await conflict.waitFor({ timeout: 3000 });
  await save();
  await sleep(3500);
  truthy(await isLocked('Lock3'), 'Lock3: the panel holds the lock once the reply has come');
  await page.keyboard.press('Escape');
  truthy(await closed(), 'Lock3: the panel closes');
  truthy(await until(async () => !(await isLocked('Lock3')), 4000), 'Lock3: the lock is released although a stopped save was waiting for it');
  await page.unroute('**/api/lock');
  // Archive, Delete and Move before the reply about the lock.
  for (const [n, button] of [['LockSheet', /Arkivera/], ['LockRow', /Radera/], ['LockMove', null]] as const) {
    await load();
    await delayLock(1500);
    await cardEl(`Card-${n}`).first().click({ force: true });
    await panel.waitFor({ timeout: 10000 });
    if (button) await panel.getByRole('button', { name: button }).click();
    else {
      await panel.locator('[data-fidelity="panel-move"]').click();
      await page.locator('.section-move-menu [data-move-column="review"]').click(); // an empty column moves at once
    }
    const isDone = () => (button ? !disk().includes(ID[n]) : disk().split('## Review')[1].split('## Done')[0].includes(ID[n]));
    truthy(await until(isDone, 6000), `${n}: the write waits for the lock and goes through`);
    await sleep(400);
    eq(await page.locator('[data-fidelity="panel-banner-error"]').count(), 0, `${n}: no message about a locked card`);
    if (await panel.count()) { await page.keyboard.press('Escape'); await closed(); }
    await page.unroute('**/api/lock');
  }

  // SILENT. First: the server never got the question.
  await load();
  await page.route('**/api/lock', () => {});
  await cardEl('Card-Silent').first().click({ force: true });
  await panel.waitFor({ timeout: 10000 });
  await title.fill('My title Silent');
  await save();
  truthy(await closed(), 'SILENT: Save goes through without a lock instead of waiting for ever');
  truthy(cardOnDisk('Silent').startsWith('### My title Silent\n'), 'SILENT: the title is in the file');
  await page.unroute('**/api/lock');
  changeInFile('B3', '### Card-B3', '### Card-B3 READ');
  truthy(await until(async () => await cardEl('Card-B3 READ').count() === 1, ONE_POLL_MS + 5000), 'SILENT: the board reads again as usual afterwards');
  // Then: the server gave out the lock, but the first reply was lost on its way.
  for (const [n, button] of [['SilentSave', null], ['Silentarchive', /Arkivera/], ['Silentrow', /Radera/], ['Silentmove', 'move']] as const) {
    await load();
    let questions = 0;
    await page.route('**/api/lock', async route => { const reply = await route.fetch(); if (++questions > 1) await route.fulfill({ response: reply }); });
    await cardEl(`Card-${n}`).first().click({ force: true });
    await panel.waitFor({ timeout: 10000 });
    await sleep(300);
    if (button === null) { await title.fill(`My title ${n}`); await save(); }
    else if (button === 'move') {
      await panel.locator('[data-fidelity="panel-move"]').click();
      await page.locator('.section-move-menu [data-move-column="review"]').click();
      await page.locator('.section-move-menu [data-move-slot]').first().click(); // the column has cards, so choose a place
    } else await panel.getByRole('button', { name: button }).click();
    const isDone = () => (button === null ? disk().includes(`### My title ${n}\n`)
      : button === 'move' ? disk().split('## Review')[1].split('## Done')[0].includes(ID[n]) : !disk().includes(ID[n]));
    truthy(await until(isDone, 9000), `${n}: refused by the tab's own lock, it asks again and goes through`);
    await sleep(400);
    eq([questions, await page.locator('[data-fidelity="panel-banner-error"]').count()], [2, 0], `${n}: one new question about the lock, no message about a locked card`);
    if (await panel.count()) { await page.keyboard.press('Escape'); await closed(); }
    truthy(await until(async () => !(await isLocked(n)), 4000), `${n}: the lock is released`);
    await page.unroute('**/api/lock');
  }

  await load();
  let count = 0;
  await page.route('**/api/lock', async route => { const reply = await route.fetch(); await sleep(++count === 1 ? 1000 : 2000); await route.fulfill({ response: reply }); });
  await cardEl('Card-Two').first().click({ force: true });
  await panel.waitFor({ timeout: 10000 });
  await page.keyboard.press('Escape');
  await closed();
  await cardEl('Card-Two').first().click({ force: true });
  await panel.waitFor({ timeout: 10000 });
  await sleep(3000);
  truthy(await isLocked('Two'), 'TWICE: the open panel holds the card\'s lock');
  await page.unroute('**/api/lock');
  await page.keyboard.press('Escape');
  await closed();
  truthy(await until(async () => !(await isLocked('Two')), 4000), 'TWICE: the lock is released when it closes');

  // F4. The caret is put first on the line, the agent changes a line further down, and a
  // character is typed. The lines are read as the editor shows them.
  for (const [n, from, to, row, expected] of [
    ['Line', 'line three', 'line three AGENT', 'line two', ['line one', 'Xline two', 'line three AGENT']],
    ['List', '</ul>after', '</ul>after AGENT', 'item two', ['before', 'item one', 'Xitem two', 'after AGENT']],
    ['List', 'after AGENT', 'after AGENT AGAIN', 'after AGENT', ['before', 'item one', 'item two', 'Xafter AGENT AGAIN']],
  ] as const) {
    await open(`Card-${n}`);
    await page.evaluate(text => {
      const el = document.querySelector('.html-editor') as HTMLElement;
      el.focus();
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node = w.nextNode();
      while (node && node.textContent !== text) node = w.nextNode();
      window.getSelection()!.collapse(node, 0);
    }, row);
    changeInFile(n, from, to);
    truthy(await until(async () => (await ed()).includes('AGENT') && (n === 'Line' || (await ed()).includes(to.slice(5))), ONE_POLL_MS + 5000), `F4 ${row}: the editor shows the file's text`);
    await page.keyboard.type('X');
    eq((await ed()).split('\n').map(r => r.trim()).filter(Boolean), expected, `F4 ${row}: the character lands on the line the caret was on`);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Escape');
    await closed();
  }

  const external = page.locator('[data-fidelity="pending-update"]');
  await open('Card-Ext');
  await title.fill('My title Ext');
  changeInFile('Neighbour', 'Text Neighbour.', 'THE AGENT NEIGHBOUR');
  await sleep(ONE_POLL_MS + 1000);
  eq([await external.count(), await title.inputValue()], [0, 'My title Ext'], 'F5: the poll has read the file, no line about an external change, and the user\'s title is still there');
  await save();
  truthy(await closed(), 'F5: the panel closes');
  eq(await external.count(), 0, 'F5: no line after the save either');
  eq([await cardEl('My title Ext').count(), disk().includes('THE AGENT NEIGHBOUR')], [1, true], 'F5: the board shows the new title, and the agent\'s change is in the file');

  await open('Card-Paste');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+b');
  await page.keyboard.type('BOLD');
  await page.keyboard.press('ControlOrMeta+b');
  await page.keyboard.press('Enter');
  await page.keyboard.type('with');
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData('text/html', '<p>in <b>pasted</b> <a href="https://a.example">link</a></p>');
    document.querySelector('.html-editor')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  truthy(await page.evaluate(() => document.querySelector('.html-editor')!.innerHTML.includes('<span')), 'F6: the browser puts a <span> around the pasted text (otherwise this measures nothing)');
  await save();
  truthy(await closed(), 'F6: the save goes through and the panel closes');
  eq(cardOnDisk('Paste').split('\n')[1], '<strong>BOLD</strong><br>within <strong>pasted</strong> link (https://a.example)', 'F6: the text and the bold are in the file');
  if (await panel.count()) { await page.keyboard.press('Escape'); await closed(); }

  // TAB. Tab 2 is opened and closed untouched while tab 1 is writing: once before tab 1 has
  // written, and once after, when it offers tab 1's draft.
  const tab2 = await ctx.newPage();
  await tab2.goto(rig.url, { waitUntil: 'domcontentloaded' });
  const open2 = async () => { await tab2.locator('[data-fidelity="card"]').filter({ hasText: 'Card-Tab' }).first().click({ force: true }); await tab2.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 }); await sleep(700); };
  const close2 = async () => { await tab2.keyboard.press('Escape'); await tab2.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 5000 }); await sleep(200); };
  await open('Card-Tab');
  await open2();
  await typeText('TAB ONE');
  await sleep(700);
  await close2();
  eq((await draft('Tab'))?.description, 'TAB ONE', 'TAB: the untouched tab does not remove the draft when it closes');
  await open2();
  truthy(await tab2.locator('[data-fidelity="panel-banner-draft"]').count() === 1, 'TAB: the other tab offers the draft');
  await typeText('TAB ONE, MORE');
  await sleep(700);
  await close2();
  eq((await draft('Tab'))?.description, 'TAB ONE, MORE', 'TAB: the untouched tab does not put the older draft back');
  await tab2.close();
  dialogs.length = 0;
  await page.keyboard.press('Escape');
  truthy(await closed(), 'TAB: the panel closes');
  eq([dialogs.length, await draft('Tab')], [1, null], 'TAB: discarding in the tab that wrote removes the draft');

  // NET. The project list is fetched every 30 s, so the page's clock is moved forward instead
  // of waiting.
  const ctxNet = await browser.newContext(PHONE ? { viewport: { width: WIDTH, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: WIDTH, height: 900 } });
  const net = await ctxNet.newPage();
  await net.clock.install();
  await net.goto(rig.url, { waitUntil: 'domcontentloaded' });
  await net.locator('[data-fidelity="card"]').filter({ hasText: 'Card-Net' }).first().click({ force: true });
  const netEditor = net.locator('.html-editor');
  await netEditor.click();
  await net.keyboard.press('ControlOrMeta+a');
  await net.keyboard.type('UNSAVED TEXT');
  let failedFetches = 0;
  net.on('requestfailed', r => { if (r.url().endsWith('/api/projects')) failedFetches++; });
  await ctxNet.setOffline(true);
  await net.clock.runFor(31_000);
  truthy(await until(() => failedFetches > 0, 5000), 'NET: fetching the project list fails');
  await sleep(300);
  eq([await netEditor.count(), await netEditor.count() ? (await netEditor.innerText()).trim() : ''], [1, 'UNSAVED TEXT'], 'NET: the panel with unsaved text stays when the network goes down');
  await ctxNet.setOffline(false);
  await net.clock.runFor(31_000);
  await sleep(500);
  eq(await netEditor.count(), 1, 'NET: and when it is back');
  net.on('dialog', d => { void d.accept(); });
  await net.keyboard.press('Escape'); // releases the card's lock, which would otherwise disable the cards for the next case
  await until(async () => !(await isLocked('Net')), 4000);
  // A new page that never got the list shows the error, and removes it on its own.
  const net2 = await ctxNet.newPage();
  await net2.clock.install();
  await net2.route('**/api/projects', r => r.abort());
  await net2.goto(rig.url, { waitUntil: 'domcontentloaded' });
  truthy(await net2.getByText('Server fel').waitFor({ timeout: 8000 }).then(() => true, () => false), 'NET: without a project list the error page shows');
  await net2.unroute('**/api/projects');
  await net2.clock.runFor(31_000);
  truthy(await net2.locator('[data-fidelity="card"]').first().waitFor({ timeout: 8000 }).then(() => true, () => false), 'NET: the next successful fetch removes the error page');
  await ctxNet.close();

  // KEY. The cards behind the panel can be reached with the keyboard. The panel is a new
  // instance per card: unsaved text belongs to the first card and ends up in its draft.
  await open('Card-KEYa');
  await title.fill('Unsaved title on A');
  await cardEl('Card-KEYb').first().focus();
  await page.keyboard.press('Enter');
  truthy(await until(async () => (await ed()) === 'Text KEYb.', 5000), 'KEY: the panel shows the other card');
  eq([await title.inputValue(), await conflict.count()], ['Card-KEYb', 0], 'KEY: the first card\'s unsaved title does not follow');
  eq((await draft('KEYa'))?.title, 'Unsaved title on A', 'KEY: the unsaved title is in the first card\'s draft');
  patches = [];
  await save();
  truthy(await closed(), 'KEY: the panel closes');
  await sleep(400);
  eq([patches, cardOnDisk('KEYb').startsWith('### Card-KEYb\n'), cardOnDisk('KEYa').startsWith('### Card-KEYa\n')], [[], true, true], 'KEY: nothing is written to either card');

  eq(pageErrors, [], 'no page errors');
} catch (e: any) {
  truthy(false, `unexpected error: ${e.stack || e}`);
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

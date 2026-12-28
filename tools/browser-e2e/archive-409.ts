// The panel's save, archive and draft flows when the file changes underneath them. The 409 has
// to come from a real change of the file's mtime, and the faults these cases guard against sit
// in how two asynchronous flows share state, so unit tests cannot reach them.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { startRig, loadChromium, eq, truthy, ok, finish } from './rig.ts';

const chromium = await loadChromium();

const PLAN_START = [
  '# E2E-Arkiv – Plan', '', 'Last updated: 2026-08-05 09:00', '', '---', '',
  '## 📋 Backlog', '',
  '### The card to archive',
  'Original description from disk.',
  '- **Type:** task',
  '- **Added:** 2026-08-01', '',
  '### The card NOT to archive',
  'Original description number two.',
  '- **Type:** task',
  '- **Added:** 2026-08-01', '',
  '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
].join('\n') + '\n';

const rig = await startRig({ prefix: 'archive-409', projectName: 'E2EArchive', planText: PLAN_START });
const { url, planPath, archivePath } = rig;
let browser = null;

const PANEL_TEXT = 'THE PANEL\'S OWN TEXT that must survive the conflict';

try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const consoleErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push(String(e)));
  // Every window.confirm is accepted; the texts are kept so a scenario can tell whether a
  // question was asked.
  const dialogs = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });

  // Not 'networkidle': the board reads the settings again all the time.
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });

  // 1. Open the card.
  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });

  // 2. Edit the description, so the panel has unsaved text.
  const editor = page.locator('.html-editor');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(PANEL_TEXT);
  await page.waitForTimeout(400);

  // 3. A write straight to disk changes both the text and the mtime without touching the
  // server's lock.
  const external = readFileSync(planPath, 'utf8').replace(
    'Original description from disk.',
    'OUTSIDE TEXT written by Code meanwhile.',
  );
  truthy(external !== readFileSync(planPath, 'utf8'), 'archive409: the external write changed the file');
  writeFileSync(planPath, external, 'utf8');

  // 4. Archive saves first, gets a 409, and the conflict banner must show.
  await page.getByRole('button', { name: /Arkivera/ }).click();
  const banner = page.locator('[data-fidelity="panel-banner-conflict"]');
  await banner.waitFor({ timeout: 10000 });
  ok('the conflict banner shows after a 409 in the save-first step');

  // The board fetches again in the background after a 409, so the next write has a fresh mtime.
  await page.waitForTimeout(1200);

  // 5. "Keep mine, overwrite" must carry out the whole intent: save and archive.
  await page.getByRole('button', { name: 'Behåll min, skriv över' }).click();
  await page.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 15000 });

  await page.waitForTimeout(600);

  // 6. Read the result on disk, not in the interface.
  const planAfter = readFileSync(planPath, 'utf8');
  const archiveAfter = existsSync(archivePath) ? readFileSync(archivePath, 'utf8') : '';

  eq(dialogs[0], 'Arkivera ”The card to archive”?', 'archive409: the text of the archive confirmation');
  truthy(archiveAfter.includes('The card to archive'), 'archive409: the card is in PLAN-ARCHIVE.md');
  truthy(archiveAfter.includes(PANEL_TEXT), 'archive409: PLAN-ARCHIVE.md has the panel\'s text, not the one from disk');
  truthy(!archiveAfter.includes('EXTERN TEXT'), 'archive409: the external text was overwritten by the panel\'s ("Keep mine")');
  truthy(!planAfter.includes('The card to archive'), 'archive409: the card is gone from PLAN.md');
  // The browser logs the 409 we provoke as a resource error. Only that one is allowed: a
  // broader filter would hide a real error in the same flow.
  const unexpected = consoleErrors.filter(t => !/status of 409/.test(t));
  eq(unexpected, [], 'archive409: no console errors besides the provoked 409');
  eq(consoleErrors.length, 1, 'archive409: exactly one 409 was logged (the save-first step), not a loop');

  // Scenario 2: "Take the agent's version" cancels the archiving, on purpose. The text changed
  // under the user, so a confirmed archiving must not go through for a text they have never
  // seen. Making the two buttons symmetrical would break this.
  await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 10000 });
  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });

  const editor2 = page.locator('.html-editor');
  await editor2.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('TEXT TO THROW AWAY by taking Code\'s version');
  await page.waitForTimeout(400);

  const external2 = readFileSync(planPath, 'utf8').replace(
    'Original description number two.',
    'OUTSIDE TEXT NUMBER TWO written by Code.',
  );
  truthy(external2 !== readFileSync(planPath, 'utf8'), 'archive409/take-server: the external write changed the file');
  writeFileSync(planPath, external2, 'utf8');

  await page.getByRole('button', { name: /Arkivera/ }).click();
  await page.locator('[data-fidelity="panel-banner-conflict"]').waitFor({ timeout: 10000 });
  await page.waitForTimeout(1200);
  await page.getByRole('button', { name: 'Ta Codes version' }).click();
  await page.waitForTimeout(800);

  truthy(await page.locator('[data-fidelity="panel"]').isVisible(),
    'archive409/take-server: the panel stays open (the archiving was cancelled)');
  const planEfter2 = readFileSync(planPath, 'utf8');
  const archiveAfter2 = existsSync(archivePath) ? readFileSync(archivePath, 'utf8') : '';
  truthy(planEfter2.includes('The card NOT to archive'),
    'archive409/take-server: the card is still in PLAN.md');
  truthy(!archiveAfter2.includes('The card NOT to archive'),
    'archive409/take-server: the card did not end up in PLAN-ARCHIVE.md');
  // The editor syncs its DOM only when told to, so a text replaced in state alone leaves the
  // discarded one visible.
  truthy(await editor2.innerText().then(t => t.includes('OUTSIDE TEXT NUMBER TWO')),
    'archive409/take-server: the form shows the server\'s text, not the discarded one');


  // Scenario 3: restoring a draft syncs the editor's DOM. This is the other path that replaces
  // the description without changing card. If only the state is replaced, the next key the user
  // presses sends the old DOM back and the whole draft is lost.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });
  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });

  const editor3 = page.locator('.html-editor');
  await editor3.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('DRAFT TEXT TO BE RESTORED');
  // Let the draft's debounce write to localStorage.
  await page.waitForTimeout(600);

  // A reload, not a close, leaves the draft behind: a confirmed discard removes it (scenario
  // 4). A tab that dies without closing the panel is what drafts are for.
  truthy(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('wahss-draft:'))),
    'archive409/draft: the draft is in localStorage before the reload (otherwise this measures nothing)');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });

  // Open again: the draft banner must offer to restore.
  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });
  await page.locator('[data-fidelity="panel-banner-draft"]').waitFor({ timeout: 10000 });
  // A draft that is offered but not decided on belongs to the user. Two things must not remove
  // it: the autosave, which clears the draft when the form equals the card, also while the
  // banner is up, and a clean close of the panel. Wait longer than the autosave's debounce (400
  // ms) before measuring, or the check passes without the guard.
  const offeredDrafts = () => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('wahss-draft:')));
  await page.waitForTimeout(1000);
  eq((await offeredDrafts()).length, 1,
    'archive409/draft: the offered draft is still in localStorage after the autosave\'s debounce');
  await page.keyboard.press('Escape');
  await page.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 15000 });
  eq((await offeredDrafts()).length, 1,
    'archive409/draft: an offered, undecided draft survives a clean close');
  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });
  await page.locator('[data-fidelity="panel-banner-draft"]').waitFor({ timeout: 10000 });
  truthy(!(await page.locator('.html-editor').innerText()).includes('DRAFT TEXT'),
    'archive409/draft: the editor shows the server\'s text before restoring (otherwise this measures nothing)');

  await page.getByRole('button', { name: 'Återställ' }).click();
  await page.waitForTimeout(500);
  truthy((await page.locator('.html-editor').innerText()).includes('DRAFT TEXT TO BE RESTORED'),
    'archive409/draft: the editor\'s DOM shows the restored draft, not the server\'s text');

  // Scenario 4: a confirmed discard removes the draft. Otherwise the next opening offers text
  // the user just threw away. Read localStorage, where the draft is, not the banner.
  const draftKeys = () => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('wahss-draft:')));
  truthy((await draftKeys()).length === 1, 'archive409/discard: the draft exists before the discard (otherwise this measures nothing)');
  dialogs.length = 0;
  await page.locator('[data-fidelity="panel"] button[aria-label="Stäng"]').click();
  await page.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 15000 });
  eq(dialogs, ['Du har osparade ändringar. Kasta dem?'], 'archive409/discard: exactly one question was asked (the discard was confirmed)');
  eq(await draftKeys(), [], 'archive409/discard: the draft is gone from localStorage after a confirmed discard');

  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });
  await page.waitForTimeout(500);
  eq(await page.locator('[data-fidelity="panel-banner-draft"]').count(), 0,
    'archive409/discard: no draft banner when the card is opened again');

  // Scenario 5: type, undo and Escape within the debounce. The autosave waits 400 ms and is
  // cancelled when the panel closes, so the text in between would be left as a draft of a
  // change that no longer exists. A clean close removes the draft and asks nothing.
  const editor5 = page.locator('.html-editor');
  await editor5.click();
  await page.keyboard.type('x');
  await page.waitForTimeout(600);
  eq((await draftKeys()).length, 1, 'archive409/undo: "x" became a draft (otherwise this measures nothing)');
  dialogs.length = 0;
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Escape');
  await page.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 15000 });
  eq(dialogs, [], 'archive409/undo: no question about discarding, the form was clean');
  eq(await draftKeys(), [], 'archive409/undo: the draft in between is gone after a clean close');

  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });
  await page.waitForTimeout(500);
  eq(await page.locator('[data-fidelity="panel-banner-draft"]').count(), 0,
    'archive409/undo: no draft banner at the next opening');

  // A draft equal to the card is not offered. Drafts in the old format have no assigned or
  // planned, and a card without a value has them as undefined; a plain comparison would call
  // that a change.
  await page.keyboard.press('Escape');
  await page.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 15000 });
  const board5 = await fetch(`${url}/api/board/E2EArchive`).then(r => r.json());
  const card5 = board5.columns.flatMap(c => c.cards).find(k => k.title === 'The card NOT to archive');
  await page.evaluate(({ id, k }) => {
    // The old format: no assigned or planned.
    localStorage.setItem(`wahss-draft:${id}`, JSON.stringify({
      title: k.title, description: k.description || '', priority: k.priority || '',
      type: k.type || '', size: k.size || '', savedAt: Date.now(),
    }));
  }, { id: card5.id, k: card5 });
  eq((await draftKeys()).length, 1, 'archive409/equal: the old draft is in localStorage (otherwise this measures nothing)');
  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });
  await page.waitForTimeout(500);
  eq(await page.locator('[data-fidelity="panel-banner-draft"]').count(), 0,
    'archive409/equal: a draft equal to the card (old format) gives no draft banner');

  // Scenario 6: the lock banner says who holds the lock. A `ui-` lock is the user's own other
  // device, a `cli@` lock is an agent. A second tab has its own sessionStorage and so its own
  // lock name.
  await page.keyboard.press('Escape');
  await page.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 15000 });
  // No tab holds a lock now. Take it with the first page.
  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });
  await page.waitForTimeout(800); // the lock is taken asynchronously when the card opens

  const page2 = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page2.on('dialog', d => d.accept());
  await page2.goto(url, { waitUntil: 'domcontentloaded' });
  await page2.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });
  // force: dnd-kit marks a locked card aria-disabled, which Playwright counts as not clickable.
  // A real user can click it.
  await page2.locator('[data-fidelity="card"]').first().click({ force: true });
  await page2.locator('[data-fidelity="panel-banner-locked"]').waitFor({ timeout: 10000 });
  eq((await page2.locator('[data-fidelity="panel-banner-locked-text"]').innerText()).trim(),
    'Kortet är öppet på en annan enhet',
    'archive409/lock: a ui lock says "open on another device", not the agent\'s name');
  await page2.close();

  // Release the first tab's lock and take the card with a CLI lock.
  await page.keyboard.press('Escape');
  await page.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 15000 });
  await page.waitForTimeout(500);
  const idRes = await fetch(`${url}/api/board/E2EArchive`).then(r => r.json());
  const cardId = idRes.columns.flatMap(c => c.cards).find(k => k.title === 'The card NOT to archive').id;
  const lockRes = await fetch(`${url}/api/lock`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'E2EArchive', cardId, locker: 'cli@4242', reason: 'e2e', ttlSeconds: 60 }),
  });
  truthy(lockRes.ok, 'archive409/lock: the CLI lock was taken (otherwise this measures nothing)');
  const cliLockId = (await lockRes.json().catch(() => ({})))?.lock?.lockId;
  await page.locator('[data-fidelity="card"]').first().click({ force: true });
  await page.locator('[data-fidelity="panel-banner-locked"]').waitFor({ timeout: 10000 });
  eq((await page.locator('[data-fidelity="panel-banner-locked-text"]').innerText()).trim(),
    'Code redigerar kortet just nu',
    'archive409/lock: a cli@ lock names the agent');

  // Scenario 7: the blue line says who wrote. It exists only while a new card is being written,
  // because the new card's place is an index into the column as it was read. An open existing
  // card takes in the file directly. The server tells the user's other device ('me') from an
  // agent ('code') and from a change made outside the server ('unknown'), where the line names
  // no one.
  await page.keyboard.press('Escape');
  await page.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 15000 });
  truthy(cliLockId, 'archive409/blue line: the CLI lock had an id');
  await fetch(`${url}/api/lock/${encodeURIComponent(cliLockId)}`, { method: 'DELETE' });
  await page.waitForTimeout(6000); // the board's poll (5 s) sees that the lock is gone
  await page.getByRole('button', { name: 'Lägg till kort' }).first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });
  await page.locator('[data-fidelity="panel-field-input"]').fill('A new card'); // unsaved text makes the poll hold back changes
  // A write through the server without an agent header is one from the interface.
  const written = await fetch(`${url}/api/cards/E2EArchive/${encodeURIComponent(cardId)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ description: 'The other device\'s text' }),
  });
  truthy(written.ok, 'archive409/blue line: a card was changed through the server');
  await page.getByText('Filen ändrades på en annan enhet', { exact: false }).waitFor({ timeout: 20000 });
  ok('the blue line says "another device" for a write through the server');

  // An agent through the server. The line stays and its text changes.
  const byAgent = await fetch(`${url}/api/cards/E2EArchive/${encodeURIComponent(cardId)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
    body: JSON.stringify({ size: 'M' }),
  });
  truthy(byAgent.ok, 'archive409/blue line: the agent changed the card through the server');
  await page.getByText('Filen ändrades av Code – dina ändringar finns kvar lokalt', { exact: false }).waitFor({ timeout: 20000 });
  ok('the blue line names the agent for an agent\'s write');

  // Straight to disk: the writer is unknown.
  writeFileSync(planPath, readFileSync(planPath, 'utf8').replace('- **Size:** M', '- **Size:** L'), 'utf8');
  await page.getByText('Filen ändrades – dina ändringar finns kvar lokalt', { exact: false }).waitFor({ timeout: 20000 });
  ok('the blue line names no one for a write straight to disk');

} finally {
  if (browser) await browser.close().catch(() => {});
  await rig.stop();
}

process.exit(finish());

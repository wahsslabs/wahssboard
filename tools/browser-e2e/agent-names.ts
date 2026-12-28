// The people and agents on the board: the list in config.json reaches the banners, the
// "edited by" line, the comments, the front of the cards and the Assigned lists, and the settings
// write them.
//
//   N1  the tooltip on a card's assignee, and only the icon while it says who it is
//   N2  the Assigned lists in the filter, in Settings and in the panel
//   N3  after a save from the panel the names are still there (the reply to a write carries no
//       `team`), and the line says "edited by me"
//   N4  an agent's write through the server names the agent; a write straight to disk names no
//       one
//   N5  the same two writes while a new card is being written
//   N6  a CLI lock (cli-auto) shows that the agent is writing
//   N7  a name that was changed somewhere else shows at the next poll, without a reload
//   N8  Settings, the two fields: Enter and leaving the field save, an empty field removes the name,
//       a refused name stays with the reason under it, Escape takes it back, and closing the menu
//       saves
//   N9  the list under them: somebody is added, renamed and removed, the id is asked for only when it
//       is needed, and somebody with cards cannot be removed
//   N10 two with the same icon have their names on the cards; an unknown value is shown as it is
//       written, last in the filter; the filter can stay on somebody who is removed
//   N11 the default assignee is somebody that is not in the list: a new card gets `code`
//   N12 a name is saved at once also while the project commits, is the same in every project, and
//       no PLAN.md is written
//   N13 375 px, touch and dark: the menu fits, the fields are large enough
//   N14 a name that is refused after a change of project is told in the other project; Enter and Escape are left alone while a
//       character is being composed
//   N15 the settings say what is for all projects and what is only for this one
//
//   WAHSS_SCREENSHOTS=FOLDER saves pictures of the settings and of a card.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, until, boxOf } from './rig.ts';

const idA = randomUUID();
const idB = randomUUID();
const PLAN = [
  '# Test – Plan', '',
  '## Backlog', '',
  '### Card A', 'Description A.', '- **Type:** task', '- **Assigned:** code', '- **Added:** 2026-08-01', `- **Id:** ${idA}`, '',
  '### Card B', 'Description B.', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${idB}`, '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

const TEAM = [{ id: 'code', kind: 'agent', name: 'Robin' }, { id: 'chat', kind: 'agent', name: 'Kalle' }];

const chromium = await loadChromium();
let browser = null;
const rig = await startRig({ prefix: 'agent-names', projectName: 'Test', planText: PLAN, extraProjects: [{ name: 'Other', planText: PLAN }], team: TEAM });
// The default is codex, and the list has no codex.
const rig2 = await startRig({ prefix: 'agent-names-default', projectName: 'Test', planText: PLAN, uiState: { defaultAssigned: 'codex', projectOrder: ['Test'] }, extraProjects: [{ name: 'Other', planText: PLAN }], team: TEAM });
const SCREENSHOTS = process.env.WAHSS_SCREENSHOTS || '';
if (SCREENSHOTS) mkdirSync(SCREENSHOTS, { recursive: true });
const disk = () => readFileSync(rig.planPath, 'utf8');
const optionTexts = (loc) => loc.locator('option').allTextContents();
const panel = (page) => page.locator('[data-fidelity="panel"]');

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.goto(`${rig.url}/`);
  await page.getByText('Card A', { exact: true }).waitFor();

  const icon = page.locator('[data-fidelity="card"]', { hasText: 'Card A' }).locator('[data-fidelity="assigned-icon"]');
  eq(await icon.getAttribute('title'), 'Tilldelad: Robin', 'N1: the tooltip has the name');
  eq([await icon.locator('svg').count(), (await icon.textContent()), await icon.locator('.sr-only').count()], [1, 'Robin', 1], 'N1: one person and one agent: only the icon is seen, and the name is read aloud');

  await page.locator('[data-fidelity="filter-button"]').click();
  const filterNames = await optionTexts(page.locator('[data-fidelity="filter-assigned"]'));
  eq(filterNames, ['Tilldelad: alla', 'Människa', 'Robin', 'Kalle', 'Design', 'Ej tilldelad'], 'N2: the filter');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Inställningar' }).click();
  eq(await optionTexts(page.locator('[data-fidelity="settings-default-assigned"]')), ['Ingen', 'Människa', 'Robin', 'Kalle', 'Design'], 'N2: Settings');
  await page.keyboard.press('Escape');
  await page.locator('[data-fidelity="card"]', { hasText: 'Card B' }).click();
  await panel(page).waitFor();
  const assigned = panel(page).locator('select').filter({ has: page.locator('option', { hasText: 'Ej tilldelad' }) });
  eq(await optionTexts(assigned), ['Ej tilldelad', 'Människa', 'Robin', 'Kalle', 'Design'], 'N2: the panel');

  await panel(page).locator('input[type="text"]').first().fill('Card B2');
  await page.locator('[data-fidelity="btn-primary"]').click();
  await until(async () => (await panel(page).count()) === 0, 4000);
  await until(() => disk().includes('### Card B2'), 4000);
  await until(async () => (await page.getByText('redigerad av mig').count()) > 0, 4000);
  eq(await page.getByText('redigerad av mig').count(), 1, 'N3: the line says "edited by me" after our own write');
  eq(await icon.getAttribute('title'), 'Tilldelad: Robin', 'N3: the name is still there after our own write');
  await page.waitForTimeout(6000); // one poll after the write
  eq(await icon.getAttribute('title'), 'Tilldelad: Robin', 'N3: and after the next poll');

  const agentWrites = (description) => fetch(`${rig.url}/api/cards/Test/${idA}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' }, body: JSON.stringify({ description }),
  });
  eq((await agentWrites('Description A, changed.')).status, 200, 'N4: the agent\'s write');
  await until(async () => (await page.getByText('redigerad av Robin').count()) > 0, 12000);
  eq(await page.getByText('redigerad av Robin').count(), 1, 'N4: an agent\'s write is shown with the agent\'s name');
  writeFileSync(rig.planPath, disk().replace('Description A, changed.', 'Description A, on disk.'), 'utf8');
  await until(async () => (await page.getByText('ändrad', { exact: true }).count()) > 0, 12000);
  eq([await page.getByText('ändrad', { exact: true }).count(), await page.getByText(/redigerad av/).count()], [1, 0], 'N4: a write straight to disk names no one');

  // N5: the line exists only while a new card is being written. An open existing card takes in
  // the file directly.
  await page.getByRole('button', { name: 'Lägg till kort' }).first().click();
  await panel(page).waitFor();
  await panel(page).locator('input[type="text"]').first().fill('New card, unsaved');
  const onB = await fetch(`${rig.url}/api/cards/Test/${idB}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
    body: JSON.stringify({ title: 'Card B2, changed again' }),
  });
  eq(onB.status, 200, 'N5: the agent\'s write');
  const bannerText = 'Filen ändrades av Robin – dina ändringar finns kvar lokalt';
  await until(async () => (await page.getByText(bannerText).count()) > 0, 12000);
  eq(await page.getByText(bannerText).count(), 1, 'N5: the banner names the agent');
  writeFileSync(rig.planPath, disk().replace('### Card B2, changed again', '### Card B2, on disk again'), 'utf8');
  const unknownText = 'Filen ändrades – dina ändringar finns kvar lokalt';
  await until(async () => (await page.getByText(unknownText).count()) > 0, 12000);
  eq([await page.getByText(unknownText).count(), await page.getByText(bannerText).count()], [1, 0], 'N5: a write straight to disk names no one');
  await page.keyboard.press('Escape'); // the panel asks whether to discard, and the dialog handler accepts
  await until(async () => (await panel(page).count()) === 0, 4000);

  const lock = await fetch(`${rig.url}/api/lock`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'Test', cardId: idA, locker: 'cli-auto', reason: 'e2e' }),
  });
  eq(lock.status < 300, true, 'N6: the lock is taken');
  await until(async () => (await page.getByText('Robin skriver…').count()) > 0, 12000);
  eq(await page.getByText('Robin skriver…').count(), 1, 'N6: a CLI lock is shown as the agent writing');
  await fetch(`${rig.url}/api/lock/${(await lock.json()).lock.lockId}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } });

  const api = (method: string, path: string, body?: object) => fetch(`${rig.url}/api/${path}`, { method, headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' }, ...(body && { body: JSON.stringify(body) }) });
  eq((await api('PATCH', 'team/code', { name: 'Nisse' })).status, 200, 'N7: the name is changed by somebody else');
  await until(async () => (await icon.getAttribute('title')) === 'Tilldelad: Nisse', 12000);
  eq(await icon.getAttribute('title'), 'Tilldelad: Nisse', 'N7: a new name shows after the next poll, without a reload');

  // ── N8 ──
  const menu = page.locator('[data-fidelity="settings-menu"]');
  const openSettings = async (p = page) => { await p.getByRole('button', { name: 'Inställningar' }).click(); await p.locator('[data-fidelity="settings-menu"]').waitFor(); };
  const you = page.getByLabel('Ditt namn'), agent = page.getByLabel('Agentens namn');
  const people = () => (JSON.parse(readFileSync(rig.configPath, 'utf8')).team as { id: string; kind: string; name: string }[]).map(m => `${m.kind} ${m.id}: ${m.name}`);
  const saved = (line: string, there = true) => until(() => people().includes(line) === there, 5000);
  await openSettings();
  eq(await menu.getByText(/Gäller i alla projekt\. Sparas på datorn/).count(), 1, 'N8: the section says that the names are for every project, and where they are saved');
  const all = page.getByRole('group', { name: 'Alla projekt' }), only = page.getByRole('group', { name: 'Bara Test' });
  eq([await all.getByLabel('Ditt namn').count(), await all.getByLabel('Tema').count(), await all.locator('[data-fidelity="settings-col-new"]').count(), await only.locator('[data-fidelity="settings-col-new"]').count(), await only.locator('input[type="text"], select').count()], [1, 1, 0, 1, 0], 'N15: the names and the looks are for all projects, and the columns only for this one');
  eq([await you.inputValue(), await you.getAttribute('placeholder'), await agent.inputValue(), await agent.getAttribute('placeholder')], ['', 'Människa', 'Nisse', 'Code'], 'N8: the fields have the names, and the usual ones as placeholders');
  await you.fill('Åsa'); await you.press('Enter');
  truthy(await saved('person human: Åsa'), 'N8: Enter saves');
  await agent.fill(''); await you.focus();
  truthy(await saved('agent code: Nisse', false), 'N8: an empty field takes the line away');
  truthy(await until(async () => (await icon.getAttribute('title')) === 'Tilldelad: Code', 5000), 'N8: and the usual name is back');
  await agent.fill('Alla'); await agent.press('Enter');
  const alert = menu.getByRole('alert');
  await alert.waitFor();
  eq([await alert.textContent(), await agent.inputValue(), await agent.getAttribute('aria-invalid'), (await agent.getAttribute('aria-describedby'))?.includes(await alert.getAttribute('id') ?? '-')],
    ['”Alla” betyder redan något annat och går inte att använda. Ingenting sparades.', 'Alla', 'true', true], 'N8: a refused name stays, with the reason in Swedish');
  if (SCREENSHOTS) await page.screenshot({ path: `${SCREENSHOTS}/settings-refused.png` });
  await agent.press('Escape');
  eq([await agent.inputValue(), await alert.count(), await menu.count()], ['', 0, 1], 'N8: Escape takes it back and leaves the menu open');
  await agent.press('Escape');
  eq(await menu.count(), 0, 'N8: the next Escape closes the menu');
  await openSettings();
  await agent.fill('åsa'); await agent.press('Enter');
  await alert.waitFor();
  eq(await alert.textContent(), '”åsa” betyder redan Åsa. Ingenting sparades. Välj något annat.', 'N8: a name that somebody has');
  await agent.fill('Codex');
  await page.mouse.click(300, 700);
  truthy(await saved('agent code: Codex'), 'N8: closing the menu saves');
  await openSettings();
  await agent.fill('Du');
  await page.mouse.click(300, 700);
  truthy(await until(async () => (await page.getByText(/”Du” betyder redan något annat/).count()) > 0, 5000), 'N8: a refusal after the menu has closed is shown on the board');

  // ── N9 and N10 ──
  await page.reload();
  await page.getByText('Card A', { exact: true }).waitFor();
  await openSettings();
  const more = page.locator('[data-fidelity="settings-team-more"]');
  eq([await more.getAttribute('aria-expanded'), await page.locator('[data-fidelity="settings-team-row"]').allTextContents()], ['true', ['Kalle', 'Design']], 'N9: the list is open when somebody has a name');
  await page.locator('[data-fidelity="settings-team-new-agent"]').click();
  const dialog = page.locator('[data-fidelity="team-dialog"]');
  await dialog.waitFor();
  eq([await dialog.getByText('Ny agent').count(), await dialog.locator('input').count(), await dialog.locator('#team-name').evaluate(el => el === document.activeElement)], [1, 1, true], 'N9: the dialog asks only for the name');
  await dialog.locator('#team-name').fill('Søren'); await page.keyboard.press('Enter');
  await dialog.locator('#team-id').waitFor();
  eq(await dialog.getByRole('alert').textContent(), 'Det går inte att göra ett id av namnet. Ingenting sparades. Skriv ett själv, till exempel kim.', 'N9: a name without an id gets a field for it');
  if (SCREENSHOTS) await page.screenshot({ path: `${SCREENSHOTS}/dialog-id.png` });
  truthy(await until(() => dialog.locator('#team-id').evaluate(el => el === document.activeElement), 2000), 'N9: and the cursor is in it');
  await dialog.locator('#team-id').fill('soren'); await page.keyboard.press('Enter');
  truthy(await saved('agent soren: Søren'), 'N9: added');
  await until(async () => (await dialog.count()) === 0, 4000);
  truthy(await until(() => page.locator('[data-fidelity="settings-button"]').evaluate(el => el === document.activeElement), 2000), 'N9: the focus goes back to Settings');
  const names = () => page.locator('[data-fidelity="card"]').evaluateAll(els => els.map(el => { const a = el.querySelector('[data-fidelity="assigned-icon"]'); return a ? `${a.querySelector('svg') ? 'icon ' : ''}${a.querySelector('span')?.classList.contains('sr-only') ? '' : a.textContent}`.trim() : ''; }));
  eq(await names(), ['icon Codex', ''], 'N10: two agents with the same icon: the name is seen');
  writeFileSync(rig.planPath, disk().replace('Card B2, on disk again\nDescription B.\n', 'Card B2, on disk again\nDescription B.\n- **Assigned:** Grok Bot\n'), 'utf8');
  truthy(await until(async () => (await names())[1] === 'Grok Bot', 12000), `N10: an unknown value is shown as it is written (${await names()})`);
  if (SCREENSHOTS) await page.screenshot({ path: `${SCREENSHOTS}/cards-two-agents.png` });
  await page.locator('[data-fidelity="filter-button"]').click();
  const filter = page.locator('[data-fidelity="filter-assigned"]');
  eq((await optionTexts(filter)).slice(-3), ['Søren', 'Ej tilldelad', 'Grok Bot'], 'N10: and last in the filter');
  await filter.selectOption('grok bot');
  eq(await page.locator('[data-fidelity="card"]').count(), 1, 'N10: the filter finds it');
  await filter.selectOption('soren');
  await fetch(`${rig.url}/api/team/soren`, { method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' } });
  truthy(await until(async () => (await optionTexts(filter)).at(-1) === 'soren', 12000), 'N10: somebody is removed while the filter is on them, and the choice stays');
  eq(await filter.inputValue(), 'soren', 'N10: the list shows the choice');
  await filter.selectOption(''); await page.keyboard.press('Escape');

  await openSettings();
  await page.locator('[data-fidelity="settings-team-new-person"]').click();
  await dialog.locator('#team-name').fill('Kim Berg'); await page.keyboard.press('Enter');
  truthy(await saved('person kim-berg: Kim Berg'), 'N9: a person is added');
  await until(async () => (await dialog.count()) === 0, 4000);
  await fetch(`${rig.url}/api/cards/Test/${idB}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' }, body: JSON.stringify({ assigned: 'kim-berg' }) });
  await openSettings();
  await page.getByRole('button', { name: 'Byt namn på Kim Berg' }).click();
  await dialog.locator('#team-name').fill('Kim'); await page.keyboard.press('Enter');
  truthy(await saved('person kim-berg: Kim'), 'N9: renamed');
  await until(async () => (await dialog.count()) === 0, 4000);
  await openSettings();
  await page.getByRole('button', { name: 'Ta bort Kim', exact: true }).click();
  eq([await dialog.getAttribute('role'), /behåller id:t kim-berg/.test(await dialog.textContent() ?? '')], ['alertdialog', true], 'N9: removing asks first');
  await page.keyboard.press('Enter');
  await dialog.getByRole('alert').waitFor();
  eq(await dialog.getByRole('alert').textContent(), 'Kim har kort utanför Done (1): Card B2, on disk again (Test). Ingenting sparades. Ge dem till någon annan först.', 'N9: somebody with cards cannot be removed, and the card is named');
  await page.keyboard.press('Escape');
  // A project whose plan is gone: its cards may have the id.
  const other = rig.extraPlanPaths[0], otherPlan = readFileSync(other, 'utf8');
  const unread = page.getByText('gick inte att läsa');
  rmSync(other);
  await openSettings();
  await page.getByRole('button', { name: 'Ta bort namnet Kalle' }).click();
  await page.keyboard.press('Enter');
  truthy(await saved('agent chat: Kalle', false), 'N9: the name of a built-in agent is removed, and the agent stays');
  await until(async () => (await dialog.count()) === 0, 4000);
  eq(await unread.count(), 0, 'N9: a built-in agent stays, so an unread project is not told');
  await openSettings();
  await page.getByRole('button', { name: 'Ny agent…' }).click();
  await dialog.locator('#team-name').fill('Tillf'); await page.keyboard.press('Enter');
  truthy(await saved('agent tillf: Tillf'), 'N9: an agent is added while a project cannot be read');
  eq(await until(async () => (await unread.count()) === 1, 4000) && await unread.textContent(), 'Korten i Other gick inte att läsa. Något av dem kan ha id:t tillf.', 'N9: and the board tells which project');
  writeFileSync(other, otherPlan);
  await openSettings();
  await page.getByRole('button', { name: 'Ta bort Tillf', exact: true }).click();
  await page.keyboard.press('Enter');
  truthy(await saved('agent tillf: Tillf', false), 'N9: and removed again');
  await until(async () => (await dialog.count()) === 0, 4000);

  // A poll that was on its way when a name was changed here has the old list.
  let release = () => {};
  const held = new Promise<void>(done => { release = done; });
  let waiting = false;
  await page.route('**/api/board/Test*', async r => { const old = await r.fetch(); waiting = true; await held; await r.fulfill({ response: old }); });
  await until(() => waiting, 8000);
  await openSettings();
  await agent.fill('Stina'); await agent.press('Enter');
  truthy(await saved('agent code: Stina'), 'N7: a name is changed while a poll is on its way');
  await until(async () => (await icon.getAttribute('title')) === 'Tilldelad: Stina', 4000);
  await page.evaluate(() => {
    const el = document.querySelector('[data-fidelity="assigned-icon"]')!, seen: string[] = [];
    (window as any).seenNames = seen;
    new MutationObserver(() => seen.push(el.getAttribute('title') ?? '')).observe(el, { attributes: true });
  });
  release();
  await page.waitForTimeout(800);
  eq([await icon.getAttribute('title'), await page.evaluate(() => (window as any).seenNames)], ['Tilldelad: Stina', []], 'N7: and the answer does not take it back');
  await page.unroute('**/api/board/Test*');
  await page.keyboard.press('Escape');

  // ── N12 ──
  const { holder } = await (await api('POST', 'pause/Test', { ttlSeconds: 60 })).json();
  const plans = () => [rig.planPath, rig.extraPlanPaths[0]].map(f => readFileSync(f, 'utf8'));
  const before = plans();
  await openSettings();
  await agent.fill('Robin'); await agent.press('Enter');
  truthy(await saved('agent code: Robin'), 'N12: the name is saved while the project commits');
  await until(async () => (await agent.getAttribute('readonly')) === null, 4000);
  eq(plans(), before, 'N12: and no PLAN.md is written');
  await api('DELETE', `pause/Test/${holder}`);
  await page.waitForTimeout(6000);
  eq([await icon.getAttribute('title'), await agent.inputValue()], ['Tilldelad: Robin', 'Robin'], 'N12: the next poll keeps it');
  if (SCREENSHOTS) await page.screenshot({ path: `${SCREENSHOTS}/settings-light.png` });
  await page.keyboard.press('Escape');
  await page.locator('[data-fidelity="tab"]', { hasText: 'Other' }).first().click();
  await until(async () => (await page.title()).startsWith('Other'), 4000);
  truthy(await until(async () => (await icon.getAttribute('title')) === 'Tilldelad: Robin', 8000), 'N12: the other project has the same name');
  await ctx.close();

  // ── N13 ──
  for (const [name, options] of [['375-light', { viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true }], ['375-dark', { viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true, colorScheme: 'dark' }], ['dark', { viewport: { width: 1280, height: 800 }, colorScheme: 'dark' }]] as const) {
    const c = await browser.newContext(options);
    const p = await c.newPage();
    await p.goto(`${rig.url}/`);
    await p.getByText('Card A', { exact: true }).waitFor();
    if (SCREENSHOTS) await p.screenshot({ path: `${SCREENSHOTS}/cards-${name}.png` });
    await openSettings(p);
    const field = p.getByLabel('Ditt namn');
    await field.scrollIntoViewIfNeeded();
    const m = await boxOf(p.locator('[data-fidelity="settings-menu"]')), f = await boxOf(field);
    truthy(m.x >= 0 && m.x + m.width <= options.viewport.width && f.x >= m.x && f.x + f.width <= m.x + m.width, `N13: ${name}: the menu and the field fit (${JSON.stringify([m, f])})`);
    eq(await p.locator('[data-fidelity="settings-menu"]').evaluate(el => el.scrollWidth <= el.clientWidth), true, `N13: ${name}: nothing sticks out sideways`);
    if (options.viewport.width === 375) truthy(f.height >= 34 && await field.evaluate(el => getComputedStyle(el).fontSize) === '16px', `N13: ${name}: large enough to press, and iOS does not zoom in (${f.height})`);
    if (SCREENSHOTS) await p.screenshot({ path: `${SCREENSHOTS}/settings-${name}.png` });
    await c.close();
  }

  // ── N11 ──
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p2 = await ctx2.newPage();
  await p2.goto(`${rig2.url}/`);
  await p2.getByText('Card A', { exact: true }).waitFor();
  await openSettings(p2);
  eq(await p2.locator('[data-fidelity="settings-default-assigned"]').inputValue(), 'code', 'N11: Settings show what a new card gets here');
  // ── N14 ──
  const field2 = p2.getByLabel('Ditt namn'), menu2 = p2.locator('[data-fidelity="settings-menu"]');
  await field2.fill('Kim');
  for (const key of ['Enter', 'Escape']) {
    await field2.evaluate((el, k) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, isComposing: true })), key);
    await p2.waitForTimeout(300);
    eq([await field2.inputValue(), await menu2.count(), /human/.test(readFileSync(rig2.configPath, 'utf8'))], ['Kim', 1, false], `N14: ${key} does nothing while a character is being composed`);
  }
  const told = p2.locator('[data-fidelity="name-error"]');
  const tab = (name: string) => p2.locator('[data-fidelity="tab"]', { hasText: name }).first();
  await p2.route('**/api/team/**', async r => { await new Promise(done => setTimeout(done, 800)); await r.continue(); });
  await field2.fill('Alla');
  await tab('Other').click();
  await until(async () => (await told.count()) > 0, 8000);
  eq([(await p2.title()).startsWith('Other'), await told.locator('span span').textContent()], [true, 'Namnet sparades inte. ”Alla” betyder redan något annat och går inte att använda. Ingenting sparades.'], 'N14: the refusal is told in the other project');
  if (SCREENSHOTS) await p2.screenshot({ path: `${SCREENSHOTS}/refused-other-project.png` });
  await told.getByRole('button').click();
  eq(await told.count(), 0, 'N14: it can be closed');
  await tab('Test').click();
  await until(async () => (await p2.title()).startsWith('Test'), 4000);
  await p2.getByRole('button', { name: 'Lägg till kort' }).first().click();
  await panel(p2).locator('input[type="text"]').first().fill('From the default');
  await p2.locator('[data-fidelity="btn-primary"]').click();
  truthy(await until(() => /### From the default\n(- .*\n)*- \*\*Assigned:\*\* code\n/.test(readFileSync(rig2.planPath, 'utf8')), 5000), 'N11: and the card is saved, for code');
  truthy((await p2.getByText(/redigerad av AI/).count()) === 0, '"AI" is not shown anywhere');
  await ctx2.close();
} finally {
  if (browser) await browser.close();
  await rig.stop();
  await rig2.stop();
}
process.exit(finish());

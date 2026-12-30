// Settings in the header. The result is read on disk, in PLAN.md and the server's
// ui-state.json, not only on the page.
//
//   S1  the default assignee is saved on the server, fills in the panel for a new card, ends up
//       in the file, and reaches another device
//   S2  an untouched new-card panel closes without a question: the filled-in value is not a
//       change
//   S3  an empty optional column is switched off and on
//   S4  adding a column that PLAN.md does not have writes it to the file and shows it, also
//       when an old ui-state has it as hidden
//   S5  390 px touch screen: the button is an icon only, the menu fits in the window, and it
//       stays when the keyboard opens and closes. A dialog lies above the keyboard
//   S6  the theme: following the system live, forcing dark or light, reaching another device,
//       and applying before the app has started so that a reload does not flash the wrong theme
//   S7  the name in the header: what is typed shows at once, there and in the tab of the browser,
//       reaches another device and a reload, and an empty field leaves only the icon
//   S8  what the program is, opened with the keyboard: the version, the license and the links, without
//       asking any other server. Tab stays in the dialog, and on a phone the whole of it can be seen

/* global document, window */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, until, boxOf } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const cardLines = (name) => [
  `### ${name}`, `Description ${name}.`, '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, '',
];
// Discovery is in the file and empty (S3). Waiting and Later are missing (S4).
const PLAN_START = [
  '# E2E-Settings – Plan', '', '---', '',
  '## Discovery', '',
  '## Backlog', '',
  ...['Alfa', 'Bravo'].flatMap(cardLines),
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

const PROJECT = 'E2ESettings';
const rig = await startRig({ prefix: 'settings', projectName: PROJECT, planText: PLAN_START, team: [{ id: 'chat', kind: 'agent', name: 'Chat' }, { id: 'design', kind: 'agent', name: 'Design' }] });
const chromium = await loadChromium();
let browser = null;

const disk = () => readFileSync(rig.planPath, 'utf8');
const uiStatePath = resolve(rig.dir, 'logs', 'ui-state.json');
// ui-state is written a moment after a change, since the client batches its patches.
const uiState = () => (existsSync(uiStatePath) ? JSON.parse(readFileSync(uiStatePath, 'utf8')) : {});
const columns = page => page.locator('[data-fidelity="column-name"]').allInnerTexts();
const has = (list, name) => list.some(n => n.trim() === name);

async function openMenu(page) {
  if (await page.locator('[data-fidelity="settings-menu"]').count() === 0) {
    await page.locator('[data-fidelity="settings-button"]').click();
  }
  await page.locator('[data-fidelity="settings-menu"]').waitFor({ state: 'visible', timeout: 5000 });
}
const menuRow = (page, name) => page.locator('[data-fidelity="settings-menu"] .toolbar-menu-row', { hasText: name });

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  // The question about discarding is a window.confirm. Count it, and answer yes so that the
  // panel closes in the control case.
  let questions = 0;
  page.on('dialog', d => { questions++; d.accept(); });

  await page.goto(`${rig.url}/#project=${PROJECT}`);
  await page.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });

  truthy(await page.locator('[data-fidelity="settings-button"]').isVisible(), 'S0: Settings is in the header');
  eq(await page.getByRole('button', { name: 'Kolumner', exact: true }).count(), 0, 'S0: the toolbar has no button for columns');
  await openMenu(page);
  const list = page.locator('[data-fidelity="settings-default-assigned"]');
  eq(await list.inputValue(), 'code', 'S0: the default assignee is Code before anything is chosen');
  eq(await list.locator('option').allInnerTexts(), ['Ingen', 'Människa', 'Code', 'Chat', 'Design'], 'S0: the list\'s options, with two that were added');

  // S1: the default follows to the new-card panel, the disk and the next device
  await list.selectOption('chat');
  truthy(await until(() => uiState().defaultAssigned === 'chat', 5000), 'S1: the choice is written to the server\'s ui-state.json');
  await page.keyboard.press('Escape');
  eq(await page.locator('[data-fidelity="settings-menu"]').count(), 0, 'S1: Esc closes the menu');

  const backlog = page.locator('[data-fidelity="column"]', { has: page.locator('[data-fidelity="column-name"]', { hasText: 'Backlog' }) });
  await backlog.locator('button[title="Lägg till kort i denna kolumn"]').click();
  const panel = page.locator('[data-fidelity="panel"]');
  await panel.waitFor({ state: 'visible', timeout: 5000 });
  const assigned = panel.locator('select').filter({ has: page.locator('option', { hasText: 'Ej tilldelad' }) });
  eq(await assigned.inputValue(), 'chat', 'S1: the new-card panel is filled in with Chat');
  await panel.locator('[data-fidelity="panel-field-input"]').first().fill('Created with default value');
  await panel.locator('[data-fidelity="btn-primary"]').click();
  await panel.waitFor({ state: 'hidden', timeout: 5000 });
  truthy(await until(() => /### Created with default value[\s\S]*?- \*\*Assigned:\*\* chat/.test(disk()), 5000),
    'S1: the card on disk is assigned to chat');
  eq(questions, 0, 'S1: no question was asked when the card was created');

  // Another device: a new context without localStorage. The value comes from the server.
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page2 = await ctx2.newPage();
  await page2.goto(`${rig.url}/#project=${PROJECT}`);
  await page2.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
  await openMenu(page2);
  truthy(await until(async () => (await page2.locator('[data-fidelity="settings-default-assigned"]').inputValue()) === 'chat', 5000),
    'S1: another device sees Chat as the default');
  // And live: a change here must reach the first page without a reload.
  await page2.locator('[data-fidelity="settings-default-assigned"]').selectOption('');
  await openMenu(page);
  truthy(await until(async () => (await list.inputValue()) === '', 5000), 'S1: the choice of no one on the other device reaches the first one live');
  truthy(await until(() => uiState().defaultAssigned === '', 5000), 'S1: no one is saved as an empty string, not as a missing value');
  await ctx2.close();
  await list.selectOption('design');
  truthy(await until(() => uiState().defaultAssigned === 'design', 5000), 'S1: a new choice (Design) is saved');
  await page.keyboard.press('Escape');

  questions = 0;
  await backlog.locator('button[title="Lägg till kort i denna kolumn"]').click();
  await panel.waitFor({ state: 'visible', timeout: 5000 });
  eq(await assigned.inputValue(), 'design', 'S2: the panel is filled in with Design');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden', timeout: 5000 });
  eq(questions, 0, 'S2: an untouched new-card panel closes with Esc without a question');
  await backlog.locator('button[title="Lägg till kort i denna kolumn"]').click();
  await panel.waitFor({ state: 'visible', timeout: 5000 });
  await assigned.selectOption('human');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden', timeout: 5000 });
  eq(questions, 1, 'S2 control: a changed assignee in the new-card panel gives the question');
  // Back to the starting value is not a change.
  questions = 0;
  await backlog.locator('button[title="Lägg till kort i denna kolumn"]').click();
  await panel.waitFor({ state: 'visible', timeout: 5000 });
  await assigned.selectOption('');
  await assigned.selectOption('design');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden', timeout: 5000 });
  eq(questions, 0, 'S2: an assignee changed and set back to the starting value gives no question');

  truthy(has(await columns(page), 'Discovery'), 'S3: Discovery shows from the start');
  await openMenu(page);
  const discovery = menuRow(page, 'Discovery').locator('input[type="checkbox"]');
  eq([await discovery.isChecked(), await discovery.isDisabled()], [true, false], 'S3: an empty column is checked and can be unchecked');
  await discovery.click();
  truthy(await until(async () => !has(await columns(page), 'Discovery'), 5000), 'S3: an unchecked column disappears from the board');
  truthy(await until(() => (uiState().hiddenCols?.[PROJECT] || []).includes('discovery'), 5000), 'S3: ui-state.json has the hidden column');
  eq(await discovery.isChecked(), false, 'S3: the box is unchecked');
  await discovery.click();
  truthy(await until(async () => has(await columns(page), 'Discovery'), 5000), 'S3: a checked column comes back');
  truthy(await until(() => !(uiState().hiddenCols?.[PROJECT] || []).includes('discovery'), 5000), 'S3: ui-state.json no longer has the hidden column');
  // A column with cards cannot be hidden.
  const b0 = await rig.board();
  const r = await fetch(`${rig.url}/api/cards/${PROJECT}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Idea in Discovery', column: 'discovery', mtime: b0.mtime }),
  });
  eq(r.status < 300, true, `S3: a card was created in Discovery through the API (status ${r.status})`);
  truthy(await until(async () => await discovery.isDisabled(), 15000), 'S3: a column with cards has a disabled box');
  eq(await discovery.isChecked(), true, 'S3: the disabled box is checked');
  eq((await menuRow(page, 'Discovery').locator('.toolbar-menu-count').innerText()).trim(), '1 kort', 'S3: the row shows the number of cards');

  eq(/^## (⏸️ )?Waiting/m.test(disk()), false, 'S4: PLAN.md has no Waiting to begin with');
  const addButton = page.locator('[data-fidelity="settings-col-add"]', { hasText: 'Waiting' });
  eq((await addButton.locator('.toolbar-menu-count').innerText()).trim(), 'lägg till', 'S4: the row for a missing column offers to add it');
  await addButton.click();
  truthy(await until(() => /^## .*Waiting/m.test(disk()), 5000), 'S4: the column is written to PLAN.md');
  truthy(await until(async () => has(await columns(page), 'Waiting'), 5000), 'S4: the column shows on the board');
  eq(await page.locator('[data-fidelity="settings-col-add"]', { hasText: 'Waiting' }).count(), 0, 'S4: the offer to add Waiting is gone');
  eq(await menuRow(page, 'Waiting').locator('input[type="checkbox"]').isChecked(), true, 'S4: Waiting is now a checked row');

  // A column can be left as hidden in ui-state after it was deleted from the file. It must show
  // when it is added again.
  await fetch(`${rig.url}/api/ui-state`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ patch: { hiddenCols: { [PROJECT]: ['later'] } } }),
  });
  truthy(await until(() => (uiState().hiddenCols?.[PROJECT] || []).includes('later'), 5000), 'S4: Later is hidden in ui-state before it is added');
  await page.reload();
  await page.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
  await openMenu(page);
  await page.locator('[data-fidelity="settings-col-add"]', { hasText: 'Later' }).click();
  truthy(await until(() => /^## .*Later/m.test(disk()), 5000), 'S4: Later is written to PLAN.md');
  truthy(await until(async () => has(await columns(page), 'Later'), 5000), 'S4: a column that was hidden shows once it is added');
  truthy(await until(() => !(uiState().hiddenCols?.[PROJECT] || []).includes('later'), 5000), 'S4: Later is no longer hidden in ui-state');
  await ctx.close();

  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const mpage = await mob.newPage();
  await mpage.goto(`${rig.url}/#project=${PROJECT}`);
  await mpage.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
  eq(await mpage.evaluate(() => window.matchMedia('(pointer: coarse)').matches), true, 'S5: the context is a touch screen');
  const button = mpage.locator('[data-fidelity="settings-button"]');
  const buttonBox = await boxOf(button);
  eq([Math.round(buttonBox.width), Math.round(buttonBox.height)], [44, 36], 'S5: the button is 44 x 36 on a touch screen');
  eq(await button.locator('.header-btn-label').isVisible(), false, 'S5: the label is not shown');
  eq(await button.getAttribute('aria-label'), 'Inställningar', 'S5: the button keeps its name for screen readers');
  await button.tap();
  const menu = mpage.locator('[data-fidelity="settings-menu"]');
  await menu.waitFor({ state: 'visible', timeout: 5000 });
  const m = await boxOf(menu);
  eq(Math.round(m.width), 264, 'S5: the menu is 264 wide');
  const rowHeights = await menu.locator('.toolbar-menu-row').evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().height)));
  eq([rowHeights.length > 2, [...new Set(rowHeights)]], [true, [36]], 'S5: every row is as high, with and without buttons');
  const phoneName = menu.locator('[data-fidelity="settings-board-name"]');
  await phoneName.fill('Skrivet i telefonen');
  truthy(await until(() => uiState().boardName === 'Skrivet i telefonen', 5000), 'S5: the name in the header can be changed on a phone');
  truthy(await menu.getByText(sv.settings.boardNameHint).isVisible(), 'S5: ...and the menu says that a computer shows it');
  await phoneName.fill('Wahssboard');
  truthy(await until(() => uiState().boardName === 'Wahssboard', 5000), 'S5: ...and changed back');
  truthy(m.x >= 0 && m.x + m.width <= 390, `S5: the menu fits in the window (x ${Math.round(m.x)}-${Math.round(m.x + m.width)})`);
  eq(await mpage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, 'S5: no horizontal overflow');
  // The page goes back when a keyboard closes, and a menu that was opened before that follows its button.
  const shift = (px: number) => mpage.evaluate(y => {
    document.querySelector<HTMLElement>('[data-fidelity="settings-button"]')!.style.transform = `translateY(${y}px)`;
    document.dispatchEvent(new Event('scroll'));
  }, px);
  const menuAt = (await boxOf(menu)).y;
  await mpage.evaluate(() => (document.activeElement as HTMLElement).blur());
  await shift(30);
  truthy(await until(async () => Math.round((await boxOf(menu)).y - menuAt) === 30, 2000), `S5: the menu follows its button (${(await boxOf(menu)).y - menuAt})`);
  await shift(0);
  await until(async () => Math.round((await boxOf(menu)).y - menuAt) === 0, 2000);
  // The keyboard of a phone moves the page up, and down again when it closes.
  const teamField = menu.locator('.settings-name').first();
  await teamField.tap();
  const agentField = menu.locator('.settings-name').nth(1);
  await agentField.tap();
  const f = await boxOf(agentField);
  const short = await boxOf(menu);
  eq(Math.round(short.y + short.height - f.y - f.height), 64, 'S5: ...and no higher than it has to, with room for the text below it');
  truthy(f.y > 0 && f.y + f.height < 844 / 2, `S5: the field that is typed in lies above the keyboard (${Math.round(f.y)}-${Math.round(f.y + f.height)})`);
  await teamField.tap();
  const moved = () => mpage.evaluate(() => { document.dispatchEvent(new Event('scroll')); });
  await moved();
  await teamField.pressSequentially('Pelle');
  eq([await menu.count(), await teamField.inputValue()], [1, 'Pelle'], 'S5: the menu stays when the keyboard opens, and a name can be typed');
  await teamField.press('Enter');
  await moved();
  truthy(await until(() => /Pelle/.test(readFileSync(rig.configPath, 'utf8')), 5000), 'S5: the name is saved');
  eq(await menu.count(), 1, 'S5: the menu stays when the keyboard closes');
  await menuRow(mpage, sv.settings.newColumn).tap();
  const dialog = mpage.locator('[data-fidelity="column-dialog"]');
  await dialog.waitFor({ state: 'visible', timeout: 5000 });
  const KEYBOARD = 844 / 2;  // Its upper edge on an iPhone is a little below the middle.
  const d = await boxOf(dialog);
  truthy(d.y >= 0 && d.y + d.height < KEYBOARD, `S5: a dialog with a field lies above the keyboard (${Math.round(d.y)}-${Math.round(d.y + d.height)})`);
  await dialog.getByRole('button', { name: sv.common.cancel }).tap();
  await mob.close();

  // S6. Light and dark are measured on the page's background (the token --bg).
  const LIGHT = 'rgb(250, 250, 250)', DARK = 'rgb(5, 5, 7)';
  const tctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const tpage = await tctx.newPage();
  tpage.on('pageerror', e => errors.push(String(e)));
  const theme = () => tpage.evaluate(() => [document.documentElement.dataset.theme, window.getComputedStyle(document.body).backgroundColor]);
  await tpage.goto(`${rig.url}/#project=${PROJECT}`);
  await tpage.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
  eq(await theme(), ['light', LIGHT], 'S6: following the system (the default) on a light system gives light');
  await tpage.emulateMedia({ colorScheme: 'dark' });
  truthy(await until(async () => JSON.stringify(await theme()) === JSON.stringify(['dark', DARK]), 3000), 'S6: the system turns dark and the app follows live');
  await tpage.emulateMedia({ colorScheme: 'light' });
  truthy(await until(async () => JSON.stringify(await theme()) === JSON.stringify(['light', LIGHT]), 3000), 'S6: ...and back to light');
  await openMenu(tpage);
  const themeList = tpage.locator('[data-fidelity="settings-theme"]');
  eq(await themeList.inputValue(), 'system', 'S6: the list is on following the system');
  eq(await themeList.locator('option').allInnerTexts(), ['Följ systemet', 'Ljust', 'Mörkt'], 'S6: the list\'s options');
  await themeList.selectOption('dark');
  truthy(await until(async () => JSON.stringify(await theme()) === JSON.stringify(['dark', DARK]), 3000), 'S6: dark forces the dark theme on a light system');
  truthy(await until(() => uiState().theme === 'dark', 5000), 'S6: the choice is written to the server\'s ui-state.json');
  eq(uiState().defaultAssigned, 'design', 'S6: the other settings are kept when the theme is saved');
  await tpage.emulateMedia({ colorScheme: 'dark' });
  await tpage.emulateMedia({ colorScheme: 'light' });
  await tpage.waitForTimeout(300);
  eq(await theme(), ['dark', DARK], 'S6: a forced theme does not follow the system');
  // After a reload the theme must apply before the app has started. The bundle is held back, so
  // what is measured is index.html's own script against the cache.
  let release;
  const gate = new Promise(r => { release = r; });
  await tpage.route('**/assets/*.js', async route => { await gate; return route.fallback(); });
  // 'commit', not 'domcontentloaded': that event waits for the module script, which is what is
  // held back. Wait for the page's own HTML instead.
  await tpage.reload({ waitUntil: 'commit' });
  await tpage.waitForFunction(() => !!document.querySelector('#root'), null, { timeout: 5000 });
  eq(await tpage.evaluate(() => [document.documentElement.dataset.theme, document.querySelector('#root').childElementCount]), ['dark', 0],
    'S6: after a reload the theme is dark before the app starts (no flash)');
  eq(await tpage.evaluate(() => window.getComputedStyle(document.body).backgroundColor), DARK, 'S6: ...and the page\'s background is already dark');
  release();
  await tpage.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
  await tpage.unroute('**/assets/*.js');
  eq(await theme(), ['dark', DARK], 'S6: the theme stays once the app has started');
  // Another device with a dark system: the choice of light must reach it and force light.
  const tctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
  const tpage2 = await tctx2.newPage();
  await tpage2.goto(`${rig.url}/#project=${PROJECT}`);
  await tpage2.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
  truthy(await until(async () => (await tpage2.evaluate(() => document.documentElement.dataset.theme)) === 'dark', 3000), 'S6: the other device shows dark (dark is chosen)');
  await openMenu(tpage);
  await themeList.selectOption('light');
  truthy(await until(async () => JSON.stringify(await theme()) === JSON.stringify(['light', LIGHT]), 3000), 'S6: light forces the light theme');
  truthy(await until(async () => (await tpage2.evaluate(() => [document.documentElement.dataset.theme, window.getComputedStyle(document.body).backgroundColor]).then(JSON.stringify)) === JSON.stringify(['light', LIGHT]), 5000),
    'S6: the choice of light reaches the other device live and forces light on a dark system');
  await themeList.selectOption('system');
  truthy(await until(() => uiState().theme === 'system', 5000), 'S6: following the system is saved');
  truthy(await until(async () => (await tpage2.evaluate(() => document.documentElement.dataset.theme)) === 'dark', 5000), 'S6: the other device (dark system) goes back to dark');
  eq(await theme(), ['light', LIGHT], 'S6: the first device (light system) is light');
  await tctx2.close();
  await tctx.close();

  // S7
  const nctx = await browser.newContext({ viewport: { width: 1280, height: 800 } }), nctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const [first, second] = [await nctx.newPage(), await nctx2.newPage()];
  for (const p of [first, second]) {
    p.on('pageerror', e => errors.push(String(e)));
    await p.goto(`${rig.url}/#project=${PROJECT}`);
    await p.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
  }
  const header = p => p.locator('[data-fidelity="app-title"]');
  eq([await header(first).innerText(), await first.title()], ['Wahssboard', `${PROJECT} · Wahssboard`], 'S7: the name of the product at first');
  await openMenu(first);
  const nameField = first.getByLabel(sv.settings.boardName);
  await nameField.fill('');
  await nameField.pressSequentially('Acme  Labs ');
  eq([await header(first).innerText(), await first.title(), await nameField.inputValue()], ['Acme Labs', `${PROJECT} · Acme Labs`, 'Acme  Labs '], 'S7: the header follows what is typed, and the field keeps it');
  await first.setViewportSize({ width: 500, height: 800 });
  await nameField.fill('W'.repeat(45));
  const wide = await boxOf(header(first));
  truthy(wide.width <= 176, `S7: a long name leaves room for the project in a narrow window (${Math.round(wide.width)} px)`);
  eq((await header(first).innerText()).length, 40, 'S7: at most 40 characters');
  await first.setViewportSize({ width: 1280, height: 800 });
  await nameField.fill('Acme  Labs ');
  truthy(await until(() => uiState().boardName === 'Acme Labs', 5000), 'S7: saved on the server');
  truthy(await until(async () => (await header(second).innerText()) === 'Acme Labs', 6000), 'S7: the other device shows it');
  await first.reload();
  await header(first).waitFor();
  eq(await header(first).innerText(), 'Acme Labs', 'S7: … and so does a reload');
  await openMenu(first);
  await nameField.fill('');
  eq(Math.round((await boxOf(header(first))).width), 1, 'S7: an empty field leaves only the icon');
  eq([await header(first).textContent(), await first.title()], ['Wahssboard', `${PROJECT} · Wahssboard`], 'S7: … and the page still has a name for a screen reader and the tab');
  truthy(await until(() => uiState().boardName === '', 5000), 'S7: the empty name is saved as a choice');
  await nctx.close(); await nctx2.close();

  // S8
  const { version, repository } = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8'));
  const license = readFileSync(resolve(import.meta.dirname, '../../LICENSE'), 'utf8');
  for (const [where, options] of [['computer', { viewport: { width: 1280, height: 800 } }], ['phone', { viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true }], ['phone on its side', { viewport: { width: 667, height: 375 }, hasTouch: true, isMobile: true }]] as const) {
    const actx = await browser.newContext(options), about = await actx.newPage();
    about.on('pageerror', e => errors.push(String(e)));
    const foreign = [];
    about.on('request', r => { if (!r.url().startsWith(rig.url)) foreign.push(r.url()); });
    await about.goto(`${rig.url}/#project=${PROJECT}`);
    await about.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
    await openMenu(about);
    const row = about.locator('[data-fidelity="settings-about"]');
    for (let i = 0; i < 60 && !await row.evaluate(el => el === document.activeElement); i++) await about.keyboard.press('Tab');
    await about.keyboard.press('Enter');
    const box = about.getByRole('dialog', { name: sv.about.title });
    await box.waitFor();
    eq(await box.getByText(sv.about.title, { exact: true }).count(), 0, `S8 ${where}: the name and the version are the heading`);
    eq([await box.locator('[data-fidelity="about-version"]').innerText(), await box.locator('a').evaluateAll(as => as.map(a => a.getAttribute('href')))],
      [`Version ${version}`, ['https://wahssboard.dev/', repository.url.replace(/^git\+|\.git$/g, ''), 'https://wahsslabs.se/']], `S8 ${where}: the version and the links`);
    eq(await box.locator('svg').evaluate(i => getComputedStyle(i).color), await about.locator('header svg').first().evaluate(i => getComputedStyle(i).color), `S8 ${where}: the mark has the same color as in the header`);
    await box.locator('summary').press('Enter');
    const words = (text: string) => text.trim().split(/\s+/).join(' ');
    eq(words(await box.locator('pre').textContent()), words(license), `S8 ${where}: the whole license`);
    const stops = [];
    for (let i = 0; i < 7; i++) { await about.keyboard.press('Tab'); stops.push(await about.evaluate(() => document.activeElement.tagName)); }
    eq(stops, ['PRE', 'BUTTON', 'A', 'A', 'A', 'SUMMARY', 'PRE'], `S8 ${where}: Tab stays in the dialog`);
    await about.keyboard.press('Shift+Tab'); await about.keyboard.press('Shift+Tab'); await about.keyboard.press('Shift+Tab'); await about.keyboard.press('Shift+Tab'); await about.keyboard.press('Shift+Tab');
    eq(await about.evaluate(() => document.activeElement.textContent.trim()), sv.common.close, `S8 ${where}: … also backwards`);
    // The button is last, so when it can be scrolled into view, so can everything.
    const close = box.getByRole('button', { name: sv.common.close });
    await close.evaluate(el => el.scrollIntoView({ block: 'nearest' }));
    const size = await boxOf(close);
    truthy(size.y >= 0 && size.y + size.height <= options.viewport.height, `S8 ${where}: the last button can be reached (${JSON.stringify(size)})`);
    if (process.env.WAHSS_PICTURES) for (const colorScheme of ['light', 'dark'] as const) { await about.emulateMedia({ colorScheme }); await about.screenshot({ path: `${process.env.WAHSS_PICTURES}/about-${where}-${colorScheme}.png` }); }
    await about.keyboard.press('Escape');
    eq([await box.count(), await about.evaluate(() => (document.activeElement as HTMLElement).dataset.fidelity)], [0, 'settings-button'], `S8 ${where}: Esc closes it, and the focus goes back`);
    eq(foreign, [], `S8 ${where}: nothing is asked of another server`);
    await actx.close();
  }

  eq(errors, [], 'no page errors');
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

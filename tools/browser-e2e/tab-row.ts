// The tab row: the plus tab first, pinned projects as tabs, the project menu with its pins, and
// the project switcher in the header on touch screens.
//
// A project is pinned when it has a tab. What is saved is the unpinned ones, under the key
// hiddenProjects (src/lib/projectTabs.ts). Which projects have a tab is read in the server's
// ui-state.json on disk, not only on the page.
//
//   S1  a saved state with hiddenProjects and projectOrder gives exactly those tabs in that
//       order, and loading writes nothing
//   S2  a click on an unpinned project in the menu opens it in the plus tab, without pinning it
//   S3  the pin in the plus tab pins: the tab comes first and the plus tab folds
//   S4  a double click on the open tab unpins it; the project stays open, in the plus tab
//   S5  nothing pinned, and a reload: the open project stays open. A new device starts in the
//       first project
//   S6  two devices: a pin on one shows on the other live, and unpinning the project the other
//       has open does not move it away
//   S7  390 px touch screen: no tab row, the switcher opens a sheet with a pin for each project.
//       The pinned ones are a group of their own, the newest last, and a pin that is
//       tapped moves its row at once
//   S8  the keyboard in the menu
//   S9  the pin in the menu keeps the menu open and the project unchanged

/* global document, window */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, until, boxOf } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const plan = (name) => [
  `# ${name} – Plan`, '', '---', '',
  '## Backlog', '',
  `### Card in ${name}`, 'Description.', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

// The server has them in alphabetical order. In the saved state the tabs have been
// reordered (Cesar first), and Bravo and Erik are hidden.
const ORDER = ['Cesar', 'Alfa', 'Bravo', 'David', 'Erik'];
const rig = await startRig({
  prefix: 'tab-row',
  projectName: 'Alfa',
  planText: plan('Alfa'),
  extraProjects: ['Bravo', 'Cesar', 'David', 'Erik'].map(name => ({ name, planText: plan(name) })),
  uiState: { hiddenProjects: ['Bravo', 'Erik'], projectOrder: ORDER, hiddenCols: {}, collapsedCols: {} },
});
const chromium = await loadChromium();
let browser = null;

const uiStatePath = resolve(rig.dir, 'logs', 'ui-state.json');
const uiState = () => (existsSync(uiStatePath) ? JSON.parse(readFileSync(uiStatePath, 'utf8')) : {});
const unpinned = () => [...(uiState().hiddenProjects || [])].sort();
const sameSet = (list) => () => JSON.stringify(unpinned()) === JSON.stringify([...list].sort());

const tabs = page => page.locator('[data-fidelity="tab"], [data-fidelity="tab-active"]').allInnerTexts().then(l => l.map(s => s.trim()));
const openTab = async page => {
  const l = page.locator('[data-fidelity="tab-active"]');
  return (await l.count()) ? (await l.innerText()).trim() : null;
};
const plusExpanded = page => page.locator('[data-fidelity="tab-plus"].expanded').count().then(n => n === 1);
const plusName = page => page.locator('[data-fidelity="tab-plus"].expanded [data-fidelity="tab-plus-name"]').innerText().then(s => s.trim());
const pageTitle = page => page.title();
const inProject = (page, name) => until(async () => (await pageTitle(page)) === `${name} · Wahssboard`, 5000);
const menu = page => page.locator('[data-fidelity="pm-panel"]');
async function openMenu(page) {
  if (await menu(page).count() === 0) await page.locator('[data-fidelity="tab-plus-main"]').click();
  await menu(page).waitFor({ state: 'visible', timeout: 5000 });
}
const row = (page, name) => menu(page).locator('.pm-row', { has: page.locator('.pm-name', { hasText: new RegExp(`^${name}$`) }) });
async function load(page, hash) {
  await page.goto(`${rig.url}/${hash || ''}`);
  await page.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
}

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  const before = readFileSync(uiStatePath, 'utf8');
  await load(page, '#project=Alfa');
  eq(await tabs(page), ['Cesar', 'Alfa', 'David'], 'S1: the tabs are exactly the visible ones, in the saved order');
  eq(await openTab(page), 'Alfa', 'S1: the open project is a pinned tab');
  eq(await plusExpanded(page), false, 'S1: the plus tab is folded in a pinned project');
  // The plus tab comes first, to the left of the first tab.
  const plusX = (await boxOf(page.locator('[data-fidelity="tab-plus"]'))).x;
  const firstX = (await boxOf(page.locator('[data-fidelity="tab"], [data-fidelity="tab-active"]').first())).x;
  truthy(plusX < firstX, `S1: the plus tab is before the first tab (${Math.round(plusX)} < ${Math.round(firstX)})`);
  eq(await page.locator('[data-fidelity="tab"] .surface-2, [data-fidelity="tab-active"] .surface-2').count(), 0, 'S1: the tabs have no count');
  eq(await page.locator('[data-fidelity="tab-active"]').getAttribute('title'), 'Dubbelklicka för att lossa fliken', 'S1: the tab\'s tooltip');
  // Loading writes nothing. The client writes 400 ms after a change, so this wait is enough.
  await page.waitForTimeout(700);
  eq(readFileSync(uiStatePath, 'utf8'), before, 'S1: loading leaves ui-state.json untouched');

  await openMenu(page);
  eq((await menu(page).locator('.pm-name').allInnerTexts()).map(s => s.trim()), ['Cesar', 'Alfa', 'David', 'Bravo', 'Erik'],
    'S2: the menu has the pinned projects first, in the order of the tabs, then the others');
  eq(await menu(page).locator('[data-fidelity="pm-group"]').count(), 2, 'S2: with a heading for each group');
  truthy((await menu(page).locator('[data-fidelity="pm-foot"]').innerText()).includes('Dra en flik för att flytta den. Dubbelklicka för att lossa den.'), 'S2: and says what can be done with the tabs');
  eq(await menu(page).locator('[data-fidelity="pm-pin-on"]').count(), 3, 'S2: three projects have a lit pin (the pinned ones)');
  eq(await menu(page).locator('[data-fidelity="pm-pin"]').count(), 2, 'S2: two projects have an unlit pin (the unpinned ones)');
  await row(page, 'Bravo').locator('.pm-row-main').click();
  truthy(await inProject(page, 'Bravo'), 'S2: a click on the row opens the unpinned project');
  eq(await menu(page).count(), 0, 'S2: the click closes the menu');
  eq(await tabs(page), ['Cesar', 'Alfa', 'David'], 'S2: no tab is added');
  eq(await openTab(page), null, 'S2: no tab is marked as open');
  eq(await plusExpanded(page), true, 'S2: the plus tab is unfolded');
  eq(await plusName(page), 'Bravo', 'S2: the plus tab has the project\'s name');
  eq(await page.locator('[data-fidelity="tab-plus-main"]').getAttribute('aria-label'), 'Alla projekt – nu Bravo', 'S2: the plus tab\'s name for screen readers');
  await page.waitForTimeout(700);
  eq(readFileSync(uiStatePath, 'utf8'), before, 'S2: ui-state.json is unchanged, looking does not pin');
  eq(await page.evaluate(() => window.location.hash), '#project=Bravo', 'S2: the link points at the unpinned project');

  await page.locator('[data-fidelity="tab-plus-pin"]').click();
  truthy(await until(async () => JSON.stringify(await tabs(page)) === JSON.stringify(['Bravo', 'Cesar', 'Alfa', 'David']), 5000),
    'S3: the newly pinned tab comes first');
  eq(await openTab(page), 'Bravo', 'S3: the newly pinned tab is the open one');
  truthy(await until(async () => !(await plusExpanded(page)), 5000), 'S3: the plus tab folds');
  eq(await page.locator('[data-fidelity="tab-plus-pin"]').count(), 0, 'S3: the pin in the plus tab is gone');
  truthy(await until(sameSet(['Erik']), 5000), 'S3: ui-state.json has only Erik as unpinned');
  eq(uiState().projectOrder[0], 'Bravo', 'S3: ui-state.json has Bravo first in the order');
  truthy(await inProject(page, 'Bravo'), 'S3: the project is still open');

  await page.locator('[data-fidelity="tab-active"]').dblclick();
  truthy(await until(async () => JSON.stringify(await tabs(page)) === JSON.stringify(['Cesar', 'Alfa', 'David']), 5000),
    'S4: a double click unpins the tab');
  truthy(await inProject(page, 'Bravo'), 'S4: the project stays open');
  truthy(await until(() => plusExpanded(page), 5000), 'S4: the project shows in the plus tab');
  truthy(await until(sameSet(['Bravo', 'Erik']), 5000), 'S4: ui-state.json has Bravo as unpinned again');
  // A double click on a tab that is not open: the two clicks select it first.
  await page.locator('[data-fidelity="tab"]', { hasText: 'David' }).dblclick();
  truthy(await inProject(page, 'David'), 'S4: a double click on another tab opens the project...');
  truthy(await until(async () => !(await tabs(page)).includes('David'), 5000), 'S4: ...and unpins the tab');
  truthy(await until(async () => (await plusExpanded(page)) && (await plusName(page)) === 'David', 5000), 'S4: ...which then shows in the plus tab');
  truthy(await until(sameSet(['Bravo', 'David', 'Erik']), 5000), 'S4: ui-state.json has David as unpinned');

  for (const name of ['Cesar', 'Alfa']) {
    await openMenu(page);
    await row(page, name).locator('[data-fidelity="pm-pin-on"]').click();
  }
  truthy(await until(sameSet(['Alfa', 'Bravo', 'Cesar', 'David', 'Erik']), 5000), 'S5: ui-state.json has all five as unpinned');
  eq(await menu(page).count(), 1, 'S5: the menu stays open while pins are toggled');
  await page.keyboard.press('Escape');
  eq(await tabs(page), [], 'S5: the tab row has no tabs');
  const rowHeight = (await boxOf(page.locator('nav.tabs'))).height;
  eq(Math.round(rowHeight), 35, 'S5: the row keeps its height without tabs');
  truthy(await inProject(page, 'David'), 'S5: the project stays open when the last tab is unpinned');
  await page.reload();
  await page.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
  truthy(await inProject(page, 'David'), 'S5: after a reload the open, unpinned project is still open');
  eq(await plusName(page), 'David', 'S5: the plus tab has it after the reload');
  // A new device with no memory and no link, nothing pinned: the first project in the saved
  // order. That is Bravo since S3, while the project list starts with Alfa, so the choice has
  // to wait for the server's ui-state.
  eq(uiState().projectOrder[0], 'Bravo', 'S5: precondition, Bravo is first in the saved order');
  const fresh = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const freshPage = await fresh.newPage();
  await load(freshPage, '');
  truthy(await inProject(freshPage, 'Bravo'), 'S5: a new device with nothing pinned starts in the first project of the saved order (Bravo, not Alfa)');
  await fresh.close();

  // S6. Pin Alfa and Cesar again from the first device.
  await openMenu(page);
  await row(page, 'Alfa').locator('[data-fidelity="pm-pin"]').click();
  await row(page, 'Cesar').locator('[data-fidelity="pm-pin"]').click();
  await page.keyboard.press('Escape');
  truthy(await until(sameSet(['Bravo', 'David', 'Erik']), 5000), 'S6: precondition, Alfa and Cesar are pinned');
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const pageB = await ctxB.newPage();
  await load(pageB, '#project=Cesar');
  eq(await openTab(pageB), 'Cesar', 'S6: device B is in Cesar, which is pinned');
  // A pins Erik, and B sees the tab without a reload.
  await openMenu(page);
  await row(page, 'Erik').locator('[data-fidelity="pm-pin"]').click();
  await page.keyboard.press('Escape');
  truthy(await until(async () => (await tabs(pageB)).includes('Erik'), 5000), 'S6: a pin on A shows as a tab on B live');
  // A unpins Cesar, which B has open. B must stay.
  await openMenu(page);
  await row(page, 'Cesar').locator('[data-fidelity="pm-pin-on"]').click();
  await page.keyboard.press('Escape');
  truthy(await until(async () => !(await tabs(pageB)).includes('Cesar'), 5000), 'S6: B loses the tab for Cesar');
  await pageB.waitForTimeout(500);
  eq(await pageTitle(pageB), 'Cesar · Wahssboard', 'S6: B is not moved away from its open project');
  eq(await plusName(pageB), 'Cesar', 'S6: B shows the project in the plus tab');
  await ctxB.close();

  // S9 runs before S8, which needs Alfa and Erik pinned.
  truthy(await until(sameSet(['Bravo', 'Cesar', 'David']), 5000), 'S9: precondition, Alfa and Erik are pinned');
  const titleBefore = await pageTitle(page);
  await openMenu(page);
  await row(page, 'Bravo').locator('[data-fidelity="pm-pin"]').click();
  truthy(await until(async () => (await tabs(page))[0] === 'Bravo', 5000), 'S9: the pin in the menu pins, and the tab comes first');
  eq(await menu(page).count(), 1, 'S9: the menu stays open');
  eq(await pageTitle(page), titleBefore, 'S9: the pin does not change project');
  eq(await row(page, 'Bravo').locator('.pm-pin').getAttribute('aria-pressed'), 'true', 'S9: the pin is lit (aria-pressed)');
  await row(page, 'Bravo').locator('.pm-pin').click();
  truthy(await until(async () => !(await tabs(page)).includes('Bravo'), 5000), 'S9: the same pin unpins');
  eq(await row(page, 'Bravo').locator('.pm-pin').getAttribute('aria-pressed'), 'false', 'S9: the pin is unlit');
  await page.keyboard.press('Escape');
  // A new device when something is pinned: the first pinned project. The state tells the
  // possible answers apart: Bravo is first in the order but unpinned, Alfa is first in the
  // project list, Erik is the first pinned. Wait for the order on disk too: the set of unpinned
  // projects is the same before and after pinning and unpinning Bravo.
  truthy(await until(() => JSON.stringify((uiState().projectOrder || []).slice(0, 2)) === JSON.stringify(['Bravo', 'Erik']), 5000),
    'S9: precondition, the order on disk starts with Bravo (unpinned), Erik (pinned)');
  truthy(await until(sameSet(['Bravo', 'Cesar', 'David']), 5000), 'S9: precondition for a new device, Erik and Alfa are pinned');
  const fresh2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const freshPage2 = await fresh2.newPage();
  await load(freshPage2, '');
  truthy(await inProject(freshPage2, 'Erik'), 'S9: a new device starts in the first pinned project (Erik), not the first in the order or in the project list');
  eq(await openTab(freshPage2), 'Erik', 'S9: ...which is an open tab, not the plus tab');
  await fresh2.close();
  // The same when ui-state arrives late. Until it does, every project looks pinned in the
  // project list's order, and without waiting the choice would land on Alfa and stay there.
  const fresh3 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const freshPage3 = await fresh3.newPage();
  await freshPage3.route('**/api/ui-state', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    await new Promise(r => setTimeout(r, 1000));
    return route.fallback();
  });
  await load(freshPage3, '');
  truthy(await inProject(freshPage3, 'Erik'), 'S9: a new device with a late ui-state still starts in the first pinned project (Erik)');
  await freshPage3.waitForTimeout(500);
  eq(await pageTitle(freshPage3), 'Erik · Wahssboard', 'S9: ...and the choice stays');
  await fresh3.close();

  // S8. With Alfa open, the menu must open with focus on Alfa's row.
  await page.locator('[data-fidelity="tab"], [data-fidelity="tab-active"]').filter({ hasText: 'Alfa' }).click();
  truthy(await inProject(page, 'Alfa'), 'S8: precondition, Alfa is open');
  await openMenu(page);
  const focus = () => page.evaluate(() => {
    const el = document.activeElement;
    const row = el && el.closest('.pm-row');
    return row ? `${row.querySelector('.pm-name').textContent.trim()}${el.classList.contains('pm-pin') ? ':pin' : ''}` : null;
  });
  truthy(await until(async () => (await focus()) === 'Alfa', 3000), 'S8: focus starts on the open project\'s row');
  await page.keyboard.press('ArrowDown');
  eq(await focus(), 'Bravo', 'S8: arrow down goes to the next row');
  await page.keyboard.press('End');
  eq(await focus(), 'David', 'S8: End goes to the last row');
  await page.keyboard.press('Home');
  eq(await focus(), 'Erik', 'S8: Home goes to the first row');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Tab');
  eq(await focus(), 'Bravo:pin', 'S8: Tab from the row reaches the row\'s pin');
  await page.keyboard.press('Enter');
  truthy(await until(async () => (await tabs(page)).includes('Bravo'), 5000), 'S8: Enter on the pin pins the project');
  eq(await pageTitle(page), 'Alfa · Wahssboard', 'S8: Enter on the pin does not change project');
  eq(await menu(page).count(), 1, 'S8: the menu stays open after Enter on the pin');
  // The row has moved to the pinned ones, and focus goes with it.
  eq([await focus(), (await menu(page).locator('.pm-name').allInnerTexts())[0].trim()], ['Bravo:pin', 'Bravo'], 'S8: focus stays on the pin when its row moves');
  // Arrow down from a pin: the next row counted from the pin's row.
  await page.keyboard.press('ArrowDown');
  eq(await focus(), 'Erik', 'S8: arrow down from a pin goes to the next row');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowUp');
  eq(await focus(), 'Cesar', 'S8: arrow up from the last row');
  await page.keyboard.press('Enter');
  truthy(await inProject(page, 'Cesar'), 'S8: Enter on a row changes project');
  eq(await menu(page).count(), 0, 'S8: Enter on a row closes the menu');
  await openMenu(page);
  truthy(await until(async () => (await focus()) === 'Cesar', 3000), 'S8: focus is on the open project\'s row');
  await page.keyboard.press('Escape');
  eq(await menu(page).count(), 0, 'S8: Esc closes the menu');
  eq(await page.evaluate(() => document.activeElement?.getAttribute('data-fidelity')), 'tab-plus-main',
    'S8: focus returns to the plus tab when the menu is closed from the keyboard');
  eq(await pageTitle(page), 'Cesar · Wahssboard', 'S8: Esc does not change project');
  await openMenu(page);
  await page.locator('[data-fidelity="tab-plus-main"]').click();
  truthy(await until(async () => (await menu(page).count()) === 0, 3000), 'S8: a click on the plus tab closes an open menu');
  await ctx.close();

  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const mpage = await mob.newPage();
  mpage.on('pageerror', e => errors.push(String(e)));
  await load(mpage, '#project=Alfa');
  eq(await mpage.evaluate(() => window.matchMedia('(pointer: coarse)').matches), true, 'S7: the context is a touch screen');
  eq(await mpage.locator('nav.tabs').count(), 0, 'S7: no tab row');
  eq(await mpage.locator('[data-fidelity="app-title"]').count(), 0, 'S7: the wordmark is gone from the header');
  const switcher = mpage.locator('[data-fidelity="project-switch"]');
  eq((await switcher.innerText()).trim(), 'Alfa', 'S7: the switcher shows the open project');
  eq(Math.round((await boxOf(switcher)).height), 44, 'S7: the switcher is 44 high');
  truthy(await mpage.locator('[data-fidelity="settings-button"]').isVisible(), 'S7: Settings is still in the header');
  await switcher.tap();
  const sheet = mpage.locator('[data-fidelity="pm-panel"]');
  await sheet.waitFor({ state: 'visible', timeout: 5000 });
  eq(await switcher.getAttribute('aria-expanded'), 'true', 'S7: the switcher says the sheet is open');
  const names = async () => (await sheet.locator('.pm-name').allInnerTexts()).map(s => s.trim());
  const ALL = ['Alfa', 'Bravo', 'Cesar', 'David', 'Erik'];
  const grouped = () => { const off = unpinned(), order = uiState().projectOrder as string[]; return [...order.filter(n => ALL.includes(n) && !off.includes(n)).reverse(), ...off]; };
  eq(await sheet.locator('.pm-pin').count(), 5, 'S7: each project has a pin');
  eq(await mpage.locator('[data-fidelity="pm-foot"]').count(), 0, 'S7: the sheet has no footer');
  truthy(unpinned().length > 0 && unpinned().length < 5, `S7: setup, both kinds exist (${unpinned()})`);
  const beforePin = grouped();
  eq(await names(), beforePin, 'S7: the pinned ones first, the newest last, then the others alphabetically');
  eq(await sheet.locator('.pm-group').allTextContents(), [sv.projects.pinnedGroup, sv.projects.othersGroup], 'S7: both groups have a heading');
  // The sheet lies at the bottom across the full width, once it has slid in.
  truthy(await until(async () => {
    const b = await sheet.boundingBox();
    return b && Math.round(b.x) === 0 && Math.round(b.width) === 390 && Math.round(b.y + b.height) === 844;
  }, 3000), 'S7: the sheet lies at the bottom across the full width');
  const rowHeightPhone = (await boxOf(sheet.locator('.pm-row-main').first())).height;
  truthy(rowHeightPhone >= 44, `S7: the rows are at least 44 high (${Math.round(rowHeightPhone)})`);
  const last = beforePin[4], lastPin = row(mpage, last).locator('.pm-pin');
  const pinBox = await boxOf(lastPin);
  eq([Math.round(pinBox.width), Math.round(pinBox.height)], [44, 44], 'S7: the pin is 44 x 44');
  await lastPin.tap();
  eq(await until(() => !unpinned().includes(last), 5000), true, 'S7: a tap on the pin is saved for every device');
  const pinnedBefore = beforePin.length - 1 - unpinned().length;
  const afterPin = [...beforePin.slice(0, pinnedBefore), last, ...beforePin.slice(pinnedBefore, 4)];
  eq([await sheet.count(), await names(), await lastPin.getAttribute('aria-pressed')], [1, afterPin, 'true'], 'S7: the sheet stays, and the row moves at once to the end of the pinned ones');
  await mpage.locator('.pm-backdrop').tap({ position: { x: 20, y: 20 } });
  await switcher.tap();
  await sheet.waitFor({ state: 'visible', timeout: 5000 });
  eq(await names(), grouped(), 'S7: the order is the same the next time');
  await row(mpage, last).locator('.pm-pin').tap();
  eq(await until(() => unpinned().includes(last), 5000), true, 'S7: a second tap unpins');
  eq(await names(), beforePin, 'S7: ...and the row goes back to its place among the others');
  await row(mpage, 'David').locator('.pm-row-main').tap();
  truthy(await inProject(mpage, 'David'), 'S7: a tap on a row changes project (also an unpinned one)');
  eq(await sheet.count(), 0, 'S7: the sheet closes');
  eq((await switcher.innerText()).trim(), 'David', 'S7: the switcher shows the new project');
  eq(await mpage.evaluate(() => document.body.style.position), '', 'S7: the page\'s scroll lock is released when the sheet closes');
  await switcher.tap();
  await sheet.waitFor({ state: 'visible', timeout: 5000 });
  await mpage.locator('.pm-backdrop').tap({ position: { x: 20, y: 20 } });
  truthy(await until(async () => (await sheet.count()) === 0, 3000), 'S7: a tap on the backdrop closes the sheet');
  eq(await pageTitle(mpage), 'David · Wahssboard', 'S7: ...without changing project');
  eq(await mpage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, 'S7: no horizontal overflow');
  await mob.close();

  eq(errors, [], 'no page errors');
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

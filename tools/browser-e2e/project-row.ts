// One single project, and very many: the tab row that goes away, the switcher after the
// wordmark, the "+N more" button and the search field in the project menu.
//
// The project list is changed by rewriting the temporary config. The poll (30 s) runs every 300
// ms, except in P6, which measures it.
//
//   P1  1, 2, 12, 13 and 40 projects at 1400 px with a mouse
//   P2  the same numbers on a 390 px touch screen
//   P3  one project with a mouse: focus, a narrow window, a link to a project that does not
//       exist, and a missing file
//   P4  the search
//   P5  tabs that do not fit: the open one is scrolled into view, and the button counts the
//       ones that cannot be seen
//   P6  `wahss init` in a new folder: the project shows at the next poll
//   P7  the number of projects changes while the board is open, with an open menu, an open
//       panel with unsaved text, a drag under way, or text in the search field
//   P8  no project's file exists, on a new device without a link: the message says which
//       project, where the file should be and what to do
//   P9  a reload with a slow project list: neither tab row nor switcher is drawn too early, and
//       the content never moves
//
// WAHSS_SCREENSHOTS=<folder> saves screenshots, light and dark.

/* global document, window, getComputedStyle */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { REPO, startRig, loadChromium, eq, truthy, finish, until, boxOf } from './rig.ts';

const NAMES = ['Photobook', 'Stories', 'Recipe folder', 'Sketching diary', 'Paper boat', 'Summer songs', 'Guitar practice',
  'Körschema', 'Poster designs', 'Knit pattern', 'Clay teacups', 'Midsummer', 'Model cars', 'Cartography', 'Book group',
  'Comic book', 'Postcard', 'Light mixing', 'Koala sketches', 'Bird drawings', 'Group painting', 'Half-term', 'Drum workshop',
  'Snowglobe', 'Coffeelog', 'Costumes', 'Kokeshi', 'Magicians', 'Lunchbox', 'Dance steps', 'Pack lists', 'Pancake',
  'Quiznight', 'Gamenight', 'Sunday brunch', 'Timetravel', 'Lanterns', 'Woodcuts', 'Café menus',
  'Åland photo album, planned for the winter'];
const COLORS = ['#F59E0B', '#10B981', '#3B82F6', '#A78BFA', '#6B7280', '#60A5FA', '#EC4899', '#8B5CF6'];
const cardLines = t => [`### ${t}`, 'Description.', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, ''];
const plan = name => [`# ${name} – Plan`, '', '---', '', '## Backlog', '',
  ...cardLines('Card one'), ...cardLines('Card two'), ...cardLines('Card three'), '## Doing', '', ...cardLines('Ongoing'), '## Review', '', '## Done', ''].join('\n') + '\n';

const SCREENSHOTS = process.env.WAHSS_SCREENSHOTS;
if (SCREENSHOTS) mkdirSync(SCREENSHOTS, { recursive: true });

const rig = await startRig({
  prefix: 'project-row', projectName: NAMES[0], planText: plan(NAMES[0]),
  extraProjects: NAMES.slice(1).map(name => ({ name, planText: plan(name) })),
  uiState: { hiddenProjects: [], projectOrder: NAMES, hiddenCols: {}, collapsedCols: {} },
});
const configPath = resolve(rig.dir, 'config.json');
const allEntries = JSON.parse(readFileSync(configPath, 'utf8')).projects.map((p, i) => ({ ...p, color: COLORS[i % COLORS.length] }));
// The project list with the first n projects (or with entries of its own).
const setProjects = n => {
  const projects = Array.isArray(n) ? n : allEntries.slice(0, n);
  writeFileSync(`${configPath}.new`, JSON.stringify({ projects }), 'utf8');
  renameSync(`${configPath}.new`, configPath);
};
const pinOnly = names => fetch(`${rig.url}/api/ui-state`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ patch: { hiddenProjects: NAMES.filter(n => !names.includes(n)), projectOrder: NAMES } }),
}).then(r => truthy(r.ok, `setup: ui-state saved (${r.status})`));

const chromium = await loadChromium();
let browser = null;
const errors = [];
const DESKTOP = { viewport: { width: 1400, height: 800 } };
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
async function openPage(opts, { hash = '#project=Photobook', fastPoll = true } = {}) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  if (fastPoll) {
    await page.addInitScript(() => {
      const real = window.setInterval.bind(window);
      window.setInterval = ((fn, ms, ...a) => real(fn, ms === 30000 ? 300 : ms, ...a)) as typeof window.setInterval;
    });
  }
  await page.goto(`${rig.url}/${hash}`);
  await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });
  return { ctx, page };
}
const switcher = page => page.locator('[data-fidelity="project-switch"]');
const plus = page => page.locator('[data-fidelity="tab-plus-main"]');
const moreButton = page => page.locator('[data-fidelity="tabs-more"]');
const menu = page => page.locator('[data-fidelity="pm-panel"]');
const field = page => menu(page).locator('input[type="search"]');
const projectNames = async page => (await menu(page).locator('.pm-name').allInnerTexts()).map(s => s.trim());
const has = async (l, n = 1) => (await l.count()) === n;
const box = l => boxOf(l).then(b => ({ x: Math.round(b.x), y: Math.round(b.y), r: Math.round(b.x + b.width), b: Math.round(b.y + b.height), h: Math.round(b.height * 10) / 10 }));
const pageTitle = page => page.title().then(s => s.replace(' · Wahssboard', ''));
const headerHeight = page => page.locator('[data-fidelity="app-header"]').evaluate(e => e.getBoundingClientRect().height);
const chromeBottom = page => page.evaluate(() => document.documentElement.style.getPropertyValue('--chrome-bottom'));
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const focusedFid = page => page.evaluate(() => document.activeElement?.getAttribute('data-fidelity') ?? document.activeElement?.tagName);
const focusedRow = page => page.evaluate(() => document.activeElement?.closest('.pm-row')?.querySelector('.pm-name')?.textContent ?? null);
const marked = page => menu(page).locator('.pm-row.focused .pm-name').allInnerTexts();
async function open(page, button, tap = false) {
  await (tap ? button.tap() : button.click());
  await menu(page).waitFor({ state: 'visible', timeout: 5000 });
  // The sheet slides in.
  await until(() => menu(page).evaluate(e => e.getAnimations().length === 0), 3000);
}
// The right number for "+N more", counted from where the tabs and the row are on the screen.
const hiddenTabs = page => page.evaluate(() => {
  const row = document.querySelector('.tabs-scroll').getBoundingClientRect();
  return [...document.querySelectorAll('.tabs-scroll button')].map(b => b.getBoundingClientRect())
    .filter(b => b.left < row.left - 1.5 || b.right > row.right + 1.5).length;
});
const moreCount = async page => (await moreButton(page).count()) ? Number((await moreButton(page).innerText()).match(/\d+/)[0]) : 0;
const countIsRight = page => until(async () => (await moreCount(page)) === (await hiddenTabs(page)), 3000);
const openTabVisible = page => page.evaluate(() => {
  const row = document.querySelector('.tabs-scroll').getBoundingClientRect();
  const f = document.querySelector('[data-fidelity="tab-active"]').getBoundingClientRect();
  return f.left >= row.left - 1.5 && f.right <= row.right + 1.5;
});
async function screenshot(page, name) {
  if (!SCREENSHOTS) return;
  for (const [theme, suffix] of [['light', ''], ['dark', '-dark']]) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    await page.waitForTimeout(200);
    await page.screenshot({ path: resolve(SCREENSHOTS, `${name}${suffix}.png`) });
  }
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
}

try {
  browser = await chromium.launch();

  await pinOnly(NAMES);
  let height = null;
  for (const n of [1, 2, 12, 13, 40]) {
    setProjects(n);
    const { ctx, page } = await openPage(DESKTOP);
    const single = n === 1;
    truthy(await until(() => has(page.locator('nav.tabs'), single ? 0 : 1), 5000), `P1 ${n}: ${single ? 'no' : 'a'} tab row`);
    eq(await switcher(page).count(), single ? 1 : 0, `P1 ${n}: the switcher ${single ? 'exists' : 'does not exist'}`);
    eq(await page.locator('[data-fidelity="app-title"]').count(), 1, `P1 ${n}: the wordmark is there`);
    truthy(await until(async () => {
      const end = await page.locator(single ? '[data-fidelity="app-header"]' : 'div:has(> nav.tabs)').evaluate(e => Math.round(e.getBoundingClientRect().bottom));
      return (await chromeBottom(page)) === `${end}px`;
    }, 3000), `P1 ${n}: --chrome-bottom is the lower edge of the header and tabs`);
    if (single) {
      height = await headerHeight(page);
      eq(await page.locator('[data-fidelity="app-header"]').evaluate(e => getComputedStyle(e).borderBottomWidth), '1px', 'P1 1: the header has a bottom border');
      const v = await box(switcher(page)), t = await box(page.locator('[data-fidelity="app-title"]'));
      eq([v.h, v.x > t.r], [28, true], 'P1 1: the switcher is 28 high and comes after the wordmark');
    } else {
      eq(await headerHeight(page), height - 1, `P1 ${n}: the header is as high as with one project, except for the line`);
      truthy(await countIsRight(page), `P1 ${n}: "+N more" is the number of tabs that are not fully visible`);
      eq((await moreCount(page)) > 0, n > 2, `P1 ${n}: "+N more" ${n > 2 ? 'shows' : 'does not show'}`);
    }
    if (n === 40 || n === 2) await screenshot(page, `desktop-${n}`);
    await open(page, single ? switcher(page) : plus(page));
    eq((await projectNames(page)).length, n, `P1 ${n}: the menu lists every project`);
    eq(await field(page).count(), n >= 13 ? 1 : 0, `P1 ${n}: the search field ${n >= 13 ? 'exists' : 'is missing'}`);
    eq(await menu(page).locator('.pm-pin').count(), single ? 0 : n, `P1 ${n}: pins`);
    eq([await menu(page).locator('.pm-foot').count(), await menu(page).locator('.pm-add').count()], single ? [0, 1] : [1, 0], `P1 ${n}: the footer`);
    truthy(await until(async () => n >= 13
      ? field(page).evaluate(e => e === document.activeElement)
      : (await focusedRow(page)) === 'Photobook', 3000), `P1 ${n}: focus in ${n >= 13 ? 'the field' : 'the open project\'s row'}`);
    const m = await box(menu(page)), a = await box(single ? switcher(page) : page.locator('[data-fidelity="tab-plus"]'));
    eq([m.x, m.y], [a.x, a.b + 4], `P1 ${n}: the menu is below the button`);
    truthy(m.b <= 800, `P1 ${n}: the menu fits in the window (${m.b})`);
    await screenshot(page, `desktop-${n}-menu`);
    await ctx.close();
  }

  for (const n of [1, 2, 12, 13, 40]) {
    setProjects(n);
    const { ctx, page } = await openPage(PHONE);
    eq(await page.locator('nav.tabs').count(), 0, `P2 ${n}: no tab row`);
    eq((await box(switcher(page))).h, 44, `P2 ${n}: the switcher is 44 high`);
    // Measure the header with a switcher of ordinary height. The margin must make up for the
    // taller target.
    eq(await headerHeight(page), await page.evaluate(() => {
      const h = document.querySelector<HTMLElement>('[data-fidelity="app-header"]');
      const v = h.querySelector<HTMLElement>('.project-switch');
      v.style.cssText = 'height:36px;margin:-4px 0';
      const before = h.getBoundingClientRect().height;
      v.style.cssText = '';
      return before;
    }), `P2 ${n}: the taller switcher does not make the header higher`);
    if (n === 1) await screenshot(page, 'phone-1');
    await open(page, switcher(page), true);
    const sheet = await box(menu(page));
    eq([sheet.x, sheet.r, sheet.b], [0, 390, 844], `P2 ${n}: the sheet lies at the bottom across the full width`);
    eq((await projectNames(page)).length, n, `P2 ${n}: the sheet lists every project`);
    eq([await menu(page).locator('.pm-pin').count(), await menu(page).locator('.pm-foot, .pm-group').count()], [n === 1 ? 0 : n, 0], `P2 ${n}: a pin for each project, no text about tabs, and no groups when all are pinned`);
    if (n > 1) { const pinBox = await box(menu(page).locator('.pm-pin').first()); eq([pinBox.h, pinBox.r - pinBox.x], [44, 44], `P2 ${n}: the pin is 44 x 44`); }
    eq(await menu(page).locator('.pm-add').count(), n === 1 ? 1 : 0, `P2 ${n}: how to add a project`);
    truthy((await box(menu(page).locator('.pm-row-main').first())).h >= 44, `P2 ${n}: the rows are at least 44 high`);
    if (n >= 13) {
      eq(await focusedFid(page) !== null && await field(page).evaluate(e => e === document.activeElement), false, `P2 ${n}: the field does not have focus`);
      eq([Math.round(sheet.h), (await box(field(page))).h], [633, 44], `P2 ${n}: the sheet has its full height, the field 44`);
      eq(await field(page).evaluate(e => getComputedStyle(e).fontSize), '16px', `P2 ${n}: 16 px text (or iOS zooms in)`);
      const before = await box(field(page));
      await field(page).tap();
      await page.keyboard.type('ko');
      truthy(await until(async () => (await projectNames(page)).length < n, 3000), `P2 ${n}: the search filters`);
      const { x, y, h } = await box(field(page));
      eq([x, y, h], [before.x, before.y, before.h], `P2 ${n}: the field stays still when the list shrinks`);
      const clear = await box(menu(page).locator('.toolbar-search-clear'));
      eq([clear.h, clear.r - clear.x], [44, 44], `P2 ${n}: the clear button is 44 x 44`);
      if (n === 40) await screenshot(page, 'phone-40-search');
      await page.keyboard.type('zzz');
      truthy(await until(() => has(menu(page).locator('.pm-empty')), 3000), `P2 ${n}: the text for no match`);
      if (n === 40) await screenshot(page, 'phone-40-empty');
      await menu(page).locator('.toolbar-search-clear').tap();
      truthy(await until(async () => (await projectNames(page)).length === n, 3000), `P2 ${n}: the clear button shows every project again`);
    } else eq(await field(page).count(), 0, `P2 ${n}: no search field`);
    eq(await overflow(page), 0, `P2 ${n}: no sideways overflow`);
    await screenshot(page, `phone-${n}-sheet`);
    await ctx.close();
  }
  {
    setProjects(40);
    const { ctx, page } = await openPage(PHONE);
    await open(page, switcher(page), true);
    await field(page).tap();
    await page.keyboard.type('korsch');
    await page.keyboard.press('Enter');
    truthy(await until(async () => (await pageTitle(page)) === 'Körschema' && await has(menu(page), 0), 5000), 'P2: Enter opens the first match on a touch screen too');
    eq(await page.evaluate(() => document.body.style.position), '', 'P2: ...and the scroll lock is released');
    await ctx.close();
  }

  setProjects(1);
  {
    const { ctx, page } = await openPage(DESKTOP);
    await until(() => has(switcher(page)), 5000);
    eq(await switcher(page).getAttribute('aria-expanded'), 'false', 'P3: the menu is closed');
    await switcher(page).focus();
    await page.keyboard.press('Enter');
    truthy(await until(async () => (await focusedRow(page)) === 'Photobook', 3000), 'P3: Enter on the switcher opens the menu, with focus on the row');
    eq(await switcher(page).getAttribute('aria-expanded'), 'true', 'P3: aria-expanded follows');
    await page.keyboard.press('Escape');
    truthy(await until(() => has(menu(page), 0), 3000), 'P3: Esc closes');
    eq(await focusedFid(page), 'project-switch', 'P3: focus is back on the switcher');
    await open(page, switcher(page));
    await menu(page).locator('.pm-row-main').click();
    truthy(await until(() => has(menu(page), 0), 3000), 'P3: a click on the row closes');
    await open(page, switcher(page));
    await switcher(page).click();
    truthy(await until(() => has(menu(page), 0), 3000), 'P3: another click on the switcher closes');
    await page.setViewportSize({ width: 390, height: 800 });
    eq([await switcher(page).count(), await overflow(page)], [1, 0], 'P3: a mouse in a narrow window, the switcher is there and nothing overflows');
    const v = await box(switcher(page)), h = await box(page.locator('[data-fidelity="header-actions"]'));
    truthy(v.r <= h.x, `P3: ...and it does not run in under Settings (${v.r} <= ${h.x})`);
    await open(page, switcher(page));
    const m = await box(menu(page));
    truthy(m.x >= 8 && m.r <= 382, `P3: ...and the menu fits (${m.x}-${m.r})`);
    await screenshot(page, 'narrow-1-mouse-menu');
    await ctx.close();
  }
  {
    // A long name is cut in the switcher.
    setProjects([allEntries[39]]);
    const { ctx, page } = await openPage(DESKTOP, { hash: '' });
    await until(() => has(switcher(page)), 5000);
    await page.setViewportSize({ width: 390, height: 800 });
    const v = await box(switcher(page)), h = await box(page.locator('[data-fidelity="header-actions"]'));
    truthy(v.r <= h.x && (await overflow(page)) === 0, 'P3: a long name is cut in a narrow window');
    setProjects(1);
    await ctx.close();
  }
  {
    const { ctx, page } = await openPage(DESKTOP, { hash: '#project=No%20such' });
    truthy(await until(async () => (await switcher(page).innerText()).trim() === 'Photobook', 5000), 'P3: a link to an unknown project opens the only one there is');
    truthy(await until(() => page.evaluate(() => window.location.hash === '#project=Photobook'), 3000), 'P3: ...and the address follows');
    await ctx.close();
  }
  {
    const { ctx, page } = await openPage(DESKTOP);
    await until(() => has(switcher(page)), 5000);
    renameSync(rig.planPath, `${rig.planPath}.gone`);
    await open(page, switcher(page));
    truthy(await until(() => menu(page).locator('.pm-row-main').isDisabled(), 5000), 'P3: the file is missing, the row cannot be opened');
    eq([await switcher(page).count(), await page.locator('nav.tabs').count(), await pageTitle(page)], [1, 0, 'Photobook'], 'P3: ...but the switcher and the project are still there');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    eq(await menu(page).count(), 0, 'P3: ...and Esc closes the menu');
    renameSync(`${rig.planPath}.gone`, rig.planPath);
    truthy(await until(() => has(page.locator('[data-fidelity="card"]').first()), 15000), 'P3: ...and the board comes back with the file');
    await ctx.close();
  }

  setProjects(40);
  {
    const { ctx, page } = await openPage(DESKTOP);
    await until(() => has(plus(page)), 5000);
    await open(page, plus(page));
    await page.keyboard.press('Enter');
    eq(await menu(page).count(), 1, 'P4: Enter in an empty field does nothing');
    eq(await marked(page), [], 'P4: without a search no row is marked');
    await page.keyboard.type('ko');
    truthy(await until(async () => (await projectNames(page)).length === 3, 3000), 'P4: three matches');
    eq(await projectNames(page), ['Koala sketches', 'Kokeshi', 'Körschema'], 'P4: the search ignores the dots, so "ko" also finds a name with "kö"');
    eq(await marked(page), ['Koala sketches'], 'P4: the first match is marked');
    await screenshot(page, 'desktop-40-search');
    await page.keyboard.press('Home');
    truthy(await field(page).evaluate(e => e === document.activeElement), 'P4: Home belongs to the field, not to the list');
    await page.keyboard.press('ArrowDown');
    eq(await focusedRow(page), 'Koala sketches', 'P4: arrow down goes to the list');
    await page.keyboard.press('ArrowDown');
    eq(await focusedRow(page), 'Kokeshi', 'P4: ...and on');
    const tint = name => menu(page).locator('.pm-row', { hasText: name }).evaluate(e => getComputedStyle(e).boxShadow);
    eq(await tint('Koala sketches'), 'none', 'P4: only the row with focus is marked');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    truthy(await field(page).evaluate(e => e === document.activeElement), 'P4: arrow up from the first row goes to the field');
    await page.keyboard.press('End');
    await page.keyboard.press('Escape');
    truthy(await until(async () => (await projectNames(page)).length === 40, 3000), 'P4: Esc clears the field');
    eq([await menu(page).count(), await field(page).inputValue()], [1, ''], 'P4: ...and the menu stays');
    await page.keyboard.press('Escape');
    truthy(await until(() => has(menu(page), 0), 3000), 'P4: the next Esc closes');
    eq(await focusedFid(page), 'tab-plus-main', 'P4: ...and focus goes to the plus tab');
    await open(page, plus(page));
    await page.keyboard.type('kör');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    truthy(await until(async () => (await projectNames(page)).length === 40, 3000), 'P4: Esc from the list also clears the field');
    truthy(await field(page).evaluate(e => e === document.activeElement), 'P4: ...and focus goes there');
    await page.keyboard.type('sailing');
    truthy(await until(async () => (await menu(page).locator('.pm-empty').innerText()).includes('sailing'), 3000), 'P4: the text for no match has the search in it');
    await page.keyboard.press('Enter');
    eq([await menu(page).count(), await pageTitle(page)], [1, 'Photobook'], 'P4: Enter without a match does nothing');
    await screenshot(page, 'desktop-40-empty');
    await menu(page).locator('.toolbar-search-clear').click();
    truthy(await until(async () => (await projectNames(page)).length === 40, 3000), 'P4: the clear button clears');
    truthy(await field(page).evaluate(e => e === document.activeElement), 'P4: ...and focus is in the field');
    await menu(page).locator('.pm-scroll').evaluate(e => { e.scrollTop = 500; });
    await page.keyboard.type('a');
    truthy(await until(() => menu(page).locator('.pm-scroll').evaluate(e => e.scrollTop === 0), 3000), 'P4: a search shows the start of the list');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('korsch');
    await page.keyboard.press('Enter');
    truthy(await until(async () => (await pageTitle(page)) === 'Körschema' && await has(menu(page), 0), 5000), 'P4: Enter opens the first match and closes');
    await open(page, plus(page));
    eq(await field(page).inputValue(), '', 'P4: the field is empty next time');
    // The open project's row shows even though focus is in the field.
    truthy(await menu(page).locator('.pm-row.current').evaluate(e => {
      const s = e.closest('.pm-scroll').getBoundingClientRect(), r = e.getBoundingClientRect();
      return r.top >= s.top - 1 && r.bottom <= s.bottom + 1;
    }), 'P4: the open project\'s row is scrolled into view');
    // The first match is skipped if it has no file.
    setProjects(allEntries.map(p => p.name === 'Koala sketches' ? { ...p, path: `${p.path}.missing` } : p));
    await page.keyboard.type('ko');
    truthy(await until(async () => (await marked(page))[0] === 'Kokeshi', 5000), 'P4: a match whose file is missing is not marked');
    setProjects(40);
    await ctx.close();
  }

  {
    const { ctx, page } = await openPage(DESKTOP, { hash: `#project=${encodeURIComponent('Café menus')}` });
    truthy(await until(() => openTabVisible(page), 5000), 'P5: the open tab far to the right is scrolled into view at the start');
    truthy(await countIsRight(page), 'P5: the number is right with the row scrolled');
    await screenshot(page, 'desktop-40-scrolled');
    await page.setViewportSize({ width: 1000, height: 800 });
    truthy(await until(async () => await openTabVisible(page) && (await moreCount(page)) === (await hiddenTabs(page)), 3000), 'P5: ...and stays in view in a narrower window');
    await page.setViewportSize(DESKTOP.viewport);
    const row = page.locator('.tabs-scroll');
    const hiddenCounts = [];
    for (const x of [0, 333, 1200, 700]) {
      await row.evaluate((e, left) => { e.scrollLeft = left; }, x);
      truthy(await countIsRight(page), `P5: the number follows the scrolling (${x})`);
      hiddenCounts.push(await hiddenTabs(page));
    }
    truthy(new Set(hiddenCounts).size > 1, `P5: setup, the positions hide different numbers of tabs (${hiddenCounts})`);
    eq(await row.evaluate(e => e.scrollLeft), 700, 'P5: the user\'s own scrolling is left alone');
    // A clipped tab at the end of the row: a click scrolls it into view.
    const clipped = await page.evaluate(() => {
      const r = document.querySelector('.tabs-scroll').getBoundingClientRect();
      const b = [...document.querySelectorAll('.tabs-scroll button')].map(e => ({ n: e.textContent, r: e.getBoundingClientRect() })).find(x => x.r.right > r.right + 1.5 && x.r.left < r.right - 12);
      return b && { name: b.n, x: b.r.left + 6, y: b.r.top + 12 };
    });
    truthy(clipped, 'P5: setup, there is a clipped tab to click on');
    if (clipped) {
      await page.mouse.click(clipped.x, clipped.y);
      truthy(await until(async () => (await pageTitle(page)) === clipped.name && await openTabVisible(page), 5000), 'P5: a click on a clipped tab opens it and scrolls it into view');
    }
    // The menu below "+N more".
    await open(page, moreButton(page));
    const m = await box(menu(page)), k = await box(moreButton(page));
    eq([m.r, m.y], [k.r, k.b + 4], 'P5: the menu is below the button, aligned to the right');
    eq([await moreButton(page).getAttribute('aria-expanded'), await plus(page).getAttribute('aria-expanded')], ['true', 'false'], 'P5: only that button is open');
    eq(await page.locator('.tab-plus.open').count(), 0, 'P5: ...and the plus tab looks closed');
    await screenshot(page, 'desktop-40-more-menu');
    await page.keyboard.press('Escape');
    eq(await focusedFid(page), 'tabs-more', 'P5: focus is back on "+N more"');
    await open(page, moreButton(page));
    await plus(page).click();
    truthy(await until(async () => (await plus(page).getAttribute('aria-expanded')) === 'true' && (await box(menu(page))).x === 12, 3000), 'P5: the plus tab moves the menu to itself');
    await page.keyboard.press('Escape');
    // The pin. The row is scrolled to its end, so that one tab less scrolls it.
    await row.evaluate(e => { e.scrollLeft = 99999; });
    await open(page, moreButton(page));
    const before = await row.evaluate(e => e.scrollLeft);
    await menu(page).locator('.pm-row', { hasText: 'Book group' }).locator('.pm-pin').click();
    truthy(await until(async () => (await row.evaluate(e => e.scrollLeft)) < before, 3000), 'P5: setup, unpinning a tab scrolled the row');
    await page.waitForTimeout(200);
    eq(await menu(page).count(), 1, 'P5: ...and the menu stays');
    // The button goes away while its menu is open: the menu stays, and focus goes to the plus
    // tab.
    const place = await box(menu(page));
    await pinOnly(['Photobook', 'Stories']);
    truthy(await until(() => has(moreButton(page), 0), 5000), 'P5: "+N more" goes away when every tab fits');
    eq(await box(menu(page)), place, 'P5: ...and the menu stays where it was');
    await page.keyboard.press('Escape');
    eq(await focusedFid(page), 'tab-plus-main', 'P5: ...and focus goes to the plus tab');
    await ctx.close();
  }
  {
    // A wider window: the button must not stay just because of the room it takes itself.
    await pinOnly(NAMES);
    setProjects(12);
    const { ctx, page } = await openPage(DESKTOP);
    truthy(await until(() => has(moreButton(page)), 5000), 'P5: setup, twelve tabs do not fit in 1400 px');
    const needed = await page.evaluate(() => {
      const s = document.querySelector<HTMLElement>('.tabs-scroll');
      return Math.ceil(s.scrollWidth + s.getBoundingClientRect().left + 12);
    });
    await page.setViewportSize({ width: needed + 2, height: 800 });
    truthy(await until(() => has(moreButton(page), 0), 3000), 'P5: if the tabs just fit without the button it goes away');
    eq(await hiddenTabs(page), 0, 'P5: ...and then all of them show');
    await page.setViewportSize({ width: needed - 6, height: 800 });
    truthy(await until(async () => (await moreCount(page)) > 0, 3000), 'P5: a few pixels too narrow and it is there');
    truthy(await countIsRight(page), 'P5: ...with the right number');
    await ctx.close();
  }

  setProjects(1);
  {
    const { ctx, page } = await openPage(DESKTOP);
    await until(() => has(switcher(page)), 5000);
    await open(page, switcher(page));
    setProjects(2);
    truthy(await until(() => has(page.locator('nav.tabs')), 5000), 'P7: 1 to 2, the tab row comes');
    eq([await switcher(page).count(), await menu(page).count()], [0, 1], 'P7: ...the switcher goes, and the menu stays');
    const m = await box(menu(page)), a = await box(page.locator('[data-fidelity="tab-plus"]'));
    eq([m.x, m.y], [a.x, a.b + 4], 'P7: ...below the plus tab');
    eq([await projectNames(page), await menu(page).locator('.pm-pin').count(), await menu(page).locator('.pm-add').count()], [['Photobook', 'Stories'], 2, 0], 'P7: ...with the new project, the pins and the text about them');
    eq(await focusedRow(page), 'Photobook', 'P7: ...and focus where it was');
    setProjects(1);
    truthy(await until(() => has(switcher(page)), 5000), 'P7: 2 to 1, the switcher comes');
    truthy(await until(async () => (await box(menu(page))).x === (await box(switcher(page))).x, 3000), 'P7: ...and the menu is below it');
    await page.keyboard.press('Escape');
    eq(await focusedFid(page), 'project-switch', 'P7: ...and Esc leaves focus on the switcher');
    await page.locator('[data-fidelity="card"]').first().click();
    const titleField = page.locator('[data-fidelity="panel-field-input"]').first();
    await titleField.waitFor();
    await titleField.fill('Unsaved title');
    setProjects(2);
    truthy(await until(() => has(page.locator('nav.tabs')), 5000), 'P7: 1 to 2 with an open panel');
    eq(await titleField.inputValue(), 'Unsaved title', 'P7: ...and the unsaved text is still there');
    setProjects(1);
    truthy(await until(() => has(switcher(page)), 5000), 'P7: 2 to 1 with an open panel');
    eq(await titleField.inputValue(), 'Unsaved title', 'P7: ...and the unsaved text is still there');
    // Close the panel, so that its lock does not follow into the drags below.
    await titleField.fill('Card one');
    await page.keyboard.press('Escape');
    truthy(await until(async () => await has(page.locator('[data-fidelity="panel"]'), 0) && (await rig.locks()).locks.length === 0, 5000), 'P7: setup, the panel is closed and the lock released');
    await ctx.close();
  }
  for (const [from, toCount] of [[1, 2], [2, 1]]) {
    // A drag is under way when the row comes or goes: the drop must land where the pointer is.
    setProjects(from);
    writeFileSync(rig.planPath, plan(NAMES[0]), 'utf8');
    const { ctx, page } = await openPage(DESKTOP);
    await until(() => has(page.locator('nav.tabs'), from === 1 ? 0 : 1), 5000);
    const k = t => page.locator('[data-fidelity="card"]', { hasText: t }).first();
    const s = await boxOf(k('Card one'));
    await page.mouse.move(s.x + 60, s.y + 15);
    await page.mouse.down();
    await page.mouse.move(s.x + 60, s.y + 30, { steps: 4 });
    setProjects(toCount);
    truthy(await until(() => has(page.locator('nav.tabs'), toCount === 1 ? 0 : 1), 5000), `P7: ${from} to ${toCount} during a drag`);
    const column = await boxOf(page.locator('[data-col-scroll]').nth(1));
    await page.mouse.move(column.x + 60, column.y + 120, { steps: 12 });
    await page.mouse.move(column.x + 60, column.y + 20, { steps: 8 });
    await page.waitForTimeout(150);
    await page.mouse.up();
    const doing = () => readFileSync(rig.planPath, 'utf8').split('## Doing')[1].split('## Review')[0].match(/^### .+$/gm) || [];
    truthy(await until(() => doing().length === 2, 5000), `P7: ...and the card lands in the column under the pointer (${doing().join(', ')})`);
    await ctx.close();
  }
  {
    // A tab is being dragged when the row goes away. Then no projects at all, and back.
    setProjects(2);
    const { ctx, page } = await openPage(DESKTOP);
    await until(() => has(page.locator('nav.tabs')), 5000);
    const f = await boxOf(page.locator('[data-fidelity="tab-active"]'));
    await page.mouse.move(f.x + 20, f.y + 10);
    await page.mouse.down();
    await page.mouse.move(f.x + 60, f.y + 10, { steps: 5 });
    setProjects(1);
    truthy(await until(() => has(switcher(page)), 5000), 'P7: 2 to 1 while a tab is dragged');
    await page.mouse.up();
    // dnd-kit swallows clicks for 50 ms after a drag.
    await page.waitForTimeout(100);
    await open(page, switcher(page));
    eq(await projectNames(page), ['Photobook'], 'P7: ...and the menu works afterwards');
    await page.keyboard.press('Escape');
    setProjects(0);
    truthy(await until(() => has(switcher(page), 0), 5000), 'P7: 1 to 0, the switcher goes');
    setProjects(1);
    truthy(await until(() => has(switcher(page)), 5000), 'P7: 0 to 1, and comes back');
    await ctx.close();
  }
  {
    setProjects(0);
    const ctx = await browser.newContext(DESKTOP);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(String(e)));
    await page.addInitScript(() => {
      const real = window.setInterval.bind(window);
      window.setInterval = ((fn, ms, ...a) => real(fn, ms === 30000 ? 300 : ms, ...a)) as typeof window.setInterval;
    });
    await page.goto(`${rig.url}/`);
    truthy(await until(async () => (await page.locator('body').innerText()).includes('wahss init'), 5000), 'P7: 0 projects, the page says how to begin');
    setProjects(1);
    truthy(await until(() => has(switcher(page)), 5000), 'P7: 0 to 1, the board opens with the switcher');
    await ctx.close();
  }
  {
    // 13 to 12 with text in the field: the field goes, and nothing may stay hidden by it.
    setProjects(13);
    const { ctx, page } = await openPage(DESKTOP);
    await until(() => has(plus(page)), 5000);
    await open(page, plus(page));
    await page.keyboard.type('photo');
    truthy(await until(async () => (await projectNames(page)).length === 1, 3000), 'P7: setup, the search filters');
    setProjects(12);
    truthy(await until(() => has(field(page), 0), 5000), 'P7: 13 to 12, the field goes');
    eq((await projectNames(page)).length, 12, 'P7: ...and all twelve projects show');
    await page.keyboard.press('Escape');
    truthy(await until(() => has(menu(page), 0), 3000), 'P7: ...and one Esc is enough');
    await ctx.close();
  }

  for (const [n, hash] of [[1, ''], [1, '#project=No%20such'], [2, ''], [1, '#project=Photobook']] as const) {
    setProjects(n);
    const missing = allEntries.slice(0, n).map(p => p.path);
    for (const p of missing) renameSync(p, `${p}.gone`);
    const ctx = await browser.newContext(DESKTOP);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(String(e)));
    await page.goto(`${rig.url}/${hash}`);
    const text = () => page.locator('main').innerText();
    const scenario = `P8 ${n} project(s), ${hash || 'without a link'}`;
    truthy(await until(async () => (await text()).includes(missing[0]), 5000), `${scenario}: the message says where the file should be`);
    const t = await until(text, 1000) || '';
    eq([t.includes('Photobook'), t.includes('wahss init')], [true, true], `${scenario}: ...which project, and what to do`);
    if (n === 1 && !hash) await screenshot(page, 'desktop-1-missing-file');
    for (const p of missing) renameSync(`${p}.gone`, p);
    await page.locator('main button').first().click({ timeout: 3000 }).catch(() => {});
    truthy(await until(() => has(page.locator('[data-fidelity="card"]').first()), 5000), `${scenario}: trying again opens the board when the file is back`);
    await ctx.close();
  }

  for (const n of [1, 3]) {
    setProjects(n);
    const ctx = await browser.newContext(DESKTOP);
    const page = await ctx.newPage();
    await page.route('**/api/projects', async route => { await new Promise(f => setTimeout(f, 600)); return route.fallback(); });
    // Every frame: what has been drawn, and where the content starts.
    await page.addInitScript(() => {
      const seen = { tabRow: 0, switcher: 0, positions: [] as number[] };
      Object.assign(window, { seen });
      const box = () => {
        if (document.querySelector('nav.tabs')) seen.tabRow++;
        if (document.querySelector('.project-switch')) seen.switcher++;
        const m = document.querySelector('main');
        const y = m && Math.round(m.getBoundingClientRect().top);
        if (m && !seen.positions.includes(y)) seen.positions.push(y);
        requestAnimationFrame(box);
      };
      requestAnimationFrame(box);
    });
    for (const round of ['first start', 'reload']) {
      if (round === 'reload') await page.reload(); else await page.goto(`${rig.url}/#project=Photobook`);
      await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });
      const s = await page.evaluate(() => (window as any).seen);
      eq([s.tabRow > 0, s.switcher > 0], [n > 1, n === 1], `P9 ${n} project(s), ${round}: only the ${n > 1 ? 'tab row' : 'switcher'} has been drawn`);
      eq(s.positions.length, 1, `P9 ${n} project(s), ${round}: the content did not move (${s.positions})`);
    }
    truthy(await until(async () => {
      const end = await page.locator(n === 1 ? '[data-fidelity="app-header"]' : 'div:has(> nav.tabs)').evaluate(e => Math.round(e.getBoundingClientRect().bottom));
      return (await chromeBottom(page)) === `${end}px`;
    }, 3000), `P9 ${n} project(s): --chrome-bottom is measured after the late list`);
    await ctx.close();
  }

  // P6 comes last, with the real poll.
  setProjects(1);
  {
    const { ctx, page } = await openPage(DESKTOP, { fastPoll: false });
    await until(() => has(switcher(page)), 5000);
    await open(page, switcher(page));
    const folder = resolve(rig.dir, 'New project');
    mkdirSync(folder);
    const env: Record<string, string> = { ...process.env, HOME: resolve(rig.dir, 'home'), WAHSS_URL: rig.url, WAHSS_STATE_DIR: resolve(rig.dir, 'logs') };
    delete env.WAHSS_CONFIG;
    mkdirSync(env.HOME, { recursive: true });
    const r = spawnSync('node', [resolve(REPO, 'bin/wahss'), 'init'], { cwd: folder, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    eq(r.status, 0, `P6: wahss init went well (${(r.stderr || '').slice(0, 300)})`);
    const start = Date.now();
    truthy(await until(async () => (await projectNames(page)).includes('New project'), 40000), 'P6: the project shows in the menu at the next poll (30 s, with a margin for load)');
    console.log(`  P6: the project showed after ${Math.round((Date.now() - start) / 100) / 10} s`);
    await ctx.close();
  }

  eq(errors, [], 'no page errors');
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

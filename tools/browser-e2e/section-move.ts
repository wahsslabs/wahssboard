// Moving a heading with its cards: the move menu in two steps (the column, then the place), and
// dragging the heading.
//
// The menu:
//   M1  step 1: the columns in file order, the source marked, a hidden column left out, and
//       step 2 only where it is needed
//   M2  one press on a column without headings puts the section last there
//   M3  step 2 offers exactly the places that change something
//   M4  in the list view Esc closes only the menu
//   M5  the keyboard
//   M6  390 px touch screen: rows of at least 44 px, and the menu fits in the window
//   M7  near the bottom edge the menu opens above the button
//
// The drag, in steps of 8 px:
//   D1  to another column before a heading: the cards are folded into the bundle during the
//       drag, then exactly one PUT, and every card is still there
//   D2  a sweep across a column: the placeholder is always on a section boundary, never between
//       two cards of another section
//   D3  Esc in the middle of a drag writes nothing
//   D4  a heading without cards
//   D5  in the list view, within the column, over loose cards: they get a heading first (the
//       dialog itself is in loose-cards.ts)
//   D6  with an active filter the drag writes nothing, but the menu works
//   D7  dropped in its own place writes nothing
//   D8  the server refuses the save: the error shows, and the board goes back to the order on
//       disk

/* global document, window */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, until, boxOf } from './rig.ts';

const cardLines = (t) => [`### ${t}`, 'Description.', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, ''];
const headingLines = (t) => [`### ${t}`, `- **Id:** ${randomUUID()}`, ''];
const PLAN = [
  '# Test – Plan', '', '---', '',
  '## Backlog', '',
  ...cardLines('Loose B1'), ...cardLines('Loose B2'),
  ...headingLines('Section A'), ...cardLines('A1'), ...cardLines('A2'),
  ...headingLines('Section B'), ...cardLines('B1'),
  ...headingLines('Section C'), ...cardLines('C1'),
  '## Doing', '', ...headingLines('Section D'), ...cardLines('D1'),
  '## Review', '',
  '## Done', '', ...cardLines('Done-card'),
  '## Later', '',
].join('\n') + '\n';

const PLAN_DRAG = [
  '# Test – Plan', '', '---', '',
  '## Backlog', '',
  ...cardLines('Loose B1'), ...cardLines('Loose B2'),
  ...headingLines('Section A'), ...cardLines('A1'), ...cardLines('A2'),
  ...headingLines('Empty section'),
  ...headingLines('Section B'), ...cardLines('B1'),
  '## Doing', '', ...headingLines('Section D'), ...cardLines('D1'),
  '## Review', '', ...headingLines('Section E'), ...cardLines('E1'), ...cardLines('E2'), ...cardLines('E3'), ...headingLines('Section F'), ...cardLines('F1'),
  '## Done', '', ...cardLines('Done-card'),
].join('\n') + '\n';

const rig = await startRig({
  prefix: 'section-move', projectName: 'Test', planText: PLAN,
  uiState: { hiddenCols: { Test: ['later'] } },
});
const chromium = await loadChromium();
let browser = null;
const disk = () => readFileSync(rig.planPath, 'utf8');
// The headings (###) in a column on disk, in order.
function column(name) {
  const text = disk();
  const start = text.indexOf(`\n## ${name}\n`);
  if (start < 0) return [];
  const rest = text.slice(start + 1);
  const end = rest.indexOf('\n## ', 1);
  return [...(end < 0 ? rest : rest.slice(0, end)).matchAll(/^### (.+)$/gm)].map(m => m[1]);
}

// A heading's move button: the one in the closest element that has both the title and the
// button. It only shows on hover, hence force.
const moveButton = (page, title) => page.locator(
  `xpath=(//*[.//text()[normalize-space()="${title}"]][.//button[@aria-label="Flytta sektion"]])[last()]//button[@aria-label="Flytta sektion"]`,
).first();
async function openMenu(page, title) {
  await page.getByText(title, { exact: true }).first().hover();
  await moveButton(page, title).click({ force: true });
  await page.locator('.section-move-menu').waitFor();
}
const menu = (page) => page.locator('.section-move-menu');
const rowTexts = async (page) => (await menu(page).locator('button').allTextContents()).map(t => t.trim());

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${rig.url}/`);
  await page.getByText('Section C', { exact: true }).waitFor();

  await openMenu(page, 'Section C');
  eq((await menu(page).locator('.section-move-head').textContent()).trim(), 'Flytta ”Section C”(1 kort)', 'M1: the menu\'s heading with the title and the count');
  const cols = await menu(page).locator('[data-move-column]').evaluateAll(els => els.map(e => e.getAttribute('data-move-column')));
  eq(cols, ['backlog', 'doing', 'review', 'done'], 'M1: the columns in file order, the hidden Later is left out');
  const step = await menu(page).locator('[data-move-column]').evaluateAll(els => els.map(e => e.getAttribute('data-move-step')));
  eq(step, ['choose', 'choose', 'direct', 'direct'], 'M1: step 2 only where the target has headings');
  eq(await menu(page).locator('[data-move-column="backlog"] .section-move-item-hint').textContent(), 'här', 'M1: the source is marked');
  eq(await menu(page).locator('[data-move-column="review"] .section-move-item-hint').count(), 0, 'M1: only the source is marked');

  await menu(page).locator('[data-move-column="backlog"]').click();
  eq(await rowTexts(page), ['Backlog', 'Överst – 2 lösa kort får en rubrik', 'Före ”Section A”', 'Efter ”Section A”'],
    'M3: step 2 has the way back and the three places, without those that change nothing');
  await menu(page).locator('[data-move-back]').click();
  eq((await menu(page).locator('[data-move-column]').count()), 4, 'M3: the way back goes to step 1');
  eq(await page.evaluate(() => document.activeElement?.getAttribute('data-move-column')), 'backlog', 'M3: focus on the column we came from');
  await page.keyboard.press('Escape');
  await until(async () => (await menu(page).count()) === 0, 2000);
  eq(await menu(page).count(), 0, 'M3: Esc closes the menu');

  const before = disk();
  await openMenu(page, 'Section B');
  await menu(page).locator('[data-move-column="backlog"]').click();
  await menu(page).getByText('Före ”Section A”', { exact: true }).click();
  await until(() => disk() !== before, 4000);
  eq(column('Backlog'), ['Loose B1', 'Loose B2', 'Section B', 'B1', 'Section A', 'A1', 'A2', 'Section C', 'C1'],
    'M3: the section with its card is before A on disk');
  eq(await menu(page).count(), 0, 'M3: the menu is closed after the choice');

  await page.getByText('Section C', { exact: true }).waitFor();
  const before2 = disk();
  await openMenu(page, 'Section C');
  await menu(page).locator('[data-move-column="done"]').click();
  await until(() => disk() !== before2, 4000);
  eq(column('Done'), ['Done-card', 'Section C', 'C1'], 'M2: one press puts the section last in Done');
  eq(column('Backlog').includes('Section C'), false, 'M2: gone from Backlog');

  await page.getByText('Section A', { exact: true }).waitFor();
  await moveButton(page, 'Section A').focus();
  await page.keyboard.press('Enter');
  await menu(page).waitFor();
  await until(() => page.evaluate(() => document.activeElement?.getAttribute('data-move-column') === 'backlog'), 2000);
  eq(await page.evaluate(() => document.activeElement?.getAttribute('data-move-column')), 'backlog', 'M5: focus on the first row when the menu opens');
  await page.keyboard.press('ArrowDown');
  eq(await page.evaluate(() => document.activeElement?.getAttribute('data-move-column')), 'doing', 'M5: arrow down moves focus');
  await page.keyboard.press('End');
  eq(await page.evaluate(() => document.activeElement?.getAttribute('data-move-column')), 'done', 'M5: End to the last row');
  await page.keyboard.press('Enter');
  // Done now has a section, so there is a step 2.
  await until(() => page.evaluate(() => document.activeElement?.hasAttribute('data-move-back')), 2000);
  truthy(await page.evaluate(() => document.activeElement?.hasAttribute('data-move-back')), 'M5: Enter opens step 2 and focus follows');
  await page.keyboard.press('Escape');
  await until(async () => (await menu(page).count()) === 0, 2000);
  eq(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Flytta sektion', 'M5: Esc leaves focus on the move button');

  // M7. Shrink the window until the button is near the bottom edge.
  const box = await boxOf(moveButton(page, 'Section A'));
  await page.setViewportSize({ width: 1280, height: Math.ceil(box.y + box.height + 100) });
  await openMenu(page, 'Section A');
  const mb = await boxOf(menu(page));
  const kb = await boxOf(moveButton(page, 'Section A'));
  const vh = await page.evaluate(() => window.innerHeight);
  truthy(mb.y + mb.height <= kb.y + 1, `M7: the menu opens above the button (menu ${Math.round(mb.y)}-${Math.round(mb.y + mb.height)}, button ${Math.round(kb.y)})`);
  truthy(mb.y >= 0 && mb.y + mb.height <= vh, 'M7: the menu fits in the window');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.getByRole('button', { name: 'Öppna Backlog i list-läge' }).click();
  await page.getByRole('button', { name: 'Stäng list-läge' }).waitFor();
  await openMenu(page, 'Section A');
  await page.keyboard.press('Escape');
  await until(async () => (await menu(page).count()) === 0, 2000);
  eq(await menu(page).count(), 0, 'M4: Esc closes the menu');
  eq(await page.getByRole('button', { name: 'Stäng list-läge' }).count(), 1, 'M4: the list view stays');
  await page.keyboard.press('Escape');
  await until(async () => (await page.getByRole('button', { name: 'Stäng list-läge' }).count()) === 0, 2000);
  eq(await page.getByRole('button', { name: 'Stäng list-läge' }).count(), 0, 'M4: the next Esc closes the list view');
  await ctx.close();

  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const mp = await mob.newPage();
  await mp.goto(`${rig.url}/`);
  await mp.getByText('Section A', { exact: true }).waitFor();
  await mp.getByText('Section A', { exact: true }).tap();
  await moveButton(mp, 'Section A').tap({ force: true });
  await menu(mp).waitFor();
  const heights = await menu(mp).locator('button').evaluateAll(els => els.map(e => e.getBoundingClientRect().height));
  truthy(heights.length > 0 && heights.every(h => h >= 44), `M6: rows of at least 44 px (${heights.map(Math.round).join(', ')})`);
  const m6 = await boxOf(menu(mp));
  truthy(m6.x >= 0 && m6.x + m6.width <= 390 && m6.y >= 0 && m6.y + m6.height <= 844,
    `M6: the menu fits in the window (${Math.round(m6.x)},${Math.round(m6.y)} ${Math.round(m6.width)}x${Math.round(m6.height)})`);
  await mob.close();
} finally {
  if (browser) await browser.close();
  await rig.stop();
}

// The drag, with a server and a plan of its own.
const dragRig = await startRig({ prefix: 'section-move-drag', projectName: 'Test', planText: PLAN_DRAG });
let dragBrowser = null;
const dragDisk = () => readFileSync(dragRig.planPath, 'utf8');
const idSet = (text) => [...text.matchAll(/^- \*\*Id:\*\* (.+)$/gm)].map(m => m[1]).sort();
function dragColumn(name) {
  const text = dragDisk();
  const start = text.indexOf(`\n## ${name}\n`);
  if (start < 0) return [];
  const rest = text.slice(start + 1);
  const end = rest.indexOf('\n## ', 1);
  return [...(end < 0 ? rest : rest.slice(0, end)).matchAll(/^### (.+)$/gm)].map(m => m[1]);
}
const middle = async (loc) => { const b = await boxOf(loc); return { x: b.x + b.width / 2, y: b.y + b.height / 2, b }; };
// Mouse down on `from`, then in steps of 8 px to `to`. `onStep` runs after each step.
async function drag(page, from, to, onStep = null) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const step = Math.max(2, Math.ceil(dist / 8));
  for (let i = 1; i <= step; i++) {
    await page.mouse.move(from.x + (to.x - from.x) * i / step, from.y + (to.y - from.y) * i / step);
    if (onStep) await onStep(i, step);
  }
}
// The placeholder's place among the drawn cards and headings in a column.
const slots = (page, colId) => page.evaluate((id) => {
  const root = document.querySelector(`[data-col-scroll="${id}"]`);
  if (!root) return null;
  return [...root.querySelectorAll('[data-fidelity="card"], [data-fidelity="header-card-title"]')].map(el => ({
    kind: el.getAttribute('data-fidelity') === 'card' ? 'card' : 'header',
    ph: !!el.closest('.section-pile-placeholder'),
  }));
}, colId);

try {
  dragBrowser = await chromium.launch();
  const ctx = await dragBrowser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  let puts = 0;
  page.on('request', r => { if (r.method() === 'PUT' && r.url().includes('/api/board/')) puts++; });
  await page.goto(`${dragRig.url}/`);
  await page.getByText('Section A', { exact: true }).waitFor();

  {
    const before = dragDisk(); puts = 0;
    const a = await middle(page.getByText('Section B', { exact: true }));
    await drag(page, a, { x: a.x + 3, y: a.y + 10 });
    await page.mouse.move(a.x, a.y);
    await page.mouse.up();
    await page.waitForTimeout(600);
    eq(puts, 0, 'D7: dropped in its own place, no PUT');
    eq(dragDisk(), before, 'D7: the disk is untouched');
  }

  {
    const idsBefore = idSet(dragDisk()); puts = 0;
    const a = await middle(page.getByText('Section A', { exact: true }));
    const d = await middle(page.getByText('Section D', { exact: true }));
    const target = { x: d.x, y: d.b.y + 2 };
    await drag(page, a, target);
    await page.mouse.move(target.x, target.y - 1);
    await page.waitForTimeout(150);
    eq(await page.getByText('A1', { exact: true }).count(), 0, 'D1: A1 is folded out of view during the drag');
    eq(await page.getByText('A2', { exact: true }).count(), 0, 'D1: A2 is folded out of view during the drag');
    eq((await page.locator('.section-pile .section-pile-chip').textContent())?.trim(), '+ 2 kort', 'D1: the bundle says it has 2 cards');
    eq(await page.locator('[data-col-scroll="doing"] .section-pile-placeholder').count(), 1, 'D1: the placeholder is in Doing');
    eq((await slots(page, 'doing'))?.findIndex(p => p.ph), 0, 'D1: the placeholder is before the heading in Doing');
    eq((await page.locator('[data-fidelity="column-count"]').first().textContent())?.trim(), '5', 'D1: Backlog\'s counter shows the number before the folding');
    await page.mouse.up();
    await until(() => dragColumn('Doing')[0] === 'Section A', 4000);
    eq(dragColumn('Doing'), ['Section A', 'A1', 'A2', 'Section D', 'D1'], 'D1: on disk the section with its cards is before D');
    eq(dragColumn('Backlog').includes('A1'), false, 'D1: gone from Backlog');
    await page.waitForTimeout(400);
    eq(puts, 1, 'D1: exactly one PUT /api/board');
    eq(idSet(dragDisk()), idsBefore, 'D1: every card id is still on disk');
  }

  {
    const before = dragDisk();
    const d = await middle(page.getByText('Section D', { exact: true }));
    const r = await middle(page.locator('[data-col-scroll="review"]'));
    const errors = [];
    let seen = new Set();
    await drag(page, d, { x: r.x, y: r.b.y + 4 });
    const top = r.b.y + 4, bottom = r.b.y + Math.min(r.b.height - 10, 520);
    for (let y = top; y <= bottom; y += 8) {
      await page.mouse.move(r.x, y);
      await page.waitForTimeout(30);
      const p = await slots(page, 'review');
      const i = p ? p.findIndex(x => x.ph) : -1;
      if (i < 0) continue;
      seen.add(i);
      const valid = i === 0 || i === p.length - 1 || p[i + 1].kind === 'header';
      if (!valid) errors.push(`y=${Math.round(y)} index ${i}`);
    }
    eq(errors, [], 'D2: the placeholder is always on a section boundary');
    truthy(seen.size >= 2, `D2: the placeholder moved between the boundaries (index ${[...seen].join(', ')})`);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await page.waitForTimeout(400);
    eq(dragDisk(), before, 'D2/D3: Esc in the middle of the drag writes nothing');
  }

  {
    puts = 0;
    const b = await middle(page.getByText('Section B', { exact: true }));
    const r = await middle(page.locator('[data-col-scroll="review"]'));
    await drag(page, b, { x: r.x, y: r.b.y + 20 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await page.waitForTimeout(500);
    eq(puts, 0, 'D3: Esc in the middle of the drag, no PUT');
    eq(await page.getByText('B1', { exact: true }).count(), 1, 'D3: the cards show again after the interruption');
  }

  {
    const idsBefore = idSet(dragDisk());
    const t = await middle(page.getByText('Empty section', { exact: true }));
    const done = await middle(page.locator('[data-col-scroll="done"]'));
    await drag(page, t, { x: done.x, y: done.b.y + done.b.height - 30 });
    await page.waitForTimeout(100);
    eq(await page.locator('.section-pile').count(), 1, 'D4: the bundle is drawn');
    eq(await page.locator('.section-pile .section-pile-chip').count(), 0, 'D4: no count for a heading without cards');
    await page.mouse.up();
    await until(() => dragColumn('Done').includes('Empty section'), 4000);
    eq(dragColumn('Done'), ['Done-card', 'Empty section'], 'D4: the heading alone, last in Done');
    eq(idSet(dragDisk()), idsBefore, 'D4: every card id is still there');
  }

  {
    await page.getByRole('button', { name: 'Öppna Backlog i list-läge' }).click();
    await page.getByRole('button', { name: 'Stäng list-läge' }).waitFor();
    puts = 0;
    const idsBefore = idSet(dragDisk());
    const b = await middle(page.getByRole('button', { name: /^Section B/ }));
    const l1 = await middle(page.getByText('Loose B1', { exact: true }));
    await drag(page, b, { x: l1.x, y: l1.b.y + 2 });
    await page.waitForTimeout(100);
    await page.mouse.up();
    await page.locator('[data-fidelity="loose-cards-dialog"]').waitFor();
    await page.keyboard.press('Enter');
    await until(() => dragColumn('Backlog')[0] === 'Section B', 4000);
    eq(dragColumn('Backlog'), ['Section B', 'B1', 'Övriga kort', 'Loose B1', 'Loose B2'], 'D5: in the list view the section goes first, and the loose cards have a heading of their own');
    await page.waitForTimeout(400);
    eq(puts, 0, 'D5: no PUT, the heading and the move are one batch');
    const idsAfter = idSet(dragDisk());
    eq([idsAfter.length, idsBefore.every(id => idsAfter.includes(id))], [idsBefore.length + 1, true], 'D5: every card id is still there, and one new heading');
    await page.getByRole('button', { name: 'Stäng list-läge' }).click();
  }

  {
    const before = dragDisk();
    const drawnTitles = () => page.locator('[data-col-scroll="review"]').locator('[data-fidelity="card-title"], [data-fidelity="header-card-title"]').allTextContents();
    const diskOrder = dragColumn('Review');
    const serverError = 'test error: a card is missing from the layout';
    const boardUrl = '**/api/board/Test';
    await page.route(boardUrl, route => route.request().method() === 'PUT'
      ? route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: serverError }) })
      : route.fallback());
    puts = 0;
    const f = await middle(page.getByText('Section F', { exact: true }));
    const e = await middle(page.getByText('Section E', { exact: true }));
    await drag(page, f, { x: e.x, y: e.b.y + 2 });
    await page.waitForTimeout(100);
    await page.mouse.up();
    await until(async () => (await page.getByText(serverError).count()) === 1, 4000);
    eq(puts, 1, 'D8 control: the drag gave a PUT');
    eq(await page.getByText(serverError).count(), 1, 'D8: the server\'s error shows');
    await until(async () => JSON.stringify(await drawnTitles()) === JSON.stringify(diskOrder), 3000);
    eq(await drawnTitles(), diskOrder, 'D8: the board has been read again and shows the order on disk');
    eq(dragDisk(), before, 'D8: the disk is untouched');
    await page.unroute(boardUrl);
  }

  {
    await page.getByPlaceholder('Sök titel/beskrivning').fill('Section');
    await page.getByText('Section D', { exact: true }).waitFor();
    const before = dragDisk(); puts = 0;
    const d = await middle(page.getByText('Section D', { exact: true }));
    const r = await middle(page.locator('[data-col-scroll="review"]'));
    await drag(page, d, { x: r.x, y: r.b.y + 20 });
    eq(await page.locator('.section-pile').count(), 0, 'D6: no drag with an active filter');
    await page.mouse.up();
    await page.waitForTimeout(500);
    eq(puts, 0, 'D6: no PUT');
    eq(dragDisk(), before, 'D6: the disk is untouched');
    await page.getByText('Section D', { exact: true }).hover();
    await moveButton(page, 'Section D').click({ force: true });
    await menu(page).waitFor();
    eq(await menu(page).count(), 1, 'D6: the move menu opens with an active filter');
    await page.keyboard.press('Escape');
  }
  await ctx.close();
} finally {
  if (dragBrowser) await dragBrowser.close();
  await dragRig.stop();
}
process.exit(finish());

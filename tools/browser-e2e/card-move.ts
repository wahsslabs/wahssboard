// Moving a card without dragging: Move in the panel opens the same two-step menu as headings
// have, and the cards can be reached with the keyboard.
//
//   K1  keyboard only, from the board to a place under a heading in another column. The card
//       gets its start date, the panel stays open and focus returns to Move
//   K2  a changed title and a move in one go: both are on disk, without a question about
//       discarding
//   K3  an empty column takes the card with one press
//   K4  Esc in the menu with unsaved changes closes the menu, not the panel
//   K5  the menu opens above Move and fits, on desktop and on a 390 px touch screen
//   K6  the heading is deleted on disk between opening the menu and choosing the place: the
//       error shows and the card is not moved
//   K7  Space on a focused card opens the panel
//   K8  a move within the same column

/* global document */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, until, boxOf } from './rig.ts';

const cardLines = (t) => [`### ${t}`, 'Description.', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, ''];
const headingLines = (t) => [`### ${t}`, `- **Id:** ${randomUUID()}`, ''];
const PLAN = [
  '# Test – Plan', '', '---', '',
  '## Backlog', '',
  ...cardLines('Card X'), ...cardLines('Card Y'), ...cardLines('Card Z'), ...cardLines('Card W'),
  ...headingLines('Section A'), ...cardLines('A1'),
  ...headingLines('Section B'), ...cardLines('B1'),
  '## Doing', '', ...headingLines('Section D'), ...cardLines('D1'),
  '## Review', '',
  '## Done', '', ...cardLines('Done-card'),
].join('\n') + '\n';

const rig = await startRig({ prefix: 'card-move', projectName: 'Test', planText: PLAN });
const chromium = await loadChromium();
let browser = null;
const disk = () => readFileSync(rig.planPath, 'utf8');
function column(name) {
  const text = disk();
  const start = text.indexOf(`\n## ${name}\n`);
  if (start < 0) return [];
  const rest = text.slice(start + 1);
  const end = rest.indexOf('\n## ', 1);
  return [...(end < 0 ? rest : rest.slice(0, end)).matchAll(/^### (.+)$/gm)].map(m => m[1]);
}
// The card's block on disk, from its heading to the next.
function block(title) {
  const text = disk();
  const i = text.indexOf(`### ${title}\n`);
  if (i < 0) return '';
  const j = text.indexOf('\n### ', i + 1);
  return j < 0 ? text.slice(i) : text.slice(i, j);
}
const headingId = (title) => block(title).match(/- \*\*Id:\*\* (.+)/)?.[1];

const panel = (page) => page.locator('[data-fidelity="panel"]');
const menu = (page) => page.locator('.section-move-menu');
const active = (page) => page.evaluate(() => {
  const el = document.activeElement;
  return el ? { fid: el.getAttribute('data-fidelity'), col: el.getAttribute('data-move-column'), slot: el.getAttribute('data-move-slot'), back: el.hasAttribute('data-move-back'), text: (el.textContent || '').trim().slice(0, 40) } : null;
});
async function tabTo(page, pred, max = 80) {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    if (pred(await active(page))) return true;
  }
  return false;
}
async function openPanel(page, title) {
  await page.locator('[data-fidelity="card"]', { hasText: title }).first().click();
  await panel(page).waitFor();
}
async function closePanel(page) {
  await page.keyboard.press('Escape');
  await until(async () => (await panel(page).count()) === 0, 3000);
}

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  let dialogs = 0;
  let accept = false;
  page.on('dialog', d => { dialogs++; (accept ? d.accept() : d.dismiss()).catch(() => {}); });
  await page.goto(`${rig.url}/`);
  await page.getByText('Card X', { exact: true }).waitFor();

  await page.locator('[data-fidelity="card"]', { hasText: 'Card W' }).focus();
  await page.keyboard.press(' ');
  await until(async () => (await panel(page).count()) === 1, 3000);
  eq(await panel(page).count(), 1, 'K7: Space opens the panel');
  await closePanel(page);

  // K1. The click puts the focus at the start of the page.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  const reachedCard = await tabTo(page, a => a && a.fid === 'card' && a.text.startsWith('Card X'));
  truthy(reachedCard, 'K1: Tab reaches the card');
  await page.keyboard.press('Enter');
  await panel(page).waitFor();
  eq(await panel(page).count(), 1, 'K1: Enter opens the panel');
  const reachedMove = await tabTo(page, a => a && a.fid === 'panel-move');
  truthy(reachedMove, 'K1: Tab reaches Move');
  await page.keyboard.press('Enter');
  await menu(page).waitFor();
  await until(async () => (await active(page))?.col === 'backlog', 2000);
  eq((await menu(page).locator('.section-move-head').textContent()).trim(), 'Flytta ”Card X”', 'K1: the menu\'s heading has the card\'s title');
  await page.keyboard.press('ArrowDown');
  eq((await active(page))?.col, 'doing', 'K1: arrow down to Doing');
  await page.keyboard.press('Enter');
  await until(async () => (await active(page))?.back === true, 2000);
  eq((await menu(page).locator('button').allTextContents()).map(t => t.trim()), ['Doing', 'Överst', 'Under ”Section D”'],
    'K1: step 2 offers the top and under the heading, but no "last" when the column has headings');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  eq((await active(page))?.text, 'Under ”Section D”', 'K1: two arrows down to under the heading');
  await page.keyboard.press('Enter');
  await until(() => column('Doing').includes('Card X'), 4000);
  eq(column('Doing'), ['Section D', 'D1', 'Card X'], 'K1: on disk the card is last under the heading in Doing');
  truthy(/- \*\*Started:\*\* \d{4}-\d{2}-\d{2}/.test(block('Card X')), 'K1: the card got its start date');
  await until(async () => (await panel(page).locator('[data-fidelity="panel-col-tag"]').textContent())?.trim() === 'Doing', 3000);
  eq((await panel(page).locator('[data-fidelity="panel-col-tag"]').textContent())?.trim(), 'Doing', 'K1: the panel stays, with Doing as its column');
  await until(async () => (await active(page))?.fid === 'panel-move', 2000);
  eq((await active(page))?.fid, 'panel-move', 'K1: focus is back on Move');
  await closePanel(page);

  // K2 and K3
  await openPanel(page, 'Card Y');
  const titleField = panel(page).locator('input[type="text"]').first();
  await titleField.fill('Card Y2');
  await panel(page).locator('[data-fidelity="panel-move"]').click();
  await menu(page).waitFor();
  eq(await menu(page).locator('[data-move-column="review"]').getAttribute('data-move-step'), 'direct', 'K3: an empty column takes the card with one press');
  await menu(page).locator('[data-move-column="review"]').click();
  await until(() => column('Review').includes('Card Y2'), 4000);
  eq(column('Review'), ['Card Y2'], 'K2: new title and new place on disk');
  eq(column('Backlog').includes('Card Y'), false, 'K2: gone from Backlog');
  eq(dialogs, 0, 'K2: no question about discarding');
  await closePanel(page);
  eq(dialogs, 0, 'K2: closing after the move asks nothing');

  await openPanel(page, 'Card Z');
  await panel(page).locator('[data-fidelity="panel-move"]').click();
  await menu(page).locator('[data-move-column="backlog"]').click();
  await menu(page).getByText('Under ”Section A”', { exact: true }).click();
  await until(() => column('Backlog').indexOf('Card Z') > column('Backlog').indexOf('A1'), 4000);
  eq(column('Backlog'), ['Card W', 'Section A', 'A1', 'Card Z', 'Section B', 'B1'], 'K8: within the column, last under the heading');
  await until(async () => (await active(page))?.fid === 'panel-move', 2000);

  // K6. The panel is still open after K8 and has no unsaved changes. With an unsaved title the
  // save-first step would have got a 409 instead, since the deletion changes the file.
  await panel(page).locator('[data-fidelity="panel-move"]').click();
  await menu(page).locator('[data-move-column="backlog"]').click();
  const id = headingId('Section B');
  truthy(id, 'K6: the heading\'s id on disk');
  const deleted = await fetch(`${rig.url}/api/cards/Test/${encodeURIComponent(id)}`, { method: 'DELETE' });
  eq(deleted.status, 200, 'K6: the heading is deleted on disk through the API');
  const before6 = column('Backlog');
  await menu(page).getByText('Under ”Section B”', { exact: true }).click();
  await until(async () => (await panel(page).locator('[data-fidelity="panel-banner-error"]').count()) === 1, 4000);
  eq((await panel(page).locator('[data-fidelity="panel-banner-error"]').textContent())?.includes('Platsen finns inte längre'), true, 'K6: the error shows in the panel');
  eq(column('Backlog'), before6, 'K6: the card was not moved');
  await closePanel(page);

  await openPanel(page, 'Card W');
  await panel(page).locator('input[type="text"]').first().fill('Card W changed');
  await panel(page).locator('[data-fidelity="panel-move"]').click();
  await menu(page).waitFor();
  const before4 = disk();
  await page.keyboard.press('Escape');
  await until(async () => (await menu(page).count()) === 0, 2000);
  eq(await menu(page).count(), 0, 'K4: Esc closes the menu');
  eq(await panel(page).count(), 1, 'K4: the panel stays');
  eq(dialogs, 0, 'K4: no question about discarding');
  eq(disk(), before4, 'K4: nothing was written');
  // Close the panel and discard the change, so the lock is released before the next context.
  accept = true;
  await closePanel(page);
  await ctx.close();

  const devices = [
    { name: 'desktop', opts: { viewport: { width: 1280, height: 800 } } },
    { name: '390 px', opts: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
  ];
  for (const { name, opts } of devices) {
    const c = await browser.newContext(opts);
    const p = await c.newPage();
    await p.goto(`${rig.url}/`);
    await p.getByText('Done-card', { exact: true }).waitFor();
    await p.locator('[data-fidelity="card"]', { hasText: 'Done-card' }).first().click();
    await panel(p).waitFor();
    const button = panel(p).locator('[data-fidelity="panel-move"]');
    await button.scrollIntoViewIfNeeded();
    await button.click();
    await menu(p).waitFor();
    const mb = await boxOf(menu(p));
    const kb = await boxOf(button);
    const vp = opts.viewport;
    truthy(mb.y + mb.height <= kb.y + 1, `K5 ${name}: the menu opens above Move (menu ${Math.round(mb.y)}-${Math.round(mb.y + mb.height)}, button ${Math.round(kb.y)})`);
    truthy(mb.x >= 0 && mb.x + mb.width <= vp.width && mb.y >= 0, `K5 ${name}: the menu fits in the window`);
    // Esc closes the menu and the next Esc the panel, which releases the lock.
    await p.keyboard.press('Escape');
    await closePanel(p);
    await c.close();
  }
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

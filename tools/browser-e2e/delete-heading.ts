// Deleting a heading inside a column removes only the heading. The cards under it stay, and the
// dialog says so.
//
//   S1  a heading with two cards: the plural text, Esc cancels without a write, confirming
//       removes the heading
//   S2  a heading without cards is removed at once, without a dialog
//   S3  the list view, a heading with one card: the singular text, a click outside cancels
//   S4  390 px touch screen: the dialog is a sheet at the bottom of the screen
//   S5  the archive's dialog uses the same shell: Esc with focus inside it closes the dialog
//       but not the archive, the next Esc the archive

/* global document */
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, until, boxOf } from './rig.ts';

const cardLines = (t) => [`### ${t}`, 'Description.', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, ''];
const headingLines = (t) => [`### ${t}`, `- **Id:** ${randomUUID()}`, ''];
const PLAN = [
  '# Test – Plan', '', '---', '',
  '## Backlog', '',
  ...cardLines('Loose card'),
  ...headingLines('Section A'), ...cardLines('A1'), ...cardLines('A2'),
  ...headingLines('Empty section'),
  ...headingLines('Section B'), ...cardLines('B1'),
  ...headingLines('Section C'), ...cardLines('C1'), ...cardLines('C2'),
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

const rig = await startRig({ prefix: 'delete-heading', projectName: 'Test', planText: PLAN });
const chromium = await loadChromium();
let browser = null;
const disk = () => readFileSync(rig.planPath, 'utf8');
const has = (t) => new RegExp(`^### ${t}$`, 'm').test(disk());

// The heading's delete button: the one in the closest element that has both the title and the
// button. It only shows on hover, hence force.
async function trash(page, title) {
  await page.getByText(title, { exact: true }).hover();
  await page.locator(`xpath=(//*[.//text()[normalize-space()="${title}"]][.//button[@aria-label="Ta bort underrubrik"]])[last()]//button[@aria-label="Ta bort underrubrik"]`)
    .first().click({ force: true });
}

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${rig.url}/`);
  await page.getByText('Section A', { exact: true }).waitFor();

  await trash(page, 'Section A');
  const dlg = page.getByRole('alertdialog');
  await dlg.waitFor();
  eq(await dlg.getAttribute('aria-label'), 'Ta bort rubriken ”Section A”?', 'S1: the dialog\'s heading');
  eq((await page.locator('[data-fidelity="header-delete-text"]').textContent()).trim(),
    'Bara rubriken tas bort. De 2 korten under den ligger kvar i kolumnen.', 'S1: the plural text');
  const before = disk();
  await page.keyboard.press('Escape');
  await until(async () => (await dlg.count()) === 0, 2000);
  eq(await dlg.count(), 0, 'S1: Esc closes the dialog');
  eq(disk(), before, 'S1: Esc writes nothing');
  await trash(page, 'Section A');
  await dlg.waitFor();
  eq(await page.evaluate(() => document.activeElement?.textContent), 'Ta bort rubriken', 'S1: the confirm button has focus');
  await page.getByRole('button', { name: 'Ta bort rubriken' }).click();
  await until(() => !has('Section A'), 4000);
  truthy(!has('Section A'), 'S1: the heading is gone on disk');
  truthy(has('A1') && has('A2'), 'S1: the cards under it are still on disk');

  await page.getByText('Empty section', { exact: true }).waitFor();
  await trash(page, 'Empty section');
  await until(() => !has('Empty section'), 4000);
  truthy(!has('Empty section'), 'S2: a heading without cards is gone at once');
  eq(await dlg.count(), 0, 'S2: no dialog');

  await page.getByRole('button', { name: 'Öppna Backlog i list-läge' }).click();
  await page.getByText('Section B', { exact: true }).waitFor();
  await trash(page, 'Section B');
  await dlg.waitFor();
  eq((await page.locator('[data-fidelity="header-delete-text"]').textContent()).trim(),
    'Bara rubriken tas bort. Kortet under den ligger kvar i kolumnen.', 'S3: the singular text');
  const before3 = disk();
  await page.mouse.click(5, 5);
  await until(async () => (await dlg.count()) === 0, 2000);
  eq(await dlg.count(), 0, 'S3: a click outside closes');
  eq(disk(), before3, 'S3: a click outside writes nothing');
  await trash(page, 'Section B');
  await page.getByRole('button', { name: 'Ta bort rubriken' }).click();
  await until(() => !has('Section B'), 4000);
  truthy(!has('Section B') && has('B1'), 'S3: the heading is gone, the card is still there');
  await ctx.close();

  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const mp = await mob.newPage();
  await mp.goto(`${rig.url}/`);
  await mp.getByText('Section C', { exact: true }).waitFor();
  await mp.getByText('Section C', { exact: true }).tap();
  await mp.locator('xpath=//*[contains(., "Section C")]//button[@aria-label="Ta bort underrubrik"]').first().tap({ force: true });
  const d4 = mp.getByRole('alertdialog');
  await d4.waitFor();
  const box = await boxOf(d4);
  eq(Math.round(box.y + box.height), 844, 'S4: the sheet lies at the bottom edge');
  eq(Math.round(box.width), 390, 'S4: the sheet is as wide as the screen');
  await mob.close();

  writeFileSync(rig.archivePath, ['# Test – Archive', '', '---', '', '## 2026-11', '',
    '### Archived post', 'Text in the post.', `- **Id:** ${randomUUID()}`, ''].join('\n'), 'utf8');
  const ac = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const ap = await ac.newPage();
  await ap.goto(`${rig.url}/`);
  await ap.locator('[title="Visa ARCHIVE.md"]').click();
  await ap.getByText('Archived post', { exact: true }).click();
  const modal = ap.locator('[data-fidelity="archive-dialog"]');
  await modal.waitFor();
  await modal.getByRole('button', { name: 'Stäng' }).focus();
  await ap.keyboard.press('Escape');
  await until(async () => (await modal.count()) === 0, 2000);
  eq(await modal.count(), 0, 'S5: Esc with focus in the dialog closes it');
  eq(await ap.locator('[data-fidelity="archive-panel"]').count(), 1, 'S5: the archive stays');
  await ap.keyboard.press('Escape');
  await until(async () => (await ap.locator('[data-fidelity="archive-panel"]').count()) === 0, 2000);
  eq(await ap.locator('[data-fidelity="archive-panel"]').count(), 0, 'S5: the next Esc closes the archive');
  await ac.close();
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

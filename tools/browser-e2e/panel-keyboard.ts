// The card panel with a keyboard, a screen reader and voice control.
//
//   K1  Enter in the title saves and closes; so does it for a new card. With an empty title the
//       panel stays and says why
//   K2  focus goes into the panel, stays there with Tab in both directions, and goes back to the
//       card when the panel closes. Tab closes the Move menu, and an error while a card is created
//       leaves the focus in the panel
//   K3  the panel is a dialog with the name of the card, and every field is found by its label
//   K4  opening a card puts no focus in a field: on a phone that opens the keyboard

/* global document -- page.evaluate callbacks run in the browser */
import { readFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { startRig, loadChromium, eq, truthy, finish, until, codeCopy } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const PLAN = ['# Photobook – Plan', '', '## Backlog', '',
  '### Card one', 'Some text.', '- **Type:** task', '- **Id:** keyboard-one', '', '### Card two', 'Other text.', '- **Type:** task', '- **Id:** keyboard-two', '',
  '## Doing', '', '## Review', '', '## Done', ''].join('\n');
const code = codeCopy('panel-keyboard');
const rig = await startRig({ prefix: 'panel-keyboard', projectName: 'Photobook', planText: PLAN, serverPath: code.serverPath });
const browser = await (await loadChromium()).launch();
const pageErrors: string[] = [];
const panel = (p: Page) => p.locator('[data-fidelity="panel"]');
const card = (p: Page, name: string) => p.locator('[data-fidelity="card"]', { hasText: name }).first();
const closed = (p: Page) => until(async () => (await panel(p).count()) === 0, 10000);
const disk = () => readFileSync(rig.planPath, 'utf8');
const inPanel = (p: Page) => p.evaluate(() => !!document.activeElement?.closest('[data-fidelity="panel"]'));

try {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  page.on('pageerror', e => pageErrors.push(String(e)));
  await page.goto(`${rig.url}/#project=Photobook`);
  await card(page, 'Card one').waitFor({ timeout: 30000 });

  // Only the keyboard: the card, Enter, and Tab through the panel.
  await card(page, 'Card one').focus();
  await page.keyboard.press('Enter');
  await panel(page).waitFor();
  eq(await page.evaluate(() => document.activeElement?.getAttribute('data-fidelity')), 'panel', 'K2, K4: the panel has focus, and no field');
  await page.keyboard.press('Shift+Tab');
  eq(await page.evaluate(() => document.activeElement?.getAttribute('data-fidelity')), 'btn-primary', 'K2: Shift+Tab from the panel goes to its last button');
  await page.keyboard.press('Tab');
  eq(await inPanel(page), true, 'K2: Tab from the last button stays in the panel');
  let outside = 0, titleSeen = 0;
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    if (!await inPanel(page)) outside++;
    if (await page.evaluate(() => document.activeElement?.id === 'panel-title-field')) titleSeen++;
  }
  eq(outside, 0, 'K2: sixty Tab never leave the panel');
  truthy(titleSeen >= 2, 'K2: … and go around');

  eq(await page.getByRole('dialog', { name: 'Card one' }).count(), 1, 'K3: a dialog with the name of the card');
  for (const name of [sv.panel.title, sv.panel.value, sv.panel.type, sv.panel.assigned, sv.panel.planned]) {
    eq(await panel(page).getByLabel(name, { exact: true }).count(), 1, `K3: the field ${name} is found by its label`);
  }
  eq(await panel(page).getByRole('textbox', { name: sv.panel.text, exact: true }).count(), 1, 'K3: the text is found by its name');

  await panel(page).locator('[data-fidelity="panel-move"]').focus();
  await page.keyboard.press('Enter');
  await page.locator('.section-move-menu').waitFor();
  await page.keyboard.press('Tab');
  eq([await page.locator('.section-move-menu').count(), await page.evaluate(() => document.activeElement?.getAttribute('data-fidelity'))], [0, 'panel-move'], 'K2: Tab closes the Move menu, and the button has focus');

  await page.keyboard.press('Escape');
  await closed(page);
  eq(await page.evaluate(() => document.activeElement?.textContent?.includes('Card one')), true, 'K2: focus is back on the card');

  // Enter in the title.
  await page.keyboard.press('Enter');
  await panel(page).getByLabel(sv.panel.title, { exact: true }).fill('');
  await page.keyboard.press('Enter');
  await panel(page).getByText(sv.error.emptyTitle).waitFor();
  eq(disk(), PLAN, 'K1: an empty title is not saved');
  await panel(page).getByLabel(sv.panel.title, { exact: true }).fill('Card one, renamed');
  await page.keyboard.press('Enter');
  eq(await closed(page), true, 'K1: Enter in the title closes the panel');
  eq(await until(() => disk().includes('### Card one, renamed\n'), 5000), true, 'K1: … and the title is saved');

  await page.getByRole('button', { name: sv.column.addCard }).first().click();
  await panel(page).waitFor();
  eq(await page.evaluate(() => document.activeElement?.id), 'panel-title-field', 'K2: a new card has focus in its title');
  await page.keyboard.type('Card three');
  await page.route('**/api/**', r => (r.request().method() === 'POST' && r.request().postData()?.includes('Card three') ? r.fulfill({ status: 500, json: { error: 'no' } }) : r.fallback()));
  await page.keyboard.press('Enter');
  await panel(page).getByRole('alert').first().waitFor();
  eq(await until(() => inPanel(page), 5000), true, 'K2: focus is still in the panel after an error');
  await page.unrouteAll();
  await panel(page).getByLabel(sv.panel.title, { exact: true }).focus();
  await page.keyboard.press('Enter');
  eq(await closed(page), true, 'K1: Enter creates a new card');
  eq(await until(() => disk().split('### Card three\n').length === 2, 5000), true, 'K1: … once');
  eq(pageErrors, [], 'no errors in the page');
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  await browser.close();
  await rig.stop();
  code.remove();
}
process.exit(finish());

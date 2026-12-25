// "+ Heading" in the list view of a column.
//
//   L1  in the view's header: the heading comes first in Backlog on disk
//   L2  in the strip between the first and second rows: the heading is between them on disk
//   L3  no page errors

import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, finish, until } from './rig.ts';

const cardLines = (t) => [`### ${t}`, 'Description.', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, ''];
const PLAN = [
  '# Test – Plan', '', '---', '',
  '## Backlog', '',
  ...cardLines('K1'), ...cardLines('K2'), ...cardLines('K3'),
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

const rig = await startRig({ prefix: 'list-heading', projectName: 'Test', planText: PLAN });
const chromium = await loadChromium();
let browser = null;

// The titles in Backlog on disk, in order.
function backlog() {
  const text = readFileSync(rig.planPath, 'utf8');
  const part = text.split(/^## Backlog$/m)[1].split(/^## /m)[0];
  return [...part.matchAll(/^### (.+)$/gm)].map(m => m[1]);
}

const errors = [];
try {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(`${rig.url}/`);
  await page.getByText('K1', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Öppna Backlog i list-läge' }).click();
  await page.getByRole('button', { name: 'Stäng list-läge' }).waitFor();

  await page.getByRole('button', { name: 'Lägg till underrubrik överst' }).click();
  await page.getByPlaceholder('Rubrik (Enter sparar, Esc avbryter)').fill('Heading first');
  await page.keyboard.press('Enter');
  await until(() => backlog().includes('Heading first'), 6000);
  eq(backlog(), ['Heading first', 'K1', 'K2', 'K3'], 'L1: a heading added at the top of the list view is written first in Backlog');

  // L2: strip 0 is before the first row, then one after each row. The rows are now the new
  // heading, K1, and so on.
  await page.getByText('K2', { exact: true }).waitFor();
  const slot = page.locator('button[title="Lägg till underrubrik här"]').nth(2);
  await slot.click({ force: true });
  await page.getByPlaceholder('Rubrik (Enter sparar, Esc avbryter)').fill('Heading halfway');
  await page.keyboard.press('Enter');
  await until(() => backlog().includes('Heading halfway'), 6000);
  eq(backlog(), ['Heading first', 'K1', 'Heading halfway', 'K2', 'K3'], 'L2: a heading added between the rows is written between K1 and K2');

  eq(errors, [], 'L3: no page errors');
  await ctx.close();
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

// Agent names from the config: `agents` in config.json reaches the board's banners, the "edited
// by" line and the Assigned lists, and an empty name falls back to the default.
//
//   N1  the tooltip on a card's assignee
//   N2  the Assigned lists in the filter, in Settings and in the panel
//   N3  after a save from the panel the names are still there (the reply to a write carries no
//       `agents`), and the line says "edited by me"
//   N4  an agent's write through the server names the agent; a write straight to disk names no
//       one
//   N5  the same two writes while a new card is being written
//   N6  a CLI lock (cli-auto) shows that the agent is writing
//   N7  { code: '' } gives the default name
//   N8  a name changed in config.json shows at the next poll, without a reload, even though
//       PLAN.md has not changed

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, until } from './rig.ts';

const idA = randomUUID();
const idB = randomUUID();
const PLAN = [
  '# Test – Plan', '', '---', '',
  '## Backlog', '',
  '### Card A', 'Description A.', '- **Type:** task', '- **Assigned:** code', '- **Added:** 2026-08-01', `- **Id:** ${idA}`, '',
  '### Card B', 'Description B.', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${idB}`, '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

const chromium = await loadChromium();
let browser = null;
const rig = await startRig({ prefix: 'agent-names', projectName: 'Test', planText: PLAN, config: { agents: { code: 'Robin', chat: 'Kalle' } } });
const rig2 = await startRig({ prefix: 'agent-names-empty', projectName: 'Test', planText: PLAN, config: { agents: { code: '' } } });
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
  eq(await icon.getAttribute('title'), 'Tilldelad: Robin', 'N1: the tooltip has the configured name');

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

  const cfgPath = resolve(rig.dir, 'config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, agents: { code: 'Nisse' } }), 'utf8');
  await until(async () => (await icon.getAttribute('title')) === 'Tilldelad: Nisse', 12000);
  eq(await icon.getAttribute('title'), 'Tilldelad: Nisse', 'N8: a new name in the config shows after the next poll, without a reload');
  await ctx.close();

  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p2 = await ctx2.newPage();
  await p2.goto(`${rig2.url}/`);
  await p2.getByText('Card A', { exact: true }).waitFor();
  const icon2 = p2.locator('[data-fidelity="card"]', { hasText: 'Card A' }).locator('[data-fidelity="assigned-icon"]');
  eq(await icon2.getAttribute('title'), 'Tilldelad: Code', 'N7: an empty name in the config gives the default, Code');
  truthy((await p2.getByText(/redigerad av AI/).count()) === 0, 'N7: "AI" is not shown anywhere');
  await ctx2.close();
} finally {
  if (browser) await browser.close();
  await rig.stop();
  await rig2.stop();
}
process.exit(finish());

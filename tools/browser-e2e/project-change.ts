// Changing project goes from cards to cards, without an empty page in between.
//
//   B1  no frame without columns when the project is changed, neither the first time nor back
//   B2  with a slow server too: back to a project that has been shown, its cards are there at once
//   B3  a project that has changed on disk meanwhile shows the new cards, without a reload
//   B4  a card is never written over: a drag on the kept board gives the file's version
//   B5  a project whose first reading takes long says that it loads, and then shows its cards
//   B6  a plan file that is gone gives the error page, not the kept cards
//   B7  the server cannot be reached: the kept cards are shown with an error, until it answers
//   B8  back in the browser while the next project is being read: it stays there

/* global document, window, requestAnimationFrame -- page.evaluate callbacks run in the browser */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { startRig, loadChromium, eq, truthy, finish, sleep, until, codeCopy } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const plan = (name: string) => [`# ${name} – Plan`, '', '## Backlog', '', ...[1, 2, 3].flatMap(i => [`### ${name} card ${i}`, 'Text.', '- **Type:** task', `- **Id:** ${name.toLowerCase()}-${i}`, '']), '## Doing', '', '## Review', '', '## Done', ''].join('\n');
const code = codeCopy('project-change');
const rig = await startRig({ prefix: 'project-change', projectName: 'Alpha', planText: plan('Alpha'), serverPath: code.serverPath,
  extraProjects: [{ name: 'Beta', planText: plan('Beta') }, { name: 'Gamma', planText: plan('Gamma') }] });
const browser = await (await loadChromium()).launch();
const pageErrors: string[] = [];
const tab = (p: Page, name: string) => p.locator('[data-fidelity="tab"], [data-fidelity="tab-active"]', { hasText: name }).first();
const card = (p: Page, title: string) => p.locator('[data-fidelity="card"]', { hasText: title }).first();
// Looks at every frame until `stop`, and counts the ones without a card.
const watch = (p: Page) => p.evaluate(() => {
  const w = window as any; w.empty = 0; w.frames = 0; w.on = true;
  const look = () => { if (!w.on) return; w.frames++; if (!document.querySelector('[data-fidelity="card"]')) w.empty++; requestAnimationFrame(look); };
  requestAnimationFrame(look);
});
const seen = (p: Page) => p.evaluate(() => { const w = window as any; w.on = false; return { empty: w.empty, frames: w.frames }; });
let delay = 0;

try {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  page.on('pageerror', e => pageErrors.push(String(e)));
  await page.route('**/api/board/**', async r => { if (r.request().method() === 'GET' && delay) await sleep(delay); await r.fallback().catch(() => {}); });
  await page.goto(`${rig.url}/#project=Alpha`);
  await card(page, 'Alpha card 1').waitFor({ timeout: 30000 });

  await watch(page);
  delay = 60;
  await tab(page, 'Beta').click();
  await card(page, 'Beta card 1').waitFor();
  const first = await seen(page);
  eq(first.empty, 0, `B1: no empty frame the first time (${first.frames} frames)`);
  delay = 2000;
  await watch(page);
  const from = Date.now();
  await tab(page, 'Alpha').click();
  await card(page, 'Alpha card 1').waitFor();
  const took = Date.now() - from;
  const back = await seen(page);
  eq(back.empty, 0, `B1, B2: no empty frame on the way back (${back.frames} frames)`);
  truthy(took < 1000, `B2: the cards are there before the server has answered (${took} ms)`);
  delay = 0;
  await sleep(2100);

  // Changed while another project was shown.
  await tab(page, 'Beta').click();
  await card(page, 'Beta card 1').waitFor();
  const alpha = readFileSync(rig.planPath, 'utf8');
  writeFileSync(rig.planPath, alpha.replace('### Alpha card 2', '### Alpha card two, renamed'));
  await tab(page, 'Alpha').click();
  eq(await until(async () => (await card(page, 'Alpha card two, renamed').count()) === 1, 3000), true, 'B3: the change on disk is shown within three seconds');

  await tab(page, 'Beta').click();
  await card(page, 'Beta card 1').waitFor();
  writeFileSync(rig.planPath, readFileSync(rig.planPath, 'utf8').replace('### Alpha card 3', '### Alpha card three, renamed'));
  delay = 1500;
  await tab(page, 'Alpha').click();
  const [a, b] = [await card(page, 'Alpha card 1').boundingBox(), await card(page, 'Alpha card 3').boundingBox()];
  await page.mouse.move(a!.x + 60, a!.y + 10); await page.mouse.down();
  await page.mouse.move(b!.x + 60, b!.y + 5, { steps: 8 }); await page.mouse.move(b!.x + 60, b!.y + b!.height - 4, { steps: 8 }); await page.mouse.up();
  delay = 0;
  eq(await until(() => readFileSync(rig.planPath, 'utf8').indexOf('### Alpha card 1') > readFileSync(rig.planPath, 'utf8').indexOf('### Alpha card three, renamed'), 8000), true, 'B4: the drop is saved');
  const after = readFileSync(rig.planPath, 'utf8');
  eq(['### Alpha card two, renamed', '### Alpha card three, renamed'].map(x => after.split(x).length), [2, 2], 'B4: … and what was changed on disk is still there');
  eq(await until(async () => (await card(page, 'Alpha card three, renamed').count()) === 1, 8000), true, 'B4: … and shown');

  delay = 1200;
  await tab(page, 'Gamma').click();
  await page.getByText(sv.board.loading.replace('{project}', 'Gamma')).waitFor({ timeout: 3000 });
  await card(page, 'Gamma card 1').waitFor();
  truthy(true, 'B5: a slow first reading says that it loads, and then come the cards');
  delay = 0;

  await page.route('**/api/board/**', r => r.abort());
  await tab(page, 'Alpha').click();
  await card(page, 'Alpha card 1').waitFor();
  const failed = page.locator('[role="alert"]', { hasText: /\S/ });
  eq(await until(async () => (await failed.count()) > 0, 3000), true, 'B7: the board says that the server cannot be reached');
  await page.unroute('**/api/board/**');
  eq(await until(async () => (await failed.count()) === 0, 9000), true, 'B7: … until it can');

  await tab(page, 'Beta').click();
  await card(page, 'Beta card 1').waitFor();
  renameSync(rig.planPath, `${rig.planPath}.away`);
  await tab(page, 'Alpha').click();
  eq(await until(async () => (await card(page, 'Alpha card 1').count()) === 0 && (await page.getByRole('button', { name: sv.common.retry }).count()) === 1, 4000), true, 'B6: a plan that is gone gives the error page at once');
  renameSync(`${rig.planPath}.away`, rig.planPath);

  // A new page has kept nothing.
  await page.reload();
  await card(page, 'Alpha card 1').waitFor();
  await page.evaluate(() => { document.location.hash = '#project=Gamma'; });
  await card(page, 'Gamma card 1').waitFor();
  await page.route('**/api/board/Beta', async r => { await sleep(300); await r.fallback().catch(() => {}); });
  await tab(page, 'Beta').click();
  await page.goBack();
  await card(page, 'Alpha card 1').waitFor();
  await sleep(800);
  eq(new URL(page.url()).hash, '#project=Alpha', 'B8: back is not undone by a reading that lands later');
  eq(pageErrors, [], 'no errors in the page');
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  await browser.close();
  await rig.stop();
  code.remove();
}
process.exit(finish());

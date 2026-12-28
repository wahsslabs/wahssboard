// Smoke test of the interface, run by `./verify.sh --full` right after the build. The other
// browser tests are run by hand.
//
//   R1  the board draws its columns and cards
//   R2  a card is opened, the description made bold with the editor's button and saved:
//       <strong> on disk
//   R3  Move in the panel to the empty Doing column: the card is in Doing on disk
//   R4  390 px touch screen: the board draws the cards, one tap opens the panel
//   R5  no page errors, no console.error, and no request outside the test's own server. The
//       board is local and fetches nothing from the network, not even its fonts.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { REPO, codeCopy, startRig, loadChromium, eq, truthy, finish, until } from './rig.ts';

const start = Date.now();
if (!existsSync(resolve(REPO, 'dist/index.html'))) {
  console.error('smoke: dist/ is missing, run npm run build first');
  process.exit(1);
}
const copy = codeCopy('smoke');

const cardLines = (t) => [`### ${t}`, 'Description of the card.', '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, ''];
const PLAN = [
  '# Smoke test – Plan', '', '---', '',
  '## Backlog', '', ...cardLines('Card A'), ...cardLines('Card B'), ...cardLines('Card C'),
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

const chromium = await loadChromium();
let browser = null;
let rig = null;
const errors = [];
const disk = () => readFileSync(rig.planPath, 'utf8');
function column(name) {
  const part = disk().split(new RegExp(`^## ${name}$`, 'm'))[1] ?? '';
  return [...part.split(/^## /m)[0].matchAll(/^### (.+)$/gm)].map(m => m[1]);
}
function block(title) {
  const text = disk();
  const i = text.indexOf(`### ${title}\n`);
  if (i < 0) return '';
  const j = text.indexOf('\n### ', i + 1);
  return j < 0 ? text.slice(i) : text.slice(i, j);
}
function listen(page, name) {
  page.on('pageerror', e => errors.push(`${name}: pageerror ${e.message}`));
  page.on('console', m => { if (m.type() === 'error') errors.push(`${name}: console.error ${m.text()}`); });
}
// Every request outside the test's own server is stopped and counted as an error.
async function noNetwork(ctx) {
  await ctx.route(u => /^(https?|wss?):$/.test(u.protocol) && u.origin !== new URL(rig.url).origin, r => {
    errors.push(`request outside the server: ${r.request().url()}`);
    return r.abort();
  });
}
const panel = (page) => page.locator('[data-fidelity="panel"]');
const cardEl = (page, t) => page.locator('[data-fidelity="card"]', { hasText: t }).first();

try {
  rig = await startRig({ prefix: 'smoke', projectName: 'Smoke', planText: PLAN, serverPath: copy.serverPath });
  browser = await chromium.launch();

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await noNetwork(ctx);
  const page = await ctx.newPage();
  listen(page, 'desktop');
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.goto(`${rig.url}/`);
  const drawn = await until(async () => (await page.locator('[data-fidelity="card"]').count()) === 3, 15000);
  truthy(drawn, 'R1: the board draws the three cards');
  for (const k of ['Backlog', 'Doing', 'Review']) {
    truthy((await page.getByText(k, { exact: true }).count()) > 0, `R1: the ${k} column is shown`);
  }

  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/["']/g, ''));
  });
  truthy(fonts.includes('Inter Variable'), `R1: Inter is loaded from the build (loaded: ${fonts.join(', ') || 'none'})`);

  await cardEl(page, 'Card A').click();
  await panel(page).waitFor({ timeout: 5000 });
  const editor = panel(page).locator('[data-fidelity="panel-body-editor"]');
  await editor.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.getByRole('button', { name: 'Fet (Ctrl+B)' }).click();
  await page.locator('[data-fidelity="btn-primary"]').click();
  await until(() => block('Card A').includes('<strong>'), 6000);
  truthy(block('Card A').includes('<strong>Description of the card.</strong>'), 'R2: bold is saved as <strong> on disk');
  await until(async () => (await panel(page).count()) === 0, 4000);

  await cardEl(page, 'Card B').click();
  await panel(page).waitFor({ timeout: 5000 });
  await panel(page).locator('[data-fidelity="panel-move"]').click();
  await page.locator('.section-move-menu [data-move-column="doing"]').click();
  await until(() => column('Doing').includes('Card B'), 6000);
  eq(column('Doing'), ['Card B'], 'R3: Move writes the card to Doing on disk');
  // The panel stays open after a move. Left open it would hold the card's lock into the next
  // context, where the cards then are disabled until the lock runs out. Closing the context
  // stops requests on their way, so the lock has to be gone first.
  await page.keyboard.press('Escape');
  await until(async () => (await panel(page).count()) === 0, 4000);
  truthy(await until(async () => (await rig!.locks()).locks.length === 0, 20000), 'R3: a closed panel lets go of its lock');
  await ctx.close();

  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await noNetwork(mob);
  const mp = await mob.newPage();
  listen(mp, 'phone');
  await mp.goto(`${rig.url}/`);
  truthy(await until(async () => (await mp.locator('[data-fidelity="card"]').count()) > 0, 15000), 'R4: the phone draws the cards');
  // Tap the title, not the card: dnd-kit marks the card aria-disabled on touch screens, and
  // Playwright then refuses to tap it.
  await mp.getByText('Card C', { exact: true }).tap();
  truthy(await until(async () => (await panel(mp).count()) === 1, 5000), 'R4: one tap opens the panel');
  await mob.close();
} catch (e) {
  errors.push(`the test was interrupted: ${e.message}`);
} finally {
  // One step at a time: if browser.close() throws, the server and the copy are still cleaned
  // up.
  try { if (browser) await browser.close(); } catch (e) { errors.push(`browser.close: ${e.message}`); }
  try { if (rig) await rig.stop(); } catch (e) { errors.push(`rig.stop: ${e.message}`); }
  copy.remove();
}

eq(errors, [], 'R5: no page errors, no console.error');
console.log(`smoke: ${((Date.now() - start) / 1000).toFixed(1)} s`);
process.exit(finish());

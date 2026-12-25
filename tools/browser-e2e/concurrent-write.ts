// An agent writes while the user has a card open.
//
// The mtime covers the whole file, so a write anywhere else in it gives the panel's save a 409.
// The board then reads the file again and resends if the open card's fields are unchanged
// (src/lib/api.ts, onConflict), and the poll takes in such a change without asking. A change of
// the same card is still a conflict, and it is shown.
//
//   G1  the agent writes to the neighbouring card and the user saves right away: a 409, a
//       retry, both are kept, no banner
//   G2  the same, but the poll takes the change in first: the save lands without a 409
//   K1  the agent comments on the open, locked card and writes to the neighbouring one, and the
//       user saves right away
//   K2  the same, but the poll comes first
//   V1  the same field changes in the file and the user saves right away: the conflict banner,
//       and the other text stays on disk
//   V2  the same, but the poll comes first: the banner shows before any save, with the other
//       text in a box of its own

import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, ok, finish, sleep, until } from './rig.ts';

const NAMES = ['Alfa', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Neighbour'];
const ID = Object.fromEntries(NAMES.map(n => [n, randomUUID()]));
const PLAN_START = [
  '# E2E-Concurrent – Plan', '', '## Backlog', '',
  ...NAMES.flatMap(n => [`### ${n}`, `Text ${n}.`, '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${ID[n]}`, '']),
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n');

const rig = await startRig({ prefix: 'concurrent-write', projectName: 'E2EConcurrent', planText: PLAN_START });
const chromium = await loadChromium();
let browser = null;
const disk = () => readFileSync(rig.planPath, 'utf8');
const cardOnDisk = (id) => disk().split(/^(?=### )/m).find(b => b.includes(id));
// An agent's write through the server, as the CLI does it.
async function agentPatch(id, body) {
  const r = await fetch(`${rig.url}/api/cards/${rig.projectName}/${id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
// The board polls every five seconds (src/components/Board.tsx).
const ONE_POLL_MS = 6500;

try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const dialogs = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  let patches = [];
  page.on('response', r => { if (r.request().method() === 'PATCH') patches.push(r.status()); });
  const panel = page.locator('[data-fidelity="panel"]');
  const editor = page.locator('.html-editor');
  const conflict = page.locator('[data-fidelity="panel-banner-conflict"]');
  const external = page.locator('[data-fidelity="pending-update"]');
  const cardEl = (title) => page.locator('[data-fidelity="card"]').filter({ hasText: title });

  async function typeText(name, text) {
    patches = [];
    await page.goto(rig.url, { waitUntil: 'domcontentloaded' });
    await cardEl(name).first().waitFor({ timeout: 15000 });
    await cardEl(name).first().click();
    await panel.waitFor({ timeout: 10000 });
    truthy(await until(async () => (await rig.locks()).locks.some(l => l.cardId === ID[name]), 5000), `${name}: the panel holds the card's lock`);
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(text);
  }
  const save = () => page.keyboard.press('ControlOrMeta+Enter');
  const closed = () => panel.waitFor({ state: 'detached', timeout: 10000 });
  const noBanners = async (step) => eq([await conflict.count(), await external.count()], [0, 0], `${step}: no banner`);

  await typeText('Alfa', 'My text G1');
  eq((await agentPatch(ID.Neighbour, { prependBody: 'The agent G1' })).status, 200, 'G1: the agent\'s write to the neighbouring card goes through');
  await save();
  await closed();
  eq(patches, [409, 200], 'G1: the save got a 409 and a retry landed');
  truthy(cardOnDisk(ID.Alfa).includes('My text G1'), 'G1: the user\'s text is in the file');
  truthy(cardOnDisk(ID.Neighbour).includes('The agent G1'), 'G1: the agent\'s text on the neighbouring card is still there');
  await noBanners('G1');

  await typeText('Bravo', 'My text G2');
  eq((await agentPatch(ID.Neighbour, { prependBody: 'The agent G2' })).status, 200, 'G2: the agent\'s write to the neighbouring card goes through');
  await sleep(ONE_POLL_MS);
  await noBanners('G2 after the poll');
  eq((await editor.innerText()).trim(), 'My text G2', 'G2: the unsaved text is still there after the poll');
  await save();
  await closed();
  eq(patches, [200], 'G2: the poll gave a fresh mtime, so the save lands at once');
  truthy(cardOnDisk(ID.Bravo).includes('My text G2') && cardOnDisk(ID.Neighbour).includes('The agent G2'), 'G2: both texts are in the file');
  await noBanners('G2');
  ok('G: an agent on the neighbouring card does not disturb the panel');

  // K: a comment on the open, locked card
  for (const [step, name, viaPoll] of [['K1', 'Echo', false], ['K2', 'Foxtrot', true]] as const) {
    await typeText(name, `My text ${step}`);
    eq((await agentPatch(ID[name], { size: 'L' })).status, 423, `${step}: CONTROL the card is locked for every other change`);
    eq((await agentPatch(ID[name], { comment: `Status ${step}` })).status, 200, `${step}: the agent's comment does not need the lock`);
    eq((await agentPatch(ID.Neighbour, { prependBody: `The agent ${step}` })).status, 200, `${step}: the agent's write to the neighbouring card`);
    if (viaPoll) {
      await sleep(ONE_POLL_MS);
      await noBanners(`${step} after the poll`);
      eq((await editor.innerText()).trim(), `My text ${step}`, `${step}: the unsaved text is still there after the poll`);
    }
    await save();
    await closed();
    eq(patches, viaPoll ? [200] : [409, 200], `${step}: the save lands${viaPoll ? ' at once' : ' on the retry'}`);
    const lines = cardOnDisk(ID[name]).split('\n');
    eq([lines[1], /^> - \*\*\d{4}-\d\d-\d\d \d\d:\d\d code:\*\* Status K\d$/.test(lines[5])], [`My text ${step}`, true], `${step}: the user's text and the agent's comment are on separate lines in the card`);
    truthy(cardOnDisk(ID.Neighbour).includes(`The agent ${step}`), `${step}: the agent's text on the neighbouring card is still there`);
    await noBanners(step);
  }
  ok('K: a comment on the open card does not disturb the panel');

  const writeInFile = (from, to) => { truthy(disk().includes(from), `the fixture has "${from}"`); writeFileSync(rig.planPath, disk().replace(from, to), 'utf8'); };
  await typeText('Charlie', 'My text V1');
  writeInFile('Text Charlie.', 'The other one\'s text V1');
  await save();
  await conflict.waitFor({ timeout: 10000 });
  eq(patches, [409], 'V1: no second PATCH is sent when the same field was changed');
  truthy(cardOnDisk(ID.Charlie).includes('The other one\'s text V1'), 'V1: the other text is not overwritten');
  eq((await editor.innerText()).trim(), 'My text V1', 'V1: the user\'s text is still in the panel');

  await typeText('Delta', 'My text V2');
  writeInFile('Text Delta.', 'The other one\'s text V2');
  await conflict.waitFor({ timeout: ONE_POLL_MS + 5000 });
  eq([await external.count(), patches], [0, []], 'V2: no line about an external change, and nothing has been sent');
  eq((await page.locator('[data-testid="panel-banner-theirs"]').innerText()).trim(), 'The other one\'s text V2', 'V2: the banner shows the other text');
  eq((await editor.innerText()).trim(), 'My text V2', 'V2: the user\'s text is still in the panel');
  truthy(cardOnDisk(ID.Delta).includes('The other one\'s text V2'), 'V2: the other text is not overwritten');
  ok('V: a real conflict is still shown');
  eq(dialogs, [], 'no dialogs in G1-V2');
} catch (e) {
  truthy(false, `unexpected error: ${e.stack || e}`);
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

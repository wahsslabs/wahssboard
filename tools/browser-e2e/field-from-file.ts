// A card's fields change in the file while the panel is open: an edit by hand, git, or an agent
// that wrote before the lock was taken.
//
// The form is compared with the card it was last loaded with (the base), not with the new one:
//   - a field the user has not touched follows the file
//   - a field the user has changed is kept, and only that field is sent on save
//   - a field both sides have changed is a conflict, and it is shown
// Compared with the new card instead, the next save would write the form's old values over the
// file's change without a conflict.
//
// Per field, title and description by default, all of them with WAHSS_E2E_FIELDS=all. They all
// go through src/lib/cardEdits.ts.
//   O   untouched panel: the file's value shows in the form, and Save writes nothing
//   D   another field changed first: it is kept, and after the save the file has both values
// And also:
//   S   saved before the poll has seen the change: both values are in the file
//   K   the same field changed on both sides: the conflict banner, and the file is not
//       overwritten
//   L1  an agent holds the lock when the card is opened, changes the description and releases
//       the lock. Only the title is then changed here and saved: the agent's text is still
//       there
//   L2  the same, with a write to the neighbouring card before the save
//   C   the panel's lock is gone (the browser slept, the server restarted) and `wahss edit`
//       writes the description, with --body and --prepend-body, both when the poll comes first
//       and when the title is changed right away
//
// A save against a changed file gets a 409. The file is then read again, and the save is sent
// again without a banner unless someone else changed the same fields.
//
// The panel has no control for size, so only the file is checked there. WAHSS_E2E_WIDTH=390
// runs the test at phone width with a touch screen.

import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, ok, finish, sleep, until, REPO } from './rig.ts';

type Field = { from: string; to: string; read: null | (() => Promise<string>); expected: string };

// WAHSS_E2E_FIELDS=all runs O and D for every field, WAHSS_E2E_FIELDS=priority,type for a
// selection.
const ALL_FIELDS = ['title', 'description', 'priority', 'type', 'assigned', 'planned', 'size'];
const SELECTION = process.env.WAHSS_E2E_FIELDS || 'title,description';
const FIELD_NAMES = SELECTION === 'all' ? ALL_FIELDS : ALL_FIELDS.filter(f => SELECTION.split(',').includes(f));
const CARDS = [...FIELD_NAMES.flatMap(f => [`${f}-O`, `${f}-D`]), 'priority-S', 'priority-K', 'agent-L1', 'agent-L2', 'cli-A', 'cli-B', 'cli-C', 'cli-D', 'neighbour'];
const ID: Record<string, string> = Object.fromEntries(CARDS.map(n => [n, randomUUID()]));
const PLAN_START = [
  '# E2E-Field – Plan', '', '## Backlog', '',
  ...CARDS.flatMap(n => [
    `### Card-${n}`, `Text ${n}.`, '- **Value:** medium', '- **Size:** M', '- **Type:** task',
    '- **Assigned:** code', '- **Added:** 2026-08-01', '- **Planned:** 2026-09-01', `- **Id:** ${ID[n]}`, '',
  ]),
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n');

const rig = await startRig({ prefix: 'field-from-file', projectName: 'E2EFields', planText: PLAN_START });
const chromium = await loadChromium();
let browser = null;
const disk = () => readFileSync(rig.planPath, 'utf8');
const cardOnDisk = (name: string) => disk().split(/^(?=### |## )/m).find(b => b.includes(ID[name])) || '';
// A change straight in the file, only within the card's own block.
function changeInFile(name: string, from: string, to: string) {
  const block = cardOnDisk(name);
  truthy(block.includes(from), `${name}: the fixture has "${from}"`);
  writeFileSync(rig.planPath, disk().replace(block, block.replace(from, to)), 'utf8');
}
// The board polls every five seconds (src/components/Board.tsx).
const ONE_POLL_MS = 6500;

try {
  browser = await chromium.launch();
  const WIDTH = Number(process.env.WAHSS_E2E_WIDTH || 1400);
  const page = await (await browser.newContext(WIDTH < 640 ? { viewport: { width: WIDTH, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: WIDTH, height: 900 } })).newPage();
  const dialogs: string[] = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  // Every PATCH: its status and the fields in the body (except mtime).
  let patches: { status: number; fields: string[] }[] = [];
  page.on('response', r => {
    if (r.request().method() !== 'PATCH') return;
    let fields: string[] = [];
    try { fields = Object.keys(JSON.parse(r.request().postData() || '{}')).filter(k => k !== 'mtime').sort(); } catch { /* no body */ }
    patches.push({ status: r.status(), fields });
    if (r.status() >= 400) r.text().then(text => console.log(`     (PATCH ${r.status()}, lock header ${r.request().headers()['x-wahss-lock-id'] || 'missing'}: ${text.slice(0, 200)})`), () => {});
  });
  const panel = page.locator('[data-fidelity="panel"]');
  const editor = page.locator('.html-editor');
  const title = panel.locator('[data-fidelity="panel-field-input"]').first();
  const select = (n: number) => panel.locator('select').nth(n);
  const conflict = page.locator('[data-fidelity="panel-banner-conflict"]');
  const external = page.locator('[data-fidelity="pending-update"]');
  const cardEl = (text: string) => page.locator('[data-fidelity="card"]').filter({ hasText: text });

  const fields = (name: string): Record<string, Field> => ({
    title: { from: `### Card-${name}`, to: `### The file title ${name}`, read: () => title.inputValue(), expected: `The file title ${name}` },
    description: { from: `Text ${name}.`, to: `The file text ${name}.`, read: async () => (await editor.innerText()).trim(), expected: `The file text ${name}.` },
    priority: { from: '- **Value:** medium', to: '- **Value:** low', read: () => select(0).inputValue(), expected: 'low' },
    type: { from: '- **Type:** task', to: '- **Type:** bug', read: () => select(1).inputValue(), expected: 'bug' },
    assigned: { from: '- **Assigned:** code', to: '- **Assigned:** chat', read: () => select(2).inputValue(), expected: 'chat' },
    planned: { from: '- **Planned:** 2026-09-01', to: '- **Planned:** 2026-10-15', read: () => panel.locator('#planned-date').inputValue(), expected: '2026-10-15' },
    size: { from: '- **Size:** M', to: '- **Size:** L', read: null, expected: '' },
  });
  // The user's own field in D: the title, unless the title is what the file changes.
  const ownField = (f: string, name: string) => (f === 'title'
    ? { field: 'priority', act: () => select(0).selectOption('high'), onDisk: '- **Value:** high', read: () => select(0).inputValue(), value: 'high' }
    : { field: 'title', act: () => title.fill(`My title ${name}`), onDisk: `### My title ${name}`, read: () => title.inputValue(), value: `My title ${name}` });

  async function open(name: string) {
    patches = [];
    await page.goto(rig.url, { waitUntil: 'domcontentloaded' });
    await cardEl(`Card-${name}`).first().waitFor({ timeout: 15000 });
    await cardEl(`Card-${name}`).first().click();
    await panel.waitFor({ timeout: 10000 });
    truthy(await until(async () => (await rig.locks()).locks.some((l: any) => l.cardId === ID[name]), 5000), `${name}: the panel holds the card's lock`);
  }
  const save = () => page.keyboard.press('ControlOrMeta+Enter');
  const closed = () => panel.waitFor({ state: 'detached', timeout: 10000 }).then(() => true, () => false);
  const banners = async () => [await conflict.count(), await external.count()];
  // Saves, and picks "Keep mine" if the save gives the conflict banner. Tells whether it came.
  async function saveAndResolve() {
    await save();
    let banner = false;
    await until(async () => { banner = (await conflict.count()) === 1; return banner || (await panel.count()) === 0; }, 8000);
    if (banner) await conflict.getByRole('button', { name: /Behåll min/ }).click();
    return banner;
  }

  for (const f of FIELD_NAMES) {
    {
      const name = `${f}-O`;
      const x = fields(name)[f];
      await open(name);
      changeInFile(name, x.from, x.to);
      if (x.read) truthy(await until(async () => (await x.read!()) === x.expected, ONE_POLL_MS + 5000), `O ${f}: the form shows the file's value`);
      else await sleep(ONE_POLL_MS);
      eq(await banners(), [0, 0], `O ${f}: no banner`);
      const before = disk();
      await title.click();
      await save();
      truthy(await closed(), `O ${f}: the panel closes`);
      await sleep(600);
      eq(patches, [], `O ${f}: an untouched panel writes nothing`);
      eq(disk(), before, `O ${f}: the file is untouched, its value is still there`);
      truthy(cardOnDisk(name).includes(x.to), `O ${f}: the file's value is in the card`);
    }
    {
      const name = `${f}-D`;
      const x = fields(name)[f];
      const e = ownField(f, name);
      await open(name);
      await e.act();
      changeInFile(name, x.from, x.to);
      await sleep(ONE_POLL_MS);
      eq(await e.read(), e.value, `D ${f}: the user's own field is kept`);
      await title.click();
      eq(await saveAndResolve(), false, `D ${f}: different fields are no conflict, so no banner`);
      truthy(await closed(), `D ${f}: the panel closes`);
      truthy(await until(() => cardOnDisk(name).includes(e.onDisk), 5000), `D ${f}: the user's own value is in the file`);
      truthy(cardOnDisk(name).includes(x.to), `D ${f}: the file's value is not overwritten`);
    }
  }
  ok('O and D: untouched fields follow the file, and a save does not write over it');

  {
    const name = 'priority-S';
    await open(name);
    await title.fill('My title S');
    changeInFile(name, '- **Planned:** 2026-09-01', '- **Planned:** 2026-10-15');
    eq(await saveAndResolve(), false, 'S: different fields are no conflict, so no banner');
    truthy(await closed(), 'S: the panel closes');
    truthy(await until(() => cardOnDisk(name).includes('### My title S'), 5000), 'S: the user\'s own value is in the file');
    truthy(cardOnDisk(name).includes('- **Planned:** 2026-10-15'), 'S: the file\'s value is not overwritten');
  }
  {
    const name = 'priority-K';
    await open(name);
    await select(0).selectOption('high');
    changeInFile(name, '- **Value:** medium', '- **Value:** low');
    await title.click();
    await save();
    truthy(await conflict.waitFor({ timeout: 10000 }).then(() => true, () => false), 'K: the conflict banner shows');
    eq((await page.locator('[data-fidelity="panel-banner-conflict-fields"]').innerText()).trim(), 'Ändrat på båda sidor: Värde', 'K: the banner says which field it is about');
    eq(patches.map(p => p.status), [409], 'K: no second PATCH when the same field was changed');
    truthy(cardOnDisk(name).includes('- **Value:** low'), 'K: the file\'s value is not overwritten');
    eq(await select(0).inputValue(), 'high', 'K: the user\'s own value is still in the panel');
  }
  ok('S and K: different fields do not overwrite each other, the same field is a conflict');

  // L: an agent held the lock and changed the description
  const H = { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' };
  for (const [name, neighbour] of [['agent-L1', false], ['agent-L2', true]] as const) {
    const lock = await (await fetch(`${rig.url}/api/lock`, { method: 'POST', headers: H, body: JSON.stringify({ project: rig.projectName, cardId: ID[name], locker: 'cli', reason: 'working', ttlSeconds: 90 }) })).json();
    const lockId = lock.lockId || lock.lock?.lockId;
    truthy(Boolean(lockId), `${name}: the agent holds the card's lock`);
    patches = [];
    await page.goto(rig.url, { waitUntil: 'domcontentloaded' });
    await cardEl(`Card-${name}`).first().waitFor({ timeout: 15000 });
    await cardEl(`Card-${name}`).first().click({ force: true });
    await panel.waitFor({ timeout: 10000 });
    await sleep(700);
    const r = await fetch(`${rig.url}/api/cards/${rig.projectName}/${ID[name]}`, { method: 'PATCH', headers: { ...H, 'X-Wahss-Lock-Id': lockId }, body: JSON.stringify({ description: `The agent new text ${name}` }) });
    eq(r.status, 200, `${name}: the agent's write goes through`);
    await fetch(`${rig.url}/api/lock/${lockId}`, { method: 'DELETE' });
    truthy(await until(async () => (await editor.innerText()).trim() === `The agent new text ${name}`, ONE_POLL_MS + 5000), `${name}: the form shows the agent's text`);
    await title.fill(`My title ${name}`);
    if (neighbour) eq((await fetch(`${rig.url}/api/cards/${rig.projectName}/${ID.neighbour}`, { method: 'PATCH', headers: H, body: JSON.stringify({ prependBody: 'The agent on the neighbour card' }) })).status, 200, `${name}: the write to the neighbouring card goes through`);
    const banner = await saveAndResolve();
    truthy(await until(() => cardOnDisk(name).includes(`### My title ${name}`), 8000), `${name}: the title is in the file`);
    truthy(cardOnDisk(name).includes(`The agent new text ${name}`), `${name}: the agent's text is not overwritten`);
    await sleep(500);
    eq(patches.filter(p => p.status === 200).map(p => p.fields), [['title']], `${name}: only the title was sent`);
    eq(banner, false, `${name}: no conflict banner, the agent wrote ${neighbour ? 'to another card' : 'another field, and the poll came first'}`);
  }
  ok('L: an agent\'s text taken in under an open panel is not overwritten');

  // C: the lock is gone and `wahss edit` writes
  const wahss = (args: string[]) => spawnSync('node', [`${REPO}/bin/wahss.ts`, ...args, '--project', rig.projectName], {
    encoding: 'utf8', env: { ...process.env, WAHSS_URL: rig.url, WAHSS_STATE_DIR: `${rig.dir}/cli` },
  });
  for (const [name, flag, pollFirst] of [['cli-A', '--body', true], ['cli-B', '--body', false], ['cli-C', '--prepend-body', true], ['cli-D', '--prepend-body', false]] as const) {
    await open(name);
    const lock = (await rig.locks()).locks.find((l: any) => l.cardId === ID[name]);
    await fetch(`${rig.url}/api/lock/${lock.lockId}`, { method: 'DELETE' });
    const text = `The agent text ${name}`;
    const r = wahss(['edit', ID[name], flag, text]);
    eq(r.status, 0, `${name}: wahss edit ${flag} goes through when the lock is gone`);
    truthy(cardOnDisk(name).includes(text), `${name}: the agent's text is in the file`);
    if (pollFirst) truthy(await until(async () => (await editor.innerText()).includes(text), ONE_POLL_MS + 5000), `${name}: the form shows the agent's text`);
    await title.fill(`My title ${name}`);
    const banner = await saveAndResolve();
    truthy(await until(() => cardOnDisk(name).includes(`### My title ${name}`), 8000), `${name}: the title is in the file`);
    truthy(cardOnDisk(name).includes(text), `${name}: the agent's text is not overwritten`);
    await sleep(500);
    eq(patches.filter(p => p.status === 200).map(p => p.fields), [['title']], `${name}: only the title was sent`);
    eq(banner, false, `${name}: the agent changed another field, so no conflict banner`);
  }
  ok('C: wahss edit under an open panel without a lock is not overwritten');
  eq(dialogs, [], 'no dialogs');
} catch (e: any) {
  truthy(false, `unexpected error: ${e.stack || e}`);
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

// Eight tabs of the board in the same browser. A browser keeps at most six connections to an
// address over HTTP/1.1, for all its tabs together, so a tab must not hold one open.
//
//   T0  the tabs of the test do share that limit, otherwise the rest measures nothing. In a
//       browser without a screen every tab counts as visible
//   T1  eight visible tabs all draw the board
//   T2  a card is saved in one tab and moved in another, and every tab shows it
//   T3  a setting changed in one tab reaches the others, and does not undo another setting
//   T4  a hidden tab does not read the settings. When it is shown it has the cards and the
//       settings of now within a second, and unsaved text is still in the panel
//   T5  a tab with the code from before asks for a stream of the settings. It gets a short
//       answer and does not ask again

/* global document */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright';
import { startRig, loadChromium, eq, truthy, finish, sleep, until } from './rig.ts';

const card = (title: string) => [`### ${title}`, 'Text.', '- **Type:** task', `- **Id:** ${randomUUID()}`, ''];
const rig = await startRig({
  prefix: 'many-tabs', projectName: 'Tabs',
  planText: ['# Tabs – Plan', '', '## Backlog', '', ...card('Card A'), ...card('Card B'), ...card('Card C'), '## Doing', '', '## Review', '', '## Done', ''].join('\n'),
});
const disk = () => readFileSync(rig.planPath, 'utf8');
const inDoing = () => disk().split('## Doing')[1].split('## Review')[0];
const chromium = await loadChromium();
const browser = await chromium.launch();
const errors: string[] = [];
const cardIn = (p: Page, title: string) => p.locator('[data-fidelity="card"]').filter({ hasText: title });
const panel = (p: Page) => p.locator('[data-fidelity="panel"]');
const title = (p: Page) => panel(p).locator('input').first();
const settings = (patch: unknown) => fetch(`${rig.url}/api/ui-state`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patch }) });

try {
  {
    // Six requests that wait in two tabs take every connection to an address, and a third tab
    // gets no answer. The address is a small server that never answers /hold. Each request has
    // an address of its own, since the browser sends equal ones one at a time.
    const small = createServer((req, res) => { if (!req.url!.startsWith('/hold')) res.end('ok'); });
    await new Promise<void>(r => { small.listen(0, '127.0.0.1', r); });
    const address = `http://127.0.0.1:${(small.address() as AddressInfo).port}`;
    const ctx = await browser.newContext(), pages = await Promise.all([1, 2, 3].map(() => ctx.newPage()));
    for (const p of pages) await p.goto(address);
    const ask = () => pages[2].evaluate(() => fetch('/quick', { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false));
    eq(await ask(), true, 'T0: an answer while no connection is held');
    for (const p of pages.slice(0, 2)) await p.evaluate(() => { for (let i = 0; i < 3; i++) void fetch(`/hold?${Math.random()}`).catch(() => {}); });
    await sleep(500);
    eq(await ask(), false, 'T0: none while two other tabs hold six connections');
    await ctx.close();
    small.closeAllConnections(); small.close();
  }

  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } }), tabs: Page[] = [], reads: number[] = [];
  let streams = 0;
  for (let i = 0; i < 8; i++) {
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(String(e)));
    p.on('dialog', d => { void d.accept(); });
    reads.push(0);
    p.on('request', r => { if (r.url().endsWith('/api/ui-state')) reads[i]++; if (r.resourceType() === 'eventsource') streams++; });
    tabs.push(p);
    await p.goto(rig.url, { waitUntil: 'commit', timeout: 8000 }).catch(() => {});
  }
  // A tab that never got its page has nothing to ask, and would wait for ever.
  const drawn = await Promise.all(tabs.map(p => cardIn(p, 'Card C').waitFor({ timeout: 10000 }).then(() => true, () => false)));
  eq(drawn, Array(8).fill(true), 'T1: every tab draws the board');
  if (drawn.includes(false)) throw new Error('the rest needs all eight tabs');
  eq([streams, await Promise.all(tabs.map(p => p.evaluate(() => document.visibilityState)))], [0, Array(8).fill('visible')], 'T1: no tab holds a stream, and all of them are visible');

  const everywhere = async (check: (p: Page) => Promise<boolean>) => until(async () => (await Promise.all(tabs.map(check))).every(Boolean), 10000);
  // Each step has a time of its own: without a free connection nothing answers.
  const step = { timeout: 5000 };
  await cardIn(tabs[7], 'Card A').click(step);
  await title(tabs[7]).fill('Card A, saved', step);
  await panel(tabs[7]).locator('[data-fidelity="btn-primary"]').click(step);
  truthy(await until(() => disk().includes('### Card A, saved\n'), 5000), 'T2: the eighth tab saves a card');
  truthy(await until(async () => (await panel(tabs[7]).count()) === 0, 5000), 'T2: … and the panel closes');
  await cardIn(tabs[0], 'Card B').click(step);
  await panel(tabs[0]).locator('[data-fidelity="panel-move"]').click(step);
  await tabs[0].locator('.section-move-menu [data-move-column="doing"]').click(step);
  truthy(await until(() => inDoing().includes('### Card B\n'), 5000), 'T2: the first tab moves a card');
  await tabs[0].keyboard.press('Escape');
  truthy(await everywhere(async p => (await cardIn(p, 'Card A, saved').count()) === 1), 'T2: every tab shows the saved title');

  const dark = (p: Page) => p.evaluate(() => document.documentElement.classList.contains('dark') || document.documentElement.dataset.theme === 'dark');
  eq(await dark(tabs[3]), false, 'T3: setup, the tabs are light');
  await settings({ theme: 'dark' });
  truthy(await everywhere(dark), 'T3: every tab follows a changed setting');

  // Another tab has just changed one setting when this one changes another.
  await tabs[2].locator('[data-fidelity="settings-button"]').click(step);
  await settings({ defaultAssigned: 'chat' });
  await tabs[2].locator('[data-fidelity="settings-theme"]').selectOption('light', step);
  const saved = async () => { const s = await (await fetch(`${rig.url}/api/ui-state`)).json(); return [s.theme, s.defaultAssigned]; };
  await until(async () => (await saved())[0] === 'light', 3000);
  eq(await saved(), ['light', 'chat'], 'T3: a tab saves only the setting it changed');
  await tabs[2].keyboard.press('Escape');
  await settings({ theme: 'dark' });
  truthy(await everywhere(dark), 'T3: … and follows when another tab changes it back');

  // Playwright cannot hide a tab, so the page is told that it is hidden.
  const t = tabs[5];
  const show = (state: string) => t.evaluate(s => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await cardIn(t, 'Card C').click(step);
  await title(t).fill('Card C, half written', step);
  await show('hidden');
  await sleep(500);
  const before = reads[5];
  await settings({ theme: 'light' });
  const body = await rig.board();
  const a = body.columns.flatMap((c: any) => c.cards).find((c: any) => c.title === 'Card A, saved');
  await sleep(4500);
  eq([reads[5] - before, await dark(t)], [0, true], 'T4: a hidden tab does not read the settings');
  // Written just before the tab is shown, so that no reading at an interval has it.
  const answer = await fetch(`${rig.url}/api/cards/Tabs/${a.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' }, body: JSON.stringify({ title: 'Card A, by an agent', mtime: (await rig.board()).mtime }) });
  truthy(answer.ok, `T4: setup, an agent changes a card (${answer.status})`);
  const configPath = resolve(rig.dir, 'config.json'), config = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...config, projects: [...config.projects, { ...config.projects[0], name: 'Added' }] }), 'utf8');
  await show('visible');
  truthy(await until(async () => (await cardIn(t, 'Card A, by an agent').count()) === 1 && !(await dark(t)), 1000, 50), 'T4: shown again it has the cards and the settings of now within a second');
  truthy(await until(async () => (await t.getByText('Added', { exact: true }).count()) > 0, 1000, 50), 'T4: … and a project that was added');
  eq(await title(t).inputValue(), 'Card C, half written', 'T4: … and the unsaved text');

  let asked = 0;
  t.on('request', r => { if (r.url().endsWith('/api/ui-state/stream')) asked++; });
  await t.evaluate(() => { (window as any).old = new EventSource('api/ui-state/stream'); });
  truthy(await until(() => t.evaluate(() => (window as any).old.readyState === EventSource.CLOSED), 3000), 'T5: the stream from before is closed for good');
  await sleep(5000); // the browser tries a lost stream again after a few seconds
  eq(asked, 1, 'T5: … after one request');
  eq(errors, [], 'no page errors');
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  await browser.close();
  await rig.stop();
}
process.exit(finish());

// What the board shows of the write queue.
//
// An agent can queue a write (`X-Wahss-Defer: 1`) while the project's commit hook has paused
// writing. The toolbar has one text for waiting, shared with the user's own waiting saves. The
// banner is only for queued writes that failed (the pause expired, the server restarted) or
// whose outcome is unknown.
//
//   S1  a write queued during a pause: the toolbar says so, no banner, the disk untouched. When
//       the pause ends it is written and the toolbar is empty
//   S2  the pause expires: the banner says who, what and why, and shows only the failed write
//   S3  dismissing one at a time or all, also after a reload. A dismissed one does not come
//       back when another arrives
//   S4  an unknown outcome and a restart. `unknown` cannot be provoked without killing the
//       server in the middle of a write, so these are injected into the board's reply
//   S5  375 px: the banner and the toolbar text at once, without horizontal overflow
//   S6  localStorage that throws: the banner works, and a dismissal holds until the page is
//       reloaded

/* global document, window */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, sleep, until, boxOf } from './rig.ts';

const cardLines = (name, text) => [
  `### ${name}`, text, '- **Type:** task', '- **Added:** 2026-08-01', `- **Id:** ${randomUUID()}`, '',
];
const PLAN_START = [
  '# E2E-Queue – Plan', '', 'Last updated: 2026-08-05 09:00', '', '---', '',
  '## 📋 Backlog', '',
  ...['Alfa', 'Bravo', 'Charlie'].flatMap(n => cardLines(n, `Description ${n}.`)),
  '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
].join('\n') + '\n';

const rig = await startRig({ prefix: 'queue-banner', projectName: 'E2EQueue', planText: PLAN_START });
const chromium = await loadChromium();
let browser = null;

const disk = () => readFileSync(rig.planPath, 'utf8');
const enc = encodeURIComponent;
// Queues an add as an agent. 202 means queued; anything else is a fault in the test.
async function enqueue(title, client = 'chat') {
  const r = await fetch(`${rig.url}/api/apply/${enc(rig.projectName)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Wahss-Defer': '1', 'X-Wahss-Client': client },
    body: JSON.stringify({ ops: [{ op: 'add', title }] }),
  });
  const body = await r.json();
  eq(r.status, 202, `queue "${title}": 202 (got ${r.status} ${JSON.stringify(body)})`);
  return body.queueId;
}
const queue = () => fetch(`${rig.url}/api/queue/${enc(rig.projectName)}`).then(r => r.json());
const statusOf = async (id) => (await queue()).entries?.find(e => e.queueId === id)?.status;
// Waits until the entry is `failed`. The expiry is noticed when the ticker or a write asks
// about the pause.
async function letExpire(id) {
  return until(async () => (await statusOf(id)) === 'failed', 8000, 200);
}

try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const consoleErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push(String(e)));
  const dialogs = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });

  const banner = page.locator('[data-fidelity="queue-banner"]');
  const entries = page.locator('[data-fidelity="queue-banner-item"]');
  const toolbarWait = page.locator('[data-fidelity="toolbar-pause-wait"]');
  const bannerCount = () => banner.count();
  async function load() {
    await page.goto(rig.url, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });
  }
  // The board polls every 5 s. This leaves a margin.
  const POLL = 9000;
  const waitFor = (fn, label, ms = POLL) => until(fn, ms, 150).then(v => { truthy(v, label); return v; });

  await load();
  eq(await bannerCount(), 0, 'start: no queue banner');
  eq(await toolbarWait.count(), 0, 'start: no text about waiting for the commit');

  // S1. Without `writer` in the board's reply the toolbar has no other reason to show than the
  // queue, so this checks that the queued write is enough on its own.
  const boardUrl = `**/api/board/${enc(rig.projectName)}`;
  await page.route(boardUrl, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const b = await res.json();
    delete b.writer;
    await route.fulfill({ response: res, json: b });
  });
  await load();
  await rig.pause(600);
  const kA = await enqueue('Queued A', 'chat');
  await waitFor(async () => (await toolbarWait.count()) === 1, 'S1: the toolbar says it is waiting for the commit when a write is queued');
  eq((await toolbarWait.innerText()).replace(/\s+/g, ' ').trim(), 'väntar på commit · 1 köad', 'S1: the text has the number of queued writes (1)');
  const kB = await enqueue('Queued B', 'cli');
  await waitFor(async () => /2 köade/.test(await toolbarWait.innerText().catch(() => '')), 'S1: two queued writes give two in the text');
  eq(await bannerCount(), 0, 'S1: a queued (waiting) write gives no banner');
  eq(/Queued [AB]/.test(disk()), false, 'S1: the disk is untouched during the pause');
  await rig.resume();
  await waitFor(async () => (await toolbarWait.count()) === 0, 'S1: the pause ends and the toolbar is empty');
  await waitFor(async () => (await page.locator('[data-fidelity="card"]').filter({ hasText: 'Queued A' }).count()) === 1, 'S1: the first card is on the board');
  eq([/### Queued A/.test(disk()), /### Queued B/.test(disk())], [true, true], 'S1: both are written to disk');
  eq([await statusOf(kA), await statusOf(kB)], ['written', 'written'], 'S1: the final state is written (GET /api/queue)');
  eq(await bannerCount(), 0, 'S1: written entries give no banner');
  await page.unroute(boardUrl);

  await rig.pause(1);
  const kC = await enqueue('Queued C', 'chat');
  truthy(await letExpire(kC), 'S2: the entry failed when the pause expired');
  const queue2 = await queue();
  const postC = (queue2.entries || []).find(e => e.queueId === kC);
  eq([postC?.status, postC?.error?.reason], ['failed', 'pause-expired'], 'S2: the server says failed/pause-expired');
  await waitFor(async () => (await bannerCount()) === 1, 'S2: the banner shows');
  eq(await entries.count(), 1, 'S2: only the failed one, not the two written in S1');
  const text2 = (await banner.innerText()).replace(/\s+/g, ' ');
  truthy(/Chat/.test(text2), `S2: it says who (Chat): ${text2}`);
  truthy(/Lägg till "Queued C"/.test(text2), 'S2: what (the operation and the card\'s title)');
  truthy(/Pausen gick ut innan commiten blev klar/.test(text2), 'S2: why');
  truthy(/Gör om den/.test(text2), 'S2: what the user should do');
  eq(/Queued [AB]/.test(text2), false, 'S2: the written entry is not mentioned');
  eq(/Queued C/.test(disk()), false, 'S2: the failed one was never written to disk');
  eq(await toolbarWait.count(), 0, 'S2: the toolbar is empty (nothing is waiting any longer)');
  eq(await page.locator('[data-fidelity="queue-banner-item"]').first().getAttribute('data-status'), 'failed', 'S2: the row has status failed');

  await page.locator('[data-fidelity="queue-banner-dismiss"]').first().click();
  eq(await bannerCount(), 0, 'S3: a dismissed entry takes the banner with it');
  await load();
  await sleep(1200);
  eq(await bannerCount(), 0, 'S3: the dismissed entry does not show again after a reload');
  await sleep(POLL); // and not after a poll either
  eq(await bannerCount(), 0, 'S3: nor after the poll');

  await rig.pause(1);
  const kD = await enqueue('Queued D', 'cli');
  const kE = await enqueue('Queued E', 'chat');
  truthy(await letExpire(kD) && await letExpire(kE), 'S3: both new entries failed');
  await waitFor(async () => (await entries.count()) === 2, 'S3: only the two new ones show (C is dismissed)');
  const text3 = (await banner.innerText()).replace(/\s+/g, ' ');
  truthy(/Code/.test(text3) && /Chat/.test(text3), 'S3: cli is shown as Code, chat as Chat');
  eq(/Queued C/.test(text3), false, 'S3: the dismissed C does not show');
  await page.locator('[data-fidelity="queue-banner-dismiss"]').first().click();
  eq(await entries.count(), 1, 'S3: a dismissal takes only that entry');
  await load();
  await waitFor(async () => (await entries.count()) === 1, 'S3: after a reload the one that was not dismissed still shows');
  await page.locator('[data-fidelity="queue-banner-dismiss"]').first().click();
  eq(await bannerCount(), 0, 'S3: the last one is dismissed');

  await rig.pause(1);
  const kF = await enqueue('Queued F', 'chat');
  const kG = await enqueue('Queued G', 'chat');
  truthy(await letExpire(kF) && await letExpire(kG), 'S3: F and G failed');
  await waitFor(async () => (await entries.count()) === 2, 'S3: F and G show');
  await page.locator('[data-fidelity="queue-banner-dismiss-all"]').click();
  eq(await bannerCount(), 0, 'S3: dismissing all takes every visible one');
  await load();
  await sleep(1200);
  eq(await bannerCount(), 0, 'S3: dismissing all holds after a reload');

  const alfaId = (await rig.board()).columns.flatMap(c => c.cards).find(c => c.title === 'Alfa').id;
  const injected = [
    { queueId: 'inj-unknown', status: 'unknown', writer: 'chat', finishedAt: Date.now(), ops: [{ op: 'edit', id: alfaId }],
      error: { reason: 'restart', error: 'the server restarted in the middle of the run' } },
    { queueId: 'inj-restart', status: 'failed', writer: 'code', finishedAt: Date.now(), ops: [{ op: 'archive', id: alfaId }],
      error: { reason: 'restart', error: 'the server restarted while the write was in the queue' } },
    // The server never puts a written entry in the `failed` list. The client's filter is a
    // safeguard.
    { queueId: 'inj-written', status: 'written', writer: 'chat', finishedAt: Date.now(), ops: [{ op: 'add', title: 'Already written' }] },
    { queueId: 'inj-locked', status: 'failed', writer: 'chat', finishedAt: Date.now(), ops: [{ op: 'move', id: 'stray-id-that-is-missing-0000' }],
      error: { status: 423, error: 'the card is locked by someone else' } },
  ];
  await page.route(`**/api/board/${enc(rig.projectName)}`, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const b = await res.json();
    b.queue = { queued: 0, failed: injected };
    await route.fulfill({ response: res, json: b });
  });
  await load();
  await waitFor(async () => (await entries.count()) === 3, 'S4: three of the four injected entries show (the written one is filtered out)');
  eq((await banner.innerText()).includes('Already written'), false, 'S4: an entry with status written never shows');
  const lines = await entries.allInnerTexts();
  const r1 = lines[0].replace(/\s+/g, ' '), r2 = lines[1].replace(/\s+/g, ' '), r3 = lines[2].replace(/\s+/g, ' ');
  truthy(/Chat/.test(r1) && /Ändra "Alfa"/.test(r1), `S4: the card's title is looked up on the board (${r1})`);
  truthy(/kan ha landat/.test(r1) && /Kontrollera kortet/.test(r1), 'S4: unknown says it may have landed and asks the user to check the card');
  eq(await entries.nth(0).getAttribute('data-status'), 'unknown', 'S4: the row has status unknown');
  truthy(/Code/.test(r2) && /Arkivera "Alfa"/.test(r2) && /Servern startades om medan skrivningen låg i kön/.test(r2), `S4: restart says the server was restarted (${r2})`);
  truthy(/Flytta "stray-id"/.test(r3) && /the card is locked by someone else/.test(r3), `S4: an unknown card shows the start of its id and the server's own error (${r3})`);
  await page.unroute(`**/api/board/${enc(rig.projectName)}`);
  // Dismiss the injected entries so that S5 measures its own.
  await page.locator('[data-fidelity="queue-banner-dismiss-all"]').click();

  await page.setViewportSize({ width: 375, height: 812 });
  const longTitle = 'A very long title without gaps Supercalifragilisticexpialidocious_and_even_longer_words_that_never_end_555555';
  await rig.pause(1);
  const kH = await enqueue(longTitle, 'chat');
  truthy(await letExpire(kH), 'S5: the entry with the long title failed');
  await rig.pause(600);
  await enqueue('Waiting In', 'chat');
  await load();
  await waitFor(async () => (await bannerCount()) === 1 && (await toolbarWait.count()) === 1, 'S5: the banner and the toolbar text show at once');
  eq(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, 'S5/375: no horizontal overflow of the page');
  const bb = await boxOf(banner);
  truthy(bb && bb.x >= -0.5 && bb.x + bb.width <= 375 + 0.5, `S5/375: the banner fits in the viewport (${JSON.stringify(bb)})`);
  eq(await banner.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'S5/375: the banner\'s content does not scroll sideways');
  const tb = await boxOf(toolbarWait);
  truthy(tb && tb.x + tb.width <= 375 + 0.5, `S5/375: the toolbar text fits (${JSON.stringify(tb)})`);
  eq((await toolbarWait.innerText()).replace(/\s+/g, ' ').trim(), 'väntar på commit · 1 köad', 'S5/375: the toolbar text on a phone');
  await rig.resume();
  await waitFor(async () => (await toolbarWait.count()) === 0, 'S5: the pause ends and the toolbar is empty');
  await page.setViewportSize({ width: 1400, height: 900 });

  await page.addInitScript(() => {
    const throwBlocked = () => { throw new Error('blocked'); };
    for (const m of ['getItem', 'setItem', 'removeItem']) {
      try { Storage.prototype[m] = throwBlocked; } catch { /* ignore */ }
    }
  });
  await load();
  // Without storage no earlier dismissal is known, so every failed entry (C-H) shows again.
  await waitFor(async () => (await entries.count()) === 6, 'S6: the banner shows even when localStorage throws (all six entries)');
  await page.locator('[data-fidelity="queue-banner-dismiss"]').first().click();
  eq(await entries.count(), 5, 'S6: the dismissal holds on the page even though it cannot be saved');
  await page.locator('[data-fidelity="queue-banner-dismiss-all"]').click();
  eq(await bannerCount(), 0, 'S6: dismissing all holds on the page even though it cannot be saved');
  eq(consoleErrors.filter(e => !/blocked/.test(e)).length, 0, `no console errors (except the provoked one): ${JSON.stringify(consoleErrors)}`);
  eq(dialogs, [], 'no dialogs');
} catch (e) {
  console.log('ERROR:', e);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  await rig.stop();
}
const exitCode = finish();
if (exitCode) process.exitCode = exitCode;

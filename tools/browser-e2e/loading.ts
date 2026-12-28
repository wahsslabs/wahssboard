// The grey columns and cards while a board is read.
//
//   L1  a slow first load: the page shows them before the app has started, and then the app does,
//       under its header with the name of the project, without an empty frame in between
//   L2  a change of project and a first load that take less than 350 ms never show them, and the
//       cards of the project before stay until then
//   L3  a slow change of project: the name is the new one at once, a screen reader is told once, and the
//       board is asked for once
//   L4  once shown they stay a moment, also when the board comes right after
//   L5  with reduced motion they are still, and otherwise they pulse
//   L6  an error takes their place, and Try again brings the board
//   L7  the columns in index.html are the same as in BoardPlaceholder.tsx
//   L8  a reading that is never answered does not lock the project: to choose it again reads it
//       again, and so does waiting. An old answer that comes late changes nothing
//   L9  through a proxy the answers are compressed, and the page and the board load as always
//
// On a computer in light mode and on a phone in dark mode. WAHSS_SCREENSHOTS=<folder> saves all four
// combinations.

/* global document, window, performance, getComputedStyle, requestAnimationFrame -- page.evaluate callbacks run in the browser */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BrowserContextOptions, Page } from 'playwright';
import { startRig, loadChromium, eq, truthy, finish, sleep, until, codeCopy } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const plan = (name: string) => [`# ${name} – Plan`, '', '## Backlog', '', ...[1, 2, 3].flatMap(i => [`### ${name} card ${i}`, 'Text.', '- **Type:** task', `- **Id:** ${randomUUID()}`, '']), '## Doing', '', '## Review', '', '## Done', ''].join('\n');
const code = codeCopy('loading');
const rig = await startRig({ prefix: 'loading', projectName: 'Alpha', planText: plan('Alpha'), serverPath: code.serverPath,
  extraProjects: ['Beta', 'Gamma', 'Delta'].map(name => ({ name, planText: plan(name) })) });
const browser = await (await loadChromium()).launch();
const pageErrors: string[] = [];
const card = (p: Page, title: string) => p.locator('[data-fidelity="card"]', { hasText: title }).first();
const grey = (p: Page) => p.locator('[data-fidelity="board-placeholder"]');
const loading = (name: string) => sv.board.loading.replace('{project}', name);

// Looks at every frame from before the page has any content. `shown`: the first frame with grey
// columns, `gone`: the first one with cards after that. `empty`: frames with neither, after the
// first of either. `said`: what the status region has had in it.
const WATCH = () => {
  const w = window as any;
  w.watch = () => {
    const s = w.seen = { from: performance.now(), shown: null, renamed: null, gone: null, empty: 0, said: [] as string[] };
    const name = () => document.querySelector('[data-fidelity="project-switch"], [data-fidelity="tab-active"]')?.textContent;
    const before = name();
    const look = () => {
      if (w.seen !== s) return;
      if (name() !== before) s.renamed ??= performance.now() as any;
      const page = document.getElementById('page-placeholder');
      const isGrey = !!document.querySelector('[data-fidelity="board-placeholder"]') || (!!page && getComputedStyle(page).opacity === '1');
      const cards = !!document.querySelector('[data-fidelity="card"]');
      if (isGrey) s.shown ??= performance.now() as any;
      else if (s.shown !== null && s.gone === null && cards) s.gone = performance.now() as any;
      if (!isGrey && !cards && s.shown !== null) s.empty++;
      const text = document.querySelector('[role="status"].sr-only')?.textContent;
      if (text && s.said.at(-1) !== text) s.said.push(text);
      requestAnimationFrame(look);
    };
    look();
  };
  w.watch();
};
const watch = (p: Page) => p.evaluate(() => (window as any).watch());
const seen = (p: Page): Promise<{ from: number; shown: number | null; renamed: number | null; gone: number | null; empty: number; said: string[] }> => p.evaluate(() => { const w = window as any; const s = w.seen; w.seen = null; return s; });
// The animations that never end, in the grey columns.
const pulses = (p: Page, selector: string) => p.evaluate(sel => document.querySelector(sel)!.getAnimations({ subtree: true })
  .filter(a => a.playState === 'running' && a.effect!.getComputedTiming().iterations === Infinity).length, selector);

const DESKTOP: BrowserContextOptions = { viewport: { width: 1440, height: 900 }, colorScheme: 'light' };
const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: 'dark' };

async function open(options: BrowserContextOptions) {
  const ctx = await browser.newContext(options);
  const page = await ctx.newPage();
  page.on('pageerror', e => pageErrors.push(String(e)));
  const wait = { board: 0, script: 0 };
  const asked: string[] = [];
  await page.route('**/api/board/**', async r => {
    asked.push(decodeURIComponent(new URL(r.request().url()).pathname.split('/').at(-1)!));
    if (wait.board) await sleep(wait.board);
    await r.fallback().catch(() => {});
  });
  await page.route('**/assets/index-*.js', async r => { if (wait.script) await sleep(wait.script); await r.fallback().catch(() => {}); });
  await page.addInitScript(WATCH);
  // On a phone from the menu, on a computer from the tab.
  const choose = async (name: string) => {
    if (options.hasTouch) {
      await page.locator('[data-fidelity="project-switch"]').tap();
      const row = page.locator('.pm-sheet').getByText(name, { exact: true });
      await row.waitFor();
      await sleep(400);
      await watch(page);
      await row.tap();
    } else {
      await watch(page);
      await page.locator('[data-fidelity="tab"]', { hasText: name }).first().click();
    }
  };
  return { ctx, page, wait, asked, choose };
}
type Box = { x: number; y: number; width: number; height: number } | null;
const near = (a: Box, b: Box) => !!a && !!b && (['x', 'y', 'width', 'height'] as const).every(k => Math.abs(a[k] - b[k]) <= 0.5);
const nameOn = (p: Page, phone: boolean) => p.locator(phone ? '[data-fidelity="project-switch"]' : '[data-fidelity="tab-active"]').innerText();

try {
  for (const [label, options] of [['computer', DESKTOP], ['phone', PHONE]] as const) {
    const phone = label === 'phone';
    const { ctx, page, wait, asked, choose } = await open(options);
    wait.script = 900;
    wait.board = 900;
    await page.goto(`${rig.url}/#project=Alpha`, { waitUntil: 'commit' });
    const own = page.locator('#page-placeholder');
    truthy(await until(async () => await own.evaluate(e => getComputedStyle(e).opacity) === '1' && await page.locator('#root > *').count() === 0, 5000, 20), `L1 ${label}: the page shows them before the app has started`);
    truthy(await pulses(page, '#page-placeholder') > 0, `L5 ${label}: they pulse in the page`);
    const inPage = await page.locator('#page-placeholder .ph-board').innerHTML();
    const pageColumn = await page.locator('#page-placeholder .ph-column').first().boundingBox();
    await grey(page).waitFor();
    eq(await own.count(), 0, `L1 ${label}: the app takes over from the page`);
    truthy((await nameOn(page, phone)).includes('Alpha'), `L1 ${label}: the header has the name of the project`);
    truthy(await pulses(page, '[data-fidelity="board-placeholder"]') > 0, `L5 ${label}: they pulse in the app`);
    const greyColumn = await grey(page).locator('.ph-column').first().boundingBox();
    truthy(near(pageColumn, greyColumn), `L1 ${label}: nothing moves when the app takes over`);
    const flat = (html: string) => html.replace(/\s*\n\s*/g, '');
    eq(flat(await grey(page).innerHTML()), flat(inPage), `L7 ${label}: the same columns in the page and in the app`);
    await card(page, 'Alpha card 1').waitFor();
    await until(() => page.evaluate(() => (window as any).seen.gone !== null), 5000);
    const first = await seen(page);
    eq([first.empty, await grey(page).count()], [0, 0], `L1 ${label}: from grey to grey to cards, without an empty frame`);
    // The real columns are where the grey ones were.
    truthy(near(await page.locator('[data-fidelity="column"]').first().boundingBox(), greyColumn), `L1 ${label}: nothing moves when the cards come`);
    eq(asked, ['Alpha'], `L1 ${label}: the board is asked for once`);
    eq(first.said, [loading('Alpha')], `L3 ${label}: a screen reader is told once at the first load`);

    // Longer than nothing, so that columns that come at once are seen here.
    wait.board = 220;
    await choose('Beta');
    await card(page, 'Beta card 1').waitFor();
    const quick = await seen(page);
    truthy(quick.shown === null || quick.shown - quick.from >= 345, `L2 ${label}: a quick change does not show them (${JSON.stringify(quick)})`);

    wait.board = 1500;
    asked.length = 0;
    await choose('Gamma');
    await grey(page).waitFor();
    truthy((await nameOn(page, phone)).includes('Gamma'), `L3 ${label}: the name is the new one while they are shown`);
    eq(await grey(page).getAttribute('aria-hidden'), 'true', `L3 ${label}: a screen reader does not read the columns`);
    await card(page, 'Gamma card 1').waitFor();
    await until(() => page.evaluate(() => (window as any).seen.gone !== null), 5000);
    const slow = await seen(page);
    eq([slow.empty, slow.said], [0, [loading('Gamma')]], `L3 ${label}: no empty frame, and a screen reader is told once`);
    truthy(slow.shown! - slow.renamed! >= 200, `L3 ${label}: the name is there before them (${JSON.stringify(slow)})`);
    eq(asked.filter(n => n === 'Gamma').length, 1, `L3 ${label}: the board is asked for once`);

    // The board comes right after they have been shown.
    let letGo = () => {};
    const held = new Promise<void>(r => { letGo = r; });
    await page.route('**/api/board/Delta', async r => { await held; await r.fallback().catch(() => {}); });
    wait.board = 0;
    await choose('Delta');
    await grey(page).waitFor();
    letGo();
    await card(page, 'Delta card 1').waitFor();
    await until(() => page.evaluate(() => (window as any).seen.gone !== null), 5000);
    const brief = await seen(page);
    truthy(brief.gone! - brief.shown! >= 170, `L4 ${label}: they stay for a moment (${Math.round(brief.gone! - brief.shown!)} ms)`);
    await ctx.close();
  }

  {
    const { ctx, page } = await open(DESKTOP);
    await page.goto(`${rig.url}/#project=Alpha`);
    await card(page, 'Alpha card 1').waitFor();
    const first = await seen(page);
    truthy(first.shown === null || first.shown >= 345, `L2: a quick first load does not show them (${JSON.stringify(first)})`);
    await ctx.close();
  }

  {
    const { ctx, page, wait } = await open({ ...DESKTOP, reducedMotion: 'reduce' });
    wait.script = 900;
    wait.board = 900;
    await page.goto(`${rig.url}/#project=Alpha`, { waitUntil: 'commit' });
    truthy(await until(() => page.locator('#page-placeholder').evaluate(e => getComputedStyle(e).opacity === '1'), 5000, 20), 'L5: shown with reduced motion too');
    eq(await pulses(page, '#page-placeholder'), 0, 'L5: still in the page with reduced motion');
    await grey(page).waitFor();
    eq(await pulses(page, '[data-fidelity="board-placeholder"]'), 0, 'L5: still in the app with reduced motion');
    await ctx.close();
  }

  {
    const { ctx, page, choose } = await open(DESKTOP);
    await page.goto(`${rig.url}/#project=Alpha`);
    await card(page, 'Alpha card 1').waitFor();
    const fail = async (r: any) => { await sleep(2000); await r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"the disk is gone"}' }).catch(() => {}); };
    await page.route('**/api/board/Beta', fail);
    await choose('Beta');
    await grey(page).waitFor();
    const retry = page.getByRole('button', { name: sv.common.retry });
    await retry.waitFor();
    eq(await grey(page).count(), 0, 'L6: the error takes their place');
    truthy((await page.locator('main').innerText()).includes('the disk is gone'), 'L6: … and says what is wrong');
    await page.unroute('**/api/board/Beta', fail);
    await retry.click();
    truthy(await until(() => card(page, 'Beta card 1').isVisible(), 5000), 'L6: Try again brings the board');
    await ctx.close();
  }

  // There and back again before the first answer.
  {
    const { ctx, page, wait, choose } = await open(DESKTOP);
    await page.goto(`${rig.url}/#project=Alpha`);
    await card(page, 'Alpha card 1').waitFor();
    wait.board = 900;
    // `seen` counts only after the grey columns, and here the page was empty before them.
    await page.evaluate(() => {
      const w = window as any;
      w.blank = 0;
      const look = () => { if (!document.querySelector('[data-fidelity="card"], [data-fidelity="board-placeholder"]')) w.blank++; requestAnimationFrame(look); };
      look();
    });
    await choose('Beta');
    await page.locator('[data-fidelity="tab"]', { hasText: 'Alpha' }).first().click();
    await page.locator('[data-fidelity="tab"]', { hasText: 'Beta' }).first().click();
    await card(page, 'Beta card 1').waitFor();
    eq(await page.evaluate(() => (window as any).blank), 0, 'L8: the page is never empty when a project is chosen twice in a row');
    await ctx.close();
  }

  // The first reading of Beta is never answered, as when a phone changes network.
  const stuck = async () => {
    const { ctx, page, choose } = await open(DESKTOP);
    await page.goto(`${rig.url}/#project=Alpha`);
    await card(page, 'Alpha card 1').waitFor();
    const held: any[] = [];
    let count = 0;
    await page.route('**/api/board/Beta', async r => { if (count++ === 0) held.push(r); else await r.fallback().catch(() => {}); });
    await choose('Beta');
    await grey(page).waitFor();
    return { ctx, page, choose, held };
  };
  {
    const { ctx, page, choose } = await stuck();
    await choose('Alpha');
    await card(page, 'Alpha card 1').waitFor();
    await choose('Beta');
    truthy(await until(() => card(page, 'Beta card 1').isVisible(), 4000), 'L8: to choose the project again reads it again');
    await ctx.close();
  }
  {
    const { ctx, page, choose, held } = await stuck();
    truthy(await until(() => card(page, 'Beta card 1').isVisible(), 14000), 'L8: … and so does waiting');
    const old = (await (await fetch(`${rig.url}/api/board/Beta`)).text()).replaceAll('Beta card 1', 'Beta card old');
    await held[0].fulfill({ status: 200, contentType: 'application/json', body: old }).catch(() => {});
    await sleep(300);
    eq(await card(page, 'Beta card old').count(), 0, 'L8: an old answer that comes late is not shown');
    await choose('Alpha');
    await card(page, 'Alpha card 1').waitFor();
    await choose('Beta');
    truthy(await until(() => card(page, 'Beta card 1').isVisible(), 4000), 'L8: … nor kept');
    await ctx.close();
  }

  {
    const { ctx, page } = await open({ ...DESKTOP, extraHTTPHeaders: { 'X-Forwarded-For': '100.64.0.1' } });
    const encodings: Record<string, string | undefined> = {};
    page.on('response', r => { const what = /\/api\/board\//.test(r.url()) ? 'board' : /\/index-[^/]+\.(js|css)$/.exec(r.url())?.[1]; if (what) encodings[what] ??= r.headers()['content-encoding'] ?? 'none'; });
    await page.goto(`${rig.url}/#project=Alpha`);
    truthy(await until(() => card(page, 'Alpha card 1').isVisible(), 10000), 'L9: the board loads through a proxy');
    // Small answers are not compressed, and the board here is one.
    eq([encodings.js, encodings.css].every(e => e === 'br' || e === 'gzip'), true, `L9: the script and the style sheet are compressed (${JSON.stringify(encodings)})`);
    await ctx.close();
  }

  const folder = process.env.WAHSS_SCREENSHOTS;
  if (folder) {
    for (const [name, options] of [['computer', DESKTOP], ['phone', PHONE]] as const) for (const colorScheme of ['light', 'dark'] as const) {
      const { ctx, page, wait } = await open({ ...options, colorScheme, reducedMotion: 'reduce' });
      wait.script = 3000;
      wait.board = 3000;
      await page.goto(`${rig.url}/#project=Alpha`, { waitUntil: 'commit' });
      await until(() => page.locator('#page-placeholder').evaluate(e => getComputedStyle(e).opacity === '1'), 5000, 20);
      // Not page.screenshot(): it waits for the script.
      const { data } = await (await ctx.newCDPSession(page)).send('Page.captureScreenshot');
      writeFileSync(resolve(folder, `${name}-${colorScheme}-1-page.png`), data, 'base64');
      await grey(page).waitFor();
      await page.screenshot({ path: resolve(folder, `${name}-${colorScheme}-2-app.png`) });
      await card(page, 'Alpha card 1').waitFor();
      await page.screenshot({ path: resolve(folder, `${name}-${colorScheme}-3-board.png`) });
      await ctx.close();
    }
  }
  eq(pageErrors, [], 'no errors in the page');
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  await browser.close();
  await rig.stop();
  code.remove();
}
process.exit(finish());

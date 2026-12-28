// The interface's language. The texts are compared with the language files, so no wording is
// repeated here.
//
//   L1  an English browser gives English, and the setting is on System
//   L2  Swedish chosen in Settings: the texts change without a reload, and the choice is saved
//       on the server
//   L3  after a reload <html lang> is sv before the app has started
//   L4  a new device with an English browser and no cache gets the server's choice, and never
//       draws an English text on the way
//   L5  back to System: English again on both devices
//   L6  a Swedish browser without a choice gives Swedish
//   L7  ui-state never answers: the board is drawn anyway in the browser's language, and a late
//       answer changes it
//   L8  a card's warning, an error from the server in the panel and an unreadable PLAN.md are
//       shown in Swedish, although the server only sends a code
//   L9  the Swedish texts are fetched first when they are used, and until they are here nothing
//       is drawn: no English on the way
//   L10 the file cannot be fetched: the board is in English, and a change of language leaves
//       the old one

/* global document, window */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, until } from './rig.ts';
import en from '../../src/i18n/en.json' with { type: 'json' };
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const PLAN = [
  '# E2E-Language – Plan', '', '---', '',
  '## Backlog', '',
  '### Alfa', 'Description.', '- **Typ:** task', '- **Tillagd:** 2026-08-01', `- **Id:** ${randomUUID()}`, '',
  '### Beta', 'Text.', '- **Size:** XXL', `- **Id:** ${randomUUID()}`, '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

const PROJECT = 'E2ELanguage';
const rig = await startRig({ prefix: 'language', projectName: PROJECT, planText: PLAN });
const chromium = await loadChromium();
let browser = null;

const uiStatePath = resolve(rig.dir, 'logs', 'ui-state.json');
const uiState = () => (existsSync(uiStatePath) ? JSON.parse(readFileSync(uiStatePath, 'utf8')) : {});
const lang = page => page.evaluate(() => document.documentElement.lang);
const button = page => page.locator('[data-fidelity="settings-button"]').getAttribute('aria-label');
const ready = page => page.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
async function openMenu(page) {
  if (await page.locator('[data-fidelity="settings-menu"]').count() === 0) {
    await page.locator('[data-fidelity="settings-button"]').click();
  }
  await page.locator('[data-fidelity="settings-menu"]').waitFor({ state: 'visible', timeout: 5000 });
}
const languageList = page => page.locator('[data-fidelity="settings-language"]');

try {
  browser = await chromium.launch();
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(`${rig.url}/#project=${PROJECT}`);
  await ready(page);

  eq(await lang(page), 'en', 'L1: <html lang> follows the English browser');
  eq(await button(page), en.settings.title, 'L1: Settings has its English name');
  eq(await page.locator('[data-fidelity="archive-open"]').innerText(), en.toolbar.archive, 'L1: the toolbar is in English');
  await openMenu(page);
  eq(await languageList(page).inputValue(), 'system', 'L1: the language setting is on System');
  eq(await languageList(page).locator('option').allInnerTexts(), Object.values(en.language), 'L1: the choices in the list');

  await languageList(page).selectOption('sv');
  truthy(await until(async () => (await button(page)) === sv.settings.title, 3000), 'L2: the texts change at once');
  eq(await lang(page), 'sv', 'L2: <html lang> changes too');
  eq(await page.locator('[data-fidelity="archive-open"]').innerText(), sv.toolbar.archive, 'L2: the toolbar is in Swedish');
  truthy(await until(() => uiState().language === 'sv', 5000), 'L2: the choice is written to the server\'s ui-state.json');

  // L3. The bundle is held back, so what is measured is the page before the app starts.
  let release;
  const gate = new Promise(r => { release = r; });
  await page.route('**/assets/*.js', async route => { await gate; return route.fallback(); });
  await page.reload({ waitUntil: 'commit' });
  await page.waitForFunction(() => !!document.querySelector('#root'), null, { timeout: 5000 });
  eq(await page.evaluate(() => [document.documentElement.lang, document.querySelector('#root').childElementCount]), ['sv', 0],
    'L3: after a reload <html lang> is sv before the app starts');
  release();
  await ready(page);
  await page.unroute('**/assets/*.js');
  eq(await button(page), sv.settings.title, 'L3: the texts are in Swedish after the reload');

  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const page2 = await ctx2.newPage();
  page2.on('pageerror', e => errors.push(String(e)));
  // Hold the ui-state answer for a while, so an app that draws before it is caught. An observer
  // collects every text that is ever in the DOM.
  await page2.addInitScript(() => {
    const seen: string[] = [];
    (window as any).__seen = seen;
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('[aria-label]')) seen.push(el.getAttribute('aria-label')!);
    }).observe(document, { childList: true, subtree: true, attributes: true });
  });
  await page2.route('**/api/ui-state', async route => { await new Promise(r => setTimeout(r, 1000)); return route.fallback(); });
  await page2.goto(`${rig.url}/#project=${PROJECT}`);
  await ready(page2);
  truthy(await until(async () => (await button(page2)) === sv.settings.title, 5000), 'L4: a new English device shows the server\'s choice, Swedish');
  const seenTexts = await page2.evaluate(() => (window as any).__seen as string[]);
  truthy(seenTexts.includes(sv.settings.title), 'L4 control: the observer sees the button\'s text');
  eq(seenTexts.includes(en.settings.title), false, 'L4: English was never drawn on the way');

  await openMenu(page);
  await languageList(page).selectOption('system');
  truthy(await until(async () => (await button(page)) === en.settings.title, 3000), 'L5: System gives English again');
  truthy(await until(async () => (await button(page2)) === en.settings.title, 5000), 'L5: ...also live on the other device');
  truthy(await until(() => uiState().language === 'system', 5000), 'L5: System is saved on the server');
  await ctx2.close();
  await ctx.close();

  const ctx3 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page3 = await ctx3.newPage();
  page3.on('pageerror', e => errors.push(String(e)));
  await page3.goto(`${rig.url}/#project=${PROJECT}`);
  await ready(page3);
  eq([await lang(page3), await button(page3)], ['sv', sv.settings.title], 'L6: a Swedish browser without a choice gives Swedish');
  await ctx3.close();

  const put = await fetch(`${rig.url}/api/ui-state`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ patch: { language: 'sv' } }),
  });
  truthy(put.ok, 'L7: the server\'s choice is set to Swedish');
  const ctx4 = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const page4 = await ctx4.newPage();
  page4.on('pageerror', e => errors.push(String(e)));
  // Hold both the fetch and the stream until the test releases them.
  let sendAnswer;
  const held = new Promise(r => { sendAnswer = r; });
  await page4.route('**/api/ui-state**', async route => { await held; return route.fallback(); });
  await page4.goto(`${rig.url}/#project=${PROJECT}`);
  const drawn = async (text) => (await page4.locator('[data-fidelity="settings-button"]').count()) === 1 && (await button(page4)) === text;
  truthy(await until(() => drawn(en.settings.title), 6000), 'L7: without an answer from ui-state the board is drawn in the browser\'s language');
  eq(await lang(page4), 'en', 'L7: <html lang> follows the browser while the answer is delayed');
  sendAnswer();
  truthy(await until(() => drawn(sv.settings.title), 6000), 'L7: a late answer changes the language');

  const fill = (text: string, params: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, k) => params[k]);
  const beta = page4.locator('[data-fidelity="card"]').filter({ hasText: 'Beta' });
  const warning = fill(sv.serverText['warn-size'], { value: 'XXL', allowed: 'XS, S, M, L, XL' });
  truthy((await beta.innerText()).includes(warning), `L8: the card's warning in Swedish (${await beta.innerText()})`);
  // The server refuses a title with a tag, and the panel shows the error.
  await beta.click();
  await page4.locator('[data-fidelity="panel"]').waitFor({ state: 'visible', timeout: 10000 });
  await page4.locator('[data-fidelity="panel"] input').first().fill('Beta <b>bold</b>');
  await page4.keyboard.press('ControlOrMeta+Enter');
  const titleError = fill(sv.serverText['title-html'], { tags: '<b>' });
  truthy(await until(async () => (await page4.locator('body').innerText()).includes(titleError), 8000), 'L8: the server\'s error in the panel in Swedish');
  await page4.reload();
  await ready(page4);
  writeFileSync(rig.planPath, readFileSync(rig.planPath, 'utf8').replace('## Doing', '## Backlog\n\n## Doing'), 'utf8');
  const beginning = sv.serverText['plan-column-twice'].split('{first}')[0];
  const end = sv.serverText['plan-column-twice'].split('). ')[1];
  truthy(await until(async () => { const b = await page4.locator('body').innerText(); return b.includes(beginning) && b.includes(end); }, 15000), 'L8: an unreadable PLAN.md in Swedish');
  await ctx4.close();

  writeFileSync(rig.planPath, PLAN, 'utf8');

  // From here the server never answers with a choice: each device has its own in the cache.
  const languageFile = /\/assets\/sv-[^/]+\.js$/;
  const device = async (cached: string, onFile: (route: any) => Promise<unknown>) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
    const p = await context.newPage();
    p.on('pageerror', e => errors.push(String(e)));
    const fetched: string[] = [];
    p.on('request', r => { if (languageFile.test(r.url())) fetched.push(r.url()); });
    await p.route(languageFile, onFile);
    await p.route('**/api/ui-state**', route => route.abort());
    await p.addInitScript(c => {
      if (!localStorage.getItem('wahss.language')) localStorage.setItem('wahss.language', c);
      const seen: string[] = [];
      (window as any).__seen = seen;
      new MutationObserver(() => {
        for (const el of document.querySelectorAll('[aria-label]')) seen.push(el.getAttribute('aria-label')!);
      }).observe(document, { childList: true, subtree: true, attributes: true });
    }, cached);
    await p.goto(`${rig.url}/#project=${PROJECT}`);
    return { context, p, fetched };
  };
  let letGo;
  const waiting = new Promise(r => { letGo = r; });
  const slow = await device('sv', async route => { await waiting; return route.fallback(); });
  truthy(await until(() => slow.fetched.length === 1, 10000), 'L9: a device in Swedish fetches the Swedish texts');
  await slow.p.waitForTimeout(700);
  eq(await slow.p.evaluate(() => [document.documentElement.lang, document.querySelector('#root').childElementCount]), ['sv', 0], 'L9: nothing is drawn while they are on their way');
  letGo();
  await ready(slow.p);
  const seenSlow = await slow.p.evaluate(() => (window as any).__seen as string[]);
  eq([seenSlow.includes(sv.settings.title), seenSlow.includes(en.settings.title)], [true, false], 'L9: the first text is Swedish, and English was never drawn');
  await slow.context.close();

  const broken = await device('en', route => route.abort());
  await ready(broken.p);
  eq(broken.fetched, [], 'L9: a device in English fetches no other texts');
  await openMenu(broken.p);
  await languageList(broken.p).selectOption('sv');
  truthy(await until(() => broken.fetched.length > 0, 5000), 'L10 control: the choice fetches the file, and the fetch fails');
  await broken.p.waitForTimeout(300);
  eq([await button(broken.p), await lang(broken.p), await languageList(broken.p).inputValue()], [en.settings.title, 'en', 'sv'], 'L10: the board stays in English, and the choice is kept');
  await broken.p.reload();
  await ready(broken.p);
  eq([await button(broken.p), await lang(broken.p)], [en.settings.title, 'en'], 'L10: after a reload the board opens in English');
  await broken.p.unroute(languageFile);
  await broken.p.reload();
  await ready(broken.p);
  eq(await button(broken.p), sv.settings.title, 'L10: when the file can be fetched again the board is in Swedish');
  await broken.context.close();

  eq(errors, [], 'no page errors');
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

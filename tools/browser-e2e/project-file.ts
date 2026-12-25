// The project's file goes away and comes back, and text in a new card survives it.
//
//   N1  text in a new card is offered again after a change of project, only in the same
//       project, and is gone when the card is saved or the draft discarded
//   N2  the file goes away and comes back with a new card open: the board stays in the project,
//       the error page comes and goes by itself, and the text is offered
//   N3  single readings without the file change nothing, however many, also when the one
//       between them is slow. A first reading that never answers is replaced by the next
//   N4  an address with a % that encodes nothing opens a project
//   N5  a file without read permission is explained, on the board and on the page
//   N6  another error on the page no longer says that the file is missing
//   N10 a reading that was on its way when something was saved does not bring the old text back
//   N7  the project menu on a phone takes the focus, keeps Tab and gives the focus back
//   N9  a new card waits for a commit and the panel is closed: the text is not offered while it
//       waits or when it has landed, but it is if the write fails
//   N8  looks: the space between two unsaved texts, their message, the count in the move menu,
//       the retry button, and the icons

/* global document, getComputedStyle, Image, MutationObserver, localStorage, window */
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startRig, loadChromium, eq, truthy, finish, sleep, until } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const plan = (name: string) => [`# ${name} – Plan`, '', '## Backlog', '', '### Sommar', `- **Id:** ${randomUUID()}`, '',
  `### ${name} one`, 'Description.', '- **Type:** task', `- **Id:** ${randomUUID()}`, '',
  '## Doing', '', '## Review', '', '## Done', ''].join('\n');
const rig = await startRig({ prefix: 'project-file', projectName: 'Photobook', planText: plan('Photobook'), extraProjects: [{ name: 'Stories', planText: plan('Stories') }] });
const away = () => renameSync(rig.planPath, `${rig.planPath}.away`), back = () => renameSync(`${rig.planPath}.away`, rig.planPath);
const disk = () => readFileSync(rig.planPath, 'utf8');
const chromium = await loadChromium();
let browser = null;
const pageErrors: string[] = [];

try {
  browser = await chromium.launch();
  // The board is read every 5 s and the project list every 30 s. Here both go faster.
  const open = async (options = {}, hash = '#project=Photobook') => {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, ...options });
    const page = await ctx.newPage();
    page.on('pageerror', e => pageErrors.push(String(e)));
    page.on('dialog', d => d.accept());
    await page.addInitScript(() => {
      const real = window.setInterval.bind(window);
      window.setInterval = ((fn, ms, ...a) => real(fn, ms === 30000 ? 300 : ms === 5000 ? 500 : ms, ...a)) as typeof window.setInterval;
    });
    await page.goto(`${rig.url}/${hash}`);
    return { ctx, page };
  };
  const cards = page => page.locator('[data-fidelity="card"]');
  const loaded = page => cards(page).first().waitFor({ timeout: 15000 });
  const panel = page => page.locator('[data-fidelity="panel"]');
  const banner = page => panel(page).locator('[data-fidelity="panel-banner-draft"]');
  const title = page => panel(page).locator('input').first();
  const newCard = async page => { await page.locator('[data-fidelity="col-action"]').first().click(); await panel(page).waitFor(); };
  const closePanel = async page => { await page.keyboard.press('Escape'); await until(async () => (await panel(page).count()) === 0, 3000); };
  const choose = async (page, name) => { if (await banner(page).count()) await banner(page).getByRole('button', { name }).click(); };
  const project = async (page, name) => {
    await page.evaluate(n => { window.location.hash = `#project=${n}`; }, name);
    truthy(await until(async () => (await page.title()).startsWith(name) && (await cards(page).filter({ hasText: `${name} one` }).count()) === 1, 8000), `setup: ${name} is open`);
  };
  const opened = async page => (await page.title()).split(' · ')[0];
  const main = page => page.locator('main').innerText();

  {
    const { ctx, page } = await open();
    await loaded(page);
    await newCard(page);
    eq(await banner(page).count(), 0, 'N1: without a draft nothing is offered');
    await title(page).fill('Order photo books');
    await project(page, 'Stories');
    await newCard(page);
    eq([await banner(page).count(), await title(page).inputValue()], [0, ''], 'N1: another project does not offer it');
    await closePanel(page);
    await project(page, 'Photobook');
    await newCard(page);
    truthy(await until(async () => (await banner(page).count()) === 1, 3000), 'N1: the text is offered again');
    eq(await title(page).inputValue(), '', 'N1: … and not put in by itself');
    await choose(page, sv.panel.restore);
    eq(await title(page).inputValue(), 'Order photo books', 'N1: Restore puts it back');
    await title(page).fill('Order photo books');
    await title(page).press('Meta+Enter');
    truthy(await until(() => readFileSync(rig.planPath, 'utf8').includes('### Order photo books'), 8000), 'N1: the card is saved');
    truthy(await until(async () => (await panel(page).count()) === 0, 5000), 'N1: … and the panel closes');
    await newCard(page);
    eq(await banner(page).count(), 0, 'N1: a saved card leaves no draft');
    await title(page).fill('Be discarded');
    await project(page, 'Stories');
    await project(page, 'Photobook');
    await newCard(page);
    await choose(page, sv.panel.discard);
    await closePanel(page);
    await newCard(page);
    eq(await banner(page).count(), 0, 'N1: a discarded draft does not come back');
    await title(page).fill('Is closed');
    await closePanel(page);
    await newCard(page);
    eq(await banner(page).count(), 0, 'N1: closing and answering yes to discard leaves no draft');
    await closePanel(page);

    await newCard(page);
    await title(page).fill('Written before the checkout');
    away();
    truthy(await until(async () => (await main(page)).includes(rig.planPath), 8000), 'N2: the file is gone, and the page says where it should be');
    await sleep(800);
    eq(await opened(page), 'Photobook', 'N2: the board has not changed project');
    const colors = await page.locator('main button').first().evaluate(e => [getComputedStyle(e).backgroundColor, getComputedStyle(document.querySelector('main')).backgroundColor, getComputedStyle(e).borderTopWidth], undefined, { timeout: 3000 });
    truthy(colors[0] !== colors[1] && colors[0] !== 'rgba(0, 0, 0, 0)' && colors[2] === '1px', `N8: the retry button can be told from the page (${colors})`);
    back();
    truthy(await until(async () => (await cards(page).count()) > 0, 8000), 'N2: the file is back, and so is the board without a click');
    if (await opened(page) !== 'Photobook') await project(page, 'Photobook');
    if (!(await panel(page).count())) await newCard(page);
    truthy(await until(async () => (await banner(page).count()) === 1, 3000), 'N2: the text in the new card is offered');
    await choose(page, sv.panel.discard);
    await closePanel(page);
    eq(await page.evaluate(() => localStorage.getItem('wahssboard.lastProject')), 'Photobook', 'N2: the last project is still remembered');
    await ctx.close();
  }

  {
    const { ctx, page } = await open();
    await loaded(page);
    let asked = 0, after = 0;
    await page.evaluate(() => {
      const w = window as any;
      w.wasGone = false;
      new MutationObserver(() => { if (!document.querySelector('[data-fidelity="card"]')) w.wasGone = true; }).observe(document.body, { childList: true, subtree: true });
    });
    await page.route('**/api/board/Photobook', async r => {
      if (++asked === 1 || asked === 3) return r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'PLAN.md is missing', code: 'plan-missing', path: rig.planPath }) });
      if (asked === 2) await sleep(1500);
      after++;
      return r.continue();
    });
    truthy(await until(() => after >= 3, 8000), 'N3: setup, every other reading without the file');
    eq([await page.evaluate(() => (window as any).wasGone), (await cards(page).count()) > 0], [false, true], 'N3: the board is there the whole time');
    await ctx.close();
  }

  {
    // Pages where readings are waited for in seconds instead of half a minute.
    const fast = async () => {
      const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } }), page = await ctx.newPage();
      await page.addInitScript(() => {
        const real = window.setInterval.bind(window), now = Date.now, start = now();
        window.setInterval = ((fn, ms, ...a) => real(fn, ms === 5000 ? 500 : ms, ...a)) as typeof window.setInterval;
        Date.now = () => start + (now() - start) * 20;
      });
      return { ctx, page };
    };
    const late = await fast();
    await late.page.goto(`${rig.url}/#project=Photobook`);
    await loaded(late.page);
    await late.page.route('**/api/board/Photobook', async r => { const answer = await r.fetch(); await sleep(4000); await r.fulfill({ response: answer }); });
    writeFileSync(rig.planPath, disk().replace('Photobook one\n', 'Photobook changed\n'), 'utf8');
    truthy(await until(async () => (await cards(late.page).filter({ hasText: 'Photobook changed' }).count()) === 1, 15000), 'N3: a server that always answers late still updates the board');
    writeFileSync(rig.planPath, disk().replace('Photobook changed\n', 'Photobook one\n'), 'utf8');
    await late.page.unrouteAll({ behavior: 'ignoreErrors' });
    await late.ctx.close();

    const never = await fast();
    let asked = 0;
    await never.page.route('**/api/board/Photobook', r => { if (++asked > 1) return r.continue(); });
    await never.page.goto(`${rig.url}/#project=Photobook`);
    truthy(await until(async () => (await cards(never.page).count()) > 0, 10000), 'N3: the first reading never answers, and the next one shows the board');
    await never.ctx.close();
  }

  {
    const { ctx, page } = await open({}, '#project=100%');
    truthy(await until(async () => (await cards(page).count()) > 0, 8000), 'N4: the page is not blank');
    eq(await opened(page), 'Photobook', 'N4: … and a project is open');
    await ctx.close();
  }

  {
    const { ctx, page } = await open();
    await loaded(page);
    const text = sv.serverText['file-unreadable'].replace('{path}', rig.planPath).replace('{reason}', 'EACCES');
    chmodSync(rig.planPath, 0o000);
    truthy(await until(async () => (await main(page)).includes(text), 8000), 'N5: an open board says that the file cannot be read');
    truthy((await cards(page).count()) > 0, 'N5: … and still shows the cards');
    await page.reload();
    truthy(await until(async () => (await main(page)).includes(text), 8000), 'N5: the page says the same');
    chmodSync(rig.planPath, 0o644);
    truthy(await until(async () => (await cards(page).count()) > 0 && !(await main(page)).includes(text), 8000), 'N5: the board comes back by itself');
    await ctx.close();
  }

  {
    const { ctx, page } = await open();
    await loaded(page);
    const answer = async (status: number, body: object) => {
      await page.unroute('**/api/board/Photobook');
      await page.route('**/api/board/Photobook', r => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }));
    };
    await answer(404, { error: 'PLAN.md is missing', code: 'plan-missing', path: '/gone/PLAN.md' });
    await page.reload();
    truthy(await until(async () => (await main(page)).includes('/gone/PLAN.md'), 8000), 'N6: setup, the page says that the file is missing');
    await answer(500, { error: 'disk full' });
    await page.locator('main button').first().click();
    truthy(await until(async () => (await main(page)).includes('disk full'), 5000), 'N6: another error is shown');
    truthy(!(await main(page)).includes('/gone/PLAN.md'), 'N6: … and the file is no longer said to be missing');
    await ctx.close();
  }

  {
    const { ctx, page } = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await loaded(page);
    const switcher = page.locator('[data-fidelity="project-switch"]'), sheet = page.locator('[data-fidelity="pm-panel"]');
    const focus = () => page.evaluate(() => {
      const a = document.activeElement;
      if (a?.classList.contains('pm-panel')) return 'sheet';
      return a?.closest('.pm-panel') ? a.textContent.trim() : a?.getAttribute('data-fidelity') ?? a?.tagName;
    });
    const gone = () => until(async () => (await sheet.count()) === 0, 3000);
    await switcher.tap();
    await sheet.waitFor();
    eq(await focus(), 'sheet', 'N7: the sheet has the focus');
    const seen = [];
    for (const key of ['Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab']) { await page.keyboard.press(key); seen.push(await focus()); }
    eq(seen, ['Photobook', 'Stories', 'Photobook', 'Stories', 'Photobook'], 'N7: Tab goes round in the sheet');
    await page.keyboard.press('Escape');
    await gone();
    eq(await focus(), 'project-switch', 'N7: Esc gives the focus back');
    await switcher.tap();
    await sheet.waitFor();
    await page.touchscreen.tap(195, 60);
    await gone();
    eq(await focus(), 'project-switch', 'N7: … and so does a press outside');
    await ctx.close();
  }

  {
    const { ctx, page } = await open();
    await loaded(page);
    await page.getByText('Sommar', { exact: true }).first().hover();
    await page.locator('button[aria-label="Flytta sektion"]').first().click({ force: true });
    const count = page.locator('.section-move-count').first();
    await count.waitFor();
    // From the count up to the menu: a new menu fades in as a whole.
    eq(await count.evaluate(e => getComputedStyle(e).opacity), '1', 'N8: the count in the move menu is not dimmed');
    await page.keyboard.press('Escape');

    await cards(page).filter({ hasText: 'Photobook one' }).click();
    await panel(page).waitFor();
    await page.route('**/api/cards/**', r => (r.request().method() === 'PATCH' ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }) : r.continue()));
    const comments = panel(page).locator('[data-testid="panel-comments"]');
    for (const text of ['First.', 'Second.']) {
      await comments.locator('[data-testid="panel-comment-new"]').fill(text);
      await comments.locator('[data-testid="panel-comment-add"]').click();
    }
    const box = panel(page).locator('.row-orphan');
    truthy(await until(async () => (await box.count()) === 2, 5000), 'N8: setup, two unsaved texts');
    const [apart, gap] = await box.evaluateAll(([a, b]) => [b.getBoundingClientRect().top - a.getBoundingClientRect().bottom, a.parentElement === b.parentElement ? parseFloat(getComputedStyle(a.parentElement).rowGap) || 0 : NaN]);
    truthy(apart >= gap + 6, `N8: more space between two unsaved texts than between ordinary rows (${apart}, ${gap})`);
    const [ink, message] = await box.first().evaluate(e => {
      const probe = document.createElement('i');
      probe.style.color = 'var(--ink)';
      e.append(probe);
      const colors = [getComputedStyle(probe).color, getComputedStyle(e.querySelector('[role="status"]')).color];
      probe.remove();
      return colors;
    });
    eq(message, ink, 'N8: the message of an unsaved text is in ink');
    while (await box.count()) await box.first().locator('[data-testid="row-orphan-discard"]').click();
    await page.unroute('**/api/cards/**');
    await closePanel(page);

    const transparent = (src: string) => page.evaluate(async s => {
      const image = new Image();
      image.src = s;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const c = canvas.getContext('2d');
      c.drawImage(image, 0, 0);
      return c.getImageData(0, 0, canvas.width, canvas.height).data.filter((value, i) => i % 4 === 3 && value < 255).length;
    }, src);
    for (const size of [192, 512]) eq(await transparent(`icon-maskable-${size}.png`), 0, `N8: the maskable icon ${size} is filled to the edge, since the system cuts it`);
    truthy((await transparent('icon-192.png')) > 0, 'N8: control, the ordinary icon has transparent corners');
    await page.goto(`${rig.url}/favicon.svg`);
    const fill = async (colorScheme: 'light' | 'dark') => {
      await page.emulateMedia({ colorScheme });
      return page.evaluate(() => getComputedStyle(document.querySelector('g')).fill);
    };
    const [light, dark] = [await fill('light'), await fill('dark')];
    truthy(light !== dark, `N8: the tab icon has another colour in dark mode (${light}, ${dark})`);
    await ctx.close();
  }
  {
    const { ctx, page } = await open();
    await loaded(page);
    const offered = async () => { await newCard(page); await sleep(300); const n = await banner(page).count(); return n; };
    const sendAndClose = async (text: string) => {
      await newCard(page);
      await title(page).fill(text);
      await title(page).press('ControlOrMeta+Enter');
      await sleep(600);
      await closePanel(page);
    };
    await rig.pause();
    await sendAndClose('Waiting on the commit');
    eq(await offered(), 0, 'N9: the waiting card is not offered as a new one');
    await title(page).fill('Next card');
    await project(page, 'Stories');
    await project(page, 'Photobook');
    eq(await offered(), 1, 'N9: the text of the next card is');
    await choose(page, sv.panel.restore);
    eq(await title(page).inputValue(), 'Next card', 'N9: … and that one only');
    await rig.resume();
    truthy(await until(() => readFileSync(rig.planPath, 'utf8').includes('### Waiting on the commit'), 15000), 'N9: the waiting card lands');
    await closePanel(page);
    eq(await offered(), 0, 'N9: nothing is offered afterwards');
    await closePanel(page);

    await page.route('**/api/cards/Photobook', async r => { await sleep(1500); await r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }); });
    await sendAndClose('The write fails');
    await sleep(1500);
    eq(await offered(), 1, 'N9: the write failed, and the text is offered');
    await choose(page, sv.panel.restore);
    eq(await title(page).inputValue(), 'The write fails', 'N9: … as it was');
    await closePanel(page);
    await ctx.close();
  }
  eq(pageErrors, [], 'no page errors');

  {
    writeFileSync(rig.planPath, plan('Photobook').replace('## Doing', `### Other card\nx\n- **Type:** task\n- **Id:** ${randomUUID()}\n\n## Doing`), 'utf8');
    const { ctx, page } = await open();
    const card = (text: string) => cards(page).filter({ hasText: text });
    truthy(await until(async () => (await card('Other card').count()) === 1, 8000), 'N10: setup, two cards');
    await card('Photobook one').first().click();
    await panel(page).waitFor();
    await title(page).fill('Mine saved');
    let held: string | null = null, release: any;
    const gate = new Promise(r => { release = r; });
    let first = true;
    await page.route('**/api/board/Photobook', async r => {
      if (r.request().method() !== 'GET' || !first) return r.continue();
      first = false;
      const answer = await r.fetch();
      held = await answer.text();
      if (!held.includes('Other changed')) { first = true; held = null; return r.fulfill({ response: answer }); }
      await gate;
      return r.fulfill({ response: answer });
    });
    writeFileSync(rig.planPath, readFileSync(rig.planPath, 'utf8').replace('### Other card', '### Other changed'), 'utf8');
    truthy(await until(() => held !== null, 8000), 'N10: setup, a reading with the other change is held');
    await page.keyboard.press('ControlOrMeta+Enter');
    truthy(await until(async () => (await card('Mine saved').count()) === 1 && readFileSync(rig.planPath, 'utf8').includes('### Mine saved'), 8000), 'N10: setup, the title is saved');
    await sleep(1500);
    await page.evaluate(() => {
      (window as any).old = 0;
      new MutationObserver(() => { if ([...document.querySelectorAll('[data-fidelity="card"]')].some(c => c.textContent!.includes('Photobook one'))) (window as any).old++; })
        .observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    release();
    await sleep(2500);
    eq([await page.evaluate(() => (window as any).old), await card('Mine saved').count(), await card('Other changed').count()], [0, 1, 1], 'N10: the held answer does not bring the old title back');
    await ctx.close();
  }
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

// The columns after Doing are collapsed to the right of the open ones, on desktop and phone.
//
//   node tools/browser-e2e/collapse-right.ts        (after `npm run build`)
//
//   H1  every column but Doing has the button. Those after Doing go last in the row
//       and share a strip, also an own column, the others go first, and the strips count cards and not headings
//   H2  the choice is on disk, survives a reload and reaches another tab
//   H3  a card dropped on the strip gets its date in Done, the oldest card goes to the archive,
//       and Review takes a card and a heading with its cards. On the phone with a long press
//   H4  the keyboard opens a strip, and the column is back in its usual place
//   H5  Move in the panel reaches a collapsed column
//   H6  the list view looks the same whatever is collapsed, and leaves the choice alone
//   H8  a column opened from the strip to the right is scrolled into full view, only sideways,
//       with focus on its button, and an upward swipe or the wheel right after moves the cards.
//       On touch and with reduced motion it is there at once. A reload and another tab scroll nothing
//   H9  a card dropped on Done goes first also with a search that finds only the oldest card
//       there, so the oldest is the one that is archived. A heading goes last with its cards,
//       below the loose ones, and on a strip to the left a card goes last
//   H10 open Review and Done: a card dropped below the cards goes first, with and without a
//       search, also when the pointer passes a card on the way, and is drawn there during the
//       drag. On the last card it goes last, between two cards it goes there. On the heading
//       and the foot of a long column it goes first. A card that is already in Done, a heading
//       and the other columns are as before
//   H7  Review and Done cannot be hidden or deleted: not in Settings, not in the column, not
//       through the API. An unknown id, and Backlog or Doing, in the stored lists does nothing
//
// WAHSS_SCREENSHOTS=<folder> saves screenshots, light and dark.

/* global document, window */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { codeCopy, startRig, loadChromium, sleep, boxOf, eq, truthy, until, finish } from './rig.ts';

const SCREENSHOTS = process.env.WAHSS_SCREENSHOTS || '';
if (SCREENSHOTS) mkdirSync(SCREENSHOTS, { recursive: true });

const PROJECT = 'Alpha';
const card = (title: string) => `### ${title}\nSome text for the card.\n- **Type:** story\n- **Id:** ${randomUUID()}\n`;
const heading = (title: string) => `### ${title}\n- **Id:** ${randomUUID()}\n`;
const column = (name: string, ...cards: string[]) => `## ${name}\n\n${cards.join('\n')}`;
// Done has one card more than it keeps (doneKeep below).
const PLAN = [
  '# Alpha\n',
  column('Discovery', card('Idea one')),
  column('Backlog', card('Backlog one'), card('Backlog two'), heading('Small things'), card('Backlog three')),
  column('Doing', card('Doing one'), card('Doing two'), card('Doing three'), card('Put aside'), heading('Release'), card('Release one'), card('Release two')),
  column('Ready to ship', card('Ship one')),
  column('Review', card('Review one'), heading('Checked'), card('Review two')),
  column('Done', ...[1, 2, 3, 4, 5, 6].map(n => card(`Done ${n}`))),
  column('Waiting', card('Waiting one')),
].join('\n');
const TALL_PLAN = ['# Alpha\n', ...['Backlog', 'Doing', 'Review', 'Done'].map(name => column(name, ...Array.from({ length: 40 }, (_, i) => card(`${name} card ${i + 1}`))))].join('\n');
// Done is full, and "find" finds the card to drag and the oldest one in Done.
const SEARCH_PLAN = ['# Alpha\n', column('Backlog'), column('Doing', card('Doing find'), card('Doing two'), card('Doing three'), heading('Release'), card('Release one')), column('Review'),
  column('Done', ...['Done 1', 'Done 2', 'Done 3', 'Done 4', 'Done 5 find'].map(card)), column('Waiting', card('Waiting one'), card('Waiting two'))].join('\n');
const DONE = ['Done 1', 'Done 2', 'Done 3', 'Done 4', 'Done 5 find'];
const OPEN_PLAN = ['# Alpha\n', column('Backlog', card('Backlog one'), card('Backlog two')), column('Doing', ...['Doing find one', 'Doing find two', 'Doing three', 'Doing four'].map(card)),
  column('Review', card('Review one'), card('Review find')), column('Done', ...DONE.map(card))].join('\n');
const LONG_PLAN = ['# Alpha\n', column('Backlog'), column('Doing', card('Doing find one')), column('Review'), column('Done', ...Array.from({ length: 30 }, (_, i) => card(`Long ${i + 1}`)))].join('\n');
const EMPTY_PLAN = ['# Alpha\n', column('Backlog', card('Only one')), column('Doing'), column('Review'), column('Done')].join('\n');
const TODAY = new Date().toLocaleDateString('sv-SE');

const cc = codeCopy('collapseright');
let browser = null;
const rigs: { stop: () => Promise<void> }[] = [];
const start = async (options: object) => {
  const rig = await startRig({ prefix: 'collapseright', projectName: PROJECT, planText: PLAN, serverPath: cc.serverPath, ...options });
  rigs.push(rig);
  return rig;
};
try {
  browser = await (await loadChromium()).launch();
  for (const device of [
    { name: 'desktop', ctx: { viewport: { width: 1440, height: 900 } } },
    { name: 'phone', ctx: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
  ]) {
    const what = device.name, phone = device.name === 'phone';
    const rig = await start({ uiState: { doneKeep: 5 } });
    const errors: string[] = [];
    const ctx = await browser.newContext(device.ctx);
    const open = async (url = rig.url) => {
      const p = await ctx.newPage();
      p.on('pageerror', e => errors.push(String(e)));
      await p.goto(url);
      await p.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
      return p;
    };
    const page = await open();
    const collapseButton = (name: string, p = page) => p.getByRole('button', { name: `Fäll ihop ${name}` });
    const strip = (name: string, p = page) => p.getByRole('button', { name: `Visa ${name}-kolumnen` });
    // The row from left to right. The columns that share a strip are in brackets.
    const row = (p = page) => p.evaluate(() => [...document.querySelector('.cols-scroll')!.children].map(el => {
      const names = [...el.querySelectorAll('[aria-label^="Visa "]')].map(b => b.querySelector('span')!.textContent!.trim());
      return names.length > 0 ? `[${names.join(' ')}]` : el.querySelector('[data-fidelity="column-name"]')?.textContent?.trim();
    }));
    const rowIs = async (expected: string[], label: string, p = page) => {
      await until(async () => JSON.stringify(await row(p)) === JSON.stringify(expected), 15000);
      eq(await row(p), expected, `${label} (${what})`);
    };
    const count = async (name: string) => (await strip(name).locator('span').last().textContent())!.trim();
    const uiState = () => JSON.parse(readFileSync(resolve(rig.dir, 'logs', 'ui-state.json'), 'utf8'));
    const cardsIn = (name: string) => {
      const section = readFileSync(rig.planPath, 'utf8').split(/^## /m).find(s => s.startsWith(`${name}\n`)) || '';
      return [...section.matchAll(/^### (.+)$/gm)].map(m => m[1]);
    };
    const shots = async (name: string) => {
      if (!SCREENSHOTS) return;
      for (const theme of ['light', 'dark']) {
        await page.evaluate(v => document.documentElement.setAttribute('data-theme', v), theme);
        for (const edge of phone ? ['start', 'end'] : ['']) {
          if (edge) await page.evaluate(e => { const el = document.querySelector('.cols-scroll')!; el.scrollLeft = e === 'end' ? el.scrollWidth : 0; }, edge);
          await sleep(400);
          await page.screenshot({ path: resolve(SCREENSHOTS, `${what}-${name}${edge && `-${edge}`}-${theme}.png`) });
        }
      }
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    };

    const cdp = phone ? await ctx.newCDPSession(page) : null;
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: { x: number; y: number }) =>
      cdp!.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
    // From a card or a heading to a strip. `over` runs before the drop.
    const drag = async (title: string, target: string, over = async () => {}, p = page) => {
      if (phone) await page.evaluate(() => { const el = document.querySelector('.cols-scroll')!; el.scrollLeft = el.scrollWidth; });
      await until(async () => { const a = await boxOf(strip(target, p)); await sleep(150); const b = await boxOf(strip(target, p)); return a.x === b.x; }, 5000);
      const middle = async (l: ReturnType<typeof strip>) => { const b = await boxOf(l); return { x: b.x + Math.min(b.width / 2, 80), y: b.y + b.height / 2 }; };
      const from = await middle(p.locator('[data-col-scroll="doing"]').getByText(title, { exact: true }).first());
      const to = await middle(strip(target, p));
      const move = (at: { x: number; y: number }) => (phone ? touch('touchMove', at) : p.mouse.move(at.x, at.y));
      const overlay = page.locator('.card-drag-overlay, .section-pile:not(.section-pile-placeholder)');
      if (phone) {
        await touch('touchStart', from);
        await overlay.first().waitFor({ state: 'visible', timeout: 10000 });
      } else {
        await p.mouse.move(from.x, from.y);
        await p.mouse.down();
      }
      for (let i = 1; i <= 10; i++) await move({ x: from.x + (to.x - from.x) * i / 10, y: from.y + (to.y - from.y) * i / 10 });
      const marked = () => strip(target, p).evaluate(b => /border-dashed|spine-rail-row-over/.test(b.parentElement!.className));
      truthy(await until(marked, 5000), `H3: the strip of ${target} is marked as the target (${what})`);
      await over();
      if (phone) await touch('touchEnd'); else await p.mouse.up();
    };

    // H1
    await rowIs(['Discovery', 'Waiting', 'Backlog', 'Doing', 'Ready to ship', 'Review', 'Done'], 'H1: all open');
    eq(await page.locator('[aria-label^="Fäll ihop "]').evaluateAll(l => l.map(b => b.getAttribute('aria-label')!.slice(10))),
      ['Discovery', 'Waiting', 'Backlog', 'Ready to ship', 'Review', 'Done'], `H1: the columns that have the button (${what})`);
    await shots('0-none');
    await collapseButton('Done').click();
    await rowIs(['Discovery', 'Waiting', 'Backlog', 'Doing', 'Ready to ship', 'Review', '[Done]'], 'H1: Done goes last');
    await shots('1-done');
    await collapseButton('Review').click();
    await rowIs(['Discovery', 'Waiting', 'Backlog', 'Doing', 'Ready to ship', '[Review Done]'], 'H1: Review and Done share a strip');
    eq([await count('Review'), await count('Done')], ['2', '6'], `H1: the strips count cards, not headings (${what})`);
    await shots('2-both');
    // On the phone the search is behind a button.
    if (!phone) {
      const search = page.locator('input[type="search"]');
      await search.fill('Done 2');
      truthy(await until(async () => await count('Done') === '1' && await count('Review') === '0', 5000), `H1: with a search the strips count the cards it finds (${what})`);
      await search.fill('');
      truthy(await until(async () => await count('Done') === '6', 5000), `H1: and all cards again without it (${what})`);
    }
    await collapseButton('Waiting').click();
    await collapseButton('Ready to ship').click();
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', '[Ready to ship Review Done]'], 'H1: Waiting goes first, and an own column after Doing to the right');
    await shots('3-both-sides');

    await collapseButton('Backlog').click();
    await rowIs(['[Waiting Backlog]', 'Discovery', 'Doing', '[Ready to ship Review Done]'], 'H1: Backlog goes to the left');
    await shots('3-backlog');
    truthy(await until(() => uiState().collapsedCols?.[PROJECT]?.length === 5, 5000), `H1: the choice is on disk (${what})`);
    await page.reload();
    await rowIs(['[Waiting Backlog]', 'Discovery', 'Doing', '[Ready to ship Review Done]'], 'H1: and stays there after a reload');
    const before = cardsIn('Backlog').length;
    await drag('Put aside', 'Backlog', async () => {});
    truthy(await until(() => cardsIn('Backlog').includes('Put aside'), 10000), `H1: a card dropped on the strip is in Backlog on disk (${what})`);
    eq(cardsIn('Backlog').length, before + 1, `H1: and the other cards are still there (${what})`);
    await strip('Backlog').click();
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', '[Ready to ship Review Done]'], 'H1: Backlog is opened again');

    // H2
    truthy(await until(() => uiState().collapsedCols?.[PROJECT]?.length === 4, 5000), `H2: the choice is on disk (${what})`);
    eq([...uiState().collapsedCols[PROJECT]].sort(), ['done', 'ready-to-ship', 'review', 'waiting'], `H2: the ids on disk (${what})`);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', '[Ready to ship Review Done]'], 'H2: after a reload, from the server');
    const second = await open();
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', '[Ready to ship Review Done]'], 'H2: in a new tab', second);
    await strip('Review', second).click();
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', 'Review', '[Ready to ship Done]'], 'H2: Review is opened in the other tab', second);
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', 'Review', '[Ready to ship Done]'], 'H2: and it reaches this one');
    await collapseButton('Review', second).click();
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', '[Ready to ship Review Done]'], 'H2: collapsed again there and here');
    await second.close();

    // H3
    await drag('Doing one', 'Done', async () => { if (SCREENSHOTS) await page.screenshot({ path: resolve(SCREENSHOTS, `${what}-4-drag-light.png`) }); });
    truthy(await until(() => cardsIn('Done').includes('Doing one'), 10000), `H3: the card is in Done on disk (${what})`);
    const inPlan = readFileSync(rig.planPath, 'utf8');
    truthy(inPlan.slice(inPlan.indexOf('### Doing one')).split('\n### ')[0].includes(`- **Completed:** ${TODAY}`), `H3: with today as its date (${what})`);
    eq(cardsIn('Done'), ['Doing one', 'Done 1', 'Done 2', 'Done 3', 'Done 4', 'Done 5'], `H3: first in Done, and the oldest card is gone (${what})`);
    const archived = () => (existsSync(rig.archivePath) ? [...readFileSync(rig.archivePath, 'utf8').matchAll(/^### (.+)$/gm)].map(m => m[1]) : []);
    eq(archived(), ['Done 6'], `H3: the oldest card is in the archive (${what})`);
    await drag('Doing two', 'Review', async () => {});
    truthy(await until(() => cardsIn('Review').includes('Doing two'), 10000), `H3: the card is in Review on disk (${what})`);
    eq(cardsIn('Review')[0], 'Doing two', `H3: first in Review (${what})`);
    truthy(cardsIn('Done').includes('Doing one') && !archived().includes('Doing one'), `H3: the card dropped on Done is still there after the next write (${what})`);
    await drag('Release', 'Review', async () => {});
    truthy(await until(() => cardsIn('Review').includes('Release'), 10000), `H3: the heading is in Review on disk (${what})`);
    eq(cardsIn('Review').slice(-3), ['Release', 'Release one', 'Release two'], `H3: last, with its cards (${what})`);
    eq(cardsIn('Doing'), ['Doing three'], `H3: what is left in Doing (${what})`);
    truthy(await until(async () => await count('Review') === '5', 5000), `H3: the strip has the new count (${what})`);

    // H4
    await strip('Review').focus();
    await page.keyboard.press('Enter');
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', 'Review', '[Ready to ship Done]'], 'H4: Enter opens Review');
    await strip('Done').focus();
    await page.keyboard.press(' ');
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', 'Review', 'Done', '[Ready to ship]'], 'H4: Space opens Done');
    await collapseButton('Done').focus();
    await page.keyboard.press('Enter');
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', 'Review', '[Ready to ship Done]'], 'H4: Enter collapses Done');
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    await strip('Ready to ship').focus();
    await page.keyboard.press('Enter');
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', 'Ready to ship', 'Review', '[Done]'], 'H4: Enter opens an own column on the right');
    truthy(await until(async () => await focused() === 'Fäll ihop Ready to ship', 3000), `H4: ... and focus is on its button (${what})`);
    await page.keyboard.press('Enter');
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', 'Review', '[Ready to ship Done]'], 'H4: ... which collapses it again');
    // Waiting comes after Doing in the file, but not on the board.
    await strip('Waiting').focus();
    await page.keyboard.press('Enter');
    await rowIs(['Discovery', 'Waiting', 'Backlog', 'Doing', 'Review', '[Ready to ship Done]'], 'H4: Waiting is opened from the left');
    truthy(await focused() !== 'Fäll ihop Waiting', `H4: ... and is not scrolled to, since the strip was in view (${what})`);
    await collapseButton('Waiting').click();
    await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', 'Review', '[Ready to ship Done]'], 'H4: ... and collapsed again');

    // H5
    await page.locator('[data-fidelity="card"]', { hasText: 'Doing three' }).first().click();
    await page.locator('[data-fidelity="panel-move"]').click();
    await page.locator('.section-move-menu [data-move-column="done"]').click();
    await page.locator('.section-move-menu').getByText('Överst', { exact: true }).click();
    truthy(await until(() => cardsIn('Done')[0] === 'Doing three', 10000), `H5: Move puts the card in the collapsed Done (${what})`);
    await page.keyboard.press('Escape');
    await until(async () => (await page.locator('[data-fidelity="panel"]').count()) === 0, 5000);

    // H6. The button for the list view is not on the phone.
    if (!phone) {
      const inList = async () => {
        await page.getByRole('button', { name: 'Öppna Backlog i list-läge' }).click();
        await page.getByRole('button', { name: 'Stäng list-läge' }).waitFor();
        const got = await row();
        await page.getByRole('button', { name: 'Stäng list-läge' }).click();
        await page.locator('[data-col-scroll="backlog"]').waitFor();
        return got;
      };
      const LIST = ['[Discovery Waiting]', 'Backlog', '[Doing Ready to ship Review Done]'];
      eq(await inList(), LIST, 'H6: the list view with Done and Waiting collapsed');
      await rowIs(['[Waiting]', 'Discovery', 'Backlog', 'Doing', 'Review', '[Ready to ship Done]'], 'H6: back as before');
      for (const name of ['Waiting', 'Ready to ship', 'Done']) await strip(name).click();
      await rowIs(['Discovery', 'Waiting', 'Backlog', 'Doing', 'Ready to ship', 'Review', 'Done'], 'H6: all open again');
      eq(await inList(), LIST, 'H6: the list view with all open');
      eq(await page.getByRole('button', { name: /i list-läge$/ }).count(), 3, 'H6: Discovery, Waiting and Backlog can be opened as a list');
    }

    // H9. The search field is behind a button on the phone, and the rule is the same.
    if (!phone) {
      const full = await start({ planText: SEARCH_PLAN, uiState: { doneKeep: 5, collapsedCols: { [PROJECT]: ['waiting', 'review', 'done'] } } });
      const p = await open(full.url);
      const titles = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
      const inColumn = (name: string) => [...(titles(full.planPath).split(/^## /m).find(s => s.startsWith(`${name}\n`)) || '').matchAll(/^### (.+)$/gm)].map(m => m[1]);
      const inArchive = () => [...titles(full.archivePath).matchAll(/^### (.+)$/gm)].map(m => m[1]);
      await strip('Done', p).waitFor();
      await p.locator('input[type="search"]').fill('find');
      truthy(await until(async () => (await strip('Done', p).locator('span').last().textContent())!.trim() === '1', 5000), 'H9: the search finds one card in Done');
      await drag('Doing find', 'Done', undefined, p);
      truthy(await until(() => inColumn('Done').includes('Doing find'), 10000), 'H9: the card is in Done on disk');
      eq(inColumn('Done'), ['Doing find', 'Done 1', 'Done 2', 'Done 3', 'Done 4', 'Done 5 find'], 'H9: first in Done, also with the search on');
      eq(inArchive(), [], 'H9: nothing is archived while the search is on');
      await p.locator('input[type="search"]').fill('');
      await p.locator('[data-col-scroll="doing"]').getByText('Doing two', { exact: true }).waitFor();
      await drag('Doing two', 'Waiting', undefined, p);
      truthy(await until(() => inColumn('Waiting').includes('Doing two'), 10000), 'H9: the next write');
      eq(inColumn('Waiting'), ['Waiting one', 'Waiting two', 'Doing two'], 'H9: last on a strip to the left');
      truthy(await until(() => inArchive().length > 0, 5000), 'H9: the next write archives');
      eq(inArchive(), ['Done 5 find'], 'H9: the oldest card, not the one that was dropped');
      // Past the limit once more: this is where a card that was put too far down would go.
      await drag('Doing three', 'Done', undefined, p);
      truthy(await until(() => inColumn('Done').includes('Doing three'), 10000), 'H9: one more card is in Done on disk');
      await drag('Release', 'Done', undefined, p);
      truthy(await until(() => inColumn('Done').includes('Release'), 10000), 'H9: the heading is in Done on disk');
      truthy(await until(() => inArchive().length > 1, 5000), 'H9: and archives again');
      eq(inArchive().sort(), ['Done 4', 'Done 5 find'], 'H9: again the oldest, and the card dropped during the search is still in Done');
      eq(inColumn('Done'), ['Doing three', 'Doing find', 'Done 1', 'Done 2', 'Done 3', 'Release', 'Release one'], 'H9: the heading goes last with its cards, below the loose ones');
      await p.close();
    }

    // H10. The columns are open, so the phone would only show one of them.
    if (!phone) for (const search of [false, true]) {
      const label = search ? 'with a search' : 'no search';
      const wide = await browser.newContext({ viewport: { width: 1900, height: 900 } });
      const board = async (planText = OPEN_PLAN) => {
        const rig = await start({ planText, uiState: { doneKeep: 5 } });
        const p = await wide.newPage();
        p.on('pageerror', e => errors.push(String(e)));
        await p.goto(rig.url);
        await p.locator('[data-col-scroll="done"]').waitFor();
        const text = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
        const onDisk = (name: string) => [...(text(rig.planPath).split(/^## /m).find(s => s.startsWith(`${name}\n`)) || '').matchAll(/^### (.+)$/gm)].map(m => m[1]);
        const shown = (id: string) => p.locator(`[data-col-scroll="${id}"] [data-fidelity="card"]`).evaluateAll(l => l.map(c => c.textContent!.replace(/Story.*$/i, '').trim()));
        const cardBox = (id: string, title: string) => boxOf(p.locator(`[data-col-scroll="${id}"] [data-fidelity="card"]`, { hasText: title }));
        const lift = async (id: string, title: string) => { const b = await cardBox(id, title); await p.mouse.move(b.x + 60, b.y + 15); await p.mouse.down(); await p.mouse.move(b.x + 70, b.y + 20, { steps: 3 }); };
        const to = async (x: number, y: number) => { await p.mouse.move(x, y, { steps: 12 }); await sleep(150); };
        // The empty part of a column, and just below its last card.
        const blank = async (id: string) => { const b = await boxOf(p.locator(`[data-col-scroll="${id}"]`)); return { x: b.x + b.width / 2, y: b.y + b.height - 40 }; };
        return { p, onDisk, inArchive: () => [...text(rig.archivePath).matchAll(/^### (.+)$/gm)].map(m => m[1]), shown, cardBox, lift, to, blank };
      };
      const find = async (b: Awaited<ReturnType<typeof board>>, words: string) => {
        await b.p.locator('input[type="search"]').fill(words);
        await until(async () => (await b.shown('done')).length === (words ? 1 : 5), 5000);
      };

      {
        const b = await board();
        if (search) await find(b, 'find');
        for (const [title, id, name, was] of [['Doing find one', 'done', 'Done', DONE], ['Doing find two', 'review', 'Review', ['Review one', 'Review find']]] as [string, string, string, string[]][]) {
          await b.lift('doing', title);
          const at = await b.blank(id);
          await b.to(at.x, at.y);
          truthy(await until(async () => (await b.shown(id))[0] === title, 5000), `H10: drawn first in ${name} during the drag (${label})`);
          await b.p.mouse.up();
          truthy(await until(() => b.onDisk(name).includes(title), 10000), `H10: the card is in ${name} on disk (${label})`);
          eq(b.onDisk(name), [title, ...was.filter(t => !b.inArchive().includes(t))], `H10: first in ${name} (${label})`);
        }
        if (search) await find(b, '');
        // Past the limit twice more.
        for (const title of ['Doing three', 'Doing four']) {
          await b.lift('doing', title);
          const at = await b.blank('done');
          await b.to(at.x, at.y);
          await b.p.mouse.up();
          truthy(await until(() => b.onDisk('Done').includes(title), 10000), `H10: ${title} is in Done (${label})`);
          await b.p.locator('[data-col-scroll="done"]').getByText(title, { exact: true }).waitFor();
        }
        truthy(!b.inArchive().some(t => t.startsWith('Doing')), `H10: only the oldest cards are archived (${label}): ${b.inArchive().join(', ')}`);
        eq(b.onDisk('Done').slice(0, 3), ['Doing four', 'Doing three', 'Doing find one'], `H10: the newest first (${label})`);
        truthy(b.inArchive().includes('Done 5 find'), `H10: the oldest one is archived (${label})`);
        await b.p.close();
      }

      if (search) { await wide.close(); continue; }
      const drop = async (what2: string, title: string, name: string, route: (b: Awaited<ReturnType<typeof board>>) => Promise<void>, expected: string[], from = 'doing', planText = OPEN_PLAN) => {
        const b = await board(planText);
        await b.lift(from, title);
        await route(b);
        await sleep(400);
        // As it looks, with the cards that have moved aside.
        const drawn = await b.p.locator(`[data-col-scroll="${name.toLowerCase()}"] [data-fidelity="card"]`).evaluateAll(l => l
          .map(c => ({ top: c.getBoundingClientRect().top, title: c.textContent!.replace(/Story.*$/i, '').trim() })).sort((a, b) => a.top - b.top).map(c => c.title));
        const before = b.onDisk(name).join();
        await b.p.mouse.up();
        await until(() => b.onDisk(name).join() !== before, 4000);
        eq(b.onDisk(name).slice(0, expected.length), expected, `H10: ${what2}`);
        eq(drawn.slice(0, expected.length), expected, `H10: ${what2}, and drawn there`);
        await b.p.close();
      };
      const below = async (b: Awaited<ReturnType<typeof board>>, id: string, title: string, dy: number) => { const c = await b.cardBox(id, title); await b.to(c.x + 100, c.y + c.height + dy); };
      // Down in its own column first, so that the pointer passes no card in the other one.
      const sideways = async (b: Awaited<ReturnType<typeof board>>, from: string, x: number, y: number) => { await b.to((await b.blank(from)).x, y); await b.to(x, y); };
      const T = 'Doing find one';
      // The last card moves in under the pointer when the dragged one is drawn at the top.
      await drop('just below the last card, first', T, 'Done', async b => { const c = await b.cardBox('done', 'Done 5 find'); await sideways(b, 'doing', c.x + 100, c.y + c.height + 20); await b.p.mouse.move(c.x + 103, c.y + c.height + 22, { steps: 3 }); await sleep(150); }, [T, ...DONE.slice(0, 5)]);
      await drop('over the cards and then below them, first', T, 'Done', async b => { const c = await b.cardBox('done', 'Done 2'); await b.to(c.x + 100, c.y + 20); await b.to(c.x + 100, (await b.blank('done')).y); }, [T, ...DONE]);
      await drop('on the last card, last', T, 'Done', async b => { const c = await b.cardBox('done', 'Done 5 find'); await b.to(c.x + 100, c.y + 20); await below(b, 'done', 'Done 5 find', -15); }, [...DONE, T]);
      await drop('below the cards and then on the last one, last', T, 'Done', async b => { const at = await b.blank('done'); await b.to(at.x, at.y); const c = await b.cardBox('done', 'Done 4'); await b.to(at.x, c.y + 20); await below(b, 'done', 'Done 5 find', -15); }, [...DONE, T]);
      const LAST = [...DONE, T], BEFORE_LAST = [...DONE.slice(0, 4), T, 'Done 5 find'];
      const straightUp = (title: string, dy: number) => async (b: Awaited<ReturnType<typeof board>>) => {
        const c = await b.cardBox('done', 'Done 5 find');
        await sideways(b, 'doing', c.x + 100, c.y + c.height + 120);
        await until(async () => (await b.shown('done'))[0] === T, 5000);
        const now = await b.cardBox('done', title);
        await b.to(now.x + 100, dy < 0 ? now.y + dy : now.y + now.height - dy);
      };
      await drop('straight up from below to the last card, last', T, 'Done', straightUp('Done 5 find', 12), LAST);
      await drop('straight up from below to above the last card, there', T, 'Done', straightUp('Done 5 find', -4), BEFORE_LAST);
      // Beside the cards, so that the target is the column all the way.
      await drop('between two cards and then below them, first', T, 'Done', async b => {
        const c = await b.cardBox('done', 'Done 2');
        await sideways(b, 'doing', c.x - 4, c.y + c.height + 4);
        truthy(await until(async () => (await b.shown('done'))[2] === T, 5000), 'H10: drawn between the two cards on the way');
        await b.to(c.x - 4, (await b.blank('done')).y);
      }, [T, ...DONE]);
      await drop('a card in Done is dragged out and back, last', 'Done 2', 'Done', async b => {
        const out = await b.blank('review'), back = await b.blank('done');
        await b.to(back.x, back.y);
        await b.to(out.x, out.y);
        truthy(await until(async () => !(await b.shown('done')).includes('Done 2'), 5000), 'H10: the card is drawn in Review on the way');
        await b.to(back.x, back.y);
      }, ['Done 1', 'Done 3', 'Done 4', 'Done 5 find', 'Done 2'], 'done');
      for (const scrolled of [false, true]) for (const part of ['foot', 'heading']) {
        await drop(`on the ${part} of a long column, ${scrolled ? 'scrolled down' : 'not scrolled'}, first`, T, 'Done', async b => {
          await b.p.evaluate(s => { const el = document.querySelector('[data-col-scroll="done"]')!; el.scrollTop = s ? 700 : 0; }, scrolled);
          const c = await boxOf(part === 'foot' ? b.p.locator('[data-fidelity="done-foot"]') : b.p.locator('.cols-column', { has: b.p.locator('[data-col-scroll="done"]') }).locator('[data-fidelity="column-name"]'));
          await sideways(b, 'doing', c.x + 30, c.y + c.height / 2);
        }, [T, 'Long 1', 'Long 2', 'Long 3'], 'doing', LONG_PLAN);
      }
      await drop('between two cards, there', T, 'Done', async b => { const c = await b.cardBox('done', 'Done 2'); await b.to(c.x - 4, c.y + c.height + 4); }, ['Done 1', 'Done 2', T, 'Done 3', 'Done 4', 'Done 5 find']);
      await drop('a card in Done is dragged to its last card', 'Done 1', 'Done', async b => { await below(b, 'done', 'Done 5 find', -15); }, [...DONE.slice(1), 'Done 1'], 'done');
      await drop('a card in Done is dragged below the cards, not first', 'Done 3', 'Done', async b => { const at = await b.blank('done'); await b.to(at.x, at.y); }, DONE, 'done');
      await drop('Backlog, below the cards, last', T, 'Backlog', async b => { const at = await b.blank('backlog'); await b.to(at.x, at.y); }, ['Backlog one', 'Backlog two', T]);
      await drop('Doing, below the cards, last', 'Backlog one', 'Doing', async b => { const at = await b.blank('doing'); await sideways(b, 'backlog', at.x, at.y); }, ['Doing find one', 'Doing find two', 'Doing three', 'Doing four', 'Backlog one'], 'backlog');
      await wide.close();
    }

    // H8, on a board of its own with columns that are taller than the screen.
    for (const reducedMotion of ['no-preference', 'reduce'] as const) {
      const label = `${what}, ${reducedMotion}`;
      const tall = await start({ planText: TALL_PLAN, uiState: { collapsedCols: { [PROJECT]: ['review', 'done'] } } });
      const tallCtx = await browser.newContext({ ...device.ctx, ...(phone ? {} : { viewport: { width: 800, height: 700 } }), reducedMotion });
      const openTall = async () => {
        const p = await tallCtx.newPage();
        p.on('pageerror', e => errors.push(String(e)));
        await p.goto(tall.url);
        await p.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
        await strip('Done', p).or(collapseButton('Done', p)).first().waitFor();
        return p;
      };
      const p = await openTall();
      const place = (id: string) => p.evaluate(i => {
        const el = document.querySelector('.cols-scroll')!, r = el.getBoundingClientRect();
        const c = document.querySelector(`[data-col-scroll="${i}"]`)?.closest('.cols-column')?.getBoundingClientRect();
        return { x: Math.round(el.scrollLeft), inView: !!c && c.left >= r.left && c.right <= r.right + 1, page: window.scrollY + el.scrollTop, down: document.querySelector(`[data-col-scroll="${i}"]`)?.scrollTop ?? 0 };
      }, id);
      const toEnd = () => p.evaluate(() => { const el = document.querySelector('.cols-scroll')!; el.scrollLeft = el.scrollWidth; });
      for (const [name, id] of [['Done', 'done'], ['Review', 'review']]) {
        await toEnd();
        const from = (await place(id)).x;
        if (phone) await strip(name, p).tap(); else await strip(name, p).click();
        truthy(await until(async () => (await place(id)).inView, 10000), `H8: ${name} is in full view (${label})`);
        truthy((await place(id)).x > from, `H8: the row has moved for ${name} (${label})`);
        eq((await place(id)).page, 0, `H8: and nothing has moved up or down (${label})`);
        eq(await p.evaluate(() => document.activeElement?.getAttribute('aria-label')), `Fäll ihop ${name}`, `H8: focus is on the button of ${name} (${label})`);
        await collapseButton(name, p).click();
        await strip(name, p).waitFor();

        // Whether it is there in the first frame.
        await toEnd();
        const atOnce = await strip(name, p).evaluate(async (b, i) => {
          (b as HTMLElement).click();
          await new Promise(requestAnimationFrame);
          const c = document.querySelector(`[data-col-scroll="${i}"]`)!.closest('.cols-column')!.getBoundingClientRect();
          return c.right <= document.querySelector('.cols-scroll')!.getBoundingClientRect().right;
        }, id);
        eq(atOnce, phone || reducedMotion === 'reduce', `H8: ${name} slides into view, or is there at once on touch and with reduced motion (${label})`);
        await collapseButton(name, p).click();
        await strip(name, p).waitFor();

        // Again, and now up or down at once, without waiting for the row.
        await toEnd();
        const at = phone ? { x: 200, y: 600 } : { x: 500, y: 500 };
        const cdpTall = phone ? await tallCtx.newCDPSession(p) : null;
        const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) => cdpTall!.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: at.x, y }] });
        const down = () => p.evaluate(() => [...document.querySelectorAll('[data-col-scroll]')].reduce((sum, e) => sum + e.scrollTop, 0));
        const before = await down();
        if (phone) {
          await strip(name, p).tap();
          await send('touchStart', at.y);
          for (let i = 1; i <= 10; i++) { await sleep(16); await send('touchMove', at.y - i * 30); }
          await send('touchEnd');
        } else {
          await p.mouse.move(at.x, at.y);
          await strip(name, p).focus();
          await p.keyboard.press('Enter');
          await p.mouse.wheel(0, 300);
        }
        truthy(await until(async () => (await down()) > before, 5000), `H8: the cards move right after ${name} is opened (${label})`);
        truthy(await until(async () => (await place(id)).inView, 5000), `H8: and ${name} still comes into full view (${label})`);
        // Not stuck afterwards either.
        const then = await down();
        if (phone) {
          await send('touchStart', at.y);
          for (let i = 1; i <= 10; i++) { await sleep(16); await send('touchMove', at.y - i * 30); }
          await send('touchEnd');
        } else await p.mouse.wheel(0, 300);
        truthy(await until(async () => (await down()) > then, 5000), `H8: and move again (${label})`);
        await collapseButton(name, p).click();
        await strip(name, p).waitFor();
      }

      // Opened in another tab, and after a reload.
      const watcher = await openTall();
      const x = (q = watcher) => q.evaluate(() => Math.round(document.querySelector('.cols-scroll')!.scrollLeft));
      await strip('Done', watcher).waitFor();
      await p.bringToFront();
      await strip('Done', p).click();
      await watcher.bringToFront();
      truthy(await until(async () => await collapseButton('Done', watcher).count() === 1, 15000), `H8: the other tab opens Done (${label})`);
      await sleep(700);
      eq(await x(), 0, `H8: but does not scroll (${label})`);
      eq(await watcher.evaluate(() => document.activeElement?.tagName), 'BODY', `H8: and its focus is left alone (${label})`);
      await watcher.reload();
      await collapseButton('Done', watcher).waitFor();
      await sleep(700);
      eq(await x(), 0, `H8: nor does a reload (${label})`);
      await tallCtx.close();
    }

    // H7
    for (const name of ['Review', 'Done']) if (await strip(name).count()) await strip(name).click();
    eq(await page.locator('[aria-label^="Alternativ för kolumnen "]').evaluateAll(l => l.map(b => b.getAttribute('aria-label')!.slice(24)).filter(n => n === 'Review' || n === 'Done')), [], `H7: no menu on Review and Done (${what})`);
    await page.locator('[data-fidelity="settings-button"]').click();
    const rows = (await page.locator('[data-fidelity="settings-col-row"] .toolbar-menu-name').allTextContents()).sort();
    eq(rows, ['Discovery', 'Ready to ship', 'Waiting'], `H7: the columns in Settings (${what})`);
    await page.keyboard.press('Escape');

    const empty = await start({
      planText: EMPTY_PLAN,
      uiState: { hiddenCols: { [PROJECT]: ['done', 'review', 'doing', 'no-such'] }, collapsedCols: { [PROJECT]: ['done', 'doing', 'no-such', 7, null] } },
    });
    for (const id of ['review', 'done']) {
      const answer = await fetch(`${empty.url}/api/columns/${PROJECT}/${id}`, { method: 'DELETE' });
      eq(answer.status, 400, `H7: the server refuses to delete an empty ${id} (${what})`);
    }
    const other = await open(empty.url);
    await rowIs(['Backlog', 'Doing', 'Review', '[Done]'], 'H7: empty columns whose ids are stored as hidden', other);
    await strip('Done', other).click();
    await rowIs(['Backlog', 'Doing', 'Review', 'Done'], 'H7: and Done opens', other);
    await collapseButton('Review', other).click();
    await rowIs(['Backlog', 'Doing', 'Done', '[Review]'], 'H7: an empty Review collapses', other);
    eq(errors, [], `no errors on the page (${what})`);
    await ctx.close();
  }
} finally {
  if (browser) await browser.close();
  for (const r of rigs) await r.stop();
  cc.remove();
}
process.exit(finish());

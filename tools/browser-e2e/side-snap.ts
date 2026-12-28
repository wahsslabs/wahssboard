// Scrolling sideways on a touch screen: the row snaps to the columns and still goes all the way
// to both ends, with and without collapsed columns.
//
//   node tools/browser-e2e/side-snap.ts        (after `npm run build`)
//
//   S1  a swipe towards the start from several places ends at 0, and the next swipe up moves
//       the column. Collapsed columns do not stop it on the way
//   S2  a swipe towards the end from near it ends at the last position, with the last column or
//       the collapsed ones to the right in full view
//   S3  in the middle the row still rests at the start of a column
//   S4  on a narrow phone the row does not rest with the strip to the right out of sight

import { codeCopy, startRig, loadChromium, sleep, eq, truthy, until, finish } from './rig.ts';

const WIDTH = Number(process.env.WAHSS_E2E_WIDTH) || 390;
const COLUMNS = ['Discovery', 'Waiting', 'Backlog', 'Doing', 'Review', 'Done'];
const PLAN = `# Alpha\n\n` + COLUMNS.map(c => `## ${c}\n\n` + Array.from({ length: 30 }, (_, i) =>
  `### ${c} card ${i + 1}\nSome text for the card, long enough to wrap over two lines on a phone.\n- **Id:** ${c.toLowerCase()}-${i}\n`).join('\n')).join('\n');

// The built files must be served from a folder without a dot in its path (rig.ts).
const cc = codeCopy('sidesnap');
let rig = null, browser = null;
try {
  rig = await startRig({ prefix: 'sidesnap', projectName: 'Alpha', planText: PLAN, serverPath: cc.serverPath });
  browser = await (await loadChromium()).launch();
  const context = await browser.newContext({ viewport: { width: WIDTH, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(rig.url);
  await page.locator('[data-col-scroll="backlog"]').waitFor({ state: 'visible', timeout: 15000 });
  const cdp = await context.newCDPSession(page);

  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: number[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [{ x: at[0], y: at[1] }] : [] });
  const swipe = async (x0: number, y0: number, x1: number, y1: number, beforeEnd = async () => {}) => {
    await touch('touchStart', [x0, y0]);
    for (let i = 1; i <= 8; i++) { await sleep(16); await touch('touchMove', [x0 + (x1 - x0) * i / 8, y0 + (y1 - y0) * i / 8]); }
    await beforeEnd();
    await touch('touchEnd');
  };

  const row = () => page.evaluate(() => {
    const el = document.querySelector('.cols-scroll') as HTMLElement;
    const left = el.getBoundingClientRect().x;
    const max = el.scrollWidth - el.clientWidth;
    return {
      x: Math.round(el.scrollLeft), max,
      // How far each column is from the left edge of the row.
      starts: [...el.children].map(c => Math.round(c.getBoundingClientRect().x - left)),
    };
  });
  // Waits until the momentum and the snapping are over.
  const settled = async () => {
    let last = -1, same = 0;
    await until(async () => {
      const { x } = await row();
      same = x === last ? same + 1 : 0;
      last = x;
      return same >= 4;
    }, 5000);
    return row();
  };
  const scrollTo = async (x: number) => {
    await page.evaluate(v => {
      document.querySelectorAll('[data-col-scroll]').forEach(e => { e.scrollTop = 0; });
      (document.querySelector('.cols-scroll') as HTMLElement).scrollLeft = v;
    }, x);
    await settled();
    // A swipe right after a scroll from code can be swallowed.
    await sleep(350);
  };
  // A swipe sideways from a given place, and where the row comes to rest. On a busy machine the
  // browser can drop a part of the touches. If the row did not follow the finger the swipe is
  // made again, so that what is checked is where a real swipe ends.
  let followed = false;
  const swipeFrom = async (from: number, x0: number, x1: number) => {
    for (let attempt = 1; ; attempt++) {
      await scrollTo(from);
      const before = await row();
      await swipe(x0, 500, x1, 500, async () => {
        const wanted = Math.min(before.max, Math.max(0, before.x + x0 - x1)) - before.x;
        followed = Math.abs((await row()).x - before.x) >= Math.abs(wanted) - 60;
      });
      const after = await settled();
      if (followed || attempt === 5) return after;
    }
  };
  const columnsDown = () => page.evaluate(() => [...document.querySelectorAll('[data-col-scroll]')].reduce((sum, e) => sum + e.scrollTop, 0));

  const check = async (what: string) => {
    const { max } = await row();
    for (const from of [40, 60, 150, 260, 320]) {
      eq((await swipeFrom(from, 60, WIDTH - 50)).x, 0, `S1 ${what}: from ${from} to the start`);
      const before = await columnsDown();
      await swipe(WIDTH / 2, 600, WIDTH / 2, 300);
      truthy(await until(async () => (await columnsDown()) > before, 3000), `S1 ${what}: from ${from}, the column moves after it`);
    }
    for (const from of [max - 60, max - 200]) {
      eq((await swipeFrom(from, WIDTH - 50, 60)).x, max, `S2 ${what}: from ${from} to the end`);
      truthy(await page.evaluate(() => Math.round(document.querySelector('.cols-scroll')!.lastElementChild!.getBoundingClientRect().right)) <= WIDTH - 12, `S2 ${what}: from ${from}, the last thing in the row is in full view`);
    }
    // 30 px short of the place where Doing starts. When it is so near the end that the row
    // cannot go that far, the row rests at the end.
    await scrollTo(0);
    const doing = await page.evaluate(() => {
      const el = document.querySelector('.cols-scroll') as HTMLElement;
      const column = [...el.children].findIndex(c => c.querySelector('[data-col-scroll="doing"]'));
      return { column, at: el.children[column].getBoundingClientRect().x - el.getBoundingClientRect().x + el.scrollLeft - 12 };
    });
    await scrollTo(doing.at - 30);
    eq((await row()).starts[doing.column], 12 + Math.max(0, Math.round(doing.at) - max), `S3 ${what}: rests at the column it is near, as far in as the first one`);
  };

  await check('all columns open');
  await scrollTo(0);
  // One collapsed column to the right, then two that share a strip, then the same to the left.
  for (const name of ['Done', 'Review', 'Discovery', 'Waiting']) {
    await page.getByRole('button', { name: `Fäll ihop ${name}` }).click();
    await page.getByRole('button', { name: `Visa ${name}-kolumnen` }).waitFor({ state: 'visible', timeout: 5000 });
    await sleep(300);
    await check(`after collapsing ${name}`);
    await scrollTo(0);
  }
  // S4. Here the last column starts 40 px before the end of the row.
  await page.setViewportSize({ width: 320, height: 844 });
  await sleep(300);
  const { max } = await row();
  await scrollTo(max - 35);
  eq((await row()).x, max, 'S4: on a narrow phone the row rests at the end and not just before it');
  eq(errors, [], 'no errors on the page');
} finally {
  if (browser) await browser.close();
  if (rig) await rig.stop();
  cc.remove();
}
process.exit(finish());

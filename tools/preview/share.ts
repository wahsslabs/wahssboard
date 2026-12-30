// Makes site/share.png, the picture that is shown where somebody shares a link to the website.
//
//   npm run build && node tools/preview/share.ts
//
// The board in it is a real one, with the made-up project in site/coffee-timer.md. The heading is the
// one on the front page: run this again when that heading changes.
/* global document -- page.evaluate callbacks run in the browser */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, finish, loadChromium } from '../browser-e2e/rig.ts';
import { startCoffeeTimer } from './coffee-timer.ts';

const heading = /<h1>([^<]+)<\/h1>/.exec(readFileSync(resolve(REPO, 'site/index.html'), 'utf8'))?.[1];
if (!heading) throw new Error('site/index.html has no plain <h1>');

const timer = await startCoffeeTimer('share');
const browser = await (await loadChromium()).launch();
const font = readFileSync(resolve(REPO, 'node_modules/@fontsource-variable/inter/files/inter-latin-opsz-normal.woff2')).toString('base64');
try {
  const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1264, height: 560 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const board = await ctx.newPage();
  await board.goto(timer.url);
  await board.getByText('Export to CSV').first().waitFor();
  await board.evaluate(() => document.fonts.ready.then(() => null));
  const picture = (await board.screenshot()).toString('base64');

  // 1200 × 630 is what the sites that show the picture ask for.
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await page.setContent(`<!DOCTYPE html><style>
    @font-face { font-family: Inter; src: url(data:font/woff2;base64,${font}); font-weight: 100 900; }
    body { margin: 0; width: 1200px; height: 630px; overflow: hidden; background: #fafafa; color: #18181b; font-family: Inter; }
    .name { display: flex; align-items: center; gap: 12px; padding: 44px 60px 0; font-size: 30px; font-weight: 600; }
    .name svg { height: 34px; width: auto; color: #6366f1; }
    h1 { margin: 14px 60px 30px; font-size: 54px; line-height: 1.1; letter-spacing: -0.03em; font-weight: 700; }
    .board { display: block; margin-left: 60px; width: 1080px; border-radius: 14px; box-shadow: 0 0 0 1px #d4d4d8, 0 12px 40px #18181b26; }
  </style><div class="name">${readFileSync(resolve(REPO, 'public/logo-mark.svg'), 'utf8')}Wahssboard</div>
  <h1>${heading}</h1><img class="board" src="data:image/png;base64,${picture}">`);
  await page.evaluate(() => Promise.all([document.fonts.ready, ...[...document.images].map(i => i.decode())]).then(() => null));
  await page.screenshot({ path: resolve(REPO, 'site/share.png') });
} finally {
  await browser.close();
  await timer.stop();
}
process.exit(finish());

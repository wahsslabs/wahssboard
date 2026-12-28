// Takes the pictures in the README, from a real server and the made-up project in
// site/coffee-timer.md.
//
//   npm run build && node tools/preview/pictures.ts docs/images
//
// The board, the file and the output of `wahss` in the pictures are all real: nothing is drawn
// by hand, so the pictures can be taken again after a change.
/* global document -- page.evaluate callbacks run in the browser */
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { finish, loadChromium } from '../browser-e2e/rig.ts';
import { bug, report, startCoffeeTimer } from './coffee-timer.ts';

const out = process.argv[2];
if (!out) { console.error('Usage: node tools/preview/pictures.ts FOLDER'); process.exit(2); }
mkdirSync(out, { recursive: true });

const timer = await startCoffeeTimer('pictures');
const browser = await (await loadChromium()).launch();
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

// Text on the left and a picture of the board on the right.
async function sideBySide(name: string, title: string, text: string, board: Buffer, boardWidth: number) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 800 }, deviceScaleFactor: 2 });
  await page.setContent(`<!DOCTYPE html><body style="margin:0;padding:24px;display:flex;gap:24px;align-items:stretch;background:#e9e6df;box-sizing:border-box;width:1440px">
    <div style="flex:1;min-width:0;background:#1f2430;border-radius:10px;overflow:hidden">
      <div style="font:600 13px system-ui;color:#aab2c5;padding:10px 16px;border-bottom:1px solid #343b4d">${escape(title)}</div>
      <pre style="margin:0;padding:14px 16px;font:12.5px/1.55 ui-monospace,Menlo,monospace;color:#e6e9f0;white-space:pre-wrap;overflow-wrap:anywhere">${text}</pre>
    </div>
    <img style="width:${boardWidth}px;border-radius:10px;align-self:flex-start" src="data:image/png;base64,${board.toString('base64')}"></body>`);
  await page.locator('body').screenshot({ path: resolve(out, name) });
  await page.close();
}

try {
  const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 800 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const open = async (width: number, height: number) => {
    const page = await ctx.newPage();
    await page.setViewportSize({ width, height });
    await page.goto(timer.url);
    await page.getByText('Export to CSV').first().waitFor();
    await page.evaluate(() => document.fonts.ready.then(() => null));
    return page;
  };

  const page = await open(1264, 600);
  await page.screenshot({ path: resolve(out, 'board.png') });

  // High enough for the checklist and the comments.
  await page.setViewportSize({ width: 1264, height: 1190 });
  await page.getByText('Remember the last recipe').first().click();
  const panel = page.locator('[data-fidelity="panel"]');
  await panel.waitFor();
  await page.waitForTimeout(400);
  await panel.screenshot({ path: resolve(out, 'card.png') });
  await page.close();

  const narrow = await open(1264, 760);
  const file = timer.plan().split('\n').slice(0, 24).join('\n');
  await sideBySide('file-and-board.png', 'PLAN.md', escape(file), await narrow.screenshot(), 800);

  // What an agent does: takes a card, tells how it went and leaves it for a look.
  const steps = [['move', bug.id, 'doing'], ['comment', bug.id, report], ['move', bug.id, 'review']];
  const log = steps.map(args => {
    const { command, output } = timer.wahss(...args);
    return `<span style="color:#8fd19e">$ ${escape(command)}</span>\n${escape(output)}`;
  }).join('\n\n');
  await narrow.reload();
  await narrow.getByText('Export to CSV').first().waitFor();
  await sideBySide('agent.png', 'The agent, in a terminal', log, await narrow.screenshot(), 800);
} finally {
  await browser.close();
  await timer.stop();
}
process.exit(finish());

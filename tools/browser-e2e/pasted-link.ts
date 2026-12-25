// A pasted link keeps its address. The clipboard from a web page is `text/html` with an `<a
// href>`, which the sanitizer strips, so the panel first turns the link into "text (address)".
//
// Playwright cannot reach the system clipboard, so the paste is an event with a DataTransfer.

import { readFileSync } from 'node:fs';
import { startRig, loadChromium, eq, truthy, finish } from './rig.ts';

const chromium = await loadChromium();

const PLAN_START = [
  '# E2E-Link – Plan', '',
  '## Backlog', '',
  '### The card with the link',
  'Existing text.',
  '- **Type:** task',
  '- **Added:** 2026-12-10', '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

const rig = await startRig({ prefix: 'pasted-link', projectName: 'E2ELink', planText: PLAN_START });
const { url, planPath } = rig;
let browser = null;

try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const consoleErrors: string[] = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push(String(e)));

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });
  await page.locator('[data-fidelity="card"]').first().click();
  await page.locator('[data-fidelity="panel"]').waitFor({ timeout: 10000 });

  // Caret last in the description, then the clipboard as a browser fills it.
  const editor = page.locator('.html-editor');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await editor.evaluate((el: HTMLElement) => {
    const dt = new DataTransfer();
    dt.setData('text/html', '<meta charset="utf-8"><a href="https://example.com/a?b=1&amp;c=2" style="color:blue">The article heading</a>');
    dt.setData('text/plain', 'The article heading');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  const inEditor = await editor.innerHTML();
  truthy(inEditor.includes('The article heading (https://example.com/a?b=1&amp;c=2)'), `link: the editor shows the address after the paste (${inEditor})`);
  truthy(!/<a\b/i.test(inEditor), 'link: no <a> in the editor');

  await page.getByRole('button', { name: 'Spara' }).click();
  await page.locator('[data-fidelity="panel"]').waitFor({ state: 'detached', timeout: 15000 });
  await page.waitForTimeout(400);

  const plan = readFileSync(planPath, 'utf8');
  truthy(plan.includes('The article heading (https://example.com/a?b=1&amp;c=2)'), 'link: the address is in PLAN.md after Save');
  truthy(plan.includes('Existing text.'), 'link: the existing text is still there');
  eq(consoleErrors, [], 'link: no console errors');
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());

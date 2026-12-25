// Two projects have a card with the same id: drafts and unsent texts stay in their project,
// and what was stored before the project was in the key is still offered.
/* global localStorage, window */
import { startRig, loadChromium, eq, truthy, finish, until } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const plan = (name: string) => [`# ${name} – Plan`, '', '## Backlog', '', `### ${name} one`, 'Description.', '- **Type:** task', '- **Id:** same-1', '', '## Doing', '', '## Review', '', '## Done', ''].join('\n');
const rig = await startRig({ prefix: 'same-id', projectName: 'Photobook', planText: plan('Photobook'), extraProjects: [{ name: 'Stories', planText: plan('Stories') }] });
const chromium = await loadChromium();
const browser = await chromium.launch();
try {
  const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
  const panel = page.locator('[data-fidelity="panel"]'), banner = panel.locator('[data-fidelity="panel-banner-draft"]');
  const field = panel.locator('[data-testid="panel-comment-new"]'), title = panel.locator('input').first();
  const card = async (name: string) => {
    await page.evaluate(n => { window.location.hash = `#project=${n}`; }, name);
    await page.locator('[data-fidelity="card"]', { hasText: `${name} one` }).click();
    await panel.waitFor();
  };
  await page.goto(`${rig.url}/#project=Photobook`);
  await card('Photobook');
  await title.fill('New title in Photobook');
  await field.fill('Unsent in Photobook');
  await card('Stories');
  eq([await banner.count(), await field.inputValue()], [0, ''], 'the other project offers neither the draft nor the comment');
  await card('Photobook');
  truthy(await until(async () => (await banner.count()) === 1, 3000), 'the draft is offered in its own project');
  eq(await field.inputValue(), 'Unsent in Photobook', '... and the comment is there');
  // Away from the board first: an open card asks for its own texts, and would take these.
  await page.goto(`${rig.url}/api/projects`);
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('wahss-draft:same-1', JSON.stringify({ savedAt: 1, title: 'Old draft', from: { title: 'Stories one' } }));
    localStorage.setItem('wahss-rows:same-1', JSON.stringify({ 'comment:new': { slot: 'comment:new', text: 'Old comment' } }));
  });
  await page.goto(`${rig.url}/#project=Stories`);
  await card('Stories');
  eq([await banner.count(), await field.inputValue()], [1, 'Old comment'], 'what was stored with the old key is offered');
  await banner.getByRole('button', { name: sv.panel.restore }).click();
  eq(await title.inputValue(), 'Old draft', '... and can be restored');
} finally { await browser.close(); await rig.stop(); }
process.exit(finish());

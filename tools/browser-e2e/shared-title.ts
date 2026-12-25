// Two handwritten cards with the same title and no id of their own. An id derived from the
// title could end up pointing at the other card, so the server refuses the change and the board
// says what to do.
//
//   S1  a drag to another column: the error says the cards need their own ids, the card stays
//       and the file is untouched
//   S2  a new title in the panel: the same error, and the typed text is kept
//   S3  Show repair and Repair in the banner; after that the drag works
import { readFileSync } from 'node:fs';
import { startRig, loadChromium, eq, truthy, finish, until, codeCopy, boxOf } from './rig.ts';

const PLAN = ['# Test – Plan', '', '## Backlog', '', '### Alike', 'one', '', '### Alike', 'two', '', '## Doing', '', '### Mål', 'x', '', '## Review', '', '## Done', ''].join('\n');
const copy = codeCopy('shared-title');
const rig = await startRig({ prefix: 'shared-title', projectName: 'Test', planText: PLAN, serverPath: copy.serverPath });
const disk = () => readFileSync(rig.planPath, 'utf8');
let browser = null;
try {
  browser = await (await loadChromium()).launch();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'sv-SE' })).newPage();
  await page.goto(`${rig.url}/`);
  const twins = page.locator('[data-fidelity="card"]').filter({ hasText: 'Alike' });
  const target = page.locator('[data-fidelity="card"]').filter({ hasText: 'Mål' });
  const message = page.getByText('delar titel eller id med ett annat kort');
  truthy(await until(async () => (await twins.count()) === 2, 15000), 'the board is drawn');
  const drag = async () => {
    const [a, b] = [await boxOf(twins.first()), await boxOf(target)];
    const [x, y] = [b.x + b.width / 2, b.y + 4];
    await page.mouse.move(a.x + 40, a.y + 12);
    await page.mouse.down();
    for (let i = 1; i <= 30; i++) await page.mouse.move(a.x + 40 + (x - a.x - 40) * i / 30, a.y + 12 + (y - a.y - 12) * i / 30);
    await page.waitForTimeout(150);
    await page.mouse.up();
  };

  await drag();
  truthy(await until(async () => (await message.count()) === 1, 5000), 'S1: the error says what is wrong');
  truthy((await message.textContent())?.includes('Visa lagning'), 'S1: and what to do');
  eq(await page.locator('[data-fidelity="sync-banner"]').count(), 0, 'S1: no message about someone else having written');
  const columnLeft = (card) => card.evaluate(el => el.getBoundingClientRect().left);
  truthy(await until(async () => (await columnLeft(twins.first())) === (await columnLeft(twins.nth(1))), 5000), 'S1: the card is still in Backlog');
  eq(disk(), PLAN, 'S1: the file is untouched');

  await page.reload();
  await twins.first().click();
  const panel = page.locator('[data-fidelity="panel"]');
  const title = panel.locator('textarea, input[type="text"]').first();
  await title.fill('New title');
  await page.keyboard.press('Meta+Enter');
  truthy(await until(async () => (await message.count()) >= 1, 5000), 'S2: the same error in the panel');
  eq([await title.inputValue(), disk()], ['New title', PLAN], 'S2: the typed text is kept, and the file is untouched');
  await page.evaluate(() => localStorage.clear());

  await page.goto('about:blank');
  await page.goto(`${rig.url}/`);
  await page.getByRole('button', { name: 'Visa lagning' }).click();
  await page.getByRole('button', { name: 'Laga 3 Id' }).click();
  truthy(await until(() => (disk().match(/- \*\*Id:\*\*/g) ?? []).length === 3, 5000), 'S3: the cards have their own ids');
  await until(async () => (await page.getByRole('button', { name: /Visa lagning/ }).count()) === 0, 5000);
  await drag();
  truthy(await until(() => disk().indexOf('\none\n') > disk().indexOf('## Doing'), 5000), 'S3: the card can be dragged');
} finally {
  if (browser) await browser.close();
  await rig.stop();
  copy.remove();
}
process.exit(finish());

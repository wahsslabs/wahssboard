// Adding, renaming and deleting columns on the board, on desktop and phone, in English and
// Swedish. The texts are compared with the language files, so no wording is repeated here.
//
//   C1  Settings, New column: keyboard focus, the place before Done, the heading on disk, and a
//       second tab that shows the column without a reload
//   C2  a taken name, an invalid name and a file changed at the same time: the error shows, the
//       typed text stays, a click outside does not close, and the next attempt goes through
//   C3  renaming from the column's menu with the keyboard only
//   C4  deleting: disabled with a reason when the column has cards (also cards hidden by a
//       filter), an error when it has text below the heading, deleted when empty
//   C5  writing is paused: the dialog says it is waiting, Cancel withdraws the write, and a
//       write that waits lands when the pause ends
//   C6  the built-in columns have no menu, and Waiting can only be deleted
//   C7  `Type: Bug` shows with its label, and code in a Markdown card gives no warning
//
// WAHSS_SCREENSHOTS=<folder> saves screenshots, light and dark.

/* global document, window */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRig, loadChromium, eq, truthy, finish, until, sleep } from './rig.ts';
import en from '../../src/i18n/en.json' with { type: 'json' };
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (!existsSync(resolve(REPO, 'dist/index.html'))) {
  console.error('columns: dist/ is missing, run npm run build first');
  process.exit(1);
}
const copy = mkdtempSync(resolve(tmpdir(), 'wahss-columns-code-'));
for (const d of ['server', 'bin', 'dist', 'package.json']) cpSync(resolve(REPO, d), resolve(copy, d), { recursive: true });
symlinkSync(resolve(REPO, 'node_modules'), resolve(copy, 'node_modules'));

const SCREENSHOTS = process.env.WAHSS_SCREENSHOTS || '';
if (SCREENSHOTS) mkdirSync(SCREENSHOTS, { recursive: true });

const PLAN = [
  '# Columns', '', '## Discovery', '', '## Backlog', '',
  '### Code card', 'First line.', '', '    const a: Array<object> = [];', '- **Type:** Bug', '- **Id:** code-1', '',
  '## Ready for test', '', '### Handwritten', 'One line.', '',
  '## Notes', '', 'Prose under the heading.', '',
  '## Doing', '', '## Review', '', '## Done', '', '## Waiting', '',
].join('\n');
const PROJECT = 'Columns';

const DEVICES = [
  { name: 'desktop', ctx: { viewport: { width: 1440, height: 800 } } },
  { name: 'phone', ctx: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
];
const LANGUAGES = [{ code: 'en', locale: 'en-US', texts: en }, { code: 'sv', locale: 'sv-SE', texts: sv }];
const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, k) => values[k]);

const chromium = await loadChromium();
let browser = null;
const rigs: { stop: () => Promise<void>; }[] = [];
try {
  browser = await chromium.launch();
  for (const device of DEVICES) for (const language of LANGUAGES) {
    const what = `${device.name}/${language.code}`;
    const T = language.texts;
    const rig = await startRig({ prefix: 'columns', projectName: PROJECT, planText: PLAN, serverPath: resolve(copy, 'server/index.ts') });
    rigs.push(rig);
    const disk = () => readFileSync(rig.planPath, 'utf8');
    const headings = () => disk().split('\n').filter(r => r.startsWith('## ')).map(r => r.slice(3));

    const errors: string[] = [];
    const ctx = await browser.newContext({ ...device.ctx, locale: language.locale });
    const open = async () => {
      const p = await ctx.newPage();
      p.on('pageerror', e => errors.push(String(e)));
      await p.goto(`${rig.url}/#project=${PROJECT}`);
      await p.locator('[data-fidelity="column"]').first().waitFor({ state: 'visible', timeout: 15000 });
      return p;
    };
    const page = await open();
    const secondTab = await open();
    const columns = p => p.locator('[data-fidelity="column-name"]').allTextContents();
    const dialog = page.locator('[data-fidelity="column-dialog"]');
    const name = page.locator('#column-name');
    const errorText = page.locator('[data-fidelity="column-error"]');
    const screenshot = async (step: string) => {
      if (!SCREENSHOTS) return;
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await sleep(200);
        await page.screenshot({ path: resolve(SCREENSHOTS, `${device.name}-${language.code}-${step}-${theme}.png`) });
      }
      await page.emulateMedia({ colorScheme: 'light' });
    };
    const openSettings = async () => {
      await page.locator('[data-fidelity="settings-button"]').click();
      await page.locator('[data-fidelity="settings-menu"]').waitFor({ state: 'visible', timeout: 5000 });
    };
    const row = (text: string) => page.locator('[data-fidelity="settings-col-row"]', { hasText: text });
    const menuButton = (id: string) => page.locator(`[data-column-menu="${id}"]`);
    // Finish scrolling to the button first: a menu closes when the page scrolls.
    const openMenu = async (id: string) => {
      await menuButton(id).scrollIntoViewIfNeeded();
      await sleep(150);
      await menuButton(id).click();
      await page.locator('[role="menu"]').waitFor({ state: 'visible', timeout: 5000 });
    };
    const focusOn = (id: string) => until(() => page.evaluate(i => document.activeElement?.getAttribute('data-column-menu') === i, id), 3000);
    const closed = () => until(async () => (await dialog.count()) === 0, 8000);
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

    eq(await page.locator('[data-column-menu]').evaluateAll(els => els.map(e => e.getAttribute('data-column-menu')).sort()),
      ['discovery', 'notes', 'ready-for-test', 'waiting'], `${what} C6: only custom and optional columns have a menu`);
    await openMenu('waiting');
    eq(await page.locator('[role="menu"] [role="menuitem"]').allInnerTexts(), [T.column.remove], `${what} C6: Waiting can be deleted but not renamed`);
    await page.keyboard.press('Escape');
    truthy(await focusOn('waiting'), `${what} C6: Esc closes the menu and focus returns to the button`);
    await openSettings();
    truthy(await page.evaluate(() => document.querySelector('[data-fidelity="settings-menu"]')?.contains(document.activeElement)), `${what} C6: focus goes into Settings`);
    eq([await row('Waiting').locator('[data-column-rename]').count(), await row('Waiting').locator('[data-column-delete]').count()], [0, 1], `${what} C6: the same choices for Waiting in Settings`);
    eq([await row('Ready for test').locator('[data-column-rename]').count(), await row('Ready for test').locator('[data-column-delete]').count()], [1, 0], `${what} C6: a column with cards has no delete button`);
    await screenshot('c6-settings');

    await page.locator('[data-fidelity="settings-col-new"]').click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    eq(await page.evaluate(() => document.activeElement?.id), 'column-name', `${what} C1: focus in the name field`);
    eq(await page.getByRole('dialog', { name: T.columnForm.addHeading }).count(), 1, `${what} C1: the dialog has a name for screen readers`);
    truthy(await page.getByLabel(T.columnForm.name, { exact: true }).isVisible() && await page.getByLabel(T.columnForm.place, { exact: true }).isVisible(), `${what} C1: the fields have labels`);
    eq((await page.locator('#column-place option').allTextContents()).at(-1), T.columnForm.placeLast, `${what} C1: "last" comes last`);
    eq(await page.locator('#column-place option', { hasText: 'Waiting' }).count(), 0, `${what} C1: Waiting is not a place`);
    await name.fill('Klar för släpp');
    await page.locator('#column-place').selectOption('done');
    await screenshot('c1-new-column');
    truthy(await fits(), `${what} C1: the page does not scroll sideways`);
    await name.press('Enter');
    truthy(await closed(), `${what} C1: the dialog closes`);
    eq(headings(), ['Discovery', 'Backlog', 'Ready for test', 'Notes', 'Doing', 'Review', 'Klar för släpp', 'Done', 'Waiting'], `${what} C1: the heading is before Done on disk`);
    truthy(await focusOn('klar-för-släpp'), `${what} C1: focus is on the new column's menu`);
    truthy(await until(async () => (await columns(secondTab)).includes('Klar för släpp'), 9000), `${what} C1: the second tab shows the column without a reload`);
    await screenshot('c1-after');

    await openSettings();
    await page.locator('[data-fidelity="settings-col-new"]').click();
    await name.fill('klar för SLÄPP!');
    await name.press('Enter');
    eq(await errorText.innerText(), fill(T.columnForm.nameTaken, { name: 'Klar för släpp' }), `${what} C2: a taken name`);
    eq([await name.inputValue(), await name.getAttribute('aria-invalid')], ['klar för SLÄPP!', 'true'], `${what} C2: the text stays and the field is marked`);
    await screenshot('c2-taken');
    await page.mouse.click(5, 5);
    eq(await dialog.count(), 1, `${what} C2: a click outside does not throw away the typed text`);
    await name.fill('# Heading');
    await name.press('Enter');
    truthy(await until(async () => (await errorText.count()) === 1 && (await errorText.innerText()) === T.columnForm.nameInvalid, 5000), `${what} C2: an invalid name, the server's 400 in the interface's language`);
    // The file changes on disk between the poll and Enter.
    await name.fill('Later step');
    writeFileSync(rig.planPath, `${disk()}\n### Added on disk\nText.\n`, 'utf8');
    await name.press('Enter');
    truthy(await until(async () => (await errorText.count()) === 1 && (await errorText.innerText()) === T.columnForm.fileChanged, 5000), `${what} C2: the file was changed at the same time`);
    eq(await name.inputValue(), 'Later step', `${what} C2: the text stays after the conflict`);
    truthy(!headings().includes('Later step'), `${what} C2: nothing was written`);
    await name.press('Enter');
    truthy(await closed() && headings().at(-1) === 'Later step', `${what} C2: the next attempt lands, last`);
    truthy(disk().includes('### Added on disk'), `${what} C2: the change on disk is still there`);

    await menuButton('klar-för-släpp').focus();
    await sleep(150); // focusing the button scrolls it into view
    await page.keyboard.press('Enter');
    truthy(await until(() => page.evaluate(() => document.activeElement?.hasAttribute('data-column-rename')), 3000), `${what} C3: focus on Rename`);
    await page.keyboard.press('ArrowDown');
    truthy(await page.evaluate(() => document.activeElement?.hasAttribute('data-column-delete')), `${what} C3: arrow down to Delete`);
    await screenshot('c3-menu');
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    eq(await name.inputValue(), 'Klar för släpp', `${what} C3: the field has the current name`);
    // Tab goes round inside the dialog: the field, Cancel, Rename, the field.
    for (let i = 0; i < 3; i++) await page.keyboard.press('Tab');
    eq(await page.evaluate(() => document.activeElement?.id), 'column-name', `${what} C3: Tab stays in the dialog`);
    await name.fill('Done');
    await page.keyboard.press('Enter');
    eq(await errorText.innerText(), fill(T.columnForm.nameBuiltIn, { name: 'Done' }), `${what} C3: a built-in name`);
    await name.fill('Släppt');
    await screenshot('c3-rename');
    await page.keyboard.press('Enter');
    truthy(await closed() && headings()[6] === 'Släppt', `${what} C3: the heading was changed in the same place`);
    truthy(await focusOn('släppt'), `${what} C3: focus is on the renamed column's menu`);
    truthy(await until(async () => { const k = await columns(secondTab); return k.includes('Släppt') && !k.includes('Klar för släpp'); }, 9000), `${what} C3: the second tab follows`);

    await openMenu('ready-for-test');
    eq(await page.locator('[role="menu"] [data-column-delete]').isDisabled(), true, `${what} C4: Delete is disabled when the column has cards`);
    truthy((await page.locator('[role="menu"]').innerText()).includes(T.column.removeBlocked), `${what} C4: ...and the menu says why`);
    await screenshot('c4-disabled');
    await page.keyboard.press('Escape');
    if (device.name === 'desktop') {
      const search = page.locator('.toolbar-search input');
      await search.fill('nosuchcard');
      await openMenu('ready-for-test');
      eq(await page.locator('[role="menu"] [data-column-delete]').isDisabled(), true, `${what} C4: disabled also when a filter hides the card`);
      await page.keyboard.press('Escape');
      await search.fill('');
      await secondTab.getByRole('button', { name: fill(T.column.listAria, { name: 'Discovery' }) }).click();
      await secondTab.locator('[data-fidelity="column-list"]').waitFor({ state: 'visible', timeout: 3000 });
    }
    await openMenu('notes');
    await page.locator('[role="menu"] [data-column-delete]').click();
    await dialog.getByRole('button', { name: T.columnForm.remove }).click();
    truthy(await until(async () => (await errorText.count()) === 1 && (await errorText.innerText()) === T.columnForm.hasText, 5000), `${what} C4: text below the heading`);
    truthy(disk().includes('Prose under the heading.'), `${what} C4: the text is still on disk`);
    await screenshot('c4-text');
    await page.keyboard.press('Escape');
    truthy(await closed() && await focusOn('notes'), `${what} C4: Esc closes and focus returns to the column's menu`);
    for (const [columnName, id] of [['Släppt', 'släppt'], ['Discovery', 'discovery']]) {
      await openSettings();
      await row(columnName).locator('[data-column-delete]').click();
      await dialog.waitFor({ state: 'visible', timeout: 5000 });
      await page.keyboard.press('Enter');
      truthy(await closed() && !headings().includes(columnName), `${what} C4: ${columnName} was deleted`);
      eq(await menuButton(id).count(), 0, `${what} C4: ${columnName} is gone from the board`);
    }
    truthy(await until(async () => { const k = await columns(secondTab); return !k.includes('Discovery') && k.includes('Backlog') && k.includes('Done'); }, 9000), `${what} C4: the second tab shows the remaining columns in full width`);

    const waiting = page.locator('[data-fidelity="column-waiting"]');
    await rig.pause();
    await openMenu('notes');
    await page.locator('[role="menu"] [data-column-rename]').click();
    await name.fill('Dragged back');
    await name.press('Enter');
    truthy(await until(async () => (await waiting.innerText()) === T.columnForm.waiting, 5000), `${what} C5: the dialog says the project is committing`);
    await screenshot('c5-waiting');
    await dialog.getByRole('button', { name: T.common.cancel }).click();
    truthy(await closed(), `${what} C5: Cancel closes`);
    await rig.resume();
    await sleep(3000);
    truthy(headings().includes('Notes') && !disk().includes('Dragged back'), `${what} C5: the cancelled write did not land after the pause`);
    await rig.pause();
    await openMenu('notes');
    await page.locator('[role="menu"] [data-column-rename]').click();
    await name.fill('Memos');
    await name.press('Enter');
    truthy(await until(async () => (await waiting.innerText()) === T.columnForm.waiting, 5000), `${what} C5: waiting again`);
    // A commit hook may write the same content back: a new mtime, the same columns.
    writeFileSync(rig.planPath, disk(), 'utf8');
    await rig.resume();
    truthy(await closed() && headings().includes('Memos'), `${what} C5: the write landed when the pause ended`);

    const card = (text: string) => page.locator('[data-fidelity="card"]', { hasText: text }).first();
    const panel = page.locator('[data-fidelity="panel"]');
    await card('Code card').click();
    await panel.waitFor({ state: 'visible', timeout: 5000 });
    const type = panel.locator('select').filter({ has: page.locator('option', { hasText: T.type.story }) });
    eq(await type.evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent), T.type.bug, `${what} C7: Type: Bug shows with its label`);
    await screenshot('c7-type');
    await panel.locator('[data-fidelity="panel-field-input"]').first().fill('Code card renamed');
    await page.locator('[data-fidelity="btn-primary"]').click();
    truthy(await until(() => disk().includes('### Code card renamed'), 5000), `${what} C7: saved`);
    truthy(disk().includes('- **Type:** Bug'), `${what} C7: the type line was not rewritten`);
    const board = await rig.board();
    eq(board.columns.flatMap(c => c.cards).find(c => c.id === 'code-1')?.warnings, [], `${what} C7: no warning for code in a Markdown card`);

    eq(errors, [], `${what}: no page errors`);
    await ctx.close();
  }
} finally {
  // One step at a time: if browser.close() throws, the servers and the copy are still cleaned
  // up.
  try { if (browser) await browser.close(); } catch { /* already closed */ }
  for (const rig of rigs) await rig.stop();
  rmSync(copy, { recursive: true, force: true });
}

process.exit(finish());

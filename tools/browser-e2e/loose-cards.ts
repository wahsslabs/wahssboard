// A section with cards that is moved to the top of a column, over cards without a heading. The
// board asks for a heading for them, and writes nothing before the answer.
//
//   K1  dragged with the mouse: the dialog, and nothing written. Cancel, Esc and a click outside
//       leave the file byte for byte, and focus on the heading
//   K2  Enter: one write, with both the heading and the move
//   K3  the move menu with the keyboard only
//   K4  another column, one loose card, and a column without headings
//   K5  names that cannot be used: the error is in the language of the board, and the name stays
//   K6  Enter and Esc do nothing while a character is being composed, also not in the list view
//       under the dialog
//   K7  the file changes while the dialog is open: new loose cards get the heading too, no heading
//       when they are gone, and nothing is written when the section is not where it was
//   K8  during a commit it waits, and Cancel takes it back
//   K9  the heading is locked by somebody else; the server does not answer; the answer is lost
//   K10 a heading without cards is moved as before, without a question
//   K11 390 and 375 px touch screen: the dialog stays after the long press, high up
//   K12 the other project is never touched
//   K13 with a filter a new heading and a new card land below the card that is seen above them
//   K14 deleting a heading says where its cards end up
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { Browser, Page } from 'playwright';
import { startRig, loadChromium, eq, truthy, finish, until, boxOf, sleep, codeCopy } from './rig.ts';

const SHOTS = process.env.WAHSS_SCREENSHOTS;
const card = (t: string) => `### ${t}\n- **Type:** task\n- **Id:** ${randomUUID()}\n`;
const id = { Nu: randomUUID(), Sen: randomUUID(), Tom: randomUUID() };
const heading = (t: keyof typeof id) => `### ${t}\n- **Id:** ${id[t]}\n`;
const PLAN = `# Test

## Backlog

${[card('Alfa'), card('Beta'), card('Gamma'), heading('Nu'), card('N1'), heading('Tom'), heading('Sen'), card('S1'), card('S2')].join('\n')}
## Doing

${card('D1')}
## Review

${card('R1')}
## Done
`;
const OTHER = PLAN.replaceAll(/[0-9a-f-]{36}/g, () => randomUUID());

const copy = codeCopy('loose-cards');
const rig = await startRig({ prefix: 'loose-cards', projectName: 'Test', planText: PLAN, extraProjects: [{ name: 'Annat', planText: OTHER }], serverPath: copy.serverPath });
const disk = () => readFileSync(rig.planPath, 'utf8');
const reset = (text = PLAN) => writeFileSync(rig.planPath, text);
// The column on disk, with the headings in brackets.
const column = async (name: string) => (await rig.board()).columns.find((c: any) => c.id === name).cards.map((k: any) => (k.isHeader ? `[${k.title}]` : k.title)).join(' ');
let browser: Browser | null = null;

const dialog = (p: Page) => p.locator('[data-fidelity="loose-cards-dialog"]');
const name = (p: Page) => p.locator('#loose-cards-name');
const error = (p: Page) => p.locator('[data-fidelity="loose-cards-error"]');
const button = (p: Page, text: string) => dialog(p).getByRole('button', { name: text, exact: true });
const title = (p: Page, text: string) => p.locator('[data-fidelity="header-card-title"]').getByText(text, { exact: true });
const cardTitle = (p: Page, text: string) => p.locator('[data-fidelity="card-title"]').getByText(text, { exact: true });
const closed = (p: Page) => until(async () => (await dialog(p).count()) === 0, 5000);
const focused = (p: Page) => p.evaluate(() => document.activeElement?.getAttribute('data-heading-row') ?? document.activeElement?.id ?? null);

// A fresh page, with every write that it sends.
async function open(options: object = {}) {
  const ctx = await browser!.newContext({ viewport: { width: 1400, height: 900 }, ...options });
  const page = await ctx.newPage();
  const writes: string[] = [];
  page.on('request', r => { if (r.method() !== 'GET' && !/ui-state|\/lock/.test(r.url())) writes.push(`${r.method()} ${new URL(r.url()).pathname.replace(/^\/api\//, '')}`); });
  await page.goto(`${rig.url}/`);
  await title(page, 'Sen').waitFor({ timeout: 30_000 });
  return { ctx, page, writes, close: () => ctx.close() };
}
async function dragOver(page: Page, from: string, over: string) {
  const a = await boxOf(title(page, from)), b = await boxOf(cardTitle(page, over));
  await page.mouse.move(a.x + 20, a.y + a.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 25; i++) await page.mouse.move(a.x + 20 + (b.x + 20 - a.x - 20) * i / 25, a.y + (b.y - 6 - a.y) * i / 25);
  await page.mouse.move(b.x + 21, b.y - 8);
  await page.waitForTimeout(150);
  const placeholder = await page.locator('.section-pile-placeholder').count();
  await page.mouse.up();
  return placeholder;
}
async function menuTo(page: Page, from: string, columnId: string) {
  await title(page, from).hover();
  await page.locator(`[data-heading-row="${id[from as keyof typeof id]}"]`).getByRole('button', { name: 'Flytta sektion' }).click({ force: true });
  await page.locator(`[data-move-column="${columnId}"]`).click();
  const first = page.locator('[data-move-slot="first"]');
  if (await first.count()) { const text = await first.textContent(); await first.click(); return text; }
  return null;
}
const shot = async (page: Page, file: string) => { if (SHOTS) { await sleep(300); await page.screenshot({ path: resolve(SHOTS, `${file}.png`) }); } };

try {
  browser = await (await loadChromium()).launch();

  // K1
  {
    const { page, writes, close } = await open();
    for (const [how, leave] of [['Cancel', () => button(page, 'Avbryt').click()], ['Esc', () => page.keyboard.press('Escape')], ['a click outside', () => page.mouse.click(5, 5)]] as const) {
      eq(await dragOver(page, 'Sen', 'Alfa'), 1, `K1: the placeholder shows (${how})`);
      await dialog(page).waitFor();
      eq([disk() === PLAN, writes], [true, []], `K1: nothing is written while it is open (${how})`);
      // dnd-kit clears selections and stops clicks for a moment after the drop.
      await sleep(150);
      eq([await name(page).inputValue(), await name(page).evaluate((e: HTMLInputElement) => [e.selectionStart, e.selectionEnd, document.activeElement === e])], ['Övriga kort', [0, 11, true]], 'K1: a name is filled in, selected and in focus');
      if (how === 'Cancel') {
        const text = await page.locator('[data-fidelity="loose-cards-text"]').textContent();
        truthy(text!.includes('Backlog') && text!.includes('3 kort') && text!.includes('”Sen”'), `K1: the text has the column, the number and the heading (${text})`);
        eq((await page.locator('[data-col-scroll="backlog"] [data-fidelity="card-title"]').allTextContents()).join(' '), 'Alfa Beta Gamma N1 S1 S2', 'K1: the board behind it is as before');
        await shot(page, 'dator-ljust');
        await page.emulateMedia({ colorScheme: 'dark' });
        await shot(page, 'dator-morkt');
        await page.emulateMedia({ colorScheme: 'light' });
      }
      await leave();
      await closed(page);
      eq([await dialog(page).count(), disk() === PLAN, writes, await focused(page)], [0, true, [], id.Sen], `K1: ${how} writes nothing, and focus is on the heading`);
    }
    // A click outside keeps what has been written.
    await dragOver(page, 'Sen', 'Alfa');
    await sleep(150);
    await name(page).fill('Annat');
    await page.mouse.click(5, 5);
    await page.waitForTimeout(300);
    eq(await name(page).inputValue(), 'Annat', 'K1: a click outside does not close it once something is written');
    await button(page, 'Avbryt').click();

    // K2
    await dragOver(page, 'Sen', 'Alfa');
    await dialog(page).waitFor();
    await page.keyboard.press('Enter');
    await closed(page);
    eq([await column('backlog'), writes], ['[Sen] S1 S2 [Övriga kort] Alfa Beta Gamma [Nu] N1 [Tom]', ['POST apply/Test']], 'K2: Enter is enough, and it is one write');
    await until(async () => (await focused(page)) === id.Sen, 3000);
    eq([(await page.locator('[data-col-scroll="backlog"] [data-fidelity="card-title"]').allTextContents()).join(' '), await focused(page), (await rig.board()).writer], ['S1 S2 Alfa Beta Gamma N1', id.Sen, 'me'], 'K2: the board shows it, focus is on the heading, and it is saved as the user');
    eq(await page.locator('[data-fidelity="write-notice"], [data-fidelity="sync-banner"]').count(), 0, 'K2: no message about what the user just decided');
    await close();
  }

  // K3
  {
    reset();
    const { page, writes, close } = await open();
    await page.locator(`[data-heading-row="${id.Sen}"]`).getByRole('button', { name: 'Flytta sektion' }).focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-move-column="backlog"]').waitFor();
    await until(() => page.evaluate(() => document.activeElement?.hasAttribute('data-move-column')), 3000);
    await page.keyboard.press('Enter');
    await until(() => page.evaluate(() => document.activeElement?.hasAttribute('data-move-back')), 3000);
    truthy(/3 lösa kort får en rubrik/.test((await page.locator('[data-move-slot="first"]').textContent())!), 'K3: the menu says that the loose cards get a heading');
    await shot(page, 'meny');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await dialog(page).waitFor();
    eq(await focused(page), 'loose-cards-name', 'K3: focus is in the field');
    await page.keyboard.press('Shift+Tab');
    eq(await page.evaluate(() => document.activeElement?.textContent), 'Flytta', 'K3: Tab stays in the dialog');
    await page.keyboard.press('Tab');
    await page.keyboard.type('Mina');
    await page.keyboard.press('Enter');
    await closed(page);
    eq([await column('backlog'), writes], ['[Sen] S1 S2 [Mina] Alfa Beta Gamma [Nu] N1 [Tom]', ['POST apply/Test']], 'K3: moved without a mouse, with the name that was written');
    await close();
  }

  // K4
  {
    reset();
    const { page, writes, close } = await open();
    eq(await dragOver(page, 'Sen', 'R1'), 1, 'K4: the placeholder shows in the other column');
    await dialog(page).waitFor();
    const text = await page.locator('[data-fidelity="loose-cards-text"]').textContent();
    truthy(text!.includes('Review') && text!.includes('1 kort') && !/ dem | De /.test(text!), `K4: one card has its own words (${text})`);
    await button(page, 'Flytta').click();
    await closed(page);
    eq([await column('review'), await column('backlog'), writes], ['[Sen] S1 S2 [Övriga kort] R1', 'Alfa Beta Gamma [Nu] N1 [Tom]', ['POST apply/Test']], 'K4: to a column without headings');
    await close();
  }

  // K5
  {
    reset();
    const { page, close } = await open();
    await menuTo(page, 'Sen', 'backlog');
    for (const [typed, says] of [['  ', /Skriv ett namn/], ['<b>Kort</b>', /HTML.*<b>.*Inget sparades/], ['--- Kort', /---.*Inget sparades/]] as const) {
      await name(page).fill(typed);
      await page.keyboard.press('Enter');
      await error(page).waitFor();
      const text = (await error(page).textContent())!;
      eq([says.test(text), /op \d/.test(text), await name(page).inputValue(), disk() === PLAN], [true, false, typed, true], `K5: ${JSON.stringify(typed)} is refused, and the name stays (${text})`);
      eq(await focused(page), 'loose-cards-name', 'K5: focus is back in the field');
    }
    await shot(page, 'fel');
    await name(page).fill('Tom');
    eq(await error(page).count(), 0, 'K5: the error goes away when the name is changed');
    await page.keyboard.press('Enter');
    await closed(page);
    eq(await column('backlog'), '[Sen] S1 S2 [Tom] Alfa Beta Gamma [Nu] N1 [Tom]', 'K5: the name of another heading can be used');
    await close();
  }

  // K6
  {
    reset();
    const { page, writes, close } = await open();
    await page.getByRole('button', { name: 'Öppna Backlog i list-läge' }).click();
    const list = page.locator('[data-fidelity="column-list"]');
    await list.waitFor();
    await list.locator('div.group').filter({ has: page.locator(`[data-heading-row="${id.Sen}"]`) }).getByRole('button', { name: 'Flytta sektion' }).click({ force: true });
    await page.locator('[data-move-column="backlog"]').click();
    await page.locator('[data-move-slot="first"]').click();
    await dialog(page).waitFor();
    const composed = await name(page).evaluate((el, keys) => keys.map(([key, isComposing, keyCode]) => el.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, keyCode, bubbles: true, cancelable: true } as KeyboardEventInit))),
      [['Enter', true, 13], ['Enter', false, 229], ['Enter', false, 13], ['Escape', true, 27], ['Escape', false, 229]] as [string, boolean, number][]);
    // false: the browser does not send the form.
    eq(composed.slice(0, 3), [false, false, true], 'K6: Enter does not send the form while composing (CONTROL: otherwise it does)');
    await page.waitForTimeout(200);
    eq([await dialog(page).count(), await list.count(), writes], [1, 1, []], 'K6: Esc closes neither the dialog nor the list view');
    await page.keyboard.press('Escape');
    await closed(page);
    eq([await dialog(page).count(), await list.count()], [0, 1], 'K6: and an ordinary Esc closes only the dialog');
    eq(await focused(page), id.Sen, 'K6: focus is on the row of the heading');
    await close();
  }

  // K7. The board reads the file every five seconds, so its readings are stopped.
  {
    const during = async (change: (text: string) => string, act: (page: Page) => Promise<void>) => {
      reset();
      const { page, writes, close } = await open();
      await menuTo(page, 'Sen', 'backlog');
      await dialog(page).waitFor();
      let blocked = true;
      await page.route('**/api/board/Test', r => (blocked ? r.abort() : r.continue()));
      await sleep(20);
      reset(change(PLAN));
      blocked = false;
      await button(page, 'Flytta').click();
      await act(page);
      await close();
      return writes;
    };
    const fresh = card('Ny');
    eq(await during(t => t.replace('## Backlog\n\n', `## Backlog\n\n${fresh}\n`), async p => { await closed(p); }), ['POST apply/Test', 'POST apply/Test'], 'K7: the first try has an old mtime, and the next one is worked out again');
    eq(await column('backlog'), '[Sen] S1 S2 [Övriga kort] Ny Alfa Beta Gamma [Nu] N1 [Tom]', 'K7: a card that an agent added gets the heading too');

    const loose = PLAN.slice(PLAN.indexOf('### Alfa'), PLAN.indexOf('### Nu'));
    await during(t => t.replace(loose, '').replace('## Doing\n\n', `## Doing\n\n${loose}`), async p => { await closed(p); });
    eq([await column('backlog'), await column('doing')], ['[Sen] S1 S2 [Nu] N1 [Tom]', 'Alfa Beta Gamma D1'], 'K7: no heading when the loose cards are gone');

    const section = PLAN.slice(PLAN.indexOf('### Sen'), PLAN.indexOf('## Doing'));
    const moved = PLAN.replace(section, '').replace('## Review\n\n', `## Review\n\n${section}`);
    const without = PLAN.replace(heading('Sen'), '');
    for (const [what, text] of [['is in another column', moved], ['is gone', without]]) {
      await during(() => text, async p => {
        await error(p).waitFor();
        truthy(/inget flyttades/.test((await error(p).textContent())!), 'K7: the dialog says that nothing was moved');
        await button(p, 'Avbryt').click();
        await closed(p);
      });
      eq(disk() === text, true, `K7: nothing is written when the heading ${what}`);
    }
  }

  // K8
  {
    reset();
    const { page, close } = await open();
    await menuTo(page, 'Sen', 'backlog');
    await rig.pause();
    await button(page, 'Flytta').click();
    const waiting = page.locator('[data-fidelity="loose-cards-waiting"]');
    await until(async () => /committar/.test((await waiting.textContent())!), 8000);
    truthy(/committar/.test((await waiting.textContent())!), 'K8: the dialog says that it waits');
    await shot(page, 'paus');
    await button(page, 'Avbryt').click();
    await closed(page);
    await rig.resume();
    await sleep(3000);
    eq(disk() === PLAN, true, 'K8: Cancel takes it back, also after the commit');
    await menuTo(page, 'Sen', 'backlog');
    await rig.pause();
    await button(page, 'Flytta').click();
    await until(async () => /committar/.test((await waiting.textContent())!), 8000);
    // The commit has rewritten the file.
    reset(PLAN.replace('### Beta', '### Beta två'));
    await rig.resume();
    await closed(page);
    eq(await column('backlog'), '[Sen] S1 S2 [Övriga kort] Alfa Beta två Gamma [Nu] N1 [Tom]', 'K8: otherwise it is written after the commit, on the file as it is then');
    await close();
  }

  // K9
  {
    reset();
    const { page, close } = await open();
    await menuTo(page, 'Sen', 'backlog');
    const locked = await fetch(`${rig.url}/api/lock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'Test', cardId: id.Sen, locker: 'somebody', reason: 'test' }) }).then(r => r.json() as any);
    await name(page).fill('Mina');
    await button(page, 'Flytta').click();
    await error(page).waitFor();
    eq([/låst/i.test((await error(page).textContent())!), await name(page).inputValue(), disk() === PLAN], [true, 'Mina', true], `K9: a locked heading is not moved, and the name stays (${await error(page).textContent()})`);
    await fetch(`${rig.url}/api/lock/${locked.lock.lockId}`, { method: 'DELETE' });

    await page.route('**/api/apply/Test', r => r.abort());
    await button(page, 'Flytta').click();
    await until(async () => /Servern svarar inte/.test((await error(page).textContent())!), 5000);
    eq([/Servern svarar inte/.test((await error(page).textContent())!), disk() === PLAN], [true, true], 'K9: no answer from the server');
    await page.unroute('**/api/apply/Test');
    // Written, but the answer is lost on the way.
    await page.route('**/api/apply/Test', async r => { await r.fetch(); await r.abort(); });
    await button(page, 'Flytta').click();
    await closed(page);
    eq([await dialog(page).count(), await column('backlog')], [0, '[Sen] S1 S2 [Mina] Alfa Beta Gamma [Nu] N1 [Tom]'], 'K9: a lost answer is not said to be a failure');
    await close();
  }

  // K10
  {
    reset();
    const { page, writes, close } = await open();
    await dragOver(page, 'Tom', 'Alfa');
    await until(() => disk() !== PLAN, 5000);
    eq([await dialog(page).count(), await column('backlog'), writes], [0, '[Tom] Alfa Beta Gamma [Nu] N1 [Sen] S1 S2', ['PUT board/Test']], 'K10: a heading without cards takes them, as the placeholder shows');
    await close();
  }

  // K11
  for (const [width, scheme] of [[390, 'light'], [375, 'light'], [375, 'dark']] as const) {
    reset();
    const { ctx, page, writes, close } = await open({ viewport: { width, height: 740 }, hasTouch: true, isMobile: true, colorScheme: scheme });
    const cdp = await ctx.newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: { x: number; y: number }) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
    await title(page, 'Nu').scrollIntoViewIfNeeded();
    const a = await boxOf(title(page, 'Nu')), b = await boxOf(cardTitle(page, 'Alfa'));
    const from = { x: a.x + 30, y: a.y + a.height / 2 }, to = { x: b.x + 30, y: b.y - 6 };
    await touch('touchStart', from);
    await page.locator('.section-pile:not(.section-pile-placeholder)').waitFor({ timeout: 10_000 });
    for (let i = 1; i <= 12; i++) await touch('touchMove', { x: from.x + (to.x - from.x) * i / 12, y: from.y + (to.y - from.y) * i / 12 });
    await touch('touchMove', { x: to.x, y: to.y - 1 });
    await sleep(150);
    await touch('touchEnd');
    await dialog(page).waitFor();
    await sleep(800);
    eq([await dialog(page).count(), disk() === PLAN, writes], [1, true, []], `K11: the dialog stays after the release, and nothing is written (${width}, ${scheme})`);
    const box = await boxOf(dialog(page));
    eq([Math.round(box.y), Math.round(box.width), await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)], [56, width - 24, true], 'K11: high up, where the keyboard does not reach, and inside the screen');
    truthy(box.y + box.height < 740 / 2, `K11: ...the whole dialog (${Math.round(box.y + box.height)})`);
    await shot(page, `telefon-${width}-${scheme === 'dark' ? 'morkt' : 'ljust'}`);
    await button(page, 'Flytta').tap();
    await closed(page);
    eq([await column('backlog'), writes], ['[Nu] N1 [Övriga kort] Alfa Beta Gamma [Tom] [Sen] S1 S2', ['POST apply/Test']], 'K11: and a tap moves it');
    await close();
  }

  // K12
  eq(readFileSync(resolve(rig.dir, 'Annat', 'PLAN.md'), 'utf8') === OTHER, true, 'K12: the other project is untouched');
  {
    reset();
    const { page, close } = await open();
    const inOther = /Id:\*\* (\S+)\n\n### S1/.exec(OTHER)![1];
    await page.getByText('Annat', { exact: true }).first().click();
    await page.locator(`[data-heading-row="${inOther}"]`).waitFor();
    await dragOver(page, 'Sen', 'Alfa');
    await dialog(page).waitFor();
    await page.keyboard.press('Enter');
    await closed(page);
    eq([disk() === PLAN, readFileSync(resolve(rig.dir, 'Annat', 'PLAN.md'), 'utf8').includes('### Övriga kort')], [true, true], 'K12: and the write goes to the project that is shown');
    await close();
  }

  // K13
  {
    reset();
    const { page, close } = await open();
    await page.getByPlaceholder('Sök titel/beskrivning').fill('Gamma');
    await until(async () => (await cardTitle(page, 'Alfa').count()) === 0, 5000);
    const backlog = page.locator('[data-col-scroll="backlog"]');
    const label = backlog.locator('.insert-line').last().locator('.insert-line-label');
    const seen = () => label.evaluate(e => getComputedStyle(e).opacity);
    eq([await seen(), await label.textContent()], ['0', 'Skapa nytt här'], 'the line between cards has a hidden label');
    await backlog.locator('.insert-line').last().hover();
    truthy(await until(async () => await seen() === '1', 5000), 'which is shown when the pointer is there');
    await backlog.locator('.insert-line').last().click();
    await backlog.getByText('+ Underrubrik').click();
    await page.keyboard.type('Gammas');
    await page.keyboard.press('Enter');
    await until(() => disk() !== PLAN, 5000);
    eq(await column('backlog'), 'Alfa Beta Gamma [Gammas] [Nu] N1 [Tom] [Sen] S1 S2', 'K13: a heading below the only card that is seen');
    await until(async () => (await title(page, 'Gammas').count()) === 1, 5000);
    await backlog.locator('.insert-line').nth(1).click();
    await backlog.getByRole('button', { name: '+ Kort' }).click();
    eq(await backlog.locator('[aria-label]').filter({ hasText: /^$/ }).locator('xpath=self::div[contains(@class,"border-dashed")]').count(), 1, 'K13: the dashed box shows where the card goes');
    const field = page.locator('input:focus, textarea:focus').first();
    await field.waitFor();
    await field.fill('Gammas syskon');
    await page.keyboard.press('Control+Enter');
    await page.getByRole('button', { name: /^(Skapa|Spara)/ }).first().click().catch(() => {});
    await until(() => disk().includes('### Gammas syskon'), 5000);
    eq(await column('backlog'), 'Alfa Beta Gamma Gammas syskon [Gammas] [Nu] N1 [Tom] [Sen] S1 S2', 'K13: a card in the same way');
    await close();
  }

  // K14
  {
    reset();
    const { page, close } = await open();
    const where = page.locator('[data-fidelity="header-delete-where"]');
    for (const [text, says] of [['Nu', /överst utan rubrik/], ['Sen', /under ”Tom”/]] as const) {
      await title(page, text).hover();
      await page.locator(`[data-heading-row="${id[text]}"]`).getByRole('button', { name: 'Ta bort underrubrik' }).click({ force: true });
      await where.waitFor();
      truthy(says.test((await where.textContent())!), `K14: ${await where.textContent()}`);
      await shot(page, `ta-bort-${text}`);
      await page.keyboard.press('Escape');
      await until(async () => (await where.count()) === 0, 3000);
    }
    await close();
  }
} finally {
  if (browser) await browser.close();
  await rig.stop();
  copy.remove();
}
process.exit(finish());
